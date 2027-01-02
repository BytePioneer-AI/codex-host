import {
  Agent as HttpAgent,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { WebSocket, type RawData } from "ws";
import {
  createResumeOk,
  createResumeReject,
  decodeAccountPairPacket,
  decodePingAckPayload,
  decodePongAckPayload,
  encodeAccountPairPacket,
  encodePongAckPayload,
  isValidHttpToken,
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
  PACKET_ACCOUNT_PAIR_ERROR,
  PACKET_ACCOUNT_PAIR_HELLO,
  PACKET_ACCOUNT_PAIR_OK,
  RELAY_V2_REPLAY_RING_BYTES,
  RELAY_V2_RESUME_GRACE_MS,
  type RelayV2Cipher,
  RelayV2CryptoError,
  RelayV2ReplayRing,
  sanitizeHttpHeaderValue,
  truncateWsCloseReason,
  verifyResumeHelloProof,
  type MuxFrame,
  type MuxHeaders,
  type ResumeRejectReason,
} from "./crypto.ts";
import type { AccountConnectPairHandler } from "../account-connect-pair.ts";
import {
  acceptsGzipEncoding,
  encodeWsMuxFrames,
  splitMuxChunks,
  WsFragmentAssembler,
} from "./ws-fragments.ts";
import { RELAY_V2_BRIDGE_HEADER, relayV2BridgeHeaderValue } from "../request-trust.ts";

const DEFAULT_MAX_CONCURRENT_STREAMS = 128;
const WS_HIGH_WATER_MARK = 2 * 1024 * 1024;
const WS_LOW_WATER_MARK = 512 * 1024;
const UPLOAD_HIGH_WATER_MARK = 1024 * 1024;
const UPLOAD_LOW_WATER_MARK = 256 * 1024;
const MAX_PENDING_WS_FRAMES = 64;
const HTTP_METHOD_PATTERN = /^[A-Z]{1,16}$/;
const ACK_BATCH_FRAMES = 16;
const ACK_BATCH_BYTES = 64 * 1024;
const ACK_COALESCE_MS = 250;

const loopbackHttpAgent = new HttpAgent({
  keepAlive: true,
  maxSockets: 64,
});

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
  RELAY_V2_BRIDGE_HEADER,
]);

export function stripPeerRequestHeader(key: string): boolean {
  return STRIPPED_REQUEST_HEADERS.has(key) || key.startsWith("x-forwarded-");
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function isSafeRelativeBridgePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > 8192) return false;
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (/[^\x21-\x7e]|[\\#]/u.test(path)) return false;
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

const LAN_PEER_HTTP = new Set([
  "manifest",
  "dirs",
  "workspaces",
  "uploads",
  "prompt",
  "file",
  "delegation",
  "terminals/rpc",
  "git/rpc",
  "workspace-files/rpc",
  "workspace-files/download",
  "workspace-files/search",
  "group-attachments/upload",
  "group-attachments/image",
  "group-attachments/download",
]);
const LAN_PEER_WS = new Set(["terminals/mux", "port-forward", "sidebar-browser"]);

/** Both ends apply the same route policy. Pairing, account and host management stay on Relay. */
export function isLanPeerPath(path: string, websocket = false): boolean {
  if (!isSafeRelativeBridgePath(path)) return false;
  const pathname = path.split("?", 1)[0]!;
  if (new URL(path, "http://127.0.0.1").pathname !== pathname) return false;
  if (!websocket && pathname.startsWith("/api/ch/v1/")) return true;
  const prefix = "/api/peer/v1/";
  return (
    pathname.startsWith(prefix) &&
    (websocket ? LAN_PEER_WS : LAN_PEER_HTTP).has(pathname.slice(prefix.length))
  );
}

function sanitizeRequestHeaders(
  incoming: MuxHeaders,
  authToken: string,
  hasBody: boolean,
  lanPeer = false,
): Record<string, string | string[]> {
  const extraHopByHop = connectionHeaderTokens(incoming);
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    const key = rawKey.toLowerCase();
    if (!isValidHttpToken(key)) continue;
    if (stripPeerRequestHeader(key) || extraHopByHop.has(key)) {
      continue;
    }
    if (key === "content-length") {
      if (!hasBody) continue;
      const rawLength = Array.isArray(value) ? value[0] : value;
      if (typeof rawLength !== "string" || !/^\d+$/u.test(rawLength.trim())) continue;
      out[key] = rawLength.trim();
      continue;
    }
    const sanitized = sanitizeHttpHeaderValue(value);
    if (sanitized === undefined) continue;
    out[key] = sanitized;
  }
  out.authorization = `Bearer ${authToken}`;
  out["x-forwarded-proto"] = "https";
  if (!lanPeer) out[RELAY_V2_BRIDGE_HEADER] = relayV2BridgeHeaderValue();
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
  writeBackpressured: boolean;
  pendingBodyChunks: Buffer[];
  pendingBodyBytes: number;
  pendingEnd: boolean;
}

interface ActiveWsStream {
  ws: WebSocket;
  opened: boolean;
  closed: boolean;
  compressOutboundText: boolean;
  pending: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Buffer }>;
  rxAssembler: WsFragmentAssembler;
}

