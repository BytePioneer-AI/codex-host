import Foundation

public enum NativeBridgeScript {
    public static let messageHandlerName = "codexhostHostSwitcher"
    public static let notificationsMessageHandlerName = "codexhostNotifications"
    public static let downloadsMessageHandlerName = "codexhostDownloads"

    /// Generates a document-start script for the main frame that installs:
    /// - `window.__CODEXHOST_NATIVE_SHELL__ = true`
    /// - `window.__codexhostMobileHostSwitcher` and backward-compatible `window.__codexhostAndroidHostSwitcher`
    /// - `window.__codexhostMobileHaptics` (v1)
    /// - `window.__codexhostMobileVoiceRecorder` (v1)
    /// - `window.__codexhostNativeHeaderChrome` (v1)
    /// - `window.__codexhostNativeSelectionMenu` (v1)
    /// - Optional `window.__codexhostNativeKeyboard` (v1, phones only)
    /// - Optional `window.__codexhostMobileSettings` (v1, phones only)
    /// - `window.__codexhostMobileNotifications` (v1)
    /// - `window.__codexhostMobileDownloads` (v1)
    /// - Optional `window.__codexhostNativeRelayTransport` (v1, Relay v2 or official entry only)
    /// - Optional same-origin/port WebSocket guard complementing host-level `ProxyConfiguration`
    /// - Auth-status 401 observer (for direct sessions) so native shell can refresh expired cookies
    /// - DOM canvas background & dark-mode `MutationObserver` for status bar / backdrop sync
    public static func makeDocumentStartScript(
        initialHostName: String,
        allowedOrigins: [Origin],
        observeAuthStatus401: Bool = true,
        enableNativeRelayTransport: Bool = false,
        initialNotificationRegistrationJSON: String? = nil,
        stagedAttemptId: String? = nil,
        enableNativeSettings: Bool = false,
        enableKeyboardFollow: Bool = false
    ) -> String {
        let encodedHostName = jsonStringLiteral(initialHostName)
        let encodedStagedAttemptId = jsonStringLiteral(
            stagedAttemptId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        )
        let allowedWsOriginsJson = jsonStringArrayLiteral(
            allowedOrigins.map { origin in
                let wsScheme = origin.secure ? "wss" : "ws"
                let defaultPort = origin.secure ? 443 : 80
                if origin.port == defaultPort {
                    return "\(wsScheme)://\(origin.socketHost)"
                }
                return "\(wsScheme)://\(origin.socketHost):\(origin.port)"
            }
        )
        let handlerName = jsonStringLiteral(messageHandlerName)
        let notificationsHandlerName = jsonStringLiteral(notificationsMessageHandlerName)
        let downloadsHandlerName = jsonStringLiteral(downloadsMessageHandlerName)
        let observeAuthFlag = observeAuthStatus401 ? "true" : "false"
        let relayTransportSnippet = enableNativeRelayTransport ? makeRelayTransportSnippet() : ""
        let notificationsSnippet = makeMobileNotificationsSnippet(
            notificationsHandlerName: notificationsHandlerName,
            initialRegistrationJSON: initialNotificationRegistrationJSON
        )
        let downloadsSnippet = makeMobileDownloadsSnippet(
            downloadsHandlerName: downloadsHandlerName
        )
        let headerChromeSnippet = makeNativeHeaderChromeSnippet()
        let selectionMenuSnippet = makeNativeSelectionMenuSnippet()
        let keyboardSnippet = enableKeyboardFollow ? makeNativeKeyboardSnippet() : ""
        let voiceRecorderSnippet = makeMobileVoiceRecorderSnippet()
        let settingsSnippet = enableNativeSettings ? makeMobileSettingsSnippet() : ""

        return """
        (function () {
          if (window.top !== window) return;

          var currentHostName = \(encodedHostName);
          var stagedAttemptId = \(encodedStagedAttemptId);
          var handlerName = \(handlerName);
          var allowedWsOrigins = new Set(\(allowedWsOriginsJson));

          function postToNative(payload) {
            try {
              var handlers = window.webkit && window.webkit.messageHandlers;
              if (handlers && handlers[handlerName] && typeof handlers[handlerName].postMessage === "function") {
                handlers[handlerName].postMessage(payload);
              }
            } catch (_e) {}
          }

          window.__CODEXHOST_NATIVE_SHELL__ = true;
          window.__codexhostUpdateNativeHostName = function (nextName) {
            if (typeof nextName === "string") {
              currentHostName = nextName;
            }
          };

          var bridge = Object.freeze({
            getCurrentHostName: function () {
              return currentHostName;
            },
            getStagedAttemptId: function () {
              return stagedAttemptId;
            },
            clearStagedAttempt: function (attemptId) {
              if (typeof attemptId !== "string" || !attemptId) return;
              if (stagedAttemptId === attemptId) {
                stagedAttemptId = "";
              }
              postToNative({
                action: "clearStagedAttempt",
                attemptId: attemptId
              });
            },
            openHostSwitcher: function () {
              postToNative({ action: "openHostSwitcher" });
            },
            hardReload: function () {
              postToNative({ action: "hardReload" });
            },
            registerMounted: function () {
              postToNative({ action: "registerMounted" });
            },
            updateSystemBarsTheme: function (backgroundColor, isDark, themeSource) {
              var payload = {
                action: "updateSystemBarsTheme",
                backgroundColor: typeof backgroundColor === "string" ? backgroundColor : "",
                isDark: !!isDark
              };
              if (themeSource === "light" || themeSource === "dark" || themeSource === "system") {
                payload.themeSource = themeSource;
              }
              postToNative(payload);
            },
            notifyOfficialRelayHint: function (hostId, nextRelayUrl) {
              if (typeof hostId !== "string" || typeof nextRelayUrl !== "string") return;
              postToNative({
                action: "notifyOfficialRelayHint",
                hostId: hostId,
                nextRelayUrl: nextRelayUrl
              });
            },
            notifySessionReady: function (hostId, relayUrl, attemptId) {
              if (typeof hostId !== "string") return;
              var payload = {
                action: "notifySessionReady",
                hostId: hostId,
                relayUrl: typeof relayUrl === "string" ? relayUrl : ""
              };
              if (typeof attemptId === "string" && attemptId) {
                payload.attemptId = attemptId;
                if (stagedAttemptId === attemptId) {
                  stagedAttemptId = "";
                }
              }
              postToNative(payload);
            }
          });

          window.__codexhostMobileHostSwitcher = bridge;
          if (!window.__codexhostAndroidHostSwitcher) {
            window.__codexhostAndroidHostSwitcher = bridge;
          }

          var hapticsBridge = Object.freeze({
            version: 1,
            impact: function (style) {
              var s = style === "light" || style === "medium" || style === "heavy" ? style : "light";
              postToNative({ action: "haptics", kind: "impact", style: s });
            },
            selection: function () {
              postToNative({ action: "haptics", kind: "selection" });
            },
            notification: function (type) {
              if (type !== "success" && type !== "warning" && type !== "error") return;
              postToNative({ action: "haptics", kind: "notification", type: type });
            }
          });
          try {
            Object.defineProperty(window, "__codexhostMobileHaptics", {
              value: hapticsBridge,
              writable: false,
              configurable: false,
              enumerable: true
            });
          } catch (_e) {
            window.__codexhostMobileHaptics = hapticsBridge;
          }

        \(headerChromeSnippet)

        \(selectionMenuSnippet)

        \(keyboardSnippet)

        \(voiceRecorderSnippet)

        \(settingsSnippet)

        \(notificationsSnippet)

        \(downloadsSnippet)

        \(relayTransportSnippet)

          if (allowedWsOrigins.size > 0 && typeof window.WebSocket === "function" && !window.__codexhostWsGuardInstalled) {
            window.__codexhostWsGuardInstalled = true;
            var NativeWebSocket = window.WebSocket;
            function normalizeWsOrigin(rawUrl) {
              var parsed = new URL(String(rawUrl), window.location.href);
              var protocol = parsed.protocol.toLowerCase();
              if (protocol !== "ws:" && protocol !== "wss:") return null;
              var defaultPort = protocol === "wss:" ? "443" : "80";
              var port = parsed.port && parsed.port !== defaultPort ? ":" + parsed.port : "";
              return protocol + "//" + parsed.hostname.toLowerCase() + port;
            }
            function GuardedWebSocket(url, protocols) {
              var normalized = null;
              try {
                normalized = normalizeWsOrigin(url);
              } catch (_e) {
                normalized = null;
              }
              if (!normalized || !allowedWsOrigins.has(normalized)) {
                throw new DOMException("Blocked cross-origin WebSocket connection", "SecurityError");
              }
              if (arguments.length > 1) {
                return new NativeWebSocket(url, protocols);
              }
              return new NativeWebSocket(url);
            }
            GuardedWebSocket.prototype = NativeWebSocket.prototype;
            GuardedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
            GuardedWebSocket.OPEN = NativeWebSocket.OPEN;
            GuardedWebSocket.CLOSING = NativeWebSocket.CLOSING;
            GuardedWebSocket.CLOSED = NativeWebSocket.CLOSED;
            window.WebSocket = GuardedWebSocket;
          }

          if (\(observeAuthFlag) && typeof window.fetch === "function" && !window.__codexhostAuthFetchObserverInstalled) {
            window.__codexhostAuthFetchObserverInstalled = true;
            var nativeFetch = window.fetch.bind(window);
            window.fetch = function (input, init) {
              var requestUrl = "";
              try {
                var raw = typeof input === "string" ? input : (input && input.url ? input.url : "");
                requestUrl = new URL(raw, window.location.href).pathname;
              } catch (_e) {}
              return nativeFetch(input, init).then(function (response) {
                if (requestUrl === "/api/auth/status" && response && response.status === 401) {
                  postToNative({ action: "authUnauthorized" });
                }
                return response;
              });
            };
          }

          if (!window.__codexhostThemeSyncInstalled) {
            window.__codexhostThemeSyncInstalled = true;
            var lastPayload = "";
            var scheduled = false;

            function isVisibleColor(color) {
              if (!color) return false;
              var trimmed = String(color).trim();
              if (!trimmed || trimmed.toLowerCase() === "transparent") return false;
              var match = trimmed.match(/^rgba?\\(\\s*[\\d.]+%?(?:[\\s,]+[\\d.]+%?){2}(?:\\s*[,/]\\s*([\\d.]+%?))?\\s*\\)$/i);
              if (!match || match[1] === undefined) return true;
              var alpha = match[1].endsWith("%") ? parseFloat(match[1]) / 100 : parseFloat(match[1]);
              return !isNaN(alpha) && alpha > 0;
            }

            function readMetaThemeColor() {
              var head = document.head;
              if (!head) return "";
              var metas = head.querySelectorAll('meta[name="theme-color"]');
              for (var i = 0; i < metas.length; i++) {
                var meta = metas[i];
                var media = meta.getAttribute("media");
                if (media && typeof window.matchMedia === "function" && !window.matchMedia(media).matches) {
                  continue;
                }
                var content = (meta.getAttribute("content") || "").trim();
                if (isVisibleColor(content)) return content;
              }
              return "";
            }

            function readThemeSource() {
              var root = document.documentElement;
              var source = root && root.getAttribute("data-ds-theme-source");
              if (source === "light" || source === "dark" || source === "system") return source;
              var dataTheme = root && root.getAttribute("data-theme");
              if (dataTheme === "light" || dataTheme === "dark") return dataTheme;
              var body = document.body;
              if (body && body.hasAttribute("data-ds-dark-theme")) return "dark";
              return "system";
            }

            function detectDark() {
              var root = document.documentElement;
              var body = document.body;
              if (body && body.hasAttribute("data-ds-dark-theme")) return true;
              var rootScheme = root && root.style && root.style.colorScheme;
              if (rootScheme === "dark") return true;
              if (rootScheme === "light") return false;
              var source = root && root.getAttribute("data-ds-theme-source");
              if (source === "dark") return true;
              if (source === "light") return false;
              var dataTheme = root && root.getAttribute("data-theme");
              if (dataTheme === "dark") return true;
              if (dataTheme === "light") return false;
              return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
            }

            function readBackgroundColor() {
              try {
                var body = document.body;
                if (body) {
                  var bodyBg = window.getComputedStyle(body).backgroundColor;
                  if (isVisibleColor(bodyBg)) return bodyBg;
                }
                var metaColor = readMetaThemeColor();
                if (metaColor) return metaColor;
                var root = document.documentElement;
                if (root) {
                  var rootBg = window.getComputedStyle(root).backgroundColor;
                  if (isVisibleColor(rootBg)) return rootBg;
                }
              } catch (_e) {}
              return readMetaThemeColor();
            }

            function syncNow() {
              scheduled = false;
              var color = readBackgroundColor();
              var dark = detectDark();
              var themeSource = readThemeSource();
              var key = color + "|" + (dark ? "1" : "0") + "|" + themeSource;
              if (key === lastPayload) return;
              lastPayload = key;
              bridge.updateSystemBarsTheme(color, dark, themeSource);
            }

            function scheduleSync() {
              if (scheduled) return;
              scheduled = true;
              if (typeof window.requestAnimationFrame === "function") {
                window.requestAnimationFrame(syncNow);
              } else {
                window.setTimeout(syncNow, 16);
              }
            }

            function attachObservers() {
              var root = document.documentElement;
              if (!root || typeof MutationObserver !== "function") {
                scheduleSync();
                return;
              }
              var observer = new MutationObserver(scheduleSync);
              observer.observe(root, {
                attributes: true,
                attributeFilter: ["style", "class", "data-ds-theme-source", "data-theme"]
              });
              var observedBody = null;
              var observedHead = null;
              function observeBody() {
                if (document.body && document.body !== observedBody) {
                  observedBody = document.body;
                  observer.observe(observedBody, {
                    attributes: true,
                    attributeFilter: ["style", "class", "data-ds-dark-theme"]
                  });
                }
              }
              function observeHead() {
                if (document.head && document.head !== observedHead) {
                  observedHead = document.head;
                  observer.observe(observedHead, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ["content", "media"]
                  });
                }
              }
              observeHead();
              observeBody();
              if (!observedBody || !observedHead) {
                var docObserver = new MutationObserver(function () {
                  observeHead();
                  observeBody();
                  if (observedHead && observedBody) docObserver.disconnect();
                  scheduleSync();
                });
                docObserver.observe(root, { childList: true });
              }
              if (typeof window.matchMedia === "function") {
                var mq = window.matchMedia("(prefers-color-scheme: dark)");
                if (typeof mq.addEventListener === "function") {
                  mq.addEventListener("change", scheduleSync);
                }
              }
              window.addEventListener("load", scheduleSync, { once: true });
              scheduleSync();
            }

            if (document.readyState === "loading") {
              document.addEventListener("DOMContentLoaded", attachObservers, { once: true });
            } else {
              attachObservers();
            }
          }
        })();
        """
    }

