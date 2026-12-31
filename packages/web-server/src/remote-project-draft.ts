import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { NativePermissionView } from "@codexhost/session-runtime/session-presentation";
import {
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessInspectionSchema,
  harnessModelRefFromKey,
  harnessModelRefKey,
  harnessPluginRouteSchema,
  REMOTE_PROJECTLESS_PROMPT_HINT_MAX_LENGTH,
  harnessThinkingOptionIdSchema,
  roleSlugSchema,
  type RemoteSessionOperation,
} from "@codexhost/shared-contracts";
import { groupOf } from "./harnesses.ts";
import { type ModelSelection } from "./ch-harness-catalog.ts";
import { defaultProjections } from "./session-log.ts";
import { RpcError, type StreamSink } from "./transport.ts";
import { WEB_IMAGE_LIMITS } from "./web-images.ts";

type Call = (operation: RemoteSessionOperation) => Promise<unknown>;
type Target = { hostId: string; epoch: string; cwd: string };
const plugins = z.array(z.object({ id: harnessIdSchema, name: z.string() }));

export interface RemoteDraftCatalog {
  default?: ModelSelection;
  groups: ReturnType<typeof groupOf>[];
  routableProviders: string[];
  failures: Array<{
    id: string;
    name: string;
    message: string;
    credentialAccessRequired?: true;
    setupReason?: "authenticationRequired" | "configurationRequired" | "credentialAccessRequired";
  }>;
}

type DraftPermissions = { view: NativePermissionView; modeId?: string };
export type RemoteDraftPermissionLoader = (harnessId: string) => Promise<DraftPermissions | null>;

export type RemoteDraftCatalogLoader = (() => Promise<RemoteDraftCatalog>) | Call;

export async function loadCatalog(target: Target, call: Call): Promise<RemoteDraftCatalog> {
  const { hostId, epoch } = target;
  if (hostId.startsWith("remote-wsl:")) return { groups: [], routableProviders: [], failures: [] };
  const installed = plugins.parse(await call({ kind: "projectHarnesses", hostId, epoch }));
  const providers = [{ id: "codex", name: "Codex" }, ...installed.filter((p) => p.id !== "codex")];
  const rows = await Promise.all(
    providers.map(async ({ id, name }) => {
      try {
        const inspection = harnessInspectionSchema.parse(
          await call({
            kind: "inspectHarness",
            hostId,
            epoch,
            ...(target.cwd ? { cwd: target.cwd } : {}),
            harnessId: id,
          }),
        );
        if (inspection.status === "ready" && inspection.catalog.models[0]) {
          return {
            group: groupOf(id, name, inspection),
            preferred: harnessModelRefKey(
              inspection.catalog.defaultModel ?? inspection.catalog.models[0].ref,
            ),
          };
        }
        if (inspection.status !== "ready" && inspection.status !== "notInstalled") {
          const code = inspection.error.code;
          const setupReason:
            | "authenticationRequired"
            | "configurationRequired"
            | "credentialAccessRequired"
            | undefined =
            code === "authenticationRequired" ||
            code === "configurationRequired" ||
            code === "credentialAccessRequired"
              ? code
              : undefined;
          return {
            failure: {
              id,
              name,
              message: inspection.error.message,
              ...(setupReason ? { setupReason } : {}),
              ...(code === "credentialAccessRequired"
                ? { credentialAccessRequired: true as const }
                : {}),
            },
          };
        }
      } catch {
        return { failure: { id, name, message: "Remote Harness inspection failed." } };
      }
      return {};
    }),
  );
  const groups = rows.flatMap((row) => (row.group ? [row.group] : []));
  const first = rows.find((row) => row.group && row.preferred);
  if (!first?.group || !first.preferred)
    throw new RpcError("remote/no-harness", "No ready Harness in the selected remote project.");
  return {
    default: { provider: first.group.id, model: first.preferred },
    groups,
    routableProviders: groups.map((g) => g.id),
    failures: rows.flatMap((row) => (row.failure ? [row.failure] : [])),
  };
}

function requestedRoleSlug(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  const parsed = roleSlugSchema.safeParse(value);
  if (!parsed.success) throw new RpcError("session/role-invalid", "Invalid Agent Role.");
  return parsed.data;
}

export interface BoundDraftTarget {
  readonly draftId: string;
  readonly hostId: string;
  readonly projectId: string;
}

export function describeDraftCanonicalId(draft: RemoteProjectDraft | undefined): {
  readonly isDraft: boolean;
  readonly canonicalId?: string;
  readonly hostId?: string;
  readonly projectId?: string;
} {
  if (!draft) return { isDraft: false };
  return {
    isDraft: true,
    ...(draft.canonicalId !== undefined ? { canonicalId: draft.canonicalId } : {}),
    hostId: draft.target.hostId,
    ...(draft.projectId !== null ? { projectId: draft.projectId } : {}),
  };
}

