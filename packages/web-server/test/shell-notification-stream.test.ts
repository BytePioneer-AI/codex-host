import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import webpush from "web-push";

import { AccessTokenStore } from "../src/access-tokens.ts";
import { createWebNotificationStack } from "../src/apns-push.ts";
import { AccessAuth, CredentialConnections, LOCAL_CREDENTIAL } from "../src/auth.ts";
import { remoteGroupRoomId } from "../src/groups.ts";
import type { PushMessage } from "../src/push.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import {
  RELAY_V2_BRIDGE_HEADER,
  RequestTrust,
  relayV2BridgeHeaderValue,
} from "../src/request-trust.ts";
import {
  isLocalShellNotificationRequest,
  SHELL_NOTIFICATION_STREAM_PATH,
  ShellNotificationStream,
  type ShellNotificationEvent,
  type ShellNotificationStreamOptions,
} from "../src/shell-notification-stream.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

interface SseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data?: string;
  readonly comment?: string;
}

class SseReader {
  private buffer = "";
  private readonly queue: SseFrame[] = [];
  private readonly waiters: Array<(frame: SseFrame) => void> = [];
  private ended = false;
  private endResolvers: Array<() => void> = [];

  constructor(private readonly response: IncomingMessage) {
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.parse();
    });
    const finish = () => {
      this.ended = true;
      for (const resolve of this.endResolvers) resolve();
      this.endResolvers = [];
    };
    response.once("end", finish);
    response.once("close", finish);
  }

  private parse(): void {
    while (true) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx < 0) return;
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const frame = parseSseBlock(raw);
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter(frame);
      else this.queue.push(frame);
    }
  }

  async next(timeoutMs = 2_000): Promise<SseFrame> {
    const existing = this.queue.shift();
    if (existing !== undefined) return existing;
    return await new Promise<SseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(onFrame);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("timed out waiting for SSE frame"));
      }, timeoutMs);
      const onFrame = (frame: SseFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiters.push(onFrame);
    });
  }

  async waitClosed(timeoutMs = 2_000): Promise<void> {
    if (this.ended) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for stream close")),
        timeoutMs,
      );
      this.endResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function parseSseBlock(block: string): SseFrame {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  let comment: string | undefined;
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) {
      comment = line.slice(1).trim();
    } else if (line.startsWith("id:")) {
      id = line.slice("id:".length).trim();
    } else if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trimStart());
    }
  }
  return {
    ...(id === undefined ? {} : { id }),
    ...(event === undefined ? {} : { event }),
    ...(dataLines.length === 0 ? {} : { data: dataLines.join("\n") }),
    ...(comment === undefined ? {} : { comment }),
  };
}

async function createStreamServer(
  t: TestContext,
  options: {
    authEnabled?: boolean;
    streamOptions?: ShellNotificationStreamOptions;
    trustedProxies?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "codexhost-shell-sse-"));
  const data = new DataDir(root);
  const authEnabled = options.authEnabled ?? true;
  const accessTokens = authEnabled
    ? new AccessTokenStore(data, { token: "local-test-secret-token-123456" })
    : undefined;
  const connections = new CredentialConnections();
  const trust = new RequestTrust(options.trustedProxies);
  const auth = accessTokens ? new AccessAuth(accessTokens, trust, connections) : undefined;
  const stream = new ShellNotificationStream(options.streamOptions);
  if (accessTokens !== undefined) {
    accessTokens.onRevoked((id) => {
      connections.revoke(id);
      stream.revokeCredential(id);
    });
  }
  const server: Server = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      let requestAuth;
      if (auth !== undefined) {
        const admission = await auth.gate(request, response, pathname);
        if (admission.handled) return;
        requestAuth = admission.auth;
      }
      if (pathname === SHELL_NOTIFICATION_STREAM_PATH) {
        stream.serve(request, response, trust, auth !== undefined, requestAuth);
        return;
      }
      response.writeHead(404).end();
    })();
  });
  stream.attachServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    stream.close();
    accessTokens?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  const open = (
    opts: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
      token?: string | null;
    } = {},
  ) =>
    new Promise<{
      req: ReturnType<typeof httpRequest>;
      res: IncomingMessage;
      bodyText: () => Promise<string>;
    }>((resolve, reject) => {
      const token = opts.token === undefined ? accessTokens?.localToken : (opts.token ?? undefined);
      const headers: Record<string, string> = {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...opts.headers,
      };
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          agent: false,
          method: opts.method ?? "GET",
          path: opts.path ?? SHELL_NOTIFICATION_STREAM_PATH,
          headers,
        },
        (res) => {
          const bodyText = () =>
            new Promise<string>((resolveBody) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.once("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
            });
          resolve({ req, res, bodyText });
        },
      );
      req.once("error", reject);
      req.end();
    });

  return { data, accessTokens, connections, trust, stream, server, port, open };
}

function sampleMessage(seq: number, overrides: Partial<PushMessage> = {}): PushMessage {
  return {
    kind: "turn",
    title: `Task ${String(seq)}`,
    body: "已回复",
    tag: `session-${String(seq)}`,
    sessionId: `session-${String(seq)}`,
    url: `./?session=session-${String(seq)}`,
    ...overrides,
  };
}

