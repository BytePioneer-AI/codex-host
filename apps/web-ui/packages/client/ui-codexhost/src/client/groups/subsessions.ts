/**
 * Pure derivations for Group Chat delegated subsessions (descendants linked via `threadTreeParent`):
 * - Recursive member ownership & cycle-safe lineage resolution (children, grandchildren, ...)
 * - Hidden sidebar thread set expansion for `showInSidebar: false` members and their descendants
 * - Per-member active subsession counts and room-level activity aggregation
 * - Room lookup for `ReturnToGroupBanner` on direct members and recursive descendants
 */
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  resolveThreadLinkSessionId,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import type { GroupMember, GroupRoom, ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import { extractDelegatedSubsessionIdentity } from "../summary-island/model.ts";

declare module "@deepseek-ai/dsh-api-session-controller/client" {
  interface SessionProjectionMap {
    /** Optional terminal error signal projected for threads in `systemError` state. */
    threadFailed?: boolean;
    /** Harness that owns a delegated Thread; `"codex"` when it is a native Codex Thread. */
    harnessId?: string;
  }
}

export type GroupSubsessionPendingKind = "approval" | "plan-review" | "question";
export type GroupDelegatedThreadStatus = "running" | "needsYou" | "completed" | "failed";

export interface GroupDelegatedThreadItem {
  readonly threadId: SessionId;
  readonly title: string;
  readonly status: GroupDelegatedThreadStatus;
  readonly pendingKind?: GroupSubsessionPendingKind | undefined;
  readonly updatedAt: number;
  readonly member: GroupMember;
  readonly memberId: string;
  readonly displayName: string;
  readonly roleSnapshot?: GroupMember["roleSnapshot"];
  /** Harness that owns this Thread; `"codex"` when it is a native Codex Thread. */
  readonly harnessId?: string | undefined;
  readonly threadHarnessId?: string | undefined;
  readonly threadHarnessName?: string | undefined;
  readonly threadRoleSnapshot?: ThreadRoleSnapshot | undefined;
  readonly threadDraftRoleSlug?: string | undefined;
  readonly hostId?: string | undefined;
  readonly hostOnline?: boolean | undefined;
  readonly depth: number;
}

export interface GroupMemberSubsessionActivity {
  readonly totalCount: number;
  readonly runningCount: number;
  readonly needsYouCount: number;
  readonly activeCount: number;
}

export interface GroupRoomDelegatedThreadsSummary {
  readonly items: readonly GroupDelegatedThreadItem[];
  readonly totalCount: number;
  readonly runningCount: number;
  readonly needsYouCount: number;
  readonly activeCount: number;
  readonly activeSubsessionsByMember: Readonly<Record<string, GroupMemberSubsessionActivity>>;
}

function visiblePendingKind(kind: string | undefined): GroupSubsessionPendingKind | undefined {
  if (kind === "approval" || kind === "plan-review" || kind === "question") return kind;
  return undefined;
}

function toArchivedSessionIdSet(
  archivedSessionIds?: readonly SessionId[] | ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  if (archivedSessionIds === undefined) return undefined;
  if (archivedSessionIds instanceof Set) {
    return archivedSessionIds.size > 0 ? archivedSessionIds : undefined;
  }
  return archivedSessionIds.length > 0 ? new Set<string>(archivedSessionIds) : undefined;
}

function remoteSessionParts(sessionId: string): [string, string] | undefined {
  if (!sessionId.startsWith("web-remote:") || sessionId.startsWith("web-remote:draft-")) {
    return undefined;
  }
  const encoded = sessionId.slice("web-remote:".length);
  try {
    const base64 = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      parsed[0] !== "local" &&
      parsed[0] !== "durable" &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function remoteSessionHostIdOf(sessionId: string): string | undefined {
  return remoteSessionParts(sessionId)?.[0];
}

/** A room-scoped ID is a lookup key, never a native Thread ID on the room owner. */
export function groupThreadTarget(
  room: GroupRoom | undefined,
  sessionId: string,
): string | undefined {
  const parts = remoteSessionParts(sessionId);
  if (!parts || !parts[1].includes("\0")) return sessionId;
  const [owner, scoped] = parts;
  if (room?.remote?.hostId !== owner) return undefined;
  const split = scoped.indexOf("\0");
  const peer = scoped.slice(0, split);
  const threadId = scoped.slice(split + 1);
  const hostId = room.remote.memberHostIds?.[peer];
  if (
    !peer.startsWith("remote-peer:") ||
    !hostId ||
    hostId === owner ||
    threadId.startsWith("web-remote:")
  )
    return undefined;
  try {
    return resolveThreadLinkSessionId(threadReferenceUri({ hostId, threadId, title: "" }));
  } catch {
    // A malformed peer-supplied ID may not be URI-encodable.
    return undefined;
  }
}

function sessionHostId(summary: SessionSummary): string {
  return (
    summary.projectionValues?.threadReference?.hostId ??
    summary.projectionValues?.remoteHost?.hostId ??
    "local"
  );
}

function memberHostId(
  member: Pick<GroupMember, "hostId" | "remote" | "threadId">,
  room: Pick<GroupRoom, "remote">,
): string {
  if (room.remote !== undefined) {
    if (member.hostId !== undefined && member.hostId !== room.remote.hostId) {
      return `transitive:${room.remote.hostId}/${member.hostId}`;
    }
    return room.remote.hostId;
  }
  return (
    member.hostId ?? member.remote?.hostId ?? remoteSessionHostIdOf(member.threadId) ?? "local"
  );
}

export function delegatedParentIdOf(
  summary: SessionSummary,
  sessionList: SessionListState,
): string | null {
  if (summary.origin === "subagent") return null;
  const parentId = summary.projectionValues?.threadTreeParent ?? null;
  if (typeof parentId !== "string" || parentId.length === 0) return null;
  const parent = sessionList.byId[parentId as SessionId];
  if (parent !== undefined && sessionHostId(parent) !== sessionHostId(summary)) {
    return null;
  }
  return parentId;
}

function delegatedThreadTitleOf(summary: SessionSummary): string {
  const displayTitle = summary.displayTitle?.trim();
  if (displayTitle) return displayTitle;
  const title = summary.title?.trim();
  if (title) return title;
  return String(summary.id);
}

function deriveDelegatedThreadStatus(
  summary: SessionSummary,
  sessionStatuses: SessionStatusSnapshot,
): {
  readonly status: GroupDelegatedThreadStatus;
  readonly pendingKind?: GroupSubsessionPendingKind | undefined;
} {
  const live = sessionStatuses.get(summary.id);
  const pendingKind = visiblePendingKind(live?.pendingInteraction?.kind);
  if (pendingKind !== undefined) {
    return { status: "needsYou", pendingKind };
  }
  const running = live?.running ?? summary.running ?? false;
  if (running) {
    return { status: "running" };
  }
  if (summary.projectionValues?.threadFailed === true) {
    return { status: "failed" };
  }
  return { status: "completed" };
}

const STATUS_SORT_RANK: Record<GroupDelegatedThreadStatus, number> = {
  needsYou: 0,
  running: 1,
  failed: 2,
  completed: 3,
};

function compareDelegatedThreadItems(
  left: GroupDelegatedThreadItem,
  right: GroupDelegatedThreadItem,
): number {
  const rankDiff = STATUS_SORT_RANK[left.status] - STATUS_SORT_RANK[right.status];
  if (rankDiff !== 0) return rankDiff;
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
  return String(left.threadId).localeCompare(String(right.threadId));
}

/**
 * Derive all delegated descendant subsessions spawned by non-removed members of `room`
 * (including recursive grandchildren and descendants rooted in a seat's earlier bindings,
 * but never an earlier seat root itself), sorted active-first
 * (`needsYou` > `running` > `failed` > `completed`) then newest `updatedAt`, together
 * with per-member active counts for header avatar badges.
 */
export function deriveRoomDelegatedThreads(
  room: GroupRoom,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
  archivedSessionIds?: readonly SessionId[] | ReadonlySet<string>,
): GroupRoomDelegatedThreadsSummary {
  const archivedSet = toArchivedSessionIdSet(archivedSessionIds);
  const memberByKey = new Map<string, GroupMember>();
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const key = `${memberHostId(member, room)}\0${member.threadId}`;
    if (!memberByKey.has(key)) {
      memberByKey.set(key, member);
    }
  }
  // Current bindings keep priority; former seat threads join as seat-owned roots.
  const seatOwnerByKey = new Map(memberByKey);
  const formerSeatKeys = new Set<string>();
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const hostId = memberHostId(member, room);
    for (const formerThreadId of member.formerThreadIds ?? []) {
      if (formerThreadId === member.threadId) continue;
      const key = `${hostId}\0${formerThreadId}`;
      if (memberByKey.has(key)) continue;
      formerSeatKeys.add(key);
      if (!seatOwnerByKey.has(key)) {
        seatOwnerByKey.set(key, member);
      }
    }
  }
  if (memberByKey.size === 0) {
    return {
      items: [],
      totalCount: 0,
      runningCount: 0,
      needsYouCount: 0,
      activeCount: 0,
      activeSubsessionsByMember: {},
    };
  }

  const items: GroupDelegatedThreadItem[] = [];
  const mutableByMember: Record<
    string,
    { totalCount: number; runningCount: number; needsYouCount: number; activeCount: number }
  > = {};
  let runningCount = 0;
  let needsYouCount = 0;

  for (const summary of Object.values(sessionList.byId)) {
    if (summary === undefined || summary.origin === "subagent") continue;
    if (archivedSet?.has(summary.id)) continue;
    const hostId = sessionHostId(summary);
    const selfKey = `${hostId}\0${summary.id}`;
    if (memberByKey.has(selfKey)) continue;
    // Earlier seat roots stay out of delegated lists; only their true descendants belong here.
    if (formerSeatKeys.has(selfKey)) continue;

    const visited = new Set<string>([summary.id]);
    let cursor: SessionSummary | undefined = summary;
    let ownerMember: GroupMember | undefined;
    let depth = 0;
    while (cursor !== undefined) {
      const parentId = delegatedParentIdOf(cursor, sessionList);
      if (parentId === null || visited.has(parentId)) break;
      visited.add(parentId);
      depth += 1;
      const matched = seatOwnerByKey.get(`${hostId}\0${parentId}`);
      if (matched !== undefined) {
        ownerMember = matched;
        break;
      }
      cursor = sessionList.byId[parentId as SessionId];
    }
    if (ownerMember === undefined) continue;

    const { status, pendingKind } = deriveDelegatedThreadStatus(summary, sessionStatuses);
    if (summary.blank && status !== "running" && status !== "needsYou") continue;

    if (status === "running") runningCount += 1;
    else if (status === "needsYou") needsYouCount += 1;

    const bucket = (mutableByMember[ownerMember.memberId] ??= {
      totalCount: 0,
      runningCount: 0,
      needsYouCount: 0,
      activeCount: 0,
    });
    bucket.totalCount += 1;
    if (status === "running") {
      bucket.runningCount += 1;
      bucket.activeCount += 1;
    } else if (status === "needsYou") {
      bucket.needsYouCount += 1;
      bucket.activeCount += 1;
    }

    const threadIdentity = extractDelegatedSubsessionIdentity(summary);

    items.push({
      threadId: summary.id,
      title: delegatedThreadTitleOf(summary),
      status,
      ...(pendingKind !== undefined ? { pendingKind } : {}),
      updatedAt: summary.updatedAt,
      member: ownerMember,
      memberId: ownerMember.memberId,
      displayName: ownerMember.displayName,
      ...(ownerMember.roleSnapshot !== undefined ? { roleSnapshot: ownerMember.roleSnapshot } : {}),
      ...(summary.projectionValues?.harnessId !== undefined
        ? { harnessId: summary.projectionValues.harnessId }
        : threadIdentity.harnessId !== undefined
          ? { harnessId: threadIdentity.harnessId }
          : {}),
      ...(threadIdentity.harnessId !== undefined
        ? { threadHarnessId: threadIdentity.harnessId }
        : {}),
      ...(threadIdentity.harnessName !== undefined
        ? { threadHarnessName: threadIdentity.harnessName }
        : {}),
      ...(threadIdentity.roleSnapshot !== undefined
        ? { threadRoleSnapshot: threadIdentity.roleSnapshot }
        : {}),
      ...(threadIdentity.draftRoleSlug !== undefined
        ? { threadDraftRoleSlug: threadIdentity.draftRoleSlug }
        : {}),
      ...(threadIdentity.hostId !== undefined ? { hostId: threadIdentity.hostId } : {}),
      ...(threadIdentity.hostOnline !== undefined ? { hostOnline: threadIdentity.hostOnline } : {}),
      depth,
    });
  }

  items.sort(compareDelegatedThreadItems);

  return {
    items,
    totalCount: items.length,
    runningCount,
    needsYouCount,
    activeCount: runningCount + needsYouCount,
    activeSubsessionsByMember: mutableByMember,
  };
}

export interface GroupFormerSeatThreadActivitySummary {
  readonly runningCount: number;
  readonly needsYouCount: number;
}

/**
 * Count a room's earlier seat-bound root Threads (`formerThreadIds`) that are currently
 * running or waiting for user input. Earlier roots stay out of delegated lists, but room
 * activity still reflects their live status.
 */
export function deriveRoomFormerSeatThreadActivity(
  room: GroupRoom,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
  archivedSessionIds?: readonly SessionId[] | ReadonlySet<string>,
): GroupFormerSeatThreadActivitySummary {
  const archivedSet = toArchivedSessionIdSet(archivedSessionIds);
  const currentMemberKeys = new Set<string>();
  for (const member of room.members) {
    if (member.status === "removed") continue;
    currentMemberKeys.add(`${memberHostId(member, room)}\0${member.threadId}`);
  }
  const seen = new Set<string>();
  let runningCount = 0;
  let needsYouCount = 0;
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const hostId = memberHostId(member, room);
    for (const formerThreadId of member.formerThreadIds ?? []) {
      if (formerThreadId === member.threadId) continue;
      if (archivedSet?.has(formerThreadId)) continue;
      const key = `${hostId}\0${formerThreadId}`;
      if (currentMemberKeys.has(key)) continue;
      if (seen.has(key)) continue;
      const summary = sessionList.byId[formerThreadId as SessionId];
      if (summary === undefined || summary.origin === "subagent") continue;
      if (sessionHostId(summary) !== hostId) continue;
      seen.add(key);
      const { status } = deriveDelegatedThreadStatus(summary, sessionStatuses);
      if (summary.blank && status !== "running" && status !== "needsYou") continue;
      if (status === "running") runningCount += 1;
      else if (status === "needsYou") needsYouCount += 1;
    }
  }
  return { runningCount, needsYouCount };
}

