import path from "node:path";
import type { CreateElicitationRequest, RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { validateHostInteractionResponse, type HostEvent } from "@codexhost/harness-adapter";
import {
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";
import { applyPatch } from "diff";
import { describe, expect, it, vi } from "vitest";
import {
  AntigravityToolTracker,
  buildAcpElicitationResponse,
  buildAcpPermissionResponse,
  buildLiveCommandCatalog,
  projectAcpApprovalInteraction,
  projectAcpQuestionInteraction,
  projectAcpSessionUpdate,
  projectReplayedEventsToTurns,
} from "../src/acp-projection.js";
import type { AntigravityAcpEvent } from "../src/acp-types.js";

const turnId = hostTurnIdSchema.parse("turn-live");
const interactionId = hostInteractionIdSchema.parse("interaction-live");
const cwd = path.resolve("/repo");
const base = { turnId, interactionId, sessionId: "native", cwd };
function form(properties: Record<string, unknown>, required?: string[]): CreateElicitationRequest {
  return {
    sessionId: "native",
    toolCallId: "ask-1",
    mode: "form",
    message: "The agent has a question.",
    requestedSchema: { type: "object", properties, ...(required ? { required } : {}) },
  } as CreateElicitationRequest;
}
const choices = [
  { const: "1", title: "(Recommended) Red" },
  { const: "2", title: "Blue" },
];
function tracker(outputLimit?: number) {
  const events: HostEvent[] = [];
  const spawned = vi.fn();
  const tools = new AntigravityToolTracker({
    turnId,
    cwd,
    emit: (event) => events.push(event),
    onSubagentSpawned: spawned,
    parentConfiguration: { model: "parent", reasoningEffort: "high" },
    ...(outputLimit === undefined ? {} : { outputLimit }),
  });
  return { tools, events, spawned };
}

describe("ACP native notifications", () => {
  it.each([
    ["user_message_chunk", "user.text"],
    ["agent_message_chunk", "agent.text"],
    ["agent_thought_chunk", "agent.thought"],
  ])("projects %s", (sessionUpdate, type) => {
    expect(
      projectAcpSessionUpdate({ sessionUpdate, content: { type: "text", text: "hello" } }),
    ).toEqual({ type, text: "hello" });
  });
  it("does not turn an image into empty text", () =>
    expect(
      projectAcpSessionUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", data: "abc" },
      }),
    ).toBeNull());
  it.each(["tool_call", "tool_call_update"])(
    "preserves all native tool fields for %s",
    (sessionUpdate) => {
      const fields = {
        toolCallId: "call-1",
        name: "write_to_file",
        title: "Write",
        kind: "edit",
        status: "completed",
        args: { path: "/repo/a" },
        rawInput: { path: "/repo/a" },
        rawOutput: "done",
        locations: [{ path: "/repo/a" }],
        content: [{ type: "diff", path: "/repo/a", newText: "a" }],
      };
      expect(projectAcpSessionUpdate({ sessionUpdate, ...fields })).toEqual({
        type: sessionUpdate === "tool_call" ? "tool.call" : "tool.update",
        ...fields,
      });
    },
  );
  it("maps usage, modes, configuration, commands and session info", () => {
    expect(projectAcpSessionUpdate({ sessionUpdate: "usage_update", used: 14, size: 200 })).toEqual(
      { type: "usage.context", used: 14, size: 200 },
    );
    expect(
      projectAcpSessionUpdate({ sessionUpdate: "config_option_update", configOptions: [] }),
    ).toEqual({ type: "config.update", configOptions: [] });
    expect(
      projectAcpSessionUpdate({ sessionUpdate: "current_mode_update", currentModeId: "plan" }),
    ).toEqual({ type: "mode.update", currentModeId: "plan" });
    expect(
      projectAcpSessionUpdate({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "quota", description: "Limits" }],
      }),
    ).toEqual({ type: "commands.update", commands: [{ name: "quota", description: "Limits" }] });
    expect(
      projectAcpSessionUpdate({ sessionUpdate: "session_info_update", title: "Session title" }),
    ).toEqual({ type: "session.info", title: "Session title" });
    expect(projectAcpSessionUpdate({ sessionUpdate: "future_update" })).toBeNull();
  });
});

