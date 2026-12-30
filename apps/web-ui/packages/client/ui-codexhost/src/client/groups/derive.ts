/**
 * Pure derivations over GroupRoom + existing SessionListState + SessionStatusSnapshot.
 * Keeps member running status and `Needs You` items zero-duplication with Session Controller.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SidebarGroupRoomItem } from "@deepseek-ai/dsh-client-ui-workspace/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_MAX_KB,
  GROUP_MEMORY_MIN_KB,
  MAX_GROUP_AGENT_HOPS,
} from "@codexhost/shared-contracts/group-chat";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts/remote-peers";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  collectHiddenGroupThreadIds,
  collectHiddenGroupThreadIdsByRoom,
  deriveRoomDelegatedThreads,
  deriveRoomFormerSeatThreadActivity,
  findRoomForThreadOrDescendant,
  groupThreadTarget,
  remoteSessionHostIdOf,
  resolveThreadGroupOrigin,
  type GroupDelegatedThreadItem,
  type GroupDelegatedThreadStatus,
  type GroupMemberSubsessionActivity,
  type GroupRoomDelegatedThreadsSummary,
  type GroupSubsessionPendingKind,
  type GroupThreadOrigin,
} from "./subsessions.ts";

export {
  collectHiddenGroupThreadIds,
  collectHiddenGroupThreadIdsByRoom,
  deriveRoomDelegatedThreads,
  findRoomForThreadOrDescendant,
  remoteSessionHostIdOf,
  resolveThreadGroupOrigin,
  type GroupDelegatedThreadItem,
  type GroupDelegatedThreadStatus,
  type GroupMemberSubsessionActivity,
  type GroupRoomDelegatedThreadsSummary,
  type GroupSubsessionPendingKind,
  type GroupThreadOrigin,
};

export type GroupMemberRuntimeStatus = "running" | "idle" | "needs-you" | "muted";
export type GroupPendingInteractionKind = "approval" | "plan-review" | "question";

export interface DerivedMemberRuntime {
  readonly status: GroupMemberRuntimeStatus;
  readonly pendingKind?: GroupPendingInteractionKind | undefined;
}

export interface GroupNeedsYouItem {
  readonly member: GroupMember;
  readonly kind: GroupPendingInteractionKind;
  readonly threadId: SessionId;
}

export interface GroupRoomActivitySummary {
  readonly activeCount: number;
  /** Combined running count across members, earlier seat threads, and delegated subsessions. */
  readonly runningCount: number;
  /** Combined needs-you count across members, earlier seat threads, and delegated subsessions. */
  readonly needsYouCount: number;
  /** Direct non-removed members currently running. */
  readonly memberRunningCount: number;
  /** Direct non-removed members currently waiting for user input. */
  readonly memberNeedsYouCount: number;
  /** Delegated descendant subsessions currently running. */
  readonly subsessionRunningCount: number;
  /** Delegated descendant subsessions currently waiting for user input. */
  readonly subsessionNeedsYouCount: number;
  /** Total delegated descendant subsessions across non-removed members. */
  readonly subsessionTotalCount: number;
  readonly runningMembers: readonly GroupMember[];
}

function visiblePendingKind(kind: string | undefined): GroupPendingInteractionKind | undefined {
  if (kind === "approval" || kind === "plan-review" || kind === "question") return kind;
  return undefined;
}

/** Only display surfaces opt into a saved order. New seats follow in roster order. */
export function visibleRoomMembers(room: GroupRoom, order?: readonly string[]): GroupMember[] {
  const members = room.members.filter((member) => member.status !== "removed");
  if (!order?.length) return members;
  const remaining = new Map(members.map((member) => [member.memberId, member]));
  const ordered: GroupMember[] = [];
  for (const id of order) {
    const member = remaining.get(id);
    if (!member) continue;
    ordered.push(member);
    remaining.delete(id);
  }
  return [...ordered, ...remaining.values()];
}

/** Derive a single member's live status directly from session list + sessionStatus snapshot. */
export function deriveMemberRuntimeStatus(
  member: GroupMember,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
): DerivedMemberRuntime {
  if (member.status === "muted") {
    return { status: "muted" };
  }
  const sessionId = member.threadId as SessionId;
  const status = sessionStatuses.get(sessionId);
  const summary = sessionList.byId[sessionId];
  const pendingKind = visiblePendingKind(status?.pendingInteraction?.kind);
  if (pendingKind !== undefined) {
    return { status: "needs-you", pendingKind };
  }
  const running = status?.running ?? summary?.running ?? false;
  if (running) {
    return { status: "running" };
  }
  return { status: "idle" };
}