export interface RelayV2BridgeOptions {
  lanPeer?: boolean;
  ws: WebSocket;
  cipher: RelayV2Cipher;
  localPort: () => number | undefined;
  authToken: string;
  tunnelSessionId?: string | undefined;
  resumeKey?: Buffer | undefined;
  resumeGraceMs?: number | undefined;
  replayRingMaxBytes?: number | undefined;
  maxConcurrentStreams?: number | undefined;
  onDrain?: ((retryAfterMs: number) => void) | undefined;
  onDetach?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}

export type RelayV2BridgeResumeResult =
  | { ok: true; hostLastRecvSeq: bigint; replayedCount: number }
  | { ok: false; reason: ResumeRejectReason; resumeRejectFrame: Buffer };

export interface RelayV2BridgeHandle {
  readonly authToken: string;
  readonly tunnelSessionId?: string | undefined;
  readonly isDetached: boolean;
  readonly detachedAt: number;
  activeStreamCount(): number;
  tryResume(options: {
    ws: WebSocket;
    lastRecvSeq: bigint;
    clientNonce: Buffer;
    proof: Buffer;
  }): RelayV2BridgeResumeResult;
  close(code?: number, reason?: string): void;
}

/**
 * Bridges one authenticated Relay v2 E2EE WebSocket session to the local HTTP/WS server on
 * `127.0.0.1:<localPort>`, preserving local Bearer token authentication, loopback keep-alive
 * reuse, and 60-second E2EE session continuity across outer transport drops.
 */