/** Resolve viewer IDs once for the member tree, visibility and activity deduplication. */
export function resolveSidebarRoom(room: GroupRoom) {
  const seats = room.members
    .filter((member) => member.status !== "removed")
    .map((member) => {
      const history = [...new Set(member.formerThreadIds ?? [])].filter(
        (id) => id !== member.threadId,
      );
      if (!room.remote || !member.hostId) {
        return {
          member,
          hostId: memberHostId(member, room),
          threadId: SessionId(member.threadId),
          formerThreadIds: history.map(SessionId),
        };
      }
      // The owner's peer IDs are not in the viewer's namespace, even when equal.
      const direct = room.remote.memberHostIds?.[member.hostId];
      const remote = member.remote?.hostId === direct ? member.remote : undefined;
      const online = direct === "local" || remote?.online === true;
      const resolve = (id: string) => {
        const target = groupThreadTarget(room, id);
        if (!target || target === id || (remoteSessionHostIdOf(target) ?? "local") !== direct)
          return undefined;
        return SessionId(target);
      };
      const target = direct && online ? resolve(member.threadId) : undefined;
      const directHostId = target && direct ? direct : null;
      return {
        member,
        remote,
        directHostId,
        hostId: directHostId ?? `transitive:${room.remote.hostId}/${member.hostId}`,
        threadId: target ?? SessionId(member.threadId),
        formerThreadIds: target ? history.flatMap((id) => resolve(id) ?? []) : [],
      };
    });
  return { room, seats };
}

