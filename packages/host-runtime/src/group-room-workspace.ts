import { stat } from "node:fs/promises";
import path from "node:path";
import type { GroupMember, GroupRoom, GroupsInspectCwdResult } from "@codexhost/shared-contracts";
import {
  canAutoInitGitDirectory,
  inspectGitWorkingTree,
  isLinkedGitWorktreeOf,
} from "./delegation-worktree.js";

/**
 * Pre-`cwdPinned` room-created local seats stored their initial explicit cwd on the member.
 * Only a seat whose current Thread is still the room-created one (no previous Threads) proves
 * that cwd was chosen explicitly rather than inherited from an attached, rebound or reset Thread.
 */
export function isLegacyPinnedGroupMember(member: GroupMember): boolean {
  return (
    member.hostId === undefined &&
    member.cwdPinned === undefined &&
    member.threadCreatedByRoom === true &&
    (member.formerThreadIds?.length ?? 0) === 0 &&
    member.cwd !== undefined
  );
}

/**
 * Workspace for a local seat. Remote seats keep their remote checkout; explicit cwd/worktree
 * seats, qualifying legacy explicit-cwd seats and legacy linked worktrees keep their current
 * checkout; other local seats follow the room's current defaultCwd.
 */
export async function resolveGroupMemberWorkspaceCwd(
  room: GroupRoom,
  member: GroupMember,
  currentCwd: string | undefined,
  environment?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (member.hostId !== undefined) return currentCwd ?? member.cwd;
  if (member.cwdPinned === true) return currentCwd ?? member.cwd ?? room.defaultCwd;
  if (
    currentCwd !== undefined &&
    (await isLinkedGitWorktreeOf(currentCwd, room.defaultCwd, environment))
  ) {
    return currentCwd;
  }
  if (isLegacyPinnedGroupMember(member)) {
    if (
      currentCwd !== undefined &&
      member.cwd !== undefined &&
      (await isLinkedGitWorktreeOf(currentCwd, member.cwd, environment))
    ) {
      return currentCwd;
    }
    return member.cwd ?? currentCwd ?? room.defaultCwd;
  }
  return room.defaultCwd;
}

/** Check whether `cwd` exists as an accessible directory and inspect its Git/worktree capabilities. */
export async function inspectGroupWorkspaceCwd(
  cwd: string,
  options?: {
    readonly ceilingDirectory?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  },
): Promise<GroupsInspectCwdResult> {
  if (!path.isAbsolute(cwd)) {
    return {
      exists: false,
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: false,
    };
  }
  let exists = false;
  try {
    exists = (await stat(cwd)).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) {
    return {
      exists: false,
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: false,
    };
  }
  const [inspection, autoInitGitSupported] = await Promise.all([
    inspectGitWorkingTree(cwd, { ceilingDirectory: options?.ceilingDirectory }),
    canAutoInitGitDirectory(cwd, {
      ceilingDirectory: options?.ceilingDirectory,
      environment: options?.environment,
    }),
  ]);
  return {
    exists: true,
    isGitRepo: inspection.isGitRepo,
    hasCommits: inspection.hasCommits,
    hasHeadCommit: inspection.hasHeadCommit,
    autoInitGitSupported,
  };
}
