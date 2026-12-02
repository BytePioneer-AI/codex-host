import { randomUUID } from "node:crypto";
import {
  groupMemberSchema,
  groupMessageSchema,
  groupRoomSchema,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

const timestamp = "2026-01-01T00:00:00.000Z";

export function groupMember(handle: string, patch: Partial<GroupMember> = {}): GroupMember {
  return groupMemberSchema.parse({
    memberId: randomUUID(),
    threadId: randomUUID(),
    harnessId: "pi",
    handle,
    displayName: handle,
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 0,
    createdAt: timestamp,
    ...patch,
  });
}

export function groupRoom(members: GroupMember[], patch: Partial<GroupRoom> = {}): GroupRoom {
  return groupRoomSchema.parse({
    roomId: randomUUID(),
    title: "Group",
    defaultCwd: "/workspace",
    lastSeq: 0,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    members,
    ...patch,
  });
}

export function groupMessage(
  roomId: string,
  seq: number,
  content: string,
  patch: Partial<GroupMessage> = {},
): GroupMessage {
  return groupMessageSchema.parse({
    roomId,
    seq,
    content,
    messageId: randomUUID(),
    senderType: "user",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: timestamp,
    ...patch,
  });
}
