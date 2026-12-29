/**
 * Pure filtering, prioritization, and unread-ID collection for the sidebar Activity View.
 * Reuses the sidebar display-tree derivation so child-thread activity rolls up consistently.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  deriveThreadForest,
  type SessionNode,
  type SessionRowState,
  type SessionStatuses,
} from "./tree.ts";
import { indexThreadForest } from "./thread-tree.ts";
import type { SidebarGroupRoomItem } from "./contract/slots.ts";
import {
  collectHiddenGroupMemberIds,
  collectHiddenMetadataSessionIds,
  sidebarActivePriorityOf,
} from "./rows/sidebar-window.ts";
import {
  collectGroupShownMemberIds,
  resolveGroupMemberNodes,
  type GroupMemberTreeContext,
} from "./rows/group-member-tree.ts";

/** Activity priority bucket: lower number renders higher in the Activity View. */
export type ActivityPriority = 0 | 1 | 2;

/** One ordinary Session row in the Activity View. */
export interface ActivitySessionEntry {
  readonly kind: "session";
  readonly node: SessionNode;
  readonly priority: ActivityPriority;
  readonly updatedAt: number;
}

/** One active Group Chat row, retaining the member tree shown on expansion. */
export interface ActivityGroupEntry {
  readonly kind: "group";
  readonly room: SidebarGroupRoomItem;
  /** Resolved member roots (including hidden members and delegation subtrees). */
  readonly memberNodes: readonly SessionNode[];
  readonly priority: ActivityPriority;
  readonly updatedAt: number;
}

/** Ordered top-level Activity View entry: a Session row or an aggregated Group Chat row. */
export type ActivityEntry = ActivitySessionEntry | ActivityGroupEntry;

interface SessionActivityFacts {
  pending: boolean;
  running: boolean;
  unread: boolean;
}

/** Derived Activity View projection and attention counts within the active scope. */
export interface ActivityViewProjection {
  /** Active root sessions ordered by priority (pending > running > unread) and recency. */
  readonly rows: readonly SessionNode[];
  /** Active Session and Group Chat rows in their unified display order. */
  readonly entries: readonly ActivityEntry[];
  /** All unread completed session IDs in scope, including visible thread-tree descendants. */
  readonly unreadSessionIds: readonly SessionId[];
  /** Group Chat room IDs in scope whose own messages are unread, deduplicated in display order. */
  readonly unreadRoomIds: readonly string[];
  /** Total sessions (including descendants) with a pending user interaction. */
  readonly pendingCount: number;
  /** Total sessions (including descendants) running or hosting running subagents. */
  readonly runningCount: number;
  /** Total sessions (including descendants) with an unread completion reminder. */
  readonly unreadCount: number;
  /** True when a session needs interaction, has an unread completion, or a group has unread messages. */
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
  const priority = sidebarActivePriorityOf(node);
  if (priority < 2) return priority;
  if (hasOwnUnread(node) || (node.tree?.activity.completed ?? 0) > 0) return 2;
  return null;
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

function sessionFactsOf(node: SessionNode): SessionActivityFacts {
  const visible = !node.archived && !node.blank;
  return {
    pending: visible && hasOwnPending(node),
    running: visible && hasOwnRunning(node),
    unread: visible && hasOwnUnread(node),
  };
}

function visitSubtree(node: SessionNode, visit: (node: SessionNode) => void): void {
  const stack: SessionNode[] = [node];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    visit(current);
    const children = current.tree?.children ?? [];
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index];
      if (child !== undefined) stack.push(child);
    }
  }
}

