import {
  groupsCompactMemberResultSchema,
  groupsInspectUsageResultSchema,
  type GroupMember,
  type GroupMemberUsageSnapshot,
  type GroupRoom,
  type GroupsCompactMemberParams,
  type GroupsCompactMemberResult,
  type GroupsInspectUsageResult,
  type HostThreadId,
  type RemotePeerHostId,
  type ThreadUsageSnapshot,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

export interface InspectedGroupMemberUsage {
  readonly usage: ThreadUsageSnapshot | null;
  readonly compactSupported?: boolean | undefined;
  readonly running?: boolean | undefined;
  readonly error?: string | undefined;
}

export interface CompactGroupMemberOutcome {
  readonly accepted: boolean;
  readonly turnId?: string | undefined;
}

export interface GroupMemberUsageAccess {
  inspectUsage(member: GroupMember): Promise<InspectedGroupMemberUsage>;
  isBusy(threadId: HostThreadId, hostId?: RemotePeerHostId): boolean;
  compact(member: GroupMember): Promise<CompactGroupMemberOutcome>;
}

function errorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

export async function inspectGroupMembersUsage(
  room: GroupRoom,
  access: Pick<GroupMemberUsageAccess, "inspectUsage" | "isBusy">,
  memberId?: string,
): Promise<GroupsInspectUsageResult> {
  const activeMembers = room.members.filter((member) => member.status !== "removed");
  const targets =
    memberId !== undefined
      ? activeMembers.filter((member) => member.memberId === memberId)
      : activeMembers;
  if (memberId !== undefined && targets.length === 0) {
    throw new DelegationControlError("THREAD_NOT_FOUND", "Group member not found");
  }

  const members = await Promise.all(
    targets.map(async (member): Promise<GroupMemberUsageSnapshot> => {
      try {
        const inspected = await access.inspectUsage(member);
        const running = inspected.running === true || access.isBusy(member.threadId, member.hostId);
        return {
          memberId: member.memberId,
          threadId: member.threadId,
          ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
          harnessId: member.harnessId,
          usage: inspected.usage,
          ...(inspected.compactSupported !== undefined
            ? { compactSupported: inspected.compactSupported }
            : {}),
          running,
          ...(inspected.error !== undefined ? { error: inspected.error } : {}),
        };
      } catch (error) {
        return {
          memberId: member.memberId,
          threadId: member.threadId,
          ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
          harnessId: member.harnessId,
          usage: null,
          running: access.isBusy(member.threadId, member.hostId),
          error: errorMessage(error, "Unable to inspect member usage"),
        };
      }
    }),
  );

  return groupsInspectUsageResultSchema.parse({
    roomId: room.roomId,
    members,
  });
}

export async function compactGroupMember(
  room: GroupRoom,
  params: GroupsCompactMemberParams,
  access: Pick<GroupMemberUsageAccess, "isBusy" | "compact">,
): Promise<GroupsCompactMemberResult> {
  const member = room.members.find(
    (entry) => entry.memberId === params.memberId && entry.status !== "removed",
  );
  if (!member) {
    throw new DelegationControlError("THREAD_NOT_FOUND", "Group member not found");
  }
  if (access.isBusy(member.threadId, member.hostId)) {
    throw new DelegationControlError(
      "THREAD_BUSY",
      `Cannot compact "${member.displayName}" while it is running`,
    );
  }
  const outcome = await access.compact(member);
  return groupsCompactMemberResultSchema.parse({
    roomId: room.roomId,
    memberId: member.memberId,
    threadId: member.threadId,
    ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
    accepted: outcome.accepted,
    ...(outcome.turnId !== undefined ? { turnId: outcome.turnId } : {}),
  });
}
