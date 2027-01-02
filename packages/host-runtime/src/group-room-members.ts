import { randomUUID } from "node:crypto";
import path from "node:path";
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
  storedModel?: boolean;
  thinkingOptionId?: AgentRole["thinkingOptionId"];
  permissionModeId?: HarnessPermissionModeId;
  projectlessWorkspace?: GroupProjectlessWorkspace | undefined;
};
export interface GroupMemberThreads {
  environment?: NodeJS.ProcessEnv | undefined;
  getRole(slug: string): Promise<AgentRole | null>;
  /** `metadataOnly` accepts an official Codex Thread from its ID alone instead of reading it
   * from the official runtime; a stored External Thread record is checked the same either way. */
  getThread(
    threadId: HostThreadId,
    options?: { metadataOnly?: boolean },
  ): Promise<MemberThread | null>;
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

export function seatMember(
  room: GroupRoom,
  target: {
    memberId?: string | undefined;
    memberHandle?: string | undefined;
    memberName?: string | undefined;
  },
  options?: {
    allowDisplayName?: boolean | undefined;
    removedMessage?: string | undefined;
  },
): GroupMember {
  const allowDisplayName = options?.allowDisplayName === true;
  if (target.memberId !== undefined) {
    const member = room.members.find((m) => m.memberId === target.memberId);
    if (!member) throw invalid("Group member not found");
    if (member.status === "removed") {
      throw invalid(options?.removedMessage ?? "Cannot rebind a removed group member");
    }
    return member;
  }
  if (target.memberHandle !== undefined) {
    const byHandle = room.members.find(
      (m) => m.handle === target.memberHandle && m.status !== "removed",
    );
    if (byHandle) return byHandle;
    if (allowDisplayName) {
      const byName = seatMemberByName(room, target.memberHandle);
      if (byName) return byName;
    }
    throw invalid(`Unknown group handle @${target.memberHandle}`);
  }
  if (target.memberName !== undefined) {
    if (!allowDisplayName) {
      throw invalid(`Unknown group member name @${target.memberName}`);
    }
    const member = seatMemberByName(room, target.memberName);
    if (!member) throw invalid(`Unknown group member name @${target.memberName}`);
    return member;
  }
  throw invalid("Provide memberId, memberHandle or memberName");
}

/** Roster display names are unique among active seats, so a case-insensitive match is stable. */
function seatMemberByName(room: GroupRoom, name: string): GroupMember | undefined {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return undefined;
  const matches = room.members.filter(
    (m) => m.status !== "removed" && m.displayName.trim().toLowerCase() === normalized,
  );
  if (matches.length > 1) throw invalid(`Ambiguous group member name @${name}`);
  return matches[0];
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

  const takenNames = new Set([
    ...RESERVED_MENTION_NAMES,
    ...bound.map((m) => m.displayName.trim().toLowerCase()),
    ...bound.map((m) => m.handle.toLowerCase()),
  ]);

  const targetHostId = input.hostId;
  let role: AgentRole | undefined;
  let thread: MemberThread;
  let start: MemberPlan["start"];
  let initialCwd: string | undefined;
  let snapshot: ThreadRoleSnapshot | undefined;
  let displayName: string;
  let handle: string;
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
    snapshot = thread.roleSnapshot;
    displayName = uniqueDisplayName(
      input.displayName ?? snapshot?.name ?? thread.harnessId,
      takenNames,
    );
    handle = input.handle ?? newHandle(snapshot?.slug ?? thread.harnessId, takenHandles);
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
    snapshot = role ? roleSnapshot(role) : undefined;
    displayName = uniqueDisplayName(input.displayName ?? snapshot?.name ?? harnessId, takenNames);
    handle = input.handle ?? newHandle(snapshot?.slug ?? harnessId, takenHandles);
    const hasExplicitLabel = Boolean(input.displayName?.trim() || snapshot?.name?.trim());
    const roomTitle = room.title.trim();
    const title = hasExplicitLabel
      ? displayName
      : roomTitle
        ? `${roomTitle} · ${displayName}`
        : displayName;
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
          // Leave inherited values to the Peer that owns the Role and its catalog.
          model: input.model,
          thinkingOptionId: input.thinkingOptionId,
          ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
          ...(input.worktree === true
            ? { worktree: true, branch: `codexhost-group-${memberId}` }
            : {}),
          ...(input.cwd === undefined ? { projectlessPrompt: room.title || title } : {}),
        });
    } else {
      start = async () => {
        const targetCwd = input.cwd ?? room.defaultCwd;
        const created = await startWithDelegationWorktree(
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
              ...(input.model === undefined && role?.model ? { storedModel: true } : {}),
              thinkingOptionId: input.thinkingOptionId ?? role?.thinkingOptionId,
              ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
              ...(room.projectlessWorkspace && input.cwd === undefined
                ? { projectlessWorkspace: room.projectlessWorkspace }
                : {}),
            }),
        );
        return "worktree" in created ? { ...created, cwd: created.worktree.path } : created;
      };
    }
  }
  const note = input.note ?? (role?.description.trim() ? role.description : undefined);
  const member: GroupMember = {
    memberId,
    threadId: thread.threadId,
    ...(targetHostId !== undefined ? { hostId: targetHostId } : {}),
    ...(initialCwd !== undefined ? { cwd: initialCwd } : {}),
    ...(input.kind !== "existing" && (input.cwd !== undefined || input.worktree === true)
      ? { cwdPinned: true }
      : {}),
    harnessId: thread.harnessId,
    handle,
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
    ...(input.kind !== "existing" ? { threadCreatedByRoom: true } : {}),
    joinedAtSeq: room.lastSeq,
    lastDeliveredSeq:
      input.kind === "existing" && input.includeRecentHistory !== false ? 0 : room.lastSeq,
    lastRosterVersion: 0,
    lastMemoryVersion: 0,
    createdAt: new Date().toISOString(),
  };
  return { member, ...(start ? { start } : {}) };
}