    private static func makeMobileVoiceRecorderSnippet() -> String {
        """
          if (!window.__codexhostMobileVoiceRecorder) {
            var voiceReqSeq = 0;
            var pendingVoiceRequests = new Map();
            var voiceLevelListeners = new Set();
            var voiceErrorListeners = new Set();
            var voiceFinishedListeners = new Set();

            function makeVoiceRecorderError(code, message) {
              var normalizedCode = typeof code === "string" && code ? code : "record_failed";
              var err = new Error(typeof message === "string" && message ? message : normalizedCode);
              err.code = normalizedCode;
              return err;
            }

            window.__codexhostDispatchVoiceRecorderEvent = function (payload) {
              if (!payload || typeof payload !== "object") return;
              var type = payload.type;

              if (type === "startResult" || type === "stopResult" || type === "cancelResult") {
                var requestId = typeof payload.requestId === "string" ? payload.requestId : "";
                if (!requestId) return;
                var pending = pendingVoiceRequests.get(requestId);
                if (!pending) return;
                pendingVoiceRequests.delete(requestId);

                if (type === "startResult") {
                  if (payload.ok) {
                    pending.resolve();
                  } else {
                    pending.reject(makeVoiceRecorderError(payload.code, payload.message));
                  }
                  return;
                }

                if (type === "stopResult") {
                  if (payload.ok) {
                    pending.resolve({
                      audioBase64: typeof payload.audioBase64 === "string" ? payload.audioBase64 : "",
                      mimeType: typeof payload.mimeType === "string" ? payload.mimeType : "audio/mp4"
                    });
                  } else {
                    pending.reject(makeVoiceRecorderError(payload.code, payload.message));
                  }
                  return;
                }

                if (payload.ok !== false) {
                  pending.resolve();
                } else {
                  pending.reject(makeVoiceRecorderError(payload.code, payload.message));
                }
                return;
              }

              if (type === "captureFinished") {
                if (!Number.isFinite(payload.seconds) || payload.seconds < 0) return;
                Array.from(voiceFinishedListeners).forEach(function (listener) {
                  try { listener(Math.floor(payload.seconds)); } catch (_e) {}
                });
                return;
              }

              if (type === "level") {
                if (typeof payload.level !== "number" || !isFinite(payload.level)) return;
                var clamped = Math.max(0, Math.min(1, payload.level));
                var levelSnapshot = Array.from(voiceLevelListeners);
                for (var i = 0; i < levelSnapshot.length; i++) {
                  try { levelSnapshot[i](clamped); } catch (_e) {}
                }
                return;
              }

              if (type === "error") {
                var errCode = typeof payload.code === "string" && payload.code ? payload.code : "record_failed";
                var errPayload = { code: errCode };
                if (typeof payload.message === "string" && payload.message) {
                  errPayload.message = payload.message;
                }
                var errorSnapshot = Array.from(voiceErrorListeners);
                for (var j = 0; j < errorSnapshot.length; j++) {
                  try { errorSnapshot[j](errPayload); } catch (_e) {}
                }
              }
            };

            var voiceRecorderBridge = Object.freeze({
              version: 1,
              start: function (options) {
                return new Promise(function (resolve, reject) {
                  var id = "vr_" + (++voiceReqSeq);
                  var format = options && options.audioFormat === "wav" ? "wav" : "native";
                  pendingVoiceRequests.set(id, { resolve: resolve, reject: reject });
                  postToNative({
                    action: "voiceRecorderStart",
                    requestId: id,
                    audioFormat: format
                  });
                });
              },
              stop: function () {
                return new Promise(function (resolve, reject) {
                  var id = "vr_" + (++voiceReqSeq);
                  pendingVoiceRequests.set(id, { resolve: resolve, reject: reject });
                  postToNative({
                    action: "voiceRecorderStop",
                    requestId: id
                  });
                });
              },
              cancel: function () {
                return new Promise(function (resolve, reject) {
                  var id = "vr_" + (++voiceReqSeq);
                  pendingVoiceRequests.set(id, { resolve: resolve, reject: reject });
                  postToNative({
                    action: "voiceRecorderCancel",
                    requestId: id
                  });
                });
              },
              onCaptureFinished: function (listener) {
                if (typeof listener !== "function") return function () {};
                voiceFinishedListeners.add(listener);
                return function () { voiceFinishedListeners.delete(listener); };
              },
              onLevel: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                voiceLevelListeners.add(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  voiceLevelListeners.delete(listener);
                };
              },
              onError: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                voiceErrorListeners.add(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  voiceErrorListeners.delete(listener);
                };
              }
            });

            try {
              Object.defineProperty(window, "__codexhostMobileVoiceRecorder", {
                value: voiceRecorderBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostMobileVoiceRecorder = voiceRecorderBridge;
            }
          }
        """
    }