export function boundDraftsForCanonicalId(
  drafts: Iterable<RemoteProjectDraft>,
  canonicalId: string,
): readonly BoundDraftTarget[] {
  const matches: BoundDraftTarget[] = [];
  for (const draft of drafts) {
    if (draft.canonicalId === canonicalId && draft.projectId !== null) {
      matches.push({ draftId: draft.id, hostId: draft.target.hostId, projectId: draft.projectId });
    }
  }
  return matches;
}

/**
 * An unsubmitted composer. Only the confirmed native ID is persisted by the workspace store.
 * A `null` project means no project: `target.cwd` is empty and the first send asks the remote
 * Host to allocate its own directory, which it does not register as a project.
 */
export class RemoteProjectDraft {
  readonly id = "web-remote:draft-" + randomUUID();
  readonly createdAt = Date.now();
  lastUsed = this.createdAt;
  sending = false;
  selection?: ModelSelection;
  roleSlug?: string;
  private selectedHarnessName: string | undefined;
  private permissions: DraftPermissions | null = null;
  private permissionCalibration?: { harnessId: string; promise: Promise<void> };
  discarded = false;

  private catalogRequest?: Promise<RemoteDraftCatalog>;
  submission?: { key: string; result: Promise<unknown> };
  canonicalId?: string;
  uploadScope?: string;
  constructor(
    readonly workspaceId: string,
    readonly projectId: string | null,
    readonly target: Target,
    readonly displayName: string,
  ) {}
  ensureUploadScope(): string {
    this.uploadScope ??= randomUUID();
    return this.uploadScope;
  }
  private invokeCatalogLoader(load: RemoteDraftCatalogLoader): Promise<RemoteDraftCatalog> {
    return load.length === 0
      ? (load as () => Promise<RemoteDraftCatalog>)()
      : loadCatalog(this.target, load as Call);
  }
  invalidateCatalog(): void {
    delete this.catalogRequest;
  }
  catalog(load: RemoteDraftCatalogLoader) {
    this.catalogRequest ??= this.invokeCatalogLoader(load).catch((error: unknown) => {
      delete this.catalogRequest;
      throw error;
    });
    return this.catalogRequest;
  }
  async initialize(load: RemoteDraftCatalogLoader, permissions: RemoteDraftPermissionLoader) {
    const catalog = await this.catalog(load);
    if (!catalog.default) return;
    const selection = catalog.default;
    const controls = await permissions(selection.provider);
    this.selection = selection;
    this.selectedHarnessName = catalog.groups.find((g) => g.id === selection.provider)?.name;
    this.permissions = controls;
  }
  async select(
    request: Record<string, unknown>,
    load: RemoteDraftCatalogLoader,
    permissions?: RemoteDraftPermissionLoader,
  ) {
    const previous = this.selection;
    const roleSlug = requestedRoleSlug(request.roleSlug);
    const catalog = await this.catalog(load);
    if (this.submission || this.selection !== previous)
      throw new RpcError("session/busy", "The first message is already being sent.");
    const group = catalog.groups.find((g) => g.id === request.provider);
    const model =
      group?.models.find((m) => m.id === request.model) ??
      group?.models.find(
        (m) => m.fastModel === request.model || m.ultrafastModel === request.model,
      );
    const bindingRole = typeof roleSlug === "string";
    const peerRole =
      group?.id !== "codex" &&
      (bindingRole ||
        (roleSlug === undefined && this.roleSlug && group?.id === previous?.provider));
    const allowCustomRoleModel =
      bindingRole &&
      group !== undefined &&
      group.models.length > 0 &&
      typeof request.model === "string" &&
      request.model.trim().length > 0;
    if (
      !group ||
      typeof request.model !== "string" ||
      (!model && !allowCustomRoleModel) ||
      (request.reasoningEffort != null &&
        (!harnessThinkingOptionIdSchema.safeParse(request.reasoningEffort).success ||
          (model !== undefined &&
            !peerRole &&
            !model.reasoning?.efforts.some((e) => e.id === request.reasoningEffort))))
    )
      throw new RpcError("session/model-unavailable", "Choose a model from the remote project.");
    if (group.id !== previous?.provider) {
      delete this.permissionCalibration;
      const controls = permissions ? await permissions(group.id) : null;
      if (this.submission || this.selection !== previous)
        throw new RpcError("session/busy", "Draft selection changed.");
      this.permissions = controls;
    }
    this.selection = {
      provider: group.id,
      model: request.model,
      ...(typeof request.reasoningEffort === "string"
        ? { reasoningEffort: request.reasoningEffort }
        : {}),
    };
    this.selectedHarnessName = group.name;
    if (typeof roleSlug === "string") this.roleSlug = roleSlug;
    else if (roleSlug === null || group.id !== previous?.provider) delete this.roleSlug;
  }
  get permissionModes() {
    return this.permissions?.view.catalog?.modes;
  }

