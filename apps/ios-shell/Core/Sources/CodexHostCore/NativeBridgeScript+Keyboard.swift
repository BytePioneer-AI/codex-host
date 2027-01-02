import Foundation

extension NativeBridgeScript {
    /// `window.__codexhostNativeKeyboard` (v1): lets the page move its composer with the software
    /// keyboard instead of jumping to the final layout.
    ///
    /// Web → native: `configure({ follow, dismissRegion })` posts `configureKeyboard`. Until a page
    /// asks to follow, the shell resizes the web view with the keyboard as older pages expect.
    /// A dismiss region limits interactive dismissal to the transcript.
    /// `settled()` posts `keyboardSettled` once nothing in the page moves any more.
    /// Native → Web: `__codexhostDispatchKeyboardEvent(event)` with `type` one of
    /// - `prepare`: the keyboard is about to animate `from` → `to`, and the web view is laid out for
    ///   `layout` until it is done.
    /// - `move`: it is moving. `insets` samples its path evenly over `duration` ms, starting at
    ///   `startedAt` (epoch ms).
    /// - `track`: a finger holds the keyboard at `inset`, as of `at` (ms, for measuring speed only);
    ///   the web view is laid out for `layout`.
    /// - `rest`: the web view is laid out for the resting `inset`.
    /// Insets are points from the bottom of the full-height web view (`viewHeight`).
    static func makeNativeKeyboardSnippet() -> String {
        """
          if (!window.__codexhostNativeKeyboard) {
            var keyboardListeners = [];

            window.__codexhostDispatchKeyboardEvent = function (ev) {
              if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return;
              var snapshot = keyboardListeners.slice();
              for (var i = 0; i < snapshot.length; i++) {
                try { snapshot[i](ev); } catch (_e) {}
              }
            };

            var keyboardBridge = Object.freeze({
              version: 1,
              configure: function (options) {
                postToNative({
                  action: "configureKeyboard",
                  follow: !!(options && options.follow),
                  dismissRegion: (options && options.dismissRegion) || null
                });
              },
              settled: function () {
                postToNative({ action: "keyboardSettled" });
              },
              onEvent: function (listener) {
                if (typeof listener !== "function") {
                  return function () {};
                }
                keyboardListeners.push(listener);
                return function () {
                  var idx = keyboardListeners.indexOf(listener);
                  if (idx >= 0) keyboardListeners.splice(idx, 1);
                };
              }
            });

            try {
              Object.defineProperty(window, "__codexhostNativeKeyboard", {
                value: keyboardBridge,
                writable: false,
                configurable: false,
                enumerable: true
              });
            } catch (_e) {
              window.__codexhostNativeKeyboard = keyboardBridge;
            }
          }
        """
    }

    public enum KeyboardEvent: Equatable, Sendable {
        case prepare(from: Double, to: Double, layout: Double)
        case move(startedAtMs: Double, durationMs: Double, insets: [Double])
        case track(inset: Double, layout: Double, atMs: Double)
        case rest(inset: Double)
    }

    public static func makeKeyboardEventDispatchScript(_ event: KeyboardEvent, viewHeight: Double) -> String {
        let fields: String
        switch event {
        case .prepare(let from, let to, let layout):
            fields = "type:\"prepare\",from:\(number(from)),to:\(number(to)),layout:\(number(layout))"
        case .move(let startedAtMs, let durationMs, let insets):
            let samples = insets.map(number).joined(separator: ",")
            fields = "type:\"move\",startedAt:\(number(startedAtMs)),duration:\(number(durationMs)),"
                + "insets:[\(samples)]"
        case .track(let inset, let layout, let atMs):
            fields = "type:\"track\",inset:\(number(inset)),layout:\(number(layout)),at:\(number(atMs))"
        case .rest(let inset):
            fields = "type:\"rest\",inset:\(number(inset))"
        }
        return "window.__codexhostDispatchKeyboardEvent && window.__codexhostDispatchKeyboardEvent("
            + "{\(fields),viewHeight:\(number(viewHeight))});"
    }

    /// A JavaScript number literal; non-finite input has no literal and becomes 0.
    private static func number(_ value: Double) -> String {
        guard value.isFinite else { return "0" }
        return String(format: "%.2f", locale: Locale(identifier: "en_US_POSIX"), value)
    }
}
