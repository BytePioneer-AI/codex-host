import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import type {
  BackgroundTaskSummary,
  PermissionUpdate,
  Query,
  SDKMessage,
  SessionCronSummary,
  StopHookInput,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import { harnessThinkingOptionIdSchema } from "@codexhost/shared-contracts";

import {
  ClaudeSdkModelInspector,
  ClaudeSdkTransport,
  type ClaudeSdkTransportOptions,
} from "../src/sdk-transport.js";
import {
  ClaudeSteerMissedTurnError,
  type ClaudeTransportTurnResult,
  type ClaudeTurnEvent,
} from "../src/transport.js";
import { FakeQuery } from "./fake-sdk-query.js";

type QueryInput = Parameters<NonNullable<ClaudeSdkTransportOptions["queryFactory"]>>[0];

function fixture(
  openMode: "create" | "resume" = "create",
  permissionMode: ClaudeSdkTransportOptions["permissionMode"] = "default",
  thinkingOptionId = harnessThinkingOptionIdSchema.parse("auto"),
  environment?: NodeJS.ProcessEnv,
  allowDangerouslySkipPermissions = true,
) {
  const fakeQuery = new FakeQuery();
  let queryInput: QueryInput | undefined;
  const queryFactory: NonNullable<ClaudeSdkTransportOptions["queryFactory"]> = vi.fn((input) => {
    queryInput = input;
    return fakeQuery as unknown as Query;
  });
  const onFault = vi.fn();
  const onPermissionModeChanged = vi.fn();
  const onPlanLimit = vi.fn();
  const transport = new ClaudeSdkTransport({
    command: process.execPath,
    ...(environment ? { environment } : {}),
    cwd: process.cwd(),
    sessionId: "00000000-0000-4000-8000-000000000001",
    openMode,
    permissionMode,
    thinkingOptionId,
    allowDangerouslySkipPermissions,
    closeTimeoutMs: 100,
    onPermissionModeChanged,
    onFault,
    onPlanLimit,
    queryFactory,
  });
  return {
    fakeQuery,
    onFault,
    onPermissionModeChanged,
    onPlanLimit,
    queryFactory,
    queryInput: () => {
      if (!queryInput) throw new Error("SDK query was not created");
      return queryInput;
    },
    transport,
  };
}

interface RecordedAutonomousTurn {
  nativeTurnKey: string;
  events: ClaudeTurnEvent[];
  result?: ClaudeTransportTurnResult;
}

/** Records each autonomous Turn as the Transport streams it: start, live events, Terminal. */
function recordAutonomousTurns(transport: ClaudeSdkTransport): RecordedAutonomousTurn[] {
  const turns: RecordedAutonomousTurn[] = [];
  const current = (): RecordedAutonomousTurn => {
    const turn = turns.at(-1);
    if (!turn || turn.result) throw new Error("Autonomous output arrived outside a started Turn");
    return turn;
  };
  transport.setAutonomousTurnHandler({
    start: (nativeTurnKey) => {
      if (turns.at(-1) && !turns.at(-1)?.result) throw new Error("Autonomous Turns overlapped");
      turns.push({ nativeTurnKey, events: [] });
    },
    onEvent: (event) => current().events.push(event),
    onTerminal: (result) => {
      current().result = result;
    },
  });
  return turns;
}

function ended(turns: readonly RecordedAutonomousTurn[]): RecordedAutonomousTurn[] {
  return turns.filter((turn) => turn.result !== undefined);
}

function texts(events: readonly ClaudeTurnEvent[]): string[] {
  return events.flatMap((event) => (event.type === "text.delta" ? [event.delta] : []));
}

function completeTurn(fakeQuery: FakeQuery): void {
  fakeQuery.push({
    type: "result",
    subtype: "success",
    is_error: false,
    terminal_reason: "completed",
  } as unknown as SDKMessage);
}

function pushPartialText(
  fakeQuery: FakeQuery,
  text: string,
  uuid = "00000000-0000-4000-8000-000000000020",
): void {
  fakeQuery.push({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    parent_tool_use_id: null,
    uuid,
    session_id: "00000000-0000-4000-8000-000000000001",
  } as unknown as SDKMessage);
}

function pushAssistantText(
  fakeQuery: FakeQuery,
  text: string,
  uuid = "00000000-0000-4000-8000-000000000021",
): void {
  fakeQuery.push({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    uuid,
    session_id: "00000000-0000-4000-8000-000000000001",
  } as unknown as SDKMessage);
}

function options(value: ReturnType<typeof fixture>): NonNullable<QueryInput["options"]> {
  const queryOptions = value.queryInput().options;
  if (!queryOptions) throw new Error("SDK query options are missing");
  return queryOptions;
}

function questionInput() {
  return {
    questions: [
      {
        question: "Which path?",
        header: "Path",
        options: [
          { label: "Alpha", description: "First", preview: "ignored" },
          { label: "Beta", description: "Second" },
        ],
        multiSelect: false,
      },
    ],
  };
}

describe("ClaudeSdkTransport context Usage", () => {
  it("reads the stable Query context operation and rejects invalid observations", async () => {
    const value = fixture();

    await expect(value.transport.getContextUsage()).resolves.toBeNull();
    expect(value.fakeQuery.getContextUsage).not.toHaveBeenCalled();

    await value.transport.start();
    await expect(value.transport.getContextUsage()).resolves.toEqual({
      usedTokens: 40,
      maxTokens: 200,
      model: "runtime-model",
    });
    expect(value.fakeQuery.getContextUsage).toHaveBeenLastCalledWith({ detail: "full" });

    await value.transport.getContextUsage("summary");
    expect(value.fakeQuery.getContextUsage).toHaveBeenLastCalledWith({ detail: "summary" });

    value.fakeQuery.getContextUsage.mockResolvedValueOnce({
      totalTokens: -1,
      maxTokens: 0,
      model: "",
    });
    await expect(value.transport.getContextUsage()).rejects.toThrow("invalid values");

    value.fakeQuery.getContextUsage.mockRejectedValueOnce(new Error("context unavailable"));
    await expect(value.transport.getContextUsage()).rejects.toThrow("context unavailable");
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport plan-limit forwarding", () => {
  it("forwards a tracked rate-limit event regardless of active Turn state", async () => {
    const value = fixture();
    await value.transport.start();

    value.fakeQuery.push({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "five_hour",
        unifiedWindows: {
          five_hour: { utilization: 0.45, resetsAt: 1_787_674_200 },
          seven_day: { utilization: 0.1, resetsAt: 1_787_940_000 },
        },
      },
      uuid: "00000000-0000-4000-8000-000000000099",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.onPlanLimit).toHaveBeenCalledOnce());
    expect(value.onPlanLimit).toHaveBeenCalledWith({
      fiveHour: { utilizationPercent: 45, resetsAtUnix: 1_787_674_200 },
      sevenDay: { utilizationPercent: 10, resetsAtUnix: 1_787_940_000 },
    });
    await value.transport.close();
  });

  it("does not forward an untracked rate-limit type", async () => {
    const value = fixture();
    await value.transport.start();

    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000023",
      (event) => events.push(event),
    );
    value.fakeQuery.push({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", rateLimitType: "overage", utilization: 45 },
      uuid: "00000000-0000-4000-8000-000000000099",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    completeTurn(value.fakeQuery);
    await turn;
    expect(value.onPlanLimit).not.toHaveBeenCalled();
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport text reconciliation", () => {
  it("keeps a permission-denial Tool loop successful when text surrounds the callback", async () => {
    const value = fixture();
    await value.transport.start();
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000022",
      (event) => events.push(event),
    );

    pushPartialText(value.fakeQuery, "before");
    pushAssistantText(value.fakeQuery, "before tool\n");
    await vi.waitFor(() => {
      expect(events.filter(({ type }) => type === "text.delta")).toEqual([
        {
          type: "text.delta",
          messageId: "00000000-0000-4000-8000-000000000020",
          delta: "before",
        },
        {
          type: "text.delta",
          messageId: "00000000-0000-4000-8000-000000000020",
          delta: " tool\n",
        },
      ]);
    });

    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const permission = canUseTool(
      "Edit",
      { file_path: "/synthetic/file" },
      {
        signal: new AbortController().signal,
        toolUseID: "text-loop-tool",
        requestId: "text-loop-control",
        displayName: "Edit file",
      },
    );
    const approval = events.find(
      (event) => event.type === "interaction.requested" && event.request.type === "approval",
    );
    if (!approval || approval.type !== "interaction.requested") {
      throw new Error("Approval was not emitted");
    }
    await value.transport.respondToInteraction({
      type: "approval",
      requestId: approval.request.requestId,
      decision: "deny",
    });
    await expect(permission).resolves.toMatchObject({
      behavior: "deny",
      decisionClassification: "user_reject",
    });

    pushPartialText(value.fakeQuery, "after", "00000000-0000-4000-8000-000000000023");
    pushAssistantText(value.fakeQuery, "after denial", "00000000-0000-4000-8000-000000000024");
    completeTurn(value.fakeQuery);

    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(
      events.flatMap((event) => (event.type === "text.delta" ? [event.delta] : [])).join(""),
    ).toBe("before tool\nafter denial");
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });

  it("publishes one automatic Compaction lifecycle before continued text", async () => {
    const value = fixture();
    await value.transport.start();
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000024",
      (event) => events.push(event),
    );

    value.fakeQuery.push({
      type: "system",
      subtype: "status",
      status: "compacting",
      uuid: "00000000-0000-4000-8000-000000000025",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "system",
      subtype: "status",
      status: null,
      compact_result: "success",
      uuid: "00000000-0000-4000-8000-000000000026",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 180, post_tokens: 30 },
      uuid: "00000000-0000-4000-8000-000000000027",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    pushAssistantText(value.fakeQuery, "continued", "00000000-0000-4000-8000-000000000028");
    completeTurn(value.fakeQuery);

    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(events).toEqual([
      { type: "compaction.started" },
      { type: "compaction.completed", outcome: "succeeded" },
      {
        type: "text.delta",
        messageId: "00000000-0000-4000-8000-000000000028",
        delta: "continued",
      },
      {
        type: "message.completed",
        messageId: "00000000-0000-4000-8000-000000000028",
        checkpointId: "00000000-0000-4000-8000-000000000028",
      },
    ]);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });

  it("sends compact as /compact on the SDK input stream", async () => {
    const value = fixture();
    await value.transport.start();
    const events: ClaudeTurnEvent[] = [];
    const compact = value.transport.compact(
      "00000000-0000-4000-8000-000000000043",
      "Keep implementation details",
      (event) => events.push(event),
    );
    const prompt = value.queryInput().prompt;
    if (typeof prompt === "string" || prompt === undefined) {
      throw new Error("SDK compact prompt stream was not configured");
    }
    const submitted = await prompt[Symbol.asyncIterator]().next();
    expect(submitted.value).toMatchObject({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000043",
      message: { role: "user", content: "/compact Keep implementation details" },
    });

    value.fakeQuery.push({
      type: "system",
      subtype: "status",
      status: "compacting",
      uuid: "00000000-0000-4000-8000-000000000040",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "system",
      subtype: "status",
      status: null,
      compact_result: "success",
      uuid: "00000000-0000-4000-8000-000000000041",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    completeTurn(value.fakeQuery);

    await expect(compact).resolves.toEqual({ status: "succeeded" });
    expect(events).toEqual([
      { type: "compaction.started" },
      { type: "compaction.completed", outcome: "succeeded" },
    ]);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });

  it("sends init and recap as slash commands on the SDK input stream", async () => {
    const value = fixture();
    await value.transport.start();
    const prompt = value.queryInput().prompt;
    if (typeof prompt === "string" || prompt === undefined) {
      throw new Error("SDK command prompt stream was not configured");
    }
    const iterator = prompt[Symbol.asyncIterator]();

    const init = value.transport.init("00000000-0000-4000-8000-000000000044", () => undefined);
    expect((await iterator.next()).value).toMatchObject({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000044",
      message: { role: "user", content: "/init" },
    });
    completeTurn(value.fakeQuery);
    await expect(init).resolves.toEqual({ status: "succeeded" });

    const recapEvents: ClaudeTurnEvent[] = [];
    const recap = value.transport.recap("00000000-0000-4000-8000-000000000045", (event) =>
      recapEvents.push(event),
    );
    expect((await iterator.next()).value).toMatchObject({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000045",
      message: { role: "user", content: "/recap" },
    });
    value.fakeQuery.push({
      type: "system",
      subtype: "local_command_output",
      content: "Built compact command and subagent projection.",
      uuid: "00000000-0000-4000-8000-000000000042",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    completeTurn(value.fakeQuery);
    await expect(recap).resolves.toEqual({ status: "succeeded" });
    expect(recapEvents).toEqual([
      {
        type: "text.delta",
        messageId: "00000000-0000-4000-8000-000000000042",
        delta: "Built compact command and subagent projection.",
      },
      {
        type: "message.completed",
        messageId: "00000000-0000-4000-8000-000000000042",
        checkpointId: "00000000-0000-4000-8000-000000000042",
        localCommand: true,
      },
    ]);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport Tool interpretation", () => {
  it("publishes correlated Tool and reliable native file events before the terminal", async () => {
    const value = fixture();
    await value.transport.start();
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000030",
      (event) => events.push(event),
    );

    value.fakeQuery.push({
      type: "assistant",
      uuid: "00000000-0000-4000-8000-000000000031",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_use",
            id: "edit-1",
            name: "Edit",
            input: { file_path: "/synthetic/sample.txt" },
          },
        ],
      },
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "tool_progress",
      tool_use_id: "edit-1",
      tool_name: "Edit",
      parent_tool_use_id: null,
      elapsed_time_seconds: 0.5,
      uuid: "00000000-0000-4000-8000-000000000032",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as SDKMessage);
    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000033",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: "edit-1",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "edit-1", content: "edited", is_error: false },
        ],
      },
      tool_use_result: {
        filePath: "/synthetic/sample.txt",
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ["-old", "+new"],
          },
        ],
      },
    } as unknown as SDKMessage);
    completeTurn(value.fakeQuery);

    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(events).toEqual([
      {
        type: "tool.started",
        callId: "edit-1",
        toolName: "Edit",
        arguments: { file_path: "/synthetic/sample.txt" },
      },
      {
        type: "message.completed",
        messageId: "00000000-0000-4000-8000-000000000031",
        checkpointId: "00000000-0000-4000-8000-000000000031",
      },
      { type: "tool.progress", callId: "edit-1", elapsedMs: 500 },
      {
        type: "tool.completed",
        callId: "edit-1",
        toolName: "Edit",
        outputText: "edited",
        isError: false,
        fileChange: {
          path: "/synthetic/sample.txt",
          kind: "update",
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: ["-old", "+new"],
            },
          ],
        },
      },
    ]);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });

  it("loads the same setting sources as the Claude Code CLI", async () => {
    const value = fixture();
    await value.transport.start();
    expect(options(value)).not.toHaveProperty("settingSources");
    await value.transport.close();
  });

  it("uses the Claude Code default system prompt for formal sessions", async () => {
    const value = fixture();
    await value.transport.start();
    expect(options(value).systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
    await value.transport.close();
  });

  it("publishes Agent delegation while hiding nested Subagent execution", async () => {
    const value = fixture();
    await value.transport.start();
    expect(options(value).forwardSubagentText).toBe(true);
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "delegate",
      "00000000-0000-4000-8000-000000000034",
      (event) => events.push(event),
    );

    value.fakeQuery.push({
      type: "assistant",
      uuid: "00000000-0000-4000-8000-000000000035",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      message: {
        id: "root-agent-message",
        content: [
          {
            type: "tool_use",
            id: "agent-1",
            name: "Agent",
            input: {
              description: "Inspect implementation",
              subagent_type: "Explore",
              run_in_background: true,
              prompt: "private prompt",
            },
          },
        ],
      },
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "agent-1",
      description: "Inspect implementation",
      subagent_type: "Explore",
      uuid: "00000000-0000-4000-8000-000000000036",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "assistant",
      uuid: "00000000-0000-4000-8000-000000000037",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: "agent-1",
      message: {
        id: "nested-message",
        content: [
          { type: "text", text: "nested text" },
          { type: "tool_use", id: "nested-read", name: "Read", input: {} },
        ],
      },
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000038",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: "agent-1",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "nested-read",
            content: "nested contents",
            is_error: false,
          },
        ],
      },
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000039",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: "agent-1",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "agent-1",
            content: "Agent launched successfully",
            is_error: false,
          },
        ],
      },
    } as unknown as SDKMessage);
    completeTurn(value.fakeQuery);

    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(events).toEqual([
      {
        type: "subagent.started",
        operation: "spawn",
        callId: "agent-1",
        description: "Inspect implementation",
        prompt: "private prompt",
        role: "Explore",
        background: true,
      },
      {
        type: "message.completed",
        messageId: "root-agent-message",
        checkpointId: "00000000-0000-4000-8000-000000000035",
      },
      {
        type: "subagent.updated",
        callId: "agent-1",
        status: "running",
        description: "Inspect implementation",
        role: "Explore",
        nativeSubagentId: "task-1",
      },
      { type: "subagent.transcript.changed", callId: "agent-1" },
      { type: "subagent.transcript.changed", callId: "agent-1" },
      { type: "subagent.transcript.changed", callId: "agent-1" },
      {
        type: "subagent.completed",
        callId: "agent-1",
        isError: false,
        resultSummary: "Agent launched successfully",
      },
    ]);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport autonomous task continuation", () => {
  it("publishes Root output produced after a background task notification", async () => {
    const value = fixture();
    const autonomous = recordAutonomousTurns(value.transport);
    const threadEvents: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => threadEvents.push(event));
    await value.transport.start();

    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000040",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      origin: { kind: "task-notification" },
      message: {
        role: "user",
        content:
          "<task-notification><task-id>native-agent-1</task-id><tool-use-id>send-1</tool-use-id><summary>Analysis complete</summary></task-notification>",
      },
    } as unknown as SDKMessage);
    pushPartialText(
      value.fakeQuery,
      "Background analysis result",
      "00000000-0000-4000-8000-000000000041",
    );
    pushAssistantText(
      value.fakeQuery,
      "Background analysis result",
      "00000000-0000-4000-8000-000000000042",
    );
    completeTurn(value.fakeQuery);

    await vi.waitFor(() => expect(ended(autonomous)).toHaveLength(1));
    expect(threadEvents).toEqual([
      {
        type: "subagent.settled",
        callId: "send-1",
        nativeSubagentId: "native-agent-1",
        status: "completed",
        resultSummary: "Analysis complete",
      },
    ]);
    expect(autonomous[0]).toMatchObject({
      nativeTurnKey: "00000000-0000-4000-8000-000000000040",
      result: { status: "succeeded" },
      events: [
        { type: "text.delta", delta: "Background analysis result" },
        { type: "message.completed" },
      ],
    });
    await value.transport.close();
  });

  it("preserves a failed task-notification whose user content is text blocks", async () => {
    const value = fixture();
    const autonomous = recordAutonomousTurns(value.transport);
    const threadEvents: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => threadEvents.push(event));
    await value.transport.start();

    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000050",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      origin: { kind: "task-notification" },
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "<task-notification><task-id>a78414260bd2f9554</task-id><status>failed</status><summary>Agent failed</summary></task-notification>",
          },
        ],
      },
    } as unknown as SDKMessage);
    pushAssistantText(value.fakeQuery, "Continuation", "00000000-0000-4000-8000-000000000051");
    completeTurn(value.fakeQuery);

    await vi.waitFor(() => expect(ended(autonomous)).toHaveLength(1));
    expect(threadEvents).toEqual([
      {
        type: "subagent.settled",
        nativeSubagentId: "a78414260bd2f9554",
        status: "failed",
        resultSummary: "Agent failed",
      },
    ]);
    expect(autonomous[0]?.events.filter((event) => event.type === "subagent.settled")).toEqual([]);
    await value.transport.close();
  });

  it("delivers a background task settlement whose Segment never produces a Terminal", async () => {
    const value = fixture();
    const autonomous = recordAutonomousTurns(value.transport);
    const threadEvents: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => threadEvents.push(event));
    await value.transport.start();

    // Claude may enqueue the notification without a continuation Turn: no
    // Assistant output and no Result follow. The settlement is Thread-level
    // and must still be delivered instead of being swallowed by Turn batching.
    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000060",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      origin: { kind: "task-notification" },
      message: {
        role: "user",
        content:
          "<task-notification><task-id>native-agent-late</task-id><summary>Late analysis</summary></task-notification>",
      },
    } as unknown as SDKMessage);

    await vi.waitFor(() =>
      expect(threadEvents).toEqual([
        {
          type: "subagent.settled",
          nativeSubagentId: "native-agent-late",
          status: "completed",
          resultSummary: "Late analysis",
        },
      ]),
    );
    expect(autonomous).toEqual([]);
    await value.transport.close();
  });

  it("publishes a held task-notification exactly once with its native status", async () => {
    const value = fixture();
    const events: ClaudeTurnEvent[] = [];
    const terminals: ClaudeTransportTurnResult[] = [];
    value.transport.setIdleTurnHandler({
      onEvent: (event) => events.push(event),
      onTerminal: (result) => terminals.push(result),
    });
    await value.transport.start();
    value.transport.setIdleLive(true);

    value.fakeQuery.push({
      type: "user",
      uuid: "00000000-0000-4000-8000-000000000070",
      session_id: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      origin: { kind: "task-notification" },
      message: {
        role: "user",
        content:
          "<task-notification><task-id>native-agent-interrupted</task-id><status>stopped</status><summary>Agent stopped</summary></task-notification>",
      },
    } as unknown as SDKMessage);
    pushAssistantText(
      value.fakeQuery,
      "Interruption reported",
      "00000000-0000-4000-8000-000000000071",
    );
    completeTurn(value.fakeQuery);

    await vi.waitFor(() => expect(terminals).toEqual([{ status: "succeeded" }]));
    expect(events.filter((event) => event.type === "subagent.settled")).toEqual([
      {
        type: "subagent.settled",
        nativeSubagentId: "native-agent-interrupted",
        status: "interrupted",
        resultSummary: "Agent stopped",
      },
    ]);
    await value.transport.close();
  });
});

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function pushTaskNotification(fakeQuery: FakeQuery, uuid: string, taskId: string): void {
  fakeQuery.push({
    type: "user",
    uuid,
    session_id: "00000000-0000-4000-8000-000000000001",
    parent_tool_use_id: null,
    origin: { kind: "task-notification" },
    message: {
      role: "user",
      content: `<task-notification><task-id>${taskId}</task-id><tool-use-id>toolu-${taskId}</tool-use-id><status>completed</status><summary>Command finished</summary></task-notification>`,
    },
  } as unknown as SDKMessage);
}

