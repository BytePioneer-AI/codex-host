import Foundation

extension NativeBridgeScript {
    /// `window.__codexhostMobileSettings` (v1): the Web settings shell hands its section index to
    /// the native settings sheet and hears back which section the sheet shows.
    ///
    /// Web → native: `present(index, sectionId)` posts `presentSettings` (also used to refresh an
    /// open sheet), `dismiss()` posts `dismissSettings`.
    /// Native → Web: `__codexhostDispatchSettingsEvent({ type, id })` with `type` one of
    /// `select` (a section page was pushed and now hosts the web view), `back` (popped to the
    /// index) or `dismissed` (the sheet closed).
    static func makeMobileSettingsSnippet() -> String {
        """
          if (!window.__codexhostMobileSettings) {
            var settingsListeners = [];

            window.__codexhostDispatchSettingsEvent = function (ev) {
              if (!ev || typeof ev !== "object") return;
              var type = ev.type;
              if (type !== "select" && type !== "back" && type !== "dismissed") return;
              var event = { type: type };
              if (type === "select") {
                if (typeof ev.id !== "string" || !ev.id) return;
                event.id = ev.id;
              }
              var snapshot = settingsListeners.slice();
              for (var i = 0; i < snapshot.length; i++) {
                try { snapshot[i](event); } catch (_e) {}
              }
            };

            var settingsBridge = Object.freeze({
              version: 1,
              platform: "ios",
              present: function (index, sectionId) {
                if (!index || typeof index !== "object") return;
                var payload = { action: "presentSettings", index: index };
                if (typeof sectionId === "string" && sectionId) payload.sectionId = sectionId;
                postToNative(payload);
              },
              dismiss: function () {
                postToNative({ action: "dismissSettings" });
              },
              onEvent: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                settingsListeners.push(listener);
                var unsubscribed = false;
                return function () {
                  if (unsubscribed) return;
                  unsubscribed = true;
                  var idx = settingsListeners.indexOf(listener);
                  if (idx >= 0) settingsListeners.splice(idx, 1);
                };
              }
            });

            try {
              Object.defineProperty(window, "__codexhostMobileSettings", {
                value: settingsBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostMobileSettings = settingsBridge;
            }
          }
        """
    }

    public enum SettingsEvent: Equatable, Sendable {
        case select(String)
        case back
        case dismissed
    }

    public static func makeSettingsEventDispatchScript(_ event: SettingsEvent) -> String {
        let payload: String
        switch event {
        case .select(let id):
            payload = "{type:\"select\",id:\(jsonStringLiteral(id))}"
        case .back:
            payload = "{type:\"back\"}"
        case .dismissed:
            payload = "{type:\"dismissed\"}"
        }
        return "window.__codexhostDispatchSettingsEvent && window.__codexhostDispatchSettingsEvent(\(payload));"
    }
}
