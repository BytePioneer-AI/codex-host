import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import { NATIVE_CODEX_GOAL_METHOD, type ClientSnapshotOptions } from "@codexhost/shared-contracts";
import { ChRealtime, type ChRealtimeThreadTrigger } from "../src/ch-realtime.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import type { ChThread, ChTurn } from "../src/ch-thread-view.ts";
import { PeerChHostClient, type PeerChTransport } from "../src/peer-ch-host-client.ts";
import { PeerThreadSource } from "../src/peer-thread-source.ts";
import {
  RemoteSessions,
  remoteSessionId,
  type RemotePeerProvider,
} from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { TOOL_OUTPUT_LIMIT } from "../src/tool-output.ts";
import {
  EventHub,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { WebImages } from "../src/web-images.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { defined } from "./support/defined.ts";
import { nativeCodex } from "./support/native-codex.ts";

class DeltaFakeChChannel extends FakeChChannel {
  liveDeltaSubscribed = false;
  override readonly realtime = {
    request: <T>(method: string, params: Record<string, unknown>) =>
      this.request<T>(method, params),
    subscribe: (
      listener: (event: HostClientUpdate) => void,
      _after?: { epoch: string; sequence: number },
      options?: { liveDelta?: boolean },
    ) => {
      if (options?.liveDelta) this.liveDeltaSubscribed = true;
      this.listeners.add(listener);
      listener({ type: "connection", online: this.online });
      if (this.online)
        listener({
          type: "hello",
          version: 1,
          cursor: { epoch: this.epoch, sequence: this.sequence },
          reset: true,
        });
      return () => {
        this.listeners.delete(listener);
      };
    },
    snapshot: (id: string, options?: ClientSnapshotOptions) => this.snapshot(id, options),
    respond: (response: Parameters<FakeChChannel["respond"]>[0]) => this.respond(response),
  };

  emitDelta(
    delta: {
      threadId: string;
      turnId: string;
      itemId: string;
      kind: "text" | "reasoning" | "command";
      offset: number;
      delta: string;
    },
    epoch = this.epoch,
  ): void {
    const event: HostClientUpdate = {
      type: "item-delta",
      cursor: { epoch, sequence: this.sequence },
      ...delta,
    };
    if (this.online) for (const listener of this.listeners) listener(event);
  }
}

class CapturingStreams extends StreamRegistry {
  readonly endpoints = new Map<string, StreamHandler>();
  private router?: Parameters<StreamRegistry["routeSessions"]>[0];
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
  override routeSessions(router: Parameters<StreamRegistry["routeSessions"]>[0]): void {
    this.router = router;
    super.routeSessions(router);
  }
  async open(name: string, args: Record<string, unknown>, sink: StreamSink): Promise<void> {
    const handler = this.endpoints.get(name);
    if (this.router) {
      const handled = await this.router(name, args, sink, async (wrapped) => {
        await handler?.(args, wrapped);
      });
      if (handled) return;
    }
    await handler?.(args, sink);
  }
}

interface CapturedStream {
  frames: Array<Record<string, unknown>>;
  close: () => void;
  sink: StreamSink;
}

async function openStream(
  t: TestContext,
  streams: CapturingStreams,
  endpoint: string,
  request: Record<string, unknown> = {},
): Promise<CapturedStream> {
  const frames: Array<Record<string, unknown>> = [];
  const cleanups: Array<() => void> = [];
  let closed = false;
  const sink: StreamSink = {
    id: `stream-${randomUUID()}`,
    get closed() {
      return closed;
    },
    push: (frame) => frames.push(structuredClone(frame) as Record<string, unknown>),
    onClose: (cleanup) => cleanups.push(cleanup),
    end: () => {
      if (closed) return;
      closed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
    fail: (code, message) => {
      throw new Error(`${code}: ${message}`);
    },
  };
  t.after(() => sink.end());
  await streams.open(endpoint, { request }, sink);
  return { frames, close: () => sink.end(), sink };
}

async function settle(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

it("projects offset-matched item-delta in O(1) with 0 snapshots, 0ms first-token flush, and 16ms coalescing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = mkdtempSync(join(tmpdir(), "ch-live-delta-fastpath-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new DeltaFakeChChannel();
  const row = host.add("thread-delta", root, "Delta Thread");
  row.status = { type: "active" };
  row.turns = [
    {
      id: "turn-1",
      status: "inProgress",
      items: [
        { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Stream this" }] },
        { id: "r-1", type: "reasoning", summary: ["Plan:"] },
        {
          id: "c-1",
          type: "commandExecution",
          command: "echo hi",
          cwd: root,
          aggregatedOutput: "line1\n",
          exitCode: null,
        },
        { id: "a-1", type: "agentMessage", text: "" },
      ],
    },
  ];
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  assert.equal(host.liveDeltaSubscribed, true, "ChRealtime must opt into liveDeltaV1");
  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  sessions.register(rpc, streams);

  const follow = await openStream(t, streams, "session/follow", {
    address: { sessionId: row.id },
    assistantStream: true,
  });
  await settle();
  const snapshotsAfterOpen = host.snapshots;
  follow.frames.length = 0;

  // 1. First token flushes immediately (0ms) with zero timer tick and zero /v1/snapshot.
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 0,
    delta: "Hello",
  });
  // Duplicate delta-only `changed` notifications must be suppressed while liveDeltaActive is true.
  host.changed(row.id, "item/agentMessage/delta");
  assert.equal(host.snapshots, snapshotsAfterOpen);
  const firstTokenFrames = follow.frames.filter(
    (frame) => frame.type === "assistant-stream" || frame.type === "event",
  );
  assert.ok(firstTokenFrames.length > 0, "first token must flush immediately at 0ms");

  // 2. Rapid subsequent deltas coalesce inside the 16ms window without flushing per token.
  follow.frames.length = 0;
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 5,
    delta: " ",
  });
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 6,
    delta: "world",
  });
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 11,
    delta: "!",
  });
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "r-1",
    kind: "reasoning",
    offset: "Plan:".length,
    delta: " step 1",
  });
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "c-1",
    kind: "command",
    offset: "line1\n".length,
    delta: "line2\n",
  });
  host.changed(row.id, "item/agentMessage/delta");
  host.changed(row.id, "item/reasoning/textDelta");
  host.changed(row.id, "item/commandExecution/outputDelta");

  assert.equal(
    follow.frames.length,
    0,
    "rapid subsequent deltas must stay buffered during the 16ms micro-batch window",
  );

  // Advance 16ms: all buffered deltas flush in one coalesced batch with 0 snapshots.
  t.mock.timers.tick(16);
  await settle();
  assert.equal(host.snapshots, snapshotsAfterOpen, "0 /v1/snapshot calls during delta streaming");
  const streamChunks = follow.frames
    .filter((frame) => frame.type === "assistant-stream")
    .map(
      (frame) =>
        (frame.frame as { type?: string; chunk?: { type?: string; text?: string } } | undefined)
          ?.chunk,
    )
    .filter((chunk): chunk is { type: string; text?: string } => Boolean(chunk));
  const textDeltas = streamChunks.filter((chunk) => chunk.type === "text-delta");
  assert.equal(
    textDeltas.length,
    1,
    "rapid text deltas must coalesce into a single text-delta chunk",
  );
  assert.equal(textDeltas[0]?.text, " world!");
  const reasoningDeltas = streamChunks.filter((chunk) => chunk.type === "reasoning-delta");
  assert.equal(reasoningDeltas.length, 1);
  assert.equal(reasoningDeltas[0]?.text, " step 1");
  const toolOutputFrame = follow.frames.findLast(
    (frame) => frame.type === "projection" && frame.key === "codexhostToolOutput",
  );
  assert.ok(
    toolOutputFrame &&
      Object.values((toolOutputFrame.value as Record<string, string>) ?? {}).some((output) =>
        output.includes("line1\nline2\n"),
      ),
    "command output delta must project in O(1)",
  );

  // Even after waiting past the normal 100ms debounce, suppressed delta-only notifications
  // must NOT trigger any /v1/snapshot round-trip.
  t.mock.timers.tick(200);
  await settle();
  assert.equal(host.snapshots, snapshotsAfterOpen);

  // 3. Authoritative /v1/snapshot still runs on turn/completed.
  row.status = { type: "idle" };
  row.turns[0] = {
    id: "turn-1",
    status: "completed",
    items: [
      { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Stream this" }] },
      { id: "r-1", type: "reasoning", summary: ["Plan: step 1"] },
      {
        id: "c-1",
        type: "commandExecution",
        command: "echo hi",
        cwd: root,
        aggregatedOutput: "line1\nline2\n",
        exitCode: 0,
      },
      { id: "a-1", type: "agentMessage", text: "Hello world!" },
    ],
  };
  host.changed(row.id, "turn/completed");
  t.mock.timers.tick(100);
  await settle();
  assert.equal(
    host.snapshots,
    snapshotsAfterOpen + 1,
    "turn/completed must trigger authoritative /v1/snapshot reconciliation",
  );
});