    private static func makeNativeHeaderChromeSnippet() -> String {
        """
          if (!window.__codexhostNativeHeaderChrome) {
            var headerChromeActionListeners = [];
            var headerChromeTransitionListeners = [];

            window.__codexhostDispatchHeaderChromeAction = function (ev) {
              if (!ev || typeof ev !== "object" || typeof ev.id !== "string" || !ev.id) return;
              var action = { id: ev.id };
              var snapshot = headerChromeActionListeners.slice();
              for (var i = 0; i < snapshot.length; i++) {
                try { snapshot[i](action); } catch (_e) {}
              }
            };

            window.__codexhostDispatchHeaderChromeTransition = function (ev) {
              if (!ev || typeof ev !== "object" || typeof ev.suspended !== "boolean") return;
              var state = { suspended: ev.suspended };
              var snapshot = headerChromeTransitionListeners.slice();
              for (var i = 0; i < snapshot.length; i++) {
                try { snapshot[i](state); } catch (_e) {}
              }
            };

            var headerChromeBridge = Object.freeze({
              version: 1,
              platform: "ios",
              hideSafe: true,
              update: function (state) {
                postToNative({
                  action: "updateHeaderChrome",
                  state: state && typeof state === "object" ? state : { visible: false }
                });
              },
              onAction: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                headerChromeActionListeners.push(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = headerChromeActionListeners.indexOf(listener);
                  if (idx >= 0) headerChromeActionListeners.splice(idx, 1);
                };
              },
              onTransitionState: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                headerChromeTransitionListeners.push(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = headerChromeTransitionListeners.indexOf(listener);
                  if (idx >= 0) headerChromeTransitionListeners.splice(idx, 1);
                };
              }
            });

            try {
              Object.defineProperty(window, "__codexhostNativeHeaderChrome", {
                value: headerChromeBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostNativeHeaderChrome = headerChromeBridge;
            }
          }
        """
    }

