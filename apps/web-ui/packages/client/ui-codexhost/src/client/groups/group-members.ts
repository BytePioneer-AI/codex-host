/** Member display preferences and direct-member rows in the Group Chat sidebar. */
import type { GroupRoom } from "@codexhost/shared-contracts";
import { createSnapshotStore, scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  delegatedParentIdOf,
  type GroupDelegatedThreadItem,
  type GroupDelegatedThreadStatus,
} from "./subsessions.ts";
import {
  isGroupMemberVisibleInSidebar,
  memberRemoteHostIdOf,
  visibleRoomMembers,
} from "./derive.ts";

export function createMemberOrder(roomId: string | null) {
  const key =
    roomId === null
      ? null
      : scopeRelayV2StorageKey(`codexhost.groups.memberOrder.v1.${encodeURIComponent(roomId)}`);
  const order = createSnapshotStore<readonly string[]>([]);
  let lastStored: string | null = null;

  function refresh() {
    if (key === null || typeof window === "undefined") return;
    try {
      // A queued storage event can predate a newer local move. Read the current value.
      const raw = window.localStorage.getItem(key);
      if (raw === lastStored) return;
      const ids: unknown = raw === null ? [] : JSON.parse(raw);
      if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) {
        lastStored = raw;
        order.set(ids);
      }
    } catch {
      // Keep the in-memory order when storage is inaccessible or malformed.
    }
  }

  refresh();
  return {
    subscribe(listener: () => void) {
      const unsubscribe = order.subscribe(listener);
      if (key === null || typeof window === "undefined") return unsubscribe;
      const onStorage = (event: StorageEvent) => {
        if (event.key === key || event.key === null) refresh();
      };
      window.addEventListener("storage", onStorage);
      refresh();
      return () => {
        window.removeEventListener("storage", onStorage);
        unsubscribe();
      };
    },
    getSnapshot: order.getSnapshot,
    move(ids: readonly string[], active: string, over: string, roster?: readonly string[]) {
      const from = ids.indexOf(active);
      const to = ids.indexOf(over);
      if (from < 0 || to < 0 || from === to) return;
      const moved = [...ids];
      moved.splice(from, 1);
      moved.splice(to, 0, active);
      // The mention strip omits muted seats. Only replace the displayed slots in the full order.
      let next = moved;
      if (roster && roster.length !== ids.length) {
        const displayed = new Set(ids);
        let index = 0;
        next = roster.map((id) => (displayed.has(id) ? moved[index++]! : id));
      }
      if (key !== null && typeof window !== "undefined") {
        try {
          const raw = JSON.stringify(next);
          window.localStorage.setItem(key, raw);
          lastStored = raw;
        } catch {
          // Sorting still works when browser storage is unavailable.
        }
      }
      order.set(next);
    },
  };
}

export type MemberOrder = ReturnType<typeof createMemberOrder>;

function isRemoteSession(summary: SessionSummary): boolean {
  const values = summary.projectionValues;
  return (
    (values?.threadReference?.hostId !== undefined && values.threadReference.hostId !== "local") ||
    (values?.remoteHost?.hostId !== undefined && values.remoteHost.hostId !== "local")
  );
}

export interface SidebarGroupMember {
  readonly member: GroupRoom["members"][number];
  /** Only local Threads can be opened natively; remote members stay listed but disabled. */
  readonly openable: boolean;
}

/** Direct, non-removed members (muted included) of one room, in roster order. */
export function deriveSidebarGroupMembers(room: GroupRoom): readonly SidebarGroupMember[] {
  return visibleRoomMembers(room).map((member) => ({
    member,
    openable: memberRemoteHostIdOf(member, room) === undefined,
  }));
}

/** IDs of the nearest member ancestors of `threadId`, walking up the delegation tree. */
function findAncestorMemberThreadIds(threadId: string, sessionList: SessionListState): string[] {
  const ancestors: string[] = [];
  const visited = new Set<string>([threadId]);
  let cursor: SessionSummary | undefined = sessionList.byId[threadId as SessionId];
  if (cursor === undefined || cursor.origin === "subagent" || isRemoteSession(cursor))
    return ancestors;
  while (cursor !== undefined) {
    const parentId = delegatedParentIdOf(cursor, sessionList);
    if (parentId === null || visited.has(parentId)) break;
    visited.add(parentId);
    ancestors.push(parentId);
    cursor = sessionList.byId[parentId as SessionId];
  }
  return ancestors;
}

/**
 * Local Thread IDs the native sidebar may hide because the mounted Group Chats section lists
 * them under their group: members created inside a group (hidden in every live local seat)
 * together with the Threads they delegated. Removed seats, former Thread IDs, remote groups
 * and remote members never count, and a Thread stays visible when it or an ancestor is a
 * member shown in the sidebar.
 */