it("enforces strict local loopback authentication and rejects remote, proxy, relay, cross-origin, query-token, and --no-auth requests", async (t) => {
  // Pure predicate unit checks for direct trust boundaries (non-loopback socket, relay, proxy headers, cross-origin, --no-auth).
  const trust = new RequestTrust("10.0.0.5");
  const makeReq = (
    headers: Record<string, string> = {
      host: "127.0.0.1:4400",
      authorization: "Bearer local-test-token",
    },
    socket: Partial<Socket> = { remoteAddress: "127.0.0.1", localPort: 4400 },
  ) => ({ headers, socket }) as unknown as IncomingMessage;

  const localAuth = { credential: LOCAL_CREDENTIAL, local: true };
  assert.equal(isLocalShellNotificationRequest(makeReq(), trust, true, localAuth), true);
  assert.equal(
    isLocalShellNotificationRequest(makeReq({ host: "127.0.0.1:4400" }), trust, true, localAuth),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq({ host: "127.0.0.1:4400", authorization: "Bearer   " }),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq({ host: "127.0.0.1:4400", authorization: "Basic abc" }),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  assert.equal(isLocalShellNotificationRequest(makeReq(), trust, false, undefined), false);
  assert.equal(isLocalShellNotificationRequest(makeReq(), trust, false, localAuth), false);
  assert.equal(
    isLocalShellNotificationRequest(makeReq(), trust, true, {
      credential: "remote-id",
      local: false,
    }),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq(
        { host: "127.0.0.1:4400", authorization: "Bearer local-test-token" },
        { remoteAddress: "192.168.1.50", localPort: 4400 },
      ),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq({
        host: "127.0.0.1:4400",
        authorization: "Bearer local-test-token",
        "x-forwarded-for": "1.2.3.4",
      }),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq({
        host: "127.0.0.1:4400",
        authorization: "Bearer local-test-token",
        forwarded: "for=1.2.3.4",
      }),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq({
        host: "127.0.0.1:4400",
        authorization: "Bearer local-test-token",
        [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue(),
      }),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  assert.equal(
    isLocalShellNotificationRequest(
      makeReq({
        host: "127.0.0.1:4400",
        authorization: "Bearer local-test-token",
        origin: "https://evil.example",
      }),
      trust,
      true,
      localAuth,
    ),
    false,
  );
  const relayReq = makeReq();
  trust.relaySockets.set(relayReq.socket, {
    address: "203.0.113.10",
    origin: "https://relay.example",
  });
  assert.equal(isLocalShellNotificationRequest(relayReq, trust, true, localAuth), false);

  // Live HTTP checks with auth enabled.
  const srv = await createStreamServer(t);
  const remoteToken = srv.accessTokens!.current().secret;

  const unauth = await srv.open({ token: null });
  assert.equal(unauth.res.statusCode, 401);
  await unauth.bodyText();

  // Valid local session cookie without Authorization: Bearer header must be rejected.
  const cookieOnlyGet = await srv.open({
    token: null,
    headers: { cookie: `codexhost_token=${encodeURIComponent(srv.accessTokens!.localToken)}` },
  });
  assert.equal(cookieOnlyGet.res.statusCode, 403);
  await cookieOnlyGet.bodyText();

  const cookieOnlyDelete = await srv.open({
    method: "DELETE",
    token: null,
    headers: { cookie: `codexhost_token=${encodeURIComponent(srv.accessTokens!.localToken)}` },
  });
  assert.equal(cookieOnlyDelete.res.statusCode, 403);
  await cookieOnlyDelete.bodyText();

  const remote = await srv.open({ token: remoteToken });
  assert.equal(remote.res.statusCode, 403);
  await remote.bodyText();

  const proxied = await srv.open({ headers: { "x-forwarded-for": "203.0.113.9" } });
  // auth.gate rejects local token on forwarded requests with 401 before reaching stream handler.
  assert.equal(proxied.res.statusCode, 401);
  await proxied.bodyText();

  const relayed = await srv.open({
    headers: { [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue() },
  });
  assert.equal(relayed.res.statusCode, 401);
  await relayed.bodyText();

  const crossOrigin = await srv.open({ headers: { origin: "https://evil.example" } });
  assert.equal(crossOrigin.res.statusCode, 403);
  await crossOrigin.bodyText();

  const queryToken = await srv.open({
    path: `${SHELL_NOTIFICATION_STREAM_PATH}?token=secret-must-not-leak`,
  });
  assert.equal(queryToken.res.statusCode, 400);
  const queryTokenBody = await queryToken.bodyText();
  assert.equal(queryTokenBody.includes("secret-must-not-leak"), false);

  const wrongMethod = await srv.open({ method: "POST" });
  assert.equal(wrongMethod.res.statusCode, 405);
  assert.equal(wrongMethod.res.headers.allow, "GET, DELETE");
  await wrongMethod.bodyText();

  assert.equal(srv.stream.clientCount, 0, "rejected requests must never increment clientCount");

  // Live HTTP check with --no-auth mode explicitly rejected with 403.
  const noAuthSrv = await createStreamServer(t, { authEnabled: false });
  const noAuthRes = await noAuthSrv.open({ token: null });
  assert.equal(noAuthRes.res.statusCode, 403);
  await noAuthRes.bodyText();
  assert.equal(noAuthSrv.stream.clientCount, 0);
});

it("sends required SSE headers, ready handshake, live events, Last-Event-ID bounded replay, reset, and ping heartbeats", async (t) => {
  const srv = await createStreamServer(t, {
    streamOptions: {
      streamEpoch: "aa11bb22cc33dd44",
      replayLimit: 3,
      heartbeatIntervalMs: 40,
    },
  });

  // 1. Fresh connection gets headers + ready frame + live event + heartbeat.
  const first = await srv.open();
  assert.equal(first.res.statusCode, 200);
  assert.equal(first.res.headers["content-type"], "text/event-stream; charset=utf-8");
  assert.equal(first.res.headers["cache-control"], "no-store");
  assert.equal(first.res.headers["x-accel-buffering"], "no");
  assert.equal(first.res.headers["content-encoding"], undefined);
  assert.equal(srv.stream.clientCount, 1);

  const reader1 = new SseReader(first.res);
  const ready = await reader1.next();
  assert.equal(ready.event, "ready");
  assert.equal(ready.id, "aa11bb22cc33dd44:0");
  assert.deepEqual(JSON.parse(ready.data!), { cursor: "aa11bb22cc33dd44:0" });

  const published1 = srv.stream.publish("ev-1", sampleMessage(1));
  assert.equal(published1?.cursor, "aa11bb22cc33dd44:1");

  let nextFrame = await reader1.next();
  while (nextFrame.comment === "ping") nextFrame = await reader1.next();
  assert.equal(nextFrame.event, "notification");
  assert.equal(nextFrame.id, "aa11bb22cc33dd44:1");
  const payload1 = JSON.parse(nextFrame.data!) as ShellNotificationEvent;
  assert.deepEqual(payload1, {
    eventId: "ev-1",
    cursor: "aa11bb22cc33dd44:1",
    message: sampleMessage(1),
  });

  // Verify heartbeat comment frame arrives.
  const ping = await reader1.next();
  assert.equal(ping.comment, "ping");

  // Disconnect client 1 and verify immediate cleanup.
  first.req.destroy();
  await delay(30);
  assert.equal(srv.stream.clientCount, 0);

  // 2. Publish 2 more events while disconnected (buffer now has seq 1, 2, 3 -> capacity 3).
  srv.stream.publish("ev-2", sampleMessage(2));
  srv.stream.publish("ev-3", sampleMessage(3));

  // Reconnect with Last-Event-ID = seq 1 -> ready at seq 1, then replay seq 2 and seq 3 in order.
  const resumed = await srv.open({ headers: { "last-event-id": "aa11bb22cc33dd44:1" } });
  assert.equal(resumed.res.statusCode, 200);
  const reader2 = new SseReader(resumed.res);
  const resumedReady = await reader2.next();
  assert.equal(resumedReady.event, "ready");
  assert.deepEqual(JSON.parse(resumedReady.data!), { cursor: "aa11bb22cc33dd44:1" });

  const replayed2 = await reader2.next();
  const replayed3 = await reader2.next();
  assert.equal(replayed2.event, "notification");
  assert.equal((JSON.parse(replayed2.data!) as ShellNotificationEvent).eventId, "ev-2");
  assert.equal(
    (JSON.parse(replayed2.data!) as ShellNotificationEvent).cursor,
    "aa11bb22cc33dd44:2",
  );
  assert.equal(replayed3.event, "notification");
  assert.equal((JSON.parse(replayed3.data!) as ShellNotificationEvent).eventId, "ev-3");
  assert.equal(
    (JSON.parse(replayed3.data!) as ShellNotificationEvent).cursor,
    "aa11bb22cc33dd44:3",
  );
  resumed.req.destroy();
  await delay(30);

  // 3. Publish seq 4 (evicts seq 1; buffer now holds seq 2, 3, 4).
  srv.stream.publish("ev-4", sampleMessage(4));

  // seq 0 is now expired (missed seq 1) -> must send reset.
  const expired = await srv.open({ headers: { "last-event-id": "aa11bb22cc33dd44:0" } });
  const readerExpired = new SseReader(expired.res);
  const resetExpired = await readerExpired.next();
  assert.equal(resetExpired.event, "reset");
  assert.equal(resetExpired.id, "aa11bb22cc33dd44:4");
  assert.deepEqual(JSON.parse(resetExpired.data!), { cursor: "aa11bb22cc33dd44:4" });
  expired.req.destroy();

  // seq 1 is still exact lower boundary (missed seq 2, 3, 4, all in buffer) -> replays 2, 3, 4.
  const boundary = await srv.open({ headers: { "last-event-id": "aa11bb22cc33dd44:1" } });
  const readerBoundary = new SseReader(boundary.res);
  assert.equal((await readerBoundary.next()).event, "ready");
  assert.equal(
    (JSON.parse((await readerBoundary.next()).data!) as ShellNotificationEvent).eventId,
    "ev-2",
  );
  assert.equal(
    (JSON.parse((await readerBoundary.next()).data!) as ShellNotificationEvent).eventId,
    "ev-3",
  );
  assert.equal(
    (JSON.parse((await readerBoundary.next()).data!) as ShellNotificationEvent).eventId,
    "ev-4",
  );
  boundary.req.destroy();

  // Cross-restart / different epoch -> must send reset.
  const restarted = await srv.open({ headers: { "last-event-id": "deadbeef00000000:2" } });
  const readerRestarted = new SseReader(restarted.res);
  const resetRestarted = await readerRestarted.next();
  assert.equal(resetRestarted.event, "reset");
  assert.deepEqual(JSON.parse(resetRestarted.data!), { cursor: "aa11bb22cc33dd44:4" });
  restarted.req.destroy();
  await delay(30);
  assert.equal(srv.stream.clientCount, 0);
});

it("enforces connection limits, max event bytes, slow-consumer backpressure disconnect, credential revocation, and server close", async (t) => {
  // 1. Connection limit (429) and max event bytes.
  const srv = await createStreamServer(t, {
    streamOptions: {
      maxConnections: 2,
      maxEventBytes: 320,
      heartbeatIntervalMs: 60_000,
    },
  });

  const c1 = await srv.open();
  const c2 = await srv.open();
  assert.equal(c1.res.statusCode, 200);
  assert.equal(c2.res.statusCode, 200);
  assert.equal(srv.stream.clientCount, 2);

  const c3 = await srv.open();
  assert.equal(c3.res.statusCode, 429);
  assert.equal(c3.res.headers["retry-after"], "5");
  await c3.bodyText();
  assert.equal(srv.stream.clientCount, 2);

  // Oversized event is dropped without advancing cursor or delivering to clients.
  const reader1 = new SseReader(c1.res);
  await reader1.next(); // ready
  const cursorBefore = srv.stream.currentCursor;
  const dropped = srv.stream.publish("ev-huge", sampleMessage(99, { title: "X".repeat(500) }));
  assert.equal(dropped, undefined);
  assert.equal(srv.stream.currentCursor, cursorBefore);

  const accepted = srv.stream.publish("ev-small", sampleMessage(1));
  assert.notEqual(accepted, undefined);
  const delivered = await reader1.next();
  assert.equal((JSON.parse(delivered.data!) as ShellNotificationEvent).eventId, "ev-small");

  // Credential revocation immediately drops matching connections and decrements clientCount.
  srv.stream.revokeCredential(LOCAL_CREDENTIAL);
  assert.equal(srv.stream.clientCount, 0);
  await reader1.waitClosed();
  c1.req.destroy();
  c2.req.destroy();

  // Re-open after revocation cleanup, then close server -> immediately releases stream clients.
  const c4 = await srv.open();
  assert.equal(c4.res.statusCode, 200);
  assert.equal(srv.stream.clientCount, 1);
  const reader4 = new SseReader(c4.res);
  await reader4.next(); // ready
  await new Promise<void>((resolve) => srv.server.close(() => resolve()));
  assert.equal(srv.stream.clientCount, 0);
  await reader4.waitClosed();
  c4.req.destroy();

  // 2. Slow-consumer backpressure active disconnect (deterministic fake response).
  const backpressureStream = new ShellNotificationStream({
    maxPendingBytes: 256,
    backpressureTimeoutMs: 40,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => backpressureStream.close());
  const trust = new RequestTrust(undefined);
  const makeFakeConnection = (options: { stallWrite?: boolean; pendingBytes?: number } = {}) => {
    const req = new EventEmitter() as IncomingMessage & EventEmitter;
    req.method = "GET";
    req.url = SHELL_NOTIFICATION_STREAM_PATH;
    req.headers = { host: "127.0.0.1:4400", authorization: "Bearer local-test-token" };
    const socket = Object.assign(new EventEmitter(), {
      remoteAddress: "127.0.0.1",
      localPort: 4400,
      destroyed: false,
      setNoDelay: () => socket,
    }) as unknown as Socket;
    req.socket = socket;

    const chunks: string[] = [];
    const res = new EventEmitter() as ServerResponse & EventEmitter;
    let destroyed = false;
    let writableLength = options.pendingBytes ?? 0;
    Object.defineProperties(res, {
      destroyed: { get: () => destroyed },
      writableEnded: { get: () => false },
      closed: { get: () => destroyed },
      headersSent: { get: () => false },
      writableLength: { get: () => writableLength },
    });
    res.writeHead = (() => res) as unknown as ServerResponse["writeHead"];
    res.flushHeaders = () => undefined;
    res.write = ((chunk: string) => {
      chunks.push(chunk);
      if (options.stallWrite) {
        writableLength += Buffer.byteLength(chunk, "utf8");
        return false;
      }
      return true;
    }) as unknown as ServerResponse["write"];
    res.destroy = (() => {
      if (!destroyed) {
        destroyed = true;
        res.emit("close");
      }
      return res;
    }) as unknown as ServerResponse["destroy"];
    return { req, res, chunks, isDestroyed: () => destroyed };
  };

  const healthy = makeFakeConnection();
  const slow = makeFakeConnection({ stallWrite: true });
  const localAuth = { credential: LOCAL_CREDENTIAL, local: true };
  assert.equal(backpressureStream.serve(healthy.req, healthy.res, trust, true, localAuth), true);
  assert.equal(backpressureStream.serve(slow.req, slow.res, trust, true, localAuth), true);
  assert.equal(backpressureStream.clientCount, 2);

  // Exceeding maxPendingBytes disconnects the slow consumer immediately without affecting healthy clients.
  backpressureStream.publish("ev-bp-1", sampleMessage(1));
  assert.equal(slow.isDestroyed(), true);
  assert.equal(healthy.isDestroyed(), false);
  assert.equal(backpressureStream.clientCount, 1);
  assert.equal(
    healthy.chunks.some((chunk) => chunk.includes('"ev-bp-1"')),
    true,
  );

  // Stalled drain timeout also disconnects a backpressured client.
  const slowDrain = makeFakeConnection({ stallWrite: true });
  const drainStream = new ShellNotificationStream({
    maxPendingBytes: 64 * 1024,
    backpressureTimeoutMs: 30,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => drainStream.close());
  assert.equal(drainStream.serve(slowDrain.req, slowDrain.res, trust, true, localAuth), true);
  assert.equal(drainStream.clientCount, 1);
  await delay(60);
  assert.equal(slowDrain.isDestroyed(), true);
  assert.equal(drainStream.clientCount, 0);
});

it("integrates with createWebNotificationStack so shell SSE drives local + peer notifications with 0 browsers and aligns online semantics", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-shell-stack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const events = new EventHub();
  const localHost = new FakeChChannel();
  const peerHost = new FakeChChannel();
  const accessTokens = new AccessTokenStore(data, { token: "local-stack-secret-token-987654" });
  const connections = new CredentialConnections();
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(accessTokens, trust, connections);
  const shellStream = new ShellNotificationStream({ heartbeatIntervalMs: 60_000 });
  const stack = createWebNotificationStack({
    data,
    events,
    realtime: localHost.realtime,
    accessTokens,
    localCredential: LOCAL_CREDENTIAL,
    hostId: () => "local-host-1",
    hostName: () => "Local Mac",
    shellStream,
  });
  const peerHostId = "remote-peer:peer-77";
  const peerWatcher = stack.watchPeer(peerHostId, peerHost.realtime);
  t.after(() => {
    peerWatcher.close();
    stack.close();
    accessTokens.close();
  });

  // Subscribe one muted-child Web Push device to verify childSession alignment:
  // Web Push mutes child sessions, while online EventHub & shell SSE remain 100% aligned.
  const rpc = new RpcRegistry();
  stack.register(rpc);
  const webPushDeliveries: PushMessage[] = [];
  t.mock.method(
    webpush,
    "sendNotification",
    async (_sub: { endpoint: string }, payload: string) => {
      webPushDeliveries.push(JSON.parse(payload) as PushMessage);
    },
  );
  await rpc.dispatch("codexhost/pushSubscribe", {
    args: {
      subscription: {
        endpoint: "https://push.test/muted-child",
        keys: { p256dh: "p", auth: "a" },
      },
      muteChildSessions: true,
    },
  });

  // Verify zero browsers + zero web push does not snapshot until shell SSE connects.
  await rpc.dispatch("codexhost/pushUnsubscribe", {
    args: { endpoint: "https://push.test/muted-child" },
  });
  const localRow = localHost.add("local-thread", "/repo/secret", "Local task");
  const childRow = localHost.add("child-thread", "/repo/secret", "Child task");
  childRow.parentThreadId = localRow.id;
  const peerRow = peerHost.add("peer-thread", "/remote/secret", "Peer task");

  assert.equal(events.clientCount, 0);
  assert.equal(stack.push.subscriptionCount, 0);
  assert.equal(shellStream.clientCount, 0);
  localHost.changed(localRow.id, "turn/completed");
  peerHost.changed(peerRow.id, "turn/completed");
  await delay(0);
  assert.equal(localHost.snapshots, 0, "must stay idle with 0 browsers, 0 push, and 0 shell SSE");
  assert.equal(peerHost.snapshots, 0);

  // Start HTTP server with auth.gate() -> stack.shellStream.serve() and connect 1 shell SSE client.
  const server = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      const admission = await auth.gate(request, response, pathname);
      if (admission.handled) return;
      if (pathname === SHELL_NOTIFICATION_STREAM_PATH) {
        stack.shellStream.serve(request, response, trust, true, admission.auth);
        return;
      }
      response.writeHead(404).end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const conn = await new Promise<{ req: ReturnType<typeof httpRequest>; res: IncomingMessage }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          agent: false,
          method: "GET",
          path: SHELL_NOTIFICATION_STREAM_PATH,
          headers: { authorization: `Bearer ${accessTokens.localToken}` },
        },
        (res) => resolve({ req, res }),
      );
      req.once("error", reject);
      req.end();
    },
  );
  const reader = new SseReader(conn.res);
  const ready = await reader.next();
  assert.equal(ready.event, "ready");
  assert.equal(events.clientCount, 0);
  assert.equal(shellStream.clientCount, 1);

  // 1. Same local session: approval -> question -> turn completed -> 3 distinct eventIds!
  localHost.pending = [
    {
      threadId: localRow.id,
      requestId: 1,
      kind: "approval",
      interaction: { type: "approval", title: "Approve?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  localHost.changed(localRow.id, "item/commandExecution/requestApproval");
  const evApproval = JSON.parse((await reader.next()).data!) as ShellNotificationEvent;
  assert.equal(evApproval.message.kind, "approval");

  localHost.pending = [
    {
      threadId: localRow.id,
      requestId: 2,
      kind: "question",
      interaction: { type: "question", title: "Answer?", questions: [] },
      request: { method: "item/tool/requestUserInput" },
    },
  ];
  localHost.changed(localRow.id, "item/tool/requestUserInput");
  const evQuestion = JSON.parse((await reader.next()).data!) as ShellNotificationEvent;
  assert.equal(evQuestion.message.kind, "question");

  localHost.pending = [];
  localRow.turns = [{ id: "t-done", status: "completed", items: [] }];
  localHost.changed(localRow.id, "turn/completed");
  const evTurn = JSON.parse((await reader.next()).data!) as ShellNotificationEvent;
  assert.equal(evTurn.message.kind, "turn");
  assert.equal(new Set([evApproval.eventId, evQuestion.eventId, evTurn.eventId]).size, 3);

  // 2. Remote peer group filtering (pending/suppressed/silent ignored; non-silent passes opaque remote IDs verbatim).
  const emitPeer = (
    event: Parameters<FakeChChannel["realtime"]["subscribe"]>[0] extends (e: infer E) => void
      ? E
      : never,
  ) => {
    for (const listener of peerHost.listeners) listener(event);
  };
  emitPeer({
    type: "changed",
    cursor: { epoch: peerHost.epoch, sequence: ++peerHost.sequence },
    threadId: peerRow.id,
    method: "turn/completed",
    groupNotificationPending: true,
  });
  emitPeer({
    type: "changed",
    cursor: { epoch: peerHost.epoch, sequence: ++peerHost.sequence },
    threadId: peerRow.id,
    method: "turn/completed",
    groupNotificationSuppressed: true,
  });
  emitPeer({
    type: "group-turn-notification",
    cursor: { epoch: peerHost.epoch, sequence: ++peerHost.sequence },
    threadId: peerRow.id,
    turnId: "silent-turn",
    roomId: "room-9",
    silent: true,
  });
  peerRow.turns.push({ id: "peer-group-turn", status: "completed", items: [] });
  emitPeer({
    type: "group-turn-notification",
    cursor: { epoch: peerHost.epoch, sequence: ++peerHost.sequence },
    threadId: peerRow.id,
    turnId: "peer-group-turn",
    roomId: "room-9",
    silent: false,
  });
  const evPeerGroup = JSON.parse((await reader.next()).data!) as ShellNotificationEvent;
  assert.equal(evPeerGroup.message.sessionId, remoteSessionId(peerHostId, peerRow.id));
  assert.equal(evPeerGroup.message.roomId, remoteGroupRoomId(peerHostId, "room-9"));
  assert.equal(evPeerGroup.message.sessionId?.startsWith("web-remote:"), true);
  assert.equal(evPeerGroup.message.roomId?.startsWith("remote:"), true);

  // 3. Re-enable muted-child Web Push subscription: childSession is muted only for opted-in Web Push,
  // while shell SSE receives it identically to online Web UI (EventHub).
  await rpc.dispatch("codexhost/pushSubscribe", {
    args: {
      subscription: {
        endpoint: "https://push.test/muted-child",
        keys: { p256dh: "p", auth: "a" },
      },
      muteChildSessions: true,
    },
  });
  childRow.turns = [{ id: "child-turn-1", status: "completed", items: [] }];
  localHost.changed(childRow.id, "turn/completed");
  const evChild = JSON.parse((await reader.next()).data!) as ShellNotificationEvent;
  assert.equal(evChild.message.sessionId, childRow.id);
  assert.equal(webPushDeliveries.length, 0, "muted-child Web Push must still skip childSession");

  // 4. Disconnecting shell SSE retains demand until explicit release, then stops snapshots when no other listeners exist.
  await rpc.dispatch("codexhost/pushUnsubscribe", {
    args: { endpoint: "https://push.test/muted-child" },
  });
  conn.req.destroy();
  await delay(30);
  assert.equal(shellStream.clientCount, 0);
  assert.equal(shellStream.hasDemand, true);
  shellStream.releaseDemand();
  assert.equal(shellStream.hasDemand, false);
  const snapshotsAfterRelease = localHost.snapshots;
  localRow.turns.push({ id: "t-idle", status: "completed", items: [] });
  localHost.changed(localRow.id, "turn/completed");
  await delay(0);
  assert.equal(localHost.snapshots, snapshotsAfterRelease);
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for condition");
    }
    await delay(stepMs);
  }
}

async function createIntegratedNotificationServer(
  t: TestContext,
  options: { streamOptions?: ShellNotificationStreamOptions } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "codexhost-shell-retention-"));
  const data = new DataDir(root);
  const events = new EventHub();
  const localHost = new FakeChChannel();
  const accessTokens = new AccessTokenStore(data, { token: "local-retention-secret-token-123" });
  const connections = new CredentialConnections();
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(accessTokens, trust, connections);
  const shellStream = new ShellNotificationStream({
    heartbeatIntervalMs: 60_000,
    ...options.streamOptions,
  });
  const stack = createWebNotificationStack({
    data,
    events,
    realtime: localHost.realtime,
    accessTokens,
    localCredential: LOCAL_CREDENTIAL,
    hostId: () => "local-host-1",
    hostName: () => "Local Mac",
    shellStream,
  });
  const server: Server = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      const admission = await auth.gate(request, response, pathname);
      if (admission.handled) return;
      if (pathname === SHELL_NOTIFICATION_STREAM_PATH) {
        stack.shellStream.serve(request, response, trust, true, admission.auth);
        return;
      }
      response.writeHead(404).end();
    })();
  });
  shellStream.attachServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    stack.close();
    accessTokens.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  const open = (
    opts: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
      token?: string | null;
    } = {},
  ) =>
    new Promise<{
      req: ReturnType<typeof httpRequest>;
      res: IncomingMessage;
      bodyText: () => Promise<string>;
    }>((resolve, reject) => {
      const token = opts.token === undefined ? accessTokens.localToken : (opts.token ?? undefined);
      const headers: Record<string, string> = {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...opts.headers,
      };
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          agent: false,
          method: opts.method ?? "GET",
          path: opts.path ?? SHELL_NOTIFICATION_STREAM_PATH,
          headers,
        },
        (res) => {
          const bodyText = () =>
            new Promise<string>((resolveBody) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.once("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
            });
          resolve({ req, res, bodyText });
        },
      );
      req.once("error", reject);
      req.end();
    });

  return { events, localHost, accessTokens, stack, shellStream, open };
}

