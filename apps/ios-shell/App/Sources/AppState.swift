import CodexHostCore
import Combine
import Foundation

#if DEBUG
enum LaunchPreview {
    case welcome, connect, emptyHostList

    static let current: LaunchPreview? = {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--preview-empty-host-list") { return .emptyHostList }
        guard let flag = arguments.firstIndex(of: "--preview-onboarding-step"),
              flag + 1 < arguments.count else { return nil }
        switch arguments[flag + 1] {
        case "1": return .welcome
        case "2": return .connect
        default: return nil
        }
    }()
}
#endif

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

struct UnmatchedNotificationAlert: Equatable, Identifiable {
    let id: UUID
    let hostName: String?
    let hostId: String?

    init(id: UUID = UUID(), hostName: String? = nil, hostId: String? = nil) {
        self.id = id
        self.hostName = hostName
        self.hostId = hostId
    }
}

@MainActor
final class AppState: ObservableObject {
    struct StagedRelayV2Pairing: Equatable, Sendable {
        enum Mode: Equatable, Sendable {
            case commitReplacement(
                relayV2: RelayV2Profile,
                token: String,
                explicitCustomName: String?
            )
            case pruneSuperseded(
                expectedHostId: String,
                supersededProfileIds: [UUID]
            )
        }

        let id: UUID
        let targetProfileID: UUID
        let mode: Mode

        var attemptId: String { id.uuidString }

        var expectedHostId: String {
            switch mode {
            case .commitReplacement(let relayV2, _, _):
                return relayV2.hostId
            case .pruneSuperseded(let expectedHostId, _):
                return expectedHostId
            }
        }

        init(
            id: UUID = UUID(),
            targetProfileID: UUID,
            mode: Mode
        ) {
            self.id = id
            self.targetProfileID = targetProfileID
            self.mode = mode
        }

        init(
            id: UUID = UUID(),
            targetProfileID: UUID,
            relayV2: RelayV2Profile,
            token: String,
            explicitCustomName: String? = nil
        ) {
            self.init(
                id: id,
                targetProfileID: targetProfileID,
                mode: .commitReplacement(
                    relayV2: relayV2,
                    token: token,
                    explicitCustomName: explicitCustomName
                )
            )
        }
    }

    enum OnboardingStep {
        case welcome, connect
    }

    private static let onboardingKey = "ai.bytepioneer.codexhost.ios.has-completed-onboarding-v1"

    let store: KeychainHostStore
    let pushManager: PushNotificationManager
    let accountManager: AccountManager

    @Published var onboardingStep: OnboardingStep?
    @Published private(set) var pairInitialMode: PairHostView.Mode?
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
    @Published var isShowingAccountLogin = false
    @Published var isShowingAccountSheet = false
    @Published var pendingNotificationClick: PendingNotificationClick?
    @Published var unmatchedNotificationAlert: UnmatchedNotificationAlert?
    @Published var repairHostID: UUID?
    @Published var repairSeedAddress: String = ""
    @Published var repairSeedName: String = ""

    private var accountCancellable: AnyCancellable?

    init(
        store: KeychainHostStore = KeychainHostStore(),
        pushManager: PushNotificationManager? = nil,
        accountManager: AccountManager? = nil
    ) {
        self.store = store
        self.pushManager = pushManager ?? .shared
        self.accountManager = accountManager ?? AccountManager()
        self.accountCancellable = self.accountManager.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
        self.accountManager.onSignedIn = { [weak self] in
            self?.completeOnboarding()
            self?.isShowingAccountLogin = false
        }
        self.accountManager.onClearAccountCachedHosts = { [weak self] excludingUserId in
            guard let self else { return }
            let targets = self.store.accountCachedProfilesForCleanup(excludingUserId: excludingUserId)
            if !targets.isEmpty {
                await self.pushManager.bestEffortUnregister(
                    profiles: targets,
                    activeHostID: self.activeHostID
                )
            }
            let removed = await self.store.clearAccountCachedHosts(excludingUserId: excludingUserId)
            if let active = self.activeHostID, removed.contains(active) {
                self.stagedRelayV2Pairing = nil
                self.activeHostID = nil
            }
            self.reloadHosts()
        }
        #if DEBUG
        if let preview = LaunchPreview.current {
            switch preview {
            case .welcome: onboardingStep = .welcome
            case .connect: onboardingStep = .connect
            case .emptyHostList: break
            }
            return
        }
        #endif
        reloadHosts()
        if !hasCompletedOnboarding {
            if hosts.isEmpty && !self.accountManager.isSignedIn {
                onboardingStep = .welcome
            } else {
                completeOnboarding()
            }
        }
        self.pushManager.attachDeepLinkHandler { [weak self] deepLink in
            self?.handleNotificationDeepLink(deepLink)
        }
        if self.accountManager.isSignedIn {
            Task { [weak self] in
                await self?.refreshAccountDevices()
            }
        }
    }