describe("native approvals", () => {
  it("only advertises the supplied native options, preserving their scope", () => {
    const request = {
      sessionId: "native",
      toolCall: { toolCallId: "t", name: "run_command", kind: "execute", args: { command: "pwd" } },
      options: [
        { optionId: "once", name: "Once", kind: "allow_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "session", name: "Session", kind: "allow_session" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "never", name: "Never", kind: "reject_always" },
        { optionId: "future", name: "Future", kind: "unknown" },
      ],
    } as unknown as RequestPermissionRequest;
    const projected = projectAcpApprovalInteraction({ ...base, request });
    expect(projected.interaction.actions.map(({ effect }) => effect)).toEqual([
      "allowOnce",
      "allowAlways",
      "allowForSession",
      "deny",
      "deny",
    ]);
    expect(projected.interaction.title).toContain("Command execution");
    expect(projected.interaction.description).toBe("pwd");
    expect(
      validateHostInteractionResponse(projected.interaction, {
        type: "approval",
        actionId: "always",
      }),
    ).toBeNull();
    expect(
      buildAcpPermissionResponse({
        actionId: "always",
        actionToOptionId: projected.actionToOptionId,
      }),
    ).toEqual({ outcome: { outcome: "selected", optionId: "always" } });
    expect(
      buildAcpPermissionResponse({
        actionId: "invented",
        actionToOptionId: projected.actionToOptionId,
      }),
    ).toEqual({ outcome: { outcome: "cancelled" } });
  });
  it.each([
    ["edit", "write_to_file", "File modification"],
    ["read", "view_file", "Tool execution"],
    ["execute", "custom_shell", "Command execution"],
  ])("categorizes %s", (kind, name, category) => {
    const { interaction } = projectAcpApprovalInteraction({
      ...base,
      request: {
        sessionId: "native",
        toolCall: { toolCallId: "t", kind, name, title: "Native title" },
        options: [],
      } as RequestPermissionRequest,
    });
    expect(interaction.title).toBe(`${category}: Native title`);
    expect(interaction.actions).toEqual([]);
  });
});

describe("elicitation form mapping", () => {
  it("maps real single choice + Other without rendering a separate Other question", () => {
    const projected = projectAcpQuestionInteraction({
      ...base,
      request: form(
        {
          q1: { type: "string", title: "Pick a color", oneOf: choices },
          q1_other: { type: "string", title: "Other" },
        },
        ["q1"],
      ),
      rawQuestions: [
        {
          question: "Pick a color",
          options: [{ label: "Red", description: "Warm" }, { label: "Blue" }],
        },
      ],
    });
    expect(projected.interaction.questions).toEqual([
      {
        id: "q1",
        type: "choice",
        prompt: "Pick a color",
        options: [
          { value: "1", label: "(Recommended) Red", description: "Warm" },
          { value: "2", label: "Blue" },
        ],
        multiple: false,
        allowOther: true,
        optional: false,
      },
    ]);
    expect(
      buildAcpElicitationResponse({
        fieldMap: projected.fieldMap,
        response: { type: "question", answers: { q1: ["2"] } },
      }),
    ).toEqual({ action: "accept", content: { q1: "2", q1_other: "" } });
    expect(
      buildAcpElicitationResponse({
        fieldMap: projected.fieldMap,
        response: { type: "question", answers: { q1: ["Green"] } },
      }),
    ).toEqual({ action: "accept", content: { q1_other: "Green" } });
    expect(
      validateHostInteractionResponse(projected.interaction, { type: "question", answers: {} }),
    ).toMatchObject({ code: "invalidRequest" });
    expect(
      validateHostInteractionResponse(projected.interaction, {
        type: "question",
        answers: { q1: ["Green"] },
      }),
    ).toBeNull();
  });
  it.each(["oneOf", "anyOf", "enum"])("supports multiple choices using items.%s", (variant) => {
    const projected = projectAcpQuestionInteraction({
      ...base,
      request: form(
        {
          q1: {
            type: "array",
            title: "Colors",
            items: { type: "string", [variant]: variant === "enum" ? ["1", "2"] : choices },
          },
          q1_other: { type: "string" },
        },
        ["q1"],
      ),
    });
    expect(projected.interaction.questions[0]).toMatchObject({
      type: "choice",
      multiple: true,
      allowOther: true,
      optional: false,
    });
    const response = { type: "question" as const, answers: { q1: ["1", "2", "Green"] } };
    expect(validateHostInteractionResponse(projected.interaction, response)).toBeNull();
    expect(buildAcpElicitationResponse({ fieldMap: projected.fieldMap, response })).toEqual({
      action: "accept",
      content: { q1: ["1", "2"], q1_other: "Green" },
    });
  });
  it("never invents a preset choice for an Other-only answer, even with explicit required", () => {
    const projected = projectAcpQuestionInteraction({
      ...base,
      request: form({ q1: { type: "string", oneOf: choices }, q1_other: { type: "string" } }, [
        "q1",
      ]),
    });
    expect(
      buildAcpElicitationResponse({
        fieldMap: projected.fieldMap,
        response: { type: "question", answers: { q1: ["Green"] } },
      }),
    ).toEqual({ action: "accept", content: { q1_other: "Green" } });
  });
  it.each(["choice", "text", "multiple"])(
    "accepts an empty answer for %s when native schema omits required",
    (kind) => {
      const prop =
        kind === "choice"
          ? { type: "string", oneOf: choices }
          : kind === "multiple"
            ? { type: "array", items: { type: "string", anyOf: choices } }
            : { type: "string" };
      const { interaction } = projectAcpQuestionInteraction({
        ...base,
        request: form({ q1: prop }),
      });
      expect(interaction.questions[0]?.optional).toBe(true);
      expect(
        validateHostInteractionResponse(interaction, { type: "question", answers: {} }),
      ).toBeNull();
    },
  );
  it("honors an explicit required list, including an empty list", () => {
    const properties = { q1: { type: "string", oneOf: choices }, q2: { type: "string" } };
    const partial = projectAcpQuestionInteraction({ ...base, request: form(properties, ["q2"]) });
    expect(partial.interaction.questions.map(({ optional }) => optional)).toEqual([true, false]);
    const optional = projectAcpQuestionInteraction({ ...base, request: form(properties, []) });
    expect(optional.interaction.questions.map(({ optional }) => optional)).toEqual([true, true]);
    expect(
      validateHostInteractionResponse(optional.interaction, { type: "question", answers: {} }),
    ).toBeNull();
    expect(
      buildAcpElicitationResponse({
        fieldMap: optional.fieldMap,
        response: { type: "question", answers: {} },
      }),
    ).toEqual({ action: "accept", content: { q2: "" } });
  });
  it("supports plain text and cancellation", () => {
    const projected = projectAcpQuestionInteraction({
      ...base,
      request: form({ q1: { type: "string", title: "Your name" } }, ["q1"]),
    });
    expect(projected.interaction.questions[0]).toEqual({
      id: "q1",
      type: "text",
      prompt: "Your name",
      multiline: false,
      secret: false,
      optional: false,
    });
    expect(
      buildAcpElicitationResponse({
        fieldMap: projected.fieldMap,
        response: { type: "question", answers: { q1: ["Ada"] } },
      }),
    ).toEqual({ action: "accept", content: { q1: "Ada" } });
    expect(
      buildAcpElicitationResponse({
        fieldMap: projected.fieldMap,
        response: { type: "question", answers: {}, cancelled: true },
      }),
    ).toEqual({ action: "cancel" });
  });
  it("does not treat an unpaired _other field as a hidden question", () => {
    const projected = projectAcpQuestionInteraction({
      ...base,
      request: form({ q1_other: { type: "string", title: "Notes" } }),
    });
    expect(projected.interaction.questions).toHaveLength(1);
  });
});

describe("tool lifecycle and file changes", () => {
  it("publishes update_steps once after success, including late input and explicit clears", () => {
    const { tools, events } = tracker();
    const steps = [
      { title: "Read", status: "done" },
      { title: "Build", status: "in_progress" },
      { title: "Test", status: "pending" },
      { title: "Upload", status: "skipped" },
      { title: "Publish", status: "failed" },
    ];
    const call = { type: "tool.call", toolCallId: "steps", name: "update_steps" } as const;
    const result = { type: "tool.update", toolCallId: "steps", status: "completed" } as const;
    tools.handleToolEvent({ ...call, status: "in_progress" });
    expect(events).toMatchObject([
      { type: "item.started", item: { toolName: "TodoWrite", arguments: {} } },
    ]);
    tools.handleToolEvent({ ...result, rawInput: { steps } });
    tools.handleToolEvent(result);
    const todos = [
      { content: "Read", status: "completed" },
      { content: "Build", status: "in_progress" },
      { content: "Test", status: "pending" },
      { content: "[skipped] Upload", status: "pending" },
      { content: "[failed] Publish", status: "pending" },
    ];
    expect(events).toMatchObject([
      { type: "item.started", item: { toolName: "TodoWrite" } },
      {
        type: "item.completed",
        snapshot: { item: { toolName: "TodoWrite", arguments: { todos } } },
      },
    ]);
    expect(events[0]).toHaveProperty("item.arguments", {});
    expect(tools.rawToolInput("steps")).toEqual({ steps });
    tools.handleToolEvent({
      ...call,
      toolCallId: "clear",
      args: '{"steps":[]}',
      status: "completed",
    });
    expect(events.at(-1)).toHaveProperty("snapshot.item.arguments", { todos: [] });
  });

  it("starts the pending plan before later tools and restores unsuccessful or malformed calls", () => {
    const { tools, events } = tracker();
    const args = { steps: [{ title: "Test", status: "done" }] };
    const call = { type: "tool.call", name: "update_steps", args } as const;
    tools.handleToolEvent({ ...call, toolCallId: "err", status: "in_progress" });
    tools.handleToolEvent({ type: "tool.call", toolCallId: "read", name: "view_file" });
    tools.handleToolEvent({ type: "tool.update", toolCallId: "err", status: "failed" });
    expect(events).toMatchObject([
      { type: "item.started", item: { toolName: "TodoWrite", arguments: {} } },
      { type: "item.started", item: { toolName: "view_file" } },
      {
        type: "item.completed",
        snapshot: { item: { toolName: "update_steps" }, outcome: { status: "failed" } },
      },
    ]);
    tools.handleToolEvent({ type: "tool.update", toolCallId: "read", status: "completed" });
    const bad = { steps: [...args.steps, {}] };
    tools.handleToolEvent({ ...call, toolCallId: "bad", args: bad, status: "completed" });
    tools.handleToolEvent({ ...call, toolCallId: "partial", status: "in_progress" });
    tools.finishPending({ status: "cancelled" });
    expect(tools.completedSnapshots()).toMatchObject([
      { item: { toolName: "update_steps", arguments: args }, outcome: { status: "failed" } },
      { item: { toolName: "view_file" }, outcome: { status: "succeeded" } },
      { item: { toolName: "update_steps", arguments: bad } },
      { item: { toolName: "update_steps", arguments: args }, outcome: { status: "cancelled" } },
    ]);
  });

  it("uses updated rawInput instead of stale initial args", () => {
    const { tools } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "t",
      name: "run_command",
      args: { command: "old" },
    });
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "t",
      rawInput: { command: "new" },
      status: "completed",
    });
    expect(tools.rawToolInput("t")).toEqual({ command: "new" });
    expect(tools.completedSnapshots()[0]?.item).toMatchObject({
      type: "commandExecution",
      command: "new",
    });
  });
  it("projects execute-kind calls even with an arbitrary native name", () => {
    const { tools } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "1",
      name: "custom",
      kind: "execute",
      rawInput: { cmd: "false" },
      status: "failed",
      rawOutput: "failure",
    });
    expect(tools.completedSnapshots()[0]).toMatchObject({
      item: { type: "commandExecution", command: "false", exitCode: 1 },
      outcome: { status: "failed" },
    });
  });
  it("unwraps ACP { output, exit_code? } wrappers while preserving other structured rawOutput", () => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "cmd-wrapped",
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "echo hi" },
      status: "in_progress",
    });
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "cmd-wrapped",
      status: "completed",
      rawOutput: {
        output: "Command exited with code 2.\n\nCommand output:\nhi\n",
        exit_code: 2,
      },
    });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "cmd-single-key",
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "echo ok" },
      status: "completed",
      rawOutput: { output: "ok\n" },
    });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "structured",
      name: "custom_tool",
      status: "completed",
      rawOutput: { output: "summary", meta: "extra" },
    });
    expect(events).toContainEqual({
      type: "item.updated",
      turnId,
      itemId: expect.any(String),
      update: {
        type: "output.append",
        text: "Command exited with code 2.\n\nCommand output:\nhi\n",
      },
    });
    expect(tools.completedSnapshots()[0]?.item).toMatchObject({
      type: "commandExecution",
      command: "echo hi",
      output: "Command exited with code 2.\n\nCommand output:\nhi\n",
      exitCode: 2,
    });
    expect(tools.completedSnapshots()[1]?.item).toMatchObject({
      type: "commandExecution",
      command: "echo ok",
      output: "ok\n",
      exitCode: 0,
    });
    expect(tools.completedSnapshots()[2]?.item).toMatchObject({
      type: "toolExecution",
      toolName: "custom_tool",
      output: { content: [{ type: "text", text: '{"output":"summary","meta":"extra"}' }] },
    });
  });
  it("projects ask_question as an active toolExecution item and exposes itemId + raw input for elicitation", () => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "q",
      name: "ask_question",
      args: { questions: [{ question: "Q?" }] },
    });
    const activeItemId = tools.activeToolItemId("q");
    expect(activeItemId).toMatch(/^tool-/u);
    expect(tools.rawToolInput("q")).toEqual({ questions: [{ question: "Q?" }] });
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "q",
      status: "completed",
      rawOutput: "Alpha",
    });
    expect(tools.activeToolItemId("q")).toBeUndefined();
    expect(events.map((event) => event.type)).toEqual([
      "item.started",
      "item.updated",
      "item.completed",
    ]);
    expect(tools.completedSnapshots()[0]).toMatchObject({
      item: {
        type: "toolExecution",
        itemId: activeItemId,
        toolName: "ask_question",
        output: { content: [{ type: "text", text: "Alpha" }] },
      },
      outcome: { status: "succeeded" },
    });
  });
  it.each([
    [undefined, "new\n", "add"],
    ["old\n", "new\n", "update"],
    ["old\n", undefined, "delete"],
  ] as const)("creates %s -> %s file patches", (oldText, newText, kind) => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "write",
      name: "write_to_file",
      content: [
        {
          type: "diff",
          path: "/repo/src/a.ts",
          ...(oldText === undefined ? {} : { oldText }),
          ...(newText === undefined ? {} : { newText }),
        },
      ],
      status: "completed",
    });
    const file = tools.completedSnapshots().find(({ item }) => item.type === "fileChange");
    if (file?.item.type !== "fileChange") throw new Error("missing file change");
    expect(file.item).toMatchObject({ type: "fileChange", changes: [{ path: "src/a.ts", kind }] });
    expect(applyPatch(oldText ?? "", file.item.changes[0]?.unifiedDiff ?? "")).toBe(newText ?? "");
    expect(events.filter(({ type }) => type === "item.completed")).toHaveLength(2);
  });
  it("rearms child observation for a new send to the same child within a Turn", () => {
    const { tools, spawned } = tracker();
    const id = "11111111-1111-4111-8111-111111111111";
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "spawn",
      name: "invoke_subagent",
      args: { subagent_id: id },
    });
    tools.handleToolEvent({ type: "tool.update", toolCallId: "spawn", status: "completed" });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "send",
      name: "send_message",
      args: { subagent_id: id, message: "retry" },
    });
    tools.handleToolEvent({ type: "tool.update", toolCallId: "send", status: "completed" });
    expect(spawned).toHaveBeenCalledTimes(2);
  });
  it("keeps an unfinished diff with its detached tool until the native result", () => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "edit",
      name: "edit_file",
      status: "in_progress",
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "before", newText: "after" }],
    });
    const started = events.flatMap((event) => (event.type === "item.started" ? [event.item] : []));
    expect(started.map((item) => item.type)).toEqual(["toolExecution", "fileChange"]);
    expect(tools.detachPending(new Set(["edit"]))).toEqual(new Set(["edit"]));
    expect(
      events.filter((event) => event.type === "item.detached").map((event) => event.itemId),
    ).toEqual(started.map((item) => item.itemId));
    tools.finishPending({ status: "succeeded" });
    expect(tools.completedSnapshots()).toEqual([]);
    tools.handleToolEvent({ type: "tool.update", toolCallId: "edit", status: "completed" });
    expect(
      tools.completedSnapshots().map(({ item, outcome }) => [item.type, outcome.status]),
    ).toEqual([
      ["toolExecution", "succeeded"],
      ["fileChange", "succeeded"],
    ]);
  });
  it("detaches a diff that first arrives after its tool", () => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "edit",
      name: "edit_file",
      status: "in_progress",
    });
    expect(tools.detachPending(new Set(["edit"]))).toEqual(new Set(["edit"]));
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "edit",
      status: "in_progress",
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "before", newText: "after" }],
    });
    expect(events.map((event) => event.type)).toEqual([
      "item.started",
      "item.detached",
      "item.started",
    ]);
    expect(tools.completedSnapshots()).toEqual([]);
  });
  it("projects schedule as toolExecution and settles schedule and daemon run_command without detaching", () => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "sched-1",
      name: "schedule",
      kind: "execute",
      args: { DurationSeconds: 60, Prompt: "check status" },
      status: "in_progress",
    });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "daemon-1",
      name: "run_command",
      kind: "execute",
      args: { CommandLine: "npm run dev", IsDaemon: true },
      status: "in_progress",
    });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "daemon-2",
      name: "run_command",
      kind: "execute",
      rawInput: { command: "vite", isDaemon: true },
      status: "in_progress",
    });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "oneshot-1",
      name: "run_command",
      kind: "execute",
      args: { CommandLine: "sleep 30", IsDaemon: false },
      status: "in_progress",
    });

    const started = events.flatMap((event) => (event.type === "item.started" ? [event.item] : []));
    expect(started[0]).toMatchObject({ type: "toolExecution", toolName: "schedule" });
    expect(started[1]).toMatchObject({ type: "commandExecution", command: "npm run dev" });
    expect(started[2]).toMatchObject({ type: "commandExecution", command: "vite" });
    expect(started[3]).toMatchObject({ type: "commandExecution", command: "sleep 30" });

    expect(tools.detachPending(new Set(["sched-1", "daemon-1", "daemon-2", "oneshot-1"]))).toEqual(
      new Set(["oneshot-1"]),
    );
    expect(events.filter((event) => event.type === "item.detached")).toHaveLength(1);

    tools.finishPending({ status: "succeeded" });
    const completed = tools.completedSnapshots();
    expect(completed).toHaveLength(3);
    expect(completed.map(({ item, outcome }) => [item.type, outcome.status])).toEqual([
      ["toolExecution", "succeeded"],
      ["commandExecution", "succeeded"],
      ["commandExecution", "succeeded"],
    ]);
  });

  it("emits generic tool output and closes pending items on cancellation", () => {
    const { tools, events } = tracker();
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "r",
      name: "view_file",
      rawInput: { path: "a" },
      content: [{ type: "content", content: { type: "text", text: "result" } }],
    });
    tools.finishPending({ status: "cancelled" });
    tools.finishPending({ status: "cancelled" });
    expect(tools.completedSnapshots()).toMatchObject([
      {
        item: {
          type: "toolExecution",
          toolName: "view_file",
          output: { content: [{ type: "text", text: "result" }] },
        },
        outcome: { status: "cancelled" },
      },
    ]);
    expect(events.filter(({ type }) => type === "item.completed")).toHaveLength(1);
  });
  it.each(["invoke_subagent", "send_message"])(
    "tracks %s native identity and inherited configuration",
    (name) => {
      const { tools, spawned } = tracker();
      const id = "12345678-1234-1234-1234-123456789abc";
      tools.handleToolEvent({
        type: "tool.call",
        toolCallId: "child",
        name,
        args: { prompt: "Do work", model: "child-model" },
      });
      tools.handleToolEvent({
        type: "tool.update",
        toolCallId: "child",
        rawOutput: { parent_id: "aaaaaaaa-1234-1234-1234-123456789abc", subagent_id: id },
        status: "in_progress",
      });
      tools.handleToolEvent({
        type: "tool.update",
        toolCallId: "child",
        rawOutput: `Child ${id} finished`,
        status: "completed",
      });
      expect(spawned).toHaveBeenCalledTimes(1);
      expect(spawned.mock.calls[0]?.[0]).toBe(id);
      expect(tools.completedSnapshots()[0]).toMatchObject({
        item: {
          type: "subagentDelegation",
          operation: name === "invoke_subagent" ? "spawn" : "send",
          subagents: [
            {
              nativeSubagentId: id,
              model: "child-model",
              reasoningEffort: "high",
              status: "completed",
            },
          ],
        },
      });
    },
  );
  it("extracts PascalCase Antigravity Role, TypeName, and Prompt instead of falling back to invoke_subagent", () => {
    const { tools } = tracker();
    const id = "22345678-1234-1234-1234-123456789abc";
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "agy-sub",
      name: "invoke_subagent",
      title: "invoke_subagent",
      args: {
        Role: "AI News Researcher",
        TypeName: "self",
        Prompt: "Research recent AI developments\nand summarize findings.",
        Model: "inherit",
      },
    });
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "agy-sub",
      rawOutput: { conversation_id: id },
      status: "completed",
    });
    expect(tools.completedSnapshots()[0]).toMatchObject({
      item: {
        type: "subagentDelegation",
        operation: "spawn",
        prompt: "Research recent AI developments\nand summarize findings.",
        subagents: [
          {
            nativeSubagentId: id,
            description: "AI News Researcher",
            role: "self",
            status: "completed",
          },
        ],
      },
    });
  });
  it("cuts a long prompt headline on a whole character", () => {
    const { tools } = tracker();
    const prompt = `${"a".repeat(78)}\u{1F600}${"b".repeat(10)}`;
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "agy-sub-emoji",
      name: "invoke_subagent",
      title: "invoke_subagent",
      args: { Prompt: prompt },
    });
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "agy-sub-emoji",
      rawOutput: { conversation_id: "32345678-1234-1234-1234-123456789abc" },
      status: "completed",
    });
    const item = tools.completedSnapshots()[0]?.item as { subagents: { description: string }[] };
    // 79 characters and the ellipsis: the emoji is the 79th, so it is kept whole.
    expect(item.subagents[0]?.description).toBe(`${"a".repeat(78)}\u{1F600}…`);
  });
  it("recovers missing ACP invoke_subagent output via native fallback and keeps live background spawns running", () => {
    const id = "42345678-1234-1234-1234-123456789abc";
    const nativeOutput = `Created the following subagent:\n{\n  "conversationId": "${id}"\n}\nThe subagent will send you a message when it has completed its task.`;
    const events: HostEvent[] = [];
    const spawned = vi.fn();
    const tools = new AntigravityToolTracker({
      turnId,
      cwd,
      emit: (event) => events.push(event),
      onSubagentSpawned: spawned,
      parentConfiguration: { model: "parent", reasoningEffort: "xhigh" },
      readNativeToolOutput: (toolCallId) =>
        toolCallId === "call_missing_out" ? nativeOutput : undefined,
    });
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "call_missing_out",
      name: "invoke_subagent",
      args: {
        Model: "flash",
        Role: "C1 Diff Auditor",
        TypeName: "research",
        Prompt: "Audit uncommitted changes.",
      },
    });
    expect(
      tools.needsNativeSubagentLookup({
        type: "tool.update",
        toolCallId: "call_missing_out",
        status: "completed",
      }),
    ).toBe(true);
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "call_missing_out",
      status: "completed",
    });
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(spawned.mock.calls[0]?.[0]).toBe(id);
    expect(tools.completedSnapshots()[0]).toMatchObject({
      item: {
        type: "subagentDelegation",
        operation: "spawn",
        subagents: [
          {
            subagentId: id,
            nativeSubagentId: id,
            description: "C1 Diff Auditor",
            role: "research",
            model: "flash",
            reasoningEffort: "xhigh",
            background: true,
            status: "running",
          },
        ],
      },
    });

    const replayed = projectReplayedEventsToTurns({
      nativeSessionId: "parent",
      cwd,
      events: [
        { type: "user.text", text: "Go", nativeTurnIndex: 0 },
        {
          type: "tool.call",
          toolCallId: "call_missing_out",
          name: "invoke_subagent",
          args: { Model: "flash", Role: "C1 Diff Auditor", TypeName: "research" },
        },
        {
          type: "tool.update",
          toolCallId: "call_missing_out",
          status: "completed",
          rawOutput: nativeOutput,
        },
      ],
    });
    expect(replayed[0]?.items[0]?.item).toMatchObject({
      type: "subagentDelegation",
      subagents: [{ nativeSubagentId: id, background: true, status: "completed" }],
    });
  });
  it("projects single and batch swarm(action=add) workers with split model/effort and keeps non-add actions as tools", () => {
    const singleId = "52345678-1234-1234-1234-123456789abc";
    const batchId1 = "62345678-1234-1234-1234-123456789abc";
    const batchId2 = "72345678-1234-1234-1234-123456789abc";
    const singleOutput = JSON.stringify({
      status: "added",
      name: "opus-reviewer",
      model: "claude-opus-5-5-high",
      model_display_name: "Claude Opus 5.5 (High)",
      conversation_id: singleId,
      open_board: "Run /swarm board (default shortcut alt+s) to open the live board.",
      note: "The brief is on the board as #1.",
    });
    const batchOutput = JSON.stringify({
      status: "added",
      names: ["pt-1", "pt-2"],
      model: "gemini-pro-orchestrator-neon",
      conversation_ids: [batchId1, batchId2],
    });
    const events: HostEvent[] = [];
    const spawned = vi.fn();
    const tools = new AntigravityToolTracker({
      turnId,
      cwd,
      emit: (event) => events.push(event),
      onSubagentSpawned: spawned,
      parentConfiguration: { model: "gemini-4-neon", reasoningEffort: "xhigh" },
      readNativeToolOutput: (toolCallId) =>
        toolCallId === "swarm-single"
          ? singleOutput
          : toolCallId === "swarm-batch"
            ? batchOutput
            : undefined,
    });

    // Non-add swarm actions stay ordinary tools and do not trigger subagent SQLite lookup.
    for (const action of ["models", "status", "model", "kill", "title"]) {
      const id = `swarm-${action}`;
      tools.handleToolEvent({
        type: "tool.call",
        toolCallId: id,
        name: "swarm",
        title: "Run swarm",
        args: { action, name: "opus-reviewer" },
      });
      expect(
        tools.needsNativeSubagentLookup({
          type: "tool.update",
          toolCallId: id,
          status: "completed",
        }),
      ).toBe(false);
      tools.handleToolEvent({
        type: "tool.update",
        toolCallId: id,
        status: "completed",
      });
    }
    expect(tools.completedSnapshots().every(({ item }) => item.type === "toolExecution")).toBe(
      true,
    );

    // Single swarm worker: splits model+effort, uses roster name, recovers omitted ACP rawOutput.
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "swarm-single",
      name: "swarm",
      title: "Run swarm",
      args: {
        action: "add",
        name: "opus-reviewer",
        model: "claude-opus-5-5-high",
        brief: "Audit the release plan.",
      },
    });
    expect(
      tools.needsNativeSubagentLookup({
        type: "tool.update",
        toolCallId: "swarm-single",
        status: "completed",
      }),
    ).toBe(true);
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "swarm-single",
      status: "completed",
    });

    // Batch swarm workers (tasks/n): emits every worker and does not leak parent effort onto effort-less models.
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "swarm-batch",
      name: "swarm",
      title: "Run swarm",
      args: {
        action: "add",
        name: "pt",
        tasks: ["alpha", "beta"],
        model: "gemini-pro-orchestrator-neon",
        brief: "Check assigned slice.",
      },
    });
    tools.handleToolEvent({
      type: "tool.update",
      toolCallId: "swarm-batch",
      status: "completed",
    });

    // Failed add preserves error output as resultSummary without spawning children.
    tools.handleToolEvent({
      type: "tool.call",
      toolCallId: "swarm-failed",
      name: "swarm",
      title: "Run swarm",
      args: { action: "add", name: "bad-worker", brief: "Do work" },
      status: "failed",
      rawOutput: "model unavailable",
    });

    expect(spawned.mock.calls.map(([id]) => id)).toEqual([singleId, batchId1, batchId2]);
    const delegations = tools
      .completedSnapshots()
      .filter(({ item }) => item.type === "subagentDelegation");
    expect(delegations).toHaveLength(3);
    expect(delegations[0]?.item).toEqual({
      type: "subagentDelegation",
      itemId: delegations[0]?.item.itemId,
      operation: "spawn",
      prompt: "Audit the release plan.",
      subagents: [
        {
          subagentId: singleId,
          nativeSubagentId: singleId,
          description: "opus-reviewer",
          role: "worker",
          model: "claude-opus-5-5",
          reasoningEffort: "high",
          background: true,
          status: "running",
        },
      ],
    });
    expect(delegations[1]?.item).toEqual({
      type: "subagentDelegation",
      itemId: delegations[1]?.item.itemId,
      operation: "spawn",
      prompt: "Check assigned slice.",
      subagents: [
        {
          subagentId: batchId1,
          nativeSubagentId: batchId1,
          description: "pt-1",
          role: "worker",
          model: "gemini-pro-orchestrator-neon",
          background: true,
          status: "running",
        },
        {
          subagentId: batchId2,
          nativeSubagentId: batchId2,
          description: "pt-2",
          role: "worker",
          model: "gemini-pro-orchestrator-neon",
          background: true,
          status: "running",
        },
      ],
    });
    expect(delegations[2]).toMatchObject({
      item: {
        type: "subagentDelegation",
        subagents: [
          {
            subagentId: "swarm-failed",
            description: "bad-worker",
            status: "failed",
            resultSummary: "model unavailable",
          },
        ],
      },
      outcome: { status: "failed" },
    });

    // Cold history replay settles swarm workers as completed with deterministic IDs.
    const replayed = projectReplayedEventsToTurns({
      nativeSessionId: "parent",
      cwd,
      events: [
        { type: "user.text", text: "/swarm go", nativeTurnIndex: 0 },
        {
          type: "tool.call",
          toolCallId: "swarm-batch",
          name: "swarm",
          args: { action: "add", name: "pt", tasks: ["alpha", "beta"], brief: "Check slice." },
        },
        {
          type: "tool.update",
          toolCallId: "swarm-batch",
          status: "completed",
          rawOutput: batchOutput,
        },
      ],
    });
    expect(replayed[0]?.items[0]?.item).toMatchObject({
      type: "subagentDelegation",
      operation: "spawn",
      prompt: "Check slice.",
      subagents: [
        { nativeSubagentId: batchId1, description: "pt-1", status: "completed" },
        { nativeSubagentId: batchId2, description: "pt-2", status: "completed" },
      ],
    });
  });
});

