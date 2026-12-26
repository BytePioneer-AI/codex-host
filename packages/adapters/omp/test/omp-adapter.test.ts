import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HarnessOutput, HostEvent, HostUsage } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  type HarnessThinkingOptionId,
  type HostTurnId,
} from "@codexhost/shared-contracts";

import { OmpAccountCredits } from "../src/omp-account-credits.js";
import {
  OmpAdapter,
  type OmpAdapterDependencies,
  type OmpTurnTransport,
} from "../src/omp-adapter.js";
import type {
  OmpCompactResult,
  OmpInteractionResponse,
  OmpRpcSessionOptions,
  OmpSessionHistory,
  OmpSessionState,
  OmpSubagentMessagesResult,
  OmpTurnEvent,
  OmpTurnResult,
} from "../src/omp-rpc-session.js";
import { OmpRpcFaultError } from "../src/omp-rpc-session.js";
import {
  encodeOmpModelRef,
  type OmpNativeModel,
  type OmpNativeModelRef,
} from "../src/omp-model-catalog.js";
import { readOmpSessionHistory } from "../src/omp-session-file.js";

class FakeOmpTransport implements OmpTurnTransport {
  state: OmpSessionState = {
    sessionId: "omp-parent",
    sessionFile: "/synthetic/omp-parent.jsonl",
    provider: "synthetic",
    modelId: "model",
    thinkingLevel: harnessThinkingOptionIdSchema.parse("high"),
    contextUsage: null,
    availableThinkingLevels: [harnessThinkingOptionIdSchema.parse("high")],
  };
  readonly stderrTail = "";
  speedAvailable = true;
  history: OmpSessionHistory = { entries: [], leafId: null };
  onEvent: ((event: OmpTurnEvent) => void) | null = null;
  onSubagentEvent: ((event: OmpTurnEvent) => void) | null = null;
  readonly respondToInteraction = vi.fn(async (response: OmpInteractionResponse) => {
    this.onEvent?.({
      type: "interaction.closed",
      requestId: response.requestId,
      reason: "cancelled" in response ? "cancelled" : "responded",
    });
  });
  autoCompleteTurn = true;
  #resolveTurn: ((result: OmpTurnResult) => void) | null = null;

  async start(): Promise<void> {}

  async getAvailableModels(): Promise<OmpNativeModel[]> {
    return [{ provider: "synthetic", id: "model", reasoning: true }];
  }

  async getAvailableThinkingLevels(): Promise<HarnessThinkingOptionId[] | null> {
    return [harnessThinkingOptionIdSchema.parse("high")];
  }

  async getEntries(): Promise<OmpSessionHistory> {
    return structuredClone(this.history);
  }

  async getSubagentMessages(): Promise<OmpSubagentMessagesResult> {
    return {
      sessionFile: "/synthetic/subagent.jsonl",
      fromByte: 0,
      nextByte: 256,
      reset: false,
      entries: [
        {
          id: "subagent-user-1",
          parentId: null,
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "Inspect the repository" }],
          },
        },
        {
          id: "subagent-assistant-1",
          parentId: "subagent-user-1",
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "I inspected it." }],
            stopReason: "stop",
          },
        },
      ],
      messages: [],
    };
  }

  async getSessionUsage(): Promise<HostUsage | null> {
    return null;
  }

  async fork(entryId: string): Promise<OmpSessionState> {
    void entryId;
    return this.state;
  }

  async verifySessionCwd(): Promise<void> {}

  async selectModel({ provider, id }: OmpNativeModelRef): Promise<OmpSessionState> {
    delete this.state.serviceTier;
    this.state = { ...this.state, provider, modelId: id };
    return this.state;
  }

  async selectSpeed(
    tier: NonNullable<OmpSessionState["serviceTier"]> | null,
  ): Promise<OmpSessionState> {
    if (tier) this.state.serviceTier = tier;
    else delete this.state.serviceTier;
    return this.state;
  }

  async selectThinkingOption(): Promise<OmpSessionState> {
    return this.state;
  }

  async compact(): Promise<OmpCompactResult> {
    return { outcome: "succeeded" };
  }

  event(event: OmpTurnEvent): void {
    this.onEvent?.(event);
  }

  succeed(text: string): void {
    this.history = {
      entries: [
        {
          id: "user-1",
          parentId: null,
          type: "message",
          message: { role: "user", content: [{ type: "text", text: "edit" }] },
        },
        {
          id: "assistant-1",
          parentId: "user-1",
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text }],
            stopReason: "stop",
          },
        },
      ],
      leafId: "assistant-1",
    };
    this.#resolveTurn?.({ text, cancelled: false, agentInvoked: true });
  }

  completeWithoutHistory(result: OmpTurnResult): void {
    if (result.text) {
      this.event({ type: "text.delta", messageId: "prompt-request-1", delta: result.text });
    }
    this.#resolveTurn?.(result);
  }

  runTurn(_text: string, onEvent: (event: OmpTurnEvent) => void): Promise<OmpTurnResult> {
    this.onEvent = onEvent;
    return new Promise((resolve) => {
      this.#resolveTurn = resolve;
      if (!this.autoCompleteTurn) return;
      queueMicrotask(() => {
        onEvent({
          type: "subagent.started",
          callId: "tool-1",
          nativeSubagentId: "subagent-1",
          description: "Inspect the repository",
          role: "task",
          background: false,
        });
        onEvent({
          type: "subagent.updated",
          callId: "tool-1",
          nativeSubagentId: "subagent-1",
          status: "running",
        });
        onEvent({
          type: "subagent.completed",
          callId: "tool-1",
          nativeSubagentId: "subagent-1",
          isError: false,
          resultSummary: "done",
        });
        this.history = {
          entries: [
            {
              id: "user-1",
              parentId: null,
              type: "message",
              message: { role: "user", content: [{ type: "text", text: "delegate" }] },
            },
            {
              id: "assistant-1",
              parentId: "user-1",
              type: "message",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "done" }],
                stopReason: "stop",
              },
            },
          ],
          leafId: "assistant-1",
        };
        this.#resolveTurn?.({ text: "done", cancelled: false, agentInvoked: true });
      });
    });
  }

  readonly steer = vi.fn(async () => undefined);

  async abort(): Promise<void> {
    this.#resolveTurn?.({ text: "", cancelled: true, agentInvoked: true });
  }

  async close(): Promise<void> {}
}

class RestartableOmpTransport extends FakeOmpTransport {
  closed = false;
  startError: Error | null = null;

  override async start(): Promise<void> {
    if (this.startError) throw this.startError;
  }

  override async close(): Promise<void> {
    this.closed = true;
  }
}

function historyTurn(input: {
  assistantId: string;
  parentId: string | null;
  text: string;
  userId: string;
}): OmpSessionHistory["entries"] {
  return [
    {
      id: input.userId,
      parentId: input.parentId,
      type: "message",
      message: { role: "user", content: [{ type: "text", text: input.text }] },
    },
    {
      id: input.assistantId,
      parentId: input.userId,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `${input.text} response` }],
        stopReason: "stop",
      },
    },
  ];
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

const codexModel = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  id: "gpt",
  reasoning: true,
  serviceTiers: ["priority"],
};

const fastModel = encodeOmpModelRef({ ...codexModel, serviceTier: "priority" });
const apiModel = { ...codexModel, provider: "openai" };

async function journalDirectory() {
  const directory = path.join(tmpdir(), `codexhost-omp-speed-${randomUUID()}`);
  await mkdir(directory);
  temporaryDirectories.push(directory);
  return directory;
}

function nativeRef(transport: FakeOmpTransport) {
  return nativeSessionRefSchema.parse({
    formatVersion: 1,
    harnessId: "omp",
    nativeSessionId: transport.state.sessionId,
    locator: { sessionFile: transport.state.sessionFile },
  });
}

function codexTransport(directory: string, sessionId: string, fast = false) {
  const transport = new FakeOmpTransport();
  transport.state = {
    ...transport.state,
    provider: codexModel.provider,
    modelId: codexModel.id,
    sessionId,
    sessionFile: path.join(directory, `${sessionId}.jsonl`),
    fastModeEnabled: fast,
  };
  vi.spyOn(transport, "getAvailableModels").mockResolvedValue([codexModel, apiModel]);
  return transport;
}

