import Foundation

extension NativeBridgeScript {
    /// `window.__codexhostMobileSettings` (v1): the Web settings shell hands its section index to
    /// the native settings sheet and hears back which section the sheet shows.
    ///
    /// Web → native: `present(index, sectionId, presentation)` posts `presentSettings` (opens the
    /// sheet, or refreshes the open one of the same presentation), `dismiss()` posts
    /// `dismissSettings`.
    /// Native → Web: `__codexhostDispatchSettingsEvent(event)` with `type` one of `select` + `id`
    /// (a section page is on screen and hosts the web view), `back` (it left the screen) or
    /// `dismissed` (the sheet closed). Each carries the `presentation` it belongs to, so a page
    /// can ignore events from a sheet it has already replaced.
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
              if (typeof ev.presentation === "string") {
                event.presentation = ev.presentation;
              }
              var snapshot = settingsListeners.slice();
              for (var i = 0; i < snapshot.length; i++) {
                try { snapshot[i](event); } catch (_e) {}
              }
            };

            var settingsBridge = Object.freeze({
              version: 1,
              platform: "ios",
              present: function (index, sectionId, presentation) {
                if (!index || typeof index !== "object") return;
                if (typeof presentation !== "string" || !presentation) return;
                var payload = { action: "presentSettings", index: index, presentation: presentation };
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
        case select(String, presentation: String?)
        case back(presentation: String?)
        case dismissed(presentation: String)
    }

    public static func makeSettingsEventDispatchScript(_ event: SettingsEvent) -> String {
        let payload: String
        switch event {
        case .select(let id, let presentation):
            payload = "{type:\"select\",id:\(jsonStringLiteral(id))\(presentationField(presentation))}"
        case .back(let presentation):
            payload = "{type:\"back\"\(presentationField(presentation))}"
        case .dismissed(let presentation):
            payload = "{type:\"dismissed\",presentation:\(jsonStringLiteral(presentation))}"
        }
        return "window.__codexhostDispatchSettingsEvent && window.__codexhostDispatchSettingsEvent(\(payload));"
    }

    private static func presentationField(_ presentation: String?) -> String {
        presentation.map { ",presentation:\(jsonStringLiteral($0))" } ?? ""
    }
}
