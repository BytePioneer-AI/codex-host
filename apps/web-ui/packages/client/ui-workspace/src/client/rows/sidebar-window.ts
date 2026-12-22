import { pruneThreadTree } from "../thread-tree.ts";

/** A presentation window over the existing catalog, not a second history or paging source. */
interface SidebarRow {
  id: string;
  blank: boolean;
  archived?: boolean;
  pinned: boolean;
  running: boolean;
  runningSubagentCount: number;
  pendingInteraction?: string;
  completed?: boolean;
  updatedAt?: number;
  tree?: {
    depth?: number;
    parentId?: string | null;
    children?: readonly SidebarRow[];
    updatedAt?: number;
    descendantIds: readonly string[];
    descendantCount?: number;
    activity: { running: number; pendingInteraction: number; completed?: number };
  };
}

export interface RecentSidebarRow extends SidebarRow {
  readonly updatedAt: number;
}

export interface RecentSidebarGroupRoom {
  readonly roomId: string;
  readonly updatedAt: number;
  readonly memberThreadIds?: readonly string[] | undefined;
  readonly hiddenMemberThreadIds?: readonly string[] | undefined;
}

/** Collect member thread IDs hidden from sidebar lists, preserving threads visible in any room. */
export function collectHiddenGroupMemberIds(
  rooms: readonly Pick<RecentSidebarGroupRoom, "memberThreadIds" | "hiddenMemberThreadIds">[],
): ReadonlySet<string> {
  const hidden = new Set<string>();
  const visible = new Set<string>();
  for (const room of rooms) {
    const roomHidden = new Set(room.hiddenMemberThreadIds ?? []);
    for (const id of roomHidden) hidden.add(id);
    for (const id of room.memberThreadIds ?? []) {
      if (!roomHidden.has(id)) visible.add(id);
    }
  }
  for (const id of visible) hidden.delete(id);
  return hidden;
}

/**
 * Filter out hidden group member sessions (including nested tree nodes) while
 * keeping pinned sessions and visible descendants of hidden nodes intact.
 */
export function filterVisibleSidebarSessions<
  T extends Pick<SidebarRow, "id" | "pinned"> & {
    updatedAt?: number;
    running?: boolean;
    runningSubagentCount?: number;
    pendingInteraction?: string;
    completed?: boolean;
    tree?: {
      depth?: number;
      parentId?: string | null;
      children?: readonly T[];
      descendantIds: readonly string[];
      descendantCount?: number;
      activity: { running: number; pendingInteraction: number; completed?: number };
      updatedAt?: number;
    };
  },
>(sessions: readonly T[], hiddenMemberIds: ReadonlySet<string>): readonly T[] {
  if (hiddenMemberIds.size === 0) return sessions;
  return pruneThreadTree(sessions, (session) => !session.pinned && hiddenMemberIds.has(session.id));
}

export type RecentWindowEntry<T, R> =
  | { readonly kind: "session"; readonly node: T; readonly updatedAt: number }
  | {
      readonly kind: "group";
      readonly room: R;
      readonly members: readonly T[];
      readonly updatedAt: number;
    };

export const GROUP_INITIAL_ROWS = 5;
export const SIDEBAR_PAGE_ROWS = 10;
export const WORKSPACE_INITIAL_ROWS = 5;

/** Pending interactions precede running sessions; all other rows share the final bucket. */
export function sidebarActivePriorityOf(session: SidebarRow): 0 | 1 | 2 {
  if (session.blank || session.archived) return 2;
  if (
    session.pendingInteraction !== undefined ||
    (session.tree?.activity.pendingInteraction ?? 0) > 0
  )
    return 0;
  if (
    session.running ||
    session.runningSubagentCount > 0 ||
    (session.tree?.activity.running ?? 0) > 0
  )
    return 1;
  return 2;
}

function isOwnAlwaysVisibleSession(session: SidebarRow, keepPinned: boolean): boolean {
  return (
    session.blank ||
    (keepPinned && session.pinned) ||
    session.running ||
    session.runningSubagentCount > 0 ||
    session.pendingInteraction !== undefined
  );
}

