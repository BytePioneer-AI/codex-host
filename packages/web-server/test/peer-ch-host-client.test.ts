import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import { HOST_EXTENSIONS_RPC } from "@codexhost/shared-contracts";
import { PeerChHostClient } from "../src/peer-ch-host-client.ts";
import { PeerHostClient, peerFetch } from "../src/peer-host-client.ts";
import { retryTransientPeerRead } from "../src/peer-request-error.ts";
import { RpcError } from "../src/transport.ts";

it("round-trips rpc, snapshot, respond, projects, and pins over /api/ch/v1/*", async (t) => {
  const token = "peer-ch-secret";
  const epoch = randomUUID();
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "remote-mac",
          epoch,
          projects: [
            { id: "proj-1", name: "App", path: "/remote/app", threadIds: ["t-1", "t-2"] },
            { id: "proj-2", name: "Lib", path: "/remote/lib", threadIds: ["t-3"] },
          ],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
      string,
      unknown
    >;
    requests.push({ path: url.pathname, body });
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/ch/v1/snapshot") {
      res.end(
        JSON.stringify({
          result: {
            cursor: { epoch, sequence: 4 },
            thread: {
              id: String(body.threadId),
              cwd: "/remote/app",
              modelProvider: "codexhost",
              createdAt: 100,
              updatedAt: 200,
              status: { type: "idle" },
              turns: [],
            },
            turnsPage: { data: [], nextCursor: null },
            configuration: {},
            interactions: [],
          },
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/respond") {
      res.end(JSON.stringify({ result: { resolved: true } }));
      return;
    }
    if (url.pathname === "/api/ch/v1/rpc") {
      if (body.method === "codexhost/thread/pins/list") {
        res.end(JSON.stringify({ result: { threadIds: ["t-1", "t-1", "t-2"] } }));
        return;
      }
      if (body.method === "codexhost/thread/tree/read") {
        res.end(JSON.stringify({ result: { parents: { "t-2": "t-1" } } }));
        return;
      }
    }
    res.writeHead(404).end(JSON.stringify({ error: { code: -32601, message: "Not found" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const peer = new PeerHostClient(
    {
      peerId: "peer-1",
      name: "Peer 1",
      origin,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {},
    { allowLoopback: true },
  );
  const host = new PeerChHostClient(peer.chTransport());
  t.after(() => {
    host.close();
    peer.close();
    server.closeAllConnections();
    server.close();
  });

  await peer.probe();

  const tree = await host.request<{ parents: Record<string, string> }>(
    "codexhost/thread/tree/read",
    {},
  );
  assert.deepEqual(tree, { parents: { "t-2": "t-1" } });

  const snapshot = await host.realtime.snapshot("t-1", {
    knownTurns: [{ id: "turn-1", fingerprint: "fp-1" }],
  });
  assert.equal(snapshot.thread.id, "t-1");
  assert.equal(snapshot.cursor.sequence, 4);

  const responded = await host.realtime.respond({
    epoch,
    threadId: "t-1",
    requestId: 7,
    result: { decision: "accept" },
  });
  assert.deepEqual(responded, { resolved: true });

  const projects = await host.projects(["t-2", "t-999"]);
  assert.deepEqual(projects, {
    projects: [
      { id: "proj-1", name: "App", rootPaths: ["/remote/app"] },
      { id: "proj-2", name: "Lib", rootPaths: ["/remote/lib"] },
    ],
    assignments: { "t-2": "proj-1" },
    projectless: [],
  });

  assert.deepEqual(await host.pins(), ["t-1", "t-2"]);
  assert.deepEqual(
    requests.map((r) => r.path),
    ["/api/ch/v1/rpc", "/api/ch/v1/snapshot", "/api/ch/v1/respond", "/api/ch/v1/rpc"],
  );
});

it("dispatches connection+hello, drops malformed NDJSON lines, replays to late subscribers, and signals disconnect", async (t) => {
  const token = "stream-secret";
  const epoch = randomUUID();
  let streamRes: ServerResponse | undefined;
  let streamReady = Promise.withResolvers<undefined>();
  let failStreams = false;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "stream-peer",
          epoch,
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      if (failStreams) {
        res.writeHead(503).end();
        return;
      }
      streamRes = res;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      streamReady.resolve(undefined);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const peer = new PeerHostClient(
    {
      peerId: "stream-peer",
      name: "Stream Peer",
      origin,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {},
    { allowLoopback: true, reconnectGraceMs: 40, fastReconnectDelayMs: 20 },
  );
  const host = new PeerChHostClient(peer.chTransport());
  t.after(() => {
    host.close();
    peer.close();
    server.closeAllConnections();
    server.close();
  });

  const earlyEvents: HostClientUpdate[] = [];
  host.realtime.subscribe((event) => earlyEvents.push(event));
  // Initial offline connection state delivered immediately.
  assert.deepEqual(earlyEvents, [{ type: "connection", online: false }]);

  void peer.start();
  await streamReady.promise;
  assert.ok(streamRes);

  // Send first hello, malformed JSON, schema-invalid event, and a valid changed event.
  streamRes.write(
    JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true }) +
      "\n",
  );
  streamRes.write("{not-valid-json\n");
  streamRes.write(JSON.stringify({ type: "unknown-event", cursor: { epoch, sequence: 2 } }) + "\n");
  streamRes.write(
    JSON.stringify({
      type: "changed",
      cursor: { epoch, sequence: 3 },
      threadId: "thread-1",
      method: "turn/completed",
    }) + "\n",
  );

  for (let i = 0; i < 40 && earlyEvents.length < 4; i++) await sleep(20);
  assert.deepEqual(earlyEvents, [
    { type: "connection", online: false },
    { type: "connection", online: true },
    { type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true },
    {
      type: "changed",
      cursor: { epoch, sequence: 3 },
      threadId: "thread-1",
      method: "turn/completed",
    },
  ]);

  // Late subscriber immediately receives connection: true + hello with latest cursor (reset: false).
  const lateEvents: HostClientUpdate[] = [];
  host.realtime.subscribe((event) => lateEvents.push(event));
  assert.deepEqual(lateEvents, [
    { type: "connection", online: true },
    { type: "hello", version: 1, cursor: { epoch, sequence: 3 }, reset: false },
  ]);

  // Disconnect emits connection: false.
  failStreams = true;
  streamReady = Promise.withResolvers<undefined>();
  streamRes.end();
  for (
    let i = 0;
    i < 40 && !lateEvents.some((e) => e.type === "connection" && e.online === false);
    i++
  ) {
    await sleep(20);
  }
  assert.deepEqual(lateEvents.at(-1), { type: "connection", online: false });
  assert.deepEqual(earlyEvents.at(-1), { type: "connection", online: false });
});

it("strips new extension tracking RPC params for legacy peers without extensionUpdateTracking capability", async () => {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  let capabilities: { extensionUpdateTracking?: 1 } | undefined;
  const host = new PeerChHostClient({
    post: async <T>(_route: "rpc" | "snapshot" | "respond", body: object) => {
      sent.push(body as { method: string; params: Record<string, unknown> });
      return { ok: true } as T;
    },
    subscribe: () => () => {},
    manifest: () => ({
      version: "0.34.0",
      platform: "darwin",
      hostname: "legacy-peer",
      epoch: randomUUID(),
      projects: [],
      ...(capabilities ? { capabilities } : {}),
    }),
  });

  await host.request(HOST_EXTENSIONS_RPC.list, { includeOperations: true });
  await host.request(HOST_EXTENSIONS_RPC.update, {
    id: "ext-a",
    expectedDigest: "a".repeat(64),
    expectedVersion: "2.0.0",
  });
  assert.deepEqual(sent, [
    { method: HOST_EXTENSIONS_RPC.list, params: {} },
    {
      method: HOST_EXTENSIONS_RPC.update,
      params: { id: "ext-a", expectedDigest: "a".repeat(64) },
    },
  ]);

  sent.length = 0;
  capabilities = { extensionUpdateTracking: 1 };
  await host.request(HOST_EXTENSIONS_RPC.list, { includeOperations: true });
  await host.request(HOST_EXTENSIONS_RPC.update, {
    id: "ext-a",
    expectedDigest: "a".repeat(64),
    expectedVersion: "2.0.0",
  });
  assert.deepEqual(sent, [
    { method: HOST_EXTENSIONS_RPC.list, params: { includeOperations: true } },
    {
      method: HOST_EXTENSIONS_RPC.update,
      params: { id: "ext-a", expectedDigest: "a".repeat(64), expectedVersion: "2.0.0" },
    },
  ]);
  host.close();
});

it("keeps peer state connected during reconnectGraceMs on transient drops and marks offline once grace expires or auth fails", async (t) => {
  const token = "grace-secret";
  const epoch = randomUUID();
  let streamRes: ServerResponse | undefined;
  let mode: "ok" | "fail-503" | "fail-401" = "ok";
  let streamConnections = 0;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "grace-peer",
          epoch,
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      if (mode === "fail-503") {
        res.writeHead(503).end();
        return;
      }
      if (mode === "fail-401") {
        res.writeHead(401).end();
        return;
      }
      streamConnections += 1;
      streamRes = res;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        JSON.stringify({
          type: "hello",
          version: 1,
          cursor: { epoch, sequence: streamConnections },
          reset: streamConnections === 1,
        }) + "\n",
      );
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const observedStates: string[] = [];
  const peer = new PeerHostClient(
    {
      peerId: "grace-peer",
      name: "Grace Peer",
      origin,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {
      observedStates.push(peer.state);
    },
    { allowLoopback: true, reconnectGraceMs: 220, fastReconnectDelayMs: 25 },
  );
  const events: HostClientUpdate[] = [];
  peer.subscribe((event) => events.push(event));
  t.after(() => {
    peer.close();
    server.closeAllConnections();
    server.close();
  });

  void peer.start();
  for (let i = 0; i < 50 && peer.state !== "connected"; i++) await sleep(15);
  assert.equal(peer.state, "connected");
  assert.equal(peer.isStreamOnline, true);

  // 1) Transient drop recovered within grace window must NEVER emit offline or connection: false.
  observedStates.length = 0;
  events.length = 0;
  streamRes!.end();
  for (let i = 0; i < 50 && streamConnections < 2; i++) await sleep(15);
  await sleep(30);
  assert.equal(streamConnections, 2);
  assert.equal(peer.state, "connected");
  assert.equal(peer.isStreamOnline, true);
  assert.equal(
    observedStates.includes("offline"),
    false,
    `transient reconnect should stay calm, saw states: ${observedStates.join(",")}`,
  );
  assert.equal(
    events.some((e) => e.type === "connection" && e.online === false),
    false,
    "transient reconnect must not emit connection: false",
  );
  assert.ok(events.some((e) => e.type === "hello" && e.cursor.sequence === 2));

  // 2) Prolonged disconnect beyond reconnectGraceMs stays connected initially, then emits offline.
  mode = "fail-503";
  observedStates.length = 0;
  events.length = 0;
  streamRes!.end();
  await sleep(50);
  assert.equal(peer.state, "connected", "should remain connected during grace window");
  assert.equal(peer.isStreamOnline, true);

  for (let i = 0; i < 40 && peer.state !== "offline"; i++) await sleep(20);
  assert.equal(peer.state, "offline");
  assert.equal(peer.isStreamOnline, false);
  assert.ok(observedStates.includes("offline"));
  assert.ok(events.some((e) => e.type === "connection" && e.online === false));

  // Recover back to connected, then verify permanent auth error bypasses grace immediately.
  mode = "ok";
  for (let i = 0; i < 60 && peer.state !== "connected"; i++) await sleep(25);
  assert.equal(peer.state, "connected");

  mode = "fail-401";
  events.length = 0;
  const authDropStart = Date.now();
  streamRes!.end();
  for (let i = 0; i < 30 && peer.state !== "auth-error"; i++) await sleep(10);
  assert.equal(peer.state, "auth-error");
  assert.equal(peer.isStreamOnline, false);
  assert.ok(
    Date.now() - authDropStart < 200,
    "permanent auth error must transition immediately without waiting for reconnectGraceMs",
  );
  assert.ok(events.some((e) => e.type === "connection" && e.online === false));
});

it("preserves grace on transient manifest 503 during epoch change and skips grace on PeerHostPolicyError", async (t) => {
  const token = "grace-manifest-secret";
  const epoch1 = randomUUID();
  const epoch2 = randomUUID();
  let epoch = epoch1;
  let manifestMode: "ok" | "fail-503" = "ok";
  let streamRes: ServerResponse | undefined;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      if (manifestMode === "fail-503") {
        res.writeHead(503).end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "manifest-grace-peer",
          epoch,
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      streamRes = res;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        JSON.stringify({
          type: "hello",
          version: 1,
          cursor: { epoch, sequence: 1 },
          reset: true,
        }) + "\n",
      );
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  const observedStates: string[] = [];
  const peer = new PeerHostClient(
    {
      peerId: "grace-manifest-peer",
      name: "Grace Manifest Peer",
      origin,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {
      observedStates.push(peer.state);
    },
    { allowLoopback: true, reconnectGraceMs: 400, fastReconnectDelayMs: 20 },
  );
  const events: HostClientUpdate[] = [];
  peer.subscribe((event) => events.push(event));
  t.after(() => {
    peer.close();
    server.closeAllConnections();
    server.close();
  });

  void peer.start();
  for (let i = 0; i < 50 && peer.state !== "connected"; i++) await sleep(15);
  assert.equal(peer.state, "connected");

  // Transient 503 on manifest verification for a new epoch must keep grace active and reject the unverified epoch.
  observedStates.length = 0;
  events.length = 0;
  epoch = epoch2;
  manifestMode = "fail-503";
  streamRes!.end();
  await sleep(60);
  assert.equal(peer.state, "connected");
  assert.equal(peer.isStreamOnline, true);
  assert.equal(observedStates.includes("offline"), false);
  assert.equal(
    events.some((e) => e.type === "connection" && e.online === false),
    false,
  );
  assert.equal(
    events.some((e) => e.type === "hello" && e.cursor.epoch === epoch2),
    false,
  );

  // Once manifest recovers within grace, the new epoch is verified and accepted without ever going offline.
  manifestMode = "ok";
  for (
    let i = 0;
    i < 50 &&
    (peer.manifest?.epoch !== epoch2 ||
      !events.some((e) => e.type === "hello" && e.cursor.epoch === epoch2));
    i++
  ) {
    await sleep(15);
  }
  assert.equal(peer.manifest?.epoch, epoch2);
  assert.equal(peer.state, "connected");
  assert.equal(observedStates.includes("offline"), false);
  assert.ok(events.some((e) => e.type === "hello" && e.cursor.epoch === epoch2));

  // peerFetch must preserve PeerHostPolicyError classification on the wrapped RpcError.
  await assert.rejects(
    () =>
      peerFetch(
        {
          peerId: "policy-peer",
          name: "Policy Peer",
          origin: `http://rebind.corp.example:${port}`,
          token,
          enabled: true,
          createdAt: "now",
          updatedAt: "now",
        },
        "/api/ch/v1/events",
        {
          allowLoopback: false,
          dnsLookup: async () => [{ address: "127.0.0.1", family: 4 as const }],
        },
      ),
    (err: unknown) =>
      err instanceof RpcError &&
      err.code === "remote/request-failed" &&
      (err.details as { errorType?: unknown } | undefined)?.errorType === "PeerHostPolicyError",
  );

  // PeerHostPolicyError during stream refresh/reconnect must bypass reconnectGraceMs immediately.
  const proxyServer = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/");
    const forward = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: { ...req.headers, host: parsed.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    forward.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(forward);
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  const prevProxyEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  process.env.HTTP_PROXY = `http://127.0.0.1:${(proxyServer.address() as { port: number }).port}`;
  delete process.env.http_proxy;
  process.env.NO_PROXY = "";
  delete process.env.no_proxy;

  let allowPolicy = true;
  const policyPeer = new PeerHostClient(
    {
      peerId: "policy-stream-peer",
      name: "Policy Stream Peer",
      origin: `http://rebind.corp.example:${port}`,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {},
    {
      allowLoopback: false,
      reconnectGraceMs: 2_000,
      fastReconnectDelayMs: 20,
      manifestRefreshIntervalMs: 25,
      dnsLookup: async () =>
        allowPolicy
          ? [{ address: "192.0.2.10", family: 4 as const }]
          : [{ address: "127.0.0.1", family: 4 as const }],
    },
  );
  t.after(() => {
    policyPeer.close();
    proxyServer.closeAllConnections();
    proxyServer.close();
    for (const [key, val] of Object.entries(prevProxyEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  void policyPeer.start();
  for (let i = 0; i < 60 && policyPeer.state !== "connected"; i++) await sleep(15);
  assert.equal(policyPeer.state, "connected");

  allowPolicy = false;
  const policyStart = Date.now();
  await sleep(35);
  streamRes!.write("\n");
  for (let i = 0; i < 40 && policyPeer.state !== "offline"; i++) await sleep(10);
  assert.equal(policyPeer.state, "offline");
  assert.equal(policyPeer.isStreamOnline, false);
  assert.ok(
    Date.now() - policyStart < 500,
    "PeerHostPolicyError must bypass reconnectGraceMs immediately",
  );
});

it("marks only a projectless allocation failure as not having created a Thread", async (t) => {
  const token = "projectless-secret";
  const epoch = randomUUID();
  let failure = { code: -32081, message: "Projectless workspace could not be allocated: EACCES" };
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    for await (const _ of req);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "projectless-peer",
          epoch,
          projects: [],
          capabilities: { projectlessWorkspaces: 1 },
        }),
      );
      return;
    }
    res.writeHead(400).end(JSON.stringify({ error: failure }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const peer = new PeerHostClient(
    {
      peerId: "projectless-peer",
      name: "Projectless Peer",
      origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {},
    { allowLoopback: true },
  );
  t.after(() => {
    peer.close();
    server.closeAllConnections();
    server.close();
  });
  await peer.probe();
  const start = () =>
    peer.call({
      kind: "startSelected",
      hostId: "remote-peer:projectless-peer",
      epoch,
      projectlessWorkspace: { prompt: "a new task" },
      harnessId: "codex",
      model: "gpt-test",
    });

  await assert.rejects(start(), (error: RpcError) => {
    assert.equal(error.code, "remote/request-failed");
    assert.deepEqual(error.details, { httpStatus: 400, hostCode: -32081, threadNotCreated: true });
    return true;
  });
  // Other creation failures leave the outcome uncertain, so they stay non-retryable.
  failure = { code: -32602, message: "Invalid projectless workspace choice" };
  await assert.rejects(start(), (error: RpcError) => {
    assert.deepEqual(error.details, { httpStatus: 400, hostCode: -32602 });
    return true;
  });
});

it("retries transient 502/503/504 on idempotent reads, exhausts bounded retries on persistent 502, and never retries write RPCs or respond", async (t) => {
  const token = "peer-retry-secret";
  const epoch = randomUUID();
  let snapshotMode: "transient-502" | "persistent-502" | "ok" = "transient-502";
  let snapshotAttempts = 0;
  let turnsListAttempts = 0;
  let turnStartAttempts = 0;
  let respondAttempts = 0;

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "remote-mac",
          epoch,
          projects: [],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
      string,
      unknown
    >;

    if (url.pathname === "/api/ch/v1/snapshot") {
      snapshotAttempts += 1;
      if (
        snapshotMode === "persistent-502" ||
        (snapshotMode === "transient-502" && snapshotAttempts === 1)
      ) {
        res.writeHead(502, { "content-type": "text/plain" }).end("Relay v2 session unavailable");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          result: {
            cursor: { epoch, sequence: 7 },
            thread: {
              id: String(body.threadId),
              cwd: "/remote/app",
              modelProvider: "codexhost",
              createdAt: 100,
              updatedAt: 200,
              status: { type: "idle" },
              turns: [],
            },
            turnsPage: { data: [], nextCursor: null },
            configuration: {},
            interactions: [],
          },
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/rpc") {
      if (body.method === "thread/turns/list") {
        turnsListAttempts += 1;
        if (turnsListAttempts === 1) {
          res.writeHead(503, { "content-type": "text/plain" }).end("temporary 503");
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ result: { data: [], nextCursor: null } }));
        return;
      }
      if (body.method === "turn/start") {
        turnStartAttempts += 1;
        res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway");
        return;
      }
    }
    if (url.pathname === "/api/ch/v1/respond") {
      respondAttempts += 1;
      res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway");
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const peer = new PeerHostClient(
    {
      peerId: "retry-peer",
      name: "Retry Peer",
      origin,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {},
    { allowLoopback: true },
  );
  const host = new PeerChHostClient(peer.chTransport());
  t.after(() => {
    host.close();
    peer.close();
    server.closeAllConnections();
    server.close();
  });

  await peer.probe();

  // 1) Transient 502 on snapshot retries and succeeds without surfacing an error.
  const snap = await host.realtime.snapshot("t-1");
  assert.equal(snap.thread.id, "t-1");
  assert.equal(snapshotAttempts, 2);

  // 2) Transient 503 on idempotent history page read retries and succeeds.
  const page = await host.request<{ data: unknown[]; nextCursor: string | null }>(
    "thread/turns/list",
    { threadId: "t-1", cursor: null, limit: 5 },
  );
  assert.deepEqual(page, { data: [], nextCursor: null });
  assert.equal(turnsListAttempts, 2);

  // 3) Persistent 502 exhausts bounded retries (initial + 2 retries = 3 attempts) and throws HTTP 502.
  snapshotAttempts = 0;
  snapshotMode = "persistent-502";
  await assert.rejects(
    () => host.realtime.snapshot("t-1"),
    (err: unknown) =>
      err instanceof RpcError &&
      err.code === "remote/request-failed" &&
      err.message === "Remote peer returned HTTP 502" &&
      (err.details as { httpStatus?: unknown }).httpStatus === 502,
  );
  assert.equal(snapshotAttempts, 3);

  // 4) Write RPC (turn/start) and respond NEVER retry on 502.
  await assert.rejects(
    () => host.request("turn/start", { threadId: "t-1", input: [] }),
    (err: unknown) =>
      err instanceof RpcError &&
      err.code === "remote/request-failed" &&
      (err.details as { httpStatus?: unknown }).httpStatus === 502,
  );
  assert.equal(turnStartAttempts, 1);

  await assert.rejects(
    () =>
      host.realtime.respond({
        epoch,
        threadId: "t-1",
        requestId: 1,
        result: { decision: "accept" },
      }),
    (err: unknown) =>
      err instanceof RpcError &&
      err.code === "remote/request-failed" &&
      (err.details as { httpStatus?: unknown }).httpStatus === 502,
  );
  assert.equal(respondAttempts, 1);
});

it("bounds retryTransientPeerRead backoff and follow-up attempt timeouts to the caller deadline", async () => {
  const controller = new AbortController();
  const transient502 = new RpcError("remote/request-failed", "Remote peer returned HTTP 502", {
    httpStatus: 502,
  });

  // Remaining budget below backoff delay fails immediately without launching another attempt.
  let attempts = 0;
  const startShort = Date.now();
  await assert.rejects(
    () =>
      retryTransientPeerRead(
        "rpc",
        { method: "thread/read" },
        () => true,
        controller.signal,
        async (timeoutMs) => {
          attempts += 1;
          assert.equal(timeoutMs, 100);
          await sleep(60);
          throw transient502;
        },
        [80],
        100,
      ),
    (err: unknown) => err === transient502,
  );
  assert.equal(attempts, 1);
  assert.ok(Date.now() - startShort < 250);

  // Follow-up attempt receives the remaining budget after the first attempt and backoff delay.
  const seenTimeouts: Array<number | undefined> = [];
  const value = await retryTransientPeerRead(
    "rpc",
    { method: "thread/read" },
    () => true,
    controller.signal,
    async (timeoutMs) => {
      seenTimeouts.push(timeoutMs);
      if (seenTimeouts.length === 1) {
        await sleep(30);
        throw transient502;
      }
      return "ok";
    },
    [30],
    300,
  );
  assert.equal(value, "ok");
  assert.equal(seenTimeouts.length, 2);
  assert.equal(seenTimeouts[0], 300);
  assert.ok(
    seenTimeouts[1] !== undefined && seenTimeouts[1] > 0 && seenTimeouts[1] <= 260,
    `expected reduced retry timeout, got ${String(seenTimeouts[1])}`,
  );
});
