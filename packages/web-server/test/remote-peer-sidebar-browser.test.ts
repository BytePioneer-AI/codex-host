import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { remotePeerHostId } from "@codexhost/shared-contracts";
import {
  SIDEBAR_BROWSER_PATH,
  SIDEBAR_BROWSER_SESSION_PARAM,
  SIDEBAR_BROWSER_TAB_PARAM,
  encodeSidebarBrowserFrameHeader,
  parseSidebarBrowserHostMessage,
  parseSidebarBrowserUnavailableMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import {
  PEER_SIDEBAR_BROWSER_PATH,
  PeerSidebarBrowserServer,
  isPeerSidebarBrowserEnabled,
  scopePeerSidebarBrowserTabKey,
} from "../src/peer-sidebar-browser-server.ts";
import {
  RemotePeerSidebarBrowser,
  type PeerSidebarBrowserEndpoint,
} from "../src/remote-peer-sidebar-browser.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

async function listenHttp(server: HttpServer, host = "127.0.0.1"): Promise<number> {
  server.listen(0, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

function openRawWsUpgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status?: number; ws?: WebSocket; events?: ReturnType<typeof collectWsEvents> }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const events = collectWsEvents(ws);
    ws.once("open", () => resolve({ ws, events }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      resolve({ status: res.statusCode });
    });
    ws.once("error", () => {
      /* unexpected-response resolves first on HTTP rejection. */
    });
  });
}

function collectWsEvents(ws: WebSocket) {
  const texts: unknown[] = [];
  const binaries: Buffer[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;
  let closeCode: number | undefined;
  let closeReason = "";
  const wake = () => {
    for (const fn of waiters.splice(0)) fn();
  };
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      binaries.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    } else {
      texts.push(JSON.parse(String(data)));
    }
    wake();
  });
  ws.once("close", (code, reason) => {
    closed = true;
    closeCode = code;
    closeReason = reason.toString("utf8");
    wake();
  });
  const waitFor = async (predicate: () => boolean, timeoutMs = 4_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for WebSocket event");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  return {
    texts,
    binaries,
    get closed() {
      return closed;
    },
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
    waitFor,
  };
}

it("advertises sidebarBrowser: 1 in peer manifest only when enabled", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-manifest-sb-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(dir), dir, false);
  const rpc = new RpcRegistry();

  const enabledManifest = await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    workspaces,
    rpc,
    "epoch-1",
    "1.0.0",
    { sidebarBrowser: true },
  );
  assert.equal(
    (enabledManifest as { capabilities?: { sidebarBrowser?: number } }).capabilities
      ?.sidebarBrowser,
    1,
  );

  const disabledManifest = await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    workspaces,
    rpc,
    "epoch-1",
    "1.0.0",
    { sidebarBrowser: false },
  );
  assert.equal(
    (disabledManifest as { capabilities?: { sidebarBrowser?: number } }).capabilities
      ?.sidebarBrowser,
    undefined,
  );

  const previousDisable = process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER;
  t.after(() => {
    if (previousDisable === undefined) delete process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER;
    else process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER = previousDisable;
  });
  delete process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER;
  assert.equal(isPeerSidebarBrowserEnabled(true), true);
  assert.equal(isPeerSidebarBrowserEnabled(false), false);
  process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER = "1";
  assert.equal(isPeerSidebarBrowserEnabled(true), false);
});

