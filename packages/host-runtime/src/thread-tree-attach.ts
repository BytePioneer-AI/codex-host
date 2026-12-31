import {
  MappingStoreError,
  type StoredSectionPlacementV1,
  type StoredThreadSection,
} from "@codexhost/mapping-store";
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  clientThreadTreeAttachParamsSchema,
  clientThreadTreeDetachParamsSchema,
  isArchivedOfficialThread,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import {
  externalPinIds,
  PINNED_THREAD_SECTION_ID,
  type ThreadPins,
} from "./external-thread-pins.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import { bumpSectionMutationEpoch, moveThreadSection } from "./external-thread-sections.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface ThreadTreeAttachDeps {
  readonly repository: ExternalThreadRepository;
  readonly threadPins: ThreadPins;
  readonly officialGatePhase: () => string;
  readonly requestOfficial: (method: string, params: JsonObject) => Promise<JsonObject>;
  readonly runSectionOperation: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly delegationLineage: (
    parentHostThreadId: HostThreadId,
  ) => Promise<"local" | "peer" | "unverified">;
  readonly isOfficialRuntimeUnavailableError: (error: unknown) => boolean;
  readonly deletePendingSectionMove: (threadId: string) => void;
  readonly publishSectionsChanged: () => Promise<void>;
  readonly emitChanged: (
    threadId: string,
    event: "codexhost/thread/pins/changed" | "codexhost/thread/tree/changed",
  ) => void;
  readonly diagnose: (error: unknown) => void;
}

function hasNativeSubagentSource(thread: Record<string, unknown>): boolean {
  if (typeof thread.parentThreadId === "string" && thread.parentThreadId.length > 0) return true;
  const source = isRecord(thread.source) ? thread.source : undefined;
  const subAgent =
    source && isRecord(source.subAgent)
      ? source.subAgent
      : source && isRecord(source.subagent)
        ? source.subagent
        : undefined;
  const spawn =
    subAgent && isRecord(subAgent.thread_spawn)
      ? subAgent.thread_spawn
      : subAgent && isRecord(subAgent.threadSpawn)
        ? subAgent.threadSpawn
        : undefined;
  return Boolean(
    spawn &&
    ((typeof spawn.parent_thread_id === "string" && spawn.parent_thread_id.length > 0) ||
      (typeof spawn.parentThreadId === "string" && spawn.parentThreadId.length > 0)),
  );
}

async function readAttachableThreadInfo(
  deps: ThreadTreeAttachDeps,
  threadId: HostThreadId,
): Promise<
  | { ok: true; kind: "external" | "native"; sectionId: string | null }
  | { ok: false; code: number; message: string }
> {
  const record = await deps.repository.find(threadId);
  if (record) {
    if (record.archived) {
      return {
        ok: false,
        code: -32078,
        message: "Archived Threads cannot be moved in the tree.",
      };
    }
    if (record.subagent) {
      return {
        ok: false,
        code: -32078,
        message: "Native subagent Threads cannot be moved in the tree.",
      };
    }
    if (record.attachedToThreadId) {
      return {
        ok: false,
        code: -32078,
        message: "Side Chat Threads cannot be moved in the tree.",
      };
    }
    const placements = await deps.repository.listSectionPlacements();
    const sectionId =
      placements.find((entry) => entry.hostThreadId === threadId)?.section.id ?? null;
    return { ok: true, kind: "external", sectionId };
  }
  let response: JsonObject;
  try {
    response = await deps.requestOfficial("thread/read", { threadId, includeTurns: false });
  } catch (error) {
    if (deps.isOfficialRuntimeUnavailableError(error)) {
      return { ok: false, code: -32081, message: "Native Threads are unavailable." };
    }
    throw error;
  }
  const thread = (response.result as JsonObject | undefined)?.thread;
  if (!isRecord(thread) || thread.id !== threadId) {
    return { ok: false, code: -32078, message: "Thread was not found." };
  }
  if (isArchivedOfficialThread(thread)) {
    return { ok: false, code: -32078, message: "Archived Threads cannot be moved in the tree." };
  }
  if (hasNativeSubagentSource(thread)) {
    return {
      ok: false,
      code: -32078,
      message: "Native subagent Threads cannot be moved in the tree.",
    };
  }
  if (typeof thread.attachedToThreadId === "string" && thread.attachedToThreadId.length > 0) {
    return {
      ok: false,
      code: -32078,
      message: "Side Chat Threads cannot be moved in the tree.",
    };
  }
  const section = isRecord(thread.section) ? thread.section : null;
  const sectionId = typeof section?.id === "string" ? section.id : null;
  return { ok: true, kind: "native", sectionId };
}