function isAlwaysVisibleSession(session: SidebarRow, keepPinned: boolean): boolean {
  return (
    isOwnAlwaysVisibleSession(session, keepPinned) ||
    Boolean(session.tree?.activity.running) ||
    Boolean(session.tree?.activity.pendingInteraction)
  );
}

function isTargetSession(session: SidebarRow, currentId?: string, revealId?: string): boolean {
  return (
    session.id === currentId ||
    session.id === revealId ||
    session.tree?.descendantIds.some((id) => id === currentId || id === revealId) === true
  );
}

/** Important rows remain reachable without expanding every older conversation. */
export function sidebarWindow<T extends SidebarRow>(
  sessions: readonly T[],
  limit: number,
  currentId?: string,
  revealId?: string,
  options?: { readonly keepPinned?: boolean },
): { rows: readonly T[]; hiddenCount: number; ordinaryCount: number } {
  const keepPinned = options?.keepPinned ?? true;
  let ordinary = 0;
  const rows = sessions.filter((session) => {
    if (isAlwaysVisibleSession(session, keepPinned)) return true;
    return ordinary++ < limit || isTargetSession(session, currentId, revealId);
  });
  return { rows, hiddenCount: sessions.length - rows.length, ordinaryCount: ordinary };
}

/**
 * Window over Recents combining standalone sessions and Group Chat rooms.
 * Active group member sessions are grouped under their room so a multi-member
 * group counts as a single entry toward `limit` instead of crowding out
 * standalone sessions.
 */
