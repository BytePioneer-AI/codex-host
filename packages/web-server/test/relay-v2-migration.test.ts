import assert from "node:assert/strict";
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { deriveId } from "@codexhost/remote-relay/protocol";
import * as c from "@codexhost/shared-contracts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { LOCAL_CREDENTIAL } from "../src/auth.ts";
import { readServiceOptions } from "../src/background-service.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore, parsePeerUrl } from "../src/peer-host-store.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { servePeerPairing } from "../src/peer-pairing-http.ts";
import { collectPeerShareOrigins, resolvePeerSelfOrigin } from "../src/peer-pairing.ts";
import { buildRelayV2RegisterSignBytes } from "../src/remote-relay-v2/client.ts";
import { formatRelayV2AccessUrl } from "../src/remote-relay-v2/links.ts";
import { relayIdentity } from "../src/remote-relay/identity.ts";
import { registerRelayRpc } from "../src/remote-relay/rpc.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { until } from "./support/relay.ts";

const localAuth = { credential: LOCAL_CREDENTIAL, local: true, release() {} };

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function makeTempDir(t: TestContext, prefix: string): DataDir {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new DataDir(dir);
}

async function startMockRelayV2(
  t: TestContext,
  options: { accessKey?: string; rejectAll?: boolean } = {},
) {
  const hosts = new Map<string, WebSocket>();
  const pendingPairs = new Map<string, { hostId: string; clientWs: WebSocket }>();
  const server = createServer((_req, res) => res.writeHead(404).end("not found"));
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on("upgrade", (req, socket, head) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/v2/host") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const nonce = randomBytes(32).toString("base64url");
        ws.send(JSON.stringify({ type: "challenge", nonce }));
        let registeredHostId: string | undefined;
        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(rawToBuffer(data).toString("utf8")) as Record<string, unknown>;
          if (msg.type !== "register") return;
          if (options.rejectAll) {
            ws.close(4401, "rejected");
            return;
          }
          const hostId = String(msg.hostId ?? "");
          const publicKeyRaw = Buffer.from(String(msg.publicKey ?? ""), "base64url");
          const signature = Buffer.from(String(msg.signature ?? ""), "base64url");
          const accessKey = typeof msg.accessKey === "string" ? msg.accessKey : undefined;
          if (options.accessKey && accessKey !== options.accessKey) {
            ws.close(4401, "invalid accessKey");
            return;
          }
          if (publicKeyRaw.length !== 32 || deriveId(publicKeyRaw) !== hostId) {
            ws.close(4401, "invalid hostId");
            return;
          }
          const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
          const pubKey = createPublicKey({
            key: Buffer.concat([spkiPrefix, publicKeyRaw]),
            format: "der",
            type: "spki",
          });
          if (!verify(null, buildRelayV2RegisterSignBytes(hostId, nonce), pubKey, signature)) {
            ws.close(4401, "invalid signature");
            return;
          }
          hosts.get(hostId)?.close(4409, "replaced");
          registeredHostId = hostId;
          hosts.set(hostId, ws);
          ws.send(JSON.stringify({ type: "registered", hostId, heartbeatIntervalMs: 25_000 }));
        });
        ws.on("close", () => {
          if (registeredHostId && hosts.get(registeredHostId) === ws) {
            hosts.delete(registeredHostId);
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
          clientWs.close(4404, "host offline");
          return;
        }
        const pairToken = randomBytes(16).toString("base64url");
        pendingPairs.set(pairToken, { hostId, clientWs });
        clientWs.once("close", () => pendingPairs.delete(pairToken));
        hostWs.send(JSON.stringify({ type: "incoming", pairToken }));
      });
      return;
    }

    const acceptMatch = /^\/v2\/accept\/([a-z2-7]{26})\/([^/]+)$/.exec(pathname);
    if (acceptMatch) {
      const hostId = acceptMatch[1]!;
      const pairToken = decodeURIComponent(acceptMatch[2]!);
      wss.handleUpgrade(req, socket, head, (hostAcceptWs) => {
        const pair = pendingPairs.get(pairToken);
        if (!pair || pair.hostId !== hostId) {
          hostAcceptWs.close(4404, "pair missing");
          return;
        }
        pendingPairs.delete(pairToken);
        const { clientWs } = pair;
        if (clientWs.readyState !== WebSocket.OPEN) {
          hostAcceptWs.close(1001, "client gone");
          return;
        }
        clientWs.send(JSON.stringify({ type: "paired" }));
        const pipe = (from: WebSocket, to: WebSocket) => {
          from.on("message", (data, isBinary) => {
            if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
          });
          from.on("close", (code) => {
            if (to.readyState === WebSocket.OPEN) {
              to.close(
                code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000,
              );
            }
          });
        };
        pipe(clientWs, hostAcceptWs);
        pipe(hostAcceptWs, clientWs);
      });
      return;
    }
    socket.destroy();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
  });
  return { port, baseUrl: `http://127.0.0.1:${port}`, hosts };
}

