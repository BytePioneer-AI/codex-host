import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  NATIVE_CODEX_GOAL_METHOD,
  REASONING_TRANSCRIPT_COMMAND,
  WEB_REALTIME_TRANSCRIPT_PROJECTION,
  type ClientInteraction,
  type NativeCodexGoal,
  type NativeCodexGoalView,
} from "@codexhost/shared-contracts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { nativeCodex } from "./support/native-codex.ts";
import { defined } from "./support/defined.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { ChThreadView } from "../src/ch-thread-view.ts";
import { randomUUID } from "node:crypto";
import { DataDir } from "../src/store.ts";
import { Workspaces } from "../src/workspaces.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";

class Streams extends StreamRegistry {
  endpoints = new Map<string, StreamHandler>();
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
}
function sink() {
  const frames: unknown[] = [];
  const cleanup: Array<() => void> = [];
  let closed = false;
  const sink: StreamSink = {
    id: "test",
    get closed() {
      return closed;
    },
    push: (value) => frames.push(value),
    end() {
      closed = true;
      for (const stop of cleanup) stop();
    },
    fail(code, message) {
      throw new Error(`${code}: ${message}`);
    },
    onClose: (fn) => cleanup.push(fn),
  };
  return { frames, sink };
}
async function wait(check: () => boolean) {
  const until = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > until) throw new Error("Realtime assertion timed out");
    await delay(10);
  }
}

it("registers shared Host observation before reading a followed Thread and releases it on last close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-follow-"));
  const host = nativeCodex(new FakeChChannel());
  const row = host.add("native-follow", root);
  row.modelProvider = "openai";
  const signals: AbortSignal[] = [];
  const disconnected: Array<() => void> = [];
  const initial = Promise.withResolvers<void>();
  let registrationConfirmed = false;
  Object.assign(host.realtime, {
    followThread: (id: string, signal: AbortSignal, onDisconnect: () => void) => {
      assert.equal(id, row.id);
      signals.push(signal);
      disconnected.push(onDisconnect ?? (() => {}));
      if (signals.length === 1) return initial.promise;
      return Promise.resolve();
    },
  });
  host.delaySnapshot = async () => {
    assert.ok(registrationConfirmed, "snapshot must wait for follow confirmation");
    assert.ok(signals.some((signal) => !signal.aborted));
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const streams = new Streams();
  const first = sink(),
    second = sink();
  t.after(async () => {
    if (!first.sink.closed) first.sink.end();
    if (!second.sink.closed) second.sink.end();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  sessions.register(new RpcRegistry(), streams);
  const follow = defined(streams.endpoints.get("session/follow"));
  const args = { request: { address: { sessionId: row.id } } };
  const opened = follow(args, first.sink);
  await wait(() => signals.length === 1);
  assert.equal(host.snapshots, 0);
  registrationConfirmed = true;
  initial.resolve();
  await opened;
  await follow(args, second.sink);
  assert.equal(signals.length, 1);
  first.sink.end();
  assert.equal(signals[0]?.aborted, false);

  const reads = host.snapshots;
  // The lost stream re-registers on its own, without waiting for an unrelated change.
  defined(disconnected[0])();
  await wait(() => signals.length === 2 && host.snapshots > reads);

  host.connection(false);
  host.connection(true);
  await wait(() => signals.length === 3);
  defined(disconnected[0])();
  host.changed(row.id);
  const resumedReads = host.snapshots;
  await wait(() => host.snapshots > resumedReads);
  assert.equal(signals.length, 3, "an obsolete disconnect must not replace the current follow");
  second.sink.end();
  assert.equal(signals[2]?.aborted, true);
});

it("retries a failed follow registration on the next reconciliation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-retry-follow-"));
  const host = nativeCodex(new FakeChChannel());
  const row = host.add("native-retry-follow", root);
  row.modelProvider = "openai";
  let attempts = 0;
  Object.assign(host.realtime, {
    followThread: async () => {
      if (++attempts === 1) throw new Error("Follow unavailable");
    },
  });
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const streams = new Streams();
  const failed = sink();
  const retry = sink();
  t.after(async () => {
    failed.sink.end();
    retry.sink.end();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  sessions.register(new RpcRegistry(), streams);
  const follow = defined(streams.endpoints.get("session/follow"));
  const args = { request: { address: { sessionId: row.id } } };
  await assert.rejects(follow(args, failed.sink), /Follow unavailable/u);
  // The rejected registration must not be shared with the next snapshot.
  await follow(args, retry.sink);
  assert.equal(attempts, 2);
  assert.ok(retry.frames.some((frame) => (frame as { type: string }).type === "snapshot"));
});