describe("OMP Adapter Model speed", () => {
  it("applies an explicit create speed and changes only speed for the same Model", async () => {
    const transport = new FakeOmpTransport();
    transport.state = { ...transport.state, provider: codexModel.provider, modelId: codexModel.id };
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue([codexModel]);
    const setModel = vi.spyOn(transport, "selectModel");
    const setThinking = vi.spyOn(transport, "selectThinkingOption");
    const setSpeed = vi.spyOn(transport, "selectSpeed");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const fast = encodeOmpModelRef({ ...codexModel, serviceTier: "priority" });
    transport.state.fastModeEnabled = true;
    const standard = encodeOmpModelRef(codexModel);
    try {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic", model: fast });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      await expect(session.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { state: { effectiveModel: fast } },
      });
      for (const model of [standard, fast]) {
        await expect(session.execute({ type: "model.select", model })).resolves.toMatchObject({
          ok: true,
        });
        const snapshot = await session.readSnapshot();
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        expect(snapshot.value.state?.effectiveModel).toEqual(model);
        expect(snapshot.value.state?.effectiveThinkingOptionId).toBe("high");
      }
      expect(setSpeed.mock.calls).toEqual([["priority"], [null], ["priority"]]);
      expect(setModel).not.toHaveBeenCalled();
      expect(setThinking).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.each(["rejected", "unconfirmed"])(
    "restores the previous Model without publishing an intermediate selection when speed is %s",
    async (outcome) => {
      const transport = new FakeOmpTransport();
      vi.spyOn(transport, "getAvailableModels").mockResolvedValue([
        { provider: "synthetic", id: "model", reasoning: true },
        codexModel,
      ]);
      const setSpeed = vi.spyOn(transport, "selectSpeed");
      if (outcome === "rejected") setSpeed.mockRejectedValue(new Error("Speed unavailable"));
      else setSpeed.mockImplementation(async () => transport.state);
      const adapter = new OmpAdapter({}, { createTransport: () => transport });
      try {
        const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
        if (!opened.ok) throw new Error(opened.error.message);
        const initial = await opened.value.readSnapshot();
        if (!initial.ok) throw new Error(initial.error.message);
        const observed = outputs(opened.value);
        const fast = encodeOmpModelRef({ ...codexModel, serviceTier: "priority" });
        await expect(
          opened.value.execute({ type: "model.select", model: fast }),
        ).resolves.toMatchObject({ ok: false, error: { code: "nativeFailure" } });
        const snapshot = await opened.value.readSnapshot();
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        expect(snapshot.value.state).toEqual(initial.value.state);
        expect(transport.state.provider).toBe("synthetic");
        expect(observed).not.toContainEqual(
          expect.objectContaining({
            event: expect.objectContaining({
              state: expect.objectContaining({ effectiveModel: encodeOmpModelRef(codexModel) }),
            }),
          }),
        );
      } finally {
        await adapter.close();
      }
    },
  );

  it("rejects a third tier for explicit selections but ignores it in a stale resume hint", async () => {
    const transport = new FakeOmpTransport();
    const createTransport = vi.fn(() => transport);
    const adapter = new OmpAdapter({}, { createTransport });
    const invalid = harnessModelRefSchema.parse({ id: fastModel.id, serviceTier: "ultrafast" });
    try {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic", model: fastModel });
      if (!opened.ok) throw new Error(opened.error.message);
      const error = { ok: false, error: { code: "invalidRequest" } };
      await expect(
        opened.value.execute({ type: "model.select", model: invalid }),
      ).resolves.toMatchObject(error);
      await expect(
        adapter.open({ kind: "create", cwd: "/synthetic", model: invalid }),
      ).resolves.toMatchObject(error);
      expect(createTransport).not.toHaveBeenCalled();
      await expect(
        adapter.open({
          kind: "resume",
          cwd: "/synthetic",
          nativeRef: nativeRef(transport),
          model: invalid,
        }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await adapter.close();
    }
  });

  it("returns one confirmed choice before the journal exists, then publishes its first durable turn", async () => {
    const directory = await journalDirectory();
    const transport = codexTransport(directory, "initial");
    transport.autoCompleteTurn = false;
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const gate = Promise.withResolvers<void>();
    const setSpeed = transport.selectSpeed.bind(transport);
    vi.spyOn(transport, "selectSpeed").mockImplementation(async (tier) => {
      await gate.promise;
      return setSpeed(tier);
    });
    const observed = vi.spyOn(transport, "getEntries");
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: directory,
        model: encodeOmpModelRef(codexModel),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      const stream = outputs(opened.value);
      const select = opened.value.execute({ type: "model.select", model: fastModel });
      const turn = {
        type: "turn.start" as const,
        turnId: "first" as HostTurnId,
        input: [{ type: "text" as const, text: "hello" }],
      };
      await expect(opened.value.execute(turn)).resolves.toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });
      expect(
        stream.filter((o) => o.kind === "event" && o.event.type === "session.state.changed"),
      ).toEqual([]);
      gate.resolve();
      await expect(select).resolves.toMatchObject({ ok: true });
      const states = () =>
        stream.flatMap((o) =>
          o.kind === "event" && o.event.type === "session.state.changed" ? [o.event.state] : [],
        );
      expect(states()).toEqual([expect.objectContaining({ effectiveModel: fastModel })]);
      expect(states()[0]).not.toHaveProperty("nativeRef");
      expect(observed).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
      await expect(opened.value.execute(turn)).resolves.toMatchObject({ ok: true });
      const header = JSON.stringify({ type: "session", id: "initial", cwd: directory });
      await writeFile(transport.state.sessionFile!, header);
      transport.event({ type: "agent.started" });
      await vi.waitFor(() => expect(states().at(-1)?.nativeRef?.nativeSessionId).toBe("initial"));
      expect(stream.some((o) => o.kind === "event" && o.event.type === "turn.completed")).toBe(
        false,
      );
      expect(await readFile(transport.state.sessionFile!, "utf8")).toBe(header);
      transport.succeed("done");
      await vi.waitFor(() =>
        expect(stream).toContainEqual(
          expect.objectContaining({
            event: expect.objectContaining({
              type: "turn.completed",
              outcome: expect.objectContaining({ status: "succeeded" }),
            }),
          }),
        ),
      );
      expect(observed).toHaveBeenCalledTimes(1);
      expect(states().at(-1)?.nativeRef?.nativeSessionId).toBe("initial");
    } finally {
      gate.resolve();
      await adapter.close();
    }
  });

  it("faults instead of accepting more user work if a partial selection cannot be rolled back", async () => {
    const transport = new FakeOmpTransport();
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue([
      codexModel,
      { provider: "synthetic", id: "model", reasoning: true },
    ]);
    vi.spyOn(transport, "selectSpeed").mockRejectedValue(new Error("Fast refused"));
    const select = transport.selectModel.bind(transport);
    vi.spyOn(transport, "selectModel").mockImplementation(async (model) => {
      if (model.provider === "synthetic") throw new Error("rollback refused");
      return select(model);
    });
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      await opened.value.readSnapshot();
      await expect(
        opened.value.execute({ type: "model.select", model: fastModel }),
      ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
      await expect(
        opened.value.execute({
          type: "turn.start",
          turnId: "blocked" as HostTurnId,
          input: [{ type: "text", text: "go" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    } finally {
      await adapter.close();
    }
  });

  it.each([
    { owned: true, scoped: true, matchingHint: true, capable: true, restored: true },
    { owned: false, scoped: true, matchingHint: true, capable: true, restored: false },
    { owned: true, scoped: false, matchingHint: true, capable: true, restored: false },
    { owned: true, scoped: true, matchingHint: false, capable: true, restored: false },
    { owned: true, scoped: true, matchingHint: true, capable: false, restored: false },
  ])(
    "only restores an explicit, applicable speed for the same Host mapping: %o",
    async ({ owned, scoped, matchingHint, capable, restored }) => {
      const directory = await journalDirectory();
      const source = codexTransport(directory, "source", true);
      const resumed = codexTransport(directory, "source", true);
      const second = codexTransport(directory, "separate", true);
      const factory = vi
        .fn()
        .mockReturnValueOnce(source)
        .mockReturnValueOnce(second)
        .mockReturnValueOnce(resumed);
      const adapter = new OmpAdapter({}, { createTransport: factory });
      try {
        const opened = await adapter.open({
          kind: "create",
          cwd: directory,
          ...(owned ? { model: fastModel } : {}),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const events = opened.value.outputs[Symbol.asyncIterator]();
        await opened.value.execute({
          type: "turn.start",
          turnId: "establish" as HostTurnId,
          input: [{ type: "text", text: "hi" }],
        });
        const completed = await nextTurnEvents(events);
        const state = completed
          .flatMap((event) => (event.type === "session.state.changed" ? [event.state] : []))
          .at(-1);
        if (!state?.nativeRef) throw new Error("Missing durable reference");
        await opened.value.close();
        const independent = await adapter.open({ kind: "create", cwd: directory });
        if (!independent.ok) throw new Error(independent.error.message);
        await independent.value.readSnapshot();
        const speed = vi.spyOn(resumed, "selectSpeed");
        resumed.speedAvailable = capable;
        const reopened = await adapter.open({
          kind: "resume",
          cwd: directory,
          nativeRef: scoped ? state.nativeRef : nativeRef(source),
          model: matchingHint ? fastModel : encodeOmpModelRef(codexModel),
        });
        if (!reopened.ok) throw new Error(reopened.error.message);
        expect(reopened.value.initialState.effectiveModel).toEqual(
          restored ? fastModel : encodeOmpModelRef(codexModel),
        );
        await expect(
          reopened.value.execute({ type: "model.select", model: encodeOmpModelRef(apiModel) }),
        ).resolves.toMatchObject({ ok: true });
        expect(resumed.state.fastModeEnabled).toBe(true);
        expect(resumed.state.serviceTier).toBeUndefined();
        expect(second.state.fastModeEnabled).toBe(true);
        expect(speed.mock.calls).toEqual(restored ? [["priority"]] : []);
      } finally {
        await adapter.close();
      }
    },
  );

  it("ignores corrupt preference metadata without changing the native session", async () => {
    const directory = await journalDirectory();
    const first = codexTransport(directory, "session", true);
    const second = codexTransport(directory, "session", true);
    const adapter = new OmpAdapter(
      {},
      { createTransport: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second) },
    );
    try {
      const opened = await adapter.open({
        kind: "resume",
        cwd: directory,
        nativeRef: nativeRef(first),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(
        opened.value.execute({ type: "model.select", model: fastModel }),
      ).resolves.toMatchObject({ ok: true });
      const ref = opened.value.initialState.nativeRef!;
      await opened.value.close();
      const [record] = await readdir(directory);
      await writeFile(path.join(directory, record!), "{");
      const resumed = await adapter.open({
        kind: "resume",
        cwd: directory,
        nativeRef: ref,
        model: fastModel,
      });
      if (!resumed.ok) throw new Error(resumed.error.message);
      expect(resumed.value.initialState.effectiveModel).toEqual(encodeOmpModelRef(codexModel));
      expect(second.state.serviceTier).toBeUndefined();
      expect(second.state.fastModeEnabled).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it("confirms the next turn's speed during generation without changing the active model or native speed", async () => {
    const directory = await journalDirectory();
    const transport = codexTransport(directory, "guarded", true);
    transport.autoCompleteTurn = false;
    const speed = vi.spyOn(transport, "selectSpeed");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({ kind: "create", cwd: directory });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      const stream = outputs(session);
      const turnEvent = (type: "turn.started" | "turn.completed") =>
        stream.find((o) => o.kind === "event" && o.event.type === type);
      const standard = encodeOmpModelRef(codexModel);
      await expect(
        session.execute({ type: "model.select", model: encodeOmpModelRef(codexModel) }),
      ).resolves.toMatchObject({ ok: true });
      expect(speed).not.toHaveBeenCalled();
      await session.execute({ type: "model.select", model: fastModel });
      await session.execute({
        type: "turn.start",
        turnId: "busy" as HostTurnId,
        input: [{ type: "text", text: "go" }],
      });
      transport.event({ type: "agent.started" });
      await expect(
        session.execute({ type: "model.select", model: encodeOmpModelRef(apiModel) }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
      await vi.waitFor(() => expect(turnEvent("turn.started")).toBeDefined());
      for (const model of [standard, fastModel, standard]) {
        const start = stream.length;
        await expect(session.execute({ type: "model.select", model })).resolves.toMatchObject({
          ok: true,
        });
        await vi.waitFor(() =>
          expect(
            stream
              .slice(start)
              .flatMap((o) =>
                o.kind === "event" && o.event.type === "session.state.changed"
                  ? [o.event.state.effectiveModel]
                  : [],
              ),
          ).toContainEqual(model),
        );
      }
      expect(turnEvent("turn.completed")).toBeUndefined();
      transport.succeed("done");
      await vi.waitFor(() =>
        expect(turnEvent("turn.completed")).toMatchObject({
          kind: "event",
          event: { type: "turn.completed", outcome: { status: "succeeded" } },
        }),
      );
      expect(transport.state.fastModeEnabled).toBe(true);
      expect(transport.state.provider).toBe("openai-codex");
      expect(speed.mock.calls).toEqual([["priority"], [null], ["priority"], [null]]);
    } finally {
      await adapter.close();
    }
  });

  it("does not switch back or fault the turn when the native route changes during a Fast click", async () => {
    const directory = await journalDirectory();
    const transport = codexTransport(directory, "route-drift");
    transport.autoCompleteTurn = false;
    const setModel = vi.spyOn(transport, "selectModel");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({ kind: "create", cwd: directory });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      const events = session.outputs[Symbol.asyncIterator]();
      await session.execute({
        type: "turn.start",
        turnId: "routed" as HostTurnId,
        input: [{ type: "text", text: "go" }],
      });
      vi.spyOn(transport, "selectSpeed").mockImplementationOnce(async () => {
        transport.state = { ...transport.state, provider: apiModel.provider };
        throw new Error("Omp Fast selection target changed");
      });
      await expect(
        session.execute({ type: "model.select", model: fastModel }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "nativeFailure" },
      });
      transport.succeed("done");
      const completed = await nextTurnEvents(events);
      expect(completed.at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
      expect(await session.readSnapshot()).toMatchObject({
        ok: true,
        value: { state: { effectiveModel: encodeOmpModelRef(apiModel) } },
      });
      expect(setModel).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.each([true, false])(
    "keeps unmanaged native Fast/Ultra distinct from ordinary priority (agent invoked: %s)",
    async (agentInvoked) => {
      const directory = await journalDirectory();
      const transport = codexTransport(directory, "observed");
      transport.autoCompleteTurn = false;
      const adapter = new OmpAdapter({}, { createTransport: () => transport });
      try {
        const opened = await adapter.open({ kind: "create", cwd: directory });
        if (!opened.ok) throw new Error(opened.error.message);
        const events = opened.value.outputs[Symbol.asyncIterator]();
        await opened.value.execute({
          type: "turn.start",
          turnId: "command" as HostTurnId,
          input: [{ type: "text", text: agentInvoked ? "work" : "/fast on" }],
        });
        transport.state.fastModeEnabled = true;
        if (agentInvoked) transport.succeed("done");
        else transport.completeWithoutHistory({ text: "done", cancelled: false, agentInvoked });
        const sequence = await nextTurnEvents(events);
        const state = sequence
          .flatMap((e) => (e.type === "session.state.changed" ? [e.state] : []))
          .at(-1);
        expect(state?.effectiveModel).toEqual(encodeOmpModelRef(codexModel));
        expect(!!state?.nativeRef).toBe(agentInvoked);
        const speed = vi.spyOn(transport, "selectSpeed");
        await opened.value.execute({ type: "model.select", model: encodeOmpModelRef(apiModel) });
        expect(speed).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    },
  );

  it("does not resurrect a revoked overlay on a cold resume with a stale Fast hint", async () => {
    const directory = await journalDirectory();
    const source = codexTransport(directory, "inactive");
    source.autoCompleteTurn = false;
    const resumed = codexTransport(directory, "inactive", true);
    const adapter = new OmpAdapter(
      {},
      { createTransport: vi.fn().mockReturnValueOnce(source).mockReturnValueOnce(resumed) },
    );
    try {
      const opened = await adapter.open({ kind: "create", cwd: directory, model: fastModel });
      if (!opened.ok) throw new Error(opened.error.message);
      const events = opened.value.outputs[Symbol.asyncIterator]();
      await opened.value.execute({
        type: "turn.start",
        turnId: "inactive" as HostTurnId,
        input: [{ type: "text", text: "work" }],
      });
      delete source.state.serviceTier;
      source.succeed("done");
      const sequence = await nextTurnEvents(events);
      const state = sequence
        .flatMap((event) => (event.type === "session.state.changed" ? [event.state] : []))
        .at(-1);
      if (!state?.nativeRef || !state.effectiveModel)
        throw new Error("Missing confirmed inactive state");
      expect(state.effectiveModel).toEqual(encodeOmpModelRef(codexModel));
      await opened.value.close();
      const speed = vi.spyOn(resumed, "selectSpeed");
      const restored = await adapter.open({
        kind: "resume",
        cwd: directory,
        nativeRef: state.nativeRef,
        model: fastModel,
      });
      if (!restored.ok) throw new Error(restored.error.message);
      expect(speed).not.toHaveBeenCalled();
      expect(restored.value.initialState.effectiveModel).toEqual(state.effectiveModel);
      await expect(
        restored.value.execute({ type: "model.select", model: encodeOmpModelRef(apiModel) }),
      ).resolves.toMatchObject({ ok: true });
      expect(speed).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("leaves the native Model and speed alone on resume with a hint for another Model", async () => {
    const directory = await journalDirectory();
    const transport = codexTransport(directory, "different", true);
    const model = vi.spyOn(transport, "selectModel");
    const speed = vi.spyOn(transport, "selectSpeed");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const reopened = await adapter.open({
        kind: "resume",
        cwd: directory,
        nativeRef: nativeRef(transport),
        model: encodeOmpModelRef(apiModel),
      });
      if (!reopened.ok) throw new Error(reopened.error.message);
      expect(reopened.value.initialState.effectiveModel).toEqual(encodeOmpModelRef(codexModel));
      expect(model).not.toHaveBeenCalled();
      expect(speed).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.each([
    { text: "/ultrafast:on", release: true, cancelled: true },
    { text: "/fast status", release: false, cancelled: false },
  ])(
    "restores only a still-confirmed Fast choice after $text",
    async ({ text, release, cancelled }) => {
      const directory = await journalDirectory();
      const transport = codexTransport(directory, "command-owner");
      transport.autoCompleteTurn = false;
      const reopened = codexTransport(directory, "command-owner", true);
      const adapter = new OmpAdapter(
        {},
        { createTransport: vi.fn().mockReturnValueOnce(transport).mockReturnValueOnce(reopened) },
      );
      try {
        const opened = await adapter.open({
          kind: "resume",
          cwd: directory,
          nativeRef: nativeRef(transport),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const ref = opened.value.initialState.nativeRef!;
        await expect(
          opened.value.execute({ type: "model.select", model: fastModel }),
        ).resolves.toMatchObject({ ok: true });
        const events = opened.value.outputs[Symbol.asyncIterator]();
        await opened.value.execute({
          type: "turn.start",
          turnId: "command" as HostTurnId,
          input: [{ type: "text", text }],
        });
        if (release) delete transport.state.serviceTier;
        transport.completeWithoutHistory({ text: "", cancelled, agentInvoked: false });
        await nextTurnEvents(events);
        await opened.value.close();
        await expect(
          adapter.open({ kind: "resume", cwd: directory, nativeRef: ref, model: fastModel }),
        ).resolves.toMatchObject({ ok: true });
        expect(reopened.state.serviceTier).toBe(release ? undefined : "priority");
        expect(reopened.state.fastModeEnabled).toBe(true);
      } finally {
        await adapter.close();
      }
    },
  );

  it.each([
    ["fork", true],
    ["fork", false],
    ["rollbackLastTurn", true],
    ["rollbackLastTurn", false],
  ] as const)(
    "retains the Host choice across %s and cold reopen without touching native Ultra (Fast: %s)",
    async (kind, fast) => {
      const directory = await journalDirectory();
      const source = codexTransport(directory, "source");
      const copy = codexTransport(directory, "copy");
      const child = codexTransport(directory, "child", true);
      const sourceFile = source.state.sessionFile!;
      const childFile = child.state.sessionFile!;
      const tier = {
        type: "service_tier_change",
        id: "fast",
        parentId: null,
        serviceTier: { openai: "ultrafast" },
      };
      const first = historyTurn({
        userId: "u1",
        assistantId: "a1",
        parentId: "fast",
        text: "first",
      });
      const second = historyTurn({
        userId: "u2",
        assistantId: "a2",
        parentId: "a1",
        text: "second",
      });
      const prefix = [tier, ...first];
      const jsonl = (id: string, entries: unknown[]) =>
        [{ type: "session", id, cwd: directory }, ...entries]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n";
      const original = jsonl("source", [
        ...prefix,
        ...second,
        { type: "service_tier_change", id: "off", parentId: "a2", serviceTier: null },
      ]);
      await writeFile(sourceFile, original);
      copy.history = await readOmpSessionHistory(sourceFile);
      vi.spyOn(copy, "fork").mockImplementation(async () => {
        await writeFile(childFile, jsonl("child", prefix));
        copy.state = { ...copy.state, sessionId: "child", sessionFile: childFile };
        copy.history = await readOmpSessionHistory(childFile);
        return copy.state;
      });
      vi.spyOn(child, "getEntries").mockImplementation(() => readOmpSessionHistory(childFile));
      const adapter = new OmpAdapter(
        {},
        {
          createTransport: vi
            .fn()
            .mockReturnValueOnce(source)
            .mockReturnValueOnce(copy)
            .mockReturnValueOnce(child),
        },
      );
      try {
        const model = fast ? fastModel : encodeOmpModelRef(codexModel);
        const restored = await adapter.open({
          kind: "resume",
          cwd: directory,
          nativeRef: nativeRef(source),
          model,
        });
        if (!restored.ok) throw new Error(restored.error.message);
        const sourceRef = restored.value.initialState.nativeRef!;
        for (const selection of fast ? [fastModel] : [fastModel, model]) {
          await expect(
            restored.value.execute({ type: "model.select", model: selection }),
          ).resolves.toMatchObject({ ok: true });
        }
        await restored.value.close();
        const opened = await adapter.open(
          kind === "fork"
            ? {
                kind,
                cwd: directory,
                sourceRef,
                checkpoint: nativeCheckpointRefSchema.parse({
                  formatVersion: 1,
                  harnessId: "omp",
                  nativeSessionId: "source",
                  checkpointId: "u1",
                }),
              }
            : { kind, cwd: directory, sourceRef, model },
        );
        if (!opened.ok) throw new Error(opened.error.message);
        expect(opened.value.initialState.effectiveModel).toEqual(model);
        const childRef = opened.value.initialState.nativeRef!;
        expect(childRef.nativeSessionId).toBe("child");
        await opened.value.close();
        expect(await readFile(childFile, "utf8")).toBe(jsonl("child", prefix));
        expect(copy.state.serviceTier).toBe(model.serviceTier);
        expect(await readFile(sourceFile, "utf8")).toBe(original);
        const reopened = await adapter.open({
          kind: "resume",
          cwd: directory,
          nativeRef: childRef,
          model,
        });
        if (!reopened.ok) throw new Error(reopened.error.message);
        expect(reopened.value.initialState.effectiveModel).toEqual(model);
        expect(child.state.serviceTier).toBe(model.serviceTier);
        expect(child.state.fastModeEnabled).toBe(true);
        const snapshot = await reopened.value.readSnapshot();
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        expect(snapshot.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
          "u1",
        ]);
      } finally {
        await adapter.close();
      }
    },
  );

  it("leaves native defaults alone and never projects a Codex tier onto another Provider", async () => {
    const transport = new FakeOmpTransport();
    transport.state = {
      ...transport.state,
      provider: codexModel.provider,
      modelId: codexModel.id,
      fastModeEnabled: true,
    };
    const other = { ...codexModel, provider: "openai" };
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue([codexModel, other]);
    const setSpeed = vi.spyOn(transport, "selectSpeed");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { state: { effectiveModel: { id: "openai-codex/gpt" } } },
      });
      const model = encodeOmpModelRef(other);
      await expect(opened.value.execute({ type: "model.select", model })).resolves.toMatchObject({
        ok: true,
      });
      const snapshot = await opened.value.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      expect(snapshot.value.state?.effectiveModel).toEqual(model);
      expect(setSpeed).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });
});

describe("OMP Adapter Session environment", () => {
  it.each([
    { effective: "xhigh", levels: ["low", "high", "max"], expected: "high" },
    { effective: null, levels: ["low", "high"], expected: "high" },
    { effective: "xhigh", levels: ["off", "low"], expected: "low" },
  ])(
    "reconciles requested Thinking after native selection returns $effective with $levels",
    async ({ effective, levels, expected }) => {
      const transport = new FakeOmpTransport();
      const requested = harnessThinkingOptionIdSchema.parse("xhigh");
      const supported = levels.map((level) => harnessThinkingOptionIdSchema.parse(level));
      const fallback = harnessThinkingOptionIdSchema.parse(expected);
      vi.spyOn(transport, "getAvailableThinkingLevels")
        .mockResolvedValueOnce([requested])
        .mockResolvedValue(supported);
      const selectThinking = vi
        .spyOn(transport as OmpTurnTransport, "selectThinkingOption")
        .mockImplementation(async (level) => {
          transport.state = {
            ...transport.state,
            thinkingLevel:
              level === requested
                ? effective === null
                  ? null
                  : harnessThinkingOptionIdSchema.parse(effective)
                : level,
            availableThinkingLevels: supported,
          };
          return transport.state;
        });
      const adapter = new OmpAdapter({}, { createTransport: () => transport });
      try {
        const opened = await adapter.open({
          kind: "create",
          cwd: "/synthetic",
          thinkingOptionId: requested,
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const snapshot = await opened.value.readSnapshot();
        expect(snapshot).toMatchObject({
          ok: true,
          value: {
            state: {
              effectiveThinkingOptionId: fallback,
              availableThinkingOptions: supported.map((id) => ({ id })),
            },
          },
        });
        expect(selectThinking.mock.calls).toEqual([[requested], [fallback]]);
      } finally {
        await adapter.close();
      }
    },
  );

  it("preserves a supported effective Thinking level after requested selection", async () => {
    const transport = new FakeOmpTransport();
    const requested = harnessThinkingOptionIdSchema.parse("high");
    const effective = harnessThinkingOptionIdSchema.parse("low");
    vi.spyOn(transport, "getAvailableThinkingLevels").mockResolvedValue([effective, requested]);
    const selectThinking = vi
      .spyOn(transport, "selectThinkingOption")
      .mockImplementation(async () => {
        transport.state = { ...transport.state, thinkingLevel: effective };
        return transport.state;
      });
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        thinkingOptionId: requested,
      });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { state: { effectiveThinkingOptionId: effective } },
      });
      expect(selectThinking.mock.calls).toEqual([[requested]]);
    } finally {
      await adapter.close();
    }
  });

  it("does not reconcile a failed requested Thinking selection", async () => {
    const transport = new FakeOmpTransport();
    const requested = harnessThinkingOptionIdSchema.parse("xhigh");
    const selectThinking = vi
      .spyOn(transport, "selectThinkingOption")
      .mockRejectedValue(new Error("Native Thinking selection failed"));
    const closeTransport = vi.spyOn(transport, "close");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        thinkingOptionId: requested,
      });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: false,
        error: { code: "nativeFailure", message: "Native Thinking selection failed" },
      });
      expect(selectThinking.mock.calls).toEqual([[requested]]);
      expect(closeTransport).toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("starts a non-reasoning Model with Off without requiring a native Thinking selector", async () => {
    const transport = new FakeOmpTransport();
    transport.state = {
      ...transport.state,
      thinkingLevel: null,
      availableThinkingLevels: null,
    };
    vi.spyOn(transport, "getAvailableThinkingLevels").mockResolvedValue(null);
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue([
      { provider: "synthetic", id: "model", reasoning: false },
    ]);
    const selectThinking = vi.spyOn(transport, "selectThinkingOption");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("off"),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({ ok: true });
      expect(selectThinking).not.toHaveBeenCalled();
      await expect(
        opened.value.execute({
          type: "turn.start",
          turnId: "non-reasoning-turn" as HostTurnId,
          input: [{ type: "text", text: "Reply OK" }],
        }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await adapter.close();
    }
  });

  it("accepts an already confirmed Off state when older OMP omits Thinking capabilities", async () => {
    const transport = new FakeOmpTransport();
    transport.state.thinkingLevel = harnessThinkingOptionIdSchema.parse("off");
    vi.spyOn(transport, "getAvailableThinkingLevels").mockResolvedValue(null);
    const selectThinking = vi.spyOn(transport, "selectThinkingOption");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const opened = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("off"),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({ ok: true });
      expect(selectThinking).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.each(["off", "high"])(
    "rejects unconfirmed %s on a reasoning Model without a native Thinking selector",
    async (level) => {
      const transport = new FakeOmpTransport();
      transport.state.thinkingLevel = null;
      vi.spyOn(transport, "getAvailableThinkingLevels").mockResolvedValue(null);
      const adapter = new OmpAdapter({}, { createTransport: () => transport });
      try {
        const opened = await adapter.open({
          kind: "create",
          cwd: "/synthetic",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse(level),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        await expect(opened.value.readSnapshot()).resolves.toMatchObject({
          ok: false,
          error: { code: "unsupported" },
        });
      } finally {
        await adapter.close();
      }
    },
  );

  it("uses OMP's native yolo default without changing ordinary create semantics", async () => {
    const transport = new FakeOmpTransport();
    const createTransport = vi.fn(() => transport);
    const adapter = new OmpAdapter({}, { createTransport });
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    await opened.value.execute({
      type: "turn.start",
      turnId: "permission-turn" as HostTurnId,
      input: [{ type: "text", text: "task" }],
    });
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: "yolo" }),
    );
    await adapter.close();
  });

  it("defers a cold OMP Permission Mode selection until startup", async () => {
    const transport = new RestartableOmpTransport();
    const createTransport = vi.fn(() => transport);
    const adapter = new OmpAdapter({}, { createTransport });
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      permissionModeId: harnessPermissionModeIdSchema.parse("always-ask"),
    });
    if (!opened.ok) throw new Error(opened.error.message);

    await expect(
      opened.value.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("write"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(createTransport).not.toHaveBeenCalled();
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { state: { effectivePermissionModeId: "write" } },
    });
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: "write" }),
    );
    await adapter.close();
  });

  it("advertises OMP Permission Modes and restarts a persisted Session to switch mode", async () => {
    const inspection = new RestartableOmpTransport();
    const initial = new RestartableOmpTransport();
    initial.state = {
      ...initial.state,
      sessionId: "omp-permission-session",
      sessionFile: "/synthetic/omp-permission-session.jsonl",
    };
    const replacement = new RestartableOmpTransport();
    replacement.state = { ...initial.state };
    const createTransport = vi
      .fn()
      .mockImplementationOnce(() => inspection)
      .mockImplementationOnce(() => initial)
      .mockImplementationOnce(() => replacement);
    const adapter = new OmpAdapter({}, { createTransport });

    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toMatchObject({
      status: "ready",
      permissionModes: {
        defaultModeId: "yolo",
        modes: expect.arrayContaining([
          expect.objectContaining({ id: "always-ask" }),
          expect.objectContaining({ id: "write" }),
          expect.objectContaining({ id: "yolo", dangerous: true }),
        ]),
      },
      capabilities: { configuration: { selectPermissionMode: true } },
    });
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeRef(initial),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    await opened.value.readSnapshot();
    await expect(
      opened.value.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("write"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(initial.closed).toBe(true);
    expect(createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionFile: "/synthetic/omp-permission-session.jsonl",
        permissionMode: "write",
      }),
    );
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { state: { effectivePermissionModeId: "write" } },
    });
    await adapter.close();
  });

  it("restores a saved Permission Mode inside Adapter resume", async () => {
    const initial = new RestartableOmpTransport();
    const replacement = new RestartableOmpTransport();
    const directory = await journalDirectory();
    initial.state = {
      ...initial.state,
      provider: codexModel.provider,
      modelId: codexModel.id,
      sessionFile: path.join(directory, "resumed.jsonl"),
      fastModeEnabled: true,
    };
    vi.spyOn(initial, "getAvailableModels").mockResolvedValue([codexModel]);
    replacement.state = { ...initial.state };
    const createTransport = vi
      .fn()
      .mockImplementationOnce(() => initial)
      .mockImplementationOnce(() => replacement);
    const adapter = new OmpAdapter({}, { createTransport });
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd: "/synthetic",
        nativeRef: nativeSessionRefSchema.parse({
          formatVersion: 1,
          harnessId: "omp",
          nativeSessionId: initial.state.sessionId,
          locator: { sessionFile: initial.state.sessionFile },
        }),
        model: encodeOmpModelRef({ ...codexModel, serviceTier: "priority" }),
        permissionModeId: harnessPermissionModeIdSchema.parse("write"),
      });
      if (!resumed.ok) throw new Error(resumed.error.message);
      expect(initial.closed).toBe(true);
      await expect(resumed.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: {
          state: {
            effectivePermissionModeId: "write",
            effectiveModel: encodeOmpModelRef(codexModel),
          },
        },
      });
      expect(createTransport).toHaveBeenLastCalledWith(
        expect.objectContaining({ permissionMode: "write" }),
      );
    } finally {
      await adapter.close();
    }
  });

  it("recovers the previous OMP Permission Mode when restart fails", async () => {
    const initial = new RestartableOmpTransport();
    initial.state = {
      ...initial.state,
      sessionId: "omp-permission-recovery",
      sessionFile: "/synthetic/omp-permission-recovery.jsonl",
    };
    const failedReplacement = new RestartableOmpTransport();
    failedReplacement.state = { ...initial.state };
    failedReplacement.startError = new Error("synthetic permission restart failure");
    const recovery = new RestartableOmpTransport();
    recovery.state = { ...initial.state };
    const createTransport = vi
      .fn()
      .mockImplementationOnce(() => initial)
      .mockImplementationOnce(() => failedReplacement)
      .mockImplementationOnce(() => recovery);
    const adapter = new OmpAdapter({}, { createTransport });
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeRef(initial),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    await opened.value.readSnapshot();
    await expect(
      opened.value.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("write"),
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "nativeFailure", message: "synthetic permission restart failure" },
    });
    expect(createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({ permissionMode: "yolo" }),
    );
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { state: { effectivePermissionModeId: "yolo" } },
    });
    await adapter.close();
  });

  it("passes per-Session delegation environment to the native transport", async () => {
    const transport = new FakeOmpTransport();
    const createTransport = vi.fn(() => transport);
    const adapter = new OmpAdapter({}, { createTransport });
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      environment: {
        CODEXHOST_CLI_PATH: "/opt/codexhost",
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
        CODEXHOST_RUNTIME_TOKEN: "token",
        CODEXHOST_THREAD_ID: "thread-1",
      },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    await opened.value.execute({
      type: "turn.start",
      turnId: "environment-turn" as HostTurnId,
      input: [{ type: "text", text: "task" }],
    });
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          CODEXHOST_CLI_PATH: "/opt/codexhost",
          CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
          CODEXHOST_RUNTIME_TOKEN: "token",
          CODEXHOST_THREAD_ID: "thread-1",
        }),
      }),
    );
    await adapter.close();
  });
});

