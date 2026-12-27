import SwiftUI

@main
struct CodexHostApp: App {
    @UIApplicationDelegateAdaptor(CodexHostAppDelegate.self) private var appDelegate
    @StateObject private var appState = AppState()

    var body: some Scene {
        WindowGroup {
            ZStack {
                if let activeHostID = appState.activeHostID {
                    SessionContainerView(appState: appState, hostID: activeHostID)
                } else if let step = appState.onboardingStep,
                          appState.hosts.isEmpty,
                          !appState.accountManager.isSignedIn {
                    OnboardingFlowView(appState: appState, step: step)
                } else {
                    HostListView(appState: appState)
                }
            }
            .onOpenURL { url in
                appState.handleOpenURL(url)
            }
            .sheet(isPresented: $appState.isShowingPairSheet) {
                PairHostView(
                    appState: appState,
                    initialAddress: appState.repairSeedAddress,
                    initialName: appState.repairSeedName,
                    initialMode: appState.pairInitialMode
                )
            }
            .sheet(isPresented: $appState.isShowingNotificationSettings) {
                NotificationSettingsView(
                    appState: appState,
                    pushManager: appState.pushManager
                )
            }
            .sheet(isPresented: $appState.isShowingAccountLogin) {
                AccountLoginSheet(accountManager: appState.accountManager)
            }
            .sheet(isPresented: $appState.isShowingAccountSheet) {
                AccountSheetView(appState: appState)
            }
            .alert(
                L10n.Notifications.unmatchedHostTitle,
                isPresented: Binding(
                    get: { appState.unmatchedNotificationAlert != nil },
                    set: { if !$0 { appState.unmatchedNotificationAlert = nil } }
                ),
                presenting: appState.unmatchedNotificationAlert
            ) { _ in
                Button(L10n.Common.ok, role: .cancel) {
                    appState.unmatchedNotificationAlert = nil
                }
            } message: { alert in
                Text(unmatchedNotificationMessage(for: alert))
            }
        }
    }

    private func unmatchedNotificationMessage(for alert: UnmatchedNotificationAlert) -> String {
        if let name = alert.hostName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return L10n.Notifications.unmatchedHostNamedMessage(name)
        }
        if let hostId = alert.hostId?.trimmingCharacters(in: .whitespacesAndNewlines), !hostId.isEmpty {
            let shortId = hostId.count > 10 ? "\(hostId.prefix(8))…" : hostId
            return L10n.Notifications.unmatchedHostIdMessage(shortId)
        }
        return L10n.Notifications.unmatchedHostGenericMessage
    }
}
