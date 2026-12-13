/**
 * Managed Relay v2 Peer transport: establishes a 1-RTT E2EE client session to a remote Peer via
 * `<relayUrl>/v2/connect/<hostId>` and exposes a local `127.0.0.1:0` HTTP/WebSocket loopback
 * bridge for `PeerHostClient` (`managedLoopbackPort`) and `PeerPortForwardClient`.
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  completeClientHandshake,
  createClientHello,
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
  MUX_WS_MAX_MESSAGE_BYTES,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
  MUX_WS_TEXT_GZIP,
  MUX_WS_TEXT_GZIP_PART,
  MUX_WS_TEXT_PART,
  RELAY_V2_MAX_FRAME_BYTES,
  type RelayV2Cipher,
  RelayV2CryptoError,
  type MuxFrame,
  type MuxHeaders,
} from "./remote-relay-v2/crypto.ts";
import {
  encodeWsMuxFrames,
  splitMuxChunks,
  WsFragmentAssembler,
} from "./remote-relay-v2/ws-fragments.ts";
import { buildRelayV2WsUrl, createRelayV2WsOptions } from "./remote-relay-v2/links.ts";
import { parsePeerUrl, resolveAndValidatePeerHost, type PeerDnsLookup } from "./peer-host-store.ts";
import { RpcError } from "./transport.ts";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 10_000;
const MAX_PENDING_WS_FRAMES = 64;

const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_OFFLINE = 4404;
const CLOSE_TOO_MANY = 4429;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function isSendableWsCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code === 1000 || code === 1001 || code === 1002 || code === 1003) return true;
  if (code >= 1007 && code <= 1011) return true;
  return code >= 3000 && code <= 4999;
}

function sanitizeLocalHeaders(
  incoming: Record<string, string | string[] | undefined>,
  stripHost: boolean,
): MuxHeaders {
  const out: MuxHeaders = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key)) continue;
    if (stripHost && key === "host") continue;
    out[key] = value;
  }
  return out;
}

function toHttpPolicyUrl(relayUrl: string): URL {
  const parsed = new URL(relayUrl);
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  else if (parsed.protocol === "ws:") parsed.protocol = "http:";
  return parsed;
}

interface PendingHttpStream {
  res: ServerResponse;
  headersSent: boolean;
  finished: boolean;
}

interface PendingWsStream {
  ws: WebSocket;
  opened: boolean;
  closed: boolean;
  pending: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Buffer }>;
  rxAssembler: WsFragmentAssembler;
}

export interface PeerRelayV2TunnelOptions {
  readonly relayUrl: string;
  readonly hostId: string;
  readonly token: string;
  readonly pin?: string | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly dnsLookup?: PeerDnsLookup | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly resolveFallbackRelayUrls?:
    ((failedRelayUrl: string) => Promise<readonly string[]>) | undefined;
  readonly onRelayUrlChanged?: ((nextRelayUrl: string) => void) | undefined;
}

export class PeerRelayV2Tunnel {
  private localServer: HttpServer | undefined;
  private localWss: WebSocketServer | undefined;
  private listeningPromise: Promise<number> | undefined;
  private boundPort: number | undefined;
  private activeRelayUrl: string;
  private ws: WebSocket | undefined;
  private cipher: RelayV2Cipher | undefined;
  private connectInFlight: Promise<void> | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private backoffMs = INITIAL_RECONNECT_DELAY_MS;
  private nextStreamId = 1;
  private readonly httpStreams = new Map<number, PendingHttpStream>();
  private readonly wsStreams = new Map<number, PendingWsStream>();
  private closed = false;
  private authRejected = false;
  private readonly handshakeTimeoutMs: number;

  constructor(private readonly options: PeerRelayV2TunnelOptions) {
    this.activeRelayUrl = options.relayUrl;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  }

  get currentRelayUrl(): string {
    return this.activeRelayUrl;
  }

  livePort(): number | undefined {
    return this.closed ? undefined : this.boundPort;
  }

  get connected(): boolean {
    return !this.closed && this.ws?.readyState === WebSocket.OPEN && this.cipher !== undefined;
  }

  private allocateStreamId(): number {
    for (let i = 0; i < 1024; i++) {
      const id = this.nextStreamId;
      this.nextStreamId = id >= 0x7fff_fffe ? 1 : id + 1;
      if (!this.httpStreams.has(id) && !this.wsStreams.has(id)) return id;
    }
    throw new Error("Exhausted Relay v2 mux stream identifiers");
  }

  private async ensureListening(): Promise<number> {
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");
    if (this.boundPort !== undefined) return this.boundPort;
    if (!this.listeningPromise) {
      this.listeningPromise = new Promise<number>((resolve, reject) => {
        const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
        const server = createHttpServer((req, res) => {
          void this.handleLocalHttp(req, res);
        });
        server.on("upgrade", (req, socket, head) => {
          void this.handleLocalUpgrade(req, socket, head);
        });
        const onError = (err: Error) => {
          server.close();
          wss.close();
          this.listeningPromise = undefined;
          reject(err);
        };
        server.once("error", onError);
        server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
          server.off("error", onError);
          if (this.closed) {
            server.close();
            wss.close();
            reject(new RpcError("remote/offline", "Relay v2 tunnel is closed"));
            return;
          }
          const addr = server.address();
          if (!addr || typeof addr !== "object") {
            server.close();
            wss.close();
            reject(new Error("Failed to bind Relay v2 loopback proxy"));
            return;
          }
          this.localServer = server;
          this.localWss = wss;
          this.boundPort = addr.port;
          resolve(addr.port);
        });
      });
    }
    return this.listeningPromise;
  }

  async ensureConnected(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const port = await this.ensureListening();
    if (this.connected) return port;
    await this.connectSession(signal);
    return port;
  }

  private async validateRelayHostPolicy(relayUrl = this.activeRelayUrl): Promise<void> {
    const httpUrl = parsePeerUrl(toHttpPolicyUrl(relayUrl).href, {
      allowLoopback: this.options.allowLoopback === true,
    });
    await resolveAndValidatePeerHost(httpUrl, {
      allowLoopback: this.options.allowLoopback === true,
      dnsLookup: this.options.dnsLookup,
    });
  }

  private async connectSession(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");
    if (this.connected) return;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    if (!this.connectInFlight) {
      const attempt = this.dialAndHandshake().finally(() => {
        if (this.connectInFlight === attempt) {
          this.connectInFlight = undefined;
        }
      });
      this.connectInFlight = attempt;
    }

    if (!signal) {
      await this.connectInFlight;
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new RpcError("remote/offline", "Relay v2 connection aborted"),
        );
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.connectInFlight!.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async dialAndHandshake(): Promise<void> {
    try {
      await this.dialSingleRelay(this.activeRelayUrl);
      return;
    } catch (primaryErr) {
      if (this.closed || this.authRejected || !this.options.resolveFallbackRelayUrls) {
        throw primaryErr;
      }
      let candidates: readonly string[];
      try {
        candidates = await this.options.resolveFallbackRelayUrls(this.activeRelayUrl);
      } catch {
        throw primaryErr;
      }
      for (const candidateUrl of candidates) {
        if (this.closed || this.authRejected) break;
        if (!candidateUrl || candidateUrl === this.activeRelayUrl) continue;
        try {
          await this.dialSingleRelay(candidateUrl);
          this.activeRelayUrl = candidateUrl;
          this.options.onRelayUrlChanged?.(candidateUrl);
          return;
        } catch {
          if (this.authRejected) throw primaryErr;
        }
      }
      throw primaryErr;
    }
  }

  private async dialSingleRelay(relayUrl: string): Promise<void> {
    await this.validateRelayHostPolicy(relayUrl);
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");

    const connectUrl = buildRelayV2WsUrl(
      relayUrl,
      `/v2/connect/${encodeURIComponent(this.options.hostId)}`,
    );
    const ws = new WebSocket(
      connectUrl,
      createRelayV2WsOptions(connectUrl, {
        pin: this.options.pin,
        maxPayload: RELAY_V2_MAX_FRAME_BYTES,
      }),
    );

    const clientHello = createClientHello({
      hostId: this.options.hostId,
      psk: this.options.token,
    });

    const cipher = await new Promise<RelayV2Cipher>((resolve, reject) => {
      let settled = false;
      let paired = false;

      const timer = setTimeout(() => {
        fail(new RpcError("remote/offline", "Relay v2 handshake timed out"));
      }, this.handshakeTimeoutMs);
      timer.unref();

      const cleanupListeners = () => {
        clearTimeout(timer);
        ws.off("message", onMessage);
        ws.off("close", onClose);
        // onError stays attached: ws.terminate() reports a CONNECTING socket's
        // failure as an "error" event on the next tick, and an unhandled one
        // crashes the process. It is a no-op once settled.
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        ws.terminate();
        reject(err);
      };

      const onClose = (code: number) => {
        if (code === CLOSE_UNAUTHORIZED) {
          this.authRejected = true;
          fail(new RpcError("remote/auth-error", "Remote peer rejected the access token"));
          return;
        }
        if (code === CLOSE_OFFLINE) {
          fail(new RpcError("remote/offline", "Remote peer is offline on Relay v2"));
          return;
        }
        if (code === CLOSE_TOO_MANY) {
          fail(new RpcError("remote/offline", "Remote peer reached Relay v2 client limit"));
          return;
        }
        fail(new RpcError("remote/offline", `Relay v2 tunnel closed (${String(code)})`));
      };

      const onError = (err: Error) => {
        fail(new RpcError("remote/offline", err.message || "Relay v2 connection failed"));
      };

      const onMessage = (data: RawData, isBinary: boolean) => {
        if (settled || this.closed) return;
        if (!paired) {
          if (isBinary) {
            fail(new RpcError("remote/offline", "Unexpected binary frame before Relay v2 pairing"));
            return;
          }
          try {
            const msg = JSON.parse(rawDataToBuffer(data).toString("utf8")) as { type?: unknown };
            if (msg?.type !== "paired") return;
          } catch {
            fail(new RpcError("remote/offline", "Malformed Relay v2 pairing message"));
            return;
          }
          paired = true;
          ws.send(clientHello.frame, { binary: true }, (err) => {
            if (err) fail(new RpcError("remote/offline", err.message));
          });
          return;
        }

        if (!isBinary) {
          try {
            const msg = JSON.parse(rawDataToBuffer(data).toString("utf8")) as { type?: unknown };
            if (msg?.type === "drain") {
              fail(new RpcError("remote/offline", "Relay v2 is draining"));
              return;
            }
          } catch {
            // Fall through to protocol error.
          }
          fail(new RpcError("remote/offline", "Unexpected text frame during Relay v2 handshake"));
          return;
        }

        try {
          const result = completeClientHandshake({
            serverHelloFrame: rawDataToBuffer(data),
            hostId: this.options.hostId,
            psk: this.options.token,
            ecdh: clientHello.ecdh,
            clientPub: clientHello.clientPub,
            clientNonce: clientHello.clientNonce,
          });
          settled = true;
          cleanupListeners();
          resolve(result.cipher);
        } catch (err) {
          if (err instanceof RelayV2CryptoError && err.code === "auth") {
            this.authRejected = true;
            fail(new RpcError("remote/auth-error", "Remote peer rejected the access token"));
            return;
          }
          fail(
            new RpcError(
              "remote/offline",
              err instanceof Error ? err.message : "Relay v2 handshake failed",
            ),
          );
        }
      };

      ws.on("message", onMessage);
      ws.once("close", onClose);
      ws.on("error", onError);
    });

    if (this.closed) {
      ws.terminate();
      throw new RpcError("remote/offline", "Relay v2 tunnel is closed");
    }

    this.authRejected = false;
    this.backoffMs = INITIAL_RECONNECT_DELAY_MS;
    this.ws = ws;
    this.cipher = cipher;
    this.attachActiveSession(ws, cipher);
  }

  private attachActiveSession(ws: WebSocket, cipher: RelayV2Cipher): void {
    let draining = false;
    let drainDelayMs = INITIAL_RECONNECT_DELAY_MS;

    const onDisconnect = (code?: number): void => {
      if (this.ws === ws) {
        this.ws = undefined;
        this.cipher = undefined;
      }
      if (code === CLOSE_UNAUTHORIZED) {
        this.authRejected = true;
      }
      this.failActiveStreams(draining ? "Relay v2 is draining" : "Relay v2 session disconnected");
      if (!this.closed && !this.authRejected) {
        this.scheduleReconnect(draining ? drainDelayMs : undefined);
      }
    };

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (this.closed || this.ws !== ws) return;
      if (!isBinary) {
        try {
          const msg = JSON.parse(rawDataToBuffer(data).toString("utf8")) as {
            type?: unknown;
            retryAfterMs?: unknown;
          };
          if (msg?.type === "drain") {
            draining = true;
            drainDelayMs =
              typeof msg.retryAfterMs === "number" && Number.isFinite(msg.retryAfterMs)
                ? msg.retryAfterMs
                : INITIAL_RECONNECT_DELAY_MS;
            this.backoffMs = INITIAL_RECONNECT_DELAY_MS;
            ws.close(1000, "draining");
            return;
          }
        } catch {
          // Ignore invalid JSON and tear down.
        }
        ws.close(4400, "unexpected text frame");
        return;
      }

      let frame: MuxFrame;
      try {
        frame = cipher.decryptMuxFrame(rawDataToBuffer(data));
      } catch {
        ws.close(4400, "decrypt error");
        return;
      }
      this.handleInboundMuxFrame(frame);
    });

    ws.once("close", (code) => onDisconnect(code));
    ws.on("error", () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    });
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (this.closed || this.authRejected || this.reconnectTimer !== undefined) return;
    const delayMs =
      explicitDelayMs !== undefined
        ? Math.max(50, Math.min(explicitDelayMs, MAX_RECONNECT_DELAY_MS))
        : Math.round(this.backoffMs * (0.5 + Math.random() * 0.5));
    if (explicitDelayMs === undefined) {
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_RECONNECT_DELAY_MS);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || this.authRejected || this.connected) return;
      void this.connectSession().catch(() => {
        if (!this.closed && !this.authRejected) {
          this.scheduleReconnect();
        }
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private sendMux(frame: MuxFrame): boolean {
    if (this.closed || !this.ws || !this.cipher || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    let encrypted: Buffer;
    try {
      encrypted = this.cipher.encryptMuxFrame(frame);
    } catch {
      this.ws.terminate();
      return false;
    }
    this.ws.send(encrypted, { binary: true }, (err) => {
      if (err) this.ws?.terminate();
    });
    return true;
  }

  private sendWsPayload(streamId: number, payload: Buffer, isBinary: boolean): void {
    for (const frame of encodeWsMuxFrames(streamId, payload, isBinary)) {
      if (!this.sendMux(frame)) break;
    }
  }

  private handleInboundMuxFrame(frame: MuxFrame): void {
    switch (frame.type) {
      case MUX_HTTP_RES_HEAD: {
        const entry = this.httpStreams.get(frame.streamId);
        if (!entry || entry.finished || entry.headersSent) return;
        entry.headersSent = true;
        entry.res.writeHead(frame.head.status, sanitizeLocalHeaders(frame.head.headers, false));
        entry.res.flushHeaders();
        return;
      }
      case MUX_HTTP_RES_BODY: {
        const entry = this.httpStreams.get(frame.streamId);
        if (!entry || entry.finished || !entry.headersSent) return;
        if (!entry.res.destroyed && !entry.res.writableEnded) {
          entry.res.write(frame.chunk);
        }
        return;
      }
      case MUX_HTTP_RES_END: {
        const entry = this.httpStreams.get(frame.streamId);
        if (!entry || entry.finished) return;
        entry.finished = true;
        this.httpStreams.delete(frame.streamId);
        if (!entry.res.destroyed && !entry.res.writableEnded) {
          entry.res.end();
        }
        return;
      }
      case MUX_STREAM_RST: {
        const httpEntry = this.httpStreams.get(frame.streamId);
        if (httpEntry) {
          httpEntry.finished = true;
          this.httpStreams.delete(frame.streamId);
          if (!httpEntry.headersSent && !httpEntry.res.destroyed) {
            httpEntry.res
              .writeHead(502, { "content-type": "text/plain" })
              .end(frame.message || "stream reset");
          } else if (!httpEntry.res.destroyed) {
            httpEntry.res.destroy();
          }
          return;
        }
        const wsEntry = this.wsStreams.get(frame.streamId);
        if (wsEntry) {
          wsEntry.closed = true;
          this.wsStreams.delete(frame.streamId);
          wsEntry.ws.terminate();
        }
        return;
      }
      case MUX_WS_OPEN_OK: {
        const entry = this.wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        entry.opened = true;
        for (const item of entry.pending) {
          if (item.kind === "text") {
            this.sendWsPayload(frame.streamId, Buffer.from(item.text, "utf8"), false);
          } else {
            this.sendWsPayload(frame.streamId, item.data, true);
          }
        }
        entry.pending = [];
        return;
      }
      case MUX_WS_TEXT:
      case MUX_WS_TEXT_PART:
      case MUX_WS_BINARY:
      case MUX_WS_BINARY_PART:
      case MUX_WS_TEXT_GZIP:
      case MUX_WS_TEXT_GZIP_PART: {
        const entry = this.wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        const assembled = entry.rxAssembler.push(frame);
        if (assembled.status === "incomplete") return;
        if (assembled.status === "error") {
          if (entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.close(assembled.closeCode, assembled.reason.slice(0, 123));
          } else {
            entry.closed = true;
            this.wsStreams.delete(frame.streamId);
            entry.ws.terminate();
            this.sendMux({
              type: MUX_WS_CLOSE,
              streamId: frame.streamId,
              code: isSendableWsCloseCode(assembled.closeCode) ? assembled.closeCode : 1002,
              reason: assembled.reason.slice(0, 123),
            });
          }
          return;
        }
        if (entry.ws.readyState !== WebSocket.OPEN) return;
        if (assembled.kind === "text") {
          entry.ws.send(assembled.text, { binary: false });
        } else {
          entry.ws.send(assembled.data, { binary: true });
        }
        return;
      }
      case MUX_WS_CLOSE: {
        const entry = this.wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        entry.closed = true;
        this.wsStreams.delete(frame.streamId);
        if (entry.ws.readyState === WebSocket.OPEN) {
          if (isSendableWsCloseCode(frame.code)) {
            entry.ws.close(frame.code, frame.reason.slice(0, 123));
          } else {
            entry.ws.close();
          }
        } else {
          entry.ws.terminate();
        }
        return;
      }
      case MUX_PING:
        this.sendMux({ type: MUX_PONG, streamId: frame.streamId, payload: frame.payload });
        return;
      case MUX_PONG:
      case MUX_ACK:
      case MUX_HTTP_REQ_HEAD:
      case MUX_HTTP_REQ_BODY:
      case MUX_HTTP_REQ_END:
      case MUX_WS_OPEN:
        return;
    }
  }

  private async handleLocalHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.connectSession();
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      const status = err instanceof RpcError && err.code === "remote/auth-error" ? 401 : 502;
      res
        .writeHead(status, { "content-type": "text/plain" })
        .end(err instanceof Error ? err.message : "Relay v2 tunnel unavailable");
      req.resume();
      return;
    }

    const streamId = this.allocateStreamId();
    const method = (req.method ?? "GET").toUpperCase();
    const path = req.url && req.url.startsWith("/") ? req.url : "/";
    const hasBody = method !== "GET" && method !== "HEAD";
    const entry: PendingHttpStream = { res, headersSent: false, finished: false };
    this.httpStreams.set(streamId, entry);

    res.once("close", () => {
      if (!entry.finished && !res.writableEnded) {
        entry.finished = true;
        this.httpStreams.delete(streamId);
        this.sendMux({ type: MUX_STREAM_RST, streamId, message: "local client disconnected" });
      }
    });

    const sentHead = this.sendMux({
      type: MUX_HTTP_REQ_HEAD,
      streamId,
      head: {
        method,
        path,
        headers: sanitizeLocalHeaders(req.headers, true),
        hasBody,
      },
    });
    if (!sentHead) {
      entry.finished = true;
      this.httpStreams.delete(streamId);
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(502, { "content-type": "text/plain" }).end("Relay v2 session unavailable");
      }
      req.resume();
      return;
    }

    if (!hasBody) {
      req.resume();
      return;
    }

    req.on("data", (rawChunk: Buffer | string) => {
      if (entry.finished) return;
      const buf = typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk;
      for (const piece of splitMuxChunks(buf, MUX_MAX_CHUNK_BYTES)) {
        if (!this.sendMux({ type: MUX_HTTP_REQ_BODY, streamId, chunk: piece })) {
          break;
        }
      }
    });

    req.once("end", () => {
      if (entry.finished) return;
      this.sendMux({ type: MUX_HTTP_REQ_END, streamId });
    });

    req.on("error", () => {
      if (entry.finished) return;
      entry.finished = true;
      this.httpStreams.delete(streamId);
      this.sendMux({ type: MUX_STREAM_RST, streamId, message: "local request error" });
    });
  }

  private async handleLocalUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (!this.localWss || this.closed) {
      socket.destroy();
      return;
    }
    try {
      await this.connectSession();
    } catch {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    this.localWss.handleUpgrade(req, socket, head, (localWs) => {
      const streamId = this.allocateStreamId();
      const entry: PendingWsStream = {
        ws: localWs,
        opened: false,
        closed: false,
        pending: [],
        rxAssembler: new WsFragmentAssembler(MUX_WS_MAX_MESSAGE_BYTES),
      };
      this.wsStreams.set(streamId, entry);

      const rawProtocols = req.headers["sec-websocket-protocol"];
      const protocols =
        typeof rawProtocols === "string"
          ? rawProtocols
              .split(",")
              .map((v) => v.trim())
              .filter((v) => v.length > 0)
          : [];

      const opened = this.sendMux({
        type: MUX_WS_OPEN,
        streamId,
        open: {
          path: req.url && req.url.startsWith("/") ? req.url : "/",
          protocols,
          acceptEncoding: "gzip",
        },
      });
      if (!opened) {
        entry.closed = true;
        this.wsStreams.delete(streamId);
        localWs.close(1011, "Relay v2 session unavailable");
        return;
      }

      localWs.on("message", (data: RawData, isBinary: boolean) => {
        if (entry.closed) return;
        const buf = rawDataToBuffer(data);
        if (buf.length > MUX_WS_MAX_MESSAGE_BYTES) {
          localWs.close(1009, "message too large");
          return;
        }
        if (!entry.opened) {
          if (entry.pending.length < MAX_PENDING_WS_FRAMES) {
            entry.pending.push(
              isBinary
                ? { kind: "binary", data: buf }
                : { kind: "text", text: buf.toString("utf8") },
            );
          }
          return;
        }
        this.sendWsPayload(streamId, buf, isBinary);
      });

      localWs.once("close", (code, reason) => {
        if (entry.closed) return;
        entry.closed = true;
        this.wsStreams.delete(streamId);
        this.sendMux({
          type: MUX_WS_CLOSE,
          streamId,
          code: isSendableWsCloseCode(code) ? code : 1000,
          reason: reason.toString("utf8").slice(0, 123),
        });
      });

      localWs.on("error", () => {
        if (entry.closed) return;
        entry.closed = true;
        this.wsStreams.delete(streamId);
        this.sendMux({ type: MUX_WS_CLOSE, streamId, code: 1011, reason: "local websocket error" });
      });
    });
  }

  private failActiveStreams(message: string): void {
    for (const [streamId, entry] of [...this.httpStreams]) {
      entry.finished = true;
      this.httpStreams.delete(streamId);
      if (!entry.headersSent && !entry.res.destroyed && !entry.res.writableEnded) {
        entry.res.writeHead(502, { "content-type": "text/plain" }).end(message);
      } else if (!entry.res.destroyed) {
        entry.res.destroy();
      }
    }
    for (const [streamId, entry] of [...this.wsStreams]) {
      entry.closed = true;
      this.wsStreams.delete(streamId);
      entry.ws.terminate();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.failActiveStreams("Relay v2 tunnel closed");
    if (this.ws) {
      this.ws.terminate();
      this.ws = undefined;
    }
    this.cipher = undefined;
    this.localWss?.close();
    this.localWss = undefined;
    this.localServer?.close();
    this.localServer = undefined;
    this.boundPort = undefined;
  }
}