export function collectHiddenGroupThreadIdsByRoom(
  rooms: readonly GroupRoom[],
  sessionList?: SessionListState,
): ReadonlyMap<string, readonly SessionId[]> {
  return collectHiddenSidebarThreads(rooms.map(resolveSidebarRoom), sessionList);
}

/**
 * Resolve hidden member thread IDs and all their recursive delegated descendants per room.
 * Members visible in any room (`showInSidebar !== false`) and descendants rooted under a visible
 * member are kept visible and excluded from the hidden sets.
 */
export function collectHiddenSidebarThreads(
  rooms: readonly ReturnType<typeof resolveSidebarRoom>[],
  sessionList?: SessionListState,
): ReadonlyMap<string, readonly SessionId[]> {
  const visibleKeys = new Set<string>();
  const hiddenRoomsByKey = new Map<string, Set<string>>();
  const perRoom = new Map<string, Set<SessionId>>();

  for (const { room, seats } of rooms) {
    const roomHidden = new Set<SessionId>();
    perRoom.set(room.roomId, roomHidden);
    for (const { member, hostId, threadId } of seats) {
      const key = `${hostId}\0${threadId}`;
      if (member.showInSidebar !== false) {
        visibleKeys.add(key);
      } else {
        roomHidden.add(threadId);
        let owners = hiddenRoomsByKey.get(key);
        if (owners === undefined) {
          owners = new Set<string>();
          hiddenRoomsByKey.set(key, owners);
        }
        owners.add(room.roomId);
      }
    }
  }

  // Threads explicitly visible in any room stay visible and stop descendant hiding.
  for (const key of visibleKeys) {
    const owners = hiddenRoomsByKey.get(key);
    if (owners !== undefined) {
      const threadId = key.slice(key.lastIndexOf("\0") + 1) as SessionId;
      for (const roomId of owners) {
        perRoom.get(roomId)?.delete(threadId);
      }
      hiddenRoomsByKey.delete(key);
    }
  }

  if (sessionList !== undefined && hiddenRoomsByKey.size > 0) {
    for (const summary of Object.values(sessionList.byId)) {
      if (summary === undefined || summary.origin === "subagent") continue;
      const hostId = sessionHostId(summary);
      const selfKey = `${hostId}\0${summary.id}`;
      if (visibleKeys.has(selfKey)) continue;

      const visited = new Set<string>([summary.id]);
      let cursor: SessionSummary | undefined = summary;
      let matchedRooms: Set<string> | undefined;
      while (cursor !== undefined) {
        const parentId = delegatedParentIdOf(cursor, sessionList);
        if (parentId === null || visited.has(parentId)) break;
        visited.add(parentId);
        const parentKey = `${hostId}\0${parentId}`;
        if (visibleKeys.has(parentKey)) {
          matchedRooms = undefined;
          break;
        }
        const owners = hiddenRoomsByKey.get(parentKey);
        if (owners !== undefined) {
          matchedRooms = owners;
          break;
        }
        cursor = sessionList.byId[parentId as SessionId];
      }

      if (matchedRooms !== undefined) {
        for (const roomId of matchedRooms) {
          perRoom.get(roomId)?.add(summary.id);
        }
      }
    }
  }

  const result = new Map<string, readonly SessionId[]>();
  for (const [roomId, ids] of perRoom) {
    result.set(
      roomId,
      [...ids].sort((left, right) => String(left).localeCompare(String(right))),
    );
  }
  return result;
}

