/**
 * Pure derivations over GroupRoom + existing SessionListState + SessionStatusSnapshot.
 * Keeps member running status and `Needs You` items zero-duplication with Session Controller.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SidebarGroupRoomItem } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  MAX_GROUP_AGENT_HOPS,
  type GroupMember,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";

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
  readonly runningCount: number;
  readonly needsYouCount: number;
  readonly runningMembers: readonly GroupMember[];
}

function visiblePendingKind(kind: string | undefined): GroupPendingInteractionKind | undefined {
  if (kind === "approval" || kind === "plan-review" || kind === "question") return kind;
  return undefined;
}

/** Non-removed members of a room in roster order. */
export function visibleRoomMembers(room: GroupRoom): GroupMember[] {
  return room.members.filter((member) => member.status !== "removed");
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

/** Summarize room counts and running members for sidebar badges and live timeline footer. */
export function deriveRoomActivity(
  room: GroupRoom,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
): GroupRoomActivitySummary {
  let activeCount = 0;
  let runningCount = 0;
  let needsYouCount = 0;
  const runningMembers: GroupMember[] = [];
  for (const member of room.members) {
    if (member.status === "removed") continue;
    activeCount++;
    const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
    if (runtime.status === "needs-you") {
      needsYouCount++;
    } else if (runtime.status === "running") {
      runningCount++;
      runningMembers.push(member);
    }
  }
  return { activeCount, runningCount, needsYouCount, runningMembers };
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

/** Project GroupRoom list into lightweight sidebar ordering metadata. */
export function deriveSidebarGroupRooms(rooms: readonly GroupRoom[]): SidebarGroupRoomItem[] {
  return rooms.map((room) => {
    const activeMembers = room.members.filter((member) => member.status !== "removed");
    return {
      roomId: room.roomId,
      title: room.title,
      pinned: room.pinned,
      updatedAt: roomTimestampMs(room.updatedAt),
      memberThreadIds: activeMembers.map((member) => member.threadId as SessionId),
      hiddenMemberThreadIds: activeMembers
        .filter((member) => !isGroupMemberVisibleInSidebar(member))
        .map((member) => member.threadId as SessionId),
      ...(room.remote !== undefined ? { remote: room.remote } : {}),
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

/** Compact relative time for sidebar rows and message timestamps. */
export function formatGroupRelativeTime(
  iso: string,
  now: number,
  t: TranslateNS<"codexhostGroups">,
): string {
  const ms = roomTimestampMs(iso);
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