describe("ClaudeSdkTransport live autonomous continuation", () => {
  it("streams continuation Root output before its native Result", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const threadEvents: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => threadEvents.push(event));
    await value.transport.start();
    try {
      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      pushAssistantText(value.fakeQuery, "PART-A", "00000000-0000-4000-8000-0000000000a2");
      await vi.waitFor(() => expect(texts(turns[0]?.events ?? [])).toEqual(["PART-A"]));
      expect(turns[0]).toMatchObject({ nativeTurnKey: "00000000-0000-4000-8000-0000000000a1" });
      expect(turns[0]?.result).toBeUndefined();
      // The settlement precedes the Turn and stays Thread-level.
      expect(threadEvents).toEqual([
        expect.objectContaining({ type: "subagent.settled", nativeSubagentId: "bash-1" }),
      ]);
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(turns[0]?.result).toEqual({ status: "succeeded" });
    } finally {
      await value.transport.close();
    }
  });

  it("rejects a requested Turn while a continuation streams and keeps each Segment in its own Turn", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    value.transport.setThreadEventHandler(() => undefined);
    await value.transport.start();
    try {
      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      pushAssistantText(value.fakeQuery, "PART-A", "00000000-0000-4000-8000-0000000000a2");
      await vi.waitFor(() => expect(texts(turns[0]?.events ?? [])).toEqual(["PART-A"]));

      await expect(
        value.transport.runTurn("user message", "00000000-0000-4000-8000-0000000000b1", () => {
          throw new Error("The continuation must not reach a requested Turn");
        }),
      ).rejects.toThrow("Claude SDK transport is busy");

      pushAssistantText(value.fakeQuery, "PART-B", "00000000-0000-4000-8000-0000000000a3");
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(texts(turns[0]?.events ?? [])).toEqual(["PART-A", "PART-B"]);

      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000c1", "bash-2");
      pushAssistantText(value.fakeQuery, "PART-C", "00000000-0000-4000-8000-0000000000c2");
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(2));
      expect(turns[1]).toMatchObject({ nativeTurnKey: "00000000-0000-4000-8000-0000000000c1" });
      expect(texts(turns[1]?.events ?? [])).toEqual(["PART-C"]);
    } finally {
      await value.transport.close();
    }
  });

  it("lets a requested Turn take over a Segment that has no Root output yet", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    value.transport.setThreadEventHandler(() => undefined);
    await value.transport.start();
    try {
      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      await delay(10);
      const events: ClaudeTurnEvent[] = [];
      const requested = value.transport.runTurn(
        "user message",
        "00000000-0000-4000-8000-0000000000b1",
        (event) => events.push(event),
      );
      const assistantId = "00000000-0000-4000-8000-0000000000b2";
      value.fakeQuery.push({
        type: "stream_event",
        uuid: assistantId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Planning" },
        },
      } as unknown as SDKMessage);
      const reasoning = {
        type: "reasoning.delta",
        messageId: `${assistantId}:thinking:0`,
        delta: "Planning",
      };
      await vi.waitFor(() => expect(events).toContainEqual(reasoning));
      pushAssistantText(value.fakeQuery, "ANSWER", assistantId);
      completeTurn(value.fakeQuery);
      await expect(requested).resolves.toEqual({ status: "succeeded" });
      expect(texts(events)).toEqual(["ANSWER"]);
      expect(events.filter((event) => event.type === "reasoning.delta")).toEqual([reasoning]);
      expect(turns).toEqual([]);

      // The next continuation starts fresh instead of inheriting the abandoned Segment.
      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000c1", "bash-2");
      pushAssistantText(value.fakeQuery, "PART-C", "00000000-0000-4000-8000-0000000000c2");
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(turns[0]).toMatchObject({ nativeTurnKey: "00000000-0000-4000-8000-0000000000c1" });
      expect(texts(turns[0]?.events ?? [])).toEqual(["PART-C"]);
    } finally {
      await value.transport.close();
    }
  });

  it("starts an autonomous Turn on the first thinking delta and rejects requested takeover", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    value.transport.setThreadEventHandler(() => undefined);
    await value.transport.start();
    try {
      const assistantId = "00000000-0000-4000-8000-0000000000d1";
      value.fakeQuery.push({
        type: "stream_event",
        uuid: assistantId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "pending" },
        },
      } as unknown as SDKMessage);
      const prefix = {
        type: "reasoning.delta",
        messageId: `${assistantId}:thinking:0`,
        delta: "pending",
      };
      await vi.waitFor(() => expect(turns[0]?.events).toEqual([prefix]));
      const requestedEvents: ClaudeTurnEvent[] = [];
      await expect(
        value.transport.runTurn("user message", "00000000-0000-4000-8000-0000000000d2", (event) =>
          requestedEvents.push(event),
        ),
      ).rejects.toThrow("Claude SDK transport is busy");
      value.fakeQuery.push({
        type: "stream_event",
        uuid: assistantId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: " summary" },
        },
      } as unknown as SDKMessage);
      const suffix = { ...prefix, delta: " summary" };
      await vi.waitFor(() => expect(turns[0]?.events).toEqual([prefix, suffix]));
      value.fakeQuery.push({
        type: "assistant",
        uuid: assistantId,
        parent_tool_use_id: null,
        message: {
          content: [{ type: "thinking", thinking: "pending summary", signature: "unknown" }],
        },
      } as unknown as SDKMessage);
      pushAssistantText(value.fakeQuery, "ANSWER", "00000000-0000-4000-8000-0000000000d3");
      completeTurn(value.fakeQuery);

      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      const events = turns[0]?.events ?? [];
      expect(events.filter((event) => event.type.startsWith("reasoning"))).toEqual([
        prefix,
        suffix,
        { type: "reasoning.completed", messageId: `${assistantId}:thinking:0` },
      ]);
      expect(texts(events)).toEqual(["ANSWER"]);
      expect(requestedEvents).toEqual([]);
    } finally {
      await value.transport.close();
    }
  });

  it("hands events a Segment still holds to the requested Turn that takes it over", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    await value.transport.start();
    try {
      // Without a Thread handler the settlement waits with its Segment.
      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      await delay(10);
      const events: ClaudeTurnEvent[] = [];
      const requested = value.transport.runTurn(
        "user message",
        "00000000-0000-4000-8000-0000000000b1",
        (event) => events.push(event),
      );
      expect(events).toEqual([
        expect.objectContaining({ type: "subagent.settled", nativeSubagentId: "bash-1" }),
      ]);
      completeTurn(value.fakeQuery);
      await expect(requested).resolves.toEqual({ status: "succeeded" });
      expect(turns).toEqual([]);
    } finally {
      await value.transport.close();
    }
  });

  it("does not start a Turn from Segment starts, live-task levels or untracked task frames", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    value.transport.setThreadEventHandler(() => undefined);
    await value.transport.start();
    try {
      value.fakeQuery.push({ type: "system", subtype: "init" } as unknown as SDKMessage);
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "agent-1" }],
      } as unknown as SDKMessage);
      value.fakeQuery.push({
        type: "system",
        subtype: "task_progress",
        task_id: "agent-1",
        tool_use_id: "agent-call-from-earlier-segment",
        description: "Analyze",
        usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 },
      } as unknown as SDKMessage);
      await delay(20);
      expect(turns).toEqual([]);
      // Such a Segment never blocks a request.
      const requested = value.transport.runTurn(
        "user message",
        "00000000-0000-4000-8000-0000000000b1",
        () => undefined,
      );
      completeTurn(value.fakeQuery);
      await expect(requested).resolves.toEqual({ status: "succeeded" });
      expect(turns).toEqual([]);
    } finally {
      await value.transport.close();
    }
  });

  it("interrupts a streaming continuation as a cancelled Turn", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    value.transport.setThreadEventHandler(() => undefined);
    await value.transport.start();
    try {
      await expect(value.transport.abort()).rejects.toThrow("has no active Turn");
      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      pushAssistantText(value.fakeQuery, "PART-A", "00000000-0000-4000-8000-0000000000a2");
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      await value.transport.abort();
      expect(value.fakeQuery.interrupt).toHaveBeenCalledOnce();
      value.fakeQuery.push({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_streaming",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(turns[0]?.result).toEqual({ status: "cancelled", reason: "aborted_streaming" });
      expect(value.onFault).not.toHaveBeenCalled();
    } finally {
      await value.transport.close();
    }
  });

  it("routes AskUserQuestion on a live autonomous Turn and supersedes it on native Result", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    value.transport.setThreadEventHandler(() => undefined);
    await value.transport.start();
    try {
      const canUseTool = options(value).canUseTool;
      if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");

      // Without an autonomous Segment, out-of-Turn callbacks are still denied even with a handler.
      await expect(
        canUseTool("AskUserQuestion", questionInput(), {
          signal: new AbortController().signal,
          toolUseID: "idle-question-tool",
          requestId: "idle-question-control",
        }),
      ).resolves.toMatchObject({ behavior: "deny", toolUseID: "idle-question-tool" });
      expect(turns).toEqual([]);

      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      pushAssistantText(
        value.fakeQuery,
        "Checking options",
        "00000000-0000-4000-8000-0000000000a2",
      );
      await vi.waitFor(() => expect(turns).toHaveLength(1));

      const answered = canUseTool("AskUserQuestion", questionInput(), {
        signal: new AbortController().signal,
        toolUseID: "auto-question-1",
        requestId: "auto-question-control-1",
      });
      const firstRequest = turns[0]?.events.find(
        (event) => event.type === "interaction.requested" && event.request.type === "question",
      );
      if (firstRequest?.type !== "interaction.requested") {
        throw new Error("Autonomous Question was not emitted");
      }
      await value.transport.respondToInteraction({
        type: "question",
        requestId: firstRequest.request.requestId,
        answers: { "Which path?": "Alpha" },
      });
      await expect(answered).resolves.toEqual({
        behavior: "allow",
        updatedInput: { ...questionInput(), answers: { "Which path?": "Alpha" } },
        toolUseID: "auto-question-1",
        decisionClassification: "user_temporary",
      });
      expect(turns[0]?.events.at(-1)).toEqual({
        type: "interaction.closed",
        requestId: firstRequest.request.requestId,
        reason: "responded",
      });

      const superseded = canUseTool("AskUserQuestion", questionInput(), {
        signal: new AbortController().signal,
        toolUseID: "auto-question-2",
        requestId: "auto-question-control-2",
      });
      const secondRequest = turns[0]?.events.findLast(
        (event) => event.type === "interaction.requested" && event.request.type === "question",
      );
      if (secondRequest?.type !== "interaction.requested") {
        throw new Error("Second autonomous Question was not emitted");
      }
      completeTurn(value.fakeQuery);
      await expect(superseded).resolves.toMatchObject({
        behavior: "deny",
        toolUseID: "auto-question-2",
      });
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(turns[0]?.events.at(-1)).toEqual({
        type: "interaction.closed",
        requestId: secondRequest.request.requestId,
        reason: "superseded",
      });
      expect(value.onFault).not.toHaveBeenCalled();
    } finally {
      await value.transport.close();
    }
  });

  it("starts a pending autonomous Segment on a Root callback while denying agent-scoped or malformed ones", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const threadEvents: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => threadEvents.push(event));
    await value.transport.start();
    try {
      const canUseTool = options(value).canUseTool;
      if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");

      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      await vi.waitFor(() => expect(threadEvents).toHaveLength(1));
      expect(turns).toEqual([]);

      await expect(
        canUseTool(
          "Bash",
          { command: "ls" },
          {
            signal: new AbortController().signal,
            toolUseID: "pending-agent-tool",
            requestId: "pending-agent-control",
            agentID: "agent-1",
          },
        ),
      ).resolves.toMatchObject({ behavior: "deny", toolUseID: "pending-agent-tool" });
      await expect(
        canUseTool(
          "AskUserQuestion",
          { questions: [] },
          {
            signal: new AbortController().signal,
            toolUseID: "pending-bad-question",
            requestId: "pending-bad-control",
          },
        ),
      ).resolves.toMatchObject({ behavior: "deny", toolUseID: "pending-bad-question" });
      expect(turns).toEqual([]);

      const permission = canUseTool("AskUserQuestion", questionInput(), {
        signal: new AbortController().signal,
        toolUseID: "pending-root-question",
        requestId: "pending-root-control",
      });
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({
        nativeTurnKey: "00000000-0000-4000-8000-0000000000a1",
        events: [{ type: "interaction.requested", request: { type: "question" } }],
      });
      await expect(
        value.transport.runTurn("follow-up", "00000000-0000-4000-8000-0000000000b1", () => {
          throw new Error("Busy autonomous Turn must not be taken over");
        }),
      ).rejects.toThrow("Claude SDK transport is busy");

      const requested = turns[0]?.events[0];
      if (requested?.type !== "interaction.requested") {
        throw new Error("Pending autonomous Question was not emitted");
      }
      await value.transport.respondToInteraction({
        type: "question",
        requestId: requested.request.requestId,
        answers: { "Which path?": "Beta" },
      });
      await expect(permission).resolves.toMatchObject({
        behavior: "allow",
        updatedInput: { ...questionInput(), answers: { "Which path?": "Beta" } },
        toolUseID: "pending-root-question",
      });
      pushAssistantText(value.fakeQuery, "Done", "00000000-0000-4000-8000-0000000000a2");
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(texts(turns[0]?.events ?? [])).toEqual(["Done"]);
      expect(value.onFault).not.toHaveBeenCalled();
    } finally {
      await value.transport.close();
    }
  });

  it("keeps an agent-scoped approval open across an autonomous Root terminal when held idle-live", async () => {
    const value = fixture();
    const autonomousEvents: ClaudeTurnEvent[] = [];
    const idleEvents: ClaudeTurnEvent[] = [];
    let autonomousTerminal = false;
    value.transport.setThreadEventHandler(() => undefined);
    value.transport.setIdleTurnHandler({
      onEvent: (event) => idleEvents.push(event),
      onTerminal: () => undefined,
    });
    value.transport.setAutonomousTurnHandler({
      start: () => undefined,
      onEvent: (event) => autonomousEvents.push(event),
      onTerminal: () => {
        autonomousTerminal = true;
        value.transport.setIdleLive(true);
      },
    });
    await value.transport.start();
    try {
      const canUseTool = options(value).canUseTool;
      if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");

      pushTaskNotification(value.fakeQuery, "00000000-0000-4000-8000-0000000000a1", "bash-1");
      pushAssistantText(value.fakeQuery, "Delegated", "00000000-0000-4000-8000-0000000000a2");
      await vi.waitFor(() => expect(texts(autonomousEvents)).toEqual(["Delegated"]));

      const approval = canUseTool(
        "Bash",
        { command: "ls" },
        {
          signal: new AbortController().signal,
          toolUseID: "auto-agent-tool",
          requestId: "auto-agent-control",
          displayName: "Bash",
          agentID: "agent-1",
        },
      );
      const requested = autonomousEvents.find(
        (event) => event.type === "interaction.requested" && event.agentScoped === true,
      );
      if (requested?.type !== "interaction.requested") {
        throw new Error("Agent-scoped approval was not emitted");
      }

      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(autonomousTerminal).toBe(true));
      expect(autonomousEvents.some((event) => event.type === "interaction.closed")).toBe(false);

      await value.transport.respondToInteraction({
        type: "approval",
        requestId: requested.request.requestId,
        decision: "allowOnce",
      });
      await expect(approval).resolves.toMatchObject({
        behavior: "allow",
        toolUseID: "auto-agent-tool",
      });
      expect(idleEvents).toEqual([
        {
          type: "interaction.closed",
          requestId: requested.request.requestId,
          reason: "responded",
        },
      ]);
      expect(value.onFault).not.toHaveBeenCalled();
    } finally {
      await value.transport.close();
    }
  });
});

