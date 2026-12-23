import SwiftUI

@main
struct CodexHostApp: App {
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
            .sheet(isPresented: $appState.isShowingPairSheet) {
                PairHostView(
                    appState: appState,
                    initialAddress: appState.repairSeedAddress,
                    initialName: appState.repairSeedName
                )
            }
        }
    }
}
