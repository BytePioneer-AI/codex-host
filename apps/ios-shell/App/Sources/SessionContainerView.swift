import CodexHostCore
import SwiftUI

struct SessionContainerView: View {
    @ObservedObject var appState: AppState
    let hostID: UUID

    @State private var isShowingSwitcher = false
    @State private var pendingOpenSwitcherAfterSettingsDismiss = false
    @State private var sessionStatus: SessionWebViewController.SessionStatus = .connecting
    @State private var chromeTheme: WebChromeTheme?
    @StateObject private var settingsSession = NativeSettingsSession()

    var body: some View {
        ZStack {
            chromeBackgroundColor
                .ignoresSafeArea()

            SessionWebViewRepresentable(
                hostID: hostID,
                hostName: appState.activeHost?.name ?? "",
                reconnectNonce: appState.pairingRevision,
                stagedPairing: appState.stagedRelayV2Pairing,
                store: appState.store,
                pushManager: appState.pushManager,
                pendingNotificationClick: appState.pendingNotificationClick,
                settingsSession: settingsSession,
                onOpenHostSwitcher: {
                    appState.reloadHosts()
                    bindSettingsDismissHook()
                    if settingsSession.isPresented {
                        // One sheet at a time. `didDismiss` opens the switcher, including when the
                        // sheet never appeared and SwiftUI will not call `onDismiss`.
                        pendingOpenSwitcherAfterSettingsDismiss = true
                        settingsSession.dismiss()
                    } else {
                        pendingOpenSwitcherAfterSettingsDismiss = false
                        isShowingSwitcher = true
                    }
                },
                onOpenNotificationSettings: {
                    if settingsSession.isPresented {
                        settingsSession.isShowingNotificationSettings = true
                    } else {
                        appState.isShowingNotificationSettings = true
                    }
                },
                onConsumeNotificationClick: { clickID in
                    appState.consumePendingNotificationClick(id: clickID)
                },
                onServerHostIdUpdated: { updatedHostID in
                    appState.handleServerHostIdUpdated(id: updatedHostID)
                },
                onStagedPairingCommitted: { stagedID in
                    appState.handleStagedPairingCommitted(id: stagedID)
                },
                onPairAgain: { id in
                    appState.presentRepairHost(id)
                },
                onStatusChange: { status in
                    sessionStatus = status
                },
                onThemeChange: { theme in
                    chromeTheme = theme
                }
            )
            .ignoresSafeArea()
        }
        .preferredColorScheme(preferredScheme)
        .onAppear { bindSettingsDismissHook() }
        .sheet(isPresented: $settingsSession.isPresented, onDismiss: {
            settingsSession.didDismiss()
        }) {
            NativeSettingsSheet(session: settingsSession, appState: appState)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .preferredColorScheme(preferredScheme)
        }
        .sheet(isPresented: $isShowingSwitcher) {
            HostSwitcherSheet(
                appState: appState,
                activeHostID: hostID,
                sessionStatus: sessionStatus,
                onSelectHost: { targetID in
                    isShowingSwitcher = false
                    appState.openHost(targetID)
                },
                onAddHost: {
                    isShowingSwitcher = false
                    appState.presentPairNewHost()
                },
                onShowAllHosts: {
                    isShowingSwitcher = false
                    appState.closeSession()
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    private var chromeBackgroundColor: Color {
        guard let color = chromeTheme?.backgroundColor else {
            return Color(uiColor: .systemBackground)
        }
        return Color(
            red: Double(color.red) / 255.0,
            green: Double(color.green) / 255.0,
            blue: Double(color.blue) / 255.0
        )
    }

    private var preferredScheme: ColorScheme? {
        guard let chromeTheme else { return nil }
        switch chromeTheme.themeSource {
        case .system:
            return nil
        case .light:
            return .light
        case .dark:
            return .dark
        }
    }

    /// Shared by the sheet `onDismiss` path and a close that happens before the sheet appears.
    /// Both reach here through `NativeSettingsSession.didDismiss()`.
    private func bindSettingsDismissHook() {
        let pending = $pendingOpenSwitcherAfterSettingsDismiss
        let showingSwitcher = $isShowingSwitcher
        let session = settingsSession
        session.onDidDismiss = { [weak session] in
            guard let session else { return }
            Self.openPendingSwitcherAfterSettingsDismiss(
                pending: pending,
                showingSwitcher: showingSwitcher,
                settingsStillPresented: session.isPresented
            )
        }
    }

    private static func openPendingSwitcherAfterSettingsDismiss(
        pending: Binding<Bool>,
        showingSwitcher: Binding<Bool>,
        settingsStillPresented: Bool
    ) {
        guard pending.wrappedValue else { return }
        pending.wrappedValue = false
        // A settings request queued during the close was just presented again.
        if settingsStillPresented { return }
        showingSwitcher.wrappedValue = true
    }
}

private struct SessionWebViewRepresentable: UIViewControllerRepresentable {
    let hostID: UUID
    let hostName: String
    let reconnectNonce: Int
    let stagedPairing: AppState.StagedRelayV2Pairing?
    let store: KeychainHostStore
    let pushManager: PushNotificationManager
    let pendingNotificationClick: PendingNotificationClick?
    let settingsSession: NativeSettingsSession
    let onOpenHostSwitcher: () -> Void
    let onOpenNotificationSettings: () -> Void
    let onConsumeNotificationClick: (UUID) -> Void
    let onServerHostIdUpdated: (UUID) -> Void
    let onStagedPairingCommitted: (UUID) -> Void
    let onPairAgain: (UUID) -> Void
    let onStatusChange: (SessionWebViewController.SessionStatus) -> Void
    let onThemeChange: (WebChromeTheme?) -> Void

    final class Coordinator {
        var lastHostID: UUID
        var lastReconnectNonce: Int
        var lastStagedPairingID: UUID?

        init(hostID: UUID, reconnectNonce: Int, stagedPairingID: UUID?) {
            self.lastHostID = hostID
            self.lastReconnectNonce = reconnectNonce
            self.lastStagedPairingID = stagedPairingID
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            hostID: hostID,
            reconnectNonce: reconnectNonce,
            stagedPairingID: stagedPairing?.id
        )
    }

    func makeUIViewController(context: Context) -> SessionWebViewController {
        let controller = SessionWebViewController(
            hostID: hostID,
            store: store,
            pushManager: pushManager,
            stagedPairing: stagedPairing
        )
        controller.onOpenHostSwitcher = onOpenHostSwitcher
        controller.onOpenNotificationSettings = onOpenNotificationSettings
        wireSettings(controller)
        controller.onConsumeNotificationClick = onConsumeNotificationClick
        controller.onServerHostIdUpdated = onServerHostIdUpdated
        controller.onStagedPairingCommitted = onStagedPairingCommitted
        controller.onPairAgain = onPairAgain
        controller.onStatusChange = onStatusChange
        controller.onThemeChange = onThemeChange
        controller.setPendingNotificationClick(pendingNotificationClick)
        return controller
    }

    private func wireSettings(_ controller: SessionWebViewController) {
        let session = settingsSession
        session.controller = controller
        controller.onPresentSettings = { request in
            session.present(request)
        }
        controller.onDismissSettings = {
            session.dismiss()
        }
    }

    static func dismantleUIViewController(_ uiViewController: SessionWebViewController, coordinator: Coordinator) {
        uiViewController.teardownSession()
    }

    func updateUIViewController(_ uiViewController: SessionWebViewController, context: Context) {
        uiViewController.onOpenHostSwitcher = onOpenHostSwitcher
        uiViewController.onOpenNotificationSettings = onOpenNotificationSettings
        wireSettings(uiViewController)
        uiViewController.onConsumeNotificationClick = onConsumeNotificationClick
        uiViewController.onServerHostIdUpdated = onServerHostIdUpdated
        uiViewController.onStagedPairingCommitted = onStagedPairingCommitted
        uiViewController.onPairAgain = onPairAgain
        uiViewController.onStatusChange = onStatusChange
        uiViewController.onThemeChange = onThemeChange

        if context.coordinator.lastHostID != hostID {
            context.coordinator.lastHostID = hostID
            context.coordinator.lastReconnectNonce = reconnectNonce
            context.coordinator.lastStagedPairingID = stagedPairing?.id
            uiViewController.setStagedPairing(stagedPairing)
            uiViewController.switchHost(to: hostID)
        } else if context.coordinator.lastReconnectNonce != reconnectNonce
                    || (stagedPairing != nil && context.coordinator.lastStagedPairingID != stagedPairing?.id) {
            context.coordinator.lastReconnectNonce = reconnectNonce
            context.coordinator.lastStagedPairingID = stagedPairing?.id
            uiViewController.setStagedPairing(stagedPairing)
            uiViewController.reconnectAfterRepair()
        } else if context.coordinator.lastStagedPairingID != stagedPairing?.id {
            context.coordinator.lastStagedPairingID = stagedPairing?.id
            uiViewController.setStagedPairing(stagedPairing)
        }

        if !hostName.isEmpty {
            uiViewController.updateHostNameIfNeeded(hostName)
        }

        uiViewController.setPendingNotificationClick(pendingNotificationClick)
    }
}
