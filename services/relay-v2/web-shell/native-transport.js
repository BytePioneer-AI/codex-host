/**
 * Thin adapter for the native mobile shell's `window.__codexhostNativeRelayTransport` (v1) bridge.
 *
 * Pure browsers see `getNativeRelayTransport() === null` and never activate this layer.
 * In iOS / Android native shells, this adapter:
 *  - Wraps `openWebSocket` + `subscribeWebSocket` into a standard `WebSocket`-compatible class
 *    with base64 binary frame conversion and SPKI `pin` forwarding.
 *  - Performs policy-compliant `bridge.fetchJson` calls (whitelisted headers only) so the native
 *    `RelayTransportPolicy` registers `/v2/nodes.json` entries before any node requests.
 *  - Strictly validates `pinnedNodes[]` entries (public bare IPv4/IPv6 + high port + 43-char pin).
 */

const PINNED_NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PINNED_SPKI_PIN_RE = /^[A-Za-z0-9_-]{43}$/;
const NATIVE_BUFFERED_PROBE_TIMEOUT_MS = 500;
const STD_BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const STD_BASE64_DECODE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < STD_BASE64_ALPHABET.length; i += 1) {
    table[STD_BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * Returns the active v1 native relay transport bridge if present and valid, or `null` in pure browsers.
 */
export function getNativeRelayTransport(win = globalThis) {
  const bridge = win && typeof win === "object" ? win.__codexhostNativeRelayTransport : null;
  if (!bridge || typeof bridge !== "object") return null;
  if (bridge.version !== 1 || bridge.supportsPinnedIp !== true) return null;
  if (
    typeof bridge.fetchJson !== "function" ||
    typeof bridge.openWebSocket !== "function" ||
    typeof bridge.sendWebSocketText !== "function" ||
    typeof bridge.sendWebSocketBinary !== "function" ||
    typeof bridge.closeWebSocket !== "function"
  ) {
    return null;
  }
  return bridge;
}

export function encodeNativeBridgeBase64(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(0);
  if (bytes.byteLength === 0) return "";
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += STD_BASE64_ALPHABET[b0 >>> 2];
    out += STD_BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)];
    out += has1 ? STD_BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)] : "=";
    out += has2 ? STD_BASE64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

export function decodeNativeBridgeBase64(raw) {
  if (typeof raw !== "string" || raw.length === 0) return new Uint8Array(0);
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  const padLen = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const effectiveLen = cleaned.length - padLen;
  const byteLen = Math.floor((effectiveLen * 3) / 4);
  const out = new Uint8Array(byteLen);
  let offset = 0;
  for (let i = 0; i < effectiveLen; i += 4) {
    const code0 = cleaned.charCodeAt(i);
    const code1 = cleaned.charCodeAt(i + 1);
    const c0 = code0 < 128 ? STD_BASE64_DECODE[code0] : -1;
    const c1 = code1 < 128 ? STD_BASE64_DECODE[code1] : -1;
    const has2 = i + 2 < effectiveLen;
    const has3 = i + 3 < effectiveLen;
    const code2 = has2 ? cleaned.charCodeAt(i + 2) : -1;
    const code3 = has3 ? cleaned.charCodeAt(i + 3) : -1;
    const c2 = has2 ? (code2 < 128 ? STD_BASE64_DECODE[code2] : -1) : -2;
    const c3 = has3 ? (code3 < 128 ? STD_BASE64_DECODE[code3] : -1) : -2;
    if (c0 < 0 || c1 < 0 || c2 === -1 || c3 === -1) {
      throw new Error("Invalid base64 payload from native relay bridge");
    }
    if (offset < byteLen) out[offset++] = (c0 << 2) | (c1 >>> 4);
    if (c2 >= 0 && offset < byteLen) out[offset++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    if (c3 >= 0 && offset < byteLen) out[offset++] = ((c2 & 0x03) << 6) | c3;
  }
  return out;
}

function parseIpv4Octets(ip) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return null;
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.join(".") !== ip) return null;
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}