/** Aggregate all room members currently waiting for user approval, plan review, or question answer. */
export function deriveRoomNeedsYou(
  room: GroupRoom,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
): GroupNeedsYouItem[] {
  const items: GroupNeedsYouItem[] = [];
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const sessionId = member.threadId as SessionId;
    const pendingKind = visiblePendingKind(
      sessionStatuses.get(sessionId)?.pendingInteraction?.kind,
    );
    if (pendingKind !== undefined) {
      items.push({ member, kind: pendingKind, threadId: sessionId });
    }
  }
  return items;
}

/** Summarize room counts and running members (including delegated subsessions) for sidebar badges and live timeline footer. */
export function deriveRoomActivity(
  room: GroupRoom,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
): GroupRoomActivitySummary {
  let activeCount = 0;
  let memberRunningCount = 0;
  let memberNeedsYouCount = 0;
  const runningMembers: GroupMember[] = [];
  for (const member of room.members) {
    if (member.status === "removed") continue;
    activeCount++;
    const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
    if (runtime.status === "needs-you") {
      memberNeedsYouCount++;
    } else if (runtime.status === "running") {
      memberRunningCount++;
      runningMembers.push(member);
    }
  }
  const delegated = deriveRoomDelegatedThreads(room, sessionList, sessionStatuses);
  const formerSeats = deriveRoomFormerSeatThreadActivity(room, sessionList, sessionStatuses);
  return {
    activeCount,
    runningCount: memberRunningCount + delegated.runningCount + formerSeats.runningCount,
    needsYouCount: memberNeedsYouCount + delegated.needsYouCount + formerSeats.needsYouCount,
    memberRunningCount,
    memberNeedsYouCount,
    subsessionRunningCount: delegated.runningCount,
    subsessionNeedsYouCount: delegated.needsYouCount,
    subsessionTotalCount: delegated.totalCount,
    runningMembers,
  };
}

/** Parse ISO room timestamp into epoch ms with safe fallback. */
export function roomTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Whether a group member's native Thread stays visible in the sidebar (legacy records without `showInSidebar` remain visible). */
export function isGroupMemberVisibleInSidebar(member: Pick<GroupMember, "showInSidebar">): boolean {
  return member.showInSidebar !== false;
}

/** Whether per-member sidebar visibility toggling is supported for this room on the current host. */
export function canToggleMemberSidebarVisibility(
  room: Pick<GroupRoom, "remote">,
  supportsMemberSidebarVisibility: boolean,
): boolean {
  return (
    supportsMemberSidebarVisibility &&
    (room.remote === undefined || room.remote.memberSidebarVisibility === true)
  );
}

/** Whether shared room memory read/update RPCs are supported for this room. */
export function canAccessGroupSharedMemory(room: Pick<GroupRoom, "remote">): boolean {
  return room.remote === undefined || room.remote.sharedMemory === true;
}

/** Whether configuring optional leader mode (`leaderMemberId`) is supported for this room. */
export function canConfigureGroupLeaderMode(room: Pick<GroupRoom, "remote">): boolean {
  return room.remote === undefined || room.remote.leaderMode === true;
}

/** Whether configuring opt-in lightweight mode (`lightweightMode`) is supported for this room. */
export function canConfigureGroupLightweightMode(room: Pick<GroupRoom, "remote">): boolean {
  return room.remote === undefined || room.remote.lightweightMode === true;
}

/** Whether per-room shared memory max size configuration is supported for this room. */
export function canConfigureGroupSharedMemoryMaxBytes(room: Pick<GroupRoom, "remote">): boolean {
  return room.remote === undefined || room.remote.sharedMemoryMaxBytes === true;
}

/** Whether per-room avatar customization (`mosaic`, `stack`, or built-in preset) is supported for this room. */
export function canConfigureGroupRoomAvatar(room: Pick<GroupRoom, "remote">): boolean {
  return room.remote === undefined || room.remote.roomAvatar === true;
}

/** Lightweight remote peer summary accepted by cross-host member derivations. */
export interface RemotePeerSummaryLike {
  readonly hostId: string;
  readonly peerId?: string | undefined;
  readonly displayName: string;
  readonly state: string;
  readonly online: boolean;
  readonly color?: string | undefined;
  readonly lastError?: string | undefined;
}