describe("OMP Adapter inspection", () => {
  it("does not publish Thinking support from an older cwd after a refresh", async () => {
    const pending = Promise.withResolvers<null>();
    const oldTransport = new FakeOmpTransport();
    vi.spyOn(oldTransport, "getAvailableThinkingLevels").mockReturnValueOnce(pending.promise);
    const createTransport = vi.fn(() => new FakeOmpTransport()).mockReturnValueOnce(oldTransport);
    const adapter = new OmpAdapter({}, { createTransport });
    const stale = adapter.inspect({ cwd: "/synthetic" });

    const refreshed = await adapter.inspect({ cwd: "/other", refresh: true });
    expect(refreshed).toMatchObject({
      status: "ready",
      capabilities: { configuration: { selectThinkingOption: true } },
    });
    pending.resolve(null);
    await expect(stale).resolves.toMatchObject({
      status: "ready",
      capabilities: { configuration: { selectThinkingOption: false } },
    });
    await expect(adapter.inspect({ cwd: "/other" })).resolves.toBe(refreshed);
    await expect(adapter.open({ kind: "create", cwd: "/other" })).resolves.toMatchObject({
      ok: true,
      value: { capabilities: { configuration: { selectThinkingOption: true } } },
    });
    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toMatchObject({
      status: "ready",
      capabilities: { configuration: { selectThinkingOption: true } },
    });
    expect(createTransport).toHaveBeenCalledTimes(3);
    await adapter.close();
  });

  it("bypasses an in-flight inspection for the same cwd when refresh: true is requested", async () => {
    const pending = Promise.withResolvers<null>();
    const oldTransport = new FakeOmpTransport();
    vi.spyOn(oldTransport, "getAvailableThinkingLevels").mockReturnValueOnce(pending.promise);
    const createTransport = vi.fn(() => new FakeOmpTransport()).mockReturnValueOnce(oldTransport);
    const adapter = new OmpAdapter({}, { createTransport });
    const stale = adapter.inspect({ cwd: "/synthetic" });

    const refreshed = await adapter.inspect({ cwd: "/synthetic", refresh: true });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(refreshed).toMatchObject({
      status: "ready",
      capabilities: { configuration: { selectThinkingOption: true } },
    });
    pending.resolve(null);
    await stale;
    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toBe(refreshed);
    await adapter.close();
  });

  it.each([
    [
      "No models available. Use /login or set an API key environment variable. Then use /model to select a model.",
      "configurationRequired",
    ],
    [
      "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.",
      "configurationRequired",
    ],
    ["No models available.", "unavailable"],
    ["Connection timed out", "unavailable"],
  ])("classifies startup diagnostic %j as %s", async (stderr, code) => {
    const transport = new FakeOmpTransport();
    Object.defineProperty(transport, "stderrTail", { value: stderr });
    vi.spyOn(transport, "start").mockRejectedValue(new Error("Omp RPC ready signal timed out"));
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    try {
      const inspection = await adapter.inspect({ cwd: "/synthetic", refresh: true });
      expect(inspection).toMatchObject({
        status: "error",
        error: { code, stage: "startup", stderrTail: stderr },
      });
      if (code === "configurationRequired") {
        expect(inspection).toMatchObject({
          error: { message: expect.stringContaining("`/login`"), retryable: false },
        });
        expect(inspection).toMatchObject({
          error: { message: expect.stringContaining("API key") },
        });
      }
    } finally {
      await adapter.close();
    }
  });
  it("reports a missing executable as not installed", async () => {
    const transport = new FakeOmpTransport();
    vi.spyOn(transport, "start").mockRejectedValueOnce(
      Object.assign(new Error("spawn omp ENOENT"), { code: "ENOENT" }),
    );
    const close = vi.spyOn(transport, "close");
    const adapter = new OmpAdapter({}, { createTransport: () => transport });

    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toMatchObject({
      status: "notInstalled",
      error: { code: "notInstalled", retryable: false, stage: "startup" },
    });
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("OMP Adapter availability inspection", () => {
  const listedModels: OmpNativeModel[] = [
    { provider: "openai-codex", id: "gpt-5.6-luna", reasoning: true },
  ];

  it("answers from the Model list without starting a Session or caching the result", async () => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    const listModels = vi.fn().mockResolvedValue({ kind: "models", models: listedModels });
    const adapter = new OmpAdapter({}, { createTransport, listModels });
    try {
      await expect(
        adapter.inspect({ cwd: "/synthetic", purpose: "availability" }),
      ).resolves.toMatchObject({
        status: "ready",
        catalog: { models: [expect.objectContaining({ label: "openai-codex / gpt-5.6-luna" })] },
      });
      expect(listModels).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/synthetic" }));
      expect(createTransport).not.toHaveBeenCalled();

      // A full inspection still starts a Session: the availability result is not its cache.
      await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toMatchObject({
        status: "ready",
      });
      expect(createTransport).toHaveBeenCalledOnce();
    } finally {
      await adapter.close();
    }
  });

  it("reuses a cached full inspection instead of listing Models", async () => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    const listModels = vi.fn();
    const adapter = new OmpAdapter({}, { createTransport, listModels });
    try {
      const full = await adapter.inspect({ cwd: "/synthetic" });
      await expect(adapter.inspect({ cwd: "/synthetic", purpose: "availability" })).resolves.toBe(
        full,
      );
      expect(listModels).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.each([
    [{ kind: "notInstalled", message: "omp missing" }, "notInstalled", "notInstalled", false],
    [{ kind: "timedOut" }, "error", "unavailable", true],
  ] as const)("reports %j without starting a Session", async (listed, status, code, retryable) => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    const adapter = new OmpAdapter({}, { createTransport, listModels: async () => listed });
    try {
      await expect(
        adapter.inspect({ cwd: "/synthetic", purpose: "availability" }),
      ).resolves.toMatchObject({ status, error: { code, retryable, stage: "model-list" } });
      expect(createTransport).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("makes an explicit availability re-check drop the cached full catalog", async () => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    const listModels = vi.fn().mockResolvedValue({ kind: "models", models: listedModels });
    const adapter = new OmpAdapter({}, { createTransport, listModels });
    try {
      await adapter.inspect({ cwd: "/synthetic" });
      await adapter.inspect({ cwd: "/synthetic", purpose: "availability", refresh: true });
      expect(listModels).toHaveBeenCalledOnce();
      await adapter.inspect({ cwd: "/synthetic" });
      expect(createTransport).toHaveBeenCalledTimes(2);
    } finally {
      await adapter.close();
    }
  });

  it("stops a pending Model list on close and starts no Session afterwards", async () => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    let aborted = false;
    const listModels = vi.fn(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise<{ kind: "unanswered" }>((resolve) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            resolve({ kind: "unanswered" });
          });
        }),
    );
    const adapter = new OmpAdapter({}, { createTransport, listModels });
    const pending = adapter.inspect({ cwd: "/synthetic", purpose: "availability" });
    await vi.waitFor(() => expect(listModels).toHaveBeenCalledOnce());
    await adapter.close();

    await expect(pending).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState" },
    });
    expect(aborted).toBe(true);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("shares one Model list and joins the in-flight full inspection on fallback", async () => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    let answer: (value: { kind: "unanswered" }) => void = () => undefined;
    const listModels = vi.fn(
      () =>
        new Promise<{ kind: "unanswered" }>((resolve) => {
          answer = resolve;
        }),
    );
    const adapter = new OmpAdapter({}, { createTransport, listModels });
    try {
      const first = adapter.inspect({ cwd: "/synthetic", purpose: "availability" });
      const second = adapter.inspect({ cwd: "/synthetic", purpose: "availability" });
      await vi.waitFor(() => expect(listModels).toHaveBeenCalledOnce());
      const full = adapter.inspect({ cwd: "/synthetic" });
      answer({ kind: "unanswered" });

      const [firstResult, secondResult, fullResult] = await Promise.all([first, second, full]);
      expect(firstResult).toBe(fullResult);
      expect(secondResult).toBe(fullResult);
      expect(listModels).toHaveBeenCalledOnce();
      expect(createTransport).toHaveBeenCalledOnce();
    } finally {
      await adapter.close();
    }
  });

  it("reuses a full inspection that finished while the Model list ran", async () => {
    const createTransport = vi.fn(() => new FakeOmpTransport());
    let answer: (value: { kind: "unanswered" }) => void = () => undefined;
    const listModels = vi.fn(
      () =>
        new Promise<{ kind: "unanswered" }>((resolve) => {
          answer = resolve;
        }),
    );
    const adapter = new OmpAdapter({}, { createTransport, listModels });
    try {
      const availability = adapter.inspect({ cwd: "/synthetic", purpose: "availability" });
      await vi.waitFor(() => expect(listModels).toHaveBeenCalledOnce());
      const full = await adapter.inspect({ cwd: "/synthetic" });
      answer({ kind: "unanswered" });

      await expect(availability).resolves.toBe(full);
      expect(createTransport).toHaveBeenCalledOnce();
    } finally {
      await adapter.close();
    }
  });

  it.each([{ kind: "unanswered" }, { kind: "models", models: [] }] as const)(
    "falls back to Session inspection for %j",
    async (listed) => {
      const createTransport = vi.fn(() => new FakeOmpTransport());
      const adapter = new OmpAdapter({}, { createTransport, listModels: async () => listed });
      try {
        await expect(
          adapter.inspect({ cwd: "/synthetic", purpose: "availability" }),
        ).resolves.toMatchObject({ status: "ready" });
        expect(createTransport).toHaveBeenCalledOnce();
      } finally {
        await adapter.close();
      }
    },
  );
});

describe("OMP Adapter Fork", () => {
  it("forks the requested completed prefix from the next OMP User Entry", async () => {
    const firstTurn = historyTurn({
      userId: "source-user-1",
      assistantId: "source-assistant-1",
      parentId: null,
      text: "first",
    });
    const secondTurn = historyTurn({
      userId: "source-user-2",
      assistantId: "source-assistant-2",
      parentId: "source-assistant-1",
      text: "second",
    });
    const transport = new FakeOmpTransport();
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue([codexModel]);
    transport.state = {
      ...transport.state,
      sessionId: "fork-startup",
      sessionFile: "/synthetic/fork-startup.jsonl",
      provider: codexModel.provider,
      modelId: codexModel.id,
      fastModeEnabled: false,
    };
    transport.history = {
      entries: [...firstTurn, ...secondTurn],
      leafId: "source-assistant-2",
    };
    const fork = vi.fn(async (entryId: string) => {
      expect(entryId).toBe("source-user-2");
      transport.state = {
        ...transport.state,
        sessionId: "fork-derived",
        sessionFile: "/synthetic/fork-derived.jsonl",
        fastModeEnabled: true,
      };
      transport.history = { entries: firstTurn, leafId: "source-assistant-1" };
      return transport.state;
    });
    transport.fork = fork;
    const verifySessionCwd = vi.fn(async () => undefined);
    transport.verifySessionCwd = verifySessionCwd;
    const createTransport = vi.fn(() => transport);
    const adapter = new OmpAdapter({}, { createTransport });
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "omp",
      nativeSessionId: "source-session",
      locator: { sessionFile: "/synthetic/source-session.jsonl" },
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "omp",
      nativeSessionId: "source-session",
      checkpointId: "source-user-1",
      formatVersion: 1,
    });

    const opened = await adapter.open({
      kind: "fork",
      cwd: "/synthetic",
      sourceRef,
      checkpoint,
    });

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ forkSessionFile: "/synthetic/source-session.jsonl" }),
    );
    expect(fork).toHaveBeenCalledTimes(1);
    expect(verifySessionCwd).toHaveBeenCalledWith("/synthetic");
    expect(opened.value.initialState.effectiveModel).toEqual({
      id: "openai-codex/gpt",
    });
    expect(opened.value.initialState.nativeRef).toMatchObject({
      nativeSessionId: "fork-derived",
      locator: { sessionFile: "/synthetic/fork-derived.jsonl" },
    });
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: { nativeSessionId: "fork-derived", nativeTurnKey: "source-user-1" },
            checkpoint: { nativeSessionId: "fork-derived", checkpointId: "source-user-1" },
          },
        ],
      },
    });
    await opened.value.close();
    await adapter.close();
  });
});

