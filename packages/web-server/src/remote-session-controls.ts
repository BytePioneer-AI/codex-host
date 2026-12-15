import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  officialCodexModelRef,
  REMOTE_PEER_HOST_ID_PREFIX,
  harnessModelRefFromKey,
  harnessModelRefKey,
  sameHarnessModelRef,
  harnessInspectionSchema,
  threadInspectionSchema,
  type HarnessConfigurationState,
  type HarnessInspection,
  type HarnessModelRef,
  type ThreadInspection,
} from "@codexhost/shared-contracts";
import type { ChThreadView } from "./ch-thread-view.ts";
import { groupOf, type Inspection } from "./harnesses.ts";
import { nativePermissionView } from "./session-presentation.ts";
import { RpcError } from "./transport.ts";

const remoteHarnessDescriptorSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    icon: z.string().optional(),
  })
  .passthrough();

export interface RemoteControlsSnapshot {
  nativeSettings?: unknown;
  snapshotConfiguration?:
    | Pick<
        HarnessConfigurationState,
        "effectiveModel" | "effectiveThinkingOptionId" | "effectivePermissionModeId"
      >
    | undefined;
  configuration?: unknown;
  inspection?: unknown;
  harness?: unknown;
}

export interface RemoteControls {
  configuration?: ThreadInspection;
  // A base model ref synthesized for display does not confirm Standard.
  nativeModelWithoutTier?: string;
  inspection?: HarnessInspection;
  harness?: z.infer<typeof remoteHarnessDescriptorSchema>;
}

type ExternalThreadInspection = Extract<ThreadInspection, { owner: "external" }>;
export type RemoteConfigurationSetting =
  | { modelId: HarnessModelRef["id"]; serviceTier?: HarnessModelRef["serviceTier"] }
  | { thinkingOptionId: string }
  | { permissionModeId: string };

export interface RemoteControlsEntry {
  epoch?: string;
  controls?: RemoteControls;
  peerHarnessIdentity?: { id: string; name: string };
  identity: { hostId: string };
  online: boolean;
  archived?: boolean;
  row: Pick<ChThreadView["thread"], "modelProvider" | "parentThreadId" | "canAcceptDirectInput">;
}

export function isEditableThread(entry: RemoteControlsEntry): boolean {
  return !entry.archived && !entry.row.parentThreadId && entry.row.canAcceptDirectInput !== false;
}

export function parseRemoteControls(snapshot: RemoteControlsSnapshot): RemoteControls {
  const controls: RemoteControls = {};
  const configuration = threadInspectionSchema.safeParse(snapshot.configuration);
  if (configuration.success) controls.configuration = configuration.data;
  const native = z
    .object({
      model: z.string().min(1),
      serviceTier: z.string().nullable().optional(),
      reasoningEffort: z.string().nullable().optional(),
    })
    .safeParse(snapshot.nativeSettings);
  if (configuration.success && configuration.data.owner === "codex" && native.success) {
    try {
      const confirmed = configuration.data.effectiveModel;
      const { model, serviceTier } = native.data;
      const inheritedRef =
        serviceTier === undefined && confirmed && confirmed.id === model ? confirmed : undefined;
      const parsed = threadInspectionSchema.safeParse({
        ...configuration.data,
        effectiveModel: inheritedRef ?? officialCodexModelRef(model, serviceTier),
        ...(native.data.reasoningEffort
          ? { effectiveThinkingOptionId: native.data.reasoningEffort }
          : {}),
      });
      if (parsed.success) {
        controls.configuration = parsed.data;
        if (serviceTier === undefined && inheritedRef === undefined)
          controls.nativeModelWithoutTier = model;
      }
    } catch {
      /* Invalid optional native metadata must not block history. */
    }
  }
  if (controls.configuration?.owner === "codex" && snapshot.snapshotConfiguration) {
    // Native Thread inspection confirms ownership; the Peer snapshot confirms settings.
    const { effectiveModel, effectiveThinkingOptionId, effectivePermissionModeId } =
      snapshot.snapshotConfiguration;
    if (effectiveModel !== undefined) {
      controls.configuration.effectiveModel = effectiveModel;
      delete controls.nativeModelWithoutTier;
    }
    if (effectiveThinkingOptionId !== undefined)
      controls.configuration.effectiveThinkingOptionId = effectiveThinkingOptionId;
    if (effectivePermissionModeId !== undefined)
      controls.configuration.effectivePermissionModeId = effectivePermissionModeId;
  }
  const inspection = harnessInspectionSchema.safeParse(snapshot.inspection);
  if (inspection.success) controls.inspection = inspection.data;
  const harness = remoteHarnessDescriptorSchema.safeParse(snapshot.harness);
  if (harness.success) controls.harness = harness.data;
  return controls;
}

