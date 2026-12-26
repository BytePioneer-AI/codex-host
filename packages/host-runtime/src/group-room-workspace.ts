import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import { isLinkedGitWorktreeOf } from "./delegation-worktree.js";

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