function outputs(session: { outputs: AsyncIterable<HarnessOutput> }): HarnessOutput[] {
  const values: HarnessOutput[] = [];
  void (async () => {
    for await (const output of session.outputs) values.push(output);
  })();
  return values;
}

function isUsageMetering(output: HarnessOutput): boolean {
  return (
    output.kind === "event" &&
    (output.event.type === "usage.request" || output.event.type === "usage.history")
  );
}

describe("OMP faulted history", () => {
  it.each(["valid", "wrong identity", "wrong cwd", "cleanup failed"])(
    "reads durable history after a fault without reviving the source: %s",
    async (scenario) => {
      const directory = path.join(tmpdir(), `codexhost-omp-faulted-${randomUUID()}`);
      await mkdir(directory, { recursive: true });
      temporaryDirectories.push(directory);
      const first = new FakeOmpTransport();
      const sessionFile = path.join(directory, "session.jsonl");
      first.state.sessionFile = sessionFile;
      const createTransport = vi.fn((options: OmpRpcSessionOptions) => {
        expect(options.cwd).toBe(directory);
        return first;
      });
      const adapter = new OmpAdapter({}, { createTransport });
      const opened = await adapter.open({
        kind: "resume",
        cwd: directory,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "omp",
          nativeSessionId: first.state.sessionId,
          locator: { sessionFile },
          formatVersion: 1,
        }),
      });
      if (!opened.ok) throw new Error(opened.error.message);
      const value = {
        directory,
        first,
        sessionFile,
        createTransport,
        adapter,
        session: opened.value,
      };
      const history = historyTurn({
        userId: "user-before-fault",
        assistantId: "assistant-before-fault",
        parentId: null,
        text: "Before cancellation",
      });
      await writeFile(
        value.sessionFile,
        [
          {
            type: "session",
            id: scenario === "wrong identity" ? "other-session" : value.first.state.sessionId,
            cwd: scenario === "wrong cwd" ? tmpdir() : value.directory,
          },
          ...history,
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n",
      );
      const close = vi.spyOn(value.first, "close");
      const getEntries = vi.spyOn(value.first, "getEntries");
      if (scenario === "cleanup failed")
        close.mockRejectedValueOnce(new Error("Writer still running"));
      const onFault = (value.createTransport.mock.calls[0]?.[0] as OmpRpcSessionOptions).onFault;
      const observed = outputs(value.session);
      try {
        onFault?.(
          new OmpRpcFaultError(
            "protocolError",
            "Omp Turn cancellation did not settle within its bound",
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        const snapshot = await value.session.readSnapshot();
        if (scenario === "valid") {
          expect(snapshot).toMatchObject({
            ok: true,
            value: {
              turns: [
                {
                  nativeTurnRef: { nativeTurnKey: "user-before-fault" },
                  checkpoint: { checkpointId: "user-before-fault" },
                },
              ],
            },
          });
        } else {
          expect(snapshot.ok).toBe(false);
        }
        expect(close).toHaveBeenCalledTimes(1);
        expect(getEntries).not.toHaveBeenCalled();
        expect(value.createTransport).toHaveBeenCalledTimes(1);
        await expect(
          value.session.execute({
            type: "turn.start",
            turnId: "still-faulted" as HostTurnId,
            input: [{ type: "text", text: "continue" }],
          }),
        ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
        expect(observed).toContainEqual(
          expect.objectContaining({
            kind: "event",
            event: expect.objectContaining({ type: "session.faulted" }),
          }),
        );
      } finally {
        await value.adapter.close();
      }
    },
  );
});

/** Lifecycle assertions skip Host usage metering events, which have their own tests. */
async function nextOutput(iterator: AsyncIterator<HarnessOutput>): Promise<HarnessOutput> {
  for (;;) {
    const result = await iterator.next();
    if (result.done) throw new Error("Harness output stream ended unexpectedly");
    if (!isUsageMetering(result.value)) return result.value;
  }
}

async function nextEvent(iterator: AsyncIterator<HarnessOutput>) {
  const output = await nextOutput(iterator);
  if (output.kind !== "event") throw new Error("Expected a Harness event output");
  return output.event;
}

describe("OMP Adapter usage metering", () => {
  it("switches quota when a response starts and restores the confirmed account on failure", async () => {
    const root = path.join(tmpdir(), `codexhost-omp-quota-${randomUUID()}`);
    await mkdir(root);
    const project = path.join(root, "project");
    await mkdir(project);
    await writeFile(path.join(project, ".env"), "TEST_QUOTA=0.4", "utf8");
    const command = path.join(root, "omp.cjs");
    const reports = [
      {
        provider: "synthetic",
        metadata: { credentialId: 1 },
        limits: [
          { amount: { usedFraction: 0.25 }, window: { durationMs: 18_000_000 } },
          { amount: { usedFraction: 0.5 }, window: { durationMs: 604_800_000 } },
        ],
      },
      {
        provider: "synthetic",
        metadata: { credentialId: 2 },
        limits: [{ amount: { usedFraction: 0.75 } }],
      },
      {
        provider: "other",
        metadata: { credentialId: 1 },
        limits: [{ amount: { usedFraction: 0.9 } }],
      },
    ];
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    const launches: OmpRpcSessionOptions[] = [];
    const probes = path.join(root, "probes");
    let onAssistantStart: OmpRpcSessionOptions["onAssistantStart"];
    let onAssistantSummary: OmpRpcSessionOptions["onAssistantSummary"];
    let onUsage: OmpRpcSessionOptions["onUsage"];
    const adapter = new OmpAdapter(
      { command, environment: { HOME: root, OMP_QUOTA_TEST_BASE: "base" } },
      {
        createTransport: (options) => {
          launches.push(options);
          onAssistantSummary = options.onAssistantSummary;
          onAssistantStart = options.onAssistantStart;
          onUsage = options.onUsage;
          return transport;
        },
      },
    );
    try {
      await writeFile(
        command,
        `require("node:fs").appendFileSync(${JSON.stringify(probes)}, process.env.OMP_QUOTA_TEST_PROFILE || "-");
const reports = ${JSON.stringify(reports)};
if (process.env.OMP_QUOTA_TEST_PROFILE === "b") reports[0].limits[0].amount.usedFraction = 0.6;
const dotenv = require("node:fs").existsSync(".env") && require("node:fs").readFileSync(".env", "utf8");
if (dotenv) reports[0].limits[0].amount.usedFraction = Number(dotenv.split("=")[1]);
console.log(JSON.stringify({ reports }));`,
        "utf8",
      );
      const opened = await adapter.open({ kind: "create", cwd: root });
      if (!opened.ok || !opened.value.readAccountCredits) throw new Error("No session credits");
      const session = opened.value;
      expect(await session.readAccountCredits?.()).toBeNull();
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute({
        type: "turn.start",
        turnId: "turn-quota" as HostTurnId,
        input: [{ type: "text", text: "hi" }],
      });
      const assistant = { role: "assistant", provider: "synthetic", stopReason: "stop" };
      if (!onAssistantStart || !onAssistantSummary || !onUsage)
        throw new Error("Missing account observers");
      onAssistantStart({ ...assistant, credentialId: 1 });
      expect(await session.readAccountCredits?.()).toMatchObject({
        usedPercent: 25,
        periodType: "five_hour",
        productUsage: [{ usagePercent: 50, periodType: "seven_day" }],
      });
      onUsage({ message: { ...assistant, credentialId: 1 }, completedAtMs: 20, startedAtMs: null });
      onAssistantStart({ ...assistant, credentialId: 2 });
      expect(await session.readAccountCredits?.()).toMatchObject({ usedPercent: 75 });
      onAssistantStart({ ...assistant, provider: "other", credentialId: 1 });
      expect(await session.readAccountCredits?.()).toMatchObject({ usedPercent: 90 });
      const failure = { ...assistant, provider: "other", credentialId: 1, stopReason: "error" };
      onAssistantSummary([{ ...assistant, credentialId: 2 }, failure]);
      expect(await session.readAccountCredits?.()).toMatchObject({ usedPercent: 75 });
      onAssistantSummary([{ ...assistant, credentialId: 2 }, assistant, failure]);
      expect(await session.readAccountCredits?.()).toBeNull();
      onUsage({ message: { ...assistant, credentialId: 2 }, completedAtMs: 40, startedAtMs: null });
      expect(await session.readAccountCredits?.()).toMatchObject({ usedPercent: 75 });
      onUsage({
        message: { ...assistant, credentialId: 99 },
        completedAtMs: 50,
        startedAtMs: null,
      });
      expect(await session.readAccountCredits?.()).toBeNull();
      onUsage({ message: { ...assistant, credentialId: 1 }, completedAtMs: 60, startedAtMs: null });
      onAssistantStart({ ...assistant, credentialId: 2 });
      expect(await session.readAccountCredits?.()).toMatchObject({ usedPercent: 75 });
      transport.history = {
        entries: historyTurn({
          userId: "cancelled-user",
          assistantId: "cancelled-assistant",
          parentId: null,
          text: "Partial response",
        }),
        leafId: "cancelled-assistant",
      };
      transport.completeWithoutHistory({ text: "", cancelled: true, agentInvoked: true });
      expect((await nextTurnEvents(iterator)).at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "cancelled" },
      });
      expect(await session.readAccountCredits?.()).toMatchObject({ usedPercent: 25 });
      await session.close();

      transport.state = { ...transport.state, sessionFile: path.join(root, "session.jsonl") };
      const nativeRef = nativeSessionRefSchema.parse({
        harnessId: "omp",
        nativeSessionId: transport.state.sessionId,
        formatVersion: 1,
        locator: { sessionFile: transport.state.sessionFile },
      });
      transport.history = {
        entries: [
          {
            id: "active",
            parentId: null,
            type: "message",
            message: { ...assistant, credentialId: 1 },
          },
          {
            id: "other",
            parentId: null,
            type: "message",
            message: { ...assistant, credentialId: 2 },
          },
        ],
        leafId: "active",
      };
      const resume = (profile: string, threadId: string, cwd = root) =>
        adapter.open({
          kind: "resume",
          cwd,
          nativeRef,
          environment: { OMP_QUOTA_TEST_PROFILE: profile, CODEXHOST_THREAD_ID: threadId },
        });
      const resumed = await Promise.all([
        resume("a", "thread-1"),
        resume("a", "thread-2"),
        resume("b", "thread-3"),
        resume("a", "thread-4", project),
      ]);
      expect(resumed.every((result) => result.ok)).toBe(true);
      expect(
        launches.slice(-4).map((launch) => launch.environment?.OMP_QUOTA_TEST_PROFILE),
      ).toEqual(["a", "a", "b", "a"]);
      expect(launches.at(-1)?.environment?.OMP_QUOTA_TEST_BASE).toBe("base");
      const credits = await Promise.all(
        resumed.map((result) => result.ok && result.value.readAccountCredits?.()),
      );
      expect(credits.map((value) => (value ? value.usedPercent : undefined))).toEqual([
        25, 25, 60, 40,
      ]);
      expect([...(await readFile(probes, "utf8"))].sort().join("")).toBe("-aab");

      expect((await adapter.inspectAccounts())[0]?.credits?.usedPercent).toBe(25);
      await writeFile(path.join(root, ".env"), "TEST_QUOTA=0.55", "utf8");
      expect((await adapter.inspectAccounts())[0]?.credits?.usedPercent).toBeCloseTo(55);
    } finally {
      await adapter.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes account credits during an older probe without letting it overwrite the cache", async () => {
    const stale = Promise.withResolvers<string>();
    const report = (usedFraction: number) =>
      JSON.stringify({
        reports: [
          {
            provider: "synthetic",
            metadata: { credentialId: 1 },
            limits: [{ amount: { usedFraction } }],
          },
        ],
      });
    let response = stale.promise;
    const credits = new OmpAccountCredits(() => response);
    const key = JSON.stringify(["synthetic", 1]);
    const original = credits.forAccount(key);

    response = Promise.resolve(report(0.75));
    try {
      expect(await credits.inspectAccounts()).toMatchObject([{ credits: { usedPercent: 75 } }]);
    } finally {
      stale.resolve(report(0.25));
    }
    expect(await original).toMatchObject({ usedPercent: 25 });

    response = Promise.resolve(report(1));
    expect(await credits.forAccount(key)).toMatchObject({ usedPercent: 75 });
  });

  it("declares empty history on create and meters live assistant messages", async () => {
    const transport = new FakeOmpTransport();
    let onUsage: OmpRpcSessionOptions["onUsage"];
    const adapter = new OmpAdapter(
      {},
      {
        createTransport: (options: OmpRpcSessionOptions) => {
          onUsage = options.onUsage;
          return transport;
        },
      },
    );
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({
      kind: "event",
      event: { type: "usage.history", complete: true },
    });
    await opened.value.execute({
      type: "turn.start",
      turnId: "turn-usage" as HostTurnId,
      input: [{ type: "text", text: "hi" }],
    });
    if (!onUsage) throw new Error("Omp transport did not receive a usage callback");
    onUsage({
      message: {
        role: "assistant",
        model: "gpt-5",
        responseId: "resp-live",
        usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0 },
      },
      startedAtMs: 10,
      completedAtMs: 20,
    });
    let event = (await iterator.next()).value;
    while (event?.kind !== "event" || event.event.type !== "usage.request") {
      event = (await iterator.next()).value;
    }
    expect(event.event).toEqual({
      type: "usage.request",
      request: {
        requestId: "resp-live",
        model: "gpt-5",
        inputTokens: 4,
        cachedInputTokens: 3,
        cacheWriteInputTokens: 0,
        outputTokens: 2,
        startedAtMs: 10,
        completedAtMs: 20,
      },
    });
    await opened.value.close();
    await adapter.close();
  });
});

