import CodexHostCore
import Combine
import Foundation
import Security
import UIKit
import UserNotifications

final class CodexHostAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        MobileDownloadStore.cleanupTemporaryDownloads()
        UNUserNotificationCenter.current().delegate = self
        Task { @MainActor in
            PushNotificationManager.shared.start()
        }
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let hex = ApnsTokenFormatting.hexString(from: deviceToken)
        Task { @MainActor in
            PushNotificationManager.shared.didRegisterForRemoteNotifications(hexToken: hex)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        let nsError = error as NSError
        let message = "\(error.localizedDescription) (\(nsError.domain) \(nsError.code))"
        Task { @MainActor in
            PushNotificationManager.shared.didFailToRegisterForRemoteNotifications(message: message)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let deepLink = NotificationDeepLink.parse(apnsUserInfo: notification.request.content.userInfo)
        return await MainActor.run {
            PushNotificationManager.shared.presentationOptions(for: deepLink)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let deepLink = NotificationDeepLink.parse(apnsUserInfo: response.notification.request.content.userInfo)
        guard let deepLink else { return }
        await MainActor.run {
            PushNotificationManager.shared.handleIncomingDeepLink(deepLink)
        }
    }
}

@MainActor
final class PushNotificationManager: ObservableObject {
    enum TestNotificationState: Equatable {
        case idle
        case sending
        case succeeded(sent: Int)
        case failed(reason: String)
    }

    static let shared = PushNotificationManager()

    private static let preferencesDefaultsKey = "ai.bytepioneer.codexhost.ios.notification-preferences-v1"
    private static let promptedInitialPermissionKey = "ai.bytepioneer.codexhost.ios.notification-initial-prompt-v1"
    private static let deviceIdDefaultsKey = "ai.bytepioneer.codexhost.ios.apns-device-id"
    private static let deviceIdKeychainService = "ai.bytepioneer.codexhost.ios.device-id"
    private static let deviceIdKeychainAccount = "apns-device-id"

    let deviceId: String
    let liveActivityManager = LiveActivityManager()

    @Published var preferences: MobileNotificationPreferences {
        didSet {
            guard preferences != oldValue else { return }
            persistPreferences(preferences)
            if !preferences.liveActivityEnabled {
                liveActivityManager.endAllActivities(immediate: true)
                markAllActivityTokensCleared()
            } else if preferences.hideTitles != oldValue.hideTitles {
                liveActivityManager.reapplyPreferences(preferences)
            }
            bumpRegistrationRevision()
        }
    }

    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published private(set) var areLiveActivitiesEnabled: Bool = true
    @Published private(set) var isRegisteredForRemoteNotifications: Bool = false
    @Published private(set) var alertToken: String?
    @Published private(set) var pushToStartToken: String?
    @Published private(set) var activityTokensByHostId: [String: String] = [:]
    @Published private(set) var registrationRevision: Int = 0
    @Published private(set) var registrationPayloadJSON: String = ""
    @Published private(set) var lastRegistrationError: String?
    @Published private(set) var lastSyncError: String?
    @Published private(set) var testState: TestNotificationState = .idle

    var activityToken: String? {
        activityToken(forHostId: activeHostId)
    }

    var onSendTestRequest: ((String) -> Bool)?
    var onSyncRegistrationNow: (() -> Void)?
    var onUnregisterActiveHost: ((UUID, String) async -> Bool)?

    private let authClient = AuthSessionClient()

    private var deepLinkHandler: ((NotificationDeepLink) -> Void)?
    private var bufferedDeepLink: NotificationDeepLink?
    private var started = false
    private var hasPromptedInitialPermission: Bool
    private var cancellables: Set<AnyCancellable> = []
    private var testTimeoutTask: Task<Void, Never>?

    private var activeHostUUID: UUID?
    private var activeHostId: String?
    private var activeHostName: String = ""
    private var activeSessionId: String = ""
    private var activeRoomId: String = ""

    private init() {
        self.deviceId = Self.loadOrCreateStableDeviceId()
        self.preferences = Self.loadPreferences()
        self.hasPromptedInitialPermission = UserDefaults.standard.bool(forKey: Self.promptedInitialPermissionKey)
        self.areLiveActivitiesEnabled = liveActivityManager.areActivitiesEnabled
        self.registrationPayloadJSON = Self.encodePayload(
            deviceId: self.deviceId,
            alertToken: nil,
            pushToStartToken: nil,
            activityToken: nil,
            preferences: self.preferences
        )

        liveActivityManager.$areActivitiesEnabled
            .receive(on: RunLoop.main)
            .sink { [weak self] enabled in
                self?.areLiveActivitiesEnabled = enabled
            }
            .store(in: &cancellables)

        liveActivityManager.onPushToStartTokenChange = { [weak self] token in
            guard let self else { return }
            if self.pushToStartToken != token {
                self.pushToStartToken = token
                self.bumpRegistrationRevision()
            }
        }

        liveActivityManager.onActivityTokenChange = { [weak self] hostId, token in
            guard let self else { return }
            let cleanHostId = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanHostId.isEmpty else { return }
            let changed: Bool
            if let token {
                if self.activityTokensByHostId[cleanHostId] != token {
                    self.activityTokensByHostId[cleanHostId] = token
                    changed = true
                } else {
                    changed = false
                }
            } else {
                changed = self.activityTokensByHostId.removeValue(forKey: cleanHostId) != nil
            }
            if changed {
                self.bumpRegistrationRevision()
            }
        }

        NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshSystemPermissions()
            }
        }
    }

    func start() {
        guard !started else { return }
        started = true
        liveActivityManager.startObserving()
        refreshSystemPermissions()
    }

    func attachDeepLinkHandler(_ handler: @escaping (NotificationDeepLink) -> Void) {
        deepLinkHandler = handler
        if let pending = bufferedDeepLink {
            bufferedDeepLink = nil
            handler(pending)
        }
    }

    func refreshSystemPermissions() {
        liveActivityManager.refreshAuthorizationStatus()
        isRegisteredForRemoteNotifications = UIApplication.shared.isRegisteredForRemoteNotifications
        if !preferences.shouldUnregister {
            UIApplication.shared.registerForRemoteNotifications()
        }
        Task { @MainActor [weak self] in
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            guard let self else { return }
            self.authorizationStatus = settings.authorizationStatus
            self.isRegisteredForRemoteNotifications = UIApplication.shared.isRegisteredForRemoteNotifications
        }
    }

    func promptForNotificationsOnFirstSessionOpenIfNeeded() {
        guard !hasPromptedInitialPermission, !preferences.enabled else { return }
        markInitialPermissionPrompted()

        Task { @MainActor [weak self] in
            guard let self else { return }
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            self.authorizationStatus = settings.authorizationStatus

            let systemAuthorized: Bool?
            switch settings.authorizationStatus {
            case .notDetermined:
                systemAuthorized = nil
            case .authorized, .provisional, .ephemeral:
                systemAuthorized = true
            case .denied:
                systemAuthorized = false
            @unknown default:
                systemAuthorized = false
            }

            let action = NotificationOnboardingPolicy.actionOnFirstSessionOpen(
                hasPromptedBefore: false,
                preferencesEnabled: self.preferences.enabled,
                systemAuthorized: systemAuthorized
            )
            switch action {
            case .requestSystemPermission:
                do {
                    let granted = try await UNUserNotificationCenter.current().requestAuthorization(
                        options: [.alert, .sound, .badge]
                    )
                    let updated = await UNUserNotificationCenter.current().notificationSettings()
                    self.authorizationStatus = updated.authorizationStatus
                    if granted || Self.isAuthorized(updated.authorizationStatus) {
                        self.preferences.enabled = true
                        UIApplication.shared.registerForRemoteNotifications()
                    }
                } catch {
                    // Keep disabled without reprompting.
                }
            case .autoEnableWithoutPrompt:
                self.preferences.enabled = true
                UIApplication.shared.registerForRemoteNotifications()
            case .doNothing:
                break
            }
        }
    }

    func setNotificationsEnabled(_ enabled: Bool) {
        markInitialPermissionPrompted()
        if !enabled {
            preferences.enabled = false
            return
        }

        Task { @MainActor [weak self] in
            guard let self else { return }
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            self.authorizationStatus = settings.authorizationStatus

            switch settings.authorizationStatus {
            case .notDetermined:
                do {
                    let granted = try await UNUserNotificationCenter.current().requestAuthorization(
                        options: [.alert, .sound, .badge]
                    )
                    let updated = await UNUserNotificationCenter.current().notificationSettings()
                    self.authorizationStatus = updated.authorizationStatus
                    if granted || Self.isAuthorized(updated.authorizationStatus) {
                        self.preferences.enabled = true
                        UIApplication.shared.registerForRemoteNotifications()
                    } else {
                        self.preferences.enabled = false
                    }
                } catch {
                    self.preferences.enabled = false
                }
            case .authorized, .provisional, .ephemeral:
                self.preferences.enabled = true
                UIApplication.shared.registerForRemoteNotifications()
            case .denied:
                self.preferences.enabled = false
            @unknown default:
                self.preferences.enabled = false
            }
        }
    }

    func didRegisterForRemoteNotifications(hexToken: String) {
        lastRegistrationError = nil
        isRegisteredForRemoteNotifications = UIApplication.shared.isRegisteredForRemoteNotifications
        guard let normalized = ApnsTokenFormatting.normalizeHexToken(hexToken) else { return }
        // APNs may confirm the same token after the host dropped its registration.
        // A fresh system callback must reach the host even if the last JSON is identical.
        if normalized == alertToken {
            if !preferences.shouldUnregister { onSyncRegistrationNow?() }
            return
        }
        alertToken = normalized
        bumpRegistrationRevision()
    }

    func didFailToRegisterForRemoteNotifications(message: String) {
        lastRegistrationError = message
        isRegisteredForRemoteNotifications = UIApplication.shared.isRegisteredForRemoteNotifications
    }

    func handleRegistrationSyncResult(ok: Bool, reason: String?) {
        if ok {
            lastSyncError = nil
        } else {
            let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            lastSyncError = trimmed.isEmpty ? "sync_failed" : trimmed
        }
    }

    var diagnosticSummary: String {
        let authLabel: String
        switch authorizationStatus {
        case .notDetermined: authLabel = "notDetermined"
        case .denied: authLabel = "denied"
        case .authorized: authLabel = "authorized"
        case .provisional: authLabel = "provisional"
        case .ephemeral: authLabel = "ephemeral"
        @unknown default: authLabel = "unknown(\(authorizationStatus.rawValue))"
        }
        let alertLabel = alertToken.map { "ok(\($0.count))" } ?? "nil"
        let liveLabel = pushToStartToken.map { "ok(\($0.count))" } ?? "nil"
        let osRegLabel = isRegisteredForRemoteNotifications ? "yes" : "no"
        return "auth=\(authLabel) · osReg=\(osRegLabel) · alert=\(alertLabel) · live=\(liveLabel)"
    }

    func setActiveHost(_ profile: HostProfile?) {
        let nextUUID = profile?.id
        let nextHostId = profile?.notificationHostId
        let didChangeHost = nextUUID != activeHostUUID || nextHostId != activeHostId
        activeHostUUID = nextUUID
        activeHostId = nextHostId
        activeHostName = profile?.name ?? ""
        if didChangeHost {
            activeSessionId = ""
            activeRoomId = ""
            rebuildRegistrationPayload()
        }
        if profile == nil {
            resetTestState()
        }
    }

    func activityToken(forHostId hostId: String?) -> String? {
        guard let cleanHostId = hostId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !cleanHostId.isEmpty else {
            return nil
        }
        return activityTokensByHostId[cleanHostId]
    }

    func registrationPayloadJSON(forHostId hostId: String?) -> String {
        Self.encodePayload(
            deviceId: deviceId,
            alertToken: alertToken,
            pushToStartToken: pushToStartToken,
            activityToken: activityToken(forHostId: hostId),
            preferences: preferences
        )
    }

    func handleForegroundStateUpdate(
        _ body: [String: Any],
        hostUUID: UUID,
        hostId: String,
        hostName: String
    ) {
        let state = ForegroundNotificationState.from(dictionary: body)
        activeHostUUID = hostUUID
        activeHostId = hostId
        activeHostName = hostName
        activeSessionId = state.activeSessionId
        activeRoomId = state.activeRoomId

        Task {
            try? await UNUserNotificationCenter.current().setBadgeCount(state.unreadCount)
        }

        liveActivityManager.syncForegroundState(
            state,
            hostProfileId: hostUUID,
            hostId: hostId,
            hostName: hostName,
            preferences: preferences
        )
    }

    func presentationOptions(for deepLink: NotificationDeepLink?) -> UNNotificationPresentationOptions {
        if let deepLink,
           deepLink.shouldSuppressInForeground(
               activeHostId: activeHostId,
               activeHostUUID: activeHostUUID,
               activeSessionId: activeSessionId,
               activeRoomId: activeRoomId
           ) {
            return []
        }
        return [.banner, .sound, .list]
    }

    func handleIncomingDeepLink(_ deepLink: NotificationDeepLink) {
        if let deepLinkHandler {
            deepLinkHandler(deepLink)
        } else {
            bufferedDeepLink = deepLink
        }
    }

    func sendTestNotification() {
        testTimeoutTask?.cancel()
        guard preferences.enabled else {
            testState = .failed(reason: "notifications_disabled")
            return
        }
        isRegisteredForRemoteNotifications = UIApplication.shared.isRegisteredForRemoteNotifications
        if alertToken == nil {
            UIApplication.shared.registerForRemoteNotifications()
        } else {
            onSyncRegistrationNow?()
        }
        guard let dispatch = onSendTestRequest, dispatch(deviceId) else {
            testState = .failed(reason: "no_active_host")
            return
        }

        testState = .sending
        testTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(12))
            guard let self, !Task.isCancelled, self.testState == .sending else { return }
            self.testState = .failed(reason: "timeout")
        }
    }

    func handleTestResult(ok: Bool, sent: Int, reason: String?) {
        testTimeoutTask?.cancel()
        testTimeoutTask = nil
        if ok {
            testState = .succeeded(sent: sent)
        } else {
            let baseReason = reason?.isEmpty == false ? reason! : "unknown"
            if baseReason == "missing_alert_token" {
                if let apnsError = lastRegistrationError, !apnsError.isEmpty {
                    testState = .failed(reason: "missing_alert_token (\(apnsError))")
                    return
                }
                if let syncError = lastSyncError, !syncError.isEmpty {
                    testState = .failed(reason: "missing_alert_token (\(syncError))")
                    return
                }
            }
            testState = .failed(reason: baseReason)
        }
    }

    func resetTestState() {
        testTimeoutTask?.cancel()
        testTimeoutTask = nil
        testState = .idle
    }

    /// Best-effort short-timeout `codexhost/apnsUnregister` before removing host credentials.
    /// Never throws or blocks local deletion if a computer is offline or unreachable.
    func bestEffortUnregister(
        profiles: [(profile: HostProfile, token: String?)],
        activeHostID: UUID?,
        timeoutSeconds: TimeInterval = 2.5
    ) async {
        guard !profiles.isEmpty else { return }
        let targetDeviceId = deviceId
        let unregisterActive = onUnregisterActiveHost
        let client = authClient

        let fallbackUnregister: @Sendable (HostProfile, String?) async -> Void = { profile, token in
            if let relayV2 = profile.relayV2,
               let token,
               !token.isEmpty {
                _ = await RelayV2OneShotHttpClient.unregisterApns(
                    relayV2: relayV2,
                    accessKey: token,
                    deviceId: targetDeviceId,
                    timeoutSeconds: timeoutSeconds
                )
                return
            }
            if profile.relayV2 == nil,
               let origin = profile.parsedOrigin,
               let token,
               !token.isEmpty {
                await client.unregisterApns(
                    origin: origin,
                    token: token,
                    deviceId: targetDeviceId,
                    timeoutSeconds: timeoutSeconds
                )
            }
        }

        await withTaskGroup(of: Void.self) { group in
            for (profile, token) in profiles {
                if let activeHostID, profile.id == activeHostID, let unregisterActive {
                    group.addTask { @MainActor in
                        let handled = await unregisterActive(profile.id, targetDeviceId)
                        if !handled {
                            await fallbackUnregister(profile, token)
                        }
                    }
                    continue
                }
                if let token, !token.isEmpty, profile.relayV2 != nil || profile.parsedOrigin != nil {
                    group.addTask {
                        await fallbackUnregister(profile, token)
                    }
                }
            }
            await group.waitForAll()
        }
    }

    func openSystemNotificationSettings() {
        if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        } else {
            openSystemAppSettings()
        }
    }

    func openSystemAppSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }

    // MARK: - Private

    private func markInitialPermissionPrompted() {
        #if DEBUG
        if LaunchPreview.current != nil { return }
        #endif
        guard !hasPromptedInitialPermission else { return }
        hasPromptedInitialPermission = true
        UserDefaults.standard.set(true, forKey: Self.promptedInitialPermissionKey)
    }

    private func markAllActivityTokensCleared() {
        for key in Array(activityTokensByHostId.keys) {
            activityTokensByHostId[key] = ""
        }
    }

    private func bumpRegistrationRevision() {
        registrationRevision &+= 1
        rebuildRegistrationPayload()
    }

    private func rebuildRegistrationPayload() {
        let next = registrationPayloadJSON(forHostId: activeHostId)
        if next != registrationPayloadJSON {
            registrationPayloadJSON = next
        }
    }

    private static func encodePayload(
        deviceId: String,
        alertToken: String?,
        pushToStartToken: String?,
        activityToken: String?,
        preferences: MobileNotificationPreferences
    ) -> String {
        let payload = ApnsRegistrationPayload.build(
            deviceId: deviceId,
            alertToken: alertToken,
            pushToStartToken: pushToStartToken,
            activityToken: activityToken,
            environment: .current,
            gatewayUrl: ApnsRegistrationPayload.officialGatewayUrl,
            preferences: preferences
        )
        return payload.toJSONString() ?? #"{"action":"unregister","deviceId":""}"#
    }

    var notificationsEnabled: Bool {
        preferences.enabled && Self.isAuthorized(authorizationStatus)
    }

    private static func isAuthorized(_ status: UNAuthorizationStatus) -> Bool {
        status == .authorized || status == .provisional || status == .ephemeral
    }

    private static func loadPreferences() -> MobileNotificationPreferences {
        guard let data = UserDefaults.standard.data(forKey: preferencesDefaultsKey),
              let decoded = try? JSONDecoder().decode(MobileNotificationPreferences.self, from: data) else {
            return .default
        }
        return decoded
    }

    private func persistPreferences(_ prefs: MobileNotificationPreferences) {
        #if DEBUG
        if LaunchPreview.current != nil { return }
        #endif
        if let data = try? JSONEncoder().encode(prefs) {
            UserDefaults.standard.set(data, forKey: Self.preferencesDefaultsKey)
        }
    }

    private static func loadOrCreateStableDeviceId() -> String {
        #if DEBUG
        if LaunchPreview.current != nil { return UUID().uuidString.lowercased() }
        #endif
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: deviceIdKeychainService,
            kSecAttrAccount as String: deviceIdKeychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
           let data = item as? Data,
           let existing = String(data: data, encoding: .utf8),
           !existing.isEmpty {
            return existing
        }

        if let fallback = UserDefaults.standard.string(forKey: deviceIdDefaultsKey), !fallback.isEmpty {
            saveDeviceIdToKeychain(fallback)
            return fallback
        }

        let created = UUID().uuidString.lowercased()
        saveDeviceIdToKeychain(created)
        UserDefaults.standard.set(created, forKey: deviceIdDefaultsKey)
        return created
    }

    private static func saveDeviceIdToKeychain(_ deviceId: String) {
        guard let data = deviceId.data(using: .utf8) else { return }
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: deviceIdKeychainService,
            kSecAttrAccount as String: deviceIdKeychainAccount,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if updateStatus == errSecSuccess { return }

        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(addQuery as CFDictionary, nil)
    }
}
