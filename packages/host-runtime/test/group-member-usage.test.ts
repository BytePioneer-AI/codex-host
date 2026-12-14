import { describe, expect, it, vi } from "vitest";
import { groupRoomSchema, type GroupRoom } from "@codexhost/shared-contracts";
import { DelegationControlError } from "../src/delegation-types.js";
import {
  compactGroupMember,
  inspectGroupMembersUsage,
  type GroupMemberUsageAccess,
} from "../src/group-member-usage.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_CODEX_ID = "22222222-2222-4222-8222-222222222221";
const MEMBER_REMOTE_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_REMOVED_ID = "22222222-2222-4222-8222-222222222223";
const CREATED_AT = "2026-12-13T00:00:00.000Z";

function makeRoom(): GroupRoom {
  return groupRoomSchema.parse({
    roomId: ROOM_ID,
    title: "Usage Test Room",
    defaultCwd: "/repo/main",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 5,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    members: [
      {
        memberId: MEMBER_CODEX_ID,
        threadId: "thread-codex-1",
        handle: "lead",
        displayName: "Lead",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 5,
        lastRosterVersion: 1,
        createdAt: CREATED_AT,
      },
      {
        memberId: MEMBER_REMOTE_ID,
        threadId: "thread-remote-1",
        hostId: "remote-peer:peer-b",
        handle: "remote",
        displayName: "Remote",
        harnessId: "claude-code",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 5,
        lastRosterVersion: 1,
        createdAt: CREATED_AT,
      },
      {
        memberId: MEMBER_REMOVED_ID,
        threadId: "thread-removed",
        handle: "old",
        displayName: "Old",
        harnessId: "codex",
        status: "removed",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        createdAt: CREATED_AT,
      },
    ],
  });
}

describe("group-member-usage", () => {
  it("inspects active members in parallel, skips removed members, and isolates per-member failures", async () => {
    const room = makeRoom();
    const access: Pick<GroupMemberUsageAccess, "inspectUsage" | "isBusy"> = {
      inspectUsage: vi.fn(async (member) => {
        if (member.memberId === MEMBER_REMOTE_ID) {
          throw new Error("Remote peer offline");
        }
        return {
          usage: {
            contextUsedTokens: 150_000,
            contextWindowTokens: 200_000,
            totalCostUsd: 1.45,
          },
          compactSupported: true,
          running: false,
        };
      }),
      isBusy: vi.fn((threadId) => threadId === "thread-remote-1"),
    };

    const result = await inspectGroupMembersUsage(room, access);
    expect(result.roomId).toBe(ROOM_ID);
    expect(result.members).toHaveLength(2);
    expect(result.members[0]).toMatchObject({
      memberId: MEMBER_CODEX_ID,
      threadId: "thread-codex-1",
      harnessId: "codex",
      compactSupported: true,
      running: false,
      usage: {
        contextUsedTokens: 150_000,
        contextWindowTokens: 200_000,
        totalCostUsd: 1.45,
      },
    });
    expect(result.members[1]).toMatchObject({
      memberId: MEMBER_REMOTE_ID,
      threadId: "thread-remote-1",
      hostId: "remote-peer:peer-b",
      harnessId: "claude-code",
      usage: null,
      running: true,
      error: "Remote peer offline",
    });
  });

  it("rejects inspecting a removed or unknown memberId", async () => {
    const room = makeRoom();
    const access: Pick<GroupMemberUsageAccess, "inspectUsage" | "isBusy"> = {
      inspectUsage: vi.fn(),
      isBusy: () => false,
    };

    await expect(inspectGroupMembersUsage(room, access, MEMBER_REMOVED_ID)).rejects.toMatchObject({
      code: "THREAD_NOT_FOUND",
    });
  });

  it("compacts an idle active member and preserves remote hostId", async () => {
    const room = makeRoom();
    const compact = vi.fn(async () => ({ accepted: true, turnId: "compact-turn-1" }));
    const result = await compactGroupMember(
      room,
      { roomId: ROOM_ID, memberId: MEMBER_REMOTE_ID },
      { isBusy: () => false, compact },
    );

    expect(compact).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      roomId: ROOM_ID,
      memberId: MEMBER_REMOTE_ID,
      threadId: "thread-remote-1",
      hostId: "remote-peer:peer-b",
      accepted: true,
      turnId: "compact-turn-1",
    });
  });

  it("rejects compacting a busy member with THREAD_BUSY", async () => {
    const room = makeRoom();
    const compact = vi.fn();
    await expect(
      compactGroupMember(
        room,
        { roomId: ROOM_ID, memberId: MEMBER_CODEX_ID },
        { isBusy: () => true, compact },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DelegationControlError && err.code === "THREAD_BUSY",
    );
    expect(compact).not.toHaveBeenCalled();
  });

  it("rejects compacting a removed member with THREAD_NOT_FOUND", async () => {
    const room = makeRoom();
    await expect(
      compactGroupMember(
        room,
        { roomId: ROOM_ID, memberId: MEMBER_REMOVED_ID },
        { isBusy: () => false, compact: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });
  });
});
