import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import {
  connect as netConnect,
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { remotePeerHostId } from "@codexhost/shared-contracts";
import {
  SIDEBAR_BROWSER_FORWARD_PATH,
  parseSidebarBrowserForwardResponse,
} from "@codexhost/shared-contracts/sidebar-browser";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import {
  PeerPortForwardClient,
  serveSidebarBrowserForward,
  type PeerPortForwardEndpoint,
} from "../src/peer-port-forward-client.ts";
import {
  createCodexHostInternalPortsCollector,
  PEER_PORT_FORWARD_PATH,
  PeerPortForwardServer,
} from "../src/peer-port-forward-server.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

async function listenHttp(server: HttpServer, host = "127.0.0.1"): Promise<number> {
  server.listen(0, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function listenTcp(server: TcpServer, host = "127.0.0.1"): Promise<number> {
  server.listen(0, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

function openRawWsUpgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status?: number; ws?: WebSocket }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve({ ws }));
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

it("advertises portForward: 1 in peer manifest when enabled", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-manifest-pf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(dir), dir, false);
  const rpc = new RpcRegistry();
  const manifest = await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    workspaces,
    rpc,
    "epoch-1",
    "1.0.0",
    { portForward: true },
  );
  assert.equal(
    (manifest as { capabilities?: { portForward?: number } }).capabilities?.portForward,
    1,
  );
  // Keep EventHub import referenced for future extensions if needed.
  assert.equal(typeof EventHub, "function");
});

