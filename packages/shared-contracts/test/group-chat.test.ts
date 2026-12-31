import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contracts from "../src/index.js";

const roomId = "746485d4-46a0-4ec6-b15f-c2fa5dec3030";
const memberId = "385fb23e-8beb-49eb-b450-23e76ec013c5";
const createdAt = "2026-01-01T00:00:00.000Z";
const member = {
  memberId,
  threadId: "thread-1",
  formerThreadIds: [],
  harnessId: "pi",
  handle: "reviewer",
  displayName: "Reviewer",
  status: "active",
  joinedAtSeq: 0,
  lastDeliveredSeq: 0,
  lastRosterVersion: 0,
  lastMemoryVersion: 0,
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
    for (const input of [
      { ...roleInput, permissionModeId: "acceptEdits" },
      { ...harnessInput, permissionModeId: ":read-only" },
      existingInput,
    ]) {
      expect(schema.parse(input)).toEqual(input);
    }
    expect(schema.parse({ kind: "existing", threadId: "thread-1" })).toMatchObject({
      includeRecentHistory: true,
    });
    for (const input of [
      { kind: "preset" },
      { kind: "role", harnessId: "pi" },
      { ...roleInput, includeRecentHistory: true },
      { ...harnessInput, futureOption: true },
      { ...existingInput, worktree: true },
      { ...existingInput, permissionModeId: ":read-only" },
      { ...roleInput, permissionModeId: "read only" },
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
      ...withoutDefaults
    } = room;
    const { lastMemoryVersion, formerThreadIds, ...memberWithoutDefault } = member;
    expect(
      contracts.groupRoomSummarySchema.parse({
        ...withoutDefaults,
        members: [memberWithoutDefault],
      }),
    ).toEqual(room);
    expect(memoryVersion).toBe(0);
    expect(lastMemoryVersion).toBe(0);
    expect(formerThreadIds).toEqual([]);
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

  it("keeps the last 32 distinct former threads per seat in order", () => {
    const threads = Array.from({ length: 33 }, (_, i) => `former-${i}`);
    const parsed = contracts.groupMemberSchema.parse({
      ...member,
      formerThreadIds: [...threads, threads[0]],
    });
    expect(parsed.formerThreadIds).toEqual([...threads.slice(2), threads[0]]);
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
      "stop",
      contracts.GROUPS_STOP_METHOD,
      contracts.groupsStopParamsSchema,
      { roomId },
      contracts.groupsStopResultSchema,
      { room: { ...room, relayPaused: true }, clearedPendingMemberIds: [memberId] },
    ],
    [
      "wake/steer",
      contracts.GROUPS_STEER_WAKE_METHOD,
      contracts.groupsSteerWakeParamsSchema,
      { roomId, memberId, expectedTurnId: "turn-1", triggerSeq: 2 },
      contracts.groupsSteerWakeResultSchema,
      { room, steered: true },
    ],
    [
      "wake/cancel",
      contracts.GROUPS_CANCEL_WAKE_METHOD,
      contracts.groupsCancelWakeParamsSchema,
      { roomId, memberId, memberIds: [memberId] },
      contracts.groupsCancelWakeResultSchema,
      {
        room: { ...room, pendingWakes: [{ memberId, triggerSeq: 2, hop: 0 }] },
        clearedPendingMemberIds: [memberId],
      },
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
      "member/reset",
      contracts.GROUPS_RESET_MEMBER_METHOD,
      contracts.groupsResetMemberParamsSchema,
      { roomId, memberId },
      contracts.groupsResetMemberResultSchema,
      { room, member: { ...member, showInSidebar: false }, previousThreadId: "thread-1" },
    ],
    [
      "members/reset",
      contracts.GROUPS_RESET_MEMBERS_METHOD,
      contracts.groupsResetMembersParamsSchema,
      { roomId },
      contracts.groupsResetMembersResultSchema,
      {
        room,
        reset: [{ memberId, displayName: "Reviewer" }],
        skipped: [{ memberId, displayName: "Reviewer", reason: "Turn is still running" }],
        failed: [
          { memberId, displayName: "Reviewer", message: "Failed to reset the member session." },
        ],
      },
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
      "cwd/inspect",
      contracts.GROUPS_INSPECT_CWD_METHOD,
      contracts.groupsInspectCwdParamsSchema,
      { cwd: "/workspace" },
      contracts.groupsInspectCwdResultSchema,
      { isGitRepo: true },
    ],
    [
      "member/config/inspect",
      contracts.GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
      contracts.groupsInspectMemberConfigParamsSchema,
      { roomId, memberId },
      contracts.groupsInspectMemberConfigResultSchema,
      {
        roomId,
        members: [
          {
            memberId,
            threadId: "thread-1",
            harnessId: "codex",
            cwd: "/workspace",
            effectiveModel: { id: "gpt-5.4" },
            effectiveThinkingOptionId: "high",
            effectivePermissionModeId: ":workspace",
            capabilities: {
              selectModel: true,
              selectThinkingOption: true,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            running: false,
          },
        ],
      },
    ],
    [
      "member/config/update",
      contracts.GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
      contracts.groupsUpdateMemberConfigParamsSchema,
      {
        roomId,
        memberId,
        model: { id: "gpt-5.4" },
        thinkingOptionId: "high",
        permissionModeId: ":workspace",
      },
      contracts.groupsUpdateMemberConfigResultSchema,
      {
        roomId,
        memberId,
        threadId: "thread-1",
        configuration: {
          effectiveModel: { id: "gpt-5.4" },
          effectiveThinkingOptionId: "high",
          effectivePermissionModeId: ":workspace",
        },
      },
    ],
    [
      "usage/inspect",
      contracts.GROUPS_INSPECT_USAGE_METHOD,
      contracts.groupsInspectUsageParamsSchema,
      { roomId, memberId },
      contracts.groupsInspectUsageResultSchema,
      {
        roomId,
        members: [
          {
            memberId,
            threadId: "thread-1",
            harnessId: "codex",
            usage: {
              contextUsedTokens: 120_000,
              contextWindowTokens: 200_000,
              totalCostUsd: 1.5,
            },
            compactSupported: true,
            running: false,
          },
        ],
      },
    ],
    [
      "member/compact",
      contracts.GROUPS_COMPACT_MEMBER_METHOD,
      contracts.groupsCompactMemberParamsSchema,
      { roomId, memberId },
      contracts.groupsCompactMemberResultSchema,
      {
        roomId,
        memberId,
        threadId: "thread-1",
        accepted: true,
        turnId: "compact-1",
      },
    ],
    [
      "attachment/upload",
      contracts.GROUPS_UPLOAD_ATTACHMENT_METHOD,
      contracts.groupsUploadAttachmentParamsSchema,
      {
        roomId,
        name: "diagram.png",
        mediaType: "image/png",
        dataBase64: "AQID",
      },
      contracts.groupsUploadAttachmentResultSchema,
      {
        attachment: {
          kind: "image",
          attachmentId: `web-image:${"a".repeat(64)}.png`,
          name: "diagram.png",
          path: "/data/web/attachments/images/diagram.png",
          bytes: 3,
          mediaType: "image/png",
          width: 1,
          height: 1,
        },
      },
    ],
    [
      "attachment/readImage",
      contracts.GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
      contracts.groupsReadAttachmentImageParamsSchema,
      {
        roomId,
        attachmentId: `web-image:${"a".repeat(64)}.png`,
      },
      contracts.groupsReadAttachmentImageResultSchema,
      {
        mediaType: "image/png",
        dataBase64: "AQID",
        bytes: 3,
        width: 1,
        height: 1,
      },
    ],
    [
      "file/open",
      contracts.GROUPS_OPEN_LOCAL_FILE_METHOD,
      contracts.groupsOpenLocalFileParamsSchema,
      {
        roomId,
        path: "/workspace/README.md",
        mode: "reveal",
        line: 12,
        column: 4,
      },
      contracts.groupsOpenLocalFileResultSchema,
      {
        opened: true,
      },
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

  it("enforces attachment upload base64 and readImage exclusive target contracts", () => {
    expect(contracts.groupsReadAttachmentImageParamsSchema.safeParse({ roomId }).success).toBe(
      false,
    );
    expect(
      contracts.groupsReadAttachmentImageParamsSchema.safeParse({
        roomId,
        attachmentId: `web-image:${"a".repeat(64)}.png`,
        path: "/workspace/a.png",
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsUploadAttachmentParamsSchema.safeParse({
        roomId,
        dataBase64: "not-valid-base64!",
      }).success,
    ).toBe(false);
    expect(contracts.GROUP_ATTACHMENT_RPC_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(contracts.GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH).toBe(
      Math.ceil((10 * 1024 * 1024) / 3) * 4,
    );
    expect(
      contracts.groupsUploadAttachmentParamsSchema.safeParse({
        roomId,
        dataBase64: "A".repeat(contracts.GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH + 4),
      }).success,
    ).toBe(false);
    expect(
      contracts.groupsOpenLocalFileParamsSchema.safeParse({
        roomId,
        path: "/workspace/file.ts",
        mode: "invalid",
      }).success,
    ).toBe(false);
  });

  it("caps sanitized file names so web-file attachmentIds stay within 256 characters and handles lone surrogates and superscript device names", () => {
    const cjk21 = `${"中".repeat(21)}.txt`;
    const sanitized = contracts.sanitizeGroupAttachmentFilename(cjk21, {
      maxEncodedLength: contracts.GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
    });
    expect(sanitized).toBe(`${"中".repeat(19)}.txt`);
    expect(
      contracts.sanitizeGroupAttachmentFilename(sanitized, {
        maxEncodedLength: contracts.GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
      }),
    ).toBe(sanitized);

    const attachmentId = contracts.buildGroupFileAttachmentId("a".repeat(64), sanitized);
    expect(attachmentId.length).toBeLessThanOrEqual(contracts.GROUP_ATTACHMENT_ID_MAX_LENGTH);
    expect(
      contracts.groupsPostMessageParamsSchema.parse({
        roomId,
        content: "",
        attachments: [
          {
            kind: "file",
            attachmentId,
            name: sanitized,
            path: `/data/web/attachments/files/${"a".repeat(64)}/${sanitized}`,
            bytes: 12,
          },
        ],
      }),
    ).toBeTruthy();

    const withLoneSurrogate = contracts.sanitizeGroupAttachmentFilename("bad\ud800name.txt", {
      maxEncodedLength: contracts.GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
    });
    expect(withLoneSurrogate).toBe("bad\ufffdname.txt");
    expect(() =>
      contracts.buildGroupFileAttachmentId("a".repeat(64), withLoneSurrogate),
    ).not.toThrow();

    for (const [raw, expected] of [
      ["com¹.txt", "_com¹.txt"],
      ["LPT².log", "_LPT².log"],
      ["com³", "_com³"],
    ] as const) {
      expect(contracts.sanitizeGroupAttachmentFilename(raw)).toBe(expected);
      expect(contracts.sanitizeGroupAttachmentFilename(expected)).toBe(expected);
    }
  });

  it("allows omitting defaultCwd on create while still rejecting blank defaultCwd", () => {
    expect(contracts.groupsCreateParamsSchema.parse({ members: [] })).toEqual({ members: [] });
    expect(
      contracts.groupsCreateParamsSchema.safeParse({ defaultCwd: "   ", members: [] }).success,
    ).toBe(false);
    expect(
      contracts.groupsCreateParamsSchema.parse({
        members: [harnessInput, existingInput],
        leaderMemberIndex: 1,
      }),
    ).toEqual({
      members: [harnessInput, existingInput],
      leaderMemberIndex: 1,
    });
    for (const badIndex of [-1, 1, 2]) {
      expect(
        contracts.groupsCreateParamsSchema.safeParse({
          members: [harnessInput],
          leaderMemberIndex: badIndex,
        }).success,
      ).toBe(false);
    }
    expect(contracts.groupsUpdateParamsSchema.parse({ roomId, leaderMemberId: memberId })).toEqual({
      roomId,
      leaderMemberId: memberId,
    });
    expect(
      contracts.groupsUpdateMemberConfigParamsSchema.safeParse({ roomId, memberId }).success,
    ).toBe(false);
    expect(contracts.groupsUpdateParamsSchema.parse({ roomId, leaderMemberId: null })).toEqual({
      roomId,
      leaderMemberId: null,
    });
    expect(contracts.groupRoomSchema.parse({ ...room, leaderMemberId: memberId })).toEqual({
      ...room,
      leaderMemberId: memberId,
    });
    expect(
      contracts.groupRoomSchema.parse({
        ...room,
        leaderMemberId: memberId,
        unmentionedMemberId: memberId,
        leaderSyncedDefaultMember: true,
      }),
    ).toEqual({
      ...room,
      leaderMemberId: memberId,
      unmentionedMemberId: memberId,
      leaderSyncedDefaultMember: true,
    });
  });

  it("supports optional hasCommits, hasHeadCommit, and autoInitGitSupported fields in cwd/inspect results", () => {
    expect(contracts.groupsInspectCwdResultSchema.parse({ isGitRepo: false })).toEqual({
      isGitRepo: false,
    });
    expect(
      contracts.groupsInspectCwdResultSchema.parse({
        isGitRepo: true,
        hasCommits: true,
        hasHeadCommit: false,
        autoInitGitSupported: true,
      }),
    ).toEqual({
      isGitRepo: true,
      hasCommits: true,
      hasHeadCommit: false,
      autoInitGitSupported: true,
    });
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

  it("parses structured systemNotice metadata and falls back to undefined for unknown future kinds", () => {
    const budgetMsg = contracts.groupMessageSchema.parse({
      ...message,
      senderType: "system",
      content:
        "Automatic relay reached the 10-wake limit for this round (9 used, 2 requested). Waiting for human input.",
      systemNotice: {
        kind: "relay_limit",
        reason: "budget",
        limit: 10,
        used: 9,
        requested: 2,
      },
    });
    expect(budgetMsg.systemNotice).toEqual({
      kind: "relay_limit",
      reason: "budget",
      limit: 10,
      used: 9,
      requested: 2,
    });

    const hopMsg = contracts.groupMessageSchema.parse({
      ...message,
      senderType: "system",
      content: "Automatic relay reached the 5-hop limit. Waiting for human input.",
      systemNotice: {
        kind: "relay_limit",
        reason: "hop",
        limit: 5,
      },
    });
    expect(hopMsg.systemNotice).toEqual({
      kind: "relay_limit",
      reason: "hop",
      limit: 5,
    });

    const failMsg = contracts.groupMessageSchema.parse({
      ...message,
      senderType: "system",
      content: "Alpha failed to reply: Rate limit exceeded",
      systemNotice: {
        kind: "member_reply_failed",
        memberName: "Alpha",
        reason: "Rate limit exceeded",
      },
    });
    expect(failMsg.systemNotice).toEqual({
      kind: "member_reply_failed",
      memberName: "Alpha",
      reason: "Rate limit exceeded",
    });

    const futureKindMsg = contracts.groupMessageSchema.parse({
      ...message,
      senderType: "system",
      content: "Some future system notice",
      systemNotice: {
        kind: "future_notice_kind",
        detail: 42,
      },
    });
    expect(futureKindMsg.systemNotice).toBeUndefined();

    const malformedMsg = contracts.groupMessageSchema.parse({
      ...message,
      senderType: "system",
      content: "Legacy notice",
      systemNotice: {
        kind: "relay_limit",
        reason: "budget",
        limit: 0,
      },
    });
    expect(malformedMsg.systemNotice).toBeUndefined();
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

  it("validates CLI list, CLI rebind, CLI reset, and system notice schemas", () => {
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

    expect(
      contracts.groupCliResetMemberParamsSchema.parse({ roomId, memberHandle: "reviewer" }),
    ).toEqual({
      roomId,
      memberHandle: "reviewer",
    });
    expect(contracts.groupCliResetMemberParamsSchema.parse({ roomId, memberId })).toEqual({
      roomId,
      memberId,
    });
    expect(
      contracts.groupCliResetMemberParamsSchema.parse({ roomId, memberName: "Field Engineer" }),
    ).toEqual({
      roomId,
      memberName: "Field Engineer",
    });
    for (const bad of [
      { roomId },
      { roomId, memberId, memberHandle: "reviewer" },
      { roomId, memberHandle: "reviewer", memberName: "Reviewer" },
      { roomId, memberId, threadId: "thread-2" },
    ]) {
      expect(contracts.groupCliResetMemberParamsSchema.safeParse(bad).success).toBe(false);
    }
    const resetEntry = { memberId, displayName: "Reviewer" };
    expect(
      contracts.groupsResetMembersResultSchema.parse({
        room,
        reset: [resetEntry],
        skipped: [],
        failed: [],
      }),
    ).toEqual({ room, reset: [resetEntry], skipped: [], failed: [] });
    for (const bad of [
      { room, reset: [{ memberId }], skipped: [], failed: [] },
      { room, reset: [], skipped: [resetEntry], failed: [] },
      { room, reset: [], skipped: [], failed: [resetEntry] },
      { room, reset: [], skipped: [], failed: [{ ...resetEntry, reason: "busy" }] },
    ]) {
      expect(contracts.groupsResetMembersResultSchema.safeParse(bad).success).toBe(false);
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
    expect(contracts.isGroupNoReply(`\`\`\`\n${contracts.GROUP_NO_REPLY_MARKER}\n\`\`\``)).toBe(
      true,
    );
    expect(
      contracts.isGroupNoReply(`\`\`\`text\n  ${contracts.GROUP_NO_REPLY_MARKER}  \n\`\`\``),
    ).toBe(true);
    expect(contracts.isGroupNoReply(`**${contracts.GROUP_NO_REPLY_MARKER}**`)).toBe(true);
    expect(contracts.isGroupNoReply(`"${contracts.GROUP_NO_REPLY_MARKER}"`)).toBe(true);
    expect(contracts.isGroupNoReply(`${contracts.GROUP_NO_REPLY_MARKER}.`)).toBe(true);
    expect(contracts.isGroupNoReply(`${contracts.GROUP_NO_REPLY_MARKER}。`)).toBe(true);
    expect(contracts.isGroupNoReply(`${contracts.GROUP_NO_REPLY_MARKER} extra`)).toBe(false);
    expect(contracts.isGroupNoReply("Done")).toBe(false);

    expect(contracts.hasGroupNoReplyDirective(contracts.GROUP_NO_REPLY_MARKER)).toBe(true);
    expect(
      contracts.hasGroupNoReplyDirective(
        `Waiting on @architect before taking action.\n${contracts.GROUP_NO_REPLY_MARKER}`,
      ),
    ).toBe(true);
    expect(
      contracts.hasGroupNoReplyDirective(`No action needed (${contracts.GROUP_NO_REPLY_MARKER}).`),
    ).toBe(true);
    expect(contracts.hasGroupNoReplyDirective(`状态：${contracts.GROUP_NO_REPLY_MARKER}`)).toBe(
      true,
    );
    expect(contracts.hasGroupNoReplyDirective(`status:${contracts.GROUP_NO_REPLY_MARKER}`)).toBe(
      true,
    );
    expect(contracts.hasGroupNoReplyDirective(`（${contracts.GROUP_NO_REPLY_MARKER}）`)).toBe(true);
    expect(
      contracts.hasGroupNoReplyDirective(`Use \`${contracts.GROUP_NO_REPLY_MARKER}\` when silent.`),
    ).toBe(false);
    expect(contracts.hasGroupNoReplyDirective(`\`状态：${contracts.GROUP_NO_REPLY_MARKER}\``)).toBe(
      false,
    );
    expect(contracts.hasGroupNoReplyDirective(`foo${contracts.GROUP_NO_REPLY_MARKER}`)).toBe(false);
    expect(
      contracts.hasGroupNoReplyDirective(
        `\`\`\`\n${contracts.GROUP_NO_REPLY_MARKER} example\n\`\`\`\nPlease @reviewer check this.`,
      ),
    ).toBe(false);
    expect(contracts.hasGroupNoReplyDirective("Done")).toBe(false);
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

  it("keeps thread handoff group-rebind response sub-schemas forward-compatible while keeping params strict", () => {
    expect(
      contracts.threadHandoffReboundGroupSchema.parse({
        roomId,
        roomTitle: "Review",
        memberId,
        displayName: "Reviewer",
        futureField: "ignored",
      }),
    ).toEqual({
      roomId,
      roomTitle: "Review",
      memberId,
      displayName: "Reviewer",
    });
    expect(
      contracts.threadHandoffGroupRebindFailureSchema.parse({
        roomId,
        memberId,
        message: "save failed",
        retryAfterMs: 1_000,
      }),
    ).toEqual({
      roomId,
      memberId,
      message: "save failed",
    });
    expect(
      contracts.threadHandoffParamsSchema.safeParse({
        sourceThreadId: "thread-1",
        targetHarnessId: "claude-code",
        rebindGroupMembers: true,
        unexpectedFlag: true,
      }).success,
    ).toBe(false);
  });

  it("validates private whisper post params, visibleToMemberIds on messages, and visibility helper", () => {
    const otherMemberId = "e6b27a12-47ef-49cc-8781-dd2d6164b877";
    expect(
      contracts.groupsPostMessageParamsSchema.parse({
        roomId,
        content: "@reviewer secret check",
        targetMemberIds: [memberId],
        private: true,
      }),
    ).toEqual({
      roomId,
      content: "@reviewer secret check",
      targetMemberIds: [memberId],
      private: true,
    });
    for (const invalidPrivate of [
      { roomId, content: "secret", private: true, mentionAll: true },
      { roomId, content: "notice", notice: true, private: true },
      { roomId, content: "secret", private: "yes" },
    ]) {
      expect(contracts.groupsPostMessageParamsSchema.safeParse(invalidPrivate).success).toBe(false);
    }

    const privateMessage = contracts.groupMessageSchema.parse({
      ...message,
      visibleToMemberIds: [memberId, otherMemberId],
    });
    expect(privateMessage.visibleToMemberIds).toEqual([memberId, otherMemberId]);
    expect(
      contracts.groupMessageSchema.safeParse({
        ...message,
        visibleToMemberIds: ["not-a-uuid"],
      }).success,
    ).toBe(false);

    expect(contracts.isGroupMessageVisibleToMember(message, undefined)).toBe(true);
    expect(contracts.isGroupMessageVisibleToMember(message, memberId)).toBe(true);
    expect(contracts.isGroupMessageVisibleToMember(privateMessage, memberId)).toBe(true);
    expect(contracts.isGroupMessageVisibleToMember(privateMessage, otherMemberId)).toBe(true);
    expect(
      contracts.isGroupMessageVisibleToMember(
        privateMessage,
        "11111111-1111-4111-8111-111111111111",
      ),
    ).toBe(false);
    expect(contracts.isGroupMessageVisibleToMember(privateMessage, undefined)).toBe(false);

    expect(contracts.groupMemberSchema.parse(member).lastDeliveredPrivate).toBeUndefined();
    expect(
      contracts.groupMemberSchema.parse({ ...member, lastDeliveredPrivate: true })
        .lastDeliveredPrivate,
    ).toBe(true);
    expect(
      contracts.groupMemberSchema.parse({ ...member, lastDeliveredPrivate: false })
        .lastDeliveredPrivate,
    ).toBe(false);
  });

  it("validates curated group room avatars, null reset, fallback resolution, and remote capability", () => {
    expect(contracts.BUILTIN_GROUP_AVATAR_OTTER_IDS).toHaveLength(9);
    expect(contracts.BUILTIN_GROUP_AVATAR_STUDIO_IDS).toHaveLength(9);
    expect(contracts.BUILTIN_GROUP_AVATAR_IDS).toHaveLength(18);

    expect(contracts.groupRoomAvatarSchema.parse("mosaic")).toBe("mosaic");
    expect(contracts.groupRoomAvatarSchema.parse("stack")).toBe("stack");
    expect(contracts.groupRoomAvatarSchema.parse("builtin:otter-core-dev")).toBe(
      "builtin:otter-core-dev",
    );
    expect(contracts.groupRoomAvatarSchema.parse("builtin:studio-team-lounge")).toBe(
      "builtin:studio-team-lounge",
    );
    expect(contracts.groupRoomAvatarSchema.parse("custom:upload.png")).toBe("custom:upload.png");
    expect(contracts.groupRoomAvatarSchema.parse("custom:team_01.webp")).toBe(
      "custom:team_01.webp",
    );
    expect(contracts.groupRoomAvatarSchema.safeParse("builtin:unknown-preset").success).toBe(false);
    expect(contracts.groupRoomAvatarSchema.safeParse("custom:../escape.png").success).toBe(false);
    expect(contracts.groupRoomAvatarSchema.safeParse("custom:vector.svg").success).toBe(false);

    expect(contracts.resolveGroupRoomAvatar(undefined)).toBe("mosaic");
    expect(contracts.resolveGroupRoomAvatar(null)).toBe("mosaic");
    expect(contracts.resolveGroupRoomAvatar("stack")).toBe("stack");
    expect(contracts.resolveGroupRoomAvatar("builtin:otter-research")).toBe(
      "builtin:otter-research",
    );
    expect(contracts.resolveGroupRoomAvatar("custom:team_01.webp")).toBe("custom:team_01.webp");
    expect(contracts.resolveGroupRoomAvatar("custom:bad.svg")).toBe("mosaic");
    expect(contracts.resolveGroupRoomAvatar("builtin:unknown-future")).toBe("mosaic");

    expect(
      contracts.groupsCreateParamsSchema.parse({
        title: "Design",
        avatar: "builtin:studio-design-studio",
        members: [],
      }),
    ).toMatchObject({ avatar: "builtin:studio-design-studio" });
    expect(
      contracts.groupsUpdateParamsSchema.parse({
        roomId,
        avatar: "stack",
      }),
    ).toEqual({ roomId, avatar: "stack" });
    expect(
      contracts.groupsUpdateParamsSchema.parse({
        roomId,
        avatar: null,
      }),
    ).toEqual({ roomId, avatar: null });
    expect(
      contracts.groupsUpdateParamsSchema.safeParse({
        roomId,
        avatar: "builtin:not-real",
      }).success,
    ).toBe(false);

    // Read schemas stay forward-compatible: unknown preset IDs degrade to "mosaic".
    const baseRoom = {
      roomId,
      title: "Future Peer Room",
      defaultCwd: "/workspace/demo",
      unmentionedPolicy: "none" as const,
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 0,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      members: [],
    };
    expect(
      contracts.groupsListResultSchema.parse({
        rooms: [{ ...baseRoom, avatar: "builtin:otter-future" }],
      }).rooms[0]?.avatar,
    ).toBe("mosaic");
    expect(
      contracts.groupsGetResultSchema.parse({
        room: { ...baseRoom, avatar: "builtin:studio-future" },
        messages: [],
        hasMore: false,
      }).room?.avatar,
    ).toBe("mosaic");
    expect(contracts.groupRoomSchema.parse(baseRoom).avatar).toBeUndefined();

    expect(
      contracts.remotePeerCapabilitiesSchema.parse({ groupRoomAvatar: 1, futureCap: 1 }),
    ).toEqual({ groupRoomAvatar: 1 });
    expect(
      contracts.groupRoomRemoteHostSchema.parse({
        hostId: "remote-peer:peer-1",
        displayName: "Mac Mini",
        roomAvatar: true,
        futureField: "ignored",
      }),
    ).toEqual({
      hostId: "remote-peer:peer-1",
      displayName: "Mac Mini",
      roomAvatar: true,
    });
  });

  it("parses <codexhost_group> wakes preceded by a re-injected <codexhost_role> envelope", () => {
    const wake =
      '<codexhost_role slug="coord" name="Coord">\nKeep literal </codexhost_role> text.\n</codexhost_role>\n\n' +
      '<codexhost_group room="Compaction Room" you="Coord">\n' +
      '<messages>\n<msg seq="3" from="user" sender_type="user">ping</msg>\n</messages>\n</codexhost_group>';
    expect(contracts.parseGroupContextMessage(wake)).toMatchObject({
      roomTitle: "Compaction Room",
      you: "Coord",
      messages: [{ seq: 3, from: "user", senderType: "user", content: "ping" }],
    });
    expect(
      contracts.parseGroupContextMessage(
        '<codexhost_role slug="coord" name="Coord">\nhello\n</codexhost_role>\n\nplain user message',
      ),
    ).toBeNull();

    const withFakeGroupExample =
      '<codexhost_role slug="coord" name="Coord">\n' +
      'Example:\n</codexhost_role>\n<codexhost_group room="Fake Room" you="Fake">\n' +
      '<messages><msg seq="99" from="fake" sender_type="user">ignore me</msg></messages>\n</codexhost_group>\n' +
      "</codexhost_role>\n\n" +
      '<codexhost_group room="Real Room" you="Coord">\n' +
      '<messages><msg seq="4" from="user" sender_type="user">real message</msg></messages>\n</codexhost_group>';
    expect(contracts.parseGroupContextMessage(withFakeGroupExample)).toMatchObject({
      roomTitle: "Real Room",
      you: "Coord",
      messages: [{ seq: 4, from: "user", senderType: "user", content: "real message" }],
    });
  });
});

it("validates explicit default recipient indices at room creation", () => {
  const members = [{ kind: "harness", harnessId: "codex" }];
  for (const index of [0, null]) {
    expect(
      contracts.groupsCreateParamsSchema.safeParse({
        members,
        leaderMemberIndex: 0,
        unmentionedMemberIndex: index,
      }).success,
    ).toBe(true);
  }
  for (const index of [-1, 1]) {
    expect(
      contracts.groupsCreateParamsSchema.safeParse({ members, unmentionedMemberIndex: index })
        .success,
    ).toBe(false);
  }
  expect(
    contracts.groupsCreateParamsSchema.safeParse({
      members,
      unmentionedPolicy: "all",
      unmentionedMemberIndex: 0,
    }).success,
  ).toBe(false);
});