describe("history replay", () => {
  const events: AntigravityAcpEvent[] = [
    { type: "session.info", title: "History" },
    { type: "user.text", text: "Hel", nativeTurnIndex: 0 },
    { type: "user.text", text: "lo", nativeTurnIndex: 0 },
    { type: "agent.thought", text: "Think" },
    { type: "agent.thought", text: "ing" },
    {
      type: "tool.call",
      toolCallId: "arbitrary/工具:id",
      name: "view_file",
      rawInput: { path: "a" },
    },
    {
      type: "tool.update",
      toolCallId: "arbitrary/工具:id",
      status: "completed",
      rawOutput: "file",
    },
    { type: "agent.text", text: "One" },
    { type: "agent.text", text: " answer" },
    { type: "usage.context", used: 100, size: 1000 },
    { type: "user.text", text: "Next", nativeTurnIndex: 1 },
    { type: "agent.text", text: "Two" },
  ];
  it("groups consecutive user chunks into logical turns and keeps all IDs deterministic", () => {
    const params = { nativeSessionId: "native", cwd: "/repo", events };
    const first = projectReplayedEventsToTurns(params);
    expect(projectReplayedEventsToTurns(params)).toEqual(first);
    expect(first).toHaveLength(2);
    expect(first[0]?.input).toEqual([{ type: "text", text: "Hello" }]);
    expect(first[0]?.items.map(({ item }) => item.type)).toEqual([
      "reasoning",
      "toolExecution",
      "agentMessage",
    ]);
    expect(first[0]?.items[0]?.item).toMatchObject({ text: "Thinking" });
    expect(first[0]?.items[2]?.item).toMatchObject({ text: "One answer" });
    expect(
      first.map(({ nativeTurnRef, checkpoint }) => [
        nativeTurnRef.nativeTurnKey,
        checkpoint?.checkpointId,
      ]),
    ).toEqual([
      ["turn-0", "turn-0"],
      ["turn-1", "turn-1"],
    ]);
    const ids = first.flatMap(({ items }) =>
      items.map(({ item }) => hostItemIdSchema.parse(item.itemId)),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("keeps orphan replay keys separate and uses the last native boundary of merged inputs", () => {
    const result = projectReplayedEventsToTurns({
      nativeSessionId: "native",
      cwd: "/repo",
      events: [
        { type: "agent.text", text: "orphan reply" },
        { type: "user.text", text: "first ", nativeTurnIndex: 0 },
        { type: "user.text", text: "question", nativeTurnIndex: 2 },
        { type: "agent.text", text: "first reply" },
        { type: "history.autonomous", stepIndex: 8 },
        { type: "agent.text", text: "wake reply" },
        { type: "user.text", text: "follow up", nativeTurnIndex: 3 },
        { type: "agent.text", text: "second reply" },
      ],
    });
    expect(result[1]?.input).toEqual([{ type: "text", text: "first question" }]);
    expect(
      result.map(({ nativeTurnRef, checkpoint }) => [
        nativeTurnRef.nativeTurnKey,
        checkpoint?.checkpointId,
      ]),
    ).toEqual([
      ["replay-0", undefined],
      ["turn-2", "turn-2"],
      ["wake-8", "wake-8"],
      ["turn-3", "turn-3"],
    ]);
  });
  it("does not invent turns from metadata and marks unterminated tools interrupted", () => {
    expect(
      projectReplayedEventsToTurns({
        nativeSessionId: "s",
        cwd: "/repo",
        events: [{ type: "session.info", title: "Title" }],
      }),
    ).toEqual([]);
    const result = projectReplayedEventsToTurns({
      nativeSessionId: "s",
      cwd: "/repo",
      events: [
        { type: "user.text", text: "a" },
        { type: "tool.call", toolCallId: "t", name: "read" },
        { type: "user.text", text: "b" },
      ],
    });
    expect(result[0]?.items[0]?.outcome.status).toBe("cancelled");
    expect(result[0]?.outcome.status).toBe("unknown");
  });
  it("merges consecutive replayed agent text into one completed Item", () => {
    const [turn] = projectReplayedEventsToTurns({
      nativeSessionId: "native",
      cwd,
      events: [
        { type: "user.text", text: "question", nativeTurnIndex: 0 },
        { type: "agent.text", text: "answer " },
        { type: "agent.text", text: "before restart" },
        { type: "agent.text", text: "after restart" },
      ],
    });
    expect(turn?.input).toEqual([{ type: "text", text: "question" }]);
    expect(turn?.items).toEqual([
      {
        item: {
          type: "agentMessage",
          itemId: "turn-0-item-0",
          text: "answer before restartafter restart",
        },
        outcome: { status: "succeeded" },
      },
    ]);
  });
  it("filters echoed context across replay chunks within each reply only", () => {
    const header = "CHARACTER_LIMIT_HINT\nuser\n<USER_REQUEST>\n";
    const [turn] = projectReplayedEventsToTurns({
      nativeSessionId: "native",
      cwd,
      events: [
        { type: "agent.text", text: "```text" },
        { type: "agent.text", text: "\n" + header + "example\n</USER_REQUEST>\n```" },
        { type: "history.reply-boundary" },
        { type: "agent.text", text: "Answer.\n" + header },
        { type: "agent.text", text: "private\n</USER_REQUEST>" },
        { type: "history.reply-boundary" },
        { type: "agent.text", text: header + "hidden\n</USER_REQUEST>" },
        { type: "history.reply-boundary" },
        { type: "agent.text", text: "Next.\nCHAR" },
        { type: "agent.text", text: header.slice(4) + "task\n</USER_REQUEST>" },
      ],
    });
    expect(
      turn?.items.map(({ item }) => item.type === "agentMessage" && [item.text, item.phase]),
    ).toEqual([
      ["```text\n" + header + "example\n</USER_REQUEST>\n```", "final_answer"],
      ["Answer.", "final_answer"],
      ["", undefined],
      ["Next.", undefined],
    ]);
  });
  it("does not split active text or reasoning on in-place tool.update in the same Turn", () => {
    const [turn] = projectReplayedEventsToTurns({
      nativeSessionId: "native",
      cwd,
      events: [
        { type: "user.text", text: "summarize", nativeTurnIndex: 0 },
        {
          type: "tool.call",
          toolCallId: "bg-1",
          name: "run_command",
          kind: "execute",
          args: { command: "sleep 1" },
          status: "pending",
        },
        { type: "agent.thought", text: "Think " },
        { type: "tool.update", toolCallId: "bg-1", status: "in_progress", rawOutput: "tick\n" },
        { type: "agent.thought", text: "more" },
        { type: "agent.text", text: "| Col A | Col B |\n| --- | --- |\n" },
        { type: "tool.update", toolCallId: "bg-1", status: "completed", rawOutput: "tick\ndone\n" },
        { type: "agent.text", text: "| 1 | 2 |\n" },
      ],
    });
    expect(turn?.items.map(({ item }) => item.type)).toEqual([
      "commandExecution",
      "reasoning",
      "agentMessage",
    ]);
    expect(turn?.items[0]).toMatchObject({
      item: { type: "commandExecution", exitCode: 0, output: "tick\ndone\n" },
      outcome: { status: "succeeded" },
    });
    expect(turn?.items[1]?.item).toMatchObject({ type: "reasoning", text: "Think more" });
    expect(turn?.items[2]?.item).toMatchObject({
      type: "agentMessage",
      text: "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n",
    });
  });
  it.each([
    {
      name: "write_file",
      args: { Path: "/repo/a.ts", Content: "created\n" },
      kind: "add",
      fragments: ["+created"],
    },
    {
      name: "write_file",
      args: { Path: "/repo/a.ts", Content: "overwritten\n", Overwrite: true },
      kind: "update",
      fragments: ["+overwritten"],
    },
    {
      name: "write_file",
      args: { Path: "/repo/a.ts", Content: "appended\n", Append: true },
      kind: "update",
      fragments: ["+appended"],
    },
    {
      name: "edit_file",
      args: { Path: "/repo/a.ts", Target: "old\n", Replacement: "" },
      kind: "update",
      fragments: ["-old"],
    },
    {
      name: "edit_file",
      args: {
        Path: "/repo/a.ts",
        Edits: [
          { Target: "first\n", Replacement: "changed\n" },
          { Target: "second\n", Replacement: "updated\n" },
        ],
      },
      kind: "update",
      fragments: ["-first", "+changed", "-second", "+updated"],
    },
  ])("replays completed native $name arguments as file change fragments", (test) => {
    const [turn] = projectReplayedEventsToTurns({
      nativeSessionId: "native",
      cwd: "/repo",
      events: [
        { type: "user.text", text: "edit", nativeTurnIndex: 0 },
        { type: "tool.call", toolCallId: "edit-ok", name: test.name, args: test.args },
        { type: "tool.update", toolCallId: "edit-ok", status: "completed" },
        { type: "tool.call", toolCallId: "edit-failed", name: test.name, args: test.args },
        { type: "tool.update", toolCallId: "edit-failed", status: "failed" },
        { type: "tool.call", toolCallId: "edit-pending", name: test.name, args: test.args },
      ],
    });
    const tools = turn.items.filter(({ item }) => item.type === "toolExecution");
    const diffs = turn.items.filter(({ item }) => item.type === "fileChange");
    expect(tools[0]?.item).toMatchObject({ arguments: test.args });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      item: {
        sourceItemIds: [tools[0]?.item.itemId],
        changes: [{ path: "a.ts", kind: test.kind, diffScope: "fragment" }],
      },
      outcome: { status: "succeeded" },
    });
    const item = diffs[0]?.item;
    if (item?.type !== "fileChange") throw new Error("missing replayed edit");
    for (const fragment of test.fragments) {
      expect(item.changes[0]?.unifiedDiff).toContain(fragment);
    }
    if (test.kind === "update") {
      expect(item.changes[0]?.unifiedDiff).not.toContain("/dev/null");
    }
  });

  it("still splits active text when a new tool or first derived fileChange starts", () => {
    const [turn] = projectReplayedEventsToTurns({
      nativeSessionId: "native",
      cwd,
      events: [
        { type: "user.text", text: "edit", nativeTurnIndex: 0 },
        {
          type: "tool.call",
          toolCallId: "edit-1",
          name: "edit_file",
          status: "in_progress",
          args: { Path: "a.ts", Target: "old\n", Replacement: "input fragment\n" },
        },
        { type: "agent.text", text: "Part 1" },
        {
          type: "tool.update",
          toolCallId: "edit-1",
          status: "in_progress",
          content: [{ type: "diff", path: "a.ts", oldText: "old\n", newText: "new\n" }],
        },
        { type: "agent.text", text: "Part 2" },
        {
          type: "tool.update",
          toolCallId: "edit-1",
          status: "completed",
          content: [{ type: "diff", path: "a.ts", oldText: "old\n", newText: "newer\n" }],
        },
        { type: "agent.text", text: " continued" },
        {
          type: "tool.update",
          toolCallId: "unknown-tool",
          name: "view_file",
          status: "completed",
          rawOutput: "ok",
        },
        { type: "agent.text", text: "Part 3" },
        { type: "tool.call", toolCallId: "new-call", name: "view_file", status: "completed" },
        { type: "agent.text", text: "Part 4" },
      ],
    });
    expect(turn?.items.map(({ item }) => item.type)).toEqual([
      "toolExecution",
      "agentMessage",
      "fileChange",
      "agentMessage",
      "toolExecution",
      "agentMessage",
      "toolExecution",
      "agentMessage",
    ]);
    expect(
      turn?.items
        .filter(({ item }) => item.type === "agentMessage")
        .map(({ item }) => (item as { text: string }).text),
    ).toEqual(["Part 1", "Part 2 continued", "Part 3", "Part 4"]);
  });
});

it("merges live commands with built-ins and ignores duplicates/invalid names", () => {
  const catalog = buildLiveCommandCatalog([
    { name: "quota", description: "Limits" },
    { name: "/plan", description: "Duplicate" },
    { name: "two words", description: "Invalid" },
  ]);
  expect(catalog.commands.filter(({ invocation }) => invocation === "/plan")).toHaveLength(1);
  expect(catalog.commands.find(({ id }) => id === "antigravity.quota")).toMatchObject({
    invocation: "/quota",
    description: "Limits",
  });
  expect(catalog.commands.some(({ invocation }) => invocation === "/two words")).toBe(false);
});

describe("idle background output replay consistency", () => {
  const nativeSessionId = "native";
  const idleTail: AntigravityAcpEvent[] = [
    { type: "user.text", text: "first question", nativeTurnIndex: 0 },
    { type: "agent.text", text: "first answer" },
    // Idle background output arrives after end_turn, before the next prompt.
    { type: "agent.text", text: "awake: " },
    { type: "agent.text", text: "done" },
    { type: "user.text", text: "second question", nativeTurnIndex: 1 },
    { type: "agent.text", text: "second answer" },
  ];

  it("attributes idle tail output to the preceding Turn exactly like the live adapter", () => {
    const turns = projectReplayedEventsToTurns({
      nativeSessionId,
      cwd: "/repo",
      events: idleTail,
    });
    expect(turns).toHaveLength(2);
    // Live attribution: the idle episode belongs to the most recently completed
    // Turn (turn index 0). Replay merges the answer and the idle tail into one
    // consecutive agentMessage run; without a native messageId, Item-level
    // granularity stays a protocol limit (design §10.1), while Turn attribution
    // and full text content stay identical on both sides.
    const first = turns[0];
    const texts = first?.items
      .filter(({ item }) => item.type === "agentMessage")
      .map(({ item }) => (item as { text: string }).text);
    expect(texts).toEqual(["first answerawake: done"]);
    expect(turns[1]?.items.map(({ item }) => item.type)).toEqual(["agentMessage"]);
    // Idle output does not change the native boundaries.
    expect(turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual(["turn-0", "turn-1"]);
  });

  it("keeps replay idempotent across repeated loads", () => {
    const params = { nativeSessionId, cwd: "/repo", events: idleTail };
    const first = projectReplayedEventsToTurns(params);
    expect(projectReplayedEventsToTurns(params)).toEqual(first);
    expect(projectReplayedEventsToTurns(params)).toEqual(first);
  });

  it("keeps idle-only tails on the last Turn without inventing a new Turn", () => {
    const turns = projectReplayedEventsToTurns({
      nativeSessionId,
      cwd: "/repo",
      events: [
        { type: "user.text", text: "only question" },
        { type: "agent.text", text: "answer" },
        { type: "agent.thought", text: "late thought" },
      ],
    });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.items.map(({ item }) => item.type)).toEqual(["agentMessage", "reasoning"]);
  });

  it("preserves historical turn timestamps from replay event metadata without regressing on out-of-order events", () => {
    const turns = projectReplayedEventsToTurns({
      nativeSessionId,
      cwd: "/repo",
      events: [
        { type: "user.text", text: "question", nativeTurnIndex: 0 },
        { type: "agent.text", text: "answer" },
        { type: "agent.thought", text: "late thought" },
      ],
      eventTimestamps: [1_700_000_000_000, 1_700_000_006_000, 1_700_000_005_000],
    });
    expect(turns[0]).toMatchObject({
      startedAtMs: 1_700_000_000_000,
      completedAtMs: 1_700_000_006_000,
    });
  });
});
