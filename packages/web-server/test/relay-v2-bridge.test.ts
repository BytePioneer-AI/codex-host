import assert from "node:assert/strict";
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { deriveId } from "@codexhost/remote-relay/protocol";
import {
  REMOTE_PEERS_METHODS,
  webAccessStateSchema,
  webRelayStateSchema,
} from "@codexhost/shared-contracts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections, LOCAL_CREDENTIAL } from "../src/auth.ts";
import { readServiceOptions } from "../src/background-service.ts";
import {
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  relayV2WebEntryUrl,
} from "../src/remote-relay/settings.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore, parseConnectionLink } from "../src/peer-host-store.ts";
import { isLocalConnection, RequestTrust } from "../src/request-trust.ts";
import { relayIdentity } from "../src/remote-relay/identity.ts";
import {
  registerRelayPairRpc,
  registerRelayRpc,
  RELAY_PAIR_METHOD,
} from "../src/remote-relay/rpc.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import {
  completeClientHandshake,
  createClientHello,
  MUX_HTTP_REQ_BODY,
  MUX_HTTP_REQ_END,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  MUX_MAX_CHUNK_BYTES,
  MUX_PING,
  MUX_PONG,
  MUX_STREAM_RST,
  MUX_WS_BINARY,
  MUX_WS_CLOSE,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
  type MuxFrame,
  type RelayV2Cipher,
} from "../src/remote-relay-v2/crypto.ts";
import { buildRelayV2RegisterSignBytes } from "../src/remote-relay-v2/client.ts";
import { buildRelayV2WsUrl, parseRelayV2SetupLink } from "../src/remote-relay-v2/links.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { until } from "./support/relay.ts";

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * In-memory mock Go Relay v2 server implementing `/v2/host`, `/v2/connect/{hostId}`, and
 * `/v2/accept/{hostId}/{pairToken}` strictly per `openspec/changes/add-relay-v2/design.md`.
 */