    private static func makeNativeSelectionMenuSnippet() -> String {
        """
          if (!window.__codexhostNativeSelectionMenu) {
            var selectionMenuListeners = [];

            window.__codexhostDispatchSelectionMenuAction = function (ev) {
              if (!ev || typeof ev !== "object" || typeof ev.id !== "string" || !ev.id) return;
              var action = { id: ev.id };
              var snapshot = selectionMenuListeners.slice();
              for (var i = 0; i < snapshot.length; i++) {
                try { snapshot[i](action); } catch (_e) {}
              }
            };

            var selectionMenuBridge = Object.freeze({
              version: 1,
              update: function (items) {
                var list = [];
                if (Array.isArray(items)) {
                  for (var i = 0; i < items.length; i++) {
                    var item = items[i];
                    if (item && typeof item.id === "string" && typeof item.label === "string") {
                      list.push({ id: item.id, label: item.label });
                    }
                  }
                }
                postToNative({ action: "updateSelectionMenu", items: list });
              },
              onAction: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                selectionMenuListeners.push(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = selectionMenuListeners.indexOf(listener);
                  if (idx >= 0) selectionMenuListeners.splice(idx, 1);
                };
              }
            });

            try {
              Object.defineProperty(window, "__codexhostNativeSelectionMenu", {
                value: selectionMenuBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostNativeSelectionMenu = selectionMenuBridge;
            }
          }
        """
    }