/** Resolved host identity and connectivity for one Group Chat member. */
export interface ResolvedMemberHost {
  readonly isRemote: boolean;
  readonly hostId?: string | undefined;
  readonly peerId?: string | undefined;
  readonly displayName: string;
  readonly color?: string | undefined;
  readonly state?: string | undefined;
  readonly online: boolean;
  readonly filePreview?: boolean | undefined;
  readonly lastError?: string | undefined;
}

/** Extract the raw `peerId` from a `remote-peer:<peerId>` host ID. */
export function remotePeerIdFromHostId(hostId: string | undefined): string | undefined {
  if (hostId === undefined || !hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return undefined;
  const peerId = hostId.slice(REMOTE_PEER_HOST_ID_PREFIX.length).trim();
  return peerId.length > 0 ? peerId : undefined;
}

/** Return the remote `hostId` of a member belonging to a remote Peer in a local mixed room. */
export function memberRemoteHostIdOf(
  member: Pick<GroupMember, "hostId" | "remote" | "threadId">,
  room?: Pick<GroupRoom, "remote"> | undefined,
): string | undefined {
  if (room?.remote !== undefined) return room.remote.hostId;
  return member.hostId ?? member.remote?.hostId ?? remoteSessionHostIdOf(member.threadId);
}

/** True when a local Group Chat contains at least one non-removed member hosted on a remote Peer. */
export function isMixedHostRoom(room: Pick<GroupRoom, "remote" | "members">): boolean {
  if (room.remote !== undefined) return false;
  return room.members.some(
    (member) =>
      member.status !== "removed" &&
      (member.hostId !== undefined ||
        member.remote !== undefined ||
        remoteSessionHostIdOf(member.threadId) !== undefined),
  );
}

/** Copy only when the source room and its active members are on this host. */
export function canCopyGroupConfiguration(room: Pick<GroupRoom, "remote" | "members">): boolean {
  return room.remote === undefined && !isMixedHostRoom(room);
}

/** Resolve a member's owning host metadata and live connectivity across room, peer list, and workspaces. */
export function resolveMemberHost(
  member: Pick<GroupMember, "hostId" | "remote" | "threadId">,
  room?: Pick<GroupRoom, "remote"> | undefined,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
  peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined,
): ResolvedMemberHost {
  const hostId = memberRemoteHostIdOf(member, room);
  if (hostId === undefined) {
    return {
      isRemote: false,
      displayName: "",
      online: true,
    };
  }
  const peerInfo = peersByHostId?.get(hostId);
  const memberRemote = member.remote?.hostId === hostId ? member.remote : undefined;
  const roomRemote = room?.remote?.hostId === hostId ? room.remote : undefined;
  const peerWorkspaces =
    workspaces === undefined
      ? []
      : workspaces.items.filter((item) => item.remote?.hostId === hostId);
  const wsRemote = peerWorkspaces[0]?.remote;

  const state =
    peerInfo?.state ??
    memberRemote?.state ??
    roomRemote?.state ??
    wsRemote?.state ??
    (memberRemote?.online === false ? "offline" : "connected");

  const workspaceSaysOffline =
    peerWorkspaces.length > 0 && peerWorkspaces.every((item) => item.remote?.state !== "connected");

  let online: boolean;
  if (peerInfo !== undefined) {
    online = peerInfo.online && !workspaceSaysOffline;
  } else if (memberRemote?.online !== undefined) {
    online = memberRemote.online && !workspaceSaysOffline;
  } else if (state !== undefined) {
    online = state === "connected" && !workspaceSaysOffline;
  } else {
    online = !workspaceSaysOffline;
  }

  const peerId = peerInfo?.peerId ?? remotePeerIdFromHostId(hostId);
  const displayName =
    peerInfo?.displayName ||
    memberRemote?.displayName ||
    roomRemote?.displayName ||
    wsRemote?.displayName ||
    peerId ||
    hostId;
  const color = peerInfo?.color ?? memberRemote?.color ?? roomRemote?.color ?? wsRemote?.color;
  const lastError = peerInfo?.lastError ?? memberRemote?.lastError;
  const filePreview = memberRemote?.filePreview ?? roomRemote?.filePreview;

  return {
    isRemote: true,
    hostId,
    ...(peerId !== undefined ? { peerId } : {}),
    displayName,
    ...(color !== undefined ? { color } : {}),
    state,
    online,
    ...(filePreview !== undefined ? { filePreview } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
  };
}

/** True when this specific member's owning remote Peer is offline/unavailable. */
export function isMemberHostOffline(
  member: Pick<GroupMember, "hostId" | "remote" | "threadId">,
  room?: Pick<GroupRoom, "remote"> | undefined,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
  peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined,
): boolean {
  if (room?.remote !== undefined) {
    const peerInfo = peersByHostId?.get(room.remote.hostId);
    if (peerInfo !== undefined && !peerInfo.online) return true;
    return isRemoteGroupPeerOffline(room, workspaces);
  }
  const resolved = resolveMemberHost(member, room, workspaces, peersByHostId);
  return resolved.isRemote && !resolved.online;
}

/** True when a member's resolved preview target cannot be loaded because its target Host is offline. */
export function isGroupThreadTargetOffline(
  member: Pick<GroupMember, "hostId" | "remote" | "threadId">,
  room: Pick<GroupRoom, "remote">,
  target: string | undefined,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
  peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined,
): boolean {
  if (target === undefined || target === member.threadId) {
    return isMemberHostOffline(member, room, workspaces, peersByHostId);
  }
  // A remapped Session belongs to the viewer's namespace, not the room owner's.
  const direct = { threadId: target as GroupMember["threadId"] };
  return isMemberHostOffline(direct, undefined, workspaces, peersByHostId);
}

/** True when jumping to a member would open a remote Codex Thread that is not yet indexed locally. */
export function isUnindexedRemoteGroupThread(
  member: Pick<GroupMember, "harnessId" | "lastDeliveredSeq" | "threadId" | "hostId" | "remote">,
  room: GroupRoom | undefined,
  sessionList: Pick<SessionListState, "byId">,
  sessionStatuses: SessionStatusSnapshot,
): boolean {
  if (member.harnessId !== "codex" || member.lastDeliveredSeq > 0) {
    return false;
  }
  const target = groupThreadTarget(room, member.threadId);
  if (!target) return false;
  const hostId =
    target === member.threadId ? memberRemoteHostIdOf(member, room) : remoteSessionHostIdOf(target);
  if (hostId === undefined) return false;
  const sid = target as SessionId;
  return sessionList.byId[sid] === undefined && sessionStatuses.get(sid) === undefined;
}

/** Unique remote hosts represented by active/muted members of a local mixed Group Chat. */
export function roomRemoteHostSummaries(
  room: Pick<GroupRoom, "remote" | "members">,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
  peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined,
): readonly ResolvedMemberHost[] {
  if (room.remote !== undefined) return [];
  const seen = new Map<string, ResolvedMemberHost>();
  for (const member of room.members) {
    if (member.status === "removed") continue;
    const host = resolveMemberHost(member, room, workspaces, peersByHostId);
    if (host.isRemote && host.hostId !== undefined && !seen.has(host.hostId)) {
      seen.set(host.hostId, host);
    }
  }
  return Array.from(seen.values());
}

/** True when a remote Group Chat's owning Peer is known to be offline or disconnected. */
export function isRemoteGroupPeerOffline(
  room: Pick<GroupRoom, "remote">,
  workspaces?: Pick<WorkspaceSnapshot, "items"> | undefined,
): boolean {
  const remote = room.remote;
  if (remote === undefined) return false;
  if (remote.state !== undefined && remote.state !== "connected") return true;
  if (workspaces !== undefined) {
    const peerWorkspaces = workspaces.items.filter((item) => item.remote?.hostId === remote.hostId);
    if (
      peerWorkspaces.length > 0 &&
      peerWorkspaces.every((item) => item.remote?.state !== "connected")
    ) {
      return true;
    }
  }
  return false;
}

interface FormerGroupSeat {
  readonly roomId: string;
  readonly memberId: string;
}

export type SessionGroupPrefixInfo =
  | { readonly roomId: string; readonly title: string }
  | { readonly formerSeats: readonly FormerGroupSeat[] };

export function deriveSessionGroupPrefixes(
  rooms: readonly GroupRoom[],
  showInSidebar: boolean,
): Map<string, SessionGroupPrefixInfo> {
  const current = new Map<string, GroupRoom>();
  const former = new Map<string, FormerGroupSeat[]>();
  for (const room of rooms) {
    for (const member of room.members) {
      if (member.status !== "removed" && !current.has(member.threadId)) {
        current.set(member.threadId, room);
      }
      const history = member.formerThreadIds ?? [];
      const ids = member.status === "removed" ? [...history, member.threadId] : history;
      for (const threadId of ids) {
        const seat = { roomId: room.roomId, memberId: member.memberId };
        const seats = former.get(threadId);
        if (seats === undefined) former.set(threadId, [seat]);
        else if (!seats.some((s) => s.roomId === seat.roomId && s.memberId === seat.memberId)) {
          seats.push(seat);
        }
      }
    }
  }
  const prefixes = new Map<string, SessionGroupPrefixInfo>();
  if (showInSidebar) {
    for (const [threadId, room] of current) {
      prefixes.set(threadId, { roomId: room.roomId, title: room.title });
    }
  }
  for (const [threadId, formerSeats] of former) {
    if (!current.has(threadId)) prefixes.set(threadId, { formerSeats });
  }
  return prefixes;
}

/** Read-cursor inputs deciding whether a room shows unread group messages. */
export interface GroupSidebarReadCursor {
  readonly lastReadSeqByRoom: Readonly<Record<string, number>>;
  /** Room selected in the active Group Chat panel, or `null` when none is selected. */
  readonly selectedRoomId: string | null;
}

/** Project GroupRoom list into lightweight sidebar ordering metadata. */
export function deriveSidebarGroupRooms(
  rooms: readonly GroupRoom[],
  sessionList?: SessionListState,
  readCursor?: GroupSidebarReadCursor,
): SidebarGroupRoomItem[] {
  const hiddenByRoom =
    sessionList !== undefined ? collectHiddenGroupThreadIdsByRoom(rooms, sessionList) : undefined;
  return rooms.map((room) => {
    const activeMembers = room.members.filter((member) => member.status !== "removed");
    const lastReadSeq = readCursor?.lastReadSeqByRoom[room.roomId];
    // Same rule as the sidebar row: unselected rooms with a recorded cursor behind the latest message.
    const hasUnreadMessages =
      readCursor !== undefined &&
      readCursor.selectedRoomId !== room.roomId &&
      lastReadSeq !== undefined &&
      room.lastSeq > lastReadSeq;
    const directHidden = activeMembers
      .filter((member) => !isGroupMemberVisibleInSidebar(member))
      .map((member) => member.threadId as SessionId);
    const hiddenMemberThreadIds =
      hiddenByRoom !== undefined ? (hiddenByRoom.get(room.roomId) ?? directHidden) : directHidden;
    return {
      roomId: room.roomId,
      title: room.title,
      pinned: room.pinned,
      updatedAt: roomTimestampMs(room.updatedAt),
      memberThreadIds: activeMembers.map((member) => member.threadId as SessionId),
      hiddenMemberThreadIds,
      members: activeMembers.map((member) => {
        const formerThreadIds = [...new Set(member.formerThreadIds ?? [])]
          .filter((threadId) => threadId !== member.threadId)
          .map((threadId) => threadId as SessionId);
        const remoteHostId = memberRemoteHostIdOf(member, room);
        if (remoteHostId === undefined) {
          return {
            memberId: member.memberId,
            threadId: member.threadId as SessionId,
            ...(formerThreadIds.length > 0 ? { formerThreadIds } : {}),
            displayName: member.displayName,
            openable: true,
          };
        }
        if (room.remote && member.hostId) {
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
          const history = target ? formerThreadIds.flatMap((id) => resolve(id) ?? []) : [];
          return {
            memberId: member.memberId,
            displayName: member.displayName,
            threadId: target ?? SessionId(member.threadId),
            directHostId: target ? direct : null,
            ...(history.length > 0 ? { formerThreadIds: history } : {}),
            openable: target !== undefined,
            ...(target && direct === "local"
              ? {}
              : {
                  remote: remote ?? {
                    hostId: member.hostId,
                    displayName: remotePeerIdFromHostId(member.hostId) ?? member.hostId,
                    online: false,
                  },
                }),
          };
        }
        const resolvedHost = resolveMemberHost(member, room);
        return {
          memberId: member.memberId,
          threadId: member.threadId as SessionId,
          ...(formerThreadIds.length > 0 ? { formerThreadIds } : {}),
          displayName: member.displayName,
          openable: resolvedHost.online,
          remote: {
            hostId: remoteHostId,
            displayName: resolvedHost.displayName,
            ...(resolvedHost.state !== undefined ? { state: resolvedHost.state } : {}),
            ...(resolvedHost.color !== undefined ? { color: resolvedHost.color } : {}),
            online: resolvedHost.online,
          },
        };
      }),
      ...(room.remote !== undefined ? { remote: room.remote } : {}),
      ...(readCursor === undefined ? {} : { hasUnreadMessages }),
    };
  });
}

const HANDLE_REGEX = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export function isValidGroupHandle(value: string): boolean {
  return HANDLE_REGEX.test(value);
}

/**
 * Derive a valid, unique lowercase `@handle` from an arbitrary label or Role slug.
 * Falls back to `member` when non-ASCII labels strip down to empty.
 */
export function suggestGroupHandle(seed: string, taken: ReadonlySet<string>): string {
  const cleaned = seed
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[^a-z0-9]+/u, "")
    .replace(/-+/gu, "-")
    .replace(/[-_]+$/u, "")
    .slice(0, 40);
  const base = cleaned.length > 0 ? cleaned : "member";
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${base.slice(0, 44)}-${String(suffix)}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 38)}-${String(Date.now()).slice(-6)}`;
}

/** Compact relative time for epoch ms timestamps. */
export function formatGroupRelativeTimeMs(
  ms: number,
  now: number,
  t: TranslateNS<"codexhostGroups">,
): string {
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return t("time.now");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t("time.m", { n: String(mins) });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("time.h", { n: String(hours) });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("time.d", { n: String(days) });
  return t("time.w", { n: String(Math.floor(days / 7)) });
}

/** Compact relative time for sidebar rows and message timestamps. */
export function formatGroupRelativeTime(
  iso: string,
  now: number,
  t: TranslateNS<"codexhostGroups">,
): string {
  return formatGroupRelativeTimeMs(roomTimestampMs(iso), now, t);
}

/**
 * Parse a relay hop limit input strictly as a non-negative integer in `0..MAX_GROUP_AGENT_HOPS`.
 * Rejects negatives, decimals, blanks, and out-of-range strings so invalid edits never coerce to `0`.
 */
export function parseGroupMaxAgentHopsInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_GROUP_AGENT_HOPS) return null;
  return parsed;
}

/** Convert a room's shared memory byte limit into the integer KB value shown in Group Settings. */
export function groupMemoryMaxBytesToKb(bytes: number): number {
  return Math.max(
    GROUP_MEMORY_MIN_KB,
    Math.min(GROUP_MEMORY_MAX_KB, Math.round(bytes / GROUP_MEMORY_BYTES_PER_KB)),
  );
}

/**
 * Parse a shared memory size limit input strictly as an integer KB in `GROUP_MEMORY_MIN_KB..GROUP_MEMORY_MAX_KB`.
 * Rejects zero, negatives, decimals, blanks, and out-of-range strings.
 */
export function parseGroupMemoryMaxKbInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < GROUP_MEMORY_MIN_KB ||
    parsed > GROUP_MEMORY_MAX_KB
  ) {
    return null;
  }
  return parsed;
}

export interface MemoryMaxBytesQueueObserver {
  readonly onPendingChange: (pendingBytes: number | null) => void;
  readonly onRollback: (error: unknown) => void;
}

export interface RoomMemoryMaxBytesCoordinator {
  /** Return the current in-flight or queued target bytes for `roomId`, if any. */
  getPendingBytes(roomId: string): number | null;
  /** Bind the active UI observer for `roomId` and return any in-flight/queued target bytes. */
  attach(roomId: string, observer: MemoryMaxBytesQueueObserver): number | null;
  /** Detach the UI observer without cancelling already-accepted queued writes for `roomId`. */
  detach(roomId: string, observer: MemoryMaxBytesQueueObserver): void;
  /** Submit a byte limit against the latest pending or saved room limit; serializes rapid edits. */
  submit(
    roomId: string,
    nextBytes: number,
    savedBytes: number,
    apply: (bytes: number) => Promise<void>,
    onDetachedError?: (error: unknown) => void,
  ): boolean;
  /** Advance the edit generation so an in-flight failure never overwrites newer unsubmitted input. */
  markEdited(roomId: string): void;
  /**
   * Re-associate failure rollback ownership with the current pending target (if any)
   * after the UI discards an unsubmitted draft and restores the pending value.
   */
  reassociatePending(roomId: string): number | null;
}

interface PendingMemoryMaxBytesItem {
  readonly targetBytes: number;
  seq: number;
  readonly apply: (bytes: number) => Promise<void>;
  readonly onDetachedError: ((error: unknown) => void) | undefined;
}

interface RoomMemoryMaxBytesEntry {
  observer: MemoryMaxBytesQueueObserver | null;
  editSeq: number;
  pending: PendingMemoryMaxBytesItem | null;
  queued: PendingMemoryMaxBytesItem | null;
  inFlight: boolean;
}

/**
 * Per-room coordinator for serializing shared memory limit updates:
 * - Compares byte limits against `pending ?? savedBytes` so explicit KB submits override non-KiB limits
 *   and rapid A -> B -> A submits while B is in-flight are serialized rather than skipped.
 * - Re-associates failure ownership when the user explicitly re-submits the same in-flight/queued target.
 * - Detaching on room switch or unmount unbinds UI callbacks without dropping accepted queued writes.
 */
export function createRoomMemoryMaxBytesCoordinator(): RoomMemoryMaxBytesCoordinator {
  const rooms = new Map<string, RoomMemoryMaxBytesEntry>();

  const getOrCreate = (roomId: string): RoomMemoryMaxBytesEntry => {
    let entry = rooms.get(roomId);
    if (entry === undefined) {
      entry = { observer: null, editSeq: 0, pending: null, queued: null, inFlight: false };
      rooms.set(roomId, entry);
    }
    return entry;
  };

  const cleanupIfIdle = (roomId: string, entry: RoomMemoryMaxBytesEntry): void => {
    if (
      !entry.inFlight &&
      entry.observer === null &&
      entry.pending === null &&
      entry.queued === null &&
      rooms.get(roomId) === entry
    ) {
      rooms.delete(roomId);
    }
  };

  const drain = async (
    roomId: string,
    entry: RoomMemoryMaxBytesEntry,
    initial: PendingMemoryMaxBytesItem,
  ): Promise<void> => {
    entry.inFlight = true;
    let active: PendingMemoryMaxBytesItem | null = initial;
    try {
      while (active !== null) {
        const item = active;
        active = null;
        try {
          await item.apply(item.targetBytes);
        } catch (error: unknown) {
          if (entry.queued === null) {
            entry.pending = null;
            entry.observer?.onPendingChange(null);
            if (entry.observer !== null) {
              if (entry.editSeq === item.seq) {
                entry.observer.onRollback(error);
              }
            } else {
              item.onDetachedError?.(error);
            }
          }
        }
        if (entry.queued !== null) {
          active = entry.queued;
          entry.queued = null;
        } else if (entry.pending === item) {
          entry.pending = null;
          entry.observer?.onPendingChange(null);
        }
      }
    } finally {
      entry.inFlight = false;
      cleanupIfIdle(roomId, entry);
    }
  };

  return {
    getPendingBytes(roomId) {
      return rooms.get(roomId)?.pending?.targetBytes ?? null;
    },
    attach(roomId, observer) {
      const entry = getOrCreate(roomId);
      entry.observer = observer;
      if (entry.pending !== null) {
        // Re-attaching restores the pending target into the input, so re-own failure rollback.
        entry.pending.seq = ++entry.editSeq;
      }
      return entry.pending?.targetBytes ?? null;
    },
    detach(roomId, observer) {
      const entry = rooms.get(roomId);
      if (entry === undefined) return;
      if (entry.observer === observer) {
        entry.observer = null;
      }
      cleanupIfIdle(roomId, entry);
    },
    submit(roomId, nextBytes, savedBytes, apply, onDetachedError) {
      const existing = rooms.get(roomId);
      if (existing?.pending !== null && existing?.pending !== undefined) {
        if (nextBytes === existing.pending.targetBytes) {
          // Explicit re-submission of the same in-flight/queued target re-owns rollback on failure.
          existing.pending.seq = ++existing.editSeq;
          return false;
        }
      } else if (nextBytes === savedBytes) {
        return false;
      }
      const entry = existing ?? getOrCreate(roomId);
      const next: PendingMemoryMaxBytesItem = {
        targetBytes: nextBytes,
        seq: ++entry.editSeq,
        apply,
        onDetachedError,
      };
      entry.pending = next;
      entry.observer?.onPendingChange(nextBytes);
      if (entry.inFlight) {
        entry.queued = next;
        return true;
      }
      void drain(roomId, entry, next);
      return true;
    },
    markEdited(roomId) {
      const entry = rooms.get(roomId);
      if (entry !== undefined) {
        entry.editSeq += 1;
      }
    },
    reassociatePending(roomId) {
      const entry = rooms.get(roomId);
      if (entry?.pending === null || entry?.pending === undefined) return null;
      entry.pending.seq = ++entry.editSeq;
      return entry.pending.targetBytes;
    },
  };
}

const memoryMaxBytesCoordinators = new WeakMap<object, RoomMemoryMaxBytesCoordinator>();

/** Resolve the store-scoped per-room memory limit coordinator so queued writes survive navigation. */
export function getRoomMemoryMaxBytesCoordinator(owner: object): RoomMemoryMaxBytesCoordinator {
  let coordinator = memoryMaxBytesCoordinators.get(owner);
  if (coordinator === undefined) {
    coordinator = createRoomMemoryMaxBytesCoordinator();
    memoryMaxBytesCoordinators.set(owner, coordinator);
  }
  return coordinator;
}

/** Clock time `HH:mm` for message bubbles. */
export function formatMessageClock(iso: string): string {
  const ms = roomTimestampMs(iso);
  if (ms === 0) return "";
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export interface GroupEditorCwdInspection {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly isGitRepo: boolean;
  readonly hasCommits: boolean;
  readonly hasHeadCommit: boolean;
  readonly autoInitGitSupported: boolean;
}

export type GroupEditorWorktreeNoticeKind =
  "projectless" | "checking" | "check-failed" | "no-git" | "no-commits" | "head-unresolved" | null;

export interface GroupEditorWorktreeState {
  readonly canUseWorktree: boolean;
  readonly noticeKind: GroupEditorWorktreeNoticeKind;
}

/**
 * Derive Isolated Worktree availability and user-facing notice state for GroupEditorModal.
 * Keeps worktree available whenever the host supports Git auto-init or the cwd is already a Git repo,
 * surfaces a fallback notice while inspection is pending/failed, and distinguishes empty unborn repos
 * from existing-history repos whose HEAD cannot be resolved (e.g. an unborn orphan branch).
 */
export function resolveGroupEditorWorktreeState(input: {
  readonly effectiveCwd: string;
  readonly hasWorktreeMember: boolean;
  readonly inspection: GroupEditorCwdInspection;
}): GroupEditorWorktreeState {
  const { effectiveCwd, hasWorktreeMember, inspection } = input;
  const canUseWorktree = inspection.autoInitGitSupported || inspection.isGitRepo;
  if (!hasWorktreeMember || !canUseWorktree) {
    return { canUseWorktree, noticeKind: null };
  }
  if (effectiveCwd === "") {
    return {
      canUseWorktree,
      noticeKind: inspection.autoInitGitSupported ? "projectless" : null,
    };
  }
  if (inspection.status === "loading") {
    return {
      canUseWorktree,
      noticeKind: inspection.autoInitGitSupported ? "checking" : null,
    };
  }
  if (inspection.status !== "ready") {
    return {
      canUseWorktree,
      noticeKind: inspection.autoInitGitSupported ? "check-failed" : null,
    };
  }
  if (!inspection.isGitRepo) {
    return {
      canUseWorktree,
      noticeKind: inspection.autoInitGitSupported ? "no-git" : null,
    };
  }
  if (inspection.hasHeadCommit) {
    return { canUseWorktree, noticeKind: null };
  }
  if (!inspection.hasCommits && inspection.autoInitGitSupported) {
    return { canUseWorktree, noticeKind: "no-commits" };
  }
  return { canUseWorktree, noticeKind: "head-unresolved" };
}

function normalizeWorkspacePathKey(path: string): string {
  const replaced = path.trim().replaceAll("\\", "/");
  if (replaced === "") return "";
  const stripped = replaced.replace(/\/+$/u, "");
  const normalized = stripped === "" ? "/" : stripped;
  return /^[A-Za-z]:/u.test(normalized) ? normalized.toLowerCase() : normalized;
}

/**
 * Resolve a Group Chat room's workspace display label from registered workspaces
 * (preserving custom display aliases on the matching host), falling back to the
 * directory basename when no registered workspace matches `defaultCwd`.
 */
export function resolveGroupWorkspaceLabel(
  defaultCwd: string,
  workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined,
  remoteHostId?: string | undefined,
): string {
  const normalizedCwd = normalizeWorkspacePathKey(defaultCwd);
  if (normalizedCwd !== "" && workspacesSnapshot !== undefined) {
    const targetHostId = remoteHostId ?? "";
    for (const workspace of workspacesSnapshot.items) {
      if ((workspace.remote?.hostId ?? "") !== targetHostId) continue;
      if (workspace.path && normalizeWorkspacePathKey(workspace.path) === normalizedCwd) {
        const title = workspace.title.trim();
        if (title !== "") return title;
      }
    }
  }
  return workspaceTitleOf(defaultCwd) || defaultCwd;
}

export function resolveRoomWorkspaceLabel(
  room: Pick<GroupRoom, "defaultCwd" | "remote">,
  workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined,
): string {
  return resolveGroupWorkspaceLabel(room.defaultCwd, workspacesSnapshot, room.remote?.hostId);
}
