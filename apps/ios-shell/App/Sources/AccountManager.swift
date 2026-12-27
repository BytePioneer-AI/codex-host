import CodexHostCore
import Foundation
import UIKit

@MainActor
final class AccountManager: ObservableObject {
    enum DeviceLoginState: Equatable {
        case idle
        case starting
        case awaitingApproval(DeviceCodeStartResponse)
        case approved
        case failed(String)
    }

    @Published private(set) var credentials: AccountCredentials?
    @Published private(set) var devices: [AccountDevice] = []
    @Published private(set) var isLoadingDevices = false
    @Published var devicesError: String?

    @Published private(set) var loginState: DeviceLoginState = .idle
    @Published private(set) var pairingDeviceId: String?
    @Published private(set) var pairingStatusMessage: String?
    @Published var pairingError: String?

    var onSignedIn: (() -> Void)?
    var onClearAccountCachedHosts: (@MainActor (String?) async -> Void)?

    private let accountStore: KeychainAccountStore
    private let apiClient: AccountAPIClient
    private let knockTransport: AccountDirectConnectKnockTransport
    private var loginTask: Task<Void, Never>?
    private var pairingTask: Task<Void, Never>?
    private var activePairingAttemptId: UUID?

    var isSignedIn: Bool {
        credentials != nil
    }

    var user: AccountUser? {
        credentials?.user
    }

    var mobileDeviceId: String? {
        credentials?.mobileDeviceId
    }

    init(
        accountStore: KeychainAccountStore = KeychainAccountStore(),
        baseURL: String = AccountServiceConstants.defaultBaseURL,
        knockTransport: AccountDirectConnectKnockTransport = URLSessionAccountKnockTransport()
    ) {
        self.accountStore = accountStore
        self.knockTransport = knockTransport
        let isPreview: Bool
        #if DEBUG
        isPreview = LaunchPreview.current != nil
        #else
        isPreview = false
        #endif

        let loadedCredentials = isPreview ? nil : accountStore.loadCredentials()
        self.credentials = loadedCredentials

        let weakSelf = WeakAccountManagerBox()
        self.apiClient = AccountAPIClient(
            baseURL: baseURL,
            initialCredentials: loadedCredentials,
            onCredentialsUpdated: { updated in
                try? accountStore.saveCredentials(updated)
                Task { @MainActor in
                    weakSelf.value?.credentials = updated
                }
            },
            onSessionExpired: {
                try? accountStore.clearCredentials()
                Task { @MainActor in
                    weakSelf.value?.handleSessionExpiredOnMain()
                }
            }
        )
        weakSelf.value = self
    }

    func mergedCatalog(localHosts: [HostProfile], hostStore: KeychainHostStore) -> MergedHostCatalog {
        AccountDeviceMerger.merge(
            devices: devices,
            localHosts: localHosts,
            currentMobileDeviceId: credentials?.mobileDeviceId,
            currentUserId: credentials?.user.id,
            tokenFor: { hostStore.token(for: $0) }
        )
    }

    // MARK: - Device Code Login

    func startDeviceLogin() {
        #if DEBUG
        if LaunchPreview.current != nil { return }
        #endif

        loginTask?.cancel()
        loginState = .starting

        loginTask = Task { [weak self] in
            guard let self else { return }
            do {
                let deviceName = UIDevice.current.name
                let started = try await apiClient.startDeviceLogin(clientName: deviceName)
                guard !Task.isCancelled else { return }

                loginState = .awaitingApproval(started)
                openVerificationURL(started)
                await pollForDeviceApproval(started)
            } catch is CancellationError {
                if case .starting = loginState {
                    loginState = .idle
                }
            } catch {
                guard !Task.isCancelled else { return }
                loginState = .failed(describeAPIError(error))
            }
        }
    }

    func reopenLoginBrowser() {
        guard case .awaitingApproval(let started) = loginState else { return }
        openVerificationURL(started)
    }

    func cancelDeviceLogin() {
        loginTask?.cancel()
        loginTask = nil
        loginState = .idle
    }

