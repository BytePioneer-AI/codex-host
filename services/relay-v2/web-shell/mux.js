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
  MUX_WS_CLOSE,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
  createClientHandshake,
  decodeMuxFrame,
  encodeMuxFrame,
  utf8Decode,
  utf8Encode,
} from "./crypto.js";

export const CLOSE_CODE_BAD_REQUEST = 4400;
export const CLOSE_CODE_UNAUTHORIZED = 4401;
export const CLOSE_CODE_OFFLINE = 4404;
export const CLOSE_CODE_TIMEOUT = 4408;
export const CLOSE_CODE_REPLACED = 4409;
export const CLOSE_CODE_TOO_MANY = 4429;

const RECONNECT_DELAYS_MS = [1500, 2500, 4000, 5000];
const HANDSHAKE_TIMEOUT_MS = 15000;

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

export class RelayV2MuxSession {
  constructor({
    relayUrl,
    hostId,
    key,
    pin = "",
    WebSocketImpl = globalThis.WebSocket,
    onStateChange = () => {},
    onMeta = () => {},
  }) {
    this.relayUrl = relayUrl;
    this.hostId = hostId;
    this.key = key;
    this.pin = pin;
    this._WebSocket = WebSocketImpl;
    this._onStateChange = onStateChange;
    this._onMeta = onMeta;

    this.state = "idle";
    this.meta = null;
    this.pairedCdnBaseUrl = "";
    this._ws = null;
    this._channel = null;
    this._closedByUser = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._handshakeTimer = null;
    this._nextStreamId = 1;
    this._httpStreams = new Map();
    this._wsStreams = new Map();
    this._sendChain = Promise.resolve();
    this._recvChain = Promise.resolve();
    this._readyWaiters = [];
  }

  start() {
    this._closedByUser = false;
    this._clearTimers();
    this._openSocket();
  }

  retryNow() {
    if (this._closedByUser) return;
    this._reconnectAttempt = 0;
    this._clearTimers();
    this._teardownSocket();
    this._openSocket();
  }

  close() {
    this._closedByUser = true;
    this._clearTimers();
    this._failAllStreams(new Error("Session closed"));
    this._rejectReadyWaiters(new Error("Session closed"));
    this._teardownSocket();
    this._setState("closed");
  }

