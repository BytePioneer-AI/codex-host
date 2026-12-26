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
    @Published private(set) var pairingSasCode: String?
    @Published var pairingError: String?

    var onSignedIn: (() -> Void)?

    private let accountStore: KeychainAccountStore
    private let deviceCache: AccountDeviceCatalogCache
    private let apiClient: AccountAPIClient
    private var loginTask: Task<Void, Never>?
    private var pairingTask: Task<Void, Never>?
    private var activePairRequestId: String?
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
        baseURL: String = AccountServiceConstants.defaultBaseURL
    ) {
        self.accountStore = accountStore
        let isPreview: Bool
        #if DEBUG
        isPreview = LaunchPreview.current != nil
        #else
        isPreview = false
        #endif

        let loadedCredentials = isPreview ? nil : accountStore.loadCredentials()
        let deviceCache = isPreview ? AccountDeviceCatalogCache.inMemory() : AccountDeviceCatalogCache()
        self.deviceCache = deviceCache
        self.credentials = loadedCredentials
        if let loadedCredentials {
            self.devices = deviceCache.load(userId: loadedCredentials.user.id)
        }

        let weakSelf = WeakAccountManagerBox()
        self.apiClient = AccountAPIClient(
            baseURL: baseURL,
            initialCredentials: loadedCredentials,
            deviceCache: deviceCache,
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

    // MARK: - Devices & E2EE Auto-Pairing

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

    func pairAndConnect(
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
        pairingSasCode = nil

        let resultBox = ResultBox<HostProfile>()
        let task = Task { [weak self] in
            guard let self else { return }
            let ephemeral = DevicePairCrypto.generateEphemeralKeyPair()
            var createdRequestId: String?
            var finalized = false

            do {
                if device.supportsSignalPair {
                    let signalRequestId = "spair_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
                    let signalResult = await apiClient.sendSignalPairRequest(
                        targetDeviceId: device.deviceId,
                        requestId: signalRequestId,
                        fromName: UIDevice.current.name,
                        initiatorPubKey: ephemeral.publicKeyBase64Url
                    )
                    guard !Task.isCancelled, activePairingAttemptId == attemptId else {
                        throw CancellationError()
                    }
                    switch signalResult {
                    case .rejected:
                        throw PairingFailure.rejected
                    case .response(let sigResp):
                        let keys = try DevicePairCrypto.deriveSessionKeys(
                            ownPrivateKey: ephemeral.privateKey,
                            peerPublicKeyBase64Url: sigResp.toPublicKey,
                            requestId: signalRequestId,
                            fromDeviceId: creds.mobileDeviceId,
                            toDeviceId: sigResp.toDeviceId
                        )
                        if activePairingAttemptId == attemptId {
                            pairingSasCode = keys.sasCode
                        }
                        let payload = try DevicePairCrypto.decryptPeerShareEnvelope(
                            key: keys.keyBtoA,
                            ciphertextBase64Url: sigResp.bToACiphertext,
                            requestId: signalRequestId,
                            fromDeviceId: creds.mobileDeviceId,
                            toDeviceId: sigResp.toDeviceId,
                            direction: "b2a"
                        )
                        let saved = try hostStore.upsertFromAccountPairing(
                            payload: payload,
                            accountDeviceId: device.deviceId,
                            shareFingerprint: device.normalizedShareFingerprint,
                            existingProfileId: existingProfile?.id
                        )
                        finalized = true
                        resultBox.value = saved
                        return
                    case .unavailable:
                        break
                    }
                }

                if device.supportsAccountPair,
                   let relayHostId = device.relayHostId,
                   !relayHostId.isEmpty {
                    let fastRequestId = "rpair_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
                    let fastResult = await apiClient.sendRelayPairRequest(
                        relayBaseURL: device.relayUrl,
                        hostId: relayHostId,
                        requestId: fastRequestId,
                        fromDeviceId: creds.mobileDeviceId,
                        fromName: UIDevice.current.name,
                        initiatorPubKey: ephemeral.publicKeyBase64Url
                    )
                    guard !Task.isCancelled, activePairingAttemptId == attemptId else {
                        throw CancellationError()
                    }
                    switch fastResult {
                    case .rejected:
                        throw PairingFailure.rejected
                    case .response(let fastResp):
                        let reportedToDeviceId = fastResp.toDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        let expectStrictDeviceId = !device.deviceId.isEmpty && device.deviceId != relayHostId
                        if expectStrictDeviceId, !reportedToDeviceId.isEmpty, reportedToDeviceId != device.deviceId {
                            throw AccountAPIError.invalidResponse
                        }
                        let toDeviceId = expectStrictDeviceId
                            ? device.deviceId
                            : (reportedToDeviceId.isEmpty ? device.deviceId : reportedToDeviceId)
                        guard let responderPubKey = fastResp.toPublicKey,
                              let ciphertext = fastResp.bToACiphertext else {
                            throw AccountAPIError.invalidResponse
                        }
                        let keys = try DevicePairCrypto.deriveSessionKeys(
                            ownPrivateKey: ephemeral.privateKey,
                            peerPublicKeyBase64Url: responderPubKey,
                            requestId: fastRequestId,
                            fromDeviceId: creds.mobileDeviceId,
                            toDeviceId: toDeviceId
                        )
                        if activePairingAttemptId == attemptId {
                            pairingSasCode = keys.sasCode
                        }
                        let payload = try DevicePairCrypto.decryptPeerShareEnvelope(
                            key: keys.keyBtoA,
                            ciphertextBase64Url: ciphertext,
                            requestId: fastRequestId,
                            fromDeviceId: creds.mobileDeviceId,
                            toDeviceId: toDeviceId,
                            direction: "b2a"
                        )
                        let saved = try hostStore.upsertFromAccountPairing(
                            payload: payload,
                            accountDeviceId: device.deviceId,
                            shareFingerprint: device.normalizedShareFingerprint,
                            existingProfileId: existingProfile?.id
                        )
                        finalized = true
                        resultBox.value = saved
                        return
                    case .unavailable:
                        break
                    }
                }

                let created = try await apiClient.createPairRequest(
                    fromDeviceId: creds.mobileDeviceId,
                    fromName: UIDevice.current.name,
                    toDeviceId: device.deviceId,
                    initiatorPubKey: ephemeral.publicKeyBase64Url
                )
                createdRequestId = created.id
                guard !Task.isCancelled, activePairingAttemptId == attemptId else {
                    throw CancellationError()
                }
                activePairRequestId = created.id

                let fallbackDeadline = Date().addingTimeInterval(60)
                let deadline = min(created.expiresAtDate ?? fallbackDeadline, fallbackDeadline)
                var derivedKeys: DerivedPairSessionKeys?
                var isFirstPoll = true

                while !Task.isCancelled && Date() < deadline {
                    let delayNs: UInt64 = isFirstPoll ? 600_000_000 : 1_000_000_000
                    isFirstPoll = false
                    try await Task.sleep(nanoseconds: delayNs)
                    guard !Task.isCancelled else { throw CancellationError() }

                    let current = try await apiClient.fetchPairRequest(id: created.id)

                    if current.status == .verifying || current.status == .approved {
                        if derivedKeys == nil {
                            guard let responderPubKey = current.responderPubKey, !responderPubKey.isEmpty else {
                                if current.status == .approved {
                                    throw AccountAPIError.invalidResponse
                                }
                                continue
                            }
                            let keys = try DevicePairCrypto.deriveSessionKeys(
                                ownPrivateKey: ephemeral.privateKey,
                                peerPublicKeyBase64Url: responderPubKey,
                                requestId: created.id,
                                fromDeviceId: creds.mobileDeviceId,
                                toDeviceId: device.deviceId
                            )
                            derivedKeys = keys
                            if activePairingAttemptId == attemptId {
                                pairingSasCode = keys.sasCode
                            }
                        }
                    }

                    switch current.status {
                    case .pending:
                        continue
                    case .verifying:
                        continue
                    case .approved:
                        guard let ciphertext = current.responderCiphertext,
                              !ciphertext.isEmpty,
                              let keys = derivedKeys else {
                            throw AccountAPIError.invalidResponse
                        }
                        let payload = try DevicePairCrypto.decryptPeerShareEnvelope(
                            key: keys.keyBtoA,
                            ciphertextBase64Url: ciphertext,
                            requestId: created.id,
                            fromDeviceId: creds.mobileDeviceId,
                            toDeviceId: device.deviceId,
                            direction: "b2a"
                        )
                        let saved = try hostStore.upsertFromAccountPairing(
                            payload: payload,
                            accountDeviceId: device.deviceId,
                            shareFingerprint: device.normalizedShareFingerprint,
                            existingProfileId: existingProfile?.id
                        )
                        finalized = true
                        try? await apiClient.finalizePairRequest(
                            id: created.id,
                            deviceId: creds.mobileDeviceId
                        )
                        resultBox.value = saved
                        return
                    case .rejected:
                        throw PairingFailure.rejected
                    case .expired:
                        throw PairingFailure.expired
                    case .failed, .completed:
                        throw PairingFailure.failed
                    }
                }

                if !Task.isCancelled {
                    throw PairingFailure.timeout
                }
            } catch is CancellationError {
                if let reqId = createdRequestId, !finalized {
                    await apiClient.rejectPairRequest(id: reqId, deviceId: creds.mobileDeviceId)
                }
            } catch {
                if let reqId = createdRequestId, !finalized {
                    await apiClient.rejectPairRequest(id: reqId, deviceId: creds.mobileDeviceId)
                }
                if activePairingAttemptId == attemptId {
                    pairingError = describePairingError(error)
                }
            }
        }

        pairingTask = task
        await task.value

        if activePairingAttemptId == attemptId {
            pairingDeviceId = nil
            pairingStatusMessage = nil
            pairingSasCode = nil
            activePairRequestId = nil
            pairingTask = nil
            activePairingAttemptId = nil
        }

        return resultBox.value
    }

    func cancelActivePairing() {
        pairingTask?.cancel()
        pairingTask = nil
        activePairingAttemptId = nil
        if let reqId = activePairRequestId, let deviceId = credentials?.mobileDeviceId {
            activePairRequestId = nil
            Task { [apiClient] in
                await apiClient.rejectPairRequest(id: reqId, deviceId: deviceId)
            }
        }
        pairingDeviceId = nil
        pairingStatusMessage = nil
        pairingSasCode = nil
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
    }

    private enum PairingFailure: Error {
        case rejected
        case expired
        case timeout
        case failed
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

    private func describePairingError(_ error: Error) -> String {
        if let failure = error as? PairingFailure {
            switch failure {
            case .rejected:
                return L10n.Account.errorPairRejected
            case .expired, .timeout:
                return L10n.Account.errorPairTimeout
            case .failed:
                return L10n.Account.errorPairFailed
            }
        }
        if error is DevicePairCryptoError || error is PairPeerShareConversionError {
            return L10n.Account.errorPairCrypto
        }
        return describeAPIError(error)
    }
}