it("preserves native Codex trailing whitespace across live item-delta chunks without false mismatch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = mkdtempSync(join(tmpdir(), "ch-codex-ws-delta-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new DeltaFakeChChannel());
  const row = host.add("native-ws", root, "Codex Whitespace");
  row.modelProvider = "openai";
  row.status = { type: "active" };
  row.turns = [
    {
      id: "turn-1",
      status: "inProgress",
      items: [
        { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Hi" }] },
        { id: "a-1", type: "agentMessage", text: "Hello " },
      ],
    },
  ];
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  sessions.register(rpc, streams);

  const follow = await openStream(t, streams, "session/follow", {
    address: { sessionId: row.id },
    assistantStream: true,
  });
  await settle();
  const snapshotsAfterOpen = host.snapshots;

  // Host text is "Hello " (length 6), while nativeHeartbeatText trimmed the trailing space locally.
  // Offset 6 must still match and append "world" cleanly with zero snapshot fallback.
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 6,
    delta: "world",
  });
  t.mock.timers.tick(20);
  await settle();
  assert.equal(host.snapshots, snapshotsAfterOpen);

  // Completing the turn reconciles cleanly with zero history rebuild.
  row.status = { type: "idle" };
  row.turns[0] = {
    id: "turn-1",
    status: "completed",
    items: [
      { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Hi" }] },
      { id: "a-1", type: "agentMessage", text: "Hello world" },
    ],
  };
  host.changed(row.id, "turn/completed");
  t.mock.timers.tick(100);
  await settle();
  assert.equal(host.snapshots, snapshotsAfterOpen + 1);
  assert.equal(
    follow.frames.filter((frame) => frame.type === "snapshot").length,
    1,
    "must converge without triggering host/history-changed rebuild",
  );
});

