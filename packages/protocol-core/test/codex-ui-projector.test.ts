import { configureSubagentEvent } from "@codexhost/harness-adapter";
import { describe, expect, it } from "vitest";
import type {
  HostApprovalInteraction,
  HostCommandExecutionItem,
  HostFileChangeItem,
  HostMcpToolCallItem,
  HostQuestionInteraction,
  HostSubagentDelegationItem,
  HostThreadSnapshot,
  HostToolExecutionItem,
  HostWebSearchItem,
} from "@codexhost/harness-adapter";
import {
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  type JsonValue,
  nativeCheckpointRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";

import {
  CodexTurnProjector,
  historicalPlanUpdate,
  projectHistoricalTurn,
  type TodoPlan,
} from "../src/index.js";

const turnId = hostTurnIdSchema.parse("turn-1");
const itemId = (value: string) => hostItemIdSchema.parse(value);

function projector(): CodexTurnProjector {
  return new CodexTurnProjector({
    threadId: "thread-1",
    turnId,
    cwd: "/workspace",
    startedAtMs: 1_000,
  });
}

describe("Codex UI projector", () => {
  it("omits terminal Reasoning line breaks in live and historical Desktop text", () => {
    const value = projector();
    const reasoningId = itemId("line-break-reasoning");
    const rawText = "First\n\n\r\nSecond\r\n\n";
    const visibleText = "First\n\n\r\nSecond";
    const summary = ["**First**", "**Second**"];
    value.project({ type: "turn.started", turnId });
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "reasoning", itemId: reasoningId, text: "" },
      }).messages,
    ).toEqual([]);
    const first = value.project({
      type: "item.updated",
      turnId,
      itemId: reasoningId,
      update: { type: "text.append", text: "First\n\n" },
    });
    expect(
      first.messages.filter(({ method }) => method === "item/commandExecution/outputDelta"),
    ).toMatchObject([{ params: { delta: "First" } }]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: reasoningId,
        update: { type: "text.append", text: "\r\n" },
      }).messages,
    ).toEqual([]);
    const continued = value.project({
      type: "item.updated",
      turnId,
      itemId: reasoningId,
      update: { type: "text.append", text: "Second\r\n\n" },
    });
    expect(
      continued.messages.filter(({ method }) => method === "item/commandExecution/outputDelta"),
    ).toMatchObject([{ params: { delta: "\n\n\r\nSecond" } }]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: { type: "reasoning", itemId: reasoningId, text: rawText },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      { method: "item/reasoning/summaryPartAdded", params: { summaryIndex: 1 } },
      {
        method: "item/reasoning/summaryTextDelta",
        params: { summaryIndex: 1, delta: "**Second**" },
      },
      { params: { item: { type: "reasoning", summary } } },
      { params: { item: { type: "commandExecution", aggregatedOutput: visibleText } } },
    ]);
    expect(
      value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } })
        .completedTurn,
    ).toMatchObject({
      items: [
        { type: "reasoning", summary },
        { type: "commandExecution", aggregatedOutput: visibleText },
      ],
    });

    const snapshot: HostThreadSnapshot["turns"][number] = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: "pi",
        nativeSessionId: "session-1",
        nativeTurnKey: "turn-1",
        formatVersion: 1,
      }),
      input: [],
      items: [
        {
          item: { type: "reasoning", itemId: reasoningId, text: rawText },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "succeeded" },
    };
    expect(projectHistoricalTurn({ turnId, cwd: "/workspace", snapshot })).toMatchObject({
      items: [
        { type: "reasoning", summary },
        { type: "commandExecution", aggregatedOutput: visibleText },
      ],
    });
    expect(
      projectHistoricalTurn({
        turnId,
        cwd: "/workspace",
        snapshot: {
          ...snapshot,
          items: [
            {
              item: { type: "reasoning", itemId: reasoningId, text: "\r\n\n" },
              outcome: { status: "succeeded" },
            },
          ],
        },
      }).items,
    ).toEqual([]);
  });

  it("keeps steered input inside its Turn, tagged for Desktop only while live", () => {
    const steered = {
      type: "userMessage" as const,
      itemId: itemId("steer-1"),
      input: [{ type: "text" as const, text: "also run the tests" }],
    };
    const live = projector();
    live.project({ type: "turn.started", turnId });
    live.bindUserMessageClientId(steered.itemId, "desktop-message");
    const started = live.project({ type: "item.started", turnId, item: steered });
    expect(started.messages).toMatchObject([
      {
        method: "item/started",
        params: {
          turnId,
          item: { id: "steer-1", type: "userMessage", clientId: "desktop-message" },
        },
      },
    ]);
    live.project({
      type: "item.completed",
      turnId,
      snapshot: { item: steered, outcome: { status: "succeeded" } },
    });
    expect(live.pendingTurn().items).toContainEqual(
      expect.objectContaining({ id: "steer-1", clientId: "desktop-message" }),
    );

    const historical = projectHistoricalTurn({
      turnId,
      cwd: "/workspace",
      snapshot: {
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId: "pi",
          nativeSessionId: "native",
          nativeTurnKey: "user",
          formatVersion: 1,
        }),
        input: [{ type: "text", text: "start" }],
        items: [{ item: steered, outcome: { status: "succeeded" } }],
        outcome: { status: "succeeded" },
      },
    });
    expect(historical.items).toEqual([
      expect.objectContaining({ type: "userMessage", id: "turn-1-user" }),
      {
        id: "steer-1",
        type: "userMessage",
        clientId: null,
        content: [{ type: "text", text: "also run the tests", text_elements: [] }],
      },
    ]);
  });

  it.each([true, false])("restores Desktop image attachments (request heading: %s)", (request) => {
    const text = [
      "",
      "# Files mentioned by the user:",
      "",
      "## codex-clipboard-1.png: C:/Users/me/AppData/Local/Temp/codex-clipboard-1.png",
      "Image attachment: true",
      "",
      "## notes.md: /work/notes.md",
      "",
      ...(request
        ? ["## My request:", "## typed.png: /work/typed.png", "Image attachment: true"]
        : []),
    ].join("\n");
    const input = [{ type: "text" as const, text }];
    const content = [
      { type: "text", text, text_elements: [] },
      { type: "localImage", path: "C:/Users/me/AppData/Local/Temp/codex-clipboard-1.png" },
    ];

    const live = new CodexTurnProjector({
      threadId: "thread-1",
      turnId,
      cwd: "/workspace",
      startedAtMs: 1_000,
      initialInput: input,
    });
    expect(live.project({ type: "turn.started", turnId }).messages).toContainEqual(
      expect.objectContaining({
        method: "item/started",
        params: expect.objectContaining({
          item: { id: "turn-1-user", type: "userMessage", clientId: null, content },
        }),
      }),
    );
    const snapshotOnly = new CodexTurnProjector({
      threadId: "thread-1",
      turnId,
      cwd: "/workspace",
      startedAtMs: 1_000,
      snapshotInput: input,
    });
    expect(snapshotOnly.project({ type: "turn.started", turnId }).messages).not.toContainEqual(
      expect.objectContaining({ method: "item/started" }),
    );
    expect(snapshotOnly.pendingTurn().items).toEqual([]);
    expect(snapshotOnly.snapshotTurn().items).toEqual([
      { id: "turn-1-user", type: "userMessage", clientId: null, content },
    ]);

    const steered = { type: "userMessage" as const, itemId: itemId("steer-1"), input };
    expect(live.project({ type: "item.started", turnId, item: steered }).messages).toMatchObject([
      { method: "item/started", params: { item: { id: "steer-1", content } } },
    ]);

    const historical = projectHistoricalTurn({
      turnId,
      cwd: "/workspace",
      snapshot: {
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId: "claude-code",
          nativeSessionId: "native",
          nativeTurnKey: "user",
          formatVersion: 1,
        }),
        input,
        items: [],
        outcome: { status: "succeeded" },
      },
    });
    expect(historical.items).toEqual([
      { id: "turn-1-user", type: "userMessage", clientId: null, content },
    ]);
  });

  it("does not invent historical duration from invalid native timing", () => {
    const snapshot: HostThreadSnapshot["turns"][number] = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: "kiro-cli",
        nativeSessionId: "native",
        nativeTurnKey: "user",
        formatVersion: 1,
      }),
      input: [],
      items: [],
      outcome: { status: "succeeded" },
      startedAtMs: 2_000,
      completedAtMs: 1_000,
    };
    expect(projectHistoricalTurn({ turnId, cwd: "/workspace", snapshot })).toMatchObject({
      items: [],
      startedAt: null,
      completedAt: null,
      durationMs: null,
    });
    const wake = projectHistoricalTurn({
      turnId,
      cwd: "/workspace",
      snapshot: {
        ...snapshot,
        items: [
          {
            item: { type: "agentMessage", itemId: itemId("wake"), text: "Timer expired" },
            outcome: { status: "succeeded" },
          },
        ],
      },
    });
    expect(wake.items).toMatchObject([
      { id: "wake", type: "agentMessage", text: "Timer expired", phase: "final_answer" },
    ]);
  });

  it("projects a complete historical Snapshot without replaying notifications", () => {
    const snapshot: HostThreadSnapshot["turns"][number] = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: "pi",
        nativeSessionId: "session-1",
        nativeTurnKey: "native-turn-1",
        formatVersion: 1,
      }),
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId: "pi",
        nativeSessionId: "session-1",
        checkpointId: "checkpoint-1",
        formatVersion: 1,
      }),
      input: [{ type: "text", text: "question" }],
      items: [
        {
          item: {
            type: "reasoning",
            itemId: itemId("historical-reasoning"),
            text: "visible analysis",
          },
          outcome: { status: "succeeded" },
        },
        {
          item: { type: "agentMessage", itemId: itemId("historical-agent"), text: "answer" },
          outcome: { status: "succeeded" },
        },
        {
          item: {
            type: "toolExecution",
            itemId: itemId("historical-tool"),
            toolName: "read",
            arguments: { path: "a.txt" },
            output: { content: [{ type: "text", text: "contents" }] },
          },
          outcome: { status: "succeeded" },
        },
        {
          item: {
            type: "subagentDelegation",
            itemId: itemId("historical-subagent"),
            operation: "spawn",
            subagents: [
              {
                subagentId: "historical-agent-1",
                description: "Inspect history",
                background: false,
                status: "completed",
                resultSummary: "Done",
              },
            ],
          },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "succeeded" },
    };

    expect(projectHistoricalTurn({ turnId, cwd: "/workspace", snapshot })).toEqual({
      codexhostFileOperations: [],
      id: "turn-1",
      status: "completed",
      items: [
        {
          id: "turn-1-user",
          type: "userMessage",
          clientId: null,
          content: [{ type: "text", text: "question", text_elements: [] }],
        },
        {
          id: "historical-reasoning-summary",
          type: "reasoning",
          summary: ["**visible analysis**"],
          content: [],
        },
        {
          id: "historical-reasoning",
          type: "commandExecution",
          command: "thinking",
          cwd: "/workspace",
          processId: null,
          source: "agent",
          status: "completed",
          commandActions: [],
          aggregatedOutput: "visible analysis",
          exitCode: 0,
          durationMs: null,
        },
        {
          id: "historical-agent",
          type: "agentMessage",
          text: "answer",
          phase: null,
          memoryCitation: null,
        },
        expect.objectContaining({
          id: "historical-tool",
          type: "commandExecution",
          command: "read a.txt",
          aggregatedOutput: "contents",
          status: "completed",
        }),
        expect.objectContaining({
          id: "historical-subagent",
          type: "collabAgentToolCall",
          status: "completed",
          receiverThreadIds: ["historical-agent-1"],
        }),
      ],
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
      itemsView: "full",
    });
  });

  it("projects Agent Message and Command Execution lifecycles", () => {
    const value = projector();
    const agentId = itemId("agent-1");
    const commandId = itemId("command-1");

    expect(value.project({ type: "turn.started", turnId }).messages).toMatchObject([
      { method: "turn/started", params: { turn: { status: "inProgress" } } },
    ]);
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "agentMessage", itemId: agentId, text: "" },
      }).messages,
    ).toEqual([]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: agentId,
        update: { type: "text.append", text: "done" },
      }).messages,
    ).toMatchObject([
      { method: "item/started", params: { item: { type: "agentMessage", text: "" } } },
      { method: "item/agentMessage/delta", params: { delta: "done" } },
    ]);
    value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { type: "agentMessage", itemId: agentId, text: "done" },
        outcome: { status: "succeeded" },
      },
    });

    const command: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: commandId,
      command: "printf done",
    };
    expect(value.project({ type: "item.started", turnId, item: command }).messages).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            type: "commandExecution",
            cwd: "/workspace",
            status: "inProgress",
            source: "agent",
          },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: commandId,
        update: { type: "output.append", text: "done\n" },
      }).messages,
    ).toMatchObject([{ method: "item/commandExecution/outputDelta", params: { delta: "done\n" } }]);
    const commandCompleted = value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { ...command, output: "done\n", exitCode: 0, durationMs: 25 },
        outcome: { status: "succeeded" },
      },
    });
    expect(commandCompleted.messages).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            type: "commandExecution",
            status: "completed",
            aggregatedOutput: "done\n",
            exitCode: 0,
            durationMs: 25,
          },
        },
      },
    ]);

    const completed = value.project(
      { type: "turn.completed", turnId, outcome: { status: "succeeded" } },
      2_500,
    );
    expect(completed.completedTurn).toMatchObject({
      status: "completed",
      durationMs: 1_500,
      items: [{ type: "agentMessage", text: "done" }],
    });
  });

  it("fills completed Command, Tool, and Reasoning duration from Item start time", () => {
    const value = projector();
    const commandId = itemId("timed-command");
    const toolId = itemId("timed-tool");
    const reasoningId = itemId("timed-reasoning");
    const providedId = itemId("provided-duration");
    value.project({ type: "turn.started", turnId });

    expect(
      value.project(
        {
          type: "item.started",
          turnId,
          item: { type: "commandExecution", itemId: commandId, command: "sleep 1" },
        },
        2_000,
      ).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          startedAtMs: 2_000,
          item: { type: "commandExecution", durationMs: null, status: "inProgress" },
        },
      },
    ]);
    expect(
      value.project(
        {
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "commandExecution",
              itemId: commandId,
              command: "sleep 1",
              output: "ok",
              exitCode: 0,
            },
            outcome: { status: "succeeded" },
          },
        },
        4_500,
      ).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: {
          startedAtMs: 2_000,
          completedAtMs: 4_500,
          item: { type: "commandExecution", durationMs: 2_500, exitCode: 0 },
        },
      },
    ]);

    value.project(
      {
        type: "item.started",
        turnId,
        item: {
          type: "commandExecution",
          itemId: providedId,
          command: "printf done",
        },
      },
      5_000,
    );
    expect(
      value.project(
        {
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "commandExecution",
              itemId: providedId,
              command: "printf done",
              exitCode: 0,
              durationMs: 25,
            },
            outcome: { status: "succeeded" },
          },
        },
        8_000,
      ).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: {
          startedAtMs: 5_000,
          completedAtMs: 8_000,
          item: { type: "commandExecution", durationMs: 25 },
        },
      },
    ]);

    value.project(
      {
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId: toolId,
          toolName: "Read",
          arguments: { path: "a.ts" },
        },
      },
      9_000,
    );
    expect(
      value.project(
        {
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "toolExecution",
              itemId: toolId,
              toolName: "Read",
              arguments: { path: "a.ts" },
              output: { content: [{ type: "text", text: "contents" }] },
            },
            outcome: { status: "succeeded" },
          },
        },
        10_250,
      ).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: {
          startedAtMs: 9_000,
          completedAtMs: 10_250,
          item: {
            type: "commandExecution",
            command: "read a.ts",
            durationMs: 1_250,
          },
        },
      },
    ]);

    value.project(
      {
        type: "item.started",
        turnId,
        item: { type: "reasoning", itemId: reasoningId, text: "" },
      },
      11_000,
    );
    value.project(
      {
        type: "item.updated",
        turnId,
        itemId: reasoningId,
        update: { type: "text.append", text: "thinking" },
      },
      11_500,
    );
    const reasoningCompleted = value.project(
      {
        type: "item.completed",
        turnId,
        snapshot: {
          item: { type: "reasoning", itemId: reasoningId, text: "thinking" },
          outcome: { status: "succeeded" },
        },
      },
      13_000,
    );
    expect(reasoningCompleted.messages).toMatchObject([
      { method: "item/reasoning/summaryPartAdded" },
      { method: "item/reasoning/summaryTextDelta", params: { delta: "**thinking**" } },
      {
        method: "item/completed",
        params: {
          startedAtMs: 11_500,
          completedAtMs: 13_000,
          item: { id: `${reasoningId}-summary`, type: "reasoning" },
        },
      },
      {
        method: "item/completed",
        params: {
          startedAtMs: 11_500,
          completedAtMs: 13_000,
          item: {
            id: reasoningId,
            type: "commandExecution",
            command: "thinking",
            durationMs: 1_500,
          },
        },
      },
    ]);
  });

  it("projects Subagent delegation through native collaboration Items", () => {
    const value = projector();
    const delegationId = itemId("delegation-1");
    const startedItem: HostSubagentDelegationItem = {
      type: "subagentDelegation",
      itemId: delegationId,
      operation: "spawn",
      subagents: [
        {
          subagentId: "claude-agent-1",
          description: "Inspect implementation",
          role: "Explore",
          model: "grok-4.6",
          reasoningEffort: "high",
          background: true,
          status: "pending",
        },
      ],
    };
    value.project({ type: "turn.started", turnId });

    expect(
      value.project({ type: "item.started", turnId, item: startedItem }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            id: "delegation-1",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            status: "inProgress",
            senderThreadId: "thread-1",
            receiverThreadIds: ["claude-agent-1"],
            model: "grok-4.6",
            reasoningEffort: "high",
            agentsStates: {
              "claude-agent-1": { status: "pendingInit", message: null },
            },
          },
        },
      },
    ]);
    const startedSubagent = startedItem.subagents[0];
    if (!startedSubagent) throw new Error("Test delegation has no Subagent");
    const runningSubagent = { ...startedSubagent, status: "running" as const };
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: delegationId,
        update: { type: "subagents.replace", subagents: [runningSubagent] },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            type: "collabAgentToolCall",
            agentsStates: {
              "claude-agent-1": { status: "running", message: null },
            },
          },
        },
      },
    ]);
    const completedItem: HostSubagentDelegationItem = {
      ...startedItem,
      subagents: [
        {
          ...startedSubagent,
          status: "completed",
          resultSummary: "Inspection complete",
        },
      ],
    };
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: delegationId,
        update: { type: "subagents.replace", subagents: completedItem.subagents },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            type: "collabAgentToolCall",
            agentsStates: {
              "claude-agent-1": { status: "completed", message: "Inspection complete" },
            },
          },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: { item: completedItem, outcome: { status: "succeeded" } },
      }).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            type: "collabAgentToolCall",
            status: "completed",
            agentsStates: {
              "claude-agent-1": { status: "completed", message: "Inspection complete" },
            },
          },
        },
      },
    ]);
  });

  it.each([
    { configurations: [{}], expected: { model: null, reasoningEffort: null } },
    { configurations: [], expected: { model: null, reasoningEffort: null } },
    {
      configurations: [{ model: "provider/raw-model-id" }],
      expected: { model: "provider/raw-model-id", reasoningEffort: null },
    },
    {
      configurations: [{ reasoningEffort: "xhigh" }],
      expected: { model: null, reasoningEffort: "xhigh" },
    },
    {
      configurations: [
        { model: "grok-4.6", reasoningEffort: "high" },
        { model: "grok-4.6", reasoningEffort: "high" },
      ],
      expected: { model: "grok-4.6", reasoningEffort: "high" },
    },
    {
      configurations: [{ model: "grok-4.6" }, {}],
      expected: { model: null, reasoningEffort: null },
    },
    {
      configurations: [{ model: "model-a" }, { model: "model-b" }],
      expected: { model: null, reasoningEffort: null },
    },
    {
      configurations: [
        { model: "grok-4.6", reasoningEffort: "high" },
        { model: "grok-4.6", reasoningEffort: "low" },
      ],
      expected: { model: null, reasoningEffort: null },
    },
  ])(
    "preserves native Subagent configuration without formatting or group guesses: %j",
    ({ configurations, expected }) => {
      const value = projector();
      const item: HostSubagentDelegationItem = {
        type: "subagentDelegation",
        itemId: itemId("child-config"),
        operation: "spawn",
        subagents: configurations.map((configuration, index) => ({
          subagentId: `child-${index}`,
          description: "Inspect",
          background: true,
          status: "completed",
          ...configuration,
        })),
      };
      value.project({ type: "turn.started", turnId });
      expect(value.project({ type: "item.started", turnId, item }).messages).toMatchObject([
        { method: "item/started", params: { item: expected } },
      ]);
      const historical = projectHistoricalTurn({
        turnId,
        cwd: "/workspace",
        snapshot: {
          nativeTurnRef: nativeTurnRefSchema.parse({
            harnessId: "grok",
            nativeSessionId: "parent",
            nativeTurnKey: "turn-1",
            formatVersion: 1,
          }),
          input: [{ type: "text", text: "delegate" }],
          items: [{ item, outcome: { status: "succeeded" } }],
          outcome: { status: "succeeded" },
        },
      });
      expect(historical.items).toMatchObject([{ type: "userMessage" }, expected]);
    },
  );

  it.each([
    [{ status: "succeeded" }, "completed"],
    [
      {
        status: "failed",
        error: { code: "nativeFailure", message: "Summary failed", retryable: true },
      },
      "failed",
    ],
    [{ status: "cancelled", reason: "Summary cancelled" }, "interrupted"],
  ] as const)("includes compaction outcome only in client snapshots: %s", (outcome, status) => {
    const value = projector();
    const item = { type: "contextCompaction" as const, itemId: itemId("compact-snapshot") };
    value.project({ type: "turn.started", turnId });
    const started = value.project({ type: "item.started", turnId, item });
    expect(started.messages).toMatchObject([
      {
        method: "item/started",
        params: { item: { id: item.itemId, type: item.type } },
      },
    ]);
    expect(value.snapshotTurn()).toMatchObject({
      status: "inProgress",
      items: expect.arrayContaining([{ id: item.itemId, type: item.type, status: "inProgress" }]),
    });
    value.project({ type: "item.completed", turnId, snapshot: { item, outcome } });
    expect(value.snapshotTurn()).toMatchObject({
      status: "inProgress",
      items: expect.arrayContaining([
        expect.objectContaining({ id: item.itemId, type: item.type, status }),
      ]),
    });
    expect(value.pendingTurn().items).not.toContainEqual(
      expect.objectContaining({ type: item.type }),
    );
  });

  it("keeps a compaction receipt in the client snapshot, not on the Desktop wire", () => {
    const value = projector();
    const item = { type: "contextCompaction" as const, itemId: itemId("manual") };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item });
    const { messages } = value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { ...item, compactionResult: "committed" },
        outcome: { status: "succeeded" },
      },
    });
    expect(value.snapshotTurn().items).toMatchObject([{ compactionResult: "committed" }]);
    expect(JSON.stringify(messages)).not.toContain("compactionResult");
  });

  it("projects native context compaction before the continued Agent reply", () => {
    const value = projector();
    const compactionId = itemId("compaction-1");
    const agentId = itemId("agent-after-compaction");
    value.project({ type: "turn.started", turnId });

    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "contextCompaction", itemId: compactionId },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: { item: { id: compactionId, type: "contextCompaction" } },
      },
    ]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: { type: "contextCompaction", itemId: compactionId },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: { item: { id: compactionId, type: "contextCompaction" } },
      },
    ]);

    value.project({
      type: "item.started",
      turnId,
      item: { type: "agentMessage", itemId: agentId, text: "continued" },
    });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { type: "agentMessage", itemId: agentId, text: "continued" },
        outcome: { status: "succeeded" },
      },
    });
    expect(
      value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } })
        .completedTurn,
    ).toMatchObject({ items: [{ id: agentId, type: "agentMessage", text: "continued" }] });
  });

  it("projects Reasoning before a deferred Agent Message through one summary part", () => {
    const value = projector();
    const agentId = itemId("deferred-agent");
    const reasoningId = itemId("reasoning-1");
    value.project({ type: "turn.started", turnId });

    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "agentMessage", itemId: agentId, text: "" },
      }).messages,
    ).toEqual([]);
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "reasoning", itemId: reasoningId, text: "" },
      }).messages,
    ).toEqual([]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: reasoningId,
        update: { type: "text.append", text: "Visible step. Then" },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          item: { id: `${reasoningId}-summary`, type: "reasoning", summary: [], content: [] },
        },
      },
      {
        method: "item/started",
        params: {
          item: { id: reasoningId, type: "commandExecution", command: "thinking" },
        },
      },
      {
        method: "item/commandExecution/outputDelta",
        params: { itemId: reasoningId, delta: "Visible step. Then" },
      },
      {
        method: "item/reasoning/summaryPartAdded",
        params: { itemId: `${reasoningId}-summary`, summaryIndex: 0 },
      },
      {
        method: "item/reasoning/summaryTextDelta",
        params: {
          itemId: `${reasoningId}-summary`,
          summaryIndex: 0,
          delta: "**Visible step**\n\nThen",
        },
      },
    ]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: reasoningId,
        update: { type: "text.append", text: " more." },
      }).messages,
    ).toMatchObject([
      {
        method: "item/commandExecution/outputDelta",
        params: { itemId: reasoningId, delta: " more." },
      },
      {
        method: "item/reasoning/summaryTextDelta",
        params: { itemId: `${reasoningId}-summary`, summaryIndex: 0, delta: " more." },
      },
    ]);
    const reasoningCompleted = value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { type: "reasoning", itemId: reasoningId, text: "Visible step. Then more." },
        outcome: { status: "succeeded" },
      },
    });
    expect(reasoningCompleted.messages).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            id: `${reasoningId}-summary`,
            type: "reasoning",
            summary: ["**Visible step**\n\nThen more."],
            content: [],
          },
        },
      },
      {
        method: "item/completed",
        params: {
          item: {
            id: reasoningId,
            type: "commandExecution",
            command: "thinking",
            aggregatedOutput: "Visible step. Then more.",
          },
        },
      },
    ]);
    expect(JSON.stringify(reasoningCompleted)).not.toContain("summaryTextDelta");

    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: agentId,
        update: { type: "text.append", text: "answer" },
      }).messages,
    ).toMatchObject([
      { method: "item/started", params: { item: { id: agentId, type: "agentMessage" } } },
      { method: "item/agentMessage/delta", params: { itemId: agentId, delta: "answer" } },
    ]);
    value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { type: "agentMessage", itemId: agentId, text: "answer" },
        outcome: { status: "succeeded" },
      },
    });
    const completed = value.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(completed.completedTurn).toMatchObject({
      items: [
        {
          id: `${reasoningId}-summary`,
          type: "reasoning",
          summary: ["**Visible step**\n\nThen more."],
          content: [],
        },
        {
          id: reasoningId,
          type: "commandExecution",
          command: "thinking",
          aggregatedOutput: "Visible step. Then more.",
        },
        { id: agentId, type: "agentMessage", text: "answer" },
      ],
    });
  });

  it("omits an empty deferred Agent Message from a cancelled Turn", () => {
    const value = projector();
    const agentId = itemId("empty-agent");
    value.project({ type: "turn.started", turnId });
    value.project({
      type: "item.started",
      turnId,
      item: { type: "agentMessage", itemId: agentId, text: "" },
    });
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: { type: "agentMessage", itemId: agentId, text: "" },
          outcome: { status: "cancelled" },
        },
      }).messages,
    ).toEqual([]);
    expect(
      value.project({
        type: "turn.completed",
        turnId,
        outcome: { status: "cancelled", reason: "user" },
      }).completedTurn,
    ).toMatchObject({ status: "interrupted", items: [] });
  });

  it("retains streamed Command output when item.completed omits snapshot output", () => {
    const value = projector();
    const commandId = itemId("command-streamed-omitted-final");
    const command: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: commandId,
      command: "printf done",
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: command });
    value.project({
      type: "item.updated",
      turnId,
      itemId: commandId,
      update: { type: "output.append", text: "part 1\n" },
    });
    value.project({
      type: "item.updated",
      turnId,
      itemId: commandId,
      update: { type: "output.append", text: "part 2\n" },
    });
    const completed = value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: { ...command, exitCode: 0 }, outcome: { status: "succeeded" } },
    });
    expect(completed.messages).toMatchObject([
      {
        method: "item/completed",
        params: { item: { aggregatedOutput: "part 1\npart 2\n", exitCode: 0 } },
      },
    ]);
  });

  it("keeps final Command output when no output delta was projected", () => {
    const value = projector();
    const commandId = itemId("command-without-delta");
    const command: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: commandId,
      command: "printf done",
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: command });
    const completed = value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: { ...command, output: "done\n", exitCode: 0 },
        outcome: { status: "succeeded" },
      },
    });
    expect(completed.messages).toMatchObject([
      {
        method: "item/completed",
        params: { item: { aggregatedOutput: "done\n", exitCode: 0 } },
      },
    ]);
  });

  it("projects Generic Tool output only through the generic dynamic Tool shape", () => {
    const value = projector();
    const toolId = itemId("tool-1");
    const tool: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: toolId,
      toolName: "custom",
      arguments: { value: 1 },
    };
    value.project({ type: "turn.started", turnId });
    const started = value.project({ type: "item.started", turnId, item: tool });
    expect(started.messages).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            type: "dynamicToolCall",
            tool: "custom",
            status: "inProgress",
            arguments: { value: 1 },
          },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: toolId,
        update: {
          type: "output.replace",
          output: { content: [{ type: "text", text: "latest" }], truncated: true },
        },
      }).messages,
    ).toEqual([]);
    const toolCompleted = value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: {
          ...tool,
          output: { content: [{ type: "text", text: "latest" }], truncated: true },
        },
        outcome: { status: "succeeded" },
      },
    });
    expect(toolCompleted.messages).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            type: "dynamicToolCall",
            status: "completed",
            success: true,
            contentItems: [{ type: "inputText", text: "latest" }],
          },
        },
      },
    ]);
    const completed = value.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(completed.completedTurn).toMatchObject({ items: [] });
    expect(JSON.stringify(completed)).not.toContain("mcpToolCall");
  });

  it("projects MCP tool calls and successful web searches onto Codex's native Items, live and historical", () => {
    const value = projector();
    const mcpId = itemId("mcp-1");
    const failedMcpId = itemId("mcp-2");
    const searchId = itemId("search-1");
    const failedSearchId = itemId("search-2");
    const mcp: HostMcpToolCallItem = {
      type: "mcpToolCall",
      itemId: mcpId,
      server: "docs",
      tool: "lookup",
      arguments: { id: 7 },
    };
    const search: HostWebSearchItem = { type: "webSearch", itemId: searchId, query: "codex" };
    value.project({ type: "turn.started", turnId });
    expect(value.project({ type: "item.started", turnId, item: mcp }).messages).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            id: mcpId,
            type: "mcpToolCall",
            server: "docs",
            tool: "lookup",
            status: "inProgress",
            arguments: { id: 7 },
            result: null,
            error: null,
          },
        },
      },
    ]);
    const completedMcp = {
      ...mcp,
      output: { content: [{ type: "text" as const, text: "found" }] },
      durationMs: 5,
    };
    const mcpCompleted = {
      id: mcpId,
      type: "mcpToolCall",
      server: "docs",
      tool: "lookup",
      status: "completed",
      arguments: { id: 7 },
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: null,
      result: { content: [{ type: "text", text: "found" }], structuredContent: null, _meta: null },
      error: null,
      durationMs: 5,
    };
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: { item: completedMcp, outcome: { status: "succeeded" } },
      }).messages,
    ).toMatchObject([{ method: "item/completed", params: { item: mcpCompleted } }]);

    const failedMcp: HostMcpToolCallItem = { ...mcp, itemId: failedMcpId };
    const failure = {
      status: "failed" as const,
      error: { code: "nativeFailure" as const, message: "lookup failed", retryable: false },
    };
    value.project({ type: "item.started", turnId, item: failedMcp });
    const failedMcpCompleted = {
      status: "failed",
      result: null,
      error: { message: "server unavailable" },
    };
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            ...failedMcp,
            output: { content: [{ type: "text", text: "server unavailable" }] },
          },
          outcome: failure,
        },
      }).messages,
    ).toMatchObject([{ params: { item: failedMcpCompleted } }]);

    const searchItem = {
      id: searchId,
      type: "webSearch",
      query: "codex",
      action: { type: "search", query: "codex", queries: null },
      results: null,
    };
    // A web search has no status, so its wire type waits for the outcome.
    expect(value.project({ type: "item.started", turnId, item: search }).messages).toEqual([]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: { item: search, outcome: { status: "succeeded" } },
      }).messages,
    ).toEqual([
      expect.objectContaining({
        method: "item/started",
        params: expect.objectContaining({ item: searchItem }),
      }),
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({ item: searchItem }),
      }),
    ]);
    const failedSearch: HostWebSearchItem = {
      type: "webSearch",
      itemId: failedSearchId,
      query: "codex",
      output: { content: [{ type: "text", text: "rate limited" }] },
    };
    const failedSearchItem = {
      id: failedSearchId,
      type: "dynamicToolCall",
      tool: "web_search",
      arguments: { query: "codex" },
      status: "failed",
      contentItems: [{ type: "inputText", text: "rate limited" }],
      success: false,
    };
    value.project({ type: "item.started", turnId, item: failedSearch }, 2_000);
    expect(
      value.project(
        {
          type: "item.completed",
          turnId,
          snapshot: { item: failedSearch, outcome: failure },
        },
        2_125,
      ).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: { item: { ...failedSearchItem, status: "inProgress", success: null } },
      },
      { method: "item/completed", params: { item: { ...failedSearchItem, durationMs: 125 } } },
    ]);

    const snapshot: HostThreadSnapshot["turns"][number] = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "session-1",
        nativeTurnKey: "turn-1",
        formatVersion: 1,
      }),
      input: [],
      items: [
        { item: completedMcp, outcome: { status: "succeeded" } },
        {
          item: {
            ...failedMcp,
            output: { content: [{ type: "text", text: "server unavailable" }] },
          },
          outcome: failure,
        },
        { item: search, outcome: { status: "succeeded" } },
        { item: failedSearch, outcome: failure },
      ],
      outcome: { status: "succeeded" },
    };
    expect(projectHistoricalTurn({ turnId, cwd: "/workspace", snapshot }).items).toEqual([
      mcpCompleted,
      expect.objectContaining({ id: failedMcpId, ...failedMcpCompleted }),
      searchItem,
      expect.objectContaining({ ...failedSearchItem, durationMs: null }),
    ]);
  });

  it("keeps the failure reason on a web search that produced no output", () => {
    const value = projector();
    const failedId = itemId("search-failed-no-output");
    const cancelledId = itemId("search-cancelled-no-output");
    const failed: HostWebSearchItem = { type: "webSearch", itemId: failedId, query: "codex" };
    const cancelled: HostWebSearchItem = { type: "webSearch", itemId: cancelledId, query: "codex" };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: failed });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item: failed,
        outcome: {
          status: "failed",
          error: { code: "nativeFailure", message: "upstream timed out", retryable: false },
        },
      },
    });
    value.project({ type: "item.started", turnId, item: cancelled });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: cancelled, outcome: { status: "cancelled", reason: "Cancelled by user" } },
    });
    const { completedTurn } = value.project({
      type: "turn.completed",
      turnId,
      outcome: {
        status: "failed",
        error: { code: "nativeFailure", message: "turn failed", retryable: false },
      },
    });
    // The generic tool card has no outcome field, so the reason travels as its output.
    expect(value.snapshotTurn(completedTurn).items).toMatchObject([
      {
        id: failedId,
        type: "dynamicToolCall",
        tool: "web_search",
        status: "failed",
        contentItems: [{ type: "inputText", text: "upstream timed out" }],
      },
      {
        id: cancelledId,
        type: "dynamicToolCall",
        tool: "web_search",
        status: "failed",
        contentItems: [{ type: "inputText", text: "Cancelled by user" }],
      },
    ]);
  });

  it("keeps a live web search in start order and in its presented form for snapshots", () => {
    const value = projector();
    const searchId = itemId("search-order");
    const mcpId = itemId("mcp-order");
    const search: HostWebSearchItem = { type: "webSearch", itemId: searchId, query: "codex" };
    const mcp: HostMcpToolCallItem = {
      type: "mcpToolCall",
      itemId: mcpId,
      server: "docs",
      tool: "lookup",
      arguments: {},
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: search });
    value.project({ type: "item.started", turnId, item: mcp });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: mcp, outcome: { status: "succeeded" } },
    });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: search, outcome: { status: "cancelled", reason: "Cancelled by user" } },
    });
    const { completedTurn } = value.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "cancelled" },
    });
    expect(value.snapshotTurn(completedTurn).items).toMatchObject([
      { id: searchId, type: "dynamicToolCall", tool: "web_search", status: "failed" },
      { id: mcpId, type: "mcpToolCall", status: "completed" },
    ]);
  });

  it("lifts Read/Glob/Grep Generic Tools into Command Execution cards with paths", () => {
    const value = projector();
    const readId = itemId("read-1");
    const globId = itemId("glob-1");
    const grepId = itemId("grep-1");
    value.project({ type: "turn.started", turnId });
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId: readId,
          toolName: "read",
          arguments: { path: "src/app.ts" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          item: { id: readId, type: "commandExecution", command: "read src/app.ts" },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId: globId,
          toolName: "Glob",
          arguments: { pattern: "**/*.mjs" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: { item: { type: "commandExecution", command: "glob **/*.mjs" } },
      },
    ]);
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId: grepId,
          toolName: "grep",
          arguments: { pattern: "toolCommandLine", path: "packages" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/started",
        params: {
          item: { type: "commandExecution", command: "grep toolCommandLine packages" },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.updated",
        turnId,
        itemId: readId,
        update: {
          type: "output.replace",
          output: { content: [{ type: "text", text: "export const app = 1;\n" }] },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/commandExecution/outputDelta",
        params: { itemId: readId, delta: "export const app = 1;\n" },
      },
    ]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            type: "toolExecution",
            itemId: readId,
            toolName: "read",
            arguments: { path: "src/app.ts" },
            output: { content: [{ type: "text", text: "export const app = 1;\n" }] },
          },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            type: "commandExecution",
            command: "read src/app.ts",
            status: "completed",
            aggregatedOutput: "export const app = 1;\n",
          },
        },
      },
    ]);
  });

  it("shows a DSH pwsh command and output in the Command Execution card", () => {
    const value = projector();
    const commandId = itemId("dsh-pwsh");
    const command: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: commandId,
      toolName: "pwsh",
      arguments: {
        command: "Get-ChildItem src",
        description: "List source files",
        workdir: "scripts",
      },
    };
    value.project({ type: "turn.started", turnId });
    expect(value.project({ type: "item.started", turnId, item: command }).messages).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            type: "commandExecution",
            command: "Get-ChildItem src",
            cwd: "/workspace/scripts",
          },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: { ...command, output: { content: [{ type: "text", text: "file.ts" }] } },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            type: "commandExecution",
            command: "Get-ChildItem src",
            aggregatedOutput: "file.ts",
            cwd: "/workspace/scripts",
            exitCode: null,
          },
        },
      },
    ]);
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { ...command, itemId: itemId("dsh-pwsh-missing"), arguments: { description: "x" } },
      }).messages,
    ).toMatchObject([{ params: { item: { type: "dynamicToolCall", tool: "pwsh" } } }]);
  });

  it("resolves Windows tool workdir using session path rules on any host", () => {
    const value = new CodexTurnProjector({
      threadId: "thread-1",
      turnId,
      cwd: "C:\\repo",
      startedAtMs: 1_000,
    });
    value.project({ type: "turn.started", turnId });
    for (const [index, workdir, cwd] of [
      ["relative", "scripts", "C:\\repo\\scripts"],
      ["absolute", "D:\\tools", "D:\\tools"],
    ] as const) {
      expect(
        value.project({
          type: "item.started",
          turnId,
          item: {
            type: "toolExecution",
            itemId: itemId(`dsh-pwsh-${index}`),
            toolName: "pwsh",
            arguments: { command: "Get-ChildItem", workdir },
          },
        }).messages,
      ).toMatchObject([{ params: { item: { type: "commandExecution", cwd } } }]);
    }
  });

  it("clears the plan from an empty Todo list, live and in replayed history", () => {
    const todo = (
      id: string,
      todos: JsonValue[],
    ): HostThreadSnapshot["turns"][number]["items"][number] => ({
      item: { type: "toolExecution", itemId: itemId(id), toolName: "Todo", arguments: { todos } },
      outcome: { status: "succeeded" },
    });
    const value = projector();
    value.project({ type: "turn.started", turnId });
    const empty = todo("todo-empty", []);
    expect(value.project({ type: "item.started", turnId, item: empty.item }).messages).toEqual([]);
    expect(
      value.project({ type: "item.completed", turnId, snapshot: empty }).messages,
    ).toMatchObject([{ method: "turn/plan/updated", params: { plan: [] } }]);

    const plansByTurnId = new Map<string, TodoPlan>();
    const historicalTurn = (
      id: string,
      todos: JsonValue[],
      status: "succeeded" | "failed" = "succeeded",
    ) =>
      projectHistoricalTurn(
        {
          turnId: hostTurnIdSchema.parse(id),
          cwd: "/workspace",
          snapshot: {
            nativeTurnRef: nativeTurnRefSchema.parse({
              harnessId: "claude-code",
              nativeSessionId: "session-1",
              nativeTurnKey: id,
              formatVersion: 1,
            }),
            input: [],
            items: [
              {
                ...todo(`${id}-todo`, todos),
                outcome:
                  status === "failed"
                    ? {
                        status,
                        error: { code: "nativeFailure", message: "todo failed", retryable: false },
                      }
                    : { status },
              },
            ],
            outcome: { status: "succeeded" },
          },
        },
        plansByTurnId,
      );
    const planned = historicalTurn("turn-1", [{ content: "Ship", status: "pending" }]);
    const cleared = historicalTurn("turn-2", []);
    const failed = historicalTurn("turn-3", [], "failed");
    expect(JSON.stringify(planned)).not.toContain("Ship");
    expect(historicalPlanUpdate("thread-1", [planned, failed], plansByTurnId)).toMatchObject({
      params: { turnId: "turn-1", plan: [{ step: "Ship", status: "pending" }] },
    });
    expect(
      historicalPlanUpdate("thread-1", [planned, { ...cleared }, failed], plansByTurnId),
    ).toEqual({
      method: "turn/plan/updated",
      params: { threadId: "thread-1", turnId: "turn-2", explanation: null, plan: [] },
    });
  });

  it("restores a deferred tool in call order without delaying later tools or publishing a plan", () => {
    const value = projector();
    const pending: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: itemId("pending"),
      toolName: "TodoWrite",
      arguments: {},
    };
    const next = { ...pending, itemId: itemId("next"), toolName: "lookup" };
    value.project({ type: "turn.started", turnId });
    expect(value.project({ type: "item.started", turnId, item: pending }).messages).toEqual([]);
    value.project({ type: "item.started", turnId, item: next });
    expect(value.snapshotTurn().items).toMatchObject([{ id: next.itemId }]);
    const restored = value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: { ...pending, toolName: "steps" }, outcome: { status: "cancelled" } },
    });
    expect(restored.messages).toMatchObject([
      { method: "item/started", params: { item: { id: pending.itemId, tool: "steps" } } },
      { method: "item/completed", params: { item: { id: pending.itemId, status: "failed" } } },
    ]);
    expect(value.snapshotTurn().items).toMatchObject([{ id: pending.itemId }, { id: next.itemId }]);
  });

  it.each([true, false])(
    "keeps the last successful plan by call order (clear last: %s)",
    (clearLast) => {
      const value = projector();
      value.project({ type: "turn.started", turnId });
      const start = (id: string) => {
        const item: HostToolExecutionItem = {
          type: "toolExecution",
          itemId: itemId(id),
          toolName: "TodoWrite",
          arguments: {},
        };
        value.project({ type: "item.started", turnId, item });
        return item;
      };
      const finish = (item: HostToolExecutionItem, clear: boolean) =>
        value.project({
          type: "item.completed",
          turnId,
          snapshot: {
            item: { ...item, arguments: { todos: clear ? [] : ["Build"] } },
            outcome: { status: "succeeded" },
          },
        }).messages;
      const first = start("first");
      const second = start("second");
      expect(finish(second, clearLast)).toMatchObject([
        { method: "turn/plan/updated", params: { plan: clearLast ? [] : [{ step: "Build" }] } },
      ]);
      expect(finish(first, !clearLast)).toEqual([]);
      expect(value.snapshotTurn().items).toEqual([]);
    },
  );

  it("does not clear the plan for a failed generic todo_write", () => {
    const value = projector();
    value.project({ type: "turn.started", turnId });
    const item = {
      type: "toolExecution" as const,
      itemId: itemId("empty-write"),
      toolName: "todo_write",
      arguments: { todos: [] },
    };
    const started = value.project({ type: "item.started", turnId, item });
    const failed = value.project({
      type: "item.completed",
      turnId,
      snapshot: {
        item,
        outcome: {
          status: "failed",
          error: { code: "nativeFailure", message: "todo failed", retryable: false },
        },
      },
    });
    expect([...started.messages, ...failed.messages]).toEqual([]);
  });

  it("docks Todo tools on turn/plan/updated and hides the name-only card", () => {
    const value = projector();
    const todoId = itemId("todo-1");
    value.project({ type: "turn.started", turnId });
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId: todoId,
          toolName: "Todo",
          arguments: {
            todos: [
              { content: "Fix edit cards", status: "in_progress" },
              { content: "Show the plan", status: "pending" },
            ],
          },
        },
      }).messages,
    ).toEqual([
      {
        method: "turn/plan/updated",
        emittedAtMs: 1_000,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          explanation: null,
          plan: [
            { step: "Fix edit cards", status: "inProgress" },
            { step: "Show the plan", status: "pending" },
          ],
        },
      },
    ]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            type: "toolExecution",
            itemId: todoId,
            toolName: "Todo",
            arguments: {
              todos: [
                { content: "Fix edit cards", status: "completed" },
                { content: "Show the plan", status: "in_progress" },
              ],
            },
          },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "turn/plan/updated",
        params: {
          plan: [
            { step: "Fix edit cards", status: "completed" },
            { step: "Show the plan", status: "inProgress" },
          ],
        },
      },
    ]);
  });

  it("hides Todo name cards even before arguments arrive and parses Grok todo_write shapes", () => {
    const value = projector();
    const emptyId = itemId("todo-empty");
    value.project({ type: "turn.started", turnId });
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "toolExecution", itemId: emptyId, toolName: "Todo", arguments: {} },
      }).messages,
    ).toEqual([]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            type: "toolExecution",
            itemId: emptyId,
            toolName: "todo_write",
            arguments: {
              merge: false,
              todos: JSON.stringify([
                { id: "1", content: "Fix the dock", status: "in_progress" },
                { id: "2", content: "Keep statuses live", status: "pending" },
              ]),
            },
          },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "turn/plan/updated",
        params: {
          plan: [
            { step: "Fix the dock", status: "inProgress" },
            { step: "Keep statuses live", status: "pending" },
          ],
        },
      },
    ]);
  });

  it("renders Claude Task snapshots after the adapter normalizes them to Todo", () => {
    const value = projector();
    const taskId = itemId("claude-task-1");
    value.project({ type: "turn.started", turnId });
    expect(
      value.project({
        type: "item.started",
        turnId,
        item: { type: "toolExecution", itemId: taskId, toolName: "Todo", arguments: {} },
      }).messages,
    ).toEqual([]);
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            type: "toolExecution",
            itemId: taskId,
            toolName: "Todo",
            arguments: {
              todos: [{ id: "1", content: "Run tests", status: "in_progress" }],
            },
          },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "turn/plan/updated",
        params: { plan: [{ step: "Run tests", status: "inProgress" }] },
      },
    ]);
  });

  it("projects Edit/Write tools as File Change cards with a native kind object", () => {
    const value = projector();
    const editId = itemId("edit-1");
    value.project({ type: "turn.started", turnId });
    const started = value.project({
      type: "item.started",
      turnId,
      item: {
        type: "toolExecution",
        itemId: editId,
        toolName: "Edit",
        arguments: { path: "src/app.ts", old_string: "a", new_string: "b" },
      },
    });
    expect(started.messages.map(({ method }) => method)).toEqual([
      "item/started",
      "item/fileChange/patchUpdated",
      "turn/diff/updated",
    ]);
    expect(started.messages[0]).toMatchObject({
      params: {
        item: {
          id: "edit-1",
          type: "fileChange",
          changes: [
            {
              path: "src/app.ts",
              kind: { type: "update", move_path: null },
              diff: expect.stringContaining("-a"),
            },
          ],
          status: "inProgress",
        },
      },
    });
    expect(started.messages[1]).toMatchObject({
      params: {
        changes: [{ path: "src/app.ts", kind: { type: "update", move_path: null } }],
      },
    });
    expect(
      value.project({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            type: "toolExecution",
            itemId: editId,
            toolName: "Edit",
            arguments: { path: "src/app.ts", old_string: "a", new_string: "b" },
          },
          outcome: { status: "succeeded" },
        },
      }).messages,
    ).toMatchObject([
      {
        method: "item/fileChange/patchUpdated",
        params: { itemId: "edit-1", changes: [{ path: "src/app.ts" }] },
      },
      { method: "turn/diff/updated" },
    ]);
  });

  it("projects reliable File Changes and the current Turn Diff", () => {
    const value = projector();
    const fileId = itemId("file-1");
    const file: HostFileChangeItem = {
      type: "fileChange",
      itemId: fileId,
      changes: [
        {
          path: "sample.txt",
          kind: "update",
          unifiedDiff: "--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    const started = value.project({ type: "item.started", turnId, item: file });
    expect(started.messages.map(({ method }) => method)).toEqual([
      "item/started",
      "item/fileChange/patchUpdated",
      "turn/diff/updated",
    ]);
    expect(started.messages[2]).toMatchObject({
      params: { diff: expect.stringContaining("+new") },
    });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: file, outcome: { status: "succeeded" } },
    });
    const secondFile: HostFileChangeItem = {
      type: "fileChange",
      itemId: itemId("file-2"),
      changes: [
        {
          path: "other.txt",
          kind: "add",
          unifiedDiff: "--- /dev/null\n+++ b/other.txt\n@@ -0,0 +1 @@\n+other\n",
        },
      ],
    };
    const secondStarted = value.project({ type: "item.started", turnId, item: secondFile });
    expect(
      secondStarted.messages.find(({ method }) => method === "turn/diff/updated"),
    ).toMatchObject({
      params: {
        diff: expect.stringMatching(/sample\.txt[\s\S]*other\.txt/u),
      },
    });
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: secondFile, outcome: { status: "succeeded" } },
    });
    const completed = value.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(completed.completedTurn).toMatchObject({
      items: [
        {
          type: "fileChange",
          id: "file-1",
          status: "completed",
          changes: [{ path: "sample.txt" }, { path: "other.txt" }],
        },
      ],
    });
  });

  it("projects standalone Questions through a synthetic Generic Tool lifecycle", () => {
    const value = projector();
    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-1"),
      turnId,
      title: "Question",
      questions: [
        {
          id: "decision",
          type: "choice",
          prompt: "Continue?",
          options: [
            { value: "yes", label: "Yes" },
            { value: "no", label: "No" },
          ],
          multiple: false,
          allowOther: false,
          optional: false,
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    const opened = value.projectQuestion(question, itemId("synthetic-question"), 2_000);
    expect(opened.messages).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            id: "synthetic-question",
            type: "dynamicToolCall",
            namespace: "codexhost",
            tool: "question",
          },
        },
      },
    ]);
    expect(opened.questionRequest.request).toMatchObject({
      method: "item/tool/requestUserInput",
      params: { itemId: "synthetic-question", turnId: "turn-1" },
    });
    expect(() =>
      value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } }),
    ).toThrow("pending Interactions");

    const closed = value.project(
      {
        type: "interaction.closed",
        interactionId: question.interactionId,
        turnId,
        reason: "responded",
      },
      2_500,
    );
    expect(closed.messages).toMatchObject([
      {
        method: "item/completed",
        params: {
          item: {
            id: "synthetic-question",
            type: "dynamicToolCall",
            status: "completed",
            success: true,
          },
        },
      },
    ]);
    expect(
      value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } })
        .completedTurn,
    ).toMatchObject({ status: "completed", items: [] });
  });

  it("associates a Question with an active Generic Tool and protects its lifecycle", () => {
    const value = projector();
    const toolId = itemId("question-tool");
    const tool: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: toolId,
      toolName: "user_question_tool",
      arguments: {},
    };
    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-tool"),
      turnId,
      itemId: toolId,
      questions: [
        {
          id: "answer",
          type: "text",
          prompt: "Answer",
          multiline: false,
          secret: false,
          optional: false,
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: tool });
    expect(value.projectQuestion(question, itemId("unused")).messages).toEqual([]);
    expect(() =>
      value.project({
        type: "item.completed",
        turnId,
        snapshot: { item: tool, outcome: { status: "succeeded" } },
      }),
    ).toThrow("pending Interaction");
    expect(
      value.project({
        type: "interaction.closed",
        interactionId: question.interactionId,
        turnId,
        reason: "cancelled",
      }).messages,
    ).toEqual([]);
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: tool, outcome: { status: "cancelled" } },
    });
  });

  it("rejects a synthetic Question after its Turn completed", () => {
    const value = projector();
    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-completed"),
      turnId,
      title: "Question",
      questions: [
        {
          id: "decision",
          type: "choice",
          prompt: "Continue?",
          options: [{ value: "yes", label: "Yes" }],
          multiple: false,
          allowOther: false,
          optional: false,
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    const owner: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: itemId("synthetic-owner"),
      command: "await-user",
    };
    value.project({ type: "item.started", turnId, item: owner });
    value.project({ type: "item.detached", turnId, itemId: owner.itemId });
    value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } });
    expect(() => value.projectQuestion(question, itemId("completed-question"), 2_000)).toThrow(
      "follows the Turn terminal",
    );
  });

  it.each([
    { status: "succeeded" as const },
    {
      status: "failed" as const,
      error: { code: "nativeFailure" as const, message: "failed", retryable: false },
    },
    { status: "cancelled" as const, reason: "cancelled" },
  ])("rejects a post-terminal Question without a detached owner (%s)", (outcome) => {
    const value = projector();
    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse(`interaction-${outcome.status}`),
      turnId,
      questions: [
        {
          id: "decision",
          type: "choice",
          prompt: "Continue?",
          options: [{ value: "yes", label: "Yes" }],
          multiple: false,
          allowOther: false,
          optional: false,
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "turn.completed", turnId, outcome });
    expect(() => value.projectQuestion(question, itemId(`unowned-${outcome.status}`))).toThrow(
      /follows (a non-successful Turn terminal|the Turn terminal)/u,
    );
    const approval: HostApprovalInteraction = {
      type: "approval",
      interactionId: hostInteractionIdSchema.parse(`approval-${outcome.status}`),
      turnId,
      title: "Approve",
      subject: { type: "nativeAction" },
      actions: [
        { id: "allow", label: "Allow", effect: "allowOnce" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    };
    expect(() => value.projectApproval(approval, "test-server")).toThrow(
      /follows (a non-successful Turn terminal|the Turn terminal)/u,
    );
    expect(value.hasOpenDetachedItems).toBe(false);
  });

  it("allows terminal interaction only for a successful detached tool owner", () => {
    const value = projector();
    const toolId = itemId("detached-question-tool");
    const tool: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: toolId,
      toolName: "user_question_tool",
      arguments: {},
    };
    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-detached-tool"),
      turnId,
      itemId: toolId,
      questions: [
        {
          id: "answer",
          type: "text",
          prompt: "Answer",
          multiline: false,
          secret: false,
          optional: false,
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: tool });
    value.project({ type: "item.detached", turnId, itemId: toolId });
    value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } });
    expect(value.hasOpenDetachedTool()).toBe(true);
    expect(value.hasOpenDetachedTool(toolId)).toBe(true);
    expect(value.hasOpenDetachedTool(itemId("other-owner"))).toBe(false);

    expect(value.projectQuestion(question, itemId("unused"))).toMatchObject({
      itemId: toolId,
    });
    expect(value.hasOpenDetachedItems).toBe(true);
    value.project({
      type: "interaction.closed",
      interactionId: question.interactionId,
      turnId,
      reason: "cancelled",
    });
    expect(value.hasOpenDetachedItems).toBe(true);
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: tool, outcome: { status: "cancelled" } },
    });
    expect(value.hasOpenDetachedItems).toBe(false);
  });

  it("rejects terminal approval without an explicit detached owner", () => {
    const value = projector();
    const command: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: itemId("detached-approval-command"),
      command: "await-user",
    };
    const approval: HostApprovalInteraction = {
      type: "approval",
      interactionId: hostInteractionIdSchema.parse("interaction-detached-approval"),
      turnId,
      title: "Approve",
      subject: { type: "nativeAction" },
      actions: [
        { id: "allow", label: "Allow", effect: "allowOnce" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: command });
    value.project({ type: "item.detached", turnId, itemId: command.itemId });
    value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } });
    expect(() => value.projectApproval(approval, "test-server")).toThrow(
      "follows the Turn terminal",
    );
    expect(value.hasOpenDetachedItems).toBe(true);
  });

  it.each(["succeeded", "failed", "cancelled"] as const)(
    "rejects pending approvals without an explicit owner: %s",
    (status) => {
      const value = projector();
      const owner = {
        type: "toolExecution" as const,
        itemId: itemId("pending-approval-owner"),
        namespace: "test",
        toolName: "edit_file",
        arguments: {},
      };
      value.project({ type: "turn.started", turnId });
      value.project({ type: "item.started", turnId, item: owner });
      value.project({ type: "item.detached", turnId, itemId: owner.itemId });
      value.projectApproval(
        {
          type: "approval",
          interactionId: hostInteractionIdSchema.parse("pending-owned-approval"),
          turnId,
          title: "Approve edit",
          subject: { type: "nativeAction" },
          actions: [
            { id: "allow", label: "Allow", effect: "allowOnce" },
            { id: "deny", label: "Deny", effect: "deny" },
          ],
        },
        "test-server",
      );
      const complete = () =>
        value.project({
          type: "turn.completed",
          turnId,
          outcome:
            status === "succeeded"
              ? { status }
              : status === "failed"
                ? { status, error: { code: "nativeFailure", message: "failed", retryable: false } }
                : { status, reason: "cancelled" },
        });
      expect(complete).toThrow("pending Interactions");
    },
  );

  it("does not treat background text as a terminal interaction owner", () => {
    const value = projector();
    value.project({ type: "turn.started", turnId });
    value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } });
    value.project({
      type: "item.background.started",
      turnId,
      item: { type: "agentMessage", itemId: itemId("background-text"), text: "late output" },
    });
    expect(value.hasOpenDetachedItems).toBe(true);
    expect(value.hasOpenDetachedTool()).toBe(false);

    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-background-text"),
      turnId,
      questions: [
        {
          id: "answer",
          type: "text",
          prompt: "Answer",
          multiline: false,
          secret: false,
          optional: false,
        },
      ],
    };
    expect(() => value.projectQuestion(question, itemId("unowned-background-text"))).toThrow(
      "follows the Turn terminal",
    );
    const approval: HostApprovalInteraction = {
      type: "approval",
      interactionId: hostInteractionIdSchema.parse("approval-background-text"),
      turnId,
      title: "Approve",
      subject: { type: "nativeAction" },
      actions: [
        { id: "allow", label: "Allow", effect: "allowOnce" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    };
    expect(() => value.projectApproval(approval, "test-server")).toThrow(
      "follows the Turn terminal",
    );
  });

  it("does not reuse a settled owner or synthetic Question as a new owner", () => {
    const value = projector();
    const owner: HostCommandExecutionItem = {
      type: "commandExecution",
      itemId: itemId("settled-owner"),
      command: "await-user",
    };
    const firstQuestion: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-synthetic-pending"),
      turnId,
      questions: [
        {
          id: "answer",
          type: "text",
          prompt: "Answer",
          multiline: false,
          secret: false,
          optional: false,
        },
      ],
    };
    value.project({ type: "turn.started", turnId });
    value.project({ type: "item.started", turnId, item: owner });
    value.project({ type: "item.detached", turnId, itemId: owner.itemId });
    value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } });
    expect(() => value.projectQuestion(firstQuestion, itemId("synthetic-pending"))).toThrow(
      "follows the Turn terminal",
    );
    value.project({
      type: "item.completed",
      turnId,
      snapshot: { item: owner, outcome: { status: "succeeded" } },
    });
    expect(value.hasOpenDetachedTool()).toBe(false);

    const secondQuestion = {
      ...firstQuestion,
      interactionId: hostInteractionIdSchema.parse("interaction-after-settle"),
    };
    expect(() => value.projectQuestion(secondQuestion, itemId("synthetic-second"))).toThrow(
      "follows the Turn terminal",
    );
    expect(value.hasOpenDetachedItems).toBe(false);
  });

  it("fails a secret Question without mutating synthetic Item state", () => {
    const value = projector();
    value.project({ type: "turn.started", turnId });
    const question: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse("interaction-secret"),
      turnId,
      questions: [
        {
          id: "secret",
          type: "text",
          prompt: "Secret value",
          multiline: false,
          secret: true,
          optional: false,
        },
      ],
    };
    expect(() => value.projectQuestion(question, itemId("unused-secret"))).toThrow(
      "does not safely render secret Question input",
    );
    expect(
      value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } })
        .completedTurn,
    ).toMatchObject({ status: "completed", items: [] });
  });

  it("projects failed Turns through the complete Codex error notification shape", () => {
    const value = projector();
    const message = '503: {"message":"Service temporarily unavailable","type":"api_error"}';
    value.project({ type: "turn.started", turnId });

    const completed = value.project({
      type: "turn.completed",
      turnId,
      outcome: {
        status: "failed",
        error: { code: "nativeFailure", message, retryable: false },
      },
    });

    const error = {
      message,
      codexErrorInfo: "other",
      additionalDetails: null,
    };
    expect(completed.messages).toEqual([
      {
        method: "error",
        params: { error, willRetry: false, threadId: "thread-1", turnId },
      },
      {
        method: "turn/completed",
        emittedAtMs: expect.any(Number),
        params: {
          threadId: "thread-1",
          turn: expect.objectContaining({ status: "failed", error }),
        },
      },
    ]);
    expect(completed.completedTurn).toMatchObject({ status: "failed", error });
  });

  it("rejects invalid ordering and maps cancelled Turns to interrupted", () => {
    const value = projector();
    expect(() =>
      value.project({
        type: "item.started",
        turnId,
        item: { type: "agentMessage", itemId: itemId("early"), text: "" },
      }),
    ).toThrow("precedes turn.started");

    value.project({ type: "turn.started", turnId });
    const completed = value.project({
      type: "turn.completed",
      turnId,
      outcome: { status: "cancelled", reason: "user" },
    });
    expect(completed.completedTurn).toMatchObject({ status: "interrupted", error: null });
    expect(() =>
      value.project({ type: "turn.completed", turnId, outcome: { status: "succeeded" } }),
    ).toThrow("follows the Turn terminal");
  });
});