function sameOwner(a: ThreadInspection, b: ThreadInspection): boolean {
  if (a.owner !== b.owner) return false;
  return a.owner !== "external" || a.harnessId === (b as ExternalThreadInspection).harnessId;
}

/** Keep the last confirmed control metadata during a same-epoch partial read. */
export function mergeRemoteControls(
  previous: RemoteControls | undefined,
  next: RemoteControls,
  sameEpoch: boolean,
): RemoteControls {
  if (!sameEpoch || previous === undefined) return next;
  const previousConfiguration = previous.configuration;
  const nextConfiguration = next.configuration;
  if (
    previousConfiguration !== undefined &&
    nextConfiguration !== undefined &&
    !sameOwner(previousConfiguration, nextConfiguration)
  )
    return next;
  const confirmed =
    previousConfiguration?.owner === "codex" && previous.nativeModelWithoutTier === undefined
      ? previousConfiguration.effectiveModel
      : undefined;
  const configuration =
    nextConfiguration?.owner === "codex" &&
    next.nativeModelWithoutTier !== undefined &&
    confirmed &&
    confirmed.id === next.nativeModelWithoutTier
      ? { ...nextConfiguration, effectiveModel: confirmed }
      : (nextConfiguration ?? previousConfiguration);
  if (configuration === undefined) return next;
  const previousExternal =
    previousConfiguration?.owner === "external" ? previousConfiguration : undefined;
  const external = configuration.owner === "external" ? configuration : undefined;
  const previousHarness =
    external && previousExternal?.harnessId === external.harnessId ? previous.harness : undefined;
  const nextHarness =
    external && next.harness?.id === external.harnessId ? next.harness : undefined;
  const merged: RemoteControls = { configuration };
  if (configuration.owner === "codex" && previousConfiguration?.owner === "codex") {
    const {
      effectiveModel: model,
      effectiveThinkingOptionId: thinking,
      effectivePermissionModeId: permission,
      ...owner
    } = configuration;
    const effectiveModel = model ?? previousConfiguration.effectiveModel;
    const effectiveThinkingOptionId = thinking ?? previousConfiguration.effectiveThinkingOptionId;
    const effectivePermissionModeId = permission ?? previousConfiguration.effectivePermissionModeId;
    merged.configuration = {
      ...owner,
      ...(effectiveModel !== undefined ? { effectiveModel } : {}),
      ...(effectiveThinkingOptionId !== undefined ? { effectiveThinkingOptionId } : {}),
      ...(effectivePermissionModeId !== undefined ? { effectivePermissionModeId } : {}),
    };
  }
  const nativeModelWithoutTier =
    nextConfiguration === undefined ||
    (nextConfiguration.owner === "codex" && nextConfiguration.effectiveModel === undefined)
      ? previous.nativeModelWithoutTier
      : configuration === nextConfiguration
        ? next.nativeModelWithoutTier
        : undefined;
  if (nativeModelWithoutTier !== undefined) merged.nativeModelWithoutTier = nativeModelWithoutTier;
  const inspection = next.inspection ?? previous.inspection;
  if (inspection !== undefined) merged.inspection = inspection;
  const harness = nextHarness ?? previousHarness;
  if (harness !== undefined) merged.harness = harness;
  return merged;
}