    private static func makeMobileNotificationsSnippet(
        notificationsHandlerName: String,
        initialRegistrationJSON: String?
    ) -> String {
        let initialRegLiteral: String
        if let initialRegistrationJSON, !initialRegistrationJSON.isEmpty {
            initialRegLiteral = "(function(){try{return JSON.parse(\(jsonStringLiteral(initialRegistrationJSON)));}catch(_e){return null;}})()"
        } else {
            initialRegLiteral = "null"
        }
        return """
          if (!window.__codexhostMobileNotifications) {
            var notifHandlerName = \(notificationsHandlerName);
            var latestRegistration = \(initialRegLiteral);
            var pendingNotificationClick = null;
            var activeNotificationClick = null;
            var registrationListeners = [];
            var testRequestListeners = [];
            var notificationClickListeners = [];

            function postNotificationToNative(payload) {
              try {
                var handlers = window.webkit && window.webkit.messageHandlers;
                if (handlers && handlers[notifHandlerName] && typeof handlers[notifHandlerName].postMessage === "function") {
                  handlers[notifHandlerName].postMessage(payload);
                }
              } catch (_e) {}
            }

            window.__codexhostDispatchNotificationEvent = function (ev) {
              if (!ev || typeof ev !== "object") return;
              if (ev.type === "registration") {
                latestRegistration = ev.payload || null;
                if (latestRegistration !== null) {
                  var regSnapshot = registrationListeners.slice();
                  for (var i = 0; i < regSnapshot.length; i++) {
                    try { regSnapshot[i](latestRegistration); } catch (_e) {}
                  }
                }
                return;
              }
              if (ev.type === "testRequest") {
                var testPayload = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
                var testSnapshot = testRequestListeners.slice();
                for (var j = 0; j < testSnapshot.length; j++) {
                  try { testSnapshot[j](testPayload); } catch (_e) {}
                }
                return;
              }
              if (ev.type === "notificationClick") {
                var clickPayload = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
                var deliveryId = clickPayload.deliveryId;
                var click = {
                  payload: clickPayload,
                  confirm: function (result) {
                    if (activeNotificationClick !== click || (result !== "opened" && result !== "cancelled")) return;
                    activeNotificationClick = null;
                    postNotificationToNative({action: "notificationClickReceipt", deliveryId: deliveryId, result: result});
                  }
                };
                activeNotificationClick = click;
                if (notificationClickListeners.length > 0) {
                  pendingNotificationClick = null;
                  var clickSnapshot = notificationClickListeners.slice();
                  var delivered = false;
                  for (var k = 0; k < clickSnapshot.length; k++) {
                    try { clickSnapshot[k](click); delivered = true; } catch (_e) {}
                  }
                  return delivered;
                } else {
                  pendingNotificationClick = click;
                  return true;
                }
              }
            };

            var notificationsBridge = Object.freeze({
              version: 1,
              openSettings: function () {
                postNotificationToNative({ action: "openSettings" });
              },
              onRegistrationChange: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                registrationListeners.push(listener);
                if (latestRegistration !== null) {
                  try { listener(latestRegistration); } catch (_e) {}
                }
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = registrationListeners.indexOf(listener);
                  if (idx >= 0) registrationListeners.splice(idx, 1);
                };
              },
              onTestRequest: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                testRequestListeners.push(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = testRequestListeners.indexOf(listener);
                  if (idx >= 0) testRequestListeners.splice(idx, 1);
                };
              },
              reportTestResult: function (result) {
                var ok = !!(result && result.ok);
                var sent = result && typeof result.sent === "number" && isFinite(result.sent) ? Math.trunc(result.sent) : 0;
                var reason = result && typeof result.reason === "string" ? result.reason : "";
                var payload = { action: "reportTestResult", ok: ok, sent: sent };
                if (reason) payload.reason = reason;
                postNotificationToNative(payload);
              },
              reportRegistrationSync: function (result) {
                var ok = !!(result && result.ok);
                var reason = result && typeof result.reason === "string" ? result.reason : "";
                var hostId = result && typeof result.hostId === "string" ? result.hostId.trim() : "";
                var syncAction = result && typeof result.action === "string" ? result.action.trim() : "";
                var requestId = result && typeof result.requestId === "string" ? result.requestId.trim() : "";
                var payload = { action: "reportRegistrationSync", ok: ok };
                if (reason) payload.reason = reason;
                if (hostId) payload.hostId = hostId;
                if (syncAction) payload.syncAction = syncAction;
                if (requestId) payload.requestId = requestId;
                postNotificationToNative(payload);
              },
              onNotificationClick: function (listener, protocol) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                function deliver(click) {
                  click.legacy = protocol !== "receipts:v2";
                  listener(click.payload, click.confirm);
                }
                notificationClickListeners.push(deliver);
                if (pendingNotificationClick !== null) {
                  var queued = pendingNotificationClick;
                  pendingNotificationClick = null;
                  try { deliver(queued); } catch (_e) {}
                }
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = notificationClickListeners.indexOf(deliver);
                  if (idx >= 0) notificationClickListeners.splice(idx, 1);
                };
              },
              updateForegroundState: function (state) {
                if (!state || typeof state !== "object") return;
                var payload = {
                  action: "updateForegroundState",
                  activeSessionId: typeof state.activeSessionId === "string" ? state.activeSessionId : "",
                  activeRoomId: typeof state.activeRoomId === "string" ? state.activeRoomId : "",
                  unreadCount: typeof state.unreadCount === "number" && isFinite(state.unreadCount) ? Math.max(0, Math.trunc(state.unreadCount)) : 0,
                  runningCount: typeof state.runningCount === "number" && isFinite(state.runningCount) ? Math.max(0, Math.trunc(state.runningCount)) : 0,
                  pendingCount: typeof state.pendingCount === "number" && isFinite(state.pendingCount) ? Math.max(0, Math.trunc(state.pendingCount)) : 0,
                  phase: typeof state.phase === "string" ? state.phase : "idle",
                  title: typeof state.title === "string" ? state.title : "",
                  subtitle: typeof state.subtitle === "string" ? state.subtitle : "",
                  sessionId: typeof state.sessionId === "string" ? state.sessionId : "",
                  roomId: typeof state.roomId === "string" ? state.roomId : ""
                };
                postNotificationToNative(payload);
                // Older Web clients report their visible target but have no navigation receipts.
                var click = activeNotificationClick;
                if (click && click.legacy && (click.payload.roomId
                  ? click.payload.roomId === payload.activeRoomId
                  : click.payload.sessionId && click.payload.sessionId === payload.activeSessionId)) {
                  click.confirm("opened");
                }
              }
            });

            try {
              Object.defineProperty(window, "__codexhostMobileNotifications", {
                value: notificationsBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostMobileNotifications = notificationsBridge;
            }
          }
        """
    }