describe("ClaudeSdkTransport process environment", () => {
  it.each([
    ["create", undefined, "codexhost-sdk"],
    ["resume", undefined, "codexhost-sdk"],
    ["create", "", "codexhost-sdk"],
    ["create", "sdk-ts", "codexhost-sdk"],
    ["create", "cli", "cli"],
    ["resume", "cli", "cli"],
  ] as const)(
    "selects the entrypoint for %s with override %j",
    async (mode, override, expected) => {
      const value = fixture(mode, "default", harnessThinkingOptionIdSchema.parse("auto"), {
        CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
        CODEXHOST_CLAUDE_CODE_ENTRYPOINT: override,
      });

      try {
        await value.transport.start();
        expect(options(value).env).toMatchObject({
          CLAUDE_CODE_ENTRYPOINT: expected,
          CLAUDE_AGENT_SDK_CLIENT_APP: "codexhost-claude-code-adapter/0.0.0",
        });
      } finally {
        await value.transport.close();
      }
    },
  );

  it("enables Claude Code task tools unless the user already chose a value", async () => {
    const enabled = fixture("create", "default", harnessThinkingOptionIdSchema.parse("auto"), {});
    await enabled.transport.start();
    expect(options(enabled).env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("1");
    expect(options(enabled).env).not.toHaveProperty("CLAUDE_CODE_ENABLE_TASKS");
    await enabled.transport.close();

    const userChoice = fixture("create", "default", harnessThinkingOptionIdSchema.parse("auto"), {
      CLAUDE_CODE_ENABLE_TODO_TOOLS: "0",
    });
    await userChoice.transport.start();
    expect(options(userChoice).env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("0");
    await userChoice.transport.close();
  });

  it("adds the Host Node runtime to the Claude process PATH", async () => {
    const value = fixture("create", "default", harnessThinkingOptionIdSchema.parse("auto"), {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    });

    await value.transport.start();
    expect(options(value).env?.PATH?.split(path.delimiter)).toContain(
      path.dirname(process.execPath),
    );
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport Permission Mode control", () => {
  it("passes the initial mode once, acknowledges bypass support, and delegates later switching", async () => {
    const value = fixture("create", "auto");

    await value.transport.start();
    expect(options(value).permissionMode).toBe("auto");
    expect(options(value).allowDangerouslySkipPermissions).toBe(true);
    expect(value.fakeQuery.setPermissionMode).not.toHaveBeenCalled();
    expect(value.transport.getPermissionMode()).toBe("auto");

    await value.transport.setPermissionMode("acceptEdits");
    expect(value.fakeQuery.setPermissionMode).toHaveBeenCalledOnce();
    expect(value.fakeQuery.setPermissionMode).toHaveBeenCalledWith("acceptEdits");
    expect(value.transport.getPermissionMode()).toBe("acceptEdits");
    await value.transport.close();
  });

  it("publishes supported native status changes and ignores modes outside the catalog", async () => {
    const value = fixture();
    await value.transport.start();

    value.fakeQuery.push({
      type: "system",
      subtype: "status",
      status: null,
      permissionMode: "acceptEdits",
    } as unknown as SDKMessage);
    await vi.waitFor(() => {
      expect(value.onPermissionModeChanged).toHaveBeenCalledWith("acceptEdits");
    });
    expect(value.transport.getPermissionMode()).toBe("acceptEdits");

    value.fakeQuery.push({
      type: "system",
      subtype: "status",
      status: null,
      permissionMode: "dontAsk",
    } as unknown as SDKMessage);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(value.onFault).not.toHaveBeenCalled();
    expect(value.transport.getPermissionMode()).toBe("acceptEdits");
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport Thinking control", () => {
  it("maps Auto, explicit effort, and Off through structured SDK settings", async () => {
    const value = fixture();

    await value.transport.start();
    expect(options(value).thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(options(value).effort).toBeUndefined();

    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("high"));
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("off"));
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("auto"));
    expect(value.fakeQuery.applyFlagSettings).toHaveBeenNthCalledWith(1, {
      alwaysThinkingEnabled: true,
      effortLevel: "high",
    });
    expect(value.fakeQuery.applyFlagSettings).toHaveBeenNthCalledWith(2, {
      alwaysThinkingEnabled: false,
    });
    expect(value.fakeQuery.applyFlagSettings).toHaveBeenNthCalledWith(3, {
      alwaysThinkingEnabled: true,
      effortLevel: null,
    });
    await value.transport.close();
  });

  it("passes explicit and disabled Thinking when creating the Query", async () => {
    const explicit = fixture("create", "default", harnessThinkingOptionIdSchema.parse("xhigh"));
    await explicit.transport.start();
    expect(options(explicit).thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(options(explicit).effort).toBe("xhigh");
    await explicit.transport.close();

    const disabled = fixture("create", "default", harnessThinkingOptionIdSchema.parse("off"));
    await disabled.transport.start();
    expect(options(disabled).thinking).toEqual({ type: "disabled" });
    expect(options(disabled).effort).toBeUndefined();
    await disabled.transport.close();
  });
});

describe("ClaudeSdkTransport root safety", () => {
  it("omits the dangerous flag when the Session cannot use bypass permissions", async () => {
    const value = fixture(
      "resume",
      "auto",
      harnessThinkingOptionIdSchema.parse("auto"),
      undefined,
      false,
    );

    await value.transport.start();
    expect(options(value).permissionMode).toBe("auto");
    expect(options(value)).not.toHaveProperty("allowDangerouslySkipPermissions");
    await value.transport.close();
  });

  it("does not pass the dangerous flag unless the caller opts in", async () => {
    const fakeQuery = new FakeQuery();
    let queryInput: QueryInput | undefined;
    const transport = new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      sessionId: "00000000-0000-4000-8000-000000000001",
      openMode: "create",
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      closeTimeoutMs: 100,
      onPermissionModeChanged: vi.fn(),
      onFault: vi.fn(),
      onPlanLimit: vi.fn(),
      queryFactory: vi.fn((input) => {
        queryInput = input;
        return fakeQuery as unknown as Query;
      }),
    });

    await transport.start();
    expect(queryInput?.options).not.toHaveProperty("allowDangerouslySkipPermissions");
    await transport.close();
  });
});

describe("ClaudeSdkTransport Model control", () => {
  it("passes the exact create-time Model to the SDK and delegates the setter without sending input", async () => {
    const value = fixture();
    const id = " provider/模型 [1m] & (test) ";
    const selected = new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      sessionId: "00000000-0000-4000-8000-000000000009",
      openMode: "create",
      model: id,
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      closeTimeoutMs: 100,
      onPermissionModeChanged: value.onPermissionModeChanged,
      onFault: value.onFault,
      onPlanLimit: value.onPlanLimit,
      queryFactory: value.queryFactory,
    });

    await selected.start();
    expect(options(value).model).toBe(id);
    await selected.setModel("sonnet");
    await selected.setModel(undefined);
    expect(value.fakeQuery.setModel).toHaveBeenNthCalledWith(1, "sonnet");
    expect(value.fakeQuery.setModel).toHaveBeenNthCalledWith(2, undefined);
    await selected.close();
  });

  it("detects Model selection without probing Context Usage", async () => {
    const value = fixture();
    value.fakeQuery.getContextUsage.mockRejectedValueOnce(new Error("must not be called"));
    const configDirectory = await mkdtemp(path.join(os.tmpdir(), "codexhost-claude-inspect-"));
    try {
      const inspector = new ClaudeSdkModelInspector({
        command: process.execPath,
        environment: { CLAUDE_CONFIG_DIR: configDirectory, PATH: process.env.PATH },
        cwd: process.cwd(),
        closeTimeoutMs: 100,
        queryFactory: value.queryFactory,
      });

      await expect(inspector.inspect()).resolves.toMatchObject({ canSelectModel: true });
      expect(value.fakeQuery.getContextUsage).not.toHaveBeenCalled();
    } finally {
      await rm(configDirectory, { recursive: true, force: true });
    }
  });

  it("inspects initialization Models with persistence disabled", async () => {
    const value = fixture();
    const configDirectory = await mkdtemp(path.join(os.tmpdir(), "codexhost-claude-inspect-"));
    const inspector = new ClaudeSdkModelInspector({
      command: process.execPath,
      environment: { CLAUDE_CONFIG_DIR: configDirectory, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      cwd: process.cwd(),
      closeTimeoutMs: 100,
      queryFactory: value.queryFactory,
    });

    try {
      await expect(inspector.inspect()).resolves.toEqual({
        models: [
          {
            value: "default",
            displayName: "Default",
            description: "Default",
            supportsAutoMode: true,
          },
        ],
        canSelectModel: true,
        canSelectPermissionMode: true,
      });
      expect(value.fakeQuery.getContextUsage).not.toHaveBeenCalled();
      expect(options(value)).toMatchObject({
        persistSession: false,
        includePartialMessages: false,
        tools: [],
        settingSources: ["user"],
      });
      expect(options(value)).not.toHaveProperty("systemPrompt");
      expect(options(value).env?.PATH?.split(path.delimiter)).toContain(
        path.dirname(process.execPath),
      );
      expect(options(value)).not.toHaveProperty("sessionId");
      expect(options(value)).not.toHaveProperty("resume");
    } finally {
      await rm(configDirectory, { recursive: true, force: true });
    }
  });

  it("merges user modelPicker.options into the inspected Model catalog", async () => {
    const value = fixture();
    value.fakeQuery.initializationResult.mockResolvedValueOnce({
      models: [
        {
          value: "default",
          displayName: "Default",
          description: "Default",
          supportsAutoMode: true,
        },
        {
          value: "sonnet",
          displayName: "Sonnet",
          description: "Sonnet",
          supportsAutoMode: true,
        },
        {
          value: "opus",
          displayName: "Opus",
          description: "Opus",
          supportsAutoMode: true,
        },
      ],
    });
    const configDirectory = await mkdtemp(path.join(os.tmpdir(), "codexhost-claude-picker-"));
    try {
      await writeFile(
        path.join(configDirectory, "settings.json"),
        JSON.stringify({
          modelPicker: {
            replaceBuiltInOptions: true,
            options: [
              {
                model: "glm-glm-5.3-cp[1m]",
                label: "glm-glm-5.3-cp (1M)",
                description: "custom gateway",
              },
              {
                model: "deepseek-v4-pro-saas[1m]",
                label: "deepseek-v4-pro-saas (1M)",
                description: "custom gateway",
                behavesAs: "sonnet",
              },
            ],
          },
        }),
      );
      const inspector = new ClaudeSdkModelInspector({
        command: process.execPath,
        environment: { CLAUDE_CONFIG_DIR: configDirectory, PATH: process.env.PATH },
        cwd: process.cwd(),
        closeTimeoutMs: 100,
        queryFactory: value.queryFactory,
      });
      await expect(inspector.inspect()).resolves.toEqual({
        models: [
          {
            value: "default",
            displayName: "Default",
            description: "Default",
            supportsAutoMode: true,
          },
          {
            value: "glm-glm-5.3-cp[1m]",
            displayName: "glm-glm-5.3-cp (1M)",
            description: "custom gateway",
          },
          {
            value: "deepseek-v4-pro-saas[1m]",
            displayName: "deepseek-v4-pro-saas (1M)",
            description: "custom gateway",
            resolvedModel: "sonnet",
          },
        ],
        canSelectModel: true,
        canSelectPermissionMode: true,
      });
    } finally {
      await rm(configDirectory, { recursive: true, force: true });
    }
  });

  it("times out a hanging Model inspection and terminates its spawned child process even when query.close throws", async () => {
    let spawnedChild:
      | ReturnType<
          NonNullable<Parameters<typeof query>[0]["options"]>["spawnClaudeCodeProcess"] &
            ((...args: never[]) => unknown)
        >
      | undefined;
    let exited = false;
    const hangingQueryFactory: typeof query = (params) => {
      const spawnChild = params.options?.spawnClaudeCodeProcess;
      if (spawnChild) {
        const child = spawnChild({
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 60_000)"],
          cwd: process.cwd(),
          env: process.env,
          signal: new AbortController().signal,
        });
        spawnedChild = child;
        child.once("exit", () => {
          exited = true;
        });
      }
      return {
        initializationResult: () => new Promise(() => undefined),
        close: () => {
          throw new Error("query.close failed");
        },
      } as unknown as ReturnType<typeof query>;
    };
    const inspector = new ClaudeSdkModelInspector({
      command: process.execPath,
      environment: process.env,
      cwd: process.cwd(),
      closeTimeoutMs: 100,
      inspectTimeoutMs: 50,
      queryFactory: hangingQueryFactory,
    });

    await expect(inspector.inspect()).rejects.toThrow("Claude SDK Model inspection timed out");
    expect(spawnedChild).toBeDefined();
    expect(exited).toBe(true);
  });

  it("spawns a non-executable .cjs script via Node in both transport and inspector spawn hooks", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-claude-cjs-spawn-"));
    const script = path.join(dir, "cli.cjs");
    await writeFile(
      script,
      [
        'process.stdout.write("spawned:" + process.argv.slice(2).join(",") + "\\n");',
        'if (process.argv.includes("--transport")) setInterval(() => {}, 10_000);',
      ].join("\n"),
      {
        mode: 0o600,
      },
    );
    const collectStdout = (
      child: {
        stdout: NodeJS.ReadableStream;
        once: (event: string, listener: () => void) => unknown;
      },
      waitForExit: boolean,
    ) =>
      new Promise<string>((resolve) => {
        let output = "";
        let stdoutEnded = false;
        let exited = false;
        let settled = false;
        const finish = (value: string) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const maybeResolve = () => {
          if (!waitForExit) {
            const newline = output.indexOf("\n");
            if (newline >= 0) finish(output.slice(0, newline));
            return;
          }
          if (stdoutEnded && exited) finish(output.trimEnd());
        };
        child.stdout.on("data", (chunk: Buffer | string) => {
          output += chunk.toString();
          maybeResolve();
        });
        child.stdout.once("end", () => {
          stdoutEnded = true;
          maybeResolve();
        });
        child.once("exit", () => {
          exited = true;
          maybeResolve();
        });
      });

    try {
      let inspectorOutput: Promise<string> | undefined;
      const inspector = new ClaudeSdkModelInspector({
        command: process.execPath,
        environment: process.env,
        cwd: dir,
        closeTimeoutMs: 200,
        inspectTimeoutMs: 2_000,
        queryFactory: (params) => {
          const child = params.options!.spawnClaudeCodeProcess!({
            command: script,
            args: ["--inspector"],
            cwd: dir,
            env: process.env,
            signal: new AbortController().signal,
          });
          inspectorOutput = collectStdout(child, true);
          return {
            initializationResult: async () => {
              await inspectorOutput;
              return { models: [] };
            },
            close: () => undefined,
          } as unknown as ReturnType<typeof query>;
        },
      });
      await inspector.inspect();
      await expect(inspectorOutput).resolves.toBe("spawned:--inspector");

      let transportOutput: Promise<string> | undefined;
      const transport = new ClaudeSdkTransport({
        sessionId: "00000000-0000-4000-8000-000000000099",
        openMode: "new",
        cwd: dir,
        command: process.execPath,
        environment: process.env,
        permissionMode: "default",
        thinkingOptionId: "high",
        closeTimeoutMs: 2_000,
        abortTimeoutMs: 200,
        onPermissionModeChanged: () => undefined,
        onPlanLimit: () => undefined,
        onFault: () => undefined,
        queryFactory: (params) => {
          const child = params.options!.spawnClaudeCodeProcess!({
            command: script,
            args: ["--transport"],
            cwd: dir,
            env: process.env,
            signal: new AbortController().signal,
          });
          transportOutput = collectStdout(child, false);
          return {
            initializationResult: async () => {
              await transportOutput;
              return { commands: [] };
            },
            accountInfo: async () => undefined,
            close: () => undefined,
            async *[Symbol.asyncIterator]() {},
          } as unknown as ReturnType<typeof query>;
        },
      });
      await transport.start();
      await expect(transportOutput).resolves.toBe("spawned:--transport");
      await transport.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ClaudeSdkTransport abort", () => {
  it("interrupts the active Query without closing the transport", async () => {
    const value = fixture();
    await value.transport.start();
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000030",
      () => undefined,
    );
    await value.transport.abort();
    expect(value.fakeQuery.interrupt).toHaveBeenCalledOnce();
    value.fakeQuery.push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
    } as unknown as SDKMessage);
    await expect(turn).resolves.toEqual({ status: "cancelled", reason: "aborted_streaming" });
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });

  it("closes the transport when interrupt does not settle", async () => {
    const value = fixture();
    value.fakeQuery.interrupt.mockImplementation(async () => new Promise(() => undefined));
    const transport = new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      sessionId: "00000000-0000-4000-8000-000000000001",
      openMode: "create",
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      closeTimeoutMs: 20,
      abortTimeoutMs: 20,
      onPermissionModeChanged: value.onPermissionModeChanged,
      onFault: value.onFault,
      onPlanLimit: value.onPlanLimit,
      queryFactory: value.queryFactory,
    });
    await transport.start();
    const turn = transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000031",
      () => undefined,
    );
    await expect(transport.abort()).rejects.toThrow("Claude SDK interrupt timed out");
    await expect(turn).rejects.toThrow("Claude SDK transport closed");
    expect(value.onFault).not.toHaveBeenCalled();
  });
});

