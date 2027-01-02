import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname as osHostname, tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { deriveId } from "@codexhost/remote-relay/protocol";
import {
  REMOTE_PEERS_METHODS,
  webAccessStateSchema,
  webRelayStateSchema,
} from "@codexhost/shared-contracts";
import { registerAccessTokenRpc } from "../src/access-token-rpc.ts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections, LOCAL_CREDENTIAL } from "../src/auth.ts";
import { readServiceOptions } from "../src/background-service.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import {
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  relayV2DialUrl,
  relayV2WebEntryUrl,
} from "../src/remote-relay/settings.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore, parseConnectionLink } from "../src/peer-host-store.ts";
import { LAN_PATH, PeerLanListener } from "../src/peer-lan-listener.ts";
import { lanNetwork, LAN_MANIFEST, PeerLanRoute } from "../src/peer-lan.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { PeerRelayV2Tunnel } from "../src/peer-relay-v2-tunnel.ts";
import {
  isLocalConnection,
  RELAY_V2_BRIDGE_HEADER,
  relayV2BridgeHeaderValue,
  RequestTrust,
} from "../src/request-trust.ts";
import { classifyRemoteAccessChannel } from "../src/web-telemetry.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";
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
  createResumeHello,
  MUX_ACK,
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
  MUX_WS_BINARY_PART,
  MUX_WS_CLOSE,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
  MUX_WS_TEXT_GZIP,
  MUX_WS_TEXT_GZIP_PART,
  MUX_WS_TEXT_PART,
  PACKET_RESUME_OK,
  PACKET_RESUME_REJECT,
  RELAY_V2_MAX_FRAME_BYTES,
  parseAndVerifyResumeOk,
  parseResumeReject,
  sanitizeRelayHostName,
  type MuxFrame,
  type RelayV2Cipher,
} from "../src/remote-relay-v2/crypto.ts";
import { isSafeRelativeBridgePath } from "../src/remote-relay-v2/bridge.ts";
import {
  buildRelayV2RegisterSignBytes,
  buildRelayV2StandbySignBytes,
  connectRelayV2,
} from "../src/remote-relay-v2/client.ts";
import { serveFileUpload } from "../src/ch-file-upload-http.ts";
import { WebFiles } from "../src/web-files.ts";
import { WebImages } from "../src/web-images.ts";
import {
  createProxiedXMLHttpRequestClass,
  fetchOverSessionNoSw,
  installFileUploadHook,
} from "../../../services/relay-v2/web-shell/boot.js";
import { RelayV2MuxSession } from "../../../services/relay-v2/web-shell/mux.js";
import {
  buildRelayV2WsUrl,
  decodeCompactRelayV2Fragment,
  encodeCompactRelayV2Fragment,
  formatRelayV2AccessUrl,
  OFFICIAL_RELAY_V2_URL,
  parseRelayV2PeerLink,
  parseRelayV2SetupLink,
} from "../src/remote-relay-v2/links.ts";
import { WsFragmentAssembler } from "../src/remote-relay-v2/ws-fragments.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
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
  options: {
    accessKey?: string;
    basePath?: string;
    heartbeatIntervalMs?: number;
    standbyPool?: boolean;
    clientIp?: () => string | undefined;
    enforceMaxFrameBytes?: boolean;
  } = {},
) {
  const basePath = (options.basePath ?? "").replace(/\/+$/u, "");
  const hosts = new Map<string, { ws: WebSocket; pubKey: ReturnType<typeof createPublicKey> }>();
  const standbyPools = new Map<string, WebSocket[]>();
  const pendingPairs = new Map<string, { hostId: string; clientWs: WebSocket }>();
  const registrations: Array<{ hostId: string; appVersion: string; accessKey?: string }> = [];
  const activePairs = new Set<{ clientWs: WebSocket; hostWs: WebSocket; blackhole: boolean }>();
  const clientPacketTypes: number[] = [];
  const hostPacketTypes: number[] = [];
  let standbyPairCount = 0;
  let incomingCount = 0;
  let connectPaused = false;
  let failNextConnectCount = 0;
  let failNextConnectCode = 1011;
  const deferredConnects: Array<() => void> = [];

  const forwardPair = (clientWs: WebSocket, hostWs: WebSocket, notifyHostPaired: boolean) => {
    const pair = { clientWs, hostWs, blackhole: false };
    activePairs.add(pair);
    const cleanupPair = () => {
      activePairs.delete(pair);
    };
    const forward = (src: WebSocket, dst: WebSocket, fromClient: boolean) => {
      src.on("message", (data, isBinary) => {
        if (dst.readyState !== WebSocket.OPEN) return;
        if (!isBinary) {
          src.close(4400, "binary only");
          dst.close(4400, "binary only");
          return;
        }
        const buf = rawToBuffer(data);
        if (buf.length > 0) {
          (fromClient ? clientPacketTypes : hostPacketTypes).push(buf[0]!);
        }
        if (pair.blackhole) return;
        if (options.enforceMaxFrameBytes && buf.length > RELAY_V2_MAX_FRAME_BYTES) {
          src.close(1009, "frame too large");
          dst.close(1009, "frame too large");
          return;
        }
        dst.send(buf, { binary: true });
      });
      src.once("close", (code, reason) => {
        cleanupPair();
        if (dst.readyState === WebSocket.OPEN || dst.readyState === WebSocket.CONNECTING) {
          const safeCode = code >= 1000 && code !== 1005 && code !== 1006 ? code : 1000;
          dst.close(safeCode, reason.toString("utf8"));
        }
      });
    };
    forward(clientWs, hostWs, true);
    forward(hostWs, clientWs, false);
    if (notifyHostPaired) {
      hostWs.send(
        JSON.stringify({
          type: "paired",
          clientIpRef: options.clientIp && randomBytes(16).toString("base64url"),
        }),
      );
    }
    clientWs.send(JSON.stringify({ type: "paired" }));
  };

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
          features: options.standbyPool ? ["e2ee", "drain", "standby-pool"] : ["e2ee", "drain"],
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
          if (msg.type === "get_client_ip") {
            assert.ok(registeredHostId);
            ws.send(
              JSON.stringify({ type: "client_ip", ref: msg.ref, clientIp: options.clientIp?.() }),
            );
            return;
          }
          if (msg.type !== "register") return;
          const hostId = String(msg.hostId ?? "");
          const publicKeyRaw = Buffer.from(String(msg.publicKey ?? ""), "base64url");
          const signature = Buffer.from(String(msg.signature ?? ""), "base64url");
          const accessKey = typeof msg.accessKey === "string" ? msg.accessKey : undefined;
          if (options.clientIp) assert.equal(msg.supportsIpLookup, true);
          assert.equal(msg.requestClientIp, undefined);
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
          if (prev && prev.ws !== ws) {
            prev.ws.close(4409, "replaced");
          }
          registeredHostId = hostId;
          hosts.set(hostId, { ws, pubKey });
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
              ...(options.standbyPool ? { standbyPoolSize: 2 } : {}),
            }),
          );
        });
        ws.once("close", () => {
          if (registeredHostId && hosts.get(registeredHostId)?.ws === ws) {
            hosts.delete(registeredHostId);
            const pool = standbyPools.get(registeredHostId);
            standbyPools.delete(registeredHostId);
            for (const sb of pool ?? []) sb.close(1001, "host_offline");
          }
        });
      });
      return;
    }

    const standbyPrefix = `${basePath}/v2/standby/`;
    if (options.standbyPool && pathname.startsWith(standbyPrefix)) {
      const hostId = decodeURIComponent(pathname.slice(standbyPrefix.length));
      wss.handleUpgrade(req, socket, head, (standbyWs) => {
        const hostEntry = hosts.get(hostId);
        if (!hostEntry || hostEntry.ws.readyState !== WebSocket.OPEN) {
          standbyWs.close(4404, "offline");
          return;
        }
        const nonce = randomBytes(32).toString("base64url");
        standbyWs.send(JSON.stringify({ type: "challenge", nonce }));
        const onAuth = (data: RawData, isBinary: boolean) => {
          if (isBinary) {
            standbyWs.close(4400, "expected text");
            return;
          }
          standbyWs.off("message", onAuth);
          const msg = JSON.parse(rawToBuffer(data).toString("utf8")) as Record<string, unknown>;
          const sig = Buffer.from(String(msg.signature ?? ""), "base64url");
          const ok =
            msg.type === "standby" &&
            msg.hostId === hostId &&
            verify(null, buildRelayV2StandbySignBytes(hostId, nonce), hostEntry.pubKey, sig);
          if (!ok) {
            standbyWs.close(4401, "invalid standby sig");
            return;
          }
          const pool = standbyPools.get(hostId) ?? [];
          if (pool.length >= 2) {
            standbyWs.close(4429, "standby_pool_full");
            return;
          }
          standbyWs.send(JSON.stringify({ type: "standby_ready" }));
          pool.push(standbyWs);
          standbyPools.set(hostId, pool);
          standbyWs.once("close", () => {
            const list = standbyPools.get(hostId);
            if (!list) return;
            const idx = list.indexOf(standbyWs);
            if (idx >= 0) list.splice(idx, 1);
          });
        };
        standbyWs.on("message", onAuth);
      });
      return;
    }

    const connectPrefix = `${basePath}/v2/connect/`;
    if (pathname.startsWith(connectPrefix)) {
      const hostId = decodeURIComponent(pathname.slice(connectPrefix.length));
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const dispatch = () => {
          if (clientWs.readyState !== WebSocket.OPEN) return;
          if (failNextConnectCount > 0) {
            failNextConnectCount -= 1;
            clientWs.close(failNextConnectCode, "injected handshake failure");
            return;
          }
          const hostEntry = hosts.get(hostId);
          if (!hostEntry || hostEntry.ws.readyState !== WebSocket.OPEN) {
            clientWs.close(4404, "offline");
            return;
          }
          const pool = standbyPools.get(hostId);
          while (pool && pool.length > 0) {
            const standbyWs = pool.shift()!;
            if (standbyWs.readyState !== WebSocket.OPEN) continue;
            standbyPairCount += 1;
            hostEntry.ws.send(
              JSON.stringify({ type: "replenish_standby", available: pool.length, target: 2 }),
            );
            forwardPair(clientWs, standbyWs, true);
            return;
          }
          incomingCount += 1;
          const pairToken = randomBytes(24).toString("base64url");
          pendingPairs.set(pairToken, { hostId, clientWs });
          clientWs.once("close", () => pendingPairs.delete(pairToken));
          hostEntry.ws.send(
            JSON.stringify({
              type: "incoming",
              pairToken,
              clientIpRef: options.clientIp && randomBytes(16).toString("base64url"),
            }),
          );
        };
        if (connectPaused) {
          deferredConnects.push(dispatch);
        } else {
          dispatch();
        }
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
        forwardPair(clientWs, acceptWs, false);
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
    getStandbyPairCount: () => standbyPairCount,
    getIncomingCount: () => incomingCount,
    standbyCount: (hostId: string) => (standbyPools.get(hostId) ?? []).length,
    getActivePairCount: () => activePairs.size,
    getClientPacketTypes: () => [...clientPacketTypes],
    getHostPacketTypes: () => [...hostPacketTypes],
    dropActivePairs() {
      for (const pair of [...activePairs]) {
        activePairs.delete(pair);
        pair.clientWs.terminate();
        pair.hostWs.terminate();
      }
    },
    blackholeActivePairs() {
      for (const pair of activePairs) {
        pair.blackhole = true;
      }
    },
    drainAll(retryAfterMs = 150) {
      for (const entry of hosts.values()) {
        if (entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.send(JSON.stringify({ type: "drain", retryAfterMs }));
        }
      }
    },
    pauseConnect() {
      connectPaused = true;
    },
    resumeConnect() {
      connectPaused = false;
      while (deferredConnects.length > 0) {
        deferredConnects.shift()!();
      }
    },
    failNextConnects(count: number, code = 1011) {
      failNextConnectCount = count;
      failNextConnectCode = code;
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
  resumeKey: Buffer;
  tunnelSessionId: string | undefined;
  appVersion: string;
  hostName: string | undefined;
  sendMux(frame: MuxFrame): void;
  nextMux(timeoutMs?: number): Promise<MuxFrame>;
  close(): void;
}> {
  const ws = new WebSocket(buildRelayV2WsUrl(options.relayUrl, `/v2/connect/${options.hostId}`), {
    perMessageDeflate: false,
  });
  const hello = createClientHello({ hostId: options.hostId, psk: options.psk });

  const { cipher, meta, resumeKey } = await new Promise<ReturnType<typeof completeClientHandshake>>(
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
    resumeKey,
    tunnelSessionId: meta.tunnelSessionId,
    appVersion: meta.appVersion,
    hostName: meta.hostName,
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
  let clientIp: string | undefined = "2001:db8::7";
  let lookups = 0;
  const relayServer = await startMockRelayV2(t, {
    accessKey,
    basePath: "/relay-prefix",
    clientIp: () => {
      lookups++;
      return clientIp;
    },
  });
  const data = createTempData(t, "relay-v2-host-");
  const tokens = new AccessTokenStore(data);
  t.after(() => tokens.close());
  const validPsk = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const workspaces = new Workspaces(data, data.root);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections(), workspaces);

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
  assert.equal(lookups, 0);

  // A project link must also negotiate its own key through the relay. The
  // bridge carries that key, so the local gateway still enforces project scope.
  registerAccessTokenRpc(rpc, tokens, {
    projects: { workspaces, pairingUrl: (secret) => relay.pairingUrl(secret) },
    port: () => backendPort,
    access: async () => ({
      networkUrls: [{ kind: "relay", url: pairResult.url }],
      tailscale: { status: "not-installed" },
      relay: relay.access,
    }),
  });
  const workspaceId = workspaces.create(data.root).workspace.workspaceId;
  tokens.setProjectSharing(true);
  const project = await rpc.dispatch("codexhost/projectLink", { args: { workspaceId } }, localAuth);
  assert.ok(project.ok);
  const link = parseRelayV2PeerLink((project.value as { url: string }).url);
  assert.ok(link && link.key !== validPsk);
  assert.equal(tokens.projectLinks()[0]?.lastConnectedAt, null);
  const guest = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: expectedHostId,
    psk: link.key,
  });
  t.after(() => guest.close());
  guest.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 1,
    head: { method: "GET", path: "/api/hello", headers: {}, hasBody: false },
  });
  const forbidden = await guest.nextMux();
  assert.equal(forbidden.type, MUX_HTTP_RES_HEAD);
  assert.equal(forbidden.head.status, 403);
  while ((await guest.nextMux()).type !== MUX_HTTP_RES_END) {
    // Drain the HTTP error response before opening the inner WebSocket.
  }
  await until(() => tokens.projectLinks()[0]?.lastIp === "2001:db8::7");
  assert.equal(lookups, 1);
  guest.sendMux({
    type: MUX_WS_OPEN,
    streamId: 2,
    open: { path: "/api/remote.mux", protocols: [] },
  });
  assert.equal((await guest.nextMux()).type, MUX_WS_OPEN_OK);
  assert.equal(tokens.projectLinks()[0]?.lastIp, "2001:db8::7");
  for (clientIp of [undefined, "192.0.2.1, 192.0.2.2"]) {
    const before = lookups;
    const other = await openDirectE2eeClient({
      relayUrl: relayServer.baseUrl,
      hostId: expectedHostId,
      psk: link.key,
    });
    await until(() => lookups > before && tokens.projectLinks()[0]?.lastIp === null);
    other.close();
    assert.equal(tokens.projectLinks()[0]?.lastIp, null);
    assert.ok(tokens.projectLinks()[0]?.lastConnectedAt);
  }
  tokens.setProjectSharing(false);
  const projectLookups = lookups;

  // 2) Valid PSK -> HTTP GET, POST, large chunked streaming download, unsafe path block, STREAM_RST, PING/PONG, WS.
  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: expectedHostId,
    psk: validPsk,
  });
  t.after(() => client.close());
  assert.equal(lookups, projectLookups);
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

  const paths: string[] = [];
  let writes = 0;
  let uploaded = Buffer.alloc(0);
  const wsPaths: string[] = [];
  t.mock.method(lanNetwork, "retryDelay", () => 250);
  let holdHandshake = false;
  const held: Array<() => void> = [];
  let dropReply = false;
  let allowLan = true;
  let handshakeNode = remoteNodeId;
  let identityData = remoteData;
  const workspaces = new Workspaces(remoteData, remoteData.root);
  const lan = new PeerLanListener({
    get data() {
      return identityData;
    },
    tokens: remoteTokens,
    get nodeId() {
      return handshakeNode;
    },
    version: "0.99.0",
    port: () => remotePort,
    enabled: () => allowLan,
    trust: remoteTrust,
  });
  t.after(() => lan.disconnect());
  const localAddress = "192.168.10.11";
  const remoteAddress = "192.168.10.12";
  let onSubnet = true;
  const advertised = [remoteAddress];
  let heartbeat: () => void;
  const sockets: WebSocket[] = [];
  // Only virtualize IP addressing. Both transports use real TCP, WebSocket, authentication and mux.
  t.mock.method(lanNetwork, "interfaces", () => ({
    en0: [
      {
        address: onSubnet ? localAddress : "192.168.11.11",
        family: "IPv4",
        netmask: "255.255.255.0",
        internal: false,
      },
    ],
  }));
  const connect = lanNetwork.connect;
  t.mock.method(lanNetwork, "connect", (url: URL) => {
    assert.equal(url.hostname, remoteAddress);
    url.hostname = "127.0.0.1";
    const socket = connect(url);
    sockets.push(socket);
    return socket;
  });
  const remoteServer = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      const admission = await remoteAuth.gate(req, res, pathname);
      if (admission.handled) return;
      if (pathname === "/api/peer/v1/manifest" && req.method === "GET") {
        assert.equal(admission.auth?.local, false);
        assert.equal(isLocalConnection(req), false);
        paths.push(remoteTrust.isRelay(req) ? "relay" : "lan");
        if (dropReply && !remoteTrust.isRelay(req)) {
          lan.disconnect();
          return;
        }
        const result = await peerEndpoint(
          "GET",
          new URL(pathname, "http://localhost"),
          undefined,
          workspaces,
          new RpcRegistry(),
          remoteEpoch,
          "0.99.0",
          {
            hostname: "peer-v2-mac",
            nodeId: remoteNodeId,
            lanDirect: lan.enabled,
            getShareOrigins: async () =>
              advertised.map((address) => ({
                kind: "lan" as const,
                origin: "http://" + address + ":" + String(remotePort),
              })),
          },
        );
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      if (pathname === "/api/ch/v1/events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        res.write(
          `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch: remoteEpoch, sequence: 1 }, reset: false })}\n`,
        );
        // Trigger the normal background manifest refresh deterministically.
        heartbeat = () => {
          res.write("\n");
        };
        return;
      }
      if (pathname === "/api/peer/v1/uploads") {
        assert.equal(admission.auth?.local, false);
        assert.equal(remoteTrust.isRelay(req), false);
        assert.equal(req.headers["content-type"], "application/octet-stream");
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        uploaded = Buffer.concat(chunks);
        writes++;
        if (dropReply) {
          lan.disconnect();
          return;
        }
        res.end("ok");
        return;
      }
      if (pathname === "/api/peer/v1/file") {
        res.end(uploaded);
        return;
      }
      if (pathname === "/api/peer/v1/account/quota") {
        res.end(remoteTrust.isRelay(req) ? "relay" : "lan");
        return;
      }
      if (pathname === "/api/ch/v1/rpc" && req.method === "POST") {
        assert.equal(remoteTrust.isRelay(req), false);
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string };
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            result: { echoedMethod: body.method, overRelayV2: remoteTrust.isRelay(req) },
          }),
        );
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });
  const remoteWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  remoteServer.on("upgrade", (req, socket, head) => {
    if (req.url === LAN_PATH) {
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      req.headers.host = remoteAddress + ":" + String(remotePort);
      Object.defineProperties(req.socket, {
        localAddress: { value: remoteAddress },
        remoteAddress: { value: localAddress },
      });
      if (holdHandshake) {
        held.push(() => lan.upgrade(req, socket, head));
        return;
      }
      return lan.upgrade(req, socket, head);
    }
    if (req.url?.startsWith("/api/peer/v1/")) {
      assert.equal(isLocalConnection(req), false);
      wsPaths.push(remoteTrust.isRelay(req) ? "relay" : "lan");
    }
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
    manifestRefreshIntervalMs: 0,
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

  const update = (preferLan: boolean, loopback = true) =>
    rpc.dispatch(
      REMOTE_PEERS_METHODS.update,
      { args: { peerId: added.peer.peerId, preferLan } },
      localAuth,
      undefined,
      false,
      undefined,
      undefined,
      loopback,
    );
  const get = async (expected: string) => {
    const before = paths.length;
    const response = await fetch(peerClient.httpOrigin() + LAN_MANIFEST);
    assert.equal(response.status, 200);
    await response.json();
    assert.deepEqual(paths.slice(before), [expected]);
  };
  assert.deepEqual([...new Set(paths)], ["relay"]);
  assert.equal((await update(true, false)).ok, false);
  await get("relay");
  assert.equal(sockets.length, 0);
  const enable = async () => {
    const result = await update(true);
    assert.equal(result.ok, true);
    assert.equal(store.load()[0]?.preferLan, true);
  };
  const disable = async () => {
    assert.equal((await update(false)).ok, true);
    assert.equal(store.load()[0]?.preferLan, undefined);
  };
  for (const failure of ["disabled", "wrong key", "wrong node"]) {
    allowLan = failure !== "disabled";
    identityData = failure === "wrong key" ? localData : remoteData;
    handshakeNode = failure === "wrong node" ? randomUUID() : remoteNodeId;
    const before = sockets.length;
    await enable();
    await until(() => sockets.length > before && sockets.at(-1)?.readyState === WebSocket.CLOSED);
    await get("relay");
    await disable();
  }
  handshakeNode = remoteNodeId;
  const tunnel = (
    manager as unknown as { relayV2Tunnels: Map<string, PeerRelayV2Tunnel> }
  ).relayV2Tunnels.get(added.peer.peerId)!;
  const waitLan = () => until(() => tunnel.diagnostics.current === "lan");
  const origin = peerClient.httpOrigin();
  const openWs = async (path: string) => {
    const ws = new WebSocket(origin.replace("http:", "ws:") + path);
    t.after(() => ws.terminate());
    await once(ws, "open");
    return ws;
  };
  const echo = async (ws: WebSocket) => {
    ws.send("test");
    const [msg] = await once(ws, "message");
    assert.equal(String(msg), "ws-ok:test");
  };
  const oldWs = await openWs("/api/peer/v1/terminals/mux");
  await echo(oldWs);
  holdHandshake = true;
  await enable();
  await until(() => held.length === 1);
  await disable();
  held.shift()!();
  await until(() => sockets.at(-1)?.readyState === WebSocket.CLOSED);
  await enable();
  await until(() => held.length === 1);
  allowLan = false;
  held.shift()!();
  holdHandshake = false;
  await until(() => sockets.at(-1)?.readyState === WebSocket.CLOSED);
  await disable();
  allowLan = true;
  await until(() => sockets.at(-1)?.readyState === WebSocket.CLOSED);
  await get("relay");
  await t.test("rediscovers LAN after joining the subnet with an unchanged manifest", async () => {
    onSubnet = false;
    const attempts = sockets.length;
    await enable();
    await get("relay");
    assert.equal(sockets.length, attempts);
    onSubnet = true;
    heartbeat();
    await waitLan();
    assert.equal(sockets.length, attempts + 1);
  });
  await get("lan");
  assert.equal(tunnel.diagnostics.oldRelayStreams, true);
  await echo(oldWs);
  for (const path of ["/api/peer/v1/terminals/mux", "/api/peer/v1/port-forward?port=8080"]) {
    const clientWs = await openWs(path);
    await echo(clientWs);
    if (path.endsWith("/mux")) {
      await t.test(
        "keeps a live LAN terminal when the remote advertises another interface",
        async () => {
          const session = tunnel.lan.active;
          assert.ok(session);
          advertised.push("192.168.10.13");
          heartbeat();
          await until(() => peerClient.manifest?.shareOrigins?.length === 2);
          assert.equal(tunnel.lan.active, session);
          await echo(clientWs);
          advertised.pop();
          heartbeat();
          await until(() => peerClient.manifest?.shareOrigins?.length === 1);
          assert.equal(tunnel.lan.active, session);
        },
      );
    }
    clientWs.close();
  }
  assert.deepEqual(wsPaths, ["relay", "lan", "lan"]);
  assert.equal(await (await fetch(origin + "/api/peer/v1/account/quota")).text(), "relay");
  const payload = randomBytes(1024 * 1024 + 731);
  const upload = () =>
    fetch(origin + "/api/peer/v1/uploads", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: payload,
    });
  const start = tunnel.diagnostics;
  assert.equal(await (await upload()).text(), "ok");
  await Promise.all(
    [1, 2, 3].map(async () => {
      const bytes = await (await fetch(origin + "/api/peer/v1/file")).arrayBuffer();
      assert.ok(payload.equals(Buffer.from(bytes)));
    }),
  );
  assert.ok(tunnel.diagnostics.lanBytes - start.lanBytes >= 4 * payload.length);
  assert.ok(tunnel.diagnostics.relayBytes - start.relayBytes < 8192);
  const listed = await rpc.dispatch(REMOTE_PEERS_METHODS.list, { args: {} }, localAuth);
  assert.ok(listed.ok);
  const summary = (
    listed.value as { peers: Array<{ route?: typeof tunnel.diagnostics; preferLan?: boolean }> }
  ).peers[0]!;
  assert.equal(summary.preferLan, true);
  assert.equal(summary.route?.current, "lan");
  assert.ok(summary.route!.lanBytes >= 4 * payload.length);
  assert.equal("route" in store.load()[0]!, false);
  dropReply = true;
  const failed = await upload();
  assert.equal(failed.status, 502);
  await failed.text();
  dropReply = false;
  await get("relay");
  await waitLan();
  assert.equal(writes, 2);
  // A lost response must fail the submitted stream without a second delivery.
  const beforeDrop = paths.length;
  dropReply = true;
  const lost = await fetch(peerClient.httpOrigin() + LAN_MANIFEST);
  assert.equal(lost.status, 502);
  await lost.text();
  dropReply = false;
  assert.deepEqual(paths.slice(beforeDrop), ["lan"]);
  await get("relay");
  // Automatic re-probe, without editing the saved preference.
  await waitLan();
  await get("lan");
  await disable();
  await get("relay");
  await enable();
  await waitLan();
  // Send a /api/ch/v1/rpc POST through the Peer v2 E2EE loopback tunnel.
  const rpcReply = await peerClient.post<{ echoedMethod: string; overRelayV2: boolean }>("rpc", {
    method: "demo/ping",
  });
  assert.deepEqual(rpcReply, { echoedMethod: "demo/ping", overRelayV2: false });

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
  oldWs.close();
  relayServer.pauseConnect();
  relayServer.dropActivePairs();
  await until(() => !(tunnel as unknown as { transportReady: boolean }).transportReady);
  assert.equal(tunnel.connected, true);
  await get("lan");
  lan.disconnect();
  await until(() => tunnel.diagnostics.current === "offline");
  assert.equal(tunnel.connected, false);
  relayServer.resumeConnect();
  await waitLan();
  await get("lan");
  holdHandshake = true;
  lan.disconnect();
  await until(() => held.length === 1);
  const pendingRemoval = sockets.at(-1)!;
  const snapshot = { record: peerClient.record, manifest: peerClient.manifest, state: "connected" };
  const removed = await rpc.dispatch(
    REMOTE_PEERS_METHODS.remove,
    { args: { peerId: added.peer.peerId } },
    localAuth,
  );
  assert.ok(removed.ok);
  held.shift()!();
  await until(() => pendingRemoval.readyState === WebSocket.CLOSED);
  assert.equal(tunnel.connected, false);
  assert.equal(manager.client(added.peer.hostId), undefined);
  // A separate pending dial must not authenticate with the previous secret after rotation.
  let attached = false;
  const pending = new PeerLanRoute(
    { hostId: parsed.relayV2!.hostId, token: remoteSecret },
    () => {},
    () => {
      attached = true;
      return { connected: true, close() {} };
    },
  );
  t.after(() => pending.close());
  pending.sync(snapshot);
  await until(() => held.length === 1);
  const pendingRotation = sockets.at(-1)!;
  remoteTokens.regenerate();
  held.shift()!();
  await until(() => pendingRotation.readyState === WebSocket.CLOSED);
  assert.equal(attached, false);
  pending.close();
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
  assert.equal(
    relayV2DialUrl({
      relayKind: "official",
      relayProtocol: "v2",
      relayV2DialUrl: "http://127.0.0.1:3085",
    }),
    undefined,
  );
  assert.equal(
    relayV2DialUrl({
      relayKind: "self-hosted",
      relayProtocol: "v2",
      relayV2Url: "https://relay.example.com",
    }),
    "https://relay.example.com",
  );
  assert.equal(
    relayV2DialUrl({
      relayKind: "self-hosted",
      relayProtocol: "v2",
      relayV2Url: "https://relay.example.com",
      relayV2DialUrl: "http://127.0.0.1:3085",
    }),
    "http://127.0.0.1:3085",
  );
});