    private static func makeMobileDownloadsSnippet(downloadsHandlerName: String) -> String {
        """
          if (!window.__codexhostMobileDownloads) {
            var downloadsHandlerName = \(downloadsHandlerName);

            function invokeDownloadsNative(payload) {
              try {
                var handlers = window.webkit && window.webkit.messageHandlers;
                var handler = handlers && handlers[downloadsHandlerName];
                if (!handler || typeof handler.postMessage !== "function") {
                  return Promise.reject(new Error("Native download bridge is unavailable"));
                }
                return Promise.resolve(handler.postMessage(payload));
              } catch (err) {
                return Promise.reject(err instanceof Error ? err : new Error(String(err)));
              }
            }

            var downloadsBridge = Object.freeze({
              version: 1,
              platform: "ios",
              begin: function (params) {
                if (!params || typeof params !== "object" || typeof params.id !== "string" || !params.id || typeof params.fileName !== "string") {
                  return Promise.reject(new TypeError("Invalid begin download params"));
                }
                var payload = {
                  action: "begin",
                  id: params.id,
                  fileName: params.fileName
                };
                if (typeof params.mimeType === "string" && params.mimeType.length > 0) {
                  payload.mimeType = params.mimeType;
                }
                if (typeof params.totalBytes === "number" && isFinite(params.totalBytes) && params.totalBytes >= 0) {
                  payload.totalBytes = Math.trunc(params.totalBytes);
                }
                return invokeDownloadsNative(payload).then(function () {
                  return undefined;
                });
              },
              writeChunk: function (params) {
                if (!params || typeof params !== "object" || typeof params.id !== "string" || !params.id || typeof params.dataBase64 !== "string") {
                  return Promise.reject(new TypeError("Invalid writeChunk params"));
                }
                return invokeDownloadsNative({
                  action: "writeChunk",
                  id: params.id,
                  dataBase64: params.dataBase64
                }).then(function () {
                  return undefined;
                });
              },
              finish: function (params) {
                if (!params || typeof params !== "object" || typeof params.id !== "string" || !params.id) {
                  return Promise.reject(new TypeError("Invalid finish download params"));
                }
                return invokeDownloadsNative({
                  action: "finish",
                  id: params.id
                }).then(function (res) {
                  var out = {
                    destination: "share_sheet",
                    canOpen: true
                  };
                  if (res && typeof res === "object" && typeof res.savedPath === "string" && res.savedPath.length > 0) {
                    out.savedPath = res.savedPath;
                  }
                  return out;
                });
              },
              open: function (params) {
                if (!params || typeof params !== "object" || typeof params.id !== "string" || !params.id) {
                  return Promise.reject(new TypeError("Invalid open download params"));
                }
                return invokeDownloadsNative({
                  action: "open",
                  id: params.id
                }).then(function () {
                  return undefined;
                });
              },
              abort: function (params) {
                if (!params || typeof params !== "object" || typeof params.id !== "string" || !params.id) {
                  return Promise.reject(new TypeError("Invalid abort download params"));
                }
                return invokeDownloadsNative({
                  action: "abort",
                  id: params.id
                }).then(function () {
                  return undefined;
                });
              }
            });

            try {
              Object.defineProperty(window, "__codexhostMobileDownloads", {
                value: downloadsBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostMobileDownloads = downloadsBridge;
            }
          }
        """
    }