describe("ClaudeSdkTransport Question callbacks", () => {
  it("uses caller identity for create and the same Native Session for resume", async () => {
    const created = fixture();
    await created.transport.start();
    expect(options(created)).toMatchObject({
      sessionId: "00000000-0000-4000-8000-000000000001",
    });
    expect(options(created).resume).toBeUndefined();
    await created.transport.close();

    const resumed = fixture("resume");
    await resumed.transport.start();
    expect(options(resumed)).toMatchObject({
      resume: "00000000-0000-4000-8000-000000000001",
    });
    expect(options(resumed).sessionId).toBeUndefined();
    await resumed.transport.close();
  });

  it("forwards ordered visible reasoning and text events from SDK messages", async () => {
    const value = fixture();
    await value.transport.start();
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000002",
      (event) => events.push(event),
    );
    const assistantId = "00000000-0000-4000-8000-000000000003";
    value.fakeQuery.push({
      type: "stream_event",
      uuid: assistantId,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "visible" },
      },
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "assistant",
      uuid: assistantId,
      message: {
        content: [
          { type: "thinking", thinking: "visible reasoning", signature: "ignored" },
          { type: "text", text: "answer" },
        ],
      },
    } as unknown as SDKMessage);
    completeTurn(value.fakeQuery);

    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(events).toEqual([
      { type: "reasoning.delta", messageId: `${assistantId}:thinking:0`, delta: "visible" },
      { type: "reasoning.completed", messageId: `${assistantId}:thinking:0` },
      { type: "text.delta", messageId: assistantId, delta: "answer" },
      { type: "message.completed", messageId: assistantId, checkpointId: assistantId },
    ]);
    await value.transport.close();
  });

  it("delivers streamed thinking when the native stream ends without a Result", async () => {
    const value = fixture();
    await value.transport.start();
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000002",
      (event) => events.push(event),
    );
    const assistantId = "00000000-0000-4000-8000-000000000003";
    value.fakeQuery.push({
      type: "stream_event",
      uuid: assistantId,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "unfinished" },
      },
    } as unknown as SDKMessage);
    const expected = [
      { type: "reasoning.delta", messageId: `${assistantId}:thinking:0`, delta: "unfinished" },
    ];
    await vi.waitFor(() => expect(events).toEqual(expected));
    value.fakeQuery.close();

    await expect(turn).rejects.toThrow("Claude SDK Query ended unexpectedly");
    expect(events).toEqual(expected);
    await value.transport.close();
  });

  it("does not replay autonomous thinking on stream failure without a Result", async () => {
    const value = fixture();
    const autonomous = recordAutonomousTurns(value.transport);
    await value.transport.start();
    const assistantId = "00000000-0000-4000-8000-000000000004";
    value.fakeQuery.push({
      type: "stream_event",
      uuid: assistantId,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "unfinished" },
      },
    } as unknown as SDKMessage);
    const expected = {
      nativeTurnKey: expect.stringMatching(/^autonomous-/u),
      events: [
        { type: "reasoning.delta", messageId: `${assistantId}:thinking:0`, delta: "unfinished" },
      ],
    };
    await vi.waitFor(() => expect(autonomous).toMatchObject([expected]));
    value.fakeQuery.close();

    await vi.waitFor(() => expect(value.onFault).toHaveBeenCalled());
    expect(autonomous).toMatchObject([expected]);
    await value.transport.close();
  });

  it("inherits native Tools and returns an exact AskUserQuestion PermissionResult", async () => {
    const value = fixture();
    await value.transport.start();
    const queryOptions = options(value);
    expect(queryOptions.permissionMode).toBe("default");
    expect(queryOptions).not.toHaveProperty("tools");
    expect(queryOptions.onUserDialog).toBeUndefined();
    expect(queryOptions.onElicitation).toBeUndefined();
    const canUseTool = queryOptions.canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");

    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000002",
      (event) => events.push(event),
    );
    const permission = canUseTool("AskUserQuestion", questionInput(), {
      signal: new AbortController().signal,
      toolUseID: "native-tool",
      requestId: "native-request",
    });
    expect(events).toEqual([
      {
        type: "interaction.requested",
        request: {
          type: "question",
          requestId: "claude-question-1",
          questions: [
            {
              question: "Which path?",
              header: "Path",
              options: [
                { label: "Alpha", description: "First" },
                { label: "Beta", description: "Second" },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    ]);
    await value.transport.respondToInteraction({
      type: "question",
      requestId: "claude-question-1",
      answers: { "Which path?": "Alpha" },
    });
    await expect(permission).resolves.toEqual({
      behavior: "allow",
      updatedInput: { ...questionInput(), answers: { "Which path?": "Alpha" } },
      toolUseID: "native-tool",
      decisionClassification: "user_temporary",
    });
    expect(events.at(-1)).toEqual({
      type: "interaction.closed",
      requestId: "claude-question-1",
      reason: "responded",
    });
    await expect(
      value.transport.respondToInteraction({
        type: "question",
        requestId: "claude-question-1",
        answers: { "Which path?": "Beta" },
      }),
    ).rejects.toThrow("not pending");

    completeTurn(value.fakeQuery);
    await expect(turn).resolves.toEqual({ status: "succeeded" });
    await value.transport.close();
    expect(value.onFault).not.toHaveBeenCalled();
  });

  it("denies out-of-Turn, malformed, and duplicate Question callbacks without leaking IDs", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");

    await expect(
      canUseTool(
        "Read",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "outside-tool",
          requestId: "outside-request",
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny", toolUseID: "outside-tool" });

    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000003",
      (event) => events.push(event),
    );
    await expect(
      canUseTool(
        "AskUserQuestion",
        { questions: [] },
        {
          signal: new AbortController().signal,
          toolUseID: "bad-tool",
          requestId: "bad-request",
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny", toolUseID: "bad-tool" });
    expect(events).toEqual([]);

    const first = canUseTool("AskUserQuestion", questionInput(), {
      signal: new AbortController().signal,
      toolUseID: "duplicate-tool",
      requestId: "duplicate-request",
    });
    await expect(
      canUseTool("AskUserQuestion", questionInput(), {
        signal: new AbortController().signal,
        toolUseID: "second-tool",
        requestId: "duplicate-request",
      }),
    ).resolves.toMatchObject({ behavior: "deny", toolUseID: "second-tool" });
    const requested = events.find(
      (event) => event.type === "interaction.requested" && event.request.type === "question",
    );
    if (requested?.type !== "interaction.requested") {
      throw new Error("Claude Question request was not exposed");
    }
    expect(JSON.stringify(requested)).not.toContain("duplicate-request");
    expect(JSON.stringify(requested)).not.toContain("duplicate-tool");
    await value.transport.respondToInteraction({
      type: "question",
      requestId: requested.request.requestId,
      cancelled: true,
    });
    await expect(first).resolves.toMatchObject({ behavior: "deny", toolUseID: "duplicate-tool" });
    expect(events.at(-1)).toMatchObject({ type: "interaction.closed", reason: "cancelled" });

    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });

  it("closes a pending callback and Turn when the transport closes", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000005",
      (event) => events.push(event),
    );
    const permission = canUseTool("AskUserQuestion", questionInput(), {
      signal: new AbortController().signal,
      toolUseID: "close-tool",
      requestId: "close-request",
    });

    const turnClosed = expect(turn).rejects.toThrow("transport closed");
    await value.transport.close();
    await expect(permission).resolves.toMatchObject({ behavior: "deny", toolUseID: "close-tool" });
    await turnClosed;
    expect(events.map(({ type }) => type)).toEqual(["interaction.requested", "interaction.closed"]);
    expect(events.at(-1)).toMatchObject({ reason: "cancelled" });
  });

  it("denies a held agent approval when the transport closes", async () => {
    const value = fixture();
    const idleEvents: ClaudeTurnEvent[] = [];
    value.transport.setIdleTurnHandler({
      onEvent: (event) => idleEvents.push(event),
      onTerminal: () => undefined,
    });
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    value.transport.setIdleLive(true);
    const permission = canUseTool(
      "Bash",
      { command: "ls" },
      {
        signal: new AbortController().signal,
        toolUseID: "agent-bash-tool",
        requestId: "agent-bash-control",
        displayName: "Bash",
        agentID: "agent-1",
      },
    );
    expect(idleEvents).toMatchObject([{ type: "interaction.requested", agentScoped: true }]);

    await value.transport.close();
    await expect(permission).resolves.toMatchObject({
      behavior: "deny",
      toolUseID: "agent-bash-tool",
    });
    expect(idleEvents.at(-1)).toMatchObject({ type: "interaction.closed", reason: "cancelled" });
  });

  it("closes a pending callback once when its AbortSignal fires", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000004",
      (event) => events.push(event),
    );
    const controller = new AbortController();
    const permission = canUseTool("AskUserQuestion", questionInput(), {
      signal: controller.signal,
      toolUseID: "abort-tool",
      requestId: "abort-request",
    });
    controller.abort();
    await expect(permission).resolves.toMatchObject({
      behavior: "deny",
      toolUseID: "abort-tool",
    });
    expect(events.map(({ type }) => type)).toEqual(["interaction.requested", "interaction.closed"]);
    expect(events.at(-1)).toMatchObject({ reason: "cancelled" });
    await expect(
      value.transport.respondToInteraction({
        type: "question",
        requestId: "claude-question-1",
        cancelled: true,
      }),
    ).rejects.toThrow("not pending");

    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport Tool Approval callbacks", () => {
  it.each(["allowOnce", "deny"] as const)(
    "separates ExitPlanMode from ordinary approvals and returns %s without permission updates",
    async (decision) => {
      const value = fixture("create", "plan");
      await value.transport.start();
      const canUseTool = options(value).canUseTool;
      if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
      const events: ClaudeTurnEvent[] = [];
      const turn = value.transport.runTurn("synthetic", "plan-turn", (event) => events.push(event));
      const input = {
        plan: `# Plan\n${"Review the change.\n".repeat(80)}`,
        planFilePath: "/private/plan.md",
      };
      const permission = canUseTool("ExitPlanMode", input, {
        signal: new AbortController().signal,
        toolUseID: "exit-tool",
        requestId: "exit-control",
        title: "Allow once",
        suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }],
      });
      expect(events).toContainEqual({
        type: "interaction.requested",
        request: { type: "planApproval", requestId: "claude-approval-1", plan: input.plan },
      });
      await expect(
        value.transport.respondToInteraction({
          type: "approval",
          requestId: "claude-approval-1",
          decision: "allowForSession",
        }),
      ).rejects.toThrow("scope is not pending");
      await value.transport.respondToInteraction({
        type: "approval",
        requestId: "claude-approval-1",
        decision,
      });
      const result = await permission;
      if (!result) throw new Error("Expected an explicit permission decision");
      expect(result.behavior).toBe(decision === "allowOnce" ? "allow" : "deny");
      expect(result).not.toHaveProperty("updatedPermissions");
      if (result.behavior === "allow") expect(result.updatedInput).toBe(input);
      expect(value.fakeQuery.setPermissionMode).not.toHaveBeenCalled();
      completeTurn(value.fakeQuery);
      await turn;
      await value.transport.close();
    },
  );

  it.each([undefined, "", "   ", 42])(
    "marks unavailable ExitPlanMode plan text explicitly: %s",
    async (plan) => {
      const value = fixture("create", "plan");
      await value.transport.start();
      const canUseTool = options(value).canUseTool;
      if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
      const events: ClaudeTurnEvent[] = [];
      const turn = value.transport.runTurn("synthetic", "plan-turn", (event) => events.push(event));
      const signal = new AbortController();
      const permission = canUseTool(
        "ExitPlanMode",
        { plan, planFilePath: "/must/not/read" },
        {
          signal: signal.signal,
          toolUseID: "exit-tool",
          requestId: "exit-control",
        },
      );
      expect(events).toContainEqual({
        type: "interaction.requested",
        request: { type: "planApproval", requestId: "claude-approval-1", plan: null },
      });
      await expect(
        value.transport.respondToInteraction({
          type: "approval",
          requestId: "claude-approval-1",
          decision: "allowOnce",
        }),
      ).rejects.toThrow("plan text is unavailable");
      signal.abort();
      await expect(permission).resolves.toMatchObject({ behavior: "deny" });
      completeTurn(value.fakeQuery);
      await turn;
      await value.transport.close();
    },
  );

  const shellApprovalCases = [
    { shell: "Bash", command: "printf hello", displayedCommand: "printf hello" },
    {
      shell: "PowerShell",
      command: "Remove-Item -LiteralPath ./example.tmp\nWrite-Output done",
      displayedCommand: "Remove-Item -LiteralPath ./example.tmp\nWrite-Output done",
    },
    {
      shell: "PowerShell",
      command: `Write-Output ${"x".repeat(8200)}`,
      displayedCommand: `Write-Output ${"x".repeat(486)}…`,
    },
    {
      shell: "Bash",
      command: "ls",
      sdkDescription: "x".repeat(600),
      displayedCommand: `ls\n\n${"x".repeat(495)}…`,
    },
    {
      shell: "Bash",
      command: "ls",
      sdkDescription: `${"x".repeat(494)}😀${"x".repeat(110)}`,
      displayedCommand: `ls\n\n${"x".repeat(494)}…`,
    },
    {
      shell: "Bash",
      command:
        "API_TOKEN=synthetic-credential curl https://example.test/?token=synthetic-url\nprintf done",
      displayedCommand:
        "API_TOKEN=[redacted] curl https://example.test/?token=[redacted]\nprintf done",
    },
    {
      shell: "PowerShell",
      command: "Invoke-Example -Token 'synthetic-token' -Password:'synthetic-password'",
      displayedCommand: "Invoke-Example -Token [redacted] -Password:[redacted]",
    },
    {
      shell: "Bash",
      command:
        "curl https://example.test/?x=one;printf done && curl https://example.test/?x=two&printf again",
      displayedCommand:
        "curl https://example.test/?x=[redacted];printf done && curl https://example.test/?x=[redacted]&printf again",
    },
    {
      shell: "Bash",
      command: "curl 'https://example.test/?x=one;y=two&z=three';printf done",
      displayedCommand: "curl 'https://example.test/?x=[redacted]&z=[redacted]';printf done",
    },
    {
      shell: "Bash",
      command: "example-cli --token 'prefix''synthetic-secret' --password \\\n  synthetic-password",
      displayedCommand: "example-cli --token [redacted] --password \\\n  [redacted]",
    },
    {
      shell: "PowerShell",
      command:
        "Invoke-Example -Token 'prefix''synthetic-secret' -Password `\r\n  synthetic-password",
      displayedCommand: "Invoke-Example -Token [redacted] -Password `\n  [redacted]",
    },
    {
      shell: "PowerShell",
      command:
        "$env:API_TOKEN = 'synthetic-token'; $env:API_KEY= 'synthetic-key'; Write-Output done",
      displayedCommand: "$env:API_TOKEN = [redacted]; $env:API_KEY= [redacted]; Write-Output done",
    },
    {
      shell: "Bash",
      command: "curl -u 'demo:synthetic-password' -Udemo:synthetic-proxy https://example.test/",
      sdkDescription: "Use the -auth option before running",
      displayedCommand:
        "curl -u [redacted] -U[redacted] https://example.test/\n\nUse the -auth option before running",
    },
    {
      shell: "Bash",
      command: "curl -u demo:synthetic-password https://example.test/",
      sdkTitle: "Run curl -u demo:synthetic-password https://example.test/",
      displayedTitle: "Run curl -u [redacted] https://example.test/",
      sdkDescription: "curl -u demo:synthetic-password https://example.test/",
      displayedCommand: "curl -u [redacted] https://example.test/",
    },
    {
      shell: "Bash",
      command: "example-cli Bearer synthetic-token; printf done",
      displayedCommand: "example-cli Bearer [redacted]; printf done",
    },
  ];

  it.each(shellApprovalCases)("$shell approvals show the command", async (example) => {
    const { shell, command, sdkTitle, sdkDescription, displayedTitle, displayedCommand } = example;
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000010",
      (event) => events.push(event),
    );
    const editInput = { file_path: "/synthetic/private", new_string: "private-content" };
    const editPermission = canUseTool("Edit", editInput, {
      signal: new AbortController().signal,
      toolUseID: "native-edit-tool",
      requestId: "native-edit-control",
      title: "Claude wants to edit a file",
      displayName: "Edit file",
      description: "One-shot file edit",
      suggestions: [
        {
          type: "addRules",
          rules: [{ toolName: "Edit" }],
          behavior: "allow",
          destination: "session",
        },
      ],
    });
    const shellPermission = canUseTool(
      shell,
      { command },
      {
        signal: new AbortController().signal,
        toolUseID: "native-bash-tool",
        requestId: "native-bash-control",
        title: sdkTitle ?? shell,
        ...(sdkDescription ? { description: sdkDescription } : {}),
      },
    );

    const requests = events.flatMap((event) =>
      event.type === "interaction.requested" && event.request.type === "approval"
        ? [event.request]
        : [],
    );
    expect(requests).toEqual([
      {
        type: "approval",
        requestId: "claude-approval-1",
        title: "Claude wants to edit a file",
        description: "One-shot file edit",
        suggestedScope: "session",
      },
      {
        type: "approval",
        requestId: "claude-approval-2",
        title: displayedTitle ?? shell,
        description: displayedCommand,
      },
    ]);
    const exposed = JSON.stringify(requests);
    expect(exposed).not.toContain("native-edit");
    expect(exposed).not.toContain("private-content");
    expect(exposed).not.toContain("updatedPermissions");

    await expect(
      value.transport.respondToInteraction({
        type: "question",
        requestId: "claude-approval-1",
        cancelled: true,
      }),
    ).rejects.toThrow("type does not match");
    await expect(
      canUseTool(
        "Bash",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "duplicate-tool",
          requestId: "native-bash-control",
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny", toolUseID: "duplicate-tool" });

    await value.transport.respondToInteraction({
      type: "approval",
      requestId: "claude-approval-2",
      decision: "allowOnce",
    });
    await expect(shellPermission).resolves.toEqual({
      behavior: "allow",
      updatedInput: { command },
      toolUseID: "native-bash-tool",
      decisionClassification: "user_temporary",
    });
    await value.transport.respondToInteraction({
      type: "approval",
      requestId: "claude-approval-1",
      decision: "allowOnce",
    });
    const editResult = await editPermission;
    expect(editResult).toEqual({
      behavior: "allow",
      updatedInput: editInput,
      toolUseID: "native-edit-tool",
      decisionClassification: "user_temporary",
    });
    if (!editResult || editResult.behavior !== "allow") throw new Error("Edit was not allowed");
    expect(editResult.updatedInput).toBe(editInput);
    expect(editResult).not.toHaveProperty("updatedPermissions");
    expect(events.filter(({ type }) => type === "interaction.closed")).toHaveLength(2);

    completeTurn(value.fakeQuery);
    await expect(turn).resolves.toEqual({ status: "succeeded" });
    await value.transport.close();
    expect(value.fakeQuery.interrupt).not.toHaveBeenCalled();
  });

  it("returns the exact native suggestions only for their declared scope", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000013",
      (event) => events.push(event),
    );
    const sessionSuggestions = [
      {
        type: "addRules" as const,
        rules: [{ toolName: "Edit" }],
        behavior: "allow" as const,
        destination: "session" as const,
      },
      {
        type: "addDirectories" as const,
        directories: ["/synthetic"],
        destination: "cliArg" as const,
      },
    ];
    const persistentSuggestions = [
      {
        type: "addRules" as const,
        rules: [{ toolName: "Bash", ruleContent: "npm test" }],
        behavior: "allow" as const,
        destination: "projectSettings" as const,
      },
    ];
    const sessionInput = { file_path: "/synthetic/private-session" };
    const persistentInput = { command: "npm test" };
    const sessionPermission = canUseTool("Edit", sessionInput, {
      signal: new AbortController().signal,
      toolUseID: "session-tool",
      requestId: "session-control",
      suggestions: sessionSuggestions,
    });
    const persistentPermission = canUseTool("Bash", persistentInput, {
      signal: new AbortController().signal,
      toolUseID: "persistent-tool",
      requestId: "persistent-control",
      suggestions: persistentSuggestions,
    });
    expect(
      events.flatMap((event) =>
        event.type === "interaction.requested" && event.request.type === "approval"
          ? [event.request]
          : [],
      ),
    ).toEqual([
      expect.objectContaining({ requestId: "claude-approval-1", suggestedScope: "session" }),
      expect.objectContaining({ requestId: "claude-approval-2", suggestedScope: "always" }),
    ]);
    expect(JSON.stringify(events)).not.toContain("projectSettings");
    expect(JSON.stringify(events)).not.toContain("private-session");

    await expect(
      value.transport.respondToInteraction({
        type: "approval",
        requestId: "claude-approval-1",
        decision: "allowAlways",
      }),
    ).rejects.toThrow("scope is not pending");
    await value.transport.respondToInteraction({
      type: "approval",
      requestId: "claude-approval-1",
      decision: "allowForSession",
    });
    await value.transport.respondToInteraction({
      type: "approval",
      requestId: "claude-approval-2",
      decision: "allowAlways",
    });
    const sessionResult = await sessionPermission;
    const persistentResult = await persistentPermission;
    expect(sessionResult).toEqual({
      behavior: "allow",
      updatedInput: sessionInput,
      toolUseID: "session-tool",
      decisionClassification: "user_permanent",
      updatedPermissions: sessionSuggestions,
    });
    expect(persistentResult).toEqual({
      behavior: "allow",
      updatedInput: persistentInput,
      toolUseID: "persistent-tool",
      decisionClassification: "user_permanent",
      updatedPermissions: persistentSuggestions,
    });
    if (
      !sessionResult ||
      sessionResult.behavior !== "allow" ||
      !persistentResult ||
      persistentResult.behavior !== "allow"
    ) {
      throw new Error("Scoped permission was not allowed");
    }
    expect(sessionResult.updatedPermissions).toBe(sessionSuggestions);
    expect(persistentResult.updatedPermissions).toBe(persistentSuggestions);

    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });

  it("omits broader scope for empty, malformed, and unknown suggestions", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000014",
      (event) => events.push(event),
    );
    const suggestionCases: Array<{ name: string; suggestions: PermissionUpdate[] }> = [
      { name: "empty", suggestions: [] },
      {
        name: "malformed",
        suggestions: [
          {
            type: "addRules",
            behavior: "allow",
            destination: "session",
          } as unknown as PermissionUpdate,
        ],
      },
      {
        name: "unknown-destination",
        suggestions: [
          {
            type: "addRules",
            rules: [{ toolName: "Edit" }],
            behavior: "allow",
            destination: "futureSettings",
          } as unknown as PermissionUpdate,
        ],
      },
    ];
    const permissions = suggestionCases.map(({ name, suggestions }, index) =>
      canUseTool(
        "Edit",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: `${name}-tool`,
          requestId: `${name}-control`,
          suggestions,
        },
      ).then((result) => ({ index, result })),
    );
    const requests = events.flatMap((event) =>
      event.type === "interaction.requested" && event.request.type === "approval"
        ? [event.request]
        : [],
    );
    expect(requests).toHaveLength(suggestionCases.length);
    for (const [index, request] of requests.entries()) {
      expect(request).not.toHaveProperty("suggestedScope");
      await expect(
        value.transport.respondToInteraction({
          type: "approval",
          requestId: request.requestId,
          decision: "allowForSession",
        }),
      ).rejects.toThrow("scope is not pending");
      await value.transport.respondToInteraction({
        type: "approval",
        requestId: request.requestId,
        decision: "allowOnce",
      });
      await expect(permissions[index]).resolves.toMatchObject({
        index,
        result: { behavior: "allow", decisionClassification: "user_temporary" },
      });
      const resolved = await permissions[index];
      expect(resolved?.result).not.toHaveProperty("updatedPermissions");
    }
    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });

  it("uses bounded display fallback and denies callbacks with no valid display identity", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000011",
      (event) => events.push(event),
    );

    const fallback = canUseTool(
      "Edit",
      {},
      {
        signal: new AbortController().signal,
        toolUseID: "fallback-tool",
        requestId: "fallback-control",
        title: "x".repeat(121),
        displayName: "Edit file",
        description: "Bounded description",
      },
    );
    expect(events.at(-1)).toMatchObject({
      type: "interaction.requested",
      request: {
        type: "approval",
        title: "Edit file",
        description: "Bounded description",
      },
    });
    await value.transport.respondToInteraction({
      type: "approval",
      requestId: "claude-approval-1",
      decision: "deny",
    });
    await fallback;

    const exposedCount = events.filter(({ type }) => type === "interaction.requested").length;
    await expect(
      canUseTool(
        "x".repeat(121),
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "invalid-display-tool",
          requestId: "invalid-display-control",
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny", toolUseID: "invalid-display-tool" });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      canUseTool(
        "Bash",
        {},
        {
          signal: aborted.signal,
          toolUseID: "pre-aborted-tool",
          requestId: "pre-aborted-control",
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny", toolUseID: "pre-aborted-tool" });
    expect(events.filter(({ type }) => type === "interaction.requested")).toHaveLength(
      exposedCount,
    );

    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });

  it("closes Approval callbacks once on AbortSignal and native terminal cleanup", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000012",
      (event) => events.push(event),
    );
    const controller = new AbortController();
    const abortedPermission = canUseTool(
      "Edit",
      {},
      {
        signal: controller.signal,
        toolUseID: "aborted-tool",
        requestId: "aborted-control",
      },
    );
    const terminalPermission = canUseTool(
      "Bash",
      {},
      {
        signal: new AbortController().signal,
        toolUseID: "terminal-tool",
        requestId: "terminal-control",
      },
    );

    controller.abort();
    await expect(abortedPermission).resolves.toMatchObject({
      behavior: "deny",
      toolUseID: "aborted-tool",
    });
    completeTurn(value.fakeQuery);
    await expect(terminalPermission).resolves.toMatchObject({
      behavior: "deny",
      toolUseID: "terminal-tool",
    });
    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(events.filter(({ type }) => type === "interaction.closed")).toEqual([
      expect.objectContaining({ requestId: "claude-approval-1", reason: "cancelled" }),
      expect.objectContaining({ requestId: "claude-approval-2", reason: "superseded" }),
    ]);
    await expect(
      value.transport.respondToInteraction({
        type: "approval",
        requestId: "claude-approval-1",
        decision: "allowOnce",
      }),
    ).rejects.toThrow("not pending");
    await value.transport.close();
  });
});

