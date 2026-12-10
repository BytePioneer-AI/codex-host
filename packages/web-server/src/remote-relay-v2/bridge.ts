import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import {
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
  RELAY_V2_MAX_FRAME_BYTES,
  RelayV2Cipher,
  RelayV2CryptoError,
  splitMuxChunks,
  type MuxFrame,
  type MuxHeaders,
} from "./crypto.ts";

const DEFAULT_MAX_CONCURRENT_STREAMS = 128;
const WS_HIGH_WATER_MARK = 2 * 1024 * 1024;
const WS_LOW_WATER_MARK = 512 * 1024;
const MAX_PENDING_WS_FRAMES = 64;
const MAX_MUX_FRAME_PAYLOAD = RELAY_V2_MAX_FRAME_BYTES - 64;
const HTTP_METHOD_PATTERN = /^[A-Z]{1,16}$/;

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

const STRIPPED_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "origin",
  "authorization",
  "cookie",
  "forwarded",
]);

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function isSafeRelativeBridgePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 8192) return false;
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (/[\r\n\0\\]/u.test(path)) return false;
  try {
    const parsed = new URL(path, "http://127.0.0.1");
    return parsed.origin === "http://127.0.0.1" && parsed.pathname.startsWith("/");
  } catch {
    return false;
  }
}

function connectionHeaderTokens(
  headers: Record<string, string | string[] | undefined>,
): Set<string> {
  const tokens = new Set<string>();
  const raw = headers.connection;
  const values = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) tokens.add(token);
    }
  }
  return tokens;
}

function sanitizeRequestHeaders(
  incoming: MuxHeaders,
  authToken: string,
  hasBody: boolean,
): Record<string, string | string[]> {
  const extraHopByHop = connectionHeaderTokens(incoming);
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    const key = rawKey.toLowerCase();
    if (!key || /[\r\n\0]/u.test(key)) continue;
    if (
      STRIPPED_REQUEST_HEADERS.has(key) ||
      extraHopByHop.has(key) ||
      key.startsWith("x-forwarded-")
    ) {
      continue;
    }
    if (key === "content-length" && !hasBody) continue;
    out[key] = value;
  }
  out.authorization = `Bearer ${authToken}`;
  out["x-forwarded-proto"] = "https";
  return out;
}

function sanitizeResponseHeaders(
  incoming: Record<string, string | string[] | undefined>,
): MuxHeaders {
  const extraHopByHop = connectionHeaderTokens(incoming);
  const out: MuxHeaders = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || extraHopByHop.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function isSendableWsCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code === 1000 || code === 1001 || code === 1002 || code === 1003) return true;
  if (code >= 1007 && code <= 1011) return true;
  return code >= 3000 && code <= 4999;
}

interface ActiveHttpStream {
  req: ClientRequest;
  res?: IncomingMessage | undefined;
  ended: boolean;
  closed: boolean;
}

interface ActiveWsStream {
  ws: WebSocket;
  opened: boolean;
  closed: boolean;
  pending: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Buffer }>;
}

export interface RelayV2BridgeOptions {
  ws: WebSocket;
  cipher: RelayV2Cipher;
  localPort: () => number | undefined;
  authToken: string;
  maxConcurrentStreams?: number | undefined;
  onDrain?: ((retryAfterMs: number) => void) | undefined;
  onClose?: (() => void) | undefined;
}

export interface RelayV2BridgeHandle {
  readonly authToken: string;
  activeStreamCount(): number;
  close(code?: number, reason?: string): void;
}

/**
 * Bridges one authenticated Relay v2 E2EE WebSocket session to the local HTTP/WS server on
 * `127.0.0.1:<localPort>`, preserving local Bearer token authentication and non-local trust.
 */
