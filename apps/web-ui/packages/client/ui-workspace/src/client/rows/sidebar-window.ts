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

export type RecentPriority = 0 | 1 | 2;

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
      readonly priority: RecentPriority;
    }
  | {
      readonly kind: "group";
      readonly room: R;
      readonly members: readonly T[];
      readonly updatedAt: number;
      readonly alwaysVisible: boolean;
      readonly priority: RecentPriority;
    };

/** Stable browser-local key identifying one Recents entry (standalone session or Group Chat room). */
export function recentEntryKey(
  entry:
    | { readonly kind: "session"; readonly node: { readonly id: string } }
    | { readonly kind: "group"; readonly room: { readonly roomId: string } },
): string {
  return entry.kind === "group" ? `g:${entry.room.roomId}` : `s:${entry.node.id}`;
}

export interface RecentDragCandidate {
  readonly key: string;
  readonly priority: RecentPriority;
  readonly blank?: boolean | undefined;
}

/**
 * Reorder one Recents entry within its active-priority bucket (`0` pending interaction,
 * `1` running, `2` ordinary), preserving saved manual positions of other buckets and
 * entries outside the visible window.
 */
export function recentDragOrder(
  visibleEntries: readonly RecentDragCandidate[],
  savedOrder: readonly string[],
  drag: { readonly key: string; readonly priority: RecentPriority },
  over: { readonly key: string; readonly half: "before" | "after" },
): string[] | undefined {
  const source = visibleEntries.find((entry) => entry.key === drag.key);
  const target = visibleEntries.find((entry) => entry.key === over.key);
  if (
    source === undefined ||
    target === undefined ||
    source.blank === true ||
    source.key === target.key ||
    source.priority !== drag.priority ||
    target.priority !== drag.priority
  ) {
    return undefined;
  }
  const bucket = visibleEntries.filter((entry) => entry.priority === drag.priority);
  const sourceIndex = bucket.findIndex((entry) => entry.key === source.key);
  const withoutSource = bucket.filter((entry) => entry.key !== source.key);
  const targetIndex = withoutSource.findIndex((entry) => entry.key === target.key);
  if (sourceIndex === -1 || targetIndex === -1) return undefined;
  const insertAt = targetIndex + (over.half === "after" ? 1 : 0);
  if (insertAt === sourceIndex) return undefined;

  const normalizedSaved: string[] = [];
  const seen = new Set<string>();
  for (const rawKey of savedOrder) {
    const normalized = rawKey.startsWith("s:") || rawKey.startsWith("g:") ? rawKey : `s:${rawKey}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      normalizedSaved.push(normalized);
    }
  }

  // Ensure every visible entry in the active bucket has an anchor in the saved
  // sequence without disturbing unrelated or hidden entries already persisted.
  const merged = [...normalizedSaved];
  let lastAnchoredKey: string | null = null;
  let pendingLeading: string[] = [];
  for (const entry of bucket) {
    const key = entry.key;
    if (seen.has(key)) {
      if (pendingLeading.length > 0) {
        const anchorIndex = merged.indexOf(key);
        merged.splice(anchorIndex, 0, ...pendingLeading);
        pendingLeading = [];
      }
      lastAnchoredKey = key;
    } else if (lastAnchoredKey === null) {
      pendingLeading.push(key);
      seen.add(key);
    } else {
      const prevIndex = merged.indexOf(lastAnchoredKey);
      merged.splice(prevIndex + 1, 0, key);
      seen.add(key);
      lastAnchoredKey = key;
    }
  }
  if (pendingLeading.length > 0) {
    merged.splice(0, 0, ...pendingLeading);
  }

  // Move only the dragged source relative to the target so untouched entries
  // keep their anchors across hidden items.
  const currentSourceIndex = merged.indexOf(source.key);
  if (currentSourceIndex !== -1) merged.splice(currentSourceIndex, 1);
  const currentTargetIndex = merged.indexOf(target.key);
  if (currentTargetIndex === -1) return undefined;
  const moveInsertAt = currentTargetIndex + (over.half === "after" ? 1 : 0);
  merged.splice(moveInsertAt, 0, source.key);
  return merged;
}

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
  options?: { readonly manualOrder?: readonly string[] | undefined },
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
        readonly priority: RecentPriority;
      }
    | {
        readonly kind: "group";
        readonly room: R;
        readonly members: readonly T[];
        readonly allMembers: readonly RecentSidebarRow[];
        readonly updatedAt: number;
        readonly priority: RecentPriority;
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
      let priority: RecentPriority = 2;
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
        const memberPriority = priorityBySessionId.get(id) ?? 2;
        if (memberPriority < priority) priority = memberPriority as RecentPriority;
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

  const manualRank = new Map<string, number>();
  if (options?.manualOrder !== undefined) {
    for (let i = 0; i < options.manualOrder.length; i += 1) {
      const key = options.manualOrder[i];
      if (key !== undefined && !manualRank.has(key)) manualRank.set(key, i);
    }
  }
  const rankOf = (entry: InternalRecentEntry): number | undefined => {
    if (manualRank.size === 0) return undefined;
    const key = recentEntryKey(entry);
    const direct = manualRank.get(key);
    if (direct !== undefined) return direct;
    return entry.kind === "session" ? manualRank.get(entry.node.id) : undefined;
  };

  // Precompute the newest updatedAt among manually ordered entries per priority
  // bucket so brand-new or freshly active unranked entries (strictly newer than
  // the manually ordered block) rise above manual entries instead of
  // disappearing behind overflow, while older unranked entries (including rows
  // between a targeted old conversation and the top window) stay below manual
  // entries and comparator order remains strictly transitive.
  const newestRankedUpdatedAtByPriority = new Map<RecentPriority, number>();
  if (manualRank.size > 0) {
    for (const entry of allEntries) {
      if (rankOf(entry) === undefined) continue;
      const currentNewest = newestRankedUpdatedAtByPriority.get(entry.priority);
      if (currentNewest === undefined || entry.updatedAt > currentNewest) {
        newestRankedUpdatedAtByPriority.set(entry.priority, entry.updatedAt);
      }
    }
  }
  const manualTierOf = (entry: InternalRecentEntry): 0 | 1 | 2 => {
    if (rankOf(entry) !== undefined) return 1;
    const newestRanked = newestRankedUpdatedAtByPriority.get(entry.priority);
    if (newestRanked !== undefined && entry.updatedAt > newestRanked) return 0;
    return 2;
  };

  allEntries.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (manualRank.size > 0) {
      const leftTier = manualTierOf(left);
      const rightTier = manualTierOf(right);
      if (leftTier !== rightTier) return leftTier - rightTier;
      if (leftTier === 1) {
        const leftRank = rankOf(left);
        const rightRank = rankOf(right);
        if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) {
          return leftRank - rightRank;
        }
      }
    }
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    const leftId = recentEntryKey(left);
    const rightId = recentEntryKey(right);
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
            alwaysVisible,
            updatedAt: entry.updatedAt,
            priority: entry.priority,
          }
        : {
            kind: "session",
            node: entry.node,
            updatedAt: entry.updatedAt,
            alwaysVisible,
            priority: entry.priority,
          },
    );
  }

  return {
    entries,
    hiddenCount: allEntries.length - entries.length,
    ordinaryCount: ordinary,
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
 * Whether expanding Recents to `nextLimit` ordinary entries crosses the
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
  options?: { readonly manualOrder?: readonly string[] | undefined },
): boolean {
  if (watermark === undefined) return true;
  const nextWindow = recentSidebarWindow(sessions, rooms, nextLimit, undefined, undefined, options);
  if (nextWindow.hiddenCount === 0) return true;
  let oldestOrdinary = Infinity;
  for (const entry of nextWindow.entries) {
    if (entry.alwaysVisible) continue;
    if (entry.updatedAt < oldestOrdinary) oldestOrdinary = entry.updatedAt;
  }
  return oldestOrdinary <= watermark;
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
