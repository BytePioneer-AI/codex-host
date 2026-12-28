import { expect, it } from "vitest";
import type { StartedToolCall, ToolResultNode } from "@deepseek-ai/dsh-client-ui-chat/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { deriveAskQuestionPresentation } from "../src/client/tool/models/ask-question-card-model.ts";

const dict: Record<string, string> = {
  "ask.answered": "已回答 {answered}/{total}",
  "ask.cancelled": "已取消",
  "ask.cancelledDetail": "本轮已取消，未提交回答",
  "ask.closed": "已结束",
  "ask.closedDetail": "该问题已结束，结果见下方对话",
  "ask.interrupted": "已中断",
  "ask.interruptedDetail": "本轮已中断，未提交回答",
  "ask.pending": "已继续工作，仍可回答",
  "ask.pendingDetail": "等待中的问题仍可直接在此卡片中回答",
  "ask.skipped": "未回答",
  "ask.waiting": "等待回答",
};

const t = ((key: string, params?: Record<string, unknown>) => {
  let template = dict[key] ?? key;
  for (const [k, v] of Object.entries(params ?? {})) {
    template = template.replaceAll(`{${k}}`, String(v));
  }
  return template;
}) as unknown as TranslateNS<"conversation">;

const sampleArgs = JSON.stringify({
  questions: [
    {
      id: "q1",
      question: "技术栈偏向哪一种？",
      options: [{ label: "React + TypeScript (推荐)" }, { label: "Vue 3" }],
    },
    {
      id: "q2",
      question: "需要哪些模块？",
      multi_select: true,
      options: [{ label: "登录鉴权" }, { label: "暗黑模式" }],
    },
    {
      id: "q3",
      question: "还有什么补充要求？",
    },
  ],
});

function makeArgsView(raw: string) {
  return {
    raw,
    text: () => undefined,
    string: () => undefined,
    number: () => undefined,
    boolean: () => undefined,
    array: () => undefined,
    object: () => undefined,
  };
}

function runningBlock(callId: string, args = sampleArgs): StartedToolCall {
  return {
    phase: "start",
    callId,
    name: "ask_user_question",
    argsRaw: args,
    args: makeArgsView(args),
    subCalls: [],
  } as unknown as StartedToolCall;
}

function resultBlock(
  callId: string,
  options: {
    args?: string;
    text?: string;
    error?: { code?: string; message?: string };
  },
): ToolResultNode {
  const args = options.args ?? sampleArgs;
  return {
    kind: "tool-result",
    callId,
    args: makeArgsView(args),
    call: {
      phase: "start",
      callId,
      name: "ask_user_question",
      argsRaw: args,
      args: makeArgsView(args),
    },
    content: options.text === undefined ? [] : [{ type: "text", text: options.text }],
    isError: options.error !== undefined,
    ...(options.error === undefined ? {} : { error: options.error }),
    subCalls: [],
  } as unknown as ToolResultNode;
}

it("routes a running ask_user_question call to the inline interactive slot", () => {
  const result = deriveAskQuestionPresentation({
    callId: "call-1",
    toolName: "ask_user_question",
    block: runningBlock("call-1"),
    answerable: true,
    settled: undefined,
    queuedReply: undefined,
    t,
  });

  expect(result.interactive).toBe(true);
  expect(result.card).toMatchObject({
    kind: "unanswered",
    tone: "pending",
    title: "等待回答",
  });
});

it("renders an in-time answered call as a directly expanded card with status title and Q&A pairs", () => {
  const result = deriveAskQuestionPresentation({
    callId: "call-2",
    toolName: "ask_user_question",
    block: resultBlock("call-2", {
      text: JSON.stringify({
        answers: [
          { id: "q1", selected: ["React + TypeScript (推荐)"] },
          { id: "q2", selected: ["登录鉴权", "暗黑模式"] },
          { id: "q3", selected: [], custom: "支持移动端 390px" },
        ],
      }),
    }),
    answerable: false,
    settled: undefined,
    queuedReply: undefined,
    t,
  });

  expect(result.interactive).toBe(false);
  expect(result.card).toEqual({
    kind: "answered",
    title: "已回答 3/3",
    skippedLabel: "未回答",
    questions: [
      { id: "q1", question: "技术栈偏向哪一种？", answers: ["React + TypeScript (推荐)"] },
      { id: "q2", question: "需要哪些模块？", answers: ["登录鉴权", "暗黑模式"] },
      { id: "q3", question: "还有什么补充要求？", answers: ["支持移动端 390px"] },
    ],
  });
});

