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

export interface SessionSidebarMetadataLike {
  readonly projectionValues?:
    | {
        readonly sessionListMetadata?:
          | {
              readonly showInSidebar?: boolean | undefined;
              readonly scheduleRef?: unknown;
            }
          | undefined;
      }
    | undefined;
}

/** Collect session IDs whose persisted list metadata marks `showInSidebar: false`. */
export function collectHiddenMetadataSessionIds(
  byId: Readonly<Record<string, SessionSidebarMetadataLike | undefined>>,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  for (const id in byId) {
    if (byId[id]?.projectionValues?.sessionListMetadata?.showInSidebar === false) {
      hidden.add(id);
    }
  }
  return hidden;
}

function collectGroupMemberVisibilitySets(
  rooms: readonly Pick<RecentSidebarGroupRoom, "memberThreadIds" | "hiddenMemberThreadIds">[],
): { readonly hidden: ReadonlySet<string>; readonly visible: ReadonlySet<string> } {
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
  return { hidden, visible };
}

/** Collect member thread IDs hidden from sidebar lists, preserving threads visible in any room. */
export function collectHiddenGroupMemberIds(
  rooms: readonly Pick<RecentSidebarGroupRoom, "memberThreadIds" | "hiddenMemberThreadIds">[],
): ReadonlySet<string> {
  return collectGroupMemberVisibilitySets(rooms).hidden;
}

function effectiveHiddenMetadataIds(
  byId: Readonly<Record<string, SessionSidebarMetadataLike | undefined>>,
  visibleGroupMemberIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const raw = collectHiddenMetadataSessionIds(byId);
  if (raw.size === 0 || visibleGroupMemberIds.size === 0) return raw;
  const filtered = new Set<string>();
  for (const id of raw) {
    // An active visible group seat overrides stale group-derived `showInSidebar: false`
    // metadata while keeping schedule-owned hidden Threads hidden.
    if (
      visibleGroupMemberIds.has(id) &&
      byId[id]?.projectionValues?.sessionListMetadata?.scheduleRef === undefined
    ) {
      continue;
    }
    filtered.add(id);
  }
  return filtered;
}

/** Merge hidden group member IDs with sessions flagged `showInSidebar: false`. */
export function collectHiddenSidebarSessionIds(
  rooms: readonly Pick<RecentSidebarGroupRoom, "memberThreadIds" | "hiddenMemberThreadIds">[],
  byId: Readonly<Record<string, SessionSidebarMetadataLike | undefined>>,
): ReadonlySet<string> {
  const { hidden: hiddenGroupIds, visible: visibleGroupIds } =
    collectGroupMemberVisibilitySets(rooms);
  const hiddenMetaIds = effectiveHiddenMetadataIds(byId, visibleGroupIds);
  if (hiddenMetaIds.size === 0) return hiddenGroupIds;
  if (hiddenGroupIds.size === 0) return hiddenMetaIds;
  const merged = new Set<string>(hiddenGroupIds);
  for (const id of hiddenMetaIds) merged.add(id);
  return merged;
}

const EMPTY_HIDDEN_IDS: ReadonlySet<string> = new Set();

