import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexTurnProjector } from "@codexhost/protocol-core";

import type { HarnessOutput, HostEvent, HostInteraction } from "@codexhost/harness-adapter";
import {
  harnessPermissionModeCatalogSchema,
  hostTurnIdSchema,
  type HarnessPermissionModeCatalog,
  type HostTurnId,
} from "@codexhost/shared-contracts";

import {
  ModernJournalError,
  openModernJournal,
  type ModernJournal,
  type ModernJournalEvent,
  type ModernJournalJson,
  type ModernJournalLiveItem,
  type ModernJournalRemote,
} from "../../src/modern/journal.js";
import { DEEPSEEK_V4_PROFILE, type DeepSeekModernProfile } from "../../src/profiles/profile.js";
import type { DeepSeekAssistantFrame } from "../../src/profiles/v4.js";
import { ModernModelCatalogError, parseModernModelCatalog } from "../../src/modern/catalog.js";
import type {
  ModernControlJsonValue,
  ModernProjectionRow,
  ModernProjectionSeed,
} from "../../src/modern/control-store.js";
import {
  ModernRemoteConnectionError,
  type ModernRemoteCallOptions,
} from "../../src/modern/remote-connection.js";
import type { ModernRemoteResult } from "../../src/modern/wire.js";
import {
  ModernEventGateway,
  ModernEventGatewayError,
  type ModernApprovalDelivery,
  type ModernQuestionDelivery,
} from "../../src/modern/event-gateway.js";
import {
  MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
  ModernHarnessSession,
  type ModernSessionControl,
} from "../../src/modern/session.js";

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

const SESSION_ID = "modern-session";
/** A goal round's context message, the autonomous source V4 records. */
const GOAL_SOURCE = { kind: "goal", goalId: "goal-1", revision: 1, round: 1 };
const MODEL_CATALOG = parseModernModelCatalog({
  default: { provider: "deepseek", model: "deepseek-v4" },
  routableProviders: ["deepseek"],
  groups: [
    {
      id: "deepseek",
      name: "DeepSeek",
      models: [
        {
          id: "deepseek-v4",
          name: "DeepSeek V4",
          reasoning: {
            efforts: [
              { id: "off", name: "Off" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "high",
          },
        },
      ],
    },
  ],
  failures: [],
});
const PERMISSION_CATALOG = harnessPermissionModeCatalogSchema.parse({
  modes: [
    { id: "ask", label: "Ask" },
    { id: "danger-full-access", label: "Full access", dangerous: true },
  ],
  defaultModeId: "ask",
});

class FakeControl implements ModernSessionControl {
  readonly #listeners = new Map<string, Set<(row: ModernProjectionRow | undefined) => void>>();
  readonly #rows: Record<string, ModernProjectionRow>;

  constructor(permissionModeId?: string) {
    this.#rows = {
      modelSelection: {
        value: {
          lastUsed: null,
          next: { provider: "deepseek", model: "deepseek-v4", reasoningEffort: "high" },
        },
        seq: 0,
      },
      ...(permissionModeId
        ? { permissions: { value: permissionValue(permissionModeId), seq: 0 } }
        : {}),
    };
  }

  seed(_sessionId: string, seed: ModernProjectionSeed): void {
    for (const [key, value] of Object.entries(seed.values)) {
      const current = this.#rows[key];
      if (!current || current.seq < seed.asOfSeq) {
        this.update(key, value as ModernControlJsonValue, seed.asOfSeq);
      }
    }
  }

  snapshot(): Readonly<Record<string, ModernProjectionRow>> {
    return this.#rows;
  }

  subscribe(
    _sessionId: string,
    key: string,
    listener: (row: ModernProjectionRow | undefined) => void,
  ): () => void {
    let listeners = this.#listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => listeners?.delete(listener);
  }

  waitFor(
    _sessionId: string,
    key: string,
    afterSeq: number,
    predicate: (value: ModernControlJsonValue) => boolean,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ModernProjectionRow> {
    const current = this.#rows[key];
    if (current && current.seq > afterSeq && predicate(current.value)) {
      return Promise.resolve(current);
    }
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        unsubscribe();
        reject(new Error("cancelled"));
      };
      const unsubscribe = this.subscribe(SESSION_ID, key, (row) => {
        if (!row || row.seq <= afterSeq || !predicate(row.value)) return;
        options.signal?.removeEventListener("abort", onAbort);
        unsubscribe();
        resolve(row);
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  update(key: string, value: ModernControlJsonValue, seq: number): void {
    const row = { value, seq } as ModernProjectionRow;
    this.#rows[key] = row;
    for (const listener of this.#listeners.get(key) ?? []) listener(row);
  }

  remove(key: string): void {
    delete this.#rows[key];
    for (const listener of this.#listeners.get(key) ?? []) {
      listener(undefined);
    }
  }
}

class EventFeed
  implements AsyncIterable<ModernJournalLiveItem>, AsyncIterator<ModernJournalLiveItem>
{
  readonly #items: IteratorResult<ModernJournalLiveItem>[] = [];
  #pending: ((item: IteratorResult<ModernJournalLiveItem>) => void) | undefined;
  #done = false;
  readonly seen: ModernJournalEvent[] = [];

  push(value: ModernJournalLiveItem): void {
    if (this.#done) return;
    if (!("frame" in value)) this.seen.push(value);
    this.#deliver({ done: false, value });
  }

  finish(): void {
    if (this.#done) return;
    this.#done = true;
    this.#deliver({ done: true, value: undefined });
  }

  next(): Promise<IteratorResult<ModernJournalLiveItem>> {
    const item = this.#items.shift();
    if (item) return Promise.resolve(item);
    if (this.#done) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => {
      this.#pending = resolve;
    });
  }

  return(): Promise<IteratorResult<ModernJournalLiveItem>> {
    this.finish();
    return Promise.resolve({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<ModernJournalLiveItem> {
    return this;
  }

  #deliver(item: IteratorResult<ModernJournalLiveItem>): void {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) pending(item);
    else this.#items.push(item);
  }
}

/** Live V4 Assistant attempts; each frame takes the next Session-wide revision. */
class LiveAttempts {
  #revision = 0;
  #attemptId = "";
  #index = 0;

  constructor(readonly feed: EventFeed) {}

  start(attemptId: string, startedAfterSeq: number, turn = 1, step = 1): void {
    this.#attemptId = attemptId;
    this.#index = 0;
    this.#push({
      type: "start",
      attemptId,
      revision: ++this.#revision,
      startedAfterSeq,
      turn,
      step,
    });
  }

  chunk(chunk: Readonly<Record<string, ModernJournalJson>>): void {
    const revision = ++this.#revision;
    this.#push({
      type: "chunk",
      attemptId: this.#attemptId,
      revision,
      index: this.#index++,
      time: 1_000 + revision,
      chunk,
    });
  }

  commit(seq: number): void {
    this.#push({
      type: "end",
      attemptId: this.#attemptId,
      revision: ++this.#revision,
      index: this.#index,
      outcome: { kind: "committed", eventType: "assistant/message", seq },
    });
  }

  #push(frame: DeepSeekAssistantFrame): void {
    this.feed.push({ type: "assistant-stream", frame });
  }
}

type CallHandler = (
  endpoint: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
  options: ModernRemoteCallOptions | undefined,
) => ModernRemoteResult<unknown> | Promise<ModernRemoteResult<unknown>>;

class FakeRemote implements ModernJournalRemote {
  readonly calls: Array<{
    endpoint: string;
    args: Readonly<Record<string, unknown>>;
    signal: AbortSignal | undefined;
    options: ModernRemoteCallOptions | undefined;
  }> = [];
  streamCalls = 0;
  onUnscriptedCancel?: () => void;

  constructor(
    readonly handlers: CallHandler[],
    readonly replacementFeeds: AsyncIterable<unknown>[] = [],
  ) {}

  call<T>(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    options?: ModernRemoteCallOptions,
  ): Promise<ModernRemoteResult<T>> {
    this.calls.push({ endpoint, args, signal, options });
    const handler = this.handlers.shift();
    if (!handler && endpoint === "session/cancel" && this.onUnscriptedCancel) {
      this.onUnscriptedCancel();
      return Promise.resolve(accepted()) as Promise<ModernRemoteResult<T>>;
    }
    if (!handler) return Promise.reject(new Error(`unexpected call: ${endpoint}`));
    return Promise.resolve(handler(endpoint, args, signal, options)) as Promise<
      ModernRemoteResult<T>
    >;
  }

  openStream<T>(): AsyncIterable<T> {
    this.streamCalls += 1;
    const feed = this.replacementFeeds.shift();
    if (!feed) throw new Error("unexpected openStream");
    return feed as AsyncIterable<T>;
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function event(
  seq: number,
  type: string,
  data: Record<string, unknown>,
  surface = false,
): ModernJournalEvent {
  return {
    type,
    seq,
    time: 1_000 + seq,
    data: data as never,
    ...(surface ? { surfaceOp: "append" as const } : {}),
  };
}

function eventBytes(value: ModernJournalEvent): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function userMessage(seq: number, text: string, rpcId?: string): ModernJournalEvent {
  return sourcedUserMessage(seq, text, {
    kind: "user",
    ...(rpcId === undefined ? {} : { rpcId }),
  });
}

function sourcedUserMessage(
  seq: number,
  text: string,
  source: Readonly<Record<string, unknown>>,
): ModernJournalEvent {
  return event(
    seq,
    "user/message",
    {
      id: `user-${seq}`,
      role: "user",
      content: [{ type: "text", text }],
      source,
    },
    true,
  );
}

function requestHeader(seq: number): ModernJournalEvent {
  return event(seq, "request/header", {
    header: { config: { provider: "deepseek", model: "deepseek-v4" } },
    reason: "initial",
  });
}

function inboxAdmission(seq: number, rpcId: string): ModernJournalEvent {
  return event(seq, "agent/inbox/spliced", {
    target: "next-turn",
    start: 0,
    inserted: [
      {
        id: `inbox-${seq}`,
        role: "user",
        content: [{ type: "text", text: "queued" }],
        source: { kind: "user", rpcId },
      },
    ],
  });
}

/** A settled Assistant message that advertises the `write` call its Turn then runs. */
function assistantMessage(
  seq: number,
  text: string,
  reasoning: string,
  usage: unknown = { inputTokens: 2, outputTokens: 1 },
): ModernJournalEvent {
  return event(
    seq,
    "assistant/message",
    {
      turn: 1,
      step: 1,
      message: {
        id: `assistant-${seq}`,
        role: "assistant",
        content: [
          { type: "reasoning", text: reasoning },
          { type: "text", text },
          { type: "tool-call", id: "call-1", name: "write", arguments: "{}" },
        ],
        source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
      },
      stream: [],
      usage,
    },
    true,
  );
}

function finalAssistantMessage(
  seq: number,
  turn: number,
  text: string,
  reasoning: string,
  step = 1,
): ModernJournalEvent {
  return event(
    seq,
    "assistant/message",
    {
      turn,
      step,
      message: {
        id: `assistant-${seq}`,
        role: "assistant",
        content: [
          { type: "reasoning", text: reasoning },
          { type: "text", text },
        ],
        source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
      },
      stream: [],
      usage: { inputTokens: 2, outputTokens: 1 },
    },
    true,
  );
}

function toolResult(seq: number): ModernJournalEvent {
  return event(
    seq,
    "tool/result",
    {
      turn: 1,
      step: 1,
      message: {
        id: `result-${seq}`,
        role: "tool",
        toolCallId: "call-1",
        isError: false,
        content: [{ type: "text", text: "ok" }],
        source: { kind: "tool", callId: "call-1" },
      },
      meta: { diffs: [{ path: "a.txt", oldText: null, newText: "x\n" }] },
    },
    true,
  );
}

function accepted(): ModernRemoteResult<unknown> {
  return { ok: true, value: { accepted: true } };
}

/** V4 projects only the current value; its options come from the process catalog. */
function permissionValue(currentValue: string): ModernControlJsonValue {
  return { currentValue };
}

function turnId(value: string): HostTurnId {
  return hostTurnIdSchema.parse(value);
}

function setup(
  handlers: CallHandler[],
  history: ModernJournalEvent[] = [],
  uuids = ["autonomous-1", "request-1", "request-2"],
  promptCorrelationGraceMs = 5_000,
  permissionModes: HarnessPermissionModeCatalog | null = null,
  maxHistoryBytes?: number,
  acceptedCorrelationTimeoutMs = MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
  replacementFeeds: AsyncIterable<unknown>[] = [],
  profile: DeepSeekModernProfile = DEEPSEEK_V4_PROFILE,
  maxBufferedLiveBytes?: number,
  refreshModelCatalog?: () => Promise<typeof MODEL_CATALOG>,
  steerConfirmationTimeoutMs?: number,
): {
  feed: EventFeed;
  remote: FakeRemote;
  control: FakeControl;
  journal: ModernJournal & { closeCalls: number };
  session: ModernHarnessSession;
} {
  const feed = new EventFeed();
  const remote = new FakeRemote(handlers, replacementFeeds);
  const control = new FakeControl(permissionModes?.defaultModeId);
  const journal: ModernJournal & { closeCalls: number } = {
    profile,
    header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    cursor: history.length - 1,
    projections: { asOfSeq: history.length - 1, values: {} },
    events: history,
    live: feed,
    closeCalls: 0,
    close(): Promise<void> {
      this.closeCalls += 1;
      feed.finish();
      return Promise.resolve();
    },
  };
  // Native cancellation completes the journal before the transport detaches.
  remote.onUnscriptedCancel = () => {
    const entries = [...history, ...feed.seen];
    let seq = (entries.at(-1)?.seq ?? -1) + 1;
    const start = entries.findLast((entry) => entry.type === "turn/start");
    const turn = (start?.data as { turn?: number } | undefined)?.turn;
    const step = entries.findLast((entry) => entry.type === "step/start");
    const stepEnd = entries.findLast((entry) => entry.type === "step/end");
    const turnEnd = entries.findLast((entry) => entry.type === "turn/end");
    if (turn !== undefined && start && (!turnEnd || start.seq > turnEnd.seq)) {
      if (step && (!stepEnd || step.seq > stepEnd.seq))
        feed.push(event(seq++, "step/end", { turn, step: (step.data as { step: number }).step }));
      feed.push(
        event(seq, "turn/end", { turn, reason: { kind: "aborted", reason: { kind: "user" } } }),
      );
    }
  };
  let uuidIndex = 0;
  const session = new ModernHarnessSession({
    remote,
    journal,
    control,
    eventGateway: new ModernEventGateway(remote),
    modelCatalog: MODEL_CATALOG,
    ...(refreshModelCatalog ? { refreshModelCatalog } : {}),
    permissionModes,
    sessionId: SESSION_ID,
    randomUUID: () => uuids[uuidIndex++] ?? `uuid-${uuidIndex}`,
    now: () => 10,
    promptCorrelationGraceMs,
    acceptedCorrelationTimeoutMs,
    ...(steerConfirmationTimeoutMs === undefined ? {} : { steerConfirmationTimeoutMs }),
    ...(maxHistoryBytes === undefined ? {} : { maxHistoryBytes }),
    ...(maxBufferedLiveBytes === undefined ? {} : { maxBufferedLiveBytes }),
  });
  return { feed, remote, control, journal, session };
}

afterEach(() => {
  vi.useRealTimers();
});

async function nextEvent(iterator: AsyncIterator<HarnessOutput>): Promise<HostEvent> {
  const next = await iterator.next();
  expect(next.done).toBe(false);
  expect(next.value?.kind).toBe("event");
  return (next.value as Extract<HarnessOutput, { kind: "event" }>).event;
}

async function nextInteraction(iterator: AsyncIterator<HarnessOutput>): Promise<HostInteraction> {
  const next = await iterator.next();
  expect(next.done).toBe(false);
  expect(next.value?.kind).toBe("interaction");
  return (next.value as Extract<HarnessOutput, { kind: "interaction" }>).interaction;
}

function approvalDelivery(
  eventId: string,
  respond: ModernApprovalDelivery["respond"],
  request: ModernApprovalDelivery["request"] = {
    toolName: "write",
    callId: "call-1",
    reason: "Allow write?",
  },
): ModernApprovalDelivery {
  return { type: "approval", eventId, sessionId: SESSION_ID, request, respond };
}

function questionDelivery(
  eventId: string,
  request: ModernQuestionDelivery["request"],
  respond: ModernQuestionDelivery["respond"],
  reject: ModernQuestionDelivery["reject"],
): ModernQuestionDelivery {
  return { type: "question", eventId, sessionId: SESSION_ID, request, respond, reject };
}

function beginAutonomousTurn(test: ReturnType<typeof setup>): void {
  test.feed.push(event(0, "turn/start", { turn: 1 }));
  test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
  test.feed.push(
    sourcedUserMessage(2, "goal context", {
      kind: "goal",
      goalId: "goal-1",
      revision: 1,
      round: 1,
    }),
  );
  test.feed.push(requestHeader(3));
}

function finishNativeTurn(test: ReturnType<typeof setup>): void {
  test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
  test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
}

async function eventsThrough(
  iterator: AsyncIterator<HarnessOutput>,
  terminalType: HostEvent["type"],
): Promise<HostEvent[]> {
  const events: HostEvent[] = [];
  while (events.at(-1)?.type !== terminalType) events.push(await nextEvent(iterator));
  return events;
}

/** Stream one native PTC Turn: `run_code` dispatches `pwsh Get-Date` at seq 5-6, 450ms apart. */
async function streamPtcTurn(): Promise<{ test: ReturnType<typeof setup>; emitted: HostEvent[] }> {
  const test = setup([() => accepted()], [], ["request-1"]);
  const outputs = lifecycleOutputs(test.session);
  await test.session.execute({
    type: "turn.start",
    turnId: turnId("ptc-turn"),
    input: [{ type: "text", text: "date" }],
  });
  const runCode = JSON.stringify({ code: "await tools.pwsh({ command: 'Get-Date' })" });
  const dispatch = {
    rootCallId: "call-1",
    parentCallId: "call-1",
    subCallId: "call-1:ptc:1",
    name: "pwsh",
    arguments: { command: "Get-Date" },
  };
  const content = [{ type: "text", text: "2026-09-27" }];
  const source = { kind: "tool", callId: "call-1" };
  const events = [
    event(0, "turn/start", { turn: 1 }),
    event(1, "step/start", { turn: 1, step: 1 }),
    userMessage(2, "date", "request-1"),
    event(
      3,
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: {
          id: "assistant-3",
          role: "assistant",
          content: [{ type: "tool-call", id: "call-1", name: "run_code", arguments: runCode }],
          source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
        },
        stream: [],
      },
      true,
    ),
    event(4, "tool/call", {
      turn: 1,
      step: 1,
      callId: "call-1",
      name: "run_code",
      arguments: runCode,
    }),
    { ...event(5, "tool/ptc-dispatch-start", dispatch), time: 2_000 },
    { ...event(6, "tool/ptc-dispatch", { ...dispatch, isError: false, content }), time: 2_450 },
    event(
      7,
      "tool/result",
      {
        turn: 1,
        step: 1,
        message: {
          id: "result-7",
          role: "tool",
          toolCallId: "call-1",
          isError: false,
          content,
          source,
        },
      },
      true,
    ),
    event(8, "step/end", { turn: 1, step: 1 }),
    event(9, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];
  for (const entry of events) test.feed.push(entry);
  return { test, emitted: await eventsThrough(outputs, "turn.completed") };
}

/** The `[event type, Tool name]` sequence of every emitted Tool Item. */
function toolLifecycle(emitted: readonly HostEvent[]): Array<[string, string]> {
  return emitted.flatMap((entry): Array<[string, string]> => {
    const item =
      entry.type === "item.started"
        ? entry.item
        : entry.type === "item.completed"
          ? entry.snapshot.item
          : undefined;
    return item?.type === "toolExecution" ? [[entry.type, item.toolName]] : [];
  });
}

async function waitForGraceTimer(): Promise<void> {
  for (let attempt = 0; attempt < 10 && vi.getTimerCount() === 0; attempt += 1) {
    await Promise.resolve();
  }
  expect(vi.getTimerCount()).toBe(1);
}

describe("DeepSeek Harness automatic compaction", () => {
  it.each([DEEPSEEK_V4_PROFILE])(
    "projects repeated native compactions and preserves their history ($version)",
    async (profile) => {
      const test = setup(
        [],
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [],
        profile,
      );
      const outputs = lifecycleOutputs(test.session);
      beginAutonomousTurn(test);
      await eventsThrough(outputs, "turn.started");
      for (const [index, error] of [undefined, "summary failed"].entries()) {
        const seq = 4 + index * 2;
        const compactionId = `compact-${index}`;
        test.feed.push(event(seq, "compaction/start", { compactionId, turn: 1 }));
        const started = await nextEvent(outputs);
        expect(started).toMatchObject({
          type: "item.started",
          item: { type: "contextCompaction" },
        });
        test.feed.push(
          event(seq + 1, "compaction/end", { compactionId, turn: 1, ...(error ? { error } : {}) }),
        );
        expect(await nextEvent(outputs)).toMatchObject({
          type: "item.completed",
          snapshot: { outcome: { status: error ? "failed" : "succeeded" } },
        });
      }
      test.control.update(
        "contextPressure",
        { pressureTokens: 100, projectedTokens: 25, contextWindow: 200 },
        7,
      );
      expect(await nextEvent(outputs)).toMatchObject({
        type: "session.usage.changed",
        usage: { contextUsedTokens: 25, contextWindowTokens: 200 },
      });
      test.feed.push(event(8, "step/end", { turn: 1, step: 1 }));
      test.feed.push(event(9, "turn/end", { turn: 1, reason: { kind: "completed" } }));
      expect(await nextEvent(outputs)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
      const snapshot = await test.session.readSnapshot();
      expect(snapshot).toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              items: [
                { item: { type: "contextCompaction" }, outcome: { status: "succeeded" } },
                { item: { type: "contextCompaction" }, outcome: { status: "failed" } },
              ],
            },
          ],
        },
      });
      await test.session.close();
      const reopened = setup(
        [],
        [...test.feed.seen],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [],
        profile,
      );
      expect(await reopened.session.readSnapshot()).toEqual(snapshot);
      await reopened.session.close();
    },
  );

  it("waits through pre-step compaction before correlating an accepted prompt", async () => {
    vi.useFakeTimers();
    const test = setup([async () => accepted()], [], ["request-1"], 5_000, null, undefined, 10);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("pre-step"),
      input: [{ type: "text", text: "go" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "compaction/start", { compactionId: "pre-step", turn: 1 }));
    await vi.advanceTimersByTimeAsync(100);
    test.feed.push(event(2, "compaction/end", { compactionId: "pre-step", turn: 1 }));
    test.feed.push(event(3, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(4, "go", "request-1"));
    test.feed.push(requestHeader(5));
    const emitted = await eventsThrough(outputs, "item.completed");
    expect(emitted).toMatchObject([
      { type: "turn.started", turnId: "pre-step" },
      { type: "item.started", item: { type: "contextCompaction" } },
      { type: "item.completed", snapshot: { outcome: { status: "succeeded" } } },
    ]);
    test.feed.push(event(6, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.completed" });
    await test.session.close();
  });

  it("re-arms accepted-prompt correlation after compaction instead of waiting forever", async () => {
    vi.useFakeTimers();
    const test = setup([async () => accepted()], [], ["request-1"], 5_000, null, undefined, 10);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("missing-echo"),
      input: [{ type: "text", text: "go" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "compaction/start", { compactionId: "pre-step", turn: 1 }));
    await vi.advanceTimersByTimeAsync(100);
    test.feed.push(event(2, "compaction/end", { compactionId: "pre-step", turn: 1 }));
    await vi.advanceTimersByTimeAsync(20);
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.at(-1)).toMatchObject({
      type: "session.faulted",
      error: { code: "protocolError" },
    });
    await test.session.close().catch(() => undefined);
  });

  it("does not duplicate the manual command Item from its native journal events", async () => {
    const execution = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => execution.promise]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.commands.execute({ turnId: turnId("manual"), commandId: "dsh.compact" });
    await nextEvent(outputs);
    await nextEvent(outputs);
    test.feed.push(
      event(0, "compaction/start", {
        compactionId: "manual",
        turn: null,
        sourceCommandId: "command-1",
      }),
    );
    test.feed.push(
      event(1, "compaction/end", {
        compactionId: "manual",
        turn: null,
        sourceCommandId: "command-1",
      }),
    );
    execution.resolve({ ok: true, value: { commandId: "command-1", result: { kind: "success" } } });
    expect(await eventsThrough(outputs, "turn.completed")).toMatchObject([
      { type: "item.completed", snapshot: { item: { type: "contextCompaction" } } },
      { type: "turn.completed" },
    ]);
    await test.session.close();
  });

  it("updates occupancy for pruning without fabricating a summary compaction", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await eventsThrough(outputs, "turn.started");
    test.feed.push(
      event(4, "compaction/prune", {
        shadowedRange: { start: 2, end: 2 },
        shadowedSeqs: [2],
        shadowedTokenCount: 10,
      }),
    );
    test.control.update("contextPressure", { projectedTokens: 0, contextWindow: 200 }, 4);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.usage.changed",
      usage: { contextUsedTokens: 0 },
    });
    test.feed.push(event(5, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(6, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.completed" });
    await test.session.close();
  });

  it("continues the reply after a native summary replacement without exposing the checkpoint as user input", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await eventsThrough(outputs, "turn.started");
    test.feed.push(event(4, "compaction/start", { compactionId: "summary", turn: 1 }));
    test.feed.push(
      event(5, "compaction/summary", {
        compactionId: "summary",
        summary: [{ type: "text", text: "checkpoint" }],
        shadowedRange: { start: 2, end: 2 },
        shadowedSeqs: [2],
        toolResultLimits: { thresholdChars: 2048, headChars: 1536, tailChars: 448 },
        shadowedTokenCount: 20,
        provider: "deepseek",
        model: "deepseek-v4",
      }),
    );
    test.feed.push({
      ...sourcedUserMessage(6, "checkpoint", {
        kind: "compact-checkpoint",
        compactionId: "summary",
      }),
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [4, 5, 2],
    });
    test.feed.push(event(7, "compaction/end", { compactionId: "summary", turn: 1 }));
    test.feed.push(finalAssistantMessage(8, 1, "continued", ""));
    test.feed.push(event(9, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(10, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted[0]).toMatchObject({ type: "item.started", item: { type: "contextCompaction" } });
    expect(emitted[1]).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "contextCompaction" }, outcome: { status: "succeeded" } },
    });
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({ type: "agentMessage", text: "continued" }),
        }),
      }),
    );
    expect(await test.session.readSnapshot()).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            input: [],
            items: [
              { item: { type: "contextCompaction" } },
              { item: { type: "agentMessage", text: "continued" } },
            ],
          },
        ],
      },
    });
    await test.session.close();
  });

  it("resumes an in-flight compaction from its durable opening without duplicating it", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      sourcedUserMessage(2, "continue", { kind: "goal", goalId: "goal-1", revision: 1, round: 1 }),
      requestHeader(3),
      event(4, "compaction/start", { compactionId: "resumed", turn: 1 }),
    ];
    const test = setup([], history);
    const outputs = lifecycleOutputs(test.session);
    const opening = await eventsThrough(outputs, "item.started");
    expect(opening.at(-1)).toMatchObject({
      type: "item.started",
      item: { type: "contextCompaction" },
    });
    test.feed.push(event(5, "compaction/end", { compactionId: "resumed", turn: 1 }));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "succeeded" } },
    });
    test.feed.push(event(6, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.completed" });
    await test.session.close();
  });

  it("settles an unfinished compaction when its Turn is cancelled", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await eventsThrough(outputs, "turn.started");
    test.feed.push(event(4, "compaction/start", { compactionId: "cancelled", turn: 1 }));
    await nextEvent(outputs);
    await test.session.close();
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "contextCompaction" }, outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
  });
});