it("discards mismatched offset, missing item/turn, and stale epoch item-delta and immediately self-heals via snapshot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-delta-self-heal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new DeltaFakeChChannel();
  const row = host.add("thread-heal", root, "Self Heal");
  row.status = { type: "active" };
  row.turns = [
    {
      id: "turn-1",
      status: "inProgress",
      items: [
        { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Question" }] },
        { id: "a-1", type: "agentMessage", text: "Hello" },
      ],
    },
  ];
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  sessions.register(rpc, streams);

  const follow = await openStream(t, streams, "session/follow", {
    address: { sessionId: row.id },
    assistantStream: true,
  });
  const readStreamedText = () => {
    let out = "";
    for (const frame of follow.frames) {
      if (frame.type === "snapshot") {
        const stream = (
          frame.assistantStream as
            | { activeAttempt?: { stream?: Array<{ chunk?: { type?: string; text?: string } }> } }
            | undefined
        )?.activeAttempt?.stream;
        if (Array.isArray(stream)) {
          for (const entry of stream) {
            if (entry.chunk?.type === "text-delta") out += entry.chunk.text ?? "";
          }
        }
      } else if (frame.type === "assistant-stream") {
        const chunk = (frame.frame as { chunk?: { type?: string; text?: string } } | undefined)
          ?.chunk;
        if (chunk?.type === "text-delta") out += chunk.text ?? "";
      }
    }
    return out;
  };

  // Case 1: Offset mismatch -> delta discarded, immediate /v1/snapshot reconciles exact Host text.
  const beforeMismatch = host.snapshots;
  row.turns[0]!.items[1] = { id: "a-1", type: "agentMessage", text: "Hello exact world" };
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 99,
    delta: "CORRUPT",
  });
  await waitFor(() => host.snapshots === beforeMismatch + 1);
  await settle();
  assert.equal(readStreamedText(), "Hello exact world");
  assert.equal(
    JSON.stringify(follow.frames).includes("CORRUPT"),
    false,
    "mismatched delta text must never be emitted",
  );

  // Case 2: Missing itemId -> immediate /v1/snapshot reconciles the newly appeared item.
  const beforeMissing = host.snapshots;
  row.turns[0]!.items.push({ id: "a-2", type: "agentMessage", text: "Second bubble" });
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-2",
    kind: "text",
    offset: 0,
    delta: "Second bubble",
  });
  await waitFor(() => host.snapshots === beforeMissing + 1);
  await settle();
  assert.equal(readStreamedText(), "Hello exact worldSecond bubble");

  // Case 3: Stale epoch on item-delta -> discarded and triggers immediate authoritative snapshot.
  const beforeStaleEpoch = host.snapshots;
  row.turns[0]!.items[2] = { id: "a-2", type: "agentMessage", text: "Second bubble healed" };
  host.emitDelta(
    {
      threadId: row.id,
      turnId: "turn-1",
      itemId: "a-2",
      kind: "text",
      offset: "Second bubble".length,
      delta: " WRONG_EPOCH",
    },
    "stale-epoch-id",
  );
  await waitFor(() => host.snapshots === beforeStaleEpoch + 1);
  await settle();
  assert.equal(readStreamedText(), "Hello exact worldSecond bubble healed");
  assert.equal(JSON.stringify(follow.frames).includes("WRONG_EPOCH"), false);
});

