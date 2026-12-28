import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { LocalMediaMarkdownStream } from "@codexhost/harness-adapter/local-media-markdown";
import {
  matchesModernForkHistory,
  modernMediaRoots,
  ModernEventValidator,
  ModernHistoryError,
  resolveModernForkBoundary,
  projectModernHistory,
} from "../../src/modern/history.js";
import type { ModernJournalEvent } from "../../src/modern/journal.js";

const SESSION_ID = "modern-session";

function event(
  seq: number,
  type: string,
  data: Record<string, unknown>,
  surface = false,
): ModernJournalEvent {
  return {
    type,
    seq,
    time: 1_000 + seq,
    data: data as never,
    ...(surface ? { surfaceOp: "append" as const } : {}),
  };
}

function userMessage(
  seq: number,
  texts: readonly string[],
  rpcId = "request-1",
): ModernJournalEvent {
  return event(
    seq,
    "user/message",
    {
      id: `user-${seq}`,
      role: "user",
      content: texts.map((text) => ({ type: "text", text })),
      source: { kind: "user", rpcId },
    },
    true,
  );
}

function assistantMessage(
  seq: number,
  turn: number,
  step: number,
  text: string,
  reasoning: string,
  usage: unknown = {
    inputTokens: 5,
    outputTokens: 3,
    cacheReadTokens: 2,
    reasoningTokens: 1,
  },
  toolCall = false,
): ModernJournalEvent {
  return event(
    seq,
    "assistant/message",
    {
      turn,
      step,
      message: {
        id: `assistant-${seq}`,
        role: "assistant",
        content: [
          { type: "reasoning", text: reasoning },
          { type: "text", text },
          ...(toolCall
            ? [{ type: "tool-call", id: "call-1", name: "write", arguments: '{"path":"a.txt"}' }]
            : []),
        ],
        source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
      },
      stream: [
        { type: "reasoning-chunks", time0: 1_000, index: 0, dt: [], texts: [reasoning] },
        { type: "text-chunks", time0: 1_001, index: 1, dt: [], texts: [text] },
      ],
      usage,
    },
    true,
  );
}

function toolResult(seq: number, text = "written"): ModernJournalEvent {
  return event(
    seq,
    "tool/result",
    {
      turn: 1,
      step: 1,
      message: {
        id: `tool-result-${seq}`,
        role: "tool",
        toolCallId: "call-1",
        isError: false,
        content: [{ type: "text", text }],
        source: { kind: "tool", callId: "call-1" },
      },
      meta: { diffs: [{ path: "a.txt", oldText: null, newText: "hello\n" }] },
    },
    true,
  );
}

function toolCall(seq: number): ModernJournalEvent {
  return event(seq, "tool/call", {
    turn: 1,
    step: 1,
    callId: "call-1",
    name: "write",
    arguments: '{"path":"a.txt"}',
  });
}