function parseIpv6Groups(rawIp) {
  if (!rawIp || rawIp.includes("%")) return null;
  const halves = rawIp.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isValidPinnedNodeIp(rawIp) {
  if (!rawIp || typeof rawIp !== "string") return false;
  const ip = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
  const v4 = parseIpv4Octets(ip);
  if (v4) {
    const [a, b, c] = v4;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return false; // Link-local
    if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
    if (a === 192 && b === 0 && c === 0) return false; // IETF protocol
    if (a === 192 && ((b === 0 && c === 2) || (b === 88 && c === 99))) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a === 192 && b === 168) return false; // RFC1918
    if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
    return true;
  }
  if (ip.includes(":")) {
    const groups = parseIpv6Groups(ip);
    if (!groups || groups.length !== 8) return false;
    // Reject IPv4-mapped IPv6 (::ffff:0:0/96).
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      return false;
    }
    // Require IANA Global Unicast (2000::/3).
    // Exclude documentation, benchmark and 6to4 prefixes.
    if (groups[0] === 0x2001 && (groups[1] === 0xdb8 || (groups[1] === 2 && groups[2] === 0)))
      return false;
    if (groups[0] === 0x2002 || (groups[0] === 0x3fff && groups[1] < 0x1000)) return false;
    return (groups[0] & 0xe000) === 0x2000;
  }
  return false;
}

export function normalizePinnedCatalogNodeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  // Check the literal before URL canonicalizes numeric IPv4 aliases and dot segments.
  const literal = /^https:\/\/(\[[0-9a-f:.]+\]|[0-9.]+):[1-9]\d{3,4}\/*$/i.exec(rawUrl.trim());
  if (!literal || (!literal[1].startsWith("[") && !parseIpv4Octets(literal[1]))) return "";
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
    if (parsed.pathname.replace(/\/+$/, "") !== "") return "";
    if (!parsed.port || !/^\d+$/.test(parsed.port)) return "";
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 80 || port === 443) {
      return "";
    }
    if (!isValidPinnedNodeIp(parsed.hostname)) return "";
    return `https://${parsed.hostname}:${port}`;
  } catch {
    return "";
  }
}

export function parsePinnedNodesCatalog(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.pinnedNodes)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw.pinnedNodes) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
    if (!PINNED_NODE_ID_RE.test(id) || seen.has(id)) continue;
    const normalizedUrl = normalizePinnedCatalogNodeUrl(item.url);
    if (!normalizedUrl) continue;
    const pin = typeof item.pin === "string" ? item.pin.trim() : "";
    if (!PINNED_SPKI_PIN_RE.test(pin)) continue;
    const rawTier =
      typeof item.tier === "string" && item.tier.trim().length > 0
        ? item.tier.trim().toLowerCase()
        : "official";
    if (rawTier !== "official") continue;
    const healthy = typeof item.healthy === "boolean" ? item.healthy : true;
    const weight =
      typeof item.weight === "number" && Number.isFinite(item.weight) && item.weight >= 0
        ? Math.floor(item.weight)
        : 100;
    seen.add(id);
    out.push({
      id,
      url: normalizedUrl,
      pin,
      region: typeof item.region === "string" ? item.region.trim() : "",
      label: typeof item.label === "string" ? item.label.trim() : "",
      tier: "official",
      weight,
      healthy,
    });
  }
  return out;
}

function validateNativeTarget(url, protocol, pin) {
  const target = new URL(url);
  if (target.protocol !== protocol || target.username || target.password) {
    throw new Error("Native relay requires TLS without URL credentials");
  }
  if (pin && !PINNED_SPKI_PIN_RE.test(pin)) throw new Error("Invalid relay SPKI pin");
}

export async function fetchJsonViaNativeBridge(bridge, { url, pin = "", timeoutMs = 4000 }) {
  if (!bridge || !url) return { ok: false, status: 0, data: null };
  try {
    validateNativeTarget(url, "https:", pin);
    const req = {
      url,
      ...(pin ? { pin } : {}),
      timeoutMs,
      // Strictly send only whitelisted safe headers (never Authorization / Cookie).
      headers: { Accept: "application/json" },
    };
    const res = await bridge.fetchJson(req);
    const status = typeof res?.status === "number" ? res.status : 0;
    if (status < 200 || status >= 300 || typeof res?.bodyText !== "string") {
      return { ok: false, status, data: null };
    }
    return { ok: true, status, data: JSON.parse(res.bodyText) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function makeCloseEvent(code, reason, wasClean) {
  if (typeof CloseEvent === "function") {
    return new CloseEvent("close", { code, reason, wasClean });
  }
  const ev = new Event("close");
  ev.code = code;
  ev.reason = reason;
  ev.wasClean = wasClean;
  return ev;
}

/**
 * Wraps `window.__codexhostNativeRelayTransport` (v1) into a standard `WebSocket`-compatible
 * constructor suitable for `RelayV2MuxSession` and `probeHostOnCandidateNodes`.
 */