it("eliminates streaming CPU storms: 0 forced usage reads, 0 duplicate status broadcasts, incremental compaction/prewarm, and event-driven controls/goals", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = mkdtempSync(join(tmpdir(), "ch-cpu-storm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const img1 = join(root, "first.png");
  const img2 = join(root, "second.png");
  // Minimal 1x1 PNG header bytes so WebImages can stat/register local images cleanly.
  const pngBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  writeFileSync(img1, pngBytes);
  writeFileSync(img2, pngBytes);

  const host = nativeCodex(new DeltaFakeChChannel());
  const row = host.add("native-storm", root, "CPU Storm Test");
  row.modelProvider = "openai";
  row.status = { type: "active" };
  const hugeOutput = "x".repeat(TOOL_OUTPUT_LIMIT + 4096);
  row.turns = [
    {
      id: "turn-done",
      status: "completed",
      items: [
        {
          id: "u-done",
          type: "userMessage",
          content: [
            { type: "text", text: "See image" },
            { type: "localImage", path: img1 },
          ],
        },
        { id: "a-done", type: "agentMessage", text: "Done" },
      ],
    },
    {
      id: "turn-live",
      status: "inProgress",
      items: [
        { id: "u-live", type: "userMessage", content: [{ type: "text", text: "Run big tool" }] },
        {
          id: "c-live",
          type: "commandExecution",
          command: "cat big.log",
          cwd: root,
          aggregatedOutput: hugeOutput,
          exitCode: null,
        },
        { id: "a-live", type: "agentMessage", text: "Working" },
      ],
    },
  ];

  let usageCalls = 0;
  let goalCalls = 0;
  let harnessInspectCalls = 0;
  let threadInspectCalls = 0;
  const originalRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/usage/inspect") usageCalls++;
    if (method === NATIVE_CODEX_GOAL_METHOD) {
      goalCalls++;
      return { goal: null } as T;
    }
    if (method === "codexhost/harness/inspect") harnessInspectCalls++;
    if (method === "codexhost/thread/inspect") threadInspectCalls++;
    return originalRequest<T>(method, params);
  };

  const events = new EventHub(root);
  const statusBroadcasts: Array<{ id: string; running: boolean }> = [];
  const origEmit = events.emit.bind(events);
  events.emit = (event, ...args) => {
    if (event === "api-session/status") {
      statusBroadcasts.push({ id: String(args[0]), running: Boolean(args[1]) });
    }
    return origEmit(event, ...args);
  };

  const dataDir = new DataDir(root);
  const images = new WebImages(dataDir);
  const sessions = new ChSessions(host, new Workspaces(dataDir, root), events, images);
  t.after(() => sessions.close());
  // Spy on ChAttachments.prewarm to measure exact image prewarm invocations.
  const prewarmCalls: Array<readonly ChTurn[]> = [];
  const attachments = (
    sessions as unknown as {
      attachments?: { prewarm: (id: string, turns: readonly ChTurn[]) => Promise<void> };
    }
  ).attachments;
  assert.ok(attachments);
  const origPrewarm = attachments.prewarm.bind(attachments);
  let lastPrewarmDone = Promise.resolve();
  attachments.prewarm = (id, turns) => {
    prewarmCalls.push(turns);
    const done = origPrewarm(id, turns);
    lastPrewarmDone = done;
    return done;
  };

  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  sessions.register(rpc, streams);

  // 1. Rapid session switch cancels deferred initial loadUsage before setImmediate fires.
  const quickFollow = await openStream(t, streams, "session/follow", {
    address: { sessionId: row.id },
  });
  quickFollow.close();
  await settle();
  assert.equal(usageCalls, 0, "rapid switch-away must cancel deferred loadUsage");

  // 2. Real follow opens and triggers initial usage, goal, controls, prewarm, and 1 status broadcast.
  const follow = await openStream(t, streams, "session/follow", {
    address: { sessionId: row.id },
  });
  await settle();
  assert.equal(usageCalls, 1, "initial open reads usage once after setImmediate");
  assert.equal(statusBroadcasts.length, 1);
  assert.deepEqual(statusBroadcasts[0], { id: row.id, running: true });
  assert.equal(prewarmCalls.length, 1, "initial open prewarms turn-done image once");

  const baseUsage = usageCalls;
  const baseGoal = goalCalls;
  const baseHarnessInspect = harnessInspectCalls;
  const baseThreadInspect = threadInspectCalls;
  const basePrewarm = prewarmCalls.length;
  statusBroadcasts.length = 0;

  // 3. Simulate 10 legacy streaming snapshot ticks (older Host without item-delta).
  const view = defined(
    (
      sessions as unknown as {
        threads: {
          view: (id: string) => { lastUpdateFinishedInProgressTurn: boolean } | undefined;
        };
      }
    ).threads.view(row.id),
  );
  for (let tick = 1; tick <= 10; tick++) {
    row.turns[1]!.items[2] = {
      id: "a-live",
      type: "agentMessage",
      text: `Working ${".".repeat(tick)}`,
    };
    host.changed(row.id, "item/agentMessage/delta");
    t.mock.timers.tick(100);
    await settle();
    assert.equal(
      view.lastUpdateFinishedInProgressTurn,
      false,
      "in-progress streaming ticks must not trigger full-log tool compaction",
    );
  }

  assert.equal(usageCalls, baseUsage, "0 loadUsage calls during streaming ticks");
  assert.equal(
    statusBroadcasts.length,
    0,
    "0 duplicate api-session/status broadcasts when running unchanged",
  );
  assert.equal(goalCalls, baseGoal, "0 nativeGoals.refresh calls during streaming ticks");
  assert.equal(
    harnessInspectCalls,
    baseHarnessInspect,
    "0 loadControls calls during streaming ticks",
  );
  assert.equal(
    threadInspectCalls,
    baseThreadInspect,
    "0 thread/inspect calls during streaming ticks",
  );
  assert.equal(
    prewarmCalls.length,
    basePrewarm,
    "0 repeated prewarmImages calls on unchanged turns",
  );

  // 4. Usage event refreshes usage; goal event refreshes goal; new image prewarms ONLY the new image.
  host.changed(row.id, "codexhost/thread/usage/updated");
  await settle();
  assert.equal(usageCalls, baseUsage + 1, "usage notification triggers usage inspect");

  host.changed(row.id, "thread/goal/updated");
  t.mock.timers.tick(100);
  await settle();
  assert.equal(goalCalls, baseGoal + 1, "goal notification triggers nativeGoals.refresh");

  row.turns[1]!.items.push({ id: "img-new", type: "imageView", path: img2 });
  host.changed(row.id, "item/completed");
  t.mock.timers.tick(100);
  await settle();
  await lastPrewarmDone;
  await settle();
  assert.equal(prewarmCalls.length, basePrewarm + 1, "only newly seen image triggers prewarm");
  assert.equal(prewarmCalls.at(-1)?.length, 1);
  assert.equal(prewarmCalls.at(-1)?.[0]?.items.length, 1);

  // 5. Completing the turn flips status ONCE, compacts tool output ONCE, and refreshes usage ONCE.
  row.status = { type: "idle" };
  row.turns[1] = {
    id: "turn-live",
    status: "completed",
    items: [
      { id: "u-live", type: "userMessage", content: [{ type: "text", text: "Run big tool" }] },
      {
        id: "c-live",
        type: "commandExecution",
        command: "cat big.log",
        cwd: root,
        aggregatedOutput: hugeOutput,
        exitCode: 0,
      },
      { id: "a-live", type: "agentMessage", text: "Working .......... Finished!" },
      { id: "img-new", type: "imageView", path: img2 },
    ],
  };
  host.changed(row.id, "turn/completed");
  t.mock.timers.tick(100);
  await settle(20);
  const currentView = defined(
    (
      sessions as unknown as {
        threads: {
          view: (id: string) => { lastUpdateFinishedInProgressTurn: boolean } | undefined;
        };
      }
    ).threads.view(row.id),
  );
  assert.equal(currentView, view, "turn completion must converge in-place without rebuilding view");
  assert.equal(
    currentView.lastUpdateFinishedInProgressTurn,
    true,
    "turn completion triggers incremental compaction",
  );
  assert.deepEqual(statusBroadcasts, [{ id: row.id, running: false }]);
  assert.equal(usageCalls, baseUsage + 2, "turn/completed refreshes usage");
  follow.close();
});