it.each([false, true])(
  "keeps native Codex cards and the heterogeneous sibling guard after inheritance (mixed=%s)",
  (mixed) => {
    const value = projector();
    const event = configureSubagentEvent(
      {
        type: "item.started",
        turnId,
        item: {
          type: "subagentDelegation",
          itemId: itemId("inherited-card"),
          operation: "spawn",
          prompt: "Inspect the repository",
          subagents: [
            {
              subagentId: "child-1",
              description: "Explorer",
              role: "explorer",
              background: true,
              status: "running",
            },
            {
              subagentId: "child-2",
              description: "Reviewer",
              role: "reviewer",
              background: true,
              status: "pending",
              ...(mixed ? { model: "native-override", reasoningEffort: "low" } : {}),
            },
          ],
        },
      },
      { model: "parent-model", reasoningEffort: "high" },
    );
    if (event.type !== "item.started") throw new Error("Expected delegation start");
    value.project({ type: "turn.started", turnId });
    expect(value.project(event).messages).toMatchObject([
      {
        method: "item/started",
        params: {
          item: {
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            prompt: "Inspect the repository",
            receiverThreadIds: ["child-1", "child-2"],
            model: mixed ? null : "parent-model",
            reasoningEffort: mixed ? null : "high",
            agentsStates: {
              "child-1": { status: "running" },
              "child-2": { status: "pendingInit" },
            },
          },
        },
      },
    ]);
  },
);