/**
 * Derive the sorted Activity View rows and attention counters for the current session scope.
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
  const forest = deriveThreadForest(list, activeRowState, statuses);
  const hiddenMemberIds = collectHiddenGroupMemberIds(groupRooms);
  const hiddenMetadataIds = collectHiddenMetadataSessionIds(list.byId);
  // A hidden seat's earlier Threads fold like the seat's current Thread. A Thread any room
  // shows as a visible seat (current or earlier) stays a row of its own.
  const visibleSeatIds = new Set<string>();
  const hiddenSeatIds = new Set<string>();
  const hiddenSeatFormerIds = new Set<string>();
  for (const room of groupRooms) {
    const roomHidden = new Set<string>(room.hiddenMemberThreadIds ?? []);
    for (const id of room.memberThreadIds ?? []) {
      if (roomHidden.has(id)) hiddenSeatIds.add(id);
      else visibleSeatIds.add(id);
    }
    for (const member of room.members ?? []) {
      const seatIds = roomHidden.has(member.threadId) ? hiddenSeatFormerIds : visibleSeatIds;
      for (const formerThreadId of member.formerThreadIds ?? []) seatIds.add(formerThreadId);
    }
  }
  for (const id of visibleSeatIds) {
    hiddenSeatFormerIds.delete(id);
    hiddenSeatIds.delete(id);
  }
  const rawForestById = indexThreadForest(forest);
  // A visible seat's ordinary delegated descendants stay in the visible forest with it, even
  // when a hidden seat encloses the visible seat. Hidden seats and their earlier Threads still
  // act as boundaries that fold their own subtrees.
  const protectedIds = new Set<string>();
  const protectVisibleSeatSubtree = (node: SessionNode): void => {
    if (protectedIds.has(node.id)) return;
    protectedIds.add(node.id);
    for (const child of node.tree?.children ?? []) {
      if (hiddenSeatIds.has(child.id) || hiddenSeatFormerIds.has(child.id)) continue;
      protectVisibleSeatSubtree(child);
    }
  };
  for (const id of visibleSeatIds) {
    const node = rawForestById.get(id);
    if (node !== undefined) protectVisibleSeatSubtree(node);
  }
  const memberTreeContext: GroupMemberTreeContext = {
    list,
    pinnedSessionIds: rowState.pinnedSessionIds,
    archivedSessionIds: rowState.archivedSessionIds,
    statuses,
  };
  const memberNodesByRoom = groupRooms.map((room) =>
    resolveGroupMemberNodes(
      room,
      `activity-group:${room.roomId}`,
      rawForestById,
      memberTreeContext,
      { includeFormerThreads: true },
    ),
  );
  let visibleForest = forest;
  if (hiddenMemberIds.size > 0 || hiddenSeatFormerIds.size > 0 || hiddenMetadataIds.size > 0) {
    // Hide only what a group member tree shows, plus sessions explicitly flagged
    // `showInSidebar: false` (which still stay visible if pinned). A hidden member
    // absent from the forest (archived, unpinned) leaves its delegated children as
    // roots that no member tree contains, so those stay reachable as standalone rows.
    const shownHiddenIds = new Set<string>();
    for (const id of hiddenMetadataIds) {
      if (
        visibleSeatIds.has(id) &&
        list.byId[id as SessionId]?.projectionValues?.sessionListMetadata?.scheduleRef === undefined
      ) {
        continue;
      }
      shownHiddenIds.add(id);
    }
    const fold = (node: SessionNode): void => {
      if (visibleSeatIds.has(node.id) || protectedIds.has(node.id)) return;
      shownHiddenIds.add(node.id);
      for (const child of node.tree?.children ?? []) fold(child);
    };
    for (const memberNodes of memberNodesByRoom) {
      for (const id of collectGroupShownMemberIds(memberNodes)) {
        if (hiddenMemberIds.has(id) && !visibleSeatIds.has(id) && !protectedIds.has(id)) {
          shownHiddenIds.add(id);
        }
      }
      // Earlier Threads sit directly beneath their hidden seat's row, which may itself be
      // nested inside another member's subtree.
      for (const member of memberNodes) {
        visitSubtree(member, (seat) => {
          if (!hiddenMemberIds.has(seat.id)) return;
          for (const child of seat.tree?.children ?? []) {
            if (hiddenSeatFormerIds.has(child.id)) fold(child);
          }
        });
      }
    }
    if (shownHiddenIds.size > 0) {
      visibleForest = deriveThreadForest(list, activeRowState, statuses, shownHiddenIds);
    }
  }

  const candidates: {
    readonly kind: "session" | "group";
    readonly node?: SessionNode;
    readonly room?: SidebarGroupRoomItem;
    readonly memberNodes?: readonly SessionNode[];
    readonly priority: ActivityPriority;
    readonly updatedAt: number;
    readonly index: number;
  }[] = [];

  for (let index = 0; index < visibleForest.length; index++) {
    const node = visibleForest[index] as SessionNode;
    const priority = activityPriorityOf(node);
    if (priority === null) continue;
    candidates.push({
      kind: "session",
      node,
      priority,
      updatedAt: node.tree?.updatedAt ?? node.updatedAt,
      index,
    });
  }

  for (let index = 0; index < groupRooms.length; index++) {
    const room = groupRooms[index] as SidebarGroupRoomItem;
    const memberNodes = memberNodesByRoom[index] as readonly SessionNode[];
    let priority: ActivityPriority | null = null;
    let updatedAt = room.updatedAt;
    const consider = (node: SessionNode): void => {
      if (node.archived) return;
      const facts = sessionFactsOf(node);
      if (facts.pending) priority = 0;
      else if (facts.running && priority !== 0) priority = 1;
      else if (facts.unread && priority === null) priority = 2;
      if (facts.pending || facts.running || facts.unread) {
        updatedAt = Math.max(updatedAt, node.tree?.updatedAt ?? node.updatedAt);
      }
    };
    for (const member of memberNodes) {
      visitSubtree(member, consider);
    }
    // Group messages are unread independently of member Session activity; they rank like unread completions.
    if (priority === null && room.hasUnreadMessages === true) priority = 2;
    if (priority === null) continue;
    candidates.push({
      kind: "group",
      room,
      memberNodes,
      priority,
      updatedAt,
      index: forest.length + index,
    });
  }

  candidates.sort(
    (left, right) =>
      left.priority - right.priority ||
      right.updatedAt - left.updatedAt ||
      left.index - right.index,
  );

  const entries: ActivityEntry[] = [];
  const activeFacts = new Map<SessionId, SessionActivityFacts>();
  const unreadSessionIds: SessionId[] = [];
  const seenUnread = new Set<SessionId>();
  const unreadRoomIds: string[] = [];
  const seenUnreadRooms = new Set<string>();
  const record = (node: SessionNode): void => {
    if (node.archived) return;
    const facts = sessionFactsOf(node);
    if (!facts.pending && !facts.running && !facts.unread) return;
    const existing = activeFacts.get(node.id);
    if (existing === undefined) activeFacts.set(node.id, { ...facts });
    else {
      existing.pending ||= facts.pending;
      existing.running ||= facts.running;
      existing.unread ||= facts.unread;
    }
    if (facts.unread && !seenUnread.has(node.id)) {
      seenUnread.add(node.id);
      unreadSessionIds.push(node.id);
    }
  };
  for (const candidate of candidates) {
    if (candidate.kind === "session") {
      const node = candidate.node as SessionNode;
      entries.push({
        kind: "session",
        node,
        priority: candidate.priority,
        updatedAt: candidate.updatedAt,
      });
      visitSubtree(node, record);
    } else {
      const room = candidate.room as SidebarGroupRoomItem;
      const memberNodes = candidate.memberNodes ?? [];
      if (room.hasUnreadMessages === true && !seenUnreadRooms.has(room.roomId)) {
        seenUnreadRooms.add(room.roomId);
        unreadRoomIds.push(room.roomId);
      }
      entries.push({
        kind: "group",
        room,
        memberNodes,
        priority: candidate.priority,
        updatedAt: candidate.updatedAt,
      });
      for (const member of memberNodes) visitSubtree(member, record);
    }
  }

  let pendingCount = 0;
  let runningCount = 0;
  let unreadCount = 0;
  for (const facts of activeFacts.values()) {
    if (facts.pending) pendingCount += 1;
    if (facts.running) runningCount += 1;
    if (facts.unread) unreadCount += 1;
  }
  const rows = entries.flatMap((entry) => (entry.kind === "session" ? [entry.node] : []));

  return {
    rows,
    entries,
    unreadSessionIds,
    unreadRoomIds,
    pendingCount,
    runningCount,
    unreadCount,
    hasAttention: pendingCount > 0 || unreadCount > 0 || unreadRoomIds.length > 0,
  };
}