it("fast-path session/prompt skips redundant thread/inspect and blocking view() for existing threads and new drafts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-fast-send-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new DeltaFakeChChannel();
  const existing = host.add("existing-thread", root, "Existing");
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  sessions.register(rpc, streams);

  // Warm cached ownership via session/list.
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);

  // Block host.snapshot completely to prove session/prompt NEVER awaits view().
  const never = Promise.withResolvers<void>();
  t.after(() => never.resolve());
  host.delaySnapshot = () => never.promise;
  host.requests.length = 0;

  // 1. Existing thread prompt: 0 thread/inspect calls and resolves immediately without awaiting snapshot.
  const sentExisting = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: existing.id,
        content: [{ type: "text", text: "Fast follow-up" }],
      },
    },
  });
  assert.deepEqual(sentExisting, { ok: true, value: { accepted: true } });
  assert.equal(
    host.requests.filter((r) => r.method === "codexhost/thread/inspect").length,
    0,
    "existing thread with cached ownership must skip pre-send thread/inspect",
  );
  assert.equal(
    host.requests.filter((r) => r.method === "turn/start").length,
    1,
    "turn/start dispatched directly",
  );

  // 2. New draft prompt: 0 thread/inspect calls and resolves immediately without awaiting snapshot.
  const created = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(created.ok);
  const draftId = (created.value as { sessionId: string }).sessionId;
  host.requests.length = 0;

  const sentDraft = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: draftId,
        content: [{ type: "text", text: "First message on draft" }],
      },
    },
  });
  assert.deepEqual(sentDraft, { ok: true, value: { accepted: true } });
  assert.equal(
    host.requests.filter((r) => r.method === "codexhost/thread/inspect").length,
    1,
    "new draft commit confirms ownership once and skips the second pre-send thread/inspect",
  );
  assert.equal(host.requests.filter((r) => r.method === "thread/start").length, 1);
  assert.equal(host.requests.filter((r) => r.method === "turn/start").length, 1);
});

it("serves routine session/list from live-synced memory catalog with 0 Host RPCs until ChRealtime invalidates it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-memory-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new DeltaFakeChChannel();
  const row = host.add("mem-thread", root, "Initial Title");
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new CapturingStreams());

  // First call warms the in-memory catalog.
  const first = await rpc.dispatch("session/list", { args: {} });
  assert.ok(first.ok);
  host.requests.length = 0;

  // Five routine session/list calls must hit 0 Host RPCs.
  for (let i = 0; i < 5; i++) {
    const res = await rpc.dispatch("session/list", { args: {} });
    assert.ok(res.ok);
    assert.equal(
      (res.value as { items: Array<{ sessionId: string }> }).items[0]?.sessionId,
      row.id,
    );
  }
  assert.equal(host.requests.length, 0, "routine session/list must serve from memory with 0 RPCs");

  // Realtime invalidation marks catalog dirty so the next list reconciles once, then caches again.
  row.name = "Updated Title";
  host.changed(row.id, "thread/name/updated");
  const refreshed = await rpc.dispatch("session/list", { args: {} });
  assert.ok(refreshed.ok);
  assert.equal(
    (
      refreshed.value as {
        items: Array<{ projections: { values: { title: string } } }>;
      }
    ).items[0]?.projections.values.title,
    "Updated Title",
  );
  assert.ok(host.requests.length > 0, "invalidated catalog must reconcile with Host");

  host.requests.length = 0;
  const cachedAgain = await rpc.dispatch("session/list", { args: {} });
  assert.ok(cachedAgain.ok);
  assert.equal(host.requests.length, 0, "catalog serves from memory again after reconciliation");
});