it("clears a native writer conflict on a fresh projection read after the CLI releases it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-writer-"));
  const host = nativeCodex(new FakeChChannel());
  const row = host.add("native-writer", root);
  row.modelProvider = "openai";
  const message = `thread ${row.id} already has an active writer. 请先在另一端关闭此会话。`;
  let occupied = true;
  const snapshot = host.snapshot.bind(host);
  host.snapshot = async (id, options) => {
    const value = await snapshot(id, options);
    if (occupied) value.thread.nativeSendError = message;
    return value;
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const streams = new Streams();
  const control = sink();
  const follower = sink();
  t.after(async () => {
    follower.sink.end();
    control.sink.end();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, streams);
  await defined(streams.endpoints.get("session/control"))({}, control.sink);
  await defined(streams.endpoints.get("session/follow"))(
    { request: { address: { sessionId: row.id } } },
    follower.sink,
  );
  const writerErrors = () =>
    control.frames
      .map((frame) => frame as { sessionId?: string; key?: string; value?: unknown })
      .filter((frame) => frame.sessionId === row.id && frame.key === "nativeInteractionError")
      .map((frame) => frame.value);
  assert.deepEqual(writerErrors(), [message]);
  assert.ok(follower.frames.some((frame) => (frame as { type: string }).type === "snapshot"));
  const read = () =>
    rpc.dispatch("session/projections", { args: { request: { sessionId: row.id } } });
  assert.ok((await read()).ok);
  assert.deepEqual(writerErrors(), [message]);
  host.pending = [
    {
      requestId: "question",
      threadId: row.id,
      kind: "question",
      interaction: {
        type: "question",
        questions: [{ id: "question", type: "text", prompt: "Continue?" }],
      },
      request: { method: "request_user_input_async", params: {} },
    },
  ];
  occupied = false;
  assert.ok((await read()).ok);
  assert.deepEqual(writerErrors(), [message, null]);
  assert.ok(!host.requests.some(({ method }) => method === "turn/start"));
});

it("projects native goals on open, mutation, notification and reconnect without stale-read rollback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-goal-projection-"));
  const host = nativeCodex(new FakeChChannel());
  const row = host.add("native-goal", root);
  row.modelProvider = "openai";
  host.add("external-thread", root);
  let goal: NativeCodexGoal | null = {
    threadId: row.id,
    objective: "Keep the native goal visible",
    status: "active",
    tokenBudget: 1000,
    tokensUsed: 120,
    timeUsedSeconds: 3,
  };
  let holdRead: Promise<void> | undefined;
  let reading = false;
  let skipReadHolds = 0;
  let holdWrite: Promise<void> | undefined;
  let writing = false;
  let failRead = false;
  const request = host.request.bind(host);
  host.request = async <R>(method: string, params: Record<string, unknown>): Promise<R> => {
    if (method !== NATIVE_CODEX_GOAL_METHOD) return request<R>(method, params);
    if (params.action === "get") {
      const result = structuredClone({ goal });
      if (failRead) throw new Error("Goal read failed");
      if (holdRead && skipReadHolds-- <= 0) {
        reading = true;
        await holdRead;
      }
      return result as R;
    }
    assert.equal(params.action, "pause");
    writing = true;
    await holdWrite;
    assert.ok(goal);
    goal = { ...goal, status: "paused" };
    return { goal } as R;
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const rpc = new RpcRegistry(),
    streams = new Streams(),
    follow = sink();
  t.after(async () => {
    follow.sink.end();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  sessions.register(rpc, streams);
  sessions.registerCommands(rpc);
  await rpc.dispatch("session/list", { args: {} });
  await defined(streams.endpoints.get("session/follow"))(
    { request: { address: { sessionId: row.id } } },
    follow.sink,
  );
  const latest = () =>
    (
      follow.frames as Array<{
        key?: string;
        value?: NativeCodexGoalView | null;
        projections?: { values: { codexGoal?: NativeCodexGoalView | null } };
      }>
    )
      .map((frame) =>
        frame.key === "codexGoal" ? frame.value : frame.projections?.values.codexGoal,
      )
      .filter((value) => value !== undefined)
      .at(-1);
  await wait(() => latest()?.goal?.objective === goal?.objective);
  const other = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "external-thread" } },
  });
  assert.ok(other.ok);
  assert.equal((other.value as { values: Record<string, unknown> }).values.codexGoal, null);

  const pending = Promise.withResolvers<void>();
  holdRead = pending.promise;
  host.changed(row.id, "thread/goal/updated");
  await wait(() => reading);
  const paused = await rpc.dispatch("commands/execute", {
    args: { agentId: row.id, line: "/goal pause" },
  });
  assert.ok(paused.ok);
  assert.equal(latest()?.goal?.status, "paused");
  holdRead = undefined;
  pending.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(latest()?.goal?.status, "paused", "an older active read must not undo pause");

  const commandRead = Promise.withResolvers<void>();
  goal = { ...goal!, status: "active" };
  holdRead = commandRead.promise;
  reading = false;
  const oldCommand = rpc.dispatch("commands/execute", { args: { agentId: row.id, line: "/goal" } });
  await wait(() => reading);
  assert.ok(
    (await rpc.dispatch("commands/execute", { args: { agentId: row.id, line: "/goal pause" } })).ok,
  );
  holdRead = undefined;
  commandRead.resolve();
  assert.ok((await oldCommand).ok);
  assert.equal(latest()?.goal?.status, "paused", "an old command read must not undo pause");

  const overlappingRead = Promise.withResolvers<void>();
  skipReadHolds = 1;
  holdRead = overlappingRead.promise;
  reading = false;
  const oldSnapshot = rpc.dispatch("commands/execute", {
    args: { agentId: row.id, line: "/goal" },
  });
  await wait(() => reading);
  holdRead = undefined;
  goal = { ...goal!, status: "complete" };
  host.changed(row.id, "thread/goal/updated");
  await wait(() => latest()?.goal?.status === "complete");
  overlappingRead.resolve();
  assert.ok((await oldSnapshot).ok);
  assert.equal(
    latest()?.goal?.status,
    "complete",
    "an old command read must not undo a newer refresh",
  );
  goal = { ...goal!, status: "paused" };
  host.changed(row.id, "thread/goal/updated");
  await wait(() => latest()?.goal?.status === "paused");

  failRead = true;
  host.changed(row.id, "thread/goal/updated");
  await wait(() => latest()?.error === "Goal read failed");
  assert.equal(latest()?.goal?.status, "paused");
  host.connection(false);
  failRead = false;
  goal = { ...goal!, objective: "Updated by native Codex", status: "complete", tokensUsed: 200 };
  host.connection(true);
  await wait(() => latest()?.goal?.status === "complete" && latest()?.error === null);
  assert.equal(latest()?.goal?.objective, "Updated by native Codex");
  goal = null;
  host.changed(row.id, "thread/goal/cleared");
  await wait(() => latest()?.goal === null);

  goal = {
    threadId: row.id,
    objective: "Read-only transition",
    status: "paused",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
  };
  host.changed(row.id, "thread/goal/updated");
  await wait(() => latest()?.goal?.objective === "Read-only transition");
  assert.ok(
    (
      await rpc.dispatch("session/archive", {
        args: { request: { sessionId: row.id, scope: "single" } },
      })
    ).ok,
  );
  host.changed(row.id, "thread/status/changed");
  await wait(() => latest() === null);
  const archivedCommands = await rpc.dispatch("commands/list", { args: { agentId: row.id } });
  assert.ok(archivedCommands.ok);
  assert.ok(!(archivedCommands.value as { name: string }[]).some(({ name }) => name === "goal"));
  assert.equal(
    (await rpc.dispatch("commands/execute", { args: { agentId: row.id, line: "/goal pause" } })).ok,
    false,
  );
  assert.ok(
    (
      await rpc.dispatch("session/unarchive", {
        args: { request: { sessionId: row.id, scope: "single" } },
      })
    ).ok,
  );
  host.changed(row.id, "thread/status/changed");
  await wait(() => latest()?.goal?.objective === "Read-only transition");
  const readonlyRead = Promise.withResolvers<void>();
  holdRead = readonlyRead.promise;
  reading = false;
  host.changed(row.id, "thread/goal/updated");
  await wait(() => reading);
  const commandWrite = Promise.withResolvers<void>();
  holdWrite = commandWrite.promise;
  writing = false;
  const latePause = rpc.dispatch("commands/execute", {
    args: { agentId: row.id, line: "/goal pause" },
  });
  await wait(() => writing);
  row.canAcceptDirectInput = false;
  host.changed(row.id, "thread/status/changed");
  await wait(() => latest() === null);
  holdRead = undefined;
  readonlyRead.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  holdWrite = undefined;
  commandWrite.resolve();
  assert.ok((await latePause).ok);
  assert.equal(latest(), null, "an old read must not restore controls on a read-only Thread");
});