it("uses relayV2DialUrl for co-located self-hosted Relay v2 transport without leaking it into advertised URLs", async (t) => {
  const accessKey = "chrv2_dial_url_test_key";
  const relayServer = await startMockRelayV2(t, { accessKey, standbyPool: true });
  const data = createTempData(t, "relay-v2-dial-url-");
  const trust = new RequestTrust(undefined);
  const tokens = new AccessTokenStore(data);
  const publicUrl = "https://relay.example.invalid";
  const publicPin = "A".repeat(43);

  const backend = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  t.after(() => backend.close());

  data.writeJson("service.json", {
    host: "127.0.0.1",
    port: backendPort,
    relayEnabled: true,
    relayKind: "self-hosted",
    relayProtocol: "v2",
    relayV2Url: publicUrl,
    relayV2DialUrl: relayServer.baseUrl,
    relayV2AccessKey: accessKey,
    relayV2Pin: publicPin,
  });

  const relay = new RemoteRelay(data, true, backend, trust, undefined, {
    localPort: () => backendPort,
    appVersion: "0.99.0-test",
    accessTokens: tokens,
  });
  t.after(() => relay.close());
  relay.start();

  await until(() => relay.state.status === "connected");
  assert.equal(relay.state.status, "connected");
  assert.equal(relay.state.protocol, "v2");
  assert.equal(relay.state.relayUrl, publicUrl);
  assert.ok(relay.state.url.startsWith(`${publicUrl}/#`));
  assert.equal(relay.state.url.includes("127.0.0.1"), false);
  assert.equal(relay.access.v2CustomUrl, publicUrl);
  assert.equal(JSON.stringify(relay.access).includes("127.0.0.1"), false);

  const secret = tokens.current().secret;
  const pairingUrl = relay.pairingUrl(secret);
  assert.ok(pairingUrl?.startsWith(`${publicUrl}/#`));
  assert.ok(pairingUrl?.includes(`pin=${publicPin}`) || pairingUrl?.includes(`p=${publicPin}`));
  assert.equal(pairingUrl?.includes("127.0.0.1"), false);

  // Standby pool and /v2/info also use the loopback dial URL.
  await until(() => (relayServer.standbyCount(relay.state.hostId ?? "") ?? 0) >= 1);

  // Real E2EE traffic works end-to-end through the loopback transport.
  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: relay.state.hostId ?? "",
    psk: secret,
  });
  t.after(() => client.close());
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 1,
    head: {
      method: "GET",
      path: "/healthz",
      headers: {},
      hasBody: false,
    },
  });
  const resp = await client.nextMux();
  assert.equal(resp.type, MUX_HTTP_RES_HEAD);
  assert.equal(resp.head.status, 200);

  // Switching to a different self-hosted relay URL clears the stale dial override.
  relay.setEnabled(false);
  relay.setEnabled(false, undefined, {
    kind: "self-hosted",
    protocol: "v2",
    relayUrl: "https://other.example.invalid",
  });
  const updated = readServiceOptions(data);
  assert.equal(updated.relayV2Url, "https://other.example.invalid");
  assert.equal(updated.relayV2DialUrl, undefined);
});

