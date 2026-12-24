import SwiftUI

@main
struct CodexHostApp: App {
    @UIApplicationDelegateAdaptor(CodexHostAppDelegate.self) private var appDelegate
    @StateObject private var appState = AppState()

    var body: some Scene {
        WindowGroup {
            Group {
                if let activeHostID = appState.activeHostID {
                    SessionContainerView(appState: appState, hostID: activeHostID)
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
                    initialName: appState.repairSeedName
                )
            }
            .sheet(isPresented: $appState.isShowingNotificationSettings) {
                NotificationSettingsView(
                    appState: appState,
                    pushManager: appState.pushManager
                )
            }
        }
    }
}
