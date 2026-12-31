import { describe, expect, it, vi } from "vitest";
import type { GroupMember, GroupMessage } from "@codexhost/shared-contracts";
import type {
  AssistantLiveChunkEvent,
  ISessions,
  SessionEventLikeEntry,
  SessionEventSource,
  SessionEventWindow,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  AssistantMessage,
  LlmAttemptId,
  MessageId,
  StreamChunk,
  ToolCallId,
  ToolResultMessage,
} from "@deepseek-ai/dsh-llm";
import { SessionId, type SessionEvent, type SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  deriveLiveActivityFromEvents,
  formatLiveActivityPhrase,
  formatLiveProgressOffset,
  formatLiveProgressPreview,
  formatWorkDuration,
  isNoReplyMarker,
  isSameLiveActivity,
  LiveActivityTracker,
  shouldPromoteStreamingReply,
} from "../src/client/groups/live-activity.ts";
import {
  GroupLiveObserver,
  MAX_GROUP_LIVE_RETAINS,
  inspectSessionLatestTurn,
} from "../src/client/groups/live-observer.ts";
import groupsEn from "../src/client/groups/locales/en.json";
import groupsZh from "../src/client/groups/locales/zh.json";
import { type GroupsLocaleKey } from "../src/client/groups/locales.ts";

let nextSeq = 1;

function durable<T extends SessionEvent["type"]>(
  type: T,
  data: Extract<SessionEvent, { type: T }>["data"],
  time = 10_000,
): SessionEventLikeEntry {
  const seq = nextSeq++ as SessionSeq;
  return {
    type: "event",
    event: { seq, time, type, data } as SessionEvent,
  };
}

function liveChunk(
  chunk: StreamChunk,
  opts: { attemptId?: string; turn?: number; step?: number; time?: number } = {},
): SessionEventLikeEntry {
  const seq = nextSeq++;
  const event: AssistantLiveChunkEvent = {
    type: "assistant/live-chunk",
    seq,
    order: seq,
    time: opts.time ?? 10_500,
    data: {
      attemptId: (opts.attemptId ?? "attempt-1") as LlmAttemptId,
      turn: opts.turn ?? 1,
      step: opts.step ?? 1,
      chunk,
    },
  };
  return { type: "transient", event };
}

function assistantMsg(content: AssistantMessage["content"], step = 1): SessionEventLikeEntry {
  return durable("assistant/message", {
    turn: 1,
    step,
    message: {
      id: `msg-${String(nextSeq)}` as MessageId,
      role: "assistant",
      content,
      source: { kind: "model", provider: "test", model: "test" },
    },
    stream: [],
  });
}

function toolCall(
  callId: string,
  name: string,
  args: Record<string, unknown> | string,
): SessionEventLikeEntry {
  return durable("tool/call", {
    turn: 1,
    step: 1,
    callId: callId as ToolCallId,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  });
}

function toolResult(callId: string): SessionEventLikeEntry {
  const message: ToolResultMessage = {
    id: `res-${String(nextSeq)}` as MessageId,
    role: "tool",
    toolCallId: callId as ToolCallId,
    content: [{ type: "text", text: "ok" }],
    source: { kind: "tool", toolName: "tool" },
  };
  return durable("tool/result", { turn: 1, step: 1, message });
}

function makeTranslator(dict: Record<GroupsLocaleKey, string>): TranslateNS<"codexhostGroups"> {
  return ((key: GroupsLocaleKey, params?: Record<string, string>) => {
    let text = dict[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, v);
      }
    }
    return text;
  }) as unknown as TranslateNS<"codexhostGroups">;
}

function makeMember(memberId: string, threadId: string, displayName = memberId): GroupMember {
  return {
    memberId,
    threadId,
    handle: memberId,
    displayName,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    createdAt: "2026-06-01T10:00:00.000Z",
  };
}

function makeAgentMessage(memberId: string, seq: number, content: string): GroupMessage {
  return {
    roomId: "room-1",
    seq,
    messageId: `gm-${String(seq)}`,
    senderType: "agent",
    senderMemberId: memberId,
    senderHandle: memberId,
    senderName: memberId,
    senderThreadId: `thread-${memberId}`,
    content,
    mentionedMemberIds: [],
    hopCount: 0,
    durationMs: 12_400,
    createdAt: "2026-06-01T10:01:00.000Z",
  };
}

describe("formatWorkDuration", () => {
  it("formats sub-second, seconds, minutes, hours, and clamps invalid inputs", () => {
    expect(formatWorkDuration(-500)).toBe("<1s");
    expect(formatWorkDuration(Number.NaN)).toBe("<1s");
    expect(formatWorkDuration(0)).toBe("<1s");
    expect(formatWorkDuration(999)).toBe("<1s");
    expect(formatWorkDuration(1_000)).toBe("1s");
    expect(formatWorkDuration(18_400, "zh")).toBe("18s");
    expect(formatWorkDuration(60_000, "en")).toBe("1m");
    expect(formatWorkDuration(72_900, "zh")).toBe("1m 12s");
    expect(formatWorkDuration(3_600_000)).toBe("1h");
    expect(formatWorkDuration(3_900_000)).toBe("1h 5m");
  });
});