export function deriveHideableMemberThreadIds(
  rooms: readonly GroupRoom[],
  sessionList?: SessionListState,
): readonly string[] {
  const hiddenByThreadId = new Map<string, boolean>();
  const visibleLocalIds = new Set<string>();
  for (const room of rooms) {
    for (const member of visibleRoomMembers(room)) {
      if (memberRemoteHostIdOf(member, room) !== undefined) continue;
      if (isGroupMemberVisibleInSidebar(member)) {
        visibleLocalIds.add(member.threadId);
        hiddenByThreadId.delete(member.threadId);
      } else if (!visibleLocalIds.has(member.threadId)) {
        hiddenByThreadId.set(member.threadId, true);
      }
    }
  }
  const hiddenDirectIds = new Set(hiddenByThreadId.keys());
  const delegatedIds: string[] = [];
  if (sessionList !== undefined && hiddenDirectIds.size > 0) {
    for (const id of Object.keys(sessionList.byId)) {
      if (hiddenDirectIds.has(id) || visibleLocalIds.has(id)) continue;
      const ancestors = findAncestorMemberThreadIds(id, sessionList);
      // The nearest member ancestor wins: a visible member owns its own delegated Tree.
      const owner = ancestors.find(
        (ancestor) => hiddenDirectIds.has(ancestor) || visibleLocalIds.has(ancestor),
      );
      if (owner !== undefined && hiddenDirectIds.has(owner)) delegatedIds.push(id);
    }
  }
  return [...hiddenDirectIds, ...delegatedIds];
}

/**
 * The single group whose row is highlighted while `activeThreadId` is the native route: the
 * group the Thread was opened from when it still holds that Thread, else the first group
 * holding it as a member or as a Thread delegated by one of its members.
 */
export function deriveActiveMemberRoomId(
  rooms: readonly GroupRoom[],
  activeThreadId: string | null,
  returnRoomId: string | null,
  sessionList?: SessionListState,
): string | null {
  if (activeThreadId === null) return null;
  const roomIdsByMemberThreadId = new Map<string, string[]>();
  for (const room of rooms) {
    for (const member of visibleRoomMembers(room)) {
      if (memberRemoteHostIdOf(member, room) !== undefined) continue;
      const roomIds = roomIdsByMemberThreadId.get(member.threadId) ?? [];
      roomIdsByMemberThreadId.set(member.threadId, [...roomIds, room.roomId]);
    }
  }
  const lineage =
    sessionList === undefined
      ? [activeThreadId]
      : [activeThreadId, ...findAncestorMemberThreadIds(activeThreadId, sessionList)];
  const roomIdsOf = (threadId: string) => roomIdsByMemberThreadId.get(threadId) ?? [];
  // The group the Thread was opened from wins even when a nearer Thread belongs to another group.
  if (returnRoomId !== null && lineage.some((id) => roomIdsOf(id).includes(returnRoomId)))
    return returnRoomId;
  for (const threadId of lineage) {
    const holdingRoomId = roomIdsOf(threadId)[0];
    if (holdingRoomId !== undefined) return holdingRoomId;
  }
  return null;
}

const DELEGATED_STATUS_RANK: Record<GroupDelegatedThreadStatus, number> = {
  needsYou: 0,
  running: 1,
  failed: 2,
  completed: 3,
};

export interface OrderedMemberDelegatedThreads {
  readonly items: readonly GroupDelegatedThreadItem[];
  /** Leading items belonging to subtrees with at least one `needsYou` or `running` Thread. */
  readonly activeCount: number;
}

/**
 * Order one member's delegated Threads as a parent-before-child tree so nested delegations
 * (`depth >= 2`) always appear directly beneath their own parent rather than floating above a
 * completed parent. Sibling subtrees sort by their highest-priority status (`needsYou` >
 * `running` > `failed` > `completed`), then newest `updatedAt` within the subtree.
 */
