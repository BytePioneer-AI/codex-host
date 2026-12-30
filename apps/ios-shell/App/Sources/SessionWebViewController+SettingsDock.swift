import CodexHostCore
import UIKit
import WebKit

/// Lends the session web view to a page of the native settings sheet. The page renders one
/// settings section full-bleed while it sits under the native navigation bar; a snapshot holds
/// its place in the session so the chat behind the sheet does not flash the settings content
/// or reflow to the sheet's size.
extension SessionWebViewController {
    private static let paintSettleScript =
        "await new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });"
    /// Upper bound on waiting for the page to repaint, in case rAF stalls (app backgrounded).
    private static let paintSettleTimeout: TimeInterval = 0.3

    func dockWebViewForSettings(into host: UIView, sectionID: String, presentation: String?) {
        guard let webView else { return }
        settingsDockPresentation = presentation
        if settingsDockHost === host, webView.superview === host {
            // Same page, new section (Web-side `openSection` while a page is shown).
            revealAfterPaint(webView, event: .select(sectionID, presentation: presentation))
            return
        }
        coverWebViewWithSnapshot()
        settingsDockGeneration &+= 1
        settingsDockHost = host
        // Hidden until the page paints the section, so the chat never shows in the sliding page.
        webView.alpha = 0
        attach(webView, to: host)
        revealAfterPaint(webView, event: .select(sectionID, presentation: presentation))
    }

    func undockWebViewFromSettings(_ host: UIView) {
        guard settingsDockHost === host, let webView else { return }
        settingsDockHost = nil
        settingsDockGeneration &+= 1
        let generation = settingsDockGeneration
        attach(webView, to: webContainer)
        webView.alpha = 1
        if let snapshot = settingsSnapshotView {
            webContainer.bringSubviewToFront(snapshot)
        }
        // Keep the snapshot until the page has painted without the settings section.
        let finish: () -> Void = { [weak self] in
            guard let self, self.settingsDockGeneration == generation, self.settingsDockHost == nil else { return }
            self.removeSettingsSnapshot()
        }
        webView.callAsyncJavaScript(
            NativeBridgeScript.makeSettingsEventDispatchScript(.back(presentation: settingsDockPresentation))
                + Self.paintSettleScript,
            arguments: [:],
            in: nil,
            in: .page
        ) { _ in finish() }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.paintSettleTimeout, execute: finish)
    }

    /// The page asked to close settings; hide whatever it paints next until the sheet is gone.
    func hideDockedWebViewForDismissal() {
        guard settingsDockHost != nil else { return }
        // Also cancels a pending reveal of the section page.
        settingsDockGeneration &+= 1
        webView?.alpha = 0
    }

    func sendSettingsEvent(_ event: NativeBridgeScript.SettingsEvent) {
        webView?.evaluateJavaScript(NativeBridgeScript.makeSettingsEventDispatchScript(event), completionHandler: nil)
    }

    /// The page behind the sheet is going away (teardown, reload, error cover): put the web view
    /// back in the session and close the sheet, which no longer has a page to talk to.
    func resetSettingsDock() {
        settingsDockHost = nil
        settingsDockGeneration &+= 1
        if let webView {
            webView.alpha = 1
            if webView.superview !== webContainer {
                attach(webView, to: webContainer)
            }
        }
        settingsSnapshotView?.removeFromSuperview()
        settingsSnapshotView = nil
        onDismissSettings?()
    }

    private func revealAfterPaint(_ webView: WKWebView, event: NativeBridgeScript.SettingsEvent) {
        let generation = settingsDockGeneration
        let reveal: () -> Void = { [weak self, weak webView] in
            guard let self, let webView, self.settingsDockGeneration == generation, self.settingsDockHost != nil else { return }
            webView.alpha = 1
        }
        webView.callAsyncJavaScript(
            NativeBridgeScript.makeSettingsEventDispatchScript(event) + Self.paintSettleScript,
            arguments: [:],
            in: nil,
            in: .page
        ) { _ in reveal() }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.paintSettleTimeout, execute: reveal)
    }

    private func coverWebViewWithSnapshot() {
        guard settingsSnapshotView == nil, let webView, webView.superview === webContainer else { return }
        let snapshot = webView.snapshotView(afterScreenUpdates: false) ?? UIView()
        snapshot.backgroundColor = webView.underPageBackgroundColor
        snapshot.isUserInteractionEnabled = false
        snapshot.frame = webContainer.bounds
        snapshot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webContainer.addSubview(snapshot)
        settingsSnapshotView = snapshot
    }

    private func removeSettingsSnapshot() {
        guard let snapshot = settingsSnapshotView else { return }
        snapshot.removeFromSuperview()
        settingsSnapshotView = nil
        // Header chrome updates were dropped while the page showed a section; ask for a fresh one.
        webView?.evaluateJavaScript(NativeBridgeScript.makeHeaderChromeResyncScript(), completionHandler: nil)
    }

    private func attach(_ webView: WKWebView, to container: UIView) {
        webView.removeFromSuperview()
        container.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
    }
}