describe("Claude history replacement fence", () => {
  it("does not accept a stop-task receipt without a native task terminal", async () => {
    const value = fixture();
    await value.transport.start();
    value.fakeQuery.stopTask.mockImplementation(async () => undefined);
    value.fakeQuery.push({
      type: "system",
      subtype: "task_started",
      task_id: "still-running",
    } as unknown as SDKMessage);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(value.transport.close()).rejects.toThrow("shutdown could not be confirmed");
    // The closed SDK stream alone does not permit a later close to confirm release.
    await expect(value.transport.close()).rejects.toThrow("shutdown could not be confirmed");
    expect(value.fakeQuery.stopTask).toHaveBeenCalledWith("still-running");
  });

  it.skipIf(process.platform === "win32")(
    "confirms forced process shutdown without a native task terminal",
    async () => {
      const value = fixture();
      await value.transport.start();
      const spawnProcess = options(value).spawnClaudeCodeProcess;
      if (!spawnProcess) throw new Error("Missing native process ownership hook");
      const child = spawnProcess({
        command: process.execPath,
        args: ["-e", "process.stdout.write('ready'); setInterval(()=>{},1000)"],
        signal: new AbortController().signal,
        cwd: process.cwd(),
        env: process.env,
      }) as ChildProcessWithoutNullStreams;
      try {
        await once(child.stdout, "data");
        value.fakeQuery.stopTask.mockImplementation(async () => undefined);
        value.fakeQuery.push({
          type: "system",
          subtype: "task_started",
          task_id: "still-running",
        } as unknown as SDKMessage);
        await delay(0);
        expect(value.transport.hasBackgroundTasks()).toBe(true);
        await expect(value.transport.close()).resolves.toBeUndefined();
        expect(value.fakeQuery.stopTask).toHaveBeenCalledWith("still-running");
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      } finally {
        child.kill("SIGKILL");
        await value.transport.close().catch(() => undefined);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not signal a reused process group when retrying a timed-out shutdown",
    async () => {
      const value = fixture();
      await value.transport.start();
      const spawnProcess = options(value).spawnClaudeCodeProcess;
      if (!spawnProcess) throw new Error("Missing native process ownership hook");
      const child = spawnProcess({
        command: process.execPath,
        args: ["-e", ""],
        signal: new AbortController().signal,
        cwd: process.cwd(),
        env: process.env,
      }) as ChildProcessWithoutNullStreams;
      await once(child, "exit");
      if (!child.pid) throw new Error("Missing spawned process ID");
      const pgid = -child.pid;
      const realKill = process.kill.bind(process);
      let groupExists = true;
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid !== pgid) return realKill(pid, signal);
        if (!groupExists) throw Object.assign(new Error("No such group"), { code: "ESRCH" });
        return true;
      });
      try {
        // The original group outlives its wrapper and does not exit before the deadline.
        await expect(value.transport.close()).rejects.toThrow("shutdown could not be confirmed");
        expect(kill).toHaveBeenCalledWith(pgid, "SIGTERM");
        kill.mockClear();

        // The kernel now reports an unrelated group at the same PGID.
        await expect(value.transport.close()).rejects.toThrow("shutdown could not be confirmed");
        expect(kill.mock.calls.filter(([pid]) => pid === pgid)).toEqual([[pgid, 0]]);

        groupExists = false;
        await expect(value.transport.close()).resolves.toBeUndefined();
      } finally {
        kill.mockRestore();
      }
    },
  );

  it("rechecks a late SDK output drain after a failed close without closing the Query again", async () => {
    const value = fixture();
    await value.transport.start();
    const finishOutput = value.fakeQuery.close.bind(value.fakeQuery);
    const close = vi.spyOn(value.fakeQuery, "close").mockImplementation(() => undefined);
    try {
      const first = value.transport.close();
      expect(value.transport.close()).toBe(first);
      await expect(first).rejects.toThrow("shutdown could not be confirmed");
      await expect(value.transport.start()).rejects.toThrow("closing");
      await expect(value.transport.close()).rejects.toThrow("shutdown could not be confirmed");
      finishOutput();
      const confirmed = value.transport.close();
      await expect(confirmed).resolves.toBeUndefined();
      expect(value.transport.close()).toBe(confirmed);
      expect(close).toHaveBeenCalledOnce();
      expect(value.onFault).not.toHaveBeenCalled();
    } finally {
      finishOutput();
    }
  });

  it("retries an SDK Query close that threw before it could finish output", async () => {
    const value = fixture();
    await value.transport.start();
    vi.spyOn(value.fakeQuery, "close").mockImplementationOnce(() => {
      throw new Error("failed to close Query");
    });
    try {
      await expect(value.transport.close()).rejects.toThrow("shutdown could not be confirmed");
      await expect(value.transport.close()).resolves.toBeUndefined();
    } finally {
      value.fakeQuery.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "stops wrapper children even when the wrapper has exited",
    async () => {
      const value = fixture();
      await value.transport.start();
      const spawnProcess = options(value).spawnClaudeCodeProcess;
      if (!spawnProcess) throw new Error("Missing native process ownership hook");
      const child = spawnProcess({
        command: process.execPath,
        args: [
          "-e",
          "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); process.stdout.write(String(c.pid)); c.unref();",
        ],
        signal: new AbortController().signal,
        cwd: process.cwd(),
        env: process.env,
      }) as ChildProcessWithoutNullStreams;
      let pid = 0;
      try {
        const [chunk] = await once(child.stdout, "data");
        pid = Number(String(chunk));
        if (child.exitCode === null) await once(child, "exit");
        expect(() => process.kill(pid, 0)).not.toThrow();
        await value.transport.close();
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await value.transport.close().catch(() => undefined);
      }
    },
  );
});

// A native continuation may launch another child before its own result arrives.
function pushBackgroundDelegation(
  fakeQuery: FakeQuery,
  callId: string,
  nativeSubagentId: string | undefined,
  operation: "spawn" | "send" = "spawn",
): void {
  fakeQuery.push({
    type: "assistant",
    uuid: `assistant-${callId}`,
    parent_tool_use_id: null,
    message: {
      id: `message-${callId}`,
      content: [
        {
          type: "tool_use",
          id: callId,
          name: operation === "spawn" ? "Agent" : "SendMessage",
          input:
            operation === "spawn"
              ? { description: "Analyze", prompt: "Analyze", run_in_background: true }
              : { to: nativeSubagentId, summary: "Analyze", message: "Analyze" },
        },
      ],
    },
  } as unknown as SDKMessage);
  fakeQuery.push({
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: callId, content: "Launched", is_error: false }],
    },
    ...(operation === "spawn"
      ? { tool_use_result: { status: "async_launched", agentId: nativeSubagentId } }
      : {}),
  } as unknown as SDKMessage);
}

