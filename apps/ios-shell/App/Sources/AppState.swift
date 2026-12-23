import CodexHostCore
import Combine
import Foundation

struct PendingNotificationClick: Equatable, Identifiable {
    let id: UUID
    let hostProfileID: UUID
    let deepLink: NotificationDeepLink

    init(id: UUID = UUID(), hostProfileID: UUID, deepLink: NotificationDeepLink) {
        self.id = id
        self.hostProfileID = hostProfileID
        self.deepLink = deepLink
    }
}

@MainActor
final class AppState: ObservableObject {
    let store: KeychainHostStore
    let pushManager: PushNotificationManager

    @Published private(set) var hosts: [HostProfile] = []
    @Published private(set) var pairingRevision = 0
    @Published var activeHostID: UUID? {
        didSet {
            pushManager.setActiveHost(activeHost)
        }
    }
    @Published var isShowingPairSheet = false
    @Published var isShowingNotificationSettings = false
    @Published var pendingNotificationClick: PendingNotificationClick?
    @Published var repairHostID: UUID?
    @Published var repairSeedAddress: String = ""
    @Published var repairSeedName: String = ""

    init(
        store: KeychainHostStore = KeychainHostStore(),
        pushManager: PushNotificationManager? = nil
    ) {
        self.store = store
        self.pushManager = pushManager ?? .shared
        reloadHosts()
        self.pushManager.attachDeepLinkHandler { [weak self] deepLink in
            self?.handleNotificationDeepLink(deepLink)
        }
    }

    var activeHost: HostProfile? {
        guard let activeHostID else { return nil }
        return hosts.first { $0.id == activeHostID }
    }

    func reloadHosts() {
        hosts = store.list()
    }

    func openHost(_ id: UUID) {
        activeHostID = id
    }

    func closeSession() {
        activeHostID = nil
        reloadHosts()
    }

    func presentPairNewHost() {
        repairHostID = nil
        repairSeedAddress = ""
        repairSeedName = ""
        isShowingPairSheet = true
    }

    func presentRepairHost(_ id: UUID) {
        repairHostID = id
        if let host = store.get(id: id) {
            repairSeedAddress = host.relayV2?.buildUrl(
                entryOrigin: host.parsedOrigin ?? Origin.parse("https://app.chost.dev")!,
                key: nil,
                name: host.name
            ) ?? host.origin
            repairSeedName = host.name
        } else {
            repairSeedAddress = ""
            repairSeedName = ""
        }
        isShowingPairSheet = true
    }

    @discardableResult
    func savePairing(link: PairingLink, customName: String?) throws -> HostProfile {
        let saved = try store.upsert(from: link, customName: customName)
        reloadHosts()
        pairingRevision += 1
        activeHostID = saved.id
        isShowingPairSheet = false
        repairHostID = nil
        return saved
    }

    func renameHost(id: UUID, name: String) throws {
        _ = try store.rename(id: id, name: name)
        reloadHosts()
        if activeHostID == id {
            pushManager.setActiveHost(activeHost)
        }
    }

    func deleteHost(id: UUID) async throws {
        try await store.delete(id: id)
        reloadHosts()
        if activeHostID == id {
            activeHostID = nil
        }
    }

    func handleOpenURL(_ url: URL) {
        guard let deepLink = NotificationDeepLink.parse(url: url) else { return }
        handleNotificationDeepLink(deepLink)
    }

    func handleNotificationDeepLink(_ deepLink: NotificationDeepLink) {
        reloadHosts()
        let targetHostID: UUID?
        if let matched = HostProfile.findMatch(hostId: deepLink.hostId, in: hosts) {
            targetHostID = matched.id
            openHost(matched.id)
        } else if let currentActive = activeHostID {
            targetHostID = currentActive
        } else if hosts.count == 1, let onlyHost = hosts.first {
            targetHostID = onlyHost.id
            openHost(onlyHost.id)
        } else {
            targetHostID = nil
        }

        guard let targetHostID else { return }
        if !deepLink.sessionId.isEmpty || !deepLink.roomId.isEmpty {
            pendingNotificationClick = PendingNotificationClick(
                hostProfileID: targetHostID,
                deepLink: deepLink
            )
        }
    }

    func consumePendingNotificationClick(id: UUID) {
        if pendingNotificationClick?.id == id {
            pendingNotificationClick = nil
        }
    }
}