it("enforces Bearer auth, single-hop isolation, credential-scoped keys, concurrency caps, and token revocation on WS /api/peer/v1/sidebar-browser", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-sb-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = new DataDir(dir);
  const tokens = new AccessTokenStore(dataDir);
  const peerToken = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const connections = new CredentialConnections();
  const auth = new AccessAuth(tokens, trust, connections);
  tokens.onRevoked((id) => connections.revoke(id));

  const attachedKeys: string[] = [];
  const peerSockets: WebSocket[] = [];
  const server = new PeerSidebarBrowserServer({
    sidebarBrowser: {
      attachPeerTabSocket(ws, key) {
        attachedKeys.push(key);
        peerSockets.push(ws);
        return true;
      },
    },
    maxConcurrentPerPeer: 2,
    maxConcurrentTotal: 4,
  });

  const httpServer = createHttpServer((_req, res) => res.writeHead(404).end());
  httpServer.on("upgrade", (req, socket, head) => {
    if (!trust.sameOrigin(req)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if ((req.url ?? "").split("?")[0] === PEER_SIDEBAR_BROWSER_PATH) {
      server.upgrade(req, socket, head, auth);
      return;
    }
    socket.destroy();
  });
  t.after(() => {
    server.close();
    httpServer.close();
    tokens.close();
  });
  const port = await listenHttp(httpServer);
  const baseWs = `ws://127.0.0.1:${String(port)}${PEER_SIDEBAR_BROWSER_PATH}`;
  const authHeaders = { authorization: `Bearer ${peerToken}` };

  // Credential scoping isolates identical raw tab keys across credentials and local namespace.
  assert.notEqual(
    scopePeerSidebarBrowserTabKey("cred-a", "session:tab-1"),
    scopePeerSidebarBrowserTabKey("cred-b", "session:tab-1"),
  );
  assert.equal(
    scopePeerSidebarBrowserTabKey("cred-a", "session:tab-1"),
    scopePeerSidebarBrowserTabKey("cred-a", "session:tab-1"),
  );
  assert.notEqual(scopePeerSidebarBrowserTabKey("cred-a", "session:tab-1"), "session:tab-1");

  // 1. Reject unauthenticated, bad token, cookie-only, and cross-origin upgrades.
  assert.equal((await openRawWsUpgrade(`${baseWs}?tab=tab-1`)).status, 401);
  assert.equal(
    (await openRawWsUpgrade(`${baseWs}?tab=tab-1`, { authorization: "Bearer wrong" })).status,
    401,
  );
  assert.equal(
    (
      await openRawWsUpgrade(`${baseWs}?tab=tab-1`, {
        cookie: `codexhost_token=${encodeURIComponent(peerToken)}`,
      })
    ).status,
    401,
  );
  assert.equal(
    (await openRawWsUpgrade(`${baseWs}?tab=tab-1`, { ...authHeaders, origin: "https://evil.test" }))
      .status,
    401,
  );

  // 2. Reject missing/invalid tab key and nested session parameter (single-hop enforcement).
  assert.equal((await openRawWsUpgrade(baseWs, authHeaders)).status, 400);
  assert.equal((await openRawWsUpgrade(`${baseWs}?tab=bad%20key`, authHeaders)).status, 400);
  assert.equal(
    (await openRawWsUpgrade(`${baseWs}?tab=tab-1&session=web-remote:nested`, authHeaders)).status,
    400,
  );

  // 3. Reject when disabled via env kill-switch.
  const prevDisable = process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER;
  process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER = "1";
  try {
    assert.equal((await openRawWsUpgrade(`${baseWs}?tab=tab-1`, authHeaders)).status, 503);
  } finally {
    if (prevDisable === undefined) delete process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER;
    else process.env.CODEXHOST_DISABLE_PEER_SIDEBAR_BROWSER = prevDisable;
  }

  // 4. Malformed WS handshake (400) must not leak concurrency slots.
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve, reject) => {
      const raw = netConnect({ host: "127.0.0.1", port });
      let response = "";
      raw.on("connect", () => {
        raw.write(
          `GET ${PEER_SIDEBAR_BROWSER_PATH}?tab=tab-1 HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${String(port)}\r\n` +
            `Connection: Upgrade\r\n` +
            `Upgrade: websocket\r\n` +
            `Authorization: Bearer ${peerToken}\r\n\r\n`,
        );
      });
      raw.on("data", (chunk) => {
        response += chunk.toString("latin1");
      });
      raw.on("end", () => {
        assert.match(response, /^HTTP\/1\.1 400 /u);
        resolve();
      });
      raw.on("error", reject);
    });
  }

  // 5. Per-peer concurrency cap (2 allowed, 3rd rejected with 429) + token revocation teardown.
  const first = await openRawWsUpgrade(`${baseWs}?tab=h-tab-1`, authHeaders);
  const second = await openRawWsUpgrade(`${baseWs}?tab=h-tab-2`, authHeaders);
  assert.ok(first.ws);
  assert.ok(second.ws);
  assert.equal((await openRawWsUpgrade(`${baseWs}?tab=h-tab-3`, authHeaders)).status, 429);
  assert.equal(attachedKeys.length, 2);
  const firstKey = attachedKeys[0];
  assert.ok(firstKey);
  assert.match(firstKey, /^peer-[0-9a-f]{32}$/u);

  const firstClosed = once(first.ws, "close");
  const secondClosed = once(second.ws, "close");
  tokens.regenerate();
  await Promise.all([firstClosed, secondClosed]);
});