async function startMockRelayV2(
  t: TestContext,
  options: { accessKey?: string; basePath?: string; heartbeatIntervalMs?: number } = {},
) {
  const basePath = (options.basePath ?? "").replace(/\/+$/u, "");
  const hosts = new Map<string, WebSocket>();
  const pendingPairs = new Map<string, { hostId: string; clientWs: WebSocket }>();
  const registrations: Array<{ hostId: string; appVersion: string; accessKey?: string }> = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === `${basePath}/healthz`) {
      res.writeHead(200).end("ok");
      return;
    }
    if (path === `${basePath}/v2/info`) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          protocol: 2,
          version: "0.1.0",
          features: ["e2ee", "drain"],
          accessKeyRequired: Boolean(options.accessKey),
          cdnBaseUrl: "",
          regions: [],
        }),
      );
      return;
    }
    res.writeHead(404).end("not found");
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on("upgrade", (req, socket, head) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === `${basePath}/v2/host`) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const nonce = randomBytes(32).toString("base64url");
        ws.send(JSON.stringify({ type: "challenge", nonce }));
        let registeredHostId: string | undefined;
        ws.on("message", (data, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(rawToBuffer(data).toString("utf8")) as Record<string, unknown>;
          if (msg.type !== "register") return;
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
          const validSig = verify(
            null,
            buildRelayV2RegisterSignBytes(hostId, nonce),
            pubKey,
            signature,
          );
          if (!validSig) {
            ws.close(4401, "invalid signature");
            return;
          }
          const prev = hosts.get(hostId);
          if (prev && prev !== ws) {
            prev.close(4409, "replaced");
          }
          registeredHostId = hostId;
          hosts.set(hostId, ws);
          registrations.push({
            hostId,
            appVersion: String(msg.appVersion ?? ""),
            ...(accessKey ? { accessKey } : {}),
          });
          ws.send(
            JSON.stringify({
              type: "registered",
              hostId,
              heartbeatIntervalMs: options.heartbeatIntervalMs ?? 25_000,
            }),
          );
        });
        ws.once("close", () => {
          if (registeredHostId && hosts.get(registeredHostId) === ws) {
            hosts.delete(registeredHostId);
          }
        });
      });
      return;
    }

    const connectPrefix = `${basePath}/v2/connect/`;
    if (pathname.startsWith(connectPrefix)) {
      const hostId = decodeURIComponent(pathname.slice(connectPrefix.length));
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const hostWs = hosts.get(hostId);
        if (!hostWs || hostWs.readyState !== WebSocket.OPEN) {
          clientWs.close(4404, "offline");
          return;
        }
        const pairToken = randomBytes(24).toString("base64url");
        pendingPairs.set(pairToken, { hostId, clientWs });
        clientWs.once("close", () => pendingPairs.delete(pairToken));
        hostWs.send(JSON.stringify({ type: "incoming", pairToken }));
      });
      return;
    }

    const acceptPrefix = `${basePath}/v2/accept/`;
    if (pathname.startsWith(acceptPrefix)) {
      const rest = pathname.slice(acceptPrefix.length);
      const slash = rest.indexOf("/");
      const hostId = decodeURIComponent(rest.slice(0, slash));
      const pairToken = decodeURIComponent(rest.slice(slash + 1));
      wss.handleUpgrade(req, socket, head, (acceptWs) => {
        const pending = pendingPairs.get(pairToken);
        if (!pending || pending.hostId !== hostId) {
          acceptWs.close(4404, "unknown pairToken");
          return;
        }
        pendingPairs.delete(pairToken);
        const { clientWs } = pending;
        if (clientWs.readyState !== WebSocket.OPEN) {
          acceptWs.close(1001, "client gone");
          return;
        }
        const forward = (src: WebSocket, dst: WebSocket) => {
          src.on("message", (data, isBinary) => {
            if (dst.readyState !== WebSocket.OPEN) return;
            if (!isBinary) {
              src.close(4400, "binary only");
              dst.close(4400, "binary only");
              return;
            }
            dst.send(rawToBuffer(data), { binary: true });
          });
          src.once("close", (code, reason) => {
            if (dst.readyState === WebSocket.OPEN || dst.readyState === WebSocket.CONNECTING) {
              const safeCode = code >= 1000 && code !== 1005 && code !== 1006 ? code : 1000;
              dst.close(safeCode, reason.toString("utf8"));
            }
          });
        };
        forward(clientWs, acceptWs);
        forward(acceptWs, clientWs);
        clientWs.send(JSON.stringify({ type: "paired" }));
      });
      return;
    }

    socket.destroy();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${String(port)}${basePath}`;

  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
  });

  return {
    baseUrl,
    hosts,
    registrations,
    drainAll(retryAfterMs = 150) {
      for (const ws of hosts.values()) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "drain", retryAfterMs }));
        }
      }
    },
  };
}

/** Opens an E2EE client session directly to the mock relay for low-level bridge verification. */
async function openDirectE2eeClient(options: {
  relayUrl: string;
  hostId: string;
  psk: string;
}): Promise<{
  ws: WebSocket;
  cipher: RelayV2Cipher;
  appVersion: string;
  sendMux(frame: MuxFrame): void;
  nextMux(timeoutMs?: number): Promise<MuxFrame>;
  close(): void;
}> {
  const ws = new WebSocket(buildRelayV2WsUrl(options.relayUrl, `/v2/connect/${options.hostId}`), {
    perMessageDeflate: false,
  });
  const hello = createClientHello({ hostId: options.hostId, psk: options.psk });

  const { cipher, meta } = await new Promise<ReturnType<typeof completeClientHandshake>>(
    (resolve, reject) => {
      let paired = false;
      const cleanup = () => {
        ws.off("message", onMessage);
        ws.off("close", onClose);
        ws.off("error", onError);
      };
      const onClose = (code: number) => {
        cleanup();
        reject(Object.assign(new Error(`closed:${String(code)}`), { code }));
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onMessage = (data: RawData, isBinary: boolean) => {
        if (!paired) {
          const msg = JSON.parse(rawToBuffer(data).toString("utf8")) as { type?: string };
          if (msg.type === "paired") {
            paired = true;
            ws.send(hello.frame, { binary: true });
          }
          return;
        }
        if (!isBinary) return;
        cleanup();
        try {
          resolve(
            completeClientHandshake({
              serverHelloFrame: rawToBuffer(data),
              hostId: options.hostId,
              psk: options.psk,
              ecdh: hello.ecdh,
              clientPub: hello.clientPub,
              clientNonce: hello.clientNonce,
            }),
          );
        } catch (err) {
          reject(err);
        }
      };
      ws.on("message", onMessage);
      ws.once("close", onClose);
      ws.once("error", onError);
    },
  );

  const queue: MuxFrame[] = [];
  const waiters: Array<(frame: MuxFrame) => void> = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    const frame = cipher.decryptMuxFrame(rawToBuffer(data));
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });

  return {
    ws,
    cipher,
    appVersion: meta.appVersion,
    sendMux(frame) {
      ws.send(cipher.encryptMuxFrame(frame), { binary: true });
    },
    nextMux(timeoutMs = 5_000) {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<MuxFrame>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for mux frame")),
          timeoutMs,
        );
        timer.unref();
        waiters.push((frame) => {
          clearTimeout(timer);
          resolve(frame);
        });
      });
    },
    close() {
      ws.terminate();
    },
  };
}

function createTempData(t: TestContext, prefix: string): DataDir {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new DataDir(dir);
}

it("registers via Ed25519, rejects invalid PSK with 4401, bridges HTTP/streaming/WS, and recovers on drain", async (t) => {
  const accessKey = "chrv2_test_access_key_123";
  const relayServer = await startMockRelayV2(t, { accessKey, basePath: "/relay-prefix" });
  const data = createTempData(t, "relay-v2-host-");
  const tokens = new AccessTokenStore(data);
  t.after(() => tokens.close());
  const validPsk = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections());

  let backendHitCount = 0;
  let canceledStreamAborted = false;
  const largePayload = randomBytes(MUX_MAX_CHUNK_BYTES * 3 + 5000);

  const backend = createServer((req: IncomingMessage, res: ServerResponse) => {
    backendHitCount += 1;
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      // Every bridged request must be non-local and carry the verified Bearer token.
      assert.equal(isLocalConnection(req), false);
      const admission = await auth.gate(req, res, pathname);
      if (admission.handled) return;
      assert.equal(admission.auth?.local, false);

      if (pathname === "/api/hello" && req.method === "GET") {
        res
          .writeHead(200, {
            "content-type": "application/json",
            "x-echo-header": String(req.headers["x-custom"] ?? ""),
          })
          .end(JSON.stringify({ ok: true, local: admission.auth?.local }));
        return;
      }
      if (pathname === "/api/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            size: Buffer.concat(chunks).length,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        return;
      }
      if (pathname === "/api/large" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(largePayload);
        return;
      }
      if (pathname === "/api/slow" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("chunk-1");
        req.once("close", () => {
          canceledStreamAborted = true;
        });
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });

  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    assert.equal(isLocalConnection(req), false);
    const cred = auth.admitUpgrade(req, socket);
    if (!cred) return;
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data, isBinary) => {
        if (isBinary)
          ws.send(Buffer.concat([Buffer.from("bin:"), rawToBuffer(data)]), { binary: true });
        else ws.send(`echo:${rawToBuffer(data).toString("utf8")}`, { binary: false });
      });
    });
  });

  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  t.after(() => {
    for (const c of backendWss.clients) c.terminate();
    backendWss.close();
    backend.close();
  });

  const relay = new RemoteRelay(data, true, backend, trust, undefined, {
    localPort: () => backendPort,
    appVersion: "0.99.0-test",
    peerId: "node-host-v2",
    accessTokens: tokens,
  });
  t.after(() => relay.close());

  const rpc = new RpcRegistry();
  registerRelayRpc(rpc, tokens, relay);
  registerRelayPairRpc(rpc, tokens, relay);

  // Paste self-hosted link directly into relaySet -> auto-extracts relayUrl and accessKey.
  const setupLink = `${relayServer.baseUrl}#accessKey=${accessKey}`;
  assert.deepEqual(parseRelayV2SetupLink(setupLink), {
    relayUrl: relayServer.baseUrl,
    accessKey,
  });

  const localAuth = { credential: LOCAL_CREDENTIAL, local: true, release() {} };
  const setResult = await rpc.dispatch(
    "codexhost/relaySet",
    { args: { enabled: true, protocol: "v2", link: setupLink } },
    localAuth,
  );
  assert.equal(setResult.ok, true);
  assert.equal((setResult.value as { status: string }).status, "connecting");
  await until(() => relay.state.status === "connected");

  const expectedHostId = relayIdentity(data).id;
  assert.equal(relay.state.status, "connected");
  assert.equal(relay.state.protocol, "v2");
  assert.equal(relay.state.hostId, expectedHostId);
  assert.equal(relay.state.relayUrl, relayServer.baseUrl);
  assert.equal("certificate" in relay.state, false);
  webRelayStateSchema.parse(relay.state);
  webAccessStateSchema.parse({
    secret: validPsk,
    lastUsedAt: null,
    networkUrls: [{ kind: "relay", url: relay.state.url }],
    tailscale: { status: "not-installed" },
    relay: relay.access,
  });

  // Verify persistence in service.json
  const saved = readServiceOptions(data);
  assert.equal(saved.relayProtocol, "v2");
  assert.equal(saved.relayV2Url, relayServer.baseUrl);
  assert.equal(saved.relayV2AccessKey, accessKey);

  // Verify codexhost/relayPair returns full v2 fragment link containing key=<secret>
  const pairDispatch = await rpc.dispatch(
    RELAY_PAIR_METHOD,
    { args: {} },
    localAuth,
    undefined,
    false,
  );
  assert.equal(pairDispatch.ok, true);
  const pairResult = pairDispatch.value as { url: string; token: string };
  assert.equal(pairResult.token, validPsk);
  assert.ok(pairResult.url.includes("#v=2&"));
  assert.ok(pairResult.url.includes(`host=${expectedHostId}`));
  assert.ok(pairResult.url.includes(`key=${encodeURIComponent(validPsk)}`));

  // 1) Wrong PSK -> host rejects with 4401 and local backend receives 0 requests.
  await assert.rejects(
    openDirectE2eeClient({ relayUrl: relayServer.baseUrl, hostId: expectedHostId, psk: "bad-psk" }),
    (err: unknown) => (err as { code?: number }).code === 4401,
  );
  assert.equal(backendHitCount, 0);

  // 2) Valid PSK -> HTTP GET, POST, large chunked streaming download, unsafe path block, STREAM_RST, PING/PONG, WS.
  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: expectedHostId,
    psk: validPsk,
  });
  t.after(() => client.close());
  assert.equal(client.appVersion, "0.99.0-test");

  // HTTP GET
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 1,
    head: {
      method: "GET",
      path: "/api/hello",
      headers: { "x-custom": "ok", authorization: "Bearer forged-token", connection: "keep-alive" },
      hasBody: false,
    },
  });
  const getHead = await client.nextMux();
  assert.equal(getHead.type, MUX_HTTP_RES_HEAD);
  assert.equal(getHead.head.status, 200);
  assert.equal(getHead.head.headers["x-echo-header"], "ok");
  const getBody = await client.nextMux();
  assert.equal(getBody.type, MUX_HTTP_RES_BODY);
  assert.deepEqual(JSON.parse(getBody.chunk.toString("utf8")), { ok: true, local: false });
  assert.equal((await client.nextMux()).type, MUX_HTTP_RES_END);

  // HTTP POST with body
  const postText = JSON.stringify({ greeting: "hello-relay-v2" });
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 2,
    head: {
      method: "POST",
      path: "/api/echo",
      headers: { "content-type": "application/json" },
      hasBody: true,
    },
  });
  client.sendMux({ type: MUX_HTTP_REQ_BODY, streamId: 2, chunk: Buffer.from(postText, "utf8") });
  client.sendMux({ type: MUX_HTTP_REQ_END, streamId: 2 });
  const postHead = await client.nextMux();
  assert.equal(postHead.type, MUX_HTTP_RES_HEAD);
  assert.equal(postHead.head.status, 200);
  const postBody = await client.nextMux();
  assert.equal(postBody.type, MUX_HTTP_RES_BODY);
  assert.deepEqual(JSON.parse(postBody.chunk.toString("utf8")), {
    size: postText.length,
    body: postText,
  });
  assert.equal((await client.nextMux()).type, MUX_HTTP_RES_END);

  // Large streaming download (> 192 KiB split into <= 64 KiB mux frames)
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 3,
    head: { method: "GET", path: "/api/large", headers: {}, hasBody: false },
  });
  const largeHead = await client.nextMux();
  assert.equal(largeHead.type, MUX_HTTP_RES_HEAD);
  assert.equal(largeHead.head.status, 200);
  const receivedChunks: Buffer[] = [];
  for (;;) {
    const frame = await client.nextMux();
    if (frame.type === MUX_HTTP_RES_END) break;
    assert.equal(frame.type, MUX_HTTP_RES_BODY);
    assert.ok(frame.chunk.length <= MUX_MAX_CHUNK_BYTES);
    receivedChunks.push(frame.chunk);
  }
  assert.ok(receivedChunks.length >= 4);
  assert.deepEqual(Buffer.concat(receivedChunks), largePayload);

  // Unsafe paths must be rejected with STREAM_RST without hitting backend.
  const hitsBeforeUnsafe = backendHitCount;
  for (const unsafePath of ["//evil.example/steal", "http://evil.example/steal", "/bad\r\npath"]) {
    client.sendMux({
      type: MUX_HTTP_REQ_HEAD,
      streamId: 40,
      head: { method: "GET", path: unsafePath, headers: {}, hasBody: false },
    });
    const rst = await client.nextMux();
    assert.equal(rst.type, MUX_STREAM_RST);
  }
  assert.equal(backendHitCount, hitsBeforeUnsafe);

  // STREAM_RST cancels an in-flight streaming request.
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 4,
    head: { method: "GET", path: "/api/slow", headers: {}, hasBody: false },
  });
  assert.equal((await client.nextMux()).type, MUX_HTTP_RES_HEAD);
  assert.equal((await client.nextMux()).type, MUX_HTTP_RES_BODY);
  client.sendMux({ type: MUX_STREAM_RST, streamId: 4, message: "client canceled" });
  await until(() => canceledStreamAborted);

  // PING / PONG
  const pingData = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  client.sendMux({ type: MUX_PING, streamId: 0, payload: pingData });
  const pong = await client.nextMux();
  assert.equal(pong.type, MUX_PONG);
  assert.deepEqual(pong.payload, pingData);

  // WebSocket bidirectional text & binary + close
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 5,
    open: { path: "/api/remote.mux", protocols: [] },
  });
  const wsOpenOk = await client.nextMux();
  assert.equal(wsOpenOk.type, MUX_WS_OPEN_OK);
  client.sendMux({ type: MUX_WS_TEXT, streamId: 5, text: "ping-text" });
  const wsTextReply = await client.nextMux();
  assert.equal(wsTextReply.type, MUX_WS_TEXT);
  assert.equal(wsTextReply.text, "echo:ping-text");
  client.sendMux({ type: MUX_WS_BINARY, streamId: 5, data: Buffer.from([9, 8, 7]) });
  const wsBinReply = await client.nextMux();
  assert.equal(wsBinReply.type, MUX_WS_BINARY);
  assert.deepEqual(wsBinReply.data, Buffer.concat([Buffer.from("bin:"), Buffer.from([9, 8, 7])]));
  client.sendMux({ type: MUX_WS_CLOSE, streamId: 5, code: 1000, reason: "done" });

  // 3) Graceful drain -> host enters connecting(draining) and reconnects cleanly.
  const regCountBeforeDrain = relayServer.registrations.length;
  let sawDrainingState = false;
  const pollDrain = setInterval(() => {
    if (relay.state.status === "connecting" && relay.state.reason === "draining") {
      sawDrainingState = true;
    }
  }, 10);
  t.after(() => clearInterval(pollDrain));
  relayServer.drainAll(100);
  await until(
    () =>
      relayServer.registrations.length > regCountBeforeDrain && relay.state.status === "connected",
  );
  clearInterval(pollDrain);
  assert.equal(sawDrainingState, true);
});