  waitUntilReady(timeoutMs = 20000) {
    if (this.state === "ready" && this._channel) {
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
  }

  _teardownSocket() {
    const ws = this._ws;
    this._ws = null;
    this._channel = null;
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

  _openSocket() {
    this._teardownSocket();
    let wsUrl;
    try {
      wsUrl = buildRelayConnectWsUrl(this.relayUrl, this.hostId);
    } catch (err) {
      this._setState("error", { reason: "invalid-url", message: err.message });
      return;
    }

    this._setState("connecting", { attempt: this._reconnectAttempt });
    this.pairedCdnBaseUrl = "";
    const ws = new this._WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this._ws = ws;

    let phase = "pairing"; // pairing -> handshaking -> ready
    let finishHandshake = null;
    let drainDelayMs = null;
    let pendingSequentialFrames = 0;

    const handleRecvError = (err) => {
      if (this._ws !== ws) return;
      if (err && err.code === "AUTH_FAILED") {
        this._setState("auth-error", { message: err.message });
        this._rejectReadyWaiters(err);
        try {
          ws.close(CLOSE_CODE_UNAUTHORIZED, "auth failed");
        } catch {
          // ignore
        }
        return;
      }
      this._failAllStreams(err);
      try {
        ws.close(CLOSE_CODE_BAD_REQUEST, "protocol error");
      } catch {
        // ignore
      }
    };

    const armHandshakeTimeout = () => {
      if (this._handshakeTimer) clearTimeout(this._handshakeTimer);
      this._handshakeTimer = setTimeout(() => {
        if (this._ws === ws && phase !== "ready") {
          try {
            ws.close(CLOSE_CODE_TIMEOUT, "handshake timeout");
          } catch {
            // ignore
          }
        }
      }, HANDSHAKE_TIMEOUT_MS);
    };

    ws.onopen = () => {
      if (this._ws !== ws) return;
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
          phase = "handshaking";
          const pairedCdnBaseUrl = typeof msg.cdnBaseUrl === "string" ? msg.cdnBaseUrl.trim() : "";
          this.pairedCdnBaseUrl = pairedCdnBaseUrl;
          this._setState("handshaking", { pairedCdnBaseUrl });
          armHandshakeTimeout();
          createClientHandshake({ hostId: this.hostId, psk: this.key })
            .then(({ clientHello, finish }) => {
              if (this._ws !== ws) return;
              finishHandshake = finish;
              ws.send(clientHello);
            })
            .catch((err) => {
              if (this._ws !== ws) return;
              this._setState("auth-error", { message: err.message });
              this._rejectReadyWaiters(err);
              ws.close(CLOSE_CODE_UNAUTHORIZED, "handshake init failed");
            });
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
        let decryptPromise;
        try {
          decryptPromise = this._channel.beginDecryptFrame(rawBytes).promise;
        } catch (err) {
          decryptPromise = Promise.reject(err);
        }
        // Prevent unhandled rejection if a later frame fails before earlier frames resolve.
        decryptPromise.catch(() => {});

        this._recvChain = this._recvChain
          .then(() => decryptPromise)
          .then(({ plaintext }) => {
            if (this._ws !== ws) return;
            this._handleMuxFrame(decodeMuxFrame(plaintext));
          })
          .catch(handleRecvError);
        return;
      }

      // Fallback sequential path for ServerHello handshake, Blob frames, or frames arriving
      // while a previous sequential frame is still draining.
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
          if (phase === "handshaking") {
            if (!finishHandshake) {
              throw new Error("Received ServerHello before ClientHello finished");
            }
            const { meta, channel } = await finishHandshake(bytes);
            releaseSequential();
            if (this._ws !== ws) return;
            if (this._handshakeTimer) {
              clearTimeout(this._handshakeTimer);
              this._handshakeTimer = null;
            }
            phase = "ready";
            this._channel = channel;
            this.meta = meta;
            this._reconnectAttempt = 0;
            this._onMeta(meta);
            this._setState("ready", { meta, pairedCdnBaseUrl: this.pairedCdnBaseUrl });
            this._resolveReadyWaiters(meta);
            return;
          }
          if (phase === "ready" && this._channel) {
            const { promise } = this._channel.beginDecryptFrame(bytes);
            releaseSequential();
            const { plaintext } = await promise;
            if (this._ws !== ws) return;
            this._handleMuxFrame(decodeMuxFrame(plaintext));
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

    ws.onclose = (event) => {
      if (this._ws !== ws) return;
      if (this._handshakeTimer) {
        clearTimeout(this._handshakeTimer);
        this._handshakeTimer = null;
      }
      this._ws = null;
      this._channel = null;
      this._failAllStreams(new Error(`Tunnel disconnected (code ${event.code})`));

      if (this._closedByUser) return;

      if (event.code === CLOSE_CODE_UNAUTHORIZED || this.state === "auth-error") {
        const err = new Error("Access key rejected by host");
        err.code = "AUTH_FAILED";
        this._setState("auth-error", { code: event.code });
        this._rejectReadyWaiters(err);
        return;
      }

      if (drainDelayMs !== null) {
        const waitMs = Math.max(250, drainDelayMs);
        this._scheduleReconnect(waitMs, "draining", { code: event.code, retryInMs: waitMs });
        return;
      }

      const backoff =
        RECONNECT_DELAYS_MS[Math.min(this._reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
      this._reconnectAttempt += 1;

      if (event.code === CLOSE_CODE_OFFLINE) {
        this._scheduleReconnect(backoff, "offline", { code: event.code, retryInMs: backoff });
        return;
      }
      if (event.code === CLOSE_CODE_TOO_MANY) {
        this._scheduleReconnect(Math.max(backoff, 4000), "error", {
          reason: "too-many",
          code: event.code,
          retryInMs: Math.max(backoff, 4000),
        });
        return;
      }
      this._scheduleReconnect(backoff, "reconnecting", {
        code: event.code,
        reason: event.reason || "disconnected",
        retryInMs: backoff,
      });
    };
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
    const ws = this._ws;
    if (!channel || !ws || ws.readyState !== 1) {
      return Promise.reject(new Error("E2EE tunnel is not connected"));
    }
    this._sendChain = this._sendChain
      .catch(() => {})
      .then(async () => {
        if (this._channel !== channel || this._ws !== ws || ws.readyState !== 1) {
          throw new Error("E2EE tunnel disconnected before frame send");
        }
        const encrypted = await channel.encryptFrame(plain);
        ws.send(encrypted);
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
    if (type === MUX_PING) {
      void this._sendMuxFrame(MUX_PONG, streamId, payload).catch(() => {});
      return;
    }
    if (type === MUX_PONG) {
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
      type === MUX_WS_BINARY ||
      type === MUX_WS_CLOSE
    ) {
      const wsStream = this._wsStreams.get(streamId);
      if (!wsStream) return;
      if (type === MUX_WS_OPEN_OK) {
        let protocol = "";
        try {
          const parsed = JSON.parse(utf8Decode(payload));
          if (parsed && typeof parsed.protocol === "string") protocol = parsed.protocol;
        } catch {
          // ignore
        }
        wsStream.onOpen(protocol);
      } else if (type === MUX_WS_TEXT) {
        wsStream.onMessage(utf8Decode(payload), false);
      } else if (type === MUX_WS_BINARY) {
        wsStream.onMessage(payload.slice(), true);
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
        wsStream.onClose(code, reason);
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

    const bodyBytes =
      body == null
        ? null
        : body instanceof Uint8Array
          ? body
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : typeof body === "string"
              ? utf8Encode(body)
              : new Uint8Array(body);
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
          for (let offset = 0; offset < bodyBytes.byteLength; offset += MAX_HTTP_BODY_CHUNK) {
            if (closed) return;
            const slice = bodyBytes.subarray(
              offset,
              Math.min(offset + MAX_HTTP_BODY_CHUNK, bodyBytes.byteLength),
            );
            await this._sendMuxFrame(MUX_HTTP_REQ_BODY, streamId, slice);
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
    const bodyBytes =
      body == null
        ? null
        : body instanceof Uint8Array
          ? body
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : typeof body === "string"
              ? utf8Encode(body)
              : new Uint8Array(body);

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

    const handle = {
      streamId,
      sendText: (text) => {
        if (closed) return Promise.resolve();
        return this._sendMuxFrame(MUX_WS_TEXT, streamId, String(text));
      },
      sendBinary: (bytes) => {
        if (closed) return Promise.resolve();
        const arr =
          bytes instanceof Uint8Array
            ? bytes
            : bytes instanceof ArrayBuffer
              ? new Uint8Array(bytes)
              : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return this._sendMuxFrame(MUX_WS_BINARY, streamId, arr);
      },
      close: (code = 1000, reason = "") => {
        if (closed) return;
        closed = true;
        this._wsStreams.delete(streamId);
        void this._sendMuxFrame(MUX_WS_CLOSE, streamId, { code, reason }).catch(() => {});
      },
    };

    this._wsStreams.set(streamId, {
      onOpen: (protocol) => {
        if (!closed) onOpen?.(protocol);
      },
      onMessage: (data, isBinary) => {
        if (!closed) onMessage?.(data, isBinary);
      },
      onError: (err) => {
        if (!closed) onError?.(err);
      },
      onClose: (code, reason) => {
        if (closed) return;
        closed = true;
        onClose?.(code, reason);
      },
    });

    this.waitUntilReady()
      .then(() => {
        if (closed) return;
        return this._sendMuxFrame(MUX_WS_OPEN, streamId, {
          path,
          protocols: Array.isArray(protocols) ? protocols : protocols ? [protocols] : [],
        });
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
