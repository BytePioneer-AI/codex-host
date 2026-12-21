import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  computeRelayV2NodeScore,
  DEFAULT_OFFICIAL_NODE,
  filterRelayV2CandidateNodes,
  findSiblingRelayV2Nodes,
  parseRelayV2NodesPayload,
  probeRelayV2Node,
  probeRelayV2Nodes,
  rankRelayV2Nodes,
  stableRelayV2NodeTieHash,
  type RelayV2DirectoryNode,
} from "../src/remote-relay-v2/nodes.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import {
  relayV2WebEntryUrl,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
} from "../src/remote-relay/settings.ts";
import { DataDir } from "../src/store.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import type { ConnectRelayV2Options, RelayV2ClientHandle } from "../src/remote-relay-v2/client.ts";
import { PeerRelayV2Tunnel } from "../src/peer-relay-v2-tunnel.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { LOCAL_CREDENTIAL } from "../src/auth.ts";
import {
  completeServerHandshake,
  createResumeOk,
  PACKET_RESUME_HELLO,
  parseResumeHello,
} from "../src/remote-relay-v2/crypto.ts";
import { WebSocketServer } from "ws";

function makeTempDataDir(): { data: DataDir; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-relay-nodes-"));
  return {
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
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
      attempts[0]?.quotaWarning?.({ retryAfterMs: 60_000, reason: "monthly_quota_draining" });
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

      // Token revocation must cover BOTH active C and draining A.
      tokens.current();
      tokens.regenerate();
      assert.equal(revokedCount, 2);
      assert.ok(events.includes("revoke:A"));
      assert.ok(events.includes("revoke:C"));

      // Explicit relay.close() must close BOTH active C and draining A.
      relay.close();
      assert.ok(events.includes("close:A"));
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

      // Recover nodes -> backed-off retry registers cleanly.
      allDraining = false;
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(relay.state.status, "connected");

      // Trigger first failover to us-1, then immediately fire quota_warning during cooldown:
      // must be deferred and execute once cooldown elapses!
      attempts[0]?.quotaWarning?.({ retryAfterMs: 1000, reason: "monthly_quota_draining" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1]?.relayUrl, "https://ws.chost.dev");

      attempts[1]?.quotaWarning?.({ retryAfterMs: 1000, reason: "monthly_quota_draining" });
      assert.equal(attempts.length, 2, "must respect cooldown immediately");
      await new Promise((r) => setTimeout(r, 85));
      assert.equal(attempts.length, 3, "deferred quota_warning must run after cooldown");
      assert.equal(attempts[2]?.relayUrl, "https://hk-1.n.chost.dev");

      // 4403 admin disabled (`stopped("banned")`) must stop relay without failover.
      attempts[2]?.stopped("banned");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(attempts.length, 3);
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
      // Self-hosted host must NEVER query official directory.
      relay.setEnabled(true, undefined, {
        kind: "self-hosted",
        protocol: "v2",
        relayUrl: "https://self.example.com",
      });
      await relay.refreshV2Nodes(true);
      assert.equal(fetchCalls, 0);
      assert.equal(relay.access.v2Nodes, undefined);

      // Disable self-hosted, switch to official -> legitimate empty directory clears stale cache.
      relay.setEnabled(false);
      relay.setEnabled(false, undefined, { kind: "official", protocol: "v2" });
      await relay.refreshV2Nodes(true);
      assert.equal(fetchCalls, 1);
      assert.equal(relay.access.v2Nodes?.length, 2);

      // Fetch failure keeps short-lived cached directory.
      directoryResult = { ok: false, nodes: [] };
      await relay.refreshV2Nodes(true);
      assert.equal(relay.access.v2Nodes?.length, 2);

      // Legitimate empty directory clears stale cache cleanly.
      directoryResult = { ok: true, nodes: [] };
      await relay.refreshV2Nodes(true);
      assert.equal(relay.access.v2Nodes, undefined);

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
      // 1) Both /healthz probes time out -> must still attempt real WS, preferring ws.chost.dev.
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.relayUrl, "https://ws.chost.dev");
      assert.equal(relay.state.status, "connected");

      // 2) Truly offline (probes time out AND real WS fails on both nodes): tries us-1, fails over
      //    to hk-1 once, then backs off cleanly without hot-looping.
      relay.setEnabled(false);
      attempts.length = 0;
      wsMode = "all-fail";
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(
        attempts.map((a) => a.relayUrl),
        ["https://ws.chost.dev", "https://hk-1.n.chost.dev"],
      );
      assert.deepEqual(relay.state, {
        status: "connecting",
        protocol: "v2",
        reason: "unreachable",
      });

      // 3) Explicitly healthy:false catalog must NEVER connect or invent ws.chost.dev.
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
    let closedCount = 0;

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
            closedCount += 1;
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
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(relay.state.status, "connected");

      // Another manual Re-test when us-1 is now faster MUST NOT disturb the active hk-1 connection!
      probeMode = "us-fast";
      await relay.probeV2Nodes();
      assert.equal(attempts.length, 1);
      assert.equal(closedCount, 0);
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://hk-1.n.chost.dev");
      }
    } finally {
      relay.close();
      server.close();
      cleanup();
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
});