interface MigrationTestNode {
  name: string;
  nodeId: string;
  data: DataDir;
  tokens: AccessTokenStore;
  token: string;
  origin: string;
  port: number;
  server: Server;
  rpc: RpcRegistry;
  events: EventHub;
  relay: RemoteRelay;
  manager: PeerHostManager;
  store: PeerHostStore;
  v1Disconnected: boolean;
  setVersion(next: string): void;
  setRelayV2Capable(capable: boolean): void;
}

async function createMigrationTestNode(
  t: TestContext,
  options: {
    name: string;
    nodeId: string;
    relayV2BaseUrl: string;
    version?: string;
    relayV2Capable?: boolean;
    startOnV1?: boolean;
    v1Hostname?: string;
    onSelfUpdate?: () => { version: string; enableRelayV2: boolean };
  },
): Promise<MigrationTestNode> {
  const data = makeTempDir(t, `codexhost-mig-${options.name}-`);
  const tokens = new AccessTokenStore(data);
  const token = tokens.current().secret;
  const rpc = new RpcRegistry();
  const events = new EventHub();
  const workspaces = new Workspaces(data, data.path("workspace"), true);
  let currentVersion = options.version ?? "0.42.0";
  let currentRelayV2Capable = options.relayV2Capable !== false;
  let currentEpoch = randomUUID();
  let port = 0;
  let v1Disconnected = false;
  const eventStreams = new Set<{ end(): void }>();

  const readUrls = (): c.WebNetworkAccessUrl[] => {
    const urls: c.WebNetworkAccessUrl[] = [];
    if (relay.state.status === "connected") {
      urls.push({ kind: "relay", url: relay.state.url });
    }
    return urls;
  };

  let manager!: PeerHostManager;
  let relay!: RemoteRelay;

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${token}`) {
        res
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (url.pathname === "/api/peer/v1/peers" && req.method === "POST") {
        await servePeerPairing(req, res, manager, "peers");
        return;
      }
      if (url.pathname === "/api/peer/v1/update") {
        if (req.method === "POST") {
          if (!options.onSelfUpdate) {
            res
              .writeHead(404, { "content-type": "application/json" })
              .end(JSON.stringify({ error: "not found" }));
            return;
          }
          const upgraded = options.onSelfUpdate();
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              outcome: "started",
              currentVersion,
              targetVersion: upgraded.version,
              installation: "npm",
              status: {
                version: upgraded.version,
                installation: "npm",
                phase: "downloading",
                updatedAt: Math.floor(Date.now() / 1000),
                error: null,
              },
            }),
          );
          setTimeout(() => {
            currentVersion = upgraded.version;
            currentRelayV2Capable = upgraded.enableRelayV2;
            currentEpoch = randomUUID();
            for (const stream of [...eventStreams]) stream.end();
          }, 80);
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              currentVersion,
              status: {
                version: currentVersion,
                installation: "npm",
                phase: "succeeded",
                updatedAt: Math.floor(Date.now() / 1000),
                error: null,
              },
            }),
          );
          return;
        }
      }
      if (url.pathname.startsWith("/api/peer/v1/")) {
        const result = await peerEndpoint(
          req.method ?? "GET",
          url,
          {},
          workspaces,
          rpc,
          currentEpoch,
          currentVersion,
          {
            peerPairing: true,
            selfUpdate: Boolean(options.onSelfUpdate),
            relayV2: currentRelayV2Capable,
            nodeId: options.nodeId,
            peerNodes: manager.peerNodes(),
            getShareOrigins: async () =>
              collectPeerShareOrigins(readUrls(), { allowLoopback: true }).slice(0, 16),
          },
        );
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      if (url.pathname === "/api/ch/v1/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "application/x-ndjson",
          "cache-control": "no-store",
        });
        res.write(
          `${JSON.stringify({
            type: "hello",
            version: 1,
            cursor: { epoch: currentEpoch, sequence: 1 },
            reset: false,
          })}\n`,
        );
        eventStreams.add(res);
        req.on("close", () => eventStreams.delete(res));
        return;
      }
      if (url.pathname === "/api/codexhost/relay/migrateToV2" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks).toString("utf8");
        const reply = await rpc.handleHttp(body, localAuth, undefined, true);
        res.writeHead(200, { "content-type": "application/json" }).end(reply);
        return;
      }
      res.writeHead(404).end("not found");
    })().catch((error: unknown) => {
      if (!res.headersSent) {
        res
          .writeHead(500, { "content-type": "application/json" })
          .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const trust = new RequestTrust(undefined);

  relay = new RemoteRelay(
    data,
    true,
    server,
    trust,
    (connectOpts) => {
      // Simulate an immediate connected v1 relay for deterministic migration tests.
      queueMicrotask(() => {
        connectOpts.connecting();
        const v1Host = options.v1Hostname ?? `${options.name}.r.chost.dev`;
        relay.state = {
          status: "connected",
          url: `https://${v1Host}/`,
          certificate: { issuing: false, expiresAt: "2027-01-01T00:00:00.000Z" },
        };
      });
      return () => {
        v1Disconnected = true;
      };
    },
    {
      localPort: () => port,
      appVersion: currentVersion,
      peerId: options.nodeId,
      accessTokens: tokens,
    },
  );

  // Save default self-hosted v2 URL so official/default migration points at local mock Relay v2 in tests.
  data.writeJson(
    "service.json",
    {
      host: "127.0.0.1",
      port,
      relayEnabled: options.startOnV1 === true,
      relayKind: "self-hosted",
      relayHost: "relay.local.test",
      relayProtocol: "v1",
      relayV2Url: options.relayV2BaseUrl,
      relayV2WebEntryUrl: options.relayV2BaseUrl,
      relayRegistrations: {},
    },
    { mode: 0o600 },
  );
  if (options.startOnV1) {
    relay.start();
    await until(() => relay.state.status === "connected");
  }

  const store = new PeerHostStore(data);
  manager = new PeerHostManager(
    store,
    async () => [...readUrls().map((u) => u.url), origin],
    events,
    {
      allowLoopback: true,
      localNodeId: options.nodeId,
      localVersion: currentVersion,
      upgradePoll: { intervalMs: 40, timeoutMs: 5_000, terminalClearMs: 0 },
      resolveSelfShare: async (preferredOrigin) => {
        const self = resolvePeerSelfOrigin(readUrls(), preferredOrigin, origin, {
          allowLoopback: true,
        });
        if ("error" in self) return self;
        return { origin: self.origin, token, name: options.name, relayV2: self.relayV2 };
      },
    },
  );
  manager.register(rpc, { localHostname: options.name });
  registerRelayRpc(rpc, tokens, relay, {
    migrationOptions: {
      localName: options.name,
      upgradePollIntervalMs: 40,
      upgradeWaitTimeoutMs: 5_000,
    },
  });

  t.after(() => {
    manager.close();
    relay.close();
    for (const stream of [...eventStreams]) stream.end();
    server.close();
  });

  return {
    name: options.name,
    nodeId: options.nodeId,
    data,
    tokens,
    token,
    origin,
    port,
    server,
    rpc,
    events,
    relay,
    manager,
    store,
    get v1Disconnected() {
      return v1Disconnected;
    },
    setVersion(next: string) {
      currentVersion = next;
    },
    setRelayV2Capable(capable: boolean) {
      currentRelayV2Capable = capable;
    },
  };
}