describe("deriveLiveActivityFromEvents", () => {
  const tZh = makeTranslator(groupsZh);
  const tEn = makeTranslator(groupsEn);

  it("returns starting phase when no events exist yet", () => {
    const activity = deriveLiveActivityFromEvents([], undefined, 5_000);
    expect(activity).toEqual({
      phase: "starting",
      startedAtMs: 5_000,
      turnClosed: false,
    });
    expect(formatLiveActivityPhrase(activity!, tZh)).toBe("正在思考…");
    expect(formatLiveActivityPhrase(activity!, tEn)).toBe("Thinking…");
  });

  it("extracts concise reasoning headline and falls back when empty after stripping asterisks", () => {
    const withHeadline = deriveLiveActivityFromEvents(
      [
        durable("turn/start", { turn: 1 }, 20_000),
        liveChunk({
          type: "reasoning-delta",
          index: 0,
          text: "**核对路由边界**\n检查 GroupTimeline 与 GroupChatPage 的协作。",
        }),
      ],
      undefined,
      1_000,
    );
    expect(withHeadline).toMatchObject({
      phase: "thinking",
      startedAtMs: 20_000,
      reasoningHeadline: "核对路由边界",
      turnClosed: false,
    });
    expect(formatLiveActivityPhrase(withHeadline!, tZh)).toBe("思考：核对路由边界");
    expect(formatLiveActivityPhrase(withHeadline!, tEn)).toBe("Thinking: 核对路由边界");

    const blankStars = deriveLiveActivityFromEvents(
      [
        durable("turn/start", { turn: 1 }, 20_000),
        liveChunk({ type: "reasoning-delta", index: 0, text: "  ****  " }),
      ],
      undefined,
      1_000,
    );
    expect(blankStars).toMatchObject({
      phase: "thinking",
    });
    expect(blankStars?.reasoningHeadline).toBeUndefined();
    expect(formatLiveActivityPhrase(blankStars!, tZh)).toBe("正在思考…");
  });

  it("classifies tool calls with basename, query, and truncated command targets", () => {
    const cases: Array<{
      readonly name: string;
      readonly args: Record<string, unknown>;
      readonly zh: string;
      readonly en: string;
    }> = [
      {
        name: "read",
        args: { file_path: "/repo/apps/web-ui/src/groups/GroupComposer.tsx" },
        zh: "正在读取 GroupComposer.tsx",
        en: "Reading GroupComposer.tsx",
      },
      {
        name: "read_image",
        args: { file_path: "/tmp/shot.png" },
        zh: "正在查看图片",
        en: "Viewing image",
      },
      {
        name: "grep",
        args: { pattern: "deriveRoomNeedsYou" },
        zh: "正在搜索 deriveRoomNeedsYou",
        en: "Searching deriveRoomNeedsYou",
      },
      {
        name: "workspace_inspect",
        args: { query: "group-chat" },
        zh: "正在搜索 group-chat",
        en: "Searching group-chat",
      },
      {
        name: "edit",
        args: { path: "C:\\workspace\\src\\GroupTimeline.tsx" },
        zh: "正在编辑 GroupTimeline.tsx",
        en: "Editing GroupTimeline.tsx",
      },
      {
        name: "apply_patch",
        args: {
          patch: "*** Begin Patch\n*** Update File: packages/host-runtime/src/group-room-host.ts\n",
        },
        zh: "正在编辑 group-room-host.ts",
        en: "Editing group-room-host.ts",
      },
      {
        name: "bash",
        args: {
          command:
            "vitest run --config tests/vitest.config.js packages/host-runtime/test/group-room-host.test.ts",
        },
        zh: "正在运行 vitest run --config tests/vitest.co…",
        en: "Running vitest run --config tests/vitest.co…",
      },
      {
        name: "web_search",
        args: { query: "vitest timers" },
        zh: "正在联网查询",
        en: "Searching web",
      },
      {
        name: "subagent_spawn",
        args: { task: "audit" },
        zh: "正在委派子任务",
        en: "Running subagent",
      },
      {
        name: "todo_write",
        args: { todos: [] },
        zh: "正在更新计划",
        en: "Updating plan",
      },
      {
        name: "mcp_github_get_pr",
        args: { pr: 42 },
        zh: "正在调用 mcp_github_get_pr",
        en: "Running mcp_github_get_pr",
      },
    ];

    for (const tc of cases) {
      const activity = deriveLiveActivityFromEvents(
        [durable("turn/start", { turn: 1 }, 30_000), toolCall("c1", tc.name, tc.args)],
        undefined,
        1_000,
      );
      expect(activity?.phase).toBe("tool");
      expect(formatLiveActivityPhrase(activity!, tZh)).toBe(tc.zh);
      expect(formatLiveActivityPhrase(activity!, tEn)).toBe(tc.en);
    }
  });

  it("switches back to thinking once active tool calls receive their tool/result", () => {
    const entries: SessionEventLikeEntry[] = [
      durable("turn/start", { turn: 1 }, 40_000),
      toolCall("c1", "read", { file_path: "/repo/a.ts" }),
      toolResult("c1"),
    ];
    const activity = deriveLiveActivityFromEvents(entries, undefined, 1_000);
    expect(activity).toEqual({
      phase: "thinking",
      startedAtMs: 40_000,
      turnClosed: false,
    });
  });

  it("streams assistant text and falls back to tool progress if a tool interrupts transitional prose", () => {
    const base: SessionEventLikeEntry[] = [
      durable("turn/start", { turn: 1 }, 50_000),
      liveChunk({ type: "text-delta", index: 0, text: "我先核对一下" }),
      liveChunk({ type: "text-delta", index: 0, text: "发版检查清单。" }),
    ];

    const streaming = deriveLiveActivityFromEvents(base, undefined, 1_000);
    expect(streaming).toEqual({
      phase: "streaming",
      startedAtMs: 50_000,
      streamingText: "我先核对一下发版检查清单。",
      turnClosed: false,
    });

    // Once a tool call starts, phase switches to tool while archiving transitional prose into progressUpdates.
    const interrupted = deriveLiveActivityFromEvents(
      [
        ...base,
        liveChunk({
          type: "tool-call-delta",
          index: 1,
          id: "c2" as ToolCallId,
          name: "read",
          argumentsDelta: '{"file_path":"/repo/RELEASE.md"}',
        }),
      ],
      undefined,
      1_000,
    );
    expect(interrupted).toMatchObject({
      phase: "tool",
      toolCategory: "read",
      toolTarget: "RELEASE.md",
      progressUpdates: [{ text: "我先核对一下发版检查清单。" }],
    });

    // After tool finishes, step 2 settled assistant/message streams while retaining step 1 progress.
    const afterTool = deriveLiveActivityFromEvents(
      [
        ...base,
        toolCall("c2", "read", { file_path: "/repo/RELEASE.md" }),
        toolResult("c2"),
        assistantMsg([{ type: "text", text: "发版清单全部核对通过。" }], 2),
      ],
      undefined,
      1_000,
    );
    expect(afterTool).toEqual({
      phase: "streaming",
      startedAtMs: 50_000,
      streamingText: "发版清单全部核对通过。",
      progressUpdates: [{ id: "p-1", text: "我先核对一下发版检查清单。", timestampMs: 10_500 }],
      turnClosed: false,
    });
  });

  it("retains multi-step mid-turn progress across tool calls and step/start transitions with capping", () => {
    const tracker = new LiveActivityTracker();
    tracker.applyEntry(durable("turn/start", { turn: 1 }, 100_000));
    tracker.applyEntry(
      liveChunk(
        { type: "text-delta", index: 0, text: "先排查路由边界。" },
        { time: 101_000, step: 1 },
      ),
    );
    tracker.applyEntry(
      liveChunk(
        {
          type: "tool-call-delta",
          index: 1,
          id: "c-step1" as ToolCallId,
          name: "read",
          argumentsDelta: '{"file_path":"/repo/route.ts"}',
        },
        { time: 102_000, step: 1 },
      ),
    );
    expect(tracker.derive(undefined, 1_000)).toMatchObject({
      phase: "tool",
      progressUpdates: [{ text: "先排查路由边界。", timestampMs: 101_000 }],
    });

    tracker.applyEntry(toolResult("c-step1"));
    // Step 2: assistant/message without tool calls, followed by step/start -> archives settledText.
    tracker.applyEntry(durable("step/start", { turn: 1, step: 2 }, 105_000));
    tracker.applyEntry(
      durable(
        "assistant/message",
        {
          turn: 1,
          step: 2,
          message: {
            id: "msg-s2" as MessageId,
            role: "assistant",
            content: [{ type: "text", text: "已定位问题，准备执行构建验证。" }],
            source: { kind: "model", provider: "test", model: "test" },
          },
          stream: [],
        },
        106_000,
      ),
    );
    tracker.applyEntry(durable("step/start", { turn: 1, step: 3 }, 107_000));
    const afterStep3Start = tracker.derive(undefined, 1_000);
    expect(afterStep3Start?.phase).toBe("thinking");
    expect(afterStep3Start?.progressUpdates).toEqual([
      { id: "p-1", text: "先排查路由边界。", timestampMs: 101_000 },
      { id: "p-2", text: "已定位问题，准备执行构建验证。", timestampMs: 106_000 },
    ]);

    // Verify 20-item sliding window cap and single-entry truncation cap.
    const capTracker = new LiveActivityTracker();
    capTracker.applyEntry(durable("turn/start", { turn: 1 }, 200_000));
    for (let i = 1; i <= 25; i += 1) {
      const text = i === 25 ? `step-25:${"x".repeat(4_500)}` : `step-${String(i)}`;
      capTracker.applyEntry(
        durable(
          "assistant/message",
          {
            turn: 1,
            step: i,
            message: {
              id: `msg-cap-${String(i)}` as MessageId,
              role: "assistant",
              content: [
                { type: "text", text },
                {
                  type: "tool-call",
                  id: `c-cap-${String(i)}` as ToolCallId,
                  name: "read",
                  arguments: "{}",
                },
              ],
              source: { kind: "model", provider: "test", model: "test" },
            },
            stream: [],
          },
          200_000 + i * 1_000,
        ),
      );
      capTracker.applyEntry(toolResult(`c-cap-${String(i)}`));
    }
    const capped = capTracker.derive(undefined, 1_000);
    expect(capped?.progressUpdates).toHaveLength(20);
    expect(capped?.progressUpdates?.[0]?.text).toBe("step-6");
    expect(capped?.progressUpdates?.[19]?.text.length).toBeLessThanOrEqual(4_000);
    expect(capped?.progressUpdates?.[19]?.text.endsWith("…")).toBe(true);
  });

  it("filters [[NO_REPLY]] markers from streamingText, progressUpdates, and closedTurnStreaming", () => {
    const markers = [
      "[[NO_REPLY]]",
      "  [[NO_REPLY]]\n",
      "`[[NO_REPLY]]`",
      "```\n[[NO_REPLY]]\n```",
      "```text\n[[NO_REPLY]].\n```",
      "**[[NO_REPLY]]**!",
    ];
    for (const marker of markers) {
      expect(isNoReplyMarker(marker)).toBe(true);
    }
    expect(isNoReplyMarker("正在检查，稍后同步")).toBe(false);
    expect(isNoReplyMarker("已处理完毕。\n[[NO_REPLY]]")).toBe(false);

    const tracker = new LiveActivityTracker();
    tracker.applyEntry(durable("turn/start", { turn: 1 }, 300_000));
    tracker.applyEntry(liveChunk({ type: "text-delta", index: 0, text: "  `[[NO_REPLY]]`  " }));
    expect(tracker.derive(undefined, 1_000)).toMatchObject({
      phase: "thinking",
    });
    expect(tracker.derive(undefined, 1_000)?.streamingText).toBeUndefined();

    // Tool call following [[NO_REPLY]] must NOT archive it as a progress update.
    tracker.applyEntry(
      liveChunk({
        type: "tool-call-delta",
        index: 1,
        id: "c-nr" as ToolCallId,
        name: "read",
        argumentsDelta: '{"file_path":"/repo/a.ts"}',
      }),
    );
    expect(tracker.derive(undefined, 1_000)?.progressUpdates).toBeUndefined();

    // Settled assistant/message with fenced [[NO_REPLY]] + tool-call is also ignored.
    tracker.applyEntry(
      assistantMsg([
        { type: "text", text: "```\n[[NO_REPLY]]\n```" },
        {
          type: "tool-call",
          id: "c-nr" as ToolCallId,
          name: "read",
          arguments: '{"file_path":"/repo/a.ts"}',
        },
      ]),
    );
    expect(tracker.derive(undefined, 1_000)?.progressUpdates).toBeUndefined();

    // Closing a turn whose final output is only [[NO_REPLY]] must NOT create a closedTurnStreaming snapshot.
    tracker.applyEntry(toolResult("c-nr"));
    tracker.applyEntry(assistantMsg([{ type: "text", text: "[[NO_REPLY]]" }], 2));
    expect(tracker.derive(undefined, 1_000)?.phase).toBe("thinking");
    tracker.applyEntry(durable("turn/end", { turn: 1, reason: "completed" }, 305_000));
    expect(tracker.getClosedTurnStreamingSnapshot()).toBeNull();
  });

  it("deduplicates and updates in-place when streaming draft before tool-call settles via assistant/message", () => {
    const tracker = new LiveActivityTracker();
    tracker.applyEntry(durable("turn/start", { turn: 1 }, 400_000));
    tracker.applyEntry(
      liveChunk(
        { type: "text-delta", index: 0, text: "先看下 live-activity.ts" },
        { attemptId: "att-1", step: 1, time: 401_000 },
      ),
    );
    tracker.applyEntry(
      liveChunk(
        {
          type: "tool-call-delta",
          index: 1,
          id: "c-dedup" as ToolCallId,
          name: "read",
          argumentsDelta: '{"file_path":"/repo/live-activity.ts"}',
        },
        { attemptId: "att-1", step: 1, time: 401_500 },
      ),
    );
    const draftId = tracker.derive(undefined, 1_000)?.progressUpdates?.[0]?.id;
    expect(draftId).toBeDefined();

    // Settled assistant/message for the same step updates the draft in place without duplicating.
    tracker.settleAssistant(
      "att-1",
      durable(
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "msg-dedup" as MessageId,
            role: "assistant",
            content: [
              { type: "text", text: "先看下 live-activity.ts 的事件归档逻辑。" },
              {
                type: "tool-call",
                id: "c-dedup" as ToolCallId,
                name: "read",
                arguments: '{"file_path":"/repo/live-activity.ts"}',
              },
            ],
            source: { kind: "model", provider: "test", model: "test" },
          },
          stream: [],
        },
        402_000,
      ),
    );

    const afterSettle = tracker.derive(undefined, 1_000);
    expect(afterSettle?.progressUpdates).toEqual([
      {
        id: draftId,
        text: "先看下 live-activity.ts 的事件归档逻辑。",
        timestampMs: 401_000,
      },
    ]);
  });

  it("clears progressUpdates on a new turn while preserving closedTurnStreaming across turn/end", () => {
    const tracker = new LiveActivityTracker();
    tracker.applyEntry(durable("turn/start", { turn: 1 }, 500_000));
    tracker.applyEntry(
      assistantMsg([
        { type: "text", text: "第一轮中间进展" },
        {
          type: "tool-call",
          id: "c-t1" as ToolCallId,
          name: "bash",
          arguments: '{"command":"npm test"}',
        },
      ]),
    );
    tracker.applyEntry(toolResult("c-t1"));
    tracker.applyEntry(assistantMsg([{ type: "text", text: "第一轮最终答复" }], 2));
    expect(tracker.derive(undefined, 1_000)).toMatchObject({
      phase: "streaming",
      streamingText: "第一轮最终答复",
      progressUpdates: [{ text: "第一轮中间进展" }],
    });

    tracker.applyEntry(durable("turn/end", { turn: 1, reason: "completed" }, 510_000));
    expect(tracker.getClosedTurnStreamingSnapshot()).toMatchObject({
      startedAtMs: 500_000,
      streamingText: "第一轮最终答复",
    });

    tracker.applyEntry(durable("turn/start", { turn: 2 }, 520_000));
    expect(tracker.getClosedTurnStreamingSnapshot()).toBeNull();
    expect(tracker.derive(undefined, 1_000)).toEqual({
      phase: "starting",
      startedAtMs: 520_000,
      turnClosed: false,
    });
  });

  it("compares progressUpdates structurally in isSameLiveActivity and formats preview/offset cleanly", () => {
    const base = {
      phase: "tool" as const,
      startedAtMs: 10_000,
      toolCategory: "read" as const,
      toolTarget: "a.ts",
      progressUpdates: [{ id: "p-1", text: "步骤一", timestampMs: 12_000 }],
      turnClosed: false,
    };
    expect(
      isSameLiveActivity(base, {
        ...base,
        progressUpdates: [{ id: "p-1", text: "步骤一", timestampMs: 12_000 }],
      }),
    ).toBe(true);
    expect(
      isSameLiveActivity(base, {
        ...base,
        progressUpdates: [{ id: "p-1", text: "步骤一（更新）", timestampMs: 12_000 }],
      }),
    ).toBe(false);
    expect(
      isSameLiveActivity(base, {
        ...base,
        progressUpdates: [
          { id: "p-1", text: "步骤一", timestampMs: 12_000 },
          { id: "p-2", text: "步骤二", timestampMs: 15_000 },
        ],
      }),
    ).toBe(false);
    expect(isSameLiveActivity(base, { ...base, progressUpdates: undefined })).toBe(false);

    expect(
      formatLiveProgressPreview(
        "### 阶段 1\n已完成 `live_activity.ts` 的**重构**，见 [文档](https://example.com) 并通知 [@Alice](group-member://m-alice)。\n```ts\nconst ok = true;\n```",
      ),
    ).toBe("阶段 1 已完成 live_activity.ts 的重构，见 文档 并通知 @Alice。 const ok = true;");
    expect(formatLiveProgressOffset(10_500, 10_000)).toBe("+0s");
    expect(formatLiveProgressOffset(144_000, 10_000)).toBe("+2m14s");
    expect(formatLiveProgressOffset(undefined, 10_000)).toBeUndefined();
  });

  it("promotes long, multi-paragraph, or structured markdown replies while keeping short remarks compact", () => {
    // Empty and [[NO_REPLY]] markers (including fenced) must never promote.
    expect(shouldPromoteStreamingReply("")).toBe(false);
    expect(shouldPromoteStreamingReply("   \n  ")).toBe(false);
    expect(shouldPromoteStreamingReply("[[NO_REPLY]]")).toBe(false);
    expect(shouldPromoteStreamingReply("```\n[[NO_REPLY]]\n```")).toBe(false);

    // Short 1–2 sentence status remarks stay in the 2-line progress card.
    expect(shouldPromoteStreamingReply("先查一下构建脚本和依赖版本，马上回来。")).toBe(false);
    expect(shouldPromoteStreamingReply("第一步已完成。\n正在检查单测结果。")).toBe(false);
    // Internal group-member:// link syntax must not inflate the 120-char threshold.
    const shortWithMentions =
      "已同步 [@Alice](group-member://member-uuid-1234567890-abcdef) 和 [@Bob](group-member://member-uuid-0987654321-fedcba)，正在跑验证。";
    expect(shortWithMentions.length).toBeGreaterThanOrEqual(120);
    expect(shouldPromoteStreamingReply(shortWithMentions)).toBe(false);

    // Boundary around 120 chars after stripping mention links.
    expect(shouldPromoteStreamingReply("a".repeat(119))).toBe(false);
    expect(shouldPromoteStreamingReply("a".repeat(120))).toBe(true);

    // Blank-line paragraph break or >= 3 non-empty lines promote.
    expect(shouldPromoteStreamingReply("第一段结论。\n\n第二段展开说明。")).toBe(true);
    expect(shouldPromoteStreamingReply("第一行\n第二行\n第三行")).toBe(true);

    // Structured Markdown (headings, fenced code blocks, unordered/ordered lists) promotes.
    expect(shouldPromoteStreamingReply("## 改动说明")).toBe(true);
    expect(shouldPromoteStreamingReply("```ts\nconst ok = true;\n```")).toBe(true);
    expect(shouldPromoteStreamingReply("~~~\nlog\n~~~")).toBe(true);
    expect(shouldPromoteStreamingReply("- 第一项改动")).toBe(true);
    expect(shouldPromoteStreamingReply("1. 第一步验证")).toBe(true);
    expect(shouldPromoteStreamingReply("2) 第二步验证")).toBe(true);
  });

  it("prioritizes needs-you over tool calls and streaming text", () => {
    const entries: SessionEventLikeEntry[] = [
      durable("turn/start", { turn: 1 }, 60_000),
      toolCall("c3", "bash", { command: "rm -rf dist" }),
    ];
    const approval = deriveLiveActivityFromEvents(entries, "approval", 1_000);
    expect(approval).toEqual({
      phase: "needs-you",
      pendingKind: "approval",
      startedAtMs: 60_000,
      turnClosed: false,
    });
    expect(formatLiveActivityPhrase(approval!, tZh)).toBe("等待你的批准");

    const plan = deriveLiveActivityFromEvents(entries, "plan-review", 1_000);
    expect(formatLiveActivityPhrase(plan!, tZh)).toBe("等待确认方案");

    const question = deriveLiveActivityFromEvents(entries, "question", 1_000);
    expect(formatLiveActivityPhrase(question!, tZh)).toBe("等待你的回答");
  });

  it("clears obsolete progressUpdates on mid-turn user steer while ignoring synthetic user/message events", () => {
    const userSteer = (text: string, time: number, kind = "user"): SessionEventLikeEntry =>
      durable(
        "user/message",
        {
          id: `u-${String(nextSeq)}` as MessageId,
          role: "user",
          content: [{ type: "text", text }],
          source: { kind },
        } as unknown as Extract<SessionEvent, { type: "user/message" }>["data"],
        time,
      );

    const beforeSteer: SessionEventLikeEntry[] = [
      durable("turn/start", { turn: 1 }, 10_000),
      userSteer("Initial task", 10_010),
      assistantMsg(
        [
          { type: "text", text: "Earlier progress update before steer" },
          {
            type: "tool-call",
            id: "c1" as ToolCallId,
            name: "bash",
            arguments: '{"command":"run"}',
          },
        ],
        1,
      ),
      toolResult("c1"),
      // Synthetic runtime-context snapshot must NOT clear genuine progress updates.
      userSteer("Current runtime context snapshot", 12_000, "runtime-context"),
      userSteer('{"cardId":"card-1"}', 12_100, "codexhost-ui-card"),
    ];
    const withSynthetic = deriveLiveActivityFromEvents(beforeSteer, undefined, 9_000);
    expect(withSynthetic?.progressUpdates?.map((u) => u.text)).toEqual([
      "Earlier progress update before steer",
    ]);

    // Real mid-turn user steer clears pre-steer progress updates and preserves later ones + active tools.
    const afterSteer: SessionEventLikeEntry[] = [
      ...beforeSteer,
      toolCall("c-inflight", "bash", { command: "long-job" }),
      userSteer("Switch to the updated plan now", 15_000),
    ];
    const rightAfterSteer = deriveLiveActivityFromEvents(afterSteer, undefined, 9_000);
    expect(rightAfterSteer).toMatchObject({
      phase: "tool",
      startedAtMs: 10_000,
      toolTarget: "long-job",
    });
    expect(rightAfterSteer?.progressUpdates).toBeUndefined();

    const withFreshProgress = deriveLiveActivityFromEvents(
      [
        ...afterSteer,
        toolResult("c-inflight"),
        assistantMsg(
          [
            { type: "text", text: "Switched to the updated plan" },
            {
              type: "tool-call",
              id: "c2" as ToolCallId,
              name: "bash",
              arguments: '{"command":"step2"}',
            },
          ],
          2,
        ),
      ],
      undefined,
      9_000,
    );
    expect(withFreshProgress?.progressUpdates?.map((u) => u.text)).toEqual([
      "Switched to the updated plan",
    ]);
  });

  it("clears pre-post progressUpdates when a mid-turn group post CLI tool succeeds for the same room", () => {
    const failedToolResult = (callId: string): SessionEventLikeEntry => {
      const message: ToolResultMessage = {
        id: `res-err-${String(nextSeq)}` as MessageId,
        role: "tool",
        toolCallId: callId as ToolCallId,
        content: [{ type: "text", text: "failed" }],
        isError: true,
        source: { kind: "tool", toolName: "bash" },
      };
      return durable("tool/result", { turn: 1, step: 1, message });
    };

    const base: SessionEventLikeEntry[] = [
      durable("turn/start", { turn: 1 }, 10_000),
      assistantMsg(
        [
          { type: "text", text: "Stale progress before group post" },
          {
            type: "tool-call",
            id: "c-work" as ToolCallId,
            name: "bash",
            arguments: '{"command":"python build.py"}',
          },
        ],
        1,
      ),
      toolResult("c-work"),
    ];

    // Posting to a DIFFERENT room or a failed post must NOT clear room-A's progress.
    const otherRoomOrFailed = deriveLiveActivityFromEvents(
      [
        ...base,
        toolCall("c-other", "bash", {
          command: 'codexhost group post room-OTHER --message "sync"',
        }),
        toolResult("c-other"),
        toolCall("c-fail", "bash", {
          command: 'codexhost group post room-A --message "sync"',
        }),
        failedToolResult("c-fail"),
      ],
      undefined,
      9_000,
      { roomId: "room-A" },
    );
    expect(otherRoomOrFailed?.progressUpdates?.map((u) => u.text)).toEqual([
      "Stale progress before group post",
    ]);

    // Succeeding `group post` for room-A clears pre-post prose (even with identical replay timestamps).
    const afterRoomPost = deriveLiveActivityFromEvents(
      [
        ...base,
        toolCall("c-post", "bash", {
          command:
            '& $env:CODEXHOST_CLI_PATH group post room-A --message "Mid-turn progress update" --format compact',
        }),
        toolResult("c-post"),
        toolCall("c-next", "bash", { command: "python step2.py" }),
      ],
      undefined,
      9_000,
      { roomId: "room-A" },
    );
    expect(afterRoomPost).toMatchObject({
      phase: "tool",
      toolTarget: "python step2.py",
    });
    expect(afterRoomPost?.progressUpdates).toBeUndefined();

    // Fresh progress emitted AFTER the group post appears normally.
    const afterFreshProgress = deriveLiveActivityFromEvents(
      [
        ...base,
        toolCall("c-post", "bash", {
          command:
            '& $env:CODEXHOST_CLI_PATH group post room-A --message "Mid-turn progress update"',
        }),
        toolResult("c-post"),
        assistantMsg(
          [
            { type: "text", text: "Finished step 2, running verification" },
            {
              type: "tool-call",
              id: "c-step2" as ToolCallId,
              name: "bash",
              arguments: '{"command":"verify.py"}',
            },
          ],
          3,
        ),
      ],
      undefined,
      9_000,
      { roomId: "room-A" },
    );
    expect(afterFreshProgress?.progressUpdates?.map((u) => u.text)).toEqual([
      "Finished step 2, running verification",
    ]);
  });

  it("returns null for closed turns (turn/end seen) unless pendingKind overrides", () => {
    const closedEntries: SessionEventLikeEntry[] = [
      durable("turn/start", { turn: 1 }, 70_000),
      assistantMsg([{ type: "text", text: "已完成" }]),
      durable("turn/end", { turn: 1, reason: "completed" }, 75_000),
    ];
    expect(deriveLiveActivityFromEvents(closedEntries, undefined, 1_000)).toBeNull();
    expect(deriveLiveActivityFromEvents(closedEntries, "question", 1_000)).toEqual({
      phase: "needs-you",
      pendingKind: "question",
      startedAtMs: 1_000,
      turnClosed: true,
    });
  });
});