it("coalesces changes, reconciles a change during snapshot read, and stops reading after unfollow", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-realtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel(),
    row = host.add("thread", root);
  const events = new EventHub(root),
    sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events),
    rpc = new RpcRegistry(),
    streams = new Streams();
  t.after(() => sessions.close());
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const follow = sink();
  await streams.endpoints.get("session/follow")?.(
    { request: { address: { sessionId: "thread" } } },
    follow.sink,
  );
  let release: () => void = () => {};
  let blocked = false;
  host.delaySnapshot = () =>
    new Promise<void>((resolve) => {
      release = resolve;
      blocked = true;
    });
  host.changed("thread");
  await wait(() => blocked);
  row.turns.push({
    id: "live",
    status: "inProgress",
    items: [
      { type: "userMessage", id: "user-live", content: [{ type: "text", text: "second" }] },
      { type: "agentMessage", id: "agent-live", text: "during read" },
    ],
  });
  row.status = { type: "active" };
  for (let n = 0; n < 100; n++) host.changed("thread");
  host.delaySnapshot = undefined;
  release();
  await wait(() => JSON.stringify(follow.frames).includes("during read"));
  assert.ok(host.snapshots <= 4, `Expected coalesced reads, got ${host.snapshots}`);
  const count = host.snapshots;
  await delay(1650);
  assert.equal(host.snapshots, count, "No 1.5 second history polling in event mode");
  follow.sink.end();
  host.changed("thread");
  await delay(150);
  assert.equal(host.snapshots, count);
});