it("maintains standby accept pool, reuses loopback keep-alive sockets, and resumes 60s E2EE sessions with zero dropped inner WS streams", async (t) => {
  const ips: (string | null)[] = [];
  let clientIp = "192.0.2.7";
  const relayServer = await startMockRelayV2(t, { standbyPool: true, clientIp: () => clientIp });
  const data = createTempData(t, "relay-v2-continuity-");
  const id = relayIdentity(data);
  const psk = "ch_continuity_psk_0123456789abcdef";

  const seenSockets = new Set<unknown>();
  const backendSockets: WebSocket[] = [];
  let backendWsCloseCount = 0;

  const backend = createServer((req, res) => {
    seenSockets.add(req.socket);
    res
      .writeHead(200, { "content-type": "application/json", connection: "keep-alive" })
      .end(JSON.stringify({ ok: true, url: req.url }));
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      backendSockets.push(ws);
      ws.on("message", (payload) => {
        ws.send(`echo:${rawToBuffer(payload).toString("utf8")}`);
      });
      ws.once("close", () => {
        backendWsCloseCount += 1;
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

  let isRegistered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.5.0-continuity",
    accessKey: "test-key",
    onAuthenticated: (secret, lookup) => {
      assert.equal(secret, psk);
      void lookup().then((ip) => ips.push(ip));
    },
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      isRegistered = true;
    },
    stopped: () => {},
    resumeGraceMs: 60_000,
  });
  t.after(() => hostClient.close());

  await until(() => isRegistered && relayServer.standbyCount(id.id) === 2);
  assert.equal(relayServer.standbyCount(id.id), 2);

  // 1) Initial client pairs instantly via pre-warmed standby socket (0 incoming dials) & pool refills to 2.
  const pairStart = performance.now();
  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    psk,
  });
  const initialPairMs = performance.now() - pairStart;
  await until(() => ips.length === 1);
  assert.deepEqual(ips, ["192.0.2.7"]);
  clientIp = "192.0.2.8";
  assert.equal(relayServer.getStandbyPairCount(), 1);
  assert.equal(relayServer.getIncomingCount(), 0);
  assert.ok(client.tunnelSessionId && client.tunnelSessionId.length >= 20);
  await until(() => relayServer.standbyCount(id.id) === 2);

  // 2) Loopback keep-alive: 5 sequential tunneled HTTP requests reuse the same local TCP socket.
  for (let i = 1; i <= 5; i += 1) {
    client.sendMux({
      type: MUX_HTTP_REQ_HEAD,
      streamId: i,
      head: { method: "GET", path: `/api/ping-${String(i)}`, headers: {}, hasBody: false },
    });
    assert.equal((await client.nextMux()).type, MUX_HTTP_RES_HEAD);
    assert.equal((await client.nextMux()).type, MUX_HTTP_RES_BODY);
    assert.equal((await client.nextMux()).type, MUX_HTTP_RES_END);
  }
  assert.equal(seenSockets.size, 1, "expected http.Agent({ keepAlive: true }) to reuse 1 socket");

  // 3) Open an inner /api/remote.mux WebSocket stream over the E2EE tunnel.
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 50,
    open: { path: "/api/remote.mux", protocols: [] },
  });
  assert.equal((await client.nextMux()).type, MUX_WS_OPEN_OK);
  client.sendMux({ type: MUX_WS_TEXT, streamId: 50, text: "msg-before-drop" });
  const beforeReply = await client.nextMux();
  assert.equal(beforeReply.type, MUX_WS_TEXT);
  assert.equal(beforeReply.text, "echo:msg-before-drop");
  assert.equal(backendSockets.length, 1);

  // Record client's last received sequence, then abruptly terminate the outer WebSocket!
  const lastRecvSeqBeforeDrop = client.cipher.expectedRecvSequence - 1n;
  client.ws.terminate();
  await new Promise((r) => setTimeout(r, 40));

  // Inner local WebSocket MUST remain open during the 60s grace window!
  assert.equal(backendWsCloseCount, 0);
  assert.equal(backendSockets[0]!.readyState, WebSocket.OPEN);

  // Push two messages from the local backend WHILE the outer WebSocket is completely dropped.
  backendSockets[0]!.send("missed-while-detached-1");
  backendSockets[0]!.send("missed-while-detached-2");
  await new Promise((r) => setTimeout(r, 30));

  // 4) Reconnect on a fresh outer WS (paired via standby pool!) and send 0x04 ResumeHello.
  const resumeStart = performance.now();
  const resumedWs = new WebSocket(buildRelayV2WsUrl(relayServer.baseUrl, `/v2/connect/${id.id}`), {
    perMessageDeflate: false,
  });
  t.after(() => resumedWs.terminate());

  const resumeHello = createResumeHello({
    resumeKey: client.resumeKey,
    tunnelSessionId: client.tunnelSessionId,
    lastRecvSeq: lastRecvSeqBeforeDrop,
  });

  const replayedFrames: MuxFrame[] = [];
  const resumeOk = await new Promise<{ hostLastRecvSeq: bigint }>((resolve, reject) => {
    let paired = false;
    let gotResumeOk = false;
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (!paired) {
        const msg = JSON.parse(rawToBuffer(data).toString("utf8")) as { type?: string };
        if (msg.type === "paired") {
          paired = true;
          resumedWs.send(resumeHello.frame, { binary: true });
        }
        return;
      }
      if (!isBinary) return;
      const buf = rawToBuffer(data);
      if (!gotResumeOk) {
        if (buf[0] !== PACKET_RESUME_OK) {
          reject(new Error(`expected 0x05 ResumeOk, got 0x${buf[0]?.toString(16)}`));
          return;
        }
        try {
          const verified = parseAndVerifyResumeOk({
            frame: buf,
            resumeKey: client.resumeKey,
            tunnelSessionId: client.tunnelSessionId!,
            clientLastRecvSeq: lastRecvSeqBeforeDrop,
            clientNonce: resumeHello.clientNonce,
          });
          gotResumeOk = true;
          resolve(verified);
        } catch (err) {
          reject(err);
        }
        return;
      }
      const decoded = client.cipher.decryptMuxFrame(buf);
      if (decoded.type !== MUX_ACK) {
        replayedFrames.push(decoded);
      }
    };
    resumedWs.on("message", onMessage);
    resumedWs.once("error", reject);
  });
  const resumeElapsedMs = performance.now() - resumeStart;
  await until(() => ips.length === 2);
  assert.deepEqual(ips, ["192.0.2.7", "192.0.2.8"]);

  assert.equal(relayServer.getStandbyPairCount(), 2);
  assert.equal(relayServer.getIncomingCount(), 0);
  assert.ok(resumeOk.hostLastRecvSeq > 0n);

  // Wait for both replayed server-pushed frames to arrive on the resumed socket.
  await until(() => replayedFrames.length >= 2);
  assert.equal(replayedFrames[0]!.type, MUX_WS_TEXT);
  assert.equal(replayedFrames[0]!.text, "missed-while-detached-1");
  assert.equal(replayedFrames[1]!.type, MUX_WS_TEXT);
  assert.equal(replayedFrames[1]!.text, "missed-while-detached-2");

  // Continue sending on the EXACT SAME inner WebSocket stream (streamId 50)!
  resumedWs.send(
    client.cipher.encryptMuxFrame({ type: MUX_WS_TEXT, streamId: 50, text: "msg-after-resume" }),
    { binary: true },
  );
  await until(() => replayedFrames.length >= 3);
  assert.equal(replayedFrames[2]!.type, MUX_WS_TEXT);
  assert.equal(replayedFrames[2]!.text, "echo:msg-after-resume");
  assert.equal(backendWsCloseCount, 0, "inner local WS stream must survive resume with 0 drops");

  // Clean teardown closes standby sockets cleanly.
  hostClient.close();
  await until(() => relayServer.standbyCount(id.id) === 0);
  assert.ok(initialPairMs < 2000 && resumeElapsedMs < 2000);
});

