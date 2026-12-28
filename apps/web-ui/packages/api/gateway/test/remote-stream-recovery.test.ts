import assert from "node:assert/strict";
import { it } from "node:test";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { RemoteStream } from "../src/client/remote-stream.ts";
import { RemoteStreamCarrierError, RemoteStreamMuxClient } from "../src/client/stream-client.ts";
import {
  adaptiveRestoreTimeoutMs,
  adaptiveStandbyDelayMs,
  INITIAL_EWMA_RTT_MS,
  StreamHeartbeat,
} from "../src/client/stream-heartbeat.ts";

// The event connection still reports a healthy generation while the separate
// stream carrier fails. Reconnection must not require an event-channel reset.
const online = {
  generation: {
    getSnapshot: () => ({ id: 1 }),
    subscribe: () => () => {},
  },
} as unknown as ConstructorParameters<typeof RemoteStream>[0];

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  static instances: FakeWebSocket[] = [];

  open(): void {
    if (this.readyState !== FakeWebSocket.CONNECTING) return;
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(payload: unknown): void {
    if (this.readyState !== FakeWebSocket.OPEN) return;
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("socket not open");
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.closeCalls.push({
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    });
    this.readyState = FakeWebSocket.CLOSED;
    const event = Object.assign(new Event("close"), {
      code: code ?? 1000,
      reason: reason ?? "",
      wasClean: true,
    });
    this.dispatchEvent(event);
  }
}

function installFakeBrowser(t: { after(fn: () => void): void }) {
  FakeWebSocket.instances = [];
  const originalWebSocket = globalThis.WebSocket;
  const originalDocument = globalThis.document;
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as Record<string, unknown>).document = {
    baseURI: "https://remote.example/",
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  t.after(() => {
    (globalThis as Record<string, unknown>).WebSocket = originalWebSocket;
    if (originalDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = originalDocument;
    }
    FakeWebSocket.instances = [];
  });
}

it("keeps retrying carrier failures until an authoritative stream can reopen", async () => {
  let attempts = 0;
  const stream = new RemoteStream<string>(online, {
    name: "queue and usage",
    open: async function* () {
      if (++attempts <= 3) throw new RemoteStreamCarrierError("temporary loss");
      yield "latest baseline";
      yield "next update";
    },
    ended: () => new Error("unexpected end"),
  });
  const reader = stream[Symbol.asyncIterator]();
  const baseline = await reader.next();
  assert.equal(baseline.value.value, "latest baseline");
  baseline.value.accept();
  assert.equal((await reader.next()).value.value, "next update");
  assert.equal(attempts, 4);
  await stream.dispose();
});

it("cancels retry backoff without reopening a disposed consumer", async () => {
  const failed = Promise.withResolvers<undefined>();
  let attempts = 0;
  const stream = new RemoteStream<never>(online, {
    name: "disposed control",
    open: async function* () {
      attempts++;
      throw new RemoteStreamCarrierError("temporary loss");
    },
    ended: () => new Error("unexpected end"),
    carrierFailed: () => failed.resolve(undefined),
  });
  const next = stream[Symbol.asyncIterator]().next();
  await failed.promise;
  await stream.dispose();
  assert.equal((await next).done, true);
  assert.equal(attempts, 1);
});

it("does not retry a business failure as a network failure", async () => {
  let attempts = 0;
  const failure = new RemoteError("gateway/internal", "invalid baseline", {});
  const stream = new RemoteStream<never>(online, {
    name: "invalid control",
    open: async function* () {
      attempts++;
      throw failure;
    },
    ended: () => new Error("unexpected end"),
  });
  await assert.rejects(stream[Symbol.asyncIterator]().next(), (error) => error === failure);
  assert.equal(attempts, 1);
  await stream.dispose();
});