it("keeps v1 active during beginV2Migration overlap, commits cleanly, and rolls back on failure without interrupting v1", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const failingServer = await startMockRelayV2(t, { rejectAll: true });

  const node = await createMigrationTestNode(t, {
    name: "dual-active",
    nodeId: "node-dual",
    relayV2BaseUrl: relayServer.baseUrl,
    startOnV1: true,
  });

  assert.equal(node.relay.state.status, "connected");
  assert.equal(node.relay.state.protocol, undefined);
  assert.equal(node.v1Disconnected, false);

  // 1) Failed v2 connection rolls back cleanly while v1 stays 100% live and service.json stays on v1.
  await assert.rejects(
    node.relay.beginV2Migration({
      kind: "self-hosted",
      relayUrl: failingServer.baseUrl,
      timeoutMs: 3_000,
    }),
  );
  assert.equal(node.relay.dualActive, false);
  assert.equal(node.v1Disconnected, false);
  assert.equal(node.relay.state.status, "connected");
  assert.equal(readServiceOptions(node.data).relayProtocol, "v1");

  // 2) Successful beginV2Migration keeps v1 alive while v2 connects in parallel.
  const staged = await node.relay.beginV2Migration({
    kind: "self-hosted",
    relayUrl: relayServer.baseUrl,
    webEntryUrl: relayServer.baseUrl,
  });
  assert.equal(staged.alreadyV2, false);
  assert.equal(node.relay.dualActive, true);
  assert.equal(node.v1Disconnected, false);
  assert.equal(node.relay.state.status, "connected");
  assert.equal(node.relay.state.protocol, undefined); // v1 still primary during overlap
  assert.equal(node.relay.pendingV2State?.status, "connected");
  assert.ok(staged.url.includes("#v=2&"));
  assert.equal(staged.hostId, relayIdentity(node.data).id);
  const pairLink = node.relay.migrationPairingUrl(node.token);
  assert.ok(pairLink?.includes(`key=${encodeURIComponent(node.token)}`));

  // 3) Explicit abortV2Migration closes v2 while keeping v1 running.
  node.relay.abortV2Migration();
  assert.equal(node.relay.dualActive, false);
  assert.equal(node.v1Disconnected, false);
  await until(() => !relayServer.hosts.has(staged.hostId));

  // 4) Begin again and commit -> persists service.json as v2, promotes state, and stops v1.
  const staged2 = await node.relay.beginV2Migration({
    kind: "self-hosted",
    relayUrl: relayServer.baseUrl,
    webEntryUrl: relayServer.baseUrl,
  });
  assert.equal(node.relay.dualActive, true);
  const committed = node.relay.commitV2Migration({ graceMs: 0 });
  assert.equal(committed.status, "connected");
  assert.equal(committed.protocol, "v2");
  assert.equal(committed.hostId, staged2.hostId);
  assert.equal(node.relay.dualActive, false);
  assert.equal(node.v1Disconnected, true);
  assert.equal(readServiceOptions(node.data).relayProtocol, "v2");
  assert.equal(readServiceOptions(node.data).relayEnabled, true);
});