    var activeHost: HostProfile? {
        guard let activeHostID else { return nil }
        return hosts.first { $0.id == activeHostID }
    }

    private var hasCompletedOnboarding: Bool {
        UserDefaults.standard.bool(forKey: Self.onboardingKey)
    }

    func completeOnboarding() {
        onboardingStep = nil
        #if DEBUG
        if LaunchPreview.current != nil { return }
        #endif
        if !hasCompletedOnboarding {
            UserDefaults.standard.set(true, forKey: Self.onboardingKey)
        }
    }

    func reloadHosts() {
        #if DEBUG
        if LaunchPreview.current != nil { return }
        #endif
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

    func presentPairNewHost(initialMode: PairHostView.Mode = .scan) {
        pairInitialMode = initialMode
        repairHostID = nil
        repairSeedAddress = ""
        repairSeedName = ""
        isShowingPairSheet = true
    }

    func presentRepairHost(_ id: UUID) {
        pairInitialMode = nil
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
        #if DEBUG
        if LaunchPreview.current != nil { throw CancellationError() }
        #endif
        let saved: HostProfile
        if link.isRelayV2 {
            let plan = try store.prepareOrUpsertRelayV2(
                from: link,
                customName: customName,
                isUserEditedName: isUserEditedName
            )
            switch plan {
            case .saveImmediately(let profile):
                stagedRelayV2Pairing = nil
                saved = profile
            case .stageUntilVerified(let existingProfile, let relayV2, let token, let explicitCustomName):
                stagedRelayV2Pairing = StagedRelayV2Pairing(
                    targetProfileID: existingProfile.id,
                    relayV2: relayV2,
                    token: token,
                    explicitCustomName: explicitCustomName
                )
                saved = existingProfile
            case .saveWithDeferredCleanup(let newProfile, let supersededProfileIds):
                stagedRelayV2Pairing = StagedRelayV2Pairing(
                    targetProfileID: newProfile.id,
                    mode: .pruneSuperseded(
                        expectedHostId: newProfile.relayV2?.hostId ?? "",
                        supersededProfileIds: supersededProfileIds
                    )
                )
                saved = newProfile
            }
        } else {
            saved = try store.upsert(
                from: link,
                customName: customName,
                isUserEditedName: isUserEditedName
            )
            stagedRelayV2Pairing = nil
        }
        completeOnboarding()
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

    func handleServerHostIdUpdated(id: UUID) {
        reloadHosts()
        if activeHostID == id {
            pushManager.setActiveHost(activeHost)
        }
    }

    func deleteHost(id: UUID) async throws {
        let targets = store.profilesForDeletion(id: id)
        if !targets.isEmpty {
            await pushManager.bestEffortUnregister(
                profiles: targets,
                activeHostID: activeHostID
            )
        }
        if stagedRelayV2Pairing?.targetProfileID == id {
            stagedRelayV2Pairing = nil
        }
        if activeHostID == id {
            activeHostID = nil
        }
        try await store.delete(id: id)
        reloadHosts()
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
            pendingNotificationClick = nil
            if activeHostID != nil {
                closeSession()
            }
            unmatchedNotificationAlert = UnmatchedNotificationAlert(
                hostName: deepLink.hostName.isEmpty ? nil : deepLink.hostName,
                hostId: deepLink.hostId.isEmpty ? nil : deepLink.hostId
            )
            return
        }
        unmatchedNotificationAlert = nil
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

    // MARK: - Account & E2EE Auto-Pairing

    var mergedHostCatalog: MergedHostCatalog {
        accountManager.mergedCatalog(localHosts: hosts, hostStore: store)
    }

    func presentAccountEntry() {
        if accountManager.isSignedIn {
            isShowingAccountSheet = true
        } else {
            isShowingAccountLogin = true
        }
    }

    func refreshAccountDevices() async {
        await accountManager.refreshDevices()
    }

    @discardableResult
    func connectAccountDevice(_ item: MergedAccountDevice) async -> Bool {
        switch item.action {
        case .directConnect(let profile):
            openHost(profile.id)
            return true
        case .directKnock(let existingProfile):
            guard let saved = await accountManager.connectDirect(
                device: item.device,
                existingProfile: existingProfile,
                hostStore: store
            ) else {
                return false
            }
            completeOnboarding()
            reloadHosts()
            stagedRelayV2Pairing = nil
            pairingRevision += 1
            activeHostID = saved.id
            return true
        case .unavailable:
            return false
        }
    }

    func logoutAccount() async {
        await accountManager.logout()
        isShowingAccountSheet = false
        reloadHosts()
    }
}