it("returns 0x06 ResumeReject on invalid HMAC, ring overflow, and expired grace with transparent fallback to ClientHello", async (t) => {
  const relayServer = await startMockRelayV2(t, { standbyPool: true });
  const data = createTempData(t, "relay-v2-reject-");
  const id = relayIdentity(data);
  const psk = "ch_reject_test_psk_0123456789abcdef";

  const backendSockets: WebSocket[] = [];
  let backendClosed = 0;
  const backend = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" }).end("fresh-ok");
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      backendSockets.push(ws);
      ws.once("close", () => {
        backendClosed += 1;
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

  let registered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.5.0-reject",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
    resumeGraceMs: 120,
    replayRingMaxBytes: 512,
  });
  t.after(() => hostClient.close());
  await until(() => registered && relayServer.standbyCount(id.id) === 2);

  async function attemptResumeThenFallback(resumeFrame: Buffer): Promise<{
    rejectReason: string;
    fallbackAppVersion: string;
    fallbackTunnelSessionId: string | undefined;
  }> {
    const ws = new WebSocket(buildRelayV2WsUrl(relayServer.baseUrl, `/v2/connect/${id.id}`), {
      perMessageDeflate: false,
    });
    t.after(() => ws.terminate());
    const freshHello = createClientHello({ hostId: id.id, psk });

    return await new Promise((resolve, reject) => {
      let stage: "pair" | "resume" | "fallback" = "pair";
      let rejectReason = "";
      ws.on("message", (raw, isBinary) => {
        if (stage === "pair") {
          const msg = JSON.parse(rawToBuffer(raw).toString("utf8")) as { type?: string };
          if (msg.type === "paired") {
            stage = "resume";
            ws.send(resumeFrame, { binary: true });
          }
          return;
        }
        if (!isBinary) return;
        const buf = rawToBuffer(raw);
        if (stage === "resume") {
          if (buf[0] !== PACKET_RESUME_REJECT) {
            reject(new Error(`expected 0x06 ResumeReject, got 0x${buf[0]?.toString(16)}`));
            return;
          }
          rejectReason = parseResumeReject(buf).reason;
          stage = "fallback";
          ws.send(freshHello.frame, { binary: true });
          return;
        }
        try {
          const res = completeClientHandshake({
            serverHelloFrame: buf,
            hostId: id.id,
            psk,
            ecdh: freshHello.ecdh,
            clientPub: freshHello.clientPub,
            clientNonce: freshHello.clientNonce,
          });
          resolve({
            rejectReason,
            fallbackAppVersion: res.meta.appVersion,
            fallbackTunnelSessionId: res.meta.tunnelSessionId,
          });
        } catch (err) {
          reject(err);
        }
      });
      ws.once("error", reject);
    });
  }

  // Case 1: Invalid HMAC -> ResumeReject("auth") + clean fallback to ClientHello, without killing original bridge.
  const c1 = await openDirectE2eeClient({ relayUrl: relayServer.baseUrl, hostId: id.id, psk });
  t.after(() => c1.close());
  c1.sendMux({ type: MUX_WS_OPEN, streamId: 1, open: { path: "/api/remote.mux", protocols: [] } });
  assert.equal((await c1.nextMux()).type, MUX_WS_OPEN_OK);
  const badHmacResume = createResumeHello({
    resumeKey: randomBytes(32), // wrong HMAC key!
    tunnelSessionId: c1.tunnelSessionId!,
    lastRecvSeq: 1n,
  });
  const authReject = await attemptResumeThenFallback(badHmacResume.frame);
  assert.equal(authReject.rejectReason, "auth");
  assert.equal(authReject.fallbackAppVersion, "1.5.0-reject");
  assert.equal(backendClosed, 0, "invalid HMAC must not disrupt the genuine existing session");

  // Case 2: Replay ring overflow -> ResumeReject("overflow") + clean fallback to ClientHello.
  const c1LastRecv = c1.cipher.expectedRecvSequence - 1n;
  c1.ws.terminate();
  await new Promise((r) => setTimeout(r, 20));
  // Push 4 x 256-byte frames (> 512-byte ring limit) while detached.
  for (let i = 0; i < 4; i += 1) {
    backendSockets[0]!.send("x".repeat(256));
  }
  await new Promise((r) => setTimeout(r, 20));
  const overflowResume = createResumeHello({
    resumeKey: c1.resumeKey,
    tunnelSessionId: c1.tunnelSessionId!,
    lastRecvSeq: c1LastRecv,
  });
  const overflowReject = await attemptResumeThenFallback(overflowResume.frame);
  assert.equal(overflowReject.rejectReason, "overflow");
  assert.equal(overflowReject.fallbackAppVersion, "1.5.0-reject");

  // Case 3: Expired grace window (> 120 ms) -> bridge evicted, ResumeReject("unknown") + fallback to ClientHello.
  const c2 = await openDirectE2eeClient({ relayUrl: relayServer.baseUrl, hostId: id.id, psk });
  t.after(() => c2.close());
  c2.sendMux({ type: MUX_WS_OPEN, streamId: 2, open: { path: "/api/remote.mux", protocols: [] } });
  assert.equal((await c2.nextMux()).type, MUX_WS_OPEN_OK);
  const c2LastRecv = c2.cipher.expectedRecvSequence - 1n;
  c2.ws.terminate();
  // Wait beyond the 120ms configured grace window.
  await new Promise((r) => setTimeout(r, 180));
  const expiredResume = createResumeHello({
    resumeKey: c2.resumeKey,
    tunnelSessionId: c2.tunnelSessionId!,
    lastRecvSeq: c2LastRecv,
  });
  const expiredReject = await attemptResumeThenFallback(expiredResume.frame);
  assert.equal(expiredReject.rejectReason, "unknown");
  assert.equal(expiredReject.fallbackAppVersion, "1.5.0-reject");
  assert.notEqual(expiredReject.fallbackTunnelSessionId, c2.tunnelSessionId);
});

it("runs real WebShell RelayV2MuxSession end-to-end against Node connectRelayV2 across standby pairing, drop-resume, and probeLiveness", async (t) => {
  const relayServer = await startMockRelayV2(t, { standbyPool: true });
  const data = createTempData(t, "relay-v2-e2e-webshell-");
  const id = relayIdentity(data);
  const psk = "ch_webshell_e2e_psk_0123456789abcdef";

  const backendSockets: WebSocket[] = [];
  let backendWsClosed = 0;
  const backend = createServer((req, res) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ok: true, path: req.url }));
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      backendSockets.push(ws);
      ws.on("message", (payload) => {
        ws.send(`ws-echo:${rawToBuffer(payload).toString("utf8")}`);
      });
      ws.once("close", () => {
        backendWsClosed += 1;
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

  let hostReady = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.5.0-e2e",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      hostReady = true;
    },
    stopped: () => {},
    resumeGraceMs: 60_000,
  });
  t.after(() => hostClient.close());
  await until(() => hostReady && relayServer.standbyCount(id.id) === 2);

  // Use Node's native browser-compatible WebSocket wrapped lightly so the test can drop sockets.
  const openedSockets: Array<InstanceType<typeof globalThis.WebSocket>> = [];
  class TrackedBrowserWs extends globalThis.WebSocket {
    constructor(url: string) {
      super(url);
      openedSockets.push(this);
    }
  }

  const readyEvents: Array<{ resumed?: boolean }> = [];
  const muxSession = new RelayV2MuxSession({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    key: psk,
    WebSocketImpl: TrackedBrowserWs,
    onStateChange: (ev: { state: string; resumed?: boolean }) => {
      if (ev.state === "ready") readyEvents.push({ resumed: ev.resumed });
    },
  });
  t.after(() => muxSession.close());

  const initialStart = performance.now();
  muxSession.start();
  const meta = await muxSession.waitUntilReady(5_000);
  const initialConnectMs = performance.now() - initialStart;
  assert.equal(meta.appVersion, "1.5.0-e2e");
  assert.equal(readyEvents[0]?.resumed, false);
  assert.equal(relayServer.getStandbyPairCount(), 1);
  assert.equal(relayServer.getIncomingCount(), 0);
  await until(() => relayServer.standbyCount(id.id) === 2);

  // Open an inner /api/remote.mux WebSocket via the real browser RelayV2MuxSession.
  const received: string[] = [];
  let clientWsClosed = 0;
  let innerWs!: ReturnType<typeof muxSession.openWebSocket>;
  await new Promise<void>((resolve) => {
    innerWs = muxSession.openWebSocket({
      path: "/api/remote.mux",
      protocols: [],
      onOpen: () => resolve(),
      onMessage: (data: string) => received.push(data),
      onClose: () => {
        clientWsClosed += 1;
      },
    });
  });
  await innerWs.sendText("hello-1");
  await until(() => received.length === 1);
  assert.equal(received[0], "ws-echo:hello-1");

  // Oversized multi-byte UTF-8 WebSocket message (> 256 KiB single-frame limit) must
  // fragment & reassemble cleanly across both directions without 1009 disconnect.
  const largeUtf8 = "中文测试🚀".repeat(35_000); // ~560 KiB UTF-8
  await innerWs.sendText(largeUtf8);
  await until(() => received.length === 2);
  assert.equal(received[1], `ws-echo:${largeUtf8}`);
  assert.equal(clientWsClosed, 0);
  assert.equal(backendWsClosed, 0);

  // Active foreground liveness probe against real Node host bridge (PGAK -> POAK).
  assert.equal(await muxSession.probeLiveness({ timeoutMs: 500 }), true);

  // Drop the browser's outer WebSocket abruptly; backend pushes a message during disconnect.
  const dropStart = performance.now();
  openedSockets[0]!.close(1000, "simulated network switch");
  await new Promise((r) => setTimeout(r, 15));
  backendSockets[0]!.send("backend-push-while-reconnecting");
  void innerWs.sendText("hello-during-reconnect");

  // Wait for 0ms reconnect -> standby pair -> ResumeHello -> ResumeOk + full bidirectional replay.
  await until(() => readyEvents.length >= 2 && received.length >= 4);
  const resumeLatencyMs = performance.now() - dropStart;

  assert.equal(readyEvents[1]?.resumed, true);
  assert.equal(relayServer.getStandbyPairCount(), 2);
  assert.equal(relayServer.getIncomingCount(), 0);
  assert.equal(clientWsClosed, 0, "browser inner WS must not close across ResumeOk");
  assert.equal(backendWsClosed, 0, "host local WS must not close across ResumeOk");
  assert.deepEqual(received, [
    "ws-echo:hello-1",
    `ws-echo:${largeUtf8}`,
    "backend-push-while-reconnecting",
    "ws-echo:hello-during-reconnect",
  ]);
  assert.ok(initialConnectMs < 2000 && resumeLatencyMs < 2000);
});

function buildValidLargePng(minBytes: number, width = 64, height = 64): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanlines = Buffer.alloc((1 + width * 3) * height);
  const idat = deflateSync(rawScanlines);
  const padding = randomBytes(minBytes);
  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("tEXt", Buffer.concat([Buffer.from("pad\0", "ascii"), padding])),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

