import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createBrowserWebSocketServer } from "../src/browser-websocket.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
} from "../src/transport.ts";
import { StateVectorTracker } from "../src/state-vector.ts";
import { ProjectAccess } from "../src/project-access.ts";
import { DataDir } from "../src/store.ts";
import { Workspaces } from "../src/workspaces.ts";

async function connect(t: TestContext, handler: StreamHandler, project?: ProjectAccess) {
  const registry = new StreamRegistry();
  registry.register("test/duplex", handler);
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (socket) => registry.attach(socket, false, false, project));
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  t.after(async () => {
    socket.terminate();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const frames: Array<{
    streamId: string;
    type: string;
    value?: unknown;
    error?: { code: string; details: object };
  }> = [];
  socket.on("message", (data) => frames.push(JSON.parse(String(data))));
  await once(socket, "open");
  const send = (value: object) => socket.send(JSON.stringify(value));
  const open = (streamId: string) =>
    send({ type: "open", streamId, endpoint: "test/duplex", payload: { args: {} } });
  const wait = async (predicate: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() > deadline)
        throw new Error(`mux assertion timed out: ${JSON.stringify(frames)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { socket, send, open, frames, wait, registry };
}

it("closes both directions of project fallback streams when a session leaves", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mux-project-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaces = new Workspaces(new DataDir(root), root);
  const { workspaceId } = workspaces.attachSession("member", undefined, root);
  workspaces.attachSession("sibling", workspaceId, root);
  const h = await connect(t, assert.fail, new ProjectAccess(workspaces, workspaceId));
  const sinks = new Map<string, Parameters<StreamHandler>[1]>();
  const inputs: unknown[] = [];
  h.registry.setFallback((_endpoint, _args, sink) => {
    sinks.set(sink.id, sink);
    void (async () => {
      for await (const input of sink.input!.items) inputs.push(input);
    })();
    sink.push("connected");
    return true;
  });
  const open = (streamId: string, endpoint: string, args: object) =>
    h.send({ type: "open", streamId, endpoint, payload: { args } });
  open("term", "terminal/attach", { agentId: "member" });
  open("watch", "workspaceFiles/changes", { workspaceFileScopeId: "member" });
  open("other", "terminal/attach", { agentId: "sibling" });
  h.send({ type: "item", streamId: "term", value: "before" });
  await h.wait(() => h.frames.length === 3 && inputs.length === 1);
  workspaces.detachSession("member");
  h.send({ type: "item", streamId: "term", value: "after" });
  for (const sink of sinks.values()) sink.push("later");
  h.send({ type: "item", streamId: "other", value: "still here" });
  await h.wait(() => inputs.includes("still here") && h.frames.some((f) => f.value === "later"));
  assert.deepEqual(inputs, ["before", "still here"]);
  assert.deepEqual(
    h.frames.filter((f) => f.value === "later").map((f) => f.streamId),
    ["other"],
  );
  assert.ok(sinks.get("term")?.closed && sinks.get("watch")?.closed);
  assert.equal(sinks.get("other")?.closed, false);
});

it("answers application heartbeats without opening a logical stream or invoking a handler", async (t) => {
  let called = false;
  const h = await connect(t, () => {
    called = true;
  });
  h.send({ type: "ping", streamId: "probe-1" });
  await h.wait(() => h.frames.length === 1);
  assert.deepEqual(h.frames[0], { type: "pong", streamId: "probe-1" });
  assert.equal(called, false);
  h.open("healthy");
  await h.wait(() => called);
  h.send({ type: "ping", streamId: "probe-2" });
  await h.wait(() => h.frames.length === 2);
  assert.deepEqual(h.frames[1], { type: "pong", streamId: "probe-2" });
});

it("preserves a history failure code on the browser stream", async (t) => {
  const h = await connect(t, () => {
    throw new RpcError("remote/history-too-large", "Open the oversized Turn in Codex Desktop");
  });
  h.open("history");
  await h.wait(() => h.frames.length === 1);
  assert.deepEqual(h.frames[0], {
    type: "error",
    streamId: "history",
    error: {
      code: "remote/history-too-large",
      message: "Open the oversized Turn in Codex Desktop",
      details: {},
    },
  });
});

it("buffers ordered input while a consumer is paused and half-closes without dropping output", async (t) => {
  const release = Promise.withResolvers<undefined>();
  const received: unknown[] = [];
  let inputEnded = false;
  const h = await connect(t, async (_args, sink) => {
    assert.ok(sink.input);
    sink.push(sink.input.window);
    await release.promise;
    for await (const value of sink.input.items) received.push(value);
    inputEnded = true;
    sink.push("final-output");
    sink.end();
  });
  t.after(() => release.resolve(undefined));
  h.open("ordered");
  await h.wait(() => h.frames.length === 1);
  assert.deepEqual(h.frames[0]?.value, {
    maxBytes: 262_144,
    frameOverheadBytes:
      Buffer.byteLength(JSON.stringify({ type: "item", streamId: "ordered", value: null })) - 4,
  });
  const expected = Array.from({ length: 1000 }, (_, sequence) => ({ sequence, text: "中\n\\文" }));
  for (const value of expected) h.send({ type: "item", streamId: "ordered", value });
  h.send({ type: "end", streamId: "ordered" });
  assert.equal(inputEnded, false);
  release.resolve(undefined);
  await h.wait(() => h.frames.some((frame) => frame.type === "end"));
  assert.deepEqual(received, expected);
  assert.equal(h.frames.at(-2)?.value, "final-output");
});

it("bounds encoded input per stream and isolates overflow from other streams", async (t) => {
  const h = await connect(t, (_args, sink) => {
    sink.push("ready");
  });
  h.open("overflow");
  h.open("healthy");
  await h.wait(() => h.frames.length === 2);
  // JSON escaping, not just raw text bytes, consumes the advertised inbox budget.
  h.send({ type: "item", streamId: "overflow", value: "\n".repeat(140_000) });
  await h.wait(() => h.frames.some((frame) => frame.type === "error"));
  const error = h.frames.find((frame) => frame.type === "error");
  assert.equal(error?.streamId, "overflow");
  assert.equal(error?.error?.code, "gateway/uplink-overflow");
  assert.deepEqual(error?.error?.details, { endpoint: "test/duplex" });
  assert.equal(h.socket.readyState, WebSocket.OPEN);
  assert.ok(!h.frames.some((frame) => frame.streamId === "healthy" && frame.type === "error"));
});

it("rejects input after a half-close and releases pending reads on cancel, duplicate open and socket close", async (t) => {
  const ended = new Set<string>();
  const closed = new Set<string>();
  const h = await connect(t, async (_args, sink) => {
    assert.ok(sink.input);
    sink.onClose(() => {
      closed.add(sink.id);
    });
    sink.push("ready");
    for await (const value of sink.input.items) {
      void value;
    }
    ended.add(sink.id);
    // Keep output open after Client end, as a still-running terminal does.
  });
  h.open("half");
  await h.wait(() => h.frames.length === 1);
  h.send({ type: "end", streamId: "half" });
  await h.wait(() => ended.has("half"));
  assert.equal(closed.has("half"), false);
  h.send({ type: "item", streamId: "half", value: "late" });
  await h.wait(() => closed.has("half"));
  assert.equal(
    h.frames.find((frame) => frame.streamId === "half" && frame.type === "error")?.error?.code,
    "gateway/protocol",
  );

  h.open("cancelled");
  h.send({ type: "cancel", streamId: "cancelled" });
  await h.wait(() => ended.has("cancelled") && closed.has("cancelled"));
  h.open("duplicate");
  h.open("duplicate");
  await h.wait(() => ended.has("duplicate") && closed.has("duplicate"));
  h.open("disconnected");
  await h.wait(() => h.frames.some((frame) => frame.streamId === "disconnected"));
  h.socket.close();
  await h.wait(() => ended.has("disconnected") && closed.has("disconnected"));
});

it("attaches monotonic stateVector to $events ready frames and tracks subsystem mutations", async (t) => {
  const tracker = new StateVectorTracker();
  const observed: Array<{ key: string; rev: number }> = [];
  const unsubscribe = tracker.subscribe((snapshot, key) => {
    observed.push({ key, rev: snapshot[key] });
  });
  t.after(() => unsubscribe());

  const rpc = new RpcRegistry(tracker);
  rpc.register("workspace/rename", () => ({ ok: true }));
  rpc.register("session/list", () => ({ items: [] }));
  rpc.register("settings/update", () => ({ saved: true }));

  const events = new EventHub("/Users/test", tracker);
  const registry = new StreamRegistry({ pingIntervalMs: 0 });
  registry.register("$events", events.handler);

  // Read-only RPC does not bump any revision; mutating RPCs and events bump their exact keys.
  await rpc.dispatch("session/list", { args: {} });
  assert.deepEqual(observed, []);
  await rpc.dispatch("workspace/rename", { args: {} });
  await rpc.dispatch("settings/update", { args: {} });
  events.emit("api-session/added", { sessionId: "s1" });
  const pending = events.invoke("user-questions/request", "s1", { prompt: "approve?" });
  pending.cancel();
  await pending.result.catch(() => undefined);

  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (socket) => registry.attach(socket));
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  t.after(async () => {
    registry.close();
    socket.terminate();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const frames: Array<{ type: string; streamId: string; value?: Record<string, unknown> }> = [];
  socket.on("message", (data) => frames.push(JSON.parse(String(data))));
  await once(socket, "open");
  socket.send(
    JSON.stringify({ type: "open", streamId: "ev-1", endpoint: "$events", payload: { args: {} } }),
  );

  const deadline = Date.now() + 5_000;
  while (frames.length === 0) {
    if (Date.now() > deadline) throw new Error("timed out waiting for $events ready frame");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(frames[0]?.value?.type, "ready");
  assert.deepEqual(frames[0]?.value?.stateVector, {
    catalogRev: 1,
    workspaceRev: 1,
    settingsRev: 1,
    modelsRev: 0,
    extensionsRev: 0,
    groupsRev: 0,
    permissionsRev: 2,
  });
});

it("reclaims unresponsive ghost sockets via native WS ping/pong sweep and guards outbound bufferedAmount", async (t) => {
  // 1. Native WS ping/pong sweep: a ghost socket that ignores pings is terminated & its streams close.
  const sweepRegistry = new StreamRegistry({ pingIntervalMs: 30 });
  const closedStreams = new Set<string>();
  sweepRegistry.register("test/keepopen", (_args, sink) => {
    sink.onClose(() => closedStreams.add(sink.id));
    sink.push("hello");
  });

  const ghostListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let ghostTerminated = false;
  let ghostPingCount = 0;
  const ghostSocket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = ghostListeners.get(event) ?? [];
      list.push(listener);
      ghostListeners.set(event, list);
    },
    send() {},
    ping() {
      ghostPingCount += 1;
      // Ghost socket intentionally never emits "pong".
    },
    terminate() {
      ghostTerminated = true;
      this.readyState = 3;
      for (const listener of ghostListeners.get("close") ?? []) listener();
    },
    close() {
      this.terminate();
    },
  };
  t.after(() => sweepRegistry.close());
  sweepRegistry.attach(ghostSocket as unknown as WebSocket);
  for (const listener of ghostListeners.get("message") ?? []) {
    listener(
      JSON.stringify({
        type: "open",
        streamId: "ghost-stream",
        endpoint: "test/keepopen",
        payload: { args: {} },
      }),
    );
  }

  const deadline = Date.now() + 2_000;
  while (!ghostTerminated) {
    if (Date.now() > deadline) throw new Error("timed out waiting for ghost socket termination");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(ghostPingCount >= 1);
  assert.equal(closedStreams.has("ghost-stream"), true);

  // 2. Outbound bufferedAmount backpressure guard terminates a stalled socket cleanly.
  const bpRegistry = new StreamRegistry({ pingIntervalMs: 0, maxBufferedAmountBytes: 128 });
  let bpTerminated = false;
  let bpStreamClosed = false;
  let bpSendCount = 0;
  const bpListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let capturedSink: { push(value: unknown): void } | undefined;
  bpRegistry.register("test/burst", (_args, sink) => {
    capturedSink = sink;
    sink.onClose(() => {
      bpStreamClosed = true;
    });
  });
  const bpSocket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 256,
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = bpListeners.get(event) ?? [];
      list.push(listener);
      bpListeners.set(event, list);
    },
    send() {
      bpSendCount += 1;
    },
    terminate() {
      bpTerminated = true;
      this.readyState = 3;
      for (const listener of bpListeners.get("close") ?? []) listener();
    },
    close() {
      this.terminate();
    },
  };
  bpRegistry.attach(bpSocket as unknown as WebSocket);
  for (const listener of bpListeners.get("message") ?? []) {
    listener(
      JSON.stringify({
        type: "open",
        streamId: "bp-stream",
        endpoint: "test/burst",
        payload: { args: {} },
      }),
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(capturedSink);
  capturedSink.push("oversized-burst");
  assert.equal(bpTerminated, true);
  assert.equal(bpStreamClosed, true);
  assert.equal(bpSendCount, 0);
});

it("delivers >8 MiB snapshots with concurrent frames under perMessageDeflate without tripping backpressure", async (t) => {
  const registry = new StreamRegistry({ pingIntervalMs: 0 });
  const largePayload = "a".repeat(9 * 1024 * 1024);
  registry.register("test/large-snapshot", (_args, sink) => {
    sink.push({ kind: "snapshot", body: largePayload });
    sink.push({ kind: "follow-up", ok: true });
  });
  const server = createServer();
  const wss = createBrowserWebSocketServer();
  server.on("upgrade", (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => registry.attach(ws));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = new WebSocket(`ws://127.0.0.1:${String(port)}`, { perMessageDeflate: true });
  t.after(async () => {
    registry.close();
    client.terminate();
    for (const peer of wss.clients) peer.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const frames: Array<{
    type: string;
    streamId: string;
    value?: { kind?: string; body?: string };
  }> = [];
  let closeCode: number | undefined;
  client.on("message", (data) => frames.push(JSON.parse(String(data))));
  client.on("close", (code) => {
    closeCode = code;
  });
  await once(client, "open");
  assert.match(client.extensions, /permessage-deflate/u);

  client.send(
    JSON.stringify({
      type: "open",
      streamId: "snap-1",
      endpoint: "test/large-snapshot",
      payload: { args: {} },
    }),
  );
  client.send(JSON.stringify({ type: "ping", streamId: "hb-1" }));

  const deadline = Date.now() + 10_000;
  while (frames.length < 3 && closeCode === undefined) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for large snapshot frames: received=${frames.length}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(closeCode, undefined);
  assert.equal(client.readyState, WebSocket.OPEN);
  assert.equal(
    frames.find((frame) => frame.value?.kind === "snapshot")?.value?.body?.length,
    largePayload.length,
  );
  assert.ok(frames.some((frame) => frame.value?.kind === "follow-up"));
  assert.ok(frames.some((frame) => frame.type === "pong" && frame.streamId === "hb-1"));

  // A real slow consumer with stalled TCP wire buffer still trips backpressure termination.
  const slowRegistry = new StreamRegistry({ pingIntervalMs: 0, maxBufferedAmountBytes: 128 });
  let slowClosed = false;
  let slowSink: { push(value: unknown): void } | undefined;
  slowRegistry.register("test/slow", (_args, sink) => {
    slowSink = sink;
    sink.onClose(() => {
      slowClosed = true;
    });
  });
  let slowTerminated = false;
  const slowListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const slowSocket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 256,
    _socket: { writableLength: 256 },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = slowListeners.get(event) ?? [];
      list.push(listener);
      slowListeners.set(event, list);
    },
    send() {},
    terminate() {
      slowTerminated = true;
      this.readyState = 3;
      for (const listener of slowListeners.get("close") ?? []) listener();
    },
    close() {
      this.terminate();
    },
  };
  slowRegistry.attach(slowSocket as unknown as WebSocket);
  for (const listener of slowListeners.get("message") ?? []) {
    listener(
      JSON.stringify({
        type: "open",
        streamId: "slow-1",
        endpoint: "test/slow",
        payload: { args: {} },
      }),
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(slowSink);
  slowSink.push("stall");
  assert.equal(slowTerminated, true);
  assert.equal(slowClosed, true);
});