it("retains notification production while sole SSE client briefly disconnects and replays missed approval and completion events on reconnect", async (t) => {
  const { events, localHost, stack, shellStream, open } = await createIntegratedNotificationServer(
    t,
    { streamOptions: { streamEpoch: "1122334455667788", disconnectRetentionMs: 5_000 } },
  );
  const row = localHost.add("thread-reconnect", "/repo/app", "Reconnect Task");
  row.turns = [{ id: "t-init", status: "inProgress", items: [] }];

  assert.equal(events.clientCount, 0);
  assert.equal(stack.push.subscriptionCount, 0);
  assert.equal(stack.apns.hasActiveAlertDevices, false);
  assert.equal(shellStream.hasDemand, false);

  // Establish sole loopback SSE connection and capture its initial cursor.
  const first = await open();
  assert.equal(first.res.statusCode, 200);
  const reader1 = new SseReader(first.res);
  const ready1 = await reader1.next();
  assert.equal(ready1.event, "ready");
  const initialCursor = (JSON.parse(ready1.data!) as { cursor: string }).cursor;
  assert.equal(initialCursor, "1122334455667788:0");
  assert.equal(shellStream.clientCount, 1);
  assert.equal(shellStream.hasDemand, true);

  // Disconnect the sole SSE listener; retention lease keeps demand active.
  first.req.destroy();
  await waitForCondition(() => shellStream.clientCount === 0);
  assert.equal(shellStream.clientCount, 0);
  assert.equal(shellStream.hasDemand, true);

  // Inject real Host approval request and turn completion while disconnected.
  localHost.pending = [
    {
      threadId: row.id,
      requestId: 41,
      kind: "approval",
      interaction: { type: "approval", title: "Run build?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  localHost.changed(row.id, "item/commandExecution/requestApproval");
  await waitForCondition(() => shellStream.currentCursor === "1122334455667788:1");

  localHost.pending = [];
  row.turns = [{ id: "t-done-1", status: "completed", items: [] }];
  localHost.changed(row.id, "turn/completed");
  await waitForCondition(() => shellStream.currentCursor === "1122334455667788:2");

  // Reconnect with Last-Event-ID and verify exact ordered replay of both missed notifications.
  const resumed = await open({ headers: { "last-event-id": initialCursor } });
  assert.equal(resumed.res.statusCode, 200);
  const reader2 = new SseReader(resumed.res);
  const ready2 = await reader2.next();
  assert.equal(ready2.event, "ready");
  assert.deepEqual(JSON.parse(ready2.data!), { cursor: initialCursor });

  const frame1 = await reader2.next();
  const frame2 = await reader2.next();
  assert.equal(frame1.event, "notification");
  assert.equal(frame2.event, "notification");

  const ev1 = JSON.parse(frame1.data!) as ShellNotificationEvent;
  const ev2 = JSON.parse(frame2.data!) as ShellNotificationEvent;
  assert.equal(ev1.cursor, "1122334455667788:1");
  assert.match(ev1.eventId, /^[0-9a-f]{32}$/u);
  assert.equal(ev1.message.kind, "approval");
  assert.equal(ev1.message.title, "Reconnect Task");
  assert.equal(ev1.message.body, "待授权");
  assert.equal(ev1.message.sessionId, row.id);

  assert.equal(ev2.cursor, "1122334455667788:2");
  assert.match(ev2.eventId, /^[0-9a-f]{32}$/u);
  assert.notEqual(ev2.eventId, ev1.eventId);
  assert.equal(ev2.message.kind, "turn");
  assert.equal(ev2.message.title, "Reconnect Task");
  assert.equal(ev2.message.body, "已回复");
  assert.equal(ev2.message.sessionId, row.id);

  // Live event after replay arrives immediately next (proving no duplicate replay frames).
  row.turns = [{ id: "t-done-2", status: "completed", items: [] }];
  localHost.changed(row.id, "turn/completed");
  const liveFrame = await reader2.next();
  const evLive = JSON.parse(liveFrame.data!) as ShellNotificationEvent;
  assert.equal(evLive.cursor, "1122334455667788:3");
  assert.notEqual(evLive.eventId, ev2.eventId);
  resumed.req.destroy();
});

it("delivers notification to replay buffer when sole SSE client disconnects mid-snapshot and during queued reconcile", async (t) => {
  const { localHost, shellStream, open } = await createIntegratedNotificationServer(t, {
    streamOptions: { streamEpoch: "aabbccddeeff0011", disconnectRetentionMs: 5_000 },
  });
  const rowA = localHost.add("thread-mid-snap", "/repo/a", "Mid Snapshot Task");
  rowA.turns = [{ id: "t-mid-1", status: "completed", items: [] }];
  const rowB = localHost.add("thread-post-disconnect", "/repo/b", "Queued Reconcile Task");
  rowB.turns = [{ id: "t-post-1", status: "inProgress", items: [] }];

  const first = await open();
  assert.equal(first.res.statusCode, 200);
  const reader1 = new SseReader(first.res);
  const ready1 = await reader1.next();
  const initialCursor = (JSON.parse(ready1.data!) as { cursor: string }).cursor;

  // Pause snapshot resolution until after the sole SSE client disconnects.
  let markSnapshotStarted!: () => void;
  const snapshotStarted = new Promise<void>((resolve) => {
    markSnapshotStarted = resolve;
  });
  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });
  localHost.delaySnapshot = async () => {
    markSnapshotStarted();
    await snapshotGate;
  };

  localHost.changed(rowA.id, "turn/completed");
  await snapshotStarted;

  // Disconnect sole SSE client while snapshot is in flight.
  first.req.destroy();
  await waitForCondition(() => shellStream.clientCount === 0);
  assert.equal(shellStream.clientCount, 0);
  assert.equal(shellStream.hasDemand, true);

  // Release in-flight snapshot and also emit a second event whose reconcile starts after disconnect.
  localHost.delaySnapshot = undefined;
  releaseSnapshot();
  localHost.pending = [
    {
      threadId: rowB.id,
      requestId: 88,
      kind: "approval",
      interaction: { type: "approval", title: "Allow?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  localHost.changed(rowB.id, "item/commandExecution/requestApproval");
  await waitForCondition(() => shellStream.currentCursor === "aabbccddeeff0011:2");

  // Reconnect with initial cursor and verify both events are replayed exactly once.
  const resumed = await open({ headers: { "last-event-id": initialCursor } });
  assert.equal(resumed.res.statusCode, 200);
  const reader2 = new SseReader(resumed.res);
  const ready2 = await reader2.next();
  assert.equal(ready2.event, "ready");

  const replayedA = JSON.parse((await reader2.next()).data!) as ShellNotificationEvent;
  const replayedB = JSON.parse((await reader2.next()).data!) as ShellNotificationEvent;
  const bySession = new Map([
    [replayedA.message.sessionId, replayedA],
    [replayedB.message.sessionId, replayedB],
  ]);
  const evA = bySession.get(rowA.id);
  const evB = bySession.get(rowB.id);
  assert.ok(evA !== undefined, "expected mid-snapshot turn notification to be replayed");
  assert.equal(evA.message.kind, "turn");
  assert.equal(evA.message.title, "Mid Snapshot Task");
  assert.match(evA.eventId, /^[0-9a-f]{32}$/u);

  assert.ok(evB !== undefined, "expected post-disconnect approval notification to be replayed");
  assert.equal(evB.message.kind, "approval");
  assert.equal(evB.message.title, "Queued Reconcile Task");
  assert.match(evB.eventId, /^[0-9a-f]{32}$/u);
  resumed.req.destroy();
});

it("clears retention on authenticated local DELETE, timeout expiry, and credential revocation while rejecting untrusted DELETE", async (t) => {
  // 1. Authenticated local DELETE vs rejected DELETE requests.
  const srv = await createIntegratedNotificationServer(t, {
    streamOptions: { disconnectRetentionMs: 5_000 },
  });
  const row = srv.localHost.add("thread-release", "/repo/release", "Release Task");
  const remoteToken = srv.accessTokens.current().secret;

  const c1 = await srv.open();
  const r1 = new SseReader(c1.res);
  await r1.next(); // ready
  c1.req.destroy();
  await waitForCondition(() => srv.shellStream.clientCount === 0);
  assert.equal(srv.shellStream.hasDemand, true);

  // Untrusted DELETE requests must fail and must NOT clear retention.
  const unauthDel = await srv.open({ method: "DELETE", token: null });
  assert.equal(unauthDel.res.statusCode, 401);
  await unauthDel.bodyText();
  assert.equal(srv.shellStream.hasDemand, true);

  const remoteDel = await srv.open({ method: "DELETE", token: remoteToken });
  assert.equal(remoteDel.res.statusCode, 403);
  await remoteDel.bodyText();
  assert.equal(srv.shellStream.hasDemand, true);

  const crossOriginDel = await srv.open({
    method: "DELETE",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(crossOriginDel.res.statusCode, 403);
  await crossOriginDel.bodyText();
  assert.equal(srv.shellStream.hasDemand, true);

  const proxiedDel = await srv.open({
    method: "DELETE",
    headers: { "x-forwarded-for": "203.0.113.9" },
  });
  assert.equal(proxiedDel.res.statusCode, 401);
  await proxiedDel.bodyText();
  assert.equal(srv.shellStream.hasDemand, true);

  const queryTokenDel = await srv.open({
    method: "DELETE",
    path: `${SHELL_NOTIFICATION_STREAM_PATH}?token=secret`,
  });
  assert.equal(queryTokenDel.res.statusCode, 400);
  await queryTokenDel.bodyText();
  assert.equal(srv.shellStream.hasDemand, true);

  // --no-auth server also rejects DELETE with 403.
  const noAuthSrv = await createStreamServer(t, { authEnabled: false });
  const noAuthDel = await noAuthSrv.open({ method: "DELETE", token: null });
  assert.equal(noAuthDel.res.statusCode, 403);
  await noAuthDel.bodyText();

  // Strict local loopback DELETE returns 204 and clears demand immediately.
  const localDel = await srv.open({ method: "DELETE" });
  assert.equal(localDel.res.statusCode, 204);
  assert.equal(localDel.res.headers["cache-control"], "no-store");
  await localDel.bodyText();
  assert.equal(srv.shellStream.hasDemand, false);

  const snapshotsAfterDelete = srv.localHost.snapshots;
  row.turns = [{ id: "t-after-del", status: "completed", items: [] }];
  srv.localHost.changed(row.id, "turn/completed");
  await delay(20);
  assert.equal(srv.localHost.snapshots, snapshotsAfterDelete);

  // DELETE arriving before an active SSE socket closes suppresses re-arming retention on disconnect.
  const cRace = await srv.open();
  const rRace = new SseReader(cRace.res);
  await rRace.next(); // ready
  const raceDel = await srv.open({ method: "DELETE" });
  assert.equal(raceDel.res.statusCode, 204);
  await raceDel.bodyText();
  cRace.req.destroy();
  await waitForCondition(() => srv.shellStream.clientCount === 0);
  assert.equal(srv.shellStream.hasDemand, false);

  // 2. Credential revocation immediately drops active connection without arming retention,
  // and immediately clears an active retention lease while ignoring unrelated credentials.
  const cRevokeActive = await srv.open();
  const rRevokeActive = new SseReader(cRevokeActive.res);
  await rRevokeActive.next(); // ready
  assert.equal(srv.shellStream.clientCount, 1);
  assert.equal(srv.shellStream.hasDemand, true);
  srv.shellStream.revokeCredential(LOCAL_CREDENTIAL);
  assert.equal(srv.shellStream.clientCount, 0);
  assert.equal(srv.shellStream.hasDemand, false);
  await rRevokeActive.waitClosed();
  cRevokeActive.req.destroy();

  const cRevokeRetained = await srv.open();
  const rRevokeRetained = new SseReader(cRevokeRetained.res);
  await rRevokeRetained.next(); // ready
  cRevokeRetained.req.destroy();
  await waitForCondition(() => srv.shellStream.clientCount === 0);
  assert.equal(srv.shellStream.hasDemand, true);
  srv.shellStream.revokeCredential("unrelated-remote-credential");
  assert.equal(srv.shellStream.hasDemand, true);
  srv.shellStream.revokeCredential(LOCAL_CREDENTIAL);
  assert.equal(srv.shellStream.hasDemand, false);

  // 3. Retention lease expires automatically after disconnectRetentionMs and stops snapshots.
  const expirySrv = await createIntegratedNotificationServer(t, {
    streamOptions: { disconnectRetentionMs: 60 },
  });
  const expiryRow = expirySrv.localHost.add("thread-expiry", "/repo/expiry", "Expiry Task");
  const cExp = await expirySrv.open();
  const rExp = new SseReader(cExp.res);
  await rExp.next(); // ready
  cExp.req.destroy();
  await waitForCondition(() => expirySrv.shellStream.clientCount === 0);
  assert.equal(expirySrv.shellStream.hasDemand, true);

  await waitForCondition(() => !expirySrv.shellStream.hasDemand, 500, 10);
  assert.equal(expirySrv.shellStream.hasDemand, false);
  const snapshotsAfterExpiry = expirySrv.localHost.snapshots;
  expiryRow.turns = [{ id: "t-after-exp", status: "completed", items: [] }];
  expirySrv.localHost.changed(expiryRow.id, "turn/completed");
  await delay(20);
  assert.equal(expirySrv.localHost.snapshots, snapshotsAfterExpiry);
});

it("replays 64 large UTF-8 notifications exceeding maxPendingBytes across drain without disconnecting and preserves live event order", async (t) => {
  const epoch = "ff00ee11dd22cc33";
  const maxPendingBytes = 64 * 1024;
  const maxEventBytes = 16 * 1024;
  const replayCount = 64;
  const stream = new ShellNotificationStream({
    streamEpoch: epoch,
    replayLimit: replayCount,
    maxEventBytes,
    maxPendingBytes,
    backpressureTimeoutMs: 500,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => stream.close());

  // 4000 CJK chars = ~12 KiB UTF-8 per frame; 64 frames ≈ 768 KiB (12x maxPendingBytes).
  const largeTitlePrefix = "中文通知".repeat(1000);
  let totalFrameBytes = 0;
  for (let i = 1; i <= replayCount; i += 1) {
    const published = stream.publish(
      `ev-utf8-${String(i)}`,
      sampleMessage(i, { title: `${largeTitlePrefix}-${String(i)}` }),
    );
    assert.ok(published !== undefined, `expected event ${String(i)} to fit within maxEventBytes`);
    totalFrameBytes += Buffer.byteLength(
      `id: ${published.cursor}\nevent: notification\ndata: ${JSON.stringify(published)}\n\n`,
      "utf8",
    );
  }
  assert.ok(
    totalFrameBytes > maxPendingBytes * 8,
    `expected total replay bytes (${String(totalFrameBytes)}) to greatly exceed maxPendingBytes (${String(maxPendingBytes)})`,
  );

  const req = new EventEmitter() as IncomingMessage & EventEmitter;
  req.method = "GET";
  req.url = SHELL_NOTIFICATION_STREAM_PATH;
  req.headers = {
    host: "127.0.0.1:4400",
    authorization: "Bearer local-test-token",
    "last-event-id": `${epoch}:0`,
  };
  const socket = Object.assign(new EventEmitter(), {
    remoteAddress: "127.0.0.1",
    localPort: 4400,
    destroyed: false,
    setNoDelay: () => socket,
  }) as unknown as Socket;
  req.socket = socket;

  const chunks: string[] = [];
  const res = new EventEmitter() as ServerResponse & EventEmitter;
  let destroyed = false;
  let writableLength = 0;
  Object.defineProperties(res, {
    destroyed: { get: () => destroyed },
    writableEnded: { get: () => false },
    closed: { get: () => destroyed },
    headersSent: { get: () => false },
    writableLength: { get: () => writableLength },
  });
  res.writeHead = (() => res) as unknown as ServerResponse["writeHead"];
  res.flushHeaders = () => undefined;
  res.write = ((chunk: string) => {
    chunks.push(chunk);
    writableLength += Buffer.byteLength(chunk, "utf8");
    return writableLength < 32 * 1024;
  }) as unknown as ServerResponse["write"];
  res.destroy = (() => {
    if (!destroyed) {
      destroyed = true;
      res.emit("close");
    }
    return res;
  }) as unknown as ServerResponse["destroy"];

  const trust = new RequestTrust(undefined);
  const localAuth = { credential: LOCAL_CREDENTIAL, local: true };
  assert.equal(stream.serve(req, res, trust, true, localAuth), true);
  assert.equal(destroyed, false);
  assert.equal(stream.clientCount, 1);

  // Publish a live event while replay is still backpressured; it must queue behind all 64 replayed frames.
  const liveEvent = stream.publish("ev-live-after-replay", sampleMessage(65));
  assert.ok(liveEvent !== undefined);

  // Repeatedly drain socket buffer until every queued frame finishes writing.
  for (let i = 0; i < 64 && writableLength > 0; i += 1) {
    writableLength = 0;
    res.emit("drain");
    assert.equal(destroyed, false, "backpressured replay must never force-destroy the client");
  }

  assert.equal(stream.clientCount, 1);
  const frames = chunks
    .join("")
    .split("\n\n")
    .filter((block) => block.trim().length > 0)
    .map(parseSseBlock);
  assert.equal(frames[0]?.event, "ready");
  assert.equal(frames[0]?.id, `${epoch}:0`);

  const deliveredIds = frames
    .slice(1)
    .map((frame) => (JSON.parse(frame.data!) as ShellNotificationEvent).eventId);
  assert.equal(deliveredIds.length, replayCount + 1);
  assert.deepEqual(deliveredIds, [
    ...Array.from({ length: replayCount }, (_, idx) => `ev-utf8-${String(idx + 1)}`),
    "ev-live-after-replay",
  ]);
});

it("retries partially-filled replay backpressure on a bounded timer instead of tight setImmediate spinning and disarms drain timeout once flushed", async (t) => {
  const epoch = "aa11bb22cc33dd44";
  const maxPendingBytes = 8 * 1024;
  const stream = new ShellNotificationStream({
    streamEpoch: epoch,
    replayLimit: 8,
    maxEventBytes: 8 * 1024,
    maxPendingBytes,
    backpressureTimeoutMs: 120,
    heartbeatIntervalMs: 60_000,
  });
  t.after(() => stream.close());

  const payload = "x".repeat(5 * 1024);
  for (let i = 1; i <= 2; i += 1) {
    assert.ok(stream.publish(`ev-partial-${String(i)}`, sampleMessage(i, { body: payload })));
  }

  const req = new EventEmitter() as IncomingMessage & EventEmitter;
  req.method = "GET";
  req.url = SHELL_NOTIFICATION_STREAM_PATH;
  req.headers = {
    host: "127.0.0.1:4400",
    authorization: "Bearer local-test-token",
    "last-event-id": `${epoch}:0`,
  };
  const socket = Object.assign(new EventEmitter(), {
    remoteAddress: "127.0.0.1",
    localPort: 4400,
    destroyed: false,
    setNoDelay: () => socket,
  }) as unknown as Socket;
  req.socket = socket;

  const chunks: string[] = [];
  const res = new EventEmitter() as ServerResponse & EventEmitter;
  let destroyed = false;
  let writableLength = 0;
  let writableLengthReads = 0;
  Object.defineProperties(res, {
    destroyed: { get: () => destroyed },
    writableEnded: { get: () => false },
    closed: { get: () => destroyed },
    headersSent: { get: () => false },
    writableNeedDrain: { get: () => false },
    writableLength: {
      get: () => {
        writableLengthReads += 1;
        return writableLength;
      },
    },
  });
  res.writeHead = (() => res) as unknown as ServerResponse["writeHead"];
  res.flushHeaders = () => undefined;
  res.write = ((chunk: string) => {
    chunks.push(chunk);
    writableLength += Buffer.byteLength(chunk, "utf8");
    return true;
  }) as unknown as ServerResponse["write"];
  res.destroy = (() => {
    if (!destroyed) {
      destroyed = true;
      res.emit("close");
    }
    return res;
  }) as unknown as ServerResponse["destroy"];

  const trust = new RequestTrust(undefined);
  const localAuth = { credential: LOCAL_CREDENTIAL, local: true };
  assert.equal(stream.serve(req, res, trust, true, localAuth), true);

  await delay(60);
  assert.ok(
    writableLengthReads < 20,
    `expected bounded timer retries without setImmediate spinning, saw ${String(writableLengthReads)} reads`,
  );
  assert.equal(destroyed, false);

  // Release socket buffer without emitting "drain": bounded timer finishes flushing and clears drainTimer.
  writableLength = 0;
  await waitForCondition(() => chunks.join("").includes("ev-partial-2"), 300, 10);
  await delay(150);
  assert.equal(destroyed, false);
  assert.equal(stream.clientCount, 1);
});