export function createNativeRelayWebSocketClass(bridge, { pin = "" } = {}) {
  const cleanPin = typeof pin === "string" ? pin.trim() : "";

  class NativeBridgeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url, protocols) {
      super();
      this._url = String(url);
      this._readyState = 0;
      this._sendQueue = [];
      this._queuedBytes = 0;
      this._inFlight = [];
      this._inFlightBytes = 0;
      this._nativeQueueBytes = 0;
      this._sentFrames = 0;
      this._lastProcessedFrames = 0;
      // Bridges like iOS and older mocks do not emit onBuffered; probe optimistically
      // and fall back after a short timeout so upload backpressure never deadlocks.
      this._bufferedMode = "unknown";
      this._bufferedProbeTimer = null;
      this._pendingClose = null;
      this._extensions = "";
      this._protocol = "";
      this._binaryType = "blob";
      this._onopen = null;
      this._onmessage = null;
      this._onerror = null;
      this._onclose = null;
      this._socketId = "";
      this._unsubscribe = null;

      const protoList = Array.isArray(protocols)
        ? protocols.map(String)
        : protocols
          ? [String(protocols)]
          : undefined;

      const handlers = {
        onOpen: (ev) => {
          if (this._readyState !== 0) return;
          this._protocol = typeof ev?.protocol === "string" ? ev.protocol : "";
          this._readyState = 1;
          this._emit("open", new Event("open"));
        },
        onMessage: (ev) => {
          if (this._readyState !== 1 || !ev) return;
          if (ev.kind === "text") {
            this._emit("message", new MessageEvent("message", { data: String(ev.data ?? "") }));
            return;
          }
          if (ev.kind === "binary") {
            let bytes;
            try {
              bytes = decodeNativeBridgeBase64(
                typeof ev.base64Data === "string" ? ev.base64Data : "",
              );
            } catch (err) {
              this._emitError(err?.message || "Invalid base64 binary frame");
              return;
            }
            let payload;
            if (this._binaryType === "arraybuffer") {
              payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            } else if (typeof Blob !== "undefined") {
              payload = new Blob([bytes]);
            } else {
              payload = bytes;
            }
            this._emit("message", new MessageEvent("message", { data: payload }));
          }
        },
        onError: (ev) => {
          this._emitError(typeof ev?.message === "string" ? ev.message : "Native WebSocket error");
        },
        onBuffered: (ev) => {
          if (this._readyState === 3 || !ev || typeof ev !== "object") return;
          this._clearBufferedProbeTimer();
          this._bufferedMode = "supported";
          const processed =
            typeof ev.processedFrames === "number" && Number.isFinite(ev.processedFrames)
              ? Math.max(0, Math.trunc(ev.processedFrames))
              : 0;
          while (this._inFlight.length > 0 && this._inFlight[0].seq <= processed) {
            this._inFlightBytes = Math.max(0, this._inFlightBytes - this._inFlight.shift().bytes);
          }
          if (processed >= this._lastProcessedFrames) {
            this._lastProcessedFrames = processed;
            if (typeof ev.queueSize === "number" && Number.isFinite(ev.queueSize)) {
              this._nativeQueueBytes = Math.max(0, Math.trunc(ev.queueSize));
            }
          }
        },
        onClose: (ev) => {
          if (this._readyState === 3) return;
          this._readyState = 3;
          this._resetSendState();
          this._cleanupSubscription();
          const code = typeof ev?.code === "number" ? ev.code : 1006;
          const reason = typeof ev?.reason === "string" ? ev.reason : "";
          const wasClean = typeof ev?.wasClean === "boolean" ? ev.wasClean : code === 1000;
          this._emit("close", makeCloseEvent(code, reason, wasClean));
        },
      };

      const req = {
        url: this._url,
        ...(cleanPin ? { pin: cleanPin } : {}),
        ...(protoList && protoList.length > 0 ? { protocols: protoList } : {}),
      };

      try {
        validateNativeTarget(this._url, "wss:", pin);
        if (typeof bridge.subscribeWebSocket === "function") {
          this._socketId = bridge.openWebSocket(req);
          this._unsubscribe = bridge.subscribeWebSocket(this._socketId, handlers);
        } else {
          this._socketId = bridge.openWebSocket(req, handlers);
        }
      } catch (err) {
        if (this._socketId) {
          try {
            bridge.closeWebSocket(this._socketId, 1000, "subscription failed");
          } catch {
            // The native socket may already be closed.
          }
        }
        const message = err?.message || String(err);
        queueMicrotask(() => {
          if (this._readyState === 3) return;
          this._readyState = 3;
          this._emitError(message);
          this._emit("close", makeCloseEvent(1006, message, false));
        });
      }
    }

    get CONNECTING() {
      return 0;
    }

    get OPEN() {
      return 1;
    }

    get CLOSING() {
      return 2;
    }

    get CLOSED() {
      return 3;
    }

    get url() {
      return this._url;
    }

    get readyState() {
      return this._readyState;
    }

    get bufferedAmount() {
      if (this._readyState === 3) return 0;
      return this._queuedBytes + this._inFlightBytes + this._nativeQueueBytes;
    }

    get extensions() {
      return this._extensions;
    }

    get protocol() {
      return this._protocol;
    }

    get binaryType() {
      return this._binaryType;
    }

    set binaryType(val) {
      if (val === "blob" || val === "arraybuffer") {
        this._binaryType = val;
      }
    }

    get onopen() {
      return this._onopen;
    }

    set onopen(fn) {
      this._onopen = typeof fn === "function" ? fn : null;
    }

    get onmessage() {
      return this._onmessage;
    }

    set onmessage(fn) {
      this._onmessage = typeof fn === "function" ? fn : null;
    }

    get onerror() {
      return this._onerror;
    }

    set onerror(fn) {
      this._onerror = typeof fn === "function" ? fn : null;
    }

    get onclose() {
      return this._onclose;
    }

    set onclose(fn) {
      this._onclose = typeof fn === "function" ? fn : null;
    }

    _cleanupSubscription() {
      const unsub = this._unsubscribe;
      this._unsubscribe = null;
      if (typeof unsub === "function") {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
    }

    _emitError(message) {
      const ev = new Event("error");
      if (message) ev.message = message;
      this._emit("error", ev);
    }

    _emit(type, event) {
      const handler = this[`_on${type}`];
      if (typeof handler === "function") {
        try {
          handler.call(this, event);
        } catch (err) {
          console.error(err);
        }
      }
      this.dispatchEvent(event);
    }

    _clearBufferedProbeTimer() {
      if (this._bufferedProbeTimer !== null) {
        clearTimeout(this._bufferedProbeTimer);
        this._bufferedProbeTimer = null;
      }
    }

    _ensureBufferedProbeTimer() {
      if (this._bufferedMode !== "unknown" || this._bufferedProbeTimer !== null) return;
      this._bufferedProbeTimer = setTimeout(() => {
        this._bufferedProbeTimer = null;
        if (this._readyState === 3 || this._bufferedMode !== "unknown") return;
        this._bufferedMode = "unsupported";
        this._inFlight.length = 0;
        this._inFlightBytes = 0;
        this._nativeQueueBytes = 0;
      }, NATIVE_BUFFERED_PROBE_TIMEOUT_MS);
    }

    _rollbackInFlight(seq) {
      const idx = this._inFlight.findIndex((item) => item.seq === seq);
      if (idx >= 0) {
        const [removed] = this._inFlight.splice(idx, 1);
        this._inFlightBytes = Math.max(0, this._inFlightBytes - removed.bytes);
        if (seq === this._sentFrames) {
          this._sentFrames -= 1;
        }
      }
      if (this._inFlight.length === 0 && this._bufferedMode === "unknown") {
        this._clearBufferedProbeTimer();
      }
    }

    _resetSendState() {
      this._clearBufferedProbeTimer();
      this._sendQueue.length = 0;
      this._queuedBytes = 0;
      this._inFlight.length = 0;
      this._inFlightBytes = 0;
      this._nativeQueueBytes = 0;
      this._pendingClose = null;
    }

    _sendCloseCommand(code, reason) {
      if (!this._socketId || this._readyState === 3) return;
      try {
        bridge.closeWebSocket(this._socketId, code, reason);
      } catch {
        this._readyState = 3;
        this._resetSendState();
        this._cleanupSubscription();
      }
    }

    _flushSendQueue(fromAsync = false) {
      while (this._sendQueue.length > 0 && this._sendQueue[0].ready) {
        const entry = this._sendQueue.shift();
        this._queuedBytes = Math.max(0, this._queuedBytes - entry.bytes);
        if (this._readyState === 3 || !this._socketId) {
          this._resetSendState();
          return;
        }
        if (entry.failed) {
          this._emitError("Failed to read Blob payload");
          continue;
        }
        const trackInFlight = this._bufferedMode !== "unsupported";
        let seq = 0;
        if (trackInFlight) {
          seq = ++this._sentFrames;
          this._inFlight.push({ seq, bytes: entry.bytes });
          this._inFlightBytes += entry.bytes;
          this._ensureBufferedProbeTimer();
        } else {
          this._sentFrames += 1;
        }
        try {
          if (entry.kind === "text") {
            bridge.sendWebSocketText(this._socketId, entry.data);
          } else {
            bridge.sendWebSocketBinary(this._socketId, entry.base64);
          }
        } catch (err) {
          if (trackInFlight) {
            this._rollbackInFlight(seq);
          }
          if (fromAsync) {
            this._emitError(err?.message || "Failed to send WebSocket frame");
            continue;
          }
          throw err;
        }
      }
      if (this._sendQueue.length === 0 && this._pendingClose !== null) {
        const closeArgs = this._pendingClose;
        this._pendingClose = null;
        this._clearBufferedProbeTimer();
        this._sendCloseCommand(closeArgs.code, closeArgs.reason);
      }
    }

    send(data) {
      if (this._readyState !== 1 || !this._socketId) {
        throw new DOMException("WebSocket is not open", "InvalidStateError");
      }
      let entry;
      if (typeof data === "string") {
        entry = {
          kind: "text",
          data,
          bytes: utf8ByteLength(data),
          ready: true,
          failed: false,
        };
      } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        entry = {
          kind: "binary",
          base64: encodeNativeBridgeBase64(data),
          bytes: data.byteLength,
          ready: true,
          failed: false,
        };
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        entry = { kind: "binary", base64: "", bytes: data.size, ready: false, failed: false };
        void data
          .arrayBuffer()
          .then((buf) => {
            if (this._readyState === 3 || !this._socketId) return;
            const nextBytes = buf.byteLength;
            if (nextBytes !== entry.bytes) {
              this._queuedBytes = Math.max(0, this._queuedBytes + (nextBytes - entry.bytes));
              entry.bytes = nextBytes;
            }
            entry.base64 = encodeNativeBridgeBase64(buf);
            entry.ready = true;
            this._flushSendQueue(true);
          })
          .catch(() => {
            if (this._readyState === 3 || !this._socketId) return;
            entry.failed = true;
            entry.ready = true;
            this._flushSendQueue(true);
          });
      } else {
        const text = String(data);
        entry = {
          kind: "text",
          data: text,
          bytes: utf8ByteLength(text),
          ready: true,
          failed: false,
        };
      }
      this._sendQueue.push(entry);
      this._queuedBytes += entry.bytes;
      this._flushSendQueue(false);
    }

    close(code = 1000, reason = "") {
      if (this._readyState === 2 || this._readyState === 3) return;
      this._readyState = 2;
      if (this._sendQueue.length > 0) {
        this._pendingClose = { code, reason };
        return;
      }
      this._clearBufferedProbeTimer();
      this._sendCloseCommand(code, reason);
    }
  }

  return NativeBridgeWebSocket;
}
