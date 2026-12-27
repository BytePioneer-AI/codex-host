import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, WebSocketServer, type ClientOptions, type RawData } from "ws";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore, type PeerRecord } from "../src/peer-host-store.ts";
import {
  isTransientRelayDialError,
  resolvePeerRelayV2DialTransports,
} from "../src/peer-relay-v2-dial.ts";
import { PeerRelayV2Tunnel } from "../src/peer-relay-v2-tunnel.ts";
import {
  completeServerHandshake,
  createResumeOk,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  MUX_PING,
  MUX_PONG,
  PACKET_RESUME_HELLO,
  parseResumeHello,
  type RelayV2Cipher,
} from "../src/remote-relay-v2/crypto.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError } from "../src/transport.ts";

const TEST_HOST_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_TOKEN = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

async function until(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error("Timed out waiting for condition");
}

function createEconnresetWsStub(): WebSocket {
  const stub = new EventEmitter() as unknown as WebSocket;
  (stub as unknown as { readyState: number }).readyState = WebSocket.CONNECTING;
  (stub as unknown as { terminate: () => void }).terminate = () => {
    (stub as unknown as { readyState: number }).readyState = WebSocket.CLOSED;
  };
  queueMicrotask(() => {
    const err = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    stub.emit("error", err);
  });
  return stub;
}

