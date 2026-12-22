import {
  groupsInspectMemberConfigResultSchema,
  groupsUpdateMemberConfigResultSchema,
  harnessConfigurationStateSchema,
  type GroupMember,
  type GroupMemberConfigCapabilities,
  type GroupMemberConfigSnapshot,
  type GroupRoom,
  type GroupsInspectMemberConfigResult,
  type GroupsUpdateMemberConfigParams,
  type GroupsUpdateMemberConfigResult,
  type HarnessConfigurationState,
  type HarnessId,
  type HarnessInspection,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOption,
  type HarnessThinkingOptionId,
  type HostThreadId,
  type RemotePeerHostId,
  sameHarnessModelRef,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

export interface InspectedGroupMemberThread {
  readonly cwd?: string | undefined;
  readonly effectiveModel?: HarnessModelRef | undefined;
  readonly resolvedModelLabel?: string | undefined;
  readonly effectiveThinkingOptionId?: HarnessThinkingOptionId | undefined;
  readonly availableThinkingOptions?: readonly HarnessThinkingOption[] | undefined;
  readonly effectivePermissionModeId?: HarnessPermissionModeId | undefined;
  readonly catalog?: HarnessModelCatalog | undefined;
  readonly capabilities?: GroupMemberConfigCapabilities | undefined;
  readonly running?: boolean | undefined;
  readonly error?: string | undefined;
}

export interface GroupMemberConfigAccess {
  normalizeSelection?(
    member: GroupMember,
    selection: GroupsUpdateMemberConfigParams,
  ): Promise<Pick<GroupsUpdateMemberConfigParams, "model" | "thinkingOptionId">>;
  inspectThread(member: GroupMember): Promise<InspectedGroupMemberThread>;
  inspectHarness(
    harnessId: HarnessId,
    cwd?: string,
    hostId?: RemotePeerHostId,
  ): Promise<HarnessInspection>;
  isBusy(threadId: HostThreadId, hostId?: RemotePeerHostId): boolean;
  selectModel(
    threadId: HostThreadId,
    model: HarnessModelRef,
    hostId?: RemotePeerHostId,
  ): Promise<HarnessConfigurationState>;
  selectThinking(
    threadId: HostThreadId,
    thinkingOptionId: string,
    hostId?: RemotePeerHostId,
  ): Promise<HarnessConfigurationState>;
  selectPermissionMode(
    threadId: HostThreadId,
    permissionModeId: string,
    hostId?: RemotePeerHostId,
  ): Promise<HarnessConfigurationState>;
}

export const DEFAULT_MEMBER_HARNESS_INSPECT_TTL_MS = 60_000;

export interface CachedMemberHarnessInspector {
  inspect(
    harnessId: HarnessId,
    cwd?: string,
    hostId?: RemotePeerHostId,
  ): Promise<HarnessInspection>;
  invalidate(harnessId?: string, hostId?: RemotePeerHostId): void;
}

/**
 * Short-TTL in-memory cache + in-flight coalescing for full-catalog member Harness inspections.
 * Only `status === "ready"` results are cached so transient errors retry immediately.
 */
export function createCachedMemberHarnessInspector(
  inspectHarness: (
    harnessId: HarnessId,
    cwd?: string,
    hostId?: RemotePeerHostId,
  ) => Promise<HarnessInspection>,
  options: { readonly ttlMs?: number; readonly now?: () => number } = {},
): CachedMemberHarnessInspector {
  const ttlMs = options.ttlMs ?? DEFAULT_MEMBER_HARNESS_INSPECT_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<
    string,
    { readonly expiresAt: number; readonly value: HarnessInspection }
  >();
  const inFlight = new Map<string, Promise<HarnessInspection>>();

  return {
    inspect(
      harnessId: HarnessId,
      cwd?: string,
      hostId?: RemotePeerHostId,
    ): Promise<HarnessInspection> {
      const key = `${hostId ?? "local"}\0${harnessId}\0${cwd ?? ""}`;
      const cached = entries.get(key);
      if (cached && cached.expiresAt > now()) {
        return Promise.resolve(cached.value);
      }
      if (cached) entries.delete(key);

      const pending = inFlight.get(key);
      if (pending) return pending;

      const request = (
        hostId !== undefined
          ? inspectHarness(harnessId, cwd, hostId)
          : inspectHarness(harnessId, cwd)
      )
        .then((result) => {
          if (inFlight.get(key) === request && result.status === "ready") {
            entries.set(key, { expiresAt: now() + ttlMs, value: result });
          }
          return result;
        })
        .finally(() => {
          if (inFlight.get(key) === request) {
            inFlight.delete(key);
          }
        });
      inFlight.set(key, request);
      return request;
    },
    invalidate(harnessId?: string, hostId?: RemotePeerHostId): void {
      if (harnessId === undefined && hostId === undefined) {
        entries.clear();
        inFlight.clear();
        return;
      }
      const matches = (key: string) => {
        const [entryHost, entryHarness] = key.split("\0");
        if (hostId !== undefined && entryHost !== hostId) return false;
        if (harnessId !== undefined && entryHarness !== harnessId) return false;
        return true;
      };
      for (const key of entries.keys()) {
        if (matches(key)) entries.delete(key);
      }
      for (const key of inFlight.keys()) {
        if (matches(key)) inFlight.delete(key);
      }
    },
  };
}

function errorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function mergeConfigurationState(
  base: HarnessConfigurationState,
  next: HarnessConfigurationState,
): HarnessConfigurationState {
  const availableThinkingOptions =
    next.availableThinkingOptions ??
    (next.effectiveModel !== undefined && base.effectiveModel !== undefined
      ? undefined
      : base.availableThinkingOptions);
  const effectiveThinkingOptionId =
    next.effectiveThinkingOptionId ??
    (availableThinkingOptions === undefined ||
    (base.effectiveThinkingOptionId !== undefined &&
      availableThinkingOptions.some(({ id }) => id === base.effectiveThinkingOptionId))
      ? base.effectiveThinkingOptionId
      : undefined);
  return harnessConfigurationStateSchema.parse({
    ...((next.effectiveModel ?? base.effectiveModel)
      ? { effectiveModel: next.effectiveModel ?? base.effectiveModel }
      : {}),
    ...((next.resolvedModelLabel ?? base.resolvedModelLabel)
      ? { resolvedModelLabel: next.resolvedModelLabel ?? base.resolvedModelLabel }
      : {}),
    ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
    ...(availableThinkingOptions ? { availableThinkingOptions } : {}),
    ...((next.effectivePermissionModeId ?? base.effectivePermissionModeId)
      ? {
          effectivePermissionModeId:
            next.effectivePermissionModeId ?? base.effectivePermissionModeId,
        }
      : {}),
  });
}

export async function inspectGroupMembersConfig(
  room: GroupRoom,
  access: Pick<GroupMemberConfigAccess, "inspectThread" | "inspectHarness">,
  memberId?: string,
): Promise<GroupsInspectMemberConfigResult> {
  const activeMembers = room.members.filter((member) => member.status !== "removed");
  const targets =
    memberId !== undefined
      ? activeMembers.filter((member) => member.memberId === memberId)
      : activeMembers;
  if (memberId !== undefined && targets.length === 0) {
    throw new DelegationControlError("THREAD_NOT_FOUND", "Group member not found");
  }

  const harnessCache = new Map<string, Promise<HarnessInspection>>();
  const readHarness = (
    harnessId: HarnessId,
    cwd?: string,
    hostId?: RemotePeerHostId,
  ): Promise<HarnessInspection> => {
    const key = `${hostId ?? "local"}\0${harnessId}\0${cwd ?? ""}`;
    let pending = harnessCache.get(key);
    if (!pending) {
      pending = (
        hostId !== undefined
          ? access.inspectHarness(harnessId, cwd, hostId)
          : access.inspectHarness(harnessId, cwd)
      ).catch((error): HarnessInspection => ({
        status: "error",
        error: {
          code: "unavailable",
          message: errorMessage(error, `Harness '${harnessId}' is unavailable`),
          retryable: true,
        },
      }));
      harnessCache.set(key, pending);
    }
    return pending;
  };

  const snapshots: GroupMemberConfigSnapshot[] = await Promise.all(
    targets.map(async (member): Promise<GroupMemberConfigSnapshot> => {
      let threadInfo: InspectedGroupMemberThread;
      try {
        threadInfo = await access.inspectThread(member);
      } catch (error) {
        threadInfo = {
          error: errorMessage(error, "Unable to inspect member Thread"),
        };
      }
      const cwd =
        threadInfo.cwd ?? member.cwd ?? (member.hostId === undefined ? room.defaultCwd : undefined);
      const harness = await readHarness(member.harnessId, cwd, member.hostId);
      const ready = harness.status === "ready" ? harness : undefined;
      const catalog = threadInfo.catalog ?? ready?.catalog;
      const permissionModes = ready?.permissionModes;
      const capabilities = threadInfo.capabilities ?? ready?.capabilities.configuration;
      const error =
        threadInfo.error ?? (harness.status !== "ready" ? harness.error.message : undefined);

      return {
        memberId: member.memberId,
        threadId: member.threadId,
        ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
        harnessId: member.harnessId,
        ...(cwd ? { cwd } : {}),
        ...(threadInfo.effectiveModel ? { effectiveModel: threadInfo.effectiveModel } : {}),
        ...(threadInfo.resolvedModelLabel
          ? { resolvedModelLabel: threadInfo.resolvedModelLabel }
          : {}),
        ...(threadInfo.effectiveThinkingOptionId
          ? { effectiveThinkingOptionId: threadInfo.effectiveThinkingOptionId }
          : {}),
        ...(threadInfo.availableThinkingOptions
          ? { availableThinkingOptions: [...threadInfo.availableThinkingOptions] }
          : {}),
        ...(threadInfo.effectivePermissionModeId
          ? { effectivePermissionModeId: threadInfo.effectivePermissionModeId }
          : {}),
        ...(catalog ? { catalog } : {}),
        ...(permissionModes ? { permissionModes } : {}),
        ...(capabilities ? { capabilities } : {}),
        ...(threadInfo.running !== undefined ? { running: threadInfo.running } : {}),
        ...(error ? { error } : {}),
      };
    }),
  );

  return groupsInspectMemberConfigResultSchema.parse({
    roomId: room.roomId,
    members: snapshots,
  });
}

export async function updateGroupMemberConfig(
  room: GroupRoom,
  params: GroupsUpdateMemberConfigParams,
  access: Pick<
    GroupMemberConfigAccess,
    "isBusy" | "selectModel" | "selectThinking" | "selectPermissionMode"
  > &
    Partial<Pick<GroupMemberConfigAccess, "inspectThread" | "normalizeSelection">>,
): Promise<GroupsUpdateMemberConfigResult> {
  const member = room.members.find(
    (candidate) => candidate.memberId === params.memberId && candidate.status !== "removed",
  );
  if (!member) {
    throw new DelegationControlError("THREAD_NOT_FOUND", "Group member not found");
  }
  const busy =
    member.hostId !== undefined
      ? access.isBusy(member.threadId, member.hostId)
      : access.isBusy(member.threadId);
  if (busy) {
    throw new DelegationControlError(
      "THREAD_BUSY",
      "Member is currently working; wait for the current turn to finish before changing settings.",
    );
  }

  if (member.hostId === undefined && params.model && access.normalizeSelection) {
    params = { ...params, ...(await access.normalizeSelection(member, params)) };
  }
  let previousModel: HarnessModelRef | undefined;
  if (params.model !== undefined && params.thinkingOptionId !== undefined && access.inspectThread) {
    try {
      previousModel = (await access.inspectThread(member))?.effectiveModel;
    } catch {
      previousModel = undefined;
    }
  }

  let configuration: HarnessConfigurationState = {};
  if (params.model !== undefined) {
    configuration = mergeConfigurationState(
      configuration,
      member.hostId !== undefined
        ? await access.selectModel(member.threadId, params.model, member.hostId)
        : await access.selectModel(member.threadId, params.model),
    );
  }
  const switchedModel =
    params.model !== undefined &&
    previousModel !== undefined &&
    !sameHarnessModelRef(previousModel, params.model);
  const modelRejectsThinking =
    switchedModel &&
    configuration.availableThinkingOptions !== undefined &&
    !configuration.availableThinkingOptions.some((option) => option.id === params.thinkingOptionId);
  if (
    params.thinkingOptionId !== undefined &&
    !modelRejectsThinking &&
    (params.model === undefined ||
      params.thinkingOptionId !== configuration.effectiveThinkingOptionId)
  ) {
    configuration = mergeConfigurationState(
      configuration,
      member.hostId !== undefined
        ? await access.selectThinking(member.threadId, params.thinkingOptionId, member.hostId)
        : await access.selectThinking(member.threadId, params.thinkingOptionId),
    );
  }
  if (params.permissionModeId !== undefined) {
    configuration = mergeConfigurationState(
      configuration,
      member.hostId !== undefined
        ? await access.selectPermissionMode(member.threadId, params.permissionModeId, member.hostId)
        : await access.selectPermissionMode(member.threadId, params.permissionModeId),
    );
  }

  return groupsUpdateMemberConfigResultSchema.parse({
    roomId: room.roomId,
    memberId: member.memberId,
    threadId: member.threadId,
    ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
    configuration,
  });
}
