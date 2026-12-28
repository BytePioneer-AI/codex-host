import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeRelayV2NodeScore,
  DEFAULT_OFFICIAL_NODE,
  filterRelayV2CandidateNodes,
  findLegacyFallbackRelayV2Nodes,
  findSiblingRelayV2Nodes,
  isEnvProxyActiveForUrl,
  parseRelayV2NodesPayload,
  probeRelayV2Node,
  probeRelayV2Nodes,
  rankRelayV2Nodes,
  selectBetterTransportProbe,
  stableRelayV2NodeTieHash,
  toWebRelayV2Nodes,
  type RelayV2DirectoryNode,
  type RelayV2TransportMode,
} from "../src/remote-relay-v2/nodes.ts";
import {
  computeSpkiPin,
  createRelayV2WsOptions,
  parseRelayV2PeerLink,
  triggerRelayV2RemoteSelfUpdate,
} from "../src/remote-relay-v2/links.ts";
import {
  fetchLatestRelayV2Version,
  parseLatestRelayV2Version,
  RelayV2LatestVersionCache,
} from "../src/remote-relay-v2/latest-version.ts";
import { registerRelayRpc } from "../src/remote-relay/rpc.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import {
  relayV2WebEntryUrl,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
} from "../src/remote-relay/settings.ts";
import { DataDir } from "../src/store.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import {
  connectRelayV2,
  type ConnectRelayV2Options,
  type RelayV2ClientHandle,
} from "../src/remote-relay-v2/client.ts";
import { OfficialV2AuxiliaryPool } from "../src/remote-relay/v2-official-pool.ts";
import { V2_CATALOG_CACHE_RELATIVE_PATH } from "../src/remote-relay/v2-catalog-cache.ts";
import { relayIdentity } from "../src/remote-relay/identity.ts";
import { PeerRelayV2Tunnel } from "../src/peer-relay-v2-tunnel.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import {
  isOfficialRelayV2Config,
  parseConnectionLink,
  PeerHostStore,
  validateRelayV2ShareOrigin,
} from "../src/peer-host-store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { LOCAL_CREDENTIAL } from "../src/auth.ts";
import {
  completeClientHandshake,
  completeServerHandshake,
  createClientHello,
  createResumeOk,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  PACKET_RESUME_HELLO,
  parseResumeHello,
} from "../src/remote-relay-v2/crypto.ts";
import { WebSocket, WebSocketServer } from "ws";

