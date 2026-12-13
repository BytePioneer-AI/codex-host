import { randomUUID } from "node:crypto";
import path from "node:path";
import type { HandoffReturnSeat } from "@codexhost/mapping-store";
import {
  groupMemberThreadKey,
  groupRoomSchema,
  hostThreadIdSchema,
  type AgentRole,
  type GroupCreateMemberInput,
  type GroupMember,
  type GroupProjectlessWorkspace,
  type GroupRoom,
  type HarnessId,
  type HarnessPermissionModeId,
  type HostThreadId,
  type RemotePeerHostId,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { startWithDelegationWorktree } from "./delegation-worktree.js";
import { groupRosterFits } from "./group-context-packer.js";
import type { RemoteNewGroupThread } from "./group-remote-members.js";
import { roleSnapshot } from "./role-threads.js";

type MemberThread = Pick<GroupMember, "threadId" | "harnessId" | "roleSnapshot"> & {
  cwd?: string | undefined;
};
export type NewGroupThread = Pick<GroupMember, "harnessId"> & {
  cwd: string;
  title: string;
  role?: AgentRole | undefined;
  model?: AgentRole["model"];
  thinkingOptionId?: AgentRole["thinkingOptionId"];
  permissionModeId?: HarnessPermissionModeId;
  projectlessWorkspace?: GroupProjectlessWorkspace | undefined;
};
export interface GroupMemberThreads {
  environment?: NodeJS.ProcessEnv | undefined;
  getRole(slug: string): Promise<AgentRole | null>;
  getThread(threadId: HostThreadId): Promise<MemberThread | null>;
  createThread(input: NewGroupThread): Promise<{ threadId: HostThreadId }>;
  getRemoteRole?(hostId: RemotePeerHostId, slug: string): Promise<AgentRole | null>;
  getRemoteThread?(hostId: RemotePeerHostId, threadId: HostThreadId): Promise<MemberThread | null>;
  createRemoteThread?(input: RemoteNewGroupThread): Promise<{
    threadId: HostThreadId;
    harnessId?: HarnessId | undefined;
    cwd?: string | undefined;
    projectless?: boolean | undefined;
    roleSnapshot?: ThreadRoleSnapshot | undefined;
  }>;
}

type MemberPlan = {
  member: GroupMember;
  start?: () => Promise<{
    threadId: HostThreadId;
    harnessId?: HarnessId | undefined;
    cwd?: string | undefined;
    projectless?: boolean | undefined;
    roleSnapshot?: ThreadRoleSnapshot | undefined;
  }>;
};
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

function uniqueDisplayName(base: string, taken: ReadonlySet<string>): string {
  const trimmed = base.trim() || "Member";
  if (!taken.has(trimmed.toLowerCase())) return trimmed;
  for (let i = 2; ; i++) {
    const candidate = `${trimmed} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function newHandle(base: string, taken: ReadonlySet<string>): string {
  const root = (
    base
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, "-")
      .replace(/^[^a-z0-9]+/u, "") || "member"
  ).slice(0, 48);
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const candidate = root.slice(0, 48 - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

const RESERVED_MENTION_NAMES = new Set(["all", "所有人"]);

/** A remote seat with the same IDs is reportable on handback, but only a local seat can move. */
export function handoffSeatHost(
  member: GroupMember,
  sourceThreadId: HostThreadId,
  formerThreadId?: HostThreadId,
): "local" | "remote" | undefined {
  if (member.status === "removed" || member.threadId !== sourceThreadId) return;
  if (formerThreadId !== undefined && !member.formerThreadIds?.includes(formerThreadId)) return;
  if (member.hostId === undefined) return "local";
  return formerThreadId === undefined ? undefined : "remote";
}

export function groupHandoffSeats(
  rooms: readonly GroupRoom[],
  source: HostThreadId,
  former?: HostThreadId,
): HandoffReturnSeat[] {
  const seats: HandoffReturnSeat[] = [];
  for (const room of rooms) {
    for (const member of room.members) {
      const location = handoffSeatHost(member, source, former);
      if (location)
        seats.push({
          roomId: room.roomId,
          roomTitle: room.title,
          memberId: member.memberId,
          displayName: member.displayName,
          remote: location === "remote",
          rosterVersion: room.rosterVersion,
        });
    }
  }
  return seats;
}

export function validateGroupRoster(room: GroupRoom): void {
  const active = room.members.filter((m) => m.status !== "removed");
  if (active.some((m) => m.handle === "all"))
    throw invalid("@all is reserved for human broadcasts");
  const seenNames = new Map<string, string>();
  for (const member of active) {
    const normalizedName = member.displayName.trim().toLowerCase();
    if (!normalizedName) throw invalid("Group member displayName must not be empty");
    if (RESERVED_MENTION_NAMES.has(normalizedName))
      throw invalid(`@${member.displayName.trim()} is reserved for human broadcasts`);
    if (seenNames.has(normalizedName))
      throw invalid(`Group member name @${member.displayName.trim()} is already taken`);
    seenNames.set(normalizedName, member.memberId);
  }
  for (const member of active) {
    const owner = seenNames.get(member.handle.toLowerCase());
    if (owner && owner !== member.memberId) {
      throw invalid(`Group handle @${member.handle} conflicts with another member's display name`);
    }
  }
  const parsed = groupRoomSchema.safeParse(room);
  if (!parsed.success) throw invalid(parsed.error.issues[0]?.message ?? "Invalid Group Room");
  if (!groupRosterFits(room))
    throw invalid(
      "Group roster is too large for the 16 KiB context; shorten the room title, member names or notes",
    );
}

