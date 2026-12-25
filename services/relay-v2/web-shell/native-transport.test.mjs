import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createNativeRelayWebSocketClass,
  decodeNativeBridgeBase64,
  encodeNativeBridgeBase64,
  getNativeRelayTransport,
  parsePinnedNodesCatalog,
} from "./native-transport.js";
import {
  ShellApp,
  fetchNodesCatalog,
  fetchRelayInfo,
  orderPinnedCandidatesForHost,
  resetNodesCatalogCacheForTests,
} from "./boot.js";
import { RelayV2MuxSession } from "./mux.js";
import {
  MUX_WS_OPEN_OK,
  acceptClientHandshake,
  createResumeOk,
  encodeMuxFrame,
  parseResumeHello,
  verifyResumeHelloProof,
} from "./crypto.js";

const PIN_1 = "AbCdEf0123456789_-abcdefghijklmnopqrstuvwxyz".slice(0, 43);
const PIN_2 = "ZyXwVu9876543210-_ABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, 43);
const HOST_ID = "abcdefghijklmnopqrstuvwxyz";
const PSK = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

function createMockNativeBridge({ fetchJsonImpl, onOpenSocket }) {
  let nextId = 1;
  const sockets = new Map();
  const calls = {
    fetchJson: [],
    openWebSocket: [],
    sendText: [],
    sendBinary: [],
    closeWebSocket: [],
    unsubscribed: [],
  };

  const bridge = {
    version: 1,
    supportsPinnedIp: true,
    async fetchJson(req) {
      calls.fetchJson.push(req);
      // Enforce RelayTransportPolicy header constraint: never send Authorization or Cookie.
      if (req.headers) {
        for (const k of Object.keys(req.headers)) {
          assert.notEqual(k.toLowerCase(), "authorization");
          assert.notEqual(k.toLowerCase(), "cookie");
        }
      }
      return fetchJsonImpl(req);
    },
    openWebSocket(req, handlers) {
      const id = `native-ws-${nextId++}`;
      const record = { id, req, handlers: handlers || null };
      sockets.set(id, record);
      calls.openWebSocket.push(record);
      queueMicrotask(() => {
        onOpenSocket?.(record, bridgeControl);
      });
      return id;
    },
    subscribeWebSocket(id, handlers) {
      const record = sockets.get(id);
      assert.ok(record, `unknown socket id ${id}`);
      record.handlers = handlers;
      return () => {
        calls.unsubscribed.push(id);
        if (record.handlers === handlers) {
          record.handlers = null;
        }
      };
    },
    sendWebSocketText(id, data) {
      calls.sendText.push({ id, data });
    },
    sendWebSocketBinary(id, base64Data) {
      calls.sendBinary.push({ id, base64Data });
    },
    closeWebSocket(id, code, reason) {
      calls.closeWebSocket.push({ id, code, reason });
      const record = sockets.get(id);
      if (record?.handlers?.onClose) {
        const cb = record.handlers.onClose;
        queueMicrotask(() =>
          cb({ code: code ?? 1000, reason: reason ?? "", wasClean: code === 1000 }),
        );
      }
    },
  };

  const bridgeControl = {
    sockets,
    calls,
    emitOpen(id, protocol = "") {
      sockets.get(id)?.handlers?.onOpen?.({ protocol });
    },
    emitText(id, data) {
      sockets.get(id)?.handlers?.onMessage?.({ kind: "text", data });
    },
    emitBinary(id, bytes) {
      sockets.get(id)?.handlers?.onMessage?.({
        kind: "binary",
        base64Data: encodeNativeBridgeBase64(bytes),
      });
    },
    emitError(id, message) {
      sockets.get(id)?.handlers?.onError?.({ message });
    },
    emitClose(id, ev) {
      sockets.get(id)?.handlers?.onClose?.(ev);
    },
  };

  return { bridge, control: bridgeControl };
}

async function waitUntil(predicate, timeoutMs = 2000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(predicate(), `Timed out waiting for ${label}`);
}

