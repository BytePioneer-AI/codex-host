/** A presentation window over the existing catalog, not a second history or paging source. */
interface SidebarRow {
  id: string;
  blank: boolean;
  pinned: boolean;
  running: boolean;
  runningSubagentCount: number;
  pendingInteraction?: string;
  tree?: {
    updatedAt?: number;
    descendantIds: readonly string[];
    activity: { running: number; pendingInteraction: number };
  };
}

export interface RecentSidebarRow extends SidebarRow {
  readonly updatedAt: number;
}

export interface RecentSidebarGroupRoom {
  readonly roomId: string;
  readonly updatedAt: number;
  readonly memberThreadIds?: readonly string[] | undefined;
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

function isAlwaysVisibleSession(session: SidebarRow, keepPinned: boolean): boolean {
  return (
    session.blank ||
    (keepPinned && session.pinned) ||
    session.running ||
    session.runningSubagentCount > 0 ||
    session.pendingInteraction !== undefined ||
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
  const roomIdBySessionId = new Map<string, string>();
  for (const room of rooms) {
    for (const threadId of room.memberThreadIds ?? []) {
      if (!roomIdBySessionId.has(threadId)) {
        roomIdBySessionId.set(threadId, room.roomId);
      }
    }
  }

  const membersByRoomId = new Map<string, T[]>();
  const standalone: T[] = [];
  for (const session of sessions) {
    const roomId = roomIdBySessionId.get(session.id);
    if (roomId !== undefined) {
      const bucket = membersByRoomId.get(roomId);
      if (bucket === undefined) membersByRoomId.set(roomId, [session]);
      else bucket.push(session);
    } else {
      standalone.push(session);
    }
  }

  const allEntries: RecentWindowEntry<T, R>[] = [
    ...standalone.map((node) => ({
      kind: "session" as const,
      node,
      updatedAt: node.tree?.updatedAt ?? node.updatedAt,
    })),
    ...rooms.map((room) => {
      const members = membersByRoomId.get(room.roomId) ?? [];
      let updatedAt = room.updatedAt;
      for (const member of members) {
        const memberUpdatedAt = member.tree?.updatedAt ?? member.updatedAt;
        if (memberUpdatedAt > updatedAt) updatedAt = memberUpdatedAt;
      }
      return {
        kind: "group" as const,
        room,
        members,
        updatedAt,
      };
    }),
  ];

  allEntries.sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    const leftId = left.kind === "group" ? `g:${left.room.roomId}` : `s:${left.node.id}`;
    const rightId = right.kind === "group" ? `g:${right.room.roomId}` : `s:${right.node.id}`;
    return leftId.localeCompare(rightId);
  });

  let ordinary = 0;
  const entries = allEntries.filter((entry) => {
    const alwaysVisible =
      entry.kind === "session"
        ? isAlwaysVisibleSession(entry.node, false)
        : entry.members.some((member) => isAlwaysVisibleSession(member, false));
    if (alwaysVisible) return true;
    const targeted =
      entry.kind === "session"
        ? isTargetSession(entry.node, currentId, revealId)
        : entry.members.some((member) => isTargetSession(member, currentId, revealId));
    return ordinary++ < limit || targeted;
  });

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
