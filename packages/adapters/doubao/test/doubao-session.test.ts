import type { SessionNotification } from "@agentclientprotocol/sdk";
import { AcpProcess } from "@codexhost/adapter-acp";
import {
  createInMemoryAcpStreamPair,
  FakeAcpAgent,
  type FakeAcpAgentScript,
} from "@codexhost/adapter-acp/testing";
import type { HarnessSession, HostItem } from "@codexhost/harness-adapter";
import { hostInteractionIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { DoubaoAdapter } from "../src/index.js";
import { doubaoCliErrorCode } from "../src/errors.js";
import { record } from "./helpers.js";

const sessionId = "fake-session";
const turn = (id: string) => hostTurnIdSchema.parse(id);
const start = (session: HarnessSession, id: string, text = "hello") =>
  session.execute({ type: "turn.start", turnId: turn(id), input: [{ type: "text", text }] });
const chunk = (
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
  text: string,
  messageId?: string,
): SessionNotification => ({
  sessionId,
  update: { sessionUpdate, content: { type: "text", text }, ...(messageId ? { messageId } : {}) },
});
const update = (value: SessionNotification["update"]): SessionNotification => ({
  sessionId,
  update: value,
});

const adapters: DoubaoAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

async function open(script: FakeAcpAgentScript) {
  const agents: FakeAcpAgent[] = [];
  const processes: AcpProcess[] = [];
  const adapter = new DoubaoAdapter({
    environment: {},
    spawn: (options) => {
      const pair = createInMemoryAcpStreamPair();
      agents.push(new FakeAcpAgent(pair.agent, script));
      const acp = AcpProcess.fromStreams(pair.client, options);
      processes.push(acp);
      return acp;
    },
  });
  adapters.push(adapter);
  const result = await adapter.open({ kind: "create", cwd: process.cwd() });
  if (!result.ok) throw new Error(result.error.message);
  return {
    adapter,
    session: result.value,
    agent: agents[0]!,
    acp: processes[0]!,
    outputs: record(result.value),
  };
}

function completedItems(outputs: ReturnType<typeof record>): HostItem[] {
  return outputs
    .events()
    .flatMap((event) => (event.type === "item.completed" ? [event.snapshot.item] : []));
}

it("streams text and reasoning, keeps same-frame tails and records the Turn by native message ID", async () => {
  const { session, outputs } = await open({
    prompt: async (_request, agent) => {
      await agent.update(chunk("agent_thought_chunk", "plan", "msg-1"));
      return {
        updates: [
          chunk("agent_message_chunk", "Hel", "msg-2"),
          chunk("agent_message_chunk", "lo", "msg-2/1"),
        ],
        response: { stopReason: "end_turn" },
      };
    },
  });
  await start(session, "t1");
  const completed = await outputs.completed("t1");
  expect(completed).toMatchObject({
    outcome: { status: "succeeded" },
    nativeTurnRef: { harnessId: "doubao", nativeSessionId: sessionId, nativeTurnKey: "m:msg-1" },
  });
  expect(completedItems(outputs)).toEqual([
    expect.objectContaining({ type: "reasoning", text: "plan" }),
    expect.objectContaining({ type: "agentMessage", text: "Hello" }),
  ]);
  const appended = outputs
    .events()
    .flatMap((event) =>
      event.type === "item.updated" && event.update.type === "text.append"
        ? [event.update.text]
        : [],
    );
  expect(appended).toEqual(["plan", "Hel", "lo"]);
  const snapshot = await session.readSnapshot();
  expect(snapshot).toMatchObject({
    ok: true,
    value: { turns: [{ nativeTurnRef: completed.nativeTurnRef, input: [{ text: "hello" }] }] },
  });
});

it("projects commands, tools, structured diffs and Doubao's textual diffs", async () => {
  const { session, outputs } = await open({
    prompt: () => ({
      updates: [
        update({
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "Bash",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "ls" },
        }),
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "a.ts\n" } }],
        }),
        update({
          sessionUpdate: "tool_call",
          toolCallId: "e1",
          title: "Edit",
          kind: "edit",
          status: "in_progress",
          locations: [{ path: "/w/a.ts" }],
          rawInput: { file_path: "/w/a.ts" },
        }),
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "e1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "@@ -1 +1 @@\n-a\n+b\n" } }],
        }),
        update({
          sessionUpdate: "tool_call",
          toolCallId: "e2",
          title: "Write",
          kind: "edit",
          status: "completed",
          content: [{ type: "diff", path: "/w/b.ts", oldText: null, newText: "x\n" }],
        }),
      ],
      response: { stopReason: "end_turn" },
    }),
  });
  await start(session, "t1");
  expect((await outputs.completed("t1")).nativeTurnRef?.nativeTurnKey).toBe("t:c1");
  const items = completedItems(outputs);
  const edit = items.find((item) => item.type === "toolExecution" && item.toolName === "Edit")!;
  expect(items).toEqual([
    expect.objectContaining({ type: "commandExecution", command: "ls", output: "a.ts\n" }),
    edit,
    expect.objectContaining({
      type: "fileChange",
      sourceItemIds: [edit.itemId],
      changes: [
        {
          path: "/w/a.ts",
          kind: "update",
          unifiedDiff: "--- /w/a.ts\n+++ /w/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
        },
      ],
    }),
    expect.objectContaining({ type: "toolExecution", toolName: "Write" }),
    expect.objectContaining({
      type: "fileChange",
      changes: [expect.objectContaining({ path: "/w/b.ts", kind: "add" })],
    }),
  ]);
});