for (const fault of ["snapshot", "timeline"] as const) {
  it(`recovers final speech after a transient ${fault} error without another voice event`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ch-voice-retry-"));
    const host = nativeCodex(new FakeChChannel());
    const row = host.add("native-voice-retry", root);
    row.modelProvider = "openai";
    row.turns = [{ id: "turn", status: "completed", items: [] }];
    const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), root),
      new EventHub(root),
    );
    t.after(async () => {
      await sessions.close();
      rmSync(root, { recursive: true, force: true });
    });
    const rpc = new RpcRegistry();
    const streams = new Streams();
    sessions.register(rpc, streams);
    const speech = (id: string) => ({
      type: "realtime",
      item: {
        id,
        type: "transcriptSegment",
        realtimeSessionId: "call",
        role: "user",
        text: "Same utterance",
      },
    });
    const entries = [
      { type: "turnStarted", turnId: "turn" },
      speech("first"),
      { type: "turnCompleted", turnId: "turn" },
    ];
    let pendingFault: typeof fault | undefined;
    const failOnce = (attempt: typeof fault) => {
      if (pendingFault !== attempt) return;
      pendingFault = undefined;
      throw new RpcError("host/rejected", `Temporary ${attempt} failure.`);
    };
    const snapshot = host.snapshot.bind(host);
    host.snapshot = async (id, options) => {
      failOnce("snapshot");
      return snapshot(id, options);
    };
    const request = host.request.bind(host);
    host.request = async <T>(method: string, params: Record<string, unknown>) => {
      if (method !== "thread/timeline/list") return request<T>(method, params);
      failOnce("timeline");
      return { data: structuredClone(entries), nextCursor: null } as T;
    };
    const follower = sink();
    await defined(streams.endpoints.get("session/follow"))(
      { request: { address: { sessionId: row.id } } },
      follower.sink,
    );
    t.after(() => follower.sink.end());
    const speechIds = () =>
      follower.frames.flatMap((raw) => {
        const frame = raw as {
          key?: string;
          value?: { messages: { id: string }[] };
          projections?: { values: Record<string, { messages: { id: string }[] }> };
        };
        const voice =
          frame.key === WEB_REALTIME_TRANSCRIPT_PROJECTION
            ? frame.value
            : frame.projections?.values[WEB_REALTIME_TRANSCRIPT_PROJECTION];
        return voice ? [voice.messages.map(({ id }) => id)] : [];
      });
    assert.deepEqual(speechIds().at(-1), ["call:first"]);
    entries.push(speech("last"), speech("last"));
    pendingFault = fault;
    host.changed(row.id, "thread/realtime/closed");
    await wait(() => pendingFault === undefined);
    assert.deepEqual(speechIds().at(-1), ["call:first"]);
    await wait(() => speechIds().at(-1)?.includes("call:last") === true);
    assert.deepEqual(speechIds().at(-1), ["call:first", "call:last"]);
    assert.ok(speechIds().every((ids) => ids.includes("call:first")));
  });
}

it("ignores thread/closed without re-snapshotting a followed Thread or refreshing the catalog", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-realtime-closed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  host.add("thread", root);
  const events = new EventHub(root),
    sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events),
    rpc = new RpcRegistry(),
    streams = new Streams();
  t.after(() => sessions.close());
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const follow = sink();
  t.after(() => follow.sink.end());
  await streams.endpoints.get("session/follow")?.(
    { request: { address: { sessionId: "thread" } } },
    follow.sink,
  );
  // Let the initial hello catalog debounce settle before asserting on thread/closed.
  await delay(150);
  const snapshotsBefore = host.snapshots;
  const catalogBefore = host.requests.filter(
    (request) => request.method === "codexhost/thread/catalog/read",
  ).length;
  host.changed("thread", "thread/closed");
  await delay(200);
  assert.equal(host.snapshots, snapshotsBefore);
  assert.equal(
    host.requests.filter((request) => request.method === "codexhost/thread/catalog/read").length,
    catalogBefore,
  );
});

it("refreshes followed usage after a read fails with a newer invalidation pending", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-usage-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const failedRead = Promise.withResolvers<never>();
  let failNext = false;
  let reading = false;
  let outputTokens = 2;
  const host = new (class extends FakeChChannel {
    override async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method !== "codexhost/thread/usage/inspect") return super.request<T>(method, params);
      if (failNext) {
        failNext = false;
        reading = true;
        await failedRead.promise;
      }
      return {
        threadId: params.threadId,
        usage: { outputTokens },
        accountCreditsSupported: false,
      } as T;
    }
  })();
  const row = host.add("thread", root);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const follow = sink();
  t.after(() => follow.sink.end());
  await defined(streams.endpoints.get("session/follow"))(
    { request: { address: { sessionId: row.id } } },
    follow.sink,
  );
  const sawUsage = (tokens: number) =>
    JSON.stringify(follow.frames).includes(`"outputTokens":${tokens}`);
  await wait(() => sawUsage(2));

  failNext = true;
  host.changed(row.id, "codexhost/thread/usage/updated");
  await wait(() => reading);
  outputTokens = 7;
  host.changed(row.id, "codexhost/thread/usage/updated");
  failedRead.reject(new Error("Usage unavailable"));
  await wait(() => sawUsage(7));
});