it("advertises secret-free Relay v2 shareOrigins, stays backward-compatible for older peers, and supports SyncMesh v2", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const hostId = "a".repeat(26);
  const v2WithSecret = `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}&key=super-secret-token`;
  const collected = collectPeerShareOrigins([
    { kind: "relay", url: v2WithSecret },
    { kind: "lan", url: "http://192.168.1.20:4400/?token=ignored" },
  ]);
  assert.equal(collected.length, 2);
  assert.equal(collected[0]?.kind, "relay");
  assert.equal(collected[0]?.origin.includes("super-secret-token"), false);
  assert.equal(collected[0]?.origin.includes("key="), false);
  assert.deepEqual(collected[0]?.relayV2, {
    relayUrl: "https://ws.chost.dev",
    hostId,
    trustDomain: "official",
  });
  assert.deepEqual(collected[1], { kind: "lan", origin: "http://192.168.1.20:4400" });

  // Older peers parse shareOrigins with the legacy bare-origin filter and gracefully drop only the v2 entry.
  const olderPeerFiltered = collected.filter(({ origin }) => {
    try {
      return parsePeerUrl(origin).origin === origin;
    } catch {
      return false;
    }
  });
  assert.deepEqual(olderPeerFiltered, [{ kind: "lan", origin: "http://192.168.1.20:4400" }]);

  // Pure-v2 SyncMesh: Node A pairs with Node B (v2) and Node C (HTTP/v2), then syncMesh introduces B <-> C over Relay v2!
  const nodeA = await createMigrationTestNode(t, {
    name: "host-a",
    nodeId: "node-a",
    relayV2BaseUrl: relayServer.baseUrl,
  });
  const nodeB = await createMigrationTestNode(t, {
    name: "host-b",
    nodeId: "node-b",
    relayV2BaseUrl: relayServer.baseUrl,
  });
  const nodeC = await createMigrationTestNode(t, {
    name: "host-c",
    nodeId: "node-c",
    relayV2BaseUrl: relayServer.baseUrl,
  });
  const legacyPeer = await createMigrationTestNode(t, {
    name: "host-legacy",
    nodeId: "node-legacy",
    relayV2BaseUrl: relayServer.baseUrl,
    relayV2Capable: false,
  });

  // Enable Relay v2 on Node A and Node B.
  for (const node of [nodeA, nodeB]) {
    node.relay.setEnabled(true, undefined, {
      protocol: "v2",
      kind: "self-hosted",
      relayUrl: relayServer.baseUrl,
      webEntryUrl: relayServer.baseUrl,
    });
    await until(
      () => node.relay.state.status === "connected" && node.relay.state.protocol === "v2",
    );
  }

  const nodeBV2Link = formatRelayV2AccessUrl({
    webEntryUrl: relayServer.baseUrl,
    relayUrl: relayServer.baseUrl,
    hostId: relayIdentity(nodeB.data).id,
    key: nodeB.token,
  });

  // Hub A adds pure-v2 Node B, Node C, and legacyPeer.
  const addedB = await nodeA.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { connectionUrl: nodeBV2Link, name: "Host B" } },
    localAuth,
  );
  assert.equal(addedB.ok, true);
  const addedC = await nodeA.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: nodeC.origin, token: nodeC.token, name: "Host C" } },
    localAuth,
  );
  assert.equal(addedC.ok, true);
  const addedLegacy = await nodeA.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: legacyPeer.origin, token: legacyPeer.token, name: "Legacy Host" } },
    localAuth,
  );
  assert.equal(addedLegacy.ok, true);

  await until(
    () => nodeA.manager.enabledPeerClients().every((client) => client.state === "connected"),
    5_000,
  );

  // SyncMesh from pure-v2 Hub A introduces A (v2) and B (v2) to C, while gracefully skipping legacyPeer for v2!
  const meshDispatch = await nodeA.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.syncMesh,
    { args: { includeSelf: true, includeMesh: true } },
    localAuth,
  );
  assert.equal(meshDispatch.ok, true);
  const report = c.remotePeerPairingReportSchema.parse(meshDispatch.value);

  const cPeerId = (addedC.value as { peer: c.RemotePeerSummary }).peer.peerId;
  const bPeerId = (addedB.value as { peer: c.RemotePeerSummary }).peer.peerId;
  const legacyPeerId = (addedLegacy.value as { peer: c.RemotePeerSummary }).peer.peerId;

  const aToC = report.results.find(
    (r) => r.targetPeerId === cPeerId && r.introducedHost === "local",
  );
  const bToC = report.results.find(
    (r) => r.targetPeerId === cPeerId && r.introducedHost === bPeerId,
  );
  const aToLegacy = report.results.find(
    (r) => r.targetPeerId === legacyPeerId && r.introducedHost === "local",
  );
  assert.equal(aToC?.status, "added");
  assert.equal(bToC?.status, "added");
  assert.equal(aToLegacy?.status, "skipped");
  assert.match(aToLegacy?.error ?? "", /Relay v2/u);

  // Node C now stores both Node A and Node B as verified relay-v2 peers!
  const nodeCPeers = nodeC.store.load();
  assert.equal(nodeCPeers.filter((r) => r.transportKind === "relay-v2").length, 2);
});

