import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contracts from "../src/index.js";

const roomId = "746485d4-46a0-4ec6-b15f-c2fa5dec3030";
const memberId = "385fb23e-8beb-49eb-b450-23e76ec013c5";
const createdAt = "2026-01-01T00:00:00.000Z";
const member = {
  memberId,
  threadId: "thread-1",
  harnessId: "pi",
  handle: "reviewer",
  displayName: "Reviewer",
  status: "active",
  joinedAtSeq: 0,
  lastDeliveredSeq: 0,
  lastRosterVersion: 0,
  lastMemoryVersion: 0,
  lastBoardVersion: 0,
  createdAt,
};
const room = {
  roomId,
  title: "Review",
  defaultCwd: "/workspace",
  unmentionedPolicy: "none",
  allowAgentMentions: true,
  maxAgentHops: 10,
  lastSeq: 1,
  rosterVersion: 1,
  memoryVersion: 0,
  boardVersion: 0,
  humanEpoch: 1,
  relayPaused: false,
  pinned: false,
  createdAt,
  updatedAt: createdAt,
  members: [member],
};
const message = {
  roomId,
  seq: 1,
  messageId: "msg-1",
  senderType: "user",
  content: "@reviewer Please review.",
  mentionedMemberIds: [memberId],
  hopCount: 0,
  createdAt,
};
const taskId = "9d4e3f21-6c5a-4b10-9a88-112233445566";
const task = {
  taskId,
  shortId: 1,
  roomId,
  title: "Audit API error mapping",
  status: "in_progress" as const,
  needsHuman: false,
  createdByType: "user" as const,
  assignedByType: "user" as const,
  assigneeMemberId: memberId,
  progressNote: "Checking edge cases",
  sourceMessageSeq: 1,
  createdAt,
  updatedAt: createdAt,
};
const roleInput = { kind: "role", roleSlug: "reviewer", model: "gpt-5.4", worktree: true };
const harnessInput = { kind: "harness", harnessId: "pi", thinkingOptionId: "high" };
const existingInput = { kind: "existing", threadId: "thread-1", includeRecentHistory: false };

