import type {
  HostThreadId,
  ThreadUsageInspection,
  ThreadUsageInspectionParams,
} from "@codexhost/shared-contracts";

/** Each subscription belongs to one Host. Only notification-driven reads can wait for visibility. */
export function subscribeUsageRefresh(
  subscribe: (notify: (id: HostThreadId) => void) => () => void,
  inspect: (params: ThreadUsageInspectionParams) => Promise<ThreadUsageInspection>,
  apply: (update: ThreadUsageInspection) => void,
  isInterested: (id: HostThreadId) => boolean,
  visibility?: Document,
) {
  const inFlight = new Set<HostThreadId>();
  const pending = new Set<HostThreadId>();
  let disposed = false;

  const resume = () => {
    if (visibility?.visibilityState === "hidden") return;
    for (const id of [...pending]) {
      if (inFlight.has(id)) continue;
      pending.delete(id);
      void refresh(id);
    }
  };

  const refresh = async (threadId: HostThreadId): Promise<void> => {
    if (disposed || !isInterested(threadId)) return;
    if (visibility?.visibilityState === "hidden" || inFlight.has(threadId)) {
      pending.add(threadId);
      return;
    }
    inFlight.add(threadId);
    try {
      const update = await inspect({ threadId });
      if (!disposed && update.threadId === threadId && isInterested(threadId)) apply(update);
    } catch {
      // A later notification can retry an unavailable inspection.
    } finally {
      inFlight.delete(threadId);
      if (pending.delete(threadId)) void refresh(threadId);
    }
  };

  const unsubscribe = subscribe((id) => void refresh(id));
  visibility?.addEventListener("visibilitychange", resume);
  return () => {
    if (disposed) return;
    disposed = true;
    visibility?.removeEventListener("visibilitychange", resume);
    pending.clear();
    unsubscribe();
  };
}