it("connects cross-computer Peer over Relay v2 via managedLoopbackPort end-to-end", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const remoteData = createTempData(t, "relay-v2-peer-remote-");
  const remoteTokens = new AccessTokenStore(remoteData);
  t.after(() => remoteTokens.close());
  const remoteSecret = remoteTokens.current().secret;
  const remoteTrust = new RequestTrust(undefined);
  const remoteAuth = new AccessAuth(remoteTokens, remoteTrust, new CredentialConnections());
  const remoteNodeId = "remote-v2-node-01";
  const remoteEpoch = randomUUID();

  const remoteServer = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      const admission = await remoteAuth.gate(req, res, pathname);
      if (admission.handled) return;
      if (pathname === "/api/peer/v1/manifest" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            version: "0.99.0",
            nodeId: remoteNodeId,
            hostname: "peer-v2-mac",
            platform: process.platform,
            homeDir: "/Users/peer",
            epoch: remoteEpoch,
            projects: [{ id: "proj-1", name: "demo", path: "/Users/peer/demo", threadIds: [] }],
          }),
        );
        return;
      }
      if (pathname === "/api/ch/v1/events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        res.write(
          `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch: remoteEpoch, sequence: 1 }, reset: false })}\n`,
        );
        const keepAlive = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write("\n");
        }, 500);
        keepAlive.unref();
        req.once("close", () => clearInterval(keepAlive));
        return;
      }
      if (pathname === "/api/ch/v1/rpc" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string };
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ result: { echoedMethod: body.method, overRelayV2: true } }));
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });
  const remoteWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  remoteServer.on("upgrade", (req, socket, head) => {
    const cred = remoteAuth.admitUpgrade(req, socket);
    if (!cred) return;
    remoteWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data, isBinary) => {
        ws.send(isBinary ? rawToBuffer(data) : `ws-ok:${rawToBuffer(data).toString("utf8")}`, {
          binary: isBinary,
        });
      });
    });
  });

  remoteServer.listen(0, "127.0.0.1");
  await once(remoteServer, "listening");
  const remotePort = (remoteServer.address() as { port: number }).port;
  t.after(() => {
    for (const c of remoteWss.clients) c.terminate();
    remoteWss.close();
    remoteServer.close();
  });

  // Start RemoteRelay in v2 mode on the remote peer computer.
  const remoteRelay = new RemoteRelay(remoteData, true, remoteServer, remoteTrust, undefined, {
    localPort: () => remotePort,
    appVersion: "0.99.0",
    peerId: remoteNodeId,
    accessTokens: remoteTokens,
  });
  t.after(() => remoteRelay.close());
  remoteRelay.setEnabled(true, undefined, {
    protocol: "v2",
    kind: "self-hosted",
    relayUrl: relayServer.baseUrl,
  });
  await until(() => remoteRelay.state.status === "connected");

  const pairingLink = remoteRelay.pairingUrl(remoteSecret);
  assert.ok(pairingLink);

  // Local peer parses the `#v=2&...` link cleanly.
  const parsed = parseConnectionLink(pairingLink, { allowLoopback: true });
  assert.equal(parsed.transportKind, "relay-v2");
  assert.equal(parsed.encrypted, true);
  assert.equal(parsed.token, remoteSecret);
  assert.equal(parsed.relayV2?.hostId, relayIdentity(remoteData).id);
  assert.equal(parsed.relayV2?.relayUrl, relayServer.baseUrl);

  // Add the remote peer to local PeerHostManager via RPC.
  const localData = createTempData(t, "relay-v2-peer-local-");
  const store = new PeerHostStore(localData);
  const events = new EventHub();
  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: true,
    localNodeId: "local-hub-node",
  });
  t.after(() => manager.close());

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const localAuth = { credential: LOCAL_CREDENTIAL, local: true, release() {} };

  const addDispatch = await rpc.dispatch(
    REMOTE_PEERS_METHODS.add,
    { args: { connectionUrl: pairingLink } },
    localAuth,
  );
  assert.equal(addDispatch.ok, true);
  const added = addDispatch.value as {
    peer: {
      peerId: string;
      hostId: string;
      transportKind: string;
      encrypted: boolean;
      name: string;
    };
  };
  assert.equal(added.peer.transportKind, "relay-v2");
  assert.equal(added.peer.encrypted, true);
  assert.equal(added.peer.name, "peer-v2-mac");

  const peerClient = manager.client(added.peer.hostId);
  assert.ok(peerClient);
  await until(() => peerClient.state === "connected" && peerClient.isStreamOnline);

  // Managed loopback port is exposed and used by PeerHostClient.
  const loopbackPorts = manager.managedLoopbackPorts();
  assert.equal(loopbackPorts.length, 1);
  assert.equal(peerClient.httpOrigin(), `http://127.0.0.1:${String(loopbackPorts[0])}`);

  // Send a /api/ch/v1/rpc POST through the Peer v2 E2EE loopback tunnel.
  const rpcReply = await peerClient.post<{ echoedMethod: string; overRelayV2: boolean }>("rpc", {
    method: "demo/ping",
  });
  assert.deepEqual(rpcReply, { echoedMethod: "demo/ping", overRelayV2: true });

  // Verify WebSocket forwarding through the same managed loopback port works end-to-end.
  const ws = new WebSocket(`ws://127.0.0.1:${String(loopbackPorts[0])}/api/remote.mux`, {
    headers: { authorization: `Bearer ${remoteSecret}` },
  });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send("hello-peer-ws");
  const [wsMsg] = await once(ws, "message");
  assert.equal(rawToBuffer(wsMsg as RawData).toString("utf8"), "ws-ok:hello-peer-ws");
  ws.close();
});

it("defaults self-hosted Relay v2 web entry to the self-hosted relay URL instead of the official entry", () => {
  assert.equal(
    relayV2WebEntryUrl({ relayKind: "official", relayProtocol: "v2" }),
    OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  );
  assert.equal(
    relayV2WebEntryUrl({
      relayKind: "self-hosted",
      relayProtocol: "v2",
      relayV2Url: "wss://relay.example.com:8443/",
    }),
    "https://relay.example.com:8443",
  );
  assert.equal(
    relayV2WebEntryUrl({
      relayKind: "self-hosted",
      relayProtocol: "v2",
      relayV2Url: "http://127.0.0.1:18443/",
    }),
    "http://127.0.0.1:18443",
  );
});