async function validateAttachDelegationEndpoint(
  deps: ThreadTreeAttachDeps,
  endpointId: HostThreadId,
): Promise<{ ok: true } | { ok: false; code: number; message: string }> {
  const delegation = await deps.repository.getDelegationByChild(endpointId);
  if (!delegation) return { ok: true };
  const lineage = await deps.delegationLineage(delegation.parentHostThreadId);
  if (lineage === "unverified") {
    return { ok: false, code: -32078, message: "Cannot verify delegation lineage." };
  }
  if (lineage === "peer") {
    return {
      ok: false,
      code: -32078,
      message: "Remote peer-originated Threads cannot be moved.",
    };
  }
  if (delegation.status === "creating") {
    return {
      ok: false,
      code: -32078,
      message: "Delegated Thread is still starting; retry once ready.",
    };
  }
  return { ok: true };
}

async function clearCustomSectionForAttach(
  deps: ThreadTreeAttachDeps,
  threadId: HostThreadId,
  sectionId: string,
  movingExternal: boolean,
): Promise<boolean> {
  const [records, placements, localDefinitionsList] = await Promise.all([
    deps.repository.listSummaries(),
    deps.repository.listSectionPlacements(),
    movingExternal
      ? deps.repository.listSectionDefinitions()
      : Promise.resolve<StoredThreadSection[]>([]),
  ]);
  const localDefinitions =
    localDefinitionsList.length > 0
      ? new Map(localDefinitionsList.map((section) => [section.id, section]))
      : undefined;
  const skipOfficialOrder = movingExternal
    ? (id: string) => (localDefinitions?.has(id) ?? false) || deps.officialGatePhase() !== "ready"
    : undefined;
  const preserveSourceAnchors =
    movingExternal &&
    deps.officialGatePhase() !== "ready" &&
    !(localDefinitions?.has(sectionId) ?? false);
  const outcome = await moveThreadSection({
    move: { threadId, sectionId: null, beforeThreadId: null },
    custom: { currentSectionId: sectionId },
    movingExternal,
    externalThreadIds: new Set(records.map((record) => record.hostThreadId)),
    placements,
    ...(localDefinitions ? { localDefinitions } : {}),
    ...(skipOfficialOrder ? { skipOfficialOrder } : {}),
    ...(preserveSourceAnchors ? { preserveSourceAnchors: true } : {}),
    requestOfficial: deps.requestOfficial,
    savePlacements: (next) => deps.repository.replaceSectionPlacements(next),
    now: new Date(),
  });
  if (outcome.kind === "unchanged") return false;
  if (outcome.kind === "error") {
    throw new Error(String(outcome.error.message));
  }
  if (outcome.kind === "forward") {
    const response = await deps.requestOfficial("thread/section/move", {
      threadId,
      sectionId: null,
    });
    if (response.error) throw new Error(errorMessage(response.error));
    deps.deletePendingSectionMove(threadId);
    return true;
  }
  if (outcome.kind === "needs-readback") {
    const recovered = await outcome
      .recover(() => deps.repository.listSectionPlacements())
      .catch(() => false);
    if (!recovered) {
      throw new Error("Section move outcome is unknown; refresh before retrying", {
        cause: outcome.cause,
      });
    }
    deps.deletePendingSectionMove(threadId);
    return true;
  }
  if (outcome.persistError !== undefined) deps.diagnose(outcome.persistError);
  deps.deletePendingSectionMove(threadId);
  return true;
}

