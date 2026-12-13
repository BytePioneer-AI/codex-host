import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_OFFICIAL_NODE,
  filterRelayV2CandidateNodes,
  findSiblingRelayV2Nodes,
  parseRelayV2NodesPayload,
  rankRelayV2Nodes,
  type RelayV2DirectoryNode,
} from "../src/remote-relay-v2/nodes.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import { DataDir } from "../src/store.ts";
import { RequestTrust } from "../src/request-trust.ts";
import type { ConnectRelayV2Options, RelayV2ClientHandle } from "../src/remote-relay-v2/client.ts";
import { PeerRelayV2Tunnel } from "../src/peer-relay-v2-tunnel.ts";
import { completeServerHandshake } from "../src/remote-relay-v2/crypto.ts";
import { WebSocketServer } from "ws";

function makeTempDataDir(): { data: DataDir; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-relay-nodes-"));
  return {
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("Relay v2 multi-node catalog & ranking", () => {
  it("parses nodes payload, filters by tier/health, and falls back to official default", () => {
    const parsed = parseRelayV2NodesPayload({
      version: 1,
      nodes: [
        { id: "us-la-1", url: "https://ws.chost.dev/", region: "us-west", label: "US West" },
        {
          id: "hk-1",
          url: "https://hk-1.n.chost.dev",
          region: "hk",
          label: "Hong Kong",
          tier: "community",
          weight: 80,
        },
        { id: "down-1", url: "https://down.n.chost.dev", region: "eu", healthy: false },
        { id: "bad url", url: "ftp://invalid.example.com" },
      ],
    });
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], {
      id: "us-la-1",
      url: "https://ws.chost.dev",
      region: "us-west",
      label: "US West",
      tier: "official",
      weight: 100,
      healthy: true,
    });

    const officialOnly = filterRelayV2CandidateNodes(parsed, { allowCommunity: false });
    assert.deepEqual(
      officialOnly.map((n) => n.id),
      ["us-la-1"],
    );

    const withCommunity = filterRelayV2CandidateNodes(parsed, { allowCommunity: true });
    assert.deepEqual(
      withCommunity.map((n) => n.id),
      ["us-la-1", "hk-1"],
    );

    const fallback = filterRelayV2CandidateNodes([], { allowCommunity: false });
    assert.deepEqual(fallback, [DEFAULT_OFFICIAL_NODE]);
  });

  it("ranks nodes by reachability, loss-penalized latency, and official preference on ties", async () => {
    const candidates: RelayV2DirectoryNode[] = [
      { id: "us-1", url: "https://us-1.n.chost.dev", tier: "official", weight: 100, healthy: true },
      {
        id: "hk-lossy",
        url: "https://hk.n.chost.dev",
        tier: "official",
        weight: 100,
        healthy: true,
      },
      {
        id: "jp-comm",
        url: "https://jp.n.chost.dev",
        tier: "community",
        weight: 100,
        healthy: true,
      },
      {
        id: "sg-dead",
        url: "https://sg.n.chost.dev",
        tier: "official",
        weight: 100,
        healthy: true,
      },
    ];

    const ranked = await rankRelayV2Nodes(candidates, async (url) => {
      if (url.includes("us-1"))
        return { reachable: true, rttMs: 150, successCount: 2, totalCount: 2, score: 150 };
      if (url.includes("hk"))
        return { reachable: true, rttMs: 120, successCount: 1, totalCount: 2, score: 720 };
      if (url.includes("jp"))
        return { reachable: true, rttMs: 150, successCount: 2, totalCount: 2, score: 150 };
      return { reachable: false, successCount: 0, totalCount: 2, score: Number.POSITIVE_INFINITY };
    });

    assert.deepEqual(
      ranked.map((n) => n.id),
      ["us-1", "jp-comm", "hk-lossy", "sg-dead"],
    );
  });

  it("enforces strict privacy tiers when resolving failover siblings", () => {
    const catalog: RelayV2DirectoryNode[] = [
      { id: "us-1", url: "https://ws.chost.dev", tier: "official", weight: 100, healthy: true },
      { id: "eu-1", url: "https://eu-1.n.chost.dev", tier: "official", weight: 100, healthy: true },
      {
        id: "hk-c",
        url: "https://hk-c.n.chost.dev",
        tier: "community",
        weight: 100,
        healthy: true,
      },
      {
        id: "jp-down",
        url: "https://jp.n.chost.dev",
        tier: "official",
        weight: 100,
        healthy: false,
      },
    ];

    // Official node never fails over to community nodes.
    assert.deepEqual(findSiblingRelayV2Nodes("https://ws.chost.dev", catalog), [
      "https://eu-1.n.chost.dev",
    ]);

    // Community node may fail over to healthy official and community nodes.
    assert.deepEqual(findSiblingRelayV2Nodes("https://hk-c.n.chost.dev", catalog), [
      "https://ws.chost.dev",
      "https://eu-1.n.chost.dev",
    ]);

    // Private self-hosted relay never probes public directory nodes.
    assert.deepEqual(findSiblingRelayV2Nodes("https://relay.private.example", catalog), []);
  });
});