function makeTempDataDir(): { data: DataDir; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-relay-nodes-"));
  return {
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Keeps the event loop alive while awaiting callbacks driven by `.unref()` timers. */
async function waitWithTimeout(promise: Promise<void>, ms: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe("Relay v2 multi-node catalog & zero-tuning capacity ranking", () => {
  it("accepts only HTTPS official nodes, rejects community/unknown/plaintext http, and handles unhealthy default", () => {
    const parsed = parseRelayV2NodesPayload({
      version: 1,
      nodes: [
        { id: "us-la-1", url: "https://ws.chost.dev/", region: "us-west", label: "US West" },
        {
          id: "hk-comm",
          url: "https://hk-c.n.chost.dev",
          region: "hk",
          tier: "community",
        },
        {
          id: "partner-1",
          url: "https://p.example.com",
          tier: "partner",
        },
        {
          id: "plain-http",
          url: "http://plain.n.chost.dev",
          tier: "official",
        },
        { id: "down-1", url: "https://down.n.chost.dev", region: "eu", healthy: false },
        { id: "bad url", url: "ftp://invalid.example.com" },
      ],
    });
    assert.deepEqual(parsed, [
      {
        id: "us-la-1",
        url: "https://ws.chost.dev",
        region: "us-west",
        label: "US West",
        tier: "official",
        healthy: true,
      },
      {
        id: "down-1",
        url: "https://down.n.chost.dev",
        region: "eu",
        tier: "official",
        healthy: false,
      },
    ]);

    assert.deepEqual(
      filterRelayV2CandidateNodes(parsed).map((n) => n.id),
      ["us-la-1"],
    );

    // Empty catalog falls back to default official node.
    assert.deepEqual(filterRelayV2CandidateNodes([]), [DEFAULT_OFFICIAL_NODE]);

    // Explicitly unhealthy default official node is NEVER unconditionally re-injected.
    assert.deepEqual(
      filterRelayV2CandidateNodes([
        { id: "default", url: "https://ws.chost.dev", tier: "official", healthy: false },
      ]),
      [],
    );
  });

  it("ranks within 30ms speed tier by activeConns/capacity and deterministic (hostId, nodeId) tie-break", async () => {
    const candidates: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "hk-2", url: "https://hk-2.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
      { id: "sg-lossy", url: "https://sg-1.n.chost.dev", tier: "official", healthy: true },
    ];

    // hk-1 (40ms, 201/1000) and hk-2 (55ms, 200/1000) are both within 30ms speed tier (40..70ms).
    // hk-2 has lower activeConns/capacity -> wins over hk-1; us-1 (160ms) stays outside the 30ms tier.
    const ranked = await rankRelayV2Nodes(candidates, async (url) => {
      if (url.includes("hk-1")) {
        return {
          reachable: true,
          rttMs: 40,
          accepting: true,
          activeConns: 201,
          capacity: 1000,
          successCount: 2,
          totalCount: 2,
        };
      }
      if (url.includes("hk-2")) {
        return {
          reachable: true,
          rttMs: 55,
          accepting: true,
          activeConns: 200,
          capacity: 1000,
          successCount: 2,
          totalCount: 2,
        };
      }
      if (url.includes("ws.chost.dev")) {
        return {
          reachable: true,
          rttMs: 160,
          accepting: true,
          activeConns: 0,
          capacity: 1000,
          successCount: 2,
          totalCount: 2,
        };
      }
      return {
        reachable: true,
        rttMs: 35,
        accepting: true,
        activeConns: 0,
        capacity: 1000,
        successCount: 1,
        totalCount: 2,
      };
    });

    assert.deepEqual(
      ranked.map((n) => n.id),
      ["hk-2", "hk-1", "us-1", "sg-lossy"],
    );
    assert.equal(ranked[3]?.probe?.score, computeRelayV2NodeScore({ rttMs: 35, lostCount: 1 }));

    // Deterministic tie-break on equal utilization spreads across different hostIds.
    const equalNodes: RelayV2DirectoryNode[] = [
      { id: "node-a", url: "https://a.n.chost.dev", tier: "official", healthy: true },
      { id: "node-b", url: "https://b.n.chost.dev", tier: "official", healthy: true },
    ];
    const winners = new Set<string>();
    for (let i = 0; i < 16; i += 1) {
      const hostId = `host-${String(i).padStart(4, "0")}`;
      const r = await rankRelayV2Nodes(
        equalNodes,
        async () => ({
          reachable: true,
          rttMs: 40,
          accepting: true,
          activeConns: 100,
          capacity: 1000,
          successCount: 2,
          totalCount: 2,
        }),
        { hostId },
      );
      const expectedFirst =
        stableRelayV2NodeTieHash(hostId, "node-a") < stableRelayV2NodeTieHash(hostId, "node-b")
          ? "node-a"
          : "node-b";
      assert.equal(r[0]?.id, expectedFirst);
      winners.add(r[0]!.id);
    }
    assert.equal(winners.size, 2, "expected deterministic hash to spread across both equal nodes");
  });

  it("distinguishes soft_full fallback from quota_draining/quota_exceeded/draining unusable nodes", async () => {
    const candidates: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "sg-1", url: "https://sg-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];

    // hk-1 is soft_full, sg-1 is quota_draining, us-1 is accepting -> picks us-1.
    const acceptingWin = await rankRelayV2Nodes(candidates, async (url) => {
      if (url.includes("hk-1")) {
        return {
          reachable: true,
          rttMs: 25,
          accepting: false,
          reason: "soft_full",
          activeConns: 1741,
          capacity: 1741,
          successCount: 2,
          totalCount: 2,
        };
      }
      if (url.includes("sg-1")) {
        return {
          reachable: true,
          rttMs: 30,
          accepting: false,
          reason: "quota_draining",
          activeConns: 10,
          capacity: 1741,
          successCount: 2,
          totalCount: 2,
        };
      }
      return {
        reachable: true,
        rttMs: 160,
        accepting: true,
        activeConns: 20,
        capacity: 1741,
        successCount: 2,
        totalCount: 2,
      };
    });
    assert.deepEqual(
      acceptingWin.map((n) => n.id),
      ["us-1"],
    );

    // All nodes are soft_full -> degraded fallback keeps soft_full nodes.
    const allSoftFull = await rankRelayV2Nodes(candidates.slice(0, 2), async (url) => ({
      reachable: true,
      rttMs: url.includes("hk-1") ? 40 : 45,
      accepting: false,
      reason: "soft_full",
      activeConns: url.includes("hk-1") ? 1900 : 1750,
      capacity: 1741,
      successCount: 2,
      totalCount: 2,
    }));
    assert.deepEqual(
      allSoftFull.map((n) => n.id),
      ["sg-1", "hk-1"],
    );

    // All nodes are quota_draining / quota_exceeded -> returns [] (never false-online).
    const allQuotaDraining = await rankRelayV2Nodes(candidates.slice(0, 2), async (url) => ({
      reachable: true,
      rttMs: 30,
      accepting: false,
      reason: url.includes("hk-1") ? "quota_draining" : "quota_exceeded",
      activeConns: 5,
      capacity: 1741,
      successCount: 2,
      totalCount: 2,
    }));
    assert.deepEqual(allQuotaDraining, []);
  });

  it("recognizes retired healthy:false official URLs without re-selecting them or re-injecting unhealthy default", () => {
    const catalog: RelayV2DirectoryNode[] = [
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
      { id: "eu-1", url: "https://eu-1.n.chost.dev", tier: "official", healthy: true },
      { id: "retired-hk", url: "https://old-hk.n.chost.dev", tier: "official", healthy: false },
    ];

    // Retired non-default official URL is recognized as official and finds healthy sibling eu-1,
    // without re-injecting explicitly unhealthy ws.chost.dev or retired-hk.
    assert.deepEqual(findSiblingRelayV2Nodes("https://old-hk.n.chost.dev", catalog), [
      "https://eu-1.n.chost.dev",
    ]);

    // P0-8: Official *.n.chost.dev node completely removed from nodes.json still discovers
    // current healthy official siblings, while self-hosted/pinned/insecure URLs return [].
    const removedOldCatalog: RelayV2DirectoryNode[] = [
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    assert.deepEqual(findSiblingRelayV2Nodes("https://hk-1.n.chost.dev", removedOldCatalog), [
      "https://jp-1.n.chost.dev",
    ]);
    assert.deepEqual(
      findSiblingRelayV2Nodes("https://hk-1.n.chost.dev", removedOldCatalog, {
        pin: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_",
      }),
      [],
    );
    assert.deepEqual(findSiblingRelayV2Nodes("http://hk-1.n.chost.dev", removedOldCatalog), []);

    // Private self-hosted relay never probes public directory nodes.
    assert.deepEqual(findSiblingRelayV2Nodes("https://relay.private.example", catalog), []);
  });

  it("parses JSON /healthz capacity+reason and treats legacy plain 'ok' as unknown load (not 0)", async () => {
    let seenAccept = "";
    const jsonSrv = createServer((req, res) => {
      seenAccept = String(req.headers.accept ?? "");
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            accepting: false,
            load: 1,
            activeConns: 1741,
            capacity: 1741,
            reason: "soft_full",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    const legacySrv = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      res.writeHead(404).end();
    });

    await Promise.all([
      new Promise<void>((r) => jsonSrv.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => legacySrv.listen(0, "127.0.0.1", () => r())),
    ]);
    const jsonPort = (jsonSrv.address() as { port: number }).port;
    const legacyPort = (legacySrv.address() as { port: number }).port;

    try {
      const jsonProbe = await probeRelayV2Node(`http://127.0.0.1:${jsonPort}`, { probes: 1 });
      assert.ok(seenAccept.includes("application/json"));
      assert.equal(jsonProbe.reachable, true);
      assert.equal(jsonProbe.accepting, false);
      assert.equal(jsonProbe.activeConns, 1741);
      assert.equal(jsonProbe.capacity, 1741);
      assert.equal(jsonProbe.reason, "soft_full");

      const legacyProbe = await probeRelayV2Node(`http://127.0.0.1:${legacyPort}`, { probes: 1 });
      assert.equal(legacyProbe.reachable, true);
      assert.equal(legacyProbe.accepting, true);
      assert.equal(legacyProbe.load, undefined);
      assert.equal(legacyProbe.activeConns, undefined);
      assert.equal(legacyProbe.capacity, undefined);

      // A known-empty node (0/1000) beats a legacy plain "ok" node (unknown utilization = 0.5)
      // within the 30ms speed tier.
      const ranked = await rankRelayV2Nodes(
        [
          { id: "legacy", url: `http://127.0.0.1:${legacyPort}`, tier: "official", healthy: true },
          { id: "known-empty", url: "https://empty.n.chost.dev", tier: "official", healthy: true },
        ],
        async (url) =>
          url.includes("empty")
            ? {
                reachable: true,
                rttMs: 25,
                accepting: true,
                activeConns: 0,
                capacity: 1000,
                successCount: 1,
                totalCount: 1,
              }
            : {
                reachable: true,
                rttMs: 20,
                accepting: true,
                successCount: 1,
                totalCount: 1,
              },
      );
      assert.deepEqual(
        ranked.map((n) => n.id),
        ["known-empty", "legacy"],
      );
    } finally {
      await Promise.all([
        new Promise<void>((r) => jsonSrv.close(() => r())),
        new Promise<void>((r) => legacySrv.close(() => r())),
      ]);
    }
  });

  it("uses widened probe timeouts, stops early after a probe-1 timeout, and keeps probe-1 samples within totalBudgetMs", async () => {
    const observedOptions: Array<{ timeoutMs?: number; totalBudgetMs?: number }> = [];
    await probeRelayV2Nodes(
      [{ id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true }],
      async (_url, opts) => {
        observedOptions.push({ timeoutMs: opts?.timeoutMs, totalBudgetMs: opts?.totalBudgetMs });
        return {
          reachable: true,
          rttMs: 120,
          accepting: true,
          successCount: 2,
          totalCount: 2,
        };
      },
    );
    assert.equal(observedOptions.length, 1);
    assert.equal(observedOptions[0]?.timeoutMs, 8_000);
    assert.ok((observedOptions[0]?.totalBudgetMs ?? 0) >= 11_000);

    // A blackholed server that never responds must only receive 1 probe (stops early on timeout
    // instead of burning 2x timeoutMs).
    let blackholeRequests = 0;
    const blackholeSockets = new Set<import("node:net").Socket>();
    const blackholeSrv = createServer((req) => {
      blackholeRequests += 1;
      if (req.socket) blackholeSockets.add(req.socket);
    });

    // A slow server that completes probe 1 in ~160ms then hangs on probe 2 must still be marked
    // reachable when totalBudgetMs cuts probe 2 short before the outer cap fires.
    let slowRequests = 0;
    const slowSockets = new Set<import("node:net").Socket>();
    const slowSrv = createServer((req, res) => {
      slowRequests += 1;
      if (req.socket) slowSockets.add(req.socket);
      if (slowRequests === 1) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 1, capacity: 100 }));
          }
        }, 160);
      }
    });

    await Promise.all([
      new Promise<void>((r) => blackholeSrv.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => slowSrv.listen(0, "127.0.0.1", () => r())),
    ]);
    const blackholePort = (blackholeSrv.address() as { port: number }).port;
    const slowPort = (slowSrv.address() as { port: number }).port;

    try {
      const startedAt = performance.now();
      const timedOut = await probeRelayV2Node(`http://127.0.0.1:${blackholePort}`, {
        probes: 2,
        timeoutMs: 120,
      });
      const elapsed = performance.now() - startedAt;
      assert.equal(timedOut.reachable, false);
      assert.equal(timedOut.successCount, 0);
      assert.equal(blackholeRequests, 1, "expected probe to stop after probe-1 timeout");
      assert.ok(elapsed < 230, `expected single timeout wait (<230ms), got ${elapsed}ms`);

      const [slowResult] = await probeRelayV2Nodes(
        [{ id: "slow-1", url: `http://127.0.0.1:${slowPort}`, tier: "official", healthy: true }],
        probeRelayV2Node,
        { totalBudgetMs: 420 },
      );
      assert.equal(slowResult?.probe?.reachable, true);
      assert.equal(slowResult?.probe?.successCount, 1);
      assert.ok((slowResult?.probe?.rttMs ?? 0) >= 140);
    } finally {
      for (const s of blackholeSockets) s.destroy();
      for (const s of slowSockets) s.destroy();
      await Promise.all([
        new Promise<void>((r) => blackholeSrv.close(() => r())),
        new Promise<void>((r) => slowSrv.close(() => r())),
      ]);
    }
  });

  it("measures post-warmup 1-RTT over a reused Keep-Alive socket, closes it after probing, and falls back when request 2 fails or is skipped by budget", async () => {
    let tcpConnections = 0;
    let requestCount = 0;
    const openSockets = new Set<import("node:net").Socket>();
    let resolveAllClosed: (() => void) | undefined;
    let allClosed = new Promise<void>((resolve) => {
      resolveAllClosed = resolve;
    });

    const keepAliveSrv = createServer((req, res) => {
      if (req.url !== "/healthz") {
        res.writeHead(404).end();
        return;
      }
      requestCount += 1;
      const reqIndex = requestCount;
      // Delay the initial request on each connection to simulate cold TCP/TLS handshake latency;
      // subsequent requests on the reused Keep-Alive socket respond immediately.
      if (reqIndex % 2 === 1) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 10, capacity: 100 }));
          }
        }, 160);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 12, capacity: 100 }));
    });
    keepAliveSrv.on("connection", (socket) => {
      tcpConnections += 1;
      openSockets.add(socket);
      socket.on("close", () => {
        openSockets.delete(socket);
        if (openSockets.size === 0) {
          resolveAllClosed?.();
        }
      });
    });

    let failSecondRequests = 0;
    const failSecondSockets = new Set<import("node:net").Socket>();
    const failSecondSrv = createServer((req, res) => {
      if (req.socket) failSecondSockets.add(req.socket);
      failSecondRequests += 1;
      if (failSecondRequests === 1) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 5, capacity: 100 }));
          }
        }, 60);
        return;
      }
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("overloaded");
    });

    let budgetRequests = 0;
    const budgetSockets = new Set<import("node:net").Socket>();
    const budgetSrv = createServer((req, res) => {
      if (req.socket) budgetSockets.add(req.socket);
      budgetRequests += 1;
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 3, capacity: 100 }));
        }
      }, 110);
    });

    await Promise.all([
      new Promise<void>((r) => keepAliveSrv.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => failSecondSrv.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => budgetSrv.listen(0, "127.0.0.1", () => r())),
    ]);
    const keepAlivePort = (keepAliveSrv.address() as { port: number }).port;
    const failSecondPort = (failSecondSrv.address() as { port: number }).port;
    const budgetPort = (budgetSrv.address() as { port: number }).port;

    try {
      // 1) Default probe (probes = 2): 1 TCP connection reused for 2 requests, rttMs reflects
      //    fast post-warmup 1-RTT (< 80ms) instead of the 160ms warmup, and socket closes promptly.
      const res = await probeRelayV2Node(`http://127.0.0.1:${keepAlivePort}`, { env: {} });
      assert.equal(res.reachable, true);
      assert.equal(res.successCount, 2);
      assert.equal(res.totalCount, 2);
      assert.equal(requestCount, 2);
      assert.equal(tcpConnections, 1, "expected 2 HTTP probes to reuse 1 TCP connection");
      assert.ok(
        (res.rttMs ?? Number.POSITIVE_INFINITY) < 80,
        `expected reused 1-RTT < 80ms (excluding 160ms warmup), got ${res.rttMs}ms`,
      );
      assert.equal(res.score, res.rttMs);
      assert.equal(res.activeConns, 12);
      await waitWithTimeout(allClosed, 1000, "keep-alive socket close after probe");
      assert.equal(openSockets.size, 0);

      // 2) Direct transport mode also reuses 1 TCP connection via agent.createConnection and cleans up.
      allClosed = new Promise<void>((resolve) => {
        resolveAllClosed = resolve;
      });
      const directRes = await probeRelayV2Node(`http://127.0.0.1:${keepAlivePort}`, {
        transport: "direct",
      });
      assert.equal(directRes.reachable, true);
      assert.equal(directRes.transport, "direct");
      assert.equal(requestCount, 4);
      assert.equal(tcpConnections, 2, "expected direct probe to reuse 1 TCP connection");
      assert.ok(
        (directRes.rttMs ?? Number.POSITIVE_INFINITY) < 80,
        `expected direct reused 1-RTT < 80ms, got ${directRes.rttMs}ms`,
      );
      await waitWithTimeout(allClosed, 1000, "direct keep-alive socket close after probe");
      assert.equal(openSockets.size, 0);

      // 3) Request 2 fails after Request 1 succeeded -> falls back to Request 1 latency + loss penalty.
      const fallback = await probeRelayV2Node(`http://127.0.0.1:${failSecondPort}`, { env: {} });
      assert.equal(fallback.reachable, true);
      assert.equal(fallback.successCount, 1);
      assert.equal(fallback.totalCount, 2);
      assert.equal(fallback.activeConns, 5);
      assert.ok(
        (fallback.rttMs ?? 0) >= 45,
        `expected fallback to warmup latency >= 45ms, got ${fallback.rttMs}ms`,
      );
      assert.equal(
        fallback.score,
        computeRelayV2NodeScore({ rttMs: fallback.rttMs!, lostCount: 1 }),
      );

      // 4) Budget runs out before Request 2 can start -> falls back to Request 1 latency with 0 loss.
      const budgetProbe = await probeRelayV2Node(`http://127.0.0.1:${budgetPort}`, {
        totalBudgetMs: 170,
        env: {},
      });
      assert.equal(budgetRequests, 1);
      assert.equal(budgetProbe.reachable, true);
      assert.equal(budgetProbe.successCount, 1);
      assert.equal(budgetProbe.totalCount, 1);
      assert.equal(budgetProbe.activeConns, 3);
      assert.equal(budgetProbe.score, budgetProbe.rttMs);
    } finally {
      for (const s of openSockets) s.destroy();
      for (const s of failSecondSockets) s.destroy();
      for (const s of budgetSockets) s.destroy();
      await Promise.all([
        new Promise<void>((r) => keepAliveSrv.close(() => r())),
        new Promise<void>((r) => failSecondSrv.close(() => r())),
        new Promise<void>((r) => budgetSrv.close(() => r())),
      ]);
    }
  });

  it("supports env-proxy dual-path detection, transport tie-breaking, WS direct options, and skips dual probes without env proxy", async () => {
    // 1) isEnvProxyActiveForUrl strictly requires NODE_USE_ENV_PROXY=1, matching scheme proxy, and non-matching NO_PROXY.
    assert.equal(
      isEnvProxyActiveForUrl("https://ws.chost.dev", {
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
      false,
    );
    assert.equal(
      isEnvProxyActiveForUrl("https://ws.chost.dev", {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
      true,
    );
    assert.equal(
      isEnvProxyActiveForUrl("wss://hk-1.n.chost.dev/v2/host", {
        NODE_USE_ENV_PROXY: "1",
        https_proxy: "http://127.0.0.1:7897",
      }),
      true,
    );
    assert.equal(
      isEnvProxyActiveForUrl("http://example.com", {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
      false,
    );
    assert.equal(
      isEnvProxyActiveForUrl("https://ws.chost.dev", {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "localhost,127.0.0.1,.chost.dev",
      }),
      false,
    );
    assert.equal(
      isEnvProxyActiveForUrl("https://hk-1.n.chost.dev", {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: "localhost,ws.chost.dev",
      }),
      true,
    );
    assert.equal(
      isEnvProxyActiveForUrl("https://ws.chost.dev", {
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        no_proxy: "",
        NO_PROXY: ".chost.dev",
      }),
      false,
    );

    // 2) selectBetterTransportProbe picks faster path, prefers direct within 30ms tie, and handles single-path failure.
    const mk = (
      transport: RelayV2TransportMode,
      opts: { reachable?: boolean; rttMs?: number; accepting?: boolean; reason?: string } = {},
    ) => ({
      reachable: opts.reachable ?? true,
      ...(opts.rttMs !== undefined ? { rttMs: opts.rttMs } : {}),
      accepting: opts.accepting ?? true,
      ...(opts.reason ? { reason: opts.reason } : {}),
      transport,
      successCount: opts.reachable === false ? 0 : 2,
      totalCount: 2,
      score: opts.reachable === false ? Number.POSITIVE_INFINITY : (opts.rttMs ?? 100),
    });

    const directFaster = selectBetterTransportProbe(
      mk("direct", { rttMs: 164 }),
      mk("proxy", { rttMs: 1100 }),
    );
    assert.equal(directFaster.transport, "direct");
    assert.deepEqual(directFaster.transportScores, { direct: 164, proxy: 1100 });

    const proxyFaster = selectBetterTransportProbe(
      mk("direct", { rttMs: 320 }),
      mk("proxy", { rttMs: 90 }),
    );
    assert.equal(proxyFaster.transport, "proxy");

    const tiePrefersDirect = selectBetterTransportProbe(
      mk("direct", { rttMs: 110 }),
      mk("proxy", { rttMs: 85 }),
    );
    assert.equal(tiePrefersDirect.transport, "direct");

    const proxyOnlyReachable = selectBetterTransportProbe(
      mk("direct", { reachable: false }),
      mk("proxy", { rttMs: 200 }),
    );
    assert.equal(proxyOnlyReachable.transport, "proxy");

    // 3) createRelayV2WsOptions: direct sets createConnection without disabling TLS verification;
    //    proxy attaches globalAgent so ws actually tunnels through NODE_USE_ENV_PROXY;
    //    default omits both; SPKI pin path remains untouched.
    const directWsOpts = createRelayV2WsOptions("wss://ws.chost.dev/v2/host", {
      transport: "direct",
    });
    assert.equal(directWsOpts.agent, undefined);
    assert.equal(typeof directWsOpts.createConnection, "function");
    assert.notEqual(directWsOpts.rejectUnauthorized, false);

    const proxyWsOpts = createRelayV2WsOptions("wss://ws.chost.dev/v2/host", {
      transport: "proxy",
    });
    assert.ok(proxyWsOpts.agent !== undefined);
    assert.equal(proxyWsOpts.createConnection, undefined);

    const defaultWsOpts = createRelayV2WsOptions("wss://ws.chost.dev/v2/host");
    assert.equal(defaultWsOpts.agent, undefined);
    assert.equal(defaultWsOpts.createConnection, undefined);

    const pinnedWsOpts = createRelayV2WsOptions("wss://1.2.3.4/v2/host", {
      pin: "A".repeat(43),
      transport: "direct",
    });
    assert.equal(pinnedWsOpts.rejectUnauthorized, false);
    assert.equal(typeof pinnedWsOpts.createConnection, "function");

    // 4) probeRelayV2Node skips dual-probe when no env proxy is active (1 request) and runs dual-probe
    //    when env proxy is active (2 requests) without mutating process.env.
    let requestCount = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/healthz") {
        requestCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 1, capacity: 100 }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    const envSnapshot = { ...process.env };
    try {
      const noProxyProbe = await probeRelayV2Node(`http://127.0.0.1:${port}`, {
        probes: 1,
        env: {},
      });
      assert.equal(noProxyProbe.reachable, true);
      assert.equal(noProxyProbe.transport, undefined);
      assert.equal(requestCount, 1);

      const dualProbe = await probeRelayV2Node(`http://127.0.0.1:${port}`, {
        probes: 1,
        env: { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:7897" },
      });
      assert.equal(dualProbe.reachable, true);
      assert.equal(dualProbe.transport, "direct");
      assert.equal(
        requestCount,
        3,
        "expected dual-path probe to issue both direct and proxy probes",
      );
      assert.deepEqual({ ...process.env }, envSnapshot, "must never mutate process.env");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("RemoteRelay multi-node P1 fixes (graceful cutover, hot-update, trust boundary, 4403)", () => {
  it("gracefully cuts over on quota_warning: registers on B first, drains A without closing active bridges, revokes & closes both", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);
    let catalog: RelayV2DirectoryNode[] = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        region: "hk",
        label: "Hong Kong",
        tier: "official",
        healthy: true,
      },
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        region: "us-west",
        label: "US West",
        tier: "official",
        healthy: true,
      },
    ];
    const events: string[] = [];
    const attempts: ConnectRelayV2Options[] = [];
    const primaryAttempts = (): ConnectRelayV2Options[] =>
      attempts.filter((a) => a.standbyPoolSize !== 0);
    let revokedCount = 0;

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      accessTokens: tokens,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) =>
        url.includes("hk-1")
          ? {
              reachable: true,
              rttMs: 40,
              accepting: true,
              activeConns: 10,
              capacity: 1000,
              successCount: 2,
              totalCount: 2,
            }
          : {
              reachable: true,
              rttMs: 150,
              accepting: true,
              activeConns: 10,
              capacity: 1000,
              successCount: 2,
              totalCount: 2,
            },
      failoverCooldownMs: 0,
      failoverFailureThreshold: 2,
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        const tag = opts.relayUrl.includes("hk-1")
          ? "A"
          : opts.relayUrl.includes("ws.chost.dev")
            ? "B"
            : "C";
        events.push(`dial:${tag}`);
        queueMicrotask(() => {
          events.push(`registered:${tag}`);
          opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            events.push(`close:${tag}`);
          },
          drainForCutover: () => {
            events.push(`drain:${tag}`);
          },
          activeBridgeCount: () => (tag === "A" ? 1 : 0),
          revokeInvalidSessions: () => {
            revokedCount += 1;
            events.push(`revoke:${tag}`);
          },
        };
      },
    });

    try {
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(relay.state.status, "connected");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://hk-1.n.chost.dev");
      }

      // Directory hot-update: B replaced by C before failover!
      catalog = [
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          region: "hk",
          label: "Hong Kong",
          tier: "official",
          healthy: true,
        },
        {
          id: "jp-1",
          url: "https://jp-1.n.chost.dev",
          region: "jp",
          label: "Tokyo",
          tier: "official",
          healthy: true,
        },
      ];

      // Trigger quota_warning on A -> must refresh directory, register on C FIRST, then drainForCutover on A (NOT close!).
      primaryAttempts()[0]?.quotaWarning?.({
        retryAfterMs: 60_000,
        reason: "monthly_quota_draining",
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(relay.state.status, "connected");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://jp-1.n.chost.dev");
        assert.equal(relay.state.nodeId, "jp-1");
      }
      const regC = events.indexOf("registered:C");
      const drainA = events.indexOf("drain:A");
      assert.ok(
        regC >= 0 && drainA > regC,
        `expected registered:C before drain:A, got ${events.join(", ")}`,
      );
      assert.ok(
        !events.includes("close:A"),
        "active bridge on A must NOT be closed on quota_warning cutover",
      );

      // Token revocation must cover active C, draining A, and auxiliary fallback B.
      tokens.current();
      tokens.regenerate();
      assert.equal(revokedCount, 3);
      assert.ok(events.includes("revoke:A"));
      assert.ok(events.includes("revoke:B"));
      assert.ok(events.includes("revoke:C"));

      // Explicit relay.close() must close active C, draining A, and auxiliary B.
      relay.close();
      assert.ok(events.includes("close:A"));
      assert.ok(events.includes("close:B"));
      assert.ok(events.includes("close:C"));
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("backs off cleanly when all official nodes are quota_draining, defers cooldown warnings, and stops on 4403 without failover", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];
    let allDraining = true;
    const attempts: ConnectRelayV2Options[] = [];
    const primaryAttempts = (): ConnectRelayV2Options[] =>
      attempts.filter((a) => a.standbyPoolSize !== 0);

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) =>
        allDraining
          ? {
              reachable: true,
              rttMs: 30,
              accepting: false,
              reason: "quota_draining",
              activeConns: 5,
              capacity: 1000,
              successCount: 2,
              totalCount: 2,
            }
          : {
              reachable: true,
              rttMs: url.includes("hk-1") ? 30 : 120,
              accepting: true,
              activeConns: 5,
              capacity: 1000,
              successCount: 2,
              totalCount: 2,
            },
      failoverCooldownMs: 60,
      allDrainingRetryMs: 60,
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
        return {
          close: () => {},
          drainForCutover: () => {},
          activeBridgeCount: () => 0,
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 25));

      // Must NOT register false-online on a quota_draining node!
      assert.equal(attempts.length, 0);
      assert.deepEqual(relay.state, {
        status: "connecting",
        protocol: "v2",
        reason: "quota-draining",
      });

      // Recover nodes -> backed-off retry registers cleanly (primary on hk-1 + aux on ws.chost.dev).
      allDraining = false;
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(primaryAttempts().length, 1);
      assert.equal(primaryAttempts()[0]?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(relay.state.status, "connected");

      // Trigger first failover to us-1, then immediately fire quota_warning during cooldown:
      // must be deferred and execute once cooldown elapses!
      primaryAttempts()[0]?.quotaWarning?.({
        retryAfterMs: 1000,
        reason: "monthly_quota_draining",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(primaryAttempts().length, 2);
      assert.equal(primaryAttempts()[1]?.relayUrl, "https://ws.chost.dev");

      primaryAttempts()[1]?.quotaWarning?.({
        retryAfterMs: 1000,
        reason: "monthly_quota_draining",
      });
      assert.equal(primaryAttempts().length, 2, "must respect cooldown immediately");
      await new Promise((r) => setTimeout(r, 85));
      assert.equal(primaryAttempts().length, 3, "deferred quota_warning must run after cooldown");
      assert.equal(primaryAttempts()[2]?.relayUrl, "https://hk-1.n.chost.dev");

      // 4403 admin disabled (`stopped("banned")`) must stop relay without failover.
      primaryAttempts()[2]?.stopped("banned");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(primaryAttempts().length, 3);
      assert.deepEqual(relay.state, { status: "off", protocol: "v2", reason: "banned" });
      assert.equal(relay.access.enabled, false);
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("pins official webEntryUrl, blocks self-hosted directory queries, caches empty directory, and uses unified selection in beginV2Migration", async () => {
    // Switching back to official must NEVER inherit a saved custom relayV2WebEntryUrl.
    assert.equal(
      relayV2WebEntryUrl({
        relayKind: "official",
        relayV2WebEntryUrl: "https://custom.example.com",
      }),
      OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    );

    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    let fetchCalls = 0;
    let directoryResult: { ok: boolean; nodes: RelayV2DirectoryNode[] } = {
      ok: true,
      nodes: [
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          label: "Hong Kong",
          tier: "official",
          healthy: true,
        },
        {
          id: "us-1",
          url: "https://ws.chost.dev",
          label: "US West",
          tier: "official",
          healthy: true,
        },
      ],
    };

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async (url) => {
        fetchCalls += 1;
        assert.equal(url, OFFICIAL_RELAY_V2_WEB_ENTRY_URL);
        return directoryResult;
      },
      probeNode: async (url) => ({
        reachable: true,
        rttMs: url.includes("hk-1") ? 35 : 140,
        accepting: true,
        activeConns: 5,
        capacity: 1000,
        successCount: 2,
        totalCount: 2,
      }),
      connectV2: (opts): RelayV2ClientHandle => {
        queueMicrotask(() => {
          opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {},
          drainForCutover: () => {},
          activeBridgeCount: () => 0,
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      // Background refresh on a self-hosted host must NEVER query official directory.
      relay.setEnabled(true, undefined, {
        kind: "self-hosted",
        protocol: "v2",
        relayUrl: "https://self.example.com",
      });
      await relay.refreshV2Nodes(true);
      assert.equal(fetchCalls, 0);
      assert.equal(relay.access.v2Nodes, undefined);

      // Explicit UI preview probe returns official nodes without mutating self-hosted routing cache or aux slots.
      const previewNodes = await relay.probeV2Nodes();
      assert.equal(fetchCalls, 1);
      assert.equal(previewNodes.length, 2);
      assert.equal(previewNodes.find((n) => n.id === "hk-1")?.rttMs, 35);
      assert.equal(relay.access.v2Nodes, undefined);
      assert.equal(relay.activeAuxiliaryV2Slots.length, 0);

      // Disable self-hosted, switch to official -> legitimate empty directory clears stale cache.
      relay.setEnabled(false);
      relay.setEnabled(false, undefined, { kind: "official", protocol: "v2" });
      await relay.refreshV2Nodes(true);
      assert.equal(fetchCalls, 2);
      assert.equal(relay.access.v2Nodes?.length, 2);

      // Fetch failure keeps last trusted directory.
      directoryResult = { ok: false, nodes: [] };
      await relay.refreshV2Nodes(true);
      assert.equal(relay.access.v2Nodes?.length, 2);

      // Empty directory response also preserves last trusted directory instead of wiping it.
      directoryResult = { ok: true, nodes: [] };
      await relay.refreshV2Nodes(true);
      assert.equal(relay.access.v2Nodes?.length, 2);

      // Restore 2-node directory -> v1->v2 beginV2Migration uses unified selection and picks hk-1!
      directoryResult = {
        ok: true,
        nodes: [
          {
            id: "hk-1",
            url: "https://hk-1.n.chost.dev",
            label: "Hong Kong",
            tier: "official",
            healthy: true,
          },
          {
            id: "us-1",
            url: "https://ws.chost.dev",
            label: "US West",
            tier: "official",
            healthy: true,
          },
        ],
      };
      await relay.refreshV2Nodes(true);
      const staged = await relay.beginV2Migration({ kind: "official" });
      assert.equal(staged.relayUrl, "https://hk-1.n.chost.dev");
      relay.abortV2Migration();
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("falls back to direct WebSocket connect when /healthz probes time out, fails over once per candidate, and still honors all-unhealthy catalogs", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    let catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];
    let wsMode: "us-succeeds" | "all-fail" = "us-succeeds";
    const attempts: ConnectRelayV2Options[] = [];
    const primaryAttempts = (): ConnectRelayV2Options[] =>
      attempts.filter((a) => a.standbyPoolSize !== 0);

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async () => ({
        reachable: false,
        successCount: 0,
        totalCount: 2,
      }),
      failoverCooldownMs: 0,
      failoverFailureThreshold: 2,
      allDrainingRetryMs: 60_000,
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        queueMicrotask(() => {
          if (wsMode === "us-succeeds") {
            opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
          } else {
            opts.connecting("unreachable");
            opts.attemptFailed?.({ consecutiveFailures: 2, reason: "unreachable" });
          }
        });
        return {
          close: () => {},
          drainForCutover: () => {},
          activeBridgeCount: () => 0,
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      // 1) Both /healthz probes time out -> must still attempt real WS, preferring ws.chost.dev as primary.
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(primaryAttempts().length, 1);
      assert.equal(primaryAttempts()[0]?.relayUrl, "https://ws.chost.dev");
      assert.equal(relay.state.status, "connected");

      // 2) Truly offline (probes time out AND real WS fails on both nodes): primary tries us-1, fails over
      //    to hk-1 once, then backs off cleanly without hot-looping.
      relay.setEnabled(false);
      attempts.length = 0;
      wsMode = "all-fail";
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(
        primaryAttempts().map((a) => a.relayUrl),
        ["https://ws.chost.dev", "https://hk-1.n.chost.dev"],
      );
      assert.deepEqual(relay.state, {
        status: "connecting",
        protocol: "v2",
        reason: "unreachable",
      });

      // 3) Explicitly healthy:false catalog never picks a primary, keeps ws.chost.dev as
      //    auxiliary compatibility anchor unless legacyConnect: false is declared.
      relay.setEnabled(false);
      attempts.length = 0;
      wsMode = "us-succeeds";
      catalog = [
        { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: false },
        { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
      ];
      await relay.refreshV2Nodes(true);
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(primaryAttempts().length, 0);
      assert.deepEqual(
        relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl),
        ["https://ws.chost.dev"],
      );
      assert.equal(relay.state.status, "connected");

      // Declaring legacyConnect: false on ws.chost.dev disables even the compatibility anchor.
      relay.setEnabled(false);
      attempts.length = 0;
      catalog = [
        { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: false },
        {
          id: "us-1",
          url: "https://ws.chost.dev",
          tier: "official",
          healthy: false,
          legacyConnect: false,
        },
      ];
      await relay.refreshV2Nodes(true);
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts.length, 0);
      assert.deepEqual(relay.state, {
        status: "connecting",
        protocol: "v2",
        reason: "unreachable",
      });
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("probeV2Nodes() immediately recovers a stuck waiting session without disturbing an active connection", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];
    let probeMode: "quota-draining" | "hk-fast" | "us-fast" = "quota-draining";
    const attempts: ConnectRelayV2Options[] = [];
    const primaryAttempts = (): ConnectRelayV2Options[] =>
      attempts.filter((a) => a.standbyPoolSize !== 0);
    let primaryClosedCount = 0;

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => {
        if (probeMode === "quota-draining") {
          return {
            reachable: true,
            rttMs: 30,
            accepting: false,
            reason: "quota_draining",
            activeConns: 5,
            capacity: 1000,
            successCount: 2,
            totalCount: 2,
          };
        }
        const hkFast = probeMode === "hk-fast";
        return {
          reachable: true,
          rttMs: url.includes("hk-1") ? (hkFast ? 35 : 220) : hkFast ? 220 : 35,
          accepting: true,
          activeConns: 5,
          capacity: 1000,
          successCount: 2,
          totalCount: 2,
        };
      },
      allDrainingRetryMs: 60_000,
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
        return {
          close: () => {
            if (opts.standbyPoolSize !== 0) primaryClosedCount += 1;
          },
          drainForCutover: () => {},
          activeBridgeCount: () => 0,
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      // Stuck waiting on 60s retry timer because all nodes were quota-draining.
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts.length, 0);
      assert.deepEqual(relay.state, {
        status: "connecting",
        protocol: "v2",
        reason: "quota-draining",
      });

      // Manual Re-test finds healthy hk-1 -> immediately cancels retry timer and connects!
      probeMode = "hk-fast";
      const nodes = await relay.probeV2Nodes();
      assert.equal(nodes.length, 2);
      assert.equal(primaryAttempts().length, 1);
      assert.equal(primaryAttempts()[0]?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(relay.state.status, "connected");

      // Another manual Re-test when us-1 is now faster MUST NOT disturb the active hk-1 connection!
      probeMode = "us-fast";
      await relay.probeV2Nodes();
      assert.equal(primaryAttempts().length, 1);
      assert.equal(primaryClosedCount, 0);
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://hk-1.n.chost.dev");
      }
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("propagates winning transport, runs idle background re-optimization with 2-win hysteresis & cooldown, and never marks connected active node unavailable", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const catalog: RelayV2DirectoryNode[] = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        label: "Hong Kong",
        tier: "official",
        healthy: true,
      },
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        label: "US West",
        tier: "official",
        healthy: true,
      },
    ];

    type Scenario =
      | "initial-hk-proxy"
      | "us-direct-dramatic"
      | "hk-direct-dramatic-cooldown"
      | "hk-probe-transient-timeout";
    let scenario: Scenario = "initial-hk-proxy";
    let activeTunnels = true;
    let idleWinHkProbes = 0;
    let resolveSecondIdleProbeStarted!: () => void;
    const secondIdleProbeStarted = new Promise<void>((r) => {
      resolveSecondIdleProbeStarted = r;
    });
    let releaseSecondIdleProbe!: () => void;
    const secondIdleProbeGate = new Promise<void>((r) => {
      releaseSecondIdleProbe = r;
    });
    const attempts: ConnectRelayV2Options[] = [];
    const primaryAttempts = (): ConnectRelayV2Options[] =>
      attempts.filter((a) => a.standbyPoolSize !== 0);
    const events: string[] = [];

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      optimizeIntervalMs: 35,
      optimizeCooldownMs: 300,
      probeNode: async (url) => {
        const isHk = url.includes("hk-1");
        if (!activeTunnels && scenario === "us-direct-dramatic" && isHk) {
          idleWinHkProbes += 1;
          if (idleWinHkProbes === 2) {
            resolveSecondIdleProbeStarted();
            await secondIdleProbeGate;
          }
        }
        if (scenario === "initial-hk-proxy") {
          return isHk
            ? {
                reachable: true,
                rttMs: 600,
                accepting: true,
                transport: "proxy",
                transportScores: { direct: 1200, proxy: 600 },
                successCount: 2,
                totalCount: 2,
              }
            : {
                reachable: true,
                rttMs: 900,
                accepting: true,
                transport: "proxy",
                transportScores: { direct: 1200, proxy: 900 },
                successCount: 2,
                totalCount: 2,
              };
        }
        if (scenario === "us-direct-dramatic") {
          return isHk
            ? {
                reachable: true,
                rttMs: 600,
                accepting: true,
                transport: "proxy",
                transportScores: { direct: 1200, proxy: 600 },
                successCount: 2,
                totalCount: 2,
              }
            : {
                reachable: true,
                rttMs: 120,
                accepting: true,
                transport: "direct",
                transportScores: { direct: 120, proxy: 900 },
                successCount: 2,
                totalCount: 2,
              };
        }
        if (scenario === "hk-direct-dramatic-cooldown") {
          return isHk
            ? {
                reachable: true,
                rttMs: 20,
                accepting: true,
                transport: "direct",
                transportScores: { direct: 20, proxy: 600 },
                successCount: 2,
                totalCount: 2,
              }
            : {
                reachable: true,
                rttMs: 500,
                accepting: true,
                transport: "direct",
                transportScores: { direct: 500, proxy: 900 },
                successCount: 2,
                totalCount: 2,
              };
        }
        // hk-probe-transient-timeout: active us-1 times out on /healthz, hk-1 also times out.
        return {
          reachable: false,
          successCount: 0,
          totalCount: 2,
        };
      },
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        const role = opts.standbyPoolSize === 0 ? "aux" : "primary";
        const tag = `${role}:${opts.relayUrl.includes("hk-1") ? "hk" : "us"}:${opts.transport ?? "default"}`;
        events.push(`dial:${tag}`);
        queueMicrotask(() => {
          events.push(`registered:${tag}`);
          opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            events.push(`close:${tag}`);
          },
          drainForCutover: () => {
            events.push(`drain:${tag}`);
          },
          activeBridgeCount: () => (activeTunnels ? 1 : 0),
          hasActiveTunnels: () => activeTunnels,
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      // 1) Initial connect picks hk-1 with winning transport "proxy".
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(primaryAttempts().length, 1);
      assert.equal(primaryAttempts()[0]?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(primaryAttempts()[0]?.transport, "proxy");
      assert.equal(relay.state.status, "connected");

      // 2) us-1 direct becomes dramatically faster (120ms vs 600ms), but active tunnels > 0 -> MUST NOT switch!
      scenario = "us-direct-dramatic";
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(
        primaryAttempts().length,
        1,
        "must skip re-optimization while active tunnels exist",
      );

      // 3) Become idle: wait until round 2 starts (proving round 1 fully completed) while
      //    pausing round 2 in probeNode, so the hysteresis assertion has zero wall-clock race.
      activeTunnels = false;
      await waitWithTimeout(secondIdleProbeStarted, 2_000, "second idle optimize probe");
      assert.equal(
        primaryAttempts().length,
        1,
        "must not switch after only 1 winning check (hysteresis)",
      );

      releaseSecondIdleProbe();
      const cutoverDeadline = Date.now() + 400;
      while (primaryAttempts().length < 2 && Date.now() < cutoverDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(
        primaryAttempts().length,
        2,
        "expected graceful cutover after 2 consecutive wins",
      );
      assert.equal(primaryAttempts()[1]?.relayUrl, "https://ws.chost.dev");
      assert.equal(primaryAttempts()[1]?.transport, "direct");
      assert.ok(
        events.indexOf("registered:primary:us:direct") >= 0 &&
          events.indexOf("drain:primary:hk:proxy") > events.indexOf("registered:primary:us:direct"),
        `expected graceful cutover ordering, got ${events.join(", ")}`,
      );

      // 4) Cooldown prevents immediate flip-flop even when hk-1 becomes 20ms vs 500ms.
      scenario = "hk-direct-dramatic-cooldown";
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(primaryAttempts().length, 2, "must respect optimizeCooldownMs after cutover");

      // 5) Connected active node (us-1) must NEVER show status="unavailable" when transient /healthz fails,
      //    while non-active unreachable node (hk-1) still shows status="unavailable".
      scenario = "hk-probe-transient-timeout";
      const probedUiNodes = await relay.probeV2Nodes();
      const activeUiNode = probedUiNodes.find((n) => n.id === "us-1");
      const inactiveUiNode = probedUiNodes.find((n) => n.id === "hk-1");
      assert.equal(activeUiNode?.status, "healthy");
      assert.equal(activeUiNode?.rttMs, undefined);
      assert.equal(inactiveUiNode?.status, "unavailable");

      const accessActiveNode = relay.access.v2Nodes?.find((n) => n.id === "us-1");
      const accessInactiveNode = relay.access.v2Nodes?.find((n) => n.id === "hk-1");
      assert.equal(accessActiveNode?.status, "healthy");
      assert.equal(accessInactiveNode?.status, "unavailable");

      // Direct unit check on toWebRelayV2Nodes helper as well.
      const mapped = toWebRelayV2Nodes(
        catalog,
        new Map([
          [
            "https://ws.chost.dev",
            { reachable: false, successCount: 0, totalCount: 2, score: Number.POSITIVE_INFINITY },
          ],
          [
            "https://hk-1.n.chost.dev",
            { reachable: false, successCount: 0, totalCount: 2, score: Number.POSITIVE_INFINITY },
          ],
        ]),
        { connectedRelayUrl: "https://ws.chost.dev" },
      );
      assert.equal(mapped.find((n) => n.id === "us-1")?.status, "healthy");
      assert.equal(mapped.find((n) => n.id === "hk-1")?.status, "unavailable");
    } finally {
      releaseSecondIdleProbe();
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("discards a staged candidate safely when active slot changed or connection became stopped", async () => {
    // Subcase A: old slot receives stopped("replaced") while candidate is staging -> must NOT resurrect stopped.
    {
      const { data, cleanup } = makeTempDataDir();
      const server = createServer();
      const trust = new RequestTrust(undefined);
      const catalog: RelayV2DirectoryNode[] = [
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          label: "Hong Kong",
          tier: "official",
          healthy: true,
        },
        {
          id: "us-1",
          url: "https://ws.chost.dev",
          label: "US West",
          tier: "official",
          healthy: true,
        },
      ];
      const attempts: ConnectRelayV2Options[] = [];
      const primaryAttempts = (): Array<{ opts: ConnectRelayV2Options; idx: number }> =>
        attempts
          .map((opts, idx) => ({ opts, idx }))
          .filter((entry) => entry.opts.standbyPoolSize !== 0);
      const closed: boolean[] = [];
      let resolveCandidateDialed!: () => void;
      const candidateDialed = new Promise<void>((r) => {
        resolveCandidateDialed = r;
      });

      const relay = new RemoteRelay(data, true, server, trust, undefined, {
        fetchNodes: async () => ({ ok: true, nodes: catalog }),
        optimizeIntervalMs: 0,
        probeNode: async (url) => ({
          reachable: true,
          rttMs: url.includes("hk-1") ? 50 : 120,
          accepting: true,
          successCount: 2,
          totalCount: 2,
        }),
        connectV2: (opts): RelayV2ClientHandle => {
          const idx = attempts.length;
          attempts.push(opts);
          closed.push(false);
          if (opts.standbyPoolSize === 0) {
            queueMicrotask(() =>
              opts.registered({
                hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
                heartbeatIntervalMs: 25_000,
              }),
            );
          } else if (primaryAttempts().length === 1) {
            queueMicrotask(() =>
              opts.registered({
                hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
                heartbeatIntervalMs: 25_000,
              }),
            );
          } else {
            resolveCandidateDialed();
          }
          return {
            close: () => {
              closed[idx] = true;
            },
            drainForCutover: () => {},
            activeBridgeCount: () => 0,
            hasActiveTunnels: () => false,
            revokeInvalidSessions: () => {},
          };
        },
      });

      try {
        relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        const initDeadline = Date.now() + 500;
        while (relay.state.status !== "connected" && Date.now() < initDeadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(primaryAttempts().length, 1);
        assert.equal(relay.state.status, "connected");

        // Trigger graceful cutover staging of us-1 while hk-1 remains active.
        primaryAttempts()[0]!.opts.quotaWarning?.({ retryAfterMs: 60_000 });
        await waitWithTimeout(candidateDialed, 2_000, "graceful cutover candidate dial");
        assert.equal(primaryAttempts().length, 2);

        // Active slot receives 4409 replaced before staged candidate finishes registering.
        primaryAttempts()[0]!.opts.stopped("replaced");
        assert.deepEqual(relay.state, {
          status: "stopped",
          protocol: "v2",
          reason: "replaced",
        });

        // Late registration from staged candidate must close it and keep status "stopped".
        const stagedEntry = primaryAttempts()[1]!;
        stagedEntry.opts.registered({
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          heartbeatIntervalMs: 25_000,
        });
        assert.equal(
          closed[stagedEntry.idx],
          true,
          "staged candidate must be closed when connection is stopped",
        );
        assert.deepEqual(relay.state, {
          status: "stopped",
          protocol: "v2",
          reason: "replaced",
        });
      } finally {
        relay.close();
        server.close();
        cleanup();
      }
    }

    // Subcase B: concurrent failover replaces oldSlot while optimize candidate is staging -> must NOT overwrite failover slot.
    {
      const { data, cleanup } = makeTempDataDir();
      const server = createServer();
      const trust = new RequestTrust(undefined);
      const catalog: RelayV2DirectoryNode[] = [
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          label: "Hong Kong",
          tier: "official",
          healthy: true,
        },
        {
          id: "us-1",
          url: "https://ws.chost.dev",
          label: "US West",
          tier: "official",
          healthy: true,
        },
        {
          id: "sg-1",
          url: "https://sg-1.n.chost.dev",
          label: "Singapore",
          tier: "official",
          healthy: true,
        },
      ];
      let usFast = false;
      let failoverActive = false;
      const attempts: ConnectRelayV2Options[] = [];
      const primaryAttempts = (): Array<{ opts: ConnectRelayV2Options; idx: number }> =>
        attempts
          .map((opts, idx) => ({ opts, idx }))
          .filter((entry) => entry.opts.standbyPoolSize !== 0);
      const closed: boolean[] = [];
      let resolveStagedDialed!: () => void;
      const stagedDialed = new Promise<void>((r) => {
        resolveStagedDialed = r;
      });
      let resolveFailoverConnected!: () => void;
      const failoverConnected = new Promise<void>((r) => {
        resolveFailoverConnected = r;
      });

      const relay = new RemoteRelay(data, true, server, trust, undefined, {
        fetchNodes: async () => ({ ok: true, nodes: catalog }),
        optimizeIntervalMs: 15,
        optimizeCooldownMs: 0,
        failoverCooldownMs: 0,
        failoverFailureThreshold: 1,
        probeNode: async (url) => {
          if (failoverActive) {
            return {
              reachable: true,
              rttMs: url.includes("sg-1") ? 30 : 400,
              accepting: true,
              successCount: 2,
              totalCount: 2,
            };
          }
          if (!usFast) {
            return {
              reachable: true,
              rttMs: url.includes("hk-1") ? 300 : 900,
              accepting: true,
              successCount: 2,
              totalCount: 2,
            };
          }
          return {
            reachable: true,
            rttMs: url.includes("ws.chost.dev") ? 40 : url.includes("hk-1") ? 400 : 900,
            accepting: true,
            successCount: 2,
            totalCount: 2,
          };
        },
        connectV2: (opts): RelayV2ClientHandle => {
          const idx = attempts.length;
          attempts.push(opts);
          closed.push(false);
          if (opts.standbyPoolSize === 0) {
            queueMicrotask(() =>
              opts.registered({
                hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
                heartbeatIntervalMs: 25_000,
              }),
            );
          } else {
            const pIdx = primaryAttempts().length - 1;
            if (pIdx === 0) {
              queueMicrotask(() =>
                opts.registered({
                  hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
                  heartbeatIntervalMs: 25_000,
                }),
              );
            } else if (pIdx === 1) {
              // Staged optimize candidate for us-1: hold registered until failover finishes.
              resolveStagedDialed();
            } else {
              // Concurrent failover connection to sg-1: register immediately.
              queueMicrotask(() => {
                opts.registered({
                  hostId: "cccccccccccccccccccccccccc",
                  heartbeatIntervalMs: 25_000,
                });
                resolveFailoverConnected();
              });
            }
          }
          return {
            close: () => {
              closed[idx] = true;
            },
            drainForCutover: () => {},
            activeBridgeCount: () => 0,
            hasActiveTunnels: () => false,
            revokeInvalidSessions: () => {},
          };
        },
      });

      try {
        relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        const initDeadline = Date.now() + 500;
        while (relay.state.status !== "connected" && Date.now() < initDeadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(primaryAttempts().length, 1);
        assert.equal(primaryAttempts()[0]?.opts.relayUrl, "https://hk-1.n.chost.dev");

        // Make us-1 dramatically faster so idle optimize stages us-1 (primary attempt #1).
        usFast = true;
        await waitWithTimeout(stagedDialed, 2_000, "staged optimize candidate dial");
        assert.equal(primaryAttempts()[1]?.opts.relayUrl, "https://ws.chost.dev");

        // Concurrent failover switches active slot from hk-1 to sg-1 (primary attempt #2).
        failoverActive = true;
        primaryAttempts()[0]!.opts.attemptFailed?.({ consecutiveFailures: 1, reason: "draining" });
        await waitWithTimeout(failoverConnected, 2_000, "concurrent failover connection");
        assert.equal(primaryAttempts()[2]?.opts.relayUrl, "https://sg-1.n.chost.dev");
        assert.equal(relay.state.status, "connected");
        if (relay.state.status === "connected") {
          assert.equal(relay.state.relayUrl, "https://sg-1.n.chost.dev");
        }

        // Late registration from staged optimize candidate must be closed without clobbering sg-1.
        const stagedEntry = primaryAttempts()[1]!;
        const failoverEntry = primaryAttempts()[2]!;
        stagedEntry.opts.registered({
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          heartbeatIntervalMs: 25_000,
        });
        assert.equal(closed[stagedEntry.idx], true, "stale staged candidate must be closed");
        assert.equal(closed[failoverEntry.idx], false, "active failover slot must remain open");
        assert.equal(relay.state.status, "connected");
        if (relay.state.status === "connected") {
          assert.equal(relay.state.relayUrl, "https://sg-1.n.chost.dev");
          assert.equal(relay.state.hostId, "cccccccccccccccccccccccccc");
        }
      } finally {
        relay.close();
        server.close();
        cleanup();
      }
    }
  });
});

describe("PeerRelayV2Tunnel & PeerHostManager P1 fixes", () => {
  it("fails over on 4429 monthly_quota_draining and HTTP 503, but NEVER on 4403 disabled or 4429 daily_quota_exceeded", async () => {
    const hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    let primaryMode: "monthly_quota_draining" | "daily_quota_exceeded" | "disabled" | "http_503" =
      "monthly_quota_draining";
    const primaryHttp = createServer();
    const primaryWss = new WebSocketServer({ noServer: true });
    primaryHttp.on("upgrade", (req, socket, head) => {
      if (primaryMode === "http_503") {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 22\r\n\r\nmonthly_quota_draining",
        );
        socket.destroy();
        return;
      }
      primaryWss.handleUpgrade(req, socket, head, (ws) => {
        if (primaryMode === "monthly_quota_draining") ws.close(4429, "monthly_quota_draining");
        else if (primaryMode === "daily_quota_exceeded") ws.close(4429, "daily_quota_exceeded");
        else ws.close(4403, "disabled");
      });
    });

    const siblingWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    siblingWss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const hs = completeServerHandshake({
          clientHelloFrame: buf,
          hostId,
          pskCandidates: [token],
          appVersion: "0.49.0",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
      });
    });

    await Promise.all([
      new Promise<void>((r) => primaryHttp.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => siblingWss.once("listening", () => r())),
    ]);
    const primaryUrl = `http://127.0.0.1:${(primaryHttp.address() as { port: number }).port}`;
    const siblingUrl = `http://127.0.0.1:${(siblingWss.address() as { port: number }).port}`;

    try {
      // 1) 4429 monthly_quota_draining -> fails over to sibling.
      primaryMode = "monthly_quota_draining";
      const t1 = new PeerRelayV2Tunnel({
        relayUrl: primaryUrl,
        hostId,
        token,
        allowLoopback: true,
        handshakeTimeoutMs: 3_000,
        resolveFallbackRelayUrls: async () => [siblingUrl],
      });
      try {
        await t1.ensureConnected();
        assert.equal(t1.currentRelayUrl, siblingUrl);
      } finally {
        t1.close();
      }

      // 2) Pre-upgrade HTTP 503 -> fails over to sibling.
      primaryMode = "http_503";
      const t2 = new PeerRelayV2Tunnel({
        relayUrl: primaryUrl,
        hostId,
        token,
        allowLoopback: true,
        handshakeTimeoutMs: 3_000,
        resolveFallbackRelayUrls: async () => [siblingUrl],
      });
      try {
        await t2.ensureConnected();
        assert.equal(t2.currentRelayUrl, siblingUrl);
      } finally {
        t2.close();
      }

      // 3) 4429 daily_quota_exceeded -> MUST NOT failover.
      primaryMode = "daily_quota_exceeded";
      let fallbackCalled = 0;
      const t3 = new PeerRelayV2Tunnel({
        relayUrl: primaryUrl,
        hostId,
        token,
        allowLoopback: true,
        handshakeTimeoutMs: 3_000,
        resolveFallbackRelayUrls: async () => {
          fallbackCalled += 1;
          return [siblingUrl];
        },
      });
      try {
        await assert.rejects(() => t3.ensureConnected());
        assert.equal(fallbackCalled, 0);
      } finally {
        t3.close();
      }

      // 4) 4403 disabled -> MUST NOT failover.
      primaryMode = "disabled";
      const t4 = new PeerRelayV2Tunnel({
        relayUrl: primaryUrl,
        hostId,
        token,
        allowLoopback: true,
        handshakeTimeoutMs: 3_000,
        resolveFallbackRelayUrls: async () => {
          fallbackCalled += 1;
          return [siblingUrl];
        },
      });
      try {
        await assert.rejects(() => t4.ensureConnected());
        assert.equal(fallbackCalled, 0);
      } finally {
        t4.close();
      }
    } finally {
      await Promise.all([
        new Promise<void>((r) => primaryWss.close(() => r())),
        new Promise<void>((r) => primaryHttp.close(() => r())),
        new Promise<void>((r) => siblingWss.close(() => r())),
      ]);
    }
  });

  it("updates in-memory Peer record on failover so rename never reverts to old relay URL, and blocks directory queries for unpinned self-hosted peers", async () => {
    const { data, cleanup } = makeTempDataDir();
    const store = new PeerHostStore(data);
    const events = new EventHub();
    const rpc = new RpcRegistry();
    const hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    let dirFetches = 0;

    // 1) Self-hosted unpinned peer closes 4404 -> must NEVER query official directory.
    const selfHostedWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    selfHostedWss.on("connection", (ws) => ws.close(4404, "offline"));
    await new Promise<void>((r) => selfHostedWss.once("listening", () => r()));
    const selfHostedUrl = `http://127.0.0.1:${(selfHostedWss.address() as { port: number }).port}`;

    // 2) Official peer starts on relay A (mocked via loopback), later fails over to relay B,
    //    then gets renamed via remote-peers/update -> must NOT revert back to relay A!
    const peerLocalHttp = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/api/peer/v1/manifest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            version: "1",
            epoch: "e1",
            nodeId: "11111111-1111-4111-8111-111111111111",
            platform: process.platform,
            hostname: "Remote-Mac",
            homeDir: "/tmp",
            projects: [],
            capabilities: { relayV2: 1 },
          }),
        );
        return;
      }
      if (path === "/api/ch/v1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => peerLocalHttp.listen(0, "127.0.0.1", () => r()));
    const peerLocalPort = (peerLocalHttp.address() as { port: number }).port;

    const { attachRelayV2Bridge } = await import("../src/remote-relay-v2/bridge.ts");
    let relayAMode: "online" | "offline" = "online";
    const relayAConns = new Set<import("ws").WebSocket>();
    const relayAWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    relayAWss.on("connection", (ws) => {
      if (relayAMode === "offline") {
        ws.close(4404, "offline");
        return;
      }
      relayAConns.add(ws);
      ws.on("close", () => relayAConns.delete(ws));
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (buf, isBinary) => {
        if (!isBinary) return;
        const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
        const hs = completeServerHandshake({
          clientHelloFrame: raw,
          hostId,
          pskCandidates: [token],
          appVersion: "0.49.0",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
        attachRelayV2Bridge({
          ws,
          cipher: hs.cipher,
          localPort: () => peerLocalPort,
          authToken: token,
          tunnelSessionId: hs.tunnelSessionId,
          resumeKey: hs.resumeKey,
        });
      });
    });

    const relayBWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    relayBWss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (buf, isBinary) => {
        if (!isBinary) return;
        const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
        const hs = completeServerHandshake({
          clientHelloFrame: raw,
          hostId,
          pskCandidates: [token],
          appVersion: "0.49.0",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
        attachRelayV2Bridge({
          ws,
          cipher: hs.cipher,
          localPort: () => peerLocalPort,
          authToken: token,
          tunnelSessionId: hs.tunnelSessionId,
          resumeKey: hs.resumeKey,
        });
      });
    });

    await Promise.all([
      new Promise<void>((r) => relayAWss.once("listening", () => r())),
      new Promise<void>((r) => relayBWss.once("listening", () => r())),
    ]);
    const relayAUrl = `http://127.0.0.1:${(relayAWss.address() as { port: number }).port}`;
    const relayBUrl = `http://127.0.0.1:${(relayBWss.address() as { port: number }).port}`;

    const manager = new PeerHostManager(store, async () => [], events, {
      allowLoopback: true,
      fetchRelayV2Nodes: async () => {
        dirFetches += 1;
        return {
          ok: true,
          nodes: [
            { id: "node-a", url: relayAUrl, tier: "official", healthy: true },
            { id: "node-b", url: relayBUrl, tier: "official", healthy: true },
          ],
        };
      },
    });
    manager.register(rpc);

    try {
      const localAuth = { credential: LOCAL_CREDENTIAL, local: true };
      // Unpinned self-hosted peer must NOT query official directory.
      const selfAdd = await rpc.dispatch(
        "codexhost/remote-peers/add",
        {
          args: {
            connectionUrl: `${selfHostedUrl}/#v=2&relay=${encodeURIComponent(selfHostedUrl)}&host=${hostId}&key=${token}`,
            name: "Self Hosted",
          },
        },
        localAuth,
      );
      assert.equal(selfAdd.ok, false);
      assert.equal(dirFetches, 0, "unpinned self-hosted peer must never query official directory");

      // Official peer (paired via official web entry https://app.chost.dev) starts on A.
      const added = await rpc.dispatch(
        "codexhost/remote-peers/add",
        {
          args: {
            connectionUrl: `https://app.chost.dev/#v=2&relay=${encodeURIComponent(relayAUrl)}&host=${hostId}&key=${token}`,
            name: "Work Mac",
          },
        },
        localAuth,
      );
      assert.equal(added.ok, true, JSON.stringify(added));
      const peerId = (added.value as { peer: { peerId: string } }).peer.peerId;
      assert.equal(store.load()[0]?.relayV2?.relayUrl, relayAUrl);

      // Relay A goes offline (4404) -> tunnel fails over to Relay B and persists Relay B.
      relayAMode = "offline";
      for (const ws of [...relayAConns]) ws.close(4404, "offline");
      const deadline = Date.now() + 5_000;
      while (store.load()[0]?.relayV2?.relayUrl !== relayBUrl && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(store.load()[0]?.relayV2?.relayUrl, relayBUrl);

      // Rename the peer -> MUST preserve Relay B (never revert to Relay A!).
      const renamed = await rpc.dispatch(
        "codexhost/remote-peers/update",
        {
          args: { peerId, name: "Work Mac Renamed" },
        },
        localAuth,
      );
      assert.equal(renamed.ok, true, JSON.stringify(renamed));
      const savedAfterRename = store.load().find((r) => r.peerId === peerId);
      assert.equal(savedAfterRename?.name, "Work Mac Renamed");
      assert.equal(savedAfterRename?.relayV2?.relayUrl, relayBUrl);
      assert.ok(savedAfterRename?.origin.includes(new URL(relayBUrl).host));
    } finally {
      manager.close();
      peerLocalHttp.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => selfHostedWss.close(() => r())),
        new Promise<void>((r) => relayAWss.close(() => r())),
        new Promise<void>((r) => relayBWss.close(() => r())),
        new Promise<void>((r) => peerLocalHttp.close(() => r())),
      ]);
      cleanup();
    }
  });

  it("preserves resumable E2EE session when a transient primary failure probes an offline sibling", async () => {
    const hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    let primaryAttempt = 0;
    let savedResumeKey: Buffer | undefined;
    let savedSessionId: string | undefined;
    let sawResumeHello = false;
    let firstPrimaryWs: import("ws").WebSocket | undefined;

    const primaryWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    primaryWss.on("connection", (ws) => {
      primaryAttempt += 1;
      if (primaryAttempt === 2) {
        ws.close(1011, "transient");
        return;
      }
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (primaryAttempt === 1) {
          firstPrimaryWs = ws;
          const hs = completeServerHandshake({
            clientHelloFrame: buf,
            hostId,
            pskCandidates: [token],
            appVersion: "0.48.1",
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
            resumeKey: savedResumeKey!,
            tunnelSessionId: savedSessionId!,
            clientLastRecvSeq: parsed.lastRecvSeq,
            hostLastRecvSeq: 0n,
            clientNonce: parsed.clientNonce,
          }),
          { binary: true },
        );
      });
    });

    let siblingProbed = 0;
    const siblingWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    siblingWss.on("connection", (ws) => {
      siblingProbed += 1;
      ws.close(4404, "host_offline");
    });

    await Promise.all([
      new Promise<void>((r) => primaryWss.once("listening", () => r())),
      new Promise<void>((r) => siblingWss.once("listening", () => r())),
    ]);
    const primaryUrl = `http://127.0.0.1:${(primaryWss.address() as { port: number }).port}`;
    const siblingUrl = `http://127.0.0.1:${(siblingWss.address() as { port: number }).port}`;

    const tunnel = new PeerRelayV2Tunnel({
      relayUrl: primaryUrl,
      hostId,
      token,
      allowLoopback: true,
      handshakeTimeoutMs: 3_000,
      resumeGraceMs: 10_000,
      keepaliveIntervalMs: 0,
      resolveFallbackRelayUrls: async (failed) => (failed === primaryUrl ? [siblingUrl] : []),
    });

    try {
      await tunnel.ensureConnected();
      assert.equal(tunnel.connected, true);

      firstPrimaryWs?.terminate();
      const deadline = Date.now() + 5_000;
      while ((!sawResumeHello || !tunnel.connected) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(siblingProbed >= 1, "expected sibling relay to be probed during transient failure");
      assert.equal(sawResumeHello, true, "expected resumable session to survive sibling 4404");
      assert.equal(tunnel.connected, true);
      assert.equal(tunnel.currentRelayUrl, primaryUrl);
    } finally {
      tunnel.close();
      await Promise.all([
        new Promise<void>((r) => primaryWss.close(() => r())),
        new Promise<void>((r) => siblingWss.close(() => r())),
      ]);
    }
  });

  it("normalizes official Relay v2 peers by (hostId, trustDomain: 'official') across node drift while isolating self-hosted peers", async () => {
    const { data, cleanup } = makeTempDataDir();
    const store = new PeerHostStore(data);
    const events = new EventHub();
    const rpc = new RpcRegistry();
    const hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const selfPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";

    const peerLocalHttp = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/api/peer/v1/manifest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            version: "1",
            epoch: "e1",
            platform: process.platform,
            hostname: "Official-Peer",
            homeDir: "/tmp",
            projects: [],
            capabilities: { relayV2: 1 },
          }),
        );
        return;
      }
      if (path === "/api/ch/v1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => peerLocalHttp.listen(0, "127.0.0.1", () => r()));
    const peerLocalPort = (peerLocalHttp.address() as { port: number }).port;

    const { attachRelayV2Bridge } = await import("../src/remote-relay-v2/bridge.ts");
    const makeRelayServer = () => {
      const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      wss.on("connection", (ws) => {
        ws.send(JSON.stringify({ type: "paired" }));
        ws.once("message", (buf, isBinary) => {
          if (!isBinary) return;
          const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer);
          const hs = completeServerHandshake({
            clientHelloFrame: raw,
            hostId,
            pskCandidates: [token],
            appVersion: "0.59.0",
          });
          ws.send(hs.serverHelloFrame, { binary: true });
          attachRelayV2Bridge({
            ws,
            cipher: hs.cipher,
            localPort: () => peerLocalPort,
            authToken: token,
            tunnelSessionId: hs.tunnelSessionId,
            resumeKey: hs.resumeKey,
          });
        });
      });
      return wss;
    };

    const relayAWss = makeRelayServer();
    const relayBWss = makeRelayServer();
    const selfWss = makeRelayServer();
    await Promise.all([
      new Promise<void>((r) => relayAWss.once("listening", () => r())),
      new Promise<void>((r) => relayBWss.once("listening", () => r())),
      new Promise<void>((r) => selfWss.once("listening", () => r())),
    ]);
    const relayAUrl = `http://127.0.0.1:${(relayAWss.address() as { port: number }).port}`;
    const relayBUrl = `http://127.0.0.1:${(relayBWss.address() as { port: number }).port}`;
    const selfUrl = `http://127.0.0.1:${(selfWss.address() as { port: number }).port}`;

    const manager = new PeerHostManager(store, async () => [], events, { allowLoopback: true });
    manager.register(rpc);

    try {
      const localAuth = { credential: LOCAL_CREDENTIAL, local: true };

      // 1) Add official peer via relayA (app.chost.dev entry -> trustDomain: "official"), with custom name & color.
      const added = await rpc.dispatch(
        "codexhost/remote-peers/add",
        {
          args: {
            connectionUrl: `https://app.chost.dev/#v=2&relay=${encodeURIComponent(relayAUrl)}&host=${hostId}&key=${token}`,
            name: "Studio Official",
            color: "cyan",
          },
        },
        localAuth,
      );
      assert.equal(added.ok, true, JSON.stringify(added));
      const officialPeerId = (added.value as { peer: { peerId: string } }).peer.peerId;

      // 2) Re-adding same official hostId via drifted relayB must be rejected as duplicate (not split into 2 cards).
      const dupAdd = await rpc.dispatch(
        "codexhost/remote-peers/add",
        {
          args: {
            connectionUrl: `https://app.chost.dev/#v=2&relay=${encodeURIComponent(relayBUrl)}&host=${hostId}&key=${token}`,
          },
        },
        localAuth,
      );
      assert.equal(dupAdd.ok, false);
      assert.equal(dupAdd.error?.code, "remote/duplicate-peer");
      assert.equal(store.load().length, 1);

      // 3) Introducing the same official hostId via drifted relayB updates in place, preserving peerId, custom name, and color.
      const introDrifted = await manager.introducePeer({
        origin: `https://app.chost.dev/#v=2&relay=${encodeURIComponent(relayBUrl)}&host=${hostId}`,
        token,
        relayV2: { relayUrl: relayBUrl, hostId, trustDomain: "official" },
        name: "Other Name",
        color: "blue",
      });
      assert.equal(introDrifted.status, "updated");
      assert.equal(introDrifted.peerId, officialPeerId);
      const savedAfterDrift = store.load();
      assert.equal(savedAfterDrift.length, 1);
      assert.equal(savedAfterDrift[0]?.peerId, officialPeerId);
      assert.equal(savedAfterDrift[0]?.name, "Studio Official");
      assert.equal(savedAfterDrift[0]?.color, "cyan");
      assert.equal(savedAfterDrift[0]?.relayV2?.relayUrl, relayBUrl);

      // 4) Self-hosted Relay v2 (or pinned) with the same hostId stays strictly isolated and never collides.
      const addedSelf = await rpc.dispatch(
        "codexhost/remote-peers/add",
        {
          args: {
            connectionUrl: `${selfUrl}/#v=2&relay=${encodeURIComponent(selfUrl)}&host=${hostId}&key=${token}&pin=${selfPin}`,
            name: "Self Hosted Same HostId",
            color: "blue",
          },
        },
        localAuth,
      );
      assert.equal(addedSelf.ok, true, JSON.stringify(addedSelf));
      const allSaved = store.load();
      assert.equal(allSaved.length, 2);
      assert.equal(allSaved[0]?.peerId, officialPeerId);
      assert.equal(allSaved[1]?.relayV2?.trustDomain, "self-hosted");

      // 5) Legacy Relay v2 configs without trustDomain stay unresolved (not stamped "self-hosted")
      //    so catalog-only official nodes retain failover recognition, while explicit self-hosted and pinned stay isolated.
      const catalogOnlyUrl = "https://relay-catalog-only.example.net";
      const catalog: RelayV2DirectoryNode[] = [
        { id: "cat-1", url: catalogOnlyUrl, tier: "official", healthy: true },
      ];
      const parsedLegacy = parseConnectionLink({
        origin: `relay-v2://${hostId}@relay-catalog-only.example.net`,
        token,
        relayV2: { relayUrl: catalogOnlyUrl, hostId },
      });
      assert.equal(parsedLegacy.relayV2?.trustDomain, undefined);
      assert.equal(isOfficialRelayV2Config(parsedLegacy.relayV2, catalog), true);

      const validatedFallback = validateRelayV2ShareOrigin({
        origin: `relay-v2://${hostId}@relay-catalog-only.example.net`,
        kind: "relay",
        relayV2: { relayUrl: catalogOnlyUrl, hostId },
      });
      assert.equal(validatedFallback?.relayV2?.trustDomain, undefined);
      assert.equal(isOfficialRelayV2Config(validatedFallback?.relayV2, catalog), true);

      const parsedExplicitSelf = parseConnectionLink({
        origin: `relay-v2://${hostId}@relay-catalog-only.example.net`,
        token,
        relayV2: { relayUrl: catalogOnlyUrl, hostId, trustDomain: "self-hosted" },
      });
      assert.equal(parsedExplicitSelf.relayV2?.trustDomain, "self-hosted");
      assert.equal(isOfficialRelayV2Config(parsedExplicitSelf.relayV2, catalog), false);

      const parsedPinned = parseConnectionLink({
        origin: `relay-v2://${hostId}@relay-catalog-only.example.net`,
        token,
        relayV2: { relayUrl: catalogOnlyUrl, hostId, pin: selfPin, trustDomain: "official" },
      });
      assert.equal(parsedPinned.relayV2?.trustDomain, "self-hosted");
      assert.equal(isOfficialRelayV2Config(parsedPinned.relayV2, catalog), false);
    } finally {
      manager.close();
      peerLocalHttp.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => relayAWss.close(() => r())),
        new Promise<void>((r) => relayBWss.close(() => r())),
        new Promise<void>((r) => selfWss.close(() => r())),
        new Promise<void>((r) => peerLocalHttp.close(() => r())),
      ]);
      cleanup();
    }
  });

  it("caps primary blackhole timeout and prefetches sibling directory so Peer failover succeeds within budget (P1-7)", async () => {
    const hostId = "dddddddddddddddddddddddddd";
    const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    // Primary relay accepts WebSocket but never sends `paired` (simulates network blackhole).
    const blackholeSockets = new Set<import("ws").WebSocket>();
    const blackholeWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    blackholeWss.on("connection", (ws) => {
      blackholeSockets.add(ws);
      ws.on("close", () => blackholeSockets.delete(ws));
    });

    // Healthy sibling completes pairing + E2EE handshake promptly.
    const siblingWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    siblingWss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "paired" }));
      ws.once("message", (data, isBinary) => {
        if (!isBinary) return;
        const raw = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const hs = completeServerHandshake({
          clientHelloFrame: raw,
          hostId,
          pskCandidates: [token],
          appVersion: "0.60.0",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
      });
    });

    await Promise.all([
      new Promise<void>((r) => blackholeWss.once("listening", () => r())),
      new Promise<void>((r) => siblingWss.once("listening", () => r())),
    ]);
    const primaryUrl = `http://127.0.0.1:${(blackholeWss.address() as { port: number }).port}`;
    const siblingUrl = `http://127.0.0.1:${(siblingWss.address() as { port: number }).port}`;

    let resolvedAt = 0;
    let switchedTo = "";
    const startedAt = Date.now();
    // Simulate default 15s handshake vs 18s budget scaled down 15x (1000ms handshake, 1200ms budget):
    // without capping primary to half the budget, primary would burn 1000ms + 250ms catalog fetch > 1200ms.
    const tunnel = new PeerRelayV2Tunnel({
      relayUrl: primaryUrl,
      hostId,
      token,
      allowLoopback: true,
      handshakeTimeoutMs: 1_000,
      failoverBudgetMs: 1_200,
      keepaliveIntervalMs: 0,
      resolveFallbackRelayUrls: async (failed) => {
        assert.equal(failed, primaryUrl);
        await new Promise((r) => setTimeout(r, 250));
        resolvedAt = Date.now();
        return [siblingUrl];
      },
      onRelayUrlChanged: (nextUrl) => {
        switchedTo = nextUrl;
      },
    });

    try {
      await tunnel.ensureConnected();
      const elapsedMs = Date.now() - startedAt;
      assert.equal(tunnel.connected, true);
      assert.equal(tunnel.currentRelayUrl, siblingUrl);
      assert.equal(switchedTo, siblingUrl);
      assert.ok(resolvedAt > 0, "expected fallback catalog resolver to run");
      assert.ok(
        elapsedMs < 1_150,
        `expected failover to finish within budget with capped primary + parallel prefetch, took ${elapsedMs}ms`,
      );
    } finally {
      tunnel.close();
      for (const s of blackholeSockets) s.terminate();
      await Promise.all([
        new Promise<void>((r) => blackholeWss.close(() => r())),
        new Promise<void>((r) => siblingWss.close(() => r())),
      ]);
    }
  });
});