it("uploads >300 KiB real PNG and multipart FormData byte-for-byte through No-SW fetch/XHR/__DSH_FILE_UPLOAD__ -> Relay v2 E2EE -> Node bridge -> serveFileUpload", async (t) => {
  const relayServer = await startMockRelayV2(t, { standbyPool: true });
  const data = createTempData(t, "relay-v2-upload-e2e-");
  const tokens = new AccessTokenStore(data);
  t.after(() => tokens.close());
  const psk = tokens.current().secret;
  const id = relayIdentity(data);
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections());
  const images = new WebImages(data);
  const files = new WebFiles(data, images);

  const backend = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      assert.equal(isLocalConnection(req), false);
      const admission = await auth.gate(req, res, pathname);
      if (admission.handled) return;
      if (!trust.sameOrigin(req)) {
        res.writeHead(403, { "content-type": "text/plain" }).end("cross-origin request rejected");
        return;
      }
      if (req.method === "POST" && pathname === "/api/session/uploadFileBinary") {
        await serveFileUpload(
          {
            uploadFile: (sessionId, chunks, name, imageMediaType) =>
              files.upload(sessionId, chunks, name, imageMediaType),
          },
          req,
          res,
          false,
        );
        return;
      }
      if (req.method === "POST" && pathname === "/api/test/multipart") {
        const ct = String(req.headers["content-type"] ?? "");
        const cl = String(req.headers["content-length"] ?? "");
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const bodyBuf = Buffer.concat(chunks);
        const parsed = await new Response(bodyBuf, { headers: { "content-type": ct } }).formData();
        const uploaded = parsed.get("file");
        assert.ok(uploaded instanceof Blob);
        const fileBytes = Buffer.from(await uploaded.arrayBuffer());
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ok: true,
            contentType: ct,
            contentLength: cl,
            actualBodyLength: bodyBuf.length,
            fileNameHeader: req.headers["x-file-name"] ?? "",
            sessionIdHeader: req.headers["x-session-id"] ?? "",
            note: parsed.get("note"),
            fileBytes: fileBytes.length,
            fileSha256: createHash("sha256").update(fileBytes).digest("hex"),
          }),
        );
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  t.after(() => backend.close());

  let hostReady = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.6.0-upload-e2e",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      hostReady = true;
    },
    stopped: () => {},
    resumeGraceMs: 60_000,
  });
  t.after(() => hostClient.close());
  await until(() => hostReady && relayServer.standbyCount(id.id) === 2);

  let maxObservedWireFrame = 0;
  class CheckedWireWs extends globalThis.WebSocket {
    override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (data instanceof ArrayBuffer) {
        maxObservedWireFrame = Math.max(maxObservedWireFrame, data.byteLength);
        assert.ok(data.byteLength <= RELAY_V2_MAX_FRAME_BYTES);
      } else if (ArrayBuffer.isView(data)) {
        maxObservedWireFrame = Math.max(maxObservedWireFrame, data.byteLength);
        assert.ok(data.byteLength <= RELAY_V2_MAX_FRAME_BYTES);
      }
      super.send(data);
    }
  }

  const muxSession = new RelayV2MuxSession({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    key: psk,
    WebSocketImpl: CheckedWireWs,
  });
  t.after(() => muxSession.close());
  muxSession.start();
  await muxSession.waitUntilReady(5_000);

  const prevLoc = (globalThis as { location?: unknown }).location;
  const prevHook = (globalThis as { __DSH_FILE_UPLOAD__?: unknown }).__DSH_FILE_UPLOAD__;
  (globalThis as { location?: unknown }).location = new URL("https://self-signed-relay.test/");
  delete (globalThis as { __DSH_FILE_UPLOAD__?: unknown }).__DSH_FILE_UPLOAD__;
  t.after(() => {
    if (prevLoc === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = prevLoc;
    if (prevHook === undefined)
      delete (globalThis as { __DSH_FILE_UPLOAD__?: unknown }).__DSH_FILE_UPLOAD__;
    else (globalThis as { __DSH_FILE_UPLOAD__?: unknown }).__DSH_FILE_UPLOAD__ = prevHook;
  });

  // 1) Composer upload path via __DSH_FILE_UPLOAD__ (> 384 KiB real PNG -> real serveFileUpload)
  installFileUploadHook(() => muxSession);
  const uploadHook = (
    globalThis as {
      __DSH_FILE_UPLOAD__?: { fetch: (input: string, init: RequestInit) => Promise<Response> };
    }
  ).__DSH_FILE_UPLOAD__;
  assert.ok(uploadHook);

  const composerPng = buildValidLargePng(384 * 1024);
  const composerRes = await uploadHook.fetch(
    "api/session/uploadFileBinary?sessionId=sess-composer-1&name=composer.png&imageMediaType=image/png",
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Blob([composerPng], { type: "image/png" }),
    },
  );
  assert.equal(composerRes.status, 200);
  const composerJson = (await composerRes.json()) as {
    ok: boolean;
    value?: { receiptId: string; file: { attachmentId: string; name: string; bytes: number } };
  };
  assert.equal(composerJson.ok, true);
  assert.equal(composerJson.value?.file.name, "composer.png");
  assert.equal(composerJson.value?.file.bytes, composerPng.length);
  assert.ok(composerJson.value?.file.attachmentId.startsWith("web-image:"));
  assert.deepEqual(images.readBytes(composerJson.value!.file.attachmentId).bytes, composerPng);

  // 2) ProxiedXMLHttpRequest large binary PNG upload (> 360 KiB) with upload.onprogress -> real serveFileUpload
  const ProxiedXHR = createProxiedXMLHttpRequestClass(() => muxSession, null);
  const xhrPng = buildValidLargePng(360 * 1024);
  const xhrProgressEvents: Array<{ loaded: number; total: number }> = [];
  const xhrResult = await new Promise<{
    status: number;
    body: {
      ok: boolean;
      value?: { receiptId: string; file: { attachmentId: string; name: string; bytes: number } };
    };
  }>((resolve, reject) => {
    const xhr = new ProxiedXHR();
    xhr.responseType = "json";
    xhr.upload.onprogress = (ev: { loaded: number; total: number }) => {
      xhrProgressEvents.push({ loaded: ev.loaded, total: ev.total });
    };
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.response });
    xhr.onerror = () => reject(new Error("ProxiedXHR upload failed"));
    xhr.open(
      "POST",
      "api/session/uploadFileBinary?sessionId=sess-xhr-2&name=xhr-photo.png&imageMediaType=image/png",
    );
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.send(new Blob([xhrPng], { type: "image/png" }));
  });
  assert.equal(xhrResult.status, 200);
  assert.equal(xhrResult.body.ok, true);
  assert.equal(xhrResult.body.value?.file.name, "xhr-photo.png");
  assert.equal(xhrResult.body.value?.file.bytes, xhrPng.length);
  assert.ok(xhrProgressEvents.length >= 6);
  assert.equal(xhrProgressEvents.at(-1)?.loaded, xhrPng.length);
  assert.equal(xhrProgressEvents.at(-1)?.total, xhrPng.length);
  assert.deepEqual(images.readBytes(xhrResult.body.value!.file.attachmentId).bytes, xhrPng);

  // 3) Multipart FormData upload (> 320 KiB binary blob) with custom headers through fetchOverSessionNoSw -> Node bridge
  const multipartBytes = randomBytes(320 * 1024 + 99);
  const form = new FormData();
  form.append("note", "from-nosw-relay-v2");
  form.append("file", new Blob([multipartBytes], { type: "application/octet-stream" }), "doc.bin");
  const mpRes = await fetchOverSessionNoSw(
    muxSession,
    new URL("https://self-signed-relay.test/api/test/multipart"),
    {
      method: "POST",
      headers: {
        "X-File-Name": "doc.bin",
        "X-Session-Id": "sess-mp-3",
      },
      body: form,
    },
    null,
  );
  assert.equal(mpRes.status, 200);
  const mpJson = (await mpRes.json()) as {
    ok: boolean;
    contentType: string;
    contentLength: string;
    actualBodyLength: number;
    fileNameHeader: string;
    sessionIdHeader: string;
    note: string;
    fileBytes: number;
    fileSha256: string;
  };
  assert.equal(mpJson.ok, true);
  assert.match(mpJson.contentType, /^multipart\/form-data;\s*boundary=/iu);
  assert.equal(mpJson.contentLength, String(mpJson.actualBodyLength));
  assert.equal(mpJson.fileNameHeader, "doc.bin");
  assert.equal(mpJson.sessionIdHeader, "sess-mp-3");
  assert.equal(mpJson.note, "from-nosw-relay-v2");
  assert.equal(mpJson.fileBytes, multipartBytes.length);
  assert.equal(mpJson.fileSha256, createHash("sha256").update(multipartBytes).digest("hex"));
  assert.ok(maxObservedWireFrame > 64 * 1024 && maxObservedWireFrame <= RELAY_V2_MAX_FRAME_BYTES);
});

it("fragments and reassembles >300 KiB multi-byte UTF-8 and binary WS messages bidirectionally over PeerRelayV2Tunnel under 256 KiB wire cap", async (t) => {
  const relayServer = await startMockRelayV2(t, { enforceMaxFrameBytes: true });
  const data = createTempData(t, "relay-v2-peer-ws-frag-");
  const id = relayIdentity(data);
  const psk = "ch_peer_frag_psk_0123456789abcdef";

  const backend = createServer((_req, res) => {
    res.writeHead(200).end("ok");
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (payload, isBinary) => {
        const buf = rawToBuffer(payload);
        if (isBinary) {
          ws.send(Buffer.concat([Buffer.from("bin-ack:", "ascii"), buf]), { binary: true });
        } else {
          ws.send(`txt-ack:${buf.toString("utf8")}`, { binary: false });
        }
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

  let registered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.7.0-peer-frag",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  t.after(() => hostClient.close());
  await until(() => registered);

  const tunnel = new PeerRelayV2Tunnel({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    token: psk,
    allowLoopback: true,
  });
  t.after(() => tunnel.close());
  const localPort = await tunnel.ensureConnected();

  const clientWs = new WebSocket(`ws://127.0.0.1:${String(localPort)}/api/remote.mux`, {
    perMessageDeflate: false,
  });
  t.after(() => clientWs.terminate());
  await once(clientWs, "open");

  // 1) >300 KiB multi-byte UTF-8 (Chinese + emoji, ~400 KiB raw UTF-8; also exercises gzipped H2C reply)
  const largeUtf8 = "中文分片测试🚀✨".repeat(16_000);
  assert.ok(Buffer.byteLength(largeUtf8, "utf8") > 350 * 1024);
  clientWs.send(largeUtf8, { binary: false });
  const [utf8Reply, utf8IsBinary] = (await once(clientWs, "message")) as [RawData, boolean];
  assert.equal(utf8IsBinary, false);
  assert.equal(rawToBuffer(utf8Reply).toString("utf8"), `txt-ack:${largeUtf8}`);

  // 2) >300 KiB incompressible UTF-8 (multi-byte CJK/emoji mixed with random hex) exercises MUX_WS_TEXT_PART H2C too
  const incompressibleUtf8 = Array.from(
    { length: 4500 },
    () => `中🚀${randomBytes(36).toString("hex")}`,
  ).join("");
  assert.ok(Buffer.byteLength(incompressibleUtf8, "utf8") > 320 * 1024);
  clientWs.send(incompressibleUtf8, { binary: false });
  const [incompReply, incompIsBinary] = (await once(clientWs, "message")) as [RawData, boolean];
  assert.equal(incompIsBinary, false);
  assert.equal(rawToBuffer(incompReply).toString("utf8"), `txt-ack:${incompressibleUtf8}`);

  // 3) >300 KiB random binary payload round-trips cleanly via MUX_WS_BINARY_PART + MUX_WS_BINARY
  const largeBinary = randomBytes(350 * 1024 + 137);
  clientWs.send(largeBinary, { binary: true });
  const [binReply, binIsBinary] = (await once(clientWs, "message")) as [RawData, boolean];
  assert.equal(binIsBinary, true);
  assert.deepEqual(
    rawToBuffer(binReply),
    Buffer.concat([Buffer.from("bin-ack:", "ascii"), largeBinary]),
  );

  clientWs.close();
});

it("marks Relay v2 HTTP and WS loopback traffic as trusted relay, enables offersSidebarDirect, and blocks Host file open RPCs", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const data = createTempData(t, "relay-v2-trust-");
  const tokens = new AccessTokenStore(data);
  t.after(() => tokens.close());
  const psk = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections());

  // Spoofed bridge headers must fail trust checks on wrong secret or non-loopback peer.
  const spoofedWrongSecret = {
    headers: { [RELAY_V2_BRIDGE_HEADER]: "forged-secret" },
    socket: { remoteAddress: "127.0.0.1", localPort: 4400 },
  } as unknown as IncomingMessage;
  assert.equal(trust.isRelay(spoofedWrongSecret), false);
  assert.equal(isLocalConnection(spoofedWrongSecret), false);

  const spoofedNonLoopback = {
    headers: { [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue() },
    socket: { remoteAddress: "198.51.100.42", localPort: 4400 },
  } as unknown as IncomingMessage;
  assert.equal(trust.isRelay(spoofedNonLoopback), false);

  const host = new FakeChHost();
  const workspaceDir = data.path("ws");
  host.add("local-thread", workspaceDir);
  const sessions = new ChSessions(
    host,
    new Workspaces(data, workspaceDir),
    new EventHub(workspaceDir),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => ({ opened: true }),
    undefined,
    async () => [{ id: "/Apps/Viewer.app", name: "Viewer", default: true }],
  );
  t.after(() => sessions.close());

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  sessions.register(rpc, streams);

  let observedHttpTrust:
    | {
        isRelay: boolean;
        offersSidebarDirect: boolean;
        secure: boolean;
        local: boolean;
        channel: string | null;
      }
    | undefined;
  let observedWsTrust:
    | {
        isRelay: boolean;
        offersSidebarDirect: boolean;
        secure: boolean;
        local: boolean;
        channel: string | null;
      }
    | undefined;

  const backend = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      const admission = await auth.gate(req, res, pathname);
      if (admission.handled) return;
      observedHttpTrust = {
        isRelay: trust.isRelay(req),
        offersSidebarDirect: trust.offersSidebarDirect(req),
        secure: trust.secure(req),
        local: isLocalConnection(req),
        channel: classifyRemoteAccessChannel(req, trust, "self-hosted"),
      };
      if (req.method === "POST" && pathname.startsWith("/api/")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const reply = await rpc.handleHttp(
          Buffer.concat(chunks).toString("utf8"),
          admission.auth,
          (cb) => res.once("finish", cb),
          trust.isRelay(req),
          undefined,
          undefined,
          isLocalConnection(req),
        );
        res.writeHead(200, { "content-type": "application/json" }).end(reply);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
    })();
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    const cred = auth.admitUpgrade(req, socket);
    if (!cred) return;
    observedWsTrust = {
      isRelay: trust.isRelay(req),
      offersSidebarDirect: trust.offersSidebarDirect(req),
      secure: trust.secure(req),
      local: isLocalConnection(req),
      channel: classifyRemoteAccessChannel(req, trust, "official"),
    };
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ isRelay: trust.isRelay(req) }));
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
    appVersion: "1.7.0-trust",
    accessTokens: tokens,
  });
  t.after(() => relay.close());
  relay.setEnabled(true, undefined, {
    protocol: "v2",
    kind: "self-hosted",
    relayUrl: relayServer.baseUrl,
  });
  await until(() => relay.state.status === "connected");

  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: relayIdentity(data).id,
    psk,
  });
  t.after(() => client.close());

  const callRpcOverRelay = async (streamId: number, method: string, args: unknown) => {
    const body = Buffer.from(
      JSON.stringify({
        type: "client-request",
        rpcId: String(streamId),
        method,
        payload: { args },
      }),
      "utf8",
    );
    client.sendMux({
      type: MUX_HTTP_REQ_HEAD,
      streamId,
      head: {
        method: "POST",
        path: `/api/${method}`,
        headers: {
          "content-type": "application/json",
          [RELAY_V2_BRIDGE_HEADER]: "forged-by-remote-client",
        },
        hasBody: true,
      },
    });
    client.sendMux({ type: MUX_HTTP_REQ_BODY, streamId, chunk: body });
    client.sendMux({ type: MUX_HTTP_REQ_END, streamId });
    const head = await client.nextMux();
    assert.equal(head.type, MUX_HTTP_RES_HEAD);
    assert.equal(head.head.status, 200);
    const chunks: Buffer[] = [];
    for (;;) {
      const f = await client.nextMux();
      if (f.type === MUX_HTTP_RES_END) break;
      assert.equal(f.type, MUX_HTTP_RES_BODY);
      chunks.push(f.chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      result: { ok: boolean; value?: unknown; error?: { code: string } };
    };
  };

  // HTTP RPC over Relay v2 must be identified as relay and block session/openWorkspacePath & apps.
  const openRes = await callRpcOverRelay(1, "session/openWorkspacePath", {
    request: { sessionId: "local-thread", path: join(workspaceDir, "a.txt") },
  });
  assert.equal(openRes.result.ok, false);
  assert.equal(openRes.result.error?.code, "session/open-unavailable");
  assert.deepEqual(observedHttpTrust, {
    isRelay: true,
    offersSidebarDirect: true,
    secure: true,
    local: false,
    channel: "self-hosted-relay",
  });

  const appsRes = await callRpcOverRelay(2, "session/workspacePathApplications", {
    request: { path: join(workspaceDir, "a.txt") },
  });
  assert.equal(appsRes.result.ok, true);
  assert.deepEqual(appsRes.result.value, []);

  // WS upgrade over Relay v2 must also have trust.isRelay === true and offersSidebarDirect === true.
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 3,
    open: { path: "/api/remote.mux", protocols: [] },
  });
  assert.equal((await client.nextMux()).type, MUX_WS_OPEN_OK);
  const wsPayload = await client.nextMux();
  assert.equal(wsPayload.type, MUX_WS_TEXT);
  assert.deepEqual(JSON.parse(wsPayload.text), { isRelay: true });
  assert.deepEqual(observedWsTrust, {
    isRelay: true,
    offersSidebarDirect: true,
    secure: true,
    local: false,
    channel: "official-relay",
  });
});

