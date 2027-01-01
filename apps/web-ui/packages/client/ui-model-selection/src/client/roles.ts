/**
 * Shared Role directory for every Role surface on this page: the Roles gallery,
 * the New Thread Harness picker, and the composer `@` menu read one store, so a
 * save or delete in one place shows everywhere without another fetch.
 */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import { publishRoleAvatars } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ModelProviderGroup, ModelSelection } from "@deepseek-ai/dsh-api-remotes/client";
import { roleModelToSelectionKey } from "@codexhost/shared-contracts/roles";
import { isModelRoute } from "./fast-model.ts";
import type {
  AgentRole,
  RoleAvatar,
  RoleCatalogEntry,
  RolesCatalogResult,
  RolesLikeResult,
  SaveAgentRoleInput,
  ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";

export type {
  AgentRole,
  RoleCatalogEntry,
  RolesCatalogResult,
  RolesLikeResult,
  SaveAgentRoleInput,
} from "@codexhost/shared-contracts";

/** Observable Role list and its load lifecycle. */
export interface AgentRoleState {
  readonly roles: readonly AgentRole[];
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly error: string | null;
}

/** A failed Role RPC, keeping the server's error code. */
export class RoleRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

async function roleCall<T>(method: string, args: Record<string, unknown>): Promise<T> {
  const response = await fetch(`api/codexhost/roles/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method: `codexhost/roles/${method}`,
      payload: { args },
    }),
  });
  if (!response.ok) throw new RoleRequestError(`HTTP ${String(response.status)}`, "http");
  const envelope = (await response.json()) as {
    result: { ok: true; value: T } | { ok: false; error: { message: string; code: string } };
  };
  if (!envelope.result.ok)
    throw new RoleRequestError(envelope.result.error.message, envelope.result.error.code);
  return envelope.result.value;
}

/** Switch or clear the Role of an active session without recreating its underlying Thread. */
export async function setThreadRole(
  sessionId: string,
  roleSlug: string | null,
): Promise<ThreadRoleSnapshot | null> {
  const { roleSnapshot } = await roleCall<{ roleSnapshot: ThreadRoleSnapshot | null }>(
    "setThread",
    { sessionId, roleSlug },
  );
  return roleSnapshot;
}

function sortRoles(roles: readonly AgentRole[]): AgentRole[] {
  return [...roles].sort((left, right) => left.name.localeCompare(right.name));
}

/** The page-wide Role directory; one instance lives on `ctx.modelDirectories.roles`. */
export class AgentRoleStore {
  readonly store: SnapshotStore<AgentRoleState> = createSnapshotStore<AgentRoleState>({
    roles: [],
    status: "idle",
    error: null,
  });
  private inflight: Promise<readonly AgentRole[]> | undefined;
  private stale = false;
  private mutationRevision = 0;

  constructor(private readonly hostId?: string) {}

  /**
   * Load the Role list once; concurrent callers share the in-flight read.
   * @param retryError - when true, retry after a previous failed read.
   * @returns the current Roles.
   */
  load(retryError = false): Promise<readonly AgentRole[]> {
    if (this.inflight !== undefined && !this.stale) return this.inflight;
    const state = this.store.getSnapshot();
    if (state.status === "ready" && !this.stale) return Promise.resolve(state.roles);
    if (!retryError && state.status === "error" && !this.stale) return Promise.resolve(state.roles);
    return this.refresh();
  }

  /** Re-read the list, e.g. after another tab changed it. */
  refresh(): Promise<readonly AgentRole[]> {
    if (this.inflight !== undefined) {
      this.stale = true;
      return this.inflight;
    }
    this.stale = false;
    const mutationRevision = this.mutationRevision;
    this.store.update((draft) => {
      if (draft.status !== "ready") draft.status = "loading";
      draft.error = null;
    });
    const locale =
      (typeof document !== "undefined" ? document.documentElement.lang : "") ||
      (typeof navigator !== "undefined" ? navigator.language : "");
    const args: Record<string, unknown> = {
      ...(this.hostId === undefined ? {} : { hostId: this.hostId }),
      ...(locale ? { locale } : {}),
    };
    const operation = roleCall<{ roles: AgentRole[] }>("list", args)
      .then(({ roles }) => {
        if (mutationRevision === this.mutationRevision) this.replace(roles);
        return this.store.getSnapshot().roles;
      })
      .catch((error: unknown) => {
        if (mutationRevision !== this.mutationRevision) return this.store.getSnapshot().roles;
        this.store.update((draft) => {
          draft.status = "error";
          draft.error = error instanceof Error ? error.message : String(error);
        });
        throw error;
      })
      .finally(() => {
        this.inflight = undefined;
        if (this.stale) void this.refresh().catch(() => undefined);
      });
    this.inflight = operation;
    return operation;
  }

  /**
   * Create or update a Role; the store reflects the saved Role immediately.
   * @param input - Role fields; omit `slug` to let the Host derive one.
   * @returns the persisted Role.
   */
  async save(input: SaveAgentRoleInput): Promise<AgentRole> {
    const { role } = await roleCall<{ role: AgentRole }>("save", { ...input });
    this.replaceAfterMutation([
      ...this.store.getSnapshot().roles.filter((r) => r.slug !== role.slug),
      role,
    ]);
    return role;
  }

  /**
   * Delete a Role; existing Threads keep their frozen Role snapshot.
   * @param slug - Role to remove.
   */
  async remove(slug: string): Promise<void> {
    await roleCall<{ deleted: boolean }>("delete", { slug });
    this.replaceAfterMutation(this.store.getSnapshot().roles.filter((role) => role.slug !== slug));
  }

  /** Fetch the curated Role catalog from the Host (cached with mirror fallback). */
  async loadCatalog(refresh = false): Promise<RolesCatalogResult> {
    return roleCall<RolesCatalogResult>("catalog", refresh ? { refresh: true } : {});
  }

  /** Record a like for a curated Role (enforced up to 5 per Role on the Host). */
  async likeCatalogRole(slug: string): Promise<RolesLikeResult> {
    return roleCall<RolesLikeResult>("like", { slug });
  }

  /**
   * Upload a custom portrait; the server validates type and size by content.
   * @param file - PNG, JPEG, or WebP image up to 2 MiB.
   * @returns the avatar reference to store on the Role.
   */
  async uploadAvatar(file: Blob): Promise<RoleAvatar> {
    const response = await fetch("api/codexhost/roles/avatar", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    const body = (await response.json().catch(() => ({}))) as {
      avatar?: string;
      error?: string;
    };
    if (!response.ok || typeof body.avatar !== "string")
      throw new RoleRequestError(body.error ?? `HTTP ${String(response.status)}`, "upload");
    return body.avatar as RoleAvatar;
  }

  private replaceAfterMutation(roles: readonly AgentRole[]): void {
    // A successful mutation is newer than any list already in flight. Keep its
    // acknowledged state and let that read's finally block pull a fresh catalog.
    this.mutationRevision += 1;
    if (this.inflight !== undefined) this.stale = true;
    this.replace(roles);
  }

  private replace(roles: readonly AgentRole[]): void {
    const sorted = sortRoles(roles);
    if (this.hostId === undefined) publishRoleAvatars(sorted);
    this.store.update((draft) => {
      draft.roles = sorted as AgentRole[];
      draft.status = "ready";
      draft.error = null;
    });
  }
}

/**
 * The draft selection a Role pre-fills: its Harness, its Model (or the user's
 * remembered/first Model of that Harness), and its Thinking option when set.
 * @param role - Role being selected.
 * @param group - the Role's Harness group from the ready catalog.
 * @param remembered - the user's last selection for that Harness, if any.
 * @returns the selection, or undefined when the Harness has no usable Model.
 */
export function roleModelSelection(
  role: Pick<AgentRole, "harnessId" | "model" | "thinkingOptionId">,
  group: ModelProviderGroup | undefined,
  remembered?: ModelSelection,
): ModelSelection | undefined {
  const models = group?.models ?? [];
  const findCatalogModel = (modelKey: string) =>
    models.find((m) => m.id === modelKey) ?? models.find((m) => isModelRoute(m, modelKey));
  const roleModelKey = role.model === undefined ? undefined : roleModelToSelectionKey(role.model);
  const catalogModel = roleModelKey === undefined ? undefined : findCatalogModel(roleModelKey);
  const rememberedModelKey = remembered?.model;
  const rememberedCatalogModel =
    rememberedModelKey === undefined ? undefined : findCatalogModel(rememberedModelKey);
  const defaultModelKey = group?.defaultModelId;
  const defaultCatalogModel =
    defaultModelKey === undefined ? undefined : findCatalogModel(defaultModelKey);
  const resolved =
    roleModelKey !== undefined
      ? { id: roleModelKey, reasoning: catalogModel?.reasoning }
      : rememberedCatalogModel !== undefined && rememberedModelKey !== undefined
        ? { id: rememberedModelKey, reasoning: rememberedCatalogModel.reasoning }
        : defaultCatalogModel !== undefined && defaultModelKey !== undefined
          ? { id: defaultModelKey, reasoning: defaultCatalogModel.reasoning }
          : models[0] !== undefined
            ? { id: models[0].id, reasoning: models[0].reasoning }
            : undefined;
  if (resolved === undefined) return undefined;
  const efforts = resolved.reasoning?.efforts ?? [];
  // External aliases can only be resolved by the owning Host.
  const roleThinking =
    role.harnessId !== "codex" ||
    (catalogModel === undefined && roleModelKey !== undefined) ||
    efforts.some((option) => option.id === role.thinkingOptionId)
      ? role.thinkingOptionId
      : undefined;
  const reasoningEffort =
    roleThinking ??
    (efforts.some((option) => option.id === remembered?.reasoningEffort)
      ? remembered?.reasoningEffort
      : undefined) ??
    resolved.reasoning?.defaultEffort;
  return {
    provider: role.harnessId,
    model: resolved.id,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}