it("refreshes followed usage on harness inspection changes and when history advances while unfollowed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-usage-freshness-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let outputTokens = 10;
  let remainingPercent = 90;
  const host = new (class extends FakeChChannel {
    override async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method !== "codexhost/thread/usage/inspect") return super.request<T>(method, params);
      return {
        threadId: params.threadId,
        usage: { outputTokens, contextUsedTokens: 310, contextWindowTokens: 1_000 },
        accountCreditsSupported: true,
        accountCredits: {
          usedPercent: 100 - remainingPercent,
          periodType: "five_hour",
          label: "5-hour window",
        },
      } as T;
    }
  })();
  const row = host.add("thread", root);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });

  const control = sink();
  t.after(() => control.sink.end());
  await defined(streams.endpoints.get("session/control"))({}, control.sink);

  const follow1 = sink();
  await defined(streams.endpoints.get("session/follow"))(
    { request: { address: { sessionId: row.id } } },
    follow1.sink,
  );
  const hasControlUsage = (tokens: number, usedPercent: number) =>
    control.frames.some((frame) => {
      const candidate = frame as {
        type?: string;
        sessionId?: string;
        key?: string;
        value?: { usage?: { outputTokens?: number }; accountCredits?: { usedPercent?: number } };
      };
      return (
        candidate.type === "projection" &&
        candidate.sessionId === row.id &&
        candidate.key === "codexhostUsage" &&
        candidate.value?.usage?.outputTokens === tokens &&
        candidate.value?.accountCredits?.usedPercent === usedPercent
      );
    });
  await wait(() => hasControlUsage(10, 10));

  // Background account/quota refresh updates currently followed session usage immediately.
  remainingPercent = 75;
  for (const listener of host.listeners) {
    listener({
      type: "harness-inspection-changed",
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
    });
  }
  await wait(() => hasControlUsage(10, 25));

  // Unfollow, finish a new turn in background (within the 30s non-forced throttle), then reopen.
  follow1.sink.end();
  outputTokens = 42;
  row.turns.push({
    id: "turn-bg",
    status: "completed",
    items: [
      { id: "u-bg", type: "userMessage", content: [{ type: "text", text: "background prompt" }] },
      { id: "a-bg", type: "agentMessage", text: "background reply" },
    ],
  });
  const follow2 = sink();
  t.after(() => follow2.sink.end());
  await defined(streams.endpoints.get("session/follow"))(
    { request: { address: { sessionId: row.id } } },
    follow2.sink,
  );
  await wait(() => hasControlUsage(42, 25));
});

it("withdraws cross-client approvals and restores only current pending interactions after reconnect", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-interactions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  host.add("thread", root);
  const approval: ClientInteraction = {
    requestId: -42,
    threadId: "thread",
    kind: "approval",
    interaction: {
      type: "approval",
      title: "Run native tool?",
      actions: [
        { id: "once", label: "Allow once", effect: "allowOnce" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    },
    request: {
      method: "mcpServer/elicitation/request",
      params: { requestedSchema: { type: "object", properties: {} } },
    },
  };
  host.pending = [approval];
  const events = new EventHub(root),
    a = sink(),
    b = sink();
  events.handler({}, a.sink);
  events.handler({}, b.sink);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events),
    rpc = new RpcRegistry(),
    streams = new Streams();
  t.after(() => sessions.close());
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const follow = sink();
  await streams.endpoints.get("session/follow")?.(
    { request: { address: { sessionId: "thread" } } },
    follow.sink,
  );
  const request = a.frames.find((value) => (value as { type: string }).type === "waterfall") as {
    eventId: string;
  };
  assert.ok(request);
  const clientA = (a.frames[0] as { clientId: string }).clientId;
  events.settle({
    clientId: clientA,
    eventId: request.eventId,
    outcome: {
      kind: "returned",
      value: { answers: [{ id: "approval", selected: ["Allow once"] }] },
    },
  });
  await wait(() => host.answers.length === 1);
  assert.deepEqual(host.answers[0]?.result, { action: "accept", content: {} });
  assert.ok(
    b.frames.some(
      (value) =>
        (value as { type: string; eventId?: string }).type === "cancel" &&
        (value as { eventId?: string }).eventId === request.eventId,
    ),
  );
  host.pending = [{ ...approval, requestId: -43 }];
  host.changed("thread", "mcpServer/elicitation/request");
  await wait(
    () => a.frames.filter((value) => (value as { type: string }).type === "waterfall").length === 2,
  );
  host.connection(false);
  assert.equal((a.frames.at(-1) as { type: string }).type, "cancel");
  host.pending = [];
  host.connection(true);
  await delay(200);
  assert.equal(
    a.frames.filter((value) => (value as { type: string }).type === "waterfall").length,
    2,
  );
  assert.equal(host.answers.length, 1, "Disconnect/withdrawal does not answer an interaction");
  follow.sink.end();
});

it("retires in-flight old-epoch snapshots and advances the Web display generation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-epoch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel(),
    row = host.add("thread", root);
  const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), root),
      new EventHub(root),
    ),
    rpc = new RpcRegistry(),
    streams = new Streams();
  t.after(() => sessions.close());
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const before = sink();
  await streams.endpoints.get("session/follow")?.(
    { request: { address: { sessionId: row.id } } },
    before.sink,
  );
  const oldCursor = (before.frames[0] as { cursor: number }).cursor;
  let release: () => void = () => {};
  let blocked = false;
  host.delaySnapshot = () =>
    new Promise<void>((resolve) => {
      release = resolve;
      blocked = true;
    });
  host.changed(row.id);
  await wait(() => blocked);
  host.connection(false);
  host.epoch = randomUUID();
  defined(row.turns[0]).id = "restored";
  host.connection(true);
  assert.equal(before.sink.closed, true);
  host.delaySnapshot = undefined;
  const after = sink();
  await streams.endpoints.get("session/follow")?.(
    { request: { address: { sessionId: row.id } } },
    after.sink,
  );
  assert.ok((after.frames[0] as { cursor: number }).cursor > oldCursor);
  release();
  await delay(150);
  assert.equal(
    after.frames.filter((value) => (value as { type: string }).type === "snapshot").length,
    1,
  );
  assert.ok(JSON.stringify(after.frames).includes("existing CH answer"));
  after.sink.end();
});