it("delivers HTTP 200 new token on accessTokenRegenerate over Relay v2 before closing the old session with 4401", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const data = createTempData(t, "relay-v2-regen-");
  const tokens = new AccessTokenStore(data);
  t.after(() => tokens.close());
  const oldSecret = tokens.current().secret;
  const trust = new RequestTrust(undefined);
  const connections = new CredentialConnections();
  const auth = new AccessAuth(tokens, trust, connections);
  tokens.onRevoked((id) => connections.revoke(id));

  const rpc = new RpcRegistry();
  let backendPort = 0;

  const backend = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    void (async () => {
      const admission = await auth.gate(req, res, pathname);
      if (admission.handled) return;
      if (req.method === "POST" && pathname.startsWith("/api/")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const reply = await rpc.handleHttp(
          Buffer.concat(chunks).toString("utf8"),
          admission.auth,
          (cb) => res.once("finish", cb),
          trust.isRelay(req),
          undefined,
          undefined,
          isLocalConnection(req),
        );
        res.writeHead(200, { "content-type": "application/json" }).end(reply);
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  backendPort = (backend.address() as { port: number }).port;
  t.after(() => backend.close());

  const relay = new RemoteRelay(data, true, backend, trust, undefined, {
    localPort: () => backendPort,
    appVersion: "1.7.0-regen",
    accessTokens: tokens,
  });
  t.after(() => relay.close());
  registerAccessTokenRpc(rpc, tokens, {
    port: () => backendPort,
    access: async () => ({
      networkUrls: [],
      tailscale: { status: "not-installed" },
      relay: relay.access,
    }),
  });

  relay.setEnabled(true, undefined, {
    protocol: "v2",
    kind: "self-hosted",
    relayUrl: relayServer.baseUrl,
  });
  await until(() => relay.state.status === "connected");

  const hostId = relayIdentity(data).id;
  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId,
    psk: oldSecret,
  });
  t.after(() => client.close());

  let closeCode: number | undefined;
  const closedPromise = new Promise<number>((resolve) => {
    client.ws.once("close", (code) => {
      closeCode = code;
      resolve(code);
    });
  });

  // Trigger codexhost/accessTokenRegenerate over the Relay v2 tunnel authenticated with oldSecret.
  const reqBody = Buffer.from(
    JSON.stringify({
      type: "client-request",
      rpcId: "regen-1",
      method: "codexhost/accessTokenRegenerate",
      payload: { args: {} },
    }),
    "utf8",
  );
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 1,
    head: {
      method: "POST",
      path: "/api/codexhost/accessTokenRegenerate",
      headers: { "content-type": "application/json" },
      hasBody: true,
    },
  });
  client.sendMux({ type: MUX_HTTP_REQ_BODY, streamId: 1, chunk: reqBody });
  client.sendMux({ type: MUX_HTTP_REQ_END, streamId: 1 });

  // Caller MUST receive the complete HTTP 200 JSON response containing the new token before close.
  const head = await client.nextMux();
  assert.equal(head.type, MUX_HTTP_RES_HEAD);
  assert.equal(head.head.status, 200);
  const bodyChunks: Buffer[] = [];
  for (;;) {
    const frame = await client.nextMux();
    if (frame.type === MUX_HTTP_RES_END) break;
    assert.equal(frame.type, MUX_HTTP_RES_BODY);
    bodyChunks.push(frame.chunk);
  }
  const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
    result: { ok: boolean; value?: { secret: string } };
  };
  assert.equal(parsed.result.ok, true);
  const newSecret = parsed.result.value?.secret;
  assert.ok(typeof newSecret === "string" && newSecret.length >= 32);
  assert.notEqual(newSecret, oldSecret);
  // Session is still open at the instant the full response arrives; drain timer kicks it shortly after.
  assert.equal(closeCode, undefined);

  // Immediately after regeneration (even before the 250ms drain closes the caller), a NEW handshake
  // with the old token is rejected with 4401 (zero security window).
  await assert.rejects(
    openDirectE2eeClient({ relayUrl: relayServer.baseUrl, hostId, psk: oldSecret }),
    (err: unknown) => (err as { code?: number }).code === 4401,
  );

  // A new handshake with the newly returned token succeeds immediately.
  const freshClient = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId,
    psk: newSecret,
  });
  t.after(() => freshClient.close());

  // The old session is then closed with 4401 once the brief drain timer expires.
  assert.equal(await closedPromise, 4401);
});

it("compresses WS text when acceptEncoding includes gzip, blocks inbound zip bombs, falls back without acceptEncoding, and handles loopback upload backpressure", async (t) => {
  const relayServer = await startMockRelayV2(t, { enforceMaxFrameBytes: true });
  const data = createTempData(t, "relay-v2-gzip-bp-");
  const id = relayIdentity(data);
  const psk = "ch_gzip_bp_psk_0123456789abcdef";

  let receivedBombOnBackend = false;
  const backend = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/api/slow-upload" && req.method === "POST") {
      // Simulate a slow local consumer so bridge `req.write()` experiences real loopback backpressure.
      req.pause();
      const hash = createHash("sha256");
      let total = 0;
      setTimeout(() => {
        req.on("data", (chunk: Buffer) => {
          total += chunk.length;
          hash.update(chunk);
          req.pause();
          setTimeout(() => req.resume(), 2);
        });
        req.on("end", () => {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ total, sha256: hash.digest("hex") }));
        });
        req.resume();
      }, 40);
      return;
    }
    res.writeHead(404).end("not found");
  });

  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (payload, isBinary) => {
        if (isBinary) return;
        const text = rawToBuffer(payload).toString("utf8");
        if (text.length > 1024 * 1024) {
          receivedBombOnBackend = true;
        }
        ws.send(text, { binary: false });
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

  let registered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.7.0-gzip-bp",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  t.after(() => hostClient.close());
  await until(() => registered);

  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    psk,
  });
  t.after(() => client.close());

  const nextDataMux = async () => {
    for (;;) {
      const f = await client.nextMux();
      if (f.type !== MUX_ACK) return f;
    }
  };

  // 1) WS stream WITH acceptEncoding: "gzip" receives MUX_WS_TEXT_GZIP (single & multi-part >256 KiB)
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 10,
    open: { path: "/api/remote.mux", protocols: [], acceptEncoding: "gzip" },
  });
  assert.equal((await nextDataMux()).type, MUX_WS_OPEN_OK);

  // Send single-frame inbound MUX_WS_TEXT_GZIP -> backend echoes -> bridge sends MUX_WS_TEXT_GZIP
  const compressibleMsg = JSON.stringify({
    kind: "snapshot",
    rows: Array.from({ length: 500 }, (_, i) => ({ id: i, title: "compressible-row-entry" })),
  });
  client.sendMux({
    type: MUX_WS_TEXT_GZIP,
    streamId: 10,
    data: gzipSync(Buffer.from(compressibleMsg, "utf8")),
  });
  const singleReply = await nextDataMux();
  assert.equal(singleReply.type, MUX_WS_TEXT_GZIP);
  const rxAssembler = new WsFragmentAssembler();
  assert.deepEqual(rxAssembler.push(singleReply), {
    status: "message",
    kind: "text",
    text: compressibleMsg,
  });

  // Multi-part (> 256 KiB raw, > 64 KiB compressed) round-trips via MUX_WS_TEXT_GZIP_PART + MUX_WS_TEXT_GZIP
  const multiPartText = Array.from({ length: 2400 }, (_, i) =>
    `消息-${String(i)}-${randomBytes(24).toString("hex")}-重复内容`.repeat(2),
  ).join("\n");
  assert.ok(Buffer.byteLength(multiPartText, "utf8") > 256 * 1024);
  const gzMulti = gzipSync(Buffer.from(multiPartText, "utf8"), { level: 6 });
  assert.ok(gzMulti.length > MUX_MAX_CHUNK_BYTES);
  for (let offset = 0; offset < gzMulti.length; offset += MUX_MAX_CHUNK_BYTES) {
    const end = Math.min(offset + MUX_MAX_CHUNK_BYTES, gzMulti.length);
    client.sendMux({
      type: end === gzMulti.length ? MUX_WS_TEXT_GZIP : MUX_WS_TEXT_GZIP_PART,
      streamId: 10,
      data: gzMulti.subarray(offset, end),
    });
  }
  let sawGzipPart = false;
  let assembledMulti = "";
  for (;;) {
    const frame = await nextDataMux();
    if (frame.type === MUX_WS_TEXT_GZIP_PART) sawGzipPart = true;
    assert.ok(frame.type === MUX_WS_TEXT_GZIP_PART || frame.type === MUX_WS_TEXT_GZIP);
    const step = rxAssembler.push(frame);
    if (step.status === "message") {
      assert.equal(step.kind, "text");
      assembledMulti = step.text;
      break;
    }
    assert.equal(step.status, "incomplete");
  }
  assert.equal(sawGzipPart, true);
  assert.equal(assembledMulti, multiPartText);

  // Inbound zip bomb (> 16 MiB decompressed from tiny gzip payload) is rejected with 1009 without hitting backend
  const zipBomb = gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x41));
  assert.ok(zipBomb.length < 32 * 1024);
  client.sendMux({ type: MUX_WS_TEXT_GZIP, streamId: 10, data: zipBomb });
  const bombClose = await nextDataMux();
  assert.equal(bombClose.type, MUX_WS_CLOSE);
  assert.equal(bombClose.code, 1009);
  assert.equal(receivedBombOnBackend, false);

  // 2) WS stream WITHOUT acceptEncoding falls back to uncompressed MUX_WS_TEXT
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 11,
    open: { path: "/api/remote.mux", protocols: [] },
  });
  assert.equal((await nextDataMux()).type, MUX_WS_OPEN_OK);
  client.sendMux({ type: MUX_WS_TEXT, streamId: 11, text: compressibleMsg });
  const plainReply = await nextDataMux();
  assert.equal(plainReply.type, MUX_WS_TEXT);
  assert.equal(plainReply.text, compressibleMsg);
  client.sendMux({ type: MUX_WS_CLOSE, streamId: 11, code: 1000, reason: "done" });

  // 3) Slow-consumer loopback HTTP upload backpressure (>2.5 MiB) delivers every byte intact
  const uploadPayload = randomBytes(2560 * 1024 + 321);
  const expectedSha = createHash("sha256").update(uploadPayload).digest("hex");
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 20,
    head: {
      method: "POST",
      path: "/api/slow-upload",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(uploadPayload.length),
      },
      hasBody: true,
    },
  });
  for (let offset = 0; offset < uploadPayload.length; offset += MUX_MAX_CHUNK_BYTES) {
    client.sendMux({
      type: MUX_HTTP_REQ_BODY,
      streamId: 20,
      chunk: uploadPayload.subarray(
        offset,
        Math.min(offset + MUX_MAX_CHUNK_BYTES, uploadPayload.length),
      ),
    });
  }
  client.sendMux({ type: MUX_HTTP_REQ_END, streamId: 20 });

  const uploadHead = await nextDataMux();
  assert.equal(uploadHead.type, MUX_HTTP_RES_HEAD);
  assert.equal(uploadHead.head.status, 200);
  const uploadResChunks: Buffer[] = [];
  for (;;) {
    const f = await nextDataMux();
    if (f.type === MUX_HTTP_RES_END) break;
    assert.equal(f.type, MUX_HTTP_RES_BODY);
    uploadResChunks.push(f.chunk);
  }
  assert.deepEqual(JSON.parse(Buffer.concat(uploadResChunks).toString("utf8")), {
    total: uploadPayload.length,
    sha256: expectedSha,
  });
});

