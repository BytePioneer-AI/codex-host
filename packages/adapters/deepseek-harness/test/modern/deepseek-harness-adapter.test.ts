import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { nativeCheckpointRefSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";
import { DeepSeekHarnessAdapter } from "../../src/deepseek-harness-adapter.js";

import {
  ModernDeepSeekHarnessAdapter,
  type ModernConnectionLike,
} from "../../src/modern/deepseek-harness-adapter.js";
import { ModernRemoteConnectionError } from "../../src/modern/remote-connection.js";
import type { ModernRemoteFailure, ModernRemoteResult } from "../../src/modern/wire.js";

/** Lifecycle assertions skip Host usage metering events, which have their own tests. */
function lifecycleOutputs(session: {
  outputs: AsyncIterable<HarnessOutput>;
}): AsyncIterator<HarnessOutput> {
  const iterator = session.outputs[Symbol.asyncIterator]();
  return {
    async next() {
      for (;;) {
        const next = await iterator.next();
        if (
          next.done ||
          next.value.kind !== "event" ||
          (next.value.event.type !== "usage.request" && next.value.event.type !== "usage.history")
        )
          return next;
      }
    },
    return: async (value?: unknown) =>
      (await iterator.return?.(value)) ?? { done: true, value: undefined },
  };
}

/** The CLI release the install guide pins; every profile binds its probed version. */
const DSH_VERSION = "0.2.0-rc.2";

class Feed implements AsyncIterable<unknown>, AsyncIterator<unknown> {
  readonly #items: IteratorResult<unknown>[] = [];
  #pending: ((item: IteratorResult<unknown>) => void) | undefined;
  #done = false;
  #returned = false;
  returnCalls = 0;
  readonly seen: unknown[] = [];

  constructor(readonly onReturn: () => void = () => undefined) {}

  push(value: unknown): void {
    if (this.#done) return;
    this.seen.push(value);
    this.#deliver({ done: false, value });
  }

  finish(): void {
    if (this.#done) return;
    this.#done = true;
    this.#deliver({ done: true, value: undefined });
  }

  next(): Promise<IteratorResult<unknown>> {
    const item = this.#items.shift();
    if (item) return Promise.resolve(item);
    if (this.#done) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => {
      this.#pending = resolve;
    });
  }

  return(): Promise<IteratorResult<unknown>> {
    if (this.#returned) return Promise.resolve({ done: true, value: undefined });
    this.#returned = true;
    this.returnCalls += 1;
    this.onReturn();
    this.finish();
    return Promise.resolve({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this;
  }

  #deliver(item: IteratorResult<unknown>): void {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) pending(item);
    else this.#items.push(item);
  }
}

interface CallRecord {
  readonly endpoint: string;
  readonly args: Readonly<Record<string, unknown>>;
}

class FakeConnection implements ModernConnectionLike {
  readonly calls: CallRecord[] = [];
  readonly streams: CallRecord[] = [];
  readonly timeline: string[] = [];
  readonly control = new Feed(() => this.timeline.push("control.return"));
  readonly events: Feed;
  readonly replacementEvents: Feed[] = [];
  readonly follows = new Map<string, Feed>();
  readonly journalSnapshots = new Map<string, Record<string, unknown>>();
  readonly journalSnapshotQueues = new Map<string, Record<string, unknown>[]>();
  readonly followFailureQueues = new Map<string, Array<Error | undefined>>();
  readonly modelSelections = new Map<string, Record<string, string> | null>();
  readonly permissionSelections = new Map<string, string>();
  readonly faultListeners = new Set<(error: ModernRemoteConnectionError) => void>();
  connectCalls = 0;
  closeCalls = 0;
  readonly openWebUi = vi.fn(() => Promise.resolve());
  readonly flushSession = vi.fn(() => Promise.resolve());
  readonly setSessionEnvironment = vi.fn((_sessionId: string, _environment?: NodeJS.ProcessEnv) =>
    Promise.resolve(),
  );
  updateQueueResult: ModernRemoteResult<unknown> = { ok: true, value: { accepted: true } };
  stderrTail = "";
  autoOpenJournal = true;
  permissionModesEnabled = false;
  validUnattendedFacts = true;
  eventOpenCount = 0;
  forkResult: ModernRemoteResult<unknown> = {
    ok: true,
    value: { sessionId: "session-forked" },
  };
  sessionListResult: ModernRemoteResult<unknown> = { ok: true, value: { items: [] } };
  forkResponse: Promise<ModernRemoteResult<unknown>> | undefined;
  cancelResponse: Promise<ModernRemoteResult<unknown>> | undefined;
  closeError: Error | undefined;
  closeResult: Promise<void> | undefined;
  processStopped = false;

  constructor(events?: Feed) {
    this.events = events ?? new Feed(() => this.timeline.push("events.return"));
    this.control.push(controlBaseline());
    if (events) return;
    this.events.push({
      type: "ready",
      clientId: "client-1",
      host: { home: String.raw`C:\Users\fixture` },
    });
  }

  connect(): Promise<void> {
    this.connectCalls += 1;
    this.timeline.push("connect");
    return Promise.resolve();
  }

  onFault(listener: (error: ModernRemoteConnectionError) => void): () => void {
    this.faultListeners.add(listener);
    return () => this.faultListeners.delete(listener);
  }

  call<T>(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<ModernRemoteResult<T>> {
    this.calls.push({ endpoint, args });
    this.timeline.push(endpoint);
    if (endpoint === "session/modelCatalog") {
      return Promise.resolve({ ok: true, value: catalogValue() } as ModernRemoteResult<T>);
    }
    if (endpoint === "session/list") {
      return Promise.resolve(this.sessionListResult as ModernRemoteResult<T>);
    }
    if (endpoint === "permissionPresets/catalog") {
      return Promise.resolve(
        (this.permissionModesEnabled
          ? { ok: true, value: permissionCatalog() }
          : {
              ok: false,
              error: {
                code: "gateway/service-unavailable",
                message: 'active Service "permissionPresets" is unavailable',
                details: {},
              },
            }) as ModernRemoteResult<T>,
      );
    }
    if (endpoint === "session/create") {
      const request = args.request as { sessionId: string; agentPreset?: string };
      this.modelSelections.set(request.sessionId, null);
      if (this.permissionModesEnabled) {
        this.permissionSelections.set(request.sessionId, "workspace-write");
      }
      if (this.permissionModesEnabled) {
        this.control.push({
          type: "projection",
          sessionId: request.sessionId,
          key: "permissions",
          value: permissionProjection("workspace-write"),
          seq: 0,
        });
      }
      return Promise.resolve({
        ok: true,
        value: {
          sessionId: request.sessionId,
          ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
        },
      } as ModernRemoteResult<T>);
    }
    if (endpoint === "session/fork") {
      return (this.forkResponse ?? Promise.resolve(this.forkResult)) as Promise<
        ModernRemoteResult<T>
      >;
    }
    if (endpoint === "session/updateQueue") {
      return Promise.resolve(this.updateQueueResult as ModernRemoteResult<T>);
    }
    if (endpoint === "session/selectModel") {
      const request = args.request as {
        sessionId: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
      };
      const selected = {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      };
      this.modelSelections.set(request.sessionId, selected);
      this.control.push({
        type: "projection",
        sessionId: request.sessionId,
        key: "modelSelection",
        value: { lastUsed: null, next: selected },
        seq: 1,
      });
      return Promise.resolve({ ok: true, value: { selected } } as ModernRemoteResult<T>);
    }
    if (endpoint === "commands/execute") {
      const request = args as { agentId: string; line: string };
      const permissionModeId = request.line.startsWith("/permission ")
        ? request.line.slice("/permission ".length)
        : undefined;
      if (!permissionModeId || !this.permissionModesEnabled) {
        return Promise.resolve({ ok: true, value: undefined } as ModernRemoteResult<T>);
      }
      this.permissionSelections.set(request.agentId, permissionModeId);
      this.control.push({
        type: "projection",
        sessionId: request.agentId,
        key: "permissions",
        value: permissionProjection(permissionModeId),
        seq: 1,
      });
      return Promise.resolve({
        ok: true,
        value: {
          commandId: `permission-${permissionModeId}`,
          result: { kind: "success", text: `preset ${permissionModeId}` },
        },
      } as ModernRemoteResult<T>);
    }
    if (endpoint === "session/cancel" && this.cancelResponse) {
      return this.cancelResponse as Promise<ModernRemoteResult<T>>;
    }
    if (endpoint === "session/cancel") {
      const request = args.request as { sessionId: string };
      const feed = this.follows.get(request.sessionId);
      const entries = (feed?.seen ?? [])
        .map(
          (value) =>
            (value as { event: { seq: number; type: string; data: Record<string, unknown> } })
              .event,
        )
        .filter(Boolean);
      const turn = entries.findLast((entry) => entry.type === "turn/start");
      const ended = entries.findLast((entry) => entry.type === "turn/end");
      if (feed && turn && (!ended || turn.seq > ended.seq)) {
        let seq = (entries.at(-1)?.seq ?? 0) + 1;
        const step = entries.findLast((entry) => entry.type === "step/start");
        const stepEnd = entries.findLast((entry) => entry.type === "step/end");
        if (step && (!stepEnd || step.seq > stepEnd.seq))
          feed.push(liveEvent(seq++, "step/end", { turn: turn.data.turn, step: step.data.step }));
        feed.push(
          liveEvent(seq, "turn/end", {
            turn: turn.data.turn,
            reason: { kind: "aborted", reason: { kind: "user" } },
          }),
        );
      }
    }
    if (endpoint === "session/prompt" || endpoint === "session/cancel") {
      return Promise.resolve({ ok: true, value: { accepted: true } } as ModernRemoteResult<T>);
    }
    if (endpoint === "$events/result") {
      return Promise.resolve({ ok: true, value: undefined } as ModernRemoteResult<T>);
    }
    return Promise.reject(new Error(`unexpected call: ${endpoint}`));
  }

  openStream<T>(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): AsyncIterable<T> {
    this.streams.push({ endpoint, args });
    this.timeline.push(endpoint);
    if (endpoint === "session/control") return this.control as AsyncIterable<T>;
    if (endpoint === "$events") {
      const feed =
        this.eventOpenCount++ === 0 ? this.events : (this.replacementEvents.shift() ?? this.events);
      return feed as AsyncIterable<T>;
    }
    if (endpoint === "session/follow") {
      const request = args.request as {
        address: { sessionId: string };
      };
      const sessionId = request.address.sessionId;
      const failure = this.followFailureQueues.get(sessionId)?.shift();
      if (failure) throw failure;
      const feed = new Feed(() => {
        signal?.removeEventListener("abort", onAbort);
        this.timeline.push(`follow.return:${sessionId}`);
      });
      function onAbort(): void {
        void feed.return();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      this.follows.set(sessionId, feed);
      if (this.autoOpenJournal) this.openJournal(sessionId, feed);
      return feed as AsyncIterable<T>;
    }
    throw new Error(`unexpected stream: ${endpoint}`);
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    this.timeline.push("connection.close");
    this.control.finish();
    this.events.finish();
    for (const feed of this.follows.values()) feed.finish();
    if (this.closeResult) return this.closeResult;
    return this.closeError ? Promise.reject(this.closeError) : Promise.resolve();
  }

  openJournal(sessionId: string, feed = this.follows.get(sessionId)): void {
    if (!feed) throw new Error("missing follow feed");
    const follow = this.streams.findLast(({ endpoint, args }) => {
      if (endpoint !== "session/follow") return false;
      const request = args.request as { address: { sessionId: string } };
      return request.address.sessionId === sessionId;
    });
    const request = follow?.args.request as { address: { sessionId: string } } | undefined;
    if (!request) throw new Error("missing follow request");
    const cwd = this.expectedCwds.get(sessionId);
    const queued = this.journalSnapshotQueues.get(sessionId)?.shift();
    feed.push(
      queued ??
        this.journalSnapshots.get(sessionId) ??
        journalSnapshot(
          sessionId,
          cwd,
          this.modelSelections.get(sessionId) ?? null,
          this.permissionModesEnabled ? this.permissionSelections.get(sessionId) : undefined,
          this.validUnattendedFacts,
        ),
    );
  }

  readonly expectedCwds = new Map<string, string>();

  fault(error: ModernRemoteConnectionError): void {
    for (const listener of this.faultListeners) listener(error);
  }

  queueEventReplacement(clientId: string): Feed {
    const feed = new Feed(() => this.timeline.push("events.return"));
    feed.push({
      type: "ready",
      clientId,
      host: { home: String.raw`C:\Users\fixture` },
    });
    this.replacementEvents.push(feed);
    return feed;
  }
}

/** DSH's process-level preset catalog. */
function permissionCatalog(): Record<string, unknown> {
  const options = ["workspace-write", "danger-full-access"].map((value) => ({
    value,
    name: value,
  }));
  return { options, defaultOptions: options, defaultPreset: "workspace-write" };
}

/** V4 projects only the current value; its options come from the catalog. */
function permissionProjection(currentValue: string): Record<string, unknown> {
  return { currentValue };
}

function catalogValue(): Record<string, unknown> {
  return {
    default: { provider: "provider", model: "model", reasoningEffort: "high" },
    routableProviders: ["provider"],
    groups: [
      {
        id: "provider",
        name: "Provider",
        models: [
          {
            id: "model",
            name: "Model",
            reasoning: {
              efforts: [{ id: "high", name: "High" }],
              defaultEffort: "high",
            },
          },
        ],
      },
    ],
    failures: [],
  };
}

function controlBaseline(): Record<string, unknown> {
  return { type: "baseline", value: { projections: {} } };
}

function journalSnapshot(
  sessionId: string,
  cwd: string | undefined,
  selection: Record<string, string> | null,
  permissionModeId: string | undefined,
  validUnattendedFacts: boolean,
): Record<string, unknown> {
  const events: Array<{ type: string; seq: number; time: number; data: Record<string, unknown> }> =
    [{ type: "agent-preset/selected", seq: 0, time: 1, data: { agentPreset: "standard" } }];
  if (permissionModeId) {
    events.push(
      {
        type: "permission/preset",
        seq: events.length,
        time: events.length + 1,
        data: { preset: permissionModeId },
      },
      {
        type: "sandbox/mode",
        seq: events.length + 1,
        time: events.length + 2,
        data: { mode: permissionModeId },
      },
      {
        type: "approval/policy",
        seq: events.length + 2,
        time: events.length + 3,
        data: {
          policy:
            permissionModeId === "danger-full-access" && validUnattendedFacts ? "never" : "ask",
        },
      },
    );
  }
  if (selection) {
    events.push({
      type: "model/selection",
      seq: events.length,
      time: events.length + 1,
      data: selection,
    });
  }
  const cursor = events.length - 1;
  return {
    type: "snapshot",
    header: {
      version: 4,
      id: sessionId,
      createdAt: 1,
      ...(cwd === undefined ? {} : { cwd }),
      isSeeded: false,
      delegationDepth: 0,
    },
    cursor,
    records: events.map((event) => ({ type: "event", event })),
    hasMore: false,
    projections: {
      asOfSeq: cursor,
      values: {
        modelSelection: { lastUsed: null, next: selection },
        ...(permissionModeId ? { permissions: permissionProjection(permissionModeId) } : {}),
      },
    },
    assistantStream: { revision: 0 },
  };
}

function exactJournalSnapshot(input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly events: readonly Record<string, unknown>[];
  readonly parentSession?: string;
  /** DSH 0.2.2 seeds ordinary Fork children without recording their source. */
  readonly isSeeded?: boolean;
  readonly headerAgentPreset?: string;
  readonly agentPreset?: string | null;
}): Record<string, unknown> {
  const cursor = input.events.length - 1;
  return {
    type: "snapshot",
    header: {
      version: 4,
      id: input.sessionId,
      createdAt: 1,
      cwd: input.cwd,
      isSeeded: input.isSeeded ?? input.parentSession !== undefined,
      delegationDepth: 0,
      ...(input.parentSession ? { parentSession: input.parentSession } : {}),
      ...(input.headerAgentPreset === undefined ? {} : { agentPreset: input.headerAgentPreset }),
    },
    cursor,
    records: input.events.map((event) => ({ type: "event", event })),
    hasMore: false,
    projections: {
      asOfSeq: cursor,
      values: {
        modelSelection: { lastUsed: null, next: null },
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      },
    },
    assistantStream: { revision: 0 },
  };
}

function exactJournalEvent(
  seq: number,
  type: string,
  data: Readonly<Record<string, unknown>>,
  surface = false,
): Record<string, unknown> {
  return {
    type,
    seq,
    time: seq + 10,
    data,
    ...(surface ? { surfaceOp: "append" } : {}),
  };
}

function forkRefs(sourceSessionId: string, seq: number) {
  return {
    sourceRef: nativeSessionRefSchema.parse({
      harnessId: "deepseek-harness",
      nativeSessionId: sourceSessionId,
      formatVersion: 1,
      locator: { dshVersion: DSH_VERSION },
    }),
    checkpoint: nativeCheckpointRefSchema.parse({
      harnessId: "deepseek-harness",
      nativeSessionId: sourceSessionId,
      checkpointId: `v4-turn-end:${seq}`,
      formatVersion: 1,
      locator: { dshVersion: DSH_VERSION },
    }),
  };
}

function forkSourceEvents(): Record<string, unknown>[] {
  return [
    exactJournalEvent(0, "turn/start", { turn: 1 }),
    exactJournalEvent(
      1,
      "user/message",
      {
        id: "source-user-1",
        role: "user",
        content: [{ type: "text", text: "first" }],
        source: { kind: "user" },
      },
      true,
    ),
    exactJournalEvent(2, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    exactJournalEvent(3, "model/selection", {
      provider: "provider",
      model: "model",
      reasoningEffort: "high",
    }),
    exactJournalEvent(4, "permission/preset", { preset: "workspace-write" }),
    exactJournalEvent(5, "turn/start", { turn: 2 }),
    exactJournalEvent(
      6,
      "user/message",
      {
        id: "source-user-2",
        role: "user",
        content: [{ type: "text", text: "still running" }],
        source: { kind: "user" },
      },
      true,
    ),
  ];
}

function liveEvent(
  seq: number,
  type: string,
  data: Readonly<Record<string, unknown>>,
  surface = false,
): Record<string, unknown> {
  return {
    type: "event",
    event: { type, seq, time: seq + 10, data, ...(surface ? { surfaceOp: "append" } : {}) },
  };
}

function setup(
  uuids = ["created"],
  adapterOptions: Partial<ConstructorParameters<typeof ModernDeepSeekHarnessAdapter>[0]> = {},
  events?: Feed,
): {
  readonly adapter: ModernDeepSeekHarnessAdapter;
  readonly connection: FakeConnection;
} {
  const connection = new FakeConnection(events);
  const values = [...uuids];
  const adapter = new ModernDeepSeekHarnessAdapter(
    { command: "dsh", version: DSH_VERSION, ...adapterOptions },
    {
      randomUUID: () => values.shift() ?? "fallback",
      now: () => 1_000,
      createConnection: () => connection,
    },
  );
  return { adapter, connection };
}

describe("DSH V4 session operations", () => {
  const locator = { dshVersion: "0.1.7-rc.1" };

  it("binds create and resume to their caller environment and awaits revocation on close", async () => {
    const cwd = path.resolve("fixture-delegation");
    const { adapter, connection } = setup(["delegation"], { version: "0.2.2-rc.5" });
    connection.journalSnapshots.set(
      "session-delegation",
      exactJournalSnapshot({ sessionId: "session-delegation", cwd, events: [] }),
    );
    const firstEnvironment = { CODEXHOST_THREAD_ID: "first-thread" };
    const opened = await adapter.open({ kind: "create", cwd, environment: firstEnvironment });
    expect(opened.ok, opened.ok ? undefined : JSON.stringify(opened.error)).toBe(true);
    if (!opened.ok) {
      throw new Error("Session creation failed");
    }
    expect(connection.setSessionEnvironment).toHaveBeenLastCalledWith(
      "session-delegation",
      firstEnvironment,
    );
    const nativeRef = opened.value.initialState.nativeRef;
    if (!nativeRef) {
      throw new Error("Native Session reference missing");
    }
    let release: (() => void) | undefined;
    connection.setSessionEnvironment.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let closed = false;
    const closing = opened.value.close().then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(closed).toBe(false);
    const reopening = await adapter.open({
      kind: "resume",
      cwd,
      nativeRef,
      environment: { CODEXHOST_THREAD_ID: "premature-thread" },
    });
    if (reopening.ok) {
      await reopening.value.close();
    }
    release?.();
    await closing;
    expect(reopening).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(connection.setSessionEnvironment).toHaveBeenLastCalledWith("session-delegation");
    const secondEnvironment = { CODEXHOST_THREAD_ID: "second-thread" };
    const resumed = await adapter.open({
      kind: "resume",
      cwd,
      nativeRef,
      environment: secondEnvironment,
    });
    expect(resumed.ok).toBe(true);
    expect(connection.setSessionEnvironment).toHaveBeenLastCalledWith(
      "session-delegation",
      secondEnvironment,
    );
    if (resumed.ok) {
      connection.setSessionEnvironment.mockRejectedValueOnce(
        new ModernRemoteConnectionError("unavailable", "Delegation revocation failed"),
      );
      await expect(resumed.value.close()).rejects.toThrow("Delegation revocation failed");
    }
    connection.setSessionEnvironment.mockRejectedValueOnce(
      new ModernRemoteConnectionError("unavailable", "Delegation cleanup failed"),
    );
    const rejected = await adapter.open({
      kind: "resume",
      cwd,
      nativeRef,
      environment: {},
    });
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: "Delegation cleanup failed" },
    });
    await adapter.close();
  });

  it.each(["binding", "transport", "process"] as const)(
    "allows fault replacement only after native stop despite %s cleanup errors",
    async (failure) => {
      const connections: FakeConnection[] = [];
      const delegates: ModernDeepSeekHarnessAdapter[] = [];
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
      const adapter = new DeepSeekHarnessAdapter(
        {},
        {
          probeExecutable: async () => ({
            generation: "modern",
            version: "0.2.2-rc.5",
            command: { command: "dsh", arguments: [], kind: "dsh" },
          }),
          createModernAdapter: (options) => {
            const connection = new FakeConnection();
            connection.journalSnapshots.set(
              "session-replacement",
              exactJournalSnapshot({
                sessionId: "session-replacement",
                cwd: path.resolve("fixture-replace"),
                events: [],
              }),
            );
            connections.push(connection);
            const delegate = new ModernDeepSeekHarnessAdapter(options, {
              createConnection: () => connection,
              randomUUID: () => "replacement",
            });
            delegates.push(delegate);
            return delegate;
          },
        },
      );
      try {
        const opened = await adapter.open({ kind: "create", cwd: path.resolve("fixture-replace") });
        if (!opened.ok) {
          throw new Error(opened.error.message);
        }
        const connection = connections[0]!;
        const revocationError = new ModernRemoteConnectionError(
          "unavailable",
          "Binding cleanup unavailable",
        );
        connection.setSessionEnvironment.mockRejectedValue(revocationError);
        if (failure === "process") {
          connection.closeError = new Error("Managed process stop unconfirmed");
        } else if (failure === "transport") {
          connection.closeError = new Error("Socket cleanup failed");
          connection.processStopped = true;
        }
        connection.fault(new ModernRemoteConnectionError("processExited", "DSH exited"));
        await expect(opened.value.close()).rejects.toBe(revocationError);
        await expect(delegates[0]!.close()).rejects.toThrow("Binding cleanup unavailable");
        const reopened = await adapter.open({
          kind: "create",
          cwd: path.resolve("fixture-replace"),
        });
        if (failure === "process") {
          expect(reopened).toMatchObject({
            ok: false,
            error: { stage: "cleanup", retryable: true },
          });
          expect(connections).toHaveLength(1);
        } else {
          expect(reopened).toMatchObject({ ok: true });
          expect(connections).toHaveLength(2);
        }
        await expect(adapter.close()).rejects.toThrow(
          "DeepSeek Harness Adapter cleanup did not complete",
        );
      } finally {
        await adapter.close().catch(() => undefined);
        fetch.mockRestore();
      }
    },
  );

  it("retries a failed fault stop when the original Session closes before reopening", async () => {
    const connections: FakeConnection[] = [];
    const delegates: ModernDeepSeekHarnessAdapter[] = [];
    const cwd = path.resolve("fixture-session-close-retry");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: async () => ({
          generation: "modern",
          version: "0.2.2-rc.5",
          command: { command: "dsh", arguments: [], kind: "dsh" },
        }),
        createModernAdapter: (options) => {
          const connection = new FakeConnection();
          connection.journalSnapshots.set(
            "session-retry",
            exactJournalSnapshot({ sessionId: "session-retry", cwd, events: [] }),
          );
          connections.push(connection);
          const delegate = new ModernDeepSeekHarnessAdapter(options, {
            createConnection: () => connection,
            randomUUID: () => "retry",
          });
          delegates.push(delegate);
          return delegate;
        },
      },
    );
    try {
      const opened = await adapter.open({ kind: "create", cwd });
      if (!opened.ok) throw new Error(opened.error.message);
      await expect(
        opened.value.execute({
          type: "turn.start",
          turnId: "host-turn-close-retry" as never,
          input: [{ type: "text", text: "pending" }],
        }),
      ).resolves.toMatchObject({ ok: true });
      const first = connections[0]!;
      first.closeError = new Error("Managed process stop unconfirmed");
      first.fault(new ModernRemoteConnectionError("processExited", "DSH exited"));

      await expect(opened.value.close()).rejects.toThrow("Managed process stop unconfirmed");
      await new Promise<void>((resolve) => setImmediate(resolve));

      const blocked = await adapter.open({ kind: "create", cwd });
      expect(blocked).toMatchObject({
        ok: false,
        error: { stage: "cleanup", retryable: true },
      });
      expect(connections).toHaveLength(1);
      const attemptsWhileFailing = first.closeCalls;
      expect(attemptsWhileFailing).toBeGreaterThanOrEqual(2);

      first.closeError = undefined;
      await expect(opened.value.close()).resolves.toBeUndefined();
      expect(delegates[0]?.processStopped).toBe(true);
      expect(connections).toHaveLength(1);
      expect(first.closeCalls).toBeGreaterThan(attemptsWhileFailing);

      const recovered = await adapter.open({ kind: "create", cwd });
      expect(recovered.ok).toBe(true);
      expect(connections).toHaveLength(2);
    } finally {
      await adapter.close().catch(() => undefined);
      fetch.mockRestore();
    }
  });

  it("recovers replacement after a process cleanup retry confirms the old tree exited", async () => {
    const connections: FakeConnection[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    const adapter = new DeepSeekHarnessAdapter(
      {},
      {
        probeExecutable: async () => ({
          generation: "modern",
          version: "0.2.2-rc.5",
          command: { command: "dsh", arguments: [], kind: "dsh" },
        }),
        createModernAdapter: (options) => {
          const connection = new FakeConnection();
          connections.push(connection);
          return new ModernDeepSeekHarnessAdapter(options, {
            createConnection: () => connection,
            randomUUID: () => "replacement",
          });
        },
      },
    );
    try {
      await expect(adapter.inspect()).resolves.toMatchObject({ status: "ready" });
      const first = connections[0]!;
      first.closeError = new Error("process tree survived");
      first.processStopped = false;
      first.fault(new ModernRemoteConnectionError("processExited", "DSH exited"));

      const blocked = await adapter.inspect({ refresh: true });
      expect(blocked).toMatchObject({
        status: "unavailable",
        error: {
          code: "internalError",
          stage: "cleanup",
          retryable: true,
          diagnostic: expect.stringContaining("process tree survived"),
        },
      });
      expect(connections).toHaveLength(1);

      first.closeError = undefined;
      await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject({
        status: "ready",
      });
      expect(connections).toHaveLength(2);
      expect(first.closeCalls).toBeGreaterThanOrEqual(2);
    } finally {
      await adapter.close().catch(() => undefined);
      fetch.mockRestore();
    }
  });

  it.each([
    ["normal", false],
    ["normal", true],
    ["fault", false],
    ["fault", true],
  ] as const)(
    "drains an opening binding before %s close even when native stop fails (clear fails once: %s)",
    async (mode, clearFailsOnce) => {
      const { adapter, connection } = setup(["late-binding"], { version: "0.2.2-rc.5" });
      connection.journalSnapshots.set(
        "session-late-binding",
        exactJournalSnapshot({
          sessionId: "session-late-binding",
          cwd: path.resolve("fixture-late-binding"),
          events: [],
        }),
      );
      const binding = Promise.withResolvers<void>();
      const bound = Promise.withResolvers<void>();
      const bindings = new Map<string, NodeJS.ProcessEnv>();
      let transportClosed = false;
      let failClear = clearFailsOnce;
      const clearError = new ModernRemoteConnectionError("unavailable", "Clear unavailable");
      connection.setSessionEnvironment.mockImplementation(async (id, environment) => {
        if (transportClosed) {
          throw new ModernRemoteConnectionError("unavailable", "Transport closed");
        }
        if (environment) {
          bindings.set(id, environment);
          bound.resolve();
          await binding.promise;
        } else if (failClear) {
          failClear = false;
          throw clearError;
        } else {
          bindings.delete(id);
        }
      });
      const close = connection.close.bind(connection);
      vi.spyOn(connection, "close").mockImplementation(() => {
        transportClosed = true;
        return close();
      });
      connection.closeError = new Error("Managed process stop unconfirmed");
      try {
        const opening = adapter.open({
          kind: "create",
          cwd: path.resolve("fixture-late-binding"),
          environment: { CODEXHOST_THREAD_ID: "retired-thread" },
        });
        await bound.promise;
        if (mode === "fault") {
          connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
        }
        const closing = adapter.close().catch((error: unknown) => error);
        await new Promise<void>((resolve) => setImmediate(resolve));
        binding.resolve();
        await expect(opening).resolves.toMatchObject({ ok: false });
        const failure: unknown = await closing;
        if (clearFailsOnce) {
          expect(failure).toBeInstanceOf(AggregateError);
          expect((failure as AggregateError).errors).toEqual([connection.closeError, clearError]);
        } else {
          expect(failure).toBe(connection.closeError);
        }
        expect(bindings.has("session-late-binding")).toBe(false);
      } finally {
        binding.resolve();
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it.each(["normal", "fault"] as const)(
    "preserves one cleanup error when a registered open is drained during %s close",
    async (mode) => {
      const { adapter, connection } = setup(
        ["registered-open"],
        { version: "0.2.2-rc.5" },
        new Feed(),
      );
      const cwd = path.resolve("fixture-registered-open");
      const sessionId = "session-registered-open";
      connection.journalSnapshots.set(
        sessionId,
        exactJournalSnapshot({ sessionId, cwd, events: [] }),
      );
      try {
        const opening = adapter.open({ kind: "create", cwd });
        await vi.waitFor(() => {
          expect(connection.streams.some(({ endpoint }) => endpoint === "$events")).toBe(true);
        });
        const clearError = new ModernRemoteConnectionError("unavailable", "Binding clear failed");
        connection.setSessionEnvironment.mockRejectedValueOnce(clearError);
        if (mode === "fault") {
          connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
        }
        await expect(adapter.close()).rejects.toBe(clearError);
        await expect(opening).resolves.toMatchObject({ ok: false });
      } finally {
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it("drains failed-open cancellation when the connection faults after cleanup starts", async () => {
    const { adapter, connection } = setup([], { version: "0.2.2-rc.5" });
    const cwd = path.resolve("fixture-open-cancel-fault");
    const sessionId = "session-open-cancel-fault";
    connection.journalSnapshots.set(
      sessionId,
      exactJournalSnapshot({ sessionId, cwd, events: forkSourceEvents() }),
    );
    const cancellation = Promise.withResolvers<ModernRemoteResult<unknown>>();
    connection.cancelResponse = cancellation.promise;
    const opening = adapter.open({
      kind: "resume",
      cwd,
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "deepseek-harness",
        nativeSessionId: sessionId,
        formatVersion: 1,
        locator: { dshVersion: "0.2.2-rc.5" },
      }),
      permissionModeId: "missing",
    });
    try {
      await vi.waitFor(() => {
        expect(connection.calls.some(({ endpoint }) => endpoint === "session/cancel")).toBe(true);
      });
      connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
      cancellation.resolve({ ok: true, value: {} });
      await vi.waitFor(() => {
        expect(connection.timeline).toContain("connection.close");
      });
      await expect(opening).resolves.toMatchObject({
        ok: false,
        error: { code: "unsupported" },
      });
      await expect(adapter.close()).resolves.toBeUndefined();
    } finally {
      cancellation.resolve({ ok: true, value: {} });
      void adapter.close().catch(() => undefined);
    }
  });

  it.each(["close", "binding", "permission"] as const)(
    "retries the failed %s revocation before closing the Adapter",
    async (stage) => {
      const { adapter, connection } = setup(["retry-revocation"], { version: "0.2.2-rc.5" });
      const cwd = path.resolve("fixture-retry-revocation");
      const sessionId = "session-retry-revocation";
      const environment = {
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1234",
        CODEXHOST_RUNTIME_TOKEN: "cht_fixture",
        CODEXHOST_THREAD_ID: "retired-thread",
        CODEXHOST_CLI_PATH: "/fixture/codexhost",
      };
      const bindings = new Map<string, NodeJS.ProcessEnv>();
      const revocationError = new ModernRemoteConnectionError("unavailable", "Revocation failed");
      let failBinding = false;
      let failRevocation = false;
      connection.setSessionEnvironment.mockImplementation(async (id, selected) => {
        if (selected) {
          bindings.set(id, selected);
          if (failBinding) {
            failBinding = false;
            throw new ModernRemoteConnectionError("unavailable", "Binding response lost");
          }
        } else {
          if (failRevocation) {
            failRevocation = false;
            throw revocationError;
          }
          bindings.delete(id);
        }
      });
      connection.journalSnapshots.set(
        sessionId,
        exactJournalSnapshot({ sessionId, cwd, events: [] }),
      );
      try {
        const created = await adapter.open({ kind: "create", cwd, environment });
        if (!created.ok || !created.value.initialState.nativeRef) {
          throw new Error("Missing Native Session reference");
        }
        if (stage === "close") {
          failRevocation = true;
          await expect(created.value.close()).rejects.toBe(revocationError);
        } else {
          await created.value.close();
          failBinding = stage === "binding";
          failRevocation = true;
          await expect(
            adapter.open({
              kind: "resume",
              cwd,
              nativeRef: created.value.initialState.nativeRef,
              environment,
              ...(stage === "permission" ? { permissionModeId: "missing" } : {}),
            }),
          ).resolves.toMatchObject({ ok: false });
        }
        expect(bindings.get(sessionId)).toEqual(environment);
        await adapter.close();
        expect(bindings.has(sessionId)).toBe(false);
      } finally {
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it("confirms a failed revocation before binding a new Thread to the same Session", async () => {
    const { adapter, connection } = setup(["rebind"], { version: "0.2.2-rc.5" });
    const cwd = path.resolve("fixture-rebind");
    const sessionId = "session-rebind";
    const bindings = new Map<string, NodeJS.ProcessEnv>();
    let blockRevocation = false;
    connection.setSessionEnvironment.mockImplementation(async (id, environment) => {
      if (environment) {
        bindings.set(id, environment);
      } else if (blockRevocation) {
        throw new ModernRemoteConnectionError("unavailable", "Revocation unavailable");
      } else {
        bindings.delete(id);
      }
    });
    connection.journalSnapshots.set(
      sessionId,
      exactJournalSnapshot({ sessionId, cwd, events: [] }),
    );
    const oldEnvironment = { CODEXHOST_THREAD_ID: "retired-thread" };
    const newEnvironment = { CODEXHOST_THREAD_ID: "new-thread" };
    try {
      const created = await adapter.open({ kind: "create", cwd, environment: oldEnvironment });
      if (!created.ok || !created.value.initialState.nativeRef) {
        throw new Error("Missing Native Session reference");
      }
      const nativeRef = created.value.initialState.nativeRef;
      blockRevocation = true;
      await expect(created.value.close()).rejects.toThrow("Revocation unavailable");
      await expect(
        adapter.open({ kind: "resume", cwd, nativeRef, environment: newEnvironment }),
      ).resolves.toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(bindings.get(sessionId)).toEqual(oldEnvironment);
      blockRevocation = false;
      const resumed = await adapter.open({
        kind: "resume",
        cwd,
        nativeRef,
        environment: newEnvironment,
      });
      expect(resumed).toMatchObject({ ok: true });
      expect(bindings.get(sessionId)).toEqual(newEnvironment);
      await adapter.close();
      expect(bindings.has(sessionId)).toBe(false);
    } finally {
      blockRevocation = false;
      await adapter.close().catch(() => undefined);
    }
  });

  it.each(["normal", "fault"] as const)(
    "stops the connection when pending revocation still fails during %s close",
    async (mode) => {
      const { adapter, connection } = setup(["retry-error"], { version: "0.2.2-rc.5" });
      const cwd = path.resolve("fixture-retry-error");
      connection.journalSnapshots.set(
        "session-retry-error",
        exactJournalSnapshot({ sessionId: "session-retry-error", cwd, events: [] }),
      );
      try {
        const created = await adapter.open({ kind: "create", cwd });
        if (!created.ok) {
          throw new Error(created.error.message);
        }
        const revocationError = new ModernRemoteConnectionError(
          "unavailable",
          "Revocation unavailable",
        );
        connection.setSessionEnvironment.mockRejectedValue(revocationError);
        await expect(created.value.close()).rejects.toBe(revocationError);
        const connectionError = new Error("Managed process stop failed");
        connection.closeError = connectionError;
        if (mode === "fault") {
          connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
        }
        const failure: unknown = await adapter.close().catch((error: unknown) => error);
        expect(connection.timeline).toContain("connection.close");
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([revocationError, connectionError]);
      } finally {
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it.each(["binding", "permission"] as const)(
    "reports failed-open revocation failure alongside the %s error",
    async (stage) => {
      const { adapter, connection } = setup(["open-cleanup"], { version: "0.2.2-rc.5" });
      const cwd = path.resolve("fixture-open-cleanup");
      connection.journalSnapshots.set(
        "session-open-cleanup",
        exactJournalSnapshot({ sessionId: "session-open-cleanup", cwd, events: [] }),
      );
      try {
        const created = await adapter.open({ kind: "create", cwd });
        if (!created.ok || !created.value.initialState.nativeRef) {
          throw new Error("Missing Native Session reference");
        }
        const nativeRef = created.value.initialState.nativeRef;
        await created.value.close();
        if (stage === "binding") {
          connection.setSessionEnvironment.mockRejectedValueOnce(
            new ModernRemoteConnectionError("unavailable", "Binding denied"),
          );
        } else {
          connection.setSessionEnvironment.mockResolvedValueOnce(undefined);
        }
        connection.setSessionEnvironment.mockRejectedValueOnce(
          new ModernRemoteConnectionError("unavailable", "Revocation unconfirmed (HTTP 503)"),
        );
        const result = await adapter.open({
          kind: "resume",
          cwd,
          nativeRef,
          ...(stage === "permission" ? { permissionModeId: "missing" } : {}),
        });
        expect(result).toMatchObject({
          ok: false,
          error: {
            code: stage === "binding" ? "unavailable" : "unsupported",
            retryable: stage === "binding",
          },
        });
        if (result.ok) {
          throw new Error("Session open unexpectedly succeeded");
        }
        expect(result.error.message).toContain(
          stage === "binding" ? "Binding denied" : "permissionMode.select",
        );
        expect(result.error.message).toContain("Revocation unconfirmed (HTTP 503)");
      } finally {
        await adapter.close();
      }
    },
  );

  it.each(["none", "succeeded", "failed"] as const)(
    "handles background revocation failure when managed process stop is %s",
    async (processStop) => {
      const cwd = path.resolve("fixture-fault-revocation");
      const { adapter, connection } = setup(["revocation"], { version: "0.2.2-rc.5" });
      connection.journalSnapshots.set(
        "session-revocation",
        exactJournalSnapshot({ sessionId: "session-revocation", cwd, events: [] }),
      );
      const opened = await adapter.open({ kind: "create", cwd });
      if (!opened.ok) {
        throw new Error(opened.error.message);
      }
      const outputs = lifecycleOutputs(opened.value);
      const revocationError = new ModernRemoteConnectionError(
        "unavailable",
        "Delegation revocation failed (HTTP 503)",
      );
      const revoking = Promise.withResolvers<void>();
      connection.setSessionEnvironment.mockImplementationOnce(async () => {
        revoking.resolve();
        throw revocationError;
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const follow = connection.follows.get("session-revocation");
        if (!follow) {
          throw new Error("Session journal was not opened");
        }
        follow.push(liveEvent(99, "turn/start", { turn: 1 }));
        await expect(outputs.next()).resolves.toMatchObject({
          value: { kind: "event", event: { type: "session.faulted" } },
        });
        await revoking.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
        if (processStop === "failed") {
          connection.closeError = new Error("Managed process stop failed");
        }
        if (processStop !== "none") {
          connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
          if (processStop === "failed") {
            await expect(adapter.close()).rejects.toBe(connection.closeError);
          } else {
            await adapter.close();
          }
        }
        await expect(opened.value.close()).rejects.toBe(revocationError);
        await expect(opened.value.close()).rejects.toBe(revocationError);
        await expect(adapter.inspect()).resolves.toMatchObject({
          status: processStop === "none" ? "ready" : "unavailable",
        });
      } finally {
        await opened.value.close().catch(() => undefined);
        process.off("unhandledRejection", onUnhandled);
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "reports fault revocation failure (closing first: %s, connection close fails: %s)",
    async (closeFirst, connectionFails) => {
      const cwd = path.resolve("fixture-adapter-fault-revocation");
      const { adapter, connection } = setup(["revocation"], { version: "0.2.2-rc.5" });
      connection.journalSnapshots.set(
        "session-revocation",
        exactJournalSnapshot({ sessionId: "session-revocation", cwd, events: [] }),
      );
      const revoking = Promise.withResolvers<void>();
      const revocation = Promise.withResolvers<void>();
      try {
        const opened = await adapter.open({ kind: "create", cwd });
        if (!opened.ok) {
          throw new Error(opened.error.message);
        }
        const revocationError = new ModernRemoteConnectionError(
          "unavailable",
          "Delegation revocation failed (HTTP 503)",
        );
        const connectionError = new Error("Managed process stop failed");
        if (connectionFails) {
          connection.closeError = connectionError;
        }
        connection.setSessionEnvironment.mockImplementationOnce(() => {
          revoking.resolve();
          return revocation.promise;
        });
        let sessionClose: Promise<unknown> | undefined;
        if (closeFirst) {
          sessionClose = opened.value.close().catch((error: unknown) => error);
          await revoking.promise;
        }
        connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
        const closing = adapter.close();
        let settled = false;
        const observed = closing.then(
          () => {
            settled = true;
            return undefined;
          },
          (error: unknown) => {
            settled = true;
            return error;
          },
        );
        await revoking.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(connection.timeline).not.toContain("connection.close");
        revocation.reject(revocationError);
        const failure = await observed;
        expect(connection.timeline).toContain("connection.close");
        if (connectionFails) {
          expect(failure).toBe(connectionError);
          await expect(adapter.close()).rejects.toBe(connectionError);
        } else {
          expect(failure).toBeUndefined();
          await expect(adapter.close()).resolves.toBeUndefined();
        }
        if (sessionClose) {
          expect(await sessionClose).toBe(revocationError);
        }
      } finally {
        revocation.resolve();
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it("retains a new reservation while an earlier failed open drains", async () => {
    const { adapter, connection } = setup(["reservation"], { version: "0.2.2-rc.5" });
    try {
      const cwd = path.resolve("fixture-reservation");
      connection.journalSnapshots.set(
        "session-reservation",
        exactJournalSnapshot({ sessionId: "session-reservation", cwd, events: [] }),
      );
      const created = await adapter.open({ kind: "create", cwd });
      if (!created.ok || !created.value.initialState.nativeRef) {
        throw new Error("Missing Native Session reference");
      }
      const nativeRef = created.value.initialState.nativeRef;
      await created.value.close();
      const revoking = Promise.withResolvers<void>();
      const releaseRevoke = Promise.withResolvers<void>();
      connection.setSessionEnvironment.mockImplementation((_id, environment) => {
        if (environment?.CODEXHOST_THREAD_ID === "failing-open") {
          return Promise.resolve();
        }
        revoking.resolve();
        return releaseRevoke.promise;
      });
      const failing = adapter.open({
        kind: "resume",
        cwd,
        nativeRef,
        permissionModeId: "missing",
        environment: { CODEXHOST_THREAD_ID: "failing-open" },
      });
      await revoking.promise;
      const reserved = Promise.withResolvers<void>();
      const releaseConnect = Promise.withResolvers<void>();
      let connecting = false;
      const connect = vi.spyOn(connection, "connect").mockImplementation(() => {
        if (connecting) {
          return Promise.reject(new Error("Concurrent open reached the connection"));
        }
        connecting = true;
        reserved.resolve();
        return releaseConnect.promise;
      });
      let reopening: ReturnType<typeof adapter.open> | undefined;
      const reserveNext = (async () => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const pending = adapter.open({ kind: "resume", cwd, nativeRef });
          if (connecting) {
            reopening = pending;
            return;
          }
          expect(await pending).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
        }
        throw new Error("Session reservation was not released");
      })();
      try {
        releaseRevoke.resolve();
        await Promise.race([reserved.promise, reserveNext]);
        await expect(failing).resolves.toMatchObject({ ok: false });
        await expect(adapter.open({ kind: "resume", cwd, nativeRef })).resolves.toMatchObject({
          ok: false,
          error: { code: "sessionBusy" },
        });
      } finally {
        connect.mockRestore();
        releaseConnect.resolve();
        await reserveNext.catch(() => undefined);
        await reopening?.catch(() => undefined);
      }
      await expect(reopening).resolves.toMatchObject({ ok: true });
    } finally {
      await adapter.close();
    }
  });

  it("creates and resumes a V4 Session with an exact versioned reference", async () => {
    const cwd = path.resolve("fixture-v4-create");
    const { adapter, connection } = setup(["v4"], { version: "0.1.7-rc.1" });
    connection.journalSnapshots.set(
      "session-v4",
      exactJournalSnapshot({ sessionId: "session-v4", cwd, events: [] }),
    );
    const created = await adapter.open({ kind: "create", cwd });
    expect(created).toMatchObject({ ok: true });
    if (!created.ok) throw new Error(created.error.message);
    const ref = created.value.initialState.nativeRef;
    expect(ref).toMatchObject({ nativeSessionId: "session-v4", locator });
    expect(connection.streams).toContainEqual({
      endpoint: "session/follow",
      args: {
        request: {
          address: { kind: "session", sessionId: "session-v4" },
          maxMessages: 200,
          activate: true,
          assistantStream: true,
        },
      },
    });
    await created.value.close();
    if (!ref) throw new Error("missing V4 Native Session reference");
    const resumed = await adapter.open({ kind: "resume", nativeRef: ref, cwd });
    expect(resumed).toMatchObject({ ok: true });
    if (resumed.ok) await resumed.value.close();
    await adapter.close();
    expect(connection.flushSession).toHaveBeenCalledTimes(2);
  });

  it("inspects, applies and resumes V4 Permission presets from the process catalog", async () => {
    const cwd = path.resolve("fixture-v4-permissions");
    const { adapter, connection } = setup(["v4"], { version: "0.1.7-rc.1" });
    connection.permissionModesEnabled = true;
    const snapshot = (events: Record<string, unknown>[], preset?: string) => ({
      ...exactJournalSnapshot({ sessionId: "session-v4", cwd, events }),
      projections: {
        asOfSeq: events.length - 1,
        values: {
          modelSelection: { lastUsed: null, next: null },
          ...(preset ? { permissions: { currentValue: preset } } : {}),
        },
      },
    });
    connection.journalSnapshots.set("session-v4", snapshot([]));

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "ready",
      permissionModes: {
        modes: [{ id: "workspace-write" }, { id: "danger-full-access" }],
        defaultModeId: "workspace-write",
      },
      capabilities: { configuration: { selectPermissionMode: true } },
    });
    const endpoints = connection.calls.map(({ endpoint }) => endpoint);
    expect(endpoints).toContain("permissionPresets/catalog");
    expect(endpoints).not.toContain("settings/describe");

    const created = await adapter.open({
      kind: "create",
      cwd,
      permissionModeId: "danger-full-access" as never,
    });
    if (!created.ok) throw new Error(created.error.message);
    expect(connection.calls).toContainEqual({
      endpoint: "commands/execute",
      args: {
        agentId: "session-v4",
        line: "/permission danger-full-access",
        submittedAttachments: [],
      },
    });
    expect(created.value.initialState.effectivePermissionModeId).toBe("danger-full-access");
    const ref = created.value.initialState.nativeRef;
    if (!ref) throw new Error("missing V4 Native Session reference");
    await created.value.close();

    connection.journalSnapshots.set(
      "session-v4",
      snapshot(
        [exactJournalEvent(0, "permission/preset", { preset: "danger-full-access" })],
        "danger-full-access",
      ),
    );
    const resumed = await adapter.open({ kind: "resume", nativeRef: ref, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState.effectivePermissionModeId).toBe("danger-full-access");
    await resumed.value.close();
    const restored = await adapter.open({
      kind: "resume",
      nativeRef: ref,
      cwd,
      permissionModeId: "workspace-write" as never,
    });
    if (!restored.ok) throw new Error(restored.error.message);
    await expect(restored.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { state: { effectivePermissionModeId: "workspace-write" } },
    });
    expect(connection.calls).toContainEqual({
      endpoint: "commands/execute",
      args: {
        agentId: "session-v4",
        line: "/permission workspace-write",
        submittedAttachments: [],
      },
    });
    await restored.value.close();
    await adapter.close();
  });

  it("delegates V4 unattended work only through the full-access preset", async () => {
    const cwd = path.resolve("fixture-v4-unattended");
    const { adapter, connection } = setup(["v4"], { version: "0.1.7-rc.1" });
    connection.permissionModesEnabled = true;
    const events = [
      exactJournalEvent(0, "permission/preset", { preset: "danger-full-access" }),
      exactJournalEvent(1, "sandbox/mode", { mode: "danger-full-access" }),
      exactJournalEvent(2, "approval/policy", { policy: "never" }),
    ];
    connection.journalSnapshots.set("session-v4", {
      ...exactJournalSnapshot({ sessionId: "session-v4", cwd, events }),
      projections: {
        asOfSeq: 2,
        values: {
          modelSelection: { lastUsed: null, next: null },
          permissions: { currentValue: "danger-full-access" },
        },
      },
    });
    const opened = await adapter.open({
      kind: "create",
      cwd,
      executionPolicy: "unattended-full-access",
    });
    expect(opened).toMatchObject({ ok: true });
    if (opened.ok) await opened.value.close();
    await adapter.close();
  });

  it("hides V4 Permission control when DSH composes no permission presets", async () => {
    const { adapter, connection } = setup(["v4"], { version: "0.1.7-rc.1" });
    const inspection = await adapter.inspect();
    expect(inspection).toMatchObject({
      status: "ready",
      capabilities: { configuration: { selectPermissionMode: false } },
    });
    expect(inspection).not.toHaveProperty("permissionModes");
    expect(connection.calls.map(({ endpoint }) => endpoint)).toContain("permissionPresets/catalog");
    await expect(
      adapter.open({
        kind: "create",
        cwd: path.resolve("fixture-v4-no-permissions"),
        permissionModeId: "workspace-write" as never,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await adapter.close();
  });

  it("accepts a migrated V3 Session ref but rejects its old checkpoint before Fork", async () => {
    const cwd = path.resolve("fixture-v4-migrated");
    const { adapter, connection } = setup([], { version: "0.1.7-rc.1" });
    const sessionId = "session-migrated";
    connection.journalSnapshots.set(
      sessionId,
      exactJournalSnapshot({ sessionId, cwd, events: [] }),
    );
    const oldRef = nativeSessionRefSchema.parse({
      harnessId: "deepseek-harness",
      nativeSessionId: sessionId,
      formatVersion: 1,
      locator: { dshVersion: "0.1.5-rc.3" },
    });
    const resumed = await adapter.open({ kind: "resume", nativeRef: oldRef, cwd });
    expect(resumed).toMatchObject({ ok: true });
    if (resumed.ok) await resumed.value.close();
    await expect(
      adapter.open({
        kind: "fork",
        cwd,
        sourceRef: oldRef,
        checkpoint: nativeCheckpointRefSchema.parse({
          harnessId: "deepseek-harness",
          nativeSessionId: sessionId,
          checkpointId: "v3-turn-end:2",
          formatVersion: 1,
          locator: { dshVersion: "0.1.5-rc.3" },
        }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/fork")).toBe(false);
    await adapter.close();
  });

  it("forks only the V4 checkpoint's exact inherited prefix", async () => {
    const cwd = path.resolve("fixture-v4-fork");
    const { adapter, connection } = setup([], { version: "0.1.7-rc.1" });
    const sourceSessionId = "session-v4-source";
    const sourceEvents = forkSourceEvents();
    const inherited = sourceEvents.slice(0, 3);
    connection.journalSnapshots.set(
      sourceSessionId,
      exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: sourceEvents }),
    );
    connection.journalSnapshots.set(
      "session-forked",
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        parentSession: sourceSessionId,
        events: [...inherited, exactJournalEvent(3, "session/end-seed", { inherited: true })],
      }),
    );
    const refs = forkRefs(sourceSessionId, 2);
    const opened = await adapter.open({
      kind: "fork",
      cwd,
      sourceRef: { ...refs.sourceRef, locator },
      checkpoint: { ...refs.checkpoint, checkpointId: "v4-turn-end:2", locator },
    });
    expect(opened).toMatchObject({ ok: true });
    expect(connection.calls).toContainEqual({
      endpoint: "session/fork",
      args: { request: { sessionId: sourceSessionId, atSeq: 2 } },
    });
    if (opened.ok) {
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { turns: [{ checkpoint: { checkpointId: "v4-turn-end:2", locator } }] },
      });
      await opened.value.close();
    }
    await adapter.close();
  });

  it("fails closed when a resumed journal is not Session Format V4", async () => {
    const cwd = path.resolve("fixture-pre-v4-journal");
    const { adapter, connection } = setup([], { version: "0.2.1" });
    const snapshot = exactJournalSnapshot({ sessionId: "session-pre-v4", cwd, events: [] });
    connection.journalSnapshots.set("session-pre-v4", {
      ...snapshot,
      header: { version: 3, id: "session-pre-v4", createdAt: 1, cwd, isSeeded: false },
    });
    await expect(
      adapter.open({
        kind: "resume",
        cwd,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "deepseek-harness",
          nativeSessionId: "session-pre-v4",
          formatVersion: 1,
          locator: { dshVersion: "0.1.5-rc.3" },
        }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/create")).toBe(false);
    await adapter.close();
  });

  it("resumes any SemVer-located Session but forks only this version's V4 checkpoints", async () => {
    const cwd = path.resolve("fixture-v4-locators");
    const { adapter, connection } = setup();
    const sessionId = "session-located";
    connection.journalSnapshots.set(
      sessionId,
      exactJournalSnapshot({ sessionId, cwd, events: forkSourceEvents().slice(0, 3) }),
    );
    const ref = (locator?: Record<string, unknown>) =>
      nativeSessionRefSchema.parse({
        harnessId: "deepseek-harness",
        nativeSessionId: sessionId,
        formatVersion: 1,
        ...(locator === undefined ? {} : { locator }),
      });
    // V0-era refs carry no locator; V3 and earlier V4 refs name the CLI that wrote them.
    for (const locator of [
      undefined,
      { dshVersion: "0.1.5-rc.2" },
      { dshVersion: "0.1.7-rc.2" },
      { dshVersion: DSH_VERSION },
    ]) {
      const resumed = await adapter.open({ kind: "resume", nativeRef: ref(locator), cwd });
      expect(resumed, JSON.stringify(locator)).toMatchObject({
        ok: true,
        value: { initialState: { nativeRef: { locator: { dshVersion: DSH_VERSION } } } },
      });
      if (resumed.ok) await resumed.value.close();
    }
    for (const locator of [
      {},
      { dshVersion: "not-a-version" },
      { dshVersion: DSH_VERSION, extra: true },
    ]) {
      await expect(
        adapter.open({ kind: "resume", nativeRef: ref(locator), cwd }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    }

    const checkpoint = (checkpointId: string, locator?: Record<string, unknown>) =>
      nativeCheckpointRefSchema.parse({
        harnessId: "deepseek-harness",
        nativeSessionId: sessionId,
        checkpointId,
        formatVersion: 1,
        ...(locator === undefined ? {} : { locator }),
      });
    for (const rejected of [
      checkpoint("turn-end:2"),
      checkpoint("v3-turn-end:2", { dshVersion: "0.1.5-rc.2" }),
      checkpoint("v4-turn-end:2"),
      checkpoint("v4-turn-end:2", { dshVersion: "0.1.7-rc.2" }),
    ]) {
      await expect(
        adapter.open({ kind: "fork", cwd, sourceRef: ref(), checkpoint: rejected }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    }
    await expect(
      adapter.open({
        kind: "fork",
        cwd,
        sourceRef: ref(),
        checkpoint: checkpoint("turn-end:2", { dshVersion: DSH_VERSION }),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "checkpointNotFound" } });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/fork")).toBe(false);
    await adapter.close();
  });

  it.each(["session", "adapter"] as const)(
    "reports failed persistence confirmation during %s close",
    async (owner) => {
      const cwd = path.resolve("fixture-v4-persistence");
      const { adapter, connection } = setup(["durability"]);
      connection.journalSnapshots.set(
        "session-durability",
        exactJournalSnapshot({ sessionId: "session-durability", cwd, events: [] }),
      );
      const opened = await adapter.open({ kind: "create", cwd });
      if (!opened.ok) throw new Error(opened.error.message);
      connection.flushSession.mockRejectedValue(new Error("native persistence failed"));
      const closing = owner === "session" ? opened.value.close() : adapter.close();
      await expect(closing).rejects.toThrow("native persistence failed");
      expect(connection.follows.get("session-durability")?.returnCalls).toBe(1);
      expect(connection.flushSession).toHaveBeenCalledTimes(1);
      if (owner === "session") await adapter.close();
      else {
        expect(connection.closeCalls).toBe(1);
        await expect(adapter.close()).rejects.toThrow("native persistence failed");
        expect(connection.flushSession).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(["confirmed", "remove-failed", "not-cleared", "flush-failed"] as const)(
    "requires durable inherited inbox cleanup before adopting a Fork: %s",
    async (outcome) => {
      const cwd = path.resolve("fixture-v4-inbox");
      const { adapter, connection } = setup();
      const pending = {
        id: "later-input",
        role: "user",
        content: [{ type: "text", text: "discard this" }],
        source: { kind: "user", rpcId: "later-request" },
      };
      // Input queued for the next Turn before the checkpoint is part of the seeded prefix.
      const prefix = [
        ...forkSourceEvents().slice(0, 2),
        exactJournalEvent(2, "agent/inbox/spliced", {
          target: "next-turn",
          start: 0,
          inserted: [pending],
        }),
        exactJournalEvent(3, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ];
      const source = exactJournalSnapshot({
        sessionId: "session-source",
        cwd,
        events: [...prefix, exactJournalEvent(4, "turn/start", { turn: 2 })],
      });
      connection.journalSnapshots.set("session-source", source);
      const seeded = [...prefix, exactJournalEvent(4, "session/end-seed", { inherited: true })];
      const snapshot = (cleared: boolean) => {
        const events = cleared
          ? [
              ...seeded,
              exactJournalEvent(5, "agent/inbox/spliced", {
                target: "next-turn",
                start: 0,
                removedCount: 1,
                inserted: [],
                outcome: "canceled",
              }),
            ]
          : seeded;
        return {
          ...exactJournalSnapshot({
            sessionId: "session-forked",
            cwd,
            parentSession: "session-source",
            events,
          }),
          projections: {
            asOfSeq: events.length - 1,
            values: {
              modelSelection: { lastUsed: null, next: null },
              inbox: { "next-turn": cleared ? [] : [pending], "next-step": [] },
            },
          },
        };
      };
      connection.journalSnapshotQueues.set("session-forked", [
        snapshot(false),
        snapshot(outcome !== "not-cleared"),
      ]);
      if (outcome === "remove-failed")
        connection.updateQueueResult = {
          ok: false,
          error: { code: "session/queue-item-not-found", message: "missing", details: {} },
        };
      if (outcome === "flush-failed")
        connection.flushSession.mockRejectedValue(new Error("persistence failed"));
      const opened = await adapter.open({ kind: "fork", cwd, ...forkRefs("session-source", 3) });
      expect(opened.ok).toBe(outcome === "confirmed");
      expect(connection.calls.filter(({ endpoint }) => endpoint === "session/updateQueue")).toEqual(
        [
          {
            endpoint: "session/updateQueue",
            args: {
              request: {
                sessionId: "session-forked",
                itemId: "later-input",
                action: { kind: "remove" },
              },
            },
          },
        ],
      );
      expect(connection.journalSnapshots.get("session-source")).toBe(source);
      expect(connection.flushSession).toHaveBeenCalledTimes(
        outcome === "confirmed" || outcome === "flush-failed" ? 1 : 0,
      );
      if (opened.ok) await opened.value.close();
      await adapter.close();
    },
  );

  it.each(["fork", "rollbackLastTurn"] as const)(
    "uses the V4 checkpoint and inherited marker for %s",
    async (kind) => {
      const cwd = path.resolve("fixture-v4-fork-kinds");
      const { adapter, connection } = setup([], { version: "0.1.7-rc.1" });
      const sourceEvents = [
        ...forkSourceEvents(),
        exactJournalEvent(7, "turn/end", { turn: 2, reason: { kind: "completed" } }),
      ];
      connection.journalSnapshots.set(
        "session-source",
        exactJournalSnapshot({
          sessionId: "session-source",
          cwd,
          events: sourceEvents,
          headerAgentPreset: "standard",
          agentPreset: "standard",
        }),
      );
      connection.journalSnapshots.set(
        "session-forked",
        exactJournalSnapshot({
          sessionId: "session-forked",
          cwd,
          parentSession: "session-source",
          headerAgentPreset: "standard",
          agentPreset: "standard",
          events: [
            ...sourceEvents.slice(0, 3),
            exactJournalEvent(3, "session/end-seed", { inherited: true }),
          ],
        }),
      );
      const refs = forkRefs("session-source", 2);
      const sourceRef = { ...refs.sourceRef, locator };
      const opened = await adapter.open(
        kind === "fork"
          ? { kind, sourceRef, cwd, checkpoint: { ...refs.checkpoint, locator } }
          : { kind, sourceRef, cwd },
      );
      expect(opened).toMatchObject({ ok: true });
      if (!opened.ok) throw new Error(opened.error.message);
      expect(connection.calls).toContainEqual({
        endpoint: "session/fork",
        args: { request: { sessionId: "session-source", atSeq: 2 } },
      });
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { turns: [{ checkpoint: { checkpointId: "v4-turn-end:2", locator } }] },
      });
      await opened.value.close();
      await adapter.close();
    },
  );
});

describe("Modern DeepSeek Harness Adapter", () => {
  it("lists exact Modern Session candidates through the managed connection", async () => {
    const { adapter, connection } = setup();
    const sessionCwd = path.resolve("fixture-session-import");
    connection.sessionListResult = {
      ok: true,
      value: {
        items: [
          {
            sessionId: "native-session",
            updatedAt: 42,
            running: false,
            blank: false,
            agentAvailable: false,
            cwd: sessionCwd,
          },
        ],
      },
    };

    await expect(adapter.sessionImport.listCandidates()).resolves.toEqual({
      ok: true,
      value: [
        {
          nativeSessionId: "native-session",
          title: null,
          updatedAt: 42,
          cwd: sessionCwd,
          running: false,
        },
      ],
    });
    expect(connection.calls).toContainEqual({ endpoint: "session/list", args: { _request: {} } });
    await adapter.close();
    await expect(adapter.sessionImport.listCandidates()).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });

  it("advertises and opens Web only when the Host provides a local handoff", async () => {
    const enabled = setup([], { openWebUi: () => Promise.resolve() });
    await expect(enabled.adapter.inspect()).resolves.toMatchObject({
      status: "ready",
      webUi: { open: true },
    });
    await expect(enabled.adapter.webUi?.open()).resolves.toEqual({ ok: true, value: undefined });
    expect(enabled.connection.openWebUi).toHaveBeenCalledOnce();
    await enabled.adapter.close();
    await expect(enabled.adapter.webUi?.open()).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(enabled.connection.openWebUi).toHaveBeenCalledOnce();

    const disabled = setup();
    await expect(disabled.adapter.inspect()).resolves.not.toHaveProperty("webUi");
    expect(disabled.adapter.webUi).toBeUndefined();
    await disabled.adapter.close();
  });

  it("passes the accepted prompt correlation timeout to each Session", async () => {
    vi.useFakeTimers();
    const { adapter, connection } = setup(["created", "request-timeout"], {
      promptCorrelationGraceMs: 500,
      acceptedCorrelationTimeoutMs: 50,
    });
    try {
      const cwd = path.resolve("fixture-prompt-correlation-timeout");
      connection.expectedCwds.set("session-created", cwd);
      const opened = await adapter.open({ kind: "create", cwd });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const outputs = lifecycleOutputs(opened.value);

      await expect(
        opened.value.execute({
          type: "turn.start",
          turnId: "host-turn-correlation-timeout" as never,
          input: [{ type: "text", text: "queued" }],
        }),
      ).resolves.toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(49);
      await expect(
        opened.value.execute({
          type: "turn.start",
          turnId: "host-turn-still-pending" as never,
          input: [{ type: "text", text: "still pending" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });

      await vi.advanceTimersByTimeAsync(1);
      await expect(outputs.next()).resolves.toMatchObject({
        value: {
          kind: "event",
          event: {
            type: "turn.completed",
            turnId: "host-turn-correlation-timeout",
            outcome: { status: "failed", error: { code: "protocolError" } },
          },
        },
      });
      await expect(outputs.next()).resolves.toMatchObject({
        value: { kind: "event", event: { type: "session.faulted" } },
      });
    } finally {
      await adapter.close();
      vi.useRealTimers();
    }
  });

  it("queues an early approval for its materialized Host Turn and settles it once", async () => {
    const { adapter, connection } = setup(["created", "request-1", "interaction-1"]);
    const cwd = path.resolve("fixture-interaction");
    connection.expectedCwds.set("session-created", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);

    await expect(
      opened.value.execute({
        type: "turn.start",
        turnId: "host-turn-1" as never,
        input: [{ type: "text", text: "write" }],
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "host-turn-1" } });
    connection.events.push({
      type: "waterfall",
      event: "approval/request",
      eventId: "approval-1",
      agentId: "session-created",
      request: { toolName: "shell", callId: "call-1", reason: "write workspace" },
    });
    await Promise.resolve();
    const follow = connection.follows.get("session-created");
    if (!follow) throw new Error("missing follow feed");
    follow.push(liveEvent(1, "turn/start", { turn: 1 }));
    follow.push(
      liveEvent(
        2,
        "user/message",
        {
          id: "user-1",
          role: "user",
          content: [{ type: "text", text: "write" }],
          source: { kind: "user", rpcId: "request-1" },
        },
        true,
      ),
    );

    await expect(outputs.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "turn.started", turnId: "host-turn-1" } },
    });
    const requested = await outputs.next();
    expect(requested.value).toMatchObject({
      kind: "interaction",
      interaction: {
        type: "approval",
        interactionId: "interaction-1",
        turnId: "host-turn-1",
        title: "write workspace",
      },
    });
    await expect(
      opened.value.execute({
        type: "interaction.respond",
        interactionId: "interaction-1" as never,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(connection.calls).toContainEqual({
      endpoint: "$events/result",
      args: {
        clientId: "client-1",
        eventId: "approval-1",
        outcome: { kind: "result", value: "allowed-once" },
      },
    });
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "interaction.closed", interactionId: "interaction-1", reason: "responded" },
      },
    });
    await opened.value.close();
    await adapter.close();
  });

  it("cancels native execution before Session close retires a pending interaction and Turn", async () => {
    const { adapter, connection } = setup(["created", "request-close", "interaction-close"]);
    const cwd = path.resolve("fixture-interaction-close");
    connection.expectedCwds.set("session-created", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);
    await opened.value.execute({
      type: "turn.start",
      turnId: "host-turn-close" as never,
      input: [{ type: "text", text: "write" }],
    });
    const follow = connection.follows.get("session-created");
    if (!follow) throw new Error("missing follow feed");
    follow.push(liveEvent(1, "turn/start", { turn: 1 }));
    follow.push(
      liveEvent(
        2,
        "user/message",
        {
          id: "user-close",
          role: "user",
          content: [{ type: "text", text: "write" }],
          source: { kind: "user", rpcId: "request-close" },
        },
        true,
      ),
    );
    await outputs.next();
    connection.events.push({
      type: "waterfall",
      event: "approval/request",
      eventId: "approval-close",
      agentId: "session-created",
      request: { toolName: "shell" },
    });
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "interaction",
        interaction: { interactionId: "interaction-close", turnId: "host-turn-close" },
      },
    });

    await opened.value.close();
    expect(connection.calls).toContainEqual({
      endpoint: "$events/result",
      args: {
        clientId: "client-1",
        eventId: "approval-close",
        outcome: { kind: "result", value: "cancelled" },
      },
    });
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: {
          type: "interaction.closed",
          interactionId: "interaction-close",
          reason: "cancelled",
        },
      },
    });
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "turn.completed", turnId: "host-turn-close" },
      },
    });
    await adapter.close();
  });

  it("rebinds a pending interaction to one replacement event generation without republishing", async () => {
    const { adapter, connection } = setup(["created", "request-replace", "interaction-replace"]);
    const replacement = connection.queueEventReplacement("client-2");
    const cwd = path.resolve("fixture-interaction-replace");
    connection.expectedCwds.set("session-created", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);
    await opened.value.execute({
      type: "turn.start",
      turnId: "host-turn-replace" as never,
      input: [{ type: "text", text: "write" }],
    });
    const follow = connection.follows.get("session-created");
    if (!follow) throw new Error("missing follow feed");
    follow.push(liveEvent(1, "turn/start", { turn: 1 }));
    follow.push(
      liveEvent(
        2,
        "user/message",
        {
          id: "user-replace",
          role: "user",
          content: [{ type: "text", text: "write" }],
          source: { kind: "user", rpcId: "request-replace" },
        },
        true,
      ),
    );
    await outputs.next();
    const frame = {
      type: "waterfall",
      event: "approval/request",
      eventId: "approval-replace",
      agentId: "session-created",
      request: { toolName: "shell" },
    };
    connection.events.push(frame);
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "interaction",
        interaction: { interactionId: "interaction-replace" },
      },
    });

    connection.events.finish();
    await vi.waitFor(() =>
      expect(connection.streams.filter(({ endpoint }) => endpoint === "$events")).toHaveLength(2),
    );
    replacement.push(frame);
    await expect(
      opened.value.execute({
        type: "interaction.respond",
        interactionId: "interaction-replace" as never,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(connection.calls).toContainEqual({
      endpoint: "$events/result",
      args: {
        clientId: "client-2",
        eventId: "approval-replace",
        outcome: { kind: "result", value: "allowed-once" },
      },
    });
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "interaction.closed", interactionId: "interaction-replace" },
      },
    });
    await opened.value.close();
    await adapter.close();
  });

  it("creates a Session, then attaches and starts the Adapter event gateway", async () => {
    const { adapter, connection } = setup(["created"]);
    const cwd = path.resolve("fixture-create");
    connection.expectedCwds.set("session-created", cwd);

    const opened = await adapter.open({ kind: "create", cwd });

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.initialState.nativeRef).toEqual({
      harnessId: "deepseek-harness",
      nativeSessionId: "session-created",
      formatVersion: 1,
      locator: { dshVersion: DSH_VERSION },
    });
    expect(connection.calls.slice(0, 3)).toEqual([
      { endpoint: "session/modelCatalog", args: {} },
      { endpoint: "permissionPresets/catalog", args: {} },
      {
        endpoint: "session/create",
        args: { request: { sessionId: "session-created", cwd } },
      },
    ]);
    expect(connection.streams.map(({ endpoint }) => endpoint)).toEqual([
      "session/control",
      "session/follow",
      "$events",
    ]);
    expect(connection.timeline).toEqual([
      "connect",
      "session/modelCatalog",
      "permissionPresets/catalog",
      "session/control",
      "session/create",
      "session/follow",
      "$events",
    ]);
    await opened.value.close();
    await adapter.close();
  });

  it("bounds the first Session follow when its opening snapshot never arrives", async () => {
    const { adapter, connection } = setup(["created"], { recoveryOpenTimeoutMs: 10 });
    const cwd = path.resolve("fixture-first-follow-timeout");
    connection.expectedCwds.set("session-created", cwd);
    connection.autoOpenJournal = false;

    await expect(adapter.open({ kind: "create", cwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(connection.follows.get("session-created")?.returnCalls).toBe(1);
    await adapter.close();
  });

  it("repairs one ended follow from an exact raw prefix, applies its suffix, and switches live", async () => {
    const { adapter, connection } = setup(["created", "repair-request", "repair-turn-2"]);
    const sessionId = "session-created";
    const cwd = path.resolve("fixture-follow-repair");
    connection.permissionModesEnabled = true;
    connection.expectedCwds.set(sessionId, cwd);
    const initial = journalSnapshot(sessionId, cwd, null, "workspace-write", true);
    const initialEvents = (initial.records as Record<string, unknown>[]).map((record) =>
      structuredClone(record.event as Record<string, unknown>),
    );
    const permissionSeq = initialEvents.length;
    const turnStartSeq = permissionSeq + 1;
    const stepStartSeq = turnStartSeq + 1;
    const userSeq = stepStartSeq + 1;
    const stepEndSeq = userSeq + 1;
    const turnEndSeq = stepEndSeq + 1;
    const replacement = exactJournalSnapshot({
      sessionId,
      cwd,
      events: [
        ...initialEvents,
        exactJournalEvent(permissionSeq, "permission/preset", { preset: "danger-full-access" }),
        exactJournalEvent(turnStartSeq, "turn/start", { turn: 1 }),
        exactJournalEvent(stepStartSeq, "step/start", { turn: 1, step: 1 }),
        exactJournalEvent(
          userSeq,
          "user/message",
          {
            id: "repair-user-1",
            role: "user",
            content: [{ type: "text", text: "repaired" }],
            source: { kind: "user", rpcId: "repair-request" },
          },
          true,
        ),
        exactJournalEvent(stepEndSeq, "step/end", { turn: 1, step: 1 }),
        exactJournalEvent(turnEndSeq, "turn/end", {
          turn: 1,
          reason: { kind: "completed" },
        }),
      ],
    });
    (replacement.projections as Record<string, unknown>).values = {
      modelSelection: { lastUsed: null, next: null },
      permissions: permissionProjection("danger-full-access"),
    };
    connection.journalSnapshotQueues.set(sessionId, [initial, replacement]);

    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);
    await expect(
      opened.value.execute({
        type: "turn.start",
        turnId: "repair-host-turn" as never,
        input: [{ type: "text", text: "repair this" }],
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "repair-host-turn" } });
    const first = connection.follows.get(sessionId);
    if (!first) throw new Error("missing initial follow");
    first.push(liveEvent(permissionSeq, "permission/preset", { preset: "danger-full-access" }));
    first.push(liveEvent(turnStartSeq, "turn/start", { turn: 1 }));
    first.push(liveEvent(stepStartSeq, "step/start", { turn: 1, step: 1 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    first.finish();

    await vi.waitFor(() =>
      expect(
        connection.streams.filter(({ endpoint }) => endpoint === "session/follow"),
      ).toHaveLength(2),
    );
    await vi.waitFor(async () => {
      const snapshot = await opened.value.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              input: [{ type: "text", text: "repaired" }],
              checkpoint: { checkpointId: `v4-turn-end:${String(turnEndSeq)}` },
            },
          ],
          state: { effectivePermissionModeId: "danger-full-access" },
        },
      });
    });

    const repairedEvents: Record<string, unknown>[] = [];
    for (;;) {
      const next = await outputs.next();
      expect(next.done).toBe(false);
      if (next.value?.kind !== "event") continue;
      repairedEvents.push(next.value.event as unknown as Record<string, unknown>);
      if (next.value.event.type === "turn.completed") break;
    }
    expect(repairedEvents).toContainEqual(
      expect.objectContaining({ type: "turn.started", turnId: "repair-host-turn" }),
    );
    expect(repairedEvents.some(({ type }) => type === "turn.autonomous.started")).toBe(false);

    const repaired = connection.follows.get(sessionId);
    if (!repaired || repaired === first) throw new Error("missing replacement follow");
    const nextSeq = turnEndSeq + 1;
    repaired.push(liveEvent(nextSeq, "turn/start", { turn: 2 }));
    repaired.push(
      liveEvent(
        nextSeq + 1,
        "user/message",
        {
          id: "repair-user-2",
          role: "user",
          content: [{ type: "text", text: "after repair" }],
          source: { kind: "user" },
        },
        true,
      ),
    );
    repaired.push(liveEvent(nextSeq + 2, "turn/end", { turn: 2, reason: { kind: "completed" } }));
    await vi.waitFor(async () => {
      const snapshot = await opened.value.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          turns: [{ input: [{ text: "repaired" }] }, { input: [{ text: "after repair" }] }],
        },
      });
    });
    expect(first.returnCalls).toBe(1);
    await opened.value.close();
    await adapter.close();
  });

  it.each(["header", "prefix", "behind", "gap"] as const)(
    "faults when a replacement follow has a conflicting %s",
    async (kind) => {
      const { adapter, connection } = setup();
      const sessionId = "session-created";
      const cwd = path.resolve(`fixture-follow-${kind}`);
      connection.expectedCwds.set(sessionId, cwd);
      const initial = journalSnapshot(sessionId, cwd, null, undefined, true);
      const initialEvent = structuredClone(
        ((initial.records as Record<string, unknown>[])[0] as Record<string, unknown>)
          .event as Record<string, unknown>,
      );
      let replacement = exactJournalSnapshot({ sessionId, cwd, events: [initialEvent] });
      if (kind === "header") {
        (replacement.header as Record<string, unknown>).createdAt = 2;
      } else if (kind === "prefix") {
        (initialEvent.data as Record<string, unknown>).agentPreset = "changed";
      } else if (kind === "behind") {
        replacement = exactJournalSnapshot({ sessionId, cwd, events: [] });
      } else {
        replacement = exactJournalSnapshot({
          sessionId,
          cwd,
          events: [
            initialEvent,
            exactJournalEvent(2, "model/selection", { provider: "provider", model: "model" }),
          ],
        });
      }
      connection.journalSnapshotQueues.set(sessionId, [initial, replacement]);

      const opened = await adapter.open({ kind: "create", cwd });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const outputs = lifecycleOutputs(opened.value);
      const first = connection.follows.get(sessionId);
      if (!first) throw new Error("missing initial follow");
      first.finish();

      await expect(outputs.next()).resolves.toMatchObject({
        value: {
          kind: "event",
          event: { type: "session.faulted", error: { code: "protocolError" } },
        },
      });
      expect(
        connection.streams.filter(({ endpoint }) => endpoint === "session/follow"),
      ).toHaveLength(2);
      await adapter.close();
    },
  );

  it("faults after a second normally-ended follow without opening a third generation", async () => {
    const { adapter, connection } = setup();
    const sessionId = "session-created";
    const cwd = path.resolve("fixture-follow-second-loss");
    connection.expectedCwds.set(sessionId, cwd);
    const initial = journalSnapshot(sessionId, cwd, null, undefined, true);
    connection.journalSnapshotQueues.set(sessionId, [initial, structuredClone(initial)]);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);
    const first = connection.follows.get(sessionId);
    if (!first) throw new Error("missing initial follow");
    first.finish();
    await vi.waitFor(() =>
      expect(
        connection.streams.filter(({ endpoint }) => endpoint === "session/follow"),
      ).toHaveLength(2),
    );
    const second = connection.follows.get(sessionId);
    if (!second || second === first) throw new Error("missing replacement follow");
    second.finish();

    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "session.faulted", error: { code: "unavailable" } },
      },
    });
    expect(connection.streams.filter(({ endpoint }) => endpoint === "session/follow")).toHaveLength(
      2,
    );
    await adapter.close();
  });

  it("aborts and closes a replacement follow that is still waiting for its snapshot", async () => {
    const { adapter, connection } = setup();
    const sessionId = "session-created";
    const cwd = path.resolve("fixture-follow-close-race");
    connection.expectedCwds.set(sessionId, cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);
    const first = connection.follows.get(sessionId);
    if (!first) throw new Error("missing initial follow");
    connection.autoOpenJournal = false;
    first.finish();
    await vi.waitFor(() =>
      expect(
        connection.streams.filter(({ endpoint }) => endpoint === "session/follow"),
      ).toHaveLength(2),
    );
    const replacement = connection.follows.get(sessionId);
    if (!replacement || replacement === first) throw new Error("missing replacement follow");

    await expect(opened.value.close()).resolves.toBeUndefined();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
    expect(replacement.returnCalls).toBe(1);
    await adapter.close();
  });

  it("faults when a replacement follow never emits its opening snapshot", async () => {
    const { adapter, connection } = setup(["created"], { recoveryOpenTimeoutMs: 10 });
    const sessionId = "session-created";
    const cwd = path.resolve("fixture-follow-recovery-timeout");
    connection.expectedCwds.set(sessionId, cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);
    const first = connection.follows.get(sessionId);
    if (!first) throw new Error("missing initial follow");
    connection.autoOpenJournal = false;
    first.finish();
    await vi.waitFor(() =>
      expect(
        connection.streams.filter(({ endpoint }) => endpoint === "session/follow"),
      ).toHaveLength(2),
    );

    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "session.faulted", error: { code: "unavailable" } },
      },
    });
    await adapter.close();
  });

  it("forks one exact completed prefix and verifies the child journal", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-fork");
    const sourceSessionId = "session-source";
    const sourceEvents = forkSourceEvents();
    const inherited = sourceEvents.slice(0, 3);
    const childEvents = [
      ...inherited,
      exactJournalEvent(3, "session/end-seed", { inherited: true }),
      exactJournalEvent(4, "sandbox/mode", { mode: "workspace-write" }),
    ];
    const sourceSnapshot = exactJournalSnapshot({
      sessionId: sourceSessionId,
      cwd,
      events: sourceEvents,
    });
    connection.journalSnapshots.set(sourceSessionId, sourceSnapshot);
    connection.journalSnapshots.set(
      "session-forked",
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        parentSession: sourceSessionId,
        events: childEvents,
      }),
    );

    const opened = await adapter.open({
      kind: "fork",
      ...forkRefs(sourceSessionId, 2),
      cwd,
    });

    expect(opened.ok).toBe(true);
    expect(connection.calls).toContainEqual({
      endpoint: "session/fork",
      args: { request: { sessionId: sourceSessionId, atSeq: 2 } },
    });
    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/fork")).toHaveLength(1);
    expect(connection.journalSnapshots.get(sourceSessionId)).toBe(sourceSnapshot);
    expect(connection.follows.get(sourceSessionId)?.returnCalls).toBe(1);
    if (opened.ok) {
      expect(opened.value.capabilities.history).toEqual({
        fork: true,
        forkAcrossCwd: false,
        rollbackLastTurn: true,
      });
      expect(opened.value.initialState.nativeRef?.nativeSessionId).toBe("session-forked");
      const snapshot = await opened.value.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              nativeTurnRef: {
                nativeSessionId: "session-forked",
                nativeTurnKey: "turn:1",
              },
              checkpoint: {
                nativeSessionId: "session-forked",
                checkpointId: "v4-turn-end:2",
              },
              input: [{ type: "text", text: "first" }],
            },
          ],
        },
      });
      await opened.value.close();
    }
    await adapter.close();
  });

  it("verifies a DSH 0.2.2 independent Fork child that omits its source", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-independent-fork");
    const sourceSessionId = "session-source";
    const sourceEvents = forkSourceEvents();
    connection.journalSnapshots.set(
      sourceSessionId,
      exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: sourceEvents }),
    );
    connection.journalSnapshots.set(
      "session-forked",
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        isSeeded: true,
        events: [
          ...sourceEvents.slice(0, 3),
          exactJournalEvent(3, "session/end-seed", { inherited: true }),
          exactJournalEvent(4, "sandbox/mode", { mode: "workspace-write" }),
        ],
      }),
    );

    const opened = await adapter.open({ kind: "fork", ...forkRefs(sourceSessionId, 2), cwd });

    expect(opened).toMatchObject({
      ok: true,
      value: { initialState: { nativeRef: { nativeSessionId: "session-forked" } } },
    });
    if (opened.ok) await opened.value.close();
    await adapter.close();
  });

  it("opens and forks a Session whose header records the resolved project directory", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-cwd-")));
    const { adapter, connection } = setup();
    try {
      const project = path.join(root, "project");
      const cwd = path.join(root, "link");
      mkdirSync(project);
      symlinkSync(project, cwd, "junction");
      const inherited = forkSourceEvents().slice(0, 3);
      const source = { sessionId: "session-source", events: inherited };
      const child = {
        sessionId: "session-forked",
        isSeeded: true,
        events: [...inherited, exactJournalEvent(3, "session/end-seed", { inherited: true })],
      };
      const snapshots = connection.journalSnapshots;
      snapshots.set(source.sessionId, exactJournalSnapshot({ ...source, cwd: project }));
      snapshots.set(child.sessionId, exactJournalSnapshot({ ...child, cwd: project }));
      const refs = forkRefs(source.sessionId, 2);

      const resumed = await adapter.open({ kind: "resume", cwd, nativeRef: refs.sourceRef });
      expect(resumed).toMatchObject({ ok: true });
      if (resumed.ok) await resumed.value.close();
      const forked = await adapter.open({ kind: "fork", ...refs, cwd });
      expect(forked).toMatchObject({ ok: true });
      if (forked.ok) await forked.value.close();

      // DSH copies the source's spelling, so a child that differs is not this Fork.
      snapshots.set(child.sessionId, exactJournalSnapshot({ ...child, cwd }));
      expect(await adapter.open({ kind: "fork", ...refs, cwd })).toMatchObject({ ok: false });
    } finally {
      await adapter.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back a multi-Turn Session through the penultimate native checkpoint", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-rollback-fork");
    const sourceSessionId = "session-rollback-source";
    const sourceEvents = [
      ...forkSourceEvents(),
      exactJournalEvent(7, "turn/end", { turn: 2, reason: { kind: "completed" } }),
    ];
    const inherited = sourceEvents.slice(0, 3);
    const sourceSnapshot = exactJournalSnapshot({
      sessionId: sourceSessionId,
      cwd,
      headerAgentPreset: "minimal",
      agentPreset: "minimal",
      events: sourceEvents,
    });
    connection.journalSnapshots.set(sourceSessionId, sourceSnapshot);
    connection.journalSnapshots.set(
      "session-forked",
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        parentSession: sourceSessionId,
        headerAgentPreset: "minimal",
        agentPreset: "minimal",
        events: [...inherited, exactJournalEvent(3, "session/end-seed", { inherited: true })],
      }),
    );

    const opened = await adapter.open({
      kind: "rollbackLastTurn",
      sourceRef: forkRefs(sourceSessionId, 2).sourceRef,
      cwd,
    });

    expect(opened.ok).toBe(true);
    expect(connection.calls).toContainEqual({
      endpoint: "session/fork",
      args: { request: { sessionId: sourceSessionId, atSeq: 2 } },
    });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/create")).toBe(false);
    expect(connection.journalSnapshots.get(sourceSessionId)).toBe(sourceSnapshot);
    if (opened.ok) {
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: {
          turns: [{ nativeTurnRef: { nativeSessionId: "session-forked" } }],
        },
      });
      await opened.value.close();
    }
    await adapter.close();
  });

  it("rolls back a single-Turn Session by creating an empty Session with its current Agent Preset", async () => {
    const { adapter, connection } = setup(["rollback-empty"]);
    const cwd = path.resolve("fixture-rollback-create");
    const sourceSessionId = "session-single-turn";
    const sourceSnapshot = exactJournalSnapshot({
      sessionId: sourceSessionId,
      cwd,
      headerAgentPreset: "standard",
      agentPreset: "minimal",
      events: [
        exactJournalEvent(0, "agent-preset/selected", { agentPreset: "minimal" }),
        exactJournalEvent(1, "turn/start", { turn: 1 }),
        exactJournalEvent(2, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ],
    });
    connection.journalSnapshots.set(sourceSessionId, sourceSnapshot);
    connection.journalSnapshots.set(
      "session-rollback-empty",
      exactJournalSnapshot({
        sessionId: "session-rollback-empty",
        cwd,
        headerAgentPreset: "minimal",
        agentPreset: "minimal",
        events: [],
      }),
    );

    const opened = await adapter.open({
      kind: "rollbackLastTurn",
      sourceRef: forkRefs(sourceSessionId, 2).sourceRef,
      cwd,
    });

    expect(opened.ok).toBe(true);
    expect(connection.calls).toContainEqual({
      endpoint: "session/create",
      args: {
        request: {
          sessionId: "session-rollback-empty",
          cwd,
          agentPreset: "minimal",
        },
      },
    });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/fork")).toBe(false);
    expect(connection.journalSnapshots.get(sourceSessionId)).toBe(sourceSnapshot);
    if (opened.ok) {
      expect(opened.value.initialState.nativeRef?.nativeSessionId).toBe("session-rollback-empty");
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: { turns: [] },
      });
      await opened.value.close();
    }
    await adapter.close();
  });

  it("fails closed when a multi-Turn Fork changes the current Agent Preset", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-rollback-fork-preset");
    const sourceSessionId = "session-rollback-preset-source";
    const sourceEvents = [
      ...forkSourceEvents(),
      exactJournalEvent(7, "turn/end", { turn: 2, reason: { kind: "completed" } }),
    ];
    const inherited = sourceEvents.slice(0, 3);
    connection.journalSnapshots.set(
      sourceSessionId,
      exactJournalSnapshot({
        sessionId: sourceSessionId,
        cwd,
        headerAgentPreset: "minimal",
        agentPreset: "minimal",
        events: sourceEvents,
      }),
    );
    connection.journalSnapshots.set(
      "session-forked",
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        parentSession: sourceSessionId,
        headerAgentPreset: "standard",
        agentPreset: "standard",
        events: [...inherited, exactJournalEvent(3, "session/end-seed", { inherited: true })],
      }),
    );

    await expect(
      adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: forkRefs(sourceSessionId, 2).sourceRef,
        cwd,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    await adapter.close();
  });

  it("fails closed when a single-Turn replacement is not empty", async () => {
    const { adapter, connection } = setup(["rollback-not-empty"]);
    const cwd = path.resolve("fixture-rollback-not-empty");
    const sourceSessionId = "session-single-turn-nonempty-child";
    const completedTurn = [
      exactJournalEvent(0, "turn/start", { turn: 1 }),
      exactJournalEvent(1, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ];
    connection.journalSnapshots.set(
      sourceSessionId,
      exactJournalSnapshot({
        sessionId: sourceSessionId,
        cwd,
        agentPreset: "standard",
        events: completedTurn,
      }),
    );
    connection.journalSnapshots.set(
      "session-rollback-not-empty",
      exactJournalSnapshot({
        sessionId: "session-rollback-not-empty",
        cwd,
        agentPreset: "standard",
        events: completedTurn,
      }),
    );

    await expect(
      adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: forkRefs(sourceSessionId, 1).sourceRef,
        cwd,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    await adapter.close();
  });

  it("rejects a single-Turn rollback when the generated Session ID matches the source", async () => {
    const { adapter, connection } = setup(["rollback-collision"]);
    const cwd = path.resolve("fixture-rollback-collision");
    const sourceSessionId = "session-rollback-collision";
    connection.journalSnapshots.set(
      sourceSessionId,
      exactJournalSnapshot({
        sessionId: sourceSessionId,
        cwd,
        agentPreset: "standard",
        events: [
          exactJournalEvent(0, "turn/start", { turn: 1 }),
          exactJournalEvent(1, "turn/end", { turn: 1, reason: { kind: "completed" } }),
        ],
      }),
    );

    await expect(
      adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: forkRefs(sourceSessionId, 1).sourceRef,
        cwd,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/create")).toBe(false);
    await adapter.close();
  });

  it("rejects empty, active, missing-preset, and malformed-preset rollback sources before mutation", async () => {
    const cwd = path.resolve("fixture-rollback-rejected");
    const cases: Array<{
      readonly name: string;
      readonly events: readonly Record<string, unknown>[];
      readonly agentPreset?: unknown;
      readonly code: string;
    }> = [
      { name: "empty", events: [], code: "invalidState" },
      {
        name: "active",
        events: [exactJournalEvent(0, "turn/start", { turn: 1 })],
        code: "sessionBusy",
      },
      {
        name: "missing preset",
        events: [
          exactJournalEvent(0, "turn/start", { turn: 1 }),
          exactJournalEvent(1, "turn/end", { turn: 1, reason: { kind: "completed" } }),
        ],
        code: "protocolError",
      },
      {
        name: "malformed preset",
        events: [
          exactJournalEvent(0, "turn/start", { turn: 1 }),
          exactJournalEvent(1, "turn/end", { turn: 1, reason: { kind: "completed" } }),
        ],
        agentPreset: 42,
        code: "protocolError",
      },
    ];

    for (const testCase of cases) {
      const { adapter, connection } = setup();
      const sourceSessionId = `session-${testCase.name.replace(" ", "-")}`;
      const snapshot = exactJournalSnapshot({
        sessionId: sourceSessionId,
        cwd,
        events: testCase.events,
      });
      if (testCase.agentPreset !== undefined) {
        const projections = snapshot.projections as { values: Record<string, unknown> };
        projections.values.agentPreset = testCase.agentPreset;
      }
      connection.journalSnapshots.set(sourceSessionId, snapshot);

      const opened = await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: forkRefs(sourceSessionId, 0).sourceRef,
        cwd,
      });

      expect(opened, testCase.name).toMatchObject({
        ok: false,
        error: { code: testCase.code },
      });
      expect(
        connection.calls.some(
          ({ endpoint }) => endpoint === "session/create" || endpoint === "session/fork",
        ),
        testCase.name,
      ).toBe(false);
      await adapter.close();
    }
  });

  it("verifies a Fork against its exact seed while concurrent configuration extends the source", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-fork-growing-source");
    const sourceSessionId = "session-growing-source";
    const inherited = forkSourceEvents().slice(0, 3);
    const sourceAfterFork = [
      ...inherited,
      exactJournalEvent(3, "model/selection", {
        provider: "provider",
        model: "model",
        reasoningEffort: "high",
      }),
      exactJournalEvent(4, "permission/preset", { preset: "workspace-write" }),
      exactJournalEvent(5, "turn/start", { turn: 2 }),
    ];
    connection.journalSnapshotQueues.set(sourceSessionId, [
      exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: inherited }),
      exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: sourceAfterFork }),
    ]);
    connection.journalSnapshots.set(
      "session-forked",
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        parentSession: sourceSessionId,
        events: [...inherited, exactJournalEvent(3, "session/end-seed", { inherited: true })],
      }),
    );

    const opened = await adapter.open({
      kind: "fork",
      ...forkRefs(sourceSessionId, 2),
      cwd,
    });

    expect(opened).toMatchObject({
      ok: true,
      value: { initialState: { nativeRef: { nativeSessionId: "session-forked" } } },
    });
    expect(
      connection.streams.filter(({ endpoint, args }) => {
        if (endpoint !== "session/follow") return false;
        const request = args.request as { address: { sessionId: string } };
        return request.address.sessionId === sourceSessionId;
      }),
    ).toHaveLength(2);
    if (opened.ok) await opened.value.close();
    await adapter.close();
  });

  it("drains one deferred non-idempotent Fork when Adapter close wins the race", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-fork-close-race");
    const sourceSessionId = "session-source-close-race";
    connection.journalSnapshots.set(
      sourceSessionId,
      exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: forkSourceEvents() }),
    );
    let settleFork!: (result: ModernRemoteResult<unknown>) => void;
    connection.forkResponse = new Promise((resolve) => {
      settleFork = resolve;
    });

    const opening = adapter.open({
      kind: "fork",
      ...forkRefs(sourceSessionId, 2),
      cwd,
    });
    await vi.waitFor(() =>
      expect(connection.calls.filter(({ endpoint }) => endpoint === "session/fork")).toHaveLength(
        1,
      ),
    );
    let closeSettled = false;
    const closing = adapter.close().then(() => {
      closeSettled = true;
    });
    await Promise.resolve();
    expect(closeSettled).toBe(false);

    settleFork({ ok: true, value: { sessionId: "session-forked-after-close" } });
    await expect(opening).resolves.toMatchObject({
      ok: false,
      error: {
        message:
          "DeepSeek Harness created the Fork child, but codexhost did not adopt it because post-Fork verification failed",
        retryable: false,
      },
    });
    await closing;

    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/fork")).toHaveLength(1);
    expect(connection.closeCalls).toBe(1);
    expect(closeSettled).toBe(true);
  });

  it("rejects invalid and tail checkpoints before the non-idempotent Fork call", async () => {
    const sourceSessionId = "session-source-invalid";
    const cwd = path.resolve("fixture-fork-invalid");

    for (const checkpointId of ["v4-turn-end:02", "v4-turn-end:4"]) {
      const { adapter, connection } = setup();
      connection.journalSnapshots.set(
        sourceSessionId,
        exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: forkSourceEvents() }),
      );
      const refs = forkRefs(sourceSessionId, 2);
      const opened = await adapter.open({
        kind: "fork",
        sourceRef: refs.sourceRef,
        checkpoint: { ...refs.checkpoint, checkpointId },
        cwd,
      });

      expect(opened).toMatchObject({
        ok: false,
        error: { code: "checkpointNotFound", retryable: false },
      });
      expect(connection.calls.filter(({ endpoint }) => endpoint === "session/fork")).toEqual([]);
      expect(connection.follows.get(sourceSessionId)?.returnCalls).toBe(1);
      await adapter.close();
    }

    const { adapter, connection } = setup();
    const refs = forkRefs(sourceSessionId, 2);
    const opened = await adapter.open({
      kind: "fork",
      sourceRef: { ...refs.sourceRef, harnessId: "other" as never },
      checkpoint: refs.checkpoint,
      cwd,
    });
    expect(opened).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(connection.connectCalls).toBe(0);
    expect(connection.calls).toEqual([]);
    expect(connection.streams).toEqual([]);
    await adapter.close();
  });

  it("fails closed without retry when the native result or child postconditions are wrong", async () => {
    const sourceSessionId = "session-source-failure";
    const cwd = path.resolve("fixture-fork-failure");
    const sourceEvents = forkSourceEvents();
    const inherited = sourceEvents.slice(0, 3);
    const marker = exactJournalEvent(3, "session/end-seed", { inherited: true });
    const validChild = () =>
      exactJournalSnapshot({
        sessionId: "session-forked",
        cwd,
        parentSession: sourceSessionId,
        events: [...inherited, marker],
      });
    const cases: Array<{
      readonly name: string;
      readonly configure: (connection: FakeConnection) => void;
      readonly code: string;
      readonly message?: string;
      readonly forbidden?: readonly string[];
      readonly orphanSafe?: boolean;
    }> = [
      {
        name: "native boundary rejection",
        configure: (connection) => {
          connection.forkResult = {
            ok: false,
            error: { code: "session/fork-unavailable", message: "unavailable", details: {} },
          };
        },
        code: "checkpointNotFound",
      },
      {
        name: "workspace attachment failed after native creation",
        configure: (connection) => {
          connection.forkResult = {
            ok: false,
            error: {
              code: "session/workspace-attach-failed",
              message:
                "forked C:\\private\\fork-secret.txt but failed https://host/?token=fork-token-secret",
              details: {
                sessionId: "session-forked-secret",
                workspaceId: "workspace-secret",
              },
            },
          };
        },
        code: "nativeFailure",
        message:
          "DeepSeek Harness created the Fork child, but codexhost did not adopt it after workspace attachment failed",
        forbidden: [
          "private",
          "fork-secret",
          "fork-token-secret",
          "session-forked-secret",
          "workspace-secret",
        ],
      },
      {
        name: "source identity returned",
        configure: (connection) => {
          connection.forkResult = { ok: true, value: { sessionId: sourceSessionId } };
        },
        code: "protocolError",
      },
      {
        name: "child follow failure after native creation",
        configure: (connection) => {
          connection.followFailureQueues.set("session-forked", [
            new ModernRemoteConnectionError(
              "unavailable",
              "child follow C:\\private-child\\content.txt https://host/?token=child-token",
            ),
          ]);
        },
        code: "unavailable",
        message:
          "DeepSeek Harness created the Fork child, but codexhost did not adopt it because post-Fork verification failed",
        forbidden: ["private-child", "content.txt", "child-token"],
        orphanSafe: true,
      },
      {
        name: "source post-read failure after native creation",
        configure: (connection) => {
          connection.followFailureQueues.set(sourceSessionId, [
            undefined,
            new ModernRemoteConnectionError(
              "unavailable",
              "source reread C:\\private-source\\journal.jsonl https://host/?token=source-token",
            ),
          ]);
        },
        code: "unavailable",
        message:
          "DeepSeek Harness created the Fork child, but codexhost did not adopt it because post-Fork verification failed",
        forbidden: ["private-source", "journal.jsonl", "source-token"],
        orphanSafe: true,
      },
      {
        name: "wrong parent",
        configure: (connection) => {
          const snapshot = validChild();
          (snapshot.header as Record<string, unknown>).parentSession = "other-source";
          connection.journalSnapshots.set("session-forked", snapshot);
        },
        code: "protocolError",
      },
      {
        name: "wrong cwd",
        configure: (connection) => {
          connection.journalSnapshots.set(
            "session-forked",
            exactJournalSnapshot({
              sessionId: "session-forked",
              cwd: path.resolve("other-fork-cwd"),
              parentSession: sourceSessionId,
              events: [...inherited, marker],
            }),
          );
        },
        code: "protocolError",
      },
      {
        name: "wrong seed length",
        configure: (connection) => {
          connection.journalSnapshots.set(
            "session-forked",
            exactJournalSnapshot({
              sessionId: "session-forked",
              cwd,
              parentSession: sourceSessionId,
              events: [
                ...inherited,
                exactJournalEvent(3, "sandbox/mode", { mode: "workspace-write" }),
                exactJournalEvent(4, "session/end-seed", { inherited: true }),
              ],
            }),
          );
        },
        code: "protocolError",
      },
      {
        name: "changed inherited event",
        configure: (connection) => {
          const changed = [...inherited];
          changed[1] = exactJournalEvent(
            1,
            "user/message",
            {
              id: "source-user-1",
              role: "user",
              content: [{ type: "text", text: "changed" }],
              source: { kind: "user" },
            },
            true,
          );
          connection.journalSnapshots.set(
            "session-forked",
            exactJournalSnapshot({
              sessionId: "session-forked",
              cwd,
              parentSession: sourceSessionId,
              events: [...changed, marker],
            }),
          );
        },
        code: "protocolError",
      },
      {
        name: "missing seed marker",
        configure: (connection) => {
          connection.journalSnapshots.set(
            "session-forked",
            exactJournalSnapshot({
              sessionId: "session-forked",
              cwd,
              parentSession: sourceSessionId,
              events: inherited,
            }),
          );
        },
        code: "protocolError",
      },
      {
        name: "later Turn leaked",
        configure: (connection) => {
          const snapshot = validChild();
          (snapshot.records as Record<string, unknown>[]).push({
            type: "event",
            event: exactJournalEvent(4, "turn/start", { turn: 2 }),
          });
          snapshot.cursor = 4;
          (snapshot.projections as Record<string, unknown>).asOfSeq = 4;
          connection.journalSnapshots.set("session-forked", snapshot);
        },
        code: "protocolError",
      },
    ];

    for (const testCase of cases) {
      const { adapter, connection } = setup();
      connection.journalSnapshots.set(
        sourceSessionId,
        exactJournalSnapshot({ sessionId: sourceSessionId, cwd, events: sourceEvents }),
      );
      connection.journalSnapshots.set("session-forked", validChild());
      testCase.configure(connection);

      const opened = await adapter.open({
        kind: "fork",
        ...forkRefs(sourceSessionId, 2),
        cwd,
      });

      expect(opened, testCase.name).toMatchObject({
        ok: false,
        error: {
          code: testCase.code,
          retryable: false,
          ...(testCase.message ? { message: testCase.message } : {}),
        },
      });
      for (const secret of testCase.forbidden ?? []) {
        expect(JSON.stringify(opened), testCase.name).not.toContain(secret);
      }
      if (testCase.orphanSafe) {
        expect(opened, testCase.name).toEqual({
          ok: false,
          error: {
            code: testCase.code,
            message: testCase.message,
            retryable: false,
          },
        });
      }
      expect(
        connection.calls.filter(({ endpoint }) => endpoint === "session/fork"),
        testCase.name,
      ).toHaveLength(1);
      expect(connection.follows.get(sourceSessionId)?.returnCalls, testCase.name).toBe(1);
      const childFollow = connection.follows.get("session-forked");
      if (childFollow) expect(childFollow.returnCalls, testCase.name).toBe(1);
      await adapter.close();
    }
  });

  it("reserves a generated Session identity before concurrent create RPCs", async () => {
    const { adapter, connection } = setup(["collision", "collision"]);
    const cwd = path.resolve("fixture-create-collision");
    connection.expectedCwds.set("session-collision", cwd);

    const opened = await Promise.all([
      adapter.open({ kind: "create", cwd }),
      adapter.open({ kind: "create", cwd }),
    ]);

    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/create")).toHaveLength(
      1,
    );
    expect(opened.filter(({ ok }) => ok)).toHaveLength(1);
    expect(opened.filter(({ ok }) => !ok)).toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "sessionBusy" }),
      }),
    ]);
    for (const result of opened) if (result.ok) await result.value.close();
    await adapter.close();
  });

  it("does not create over a loaded resumed Session identity", async () => {
    const { adapter, connection } = setup(["collision"]);
    const cwd = path.resolve("fixture-loaded-collision");
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId: "deepseek-harness",
      nativeSessionId: "session-collision",
      formatVersion: 1,
    });
    connection.expectedCwds.set("session-collision", cwd);
    const resumed = await adapter.open({ kind: "resume", nativeRef, cwd });
    expect(resumed.ok).toBe(true);

    await expect(adapter.open({ kind: "create", cwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/create")).toEqual([]);
    if (resumed.ok) await resumed.value.close();
    await adapter.close();
  });

  it("releases a create reservation after the Native RPC fails", async () => {
    const { adapter, connection } = setup(["retry", "retry"]);
    const cwd = path.resolve("fixture-create-retry");
    connection.expectedCwds.set("session-retry", cwd);
    const call = connection.call.bind(connection);
    let createAttempts = 0;
    connection.call = <T>(
      endpoint: string,
      args: Readonly<Record<string, unknown>>,
    ): Promise<ModernRemoteResult<T>> => {
      if (endpoint !== "session/create" || createAttempts++ > 0) return call(endpoint, args);
      connection.calls.push({ endpoint, args });
      return Promise.resolve({
        ok: false,
        error: { code: "session/agent-busy", message: "busy", details: {} },
      });
    };

    await expect(adapter.open({ kind: "create", cwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    const retried = await adapter.open({ kind: "create", cwd });
    expect(retried.ok).toBe(true);
    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/create")).toHaveLength(
      2,
    );
    if (retried.ok) await retried.value.close();
    await adapter.close();
  });

  it("resumes only the exact Native ref and authoritative cwd without a resume RPC", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-resume");
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId: "deepseek-harness",
      nativeSessionId: "persisted",
      formatVersion: 1,
    });
    connection.expectedCwds.set("persisted", cwd);

    const opened = await adapter.open({ kind: "resume", nativeRef, cwd });

    expect(opened.ok).toBe(true);
    expect(connection.calls.map(({ endpoint }) => endpoint)).toEqual([
      "session/modelCatalog",
      "permissionPresets/catalog",
    ]);
    if (opened.ok) await opened.value.close();
    await adapter.close();
  });

  it("rehydrates a persisted Session after an Adapter restart", async () => {
    const cwd = path.resolve("fixture-restart-resume");
    const first = setup();
    first.connection.expectedCwds.set("session-created", cwd);
    const created = await first.adapter.open({ kind: "create", cwd });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("created Session omitted its Native ref");
    await created.value.close();
    await first.adapter.close();

    const second = setup();
    second.connection.expectedCwds.set("session-created", cwd);
    second.connection.journalSnapshots.set(
      "session-created",
      journalSnapshot("session-created", cwd, null, undefined, true),
    );
    const resumed = await second.adapter.open({ kind: "resume", nativeRef, cwd });
    expect(resumed).toMatchObject({
      ok: true,
      value: { initialState: { nativeRef } },
    });
    expect(second.connection.calls.some(({ endpoint }) => endpoint === "session/create")).toBe(
      false,
    );
    if (resumed.ok) await resumed.value.close();
    await second.adapter.close();
  });

  it("rejects an invalid resume ref before connection or catalog side effects", async () => {
    const { adapter, connection } = setup();
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId: "other-harness",
      nativeSessionId: "persisted",
      formatVersion: 1,
    });

    await expect(
      adapter.open({ kind: "resume", nativeRef, cwd: "fixture" }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(connection.connectCalls).toBe(0);
    expect(connection.calls).toEqual([]);
    expect(connection.streams).toEqual([]);
    await adapter.close();
  });

  it("inspect reads both configuration catalogs and starts no long-lived stream", async () => {
    const { adapter, connection } = setup();
    await expect(adapter.inspect()).resolves.toMatchObject({ status: "ready" });
    expect(connection.streams).toEqual([]);
    await adapter.close();
  });

  it("inspect advertises the dynamic Permission catalog and live selector", async () => {
    const { adapter, connection } = setup();
    connection.permissionModesEnabled = true;

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "ready",
      permissionModes: {
        modes: [{ id: "workspace-write" }, { id: "danger-full-access" }],
        defaultModeId: "workspace-write",
      },
      capabilities: {
        configuration: { selectPermissionMode: true },
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      },
    });
    await adapter.close();
  });

  it("clears a rejected catalog load without creating an unhandled rejection", async () => {
    const { adapter, connection } = setup();
    connection.call = <T>(): Promise<ModernRemoteResult<T>> =>
      Promise.reject(new Error("catalog failed"));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await expect(adapter.inspect()).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "unavailable" },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      await adapter.close();
    }
  });

  it.each([
    ["unavailable", true],
    ["protocolError", false],
    ["authenticationRequired", false],
    ["processExited", true],
  ] as const)("preserves inspect transport error %s", async (code, retryable) => {
    const { adapter, connection } = setup();
    connection.call = <T>(): Promise<ModernRemoteResult<T>> =>
      Promise.reject(new ModernRemoteConnectionError(code, `typed ${code}`));

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { code, retryable },
    });
    await adapter.close();
  });

  it("applies and rehydrates an explicit create Permission Mode", async () => {
    const { adapter, connection } = setup();
    connection.permissionModesEnabled = true;
    const cwd = path.resolve("fixture-permission");
    connection.expectedCwds.set("session-created", cwd);

    const opened = await adapter.open({
      kind: "create",
      cwd,
      permissionModeId: "danger-full-access" as never,
    });

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(connection.calls).toContainEqual({
      endpoint: "commands/execute",
      args: {
        agentId: "session-created",
        line: "/permission danger-full-access",
        submittedAttachments: [],
      },
    });
    expect(opened.value.initialState.effectivePermissionModeId).toBe("danger-full-access");
    expect(opened.value.capabilities.configuration.selectPermissionMode).toBe(true);
    await opened.value.close();
    await adapter.close();
  });

  it("accepts unattended only after the Modern permission facts agree", async () => {
    const good = setup();
    good.connection.permissionModesEnabled = true;
    const cwd = path.resolve("fixture-unattended");
    good.connection.expectedCwds.set("session-created", cwd);
    const opened = await good.adapter.open({
      kind: "create",
      cwd,
      executionPolicy: "unattended-full-access",
    });
    expect(opened.ok).toBe(true);
    if (opened.ok) await opened.value.close();
    await good.adapter.close();

    const bad = setup();
    bad.connection.permissionModesEnabled = true;
    bad.connection.validUnattendedFacts = false;
    bad.connection.expectedCwds.set("session-created", cwd);
    await expect(
      bad.adapter.open({
        kind: "create",
        cwd,
        executionPolicy: "unattended-full-access",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "nativeFailure" } });
    await bad.adapter.close();
  });

  it("rejects combining explicit Permission Mode with unattended before startup", async () => {
    const { adapter, connection } = setup();
    await expect(
      adapter.open({
        kind: "create",
        cwd: "fixture",
        permissionModeId: "workspace-write" as never,
        executionPolicy: "unattended-full-access",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(connection.connectCalls).toBe(0);
    await adapter.close();
  });

  it("rejects an unknown open kind before startup", async () => {
    const { adapter, connection } = setup();

    await expect(adapter.open({ kind: "future", cwd: "fixture" } as never)).resolves.toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    expect(connection.connectCalls).toBe(0);
    await adapter.close();
  });

  it("rejects an invalid explicit Model before creating a Native Session", async () => {
    const { adapter, connection } = setup();
    const opened = await adapter.open({
      kind: "create",
      cwd: "fixture",
      model: { id: "model" as never },
    });
    expect(opened).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/create")).toBe(false);
    await adapter.close();
  });

  it("configures a fresh Session when control omits its initial Model projection", async () => {
    const { adapter, connection } = setup();
    connection.permissionModesEnabled = true;
    const cwd = path.resolve("fixture-thinking");
    connection.expectedCwds.set("session-created", cwd);
    const inspection = await adapter.inspect();
    expect(inspection.status).toBe("ready");
    if (inspection.status !== "ready") return;
    const defaultModel = inspection.catalog.defaultModel;
    const defaultThinkingOptionId = inspection.catalog.defaultThinkingOptionId;
    if (!defaultModel || !defaultThinkingOptionId) {
      throw new Error("fixture catalog omitted its default Model or Thinking option");
    }
    const opened = await adapter.open({
      kind: "create",
      cwd,
      model: defaultModel,
      thinkingOptionId: defaultThinkingOptionId,
      permissionModeId: "danger-full-access" as never,
    });
    expect(opened.ok).toBe(true);
    expect(connection.calls).toContainEqual({
      endpoint: "session/selectModel",
      args: {
        request: {
          sessionId: "session-created",
          provider: "provider",
          model: "model",
          reasoningEffort: "high",
        },
      },
    });
    expect(connection.calls).toContainEqual({
      endpoint: "commands/execute",
      args: {
        agentId: "session-created",
        line: "/permission danger-full-access",
        submittedAttachments: [],
      },
    });
    if (opened.ok) {
      expect(opened.value.initialState).toMatchObject({
        effectiveModel: defaultModel,
        effectiveThinkingOptionId: "high",
        effectivePermissionModeId: "danger-full-access",
      });
      await opened.value.close();
    }
    await adapter.close();
  });

  it.each([
    { permissionModeId: "allow" as never },
    { executionPolicy: "unattended-full-access" as const },
  ])("rejects create Permission configuration when no catalog exists", async (extra) => {
    const { adapter, connection } = setup();
    const opened = await adapter.open({ kind: "create", cwd: "fixture", ...extra });
    expect(opened).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(connection.calls.some(({ endpoint }) => endpoint === "session/create")).toBe(false);
    await adapter.close();
  });

  it("maps a Native create failure without retaining secret details", async () => {
    const { adapter, connection } = setup();
    const secret = "adapter-secret-canary";
    connection.call = <T>(
      endpoint: string,
      args: Readonly<Record<string, unknown>>,
    ): Promise<ModernRemoteResult<T>> => {
      connection.calls.push({ endpoint, args });
      if (endpoint === "session/modelCatalog") {
        return Promise.resolve({ ok: true, value: catalogValue() } as ModernRemoteResult<T>);
      }
      if (endpoint === "permissionPresets/catalog") {
        return Promise.resolve({
          ok: false,
          error: { code: "gateway/service-unavailable", message: "unavailable", details: {} },
        } as ModernRemoteResult<T>);
      }
      const failure: ModernRemoteFailure = {
        code: "session/agent-busy",
        message: `Bearer ${secret}`,
        details: { token: secret },
      };
      return Promise.resolve({ ok: false, error: failure });
    };
    const result = await adapter.open({ kind: "create", cwd: "fixture" });
    expect(result).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(JSON.stringify(result)).not.toContain(secret);
    await adapter.close();
  });

  it("seals and drains an in-flight open before close resolves", async () => {
    const { adapter, connection } = setup();
    const cwd = path.resolve("fixture-closing");
    connection.expectedCwds.set("session-created", cwd);
    connection.autoOpenJournal = false;
    const opening = adapter.open({ kind: "create", cwd });
    await vi.waitFor(() => expect(connection.follows.has("session-created")).toBe(true));

    const closing = adapter.close();
    await expect(opening).resolves.toMatchObject({ ok: false });
    await expect(closing).resolves.toBeUndefined();
    await expect(adapter.open({ kind: "create", cwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });

  it("stops accepting before a global event protocol fault can create another Session", async () => {
    const { adapter, connection } = setup(["created", "second"]);
    const cwd = path.resolve("fixture-event-fault");
    connection.expectedCwds.set("session-created", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const outputs = lifecycleOutputs(opened.value);

    connection.events.push({ invalid: true });
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "session.faulted", error: { code: "protocolError" } },
      },
    });
    const creates = connection.calls.filter(({ endpoint }) => endpoint === "session/create");
    await expect(adapter.open({ kind: "create", cwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError" },
    });
    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/create")).toHaveLength(
      creates.length,
    );
    await adapter.close();
  });

  it("seals admission while global event failure waits for native cancellation", async () => {
    const { adapter, connection } = setup(["created", "orphan"]);
    const cwd = path.resolve("fixture-event-failure-window");
    connection.expectedCwds.set("session-created", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const cancellation = Promise.withResolvers<ModernRemoteResult<unknown>>();
    connection.cancelResponse = cancellation.promise;

    connection.events.push({ invalid: true });
    await vi.waitFor(() =>
      expect(connection.calls.some(({ endpoint }) => endpoint === "session/cancel")).toBe(true),
    );
    const createsBefore = connection.calls.filter(
      ({ endpoint }) => endpoint === "session/create",
    ).length;
    await expect(adapter.open({ kind: "create", cwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError" },
    });
    expect(connection.calls.filter(({ endpoint }) => endpoint === "session/create")).toHaveLength(
      createsBefore,
    );

    let closed = false;
    const closing = adapter.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    cancellation.resolve({ ok: true, value: { accepted: true } });
    await closing;
    expect(closed).toBe(true);
  });

  it("faults only the loaded Session targeted by a malformed claimed request", async () => {
    const { adapter, connection } = setup(["broken", "healthy"]);
    const brokenCwd = path.resolve("fixture-broken-event");
    const healthyCwd = path.resolve("fixture-healthy-event");
    connection.expectedCwds.set("session-broken", brokenCwd);
    connection.expectedCwds.set("session-healthy", healthyCwd);
    const broken = await adapter.open({ kind: "create", cwd: brokenCwd });
    const healthy = await adapter.open({ kind: "create", cwd: healthyCwd });
    expect(broken.ok).toBe(true);
    expect(healthy.ok).toBe(true);
    if (!broken.ok || !healthy.ok) return;
    const brokenOutputs = lifecycleOutputs(broken.value);

    connection.events.push({
      type: "waterfall",
      event: "user-questions/request",
      eventId: "malformed-question",
      agentId: "session-broken",
      request: { questions: [] },
    });
    await expect(brokenOutputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "session.faulted", error: { code: "protocolError" } },
      },
    });
    await expect(healthy.value.readSnapshot()).resolves.toMatchObject({ ok: true });
    await expect(adapter.inspect()).resolves.toMatchObject({ status: "ready" });
    await healthy.value.close();
    await adapter.close();
  });

  it("closes Session events and control before the owned connection", async () => {
    const { adapter, connection } = setup(["created"]);
    const cwd = path.resolve("fixture-close-order");
    connection.expectedCwds.set("session-created", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);

    await adapter.close();
    const follow = connection.timeline.indexOf("follow.return:session-created");
    const events = connection.timeline.indexOf("events.return");
    const control = connection.timeline.indexOf("control.return");
    const connectionClose = connection.timeline.indexOf("connection.close");
    expect(follow).toBeGreaterThan(-1);
    expect(events).toBeGreaterThan(follow);
    expect(control).toBeGreaterThan(events);
    expect(connectionClose).toBeGreaterThan(control);
  });

  it("retries a failed managed process stop on retryClose and recovers once confirmed", async () => {
    const { adapter, connection } = setup();
    connection.closeError = new Error("process tree survived");
    await expect(adapter.close()).rejects.toThrow("process tree survived");
    expect(connection.closeCalls).toBe(1);
    expect(adapter.processStopped).toBe(false);
    await expect(adapter.close()).rejects.toThrow("process tree survived");
    expect(connection.closeCalls).toBe(1);

    connection.closeError = undefined;
    await expect(adapter.retryClose()).resolves.toBeUndefined();
    expect(connection.closeCalls).toBe(2);
    expect(adapter.processStopped).toBe(true);
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("keeps retryClose single-flight while close is still pending", async () => {
    const { adapter, connection } = setup();
    const closeGate = Promise.withResolvers<void>();
    connection.closeResult = closeGate.promise;
    const closing = adapter.close();
    const retrying = adapter.retryClose();
    expect(retrying).toBe(closing);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(connection.closeCalls).toBe(1);
    closeGate.resolve();
    await Promise.all([closing, retrying]);
    expect(connection.closeCalls).toBe(1);
    await expect(adapter.retryClose()).resolves.toBeUndefined();
    expect(connection.closeCalls).toBe(1);
  });

  it("retries a failed fault close through fault cleanup without normally closing the session", async () => {
    const cwd = path.resolve("fixture-fault-retry");
    const { adapter, connection } = setup(["retry"], { version: "0.2.2-rc.5" });
    connection.journalSnapshots.set(
      "session-retry",
      exactJournalSnapshot({ sessionId: "session-retry", cwd, events: [] }),
    );
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    const sessionClose = vi.spyOn(opened.value, "close");
    const closeGate = Promise.withResolvers<void>();
    connection.closeResult = closeGate.promise;
    connection.fault(new ModernRemoteConnectionError("processExited", "DSH exited"));
    const closing = adapter.close();
    const retryWhilePending = adapter.retryClose();
    expect(retryWhilePending).toBe(closing);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(connection.closeCalls).toBe(1);
    closeGate.reject(new Error("process tree survived"));
    await expect(closing).rejects.toThrow("process tree survived");
    expect(adapter.processStopped).toBe(false);

    connection.closeResult = undefined;
    await expect(adapter.retryClose()).resolves.toBeUndefined();
    expect(connection.closeCalls).toBe(2);
    expect(adapter.processStopped).toBe(true);
    expect(sessionClose).not.toHaveBeenCalled();
  });

  it("does not retry a close that failed after the Windows root already exited", async () => {
    const { adapter, connection } = setup();
    connection.closeError = new Error(
      "DeepSeek Harness process tree could not be stopped: Windows root already exited",
    );
    await expect(adapter.close()).rejects.toThrow("Windows root already exited");
    expect(connection.closeCalls).toBe(1);
    await expect(adapter.retryClose()).rejects.toThrow("Windows root already exited");
    expect(connection.closeCalls).toBe(1);
  });

  it("retains a failed Session flush across retryClose after a failed process stop", async () => {
    const cwd = path.resolve("fixture-normal-flush-retry");
    const { adapter, connection } = setup(["flush-retry"], { version: "0.2.2-rc.5" });
    connection.journalSnapshots.set(
      "session-flush-retry",
      exactJournalSnapshot({ sessionId: "session-flush-retry", cwd, events: [] }),
    );
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    const flushError = new Error("Session flush failed before stop");
    const stopError = new Error("Managed process stop failed");
    connection.flushSession.mockRejectedValueOnce(flushError);
    connection.setSessionEnvironment.mockRejectedValueOnce(
      new Error("Transient revocation failed"),
    );
    connection.closeError = stopError;

    const first = await adapter.close().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(AggregateError);
    if (!(first instanceof AggregateError)) throw first;
    expect(first.errors).toEqual([flushError, stopError]);
    expect(connection.closeCalls).toBe(1);
    expect(adapter.processStopped).toBe(false);

    connection.closeError = undefined;
    await expect(adapter.retryClose()).rejects.toBe(flushError);
    expect(adapter.processStopped).toBe(true);
    expect(connection.closeCalls).toBe(2);
    expect(connection.flushSession).toHaveBeenCalledTimes(1);
  });

  it("retains a failed Session fault flush across retryClose after a failed process stop", async () => {
    const cwd = path.resolve("fixture-fault-session-retry");
    const { adapter, connection } = setup(["fault-retry"], { version: "0.2.2-rc.5" });
    connection.journalSnapshots.set(
      "session-fault-retry",
      exactJournalSnapshot({ sessionId: "session-fault-retry", cwd, events: [] }),
    );
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    const flushError = new Error("Session fault flush persistence failed");
    const stopError = new Error("Managed process stop failed");
    connection.flushSession.mockRejectedValueOnce(flushError);
    connection.setSessionEnvironment.mockRejectedValueOnce(
      new Error("Transient fault revocation failed"),
    );
    connection.closeError = stopError;
    const sessionClosing = opened.value.close().catch((error: unknown) => error);
    connection.fault(new ModernRemoteConnectionError("processExited", "DSH exited"));

    const first = await adapter.close().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(AggregateError);
    if (!(first instanceof AggregateError)) throw first;
    expect(first.errors).toEqual([flushError, stopError]);
    expect(connection.closeCalls).toBe(1);
    expect(adapter.processStopped).toBe(false);

    connection.closeError = undefined;
    await expect(adapter.retryClose()).rejects.toBe(flushError);
    expect(adapter.processStopped).toBe(true);
    expect(connection.closeCalls).toBe(2);
    expect(((await sessionClosing) as Error).message).toContain(
      "Session fault flush persistence failed",
    );
  });

  it("clears a recovered pending revocation error across retryClose", async () => {
    const cwd = path.resolve("fixture-revocation-retry");
    const { adapter, connection } = setup(["revocation-retry"], { version: "0.2.2-rc.5" });
    connection.journalSnapshots.set(
      "session-revocation-retry",
      exactJournalSnapshot({ sessionId: "session-revocation-retry", cwd, events: [] }),
    );
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    let failRevocation = true;
    const revocationError = new Error("Delegation revocation failed");
    const stopError = new Error("Managed process stop failed");
    connection.setSessionEnvironment.mockImplementation(async () => {
      if (failRevocation) throw revocationError;
    });
    connection.closeError = stopError;

    const first = await adapter.close().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(AggregateError);
    if (!(first instanceof AggregateError)) throw first;
    expect(first.errors).toEqual([revocationError, stopError]);
    expect(adapter.processStopped).toBe(false);

    failRevocation = false;
    connection.closeError = undefined;
    await expect(adapter.retryClose()).resolves.toBeUndefined();
    expect(adapter.processStopped).toBe(true);
    expect(connection.closeCalls).toBe(2);
  });

  it("clears a stop-unconfirmed cancel failure once retryClose confirms process stop", async () => {
    const { adapter, connection } = setup(["cancel-retry", "req-cancel-retry"]);
    const cwd = path.resolve("fixture-cancel-retry");
    const sessionId = "session-cancel-retry";
    connection.expectedCwds.set(sessionId, cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    await startRunningTurn(
      connection,
      opened.value,
      sessionId,
      "turn-cancel-retry",
      "req-cancel-retry",
    );
    connection.cancelResponse = Promise.resolve({
      ok: false,
      error: { code: "session/cancel-rejected", message: "cancel rejected", details: {} },
    });
    const envCallsBeforeClose = connection.setSessionEnvironment.mock.calls.length;
    connection.setSessionEnvironment.mockRejectedValueOnce(
      new Error("Transient cancel revocation failed"),
    );
    const stopError = new Error("Managed process stop failed");
    connection.closeError = stopError;

    const first = await adapter.close().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(AggregateError);
    if (!(first instanceof AggregateError)) throw first;
    expect(first.errors).toEqual([
      expect.objectContaining({ message: expect.stringContaining("cancel rejected") }),
      stopError,
    ]);
    expect(connection.setSessionEnvironment).toHaveBeenCalledTimes(envCallsBeforeClose + 2);
    expect(adapter.processStopped).toBe(false);

    connection.closeError = undefined;
    await expect(adapter.retryClose()).resolves.toBeUndefined();
    expect(adapter.processStopped).toBe(true);
    expect(connection.closeCalls).toBe(2);
  });

  it("reports only the original flush failure after cancel and flush both fail and stop retries", async () => {
    const { adapter, connection } = setup(["cancel-flush", "req-cancel-flush"]);
    const cwd = path.resolve("fixture-cancel-flush-retry");
    const sessionId = "session-cancel-flush";
    connection.expectedCwds.set(sessionId, cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    await startRunningTurn(
      connection,
      opened.value,
      sessionId,
      "turn-cancel-flush",
      "req-cancel-flush",
    );
    connection.cancelResponse = Promise.resolve({
      ok: false,
      error: { code: "session/cancel-rejected", message: "cancel rejected", details: {} },
    });
    const flushError = new Error("Session flush persistence failed simultaneously");
    const stopError = new Error("Managed process stop failed");
    connection.flushSession.mockRejectedValueOnce(flushError);
    connection.closeError = stopError;

    const first = await adapter.close().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(AggregateError);
    if (!(first instanceof AggregateError)) throw first;
    expect(first.errors).toEqual([
      flushError,
      expect.objectContaining({ message: expect.stringContaining("cancel rejected") }),
      stopError,
    ]);
    expect(adapter.processStopped).toBe(false);

    connection.closeError = undefined;
    await expect(adapter.retryClose()).rejects.toBe(flushError);
    expect(adapter.processStopped).toBe(true);
    expect(connection.closeCalls).toBe(2);
  });

  it("propagates an owned connection cleanup failure", async () => {
    const { adapter, connection } = setup();
    connection.closeError = new Error("process tree survived");

    await expect(adapter.close()).rejects.toThrow("process tree survived");
    expect(connection.closeCalls).toBe(1);
  });

  async function startRunningTurn(
    connection: FakeConnection,
    session: HarnessSession,
    sessionId: string,
    turnId: string,
    rpcId: string,
  ): Promise<AsyncIterator<HarnessOutput>> {
    const outputs = lifecycleOutputs(session);
    await session.execute({
      type: "turn.start",
      turnId: turnId as never,
      input: [{ type: "text", text: "running" }],
    });
    const follow = connection.follows.get(sessionId);
    follow?.push(liveEvent(1, "turn/start", { turn: 1 }));
    follow?.push(
      liveEvent(
        2,
        "user/message",
        {
          id: `u-${rpcId}`,
          role: "user",
          content: [{ type: "text", text: "running" }],
          source: { kind: "user", rpcId },
        },
        true,
      ),
    );
    await expect(outputs.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "turn.started" } },
    });
    return outputs;
  }

  it.each(["flush", "cancel", "fault"] as const)(
    "preserves both %s and revocation failures on repeated close",
    async (stage) => {
      const { adapter, connection } = setup(["close-cleanup", "req-1"], {
        version: "0.2.2-rc.5",
      });
      const cwd = path.resolve("fixture-close-cleanup");
      const sessionId = "session-close-cleanup";
      connection.expectedCwds.set(sessionId, cwd);
      if (stage === "flush") {
        connection.journalSnapshots.set(
          sessionId,
          exactJournalSnapshot({ sessionId, cwd, events: [] }),
        );
      }
      try {
        const opened = await adapter.open({ kind: "create", cwd });
        if (!opened.ok) {
          throw new Error(opened.error.message);
        }
        if (stage !== "flush") {
          await startRunningTurn(connection, opened.value, sessionId, "turn-1", "req-1");
          connection.cancelResponse = Promise.resolve({
            ok: false,
            error: { code: "session/cancel-rejected", message: "cancel rejected", details: {} },
          });
        } else {
          connection.flushSession.mockRejectedValueOnce(new Error("Session flush failed"));
        }
        const revocationError = new ModernRemoteConnectionError(
          "unavailable",
          "Revocation unconfirmed (HTTP 503)",
        );
        connection.setSessionEnvironment.mockRejectedValueOnce(revocationError);
        const closing = opened.value.close();
        if (stage === "fault") {
          connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
        }
        const failure: unknown = await closing.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AggregateError);
        if (!(failure instanceof AggregateError)) {
          throw failure;
        }
        const primaryMessage = stage === "flush" ? "Session flush failed" : "cancel rejected";
        expect(failure.errors).toEqual([
          expect.objectContaining({ message: expect.stringContaining(primaryMessage) }),
          revocationError,
        ]);
        expect(failure.message).toContain(primaryMessage);
        expect(failure.message).toContain(revocationError.message);
        await expect(opened.value.close()).rejects.toBe(failure);
        await expect(adapter.close()).resolves.toBeUndefined();
      } finally {
        await adapter.close().catch(() => undefined);
      }
    },
  );

  it("confirms active Session release once fault cleanup stops the managed process", async () => {
    const onFault = vi.fn();
    const { adapter, connection } = setup(["journal-first", "adapter-fault", "req-1", "req-2"], {
      onFault,
    });
    const cwd = path.resolve("fixture-fault-process-stop");
    connection.expectedCwds.set("session-journal-first", cwd);
    connection.expectedCwds.set("session-adapter-fault", cwd);

    const first = await adapter.open({ kind: "create", cwd });
    const second = await adapter.open({ kind: "create", cwd });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const firstOutputs = await startRunningTurn(
      connection,
      first.value,
      "session-journal-first",
      "turn-journal-first",
      "req-1",
    );
    await startRunningTurn(
      connection,
      second.value,
      "session-adapter-fault",
      "turn-adapter-fault",
      "req-2",
    );

    // First session faults alone while dsh web is still alive: release must stay blocked.
    connection.follows
      .get("session-journal-first")
      ?.push({ type: "event", event: { invalid: true } });
    await expect(firstOutputs.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "turn.completed", outcome: { status: "failed" } } },
    });
    await expect(firstOutputs.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "session.faulted" } },
    });
    await expect(first.value.close()).rejects.toThrow("native execution stop was not confirmed");

    let resolveProcessStop!: () => void;
    connection.closeResult = new Promise<void>((resolve) => {
      resolveProcessStop = resolve;
    });
    connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
    expect(onFault).toHaveBeenCalledTimes(1);

    let secondClosed = false;
    const secondClose = second.value.close().then(() => {
      secondClosed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(secondClosed).toBe(false);

    resolveProcessStop();
    await expect(secondClose).resolves.toBeUndefined();
    await expect(first.value.close()).resolves.toBeUndefined();
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("resumes on the first Host-order release when the journal faults before the connection", async () => {
    const { adapter, connection } = setup(["journal-first", "req-1"]);
    const replacement = setup();
    const cwd = path.resolve("fixture-first-fault-release");
    const sessionId = "session-journal-first";
    connection.expectedCwds.set(sessionId, cwd);
    replacement.connection.expectedCwds.set(sessionId, cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing Native Session reference");
    const outputs = await startRunningTurn(connection, session, sessionId, "turn-1", "req-1");
    const feed = connection.follows.get(sessionId);
    if (!feed) throw new Error("missing journal feed");
    const localCleanup = Promise.withResolvers<undefined>();
    const returnFollow = feed.return.bind(feed);
    vi.spyOn(feed, "return").mockImplementation(async () => {
      const result = await returnFollow();
      await localCleanup.promise;
      return result;
    });
    feed.push({ type: "event", event: { invalid: true } });
    await expect(outputs.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "turn.completed", outcome: { status: "failed" } } },
    });
    await expect(outputs.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "session.faulted" } },
    });

    const processStop = Promise.withResolvers<undefined>();
    connection.closeResult = processStop.promise;
    const recovering = session.close().then(() =>
      replacement.adapter.open({
        kind: "resume",
        cwd,
        nativeRef,
      }),
    );
    const result = expect(recovering).resolves.toMatchObject({
      ok: true,
      value: { initialState: { nativeRef } },
    });
    connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
    localCleanup.resolve(undefined);
    processStop.resolve(undefined);

    await result;
    const resumed = await recovering;
    if (resumed.ok) await resumed.value.close();
    await Promise.all([adapter.close(), replacement.adapter.close()]);
  });

  it("confirms the first close when the Adapter faults while waiting for native cancellation", async () => {
    const { adapter, connection } = setup(["closing", "req-1"]);
    const cwd = path.resolve("fixture-fault-during-close");
    const sessionId = "session-closing";
    connection.expectedCwds.set(sessionId, cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs = await startRunningTurn(connection, session, sessionId, "turn-1", "req-1");

    // Acknowledge the cancel request without sending the native turn/end.
    connection.cancelResponse = Promise.resolve({ ok: true, value: { accepted: true } });
    const processStop = Promise.withResolvers<undefined>();
    connection.closeResult = processStop.promise;
    const closing = session.close();
    const closeOutcome = closing.then(
      () => "closed",
      () => "rejected",
    );
    const nextTick = () =>
      new Promise<"pending">((resolve) => setImmediate(() => resolve("pending")));
    try {
      await expect(Promise.race([closeOutcome, nextTick()])).resolves.toBe("pending");
      connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
      await expect(outputs.next()).resolves.toMatchObject({
        value: { kind: "event", event: { type: "turn.completed", outcome: { status: "failed" } } },
      });
      await expect(Promise.race([closeOutcome, nextTick()])).resolves.toBe("pending");
    } finally {
      processStop.resolve(undefined);
    }
    await expect(closing).resolves.toBeUndefined();
    await expect(session.close()).resolves.toBeUndefined();
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("releases a cancel-failed Session after managed process exit without masking flush failure", async () => {
    const { adapter, connection } = setup(["cancel-failed", "flush-failed", "req-1", "req-2"]);
    const cwd = path.resolve("fixture-close-before-fault");
    connection.expectedCwds.set("session-cancel-failed", cwd);
    connection.expectedCwds.set("session-flush-failed", cwd);

    const cancelOnly = await adapter.open({ kind: "create", cwd });
    const flushFailed = await adapter.open({ kind: "create", cwd });
    expect(cancelOnly.ok).toBe(true);
    expect(flushFailed.ok).toBe(true);
    if (!cancelOnly.ok || !flushFailed.ok) return;

    await startRunningTurn(
      connection,
      cancelOnly.value,
      "session-cancel-failed",
      "turn-cancel-failed",
      "req-1",
    );
    await startRunningTurn(
      connection,
      flushFailed.value,
      "session-flush-failed",
      "turn-flush-failed",
      "req-2",
    );

    connection.cancelResponse = Promise.resolve({
      ok: false,
      error: { code: "session/cancel-rejected", message: "cancel rejected", details: {} },
    });
    await expect(cancelOnly.value.close()).rejects.toThrow("cancel rejected");
    await expect(cancelOnly.value.close()).rejects.toThrow("cancel rejected");

    connection.flushSession.mockRejectedValueOnce(new Error("export flush failed"));
    await expect(flushFailed.value.close()).rejects.toThrow("cancel rejected");

    connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
    await expect(cancelOnly.value.close()).resolves.toBeUndefined();
    await expect(flushFailed.value.close()).rejects.toThrow("cancel rejected");
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("drains an in-flight open that registered a Session before event startup faults", async () => {
    const { adapter, connection } = setup(["pending-events"], {}, new Feed());
    const cwd = path.resolve("fixture-open-events-fault");
    connection.expectedCwds.set("session-pending-events", cwd);

    const opening = adapter.open({ kind: "create", cwd });
    await vi.waitFor(() =>
      expect(connection.streams.some(({ endpoint }) => endpoint === "$events")).toBe(true),
    );

    let resolveProcessStop!: () => void;
    connection.closeResult = new Promise<void>((resolve) => {
      resolveProcessStop = resolve;
    });
    connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));

    await expect(opening).resolves.toMatchObject({ ok: false });
    resolveProcessStop();
    await expect(adapter.close()).resolves.toBeUndefined();
  });

  it("keeps blocking active Session release when fault cleanup cannot stop the managed process", async () => {
    const { adapter, connection } = setup(["active", "req-active"]);
    const cwd = path.resolve("fixture-fault-process-survived");
    connection.expectedCwds.set("session-active", cwd);
    const opened = await adapter.open({ kind: "create", cwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    await startRunningTurn(
      connection,
      opened.value,
      "session-active",
      "turn-survived",
      "req-active",
    );

    connection.closeError = new Error("process tree survived");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      connection.fault(new ModernRemoteConnectionError("unavailable", "stream closed"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      await expect(opened.value.close()).rejects.toThrow("process tree survived");
      await expect(adapter.close()).rejects.toThrow("process tree survived");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("explains Desktop/Web profile separation when Web has no providers but Desktop profile exists", async () => {
    const dshHome = mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-profile-"));
    try {
      mkdirSync(path.join(dshHome, "profiles", "desktop"), { recursive: true });
      writeFileSync(path.join(dshHome, "profiles", "desktop", "cordis.patch.yml"), "- id: ui\n");
      const { adapter, connection } = setup(["empty-web"], {
        environment: { DSH_HOME: dshHome },
        openWebUi: () => Promise.resolve(),
      });
      const originalCall = connection.call.bind(connection);
      connection.call = (endpoint, args) => {
        if (endpoint === "session/modelCatalog") {
          return Promise.resolve({
            ok: true,
            value: {
              default: { provider: "deepseek", model: "deepseek-chat" },
              routableProviders: [],
              groups: [],
              failures: [],
            },
          });
        }
        return originalCall(endpoint, args);
      };

      const inspected = await adapter.inspect();
      expect(inspected).toMatchObject({
        status: "ready",
        catalog: { models: [], thinkingOptions: [] },
        webUi: { open: true },
      });

      const opened = await adapter.open({ kind: "create", cwd: path.resolve("fixture-empty-web") });
      expect(opened).toMatchObject({
        ok: false,
        error: {
          code: "configurationRequired",
          retryable: true,
          message: expect.stringContaining("DSH 桌面端与 Web profile 的 Provider 配置相互独立"),
        },
      });
      await adapter.close();
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("refreshes a cached empty model catalog on open so retrying after configuring Web UI succeeds", async () => {
    const dshHome = mkdtempSync(path.join(os.tmpdir(), "codexhost-dsh-profile-retry-"));
    try {
      mkdirSync(path.join(dshHome, "profiles", "desktop"), { recursive: true });
      writeFileSync(path.join(dshHome, "profiles", "desktop", "cordis.patch.yml"), "- id: ui\n");
      const cwd = path.resolve("fixture-empty-web-retry");
      const { adapter, connection } = setup(["first-empty", "after-config", "cached-follow-up"], {
        environment: { DSH_HOME: dshHome },
        openWebUi: () => Promise.resolve(),
      });
      connection.expectedCwds.set("session-after-config", cwd);
      connection.expectedCwds.set("session-cached-follow-up", cwd);

      let configured = false;
      const originalCall = connection.call.bind(connection);
      connection.call = (endpoint, args) => {
        if (endpoint === "session/modelCatalog" && !configured) {
          connection.calls.push({ endpoint, args });
          return Promise.resolve({
            ok: true,
            value: {
              default: { provider: "deepseek", model: "deepseek-chat" },
              routableProviders: [],
              groups: [],
              failures: [],
            },
          });
        }
        return originalCall(endpoint, args);
      };

      const inspected = await adapter.inspect();
      expect(inspected).toMatchObject({
        status: "ready",
        catalog: { models: [], thinkingOptions: [] },
      });

      const failedOpen = await adapter.open({ kind: "create", cwd });
      expect(failedOpen).toMatchObject({
        ok: false,
        error: {
          code: "configurationRequired",
          retryable: true,
        },
      });

      configured = true;
      const recovered = await adapter.open({ kind: "create", cwd });
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;

      const catalogCallsAfterRecovery = connection.calls.filter(
        ({ endpoint }) => endpoint === "session/modelCatalog",
      ).length;
      const cachedOpen = await adapter.open({ kind: "create", cwd });
      expect(cachedOpen.ok).toBe(true);
      if (!cachedOpen.ok) return;
      expect(
        connection.calls.filter(({ endpoint }) => endpoint === "session/modelCatalog").length,
      ).toBe(catalogCallsAfterRecovery);

      await recovered.value.close();
      await cachedOpen.value.close();
      await adapter.close();
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("auto-closes managed connection after 60s with 0 active sessions and reconnects transparently", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const cwd = path.resolve("fixture-idle-autoclose");
    const ids = ["idle-1", "idle-2"];
    const adapter = new ModernDeepSeekHarnessAdapter(
      { command: "dsh", version: DSH_VERSION, idleCloseMs: 60_000 },
      {
        randomUUID: () => ids.shift() ?? "extra",
        createConnection: () => {
          const conn = new FakeConnection();
          conn.expectedCwds.set("session-idle-1", cwd);
          conn.expectedCwds.set("session-idle-2", cwd);
          connections.push(conn);
          return conn;
        },
      },
    );
    try {
      const first = await adapter.open({ kind: "create", cwd });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(connections).toHaveLength(1);
      expect(connections[0]?.connectCalls).toBe(1);

      // Active session prevents idle auto-close even past 60s.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(connections[0]?.closeCalls).toBe(0);

      // Closing the last active session starts the 60s idle auto-close timer.
      await first.value.close();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(connections[0]?.closeCalls).toBe(0);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(connections[0]?.closeCalls).toBe(1);

      // Opening a new session transparently spawns a fresh managed connection.
      const second = await adapter.open({ kind: "create", cwd });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(connections).toHaveLength(2);
      expect(connections[1]?.connectCalls).toBe(1);

      await second.value.close();
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves idle-close cleanup errors when processStopped is true and reports them on adapter.close()", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const cwd = path.resolve("fixture-idle-cleanup-error");
    const ids = ["cleanup-1", "cleanup-2"];
    const adapter = new ModernDeepSeekHarnessAdapter(
      { command: "dsh", version: DSH_VERSION, idleCloseMs: 60_000 },
      {
        randomUUID: () => ids.shift() ?? "extra",
        createConnection: () => {
          const conn = new FakeConnection();
          conn.expectedCwds.set("session-cleanup-1", cwd);
          conn.expectedCwds.set("session-cleanup-2", cwd);
          connections.push(conn);
          return conn;
        },
      },
    );
    try {
      const first = await adapter.open({ kind: "create", cwd });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const firstConn = connections[0]!;
      firstConn.close = async () => {
        firstConn.closeCalls += 1;
        firstConn.processStopped = true;
        throw new Error("bridge dir cleanup failed");
      };

      await first.value.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(firstConn.closeCalls).toBe(1);

      // Transport can still reconnect cleanly after processStopped === true.
      const second = await adapter.open({ kind: "create", cwd });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      await second.value.close();

      // Final close still surfaces the preserved idle-close cleanup error.
      await expect(adapter.close()).rejects.toThrow("bridge dir cleanup failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins managed connection after webUi.open() until adapter.close(), while pure sessions still idle-close and handle concurrent reconnect", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const cwd = path.resolve("fixture-webui-pin");
    const ids = ["pin-1", "pin-2"];
    const adapter = new ModernDeepSeekHarnessAdapter(
      {
        command: "dsh",
        version: DSH_VERSION,
        idleCloseMs: 60_000,
        openWebUi: () => Promise.resolve(),
      },
      {
        randomUUID: () => ids.shift() ?? "extra",
        createConnection: () => {
          const conn = new FakeConnection();
          conn.expectedCwds.set("session-pin-1", cwd);
          conn.expectedCwds.set("session-pin-2", cwd);
          connections.push(conn);
          return conn;
        },
      },
    );
    try {
      expect(adapter.webUi).toBeDefined();
      await expect(adapter.webUi?.open()).resolves.toEqual({ ok: true, value: undefined });
      expect(connections).toHaveLength(1);
      expect(connections[0]?.openWebUi).toHaveBeenCalledTimes(1);

      // Well past 60s and even hours later: webUi.open() pins the managed process indefinitely.
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(connections[0]?.closeCalls).toBe(0);

      // Opening and closing a session still respects #webUiPinned until adapter.close().
      const opened = await adapter.open({ kind: "create", cwd });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      await opened.value.close();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(connections[0]?.closeCalls).toBe(0);

      await adapter.close();
      expect(connections[0]?.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes concurrent reconnect during in-flight idle auto-close without spawning overlapping connections", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const cwd = path.resolve("fixture-idle-concurrent-reconnect");
    const ids = ["reconn-1", "reconn-2"];
    const adapter = new ModernDeepSeekHarnessAdapter(
      { command: "dsh", version: DSH_VERSION, idleCloseMs: 60_000 },
      {
        randomUUID: () => ids.shift() ?? "extra",
        createConnection: () => {
          const conn = new FakeConnection();
          conn.expectedCwds.set("session-reconn-1", cwd);
          conn.expectedCwds.set("session-reconn-2", cwd);
          connections.push(conn);
          return conn;
        },
      },
    );
    try {
      const first = await adapter.open({ kind: "create", cwd });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const closeGate = Promise.withResolvers<void>();
      const firstConn = connections[0]!;
      firstConn.close = async () => {
        firstConn.closeCalls += 1;
        await closeGate.promise;
        firstConn.processStopped = true;
      };

      await first.value.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(firstConn.closeCalls).toBe(1);

      // Concurrent open() arrives while firstConn.close() is still in flight.
      const reconnectPromise = adapter.open({ kind: "create", cwd });
      await Promise.resolve();
      expect(connections).toHaveLength(1);

      closeGate.resolve();
      const second = await reconnectPromise;
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(connections).toHaveLength(2);
      expect(connections[1]?.connectCalls).toBe(1);

      await second.value.close();
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bypasses an in-flight catalog load when inspect({ refresh: true }) is requested", async () => {
    const conn = new FakeConnection();
    const gate = Promise.withResolvers<ModernRemoteResult<unknown>>();
    const origCall = conn.call.bind(conn);
    let catalogCall = 0;
    conn.call = async <T>(
      endpoint: string,
      args: Readonly<Record<string, unknown>>,
    ): Promise<ModernRemoteResult<T>> => {
      if (endpoint === "session/modelCatalog") {
        catalogCall += 1;
        if (catalogCall === 1) return gate.promise as Promise<ModernRemoteResult<T>>;
        return {
          ok: true,
          value: {
            default: { provider: "deepseek-account", model: "deepseek-reasoner" },
            groups: [
              {
                id: "deepseek-account",
                name: "DeepSeek",
                models: [
                  { id: "deepseek-chat", name: "DeepSeek Chat" },
                  { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
                ],
              },
            ],
            routableProviders: ["deepseek-account"],
            failures: [],
          },
        } as ModernRemoteResult<T>;
      }
      return origCall(endpoint, args);
    };
    const adapter = new ModernDeepSeekHarnessAdapter(
      { command: "dsh", version: DSH_VERSION },
      { createConnection: () => conn },
    );
    try {
      const stale = adapter.inspect();
      await vi.waitFor(() => expect(catalogCall).toBe(1));
      const refreshed = await adapter.inspect({ refresh: true });
      expect(catalogCall).toBe(2);
      expect(refreshed).toMatchObject({
        status: "ready",
        catalog: {
          models: expect.arrayContaining([
            expect.objectContaining({ label: expect.stringContaining("DeepSeek Reasoner") }),
          ]),
        },
      });
    } finally {
      gate.resolve({
        ok: true,
        value: catalogValue(),
      });
      await adapter.close();
    }
  });
});
