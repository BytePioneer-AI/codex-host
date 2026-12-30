import CodexHostCore
import UIKit
import WebKit

/// Lends the session web view to a page of the native settings sheet. The page renders one
/// settings section full-bleed while it sits under the native navigation bar; a snapshot holds
/// its place in the session so the chat behind the sheet does not flash the settings content
/// or reflow to the sheet's size.
extension SessionWebViewController {
    func dockWebViewForSettings(into host: UIView, sectionID: String) {
        guard let webView else { return }
        coverWebViewWithSnapshot()
        settingsDockGeneration &+= 1
        settingsDockHost = host
        sendSettingsEvent(.select(sectionID))
        attach(webView, to: host)
    }

    func undockWebViewFromSettings(_ host: UIView) {
        guard settingsDockHost === host, let webView else { return }
        settingsDockHost = nil
        sendSettingsEvent(.back)
        attach(webView, to: webContainer)
        if let snapshot = settingsSnapshotView {
            webContainer.bringSubviewToFront(snapshot)
        }
        // Keep the snapshot until the page has painted without the settings section.
        let generation = settingsDockGeneration
        webView.callAsyncJavaScript(
            "await new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });",
            arguments: [:],
            in: nil,
            in: .page
        ) { [weak self] _ in
            guard let self, self.settingsDockGeneration == generation, self.settingsDockHost == nil else { return }
            self.removeSettingsSnapshot()
        }
    }

    func sendSettingsEvent(_ event: NativeBridgeScript.SettingsEvent) {
        webView?.evaluateJavaScript(NativeBridgeScript.makeSettingsEventDispatchScript(event), completionHandler: nil)
    }

    /// Called when the web view is torn down: the sheet loses its page, so close it.
    func resetSettingsDock() {
        let wasActive = settingsDockHost != nil || settingsSnapshotView != nil
        settingsDockHost = nil
        settingsDockGeneration &+= 1
        settingsSnapshotView?.removeFromSuperview()
        settingsSnapshotView = nil
        headerChromeStateWhileDocked = nil
        if wasActive {
            onDismissSettings?()
        }
    }

    private func coverWebViewWithSnapshot() {
        guard settingsSnapshotView == nil, let webView, webView.superview === webContainer else { return }
        let snapshot = webView.snapshotView(afterScreenUpdates: false) ?? UIView()
        snapshot.backgroundColor = webView.underPageBackgroundColor
        snapshot.frame = webContainer.bounds
        snapshot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webContainer.addSubview(snapshot)
        settingsSnapshotView = snapshot
    }

    private func removeSettingsSnapshot() {
        settingsSnapshotView?.removeFromSuperview()
        settingsSnapshotView = nil
        if let state = headerChromeStateWhileDocked {
            headerChromeStateWhileDocked = nil
            applyHeaderChromeState(state)
        }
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