it("enforces auth, origin, literal loopback host, blocked internal ports, concurrency caps, and token revocation on WS /api/peer/v1/port-forward", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-pf-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = new DataDir(dir);
  const tokens = new AccessTokenStore(dataDir);
  const peerToken = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const connections = new CredentialConnections();
  const auth = new AccessAuth(tokens, trust, connections);
  tokens.onRevoked((id) => connections.revoke(id));

  // Create mock CodexHost internal runtime & bridge descriptor files to verify blocked-port discovery.
  mkdirSync(join(dir, "client-hosts"), { recursive: true });
  mkdirSync(join(dir, "peer-delegation-bridges"), { recursive: true });
  mkdirSync(join(dir, "sidebar-browser-bridges"), { recursive: true });
  writeFileSync(
    join(dir, "client-hosts", "host-12345.json"),
    JSON.stringify({ port: 43123 }),
    "utf8",
  );
  writeFileSync(
    join(dir, "peer-delegation-bridges", "bridge-1.json"),
    JSON.stringify({ endpoint: "http://127.0.0.1:43124/v1/peer/delegation" }),
    "utf8",
  );
  writeFileSync(
    join(dir, "sidebar-browser-bridges", "bridge-1.json"),
    JSON.stringify({ endpoint: "http://127.0.0.1:43125" }),
    "utf8",
  );

  // Echo TCP server with half-close support.
  const echoServer = createTcpServer({ allowHalfOpen: true }, (socket) => {
    socket.on("data", (chunk) => socket.write(chunk));
    socket.on("end", () => socket.end("FIN-ACK"));
  });
  t.after(() => echoServer.close());
  const echoPort = await listenTcp(echoServer);

  let peerHttpPort = 0;
  const collectBlocked = createCodexHostInternalPortsCollector({
    dataDirectory: dir,
    extraPorts: () => [peerHttpPort],
    cacheTtlMs: 0,
  });
  const pfServer = new PeerPortForwardServer({
    getBlockedPorts: collectBlocked,
    maxConcurrentPerPeer: 2,
    idleTimeoutMs: 5_000,
  });
  const httpServer = createHttpServer((_req, res) => res.writeHead(404).end());
  httpServer.on("upgrade", (req, socket, head) => {
    if (!trust.sameOrigin(req)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    const path = (req.url ?? "").split("?")[0];
    if (path === PEER_PORT_FORWARD_PATH) {
      pfServer.upgrade(req, socket, head, auth);
      return;
    }
    socket.destroy();
  });
  t.after(() => {
    pfServer.close();
    httpServer.close();
    tokens.close();
  });
  peerHttpPort = await listenHttp(httpServer);

  const baseWs = `ws://127.0.0.1:${String(peerHttpPort)}${PEER_PORT_FORWARD_PATH}`;
  const authHeaders = { authorization: `Bearer ${peerToken}` };

  // 1. Reject unauthenticated, bad token, and cookie-only upgrade (Bearer token required)
  assert.equal((await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`)).status, 401);
  assert.equal(
    (
      await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`, {
        authorization: "Bearer wrong",
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`, {
        cookie: `codexhost_token=${encodeURIComponent(peerToken)}`,
      })
    ).status,
    401,
  );

  // 1b. Malformed WS upgrade (missing Sec-WebSocket-Key -> 400) must not leak concurrency slots
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve, reject) => {
      const raw = netConnect({ host: "127.0.0.1", port: peerHttpPort });
      let response = "";
      raw.on("connect", () => {
        raw.write(
          `GET ${PEER_PORT_FORWARD_PATH}?host=127.0.0.1&port=${echoPort} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${peerHttpPort}\r\n` +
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

  // 2. Reject cross-origin upgrade
  assert.equal(
    (
      await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`, {
        ...authHeaders,
        origin: "https://evil.example",
      })
    ).status,
    401,
  );

  // 3. Reject non-literal loopback hosts (only 127.0.0.1, ::1, and localhost are permitted)
  for (const badHost of [
    "example.com",
    "0.0.0.0",
    "::",
    "192.168.1.10",
    "127.0.0.2",
    "::ffff:127.0.0.1",
    "sub.localhost",
    "localhost.",
  ]) {
    assert.equal(
      (
        await openRawWsUpgrade(
          `${baseWs}?host=${encodeURIComponent(badHost)}&port=${echoPort}`,
          authHeaders,
        )
      ).status,
      403,
      `expected 403 for host=${badHost}`,
    );
  }

  // 4. Reject invalid ports
  for (const badPort of ["0", "65536", "-1", "abc", ""]) {
    assert.equal(
      (
        await openRawWsUpgrade(
          `${baseWs}?host=127.0.0.1&port=${encodeURIComponent(badPort)}`,
          authHeaders,
        )
      ).status,
      400,
      `expected 400 for port=${badPort}`,
    );
  }

  // 5. Reject CodexHost own listening port & internal runtime/bridge ports
  for (const blockedPort of [peerHttpPort, 43123, 43124, 43125]) {
    assert.equal(
      (await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${String(blockedPort)}`, authHeaders))
        .status,
      403,
      `expected 403 for blocked port ${blockedPort}`,
    );
  }

  // 6. Enforce per-Peer concurrency cap (2 allowed, 3rd gets 429) + half-close propagation
  const first = await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`, authHeaders);
  const second = await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`, authHeaders);
  assert.ok(first.ws);
  assert.ok(second.ws);
  const third = await openRawWsUpgrade(`${baseWs}?host=127.0.0.1&port=${echoPort}`, authHeaders);
  assert.equal(third.status, 429);

  // Test data + half-close on first connection
  const received: Buffer[] = [];
  let gotEof = false;
  first.ws.on("message", (data, isBinary) => {
    if (isBinary) {
      received.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    } else if (JSON.parse(String(data)).type === "eof") {
      gotEof = true;
    }
  });
  const firstClosed = once(first.ws, "close");
  first.ws.send(Buffer.from("ping"), { binary: true });
  first.ws.send(JSON.stringify({ type: "eof" }), { binary: false });
  await firstClosed;
  assert.equal(Buffer.concat(received).toString("utf8"), "pingFIN-ACK");
  assert.equal(gotEof, true);

  // Slot released -> another connection succeeds, then revoking the token tears down active tunnels.
  const replacement = await openRawWsUpgrade(
    `${baseWs}?host=127.0.0.1&port=${echoPort}`,
    authHeaders,
  );
  assert.ok(replacement.ws);
  const secondClosed = once(second.ws, "close");
  const replacementClosed = once(replacement.ws, "close");
  tokens.regenerate();
  await Promise.all([secondClosed, replacementClosed]);
});

it("forwards HTTP with header rewriting, iframe unblocking, WebSocket upgrade, fallback port, and SSH/direct compatibility end-to-end", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-pf-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = new DataDir(dir);
  const tokens = new AccessTokenStore(dataDir, { token: "remote-peer-token" });
  const trust = new RequestTrust(undefined);
  const connections = new CredentialConnections();
  const auth = new AccessAuth(tokens, trust, connections);

  // Remote dev server serving HTTP + X-Frame-Options/CSP + Location + WebSocket HMR echo.
  const remoteDevServer = createHttpServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${String(remoteDevPort)}/target`,
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "X-Frame-Options": "SAMEORIGIN",
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'self'; script-src 'self'",
      "Access-Control-Allow-Origin": `http://127.0.0.1:${String(remoteDevPort)}`,
    });
    res.end(
      JSON.stringify({
        host: req.headers.host,
        origin: req.headers.origin ?? null,
        referer: req.headers.referer ?? null,
      }),
    );
  });
  const devWss = new WebSocketServer({ noServer: true });
  remoteDevServer.on("upgrade", (req, socket, head) => {
    devWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (msg) => ws.send(`hmr:${String(msg)}`));
    });
  });
  t.after(() => {
    devWss.close();
    remoteDevServer.close();
  });
  const remoteDevPort = await listenHttp(remoteDevServer, "127.0.0.1");

  // Remote Peer web-server exposing WS /api/peer/v1/port-forward.
  let remotePeerPort = 0;
  const pfServer = new PeerPortForwardServer({
    getBlockedPorts: () => [remotePeerPort],
  });
  const remotePeerServer = createHttpServer((_req, res) => res.writeHead(404).end());
  remotePeerServer.on("upgrade", (req, socket, head) => {
    if (!trust.sameOrigin(req)) {
      socket.destroy();
      return;
    }
    if ((req.url ?? "").split("?")[0] === PEER_PORT_FORWARD_PATH) {
      pfServer.upgrade(req, socket, head, auth);
      return;
    }
    socket.destroy();
  });
  t.after(() => {
    pfServer.close();
    remotePeerServer.close();
    tokens.close();
  });
  remotePeerPort = await listenHttp(remotePeerServer, "127.0.0.1");

  // Hub local forward client: remoteDevPort is already occupied on local 127.0.0.1 (same machine in test),
  // so dual-stack probe MUST detect occupation and fall back cleanly to an ephemeral port!
  const forwardClient = new PeerPortForwardClient({
    listenerIdleMs: 30_000,
  });
  t.after(() => forwardClient.close());

  const hostId = remotePeerHostId("peer-1");
  const mockPeer: PeerPortForwardEndpoint = {
    hostId,
    record: {
      peerId: "peer-1",
      name: "Remote Dev Box",
      origin: `http://127.0.0.1:${String(remotePeerPort)}`,
      token: "remote-peer-token",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: process.platform,
      hostname: "remote-dev",
      epoch: "e1",
      projects: [],
      capabilities: { portForward: 1 },
    },
    httpOrigin: () => `http://127.0.0.1:${String(remotePeerPort)}`,
    outboundFetchOptions: () => ({ allowLoopback: true }),
  };

  // Mount POST /api/sidebar-browser/forward on a local Hub server to test full HTTP route + isLocalConnection/relay gate.
  const sessionId = remoteSessionId(hostId, "thread-1");
  let forceRelaySocket = false;
  const hubServer = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url === SIDEBAR_BROWSER_FORWARD_PATH) {
      void serveSidebarBrowserForward(req, res, {
        resolveDraftHostId: (id) => (id === "web-remote:draft-1" ? hostId : undefined),
        getPeerClient: (id) => (id === hostId ? mockPeer : undefined),
        forwardClient,
        isRelaySocket: forceRelaySocket,
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => hubServer.close());
  const hubPort = await listenHttp(hubServer, "127.0.0.1");

  // 1a. Relay socket (even on loopback) MUST return stream/not-local and open zero listeners!
  forceRelaySocket = true;
  const relaySocketRes = await fetch(
    `http://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_FORWARD_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, url: `http://localhost:${String(remoteDevPort)}/` }),
    },
  );
  forceRelaySocket = false;
  assert.deepEqual(parseSidebarBrowserForwardResponse(await relaySocketRes.json()), {
    mode: "stream",
    reason: "not-local",
  });
  assert.deepEqual(forwardClient.boundLocalPorts(), []);

  // 1b. Non-local request (with X-Forwarded-For) MUST return stream/not-local and open zero listeners!
  const nonLocalRes = await fetch(
    `http://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_FORWARD_PATH}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: JSON.stringify({ sessionId, url: `http://localhost:${String(remoteDevPort)}/` }),
    },
  );
  assert.deepEqual(parseSidebarBrowserForwardResponse(await nonLocalRes.json()), {
    mode: "stream",
    reason: "not-local",
  });
  assert.deepEqual(forwardClient.boundLocalPorts(), []);

  // 2. Non-loopback URL returns stream/not-loopback
  const publicRes = await fetch(
    `http://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_FORWARD_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, url: "https://example.com/" }),
    },
  );
  assert.deepEqual(parseSidebarBrowserForwardResponse(await publicRes.json()), {
    mode: "stream",
    reason: "not-loopback",
  });

  // 3. Non-Peer remote sessions (e.g. Codex Desktop SSH or malformed web-remote:) return stream/not-remote-peer
  for (const nonPeerRemoteId of [
    remoteSessionId("remote-ssh:box", "thread-1"),
    "web-remote:not-valid-base64",
  ]) {
    const nonPeerRes = await fetch(
      `http://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_FORWARD_PATH}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: nonPeerRemoteId,
          url: `http://localhost:${String(remoteDevPort)}/`,
        }),
      },
    );
    assert.deepEqual(parseSidebarBrowserForwardResponse(await nonPeerRes.json()), {
      mode: "stream",
      reason: "not-remote-peer",
    });
  }
  assert.deepEqual(forwardClient.boundLocalPorts(), []);

  // 4. Local connection + remote Peer session -> forwarded with remapped ephemeral port!
  const forwardRes = await fetch(
    `http://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_FORWARD_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        url: `http://localhost:${String(remoteDevPort)}/hello?a=1`,
      }),
    },
  );
  const forwarded = parseSidebarBrowserForwardResponse(await forwardRes.json());
  assert.ok(forwarded && forwarded.mode === "forwarded");
  assert.equal(forwarded.scope, "remote");
  assert.equal(forwarded.remotePort, remoteDevPort);
  assert.equal(forwarded.remapped, true);
  assert.notEqual(forwarded.localPort, remoteDevPort);
  assert.equal(forwarded.displayUrl, `http://localhost:${String(remoteDevPort)}/hello?a=1`);
  assert.equal(forwarded.localUrl, `http://127.0.0.1:${String(forwarded.localPort)}/hello?a=1`);

  // 5. Same remote Peer draft using the same remoteHost ("localhost") reuses the exact same local listener port!
  const draftRes = await fetch(
    `http://127.0.0.1:${String(hubPort)}${SIDEBAR_BROWSER_FORWARD_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "web-remote:draft-1",
        url: `http://localhost:${String(remoteDevPort)}/`,
      }),
    },
  );
  const draftForwarded = parseSidebarBrowserForwardResponse(await draftRes.json());
  assert.ok(draftForwarded && draftForwarded.mode === "forwarded");
  assert.equal(draftForwarded.localPort, forwarded.localPort);

  // 6. Real HTTP request through local forwarded port: verifies Host/Origin/Referer -> remotePort,
  //    ACAO -> localPort, X-Frame-Options stripped, CSP frame-ancestors stripped!
  const proxiedRes = await fetch(forwarded.localUrl, {
    headers: {
      Origin: `http://127.0.0.1:${String(forwarded.localPort)}`,
      Referer: `http://127.0.0.1:${String(forwarded.localPort)}/page`,
    },
  });
  assert.equal(proxiedRes.status, 200);
  assert.equal(proxiedRes.headers.get("x-frame-options"), null);
  assert.equal(
    proxiedRes.headers.get("content-security-policy"),
    "default-src 'self'; script-src 'self'",
  );
  assert.equal(
    proxiedRes.headers.get("access-control-allow-origin"),
    `http://127.0.0.1:${String(forwarded.localPort)}`,
  );
  const proxiedJson = (await proxiedRes.json()) as {
    host: string;
    origin: string;
    referer: string;
  };
  assert.equal(proxiedJson.host, `127.0.0.1:${String(remoteDevPort)}`);
  assert.equal(proxiedJson.origin, `http://127.0.0.1:${String(remoteDevPort)}`);
  assert.equal(proxiedJson.referer, `http://127.0.0.1:${String(remoteDevPort)}/page`);

  // 7. Redirect Location header rewritten back to localPort
  const redirectRes = await fetch(`http://127.0.0.1:${String(forwarded.localPort)}/redirect`, {
    redirect: "manual",
  });
  assert.equal(redirectRes.status, 302);
  assert.equal(
    redirectRes.headers.get("location"),
    `http://127.0.0.1:${String(forwarded.localPort)}/target`,
  );

  // 8. WebSocket / HMR upgrade over the forwarded local TCP port!
  const hmrWs = new WebSocket(`ws://127.0.0.1:${String(forwarded.localPort)}/hmr`);
  await once(hmrWs, "open");
  const replyPromise = once(hmrWs, "message");
  hmrWs.send("update-module");
  const [replyData] = await replyPromise;
  assert.equal(String(replyData), "hmr:update-module");
  hmrWs.close();

  // 9. SSH managed loopback peer also works via managedLoopbackPort!
  const sshHostId = remotePeerHostId("peer-ssh");
  const sshPeer: PeerPortForwardEndpoint = {
    hostId: sshHostId,
    record: {
      peerId: "peer-ssh",
      name: "SSH Peer",
      origin: "ssh://dev@10.0.0.2:22",
      transportKind: "ssh",
      token: "remote-peer-token",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    state: "connected",
    manifest: mockPeer.manifest,
    httpOrigin: () => `http://127.0.0.1:${String(remotePeerPort)}`,
    outboundFetchOptions: () => ({
      allowLoopback: false,
      managedLoopbackPort: () => remotePeerPort,
    }),
  };
  const sshForward = await forwardClient.ensureForward(sshPeer, "127.0.0.1", remoteDevPort);
  const sshRes = await fetch(`http://127.0.0.1:${String(sshForward.localPort)}/`);
  assert.equal(sshRes.status, 200);

  // Neither transport may wait for a client byte before dialing a server-first protocol.
  const banner = Buffer.from("SSH-2.0-loopback\r\n");
  const greetingServer = createTcpServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    socket.write(banner);
    socket.pipe(socket, { end: false });
    socket.on("end", () => socket.end("FIN-ACK"));
  });
  t.after(() => greetingServer.close());
  const greetingPort = await listenTcp(greetingServer);
  const payload = Buffer.alloc(2 ** 20, 0xff);
  for (const forward of [
    await forwardClient.ensureLocalForward("127.0.0.1", greetingPort),
    await forwardClient.ensureForward(mockPeer, "127.0.0.1", greetingPort),
  ]) {
    payload.write(`GET / HTTP/1.1\r\nHost: localhost:${forward.localPort}\r\n\r\n`);
    const socket = netConnect({ host: "127.0.0.1", port: forward.localPort });
    t.after(() => {
      socket.destroy();
    });
    socket.setTimeout(3000, () => socket.destroy(new Error("Forward stalled")));
    const received: Buffer[] = [];
    for await (const chunk of socket) {
      received.push(chunk);
      if (socket.bytesRead === banner.length) {
        assert.deepEqual(Buffer.concat(received), banner);
        socket.end(payload);
        // Let the echo accumulate before draining the read side.
        await delay(20);
      }
    }
    assert.deepEqual(
      Buffer.concat(received),
      Buffer.concat([banner, payload, Buffer.from("FIN-ACK")]),
    );
  }

  // A pipelined HTTP request sent before an Upgrade reply must drain and rewrite after rejection.
  const seenRequests: string[] = [];
  const rejectUpgradeServer = createTcpServer((socket) => {
    socket.on("error", () => socket.destroy());
    let buf = "";
    let step = 0;
    socket.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      while (buf.includes("\r\n\r\n")) {
        const end = buf.indexOf("\r\n\r\n") + 4;
        seenRequests.push(buf.slice(0, end));
        buf = buf.slice(end);
        if (step === 0) {
          socket.write("HTTP/1.1 200 OK\r\nX-Frame-Options: DENY\r\nContent-Length: 0\r\n\r\n");
        } else {
          socket.end(
            `HTTP/1.1 302 Found\r\nX-Frame-Options: DENY\r\nLocation: http://127.0.0.1:${String(rejectUpgradePort)}/after\r\nContent-Length: 0\r\n\r\n`,
          );
        }
        step += 1;
      }
    });
  });
  t.after(() => rejectUpgradeServer.close());
  const rejectUpgradePort = await listenTcp(rejectUpgradeServer);
  for (const forward of [
    await forwardClient.ensureLocalForward("127.0.0.1", rejectUpgradePort),
    await forwardClient.ensureForward(mockPeer, "127.0.0.1", rejectUpgradePort),
  ]) {
    seenRequests.length = 0;
    const socket = netConnect({ host: "127.0.0.1", port: forward.localPort });
    t.after(() => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy(new Error("Upgrade pipeline stalled")));
    const replies: Buffer[] = [];
    socket.write(
      `GET /up HTTP/1.1\r\nHost: localhost:${forward.localPort}\r\nUpgrade: example/1\r\n\r\n` +
        `GET /next HTTP/1.1\r\nHost: localhost:${forward.localPort}\r\n\r\n`,
    );
    for await (const chunk of socket) {
      replies.push(chunk);
    }
    const responseText = Buffer.concat(replies).toString("latin1");
    assert.equal(seenRequests.length, 2);
    assert.match(
      seenRequests[1]!,
      new RegExp(`Host: localhost:${String(rejectUpgradePort)}\r\n`, "u"),
    );
    assert.doesNotMatch(responseText, /X-Frame-Options:/iu);
    assert.match(
      responseText,
      new RegExp(`Location: http://127\\.0\\.0\\.1:${String(forward.localPort)}/after\r\n`, "u"),
    );
  }

  // 10. Closing Peer tears down its local listener cleanly.
  forwardClient.closePeer(hostId);
  await delay(20);
  await assert.rejects(
    new Promise((resolve, reject) => {
      const s = netConnect({ host: "127.0.0.1", port: forwarded.localPort });
      s.once("connect", () => {
        s.destroy();
        resolve(undefined);
      });
      s.once("error", reject);
    }),
  );
});