/** Derive both unified hidden IDs and metadata-only hidden IDs for sidebar views. */
export function collectSidebarHiddenSets(
  rooms: readonly Pick<RecentSidebarGroupRoom, "memberThreadIds" | "hiddenMemberThreadIds">[],
  byId: Readonly<Record<string, SessionSidebarMetadataLike | undefined>>,
  archivedOnly: boolean,
): {
  readonly all: ReadonlySet<string>;
  readonly metadata: ReadonlySet<string>;
} {
  if (archivedOnly) return { all: EMPTY_HIDDEN_IDS, metadata: EMPTY_HIDDEN_IDS };
  const { hidden: groupHidden, visible: groupVisible } = collectGroupMemberVisibilitySets(rooms);
  const metadata = effectiveHiddenMetadataIds(byId, groupVisible);
  if (metadata.size === 0) return { all: groupHidden, metadata };
  if (groupHidden.size === 0) return { all: metadata, metadata };
  const all = new Set<string>(groupHidden);
  for (const id of metadata) all.add(id);
  return { all, metadata };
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

/**
 * One Recents entry. `alwaysVisible` entries are listed regardless of `limit`:
 * active standalone sessions, and rooms with an active member, including
 * members hidden from the list.
 */
export type RecentWindowEntry<T, R> =
  | {
      readonly kind: "session";
      readonly node: T;
      readonly updatedAt: number;
      readonly alwaysVisible: boolean;
    }
  | {
      readonly kind: "group";
      readonly room: R;
      readonly members: readonly T[];
      readonly updatedAt: number;
      readonly alwaysVisible: boolean;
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

function countsTowardWorkspaceLimit(
  session: Pick<SidebarRow, "blank" | "pinned">,
  keepPinned: boolean,
): boolean {
  return !session.blank && !(keepPinned && session.pinned);
}

/** Activity can reveal a row beyond the window, but never frees a slot inside it. */
export function sidebarWindow<T extends SidebarRow>(
  sessions: readonly T[],
  limit: number,
  currentId?: string,
  revealId?: string,
  options?: { readonly keepPinned?: boolean },
): { rows: readonly T[]; hiddenCount: number; ordinaryCount: number } {
  const keepPinned = options?.keepPinned ?? true;
  let position = 0;
  let ordinary = 0;
  const rows = sessions.filter((session) => {
    if (countsTowardWorkspaceLimit(session, keepPinned)) position += 1;
    if (isAlwaysVisibleSession(session, keepPinned)) return true;
    ordinary += 1;
    return position <= limit || isTargetSession(session, currentId, revealId);
  });
  return { rows, hiddenCount: sessions.length - rows.length, ordinaryCount: ordinary };
}

/**
 * Whether a group still has a useful inline expansion action.
 *
 * Recents shares a catalog-wide pagination cursor with Workspace groups. Once
 * every loaded Recent row is visible, that cursor alone does not prove that
 * another Recent row exists, so it must not keep a no-op Recent "expand" button
 * on screen.
 */
export function sessionGroupCanExpand(
  hiddenCount: number,
  hasMore: boolean | undefined,
  isRecentGroup: boolean,
): boolean {
  return hiddenCount > 0 || (!isRecentGroup && hasMore === true);
}

/** Request one more catalog page when an expanded Recent window has no hidden row to reveal. */
export function recentShouldPrefetchPage(
  hiddenCount: number,
  hasMore: boolean | undefined,
  isRecentGroup: boolean,
  crossesWatermark: boolean,
): boolean {
  return isRecentGroup && hiddenCount === 0 && hasMore === true && crossesWatermark;
}

/**
 * Auto-fetch one history page only when the loaded conversations cannot fill
 * the initial workspace window, regardless of their activity.
 */
export function needsWorkspaceHistoryFill(
  sessions: readonly Pick<SidebarRow, "blank" | "pinned">[],
  limit: number = GROUP_INITIAL_ROWS,
  options?: { readonly keepPinned?: boolean },
): boolean {
  if (limit <= 0) return false;
  const keepPinned = options?.keepPinned ?? true;
  let loaded = 0;
  for (const session of sessions) {
    if (!countsTowardWorkspaceLimit(session, keepPinned)) continue;
    loaded += 1;
    if (loaded >= limit) return false;
  }
  return true;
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
  extraHiddenSessionIds?: ReadonlySet<string>,
): {
  entries: readonly RecentWindowEntry<T, R>[];
  hiddenCount: number;
  ordinaryCount: number;
  oldestInWindow: number | undefined;
} {
  const hiddenMemberIds = collectHiddenGroupMemberIds(rooms);
  const hasExtraHidden = extraHiddenSessionIds !== undefined && extraHiddenSessionIds.size > 0;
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

  // Prune hidden group members (including pinned ones, which stay in the top Pinned
  // section) and unpinned metadata-hidden sessions (`showInSidebar: false`) while
  // promoting visible non-hidden descendants.
  const effectiveHiddenIds = !hasExtraHidden
    ? hiddenMemberIds
    : (() => {
        const pinnedIds = new Set<string>();
        const collectPinned = (node: RecentSidebarRow): void => {
          if (node.pinned) pinnedIds.add(node.id);
          for (const child of node.tree?.children ?? []) {
            collectPinned(child as RecentSidebarRow);
          }
        };
        for (const session of sessions) collectPinned(session);
        const merged = new Set<string>(hiddenMemberIds);
        for (const id of extraHiddenSessionIds) {
          if (!pinnedIds.has(id)) merged.add(id);
        }
        return merged;
      })();

  const visibleRoots =
    effectiveHiddenIds.size === 0
      ? sessions
      : pruneThreadTree(
          sessions as readonly (T & { tree?: { children?: readonly T[] } })[],
          (session) => effectiveHiddenIds.has(session.id),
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

  // Choose the window by recency before promoting active entries. Activity outside
  // the window can reveal an older row without displacing a more recent one.
  allEntries.sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    const leftId = left.kind === "group" ? `g:${left.room.roomId}` : `s:${left.node.id}`;
    const rightId = right.kind === "group" ? `g:${right.room.roomId}` : `s:${right.node.id}`;
    return leftId.localeCompare(rightId);
  });

  let position = 0;
  let oldestInWindow: number | undefined;
  let ordinary = 0;
  const byPriority: RecentWindowEntry<T, R>[][] = [];
  for (const entry of allEntries) {
    if (entry.kind === "group" || !entry.node.blank) {
      position += 1;
      if (position <= limit) oldestInWindow = entry.updatedAt;
    }
    const alwaysVisible =
      entry.kind === "session"
        ? isAlwaysVisibleSession(entry.node, false)
        : entry.priority < 2 ||
          entry.members.some((member) => isAlwaysVisibleSession(member, false)) ||
          entry.allMembers.some((member) => isOwnAlwaysVisibleSession(member, false));
    const targeted =
      entry.kind === "session"
        ? isTargetSession(entry.node, currentId, revealId)
        : entry.members.some((member) => isTargetSession(member, currentId, revealId)) ||
          entry.allMembers.some((member) => member.id === currentId || member.id === revealId);
    if (!alwaysVisible) ordinary += 1;
    if (position > limit && !alwaysVisible && !targeted) continue;
    (byPriority[entry.priority] ??= []).push(
      entry.kind === "group"
        ? {
            kind: "group",
            room: entry.room,
            members: entry.members,
            alwaysVisible,
            updatedAt: entry.updatedAt,
          }
        : {
            kind: "session",
            node: entry.node,
            updatedAt: entry.updatedAt,
            alwaysVisible,
          },
    );
  }

  const entries = byPriority.flat();
  return {
    entries,
    hiddenCount: allEntries.length - entries.length,
    ordinaryCount: ordinary,
    oldestInWindow,
  };
}

export interface PaginatedCatalogSession {
  readonly id: string;
  readonly updatedAt: number;
  readonly blank: boolean;
  readonly origin?: string | undefined;
  readonly remote?: unknown;
  readonly harnessId?: string | undefined;
}

/**
 * Oldest loaded timestamp guaranteed to bound paginated server history
 * (local official Codex pages and paginated remote pages).
 *
 * Local external Threads are loaded completely on the head page, so expanding
 * Recents past this watermark while `hasMore` is true must request the next
 * server page instead of draining every older external Thread first.
 *
 * Out-of-cursor rows (pinned, sectioned, workspace-only, direct-lookup, and
 * supplemented delegation ancestors) are excluded so they cannot pull the
 * watermark into the distant past.
 */
export function recentPaginatedCatalogWatermark(
  sessions: readonly PaginatedCatalogSession[],
  options: {
    readonly excludedIds: ReadonlySet<string>;
    readonly archivedIds: ReadonlySet<string>;
    readonly archivedFilter: "default" | "show" | "only";
    readonly parentIds: ReadonlySet<string>;
  },
): number | undefined {
  let localCodexLiveMin = Infinity;
  let localCodexArchivedMin = Infinity;
  let remoteLiveMin = Infinity;
  let remoteArchivedMin = Infinity;
  for (const session of sessions) {
    if (session.blank || session.origin === "subagent") continue;
    if (options.excludedIds.has(session.id) || options.parentIds.has(session.id)) continue;
    const isArchived = options.archivedIds.has(session.id);
    if (options.archivedFilter === "default" && isArchived) continue;
    if (options.archivedFilter === "only" && !isArchived) continue;
    if (session.remote !== undefined && session.remote !== null) {
      if (isArchived) {
        if (session.updatedAt < remoteArchivedMin) remoteArchivedMin = session.updatedAt;
      } else if (session.updatedAt < remoteLiveMin) {
        remoteLiveMin = session.updatedAt;
      }
    } else if (session.harnessId === "codex") {
      if (isArchived) {
        if (session.updatedAt < localCodexArchivedMin) localCodexArchivedMin = session.updatedAt;
      } else if (session.updatedAt < localCodexLiveMin) {
        localCodexLiveMin = session.updatedAt;
      }
    }
  }
  const candidates = [
    localCodexLiveMin,
    localCodexArchivedMin,
    remoteLiveMin,
    remoteArchivedMin,
  ].filter((value) => Number.isFinite(value));
  return candidates.length === 0 ? undefined : Math.max(...candidates);
}

/**
 * Whether expanding Recents to `nextLimit` entries in recency order crosses the
 * paginated server watermark (so `loadMoreSessions()` should run alongside
 * extending the local window).
 */
export function recentExpandCrossesWatermark<
  T extends RecentSidebarRow,
  R extends RecentSidebarGroupRoom,
>(
  sessions: readonly T[],
  rooms: readonly R[],
  nextLimit: number,
  watermark: number | undefined,
  extraHiddenSessionIds?: ReadonlySet<string>,
): boolean {
  if (watermark === undefined) return true;
  const nextWindow = recentSidebarWindow(
    sessions,
    rooms,
    nextLimit,
    undefined,
    undefined,
    extraHiddenSessionIds,
  );
  if (nextWindow.hiddenCount === 0) return true;
  return nextWindow.oldestInWindow !== undefined && nextWindow.oldestInWindow <= watermark;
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