it("does not flush replaced agent text to the wire before completion", () => {
  const value = projector();
  const messageId = itemId("replaced-agent");
  const toolId = itemId("tool-after-replacement");
  value.project({ type: "turn.started", turnId });
  value.project({
    type: "item.started",
    turnId,
    item: { type: "agentMessage", itemId: messageId, text: "" },
  });
  expect(
    value.project({
      type: "item.updated",
      turnId,
      itemId: messageId,
      update: { type: "text.append", text: "Draft" },
    }).messages,
  ).toContainEqual(
    expect.objectContaining({
      method: "item/agentMessage/delta",
      params: expect.objectContaining({ delta: "Draft" }),
    }),
  );
  expect(
    value.project({
      type: "item.updated",
      turnId,
      itemId: messageId,
      update: { type: "text.replace", text: "`final`" },
    }).messages,
  ).toEqual([]);

  const tool = {
    type: "commandExecution" as const,
    itemId: toolId,
    command: "ls",
  };
  const startedTool = value.project({ type: "item.started", turnId, item: tool });
  expect(startedTool.messages.some((message) => message.method === "item/agentMessage/delta")).toBe(
    false,
  );
  const completedMessage = value.project({
    type: "item.completed",
    turnId,
    snapshot: {
      item: { type: "agentMessage", itemId: messageId, text: "`final`" },
      outcome: { status: "succeeded" },
    },
  });
  expect(completedMessage.messages).toContainEqual(
    expect.objectContaining({
      method: "item/completed",
      params: expect.objectContaining({
        item: expect.objectContaining({ id: messageId, text: "`final`" }),
      }),
    }),
  );
  value.project({
    type: "item.completed",
    turnId,
    snapshot: { item: tool, outcome: { status: "succeeded" } },
  });
  value.project({
    type: "turn.completed",
    turnId,
    outcome: { status: "succeeded" },
  });
});

it("preserves startedAt on in-progress snapshotTurn() while keeping explicit base compatible", () => {
  const turnId = hostTurnIdSchema.parse("turn-started-at");
  const startedAtMs = 1_750_000_123_456;
  const projector = new CodexTurnProjector({
    threadId: "thread-started-at",
    turnId,
    cwd: "/workspace",
    startedAtMs,
  });
  projector.project({ type: "turn.started", turnId });
  expect(projector.snapshotTurn().startedAt).toBe(Math.floor(startedAtMs / 1000));
  expect(projector.snapshotTurn({ ...projector.pendingTurn(null), custom: true })).toMatchObject({
    startedAt: null,
    custom: true,
  });
});