/**
 * Collect every thread ID that should stay hidden from sidebar lists:
 * all `showInSidebar === false` group member threads and their recursive delegated descendants.
 */
export function collectHiddenGroupThreadIds(
  rooms: readonly GroupRoom[],
  sessionList?: SessionListState,
): ReadonlySet<SessionId> {
  const perRoom = collectHiddenGroupThreadIdsByRoom(rooms, sessionList);
  const hidden = new Set<SessionId>();
  for (const ids of perRoom.values()) {
    for (const id of ids) hidden.add(id);
  }
  return hidden;
}

export interface GroupThreadOrigin {
  readonly room: GroupRoom;
  /** Present only when `threadId` is a delegated descendant rather than a direct member Thread. */
  readonly delegatedByMember?: GroupMember | undefined;
}

function findDelegatedOriginInRooms(
  rooms: readonly GroupRoom[],
  threadId: SessionId,
  sessionList: SessionListState | undefined,
): GroupThreadOrigin | undefined {
  if (sessionList === undefined) return undefined;
  const summary = sessionList.byId[threadId];
  if (summary === undefined || summary.origin === "subagent") return undefined;

  const hostId = sessionHostId(summary);
  const ownerByMemberThread = new Map<
    string,
    { readonly room: GroupRoom; readonly member: GroupMember }
  >();
  for (const room of rooms) {
    for (const member of room.members) {
      if (member.status === "removed") continue;
      if (memberHostId(member, room) !== hostId) continue;
      if (!ownerByMemberThread.has(member.threadId)) {
        ownerByMemberThread.set(member.threadId, { room, member });
      }
    }
  }
  if (ownerByMemberThread.size === 0) return undefined;

  const visited = new Set<string>([threadId]);
  let cursor: SessionSummary | undefined = summary;
  while (cursor !== undefined) {
    const parentId = delegatedParentIdOf(cursor, sessionList);
    if (parentId === null || visited.has(parentId)) break;
    visited.add(parentId);
    const matched = ownerByMemberThread.get(parentId);
    if (matched !== undefined) {
      return { room: matched.room, delegatedByMember: matched.member };
    }
    cursor = sessionList.byId[parentId as SessionId];
  }
  return undefined;
}