describe("RemoteRelay official multi-node parallel control pool", () => {
  it("keeps standby on primary only, serves on-demand E2EE HTTP over auxiliary nodes, syncs directory add/remove, and closes cleanly", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);

    const tokens = new AccessTokenStore(data);
    const psk = tokens.current().secret;
    const localServer = createServer((req, res) => {
      if (req.url === "/hello" && req.headers.authorization === `Bearer ${psk}`) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok-from-shared-bridge");
        return;
      }
      res.writeHead(404).end();
    });
    localServer.listen(0, "127.0.0.1");
    await once(localServer, "listening");
    t.after(() => new Promise<void>((r) => localServer.close(() => r())));

    interface MockRelayNode {
      url: string;
      hostConns: number;
      standbyConns: number;
      acceptConns: number;
      registeredHosts: Set<string>;
      closeAll(): Promise<void>;
    }

    const startMockRelayNode = async (): Promise<MockRelayNode> => {
      const hosts = new Map<string, WebSocket>();
      const pendingPairs = new Map<string, { hostId: string; clientWs: WebSocket }>();
      const stats = {
        hostConns: 0,
        standbyConns: 0,
        acceptConns: 0,
        registeredHosts: new Set<string>(),
      };

      const srv = createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, accepting: true, activeConns: 1, capacity: 100 }));
          return;
        }
        if (req.url === "/v2/info") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              protocol: 2,
              version: "2.0.0",
              features: ["e2ee", "standby-pool", "compact-link"],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      const wss = new WebSocketServer({ noServer: true });
      srv.on("upgrade", (req, socket, head) => {
        const pathname = (req.url ?? "/").split("?")[0] ?? "/";
        if (pathname === "/v2/host") {
          stats.hostConns += 1;
          wss.handleUpgrade(req, socket, head, (ws) => {
            ws.send(JSON.stringify({ type: "challenge", nonce: "nonce-host" }));
            let hostId: string | undefined;
            ws.on("message", (raw) => {
              const msg = JSON.parse(String(raw)) as { type?: string; hostId?: string };
              if (msg.type === "register" && msg.hostId) {
                hostId = msg.hostId;
                hosts.set(hostId, ws);
                stats.registeredHosts.add(hostId);
                ws.send(
                  JSON.stringify({
                    type: "registered",
                    hostId,
                    heartbeatIntervalMs: 25_000,
                    standbyPoolSize: 2,
                  }),
                );
              }
            });
            ws.on("close", () => {
              if (hostId && hosts.get(hostId) === ws) {
                hosts.delete(hostId);
                stats.registeredHosts.delete(hostId);
              }
            });
          });
          return;
        }
        if (pathname.startsWith("/v2/standby/")) {
          stats.standbyConns += 1;
          wss.handleUpgrade(req, socket, head, (ws) => {
            ws.send(JSON.stringify({ type: "challenge", nonce: "nonce-standby" }));
            ws.on("message", (raw) => {
              const msg = JSON.parse(String(raw)) as { type?: string };
              if (msg.type === "standby") {
                ws.send(JSON.stringify({ type: "standby_ready" }));
              }
            });
          });
          return;
        }
        const connectMatch = /^\/v2\/connect\/([a-z2-7]{26})$/.exec(pathname);
        if (connectMatch) {
          const hostId = connectMatch[1]!;
          wss.handleUpgrade(req, socket, head, (clientWs) => {
            const hostWs = hosts.get(hostId);
            if (!hostWs || hostWs.readyState !== WebSocket.OPEN) {
              clientWs.close(4404, "host_offline");
              return;
            }
            const pairToken = randomBytes(12).toString("base64url");
            pendingPairs.set(pairToken, { hostId, clientWs });
            clientWs.once("close", () => pendingPairs.delete(pairToken));
            hostWs.send(JSON.stringify({ type: "incoming", pairToken }));
          });
          return;
        }
        const acceptMatch = /^\/v2\/accept\/([a-z2-7]{26})\/([^/]+)$/.exec(pathname);
        if (acceptMatch) {
          stats.acceptConns += 1;
          const hostId = acceptMatch[1]!;
          const pairToken = decodeURIComponent(acceptMatch[2]!);
          wss.handleUpgrade(req, socket, head, (hostAcceptWs) => {
            const pair = pendingPairs.get(pairToken);
            if (!pair || pair.hostId !== hostId) {
              hostAcceptWs.close(4404, "pair_missing");
              return;
            }
            pendingPairs.delete(pairToken);
            const { clientWs } = pair;
            clientWs.send(JSON.stringify({ type: "paired" }));
            const pipe = (from: WebSocket, to: WebSocket) => {
              from.on("message", (buf, isBinary) => {
                if (to.readyState === WebSocket.OPEN) to.send(buf, { binary: isBinary });
              });
              from.on("close", () => {
                if (to.readyState === WebSocket.OPEN) to.close();
              });
            };
            pipe(clientWs, hostAcceptWs);
            pipe(hostAcceptWs, clientWs);
          });
          return;
        }
        socket.destroy();
      });
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
      const port = (srv.address() as { port: number }).port;
      return {
        url: `http://127.0.0.1:${port}`,
        get hostConns() {
          return stats.hostConns;
        },
        get standbyConns() {
          return stats.standbyConns;
        },
        get acceptConns() {
          return stats.acceptConns;
        },
        registeredHosts: stats.registeredHosts,
        closeAll: async () => {
          for (const client of wss.clients) client.terminate();
          wss.close();
          srv.closeAllConnections();
          await new Promise<void>((r) => srv.close(() => r()));
        },
      };
    };

    const nodePrimary = await startMockRelayNode();
    const nodeAux1 = await startMockRelayNode();
    const nodeAux2 = await startMockRelayNode();
    t.after(async () => {
      await Promise.all([nodePrimary.closeAll(), nodeAux1.closeAll(), nodeAux2.closeAll()]);
    });

    let catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: nodePrimary.url, region: "hk", tier: "official", healthy: true },
      { id: "jp-1", url: nodeAux1.url, region: "jp", tier: "official", healthy: true },
    ];

    const relay = new RemoteRelay(data, true, localServer, new RequestTrust(undefined), undefined, {
      accessTokens: tokens,
      connectV2: connectRelayV2,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => ({
        reachable: true,
        rttMs: url === nodePrimary.url ? 15 : 120,
        accepting: true,
        activeConns: 1,
        capacity: 100,
        successCount: 2,
        totalCount: 2,
      }),
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });

    // Wait until primary (hk-1) has standby and aux (jp-1) is registered with 0 standby.
    const deadline = Date.now() + 5_000;
    while (
      (relay.state.status !== "connected" ||
        nodePrimary.standbyConns < 1 ||
        relay.activeAuxiliaryV2Slots.every((s) => s.status !== "connected")) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(relay.state.status, "connected");
    if (relay.state.status === "connected") {
      assert.equal(relay.state.relayUrl, nodePrimary.url);
    }
    assert.ok(nodePrimary.standbyConns >= 1, "primary node must open standby pool");
    assert.equal(nodeAux1.hostConns, 1);
    assert.equal(nodeAux1.standbyConns, 0, "auxiliary node must NOT open standby sockets");
    assert.equal(relay.activeAuxiliaryV2Slots.length, 1);
    assert.equal(relay.activeAuxiliaryV2Slots[0]?.nodeId, "jp-1");

    // Client connects directly to auxiliary node (jp-1) -> triggers on-demand /v2/accept and serves /hello over shared bridge!
    const hostId = relayIdentity(data).id;
    const clientWs = new WebSocket(`${nodeAux1.url.replace(/^http:/, "ws:")}/v2/connect/${hostId}`);
    await once(clientWs, "open");
    const pairedRaw = await new Promise<string>((resolve) => {
      clientWs.once("message", (d) => resolve(String(d)));
    });
    assert.equal(JSON.parse(pairedRaw).type, "paired");
    assert.equal(nodeAux1.acceptConns, 1);

    const ch = createClientHello({ hostId, psk });
    clientWs.send(ch.frame, { binary: true });
    const serverHello = await new Promise<Buffer>((resolve) => {
      clientWs.once("message", (d) =>
        resolve(Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer)),
      );
    });
    const clientHs = completeClientHandshake({
      serverHelloFrame: serverHello,
      hostId,
      psk,
      ecdh: ch.ecdh,
      clientPub: ch.clientPub,
      clientNonce: ch.clientNonce,
    });
    clientWs.send(
      clientHs.cipher.encryptMuxFrame({
        type: MUX_HTTP_REQ_HEAD,
        streamId: 1,
        head: { method: "GET", path: "/hello", headers: {}, hasBody: false },
      }),
      { binary: true },
    );

    const responseChunks: Buffer[] = [];
    let gotEnd = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for mux response")),
        3_000,
      );
      clientWs.on("message", (raw, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        const frame = clientHs.cipher.decryptMuxFrame(buf);
        if (frame.type === MUX_HTTP_RES_HEAD) {
          assert.equal(frame.head.status, 200);
        } else if (frame.type === MUX_HTTP_RES_BODY) {
          responseChunks.push(frame.chunk);
        } else if (frame.type === MUX_HTTP_RES_END) {
          gotEnd = true;
          clearTimeout(timer);
          resolve();
        }
      });
    });
    assert.equal(gotEnd, true);
    assert.equal(Buffer.concat(responseChunks).toString("utf8"), "ok-from-shared-bridge");
    clientWs.close();

    // Dynamic catalog refresh: add sg-1 (nodeAux2) and remove jp-1 (nodeAux1).
    catalog = [
      { id: "hk-1", url: nodePrimary.url, region: "hk", tier: "official", healthy: true },
      { id: "sg-1", url: nodeAux2.url, region: "sg", tier: "official", healthy: true },
    ];
    await relay.refreshV2Nodes(true);
    const refreshDeadline = Date.now() + 4_000;
    while (
      (nodeAux2.hostConns < 1 ||
        nodeAux1.registeredHosts.size > 0 ||
        relay.activeAuxiliaryV2Slots[0]?.status !== "connected") &&
      Date.now() < refreshDeadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(nodeAux2.hostConns, 1);
    assert.equal(nodeAux2.standbyConns, 0);
    assert.equal(nodeAux1.registeredHosts.size, 0, "removed auxiliary node must be drained/closed");
    assert.equal(relay.activeAuxiliaryV2Slots.length, 1);
    assert.equal(relay.activeAuxiliaryV2Slots[0]?.nodeId, "sg-1");

    // Clean close tears down both primary and auxiliary connections without leaking sockets.
    relay.close();
    const closeDeadline = Date.now() + 3_000;
    while (
      (nodePrimary.registeredHosts.size > 0 || nodeAux2.registeredHosts.size > 0) &&
      Date.now() < closeDeadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(nodePrimary.registeredHosts.size, 0);
    assert.equal(nodeAux2.registeredHosts.size, 0);
    assert.equal(relay.activeAuxiliaryV2Slots.length, 0);
  });

  it("maintains fallback control on ws.chost.dev even when healthy:false, isolates 403/failures, caps at 8 nodes, and swaps cleanly on idle optimization", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);

    let catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
      // Explicitly marked healthy: false (draining primary traffic) -> must STILL get lightweight fallback aux!
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
    ];
    let jpFaster = false;
    const attempts: ConnectRelayV2Options[] = [];
    const activeHandles = new Map<
      string,
      { drained: boolean; closed: boolean; opts: ConnectRelayV2Options }
    >();

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      accessTokens: tokens,
      optimizeIntervalMs: 25,
      optimizeCooldownMs: 0,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => ({
        reachable: true,
        rttMs: jpFaster ? (url.includes("jp-1") ? 20 : 400) : url.includes("hk-1") ? 20 : 250,
        accepting: true,
        activeConns: 1,
        capacity: 100,
        successCount: 2,
        totalCount: 2,
      }),
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        const key = `${opts.relayUrl}:${opts.standbyPoolSize === 0 ? "aux" : "primary"}`;
        const record = { drained: false, closed: false, opts };
        activeHandles.set(key, record);
        queueMicrotask(() => {
          if (record.closed || record.drained) return;
          if (opts.relayUrl === "https://ws.chost.dev" && opts.standbyPoolSize === 0) {
            // Simulate initial 403/unreachable transient failure on fallback ws.chost.dev: must NOT affect primary!
            opts.connecting("unreachable", { errorCode: "http-status", httpStatus: 403 });
            opts.attemptFailed?.({ consecutiveFailures: 1, reason: "unreachable" });
            return;
          }
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            record.closed = true;
          },
          drainForCutover: () => {
            record.drained = true;
          },
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 35));

      // Primary is hk-1 (NOT healthy:false ws.chost.dev); aux has jp-1 AND healthy:false ws.chost.dev!
      assert.equal(relay.state.status, "connected");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://hk-1.n.chost.dev");
      }
      const auxUrls = relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort();
      assert.deepEqual(auxUrls, ["https://jp-1.n.chost.dev", "https://ws.chost.dev"]);
      // Verify auxiliary slots were spawned with standby disabled.
      const auxAttempts = attempts.filter((a) => a.standbyPoolSize === 0);
      assert.ok(auxAttempts.length >= 2);
      for (const a of auxAttempts) {
        assert.equal(a.standbyPoolSize, 0);
        assert.equal(a.enableStandby, false);
      }

      // Trigger 15-min idle optimization swap: jp-1 becomes primary, hk-1 smoothly moves to auxiliary!
      jpFaster = true;
      const swapDeadline = Date.now() + 1_000;
      while (
        (relay.state.status !== "connected" ||
          relay.state.relayUrl !== "https://jp-1.n.chost.dev") &&
        Date.now() < swapDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(relay.state.status, "connected");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://jp-1.n.chost.dev");
      }
      const swappedAuxUrls = relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort();
      assert.deepEqual(swappedAuxUrls, ["https://hk-1.n.chost.dev", "https://ws.chost.dev"]);

      // Even if ws.chost.dev receives stopped("banned") (4403), primary jp-1 MUST stay connected!
      activeHandles.get("https://ws.chost.dev:aux")?.opts.stopped("banned");
      assert.equal(relay.state.status, "connected");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://jp-1.n.chost.dev");
      }

      // Directory expansion > 8 nodes caps auxiliary slots at 8 while retaining ws.chost.dev fallback!
      catalog = [
        { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
        ...Array.from({ length: 12 }, (_, idx) => ({
          id: `node-${idx + 1}`,
          url: `https://n${idx + 1}.n.chost.dev`,
          tier: "official" as const,
          healthy: true,
        })),
        { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
      ];
      await relay.refreshV2Nodes(true);
      assert.equal(relay.activeAuxiliaryV2Slots.length, 8);
      assert.ok(
        relay.activeAuxiliaryV2Slots.some((s) => s.relayUrl === "https://ws.chost.dev"),
        "capped auxiliary pool must retain ws.chost.dev fallback",
      );

      // Switching off / close() closes every primary and auxiliary slot cleanly.
      relay.close();
      assert.equal(relay.activeAuxiliaryV2Slots.length, 0);
      for (const entry of activeHandles.values()) {
        assert.ok(entry.closed || entry.drained);
      }
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("uses regular backoff on real HTTP 403 for auxiliary ws.chost.dev without throwing or stalling", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    let hits = 0;
    const srv = createServer((_req, res) => {
      hits += 1;
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden");
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    t.after(() => {
      srv.closeAllConnections();
      return new Promise<void>((r) => srv.close(() => r()));
    });
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    const pool = new OfficialV2AuxiliaryPool({
      getIdentity: () => relayIdentity(data),
      getAppVersion: () => "0.0.0-test",
      getPeerId: () => undefined,
      resolveLocalPort: () => undefined,
      resolvePskCandidates: () => ["test-psk"],
      isOfficialActive: () => true,
      getConnectV2: () => connectRelayV2,
      getProbeResults: () => new Map(),
    });
    t.after(() => pool.stop());

    pool.sync(1, "https://hk-1.n.chost.dev", [
      { id: "mock-403", url, tier: "official", healthy: true },
    ]);
    const hitDeadline = Date.now() + 3_000;
    while (hits < 1 && Date.now() < hitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(hits >= 1);
    assert.equal(pool.hasConnectedSlot(), false);
    pool.stop();
    assert.equal(pool.activeSlots.length, 0);
  });

  it("drains and recreates auxiliary slots when session changes so callbacks stay active", (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);

    const handles: Array<{
      opts: ConnectRelayV2Options;
      drained: boolean;
      closed: boolean;
      bridges: number;
    }> = [];
    const pool = new OfficialV2AuxiliaryPool({
      getIdentity: () => relayIdentity(data),
      getAppVersion: () => "0.0.0-test",
      getPeerId: () => undefined,
      resolveLocalPort: () => undefined,
      resolvePskCandidates: () => ["test-psk"],
      isOfficialActive: () => true,
      getConnectV2: () => (opts) => {
        const record = { opts, drained: false, closed: false, bridges: 1 };
        handles.push(record);
        return {
          close: () => {
            record.closed = true;
          },
          drainForCutover: () => {
            record.drained = true;
          },
          activeBridgeCount: () => record.bridges,
          hasActiveTunnels: () => record.bridges > 0,
          revokeInvalidSessions: () => {},
        };
      },
      getProbeResults: () => new Map(),
    });
    t.after(() => pool.stop());

    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    pool.sync(1, "https://hk-1.n.chost.dev", catalog);
    const firstJp = handles.find((h) => h.opts.relayUrl === "https://jp-1.n.chost.dev")!;
    firstJp.opts.registered({ hostId: relayIdentity(data).id, heartbeatIntervalMs: 25_000 });
    assert.equal(pool.activeSlots.find((s) => s.nodeId === "jp-1")?.status, "connected");

    // Switching to session 2 drains session 1 handles (without closing active bridges) and recreates them.
    pool.sync(2, "https://hk-1.n.chost.dev", catalog);
    assert.equal(firstJp.drained, true);
    assert.equal(firstJp.closed, false);

    const secondJp = handles.filter((h) => h.opts.relayUrl === "https://jp-1.n.chost.dev")[1]!;
    assert.ok(secondJp);
    secondJp.opts.registered({ hostId: relayIdentity(data).id, heartbeatIntervalMs: 25_000 });
    assert.equal(pool.activeSlots.find((s) => s.nodeId === "jp-1")?.status, "connected");
    secondJp.opts.connecting("unreachable");
    assert.equal(pool.activeSlots.find((s) => s.nodeId === "jp-1")?.status, "connecting");
    secondJp.opts.stopped("unauthorized");
    assert.equal(
      pool.activeSlots.some((s) => s.nodeId === "jp-1"),
      false,
    );
  });

  it("drains auxiliary bridges instead of closing them when all official nodes hit quota", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    let probeQuota = false;
    const handles = new Map<
      string,
      {
        opts: ConnectRelayV2Options;
        drained: boolean;
        closed: boolean;
        revoked: number;
      }
    >();

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      accessTokens: tokens,
      failoverCooldownMs: 0,
      allDrainingRetryMs: 60_000,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) =>
        probeQuota
          ? {
              reachable: true,
              rttMs: 20,
              accepting: false,
              reason: "quota_draining",
              successCount: 2,
              totalCount: 2,
            }
          : {
              reachable: true,
              rttMs: url.includes("hk-1") ? 15 : 60,
              accepting: true,
              activeConns: 1,
              capacity: 100,
              successCount: 2,
              totalCount: 2,
            },
      connectV2: (opts): RelayV2ClientHandle => {
        const key = `${opts.relayUrl}:${opts.standbyPoolSize === 0 ? "aux" : "primary"}`;
        const record = { opts, drained: false, closed: false, revoked: 0 };
        handles.set(key, record);
        queueMicrotask(() => {
          if (record.closed || record.drained) return;
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            record.closed = true;
          },
          drainForCutover: () => {
            record.drained = true;
          },
          activeBridgeCount: () => 1,
          hasActiveTunnels: () => true,
          revokeInvalidSessions: () => {
            record.revoked += 1;
          },
        };
      },
    });
    t.after(() => relay.close());

    // Branch 1: graceful quotaWarning with no usable replacement.
    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    const readyDeadline = Date.now() + 1_000;
    while (
      (relay.state.status !== "connected" ||
        !relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1")) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const jpAux = handles.get("https://jp-1.n.chost.dev:aux")!;
    const wsAux = handles.get("https://ws.chost.dev:aux")!;
    assert.ok(jpAux);
    assert.ok(wsAux);
    probeQuota = true;
    handles.get("https://hk-1.n.chost.dev:primary")!.opts.quotaWarning?.({});
    const drainDeadline = Date.now() + 1_000;
    while (
      relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1") &&
      Date.now() < drainDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(jpAux.drained, true);
    assert.equal(jpAux.closed, false);
    // P1-A: Healthy official compatibility anchor ws.chost.dev is preserved when only primary
    // candidates hit quota_draining.
    assert.equal(wsAux.drained, false);
    assert.equal(wsAux.closed, false);
    assert.deepEqual(
      relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl),
      ["https://ws.chost.dev"],
    );

    // Drained auxiliary handle must continue receiving revocation callbacks.
    tokens.current();
    tokens.regenerate();
    assert.ok(jpAux.revoked >= 1);

    // Branch 2: non-graceful attemptFailed with allQuotaDraining also drains instead of closing.
    probeQuota = false;
    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    const secondReadyDeadline = Date.now() + 1_000;
    while (
      (relay.state.status !== "connected" ||
        !relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1")) &&
      Date.now() < secondReadyDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const jpAux2 = handles.get("https://jp-1.n.chost.dev:aux")!;
    const wsAux2 = handles.get("https://ws.chost.dev:aux")!;
    probeQuota = true;
    handles.get("https://hk-1.n.chost.dev:primary")!.opts.attemptFailed?.({
      consecutiveFailures: 1,
      reason: "draining",
    });
    const secondDrainDeadline = Date.now() + 1_000;
    while (
      relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1") &&
      Date.now() < secondDrainDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(jpAux2.drained, true);
    assert.equal(jpAux2.closed, false);
    assert.equal(wsAux2.drained, false);
    assert.equal(wsAux2.closed, false);

    relay.close();
    assert.equal(jpAux2.closed, true);
    assert.equal(wsAux2.closed, true);
  });

  it("preserves relay URL in staged migrationPairingUrl for non-default official nodes", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);
    const secret = tokens.current().secret;
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      accessTokens: tokens,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => ({
        reachable: true,
        rttMs: url.includes("hk-1") ? 15 : 150,
        accepting: true,
        activeConns: 1,
        capacity: 100,
        successCount: 2,
        totalCount: 2,
      }),
      connectV2: (opts): RelayV2ClientHandle => {
        queueMicrotask(() => {
          opts.featuresUpdated?.(["compact-link"]);
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    const staged = await relay.beginV2Migration({ kind: "official" });
    assert.equal(staged.relayUrl, "https://hk-1.n.chost.dev");
    const pairLink = relay.migrationPairingUrl(secret);
    assert.ok(pairLink);
    assert.ok(pairLink.includes("#v=2&"));
    const parsed = parseRelayV2PeerLink(pairLink);
    assert.equal(parsed?.relayUrl, "https://hk-1.n.chost.dev");
  });

  it("auto re-registers a failed primary node into the auxiliary pool on background optimize recovery and on backoff TTL expiry (without manual probeV2Nodes)", async () => {
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];

    // Subcase A: background optimize probe sees recovered HK and clears exclusion before TTL expires.
    {
      const { data, cleanup } = makeTempDataDir();
      const server = createServer();
      const trust = new RequestTrust(undefined);
      let hkHealthy = true;
      let hkFailedOnce = false;
      const attempts: ConnectRelayV2Options[] = [];
      const primaryAttempts = (): ConnectRelayV2Options[] =>
        attempts.filter((a) => a.standbyPoolSize !== 0);

      const relay = new RemoteRelay(data, true, server, trust, undefined, {
        fetchNodes: async () => ({ ok: true, nodes: catalog }),
        optimizeIntervalMs: 25,
        optimizeCooldownMs: 0,
        failoverCooldownMs: 0,
        failoverFailureThreshold: 1,
        auxiliaryExcludeTtlMs: 60_000,
        probeNode: async (url) => {
          if (url.includes("hk-1")) {
            if (!hkHealthy) {
              return { reachable: false, successCount: 0, totalCount: 2 };
            }
            // After recovery, HK is similar latency to JP so JP stays primary while HK rejoins aux.
            return {
              reachable: true,
              rttMs: hkFailedOnce ? 60 : 20,
              accepting: true,
              activeConns: 1,
              capacity: 100,
              successCount: 2,
              totalCount: 2,
            };
          }
          return {
            reachable: true,
            rttMs: url.includes("jp-1") ? 55 : 160,
            accepting: true,
            activeConns: 1,
            capacity: 100,
            successCount: 2,
            totalCount: 2,
          };
        },
        connectV2: (opts): RelayV2ClientHandle => {
          attempts.push(opts);
          queueMicrotask(() => {
            opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
          });
          return {
            close: () => {},
            drainForCutover: () => {},
            activeBridgeCount: () => 0,
            hasActiveTunnels: () => false,
            revokeInvalidSessions: () => {},
          };
        },
      });

      try {
        relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        const initDeadline = Date.now() + 1_000;
        while (
          (relay.state.status !== "connected" ||
            relay.state.relayUrl !== "https://hk-1.n.chost.dev" ||
            relay.activeAuxiliaryV2Slots.length < 2) &&
          Date.now() < initDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(relay.state.status, "connected");
        if (relay.state.status === "connected") {
          assert.equal(relay.state.relayUrl, "https://hk-1.n.chost.dev");
        }

        // HK primary fails -> fails over to JP; HK enters auxiliary exclusion backoff.
        hkHealthy = false;
        hkFailedOnce = true;
        primaryAttempts()[0]?.attemptFailed?.({ consecutiveFailures: 1, reason: "draining" });
        const failoverDeadline = Date.now() + 1_000;
        while (
          (relay.state.status !== "connected" ||
            relay.state.relayUrl !== "https://jp-1.n.chost.dev") &&
          Date.now() < failoverDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(relay.state.status, "connected");
        if (relay.state.status === "connected") {
          assert.equal(relay.state.relayUrl, "https://jp-1.n.chost.dev");
        }
        assert.equal(
          relay.activeAuxiliaryV2Slots.some((s) => s.relayUrl === "https://hk-1.n.chost.dev"),
          false,
          "failed HK must initially be backed off from auxiliary pool",
        );

        // HK recovers -> background optimize check (NEVER manual probeV2Nodes()) clears exclusion
        // and automatically re-registers HK as a connected auxiliary slot while JP remains primary.
        hkHealthy = true;
        const recoverDeadline = Date.now() + 1_500;
        while (
          !relay.activeAuxiliaryV2Slots.some(
            (s) => s.relayUrl === "https://hk-1.n.chost.dev" && s.status === "connected",
          ) &&
          Date.now() < recoverDeadline
        ) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(relay.state.status, "connected");
        if (relay.state.status === "connected") {
          assert.equal(relay.state.relayUrl, "https://jp-1.n.chost.dev");
        }
        assert.ok(
          relay.activeAuxiliaryV2Slots.some(
            (s) => s.relayUrl === "https://hk-1.n.chost.dev" && s.status === "connected",
          ),
          "recovered HK must automatically re-register in auxiliary pool via background optimize",
        );
      } finally {
        relay.close();
        server.close();
        cleanup();
      }
    }

    // Subcase B: even with background optimize disabled, exclusion TTL expiry auto-re-registers HK.
    {
      const { data, cleanup } = makeTempDataDir();
      const server = createServer();
      const trust = new RequestTrust(undefined);
      let hkHealthy = true;
      const attempts: ConnectRelayV2Options[] = [];
      const primaryAttempts = (): ConnectRelayV2Options[] =>
        attempts.filter((a) => a.standbyPoolSize !== 0);

      const relay = new RemoteRelay(data, true, server, trust, undefined, {
        fetchNodes: async () => ({ ok: true, nodes: catalog }),
        optimizeIntervalMs: 0,
        failoverCooldownMs: 0,
        failoverFailureThreshold: 1,
        auxiliaryExcludeTtlMs: 45,
        probeNode: async (url) => {
          if (url.includes("hk-1") && !hkHealthy) {
            return { reachable: false, successCount: 0, totalCount: 2 };
          }
          return {
            reachable: true,
            rttMs: url.includes("hk-1") ? 20 : url.includes("jp-1") ? 60 : 160,
            accepting: true,
            activeConns: 1,
            capacity: 100,
            successCount: 2,
            totalCount: 2,
          };
        },
        connectV2: (opts): RelayV2ClientHandle => {
          attempts.push(opts);
          queueMicrotask(() => {
            opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
          });
          return {
            close: () => {},
            drainForCutover: () => {},
            activeBridgeCount: () => 0,
            hasActiveTunnels: () => false,
            revokeInvalidSessions: () => {},
          };
        },
      });

      try {
        relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        const initDeadline = Date.now() + 1_000;
        while (
          (relay.state.status !== "connected" ||
            relay.state.relayUrl !== "https://hk-1.n.chost.dev") &&
          Date.now() < initDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }

        hkHealthy = false;
        primaryAttempts()[0]?.attemptFailed?.({ consecutiveFailures: 1, reason: "draining" });
        const failoverDeadline = Date.now() + 1_000;
        while (
          (relay.state.status !== "connected" ||
            relay.state.relayUrl !== "https://jp-1.n.chost.dev") &&
          Date.now() < failoverDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(
          relay.activeAuxiliaryV2Slots.some((s) => s.relayUrl === "https://hk-1.n.chost.dev"),
          false,
        );

        // Once backoff TTL elapses, HK automatically re-registers as an auxiliary slot.
        hkHealthy = true;
        const ttlDeadline = Date.now() + 1_000;
        while (
          !relay.activeAuxiliaryV2Slots.some(
            (s) => s.relayUrl === "https://hk-1.n.chost.dev" && s.status === "connected",
          ) &&
          Date.now() < ttlDeadline
        ) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(
          relay.activeAuxiliaryV2Slots.some(
            (s) => s.relayUrl === "https://hk-1.n.chost.dev" && s.status === "connected",
          ),
          "HK must re-register into auxiliary pool once exclusion TTL expires",
        );
      } finally {
        relay.close();
        server.close();
        cleanup();
      }
    }
  });

  it("preserves trusted catalog and healthy auxiliary slots across >120s directory outages and falls back to persisted disk catalog on restart", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const trustedCatalog: RelayV2DirectoryNode[] = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        label: "Hong Kong",
        tier: "official",
        healthy: true,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        label: "Tokyo",
        tier: "official",
        healthy: true,
      },
    ];

    let fetchMode: "ok" | "fail" | "empty" | "corrupt" | "throw" = "ok";
    let fetchCount = 0;
    const realDateNow = Date.now;
    let clockOffsetMs = 0;
    Date.now = () => realDateNow() + clockOffsetMs;

    const auxHandles: Array<{ url: string; closed: boolean; drained: boolean }> = [];
    const makeConnectV2 =
      () =>
      (opts: ConnectRelayV2Options): RelayV2ClientHandle => {
        const record = { url: opts.relayUrl, closed: false, drained: false };
        if (opts.standbyPoolSize === 0) auxHandles.push(record);
        queueMicrotask(() => {
          if (record.closed || record.drained) return;
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            record.closed = true;
          },
          drainForCutover: () => {
            record.drained = true;
          },
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      };

    const fetchNodes = async (): Promise<
      { ok: boolean; nodes: RelayV2DirectoryNode[] } | RelayV2DirectoryNode[]
    > => {
      fetchCount += 1;
      if (fetchMode === "ok") return { ok: true, nodes: trustedCatalog };
      if (fetchMode === "fail") return { ok: false, nodes: [] };
      if (fetchMode === "empty") return { ok: true, nodes: [] };
      if (fetchMode === "corrupt") {
        return "not-a-catalog" as unknown as RelayV2DirectoryNode[];
      }
      throw new Error("directory timeout");
    };

    const probeNode = async (url: string) => ({
      reachable: true,
      rttMs: url.includes("hk-1") ? 20 : 80,
      accepting: true,
      activeConns: 1,
      capacity: 100,
      successCount: 2,
      totalCount: 2,
    });

    const relay1 = new RemoteRelay(data, true, server, trust, undefined, {
      optimizeIntervalMs: 25,
      optimizeCooldownMs: 0,
      fetchNodes,
      probeNode,
      connectV2: makeConnectV2(),
    });
    let relay2: RemoteRelay | undefined;

    try {
      relay1.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      const initDeadline = realDateNow() + 1_000;
      while (
        (relay1.state.status !== "connected" ||
          relay1.activeAuxiliaryV2Slots.filter((s) => s.status === "connected").length < 2) &&
        realDateNow() < initDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(relay1.state.status, "connected");
      assert.deepEqual(relay1.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(), [
        "https://jp-1.n.chost.dev",
        "https://ws.chost.dev",
      ]);

      // Verify trusted catalog was persisted atomically on disk with savedAt.
      const cachePath = data.path(V2_CATALOG_CACHE_RELATIVE_PATH);
      assert.equal(existsSync(cachePath), true, "expected trusted official catalog cache on disk");
      const persisted = JSON.parse(readFileSync(cachePath, "utf8")) as {
        version: number;
        savedAt: number;
        nodes: RelayV2DirectoryNode[];
      };
      assert.equal(persisted.version, 1);
      assert.ok(persisted.savedAt > 0);
      assert.deepEqual(
        persisted.nodes.map((n) => n.id),
        ["hk-1", "jp-1"],
      );

      // Advance wall clock well past 120s (15 minutes) and inject every failure mode while
      // background optimize keeps firing: trusted catalog & healthy aux slots MUST survive!
      clockOffsetMs = 15 * 60_000;
      for (const mode of ["fail", "empty", "corrupt", "throw"] as const) {
        fetchMode = mode;
        const beforeCount = fetchCount;
        await relay1.refreshV2Nodes(true);
        const optDeadline = realDateNow() + 500;
        while (fetchCount < beforeCount + 2 && realDateNow() < optDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.deepEqual(
          relay1.access.v2Nodes?.map((n) => n.id),
          ["hk-1", "jp-1"],
          `catalog must not be cleared on ${mode}`,
        );
        assert.deepEqual(
          relay1.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(),
          ["https://jp-1.n.chost.dev", "https://ws.chost.dev"],
          `healthy auxiliary slots must not be torn down on ${mode}`,
        );
      }
      for (const handle of auxHandles) {
        assert.equal(handle.closed, false, `aux ${handle.url} must stay open across outage`);
        assert.equal(handle.drained, false, `aux ${handle.url} must not be drained across outage`);
      }

      // Restart into a brand-new RemoteRelay instance while online directory is still failing ->
      // must fall back to the persisted disk catalog and attach primary + auxiliary nodes!
      relay1.close();
      fetchMode = "fail";
      relay2 = new RemoteRelay(data, true, server, trust, undefined, {
        optimizeIntervalMs: 0,
        fetchNodes,
        probeNode,
        connectV2: makeConnectV2(),
      });
      relay2.start();
      const restartDeadline = realDateNow() + 1_000;
      while (
        (relay2.state.status !== "connected" ||
          relay2.activeAuxiliaryV2Slots.filter((s) => s.status === "connected").length < 2) &&
        realDateNow() < restartDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(relay2.state.status, "connected");
      if (relay2.state.status === "connected") {
        assert.equal(relay2.state.relayUrl, "https://hk-1.n.chost.dev");
      }
      assert.deepEqual(relay2.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(), [
        "https://jp-1.n.chost.dev",
        "https://ws.chost.dev",
      ]);
      relay2.close();

      // Corrupt disk cache file is ignored safely without throwing.
      writeFileSync(cachePath, "{not valid json");
      const relay3 = new RemoteRelay(data, true, server, trust, undefined, {
        optimizeIntervalMs: 0,
        fetchNodes: async () => ({ ok: false, nodes: [] }),
        probeNode,
        connectV2: makeConnectV2(),
      });
      try {
        const res = await relay3.refreshV2Nodes(true);
        assert.deepEqual(res, []);
      } finally {
        relay3.close();
      }
    } finally {
      Date.now = realDateNow;
      relay1.close();
      relay2?.close();
      server.close();
      cleanup();
    }
  });

  it("supports primaryEligible/legacyConnect, keeps historical healthy:false nodes in auxiliary pool, and starts compatibility anchors when all primaries are unhealthy", async () => {
    // 1) Payload parsing & primary candidate filtering honor primaryEligible ?? healthy.
    const parsed = parseRelayV2NodesPayload({
      nodes: [
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          healthy: true,
          primaryEligible: false,
          legacyConnect: true,
        },
        {
          id: "jp-1",
          url: "https://jp-1.n.chost.dev",
          healthy: false,
          primaryEligible: true,
        },
        {
          id: "us-1",
          url: "https://ws.chost.dev",
          healthy: false,
          legacyConnect: false,
        },
      ],
    });
    assert.deepEqual(parsed, [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        tier: "official",
        healthy: true,
        primaryEligible: false,
        legacyConnect: true,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        tier: "official",
        healthy: false,
        primaryEligible: true,
      },
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        tier: "official",
        healthy: false,
        legacyConnect: false,
      },
    ]);
    assert.deepEqual(
      filterRelayV2CandidateNodes(parsed).map((n) => n.id),
      ["jp-1"],
    );

    // 2) Historical node (hk-1) flips to healthy:false (without legacyConnect:false) AND sg-1
    //    declares explicit legacyConnect:true -> primary skips both, auxiliary retains both;
    //    explicit legacyConnect:false removes hk-1 cleanly.
    {
      const { data, cleanup } = makeTempDataDir();
      const server = createServer();
      const trust = new RequestTrust(undefined);
      let catalog: RelayV2DirectoryNode[] = [
        { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
        { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
        {
          id: "sg-1",
          url: "https://sg-1.n.chost.dev",
          tier: "official",
          healthy: false,
          legacyConnect: true,
        },
      ];
      const primaryDials: string[] = [];

      const relay = new RemoteRelay(data, true, server, trust, undefined, {
        optimizeIntervalMs: 0,
        fetchNodes: async () => ({ ok: true, nodes: catalog }),
        probeNode: async (url) => ({
          reachable: true,
          rttMs: url.includes("jp-1") ? 20 : 60,
          accepting: true,
          activeConns: 1,
          capacity: 100,
          successCount: 2,
          totalCount: 2,
        }),
        connectV2: (opts): RelayV2ClientHandle => {
          if (opts.standbyPoolSize !== 0) primaryDials.push(opts.relayUrl);
          queueMicrotask(() => {
            opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
          });
          return {
            close: () => {},
            drainForCutover: () => {},
            activeBridgeCount: () => 0,
            hasActiveTunnels: () => false,
            revokeInvalidSessions: () => {},
          };
        },
      });

      try {
        relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        const initDeadline = Date.now() + 1_000;
        while (
          (relay.state.status !== "connected" ||
            relay.activeAuxiliaryV2Slots.filter((s) => s.status === "connected").length < 3) &&
          Date.now() < initDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.deepEqual(primaryDials, ["https://jp-1.n.chost.dev"]);
        assert.deepEqual(relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(), [
          "https://hk-1.n.chost.dev",
          "https://sg-1.n.chost.dev",
          "https://ws.chost.dev",
        ]);

        // Catalog transitions previously registered hk-1 to healthy:false (no legacyConnect:false).
        catalog = [
          { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
          { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: false },
          {
            id: "sg-1",
            url: "https://sg-1.n.chost.dev",
            tier: "official",
            healthy: false,
            legacyConnect: true,
          },
        ];
        await relay.refreshV2Nodes(true);
        assert.deepEqual(
          filterRelayV2CandidateNodes(catalog).map((n) => n.id),
          ["jp-1"],
        );
        assert.deepEqual(
          relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(),
          ["https://hk-1.n.chost.dev", "https://sg-1.n.chost.dev", "https://ws.chost.dev"],
          "previously registered hk-1 and explicit legacyConnect sg-1 must stay in auxiliary pool",
        );

        // Explicitly opting hk-1 out with legacyConnect:false removes it from auxiliary pool.
        catalog = [
          { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
          {
            id: "hk-1",
            url: "https://hk-1.n.chost.dev",
            tier: "official",
            healthy: false,
            legacyConnect: false,
          },
          {
            id: "sg-1",
            url: "https://sg-1.n.chost.dev",
            tier: "official",
            healthy: false,
            legacyConnect: true,
          },
        ];
        await relay.refreshV2Nodes(true);
        assert.deepEqual(relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(), [
          "https://sg-1.n.chost.dev",
          "https://ws.chost.dev",
        ]);
      } finally {
        relay.close();
        server.close();
        cleanup();
      }
    }

    // 3) Startup when ALL primary candidates are unhealthy still connects ws.chost.dev & legacyConnect anchors.
    {
      const { data, cleanup } = makeTempDataDir();
      const server = createServer();
      const trust = new RequestTrust(undefined);
      const catalog: RelayV2DirectoryNode[] = [
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          tier: "official",
          healthy: false,
          legacyConnect: true,
        },
        { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
      ];
      const primaryDials: string[] = [];

      const relay = new RemoteRelay(data, true, server, trust, undefined, {
        optimizeIntervalMs: 0,
        allDrainingRetryMs: 60_000,
        fetchNodes: async () => ({ ok: true, nodes: catalog }),
        probeNode: async () => ({ reachable: false, successCount: 0, totalCount: 2 }),
        connectV2: (opts): RelayV2ClientHandle => {
          if (opts.standbyPoolSize !== 0) primaryDials.push(opts.relayUrl);
          queueMicrotask(() => {
            opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
          });
          return {
            close: () => {},
            drainForCutover: () => {},
            activeBridgeCount: () => 0,
            hasActiveTunnels: () => false,
            revokeInvalidSessions: () => {},
          };
        },
      });

      try {
        relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        const deadline = Date.now() + 1_000;
        while (
          (relay.state.status !== "connected" ||
            relay.activeAuxiliaryV2Slots.filter((s) => s.status === "connected").length < 2) &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(primaryDials.length, 0, "no unhealthy node may be dialed as primary");
        assert.deepEqual(relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(), [
          "https://hk-1.n.chost.dev",
          "https://ws.chost.dev",
        ]);
        assert.equal(relay.state.status, "connected");
      } finally {
        relay.close();
        server.close();
        cleanup();
      }
    }
  });

  it("keeps healthy auxiliary connections alive and reports availability during primary quota drain / failure, while revocation and disable tear down primary + auxiliary", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);
    const catalog: RelayV2DirectoryNode[] = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        label: "Hong Kong",
        tier: "official",
        healthy: true,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        label: "Tokyo",
        tier: "official",
        healthy: true,
      },
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        label: "US West",
        tier: "official",
        healthy: true,
      },
    ];

    let failoverProbeOutage = false;
    let blockNewPrimaryStaging = false;
    interface TrackedHandle {
      role: "primary" | "aux";
      url: string;
      opts: ConnectRelayV2Options;
      closed: boolean;
      drained: boolean;
      revoked: number;
    }
    const handles: TrackedHandle[] = [];

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      accessTokens: tokens,
      optimizeIntervalMs: 0,
      failoverCooldownMs: 0,
      failoverFailureThreshold: 1,
      cutoverTimeoutMs: 60,
      allDrainingRetryMs: 60_000,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => {
        if (failoverProbeOutage) {
          if (url.includes("hk-1")) {
            return {
              reachable: true,
              rttMs: 20,
              accepting: false,
              reason: "quota_draining",
              activeConns: 10,
              capacity: 100,
              successCount: 2,
              totalCount: 2,
            };
          }
          // Sibling healthz probe temporarily unreachable so no new primary can be ranked/staged,
          // while the already-open auxiliary connection on JP/US stays alive!
          return { reachable: false, successCount: 0, totalCount: 2 };
        }
        return {
          reachable: true,
          rttMs: url.includes("hk-1") ? 20 : url.includes("jp-1") ? 70 : 150,
          accepting: true,
          activeConns: 1,
          capacity: 100,
          successCount: 2,
          totalCount: 2,
        };
      },
      connectV2: (opts): RelayV2ClientHandle => {
        const role = opts.standbyPoolSize === 0 ? "aux" : "primary";
        const entry: TrackedHandle = {
          role,
          url: opts.relayUrl,
          opts,
          closed: false,
          drained: false,
          revoked: 0,
        };
        handles.push(entry);
        queueMicrotask(() => {
          if (entry.closed || entry.drained) return;
          if (role === "primary" && blockNewPrimaryStaging) {
            opts.connecting("unreachable");
            opts.attemptFailed?.({ consecutiveFailures: 1, reason: "unreachable" });
            return;
          }
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            entry.closed = true;
          },
          drainForCutover: () => {
            entry.drained = true;
          },
          activeBridgeCount: () => (entry.url.includes("hk-1") || entry.role === "aux" ? 1 : 0),
          hasActiveTunnels: () => true,
          revokeInvalidSessions: () => {
            entry.revoked += 1;
          },
        };
      },
    });

    try {
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      const initDeadline = Date.now() + 1_000;
      while (
        (relay.state.status !== "connected" ||
          relay.activeAuxiliaryV2Slots.filter((s) => s.status === "connected").length < 2) &&
        Date.now() < initDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const primaryHk = handles.find((h) => h.role === "primary" && h.url.includes("hk-1"))!;
      const auxJp = handles.find((h) => h.role === "aux" && h.url.includes("jp-1"))!;
      const auxUs = handles.find((h) => h.role === "aux" && h.url.includes("ws.chost.dev"))!;
      assert.ok(primaryHk && auxJp && auxUs);

      // 1) Primary HK enters quota_warning and no primary replacement can be staged:
      //    HK is drained/backed off, while healthy aux JP & US MUST stay alive (NOT stopped!)
      //    and relay.state MUST remain connected via surviving auxiliary availability.
      failoverProbeOutage = true;
      blockNewPrimaryStaging = true;
      primaryHk.opts.quotaWarning?.({ retryAfterMs: 60_000, reason: "monthly_quota_draining" });
      const drainDeadline = Date.now() + 1_000;
      while (!primaryHk.drained && Date.now() < drainDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(primaryHk.drained, true, "quota-draining primary must be drained");
      assert.equal(
        auxJp.closed,
        false,
        "healthy auxiliary JP must NOT be closed on primary quota drain",
      );
      assert.equal(
        auxJp.drained,
        false,
        "healthy auxiliary JP must NOT be drained on primary quota drain",
      );
      assert.equal(
        auxUs.closed,
        false,
        "healthy auxiliary US must NOT be closed on primary quota drain",
      );
      assert.deepEqual(relay.activeAuxiliaryV2Slots.map((s) => s.relayUrl).sort(), [
        "https://jp-1.n.chost.dev",
        "https://ws.chost.dev",
      ]);
      assert.equal(
        relay.state.status,
        "connected",
        "relay.state must reflect connected auxiliary availability instead of false offline",
      );

      // 2) Token revocation immediately invalidates sessions across draining primary AND all surviving auxiliaries.
      tokens.current();
      tokens.regenerate();
      assert.equal(primaryHk.revoked, 1, "draining primary must revoke old-token sessions");
      assert.equal(auxJp.revoked, 1, "surviving auxiliary JP must revoke old-token sessions");
      assert.equal(auxUs.revoked, 1, "surviving auxiliary US must revoke old-token sessions");

      // 3) Explicitly disabling remote access hard-closes both primary/draining and all auxiliary slots.
      relay.setEnabled(false);
      assert.equal(relay.state.status, "off");
      assert.equal(relay.activeAuxiliaryV2Slots.length, 0);
      assert.equal(primaryHk.closed, true, "primary/draining HK must be closed on disable");
      assert.equal(auxJp.closed, true, "auxiliary JP must be closed on disable");
      assert.equal(auxUs.closed, true, "auxiliary US must be closed on disable");
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });

  it("provides final-round official legacy fallback (ws.chost.dev / legacyConnect !== false) for Desktop Peers while excluding self-hosted and pinned peers", async () => {
    const catalog: RelayV2DirectoryNode[] = [
      {
        id: "old-sg",
        url: "https://old-sg.n.chost.dev",
        tier: "official",
        healthy: false,
        legacyConnect: true,
      },
      {
        id: "us-legacy",
        url: "https://ws.chost.dev",
        tier: "official",
        healthy: false,
      },
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        tier: "official",
        healthy: true,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        tier: "official",
        healthy: true,
      },
      {
        id: "dead-eu",
        url: "https://dead-eu.n.chost.dev",
        tier: "official",
        healthy: false,
        legacyConnect: false,
      },
      {
        id: "compat-us2",
        url: "https://us-2.n.chost.dev",
        tier: "official",
        healthy: true,
        primaryEligible: false,
      },
    ];

    // Primary sibling search still returns only healthy primary-eligible official siblings.
    const primarySiblings = findSiblingRelayV2Nodes("https://hk-1.n.chost.dev", catalog);
    assert.deepEqual(primarySiblings, ["https://jp-1.n.chost.dev"]);

    // Final-round legacy fallback prioritizes ws.chost.dev first, includes non-primary legacyConnect !== false
    // official nodes, and strictly excludes legacyConnect:false, primarySiblings, and failedRelayUrl.
    assert.deepEqual(
      findLegacyFallbackRelayV2Nodes("https://hk-1.n.chost.dev", catalog, {
        excludeUrls: primarySiblings,
      }),
      ["https://ws.chost.dev", "https://old-sg.n.chost.dev", "https://us-2.n.chost.dev"],
    );

    // When ws.chost.dev explicitly declares legacyConnect:false, it is excluded too.
    const noWsLegacyCatalog = catalog.map((n) =>
      n.url === "https://ws.chost.dev" ? { ...n, legacyConnect: false } : n,
    );
    assert.deepEqual(
      findLegacyFallbackRelayV2Nodes("https://hk-1.n.chost.dev", noWsLegacyCatalog, {
        excludeUrls: primarySiblings,
      }),
      ["https://old-sg.n.chost.dev", "https://us-2.n.chost.dev"],
    );

    // Strictly excludes self-hosted URLs, trustDomain: "self-hosted", and pinned Peers.
    assert.deepEqual(
      findLegacyFallbackRelayV2Nodes("https://relay.selfhosted.example", catalog),
      [],
    );
    assert.deepEqual(
      findLegacyFallbackRelayV2Nodes("https://hk-1.n.chost.dev", catalog, {
        trustDomain: "self-hosted",
      }),
      [],
    );
    assert.deepEqual(
      findLegacyFallbackRelayV2Nodes("https://hk-1.n.chost.dev", catalog, {
        pin: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_",
      }),
      [],
    );

    // Verify PeerHostManager.resolveRelayV2FallbackUrls appends legacy fallbacks AFTER primary siblings.
    const { data, cleanup } = makeTempDataDir();
    try {
      const store = new PeerHostStore(data);
      const events = new EventHub();
      const manager = new PeerHostManager(store, async () => [], events, {
        fetchRelayV2Nodes: async () => ({ ok: true, nodes: catalog }),
      });
      try {
        const resolveFn = (
          manager as unknown as {
            resolveRelayV2FallbackUrls: (
              failedUrl: string,
              opts?: { pin?: string; trustDomain?: "official" | "self-hosted" },
            ) => Promise<readonly string[]>;
          }
        ).resolveRelayV2FallbackUrls.bind(manager);

        assert.deepEqual(await resolveFn("https://hk-1.n.chost.dev", { trustDomain: "official" }), [
          "https://jp-1.n.chost.dev",
          "https://ws.chost.dev",
          "https://old-sg.n.chost.dev",
          "https://us-2.n.chost.dev",
        ]);
        assert.deepEqual(
          await resolveFn("https://hk-1.n.chost.dev", { trustDomain: "self-hosted" }),
          [],
        );
        assert.deepEqual(
          await resolveFn("https://hk-1.n.chost.dev", {
            pin: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_",
            trustDomain: "official",
          }),
          [],
        );
      } finally {
        manager.close();
      }
    } finally {
      cleanup();
    }
  });

  it("excludes quota-draining/exceeded auxiliary slots on registered and quotaWarning while draining active bridges", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);

    // Subcase A: direct pool checks for quotaDraining, quotaExceeded, and subsequent quotaWarning.
    for (const mode of ["sync-quota-draining", "quota-exceeded", "quota-warning"] as const) {
      let statusChanges = 0;
      const handles: Array<{
        opts: ConnectRelayV2Options;
        drained: boolean;
        closed: boolean;
        bridges: number;
      }> = [];
      const pool = new OfficialV2AuxiliaryPool({
        getIdentity: () => relayIdentity(data),
        getAppVersion: () => "0.0.0-test",
        getPeerId: () => undefined,
        resolveLocalPort: () => undefined,
        resolvePskCandidates: () => ["test-psk"],
        isOfficialActive: () => true,
        onStatusChanged: () => {
          statusChanges += 1;
        },
        getConnectV2: () => (opts) => {
          const record = { opts, drained: false, closed: false, bridges: 1 };
          handles.push(record);
          if (mode === "sync-quota-draining" && opts.relayUrl.includes("jp-1")) {
            opts.registered({
              hostId: opts.identity.id,
              heartbeatIntervalMs: 25_000,
              quotaDraining: true,
            });
          }
          return {
            close: () => {
              record.closed = true;
            },
            drainForCutover: () => {
              record.drained = true;
            },
            activeBridgeCount: () => record.bridges,
            hasActiveTunnels: () => record.bridges > 0,
            revokeInvalidSessions: () => {},
          };
        },
        getProbeResults: () => new Map(),
      });
      t.after(() => pool.stop());

      const catalog: RelayV2DirectoryNode[] = [
        { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
        { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
        {
          id: "us-1",
          url: "https://ws.chost.dev",
          tier: "official",
          healthy: false,
          legacyConnect: false,
        },
      ];
      pool.sync(1, "https://hk-1.n.chost.dev", catalog);
      const jp = handles.find((h) => h.opts.relayUrl === "https://jp-1.n.chost.dev")!;
      assert.ok(jp, mode);

      if (mode === "quota-exceeded") {
        jp.opts.registered({ hostId: jp.opts.identity.id, heartbeatIntervalMs: 25_000 });
        assert.equal(pool.firstConnectedSlot()?.nodeId, "jp-1");
        assert.equal(statusChanges, 1);
        jp.opts.registered({
          hostId: jp.opts.identity.id,
          heartbeatIntervalMs: 25_000,
          quotaExceeded: true,
        });
        assert.equal(statusChanges, 2);
      } else if (mode === "quota-warning") {
        jp.opts.registered({ hostId: jp.opts.identity.id, heartbeatIntervalMs: 25_000 });
        assert.equal(pool.firstConnectedSlot()?.nodeId, "jp-1");
        assert.equal(statusChanges, 1);
        jp.opts.quotaWarning?.({ retryAfterMs: 30_000, reason: "quota_draining" });
        assert.equal(statusChanges, 2);
      }

      assert.equal(pool.hasConnectedSlot(), false, mode);
      assert.equal(pool.firstConnectedSlot(), undefined, mode);
      assert.equal(jp.drained, true, mode);
      assert.equal(jp.closed, false, mode);
    }

    // Subcase B: RemoteRelay transitions out of false connected state when the sole aux slot warns quota.
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        tier: "official",
        healthy: false,
        legacyConnect: false,
      },
    ];
    let auxJpHandle: { opts: ConnectRelayV2Options; drained: boolean; closed: boolean } | undefined;
    let primaryHkHandle: ConnectRelayV2Options | undefined;
    let probeAllQuota = false;

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      failoverCooldownMs: 0,
      allDrainingRetryMs: 60_000,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) =>
        probeAllQuota
          ? {
              reachable: true,
              rttMs: 20,
              accepting: false,
              reason: "quota_draining",
              successCount: 2,
              totalCount: 2,
            }
          : {
              reachable: true,
              rttMs: url.includes("hk-1") ? 15 : 55,
              accepting: true,
              activeConns: 1,
              capacity: 100,
              successCount: 2,
              totalCount: 2,
            },
      connectV2: (opts): RelayV2ClientHandle => {
        const record = { opts, drained: false, closed: false };
        if (opts.standbyPoolSize === 0 && opts.relayUrl.includes("jp-1")) {
          auxJpHandle = record;
        } else if (opts.standbyPoolSize !== 0 && opts.relayUrl.includes("hk-1")) {
          primaryHkHandle = opts;
        }
        queueMicrotask(() => {
          if (record.closed || record.drained) return;
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            record.closed = true;
          },
          drainForCutover: () => {
            record.drained = true;
          },
          activeBridgeCount: () => 1,
          hasActiveTunnels: () => true,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    const readyDeadline = Date.now() + 1_000;
    while (
      (relay.state.status !== "connected" ||
        !relay.activeAuxiliaryV2Slots.some(
          (s) => s.nodeId === "jp-1" && s.status === "connected",
        )) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(primaryHkHandle && auxJpHandle);

    // Primary drops to connecting while aux JP is still connected -> state stays connected via JP.
    primaryHkHandle.connecting("unreachable");
    assert.equal(relay.state.status, "connected");
    assert.equal(
      relay.state.protocol === "v2" ? relay.state.relayUrl : undefined,
      "https://jp-1.n.chost.dev",
    );

    // Sole aux JP receives quota_warning -> excluded, drained (bridge preserved), relay becomes connecting.
    probeAllQuota = true;
    auxJpHandle.opts.quotaWarning?.({ retryAfterMs: 30_000, reason: "quota_draining" });
    assert.equal(auxJpHandle.drained, true);
    assert.equal(auxJpHandle.closed, false);
    assert.equal(relay.state.status, "connecting");
  });

  it("ignores stale-session probeV2Nodes and selectOfficialV2Nodes results so new-session aux slots are not drained", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    let releaseStaleProbe: (() => void) | undefined;
    let staleProbeStarted: (() => void) | undefined;
    const staleStartedPromise = new Promise<void>((resolve) => {
      staleProbeStarted = resolve;
    });
    let staleMode = false;
    let jpAuxClosedOrDrained = false;

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      failoverCooldownMs: 0,
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => {
        if (staleMode && url.includes("jp-1")) {
          staleMode = false;
          staleProbeStarted?.();
          await new Promise<void>((resolve) => {
            releaseStaleProbe = resolve;
          });
          return {
            reachable: true,
            rttMs: 20,
            accepting: false,
            reason: "quota_draining",
            successCount: 2,
            totalCount: 2,
          };
        }
        return {
          reachable: true,
          rttMs: url.includes("hk-1") ? 15 : 55,
          accepting: true,
          activeConns: 1,
          capacity: 100,
          successCount: 2,
          totalCount: 2,
        };
      },
      connectV2: (opts): RelayV2ClientHandle => {
        const isAuxJp = opts.standbyPoolSize === 0 && opts.relayUrl.includes("jp-1");
        queueMicrotask(() => {
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {
            if (isAuxJp) jpAuxClosedOrDrained = true;
          },
          drainForCutover: () => {
            if (isAuxJp) jpAuxClosedOrDrained = true;
          },
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    const waitReady = async (): Promise<void> => {
      const deadline = Date.now() + 1_000;
      while (
        (relay.state.status !== "connected" ||
          !relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1")) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    await waitReady();

    // Start a probeV2Nodes() in session 1 and stall it on jp-1.
    staleMode = true;
    const staleProbePromise = relay.probeV2Nodes();
    await waitWithTimeout(staleStartedPromise, 1_000, "stale probe start");

    // Start a new session 2 with healthy jp-1 aux slot, then let the stale session 1 probe resolve.
    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    await waitReady();
    jpAuxClosedOrDrained = false;
    releaseStaleProbe?.();
    await staleProbePromise;
    assert.equal(jpAuxClosedOrDrained, false);
    assert.ok(relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1"));

    // Same guarantee for stale selectOfficialV2Nodes().
    staleMode = true;
    const selectInternal = (
      relay as unknown as { selectOfficialV2Nodes: () => Promise<unknown> }
    ).selectOfficialV2Nodes.bind(relay);
    const staleSelectPromise = selectInternal();
    await new Promise((r) => setTimeout(r, 20));
    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    await waitReady();
    jpAuxClosedOrDrained = false;
    releaseStaleProbe?.();
    await staleSelectPromise;
    assert.equal(jpAuxClosedOrDrained, false);
    assert.ok(relay.activeAuxiliaryV2Slots.some((s) => s.nodeId === "jp-1"));
  });

  it("retains the promoted official node in historicalRegisteredUrls after commitV2Migration syncs the new session", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    let catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => ({
        reachable: true,
        rttMs: url.includes("hk-1") ? 15 : 60,
        accepting: true,
        activeConns: 1,
        capacity: 100,
        successCount: 2,
        totalCount: 2,
      }),
      connectV2: (opts): RelayV2ClientHandle => {
        queueMicrotask(() => {
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {},
          drainForCutover: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    await relay.beginV2Migration({ kind: "official" });
    relay.commitV2Migration();

    // Mark the migrated primary node healthy: false (without legacyConnect: false) and move primary to jp-1.
    catalog = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: false },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    const pool = (relay as unknown as { v2AuxiliaryPool: OfficialV2AuxiliaryPool }).v2AuxiliaryPool;
    const session = (relay as unknown as { v2Session: number }).v2Session;
    pool.sync(session, "https://jp-1.n.chost.dev", catalog);
    assert.ok(
      pool.activeSlots.some((s) => s.relayUrl === "https://hk-1.n.chost.dev"),
      "expected promoted node hk-1 to remain in historicalRegisteredUrls after commitV2Migration",
    );
  });

  it("projects self-hosted Relay v2 server version, remoteSelfUpdateSupported, and event-driven v2LatestVersion", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);

    let nowMs = 1_000_000;
    let latestFetchCalls = 0;
    let stateChanges = 0;
    let capturedOpts: ConnectRelayV2Options | undefined;
    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      appVersion: "0.60.0",
      accessTokens: tokens,
      latestVersionNow: () => nowMs,
      onStateChanged: () => {
        stateChanges += 1;
      },
      fetchLatestVersion: async () => {
        latestFetchCalls += 1;
        return latestFetchCalls === 1 ? "0.60.0" : "0.61.0";
      },
      connectV2: (opts): RelayV2ClientHandle => {
        capturedOpts = opts;
        return {
          close: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, {
      kind: "self-hosted",
      protocol: "v2",
      relayUrl: "https://relay.example.com",
      accessKey: "chrv2_test_key",
    });
    assert.ok(capturedOpts);

    // Before connected, v2CustomServerVersion & remoteSelfUpdateSupported must not leak, and update notifies listeners once.
    capturedOpts.serverInfoUpdated?.({ version: "0.53.0", remoteSelfUpdateSupported: true });
    assert.equal(relay.access.v2CustomServerVersion, undefined);
    assert.equal(relay.access.v2CustomRemoteSelfUpdateSupported, undefined);
    assert.equal(stateChanges, 1);

    // Duplicate server info does not emit redundant notifications.
    capturedOpts.serverInfoUpdated?.({ version: "0.53.0", remoteSelfUpdateSupported: true });
    assert.equal(stateChanges, 1);

    // Wait a tick for Event 1 fire-and-forget latest-version fetch to settle.
    await relay.ensureLatestRelayV2Version();
    assert.equal(latestFetchCalls, 1);

    // Once connected, server version, remoteSelfUpdateSupported, and v2LatestVersion are projected.
    capturedOpts.registered({ hostId: capturedOpts.identity.id, heartbeatIntervalMs: 25_000 });
    assert.equal(relay.access.v2CustomServerVersion, "0.53.0");
    assert.equal(relay.access.v2CustomRemoteSelfUpdateSupported, true);
    assert.equal(relay.access.v2LatestVersion, "0.60.0");

    // Reconnecting clears stale server version & capability and notifies listeners once.
    capturedOpts.connecting("unreachable");
    assert.equal(relay.access.v2CustomServerVersion, undefined);
    assert.equal(relay.access.v2CustomRemoteSelfUpdateSupported, undefined);
    assert.equal(stateChanges, 2);
    capturedOpts.connecting("unreachable");
    assert.equal(stateChanges, 2);
    capturedOpts.registered({ hostId: capturedOpts.identity.id, heartbeatIntervalMs: 25_000 });
    assert.equal(relay.access.v2CustomServerVersion, undefined);

    // Fresh async /v2/info updates version and fires onStateChanged without blocking registration.
    capturedOpts.serverInfoUpdated?.({ version: "0.54.0", remoteSelfUpdateSupported: true });
    assert.equal(relay.access.v2CustomServerVersion, "0.54.0");
    assert.equal(stateChanges, 3);

    // Repeated ensure within 24h TTL uses in-memory cache with zero extra fetches.
    nowMs += 60 * 60 * 1_000;
    assert.equal(await relay.ensureLatestRelayV2Version(), "0.60.0");
    assert.equal(latestFetchCalls, 1);

    // After 24h TTL expires, next event-driven ensure fetches fresh latest version.
    nowMs += 24 * 60 * 60 * 1_000;
    assert.equal(await relay.ensureLatestRelayV2Version(), "0.61.0");
    assert.equal(latestFetchCalls, 2);
    assert.equal(relay.access.v2LatestVersion, "0.61.0");

    // Closing clears live server version & capability flag.
    relay.close();
    assert.equal(relay.access.v2CustomServerVersion, undefined);
    assert.equal(relay.access.v2CustomRemoteSelfUpdateSupported, undefined);
  });

  it("clears stale v2CustomServerVersion on reconnect and notifies onStateChanged for promoted migration connections", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);

    let capturedOpts: ConnectRelayV2Options | undefined;
    let stateChanges = 0;
    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      appVersion: "0.60.0",
      accessTokens: tokens,
      fetchLatestVersion: async () => "0.60.0",
      onStateChanged: () => {
        stateChanges += 1;
      },
      connectV2: (opts): RelayV2ClientHandle => {
        capturedOpts = opts;
        queueMicrotask(() => {
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
          opts.serverInfoUpdated?.({ version: "0.53.0", remoteSelfUpdateSupported: true });
        });
        return {
          close: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    await relay.beginV2Migration({
      kind: "self-hosted",
      relayUrl: "https://relay.example.com",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    relay.commitV2Migration();
    assert.equal(relay.access.v2CustomServerVersion, "0.53.0");
    assert.equal(relay.access.v2CustomRemoteSelfUpdateSupported, true);
    assert.equal(stateChanges, 0);

    assert.ok(capturedOpts);
    capturedOpts.connecting("unreachable");
    assert.equal(relay.access.v2CustomServerVersion, undefined);
    assert.equal(stateChanges, 1);
    capturedOpts.connecting("unreachable");
    assert.equal(stateChanges, 1);
    capturedOpts.registered({ hostId: capturedOpts.identity.id, heartbeatIntervalMs: 25_000 });
    assert.equal(relay.access.v2CustomServerVersion, undefined);

    capturedOpts.serverInfoUpdated?.({ version: "0.55.0", remoteSelfUpdateSupported: true });
    assert.equal(relay.access.v2CustomServerVersion, "0.55.0");
    assert.equal(stateChanges, 2);
  });

  it("never projects self-hosted fields or fetches latest.json in official Relay v2 mode", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);

    let latestFetchCalls = 0;
    let capturedOpts: ConnectRelayV2Options | undefined;
    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      appVersion: "0.60.0",
      accessTokens: tokens,
      fetchLatestVersion: async () => {
        latestFetchCalls += 1;
        return "0.60.0";
      },
      connectV2: (opts): RelayV2ClientHandle => {
        capturedOpts = opts;
        return {
          close: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
    assert.ok(capturedOpts);
    capturedOpts.registered({ hostId: capturedOpts.identity.id, heartbeatIntervalMs: 25_000 });
    capturedOpts.serverInfoUpdated?.({ version: "0.53.0", remoteSelfUpdateSupported: true });
    assert.equal(await relay.ensureLatestRelayV2Version(), undefined);
    assert.equal(latestFetchCalls, 0);
    assert.equal(relay.access.v2CustomServerVersion, undefined);
    assert.equal(relay.access.v2CustomRemoteSelfUpdateSupported, undefined);
    assert.equal(relay.access.v2LatestVersion, undefined);
  });

  it("dedups single-flight latest-version fetches and fails silently when offline", async () => {
    assert.equal(parseLatestRelayV2Version({ version: "v0.60.1" }), "0.60.1");
    assert.equal(parseLatestRelayV2Version({ version: "not-semver" }), undefined);
    assert.equal(
      await fetchLatestRelayV2Version({
        url: "http://dl.chost.dev/relay-v2/latest.json",
      }),
      undefined,
    );

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cache = new RelayV2LatestVersionCache({
      fetcher: async () => {
        calls += 1;
        await gate;
        return "0.60.0";
      },
    });
    const p1 = cache.ensure();
    const p2 = cache.ensure();
    release();
    assert.deepEqual(await Promise.all([p1, p2]), ["0.60.0", "0.60.0"]);
    assert.equal(calls, 1);

    const offlineCache = new RelayV2LatestVersionCache({
      fetcher: async () => {
        throw new Error("ENETUNREACH");
      },
    });
    assert.equal(await offlineCache.ensure(), undefined);
  });

  it("delivers /v2/info version and remoteSelfUpdateSupported through connectRelayV2", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);

    const httpSrv = createServer((req, res) => {
      if (req.url === "/v2/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            protocol: 2,
            version: "0.53.0",
            features: ["compact-link"],
            remoteSelfUpdateSupported: true,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpSrv, path: "/v2/host" });
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "challenge", nonce: "nonce-version-test" }));
      ws.once("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { hostId?: string };
        ws.send(
          JSON.stringify({
            type: "registered",
            hostId: msg.hostId ?? "host-1",
            heartbeatIntervalMs: 25_000,
          }),
        );
      });
    });
    httpSrv.listen(0, "127.0.0.1");
    await once(httpSrv, "listening");
    t.after(() => {
      wss.close();
      httpSrv.close();
    });
    const port = (httpSrv.address() as { port: number }).port;

    let observedInfo:
      { version?: string | undefined; remoteSelfUpdateSupported?: boolean | undefined } | undefined;
    const infoPromise = new Promise<void>((resolve) => {
      const handle = connectRelayV2({
        relayUrl: `http://127.0.0.1:${String(port)}`,
        identity: relayIdentity(data),
        appVersion: "0.60.0",
        enableStandby: false,
        localPort: () => 8080,
        getPskCandidates: () => ["secret"],
        connecting: () => {},
        registered: () => {},
        stopped: () => {},
        serverInfoUpdated: (info) => {
          observedInfo = info;
          resolve();
        },
      });
      t.after(() => handle.close());
    });

    await waitWithTimeout(infoPromise, 5_000, "serverInfoUpdated");
    assert.deepEqual(observedInfo, { version: "0.53.0", remoteSelfUpdateSupported: true });
  });

  it("triggers SPKI-pinned POST /v2/admin/self-update via codexhost/relayUpdateSelfHosted and preserves cached version until reconnect", async (t) => {
    const cert = readFileSync(fileURLToPath(new URL("./fixtures/relay/cert.pem", import.meta.url)));
    const key = readFileSync(fileURLToPath(new URL("./fixtures/relay/key.pem", import.meta.url)));
    const validPin = computeSpkiPin(cert);
    const wrongPin = "B".repeat(43);

    let receivedAuth: string | undefined;
    let receivedMethod: string | undefined;
    const httpsSrv = createHttpsServer({ cert, key }, (req, res) => {
      if (req.url === "/v2/admin/self-update") {
        receivedAuth = req.headers.authorization;
        receivedMethod = req.method;
        if (req.headers.authorization !== "Bearer chrv2_pin_secret") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "updating",
            currentVersion: "0.53.0",
            targetVersion: "0.60.0",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    httpsSrv.listen(0, "127.0.0.1");
    await once(httpsSrv, "listening");
    t.after(() => httpsSrv.close());
    const httpsPort = (httpsSrv.address() as { port: number }).port;
    const relayUrl = `https://127.0.0.1:${String(httpsPort)}`;

    // Wrong SPKI pin must fail TLS verification before sending the request.
    await assert.rejects(
      () =>
        triggerRelayV2RemoteSelfUpdate(relayUrl, {
          accessKey: "chrv2_pin_secret",
          pin: wrongPin,
        }),
      /SPKI pin mismatch/i,
    );

    // Non-loopback plaintext http:/ws: URLs must be rejected before sending the access key.
    for (const insecureUrl of [
      "http://relay.example.com",
      "ws://relay.example.com",
      "http://198.51.100.10:18443",
      "http://127.example.com",
    ]) {
      await assert.rejects(
        () =>
          triggerRelayV2RemoteSelfUpdate(insecureUrl, {
            accessKey: "chrv2_pin_secret",
          }),
        /unencrypted connection/i,
      );
    }

    // Loopback plaintext http:/ws: remains allowed for local testing.
    const loopbackHttpSrv = createServer((req, res) => {
      if (req.url === "/v2/admin/self-update" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "up-to-date",
            currentVersion: "0.60.0",
            targetVersion: "0.60.0",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    loopbackHttpSrv.listen(0, "127.0.0.1");
    await once(loopbackHttpSrv, "listening");
    t.after(() => loopbackHttpSrv.close());
    const loopbackPort = (loopbackHttpSrv.address() as { port: number }).port;
    const loopbackResult = await triggerRelayV2RemoteSelfUpdate(
      `ws://127.0.0.1:${String(loopbackPort)}`,
      { accessKey: "chrv2_pin_secret" },
    );
    assert.equal(loopbackResult.status, "up-to-date");

    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data);
    let capturedOpts: ConnectRelayV2Options | undefined;
    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      accessTokens: tokens,
      fetchLatestVersion: async () => "0.60.0",
      connectV2: (opts): RelayV2ClientHandle => {
        capturedOpts = opts;
        return {
          close: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
        };
      },
    });
    t.after(() => relay.close());

    relay.setEnabled(true, undefined, {
      kind: "self-hosted",
      protocol: "v2",
      relayUrl,
      accessKey: "chrv2_pin_secret",
      pin: validPin,
    });
    capturedOpts?.registered({ hostId: capturedOpts.identity.id, heartbeatIntervalMs: 25_000 });
    capturedOpts?.serverInfoUpdated?.({ version: "0.53.0", remoteSelfUpdateSupported: true });

    const rpc = new RpcRegistry();
    registerRelayRpc(rpc, tokens, relay);
    const reply = await rpc.dispatch(
      "codexhost/relayUpdateSelfHosted",
      { args: {} },
      { credential: LOCAL_CREDENTIAL, local: true },
    );

    assert.equal(receivedMethod, "POST");
    assert.equal(receivedAuth, "Bearer chrv2_pin_secret");
    assert.deepEqual(reply, {
      ok: true,
      value: {
        status: "updating",
        currentVersion: "0.53.0",
        targetVersion: "0.60.0",
      },
    });
    // Cached version stays 0.53.0 until the relay reconnects and reports the new /v2/info version.
    assert.equal(relay.access.v2CustomServerVersion, "0.53.0");
    capturedOpts?.serverInfoUpdated?.({ version: "0.60.0", remoteSelfUpdateSupported: true });
    assert.equal(relay.access.v2CustomServerVersion, "0.60.0");
  });

  it("probeV2Nodes() deduplicates in-flight probes, caches results within TTL, and bypasses cache on force: true", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);
    const tokens = new AccessTokenStore(data, "probe-ttl-token");

    const catalog: RelayV2DirectoryNode[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
    ];
    let nowMs = 100_000;
    let fetchCalls = 0;
    let probeCalls = 0;
    let hkRtt = 32;
    let releaseFirstProbe: (() => void) | undefined;
    let firstProbeGate: Promise<void> | undefined = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      probeCacheTtlMs: 60_000,
      probeNow: () => nowMs,
      fetchNodes: async () => {
        fetchCalls += 1;
        return { ok: true, nodes: catalog };
      },
      probeNode: async (url) => {
        probeCalls += 1;
        if (firstProbeGate) {
          await firstProbeGate;
        }
        return {
          reachable: true,
          rttMs: url.includes("hk-1") ? hkRtt : 120,
          accepting: true,
          activeConns: 2,
          capacity: 100,
          successCount: 2,
          totalCount: 2,
        };
      },
    });
    t.after(() => relay.close());

    // Concurrent calls share a single in-flight directory fetch & probe pass.
    const p1 = relay.probeV2Nodes();
    const p2 = relay.probeV2Nodes();
    await new Promise((r) => setTimeout(r, 15));
    firstProbeGate = undefined;
    releaseFirstProbe?.();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(fetchCalls, 1);
    assert.equal(probeCalls, 2); // 1 probe per node in the 2-node catalog
    assert.equal(res1.find((n) => n.id === "hk-1")?.rttMs, 32);
    assert.equal(res2.find((n) => n.id === "hk-1")?.rttMs, 32);

    // Subsequent call within TTL returns cached results without fetching or probing again.
    nowMs += 30_000;
    hkRtt = 18;
    const cached = await relay.probeV2Nodes();
    assert.equal(fetchCalls, 1);
    assert.equal(probeCalls, 2);
    assert.equal(cached.find((n) => n.id === "hk-1")?.rttMs, 32);

    // Explicit manual re-test (`force: true`) via RPC bypasses TTL cache.
    const rpc = new RpcRegistry();
    registerRelayRpc(rpc, tokens, relay);
    const forcedReply = await rpc.dispatch(
      "codexhost/relayProbeV2Nodes",
      { args: { force: true } },
      { credential: LOCAL_CREDENTIAL, local: true },
    );
    assert.equal(forcedReply.ok, true);
    assert.equal(fetchCalls, 2);
    assert.equal(probeCalls, 4);
    assert.equal(
      (forcedReply.ok ? (forcedReply.value as WebRelayV2Node[]) : []).find((n) => n.id === "hk-1")
        ?.rttMs,
      18,
    );

    // After TTL expires, non-force probe refreshes again.
    nowMs += 61_000;
    hkRtt = 25;
    const refreshed = await relay.probeV2Nodes();
    assert.equal(fetchCalls, 3);
    assert.equal(probeCalls, 6);
    assert.equal(refreshed.find((n) => n.id === "hk-1")?.rttMs, 25);
  });

  it("pushes pre-refreshed relayToken to promoted primary and new aux/pinned channels when migrating self-hosted -> official", async (t) => {
    const { data, cleanup } = makeTempDataDir();
    t.after(cleanup);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const trust = new RequestTrust(undefined);

    let cachedRelayToken: string | undefined;
    const primaryRefreshAuthCalls: string[] = [];
    const primaryTokenReadsDuringConnect: Array<string | undefined> = [];
    const auxTokenReadsOnConnect: Array<string | undefined> = [];
    const auxRefreshAuthCalls: string[] = [];

    const catalog: RelayV2DirectoryNode[] = [
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
    ];
    data.writeJson(V2_CATALOG_CACHE_RELATIVE_PATH, {
      version: 1,
      savedAt: Date.now(),
      nodes: catalog,
    });

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      getRelayToken: () => cachedRelayToken,
      ensureRelayToken: async () => {
        cachedRelayToken = "fresh-official-relay-token";
        return cachedRelayToken;
      },
      fetchNodes: async () => ({ ok: true, nodes: catalog }),
      probeNode: async (url) => ({
        reachable: true,
        rttMs: url.includes("ws.chost.dev") ? 15 : 60,
        accepting: true,
        activeConns: 1,
        capacity: 100,
        successCount: 2,
        totalCount: 2,
      }),
      connectV2: (opts): RelayV2ClientHandle => {
        const isPrimaryCandidate = opts.relayUrl === "https://ws.chost.dev";
        const isAuxCandidate = opts.relayUrl === "https://jp-1.n.chost.dev";
        if (isPrimaryCandidate) {
          primaryTokenReadsDuringConnect.push(opts.getRelayToken?.());
        } else if (isAuxCandidate) {
          auxTokenReadsOnConnect.push(opts.getRelayToken?.());
        }
        queueMicrotask(() => {
          opts.registered({ hostId: opts.identity.id, heartbeatIntervalMs: 25_000 });
        });
        return {
          close: () => {},
          drainForCutover: () => {},
          activeBridgeCount: () => 0,
          hasActiveTunnels: () => false,
          revokeInvalidSessions: () => {},
          refreshAuth: (token) => {
            if (isPrimaryCandidate) primaryRefreshAuthCalls.push(token);
            else if (isAuxCandidate) auxRefreshAuthCalls.push(token);
          },
        };
      },
    });
    t.after(() => relay.close());

    // Start in self-hosted Relay v2 mode.
    relay.setEnabled(true, undefined, {
      kind: "self-hosted",
      protocol: "v2",
      relayUrl: "https://relay.example.test",
    });

    await relay.beginV2Migration({ kind: "official" });
    // Before commit, service.json is still self-hosted so initial connectV2 saw undefined token.
    assert.deepEqual(primaryTokenReadsDuringConnect, [undefined]);
    assert.equal(cachedRelayToken, "fresh-official-relay-token");

    relay.commitV2Migration({ graceMs: 0 });
    assert.deepEqual(primaryRefreshAuthCalls, ["fresh-official-relay-token"]);

    // Once official mode is committed, refreshing the catalog spawns aux slots with the token.
    await relay.refreshV2Nodes(true);
    assert.deepEqual(auxTokenReadsOnConnect, ["fresh-official-relay-token"]);
    assert.deepEqual(auxRefreshAuthCalls, []);
  });
});