  selectPermission(modeId: string) {
    if (this.submission)
      throw new RpcError("session/busy", "The first message is already being sent.");
    const mode = this.permissionModes?.find((item) => item.id === modeId);
    if (!mode || !this.permissions)
      throw new RpcError("session/permission-unavailable", "Mode not advertised by this Harness.");
    delete this.permissionCalibration;
    this.permissions.modeId = modeId;
    return mode;
  }

  setPermissionCalibration(harnessId: string, promise: Promise<void>): void {
    this.permissionCalibration = { harnessId, promise };
    void promise.finally(() => {
      if (this.permissionCalibration?.promise === promise) {
        delete this.permissionCalibration;
      }
    });
  }

  markDiscarded(): void {
    this.discarded = true;
    delete this.permissionCalibration;
  }

  recalibratePermissions(
    harnessId: string,
    expectedModeId: string | undefined,
    next: DraftPermissions | null,
    allowSubmitting = false,
  ): boolean {
    if (
      this.discarded ||
      (!allowSubmitting && this.submission) ||
      this.canonicalId ||
      this.selection?.provider !== harnessId ||
      this.permissions?.modeId !== expectedModeId
    )
      return false;
    if (isDeepStrictEqual(this.permissions, next)) return false;
    this.permissions = next;
    return true;
  }

  async startOperation(
    load: RemoteDraftCatalogLoader,
    promptHint = "",
  ): Promise<RemoteSessionOperation> {
    // WSL projects use the distribution's defaults. Desktop provides no Harness catalog.
    if (this.projectId !== null && this.target.hostId.startsWith("remote-wsl:"))
      return { kind: "create", ...this.target };
    const selection: ModelSelection | undefined =
      this.selection ?? (await this.catalog(load)).default;
    if (!selection) {
      throw new RpcError("remote/no-harness", "No ready Harness in the selected remote project.");
    }
    if (this.permissionCalibration?.harnessId === selection.provider) {
      await this.permissionCalibration.promise.catch(() => undefined);
    }
    const { provider, model, reasoningEffort } = selection;
    const ref = harnessModelRefFromKey(model);
    const permissionModeId = this.permissions?.modeId;
    const roleFields =
      this.roleSlug === undefined
        ? {}
        : {
            roleSlug: this.roleSlug,
            ...(!reasoningEffort ? { thinkingOptionId: null as null } : {}),
          };
    const { cwd, ...host } = this.target;
    const base = {
      kind: "startSelected" as const,
      ...host,
      ...(this.projectId === null
        ? {
            projectlessWorkspace: {
              prompt: promptHint.slice(0, REMOTE_PROJECTLESS_PROMPT_HINT_MAX_LENGTH),
            },
          }
        : { cwd }),
      harnessId: provider,
    };
    if (provider !== "codex")
      return {
        ...base,
        ...roleFields,
        model: encodeHarnessPluginRoute(
          harnessPluginRouteSchema.parse({
            harnessId: provider,
            model: ref,
            thinkingOptionId: reasoningEffort,
            ...(permissionModeId ? { permissionModeId } : {}),
          }),
        ),
      };
    return {
      ...base,
      ...roleFields,
      model: ref.id,
      ...(ref.serviceTier ? { serviceTier: ref.serviceTier } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  summary(attachmentsSupported = false, color?: string, online = true) {
    return {
      sessionId: this.id,
      cwd: "",
      updatedAt: this.createdAt,
      running: false,
      blank: true,
      agentAvailable: true,
      projections: {
        kind: "cached",
        asOfSeq: 0,
        values: {
          ...defaultProjections(),
          modelSelection: { lastUsed: null, next: this.selection ?? null },
          draftRoleSlug: this.roleSlug ?? null,
          nativePermissions: this.permissions
            ? { ...this.permissions.view, locked: !online }
            : null,
          permissions: { currentValue: this.permissions?.modeId ?? "" },
          ...(this.selection
            ? {
                harnessIdentity: {
                  id: this.selection.provider,
                  name: this.selectedHarnessName ?? this.selection.provider,
                },
              }
            : {}),
          threadReference: { hostId: this.target.hostId },
          remoteHost: {
            hostId: this.target.hostId,
            displayName: this.displayName,
            state: online ? "connected" : "disconnected",
            ...(color !== undefined ? { color } : {}),
            filePreview: attachmentsSupported,
            workspaceFiles: false,
            officePreview: false,
          },
          nativeDiscovery: false,
          attachmentInput: { enabled: attachmentsSupported },
          ...(attachmentsSupported ? { imageLimits: WEB_IMAGE_LIMITS } : {}),
          sessionListMetadata: { blank: true, lastPromptAt: null },
        },
      },
    };
  }
  follow(sink: StreamSink, attachmentsSupported = false, color?: string, online = true) {
    sink.push({
      type: "snapshot",
      header: {
        version: 4,
        id: this.id,
        createdAt: this.createdAt,
        cwd: "",
        isSeeded: false,
        agentPreset: "standard",
      },
      cursor: -1,
      records: [],
      hasMore: false,
      projections: this.summary(attachmentsSupported, color, online).projections,
      assistantStream: { revision: 0 },
    });
  }
}
