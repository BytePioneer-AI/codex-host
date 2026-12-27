/**
 * Relay v2 E2EE WebSocket Session & HTTP/WS Stream Multiplexer.
 *
 * Manages:
 *  - Connecting to `<relay>/v2/connect/<hostId>`
 *  - Waiting for `{"type":"paired"}`, completing 1-RTT E2EE handshake
 *  - Handling `4404` offline auto-reconnect, `4401` invalid key, and `drain` graceful reconnect
 *  - Multiplexing HTTP requests and WebSocket streams over encrypted binary frames
 */

import {
  MAX_HTTP_BODY_CHUNK,
  MAX_REPLAY_RING_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MUX_ACK,
  MUX_HTTP_REQ_BODY,
  MUX_HTTP_REQ_END,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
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
  RESUME_GRACE_MS,
  ReplayRingBuffer,
  concatBytes,
  createClientHandshake,
  createResumeHello,
  decodeAckPayload,
  decodeMuxFrame,
  decodePingAckPayload,
  decodePongAckPayload,
  encodeAckPayload,
  encodeMuxFrame,
  encodePingAckPayload,
  encodePongAckPayload,
  parseAndVerifyResumeOk,
  parseResumeReject,
  utf8Decode,
  utf8Encode,
} from "./crypto.js";

export const CLOSE_CODE_BAD_REQUEST = 4400;
export const CLOSE_CODE_UNAUTHORIZED = 4401;
export const CLOSE_CODE_FORBIDDEN = 4403;
export const CLOSE_CODE_OFFLINE = 4404;
export const CLOSE_CODE_TIMEOUT = 4408;
export const CLOSE_CODE_REPLACED = 4409;
export const CLOSE_CODE_TOO_MANY = 4429;

export const RECONNECT_DELAYS_MS = [0, 500, 1500, 3000, 5000];
const HANDSHAKE_TIMEOUT_MS = 15000;
const MUX_ACK_BATCH_FRAMES = 16;
const MUX_ACK_BATCH_BYTES = 64 * 1024;
const MUX_ACK_COALESCE_MS = 250;
const PROBE_MIN_TIMEOUT_MS = 1200;
const PROBE_MAX_TIMEOUT_MS = 2500;
const UPLOAD_WS_BACKPRESSURE_BYTES = 1024 * 1024;
const UPLOAD_WS_BACKPRESSURE_POLL_MS = 16;

function isMonthlyQuota(reason) {
  return reason === "monthly_quota_draining" || reason === "monthly_quota_exceeded";
}

function supportsMuxGzipDecompress() {
  return typeof DecompressionStream === "function";
}

async function decompressWsGzipBounded(compressedBytes, maxBytes) {
  if (!supportsMuxGzipDecompress()) {
    throw new Error("DecompressionStream is unavailable for gzip WebSocket frame");
  }
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(compressedBytes);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const part =
        value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      total += part.byteLength;
      if (total > maxBytes) {
        const err = new Error("WebSocket message too large");
        err.code = "WS_MESSAGE_TOO_LARGE";
        try {
          await reader.cancel(err);
        } catch {
          // ignore
        }
        throw err;
      }
      chunks.push(part);
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 0 ? new Uint8Array(0) : concatBytes(...chunks);
}

function dispatchWsOrdered(wsStream, fn) {
  if (!wsStream._rxPending) {
    fn();
    return;
  }
  wsStream._rxChain = wsStream._rxChain.then(() => {
    fn();
  });
}

function normalizeBodyBytes(body) {
  if (body == null) return null;
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof body === "string") return utf8Encode(body);
  return new Uint8Array(body);
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

// A sibling relay can pair a socket without proving that the host is there.
// Keep this one-shot handshake independent of the original socket and its timers.
function authenticateRelayCandidate(ws, hostId, key, signal) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      ws.onmessage = ws.onerror = ws.onclose = null;
      resolve(result);
    };
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, HANDSHAKE_TIMEOUT_MS);
    ws.binaryType = "arraybuffer";
    ws.onmessage = ws.onerror = ws.onclose = cancel;
    signal?.addEventListener("abort", cancel, { once: true });
    createClientHandshake({ hostId, psk: key })
      .then((handshake) => {
        if (settled) return;
        ws.onmessage = ({ data }) => {
          // A draining sibling is shutting down. Keep the resumable tunnel
          // instead of handing it off or parsing a text notice as ServerHello.
          if (typeof data === "string") return cancel();
          ws.onmessage = cancel;
          handshake.finish(data).then(finish, cancel);
        };
        ws.send(handshake.clientHello);
      })
      .catch(cancel);
  });
}

/**
 * Convert an HTTP(S) or WS(S) relay base URL into the client connect WebSocket URL.
 */