describe("RemoteRelay multi-node selection & failover", () => {
  it("picks the lowest-score node in auto mode and rotates on quotaWarning or repeated failure", async () => {
    const { data, cleanup } = makeTempDataDir();
    const server = createServer();
    const trust = new RequestTrust(undefined);
    const catalog: RelayV2DirectoryNode[] = [
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        region: "us-west",
        label: "US West",
        tier: "official",
        weight: 100,
        healthy: true,
      },
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        region: "hk",
        label: "Hong Kong",
        tier: "official",
        weight: 100,
        healthy: true,
      },
    ];
    const attempts: ConnectRelayV2Options[] = [];
    const closedUrls: string[] = [];

    const relay = new RemoteRelay(data, true, server, trust, undefined, {
      fetchNodes: async () => catalog,
      probeNode: async (url) =>
        url.includes("hk-1")
          ? { reachable: true, rttMs: 42, successCount: 2, totalCount: 2, score: 42 }
          : { reachable: true, rttMs: 165, successCount: 2, totalCount: 2, score: 165 },
      failoverCooldownMs: 0,
      failoverFailureThreshold: 2,
      connectV2: (opts): RelayV2ClientHandle => {
        attempts.push(opts);
        opts.registered({ hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", heartbeatIntervalMs: 25_000 });
        return {
          close: () => {
            closedUrls.push(opts.relayUrl);
          },
          revokeInvalidSessions: () => {},
        };
      },
    });

    try {
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(relay.state.status, "connected");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.relayUrl, "https://hk-1.n.chost.dev");
        assert.equal(relay.state.nodeId, "hk-1");
        assert.equal(relay.state.nodeLabel, "Hong Kong");
      }
      assert.deepEqual(
        relay.access.v2Nodes?.map((n) => n.id),
        ["us-1", "hk-1"],
      );

      // Simulate 90% quota_warning -> rotates to us-1 seamlessly.
      attempts[0]?.quotaWarning?.({ retryAfterMs: 60_000, reason: "monthly_quota_soft_drain" });
      assert.deepEqual(closedUrls, ["https://hk-1.n.chost.dev"]);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1]?.relayUrl, "https://ws.chost.dev");
      if (relay.state.status === "connected") {
        assert.equal(relay.state.nodeId, "us-1");
      }

      // Simulate 2 consecutive unreachable attempts -> rotates back to hk-1.
      attempts[1]?.attemptFailed?.({ consecutiveFailures: 1, reason: "unreachable" });
      assert.equal(attempts.length, 2);
      attempts[1]?.attemptFailed?.({ consecutiveFailures: 2, reason: "unreachable" });
      assert.equal(attempts.length, 3);
      assert.equal(attempts[2]?.relayUrl, "https://hk-1.n.chost.dev");

      // Pinning a specific node while already enabled switches directly to that node.
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2", nodeId: "us-1" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(attempts.length, 4);
      assert.equal(attempts[3]?.relayUrl, "https://ws.chost.dev");
      assert.equal(relay.access.v2NodeId, "us-1");
    } finally {
      relay.close();
      server.close();
      cleanup();
    }
  });
});

describe("PeerRelayV2Tunnel automatic sibling node fallback", () => {
  it("falls over to a sibling relay when the primary relay returns 4404 offline and notifies onRelayUrlChanged", async () => {
    const hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    // Primary relay always closes with 4404 host_offline.
    const primaryWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    primaryWss.on("connection", (ws) => {
      ws.close(4404, "host_offline");
    });

    // Sibling relay pairs and completes the 1-RTT E2EE handshake.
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
          appVersion: "0.43.2",
        });
        ws.send(hs.serverHelloFrame, { binary: true });
      });
    });

    await Promise.all([
      new Promise<void>((r) => primaryWss.once("listening", () => r())),
      new Promise<void>((r) => siblingWss.once("listening", () => r())),
    ]);
    const primaryAddr = primaryWss.address() as { port: number };
    const siblingAddr = siblingWss.address() as { port: number };
    const primaryUrl = `http://127.0.0.1:${primaryAddr.port}`;
    const siblingUrl = `http://127.0.0.1:${siblingAddr.port}`;
    const migratedTo: string[] = [];

    const tunnel = new PeerRelayV2Tunnel({
      relayUrl: primaryUrl,
      hostId,
      token,
      allowLoopback: true,
      handshakeTimeoutMs: 3_000,
      resolveFallbackRelayUrls: async (failed) => (failed === primaryUrl ? [siblingUrl] : []),
      onRelayUrlChanged: (next) => migratedTo.push(next),
    });

    try {
      const port = await tunnel.ensureConnected();
      assert.ok(port > 0);
      assert.equal(tunnel.currentRelayUrl, siblingUrl);
      assert.deepEqual(migratedTo, [siblingUrl]);
    } finally {
      tunnel.close();
      await Promise.all([
        new Promise<void>((r) => primaryWss.close(() => r())),
        new Promise<void>((r) => siblingWss.close(() => r())),
      ]);
    }
  });
});
