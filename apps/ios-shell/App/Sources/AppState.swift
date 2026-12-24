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
    struct StagedRelayV2Pairing: Equatable, Sendable {
        let id: UUID
        let targetProfileID: UUID
        let relayV2: RelayV2Profile
        let token: String
        let explicitCustomName: String?

        init(
            id: UUID = UUID(),
            targetProfileID: UUID,
            relayV2: RelayV2Profile,
            token: String,
            explicitCustomName: String? = nil
        ) {
            self.id = id
            self.targetProfileID = targetProfileID
            self.relayV2 = relayV2
            self.token = token
            self.explicitCustomName = explicitCustomName
        }
    }

    let store: KeychainHostStore
    let pushManager: PushNotificationManager

    @Published private(set) var hosts: [HostProfile] = []
    @Published private(set) var pairingRevision = 0
    @Published var stagedRelayV2Pairing: StagedRelayV2Pairing?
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
        if stagedRelayV2Pairing?.targetProfileID != id {
            stagedRelayV2Pairing = nil
        }
        activeHostID = id
    }

    func closeSession() {
        stagedRelayV2Pairing = nil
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
    func savePairing(
        link: PairingLink,
        customName: String?,
        isUserEditedName: Bool = false
    ) throws -> HostProfile {
        if link.isRelayV2 {
            let plan = try store.prepareOrUpsertRelayV2(
                from: link,
                customName: customName,
                isUserEditedName: isUserEditedName
            )
            switch plan {
            case .saveImmediately(let saved):
                stagedRelayV2Pairing = nil
                reloadHosts()
                pairingRevision += 1
                activeHostID = saved.id
                isShowingPairSheet = false
                repairHostID = nil
                return saved
            case .stageUntilVerified(let existingProfile, let relayV2, let token, let explicitCustomName):
                stagedRelayV2Pairing = StagedRelayV2Pairing(
                    targetProfileID: existingProfile.id,
                    relayV2: relayV2,
                    token: token,
                    explicitCustomName: explicitCustomName
                )
                reloadHosts()
                pairingRevision += 1
                activeHostID = existingProfile.id
                isShowingPairSheet = false
                repairHostID = nil
                return existingProfile
            }
        }
        let saved = try store.upsert(
            from: link,
            customName: customName,
            isUserEditedName: isUserEditedName
        )
        stagedRelayV2Pairing = nil
        reloadHosts()
        pairingRevision += 1
        activeHostID = saved.id
        isShowingPairSheet = false
        repairHostID = nil
        return saved
    }

    func handleStagedPairingCommitted(id: UUID) {
        if stagedRelayV2Pairing?.id == id {
            stagedRelayV2Pairing = nil
        }
        reloadHosts()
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
        guard let targetHostID = deepLink.resolveTargetHostID(
            in: hosts,
            activeHostID: activeHostID
        ) else {
            return
        }
        pendingNotificationClick = nil
        if activeHostID != targetHostID {
            openHost(targetHostID)
        }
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
