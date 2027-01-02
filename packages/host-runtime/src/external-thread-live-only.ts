import type { HarnessSession, HarnessSessionCapabilities } from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import type { ExternalThreadRpcError } from "@codexhost/protocol-core";
import {
  wireHistoryCapabilities,
  type HostThreadId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { ExternalThread, ExternalThreadLocation } from "./external-thread-runtime.js";

export const LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR: ExternalThreadRpcError = {
  code: -32079,
  message: "Live-only External Session cannot be restored after exit or Host restart",
};

export function isLiveOnlyRecord(record: Pick<StoredThreadRecordV1, "historyLiveOnly">): boolean {
  return record.historyLiveOnly === true;
}

export function isLiveOnlyThread(thread: Pick<ExternalThread, "session" | "record">): boolean {
  return (
    thread.session.capabilities.history.liveOnly === true || thread.record.historyLiveOnly === true
  );
}

export function liveOnlyCommitOptions(
  session: Pick<HarnessSession, "capabilities">,
): { historyLiveOnly: true } | undefined {
  return session.capabilities.history.liveOnly === true ? { historyLiveOnly: true } : undefined;
}

export function commitNativeSession(
  repository: Pick<ExternalThreadRepository, "commitNative">,
  hostThreadId: HostThreadId,
  nativeRef: NativeSessionRef,
  session: Pick<HarnessSession, "capabilities">,
): Promise<StoredThreadRecordV1> {
  return repository.commitNative(hostThreadId, nativeRef, [], liveOnlyCommitOptions(session));
}

export async function reconcileObservedNativeRef(
  repository: Pick<ExternalThreadRepository, "commitNative">,
  thread: Pick<
    ExternalThread,
    "id" | "record" | "stateObserver" | "unsubmittedPrewarm" | "session"
  >,
  observedRef: NativeSessionRef,
): Promise<boolean> {
  const existing = thread.record.nativeSessionRef ?? thread.stateObserver.state.nativeRef;
  if (
    existing &&
    (existing.harnessId !== observedRef.harnessId ||
      existing.nativeSessionId !== observedRef.nativeSessionId)
  ) {
    throw new Error("External Session changed Native identity");
  }
  if (thread.record.nativeSessionRef || thread.unsubmittedPrewarm) return false;
  thread.record = await commitNativeSession(repository, thread.id, observedRef, thread.session);
  return true;
}

export async function resolveColdReadEntry(
  threadId: string,
  location: Extract<ExternalThreadLocation, { kind: "external" }>,
  deps: {
    idleForRestore(thread: ExternalThread): boolean;
    dropIdleSession(thread: ExternalThread): Promise<void>;
    getThread(threadId: string): ExternalThread | undefined;
  },
): Promise<
  | { kind: "loaded"; thread: ExternalThread }
  | { kind: "error"; error: ExternalThreadRpcError }
  | { kind: "cold"; record: StoredThreadRecordV1 }
> {
  if (location.thread) {
    if (
      location.thread.sessionUnavailable &&
      !isLiveOnlyThread(location.thread) &&
      deps.idleForRestore(location.thread)
    ) {
      await deps.dropIdleSession(location.thread);
      const current = deps.getThread(threadId);
      if (current) return { kind: "loaded", thread: current };
    } else {
      return { kind: "loaded", thread: location.thread };
    }
  }
  if (isLiveOnlyRecord(location.record)) {
    return { kind: "error", error: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR };
  }
  return { kind: "cold", record: location.record };
}

export function staticColdHistoryCapabilities(
  record: Pick<StoredThreadRecordV1, "subagent" | "historyLiveOnly">,
  coldHistory: HarnessSessionCapabilities["history"],
): HarnessSessionCapabilities["history"] | undefined {
  if (record.subagent) return coldHistory;
  if (record.historyLiveOnly) return { ...coldHistory, liveOnly: true };
  return undefined;
}

export function wireThreadHistoryFields(
  history: HarnessSessionCapabilities["history"],
  forceLiveOnly = false,
): {
  history: HarnessSessionCapabilities["history"];
  historyLiveOnly?: true;
} {
  return {
    history: wireHistoryCapabilities(history),
    ...(history.liveOnly === true || forceLiveOnly ? { historyLiveOnly: true as const } : {}),
  };
}

export function unavailableSessionError(
  thread: Pick<ExternalThread, "session" | "record">,
): ExternalThreadRpcError {
  return isLiveOnlyThread(thread)
    ? LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR
    : { code: -32073, message: "External Thread is no longer available" };
}

export function markLiveOnlyHydrated(
  thread: Pick<ExternalThread, "hasLoadedHistory" | "historyHydrated">,
): null {
  thread.hasLoadedHistory = true;
  thread.historyHydrated = true;
  return null;
}

export function settleLiveOnlyTerminal(
  thread: Pick<ExternalThread, "hasCompletedLiveTurn">,
  outcomeStatus: string,
): null {
  if (outcomeStatus === "succeeded") thread.hasCompletedLiveTurn = true;
  return null;
}

/**
 * Whether a stored External Thread has never executed a Turn and owns no imported/forked history,
 * so a vanished Native Session (e.g. a Harness that only persists Sessions on first Turn) can be
 * recreated on wake without losing any conversation state.
 */
export function isRecreateableEmptyRecord(record: StoredThreadRecordV1): boolean {
  return (
    record.state === "ready" &&
    record.nativeSessionRef !== undefined &&
    !record.historyLiveOnly &&
    !record.subagent &&
    !record.archived &&
    !record.forkSource &&
    !record.importSourceRef &&
    !record.attachedToThreadId &&
    record.turnMappings.length === 0 &&
    (record.failedTurns?.length ?? 0) === 0 &&
    (record.inheritedTurnCount ?? 0) === 0 &&
    (record.injectedTurnPrefixes?.length ?? 0) === 0
  );
}