it("pipelines RemoteStream reopen on connecting without waiting for $events generation or 100ms timer", async () => {
  let state: "connected" | "connecting" | "disconnected" = "disconnected";
  const stateListeners = new Set<() => void>();
  const connection = {
    generation: {
      getSnapshot: () => undefined,
      subscribe: () => () => {},
    },
    state: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
    },
  } as unknown as ConstructorParameters<typeof RemoteStream>[0];

  let attempts = 0;
  const reopened = Promise.withResolvers<number>();
  const stream = new RemoteStream<string>(connection, {
    name: "pipelined session follow",
    open: async function* () {
      attempts += 1;
      if (attempts === 1) throw new RemoteStreamCarrierError("socket dropped");
      reopened.resolve(Date.now());
      yield "resumed-snapshot";
    },
    ended: () => new Error("unexpected end"),
  });

  const reader = stream[Symbol.asyncIterator]();
  const nextPromise = reader.next();
  // While offline (`disconnected`), the stream stays parked after attempt 1.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(attempts, 1);

  // As soon as reconnect starts (`connecting`), reopen happens immediately without waiting
  // for `generation` (i.e. `$events` `ready`) or a 100ms delay.
  const startedConnectingAt = Date.now();
  state = "connecting";
  for (const listener of stateListeners) listener();

  const reopenedAt = await reopened.promise;
  assert.ok(
    reopenedAt - startedConnectingAt < 50,
    `expected immediate pipelined reopen, got ${String(reopenedAt - startedConnectingAt)}ms`,
  );
  const item = await nextPromise;
  assert.equal(item.value.value, "resumed-snapshot");
  await stream.dispose();
});

it("tracks EWMA RTT and scales adaptive restore timeout & standby delay", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const sent: string[] = [];
  let failed = 0;
  let standbyRequests = 0;
  const heartbeat = new StreamHeartbeat(
    (id) => sent.push(id),
    () => {
      failed += 1;
    },
    {
      onStandbyNeeded: () => {
        standbyRequests += 1;
      },
    },
  );
  t.after(() => heartbeat.stop());

  // Initial EWMA RTT is 150ms -> restore timeout clamp(450, 600, 1500) = 600ms,
  // standby delay clamp(225, 250, 600) = 250ms.
  assert.equal(heartbeat.rttMs, INITIAL_EWMA_RTT_MS);
  assert.equal(heartbeat.getRestoreTimeoutMs(), 600);
  assert.equal(heartbeat.getStandbyDelayMs(), 250);

  // Short hidden (< 10s): standby triggers at 250ms if pong has not arrived.
  heartbeat.probe({ hiddenMs: 3_000 });
  assert.equal(sent.length, 1);
  t.mock.timers.tick(249);
  assert.equal(standbyRequests, 0);
  t.mock.timers.tick(1);
  assert.equal(standbyRequests, 1);

  // Pong arrives at 400ms -> EWMA updates toward 400ms and timeout does not fire.
  t.mock.timers.tick(150);
  heartbeat.received(sent[0]);
  assert.equal(failed, 0);
  assert.ok(heartbeat.rttMs > INITIAL_EWMA_RTT_MS);
  assert.equal(heartbeat.getRestoreTimeoutMs(), adaptiveRestoreTimeoutMs(heartbeat.rttMs));
  assert.equal(heartbeat.getStandbyDelayMs(), adaptiveStandbyDelayMs(heartbeat.rttMs));

  // Long hidden (> 10s): standby triggers immediately (0ms), and silent socket fails at adaptive timeout (<= 1500ms).
  heartbeat.probe({ hiddenMs: 15_000 });
  assert.equal(standbyRequests, 2);
  const budget = heartbeat.getRestoreTimeoutMs();
  assert.ok(budget >= 600 && budget <= 1_500);
  t.mock.timers.tick(budget - 1);
  assert.equal(failed, 0);
  t.mock.timers.tick(1);
  assert.equal(failed, 1);
});

