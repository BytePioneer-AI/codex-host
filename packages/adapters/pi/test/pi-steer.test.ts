import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";

import type { HarnessOutput, HarnessSession, HostEvent } from "@codexhost/harness-adapter";
import { harnessThinkingOptionIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PiAdapter, type PiTurnTransport } from "../src/pi-adapter.js";
import type { PiSessionHistory } from "../src/pi-history.js";
import {
  PiRpcSession,
  PiRpcSteerNotTakenError,
  PiRpcSteerRejectedError,
  PiRpcSteerTargetEndedError,
  type PiRpcProcessAdapter,
  type PiSessionState,
  type PiTurnEvent,
  type PiTurnResult,
} from "../src/pi-rpc-session.js";

const adapters: PiAdapter[] = [];

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

class SteerPiTransport implements PiTurnTransport {
  readonly abort = vi.fn(async () => {
    this.resolveTurn?.({ text: "", cancelled: true });
  });
  readonly steer = vi.fn(async () => undefined);
  readonly setAutonomousTurnHandler = vi.fn();
  state: PiSessionState = {
    sessionId: "pi-session-1",
    sessionFile: "/synthetic/pi-session.jsonl",
    provider: "synthetic-provider",
    modelId: "synthetic-model",
    thinkingLevel: harnessThinkingOptionIdSchema.parse("off"),
    contextUsage: null,
  };
  history: PiSessionHistory = { entries: [], leafId: null };
  onEvent: ((event: PiTurnEvent) => void) | null = null;
  resolveTurn: ((result: PiTurnResult) => void) | null = null;

  async start(): Promise<void> {}
  async getAvailableModels() {
    return [{ provider: "synthetic-provider", id: "synthetic-model", reasoning: false }];
  }
  async getAvailableThinkingLevels() {
    return [harnessThinkingOptionIdSchema.parse("off")];
  }
  async getEntries(): Promise<PiSessionHistory> {
    return this.history;
  }
  async getSessionUsage() {
    return null;
  }
  async fork() {
    return this.state;
  }
  async clone() {
    return this.state;
  }
  async verifySessionCwd(): Promise<void> {}
  async selectModel() {
    return this.state;
  }
  async selectThinkingOption() {
    return this.state;
  }
  async compact() {
    return { outcome: "succeeded" as const };
  }
  runTurn(_text: string, onEvent: (event: PiTurnEvent) => void): Promise<PiTurnResult> {
    this.onEvent = onEvent;
    onEvent({
      type: "tool.started",
      callId: "call-1",
      toolName: "bash",
      arguments: { command: "echo hello" },
    });
    return new Promise((resolve) => {
      this.resolveTurn = (result) => {
        onEvent({
          type: "tool.completed",
          callId: "call-1",
          toolName: "bash",
          result: "hello",
          isError: false,
        });
        resolve(result);
      };
    });
  }
  async respondToInteraction(): Promise<void> {}
  async close(): Promise<void> {}
}

function openAdapter() {
  const transports: SteerPiTransport[] = [];
  const adapter = new PiAdapter(
    {},
    {
      createTransport: () => {
        const transport = new SteerPiTransport();
        transports.push(transport);
        return transport;
      },
    },
  );
  adapters.push(adapter);
  return { adapter, transports };
}

async function openSession() {
  const opened = openAdapter();
  const result = await opened.adapter.open({ kind: "create", cwd: "/synthetic" });
  if (!result.ok) throw new Error(result.error.message);
  const outputs: HarnessOutput[] = [];
  void (async () => {
    for await (const output of result.value.outputs) outputs.push(output);
  })();
  return { ...opened, session: result.value, outputs };
}

function hostEvents(outputs: HarnessOutput[]): HostEvent[] {
  return outputs.flatMap((output) => (output.kind === "event" ? [output.event] : []));
}

function userMessageEvents(outputs: HarnessOutput[]) {
  return hostEvents(outputs).filter(
    (event) =>
      (event.type === "item.started" && event.item.type === "userMessage") ||
      (event.type === "item.completed" && event.snapshot.item.type === "userMessage"),
  );
}