describe("Group Chat contracts", () => {
  it("accepts normalized handles only", () => {
    const schema = contracts.groupMemberHandleSchema;
    for (const handle of ["a", "0", "agent_2-code", "a".repeat(48)]) {
      expect(schema.parse(handle)).toBe(handle);
    }
    for (const handle of ["", "@agent", "Foo", "-agent", "_agent", "a.b", "a\n", "a".repeat(49)]) {
      expect(schema.safeParse(handle).success).toBe(false);
    }
  });

  it("distinguishes all three member sources and rejects cross-variant and unknown fields", () => {
    const schema = contracts.groupCreateMemberInputSchema;
    for (const input of [roleInput, harnessInput, existingInput])
      expect(schema.parse(input)).toEqual(input);
    expect(schema.parse({ kind: "existing", threadId: "thread-1" })).toMatchObject({
      includeRecentHistory: true,
    });
    for (const input of [
      { kind: "preset" },
      { kind: "role", harnessId: "pi" },
      { ...roleInput, includeRecentHistory: true },
      { ...harnessInput, futureOption: true },
      { ...existingInput, worktree: true },
    ]) {
      expect(schema.safeParse(input).success).toBe(false);
    }
  });

  it("provides room defaults and lets removed members' handles be reused", () => {
    const {
      unmentionedPolicy,
      allowAgentMentions,
      maxAgentHops,
      memoryVersion,
      boardVersion,
      ...withoutDefaults
    } = room;
    const { lastMemoryVersion, lastBoardVersion, ...memberWithoutDefault } = member;
    expect(
      contracts.groupRoomSummarySchema.parse({
        ...withoutDefaults,
        members: [memberWithoutDefault],
      }),
    ).toEqual(room);
    expect(memoryVersion).toBe(0);
    expect(boardVersion).toBe(0);
    expect(lastMemoryVersion).toBe(0);
    expect(lastBoardVersion).toBe(0);
    const duplicate = { ...member, memberId: "e6b27a12-47ef-49cc-8781-dd2d6164b877" };
    expect(
      contracts.groupRoomSchema.safeParse({ ...room, members: [member, duplicate] }).success,
    ).toBe(false);
    expect(
      contracts.groupRoomSchema.safeParse({
        ...room,
        members: [member, { ...duplicate, status: "removed" }],
      }).success,
    ).toBe(true);
  });

  it("keeps pinned default member forward-compatible with v0.34.0 rooms and normalizes legacy reads", () => {
    const v034RoomSchema = z.object({
      roomId: contracts.groupRoomIdSchema,
      unmentionedPolicy: z.enum(["none", "last_speaker", "all"]),
    });
    const pinned = { ...room, unmentionedPolicy: "none" as const, unmentionedMemberId: memberId };
    const parsed = contracts.groupRoomSchema.parse(pinned);
    expect(parsed).toEqual(pinned);
    expect(v034RoomSchema.parse(parsed)).toEqual({ roomId, unmentionedPolicy: "none" });
    expect(
      contracts.groupRoomSchema.parse({
        ...room,
        unmentionedPolicy: "member",
        unmentionedMemberId: memberId,
      }),
    ).toEqual(pinned);
    expect(
      contracts.groupRoomSchema.safeParse({ ...room, unmentionedPolicy: "member" }).success,
    ).toBe(false);
    expect(
      contracts.groupRoomSchema.safeParse({
        ...room,
        unmentionedPolicy: "all",
        unmentionedMemberId: memberId,
      }).success,
    ).toBe(false);
  });

  it("accepts member reply policy edits but rejects conflicting or creation-time member defaults", () => {
    const pin = { unmentionedPolicy: "none" as const, unmentionedMemberId: memberId };
    expect(contracts.groupsUpdateParamsSchema.parse({ roomId, ...pin })).toEqual({
      roomId,
      ...pin,
    });
    expect(
      contracts.groupsUpdateParamsSchema.parse({ roomId, unmentionedMemberId: memberId }),
    ).toEqual({
      roomId,
      unmentionedMemberId: memberId,
    });
    const clear = { roomId, unmentionedPolicy: "none" as const, unmentionedMemberId: null };
    expect(contracts.groupsUpdateParamsSchema.parse(clear)).toEqual(clear);
    expect(
      contracts.groupsUpdateParamsSchema.safeParse({
        roomId,
        unmentionedPolicy: "all",
        unmentionedMemberId: memberId,
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateParamsSchema.safeParse({
        members: [harnessInput],
        unmentionedPolicy: "member",
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateParamsSchema.safeParse({
        members: [harnessInput],
        unmentionedMemberId: memberId,
      }).success,
    ).toBe(false);
  });

  it.each([
    [
      "list",
      contracts.GROUPS_LIST_METHOD,
      contracts.groupsListParamsSchema,
      {},
      contracts.groupsListResultSchema,
      { rooms: [room] },
    ],
    [
      "get",
      contracts.GROUPS_GET_METHOD,
      contracts.groupsGetParamsSchema,
      { roomId, limit: 20, beforeSeq: 2 },
      contracts.groupsGetResultSchema,
      { room: null, messages: [], hasMore: false },
    ],
    [
      "create",
      contracts.GROUPS_CREATE_METHOD,
      contracts.groupsCreateParamsSchema,
      { defaultCwd: "/workspace", members: [roleInput, harnessInput, existingInput] },
      contracts.groupsCreateResultSchema,
      { room },
    ],
    [
      "update",
      contracts.GROUPS_UPDATE_METHOD,
      contracts.groupsUpdateParamsSchema,
      {
        roomId,
        maxAgentHops: 0,
        pinned: true,
        relayPaused: true,
      },
      contracts.groupsUpdateResultSchema,
      { room },
    ],
    [
      "delete",
      contracts.GROUPS_DELETE_METHOD,
      contracts.groupsDeleteParamsSchema,
      { roomId },
      contracts.groupsDeleteResultSchema,
      { deleted: true },
    ],
    [
      "member/add",
      contracts.GROUPS_ADD_MEMBER_METHOD,
      contracts.groupsAddMemberParamsSchema,
      { roomId, member: existingInput },
      contracts.groupsAddMemberResultSchema,
      { room, member },
    ],
    [
      "member/update",
      contracts.GROUPS_UPDATE_MEMBER_METHOD,
      contracts.groupsUpdateMemberParamsSchema,
      { roomId, memberId, status: "muted", note: "", showInSidebar: true },
      contracts.groupsUpdateMemberResultSchema,
      { room, member: { ...member, showInSidebar: true } },
    ],
    [
      "member/remove",
      contracts.GROUPS_REMOVE_MEMBER_METHOD,
      contracts.groupsRemoveMemberParamsSchema,
      { roomId, memberId },
      contracts.groupsRemoveMemberResultSchema,
      { room },
    ],
    [
      "member/rebind",
      contracts.GROUPS_REBIND_MEMBER_METHOD,
      contracts.groupsRebindMemberParamsSchema,
      { roomId, memberId, threadId: "thread-2", redeliverFrom: 1, note: "Replacement" },
      contracts.groupsRebindMemberResultSchema,
      { room, member, previousThreadId: "thread-1", awakened: true },
    ],
    [
      "message/post",
      contracts.GROUPS_POST_MESSAGE_METHOD,
      contracts.groupsPostMessageParamsSchema,
      { roomId, content: "@reviewer", replyToSeq: 1, targetMemberIds: [memberId] },
      contracts.groupsPostMessageResultSchema,
      { room, message, awakenedMemberIds: [memberId] },
    ],
    [
      "messages/read",
      contracts.GROUPS_READ_MESSAGES_METHOD,
      contracts.groupsReadMessagesParamsSchema,
      { roomId, fromSeq: 1, toSeq: 2, limit: 2 },
      contracts.groupsReadMessagesResultSchema,
      { roomId, messages: [message], totalSeq: 1 },
    ],
    [
      "memory/read",
      contracts.GROUPS_READ_MEMORY_METHOD,
      contracts.groupsReadMemoryParamsSchema,
      { roomId },
      contracts.groupsReadMemoryResultSchema,
      { roomId, memoryVersion: 2, content: "# Decisions\nUse UTF-8", updatedAt: createdAt },
    ],
    [
      "memory/update",
      contracts.GROUPS_UPDATE_MEMORY_METHOD,
      contracts.groupsUpdateMemoryParamsSchema,
      { roomId, content: "# Decisions\nUse UTF-8", expectedVersion: 1 },
      contracts.groupsUpdateMemoryResultSchema,
      {
        room,
        memoryVersion: 2,
        content: "# Decisions\nUse UTF-8",
        updatedAt: createdAt,
      },
    ],
    [
      "tasks/list",
      contracts.GROUPS_LIST_TASKS_METHOD,
      contracts.groupsListTasksParamsSchema,
      { roomId },
      contracts.groupsListTasksResultSchema,
      { roomId, boardVersion: 1, tasks: [task], updatedAt: createdAt },
    ],
    [
      "tasks/create",
      contracts.GROUPS_CREATE_TASK_METHOD,
      contracts.groupsCreateTaskParamsSchema,
      {
        roomId,
        title: "Audit API error mapping",
        status: "in_progress",
        assigneeMemberId: memberId,
        needsHuman: false,
        progressNote: "Checking edge cases",
        sourceMessageSeq: 1,
      },
      contracts.groupsCreateTaskResultSchema,
      { room, boardVersion: 1, task },
    ],
    [
      "tasks/update",
      contracts.GROUPS_UPDATE_TASK_METHOD,
      contracts.groupsUpdateTaskParamsSchema,
      {
        roomId,
        taskId,
        status: "blocked",
        needsHuman: true,
        assigneeMemberId: null,
        progressNote: "Waiting on credentials",
        sourceMessageSeq: null,
      },
      contracts.groupsUpdateTaskResultSchema,
      { room, boardVersion: 2, task: { ...task, status: "blocked", needsHuman: true } },
    ],
    [
      "tasks/delete",
      contracts.GROUPS_DELETE_TASK_METHOD,
      contracts.groupsDeleteTaskParamsSchema,
      { roomId, taskId },
      contracts.groupsDeleteTaskResultSchema,
      { room, boardVersion: 3, deleted: true },
    ],
    [
      "cwd/inspect",
      contracts.GROUPS_INSPECT_CWD_METHOD,
      contracts.groupsInspectCwdParamsSchema,
      { cwd: "/workspace" },
      contracts.groupsInspectCwdResultSchema,
      { isGitRepo: true },
    ],
  ] as const)(
    "round-trips %s and registers it in the client channel",
    (suffix, method, paramsSchema, params, resultSchema, result) => {
      expect(method).toBe(`codexhost/groups/${suffix}`);
      expect(contracts.CLIENT_CHANNEL_METHODS).toContain(method);
      expect(paramsSchema.parse(params)).toEqual(params);
      expect(paramsSchema.safeParse({ ...params, futureField: true }).success).toBe(false);
      expect(resultSchema.parse(result)).toEqual(result);
      expect(resultSchema.safeParse({}).success).toBe(false);
    },
  );

  it("allows omitting defaultCwd on create while still rejecting blank defaultCwd", () => {
    expect(contracts.groupsCreateParamsSchema.parse({ members: [] })).toEqual({ members: [] });
    expect(
      contracts.groupsCreateParamsSchema.safeParse({ defaultCwd: "   ", members: [] }).success,
    ).toBe(false);
  });

  it("encodes 0 and >20 hop limits into v0.34.0-compatible room fields", () => {
    const v034RoomSchema = z.object({
      maxAgentHops: z.int().positive().max(contracts.LEGACY_MAX_GROUP_AGENT_HOPS),
    });
    for (const hops of [0, 1, 10, 20, 21, contracts.MAX_GROUP_AGENT_HOPS]) {
      const encoded = contracts.encodeGroupMaxAgentHops(hops);
      const parsed = contracts.groupRoomSchema.parse({ ...room, ...encoded });
      expect(v034RoomSchema.safeParse(parsed).success).toBe(true);
      expect(contracts.resolveGroupMaxAgentHops(parsed)).toBe(hops);
      if (hops >= 1 && hops <= contracts.LEGACY_MAX_GROUP_AGENT_HOPS) {
        expect(parsed.maxAgentHops).toBe(hops);
        expect(parsed.relayHopLimit).toBeUndefined();
      } else {
        expect(parsed.maxAgentHops).toBe(contracts.LEGACY_MAX_GROUP_AGENT_HOPS);
        expect(parsed.relayHopLimit).toBe(hops);
      }
    }
    expect(
      contracts.normalizeGroupRoomMaxAgentHops(
        contracts.groupRoomSchema.parse({ ...room, maxAgentHops: 0 }),
      ),
    ).toMatchObject({
      maxAgentHops: contracts.LEGACY_MAX_GROUP_AGENT_HOPS,
      relayHopLimit: 0,
    });
  });

  it("rejects invalid IDs, sequences and hop limits", () => {
    expect(contracts.groupsGetParamsSchema.safeParse({ roomId: "../other" }).success).toBe(false);
    expect(
      contracts.groupMemberIdSchema.safeParse("746485d4-46a0-1ec6-b15f-c2fa5dec3030").success,
    ).toBe(false);
    expect(contracts.groupMessageSchema.safeParse({ ...message, seq: 0 }).success).toBe(false);
    expect(contracts.groupsReadMessagesParamsSchema.safeParse({ roomId, limit: 1.5 }).success).toBe(
      false,
    );
    for (const maxAgentHops of [-1, contracts.MAX_GROUP_AGENT_HOPS + 1]) {
      expect(contracts.groupsUpdateParamsSchema.safeParse({ roomId, maxAgentHops }).success).toBe(
        false,
      );
    }
  });

  it("validates CLI list, CLI rebind, and system notice schemas", () => {
    expect(contracts.groupCliListParamsSchema.parse({})).toEqual({});
    expect(contracts.groupCliListParamsSchema.parse({ threadId: "thread-1" })).toEqual({
      threadId: "thread-1",
    });
    expect(
      contracts.groupCliListParamsSchema.safeParse({ threadId: "thread-1", extra: true }).success,
    ).toBe(false);
    expect(
      contracts.groupCliListResultSchema.parse({
        rooms: [
          {
            roomId,
            title: "Review",
            memberCount: 2,
            updatedAt: createdAt,
            member: {
              memberId,
              threadId: "thread-1",
              handle: "reviewer",
              displayName: "Reviewer",
              status: "active",
              harnessId: "pi",
              roleSlug: "reviewer",
              roleName: "Reviewer",
            },
          },
        ],
      }),
    ).toMatchObject({ rooms: [{ roomId, memberCount: 2, member: { roleName: "Reviewer" } }] });

    expect(
      contracts.groupCliRebindMemberParamsSchema.parse({
        roomId,
        memberHandle: "reviewer",
        threadId: "thread-2",
      }),
    ).toEqual({ roomId, memberHandle: "reviewer", threadId: "thread-2" });
    expect(
      contracts.groupCliRebindMemberParamsSchema.parse({
        roomId,
        memberId,
        threadId: "thread-2",
        redeliverFrom: 2,
        note: "",
      }),
    ).toEqual({ roomId, memberId, threadId: "thread-2", redeliverFrom: 2, note: "" });
    for (const bad of [
      { roomId, threadId: "thread-2" },
      { roomId, memberId, memberHandle: "reviewer", threadId: "thread-2" },
      { roomId, memberId, threadId: "thread-2", redeliverFrom: 0 },
      { roomId, memberId, threadId: "thread-2", extra: true },
    ]) {
      expect(contracts.groupCliRebindMemberParamsSchema.safeParse(bad).success).toBe(false);
    }

    const maxNotice = "x".repeat(contracts.GROUP_NOTICE_MAX_LENGTH);
    expect(
      contracts.groupsPostMessageParamsSchema.parse({
        roomId,
        content: maxNotice,
        notice: true,
      }),
    ).toEqual({ roomId, content: maxNotice, notice: true });
    for (const badNotice of [
      { roomId, content: "   ", notice: true },
      { roomId, content: "x".repeat(contracts.GROUP_NOTICE_MAX_LENGTH + 1), notice: true },
      { roomId, content: "hello", notice: true, targetMemberIds: [memberId] },
      { roomId, content: "hello", notice: true, mentionAll: true },
      {
        roomId,
        content: "hello",
        notice: true,
        attachments: [
          { kind: "file", attachmentId: "a1", name: "a.txt", path: "/tmp/a.txt", bytes: 1 },
        ],
      },
    ]) {
      expect(contracts.groupsPostMessageParamsSchema.safeParse(badNotice).success).toBe(false);
    }
  });

  it("validates shared room memory byte limits, per-room memoryMaxBytes, and no-reply markers", () => {
    expect(contracts.resolveGroupMemoryMaxBytes()).toBe(contracts.GROUP_MEMORY_MAX_BYTES);
    expect(contracts.resolveGroupMemoryMaxBytes({})).toBe(contracts.GROUP_MEMORY_MAX_BYTES);
    expect(contracts.resolveGroupMemoryMaxBytes({ memoryMaxBytes: 16_384 })).toBe(16_384);

    for (const memoryMaxBytes of [
      contracts.GROUP_MEMORY_MIN_BYTES,
      contracts.GROUP_MEMORY_MAX_BYTES,
      16_384,
      contracts.GROUP_MEMORY_HARD_MAX_BYTES,
    ]) {
      expect(contracts.groupRoomSchema.parse({ ...room, memoryMaxBytes }).memoryMaxBytes).toBe(
        memoryMaxBytes,
      );
      expect(
        contracts.groupsUpdateParamsSchema.parse({ roomId, memoryMaxBytes }).memoryMaxBytes,
      ).toBe(memoryMaxBytes);
    }
    for (const invalidLimit of [
      0,
      contracts.GROUP_MEMORY_MIN_BYTES - 1,
      contracts.GROUP_MEMORY_HARD_MAX_BYTES + 1,
      4096.5,
    ]) {
      expect(
        contracts.groupsUpdateParamsSchema.safeParse({ roomId, memoryMaxBytes: invalidLimit })
          .success,
      ).toBe(false);
    }

    const exactBytes = "a".repeat(contracts.GROUP_MEMORY_HARD_MAX_BYTES);
    expect(contracts.groupsUpdateMemoryParamsSchema.parse({ roomId, content: exactBytes })).toEqual(
      { roomId, content: exactBytes },
    );
    expect(
      contracts.groupsUpdateMemoryParamsSchema.safeParse({
        roomId,
        content: `${exactBytes}x`,
      }).success,
    ).toBe(false);
    // Multibyte CJK characters are counted by UTF-8 byte length (3 bytes each).
    const cjkTooLong = "中".repeat(Math.floor(contracts.GROUP_MEMORY_HARD_MAX_BYTES / 3) + 1);
    expect(contracts.groupUtf8ByteLength(cjkTooLong)).toBeGreaterThan(
      contracts.GROUP_MEMORY_HARD_MAX_BYTES,
    );
    expect(
      contracts.groupsUpdateMemoryParamsSchema.safeParse({ roomId, content: cjkTooLong }).success,
    ).toBe(false);
    // Empty string clears shared memory.
    expect(
      contracts.groupsUpdateMemoryParamsSchema.parse({ roomId, content: "", expectedVersion: 0 }),
    ).toEqual({ roomId, content: "", expectedVersion: 0 });
    expect(
      contracts.groupsUpdateMemoryParamsSchema.safeParse({
        roomId,
        content: "ok",
        expectedVersion: -1,
      }).success,
    ).toBe(false);

    expect(contracts.isGroupNoReply(contracts.GROUP_NO_REPLY_MARKER)).toBe(true);
    expect(contracts.isGroupNoReply(`  ${contracts.GROUP_NO_REPLY_MARKER}\n`)).toBe(true);
    expect(contracts.isGroupNoReply(`\`${contracts.GROUP_NO_REPLY_MARKER}\``)).toBe(true);
    expect(contracts.isGroupNoReply(`${contracts.GROUP_NO_REPLY_MARKER} extra`)).toBe(false);
    expect(contracts.isGroupNoReply("Done")).toBe(false);
  });

  it("validates group task schema limits and defaults", () => {
    const { needsHuman: _ignored, ...taskWithoutNeedsHuman } = task;
    expect(contracts.groupTaskSchema.parse(taskWithoutNeedsHuman)).toEqual(task);
    expect(contracts.groupTaskBoardStateSchema.parse({})).toEqual({
      nextShortId: 1,
      tasks: [],
    });
    expect(
      contracts.groupsCreateTaskParamsSchema.safeParse({
        roomId,
        title: "   ",
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateTaskParamsSchema.safeParse({
        roomId,
        title: "x".repeat(contracts.GROUP_TASK_TITLE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsUpdateTaskParamsSchema.safeParse({
        roomId,
        taskId,
        progressNote: "x".repeat(contracts.GROUP_TASK_NOTE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsUpdateTaskParamsSchema.safeParse({
        roomId,
        taskId,
        status: "archived",
      }).success,
    ).toBe(false);

    // Detail & artifacts limits and nullable clears.
    const sampleArtifacts = [
      { path: "docs/report.md", label: "Report", kind: "file" as const },
      { path: "screenshots/home.png", kind: "image" as const },
      { path: "recordings/demo.mp4", label: "Demo clip", kind: "video" as const },
      { path: "audio/clip.mp3", kind: "audio" as const },
    ];
    expect(
      contracts.groupsCreateTaskParamsSchema.parse({
        roomId,
        title: "Verify detail & media",
        detail: "## Summary\nAll checks passed.",
        artifacts: sampleArtifacts,
      }),
    ).toMatchObject({
      detail: "## Summary\nAll checks passed.",
      artifacts: sampleArtifacts,
    });
    expect(
      contracts.groupsUpdateTaskParamsSchema.parse({
        roomId,
        taskId,
        detail: null,
        artifacts: null,
      }),
    ).toEqual({ roomId, taskId, detail: null, artifacts: null });
    expect(
      contracts.groupsCreateTaskParamsSchema.safeParse({
        roomId,
        title: "Too long detail",
        detail: "d".repeat(contracts.GROUP_TASK_DETAIL_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateTaskParamsSchema.safeParse({
        roomId,
        title: "Too many artifacts",
        artifacts: Array.from({ length: contracts.GROUP_TASK_MAX_ARTIFACTS + 1 }, (_, i) => ({
          path: `file-${i}.png`,
        })),
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateTaskParamsSchema.safeParse({
        roomId,
        title: "Blank artifact path",
        artifacts: [{ path: "   " }],
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateTaskParamsSchema.safeParse({
        roomId,
        title: "Oversized artifact label",
        artifacts: [
          {
            path: "a.png",
            label: "l".repeat(contracts.GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH + 1),
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("validates a groups-changed cursor with or without a room ID", () => {
    const event = { type: "groups-changed", cursor: { epoch: roomId, sequence: 4 } };
    expect(contracts.GROUPS_CHANGED_EVENT).toBe("codexhost/groups/changed");
    expect(contracts.clientChannelEventSchema.parse(event)).toEqual(event);
    expect(contracts.clientChannelEventSchema.parse({ ...event, roomId })).toEqual({
      ...event,
      roomId,
    });
    expect(
      contracts.clientChannelEventSchema.safeParse({
        ...event,
        cursor: { ...event.cursor, sequence: -1 },
      }).success,
    ).toBe(false);
  });
});