export function remoteHarnessIdentity(
  entry: RemoteControlsEntry,
): { id: string; name: string; icon?: string } | undefined {
  const configuration = entry.controls?.configuration;
  if (configuration?.owner === "external") {
    const descriptor =
      entry.controls?.harness?.id === configuration.harnessId ? entry.controls.harness : undefined;
    return {
      id: configuration.harnessId,
      name: descriptor?.name ?? entry.peerHarnessIdentity?.name ?? configuration.harnessId,
      ...(descriptor?.icon ? { icon: descriptor.icon } : {}),
    };
  }
  if (configuration?.owner === "codex") return { id: "codex", name: "Codex" };
  if (entry.peerHarnessIdentity) return entry.peerHarnessIdentity;
  if (entry.row.modelProvider !== "codexhost") return { id: "codex", name: "Codex" };
  return undefined;
}

export function viewHarnessId(entry: RemoteControlsEntry): string {
  const configuration = entry.controls?.configuration;
  if (configuration?.owner === "external") return configuration.harnessId;
  if (configuration?.owner === "codex") return "codex";
  if (entry.peerHarnessIdentity) return entry.peerHarnessIdentity.id;
  if (entry.row.modelProvider !== "codexhost") return "codex";
  // A remote row without ownership metadata is still a remote row. Do not
  // give it the local Codex view or local control semantics.
  return "remote";
}

function remotePermissionView(entry: RemoteControlsEntry) {
  const configuration = entry.controls?.configuration;
  const inspection = entry.controls?.inspection;
  if (
    !entry.online ||
    !isEditableThread(entry) ||
    !configuration ||
    inspection?.status !== "ready" ||
    !inspection.permissionModes?.modes.length ||
    (configuration.owner === "codex" &&
      (!configuration.effectivePermissionModeId ||
        !entry.identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)))
  )
    return null;
  return nativePermissionView(
    configuration.owner === "codex" ? "codex" : configuration.harnessId,
    inspection as Inspection,
    true,
    inspection.capabilities.configuration,
  );
}

export function selectableRemotePermissionModes(entry: RemoteControlsEntry) {
  const view = remotePermissionView(entry);
  return view?.selectable && !view.locked ? view.catalog?.modes : undefined;
}

export function applyRemoteControls(entry: RemoteControlsEntry, view: ChThreadView): void {
  const configuration = entry.controls?.configuration;
  view.log.setProjection("nativePermissions", remotePermissionView(entry));
  view.log.setProjection("permissions", {
    currentValue: configuration?.effectivePermissionModeId ?? "",
  });
  const selection =
    configuration?.effectiveModel === undefined
      ? null
      : {
          provider: configuration.owner === "external" ? configuration.harnessId : "codex",
          model: harnessModelRefKey(configuration.effectiveModel),
          ...(configuration.effectiveThinkingOptionId
            ? { reasoningEffort: configuration.effectiveThinkingOptionId }
            : {}),
        };
  view.log.setProjection("modelSelection", { lastUsed: selection, next: selection });
}

export function modelConfiguration(entry: RemoteControlsEntry) {
  const configuration = entry.controls?.configuration;
  if (!configuration)
    throw new RpcError("remote/unsupported", "Remote model configuration is unavailable.");
  return {
    ...configuration,
    harnessId: configuration.owner === "codex" ? "codex" : configuration.harnessId,
  };
}

export function remoteModelCatalog(entry: RemoteControlsEntry) {
  const configuration = modelConfiguration(entry);
  const inspection = entry.controls?.inspection;
  const sessionCatalog =
    configuration.owner === "external" &&
    configuration.catalog &&
    configuration.catalog.models.length > 0
      ? configuration.catalog
      : undefined;
  const catalog =
    sessionCatalog ?? (inspection?.status === "ready" ? inspection.catalog : undefined);
  if (!catalog)
    throw new RpcError(
      "remote/unsupported",
      "Remote Harness model discovery is unavailable for this Thread.",
    );
  if (configuration.owner === "codex" && !configuration.effectiveModel)
    throw new RpcError("remote/unsupported", "Remote Codex has not reported its current model.");
  const group = groupOf(
    configuration.harnessId,
    remoteHarnessIdentity(entry)?.name ?? configuration.harnessId,
    { catalog },
  );
  const ref = configuration.effectiveModel ?? catalog.defaultModel;
  const model = ref ? harnessModelRefKey(ref) : group.models[0]?.id;
  if (!model) throw new RpcError("remote/unsupported", "Remote Harness has no advertised models.");
  return {
    default: { provider: configuration.harnessId, model },
    routableProviders: [configuration.harnessId],
    groups: [group],
    failures: [],
  };
}