function pushSettlement(
  fakeQuery: FakeQuery,
  nativeSubagentId: string,
  status = "completed",
  callId?: string,
): void {
  fakeQuery.push({
    type: "system",
    subtype: "task_notification",
    task_id: nativeSubagentId,
    status,
    summary: "Analysis finished",
    ...(callId ? { tool_use_id: callId } : {}),
  } as unknown as SDKMessage);
}

describe("ClaudeSdkTransport autonomous Subagent settlement ordering", () => {
  it("keeps a background command settlement after the Tool result that detached it", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const immediate: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => immediate.push(event));
    await value.transport.start();
    try {
      value.fakeQuery.push({
        type: "assistant",
        uuid: "assistant-bash-1",
        parent_tool_use_id: null,
        message: {
          id: "message-bash-1",
          content: [
            {
              type: "tool_use",
              id: "bash-1",
              name: "Bash",
              input: { command: "sleep 1", run_in_background: true },
            },
          ],
        },
      } as unknown as SDKMessage);
      value.fakeQuery.push({
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "bash-1",
              content:
                "Command running in background with ID: task-1. Output is being written to: /tmp/task-1.output.",
              is_error: false,
            },
          ],
        },
        tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "task-1" },
      } as unknown as SDKMessage);
      value.fakeQuery.push({
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        tool_use_id: "bash-1",
        status: "completed",
        output_file: "/tmp/task-1.output",
        summary: "Background command completed",
      } as unknown as SDKMessage);
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(immediate).toEqual([]);
      const events = turns[0]?.events ?? [];
      const detached = events.findIndex(
        (event) => event.type === "tool.completed" && event.callId === "bash-1",
      );
      expect(events[detached]).toMatchObject({
        backgroundTaskId: "task-1",
        backgroundOutputFile: "/tmp/task-1.output",
      });
      const settled = events.findIndex((event) => event.type === "subagent.settled");
      expect(settled).toBeGreaterThan(detached);
      expect(events[settled]).toMatchObject({
        callId: "bash-1",
        status: "completed",
        outputFile: "/tmp/task-1.output",
      });
    } finally {
      await value.transport.close();
    }
  });

  it.each(["unset", "cleared"])(
    "keeps settlements in the autonomous batch when the Thread handler is %s",
    async (handlerState) => {
      const value = fixture();
      const turns = recordAutonomousTurns(value.transport);
      const immediate = vi.fn();
      if (handlerState === "cleared") {
        value.transport.setThreadEventHandler(immediate);
        value.transport.setThreadEventHandler(null);
      }
      await value.transport.start();
      try {
        pushSettlement(value.fakeQuery, "existing-child", "completed", "existing-call");
        completeTurn(value.fakeQuery);
        await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
        expect(turns[0]?.events).toEqual([
          {
            type: "subagent.settled",
            nativeSubagentId: "existing-child",
            callId: "existing-call",
            status: "completed",
            resultSummary: "Analysis finished",
          },
        ]);
        expect(immediate).not.toHaveBeenCalled();
      } finally {
        await value.transport.close();
      }
    },
  );

  it.each(["completed", "failed", "stopped"])(
    "keeps a fast %s child settlement after its buffered creation",
    async (status) => {
      const value = fixture();
      const turns = recordAutonomousTurns(value.transport);
      const immediate: ClaudeTurnEvent[] = [];
      value.transport.setThreadEventHandler((event) => immediate.push(event));
      await value.transport.start();
      try {
        pushBackgroundDelegation(value.fakeQuery, "spawn-1", "child-1");
        // No callId: the native ID learned from the launch result must suffice.
        pushSettlement(value.fakeQuery, "child-1", status);
        completeTurn(value.fakeQuery);
        await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
        expect(immediate).toEqual([]);
        const turn = turns[0];
        if (!turn) throw new Error("Autonomous Turn was not delivered");
        const events = turn.events;
        const created = events.findIndex((event) => event.type === "subagent.completed");
        expect(created).toBeGreaterThanOrEqual(0);
        expect(events.findIndex((event) => event.type === "subagent.settled")).toBeGreaterThan(
          created,
        );
        expect(events.filter((event) => event.type === "subagent.settled")).toEqual([
          {
            type: "subagent.settled",
            nativeSubagentId: "child-1",
            status: status === "stopped" ? "interrupted" : status,
            resultSummary: "Analysis finished",
          },
        ]);
      } finally {
        await value.transport.close();
      }
    },
  );

  it("uses the call ID when the launch result has not supplied a native child ID", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const immediate: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => immediate.push(event));
    await value.transport.start();
    try {
      pushBackgroundDelegation(value.fakeQuery, "spawn-call-only", undefined);
      pushSettlement(value.fakeQuery, "child-from-notification", "completed", "spawn-call-only");
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(immediate).toEqual([]);
      const turn = turns[0];
      if (!turn) throw new Error("Autonomous Turn was not delivered");
      const created = turn.events.findIndex((event) => event.type === "subagent.completed");
      expect(turn.events[created]).not.toHaveProperty("nativeSubagentId");
      expect(turn.events.findIndex((event) => event.type === "subagent.settled")).toBeGreaterThan(
        created,
      );
    } finally {
      await value.transport.close();
    }
  });

  it("orders repeated sends to one native child independently across batches", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const immediate: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => immediate.push(event));
    await value.transport.start();
    try {
      for (let index = 0; index < 2; index += 1) {
        pushBackgroundDelegation(value.fakeQuery, `send-${index}`, "existing-child", "send");
        pushSettlement(value.fakeQuery, "existing-child");
        completeTurn(value.fakeQuery);
        await vi.waitFor(() => expect(ended(turns)).toHaveLength(index + 1));
        const turn = turns[index];
        if (!turn) throw new Error("Autonomous Turn was not delivered");
        const events = turn.events;
        expect(events.findIndex((event) => event.type === "subagent.settled")).toBeGreaterThan(
          events.findIndex((event) => event.type === "subagent.completed"),
        );
      }
      expect(immediate).toEqual([]);
      // No creation in this new batch: do not retain a stale dependency.
      pushSettlement(value.fakeQuery, "existing-child");
      await vi.waitFor(() => expect(immediate).toHaveLength(1));
    } finally {
      await value.transport.close();
    }
  });

  it("streams later settlements in native order once Root output started the Turn", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const immediate: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => immediate.push(event));
    await value.transport.start();
    try {
      pushBackgroundDelegation(value.fakeQuery, "spawn-new", "new-child");
      pushSettlement(value.fakeQuery, "new-child");
      pushSettlement(value.fakeQuery, "existing-child");
      // Neither settlement waits for the Terminal: the Turn already runs live.
      await vi.waitFor(() =>
        expect(turns[0]?.events.filter((event) => event.type === "subagent.settled")).toEqual([
          expect.objectContaining({ nativeSubagentId: "new-child" }),
          expect.objectContaining({ nativeSubagentId: "existing-child" }),
        ]),
      );
      expect(ended(turns)).toEqual([]);
      const events = turns[0]?.events ?? [];
      expect(events.findIndex((event) => event.type === "subagent.settled")).toBeGreaterThan(
        events.findIndex((event) => event.type === "subagent.completed"),
      );
      completeTurn(value.fakeQuery);
      await vi.waitFor(() => expect(ended(turns)).toHaveLength(1));
      expect(immediate).toEqual([]);
    } finally {
      await value.transport.close();
    }
  });

  it("leaves a started autonomous Turn for the Session to end when the transport closes", async () => {
    const value = fixture();
    const turns = recordAutonomousTurns(value.transport);
    const immediate: ClaudeTurnEvent[] = [];
    value.transport.setThreadEventHandler((event) => immediate.push(event));
    await value.transport.start();
    pushBackgroundDelegation(value.fakeQuery, "spawn-close", "unpublished-child");
    pushSettlement(value.fakeQuery, "unpublished-child");
    try {
      await vi.waitFor(() =>
        expect(turns[0]?.events.some((event) => event.type === "subagent.settled")).toBe(true),
      );
    } finally {
      await value.transport.close();
    }
    // Close neither invents a Terminal nor reroutes the Turn's events.
    expect(turns).toHaveLength(1);
    expect(turns[0]?.result).toBeUndefined();
    expect(immediate).toEqual([]);
  });
});

describe("ClaudeSdkTransport native background tasks", () => {
  async function syncStream(value: ReturnType<typeof fixture>, count: number): Promise<void> {
    value.fakeQuery.push({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.1 },
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.onPlanLimit).toHaveBeenCalledTimes(count));
  }

  it("keeps background work active until terminal task_notification arrives after the live roster empties", async () => {
    const value = fixture();
    await value.transport.start();
    try {
      expect(value.transport.hasBackgroundTasks()).toBe(false);
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-1", task_type: "local_bash", description: "sleep 5" }],
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));

      // Leaving the live roster moves the task to awaiting-notification until its terminal arrives.
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      } as unknown as SDKMessage);
      await syncStream(value, 1);
      expect(value.transport.hasBackgroundTasks()).toBe(true);

      value.fakeQuery.push({
        type: "system",
        subtype: "task_notification",
        task_id: "bash-1",
        status: "completed",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(false));

      // Reverse ordering (terminal notification before roster shrink) must not wedge awaiting state.
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-2", task_type: "local_bash", description: "sleep 1" }],
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));
      value.fakeQuery.push({
        type: "system",
        subtype: "task_notification",
        task_id: "bash-2",
        status: "failed",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(false));
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      } as unknown as SDKMessage);
      await syncStream(value, 2);
      expect(value.transport.hasBackgroundTasks()).toBe(false);

      // Foreground tasks do not occupy background work unless moved to background later.
      value.fakeQuery.push({
        type: "system",
        subtype: "task_started",
        task_id: "fg-1",
        is_backgrounded: false,
      } as unknown as SDKMessage);
      await syncStream(value, 3);
      expect(value.transport.hasBackgroundTasks()).toBe(false);

      value.fakeQuery.push({
        type: "system",
        subtype: "task_updated",
        task_id: "fg-1",
        patch: { is_backgrounded: true },
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));
      value.fakeQuery.push({
        type: "system",
        subtype: "task_notification",
        task_id: "fg-1",
        status: "stopped",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(false));
    } finally {
      await value.transport.close();
    }
  });

  it("protects active or unconfirmed process-local session crons until Stop reports none", async () => {
    const value = fixture();
    await value.transport.start();
    const stopHook = options(value).hooks?.Stop?.[0]?.hooks[0];
    if (!stopHook) throw new Error("Expected Stop hook to be registered");
    const fireStop = (session_crons?: SessionCronSummary[]) => {
      const input: StopHookInput = {
        hook_event_name: "Stop",
        session_id: "00000000-0000-4000-8000-000000000001",
        transcript_path: "",
        cwd: process.cwd(),
        stop_hook_active: false,
        ...(session_crons !== undefined ? { session_crons } : {}),
      };
      return stopHook(input, undefined, { signal: new AbortController().signal });
    };
    try {
      expect(value.transport.hasBackgroundTasks()).toBe(false);

      // Tool call without Stop confirmation keeps conservative protection.
      value.fakeQuery.push({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "cron-call-1", name: "CronCreate", input: {} }],
        },
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));

      // A Stop hook without session_crons (older CLI) cannot clear unconfirmed cron state.
      await expect(fireStop(undefined)).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(true);

      // Authoritative non-empty session_crons keeps protection active.
      await expect(
        fireStop([{ id: "cron-1", schedule: "*/5 * * * *", recurring: true, prompt: "ping" }]),
      ).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(true);

      // Authoritative empty session_crons clears protection.
      await expect(fireStop([])).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(false);

      // Streamed ScheduleWakeup / CronDelete calls also arm conservative protection until Stop clears them.
      value.fakeQuery.push({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "wakeup-1", name: "ScheduleWakeup" },
        },
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));
      await expect(fireStop([])).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(false);
    } finally {
      await value.transport.close();
    }
  });

  it("expires awaiting task notifications after the grace window and clears them on empty Stop background_tasks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const value = fixture();
    await value.transport.start();
    const stopHook = options(value).hooks?.Stop?.[0]?.hooks[0];
    if (!stopHook) throw new Error("Expected Stop hook to be registered");
    const flush = async () => {
      await vi.advanceTimersByTimeAsync(0);
    };
    const fireStop = (background_tasks?: BackgroundTaskSummary[]) => {
      const input: StopHookInput = {
        hook_event_name: "Stop",
        session_id: "00000000-0000-4000-8000-000000000001",
        transcript_path: "",
        cwd: process.cwd(),
        stop_hook_active: false,
        ...(background_tasks !== undefined ? { background_tasks } : {}),
      };
      return stopHook(input, undefined, { signal: new AbortController().signal });
    };
    try {
      // Normal path: stays active during grace window and clears immediately on task_notification.
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-normal", task_type: "local_bash", description: "sleep 1" }],
      } as unknown as SDKMessage);
      await flush();
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      } as unknown as SDKMessage);
      await flush();
      vi.advanceTimersByTime(10_000);
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      value.fakeQuery.push({
        type: "system",
        subtype: "task_notification",
        task_id: "bash-normal",
        status: "completed",
      } as unknown as SDKMessage);
      await flush();
      expect(value.transport.hasBackgroundTasks()).toBe(false);

      // Dropped task_notification: remains guarded up to the 30s bound, then expires cleanly.
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-dropped", task_type: "local_bash", description: "sleep 1" }],
      } as unknown as SDKMessage);
      await flush();
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      } as unknown as SDKMessage);
      await flush();
      vi.advanceTimersByTime(29_999);
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(value.transport.hasBackgroundTasks()).toBe(false);

      // Stop hook clears awaiting tasks only when background_tasks is explicitly empty.
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bash-stop", task_type: "local_bash", description: "sleep 1" }],
      } as unknown as SDKMessage);
      await flush();
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      value.fakeQuery.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      } as unknown as SDKMessage);
      await flush();
      await expect(fireStop(undefined)).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      await expect(
        fireStop([
          { id: "other-task", type: "shell", status: "running", description: "still running" },
        ]),
      ).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(true);
      await expect(fireStop([])).resolves.toEqual({});
      expect(value.transport.hasBackgroundTasks()).toBe(false);
    } finally {
      vi.useRealTimers();
      await value.transport.close();
    }
  });
});