describe("Native relay transport adapter (window.__codexhostNativeRelayTransport v1)", () => {
  it("validates pinnedNodes[] strictly and round-trips base64 binary frames", () => {
    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42]);
    const b64 = encodeNativeBridgeBase64(sample);
    assert.deepEqual(decodeNativeBridgeBase64(b64), sample);
    assert.deepEqual(decodeNativeBridgeBase64(""), new Uint8Array(0));

    const parsed = parsePinnedNodesCatalog({
      version: 1,
      nodes: [{ id: "us-1", url: "https://ws.chost.dev" }],
      pinnedNodes: [
        { id: "CN-1", url: "https://8.8.8.10:28443/", pin: PIN_1, region: "cn-east" },
        { id: "cn-v6", url: "https://[2606:4700::1]:18443", pin: PIN_2, healthy: false },
        { id: "priv", url: "https://10.0.0.1:8443", pin: PIN_1 },
        { id: "doc4", url: "https://203.0.113.10:8443", pin: PIN_1 },
        { id: "doc6", url: "https://[2001:db8::1]:8443", pin: PIN_1 },
        { id: "numeric", url: "https://0x08080808:8443", pin: PIN_1 },
        { id: "cgnat", url: "https://100.64.0.5:8443", pin: PIN_1 },
        { id: "port443", url: "https://8.8.8.11:443", pin: PIN_1 },
        { id: "domain", url: "https://cn.n.chost.dev:8443", pin: PIN_1 },
        { id: "badpin", url: "https://8.8.8.12:8443", pin: "short" },
      ],
    });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].id, "cn-1");
    assert.equal(parsed[0].url, "https://8.8.8.10:28443");
    assert.equal(parsed[0].pin, PIN_1);
    assert.equal(parsed[0].healthy, true);
    assert.equal(parsed[1].id, "cn-v6");
    assert.equal(parsed[1].url, "https://[2606:4700::1]:18443");
    assert.equal(parsed[1].healthy, false);
  });

  it("pure browser (without native bridge) skips pinnedNodes[] completely", async () => {
    const prevBridge = globalThis.__codexhostNativeRelayTransport;
    const prevFetch = globalThis.fetch;
    const prevStorage = globalThis.localStorage;
    delete globalThis.__codexhostNativeRelayTransport;
    globalThis.localStorage = makeMemoryStorage();
    resetNodesCatalogCacheForTests();

    const openedPublicUrls = [];
    class MockPublicWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 0;
        openedPublicUrls.push(url);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return {
          version: 1,
          nodes: [{ id: "hk-1", url: "https://hk-1.n.chost.dev", healthy: true }],
          pinnedNodes: [{ id: "cn-1", url: "https://8.8.8.10:28443", pin: PIN_1, healthy: true }],
        };
      },
    });

    try {
      assert.equal(getNativeRelayTransport(), null);
      const catalog = await fetchNodesCatalog({ force: true, includePinned: true });
      assert.equal(catalog.nodes.length, 1);
      assert.deepEqual(catalog.pinnedNodes, []);

      const app = new ShellApp({ WebSocketImpl: MockPublicWebSocket });
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: HOST_ID,
        key: PSK,
        pin: "",
        ephemeral: true,
      });
      assert.equal(openedPublicUrls.length, 1);
      assert.equal(openedPublicUrls[0], `wss://ws.chost.dev/v2/connect/${HOST_ID}`);
      app.session?.close();
    } finally {
      if (prevBridge === undefined) delete globalThis.__codexhostNativeRelayTransport;
      else globalThis.__codexhostNativeRelayTransport = prevBridge;
      globalThis.fetch = prevFetch;
      globalThis.localStorage = prevStorage;
      resetNodesCatalogCacheForTests();
    }
  });

  it("native bridge fetches /v2/nodes.json first, prefers pinnedNodes[] with SPKI pin, and relays text/binary frames", async () => {
    const prevBridge = globalThis.__codexhostNativeRelayTransport;
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = makeMemoryStorage();
    resetNodesCatalogCacheForTests();

    const eventOrder = [];
    let pairedSocketId = "";
    const { bridge, control } = createMockNativeBridge({
      fetchJsonImpl: async (req) => {
        eventOrder.push(`fetchJson:${req.url}`);
        if (req.url === "https://app.chost.dev/v2/nodes.json") {
          return {
            status: 200,
            bodyText: JSON.stringify({
              version: 1,
              nodes: [{ id: "us-1", url: "https://ws.chost.dev", healthy: true }],
              pinnedNodes: [
                { id: "cn-1", url: "https://8.8.8.10:28443", pin: PIN_1, healthy: true },
                { id: "cn-2", url: "https://1.1.1.20:28443", pin: PIN_2, healthy: true },
              ],
            }),
          };
        }
        if (req.url === "https://8.8.8.10:28443/v2/info") {
          assert.equal(req.pin, PIN_1);
          return {
            status: 200,
            bodyText: JSON.stringify({ cdnBaseUrl: "https://cdn.chost.dev", version: "2.0.0" }),
          };
        }
        return { status: 404, bodyText: "" };
      },
      onOpenSocket: (record, ctrl) => {
        eventOrder.push(`openWS:${record.req.url}`);
        if (record.req.url.startsWith("wss://8.8.8.10:28443/")) {
          pairedSocketId = record.id;
          ctrl.emitOpen(record.id, "");
          ctrl.emitText(record.id, JSON.stringify({ type: "paired", cdnBaseUrl: "" }));
        } else {
          ctrl.emitClose(record.id, { code: 4404, reason: "offline", wasClean: false });
        }
      },
    });
    globalThis.__codexhostNativeRelayTransport = bridge;

    const openedPublicUrls = [];
    class MockPublicWebSocket extends EventTarget {
      constructor(url) {
        super();
        openedPublicUrls.push(url);
      }
      send() {}
      close() {}
    }

    try {
      const app = new ShellApp({ WebSocketImpl: MockPublicWebSocket });
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: HOST_ID,
        key: PSK,
        pin: "",
        ephemeral: true,
      });

      const updatedKey = "A" + PSK.slice(1);
      app.updateCurrentHostKey(updatedKey);
      await waitUntil(
        () => Boolean(app.session && app.session.relayUrl === "https://8.8.8.10:28443"),
        2000,
        "pinned session started",
      );

      assert.equal(app.session.key, updatedKey);
      // Must fetch /v2/nodes.json via bridge.fetchJson BEFORE opening any node WebSocket.
      assert.equal(eventOrder[0], "fetchJson:https://app.chost.dev/v2/nodes.json");
      assert.ok(eventOrder.some((e) => e.startsWith("openWS:wss://8.8.8.10:28443/")));
      assert.equal(openedPublicUrls.length, 0, "should not dial public fallback when pinned wins");
      assert.equal(app.session.pin, PIN_1);
      // Saved activeProfile keeps public official relayUrl (no bare IP card pollution).
      assert.equal(app.activeProfile.relayUrl, "https://ws.chost.dev");
      // ClientHello binary frame must have been sent over sendWebSocketBinary (base64 encoded).
      await waitUntil(
        () => control.calls.sendBinary.some((c) => c.id === pairedSocketId),
        2000,
        "ClientHello sent via sendWebSocketBinary",
      );

      // Verify remembered last-pinned ordering puts winning node first on next lookup.
      const reordered = orderPinnedCandidatesForHost(
        [
          {
            id: "cn-2",
            url: "https://1.1.1.20:28443",
            pin: PIN_2,
            tier: "official",
            healthy: true,
          },
          {
            id: "cn-1",
            url: "https://8.8.8.10:28443",
            pin: PIN_1,
            tier: "official",
            healthy: true,
          },
        ],
        HOST_ID,
      );
      assert.equal(reordered[0].id, "cn-1");

      // Verify fetchRelayInfo routes through bridge.fetchJson with pin.
      const info = await fetchRelayInfo("https://8.8.8.10:28443", { pin: PIN_1 });
      assert.equal(info.cdnBaseUrl, "https://cdn.chost.dev");

      app.session?.close();
    } finally {
      if (prevBridge === undefined) delete globalThis.__codexhostNativeRelayTransport;
      else globalThis.__codexhostNativeRelayTransport = prevBridge;
      globalThis.localStorage = prevStorage;
      resetNodesCatalogCacheForTests();
    }
  });

  it("falls back seamlessly to public nodes[] when pinnedNodes[] fail or host is offline (4404)", async () => {
    const prevBridge = globalThis.__codexhostNativeRelayTransport;
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = makeMemoryStorage();
    resetNodesCatalogCacheForTests();

    const { bridge, control } = createMockNativeBridge({
      fetchJsonImpl: async (req) => {
        if (req.url === "https://app.chost.dev/v2/nodes.json") {
          return {
            status: 200,
            bodyText: JSON.stringify({
              version: 1,
              nodes: [{ id: "us-1", url: "https://ws.chost.dev", healthy: true }],
              pinnedNodes: [
                { id: "cn-1", url: "https://8.8.8.10:28443", pin: PIN_1, healthy: true },
              ],
            }),
          };
        }
        return { status: 404, bodyText: "" };
      },
      onOpenSocket: (record, ctrl) => {
        // Simulate older desktop not dual-attached: pinned relay returns 4404 offline immediately.
        ctrl.emitClose(record.id, { code: 4404, reason: "offline", wasClean: false });
      },
    });
    globalThis.__codexhostNativeRelayTransport = bridge;

    const openedPublicUrls = [];
    class MockPublicWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 0;
        openedPublicUrls.push(url);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    try {
      const app = new ShellApp({ WebSocketImpl: MockPublicWebSocket });
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: HOST_ID,
        key: PSK,
        pin: "",
        ephemeral: true,
      });

      await waitUntil(() => openedPublicUrls.length === 1, 2000, "fallback to public node");
      assert.equal(control.calls.openWebSocket.length, 1);
      assert.equal(control.calls.openWebSocket[0].req.pin, PIN_1);
      assert.equal(openedPublicUrls[0], `wss://ws.chost.dev/v2/connect/${HOST_ID}`);
      assert.equal(app.session.relayUrl, "https://ws.chost.dev");
      assert.equal(app.session.pin, "");
      app.session?.close();

      app.connect(app.activeProfile);
      app.signOut();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(Boolean(app.session), false);
      assert.equal(openedPublicUrls.length, 1);

      // Self-hosted profile with explicit pin also connects directly via native bridge with pin.
      app.connect({
        relayUrl: "https://1.1.1.42:8443",
        hostId: HOST_ID,
        key: PSK,
        pin: PIN_2,
        trustDomain: "self-hosted",
        ephemeral: true,
      });
      assert.equal(control.calls.openWebSocket.length, 2);
      assert.equal(
        control.calls.openWebSocket[1].req.url,
        `wss://1.1.1.42:8443/v2/connect/${HOST_ID}`,
      );
      assert.equal(control.calls.openWebSocket[1].req.pin, PIN_2);
      app.session?.close();
    } finally {
      if (prevBridge === undefined) delete globalThis.__codexhostNativeRelayTransport;
      else globalThis.__codexhostNativeRelayTransport = prevBridge;
      globalThis.localStorage = prevStorage;
      resetNodesCatalogCacheForTests();
    }
  });

  it("delivers text/binary frames and app_resumed onClose(1006) properly through NativeBridgeWebSocket and mux.js", async () => {
    const { bridge, control } = createMockNativeBridge({
      fetchJsonImpl: async () => ({ status: 200, bodyText: "{}" }),
      onOpenSocket: (record, ctrl) => {
        ctrl.emitOpen(record.id, "codexhost-v2");
      },
    });

    const NativeWs = createNativeRelayWebSocketClass(bridge, { pin: PIN_1 });
    const insecure = new NativeWs(`ws://8.8.8.10:28443/v2/connect/${HOST_ID}`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(insecure.readyState, NativeWs.CLOSED);
    assert.deepEqual(control.calls.openWebSocket, []);
    const ws = new NativeWs(`wss://8.8.8.10:28443/v2/connect/${HOST_ID}`);
    ws.binaryType = "arraybuffer";

    const received = [];
    let closedEvent = null;
    ws.onmessage = (ev) => received.push(ev.data);
    ws.onclose = (ev) => {
      closedEvent = ev;
    };

    await waitUntil(() => ws.readyState === 1, 1000, "ws open");
    assert.equal(ws.protocol, "codexhost-v2");

    // Send text and binary frames.
    ws.send('{"type":"ping"}');
    ws.send(new Uint8Array([1, 2, 3, 4]));
    assert.equal(control.calls.sendText[0].data, '{"type":"ping"}');
    assert.deepEqual(
      decodeNativeBridgeBase64(control.calls.sendBinary[0].base64Data),
      new Uint8Array([1, 2, 3, 4]),
    );

    // Receive text and binary frames.
    const sockId = control.calls.openWebSocket[0].id;
    control.emitText(sockId, '{"type":"pong"}');
    control.emitBinary(sockId, new Uint8Array([9, 8, 7]));
    assert.equal(received[0], '{"type":"pong"}');
    assert.ok(received[1] instanceof ArrayBuffer);
    assert.deepEqual(new Uint8Array(received[1]), new Uint8Array([9, 8, 7]));

    // Foreground app_resumed close event (code 1006, reason "app_resumed", wasClean false).
    control.emitClose(sockId, { code: 1006, reason: "app_resumed", wasClean: false });
    assert.equal(ws.readyState, 3);
    assert.equal(closedEvent.code, 1006);
    assert.equal(closedEvent.reason, "app_resumed");
    assert.equal(closedEvent.wasClean, false);
    assert.ok(control.calls.unsubscribed.includes(sockId));

    // Verify RelayV2MuxSession enters reconnecting with reason "app_resumed" and opens a new socket.
    const states = [];
    const session = new RelayV2MuxSession({
      relayUrl: "https://8.8.8.10:28443",
      hostId: HOST_ID,
      key: PSK,
      pin: PIN_1,
      WebSocketImpl: NativeWs,
      onStateChange: (ev) => states.push(ev),
    });
    session.start();
    await waitUntil(() => control.calls.openWebSocket.length === 2, 1000, "mux opened native ws");
    const muxSock1 = control.calls.openWebSocket[1].id;
    control.emitClose(muxSock1, { code: 1006, reason: "app_resumed", wasClean: false });
    await waitUntil(
      () => states.some((s) => s.state === "reconnecting" && s.closeReason === "app_resumed"),
      1000,
      "mux reconnecting after app_resumed",
    );
    await waitUntil(
      () => control.calls.openWebSocket.length === 3,
      1000,
      "mux fast reconnect socket",
    );
    session.close();
  });

  async function openOfficialHost(t, { stallBeforeUpgrade = false } = {}) {
    const prevBridge = globalThis.__codexhostNativeRelayTransport;
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = makeMemoryStorage();
    resetNodesCatalogCacheForTests();
    const jp = { id: "jp-1", url: "https://jp-1.n.chost.dev", healthy: true };
    const hk = { id: "hk-1", url: "https://hk-1.n.chost.dev", healthy: true };
    let jpDials = 0;
    const { bridge, control } = createMockNativeBridge({
      fetchJsonImpl: async () => ({
        status: 200,
        bodyText: JSON.stringify({ nodes: [jp, hk] }),
      }),
      onOpenSocket: ({ id, req }, ctrl) => {
        if (req.url.startsWith("wss://jp-1.") && ++jpDials === 2 && stallBeforeUpgrade) return;
        ctrl.emitOpen(id);
      },
    });
    globalThis.__codexhostNativeRelayTransport = bridge;
    const app = new ShellApp();
    t.after(() => {
      app.switchHost();
      if (prevBridge === undefined) delete globalThis.__codexhostNativeRelayTransport;
      else globalThis.__codexhostNativeRelayTransport = prevBridge;
      resetNodesCatalogCacheForTests();
      globalThis.localStorage = prevStorage;
    });
    const socketFor = (node) =>
      control.calls.openWebSocket.findLast(
        ({ req }) => req.url === `wss://${new URL(node.url).host}/v2/connect/${HOST_ID}`,
      )?.id;
    const pair = (id) =>
      control.emitText(id, '{"type":"paired","cdnBaseUrl":"https://cdn.example.test"}');
    app.connect({ relayUrl: jp.url, hostId: HOST_ID, key: PSK });
    await new Promise(setImmediate);
    return { app, bridge, control, jp, hk, socketFor, pair };
  }

  for (const [description, outcome] of [
    ["recovers an official host when a pre-upgrade dial never reports close", "switch"],
    ["resumes the original stream when a paired sibling fails authentication", "rejected"],
    ["cancels a pending handoff on a late daily quota close from the timed-out relay", "quota"],
    ["honors the source daily limit after an upgraded reconnect stalls", "source-daily"],
    ["switches on a source monthly close without waiting out the grace period", "source-monthly"],
    [
      "recovers at the original resume deadline when an upgraded source stays silent",
      "source-silent",
    ],
  ]) {
    it(description, async (t) => {
      const upgraded = outcome.startsWith("source-");
      const { app, bridge, control, jp, hk, socketFor, pair } = await openOfficialHost(t, {
        stallBeforeUpgrade: !upgraded,
      });
      const nextFrame = async (id) => {
        const onSocket = (frame) => frame.id === id;
        await waitUntil(() => control.calls.sendBinary.some(onSocket));
        const index = control.calls.sendBinary.findIndex(onSocket);
        const [frame] = control.calls.sendBinary.splice(index, 1);
        return decodeNativeBridgeBase64(frame.base64Data);
      };
      const acceptHello = async (id) =>
        acceptClientHandshake({
          hostId: HOST_ID,
          psk: PSK,
          clientHello: await nextFrame(id),
          meta: { protocol: 2, appVersion: "test", hostId: HOST_ID, tunnelSessionId: id },
        });
      const originalId = socketFor(jp);
      pair(originalId);
      const { serverHello, channel, resumeKey } = await acceptHello(originalId);
      control.emitBinary(originalId, serverHello);
      await app.session.waitUntilReady(1000);
      let hint;
      bridge.notifyOfficialRelayHint = (hostId, url) => {
        hint = { hostId, url };
      };
      // The host received the stream open, but its response has not arrived yet.
      const events = [];
      const stream = app.session.openWebSocket({
        path: "/api/remote.mux",
        onOpen: () => events.push("open"),
        onClose: () => events.push("closed"),
      });
      await channel.decryptFrame(await nextFrame(originalId));

      jp.healthy = false;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      control.emitClose(originalId, { code: 1006, reason: "disconnected" });
      t.mock.timers.tick(1);
      await new Promise(setImmediate);
      const stalledId = socketFor(jp);
      assert.notEqual(stalledId, originalId, "try resuming on the original relay first");
      if (upgraded) {
        t.mock.timers.tick(15_000);
        await new Promise(setImmediate);
        assert.equal(socketFor(hk), undefined, "a local timeout is not a source verdict");
        assert.equal(socketFor(jp), stalledId, "do not occupy a second source slot");
        assert.ok(!control.calls.closeWebSocket.some(({ id }) => id === stalledId));
        assert.deepEqual(events, []);
        if (outcome === "source-silent") {
          // A late paired frame must not restart the 60-second clock.
          t.mock.timers.tick(44_000);
          pair(stalledId);
          t.mock.timers.tick(998);
          await new Promise(setImmediate);
          assert.equal(socketFor(hk), undefined);
          t.mock.timers.tick(1);
        } else if (outcome === "source-daily") {
          control.emitText(stalledId, '{"type":"drain"}');
          control.emitClose(stalledId, { code: 4429, reason: "daily_quota_exceeded" });
          await new Promise(setImmediate);
          assert.equal(app.session.state, "error");
          assert.equal(socketFor(hk), undefined);
          assert.equal(app.listSavedHostsForBridge()[0].relayUrl, jp.url);
          assert.deepEqual(events, []);
          assert.equal(hint, undefined);
          t.mock.timers.tick(4000);
          await new Promise(setImmediate);
          assert.notEqual(socketFor(jp), stalledId, "keep retrying the source after a daily limit");
          return;
        } else {
          control.emitClose(stalledId, { code: 4429, reason: "monthly_quota_exceeded" });
        }
        await new Promise(setImmediate);
        t.mock.timers.reset();
        const sibling = socketFor(hk);
        assert.ok(sibling);
        pair(sibling);
        control.emitBinary(sibling, (await acceptHello(sibling)).serverHello);
        await app.session.waitUntilReady(1000);
        assert.deepEqual(events, ["closed"]);
        assert.equal(app.listSavedHostsForBridge()[0].relayUrl, hk.url);
        assert.deepEqual(hint, { hostId: HOST_ID, url: hk.url });
        return;
      }
      const close = bridge.closeWebSocket;
      bridge.closeWebSocket = (id, ...args) => {
        if (id !== stalledId) close(id, ...args);
      };
      t.mock.timers.tick(15_000);
      await new Promise(setImmediate);
      const siblingId = socketFor(hk);
      assert.ok(siblingId, "the handshake timeout must trigger sibling discovery");
      pair(siblingId);
      await new Promise(setImmediate);
      t.mock.timers.tick(500);
      t.mock.timers.reset();
      const retryId = socketFor(jp);
      const sibling = await acceptHello(siblingId);
      if (outcome === "quota") {
        control.emitClose(stalledId, { code: 4429, reason: "daily_quota_exceeded" });
      }
      assert.deepEqual(events, [], "pairing alone must not tear down the original stream");
      assert.notEqual(retryId, stalledId, "keep retrying the original relay during authentication");
      assert.equal(app.session.relayUrl, jp.url);
      assert.equal(app.listSavedHostsForBridge()[0].relayUrl, jp.url);
      assert.equal(hint, undefined, "paired alone must not change the native hint");

      if (outcome === "switch") {
        control.emitBinary(siblingId, sibling.serverHello);
        await app.session.waitUntilReady(1000);
        assert.deepEqual(events, ["closed"], "a new tunnel cannot resume the old stream");
        assert.deepEqual(hint, { hostId: HOST_ID, url: hk.url });
        assert.deepEqual(
          app.listSavedHostsForBridge().map((host) => host.relayUrl),
          [hk.url],
        );
        return;
      }

      if (outcome === "quota") {
        control.emitBinary(siblingId, sibling.serverHello);
        await waitUntil(
          () => control.calls.closeWebSocket.some(({ id }) => id === siblingId) || events.length,
        );
        assert.deepEqual(events, [], "the late refusal must prevent the authenticated handoff");
      } else {
        control.emitClose(siblingId, { code: 4401, reason: "unauthorized" });
      }
      pair(retryId);
      const hello = parseResumeHello(await nextFrame(retryId));
      assert.equal(hello.tunnelSessionId, originalId);
      assert.ok(await verifyResumeHelloProof({ ...hello, resumeKey }));
      control.emitBinary(
        retryId,
        await createResumeOk({
          resumeKey,
          tunnelSessionId: originalId,
          clientLastRecvSeq: hello.lastRecvSeq,
          hostLastRecvSeq: channel.lastRecvSeq,
          clientNonce: hello.clientNonce,
        }),
      );
      await app.session.waitUntilReady(1000);
      control.emitBinary(
        retryId,
        await channel.encryptFrame(encodeMuxFrame(MUX_WS_OPEN_OK, stream.streamId, {})),
      );
      await waitUntil(() => events.length > 0);
      assert.deepEqual(events, ["open"]);
      assert.equal(app.listSavedHostsForBridge()[0].relayUrl, jp.url);
      assert.equal(hint, undefined);
    });
  }

  it("discards a late sibling pairing when the original relay retry rejects access", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { app, control, jp, hk, socketFor, pair } = await openOfficialHost(t);
    control.emitClose(socketFor(jp), { code: 4408, reason: "pair timeout" });
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.ok(socketFor(hk));
    control.emitClose(socketFor(jp), { code: 4401, reason: "unauthorized" });
    pair(socketFor(hk));
    await new Promise(setImmediate);
    assert.equal(app.session.state, "auth-error");
    assert.equal(app.session.relayUrl, jp.url);
  });

  it("routes sibling public domain failover through native bridge without pin in production ShellApp", async () => {
    const prevBridge = globalThis.__codexhostNativeRelayTransport;
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = makeMemoryStorage();
    resetNodesCatalogCacheForTests();

    let pinnedSocketId = "";
    const { bridge, control } = createMockNativeBridge({
      fetchJsonImpl: async (req) => {
        if (req.url === "https://app.chost.dev/v2/nodes.json") {
          return {
            status: 200,
            bodyText: JSON.stringify({
              version: 1,
              nodes: [
                { id: "us-1", url: "https://ws.chost.dev", healthy: true },
                { id: "hk-1", url: "https://hk-1.n.chost.dev", healthy: true },
              ],
              pinnedNodes: [
                {
                  id: "cn-1",
                  url: "https://8.8.8.10:28443",
                  pin: pinnedSocketId ? PIN_2 : PIN_1,
                  healthy: true,
                },
              ],
            }),
          };
        }
        return { status: 404, bodyText: "" };
      },
      onOpenSocket: (record, ctrl) => {
        if (record.req.url.startsWith("wss://8.8.8.10:28443/") && !pinnedSocketId) {
          pinnedSocketId = record.id;
          ctrl.emitOpen(record.id, "");
          ctrl.emitText(record.id, JSON.stringify({ type: "paired", cdnBaseUrl: "" }));
          return;
        }
        if (record.req.url.startsWith("wss://hk-1.n.chost.dev/")) {
          ctrl.emitOpen(record.id, "");
          ctrl.emitText(record.id, JSON.stringify({ type: "paired", cdnBaseUrl: "" }));
          return;
        }
        ctrl.emitClose(record.id, { code: 4404, reason: "offline", wasClean: false });
      },
    });
    globalThis.__codexhostNativeRelayTransport = bridge;

    try {
      // Production native-shell instantiation (no custom WebSocketImpl override).
      const app = new ShellApp();
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: HOST_ID,
        key: PSK,
        pin: "",
        ephemeral: true,
      });

      await waitUntil(
        () => Boolean(app.session && app.session.relayUrl === "https://8.8.8.10:28443"),
        2000,
        "initial pinned session started",
      );

      // Simulate pinned node dropping offline (4404) so _maybeDiscoverHostNode fails over to hk-1.
      control.emitClose(pinnedSocketId, { code: 4404, reason: "offline", wasClean: false });

      await waitUntil(
        () => app.session?.relayUrl === "https://hk-1.n.chost.dev",
        2500,
        "failover to sibling public domain via native bridge",
      );

      assert.ok(control.calls.openWebSocket.some(({ req }) => req.pin === PIN_2));
      const hkCall = control.calls.openWebSocket.find((c) =>
        c.req.url.startsWith(`wss://hk-1.n.chost.dev/v2/connect/${HOST_ID}`),
      );
      assert.ok(hkCall, "expected sibling public domain failover via bridge.openWebSocket");
      assert.equal(hkCall.req.pin, undefined, "public domain failover must not pass SPKI pin");
      assert.equal(app.session.pin, "");
      app.session?.close();
    } finally {
      if (prevBridge === undefined) delete globalThis.__codexhostNativeRelayTransport;
      else globalThis.__codexhostNativeRelayTransport = prevBridge;
      globalThis.localStorage = prevStorage;
      resetNodesCatalogCacheForTests();
    }
  });
});