it("prefers binding the exact remote port when free and cleans up idle listeners", async (t: TestContext) => {
  // Find a guaranteed-free port by binding and immediately closing an ephemeral TCP server.
  const probeServer = createTcpServer();
  const freePort = await listenTcp(probeServer, "127.0.0.1");
  await new Promise<void>((resolve) => probeServer.close(() => resolve()));

  const client = new PeerPortForwardClient({
    listenerIdleMs: 120,
    sweepIntervalMs: 50,
  });
  t.after(() => client.close());

  const peer: PeerPortForwardEndpoint = {
    hostId: remotePeerHostId("peer-free"),
    record: {
      peerId: "peer-free",
      name: "Peer Free",
      origin: "http://127.0.0.1:1",
      token: "tok",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: process.platform,
      hostname: "h",
      epoch: "e",
      projects: [],
      capabilities: { portForward: 1 },
    },
    httpOrigin: () => "http://127.0.0.1:1",
    outboundFetchOptions: () => ({ allowLoopback: true }),
  };

  const binding = await client.ensureForward(peer, "127.0.0.1", freePort);
  assert.equal(binding.localPort, freePort);
  assert.equal(binding.remapped, false);
  assert.deepEqual(client.boundLocalPorts(), [freePort]);

  // Wait for idle sweeper to reclaim the unused listener.
  await delay(260);
  assert.deepEqual(client.boundLocalPorts(), []);
});

