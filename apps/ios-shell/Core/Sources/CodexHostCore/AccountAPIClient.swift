import Foundation

public protocol AccountHTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public final class URLSessionAccountTransport: AccountHTTPTransport, @unchecked Sendable {
    private let session: URLSession

    public init(timeoutSeconds: TimeInterval = 20) {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = timeoutSeconds
        config.timeoutIntervalForResource = timeoutSeconds
        self.session = URLSession(configuration: config)
    }

    deinit {
        session.invalidateAndCancel()
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw AccountAPIError.invalidResponse
        }
        return (data, http)
    }
}

public enum AccountAPIError: Error, Equatable, Sendable {
    case notSignedIn
    case invalidURL
    case invalidResponse
    case sessionExpired
    case httpError(statusCode: Int, message: String?)
    case networkError(String)
}

public enum RelayAccountPairAttemptResult: Equatable, Sendable {
    case response(RelayAccountPairResponse)
    case rejected(String?)
    case unavailable
}

public actor AccountAPIClient {
    private let baseURL: String
    private let relayBaseURL: String
    private let transport: AccountHTTPTransport
    private let onCredentialsUpdated: (@Sendable (AccountCredentials) -> Void)?
    private let onSessionExpired: (@Sendable () -> Void)?

    private var credentials: AccountCredentials?
    private var sessionEpoch: UInt64 = 0
    private var inflightRefresh: Task<AccountCredentials, Error>?

    public init(
        baseURL: String = AccountServiceConstants.defaultBaseURL,
        relayBaseURL: String = AccountServiceConstants.defaultRelayBaseURL,
        transport: AccountHTTPTransport = URLSessionAccountTransport(),
        initialCredentials: AccountCredentials? = nil,
        onCredentialsUpdated: (@Sendable (AccountCredentials) -> Void)? = nil,
        onSessionExpired: (@Sendable () -> Void)? = nil
    ) {
        self.baseURL = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
        self.relayBaseURL = relayBaseURL.hasSuffix("/") ? String(relayBaseURL.dropLast()) : relayBaseURL
        self.transport = transport
        self.credentials = initialCredentials
        self.onCredentialsUpdated = onCredentialsUpdated
        self.onSessionExpired = onSessionExpired
    }

    public func setCredentials(_ newCredentials: AccountCredentials?) {
        sessionEpoch &+= 1
        inflightRefresh?.cancel()
        inflightRefresh = nil
        credentials = newCredentials
    }

    public func currentCredentials() -> AccountCredentials? {
        credentials
    }

    // MARK: - Device Code Login (Unauthenticated)

    public func startDeviceLogin(clientName: String) async throws -> DeviceCodeStartResponse {
        struct Payload: Encodable {
            let clientKind: String
            let clientName: String
        }
        let body = Payload(
            clientKind: AccountServiceConstants.clientKind,
            clientName: clientName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? "iPhone"
                : clientName.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        let data = try await sendUnauthenticated(
            method: "POST",
            path: "/v1/device/start",
            jsonBody: body
        )
        return try decode(DeviceCodeStartResponse.self, from: data)
    }

    public func pollDeviceLogin(deviceCode: String) async throws -> DeviceCodePollResponse {
        struct Payload: Encodable {
            let deviceCode: String
        }
        let data = try await sendUnauthenticated(
            method: "POST",
            path: "/v1/device/poll",
            jsonBody: Payload(deviceCode: deviceCode)
        )
        return try decode(DeviceCodePollResponse.self, from: data)
    }

    public func refreshTokens(refreshToken: String) async throws -> AuthRefreshResponse {
        struct Payload: Encodable {
            let refreshToken: String
        }
        let data = try await sendUnauthenticated(
            method: "POST",
            path: "/v1/auth/refresh",
            jsonBody: Payload(refreshToken: refreshToken)
        )
        return try decode(AuthRefreshResponse.self, from: data)
    }

    public func logout(accessToken: String, refreshToken: String) async {
        struct Payload: Encodable {
            let refreshToken: String
        }
        guard let request = try? makeRequest(
            method: "POST",
            path: "/v1/auth/logout",
            bearerToken: accessToken,
            jsonBody: Payload(refreshToken: refreshToken)
        ) else {
            return
        }
        _ = try? await transport.send(request)
    }

    // MARK: - Authorized Device & Pairing Endpoints

    public func ensureRelayToken(forceRefresh: Bool = false) async -> String? {
        guard let current = credentials else { return nil }
        if !forceRefresh,
           let existing = current.relayToken?.trimmingCharacters(in: .whitespacesAndNewlines),
           !existing.isEmpty {
            return existing
        }
        let startEpoch = sessionEpoch
        do {
            let data = try await sendAuthorized(method: "POST", path: "/v1/relay-token")
            let decoded = try decode(RelayTokenResponse.self, from: data)
            let token = decoded.relayToken.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty else { return current.relayToken }
            if sessionEpoch == startEpoch, let latest = credentials {
                let updated = AccountCredentials(
                    accessToken: latest.accessToken,
                    refreshToken: latest.refreshToken,
                    relayToken: token,
                    user: latest.user,
                    mobileDeviceId: latest.mobileDeviceId
                )
                credentials = updated
                onCredentialsUpdated?(updated)
            }
            return token
        } catch {
            return current.relayToken
        }
    }

    public func fetchRelayOnlineHosts() async -> [RelayOnlineHost]? {
        guard let (data, response) = await sendRelayRequest(
            relayOrigin: relayBaseURL,
            method: "GET",
            path: "/v2/account/hosts",
            encodedBody: nil
        ) else {
            return nil
        }
        guard (200..<300).contains(response.statusCode),
              let decoded = try? JSONDecoder().decode(RelayAccountHostsResponse.self, from: data) else {
            return nil
        }
        return decoded.hosts
    }

    public func fetchDevices() async throws -> [AccountDevice] {
        async let relayHostsTask = fetchRelayOnlineHosts()
        let directoryResult: Result<[AccountDevice], Error>
        do {
            let data = try await sendAuthorized(method: "GET", path: "/v1/devices")
            let decoded = try decode(AccountDevicesResponse.self, from: data)
            directoryResult = .success(decoded.devices)
        } catch {
            directoryResult = .failure(error)
        }
        let relayHosts = await relayHostsTask

        switch directoryResult {
        case .success(let devices):
            return AccountDeviceRelayMerger.merge(
                directoryDevices: devices,
                relayHosts: relayHosts,
                defaultRelayBaseURL: relayBaseURL
            )
        case .failure(let error):
            if let apiError = error as? AccountAPIError,
               apiError == .sessionExpired || apiError == .notSignedIn {
                throw apiError
            }
            if let relayHosts {
                return AccountDeviceRelayMerger.merge(
                    directoryDevices: [],
                    relayHosts: relayHosts,
                    defaultRelayBaseURL: relayBaseURL
                )
            }
            throw error
        }
    }

    public func sendRelayPairRequest(
        relayBaseURL overrideRelayURL: String?,
        hostId: String,
        requestId: String,
        fromDeviceId: String,
        fromName: String,
        initiatorPubKey: String
    ) async -> RelayAccountPairAttemptResult {
        struct Payload: Encodable {
            let requestId: String
            let fromDeviceId: String
            let fromName: String
            let fromPlatform: String
            let fromPublicKey: String
        }
        let targetRelay = (overrideRelayURL?.trimmingCharacters(in: .whitespacesAndNewlines))
            .flatMap { $0.isEmpty ? nil : $0 } ?? relayBaseURL
        let cleanHostId = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanHostId.isEmpty,
              let encodedBody = try? JSONEncoder().encode(
                  Payload(
                      requestId: requestId,
                      fromDeviceId: fromDeviceId,
                      fromName: fromName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          ? "iPhone"
                          : fromName.trimmingCharacters(in: .whitespacesAndNewlines),
                      fromPlatform: AccountServiceConstants.clientKind,
                      fromPublicKey: initiatorPubKey
                  )
              ) else {
            return .unavailable
        }

        guard let (data, response) = await sendRelayRequest(
            relayOrigin: targetRelay,
            method: "POST",
            path: "/v2/account/pair/\(encodePathSegment(cleanHostId))",
            encodedBody: encodedBody
        ) else {
            return .unavailable
        }

        let decoded = try? JSONDecoder().decode(RelayAccountPairResponse.self, from: data)
        if response.statusCode == 403,
           let code = decoded?.code,
           code == "rejected" || code == "suppressed" {
            return .rejected(decoded?.error)
        }
        guard (200..<300).contains(response.statusCode),
              let decoded,
              decoded.ok,
              let toPub = decoded.toPublicKey, !toPub.isEmpty,
              let cipher = decoded.bToACiphertext, !cipher.isEmpty else {
            return .unavailable
        }
        return .response(decoded)
    }

    private func isTrustedOfficialRelayHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        if lower == "ws.chost.dev" { return true }
        let suffix = ".n.chost.dev"
        guard lower.hasSuffix(suffix) else { return false }
        let label = String(lower.dropLast(suffix.count))
        guard !label.isEmpty, label.count <= 63,
              !label.hasPrefix("-"), !label.hasSuffix("-") else {
            return false
        }
        return label.unicodeScalars.allSatisfy { scalar in
            (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9") || scalar == "-"
        }
    }

    private func isAllowedRelayBaseURL(_ rawURL: String) -> Bool {
        guard let components = URLComponents(string: rawURL),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil else {
            return false
        }
        if scheme == "https",
           (components.port == nil || components.port == 443),
           isTrustedOfficialRelayHost(host) {
            return true
        }
        if let configured = URLComponents(string: relayBaseURL),
           let cfgScheme = configured.scheme?.lowercased(),
           let cfgHost = configured.host?.lowercased(),
           scheme == cfgScheme,
           host.lowercased() == cfgHost,
           components.port == configured.port,
           scheme == "https" {
            return true
        }
        return false
    }

    private func sendRelayRequest(
        relayOrigin: String,
        method: String,
        path: String,
        encodedBody: Data?
    ) async -> (Data, HTTPURLResponse)? {
        let normalizedOrigin = relayOrigin.hasSuffix("/") ? String(relayOrigin.dropLast()) : relayOrigin
        guard isAllowedRelayBaseURL(normalizedOrigin) else {
            return nil
        }
        var initialToken = credentials?.relayToken?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if initialToken.isEmpty {
            initialToken = (await ensureRelayToken())?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }
        guard !initialToken.isEmpty else {
            return nil
        }
        func perform(token: String) async -> (Data, HTTPURLResponse)? {
            guard let url = URL(string: "\(normalizedOrigin)\(path)") else { return nil }
            var request = URLRequest(url: url)
            request.httpMethod = method
            request.httpShouldHandleCookies = false
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let encodedBody {
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = encodedBody
            }
            return try? await transport.send(request)
        }

        guard let first = await perform(token: initialToken) else {
            return nil
        }
        if first.1.statusCode != 401 {
            return first
        }
        guard let refreshed = await ensureRelayToken(forceRefresh: true),
              refreshed != initialToken else {
            return first
        }
        return await perform(token: refreshed)
    }

    public func createPairRequest(
        fromDeviceId: String,
        fromName: String,
        toDeviceId: String,
        initiatorPubKey: String
    ) async throws -> DevicePairRequest {
        struct Payload: Encodable {
            let fromDeviceId: String
            let fromName: String
            let fromPlatform: String
            let toDeviceId: String
            let initiatorPubKey: String
        }
        let body = Payload(
            fromDeviceId: fromDeviceId,
            fromName: fromName,
            fromPlatform: AccountServiceConstants.clientKind,
            toDeviceId: toDeviceId,
            initiatorPubKey: initiatorPubKey
        )
        let data = try await sendAuthorized(
            method: "POST",
            path: "/v1/devices/pair-requests",
            jsonBody: body
        )
        return try decode(DevicePairRequestEnvelope.self, from: data).request
    }

    public func fetchPairRequest(id: String) async throws -> DevicePairRequest {
        let encodedId = encodePathSegment(id)
        let data = try await sendAuthorized(
            method: "GET",
            path: "/v1/devices/pair-requests/\(encodedId)"
        )
        return try decode(DevicePairRequestEnvelope.self, from: data).request
    }

    public func finalizePairRequest(id: String, deviceId: String) async throws {
        struct Payload: Encodable {
            let deviceId: String
            let initiatorShareUnavailable: Bool
        }
        let encodedId = encodePathSegment(id)
        _ = try await sendAuthorized(
            method: "POST",
            path: "/v1/devices/pair-requests/\(encodedId)/finalize",
            jsonBody: Payload(deviceId: deviceId, initiatorShareUnavailable: true)
        )
    }

    public func rejectPairRequest(id: String, deviceId: String) async {
        struct Payload: Encodable {
            let deviceId: String
        }
        let encodedId = encodePathSegment(id)
        _ = try? await sendAuthorized(
            method: "POST",
            path: "/v1/devices/pair-requests/\(encodedId)/reject",
            jsonBody: Payload(deviceId: deviceId)
        )
    }

    // MARK: - Internal Transport & 401 Refresh State Machine

    private func sendUnauthenticated<Body: Encodable>(
        method: String,
        path: String,
        jsonBody: Body
    ) async throws -> Data {
        let request = try makeRequest(method: method, path: path, bearerToken: nil, jsonBody: jsonBody)
        let (data, response) = try await execute(request)
        try validateHTTP(response: response, data: data)
        return data
    }

    private func sendAuthorized(method: String, path: String) async throws -> Data {
        try await sendAuthorizedInternal(method: method, path: path, encodedBody: nil)
    }

    private func sendAuthorized<Body: Encodable>(
        method: String,
        path: String,
        jsonBody: Body
    ) async throws -> Data {
        let encodedBody = try JSONEncoder().encode(jsonBody)
        return try await sendAuthorizedInternal(method: method, path: path, encodedBody: encodedBody)
    }

    private func sendAuthorizedInternal(
        method: String,
        path: String,
        encodedBody: Data?
    ) async throws -> Data {
        guard let initialCreds = credentials else {
            throw AccountAPIError.notSignedIn
        }

        let firstRequest = try makeRequest(
            method: method,
            path: path,
            bearerToken: initialCreds.accessToken,
            encodedBody: encodedBody
        )
        let (firstData, firstResponse) = try await execute(firstRequest)
        if firstResponse.statusCode != 401 {
            try validateHTTP(response: firstResponse, data: firstData)
            return firstData
        }

        let refreshed = try await refreshCredentialsIfNeeded(failedAccessToken: initialCreds.accessToken)
        let retryRequest = try makeRequest(
            method: method,
            path: path,
            bearerToken: refreshed.accessToken,
            encodedBody: encodedBody
        )
        let (retryData, retryResponse) = try await execute(retryRequest)
        if retryResponse.statusCode == 401 {
            expireSessionIfCurrent(expectedEpoch: sessionEpoch)
            throw AccountAPIError.sessionExpired
        }
        try validateHTTP(response: retryResponse, data: retryData)
        return retryData
    }

    private func refreshCredentialsIfNeeded(failedAccessToken: String) async throws -> AccountCredentials {
        guard let current = credentials else {
            throw AccountAPIError.notSignedIn
        }
        if current.accessToken != failedAccessToken {
            return current
        }
        if let existingTask = inflightRefresh {
            return try await existingTask.value
        }

        let startEpoch = sessionEpoch
        let refreshToken = current.refreshToken
        let fallbackRelayToken = current.relayToken
        let fallbackUser = current.user
        let mobileDeviceId = current.mobileDeviceId
        let transport = self.transport
        let request = try makeRequest(
            method: "POST",
            path: "/v1/auth/refresh",
            bearerToken: nil,
            jsonBody: RefreshPayload(refreshToken: refreshToken)
        )

        let task = Task<AccountCredentials, Error> {
            let data: Data
            let response: HTTPURLResponse
            do {
                (data, response) = try await transport.send(request)
            } catch is CancellationError {
                throw CancellationError()
            } catch let apiError as AccountAPIError {
                throw apiError
            } catch {
                throw AccountAPIError.networkError(error.localizedDescription)
            }

            if response.statusCode == 401 || response.statusCode == 403 {
                throw AccountAPIError.sessionExpired
            }
            guard (200..<300).contains(response.statusCode) else {
                throw AccountAPIError.httpError(
                    statusCode: response.statusCode,
                    message: Self.extractErrorMessage(from: data)
                )
            }
            guard let decoded = try? JSONDecoder().decode(AuthRefreshResponse.self, from: data),
                  !decoded.accessToken.isEmpty,
                  !decoded.refreshToken.isEmpty else {
                throw AccountAPIError.invalidResponse
            }
            return AccountCredentials(
                accessToken: decoded.accessToken,
                refreshToken: decoded.refreshToken,
                relayToken: decoded.relayToken ?? fallbackRelayToken,
                user: decoded.user ?? fallbackUser,
                mobileDeviceId: mobileDeviceId
            )
        }

        inflightRefresh = task
        defer {
            if sessionEpoch == startEpoch {
                inflightRefresh = nil
            }
        }

        do {
            let updated = try await task.value
            guard sessionEpoch == startEpoch, credentials != nil else {
                throw AccountAPIError.notSignedIn
            }
            credentials = updated
            onCredentialsUpdated?(updated)
            return updated
        } catch AccountAPIError.sessionExpired {
            expireSessionIfCurrent(expectedEpoch: startEpoch)
            throw AccountAPIError.sessionExpired
        }
    }

    private func expireSessionIfCurrent(expectedEpoch: UInt64) {
        guard sessionEpoch == expectedEpoch else { return }
        sessionEpoch &+= 1
        inflightRefresh?.cancel()
        inflightRefresh = nil
        credentials = nil
        onSessionExpired?()
    }

    private struct RefreshPayload: Encodable {
        let refreshToken: String
    }

    private func execute(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.send(request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let apiError as AccountAPIError {
            throw apiError
        } catch {
            throw AccountAPIError.networkError(error.localizedDescription)
        }
    }

    private func makeRequest<Body: Encodable>(
        method: String,
        path: String,
        bearerToken: String?,
        jsonBody: Body
    ) throws -> URLRequest {
        let encoded = try JSONEncoder().encode(jsonBody)
        return try makeRequest(
            method: method,
            path: path,
            bearerToken: bearerToken,
            encodedBody: encoded
        )
    }

    private func makeRequest(
        method: String,
        path: String,
        bearerToken: String?,
        encodedBody: Data?
    ) throws -> URLRequest {
        guard let url = URL(string: "\(baseURL)\(path)") else {
            throw AccountAPIError.invalidURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let bearerToken {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        if let encodedBody {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = encodedBody
        }
        return request
    }

    private func validateHTTP(response: HTTPURLResponse, data: Data) throws {
        guard (200..<300).contains(response.statusCode) else {
            throw AccountAPIError.httpError(
                statusCode: response.statusCode,
                message: Self.extractErrorMessage(from: data)
            )
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw AccountAPIError.invalidResponse
        }
    }

    private func encodePathSegment(_ raw: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?&=#")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }

    private static func extractErrorMessage(from data: Data) -> String? {
        struct ErrorBody: Decodable {
            let error: String?
            let message: String?
        }
        guard let decoded = try? JSONDecoder().decode(ErrorBody.self, from: data) else {
            return nil
        }
        if let error = decoded.error?.trimmingCharacters(in: .whitespacesAndNewlines), !error.isEmpty {
            return error
        }
        if let message = decoded.message?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty {
            return message
        }
        return nil
    }
}