class FakeSessionEventSource implements SessionEventSource {
  private readonly listeners = new Set<() => void>();
  private entries: SessionEventLikeEntry[] = [];
  private revision = 0;

  getSnapshot(): SessionEventWindow {
    return {
      entries: this.entries,
      hasMore: false,
      revision: this.revision,
      change: { kind: "replace", entries: this.entries },
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  append(entry: SessionEventLikeEntry): void {
    this.entries = [...this.entries, entry];
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  replace(entries: readonly SessionEventLikeEntry[]): void {
    this.entries = [...entries];
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }
}

describe("GroupLiveObserver", () => {
  function createFakeSessions() {
    const sources = new Map<string, FakeSessionEventSource>();
    const retained = new Map<string, number>();
    const retainCalls: Array<{ threadId: string; source: string }> = [];
    const releaseCalls: string[] = [];

    const sessions = {
      retain: (target: unknown, options: { source: string }): SessionReference => {
        const threadId = String(target);
        retainCalls.push({ threadId, source: options.source });
        retained.set(threadId, (retained.get(threadId) ?? 0) + 1);
        let eventSource = sources.get(threadId);
        if (!eventSource) {
          eventSource = new FakeSessionEventSource();
          sources.set(threadId, eventSource);
        }
        let released = false;
        const binding = { eventSource } as unknown as SessionReference["binding"];
        return {
          sessionId: SessionId(threadId),
          binding,
          ready: Promise.resolve(binding),
          release: () => {
            if (released) return;
            released = true;
            releaseCalls.push(threadId);
            const next = (retained.get(threadId) ?? 1) - 1;
            if (next <= 0) retained.delete(threadId);
            else retained.set(threadId, next);
          },
          [Symbol.dispose]: () => {},
        };
      },
      retainInfo: (id: SessionId) => ({
        getSnapshot: () => ({
          referenceCount: retained.get(String(id)) ?? 0,
          retainedBy: {},
        }),
        subscribe: () => () => {},
      }),
    } as unknown as ISessions;

    return { sessions, sources, retained, retainCalls, releaseCalls };
  }

  it("holds a finished reply above working members until its persisted GroupMessage arrives", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 10_000,
      });
      const alice = makeMember("m-alice", "thread-alice", "Alice");
      const otherTargets = ["bob", "carol"].map((name) => ({
        member: makeMember(`m-${name}`, `thread-${name}`),
        status: "running" as const,
      }));
      const input = { active: true, roomId: "room-1", messages: [] };
      observer.sync({ ...input, targets: [{ member: alice, status: "running" }, ...otherTargets] });
      expect(fake.retainCalls).toContainEqual({
        threadId: "thread-alice",
        source: "groupLivePreview",
      });

      const source = fake.sources.get("thread-alice")!;
      source.append(durable("turn/start", { turn: 1 }, 10_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "检查完毕，可以发版。" }));

      const memberOrder = () => observer.getSnapshot().entries.map((e) => e.member.memberId);
      expect(memberOrder()).toEqual(["m-alice", "m-bob", "m-carol"]);
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "检查完毕，可以发版。",
      });