async function nextTurnEvents(iterator: AsyncIterator<HarnessOutput>): Promise<HostEvent[]> {
  const events: HostEvent[] = [];
  for (;;) {
    const event = await nextEvent(iterator);
    events.push(event);
    if (event.type === "turn.completed") return events;
  }
}

describe("OMP Adapter local command completion", () => {
  it.each([
    { name: "text output", text: "Context: 12% used", cancelled: false, status: "succeeded" },
    { name: "empty output", text: "", cancelled: false, status: "succeeded" },
    {
      name: "native error",
      text: "Context unavailable",
      cancelled: true,
      error: "Unable to read context",
      status: "failed",
    },
    { name: "cancellation", text: "Cancelled", cancelled: true, status: "cancelled" },
  ])("completes $name without native history or identity", async (testCase) => {
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    expect(
      await opened.value.execute({
        type: "turn.start",
        turnId: "local-command" as HostTurnId,
        input: [{ type: "text", text: "/context" }],
      }),
    ).toEqual({ ok: true, value: { turnId: "local-command" } });

    transport.completeWithoutHistory({
      agentInvoked: false,
      text: testCase.text,
      cancelled: testCase.cancelled,
      ...("error" in testCase ? { error: testCase.error } : {}),
    });
    const events = await nextTurnEvents(iterator);
    const outcome = {
      status: testCase.status,
      ...(testCase.status === "failed"
        ? { error: { code: "nativeFailure", message: testCase.error, retryable: true } }
        : testCase.status === "cancelled"
          ? { reason: "Cancelled by user" }
          : {}),
    };
    expect(events.at(-1)).toEqual({
      type: "turn.completed",
      turnId: "local-command",
      outcome,
      ephemeral: true,
    });
    expect(events.filter((event) => event.type === "item.completed")).toEqual([
      {
        type: "item.completed",
        turnId: "local-command",
        snapshot: {
          item: { type: "agentMessage", itemId: expect.any(String), text: testCase.text },
          outcome,
        },
      },
    ]);
    expect(
      events
        .flatMap((event) =>
          event.type === "item.updated" && event.update.type === "text.append"
            ? [event.update.text]
            : [],
        )
        .join(""),
    ).toBe(testCase.text);
    expect(await transport.getEntries()).toEqual({ entries: [], leafId: null });
    await adapter.close();
  });

  it("accepts a normal prompt after local completion and preserves its native identity", async () => {
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    await opened.value.execute({
      type: "turn.start",
      turnId: "local-first" as HostTurnId,
      input: [{ type: "text", text: "/context" }],
    });
    transport.completeWithoutHistory({
      agentInvoked: false,
      text: "Context: 12% used",
      cancelled: false,
    });
    expect((await nextTurnEvents(iterator)).at(-1)).toMatchObject({
      outcome: { status: "succeeded" },
      ephemeral: true,
    });

    expect(
      await opened.value.execute({
        type: "turn.start",
        turnId: "normal-next" as HostTurnId,
        input: [{ type: "text", text: "edit" }],
      }),
    ).toEqual({ ok: true, value: { turnId: "normal-next" } });
    transport.succeed("Edited");
    const normalCompletion = (await nextTurnEvents(iterator)).at(-1);
    expect(normalCompletion).not.toHaveProperty("ephemeral");
    expect(normalCompletion).toMatchObject({
      type: "turn.completed",
      turnId: "normal-next",
      outcome: {
        status: "succeeded",
        checkpoint: { nativeSessionId: "omp-parent", checkpointId: "user-1" },
      },
      nativeTurnRef: { nativeSessionId: "omp-parent", nativeTurnKey: "user-1" },
    });
    await adapter.close();
  });

  it("rejects normal success without a newly persisted native User Entry", async () => {
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    await opened.value.execute({
      type: "turn.start",
      turnId: "missing-history" as HostTurnId,
      input: [{ type: "text", text: "edit" }],
    });
    transport.completeWithoutHistory({ agentInvoked: true, text: "Edited", cancelled: false });
    expect((await nextTurnEvents(iterator)).at(-1)).toEqual({
      type: "turn.completed",
      turnId: "missing-history",
      outcome: {
        status: "failed",
        error: {
          code: "protocolError",
          message: "Omp Turn persisted 0 new User Entries; exactly one is required",
          retryable: false,
        },
      },
    });
    await adapter.close();
  });
});

