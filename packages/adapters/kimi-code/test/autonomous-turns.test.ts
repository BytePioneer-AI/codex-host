import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { HarnessOutput, HostEvent } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import type { KimiAcpTransportLike } from "../src/kimi-adapter.js";
import { KimiSession } from "../src/kimi-session.js";

const encode = (records: object[]) =>
  records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const prompt = (turnId: number) => ({
  type: "turn.prompt",
  agentId: "main",
  turnId,
  trigger: "notify",
  origin: { kind: "task", taskId: `task-${turnId}` },
  input: [{ type: "text", text: `Task ${turnId} finished` }],
});

async function createFixture(initialRecords: object[] = []) {
  const home = await mkdtemp(path.join(os.tmpdir(), "kimi-autonomous-"));
  const sessionId = "autonomous-session";
  const sessionDir = path.join(home, "sessions", sessionId);
  const mainHome = path.join(sessionDir, "agents", "main");
  const wirePath = path.join(mainHome, "wire.jsonl");
  await mkdir(mainHome, { recursive: true });
  await writeFile(path.join(home, "session_index.jsonl"), encode([{ sessionId, sessionDir }]));
  await writeFile(
    path.join(sessionDir, "state.json"),
    JSON.stringify({ id: sessionId, cwd: home }),
  );
  await writeFile(wirePath, encode(initialRecords));
  const cancel = vi.fn(async () => {});
  const promptCalls = vi.fn(async () => ({ stopReason: "end_turn" as const }));
  const transport: KimiAcpTransportLike = {
    sessionId,
    isClosed: false,
    setActivePromptHandler() {},
    setSessionEventHandler() {},
    inspect: async () => ({
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      authReady: true,
    }),
    openSession: async () => ({ sessionId }),
    setConfigOption: async () => [],
    prompt: promptCalls,
    cancel,
    close: async () => {},
  };
  const session = new KimiSession({
    transport,
    sessionId,
    cwd: home,
    kimiCodeHome: home,
    initialState: {},
    nativeTurnFlushTimeoutMs: 0,
  });
  const outputs: HarnessOutput[] = [];
  const drain = (async () => {
    for await (const output of session.outputs) outputs.push(output);
  })();
  const events = (type?: HostEvent["type"]) =>
    outputs.flatMap((output) => {
      if (output.kind !== "event") return [];
      if (type && output.event.type !== type) return [];
      return [output.event];
    });
  const append = (records: object[]) => appendFile(wirePath, encode(records));
  const cleanup = async () => {
    await session.close();
    await drain;
    await rm(home, { recursive: true, force: true });
  };
  return {
    home,
    sessionId,
    wirePath,
    session,
    outputs,
    events,
    append,
    cancel,
    promptCalls,
    cleanup,
  };
}

it("streams autonomous turns from start to settlement without replaying history or normal turns", async () => {
  const fixture = await createFixture([
    prompt(0),
    { type: "turn.ended", turnId: 0, reason: "completed" },
  ]);
  const { session, events, append, cleanup } = fixture;
  try {
    // Existing history seeds the observer; opening must not replay old replies.
    expect(await session.readSnapshot()).toMatchObject({ ok: true, value: { turns: [{}] } });
    await append([prompt(1)]);

    await vi.waitFor(() => expect(events("turn.autonomous.started")).toHaveLength(1), {
      timeout: 2500,
    });
    expect(events("turn.autonomous.started")[0]).toMatchObject({ input: [] });
    expect(events("turn.started")).toHaveLength(1);
    expect(session.hasActiveTurn).toBe(true);

    await append([
      { type: "file_history.checkpoint", turnId: 0, entries: {} },
      {
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "text", text: "Background " } },
      },
    ]);
    await vi.waitFor(
      () =>
        expect(
          events("item.updated").some(
            (event) => event.type === "item.updated" && event.update.text === "Background ",
          ),
        ).toBe(true),
      { timeout: 2500 },
    );
    expect(events("turn.completed")).toHaveLength(0);

    await append([
      {
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "text", text: "reply" } },
      },
      { type: "turn.ended", turnId: 1, reason: "completed" },
    ]);
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1), { timeout: 2500 });
    expect(events("turn.completed")[0]).toMatchObject({
      nativeTurnRef: { nativeSessionId: fixture.sessionId, nativeTurnKey: "turn:1" },
      outcome: { status: "succeeded" },
    });
    expect(events("item.completed")).toContainEqual(
      expect.objectContaining({
        snapshot: expect.objectContaining({
          item: expect.objectContaining({ type: "agentMessage", text: "Background reply" }),
        }),
      }),
    );
    expect(session.hasActiveTurn).toBe(false);

    // Further writes must not replay the completed reply or publish normal user turns.
    await append([
      {
        type: "turn.prompt",
        turnId: 2,
        trigger: "normal",
        input: [{ type: "text", text: "User input" }],
      },
      { type: "turn.ended", turnId: 2, reason: "completed" },
      prompt(3),
      { type: "turn.ended", turnId: 3, reason: "failed" },
    ]);
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(2), { timeout: 2500 });
    expect(events("turn.autonomous.started")).toHaveLength(2);
    expect(events("turn.completed")[1]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "turn:3" },
      outcome: { status: "failed" },
    });
    const history = await session.readSnapshot();
    if (!history.ok) throw new Error(history.error.message);
    expect(history.value.turns.map((turn) => turn.input)).toEqual([
      [],
      [],
      [{ type: "text", text: "User input" }],
      [],
    ]);
    expect(history.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
      "turn:0",
      "turn:1",
      "turn:2",
      "turn:3",
    ]);
    await session.close();
    const beforeClose = [...fixture.outputs];
    await append([prompt(4), { type: "turn.ended", turnId: 4, reason: "completed" }]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fixture.outputs).toEqual(beforeClose);
  } finally {
    await cleanup();
  }
});