    private static func makeRelayTransportSnippet() -> String {
        """
          if (!window.__codexhostNativeRelayTransport) {
            // A navigation can reuse request IDs while WebKit still holds the previous document's events.
            var docId = (function () {
              if (window.crypto && typeof window.crypto.getRandomValues === "function") {
                return window.crypto.getRandomValues(new Uint32Array(4)).join("-");
              }
              return Date.now() + "-" + Math.random() + "-" + Math.random();
            })();
            var fetchSeq = 0;
            var wsSeq = 0;
            var pendingFetches = new Map();
            var wsSlots = new Map();

            function deliverWsEvent(handlers, ev) {
              if (!handlers || !ev) return;
              try {
                if (ev.type === "wsOpen") {
                  if (typeof handlers.onOpen === "function") {
                    handlers.onOpen({ protocol: typeof ev.protocol === "string" ? ev.protocol : "" });
                  }
                } else if (ev.type === "wsMessage") {
                  if (typeof handlers.onMessage === "function") {
                    if (ev.kind === "binary") {
                      handlers.onMessage({ kind: "binary", base64Data: typeof ev.base64Data === "string" ? ev.base64Data : "" });
                    } else {
                      handlers.onMessage({ kind: "text", data: typeof ev.data === "string" ? ev.data : "" });
                    }
                  }
                } else if (ev.type === "wsError") {
                  if (typeof handlers.onError === "function") {
                    handlers.onError({ message: typeof ev.message === "string" ? ev.message : "Relay WebSocket error" });
                  }
                } else if (ev.type === "wsClose") {
                  if (typeof handlers.onClose === "function") {
                    handlers.onClose({
                      code: typeof ev.code === "number" ? ev.code : 1006,
                      reason: typeof ev.reason === "string" ? ev.reason : "",
                      wasClean: !!ev.wasClean
                    });
                  }
                }
              } catch (_e) {}
            }

            function postRelayCommand(payload) {
              payload.docId = docId;
              postToNative(payload);
            }

            window.__codexhostDispatchRelayEvent = function (ev) {
              if (!ev || typeof ev !== "object" || ev.docId !== docId) return;
              var id = typeof ev.id === "string" ? ev.id : "";
              if (!id) return;

              if (ev.type === "fetchResolve" || ev.type === "fetchReject") {
                var pending = pendingFetches.get(id);
                if (!pending) return;
                pendingFetches.delete(id);
                if (ev.type === "fetchResolve") {
                  pending.resolve({
                    status: typeof ev.status === "number" ? ev.status : 0,
                    bodyText: typeof ev.bodyText === "string" ? ev.bodyText : ""
                  });
                } else {
                  pending.reject(new Error(typeof ev.message === "string" ? ev.message : "Native relay fetch failed"));
                }
                return;
              }

              var slot = wsSlots.get(id);
              if (!slot) return;
              if (ev.type === "wsClose") {
                slot.closed = true;
              }
              if (slot.subscribers.length > 0) {
                var snapshot = slot.subscribers.slice();
                if (slot.closed) {
                  if (slot.cleanupTimer) {
                    window.clearTimeout(slot.cleanupTimer);
                    slot.cleanupTimer = null;
                  }
                  wsSlots.delete(id);
                }
                for (var i = 0; i < snapshot.length; i++) {
                  deliverWsEvent(snapshot[i], ev);
                }
              } else {
                slot.queue.push(ev);
                if (slot.closed && !slot.cleanupTimer) {
                  slot.cleanupTimer = window.setTimeout(function () {
                    var current = wsSlots.get(id);
                    if (current && current.closed && current.subscribers.length === 0) {
                      wsSlots.delete(id);
                    }
                  }, 30000);
                }
              }
            };

            window.__codexhostDispatchRelayEvents = function (events) {
              if (!Array.isArray(events)) return;
              for (var i = 0; i < events.length; i++) {
                try { window.__codexhostDispatchRelayEvent(events[i]); } catch (_e) {}
              }
            };

            var relayBridge = Object.freeze({
              version: 1,
              supportsPinnedIp: true,
              fetchJson: function (req) {
                return new Promise(function (resolve, reject) {
                  if (!req || typeof req !== "object" || typeof req.url !== "string") {
                    reject(new TypeError("Invalid fetchJson request"));
                    return;
                  }
                  if (req.pin !== undefined && req.pin !== null && typeof req.pin !== "string") {
                    reject(new TypeError("Invalid pin"));
                    return;
                  }
                  var id = "rf_" + (++fetchSeq);
                  pendingFetches.set(id, { resolve: resolve, reject: reject });
                  var payload = {
                    action: "relayFetchJson",
                    id: id,
                    url: req.url
                  };
                  if (typeof req.pin === "string" && req.pin.length > 0) payload.pin = req.pin;
                  if (typeof req.timeoutMs === "number" && isFinite(req.timeoutMs)) payload.timeoutMs = Math.round(req.timeoutMs);
                  if (req.headers && typeof req.headers === "object") {
                    var cleanHeaders = {};
                    var keys = Object.keys(req.headers);
                    for (var i = 0; i < keys.length; i++) {
                      var k = keys[i];
                      var v = req.headers[k];
                      if (typeof v === "string") cleanHeaders[k] = v;
                    }
                    payload.headers = cleanHeaders;
                  }
                  postRelayCommand(payload);
                });
              },
              openWebSocket: function (req, handlers) {
                var id = "rws_" + (++wsSeq);
                var slot = {
                  subscribers: [],
                  queue: [],
                  closed: false,
                  cleanupTimer: null
                };
                if (handlers && typeof handlers === "object") {
                  slot.subscribers.push(handlers);
                }
                wsSlots.set(id, slot);
                var invalidPin = req && req.pin !== undefined && req.pin !== null && typeof req.pin !== "string";
                var invalidProtocols = req && req.protocols !== undefined && req.protocols !== null &&
                  (!Array.isArray(req.protocols) || req.protocols.some(function (p) { return typeof p !== "string"; }));
                if (!req || typeof req !== "object" || typeof req.url !== "string" || invalidPin || invalidProtocols) {
                  Promise.resolve().then(function () {
                    window.__codexhostDispatchRelayEvent({ type: "wsError", docId: docId, id: id, message: "policy_violation" });
                    window.__codexhostDispatchRelayEvent({ type: "wsClose", docId: docId, id: id, code: 1008, reason: "policy_violation", wasClean: false });
                  });
                  return id;
                }
                var payload = {
                  action: "relayWsOpen",
                  id: id,
                  url: req.url
                };
                if (typeof req.pin === "string" && req.pin.length > 0) payload.pin = req.pin;
                if (Array.isArray(req.protocols)) payload.protocols = req.protocols.slice();
                postRelayCommand(payload);
                return id;
              },
              subscribeWebSocket: function (id, handlers) {
                if (typeof id !== "string" || !handlers || typeof handlers !== "object") {
                  return function () {};
                }
                var slot = wsSlots.get(id);
                if (!slot) {
                  return function () {};
                }
                if (slot.cleanupTimer) {
                  window.clearTimeout(slot.cleanupTimer);
                  slot.cleanupTimer = null;
                }
                slot.subscribers.push(handlers);
                if (slot.queue.length > 0) {
                  var buffered = slot.queue.splice(0, slot.queue.length);
                  for (var i = 0; i < buffered.length; i++) {
                    if (slot.subscribers.indexOf(handlers) < 0) break;
                    deliverWsEvent(handlers, buffered[i]);
                  }
                }
                if (slot.closed && slot.queue.length === 0) {
                  wsSlots.delete(id);
                }
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = slot.subscribers.indexOf(handlers);
                  if (idx >= 0) {
                    slot.subscribers.splice(idx, 1);
                  }
                };
              },
              sendWebSocketText: function (id, data) {
                if (typeof id !== "string" || typeof data !== "string" || !wsSlots.has(id)) return;
                postRelayCommand({
                  action: "relayWsSendText",
                  id: id,
                  data: data
                });
              },
              sendWebSocketBinary: function (id, base64Data) {
                if (typeof id !== "string" || typeof base64Data !== "string" || !wsSlots.has(id)) return;
                postRelayCommand({
                  action: "relayWsSendBinary",
                  id: id,
                  base64Data: base64Data
                });
              },
              closeWebSocket: function (id, code, reason) {
                if (typeof id !== "string") return;
                var payload = {
                  action: "relayWsClose",
                  id: id
                };
                if (typeof code === "number" && isFinite(code)) payload.code = Math.trunc(code);
                if (typeof reason === "string") payload.reason = reason;
                postRelayCommand(payload);
              }
            });
            try {
              Object.defineProperty(window, "__codexhostNativeRelayTransport", {
                value: relayBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostNativeRelayTransport = relayBridge;
            }
          }
        """
    }