async function restorePinAfterAttachRollback(
  deps: ThreadTreeAttachDeps,
  threadId: HostThreadId,
  isExternal: boolean,
  previousPinPlacements: readonly StoredSectionPlacementV1[] | null,
): Promise<void> {
  try {
    if (isExternal) {
      if (!previousPinPlacements) return;
      const currentPlacements = await deps.repository.listSectionPlacements();
      const stillPinned = currentPlacements.some(
        (entry) => entry.hostThreadId === threadId && entry.section.id === PINNED_THREAD_SECTION_ID,
      );
      if (stillPinned) return;
      await deps.repository.replaceSectionPlacements([...previousPinPlacements]);
      bumpSectionMutationEpoch();
      deps.threadPins.invalidate();
      deps.emitChanged(threadId, "codexhost/thread/pins/changed");
      deps.emitChanged(threadId, "codexhost/thread/tree/changed");
      return;
    }
    const response = await deps.requestOfficial("thread/read", {
      threadId,
      includeTurns: false,
    });
    if (response.error) {
      deps.emitChanged(threadId, "codexhost/thread/pins/changed");
      deps.emitChanged(threadId, "codexhost/thread/tree/changed");
      return;
    }
    const thread = (response.result as JsonObject | undefined)?.thread;
    const section = isRecord(thread) && isRecord(thread.section) ? thread.section : null;
    if (section?.id === PINNED_THREAD_SECTION_ID) return;
    await deps.threadPins.set(threadId, true);
    deps.emitChanged(threadId, "codexhost/thread/pins/changed");
    deps.emitChanged(threadId, "codexhost/thread/tree/changed");
  } catch (pinRollbackError) {
    deps.diagnose(pinRollbackError);
    deps.emitChanged(threadId, "codexhost/thread/pins/changed");
    deps.emitChanged(threadId, "codexhost/thread/tree/changed");
  }
}

export async function handleThreadTreeAttach(
  request: JsonRpcRequest,
  deps: ThreadTreeAttachDeps,
): Promise<JsonObject> {
  const parsed = clientThreadTreeAttachParamsSchema.safeParse(request.params ?? {});
  if (
    !parsed.success ||
    isSyntheticOrigin(parsed.data.threadId) ||
    isSyntheticOrigin(parsed.data.parentThreadId)
  ) {
    return rpcError(request, -32602, "Invalid Thread attach parameters.");
  }
  const { threadId, parentThreadId } = parsed.data;
  const setPlacement = deps.repository.setThreadTreePlacement?.bind(deps.repository);
  if (!setPlacement) {
    return rpcError(request, -32601, "Host does not support attaching Threads.");
  }
  try {
    return await deps.runSectionOperation(async () => {
      const [childInfo, parentInfo, childDelegationCheck, parentDelegationCheck] =
        await Promise.all([
          readAttachableThreadInfo(deps, threadId),
          readAttachableThreadInfo(deps, parentThreadId),
          validateAttachDelegationEndpoint(deps, threadId),
          validateAttachDelegationEndpoint(deps, parentThreadId),
        ]);
      if (!childInfo.ok) return rpcError(request, childInfo.code, childInfo.message);
      if (!parentInfo.ok) return rpcError(request, parentInfo.code, parentInfo.message);
      if (!childDelegationCheck.ok) {
        return rpcError(request, childDelegationCheck.code, childDelegationCheck.message);
      }
      if (!parentDelegationCheck.ok) {
        return rpcError(request, parentDelegationCheck.code, parentDelegationCheck.message);
      }

      let pinnedIds: string[];
      try {
        pinnedIds = await deps.threadPins.list({ forceRefresh: true });
      } catch (error) {
        if (
          childInfo.kind !== "external" ||
          parentInfo.kind !== "external" ||
          !deps.isOfficialRuntimeUnavailableError(error)
        ) {
          throw error;
        }
        // An absent native runtime must not block attaching pure External Threads.
        const [records, placements] = await Promise.all([
          deps.repository.listSummaries(),
          deps.repository.listSectionPlacements(),
        ]);
        pinnedIds = externalPinIds(records, placements);
      }
      const previousPlacement = (await deps.repository.getThreadTreePlacement?.(threadId)) ?? null;
      const isPinned =
        childInfo.sectionId === PINNED_THREAD_SECTION_ID || pinnedIds.includes(threadId);
      const customSectionId =
        !isPinned && childInfo.sectionId !== null ? childInfo.sectionId : null;
      const previousPinPlacements =
        isPinned && childInfo.kind === "external"
          ? await deps.repository.listSectionPlacements()
          : null;

      // Write manual placement FIRST while pin/section still masks the child; if placement
      // fails (cycle or I/O), pin and custom section stay untouched. If unpin/unsection
      // subsequently fails, roll back the local placement and any committed unpin cleanly.
      const { placed, previousParentThreadId } = await setPlacement(threadId, parentThreadId);

      let unpinned = false;
      let sectionCleared = false;
      try {
        if (isPinned) {
          await deps.threadPins.set(threadId, false);
          unpinned = true;
        } else if (customSectionId !== null) {
          sectionCleared = await clearCustomSectionForAttach(
            deps,
            threadId,
            customSectionId,
            childInfo.kind === "external",
          );
        }
      } catch (sectionError) {
        if (placed) {
          try {
            if (previousPlacement) {
              await setPlacement(threadId, previousPlacement.parentThreadId);
            } else {
              await deps.repository.removeThreadTreePlacement?.(threadId);
            }
          } catch (rollbackError) {
            deps.diagnose(rollbackError);
            deps.emitChanged(threadId, "codexhost/thread/tree/changed");
          }
        }
        if (isPinned && !unpinned) {
          await restorePinAfterAttachRollback(
            deps,
            threadId,
            childInfo.kind === "external",
            previousPinPlacements,
          );
        }
        throw sectionError;
      }

      if (unpinned) {
        deps.emitChanged(threadId, "codexhost/thread/pins/changed");
      }
      if (sectionCleared) {
        await deps.publishSectionsChanged();
      }
      const attached = placed || unpinned || sectionCleared;
      if (attached) {
        deps.emitChanged(threadId, "codexhost/thread/tree/changed");
      }
      return rpcEnvelope(request, {
        result: {
          attached,
          parentThreadId,
          previousParentThreadId,
        },
      });
    });
  } catch (error) {
    if (error instanceof MappingStoreError && error.code === "MAPPING_CONFLICT") {
      return rpcError(
        request,
        -32078,
        "Cannot attach a Thread under itself or one of its descendants.",
      );
    }
    deps.diagnose(error);
    return rpcError(request, -32603, errorMessage(error));
  }
}