it.each([
  ["allow_once", "allow_once"],
  ["reject_once", "reject_once"],
] as const)("forwards the %s approval decision to Doubao", async (actionId, expected) => {
  const decided = Promise.withResolvers<unknown>();
  const { session, outputs } = await open({
    prompt: async (_request, agent) => {
      decided.resolve(
        await agent.requestPermission({
          sessionId,
          toolCall: { toolCallId: "c1", title: "Bash rm" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        }),
      );
      return { stopReason: "end_turn" };
    },
  });
  await start(session, "t1");
  const approval = await outputs.interaction();
  expect(approval).toMatchObject({
    type: "approval",
    turnId: "t1",
    actions: [
      { id: "allow_once", effect: "allowOnce" },
      { id: "reject_once", effect: "deny" },
    ],
  });
  expect(
    await session.execute({
      type: "interaction.respond",
      interactionId: approval.interactionId,
      response: { type: "approval", actionId },
    }),
  ).toEqual({ ok: true, value: { accepted: true } });
  expect(await decided.promise).toEqual({ outcome: { outcome: "selected", optionId: expected } });
  await outputs.completed("t1");
  expect(
    await session.execute({
      type: "interaction.respond",
      interactionId: hostInteractionIdSchema.parse(approval.interactionId),
      response: { type: "approval", actionId },
    }),
  ).toMatchObject({ ok: false, error: { code: "invalidState" } });
});

it.each([false, true])(
  "answers or cancels a Doubao form question (cancelled: %s)",
  async (cancelled) => {
    const answered = Promise.withResolvers<unknown>();
    const { session, outputs } = await open({
      prompt: async (_request, agent) => {
        answered.resolve(
          await agent.createElicitation({
            mode: "form",
            sessionId,
            message: "Which file?",
            requestedSchema: {
              type: "object",
              properties: {
                pick: { type: "string", title: "File", oneOf: [{ const: "a", title: "a.ts" }] },
                "pick:text": { type: "string", title: "Other" },
              },
              required: ["pick"],
            },
          }),
        );
        return { stopReason: cancelled ? "cancelled" : "end_turn" };
      },
    });
    await start(session, "t1");
    const question = await outputs.interaction();
    expect(question).toMatchObject({
      type: "question",
      questions: [
        { id: "pick", type: "choice", options: [{ value: "a", label: "a.ts" }] },
        { id: "pick:text", type: "text", optional: true },
      ],
    });
    await session.execute({
      type: "interaction.respond",
      interactionId: question.interactionId,
      response: cancelled
        ? { type: "question", answers: {}, cancelled: true }
        : { type: "question", answers: { pick: ["a"] } },
    });
    expect(await answered.promise).toEqual(
      cancelled ? { action: "cancel" } : { action: "accept", content: { pick: "a" } },
    );
    expect((await outputs.completed("t1")).outcome.status).toBe(
      cancelled ? "cancelled" : "succeeded",
    );
  },
);

it("cancels an in-flight prompt, isolates late output and accepts the next Turn at once", async () => {
  const cancelled = Promise.withResolvers<void>();
  let prompts = 0;
  const { session, outputs } = await open({
    cancel: async () => cancelled.resolve(),
    prompt: async (_request, agent) => {
      prompts += 1;
      if (prompts === 1) {
        await agent.update(chunk("agent_message_chunk", "partial", "m1"));
        await cancelled.promise;
        return {
          updates: [chunk("agent_message_chunk", " late tail", "m1")],
          response: { stopReason: "cancelled" },
        };
      }
      return {
        updates: [chunk("agent_message_chunk", "second", "m2")],
        response: { stopReason: "end_turn" },
      };
    },
  });
  await start(session, "t1");
  await outputs.until(() => outputs.events().find((event) => event.type === "item.updated"));
  expect(await start(session, "t2")).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
  expect(await session.readSnapshot()).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
  expect(await session.execute({ type: "turn.cancel", turnId: turn("t1") })).toEqual({
    ok: true,
    value: { cancellationRequested: true },
  });
  const first = await outputs.completed("t1");
  expect(first).toMatchObject({
    outcome: { status: "cancelled" },
    nativeTurnRef: { nativeTurnKey: "m:m1" },
  });
  expect(await start(session, "t2")).toEqual({ ok: true, value: { turnId: "t2" } });
  expect((await outputs.completed("t2")).outcome.status).toBe("succeeded");
  const byTurn = (turnId: string) =>
    outputs
      .events()
      .flatMap((event) =>
        event.type === "item.completed" &&
        event.turnId === turnId &&
        event.snapshot.item.type === "agentMessage"
          ? [event.snapshot.item.text]
          : [],
      );
  // The tail Doubao flushes before its cancelled response still belongs to the first Turn.
  expect(byTurn("t1")).toEqual(["partial late tail"]);
  expect(byTurn("t2")).toEqual(["second"]);
});

it("settles a Turn cancelled before its prompt is written without native work", async () => {
  const prompt = vi.fn(() => ({ stopReason: "end_turn" as const }));
  const { session, outputs } = await open({ prompt });
  const accepted = start(session, "t1");
  const cancel = session.execute({ type: "turn.cancel", turnId: turn("t1") });
  expect(await accepted).toMatchObject({ ok: true });
  expect(await cancel).toMatchObject({ ok: true });
  const completed = await outputs.completed("t1");
  expect(completed.outcome).toEqual({ status: "cancelled" });
  expect(completed).not.toHaveProperty("nativeTurnRef");
  expect(prompt).not.toHaveBeenCalled();
  expect(await start(session, "t2")).toMatchObject({ ok: true });
  await outputs.completed("t2");
});

it("faults once when Doubao exits during a Turn and rejects later commands", async () => {
  const { session, outputs, agent } = await open({
    prompt: async (_request, fake) => {
      await fake.update(chunk("agent_message_chunk", "x", "m1"));
      return new Promise(() => undefined);
    },
  });
  await start(session, "t1");
  await outputs.until(() => outputs.events().find((event) => event.type === "item.updated"));
  await agent.disconnect(new Error("crashed"));
  await outputs.done;
  const events = outputs.events();
  expect(events.filter((event) => event.type === "turn.completed")).toEqual([
    expect.objectContaining({ outcome: expect.objectContaining({ status: "failed" }) }),
  ]);
  expect(events.filter((event) => event.type === "session.faulted")).toHaveLength(1);
  expect(await start(session, "t2")).toMatchObject({ ok: false, error: { code: "invalidState" } });
});

it("closes idempotently during a pending approval, settling every lifecycle and the process", async () => {
  const { session, outputs, acp, adapter } = await open({
    prompt: async (_request, agent) => {
      await agent.requestPermission({
        sessionId,
        toolCall: { toolCallId: "c1", title: "Bash" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      });
      return new Promise(() => undefined);
    },
  });
  await start(session, "t1");
  const approval = await outputs.interaction();
  await Promise.all([session.close(), session.close(), adapter.close()]);
  await outputs.done;
  const events = outputs.events();
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "interaction.closed",
      interactionId: approval.interactionId,
      reason: "cancelled",
    }),
  );
  expect(events.filter((event) => event.type === "turn.completed")).toEqual([
    expect.objectContaining({ outcome: { status: "cancelled" } }),
  ]);
  expect(events.some((event) => event.type === "session.faulted")).toBe(false);
  expect(acp.isClosedOrFaulted).toBe(true);
  expect(await session.readSnapshot()).toMatchObject({
    ok: false,
    error: { code: "invalidState" },
  });
});