describe("ClaudeSdkTransport background task stop", () => {
  it("bounds a background task stop by the abort timeout", async () => {
    const value = fixture();
    value.fakeQuery.stopTask.mockImplementation(async () => new Promise(() => undefined));
    const transport = new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      sessionId: "00000000-0000-4000-8000-000000000001",
      openMode: "create",
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      closeTimeoutMs: 20,
      abortTimeoutMs: 20,
      onPermissionModeChanged: value.onPermissionModeChanged,
      onFault: value.onFault,
      onPlanLimit: value.onPlanLimit,
      queryFactory: value.queryFactory,
    });
    await transport.start();
    try {
      await expect(transport.stopBackgroundTask("bash-1")).rejects.toThrow(
        "Claude background task stop timed out",
      );
    } finally {
      value.fakeQuery.stopTask.mockImplementation(async () => undefined);
      await transport.close();
    }
  });
});

describe("ClaudeSdkTransport confirmed background stops", () => {
  function liveTasks(fakeQuery: FakeQuery, taskIds: string[]): void {
    fakeQuery.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: taskIds.map((task_id) => ({ task_id, task_type: "local_agent" })),
    } as unknown as SDKMessage);
  }

  function shortTimeoutTransport(value: ReturnType<typeof fixture>) {
    return new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      sessionId: "00000000-0000-4000-8000-000000000001",
      openMode: "create",
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      closeTimeoutMs: 20,
      abortTimeoutMs: 20,
      onPermissionModeChanged: value.onPermissionModeChanged,
      onFault: value.onFault,
      onPlanLimit: value.onPlanLimit,
      queryFactory: value.queryFactory,
    });
  }

  it("resolves once Claude Code reports each stopped task", async () => {
    const value = fixture();
    await value.transport.start();
    try {
      liveTasks(value.fakeQuery, ["workflow-1", "agent-1"]);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));

      await value.transport.stopTasks(["workflow-1", "agent-1", "workflow-1"]);

      expect(value.fakeQuery.stopTask.mock.calls).toEqual([["workflow-1"], ["agent-1"]]);
      expect(value.transport.hasBackgroundTasks()).toBe(false);
    } finally {
      await value.transport.close();
    }
  });

  it("accepts a failed stop for a task that already ended", async () => {
    const value = fixture();
    value.fakeQuery.stopTask.mockRejectedValueOnce(new Error("No task found with ID: agent-1"));
    await value.transport.start();
    try {
      await expect(value.transport.stopTasks(["agent-1"])).resolves.toBeUndefined();
    } finally {
      await value.transport.close();
    }
  });

  it("rejects a stop Claude Code acknowledges but does not carry out", async () => {
    const value = fixture();
    // The control request succeeds, but the task stays in the native live set.
    value.fakeQuery.stopTask.mockImplementation(async () => undefined);
    const transport = shortTimeoutTransport(value);
    await transport.start();
    try {
      liveTasks(value.fakeQuery, ["agent-1"]);
      await vi.waitFor(() => expect(transport.hasBackgroundTasks()).toBe(true));
      await expect(transport.stopTasks(["agent-1"])).rejects.toThrow(
        "Claude background task stop was not confirmed",
      );
    } finally {
      liveTasks(value.fakeQuery, []);
      value.fakeQuery.push({
        type: "system",
        subtype: "task_notification",
        task_id: "agent-1",
        status: "stopped",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(transport.hasBackgroundTasks()).toBe(false));
      await transport.close();
    }
  });

  it("rejects a failed stop for a task Claude Code still runs", async () => {
    const value = fixture();
    value.fakeQuery.stopTask.mockRejectedValueOnce(new Error("stop failed"));
    await value.transport.start();
    try {
      liveTasks(value.fakeQuery, ["agent-1"]);
      await vi.waitFor(() => expect(value.transport.hasBackgroundTasks()).toBe(true));
      await expect(value.transport.stopTasks(["agent-1"])).rejects.toThrow("stop failed");
    } finally {
      await value.transport.close();
    }
  });

  it.each(["aborted_tools", "aborted_streaming", "completed"])(
    "records cancellation before the first idle frame without trusting an unproven stop (%s)",
    async (terminalReason) => {
      const { transport, fakeQuery } = fixture();
      const terminals: ClaudeTransportTurnResult[] = [];
      transport.setIdleTurnHandler({
        onEvent: () => undefined,
        onTerminal: (result) => terminals.push(result),
      });
      await transport.start();
      transport.setIdleLive(true);
      try {
        await transport.abortContinuation();
        expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
        fakeQuery.push({
          type: "result",
          subtype: terminalReason === "completed" ? "success" : "error_during_execution",
          is_error: terminalReason !== "completed",
          terminal_reason: terminalReason,
        } as unknown as SDKMessage);
        await vi.waitFor(() =>
          expect(terminals).toEqual([
            terminalReason === "completed"
              ? { status: "failed", kind: "cancellationUnproven" }
              : { status: "cancelled", reason: terminalReason },
          ]),
        );
      } finally {
        await transport.close();
      }
    },
  );

  it("interrupts a Root continuation that runs after the requested Turn", async () => {
    const value = fixture();
    const idleEvents: ClaudeTurnEvent[] = [];
    const terminals: ClaudeTransportTurnResult[] = [];
    value.transport.setIdleTurnHandler({
      onEvent: (event) => idleEvents.push(event),
      onTerminal: (result) => terminals.push(result),
    });
    await value.transport.start();
    value.transport.setIdleLive(true);
    value.fakeQuery.push({
      type: "system",
      subtype: "init",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(idleEvents).toContainEqual({ type: "segment.started" }));

    await value.transport.abortContinuation();
    expect(value.fakeQuery.interrupt).toHaveBeenCalledOnce();
    value.fakeQuery.push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [],
      terminal_reason: "aborted_streaming",
    } as unknown as SDKMessage);
    await vi.waitFor(() =>
      expect(terminals).toEqual([{ status: "cancelled", reason: "aborted_streaming" }]),
    );
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport Ultracode", () => {
  const ultracode = harnessThinkingOptionIdSchema.parse("ultracode");
  const enter = { alwaysThinkingEnabled: true, effortLevel: "xhigh", ultracode: true };

  it("turns Ultracode on before the first message and confirms it from native settings", async () => {
    const value = fixture("create", "default", ultracode);

    await value.transport.start();

    expect(options(value).thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(options(value).effort).toBe("xhigh");
    expect(value.fakeQuery.applyFlagSettings).toHaveBeenCalledTimes(1);
    expect(value.fakeQuery.applyFlagSettings).toHaveBeenCalledWith(enter);
    expect(value.fakeQuery.getSettings).toHaveBeenCalledTimes(1);
    await value.transport.close();
  });

  it("fails startup when Claude Code does not put Ultracode into effect", async () => {
    const value = fixture("create", "default", ultracode);
    value.fakeQuery.getSettings.mockResolvedValueOnce({
      applied: { ultracode: false, ultracodeRequested: true, ultracodeAvailable: false },
      effective: {},
    });
    const close = vi.spyOn(value.fakeQuery, "close");

    await expect(value.transport.start()).rejects.toMatchObject({
      name: "ClaudeUltracodeUnavailableError",
      reason: "unavailable",
    });
    expect(close).toHaveBeenCalled();
    expect(value.transport.slashCommands()).toBeNull();
  });

  it("fails closed when the native settings cannot be read", async () => {
    const value = fixture("create", "default", ultracode);
    value.fakeQuery.getSettings.mockRejectedValueOnce(new Error("unknown control request"));

    await expect(value.transport.start()).rejects.toMatchObject({ reason: "unverifiable" });
  });

  it("restores the confirmed selection when a live switch to Ultracode is not honored", async () => {
    const value = fixture("create", "default", harnessThinkingOptionIdSchema.parse("high"));
    await value.transport.start();
    // Claude Code before 2.1.154 merges the unknown key and reports no Ultracode state.
    value.fakeQuery.getSettings
      .mockResolvedValueOnce({ applied: { effort: "xhigh" } })
      .mockResolvedValueOnce({ applied: { effort: "high" } });

    await expect(value.transport.setThinkingOption(ultracode)).rejects.toMatchObject({
      reason: "unsupportedVersion",
    });
    // The restored selection is read back as well.
    expect(value.fakeQuery.getSettings).toHaveBeenCalledTimes(2);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("medium"));

    expect(value.fakeQuery.applyFlagSettings.mock.calls).toEqual([
      [enter],
      [{ alwaysThinkingEnabled: true, effortLevel: "high", ultracode: false }],
      // The rejected selection never took effect, so leaving it sends no Ultracode key.
      [{ alwaysThinkingEnabled: true, effortLevel: "medium" }],
    ]);
    await value.transport.close();
  });

  it("clears Ultracode explicitly when leaving it", async () => {
    const value = fixture("create", "default", ultracode);
    await value.transport.start();

    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("xhigh"));
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("off"));
    await value.transport.setThinkingOption(ultracode);
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("off"));

    expect(value.fakeQuery.applyFlagSettings.mock.calls).toEqual([
      [enter],
      [{ alwaysThinkingEnabled: true, effortLevel: "xhigh", ultracode: false }],
      [{ alwaysThinkingEnabled: false }],
      [enter],
      [{ alwaysThinkingEnabled: false, ultracode: false }],
    ]);
    expect(value.fakeQuery.getSettings).toHaveBeenCalledTimes(2);
    await value.transport.close();
  });

  it("rejects a Model that cannot keep Ultracode and restores the previous Model", async () => {
    const value = fixture("create", "default", ultracode);
    await value.transport.start();
    value.fakeQuery.getSettings.mockResolvedValueOnce({
      applied: { ultracode: false, ultracodeRequested: true, ultracodeAvailable: false },
      effective: { enableWorkflows: true },
    });

    await expect(value.transport.setModel("haiku")).rejects.toMatchObject({
      reason: "modelUnsupported",
    });
    expect(value.fakeQuery.setModel.mock.calls).toEqual([["haiku"], [undefined]]);
    expect(value.fakeQuery.applyFlagSettings.mock.calls.at(-1)).toEqual([enter]);
    // Ultracode is confirmed on again with the previous Model.
    expect(value.fakeQuery.getSettings).toHaveBeenCalledTimes(3);
    expect(value.onFault).not.toHaveBeenCalled();

    await value.transport.setModel("sonnet");
    await value.transport.setModel("opus");
    expect(value.fakeQuery.setModel.mock.calls.slice(2)).toEqual([["sonnet"], ["opus"]]);
    await value.transport.close();
  });

  it("faults the Session when the confirmed state cannot be restored", async () => {
    const value = fixture("create", "default", ultracode);
    await value.transport.start();
    value.fakeQuery.getSettings.mockResolvedValueOnce({ applied: { ultracode: false } });
    const restoreFailure = new Error("native restore failed");
    value.fakeQuery.setModel.mockResolvedValueOnce(undefined).mockRejectedValueOnce(restoreFailure);

    await expect(value.transport.setModel("haiku")).rejects.toMatchObject({
      reason: "notApplied",
    });
    expect(value.onFault).toHaveBeenCalledWith(restoreFailure);
    await value.transport.close();
  });

  it("faults the Session when the previous Model does not bring Ultracode back", async () => {
    const value = fixture("create", "default", ultracode);
    await value.transport.start();
    const unavailable = {
      applied: { ultracode: false, ultracodeRequested: true, ultracodeAvailable: false },
      effective: { enableWorkflows: true },
    };
    value.fakeQuery.getSettings
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(unavailable);

    await expect(value.transport.setModel("haiku")).rejects.toMatchObject({
      reason: "modelUnsupported",
    });
    expect(value.onFault).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "modelUnsupported" }),
    );
    await value.transport.close();
  });

  it("faults the Session when Claude Code keeps Ultracode on after a rejected switch", async () => {
    const value = fixture("create", "default", harnessThinkingOptionIdSchema.parse("high"));
    await value.transport.start();
    value.fakeQuery.getSettings
      .mockResolvedValueOnce({ applied: { ultracode: false } })
      .mockResolvedValueOnce({ applied: { ultracode: true } });

    await expect(value.transport.setThinkingOption(ultracode)).rejects.toMatchObject({
      reason: "notApplied",
    });
    expect(value.onFault).toHaveBeenCalledWith(
      new Error("Claude Code kept Ultracode on after it was cleared"),
    );
    await value.transport.close();
  });

  it("restores the previous Thinking when a Model switch into Ultracode is not honored", async () => {
    const value = fixture("create", "default", harnessThinkingOptionIdSchema.parse("high"));
    await value.transport.start();
    value.fakeQuery.getSettings
      .mockResolvedValueOnce({
        applied: { ultracode: false, ultracodeRequested: true, ultracodeAvailable: false },
        effective: { enableWorkflows: true },
      })
      .mockResolvedValueOnce({ applied: { ultracode: false } });

    await expect(value.transport.setModel("opus", ultracode)).rejects.toMatchObject({
      name: "ClaudeUltracodeUnavailableError",
    });
    expect(value.fakeQuery.setModel.mock.calls).toEqual([["opus"], [undefined]]);
    // The restored selection is read back as off.
    expect(value.fakeQuery.getSettings).toHaveBeenCalledTimes(2);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("medium"));
    expect(value.fakeQuery.applyFlagSettings.mock.calls).toEqual([
      [enter],
      [{ alwaysThinkingEnabled: true, effortLevel: "high", ultracode: false }],
      [{ alwaysThinkingEnabled: true, effortLevel: "medium" }],
    ]);
    await value.transport.close();
  });

  it("switches Thinking with the Model and restores the Model when that fails", async () => {
    const value = fixture("create", "default", harnessThinkingOptionIdSchema.parse("xhigh"));
    await value.transport.start();
    const auto = harnessThinkingOptionIdSchema.parse("auto");

    value.fakeQuery.applyFlagSettings.mockRejectedValueOnce(new Error("flag write failed"));
    await expect(value.transport.setModel("gemini", auto)).rejects.toThrow("flag write failed");
    expect(value.fakeQuery.setModel.mock.calls).toEqual([["gemini"], [undefined]]);

    await value.transport.setModel("gemini", auto);
    await value.transport.setModel("gemini", auto);
    expect(value.fakeQuery.applyFlagSettings.mock.calls).toEqual([
      [{ alwaysThinkingEnabled: true, effortLevel: null }],
      [{ alwaysThinkingEnabled: true, effortLevel: null }],
    ]);
    expect(value.onFault).not.toHaveBeenCalled();
    await value.transport.close();
  });

  it("leaves other selections unconfirmed and untouched by Ultracode", async () => {
    const value = fixture("create", "default", harnessThinkingOptionIdSchema.parse("max"));
    await value.transport.start();
    await value.transport.setModel("haiku");
    await value.transport.setThinkingOption(harnessThinkingOptionIdSchema.parse("low"));

    expect(value.fakeQuery.getSettings).not.toHaveBeenCalled();
    expect(value.fakeQuery.applyFlagSettings.mock.calls).toEqual([
      [{ alwaysThinkingEnabled: true, effortLevel: "low" }],
    ]);
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport Workflow agent Interactions", () => {
  const workflowProgress = {
    type: "system",
    subtype: "task_progress",
    task_id: "workflow-task",
    tool_use_id: "workflow-call",
    description: "Count lines",
    workflow_progress: [
      { type: "workflow_phase", index: 1, title: "Count" },
      {
        type: "workflow_agent",
        index: 1,
        label: "count:a.txt",
        agentId: "agent-a",
        state: "start",
        startedAt: 1,
      },
    ],
    session_id: "00000000-0000-4000-8000-000000000001",
  } as unknown as SDKMessage;

  it("keeps an agent approval pending across the Root terminal and names the agent", async () => {
    const value = fixture();
    const idleEvents: ClaudeTurnEvent[] = [];
    value.transport.setIdleTurnHandler({
      onEvent: (event) => idleEvents.push(event),
      onTerminal: () => undefined,
    });
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    const events: ClaudeTurnEvent[] = [];
    const turn = value.transport.runTurn(
      "synthetic",
      "00000000-0000-4000-8000-000000000010",
      (event) => events.push(event),
    );
    value.fakeQuery.push(workflowProgress);
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ type: "workflow.updated" })),
    );

    const permission = canUseTool(
      "Bash",
      { command: "wc -l a.txt" },
      {
        signal: new AbortController().signal,
        toolUseID: "agent-bash-tool",
        requestId: "agent-bash-control",
        displayName: "Bash",
        description: "Count lines",
        agentID: "agent-a",
      },
    );
    expect(events.at(-1)).toEqual({
      type: "interaction.requested",
      request: {
        type: "approval",
        requestId: "claude-approval-1",
        title: "count:a.txt: Bash",
        description: "wc -l a.txt\n\nCount lines",
      },
      agentScoped: true,
    });

    completeTurn(value.fakeQuery);
    await expect(turn).resolves.toEqual({ status: "succeeded" });
    expect(events.filter(({ type }) => type === "interaction.closed")).toEqual([]);

    value.transport.setIdleLive(true);
    await value.transport.respondToInteraction({
      type: "approval",
      requestId: "claude-approval-1",
      decision: "allowOnce",
    });
    await expect(permission).resolves.toMatchObject({
      behavior: "allow",
      toolUseID: "agent-bash-tool",
    });
    expect(idleEvents).toContainEqual({
      type: "interaction.closed",
      requestId: "claude-approval-1",
      reason: "responded",
    });
    await value.transport.close();
  });

  it("shows held continuation approvals and denies agent approvals once the held Turn ends", async () => {
    const value = fixture();
    const idleEvents: ClaudeTurnEvent[] = [];
    const terminals: ClaudeTransportTurnResult[] = [];
    value.transport.setIdleTurnHandler({
      onEvent: (event) => idleEvents.push(event),
      onTerminal: (result) => terminals.push(result),
    });
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");
    value.transport.setIdleLive(true);

    const rootPermission = canUseTool(
      "Edit",
      { file_path: "/synthetic/file" },
      {
        signal: new AbortController().signal,
        toolUseID: "root-edit-tool",
        requestId: "root-edit-control",
        displayName: "Edit file",
      },
    );
    const agentPermission = canUseTool(
      "Bash",
      { command: "ls" },
      {
        signal: new AbortController().signal,
        toolUseID: "agent-bash-tool",
        requestId: "agent-bash-control",
        displayName: "Bash",
        agentID: "agent-unlabeled",
      },
    );
    expect(idleEvents).toEqual([
      {
        type: "interaction.requested",
        request: { type: "approval", requestId: "claude-approval-1", title: "Edit file" },
      },
      {
        type: "interaction.requested",
        request: {
          type: "approval",
          requestId: "claude-approval-2",
          title: "Bash",
          description: "ls",
        },
        agentScoped: true,
      },
    ]);

    completeTurn(value.fakeQuery);
    await expect(rootPermission).resolves.toMatchObject({ behavior: "deny" });
    await vi.waitFor(() => expect(terminals).toEqual([{ status: "succeeded" }]));
    expect(idleEvents.at(-1)).toEqual({
      type: "interaction.closed",
      requestId: "claude-approval-1",
      reason: "superseded",
    });

    const closedEvents = idleEvents.length;
    value.transport.setIdleLive(false);
    await expect(agentPermission).resolves.toMatchObject({ behavior: "deny" });
    // The Host Turn already closed its Interactions; nothing is left to notify.
    expect(idleEvents).toHaveLength(closedEvents);
    await value.transport.close();
  });

  it("denies agent approvals when no Host Turn can show them", async () => {
    const value = fixture();
    await value.transport.start();
    const canUseTool = options(value).canUseTool;
    if (!canUseTool) throw new Error("SDK canUseTool callback was not configured");

    await expect(
      canUseTool(
        "Bash",
        { command: "ls" },
        {
          signal: new AbortController().signal,
          toolUseID: "agent-bash-tool",
          requestId: "agent-bash-control",
          displayName: "Bash",
          agentID: "agent-a",
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny" });
    await value.transport.close();
  });
});

describe("ClaudeSdkTransport steer", () => {
  async function enableNativeSteer(
    value: Pick<ReturnType<typeof fixture>, "transport" | "fakeQuery">,
  ) {
    value.fakeQuery.push({
      type: "system",
      subtype: "init",
      capabilities: ["msg_lifecycle_v1"],
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        id: "msg-steer-tool",
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_steer", name: "Bash", input: { command: "sleep 6" } },
        ],
      },
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.canSteerActiveTurn()).toBe(true));
  }

  it("can steer the active Turn only while a root tool call runs", async () => {
    const value = fixture();
    await value.transport.start();
    value.fakeQuery.push({
      type: "system",
      subtype: "init",
      capabilities: ["msg_lifecycle_v1"],
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.supportsNativeSteer()).toBe(true));
    expect(value.transport.canSteerActiveTurn()).toBe(false);
    const turn = value.transport.runTurn(
      "hello",
      "00000000-0000-4000-8000-000000000050",
      () => undefined,
    );
    expect(value.transport.canSteerActiveTurn()).toBe(false);
    await expect(
      value.transport.steer("too early", "00000000-0000-4000-8000-000000000051"),
    ).rejects.toBeInstanceOf(ClaudeSteerMissedTurnError);
    value.fakeQuery.push({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        id: "msg-tool",
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_root", name: "Bash", input: { command: "sleep 6" } },
        ],
      },
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.canSteerActiveTurn()).toBe(true));
    value.fakeQuery.push({
      type: "assistant",
      parent_tool_use_id: "toolu_root",
      message: {
        id: "msg-subagent",
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_child", name: "Read", input: {} }],
      },
    } as unknown as SDKMessage);
    value.fakeQuery.push({
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_root", content: "" }],
      },
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.canSteerActiveTurn()).toBe(false));
    await expect(
      value.transport.steer("too late", "00000000-0000-4000-8000-000000000052"),
    ).rejects.toBeInstanceOf(ClaudeSteerMissedTurnError);
    completeTurn(value.fakeQuery);
    await turn;
    expect(value.transport.canSteerActiveTurn()).toBe(false);
    await value.transport.close();
    const prompt = value.queryInput().prompt;
    if (typeof prompt === "string" || !prompt) throw new Error("expected streaming input");
    const input = prompt[Symbol.asyncIterator]();
    await expect(input.next()).resolves.toMatchObject({ value: { message: { content: "hello" } } });
    await expect(input.next()).resolves.toMatchObject({ done: true });
  });

  it("steers a held Turn's continuation while its idle stream is live", async () => {
    const value = fixture();
    const idleEvents: ClaudeTurnEvent[] = [];
    const idleTerminals: ClaudeTransportTurnResult[] = [];
    await value.transport.start();
    value.fakeQuery.push({
      type: "system",
      subtype: "init",
      capabilities: ["msg_lifecycle_v1"],
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.supportsNativeSteer()).toBe(true));
    expect(value.transport.canSteerActiveTurn()).toBe(false);
    value.transport.setIdleTurnHandler({
      onEvent: (event) => idleEvents.push(event),
      onTerminal: (result) => idleTerminals.push(result),
    });
    value.transport.setIdleLive(true);
    expect(value.transport.canSteerActiveTurn()).toBe(true);

    const steerId = "00000000-0000-4000-8000-000000000060";
    const takeovers: boolean[] = [];
    const steered = value.transport.steer("background status?", steerId, (started) =>
      takeovers.push(started),
    );
    const prompt = value.queryInput().prompt;
    if (typeof prompt === "string" || !prompt) throw new Error("expected streaming input");
    const input = prompt[Symbol.asyncIterator]();
    await expect(input.next()).resolves.toMatchObject({
      done: false,
      value: {
        type: "user",
        priority: "next",
        uuid: steerId,
        origin: { kind: "human" },
        message: { role: "user", content: "background status?" },
      },
    });
    value.fakeQuery.push({
      type: "command_lifecycle",
      state: "queued",
      command_uuid: steerId,
      uuid: "00000000-0000-4000-8000-000000000061",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    await steered;
    expect(takeovers).toEqual([]);

    // Claude drains the steer into its next native turn, reported once.
    for (const state of ["started", "completed"]) {
      value.fakeQuery.push({
        type: "command_lifecycle",
        state,
        command_uuid: steerId,
        uuid: "00000000-0000-4000-8000-000000000064",
        session_id: "00000000-0000-4000-8000-000000000001",
      } as unknown as SDKMessage);
    }
    await vi.waitFor(() => expect(takeovers).toEqual([true]));

    // The answer runs as the held Turn's next Segment through the idle handler.
    pushAssistantText(
      value.fakeQuery,
      "The background Agent is still running.",
      "00000000-0000-4000-8000-000000000062",
    );
    completeTurn(value.fakeQuery);
    await vi.waitFor(() => expect(idleTerminals).toEqual([{ status: "succeeded" }]));
    expect(idleEvents.some(({ type }) => type === "text.delta")).toBe(true);
    expect(value.transport.canSteerActiveTurn()).toBe(true);

    value.transport.setIdleLive(false);
    expect(value.transport.canSteerActiveTurn()).toBe(false);
    await expect(
      value.transport.steer("too late", "00000000-0000-4000-8000-000000000063"),
    ).rejects.toBeInstanceOf(ClaudeSteerMissedTurnError);
    await value.transport.close();
  });

  it("supports native steering only after init reports msg_lifecycle_v1", async () => {
    const value = fixture();
    await value.transport.start();
    expect(value.transport.supportsNativeSteer()).toBe(false);
    value.fakeQuery.push({
      type: "system",
      subtype: "init",
      capabilities: ["interrupt_receipt_v1"],
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.supportsNativeSteer()).toBe(false));
    value.fakeQuery.push({
      type: "system",
      subtype: "init",
      capabilities: ["interrupt_receipt_v1", "msg_lifecycle_v1"],
    } as unknown as SDKMessage);
    await vi.waitFor(() => expect(value.transport.supportsNativeSteer()).toBe(true));
    await value.transport.close();
  });

  it("pushes priority next and accepts when Claude queues that command", async () => {
    const value = fixture();
    await value.transport.start();
    const prompt = value.queryInput().prompt;
    if (typeof prompt === "string" || !prompt) throw new Error("expected streaming input");
    const input = prompt[Symbol.asyncIterator]();
    const turn = value.transport.runTurn(
      "hello",
      "00000000-0000-4000-8000-000000000030",
      () => undefined,
    );
    await expect(input.next()).resolves.toMatchObject({
      done: false,
      value: {
        type: "user",
        message: { role: "user", content: "hello" },
        parent_tool_use_id: null,
      },
    });
    await enableNativeSteer(value);
    const steerId = "00000000-0000-4000-8000-000000000031";
    let settled = false;
    const steered = value.transport.steer("PIN", steerId).then(() => {
      settled = true;
    });
    await expect(input.next()).resolves.toMatchObject({
      done: false,
      value: {
        type: "user",
        priority: "next",
        uuid: steerId,
        origin: { kind: "human" },
        parent_tool_use_id: null,
        session_id: "00000000-0000-4000-8000-000000000001",
        message: { role: "user", content: "PIN" },
      },
    });
    value.fakeQuery.push({
      type: "command_lifecycle",
      state: "queued",
      command_uuid: steerId,
      uuid: "00000000-0000-4000-8000-000000000032",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    await steered;
    expect(settled).toBe(true);
    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });

  it("reports a queued steer that ends without a native turn", async () => {
    const value = fixture();
    await value.transport.start();
    const turn = value.transport.runTurn(
      "hello",
      "00000000-0000-4000-8000-000000000042",
      () => undefined,
    );
    await enableNativeSteer(value);
    const steerId = "00000000-0000-4000-8000-000000000043";
    const takeovers: boolean[] = [];
    const steered = value.transport.steer("PIN", steerId, (started) => takeovers.push(started));
    for (const state of ["queued", "cancelled"]) {
      value.fakeQuery.push({
        type: "command_lifecycle",
        state,
        command_uuid: steerId,
        uuid: "00000000-0000-4000-8000-000000000044",
        session_id: "00000000-0000-4000-8000-000000000001",
      } as unknown as SDKMessage);
    }
    await steered;
    await vi.waitFor(() => expect(takeovers).toEqual([false]));
    completeTurn(value.fakeQuery);
    await turn;
    await value.transport.close();
  });

  it("keeps a written steer accepted when the Turn ends before Claude queues it", async () => {
    const value = fixture();
    await value.transport.start();
    const turn = value.transport.runTurn(
      "hello",
      "00000000-0000-4000-8000-000000000034",
      () => undefined,
    );
    await enableNativeSteer(value);
    const steerId = "00000000-0000-4000-8000-000000000035";
    let rejected = false;
    const steered = value.transport.steer("PIN", steerId).catch((error: unknown) => {
      rejected = true;
      throw error;
    });
    completeTurn(value.fakeQuery);
    await turn;
    expect(rejected).toBe(false);
    value.fakeQuery.push({
      type: "command_lifecycle",
      state: "queued",
      command_uuid: steerId,
      uuid: "00000000-0000-4000-8000-000000000037",
      session_id: "00000000-0000-4000-8000-000000000001",
    } as unknown as SDKMessage);
    await expect(steered).resolves.toBeUndefined();
    await expect(
      value.transport.steer("later", "00000000-0000-4000-8000-000000000036"),
    ).rejects.toBeInstanceOf(ClaudeSteerMissedTurnError);
    await value.transport.close();
  });

  it("accepts a written steer after a bounded wait when Claude sends no queued receipt", async () => {
    const value = fixture();
    const transport = new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      sessionId: "00000000-0000-4000-8000-000000000001",
      openMode: "create",
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      closeTimeoutMs: 100,
      steerQueuedTimeoutMs: 20,
      onPermissionModeChanged: value.onPermissionModeChanged,
      onFault: value.onFault,
      onPlanLimit: value.onPlanLimit,
      queryFactory: value.queryFactory,
    });
    await transport.start();
    const turn = transport.runTurn(
      "hello",
      "00000000-0000-4000-8000-000000000038",
      () => undefined,
    );
    await enableNativeSteer({ transport, fakeQuery: value.fakeQuery });
    const takeovers: boolean[] = [];
    await expect(
      transport.steer("PIN", "00000000-0000-4000-8000-000000000039", (started) =>
        takeovers.push(started),
      ),
    ).resolves.toBeUndefined();
    // Without a receipt nothing reports its fate, so it is no longer awaited.
    expect(takeovers).toEqual([false]);
    completeTurn(value.fakeQuery);
    await turn;
    await transport.close();
  });

  it("does not report written input as rejected when close loses the receipt", async () => {
    const value = fixture();
    await value.transport.start();
    void value.transport
      .runTurn("hello", "00000000-0000-4000-8000-000000000040", () => undefined)
      .catch(() => undefined);
    await enableNativeSteer(value);
    const takeovers: boolean[] = [];
    const steered = value.transport.steer(
      "PIN",
      "00000000-0000-4000-8000-000000000041",
      (started) => takeovers.push(started),
    );
    const lostReceipt = expect(steered).rejects.toThrow("receipt was lost after input was written");
    await value.transport.close();
    await lostReceipt;
    expect(takeovers).toEqual([false]);
    await expect(steered).rejects.not.toBeInstanceOf(ClaudeSteerMissedTurnError);
  });

  it("forwards additionalDirectories to Claude SDK query options when non-empty", async () => {
    const fakeQuery = new FakeQuery();
    let captured: QueryInput | undefined;
    const transport = new ClaudeSdkTransport({
      command: process.execPath,
      cwd: process.cwd(),
      additionalDirectories: ["/tmp/extra-a", "/tmp/extra-b"],
      sessionId: "00000000-0000-4000-8000-000000000042",
      openMode: "create",
      permissionMode: "default",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("auto"),
      allowDangerouslySkipPermissions: true,
      closeTimeoutMs: 100,
      onPermissionModeChanged: vi.fn(),
      onFault: vi.fn(),
      onPlanLimit: vi.fn(),
      queryFactory: vi.fn((input) => {
        captured = input;
        return fakeQuery as unknown as Query;
      }),
    });
    await transport.start();
    expect(captured?.options?.additionalDirectories).toEqual(["/tmp/extra-a", "/tmp/extra-b"]);
    await transport.close();
  });
});