it("recovers half-open TCP via parallel standby race in < 600ms with 0 leaked sockets", async (t) => {
  installFakeBrowser(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const client = new RemoteStreamMuxClient();
  t.after(() => client.close());
  client.start();

  assert.equal(FakeWebSocket.instances.length, 1);
  const stale = FakeWebSocket.instances[0]!;
  stale.open();

  const eventsAbort = new AbortController();
  const followAbort = new AbortController();
  const eventsIter = client
    .open("$events", { args: {} }, eventsAbort.signal)
    [Symbol.asyncIterator]();
  const followIter = client
    .open("session/follow", { args: { resume: { epoch: "e1", cursor: 5 } } }, followAbort.signal)
    [Symbol.asyncIterator]();
  const eventsRead = eventsIter.next();
  const followRead = followIter.next();
  await Promise.resolve();
  await Promise.resolve();

  // Half-open TCP: stale socket receives ping but never answers pong.
  const startedAt = Date.now();
  assert.equal(client.probe({ hiddenMs: 12_000 }), true);

  // Parallel standby socket launches immediately after hidden > 10s.
  assert.equal(FakeWebSocket.instances.length, 2);
  const standby = FakeWebSocket.instances[1]!;

  // Standby completes handshake in 120ms (< 600ms vs 6,000ms legacy blind wait).
  t.mock.timers.tick(120);
  standby.open();
  const recoveredMs = Date.now() - startedAt;
  assert.ok(recoveredMs < 600, `expected standby recovery < 600ms, got ${String(recoveredMs)}ms`);

  // Losing half-open socket is closed cleanly; old streams receive retryable carrier error.
  assert.equal(stale.readyState, FakeWebSocket.CLOSED);
  await assert.rejects(eventsRead, (err) => err instanceof RemoteStreamCarrierError);
  await assert.rejects(followRead, (err) => err instanceof RemoteStreamCarrierError);

  // ConnectionController's immediate disconnect() + reconnect() adopts standby without opening a 3rd socket.
  client.disconnect();
  client.reconnect();
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(standby.readyState, FakeWebSocket.OPEN);

  // Pipelined `$events` and `session/follow` both open immediately on the promoted standby socket.
  const reopenedEvents = client
    .open("$events", { args: {} }, new AbortController().signal)
    [Symbol.asyncIterator]();
  const reopenedFollow = client
    .open(
      "session/follow",
      { args: { resume: { epoch: "e1", cursor: 5 } } },
      new AbortController().signal,
    )
    [Symbol.asyncIterator]();
  const nextReady = reopenedEvents.next();
  const nextFollow = reopenedFollow.next();
  await Promise.resolve();
  await Promise.resolve();

  const openedEndpoints = standby.sent.map(
    (raw) => (JSON.parse(raw) as { endpoint?: string }).endpoint,
  );
  assert.deepEqual(openedEndpoints, ["$events", "session/follow"]);

  // Verify `$events` `ready` strips `stateVector` before forwarding to `remote-events.ts`.
  const eventsStreamId = (JSON.parse(standby.sent[0]!) as { streamId: string }).streamId;
  const followStreamId = (JSON.parse(standby.sent[1]!) as { streamId: string }).streamId;
  standby.receive({
    type: "item",
    streamId: eventsStreamId,
    value: {
      type: "ready",
      clientId: "client-2",
      host: { home: "/Users/test" },
      stateVector: {
        catalogRev: 1,
        workspaceRev: 2,
        settingsRev: 3,
        modelsRev: 4,
        extensionsRev: 5,
        groupsRev: 6,
        permissionsRev: 7,
      },
    },
  });
  standby.receive({ type: "item", streamId: followStreamId, value: { type: "snapshot" } });

  const readyItem = await nextReady;
  assert.deepEqual(readyItem.value, {
    type: "ready",
    clientId: "client-2",
    host: { home: "/Users/test" },
  });
  assert.deepEqual((await nextFollow).value, { type: "snapshot" });

  await client.close();
  // Zero leaked sockets: every created WebSocket is CLOSED.
  assert.equal(
    FakeWebSocket.instances.filter((ws) => ws.readyState !== FakeWebSocket.CLOSED).length,
    0,
  );
});

it("closes losing standby socket cleanly when primary answers pong first and caps connect at 4s", async (t) => {
  installFakeBrowser(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  const client = new RemoteStreamMuxClient();
  t.after(() => client.close());
  client.start();

  const primary = FakeWebSocket.instances[0]!;
  primary.open();

  assert.equal(client.probe({ hiddenMs: 15_000 }), true);
  assert.equal(FakeWebSocket.instances.length, 2);
  const standby = FakeWebSocket.instances[1]!;

  // Primary answers ping before standby opens.
  const ping = JSON.parse(primary.sent[0]!) as { type: string; streamId: string };
  assert.equal(ping.type, "ping");
  t.mock.timers.tick(50);
  primary.receive({ type: "pong", streamId: ping.streamId });

  assert.equal(standby.readyState, FakeWebSocket.CLOSED);
  assert.equal(primary.readyState, FakeWebSocket.OPEN);

  // Verify 4,000ms single WebSocket connect timeout cap on a blackholed reconnect attempt.
  client.reconnect();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(FakeWebSocket.instances.length, 3);
  const blackholed = FakeWebSocket.instances[2]!;
  t.mock.timers.tick(3_999);
  assert.equal(blackholed.readyState, FakeWebSocket.CONNECTING);
  t.mock.timers.tick(1);
  assert.equal(blackholed.readyState, FakeWebSocket.CLOSED);

  await client.close();
  assert.equal(
    FakeWebSocket.instances.filter((ws) => ws.readyState !== FakeWebSocket.CLOSED).length,
    0,
  );
});

it("skips parallel standby race under Relay v2 while keeping primary alive through outer resume and recovering on real timeout/close", async (t) => {
  installFakeBrowser(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const prevRelayV2 = (globalThis as Record<string, unknown>).__CODEXHOST_RELAY_V2__;
  (globalThis as Record<string, unknown>).__CODEXHOST_RELAY_V2__ = { hostId: "host-v2" };
  t.after(() => {
    if (prevRelayV2 === undefined) {
      delete (globalThis as Record<string, unknown>).__CODEXHOST_RELAY_V2__;
    } else {
      (globalThis as Record<string, unknown>).__CODEXHOST_RELAY_V2__ = prevRelayV2;
    }
  });

  let standbyCount = 0;
  let probeSucceededCount = 0;
  const client = new RemoteStreamMuxClient({
    onStandbyNeeded: () => {
      standbyCount += 1;
    },
    onProbeSucceeded: () => {
      probeSucceededCount += 1;
    },
  });
  t.after(() => client.close());
  client.start();

  assert.equal(FakeWebSocket.instances.length, 1);
  const primary = FakeWebSocket.instances[0]!;
  primary.open();

  const eventsAbort = new AbortController();
  const eventsIter = client
    .open("$events", { args: {} }, eventsAbort.signal)
    [Symbol.asyncIterator]();
  const eventsRead = eventsIter.next();
  await Promise.resolve();
  await Promise.resolve();

  // Foreground resume after > 10s hidden under Relay v2 must NOT open a parallel standby WS.
  assert.equal(client.probe({ hiddenMs: 15_000 }), true);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(standbyCount, 0);

  // Outer Relay v2 ResumeHello takes 1,200ms (past the 600ms direct-WS budget) before pong arrives.
  const ping1 = JSON.parse(primary.sent[primary.sent.length - 1]!) as {
    type: string;
    streamId: string;
  };
  assert.equal(ping1.type, "ping");
  t.mock.timers.tick(1_200);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(primary.readyState, FakeWebSocket.OPEN);

  primary.receive({ type: "pong", streamId: ping1.streamId });
  assert.equal(probeSucceededCount, 1);
  assert.equal(primary.readyState, FakeWebSocket.OPEN);

  // Active logical stream on primary stays intact without generation turnover.
  const eventsStreamId = (JSON.parse(primary.sent[0]!) as { streamId: string }).streamId;
  primary.receive({
    type: "item",
    streamId: eventsStreamId,
    value: { type: "ping-alive" },
  });
  assert.deepEqual((await eventsRead).value, { type: "ping-alive" });

  // A genuinely stalled primary still times out at the Relay v2 floor (4,000ms) and recovers cleanly.
  const nextRead = eventsIter.next();
  await Promise.resolve();
  assert.equal(client.probe({ hiddenMs: 15_000 }), true);
  assert.equal(FakeWebSocket.instances.length, 1);
  t.mock.timers.tick(3_999);
  assert.equal(primary.readyState, FakeWebSocket.OPEN);
  t.mock.timers.tick(1);
  assert.equal(primary.readyState, FakeWebSocket.CLOSED);
  await assert.rejects(nextRead, (err) => err instanceof RemoteStreamCarrierError);

  // Reconnecting opens a fresh replacement socket cleanly.
  client.reconnect();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(FakeWebSocket.instances.length, 2);
  const replacement = FakeWebSocket.instances[1]!;
  replacement.open();
  assert.equal(replacement.readyState, FakeWebSocket.OPEN);

  // An actual primary socket close immediately triggers failure so recovery proceeds.
  const stream2Abort = new AbortController();
  const stream2Iter = client
    .open("$events", { args: {} }, stream2Abort.signal)
    [Symbol.asyncIterator]();
  const stream2Read = stream2Iter.next();
  await Promise.resolve();
  await Promise.resolve();
  replacement.close(1006, "tunnel closed");
  await assert.rejects(stream2Read, (err) => err instanceof RemoteStreamCarrierError);

  await client.close();
  assert.equal(
    FakeWebSocket.instances.filter((ws) => ws.readyState !== FakeWebSocket.CLOSED).length,
    0,
  );
});

it("retires a known scope on an unconfirmed ready and accepts repeated unknowns", async (t) => {
  installFakeBrowser(t);
  const host = globalThis as Record<string, unknown>;
  const previous = host.__CODEXHOST_CODEX_HOME_SCOPE__;
  t.after(() => {
    if (previous === undefined) delete host.__CODEXHOST_CODEX_HOME_SCOPE__;
    else host.__CODEXHOST_CODEX_HOME_SCOPE__ = previous;
  });
  host.__CODEXHOST_CODEX_HOME_SCOPE__ = "shared";
  for (const changed of [true, false]) {
    const client = new RemoteStreamMuxClient();
    t.after(() => client.close());
    client.start();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    const read = client.open("$events", {}, new AbortController().signal).next();
    await Promise.resolve();
    await Promise.resolve();
    const { streamId } = JSON.parse(ws.sent[0]!);
    ws.receive({ type: "item", streamId, value: { type: "ready", codexHomeScope: "unknown" } });
    if (changed) await assert.rejects(read);
    else assert.deepEqual((await read).value, { type: "ready" });
    assert.equal(host.__CODEXHOST_CODEX_HOME_SCOPE__, "unknown");
  }
});

it("negotiates codexScopeV1 on $events, strips codexHomeScope from ready, and clears only codexhost-shell-v1 on scope change", async (t) => {
  installFakeBrowser(t);
  const scopeHost = globalThis as Record<PropertyKey, unknown>;
  const prevScope = scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__;
  const prevCaches = scopeHost.caches;
  const prevWindow = scopeHost.window;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const listenersKey = Symbol.for("codexhost.codex-home-scope.listeners.v1");
  const confirmed: string[] = [];
  const listenerSet = new Set<(scope: string) => void>([(s) => confirmed.push(s)]);
  const prevListeners = scopeHost[listenersKey];
  scopeHost[listenersKey] = listenerSet;
  delete scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__;

  const deletedCaches: string[] = [];
  const postedMessages: unknown[] = [];
  let reloaded = 0;
  scopeHost.caches = {
    delete: async (name: string) => {
      deletedCaches.push(name);
      return true;
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      serviceWorker: {
        controller: {
          postMessage: (msg: unknown) => postedMessages.push(msg),
        },
      },
    },
  });
  scopeHost.window = {
    location: {
      reload: () => {
        reloaded += 1;
      },
    },
  };

  t.after(() => {
    if (prevScope === undefined) delete scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__;
    else scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__ = prevScope;
    if (prevCaches === undefined) delete scopeHost.caches;
    else scopeHost.caches = prevCaches;
    if (prevWindow === undefined) delete scopeHost.window;
    else scopeHost.window = prevWindow;
    if (prevListeners === undefined) delete scopeHost[listenersKey];
    else scopeHost[listenersKey] = prevListeners;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });

  const isoScope = "0123456789abcdef0123456789abcdef";
  const client = new RemoteStreamMuxClient();
  t.after(() => client.close());
  client.start();
  const ws1 = FakeWebSocket.instances[0]!;
  ws1.open();

  const abort1 = new AbortController();
  const iter1 = client.open("$events", { args: {} }, abort1.signal)[Symbol.asyncIterator]();
  const read1 = iter1.next();
  await Promise.resolve();
  await Promise.resolve();

  const openFrame1 = JSON.parse(ws1.sent[0]!) as {
    type: string;
    streamId: string;
    payload: { args: Record<string, unknown> };
  };
  assert.equal(openFrame1.type, "open");
  assert.equal(openFrame1.payload.args.codexScopeV1, 1);

  // First ready binds undefined -> "shared", notifies listeners, and strips codexHomeScope before forwarding.
  ws1.receive({
    type: "item",
    streamId: openFrame1.streamId,
    value: { type: "ready", clientId: "c1", host: { home: "/h" }, codexHomeScope: "shared" },
  });
  const firstReady = (await read1).value as Record<string, unknown>;
  assert.deepEqual(Object.keys(firstReady).sort(), ["clientId", "host", "type"]);
  assert.equal(scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__, "shared");
  assert.deepEqual(confirmed, ["shared"]);
  assert.equal(reloaded, 0);
  abort1.abort();

  // Scope change on next $events ready triggers exact shell-cache clear and single reload.
  const abort2 = new AbortController();
  const iter2 = client.open("$events", { args: {} }, abort2.signal)[Symbol.asyncIterator]();
  const read2 = iter2.next();
  await Promise.resolve();
  await Promise.resolve();
  const openFrame2 = JSON.parse(ws1.sent[ws1.sent.length - 1]!) as { streamId: string };
  ws1.receive({
    type: "item",
    streamId: openFrame2.streamId,
    value: { type: "ready", clientId: "c2", host: { home: "/h" }, codexHomeScope: isoScope },
  });
  await assert.rejects(read2);
  await Promise.resolve();
  assert.deepEqual(postedMessages, [{ type: "codexhost/clear-shell-cache" }]);
  assert.deepEqual(deletedCaches, ["codexhost-shell-v1"]);
  assert.equal(reloaded, 1);
});