it("RemoteSessions followPeer delivers cached SWR frame immediately, cancels on rapid switch, skips redundant Peer reads on plain-text send, and deduplicates status broadcasts", async (t) => {
  const hostId = "remote-peer:swr-fast";
  const epoch = randomUUID();
  const listeners = new Set<(update: HostClientUpdate) => void>();
  const row: ChThread = {
    id: "peer-thread-1",
    cwd: "/remote/repo",
    name: "Peer Thread",
    modelProvider: "openai",
    historyMode: "paginated",
    createdAt: 100,
    updatedAt: 200,
    status: { type: "active" },
    turns: [
      {
        id: "t-1",
        status: "completed",
        items: [
          { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Hello peer" }] },
          { id: "a-1", type: "agentMessage", text: "Hi from peer" },
        ],
      },
    ],
  };

  let snapshotCalls = 0;
  let holdSnapshot: Promise<void> | undefined;
  let snapshotStarted: (() => void) | undefined;
  const rpcMethods: string[] = [];

  const transport: PeerChTransport = {
    async post<T>(route: "rpc" | "snapshot" | "respond", body: object): Promise<T> {
      const input = body as Record<string, unknown>;
      if (route === "snapshot") {
        snapshotCalls++;
        snapshotStarted?.();
        if (holdSnapshot) await holdSnapshot;
        return {
          cursor: { epoch, sequence: 1 },
          thread: { ...structuredClone(row), turns: [] },
          turnsPage: {
            data: structuredClone(row.turns.slice(-5).reverse()),
            nextCursor: null,
          },
          configuration: { effectiveModel: { id: "native" } },
          queue: { items: [], pausedReason: null },
          interactions: [],
        } as T;
      }
      if (route === "respond") return { resolved: true } as T;
      const method = String(input.method);
      rpcMethods.push(method);
      if (method === "codexhost/thread/catalog/read") {
        return {
          threads: [{ ...structuredClone(row), turns: [] }],
          archivedThreadIds: [],
          ownership: [{ threadId: row.id, owner: "codex" }],
          officialCursor: { live: null },
        } as T;
      }
      if (method === "codexhost/thread/tree/read") return { parents: {} } as T;
      if (method === "codexhost/harness/plugins/list") return { plugins: [] } as T;
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: {
            models: [{ ref: { id: "native" }, label: "Native" }],
            defaultModel: { id: "native" },
            thinkingOptions: [],
          },
          capabilities: {
            configuration: {
              selectModel: false,
              selectThinkingOption: false,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        } as T;
      }
      if (method === "codexhost/thread/pins/list") return { threadIds: [] } as T;
      if (method === "codexhost/thread/projects/read") {
        return { projects: [], assignments: {}, projectless: [] } as T;
      }
      if (method === "codexhost/thread/sections/list") return { sections: [] } as T;
      if (method === "codexhost/thread/ownership/list") {
        return { threads: [{ threadId: row.id, owner: "codex" }] } as T;
      }
      if (method === "codexhost/thread/inspect") {
        return { threadId: row.id, owner: "codex", effectiveModel: { id: "native" } } as T;
      }
      if (method === "turn/start") return { turn: { id: "t-2" } } as T;
      return {} as T;
    },
    subscribe(listener) {
      listeners.add(listener);
      listener({ type: "connection", online: true });
      listener({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true });
      return () => {
        listeners.delete(listener);
      };
    },
    manifest: () => ({
      version: "1.0.0",
      platform: "darwin",
      hostname: "peer-swr",
      epoch,
      projects: [{ id: "proj-1", name: "Repo", path: "/remote/repo", threadIds: [] }],
    }),
  };

  const client = new PeerChHostClient(transport);
  const source = new PeerThreadSource({
    hostId,
    host: client,
    onCatalogChanged: () => undefined,
    onThreadChanged: () => undefined,
    onConnection: () => undefined,
  });
  t.after(() => source.close());
  const provider: RemotePeerProvider = {
    source: (id) => (id === hostId ? source : undefined),
  };

  const events = new EventHub("peer-swr-test");
  const statusBroadcasts: Array<{ id: string; running: boolean }> = [];
  const origEmit = events.emit.bind(events);
  events.emit = (event, ...args) => {
    if (event === "api-session/status") {
      statusBroadcasts.push({ id: String(args[0]), running: Boolean(args[1]) });
    }
    return origEmit(event, ...args);
  };

  const ops: Array<{ kind: string; text?: string }> = [];
  const remote = new RemoteSessions(
    events,
    async (op) => {
      ops.push({ kind: op.kind, ...("text" in op ? { text: op.text } : {}) });
      if (op.kind === "hosts") return [{ hostId, online: true }];
      return { accepted: true };
    },
    undefined,
    provider,
  );
  t.after(() => remote.close());
  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  rpc.register("session/list", () => ({ items: [], archivedSessionIds: [] }));
  rpc.register("session/prompt", () => ({ accepted: true }));
  streams.register("session/follow", () => undefined);
  remote.install(rpc, streams);

  await remote.refresh();
  await settle();
  const sessionId = remoteSessionId(hostId, row.id);
  const snapshotsBeforeFirstFollow = snapshotCalls;

  // 1. First follow populates cache and emits initial running=true status ONCE.
  const firstFollow = await openStream(t, streams, "session/follow", {
    address: { sessionId },
  });
  assert.equal(firstFollow.frames[0]?.type, "snapshot");
  assert.equal(snapshotCalls, snapshotsBeforeFirstFollow + 1);
  assert.deepEqual(statusBroadcasts, [{ id: sessionId, running: true }]);
  firstFollow.close();

  // 2. Rapid switch-away on cached Peer thread: cached snapshot pushed synchronously on tick 0,
  //    and closing immediately cancels the background SWR snapshot (0 remote RPCs).
  const snapshotsBeforeRapid = snapshotCalls;
  const rapidFollow = await openStream(t, streams, "session/follow", {
    address: { sessionId },
  });
  assert.equal(
    rapidFollow.frames[0]?.type,
    "snapshot",
    "cached SWR snapshot must arrive on tick 0",
  );
  rapidFollow.close();
  await settle();
  assert.equal(
    snapshotCalls,
    snapshotsBeforeRapid,
    "closing before setImmediate must cancel background SWR reconciliation",
  );

  // 3. Real SWR reopen: delivers cached frame immediately while remote snapshot is blocked,
  //    then streams the new turn once background reconciliation completes (with 0 duplicate status).
  row.turns.push({
    id: "t-2",
    status: "completed",
    items: [
      { id: "u-2", type: "userMessage", content: [{ type: "text", text: "While away" }] },
      { id: "a-2", type: "agentMessage", text: "Reconciled reply" },
    ],
  });
  const swrGate = Promise.withResolvers<void>();
  const swrStarted = Promise.withResolvers<void>();
  t.after(() => swrGate.resolve());
  holdSnapshot = swrGate.promise;
  snapshotStarted = () => swrStarted.resolve();
  statusBroadcasts.length = 0;

  const swrFollow = await openStream(t, streams, "session/follow", {
    address: { sessionId },
  });
  assert.equal(
    swrFollow.frames[0]?.type,
    "snapshot",
    "SWR follow must push cached snapshot before remote snapshot resolves",
  );
  await swrStarted.promise;
  holdSnapshot = undefined;
  snapshotStarted = undefined;
  swrGate.resolve();
  await waitFor(() =>
    swrFollow.frames.some((frame) => JSON.stringify(frame).includes("Reconciled reply")),
  );
  assert.equal(
    statusBroadcasts.length,
    0,
    "unchanged running=true during SWR reconcile must emit 0 duplicate api-session/status frames",
  );

  // 4. Transition to idle on next reconcile emits running=false ONCE; plain-text Peer send
  //    then dispatches directly with 0 pre-send and 0 post-send full history snapshot reads.
  row.status = { type: "idle" };
  await remote.read(sessionId, true);
  assert.deepEqual(statusBroadcasts, [{ id: sessionId, running: false }]);
  statusBroadcasts.length = 0;

  const snapshotsBeforeSend = snapshotCalls;
  ops.length = 0;
  const blockedPostSend = Promise.withResolvers<void>();
  t.after(() => blockedPostSend.resolve());
  holdSnapshot = blockedPostSend.promise;

  const sent = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId,
        content: [{ type: "text", text: "Fast peer message" }],
      },
    },
  });
  assert.deepEqual(sent, { ok: true, value: { accepted: true } });
  assert.equal(
    snapshotCalls,
    snapshotsBeforeSend,
    "Peer plain-text prompt must fire 0 pre-send and 0 post-send snapshot reads",
  );
  assert.deepEqual(ops, [{ kind: "prompt", text: "Fast peer message" }]);
  assert.equal(statusBroadcasts.length, 0);
  swrFollow.close();
});

