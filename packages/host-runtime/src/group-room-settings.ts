import {
  GROUP_MEMORY_MAX_BYTES,
  type GroupMember,
  type GroupRoom,
  type GroupsUpdateParams,
} from "@codexhost/shared-contracts";

/** Apply optional room-level settings patches without growing `group-room-host.ts`. */
export function applyGroupRoomOptionalSettings(
  room: GroupRoom,
  patch: Pick<GroupsUpdateParams, "memoryMaxBytes" | "lightweightMode" | "pinned" | "relayPaused">,
): void {
  if (patch.memoryMaxBytes !== undefined) {
    if (patch.memoryMaxBytes === GROUP_MEMORY_MAX_BYTES) delete room.memoryMaxBytes;
    else room.memoryMaxBytes = patch.memoryMaxBytes;
  }
  if (
    patch.lightweightMode !== undefined &&
    patch.lightweightMode !== (room.lightweightMode === true)
  ) {
    if (patch.lightweightMode) room.lightweightMode = true;
    else delete room.lightweightMode;
    // Members learn about the changed delivery rule from the refreshed leader-mode block.
    if (room.leaderMemberId !== undefined) room.rosterVersion++;
  }
  if (patch.pinned !== undefined) room.pinned = patch.pinned;
  if (patch.relayPaused !== undefined) room.relayPaused = patch.relayPaused;
}

/** Initial optional room-level settings persisted on room creation. */
export function initialGroupRoomOptionalSettings(
  input: Pick<GroupsUpdateParams, "memoryMaxBytes" | "lightweightMode">,
): Partial<Pick<GroupRoom, "memoryMaxBytes" | "lightweightMode">> {
  return {
    ...(input.memoryMaxBytes !== undefined && input.memoryMaxBytes !== GROUP_MEMORY_MAX_BYTES
      ? { memoryMaxBytes: input.memoryMaxBytes }
      : {}),
    ...(input.lightweightMode === true ? { lightweightMode: true } : {}),
  };
}

export interface LightweightRecipientInput {
  readonly room: Pick<
    GroupRoom,
    | "lightweightMode"
    | "leaderMemberId"
    | "unmentionedMemberId"
    | "unmentionedPolicy"
    | "lastSpeakerMemberId"
    | "members"
  >;
  readonly senderMemberId: string | undefined;
  readonly isAgentSender: boolean;
  readonly isPrivateUserMessage: boolean;
  readonly isPrivateAgentReply: boolean;
  readonly privateTargetIds: readonly string[];
  readonly mentionAll: boolean;
  readonly namedMemberIds: ReadonlySet<string>;
  readonly hasExplicitTarget: boolean;
  readonly replyToSeq: number | undefined;
  readonly replyWake: boolean | undefined;
  readonly replyTargetMemberId: string | undefined;
}

/**
 * Captured before active-only wake and delivery filters: a muted, blocked, or silenced member
 * addressed by mention or default room routing still receives the message in context once later
 * woken (without waking while muted).
 */
export function lightweightRecipientMemberIds(
  input: LightweightRecipientInput,
): string[] | undefined {
  const { room } = input;
  if (room.lightweightMode !== true || room.leaderMemberId === undefined) return undefined;
  if (input.isPrivateAgentReply) return [];
  if (input.isPrivateUserMessage) return [...input.privateTargetIds];

  const present = room.members.filter(
    (m) => m.status !== "removed" && m.memberId !== input.senderMemberId,
  );
  let addressed = present.filter((m) => input.mentionAll || input.namedMemberIds.has(m.memberId));
  if (input.senderMemberId !== undefined && input.senderMemberId !== room.leaderMemberId) {
    addressed = addressed.filter((m) => m.memberId === room.leaderMemberId);
  }
  if (!input.isAgentSender && !input.hasExplicitTarget) {
    addressed =
      input.replyToSeq !== undefined && input.replyWake === false
        ? []
        : input.replyTargetMemberId !== undefined
          ? present.filter((m) => m.memberId === input.replyTargetMemberId)
          : room.unmentionedMemberId !== undefined
            ? present.filter((m) => m.memberId === room.unmentionedMemberId)
            : room.unmentionedPolicy === "all"
              ? present
              : room.unmentionedPolicy === "last_speaker"
                ? present.filter((m) => m.memberId === room.lastSpeakerMemberId)
                : [];
  }
  return addressed.map((m) => m.memberId);
}