describe("OMP Adapter Subagents", () => {
  it("projects native Subagent lifecycle into a Host delegation Item", async () => {
    const transport = new FakeOmpTransport();
    const dependencies: OmpAdapterDependencies = {
      createTransport: (options: OmpRpcSessionOptions) => {
        transport.onSubagentEvent = options.onSubagentEvent ?? null;
        return transport;
      },
    };
    const adapter = new OmpAdapter({}, dependencies);
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.capabilities.subagents).toEqual({ observe: true, readTranscript: true });
    const observed = outputs(opened.value);
    const accepted = await opened.value.execute({
      type: "turn.start",
      turnId: "turn-1" as HostTurnId,
      input: [{ type: "text", text: "delegate" }],
    });
    expect(accepted).toEqual({ ok: true, value: { turnId: "turn-1" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const events = observed
      .filter(
        (output): output is Extract<HarnessOutput, { kind: "event" }> => output.kind === "event",
      )
      .map((output) => output.event);
    const started = events.find(
      (event) => event.type === "item.started" && event.item.type === "subagentDelegation",
    );
    expect(started).toMatchObject({
      item: {
        type: "subagentDelegation",
        operation: "spawn",
        subagents: [{ nativeSubagentId: "subagent-1", status: "running" }],
      },
    });
    const completed = events.find(
      (event) =>
        event.type === "item.completed" && event.snapshot.item.type === "subagentDelegation",
    );
    expect(completed).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "subagentDelegation",
          subagents: [{ nativeSubagentId: "subagent-1", status: "completed" }],
        },
      },
    });
    expect(
      events
        .filter((event) => event.type === "subagent.state.changed")
        .map((event) => event.status),
    ).toEqual(["running", "running", "completed"]);
    transport.onSubagentEvent?.({
      type: "subagent.transcript.changed",
      callId: "tool-1",
      nativeSubagentId: "subagent-1",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const laterEvents = observed
      .filter(
        (output): output is Extract<HarnessOutput, { kind: "event" }> => output.kind === "event",
      )
      .map((output) => output.event);
    expect(laterEvents).toContainEqual({
      type: "subagent.transcript.changed",
      nativeSubagentId: "subagent-1",
    });
    await opened.value.close();
    await adapter.close();
  });

  it("exposes only OMP compact as a Harness command", async () => {
    const transport = new FakeOmpTransport();
    const dependencies: OmpAdapterDependencies = {
      createTransport: () => transport,
    };
    const adapter = new OmpAdapter({}, dependencies);
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const commands = opened.value.commands;
    if (!commands) throw new Error("OMP Session did not expose commands");
    await expect(commands.list()).resolves.toEqual({
      ok: true,
      value: {
        commands: [
          {
            id: "omp.compact",
            invocation: "/compact",
            localizations: {
              es: {
                label: "Compactar contexto",
                description: "Compacta el contexto de la conversación actual",
              },
              "zh-CN": { label: "压缩上下文", description: "压缩当前对话上下文" },
            },
            label: "Compact context",
            description: "Compact the current conversation context",
            argumentMode: "text",
          },
        ],
      },
    });
    await opened.value.close();
    await adapter.close();
  });

  it("reads a stable OMP Subagent transcript as a Child Host Thread", async () => {
    const transport = new FakeOmpTransport();
    const dependencies: OmpAdapterDependencies = {
      createTransport: () => transport,
    };
    const adapter = new OmpAdapter({}, dependencies);
    const parent = nativeSessionRefSchema.parse({
      harnessId: "omp",
      nativeSessionId: "omp-parent",
      locator: { sessionFile: "/synthetic/omp-parent.jsonl" },
      formatVersion: 1,
    });
    const result = await adapter.subagents.readSnapshot({
      parent,
      nativeSubagentId: "subagent-1",
      cwd: "/synthetic",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.turns).toHaveLength(1);
      expect(result.value.turns[0]?.input).toEqual([
        { type: "text", text: "Inspect the repository" },
      ]);
      expect(result.value.turns[0]?.items).toContainEqual({
        item: expect.objectContaining({ type: "agentMessage", text: "I inspected it." }),
        outcome: { status: "succeeded" },
      });
    }
    await adapter.close();
  });

  it("reads a completed Subagent transcript from disk without spawning an OMP process", async () => {
    const root = path.join(tmpdir(), `codexhost-omp-subagent-${randomUUID()}`);
    const parentSessionFile = path.join(root, "parent.jsonl");
    const transcriptDirectory = path.join(root, "parent");
    await mkdir(transcriptDirectory, { recursive: true });
    temporaryDirectories.push(root);
    await writeFile(
      path.join(transcriptDirectory, "scout.jsonl"),
      [
        JSON.stringify({ type: "title", v: 1, title: "", updatedAt: "2026-01-01T00:00:00.000Z" }),
        JSON.stringify({
          type: "session",
          version: 3,
          id: "child-session",
          timestamp: "2026-01-01T00:00:00.000Z",
          cwd: "/synthetic",
        }),
        JSON.stringify({
          type: "message",
          id: "child-user-1",
          parentId: null,
          message: { role: "user", content: [{ type: "text", text: "Inspect the repository" }] },
        }),
        JSON.stringify({
          type: "message",
          id: "child-assistant-1",
          parentId: "child-user-1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "I inspected it." }],
            stopReason: "stop",
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const createTransport = vi.fn();
    const adapter = new OmpAdapter({}, { createTransport: createTransport as never });
    const parent = nativeSessionRefSchema.parse({
      harnessId: "omp",
      nativeSessionId: "parent-session",
      locator: { sessionFile: parentSessionFile },
      formatVersion: 1,
    });
    const result = await adapter.subagents.readSnapshot({
      parent,
      nativeSubagentId: "scout",
      cwd: "/synthetic",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.turns).toHaveLength(1);
      expect(result.value.turns[0]?.input).toEqual([
        { type: "text", text: "Inspect the repository" },
      ]);
      expect(result.value.turns[0]?.items).toContainEqual({
        item: expect.objectContaining({ type: "agentMessage", text: "I inspected it." }),
        outcome: { status: "succeeded" },
      });
    }
    expect(createTransport).not.toHaveBeenCalled();
    await adapter.close();
  });

  it("falls back to OMP RPC when the parent Session file has no transcript layout", async () => {
    const transport = new FakeOmpTransport();
    const createdOptions: OmpRpcSessionOptions[] = [];
    const adapter = new OmpAdapter(
      {},
      {
        createTransport: (options: OmpRpcSessionOptions) => {
          createdOptions.push(options);
          return transport;
        },
      },
    );
    const parent = nativeSessionRefSchema.parse({
      harnessId: "omp",
      nativeSessionId: "omp-parent",
      locator: { sessionFile: "relative/omp-parent.session" },
      formatVersion: 1,
    });
    expect(
      await adapter.subagents.readSnapshot({
        parent,
        nativeSubagentId: "subagent-1",
        cwd: "/synthetic",
        availableOnly: true,
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(createdOptions).toHaveLength(0);
    const result = await adapter.subagents.readSnapshot({
      parent,
      nativeSubagentId: "subagent-1",
      cwd: "/synthetic",
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.turns).toHaveLength(1);
    expect(createdOptions).toEqual([
      expect.objectContaining({
        sessionFile: "relative/omp-parent.session",
        subscribeSubagentEvents: false,
      }),
    ]);
    await adapter.close();
  });

  it("rejects Subagent IDs that cannot name a transcript file", async () => {
    const transport = new FakeOmpTransport();
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const parent = nativeSessionRefSchema.parse({
      harnessId: "omp",
      nativeSessionId: "omp-parent",
      locator: { sessionFile: "/synthetic/omp-parent.jsonl" },
      formatVersion: 1,
    });
    const result = await adapter.subagents.readSnapshot({
      parent,
      nativeSubagentId: "../escape",
      cwd: "/synthetic",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("protocolError");
    await adapter.close();
  });

  it("reports idle Subagent notifications without inventing a Root Turn", async () => {
    const transport = new FakeOmpTransport();
    const dependencies: OmpAdapterDependencies = {
      createTransport: (options: OmpRpcSessionOptions) => {
        transport.onSubagentEvent = options.onSubagentEvent ?? null;
        return transport;
      },
    };
    const adapter = new OmpAdapter({}, dependencies);
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const observed = outputs(opened.value);
    await opened.value.execute({
      type: "turn.start",
      turnId: "turn-parent" as HostTurnId,
      input: [{ type: "text", text: "start background work" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const beforeBackground = await opened.value.readSnapshot();
    expect(beforeBackground.ok).toBe(true);
    const parentCompletion = observed.find(
      (output) => output.kind === "event" && output.event.type === "turn.completed",
    );
    expect(parentCompletion).toMatchObject({
      event: { nativeTurnRef: { nativeTurnKey: "user-1" } },
    });
    expect(parentCompletion).not.toHaveProperty("event.ephemeral");

    transport.onSubagentEvent?.({
      type: "subagent.started",
      callId: "background-tool",
      nativeSubagentId: "background-subagent",
      description: "Continue the long task",
      role: "task",
      background: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const startedEvents = observed
      .filter(
        (output): output is Extract<HarnessOutput, { kind: "event" }> => output.kind === "event",
      )
      .map((output) => output.event);
    const autonomous = startedEvents.find((event) => event.type === "turn.autonomous.started");
    expect(autonomous).toBeUndefined();
    expect(startedEvents).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: "background-subagent",
      status: "running",
    });

    transport.onSubagentEvent?.({
      type: "subagent.completed",
      callId: "background-tool",
      nativeSubagentId: "background-subagent",
      isError: false,
      resultSummary: "finished in background",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const completedEvents = observed
      .filter(
        (output): output is Extract<HarnessOutput, { kind: "event" }> => output.kind === "event",
      )
      .map((output) => output.event);
    expect(completedEvents).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: "background-subagent",
      status: "completed",
      resultSummary: "finished in background",
    });
    expect(completedEvents.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(await opened.value.readSnapshot()).toEqual(beforeBackground);
    await opened.value.close();
    await adapter.close();
  });

  it("keeps idle notifications from multiple Subagents out of Root history", async () => {
    const transport = new FakeOmpTransport();
    const dependencies: OmpAdapterDependencies = {
      createTransport: (options: OmpRpcSessionOptions) => {
        transport.onSubagentEvent = options.onSubagentEvent ?? null;
        return transport;
      },
    };
    const adapter = new OmpAdapter({}, dependencies);
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const observed = outputs(opened.value);
    await opened.value.execute({
      type: "turn.start",
      turnId: "turn-background-parent" as HostTurnId,
      input: [{ type: "text", text: "prime background subscription" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    transport.onSubagentEvent?.({
      type: "subagent.started",
      callId: "background-tool-1",
      nativeSubagentId: "background-subagent-1",
      description: "First background task",
      background: true,
    });
    transport.onSubagentEvent?.({
      type: "subagent.started",
      callId: "background-tool-2",
      nativeSubagentId: "background-subagent-2",
      description: "Second background task",
      background: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    transport.onSubagentEvent?.({
      type: "subagent.completed",
      callId: "background-tool-1",
      nativeSubagentId: "background-subagent-1",
      isError: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const afterFirst = observed
      .filter(
        (output): output is Extract<HarnessOutput, { kind: "event" }> => output.kind === "event",
      )
      .map((output) => output.event);
    const autonomousTurnIds = afterFirst
      .filter(
        (event): event is Extract<typeof event, { type: "turn.autonomous.started" }> =>
          event.type === "turn.autonomous.started",
      )
      .map((event) => event.turnId);
    expect(autonomousTurnIds).toEqual([]);
    expect(afterFirst).toContainEqual(
      expect.objectContaining({
        type: "subagent.state.changed",
        nativeSubagentId: "background-subagent-1",
        status: "completed",
      }),
    );
    transport.onSubagentEvent?.({
      type: "subagent.completed",
      callId: "background-tool-2",
      nativeSubagentId: "background-subagent-2",
      isError: true,
      resultSummary: "failed",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const events = observed
      .filter(
        (output): output is Extract<HarnessOutput, { kind: "event" }> => output.kind === "event",
      )
      .map((output) => output.event);
    expect(events.filter((event) => event.type === "turn.autonomous.started")).toHaveLength(0);
    expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(observed).toContainEqual({
      kind: "event",
      event: {
        type: "subagent.state.changed",
        nativeSubagentId: "background-subagent-2",
        status: "failed",
        resultSummary: "failed",
      },
    });
    await opened.value.close();
    await adapter.close();
  });

  it.each([false, true])("selects the exact native Model (collision: %s)", async (collision) => {
    const transport = new FakeOmpTransport();
    const native = { provider: "example/team", id: "family/model A:1" };
    const other = { provider: "example", id: "team/family/model A:1" };
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue(
      [{ provider: "synthetic", id: "model" }, native, ...(collision ? [other] : [])].map(
        (entry) => ({ ...entry, reasoning: true }),
      ),
    );
    const selectModel = vi
      .spyOn(transport as OmpTurnTransport, "selectModel")
      .mockImplementation(async ({ provider, id }) => {
        transport.state = { ...transport.state, provider, modelId: id };
        return transport.state;
      });
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    try {
      await opened.value.readSnapshot();
      const readable = harnessModelRefSchema.parse({ id: "example/team/family/model A:1" });
      const encoded = harnessModelRefSchema.parse({
        id: `omp-model-v1.${Buffer.from(JSON.stringify([native.provider, native.id])).toString("base64url")}`,
      });
      const ambiguousOrLegacy = collision ? readable : encoded;
      await expect(
        opened.value.execute({ type: "model.select", model: ambiguousOrLegacy }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "invalidRequest" },
      });
      expect(selectModel).not.toHaveBeenCalled();
      const model = collision ? encoded : readable;
      await expect(opened.value.execute({ type: "model.select", model })).resolves.toMatchObject({
        ok: true,
      });
      expect(selectModel).toHaveBeenCalledWith(native);
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { state: { effectiveModel: model } },
      });
    } finally {
      await adapter.close();
    }
  });

  it("forwards Model and Thinking selection during a Turn without admitting another Turn", async () => {
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    vi.spyOn(transport, "getAvailableModels").mockResolvedValue([
      { provider: "synthetic", id: "model", reasoning: true },
      { provider: "synthetic", id: "other", reasoning: true },
      codexModel,
    ]);
    const selectModel = vi.spyOn(transport, "selectModel");
    const selectThinking = vi.spyOn(transport, "selectThinkingOption");
    vi.spyOn(transport, "getAvailableThinkingLevels").mockResolvedValue([
      harnessThinkingOptionIdSchema.parse("off"),
      harnessThinkingOptionIdSchema.parse("high"),
    ]);
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    await adapter.inspect({ cwd: "/synthetic" });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    await session.execute({
      type: "turn.start",
      turnId: "active-config" as HostTurnId,
      input: [{ type: "text", text: "go" }],
    });
    await expect(
      session.execute({
        type: "model.select",
        model: encodeOmpModelRef({ ...codexModel, serviceTier: "priority" }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(selectModel).not.toHaveBeenCalled();
    const model = encodeOmpModelRef({ provider: "synthetic", id: "other" });
    await expect(session.execute({ type: "model.select", model })).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(selectModel).toHaveBeenCalled();
    expect(selectThinking).toHaveBeenCalled();
    await expect(
      session.execute({
        type: "turn.start",
        turnId: "duplicate-config" as HostTurnId,
        input: [{ type: "text", text: "go" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    transport.succeed("done");
    await session.close();
    await adapter.close();
  });

  it("restarts an idle OMP Session on the same sessionFile to pick up newly configured Models, preserves busy Turns, and avoids retry loops on invalid Models", async () => {
    const addedModel: OmpNativeModel = {
      provider: "cpa",
      id: "gpt-6.3-astra",
      reasoning: true,
    };
    let configUpdated = false;
    let sharedHistory: OmpSessionHistory = { entries: [], leafId: null };
    let nextTurnOrdinal = 0;
    const created: Array<{
      transport: RestartableOmpTransport;
      options: OmpRpcSessionOptions;
      completeTurn: (text: string) => void;
    }> = [];
    const adapter = new OmpAdapter(
      {},
      {
        createTransport: (options) => {
          const transport = new RestartableOmpTransport();
          transport.autoCompleteTurn = false;
          transport.history = structuredClone(sharedHistory);
          const hasNewModel = configUpdated;
          vi.spyOn(transport, "getAvailableModels").mockResolvedValue(
            hasNewModel
              ? [{ provider: "synthetic", id: "model", reasoning: true }, addedModel]
              : [{ provider: "synthetic", id: "model", reasoning: true }],
          );
          const completeTurn = (text: string) => {
            nextTurnOrdinal += 1;
            const userId = `user-${nextTurnOrdinal}`;
            const assistantId = `assistant-${nextTurnOrdinal}`;
            const entries = [
              ...transport.history.entries,
              {
                id: userId,
                parentId: transport.history.leafId,
                type: "message",
                message: { role: "user", content: [{ type: "text", text }] },
              },
              {
                id: assistantId,
                parentId: userId,
                type: "message",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text }],
                  stopReason: "stop",
                },
              },
            ];
            transport.history = { entries, leafId: assistantId };
            sharedHistory = structuredClone(transport.history);
            transport.completeWithoutHistory({ text, cancelled: false, agentInvoked: true });
          };
          created.push({ transport, options, completeTurn });
          return transport;
        },
      },
    );
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();
    const waitTurnCompleted = async () => {
      for (;;) {
        const event = await nextEvent(iterator);
        if (event.type === "turn.completed") return event;
      }
    };

    // Run one Turn so the session has persisted history on sessionFile.
    await session.execute({
      type: "turn.start",
      turnId: "omp-before-config" as HostTurnId,
      input: [{ type: "text", text: "first" }],
    });
    created[0]?.completeTurn("first");
    expect(await waitTurnCompleted()).toMatchObject({
      type: "turn.completed",
      turnId: "omp-before-config",
      outcome: { status: "succeeded" },
    });

    // User adds a new model to OMP config and refreshes.
    configUpdated = true;
    const newModelRef = encodeOmpModelRef(addedModel);

    // While busy, selecting an unlisted Model must return sessionBusy and keep the running process.
    await session.execute({
      type: "turn.start",
      turnId: "omp-busy-turn" as HostTurnId,
      input: [{ type: "text", text: "busy" }],
    });
    await expect(
      session.execute({ type: "model.select", model: newModelRef }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy", retryable: true },
    });
    expect(created[0]?.transport.closed).toBe(false);
    created[0]?.completeTurn("busy");
    expect(await waitTurnCompleted()).toMatchObject({
      type: "turn.completed",
      turnId: "omp-busy-turn",
      outcome: { status: "succeeded" },
    });

    // Once idle, switching to the newly added Model restarts on the same sessionFile and succeeds.
    await expect(session.execute({ type: "model.select", model: newModelRef })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(created[0]?.transport.closed).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[1]?.options.sessionFile).toBe("/synthetic/omp-parent.jsonl");
    const afterRestart = await session.readSnapshot();
    expect(afterRestart).toMatchObject({
      ok: true,
      value: { state: { effectiveModel: newModelRef } },
    });
    if (afterRestart.ok) {
      expect(afterRestart.value.turns).toHaveLength(2);
    }

    // A genuinely invalid Model restarts at most once and returns invalidRequest cleanly.
    const invalidRef = encodeOmpModelRef({ provider: "cpa", id: "missing-model" });
    await expect(
      session.execute({ type: "model.select", model: invalidRef }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(created).toHaveLength(3);
    expect(created[2]?.options.sessionFile).toBe("/synthetic/omp-parent.jsonl");
    await session.close();
    await adapter.close();
  });

  it("preserves draft Model selection on invalid reload and keeps recovered OMP Session alive after candidate RPC fault", async () => {
    const modelA: OmpNativeModel = { provider: "synthetic", id: "model", reasoning: true };
    const modelB: OmpNativeModel = { provider: "synthetic", id: "other", reasoning: true };
    const draftTransports: RestartableOmpTransport[] = [];
    const draftAdapter = new OmpAdapter(
      {},
      {
        createTransport: () => {
          const transport = new RestartableOmpTransport();
          vi.spyOn(transport, "getAvailableModels").mockResolvedValue([modelA, modelB]);
          draftTransports.push(transport);
          return transport;
        },
      },
    );
    const draftOpened = await draftAdapter.open({ kind: "create", cwd: "/synthetic" });
    if (!draftOpened.ok) throw new Error(draftOpened.error.message);
    const draftSession = draftOpened.value;
    const refB = encodeOmpModelRef(modelB);
    await expect(draftSession.execute({ type: "model.select", model: refB })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    // Invalid model on an unpersisted draft must restore model B rather than resetting to default model A.
    await expect(
      draftSession.execute({
        type: "model.select",
        model: encodeOmpModelRef({ provider: "cpa", id: "missing" }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(draftTransports).toHaveLength(2);
    expect(draftTransports[1]?.state.modelId).toBe("other");
    await expect(draftSession.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { state: { effectiveModel: refB } },
    });
    await draftAdapter.close();

    // Candidate OmpRpcFaultError when recovery succeeds must NOT fault or close the recovered Session.
    const recoveryTransports: RestartableOmpTransport[] = [];
    const recoveryAdapter = new OmpAdapter(
      {},
      {
        createTransport: () => {
          const transport = new RestartableOmpTransport();
          transport.autoCompleteTurn = false;
          if (recoveryTransports.length === 1) {
            vi.spyOn(transport, "getAvailableModels").mockRejectedValueOnce(
              new OmpRpcFaultError("protocolError", "candidate missing models"),
            );
          } else {
            vi.spyOn(transport, "getAvailableModels").mockResolvedValue([modelA, modelB]);
          }
          recoveryTransports.push(transport);
          return transport;
        },
      },
    );
    const recOpened = await recoveryAdapter.open({ kind: "create", cwd: "/synthetic" });
    if (!recOpened.ok) throw new Error(recOpened.error.message);
    const recSession = recOpened.value;
    await recSession.execute({
      type: "turn.start",
      turnId: "rec-turn-1" as HostTurnId,
      input: [{ type: "text", text: "hi" }],
    });
    recoveryTransports[0]?.succeed("hi");
    await vi.waitFor(async () => {
      expect((await recSession.readSnapshot()).ok).toBe(true);
    });
    await expect(
      recSession.execute({
        type: "model.select",
        model: encodeOmpModelRef({ provider: "cpa", id: "unlisted" }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    // Recovery transport (index 2) remains open and usable.
    expect(recoveryTransports).toHaveLength(3);
    expect(recoveryTransports[2]?.closed).toBe(false);
    await expect(recSession.execute({ type: "model.select", model: refB })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    await recoveryAdapter.close();
  });

  it.each([
    { options: ["Approve", "Deny"], actionId: "allow-once", expected: "Approve" },
    {
      approval: true,
      options: ["Approve", "Approve edits for this session", "Deny"],
      actionId: "session-1",
      expected: "Approve edits for this session",
    },
    {
      approval: true,
      options: ["Approve", "Always Approve", "Approve Once", "Deny"],
      actionId: "allow-once",
      expected: "Approve Once",
    },
  ])(
    "returns the exact native approval for $options",
    async ({ options, actionId, expected, ...flags }) => {
      const transport = new FakeOmpTransport();
      transport.autoCompleteTurn = false;
      const adapter = new OmpAdapter({}, { createTransport: () => transport });
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const iterator = opened.value.outputs[Symbol.asyncIterator]();
      await opened.value.execute({
        type: "turn.start",
        turnId: "turn-approval" as HostTurnId,
        input: [{ type: "text", text: "write" }],
      });
      const started = await nextEvent(iterator);
      if (started.type === "session.state.changed") await nextEvent(iterator);
      await nextEvent(iterator);

      transport.event({
        type: "interaction.requested",
        request: {
          requestId: "approval-1",
          method: "select",
          title: "Approve write?",
          options,
          ...flags,
        },
      });
      const output = await nextOutput(iterator);
      if (output.kind !== "interaction" || output.interaction.type !== "approval")
        throw new Error("Missing approval");
      expect(output.interaction.title).toBe("Approve write?");
      expect(output.interaction.actions.map((action) => action.label)).toEqual(options);
      expect(output.interaction.actions).toContainEqual({
        id: "deny",
        label: "Deny",
        effect: "deny",
      });
      expect(output.interaction.actions.find((action) => action.id === actionId)?.effect).toBe(
        actionId === "allow-once" ? "allowOnce" : "allowForSession",
      );
      await expect(
        opened.value.execute({
          type: "interaction.respond",
          interactionId: output.interaction.interactionId,
          response: { type: "approval", actionId },
        }),
      ).resolves.toEqual({ ok: true, value: { accepted: true } });
      expect(transport.respondToInteraction).toHaveBeenCalledWith({
        requestId: "approval-1",
        value: expected,
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "interaction.closed",
        interactionId: output.interaction.interactionId,
        reason: "responded",
      });

      transport.succeed("changed");
      await opened.value.close();
      await adapter.close();
    },
  );

  it("projects native questions with descriptions and validates answers before responding", async () => {
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute({
      type: "turn.start",
      turnId: "question" as HostTurnId,
      input: [{ type: "text", text: "choose" }],
    });
    const started = await nextEvent(iterator);
    if (started.type === "session.state.changed") await nextEvent(iterator);
    await nextEvent(iterator);
    transport.event({
      type: "interaction.requested",
      request: {
        requestId: "question-1",
        method: "select",
        title: "Storage?",
        options: ["JSON", "SQLite"],
        optionDetails: [{ description: "Portable file" }, {}],
      },
    });
    const output = await nextOutput(iterator);
    if (output.kind !== "interaction") throw new Error("Missing question");
    expect(output.interaction).toMatchObject({
      type: "question",
      questions: [
        {
          type: "choice",
          prompt: "Storage?",
          options: [
            { value: "JSON", label: "JSON", description: "Portable file" },
            { value: "SQLite", label: "SQLite" },
          ],
        },
      ],
    });
    const respond = (answers: string[]) =>
      session.execute({
        type: "interaction.respond",
        interactionId: output.interaction.interactionId,
        response: { type: "question", answers: { answer: answers } },
      });
    expect(await respond(["unsupported"])).toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(transport.respondToInteraction).not.toHaveBeenCalled();
    expect(await respond(["SQLite"])).toMatchObject({ ok: true });
    expect(transport.respondToInteraction).toHaveBeenCalledWith({
      requestId: "question-1",
      value: "SQLite",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      reason: "responded",
    });
    expect(await respond(["JSON"])).toMatchObject({ ok: false, error: { code: "invalidState" } });
    transport.succeed("chosen");
    await adapter.close();
  });

  it("projects a native Edit File Change from numbered details.diff without faulting the Session", async () => {
    const transport = new FakeOmpTransport();
    transport.autoCompleteTurn = false;
    const adapter = new OmpAdapter({}, { createTransport: () => transport });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    const accepted = await opened.value.execute({
      type: "turn.start",
      turnId: "turn-edit" as HostTurnId,
      input: [{ type: "text", text: "edit" }],
    });
    expect(accepted).toEqual({ ok: true, value: { turnId: "turn-edit" } });
    const started = await nextEvent(iterator);
    if (started.type === "session.state.changed") {
      expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    } else {
      expect(started).toMatchObject({ type: "turn.started" });
    }
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage" },
    });

    transport.event({
      type: "tool.started",
      callId: "edit-1",
      toolName: "edit",
      arguments: {
        i: "Adding tiny test marker",
        input: "[docs/archive/README.md#6F1B]\nPUT >3:\n+\n+test-marker\n",
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "commandExecution", command: expect.stringContaining("edit") },
    });

    transport.event({
      type: "tool.completed",
      callId: "edit-1",
      toolName: "edit",
      result: {
        content: [{ type: "text", text: "edited" }],
        details: {
          diff: " 1|# Archive\n 2|\n 3|Current documents.\n+4|\n+5|test-marker",
          path: "docs/archive/README.md",
          oldText: "# Archive\n\nCurrent documents.\n",
          newText: "# Archive\n\nCurrent documents.\n\ntest-marker\n",
        },
      },
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "commandExecution", command: expect.stringContaining("edit") },
        outcome: { status: "succeeded" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "fileChange",
        changes: [
          {
            path: "docs/archive/README.md",
            kind: "update",
            unifiedDiff: expect.stringContaining("test-marker"),
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "fileChange" }, outcome: { status: "succeeded" } },
    });

    transport.succeed("changed");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { nativeRef: { nativeSessionId: "omp-parent" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await opened.value.close();
    await adapter.close();
  });

  it("reads a persisted OMP Session snapshot cold from disk without creating a transport", async () => {
    const cwd = path.join(tmpdir(), `codexhost-omp-cold-read-${randomUUID()}`);
    await mkdir(cwd, { recursive: true });
    const sessionFile = path.join(cwd, "cold.jsonl");
    const createTransport = vi.fn(() => new FakeOmpTransport());
    const adapter = new OmpAdapter({}, { createTransport });
    try {
      const entries = [
        { type: "session", id: "omp-cold-1", cwd },
        {
          type: "message",
          id: "u1",
          parentId: null,
          message: { role: "user", content: [{ type: "text", text: "cold question" }] },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "cold answer" }],
          },
        },
      ];
      await writeFile(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      const nativeRef = nativeSessionRefSchema.parse({
        harnessId: "omp",
        nativeSessionId: "omp-cold-1",
        locator: { sessionFile },
        formatVersion: 1,
      });
      const result = await adapter.readSnapshot({ nativeRef, cwd });
      expect(result).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              nativeTurnRef: { nativeTurnKey: "u1" },
              outcome: { status: "succeeded" },
            },
          ],
        },
      });
      expect(JSON.stringify(result)).toContain("cold answer");
      await expect(
        adapter.readSnapshot({
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: "omp",
            nativeSessionId: "missing",
            locator: { sessionFile: path.join(cwd, "missing.jsonl") },
            formatVersion: 1,
          }),
          cwd,
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
      await expect(
        adapter.readSnapshot({
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: "omp",
            nativeSessionId: "no-locator",
            formatVersion: 1,
          }),
          cwd,
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
      expect(createTransport).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