export function attachRelayV2Bridge(options: RelayV2BridgeOptions): RelayV2BridgeHandle {
  const { ws, cipher, authToken } = options;
  const maxConcurrentStreams = options.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
  const httpStreams = new Map<number, ActiveHttpStream>();
  const wsStreams = new Map<number, ActiveWsStream>();
  let closed = false;
  let drainWaiters: Array<() => void> = [];

  const activeCount = (): number => httpStreams.size + wsStreams.size;

  const flushDrainWaiters = (): void => {
    if (ws.bufferedAmount > WS_LOW_WATER_MARK) return;
    const callbacks = drainWaiters;
    drainWaiters = [];
    for (const cb of callbacks) cb();
  };

  const sendMux = (frame: MuxFrame, onSent?: () => void): boolean => {
    if (closed || ws.readyState !== WebSocket.OPEN) return false;
    let encrypted: Buffer;
    try {
      encrypted = cipher.encryptMuxFrame(frame);
    } catch {
      teardown(4400, "encryption error");
      return false;
    }
    ws.send(encrypted, { binary: true }, (err) => {
      if (err) {
        teardown();
        return;
      }
      flushDrainWaiters();
      onSent?.();
    });
    return true;
  };

  const sendStreamRst = (streamId: number, message: string): void => {
    sendMux({ type: MUX_STREAM_RST, streamId, message: message.slice(0, 256) });
  };

  const cleanupHttpStream = (streamId: number): void => {
    const entry = httpStreams.get(streamId);
    if (!entry) return;
    entry.closed = true;
    httpStreams.delete(streamId);
    if (!entry.req.destroyed) entry.req.destroy();
    if (entry.res && !entry.res.destroyed) entry.res.destroy();
  };

  const cleanupWsStream = (streamId: number): void => {
    const entry = wsStreams.get(streamId);
    if (!entry) return;
    entry.closed = true;
    wsStreams.delete(streamId);
    if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
      entry.ws.terminate();
    }
  };

  const teardown = (closeCode?: number, closeReason?: string): void => {
    if (closed) return;
    closed = true;
    for (const streamId of [...httpStreams.keys()]) cleanupHttpStream(streamId);
    for (const streamId of [...wsStreams.keys()]) cleanupWsStream(streamId);
    drainWaiters = [];
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        if (closeCode !== undefined) ws.close(closeCode, closeReason ?? "");
        else ws.close();
      } catch {
        ws.terminate();
      }
    }
    options.onClose?.();
  };

  const handleHttpReqHead = (
    streamId: number,
    head: Extract<MuxFrame, { type: typeof MUX_HTTP_REQ_HEAD }>["head"],
  ): void => {
    if (httpStreams.has(streamId) || wsStreams.has(streamId)) {
      sendStreamRst(streamId, "duplicate stream id");
      return;
    }
    if (activeCount() >= maxConcurrentStreams) {
      sendStreamRst(streamId, "too many concurrent streams");
      return;
    }
    const method = head.method.toUpperCase();
    if (!HTTP_METHOD_PATTERN.test(method)) {
      sendStreamRst(streamId, "invalid HTTP method");
      return;
    }
    if (!isSafeRelativeBridgePath(head.path)) {
      sendStreamRst(streamId, "unsafe request path");
      return;
    }
    const port = options.localPort();
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      sendStreamRst(streamId, "local web server unavailable");
      return;
    }

    const headers = sanitizeRequestHeaders(head.headers, authToken, head.hasBody);
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method,
      path: head.path,
      headers,
    });
    const entry: ActiveHttpStream = {
      req,
      ended: !head.hasBody,
      closed: false,
    };
    httpStreams.set(streamId, entry);

    req.on("error", (err) => {
      if (entry.closed || closed) return;
      entry.closed = true;
      httpStreams.delete(streamId);
      sendStreamRst(streamId, err.message || "local request failed");
    });

    req.on("response", (res) => {
      if (entry.closed || closed) {
        res.destroy();
        return;
      }
      entry.res = res;
      const status = res.statusCode ?? 502;
      const resHeaders = sanitizeResponseHeaders(res.headers);
      if (!sendMux({ type: MUX_HTTP_RES_HEAD, streamId, head: { status, headers: resHeaders } })) {
        cleanupHttpStream(streamId);
        return;
      }

      let paused = false;
      res.on("data", (rawChunk: Buffer | string) => {
        if (entry.closed || closed) return;
        const buf = typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk;
        for (const piece of splitMuxChunks(buf, MUX_MAX_CHUNK_BYTES)) {
          if (
            !sendMux({
              type: MUX_HTTP_RES_BODY,
              streamId,
              chunk: piece,
            })
          ) {
            cleanupHttpStream(streamId);
            return;
          }
        }
        if (!paused && ws.bufferedAmount > WS_HIGH_WATER_MARK) {
          paused = true;
          res.pause();
          drainWaiters.push(() => {
            if (!entry.closed && !closed && paused) {
              paused = false;
              res.resume();
            }
          });
        }
      });

      res.on("end", () => {
        if (entry.closed || closed) return;
        entry.closed = true;
        httpStreams.delete(streamId);
        sendMux({ type: MUX_HTTP_RES_END, streamId });
      });

      res.on("error", (err) => {
        if (entry.closed || closed) return;
        entry.closed = true;
        httpStreams.delete(streamId);
        sendStreamRst(streamId, err.message || "local response failed");
      });

      res.on("aborted", () => {
        if (entry.closed || closed) return;
        entry.closed = true;
        httpStreams.delete(streamId);
        sendStreamRst(streamId, "local response aborted");
      });
    });

    if (!head.hasBody) {
      req.end();
    }
  };

  const handleWsOpen = (
    streamId: number,
    open: Extract<MuxFrame, { type: typeof MUX_WS_OPEN }>["open"],
  ): void => {
    if (httpStreams.has(streamId) || wsStreams.has(streamId)) {
      sendStreamRst(streamId, "duplicate stream id");
      return;
    }
    if (activeCount() >= maxConcurrentStreams) {
      sendMux({ type: MUX_WS_CLOSE, streamId, code: 1013, reason: "too many concurrent streams" });
      return;
    }
    if (!isSafeRelativeBridgePath(open.path)) {
      sendMux({ type: MUX_WS_CLOSE, streamId, code: 1008, reason: "unsafe websocket path" });
      return;
    }
    const port = options.localPort();
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      sendMux({ type: MUX_WS_CLOSE, streamId, code: 1011, reason: "local web server unavailable" });
      return;
    }

    const protocols = (open.protocols ?? []).filter((p) => p.length > 0 && !/[\r\n\0]/u.test(p));
    const localWs = new WebSocket(`ws://127.0.0.1:${String(port)}${open.path}`, protocols, {
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-forwarded-proto": "https",
      },
      followRedirects: false,
      perMessageDeflate: false,
    });
    const entry: ActiveWsStream = {
      ws: localWs,
      opened: false,
      closed: false,
      pending: [],
    };
    wsStreams.set(streamId, entry);

    localWs.once("open", () => {
      if (entry.closed || closed) {
        localWs.terminate();
        return;
      }
      entry.opened = true;
      sendMux({ type: MUX_WS_OPEN_OK, streamId, protocol: localWs.protocol ?? "" });
      for (const item of entry.pending) {
        if (localWs.readyState !== WebSocket.OPEN) break;
        if (item.kind === "text") localWs.send(item.text, { binary: false });
        else localWs.send(item.data, { binary: true });
      }
      entry.pending = [];
    });

    localWs.on("message", (data: RawData, isBinary: boolean) => {
      if (entry.closed || closed) return;
      const buf = rawDataToBuffer(data);
      if (buf.length > MAX_MUX_FRAME_PAYLOAD) {
        localWs.close(1009, "message too large");
        return;
      }
      if (isBinary) {
        sendMux({ type: MUX_WS_BINARY, streamId, data: buf });
      } else {
        sendMux({ type: MUX_WS_TEXT, streamId, text: buf.toString("utf8") });
      }
    });

    localWs.once("close", (code, reason) => {
      if (entry.closed || closed) return;
      entry.closed = true;
      wsStreams.delete(streamId);
      sendMux({
        type: MUX_WS_CLOSE,
        streamId,
        code: isSendableWsCloseCode(code) ? code : 1000,
        reason: reason.toString("utf8").slice(0, 123),
      });
    });

    localWs.on("error", (err) => {
      if (entry.closed || closed) return;
      entry.closed = true;
      wsStreams.delete(streamId);
      sendMux({
        type: MUX_WS_CLOSE,
        streamId,
        code: 1011,
        reason: (err.message || "local websocket error").slice(0, 123),
      });
    });
  };

  const handleMuxFrame = (frame: MuxFrame): void => {
    switch (frame.type) {
      case MUX_HTTP_REQ_HEAD:
        handleHttpReqHead(frame.streamId, frame.head);
        return;
      case MUX_HTTP_REQ_BODY: {
        const entry = httpStreams.get(frame.streamId);
        if (!entry || entry.closed || entry.ended) return;
        if (frame.chunk.length > 0 && !entry.req.destroyed && !entry.req.writableEnded) {
          entry.req.write(frame.chunk);
        }
        return;
      }
      case MUX_HTTP_REQ_END: {
        const entry = httpStreams.get(frame.streamId);
        if (!entry || entry.closed || entry.ended) return;
        entry.ended = true;
        if (!entry.req.destroyed && !entry.req.writableEnded) {
          entry.req.end();
        }
        return;
      }
      case MUX_STREAM_RST: {
        if (httpStreams.has(frame.streamId)) cleanupHttpStream(frame.streamId);
        else if (wsStreams.has(frame.streamId)) cleanupWsStream(frame.streamId);
        return;
      }
      case MUX_WS_OPEN:
        handleWsOpen(frame.streamId, frame.open);
        return;
      case MUX_WS_TEXT: {
        const entry = wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        if (entry.opened && entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.send(frame.text, { binary: false });
        } else if (!entry.opened && entry.pending.length < MAX_PENDING_WS_FRAMES) {
          entry.pending.push({ kind: "text", text: frame.text });
        }
        return;
      }
      case MUX_WS_BINARY: {
        const entry = wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        if (entry.opened && entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.send(frame.data, { binary: true });
        } else if (!entry.opened && entry.pending.length < MAX_PENDING_WS_FRAMES) {
          entry.pending.push({ kind: "binary", data: frame.data });
        }
        return;
      }
      case MUX_WS_CLOSE: {
        const entry = wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        entry.closed = true;
        wsStreams.delete(frame.streamId);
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
        sendMux({ type: MUX_PONG, streamId: frame.streamId, payload: frame.payload });
        return;
      case MUX_PONG:
      case MUX_HTTP_RES_HEAD:
      case MUX_HTTP_RES_BODY:
      case MUX_HTTP_RES_END:
      case MUX_WS_OPEN_OK:
        return;
    }
  };

  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (closed) return;
    if (!isBinary) {
      try {
        const parsed = JSON.parse(rawDataToBuffer(data).toString("utf8")) as {
          type?: unknown;
          retryAfterMs?: unknown;
        };
        if (parsed?.type === "drain") {
          const retryAfterMs =
            typeof parsed.retryAfterMs === "number" && Number.isFinite(parsed.retryAfterMs)
              ? parsed.retryAfterMs
              : 1000;
          options.onDrain?.(retryAfterMs);
          return;
        }
      } catch {
        // Non-control text frame on binary paired socket.
      }
      teardown(4400, "unexpected text frame");
      return;
    }

    let frame: MuxFrame;
    try {
      frame = cipher.decryptMuxFrame(rawDataToBuffer(data));
    } catch (error) {
      const code = error instanceof RelayV2CryptoError && error.code === "auth" ? 4401 : 4400;
      teardown(code, error instanceof Error ? error.message.slice(0, 120) : "decrypt error");
      return;
    }
    handleMuxFrame(frame);
  });

  ws.once("close", () => teardown());
  ws.on("error", () => teardown());

  return {
    authToken,
    activeStreamCount: activeCount,
    close: (code?: number, reason?: string) => teardown(code, reason),
  };
}
