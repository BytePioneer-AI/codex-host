package ai.bytepioneer.codexhost.android.core

internal object NativeBridgeScript {
    const val HOST_SWITCHER_BRIDGE_NAME: String = "__codexhostAndroidHostSwitcher"
    const val MOBILE_HOST_SWITCHER_BRIDGE_NAME: String = "__codexhostMobileHostSwitcher"
    const val HAPTICS_NATIVE_BRIDGE_NAME: String = "__codexhostAndroidHapticsNative"
    const val RELAY_CHANNEL_NAME: String = "__codexhostAndroidRelayChannel"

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
}
