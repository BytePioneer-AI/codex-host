import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import { OFFICIAL_RELAY_V2_WEB_ENTRY_URL } from "../src/remote-relay/settings.ts";
import {
  connectRelayV2,
  type ConnectRelayV2Options,
  type RelayV2ClientHandle,
} from "../src/remote-relay-v2/client.ts";
import { computeSpkiPin } from "../src/remote-relay-v2/links.ts";
import {
  fetchRelayV2NodesResult,
  isPublicPinnedIp,
  normalizePinnedRelayV2NodeUrl,
  parseRelayV2PinnedNodesPayload,
  probeRelayV2Node,
  type RelayV2PinnedDirectoryNode,
} from "../src/remote-relay-v2/nodes.ts";

const certPath = fileURLToPath(new URL("./fixtures/relay/cert.pem", import.meta.url));
const keyPath = fileURLToPath(new URL("./fixtures/relay/key.pem", import.meta.url));
const selfSignedCredentials = {
  cert: readFileSync(certPath),
  key: readFileSync(keyPath),
};
const VALID_SELF_SIGNED_PIN = computeSpkiPin(selfSignedCredentials.cert);
const WRONG_SPKI_PIN = "A".repeat(43);

function makeTempDataDir(): { data: DataDir; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-relay-pinned-"));
  return {
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate() && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(predicate(), `Timed out waiting for ${label}`);
}

describe("Relay v2 pinnedNodes catalog validation", () => {
  it("accepts public IPv4/IPv6 high-port entries and rejects private, CGNAT, 443, domain, and bad pin", () => {
    const validPin = "AbCdEf0123456789_-abcdefghijklmnopqrstuvwxyz".slice(0, 43);
    const validPin2 = "ZyXwVu9876543210-_ABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, 43);

    const parsed = parseRelayV2PinnedNodesPayload({
      version: 1,
      nodes: [{ id: "us-1", url: "https://ws.chost.dev" }],
      pinnedNodes: [
        {
          id: "CN-SH-1",
          url: "HTTPS://8.8.8.10:28443/",
          pin: validPin,
          region: "cn-east",
          label: "Shanghai",
        },
        {
          id: "cn-v6-1",
          url: "https://[2606:4700::0001]:18443",
          pin: validPin2,
          healthy: false,
        },
        // Invalid entries that must be dropped:
        { id: "dup-cn", url: "https://1.1.1.1:8443", pin: validPin },
        { id: "cn-sh-1", url: "https://1.1.1.2:8443", pin: validPin }, // duplicate id
        { id: "domain-1", url: "https://cn-1.n.chost.dev:8443", pin: validPin },
        { id: "plain-http", url: "http://8.8.8.10:8443", pin: validPin },
        { id: "port-443", url: "https://8.8.8.10:443", pin: validPin },
        { id: "port-80", url: "https://8.8.8.10:80", pin: validPin },
        { id: "port-1023", url: "https://8.8.8.10:1023", pin: validPin },
        { id: "no-port", url: "https://8.8.8.10", pin: validPin },
        { id: "with-path", url: "https://8.8.8.10:8443/prefix", pin: validPin },
        { id: "priv-10", url: "https://10.0.0.1:8443", pin: validPin },
        { id: "priv-172", url: "https://172.16.0.1:8443", pin: validPin },
        { id: "priv-192", url: "https://192.168.1.1:8443", pin: validPin },
        { id: "loopback-4", url: "https://127.0.0.1:8443", pin: validPin },
        { id: "linklocal-4", url: "https://169.254.169.254:8443", pin: validPin },
        { id: "doc4", url: "https://203.0.113.10:8443", pin: validPin },
        { id: "doc6", url: "https://[2001:db8::1]:8443", pin: validPin },
        { id: "numeric", url: "https://0x08080808:8443", pin: validPin },
        { id: "cgnat-low", url: "https://100.64.0.1:8443", pin: validPin },
        { id: "cgnat-high", url: "https://100.127.255.254:8443", pin: validPin },
        { id: "multicast-4", url: "https://224.0.0.1:8443", pin: validPin },
        { id: "reserved-4", url: "https://240.0.0.1:8443", pin: validPin },
        { id: "loopback-6", url: "https://[::1]:8443", pin: validPin },
        { id: "ula-6", url: "https://[fd12::1]:8443", pin: validPin },
        { id: "linklocal-6", url: "https://[fe80::1]:8443", pin: validPin },
        { id: "mapped-6", url: "https://[::ffff:8.8.8.10]:8443", pin: validPin },
        { id: "bad-pin-short", url: "https://8.8.8.11:8443", pin: "short" },
        { id: "bad-pin-pad", url: "https://8.8.8.12:8443", pin: `${validPin.slice(0, 42)}=` },
        { id: "bad-tier", url: "https://8.8.8.13:8443", pin: validPin, tier: "community" },
      ],
    });

    assert.deepEqual(parsed, [
      {
        id: "cn-sh-1",
        url: "https://8.8.8.10:28443",
        pin: validPin,
        region: "cn-east",
        label: "Shanghai",
        tier: "official",
        healthy: true,
      },
      {
        id: "cn-v6-1",
        url: "https://[2606:4700::1]:18443",
        pin: validPin2,
        tier: "official",
        healthy: false,
      },
      {
        id: "dup-cn",
        url: "https://1.1.1.1:8443",
        pin: validPin,
        tier: "official",
        healthy: true,
      },
    ]);

    assert.equal(isPublicPinnedIp("8.8.8.10"), true);
    assert.equal(isPublicPinnedIp("2606:4700::1"), true);
    assert.equal(isPublicPinnedIp("100.64.0.1"), false);
    assert.equal(isPublicPinnedIp("127.0.0.1"), false);
    assert.equal(isPublicPinnedIp("::ffff:8.8.8.10"), false);

    // Test-only allowPrivatePinnedIp permits loopback while still rejecting domains & port 443.
    assert.equal(
      normalizePinnedRelayV2NodeUrl("https://127.0.0.1:28443", { allowPrivatePinnedIp: true }),
      "https://127.0.0.1:28443",
    );
    assert.equal(
      normalizePinnedRelayV2NodeUrl("https://127.0.0.1:443", { allowPrivatePinnedIp: true }),
      undefined,
    );
    assert.equal(
      normalizePinnedRelayV2NodeUrl("https://localhost:28443", { allowPrivatePinnedIp: true }),
      undefined,
    );
  });

  it("fetches pinnedNodes from /v2/nodes.json with strict validation", async (t) => {
    const validPin = VALID_SELF_SIGNED_PIN;
    const srv = createHttpServer((req, res) => {
      if (req.url === "/v2/nodes.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            version: 1,
            nodes: [{ id: "us-1", url: "https://ws.chost.dev", healthy: true }],
            pinnedNodes: [
              { id: "cn-1", url: "https://8.8.8.10:28443", pin: validPin, healthy: true },
              { id: "bad-priv", url: "https://10.0.0.2:28443", pin: validPin, healthy: true },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;

    const result = await fetchRelayV2NodesResult(`http://127.0.0.1:${port}`, {
      allowInsecureHttp: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.nodes.length, 1);
    assert.equal(result.pinnedNodes?.length, 1);
    assert.equal(result.pinnedNodes?.[0]?.id, "cn-1");
    assert.equal(result.pinnedNodes?.[0]?.pin, validPin);
  });
});

describe("Relay v2 SPKI-pinned /healthz probing", () => {
  it("succeeds on matching leaf SPKI pin and immediately rejects mismatched pin", async (t) => {
    let requestCount = 0;
    const httpsServer = createHttpsServer(selfSignedCredentials, (req, res) => {
      requestCount += 1;
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            accepting: true,
            load: 0.1,
            activeConns: 2,
            capacity: 100,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    httpsServer.listen(0, "127.0.0.1");
    await once(httpsServer, "listening");
    t.after(() => {
      httpsServer.closeAllConnections();
      return new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    });
    const port = (httpsServer.address() as { port: number }).port;
    const nodeUrl = `https://127.0.0.1:${port}`;

    // Mismatched pin must fail BEFORE serving HTTP /healthz.
    const badProbe = await probeRelayV2Node(nodeUrl, {
      pin: WRONG_SPKI_PIN,
      probes: 2,
      timeoutMs: 2_000,
    });
    assert.equal(badProbe.reachable, false);
    assert.equal(badProbe.successCount, 0);
    assert.equal(requestCount, 0, "mismatched SPKI pin must abort socket before HTTP request");

    // Matching pin succeeds and parses JSON capacity metadata.
    const okProbe = await probeRelayV2Node(nodeUrl, {
      pin: VALID_SELF_SIGNED_PIN,
      probes: 2,
      timeoutMs: 2_000,
    });
    assert.equal(okProbe.reachable, true);
    assert.equal(okProbe.accepting, true);
    assert.equal(okProbe.activeConns, 2);
    assert.equal(okProbe.capacity, 100);
    assert.equal(okProbe.successCount, 2);
    assert.ok(requestCount >= 2);
  });
});

describe("RemoteRelay official dual-channel (public + SPKI pinned IP)", () => {
  it("attaches public and real self-signed TLS pinned nodes simultaneously without changing QR link", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);

    const localServer = createHttpServer((_req, res) => res.end("ok"));
    localServer.listen(0, "127.0.0.1");
    await once(localServer, "listening");
    t.after(() => new Promise<void>((resolve) => localServer.close(() => resolve())));

    // Real self-signed HTTPS + WSS mock pinned Relay v2 node.
    const registeredPinnedHostIds: string[] = [];
    const pinnedHttpsServer = createHttpsServer(selfSignedCredentials, (req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 1, capacity: 100 }));
        return;
      }
      if (req.url === "/v2/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ protocol: 2, version: "2.0.0", features: ["compact-link"] }));
        return;
      }
      res.writeHead(404).end();
    });
    const pinnedWss = new WebSocketServer({ noServer: true });
    pinnedHttpsServer.on("upgrade", (req, socket, head) => {
      if (req.url === "/v2/host") {
        pinnedWss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({ type: "challenge", nonce: "pin-nonce-1" }));
          ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw)) as { type?: string; hostId?: string };
            if (msg.type === "register" && msg.hostId) {
              registeredPinnedHostIds.push(msg.hostId);
              ws.send(
                JSON.stringify({
                  type: "registered",
                  hostId: msg.hostId,
                  heartbeatIntervalMs: 25_000,
                }),
              );
            }
          });
        });
        return;
      }
      socket.destroy();
    });
    pinnedHttpsServer.listen(0, "127.0.0.1");
    await once(pinnedHttpsServer, "listening");
    t.after(() => {
      pinnedWss.close();
      pinnedHttpsServer.closeAllConnections();
      return new Promise<void>((resolve) => pinnedHttpsServer.close(() => resolve()));
    });
    const pinnedPort = (pinnedHttpsServer.address() as { port: number }).port;
    const pinnedNodeUrl = `https://127.0.0.1:${pinnedPort}`;

    // Public mock node (plain HTTP + WS for fast local test).
    const registeredPublicHostIds: string[] = [];
    const publicServer = createHttpServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 1, capacity: 100 }));
        return;
      }
      res.writeHead(404).end();
    });
    const publicWss = new WebSocketServer({ noServer: true });
    publicServer.on("upgrade", (req, socket, head) => {
      if (req.url === "/v2/host") {
        publicWss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({ type: "challenge", nonce: "pub-nonce-1" }));
          ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw)) as { type?: string; hostId?: string };
            if (msg.type === "register" && msg.hostId) {
              registeredPublicHostIds.push(msg.hostId);
              ws.send(
                JSON.stringify({
                  type: "registered",
                  hostId: msg.hostId,
                  heartbeatIntervalMs: 25_000,
                }),
              );
            }
          });
        });
        return;
      }
      socket.destroy();
    });
    publicServer.listen(0, "127.0.0.1");
    await once(publicServer, "listening");
    t.after(() => {
      publicWss.close();
      publicServer.closeAllConnections();
      return new Promise<void>((resolve) => publicServer.close(() => resolve()));
    });
    const publicPort = (publicServer.address() as { port: number }).port;
    const publicNodeUrl = `http://127.0.0.1:${publicPort}`;

    const tokens = new AccessTokenStore(data);
    const relay = new RemoteRelay(data, true, localServer, new RequestTrust(), undefined, {
      accessTokens: tokens,
      connectV2: connectRelayV2,
      fetchNodes: async () => ({
        ok: true,
        nodes: [{ id: "hk-1", url: publicNodeUrl, region: "hk", tier: "official", healthy: true }],
        pinnedNodes: [
          {
            id: "cn-1",
            url: pinnedNodeUrl,
            pin: VALID_SELF_SIGNED_PIN,
            region: "cn-east",
            tier: "official",
            healthy: true,
          },
        ],
      }),
      probeNode: probeRelayV2Node,
    });
    t.after(() => {
      relay.close();
      for (const client of pinnedWss.clients) client.terminate();
      for (const client of publicWss.clients) client.terminate();
      pinnedWss.close();
      publicWss.close();
      pinnedHttpsServer.closeAllConnections();
      publicServer.closeAllConnections();
    });

    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });

    await waitUntil(
      () => relay.state.status === "connected" && relay.activePinnedV2Slot?.status === "connected",
      5_000,
      "both public and pinned channels connected",
    );

    assert.equal(registeredPublicHostIds.length, 1);
    assert.equal(registeredPinnedHostIds.length, 1);
    assert.equal(registeredPublicHostIds[0], registeredPinnedHostIds[0]);
    assert.equal(relay.activePinnedV2Slot?.nodeId, "cn-1");
    assert.equal(relay.activePinnedV2Slot?.relayUrl, pinnedNodeUrl);

    // Pairing URL remains strictly based on the public official entry & public node (no pin/IP bloat).
    const pairing = relay.pairingUrl(tokens.current().secret)!;
    assert.ok(pairing.startsWith(`${OFFICIAL_RELAY_V2_WEB_ENTRY_URL}/#`), pairing);
    assert.ok(
      !pairing.includes(VALID_SELF_SIGNED_PIN),
      "pairing URL must not embed pinned node pin",
    );
    assert.ok(
      !pairing.includes(`:${pinnedPort}`),
      "pairing URL must not embed pinned node IP/port",
    );

    relay.close();
    for (const client of pinnedWss.clients) client.terminate();
    for (const client of publicWss.clients) client.terminate();
  });

  it("isolates pinned failures from primary state, fails over independently, and propagates revocation & stop", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);

    const localServer = createHttpServer((_req, res) => res.end("ok"));
    const tokens = new AccessTokenStore(data);

    interface FakeConn {
      readonly opts: ConnectRelayV2Options;
      closed: boolean;
      drained: boolean;
      revocations: number;
    }
    const conns: FakeConn[] = [];
    const pinned1: RelayV2PinnedDirectoryNode = {
      id: "cn-1",
      url: "https://8.8.8.10:28443",
      pin: VALID_SELF_SIGNED_PIN,
      region: "cn-east",
      tier: "official",
      healthy: true,
    };
    const pinned2: RelayV2PinnedDirectoryNode = {
      id: "cn-2",
      url: "https://1.1.1.20:28443",
      pin: WRONG_SPKI_PIN,
      region: "cn-south",
      tier: "official",
      healthy: true,
    };

    let catalog = [pinned1, pinned2];
    let pendingProbe: Promise<void> | undefined;
    let probing = false;
    const probeReachable = new Set<string>(["https://hk-1.n.chost.dev", pinned1.url, pinned2.url]);

    const relay = new RemoteRelay(data, true, localServer, new RequestTrust(), undefined, {
      accessTokens: tokens,
      failoverCooldownMs: 20,
      failoverFailureThreshold: 1,
      allDrainingRetryMs: 50,
      fetchNodes: async () => ({
        ok: true,
        nodes: [
          {
            id: "hk-1",
            url: "https://hk-1.n.chost.dev",
            region: "hk",
            tier: "official",
            healthy: true,
          },
        ],
        pinnedNodes: catalog,
      }),
      probeNode: async (url) => {
        if (pendingProbe && url === pinned2.url) {
          probing = true;
          await pendingProbe;
        }
        if (!probeReachable.has(url)) {
          return { reachable: false, successCount: 0, totalCount: 2 };
        }
        return {
          reachable: true,
          rttMs: url === pinned1.url ? 15 : 120,
          accepting: true,
          activeConns: 1,
          capacity: 100,
          successCount: 2,
          totalCount: 2,
        };
      },
      connectV2: (opts) => {
        const entry: FakeConn = { opts, closed: false, drained: false, revocations: 0 };
        conns.push(entry);
        const handle: RelayV2ClientHandle = {
          close: () => {
            entry.closed = true;
          },
          drainForCutover: () => {
            entry.drained = true;
          },
          activeBridgeCount: () => 1,
          revokeInvalidSessions: () => {
            entry.revocations += 1;
          },
        };
        queueMicrotask(() => {
          if (!entry.closed && !entry.drained) {
            opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
          }
        });
        return handle;
      },
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });

    await waitUntil(
      () =>
        relay.state.status === "connected" &&
        relay.activePinnedV2Slot?.nodeId === "cn-1" &&
        relay.activePinnedV2Slot?.status === "connected",
      2_000,
      "initial dual attachment",
    );

    const primaryConn = conns.find((c) => c.opts.relayUrl === "https://hk-1.n.chost.dev")!;
    const pinned1Conn = conns.find((c) => c.opts.relayUrl === pinned1.url)!;
    assert.ok(primaryConn && pinned1Conn);
    assert.equal(pinned1Conn.opts.pin, pinned1.pin);

    // 1. Pinned-1 fails -> independent failover to pinned-2; primary remains untouched & connected!
    pinned1Conn.opts.attemptFailed?.({ consecutiveFailures: 1, reason: "unreachable" });
    await waitUntil(
      () =>
        relay.activePinnedV2Slot?.nodeId === "cn-2" &&
        relay.activePinnedV2Slot?.status === "connected",
      2_000,
      "pinned failover to cn-2",
    );
    assert.equal(relay.state.status, "connected");
    assert.equal(primaryConn.closed, false);
    assert.equal(pinned1Conn.drained, true);

    const pinned2Conn = conns.find((c) => c.opts.relayUrl === pinned2.url)!;
    assert.equal(pinned2Conn.opts.pin, pinned2.pin);

    // 2. Token revocation propagates to BOTH primary and active pinned handles!
    tokens.current();
    tokens.regenerate();
    assert.equal(primaryConn.revocations, 1);
    assert.equal(pinned2Conn.revocations, 1);
    assert.equal(pinned1Conn.revocations, 1);

    // 3. All pinned nodes go down -> pinned channel drops cleanly while primary stays connected!
    probeReachable.delete(pinned1.url);
    probeReachable.delete(pinned2.url);
    pinned2Conn.opts.attemptFailed?.({ consecutiveFailures: 1, reason: "unreachable" });
    await waitUntil(() => relay.activePinnedV2Slot === undefined, 2_000, "pinned channel cleared");
    assert.equal(relay.state.status, "connected");
    assert.equal(primaryConn.closed, false);

    // 4. Pinned node recovers -> background retry re-attaches pinned channel automatically!
    probeReachable.add(pinned1.url);
    await waitUntil(
      () =>
        relay.activePinnedV2Slot?.nodeId === "cn-1" &&
        relay.activePinnedV2Slot?.status === "connected",
      2_000,
      "pinned channel recovered",
    );
    const recoveredPinnedConn = conns.filter((c) => c.opts.pin !== undefined).at(-1)!;

    // A directory withdrawal during failover must supersede the pending probe.
    probeReachable.add(pinned2.url);
    let release!: () => void;
    pendingProbe = new Promise<void>((resolve) => {
      release = resolve;
    });
    recoveredPinnedConn.opts.attemptFailed?.({ consecutiveFailures: 1, reason: "unreachable" });
    await waitUntil(() => probing, 2000, "pending failover probe");
    catalog = [];
    await relay.probeV2Nodes();
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(relay.activePinnedV2Slot, undefined);
    assert.equal(conns.filter((c) => c.opts.pin !== undefined).at(-1), recoveredPinnedConn);

    // Closing also terminates draining bridges.
    relay.close();
    assert.equal(primaryConn.closed, true);
    assert.equal(recoveredPinnedConn.closed, true);
    assert.equal(pinned1Conn.closed, true);
    assert.equal(relay.activePinnedV2Slot, undefined);
  });
});