it("auto-registers item/started agentMessage on offset 0 and buffers in-flight deltas without snapshot starvation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-live-delta-autostart-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new DeltaFakeChChannel();
  const row = host.add("thread-autostart", root, "AutoStart Thread");
  row.status = { type: "active" };
  row.turns = [
    {
      id: "turn-1",
      status: "inProgress",
      items: [
        { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Stream after tools" }] },
        {
          id: "c-1",
          type: "commandExecution",
          command: "echo done",
          cwd: root,
          aggregatedOutput: "done\n",
          exitCode: 0,
          status: "completed",
        },
      ],
    },
  ];
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new CapturingStreams();
  sessions.register(rpc, streams);

  const follow = await openStream(t, streams, "session/follow", {
    address: { sessionId: row.id },
    assistantStream: true,
  });
  await settle();
  const snapshotsAfterOpen = host.snapshots;
  follow.frames.length = 0;

  // 1. Brand-new agentMessage announced via item/started hits O(1) fastpath on token 0 with 0 snapshots.
  const finalItem = { id: "a-new", type: "agentMessage", text: "" };
  row.turns[0]!.items.push(finalItem);
  host.changed(row.id, "item/started");
  const tokens = ["First ", "second ", "third ", "fourth."];
  let offset = 0;
  for (const tok of tokens) {
    finalItem.text += tok;
    host.changed(row.id, "item/agentMessage/delta");
    host.emitDelta({
      threadId: row.id,
      turnId: "turn-1",
      itemId: "a-new",
      kind: "text",
      offset,
      delta: tok,
    });
    offset += tok.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 130));
  assert.equal(
    host.snapshots,
    snapshotsAfterOpen,
    "item/started + streaming text deltas must require 0 /v1/snapshot calls",
  );
  const streamed = follow.frames
    .filter((f) => f.type === "assistant-stream")
    .map((f) => (f.frame as { chunk?: { type?: string; text?: string } } | undefined)?.chunk)
    .filter(
      (c): c is { type: string; text: string } =>
        c?.type === "text-delta" && typeof c.text === "string",
    )
    .map((c) => c.text)
    .join("");
  assert.equal(streamed, "First second third fourth.");

  // 2. Deltas arriving while a structural snapshot is in flight are buffered and replayed by offset
  //    (with overlap trimming) instead of triggering a follow-up snapshot loop.
  const gate = Promise.withResolvers<void>();
  let snapHasStarted = false;
  t.after(() => gate.resolve());
  host.delaySnapshot = async () => {
    snapHasStarted = true;
    await gate.promise;
  };
  const snapsBeforeStructural = host.snapshots;
  // Trigger a structural reconcile (e.g. a prior tool completed)
  host.changed(row.id, "item/completed");
  await waitFor(() => snapHasStarted);

  // Snapshot captures text up through " Fifth", while " Sixth" arrives after snapshot started.
  const fifth = " Fifth";
  const sixth = " Sixth";
  finalItem.text += fifth;
  host.changed(row.id, "item/agentMessage/delta");
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-new",
    kind: "text",
    offset,
    delta: fifth,
  });
  offset += fifth.length;

  // Release snapshot (which now includes `fifth`), while `sixth` was buffered in flight.
  finalItem.text += sixth;
  host.changed(row.id, "item/agentMessage/delta");
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-new",
    kind: "text",
    offset,
    delta: sixth,
  });
  offset += sixth.length;

  host.delaySnapshot = undefined;
  gate.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 150));

  assert.equal(
    host.snapshots,
    snapsBeforeStructural + 1,
    "buffered in-flight deltas must replay by offset with 0 follow-up snapshots",
  );
  const streamedAfterReplay = follow.frames
    .filter((f) => f.type === "assistant-stream")
    .map((f) => (f.frame as { chunk?: { type?: string; text?: string } } | undefined)?.chunk)
    .filter(
      (c): c is { type: string; text: string } =>
        c?.type === "text-delta" && typeof c.text === "string",
    )
    .map((c) => c.text)
    .join("");
  assert.equal(streamedAfterReplay, "First second third fourth. Fifth Sixth");

  // 3. Partial overlap from held-back Markdown backtick (`codexhostNativeText` ahead of wire offset)
  //    trims the already-present prefix cleanly with 0 snapshots.
  const snapsBeforeOverlap = host.snapshots;
  finalItem.text += " `";
  // Simulate a snapshot or local view already containing " `" while wire emits "`code`" at offset+1
  const backtickStart = offset;
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-new",
    kind: "text",
    offset: backtickStart,
    delta: " `",
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  // Wire emits "`code`" starting at backtickStart + 1 (overlapping the already-present "`")
  finalItem.text += "code`";
  host.emitDelta({
    threadId: row.id,
    turnId: "turn-1",
    itemId: "a-new",
    kind: "text",
    offset: backtickStart + 1,
    delta: "`code`",
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(host.snapshots, snapsBeforeOverlap, "matching prefix overlap must stay on fastpath");
  const streamedFinal = follow.frames
    .filter((f) => f.type === "assistant-stream")
    .map((f) => (f.frame as { chunk?: { type?: string; text?: string } } | undefined)?.chunk)
    .filter(
      (c): c is { type: string; text: string } =>
        c?.type === "text-delta" && typeof c.text === "string",
    )
    .map((c) => c.text)
    .join("");
  assert.equal(streamedFinal, "First second third fourth. Fifth Sixth `code`");
});