it("relays mobile/remote/relay and Peer intranet browser streams to target Peer, drops Hub WebRTC transport, releases on disconnect, and never falls back to Hub", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-sb-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const peerDataDir = new DataDir(join(dir, "peer"));
  const peerTokens = new AccessTokenStore(peerDataDir, { token: "peer-secret-token" });
  const peerTrust = new RequestTrust(undefined);
  const peerConnections = new CredentialConnections();
  const peerAuth = new AccessAuth(peerTokens, peerTrust, peerConnections);

  const hubDataDir = new DataDir(join(dir, "hub"));
  const hubTokens = new AccessTokenStore(hubDataDir, { token: "hub-secret-token" });
  const hubTrust = new RequestTrust(undefined);
  const hubConnections = new CredentialConnections();
  const hubAuth = new AccessAuth(hubTokens, hubTrust, hubConnections);

  // Synthetic Peer B SidebarBrowser target recording commands and replying with Peer B frames/state.
  const peerReceived: Array<{ key: string; message: { type?: string } }> = [];
  const peerClosedKeys: string[] = [];
  const peerActiveSockets = new Set<WebSocket>();
  const popup = {
    id: 3,
    rect: { x: 10, y: 20, width: 120, height: 32 },
    selectedIndex: -1,
    options: [{ index: 0, label: "First", disabled: false }],
  };
  const takeoverState = {
    type: "control-state",
    mode: "user_control",
    reason: "manual_button",
    revision: 2,
    collabTab: true,
    tookOverAt: 1000,
  };
  const peerSbServer = new PeerSidebarBrowserServer({
    sidebarBrowser: {
      attachPeerTabSocket(ws, key) {
        peerActiveSockets.add(ws);
        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(String(data)) as { type?: string; url?: string };
          peerReceived.push({ key, message: msg });
          if (msg.type === "navigate" && typeof msg.url === "string") {
            // Attempt to spoof a Hub-owned `host` control frame — Hub MUST strip it.
            ws.send(JSON.stringify({ type: "host", scope: "local", hostName: "Spoofed" }));
            ws.send(
              JSON.stringify({
                type: "state",
                url: msg.url,
                title: `Served by Peer B (${msg.url})`,
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: undefined,
              }),
            );
            ws.send(JSON.stringify({ type: "select-popup", popup: { ...popup, id: -1 } }));
            ws.send(JSON.stringify({ type: "select-popup", popup, extra: "discard" }));
            const frame = Buffer.concat([
              encodeSidebarBrowserFrameHeader({
                format: "png",
                width: 390,
                height: 640,
                sequence: 1,
                generation: 1,
              }),
              Buffer.from("peer-b-frame-bytes"),
            ]);
            ws.send(frame, { binary: true });
          } else if (msg.type === "select-option") {
            ws.send(JSON.stringify({ type: "select-popup", popup: null }));
          } else if (msg.type === "control") {
            ws.send(JSON.stringify({ ...takeoverState, revision: -1 }));
            ws.send(JSON.stringify(takeoverState));
          }
        });
        ws.once("close", () => {
          peerActiveSockets.delete(ws);
          peerClosedKeys.push(key);
        });
        return true;
      },
    },
  });

  const peerHttpServer = createHttpServer((_req, res) => res.writeHead(404).end());
  peerHttpServer.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "").split("?")[0] === PEER_SIDEBAR_BROWSER_PATH) {
      peerSbServer.upgrade(req, socket, head, peerAuth);
      return;
    }
    socket.destroy();
  });
  t.after(() => {
    peerSbServer.close();
    peerHttpServer.close();
    peerTokens.close();
  });
  const peerPort = await listenHttp(peerHttpServer);

  const onlineHostId = remotePeerHostId("peer-b");
  const oldHostId = remotePeerHostId("peer-old");
  const offlineHostId = remotePeerHostId("peer-offline");
  const disabledHostId = remotePeerHostId("peer-disabled");

  const peerRecordBase = {
    origin: `http://127.0.0.1:${String(peerPort)}`,
    token: "peer-secret-token",
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const peers = new Map<string, PeerSidebarBrowserEndpoint>([
    [
      onlineHostId,
      {
        record: { ...peerRecordBase, peerId: "peer-b", name: "Peer-B-Workstation" },
        state: "connected",
        manifest: {
          version: "0.59.0",
          platform: "linux",
          hostname: "peer-b-host",
          epoch: "e1",
          projects: [],
          capabilities: { sidebarBrowser: 1, portForward: 1 },
        },
        httpOrigin: () => `http://127.0.0.1:${String(peerPort)}`,
        outboundFetchOptions: () => ({ allowLoopback: true }),
      },
    ],
    [
      oldHostId,
      {
        record: { ...peerRecordBase, peerId: "peer-old", name: "Legacy-Peer" },
        state: "connected",
        manifest: {
          version: "0.41.0",
          platform: "linux",
          hostname: "legacy-host",
          epoch: "e1",
          projects: [],
          capabilities: { portForward: 1 },
        },
        httpOrigin: () => `http://127.0.0.1:${String(peerPort)}`,
        outboundFetchOptions: () => ({ allowLoopback: true }),
      },
    ],
    [
      offlineHostId,
      {
        record: { ...peerRecordBase, peerId: "peer-offline", name: "Offline-Peer" },
        state: "disconnected",
        manifest: {
          version: "0.59.0",
          platform: "linux",
          hostname: "offline-host",
          epoch: "e1",
          projects: [],
          capabilities: { sidebarBrowser: 1 },
        },
      },
    ],
    [
      disabledHostId,
      {
        record: {
          ...peerRecordBase,
          peerId: "peer-disabled",
          name: "Disabled-Peer",
          enabled: false,
        },
        state: "disabled",
      },
    ],
  ]);

  const remoteRelay = new RemotePeerSidebarBrowser(
    {
      resolveDraftCanonicalId: (sessionId) =>
        sessionId === "web-remote:draft-peer-b"
          ? { isDraft: true, hostId: onlineHostId, projectId: "proj-1" }
          : { isDraft: false },
      peerClient: (hostId) => peers.get(hostId),
    },
    { maxConcurrentStreamsPerPeer: 2, maxConcurrentStreamsTotal: 4 },
  );

  let hubLocalUpgradeHits = 0;
  const hubHttpServer = createHttpServer((_req, res) => res.writeHead(404).end());
  hubHttpServer.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "").split("?")[0] === SIDEBAR_BROWSER_PATH) {
      if (remoteRelay.tryUpgrade(req, socket, head, hubAuth)) return;
      hubLocalUpgradeHits += 1;
      socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
      return;
    }
    socket.destroy();
  });
  t.after(() => {
    remoteRelay.close();
    hubHttpServer.close();
    hubTokens.close();
  });
  const hubPort = await listenHttp(hubHttpServer);
  const hubWsBase = `ws://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_PATH}`;
  const hubAuthHeaders = { authorization: "Bearer hub-secret-token" };
  const buildUrl = (tab: string, session?: string) => {
    const u = new URL(hubWsBase);
    u.searchParams.set(SIDEBAR_BROWSER_TAB_PARAM, tab);
    if (session !== undefined) u.searchParams.set(SIDEBAR_BROWSER_SESSION_PARAM, session);
    return u.href;
  };

  // 1. Local session and WebRTC signaling (no tab) MUST pass through to Hub's local SidebarBrowser.
  await openRawWsUpgrade(hubWsBase, hubAuthHeaders);
  await openRawWsUpgrade(buildUrl("local-1:tab-1", "local-1"), hubAuthHeaders);
  assert.equal(hubLocalUpgradeHits, 2);

  // 2. Unauthenticated request to a remote peer session returns 401 before upgrade (no info leak).
  const peerBSession = remoteSessionId(onlineHostId, "thread-1");
  assert.equal(
    (await openRawWsUpgrade(buildUrl(`${peerBSession}:tab-1`, peerBSession))).status,
    401,
  );
  assert.equal(hubLocalUpgradeHits, 2);

  // 3. Connected Peer B (mobile/remote/relay + Peer intranet URL): streams via Peer B, never Hub!
  const { ws: browserWs, events } = await openRawWsUpgrade(
    buildUrl(`${peerBSession}:tab-1`, peerBSession),
    hubAuthHeaders,
  );
  assert.ok(browserWs && events);

  // Send preconnect commands including a Hub WebRTC transport message that MUST be stripped.
  browserWs.send(JSON.stringify({ type: "viewport", width: 390, height: 640 }));
  const visible = { type: "visible", visible: true, touch: true };
  browserWs.send(JSON.stringify(visible));
  browserWs.send(JSON.stringify({ type: "transport", binding: 1, peer: "hub-webrtc-peer" }));
  browserWs.send(JSON.stringify({ type: "navigate", url: "http://10.20.30.40:8080/internal" }));

  await events.waitFor(() => events.binaries.length >= 1 && events.texts.length >= 2);
  const hostMsg = parseSidebarBrowserHostMessage(events.texts[0]);
  assert.deepEqual(hostMsg, {
    type: "host",
    scope: "remote-peer",
    hostId: onlineHostId,
    hostName: "Peer-B-Workstation",
    directAllowed: false,
  });
  // Spoofed `host` message from Peer B was filtered out; second message is the real `state`.
  assert.equal((events.texts[1] as { type: string; title: string }).type, "state");
  assert.equal(
    (events.texts[1] as { title: string }).title,
    "Served by Peer B (http://10.20.30.40:8080/internal)",
  );
  const firstBinary = events.binaries[0];
  assert.ok(firstBinary);
  assert.equal(firstBinary.subarray(17).toString("utf8"), "peer-b-frame-bytes");
  // Only the validated popup reaches the viewer. A choice goes back to its owning peer.
  assert.deepEqual(events.texts.slice(2), [{ type: "select-popup", popup }]);
  const choice = { type: "select-option", id: popup.id, index: 0 };
  browserWs.send(JSON.stringify(choice));
  // The Peer must receive frame ACKs and explicit takeover, and only valid control state returns.
  const ack = { type: "ack", sequence: 1 };
  const takeover = { type: "control", action: "takeover" };
  browserWs.send(JSON.stringify(ack));
  browserWs.send(JSON.stringify(takeover));
  await events.waitFor(() => events.texts.length >= 5);
  assert.deepEqual(events.texts.slice(3), [{ type: "select-popup", popup: null }, takeoverState]);
  const commands = peerReceived.map((entry) => entry.message);
  assert.deepEqual(
    commands.find((message) => message.type === "visible"),
    visible,
  );
  assert.deepEqual(commands.slice(-3), [choice, ack, takeover]);
  assert.equal(
    commands.some((message) => message.type === "transport"),
    false,
    "Hub-local WebRTC transport messages must never reach Peer B",
  );
  assert.equal(hubLocalUpgradeHits, 2, "Hub local SidebarBrowser must not be hit for Peer B");

  // 4. Switching sessions (closing browser WS) immediately tears down upstream Peer B WS!
  browserWs.close(1000);
  await events.waitFor(() => events.closed);
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 3_000;
    const poll = () => {
      if (peerActiveSockets.size === 0 && peerClosedKeys.length >= 1) resolve();
      else if (Date.now() > deadline) reject(new Error("Upstream peer WS was not released"));
      else setTimeout(poll, 15);
    };
    poll();
  });

  // 5. Remote Peer draft session also routes to Peer B.
  const { ws: draftWs, events: draftEvents } = await openRawWsUpgrade(
    buildUrl("web-remote:draft-peer-b:tab-2", "web-remote:draft-peer-b"),
    hubAuthHeaders,
  );
  assert.ok(draftWs && draftEvents);
  await draftEvents.waitFor(() => draftEvents.texts.length >= 1);
  assert.equal(
    parseSidebarBrowserHostMessage(draftEvents.texts[0])?.hostName,
    "Peer-B-Workstation",
  );

  // 6. Mid-stream Peer disconnect (`dropPeer`) sends explicit unavailable notice and closes both sides!
  remoteRelay.dropPeer(onlineHostId);
  await draftEvents.waitFor(() => draftEvents.closed);
  const droppedMsg = parseSidebarBrowserUnavailableMessage(draftEvents.texts.at(-1));
  assert.deepEqual(droppedMsg, {
    type: "unavailable",
    reason: "peer-disconnected",
    hostId: onlineHostId,
    hostName: "Peer-B-Workstation",
    retriable: true,
  });

  // 7. Old Peer, Offline Peer, Disabled Peer, Unknown Peer, Codex Desktop remote-control, and
  //    nested remote sessions ALL return structured unavailable notices and NEVER hit Hub local!
  const cases: Array<{
    sessionId: string;
    expectedReason: string;
    expectedRetriable: boolean;
    expectedHostName?: string;
  }> = [
    {
      sessionId: remoteSessionId(oldHostId, "t1"),
      expectedReason: "peer-unsupported",
      expectedRetriable: false,
      expectedHostName: "Legacy-Peer",
    },
    {
      sessionId: remoteSessionId(offlineHostId, "t1"),
      expectedReason: "peer-offline",
      expectedRetriable: true,
      expectedHostName: "Offline-Peer",
    },
    {
      sessionId: remoteSessionId(disabledHostId, "t1"),
      expectedReason: "peer-disabled",
      expectedRetriable: false,
      expectedHostName: "Disabled-Peer",
    },
    {
      sessionId: remoteSessionId(remotePeerHostId("unauthorized-peer"), "t1"),
      expectedReason: "peer-disabled",
      expectedRetriable: false,
    },
    {
      sessionId: "remote-control:desktop-box:t1",
      expectedReason: "unsupported-host",
      expectedRetriable: false,
    },
    {
      sessionId: remoteSessionId("remote-ssh:box", "t1"),
      expectedReason: "unsupported-host",
      expectedRetriable: false,
    },
    {
      sessionId: remoteSessionId(onlineHostId, remoteSessionId(oldHostId, "nested")),
      expectedReason: "unsupported-host",
      expectedRetriable: false,
    },
  ];

  for (const [index, testCase] of cases.entries()) {
    const { ws, events: ev } = await openRawWsUpgrade(
      buildUrl(`tab-${String(index)}`, testCase.sessionId),
      hubAuthHeaders,
    );
    assert.ok(ws && ev, `expected structured WS unavailable reply for ${testCase.expectedReason}`);
    await ev.waitFor(() => ev.closed);
    const unavailable = parseSidebarBrowserUnavailableMessage(ev.texts[0]);
    assert.ok(unavailable, `missing unavailable payload for ${testCase.expectedReason}`);
    assert.equal(unavailable.reason, testCase.expectedReason);
    assert.equal(unavailable.retriable, testCase.expectedRetriable);
    assert.equal(unavailable.hostName, testCase.expectedHostName);
  }
  assert.equal(hubLocalUpgradeHits, 2, "None of the unavailable remote cases may fall back to Hub");
});

