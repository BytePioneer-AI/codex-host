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

public actor AccountAPIClient {
    private let baseURL: String
    private let transport: AccountHTTPTransport
    private let onCredentialsUpdated: (@Sendable (AccountCredentials) -> Void)?
    private let onSessionExpired: (@Sendable () -> Void)?

    private var credentials: AccountCredentials?
    private var sessionEpoch: UInt64 = 0
    private var inflightRefresh: Task<AccountCredentials, Error>?

    public init(
        baseURL: String = AccountServiceConstants.defaultBaseURL,
        transport: AccountHTTPTransport = URLSessionAccountTransport(),
        initialCredentials: AccountCredentials? = nil,
        onCredentialsUpdated: (@Sendable (AccountCredentials) -> Void)? = nil,
        onSessionExpired: (@Sendable () -> Void)? = nil
    ) {
        self.baseURL = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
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

    public func fetchDevices() async throws -> [AccountDevice] {
        let data = try await sendAuthorized(method: "GET", path: "/v1/devices")
        let decoded = try decode(AccountDevicesResponse.self, from: data)
        return decoded.devices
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