it("does not turn an acknowledged send into a rejection when the following read fails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-send-ack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  host.add("thread", root);
  host.delaySnapshot = async () => {
    throw new Error("Read unavailable");
  };
  const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), root),
      new EventHub(root),
    ),
    rpc = new RpcRegistry();
  t.after(() => sessions.close());
  sessions.register(rpc, new StreamRegistry());
  await rpc.dispatch("session/list", { args: {} });
  const result = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: "thread",
        requestId: "accepted",
        content: [{ type: "text", text: "one send" }],
      },
    },
  });
  assert.deepEqual(result, { ok: true, value: { accepted: true } });
  await delay(150);
  assert.equal(host.requests.filter((request) => request.method === "turn/start").length, 1);
});

it("keeps late paired reasoning transcripts out of tool projection without hiding real commands", () => {
  const host = new FakeChChannel();
  const row = host.add("reasoning", "/synthetic");
  row.turns = [
    {
      id: "late-reasoning",
      status: "inProgress",
      items: [
        {
          id: "u",
          type: "userMessage",
          content: [{ type: "text", text: "input" }],
        },
        {
          id: "reasoning-summary",
          type: "reasoning",
          summary: ["private analysis"],
          content: [],
        },
        { id: "answer", type: "agentMessage", text: "Final answer" },
      ],
    },
  ];
  const view = new ChThreadView(structuredClone(row), "fake", () => {});
  view.update(structuredClone(row));

  const turn = defined(row.turns[0]);
  turn.items.push({
    id: "reasoning",
    type: "commandExecution",
    command: REASONING_TRANSCRIPT_COMMAND,
    status: "completed",
    aggregatedOutput: "private analysis",
  });
  turn.status = "completed";
  view.update(structuredClone(row));

  assert.equal(
    view.log.events.some((event) => event.type === "tool/call"),
    false,
  );
  const message = defined(view.log.events.findLast((event) => event.type === "assistant/message"))
    .data as { message: { content: Array<{ type: string; text?: string }> } };
  assert.deepEqual(message.message.content, [
    { type: "reasoning", text: "private analysis" },
    { type: "text", text: "Final answer" },
  ]);

  const commandHost = new FakeChChannel();
  const commandRow = commandHost.add("real-command", "/synthetic");
  commandRow.turns = [
    {
      id: "real-command",
      status: "completed",
      items: [
        {
          id: "command-user",
          type: "userMessage",
          content: [{ type: "text", text: "run it" }],
        },
        {
          id: "real-thinking-command",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "completed",
          aggregatedOutput: "real output",
        },
        { id: "command-answer", type: "agentMessage", text: "Done" },
      ],
    },
  ];
  const commandView = new ChThreadView(structuredClone(commandRow), "fake", () => {});
  commandView.update(structuredClone(commandRow));
  const call = defined(commandView.log.events.find((event) => event.type === "tool/call")).data as {
    name: string;
    arguments: string;
  };
  assert.equal(call.name, "bash");
  assert.equal(
    (JSON.parse(call.arguments) as { command: string }).command,
    REASONING_TRANSCRIPT_COMMAND,
  );
});

it("projects running tool output and individual completion without rebroadcasting unchanged controls", () => {
  const host = new FakeChChannel(),
    row = host.add("thread", "/synthetic");
  row.turns = [
    {
      id: "live",
      status: "inProgress",
      items: [
        {
          id: "u",
          type: "userMessage",
          clientId: "request",
          content: [{ type: "text", text: "input" }],
        },
        {
          id: "command",
          type: "commandExecution",
          command: "echo live",
          status: "inProgress",
          aggregatedOutput: "first",
        },
      ],
    },
  ];
  const controls: unknown[] = [];
  const view = new ChThreadView(structuredClone(row), "fake", (...args) => controls.push(args));
  view.update(structuredClone(row));
  assert.deepEqual(view.log.projectionBaseline().values.codexhostToolOutput, { command: "first" });
  const count = controls.length;
  view.update(structuredClone(row));
  assert.equal(controls.length, count);
  const command = defined(row.turns[0]?.items[1]);
  command.aggregatedOutput = "replacement";
  view.update(structuredClone(row));
  assert.deepEqual(view.log.projectionBaseline().values.codexhostToolOutput, {
    command: "replacement",
  });
  command.status = "completed";
  command.commandActions = [{ type: "read", name: "demo.txt", cmd: "ignored" }];
  view.update(structuredClone(row));
  const result = defined(view.log.events.find((event) => event.type === "tool/result"));
  assert.deepEqual((result.data as { meta: unknown }).meta, {
    cwd: "/synthetic",
    commandActions: [{ kind: "read", target: "demo.txt" }],
  });
  assert.deepEqual(view.log.projectionBaseline().values.codexhostToolOutput, {});
  assert.equal(view.log.events.filter((event) => event.type === "tool/result").length, 1);
  view.update(structuredClone(row));
  assert.equal(view.log.events.filter((event) => event.type === "tool/result").length, 1);
});

