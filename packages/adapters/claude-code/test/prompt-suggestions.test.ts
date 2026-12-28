import { expect, it, vi } from "vitest";
import type { Options, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";

import { ClaudeCodeAdapter } from "../src/index.js";
import { ClaudeSdkTransport } from "../src/sdk-transport.js";
import { FakeQuery } from "./fake-sdk-query.js";

type HostEvent = Extract<HarnessOutput, { kind: "event" }>["event"];

const SESSION_ID = "00000000-0000-4000-8000-000000000001";

/** A real Claude Adapter over the real SDK Transport; every native process is a scripted Query. */
async function liveSession() {
  const processes: Array<{ query: FakeQuery; options: Options | undefined; closed: boolean }> = [];
  let uuid = 0;
  const adapter = new ClaudeCodeAdapter(
    { closeTimeoutMs: 100, continuationQuiescenceMs: 50 },
    {
      randomUUID: () => (++uuid === 1 ? SESSION_ID : `claude-id-${uuid}`),
      bypassPermissionsAvailable: () => true,
      inspectInstallation: () => undefined,
      createInspector: () => {
        throw new Error("Inspection is not part of this test");
      },
      deleteSession: async () => undefined,
      forkSession: async () => ({ sessionId: "derived-session" }),
      getSessionInfo: async () => ({ cwd: "/synthetic" }),
      readSessionMessages: async () => [],
      readSubagentMessages: async () => [],
      createTransport: (input) =>
        new ClaudeSdkTransport({
          ...input,
          command: process.execPath,
          closeTimeoutMs: 100,
          queryFactory: ({ options }) => {
            const started = { query: new FakeQuery(), options, closed: false };
            const close = started.query.close.bind(started.query);
            started.query.close = () => {
              started.closed = true;
              close();
            };
            processes.push(started);
            return started.query as unknown as Query;
          },
        }),
    },
  );
  const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
  if (!opened.ok) throw new Error(opened.error.message);
  const session = opened.value;
  const events: HostEvent[] = [];
  const drained = (async () => {
    for await (const output of session.outputs)
      if (output.kind === "event") events.push(output.event);
  })();
  const push = (message: Record<string, unknown>) =>
    processes.at(-1)?.query.push({ session_id: SESSION_ID, ...message } as unknown as SDKMessage);
  return {
    session,
    processes,
    events,
    push,
    suggest: (suggestion: string) => push({ type: "prompt_suggestion", suggestion }),
    suggestions: () => events.filter((event) => event.type === "turn.suggestion"),
    async start(id: string, composerSuggestions?: boolean) {
      const started = await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse(id),
        input: [{ type: "text", text: id }],
        ...(composerSuggestions === undefined ? {} : { composerSuggestions }),
      });
      expect(started).toMatchObject({ ok: true });
    },
    async finish(id: string, succeeded = true) {
      push({
        type: "result",
        subtype: succeeded ? "success" : "error_during_execution",
        is_error: !succeeded,
        terminal_reason: succeeded ? "completed" : "api_error",
      });
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({ type: "turn.completed", turnId: id }),
        ),
      );
    },
    async close() {
      await session.close();
      await drained;
    },
  };
}

it("lets Claude Code generate suggestions only for a Turn whose page shows them", async () => {
  const shown = await liveSession();
  await shown.start("turn-1", true);
  expect(shown.processes.map(({ options }) => options?.promptSuggestions)).toEqual([true]);
  await shown.finish("turn-1");
  await shown.close();

  for (const choice of [false, undefined]) {
    const hidden = await liveSession();
    await hidden.start("turn-1", choice);
    expect(hidden.processes[0]?.options).not.toHaveProperty("promptSuggestions");
    await hidden.finish("turn-1");
    await hidden.close();
  }
});

it("resumes the Session in a new process when the choice changes between Turns", async () => {
  const live = await liveSession();
  await live.start("turn-1", false);
  await live.finish("turn-1");

  await live.start("turn-2", true);
  expect(live.processes).toMatchObject([
    { closed: true, options: { sessionId: SESSION_ID } },
    { closed: false, options: { resume: SESSION_ID, promptSuggestions: true } },
  ]);
  await live.finish("turn-2");

  // Queued and delegated Turns carry no choice and must not cost the Session its process.
  await live.start("turn-3");
  await live.finish("turn-3");
  expect(live.processes).toHaveLength(2);

  await live.start("turn-4", false);
  expect(live.processes).toHaveLength(3);
  expect(live.processes[1]?.closed).toBe(true);
  expect(live.processes[2]?.options).not.toHaveProperty("promptSuggestions");
  await live.finish("turn-4");
  await live.close();
});