it("keeps a continued timed question interactive until a queued reply arrives, then flips to answered", () => {
  const pendingResult = resultBlock("call-3", {
    text: JSON.stringify({ pending: true, callId: "call-3" }),
  });

  const stillPending = deriveAskQuestionPresentation({
    callId: "call-3",
    toolName: "ask_user_question",
    block: pendingResult,
    answerable: true,
    settled: undefined,
    queuedReply: undefined,
    t,
  });
  expect(stillPending.interactive).toBe(true);
  expect(stillPending.card).toMatchObject({
    kind: "unanswered",
    tone: "pending",
    title: "已继续工作，仍可回答",
  });

  const queuedReply = {
    source: { kind: "user-question-reply", callId: "call-3" },
    content: [
      {
        type: "text",
        text: JSON.stringify({
          kind: "answer_to_pending_question",
          callId: "call-3",
          answers: [
            { id: "q1", selected: ["Vue 3"] },
            { id: "q2", selected: [] },
            { id: "q3", selected: [], custom: "无" },
          ],
        }),
      },
    ],
  };

  const withQueued = deriveAskQuestionPresentation({
    callId: "call-3",
    toolName: "ask_user_question",
    block: pendingResult,
    answerable: true,
    settled: undefined,
    queuedReply,
    t,
  });
  expect(withQueued.interactive).toBe(false);
  expect(withQueued.card).toMatchObject({
    kind: "answered",
    title: "已回答 2/3",
  });
});

it("renders cancelled, interrupted, and closed calls as directly expanded unanswered cards", () => {
  const cancelled = deriveAskQuestionPresentation({
    callId: "call-c",
    toolName: "ask_user_question",
    block: resultBlock("call-c", { error: { code: "ASK_CANCELLED", message: "cancelled" } }),
    answerable: false,
    settled: undefined,
    queuedReply: undefined,
    t,
  });
  expect(cancelled.interactive).toBe(false);
  expect(cancelled.card).toMatchObject({
    kind: "unanswered",
    tone: "cancelled",
    title: "已取消",
    verdict: "本轮已取消，未提交回答",
  });

  const interrupted = deriveAskQuestionPresentation({
    callId: "call-i",
    toolName: "ask_user_question",
    block: resultBlock("call-i", { error: { code: "ASK_ABORTED", message: "aborted" } }),
    answerable: false,
    settled: undefined,
    queuedReply: undefined,
    t,
  });
  expect(interrupted.interactive).toBe(false);
  expect(interrupted.card).toMatchObject({
    kind: "unanswered",
    tone: "interrupted",
    title: "已中断",
  });

  const closed = deriveAskQuestionPresentation({
    callId: "call-closed",
    toolName: "ask_user_question",
    block: resultBlock("call-closed", {
      text: JSON.stringify({ pending: true, callId: "call-closed" }),
    }),
    answerable: false,
    settled: undefined,
    queuedReply: undefined,
    t,
  });
  expect(closed.interactive).toBe(false);
  expect(closed.card).toMatchObject({
    kind: "unanswered",
    tone: "closed",
    title: "已结束",
  });
});

it("falls back to ToolRow when result JSON cannot be paired unambiguously", () => {
  const malformed = deriveAskQuestionPresentation({
    callId: "call-bad",
    toolName: "ask_user_question",
    block: resultBlock("call-bad", { text: "not valid json" }),
    answerable: false,
    settled: undefined,
    queuedReply: undefined,
    t,
  });
  expect(malformed.interactive).toBe(false);
  expect(malformed.card).toBeNull();
});
