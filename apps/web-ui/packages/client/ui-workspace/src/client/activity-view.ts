/**
 * Pure filtering, prioritization, and unread-ID collection for the sidebar Activity View.
 * Reuses the sidebar display-tree derivation so child-thread activity rolls up consistently,
 * and incorporates active, blocked, paused, or unread Group Chat rooms.
 */
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SidebarGroupRoomItem } from "./contract/slots.ts";
import { collectHiddenGroupMemberIds } from "./rows/sidebar-window.ts";
import {
  deriveThreadForest,
  sessionActivity,
  type SessionNode,
  type SessionRowState,
  type SessionStatuses,
} from "./tree.ts";

/** Activity priority bucket: lower number renders higher in the Activity View. */
export type ActivityPriority = 0 | 1 | 2;

export type ActivityViewItem =
  | {
      readonly kind: "session";
      readonly node: SessionNode;
      readonly priority: ActivityPriority;
    }
  | {
      readonly kind: "group";
      readonly room: SidebarGroupRoomItem;
      readonly priority: ActivityPriority;
    };

/** Derived Activity View projection and attention counts within the active scope. */
export interface ActivityViewProjection {
  /** Active root sessions ordered by priority (pending > running > unread) and recency. */
  readonly rows: readonly SessionNode[];
  /** Unified activity items (sessions + Group Rooms) ordered by priority and recency. */
  readonly items: readonly ActivityViewItem[];
  /** All unread completed session IDs in scope, including visible thread-tree descendants. */
  readonly unreadSessionIds: readonly SessionId[];
  /** Unread Group Room IDs in scope. */
  readonly unreadGroupRoomIds: readonly string[];
  /** Total sessions / groups with a pending user interaction or paused relay. */
  readonly pendingCount: number;
  /** Total sessions / groups running or hosting running subagents. */
  readonly runningCount: number;
  /** Total unread completions (sessions + groups). */
  readonly unreadCount: number;
  /** True when at least one session or group in scope needs interaction or has unread activity. */
  readonly hasAttention: boolean;
}

/** Whether a single session row has a pending user interaction. */
function hasOwnPending(node: SessionNode): boolean {
  return node.pendingInteraction !== undefined;
}

/** Whether a single session row is running or has active native subagents. */
function hasOwnRunning(node: SessionNode): boolean {
  return node.running || node.runningSubagentCount > 0;
}

/** Whether a single session row has an unread completion reminder. */
function hasOwnUnread(node: SessionNode): boolean {
  return node.completed;
}

/**
 * Determine the highest activity priority for a root session node (including its descendants).
 * Returns `null` when neither the node nor any visible descendant has active work or unread state.
 */
export function activityPriorityOf(node: SessionNode): ActivityPriority | null {
  if (node.archived || node.blank) return null;
  if (hasOwnPending(node) || (node.tree?.activity.pendingInteraction ?? 0) > 0) return 0;
  if (hasOwnRunning(node) || (node.tree?.activity.running ?? 0) > 0) return 1;
  if (hasOwnUnread(node) || (node.tree?.activity.completed ?? 0) > 0) return 2;
  return null;
}

function sessionHostId(summary: SessionSummary): string {
  return (
    summary.projectionValues?.threadReference?.hostId ??
    summary.projectionValues?.remoteHost?.hostId ??
    "local"
  );
}

function delegatedParentIdOf(summary: SessionSummary, list: SessionListState): string | null {
  if (summary.origin === "subagent") return null;
  const parentId = summary.projectionValues?.threadTreeParent ?? null;
  if (typeof parentId !== "string" || parentId.length === 0) return null;
  const parent = list.byId[parentId as SessionId];
  if (parent !== undefined && sessionHostId(parent) !== sessionHostId(summary)) {
    return null;
  }
  return parentId;
}

function groupRoomActivityState(
  room: SidebarGroupRoomItem,
  list: SessionListState,
  statuses: SessionStatuses,
): {
  readonly priority: ActivityPriority | null;
  readonly needsAttention: boolean;
  readonly running: boolean;
  readonly unread: boolean;
} {
  let memberPending = false;
  let memberRunning = false;
  const memberThreadIdSet = new Set<string>(room.memberThreadIds ?? []);
  for (const threadId of room.memberThreadIds ?? []) {
    const status = statuses.get(threadId);
    const summary = list.byId[threadId];
    if (status?.pendingInteraction !== undefined) {
      memberPending = true;
    } else if (summary !== undefined) {
      const activity = sessionActivity(summary, list, statuses);
      if (activity.running || activity.runningSubagentCount > 0) {
        memberRunning = true;
      }
    } else if (status?.running === true) {
      memberRunning = true;
    }
  }
  if (memberThreadIdSet.size > 0) {
    const roomHostId = room.remote?.hostId ?? "local";
    for (const summary of Object.values(list.byId)) {
      if (summary === undefined || summary.origin === "subagent") continue;
      if (sessionHostId(summary) !== roomHostId) continue;
      if (memberThreadIdSet.has(summary.id)) continue;
      const visited = new Set<string>([summary.id]);
      let cursor: SessionSummary | undefined = summary;
      let belongsToRoom = false;
      while (cursor !== undefined) {
        const parentId = delegatedParentIdOf(cursor, list);
        if (parentId === null || visited.has(parentId)) break;
        visited.add(parentId);
        if (memberThreadIdSet.has(parentId)) {
          belongsToRoom = true;
          break;
        }
        cursor = list.byId[parentId as SessionId];
      }
      if (!belongsToRoom) continue;
      const status = statuses.get(summary.id);
      if (status?.pendingInteraction !== undefined) {
        memberPending = true;
      } else {
        const activity = sessionActivity(summary, list, statuses);
        if (activity.running || activity.runningSubagentCount > 0) {
          memberRunning = true;
        }
      }
    }
  }
  const needsAttention = memberPending || room.relayPaused === true;
  const unread = room.hasUnread === true;
  if (needsAttention) {
    return { priority: 0, needsAttention: true, running: memberRunning, unread };
  }
  if (memberRunning) {
    return { priority: 1, needsAttention: false, running: true, unread };
  }
  if (unread) {
    return { priority: 2, needsAttention: false, running: false, unread: true };
  }
  return { priority: null, needsAttention: false, running: false, unread: false };
}