describe("DeepSeek Harness Modern Session", () => {
  it.each(["live", "resume"])(
    "publishes the native %s title without the provisional prompt",
    async (mode) => {
      const titles = [
        event(0, "session/title", {
          title: "# Files mentioned",
          messageSeqs: [0],
          source: { kind: "fallback" },
        }),
        event(1, "session/title", {
          title: " Spring   flowers ",
          messageSeqs: [0],
          source: { kind: "provider", provider: "first-prompt-llm" },
        }),
      ];
      const { session, feed } = setup([], mode === "resume" ? titles : []);
      if (mode === "live") for (const entry of titles) feed.push(entry);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await session.close();
      const published = [];
      for await (const output of session.outputs) {
        if (output.kind === "event" && output.event.type === "session.title.changed")
          published.push(output.event.title);
      }
      expect(published).toEqual(["Spring flowers"]);
    },
  );

  it.each(["status", "providerRetryAfterMs", "traceId"])(
    "does not reconnect when a finish chunk contains an invalid %s",
    async (field) => {
      const follow = new EventFeed();
      follow.push({
        type: "snapshot",
        header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false },
        cursor: -1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: -1, values: {} },
        assistantStream: { revision: 0 },
      } as never);
      const remote = new FakeRemote([], [follow]);
      const journal = await openModernJournal(
        remote,
        { sessionId: SESSION_ID },
        { profile: DEEPSEEK_V4_PROFILE },
      );
      const session = new ModernHarnessSession({
        remote,
        journal,
        control: new FakeControl(),
        eventGateway: new ModernEventGateway(remote),
        modelCatalog: MODEL_CATALOG,
        permissionModes: null,
        sessionId: SESSION_ID,
      });
      const outputs = lifecycleOutputs(session);
      try {
        follow.push({
          type: "assistant-stream",
          frame: {
            type: "start",
            attemptId: "a",
            revision: 1,
            startedAfterSeq: -1,
            turn: 1,
            step: 1,
          },
        });
        follow.push({
          type: "assistant-stream",
          frame: {
            type: "chunk",
            attemptId: "a",
            revision: 2,
            index: 0,
            time: 1,
            chunk: {
              type: "finish",
              reason: {
                kind: "error",
                failure: { message: "fixture", code: "fixture", [field]: 1.5 },
              },
            },
          },
        });
        const emitted = await eventsThrough(outputs, "session.faulted");
        expect(emitted.at(-1)).toMatchObject({
          type: "session.faulted",
          error: { code: "protocolError", retryable: false },
        });
        expect(remote.streamCalls).toBe(1);
      } finally {
        await session.close();
      }
    },
  );

  it("does not revisit the excluded durable prefix when an attempt starts at the tail", async () => {
    const history = [
      event(0, "agent-preset/selected", { agentPreset: "standard" }),
      event(1, "turn/start", { turn: 1 }),
      event(2, "step/start", { turn: 1, step: 1 }),
      userMessage(3, "continue"),
    ];
    const test = setup(
      [],
      history,
      ["cursor-test"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    await eventsThrough(outputs, "turn.started");
    const readPrefix = vi.fn();
    for (const entry of history) {
      const seq = entry.seq;
      Object.defineProperty(entry, "seq", {
        configurable: true,
        get: () => {
          readPrefix();
          return seq;
        },
      });
    }
    try {
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "start",
          attemptId: "tail",
          revision: 1,
          startedAfterSeq: 3,
          turn: 1,
          step: 1,
        },
      });
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "chunk",
          attemptId: "tail",
          revision: 2,
          index: 0,
          time: 1,
          chunk: { type: "text-delta", index: 0, text: "live" },
        },
      });
      expect((await eventsThrough(outputs, "item.updated")).at(-1)).toMatchObject({
        update: { type: "text.append", text: "live" },
      });
      expect(readPrefix).not.toHaveBeenCalled();
    } finally {
      await test.session.close();
    }
  });

  it("retains live history at the exact byte bound and faults without replacement past it", async () => {
    const first = event(0, "agent-preset/selected", { agentPreset: "standard" });
    const second = event(1, "model/selection", {
      provider: "deepseek",
      model: "deepseek-v4",
      reasoningEffort: "high",
    });
    const test = setup([], [], undefined, 5_000, null, eventBytes(first));
    const outputs = lifecycleOutputs(test.session);
    test.feed.push(first);
    await Promise.resolve();
    expect(test.remote.streamCalls).toBe(0);
    test.feed.push(second);
    await expect(outputs.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "session.faulted", error: { code: "protocolError" } },
      },
    });
    expect(test.remote.streamCalls).toBe(0);
    await test.session.close();
  });

  it("rejects unsafe prompt correlation grace bounds", () => {
    expect(() => setup([], [], [], 0)).toThrow(/promptCorrelationGraceMs/u);
    expect(() => setup([], [], [], 2_147_483_648)).toThrow(/promptCorrelationGraceMs/u);
  });

  it("rejects unsafe accepted correlation timeout bounds", () => {
    expect(() => setup([], [], [], 5_000, null, undefined, 0)).toThrow(
      /acceptedCorrelationTimeoutMs/u,
    );
    expect(() => setup([], [], [], 5_000, null, undefined, 2_147_483_648)).toThrow(
      /acceptedCorrelationTimeoutMs/u,
    );
  });

  it.each([
    [new ModernJournalError("unavailable", "follow unavailable"), "unavailable", true],
    [
      new ModernJournalError("authenticationRequired", "follow authentication failed"),
      "authenticationRequired",
      false,
    ],
    [new ModernJournalError("processExited", "managed child exited"), "processExited", true],
    [new ModernJournalError("protocolError", "malformed follow"), "protocolError", false],
    [new ModernRemoteConnectionError("unavailable", "direct carrier failure"), "unavailable", true],
  ] as const)("preserves spontaneous journal fault %s as %s", async (failure, code, retryable) => {
    async function* failedLive(): AsyncGenerator<ModernJournalEvent> {
      throw failure;
    }
    const remote = new FakeRemote([]);
    const journal: ModernJournal = {
      header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false },
      cursor: -1,
      projections: { asOfSeq: -1, values: {} },
      events: [],
      live: failedLive(),
      close: () => Promise.resolve(),
    };
    const session = new ModernHarnessSession({
      remote,
      journal,
      control: new FakeControl(),
      eventGateway: new ModernEventGateway(remote),
      modelCatalog: MODEL_CATALOG,
      permissionModes: null,
      sessionId: SESSION_ID,
    });
    const outputs = lifecycleOutputs(session);

    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.faulted",
      error: { code, retryable },
    });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
    await session.close();
  });

  it("uses exact prompt wire, preserves text parts, and projects text/reasoning/Tool/Diff/Usage", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("host-turn-1");
    const result = await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ],
    });
    expect(result).toEqual({ ok: true, value: { turnId: id } });
    expect(test.remote.calls[0]).toMatchObject({
      endpoint: "session/prompt",
      args: {
        request: {
          requestId: "request-1",
          sessionId: SESSION_ID,
          mode: "queue",
          content: [
            { type: "text", text: "first" },
            { type: "text", text: "second" },
          ],
        },
      },
    });

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "firstsecond", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });

    const stream = new LiveAttempts(test.feed);
    stream.start("attempt-1", 2);
    stream.chunk({ type: "reasoning-delta", index: 0, text: "think" });
    stream.chunk({ type: "text-delta", index: 1, text: "done" });
    stream.chunk({ type: "usage", usage: { inputTokens: 2, outputTokens: 1 } });
    test.feed.push(assistantMessage(3, "done", "think"));
    stream.commit(3);
    test.feed.push(
      event(4, "tool/call", {
        turn: 1,
        step: 1,
        callId: "call-1",
        name: "write",
        arguments: "{}",
      }),
    );
    test.feed.push(toolResult(5));
    test.feed.push(event(6, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted.some((item) => item.type === "turn.autonomous.started")).toBe(false);
    expect(emitted.filter((item) => item.type === "session.usage.changed")).toHaveLength(1);
    expect(
      emitted
        .filter((item) => item.type === "item.completed")
        .map((item) => (item.type === "item.completed" ? item.snapshot.item.type : "")),
    ).toEqual(["reasoning", "agentMessage", "toolExecution", "fileChange"]);
    expect(emitted.at(-1)).toMatchObject({
      type: "turn.completed",
      turnId: id,
      nativeTurnRef: { nativeTurnKey: "turn:1" },
      outcome: { status: "succeeded", checkpoint: { checkpointId: "v4-turn-end:7" } },
    });

    const snapshot = await test.session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: { turns: [{ input: [{ text: "firstsecond" }], items: expect.any(Array) }] },
    });
    await test.session.close();
  });

  it("keeps a live Turn healthy through DSH 0.2.1 job, working-directory, and title records", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("host-turn-1");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "run it" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "run it", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
    test.feed.push(assistantMessage(3, "done", "think"));
    test.feed.push(
      event(4, "tool/call", { turn: 1, step: 1, callId: "call-1", name: "write", arguments: "{}" }),
    );
    const job = {
      jobId: "bash-1",
      owner: SESSION_ID,
      kind: "bash",
      label: "write a.txt",
      startedAt: 1,
      toolCall: { callId: "call-1", rootCallId: "call-1" },
    };
    test.feed.push(event(5, "job/registered", job));
    test.feed.push(
      event(6, "job/settled", {
        ...job,
        finishedAt: 2,
        status: "completed",
        cause: "producer",
        producerReported: true,
        detail: "exit code: 0",
      }),
    );
    test.feed.push(event(7, "working-directory/change", { cwd: "/tmp/next" }));
    test.feed.push(toolResult(8));
    test.feed.push(
      event(9, "session/title-llm-request", {
        titleProvider: "first-prompt-llm",
        messageSeqs: [2],
        route: { provider: "deepseek", model: "deepseek-v4" },
        system: "Create a concise title.",
        messages: [{ role: "user", content: [{ type: "text", text: '["run it"]' }] }],
        maxTokens: 64,
        reasoningEffort: "off",
      }),
    );
    test.feed.push(event(10, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(11, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted.some((item) => item.type === "session.faulted")).toBe(false);
    expect(
      emitted
        .filter((item) => item.type === "item.completed")
        .map((item) => (item.type === "item.completed" ? item.snapshot.item.type : "")),
    ).toEqual(["reasoning", "agentMessage", "toolExecution", "fileChange"]);
    expect(emitted.at(-1)).toMatchObject({
      type: "turn.completed",
      turnId: id,
      outcome: { status: "succeeded", checkpoint: { checkpointId: "v4-turn-end:11" } },
    });
    await test.session.close();
  });

  it("keeps a live Turn healthy through DSH 0.2.2-rc.2 named children and Team records", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("host-turn-1");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "delegate" }],
    });
    test.feed.push(event(0, "team/mode", { enabled: true }));
    test.feed.push(event(1, "turn/start", { turn: 1 }));
    test.feed.push(event(2, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(3, "delegate", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
    test.feed.push(
      event(4, "subagent/catalog", {
        version: 3,
        childId: "child",
        childCreatedAt: 1,
        mode: "continuable",
        label: "review",
        name: "reviewer",
      }),
    );
    test.feed.push(
      event(5, "team/task", {
        version: 2,
        teamId: SESSION_ID,
        task: {
          id: "task-1",
          revision: 2,
          subject: "review",
          description: "review the change",
          status: "in_progress",
          ownerId: "child",
          ownerName: "reviewer",
          blockedBy: [],
          writeScopes: [],
        },
      }),
    );
    test.feed.push(finalAssistantMessage(6, 1, "delegated", "think"));
    test.feed.push(event(7, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(8, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted.some((item) => item.type === "session.faulted")).toBe(false);
    expect(emitted.at(-1)).toMatchObject({
      type: "turn.completed",
      turnId: id,
      outcome: { status: "succeeded", checkpoint: { checkpointId: "v4-turn-end:8" } },
    });
    await test.session.close();
  });

  it("streams relative local media as absolute paths, live and in history", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "codexhost-dsh-media-"));
    const shots = path.join(workspace, "shots");
    try {
      await mkdir(shots);
      await writeFile(path.join(shots, "a.png"), "png");
      await writeFile(path.join(shots, "b.png"), "png");
      const feed = new EventFeed();
      const remote = new FakeRemote([() => accepted()]);
      const session = new ModernHarnessSession({
        remote,
        journal: {
          header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false, cwd: workspace },
          cursor: -1,
          projections: { asOfSeq: -1, values: {} },
          events: [],
          live: feed,
          close: () => {
            feed.finish();
            return Promise.resolve();
          },
        },
        control: new FakeControl(),
        eventGateway: new ModernEventGateway(remote),
        modelCatalog: MODEL_CATALOG,
        permissionModes: null,
        sessionId: SESSION_ID,
        randomUUID: () => "request-1",
        now: () => 10,
      });
      const outputs = lifecycleOutputs(session);
      const id = turnId("host-turn-1");
      await session.execute({
        type: "turn.start",
        turnId: id,
        input: [{ type: "text", text: "show" }],
      });
      feed.push(event(0, "turn/start", { turn: 1 }));
      feed.push(event(1, "step/start", { turn: 1, step: 1 }));
      feed.push(userMessage(2, "show", "request-1"));
      expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
      // Relative paths resolve against the agent's current directory, then the Session's.
      feed.push(event(3, "working-directory/change", { cwd: shots }));
      const stream = new LiveAttempts(feed);
      stream.start("attempt-1", 3);
      stream.chunk({ type: "text-delta", index: 0, text: "![a](shots/" });
      stream.chunk({ type: "text-delta", index: 0, text: "a.png) and ![b](b.p" });
      stream.chunk({ type: "text-delta", index: 0, text: "ng)" });
      feed.push(finalAssistantMessage(4, 1, "![a](shots/a.png) and ![b](b.png)", "think"));
      stream.commit(4);
      feed.push(event(5, "step/end", { turn: 1, step: 1 }));
      feed.push(event(6, "turn/end", { turn: 1, reason: { kind: "completed" } }));
      const emitted = await eventsThrough(outputs, "turn.completed");

      const a = path.join(shots, "a.png").replaceAll("\\", "/");
      const b = path.join(shots, "b.png").replaceAll("\\", "/");
      const agent = emitted.find(
        (entry) => entry.type === "item.started" && entry.item.type === "agentMessage",
      );
      const agentId = agent?.type === "item.started" ? agent.item.itemId : undefined;
      expect(
        emitted.flatMap((entry) =>
          entry.type === "item.updated" &&
          entry.itemId === agentId &&
          entry.update.type === "text.append"
            ? [entry.update.text]
            : [],
        ),
      ).toEqual(["![a](", `${a}) and ![b](`, `${b})`]);
      const text = `![a](${a}) and ![b](${b})`;
      expect(emitted).toContainEqual(
        expect.objectContaining({
          type: "item.completed",
          snapshot: {
            item: expect.objectContaining({ itemId: agentId, text }),
            outcome: { status: "succeeded" },
          },
        }),
      );
      // The Host accepts a completion only when it matches the appended text.
      const ui = new CodexTurnProjector({
        threadId: "dsh-media",
        turnId: id,
        cwd: workspace,
        startedAtMs: 1_000,
      });
      ui.project({ type: "turn.started", turnId: id });
      for (const entry of emitted) {
        if (
          entry.type === "item.started" ||
          entry.type === "item.updated" ||
          entry.type === "item.completed"
        ) {
          ui.project(entry);
        }
      }

      const snapshot = await session.readSnapshot();
      expect(snapshot.ok && snapshot.value.turns[0]?.items.map(({ item }) => item)).toContainEqual(
        expect.objectContaining({ type: "agentMessage", text }),
      );
      await session.close();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("resolves resumed media against the directory of its message, not a later one", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "codexhost-dsh-media-"));
    const shots = path.join(workspace, "shots");
    const later = path.join(workspace, "later");
    try {
      await mkdir(shots);
      await mkdir(later);
      await writeFile(path.join(shots, "a.png"), "png");
      const feed = new EventFeed();
      const session = new ModernHarnessSession({
        remote: new FakeRemote([]),
        journal: {
          header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false, cwd: workspace },
          cursor: 6,
          projections: { asOfSeq: -1, values: {} },
          // The incomplete Turn changes directory after the message naming the media.
          events: [
            event(0, "turn/start", { turn: 1 }),
            event(1, "step/start", { turn: 1, step: 1 }),
            userMessage(2, "show", "old-request"),
            event(3, "working-directory/change", { cwd: shots }),
            finalAssistantMessage(4, 1, "![a](a.png)", "think"),
            event(5, "step/end", { turn: 1, step: 1 }),
            event(6, "working-directory/change", { cwd: later }),
          ],
          live: feed,
          close: () => {
            feed.finish();
            return Promise.resolve();
          },
        },
        control: new FakeControl(),
        eventGateway: new ModernEventGateway(new FakeRemote([])),
        modelCatalog: MODEL_CATALOG,
        permissionModes: null,
        sessionId: SESSION_ID,
        randomUUID: () => "autonomous-resume",
        now: () => 10,
      });
      const outputs = lifecycleOutputs(session);
      const a = path.join(shots, "a.png").replaceAll("\\", "/");
      let agentText: string | undefined;
      while (agentText === undefined) {
        const entry = await nextEvent(outputs);
        if (entry.type === "item.completed" && entry.snapshot.item.type === "agentMessage") {
          agentText = entry.snapshot.item.text;
        }
      }
      expect(agentText).toBe(`![a](${a})`);
      feed.push(event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }));
      await eventsThrough(outputs, "turn.completed");
      await session.close();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("keeps a live Turn healthy through the DSH 0.2.1-rc.2 search request with disabled thinking", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("host-turn-1");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "search it" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "search it", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
    test.feed.push(assistantMessage(3, "done", "think"));
    test.feed.push(
      event(4, "tool/call", { turn: 1, step: 1, callId: "call-1", name: "write", arguments: "{}" }),
    );
    test.feed.push(
      event(5, "web/deepseek-search-llm-request", {
        endpoint: "https://api.deepseek.com/anthropic/v1/messages",
        apiVersion: "2023-06-01",
        body: {
          model: "deepseek-v4-flash",
          max_tokens: 4096,
          messages: [{ role: "user", content: [{ type: "text", text: "search" }] }],
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
          thinking: { type: "disabled" },
        },
      }),
    );
    test.feed.push(toolResult(6));
    test.feed.push(event(7, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(8, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted.some((item) => item.type === "session.faulted")).toBe(false);
    expect(
      emitted
        .filter((item) => item.type === "item.completed")
        .map((item) => (item.type === "item.completed" ? item.snapshot.item.type : "")),
    ).toEqual(["reasoning", "agentMessage", "toolExecution", "fileChange"]);
    expect(emitted.at(-1)).toMatchObject({
      type: "turn.completed",
      turnId: id,
      outcome: { status: "succeeded", checkpoint: { checkpointId: "v4-turn-end:8" } },
    });
    await test.session.close();
  });

  it("streams V4 PTC sub-calls in place of run_code with native durations", async () => {
    const { test, emitted } = await streamPtcTurn();
    const itemId = `dsh-modern:${SESSION_ID}:event:5:tool`;
    expect(toolLifecycle(emitted)).toEqual([
      ["item.started", "pwsh"],
      ["item.completed", "pwsh"],
    ]);
    expect(emitted.find(({ type }) => type === "item.completed")).toMatchObject({
      snapshot: {
        item: {
          itemId,
          arguments: { command: "Get-Date" },
          output: { content: [{ type: "text", text: "2026-09-27" }] },
          durationMs: 450,
        },
        outcome: { status: "succeeded" },
      },
    });

    // Desktop shows the sub-call as the same command card as a direct pwsh call.
    const ui = new CodexTurnProjector({
      threadId: "dsh-ptc",
      turnId: turnId("ptc-turn"),
      cwd: "/fixture",
      startedAtMs: 1_000,
    });
    const wire = emitted.flatMap((entry) =>
      entry.type === "turn.started" ||
      entry.type === "item.started" ||
      entry.type === "item.completed"
        ? ui.project(entry).messages
        : [],
    );
    expect(wire).toContainEqual(
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            type: "commandExecution",
            command: "Get-Date",
            aggregatedOutput: "2026-09-27",
          }),
        }),
      }),
    );

    // Live and cold history agree on the sub-call's identity.
    const snapshot = await test.session.readSnapshot();
    expect(snapshot.ok && snapshot.value.turns[0]?.items.map(({ item }) => item.itemId)).toEqual([
      itemId,
    ]);
    await test.session.close();
  });

  it("streams reasoning and reconciles trailing line breaks, revisions, and repeated Turns", async () => {
    const test = setup(
      [() => accepted(), () => accepted(), () => accepted(), () => accepted()],
      [],
      ["request-1", "request-2", "request-3", "request-4"],
    );
    const outputs = lifecycleOutputs(test.session);
    const stream = new LiveAttempts(test.feed);
    const cases = [
      {
        chunks: [{ type: "reasoning-delta", index: 0, text: "first thought\n\n" }],
        final: "first thought",
        text: "answer one",
      },
      {
        chunks: [{ type: "reasoning-delta", index: 0, text: "use path A" }],
        final: "used path B",
        text: "answer two",
      },
      {
        chunks: [
          { type: "block-start", index: 0, blockType: "reasoning" },
          { type: "block-end", index: 0, block: { type: "reasoning", text: "final block" } },
        ],
        final: "final block",
        text: "answer three",
      },
      {
        chunks: [{ type: "block-end", index: 0, block: { type: "reasoning", text: "end only" } }],
        final: "end only",
        text: "answer four",
      },
    ];
    let seq = 0;

    for (const [index, value] of cases.entries()) {
      const nativeTurn = index + 1;
      const id = turnId(`host-turn-${nativeTurn}`);
      await expect(
        test.session.execute({
          type: "turn.start",
          turnId: id,
          input: [{ type: "text", text: `prompt ${nativeTurn}` }],
        }),
      ).resolves.toEqual({ ok: true, value: { turnId: id } });
      test.feed.push(event(seq++, "turn/start", { turn: nativeTurn }));
      test.feed.push(event(seq++, "step/start", { turn: nativeTurn, step: 1 }));
      test.feed.push(userMessage(seq++, `prompt ${nativeTurn}`, `request-${nativeTurn}`));
      expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
      const streamed: HostEvent[] = [];
      stream.start(`attempt-${nativeTurn}`, seq - 1, nativeTurn);
      for (const chunk of value.chunks) stream.chunk(chunk);
      if (index < 2) {
        streamed.push(...(await eventsThrough(outputs, "item.updated")));
        expect(streamed.at(-1)).toMatchObject({
          type: "item.updated",
          update: { type: "text.append", text: ["first thought", "use path A"][index] },
        });
      }
      stream.chunk({ type: "text-delta", index: 1, text: value.text });
      const settlementSeq = seq++;
      test.feed.push(finalAssistantMessage(settlementSeq, nativeTurn, value.text, value.final));
      stream.commit(settlementSeq);
      test.feed.push(event(seq++, "step/end", { turn: nativeTurn, step: 1 }));
      test.feed.push(event(seq++, "turn/end", { turn: nativeTurn, reason: { kind: "completed" } }));

      const emitted = [...streamed, ...(await eventsThrough(outputs, "turn.completed"))];
      expect(
        emitted.flatMap((item) => (item.type === "item.started" ? [item.item.type] : [])),
      ).toEqual(
        index === 1
          ? ["reasoning", "agentMessage", "reasoning"]
          : index === 0
            ? ["reasoning", "agentMessage"]
            : ["agentMessage", "reasoning"],
      );
      expect(
        emitted.flatMap((item) =>
          item.type === "item.completed" ? [item.snapshot.item.type] : [],
        ),
      ).toEqual(
        index === 1 ? ["reasoning", "reasoning", "agentMessage"] : ["reasoning", "agentMessage"],
      );
      expect(
        emitted.find(
          (item) =>
            item.type === "item.completed" &&
            item.snapshot.item.type === "reasoning" &&
            item.snapshot.outcome.status === "succeeded",
        ),
      ).toMatchObject({ snapshot: { item: { text: value.final } } });
      if (index === 1) {
        expect(
          emitted.find(
            (item) =>
              item.type === "item.completed" &&
              item.snapshot.item.type === "reasoning" &&
              item.snapshot.outcome.status === "cancelled",
          ),
        ).toBeDefined();
      }
      expect(emitted.at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
    }

    const snapshot = await test.session.readSnapshot();
    expect(snapshot).toMatchObject({ ok: true });
    if (!snapshot.ok) throw new Error("expected Modern history Snapshot");
    expect(snapshot.value.turns.map((turn) => turn.items.map(({ item }) => item.type))).toEqual(
      cases.map(() => ["reasoning", "agentMessage"]),
    );
    await test.session.close();
  });

  it("omits empty final reasoning and does not carry it into later steps", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const stream = new LiveAttempts(test.feed);
    const id = turnId("host-turn-empty-reasoning");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "prompt" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "prompt", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
    stream.start("step-1", 2, 1, 1);
    stream.chunk({ type: "block-start", index: 0, blockType: "reasoning" });
    stream.chunk({ type: "block-end", index: 0, block: { type: "reasoning", text: "" } });
    test.feed.push(finalAssistantMessage(3, 1, "first answer", "", 1));
    stream.commit(3);
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "step/start", { turn: 1, step: 2 }));
    stream.start("step-2", 5, 1, 2);
    stream.chunk({ type: "reasoning-delta", index: 0, text: "draft" });
    stream.chunk({ type: "text-delta", index: 1, text: "second answer" });
    test.feed.push(finalAssistantMessage(6, 1, "second answer", "final thought", 2));
    stream.commit(6);
    test.feed.push(event(7, "step/end", { turn: 1, step: 2 }));
    test.feed.push(event(8, "step/start", { turn: 1, step: 3 }));
    stream.start("step-3", 8, 1, 3);
    stream.chunk({ type: "reasoning-delta", index: 0, text: "removed provisional thought" });
    stream.chunk({ type: "text-delta", index: 1, text: "third answer" });
    test.feed.push(finalAssistantMessage(9, 1, "third answer", "", 3));
    stream.commit(9);
    test.feed.push(event(10, "step/end", { turn: 1, step: 3 }));
    test.feed.push(event(11, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    const reasoningItems = emitted.flatMap((item) =>
      item.type === "item.completed" && item.snapshot.item.type === "reasoning"
        ? [item.snapshot.item]
        : [],
    );
    expect(reasoningItems).toHaveLength(3);
    expect(reasoningItems[1]).toMatchObject({
      text: "final thought",
      itemId: expect.stringContaining("step:2"),
    });
    expect(reasoningItems[0]?.text).toBe("draft");
    expect(reasoningItems[2]?.text).toBe("removed provisional thought");
    const snapshot = await test.session.readSnapshot();
    expect(snapshot).toMatchObject({ ok: true });
    if (!snapshot.ok) throw new Error("expected multi-step Modern history Snapshot");
    expect(snapshot.value.turns[0]?.items.map(({ item }) => item.type)).toEqual([
      "agentMessage",
      "reasoning",
      "agentMessage",
      "agentMessage",
    ]);
    await test.session.close();
  });

  it("streams native reasoning before the durable Assistant message", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("reasoning-stream-turn");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "think" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "think", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "reasoning-attempt",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "reasoning-attempt",
        revision: 2,
        index: 0,
        time: 1_003,
        chunk: { type: "reasoning-delta", index: 0, text: "Think" },
      },
    });
    const live = await eventsThrough(outputs, "item.updated");
    expect(live).toMatchObject([
      { type: "item.started", item: { type: "reasoning", text: "" } },
      { type: "item.updated", update: { type: "text.append", text: "Think" } },
    ]);
    const ui = new CodexTurnProjector({
      threadId: "dsh-reasoning-stream",
      turnId: id,
      cwd: "/fixture",
      startedAtMs: 1_000,
    });
    ui.project({ type: "turn.started", turnId: id });
    const wire = live.flatMap((entry) =>
      entry.type === "item.started" || entry.type === "item.updated"
        ? ui.project(entry).messages
        : [],
    );
    // The summary preview holds "Think" until its title is decided; the transcript twin streams it.
    expect(wire).not.toContainEqual(
      expect.objectContaining({ method: "item/reasoning/summaryTextDelta" }),
    );
    expect(wire).toContainEqual(
      expect.objectContaining({
        method: "item/commandExecution/outputDelta",
        params: expect.objectContaining({ delta: "Think" }),
      }),
    );
    expect(test.feed.seen.some((entry) => entry.type === "assistant/message")).toBe(false);
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "reasoning-attempt",
        revision: 3,
        index: 1,
        time: 1_004,
        chunk: { type: "reasoning-delta", index: 0, text: "\n\n" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "reasoning-attempt",
        revision: 4,
        index: 2,
        time: 1_005,
        chunk: { type: "reasoning-delta", index: 0, text: "again" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "reasoning-attempt",
        revision: 5,
        index: 3,
        time: 1_006,
        chunk: { type: "reasoning-delta", index: 0, text: "\n\n\n" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "reasoning-attempt",
        revision: 6,
        index: 4,
        time: 1_007,
        chunk: { type: "reasoning-delta", index: 0, text: "\n\n" },
      },
    });
    test.feed.push(
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "reasoning-final",
            role: "assistant",
            content: [{ type: "reasoning", text: "Think\n\nagain later\n\n\n" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [
            {
              type: "reasoning-chunks",
              time0: 1_003,
              index: 0,
              dt: [1, 1, 1, 1],
              texts: ["Think", "\n\n", "again", "\n\n\n", "\n\n"],
            },
          ],
        },
        true,
      ),
    );
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "reasoning-attempt",
        revision: 7,
        index: 5,
        outcome: { kind: "committed", eventType: "assistant/message", seq: 3 },
      },
    });
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    const completed = await eventsThrough(outputs, "turn.completed");
    expect(completed.filter(({ type }) => type === "item.updated")).toMatchObject([
      { update: { type: "text.append", text: "\n\nagain" } },
      { update: { type: "text.append", text: " later\n\n\n" } },
    ]);
    expect(completed.filter(({ type }) => type === "item.completed")).toMatchObject([
      {
        snapshot: {
          item: { type: "reasoning", text: "Think\n\nagain later\n\n\n" },
          outcome: { status: "succeeded" },
        },
      },
    ]);
    const finalWire = completed.flatMap((entry) =>
      entry.type === "item.updated" || entry.type === "item.completed"
        ? ui.project(entry).messages
        : [],
    );
    expect(
      finalWire.filter(({ method }) => method === "item/commandExecution/outputDelta"),
    ).toMatchObject([{ params: { delta: "\n\nagain" } }, { params: { delta: " later" } }]);
    expect(finalWire).toContainEqual(
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            command: "thinking",
            aggregatedOutput: "Think\n\nagain later",
          }),
        }),
      }),
    );
    const snapshot = await test.session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [{ items: [{ item: { type: "reasoning", text: "Think\n\nagain later\n\n\n" } }] }],
      },
    });
    await test.session.close();
  });

  it("cancels abandoned and revised V4 reasoning without changing durable history", async () => {
    const test = setup(
      [() => accepted()],
      [],
      ["request-1"],
      5_000,
      null,
      undefined,
      undefined,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("reasoning-retry-turn"),
      input: [{ type: "text", text: "retry" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "retry", "request-1"));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });
    let revision = 0;
    const pushAttempt = (attemptId: string, text: string): void => {
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "start",
          attemptId,
          revision: ++revision,
          startedAfterSeq: 2,
          turn: 1,
          step: 1,
        },
      });
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "chunk",
          attemptId,
          revision: ++revision,
          index: 0,
          time: 1_000 + revision,
          chunk: { type: "reasoning-delta", index: 0, text },
        },
      });
    };
    pushAttempt("abandoned", "discarded");
    const emitted = await eventsThrough(outputs, "item.updated");
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "abandoned",
        revision: ++revision,
        index: 1,
        outcome: { kind: "abandoned" },
      },
    });
    pushAttempt("revised", "draft");
    emitted.push(...(await eventsThrough(outputs, "item.updated")));
    test.feed.push(
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "reasoning-revised-final",
            role: "assistant",
            content: [{ type: "reasoning", text: "final" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [{ type: "reasoning-chunks", time0: 1_005, index: 0, dt: [], texts: ["draft"] }],
        },
        true,
      ),
    );
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "revised",
        revision: ++revision,
        index: 1,
        outcome: { kind: "committed", eventType: "assistant/message", seq: 3 },
      },
    });
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    emitted.push(...(await eventsThrough(outputs, "turn.completed")));
    const reasoning = emitted.flatMap((entry) =>
      entry.type === "item.completed" && entry.snapshot.item.type === "reasoning"
        ? [entry.snapshot]
        : [],
    );
    expect(reasoning.map(({ outcome }) => outcome.status)).toEqual([
      "cancelled",
      "cancelled",
      "succeeded",
    ]);
    expect(new Set(reasoning.map(({ item }) => item.itemId)).size).toBe(3);
    expect(reasoning[2]).toMatchObject({ item: { type: "reasoning", text: "final" } });
    expect(await test.session.readSnapshot()).toMatchObject({
      ok: true,
      value: { turns: [{ items: [{ item: { type: "reasoning", text: "final" } }] }] },
    });
    await test.session.close();
  });

  it("does not replay V4 reasoning after reconnecting the same Assistant attempt", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "reconnect"),
    ];
    const replacement = new EventFeed();
    replacement.push({
      type: "snapshot",
      header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false, delegationDepth: 0 },
      cursor: 2,
      records: history.map((entry) => ({ type: "event", event: entry })),
      hasMore: false,
      projections: { asOfSeq: 2, values: {} },
      assistantStream: {
        revision: 2,
        activeAttempt: {
          attemptId: "same-attempt",
          startedAfterSeq: 2,
          turn: 1,
          step: 1,
          nextIndex: 1,
          stream: [{ type: "reasoning-chunks", time0: 1_003, index: 0, dt: [], texts: ["Think"] }],
        },
      },
    } as never);
    const test = setup(
      [],
      history,
      ["autonomous-reasoning"],
      5_000,
      null,
      undefined,
      undefined,
      [replacement],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.autonomous.started" });
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "same-attempt",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "same-attempt",
        revision: 2,
        index: 0,
        time: 1_003,
        chunk: { type: "reasoning-delta", index: 0, text: "Think" },
      },
    });
    const emitted = await eventsThrough(outputs, "item.updated");
    expect(emitted.at(-1)).toMatchObject({ update: { type: "text.append", text: "Think" } });
    test.feed.finish();
    await vi.waitFor(() => expect(test.remote.streamCalls).toBe(1));
    replacement.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "same-attempt",
        revision: 3,
        index: 1,
        time: 1_004,
        chunk: { type: "reasoning-delta", index: 0, text: " more" },
      },
    });
    emitted.push(...(await eventsThrough(outputs, "item.updated")));
    expect(emitted.at(-1)).toMatchObject({ update: { type: "text.append", text: " more" } });
    replacement.push({
      type: "event",
      event: event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "reconnected-reasoning",
            role: "assistant",
            content: [{ type: "reasoning", text: "Think more" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [
            {
              type: "reasoning-chunks",
              time0: 1_003,
              index: 0,
              dt: [1],
              texts: ["Think", " more"],
            },
          ],
        },
        true,
      ),
    } as never);
    replacement.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "same-attempt",
        revision: 4,
        index: 2,
        outcome: { kind: "committed", eventType: "assistant/message", seq: 3 },
      },
    });
    replacement.push({ type: "event", event: event(4, "step/end", { turn: 1, step: 1 }) } as never);
    replacement.push({
      type: "event",
      event: event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    } as never);
    emitted.push(...(await eventsThrough(outputs, "turn.completed")));
    const reasoningUpdates = emitted.flatMap((entry) =>
      entry.type === "item.updated" && entry.update.type === "text.append"
        ? [entry.update.text]
        : [],
    );
    expect(reasoningUpdates).toEqual(["Think", " more"]);
    expect(emitted.filter(({ type }) => type === "item.started")).toHaveLength(1);
    expect(emitted.filter(({ type }) => type === "item.completed")).toMatchObject([
      {
        snapshot: {
          item: { type: "reasoning", text: "Think more" },
          outcome: { status: "succeeded" },
        },
      },
    ]);
    await test.session.close();
  });

  it("ignores live surface replacement copies for correlation and visible output", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const stream = new LiveAttempts(test.feed);
    const id = turnId("host-turn-surface-replacement");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "visible prompt" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "visible prompt", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });
    test.feed.push({
      ...userMessage(3, "model-only prompt", "request-1"),
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    });
    stream.start("visible", 3);
    stream.chunk({ type: "text-delta", index: 0, text: "visible answer" });
    test.feed.push(finalAssistantMessage(4, 1, "visible answer", ""));
    stream.commit(4);
    test.feed.push(event(5, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(6, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    const completedMessages = emitted.flatMap((item) =>
      item.type === "item.completed" && item.snapshot.item.type === "agentMessage"
        ? [item.snapshot.item.text]
        : [],
    );
    expect(completedMessages).toEqual(["visible answer"]);
    expect(JSON.stringify(emitted)).not.toContain("model-only");
    const snapshot = await test.session.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            input: [{ type: "text", text: "visible prompt" }],
            items: [{ item: { type: "agentMessage", text: "visible answer" } }],
          },
        ],
      },
    });
    await test.session.close();
  });

  it("buffers turn/start and step/start through a multi-message claim until any rpcId matches", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const order: string[] = [];
    const firstOutput = outputs.next().then((value) => {
      order.push("output");
      return value;
    });
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "mine" }],
    });

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "foreign", "foreign-request"));
    test.feed.push({
      ...userMessage(3, "model-only replacement"),
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    });
    test.feed.push(userMessage(4, "context-without-rpc"));
    test.feed.push(userMessage(5, "mine", "request-1"));
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([]);

    receipt.resolve(accepted());
    expect(await execution).toMatchObject({ ok: true });
    order.push("result");
    const first = await firstOutput;
    expect(order).toEqual(["result", "output"]);
    expect(first.value).toEqual({
      kind: "event",
      event: { type: "turn.started", turnId: "host-turn-1" },
    });
    await test.session.close();
  });

  it("initializes native totals and pressure from a coordinated journal seed", async () => {
    const control = new FakeControl();
    const remote = new FakeRemote([]);
    const feed = new EventFeed();
    const message = finalAssistantMessage(3, 1, "done", "think");
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "hello"),
      {
        ...message,
        data: {
          ...(message.data as Record<string, ModernJournalJson>),
          usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2 },
        },
      },
      event(4, "step/end", { turn: 1, step: 1 }),
      event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ];
    const projections = {
      asOfSeq: 5,
      values: {
        tokenUsage: {
          uncachedInputTokens: 30,
          outputTokens: 20,
          cacheReadTokens: 9,
          cacheWriteTokens: 6,
        },
        contextPressure: { projectedTokens: 25, contextWindow: 200 },
      },
    };
    control.seed(SESSION_ID, projections);
    control.update(
      "tokenUsage",
      {
        uncachedInputTokens: 40,
        outputTokens: 21,
        cacheReadTokens: 12,
        cacheWriteTokens: 8,
      },
      6,
    );
    control.seed(SESSION_ID, projections);
    const session = new ModernHarnessSession({
      remote,
      control,
      eventGateway: new ModernEventGateway(remote),
      modelCatalog: MODEL_CATALOG,
      permissionModes: null,
      sessionId: SESSION_ID,
      journal: {
        header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false, delegationDepth: 0 },
        events: history,
        cursor: 5,
        projections,
        live: feed,
        close: async () => {
          feed.finish();
        },
      },
    });
    expect(session.initialUsage).toEqual({
      inputTokens: 40,
      outputTokens: 21,
      cachedInputTokens: 12,
      cacheWriteInputTokens: 8,
      contextUsedTokens: 25,
      contextWindowTokens: 200,
      cacheHitRatePercent: 18.75,
    });
    await session.close();
  });

  it("publishes native cumulative replacements independently of journal arrival", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    expect(test.session.initialUsage).toEqual({ tokenUsageUnknown: true });
    test.control.update(
      "tokenUsage",
      {
        uncachedInputTokens: 12,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
      },
      10,
    );
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.usage.changed",
      usage: { inputTokens: 12, outputTokens: 7, cachedInputTokens: 3, cacheWriteInputTokens: 2 },
    });
    test.control.update("tokenUsage", { uncachedInputTokens: "invalid" }, 11);
    test.control.update("contextPressure", { projectedTokens: 0, contextWindow: 200 }, 11);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.usage.changed",
      usage: { inputTokens: 12, contextUsedTokens: 0, contextWindowTokens: 200 },
    });
    test.control.update(
      "tokenUsage",
      {
        uncachedInputTokens: 4,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      12,
    );
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.usage.changed",
      usage: { inputTokens: 4, outputTokens: 2, cachedInputTokens: 0 },
    });
    test.control.update("contextPressure", {}, 13);
    const cleared = await nextEvent(outputs);
    expect(cleared).toMatchObject({ type: "session.usage.changed", usage: { inputTokens: 4 } });
    if (cleared.type === "session.usage.changed") {
      expect(cleared.usage).not.toHaveProperty("contextUsedTokens");
    }
    test.control.remove("tokenUsage");
    expect(await nextEvent(outputs)).toEqual({
      type: "session.usage.changed",
      usage: { tokenUsageUnknown: true },
    });
    await test.session.close();
  });

  it("keeps a live Turn healthy when chunk and message Usage telemetry are malformed", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("host-turn-usage");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "usage" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "usage", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });

    // Native totals are independent of malformed journal telemetry.
    test.control.update(
      "tokenUsage",
      {
        uncachedInputTokens: 4,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      3,
    );
    const attempt = (seq: number, usage: Record<string, ModernJournalJson>) =>
      event(seq, "assistant/attempt", {
        turn: 1,
        step: 1,
        stream: [{ type: "chunk", time: 1_000 + seq, chunk: { type: "usage", usage } }],
      });
    test.feed.push(attempt(3, { inputTokens: 4, outputTokens: 2 }));
    test.feed.push(attempt(4, { inputTokens: "broken", outputTokens: 99 }));
    const settled = finalAssistantMessage(5, 1, "done", "think");
    test.feed.push({
      ...settled,
      data: {
        ...(settled.data as Record<string, ModernJournalJson>),
        usage: { inputTokens: 10, outputTokens: "broken" },
      },
    });
    test.feed.push(event(6, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted.some(({ type }) => type === "session.faulted")).toBe(false);
    const usageEvents = emitted.filter(({ type }) => type === "session.usage.changed");
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]).toMatchObject({
      type: "session.usage.changed",
      usage: { inputTokens: 4, outputTokens: 2 },
    });
    expect(usageEvents.at(-1)).toMatchObject({ usage: { cacheHitRatePercent: 0 } });
    expect(emitted.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await expect(test.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [{ outcome: { status: "succeeded" } }] },
    });
    await test.session.close();
  });

  it("materializes an unmatched first user-message batch as one autonomous Turn", async () => {
    const test = setup([], [], ["autonomous-1"]);
    const outputs = lifecycleOutputs(test.session);
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "one", "foreign"));
    test.feed.push(userMessage(3, "two"));
    test.feed.push(
      event(4, "request/header", {
        header: { config: { provider: "deepseek", model: "deepseek-v4" } },
        reason: "initial",
      }),
    );

    expect(await nextEvent(outputs)).toEqual({
      type: "turn.autonomous.started",
      turnId: "autonomous-1",
      input: [
        { type: "text", text: "one" },
        { type: "text", text: "two" },
      ],
    });
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.started",
      turnId: "autonomous-1",
    });
    await test.session.close();
  });

  it("starts a live autonomous Turn at the boundary after a goal user/message", async () => {
    const test = setup([], [], ["autonomous-source"]);
    const outputs = lifecycleOutputs(test.session);
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(sourcedUserMessage(2, "context", GOAL_SOURCE));
    test.feed.push(requestHeader(3));

    expect(await nextEvent(outputs)).toEqual({
      type: "turn.autonomous.started",
      turnId: "autonomous-source",
      input: [],
    });
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.started",
      turnId: "autonomous-source",
    });
    await test.session.close();
  });

  it("resumes visible incomplete history as an autonomous Turn without completing it in snapshots", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "resumed", "old-request"),
    ];
    const test = setup([], history, ["autonomous-resume"]);
    const outputs = lifecycleOutputs(test.session);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.autonomous.started",
      turnId: "autonomous-resume",
    });
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.started",
      turnId: "autonomous-resume",
    });
    // The opening baseline replays the in-flight attempt as live frames.
    const stream = new LiveAttempts(test.feed);
    stream.start("in-flight", 2);
    stream.chunk({ type: "text-delta", index: 0, text: "partial" });
    expect(await nextEvent(outputs)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "partial" },
    });
    await expect(test.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [] },
    });
    await test.session.close();
  });

  it("does not resume incomplete history whose only surface is a compaction replacement", async () => {
    const replacement = {
      ...userMessage(7, "model-only checkpoint"),
      surfaceOp: { op: "replace" as const, startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    };
    const test = setup(
      [],
      [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, "visible history"),
        event(3, "step/end", { turn: 1, step: 1 }),
        event(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
        event(5, "turn/start", { turn: 2 }),
        event(6, "step/start", { turn: 2, step: 1 }),
        replacement,
      ],
      ["must-not-materialize"],
    );
    const outputs = lifecycleOutputs(test.session);

    expect(test.remote.streamCalls).toBe(0);
    await expect(test.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [{ input: [{ type: "text", text: "visible history" }] }] },
    });
    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("resumes an incomplete goal user/message Turn as autonomous", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      sourcedUserMessage(2, "context", GOAL_SOURCE),
    ];
    const test = setup([], history, ["autonomous-resume-source"]);
    const outputs = lifecycleOutputs(test.session);
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.autonomous.started",
      turnId: "autonomous-resume-source",
      input: [],
    });
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.started",
      turnId: "autonomous-resume-source",
    });
    await test.session.close();
  });

  it.each(["terminal-first", "receipt-first"])(
    "uses exact cancel wire and completes once when %s",
    async (order) => {
      const cancelReceipt = deferred<ModernRemoteResult<unknown>>();
      const test = setup([() => accepted(), () => cancelReceipt.promise], [], ["request-1"]);
      const outputs = lifecycleOutputs(test.session);
      const id = turnId("host-turn-1");
      await test.session.execute({
        type: "turn.start",
        turnId: id,
        input: [{ type: "text", text: "go" }],
      });
      test.feed.push(event(0, "turn/start", { turn: 1 }));
      test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
      test.feed.push(userMessage(2, "go", "request-1"));
      expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });

      const cancellation = test.session.execute({ type: "turn.cancel", turnId: id });
      expect(test.remote.calls[1]).toMatchObject({
        endpoint: "session/cancel",
        args: { request: { sessionId: SESSION_ID } },
      });
      if (order === "receipt-first") {
        cancelReceipt.resolve(accepted());
        await expect(cancellation).resolves.toEqual({
          ok: true,
          value: { cancellationRequested: true },
        });
      }
      test.feed.push(event(3, "step/end", { turn: 1, step: 1 }));
      test.feed.push(
        event(4, "turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } }),
      );
      const terminal = await nextEvent(outputs);
      expect(terminal).toMatchObject({ type: "turn.completed", outcome: { status: "cancelled" } });
      if (order === "terminal-first") {
        cancelReceipt.resolve(accepted());
        await expect(cancellation).resolves.toMatchObject({ ok: true });
      }
      await Promise.resolve();
      await test.session.close();
      const done = await outputs.next();
      expect(done.done).toBe(true);
    },
  );

  it("projects a V4 forked turn as cancelled in live output", async () => {
    const test = setup(
      [() => accepted()],
      [],
      ["request-1"],
      5_000,
      null,
      undefined,
      undefined,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    const id = turnId("host-turn-fork");
    await test.session.execute({
      type: "turn.start",
      turnId: id,
      input: [{ type: "text", text: "fork me" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "fork me", "request-1"));
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: id });

    test.feed.push(event(3, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(4, "turn/end", { turn: 1, reason: { kind: "forked" } }));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: id,
      outcome: { status: "cancelled", reason: "Forked from parent Session" },
    });
    await test.session.close();
  });

  it("projects DSH recovery results for unfinished V4 calls like cold history", async () => {
    const test = setup(
      [() => accepted()],
      [],
      ["request-1"],
      5_000,
      null,
      undefined,
      undefined,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("recovery-turn"),
      input: [{ type: "text", text: "edit" }],
    });
    const recovery = (seq: number, callId: string, started: boolean): ModernJournalEvent => ({
      ...event(
        seq,
        "tool/result",
        {
          turn: 1,
          step: 1,
          error: started
            ? { name: "ToolOutcomeUnknownError", code: "TOOL_OUTCOME_UNKNOWN" }
            : { name: "ToolNotStartedError", code: "TOOL_NOT_STARTED" },
          message: {
            id: `interrupted-tool-result-${callId}-${seq}`,
            role: "tool",
            toolCallId: callId,
            isError: true,
            source: { kind: "tool", callId },
            content: [{ type: "text", text: "The tool call was interrupted." }],
          },
        },
        true,
      ),
      ...(started ? { sourceEventSeqs: [4] } : {}),
    });
    const events = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "edit", "request-1"),
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-3",
            role: "assistant",
            content: [
              { type: "tool-call", id: "call-1", name: "read", arguments: "{}" },
              { type: "tool-call", id: "call-2", name: "write", arguments: '{"path":"a"}' },
              { type: "tool-call", id: "call-3", name: "run_code", arguments: "{}" },
            ],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [],
        },
        true,
      ),
      event(4, "tool/call", { turn: 1, step: 1, callId: "call-1", name: "read", arguments: "{}" }),
      recovery(5, "call-1", true),
      recovery(6, "call-2", false),
      recovery(7, "call-3", false),
      event(8, "step/end", { turn: 1, step: 1 }),
      event(9, "turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } }),
    ];
    for (const entry of events) test.feed.push(entry);
    const emitted = await eventsThrough(outputs, "turn.completed");

    expect(toolLifecycle(emitted)).toEqual([
      ["item.started", "read"],
      ["item.completed", "read"],
      ["item.started", "write"],
      ["item.completed", "write"],
    ]);
    const completed = emitted.flatMap((entry) =>
      entry.type === "item.completed" && entry.snapshot.item.type === "toolExecution"
        ? [entry.snapshot]
        : [],
    );
    expect(completed).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ itemId: `dsh-modern:${SESSION_ID}:event:4:tool` }),
        outcome: expect.objectContaining({ status: "failed" }),
      }),
      expect.objectContaining({
        item: expect.objectContaining({
          itemId: `dsh-modern:${SESSION_ID}:event:6:tool`,
          arguments: { path: "a" },
          output: { content: [{ type: "text", text: "The tool call was interrupted." }] },
        }),
        outcome: expect.objectContaining({ status: "failed" }),
      }),
    ]);
    const snapshot = await test.session.readSnapshot();
    expect(snapshot.ok && snapshot.value.turns[0]?.items.map(({ item }) => item.itemId)).toEqual(
      completed.map(({ item }) => item.itemId),
    );
    await test.session.close();
  });

  it("faults a live V4 result for a call that neither started nor matches a recovery shape", async () => {
    const test = setup(
      [() => accepted()],
      [],
      ["request-1"],
      5_000,
      null,
      undefined,
      undefined,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("unmatched-turn"),
      input: [{ type: "text", text: "edit" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "edit", "request-1"));
    test.feed.push(
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-3",
            role: "assistant",
            content: [{ type: "tool-call", id: "call-2", name: "write", arguments: "{}" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [],
        },
        true,
      ),
    );
    test.feed.push(
      event(
        4,
        "tool/result",
        {
          turn: 1,
          step: 1,
          error: { name: "ToolNotStartedError", code: "TOOL_NOT_STARTED" },
          message: {
            id: "cancelled-tool-result-call-2-4",
            role: "tool",
            toolCallId: "call-2",
            isError: true,
            source: { kind: "tool", callId: "call-2" },
            content: [{ type: "text", text: "Not started." }],
          },
        },
        true,
      ),
    );
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.at(-1)).toMatchObject({
      type: "session.faulted",
      error: { code: "protocolError" },
    });
    await test.session.close().catch(() => undefined);
  });

  it("accepts an uncertain prompt when its native user requestId arrives during grace", async () => {
    vi.useFakeTimers();
    const test = setup(
      [() => Promise.reject(new Error("transport failed"))],
      [],
      ["request-1"],
      50,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "late" }],
    });
    await waitForGraceTimer();
    expect(test.remote.calls).toHaveLength(1);

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "late", "request-1"));
    await expect(execution).resolves.toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.started",
      turnId: "host-turn-1",
    });
    test.feed.push(event(3, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(4, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    const terminal = await nextEvent(outputs);
    expect(terminal).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-1",
      outcome: { status: "succeeded" },
    });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("accepts an uncertain prompt from its durable inbox admission proof", async () => {
    vi.useFakeTimers();
    const test = setup(
      [() => Promise.reject(new Error("transport failed"))],
      [],
      ["request-1"],
      50,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-inbox"),
      input: [{ type: "text", text: "queued" }],
    });
    await waitForGraceTimer();
    test.feed.push(inboxAdmission(0, "request-1"));
    await expect(execution).resolves.toMatchObject({ ok: true });
    expect(test.remote.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    test.feed.push(event(1, "turn/start", { turn: 1 }));
    test.feed.push(event(2, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(3, "queued", "request-1"));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.started",
      turnId: "host-turn-inbox",
    });
    expect(vi.getTimerCount()).toBe(0);
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-inbox",
    });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("faults an accepted prompt when no correlatable durable user message arrives", async () => {
    vi.useFakeTimers();
    const test = setup(
      [() => accepted()],
      [],
      ["request-1", "autonomous-1"],
      500,
      null,
      undefined,
      50,
    );
    const outputs = lifecycleOutputs(test.session);

    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("host-turn-accepted-without-echo"),
        input: [{ type: "text", text: "queued" }],
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(1);

    test.feed.push(inboxAdmission(0, "request-1"));
    test.feed.push(event(1, "turn/start", { turn: 1 }));
    test.feed.push(event(2, "turn/end", { turn: 1, reason: { kind: "blocked" } }));
    const autonomous = await eventsThrough(outputs, "turn.completed");
    expect(autonomous.map(({ type }) => type)).toEqual([
      "turn.autonomous.started",
      "turn.started",
      "turn.completed",
    ]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.map(({ type }) => type)).toEqual(["turn.completed", "session.faulted"]);
    expect(emitted[0]).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-accepted-without-echo",
      outcome: { status: "failed", error: { code: "protocolError", retryable: false } },
    });
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("host-turn-after-correlation-fault"),
        input: [{ type: "text", text: "retry" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("clears an accepted prompt correlation deadline when the Session closes", async () => {
    vi.useFakeTimers();
    const test = setup([() => accepted()], [], ["request-1"], 500, null, undefined, 50);
    const outputs = lifecycleOutputs(test.session);

    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("host-turn-close-correlation"),
        input: [{ type: "text", text: "close" }],
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(1);

    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-close-correlation",
      outcome: { status: "cancelled" },
    });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("faults only after uncertain prompt correlation grace expires", async () => {
    vi.useFakeTimers();
    const secret = "UNCERTAIN_SECRET_CANARY";
    const test = setup(
      [() => Promise.reject(new Error(`api_key=${secret}`))],
      [],
      ["request-1"],
      50,
      null,
      undefined,
      500,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-timeout"),
      input: [{ type: "text", text: "once" }],
    });
    await waitForGraceTimer();
    expect(test.remote.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);

    const result = await execution;
    expect(result).toMatchObject({ ok: false, error: { code: "unavailable", retryable: false } });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(await nextEvent(outputs)).toMatchObject({ type: "session.faulted" });
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("host-turn-2"),
        input: [{ type: "text", text: "retry" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("settles uncertain prompt grace as closed without faulting", async () => {
    vi.useFakeTimers();
    const test = setup(
      [() => Promise.reject(new Error("transport failed"))],
      [],
      ["request-1"],
      50,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-close-grace"),
      input: [{ type: "text", text: "close" }],
    });
    await waitForGraceTimer();
    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    await expect(execution).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(test.remote.calls.map(({ endpoint }) => endpoint)).toEqual([
      "session/prompt",
      "session/cancel",
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("settles uncertain prompt grace with an existing protocol fault", async () => {
    vi.useFakeTimers();
    const test = setup(
      [() => Promise.reject(new Error("transport failed"))],
      [],
      ["request-1"],
      50,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-fault-grace"),
      input: [{ type: "text", text: "fault" }],
    });
    await waitForGraceTimer();
    test.feed.push(event(0, "plugin/required-future", { value: true }));
    await expect(execution).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError", retryable: false },
    });
    expect(test.remote.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await nextEvent(outputs)).toMatchObject({ type: "session.faulted" });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("keeps uncertain correlation while an unrelated autonomous Turn completes", async () => {
    vi.useFakeTimers();
    const test = setup(
      [() => Promise.reject(new Error("transport failed"))],
      [],
      ["request-1", "autonomous-1"],
      500,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-after-autonomous"),
      input: [{ type: "text", text: "mine" }],
    });
    await waitForGraceTimer();

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(sourcedUserMessage(2, "goal context", GOAL_SOURCE));
    test.feed.push(requestHeader(3));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.autonomous.started",
      turnId: "autonomous-1",
      input: [],
    });
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    const autonomousTail = await eventsThrough(outputs, "turn.completed");
    expect(autonomousTail.at(-1)).toMatchObject({
      type: "turn.completed",
      turnId: "autonomous-1",
    });
    expect(vi.getTimerCount()).toBe(1);

    test.feed.push(event(6, "turn/start", { turn: 2 }));
    test.feed.push(event(7, "step/start", { turn: 2, step: 1 }));
    test.feed.push(userMessage(8, "mine", "request-1"));
    await expect(execution).resolves.toMatchObject({ ok: true });
    expect(test.remote.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.started",
      turnId: "host-turn-after-autonomous",
    });
    test.feed.push(event(9, "step/end", { turn: 2, step: 1 }));
    test.feed.push(event(10, "turn/end", { turn: 2, reason: { kind: "completed" } }));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-after-autonomous",
    });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("protocol-faults a Remote rejection that contradicts an observed durable requestId", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "mine" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "mine", "request-1"));
    receipt.resolve({
      ok: false,
      error: { code: "session/agent-busy", message: "rejected", details: {} },
    });
    await expect(execution).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError", retryable: false },
    });
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.some((item) => item.type === "turn.autonomous.started")).toBe(false);
    expect(emitted.map(({ type }) => type)).toEqual([
      "turn.started",
      "turn.completed",
      "session.faulted",
    ]);
  });

  it("keeps a pre-receipt durable match Host-bound when a later event faults", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "mine" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "mine", "request-1"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("host-turn-2"),
        input: [{ type: "text", text: "second" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });

    test.feed.push(event(3, "plan/mode", { active: "malformed" }));
    await expect(execution).resolves.toMatchObject({
      ok: false,
      error: { code: "protocolError", retryable: false },
    });
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.some(({ type }) => type === "turn.autonomous.started")).toBe(false);
    expect(emitted.map(({ type }) => type)).toEqual([
      "turn.started",
      "turn.completed",
      "session.faulted",
    ]);
    expect(emitted[1]).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-1",
      outcome: { status: "failed" },
    });
  });

  it("settles an accepted pending Turn once when close happens before native turn/start", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "queued" }],
    });
    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-1",
      outcome: { status: "cancelled" },
    });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("keeps a pre-receipt durable match Host-bound when close races the receipt", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "mine" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "mine", "request-1"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    await expect(execution).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-1",
      outcome: { status: "cancelled" },
    });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("settles an accepted pending Turn once when a protocol fault happens before native turn/start", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "queued" }],
    });
    test.feed.push(event(0, "plugin/required-future", { value: true }));
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.map(({ type }) => type)).toEqual(["turn.completed", "session.faulted"]);
    expect(emitted[0]).toMatchObject({
      type: "turn.completed",
      turnId: "host-turn-1",
      outcome: { status: "failed" },
    });
  });

  it("rejects uncorrelated accepted closure instead of claiming native stop", async () => {
    const test = setup([() => accepted()]);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("uncorrelated-close"),
      input: [{ type: "text", text: "go" }],
    });
    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    expect(test.remote.calls.filter(({ endpoint }) => endpoint === "session/cancel")).toHaveLength(
      1,
    );
  });

  it("ends outputs when a native cancel fault races close", async () => {
    const test = setup([() => ({ ok: true, value: { accepted: false } })]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await nextEvent(outputs);
    await expect(test.session.close()).rejects.toThrow("invalid receipt");
    const remaining: HarnessOutput[] = [];
    for (;;) {
      const next = await outputs.next();
      if (next.done) break;
      remaining.push(next.value);
    }
    expect(remaining).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ type: "session.faulted" }),
      }),
    );
    expect(test.journal.closeCalls).toBe(1);
  });

  it("rejects stop confirmation when an active Session faults before close", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("fault-first"),
      input: [{ type: "text", text: "mine" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "mine", "request-1"));
    await nextEvent(outputs);
    test.session.fault({ code: "protocolError", message: "broken journal", retryable: false });
    await eventsThrough(outputs, "session.faulted");
    await expect(test.session.close()).rejects.toThrow(
      "native execution stop was not confirmed before the Session fault",
    );
    await expect(test.session.close()).rejects.toThrow(
      "native execution stop was not confirmed before the Session fault",
    );
    expect(test.feed.seen.some(({ type }) => type === "turn/end")).toBe(false);
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("does not let an autonomous terminal confirm an unrelated uncertain prompt stopped", async () => {
    const test = setup(
      [() => Promise.reject(new Error("lost receipt"))],
      [],
      ["request-1", "autonomous-1"],
      50_000,
    );
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("uncertain"),
      input: [{ type: "text", text: "mine" }],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(sourcedUserMessage(2, "goal context", GOAL_SOURCE));
    test.feed.push(requestHeader(3));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.autonomous.started" });
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });
    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    await expect(execution).resolves.toMatchObject({ ok: false });
    expect(test.remote.calls.map(({ endpoint }) => endpoint)).toEqual([
      "session/prompt",
      "session/cancel",
    ]);
  });

  it("settles a prompt accepted during close when a subsequent fault owns cleanup", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const cancel = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise, () => cancel.promise], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    const execution = test.session.execute({
      type: "turn.start",
      turnId: turnId("late-accepted"),
      input: [{ type: "text", text: "mine" }],
    });
    const rejected = expect(test.session.close()).rejects.toThrow();
    receipt.resolve(accepted());
    await expect(execution).resolves.toMatchObject({ ok: true });
    test.session.fault({
      code: "protocolError",
      message: "fault after late admission",
      retryable: false,
    });
    await rejected;
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.map(({ type }) => type)).toEqual(["turn.completed", "session.faulted"]);
    expect(emitted[0]).toMatchObject({ turnId: "late-accepted", outcome: { status: "failed" } });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("waits for native stop after a cancel receipt and shares close confirmation", async () => {
    const test = setup([() => accepted()]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await nextEvent(outputs);
    let closed = false;
    const first = test.session.close().then(() => {
      closed = true;
    });
    const second = test.session.close();
    await Promise.resolve();
    await Promise.resolve();
    expect(closed).toBe(false);
    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("after-close"),
        input: [{ type: "text", text: "blocked" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(test.remote.calls.filter(({ endpoint }) => endpoint === "session/cancel")).toHaveLength(
      1,
    );
    finishNativeTurn(test);
    await Promise.all([first, second]);
    expect(closed).toBe(true);
  });

  it("rejects close when a cancel receipt never becomes a native terminal", async () => {
    vi.useFakeTimers();
    const test = setup([() => accepted()]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await nextEvent(outputs);
    const result = expect(test.session.close()).rejects.toThrow("did not confirm native Turn stop");
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    await expect(test.session.close()).rejects.toThrow("did not confirm native Turn stop");
  });

  it("closes an active Turn exactly once and ignores late terminal history", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("host-turn-1"),
      input: [{ type: "text", text: "go" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "go", "request-1"));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });
    await test.session.close();
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    test.feed.push(event(3, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(4, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("confirms a same-value Model selection without a Native mutation", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);

    await expect(
      test.session.execute({
        type: "model.select",
        model: MODEL_CATALOG.catalog.models[0]?.ref as never,
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(test.remote.calls).toEqual([]);
    expect(await nextEvent(outputs)).toEqual({
      type: "session.state.changed",
      state: test.session.initialState,
    });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("refreshes the Modern model catalog once when selecting a newly added Model and fails cleanly on invalid Models", async () => {
    const updatedCatalog = parseModernModelCatalog({
      default: { provider: "deepseek", model: "deepseek-v4" },
      routableProviders: ["deepseek"],
      groups: [
        {
          id: "deepseek",
          name: "DeepSeek",
          models: [
            {
              id: "deepseek-v4",
              name: "DeepSeek V4",
              reasoning: {
                efforts: [
                  { id: "off", name: "Off" },
                  { id: "high", name: "High" },
                ],
                defaultEffort: "high",
              },
            },
            {
              id: "deepseek-v5",
              name: "DeepSeek V5",
              reasoning: {
                efforts: [
                  { id: "off", name: "Off" },
                  { id: "medium", name: "Medium" },
                ],
                defaultEffort: "medium",
              },
            },
          ],
        },
      ],
      failures: [],
    });
    const refreshModelCatalog = vi.fn(async () => updatedCatalog);
    const addedRef = updatedCatalog.catalog.models.find(
      ({ ref }) => ref.id === "deepseek/deepseek-v5",
    )?.ref;
    if (!addedRef) throw new Error("Missing synthetic added Model");

    const selected = {
      provider: "deepseek",
      model: "deepseek-v5",
      reasoningEffort: "medium",
    };
    const test = setup(
      [
        (endpoint, args) => {
          expect(endpoint).toBe("session/selectModel");
          expect(args).toMatchObject({
            request: {
              sessionId: SESSION_ID,
              provider: "deepseek",
              model: "deepseek-v5",
              reasoningEffort: "medium",
            },
          });
          test.control.update(
            "modelSelection",
            { lastUsed: null, next: selected } as ModernControlJsonValue,
            1,
          );
          return { ok: true, value: { selected } };
        },
      ],
      [],
      ["autonomous-1"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
      undefined,
      refreshModelCatalog,
    );
    const outputs = lifecycleOutputs(test.session);

    await expect(test.session.execute({ type: "model.select", model: addedRef })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(refreshModelCatalog).toHaveBeenCalledTimes(1);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.state.changed",
      state: {
        effectiveModel: addedRef,
        effectiveThinkingOptionId: "medium",
        availableThinkingOptions: [
          { id: "off", label: "Off" },
          { id: "medium", label: "Medium" },
        ],
      },
    });

    // A refreshed catalog that omits the current provider must NOT be committed if selection fails,
    // and a read-only refresh error must NOT fault the Session.
    const providerBOnlyCatalog = parseModernModelCatalog({
      default: { provider: "other", model: "other-v1" },
      routableProviders: ["other"],
      groups: [
        {
          id: "other",
          name: "Other",
          models: [{ id: "other-v1", name: "Other V1" }],
        },
      ],
      failures: [],
    });
    refreshModelCatalog.mockResolvedValueOnce(providerBOnlyCatalog);
    await expect(
      test.session.execute({
        type: "model.select",
        model: { id: "deepseek/nonexistent-model" } as never,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(refreshModelCatalog).toHaveBeenCalledTimes(2);
    await expect(test.session.readSnapshot()).resolves.toMatchObject({ ok: true });

    refreshModelCatalog.mockRejectedValueOnce(
      new ModernModelCatalogError("remoteError", "gateway/internal", "gateway/internal"),
    );
    await expect(
      test.session.execute({
        type: "model.select",
        model: { id: "deepseek/still-missing" } as never,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "nativeFailure", retryable: true },
    });
    expect(refreshModelCatalog).toHaveBeenCalledTimes(3);
    // Session was NOT faulted by the read-only catalog query failure.
    await expect(test.session.readSnapshot()).resolves.toMatchObject({ ok: true });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it.each([
    ["Thinking", { type: "thinking.select", thinkingOptionId: "high" }, null],
    ["Permission", { type: "permissionMode.select", permissionModeId: "ask" }, PERMISSION_CATALOG],
  ] as const)(
    "confirms same-value %s once without a Native mutation",
    async (_label, command, modes) => {
      const test = setup([], [], ["autonomous-1"], 5_000, modes);
      const outputs = lifecycleOutputs(test.session);

      await expect(test.session.execute(command as never)).resolves.toEqual({
        ok: true,
        value: { completed: true },
      });
      expect(test.remote.calls).toEqual([]);
      expect(await nextEvent(outputs)).toEqual({
        type: "session.state.changed",
        state: test.session.initialState,
      });
      await test.session.close();
      await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
    },
  );

  it("selects Thinking through session/selectModel and publishes only confirmed control state", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise]);
    const outputs = lifecycleOutputs(test.session);
    const selected = {
      provider: "deepseek",
      model: "deepseek-v4",
      reasoningEffort: "off",
    };

    const selecting = test.session.execute({
      type: "thinking.select",
      thinkingOptionId: "off" as never,
    });
    await vi.waitFor(() => expect(test.remote.calls).toHaveLength(1));
    test.control.update(
      "modelSelection",
      { lastUsed: null, next: selected } as ModernControlJsonValue,
      1,
    );
    receipt.resolve({ ok: true, value: { selected } });
    await expect(selecting).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(test.remote.calls[0]).toMatchObject({
      endpoint: "session/selectModel",
      args: {
        request: {
          sessionId: SESSION_ID,
          provider: "deepseek",
          model: "deepseek-v4",
          reasoningEffort: "off",
        },
      },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveThinkingOptionId: "off" },
    });
    await test.session.close();
  });

  it("selects Permission through the exact command and confirms its projection", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => receipt.promise], [], ["autonomous-1"], 5_000, PERMISSION_CATALOG);
    const outputs = lifecycleOutputs(test.session);

    const selecting = test.session.execute({
      type: "permissionMode.select",
      permissionModeId: "danger-full-access" as never,
    });
    await vi.waitFor(() => expect(test.remote.calls).toHaveLength(1));
    expect(test.remote.calls[0]).toMatchObject({
      endpoint: "commands/execute",
      args: {
        agentId: SESSION_ID,
        line: "/permission danger-full-access",
        submittedAttachments: [],
      },
      options: { timeoutMs: null },
    });
    expect(test.remote.calls[0]?.signal).toBeInstanceOf(AbortSignal);
    test.control.update("permissions", permissionValue("danger-full-access"), 1);
    receipt.resolve({
      ok: true,
      value: {
        commandId: "permission-1",
        result: { kind: "success", text: "full access" },
      },
    });
    await expect(selecting).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.state.changed",
      state: { effectivePermissionModeId: "danger-full-access" },
    });
    await test.session.close();
  });

  it("does not let late journal configuration roll back newer control state", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    test.control.update(
      "modelSelection",
      {
        lastUsed: null,
        next: { provider: "deepseek", model: "deepseek-v4", reasoningEffort: "off" },
      } as ModernControlJsonValue,
      2,
    );
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveThinkingOptionId: "off" },
    });

    test.feed.push(
      event(0, "model/selection", {
        provider: "deepseek",
        model: "deepseek-v4",
        reasoningEffort: "high",
      }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(test.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { state: { effectiveThinkingOptionId: "off" } },
    });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("keeps public command discovery readable during an active Turn", async () => {
    const test = setup([() => accepted()], [], ["request-1"]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("active-turn"),
      input: [{ type: "text", text: "go" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "go", "request-1"));
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });

    await expect(test.session.commands.list()).resolves.toMatchObject({
      ok: true,
      value: { commands: [{ id: "dsh.compact" }, { id: "dsh.goal" }, { id: "dsh.plan" }] },
    });
    expect(test.remote.calls.map(({ endpoint }) => endpoint)).not.toContain("commands/list");
    await test.session.close();
  });

  it("runs a Host command Turn and activates a buffered autonomous Turn afterwards", async () => {
    const execution = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => execution.promise]);
    const outputs = lifecycleOutputs(test.session);
    const commandTurnId = turnId("command-turn");

    await expect(
      test.session.commands.execute({
        turnId: commandTurnId,
        commandId: "dsh.goal",
        arguments: { text: "ship" },
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: commandTurnId } });
    expect(test.remote.calls[0]).toMatchObject({
      endpoint: "commands/execute",
      args: { agentId: SESSION_ID, line: "/goal ship", submittedAttachments: [] },
      options: { timeoutMs: null },
    });
    expect(test.remote.calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: commandTurnId });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.started",
      turnId: commandTurnId,
      item: { type: "commandExecution", command: "/goal ship" },
    });

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(
      sourcedUserMessage(2, "goal context", { kind: "goal", goalId: "g", revision: 1, round: 1 }),
    );
    test.feed.push(requestHeader(3));
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    execution.resolve({
      ok: true,
      value: { commandId: "native-command", result: { kind: "success", text: "goal set" } },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.completed",
      turnId: commandTurnId,
      snapshot: { outcome: { status: "succeeded" } },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: commandTurnId,
      outcome: { status: "succeeded" },
    });
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.autonomous.started" });
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await test.session.close();
  });

  it("allows configuration but blocks prompts and a second command while a command is active", async () => {
    const execution = deferred<ModernRemoteResult<unknown>>();
    const selected = { provider: "deepseek", model: "deepseek-v4", reasoningEffort: "off" };
    const test = setup([
      () => execution.promise,
      async () => {
        test.control.update("modelSelection", { lastUsed: null, next: selected }, 1);
        return { ok: true, value: { selected } };
      },
    ]);
    const outputs = lifecycleOutputs(test.session);
    const activeTurnId = turnId("active-command");
    await expect(
      test.session.commands.execute({ turnId: activeTurnId, commandId: "dsh.compact" }),
    ).resolves.toEqual({ ok: true, value: { turnId: activeTurnId } });
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: activeTurnId });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.started",
      turnId: activeTurnId,
      item: { type: "contextCompaction" },
    });

    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("blocked-prompt"),
        input: [{ type: "text", text: "blocked" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    await expect(
      test.session.execute({ type: "thinking.select", thinkingOptionId: "off" as never }),
    ).resolves.toMatchObject({ ok: true });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveThinkingOptionId: "off" },
    });
    await expect(
      test.session.commands.execute({
        turnId: turnId("blocked-command"),
        commandId: "dsh.compact",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(test.remote.calls).toHaveLength(2);
    expect(test.remote.calls[1]).toMatchObject({ endpoint: "session/selectModel" });

    execution.resolve({
      ok: true,
      value: { commandId: "native-command", result: { kind: "success" } },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "succeeded" } },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: activeTurnId,
      outcome: { status: "succeeded" },
    });
    await test.session.close();
  });

  it("rejects command admission when configuration changes before acceptance", async () => {
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    const executing = test.session.commands.execute({
      turnId: turnId("command-race"),
      commandId: "dsh.compact",
    });
    test.control.update(
      "modelSelection",
      {
        lastUsed: null,
        next: { provider: "deepseek", model: "deepseek-v4", reasoningEffort: "off" },
      } as ModernControlJsonValue,
      1,
    );
    await expect(executing).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(test.remote.calls).toHaveLength(0);
    expect(await nextEvent(outputs)).toMatchObject({ type: "session.state.changed" });
    await test.session.close();
  });

  it("rejects commands while an autonomous Turn is active without native discovery", async () => {
    const test = setup([], [], ["autonomous-after-admission"]);
    const outputs = lifecycleOutputs(test.session);

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(
      sourcedUserMessage(2, "goal context", {
        kind: "goal",
        goalId: "goal-1",
        revision: 1,
        round: 1,
      }),
    );
    test.feed.push(requestHeader(3));
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.autonomous.started",
      turnId: "autonomous-after-admission",
      input: [],
    });
    expect(await nextEvent(outputs)).toEqual({
      type: "turn.started",
      turnId: "autonomous-after-admission",
    });
    await expect(
      test.session.commands.execute({
        turnId: turnId("command-autonomous-race"),
        commandId: "dsh.compact",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(test.remote.calls).toHaveLength(0);
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "autonomous-after-admission",
      outcome: { status: "succeeded" },
    });
    await test.session.close();
  });

  it("cancels an active command with exactly one Item and Turn terminal", async () => {
    const execution = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => execution.promise]);
    const outputs = lifecycleOutputs(test.session);
    const commandTurnId = turnId("cancelled-command");
    await test.session.commands.execute({
      turnId: commandTurnId,
      commandId: "dsh.compact",
    });
    await nextEvent(outputs);
    await nextEvent(outputs);

    await expect(
      test.session.execute({ type: "turn.cancel", turnId: commandTurnId }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    expect(test.remote.calls[0]?.signal?.aborted).toBe(true);
    execution.reject(new ModernRemoteConnectionError("cancelled", "cancelled"));
    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(emitted.map(({ type }) => type)).toEqual(["item.completed", "turn.completed"]);
    expect(emitted[0]).toMatchObject({
      type: "item.completed",
      turnId: commandTurnId,
      snapshot: { outcome: { status: "cancelled" } },
    });
    expect(emitted[1]).toMatchObject({
      type: "turn.completed",
      turnId: commandTurnId,
      outcome: { status: "cancelled" },
    });
    await expect(
      test.session.execute({ type: "turn.cancel", turnId: commandTurnId }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await test.session.close();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("closes an active command once without activating its buffered autonomous Turn", async () => {
    const execution = deferred<ModernRemoteResult<unknown>>();
    const test = setup([() => execution.promise]);
    const outputs = lifecycleOutputs(test.session);
    const commandTurnId = turnId("closed-command");
    await test.session.commands.execute({
      turnId: commandTurnId,
      commandId: "dsh.compact",
    });
    await nextEvent(outputs);
    await nextEvent(outputs);

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(
      sourcedUserMessage(2, "goal context", {
        kind: "goal",
        goalId: "goal-1",
        revision: 1,
        round: 1,
      }),
    );
    test.feed.push(requestHeader(3));
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(test.session.close()).rejects.toThrow(
      "cannot confirm stop before the native Turn is correlated",
    );
    expect(test.remote.calls[0]?.signal?.aborted).toBe(true);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "item.completed",
      turnId: commandTurnId,
      snapshot: { outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: commandTurnId,
      outcome: { status: "cancelled" },
    });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
    execution.resolve({
      ok: true,
      value: { commandId: "late-command", result: { kind: "success" } },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("faults an accepted command exactly once after an uncertain execute failure", async () => {
    const test = setup([
      () => Promise.reject(new ModernRemoteConnectionError("unavailable", "lost response")),
    ]);
    const outputs = lifecycleOutputs(test.session);
    await test.session.commands.execute({
      turnId: turnId("uncertain-command"),
      commandId: "dsh.compact",
    });

    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.filter(({ type }) => type === "item.completed")).toHaveLength(1);
    expect(emitted.filter(({ type }) => type === "turn.completed")).toHaveLength(1);
    expect(emitted.at(-1)).toMatchObject({
      type: "session.faulted",
      error: { code: "unavailable" },
    });
    expect(test.remote.calls.map(({ endpoint }) => endpoint)).toEqual(["commands/execute"]);
    expect(test.remote.calls[0]).toMatchObject({ options: { timeoutMs: null } });
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
    await expect(test.session.close()).rejects.toThrow(
      "native execution stop was not confirmed before the Session fault",
    );
  });

  it("publishes an early Host-bound Approval and delivers allow/deny exactly", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const allow = vi.fn<ModernApprovalDelivery["respond"]>(async () => undefined);
    const deny = vi.fn<ModernApprovalDelivery["respond"]>(async () => undefined);
    const test = setup(
      [() => receipt.promise],
      [],
      ["request-early", "approval-allow", "approval-deny"],
    );
    const outputs = lifecycleOutputs(test.session);
    const hostTurnId = turnId("host-bound-interaction");
    const starting = test.session.execute({
      type: "turn.start",
      turnId: hostTurnId,
      input: [{ type: "text", text: "go" }],
    });
    test.session.onDelivery(
      approvalDelivery("event-allow", allow, {
        toolName: "write",
        callId: "call-1",
        reason: "escalate sandbox",
        displayReason: { en: "Allow write?", zh: "允许写入？" },
      }),
    );
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "go", "request-early"));
    test.feed.push(requestHeader(3));
    receipt.resolve(accepted());

    await expect(starting).resolves.toEqual({ ok: true, value: { turnId: hostTurnId } });
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: hostTurnId });
    expect(await nextInteraction(outputs)).toEqual({
      type: "approval",
      interactionId: "approval-allow",
      turnId: hostTurnId,
      title: "Allow write?",
      description: "write (call-1)",
      subject: { type: "nativeAction" },
      actions: [
        { id: "allow-once", label: "Allow once", effect: "allowOnce" },
        { id: "reject", label: "Reject", effect: "deny" },
      ],
    });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "approval-allow" as never,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(allow).toHaveBeenCalledExactlyOnceWith("allowed-once");
    expect(await nextEvent(outputs)).toEqual({
      type: "interaction.closed",
      interactionId: "approval-allow",
      turnId: hostTurnId,
      reason: "responded",
    });

    test.session.onDelivery(approvalDelivery("event-deny", deny));
    expect(await nextInteraction(outputs)).toMatchObject({
      type: "approval",
      interactionId: "approval-deny",
      turnId: hostTurnId,
    });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "approval-deny" as never,
        response: { type: "approval", actionId: "reject" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(deny).toHaveBeenCalledExactlyOnceWith("rejected");
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "approval-deny",
      reason: "responded",
    });

    finishNativeTurn(test);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: hostTurnId,
      outcome: { status: "succeeded" },
    });
    await test.session.close();
  });

  it("publishes an early autonomous Question and round-trips every answer shape", async () => {
    const respond = vi.fn<ModernQuestionDelivery["respond"]>(async () => undefined);
    const reject = vi.fn<ModernQuestionDelivery["reject"]>(async () => undefined);
    const test = setup([], [], ["autonomous-question", "question-answer", "question-cancel"]);
    const outputs = lifecycleOutputs(test.session);
    const turn = turnId("autonomous-question");
    test.session.onDelivery(
      questionDelivery(
        "event-question",
        {
          questions: [
            {
              id: "choice",
              question: "Choose scope",
              detail: "Used for this run",
              header: "Scope",
              options: [
                { label: "Workspace", description: "Current checkout" },
                { label: "Repository" },
              ],
            },
            { id: "text", question: "Notes", detail: "Markdown accepted" },
            {
              id: "multi",
              question: "Targets",
              options: [{ label: "Tests" }, { label: "Docs" }],
              multiSelect: true,
            },
            {
              id: "custom",
              question: "Destination",
              options: [{ label: "Known" }],
            },
            {
              id: "plan",
              question: "Apply plan?",
              options: [{ label: "Apply" }, { label: "Revise" }],
              intent: { kind: "plan-review", approve: "Apply" },
            },
            {
              id: "consent",
              question: "Allow Calculator?",
              detail: "Calculator: view and control",
              options: [{ label: "Allow" }, { label: "Deny" }],
              intent: { kind: "approval", approve: "Allow", reject: "Deny" },
            },
          ],
        },
        respond,
        reject,
      ),
    );
    beginAutonomousTurn(test);

    expect(await nextEvent(outputs)).toEqual({
      type: "turn.autonomous.started",
      turnId: turn,
      input: [],
    });
    expect(await nextEvent(outputs)).toEqual({ type: "turn.started", turnId: turn });
    expect(await nextInteraction(outputs)).toEqual({
      type: "question",
      interactionId: "question-answer",
      turnId: turn,
      title: "Scope",
      questions: [
        {
          id: "choice",
          type: "choice",
          prompt: "Choose scope\n\nUsed for this run",
          options: [
            { value: "Workspace", label: "Workspace", description: "Current checkout" },
            { value: "Repository", label: "Repository" },
          ],
          multiple: false,
          allowOther: true,
          optional: false,
        },
        {
          id: "text",
          type: "text",
          prompt: "Notes\n\nMarkdown accepted",
          multiline: true,
          secret: false,
          optional: false,
        },
        {
          id: "multi",
          type: "choice",
          prompt: "Targets",
          options: [
            { value: "Tests", label: "Tests" },
            { value: "Docs", label: "Docs" },
          ],
          multiple: true,
          allowOther: true,
          optional: false,
        },
        {
          id: "custom",
          type: "choice",
          prompt: "Destination",
          options: [{ value: "Known", label: "Known" }],
          multiple: false,
          allowOther: true,
          optional: false,
        },
        {
          id: "plan",
          type: "choice",
          prompt: "Apply plan?",
          options: [
            { value: "Apply", label: "Apply" },
            { value: "Revise", label: "Revise" },
          ],
          multiple: false,
          allowOther: false,
          optional: false,
        },
        {
          id: "consent",
          type: "choice",
          prompt: "Allow Calculator?\n\nCalculator: view and control",
          options: [
            { value: "Allow", label: "Allow" },
            { value: "Deny", label: "Deny" },
          ],
          multiple: false,
          allowOther: false,
          optional: false,
        },
      ],
    });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "question-answer" as never,
        response: {
          type: "question",
          answers: {
            choice: ["Workspace"],
            text: ["Keep comments"],
            multi: ["Tests", "Docs"],
            custom: ["Elsewhere"],
            plan: ["Apply"],
            consent: ["Deny"],
          },
        },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      answers: [
        { id: "choice", selected: ["Workspace"] },
        { id: "text", selected: [], custom: "Keep comments" },
        { id: "multi", selected: ["Tests", "Docs"] },
        { id: "custom", selected: [], custom: "Elsewhere" },
        { id: "plan", selected: ["Apply"] },
        { id: "consent", selected: ["Deny"] },
      ],
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "question-answer",
      reason: "responded",
    });

    test.session.onDelivery(
      questionDelivery(
        "event-cancel",
        { questions: [{ id: "cancel", question: "Continue?" }] },
        respond,
        reject,
      ),
    );
    expect(await nextInteraction(outputs)).toMatchObject({
      type: "question",
      interactionId: "question-cancel",
    });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "question-cancel" as never,
        response: { type: "question", answers: {}, cancelled: true },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(reject).toHaveBeenCalledTimes(1);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "question-cancel",
      reason: "cancelled",
    });

    finishNativeTurn(test);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: turn,
      outcome: { status: "succeeded" },
    });
    await test.session.close();
  });

  it("rejects malformed Interaction responses without settling either delivery", async () => {
    const approvalRespond = vi.fn<ModernApprovalDelivery["respond"]>(async () => undefined);
    const questionRespond = vi.fn<ModernQuestionDelivery["respond"]>(async () => undefined);
    const questionReject = vi.fn<ModernQuestionDelivery["reject"]>(async () => undefined);
    const test = setup([], [], ["invalid-response-turn", "invalid-approval", "invalid-question"]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await nextEvent(outputs);
    await nextEvent(outputs);
    test.session.onDelivery(approvalDelivery("invalid-approval-event", approvalRespond));
    test.session.onDelivery(
      questionDelivery(
        "invalid-question-event",
        {
          questions: [
            {
              id: "target",
              question: "Where?",
              options: [{ label: "Workspace" }],
              multiSelect: true,
            },
          ],
        },
        questionRespond,
        questionReject,
      ),
    );
    await nextInteraction(outputs);
    await nextInteraction(outputs);

    const invalidCommands = [
      {
        type: "interaction.respond",
        interactionId: "invalid-approval",
        response: { type: "question", answers: {} },
      },
      {
        type: "interaction.respond",
        interactionId: "invalid-approval",
        response: { type: "approval", actionId: "unknown" },
      },
      {
        type: "interaction.respond",
        interactionId: "invalid-question",
        response: {
          type: "question",
          answers: { target: ["Workspace"], unknown: ["value"] },
        },
      },
      {
        type: "interaction.respond",
        interactionId: "invalid-question",
        response: { type: "question", answers: {} },
      },
      {
        type: "interaction.respond",
        interactionId: "invalid-question",
        response: { type: "question", answers: { target: ["custom-one", "custom-two"] } },
      },
    ] as const;
    for (const command of invalidCommands) {
      await expect(test.session.execute(command as never)).resolves.toMatchObject({
        ok: false,
        error: { code: "invalidRequest", retryable: false },
      });
    }
    expect(approvalRespond).not.toHaveBeenCalled();
    expect(questionRespond).not.toHaveBeenCalled();
    expect(questionReject).not.toHaveBeenCalled();

    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "invalid-approval" as never,
        response: { type: "approval", actionId: "reject" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "invalid-question" as never,
        response: { type: "question", answers: { target: ["custom-one"] } },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(approvalRespond).toHaveBeenCalledExactlyOnceWith("rejected");
    expect(questionRespond).toHaveBeenCalledExactlyOnceWith({
      answers: [{ id: "target", selected: [], custom: "custom-one" }],
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "invalid-approval",
    });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "invalid-question",
    });
    finishNativeTurn(test);
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.completed" });
    await test.session.close();
  });

  it("serializes duplicate responses and settles an onCancel/response race once", async () => {
    const firstSettlement = deferred<undefined>();
    const racedSettlement = deferred<undefined>();
    const firstRespond = vi.fn<ModernApprovalDelivery["respond"]>(() => firstSettlement.promise);
    const racedRespond = vi.fn<ModernApprovalDelivery["respond"]>(() => racedSettlement.promise);
    const test = setup([], [], ["response-race-turn", "concurrent-response", "cancel-race"]);
    const outputs = lifecycleOutputs(test.session);
    beginAutonomousTurn(test);
    await nextEvent(outputs);
    await nextEvent(outputs);

    test.session.onDelivery(approvalDelivery("concurrent-event", firstRespond));
    await nextInteraction(outputs);
    const first = test.session.execute({
      type: "interaction.respond",
      interactionId: "concurrent-response" as never,
      response: { type: "approval", actionId: "allow-once" },
    });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "concurrent-response" as never,
        response: { type: "approval", actionId: "reject" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(firstRespond).toHaveBeenCalledExactlyOnceWith("allowed-once");
    firstSettlement.resolve(undefined);
    await expect(first).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "concurrent-response",
      reason: "responded",
    });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "concurrent-response" as never,
        response: { type: "approval", actionId: "allow-once" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    test.session.onCancel("concurrent-event");

    test.session.onDelivery(approvalDelivery("raced-event", racedRespond));
    await nextInteraction(outputs);
    const raced = test.session.execute({
      type: "interaction.respond",
      interactionId: "cancel-race" as never,
      response: { type: "approval", actionId: "reject" },
    });
    test.session.onCancel("raced-event");
    expect(await nextEvent(outputs)).toMatchObject({
      type: "interaction.closed",
      interactionId: "cancel-race",
      reason: "cancelled",
    });
    racedSettlement.resolve(undefined);
    await expect(raced).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(racedRespond).toHaveBeenCalledExactlyOnceWith("rejected");

    finishNativeTurn(test);
    expect(await nextEvent(outputs)).toMatchObject({
      type: "turn.completed",
      turnId: "response-race-turn",
    });
    await test.session.close();
  });

  it("allows configuration with a queued delivery but blocks new work without activating Native", async () => {
    const respond = vi.fn<ModernApprovalDelivery["respond"]>(async () => undefined);
    const test = setup([]);
    const outputs = lifecycleOutputs(test.session);
    test.session.onDelivery(approvalDelivery("queued-event", respond));

    await expect(
      test.session.execute({
        type: "turn.start",
        turnId: turnId("blocked-turn"),
        input: [{ type: "text", text: "go" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    await expect(
      test.session.execute({
        type: "model.select",
        model: MODEL_CATALOG.catalog.models[0]?.ref as never,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(await nextEvent(outputs)).toMatchObject({ type: "session.state.changed" });
    await expect(
      test.session.commands.execute({
        turnId: turnId("blocked-command"),
        commandId: "dsh.compact",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(test.remote.calls).toEqual([]);

    await test.session.close();
    expect(respond).not.toHaveBeenCalled();
    await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it.each(["native completion", "Session fault", "Session close"] as const)(
    "closes a pending Interaction once before %s terminal output",
    async (terminal) => {
      const respond = vi.fn<ModernApprovalDelivery["respond"]>(async () => undefined);
      const test = setup([], [], ["terminal-order-turn", "terminal-interaction"]);
      const outputs = lifecycleOutputs(test.session);
      beginAutonomousTurn(test);
      await nextEvent(outputs);
      await nextEvent(outputs);
      test.session.onDelivery(approvalDelivery("terminal-event", respond));
      await nextInteraction(outputs);

      let emitted: HostEvent[];
      if (terminal === "native completion") {
        finishNativeTurn(test);
        emitted = await eventsThrough(outputs, "turn.completed");
      } else if (terminal === "Session fault") {
        test.session.fault({
          code: "unavailable",
          message: "event transport was lost",
          retryable: true,
        });
        emitted = await eventsThrough(outputs, "session.faulted");
      } else {
        await test.session.close();
        emitted = await eventsThrough(outputs, "turn.completed");
      }

      expect(emitted.map(({ type }) => type)).toEqual(
        terminal === "Session fault"
          ? ["interaction.closed", "turn.completed", "session.faulted"]
          : ["interaction.closed", "turn.completed"],
      );
      expect(emitted.filter(({ type }) => type === "interaction.closed")).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        type: "interaction.closed",
        interactionId: "terminal-interaction",
        turnId: "terminal-order-turn",
        reason: "cancelled",
      });
      if (terminal === "Session fault") {
        await expect(test.session.close()).rejects.toThrow(
          "native execution stop was not confirmed before the Session fault",
        );
      } else {
        await test.session.close();
      }
      await expect(outputs.next()).resolves.toEqual({ done: true, value: undefined });
    },
  );

  it("rejects an invalid Model and an unknown Interaction ID", async () => {
    const test = setup([]);
    await expect(
      test.session.execute({
        type: "model.select",
        model: { id: "deepseek-harness-model-v2.invalid" as never },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest", retryable: false } });
    await expect(
      test.session.execute({
        type: "interaction.respond",
        interactionId: "interaction-1" as never,
        response: { type: "approval", actionId: "allow" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await test.session.close();
  });

  it("bounds attempt buffering even while its live feed is being consumed", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "bounded"),
    ];
    const test = setup(
      [],
      history,
      ["bounded-attempt"],
      5000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
      200,
    );
    const outputs = lifecycleOutputs(test.session);
    test.feed.push({
      type: "assistant-stream",
      frame: { type: "start", attemptId: "a", revision: 1, startedAfterSeq: 2, turn: 1, step: 1 },
    });
    for (let index = 0; index < 2; index += 1) {
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "chunk",
          attemptId: "a",
          revision: index + 2,
          index,
          time: 1,
          chunk: { type: "text-delta", index: 0, text: "hello" },
        },
      });
    }
    const emitted = await eventsThrough(outputs, "session.faulted");
    expect(emitted.at(-1)).toMatchObject({
      type: "session.faulted",
      error: { diagnostic: "limitExceeded" },
    });
    await expect(test.session.close()).rejects.toThrow("native execution stop was not confirmed");
  });

  it("streams attempts and cancels failed retry text before the successful message", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "retry this"),
    ];
    const test = setup(
      [],
      history,
      ["autonomous-retry"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    await Promise.resolve();

    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "unknown-attempt",
        revision: 5,
        index: 0,
        time: 1_001,
        chunk: { type: "text-delta", index: 0, text: "unknown ghost" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "unknown-attempt",
        revision: 6,
        index: 1,
        outcome: { kind: "abandoned" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "retired-agent-attempt",
        revision: 7,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "retired-agent-attempt",
        revision: 8,
        index: 0,
        time: 1_002,
        chunk: { type: "text-delta", index: 0, text: "retired ghost" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "attempt-failed",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "attempt-failed",
        revision: 2,
        index: 0,
        time: 1_003,
        chunk: { type: "text-delta", index: 0, text: "ghost" },
      },
    });
    test.feed.push(
      event(3, "assistant/attempt", {
        turn: 1,
        step: 1,
        stream: [{ type: "text-chunks", time0: 1_003, index: 0, dt: [], texts: ["ghost"] }],
      }),
    );
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "attempt-failed",
        revision: 3,
        index: 1,
        outcome: { kind: "committed", eventType: "assistant/attempt", seq: 3 },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "attempt-visible",
        revision: 4,
        startedAfterSeq: 3,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "attempt-visible",
        revision: 5,
        index: 0,
        time: 1_004,
        chunk: { type: "text-delta", index: 0, text: "done" },
      },
    });
    const emitted: HostEvent[] = [];
    while (
      !emitted.some(
        (entry) =>
          entry.type === "item.updated" &&
          entry.update.type === "text.append" &&
          entry.update.text === "done",
      )
    ) {
      emitted.push(await nextEvent(outputs));
    }
    expect(test.feed.seen.some((entry) => entry.type === "assistant/message")).toBe(false);
    test.feed.push(
      event(
        4,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-4",
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [{ type: "text-chunks", time0: 1_004, index: 0, dt: [], texts: ["done"] }],
          usage: { inputTokens: 2, outputTokens: 1 },
        },
        true,
      ),
    );
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "attempt-visible",
        revision: 6,
        index: 1,
        outcome: { kind: "committed", eventType: "assistant/message", seq: 4 },
      },
    });
    test.feed.push(event(5, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(6, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    while (!emitted.some(({ type }) => type === "turn.completed")) {
      emitted.push(await nextEvent(outputs));
    }
    expect(JSON.stringify(emitted)).not.toContain("unknown ghost");
    expect(emitted.filter(({ type }) => type === "item.started")).toHaveLength(3);
    const ui = new CodexTurnProjector({
      threadId: "stream-retry-thread",
      turnId: turnId("autonomous-retry"),
      cwd: "/fixture",
      startedAtMs: 1_000,
    });
    const wire = emitted.flatMap((entry) => {
      switch (entry.type) {
        case "turn.started":
        case "item.started":
        case "item.updated":
        case "item.completed":
        case "turn.completed":
          return ui.project(entry).messages;
        default:
          return [];
      }
    });
    expect(
      wire
        .filter(({ method }) => method === "item/completed")
        .map(({ params }) =>
          params && typeof params === "object" && !Array.isArray(params) ? params.item : undefined,
        ),
    ).toMatchObject([
      {
        type: "agentMessage",
        text: "retired ghost\n\n[生成尝试已取消 / Generation attempt cancelled]",
      },
      { type: "agentMessage", text: "ghost\n\n[生成尝试已取消 / Generation attempt cancelled]" },
      { type: "agentMessage", text: "done", phase: null },
      // The Host marks the reply that ends the succeeded Turn as its final answer.
      { type: "agentMessage", text: "done", phase: "final_answer" },
    ]);
    expect(emitted.filter(({ type }) => type === "item.completed")).toEqual([
      expect.objectContaining({
        snapshot: {
          item: expect.objectContaining({
            text: "retired ghost\n\n[生成尝试已取消 / Generation attempt cancelled]",
          }),
          outcome: { status: "cancelled" },
        },
      }),
      expect.objectContaining({
        snapshot: {
          item: expect.objectContaining({
            text: "ghost\n\n[生成尝试已取消 / Generation attempt cancelled]",
          }),
          outcome: { status: "cancelled" },
        },
      }),
      expect.objectContaining({
        snapshot: {
          item: expect.objectContaining({ text: "done" }),
          outcome: { status: "succeeded" },
        },
      }),
    ]);
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        update: { type: "text.append", text: "done" },
      }),
    );
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "turn.completed",
        outcome: expect.objectContaining({
          checkpoint: expect.objectContaining({ checkpointId: "v4-turn-end:6" }),
        }),
      }),
    );
    const snapshot = await test.session.readSnapshot();
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.value.turns[0]?.items.map(({ item }) => item)).toEqual([
        expect.objectContaining({ type: "agentMessage", text: "done" }),
      ]);
    }
    await test.session.close();
  });

  it("publishes buffered attempt chunks as soon as the correlated Host Turn is admitted", async () => {
    const receipt = deferred<ModernRemoteResult<unknown>>();
    const test = setup(
      [() => receipt.promise],
      [],
      ["stream-request"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    const started = test.session.execute({
      type: "turn.start",
      turnId: turnId("bound-stream"),
      input: [{ type: "text", text: "stream" }],
    });
    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(event(1, "step/start", { turn: 1, step: 1 }));
    test.feed.push(userMessage(2, "stream", "stream-request"));
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "pending-stream",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "pending-stream",
        revision: 2,
        index: 0,
        time: 1_003,
        chunk: { type: "text-delta", index: 0, text: "before settlement" },
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    receipt.resolve(accepted());
    await expect(started).resolves.toMatchObject({ ok: true });
    const emitted = await eventsThrough(outputs, "item.updated");
    expect(emitted).toEqual([
      { type: "turn.started", turnId: "bound-stream" },
      expect.objectContaining({ type: "item.started", turnId: "bound-stream" }),
      expect.objectContaining({
        type: "item.updated",
        turnId: "bound-stream",
        update: { type: "text.append", text: "before settlement" },
      }),
    ]);
    expect(test.feed.seen.some((entry) => entry.type === "assistant/message")).toBe(false);
    await test.session.close();
  });

  it("cancels a partial attempt when the replacement journal has no active assistant baseline", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "no baseline"),
    ];
    const replacement = new EventFeed();
    replacement.push({
      type: "snapshot",
      header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false },
      cursor: 2,
      records: history.map((entry) => ({ type: "event", event: entry })),
      hasMore: false,
      projections: { asOfSeq: 2, values: {} },
      assistantStream: { revision: 0 },
    } as never);
    const test = setup(
      [],
      history,
      ["lost-attempt"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [replacement],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "lost",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "lost",
        revision: 2,
        index: 0,
        time: 1_003,
        chunk: { type: "text-delta", index: 0, text: "partial" },
      },
    });
    const emitted = await eventsThrough(outputs, "item.updated");
    test.feed.finish();
    await vi.waitFor(() => expect(test.remote.streamCalls).toBe(1));
    replacement.push({ type: "event", event: event(3, "step/end", { turn: 1, step: 1 }) } as never);
    replacement.push({
      type: "event",
      event: event(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    } as never);
    emitted.push(...(await eventsThrough(outputs, "turn.completed")));
    expect(emitted.filter(({ type }) => type === "item.completed")).toEqual([
      expect.objectContaining({
        snapshot: {
          item: expect.objectContaining({
            text: "partial\n\n[生成尝试已取消 / Generation attempt cancelled]",
          }),
          outcome: { status: "cancelled" },
        },
      }),
    ]);
    expect(emitted.some(({ type }) => type === "session.faulted")).toBe(false);
    await test.session.close();
  });

  it.each([false, true])(
    "deduplicates a reconnected attempt when settlement is in the replacement snapshot: %s",
    async (settled) => {
      const history = [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, "reconnect"),
      ];
      const message = event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "reconnected-message",
            role: "assistant",
            content: [{ type: "text", text: "partial!" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [
            { type: "text-chunks", time0: 1_003, index: 0, dt: [1], texts: ["par", "tial"] },
          ],
        },
        true,
      );
      const replacement = new EventFeed();
      replacement.push({
        type: "snapshot",
        header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false },
        cursor: settled ? 3 : 2,
        records: [...history, ...(settled ? [message] : [])].map((entry) => ({
          type: "event",
          event: entry,
        })),
        hasMore: false,
        projections: { asOfSeq: settled ? 3 : 2, values: {} },
        assistantStream: {
          revision: 3,
          activeAttempt: {
            attemptId: "reconnected",
            startedAfterSeq: 2,
            turn: 1,
            step: 1,
            nextIndex: 2,
            stream: [
              { type: "text-chunks", time0: 1_003, index: 0, dt: [1], texts: ["par", "tial"] },
            ],
          },
        },
      } as never);
      const test = setup(
        [],
        history,
        ["reconnect-turn"],
        5_000,
        null,
        undefined,
        MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
        [replacement],
        DEEPSEEK_V4_PROFILE,
      );
      const outputs = lifecycleOutputs(test.session);
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "start",
          attemptId: "reconnected",
          revision: 1,
          startedAfterSeq: 2,
          turn: 1,
          step: 1,
        },
      });
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "chunk",
          attemptId: "reconnected",
          revision: 2,
          index: 0,
          time: 1_003,
          chunk: { type: "text-delta", index: 0, text: "par" },
        },
      });
      const emitted = await eventsThrough(outputs, "item.updated");
      expect(emitted.at(-1)).toMatchObject({ update: { text: "par" } });
      test.feed.finish();
      await vi.waitFor(() => expect(test.remote.streamCalls).toBe(1));
      if (!settled) {
        emitted.push(...(await eventsThrough(outputs, "item.updated")));
        expect(emitted.at(-1)).toMatchObject({ update: { text: "tial" } });
        replacement.push({ type: "event", event: message } as never);
      }
      replacement.push({
        type: "assistant-stream",
        frame: {
          type: "end",
          attemptId: "reconnected",
          revision: 4,
          index: 2,
          outcome: { kind: "committed", eventType: "assistant/message", seq: 3 },
        },
      });
      replacement.push({
        type: "event",
        event: event(4, "step/end", { turn: 1, step: 1 }),
      } as never);
      replacement.push({
        type: "event",
        event: event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      } as never);
      emitted.push(...(await eventsThrough(outputs, "turn.completed")));
      expect(emitted.filter(({ type }) => type === "item.started")).toHaveLength(1);
      expect(emitted.filter(({ type }) => type === "item.completed")).toEqual([
        expect.objectContaining({
          snapshot: {
            item: expect.objectContaining({ text: "partial!" }),
            outcome: { status: "succeeded" },
          },
        }),
      ]);
      expect(
        emitted
          .flatMap((entry) =>
            entry.type === "item.updated" && entry.update.type === "text.append"
              ? [entry.update.text]
              : [],
          )
          .join(""),
      ).toBe("partial!");
      expect(emitted.some(({ type }) => type === "session.faulted")).toBe(false);
      await test.session.close();
    },
  );

  it.each([1, 2])(
    "recovers across %s failed attempts and a successful same-step retry when stream end frames were lost",
    async (failures) => {
      const history = [
        event(0, "turn/start", { turn: 1 }),
        event(1, "step/start", { turn: 1, step: 1 }),
        userMessage(2, "retry while offline"),
      ];
      const settled = Array.from({ length: failures }, (_, index) =>
        event(3 + index, "assistant/attempt", { turn: 1, step: 1, stream: [] }),
      );
      const messageSeq = 3 + failures;
      settled.push(
        event(
          messageSeq,
          "assistant/message",
          {
            turn: 1,
            step: 1,
            message: {
              id: "retry-message",
              role: "assistant",
              content: [{ type: "text", text: "retry succeeded" }],
              source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
            },
            stream: [],
          },
          true,
        ),
      );
      settled.push(event(messageSeq + 1, "step/end", { turn: 1, step: 1 }));
      settled.push(event(messageSeq + 2, "turn/end", { turn: 1, reason: { kind: "completed" } }));
      const replacement = new EventFeed();
      replacement.push({
        type: "snapshot",
        header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false },
        cursor: messageSeq + 2,
        records: [...history, ...settled].map((entry) => ({ type: "event", event: entry })),
        hasMore: false,
        projections: { asOfSeq: messageSeq + 2, values: {} },
        assistantStream: { revision: 0 },
      } as never);
      const test = setup(
        [],
        history,
        ["offline-retry"],
        5_000,
        null,
        undefined,
        MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
        [replacement],
        DEEPSEEK_V4_PROFILE,
      );
      const outputs = lifecycleOutputs(test.session);
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "start",
          attemptId: "old-failed-attempt",
          revision: 1,
          startedAfterSeq: 2,
          turn: 1,
          step: 1,
        },
      });
      test.feed.push({
        type: "assistant-stream",
        frame: {
          type: "chunk",
          attemptId: "old-failed-attempt",
          revision: 2,
          index: 0,
          time: 1_003,
          chunk: { type: "text-delta", index: 0, text: "failed partial" },
        },
      });
      const emitted = await eventsThrough(outputs, "item.updated");
      test.feed.finish();
      emitted.push(...(await eventsThrough(outputs, "turn.completed")));
      expect(emitted.at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
      expect(emitted.some(({ type }) => type === "session.faulted")).toBe(false);
      expect(
        emitted.flatMap((entry) => (entry.type === "item.completed" ? [entry.snapshot] : [])),
      ).toEqual([
        {
          item: expect.objectContaining({
            text: "failed partial\n\n[生成尝试已取消 / Generation attempt cancelled]",
          }),
          outcome: { status: "cancelled" },
        },
        {
          item: expect.objectContaining({ text: "retry succeeded" }),
          outcome: { status: "succeeded" },
        },
      ]);
      const snapshot = await test.session.readSnapshot();
      expect(snapshot.ok).toBe(true);
      if (snapshot.ok)
        expect(snapshot.value.turns[0]?.items).toEqual([
          {
            item: expect.objectContaining({ text: "retry succeeded" }),
            outcome: { status: "succeeded" },
          },
        ]);
      await test.session.close();
    },
  );

  it("cancels an abandoned attempt and preserves a revised final message without prefix pollution", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "retry"),
    ];
    const test = setup(
      [],
      history,
      ["abandoned-turn"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "abandoned",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "abandoned",
        revision: 2,
        index: 0,
        time: 1_003,
        chunk: { type: "text-delta", index: 0, text: "discarded" },
      },
    });
    const emitted = await eventsThrough(outputs, "item.updated");
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "abandoned",
        revision: 3,
        index: 1,
        outcome: { kind: "abandoned" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "revised",
        revision: 4,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "revised",
        revision: 5,
        index: 0,
        time: 1_004,
        chunk: { type: "text-delta", index: 0, text: "provisional" },
      },
    });
    while (
      !emitted.some(
        (entry) =>
          entry.type === "item.updated" &&
          entry.update.type === "text.append" &&
          entry.update.text === "provisional",
      )
    ) {
      emitted.push(await nextEvent(outputs));
    }
    test.feed.push(
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "revised-message",
            role: "assistant",
            content: [{ type: "text", text: "authoritative" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [{ type: "text-chunks", time0: 1_004, index: 0, dt: [], texts: ["provisional"] }],
        },
        true,
      ),
    );
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "revised",
        revision: 6,
        index: 1,
        outcome: { kind: "committed", eventType: "assistant/message", seq: 3 },
      },
    });
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    emitted.push(...(await eventsThrough(outputs, "turn.completed")));
    const completed = emitted.flatMap((entry) =>
      entry.type === "item.completed" ? [entry.snapshot] : [],
    );
    expect(completed).toEqual([
      {
        item: expect.objectContaining({
          text: "discarded\n\n[生成尝试已取消 / Generation attempt cancelled]",
        }),
        outcome: { status: "cancelled" },
      },
      {
        item: expect.objectContaining({
          text: "provisional\n\n[生成尝试已取消 / Generation attempt cancelled]",
        }),
        outcome: { status: "cancelled" },
      },
      {
        item: expect.objectContaining({ text: "authoritative" }),
        outcome: { status: "succeeded" },
      },
    ]);
    expect(new Set(completed.map(({ item }) => item.itemId)).size).toBe(3);
    expect(
      emitted.filter(
        (entry) =>
          entry.type === "item.updated" &&
          entry.update.type === "text.append" &&
          entry.update.text === "\n\n[生成尝试已取消 / Generation attempt cancelled]",
      ),
    ).toHaveLength(2);
    expect(emitted.some(({ type }) => type === "session.faulted")).toBe(false);
    await test.session.close();
  });

  it("reopens journal state after a known attempt index gap", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "recover stream"),
    ];
    const replacement = new EventFeed();
    replacement.push({
      type: "snapshot",
      header: { version: 4, id: SESSION_ID, createdAt: 1, isSeeded: false },
      cursor: 2,
      records: history.map((entry) => ({ type: "event", event: entry })),
      hasMore: false,
      projections: { asOfSeq: 2, values: {} },
      assistantStream: { revision: 0 },
    } as never);
    const test = setup(
      [],
      history,
      ["desync-recovery"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [replacement],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.autonomous.started" });
    expect(await nextEvent(outputs)).toMatchObject({ type: "turn.started" });

    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "gapped-attempt",
        revision: 1,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "gapped-attempt",
        revision: 2,
        index: 1,
        time: 1_003,
        chunk: { type: "text-delta", index: 0, text: "missed zero" },
      },
    });
    await vi.waitFor(() => expect(test.remote.streamCalls).toBe(1));

    replacement.push({
      type: "event",
      event: event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-3",
            role: "assistant",
            content: [{ type: "text", text: "recovered" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [],
          usage: { inputTokens: 2, outputTokens: 1 },
        },
        true,
      ),
    } as never);
    replacement.push({
      type: "event",
      event: event(4, "step/end", { turn: 1, step: 1 }),
    } as never);
    replacement.push({
      type: "event",
      event: event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    } as never);

    const emitted = await eventsThrough(outputs, "turn.completed");
    expect(JSON.stringify(emitted)).not.toContain("missed zero");
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        update: { type: "text.append", text: "recovered" },
      }),
    );
    await test.session.close();
  });

  it("accepts an end frame when its settlement was already in the opening snapshot", async () => {
    const history = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "resume this"),
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-3",
            role: "assistant",
            content: [{ type: "text", text: "settled" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [{ type: "text-chunks", time0: 1_003, index: 0, dt: [], texts: ["settled"] }],
          usage: { inputTokens: 2, outputTokens: 1 },
        },
        true,
      ),
    ];
    const test = setup(
      [],
      history,
      ["opening-settlement"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs = lifecycleOutputs(test.session);
    await Promise.resolve();
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "start",
        attemptId: "opening-attempt",
        revision: 4,
        startedAfterSeq: 2,
        turn: 1,
        step: 1,
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "opening-attempt",
        revision: 4,
        index: 0,
        time: 1_003,
        chunk: { type: "text-delta", index: 0, text: "settled" },
      },
    });
    test.feed.push({
      type: "assistant-stream",
      frame: {
        type: "end",
        attemptId: "opening-attempt",
        revision: 5,
        index: 1,
        outcome: { kind: "committed", eventType: "assistant/message", seq: 3 },
      },
    });
    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    const emitted: HostEvent[] = [];
    while (!emitted.some(({ type }) => type === "turn.completed")) {
      emitted.push(await nextEvent(outputs));
    }
    expect(emitted).not.toContainEqual(expect.objectContaining({ type: "session.faulted" }));
    expect(
      emitted.filter(
        (output) =>
          output.type === "item.updated" &&
          output.update.type === "text.append" &&
          output.update.text === "settled",
      ),
    ).toHaveLength(1);
    await test.session.close();
  });
});

