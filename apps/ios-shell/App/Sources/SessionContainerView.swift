import CodexHostCore
import SwiftUI

struct SessionContainerView: View {
    @ObservedObject var appState: AppState
    let hostID: UUID

    @State private var isShowingSwitcher = false
    @State private var sessionStatus: SessionWebViewController.SessionStatus = .connecting
    @State private var chromeTheme: WebChromeTheme?

    var body: some View {
        ZStack {
            chromeBackgroundColor
                .ignoresSafeArea()

            SessionWebViewRepresentable(
                hostID: hostID,
                hostName: appState.activeHost?.name ?? "",
                reconnectNonce: appState.pairingRevision,
                store: appState.store,
                pushManager: appState.pushManager,
                pendingNotificationClick: appState.pendingNotificationClick,
                onOpenHostSwitcher: {
                    appState.reloadHosts()
                    isShowingSwitcher = true
                },
                onOpenNotificationSettings: {
                    appState.isShowingNotificationSettings = true
                },
                onConsumeNotificationClick: { clickID in
                    appState.consumePendingNotificationClick(id: clickID)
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
}

private struct SessionWebViewRepresentable: UIViewControllerRepresentable {
    let hostID: UUID
    let hostName: String
    let reconnectNonce: Int
    let store: KeychainHostStore
    let pushManager: PushNotificationManager
    let pendingNotificationClick: PendingNotificationClick?
    let onOpenHostSwitcher: () -> Void
    let onOpenNotificationSettings: () -> Void
    let onConsumeNotificationClick: (UUID) -> Void
    let onPairAgain: (UUID) -> Void
    let onStatusChange: (SessionWebViewController.SessionStatus) -> Void
    let onThemeChange: (WebChromeTheme?) -> Void

    final class Coordinator {
        var lastHostID: UUID
        var lastReconnectNonce: Int

        init(hostID: UUID, reconnectNonce: Int) {
            self.lastHostID = hostID
            self.lastReconnectNonce = reconnectNonce
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(hostID: hostID, reconnectNonce: reconnectNonce)
    }

    func makeUIViewController(context: Context) -> SessionWebViewController {
        let controller = SessionWebViewController(
            hostID: hostID,
            store: store,
            pushManager: pushManager
        )
        controller.onOpenHostSwitcher = onOpenHostSwitcher
        controller.onOpenNotificationSettings = onOpenNotificationSettings
        controller.onConsumeNotificationClick = onConsumeNotificationClick
        controller.onPairAgain = onPairAgain
        controller.onStatusChange = onStatusChange
        controller.onThemeChange = onThemeChange
        controller.setPendingNotificationClick(pendingNotificationClick)
        return controller
    }

    static func dismantleUIViewController(_ uiViewController: SessionWebViewController, coordinator: Coordinator) {
        uiViewController.teardownSession()
    }

    func updateUIViewController(_ uiViewController: SessionWebViewController, context: Context) {
        uiViewController.onOpenHostSwitcher = onOpenHostSwitcher
        uiViewController.onOpenNotificationSettings = onOpenNotificationSettings
        uiViewController.onConsumeNotificationClick = onConsumeNotificationClick
        uiViewController.onPairAgain = onPairAgain
        uiViewController.onStatusChange = onStatusChange
        uiViewController.onThemeChange = onThemeChange

        if context.coordinator.lastHostID != hostID {
            context.coordinator.lastHostID = hostID
            context.coordinator.lastReconnectNonce = reconnectNonce
            uiViewController.switchHost(to: hostID)
        } else if context.coordinator.lastReconnectNonce != reconnectNonce {
            context.coordinator.lastReconnectNonce = reconnectNonce
            uiViewController.reconnectAfterRepair()
        }

        if !hostName.isEmpty {
            uiViewController.updateHostNameIfNeeded(hostName)
        }

        uiViewController.setPendingNotificationClick(pendingNotificationClick)
    }
}