export function attachRelayV2Bridge(options: RelayV2BridgeOptions): RelayV2BridgeHandle {
  const { cipher, authToken, tunnelSessionId, resumeKey } = options;
  const maxConcurrentStreams = options.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
  const resumeGraceMs = options.resumeGraceMs ?? RELAY_V2_RESUME_GRACE_MS;
  const replayRingMaxBytes = options.replayRingMaxBytes ?? RELAY_V2_REPLAY_RING_BYTES;
  const canResume = Boolean(tunnelSessionId && resumeKey && resumeGraceMs > 0);
  const outboundRing = new RelayV2ReplayRing(replayRingMaxBytes);
  const httpStreams = new Map<number, ActiveHttpStream>();
  const wsStreams = new Map<number, ActiveWsStream>();

  let currentWs: WebSocket | null = null;
  let detachCurrentListeners: (() => void) | undefined;
  let detached = false;
  let detachedAt = 0;
  let graceTimer: NodeJS.Timeout | undefined;
  let peerSupportsAck = false;
  let lastAckedRecvSeq = 0n;
  let unackedRecvFrames = 0;
  let unackedRecvBytes = 0;
  let ackTimer: NodeJS.Timeout | undefined;
  let closed = false;
  let drainWaiters: Array<() => void> = [];
  let uploadPausedWs: WebSocket | null = null;
  let totalPendingUploadBytes = 0;

  const activeCount = (): number => httpStreams.size + wsStreams.size;
  const currentLastRecvSeq = (): bigint => cipher.expectedRecvSequence - 1n;

  const updateUploadPause = (): void => {
    const targetWs = currentWs;
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
      uploadPausedWs = null;
      return;
    }
    if (uploadPausedWs !== targetWs && totalPendingUploadBytes >= UPLOAD_HIGH_WATER_MARK) {
      targetWs.pause();
      uploadPausedWs = targetWs;
    } else if (uploadPausedWs === targetWs && totalPendingUploadBytes <= UPLOAD_LOW_WATER_MARK) {
      targetWs.resume();
      uploadPausedWs = null;
    }
  };

  const clearPendingUpload = (entry: ActiveHttpStream): void => {
    if (entry.pendingBodyBytes > 0) {
      totalPendingUploadBytes = Math.max(0, totalPendingUploadBytes - entry.pendingBodyBytes);
      entry.pendingBodyBytes = 0;
    }
    entry.pendingBodyChunks = [];
    entry.writeBackpressured = false;
    entry.pendingEnd = false;
    updateUploadPause();
  };

  const flushHttpUpload = (entry: ActiveHttpStream): void => {
    if (entry.closed || closed || entry.req.destroyed || entry.req.writableEnded) {
      clearPendingUpload(entry);
      return;
    }
    entry.writeBackpressured = false;
    while (entry.pendingBodyChunks.length > 0) {
      const nextChunk = entry.pendingBodyChunks.shift()!;
      entry.pendingBodyBytes = Math.max(0, entry.pendingBodyBytes - nextChunk.length);
      totalPendingUploadBytes = Math.max(0, totalPendingUploadBytes - nextChunk.length);
      const ok = entry.req.write(nextChunk);
      if (!ok) {
        entry.writeBackpressured = true;
        entry.req.once("drain", () => flushHttpUpload(entry));
        updateUploadPause();
        return;
      }
    }
    if (entry.pendingEnd && !entry.ended) {
      entry.ended = true;
      entry.pendingEnd = false;
      if (!entry.req.destroyed && !entry.req.writableEnded) {
        entry.req.end();
      }
    }
    updateUploadPause();
  };

  const isBackpressured = (): boolean => {
    if (currentWs) {
      return currentWs.bufferedAmount > WS_HIGH_WATER_MARK;
    }
    if (canResume && replayRingMaxBytes > 0) {
      return outboundRing.bufferedBytes >= Math.floor(replayRingMaxBytes * 0.75);
    }
    return false;
  };

  const flushDrainWaiters = (): void => {
    if (currentWs && currentWs.bufferedAmount > WS_LOW_WATER_MARK) return;
    if (
      !currentWs &&
      canResume &&
      outboundRing.bufferedBytes >= Math.floor(replayRingMaxBytes * 0.5)
    ) {
      return;
    }
    const callbacks = drainWaiters;
    drainWaiters = [];
    for (const cb of callbacks) cb();
  };

  const clearAckTimer = (): void => {
    if (ackTimer !== undefined) {
      clearTimeout(ackTimer);
      ackTimer = undefined;
    }
  };

  const clearGraceTimer = (): void => {
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  };

  const sendMux = (frame: MuxFrame, onSent?: () => void): boolean => {
    if (closed) return false;
    const targetWs = currentWs;
    const isWsOpen = targetWs !== null && targetWs.readyState === WebSocket.OPEN;
    if (!isWsOpen && !canResume) return false;

    let seq: bigint;
    let encrypted: Buffer;
    try {
      const res = cipher.encryptMuxFrameWithSeq(frame);
      seq = res.seq;
      encrypted = res.packet;
    } catch {
      teardown(4400, "encryption error");
      return false;
    }
    if (canResume) {
      outboundRing.push(seq, encrypted);
    }
    if (!isWsOpen) {
      return true;
    }
    targetWs.send(encrypted, { binary: true }, (err) => {
      if (err) {
        handleTransportDrop(targetWs);
        return;
      }
      if (currentWs === targetWs) {
        flushDrainWaiters();
      }
      onSent?.();
    });
    return true;
  };

  const flushAck = (): void => {
    clearAckTimer();
    if (
      closed ||
      detached ||
      !currentWs ||
      currentWs.readyState !== WebSocket.OPEN ||
      !peerSupportsAck
    ) {
      return;
    }
    const seq = currentLastRecvSeq();
    if (seq <= lastAckedRecvSeq) {
      unackedRecvFrames = 0;
      unackedRecvBytes = 0;
      return;
    }
    lastAckedRecvSeq = seq;
    unackedRecvFrames = 0;
    unackedRecvBytes = 0;
    sendMux({ type: MUX_ACK, streamId: 0, lastRecvSeq: seq });
  };

  const scheduleAck = (frameBytes: number): void => {
    if (!peerSupportsAck || closed || detached) return;
    unackedRecvFrames += 1;
    unackedRecvBytes += frameBytes;
    if (unackedRecvFrames >= ACK_BATCH_FRAMES || unackedRecvBytes >= ACK_BATCH_BYTES) {
      flushAck();
      return;
    }
    if (ackTimer === undefined) {
      ackTimer = setTimeout(() => {
        ackTimer = undefined;
        flushAck();
      }, ACK_COALESCE_MS);
      ackTimer.unref();
    }
  };

  const sendStreamRst = (streamId: number, message: string): void => {
    sendMux({ type: MUX_STREAM_RST, streamId, message: message.slice(0, 256) });
  };

  const cleanupHttpStream = (streamId: number): void => {
    const entry = httpStreams.get(streamId);
    if (!entry) return;
    entry.closed = true;
    httpStreams.delete(streamId);
    clearPendingUpload(entry);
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
    clearGraceTimer();
    clearAckTimer();
    detachCurrentListeners?.();
    detachCurrentListeners = undefined;
    const wsToClose = currentWs;
    currentWs = null;
    uploadPausedWs = null;
    detached = false;
    detachedAt = 0;
    outboundRing.clear();
    for (const streamId of [...httpStreams.keys()]) cleanupHttpStream(streamId);
    for (const streamId of [...wsStreams.keys()]) cleanupWsStream(streamId);
    drainWaiters = [];
    if (
      wsToClose &&
      (wsToClose.readyState === WebSocket.OPEN || wsToClose.readyState === WebSocket.CONNECTING)
    ) {
      try {
        if (closeCode !== undefined) wsToClose.close(closeCode, closeReason ?? "");
        else wsToClose.close();
      } catch {
        wsToClose.terminate();
      }
    }
    options.onClose?.();
  };

  const handleTransportDrop = (targetWs: WebSocket, closeCode?: number): void => {
    if (closed || currentWs !== targetWs) return;
    detachCurrentListeners?.();
    detachCurrentListeners = undefined;
    currentWs = null;
    uploadPausedWs = null;
    clearAckTimer();

    if (!canResume || closeCode === 4401) {
      teardown(closeCode);
      return;
    }

    detached = true;
    detachedAt = Date.now();
    clearGraceTimer();
    graceTimer = setTimeout(() => {
      graceTimer = undefined;
      teardown(1000, "resume grace expired");
    }, resumeGraceMs);
    graceTimer.unref();
    options.onDetach?.();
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

    if (options.lanPeer && !isLanPeerPath(head.path))
      return sendStreamRst(streamId, "Unsupported LAN request");
    const headers = sanitizeRequestHeaders(head.headers, authToken, head.hasBody, options.lanPeer);
    let req: ClientRequest;
    try {
      req = httpRequest({
        host: "127.0.0.1",
        port,
        method,
        path: head.path,
        headers,
        agent: loopbackHttpAgent,
      });
    } catch (error) {
      sendStreamRst(streamId, error instanceof Error ? error.message : "invalid local request");
      return;
    }
    const entry: ActiveHttpStream = {
      req,
      ended: !head.hasBody,
      closed: false,
      writeBackpressured: false,
      pendingBodyChunks: [],
      pendingBodyBytes: 0,
      pendingEnd: false,
    };
    httpStreams.set(streamId, entry);

    req.on("error", (err) => {
      if (entry.closed || closed) return;
      entry.closed = true;
      httpStreams.delete(streamId);
      clearPendingUpload(entry);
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
        if (!paused && isBackpressured()) {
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
        clearPendingUpload(entry);
        if (!entry.ended && !entry.req.destroyed) {
          entry.req.destroy();
        }
        sendMux({ type: MUX_HTTP_RES_END, streamId });
      });

      res.on("error", (err) => {
        if (entry.closed || closed) return;
        entry.closed = true;
        httpStreams.delete(streamId);
        clearPendingUpload(entry);
        sendStreamRst(streamId, err.message || "local response failed");
      });

      res.on("aborted", () => {
        if (entry.closed || closed) return;
        entry.closed = true;
        httpStreams.delete(streamId);
        clearPendingUpload(entry);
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

    const protocols: string[] = [];
    const seenProtocols = new Set<string>();
    for (const protocol of open.protocols ?? []) {
      if (!isValidHttpToken(protocol) || seenProtocols.has(protocol)) continue;
      seenProtocols.add(protocol);
      protocols.push(protocol);
    }
    let localWs: WebSocket;
    try {
      localWs = new WebSocket(`ws://127.0.0.1:${String(port)}${open.path}`, protocols, {
        headers: sanitizeRequestHeaders({}, authToken, false, options.lanPeer),
        followRedirects: false,
        perMessageDeflate: false,
      });
    } catch (error) {
      sendMux({
        type: MUX_WS_CLOSE,
        streamId,
        code: 1008,
        reason: truncateWsCloseReason(
          error instanceof Error ? error.message : "invalid websocket request",
        ),
      });
      return;
    }
    const entry: ActiveWsStream = {
      ws: localWs,
      opened: false,
      closed: false,
      compressOutboundText: acceptsGzipEncoding(open.acceptEncoding),
      pending: [],
      rxAssembler: new WsFragmentAssembler(MUX_WS_MAX_MESSAGE_BYTES),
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
      if (buf.length > MUX_WS_MAX_MESSAGE_BYTES) {
        localWs.close(1009, "message too large");
        return;
      }
      for (const frame of encodeWsMuxFrames(streamId, buf, isBinary, {
        compressText: entry.compressOutboundText,
      })) {
        if (!sendMux(frame)) break;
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
        reason: truncateWsCloseReason(reason.toString("utf8")),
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
        reason: truncateWsCloseReason(err.message || "local websocket error"),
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
        if (!entry || entry.closed || entry.ended || entry.pendingEnd) return;
        if (frame.chunk.length === 0 || entry.req.destroyed || entry.req.writableEnded) return;
        if (entry.writeBackpressured) {
          entry.pendingBodyChunks.push(frame.chunk);
          entry.pendingBodyBytes += frame.chunk.length;
          totalPendingUploadBytes += frame.chunk.length;
          updateUploadPause();
          return;
        }
        const ok = entry.req.write(frame.chunk);
        if (!ok) {
          entry.writeBackpressured = true;
          entry.req.once("drain", () => flushHttpUpload(entry));
        }
        return;
      }
      case MUX_HTTP_REQ_END: {
        const entry = httpStreams.get(frame.streamId);
        if (!entry || entry.closed || entry.ended || entry.pendingEnd) return;
        if (entry.writeBackpressured || entry.pendingBodyChunks.length > 0) {
          entry.pendingEnd = true;
          return;
        }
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
        if (options.lanPeer && !isLanPeerPath(frame.open.path, true))
          return sendStreamRst(frame.streamId, "Unsupported LAN stream");
        handleWsOpen(frame.streamId, frame.open);
        return;
      case MUX_WS_TEXT_PART:
      case MUX_WS_TEXT:
      case MUX_WS_BINARY_PART:
      case MUX_WS_BINARY:
      case MUX_WS_TEXT_GZIP_PART:
      case MUX_WS_TEXT_GZIP: {
        const entry = wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        const assembled = entry.rxAssembler.push(frame);
        if (assembled.status === "incomplete") return;
        if (assembled.status === "error") {
          const reason = truncateWsCloseReason(assembled.reason);
          if (entry.opened && entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.close(assembled.closeCode, reason);
          } else {
            cleanupWsStream(frame.streamId);
            sendMux({
              type: MUX_WS_CLOSE,
              streamId: frame.streamId,
              code: isSendableWsCloseCode(assembled.closeCode) ? assembled.closeCode : 1002,
              reason,
            });
          }
          return;
        }
        if (assembled.kind === "text") {
          if (entry.opened && entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.send(assembled.text, { binary: false });
          } else if (!entry.opened && entry.pending.length < MAX_PENDING_WS_FRAMES) {
            entry.pending.push({ kind: "text", text: assembled.text });
          }
        } else {
          if (entry.opened && entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.send(assembled.data, { binary: true });
          } else if (!entry.opened && entry.pending.length < MAX_PENDING_WS_FRAMES) {
            entry.pending.push({ kind: "binary", data: assembled.data });
          }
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
            entry.ws.close(frame.code, truncateWsCloseReason(frame.reason));
          } else {
            entry.ws.close();
          }
        } else {
          entry.ws.terminate();
        }
        return;
      }
      case MUX_PING: {
        const pingAck = decodePingAckPayload(frame.payload);
        if (pingAck) {
          peerSupportsAck = true;
          outboundRing.ack(pingAck.lastRecvSeq);
          flushDrainWaiters();
          const recvSeq = currentLastRecvSeq();
          lastAckedRecvSeq = recvSeq;
          unackedRecvFrames = 0;
          unackedRecvBytes = 0;
          sendMux({
            type: MUX_PONG,
            streamId: frame.streamId,
            payload: encodePongAckPayload(recvSeq, pingAck.token),
          });
        } else {
          sendMux({ type: MUX_PONG, streamId: frame.streamId, payload: frame.payload });
        }
        return;
      }
      case MUX_PONG: {
        const pongAck = decodePongAckPayload(frame.payload);
        if (pongAck) {
          peerSupportsAck = true;
          outboundRing.ack(pongAck.lastRecvSeq);
          flushDrainWaiters();
        }
        return;
      }
      case MUX_ACK:
        peerSupportsAck = true;
        outboundRing.ack(frame.lastRecvSeq);
        flushDrainWaiters();
        return;
      case MUX_HTTP_RES_HEAD:
      case MUX_HTTP_RES_BODY:
      case MUX_HTTP_RES_END:
      case MUX_WS_OPEN_OK:
        return;
    }
  };

  const attachTransport = (targetWs: WebSocket): void => {
    detachCurrentListeners?.();
    currentWs = targetWs;
    uploadPausedWs = null;
    detached = false;
    detachedAt = 0;
    updateUploadPause();

    const onMessage = (data: RawData, isBinary: boolean): void => {
      if (closed || currentWs !== targetWs) return;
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

      const rawBuf = rawDataToBuffer(data);
      let frame: MuxFrame;
      try {
        frame = cipher.decryptMuxFrame(rawBuf);
      } catch (error) {
        const code = error instanceof RelayV2CryptoError && error.code === "auth" ? 4401 : 4400;
        teardown(
          code,
          truncateWsCloseReason(error instanceof Error ? error.message : "decrypt error"),
        );
        return;
      }
      try {
        handleMuxFrame(frame);
      } catch (error) {
        teardown(
          4400,
          truncateWsCloseReason(error instanceof Error ? error.message : "frame handler error"),
        );
        return;
      }
      if (frame.type !== MUX_ACK && frame.type !== MUX_PING && frame.type !== MUX_PONG) {
        scheduleAck(rawBuf.length);
      }
    };

    const onClose = (code: number): void => {
      handleTransportDrop(targetWs, code);
    };

    const onError = (): void => {
      handleTransportDrop(targetWs);
    };

    targetWs.on("message", onMessage);
    targetWs.once("close", onClose);
    targetWs.on("error", onError);
    detachCurrentListeners = () => {
      targetWs.off("message", onMessage);
      targetWs.off("close", onClose);
      targetWs.off("error", onError);
    };
  };

  attachTransport(options.ws);

  return {
    authToken,
    ...(tunnelSessionId !== undefined ? { tunnelSessionId } : {}),
    get isDetached(): boolean {
      return detached;
    },
    get detachedAt(): number {
      return detachedAt;
    },
    activeStreamCount: activeCount,
    tryResume(resumeOpts): RelayV2BridgeResumeResult {
      if (closed || !canResume || !tunnelSessionId || !resumeKey) {
        return { ok: false, reason: "expired", resumeRejectFrame: createResumeReject("expired") };
      }
      if (
        !verifyResumeHelloProof({
          resumeKey,
          tunnelSessionId,
          lastRecvSeq: resumeOpts.lastRecvSeq,
          clientNonce: resumeOpts.clientNonce,
          proof: resumeOpts.proof,
        })
      ) {
        return { ok: false, reason: "auth", resumeRejectFrame: createResumeReject("auth") };
      }
      if (detached && detachedAt > 0 && Date.now() - detachedAt > resumeGraceMs) {
        teardown(1000, "resume grace expired");
        return { ok: false, reason: "expired", resumeRejectFrame: createResumeReject("expired") };
      }

      const replay = outboundRing.getReplayFrames(resumeOpts.lastRecvSeq);
      if (!replay.ok) {
        teardown(1000, "replay ring overflow");
        return { ok: false, reason: "overflow", resumeRejectFrame: createResumeReject("overflow") };
      }

      clearGraceTimer();
      clearAckTimer();

      const oldWs = currentWs;
      detachCurrentListeners?.();
      detachCurrentListeners = undefined;
      currentWs = null;
      if (oldWs && oldWs !== resumeOpts.ws) {
        try {
          oldWs.terminate();
        } catch {
          // ignore stale socket teardown errors
        }
      }

      const hostLastRecvSeq = currentLastRecvSeq();
      peerSupportsAck = true;
      lastAckedRecvSeq = hostLastRecvSeq;
      unackedRecvFrames = 0;
      unackedRecvBytes = 0;

      const resumeOkFrame = createResumeOk({
        resumeKey,
        tunnelSessionId,
        clientLastRecvSeq: resumeOpts.lastRecvSeq,
        hostLastRecvSeq,
        clientNonce: resumeOpts.clientNonce,
      });

      const targetWs = resumeOpts.ws;
      attachTransport(targetWs);

      targetWs.send(resumeOkFrame, { binary: true }, (err) => {
        if (err) handleTransportDrop(targetWs);
      });
      for (const packet of replay.frames) {
        targetWs.send(packet, { binary: true }, (err) => {
          if (err) handleTransportDrop(targetWs);
        });
      }
      flushDrainWaiters();

      return { ok: true, hostLastRecvSeq, replayedCount: replay.frames.length };
    },
    close: (code?: number, reason?: string) => teardown(code, reason),
  };
}

/**
 * Handle a one-shot `0x07 PACKET_ACCOUNT_PAIR_HELLO` knock on a paired Relay v2 socket,
 * replying with `0x08` (OK) or `0x09` (Error) and closing gracefully.
 */
export async function handleRelayV2AccountPairHandshake(options: {
  ws: WebSocket;
  frame: Buffer;
  handleAccountPairHello?: AccountConnectPairHandler | undefined;
}): Promise<void> {
  const { ws, frame, handleAccountPairHello } = options;

  const sendReplyAndClose = (
    packetType: typeof PACKET_ACCOUNT_PAIR_OK | typeof PACKET_ACCOUNT_PAIR_ERROR,
    body: unknown,
  ): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    let encoded: Buffer;
    try {
      encoded = encodeAccountPairPacket(packetType, body);
    } catch {
      ws.close(1011, "account-pair-encode-error");
      return;
    }
    const closeTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, "account-pair-done");
    }, 1_000);
    closeTimer.unref();
    ws.send(encoded, { binary: true }, () => {
      clearTimeout(closeTimer);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "account-pair-done");
      }
    });
  };

  if (!handleAccountPairHello) {
    sendReplyAndClose(PACKET_ACCOUNT_PAIR_ERROR, {
      v: 1,
      ok: false,
      requestId: "",
      code: "unsupported",
      error: "Same-account direct connect is not available on this host",
    });
    return;
  }

  let parsedPayload: unknown;
  try {
    const decoded = decodeAccountPairPacket(frame);
    if (decoded.type !== PACKET_ACCOUNT_PAIR_HELLO) {
      throw new RelayV2CryptoError("format", "Expected PACKET_ACCOUNT_PAIR_HELLO");
    }
    parsedPayload = decoded.payload;
  } catch {
    sendReplyAndClose(PACKET_ACCOUNT_PAIR_ERROR, {
      v: 1,
      ok: false,
      requestId: "",
      code: "invalid_request",
      error: "Invalid account pair frame",
    });
    return;
  }

  try {
    const outcome = await handleAccountPairHello(parsedPayload);
    sendReplyAndClose(
      outcome.response.ok ? PACKET_ACCOUNT_PAIR_OK : PACKET_ACCOUNT_PAIR_ERROR,
      outcome.response,
    );
  } catch (error) {
    sendReplyAndClose(PACKET_ACCOUNT_PAIR_ERROR, {
      v: 1,
      ok: false,
      requestId: "",
      code: "internal_error",
      error: error instanceof Error ? error.message : "Account pair handler failed",
    });
  }
}