    public static func makeHostNameUpdateScript(_ hostName: String) -> String {
        "window.__codexhostUpdateNativeHostName && window.__codexhostUpdateNativeHostName(\(jsonStringLiteral(hostName)));"
    }

    public static func makeHeaderChromeActionDispatchScript(actionId: String) -> String {
        "window.__codexhostDispatchHeaderChromeAction && window.__codexhostDispatchHeaderChromeAction({id:\(jsonStringLiteral(actionId))});"
    }

    public static func makeSelectionMenuActionDispatchScript(actionId: String) -> String {
        "window.__codexhostDispatchSelectionMenuAction && window.__codexhostDispatchSelectionMenuAction({id:\(jsonStringLiteral(actionId))});"
    }

    public static func makeHeaderChromeTransitionStateScript(suspended: Bool) -> String {
        "window.__codexhostDispatchHeaderChromeTransition && window.__codexhostDispatchHeaderChromeTransition({suspended:\(suspended ? "true" : "false")});"
    }

    public static func makeHeaderChromeResyncScript() -> String {
        "window.dispatchEvent(new Event(\"codexhost:native-header-chrome-resync\"));window.dispatchEvent(new Event(\"resize\"));"
    }

    public static func makeRelayEventDispatchScript(payloadJSON: String) -> String {
        "window.__codexhostDispatchRelayEvent && window.__codexhostDispatchRelayEvent(\(payloadJSON));"
    }

    /// One script for every relay event that arrived in the same main-queue turn, so a burst of
    /// WebSocket frames costs one WebContent round trip and one parse instead of one per frame.
    public static func makeRelayEventBatchDispatchScript(payloadJSONs: [String]) -> String {
        "window.__codexhostDispatchRelayEvents && window.__codexhostDispatchRelayEvents([\(payloadJSONs.joined(separator: ","))]);"
    }

    public static func makeVoiceRecorderEventDispatchScript(payloadJSON: String) -> String {
        "(function(){if(typeof window.__codexhostDispatchVoiceRecorderEvent!==\"function\")return;try{window.__codexhostDispatchVoiceRecorderEvent(JSON.parse(\(jsonStringLiteral(payloadJSON))));}catch(_e){}})();"
    }

    public static func makeNotificationRegistrationDispatchScript(payloadJSON: String) -> String {
        "(function(){if(typeof window.__codexhostDispatchNotificationEvent!==\"function\")return false;window.__codexhostDispatchNotificationEvent({type:\"registration\",payload:\(payloadJSON)});return true;})();"
    }

    public static func makeNotificationTestRequestDispatchScript(deviceId: String) -> String {
        "window.__codexhostDispatchNotificationEvent && window.__codexhostDispatchNotificationEvent({type:\"testRequest\",payload:{deviceId:\(jsonStringLiteral(deviceId))}});"
    }

    public static func makeNotificationClickDispatchScript(payloadJSON: String) -> String {
        "typeof window.__codexhostDispatchNotificationEvent === 'function' && window.__codexhostDispatchNotificationEvent({type:\"notificationClick\",payload:\(payloadJSON)}) === true;"
    }

    /// Generates a WebKit `WKContentRuleList` JSON blocking third-party subresources while allowing
    /// only the explicitly approved origins. Main-frame & iframe document navigations are handled
    /// by `WKNavigationDelegate` so external links can hand off to Safari.
    public static func makeContentRuleListJSON(allowedOrigins: [Origin]) -> String {
        // "popup" stays unblocked: WebKit would drop every cross-origin window.open before
        // createWebViewWith, so "open in default browser" could never reach UIApplication.open.
        var rules: [[String: Any]] = [
            [
                "trigger": [
                    "url-filter": "^https?://",
                    "resource-type": [
                        "image",
                        "style-sheet",
                        "script",
                        "font",
                        "raw",
                        "svg-document",
                        "media",
                    ],
                ],
                "action": [
                    "type": "block",
                ],
            ],
        ]

        var seen = Set<String>()
        for origin in allowedOrigins {
            guard seen.insert(origin.address).inserted else { continue }
            let escapedBase = escapeContentBlockerRegex(origin.address)
            // WebKit content-blocker regex does not support alternation (`|`), so emit explicit
            // path/end/query anchors to match only this exact origin.
            for suffix in ["/", "$", "\\?"] {
                rules.append([
                    "trigger": [
                        "url-filter": "^\(escapedBase)\(suffix)",
                    ],
                    "action": [
                        "type": "ignore-previous-rules",
                    ],
                ])
            }
        }

        guard let data = try? JSONSerialization.data(
            withJSONObject: rules,
            options: [.sortedKeys, .withoutEscapingSlashes]
        ),
              let json = String(data: data, encoding: .utf8) else {
            return "[]"
        }
        return json
    }

    private static func escapeContentBlockerRegex(_ literal: String) -> String {
        let special = Set("\\.^$*+?()[]{}")
        var escaped = ""
        escaped.reserveCapacity(literal.count + 8)
        for ch in literal {
            if special.contains(ch) {
                escaped.append("\\")
            }
            escaped.append(ch)
        }
        return escaped
    }

    static func jsonStringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(
            withJSONObject: [value],
            options: [.withoutEscapingSlashes]
        ),
              let arrayJson = String(data: data, encoding: .utf8),
              arrayJson.count >= 2 else {
            return "\"\""
        }
        return String(arrayJson.dropFirst().dropLast())
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }

    private static func jsonStringArrayLiteral(_ values: [String]) -> String {
        guard let data = try? JSONSerialization.data(
            withJSONObject: values,
            options: [.withoutEscapingSlashes]
        ),
              let json = String(data: data, encoding: .utf8) else {
            return "[]"
        }
        return json
    }
}