it("orchestrates codexhost/relay/migrateToV2 across online-v2-ready, online-needs-upgrade, and offline-skipped peers", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const hub = await createMigrationTestNode(t, {
    name: "hub-a",
    nodeId: "node-hub",
    relayV2BaseUrl: relayServer.baseUrl,
    startOnV1: true,
    v1Hostname: "hub-a.r.chost.dev",
  });
  const peerReady = await createMigrationTestNode(t, {
    name: "peer-ready",
    nodeId: "node-ready",
    relayV2BaseUrl: relayServer.baseUrl,
    startOnV1: true,
    v1Hostname: "peer-ready.r.chost.dev",
  });
  const peerOutdated = await createMigrationTestNode(t, {
    name: "peer-old",
    nodeId: "node-old",
    relayV2BaseUrl: relayServer.baseUrl,
    version: "0.39.0",
    relayV2Capable: false,
    onSelfUpdate: () => ({ version: "0.42.0", enableRelayV2: true }),
  });

  // Hub pairs with peerReady, peerOutdated, and an unreachable offline peer.
  const addedReady = await hub.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: peerReady.origin, token: peerReady.token, name: "Mac Studio" } },
    localAuth,
  );
  assert.equal(addedReady.ok, true);
  const addedOutdated = await hub.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: peerOutdated.origin, token: peerOutdated.token, name: "Build Box" } },
    localAuth,
  );
  assert.equal(addedOutdated.ok, true);

  // peerReady is also paired back to Hub A over HTTP (simulating pre-migration bidirectional pairing).
  const backPaired = await peerReady.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: hub.origin, token: hub.token, name: "Hub Primary", color: "purple" } },
    localAuth,
  );
  assert.equal(backPaired.ok, true);
  const originalBackPeerId = (backPaired.value as { peer: c.RemotePeerSummary }).peer.peerId;

  // Add an offline peer (starts online so add succeeds, then shuts down to become offline).
  const tempPeer = await createMigrationTestNode(t, {
    name: "offline-box",
    nodeId: "node-offline",
    relayV2BaseUrl: relayServer.baseUrl,
  });
  const addedOffline = await hub.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: tempPeer.origin, token: tempPeer.token, name: "Dormant Laptop" } },
    localAuth,
  );
  assert.equal(addedOffline.ok, true);
  const offlinePeerId = (addedOffline.value as { peer: c.RemotePeerSummary }).peer.peerId;
  // Wait for online peers to connect, then refresh manifest on peerReady so pairedBack is visible.
  await until(
    () =>
      hub.manager
        .enabledPeerClients()
        .filter((cl) => cl.record.peerId !== offlinePeerId)
        .every((cl) => cl.state === "connected" && cl.manifest?.nodeId !== undefined) &&
      peerReady.manager.enabledPeerClients().every((cl) => cl.state === "connected"),
    5_000,
  );
  const readyClient = hub.manager
    .enabledPeerClients()
    .find((cl) => cl.record.name === "Mac Studio")!;
  await readyClient.probe();
  assert.equal(readyClient.summary().pairedBack, true);
  // Take tempPeer offline and force probe so hub marks it offline.
  tempPeer.server.close();
  const offlineClient = hub.manager
    .enabledPeerClients()
    .find((cl) => cl.record.peerId === offlinePeerId)!;
  await offlineClient.probe().catch(() => undefined);
  assert.equal(offlineClient.isHttpReady, false);

  // Step 1: Dry-run inspection classifies all three peers accurately without touching local v1.
  const dryRunDispatch = await hub.rpc.dispatch(
    c.RELAY_MIGRATE_TO_V2_METHOD,
    { args: { dryRun: true } },
    localAuth,
  );
  assert.equal(dryRunDispatch.ok, true);
  const dryRun = c.relayMigrateToV2ResultSchema.parse(dryRunDispatch.value);
  assert.equal(dryRun.status, "inspected");
  assert.equal(
    dryRun.inspectedPeers.find((p) => p.name === "Mac Studio")?.readiness,
    "online-v2-ready",
  );
  assert.equal(
    dryRun.inspectedPeers.find((p) => p.name === "Build Box")?.readiness,
    "online-needs-upgrade",
  );
  assert.equal(
    dryRun.inspectedPeers.find((p) => p.name === "Dormant Laptop")?.readiness,
    "offline-skipped",
  );
  assert.equal(hub.v1Disconnected, false);

  // Track emitted progress & v2Ready events!
  const emittedPhases: string[] = [];
  let emittedV2Ready: c.RelayV2ReadyEvent | undefined;
  const origEmit = hub.events.emit.bind(hub.events);
  hub.events.emit = (event: string, payload?: unknown) => {
    if (event === c.RELAY_MIGRATION_PROGRESS_EVENT && payload && typeof payload === "object") {
      emittedPhases.push(String((payload as { phase?: unknown }).phase));
    }
    if (event === c.RELAY_V2_READY_EVENT) {
      emittedV2Ready = c.relayV2ReadyEventSchema.parse(payload);
    }
    origEmit(event, payload);
  };

  // Step 2-5: Run live migration with upgradePeers: true and v1GraceMs: 0.
  const liveDispatch = await hub.rpc.dispatch(
    c.RELAY_MIGRATE_TO_V2_METHOD,
    {
      args: {
        upgradePeers: true,
        switchRemotePeers: true,
        kind: "self-hosted",
        relayUrl: relayServer.baseUrl,
        webEntryUrl: relayServer.baseUrl,
        v1GraceMs: 0,
      },
    },
    localAuth,
  );
  assert.equal(liveDispatch.ok, true);
  const live = c.relayMigrateToV2ResultSchema.parse(liveDispatch.value);
  assert.equal(live.status, "partial"); // 1 offline peer skipped
  assert.ok(live.localV2Url?.includes("#v=2&"));
  assert.ok(live.localV2Url?.includes(`key=${encodeURIComponent(hub.token)}`));
  assert.equal(live.failedPeers.length, 0);
  assert.equal(live.upgradedPeers.length, 1);
  assert.equal(live.upgradedPeers[0]?.name, "Build Box");
  assert.equal(live.upgradedPeers[0]?.updatedVersion, "0.42.0");
  assert.equal(live.skippedOfflinePeers.length, 1);
  assert.equal(live.skippedOfflinePeers[0]?.name, "Dormant Laptop");
  assert.ok(live.migratedPeers.some((p) => p.name === "Mac Studio" && p.peerToLocalMigrated));
  assert.ok(live.migratedPeers.some((p) => p.name === "Build Box"));

  // Verify local Hub committed to Relay v2 and shut down v1.
  assert.equal(hub.relay.state.status, "connected");
  assert.equal(hub.relay.state.protocol, "v2");
  assert.equal(hub.v1Disconnected, true);
  assert.equal(readServiceOptions(hub.data).relayProtocol, "v2");

  // Verify peerReady upgraded its record for Hub A IN-PLACE (preserving peerId, name, color!) to relay-v2!
  const updatedBackRecord = peerReady.store.load().find((r) => r.peerId === originalBackPeerId);
  assert.ok(updatedBackRecord);
  assert.equal(updatedBackRecord.name, "Hub Primary");
  assert.equal(updatedBackRecord.color, "purple");
  assert.equal(updatedBackRecord.transportKind, "relay-v2");
  assert.equal(updatedBackRecord.relayV2?.hostId, relayIdentity(hub.data).id);

  // Verify offline peer's saved config on Hub was NOT broken!
  const keptOffline = hub.store.load().find((r) => r.peerId === offlinePeerId);
  assert.equal(keptOffline?.origin, tempPeer.origin);
  assert.equal(keptOffline?.token, tempPeer.token);
  assert.equal(keptOffline?.enabled, true);

  // Verify progress stepper & v2Ready broadcast events fired!
  assert.ok(emittedPhases.includes("inspecting"));
  assert.ok(emittedPhases.includes("upgrading-peers"));
  assert.ok(emittedPhases.includes("establishing-v2"));
  assert.ok(emittedPhases.includes("verifying-and-committing"));
  assert.ok(emittedPhases.includes("completed"));
  assert.equal(emittedV2Ready?.hostId, relayIdentity(hub.data).id);
});

