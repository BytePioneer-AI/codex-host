import { describe, expect, it } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  formatGroupSystemNotice,
  parseRelayLimitSystemNotice,
} from "../src/client/groups/group-system-notice.ts";
import {
  findLatestRelayLimitNotice,
  relayLimitDismissKey,
  resolveActiveRelayLimitPopup,
} from "../src/client/groups/relay-limit-popup.ts";
import groupsEn from "../src/client/groups/locales/en.json";
import groupsZh from "../src/client/groups/locales/zh.json";

const makeT = (dict: Record<string, string>): TranslateNS<"codexhostGroups"> =>
  ((key: string, params?: Record<string, unknown>): string => {
    const template = dict[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/gu, (_m, k: string) => String(params[k] ?? ""));
  }) as unknown as TranslateNS<"codexhostGroups">;

const tZh = makeT(groupsZh as unknown as Record<string, string>);
const tEn = makeT(groupsEn as unknown as Record<string, string>);

const sampleRoom = {
  roomId: "room-notice-1",
  title: "Relay Squad",
  defaultCwd: "/synthetic",
  createdAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-26T00:00:00.000Z",
  lastSeq: 10,
  rosterVersion: 1,
  memoryVersion: 0,
  relayPaused: true,
  maxAgentHops: 10,
  members: [],
} as unknown as GroupRoom;

function sysMsg(
  seq: number,
  content: string,
  systemNotice?: GroupMessage["systemNotice"],
): GroupMessage {
  return {
    roomId: sampleRoom.roomId,
    seq,
    messageId: `msg-${String(seq)}`,
    senderType: "system",
    content,
    mentionedMemberIds: [],
    hopCount: 0,
    ...(systemNotice !== undefined ? { systemNotice } : {}),
    createdAt: "2026-12-26T00:00:00.000Z",
  };
}

describe("formatGroupSystemNotice", () => {
  it("formats structured budget and hop relay_limit notices in zh and en", () => {
    const budgetMsg = sysMsg(
      8,
      "Automatic relay reached the 10-wake limit for this round (9 used, 2 requested). Waiting for human input.",
      { kind: "relay_limit", reason: "budget", limit: 10, used: 9, requested: 2 },
    );
    expect(formatGroupSystemNotice(budgetMsg, sampleRoom, tZh)).toEqual({
      text: "本轮成员互相 @ 已达上限（10 次），本次新增的 2 个 @ 未自动触发。发送消息或重新 @ 成员即可开始下一轮，也可在群设置调高上限。",
      isError: false,
      kind: "relay_limit",
      relayLimit: { reason: "budget", limit: 10, used: 9, requested: 2 },
    });
    expect(formatGroupSystemNotice(budgetMsg, sampleRoom, tEn)).toMatchObject({
      text: "Auto-@ relay reached this round’s limit (10). 2 new @mentions weren’t triggered. Send a message or @mention again to start a new round, or raise the limit in Group settings.",
      isError: false,
      kind: "relay_limit",
    });

    const singularBudget = sysMsg(9, "legacy", {
      kind: "relay_limit",
      reason: "budget",
      limit: 10,
      used: 10,
      requested: 1,
    });
    expect(formatGroupSystemNotice(singularBudget, sampleRoom, tEn).text).toContain(
      "1 new @mention wasn’t triggered.",
    );

    const hopMsg = sysMsg(10, "Automatic relay reached the 6-hop limit. Waiting for human input.", {
      kind: "relay_limit",
      reason: "hop",
      limit: 6,
    });
    expect(formatGroupSystemNotice(hopMsg, sampleRoom, tZh)).toEqual({
      text: "成员连续自动 @ 已达上限（6 轮），本次 @ 未自动触发。发送消息或重新 @ 成员即可继续，也可在群设置调高上限。",
      isError: false,
      kind: "relay_limit",
      relayLimit: { reason: "hop", limit: 6 },
    });
    expect(formatGroupSystemNotice(hopMsg, sampleRoom, tEn).text).toContain("6 turns");

    const singleHopMsg = sysMsg(11, "legacy", { kind: "relay_limit", reason: "hop", limit: 1 });
    expect(formatGroupSystemNotice(singleHopMsg, sampleRoom, tEn).text).toContain("1 turn");
  });

  it("falls back to regex parsing for legacy wake-limit, hop-limit, and member-reply-failed notices", () => {
    const legacyWake = sysMsg(
      5,
      "Automatic relay reached the 10-wake limit for this round (9 used, 2 requested). Waiting for human input.",
    );
    expect(formatGroupSystemNotice(legacyWake, sampleRoom, tZh)).toEqual({
      text: "本轮成员互相 @ 已达上限（10 次），本次新增的 2 个 @ 未自动触发。发送消息或重新 @ 成员即可开始下一轮，也可在群设置调高上限。",
      isError: false,
      kind: "relay_limit",
      relayLimit: { reason: "budget", limit: 10, used: 9, requested: 2 },
    });
    expect(parseRelayLimitSystemNotice(legacyWake)).toEqual({
      reason: "budget",
      limit: 10,
      used: 9,
      requested: 2,
    });

    const legacyHop = sysMsg(
      6,
      "Automatic relay reached the 4-hop limit. Waiting for human input.",
    );
    expect(formatGroupSystemNotice(legacyHop, sampleRoom, tZh)).toEqual({
      text: "成员连续自动 @ 已达上限（4 轮），本次 @ 未自动触发。发送消息或重新 @ 成员即可继续，也可在群设置调高上限。",
      isError: false,
      kind: "relay_limit",
      relayLimit: { reason: "hop", limit: 4 },
    });

    const legacyFailReason = sysMsg(7, "Alpha failed to reply: Rate limit exceeded: HTTP 429");
    expect(formatGroupSystemNotice(legacyFailReason, sampleRoom, tZh)).toEqual({
      text: "「Alpha」未能回复：Rate limit exceeded: HTTP 429",
      isError: true,
      kind: "error",
    });
    expect(formatGroupSystemNotice(legacyFailReason, sampleRoom, tEn)).toEqual({
      text: "Alpha couldn’t reply: Rate limit exceeded: HTTP 429",
      isError: true,
      kind: "error",
    });

    const legacyFailBare = sysMsg(8, "Alpha failed to reply.");
    expect(formatGroupSystemNotice(legacyFailBare, sampleRoom, tZh)).toEqual({
      text: "「Alpha」未能回复。",
      isError: true,
      kind: "error",
    });
    expect(formatGroupSystemNotice(legacyFailBare, sampleRoom, tEn)).toEqual({
      text: "Alpha couldn’t reply.",
      isError: true,
      kind: "error",
    });
  });

  it("formats structured member_reply_failed notices and preserves remote-offline specialization", () => {
    const structuredFail = sysMsg(12, "Alpha failed to reply: Model unavailable", {
      kind: "member_reply_failed",
      memberName: "Alpha",
      reason: "Model unavailable",
    });
    expect(formatGroupSystemNotice(structuredFail, sampleRoom, tZh)).toEqual({
      text: "「Alpha」未能回复：Model unavailable",
      isError: true,
      kind: "error",
    });

    const structuredBare = sysMsg(13, "Alpha failed to reply.", {
      kind: "member_reply_failed",
      memberName: "Alpha",
    });
    expect(formatGroupSystemNotice(structuredBare, sampleRoom, tZh)).toEqual({
      text: "「Alpha」未能回复。",
      isError: true,
      kind: "error",
    });

    const structuredRemoteOffline = sysMsg(
      14,
      "Ops Bot failed to reply: Remote peer 'remote-peer:worker-b' is offline.",
      {
        kind: "member_reply_failed",
        memberName: "Ops Bot",
        reason: "Remote peer 'remote-peer:worker-b' is offline.",
      },
    );
    const formatted = formatGroupSystemNotice(
      structuredRemoteOffline,
      sampleRoom,
      tZh,
      undefined,
      new Map([["remote-peer:worker-b", { displayName: "Linux Worker B" }]]),
    );
    expect(formatted.isError).toBe(true);
    expect(formatted.kind).toBe("error");
    expect(formatted.text).toContain("Linux Worker B");
    expect(formatted.text).not.toContain("remote-peer:");
  });
});

