import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type {
  HarnessOutput,
  HarnessResult,
  HostEvent,
  HostQuestionResponse,
  TurnStartCommand,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  harnessInspectionSchema,
  harnessModelRefSchema,
  hostTurnIdSchema,
  nativeTurnRefSchema,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import type { Bridge, DesktopTurn, PendingQuestion } from "../src/bridge.js";
import { DesktopAdapter } from "../src/plugin.js";

const cwd = process.cwd();
const context = { environment: { USERPROFILE: cwd }, platform: "win32", managedRemoteHost: false };
const prompt: TurnStartCommand = {
  type: "turn.start",
  turnId: hostTurnIdSchema.parse("host-1"),
  input: [{ type: "text", text: "Hello" }],
};

function accepted<T>(result: HarnessResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

async function events(iterator: AsyncIterator<HarnessOutput>): Promise<HostEvent[]> {
  const result: HostEvent[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done || next.value.kind !== "event") throw new Error("Missing Turn result");
    result.push(next.value.event);
    if (next.value.event.type === "turn.completed") return result;
  }
}

// The native process is the only external boundary. Persist its accepted request IDs over resume.
function desktop(home = cwd) {
  const conversationId = randomUUID();
  const history: DesktopTurn[] = [];
  const submissions: Parameters<Bridge["start"]>[0][] = [];
  const pending = Promise.withResolvers<Pick<DesktopTurn, "reply" | "status" | "requests">>();
  const bridge: Bridge = {
    async ping() {
      return {
        selected: "claude-high",
        rows: [
          { id: "neon-low", base: "neon", label: "Gemini Neon", level: "low", effort: "Low" },
          {
            id: "neon-medium",
            base: "neon",
            label: "Gemini Neon",
            level: "medium",
            effort: "Medium",
          },
          {
            id: "claude-high",
            base: "claude",
            label: "Claude Opus",
            level: "high",
            effort: "High",
          },
          {
            id: "orchestrator",
            base: "orchestrator",
            label: "Orchestrator",
            level: "claude-high",
            effort: "Claude Opus High",
          },
        ],
      };
    },
    async start(input) {
      submissions.push(input);
      return { conversationId, requestId: randomUUID() };
    },
    async cancel() {},
    async wait(requestId, signal) {
      const result = await pending.promise;
      const turn = { requestId, text: submissions.at(-1)!.text, ...result };
      // Desktop stores the receipt independently of the Host's wait.
      history.push(turn);
      signal.throwIfAborted();
      return turn;
    },
    async history(id, directory) {
      if (id !== conversationId || directory !== cwd) {
        throw Object.assign(new Error("Unknown pairing"), { code: "sessionNotFound" });
      }
      return history;
    },
  };
  const adapter = new DesktopAdapter(
    { ...context, environment: { USERPROFILE: home } },
    async () => bridge,
  );
  const ref: NativeSessionRef = {
    nativeSessionId: conversationId,
    harnessId: adapter.harnessId,
    formatVersion: 1,
  };
  return { bridge, adapter, conversationId, ref, submissions, pending };
}

async function questioning() {
  const { adapter, bridge, pending, submissions } = desktop();
  const wait = bridge.wait;
  let notify!: (question: PendingQuestion | undefined) => void;
  bridge.wait = (id, signal, onTool, onQuestion) => {
    notify = onQuestion!;
    return wait(id, signal, onTool);
  };
  const session = accepted(await adapter.open({ kind: "create", cwd }));
  const out = session.outputs[Symbol.asyncIterator]();
  accepted(await session.execute(prompt));
  const read = async () => {
    for (;;) {
      const { value, done } = await out.next();
      if (done) throw new Error("Missing Desktop question");
      if (value.kind === "interaction") return value.interaction;
      if (value.event.type === "interaction.closed" || value.event.type === "turn.completed")
        throw new Error("Unexpected Desktop closure");
    }
  };
  const replies: HostQuestionResponse[] = [];
  const question: PendingQuestion = {
    stepIndex: 3,
    questions: [
      {
        type: "choice",
        id: "q1",
        prompt: "Which color?",
        options: ["Blue", "Green"].map((label) => ({ label, value: label })),
        multiple: false,
        optional: false,
        allowOther: false,
      },
      { type: "text", id: "q2", prompt: "Why?", multiline: true, optional: true, secret: false },
    ],
    async respond(response) {
      replies.push(response);
    },
  };
  return { adapter, bridge, pending, session, out, read, notify, question, replies, submissions };
}

describe("Antigravity Desktop public session", () => {
  it("changes the next model and effort while a question is pending without steering the active turn", async () => {
    const { adapter, bridge, pending, session, out, read, notify, question, replies, submissions } =
      await questioning();
    try {
      notify(question);
      const { interactionId } = await read();
      accepted(await session.execute({ type: "model.select", model: { id: "neon" } }));
      accepted(await session.execute({ type: "thinking.select", thinkingOptionId: "low" }));
      expect(await session.execute({ ...prompt, type: "turn.steer" })).toMatchObject({
        ok: false,
        error: { code: "unsupported" },
      });
      expect(await session.execute(prompt)).toMatchObject({ error: { code: "sessionBusy" } });
      expect(await session.readSnapshot()).toMatchObject({ error: { code: "sessionBusy" } });
      expect(submissions.map((x) => x.model)).toEqual(["claude-high"]);
      accepted(
        await session.execute({
          type: "interaction.respond",
          interactionId,
          response: { type: "question", answers: { q1: ["Blue"] } },
        }),
      );
      expect(replies).toHaveLength(1);
      pending.resolve({ status: "succeeded", reply: "ok" });
      expect(await events(out)).toMatchObject([
        {
          type: "session.state.changed",
          state: { effectiveModel: { id: "neon" }, effectiveThinkingOptionId: "medium" },
        },
        { type: "session.state.changed", state: { effectiveThinkingOptionId: "low" } },
        { type: "interaction.closed", interactionId, reason: "responded" },
        { type: "item.started" },
        { type: "item.updated" },
        { type: "item.completed" },
        { type: "turn.completed", turnId: prompt.turnId, outcome: { status: "succeeded" } },
      ]);
      bridge.ping = async () => {
        throw Object.assign(new Error("Restart the Sidecar"), { code: "configurationRequired" });
      };
      expect(
        await session.execute({ type: "model.select", model: { id: "claude" } }),
      ).toMatchObject({
        error: { code: "configurationRequired", message: "Restart the Sidecar" },
      });
      accepted(await session.execute({ ...prompt, turnId: hostTurnIdSchema.parse("next") }));
      await events(out);
      expect(submissions.map((x) => x.model)).toEqual(["claude-high", "neon-low"]);
    } finally {
      await adapter.close();
    }
  });

  it("ignores late tool and question events from a settled turn and closes exactly once", async () => {
    const { adapter, bridge, pending } = desktop();
    const wait = bridge.wait;
    let oldTool: ((value: string) => void) | undefined;
    let oldCard: ((value: PendingQuestion) => void) | undefined;
    bridge.wait = async (id, signal, onTool, onQuestion) => {
      oldTool ??= onTool;
      oldCard ??= onQuestion;
      return wait(id, signal);
    };
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const out = session.outputs[Symbol.asyncIterator]();
    accepted(await session.execute(prompt));
    pending.resolve({ status: "succeeded", reply: "first" });
    await events(out);
    const next = hostTurnIdSchema.parse("next");
    const started = Promise.withResolvers<void>();
    bridge.wait = async (_, signal) => {
      started.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    };
    accepted(await session.execute({ ...prompt, turnId: next }));
    await started.promise;
    oldTool!("old");
    oldCard!({ stepIndex: 4, questions: [], respond: async () => {} });
    await session.close();
    expect(await events(out)).toMatchObject([
      { type: "turn.started", turnId: next },
      { type: "usage.history", complete: false },
      { type: "turn.completed", turnId: next, ephemeral: true },
    ]);
    expect(await out.next()).toMatchObject({ done: true });
    await adapter.close();
  });

  it("keeps an answer on a rejected cancellation and never presents a new question during an accepted stop", async () => {
    const { adapter, bridge, pending, session, out, read, notify, question } = await questioning();
    try {
      const cancellation = Promise.withResolvers<void>();
      bridge.cancel = () => cancellation.promise;
      const stop = session.execute({ type: "turn.cancel", turnId: prompt.turnId });
      notify(question);
      cancellation.reject(new Error("Not stopped"));
      expect(await stop).toMatchObject({ ok: false });
      const card = await read();
      bridge.cancel = async () => {};
      accepted(await session.execute({ type: "turn.cancel", turnId: prompt.turnId }));
      notify({ ...question, stepIndex: 8 });
      pending.resolve({ status: "cancelled", reply: "" });
      expect(await events(out)).toMatchObject([
        { type: "interaction.closed", interactionId: card.interactionId, reason: "cancelled" },
        { type: "turn.completed", outcome: { status: "cancelled" } },
      ]);
    } finally {
      await adapter.close();
    }
  });

  it("projects the native grouped picker and routes explicit and legacy levels", async () => {
    const { adapter, submissions, pending } = desktop();
    const inspection = harnessInspectionSchema.parse(await adapter.inspect({ cwd }));
    expect(inspection.catalog?.models.map((m) => m.label)).toEqual([
      "Gemini Neon",
      "Claude Opus",
      "Orchestrator",
    ]);
    expect(inspection.catalog?.defaultModel).toEqual({ id: "claude" });
    const session = accepted(await adapter.open({ kind: "create", cwd, model: { id: "neon" } }));
    expect(session.initialState.effectiveThinkingOptionId).toBe("medium");
    pending.resolve({ status: "succeeded", reply: "OK" });
    const out = session.outputs[Symbol.asyncIterator]();
    accepted(await session.execute({ type: "thinking.select", thinkingOptionId: "low" }));
    accepted(await session.execute(prompt));
    await events(out);
    accepted(await session.execute({ type: "model.select", model: { id: "claude-high" } }));
    expect(
      await session.execute({ type: "thinking.select", thinkingOptionId: "low" }),
    ).toMatchObject({ error: { code: "unsupported" } });
    accepted(await session.execute({ ...prompt, turnId: hostTurnIdSchema.parse("second") }));
    await events(out);
    accepted(await session.execute({ type: "model.select", model: { id: "orchestrator" } }));
    accepted(await session.execute({ ...prompt, turnId: hostTurnIdSchema.parse("third") }));
    await events(out);
    expect(submissions.map((s) => [s.model, s.planner])).toEqual([
      ["neon-low", undefined],
      ["claude-high", undefined],
      ["orchestrator", "claude-high"],
    ]);
    await adapter.close();
  });
  it("selects restored models and planner levels in a session opened with a partial picker", async () => {
    const { adapter, bridge, submissions, pending } = desktop();
    const menu = await bridge.ping();
    const partial = {
      partial: true,
      rows: menu.rows.filter((r) => r.base !== "orchestrator"),
    } as const;
    bridge.ping = async () => partial;
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const select = { type: "model.select", model: { id: "orchestrator" } } as const;
    const unavailable = { error: { code: "unavailable", retryable: true } };
    bridge.ping = async () => menu;
    expect(await adapter.inspect({ cwd })).toMatchObject({
      catalog: { models: expect.arrayContaining([expect.objectContaining({ ref: select.model })]) },
    });
    accepted(await session.execute(select));
    bridge.ping = async () => ({
      ...menu,
      rows: [
        ...menu.rows,
        {
          id: "orchestrator",
          base: "orchestrator",
          label: "Orchestrator",
          level: "neon-low",
          effort: "Neon Low",
        },
      ],
    });
    accepted(await session.execute({ type: "thinking.select", thinkingOptionId: "neon-low" }));
    bridge.ping = async () => partial;
    expect(await session.execute(select)).toMatchObject(unavailable);
    expect(
      await session.execute({ type: "thinking.select", thinkingOptionId: "claude-high" }),
    ).toMatchObject(unavailable);
    bridge.ping = async () => {
      throw new Error("temporarily offline");
    };
    expect(await session.execute({ type: "model.select", model: { id: "neon" } })).toMatchObject(
      unavailable,
    );
    pending.resolve({ status: "succeeded", reply: "OK" });
    accepted(await session.execute(prompt));
    expect(submissions).toMatchObject([{ model: "orchestrator", planner: "neon-low" }]);
    const output = await events(session.outputs[Symbol.asyncIterator]());
    expect(output.filter((e) => e.type === "session.state.changed")).toMatchObject([
      { state: { effectiveModel: select.model, effectiveThinkingOptionId: "claude-high" } },
      { state: { effectiveModel: select.model, effectiveThinkingOptionId: "neon-low" } },
      { state: { effectiveThinkingOptionId: "neon-low", nativeRef: expect.anything() } },
    ]);
    await adapter.close();
  });

  it("guards a pending picker refresh from other selections, submission and close", async () => {
    const { adapter, bridge, submissions } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const menu = await bridge.ping();
    const refresh = Promise.withResolvers<typeof menu>();
    bridge.ping = () => refresh.promise;
    const selecting = session.execute({ type: "model.select", model: { id: "neon" } });
    const busy = { error: { code: "sessionBusy", retryable: true } };
    expect(await session.execute(prompt)).toMatchObject(busy);
    expect(
      await session.execute({ type: "thinking.select", thinkingOptionId: "high" }),
    ).toMatchObject(busy);
    await session.close();
    refresh.resolve(menu);
    expect(await selecting).toMatchObject({ error: { code: "invalidState" } });
    const output = session.outputs[Symbol.asyncIterator]();
    expect((await output.next()).value).toMatchObject({
      event: { type: "usage.history", complete: true },
    });
    expect(await output.next()).toMatchObject({ done: true });
    expect(submissions).toEqual([]);
    await adapter.close();
  });

  it("binds lazily and projects a single final reply identically across resume", async () => {
    const { adapter, ref, submissions, pending } = desktop();
    expect(harnessInspectionSchema.parse(await adapter.inspect({ cwd }))).toMatchObject({
      status: "ready",
      catalog: {
        models: [
          { ref: { id: "neon" }, supportedThinkingOptionIds: ["medium", "low"] },
          { ref: { id: "claude" } },
          { ref: { id: "orchestrator" } },
        ],
        defaultModel: { id: "claude" },
      },
      capabilities: { configuration: { selectModel: true }, history: { fork: false } },
    });
    const session = accepted(
      await adapter.open({
        kind: "create",
        cwd,
        prewarm: true,
        model: harnessModelRefSchema.parse({ id: "default" }),
      }),
    );
    expect(accepted(await session.readSnapshot()).turns).toEqual([]);
    expect(submissions).toEqual([]);
    const output = session.outputs[Symbol.asyncIterator]();
    const first = session.execute(prompt);
    expect(await session.execute(prompt)).toMatchObject({ error: { code: "sessionBusy" } });
    expect(accepted(await first).turnId).toBe(prompt.turnId);
    // The natural final answer can win the race with an accepted cancellation.
    expect(accepted(await session.execute({ type: "turn.cancel", turnId: prompt.turnId }))).toEqual(
      {
        cancellationRequested: true,
      },
    );
    pending.resolve({ status: "succeeded", reply: "Hi" });
    const live = await events(output);
    const snapshot = accepted(await session.readSnapshot());
    const turn = snapshot.turns[0]!;
    expect(turn.input).toEqual(prompt.input);
    expect(live).toMatchObject([
      { type: "usage.history", complete: true },
      { type: "turn.started", turnId: prompt.turnId },
      { type: "session.state.changed", state: { nativeRef: ref } },
      { type: "usage.history", complete: false },
      { type: "item.started", item: { text: "" } },
      { type: "item.updated", update: { type: "text.append", text: "Hi" } },
      { type: "item.completed", snapshot: turn.items[0] },
      {
        type: "turn.completed",
        outcome: { status: "succeeded" },
        nativeTurnRef: turn.nativeTurnRef,
      },
    ]);
    await session.close();
    const resume = {
      kind: "resume" as const,
      nativeRef: ref,
      cwd,
      knownTurnRefs: [turn.nativeTurnRef],
    };
    const reopened = accepted(await adapter.open({ ...resume, model: { id: "default" } }));
    expect(accepted(await reopened.readSnapshot())).toEqual(snapshot);
    const second = { ...prompt, turnId: hostTurnIdSchema.parse("host-2") };
    accepted(
      await reopened.execute({
        type: "model.select",
        model: harnessModelRefSchema.parse({ id: "flash" }),
      }),
    );
    accepted(await reopened.execute(second));
    const next = await events(reopened.outputs[Symbol.asyncIterator]());
    expect(next[0]).toEqual({ type: "usage.history", complete: false });
    expect(next[1]).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: { id: "flash" } },
    });
    expect(next[2]).toMatchObject({ type: "turn.started", turnId: second.turnId });
    expect(submissions).toEqual([
      { cwd, text: "Hello" },
      { cwd, text: "Hello", model: "flash", conversationId: ref.nativeSessionId },
    ]);
    const history = accepted(await reopened.readSnapshot());
    expect(new Set(history.turns.map((row) => row.nativeTurnRef.nativeTurnKey)).size).toBe(2);
    // CodexHost 0.53 compares serialized refs when reconciling a longer history.
    const persisted = nativeTurnRefSchema.parse(turn.nativeTurnRef);
    expect(JSON.stringify(history.turns[0]!.nativeTurnRef)).toBe(JSON.stringify(persisted));
    await adapter.close();
  });

  it("invalidates complete usage after a receipt-only turn until history is replayed", async () => {
    const { adapter, bridge } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const iterator = session.outputs[Symbol.asyncIterator]();
    for (const [index, complete] of [true, false, false].entries()) {
      bridge.wait = async (requestId) => ({
        requestId,
        text: "Hello",
        status: "succeeded",
        reply: "OK",
        ...(index === 1
          ? {}
          : { requests: [{ requestId: requestId + "/0", inputTokens: 10, outputTokens: 3 }] }),
      });
      accepted(
        await session.execute({ ...prompt, turnId: hostTurnIdSchema.parse("turn-" + index) }),
      );
      const live = await events(iterator);
      expect(live.filter((event) => event.type === "usage.history")).toEqual([
        ...(index === 0 ? [{ type: "usage.history", complete: true }] : []),
        { type: "usage.history", complete: false },
        ...(complete ? [{ type: "usage.history", complete: true }] : []),
      ]);
    }
    await adapter.close();
  });

  it("invalidates usage once for a busy App and restores it only from a current snapshot", async () => {
    const { adapter, bridge, ref } = desktop();
    const session = accepted(await adapter.open({ kind: "resume", nativeRef: ref, cwd }));
    const idle = bridge.history;
    const busy = Object.assign(new Error("App is active"), { code: "sessionBusy" });
    const retry = { ok: false, error: { code: busy.code, retryable: true } };
    const reading = Promise.withResolvers<DesktopTurn[]>();
    bridge.history = () => reading.promise;
    const staleIdle = session.readSnapshot();
    bridge.history = async () => {
      throw busy;
    };
    expect(await session.readSnapshot()).toMatchObject(retry);
    expect(await session.readSnapshot()).toMatchObject(retry);
    reading.resolve([]);
    expect.soft(await staleIdle).toMatchObject(retry);
    // Even unchanged usage can be confirmed again after the App settles.
    const late = Promise.withResolvers<DesktopTurn[]>();
    bridge.history = () => late.promise;
    const staleBusy = session.readSnapshot();
    bridge.history = idle;
    accepted(await session.readSnapshot());
    late.reject(busy);
    expect(await staleBusy).toMatchObject(retry);
    await adapter.close();
    const output = [];
    for await (const entry of session.outputs) if (entry.kind === "event") output.push(entry.event);
    expect(output).toEqual([
      { type: "usage.history", complete: true },
      { type: "usage.history", complete: false },
      { type: "usage.history", complete: true },
    ]);
  });

  it("meters only new requests on snapshot refresh and reconciles missing native usage", async () => {
    const { adapter, bridge, ref } = desktop();
    const metered = (requestId: string, outputTokens = 3): DesktopTurn => ({
      requestId,
      text: "hello",
      status: "succeeded",
      reply: "ok",
      requests: [{ requestId: requestId + "/0", inputTokens: 10, outputTokens }],
    });
    const previous = metered("previous");
    const history = [previous];
    bridge.history = async () => history;
    const answer = Promise.withResolvers<void>();
    bridge.wait = async (requestId) => {
      await answer.promise;
      const turn = metered(requestId);
      history.push(turn);
      return turn;
    };
    const session = accepted(await adapter.open({ kind: "resume", nativeRef: ref, cwd }));
    const iterator = session.outputs[Symbol.asyncIterator]();
    const early = Promise.withResolvers<DesktopTurn[]>();
    const late = Promise.withResolvers<DesktopTurn[]>();
    bridge.history = () => early.promise;
    const during = session.readSnapshot();
    bridge.history = () => late.promise;
    const after = session.readSnapshot();
    bridge.history = async () => history;
    accepted(await session.execute(prompt));
    const busy = { error: { code: "sessionBusy", retryable: true } };
    expect(await session.readSnapshot()).toMatchObject(busy);
    early.resolve([previous]);
    expect(await during).toMatchObject(busy);
    // The Host must see incomplete usage before a live request reports its tokens.
    for (const event of [
      { type: "usage.request", request: { requestId: "previous/0", historical: true } },
      { type: "usage.history", complete: true },
      { type: "turn.started" },
      { type: "usage.history", complete: false },
    ])
      expect((await iterator.next()).value).toMatchObject({ event });
    answer.resolve();
    expect((await events(iterator)).filter((event) => event.type === "usage.history")).toEqual([
      { type: "usage.history", complete: true },
    ]);
    late.resolve([previous]);
    expect(await after).toMatchObject(busy);
    const native = metered("native");
    history.push(native);
    expect(accepted(await session.readSnapshot()).turns).toHaveLength(3);
    accepted(await session.readSnapshot());
    history.push({ requestId: "late", text: "new", status: "succeeded", reply: "ok" });
    accepted(await session.readSnapshot());
    history[3] = metered("late");
    accepted(await session.readSnapshot());
    // The Host cannot replace a previously published request's token counts.
    history[3] = metered("late", 7);
    accepted(await session.readSnapshot());
    history[3] = metered("late");
    accepted(await session.readSnapshot());
    history.shift();
    accepted(await session.readSnapshot());
    await session.close();
    const usage: HostEvent[] = [];
    for (;;) {
      const entry = await iterator.next();
      if (entry.done) break;
      if (entry.value.kind === "event") usage.push(entry.value.event);
    }
    expect(usage).toMatchObject([
      { type: "usage.request", request: { requestId: "native/0", historical: true } },
      { type: "usage.history", complete: true },
      { type: "usage.history", complete: false },
      { type: "usage.request", request: { requestId: "late/0", historical: true } },
      { type: "usage.history", complete: true },
      { type: "usage.history", complete: false },
      { type: "usage.history", complete: true },
      { type: "usage.history", complete: false },
    ]);
    await adapter.close();
  });

  it("rejects unsupported operations, malformed input and unrelated identities before submission", async () => {
    const { adapter, ref, submissions } = desktop();
    const create = { kind: "create", cwd } as const;
    expect(
      await adapter.open({
        ...create,
        model: harnessModelRefSchema.parse({ id: "unknown-model" }),
      }),
    ).toMatchObject({
      error: { code: "unsupported" },
    });
    expect(
      await adapter.open({ ...create, executionPolicy: "unattended-full-access" }),
    ).toMatchObject({
      error: { code: "unsupported" },
    });
    const resume = { kind: "resume", cwd, nativeRef: ref } as const;
    expect(
      await adapter.open({
        ...resume,
        nativeRef: { ...ref, harnessId: harnessIdSchema.parse("antigravity") },
      }),
    ).toMatchObject({ error: { code: "invalidRequest" } });
    expect(await adapter.open({ ...resume, cwd: join(cwd, "other") })).toMatchObject({
      error: { code: "sessionNotFound" },
    });
    const session = accepted(await adapter.open(create));
    expect(await session.execute({ ...prompt, input: [] })).toMatchObject({
      error: { code: "invalidRequest" },
    });
    expect(
      await session.execute({ type: "model.select", model: { id: "unknown-model" } }),
    ).toMatchObject({
      error: { code: "unsupported" },
    });
    await adapter.close();
    const output = session.outputs[Symbol.asyncIterator]();
    expect((await output.next()).value).toMatchObject({
      event: { type: "usage.history", complete: true },
    });
    expect(await output.next()).toMatchObject({ done: true });
    expect(submissions).toEqual([]);
  });

  it("forwards a grouped Desktop question once and waits for the real turn result", async () => {
    const { adapter, pending, session, out, read, notify, question, replies } = await questioning();
    const ack = Promise.withResolvers<void>();
    notify({
      ...question,
      respond: async (response) => {
        await question.respond(response);
        return ack.promise;
      },
    });
    const interaction = await read();
    expect(interaction).toMatchObject({
      type: "question",
      turnId: prompt.turnId,
      questions: question.questions,
    });
    const { interactionId } = interaction;
    const command = { type: "interaction.respond", interactionId } as const;
    const invalid = { type: "question" as const, answers: { q1: ["Missing"] } };
    expect(await session.execute({ ...command, response: invalid })).toMatchObject({
      error: { code: "invalidRequest" },
    });
    const response = { type: "question" as const, answers: { q1: ["Blue"], q2: ["Cool"] } };
    const send = () => session.execute({ ...command, response });
    const first = send();
    expect(await send()).toMatchObject({ ok: false });
    ack.resolve();
    expect(accepted(await first)).toEqual({ accepted: true });
    expect(await send()).toMatchObject({ error: { code: "invalidState" } });
    expect(replies).toEqual([response]);
    expect(await session.execute(prompt)).toMatchObject({ error: { code: "sessionBusy" } });
    pending.resolve({ status: "succeeded", reply: "Done" });
    const turn = await events(out);
    expect(turn[0]).toEqual({
      type: "interaction.closed",
      turnId: prompt.turnId,
      interactionId,
      reason: "responded",
    });
    expect(turn.at(-1)).toMatchObject({ outcome: { status: "succeeded" } });
    await adapter.close();
  });

  it("retires failed and externally answered cards and rejects late replies", async () => {
    const { adapter, pending, session, out, read, notify, question, replies } = await questioning();
    const failure = Promise.withResolvers<void>();
    notify({ ...question, respond: () => failure.promise });
    const { interactionId } = await read();
    const response = { type: "question" as const, answers: {}, cancelled: true };
    const dismiss = (id: typeof interactionId) =>
      session.execute({ type: "interaction.respond", interactionId: id, response });
    const failed = dismiss(interactionId);
    failure.reject(Object.assign(new Error("Offline"), { code: "unavailable" }));
    expect(await failed).toMatchObject({ error: { code: "unavailable" } });
    expect((await out.next()).value).toMatchObject({
      event: { type: "interaction.closed", interactionId },
    });
    notify(question);
    const retry = await read();
    expect(await dismiss(interactionId)).toMatchObject({ error: { code: "invalidState" } });
    notify(undefined);
    expect((await out.next()).value).toMatchObject({
      event: { type: "interaction.closed", interactionId: retry.interactionId },
    });
    expect(await dismiss(retry.interactionId)).toMatchObject({ error: { code: "invalidState" } });
    notify({ ...question, stepIndex: 5 });
    const next = await read();
    accepted(await dismiss(next.interactionId));
    expect(replies).toEqual([response]);
    pending.resolve({ status: "succeeded", reply: "Done" });
    expect((await events(out))[0]).toMatchObject({
      type: "interaction.closed",
      reason: "cancelled",
    });
    await adapter.close();
  });

  it("preserves an answer submitted during a refused stop", async () => {
    const { adapter, bridge, pending, session, read, notify, question, replies } =
      await questioning();
    notify(question);
    const { interactionId } = await read();
    const veto = Promise.withResolvers<void>();
    bridge.cancel = () => veto.promise;
    const cancel = session.execute({ type: "turn.cancel", turnId: prompt.turnId });
    const response = { type: "question" as const, answers: { q1: ["Blue"] } };
    const reply = session.execute({ type: "interaction.respond", interactionId, response });
    expect(replies).toEqual([]);
    veto.reject(new Error("Refused"));
    expect(await cancel).toMatchObject({ ok: false });
    expect(accepted(await reply)).toEqual({ accepted: true });
    expect(replies).toEqual([response]);
    pending.resolve({ status: "succeeded", reply: "Done" });
    await adapter.close();
  });

  it.each(["cancel", "close"] as const)(
    "closes an unanswered card before %s ends a turn",
    async (action) => {
      const { adapter, pending, session, out, read, notify, question, replies } =
        await questioning();
      notify(question);
      const { interactionId } = await read();
      if (action === "cancel") {
        accepted(await session.execute({ type: "turn.cancel", turnId: prompt.turnId }));
      } else await session.close();
      expect(
        await session.execute({
          type: "interaction.respond",
          interactionId,
          response: { type: "question", answers: { q1: ["Blue"] } },
        }),
      ).toMatchObject({ error: { code: "invalidState" } });
      pending.resolve({ status: "cancelled", reply: "" });
      const turn = await events(out);
      expect(turn).toMatchObject([
        { type: "interaction.closed", interactionId, reason: "cancelled" },
        {
          type: "turn.completed",
          outcome: { status: action === "cancel" ? "cancelled" : "failed" },
        },
      ]);
      expect(replies).toEqual([]);
      await adapter.close();
    },
  );

  it("targets only the active turn, retries a refused cancel and waits for native confirmation", async () => {
    const { adapter, bridge, pending } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const out = session.outputs[Symbol.asyncIterator]();
    const cancel = { type: "turn.cancel", turnId: prompt.turnId } as const;
    const sent: string[] = [];
    bridge.cancel = async (id) => {
      sent.push(id);
      if (sent.length === 1) throw new Error("cancel refused");
    };
    accepted(await session.execute(prompt));
    expect(
      await session.execute({ ...cancel, turnId: hostTurnIdSchema.parse("stale") }),
    ).toMatchObject({ error: { code: "invalidState" } });
    expect(await session.execute(cancel)).toMatchObject({ error: { code: "nativeFailure" } });
    const interrupt = bridge.cancel;
    bridge.cancel = () => {
      throw new Error("transport closed");
    };
    expect(await session.execute(cancel)).toMatchObject({ error: { code: "nativeFailure" } });
    bridge.cancel = interrupt;
    const both = await Promise.all([session.execute(cancel), session.execute(cancel)]);
    for (const result of both) expect(accepted(result)).toEqual({ cancellationRequested: true });
    accepted(await session.execute(cancel));
    expect(await session.execute(prompt)).toMatchObject({ error: { code: "sessionBusy" } });
    pending.resolve({ status: "cancelled", reply: "" });
    const turn = await events(out);
    expect(turn.at(-1)).toMatchObject({ outcome: { status: "cancelled" } });
    const key = accepted(await session.readSnapshot()).turns[0]!.nativeTurnRef.nativeTurnKey;
    expect(sent).toEqual([key, key]);
    expect(await session.execute(cancel)).toMatchObject({ error: { code: "invalidState" } });
    await adapter.close();
    expect(await out.next()).toMatchObject({ done: true });
  });

  it("keeps native cancellation durable and a receipt read error temporary", async () => {
    const { adapter, bridge, pending, ref } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const iterator = session.outputs[Symbol.asyncIterator]();
    accepted(await session.execute(prompt));
    pending.resolve({
      status: "cancelled",
      reply: "",
      requests: [{ requestId: "first/0", inputTokens: 10, outputTokens: 2 }],
    });
    const cancelled = await events(iterator);
    expect(cancelled.at(-2)).toEqual({ type: "usage.history", complete: true });
    expect(cancelled.at(-1)).not.toHaveProperty("ephemeral");
    expect(cancelled.at(-1)).toMatchObject({ outcome: { status: "cancelled" } });
    let acceptedId: string | undefined;
    bridge.wait = async (id) => {
      acceptedId = id;
      throw Object.assign(new Error("Bearer PRIVATE"), { code: "EPERM" });
    };
    accepted(await session.execute({ ...prompt, turnId: hostTurnIdSchema.parse("retry") }));
    const failed = await events(iterator);
    expect(failed.at(-2)).toEqual({ type: "usage.history", complete: false });
    expect(failed.at(-1)).toMatchObject({
      ephemeral: true,
      nativeTurnRef: { nativeTurnKey: acceptedId },
      outcome: { status: "failed", error: { message: "Bearer [redacted]" } },
    });
    accepted(await session.readSnapshot());
    const history = await bridge.history(ref.nativeSessionId, cwd);
    history.push({
      requestId: acceptedId!,
      status: "succeeded",
      text: "Hello",
      reply: "late",
      requests: [{ requestId: acceptedId + "/0", inputTokens: 12, outputTokens: 4 }],
    });
    expect(accepted(await session.readSnapshot()).turns.at(-1)).toMatchObject({
      nativeTurnRef: { nativeTurnKey: acceptedId },
      outcome: { status: "succeeded" },
      items: [{ item: { text: "late" } }],
    });
    await adapter.close();
    expect((await iterator.next()).value).toMatchObject({
      event: { type: "usage.request", request: { requestId: acceptedId + "/0", historical: true } },
    });
    expect((await iterator.next()).value).toMatchObject({
      event: { type: "usage.history", complete: true },
    });
    expect(await iterator.next()).toMatchObject({ done: true });
  });

  it("preserves a failed native receipt across replay", async () => {
    const { adapter, pending } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    accepted(await session.execute(prompt));
    pending.resolve({ status: "failed", reply: "" });
    const output = await events(session.outputs[Symbol.asyncIterator]());
    const turn = accepted(await session.readSnapshot()).turns[0]!;
    expect(output.at(-1)).not.toHaveProperty("ephemeral");
    expect(output.at(-1)).toMatchObject({
      nativeTurnRef: turn.nativeTurnRef,
      outcome: { status: "failed" },
    });
    expect(turn.outcome.status).toBe("failed");
    await adapter.close();
  });

  it("does not persist a local wait timeout over a later successful native turn", async () => {
    const { adapter, bridge, ref } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    const iterator = session.outputs[Symbol.asyncIterator]();
    const requestId = randomUUID();
    const dispatch = bridge.start;
    bridge.start = async () => ({ conversationId: ref.nativeSessionId, requestId });
    bridge.wait = async () => {
      throw Object.assign(new Error("Local wait timed out"), {
        code: "unavailable",
        waitExpired: true,
      });
    };
    accepted(await session.execute(prompt));
    expect((await events(iterator)).at(-1)).toMatchObject({
      type: "turn.completed",
      ephemeral: true,
      nativeTurnRef: { nativeTurnKey: requestId },
      outcome: { status: "failed", error: { code: "unavailable" } },
    });
    const later = { ...prompt, turnId: hostTurnIdSchema.parse("after-timeout") };
    bridge.start = dispatch;
    // A stale but readable snapshot can lag behind the native acceptance.
    expect(await session.execute(later)).toMatchObject({
      error: { code: "sessionBusy", retryable: true },
    });
    (await bridge.history(ref.nativeSessionId, cwd)).push({
      requestId,
      status: "succeeded",
      reply: "late",
      text: "Hello",
    });
    expect(accepted(await session.readSnapshot()).turns).toMatchObject([
      { outcome: { status: "succeeded" }, items: [{ item: { text: "late" } }] },
    ]);
    expect(accepted(await session.execute(later))).toEqual({ turnId: later.turnId });
    await adapter.close();
  });

  it("ends the stream once on close and restores a late native reply on resume", async () => {
    const { adapter, bridge, pending, ref } = desktop();
    const session = accepted(await adapter.open({ kind: "create", cwd }));
    accepted(await session.execute(prompt));
    await Promise.all([adapter.close(), session.close()]);
    pending.resolve({ status: "succeeded", reply: "late" });
    const iterator = session.outputs[Symbol.asyncIterator]();
    const output = await events(iterator);
    expect(output).toMatchObject([
      { type: "usage.history", complete: true },
      { type: "turn.started" },
      { type: "session.state.changed", state: { nativeRef: ref } },
      { type: "usage.history", complete: false },
      {
        type: "turn.completed",
        turnId: prompt.turnId,
        ephemeral: true,
        outcome: { status: "failed", error: { code: "invalidState" } },
      },
    ]);
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(await session.execute(prompt)).toMatchObject({ error: { code: "invalidState" } });
    const restarted = new DesktopAdapter(context, async () => bridge);
    const resumed = accepted(await restarted.open({ kind: "resume", cwd, nativeRef: ref }));
    const turns = accepted(await resumed.readSnapshot()).turns;
    expect(turns).toMatchObject([
      { outcome: { status: "succeeded" }, items: [{ item: { text: "late" } }] },
    ]);
    expect(output.at(-1)).toMatchObject({ nativeTurnRef: turns[0]!.nativeTurnRef });
    await restarted.close();
  });
});