/**
 * Collect all unread completed session IDs from a set of display-tree roots and their descendants.
 * Excludes archived sessions and deduplicates IDs while preserving traversal order.
 */
export function collectUnreadSessionIds(roots: readonly SessionNode[]): SessionId[] {
  const seen = new Set<SessionId>();
  const result: SessionId[] = [];
  const visit = (node: SessionNode): void => {
    if (!node.archived && !node.blank && hasOwnUnread(node) && !seen.has(node.id)) {
      seen.add(node.id);
      result.push(node.id);
    }
    for (const child of node.tree?.children ?? []) {
      visit(child);
    }
  };
  for (const root of roots) {
    visit(root);
  }
  return result;
}

/**
 * Derive the sorted Activity View rows and attention counters for the current session and group scope.
 * Archived sessions and blank drafts are always excluded, regardless of the main list's archive filter.
 */
export function deriveActivityView(
  list: SessionListState,
  rowState: SessionRowState,
  statuses: SessionStatuses,
  groupRooms: readonly SidebarGroupRoomItem[] = [],
): ActivityViewProjection {
  const activeRowState: SessionRowState = {
    pinnedSessionIds: rowState.pinnedSessionIds,
    archivedSessionIds: rowState.archivedSessionIds,
    archivedFilter: "default",
    ...(rowState.sectionedSessionIds === undefined
      ? {}
      : { sectionedSessionIds: rowState.sectionedSessionIds }),
  };
  const hiddenMemberIds = collectHiddenGroupMemberIds(groupRooms);
  const forest = deriveThreadForest(list, activeRowState, statuses, hiddenMemberIds);

  const sessionCandidates: {
    readonly node: SessionNode;
    readonly priority: ActivityPriority;
    readonly updatedAt: number;
    readonly index: number;
  }[] = [];

  const unifiedCandidates: {
    readonly item: ActivityViewItem;
    readonly priority: ActivityPriority;
    readonly updatedAt: number;
    readonly kindOrder: number;
    readonly index: number;
  }[] = [];

  let pendingCount = 0;
  let runningCount = 0;

  for (let index = 0; index < forest.length; index++) {
    const node = forest[index] as SessionNode;
    const priority = activityPriorityOf(node);
    if (priority === null) continue;
    pendingCount += Number(hasOwnPending(node)) + (node.tree?.activity.pendingInteraction ?? 0);
    runningCount += Number(hasOwnRunning(node)) + (node.tree?.activity.running ?? 0);
    const updatedAt = node.tree?.updatedAt ?? node.updatedAt;
    sessionCandidates.push({ node, priority, updatedAt, index });
    unifiedCandidates.push({
      item: { kind: "session", node, priority },
      priority,
      updatedAt,
      kindOrder: 1,
      index,
    });
  }

  const unreadGroupRoomIds: string[] = [];
  for (let index = 0; index < groupRooms.length; index++) {
    const room = groupRooms[index]!;
    const activity = groupRoomActivityState(room, list, statuses);
    if (activity.priority === null) continue;
    if (activity.needsAttention) pendingCount += 1;
    if (activity.running) runningCount += 1;
    if (activity.unread) unreadGroupRoomIds.push(room.roomId);
    unifiedCandidates.push({
      item: { kind: "group", room, priority: activity.priority },
      priority: activity.priority,
      updatedAt: room.updatedAt,
      kindOrder: 0,
      index,
    });
  }

  sessionCandidates.sort(
    (left, right) =>
      left.priority - right.priority ||
      right.updatedAt - left.updatedAt ||
      left.index - right.index,
  );
  unifiedCandidates.sort(
    (left, right) =>
      left.priority - right.priority ||
      right.updatedAt - left.updatedAt ||
      left.kindOrder - right.kindOrder ||
      left.index - right.index,
  );

  const rows = sessionCandidates.map((entry) => entry.node);
  const items = unifiedCandidates.map((entry) => entry.item);
  const unreadSessionIds = collectUnreadSessionIds(rows);
  const unreadCount = unreadSessionIds.length + unreadGroupRoomIds.length;

  return {
    rows,
    items,
    unreadSessionIds,
    unreadGroupRoomIds,
    pendingCount,
    runningCount,
    unreadCount,
    hasAttention: pendingCount > 0 || unreadCount > 0,
  };
}
