/**
 * Acknowledge automatic completion reminders on delegated descendants when their parent
 * enters the uncovered main view.
 */
import type { ISessions, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { delegatedChildrenByParent } from "./tree.ts";

/**
 * Collect every same-host delegated descendant of a parent from loaded Session summaries.
 * Traversal is recursive and cycle-safe, independent of sidebar fold state or virtualization.
 * @param list - current Session list snapshot.
 * @param parentId - parent Session whose descendants are collected.
 * @param archived - archived Session identities excluded from the result.
 * @returns descendant identities, excluding the parent itself and archived Sessions.
 */
export function delegatedDescendantIds(
  list: SessionListState,
  parentId: SessionId,
  archived: ReadonlySet<SessionId> = new Set(),
): SessionId[] {
  const childrenByParent = delegatedChildrenByParent(list);
  const visited = new Set<SessionId>([parentId]);
  const stack: SessionId[] = [parentId];
  const descendants: SessionId[] = [];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (!archived.has(child.id)) descendants.push(child.id);
      stack.push(child.id);
    }
  }
  return descendants;
}

/** Session sources needed to auto-acknowledge delegated completion reminders. */
export interface DelegatedCompletionAckSources {
  readonly sessions: Pick<ISessions, "list">;
  /** Archived Session identities; archived children keep their own reminder state. */
  readonly archivedSessionIds: () => readonly SessionId[];
  /**
   * Snapshot of Sessions already carrying a completion reminder when a parent becomes visible
   * while the list is still pending, so deferred acknowledgement never clears completions that
   * finish after the parent entered the main view.
   */
  readonly unreadSessionIds?: () => Iterable<SessionId>;
  /** Acknowledge only automatic reminders on idle, non-pending Sessions. */
  readonly markAutomaticCompletionsRead: (sessionIds: Iterable<SessionId>) => void;
}

/**
 * Register one-shot acknowledgement when a parent enters the uncovered main view.
 * A pending initial list defers the acknowledgement until its first ready snapshot,
 * limited to reminders that already existed when the parent became visible.
 * @param sources - Session list and acknowledgement callbacks.
 * @param onMainSessionVisible - subscribes to uncovered main-view entries.
 * @returns disposer removing every subscription.
 */
export function registerDelegatedCompletionAutoAck(
  sources: DelegatedCompletionAckSources,
  onMainSessionVisible: (listener: (sessionId: SessionId | undefined) => void) => () => void,
): () => void {
  let pendingParentId: SessionId | undefined;
  let pendingAllowedIds: ReadonlySet<SessionId> | undefined;
  let stopWaitingForReady: (() => void) | undefined;

  const acknowledge = (parentId: SessionId, allowedIds?: ReadonlySet<SessionId>): boolean => {
    const list = sources.sessions.list.getSnapshot();
    if (list.phase !== "ready") return false;
    const archived = new Set(sources.archivedSessionIds());
    const descendants = delegatedDescendantIds(list, parentId, archived);
    const ids =
      allowedIds === undefined ? descendants : descendants.filter((id) => allowedIds.has(id));
    if (ids.length > 0) sources.markAutomaticCompletionsRead(ids);
    return true;
  };

  const stopWaiting = (): void => {
    stopWaitingForReady?.();
    stopWaitingForReady = undefined;
    pendingParentId = undefined;
    pendingAllowedIds = undefined;
  };

  const disposeVisible = onMainSessionVisible((parentId) => {
    stopWaiting();
    if (parentId === undefined) return;
    if (acknowledge(parentId)) return;
    pendingParentId = parentId;
    pendingAllowedIds = sources.unreadSessionIds ? new Set(sources.unreadSessionIds()) : undefined;
    const disposeList = sources.sessions.list.subscribe(() => {
      if (sources.sessions.list.getSnapshot().phase !== "ready") return;
      const waitingParentId = pendingParentId;
      const waitingAllowedIds = pendingAllowedIds;
      stopWaiting();
      if (waitingParentId !== undefined) acknowledge(waitingParentId, waitingAllowedIds);
    });
    stopWaitingForReady = disposeList;
  });

  return () => {
    stopWaiting();
    disposeVisible();
  };
}