it("retries an invalidated initial refresh instead of delivering an empty session/follow snapshot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-unloaded-follow-"));
  const host = new FakeChChannel();
  const row = host.add("unloaded-follow", root);
  row.turns = [
    {
      id: "turn-1",
      status: "completed",
      startedAt: 1_700_000_000,
      completedAt: 1_700_000_010,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
        { id: "a1", type: "agentMessage", text: "World" },
      ],
    },
  ];
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const rpc = new RpcRegistry();
  const streams = new Streams();
  const follower = sink();
  t.after(async () => {
    if (!follower.sink.closed) follower.sink.end();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let snapshotCalls = 0;
  host.delaySnapshot = async () => {
    snapshotCalls += 1;
    if (snapshotCalls === 1) {
      started.resolve();
      await release.promise;
    }
  };

  const follow = defined(streams.endpoints.get("session/follow"));
  const opening = follow(
    { request: { address: { sessionId: row.id }, assistantStream: true } },
    follower.sink,
  );
  await started.promise;
  // Same-epoch reset invalidates the in-flight initial refresh before turns are applied.
  host.connection(false);
  host.connection(true);
  release.resolve();
  await opening;

  const firstSnapshot = defined(
    follower.frames.find(
      (frame): frame is { type: "snapshot"; cursor: number; records: unknown[] } =>
        typeof frame === "object" &&
        frame !== null &&
        (frame as { type?: unknown }).type === "snapshot",
    ),
  );
  assert.ok(
    firstSnapshot.records.length > 0,
    `opening snapshot must include loaded records, got ${firstSnapshot.records.length}`,
  );
  assert.notEqual(firstSnapshot.cursor, -1);
});

it("flushes dirty watched threads queued while offline once connection(true) arrives", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-realtime-dirty-online-"));
  const host = new FakeChChannel();
  const row = host.add("dirty-online", root);
  row.turns = [
    {
      id: "turn-1",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "Q1" }] },
        { id: "a1", type: "agentMessage", text: "A1" },
      ],
    },
  ];
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const rpc = new RpcRegistry();
  const streams = new Streams();
  const follower = sink();
  t.after(async () => {
    if (!follower.sink.closed) follower.sink.end();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const follow = defined(streams.endpoints.get("session/follow"));
  await follow(
    { request: { address: { sessionId: row.id }, assistantStream: true } },
    follower.sink,
  );
  const readsBefore = host.snapshots;

  row.turns.push({
    id: "turn-2",
    status: "completed",
    items: [
      { id: "u2", type: "userMessage", content: [{ type: "text", text: "Q2" }] },
      { id: "a2", type: "agentMessage", text: "A2" },
    ],
  });
  // Queue a dirty invalidation while offline, then emit connection(true) without a trailing hello.
  host.online = false;
  for (const listener of host.listeners) listener({ type: "connection", online: false });
  for (const listener of host.listeners) {
    listener({
      type: "changed",
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      threadId: row.id,
      method: "turn/completed",
    });
  }
  host.online = true;
  for (const listener of host.listeners) listener({ type: "connection", online: true });

  await wait(() => host.snapshots > readsBefore);
  assert.match(JSON.stringify(follower.frames), /A2/);
});

it("ends an unreadable first-turn history once, without automatic retries, and recovers on manual reopen", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-first-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const rpc = new RpcRegistry(),
    streams = new Streams();
  t.after(() => sessions.close());
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(draft.ok);
  const sessionId = (draft.value as { sessionId: string }).sessionId;
  const sent = await rpc.dispatch("session/prompt", {
    args: {
      request: { sessionId, requestId: "first", content: [{ type: "text", text: "hello" }] },
    },
  });
  assert.ok(sent.ok);
  const threadId = [...host.threads.keys()].find((id) => id.startsWith("native-created-"));
  assert.ok(threadId);

  const snapshot = host.snapshot.bind(host);
  let unreadable = true;
  let reads = 0;
  host.snapshot = async (id, options) => {
    reads++;
    if (unreadable)
      throw new RpcError("host/rejected", "failed to read C:\secret\rollout.jsonl", {
        hostCode: -32603,
      });
    return snapshot(id, options);
  };
  Object.assign(host.realtime, { snapshot: host.snapshot });
  const follow = defined(streams.endpoints.get("session/follow"));
  const args = { request: { address: { sessionId: threadId } } };
  await assert.rejects(follow(args, sink().sink), { code: "host/initial-history-unavailable" });
  const failedReads = reads;
  host.changed(threadId, "item/agentMessage/delta");
  await delay(1650);
  assert.equal(reads, failedReads + 1, "only the new change reads; no 1 second retry timer");
  const projections = (await rpc.dispatch("session/projections", {
    args: { sessionId: threadId },
  })) as { ok: boolean; value?: { values: Record<string, unknown> } };
  assert.equal(projections.value?.values.nativeConnection, undefined);

  unreadable = false;
  const reopened = sink();
  await follow(args, reopened.sink);
  assert.ok(JSON.stringify(reopened.frames).includes("CH response: hello"));
  assert.equal(host.snapshotOptions.at(-1)?.nativeFirstHistory, "turnSeen");
  host.changed(threadId, "turn/completed");
  await wait(() => host.snapshotOptions.length === 2);
  assert.equal("nativeFirstHistory" in (host.snapshotOptions.at(-1) ?? {}), false);
});