it("bounds a hung cancel by the grace deadline and suppresses close rejections during cancel", async () => {
  vi.useFakeTimers();
  try {
    const { session, outputs, acp } = await open({
      prompt: async (_request, agent) => {
        await agent.update(chunk("agent_message_chunk", "working", "m1"));
        return new Promise(() => undefined);
      },
    });
    await start(session, "t1");
    await outputs.until(() => outputs.events().find((event) => event.type === "item.updated"));

    vi.spyOn(acp.connection, "cancel").mockImplementation(() => new Promise(() => undefined));
    const originalClose = acp.close.bind(acp);
    const closeSpy = vi.spyOn(acp, "close").mockImplementation(async (graceMs) => {
      await originalClose(graceMs);
      throw new Error("pipe close failed");
    });

    const cancelResult = session.execute({ type: "turn.cancel", turnId: turn("t1") });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await cancelResult).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(closeSpy).toHaveBeenCalled();
    expect((await outputs.completed("t1")).outcome).toEqual({ status: "cancelled" });
  } finally {
    vi.useRealTimers();
  }
});

it("ignores prototype keys when mapping Doubao CLI error codes", () => {
  expect(doubaoCliErrorCode("toString")).toBeUndefined();
  expect(doubaoCliErrorCode("__proto__")).toBeUndefined();
  expect(doubaoCliErrorCode("login_required")).toBe("authenticationRequired");
});