describe("DeepSeek Harness timed user questions", () => {
  const QUESTIONS = [{ id: "pick", question: "Which?", options: [{ label: "A" }, { label: "B" }] }];
  const PENDING = { pending: true, callId: "call-ask", message: "No answer batch arrived." };
  const ANSWER = { answers: [{ id: "pick", selected: ["B"] }] };
  type Wait = ModernQuestionDelivery["request"]["wait"] | null;

  function askResult(
    seq: number,
    payload: unknown,
    options: { failed?: boolean; callId?: string } = {},
  ): ModernJournalEvent {
    const callId = options.callId ?? "call-ask";
    return event(
      seq,
      "tool/result",
      {
        turn: 1,
        step: 1,
        ...(options.failed ? { error: { name: "UserQuestionError", code: "ASK_ABORTED" } } : {}),
        message: {
          id: `result-${seq}`,
          role: "tool",
          toolCallId: callId,
          isError: options.failed === true,
          source: { kind: "tool", callId },
          content: [
            { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
          ],
        },
      },
      true,
    );
  }

  /** A Host-bound V4 Turn whose `ask_user_question` call (seq 3-4) is shown as `question-1`. */
  async function openTimedQuestion(
    handlers: CallHandler[] = [],
    wait: Wait = { callId: "call-ask", timed: true },
  ) {
    const respond = vi.fn<ModernQuestionDelivery["respond"]>(async () => undefined);
    const reject = vi.fn<ModernQuestionDelivery["reject"]>(async () => undefined);
    const test = setup(
      [() => accepted(), ...handlers],
      [],
      ["request-1", "question-1"],
      5_000,
      null,
      undefined,
      undefined,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs: HarnessOutput[] = [];
    void (async () => {
      for await (const output of test.session.outputs) outputs.push(output);
    })();
    const events = (): HostEvent[] =>
      outputs.flatMap((output) => (output.kind === "event" ? [output.event] : []));
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("timed-turn"),
      input: [{ type: "text", text: "ask" }],
    });
    const request = { questions: QUESTIONS, ...(wait ? { wait } : {}) };
    for (const entry of [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "ask", "request-1"),
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-3",
            role: "assistant",
            content: [
              { type: "tool-call", id: "call-ask", name: "ask_user_question", arguments: "{}" },
            ],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [],
        },
        true,
      ),
      event(4, "tool/call", {
        turn: 1,
        step: 1,
        callId: "call-ask",
        name: "ask_user_question",
        arguments: "{}",
      }),
    ]) {
      test.feed.push(entry);
    }
    await vi.waitFor(() => expect(events().some(({ type }) => type === "item.started")).toBe(true));
    test.session.onDelivery(questionDelivery("event-timed", request, respond, reject));
    await vi.waitFor(() => expect(outputs.some(({ kind }) => kind === "interaction")).toBe(true));
    return {
      test,
      respond,
      reject,
      events,
      closed: () => events().filter(({ type }) => type === "interaction.closed"),
      answerCalls: () =>
        test.remote.calls.filter(({ endpoint }) => endpoint === "userQuestions/answer"),
      /** Wait until the native result at `seq` has been projected. */
      settled: async () =>
        vi.waitFor(() => expect(events().some(({ type }) => type === "item.completed")).toBe(true)),
      answer: (answers: Record<string, string[]>, cancelled = false) =>
        test.session.execute({
          type: "interaction.respond",
          interactionId: "question-1" as never,
          response: { type: "question", answers, ...(cancelled ? { cancelled: true } : {}) },
        }),
      endTurn: async (seq: number, step = 1) => {
        test.feed.push(event(seq, "step/end", { turn: 1, step }));
        test.feed.push(event(seq + 1, "turn/end", { turn: 1, reason: { kind: "completed" } }));
        await vi.waitFor(() =>
          expect(events().some(({ type }) => type === "turn.completed")).toBe(true),
        );
      },
    };
  }

  it("answers a continued question through the native late-answer Remote within its Turn", async () => {
    const q = await openTimedQuestion([() => ({ ok: true, value: true })]);
    q.test.session.onCancel("event-timed");
    q.test.feed.push(askResult(5, PENDING));
    await q.settled();
    expect(q.closed()).toEqual([]);
    q.test.feed.push(event(6, "step/end", { turn: 1, step: 1 }));
    q.test.feed.push(event(7, "step/start", { turn: 1, step: 2 }));

    await expect(q.answer({ pick: ["B"] })).resolves.toEqual({
      ok: true,
      value: { accepted: true },
    });
    expect(q.respond).not.toHaveBeenCalled();
    expect(q.answerCalls().map(({ args }) => args)).toEqual([
      { agentId: SESSION_ID, callId: "call-ask", answer: ANSWER },
    ]);
    await vi.waitFor(() =>
      expect(q.closed()).toEqual([
        {
          type: "interaction.closed",
          interactionId: "question-1",
          turnId: "timed-turn",
          reason: "responded",
        },
      ]),
    );

    // DSH steers the reply as a sourced user message; it is not Host user input.
    const reply = {
      id: "reply-1",
      role: "user",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            kind: "answer_to_pending_question",
            tool: "ask_user_question",
            callId: "call-ask",
            questions: QUESTIONS,
            answers: ANSWER.answers,
          }),
        },
      ],
      source: { kind: "user-question-reply", callId: "call-ask", outcome: "answered" },
    };
    q.test.feed.push(
      event(8, "agent/inbox/spliced", { target: "next-step", start: 0, inserted: [reply] }),
    );
    q.test.feed.push(event(9, "user/message", reply, true));
    q.test.feed.push(
      event(
        10,
        "assistant/message",
        {
          turn: 1,
          step: 2,
          message: {
            id: "assistant-10",
            role: "assistant",
            content: [{ type: "text", text: "Using B" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [],
        },
        true,
      ),
    );
    await q.endTurn(11, 2);
    expect(q.events().some(({ type }) => type === "turn.autonomous.started")).toBe(false);
    const snapshot = await q.test.session.readSnapshot();
    expect(snapshot.ok && snapshot.value.turns.map(({ input }) => input)).toEqual([
      [{ type: "text", text: "ask" }],
    ]);
    await q.test.session.close();
  });

  it.each([
    {
      name: "skipping writes no native reply",
      handlers: [] as CallHandler[],
      cancelled: true,
      result: { ok: true, value: { accepted: true } },
      reason: "cancelled",
      calls: 0,
    },
    {
      name: "a declined reply is superseded",
      handlers: [() => ({ ok: true, value: false })] as CallHandler[],
      cancelled: false,
      result: { ok: false, error: expect.objectContaining({ code: "invalidState" }) },
      reason: "superseded",
      calls: 1,
    },
    {
      name: "a rejected reply is superseded",
      handlers: [
        () => ({
          ok: false,
          error: { code: "gateway/internal", message: "a reply is already queued", details: {} },
        }),
      ] as CallHandler[],
      cancelled: false,
      result: { ok: false, error: expect.objectContaining({ code: "nativeFailure" }) },
      reason: "superseded",
      calls: 1,
    },
  ])("closes a continued question when $name", async (scenario) => {
    const q = await openTimedQuestion(scenario.handlers);
    q.test.feed.push(askResult(5, PENDING));
    await q.settled();
    await expect(
      q.answer(scenario.cancelled ? {} : { pick: ["A"] }, scenario.cancelled),
    ).resolves.toEqual(scenario.result);
    expect(q.answerCalls()).toHaveLength(scenario.calls);
    await vi.waitFor(() =>
      expect(q.closed().map((closed) => (closed as { reason: string }).reason)).toEqual([
        scenario.reason,
      ]),
    );
    await q.endTurn(6);
    await q.test.session.close();
  });

  it("keeps a continued question open after a transport failure", async () => {
    const q = await openTimedQuestion([() => Promise.reject(new Error("socket closed"))]);
    q.test.feed.push(askResult(5, PENDING));
    await q.settled();
    await expect(q.answer({ pick: ["A"] })).resolves.toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(q.closed()).toEqual([]);
    await q.endTurn(6);
    expect(q.closed().map((closed) => (closed as { reason: string }).reason)).toEqual(["expired"]);
    await q.test.session.close();
  });

  it("expires an unanswered continued question before its Host Turn completes", async () => {
    const q = await openTimedQuestion();
    q.test.session.onCancel("event-timed");
    q.test.feed.push(askResult(5, PENDING));
    await q.endTurn(6);
    const types = q.events().map(({ type }) => type);
    expect(types.indexOf("interaction.closed")).toBeLessThan(types.indexOf("turn.completed"));
    expect(q.closed()).toMatchObject([{ reason: "expired" }]);
    expect(q.reject).not.toHaveBeenCalled();
    await expect(q.answer({ pick: ["A"] })).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(q.answerCalls()).toEqual([]);
    await q.test.session.close();
  });

  /** Let pending session work run, then report whether `answer` has settled. */
  async function isSettled(answer: Promise<unknown>): Promise<boolean> {
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    return settled;
  }

  const INVALID_STATE = { ok: false, error: expect.objectContaining({ code: "invalidState" }) };

  it.each([
    {
      name: "the pending result",
      payload: PENDING as unknown,
      failed: false,
      result: { ok: true, value: { accepted: true } } as unknown,
      reason: "responded",
      deliveries: 1,
    },
    {
      name: "an answer from another Client",
      payload: ANSWER as unknown,
      failed: false,
      result: INVALID_STATE as unknown,
      reason: "superseded",
      deliveries: 0,
    },
    {
      name: "a cancelled ask",
      payload: "aborted" as unknown,
      failed: true,
      result: INVALID_STATE as unknown,
      reason: "cancelled",
      deliveries: 0,
    },
  ])("holds an answer given after release until DSH records $name", async (scenario) => {
    const q = await openTimedQuestion([() => ({ ok: true, value: true })]);
    q.test.session.onCancel("event-timed");
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    expect(q.closed()).toEqual([]);
    q.test.feed.push(askResult(5, scenario.payload, { failed: scenario.failed }));
    await expect(answered).resolves.toEqual(scenario.result);
    expect(q.respond).not.toHaveBeenCalled();
    expect(q.answerCalls().map(({ args }) => args)).toEqual(
      scenario.deliveries ? [{ agentId: SESSION_ID, callId: "call-ask", answer: ANSWER }] : [],
    );
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: scenario.reason }]));
    await q.endTurn(6);
    await q.test.session.close();
  });

  it.each([
    ["re-sends an in-time answer DSH dropped after releasing the wait", PENDING, 1],
    ["keeps an in-time answer DSH accepted", ANSWER, 0],
  ] as const)("%s", async (_label, payload, deliveries) => {
    const q = await openTimedQuestion([() => ({ ok: true, value: true })]);
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    expect(q.respond).toHaveBeenCalledWith(ANSWER);
    expect(q.closed()).toEqual([]);
    q.test.feed.push(askResult(5, payload));
    await expect(answered).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(q.answerCalls()).toHaveLength(deliveries);
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: "responded" }]));
    await q.endTurn(6);
    await q.test.session.close();
  });

  it("cancels an in-time answer whose ask DSH settled as failed", async () => {
    const q = await openTimedQuestion();
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    expect(q.respond).toHaveBeenCalledWith(ANSWER);
    // A Turn cancellation can abort the ask before the model receives the answer.
    q.test.feed.push(askResult(5, "aborted", { failed: true }));
    await expect(answered).resolves.toEqual(INVALID_STATE);
    expect(q.answerCalls()).toEqual([]);
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: "cancelled" }]));
    await q.endTurn(6);
    await q.test.session.close();
  });

  it.each([
    {
      name: "declines",
      handler: (() => ({ ok: true, value: false })) as CallHandler,
      code: "invalidState",
    },
    {
      name: "rejects",
      handler: (() => ({
        ok: false,
        error: { code: "gateway/internal", message: "a reply is already queued", details: {} },
      })) as CallHandler,
      code: "nativeFailure",
    },
  ])("reports an in-time answer whose re-send DSH $name", async (scenario) => {
    const q = await openTimedQuestion([scenario.handler]);
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    q.test.feed.push(askResult(5, PENDING));
    await expect(answered).resolves.toMatchObject({ ok: false, error: { code: scenario.code } });
    expect(q.answerCalls()).toHaveLength(1);
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: "superseded" }]));
    await q.endTurn(6);
    await q.test.session.close();
  });

  it("keeps a question answerable when its held answer is lost in transport", async () => {
    const q = await openTimedQuestion([
      () => Promise.reject(new Error("socket closed")),
      () => ({ ok: true, value: true }),
    ]);
    q.test.session.onCancel("event-timed");
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    q.test.feed.push(askResult(5, PENDING));
    await expect(answered).resolves.toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(q.closed()).toEqual([]);
    await expect(q.answer({ pick: ["B"] })).resolves.toEqual({
      ok: true,
      value: { accepted: true },
    });
    expect(q.answerCalls()).toHaveLength(2);
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: "responded" }]));
    await q.endTurn(6);
    await q.test.session.close();
  });

  it("stops holding an answer when the Session faults first", async () => {
    const q = await openTimedQuestion();
    q.test.session.onCancel("event-timed");
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    // A step cannot end while its ask has no recorded result.
    q.test.feed.push(event(5, "step/end", { turn: 1, step: 1 }));
    await expect(answered).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    expect(q.answerCalls()).toEqual([]);
    await q.test.session.close().catch(() => undefined);
  });

  it("stops holding an answer when the Session closes", async () => {
    const q = await openTimedQuestion();
    const answered = q.answer({ pick: ["B"] });
    expect(await isSettled(answered)).toBe(false);
    const endNativeTurn = q.test.remote.onUnscriptedCancel;
    q.test.remote.onUnscriptedCancel = () => {
      // Native cancellation aborts the ask before it ends the Turn.
      q.test.feed.push(askResult(5, "aborted", { failed: true }));
      endNativeTurn?.();
    };
    await q.test.session.close();
    await expect(answered).resolves.toEqual(INVALID_STATE);
    expect(q.answerCalls()).toEqual([]);
  });

  it.each([
    ["superseded", ANSWER, false],
    ["cancelled", "aborted", true],
  ] as const)(
    "closes a released question as %s when DSH settles its call another way",
    async (reason, payload, failed) => {
      const q = await openTimedQuestion();
      q.test.session.onCancel("event-timed");
      q.test.feed.push(askResult(5, payload, { failed }));
      await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason }]));
      await q.endTurn(6);
      expect(q.answerCalls()).toEqual([]);
      await q.test.session.close();
    },
  );

  it("forgets an in-time answer whose delivery failed", async () => {
    const q = await openTimedQuestion();
    q.respond.mockRejectedValueOnce(new Error("socket closed"));
    await expect(q.answer({ pick: ["B"] })).resolves.toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    q.test.session.onCancel("event-timed");
    q.test.feed.push(askResult(5, PENDING));
    await q.settled();
    expect(q.answerCalls()).toEqual([]);
    await q.endTurn(6);
    expect(q.closed()).toMatchObject([{ reason: "expired" }]);
    await q.test.session.close();
  });

  it("faults the Session when the late-answer receipt is not a boolean", async () => {
    const q = await openTimedQuestion([() => ({ ok: true, value: { accepted: true } })]);
    q.test.feed.push(askResult(5, PENDING));
    await q.settled();
    await expect(q.answer({ pick: ["A"] })).resolves.toMatchObject({
      ok: false,
      error: {
        code: "protocolError",
        message: "DeepSeek Harness userQuestions/answer returned an invalid receipt",
      },
    });
    await vi.waitFor(() =>
      expect(q.events().some(({ type }) => type === "session.faulted")).toBe(true),
    );
    await q.test.session.close().catch(() => undefined);
  });

  it.each([
    ["an indefinite wait", { callId: "call-ask" }],
    ["no wait", null],
  ] as const)("still closes a cancelled question with %s immediately", async (_label, wait) => {
    const q = await openTimedQuestion([], wait);
    q.test.session.onCancel("event-timed");
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: "cancelled" }]));
    q.test.feed.push(askResult(5, PENDING));
    await q.endTurn(6);
    expect(q.closed()).toHaveLength(1);
    expect(q.answerCalls()).toEqual([]);
    await q.test.session.close();
  });

  /** A V4 PTC Turn whose `run_code` (call-1) dispatches `ask_user_question` as `question-1`. */
  async function openPtcQuestion(handlers: CallHandler[] = []) {
    const test = setup(
      [() => accepted(), ...handlers],
      [],
      ["request-1", "question-1"],
      5_000,
      null,
      undefined,
      undefined,
      [],
      DEEPSEEK_V4_PROFILE,
    );
    const outputs: HarnessOutput[] = [];
    void (async () => {
      for await (const output of test.session.outputs) outputs.push(output);
    })();
    const events = (): HostEvent[] =>
      outputs.flatMap((output) => (output.kind === "event" ? [output.event] : []));
    await test.session.execute({
      type: "turn.start",
      turnId: turnId("ptc-question"),
      input: [{ type: "text", text: "ask" }],
    });
    const dispatch = {
      rootCallId: "call-1",
      parentCallId: "call-1",
      subCallId: "call-1:ptc:1",
      name: "ask_user_question",
      arguments: { questions: [{ id: "pick", question: "Which?" }] },
    };
    for (const entry of [
      event(0, "turn/start", { turn: 1 }),
      event(1, "step/start", { turn: 1, step: 1 }),
      userMessage(2, "ask", "request-1"),
      event(
        3,
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: {
            id: "assistant-3",
            role: "assistant",
            content: [{ type: "tool-call", id: "call-1", name: "run_code", arguments: "{}" }],
            source: { kind: "model", provider: "deepseek", model: "deepseek-v4" },
          },
          stream: [],
        },
        true,
      ),
      event(4, "tool/call", {
        turn: 1,
        step: 1,
        callId: "call-1",
        name: "run_code",
        arguments: "{}",
      }),
      event(5, "tool/ptc-dispatch-start", dispatch),
    ]) {
      test.feed.push(entry);
    }
    await vi.waitFor(() => expect(events().some(({ type }) => type === "item.started")).toBe(true));
    test.session.onDelivery(
      questionDelivery(
        "event-ptc",
        {
          questions: [{ id: "pick", question: "Which?" }],
          wait: { callId: "call-1:ptc:1", timed: true },
        },
        vi.fn(async () => undefined),
        vi.fn(async () => undefined),
      ),
    );
    await vi.waitFor(() => expect(outputs.some(({ kind }) => kind === "interaction")).toBe(true));
    test.session.onCancel("event-ptc");
    return {
      test,
      events,
      closed: () => events().filter(({ type }) => type === "interaction.closed"),
      settle: async (settled: Record<string, unknown>) => {
        test.feed.push(event(6, "tool/ptc-dispatch", { ...dispatch, ...settled }));
        await vi.waitFor(() =>
          expect(events().some(({ type }) => type === "item.completed")).toBe(true),
        );
      },
      endTurn: async () => {
        test.feed.push(
          event(
            7,
            "tool/result",
            {
              turn: 1,
              step: 1,
              message: {
                id: "result-7",
                role: "tool",
                toolCallId: "call-1",
                isError: false,
                source: { kind: "tool", callId: "call-1" },
                content: [{ type: "text", text: "asked" }],
              },
            },
            true,
          ),
        );
        test.feed.push(event(8, "step/end", { turn: 1, step: 1 }));
        test.feed.push(event(9, "turn/end", { turn: 1, reason: { kind: "completed" } }));
        await vi.waitFor(() =>
          expect(events().some(({ type }) => type === "turn.completed")).toBe(true),
        );
      },
    };
  }

  it("answers a PTC sub-call question that DSH recorded as pending", async () => {
    const q = await openPtcQuestion([() => ({ ok: true, value: true })]);
    await q.settle({
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ ...PENDING, callId: "call-1:ptc:1" }) }],
    });
    await expect(
      q.test.session.execute({
        type: "interaction.respond",
        interactionId: "question-1" as never,
        response: { type: "question", answers: { pick: ["Later"] } },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(q.test.remote.calls.at(-1)).toMatchObject({
      endpoint: "userQuestions/answer",
      args: {
        agentId: SESSION_ID,
        callId: "call-1:ptc:1",
        answer: { answers: [{ id: "pick", selected: [], custom: "Later" }] },
      },
    });
    await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason: "responded" }]));
    await q.endTurn();
    await q.test.session.close();
  });

  it.each([
    ["cancelled", { isError: true, content: [{ type: "text", text: "Error: aborted" }] }],
    ["superseded", { isError: false, content: [{ type: "text", text: '{"answers":[]}' }] }],
    ["superseded", { isError: false, content: [] }],
  ] as const)(
    "closes a PTC question as %s when its dispatch settles it",
    async (reason, settled) => {
      const q = await openPtcQuestion();
      await q.settle(settled);
      await vi.waitFor(() => expect(q.closed()).toMatchObject([{ reason }]));
      await q.endTurn();
      await q.test.session.close();
    },
  );
});