export async function selectRemoteModel(
  id: string,
  entry: RemoteControlsEntry,
  request: Record<string, unknown>,
  configure: (entry: RemoteControlsEntry, setting: RemoteConfigurationSetting) => Promise<void>,
  refresh: (id: string) => Promise<unknown>,
): Promise<Record<string, never>> {
  const epoch = entry.epoch;
  const configuration = modelConfiguration(entry);
  if (typeof request.provider !== "string" || request.provider !== configuration.harnessId)
    throw new RpcError(
      "session/model-unavailable",
      "The selected model belongs to a different Harness.",
    );
  if (typeof request.model !== "string" || !request.model)
    throw new RpcError("session/model-unavailable", "A remote model is required.");
  if (
    request.reasoningEffort !== undefined &&
    (typeof request.reasoningEffort !== "string" || !request.reasoningEffort)
  )
    throw new RpcError("session/model-unavailable", "The remote thinking option is invalid.");
  const model = harnessModelRefFromKey(request.model);
  let changed = false;
  let refreshedAfterModel = false;
  let currentConfiguration = configuration;
  const switchedModel =
    !sameHarnessModelRef(currentConfiguration.effectiveModel, model) ||
    entry.controls?.nativeModelWithoutTier !== undefined;
  if (switchedModel) {
    await configure(entry, {
      modelId: model.id,
      ...(model.serviceTier ? { serviceTier: model.serviceTier } : {}),
    });
    changed = true;
    if (typeof request.reasoningEffort === "string") {
      try {
        await refresh(id);
        if (entry.epoch !== epoch)
          throw new Error("Remote connection changed during model selection");
        currentConfiguration = modelConfiguration(entry);
        refreshedAfterModel = true;
      } catch {
        throw new RpcError(
          "remote/configuration-incomplete",
          "Model change was confirmed, but Thinking was not completed. Refresh before deciding whether to retry.",
        );
      }
    }
  }
  const availableThinkingOptions =
    currentConfiguration.owner === "external"
      ? currentConfiguration.availableThinkingOptions
      : undefined;
  const skipThinkingAfterModelSwitch =
    switchedModel &&
    availableThinkingOptions !== undefined &&
    !availableThinkingOptions.some((option) => option.id === request.reasoningEffort);
  if (
    typeof request.reasoningEffort === "string" &&
    (!changed || refreshedAfterModel) &&
    !skipThinkingAfterModelSwitch &&
    request.reasoningEffort !== currentConfiguration.effectiveThinkingOptionId
  ) {
    await configure(entry, { thinkingOptionId: request.reasoningEffort });
    changed = true;
    refreshedAfterModel = false;
  }
  if (changed && !refreshedAfterModel) await refresh(id).catch(() => undefined);
  return {};
}

export async function executeRemoteCommand(
  id: string,
  entry: RemoteControlsEntry,
  request: Record<string, unknown>,
  configure: (entry: RemoteControlsEntry, setting: RemoteConfigurationSetting) => Promise<void>,
  refresh: (id: string) => Promise<unknown>,
): Promise<unknown> {
  if (typeof request.line !== "string") return undefined;
  const match = /^\/permission\s+(.+)$/u.exec(request.line);
  if (!match) return undefined;
  const modeId = match[1]?.trim() ?? "";
  const mode = selectableRemotePermissionModes(entry)?.find((value) => value.id === modeId);
  if (!mode)
    throw new RpcError(
      "session/permission-unavailable",
      "Mode is not selectable for this remote Harness Thread.",
    );
  await configure(entry, { permissionModeId: modeId });
  await refresh(id).catch(() => undefined);
  return { commandId: randomUUID(), result: { kind: "success", text: mode.label } };
}
