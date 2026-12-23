import Foundation

public enum NativeBridgeScript {
    public static let messageHandlerName = "codexhostHostSwitcher"

    /// Generates a document-start script for the main frame that installs:
    /// - `window.__CODEXHOST_NATIVE_SHELL__ = true`
    /// - `window.__codexhostMobileHostSwitcher` and backward-compatible `window.__codexhostAndroidHostSwitcher`
    /// - Optional same-origin/port WebSocket guard complementing host-level `ProxyConfiguration`
    /// - Auth-status 401 observer (for direct sessions) so native shell can refresh expired cookies
    /// - DOM canvas background & dark-mode `MutationObserver` for status bar / backdrop sync
    public static func makeDocumentStartScript(
        initialHostName: String,
        allowedOrigins: [Origin],
        observeAuthStatus401: Bool = true
    ) -> String {
        let encodedHostName = jsonStringLiteral(initialHostName)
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
        let observeAuthFlag = observeAuthStatus401 ? "true" : "false"

        return """
        (function () {
          if (window.top !== window) return;

          var currentHostName = \(encodedHostName);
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
            openHostSwitcher: function () {
              postToNative({ action: "openHostSwitcher" });
            },
            registerMounted: function () {
              postToNative({ action: "registerMounted" });
            },
            updateSystemBarsTheme: function (backgroundColor, isDark) {
              postToNative({
                action: "updateSystemBarsTheme",
                backgroundColor: typeof backgroundColor === "string" ? backgroundColor : "",
                isDark: !!isDark
              });
            }
          });

          window.__codexhostMobileHostSwitcher = bridge;
          if (!window.__codexhostAndroidHostSwitcher) {
            window.__codexhostAndroidHostSwitcher = bridge;
          }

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

            function detectDark() {
              var root = document.documentElement;
              var body = document.body;
              if (body && body.hasAttribute("data-ds-dark-theme")) return true;
              var source = root && root.getAttribute("data-ds-theme-source");
              if (source === "dark") return true;
              if (source === "light") return false;
              var dataTheme = root && root.getAttribute("data-theme");
              if (dataTheme === "dark") return true;
              if (dataTheme === "light") return false;
              if (body && document.getElementById("root")) return false;
              return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
            }

            function readBackgroundColor() {
              try {
                var body = document.body;
                if (body) {
                  var bodyBg = window.getComputedStyle(body).backgroundColor;
                  if (isVisibleColor(bodyBg)) return bodyBg;
                }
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
              var key = color + "|" + (dark ? "1" : "0");
              if (key === lastPayload) return;
              lastPayload = key;
              bridge.updateSystemBarsTheme(color, dark);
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

    public static func makeHostNameUpdateScript(_ hostName: String) -> String {
        "window.__codexhostUpdateNativeHostName && window.__codexhostUpdateNativeHostName(\(jsonStringLiteral(hostName)));"
    }

    /// Generates a WebKit `WKContentRuleList` JSON blocking third-party subresources while allowing
    /// only the explicitly approved origins. Main-frame & iframe document navigations are handled
    /// by `WKNavigationDelegate` so external links can hand off to Safari.
    public static func makeContentRuleListJSON(allowedOrigins: [Origin]) -> String {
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
                        "popup",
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

    private static func jsonStringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(
            withJSONObject: [value],
            options: [.withoutEscapingSlashes]
        ),
              let arrayJson = String(data: data, encoding: .utf8),
              arrayJson.count >= 2 else {
            return "\"\""
        }
        return String(arrayJson.dropFirst().dropLast())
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