it("falls back from 127.0.0.1 to ::1 when host=localhost targets an IPv6-only remote dev server", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "peer-pf-ipv6-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = new DataDir(dir);
  const tokens = new AccessTokenStore(dataDir);
  const peerToken = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const connections = new CredentialConnections();
  const auth = new AccessAuth(tokens, trust, connections);

  const ipv6DevServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" }).end("ipv6-only-ok");
  });
  t.after(() => ipv6DevServer.close());
  const ipv6Port = await listenHttp(ipv6DevServer, "::1");

  let remotePeerPort = 0;
  const pfServer = new PeerPortForwardServer({
    getBlockedPorts: () => [remotePeerPort],
  });
  const remotePeerServer = createHttpServer((_req, res) => res.writeHead(404).end());
  remotePeerServer.on("upgrade", (req, socket, head) => {
    if (!trust.sameOrigin(req)) {
      socket.destroy();
      return;
    }
    if ((req.url ?? "").split("?")[0] === PEER_PORT_FORWARD_PATH) {
      pfServer.upgrade(req, socket, head, auth);
      return;
    }
    socket.destroy();
  });
  t.after(() => {
    pfServer.close();
    remotePeerServer.close();
    tokens.close();
  });
  remotePeerPort = await listenHttp(remotePeerServer, "127.0.0.1");

  const forwardClient = new PeerPortForwardClient();
  t.after(() => forwardClient.close());
  const peer: PeerPortForwardEndpoint = {
    hostId: remotePeerHostId("peer-v6"),
    record: {
      peerId: "peer-v6",
      name: "IPv6 Peer",
      origin: `http://127.0.0.1:${String(remotePeerPort)}`,
      token: peerToken,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    state: "connected",
    manifest: {
      version: "1.0.0",
      platform: process.platform,
      hostname: "ipv6-peer",
      epoch: "e1",
      projects: [],
      capabilities: { portForward: 1 },
    },
    httpOrigin: () => `http://127.0.0.1:${String(remotePeerPort)}`,
    outboundFetchOptions: () => ({ allowLoopback: true }),
  };

  // Remote dev server listens ONLY on [::1]; forwarding with host="localhost" falls back 127.0.0.1 -> ::1.
  const binding = await forwardClient.ensureForward(peer, "localhost", ipv6Port);
  const res = await fetch(`http://127.0.0.1:${String(binding.localPort)}/`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ipv6-only-ok");
});
