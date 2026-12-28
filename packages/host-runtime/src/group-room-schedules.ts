import {
  formatGroupMemberMentionLink,
  splitGroupMentionSegments,
  type GroupMessageScheduleMeta,
  type GroupRoom,
  type GroupsPostMessageParams,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

export interface PostScheduledGroupMessageInput {
  readonly roomId: string;
  readonly prompt: string;
  readonly mentionMode: "room_default" | "members" | "all";
  readonly targetMemberIds?: readonly string[] | undefined;
  readonly schedule: GroupMessageScheduleMeta;
}

/**
 * Resolve explicit routing and structured mentions for a scheduled message posted into a Group Room.
 * Throws `THREAD_NOT_FOUND` with `{ targetGone: true }` when `mentionMode === "members"` has no
 * remaining active target members.
 */
export function buildScheduledGroupPostParams(
  room: GroupRoom,
  input: PostScheduledGroupMessageInput,
): GroupsPostMessageParams {
  const active = room.members.filter((m) => m.status === "active");
  if (input.mentionMode === "all") {
    return {
      roomId: room.roomId,
      content: input.prompt,
      mentionAll: true,
    };
  }
  if (input.mentionMode === "members") {
    const requested = new Set(input.targetMemberIds ?? []);
    const matched = active.filter((m) => requested.has(m.memberId));
    if (matched.length === 0) {
      throw new DelegationControlError(
        "THREAD_NOT_FOUND",
        "No active target members remain in the group room",
        { targetGone: true },
      );
    }
    const existingTargets = new Set(
      splitGroupMentionSegments(input.prompt)
        .filter((seg): seg is Extract<typeof seg, { kind: "mention" }> => seg.kind === "mention")
        .map((seg) => seg.target),
    );
    const missingLinks = matched
      .filter((m) => !existingTargets.has(m.memberId))
      .map((m) => formatGroupMemberMentionLink(m.displayName, m.memberId));
    const content =
      missingLinks.length > 0 ? `${missingLinks.join(" ")}\n\n${input.prompt}` : input.prompt;
    return {
      roomId: room.roomId,
      content,
      targetMemberIds: matched.map((m) => m.memberId),
    };
  }
  return {
    roomId: room.roomId,
    content: input.prompt,
  };
}
