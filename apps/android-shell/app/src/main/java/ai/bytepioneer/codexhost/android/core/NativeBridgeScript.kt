package ai.bytepioneer.codexhost.android.core

import java.net.URI
import java.util.Locale
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal object NativeBridgeScript {
    const val HOST_SWITCHER_BRIDGE_NAME: String = "__codexhostAndroidHostSwitcher"
    const val MOBILE_HOST_SWITCHER_BRIDGE_NAME: String = "__codexhostMobileHostSwitcher"
    const val HAPTICS_NATIVE_BRIDGE_NAME: String = "__codexhostAndroidHapticsNative"
    const val RELAY_CHANNEL_NAME: String = "__codexhostAndroidRelayChannel"
    const val VOICE_RECORDER_CHANNEL_NAME: String = "__codexhostAndroidVoiceRecorderChannel"
    const val MOBILE_DOWNLOADS_CHANNEL_NAME: String = "__codexhostAndroidMobileDownloadsChannel"

    // Main-frame read-only bridge exposing window.__codexhostMobileHostSwitcher (alias of
    // __codexhostAndroidHostSwitcher) and window.__codexhostMobileHaptics v1.
    val MOBILE_SHIM_SCRIPT: String = """
        (function () {
          if (window.top !== window) return;

          if (!Object.prototype.hasOwnProperty.call(window, "__CODEXHOST_NATIVE_SHELL__")) {
            try {
              Object.defineProperty(window, "__CODEXHOST_NATIVE_SHELL__", {
                value: true,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__CODEXHOST_NATIVE_SHELL__ = true;
            }
          }

          var androidSwitcher = window.$HOST_SWITCHER_BRIDGE_NAME;
          if (
            androidSwitcher &&
            !Object.prototype.hasOwnProperty.call(window, "$MOBILE_HOST_SWITCHER_BRIDGE_NAME")
          ) {
            try {
              Object.defineProperty(window, "$MOBILE_HOST_SWITCHER_BRIDGE_NAME", {
                value: androidSwitcher,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {}
          }

          var nativeHaptics = window.$HAPTICS_NATIVE_BRIDGE_NAME;
          if (
            nativeHaptics &&
            !Object.prototype.hasOwnProperty.call(window, "__codexhostMobileHaptics")
          ) {
            var hapticsBridge = Object.freeze({
              version: 1,
              impact: function impact(style) {
                try {
                  nativeHaptics.impact(typeof style === "string" ? style : "light");
                } catch (_e) {}
              },
              selection: function selection() {
                try {
                  nativeHaptics.selection();
                } catch (_e) {}
              },
              notification: function notification(type) {
                if (typeof type !== "string") return;
                try {
                  nativeHaptics.notification(type);
                } catch (_e) {}
              }
            });
            try {
              Object.defineProperty(window, "__codexhostMobileHaptics", {
                value: hapticsBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {}
          }
        })();
    """.trimIndent()

    // Main-frame read-only bridge exposing window.__codexhostNativeRelayTransport v1 over
    // AndroidX WebKit WebMessageListener, with pre-subscribe WebSocket event buffering.
    val RELAY_TRANSPORT_SCRIPT: String = """
        (function () {
          if (window.top !== window) return;
          if (Object.prototype.hasOwnProperty.call(window, "__codexhostNativeRelayTransport")) return;

          var channel = window.$RELAY_CHANNEL_NAME;
          if (!channel || typeof channel.postMessage !== "function") return;

          var nextSeq = 0;
          var pendingFetches = new Map();
          var sockets = new Map();
          var CLOSED_SOCKET_RETENTION_MS = 30000;

          function invokeHandler(handlers, name, payload) {
            var fn = handlers && handlers[name];
            if (typeof fn !== "function") return;
            try {
              fn(payload);
            } catch (_e) {}
          }

          function dispatchEventToHandlers(handlers, event) {
            if (event.kind === "open") {
              invokeHandler(handlers, "onOpen", event.payload);
            } else if (event.kind === "message") {
              invokeHandler(handlers, "onMessage", event.payload);
            } else if (event.kind === "error") {
              invokeHandler(handlers, "onError", event.payload);
            } else if (event.kind === "close") {
              invokeHandler(handlers, "onClose", event.payload);
            } else if (event.kind === "buffered") {
              invokeHandler(handlers, "onBuffered", event.payload);
            }
          }

          function clearCleanupTimer(state) {
            if (state.cleanupTimer !== null) {
              clearTimeout(state.cleanupTimer);
              state.cleanupTimer = null;
            }
          }

          function scheduleClosedCleanup(id, state) {
            clearCleanupTimer(state);
            state.cleanupTimer = setTimeout(function () {
              if (sockets.get(id) === state) {
                sockets.delete(id);
              }
            }, CLOSED_SOCKET_RETENTION_MS);
          }

          function deliverSocketEvent(id, event) {
            var state = sockets.get(id);
            if (!state) return;
            var isClose = event.kind === "close";
            if (isClose) {
              state.closed = true;
            }
            if (state.subscribers.length === 0) {
              state.buffer.push(event);
              if (isClose) {
                scheduleClosedCleanup(id, state);
              }
              return;
            }
            var snapshot = state.subscribers.slice();
            if (isClose) {
              clearCleanupTimer(state);
              sockets.delete(id);
            }
            for (var i = 0; i < snapshot.length; i++) {
              dispatchEventToHandlers(snapshot[i], event);
            }
          }

          function handleNativeMessage(event) {
            var raw = event && event.data;
            if (typeof raw !== "string") return;
            var msg;
            try {
              msg = JSON.parse(raw);
            } catch (_e) {
              return;
            }
            if (!msg || typeof msg !== "object") return;

            if (msg.type === "fetchResult") {
              var pending = pendingFetches.get(msg.requestId);
              if (!pending) return;
              pendingFetches.delete(msg.requestId);
              if (msg.ok) {
                pending.resolve({
                  status: typeof msg.status === "number" ? msg.status : 0,
                  bodyText: typeof msg.bodyText === "string" ? msg.bodyText : ""
                });
              } else {
                pending.reject(new Error(typeof msg.error === "string" ? msg.error : "Native fetch failed"));
              }
              return;
            }

            if (msg.type === "wsEvent" && typeof msg.id === "string") {
              if (msg.event === "open") {
                deliverSocketEvent(msg.id, {
                  kind: "open",
                  payload: { protocol: typeof msg.protocol === "string" ? msg.protocol : "" }
                });
              } else if (msg.event === "message") {
                if (msg.kind === "binary") {
                  deliverSocketEvent(msg.id, {
                    kind: "message",
                    payload: {
                      kind: "binary",
                      base64Data: typeof msg.base64Data === "string" ? msg.base64Data : ""
                    }
                  });
                } else {
                  deliverSocketEvent(msg.id, {
                    kind: "message",
                    payload: {
                      kind: "text",
                      data: typeof msg.data === "string" ? msg.data : ""
                    }
                  });
                }
              } else if (msg.event === "error") {
                deliverSocketEvent(msg.id, {
                  kind: "error",
                  payload: { message: typeof msg.message === "string" ? msg.message : "WebSocket error" }
                });
              } else if (msg.event === "close") {
                deliverSocketEvent(msg.id, {
                  kind: "close",
                  payload: {
                    code: typeof msg.code === "number" ? msg.code : 1006,
                    reason: typeof msg.reason === "string" ? msg.reason : "",
                    wasClean: Boolean(msg.wasClean)
                  }
                });
              } else if (msg.event === "buffered") {
                var bufferedState = sockets.get(msg.id);
                if (bufferedState && bufferedState.subscribers.length > 0) {
                  var bufferedPayload = {
                    processedFrames: typeof msg.processedFrames === "number" && isFinite(msg.processedFrames)
                      ? Math.max(0, Math.trunc(msg.processedFrames))
                      : 0,
                    queueSize: typeof msg.queueSize === "number" && isFinite(msg.queueSize)
                      ? Math.max(0, Math.trunc(msg.queueSize))
                      : 0
                  };
                  var bufferedSnapshot = bufferedState.subscribers.slice();
                  for (var bi = 0; bi < bufferedSnapshot.length; bi++) {
                    invokeHandler(bufferedSnapshot[bi], "onBuffered", bufferedPayload);
                  }
                }
              }
            }
          }

          if (typeof channel.addEventListener === "function") {
            channel.addEventListener("message", handleNativeMessage);
          } else {
            channel.onmessage = handleNativeMessage;
          }

          try {
            channel.postMessage(JSON.stringify({ type: "init" }));
          } catch (_e) {
            return;
          }

          function postCommand(cmd) {
            channel.postMessage(JSON.stringify(cmd));
          }

          function subscribeWebSocket(id, handlers) {
            if (typeof id !== "string" || !handlers || typeof handlers !== "object") {
              return function () {};
            }
            var state = sockets.get(id);
            if (!state) {
              return function () {};
            }
            state.subscribers.push(handlers);
            if (state.buffer.length > 0) {
              var queued = state.buffer.splice(0, state.buffer.length);
              for (var i = 0; i < queued.length; i++) {
                dispatchEventToHandlers(handlers, queued[i]);
              }
            }
            if (state.closed) {
              clearCleanupTimer(state);
              sockets.delete(id);
            }
            var unsubscribed = false;
            return function unsubscribe() {
              if (unsubscribed) return;
              unsubscribed = true;
              var idx = state.subscribers.indexOf(handlers);
              if (idx >= 0) {
                state.subscribers.splice(idx, 1);
              }
            };
          }

          var bridge = Object.freeze({
            version: 1,
            supportsPinnedIp: true,

            fetchJson: function fetchJson(req) {
              if (!req || typeof req !== "object" || typeof req.url !== "string") {
                return Promise.reject(new TypeError("Invalid fetchJson request"));
              }
              if (req.pin !== undefined && req.pin !== null && typeof req.pin !== "string") {
                return Promise.reject(new TypeError("Invalid pin"));
              }
              var requestId = "f_" + (++nextSeq);
              var payload = {
                type: "fetchJson",
                requestId: requestId,
                url: req.url
              };
              if (typeof req.pin === "string" && req.pin.length > 0) {
                payload.pin = req.pin;
              }
              if (typeof req.timeoutMs === "number" && isFinite(req.timeoutMs)) {
                payload.timeoutMs = Math.round(req.timeoutMs);
              }
              if (req.headers && typeof req.headers === "object") {
                var cleanHeaders = {};
                var keys = Object.keys(req.headers);
                for (var i = 0; i < keys.length; i++) {
                  var k = keys[i];
                  var v = req.headers[k];
                  if (typeof v === "string") {
                    cleanHeaders[k] = v;
                  }
                }
                payload.headers = cleanHeaders;
              }
              return new Promise(function (resolve, reject) {
                pendingFetches.set(requestId, { resolve: resolve, reject: reject });
                try {
                  postCommand(payload);
                } catch (err) {
                  pendingFetches.delete(requestId);
                  reject(err instanceof Error ? err : new Error(String(err)));
                }
              });
            },

            openWebSocket: function openWebSocket(req, handlers) {
              var id = "ws_" + (++nextSeq);
              var state = {
                subscribers: [],
                buffer: [],
                closed: false,
                cleanupTimer: null
              };
              sockets.set(id, state);
              if (handlers && typeof handlers === "object") {
                state.subscribers.push(handlers);
              }
              var invalidPin = req && req.pin !== undefined && req.pin !== null && typeof req.pin !== "string";
              var protocols = req && req.protocols;
              if (Array.isArray(protocols)) protocols = Array.from(protocols);
              var invalidProtocols = protocols != null && (
                !Array.isArray(protocols) || protocols.some(function (protocol) { return typeof protocol !== "string"; })
              );
              if (!req || typeof req !== "object" || typeof req.url !== "string" || invalidPin || invalidProtocols) {
                Promise.resolve().then(function () {
                  deliverSocketEvent(id, {
                    kind: "error",
                    payload: { message: "policy_violation" }
                  });
                  deliverSocketEvent(id, {
                    kind: "close",
                    payload: { code: 1008, reason: "policy_violation", wasClean: false }
                  });
                });
                return id;
              }
              var payload = {
                type: "wsOpen",
                id: id,
                url: req.url
              };
              if (typeof req.pin === "string" && req.pin.length > 0) {
                payload.pin = req.pin;
              }
              if (Array.isArray(protocols)) {
                payload.protocols = protocols;
              }
              try {
                postCommand(payload);
              } catch (err) {
                var msg = err instanceof Error ? err.message : String(err);
                Promise.resolve().then(function () {
                  deliverSocketEvent(id, {
                    kind: "error",
                    payload: { message: msg }
                  });
                  deliverSocketEvent(id, {
                    kind: "close",
                    payload: { code: 1006, reason: msg, wasClean: false }
                  });
                });
              }
              return id;
            },

            subscribeWebSocket: subscribeWebSocket,

            sendWebSocketText: function sendWebSocketText(id, data) {
              if (typeof id !== "string" || typeof data !== "string") return;
              if (!sockets.has(id)) return;
              try {
                postCommand({ type: "wsSendText", id: id, data: data });
              } catch (_e) {}
            },

            sendWebSocketBinary: function sendWebSocketBinary(id, base64Data) {
              if (typeof id !== "string" || typeof base64Data !== "string") return;
              if (!sockets.has(id)) return;
              try {
                postCommand({ type: "wsSendBinary", id: id, base64Data: base64Data });
              } catch (_e) {}
            },

            closeWebSocket: function closeWebSocket(id, code, reason) {
              if (typeof id !== "string") return;
              var cmd = { type: "wsClose", id: id };
              if (typeof code === "number" && isFinite(code)) {
                cmd.code = Math.trunc(code);
              }
              if (typeof reason === "string") {
                cmd.reason = reason;
              }
              try {
                postCommand(cmd);
              } catch (_e) {}
            }
          });

          try {
            Object.defineProperty(window, "__codexhostNativeRelayTransport", {
              value: bridge,
              writable: false,
              configurable: false,
              enumerable: true
            });
          } catch (_e) {}
        })();
    """.trimIndent()

    private data class NormalizedPinnedRelayTarget(
        val expectedHost: String,
        val expectedBasePath: String,
    )

    private fun parsePinnedRelayTarget(relayUrl: String): NormalizedPinnedRelayTarget {
        val trimmed = relayUrl.trim()
        require(trimmed.isNotEmpty() && trimmed.none { it.isWhitespace() || it.isISOControl() || it == '\\' }) {
            "Invalid Relay v2 URL"
        }
        val uri = runCatching { URI(trimmed) }.getOrNull()
            ?: throw IllegalArgumentException("Invalid Relay v2 URL")
        require(uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null) {
            "Relay v2 base URL must not contain credentials, query, or fragment"
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        val httpsUri = when (scheme) {
            "https" -> uri
            "wss" -> runCatching { URI("https:${uri.rawSchemeSpecificPart}") }.getOrNull()
                ?: throw IllegalArgumentException("Invalid Relay v2 URL")
            else -> throw IllegalArgumentException("Pinned WebSocket shim requires an HTTPS/WSS Relay URL")
        }
        val relayOrigin = Origin.parseUri(httpsUri)
            ?: throw IllegalArgumentException("Invalid Relay v2 origin")
        require(SpkiPinVerifier.allowsCustomPinTrust(relayOrigin)) {
            "Pinned WebSocket shim is only supported for non-official HTTPS origins"
        }
        val rawPath = uri.rawPath.orEmpty()
        val pathWithLeadingSlash = when {
            rawPath.isEmpty() -> "/"
            rawPath.startsWith('/') -> rawPath
            else -> "/$rawPath"
        }
        val normalizedUrl = "${relayOrigin.address}$pathWithLeadingSlash".toHttpUrlOrNull()
            ?: throw IllegalArgumentException("Invalid Relay v2 URL path")
        require(Origin.parse(normalizedUrl.toString()) == relayOrigin) {
            "Relay v2 URL origin mismatch"
        }
        val expectedHost = (
            if (relayOrigin.url.port == 443) {
                relayOrigin.socketHost
            } else {
                "${relayOrigin.socketHost}:${relayOrigin.url.port}"
            }
            ).lowercase(Locale.ROOT)
        val expectedBasePath = normalizedUrl.encodedPath.trimEnd('/')
        return NormalizedPinnedRelayTarget(
            expectedHost = expectedHost,
            expectedBasePath = expectedBasePath,
        )
    }

    // Main-frame WebSocket shim for legacy pre-#2832 self-hosted Relay v2 shells that call
    // `new window.WebSocket("wss://<relayHost><basePath>/v2/...")` directly instead of the native bridge.
    fun pinnedRelayWebSocketShimScript(relayUrl: String, pin: String): String {
        val target = parsePinnedRelayTarget(relayUrl)
        require(SpkiPinVerifier.isValidPin(pin)) {
            "Invalid SPKI pin"
        }
        val encodedHost = Json.encodeToString(target.expectedHost)
        val encodedBasePath = Json.encodeToString(target.expectedBasePath)
        val encodedPin = Json.encodeToString(pin)
        return """
            (function () {
              if (window.top !== window) return;

              var bridge = window.__codexhostNativeRelayTransport;
              if (
                !bridge ||
                bridge.version !== 1 ||
                bridge.supportsPinnedIp !== true ||
                typeof bridge.openWebSocket !== "function" ||
                typeof bridge.subscribeWebSocket !== "function" ||
                typeof bridge.sendWebSocketText !== "function" ||
                typeof bridge.sendWebSocketBinary !== "function" ||
                typeof bridge.closeWebSocket !== "function"
              ) {
                return;
              }

              var NativeWebSocket = window.WebSocket;
              if (typeof NativeWebSocket !== "function" || NativeWebSocket.__codexhostPinnedRelayShim) {
                return;
              }

              var EXPECTED_HOST = $encodedHost;
              var EXPECTED_BASE_PATH = $encodedBasePath;
              var EXPECTED_PIN = $encodedPin;
              var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
              var B64_DECODE = (function () {
                var table = new Int16Array(128).fill(-1);
                for (var i = 0; i < B64.length; i++) table[B64.charCodeAt(i)] = i;
                return table;
              })();

              function utf8ByteLength(str) {
                var bytes = 0;
                for (var i = 0; i < str.length; i++) {
                  var code = str.charCodeAt(i);
                  if (code < 0x80) {
                    bytes += 1;
                  } else if (code < 0x800) {
                    bytes += 2;
                  } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
                    var next = str.charCodeAt(i + 1);
                    if (next >= 0xdc00 && next <= 0xdfff) {
                      bytes += 4;
                      i++;
                    } else {
                      bytes += 3;
                    }
                  } else {
                    bytes += 3;
                  }
                }
                return bytes;
              }

              function encodeBase64(input) {
                var bytes = input instanceof Uint8Array
                  ? input
                  : input instanceof ArrayBuffer
                    ? new Uint8Array(input)
                    : ArrayBuffer.isView(input)
                      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
                      : new Uint8Array(0);
                if (bytes.byteLength === 0) return "";
                var out = "";
                for (var i = 0; i < bytes.byteLength; i += 3) {
                  var b0 = bytes[i];
                  var has1 = i + 1 < bytes.byteLength;
                  var has2 = i + 2 < bytes.byteLength;
                  var b1 = has1 ? bytes[i + 1] : 0;
                  var b2 = has2 ? bytes[i + 2] : 0;
                  out += B64[b0 >>> 2];
                  out += B64[((b0 & 0x03) << 4) | (b1 >>> 4)];
                  out += has1 ? B64[((b1 & 0x0f) << 2) | (b2 >>> 6)] : "=";
                  out += has2 ? B64[b2 & 0x3f] : "=";
                }
                return out;
              }

              function decodeBase64(raw) {
                if (typeof raw !== "string" || raw.length === 0) return new Uint8Array(0);
                var cleaned = raw.replace(/\s+/g, "");
                if (cleaned.length === 0) return new Uint8Array(0);
                var padLen = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
                var effectiveLen = cleaned.length - padLen;
                var byteLen = Math.floor((effectiveLen * 3) / 4);
                var out = new Uint8Array(byteLen);
                var offset = 0;
                for (var i = 0; i < effectiveLen; i += 4) {
                  var code0 = cleaned.charCodeAt(i);
                  var code1 = cleaned.charCodeAt(i + 1);
                  var c0 = code0 < 128 ? B64_DECODE[code0] : -1;
                  var c1 = code1 < 128 ? B64_DECODE[code1] : -1;
                  var has2 = i + 2 < effectiveLen;
                  var has3 = i + 3 < effectiveLen;
                  var code2 = has2 ? cleaned.charCodeAt(i + 2) : -1;
                  var code3 = has3 ? cleaned.charCodeAt(i + 3) : -1;
                  var c2 = has2 ? (code2 < 128 ? B64_DECODE[code2] : -1) : -2;
                  var c3 = has3 ? (code3 < 128 ? B64_DECODE[code3] : -1) : -2;
                  if (c0 < 0 || c1 < 0 || c2 === -1 || c3 === -1) {
                    throw new Error("Invalid base64 payload from native relay bridge");
                  }
                  if (offset < byteLen) out[offset++] = (c0 << 2) | (c1 >>> 4);
                  if (c2 >= 0 && offset < byteLen) out[offset++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
                  if (c3 >= 0 && offset < byteLen) out[offset++] = ((c2 & 0x03) << 6) | c3;
                }
                return out;
              }

              function resolveMatchingRelayUrl(rawUrl) {
                try {
                  var parsed = new URL(String(rawUrl), window.location.href);
                  if (parsed.protocol !== "wss:") return null;
                  if (parsed.username || parsed.password) return null;
                  if (parsed.host.toLowerCase() !== EXPECTED_HOST) return null;
                  if (parsed.pathname.indexOf(EXPECTED_BASE_PATH + "/v2/") !== 0) return null;
                  return parsed.href;
                } catch (_e) {
                  return null;
                }
              }

              function makeCloseEvent(code, reason, wasClean) {
                if (typeof CloseEvent === "function") {
                  return new CloseEvent("close", { code: code, reason: reason, wasClean: wasClean });
                }
                var ev = new Event("close");
                ev.code = code;
                ev.reason = reason;
                ev.wasClean = wasClean;
                return ev;
              }

              class PinnedBridgeWebSocket extends EventTarget {
                constructor(matchedUrl, protocols) {
                  super();
                  this._url = matchedUrl;
                  this._readyState = 0;
                  this._sendQueue = [];
                  this._queuedBytes = 0;
                  this._inFlightSizes = [];
                  this._inFlightBytes = 0;
                  this._nativeQueueBytes = 0;
                  this._ackedFrames = 0;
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

                  var protoList = Array.isArray(protocols)
                    ? protocols.map(String)
                    : protocols !== undefined
                      ? [String(protocols)]
                      : undefined;

                  var self = this;
                  var handlers = {
                    onOpen: function (ev) {
                      if (self._readyState !== 0) return;
                      self._protocol = ev && typeof ev.protocol === "string" ? ev.protocol : "";
                      self._readyState = 1;
                      self._emit("open", new Event("open"));
                    },
                    onMessage: function (ev) {
                      if (self._readyState !== 1 || !ev) return;
                      if (ev.kind === "text") {
                        self._emit("message", new MessageEvent("message", {
                          data: String(ev.data !== undefined && ev.data !== null ? ev.data : "")
                        }));
                        return;
                      }
                      if (ev.kind === "binary") {
                        var bytes;
                        try {
                          bytes = decodeBase64(typeof ev.base64Data === "string" ? ev.base64Data : "");
                        } catch (err) {
                          self._emitError(err && err.message ? err.message : "Invalid base64 binary frame");
                          return;
                        }
                        var payload;
                        if (self._binaryType === "arraybuffer") {
                          payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                        } else if (typeof Blob !== "undefined") {
                          payload = new Blob([bytes]);
                        } else {
                          payload = bytes;
                        }
                        self._emit("message", new MessageEvent("message", { data: payload }));
                      }
                    },
                    onError: function (ev) {
                      self._emitError(ev && typeof ev.message === "string" ? ev.message : "Native WebSocket error");
                    },
                    onBuffered: function (ev) {
                      if (self._readyState === 3 || !ev) return;
                      var processed = typeof ev.processedFrames === "number" && isFinite(ev.processedFrames)
                        ? Math.max(0, Math.trunc(ev.processedFrames))
                        : 0;
                      var acked = processed - self._ackedFrames;
                      while (acked > 0 && self._inFlightSizes.length > 0) {
                        self._inFlightBytes = Math.max(0, self._inFlightBytes - self._inFlightSizes.shift());
                        self._ackedFrames++;
                        acked--;
                      }
                      if (typeof ev.queueSize === "number" && isFinite(ev.queueSize)) {
                        self._nativeQueueBytes = Math.max(0, Math.trunc(ev.queueSize));
                      }
                    },
                    onClose: function (ev) {
                      if (self._readyState === 3) return;
                      self._readyState = 3;
                      self._sendQueue.length = 0;
                      self._queuedBytes = 0;
                      self._inFlightSizes.length = 0;
                      self._inFlightBytes = 0;
                      self._nativeQueueBytes = 0;
                      self._pendingClose = null;
                      self._cleanupSubscription();
                      var code = ev && typeof ev.code === "number" ? ev.code : 1006;
                      var reason = ev && typeof ev.reason === "string" ? ev.reason : "";
                      var wasClean = ev && typeof ev.wasClean === "boolean" ? ev.wasClean : code === 1000;
                      self._emit("close", makeCloseEvent(code, reason, wasClean));
                    }
                  };

                  var req = { url: this._url, pin: EXPECTED_PIN };
                  if (protoList && protoList.length > 0) {
                    req.protocols = protoList;
                  }

                  try {
                    this._socketId = bridge.openWebSocket(req);
                    this._unsubscribe = bridge.subscribeWebSocket(this._socketId, handlers);
                  } catch (err) {
                    if (this._socketId) {
                      try {
                        bridge.closeWebSocket(this._socketId, 1000, "subscription failed");
                      } catch (_e) {}
                    }
                    var msg = err && err.message ? err.message : String(err);
                    Promise.resolve().then(function () {
                      if (self._readyState === 3) return;
                      self._readyState = 3;
                      self._emitError(msg);
                      self._emit("close", makeCloseEvent(1006, msg, false));
                    });
                  }
                }

                get CONNECTING() { return 0; }
                get OPEN() { return 1; }
                get CLOSING() { return 2; }
                get CLOSED() { return 3; }
                get url() { return this._url; }
                get readyState() { return this._readyState; }
                get bufferedAmount() { return this._queuedBytes + this._inFlightBytes + this._nativeQueueBytes; }
                get extensions() { return this._extensions; }
                get protocol() { return this._protocol; }
                get binaryType() { return this._binaryType; }
                set binaryType(val) {
                  if (val === "blob" || val === "arraybuffer") {
                    this._binaryType = val;
                  }
                }
                get onopen() { return this._onopen; }
                set onopen(fn) { this._onopen = typeof fn === "function" ? fn : null; }
                get onmessage() { return this._onmessage; }
                set onmessage(fn) { this._onmessage = typeof fn === "function" ? fn : null; }
                get onerror() { return this._onerror; }
                set onerror(fn) { this._onerror = typeof fn === "function" ? fn : null; }
                get onclose() { return this._onclose; }
                set onclose(fn) { this._onclose = typeof fn === "function" ? fn : null; }

                _cleanupSubscription() {
                  var unsub = this._unsubscribe;
                  this._unsubscribe = null;
                  if (typeof unsub === "function") {
                    try { unsub(); } catch (_e) {}
                  }
                }

                _emitError(message) {
                  var ev = new Event("error");
                  if (message) ev.message = message;
                  this._emit("error", ev);
                }

                _emit(type, event) {
                  var handler = this["_on" + type];
                  if (typeof handler === "function") {
                    try {
                      handler.call(this, event);
                    } catch (_e) {}
                  }
                  this.dispatchEvent(event);
                }

                _flushSendQueue() {
                  while (this._sendQueue.length > 0 && this._sendQueue[0].ready) {
                    var entry = this._sendQueue.shift();
                    this._queuedBytes = Math.max(0, this._queuedBytes - entry.bytes);
                    if (this._readyState === 3 || !this._socketId) {
                      this._sendQueue.length = 0;
                      this._queuedBytes = 0;
                      this._pendingClose = null;
                      return;
                    }
                    if (entry.failed) {
                      this._emitError("Failed to read Blob payload");
                      continue;
                    }
                    this._inFlightSizes.push(entry.bytes);
                    this._inFlightBytes += entry.bytes;
                    if (entry.kind === "text") {
                      bridge.sendWebSocketText(this._socketId, entry.data);
                    } else {
                      bridge.sendWebSocketBinary(this._socketId, entry.base64);
                    }
                  }
                  if (this._sendQueue.length === 0 && this._pendingClose !== null) {
                    var closeArgs = this._pendingClose;
                    this._pendingClose = null;
                    this._sendCloseCommand(closeArgs.code, closeArgs.reason);
                  }
                }

                _sendCloseCommand(code, reason) {
                  if (!this._socketId || this._readyState === 3) return;
                  try {
                    bridge.closeWebSocket(this._socketId, code, reason);
                  } catch (_e) {
                    this._readyState = 3;
                    this._cleanupSubscription();
                  }
                }

                send(data) {
                  if (this._readyState !== 1 || !this._socketId) {
                    if (typeof DOMException === "function") {
                      throw new DOMException("WebSocket is not open", "InvalidStateError");
                    }
                    throw new Error("WebSocket is not open");
                  }
                  var entry;
                  if (typeof data === "string") {
                    entry = { kind: "text", data: data, bytes: utf8ByteLength(data), ready: true, failed: false };
                  } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
                    entry = { kind: "binary", base64: encodeBase64(data), bytes: data.byteLength, ready: true, failed: false };
                  } else if (typeof Blob !== "undefined" && data instanceof Blob) {
                    var self = this;
                    entry = { kind: "binary", base64: "", bytes: data.size, ready: false, failed: false };
                    void data.arrayBuffer().then(function (buf) {
                      if (self._readyState === 3 || !self._socketId) return;
                      entry.base64 = encodeBase64(buf);
                      entry.ready = true;
                      self._flushSendQueue();
                    }).catch(function () {
                      if (self._readyState === 3 || !self._socketId) return;
                      entry.failed = true;
                      entry.ready = true;
                      self._flushSendQueue();
                    });
                  } else {
                    var text = String(data);
                    entry = { kind: "text", data: text, bytes: utf8ByteLength(text), ready: true, failed: false };
                  }
                  this._sendQueue.push(entry);
                  this._queuedBytes += entry.bytes;
                  this._flushSendQueue();
                }

                close(code, reason) {
                  if (this._readyState === 2 || this._readyState === 3) return;
                  this._readyState = 2;
                  var closeCode = code === undefined ? 1000 : code;
                  var closeReason = reason === undefined ? "" : reason;
                  if (this._sendQueue.length > 0) {
                    this._pendingClose = { code: closeCode, reason: closeReason };
                    return;
                  }
                  this._sendCloseCommand(closeCode, closeReason);
                }
              }

              function PinnedRelayWebSocket(url, protocols) {
                if (!(this instanceof PinnedRelayWebSocket)) {
                  throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator.");
                }
                var matchedUrl = resolveMatchingRelayUrl(url);
                if (!matchedUrl) {
                  return protocols !== undefined
                    ? new NativeWebSocket(url, protocols)
                    : new NativeWebSocket(url);
                }
                return new PinnedBridgeWebSocket(matchedUrl, protocols);
              }

              PinnedRelayWebSocket.CONNECTING = 0;
              PinnedRelayWebSocket.OPEN = 1;
              PinnedRelayWebSocket.CLOSING = 2;
              PinnedRelayWebSocket.CLOSED = 3;
              PinnedRelayWebSocket.prototype = PinnedBridgeWebSocket.prototype;
              PinnedRelayWebSocket.__codexhostPinnedRelayShim = true;

              try {
                Object.defineProperty(window, "WebSocket", {
                  value: PinnedRelayWebSocket,
                  writable: true,
                  configurable: true,
                  enumerable: true
                });
              } catch (_e) {
                window.WebSocket = PinnedRelayWebSocket;
              }
            })();
        """.trimIndent()
    }

    // Main-frame read-only bridge exposing window.__codexhostMobileVoiceRecorder v1 over
    // AndroidX WebKit WebMessageListener.
    val VOICE_RECORDER_SCRIPT: String = """
        (function () {
          if (window.top !== window) return;
          if (Object.prototype.hasOwnProperty.call(window, "__codexhostMobileVoiceRecorder")) return;

          var channel = window.$VOICE_RECORDER_CHANNEL_NAME;
          if (!channel || typeof channel.postMessage !== "function") return;

          var nextSeq = 0;
          var pendingStarts = new Map();
          var pendingStops = new Map();
          var pendingCancels = new Map();
          var levelListeners = [];
          var errorListeners = [];

          function createBridgeError(code, message) {
            var safeCode = typeof code === "string" && code.length > 0 ? code : "record_failed";
            var safeMessage = typeof message === "string" && message.length > 0 ? message : undefined;
            var err = new Error(safeMessage || safeCode);
            err.code = safeCode;
            return err;
          }

          function emitLevel(rawLevel) {
            if (typeof rawLevel !== "number" || !isFinite(rawLevel)) return;
            var level = rawLevel < 0 ? 0 : rawLevel > 1 ? 1 : rawLevel;
            var snapshot = levelListeners.slice();
            for (var i = 0; i < snapshot.length; i++) {
              try {
                snapshot[i](level);
              } catch (_e) {}
            }
          }

          function emitError(rawCode, rawMessage) {
            var payload = {
              code: typeof rawCode === "string" && rawCode.length > 0 ? rawCode : "record_failed"
            };
            if (typeof rawMessage === "string" && rawMessage.length > 0) {
              payload.message = rawMessage;
            }
            var snapshot = errorListeners.slice();
            for (var i = 0; i < snapshot.length; i++) {
              try {
                snapshot[i](payload);
              } catch (_e) {}
            }
          }

          function handleNativeMessage(event) {
            var raw = event && event.data;
            if (typeof raw !== "string") return;
            var msg;
            try {
              msg = JSON.parse(raw);
            } catch (_e) {
              return;
            }
            if (!msg || typeof msg !== "object") return;

            if (msg.type === "startResult") {
              var pendingStart = pendingStarts.get(msg.requestId);
              if (!pendingStart) return;
              pendingStarts.delete(msg.requestId);
              if (msg.ok) {
                pendingStart.resolve();
              } else {
                pendingStart.reject(createBridgeError(msg.code, msg.message));
              }
              return;
            }

            if (msg.type === "stopResult") {
              var pendingStop = pendingStops.get(msg.requestId);
              if (!pendingStop) return;
              pendingStops.delete(msg.requestId);
              if (msg.ok) {
                pendingStop.resolve({
                  audioBase64: typeof msg.audioBase64 === "string" ? msg.audioBase64 : "",
                  mimeType: typeof msg.mimeType === "string" ? msg.mimeType : "audio/mp4"
                });
              } else {
                pendingStop.reject(createBridgeError(msg.code, msg.message));
              }
              return;
            }

            if (msg.type === "cancelResult") {
              var pendingCancel = pendingCancels.get(msg.requestId);
              if (!pendingCancel) return;
              pendingCancels.delete(msg.requestId);
              pendingCancel.resolve();
              return;
            }

            if (msg.type === "level") {
              emitLevel(msg.level);
              return;
            }

            if (msg.type === "error") {
              emitError(msg.code, msg.message);
            }
          }

          if (typeof channel.addEventListener === "function") {
            channel.addEventListener("message", handleNativeMessage);
          } else {
            channel.onmessage = handleNativeMessage;
          }

          function postCommand(cmd) {
            channel.postMessage(JSON.stringify(cmd));
          }

          function addListener(list, listener) {
            if (typeof listener !== "function") {
              return function () {};
            }
            list.push(listener);
            var unsubscribed = false;
            return function unsubscribe() {
              if (unsubscribed) return;
              unsubscribed = true;
              var idx = list.indexOf(listener);
              if (idx >= 0) {
                list.splice(idx, 1);
              }
            };
          }

          var bridge = Object.freeze({
            version: 1,

            start: function start(options) {
              var requestId = "vr_start_" + (++nextSeq);
              var audioFormat = options && options.audioFormat === "wav" ? "wav" : "native";
              return new Promise(function (resolve, reject) {
                pendingStarts.set(requestId, { resolve: resolve, reject: reject });
                try {
                  postCommand({
                    type: "start",
                    requestId: requestId,
                    audioFormat: audioFormat
                  });
                } catch (err) {
                  pendingStarts.delete(requestId);
                  reject(createBridgeError("record_failed", err instanceof Error ? err.message : String(err)));
                }
              });
            },

            stop: function stop() {
              var requestId = "vr_stop_" + (++nextSeq);
              return new Promise(function (resolve, reject) {
                pendingStops.set(requestId, { resolve: resolve, reject: reject });
                try {
                  postCommand({
                    type: "stop",
                    requestId: requestId
                  });
                } catch (err) {
                  pendingStops.delete(requestId);
                  reject(createBridgeError("record_failed", err instanceof Error ? err.message : String(err)));
                }
              });
            },

            cancel: function cancel() {
              var requestId = "vr_cancel_" + (++nextSeq);
              return new Promise(function (resolve) {
                pendingCancels.set(requestId, { resolve: resolve });
                try {
                  postCommand({
                    type: "cancel",
                    requestId: requestId
                  });
                } catch (_e) {
                  pendingCancels.delete(requestId);
                  resolve();
                }
              });
            },

            onLevel: function onLevel(listener) {
              return addListener(levelListeners, listener);
            },

            onError: function onError(listener) {
              return addListener(errorListeners, listener);
            }
          });

          try {
            Object.defineProperty(window, "__codexhostMobileVoiceRecorder", {
              value: bridge,
              writable: false,
              configurable: false,
              enumerable: true
            });
          } catch (_e) {}
        })();
    """.trimIndent()

    // Main-frame read-only bridge exposing window.__codexhostMobileDownloads v1 over
    // AndroidX WebKit WebMessageListener for chunked streaming writes into Downloads.
    val MOBILE_DOWNLOADS_SCRIPT: String = """
        (function () {
          if (window.top !== window) return;
          if (Object.prototype.hasOwnProperty.call(window, "__codexhostMobileDownloads")) return;

          var channel = window.$MOBILE_DOWNLOADS_CHANNEL_NAME;
          if (!channel || typeof channel.postMessage !== "function") return;

          var nextSeq = 0;
          var pending = new Map();

          function createBridgeError(code, message) {
            var safeCode = typeof code === "string" && code.length > 0 ? code : "io_error";
            var safeMessage = typeof message === "string" && message.length > 0 ? message : undefined;
            var err = new Error(safeMessage || safeCode);
            err.code = safeCode;
            return err;
          }

          function handleNativeMessage(event) {
            var raw = event && event.data;
            if (typeof raw !== "string") return;
            var msg;
            try {
              msg = JSON.parse(raw);
            } catch (_e) {
              return;
            }
            if (!msg || typeof msg !== "object" || msg.type !== "result") return;
            var entry = pending.get(msg.requestId);
            if (!entry) return;
            pending.delete(msg.requestId);
            if (msg.ok) {
              if (entry.kind === "finish") {
                var result = {
                  destination: "downloads",
                  canOpen: true
                };
                if (typeof msg.savedPath === "string" && msg.savedPath.length > 0) {
                  result.savedPath = msg.savedPath;
                }
                entry.resolve(result);
              } else {
                entry.resolve();
              }
            } else {
              entry.reject(createBridgeError(msg.code, msg.message));
            }
          }

          if (typeof channel.addEventListener === "function") {
            channel.addEventListener("message", handleNativeMessage);
          } else {
            channel.onmessage = handleNativeMessage;
          }

          function sendRequest(kind, payload) {
            var requestId = "dl_" + (++nextSeq);
            payload.requestId = requestId;
            return new Promise(function (resolve, reject) {
              pending.set(requestId, { kind: kind, resolve: resolve, reject: reject });
              try {
                channel.postMessage(JSON.stringify(payload));
              } catch (err) {
                pending.delete(requestId);
                reject(createBridgeError("io_error", err instanceof Error ? err.message : String(err)));
              }
            });
          }

          var bridge = Object.freeze({
            version: 1,
            platform: "android",

            begin: function begin(params) {
              if (
                !params ||
                typeof params !== "object" ||
                typeof params.id !== "string" ||
                params.id.length === 0 ||
                typeof params.fileName !== "string"
              ) {
                return Promise.reject(createBridgeError("invalid_argument", "Invalid begin params"));
              }
              var payload = {
                type: "begin",
                id: params.id,
                fileName: params.fileName
              };
              if (typeof params.mimeType === "string" && params.mimeType.length > 0) {
                payload.mimeType = params.mimeType;
              }
              if (typeof params.totalBytes === "number" && isFinite(params.totalBytes) && params.totalBytes >= 0) {
                payload.totalBytes = Math.trunc(params.totalBytes);
              }
              return sendRequest("begin", payload);
            },

            writeChunk: function writeChunk(params) {
              if (
                !params ||
                typeof params !== "object" ||
                typeof params.id !== "string" ||
                params.id.length === 0 ||
                typeof params.dataBase64 !== "string"
              ) {
                return Promise.reject(createBridgeError("invalid_argument", "Invalid writeChunk params"));
              }
              return sendRequest("writeChunk", {
                type: "writeChunk",
                id: params.id,
                dataBase64: params.dataBase64
              });
            },

            finish: function finish(params) {
              if (!params || typeof params !== "object" || typeof params.id !== "string" || params.id.length === 0) {
                return Promise.reject(createBridgeError("invalid_argument", "Invalid finish params"));
              }
              return sendRequest("finish", {
                type: "finish",
                id: params.id
              });
            },

            open: function open(params) {
              if (!params || typeof params !== "object" || typeof params.id !== "string" || params.id.length === 0) {
                return Promise.reject(createBridgeError("invalid_argument", "Invalid open params"));
              }
              return sendRequest("open", {
                type: "open",
                id: params.id
              });
            },

            abort: function abort(params) {
              if (!params || typeof params !== "object" || typeof params.id !== "string" || params.id.length === 0) {
                return Promise.reject(createBridgeError("invalid_argument", "Invalid abort params"));
              }
              return sendRequest("abort", {
                type: "abort",
                id: params.id
              });
            }
          });

          try {
            Object.defineProperty(window, "__codexhostMobileDownloads", {
              value: bridge,
              writable: false,
              configurable: false,
              enumerable: true
            });
          } catch (_e) {}
        })();
    """.trimIndent()
}