it("rejects a new prompt as sessionBusy while a notification turn runs and cancels it", async () => {
  const fixture = await createFixture();
  const { session, events, append, cancel, promptCalls, cleanup } = fixture;
  try {
    expect(await session.readSnapshot()).toMatchObject({ ok: true });
    await append([prompt(1)]);
    // No observer tick is awaited: the pre-prompt refresh must observe the wire turn first.
    const busy = await session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("host-turn"),
      input: [{ type: "text", text: "Follow up" }],
    });
    expect(busy).toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    expect(promptCalls).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events("turn.autonomous.started")).toHaveLength(1), {
      timeout: 2500,
    });
    const started = events("turn.autonomous.started")[0];
    if (!started || started.type !== "turn.autonomous.started")
      throw new Error("Missing autonomous start");
    expect(session.hasActiveTurn).toBe(true);

    expect(await session.execute({ type: "turn.cancel", turnId: started.turnId })).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(cancel).toHaveBeenCalledTimes(1);

    await append([{ type: "turn.ended", turnId: 1, reason: "cancelled" }]);
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1), { timeout: 2500 });
    expect(events("turn.completed")[0]).toMatchObject({
      turnId: started.turnId,
      nativeTurnRef: { nativeTurnKey: "turn:1" },
      outcome: { status: "cancelled" },
    });
    expect(session.hasActiveTurn).toBe(false);
  } finally {
    await cleanup();
  }
});

it("settles an aborted-only cancel record without turn.ended and accepts the next prompt", async () => {
  const fixture = await createFixture();
  const { session, events, append, cleanup } = fixture;
  try {
    expect(await session.readSnapshot()).toMatchObject({ ok: true });
    await append([prompt(1)]);
    await vi.waitFor(() => expect(events("turn.autonomous.started")).toHaveLength(1), {
      timeout: 2500,
    });
    const started = events("turn.autonomous.started")[0];
    if (!started || started.type !== "turn.autonomous.started")
      throw new Error("Missing autonomous start");
    expect(session.hasActiveTurn).toBe(true);
    expect(await session.execute({ type: "turn.cancel", turnId: started.turnId })).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });

    // Native sessions only record the aborted cancel and do not append turn.ended.
    await append([{ type: "turn.cancel", turnId: 1, reason: "aborted", time: 1000 }]);
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1), { timeout: 2500 });
    expect(events("turn.completed")[0]).toMatchObject({
      turnId: started.turnId,
      nativeTurnRef: { nativeTurnKey: "turn:1" },
      outcome: { status: "cancelled" },
    });
    expect(session.hasActiveTurn).toBe(false);

    expect(
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("host-after-abort"),
        input: [{ type: "text", text: "Next prompt" }],
      }),
    ).toEqual({
      ok: true,
      value: { turnId: hostTurnIdSchema.parse("host-after-abort") },
    });
  } finally {
    await cleanup();
  }
});

it("streams tool calls and settles consecutive autonomous turns once each", async () => {
  const fixture = await createFixture();
  const { session, events, append, cleanup } = fixture;
  try {
    expect(await session.readSnapshot()).toMatchObject({ ok: true });
    await append([prompt(1)]);
    await vi.waitFor(() => expect(events("turn.autonomous.started")).toHaveLength(1), {
      timeout: 2500,
    });
    await append([
      {
        type: "context.append_loop_event",
        event: {
          type: "tool.call",
          toolCallId: "tool-1",
          name: "Read",
          args: { path: "README.md" },
        },
      },
    ]);
    await vi.waitFor(
      () =>
        expect(
          events("item.started").some(
            (event) => event.type === "item.started" && event.item.type === "toolExecution",
          ),
        ).toBe(true),
      { timeout: 2500 },
    );
    await append([
      {
        type: "context.append_loop_event",
        event: { type: "tool.result", toolCallId: "tool-1", result: { output: "content" } },
      },
      {
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "text", text: "Done." } },
      },
      { type: "turn.ended", turnId: 1, reason: "completed" },
      prompt(2),
      {
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "text", text: "Second." } },
      },
      { type: "turn.ended", turnId: 2, reason: "completed" },
    ]);
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(2), { timeout: 2500 });
    expect(events("turn.autonomous.started")).toHaveLength(2);
    expect(events("item.completed")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          snapshot: expect.objectContaining({
            item: expect.objectContaining({
              type: "toolExecution",
              toolName: "Read",
              output: expect.objectContaining({
                content: [{ type: "text", text: JSON.stringify({ output: "content" }) }],
              }),
            }),
          }),
        }),
        expect.objectContaining({
          snapshot: expect.objectContaining({
            item: expect.objectContaining({
              type: "agentMessage",
              text: "Second.",
            }),
          }),
        }),
      ]),
    );
    expect(
      events("turn.completed").map(
        (event) => event.type === "turn.completed" && event.nativeTurnRef?.nativeTurnKey,
      ),
    ).toEqual(["turn:1", "turn:2"]);
  } finally {
    await cleanup();
  }
});