export function buildRelayConnectWsUrl(relayUrl, hostId) {
  const parsed = new URL(relayUrl);
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error(`Unsupported relay URL protocol: ${parsed.protocol}`);
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/v2/connect/${encodeURIComponent(hostId)}`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/**
 * Convert an HTTP(S) or WS(S) relay base URL into the HTTP `/v2/info` discovery URL.
 */
export function buildRelayInfoUrl(relayUrl) {
  const parsed = new URL(relayUrl);
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  else if (parsed.protocol === "ws:") parsed.protocol = "http:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/v2/info`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/**
 * Convert an entry/origin URL into the HTTP `/v2/nodes.json` directory URL.
 */
export function buildRelayNodesUrl(entryUrl) {
  const parsed = new URL(entryUrl);
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  else if (parsed.protocol === "ws:") parsed.protocol = "http:";
  const basePath = parsed.pathname.replace(/\/index\.html$/iu, "").replace(/\/+$/, "");
  parsed.pathname = `${basePath}/v2/nodes.json`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export class RelayV2MuxSession {
  constructor({
    relayUrl,
    hostId,
    key,
    pin = "",
    WebSocketImpl = globalThis.WebSocket,
    onStateChange = () => {},
    onMeta = () => {},
    resumeGraceMs = RESUME_GRACE_MS,
    replayRingMaxBytes = MAX_REPLAY_RING_BYTES,
  }) {
    this.relayUrl = relayUrl;
    this.hostId = hostId;
    this.key = key;
    this.pin = pin;
    this._WebSocket = WebSocketImpl;
    this._onStateChange = onStateChange;
    this._onMeta = onMeta;
    this._resumeGraceMs = resumeGraceMs;

    this.state = "idle";
    this.meta = null;
    this.pairedCdnBaseUrl = "";
    this._ws = null;
    this._channel = null;
    this._resumeKey = null;
    this._tunnelSessionId = null;
    this._outboundRing = new ReplayRingBuffer(replayRingMaxBytes);
    this._transportReady = false;
    this._disconnectedAt = 0;
    this._closedByUser = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._handshakeTimer = null;
    this._graceTimer = null;
    this._ackTimer = null;
    this._lastSentAckSeq = 0n;
    this._unackedRecvFrames = 0;
    this._unackedRecvBytes = 0;
    this._ewmaRttMs = 150;
    this._activeProbe = null;
    this._nextStreamId = 1;
    this._httpStreams = new Map();
    this._wsStreams = new Map();
    this._sendChain = Promise.resolve();
    this._recvChain = Promise.resolve();
    this._readyWaiters = [];
  }

  start({ prePairedWs = null, pairedCdnBaseUrl = "" } = {}) {
    this._closedByUser = false;
    this._clearTimers();
    this._openSocket({ prePairedWs, pairedCdnBaseUrl });
  }

  retryNow() {
    if (this._closedByUser) return;
    this._reconnectAttempt = 0;
    this._clearTimers();
    const preserve = this._hasResumableSession();
    if (preserve && !this._disconnectedAt) {
      this._armGraceTimer();
    }
    this._teardownSocket({ preserveSession: preserve });
    if (!preserve) {
      this._failAllStreams(new Error("Reconnecting tunnel"));
    }
    this._openSocket();
  }

  /**
   * Switch an active session to another Relay v2 node URL (used by multi-node failover
   * when the host has migrated to a sibling node without requiring a new QR scan).
   * When `prePairedWs` is supplied, reuses the already-paired socket directly for the E2EE
   * handshake without closing and re-dialing. A resumable tunnel keeps retrying
   * until the candidate authenticates. onSwitch runs only at the handoff.
   */
  async switchRelayUrl(
    nextRelayUrl,
    {
      prePairedWs = null,
      pairedCdnBaseUrl = "",
      WebSocketImpl = null,
      pin = undefined,
      signal,
      onSwitch,
    } = {},
  ) {
    const discard = () => {
      try {
        prePairedWs?.close(1000, "cancelled");
      } catch {
        // The candidate may have already closed.
      }
    };
    if (this._closedByUser || signal?.aborted || !nextRelayUrl) return discard();
    if (
      nextRelayUrl === this.relayUrl &&
      !prePairedWs &&
      (!WebSocketImpl || WebSocketImpl === this._WebSocket) &&
      (pin === undefined || pin === this.pin)
    ) {
      return;
    }
    let authenticated = null;
    if (prePairedWs && this._hasResumableSession()) {
      const key = this.key;
      authenticated = await authenticateRelayCandidate(prePairedWs, this.hostId, key, signal);
      if (
        !authenticated ||
        prePairedWs.readyState !== 1 ||
        signal?.aborted ||
        this._closedByUser ||
        this.key !== key
      ) {
        return discard();
      }
    }

    onSwitch?.();
    this.relayUrl = nextRelayUrl;
    if (WebSocketImpl) this._WebSocket = WebSocketImpl;
    if (pin !== undefined) this.pin = pin;
    this._reconnectAttempt = 0;
    this._clearTimers();
    this._teardownSocket({ preserveSession: false });
    this._failAllStreams(new Error("Switching relay node"));
    this._openSocket({ prePairedWs, pairedCdnBaseUrl, authenticated });
  }

  /**
   * Actively probe tunnel liveness on foreground wakeup (`visibilitychange`, `pageshow`, `online`)
   * using a piggybacked `MUX_PING` with an adaptive short timeout. If half-open / unresponsive,
   * immediately tears down the stale outer socket and initiates a 0 ms `ResumeHello` reconnect.
   */
  probeLiveness({ timeoutMs } = {}) {
    if (this._closedByUser) return Promise.resolve(false);
    if (this.state === "reconnecting" || this.state === "offline" || this.state === "draining") {
      this.retryNow();
      return Promise.resolve(false);
    }
    if (
      this.state !== "ready" ||
      !this._transportReady ||
      !this._ws ||
      this._ws.readyState !== 1 ||
      !this._channel
    ) {
      return Promise.resolve(false);
    }
    if (this._activeProbe) {
      return this._activeProbe.promise;
    }

    const probeWs = this._ws;
    const probeTimeoutMs =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? timeoutMs
        : Math.max(
            PROBE_MIN_TIMEOUT_MS,
            Math.min(PROBE_MAX_TIMEOUT_MS, Math.round(3 * this._ewmaRttMs)),
          );
    const token = new Uint8Array(8);
    globalThis.crypto.getRandomValues(token);
    const tokenHex = bytesToHex(token);
    const sentAt = Date.now();

    let resolveProbe;
    const promise = new Promise((resolve) => {
      resolveProbe = resolve;
    });

    const timer = setTimeout(() => {
      if (!this._activeProbe || this._activeProbe.tokenHex !== tokenHex) return;
      this._activeProbe = null;
      resolveProbe(false);
      if (this._closedByUser || this._ws !== probeWs) return;
      const preserve = this._hasResumableSession();
      if (preserve) {
        this._armGraceTimer();
      }
      this._teardownSocket({ preserveSession: preserve });
      if (!preserve) {
        this._failAllStreams(new Error("Tunnel liveness probe timed out"));
      }
      this._reconnectAttempt = 0;
      this._openSocket();
    }, probeTimeoutMs);

    this._activeProbe = { tokenHex, sentAt, timer, promise, resolve: resolveProbe };

    const recvSeq = this._channel.lastRecvSeq;
    this._lastSentAckSeq = recvSeq;
    this._unackedRecvFrames = 0;
    this._unackedRecvBytes = 0;
    this._clearAckTimer();
    void this._sendMuxFrame(MUX_PING, 0, encodePingAckPayload(recvSeq, token)).catch(() => {
      if (this._activeProbe && this._activeProbe.tokenHex === tokenHex) {
        this._clearActiveProbe(false);
      }
    });
    return promise;
  }

  close() {
    this._closedByUser = true;
    this._clearTimers();
    this._clearActiveProbe(false);
    this._teardownSocket({ preserveSession: false });
    this._failAllStreams(new Error("Session closed"));
    this._rejectReadyWaiters(new Error("Session closed"));
    this._setState("closed");
  }

  waitUntilReady(timeoutMs = 20000) {
    if (this.state === "ready" && this._channel && this._transportReady) {
      return Promise.resolve(this.meta);
    }
    if (this._closedByUser) {
      return Promise.reject(new Error("Session closed"));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this._readyWaiters = this._readyWaiters.filter((w) => w !== entry);
          reject(new Error("Timed out waiting for E2EE session"));
        }, timeoutMs);
      }
      this._readyWaiters.push(entry);
    });
  }

  _hasResumableSession() {
    if (!this._tunnelSessionId || !this._resumeKey || !this._channel || this._resumeGraceMs <= 0) {
      return false;
    }
    if (this._disconnectedAt > 0 && Date.now() - this._disconnectedAt >= this._resumeGraceMs) {
      return false;
    }
    return true;
  }

  _clearGraceTimer() {
    if (this._graceTimer !== null) {
      clearTimeout(this._graceTimer);
      this._graceTimer = null;
    }
  }

  _clearAckTimer() {
    if (this._ackTimer !== null) {
      clearTimeout(this._ackTimer);
      this._ackTimer = null;
    }
  }

  _clearActiveProbe(result) {
    const probe = this._activeProbe;
    if (!probe) return;
    this._activeProbe = null;
    clearTimeout(probe.timer);
    probe.resolve(result);
  }

  _armGraceTimer() {
    if (!this._disconnectedAt) {
      this._disconnectedAt = Date.now();
    }
    if (this._graceTimer !== null) return;
    const remaining = Math.max(0, this._resumeGraceMs - (Date.now() - this._disconnectedAt));
    this._graceTimer = setTimeout(() => {
      this._graceTimer = null;
      if (!this._transportReady && !this._closedByUser) {
        this._clearResumeState();
        this._failAllStreams(new Error("E2EE session resume grace window expired"));
      }
    }, remaining);
  }

  _clearResumeState() {
    this._clearGraceTimer();
    this._clearAckTimer();
    this._tunnelSessionId = null;
    this._resumeKey = null;
    this._channel = null;
    this._transportReady = false;
    this._disconnectedAt = 0;
    this._lastSentAckSeq = 0n;
    this._unackedRecvFrames = 0;
    this._unackedRecvBytes = 0;
    this._outboundRing.clear();
  }

  _flushAck() {
    this._clearAckTimer();
    if (!this._tunnelSessionId || !this._channel || !this._transportReady) return;
    const seq = this._channel.lastRecvSeq;
    if (seq <= this._lastSentAckSeq) {
      this._unackedRecvFrames = 0;
      this._unackedRecvBytes = 0;
      return;
    }
    this._lastSentAckSeq = seq;
    this._unackedRecvFrames = 0;
    this._unackedRecvBytes = 0;
    void this._sendMuxFrame(MUX_ACK, 0, encodeAckPayload(seq)).catch(() => {});
  }

  _scheduleAck(frameBytes) {
    if (!this._tunnelSessionId || !this._transportReady) return;
    this._unackedRecvFrames += 1;
    this._unackedRecvBytes += frameBytes;
    if (
      this._unackedRecvFrames >= MUX_ACK_BATCH_FRAMES ||
      this._unackedRecvBytes >= MUX_ACK_BATCH_BYTES
    ) {
      this._flushAck();
      return;
    }
    if (this._ackTimer === null) {
      this._ackTimer = setTimeout(() => {
        this._ackTimer = null;
        this._flushAck();
      }, MUX_ACK_COALESCE_MS);
    }
  }

  _setState(state, detail = {}) {
    this.state = state;
    this._onStateChange({ state, ...detail });
  }

  _clearTimers() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._handshakeTimer !== null) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    this._clearAckTimer();
  }

  _teardownSocket({ preserveSession = false } = {}) {
    const ws = this._ws;
    this._ws = null;
    this._transportReady = false;
    this._clearAckTimer();
    this._clearActiveProbe(false);
    if (preserveSession && this._channel) {
      this._channel.resetSeenToCommitted();
    } else {
      this._clearResumeState();
    }
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(1000, "reconnect");
        }
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
    }
  }

  _resolveReadyWaiters(meta) {
    const waiters = this._readyWaiters.splice(0);
    for (const w of waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.resolve(meta);
    }
  }

  _rejectReadyWaiters(err) {
    const waiters = this._readyWaiters.splice(0);
    for (const w of waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(err);
    }
  }

  _activateHandshake({ meta, channel, resumeKey }) {
    this._clearGraceTimer();
    this._channel = channel;
    this._resumeKey = resumeKey;
    this._tunnelSessionId =
      typeof meta?.tunnelSessionId === "string" && meta.tunnelSessionId.length > 0
        ? meta.tunnelSessionId
        : null;
    this._outboundRing.clear();
    this._disconnectedAt = 0;
    this._lastSentAckSeq = 0n;
    this._unackedRecvFrames = 0;
    this._unackedRecvBytes = 0;
    this._transportReady = true;
    this.meta = meta;
    this._reconnectAttempt = 0;
    this._onMeta(meta);
    this._setState("ready", {
      meta,
      pairedCdnBaseUrl: this.pairedCdnBaseUrl,
      resumed: false,
    });
    this._resolveReadyWaiters(meta);
  }

  _openSocket({ prePairedWs = null, pairedCdnBaseUrl = "", authenticated = null } = {}) {
    const preserveSession = !prePairedWs && this._hasResumableSession();
    this._teardownSocket({ preserveSession });
    let ws;
    if (prePairedWs) {
      ws = prePairedWs;
      ws.binaryType = "arraybuffer";
      this._ws = ws;
      this.pairedCdnBaseUrl = typeof pairedCdnBaseUrl === "string" ? pairedCdnBaseUrl.trim() : "";
    } else {
      let wsUrl;
      try {
        wsUrl = buildRelayConnectWsUrl(this.relayUrl, this.hostId);
      } catch (err) {
        this._setState("error", { reason: "invalid-url", message: err.message });
        return;
      }
      this._setState("connecting", { attempt: this._reconnectAttempt, resuming: preserveSession });
      this.pairedCdnBaseUrl = "";
      ws = new this._WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      this._ws = ws;
    }

    let phase = prePairedWs ? "handshaking" : "pairing"; // pairing -> resuming | handshaking -> ready
    let opened = Boolean(prePairedWs);
    let finishHandshake = null;
    let pendingResume = null;
    let drainDelayMs = null;
    let timeoutFailover = null;
    let pendingSequentialFrames = 0;

    const handleRecvError = (err) => {
      if (this._ws !== ws) return;
      if (err && err.code === "AUTH_FAILED") {
        this._clearResumeState();
        this._setState("auth-error", { message: err.message });
        this._rejectReadyWaiters(err);
        try {
          ws.close(CLOSE_CODE_UNAUTHORIZED, "auth failed");
        } catch {
          // ignore
        }
        return;
      }
      this._clearResumeState();
      this._failAllStreams(err);
      try {
        ws.close(CLOSE_CODE_BAD_REQUEST, "protocol error");
      } catch {
        // ignore
      }
    };

    const armHandshakeTimeout = () => {
      if (this._handshakeTimer) clearTimeout(this._handshakeTimer);
      // An upgraded retry can still deliver the original relay's policy close. In particular,
      // closing an iOS socket locally loses that verdict. Keep this single socket readable
      // until the existing resume deadline; pairing or a new hello must not extend it.
      const timeoutMs =
        opened && preserveSession && this._disconnectedAt > 0
          ? Math.max(0, this._resumeGraceMs - (Date.now() - this._disconnectedAt))
          : HANDSHAKE_TIMEOUT_MS;
      this._handshakeTimer = setTimeout(() => {
        if (this._ws === ws && phase !== "ready") {
          const reason = "handshake timeout";
          try {
            ws.close(CLOSE_CODE_TIMEOUT, reason);
          } catch {
            // The transport may already be gone.
          }
          if (this._ws !== ws) return; // close() already delivered the real event.
          // A stalled socket may never report close. A late refusal can still veto
          // this discovery, but must never close a newer socket or reset its timers.
          timeoutFailover = new AbortController();
          handleSocketClose({ code: CLOSE_CODE_TIMEOUT, reason });
        }
      }, timeoutMs);
    };

    const startFullHandshake = () => {
      phase = "handshaking";
      pendingResume = null;
      armHandshakeTimeout();
      createClientHandshake({ hostId: this.hostId, psk: this.key })
        .then(({ clientHello, finish }) => {
          if (this._ws !== ws) return;
          finishHandshake = finish;
          ws.send(clientHello);
        })
        .catch((err) => {
          if (this._ws !== ws) return;
          this._clearResumeState();
          this._setState("auth-error", { message: err.message });
          this._rejectReadyWaiters(err);
          ws.close(CLOSE_CODE_UNAUTHORIZED, "handshake init failed");
        });
    };

    // Start handshake timeout immediately so hung TCP/TLS dials also respect the budget.
    if (!authenticated) armHandshakeTimeout();

    ws.onopen = () => {
      if (this._ws !== ws) return;
      opened = true;
      armHandshakeTimeout();
    };

    ws.onmessage = (event) => {
      if (this._ws !== ws) return;
      const data = event.data;

      if (typeof data === "string") {
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (msg.type === "paired" && phase === "pairing") {
          const pairedCdnBaseUrl = typeof msg.cdnBaseUrl === "string" ? msg.cdnBaseUrl.trim() : "";
          this.pairedCdnBaseUrl = pairedCdnBaseUrl;
          const canResume = this._hasResumableSession() && this._disconnectedAt > 0;
          if (canResume) {
            phase = "resuming";
            this._setState("handshaking", { pairedCdnBaseUrl, resuming: true });
            armHandshakeTimeout();
            const resumeLastRecvSeq = this._channel.lastRecvSeq;
            const resumeSessionId = this._tunnelSessionId;
            const resumeKey = this._resumeKey;
            createResumeHello({
              resumeKey,
              tunnelSessionId: resumeSessionId,
              lastRecvSeq: resumeLastRecvSeq,
            })
              .then(({ frame, clientNonce }) => {
                if (this._ws !== ws || phase !== "resuming") return;
                pendingResume = {
                  tunnelSessionId: resumeSessionId,
                  resumeKey,
                  clientLastRecvSeq: resumeLastRecvSeq,
                  clientNonce,
                };
                ws.send(frame);
              })
              .catch(() => {
                if (this._ws !== ws) return;
                this._clearResumeState();
                this._failAllStreams(new Error("ResumeHello initialization failed"));
                startFullHandshake();
              });
          } else {
            this._setState("handshaking", { pairedCdnBaseUrl, resuming: false });
            startFullHandshake();
          }
          return;
        }
        if (msg.type === "drain") {
          drainDelayMs =
            typeof msg.retryAfterMs === "number" && msg.retryAfterMs >= 0 ? msg.retryAfterMs : 1000;
          this._setState("draining", { retryAfterMs: drainDelayMs });
          return;
        }
        return;
      }

      // Binary frame: extract raw bytes synchronously when available (ArrayBuffer / TypedArray).
      const rawBytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : null;

      // Fast path in steady state: validate monotonic seq and start AES-GCM decryption
      // immediately in parallel, awaiting results on `_recvChain` to preserve arrival order.
      if (
        phase === "ready" &&
        this._channel &&
        rawBytes !== null &&
        pendingSequentialFrames === 0
      ) {
        const channel = this._channel;
        const frameLen = rawBytes.byteLength;
        let decryptPromise;
        try {
          decryptPromise = channel.beginDecryptFrame(rawBytes, { deferCommit: true }).promise;
        } catch (err) {
          decryptPromise = Promise.reject(err);
        }
        // Prevent unhandled rejection if a later frame fails before earlier frames resolve.
        decryptPromise.catch(() => {});

        this._recvChain = this._recvChain
          .then(() => decryptPromise)
          .then(({ seq, plaintext }) => {
            if (this._ws !== ws || this._channel !== channel) return;
            channel.commitRecvSeq(seq);
            const muxFrame = decodeMuxFrame(plaintext);
            this._handleMuxFrame(muxFrame);
            if (
              this._tunnelSessionId &&
              muxFrame.type !== MUX_ACK &&
              muxFrame.type !== MUX_PING &&
              muxFrame.type !== MUX_PONG
            ) {
              this._scheduleAck(frameLen);
            }
          })
          .catch(handleRecvError);
        return;
      }

      // Fallback sequential path for handshake, ResumeOk/ResumeReject, Blob frames, or frames
      // arriving while a previous sequential frame is still draining.
      const bytesPromise =
        rawBytes !== null
          ? Promise.resolve(rawBytes)
          : typeof Blob !== "undefined" && data instanceof Blob
            ? data.arrayBuffer().then((buf) => new Uint8Array(buf))
            : Promise.reject(new Error("Unsupported WebSocket binary frame type"));

      pendingSequentialFrames += 1;
      let releasedSequential = false;
      const releaseSequential = () => {
        if (!releasedSequential) {
          releasedSequential = true;
          pendingSequentialFrames -= 1;
        }
      };

      this._recvChain = this._recvChain
        .then(() => bytesPromise)
        .then(async (bytes) => {
          if (this._ws !== ws) {
            releaseSequential();
            return;
          }
          if (phase === "resuming") {
            if (!pendingResume) {
              throw new Error("Received resume reply before ResumeHello finished");
            }
            if (bytes[0] === PACKET_RESUME_OK) {
              const { hostLastRecvSeq } = await parseAndVerifyResumeOk({
                frame: bytes,
                resumeKey: pendingResume.resumeKey,
                tunnelSessionId: pendingResume.tunnelSessionId,
                clientLastRecvSeq: pendingResume.clientLastRecvSeq,
                clientNonce: pendingResume.clientNonce,
              });
              releaseSequential();
              if (this._ws !== ws) return;
              if (this._handshakeTimer) {
                clearTimeout(this._handshakeTimer);
                this._handshakeTimer = null;
              }
              this._clearGraceTimer();
              this._disconnectedAt = 0;
              this._reconnectAttempt = 0;
              this._lastSentAckSeq = pendingResume.clientLastRecvSeq;
              this._unackedRecvFrames = 0;
              this._unackedRecvBytes = 0;
              phase = "ready";
              pendingResume = null;

              const resumeChannel = this._channel;
              let replayFailed = false;
              this._sendChain = this._sendChain
                .catch(() => {})
                .then(() => {
                  if (this._ws !== ws || this._channel !== resumeChannel || ws.readyState !== 1) {
                    return;
                  }
                  const replay = this._outboundRing.getReplayFrames(hostLastRecvSeq);
                  if (!replay.ok) {
                    replayFailed = true;
                    this._clearResumeState();
                    this._failAllStreams(new Error("Outbound replay buffer overflowed"));
                    try {
                      ws.close(1000, "replay overflow");
                    } catch {
                      // ignore
                    }
                    return;
                  }
                  for (const packet of replay.frames) {
                    ws.send(packet);
                  }
                  this._transportReady = true;
                });
              await this._sendChain;
              if (replayFailed || this._ws !== ws) return;

              this._setState("ready", {
                meta: this.meta,
                pairedCdnBaseUrl: this.pairedCdnBaseUrl,
                resumed: true,
              });
              this._resolveReadyWaiters(this.meta);
              return;
            }
            if (bytes[0] === PACKET_RESUME_REJECT) {
              const { reason } = parseResumeReject(bytes);
              releaseSequential();
              if (this._ws !== ws) return;
              this._clearResumeState();
              this._failAllStreams(new Error(`Session resume rejected (${reason})`));
              startFullHandshake();
              return;
            }
            throw new Error(`Unexpected packet 0x${bytes[0].toString(16)} during resume`);
          }
          if (phase === "handshaking") {
            if (!finishHandshake) {
              throw new Error("Received ServerHello before ClientHello finished");
            }
            const result = await finishHandshake(bytes);
            releaseSequential();
            if (this._ws !== ws) return;
            if (this._handshakeTimer) {
              clearTimeout(this._handshakeTimer);
              this._handshakeTimer = null;
            }
            phase = "ready";
            this._activateHandshake(result);
            return;
          }
          if (phase === "ready" && this._channel) {
            const channel = this._channel;
            const frameLen = bytes.byteLength;
            const { seq, promise } = channel.beginDecryptFrame(bytes, { deferCommit: true });
            releaseSequential();
            const { plaintext } = await promise;
            if (this._ws !== ws || this._channel !== channel) return;
            channel.commitRecvSeq(seq);
            const muxFrame = decodeMuxFrame(plaintext);
            this._handleMuxFrame(muxFrame);
            if (
              this._tunnelSessionId &&
              muxFrame.type !== MUX_ACK &&
              muxFrame.type !== MUX_PING &&
              muxFrame.type !== MUX_PONG
            ) {
              this._scheduleAck(frameLen);
            }
            return;
          }
          releaseSequential();
        })
        .catch((err) => {
          releaseSequential();
          handleRecvError(err);
        });
    };

    ws.onerror = () => {
      // Actual transition happens in onclose.
    };

    const handleSocketClose = (event) => {
      const closeReason = typeof event.reason === "string" ? event.reason.trim() : "";
      const lowerCloseReason = closeReason.toLowerCase();
      if (this._ws !== ws) {
        if (
          event.code === CLOSE_CODE_UNAUTHORIZED ||
          event.code === CLOSE_CODE_FORBIDDEN ||
          (event.code === CLOSE_CODE_TOO_MANY && !isMonthlyQuota(lowerCloseReason))
        ) {
          timeoutFailover?.abort();
        }
        return;
      }
      if (this._handshakeTimer) {
        clearTimeout(this._handshakeTimer);
        this._handshakeTimer = null;
      }
      this._clearAckTimer();
      this._clearActiveProbe(false);
      this._ws = null;
      this._transportReady = false;

      const isDailyQuotaExceeded =
        event.code === CLOSE_CODE_TOO_MANY && lowerCloseReason === "daily_quota_exceeded";
      const preserve =
        !this._closedByUser &&
        event.code !== CLOSE_CODE_UNAUTHORIZED &&
        event.code !== CLOSE_CODE_FORBIDDEN &&
        !isDailyQuotaExceeded &&
        this.state !== "auth-error" &&
        this._hasResumableSession() &&
        (phase === "ready" || this._disconnectedAt > 0);

      if (preserve) {
        this._channel.resetSeenToCommitted();
        this._armGraceTimer();
      } else {
        this._clearResumeState();
        this._failAllStreams(new Error(`Tunnel disconnected (code ${event.code})`));
      }

      if (this._closedByUser) return;

      if (event.code === CLOSE_CODE_UNAUTHORIZED || this.state === "auth-error") {
        const err = new Error("Access key rejected by host");
        err.code = "AUTH_FAILED";
        this._setState("auth-error", {
          code: event.code,
          closeReason,
          nodeFailoverEligible: false,
        });
        this._rejectReadyWaiters(err);
        return;
      }

      if (event.code === CLOSE_CODE_FORBIDDEN) {
        const err = new Error("Host disabled on relay");
        err.code = "HOST_DISABLED";
        this._setState("error", {
          reason: "disabled",
          closeReason: closeReason || "disabled",
          code: event.code,
          nodeFailoverEligible: false,
        });
        this._rejectReadyWaiters(err);
        return;
      }

      if (drainDelayMs !== null && event.code !== CLOSE_CODE_TOO_MANY) {
        const waitMs = Math.max(250, drainDelayMs);
        this._scheduleReconnect(waitMs, "draining", {
          code: event.code,
          closeReason,
          retryInMs: waitMs,
          nodeFailoverEligible: true,
          failoverSignal: timeoutFailover?.signal,
        });
        return;
      }

      const backoff =
        RECONNECT_DELAYS_MS[Math.min(this._reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
      this._reconnectAttempt += 1;

      if (event.code === CLOSE_CODE_OFFLINE) {
        const offlineWait = Math.max(backoff, 1500);
        this._scheduleReconnect(offlineWait, "offline", {
          code: event.code,
          closeReason,
          retryInMs: offlineWait,
          nodeFailoverEligible: true,
        });
        return;
      }
      if (event.code === CLOSE_CODE_TOO_MANY) {
        const isNodeMonthlyQuota = isMonthlyQuota(lowerCloseReason);
        const reason = isNodeMonthlyQuota
          ? lowerCloseReason
          : lowerCloseReason === "daily_quota_exceeded"
            ? "daily_quota_exceeded"
            : "too-many";
        if (reason === "daily_quota_exceeded") {
          const err = new Error("Daily relay quota exceeded");
          err.code = "DAILY_QUOTA_EXCEEDED";
          this._setState("error", {
            reason,
            closeReason,
            code: event.code,
            retryInMs: 0,
            nodeFailoverEligible: false,
          });
          this._rejectReadyWaiters(err);
          return;
        }
        const waitMs = Math.max(backoff, 4000);
        this._scheduleReconnect(waitMs, "error", {
          reason,
          closeReason,
          code: event.code,
          retryInMs: waitMs,
          nodeFailoverEligible: isNodeMonthlyQuota,
        });
        return;
      }
      const preUpgradeFailure = !opened;
      const handshakeTimedOut = phase !== "ready" && event.code === CLOSE_CODE_TIMEOUT;
      this._scheduleReconnect(backoff, "reconnecting", {
        code: event.code,
        reason: closeReason || "disconnected",
        closeReason,
        retryInMs: backoff,
        resumable: preserve,
        preUpgradeFailure,
        nodeFailoverEligible: !preserve || preUpgradeFailure || handshakeTimedOut,
        failoverSignal: timeoutFailover?.signal,
      });
    };
    ws.onclose = handleSocketClose;

    if (authenticated) {
      phase = "ready";
      this._activateHandshake(authenticated);
    } else if (prePairedWs) {
      this._setState("handshaking", {
        pairedCdnBaseUrl: this.pairedCdnBaseUrl,
        resuming: false,
      });
      startFullHandshake();
    }
  }

  _scheduleReconnect(delayMs, stateName, detail) {
    this._setState(stateName, detail);
    if (this._reconnectTimer !== null) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._closedByUser) {
        this._openSocket();
      }
    }, delayMs);
  }

  _allocStreamId() {
    const id = this._nextStreamId;
    this._nextStreamId = id >= 0xfffffffe ? 1 : id + 1;
    return id;
  }

  _sendMuxFrame(type, streamId, payload = null) {
    const plain = encodeMuxFrame(type, streamId, payload);
    const channel = this._channel;
    const canBuffer = this._hasResumableSession();
    if (!channel) {
      return Promise.reject(new Error("E2EE tunnel is not connected"));
    }
    if (!canBuffer && (!this._ws || this._ws.readyState !== 1 || !this._transportReady)) {
      return Promise.reject(new Error("E2EE tunnel is not connected"));
    }
    this._sendChain = this._sendChain
      .catch(() => {})
      .then(async () => {
        if (this._channel !== channel) {
          throw new Error("E2EE tunnel disconnected before frame send");
        }
        const liveWs = this._ws;
        const canSendNow = Boolean(liveWs && liveWs.readyState === 1 && this._transportReady);
        if (!canSendNow && !this._hasResumableSession()) {
          throw new Error("E2EE tunnel disconnected before frame send");
        }
        const { seq, frame } = await channel.encryptFrameWithSeq(plain);
        if (this._channel !== channel) {
          throw new Error("E2EE tunnel disconnected before frame send");
        }
        if (this._tunnelSessionId) {
          this._outboundRing.push(seq, frame);
        }
        const currentWs = this._ws;
        if (currentWs && currentWs.readyState === 1 && this._transportReady) {
          currentWs.send(frame);
        } else if (!this._hasResumableSession()) {
          throw new Error("E2EE tunnel disconnected before frame send");
        }
      });
    return this._sendChain;
  }

  _failAllStreams(err) {
    for (const [, stream] of this._httpStreams) {
      stream.fail(err);
    }
    this._httpStreams.clear();
    for (const [, wsStream] of this._wsStreams) {
      wsStream.onClose(1006, err.message || "Tunnel closed");
    }
    this._wsStreams.clear();
  }

  _handleMuxFrame({ type, streamId, payload }) {
    if (type === MUX_ACK) {
      try {
        const peerSeq = decodeAckPayload(payload);
        this._outboundRing.ack(peerSeq);
      } catch {
        // ignore malformed ACK payload
      }
      return;
    }
    if (type === MUX_PING) {
      const pingAck = decodePingAckPayload(payload);
      if (pingAck && this._channel) {
        this._outboundRing.ack(pingAck.lastRecvSeq);
        const recvSeq = this._channel.lastRecvSeq;
        this._lastSentAckSeq = recvSeq;
        this._unackedRecvFrames = 0;
        this._unackedRecvBytes = 0;
        this._clearAckTimer();
        void this._sendMuxFrame(
          MUX_PONG,
          streamId,
          encodePongAckPayload(recvSeq, pingAck.token),
        ).catch(() => {});
        return;
      }
      void this._sendMuxFrame(MUX_PONG, streamId, payload).catch(() => {});
      return;
    }
    if (type === MUX_PONG) {
      let tokenHex = "";
      const pongAck = decodePongAckPayload(payload);
      if (pongAck) {
        this._outboundRing.ack(pongAck.lastRecvSeq);
        tokenHex = bytesToHex(pongAck.token);
      } else {
        // Older hosts echo PGAK payloads verbatim in MUX_PONG.
        const echoedPing = decodePingAckPayload(payload);
        if (echoedPing) {
          tokenHex = bytesToHex(echoedPing.token);
        }
      }
      if (tokenHex && this._activeProbe && this._activeProbe.tokenHex === tokenHex) {
        const rttMs = Math.max(1, Date.now() - this._activeProbe.sentAt);
        this._ewmaRttMs = 0.7 * this._ewmaRttMs + 0.3 * rttMs;
        this._clearActiveProbe(true);
      }
      return;
    }

    if (type === MUX_HTTP_RES_HEAD || type === MUX_HTTP_RES_BODY || type === MUX_HTTP_RES_END) {
      const stream = this._httpStreams.get(streamId);
      if (!stream) return;
      if (type === MUX_HTTP_RES_HEAD) {
        let head;
        try {
          head = JSON.parse(utf8Decode(payload));
        } catch (err) {
          stream.fail(err);
          this._httpStreams.delete(streamId);
          return;
        }
        stream.onHead(head);
      } else if (type === MUX_HTTP_RES_BODY) {
        stream.onChunk(payload);
      } else if (type === MUX_HTTP_RES_END) {
        this._httpStreams.delete(streamId);
        stream.onEnd();
      }
      return;
    }

    if (type === MUX_STREAM_RST) {
      let message = "Stream reset by remote host";
      try {
        const parsed = JSON.parse(utf8Decode(payload));
        if (parsed && typeof parsed.message === "string") message = parsed.message;
      } catch {
        // use default message
      }
      const httpStream = this._httpStreams.get(streamId);
      if (httpStream) {
        this._httpStreams.delete(streamId);
        httpStream.fail(new Error(message));
      }
      const wsStream = this._wsStreams.get(streamId);
      if (wsStream) {
        this._wsStreams.delete(streamId);
        wsStream.onError(new Error(message));
        wsStream.onClose(1011, message);
      }
      return;
    }

    if (
      type === MUX_WS_OPEN_OK ||
      type === MUX_WS_TEXT ||
      type === MUX_WS_TEXT_PART ||
      type === MUX_WS_TEXT_GZIP ||
      type === MUX_WS_TEXT_GZIP_PART ||
      type === MUX_WS_BINARY ||
      type === MUX_WS_BINARY_PART ||
      type === MUX_WS_CLOSE
    ) {
      const wsStream = this._wsStreams.get(streamId);
      if (!wsStream) return;
      const resetWsFragments = () => {
        wsStream._rxTextParts = [];
        wsStream._rxTextBytes = 0;
        wsStream._rxBinaryParts = [];
        wsStream._rxBinaryBytes = 0;
        wsStream._rxGzipParts = [];
        wsStream._rxGzipBytes = 0;
      };
      const failWsTooLarge = () => {
        resetWsFragments();
        this._wsStreams.delete(streamId);
        dispatchWsOrdered(wsStream, () => {
          wsStream.onError(new Error("WebSocket message too large"));
          wsStream.onClose(1009, "message too large");
        });
      };

      if (type === MUX_WS_OPEN_OK) {
        let protocol = "";
        try {
          const parsed = JSON.parse(utf8Decode(payload));
          if (parsed && typeof parsed.protocol === "string") protocol = parsed.protocol;
        } catch {
          // ignore
        }
        wsStream.onOpen(protocol);
      } else if (type === MUX_WS_TEXT_PART) {
        if (!wsStream._rxTextParts) {
          wsStream._rxTextParts = [];
          wsStream._rxTextBytes = 0;
        }
        if (
          (wsStream._rxBinaryParts && wsStream._rxBinaryParts.length > 0) ||
          (wsStream._rxGzipParts && wsStream._rxGzipParts.length > 0) ||
          wsStream._rxTextBytes + payload.byteLength > MAX_WS_MESSAGE_BYTES
        ) {
          failWsTooLarge();
          return;
        }
        wsStream._rxTextParts.push(payload.slice());
        wsStream._rxTextBytes += payload.byteLength;
      } else if (type === MUX_WS_TEXT) {
        if (wsStream._rxTextParts && wsStream._rxTextParts.length > 0) {
          if (wsStream._rxTextBytes + payload.byteLength > MAX_WS_MESSAGE_BYTES) {
            failWsTooLarge();
            return;
          }
          wsStream._rxTextParts.push(payload.slice());
          const combined = concatBytes(...wsStream._rxTextParts);
          wsStream._rxTextParts = [];
          wsStream._rxTextBytes = 0;
          const text = utf8Decode(combined);
          dispatchWsOrdered(wsStream, () => wsStream.onMessage(text, false));
        } else {
          const text = utf8Decode(payload);
          dispatchWsOrdered(wsStream, () => wsStream.onMessage(text, false));
        }
      } else if (type === MUX_WS_TEXT_GZIP_PART) {
        if (!wsStream._rxGzipParts) {
          wsStream._rxGzipParts = [];
          wsStream._rxGzipBytes = 0;
        }
        if (
          (wsStream._rxTextParts && wsStream._rxTextParts.length > 0) ||
          (wsStream._rxBinaryParts && wsStream._rxBinaryParts.length > 0) ||
          wsStream._rxGzipBytes + payload.byteLength > MAX_WS_MESSAGE_BYTES
        ) {
          failWsTooLarge();
          return;
        }
        wsStream._rxGzipParts.push(payload.slice());
        wsStream._rxGzipBytes += payload.byteLength;
      } else if (type === MUX_WS_TEXT_GZIP) {
        let compressed;
        if (wsStream._rxGzipParts && wsStream._rxGzipParts.length > 0) {
          if (wsStream._rxGzipBytes + payload.byteLength > MAX_WS_MESSAGE_BYTES) {
            failWsTooLarge();
            return;
          }
          wsStream._rxGzipParts.push(payload.slice());
          compressed = concatBytes(...wsStream._rxGzipParts);
          wsStream._rxGzipParts = [];
          wsStream._rxGzipBytes = 0;
        } else {
          if (payload.byteLength > MAX_WS_MESSAGE_BYTES) {
            failWsTooLarge();
            return;
          }
          compressed = payload.slice();
        }
        if (!wsStream._rxChain) {
          wsStream._rxChain = Promise.resolve();
          wsStream._rxPending = 0;
        }
        const decompPromise = decompressWsGzipBounded(compressed, MAX_WS_MESSAGE_BYTES);
        decompPromise.catch(() => {});
        wsStream._rxPending += 1;
        wsStream._rxChain = wsStream._rxChain
          .then(() => decompPromise)
          .then((plainBytes) => {
            wsStream._rxPending -= 1;
            wsStream.onMessage(utf8Decode(plainBytes), false);
          })
          .catch((err) => {
            wsStream._rxPending -= 1;
            this._wsStreams.delete(streamId);
            const isTooLarge = err && err.code === "WS_MESSAGE_TOO_LARGE";
            wsStream.onError(err);
            wsStream.onClose(isTooLarge ? 1009 : 1007, err?.message || "Gzip decode failed");
          });
      } else if (type === MUX_WS_BINARY_PART) {
        if (!wsStream._rxBinaryParts) {
          wsStream._rxBinaryParts = [];
          wsStream._rxBinaryBytes = 0;
        }
        if (
          (wsStream._rxTextParts && wsStream._rxTextParts.length > 0) ||
          (wsStream._rxGzipParts && wsStream._rxGzipParts.length > 0) ||
          wsStream._rxBinaryBytes + payload.byteLength > MAX_WS_MESSAGE_BYTES
        ) {
          failWsTooLarge();
          return;
        }
        wsStream._rxBinaryParts.push(payload.slice());
        wsStream._rxBinaryBytes += payload.byteLength;
      } else if (type === MUX_WS_BINARY) {
        if (wsStream._rxBinaryParts && wsStream._rxBinaryParts.length > 0) {
          if (wsStream._rxBinaryBytes + payload.byteLength > MAX_WS_MESSAGE_BYTES) {
            failWsTooLarge();
            return;
          }
          wsStream._rxBinaryParts.push(payload.slice());
          const combined = concatBytes(...wsStream._rxBinaryParts);
          wsStream._rxBinaryParts = [];
          wsStream._rxBinaryBytes = 0;
          dispatchWsOrdered(wsStream, () => wsStream.onMessage(combined, true));
        } else {
          const copy = payload.slice();
          dispatchWsOrdered(wsStream, () => wsStream.onMessage(copy, true));
        }
      } else if (type === MUX_WS_CLOSE) {
        let code = 1000;
        let reason = "";
        try {
          const parsed = JSON.parse(utf8Decode(payload));
          if (parsed && typeof parsed.code === "number") code = parsed.code;
          if (parsed && typeof parsed.reason === "string") reason = parsed.reason;
        } catch {
          // ignore
        }
        this._wsStreams.delete(streamId);
        dispatchWsOrdered(wsStream, () => wsStream.onClose(code, reason));
      }
    }
  }

  /**
   * Open a streaming HTTP request over the E2EE Mux tunnel.
   * Delivers `onHead`, `onChunk`, `onEnd`, and `onError` incrementally so infinite
   * streams (SSE `text/event-stream`, NDJSON `application/x-ndjson`) work in real time.
   * Returns a `cancel()` function that aborts the remote stream with `MUX_STREAM_RST`.
   */
  openHttpStream({
    method = "GET",
    path = "/",
    headers = {},
    body = null,
    signal = null,
    onUploadProgress = null,
    onHead = () => {},
    onChunk = () => {},
    onEnd = () => {},
    onError = () => {},
  }) {
    let closed = false;
    let streamId = null;

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const fail = (err) => {
      if (closed) return;
      closed = true;
      if (streamId !== null) this._httpStreams.delete(streamId);
      cleanup();
      onError(err);
    };

    const cancel = () => {
      if (closed) return;
      closed = true;
      cleanup();
      if (streamId !== null) {
        const id = streamId;
        this._httpStreams.delete(id);
        void this._sendMuxFrame(MUX_STREAM_RST, id, { message: "aborted" }).catch(() => {});
      }
    };

    const onAbort = () => {
      cancel();
      onError(new DOMException("Aborted", "AbortError"));
    };

    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => onError(new DOMException("Aborted", "AbortError")));
        return cancel;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const bodyBytes = normalizeBodyBytes(body);
    const hasBody = bodyBytes !== null && bodyBytes.byteLength > 0;

    void this.waitUntilReady()
      .then(async () => {
        if (closed) return;
        streamId = this._allocStreamId();
        this._httpStreams.set(streamId, {
          onHead(head) {
            if (closed) return;
            const status = typeof head.status === "number" ? head.status : 200;
            const resHeaders = head.headers && typeof head.headers === "object" ? head.headers : {};
            onHead({ status, headers: resHeaders });
          },
          onChunk(chunk) {
            if (closed) return;
            onChunk(chunk.slice());
          },
          onEnd() {
            if (closed) return;
            closed = true;
            cleanup();
            onEnd();
          },
          fail,
        });

        await this._sendMuxFrame(MUX_HTTP_REQ_HEAD, streamId, {
          method,
          path,
          headers,
          hasBody,
        });
        if (hasBody) {
          const totalBytes = bodyBytes.byteLength;
          for (let offset = 0; offset < totalBytes; offset += MAX_HTTP_BODY_CHUNK) {
            if (closed) return;
            while (
              !closed &&
              this._ws &&
              this._ws.readyState === 1 &&
              typeof this._ws.bufferedAmount === "number" &&
              this._ws.bufferedAmount > UPLOAD_WS_BACKPRESSURE_BYTES
            ) {
              await new Promise((resolve) => setTimeout(resolve, UPLOAD_WS_BACKPRESSURE_POLL_MS));
            }
            if (closed) return;
            const end = Math.min(offset + MAX_HTTP_BODY_CHUNK, totalBytes);
            const slice = bodyBytes.subarray(offset, end);
            await this._sendMuxFrame(MUX_HTTP_REQ_BODY, streamId, slice);
            if (!closed && typeof onUploadProgress === "function") {
              try {
                onUploadProgress({ loaded: end, total: totalBytes });
              } catch {
                // ignore progress listener errors
              }
            }
          }
        }
        if (!closed) {
          await this._sendMuxFrame(MUX_HTTP_REQ_END, streamId);
        }
      })
      .catch((err) => {
        fail(err);
      });

    return cancel;
  }

  /**
   * Perform an HTTP request over the E2EE Mux tunnel.
   * Returns `{ status, headers, body: Uint8Array }`.
   */
  async fetchOverMux({ method = "GET", path = "/", headers = {}, body = null, signal = null }) {
    await this.waitUntilReady();
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const streamId = this._allocStreamId();
    const bodyBytes = normalizeBodyBytes(body);
    const hasBody = bodyBytes !== null && bodyBytes.byteLength > 0;

    return new Promise((resolve, reject) => {
      let settled = false;
      let status = 200;
      let resHeaders = {};
      const chunks = [];
      let totalLen = 0;

      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        this._httpStreams.delete(streamId);
        void this._sendMuxFrame(MUX_STREAM_RST, streamId, { message: "aborted" }).catch(() => {});
        fail(new DOMException("Aborted", "AbortError"));
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this._httpStreams.set(streamId, {
        onHead(head) {
          status = typeof head.status === "number" ? head.status : 200;
          resHeaders = head.headers && typeof head.headers === "object" ? head.headers : {};
        },
        onChunk(chunk) {
          const copy = chunk.slice();
          chunks.push(copy);
          totalLen += copy.byteLength;
        },
        onEnd() {
          if (settled) return;
          settled = true;
          cleanup();
          const merged = new Uint8Array(totalLen);
          let offset = 0;
          for (const part of chunks) {
            merged.set(part, offset);
            offset += part.byteLength;
          }
          resolve({ status, headers: resHeaders, body: merged });
        },
        fail,
      });

      const sendRequest = async () => {
        await this._sendMuxFrame(MUX_HTTP_REQ_HEAD, streamId, {
          method,
          path,
          headers,
          hasBody,
        });
        if (hasBody) {
          for (let offset = 0; offset < bodyBytes.byteLength; offset += MAX_HTTP_BODY_CHUNK) {
            const slice = bodyBytes.subarray(
              offset,
              Math.min(offset + MAX_HTTP_BODY_CHUNK, bodyBytes.byteLength),
            );
            await this._sendMuxFrame(MUX_HTTP_REQ_BODY, streamId, slice);
          }
        }
        await this._sendMuxFrame(MUX_HTTP_REQ_END, streamId);
      };

      sendRequest().catch((err) => {
        this._httpStreams.delete(streamId);
        fail(err);
      });
    });
  }

  /**
   * Open a multiplexed WebSocket stream over the E2EE tunnel.
   */
  openWebSocket({ path, protocols = [], onOpen, onMessage, onClose, onError }) {
    const streamId = this._allocStreamId();
    let closed = false;
    let closeQueued = false;
    // Serialize all outbound text/binary fragments and close on this stream so multi-part
    // messages cannot interleave across async AES-GCM encryption yields.
    let wsSendChain = Promise.resolve();
    const enqueueSend = (task) => {
      const next = wsSendChain.then(task, task);
      wsSendChain = next.catch(() => {});
      return next;
    };

    const handle = {
      streamId,
      sendText: (text) => {
        if (closed || closeQueued) return Promise.resolve();
        const encoded = utf8Encode(String(text));
        if (encoded.byteLength > MAX_WS_MESSAGE_BYTES) {
          return Promise.reject(new Error("WebSocket text message exceeds maximum size"));
        }
        return enqueueSend(async () => {
          if (closed) return;
          if (encoded.byteLength <= MAX_HTTP_BODY_CHUNK) {
            await this._sendMuxFrame(MUX_WS_TEXT, streamId, encoded);
            return;
          }
          let offset = 0;
          while (offset < encoded.byteLength) {
            if (closed) return;
            let end = Math.min(offset + MAX_HTTP_BODY_CHUNK, encoded.byteLength);
            if (end < encoded.byteLength) {
              while (end > offset && (encoded[end] & 0xc0) === 0x80) end -= 1;
              if (end === offset) end = Math.min(offset + MAX_HTTP_BODY_CHUNK, encoded.byteLength);
            }
            const isLast = end >= encoded.byteLength;
            await this._sendMuxFrame(
              isLast ? MUX_WS_TEXT : MUX_WS_TEXT_PART,
              streamId,
              encoded.subarray(offset, end),
            );
            offset = end;
          }
        });
      },
      sendBinary: (bytes) => {
        if (closed || closeQueued) return Promise.resolve();
        const raw =
          bytes instanceof Uint8Array
            ? bytes
            : bytes instanceof ArrayBuffer
              ? new Uint8Array(bytes)
              : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (raw.byteLength > MAX_WS_MESSAGE_BYTES) {
          return Promise.reject(new Error("WebSocket binary message exceeds maximum size"));
        }
        // Snapshot synchronously before queueing so caller buffer reuse cannot mutate fragments.
        const arr = raw.slice();
        return enqueueSend(async () => {
          if (closed) return;
          if (arr.byteLength <= MAX_HTTP_BODY_CHUNK) {
            await this._sendMuxFrame(MUX_WS_BINARY, streamId, arr);
            return;
          }
          for (let offset = 0; offset < arr.byteLength; offset += MAX_HTTP_BODY_CHUNK) {
            if (closed) return;
            const end = Math.min(offset + MAX_HTTP_BODY_CHUNK, arr.byteLength);
            const isLast = end >= arr.byteLength;
            await this._sendMuxFrame(
              isLast ? MUX_WS_BINARY : MUX_WS_BINARY_PART,
              streamId,
              arr.subarray(offset, end),
            );
          }
        });
      },
      close: (code = 1000, reason = "") => {
        if (closed || closeQueued) return;
        closeQueued = true;
        void enqueueSend(async () => {
          if (closed) return;
          closed = true;
          this._wsStreams.delete(streamId);
          await this._sendMuxFrame(MUX_WS_CLOSE, streamId, { code, reason });
        }).catch(() => {});
      },
    };

    this._wsStreams.set(streamId, {
      onOpen: (protocol) => {
        if (!closed && !closeQueued) onOpen?.(protocol);
      },
      onMessage: (data, isBinary) => {
        if (!closed && !closeQueued) onMessage?.(data, isBinary);
      },
      onError: (err) => {
        if (!closed && !closeQueued) onError?.(err);
      },
      onClose: (code, reason) => {
        if (closed) return;
        closed = true;
        onClose?.(code, reason);
      },
    });

    this.waitUntilReady()
      .then(() => {
        if (closed || closeQueued) return;
        const openPayload = {
          path,
          protocols: Array.isArray(protocols) ? protocols : protocols ? [protocols] : [],
        };
        if (supportsMuxGzipDecompress()) {
          openPayload.acceptEncoding = "gzip";
        }
        return this._sendMuxFrame(MUX_WS_OPEN, streamId, openPayload);
      })
      .catch((err) => {
        if (closed) return;
        closed = true;
        this._wsStreams.delete(streamId);
        onError?.(err);
        onClose?.(1006, err.message || "Failed to open tunnel WebSocket");
      });

    return handle;
  }
}