function completeHistory(): ModernJournalEvent[] {
  return [
    event(0, "model/selection", {
      provider: "deepseek",
      model: "deepseek-v4",
      reasoningEffort: "high",
    }),
    event(1, "turn/start", { turn: 1 }),
    event(2, "step/start", { turn: 1, step: 1 }),
    userMessage(3, ["first", "second"]),
    event(4, "request/header", {
      header: {
        config: { provider: "deepseek", model: "deepseek-v4", reasoningEffort: "high" },
      },
      reason: "initial",
    }),
    event(5, "request/context", {
      provider: "deepseek",
      model: "deepseek-v4",
      contextWindow: 128_000,
    }),
    assistantMessage(6, 1, 1, "done", "think", undefined, true),
    toolCall(7),
    toolResult(8),
    event(9, "step/end", { turn: 1, step: 1 }),
    event(10, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];
}

describe("DeepSeek Harness Modern history projection", () => {
  it("resolves and verifies the exact V4 fork prefix and its inherited marker", () => {
    const source = [
      event(0, "turn/start", { turn: 1 }),
      userMessage(1, ["first"]),
      event(2, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      event(3, "model/selection", { provider: "deepseek", model: "deepseek-v4" }),
      event(4, "permission/preset", { preset: "workspace-write" }),
      event(5, "turn/start", { turn: 2 }),
    ];
    const boundary = resolveModernForkBoundary(source, "v4-turn-end:2");

    expect(boundary).toEqual({ atSeq: 2, events: source.slice(0, 3) });
    if (!boundary) return;
    const marker = event(3, "session/end-seed", { inherited: true });
    const child = [
      ...boundary.events,
      marker,
      event(4, "sandbox/mode", { mode: "workspace-write" }),
    ];
    expect(matchesModernForkHistory(boundary.events, child)).toBe(true);
    expect(
      matchesModernForkHistory(boundary.events, [
        ...boundary.events.slice(0, 1),
        userMessage(1, ["changed"]),
        ...child.slice(2),
      ]),
    ).toBe(false);
    expect(matchesModernForkHistory(boundary.events, boundary.events)).toBe(false);
    expect(
      matchesModernForkHistory(boundary.events, [
        ...boundary.events,
        event(3, "session/end-seed", {}),
      ]),
    ).toBe(false);
    expect(
      matchesModernForkHistory(boundary.events, [
        ...boundary.events,
        marker,
        event(4, "turn/start", { turn: 2 }),
      ]),
    ).toBe(false);
    expect(resolveModernForkBoundary(source, "v4-turn-end:3")).toBeNull();
    expect(resolveModernForkBoundary(source, "v4-turn-end:02")).toBeNull();
    expect(resolveModernForkBoundary(source, "turn-end:2")).toBeNull();
  });

  it("projects complete text, reasoning, Tool, Diff, Model, Thinking and Usage history", () => {
    const projection = projectModernHistory({
      sessionId: SESSION_ID,
      events: completeHistory(),
      toolOutputLimit: 64_000,
    });

    expect(projection.snapshot.turns).toHaveLength(1);
    const turn = projection.snapshot.turns[0];
    expect(turn).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "turn:1" },
      checkpoint: { checkpointId: "v4-turn-end:10" },
      input: [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ],
      outcome: { status: "succeeded" },
    });
    expect(turn?.items.map(({ item }) => item.type)).toEqual([
      "reasoning",
      "agentMessage",
      "toolExecution",
      "fileChange",
    ]);
    expect(turn?.items[0]).toMatchObject({ item: { text: "think" } });
    expect(turn?.items[1]).toMatchObject({ item: { text: "done" } });
    expect(turn?.items[2]).toMatchObject({
      item: { toolName: "write", output: { content: [{ type: "text", text: "written" }] } },
      outcome: { status: "succeeded" },
    });
    expect(turn?.items[3]).toMatchObject({
      item: { changes: [{ path: "a.txt", kind: "add" }] },
    });
    expect(projection.snapshot.state).toMatchObject({
      nativeRef: { nativeSessionId: SESSION_ID },
      effectiveThinkingOptionId: "high",
    });
    expect(projection.incompleteTurn).toBeUndefined();
    expect(projection.lastSeq).toBe(10);
  });

  it.each([
    ["working-directory/change", "shots"],
    ["workspace-root/change", undefined],
  ])("makes local media in agent text absolute, following %s", async (change, relative) => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "codexhost-dsh-history-media-"));
    const shots = path.join(workspace, "shots");
    try {
      await mkdir(shots);
      await writeFile(path.join(shots, "a.png"), "png");
      await writeFile(path.join(shots, "b.png"), "png");
      const events = [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["show"]),
        assistantMessage(3, 1, 1, "![a](shots/a.png) `shots/b.png` ![b](b.png)", "think"),
        event(4, "step/end", { turn: 1, step: 1 }),
        event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
        event(6, change, { cwd: relative ?? shots }),
        event(7, "turn/start", { turn: 2 }),
        event(8, "step/start", { turn: 2, step: 1 }),
        userMessage(9, ["again"], "request-2"),
        assistantMessage(10, 2, 1, "![b](b.png) ![a](shots/a.png)", "think"),
        event(11, "step/end", { turn: 2, step: 1 }),
        event(12, "turn/end", { turn: 2, reason: { kind: "completed" } }),
      ];
      const agentTexts = (cwd?: string) =>
        projectModernHistory({
          sessionId: SESSION_ID,
          events,
          ...(cwd === undefined ? {} : { cwd }),
        }).snapshot.turns.flatMap(({ items }) =>
          items.flatMap(({ item }) => (item.type === "agentMessage" ? [item.text] : [])),
        );
      const a = path.join(shots, "a.png").replaceAll("\\", "/");
      const b = path.join(shots, "b.png").replaceAll("\\", "/");

      expect(agentTexts(workspace)).toEqual([
        `![a](${a}) ![b.png](${b}) ![b](b.png)`,
        `![b](${b}) ![a](${a})`,
      ]);
      expect(agentTexts()).toEqual([
        "![a](shots/a.png) `shots/b.png` ![b](b.png)",
        "![b](b.png) ![a](shots/a.png)",
      ]);

      // A journal without a header cwd still reloads with the images live output showed.
      const absolute = path.join(shots, "a.png");
      const live = new LocalMediaMarkdownStream(modernMediaRoots(undefined, undefined));
      const liveText = live.append(`see \`${absolute}\``) + live.flush();
      const reloaded = (media?: boolean) =>
        projectModernHistory({
          sessionId: SESSION_ID,
          events: [
            event(0, "turn/start", { turn: 1 }),
            event(1, "step/start", { turn: 1, step: 1 }),
            userMessage(2, ["show"]),
            assistantMessage(3, 1, 1, `see \`${absolute}\``, "think"),
            event(4, "step/end", { turn: 1, step: 1 }),
            event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
          ],
          ...(media === undefined ? {} : { media }),
        }).snapshot.turns.flatMap(({ items }) =>
          items.flatMap(({ item }) => (item.type === "agentMessage" ? [item.text] : [])),
        );
      expect(liveText).toBe(`see ![a.png](${a})`);
      expect(reloaded(true)).toEqual([liveText]);
      // Usage projections do not ask for media and keep the native text.
      expect(reloaded()).toEqual([`see \`${absolute}\``]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("keeps surface replacement copies out of the human transcript", () => {
    const replacementUser = {
      ...userMessage(3, ["model-only replacement"]),
      surfaceOp: { op: "replace" as const, startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    };
    const projection = projectModernHistory({
      sessionId: SESSION_ID,
      events: [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["visible prompt"]),
        replacementUser,
        assistantMessage(4, 1, 1, "visible answer", "visible thought"),
        event(5, "step/end", { turn: 1, step: 1 }),
        event(6, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ],
    });

    expect(projection.snapshot.turns[0]).toMatchObject({
      input: [{ type: "text", text: "visible prompt" }],
      items: [
        { item: { type: "reasoning", text: "visible thought" } },
        { item: { type: "agentMessage", text: "visible answer" } },
      ],
    });
  });

  it("keeps a late timed-question reply out of the human transcript", () => {
    // DSH 0.2.0-rc.2 steers a late answer as a sourced user message.
    const reply = {
      id: "reply-6",
      role: "user",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            kind: "answer_to_pending_question",
            tool: "ask_user_question",
            callId: "call-ask",
            questions: [{ id: "pick", question: "Pick one" }],
            answers: [{ id: "pick", selected: ["B"] }],
          }),
        },
      ],
      source: { kind: "user-question-reply", callId: "call-ask", outcome: "answered" },
    };
    const projection = projectModernHistory({
      sessionId: SESSION_ID,
      events: [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["ask"]),
        assistantMessage(3, 1, 1, "waiting", "ask first"),
        event(4, "step/end", { turn: 1, step: 1 }),
        event(5, "step/start", { turn: 1, step: 2 }),
        event(6, "agent/inbox/spliced", { target: "next-step", start: 0, inserted: [reply] }),
        event(7, "user/message", reply, true),
        assistantMessage(8, 1, 2, "Using B", "got B"),
        event(9, "step/end", { turn: 1, step: 2 }),
        event(10, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ],
    });

    expect(projection.snapshot.turns.map(({ input }) => input)).toEqual([
      [{ type: "text", text: "ask" }],
    ]);
    expect(projection.snapshot.turns[0]?.items.map(({ item }) => item.type)).toEqual([
      "reasoning",
      "agentMessage",
      "reasoning",
      "agentMessage",
    ]);
    expect(JSON.stringify(projection.snapshot)).not.toContain("answer_to_pending_question");
  });

  it("accepts the DSH 0.2.2 message sources without widening the human transcript", () => {
    const sourced = (seq: number, text: string, source: Record<string, unknown>) =>
      event(
        seq,
        "user/message",
        { id: `user-${seq}`, role: "user", content: [{ type: "text", text }], source },
        true,
      );
    const projection = projectModernHistory({
      sessionId: SESSION_ID,
      events: [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        // A LiveShare reader's prompt keeps kind `user`; the principal is attribution only.
        sourced(2, "reader prompt", {
          kind: "user",
          rpcId: "request-1",
          principal: {
            kind: "share-viewer",
            shareId: "share-1",
            actor: { providerId: "github", tenantId: "t", subjectId: "s", displayName: "Reader" },
          },
        }),
        sourced(3, "SKILL CATALOG", {
          kind: "skill-catalog",
          form: "catalog",
          incomplete: true,
          entries: [{ name: "readable", description: "found" }],
        }),
        sourced(4, "ACTION CARD STATUS", {
          kind: "action-cards",
          through: 3,
          form: "notice",
          summary: "Action card status updated",
        }),
        assistantMessage(5, 1, 1, "answer", "thought"),
        event(6, "step/end", { turn: 1, step: 1 }),
        event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ],
    });

    expect(projection.snapshot.turns.map(({ input }) => input)).toEqual([
      [{ type: "text", text: "reader prompt" }],
    ]);
    expect(JSON.stringify(projection.snapshot)).not.toMatch(/SKILL CATALOG|ACTION CARD STATUS/u);
  });

  it.each([
    [
      "a range outside the current surface",
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["visible"]),
        {
          ...userMessage(3, ["replacement"]),
          surfaceOp: { op: "replace" as const, startSeq: 1, endSeq: 1 },
          sourceEventSeqs: [1],
        },
      ],
    ],
    [
      "a reversed current range",
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["visible"]),
        userMessage(3, ["second"]),
        {
          ...userMessage(4, ["replacement"]),
          surfaceOp: { op: "replace" as const, startSeq: 3, endSeq: 2 },
          sourceEventSeqs: [2, 3],
        },
      ],
    ],
    [
      "missing shadowed provenance",
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["visible"]),
        {
          ...userMessage(3, ["replacement"]),
          surfaceOp: { op: "replace" as const, startSeq: 2, endSeq: 2 },
        },
      ],
    ],
    [
      "pre-V4 replacement coordinates",
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["visible"]),
        {
          ...userMessage(3, ["replacement"]),
          surfaceOp: { op: "replace", start: 2, end: 2 } as never,
          sourceEventSeqs: [2],
        },
      ],
    ],
    [
      "an empty source list",
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        { ...userMessage(2, ["visible"]), sourceEventSeqs: [] },
      ],
    ],
    [
      "assistant provenance",
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, ["visible"]),
        { ...assistantMessage(3, 1, 1, "answer", ""), sourceEventSeqs: [2] },
      ],
    ],
  ])("rejects a surface event with %s", (_label, events) => {
    expect(() => projectModernHistory({ sessionId: SESSION_ID, events })).toThrowError(
      ModernHistoryError,
    );
  });

  it("allows tool/result replacement to change only one current result's content", () => {
    const original = toolResult(4);
    const originalData = original.data as Record<string, unknown>;
    const originalMessage = originalData.message as Record<string, unknown>;
    const replacement = {
      ...original,
      seq: 5,
      time: 1_005,
      data: {
        ...originalData,
        message: { ...originalMessage, content: [{ type: "text", text: "pruned" }] },
      } as never,
      surfaceOp: { op: "replace" as const, startSeq: 4, endSeq: 4 },
      sourceEventSeqs: [4],
    };
    const prefix = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      assistantMessage(2, 1, 1, "writing", "plan", undefined, true),
      toolCall(3),
      original,
    ];

    expect(() =>
      projectModernHistory({ sessionId: SESSION_ID, events: [...prefix, replacement] }),
    ).not.toThrow();
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [
          ...prefix,
          {
            ...toolResult(5),
            surfaceOp: { op: "replace", startSeq: 4, endSeq: 4 },
            sourceEventSeqs: [4],
          },
        ],
      }),
    ).toThrowError(ModernHistoryError);
  });

  it("keeps an incomplete Turn out of completed history and returns its exact event suffix", () => {
    const events = completeHistory().slice(0, 9);
    const projection = projectModernHistory({ sessionId: SESSION_ID, events });

    expect(projection.snapshot.turns).toEqual([]);
    expect(projection.incompleteTurn?.turn).toBe(1);
    expect(projection.incompleteTurn?.events).toEqual(events.slice(1));
    expect(projection.incompleteTurn?.events.map(({ seq }) => seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });

  it("skips only unknown ignorable events and refuses unknown required events", () => {
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [{ ...event(0, "plugin/future", { any: true }), ignorable: true }],
      }),
    ).not.toThrow();
    // V4 keeps an ignorable future event's surface metadata opaque.
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [
          {
            ...event(0, "plugin/future", { any: true }),
            ignorable: true,
            surfaceOp: "append",
          },
        ],
      }),
    ).not.toThrow();
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [event(0, "plugin/future", { any: true })],
      }),
    ).toThrowError(ModernHistoryError);
  });

  it.each([
    ["known profile", event(0, "plan/mode", { active: "yes" })],
    ["agent inbox", event(0, "agent/inbox/spliced", { target: "later", start: 0, inserted: [] })],
    ["approval", event(0, "approval/decided", { id: "approval-1", outcome: "yes" })],
    [
      "command",
      event(0, "command/run", {
        commandId: "command-1",
        name: "goal",
        source: { kind: "automation" },
      }),
    ],
    [
      "hook",
      event(0, "hook/invoked", {
        turn: 1,
        point: "PreToolUse",
        dialect: "other",
        handlerId: "hook-1",
      }),
    ],
    [
      "LLM retry",
      event(0, "llm/retry", {
        retryId: "retry-1",
        turn: 1,
        step: 1,
        provider: "deepseek",
        mode: "sometimes",
        policyKey: "default",
        retry: 1,
        delayMs: 1,
        failure: { message: "failed", code: "FAIL" },
      }),
    ],
    [
      "session title",
      event(0, "session/title", {
        title: "Title",
        messageSeqs: [0],
        source: { kind: "unknown" },
      }),
    ],
    ["todo", event(0, "todo/write", { todos: [{ content: "x", status: "working" }] })],
    [
      "workflow",
      event(0, "tool-workflow/agent-end", {
        runId: "run-1",
        seq: 1,
        outcome: "unknown",
      }),
    ],
    [
      "PTC dispatch",
      event(0, "tool/ptc-dispatch", {
        rootCallId: "root",
        parentCallId: "parent",
        subCallId: "sub",
        name: "read",
        arguments: {},
        isError: "no",
        content: [],
      }),
    ],
    ["core boundary", event(0, "turn/start", { turn: 2 })],
    [
      "surface metadata",
      event(0, "user/message", {
        id: "u",
        role: "user",
        content: [{ type: "text", text: "x" }],
        source: { kind: "user" },
      }),
    ],
  ])("refuses malformed %s events", (_label, malformed) => {
    expect(() => projectModernHistory({ sessionId: SESSION_ID, events: [malformed] })).toThrowError(
      ModernHistoryError,
    );
  });

  it("accepts the fractional jittered delay DSH records for an LLM retry (#367)", () => {
    expect(() =>
      projectModernHistory({ sessionId: SESSION_ID, events: [llmRetry(462.36616349221646)] }),
    ).not.toThrow();
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "462"])(
    "refuses an LLM retry delay of %s",
    (delayMs) => {
      expect(() =>
        projectModernHistory({ sessionId: SESSION_ID, events: [llmRetry(delayMs)] }),
      ).toThrowError(ModernHistoryError);
    },
  );

  it("accepts canonical delegated sandbox and approval sources", () => {
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [
          event(0, "sandbox/mode", {
            mode: "workspace-write",
            source: "delegation",
          }),
          event(1, "approval/policy", { policy: "never", source: "delegation" }),
        ],
      }),
    ).not.toThrow();
  });

  it("accepts approval/asked events that include DSH displayReason (#650)", () => {
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [
          event(0, "approval/asked", {
            id: "approval-1",
            toolName: "bash",
            callId: "call-esc",
            reason: "escalate sandbox to danger-full-access",
            displayReason: {
              en: "Allow this operation with danger-full-access permissions",
              zh: "允许本次操作使用 danger-full-access 权限",
            },
          }),
          event(1, "approval/decided", { id: "approval-1", outcome: "allowed-once" }),
        ],
      }),
    ).not.toThrow();
  });

  it("validates paired command lifecycle and earlier non-command source references", () => {
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [
          event(0, "plan/mode", { active: true }),
          event(1, "command/run", {
            commandId: "command-1",
            name: "plan",
            args: " on",
            source: { kind: "user" },
          }),
          event(2, "command/done", {
            commandId: "command-1",
            kind: "success",
            sourceEventSeq: 0,
          }),
          event(3, "command/run", {
            commandId: "command-incomplete",
            name: "compact",
            source: { kind: "user" },
          }),
        ],
      }),
    ).not.toThrow();
  });

  it.each([
    [
      "duplicate run",
      [
        event(0, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
        event(1, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
      ],
    ],
    ["orphan done", [event(0, "command/done", { commandId: "command-1", kind: "success" })]],
    [
      "duplicate done",
      [
        event(0, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
        event(1, "command/done", { commandId: "command-1", kind: "success" }),
        event(2, "command/done", { commandId: "command-1", kind: "success" }),
      ],
    ],
    [
      "command source",
      [
        event(0, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
        event(1, "command/done", {
          commandId: "command-1",
          kind: "success",
          sourceEventSeq: 0,
        }),
      ],
    ],
    [
      "non-prior source",
      [
        event(0, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
        event(1, "command/done", {
          commandId: "command-1",
          kind: "success",
          sourceEventSeq: 1,
        }),
      ],
    ],
    [
      "error source",
      [
        event(0, "plan/mode", { active: false }),
        event(1, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
        event(2, "command/done", {
          commandId: "command-1",
          kind: "error",
          text: "failed",
          sourceEventSeq: 0,
        }),
      ],
    ],
    [
      "empty error",
      [
        event(0, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user" },
        }),
        event(1, "command/done", {
          commandId: "command-1",
          kind: "error",
          text: "   ",
        }),
      ],
    ],
    [
      "extra source field",
      [
        event(0, "command/run", {
          commandId: "command-1",
          name: "plan",
          source: { kind: "user", extra: true },
        }),
      ],
    ],
  ] as const)("rejects invalid command lifecycle: %s", (_label, events) => {
    expect(() => projectModernHistory({ sessionId: SESSION_ID, events })).toThrowError(
      ModernHistoryError,
    );
  });

  it("accepts empty workflow agent labels and phases but rejects non-strings", () => {
    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [
          event(0, "tool-workflow/agent-start", {
            runId: "run-1",
            seq: 1,
            label: "",
            phase: "",
            childId: "child-1",
          }),
        ],
      }),
    ).not.toThrow();
    for (const malformed of [
      { runId: "run-1", seq: 1, label: 1, childId: "child-1" },
      { runId: "run-1", seq: 1, label: "", phase: 1, childId: "child-1" },
    ]) {
      expect(() =>
        projectModernHistory({
          sessionId: SESSION_ID,
          events: [event(0, "tool-workflow/agent-start", malformed)],
        }),
      ).toThrowError(ModernHistoryError);
    }
  });

  it("rejects gaps, overlapping boundaries and bounded-work overflow", () => {
    const validator = new ModernEventValidator();
    expect(() => validator.accept(event(1, "session/end-seed", {}))).toThrowError(
      ModernHistoryError,
    );

    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [event(0, "turn/start", { turn: 1 }), event(1, "turn/start", { turn: 2 })],
      }),
    ).toThrowError(ModernHistoryError);

    expect(() =>
      projectModernHistory({
        sessionId: SESSION_ID,
        events: [event(0, "session/end-seed", {}), event(1, "session/end-seed", {})],
        maxEvents: 1,
      }),
    ).toThrowError(ModernHistoryError);
  });

  it("accepts a trace id on native retry and terminal failures", () => {
    const failure = { message: "provider error", code: "SERVER", traceId: "trace-1" };
    const validator = new ModernEventValidator();
    validator.accept(llmRetry(100, failure));
    validator.accept(event(1, "turn/start", { turn: 1 }));
    expect(() =>
      validator.accept(
        event(2, "turn/end", { turn: 1, reason: { kind: "error", error: failure } }),
      ),
    ).not.toThrow();
  });

  it("accepts the recorded DSH image-offload failure in an assistant attempt", () => {
    const recorded = {
      type: "assistant/attempt",
      seq: 5072,
      time: 1796883857351,
      data: {
        turn: 25,
        step: 4,
        stream: [
          {
            type: "chunk",
            time: 1796883857351,
            chunk: {
              type: "finish",
              reason: {
                kind: "error",
                failure: {
                  message:
                    "pi-ai request images exceed the route image budget; 10 more oldest occurrence(s) must be offloaded.",
                  code: "IMAGE_OFFLOAD_REQUIRED",
                  offloadImages: 10,
                },
              },
            },
          },
        ],
      },
    };
    const validator = new ModernEventValidator();
    validator.accept(event(0, "turn/start", { turn: 1 }));
    validator.accept(event(1, "step/start", { turn: 1, step: 1 }));

    // Rebase only the journal position to fit the minimal history prefix.
    expect(() =>
      validator.accept({
        ...recorded,
        seq: 2,
        data: { ...recorded.data, turn: 1, step: 1 },
      }),
    ).not.toThrow();
  });

  it.each([0, 10, Number.MAX_SAFE_INTEGER])(
    "accepts a Turn error with offloadImages=%s",
    (offloadImages) => {
      const events = [
        event(0, "turn/start", { turn: 1 }),
        event(1, "turn/end", {
          turn: 1,
          reason: {
            kind: "error",
            error: {
              message: "image budget exceeded",
              code: "IMAGE_OFFLOAD_REQUIRED",
              offloadImages,
            },
          },
        }),
      ];
      const projection = projectModernHistory({ sessionId: SESSION_ID, events });
      expect(projection.snapshot.turns[0]?.outcome).toMatchObject({ status: "failed" });
    },
  );

  it.each(["assistant/attempt", "turn/end"])("rejects malformed offloadImages in %s", (type) => {
    for (const offloadImages of [-1, "10", 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const failure = {
        message: "image budget exceeded",
        code: "IMAGE_OFFLOAD_REQUIRED",
        offloadImages,
      };
      const events =
        type === "assistant/attempt"
          ? [
              event(0, "turn/start", { turn: 1 }),
              event(1, "step/start", { turn: 1, step: 1 }),
              event(2, type, {
                turn: 1,
                step: 1,
                stream: [
                  {
                    type: "chunk",
                    time: 1796883857351,
                    chunk: { type: "finish", reason: { kind: "error", failure } },
                  },
                ],
              }),
            ]
          : [
              event(0, "turn/start", { turn: 1 }),
              event(1, type, { turn: 1, reason: { kind: "error", error: failure } }),
            ];
      expect(() => projectModernHistory({ sessionId: SESSION_ID, events })).toThrow(
        /offloadImages must be a safe integer greater than or equal to 0/u,
      );
    }
  });

  it("redacts credential-shaped native Turn failures", () => {
    const secret = "TURN_SECRET_CANARY";
    const events = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "turn/end", {
        turn: 1,
        reason: {
          kind: "error",
          error: { message: `api_key=${secret}`, code: "FAILED" },
        },
      }),
    ];
    const projection = projectModernHistory({ sessionId: SESSION_ID, events });
    expect(JSON.stringify(projection.snapshot)).not.toContain(secret);
    expect(projection.snapshot.turns[0]?.outcome).toMatchObject({ status: "failed" });
  });

  it("ignores malformed Usage telemetry without changing valid Usage or Turn outcome", () => {
    const usageAttempt = (seq: number, usage: Record<string, unknown>) =>
      event(seq, "assistant/attempt", {
        turn: 1,
        step: 1,
        stream: [{ type: "chunk", time: 1_000 + seq, chunk: { type: "usage", usage } }],
      });
    const events = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, ["hello"]),
      usageAttempt(3, { inputTokens: 4, outputTokens: 2 }),
      usageAttempt(4, { inputTokens: "broken", outputTokens: 99 }),
      assistantMessage(5, 1, 1, "done", "think", {
        inputTokens: 10,
        outputTokens: "broken",
      }),
      event(6, "step/end", { turn: 1, step: 1 }),
      event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ];

    const projection = projectModernHistory({ sessionId: SESSION_ID, events });
    expect(projection.snapshot.turns[0]?.outcome).toEqual({ status: "succeeded" });
  });
});

function llmRetry(
  delayMs: unknown,
  failure = { message: "502 status code (no body)", code: "SERVER" },
) {
  return event(0, "llm/retry", {
    retryId: "retry-1",
    turn: 1,
    step: 1,
    provider: "deepseek",
    mode: "normal",
    policyKey: "default",
    retry: 1,
    maxRetries: 5,
    delayMs,
    failure,
  });
}