describe("PeerRelayV2Tunnel resilience & fake-online fixes", () => {
  it("resolves proxy/direct dial transports accurately and honors NO_PROXY and SPKI pin", () => {
    const proxyEnv = {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      NO_PROXY: "localhost,127.0.0.1,.internal.example",
    };

    assert.deepEqual(
      resolvePeerRelayV2DialTransports("wss://relay.example.test/v2/connect/abc", {
        env: proxyEnv,
      }),
      ["proxy", "direct"],
    );
    assert.deepEqual(
      resolvePeerRelayV2DialTransports("wss://relay.example.test/v2/connect/abc", {
        env: proxyEnv,
        preferredTransport: "direct",
      }),
      ["direct", "proxy"],
    );
    assert.deepEqual(
      resolvePeerRelayV2DialTransports("wss://node.internal.example/v2/connect/abc", {
        env: proxyEnv,
      }),
      [undefined],
    );
    assert.deepEqual(
      resolvePeerRelayV2DialTransports("wss://relay.example.test/v2/connect/abc", {
        env: proxyEnv,
        pin: "A".repeat(43),
      }),
      [undefined],
    );
    assert.deepEqual(
      resolvePeerRelayV2DialTransports("wss://relay.example.test/v2/connect/abc", {
        env: { NODE_USE_ENV_PROXY: "0", HTTPS_PROXY: "http://127.0.0.1:8080" },
      }),
      [undefined],
    );

    assert.equal(
      isTransientRelayDialError(
        Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      ),
      true,
    );
    assert.equal(
      isTransientRelayDialError(
        new Error(
          "Client network socket disconnected before secure TLS connection was established",
        ),
      ),
      true,
    );
    assert.equal(
      isTransientRelayDialError(new RpcError("remote/offline", "Relay v2 tunnel closed (1011)")),
      false,
    );
  });

  it("passes proxy agent when NODE_USE_ENV_PROXY is active, falls back to direct on proxy ECONNRESET, and sticks to direct", async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const relayPort = (wss.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${String(relayPort)}`;

    const serverSockets: WebSocket[] = [];
    wss.on("connection", (ws) => {
      serverSockets.push(ws);
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const hs = completeServerHandshake({
          clientHelloFrame: rawToBuffer(data),
          hostId: TEST_HOST_ID,
          pskCandidates: [TEST_TOKEN],
          appVersion: "0.56.1",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
      });
    });

    const observed: Array<{ hasAgent: boolean; hasCreateConnection: boolean }> = [];
    const tunnel = new PeerRelayV2Tunnel({
      relayUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      resumeGraceMs: 0,
      keepaliveIntervalMs: 0,
      env: {
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: "http://127.0.0.1:8080",
      },
      wsFactory: (url, opts: ClientOptions) => {
        const hasAgent = opts.agent !== undefined;
        const hasCreateConnection = typeof opts.createConnection === "function";
        observed.push({ hasAgent, hasCreateConnection });
        // Simulate proxy path resetting while direct path succeeds.
        if (hasAgent) {
          return createEconnresetWsStub();
        }
        return new WebSocket(url, opts);
      },
    });
    t.after(() => tunnel.close());

    await tunnel.ensureConnected();
    assert.equal(tunnel.connected, true);
    assert.deepEqual(observed, [
      { hasAgent: true, hasCreateConnection: false },
      { hasAgent: false, hasCreateConnection: true },
    ]);

    // Drop the connection and reconnect: tunnel should now remember "direct" first.
    serverSockets.at(-1)?.terminate();
    await until(() => !tunnel.connected);
    await tunnel.ensureConnected();
    assert.equal(tunnel.connected, true);
    assert.deepEqual(observed[2], { hasAgent: false, hasCreateConnection: true });
  });

  it("retries same-node transient ECONNRESET once without triggering sibling-node failover", async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const primaryUrl = `http://127.0.0.1:${String((wss.address() as { port: number }).port)}`;

    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const hs = completeServerHandshake({
          clientHelloFrame: rawToBuffer(data),
          hostId: TEST_HOST_ID,
          pskCandidates: [TEST_TOKEN],
          appVersion: "0.56.1",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
      });
    });

    let dialCount = 0;
    let fallbackLookups = 0;
    const tunnel = new PeerRelayV2Tunnel({
      relayUrl: primaryUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      primaryRetryDelayMs: 25,
      keepaliveIntervalMs: 0,
      env: {},
      resolveFallbackRelayUrls: async () => {
        fallbackLookups += 1;
        return ["http://127.0.0.1:1"];
      },
      wsFactory: (url, opts) => {
        dialCount += 1;
        if (dialCount === 1) return createEconnresetWsStub();
        return new WebSocket(url, opts);
      },
    });
    t.after(() => tunnel.close());

    await tunnel.ensureConnected();
    assert.equal(tunnel.connected, true);
    assert.equal(tunnel.currentRelayUrl, primaryUrl);
    assert.equal(dialCount, 2);
    assert.equal(fallbackLookups, 0);
  });

  it("bounds handleLocalHttp wait to localHttpConnectTimeoutMs instead of hanging for the full failover budget", async (t) => {
    // Relay accepts WS upgrade but never sends {"type":"paired"}, simulating a hung primary dial.
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const relayUrl = `http://127.0.0.1:${String((wss.address() as { port: number }).port)}`;

    const sockets: WebSocket[] = [];
    let allowPairing = true;
    wss.on("connection", (ws) => {
      sockets.push(ws);
      if (!allowPairing) return;
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const hs = completeServerHandshake({
          clientHelloFrame: rawToBuffer(data),
          hostId: TEST_HOST_ID,
          pskCandidates: [TEST_TOKEN],
          appVersion: "0.56.1",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
      });
    });

    const tunnel = new PeerRelayV2Tunnel({
      relayUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      handshakeTimeoutMs: 6_000,
      failoverBudgetMs: 12_000,
      localHttpConnectTimeoutMs: 180,
      resumeGraceMs: 0,
      keepaliveIntervalMs: 0,
      env: {},
    });
    t.after(() => tunnel.close());

    const localPort = await tunnel.ensureConnected();
    assert.equal(tunnel.connected, true);

    // Drop the socket and make subsequent dials hang at pairing.
    allowPairing = false;
    sockets.at(-1)?.terminate();
    await until(() => !tunnel.connected);

    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${String(localPort)}/api/ping`);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.status, 502);
    assert.ok(
      elapsedMs < 1_500,
      `expected handleLocalHttp to fail fast near 180ms, took ${String(elapsedMs)}ms`,
    );
  });

  it("prevents PeerHostClient.isHttpReady and PeerHostManager.delegationHosts from reporting fake online while Relay v2 tunnel is disconnected", async (t) => {
    let tunnelConnected = true;
    const record: PeerRecord = {
      peerId: "11111111-2222-4333-8444-555555555555",
      name: "Remote-Peer",
      origin: `relay-v2://${TEST_HOST_ID}@relay.example.test`,
      token: TEST_TOKEN,
      enabled: true,
      transportKind: "relay-v2",
      relayV2: {
        relayUrl: "https://relay.example.test",
        hostId: TEST_HOST_ID,
        trustDomain: "official",
      },
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    };

    const client = new PeerHostClient(record, () => {}, {
      managedLoopbackPort: () => 41234,
      isTransportConnected: () => tunnelConnected,
      initialManifest: {
        version: "0.56.1",
        epoch: "epoch-1",
        nodeId: "11111111-1111-4111-8111-111111111111",
        platform: "darwin",
        hostname: "Remote-Peer.local",
        homeDir: "/Users/remote",
        projects: [],
        capabilities: { delegation: 1, relayV2: 1 },
      },
    });
    t.after(() => client.close());

    // Simulate an established connected stream (state="connected", streamOnline=true).
    client.state = "connected";
    (client as unknown as { streamOnline: boolean }).streamOnline = true;
    assert.equal(client.isStreamOnline, true);
    assert.equal(client.isHttpReady, true);

    // Put the client into PeerHostManager to verify delegationHosts() reflects tunnel state.
    const dir = mkdtempSync(join(tmpdir(), "codexhost-fake-online-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const manager = new PeerHostManager(
      new PeerHostStore(new DataDir(dir)),
      async () => [],
      new EventHub(),
    );
    t.after(() => manager.close());
    (manager as unknown as { clients: Map<string, PeerHostClient> }).clients.set(
      record.peerId,
      client,
    );

    const onlineHost = manager.delegationHosts().find((h) => h.hostId === client.hostId);
    assert.equal(onlineHost?.online, true);
    assert.equal(onlineHost?.state, "connected");
    assert.equal(onlineHost?.delegation, true);

    // Outer Relay v2 tunnel drops into resumeGrace: client stream hasn't closed yet, but tunnel is disconnected.
    tunnelConnected = false;
    assert.equal(client.isStreamOnline, false);
    assert.equal(client.isHttpReady, false);

    const droppedHost = manager.delegationHosts().find((h) => h.hostId === client.hostId);
    assert.equal(droppedHost?.online, false);
    assert.equal(droppedHost?.state, "connecting");
    assert.equal(droppedHost?.delegation, false);

    // Delegation calls must fail immediately with remote/offline instead of queuing onto a dead tunnel.
    await assert.rejects(
      () => client.delegate({ operation: "list", hopCount: 1, input: {} }),
      (err: unknown) => err instanceof RpcError && err.code === "remote/offline",
    );

    // Once the tunnel resumes, readiness and delegationHosts recover immediately.
    tunnelConnected = true;
    assert.equal(client.isStreamOnline, true);
    assert.equal(client.isHttpReady, true);
    const recoveredHost = manager.delegationHosts().find((h) => h.hostId === client.hostId);
    assert.equal(recoveredHost?.online, true);
    assert.equal(recoveredHost?.state, "connected");
    assert.equal(recoveredHost?.delegation, true);
  });

  it("defers keepalive termination while bulk inbound HTTP chunks are actively streaming", async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const relayUrl = `http://127.0.0.1:${String((wss.address() as { port: number }).port)}`;

    let serverWs: WebSocket | undefined;
    let serverCipher: RelayV2Cipher | undefined;
    let pongHeld = true;
    const heldPings: Buffer[] = [];
    let activeTimers: NodeJS.Timeout[] = [];
    t.after(() => {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers = [];
    });

    wss.on("connection", (ws) => {
      serverWs = ws;
      ws.send(JSON.stringify({ type: "paired" }));
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = rawToBuffer(data);
        if (!serverCipher) {
          const hs = completeServerHandshake({
            clientHelloFrame: buf,
            hostId: TEST_HOST_ID,
            pskCandidates: [TEST_TOKEN],
            appVersion: "0.56.1",
          });
          serverCipher = hs.cipher;
          ws.send(hs.serverHelloFrame, { binary: true });
          return;
        }
        const frame = serverCipher.decryptMuxFrame(buf);
        if (frame.type === MUX_PING) {
          if (pongHeld) {
            heldPings.push(frame.payload);
          } else {
            ws.send(
              serverCipher.encryptMuxFrameWithSeq({
                type: MUX_PONG,
                streamId: 0,
                payload: frame.payload,
              }).packet,
              { binary: true },
            );
          }
          return;
        }
        if (frame.type === MUX_HTTP_REQ_HEAD) {
          // Stream 6 chunks of 4 KiB every 35ms (total ~210ms, exceeding keepaliveIntervalMs=60 + keepaliveTimeoutMs=90)
          // while holding MUX_PONG behind the bulk response to simulate TCP head-of-line queueing.
          ws.send(
            serverCipher.encryptMuxFrameWithSeq({
              type: MUX_HTTP_RES_HEAD,
              streamId: frame.streamId,
              head: { status: 200, headers: { "content-type": "application/octet-stream" } },
            }).packet,
            { binary: true },
          );
          const chunkPayload = Buffer.alloc(4096, 0x61);
          for (let i = 1; i <= 6; i += 1) {
            const timer = setTimeout(() => {
              if (!serverCipher || ws.readyState !== WebSocket.OPEN) return;
              ws.send(
                serverCipher.encryptMuxFrameWithSeq({
                  type: MUX_HTTP_RES_BODY,
                  streamId: frame.streamId,
                  chunk: chunkPayload,
                }).packet,
                { binary: true },
              );
              if (i === 6) {
                ws.send(
                  serverCipher.encryptMuxFrameWithSeq({
                    type: MUX_HTTP_RES_END,
                    streamId: frame.streamId,
                  }).packet,
                  { binary: true },
                );
                pongHeld = false;
                for (const payload of heldPings.splice(0)) {
                  ws.send(
                    serverCipher.encryptMuxFrameWithSeq({
                      type: MUX_PONG,
                      streamId: 0,
                      payload,
                    }).packet,
                    { binary: true },
                  );
                }
              }
            }, i * 35);
            activeTimers.push(timer);
          }
        }
      });
    });

    const tunnel = new PeerRelayV2Tunnel({
      relayUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      resumeGraceMs: 0,
      keepaliveIntervalMs: 60,
      keepaliveTimeoutMs: 90,
      env: {},
    });
    t.after(() => tunnel.close());

    const localPort = await tunnel.ensureConnected();
    const res = await fetch(`http://127.0.0.1:${String(localPort)}/api/peer/v1/manifest`);
    assert.equal(res.status, 200);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, 6 * 4096);
    assert.equal(tunnel.connected, true);

    // After bulk transfer stops, blackholing MUX_PONG must still terminate the dead socket cleanly.
    pongHeld = true;
    await until(() => !tunnel.connected, 1_500);
    assert.equal(serverWs?.readyState !== WebSocket.OPEN || !tunnel.connected, true);
  });

  it("reserves handshake budget for direct fallback when proxy stalls until timeout", async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const relayUrl = `http://127.0.0.1:${String((wss.address() as { port: number }).port)}`;

    const serverSockets: WebSocket[] = [];
    wss.on("connection", (ws) => {
      serverSockets.push(ws);
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const hs = completeServerHandshake({
          clientHelloFrame: rawToBuffer(data),
          hostId: TEST_HOST_ID,
          pskCandidates: [TEST_TOKEN],
          appVersion: "0.56.1",
        });
        // Delay >100ms to prove fallback was not starved down to the 100ms floor.
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(hs.serverHelloFrame, { binary: true });
          }
        }, 180).unref();
      });
    });

    const observed: Array<{ hasAgent: boolean; hasCreateConnection: boolean }> = [];
    const tunnel = new PeerRelayV2Tunnel({
      relayUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      handshakeTimeoutMs: 1_000,
      resumeGraceMs: 0,
      keepaliveIntervalMs: 0,
      env: {
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: "http://127.0.0.1:8080",
      },
      wsFactory: (url, opts: ClientOptions) => {
        const hasAgent = opts.agent !== undefined;
        const hasCreateConnection = typeof opts.createConnection === "function";
        observed.push({ hasAgent, hasCreateConnection });
        if (hasAgent) {
          // Hang silently until the proxy attempt times out.
          const stub = new EventEmitter() as unknown as WebSocket;
          (stub as unknown as { readyState: number }).readyState = WebSocket.CONNECTING;
          (stub as unknown as { terminate: () => void }).terminate = () => {
            (stub as unknown as { readyState: number }).readyState = WebSocket.CLOSED;
          };
          return stub;
        }
        return new WebSocket(url, opts);
      },
    });
    t.after(() => tunnel.close());

    await tunnel.ensureConnected();
    assert.equal(tunnel.connected, true);
    assert.deepEqual(observed, [
      { hasAgent: true, hasCreateConnection: false },
      { hasAgent: false, hasCreateConnection: true },
    ]);

    // Subsequent reconnects should remember the healthy direct transport first.
    serverSockets.at(-1)?.terminate();
    await until(() => !tunnel.connected);
    await tunnel.ensureConnected();
    assert.equal(tunnel.connected, true);
    assert.deepEqual(observed[2], { hasAgent: false, hasCreateConnection: true });
  });

  it("notifies connection state changes on resumeGrace disconnect and ResumeOk recovery, and wires them into PeerHostManager.onChange", async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const relayUrl = `http://127.0.0.1:${String((wss.address() as { port: number }).port)}`;

    let serverWs: WebSocket | undefined;
    let savedResumeKey: Buffer | undefined;
    let savedSessionId: string | undefined;
    let sawResumeHello = false;
    wss.on("connection", (ws) => {
      serverWs = ws;
      ws.send(JSON.stringify({ type: "paired" }));
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = rawToBuffer(data);
        if (!savedResumeKey) {
          const hs = completeServerHandshake({
            clientHelloFrame: buf,
            hostId: TEST_HOST_ID,
            pskCandidates: [TEST_TOKEN],
            appVersion: "0.56.1",
          });
          savedResumeKey = hs.resumeKey;
          savedSessionId = hs.tunnelSessionId;
          ws.send(hs.serverHelloFrame, { binary: true });
          return;
        }
        assert.equal(buf[0], PACKET_RESUME_HELLO);
        const parsed = parseResumeHello(buf);
        assert.equal(parsed.tunnelSessionId, savedSessionId);
        sawResumeHello = true;
        ws.send(
          createResumeOk({
            resumeKey: savedResumeKey,
            tunnelSessionId: savedSessionId!,
            clientLastRecvSeq: parsed.lastRecvSeq,
            hostLastRecvSeq: 0n,
            clientNonce: parsed.clientNonce,
          }),
          { binary: true },
        );
      });
    });

    const states: boolean[] = [];
    const tunnel = new PeerRelayV2Tunnel({
      relayUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      resumeGraceMs: 5_000,
      keepaliveIntervalMs: 0,
      env: {},
      onConnectionStateChanged: (connected) => states.push(connected),
    });
    t.after(() => tunnel.close());

    await tunnel.ensureConnected();
    assert.deepEqual(states, [true]);

    // Drop the underlying socket into resumeGrace and wait for automatic ResumeOk recovery.
    serverWs?.terminate();
    await until(() => sawResumeHello && tunnel.connected, 4_000);
    assert.deepEqual(states, [true, false, true]);

    // Also verify PeerHostManager.createRelayV2Tunnel wires the callback into onChange only when connected.
    const dir = mkdtempSync(join(tmpdir(), "codexhost-relay-notify-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const manager = new PeerHostManager(
      new PeerHostStore(new DataDir(dir)),
      async () => [],
      new EventHub(),
      { allowLoopback: true },
    );
    t.after(() => manager.close());

    const record: PeerRecord = {
      peerId: "22222222-2222-4333-8444-555555555555",
      name: "Relay-Notify",
      origin: `relay-v2://${TEST_HOST_ID}@${new URL(relayUrl).host}`,
      token: TEST_TOKEN,
      enabled: true,
      transportKind: "relay-v2",
      relayV2: {
        relayUrl,
        hostId: TEST_HOST_ID,
        trustDomain: "self-hosted",
      },
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    };

    const changedHostIds: Array<string | undefined> = [];
    manager.onChange = (hostId) => changedHostIds.push(hostId);

    const managedTunnel = (
      manager as unknown as { createRelayV2Tunnel: (r: PeerRecord) => PeerRelayV2Tunnel }
    ).createRelayV2Tunnel(record);
    t.after(() => managedTunnel.close());
    const client = new PeerHostClient(record, () => {}, {
      managedLoopbackPort: () => managedTunnel.livePort(),
      isTransportConnected: () => managedTunnel.connected,
    });
    t.after(() => client.close());
    (manager as unknown as { relayV2Tunnels: Map<string, PeerRelayV2Tunnel> }).relayV2Tunnels.set(
      record.peerId,
      managedTunnel,
    );
    (manager as unknown as { clients: Map<string, PeerHostClient> }).clients.set(
      record.peerId,
      client,
    );

    // While PeerHostClient is still connecting, tunnel connection state changes do not spam onChange.
    savedResumeKey = undefined;
    savedSessionId = undefined;
    sawResumeHello = false;
    await managedTunnel.ensureConnected();
    assert.equal(changedHostIds.length, 0);

    // Once PeerHostClient is connected, disconnect + resume recovery both notify onChange(client.hostId).
    client.state = "connected";
    serverWs?.terminate();
    await until(() => sawResumeHello && managedTunnel.connected, 4_000);
    assert.deepEqual(changedHostIds, [client.hostId, client.hostId]);
  });

  it("sanitizes malformed remote HTTP response headers and rejects out-of-range status codes without crashing the tunnel", async (t) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(() => wss.close());
    await once(wss, "listening");
    const relayUrl = `http://127.0.0.1:${String((wss.address() as { port: number }).port)}`;

    let closedCode: number | undefined;
    wss.on("connection", (ws) => {
      let cipher: RelayV2Cipher | undefined;
      ws.send(JSON.stringify({ type: "paired" }));
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = rawToBuffer(data);
        if (!cipher) {
          const hs = completeServerHandshake({
            clientHelloFrame: buf,
            hostId: TEST_HOST_ID,
            pskCandidates: [TEST_TOKEN],
            appVersion: "0.56.1",
          });
          cipher = hs.cipher;
          ws.send(hs.serverHelloFrame, { binary: true });
          return;
        }
        const frame = cipher.decryptMuxFrame(buf);
        if (frame.type !== MUX_HTTP_REQ_HEAD) return;
        if (frame.head.path === "/api/bad-headers") {
          ws.send(
            cipher.encryptMuxFrame({
              type: MUX_HTTP_RES_HEAD,
              streamId: frame.streamId,
              head: {
                status: 200,
                headers: {
                  "bad header": "oops",
                  "x-non-latin1": "非法值",
                  "x-ok": "preserved",
                },
              },
            }),
            { binary: true },
          );
          ws.send(
            cipher.encryptMuxFrame({
              type: MUX_HTTP_RES_BODY,
              streamId: frame.streamId,
              chunk: Buffer.from("clean-body", "utf8"),
            }),
            { binary: true },
          );
          ws.send(cipher.encryptMuxFrame({ type: MUX_HTTP_RES_END, streamId: frame.streamId }), {
            binary: true,
          });
          return;
        }
        if (frame.head.path === "/api/bad-status") {
          ws.send(
            cipher.encryptMuxFrame({
              type: MUX_HTTP_RES_HEAD,
              streamId: frame.streamId,
              head: { status: 9999, headers: {} },
            }),
            { binary: true },
          );
        }
      });
      ws.once("close", (code) => {
        closedCode = code;
      });
    });

    const tunnel = new PeerRelayV2Tunnel({
      relayUrl,
      hostId: TEST_HOST_ID,
      token: TEST_TOKEN,
      allowLoopback: true,
      resumeGraceMs: 0,
      keepaliveIntervalMs: 0,
      env: {},
    });
    t.after(() => tunnel.close());

    const localPort = await tunnel.ensureConnected();

    // 1) Invalid response header names & non-Latin-1 values are stripped cleanly instead of throwing inside writeHead.
    const okRes = await fetch(`http://127.0.0.1:${String(localPort)}/api/bad-headers`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("x-ok"), "preserved");
    assert.equal(okRes.headers.get("x-non-latin1"), null);
    assert.equal(await okRes.text(), "clean-body");

    // 2) Out-of-range HTTP status code fails the stream cleanly with 502 and closes the malformed relay session with 4400.
    const badRes = await fetch(`http://127.0.0.1:${String(localPort)}/api/bad-status`);
    assert.equal(badRes.status, 502);
    await until(() => closedCode === 4400);
  });
});