    private func openVerificationURL(_ started: DeviceCodeStartResponse) {
        let candidate = started.verificationUriComplete.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = started.verificationUri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: candidate.isEmpty ? fallback : candidate) else {
            return
        }
        UIApplication.shared.open(url)
    }

    private func pollForDeviceApproval(_ started: DeviceCodeStartResponse) async {
        let deadline = Date().addingTimeInterval(max(30, started.expiresIn))
        var intervalSeconds = started.effectiveIntervalSeconds

        while !Task.isCancelled && Date() < deadline {
            do {
                try await Task.sleep(nanoseconds: UInt64(intervalSeconds * 1_000_000_000))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }

            do {
                let poll = try await apiClient.pollDeviceLogin(deviceCode: started.deviceCode)
                guard !Task.isCancelled else { return }

                switch poll.status {
                case .pending:
                    continue
                case .slowDown:
                    intervalSeconds += 5
                    continue
                case .expired:
                    loginState = .failed(L10n.Account.errorLoginExpired)
                    return
                case .denied:
                    loginState = .failed(L10n.Account.errorLoginDenied)
                    return
                case .approved:
                    guard let accessToken = poll.accessToken, !accessToken.isEmpty,
                          let refreshToken = poll.refreshToken, !refreshToken.isEmpty,
                          let user = poll.user else {
                        loginState = .failed(L10n.Account.errorInvalidResponse)
                        return
                    }
                    // Clear any cached credentials belonging to a previously signed-in account.
                    await onClearAccountCachedHosts?(user.id)

                    let mobileId = accountStore.loadOrCreateMobileDeviceId()
                    let newCredentials = AccountCredentials(
                        accessToken: accessToken,
                        refreshToken: refreshToken,
                        relayToken: poll.relayToken,
                        user: user,
                        mobileDeviceId: mobileId
                    )
                    try accountStore.saveCredentials(newCredentials)
                    await apiClient.setCredentials(newCredentials)
                    credentials = newCredentials
                    devicesError = nil
                    pairingError = nil
                    loginState = .approved
                    onSignedIn?()
                    Task { [weak self] in
                        await self?.refreshDevices()
                    }
                    return
                }
            } catch is CancellationError {
                return
            } catch let error as AccountAPIError {
                switch error {
                case .httpError(let status, _) where status == 400 || status == 404 || status == 410:
                    loginState = .failed(L10n.Account.errorLoginExpired)
                    return
                case .httpError(let status, _) where status == 429:
                    intervalSeconds += 5
                    continue
                default:
                    // Transient network/server glitch: keep polling until expiry.
                    continue
                }
            } catch {
                continue
            }
        }

        if !Task.isCancelled {
            loginState = .failed(L10n.Account.errorLoginExpired)
        }
    }

    // MARK: - Directory & Same-Account Direct Connect

    func refreshDevices() async {
        #if DEBUG
        if LaunchPreview.current != nil { return }
        #endif
        guard isSignedIn else {
            devices = []
            devicesError = nil
            return
        }

        isLoadingDevices = true
        defer { isLoadingDevices = false }

        do {
            let fetched = try await apiClient.fetchDevices()
            devices = fetched
            devicesError = nil
        } catch is CancellationError {
            return
        } catch {
            devicesError = describeAPIError(error)
        }
    }

    func connectDirect(
        device: AccountDevice,
        existingProfile: HostProfile?,
        hostStore: KeychainHostStore
    ) async -> HostProfile? {
        #if DEBUG
        if LaunchPreview.current != nil { return nil }
        #endif

        guard let creds = credentials else {
            pairingError = L10n.Account.errorSessionExpired
            return nil
        }

        cancelActivePairing()
        let attemptId = UUID()
        activePairingAttemptId = attemptId
        pairingError = nil
        pairingDeviceId = device.deviceId
        pairingStatusMessage = L10n.Account.pairingEstablishing

        let resultBox = ResultBox<HostProfile>()
        let clientName = UIDevice.current.name
        let apiClient = self.apiClient
        let knockTransport = self.knockTransport

        let task = Task { [weak self] in
            guard let self else { return }
            do {
                let result = try await AccountDirectConnector.connect(
                    device: device,
                    fromDeviceId: creds.mobileDeviceId,
                    clientName: clientName,
                    clientPlatform: AccountServiceConstants.clientKind,
                    apiClient: apiClient,
                    knockTransport: knockTransport
                )
                guard !Task.isCancelled, activePairingAttemptId == attemptId else {
                    throw CancellationError()
                }

                let fallbackRelayPin: String? = {
                    guard let payloadRelay = result.payload.relayV2,
                          let dirUrl = device.normalizedRelayUrl else {
                        return nil
                    }
                    let payloadUrl = payloadRelay.relayUrl
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
                    return payloadUrl == dirUrl ? device.normalizedRelayPin : nil
                }()

                let saved = try hostStore.upsertFromAccountPairing(
                    payload: result.payload,
                    accountDeviceId: device.deviceId,
                    accountUserId: creds.user.id,
                    shareFingerprint: device.normalizedShareFingerprint,
                    fallbackRelayPin: fallbackRelayPin,
                    existingProfileId: existingProfile?.id
                )
                resultBox.value = saved
            } catch is CancellationError {
                return
            } catch {
                if activePairingAttemptId == attemptId {
                    pairingError = describeDirectConnectError(error, deviceName: device.name)
                }
            }
        }

        pairingTask = task
        await task.value

        if activePairingAttemptId == attemptId {
            pairingDeviceId = nil
            pairingStatusMessage = nil
            pairingTask = nil
            activePairingAttemptId = nil
        }

        return resultBox.value
    }

    func cancelActivePairing() {
        pairingTask?.cancel()
        pairingTask = nil
        activePairingAttemptId = nil
        pairingDeviceId = nil
        pairingStatusMessage = nil
    }

    // MARK: - Logout

    func logout() async {
        loginTask?.cancel()
        loginTask = nil
        cancelActivePairing()

        let existing = credentials
        credentials = nil
        devices = []
        devicesError = nil
        pairingError = nil
        loginState = .idle

        await apiClient.setCredentials(nil)
        try? accountStore.clearCredentials()
        await onClearAccountCachedHosts?(nil)

        if let existing {
            await apiClient.logout(
                accessToken: existing.accessToken,
                refreshToken: existing.refreshToken
            )
        }
    }

    func openAccountManagementWebPage() {
        guard let url = URL(string: AccountServiceConstants.accountManageURL) else { return }
        UIApplication.shared.open(url)
    }

    private func handleSessionExpiredOnMain() {
        cancelActivePairing()
        credentials = nil
        devices = []
        devicesError = L10n.Account.errorSessionExpired
        loginState = .idle
        Task { [weak self] in
            await self?.onClearAccountCachedHosts?(nil)
        }
    }

    private final class ResultBox<T>: @unchecked Sendable {
        var value: T?
    }

    private final class WeakAccountManagerBox: @unchecked Sendable {
        weak var value: AccountManager?
    }

    private func describeAPIError(_ error: Error) -> String {
        if let apiError = error as? AccountAPIError {
            switch apiError {
            case .notSignedIn, .sessionExpired:
                return L10n.Account.errorSessionExpired
            case .invalidURL, .invalidResponse:
                return L10n.Account.errorInvalidResponse
            case .httpError(_, let message):
                if let message, !message.isEmpty {
                    return message
                }
                return L10n.Account.errorNetwork
            case .networkError:
                return L10n.Account.errorNetwork
            }
        }
        return error.localizedDescription
    }

    private func describeDirectConnectError(_ error: Error, deviceName: String) -> String {
        if let directError = error as? AccountDirectConnectError {
            switch directError {
            case .hostUnreachable:
                return L10n.Account.errorHostUnreachable(name: deviceName)
            case .hostSignatureInvalid:
                return L10n.Account.errorHostSignatureInvalid(name: deviceName)
            case .missingHostPublicKey:
                return L10n.Account.errorHostKeyMissing(name: deviceName)
            case .missingEndpoint:
                return L10n.Account.errorMissingEndpoint(name: deviceName)
            case .hostRejected(let code, _):
                if code == "rejected" {
                    return L10n.Account.errorPairRejected
                }
                return L10n.Account.errorPairFailed
            case .ticketInvalid:
                return L10n.Account.errorPairFailed
            case .cryptoFailure, .payloadInvalid:
                return L10n.Account.errorPairCrypto
            case .invalidDevice, .malformedResponse:
                return L10n.Account.errorPairFailed
            }
        }
        if error is DevicePairCryptoError || error is PairPeerShareConversionError {
            return L10n.Account.errorPairCrypto
        }
        return describeAPIError(error)
    }
}