it("switches eligible online v1 peer to v2 and rolls back cleanly when local v2 fails", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const failingRelay = await startMockRelayV2(t, { rejectAll: true });

  const hub = await createMigrationTestNode(t, {
    name: "hub-switch",
    nodeId: "node-hub-switch",
    relayV2BaseUrl: relayServer.baseUrl,
    startOnV1: true,
  });
  const remoteV1Peer = await createMigrationTestNode(t, {
    name: "remote-v1",
    nodeId: "node-remote-v1",
    relayV2BaseUrl: relayServer.baseUrl,
    startOnV1: true,
  });
  // Advertise remoteV1Peer's HTTP origin as a legacy v1 relay shareOrigin so hub detects it as legacy v1.
  remoteV1Peer.relay.state = {
    status: "connected",
    url: `${remoteV1Peer.origin}/`,
    certificate: { issuing: false, expiresAt: "2027-01-01T00:00:00.000Z" },
  };
  // Configure remoteV1Peer's default official/self-hosted migration target to use the mock Relay v2.
  const added = await hub.rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: remoteV1Peer.origin, token: remoteV1Peer.token, name: "Office Mac" } },
    localAuth,
  );
  assert.equal(added.ok, true);
  const originalPeerId = (added.value as { peer: c.RemotePeerSummary }).peer.peerId;
  await until(
    () => hub.manager.enabledPeerClients().every((cl) => cl.state === "connected"),
    5_000,
  );

  // 1) Rollback when local v2 fails: hub stays on v1 and peer record stays untouched.
  const rolledBackDispatch = await hub.rpc.dispatch(
    c.RELAY_MIGRATE_TO_V2_METHOD,
    {
      args: {
        kind: "self-hosted",
        relayUrl: failingRelay.baseUrl,
        v1GraceMs: 0,
      },
    },
    localAuth,
  );
  assert.equal(rolledBackDispatch.ok, true);
  const rolledBack = c.relayMigrateToV2ResultSchema.parse(rolledBackDispatch.value);
  assert.equal(rolledBack.status, "rolled-back");
  assert.equal(hub.v1Disconnected, false);
  assert.equal(
    hub.store.load().find((r) => r.peerId === originalPeerId)?.origin,
    remoteV1Peer.origin,
  );

  // 2) Switch remoteV1Peer to v2 first via its self-hosted relayV2, then migrate Hub -> pulls remote v2 & verifies tunnel!
  remoteV1Peer.relay.setEnabled(false);
  remoteV1Peer.relay.setEnabled(true, undefined, {
    protocol: "v2",
    kind: "self-hosted",
    relayUrl: relayServer.baseUrl,
    webEntryUrl: relayServer.baseUrl,
  });
  await until(
    () =>
      remoteV1Peer.relay.state.status === "connected" && remoteV1Peer.relay.state.protocol === "v2",
  );
  // Keep peer's old record origin pointing at v1 URL while manifest advertises both or v2 shareOrigin.
  // Re-probe to pick up remoteV1Peer's advertised Relay v2 shareOrigin while record still uses legacy HTTP.
  const client = hub.manager
    .enabledPeerClients()
    .find((cl) => cl.record.peerId === originalPeerId)!;
  await client.probe();
  // Simulate legacy v1 hostname match on record origin via shareOrigins check:
  client.manifest!.shareOrigins = [
    ...(client.manifest?.shareOrigins ?? []),
    { kind: "relay", origin: remoteV1Peer.origin },
  ];

  const migratedDispatch = await hub.rpc.dispatch(
    c.RELAY_MIGRATE_TO_V2_METHOD,
    {
      args: {
        kind: "self-hosted",
        relayUrl: relayServer.baseUrl,
        webEntryUrl: relayServer.baseUrl,
        switchRemotePeers: true,
        v1GraceMs: 0,
      },
    },
    localAuth,
  );
  assert.equal(migratedDispatch.ok, true);
  const migrated = c.relayMigrateToV2ResultSchema.parse(migratedDispatch.value);
  assert.equal(migrated.status, "migrated");
  assert.equal(migrated.migratedPeers.length, 1);
  assert.equal(migrated.migratedPeers[0]?.localToPeerMigrated, true);

  // Hub upgraded its saved record for Office Mac IN-PLACE to relay-v2!
  const switchedRecord = hub.store.load().find((r) => r.peerId === originalPeerId);
  assert.equal(switchedRecord?.transportKind, "relay-v2");
  assert.equal(switchedRecord?.name, "Office Mac");
  assert.equal(switchedRecord?.relayV2?.hostId, relayIdentity(remoteV1Peer.data).id);
});
