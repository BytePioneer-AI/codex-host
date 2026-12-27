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
        }
    }
}
