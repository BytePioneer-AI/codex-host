import { isRemoteGroupMember, type GroupMemberStatus, type GroupRoom } from "./group-chat.js";
import type { ThreadTreeNode } from "./thread-tree-watch.js";

/** Read-only summary of a surviving local Group Chat exposed to extensions. */
export interface ThreadGroupSummary {
  readonly roomId: string;
  readonly title: string;
  readonly updatedAtMs?: number;
}

/** Read-only Group Chat seat membership for a local Thread. */
export interface ThreadGroupMembership {
  readonly roomId: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly status: GroupMemberStatus;
  readonly showInSidebar?: boolean;
  readonly isLeader?: boolean;
}

/** Read-only reference to a Group Chat seat previously bound to a Thread before reset/rebind. */
export interface ThreadGroupFormerMembership {
  readonly roomId: string;
  readonly memberId: string;
  readonly displayName: string;
}

/** Read-only snapshot of surviving local Group Chats and Thread-to-group memberships. */
export interface ThreadGroupsSnapshot {
  readonly groups: Readonly<Record<string, ThreadGroupSummary>>;
  readonly memberships: Readonly<Record<string, readonly ThreadGroupMembership[]>>;
  readonly formerMemberships?: Readonly<Record<string, readonly ThreadGroupFormerMembership[]>>;
  /** Current and former local seat Threads, including those without a tree edge. */
  readonly threads?: Readonly<Record<string, Readonly<ThreadTreeNode>>>;
}

function parseGroupUpdatedAtMs(updatedAt: string): number | undefined {
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Project Group Chat rooms into a browser-safe read-only `ThreadGroupsSnapshot`.
 *
 * Remote-owned rooms and remote Peer members are excluded so remote Thread IDs
 * never collide with local Host Thread IDs.
 */
export function buildThreadGroupsSnapshot(
  rooms: readonly GroupRoom[],
  summaries?: ThreadGroupsSnapshot["threads"],
): ThreadGroupsSnapshot {
  const groups: Record<string, ThreadGroupSummary> = {};
  const memberships: Record<string, ThreadGroupMembership[]> = {};
  const formerMemberships: Record<string, ThreadGroupFormerMembership[]> = {};
  const threads: Record<string, Readonly<ThreadTreeNode>> = {};
  let hasFormerMemberships = false;

  for (const room of rooms) {
    if (room.remote !== undefined) continue;
    const updatedAtMs = parseGroupUpdatedAtMs(room.updatedAt);
    groups[room.roomId] = {
      roomId: room.roomId,
      title: room.title,
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    };
    for (const member of room.members) {
      if (isRemoteGroupMember(member)) continue;
      const current = summaries?.[member.threadId];
      if (current) threads[member.threadId] = current;
      const list = (memberships[member.threadId] ??= []);
      list.push({
        roomId: room.roomId,
        memberId: member.memberId,
        displayName: member.displayName,
        status: member.status,
        ...(typeof member.showInSidebar === "boolean"
          ? { showInSidebar: member.showInSidebar }
          : {}),
        isLeader: room.leaderMemberId === member.memberId,
      });
      for (const formerThreadId of member.formerThreadIds ?? []) {
        if (formerThreadId === member.threadId) continue;
        const former = summaries?.[formerThreadId];
        if (former) threads[formerThreadId] = former;
        const formerList = (formerMemberships[formerThreadId] ??= []);
        if (
          !formerList.some(
            (entry) => entry.roomId === room.roomId && entry.memberId === member.memberId,
          )
        ) {
          formerList.push({
            roomId: room.roomId,
            memberId: member.memberId,
            displayName: member.displayName,
          });
          hasFormerMemberships = true;
        }
      }
    }
  }

  return {
    groups,
    memberships,
    ...(hasFormerMemberships ? { formerMemberships } : {}),
    ...(summaries !== undefined ? { threads } : {}),
  };
}