it("preserves non-delta refreshes and sibling item/started snapshots when accepting item-delta, and bounds buffered deltas by UTF-8 bytes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const host = new DeltaFakeChChannel();
  const threadId = "thread-realtime-scope";
  const reconciles: Array<ChRealtimeThreadTrigger | undefined> = [];
  let releaseReconcile: (() => void) | undefined;
  const startedItems = new Set<string>();
  const realtime = new ChRealtime(host.realtime, {
    thread: async (_id, trigger) => {
      reconciles.push(trigger);
      if (releaseReconcile) {
        const wait = new Promise<void>((resolve) => {
          releaseReconcile = resolve;
        });
        await wait;
      }
    },
    delta: (event, options) => {
      if (options?.allowStart && event.offset === 0 && !startedItems.has(event.itemId)) {
        startedItems.add(event.itemId);
        options.onAutoStart?.();
      }
      return true;
    },
    usage: () => {},
    catalog: async () => {},
    connection: () => {},
    reset: () => {},
    error: (_id, error) => {
      throw error;
    },
  });
  t.after(() => realtime.close());
  realtime.follow(threadId);
  t.mock.timers.tick(100);
  await settle();
  reconciles.length = 0;

  // 1. ui-cards-changed must survive an accepted item-delta before the debounce fires.
  for (const listener of host.listeners) {
    listener({
      type: "ui-cards-changed",
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      cardId: "card-1",
      threadId,
    });
  }
  host.emitDelta({
    threadId,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 0,
    delta: "hello",
  });
  t.mock.timers.tick(100);
  await settle();
  assert.equal(reconciles.length, 1);
  assert.equal(reconciles[0]?.uiCardsChanged, true);
  reconciles.length = 0;

  // 2. invalidate() must survive an accepted item-delta before the debounce fires.
  realtime.invalidate(threadId);
  host.emitDelta({
    threadId,
    turnId: "turn-1",
    itemId: "a-1",
    kind: "text",
    offset: 5,
    delta: " world",
  });
  t.mock.timers.tick(100);
  await settle();
  assert.equal(reconciles.length, 1);
  reconciles.length = 0;

  // 3. Text item A + tool item B both announce item/started: A's offset-0 delta must not cancel B's reconcile.
  host.changed(threadId, "item/started");
  host.changed(threadId, "item/started");
  host.emitDelta({
    threadId,
    turnId: "turn-1",
    itemId: "a-new-1",
    kind: "text",
    offset: 0,
    delta: "token",
  });
  t.mock.timers.tick(100);
  await settle();
  assert.equal(reconciles.length, 1, "sibling item/started B must still reconcile");
  reconciles.length = 0;

  // 4. Already-started item A emitting offset 0 must not consume tool item B's pending item/started.
  startedItems.add("a-existing");
  host.changed(threadId, "item/started");
  host.emitDelta({
    threadId,
    turnId: "turn-1",
    itemId: "a-existing",
    kind: "text",
    offset: 0,
    delta: "more",
  });
  t.mock.timers.tick(100);
  await settle();
  assert.equal(reconciles.length, 1, "existing item delta must not cancel pending item/started");
  reconciles.length = 0;

  // 5. ui-cards-changed arriving during an in-flight reconcile survives buffered delta replay,
  //    and UTF-8 byte length (>256 KiB) overflows even when UTF-16 .length is under 256 KiB.
  let hold = () => {};
  releaseReconcile = () => {};
  host.changed(threadId, "item/completed");
  t.mock.timers.tick(100);
  await settle();
  hold = releaseReconcile;
  releaseReconcile = undefined;
  assert.equal(reconciles.length, 1);
  for (const listener of host.listeners) {
    listener({
      type: "ui-cards-changed",
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      cardId: "card-2",
      threadId,
    });
  }
  host.emitDelta({
    threadId,
    turnId: "turn-1",
    itemId: "a-existing",
    kind: "text",
    offset: 4,
    delta: " buffered",
  });
  hold();
  await settle();
  t.mock.timers.tick(100);
  await settle();
  assert.equal(reconciles.length, 2);
  assert.equal(reconciles[1]?.uiCardsChanged, true);
  reconciles.length = 0;

  releaseReconcile = () => {};
  host.changed(threadId, "item/completed");
  t.mock.timers.tick(100);
  await settle();
  hold = releaseReconcile;
  releaseReconcile = undefined;
  // 100,000 CJK chars = 100,000 UTF-16 code units (<256 KiB), but 300,000 UTF-8 bytes (>256 KiB).
  host.emitDelta({
    threadId,
    turnId: "turn-1",
    itemId: "a-existing",
    kind: "text",
    offset: 13,
    delta: "汉".repeat(100_000),
  });
  hold();
  await settle();
  t.mock.timers.tick(0);
  await settle();
  assert.equal(reconciles.length, 2, "UTF-8 byte overflow must schedule immediate reconcile");
});