describe("ModernHarnessSession native confirmedSteer", () => {
  async function startActiveTurn(
    extraHandlers: CallHandler[] = [],
    steerConfirmationTimeoutMs = 200,
  ) {
    const test = setup(
      [() => ({ ok: true, value: { accepted: true } }), ...extraHandlers],
      [],
      ["req-start", "req-steer-1", "req-steer-2"],
      5_000,
      null,
      undefined,
      MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      [],
      DEEPSEEK_V4_PROFILE,
      undefined,
      undefined,
      steerConfirmationTimeoutMs,
    );
    const iterator = lifecycleOutputs(test.session);
    const activeTurnId = turnId("turn-1");
    expect(test.session.capabilities.confirmedSteer).toBe("text");
    expect(test.session.capabilities.steer).toBe(false);
    expect((await test.session.readCapabilities()).steer).toBe(false);

    const started = await test.session.execute({
      type: "turn.start",
      turnId: activeTurnId,
      input: [{ type: "text", text: "initial task" }],
    });
    expect(started).toEqual({ ok: true, value: { turnId: activeTurnId } });

    test.feed.push(event(0, "turn/start", { turn: 1 }));
    test.feed.push(userMessage(1, "initial task", "req-start"));
    test.feed.push(event(2, "step/start", { turn: 1, step: 1 }));
    test.feed.push(requestHeader(3));

    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "turn.started",
      turnId: activeTurnId,
    });
    expect(test.session.capabilities.steer).toBe(true);
    expect((await test.session.readCapabilities()).steer).toBe(true);

    return { test, iterator, activeTurnId };
  }

  it("sends mode=steer and confirms only after a matching durable user/message arrives in the same nativeTurn", async () => {
    const { test, iterator, activeTurnId } = await startActiveTurn([
      () => ({ ok: true, value: { accepted: true } }),
    ]);

    let settled = false;
    const steerPromise = test.session
      .execute({
        type: "turn.steer",
        turnId: activeTurnId,
        input: [{ type: "text", text: "focus on error handling" }],
      })
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() => expect(test.remote.calls).toHaveLength(2));
    expect(test.remote.calls[1]).toMatchObject({
      endpoint: "session/prompt",
      args: {
        request: {
          requestId: "req-steer-1",
          sessionId: SESSION_ID,
          mode: "steer",
          content: [{ type: "text", text: "focus on error handling" }],
        },
      },
    });

    // RPC ack alone only means gateway admission; steer must stay pending until durable echo.
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    test.feed.push(userMessage(4, "focus on error handling", "req-steer-1"));
    await expect(steerPromise).resolves.toEqual({ ok: true, value: { accepted: true } });

    test.feed.push(finalAssistantMessage(5, 1, "done", "checked"));
    test.feed.push(event(6, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(7, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    let completed = false;
    while (!completed) {
      const ev = await nextEvent(iterator);
      if (ev.type === "turn.completed") completed = true;
    }
    expect(test.session.capabilities.steer).toBe(false);
    await test.session.close();
  });

  it("confirms steer even when the durable user/message arrives before the RPC ack resolves", async () => {
    let resolveRpc!: (result: ModernRemoteResult<unknown>) => void;
    const { test, activeTurnId } = await startActiveTurn([
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
    ]);

    const steerPromise = test.session.execute({
      type: "turn.steer",
      turnId: activeTurnId,
      input: [{ type: "text", text: "early echo" }],
    });

    await vi.waitFor(() => expect(test.remote.calls).toHaveLength(2));
    test.feed.push(userMessage(4, "early echo", "req-steer-1"));
    resolveRpc({ ok: true, value: { accepted: true } });

    await expect(steerPromise).resolves.toEqual({ ok: true, value: { accepted: true } });
    await test.session.close();
  });

  it("refuses before RPC submission for images, empty text, wrong turnId, compaction, pending interactions, or gateway rejection", async () => {
    const { test, activeTurnId } = await startActiveTurn([
      () => ({
        ok: false,
        error: { code: "INVALID_STATE", message: "steer refused by gateway" },
      }),
    ]);

    await expect(
      test.session.execute({
        type: "turn.steer",
        turnId: activeTurnId,
        input: [{ type: "text", text: "with image" }],
        imagePaths: ["/tmp/screenshot.png"],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });

    await expect(
      test.session.execute({
        type: "turn.steer",
        turnId: activeTurnId,
        input: [{ type: "text", text: "   " }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });

    await expect(
      test.session.execute({
        type: "turn.steer",
        turnId: turnId("other-turn"),
        input: [{ type: "text", text: "wrong turn" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });

    // Compaction disables steer capability and refuses pre-submission.
    test.feed.push(event(4, "compaction/start", { turn: 1, compactionId: "cmp-1" }));
    await vi.waitFor(() => expect(test.session.capabilities.steer).toBe(false));
    await expect(
      test.session.execute({
        type: "turn.steer",
        turnId: activeTurnId,
        input: [{ type: "text", text: "during compaction" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    test.feed.push(event(5, "compaction/end", { turn: 1, compactionId: "cmp-1" }));
    await vi.waitFor(() => expect(test.session.capabilities.steer).toBe(true));

    // Pending interaction disables steer capability and refuses pre-submission.
    test.session.onDelivery(
      questionDelivery(
        "event-steer-block",
        {
          questions: [{ id: "q1", question: "Proceed?" }],
        },
        vi.fn(async () => undefined),
        vi.fn(async () => undefined),
      ),
    );
    await vi.waitFor(() => expect(test.session.capabilities.steer).toBe(false));
    await expect(
      test.session.execute({
        type: "turn.steer",
        turnId: activeTurnId,
        input: [{ type: "text", text: "during interaction" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    test.session.onCancel("event-steer-block");
    await vi.waitFor(() => expect(test.session.capabilities.steer).toBe(true));

    // Zero steer RPC calls should have been sent so far.
    expect(test.remote.calls).toHaveLength(1);

    // Explicit gateway rejection without observed admission returns { ok: false } (notTaken).
    await expect(
      test.session.execute({
        type: "turn.steer",
        turnId: activeTurnId,
        input: [{ type: "text", text: "gateway rejects" }],
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(test.remote.calls).toHaveLength(2);

    await test.session.close();
  });

  it("throws (unknown outcome) instead of returning notTaken when turn/end arrives before durable echo", async () => {
    const { test, iterator, activeTurnId } = await startActiveTurn([
      () => ({ ok: true, value: { accepted: true } }),
    ]);

    const steerPromise = test.session.execute({
      type: "turn.steer",
      turnId: activeTurnId,
      input: [{ type: "text", text: "missed before turn end" }],
    });
    await vi.waitFor(() => expect(test.remote.calls).toHaveLength(2));

    test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));

    await expect(steerPromise).rejects.toThrow(/Turn ended before steer confirmation/u);
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "turn.completed",
      turnId: activeTurnId,
    });
    // Durable echo still confirms even if an interaction arrives between submit and echo.
    const lateInteraction = await startActiveTurn([
      () => ({ ok: true, value: { accepted: true } }),
    ]);
    const lateSteer = lateInteraction.test.session.execute({
      type: "turn.steer",
      turnId: lateInteraction.activeTurnId,
      input: [{ type: "text", text: "steer before interaction" }],
    });
    await vi.waitFor(() => expect(lateInteraction.test.remote.calls).toHaveLength(2));
    lateInteraction.test.session.onDelivery(
      questionDelivery(
        "event-steer-late-interaction",
        {
          questions: [{ id: "q-late", question: "Proceed?" }],
        },
        vi.fn(async () => undefined),
        vi.fn(async () => undefined),
      ),
    );
    lateInteraction.test.feed.push(userMessage(4, "steer before interaction", "req-steer-1"));
    await expect(lateSteer).resolves.toEqual({ ok: true, value: { accepted: true } });
    await lateInteraction.test.session.close();

    // Unsettled steer RPC must also unblock immediately when turn/end arrives before RPC returns.
    const pendingRpc = await startActiveTurn([() => new Promise(() => {})]);
    const hangingSteer = pendingRpc.test.session.execute({
      type: "turn.steer",
      turnId: pendingRpc.activeTurnId,
      input: [{ type: "text", text: "rpc still hanging at turn end" }],
    });
    await vi.waitFor(() => expect(pendingRpc.test.remote.calls).toHaveLength(2));
    pendingRpc.test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    pendingRpc.test.feed.push(event(5, "turn/end", { turn: 1, reason: { kind: "completed" } }));
    await expect(hangingSteer).rejects.toThrow(/Turn ended before steer confirmation/u);
    await pendingRpc.test.session.close();

    await test.session.close();
  });

  it("waits past the short timeout after gateway admission until durable echo arrives, while keeping finite timeout for unadmitted transport failures", async () => {
    vi.useFakeTimers();
    try {
      // 1. Gateway RPC ack: active Turn runs a 90s tool (> 15s) before step boundary injects user/message.
      const accepted = await startActiveTurn(
        [() => ({ ok: true, value: { accepted: true } })],
        15_000,
      );
      let settled = false;
      const acceptedPromise = accepted.test.session
        .execute({
          type: "turn.steer",
          turnId: accepted.activeTurnId,
          input: [{ type: "text", text: "wait for 90s tool" }],
        })
        .then((res) => {
          settled = true;
          return res;
        });
      await vi.waitFor(() => expect(accepted.test.remote.calls).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(90_000);
      expect(settled).toBe(false);
      accepted.test.feed.push(userMessage(4, "wait for 90s tool", "req-steer-1"));
      await expect(acceptedPromise).resolves.toEqual({ ok: true, value: { accepted: true } });
      await accepted.test.session.close();

      // 2. Transport error after inbox admission (or inbox admission arriving within grace window):
      //    cancels the short fallback timer and waits for same-Turn user/message across a 45s step.
      const inboxAdmitted = await startActiveTurn(
        [() => Promise.reject(new Error("transient socket reset"))],
        15_000,
      );
      let inboxSettled = false;
      const inboxPromise = inboxAdmitted.test.session
        .execute({
          type: "turn.steer",
          turnId: inboxAdmitted.activeTurnId,
          input: [{ type: "text", text: "admitted via inbox" }],
        })
        .then((res) => {
          inboxSettled = true;
          return res;
        });
      await vi.waitFor(() => expect(inboxAdmitted.test.remote.calls).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(5_000);
      inboxAdmitted.test.feed.push(inboxAdmission(4, "req-steer-1"));
      await vi.advanceTimersByTimeAsync(45_000);
      expect(inboxSettled).toBe(false);
      inboxAdmitted.test.feed.push(userMessage(5, "admitted via inbox", "req-steer-1"));
      await expect(inboxPromise).resolves.toEqual({ ok: true, value: { accepted: true } });
      await inboxAdmitted.test.session.close();

      // 3. Transport failure with neither RPC ack nor inbox admission still fails after finite timeout.
      const unadmitted = await startActiveTurn(
        [() => Promise.reject(new Error("transport dropped before gateway"))],
        15_000,
      );
      const unadmittedPromise = unadmitted.test.session.execute({
        type: "turn.steer",
        turnId: unadmitted.activeTurnId,
        input: [{ type: "text", text: "unadmitted transport drop" }],
      });
      const unadmittedRejection =
        expect(unadmittedPromise).rejects.toThrow(/not confirmed.*timeout/u);
      await vi.waitFor(() => expect(unadmitted.test.remote.calls).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(15_000);
      await unadmittedRejection;
      await unadmitted.test.session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles admitted steers promptly when the active Turn ends, is cancelled, or faults, and throws when rejected after inbox admission", async () => {
    // 1. Cancel acknowledged without waiting for a timeout.
    const cancelled = await startActiveTurn(
      [
        () => ({ ok: true, value: { accepted: true } }),
        () => ({ ok: true, value: { accepted: true } }),
      ],
      15_000,
    );
    const cancelledSteer = cancelled.test.session.execute({
      type: "turn.steer",
      turnId: cancelled.activeTurnId,
      input: [{ type: "text", text: "cancelled before echo" }],
    });
    const cancelledRejection = expect(cancelledSteer).rejects.toThrow(
      /cancelled before steer confirmation/u,
    );
    await vi.waitFor(() => expect(cancelled.test.remote.calls).toHaveLength(2));
    await expect(
      cancelled.test.session.execute({ type: "turn.cancel", turnId: cancelled.activeTurnId }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    await cancelledRejection;
    cancelled.test.feed.push(event(4, "step/end", { turn: 1, step: 1 }));
    cancelled.test.feed.push(
      event(5, "turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } }),
    );
    await cancelled.test.session.close();

    // 2. Session fault settles admitted steer promptly.
    const faulted = await startActiveTurn(
      [() => ({ ok: true, value: { accepted: true } })],
      15_000,
    );
    const faultedSteer = faulted.test.session.execute({
      type: "turn.steer",
      turnId: faulted.activeTurnId,
      input: [{ type: "text", text: "faulted before echo" }],
    });
    const faultedRejection = expect(faultedSteer).rejects.toThrow(/connection lost/u);
    await vi.waitFor(() => expect(faulted.test.remote.calls).toHaveLength(2));
    faulted.test.session.onFault(new ModernEventGatewayError("unavailable", "connection lost"));
    await faultedRejection;
    await faulted.test.session.close().catch(() => undefined);

    // 3. Explicit gateway rejection after inbox admission was already observed throws unknown outcome.
    let rejectAfterAdmission!: (result: ModernRemoteResult<unknown>) => void;
    const admitted = await startActiveTurn([
      () =>
        new Promise((resolve) => {
          rejectAfterAdmission = resolve;
        }),
    ]);
    const steerPromise = admitted.test.session.execute({
      type: "turn.steer",
      turnId: admitted.activeTurnId,
      input: [{ type: "text", text: "admitted then rpc error" }],
    });
    await vi.waitFor(() => expect(admitted.test.remote.calls).toHaveLength(2));
    admitted.test.feed.push(inboxAdmission(4, "req-steer-1"));
    await Promise.resolve();
    await Promise.resolve();
    rejectAfterAdmission({
      ok: false,
      error: { code: "INTERNAL", message: "late gateway error", details: {} },
    });
    await expect(steerPromise).rejects.toThrow(/rejected after admission/u);
    await admitted.test.session.close();
  });
});