      // Turn closes before GroupMessage arrives -> stays at the top during grace.
      source.append(durable("turn/end", { turn: 1, reason: "completed" }, 12_000));
      observer.sync({ ...input, targets: otherTargets });
      expect(memberOrder()).toEqual(["m-alice", "m-bob", "m-carol"]);
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        streamingText: "检查完毕，可以发版。",
      });

      // Persisted GroupMessage arrives -> immediately removes grace entry and releases retain.
      observer.sync({
        ...input,
        targets: otherTargets,
        messages: [makeAgentMessage("m-alice", 2, "检查完毕，可以发版。")],
      });
      expect(memberOrder()).toEqual(["m-bob", "m-carol"]);
      expect(fake.retained.has("thread-alice")).toBe(false);
      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps active members in stable roster order across streaming/tool switches while floating finished grace replies to the top", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, { throttleMs: 0 });
      const targets = ["m1", "m2", "m3"].map((id) => ({
        member: makeMember(id, `thread-${id}`),
        status: "running" as const,
      }));
      const input = { active: true, roomId: "room-1", targets, messages: [] };
      observer.sync(input);
      for (const source of fake.sources.values()) {
        source.append(durable("turn/start", { turn: 1 }));
      }

      fake.sources
        .get("thread-m1")!
        .append(liveChunk({ type: "reasoning-delta", index: 0, text: "Still thinking" }));
      const thirdSource = fake.sources.get("thread-m3")!;
      thirdSource.append(liveChunk({ type: "text-delta", index: 0, text: "Third replies first" }));
      vi.advanceTimersByTime(1);
      const secondSource = fake.sources.get("thread-m2")!;
      secondSource.append(liveChunk({ type: "text-delta", index: 0, text: "Second replies next" }));
      thirdSource.append(liveChunk({ type: "text-delta", index: 0, text: "." }));
      observer.sync(input);

      const liveOrder = () =>
        observer
          .getSnapshot()
          .entries.map(({ member, activity, inGracePeriod }) => [
            member.memberId,
            activity.phase,
            inGracePeriod,
          ]);
      expect(liveOrder()).toEqual([
        ["m1", "thinking", false],
        ["m2", "streaming", false],
        ["m3", "streaming", false],
      ]);

      // Toggling m2 between streaming and tool must NOT bounce row positions.
      secondSource.append(toolCall("c-m2", "read", { file_path: "/repo/a.ts" }));
      expect(liveOrder()).toEqual([
        ["m1", "thinking", false],
        ["m2", "tool", false],
        ["m3", "streaming", false],
      ]);
      secondSource.append(toolResult("c-m2"));
      secondSource.append(liveChunk({ type: "text-delta", index: 0, text: "Resumed" }));
      expect(liveOrder()).toEqual([
        ["m1", "thinking", false],
        ["m2", "streaming", false],
        ["m3", "streaming", false],
      ]);

      // Once m3 finishes and enters grace, it floats above active working cards next to persisted messages.
      thirdSource.append(durable("turn/end", { turn: 1, reason: "completed" }));
      const remainingTargets = targets.filter(({ member }) => member.memberId !== "m3");
      observer.sync({ ...input, targets: remainingTargets });
      expect(liveOrder()).toEqual([
        ["m3", "streaming", true],
        ["m1", "thinking", false],
        ["m2", "streaming", false],
      ]);

      observer.sync({
        ...input,
        targets: remainingTargets,
        messages: [makeAgentMessage("m3", 2, "Third replies first.")],
      });
      expect(liveOrder()).toEqual([
        ["m1", "thinking", false],
        ["m2", "streaming", false],
      ]);
      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps concurrent retains and releases immediately on panel exit, room switch, and grace timeout", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        maxRetains: 2,
        graceMs: 1_000,
        throttleMs: 0,
        now: () => 20_000,
      });
      const m1 = makeMember("m1", "t1");
      const m2 = makeMember("m2", "t2");
      const m3 = makeMember("m3", "t3");

      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [
          { member: m1, status: "running" },
          { member: m2, status: "running" },
          { member: m3, status: "running" },
        ],
        messages: [],
      });
      expect(fake.retained.size).toBe(2);
      expect(observer.getSnapshot().entries).toHaveLength(3);

      // Panel becomes inactive -> immediate release of all retains.
      observer.sync({
        active: false,
        roomId: "room-1",
        targets: [{ member: m1, status: "running" }],
        messages: [],
      });
      expect(fake.retained.size).toBe(0);
      expect(observer.getSnapshot().entries).toHaveLength(0);

      // Re-activate, stream, close, and let grace timeout expire without persisted message.
      observer.sync({
        active: true,
        roomId: "room-2",
        targets: [{ member: m1, status: "running" }],
        messages: [],
      });
      const source = fake.sources.get("t1")!;
      source.replace([
        durable("turn/start", { turn: 1 }, 20_000),
        liveChunk({ type: "text-delta", index: 0, text: "临时回复" }),
      ]);
      observer.sync({ active: true, roomId: "room-2", targets: [], messages: [] });
      expect(observer.getSnapshot().entries).toHaveLength(1);
      // SessionReference is released as soon as the member stops running; a late reset on the
      // underlying eventSource must not cancel the grace window or revert it to "starting".
      expect(fake.retained.size).toBe(0);
      source.replace([]);
      expect(observer.getSnapshot().entries[0]?.activity.phase).toBe("streaming");
      vi.advanceTimersByTime(1_000);
      expect(observer.getSnapshot().entries).toHaveLength(0);
      expect(fake.retained.size).toBe(0);
      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bypasses post-turn streaming grace when suppressGrace is triggered before or during grace", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 30_000,
      });
      const alice = makeMember("m-alice", "t-alice");
      const bob = makeMember("m-bob", "t-bob");

      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [
          { member: alice, status: "running" },
          { member: bob, status: "running" },
        ],
        messages: [],
      });
      fake.sources
        .get("t-alice")!
        .replace([
          durable("turn/start", { turn: 1 }, 30_000),
          liveChunk({ type: "text-delta", index: 0, text: "partial alice" }),
        ]);
      fake.sources
        .get("t-bob")!
        .replace([
          durable("turn/start", { turn: 1 }, 30_000),
          liveChunk({ type: "text-delta", index: 0, text: "partial bob" }),
        ]);

      // Case 1: suppressGrace called before sessionStatus drops -> removes immediately on idle without grace.
      observer.suppressGrace("m-alice");
      fake.sources
        .get("t-alice")!
        .append(durable("turn/end", { turn: 1, reason: "cancelled" }, 31_000));
      // Still active briefly: holds current view instead of flashing back to "starting".
      expect(
        observer.getSnapshot().entries.find((e) => e.member.memberId === "m-alice")?.activity.phase,
      ).toBe("streaming");
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: bob, status: "running" }],
        messages: [],
      });
      expect(observer.getSnapshot().entries.map((e) => e.member.memberId)).toEqual(["m-bob"]);
      expect(fake.retained.has("t-alice")).toBe(false);

      // Case 2: Bob already entered grace before cancel() resolved -> suppressGrace removes immediately.
      observer.sync({ active: true, roomId: "room-1", targets: [], messages: [] });
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);
      observer.suppressGrace("m-bob");
      expect(observer.getSnapshot().entries).toHaveLength(0);
      expect(fake.retained.size).toBe(0);
      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides the streaming duplicate immediately when the persisted GroupMessage arrives while the member is still running or closing", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 40_000,
      });
      const alice = makeMember("m-alice", "t-alice", "Alice");
      const target = { member: alice, status: "running" as const };

      observer.sync({ active: true, roomId: "room-1", targets: [target], messages: [] });
      const source = fake.sources.get("t-alice")!;
      source.append(durable("turn/start", { turn: 1 }, 40_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "已核对完毕。" }));
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.activity.phase).toBe("streaming");

      // Persisted message lands BEFORE turn/end and while sessionStatus is still running.
      const persisted = [makeAgentMessage("m-alice", 2, "已核对完毕。")];
      observer.sync({ active: true, roomId: "room-1", targets: [target], messages: persisted });
      expect(observer.getSnapshot().entries).toHaveLength(0);

      // Late turn/end for the already-persisted turn must NOT revive a grace streaming duplicate.
      source.append(durable("turn/end", { turn: 1, reason: "completed" }, 41_000));
      expect(observer.getSnapshot().entries).toHaveLength(0);

      // A brand-new turn on the same active member immediately surfaces live progress again.
      source.append(durable("turn/start", { turn: 2 }, 42_000));
      source.append(toolCall("c-next", "read", { file_path: "/repo/next.ts" }));
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "tool",
        toolTarget: "next.ts",
      });

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases grace retains when a member goes idle and preserves a new turn that arrives before running status", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        maxRetains: 2,
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 50_000,
      });
      const alice = makeMember("m-alice", "t-alice", "Alice");
      const bob = makeMember("m-bob", "t-bob", "Bob");
      const carol = makeMember("m-carol", "t-carol", "Carol");

      // Alice enters grace while still marked running (turn/end arrives before idle).
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [
          { member: alice, status: "running" },
          { member: bob, status: "running" },
          { member: carol, status: "running" },
        ],
        messages: [],
      });
      expect(fake.retained.has("t-alice")).toBe(true);
      expect(fake.retained.has("t-bob")).toBe(true);
      expect(fake.retained.has("t-carol")).toBe(false);

      const aliceSource = fake.sources.get("t-alice")!;
      aliceSource.append(durable("turn/start", { turn: 1 }, 50_000));
      aliceSource.append(liveChunk({ type: "text-delta", index: 0, text: "第一轮回复" }));
      aliceSource.append(durable("turn/end", { turn: 1, reason: "completed" }, 51_000));
      expect(
        observer.getSnapshot().entries.find((e) => e.member.memberId === "m-alice")?.inGracePeriod,
      ).toBe(true);

      // Alice drops to idle while still in grace -> her SessionReference must be released immediately
      // so waiting member Carol can acquire the freed retain slot.
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [
          { member: bob, status: "running" },
          { member: carol, status: "running" },
        ],
        messages: [],
      });
      expect(fake.retained.has("t-alice")).toBe(false);
      expect(fake.retained.has("t-carol")).toBe(true);

      // New turn events arrive on Alice's eventSource BEFORE running status returns,
      // while Alice's previous grace timer is still pending.
      aliceSource.append(durable("turn/start", { turn: 2 }, 52_000));
      aliceSource.append(toolCall("c2", "edit", { file_path: "/repo/live-observer.ts" }));

      // Bob finishes so a retain slot is free when Alice becomes running again.
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [
          { member: alice, status: "running" },
          { member: carol, status: "running" },
        ],
        messages: [],
      });

      const aliceEntry = observer
        .getSnapshot()
        .entries.find((e) => e.member.memberId === "m-alice");
      expect(aliceEntry?.inGracePeriod).toBe(false);
      expect(aliceEntry?.activity).toMatchObject({
        phase: "tool",
        toolTarget: "live-observer.ts",
      });

      // Advancing past the old grace window must NOT evict Alice's new turn.
      vi.advanceTimersByTime(3_000);
      const afterOldGrace = observer
        .getSnapshot()
        .entries.find((e) => e.member.memberId === "m-alice");
      expect(afterOldGrace?.activity).toMatchObject({
        phase: "tool",
        toolTarget: "live-observer.ts",
      });

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an active member subscribed when a pre-idle grace timer expires without removing the slot", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 1_000,
        throttleMs: 0,
        now: () => 60_000,
      });
      const alice = makeMember("m-alice", "t-alice", "Alice");

      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: alice, status: "running" }],
        messages: [],
      });
      const source = fake.sources.get("t-alice")!;
      source.append(durable("turn/start", { turn: 1 }, 60_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "第一轮文本" }));
      source.append(durable("turn/end", { turn: 1, reason: "completed" }, 61_000));
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);

      // Grace expires while Alice is still reported running -> keep slot & subscription alive.
      vi.advanceTimersByTime(1_000);
      expect(fake.retained.has("t-alice")).toBe(true);
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(false);
      expect(observer.getSnapshot().entries[0]?.activity.phase).toBe("starting");

      // Next turn arrives later without any extra sync() call -> observed immediately.
      source.append(durable("turn/start", { turn: 2 }, 63_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "第二轮回复" }));
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "第二轮回复",
      });

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale suppressGrace callbacks when threadId, turn, or room no longer matches", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 70_000,
      });
      const aliceT1 = makeMember("m-alice", "t-alice-1", "Alice");
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: aliceT1, status: "running" }],
        messages: [],
      });
      const source1 = fake.sources.get("t-alice-1")!;
      source1.append(durable("turn/start", { turn: 1 }, 70_000));
      source1.append(liveChunk({ type: "text-delta", index: 0, text: "Turn 1" }));

      const staleTurnGuard = observer.getMemberStopToken("m-alice", "t-alice-1");
      expect(staleTurnGuard).not.toBeNull();

      // Same member moves on to Turn 2 before the old cancel() resolves.
      source1.append(durable("turn/end", { turn: 1, reason: "completed" }, 71_000));
      source1.append(durable("turn/start", { turn: 2 }, 72_000));
      source1.append(liveChunk({ type: "text-delta", index: 0, text: "Turn 2" }));
      expect(observer.suppressGrace("m-alice", staleTurnGuard!)).toBe(false);

      // Turn 2 must still keep its normal grace handoff when it ends.
      source1.append(durable("turn/end", { turn: 2, reason: "completed" }, 73_000));
      observer.sync({ active: true, roomId: "room-1", targets: [], messages: [] });
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);
      expect(observer.getSnapshot().entries[0]?.activity.streamingText).toBe("Turn 2");

      // Member rebounds to a new Thread T2 -> old T1 guard must not suppress T2.
      const aliceT2 = makeMember("m-alice", "t-alice-2", "Alice");
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: aliceT2, status: "running" }],
        messages: [],
      });
      const source2 = fake.sources.get("t-alice-2")!;
      source2.append(durable("turn/start", { turn: 1 }, 74_000));
      source2.append(liveChunk({ type: "text-delta", index: 0, text: "T2 reply" }));
      expect(observer.suppressGrace("m-alice", staleTurnGuard!)).toBe(false);

      // Matching guard for T2 suppresses T2 immediately.
      const t2Guard = observer.getMemberStopToken("m-alice", "t-alice-2");
      expect(t2Guard).not.toBeNull();
      expect(observer.suppressGrace("m-alice", t2Guard!)).toBe(true);
      observer.sync({ active: true, roomId: "room-1", targets: [], messages: [] });
      expect(observer.getSnapshot().entries).toHaveLength(0);

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hide a new streaming turn when a late persisted message from the previous turn arrives", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 80_000,
      });
      const alice = makeMember("m-alice", "t-alice", "Alice");
      const target = { member: alice, status: "running" as const };

      // Case A: same slot transitions from Turn 1 -> Turn 2 streaming before Turn 1's message lands.
      observer.sync({ active: true, roomId: "room-1", targets: [target], messages: [] });
      const source = fake.sources.get("t-alice")!;
      source.append(durable("turn/start", { turn: 1 }, 80_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "第一轮内容" }));
      source.append(durable("turn/end", { turn: 1, reason: "completed" }, 81_000));

      source.append(durable("turn/start", { turn: 2 }, 82_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "第二轮正在流式输出" }));
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "第二轮正在流式输出",
      });

      // Late persisted message for Turn 1 arrives while Turn 2 is actively streaming.
      const lateTurn1Msg: GroupMessage = {
        ...makeAgentMessage("m-alice", 2, "第一轮内容"),
        createdAt: new Date(81_500).toISOString(),
      };
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [target],
        messages: [lateTurn1Msg],
      });

      // Turn 2 must stay visible and continue receiving streaming deltas.
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "第二轮正在流式输出",
      });
      source.append(liveChunk({ type: "text-delta", index: 0, text: "，增量继续到达" }));
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "第二轮正在流式输出，增量继续到达",
      });

      // Case B: brand-new slot attaches directly onto Turn 2, then an older Turn 1 message
      // (createdAt earlier than Turn 2's turn/start) arrives late.
      const bob = makeMember("m-bob", "t-bob", "Bob");
      const bobTarget = { member: bob, status: "running" as const };
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [target, bobTarget],
        messages: [lateTurn1Msg],
      });
      const bobSource = fake.sources.get("t-bob")!;
      bobSource.replace([
        durable("turn/start", { turn: 1 }, 80_000),
        durable("turn/end", { turn: 1, reason: "completed" }, 81_000),
        durable("turn/start", { turn: 2 }, 85_000),
        liveChunk({ type: "text-delta", index: 0, text: "Bob 新一轮回复" }),
      ]);
      const lateBobTurn1Msg: GroupMessage = {
        ...makeAgentMessage("m-bob", 3, "Bob 上一轮回复"),
        createdAt: new Date(81_200).toISOString(),
      };
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [target, bobTarget],
        messages: [lateTurn1Msg, lateBobTurn1Msg],
      });
      const bobEntry = observer.getSnapshot().entries.find((e) => e.member.memberId === "m-bob");
      expect(bobEntry?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "Bob 新一轮回复",
      });

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects stale suppressGrace when stop was clicked before turn/start (turnKey === null)", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeSessions();
      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 90_000,
      });
      const alice = makeMember("m-alice", "t-alice", "Alice");

      // Stop is triggered while slot is still in starting phase (no turn/start yet -> turnKey === null).
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: alice, status: "running" }],
        messages: [],
      });
      const preTurnGuard = observer.getMemberStopToken("m-alice", "t-alice");
      expect(preTurnGuard).not.toBeNull();
      expect(preTurnGuard?.turnKey).toBeNull();

      // A later turn runs, streams, and enters grace before that old cancel() resolves.
      const source = fake.sources.get("t-alice")!;
      source.append(durable("turn/start", { turn: 1 }, 91_000));
      source.append(liveChunk({ type: "text-delta", index: 0, text: "新一轮回复" }));
      source.append(durable("turn/end", { turn: 1, reason: "completed" }, 92_000));
      observer.sync({ active: true, roomId: "room-1", targets: [], messages: [] });
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);

      // Delayed pre-turn cancel callback must NOT suppress or clear the new turn's grace preview.
      expect(observer.suppressGrace("m-alice", preTurnGuard!)).toBe(false);
      expect(observer.getSnapshot().entries).toHaveLength(1);
      expect(observer.getSnapshot().entries[0]?.activity.streamingText).toBe("新一轮回复");

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects stale stop tokens when a turn ends or is replaced before async cancel runs", async () => {
    const fake = createFakeSessions();
    const observer = new GroupLiveObserver(fake.sessions, {
      graceMs: 2_500,
      throttleMs: 0,
      now: () => 95_000,
    });
    const alice = makeMember("m-alice", "t-alice", "Alice");

    observer.sync({
      active: true,
      roomId: "room-1",
      targets: [{ member: alice, status: "running" }],
      messages: [],
    });
    const source = fake.sources.get("t-alice")!;
    source.append(durable("turn/start", { turn: 1 }, 95_100));
    const token = observer.getMemberStopToken("m-alice", "t-alice");
    expect(token?.turnKey).toMatch(/^\d+:1$/);
    expect(observer.isMemberStopTokenCurrent(token)).toBe(true);

    // While turn 1 is open, inspectSessionLatestTurn matches token.turnKey and closed === false.
    const ref = fake.sessions.retain("t-alice" as SessionId, { source: "groupLivePreview" });
    try {
      expect(inspectSessionLatestTurn(ref)).toEqual({ turnKey: token!.turnKey, closed: false });

      // Turn 1 ends and Turn 2 starts on the same shared thread (e.g. from another room).
      source.append(durable("turn/end", { turn: 1, reason: "completed" }, 95_200));
      expect(inspectSessionLatestTurn(ref)).toEqual({ turnKey: token!.turnKey, closed: true });
      source.append(durable("turn/start", { turn: 2 }, 95_300));
      expect(observer.isMemberStopTokenCurrent(token)).toBe(false);
      const latest = inspectSessionLatestTurn(ref);
      expect(latest?.turnKey).not.toBe(token?.turnKey);
      expect(latest?.closed).toBe(false);
    } finally {
      ref.release();
    }

    observer.dispose();
  });

  it("treats initial open-turn observation as current for pre-history stop tokens until turn replacement", () => {
    const fake = createFakeSessions();
    const observer = new GroupLiveObserver(fake.sessions, {
      graceMs: 2_500,
      throttleMs: 0,
      now: () => 96_000,
    });
    const alice = makeMember("m-alice", "t-alice", "Alice");

    // User clicks Stop All before initial history arrives -> token has turnKey: null, turnEpoch: 0.
    observer.sync({
      active: true,
      roomId: "room-1",
      targets: [{ member: alice, status: "running" }],
      messages: [],
    });
    const preHistoryToken = observer.getMemberStopToken("m-alice", "t-alice");
    expect(preHistoryToken?.turnKey).toBeNull();
    expect(observer.isMemberStopTokenCurrent(preHistoryToken)).toBe(true);

    // Same open turn's initial history arrives while stopRoom is in flight -> still current!
    const source = fake.sources.get("t-alice")!;
    source.append(durable("turn/start", { turn: 1 }, 96_100));
    expect(observer.isMemberStopTokenCurrent(preHistoryToken)).toBe(true);

    // Re-acquiring the consistent observer token captures the matching turnEpoch (1) so suppressGrace succeeds.
    const refreshedToken = observer.getMemberStopToken("m-alice", "t-alice");
    expect(refreshedToken?.turnKey).toMatch(/^\d+:1$/);
    expect(refreshedToken?.turnEpoch).toBe(1);
    expect(observer.suppressGrace("m-alice", refreshedToken!)).toBe(true);

    // Once that turn ends (or a second turn starts), preHistoryToken is no longer current.
    source.append(durable("turn/end", { turn: 1, reason: "completed" }, 96_200));
    expect(observer.isMemberStopTokenCurrent(preHistoryToken)).toBe(false);
    source.append(durable("turn/start", { turn: 2 }, 96_300));
    expect(observer.isMemberStopTokenCurrent(preHistoryToken)).toBe(false);

    observer.dispose();
  });

  it("keeps stop token current when a CLI group message settles the preview of the same still-open turn", () => {
    const fake = createFakeSessions();
    const observer = new GroupLiveObserver(fake.sessions, {
      graceMs: 2_500,
      throttleMs: 0,
      now: () => 97_000,
    });
    const alice = makeMember("m-alice", "t-alice", "Alice");
    const target = { member: alice, status: "running" as const };

    observer.sync({ active: true, roomId: "room-1", targets: [target], messages: [] });
    const source = fake.sources.get("t-alice")!;
    source.append(durable("turn/start", { turn: 1 }, 97_100));
    source.append(liveChunk({ type: "text-delta", index: 0, text: "Working on task…" }));

    const stopToken = observer.getMemberStopToken("m-alice", "t-alice");
    expect(stopToken?.turnKey).toMatch(/^\d+:1$/);
    expect(observer.isMemberStopTokenCurrent(stopToken)).toBe(true);

    // While stopRoom is in flight, the same open turn posts a CLI message that hides the duplicate preview.
    const cliMsg: GroupMessage = {
      ...makeAgentMessage("m-alice", 5, "Progress update via CLI"),
      createdAt: new Date(97_200).toISOString(),
    };
    observer.sync({ active: true, roomId: "room-1", targets: [target], messages: [cliMsg] });
    expect(observer.getSnapshot().entries).toHaveLength(0);

    // Turn 1 is still open -> stopToken must remain current and suppressGrace must still match!
    expect(observer.isMemberStopTokenCurrent(stopToken)).toBe(true);
    expect(observer.suppressGrace("m-alice", stopToken!)).toBe(true);

    // Once Turn 1 actually ends and Turn 2 starts, the old token becomes stale.
    source.append(durable("turn/end", { turn: 1, reason: "completed" }, 97_300));
    expect(observer.isMemberStopTokenCurrent(stopToken)).toBe(false);
    source.append(durable("turn/start", { turn: 2 }, 97_400));
    expect(observer.isMemberStopTokenCurrent(stopToken)).toBe(false);

    observer.dispose();
  });

  it("synchronously classifies click-time member turns as open, closed, or unknown without async probing", () => {
    const fake = createFakeSessions();
    const observer = new GroupLiveObserver(fake.sessions, {
      maxRetains: 1,
      graceMs: 2_500,
      throttleMs: 0,
      now: () => 98_000,
    });
    const alice = makeMember("m-alice", "t-alice", "Alice");
    const bob = makeMember("m-bob", "t-bob", "Bob");

    observer.sync({
      active: true,
      roomId: "room-1",
      targets: [
        { member: alice, status: "running" },
        { member: bob, status: "running" },
      ],
      messages: [],
    });

    // Before history arrives (Alice) and when unretained past maxRetains (Bob), both report unknown,
    // and checking unmounted Bob must NOT create a new retain.
    expect(observer.inspectMemberClickTurn("m-alice", "t-alice")).toEqual({ status: "unknown" });
    const retainsBeforeBob = fake.retainCalls.filter((c) => c.threadId === "t-bob").length;
    expect(observer.inspectMemberClickTurn("m-bob", "t-bob")).toEqual({ status: "unknown" });
    expect(fake.retainCalls.filter((c) => c.threadId === "t-bob").length).toBe(retainsBeforeBob);

    // If Bob is already retained elsewhere in the client (referenceCount > 0) despite exceeding
    // maxRetains, inspectMemberClickTurn synchronously borrows and releases without leaking refs.
    const externalBobRef = fake.sessions.retain("t-bob" as SessionId, {
      source: "groupLivePreview",
    });
    const bobSource = fake.sources.get("t-bob")!;
    bobSource.append(durable("turn/start", { turn: 7 }, 98_050));
    expect(observer.inspectMemberClickTurn("m-bob", "t-bob")).toEqual({
      status: "open",
      turnKey: expect.stringMatching(/^\d+:7$/),
    });
    expect(fake.retained.get("t-bob")).toBe(1);
    bobSource.append(durable("turn/end", { turn: 7, reason: "completed" }, 98_060));
    expect(observer.inspectMemberClickTurn("m-bob", "t-bob")).toEqual({ status: "closed" });
    expect(fake.retained.get("t-bob")).toBe(1);
    externalBobRef.release();
    expect(fake.retained.get("t-bob")).toBeUndefined();

    // Once Alice's open turn is observed, inspectMemberClickTurn returns open with its turnKey.
    const aliceSource = fake.sources.get("t-alice")!;
    aliceSource.append(durable("turn/start", { turn: 1 }, 98_100));
    const open = observer.inspectMemberClickTurn("m-alice", "t-alice");
    expect(open).toEqual({ status: "open", turnKey: expect.stringMatching(/^\d+:1$/) });

    // When Alice's turn closes, inspectMemberClickTurn reports closed (not unknown).
    aliceSource.append(durable("turn/end", { turn: 1, reason: "completed" }, 98_200));
    expect(observer.inspectMemberClickTurn("m-alice", "t-alice")).toEqual({ status: "closed" });

    // Switching away and back rebuilds the slot generation, but suppressGrace guarded by turnKey still works.
    aliceSource.append(durable("turn/start", { turn: 2 }, 98_300));
    aliceSource.append(liveChunk({ type: "text-delta", index: 0, text: "Turn 2 streaming" }));
    const openTurn2 = observer.inspectMemberClickTurn("m-alice", "t-alice");
    expect(openTurn2.status).toBe("open");
    observer.sync({ active: true, roomId: "room-2", targets: [], messages: [] });
    observer.sync({
      active: true,
      roomId: "room-1",
      targets: [{ member: alice, status: "running" }],
      messages: [],
    });
    if (openTurn2.status === "open") {
      expect(
        observer.suppressGrace("m-alice", {
          roomId: "room-1",
          threadId: "t-alice",
          turnKey: openTurn2.turnKey,
        }),
      ).toBe(true);
    }

    observer.dispose();
  });

  it("consumes incremental append/prepend/settle deltas without materializing entries and isolates meta subscribers from text-delta churn", () => {
    vi.useFakeTimers();
    try {
      let entriesMaterializeCount = 0;
      let revision = 0;
      let entries: SessionEventLikeEntry[] = [];
      let lastChange: SessionEventWindow["change"] = { kind: "replace", entries: [] };
      const listeners = new Set<() => void>();

      const makeWindow = (): SessionEventWindow => ({
        get entries() {
          entriesMaterializeCount += 1;
          return entries;
        },
        hasMore: false,
        revision,
        change: lastChange,
      });
      let currentWindow = makeWindow();

      const incrementalSource: SessionEventSource = {
        getSnapshot: () => currentWindow,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
      const publishChange = (
        nextEntries: SessionEventLikeEntry[],
        change: SessionEventWindow["change"],
      ) => {
        entries = nextEntries;
        revision += 1;
        lastChange = change;
        currentWindow = makeWindow();
        for (const listener of listeners) listener();
      };

      const binding = { eventSource: incrementalSource } as unknown as SessionReference["binding"];
      const sessions = {
        retain: (target: unknown): SessionReference => ({
          sessionId: SessionId(String(target)),
          binding,
          ready: Promise.resolve(binding),
          release: () => {},
          [Symbol.dispose]: () => {},
        }),
      } as unknown as ISessions;

      const observer = new GroupLiveObserver(sessions, { throttleMs: 48, now: () => 50_000 });
      const fullNotifications = vi.fn();
      const metaNotifications = vi.fn();
      observer.subscribe(fullNotifications);
      observer.subscribeMeta(metaNotifications);

      const alice = makeMember("m-alice", "t-alice", "Alice");
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: alice, status: "running" }],
        messages: [],
      });
      // Initial attach reads the empty baseline once.
      const materializeAfterAttach = entriesMaterializeCount;
      metaNotifications.mockClear();
      fullNotifications.mockClear();

      const turnStart = durable("turn/start", { turn: 1 }, 50_010);
      publishChange([...entries, turnStart], { kind: "append", entries: [turnStart] });

      // Stream 80 text deltas inside one 48ms throttle window.
      for (let i = 0; i < 80; i += 1) {
        const chunk = liveChunk({ type: "text-delta", index: 0, text: `w${String(i)} ` });
        publishChange([...entries, chunk], { kind: "append", entries: [chunk] });
      }

      // Prepending older history pages must not trigger materialization or disturb the active turn.
      const older = durable("turn/start", { turn: 0 }, 1_000);
      publishChange([older, ...entries], { kind: "prepend", entries: [older] });

      // Zero rope materializations across all 80 incremental appends + prepend!
      expect(entriesMaterializeCount).toBe(materializeAfterAttach);
      // Meta subscriber saw zero notifications during streaming text updates.
      expect(metaNotifications).not.toHaveBeenCalled();
      // Full subscriber was throttled instead of firing 80 times.
      expect(fullNotifications.mock.calls.length).toBeLessThanOrEqual(3);

      vi.advanceTimersByTime(60);
      const streamed = observer.getSnapshot().entries[0]?.activity;
      expect(streamed?.phase).toBe("streaming");
      expect(streamed?.streamingText).toContain("w0 ");
      expect(streamed?.streamingText).toContain("w79 ");

      // Settling assistant message incrementally avoids rope materialization as well.
      const settled = assistantMsg([{ type: "text", text: "Final concise answer." }]);
      publishChange([...entries.filter((e) => e.type !== "transient"), settled], {
        kind: "settle-assistant",
        attemptId: "attempt-1" as LlmAttemptId,
        entry: settled as Extract<SessionEventLikeEntry, { type: "event" }> & {
          readonly event: Extract<SessionEvent, { type: "assistant/message" }>;
        },
      });
      expect(entriesMaterializeCount).toBe(materializeAfterAttach);
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "Final concise answer.",
      });

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rehydrates on prepend when initial window began mid-turn and preserves throttled tail text across turn/end and slot retirement", () => {
    vi.useFakeTimers();
    try {
      let revision = 0;
      let entries: SessionEventLikeEntry[] = [];
      let lastChange: SessionEventWindow["change"] = { kind: "replace", entries: [] };
      const listeners = new Set<() => void>();

      const makeWindow = (): SessionEventWindow => ({
        entries,
        hasMore: true,
        revision,
        change: lastChange,
      });
      let currentWindow = makeWindow();
      const source: SessionEventSource = {
        getSnapshot: () => currentWindow,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
      const publish = (
        nextEntries: SessionEventLikeEntry[],
        change: SessionEventWindow["change"],
      ) => {
        entries = nextEntries;
        revision += 1;
        lastChange = change;
        currentWindow = makeWindow();
        for (const fn of listeners) fn();
      };

      // Case 1: Initial window started mid-turn (only a text delta, no turn/start yet).
      const initialChunk = liveChunk({ type: "text-delta", index: 0, text: "Mid-turn reply" });
      entries = [initialChunk];
      lastChange = { kind: "replace", entries };
      currentWindow = makeWindow();

      const binding = { eventSource: source } as unknown as SessionReference["binding"];
      const sessions = {
        retain: (target: unknown): SessionReference => ({
          sessionId: SessionId(String(target)),
          binding,
          ready: Promise.resolve(binding),
          release: () => {},
          [Symbol.dispose]: () => {},
        }),
      } as unknown as ISessions;

      const observer = new GroupLiveObserver(sessions, {
        throttleMs: 48,
        graceMs: 2_500,
        now: () => 80_000,
      });
      const alice = makeMember("m-alice", "t-alice", "Alice");
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: alice, status: "running" }],
        messages: [],
      });
      expect(observer.getSnapshot().entries[0]?.activity.phase).toBe("starting");

      // Loading older history prepends the missing turn/start -> tracker rehydrates immediately.
      const missingStart = durable("turn/start", { turn: 1 }, 79_000);
      publish([missingStart, ...entries], { kind: "prepend", entries: [missingStart] });
      expect(observer.getSnapshot().entries[0]?.activity).toMatchObject({
        phase: "streaming",
        streamingText: "Mid-turn reply",
      });

      // Case 2: Blank deltas stay non-streaming until real text arrives, and throttled suffix
      // received during the 48ms cooldown is preserved when turn/end closes the turn early.
      const turn2Start = durable("turn/start", { turn: 2 }, 81_000);
      publish([...entries, turn2Start], { kind: "append", entries: [turn2Start] });
      const blank1 = liveChunk({ type: "text-delta", index: 0, text: "   \n" });
      const blank2 = liveChunk({ type: "text-delta", index: 0, text: "\t  " });
      publish([...entries, blank1], { kind: "append", entries: [blank1] });
      publish([...entries, blank2], { kind: "append", entries: [blank2] });
      expect(observer.getSnapshot().entries[0]?.activity.phase).toBe("thinking");

      const firstWord = liveChunk({ type: "text-delta", index: 0, text: "Hello" });
      publish([...entries, firstWord], { kind: "append", entries: [firstWord] });
      // Next delta starts the 48ms cooldown; suffix arrives during cooldown before turn/end.
      const secondWord = liveChunk({ type: "text-delta", index: 0, text: "," });
      publish([...entries, secondWord], { kind: "append", entries: [secondWord] });
      const cooledSuffix = liveChunk({ type: "text-delta", index: 0, text: " world!" });
      publish([...entries, cooledSuffix], { kind: "append", entries: [cooledSuffix] });
      const turn2End = durable("turn/end", { turn: 2, reason: "completed" }, 81_020);
      publish([...entries, turn2End], { kind: "append", entries: [turn2End] });

      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);
      expect(observer.getSnapshot().entries[0]?.activity.streamingText).toBe(
        "   \n\t  Hello, world!",
      );

      // Case 3: Slot retired by sync() while throttled delta is pending also preserves full text.
      const turn3Start = durable("turn/start", { turn: 3 }, 82_000);
      publish([...entries, turn3Start], { kind: "append", entries: [turn3Start] });
      const p1 = liveChunk({ type: "text-delta", index: 0, text: "Alpha" });
      publish([...entries, p1], { kind: "append", entries: [p1] });
      const p2 = liveChunk({ type: "text-delta", index: 0, text: " " });
      publish([...entries, p2], { kind: "append", entries: [p2] });
      const p3 = liveChunk({ type: "text-delta", index: 0, text: "Beta" });
      publish([...entries, p3], { kind: "append", entries: [p3] });
      observer.sync({ active: true, roomId: "room-1", targets: [], messages: [] });
      expect(observer.getSnapshot().entries[0]?.inGracePeriod).toBe(true);
      expect(observer.getSnapshot().entries[0]?.activity.streamingText).toBe("Alpha Beta");

      observer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports accurate live diagnostics and releases all groupLivePreview refs cleanly on exit, room switch, grace expiry, and dispose", () => {
    vi.useFakeTimers();
    try {
      expect(MAX_GROUP_LIVE_RETAINS).toBe(6);

      const fake = createFakeSessions();
      const bytesByThread = new Map<string, number>([
        ["t-a", 12_000],
        ["t-b", 34_000],
        ["t-c", -500],
      ]);
      fake.sessions.estimatedBytes = (id) => bytesByThread.get(String(id)) ?? 0;

      const observer = new GroupLiveObserver(fake.sessions, {
        graceMs: 2_500,
        throttleMs: 0,
        now: () => 10_000,
      });

      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: null,
        retainedCount: 0,
        graceCount: 0,
        estimatedBytes: 0,
      });

      const alice = makeMember("m-a", "t-a", "Alice");
      const bob = makeMember("m-b", "t-b", "Bob");
      const carol = makeMember("m-c", "t-c", "Carol");

      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [
          { member: alice, status: "running" },
          { member: bob, status: "running" },
          { member: carol, status: "running" },
        ],
        messages: [],
      });
      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: "room-1",
        retainedCount: 3,
        graceCount: 0,
        estimatedBytes: 46_000,
      });
      expect(fake.retained.size).toBe(3);

      // Alice streams and exits targets -> enters grace period while releasing her SessionReference immediately.
      const aliceSource = fake.sources.get("t-a")!;
      aliceSource.append(durable("turn/start", { turn: 1 }, 10_100));
      aliceSource.append(liveChunk({ type: "text-delta", index: 0, text: "Done." }));
      observer.sync({
        active: true,
        roomId: "room-1",
        targets: [{ member: bob, status: "running" }],
        messages: [],
      });
      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: "room-1",
        retainedCount: 1,
        graceCount: 1,
        estimatedBytes: 34_000,
      });
      expect(fake.retained.get("t-a")).toBeUndefined();
      expect(fake.retained.get("t-c")).toBeUndefined();
      expect(fake.retained.get("t-b")).toBe(1);

      // Grace timer expires -> grace slot is removed cleanly.
      vi.advanceTimersByTime(2_500);
      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: "room-1",
        retainedCount: 1,
        graceCount: 0,
        estimatedBytes: 34_000,
      });

      // Switching rooms releases previous room's retains immediately.
      observer.sync({
        active: true,
        roomId: "room-2",
        targets: [],
        messages: [],
      });
      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: "room-2",
        retainedCount: 0,
        graceCount: 0,
        estimatedBytes: 0,
      });
      expect(fake.retained.size).toBe(0);

      // Leaving panel (active: false) releases everything and clears activeRoomId.
      observer.sync({
        active: true,
        roomId: "room-2",
        targets: [{ member: alice, status: "running" }],
        messages: [],
      });
      expect(observer.getDiagnostics().retainedCount).toBe(1);
      observer.sync({
        active: false,
        roomId: "room-2",
        targets: [{ member: alice, status: "running" }],
        messages: [],
      });
      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: null,
        retainedCount: 0,
        graceCount: 0,
        estimatedBytes: 0,
      });
      expect(fake.retained.size).toBe(0);

      // Disposing while active releases all refs and resets activeRoomId.
      observer.sync({
        active: true,
        roomId: "room-3",
        targets: [
          { member: alice, status: "running" },
          { member: bob, status: "running" },
        ],
        messages: [],
      });
      expect(observer.getDiagnostics().retainedCount).toBe(2);
      observer.dispose();
      expect(observer.getDiagnostics()).toEqual({
        activeRoomId: null,
        retainedCount: 0,
        graceCount: 0,
        estimatedBytes: 0,
      });
      expect(fake.retained.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears superseded progressUpdates when a persisted mid-turn GroupMessage arrives while the member stays in tool/thinking phase and on cold reload", () => {
    const fake = createFakeSessions();
    const observer = new GroupLiveObserver(fake.sessions, {
      graceMs: 2_500,
      throttleMs: 0,
      now: () => 100_000,
    });
    const alice = makeMember("m-alice", "t-alice", "Alice");
    const target = { member: alice, status: "running" as const };

    observer.sync({ active: true, roomId: "room-1", targets: [target], messages: [] });
    const source = fake.sources.get("t-alice")!;
    source.append(durable("turn/start", { turn: 1 }, 100_000));
    source.append(
      durable(
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "m-old" as MessageId,
            role: "assistant",
            content: [
              { type: "text", text: "Earlier progress before mid-turn post" },
              {
                type: "tool-call",
                id: "c-old" as ToolCallId,
                name: "bash",
                arguments: '{"command":"python build.py"}',
              },
            ],
            source: { kind: "model", provider: "test", model: "test" },
          },
          stream: [],
        },
        105_000,
      ),
    );
    expect(observer.getSnapshot().entries[0]?.activity.progressUpdates?.map((u) => u.text)).toEqual(
      ["Earlier progress before mid-turn post"],
    );

    // Persisted GroupMessage arrives at t=110_000 while Alice stays in tool phase (even via a
    // helper script whose tool args did not mention `group post`).
    const postedMsg: GroupMessage = {
      ...makeAgentMessage("m-alice", 45, "Mid-turn status report posted to room"),
      createdAt: new Date(110_000).toISOString(),
    };
    observer.sync({
      active: true,
      roomId: "room-1",
      targets: [target],
      messages: [postedMsg],
    });
    const afterPost = observer.getSnapshot().entries[0]?.activity;
    expect(afterPost?.phase).toBe("tool");
    expect(afterPost?.progressUpdates).toBeUndefined();

    // Fresh progress emitted AFTER the persisted GroupMessage appears cleanly.
    source.append(toolResult("c-old"));
    source.append(
      durable(
        "assistant/message",
        {
          turn: 1,
          step: 2,
          message: {
            id: "m-new" as MessageId,
            role: "assistant",
            content: [
              { type: "text", text: "Latest batch check completed" },
              {
                type: "tool-call",
                id: "c-new" as ToolCallId,
                name: "bash",
                arguments: '{"command":"python next.py"}',
              },
            ],
            source: { kind: "model", provider: "test", model: "test" },
          },
          stream: [],
        },
        115_000,
      ),
    );
    expect(observer.getSnapshot().entries[0]?.activity.progressUpdates?.map((u) => u.text)).toEqual(
      ["Latest batch check completed"],
    );

    // Cold room re-entry (fresh slot replaying full open-turn entries) must keep filtering out
    // the 105_000 pre-post update while keeping the 115_000 post-message update.
    observer.sync({ active: true, roomId: "room-2", targets: [], messages: [] });
    observer.sync({
      active: true,
      roomId: "room-1",
      targets: [target],
      messages: [postedMsg],
    });
    expect(observer.getSnapshot().entries[0]?.activity.progressUpdates?.map((u) => u.text)).toEqual(
      ["Latest batch check completed"],
    );

    observer.dispose();
  });
});