it("ends every follower and refuses the cached empty page when a background re-read finds the first history unreadable", (t) =>
  recoverFirstHistory(t, "unwatched"));

it("keeps completion received during a failing first history read with live followers", (t) =>
  recoverFirstHistory(t, "watched"));

it("runs a completion read queued behind a failing first history background read", (t) =>
  recoverFirstHistory(t, "queued"));

it("keeps waiting for real history when resync drops the first history hint", (t) =>
  recoverFirstHistory(t, "resync"));

async function recoverFirstHistory(
  t: TestContext,
  phase: "unwatched" | "watched" | "queued" | "resync",
) {
  const root = mkdtempSync(join(tmpdir(), "ch-first-history-swr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const gate = Promise.withResolvers<void>();
  const request = host.request.bind(host);
  host.request = async <R>(method: string, params: Record<string, unknown>): Promise<R> => {
    if (method === "turn/start") await gate.promise;
    return request<R>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  const rpc = new RpcRegistry(),
    streams = new Streams();
  t.after(async () => {
    gate.resolve();
    await sessions.close();
  });
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });
  const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(draft.ok);
  const sessionId = (draft.value as { sessionId: string }).sessionId;
  const submission = rpc.dispatch("session/prompt", {
    args: { request: { sessionId, requestId: "first", content: [{ type: "text", text: "hi" }] } },
  });
  await wait(() => [...host.threads.keys()].some((id) => id.startsWith("native-created-")));
  const threadId = defined([...host.threads.keys()].find((id) => id.startsWith("native-created-")));

  const follow = defined(streams.endpoints.get("session/follow"));
  const args = { request: { address: { sessionId: threadId } } };
  const failures: string[] = [];
  const quietSink = () => {
    const base = sink().sink;
    base.fail = (code) => {
      failures.push(code);
      base.end();
    };
    return base;
  };
  await follow(args, quietSink());
  await follow(args, quietSink());

  const snapshot = host.snapshot.bind(host);
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let holdRead = phase === "watched" || phase === "queued";
  let reading = false;
  host.snapshot = async (id, options) => {
    if (options?.nativeFirstHistory === "turnSeen") {
      if (holdRead) {
        reading = true;
        await release.promise;
        if (phase === "resync") throw new RpcError("host/resync", "new generation");
      }
      throw new RpcError("host/rejected", "unreadable", { hostCode: -32603 });
    }
    return snapshot(id, options);
  };
  Object.assign(host.realtime, { snapshot: host.snapshot });
  const control = sink();
  t.after(() => control.sink.end());
  await defined(streams.endpoints.get("session/control"))({}, control.sink);
  const history = () =>
    control.frames
      .map((frame) => frame as { sessionId?: string; key?: string; value?: unknown })
      .filter((frame) => frame.sessionId === threadId && frame.key === "codexhostInitialHistory")
      .map((frame) => frame.value);
  // Let the cached follower finish warming before a realtime read starts.
  await new Promise<void>((resolve) => setImmediate(resolve));
  host.changed(threadId, "turn/started");
  if (phase !== "watched") await follow(args, quietSink());
  if (!holdRead) {
    await wait(() => failures.length >= 3);
    assert.equal(failures.length, 3);
    const failed = quietSink();
    await assert.rejects(follow(args, failed), { code: "host/initial-history-unavailable" });
    failed.end();
    assert.deepEqual(history(), ["accepted"]);
    holdRead = true;
    host.changed(threadId, "item/started");
  }
  await wait(() => reading);
  Object.assign(host.realtime, { snapshot });
  if (phase === "resync") {
    const reads = host.snapshotOptions.length;
    release.resolve();
    await wait(() => host.snapshotOptions.length > reads);
    assert.equal(host.snapshotOptions.at(-1)?.nativeFirstHistory, undefined);
    // Even a manual reopen must not publish the empty page after the hint was dropped.
    const early = quietSink();
    await assert.rejects(follow(args, early), { code: "host/initial-history-unavailable" });
    early.end();
    assert.deepEqual(history(), ["accepted"]);
  }
  // Completion may arrive while a prior read still sees an unreadable page.
  gate.resolve();
  assert.ok((await submission).ok);
  if (phase === "queued") await delay(200); // Let the event debounce behind the background read.
  release.resolve();
  await wait(() => history().includes("ready"));
  const reopened = sink();
  await follow(args, reopened.sink);
  assert.match(JSON.stringify(reopened.frames), /CH response: hi/);
  if (phase === "watched" || phase === "queued")
    assert.equal(failures.length, phase === "watched" ? 2 : 3);
  assert.ok(failures.every((code) => code === "host/initial-history-unavailable"));
  assert.deepEqual(history(), ["accepted", "ready"]);
  assert.equal(host.requests.filter(({ method }) => method === "turn/start").length, 1);
}