export function recentSidebarWindow<T extends RecentSidebarRow, R extends RecentSidebarGroupRoom>(
  sessions: readonly T[],
  rooms: readonly R[],
  limit: number,
  currentId?: string,
  revealId?: string,
): { entries: readonly RecentWindowEntry<T, R>[]; hiddenCount: number; ordinaryCount: number } {
  const hiddenMemberIds = collectHiddenGroupMemberIds(rooms);
  const roomIdBySessionId = new Map<string, string>();
  for (const room of rooms) {
    for (const threadId of room.memberThreadIds ?? []) {
      if (!roomIdBySessionId.has(threadId)) {
        roomIdBySessionId.set(threadId, room.roomId);
      }
    }
    for (const threadId of room.hiddenMemberThreadIds ?? []) {
      if (!roomIdBySessionId.has(threadId)) {
        roomIdBySessionId.set(threadId, room.roomId);
      }
    }
  }

  // Collect every member node (including nested tree descendants) so hidden
  // members still drive their group room's recency, running visibility, and targeting.
  const allMembersByRoomId = new Map<string, RecentSidebarRow[]>();
  const priorityBySessionId = new Map<string, number>();
  const recordRoomMembership = (node: RecentSidebarRow): void => {
    const roomId = roomIdBySessionId.get(node.id);
    if (roomId !== undefined) {
      priorityBySessionId.set(node.id, sidebarActivePriorityOf(node));
      const bucket = allMembersByRoomId.get(roomId);
      if (bucket === undefined) allMembersByRoomId.set(roomId, [node]);
      else bucket.push(node);
    }
    for (const child of node.tree?.children ?? []) {
      recordRoomMembership(child as RecentSidebarRow);
    }
  };
  for (const session of sessions) recordRoomMembership(session);

  // Prune hidden group members from Recents (including pinned ones, which stay
  // in the top Pinned section) while promoting visible non-hidden descendants.
  const visibleRoots =
    hiddenMemberIds.size === 0
      ? sessions
      : pruneThreadTree(
          sessions as readonly (T & { tree?: { children?: readonly T[] } })[],
          (session) => hiddenMemberIds.has(session.id),
        );

  const visibleMembersByRoomId = new Map<string, T[]>();
  const standalone: T[] = [];
  for (const session of visibleRoots) {
    const roomId = roomIdBySessionId.get(session.id);
    if (roomId !== undefined) {
      const bucket = visibleMembersByRoomId.get(roomId);
      if (bucket === undefined) visibleMembersByRoomId.set(roomId, [session]);
      else bucket.push(session);
    } else {
      standalone.push(session);
    }
  }

  type InternalRecentEntry =
    | {
        readonly kind: "session";
        readonly node: T;
        readonly updatedAt: number;
        readonly priority: number;
      }
    | {
        readonly kind: "group";
        readonly room: R;
        readonly members: readonly T[];
        readonly allMembers: readonly RecentSidebarRow[];
        readonly updatedAt: number;
        readonly priority: number;
      };

  const allEntries: InternalRecentEntry[] = [
    ...standalone.map((node) => ({
      kind: "session" as const,
      node,
      updatedAt: node.tree?.updatedAt ?? node.updatedAt,
      priority: sidebarActivePriorityOf(node),
    })),
    ...rooms.map((room) => {
      const visibleMembers = visibleMembersByRoomId.get(room.roomId) ?? [];
      const allMembers = allMembersByRoomId.get(room.roomId) ?? [];
      let updatedAt = room.updatedAt;
      let priority = 2;
      for (const member of visibleMembers) {
        const memberUpdatedAt = member.tree?.updatedAt ?? member.updatedAt;
        if (memberUpdatedAt > updatedAt) updatedAt = memberUpdatedAt;
      }
      for (const member of allMembers) {
        if (member.updatedAt > updatedAt) updatedAt = member.updatedAt;
      }
      // Shared members contribute to each room's priority without changing their
      // existing display ownership, recency, visibility, or targeting.
      for (const id of [...(room.memberThreadIds ?? []), ...(room.hiddenMemberThreadIds ?? [])]) {
        priority = Math.min(priority, priorityBySessionId.get(id) ?? 2);
      }
      return {
        kind: "group" as const,
        room,
        members: visibleMembers,
        allMembers,
        updatedAt,
        priority,
      };
    }),
  ];

  allEntries.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    const leftId = left.kind === "group" ? `g:${left.room.roomId}` : `s:${left.node.id}`;
    const rightId = right.kind === "group" ? `g:${right.room.roomId}` : `s:${right.node.id}`;
    return leftId.localeCompare(rightId);
  });

  let ordinary = 0;
  const entries: RecentWindowEntry<T, R>[] = [];
  for (const entry of allEntries) {
    const alwaysVisible =
      entry.kind === "session"
        ? isAlwaysVisibleSession(entry.node, false)
        : entry.members.some((member) => isAlwaysVisibleSession(member, false)) ||
          entry.allMembers.some((member) => isOwnAlwaysVisibleSession(member, false));
    const targeted =
      entry.kind === "session"
        ? isTargetSession(entry.node, currentId, revealId)
        : entry.members.some((member) => isTargetSession(member, currentId, revealId)) ||
          entry.allMembers.some((member) => member.id === currentId || member.id === revealId);
    const keep = alwaysVisible || ordinary++ < limit || targeted;
    if (!keep) continue;
    entries.push(
      entry.kind === "group"
        ? {
            kind: "group",
            room: entry.room,
            members: entry.members,
            updatedAt: entry.updatedAt,
          }
        : { kind: "session", node: entry.node, updatedAt: entry.updatedAt },
    );
  }

  return {
    entries,
    hiddenCount: allEntries.length - entries.length,
    ordinaryCount: ordinary,
  };
}

/**
 * Window over root Workspace rows, not over their Sessions. The leading rows
 * stay stable; `keepKeys` additionally reveals required rows outside that window
 * in their original positions.
 * @param groups - root Workspaces in render order.
 * @param limit - leading Workspaces shown before the reveal control.
 * @param keepKeys - root keys that always stay visible.
 * @returns the visible rows in order plus the hidden row count.
 */
export function workspaceWindow<T extends { key: string }>(
  groups: readonly T[],
  limit: number,
  keepKeys: ReadonlySet<string>,
): { rows: readonly T[]; hiddenCount: number } {
  const rows = groups.filter((group, index) => index < limit || keepKeys.has(group.key));
  return { rows, hiddenCount: groups.length - rows.length };
}