it("includes sanitized os.hostname() or explicit hostName override in ServerHello metadata", async (t) => {
  const relayServer = await startMockRelayV2(t);
  const psk = "ch_hostname_test_psk_0123456789abcdef";

  // 1) Default: advertises sanitized os.hostname()
  const dataDefault = createTempData(t, "relay-v2-hostname-default-");
  const idDefault = relayIdentity(dataDefault);
  let defaultReady = false;
  const clientDefault = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: idDefault,
    appVersion: "1.2.3",
    localPort: () => undefined,
    getPskCandidates: () => [psk],
    connecting() {},
    registered() {
      defaultReady = true;
    },
    stopped() {},
  });
  t.after(() => clientDefault.close());
  await until(() => defaultReady);

  const peerDefault = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: idDefault.id,
    psk,
  });
  t.after(() => peerDefault.close());
  assert.equal(peerDefault.hostName, sanitizeRelayHostName(osHostname()));

  // 2) Explicit override: strips trailing .local / .lan and trims cleanly
  const dataOverride = createTempData(t, "relay-v2-hostname-override-");
  const idOverride = relayIdentity(dataOverride);
  let overrideReady = false;
  const clientOverride = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: idOverride,
    appVersion: "1.2.3",
    hostName: "  Studio-MacBook.local  ",
    localPort: () => undefined,
    getPskCandidates: () => [psk],
    connecting() {},
    registered() {
      overrideReady = true;
    },
    stopped() {},
  });
  t.after(() => clientOverride.close());
  await until(() => overrideReady);

  const peerOverride = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: idOverride.id,
    psk,
  });
  t.after(() => peerOverride.close());
  assert.equal(peerOverride.hostName, "Studio-MacBook");
});

it("encodes and decodes Tier 1C compact #2.<64c> links across official, self-hosted, IP+pin, name, and legacy fallback cases", () => {
  const hostId = deriveId(randomBytes(32));
  const key = randomBytes(32).toString("base64url");
  const pin = randomBytes(32).toString("base64url");

  // 1) Official Relay v2: exactly 89 chars, omits ws.chost.dev AND *.n.chost.dev AND catalog official domain nodes completely.
  const officialUrl = formatRelayV2AccessUrl({
    webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    key,
  });
  assert.equal(officialUrl.length, 89);
  assert.match(officialUrl, /^https:\/\/app\.chost\.dev\/#2\.[A-Za-z0-9_-]{64}$/);
  assert.equal(officialUrl.includes("ws.chost.dev"), false);
  assert.deepEqual(parseRelayV2PeerLink(officialUrl), {
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    key,
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });
  assert.deepEqual(parseConnectionLink(officialUrl), {
    origin: `relay-v2://${hostId}@ws.chost.dev`,
    token: key,
    transportKind: "relay-v2",
    encrypted: true,
    relayV2: { relayUrl: OFFICIAL_RELAY_V2_URL, hostId, trustDomain: "official" },
  });

  for (const [nodeRelayUrl, extraCatalog] of [
    ["https://hk-1.n.chost.dev", undefined],
    ["https://jp-1.n.chost.dev", undefined],
    ["https://sg-1.custom-official.chost.dev", ["https://sg-1.custom-official.chost.dev"]],
  ] as const) {
    const nodeOfficialUrl = formatRelayV2AccessUrl({
      webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
      relayUrl: nodeRelayUrl,
      hostId,
      key,
      name: "My Mac",
      officialNodeUrls: extraCatalog,
    });
    assert.match(nodeOfficialUrl, /^https:\/\/app\.chost\.dev\/#2\.[A-Za-z0-9_-]{64}&n=My%20Mac$/);
    assert.equal(nodeOfficialUrl.includes("&r="), false);
    assert.deepEqual(parseRelayV2PeerLink(nodeOfficialUrl), {
      relayUrl: OFFICIAL_RELAY_V2_URL,
      hostId,
      key,
      name: "My Mac",
      webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    });
  }

  // Backward-compatibility: legacy compact links with &r=hk-1.n.chost.dev / jp-1.n.chost.dev still parse cleanly.
  const legacyHkFrag = `2.${officialUrl.split("#2.")[1]!}&r=hk-1.n.chost.dev`;
  assert.deepEqual(parseRelayV2PeerLink(`https://app.chost.dev/#${legacyHkFrag}`), {
    relayUrl: "https://hk-1.n.chost.dev",
    hostId,
    key,
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });
  const legacyJpUrl = `https://app.chost.dev/#v=2&relay=${encodeURIComponent("https://jp-1.n.chost.dev")}&host=${hostId}&key=${key}`;
  assert.deepEqual(parseRelayV2PeerLink(legacyJpUrl), {
    relayUrl: "https://jp-1.n.chost.dev",
    hostId,
    key,
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });

  // 2) Self-hosted domain same-origin with compact: true omits &r=.
  const selfSameOrigin = formatRelayV2AccessUrl({
    webEntryUrl: "https://relay.example.com:8443/edge",
    relayUrl: "https://relay.example.com:8443/edge",
    hostId,
    key,
    compact: true,
  });
  assert.match(selfSameOrigin, /^https:\/\/relay\.example\.com:8443\/edge\/#2\.[A-Za-z0-9_-]{64}$/);
  assert.deepEqual(parseRelayV2PeerLink(selfSameOrigin), {
    relayUrl: "https://relay.example.com:8443/edge",
    hostId,
    key,
    webEntryOrigin: "https://relay.example.com:8443",
  });

  // 3) Self-hosted IP + SPKI pin + optional name via official entry: omits https:// in &r=, keeps &p= and &n= outside binary blob.
  const selfIpPin = formatRelayV2AccessUrl({
    webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    relayUrl: "https://198.51.100.42:8443",
    hostId,
    key,
    pin,
    name: "Studio Mac",
    compact: true,
  });
  assert.ok(selfIpPin.startsWith("https://app.chost.dev/#2."));
  assert.ok(selfIpPin.includes("&r=198.51.100.42:8443"));
  assert.ok(selfIpPin.includes(`&p=${pin}`));
  assert.ok(selfIpPin.includes("&n=Studio%20Mac"));
  assert.deepEqual(parseRelayV2PeerLink(selfIpPin), {
    relayUrl: "https://198.51.100.42:8443",
    hostId,
    key,
    pin,
    name: "Studio Mac",
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });

  // 4) Self-hosted HTTP preserves explicit http:// in &r=.
  const selfHttp = formatRelayV2AccessUrl({
    webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    relayUrl: "http://198.51.100.42:8080",
    hostId,
    key,
    compact: true,
  });
  assert.ok(selfHttp.includes("&r=http://198.51.100.42:8080"));
  assert.deepEqual(parseRelayV2PeerLink(selfHttp), {
    relayUrl: "http://198.51.100.42:8080",
    hostId,
    key,
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });

  // 5) Non-canonical key / hostId safely falls back to legacy #v=2&...
  assert.equal(encodeCompactRelayV2Fragment({ hostId, key: "short-fixture-key" }), undefined);
  assert.equal(encodeCompactRelayV2Fragment({ hostId: "not-a-base32-id", key }), undefined);
  const fallbackUrl = formatRelayV2AccessUrl({
    webEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    key: "short-fixture-key",
  });
  assert.ok(fallbackUrl.includes("#v=2&"));
  assert.deepEqual(parseRelayV2PeerLink(fallbackUrl), {
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    key: "short-fixture-key",
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });

  // 6) Legacy #v=2&... with omitted relay defaults to official on app.chost.dev and current origin on self-hosted.
  assert.deepEqual(parseRelayV2PeerLink(`https://app.chost.dev/#v=2&host=${hostId}&key=${key}`), {
    relayUrl: OFFICIAL_RELAY_V2_URL,
    hostId,
    key,
    webEntryOrigin: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  });
  assert.deepEqual(
    parseRelayV2PeerLink(`https://relay.example.com:8443/#v=2&host=${hostId}&key=${key}`),
    {
      relayUrl: "https://relay.example.com:8443",
      hostId,
      key,
      webEntryOrigin: "https://relay.example.com:8443",
    },
  );

  // 7) Direct bare fragment decode rejects malformed 2. payloads.
  assert.throws(() => decodeCompactRelayV2Fragment("2.too-short"), /Invalid compact/);
});

it("keeps the Relay v2 client alive when a handshake times out against a silent endpoint", async (t) => {
  // A TCP peer that accepts the connection but never answers the HTTP upgrade
  // leaves the outbound socket CONNECTING until the handshake timeout fires.
  const silent = createServer((socket) => {
    socket.on("data", () => undefined);
    socket.on("error", () => undefined);
  });
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const address = silent.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;

  const tunnel = new PeerRelayV2Tunnel({
    relayUrl: `ws://127.0.0.1:${String(port)}`,
    hostId: randomUUID(),
    token: randomBytes(24).toString("hex"),
    allowLoopback: true,
    handshakeTimeoutMs: 50,
  });
  t.after(() => tunnel.close());

  await assert.rejects(() => tunnel.ensureConnected(), /Relay v2 handshake timed out/);
  // The terminate() of the CONNECTING socket reports its failure as an "error"
  // event on the next tick; drain two ticks so an unhandled error would crash
  // this test process instead of passing silently.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
});

it("resumes PeerRelayV2Tunnel sessions across outer WS drops without breaking in-flight HTTP/WS streams and falls back on ResumeReject", async (t) => {
  const relayServer = await startMockRelayV2(t, { standbyPool: true });
  const data = createTempData(t, "relay-v2-peer-resume-");
  const id = relayIdentity(data);
  const psk = "ch_peer_resume_psk_0123456789abcdef";

  let backendStreamRes: ServerResponse | undefined;
  let backendStreamClosedCount = 0;
  let backendWs: WebSocket | undefined;
  let backendWsCloseCount = 0;
  const backendWsReceived: string[] = [];

  const backend = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/ch/v1/events") {
      backendStreamRes = res;
      res.on("close", () => {
        backendStreamClosedCount += 1;
      });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write('{"seq":1}\n');
      return;
    }
    if (url.pathname === "/api/ping") {
      res.writeHead(200, { "content-type": "text/plain" }).end("pong");
      return;
    }
    res.writeHead(404).end();
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      backendWs = ws;
      ws.on("message", (payload) => {
        const text = rawToBuffer(payload).toString("utf8");
        backendWsReceived.push(text);
        ws.send(`echo:${text}`, { binary: false });
      });
      ws.once("close", () => {
        backendWsCloseCount += 1;
      });
    });
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  t.after(() => {
    backendStreamRes?.destroy();
    for (const c of backendWss.clients) c.terminate();
    backendWss.close();
    backend.close();
  });

  let registered = false;
  let hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.8.0-peer-resume",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    resumeGraceMs: 60_000,
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  t.after(() => hostClient.close());
  await until(() => registered && relayServer.standbyCount(id.id) >= 1);

  const tunnel = new PeerRelayV2Tunnel({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    token: psk,
    allowLoopback: true,
    resumeGraceMs: 10_000,
    keepaliveIntervalMs: 0,
  });
  t.after(() => tunnel.close());
  const localPort = await tunnel.ensureConnected();

  // 1) Open an active streaming HTTP response AND an active WS stream over loopback.
  const streamAbort = new AbortController();
  t.after(() => streamAbort.abort());
  const httpRes = await fetch(`http://127.0.0.1:${String(localPort)}/api/ch/v1/events`, {
    signal: streamAbort.signal,
  });
  assert.equal(httpRes.status, 200);
  assert.ok(httpRes.body);
  const httpReader = httpRes.body.getReader();
  const decoder = new TextDecoder();
  let httpBuffer = "";
  const readHttpLines = async (count: number, timeoutMs = 5_000): Promise<string[]> => {
    const lines: string[] = [];
    const deadline = Date.now() + timeoutMs;
    while (lines.length < count) {
      let nl = httpBuffer.indexOf("\n");
      while (nl >= 0 && lines.length < count) {
        lines.push(httpBuffer.slice(0, nl));
        httpBuffer = httpBuffer.slice(nl + 1);
        nl = httpBuffer.indexOf("\n");
      }
      if (lines.length >= count) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        streamAbort.abort();
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${count} HTTP lines; received ${lines.length}: ${JSON.stringify(lines)} (buffered: ${JSON.stringify(httpBuffer)})`,
        );
      }
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        httpReader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            streamAbort.abort();
            reject(
              new Error(
                `Timed out after ${timeoutMs}ms waiting for ${count} HTTP lines; received ${lines.length}: ${JSON.stringify(lines)} (buffered: ${JSON.stringify(httpBuffer)})`,
              ),
            );
          }, remainingMs);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      assert.equal(result.done, false, "HTTP stream must not end unexpectedly during resume");
      httpBuffer += decoder.decode(result.value, { stream: true });
    }
    return lines;
  };
  assert.deepEqual(await readHttpLines(1), ['{"seq":1}']);

  const clientWs = new WebSocket(`ws://127.0.0.1:${String(localPort)}/api/remote.mux`, {
    perMessageDeflate: false,
  });
  t.after(() => clientWs.terminate());
  const wsMessages: string[] = [];
  let clientWsClosed = false;
  clientWs.on("message", (payload) => wsMessages.push(rawToBuffer(payload).toString("utf8")));
  clientWs.once("close", () => {
    clientWsClosed = true;
  });
  await once(clientWs, "open");
  clientWs.send("before-drop");
  await until(() => wsMessages.includes("echo:before-drop"));
  assert.ok(backendStreamRes);
  assert.ok(backendWs);

  // 2) Force-drop the outer Relay WebSocket pair while both streams are active.
  relayServer.dropActivePairs();
  await until(() => !tunnel.connected);

  // 3) Push data in both directions while the outer WebSocket is disconnected.
  backendStreamRes.write('{"seq":2}\n');
  backendWs.send("pushed-during-drop");
  clientWs.send("sent-during-drop");

  // 4) PeerRelayV2Tunnel auto-reconnects with 0x04 ResumeHello -> 0x05 ResumeOk and replays unacked frames.
  await until(() => tunnel.connected);
  assert.ok(
    relayServer.getClientPacketTypes().includes(0x04),
    "expected PeerRelayV2Tunnel to send 0x04 ResumeHello on reconnect",
  );
  assert.ok(
    relayServer.getHostPacketTypes().includes(0x05),
    "expected host to answer 0x05 ResumeOk",
  );

  assert.deepEqual(await readHttpLines(1), ['{"seq":2}']);
  await until(
    () => wsMessages.includes("pushed-during-drop") && wsMessages.includes("echo:sent-during-drop"),
  );
  assert.equal(clientWsClosed, false, "local WS stream must survive outer WS drop");
  assert.equal(backendWsCloseCount, 0, "backend WS stream must survive outer WS drop");
  assert.equal(backendStreamClosedCount, 0, "backend HTTP stream must survive outer WS drop");

  // 5) Restarting the host clears server-side session state -> next resume gets 0x06 ResumeReject,
  // cleanly fails old streams, and transparently falls back to fresh ClientHello on the same socket.
  // Hold new /v2/connect pairings until the replacement host is registered so the 50 ms resume dial
  // pairs with the replacement host rather than racing into a 4404 offline close.
  relayServer.pauseConnect();
  hostClient.close();
  await until(() => !tunnel.connected);
  registered = false;
  hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.8.0-peer-resume",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    resumeGraceMs: 60_000,
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  await until(() => registered);
  relayServer.resumeConnect();

  await until(() => clientWsClosed && tunnel.connected);
  assert.ok(
    relayServer.getHostPacketTypes().includes(0x06),
    "expected 0x06 ResumeReject after host restart",
  );
  const pingRes = await fetch(`http://127.0.0.1:${String(localPort)}/api/ping`);
  assert.equal(pingRes.status, 200);
  assert.equal(await pingRes.text(), "pong");
});