it("handles credential rotation via syncPeer, SSH managed loopback transport, and upstream HTTP/1013 failures", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-sb-errors-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hubDataDir = new DataDir(join(dir, "hub"));
  const hubTokens = new AccessTokenStore(hubDataDir, { token: "hub-secret-token" });
  const hubTrust = new RequestTrust(undefined);
  const hubConnections = new CredentialConnections();
  const hubAuth = new AccessAuth(hubTokens, hubTrust, hubConnections);

  let mode: "ok" | "404" | "401" | "429" | "503" | "1013" | "oversized-text" = "ok";
  const upstreamWss = new (await import("ws")).WebSocketServer({ noServer: true });
  const mockPeerServer = createHttpServer((_req, res) => res.writeHead(404).end());
  mockPeerServer.on("upgrade", (req, socket, head) => {
    if (mode === "404") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (mode === "401") {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (mode === "429") {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      return;
    }
    if (mode === "503") {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    upstreamWss.handleUpgrade(req, socket, head, (ws) => {
      if (mode === "1013") {
        ws.close(1013, "At most 12 browser tabs can be open");
        return;
      }
      if (mode === "oversized-text") {
        ws.send(
          JSON.stringify({
            type: "state",
            url: "http://localhost:3000/",
            title: "x".repeat(1_200_000),
            loading: false,
            canGoBack: false,
            canGoForward: false,
          }),
        );
        return;
      }
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data)) as { type?: string; url?: string };
        if (msg.type === "navigate" && msg.url) {
          ws.send(
            JSON.stringify({
              type: "state",
              url: msg.url,
              title: "SSH Peer Page",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              error: undefined,
            }),
          );
        }
      });
    });
  });
  t.after(() => {
    upstreamWss.close();
    mockPeerServer.close();
    hubTokens.close();
  });
  const peerPort = await listenHttp(mockPeerServer);

  const sshHostId = remotePeerHostId("peer-ssh");
  const sshPeer: PeerSidebarBrowserEndpoint = {
    record: {
      peerId: "peer-ssh",
      name: "SSH-Box",
      origin: "ssh://dev@10.0.0.2:22",
      transportKind: "ssh",
      token: "tok-v1",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    state: "connected",
    manifest: {
      version: "0.59.0",
      platform: "linux",
      hostname: "ssh-box",
      epoch: "e1",
      projects: [],
      capabilities: { sidebarBrowser: 1 },
    },
    httpOrigin: () => `http://127.0.0.1:${String(peerPort)}`,
    outboundFetchOptions: () => ({
      allowLoopback: false,
      managedLoopbackPort: () => peerPort,
    }),
  };

  const remoteRelay = new RemotePeerSidebarBrowser({
    resolveDraftCanonicalId: () => ({ isDraft: false }),
    peerClient: (hostId) => (hostId === sshHostId ? sshPeer : undefined),
  });
  const hubServer = createHttpServer((_req, res) => res.writeHead(404).end());
  hubServer.on("upgrade", (req, socket, head) => {
    if (remoteRelay.tryUpgrade(req, socket, head, hubAuth)) return;
    socket.destroy();
  });
  t.after(() => {
    remoteRelay.close();
    hubServer.close();
  });
  const hubPort = await listenHttp(hubServer);
  const sshSession = remoteSessionId(sshHostId, "t-ssh");
  const wsUrl = (tab: string) =>
    `ws://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_PATH}?tab=${encodeURIComponent(tab)}&session=${encodeURIComponent(sshSession)}`;
  const headers = { authorization: "Bearer hub-secret-token" };

  // 1. SSH managed loopback peer streams cleanly, and rotating its token drops the stream via syncPeer.
  const first = await openRawWsUpgrade(wsUrl("ssh-tab-1"), headers);
  assert.ok(first.ws && first.events);
  const firstEvents = first.events;
  first.ws.send(JSON.stringify({ type: "navigate", url: "http://localhost:3000/" }));
  await firstEvents.waitFor(() => firstEvents.texts.length >= 2);
  assert.equal((firstEvents.texts[1] as { title: string }).title, "SSH Peer Page");

  sshPeer.record = { ...sshPeer.record, token: "tok-v2" };
  remoteRelay.syncPeer(sshHostId);
  await firstEvents.waitFor(() => firstEvents.closed);
  assert.deepEqual(parseSidebarBrowserUnavailableMessage(firstEvents.texts.at(-1)), {
    type: "unavailable",
    reason: "peer-disabled",
    hostId: sshHostId,
    hostName: "SSH-Box",
    retriable: false,
  });

  // 2. Upstream HTTP 404/503/401/429 map to structured unavailable reasons.
  const errorModes: Array<{
    mode: "404" | "503" | "401" | "429";
    reason: string;
    retriable: boolean;
  }> = [
    { mode: "404", reason: "peer-unsupported", retriable: false },
    { mode: "503", reason: "peer-unsupported", retriable: false },
    { mode: "401", reason: "peer-auth-failed", retriable: false },
    { mode: "429", reason: "peer-busy", retriable: true },
  ];
  for (const item of errorModes) {
    mode = item.mode;
    const res = await openRawWsUpgrade(wsUrl(`ssh-tab-${item.mode}`), headers);
    assert.ok(res.ws && res.events);
    const resEvents = res.events;
    await resEvents.waitFor(() => resEvents.closed);
    const unavailable = parseSidebarBrowserUnavailableMessage(resEvents.texts.at(-1));
    assert.equal(unavailable?.reason, item.reason);
    assert.equal(unavailable?.retriable, item.retriable);
  }

  // 3. Upstream 1013 (MAX_TABS) propagates close code 1013 and sanitized reason to browser.
  mode = "1013";
  const tabLimit = await openRawWsUpgrade(wsUrl("ssh-tab-1013"), headers);
  assert.ok(tabLimit.ws && tabLimit.events);
  const tabLimitEvents = tabLimit.events;
  await tabLimitEvents.waitFor(() => tabLimitEvents.closed);
  assert.equal(tabLimitEvents.closeCode, 1013);
  assert.match(tabLimitEvents.closeReason, /At most 12 browser tabs/u);
  assert.ok(Buffer.byteLength(tabLimitEvents.closeReason, "utf8") <= 123);

  // 4. Oversized upstream text frame (>1 MiB) is rejected and terminates the stream safely.
  mode = "oversized-text";
  const oversized = await openRawWsUpgrade(wsUrl("ssh-tab-oversized-text"), headers);
  assert.ok(oversized.ws && oversized.events);
  const oversizedEvents = oversized.events;
  await oversizedEvents.waitFor(() => oversizedEvents.closed);
  assert.equal(
    parseSidebarBrowserUnavailableMessage(oversizedEvents.texts.at(-1))?.reason,
    "peer-disconnected",
  );

  // 5. Sending an oversized frame on an `upgradeUnavailable` socket does not crash the server.
  const rcSession = "remote-control:desktop-1";
  const unavail = await openRawWsUpgrade(
    `ws://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_PATH}?tab=rc-oversized&session=${encodeURIComponent(rcSession)}`,
    headers,
  );
  assert.ok(unavail.ws && unavail.events);
  const unavailEvents = unavail.events;
  if (unavail.ws.readyState === WebSocket.OPEN) {
    unavail.ws.send("z".repeat(200_000));
  }
  await unavailEvents.waitFor(() => unavailEvents.closed);
  assert.equal(
    parseSidebarBrowserUnavailableMessage(unavailEvents.texts[0])?.reason,
    "unsupported-host",
  );

  // 6. Duplicate conflicting `session` or `tab` query parameters are rejected with 400.
  const dupSession = await openRawWsUpgrade(
    `ws://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_PATH}?tab=t1&session=${encodeURIComponent(sshSession)}&session=local`,
    headers,
  );
  assert.equal(dupSession.status, 400);
  const dupTab = await openRawWsUpgrade(
    `ws://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_PATH}?tab=t1&tab=t2&session=${encodeURIComponent(sshSession)}`,
    headers,
  );
  assert.equal(dupTab.status, 400);
});