/**
 * Resolve the owning Group Chat and optional delegating member for `threadId`.
 * Direct member Threads omit `delegatedByMember`; recursive delegated descendants include it.
 * When `preferredRoomId` is supplied (e.g. after jumping from a group UI), resolution prefers that room.
 */
export function resolveThreadGroupOrigin(
  rooms: readonly GroupRoom[],
  threadId: SessionId,
  sessionList?: SessionListState,
  preferredRoomId?: string | null,
): GroupThreadOrigin | undefined {
  if (preferredRoomId) {
    const preferred = rooms.find((room) => room.roomId === preferredRoomId);
    if (preferred !== undefined) {
      const isDirect = preferred.members.some(
        (member) => member.status !== "removed" && member.threadId === threadId,
      );
      if (isDirect) return { room: preferred };
      return findDelegatedOriginInRooms([preferred], threadId, sessionList) ?? { room: preferred };
    }
  }

  const directRoom = rooms.find((room) =>
    room.members.some((member) => member.status !== "removed" && member.threadId === threadId),
  );
  if (directRoom !== undefined) return { room: directRoom };

  return findDelegatedOriginInRooms(rooms, threadId, sessionList);
}

/**
 * Find the Group Chat owning `threadId` either directly (as a non-removed member thread)
 * or recursively as a delegated descendant of a non-removed member thread.
 */
export function findRoomForThreadOrDescendant(
  rooms: readonly GroupRoom[],
  threadId: SessionId,
  sessionList?: SessionListState,
): GroupRoom | undefined {
  return resolveThreadGroupOrigin(rooms, threadId, sessionList)?.room;
}
