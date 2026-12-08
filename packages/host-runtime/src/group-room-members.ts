import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  formatRoleModel,
  groupRoomSchema,
  hostThreadIdSchema,
  type AgentRole,
  type GroupCreateMemberInput,
  type GroupMember,
  type GroupMemberWorktree,
  type GroupProjectlessWorkspace,
  type GroupRoom,
  type HarnessPermissionModeId,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { startWithDelegationWorktree } from "./delegation-worktree.js";
import { groupRosterFits } from "./group-context-packer.js";
import type { InspectedGroupMemberThread } from "./group-member-config.js";
import { roleSnapshot } from "./role-threads.js";

type MemberThread = Pick<GroupMember, "threadId" | "harnessId" | "roleSnapshot">;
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
  inspectMemberThread?: ((member: GroupMember) => Promise<InspectedGroupMemberThread>) | undefined;
}

export type StartedGroupMemberThread = {
  threadId: HostThreadId;
  worktree?: GroupMemberWorktree | undefined;
};
type MemberPlan = { member: GroupMember; start?: () => Promise<StartedGroupMemberThread> };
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

  let role: AgentRole | undefined;
  let thread: MemberThread;
  let start: MemberPlan["start"];
  if (input.kind === "existing") {
    if (bound.some((m) => m.threadId === input.threadId))
      throw invalid("This Thread is already a member of the room");
    const existing = await threads.getThread(input.threadId);
    if (!existing)
      throw new DelegationControlError("THREAD_NOT_FOUND", "Member Thread is unavailable");
    thread = existing;
  } else {
    let harnessId: GroupMember["harnessId"];
    if (input.kind === "role") {
      role = (await threads.getRole(input.roleSlug)) ?? undefined;
      if (!role)
        throw new DelegationControlError("ROLE_NOT_FOUND", `Role not found: ${input.roleSlug}`);
      harnessId = role.harnessId;
    } else harnessId = input.harnessId;
    const title = input.displayName ?? role?.name ?? harnessId;
    thread = { threadId: hostThreadIdSchema.parse(memberId), harnessId };
    start = async () => {
      const started = await startWithDelegationWorktree(
        {
          cwd: room.defaultCwd,
          environment: threads.environment,
          ...(input.worktree
            ? {
                branch: `codexhost-group-${memberId}`,
                autoInitGit: true,
                ...(room.projectlessWorkspace
                  ? { ceilingDirectory: path.dirname(room.defaultCwd) }
                  : {}),
              }
            : {}),
        },
        (cwd) =>
          threads.createThread({
            harnessId,
            cwd: cwd ?? room.defaultCwd,
            title,
            role,
            model: input.model ?? role?.model,
            thinkingOptionId: input.thinkingOptionId ?? role?.thinkingOptionId,
            ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
            ...(room.projectlessWorkspace
              ? { projectlessWorkspace: room.projectlessWorkspace }
              : {}),
          }),
      );
      if ("worktree" in started && started.worktree) {
        return {
          threadId: started.threadId,
          worktree: {
            path: started.worktree.path,
            branch: started.worktree.branch,
            ...(started.worktree.base ? { base: started.worktree.base } : {}),
          },
        };
      }
      return { threadId: started.threadId };
    };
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
    harnessId: thread.harnessId,
    ...(input.kind !== "existing" && input.model !== undefined ? { model: input.model } : {}),
    ...(input.kind !== "existing" && input.thinkingOptionId !== undefined
      ? { thinkingOptionId: input.thinkingOptionId }
      : {}),
    ...(input.kind !== "existing" && input.permissionModeId !== undefined
      ? { permissionModeId: input.permissionModeId }
      : {}),
    handle: input.handle ?? newHandle(snapshot?.slug ?? thread.harnessId, takenHandles),
    displayName,
    ...(note === undefined ? {} : { note }),
    ...(snapshot ? { roleSlug: snapshot.slug, roleSnapshot: snapshot } : {}),
    status: "active",
    ...(input.kind !== "existing" && room.projectlessWorkspace ? { projectless: true } : {}),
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

/**
 * Provision a fresh native Thread for an existing group member seat while preserving
 * its Role instructions, explicit model/thinking/permission settings, and isolated worktree.
 */
export async function createResetGroupMemberThread(
  room: GroupRoom,
  member: GroupMember,
  threads: GroupMemberThreads,
): Promise<{
  threadId: HostThreadId;
  roleSnapshot?: GroupMember["roleSnapshot"];
  model?: AgentRole["model"];
  thinkingOptionId?: AgentRole["thinkingOptionId"];
  permissionModeId?: HarnessPermissionModeId;
}> {
  if (member.worktree?.path && !existsSync(member.worktree.path)) {
    throw new DelegationControlError(
      "DELEGATION_FAILED",
      `Cannot reset member @${member.handle}: isolated worktree directory is missing (${member.worktree.path}). Restore the worktree or rebind the member before resetting.`,
    );
  }
  const roleSlug = member.roleSlug ?? member.roleSnapshot?.slug;
  const role = roleSlug ? ((await threads.getRole(roleSlug)) ?? undefined) : undefined;
  if (roleSlug && !role) {
    throw new DelegationControlError(
      "ROLE_NOT_FOUND",
      `Cannot reset member @${member.handle}: original Role "${roleSlug}" no longer exists. Restore the Role before resetting, or remove and re-add the member with another Role or Harness.`,
    );
  }
  const inheritRoleDefaults = role && role.harnessId === member.harnessId;

  let inspected: InspectedGroupMemberThread | undefined;
  if (threads.inspectMemberThread) {
    try {
      inspected = await threads.inspectMemberThread(member);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        `Cannot reset member @${member.handle}: failed to read existing Thread configuration (${detail})`,
      );
    }
    if (inspected.error) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        `Cannot reset member @${member.handle}: failed to read existing Thread configuration (${inspected.error})`,
      );
    }
  }

  const inspectedCwd =
    inspected?.cwd !== undefined && inspected.cwd.trim().length > 0 ? inspected.cwd : undefined;
  const preferredCwd = member.worktree?.path ?? inspectedCwd ?? room.defaultCwd;

  const inspectedModel = inspected?.effectiveModel
    ? formatRoleModel(inspected.effectiveModel)
    : undefined;
  const model = inspectedModel ?? member.model ?? (inheritRoleDefaults ? role.model : undefined);
  const modelChangedFromStored =
    inspectedModel !== undefined && member.model !== undefined && inspectedModel !== member.model;
  const thinkingOptionId =
    inspected?.effectiveThinkingOptionId ??
    (modelChangedFromStored ? undefined : member.thinkingOptionId) ??
    (inheritRoleDefaults && (inspectedModel === undefined || inspectedModel === role.model)
      ? role.thinkingOptionId
      : undefined);
  const permissionModeId = inspected?.effectivePermissionModeId ?? member.permissionModeId;

  const { threadId } = await threads.createThread({
    harnessId: member.harnessId,
    cwd: preferredCwd,
    title: member.displayName,
    role,
    ...(model !== undefined ? { model } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(permissionModeId !== undefined ? { permissionModeId } : {}),
    ...(member.projectless && room.projectlessWorkspace
      ? { projectlessWorkspace: room.projectlessWorkspace }
      : {}),
  });
  return {
    threadId,
    ...(role ? { roleSnapshot: roleSnapshot(role) } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(permissionModeId !== undefined ? { permissionModeId } : {}),
  };
}