it("applies the choice of a native command as well", async () => {
  const live = await liveSession();
  await live.start("turn-1", false);
  await live.finish("turn-1");
  await expect(
    live.session.commands?.execute({
      turnId: hostTurnIdSchema.parse("command-1"),
      commandId: "claude.init",
      composerSuggestions: true,
    }),
  ).resolves.toMatchObject({ ok: true });
  expect(live.processes.at(-1)?.options).toMatchObject({
    resume: SESSION_ID,
    promptSuggestions: true,
  });
  await live.finish("command-1");
  await live.close();
});

it("keeps a process that still has background work or whose last Turn failed", async () => {
  const live = await liveSession();
  await live.start("turn-1", false);
  await live.finish("turn-1");
  live.push({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "task-1", task_type: "shell", description: "npm test" }],
  });
  await vi.waitFor(() => expect(live.session.hasBackgroundWork?.()).toBe(true));
  await live.start("turn-2", true);
  expect(live.processes).toHaveLength(1);

  live.push({
    type: "system",
    subtype: "task_notification",
    task_id: "task-1",
    status: "completed",
  });
  await vi.waitFor(() => expect(live.session.hasBackgroundWork?.()).toBe(false));
  await live.finish("turn-2", false);
  // Claude Code may not have saved a Session whose only Turn failed, so it could not be resumed.
  await live.start("turn-3", true);
  expect(live.processes).toHaveLength(1);
  await live.finish("turn-3");

  await live.start("turn-4", true);
  expect(live.processes).toHaveLength(2);
  await live.finish("turn-4");
  await live.close();
});

it("never starts a second process while the old one may still write the Session", async () => {
  const live = await liveSession();
  await live.start("turn-1", false);
  await live.finish("turn-1");
  const running = live.processes[0];
  if (!running) throw new Error("Expected a native process");
  running.query.close = () => {
    throw new Error("Claude Code did not stop");
  };
  await expect(
    live.session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("turn-2"),
      input: [{ type: "text", text: "turn-2" }],
      composerSuggestions: true,
    }),
  ).resolves.toMatchObject({ ok: false });
  expect(live.processes).toHaveLength(1);
  await vi.waitFor(() =>
    expect(live.events).toContainEqual(expect.objectContaining({ type: "session.faulted" })),
  );
});

it("reports a suggestion for the Turn it follows and drops one that is out of date", async () => {
  const live = await liveSession();
  await live.start("turn-1", true);
  await live.finish("turn-1");
  live.suggest("run the tests");
  await vi.waitFor(() => expect(live.suggestions()).toHaveLength(1));

  await live.start("turn-2", true);
  live.suggest("late for turn-1");
  await live.finish("turn-2", false);
  live.suggest("after a failed Turn");

  await live.start("turn-3", true);
  await live.finish("turn-3");
  live.suggest("commit the change");
  await vi.waitFor(() =>
    expect(live.suggestions()).toEqual([
      { type: "turn.suggestion", turnId: "turn-1", text: "run the tests" },
      { type: "turn.suggestion", turnId: "turn-3", text: "commit the change" },
    ]),
  );
  expect(live.events.some((event) => event.type === "turn.autonomous.started")).toBe(false);
  await live.close();
});

it("waits for a Turn held by a background agent and drops a suggestion new output replaces", async () => {
  const live = await liveSession();
  const segment = (text: string) => {
    live.push({
      type: "assistant",
      uuid: `assistant-${text}`,
      parent_tool_use_id: null,
      message: { id: `message-${text}`, content: [{ type: "text", text }] },
    });
    live.push({
      type: "result",
      subtype: "success",
      is_error: false,
      terminal_reason: "completed",
    });
  };
  await live.start("turn-1", true);
  live.push({
    type: "assistant",
    uuid: "assistant-agent",
    parent_tool_use_id: null,
    message: {
      id: "message-agent",
      content: [
        {
          type: "tool_use",
          id: "agent-call",
          name: "Agent",
          input: { description: "Analyze", prompt: "Analyze", run_in_background: true },
        },
      ],
    },
  });
  live.push({
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "agent-call", content: "Launched", is_error: false },
      ],
    },
    tool_use_result: { status: "async_launched", agentId: "agent-1" },
  });
  segment("Waiting for the agent.");
  live.suggest("too early");
  live.push({
    type: "system",
    subtype: "task_notification",
    task_id: "agent-1",
    tool_use_id: "agent-call",
    status: "completed",
    summary: "Done",
  });
  segment("The agent is done.");
  live.suggest("apply the findings");
  await vi.waitFor(() =>
    expect(live.events).toContainEqual(expect.objectContaining({ type: "turn.completed" })),
  );
  await vi.waitFor(() =>
    expect(live.suggestions()).toEqual([
      { type: "turn.suggestion", turnId: "turn-1", text: "apply the findings" },
    ]),
  );
  await live.close();
});