/** Resolve and validate member metadata before opening Sessions or creating worktrees. */
export async function planGroupMember(
  room: GroupRoom,
  input: GroupCreateMemberInput,
  threads: GroupMemberThreads,
): Promise<MemberPlan> {
  const memberId = randomUUID();
  const bound = room.members.filter((member) => member.status !== "removed");
  const takenHandles = new Set([
    "all",
    ...bound.map((member) => member.handle.toLowerCase()),
    ...bound.map((member) => member.displayName.trim().toLowerCase()),
  ]);
  if (input.handle && takenHandles.has(input.handle.toLowerCase()))
    throw invalid(`Group handle @${input.handle} is already taken or reserved`);

  const targetHostId = input.hostId;
  let role: AgentRole | undefined;
  let thread: MemberThread;
  let start: MemberPlan["start"];
  let initialCwd: string | undefined;
  if (input.kind === "existing") {
    const candidateKey = groupMemberThreadKey(targetHostId, input.threadId);
    if (bound.some((m) => groupMemberThreadKey(m.hostId, m.threadId) === candidateKey))
      throw invalid("This Thread is already a member of the room");
    let existing: MemberThread | null;
    if (targetHostId !== undefined) {
      if (!threads.getRemoteThread) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Remote group members are not supported on this Host",
        );
      }
      existing = await threads.getRemoteThread(targetHostId, input.threadId);
    } else {
      existing = await threads.getThread(input.threadId);
    }
    if (!existing)
      throw new DelegationControlError("THREAD_NOT_FOUND", "Member Thread is unavailable");
    thread = existing;
    initialCwd = existing.cwd;
  } else {
    let harnessId: GroupMember["harnessId"];
    if (input.kind === "role") {
      if (targetHostId !== undefined) {
        if (!threads.getRemoteRole) {
          throw new DelegationControlError(
            "UNSUPPORTED",
            "Remote group members are not supported on this Host",
          );
        }
        role = (await threads.getRemoteRole(targetHostId, input.roleSlug)) ?? undefined;
      } else {
        role = (await threads.getRole(input.roleSlug)) ?? undefined;
      }
      if (!role)
        throw new DelegationControlError("ROLE_NOT_FOUND", `Role not found: ${input.roleSlug}`);
      harnessId = role.harnessId;
    } else harnessId = input.harnessId;
    const title = input.displayName ?? role?.name ?? harnessId;
    thread = { threadId: hostThreadIdSchema.parse(memberId), harnessId };
    initialCwd = input.cwd;
    if (targetHostId !== undefined) {
      if (!threads.createRemoteThread) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Remote group members are not supported on this Host",
        );
      }
      const createRemoteThread = threads.createRemoteThread.bind(threads);
      start = () =>
        createRemoteThread({
          hostId: targetHostId,
          harnessId,
          ...(input.kind === "role" ? { roleSlug: input.roleSlug } : {}),
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          title,
          model: input.model ?? role?.model,
          thinkingOptionId: input.thinkingOptionId ?? role?.thinkingOptionId,
          ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
          ...(input.worktree === true
            ? { worktree: true, branch: `codexhost-group-${memberId}` }
            : {}),
          ...(input.cwd === undefined ? { projectlessPrompt: room.title || title } : {}),
        });
    } else {
      start = () => {
        const targetCwd = input.cwd ?? room.defaultCwd;
        return startWithDelegationWorktree(
          {
            cwd: targetCwd,
            environment: threads.environment,
            ...(input.worktree
              ? {
                  branch: `codexhost-group-${memberId}`,
                  autoInitGit: true,
                  ...(room.projectlessWorkspace && input.cwd === undefined
                    ? { ceilingDirectory: path.dirname(room.defaultCwd) }
                    : {}),
                }
              : {}),
          },
          (cwd) =>
            threads.createThread({
              harnessId,
              cwd: cwd ?? targetCwd,
              title,
              role,
              model: input.model ?? role?.model,
              thinkingOptionId: input.thinkingOptionId ?? role?.thinkingOptionId,
              ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
              ...(room.projectlessWorkspace && input.cwd === undefined
                ? { projectlessWorkspace: room.projectlessWorkspace }
                : {}),
            }),
        );
      };
    }
  }
  const snapshot = role ? roleSnapshot(role) : thread.roleSnapshot;
  const note = input.note ?? (role?.description.trim() ? role.description : undefined);
  const takenNames = new Set([
    ...RESERVED_MENTION_NAMES,
    ...bound.map((m) => m.displayName.trim().toLowerCase()),
    ...bound.map((m) => m.handle.toLowerCase()),
  ]);
  const displayName = uniqueDisplayName(
    input.displayName ?? snapshot?.name ?? thread.harnessId,
    takenNames,
  );
  const member: GroupMember = {
    memberId,
    threadId: thread.threadId,
    ...(targetHostId !== undefined ? { hostId: targetHostId } : {}),
    ...(initialCwd !== undefined ? { cwd: initialCwd } : {}),
    harnessId: thread.harnessId,
    handle: input.handle ?? newHandle(snapshot?.slug ?? thread.harnessId, takenHandles),
    displayName,
    ...(note === undefined ? {} : { note }),
    ...(snapshot ? { roleSlug: snapshot.slug, roleSnapshot: snapshot } : {}),
    status: "active",
    ...(input.kind !== "existing" &&
    ((targetHostId === undefined && room.projectlessWorkspace && input.cwd === undefined) ||
      (targetHostId !== undefined && input.cwd === undefined))
      ? { projectless: true }
      : {}),
    showInSidebar: input.kind === "existing",
    joinedAtSeq: room.lastSeq,
    lastDeliveredSeq:
      input.kind === "existing" && input.includeRecentHistory !== false ? 0 : room.lastSeq,
    lastRosterVersion: 0,
    lastMemoryVersion: 0,
    createdAt: new Date().toISOString(),
  };
  return { member, ...(start ? { start } : {}) };
}