export async function handleThreadTreeDetach(
  request: JsonRpcRequest,
  deps: ThreadTreeAttachDeps,
): Promise<JsonObject> {
  const parsed = clientThreadTreeDetachParamsSchema.safeParse(request.params ?? {});
  if (!parsed.success || isSyntheticOrigin(parsed.data.threadId)) {
    return rpcError(request, -32602, "Invalid Thread detach parameters.");
  }
  const { threadId } = parsed.data;
  try {
    return await deps.runSectionOperation(async () => {
      const record = await deps.repository.find(threadId);
      if (record?.subagent) {
        return rpcError(request, -32078, "Native subagent Threads cannot be detached.");
      }
      const [delegation, placement] = await Promise.all([
        deps.repository.getDelegationByChild(threadId),
        deps.repository.getThreadTreePlacement?.(threadId) ?? Promise.resolve(null),
      ]);
      if (!delegation && !placement) {
        return rpcEnvelope(request, {
          result: { detached: false, previousParentThreadId: null },
        });
      }
      if (delegation) {
        const lineage = await deps.delegationLineage(delegation.parentHostThreadId);
        if (lineage === "unverified") {
          return rpcError(request, -32078, "Cannot verify delegation lineage.");
        }
        if (lineage === "peer") {
          return rpcError(request, -32078, "Remote peer-originated Threads cannot be detached.");
        }
        if (delegation.status === "creating") {
          return rpcError(request, -32078, "Delegated Thread is still starting; retry once ready.");
        }
      }
      const hasLiveDelegationParent =
        delegation !== null && !isSyntheticOrigin(delegation.parentHostThreadId);
      if (!hasLiveDelegationParent && !placement) {
        return rpcEnvelope(request, {
          result: { detached: false, previousParentThreadId: null },
        });
      }
      const removedPlacement = placement
        ? await deps.repository.removeThreadTreePlacement?.(threadId)
        : null;
      const detachedDelegation = hasLiveDelegationParent
        ? await deps.repository.detachDelegation(delegation.delegationId)
        : false;
      if (!removedPlacement && !detachedDelegation) {
        return rpcEnvelope(request, {
          result: { detached: false, previousParentThreadId: null },
        });
      }
      deps.emitChanged(threadId, "codexhost/thread/tree/changed");
      return rpcEnvelope(request, {
        result: {
          detached: true,
          previousParentThreadId:
            removedPlacement?.parentThreadId ??
            (hasLiveDelegationParent ? delegation.parentHostThreadId : null),
        },
      });
    });
  } catch (error) {
    deps.diagnose(error);
    return rpcError(request, -32603, errorMessage(error));
  }
}