export function orderMemberDelegatedThreads(
  items: readonly GroupDelegatedThreadItem[],
  sessionList: SessionListState,
): OrderedMemberDelegatedThreads {
  if (items.length === 0) return { items: [], activeCount: 0 };

  const byId = new Map<string, GroupDelegatedThreadItem>();
  for (const item of items) byId.set(item.threadId, item);

  const roots: GroupDelegatedThreadItem[] = [];
  const childrenByParent = new Map<string, GroupDelegatedThreadItem[]>();
  for (const item of items) {
    const summary = sessionList.byId[item.threadId];
    const parentId = summary !== undefined ? delegatedParentIdOf(summary, sessionList) : null;
    if (parentId !== null && parentId !== item.threadId && byId.has(parentId)) {
      const siblings = childrenByParent.get(parentId) ?? [];
      siblings.push(item);
      childrenByParent.set(parentId, siblings);
    } else {
      roots.push(item);
    }
  }

  type SubtreeMetrics = { readonly rank: number; readonly updatedAt: number };
  const metricsById = new Map<string, SubtreeMetrics>();
  const computing = new Set<string>();
  const metricsOf = (item: GroupDelegatedThreadItem): SubtreeMetrics => {
    const cached = metricsById.get(item.threadId);
    if (cached !== undefined) return cached;
    let rank = DELEGATED_STATUS_RANK[item.status];
    let updatedAt = item.updatedAt;
    if (!computing.has(item.threadId)) {
      computing.add(item.threadId);
      for (const child of childrenByParent.get(item.threadId) ?? []) {
        const childMetrics = metricsOf(child);
        if (childMetrics.rank < rank) rank = childMetrics.rank;
        if (childMetrics.updatedAt > updatedAt) updatedAt = childMetrics.updatedAt;
      }
      computing.delete(item.threadId);
    }
    const metrics = { rank, updatedAt };
    metricsById.set(item.threadId, metrics);
    return metrics;
  };

  const compareSubtrees = (
    left: GroupDelegatedThreadItem,
    right: GroupDelegatedThreadItem,
  ): number => {
    const leftMetrics = metricsOf(left);
    const rightMetrics = metricsOf(right);
    if (leftMetrics.rank !== rightMetrics.rank) return leftMetrics.rank - rightMetrics.rank;
    if (leftMetrics.updatedAt !== rightMetrics.updatedAt) {
      return rightMetrics.updatedAt - leftMetrics.updatedAt;
    }
    return String(left.threadId).localeCompare(String(right.threadId));
  };

  const ordered: GroupDelegatedThreadItem[] = [];
  const visited = new Set<string>();
  const appendTree = (node: GroupDelegatedThreadItem): void => {
    if (visited.has(node.threadId)) return;
    visited.add(node.threadId);
    ordered.push(node);
    const children = [...(childrenByParent.get(node.threadId) ?? [])].sort(compareSubtrees);
    for (const child of children) appendTree(child);
  };

  let activeCount = 0;
  for (const root of [...roots].sort(compareSubtrees)) {
    const before = ordered.length;
    appendTree(root);
    if (metricsOf(root).rank <= DELEGATED_STATUS_RANK.running) {
      activeCount += ordered.length - before;
    }
  }
  for (const item of items) appendTree(item);

  return { items: ordered, activeCount };
}

export interface DelegatedThreadBranch {
  readonly item: GroupDelegatedThreadItem;
  readonly children: readonly DelegatedThreadBranch[];
}

/**
 * Nest an ordered, truncated slice of one member's delegated Threads: a Thread whose parent is
 * also in the slice becomes that parent's child, every other Thread stays a root. Relative
 * order is preserved; a Thread is never repeated, so a parent cycle degrades into roots
 * rather than a drop or an endless branch.
 */
export function buildDelegatedBranchTree(
  items: readonly GroupDelegatedThreadItem[],
  sessionList: SessionListState,
): readonly DelegatedThreadBranch[] {
  type MutableBranch = { item: GroupDelegatedThreadItem; children: MutableBranch[] };
  const branchByThreadId = new Map<string, MutableBranch>();
  for (const item of items) {
    branchByThreadId.set(item.threadId, { item, children: [] });
  }
  const attached = new Set<string>();
  for (const item of items) {
    const summary = sessionList.byId[item.threadId];
    const parentId = summary !== undefined ? delegatedParentIdOf(summary, sessionList) : null;
    const parent = parentId === null ? undefined : branchByThreadId.get(parentId);
    if (parent !== undefined && parent.item.threadId !== item.threadId) {
      parent.children.push(branchByThreadId.get(item.threadId)!);
      attached.add(item.threadId);
    }
  }
  const built = new Set<string>();
  const build = (branch: MutableBranch): DelegatedThreadBranch => {
    built.add(branch.item.threadId);
    return {
      item: branch.item,
      children: branch.children.filter((child) => !built.has(child.item.threadId)).map(build),
    };
  };
  const roots: DelegatedThreadBranch[] = [];
  for (const item of items) {
    if (!attached.has(item.threadId) && !built.has(item.threadId)) {
      roots.push(build(branchByThreadId.get(item.threadId)!));
    }
  }
  for (const item of items) {
    // Any attached node still unreached belongs to a parent cycle.
    if (!built.has(item.threadId)) {
      roots.push(build(branchByThreadId.get(item.threadId)!));
    }
  }
  return roots;
}