function historyOf(userTexts: string[]): PiSessionHistory {
  let parentId: string | null = null;
  const entries: PiSessionHistory["entries"] = [];
  userTexts.forEach((text, index) => {
    const userId = `user-${index + 1}`;
    const assistantId = `assistant-${index + 1}`;
    entries.push(
      {
        id: userId,
        parentId,
        type: "message",
        message: { role: "user", content: [{ type: "text", text }] },
      },
      {
        id: assistantId,
        parentId: userId,
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "answer" }],
        },
      },
    );
    parentId = assistantId;
  });
  return { entries, leafId: parentId };
}

describe("Pi steer capability", () => {
  it("declares steer on the session and on inspect", async () => {
    const opened = await openSession();
    expect(opened.session.capabilities.steer).toBe(false);
    const inspected = await opened.adapter.inspect({ cwd: "/synthetic", refresh: true });
    expect(inspected.status === "ready" ? inspected.capabilities.steer : false).toBeUndefined();
    const turnId = hostTurnIdSchema.parse("capability-turn");
    await opened.session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "run" }],
    });
    expect(opened.session.capabilities.steer).toBe(true);
    opened.transports[0]?.resolveTurn?.({ text: "done", cancelled: true });
  });
});

describe("Pi turn.steer", () => {
  async function startTurn(session: HarnessSession, turnId = "turn-1") {
    const id = hostTurnIdSchema.parse(turnId);
    await expect(
      session.execute({
        type: "turn.start",
        turnId: id,
        input: [{ type: "text", text: "run the tool" }],
      }),
    ).resolves.toMatchObject({ ok: true, value: { turnId: id } });
    return id;
  }

  it("inserts into the active turn without publishing a user message", async () => {
    const { session, transports, outputs } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    await expect(
      session.execute({
        type: "turn.steer",
        turnId,
        input: [
          { type: "text", text: "line one" },
          { type: "text", text: "line two" },
        ],
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    await expect(
      session.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: "second" }],
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(transport.steer).toHaveBeenNthCalledWith(1, "line one\nline two");
    expect(transport.steer).toHaveBeenNthCalledWith(2, "second");
    expect(transport.abort).not.toHaveBeenCalled();
    expect(userMessageEvents(outputs)).toEqual([]);

    await expect(
      session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-2"),
        input: [{ type: "text", text: "another" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });

    transport.history = historyOf(["run the tool", "line one\nline two", "second"]);
    transport.resolveTurn?.({ text: "pong", cancelled: false });
    await vi.waitFor(() => {
      expect(hostEvents(outputs).some((event) => event.type === "turn.completed")).toBe(true);
    });
    expect(hostEvents(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      turnId,
      nativeTurnRef: { nativeTurnKey: "user-1" },
      outcome: { status: "succeeded", checkpoint: { checkpointId: "user-1" } },
    });
    expect(userMessageEvents(outputs)).toEqual([]);
  });

  it("waits for an accepted steer before completing and closes steer admission", async () => {
    const { session, transports, outputs } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    const accepted = Promise.withResolvers<undefined>();
    transport.steer.mockImplementationOnce(() => accepted.promise);
    const steering = session.execute({
      type: "turn.steer",
      turnId,
      input: [{ type: "text", text: "reply pong" }],
    });
    await vi.waitFor(() => expect(transport.steer).toHaveBeenCalledOnce());

    transport.history = historyOf(["run the tool", "reply pong"]);
    transport.resolveTurn?.({ text: "pong", cancelled: false });
    await Promise.resolve();
    await expect(
      session.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: "too late" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });

    accepted.resolve(undefined);
    await expect(steering).resolves.toEqual({ ok: true, value: { accepted: true } });
    await vi.waitFor(() => {
      expect(hostEvents(outputs).some((event) => event.type === "turn.completed")).toBe(true);
    });
    expect(hostEvents(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      turnId,
      nativeTurnRef: { nativeTurnKey: "user-1" },
      outcome: { status: "succeeded", checkpoint: { checkpointId: "user-1" } },
    });
    expect(transport.steer).toHaveBeenCalledOnce();
  });

  it("preserves a completed Turn before faulting a runtime retired by late steering", async () => {
    const { session, transports, outputs } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    const receipt = Promise.withResolvers<undefined>();
    transport.steer.mockReturnValueOnce(receipt.promise);
    const steering = session.execute({
      type: "turn.steer",
      turnId,
      input: [{ type: "text", text: "too late to queue" }],
    });
    const rejection = expect(steering).rejects.toBeInstanceOf(PiRpcSteerTargetEndedError);
    transport.resolveTurn?.({ text: "original answer", cancelled: false });
    const history = historyOf(["run the tool"]);
    const late = new PiRpcSteerTargetEndedError(history);
    const read = vi.spyOn(transport, "getEntries").mockRejectedValue(new Error("Runtime closed"));
    receipt.reject(late);
    await rejection;
    await vi.waitFor(() =>
      expect(hostEvents(outputs).some((event) => event.type === "session.faulted")).toBe(true),
    );
    const events = hostEvents(outputs);
    expect(events.find((event) => event.type === "turn.completed")).toMatchObject({
      turnId,
      nativeTurnRef: { nativeTurnKey: "user-1" },
      outcome: { status: "succeeded" },
    });
    expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(events.findIndex((event) => event.type === "session.faulted")).toBeGreaterThan(
      events.findIndex((event) => event.type === "turn.completed"),
    );
    expect(read).not.toHaveBeenCalled();
    expect(transport.abort).not.toHaveBeenCalled();
    expect(userMessageEvents(outputs)).toEqual([]);
    await expect(
      session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("after-runtime-retirement"),
        input: [{ type: "text", text: "must reopen the native history first" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
  });

  it("keeps the original prompt when one steer adds exactly one user entry", async () => {
    const { session, transports, outputs } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    await session.execute({
      type: "turn.steer",
      turnId,
      input: [{ type: "text", text: "reply pong" }],
    });
    transport.history = historyOf(["run the tool", "reply pong"]);
    transport.resolveTurn?.({ text: "pong", cancelled: false });
    await vi.waitFor(() => {
      expect(hostEvents(outputs).some((event) => event.type === "turn.completed")).toBe(true);
    });
    expect(hostEvents(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "user-1" },
      outcome: { status: "succeeded" },
    });
  });

  it("still fails when the new user entry count does not match accepted steers", async () => {
    const { session, transports, outputs } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    await session.execute({
      type: "turn.steer",
      turnId,
      input: [{ type: "text", text: "reply pong" }],
    });
    transport.history = historyOf(["run the tool"]);
    transport.resolveTurn?.({ text: "pong", cancelled: false });
    await vi.waitFor(() => {
      expect(hostEvents(outputs).some((event) => event.type === "turn.completed")).toBe(true);
    });
    expect(hostEvents(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      outcome: {
        status: "failed",
        error: { code: "protocolError", message: expect.stringContaining("exactly 2 is required") },
      },
    });

    const extra = await openSession();
    const extraTurn = await startTurn(extra.session, "turn-extra");
    const extraTransport = extra.transports[0];
    if (!extraTransport) throw new Error("Missing transport");
    extraTransport.history = historyOf(["run the tool", "other client"]);
    extraTransport.resolveTurn?.({ text: "pong", cancelled: false });
    await vi.waitFor(() => {
      expect(hostEvents(extra.outputs).some((event) => event.type === "turn.completed")).toBe(true);
    });
    expect(
      hostEvents(extra.outputs).find((event) => event.type === "turn.completed"),
    ).toMatchObject({
      turnId: extraTurn,
      outcome: {
        status: "failed",
        error: { code: "protocolError", message: expect.stringContaining("exactly 1 is required") },
      },
    });
  });

  it("reports a same-Turn steer the native Turn never took as safe to re-route", async () => {
    const { session, transports, outputs } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    transport.steer.mockRejectedValueOnce(new PiRpcSteerNotTakenError());
    await expect(
      session.execute({ type: "turn.steer", turnId, input: [{ type: "text", text: "late" }] }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    // The Turn is untouched, so its history still has exactly its own user entry.
    transport.history = historyOf(["run the tool"]);
    transport.resolveTurn?.({ text: "done", cancelled: false });
    await vi.waitFor(() => {
      expect(hostEvents(outputs).some((event) => event.type === "turn.completed")).toBe(true);
    });
    expect(hostEvents(outputs).find((event) => event.type === "turn.completed")).toMatchObject({
      outcome: { status: "succeeded" },
    });
  });

  it("keeps offering steer while the Turn is open after its last root tool ends", async () => {
    const { session, transports } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    transport.onEvent?.({
      type: "tool.completed",
      callId: "call-1",
      toolName: "bash",
      result: "done",
      isError: false,
    });
    // A step boundary follows a completed tool batch, so the window stays open until the Turn ends.
    expect(session.capabilities.steer).toBe(true);
    await expect(
      session.execute({ type: "turn.steer", turnId, input: [{ type: "text", text: "late" }] }),
    ).resolves.toMatchObject({ ok: true, value: { accepted: true } });
    expect(transport.steer).toHaveBeenCalledWith("late");
  });

  it("rejects new input while cancellation is pending", async () => {
    const { session, transports } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    transport.abort.mockImplementationOnce(async () => undefined);
    await session.execute({ type: "turn.cancel", turnId });
    expect(session.capabilities.steer).toBe(false);
    await expect(
      session.execute({ type: "turn.steer", turnId, input: [{ type: "text", text: "late" }] }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(transport.steer).not.toHaveBeenCalled();
  });

  it("does not turn a lost native receipt into a safe-to-resend refusal", async () => {
    const { session, transports } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    if (!transport) throw new Error("Missing transport");
    transport.steer.mockRejectedValueOnce(new Error("steer receipt timed out"));
    await expect(
      session.execute({ type: "turn.steer", turnId, input: [{ type: "text", text: "once" }] }),
    ).rejects.toThrow("steer receipt timed out");
    expect(transport.steer).toHaveBeenCalledOnce();
    expect(transport.abort).not.toHaveBeenCalled();
  });

  it("rejects an inactive turn, an empty steer, a native rejection, and a closed session", async () => {
    const { session, transports } = await openSession();
    const turnId = await startTurn(session);
    const transport = transports[0];
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("other-turn"),
        input: [{ type: "text", text: "reply pong" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await expect(
      session.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: "" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(transport?.steer).not.toHaveBeenCalled();
    transport?.steer.mockRejectedValueOnce(
      new PiRpcSteerRejectedError("Pi RPC steer was not accepted"),
    );
    await expect(
      session.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: "reply pong" }],
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState", message: "Pi RPC steer was not accepted" },
    });
    await session.close();
    await expect(
      session.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: "reply pong" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
  });
});

describe("Pi RPC steer", () => {
  it.each(["missing", "handled"])(
    "does not classify a %s native receipt as rejection",
    async (receipt) => {
      const fake = new FakePiProcess();
      fake.steerReceipt = receipt;
      const rpc = new PiRpcSession(
        { cwd: process.cwd(), commandTimeoutMs: 50, closeTimeoutMs: 500 },
        { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
      );
      await rpc.start();
      const running = rpc.runTurn("run the tool", () => undefined).catch(() => undefined);
      const failure = await rpc.steer("once").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(PiRpcSteerRejectedError);
      expect(fake.steered).toEqual(["once"]);
      await rpc.close();
      await running;
    },
  );

  it("sends steer and ignores the user echo", async () => {
    const fake = new FakePiProcess();
    const processAdapter: PiRpcProcessAdapter = {
      spawn: () => fake as unknown as ChildProcessWithoutNullStreams,
    };
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      processAdapter,
    );
    const events: PiTurnEvent[] = [];
    await rpc.start();
    const running = rpc.runTurn("run the tool", (event) => events.push(event));
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === "tool.completed")).toBe(true);
    });
    await rpc.steer("reply pong");
    await expect(running).resolves.toMatchObject({ text: "pong", cancelled: false });
    expect(fake.steered).toEqual(["reply pong"]);
    const text = events.flatMap((event) => (event.type === "text.delta" ? [event.delta] : []));
    expect(text.join("")).toBe("pong");
    await rpc.close();
  });

  it("withholds the receipt until the step boundary actually consumes the steer", async () => {
    const fake = new FakePiProcess();
    fake.consumeDelayMs = 120;
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined);
    const steering = rpc.steer("reply pong");
    let settled = false;
    void steering.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fake.steered).toEqual(["reply pong"]);
    expect(settled).toBe(false);
    await expect(steering).resolves.toBeUndefined();
    await expect(running).resolves.toMatchObject({ text: "pong", cancelled: false });
    await rpc.close();
  });

  it("withdraws a steer the Turn ends without consuming, leaving the run intact", async () => {
    const fake = new FakePiProcess();
    fake.steerOutcome = "withdraw";
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined);
    await expect(rpc.steer("reply pong")).rejects.toBeInstanceOf(PiRpcSteerNotTakenError);
    await expect(running).resolves.toMatchObject({ text: "original answer", cancelled: false });
    // Nothing was cancelled and the process stays usable for the next Turn.
    expect(fake.stdin.writable).toBe(true);
    expect(fake.exitCode).toBeNull();
    await expect(rpc.getEntries()).resolves.toEqual(historyOf(["run the tool"]));
    await rpc.close();
  });

  it("matches a steer after Pi expands the input text before queueing it", async () => {
    const fake = new FakePiProcess();
    fake.steerTransform = (text) => `expanded: ${text}`;
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined);
    await expect(rpc.steer("reply pong")).resolves.toBeUndefined();
    await expect(running).resolves.toMatchObject({ text: "pong", cancelled: false });
    expect(fake.steered).toEqual(["reply pong"]);
    await rpc.close();
  });

  it("does not clear a steering queue that holds another client's input", async () => {
    const fake = new FakePiProcess();
    fake.steerOutcome = "queue-has-others";
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined);
    await expect(rpc.steer("reply pong")).rejects.toBeInstanceOf(PiRpcSteerTargetEndedError);
    expect(fake.clearQueueRequests).toBe(0);
    await expect(running).resolves.toMatchObject({ text: "original answer", cancelled: false });
    await rpc.close();
  });

  it.each(["withdraw-with-others", "withdraw-empty", "no-queue"])(
    "reports an unknown steer outcome when clear_queue shows %s",
    async (outcome) => {
      const fake = new FakePiProcess();
      fake.steerOutcome = outcome as FakePiProcess["steerOutcome"];
      const rpc = new PiRpcSession(
        { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
        { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
      );
      await rpc.start();
      const running = rpc.runTurn("run the tool", () => undefined);
      const failure = await rpc.steer("reply pong").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PiRpcSteerTargetEndedError);
      // The completed run keeps its real outcome so the Host can start the input as its next Turn.
      await expect(running).resolves.toMatchObject({ text: "original answer", cancelled: false });
      await rpc.close();
    },
  );

  it("keeps the completed Turn result when history resolves before terminal state", async () => {
    const fake = new FakePiProcess();
    fake.steerOutcome = "no-queue";
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined);
    // get_entries answers immediately; the terminal get_state lands after it.
    fake.stateDelayMs = 100;
    const failure = await rpc.steer("reply pong").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PiRpcSteerTargetEndedError);
    await expect(running).resolves.toMatchObject({ text: "original answer", cancelled: false });
    expect(fake.stdin.writable).toBe(false);
    expect(fake.exitCode).toBe(0);
    await rpc.close();
  });

  it("closes a late native queue without reporting acceptance or corrupting the completed run", async () => {
    const fake = new FakePiProcess();
    fake.steerReceipt = "after-settled";
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined);
    const failure = await rpc.steer("late input").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PiRpcSteerTargetEndedError);
    expect(failure).not.toBeInstanceOf(PiRpcSteerRejectedError);
    expect((failure as PiRpcSteerTargetEndedError).history).toEqual(historyOf(["run the tool"]));
    await expect(running).resolves.toMatchObject({ text: "original answer", cancelled: false });
    expect(fake.stdin.writable).toBe(false);
    expect(fake.exitCode).toBe(0);
    await expect(rpc.runTurn("do not consume the stale queue", () => undefined)).rejects.toThrow(
      /unavailable/,
    );
    await rpc.close();
  });

  it("closes a late native queue even when terminal history cannot be read", async () => {
    const fake = new FakePiProcess();
    fake.steerReceipt = "after-settled";
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    fake.entriesError = "terminal history unavailable";
    const running = rpc.runTurn("run the tool", () => undefined);
    try {
      await expect(rpc.steer("late input")).rejects.toThrow("terminal history unavailable");
      await expect(running).resolves.toMatchObject({ text: "original answer", cancelled: false });
      expect(fake.exitCode).toBe(0);
    } finally {
      await rpc.close();
    }
  });

  it("does not dispatch native steering without an active requested run", async () => {
    const fake = new FakePiProcess();
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    await expect(rpc.steer("idle input")).rejects.toBeInstanceOf(PiRpcSteerRejectedError);
    expect(fake.steered).toEqual([]);
    await rpc.close();
  });

  it("rejects a steer the native session does not accept", async () => {
    const fake = new FakePiProcess();
    fake.rejectSteer = "Agent is idle";
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined).catch(() => undefined);
    await expect(rpc.steer("reply pong")).rejects.toBeInstanceOf(PiRpcSteerRejectedError);
    await rpc.close();
    await running;
  });

  it("wakes a second steer when the first admission fails before awaiting its slot", async () => {
    const fake = new FakePiProcess();
    fake.rejectSteer = "Agent is busy";
    fake.steerRejectDelayMs = 100;
    const rpc = new PiRpcSession(
      { cwd: process.cwd(), commandTimeoutMs: 2_000, closeTimeoutMs: 500 },
      { spawn: () => fake as unknown as ChildProcessWithoutNullStreams },
    );
    await rpc.start();
    const running = rpc.runTurn("run the tool", () => undefined).catch(() => undefined);
    const first = rpc.steer("first");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = rpc.steer("second");
    await expect(first).rejects.toBeInstanceOf(PiRpcSteerRejectedError);
    await expect(second).rejects.toBeInstanceOf(PiRpcSteerRejectedError);
    await rpc.close();
    await running;
  });
});

class FakePiProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42_001;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly steered: string[] = [];
  clearQueueRequests = 0;
  rejectSteer: string | null = null;
  steerRejectDelayMs = 0;
  entriesError: string | null = null;
  /** Delay terminal get_state so get_entries can finish first in the unknown-steer cleanup race. */
  stateDelayMs = 0;
  steerReceipt = "queued";
  /** Simulate Pi's input hooks, skill expansion, or prompt templates changing the queued text. */
  steerTransform: ((text: string) => string) | null = null;
  /** How the fake native side treats a queued steer at the Turn boundary. */
  steerOutcome:
    | "consume"
    | "withdraw"
    | "withdraw-with-others"
    | "withdraw-empty"
    | "queue-has-others"
    | "no-queue" = "consume";
  consumeDelayMs = 0;
  history: PiSessionHistory = { entries: [], leafId: null };
  #buffer = Buffer.alloc(0);
  #queued: string[] = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.#push(chunk));
    this.stdin.once("finish", () => {
      this.exitCode = 0;
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", 0, null);
    });
    queueMicrotask(() => this.emit("spawn"));
  }

  #push(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    let newline = this.#buffer.indexOf(0x0a);
    while (newline >= 0) {
      const line = this.#buffer.subarray(0, newline).toString("utf8");
      this.#buffer = this.#buffer.subarray(newline + 1);
      this.#onCommand(JSON.parse(line) as Record<string, unknown>);
      newline = this.#buffer.indexOf(0x0a);
    }
  }

  #onCommand(command: Record<string, unknown>): void {
    if (command.type === "get_entries") {
      if (this.entriesError) {
        this.#output({
          id: command.id,
          type: "response",
          command: "get_entries",
          success: false,
          error: this.entriesError,
        });
      } else {
        this.#respond(command, this.history);
      }
      return;
    }
    if (command.type === "prompt") {
      this.history = historyOf([String(command.message)]);
      this.#respond(command);
      this.#output({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "bash",
        args: { command: "echo hello" },
      });
      this.#output({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        result: { output: "hello" },
        isError: false,
      });
      return;
    }
    if (command.type === "steer") {
      if (this.rejectSteer) {
        const reject = () =>
          this.#output({
            id: command.id,
            type: "response",
            command: "steer",
            success: false,
            error: this.rejectSteer,
          });
        if (this.steerRejectDelayMs > 0) setTimeout(reject, this.steerRejectDelayMs);
        else reject();
        return;
      }
      if (typeof command.message === "string") this.steered.push(command.message);
      if (this.steerReceipt === "missing") return;
      if (this.steerReceipt === "handled") {
        this.#respond(command, { disposition: "handled" });
        return;
      }
      if (this.steerReceipt === "after-settled") {
        this.#output({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "original answer" }],
            stopReason: "stop",
          },
        });
        this.#output({ type: "agent_settled" });
        setTimeout(() => this.#respond(command, { disposition: "queued" }), 10);
        return;
      }
      const message = this.steerTransform
        ? this.steerTransform(String(command.message))
        : String(command.message);
      const finalAssistant = {
        role: "assistant",
        content: [{ type: "text", text: "original answer" }],
        stopReason: "stop",
      };
      if (this.steerOutcome === "no-queue") {
        this.#respond(command, { disposition: "queued" });
        this.#output({ type: "message_end", message: finalAssistant });
        this.#output({ type: "agent_settled" });
        return;
      }
      this.#queued.push(message);
      if (this.steerOutcome === "queue-has-others") this.#queued.push("other client");
      this.#output({ type: "queue_update", steering: [...this.#queued], followUp: [] });
      this.#respond(command, { disposition: "queued" });
      if (this.steerOutcome !== "consume") {
        this.#output({ type: "message_end", message: finalAssistant });
        this.#output({ type: "agent_settled" });
        return;
      }
      const deliver = () => {
        this.#queued = this.#queued.filter((text) => text !== message);
        this.#output({ type: "queue_update", steering: [...this.#queued], followUp: [] });
        const user = { role: "user", content: [{ type: "text", text: message }] };
        this.#output({ type: "message_start", message: user });
        this.#output({ type: "message_end", message: user });
        this.#output({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "pong" }],
            stopReason: "stop",
          },
        });
        this.#output({ type: "agent_settled" });
      };
      if (this.consumeDelayMs > 0) setTimeout(deliver, this.consumeDelayMs);
      else deliver();
      return;
    }
    if (command.type === "clear_queue") {
      this.clearQueueRequests += 1;
      const steering =
        this.steerOutcome === "withdraw-with-others"
          ? [...this.#queued, "other client"]
          : this.steerOutcome === "withdraw-empty"
            ? []
            : [...this.#queued];
      this.#queued = [];
      // Real Pi 1.8.0 emits the empty queue update synchronously before the RPC response.
      this.#output({ type: "queue_update", steering: [], followUp: [] });
      this.#respond(command, { steering, followUp: [] });
      return;
    }
    const state = {
      sessionId: "pi-session",
      sessionFile: null,
      model: { provider: "synthetic", id: "model" },
      thinkingLevel: "off",
      isStreaming: false,
    };
    if (command.type === "get_state" && this.stateDelayMs > 0) {
      setTimeout(() => this.#respond(command, state), this.stateDelayMs);
      return;
    }
    this.#respond(command, state);
  }

  #respond(command: Record<string, unknown>, data?: unknown): void {
    this.#output({
      id: command.id,
      type: "response",
      command: command.type,
      success: true,
      ...(data === undefined ? {} : { data }),
    });
  }

  #output(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }
}
