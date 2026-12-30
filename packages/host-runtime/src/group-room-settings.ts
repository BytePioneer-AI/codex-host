import {
  GROUP_MEMORY_MAX_BYTES,
  type GroupMember,
  type GroupRoom,
  type GroupsUpdateParams,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

/** Apply leader-mode changes on `groups.update` while keeping `group-room-host.ts` within its size budget. */
export function applyGroupLeaderUpdate(
  room: GroupRoom,
  leaderMemberId: GroupsUpdateParams["leaderMemberId"],
  previousLeaderId: string | undefined,
  explicitUnmentionedChange: boolean,
): void {
  if (leaderMemberId === undefined) return;
  if (leaderMemberId === null) {
    if (room.leaderMemberId !== undefined) {
      if (
        !explicitUnmentionedChange &&
        room.leaderSyncedDefaultMember === true &&
        room.unmentionedMemberId === room.leaderMemberId
      ) {
        delete room.unmentionedMemberId;
      }
      delete room.leaderSyncedDefaultMember;
      delete room.leaderMemberId;
      room.rosterVersion++;
      room.leaderClearedRosterVersion = room.rosterVersion;
    }
    return;
  }
  const leaderCandidate = room.members.find(
    (m) => m.memberId === leaderMemberId && m.status !== "removed",
  );
  if (!leaderCandidate) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "The group leader must be a non-removed room member",
    );
  }
  if (leaderCandidate.status === "muted") {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "A muted member cannot be assigned as the group leader",
    );
  }
  if (room.leaderMemberId !== leaderMemberId) {
    room.leaderMemberId = leaderMemberId;
    delete room.leaderClearedRosterVersion;
    room.rosterVersion++;
  } else {
    delete room.leaderClearedRosterVersion;
  }
  if (!explicitUnmentionedChange && room.unmentionedPolicy === "none") {
    const canAutoSyncDefault =
      (previousLeaderId === undefined && room.unmentionedMemberId === undefined) ||
      (room.leaderSyncedDefaultMember === true && room.unmentionedMemberId === previousLeaderId);
    if (canAutoSyncDefault) {
      room.unmentionedMemberId = leaderMemberId;
      room.leaderSyncedDefaultMember = true;
    }
  }
}

/** Apply optional room-level settings patches without growing `group-room-host.ts`. */
export function applyGroupRoomOptionalSettings(
  room: GroupRoom,
  patch: Pick<
    GroupsUpdateParams,
    "memoryMaxBytes" | "lightweightMode" | "notifyLeaderOnFailure" | "pinned" | "relayPaused"
  >,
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
  if (patch.notifyLeaderOnFailure !== undefined) {
    if (patch.notifyLeaderOnFailure) room.notifyLeaderOnFailure = true;
    else delete room.notifyLeaderOnFailure;
  }
  if (patch.pinned !== undefined) room.pinned = patch.pinned;
  if (patch.relayPaused !== undefined) room.relayPaused = patch.relayPaused;
}

/** Initial optional room-level settings persisted on room creation. */
export function initialGroupRoomOptionalSettings(
  input: Pick<GroupsUpdateParams, "memoryMaxBytes" | "lightweightMode" | "notifyLeaderOnFailure">,
): Partial<Pick<GroupRoom, "memoryMaxBytes" | "lightweightMode" | "notifyLeaderOnFailure">> {
  return {
    ...(input.memoryMaxBytes !== undefined && input.memoryMaxBytes !== GROUP_MEMORY_MAX_BYTES
      ? { memoryMaxBytes: input.memoryMaxBytes }
      : {}),
    ...(input.notifyLeaderOnFailure ? { notifyLeaderOnFailure: true } : {}),
    ...(input.lightweightMode === true ? { lightweightMode: true } : {}),
  };
}

type RoutingRoomSlice = Pick<
  GroupRoom,
  | "lightweightMode"
  | "leaderMemberId"
  | "unmentionedMemberId"
  | "unmentionedPolicy"
  | "lastSpeakerMemberId"
  | "members"
>;