it("sends application-level MUX_PING keepalive and recovers half-open outer sockets via session resume", async (t) => {
  const relayServer = await startMockRelayV2(t, { standbyPool: true });
  const data = createTempData(t, "relay-v2-peer-keepalive-");
  const id = relayIdentity(data);
  const psk = "ch_peer_keepalive_psk_0123456789abcd";

  let backendWsCloseCount = 0;
  const backend = createServer((_req, res) => {
    res.writeHead(200).end("ok");
  });
  const backendWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (payload) => {
        ws.send(`echo:${rawToBuffer(payload).toString("utf8")}`, { binary: false });
      });
      ws.once("close", () => {
        backendWsCloseCount += 1;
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

  let registered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.8.0-keepalive",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    resumeGraceMs: 60_000,
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  t.after(() => hostClient.close());
  await until(() => registered && relayServer.standbyCount(id.id) >= 1);

  const tunnel = new PeerRelayV2Tunnel({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    token: psk,
    allowLoopback: true,
    resumeGraceMs: 10_000,
    keepaliveIntervalMs: 50,
    keepaliveTimeoutMs: 120,
  });
  t.after(() => tunnel.close());
  const localPort = await tunnel.ensureConnected();

  const clientWs = new WebSocket(`ws://127.0.0.1:${String(localPort)}/api/remote.mux`, {
    perMessageDeflate: false,
  });
  t.after(() => clientWs.terminate());
  const replies: string[] = [];
  clientWs.on("message", (payload) => replies.push(rawToBuffer(payload).toString("utf8")));
  await once(clientWs, "open");
  clientWs.send("hello");
  await until(() => replies.includes("echo:hello"));

  // 1) While idle on a healthy link, periodic MUX_PING / MUX_PONG encrypted frames flow without dropping.
  const clientFramesBeforeIdle = relayServer
    .getClientPacketTypes()
    .filter((b) => b === 0x03).length;
  const hostFramesBeforeIdle = relayServer.getHostPacketTypes().filter((b) => b === 0x03).length;
  await until(
    () =>
      relayServer.getClientPacketTypes().filter((b) => b === 0x03).length >
        clientFramesBeforeIdle &&
      relayServer.getHostPacketTypes().filter((b) => b === 0x03).length > hostFramesBeforeIdle,
  );
  assert.equal(tunnel.connected, true);

  // 2) Blackhole the active outer socket: keepalive timeout must terminate the dead socket,
  // reconnect via 0x04 ResumeHello, and keep the inner WS stream alive.
  relayServer.blackholeActivePairs();
  await until(() => relayServer.getClientPacketTypes().includes(0x04));
  await until(() => tunnel.connected);

  clientWs.send("after-blackhole");
  await until(() => replies.includes("echo:after-blackhole"));
  assert.equal(backendWsCloseCount, 0);
});

it("keeps retrying session resume after a failed on-demand dial and fires keepalive probes despite inbound heartbeats", async (t) => {
  const relayServer = await startMockRelayV2(t, { standbyPool: true });
  const data = createTempData(t, "relay-v2-peer-resilience-");
  const id = relayIdentity(data);
  const psk = "ch_peer_resilience_psk_0123456789";

  let heartbeatTimer: NodeJS.Timeout | undefined;
  let streamRes: ServerResponse | undefined;
  const backend = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/ch/v1/events") {
      streamRes = res;
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write('{"seq":1}\n');
      heartbeatTimer = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write("\n");
      }, 25);
      heartbeatTimer.unref();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  t.after(() => {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    streamRes?.destroy();
    backend.close();
  });

  let registered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.8.0-resilience",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    resumeGraceMs: 60_000,
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  t.after(() => hostClient.close());
  await until(() => registered && relayServer.standbyCount(id.id) >= 1);

  const tunnel = new PeerRelayV2Tunnel({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    token: psk,
    allowLoopback: true,
    resumeGraceMs: 10_000,
    keepaliveIntervalMs: 60,
    keepaliveTimeoutMs: 140,
  });
  t.after(() => tunnel.close());
  const localPort = await tunnel.ensureConnected();

  // Inbound stream heartbeats arriving every 25ms (< 60ms keepaliveIntervalMs) must not defer MUX_PING.
  const streamAbort = new AbortController();
  t.after(() => streamAbort.abort());
  const eventsRes = await fetch(`http://127.0.0.1:${String(localPort)}/api/ch/v1/events`, {
    signal: streamAbort.signal,
  });
  assert.equal(eventsRes.status, 200);
  const reader = eventsRes.body!.getReader();
  const initialRead = await reader.read();
  assert.equal(initialRead.done, false);

  const clientFramesBefore = relayServer.getClientPacketTypes().filter((b) => b === 0x03).length;
  const hostFramesBefore = relayServer.getHostPacketTypes().filter((b) => b === 0x03).length;
  await until(
    () =>
      relayServer.getClientPacketTypes().filter((b) => b === 0x03).length > clientFramesBefore &&
      relayServer.getHostPacketTypes().filter((b) => b === 0x03).length > hostFramesBefore,
  );

  // Drop outer pair, inject a transient 1011 failure on the immediate on-demand dial, and verify
  // the tunnel still schedules background retries and delivers buffered data on the preserved stream.
  relayServer.failNextConnects(1, 1011);
  relayServer.dropActivePairs();
  await until(() => !tunnel.connected);

  const onDemandRes = await fetch(`http://127.0.0.1:${String(localPort)}/api/ping`);
  assert.equal(onDemandRes.status, 502);
  assert.ok(streamRes);
  streamRes.write('{"seq":2}\n');

  await until(() => tunnel.connected);
  const decoder = new TextDecoder();
  let collected = "";
  const deadline = Date.now() + 5_000;
  while (!collected.includes('{"seq":2}') && Date.now() < deadline) {
    let timer: NodeJS.Timeout | undefined;
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            streamAbort.abort();
            reject(
              new Error(`Timed out waiting for {"seq":2}; collected=${JSON.stringify(collected)}`),
            );
          },
          Math.max(1, deadline - Date.now()),
        );
        timer.unref();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    assert.equal(chunk.done, false);
    collected += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(collected.includes('{"seq":2}'));
});

it("handles unescaped paths, invalid headers, malformed WS subprotocols, and long UTF-8 close reasons without crashing the bridge", async (t) => {
  assert.equal(isSafeRelativeBridgePath("/api/ok?q=%E4%B8%AD%201"), true);
  for (const badPath of ["/api/has space", "/api/中文", "/api/ctrl\x7f", "/api/ws#frag"]) {
    assert.equal(isSafeRelativeBridgePath(badPath), false);
  }

  const relayServer = await startMockRelayV2(t);
  const data = createTempData(t, "relay-v2-sync-guard-");
  const id = relayIdentity(data);
  const psk = "sync_guard_test_psk_0123456789abcdef";

  let lastHeaders: IncomingMessage["headers"] = {};
  const backend = createServer((req, res) => {
    lastHeaders = req.headers;
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  const backendWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has("v1") ? "v1" : false),
  });
  let serverWsCloseReason: string | undefined;
  backend.on("upgrade", (req, socket, head) => {
    backendWss.handleUpgrade(req, socket, head, (ws) => {
      ws.once("close", (_code, reason) => {
        serverWsCloseReason = reason.toString("utf8");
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

  let registered = false;
  const hostClient = connectRelayV2({
    relayUrl: relayServer.baseUrl,
    identity: id,
    appVersion: "1.9.0-sync-guard",
    localPort: () => backendPort,
    getPskCandidates: () => [psk],
    connecting: () => {},
    registered: () => {
      registered = true;
    },
    stopped: () => {},
  });
  t.after(() => hostClient.close());
  await until(() => registered);

  const client = await openDirectE2eeClient({
    relayUrl: relayServer.baseUrl,
    hostId: id.id,
    psk,
  });
  t.after(() => client.close());

  // 1) Unescaped space & non-ASCII paths fail with MUX_STREAM_RST instead of throwing ERR_UNESCAPED_CHARACTERS.
  for (const [idx, badPath] of ["/api/bad path", "/api/中文"].entries()) {
    client.sendMux({
      type: MUX_HTTP_REQ_HEAD,
      streamId: 100 + idx,
      head: { method: "GET", path: badPath, headers: {}, hasBody: false },
    });
    const rst = await client.nextMux();
    assert.equal(rst.type, MUX_STREAM_RST);
  }

  // 2) Invalid header names & non-Latin-1 header values are stripped instead of throwing ERR_INVALID_HTTP_TOKEN / ERR_INVALID_CHAR.
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 110,
    head: {
      method: "GET",
      path: "/api/ok",
      headers: {
        "bad header": "value",
        "x-bad-value": "非法值",
        "x-mixed": ["valid", "非法值"],
        "x-good": "ok",
      },
      hasBody: false,
    },
  });
  const head = await client.nextMux();
  assert.equal(head.type, MUX_HTTP_RES_HEAD);
  assert.equal(head.head.status, 200);
  const body = await client.nextMux();
  assert.equal(body.type, MUX_HTTP_RES_BODY);
  assert.equal(body.chunk.toString("utf8"), "ok");
  assert.equal((await client.nextMux()).type, MUX_HTTP_RES_END);
  assert.equal(lastHeaders["x-good"], "ok");
  assert.equal(lastHeaders["x-mixed"], "valid");
  assert.equal(lastHeaders["x-bad-value"], undefined);
  assert.equal(lastHeaders["bad header"], undefined);

  // 3) WS fragment path returns MUX_WS_CLOSE instead of throwing SyntaxError.
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 120,
    open: { path: "/api/ws#frag", protocols: [] },
  });
  const badWsClose = await client.nextMux();
  assert.equal(badWsClose.type, MUX_WS_CLOSE);
  assert.equal(badWsClose.code, 1008);

  // 4) Invalid/duplicated WS subprotocols are sanitized & >123-byte UTF-8 close reasons are truncated safely.
  client.sendMux({
    type: MUX_WS_OPEN,
    streamId: 121,
    open: { path: "/api/ws", protocols: ["bad proto", "v1", "v1", "bad,proto"] },
  });
  const wsOk = await client.nextMux();
  assert.equal(wsOk.type, MUX_WS_OPEN_OK);
  assert.equal(wsOk.protocol, "v1");
  client.sendMux({
    type: MUX_WS_CLOSE,
    streamId: 121,
    code: 1000,
    reason: "中".repeat(50),
  });
  await until(() => serverWsCloseReason !== undefined);
  assert.ok(Buffer.byteLength(serverWsCloseReason!, "utf8") <= 123);

  // 5) Bridge remains healthy for subsequent valid requests.
  client.sendMux({
    type: MUX_HTTP_REQ_HEAD,
    streamId: 130,
    head: { method: "GET", path: "/api/still-alive", headers: {}, hasBody: false },
  });
  const okHead = await client.nextMux();
  assert.equal(okHead.type, MUX_HTTP_RES_HEAD);
  assert.equal(okHead.head.status, 200);
});
