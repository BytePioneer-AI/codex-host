import { resolveGroupMaxAgentHops, type GroupRoom } from "@codexhost/shared-contracts";

export interface GroupCreateSeed {
  readonly title: string;
  readonly defaultCwd: string;
  readonly leaderIndex: number;
  readonly lightweightMode: boolean;
  /** undefined follows the normal leader default; null means no wake; otherwise source roster index. */
  readonly unmentionedMemberIndex?: number | null;
  readonly unmentionedPolicy: GroupRoom["unmentionedPolicy"];
  readonly allowAgentMentions: boolean;
  readonly maxAgentHops: number;
  readonly members: readonly Pick<
    GroupRoom["members"][number],
    "displayName" | "harnessId" | "roleSlug" | "roleSnapshot"
  >[];
}

export function copyGroupConfiguration(room: GroupRoom): GroupCreateSeed {
  const members = room.members.filter((member) => member.status !== "removed");
  const defaultIndex = members.findIndex((member) => member.memberId === room.unmentionedMemberId);
  const unmentionedMemberIndex =
    room.unmentionedPolicy === "none" && room.leaderSyncedDefaultMember !== true
      ? defaultIndex < 0
        ? null
        : defaultIndex
      : undefined;
  return {
    ...(unmentionedMemberIndex === undefined ? {} : { unmentionedMemberIndex }),
    title: room.title,
    defaultCwd: room.projectlessWorkspace ? "" : room.defaultCwd,
    leaderIndex: members.findIndex((member) => member.memberId === room.leaderMemberId),
    lightweightMode: room.lightweightMode === true,
    unmentionedPolicy: room.unmentionedPolicy,
    allowAgentMentions: room.allowAgentMentions,
    maxAgentHops: resolveGroupMaxAgentHops(room),
    members: members.map(({ displayName, harnessId, roleSlug, roleSnapshot }) => ({
      displayName,
      harnessId,
      ...(roleSlug ? { roleSlug } : {}),
      ...(roleSnapshot ? { roleSnapshot } : {}),
    })),
  };
}

/** Resolve a fixed default against the edited roster, never against the old index.
 * null explicitly keeps the no-wake policy, even if there is a leader.
 */
export function resolveCopiedDefaultMemberIndex(
  seed: GroupCreateSeed | null | undefined,
  selected: readonly { readonly copyIndex?: number | undefined }[],
): number | null | undefined {
  const sourceIndex = seed?.unmentionedMemberIndex;
  if (sourceIndex === undefined || sourceIndex === null) return sourceIndex;
  const index = selected.findIndex((member) => member.copyIndex === sourceIndex);
  return index < 0 ? null : index;
}