function selectRoutedMembers<T extends Pick<GroupMember, "memberId">>(
  candidates: readonly T[],
  room: RoutingRoomSlice,
  input: {
    readonly senderMemberId: string | undefined;
    readonly isAgentSender: boolean;
    readonly mentionAll: boolean;
    readonly namedMemberIds: ReadonlySet<string>;
    readonly hasExplicitTarget: boolean;
    readonly replyToSeq: number | undefined;
    readonly replyWake: boolean | undefined;
    readonly replyTargetMemberId: string | undefined;
    readonly restrictPeerRelays: boolean;
  },
): T[] {
  let routed = candidates.filter((m) => input.mentionAll || input.namedMemberIds.has(m.memberId));
  if (
    input.restrictPeerRelays &&
    input.senderMemberId !== undefined &&
    room.leaderMemberId !== undefined &&
    input.senderMemberId !== room.leaderMemberId
  ) {
    // In leader mode, non-leader members may only auto-wake the group leader (no peer-to-peer relays).
    routed = routed.filter((m) => m.memberId === room.leaderMemberId);
  }
  if (!input.isAgentSender && !input.hasExplicitTarget) {
    routed =
      input.replyToSeq !== undefined && input.replyWake === false
        ? []
        : input.replyTargetMemberId !== undefined
          ? candidates.filter((m) => m.memberId === input.replyTargetMemberId)
          : room.unmentionedMemberId !== undefined
            ? candidates.filter((m) => m.memberId === room.unmentionedMemberId)
            : room.unmentionedPolicy === "all"
              ? [...candidates]
              : room.unmentionedPolicy === "last_speaker"
                ? candidates.filter((m) => m.memberId === room.lastSpeakerMemberId)
                : [];
  }
  return routed;
}

export interface GroupPostRoutingInput {
  readonly room: RoutingRoomSlice;
  readonly active: readonly GroupMember[];
  readonly mentioned: readonly GroupMember[];
  readonly privateTargets: readonly GroupMember[];
  readonly senderMemberId: string | undefined;
  readonly isAgentSender: boolean;
  readonly isPrivateUserMessage: boolean;
  readonly isPrivateAgentReply: boolean;
  readonly mentionAll: boolean;
  readonly addressedMemberIds: readonly string[];
  readonly hasExplicitTarget: boolean;
  readonly replyToSeq: number | undefined;
  readonly replyWake: boolean | undefined;
  readonly replyTargetMember: GroupMember | undefined;
}

/**
 * Resolve both active wake targets and lightweight-room `recipientMemberIds` in one place:
 * wake targets remain strictly active-only, while `recipientMemberIds` captures non-removed
 * addressed members (including muted ones) so they retain context once later woken.
 */
export function resolveGroupPostTargetsAndRecipients(input: GroupPostRoutingInput): {
  targets: GroupMember[];
  recipientMemberIds: string[] | undefined;
} {
  const { room } = input;
  const isLightweight = room.lightweightMode === true && room.leaderMemberId !== undefined;
  if (input.isPrivateAgentReply) {
    return { targets: [], recipientMemberIds: isLightweight ? [] : undefined };
  }
  if (input.isPrivateUserMessage) {
    return {
      targets: [...input.privateTargets],
      recipientMemberIds: isLightweight ? input.privateTargets.map((m) => m.memberId) : undefined,
    };
  }
  const shared = {
    senderMemberId: input.senderMemberId,
    isAgentSender: input.isAgentSender,
    mentionAll: input.mentionAll,
    hasExplicitTarget: input.hasExplicitTarget,
    replyToSeq: input.replyToSeq,
    replyWake: input.replyWake,
    replyTargetMemberId: input.replyTargetMember?.memberId,
  };
  const targets = selectRoutedMembers(input.active, room, {
    ...shared,
    namedMemberIds: new Set(input.mentioned.map((m) => m.memberId)),
    restrictPeerRelays: true,
  });
  if (!isLightweight) return { targets, recipientMemberIds: undefined };
  const present = room.members.filter(
    (m) => m.status !== "removed" && m.memberId !== input.senderMemberId,
  );
  const addressed = selectRoutedMembers(present, room, {
    ...shared,
    namedMemberIds: new Set(input.addressedMemberIds),
    restrictPeerRelays: false,
  });
  return { targets, recipientMemberIds: addressed.map((m) => m.memberId) };
}