describe("relay-limit popup state helpers", () => {
  it("opens automatically on paused room with undismissed limit notice and respects seq dismissal", () => {
    const firstLimit = sysMsg(
      5,
      "Automatic relay reached the 10-hop limit. Waiting for human input.",
      {
        kind: "relay_limit",
        reason: "hop",
        limit: 10,
      },
    );
    const secondLimit = sysMsg(
      9,
      "Automatic relay reached the 10-wake limit for this round (9 used, 2 requested). Waiting for human input.",
      { kind: "relay_limit", reason: "budget", limit: 10, used: 9, requested: 2 },
    );
    const latest = findLatestRelayLimitNotice([firstLimit, secondLimit]);
    expect(latest).toEqual({
      seq: 9,
      info: { reason: "budget", limit: 10, used: 9, requested: 2 },
    });

    expect(
      resolveActiveRelayLimitPopup({
        room: { roomId: sampleRoom.roomId, relayPaused: true },
        latestNotice: latest,
        dismissedKeys: new Set(),
        manual: null,
      }),
    ).toEqual({ open: true, seq: 9, info: latest!.info });

    const dismissed = new Set([relayLimitDismissKey(sampleRoom.roomId, 9)]);
    expect(
      resolveActiveRelayLimitPopup({
        room: { roomId: sampleRoom.roomId, relayPaused: true },
        latestNotice: latest,
        dismissedKeys: dismissed,
        manual: null,
      }),
    ).toEqual({ open: false, seq: null, info: null });

    // Manual reopen works even after dismissal or when relayPaused is false.
    expect(
      resolveActiveRelayLimitPopup({
        room: { roomId: sampleRoom.roomId, relayPaused: false },
        latestNotice: latest,
        dismissedKeys: dismissed,
        manual: { roomId: sampleRoom.roomId, seq: 5, info: { reason: "hop", limit: 10 } },
      }),
    ).toEqual({ open: true, seq: 5, info: { reason: "hop", limit: 10 } });

    // Manual popup for another room stays closed in the active room.
    expect(
      resolveActiveRelayLimitPopup({
        room: { roomId: "other-room", relayPaused: false },
        latestNotice: null,
        dismissedKeys: dismissed,
        manual: { roomId: sampleRoom.roomId, seq: 5, info: { reason: "hop", limit: 10 } },
      }),
    ).toEqual({ open: false, seq: null, info: null });

    // A public user message starts a new round, so an earlier relay_limit notice does not auto-open.
    const nextRoundUserMsg: GroupMessage = {
      roomId: sampleRoom.roomId,
      seq: 10,
      messageId: "msg-10",
      senderType: "user",
      content: "Continue with @Alpha",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-12-26T00:01:00.000Z",
    };
    expect(findLatestRelayLimitNotice([firstLimit, secondLimit, nextRoundUserMsg])).toBeNull();
  });
});
