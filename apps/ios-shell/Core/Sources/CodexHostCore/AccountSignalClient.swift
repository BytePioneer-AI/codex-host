import Foundation

public struct SignalTokenResponse: Codable, Equatable, Sendable {
    public let signalToken: String
    public let expiresAt: Int64?
    public let signalUrl: String?
    public let keepaliveIntervalMs: Int64?
    public let onlineTimeoutMs: Int64?
    public let directoryRenewIntervalMs: Int64?

    public init(
        signalToken: String,
        expiresAt: Int64? = nil,
        signalUrl: String? = nil,
        keepaliveIntervalMs: Int64? = nil,
        onlineTimeoutMs: Int64? = nil,
        directoryRenewIntervalMs: Int64? = nil
    ) {
        self.signalToken = signalToken
        self.expiresAt = expiresAt
        self.signalUrl = signalUrl
        self.keepaliveIntervalMs = keepaliveIntervalMs
        self.onlineTimeoutMs = onlineTimeoutMs
        self.directoryRenewIntervalMs = directoryRenewIntervalMs
    }
}

public struct SignalDeviceRecord: Codable, Equatable, Sendable {
    public let deviceId: String
    public let name: String?
    public let platform: String?
    public let appVersion: String?
    public let clientRole: String?
    public let signalOnline: Bool
    public let signalManaged: Bool
    public let remoteAccessEnabled: Bool?
    public let shareable: Bool?
    public let reachability: String?
    public let transportKinds: [String]
    public let relayHostId: String?
    public let relayUrl: String?
    public let shareFingerprint: String?
    public let supportsSignalPair: Bool
    public let supportsAccountPair: Bool
    public let online: Bool?
    public let lastSeenAt: Int64

    enum CodingKeys: String, CodingKey {
        case deviceId
        case name
        case platform
        case appVersion
        case clientRole
        case signalOnline
        case signalManaged
        case remoteAccessEnabled
        case shareable
        case reachability
        case transportKinds
        case relayHostId
        case relayUrl
        case shareFingerprint
        case supportsSignalPair
        case supportsAccountPair
        case online
        case lastSeenAt
    }

    public init(
        deviceId: String,
        name: String? = nil,
        platform: String? = nil,
        appVersion: String? = nil,
        clientRole: String? = "host",
        signalOnline: Bool = false,
        signalManaged: Bool = true,
        remoteAccessEnabled: Bool? = true,
        shareable: Bool? = nil,
        reachability: String? = nil,
        transportKinds: [String] = [],
        relayHostId: String? = nil,
        relayUrl: String? = nil,
        shareFingerprint: String? = nil,
        supportsSignalPair: Bool = false,
        supportsAccountPair: Bool = false,
        online: Bool? = nil,
        lastSeenAt: Int64 = 0
    ) {
        self.deviceId = deviceId
        self.name = name
        self.platform = platform
        self.appVersion = appVersion
        self.clientRole = clientRole
        self.signalOnline = signalOnline
        self.signalManaged = signalManaged
        self.remoteAccessEnabled = remoteAccessEnabled
        self.shareable = shareable
        self.reachability = reachability
        self.transportKinds = transportKinds
        self.relayHostId = relayHostId
        self.relayUrl = relayUrl
        self.shareFingerprint = shareFingerprint
        self.supportsSignalPair = supportsSignalPair
        self.supportsAccountPair = supportsAccountPair
        self.online = online
        self.lastSeenAt = lastSeenAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try container.decode(String.self, forKey: .deviceId)
        name = try container.decodeIfPresent(String.self, forKey: .name)
        platform = try container.decodeIfPresent(String.self, forKey: .platform)
        appVersion = try container.decodeIfPresent(String.self, forKey: .appVersion)
        clientRole = try container.decodeIfPresent(String.self, forKey: .clientRole)
        signalOnline = try container.decodeIfPresent(Bool.self, forKey: .signalOnline) ?? false
        signalManaged = try container.decodeIfPresent(Bool.self, forKey: .signalManaged) ?? false
        remoteAccessEnabled = try container.decodeIfPresent(Bool.self, forKey: .remoteAccessEnabled)
        shareable = try container.decodeIfPresent(Bool.self, forKey: .shareable)
        reachability = try container.decodeIfPresent(String.self, forKey: .reachability)
        transportKinds = try container.decodeIfPresent([String].self, forKey: .transportKinds) ?? []
        relayHostId = try container.decodeIfPresent(String.self, forKey: .relayHostId)
        relayUrl = try container.decodeIfPresent(String.self, forKey: .relayUrl)
        shareFingerprint = try container.decodeIfPresent(String.self, forKey: .shareFingerprint)
        supportsSignalPair = try container.decodeIfPresent(Bool.self, forKey: .supportsSignalPair) ?? false
        supportsAccountPair = try container.decodeIfPresent(Bool.self, forKey: .supportsAccountPair) ?? false
        online = try container.decodeIfPresent(Bool.self, forKey: .online)
        lastSeenAt = try container.decodeIfPresent(Int64.self, forKey: .lastSeenAt) ?? 0
    }
}

public struct SignalDevicesResponse: Codable, Equatable, Sendable {
    public let serverTime: Int64?
    public let devices: [SignalDeviceRecord]

    public init(serverTime: Int64? = nil, devices: [SignalDeviceRecord]) {
        self.serverTime = serverTime
        self.devices = devices
    }
}

public struct SignalPairPayloadResponse: Equatable, Sendable {
    public let toDeviceId: String
    public let toPublicKey: String
    public let bToACiphertext: String

    public init(toDeviceId: String, toPublicKey: String, bToACiphertext: String) {
        self.toDeviceId = toDeviceId
        self.toPublicKey = toPublicKey
        self.bToACiphertext = bToACiphertext
    }
}

public enum SignalAccountPairAttemptResult: Equatable, Sendable {
    case response(SignalPairPayloadResponse)
    case rejected(String?)
    case unavailable
}

public struct AccountSignalWebSocketCloseError: Error, Equatable, Sendable {
    public let code: Int
    public let reason: String?

    public init(code: Int, reason: String? = nil) {
        self.code = code
        self.reason = reason
    }
}

public protocol AccountSignalWebSocketConnection: Sendable {
    func sendText(_ text: String) async throws
    func receiveText() async throws -> String
    func close(code: Int, reason: String?) async
}

public protocol AccountSignalWebSocketTransport: Sendable {
    func connect(url: URL, bearerToken: String) async throws -> any AccountSignalWebSocketConnection
}

public final class URLSessionSignalWebSocketTransport: AccountSignalWebSocketTransport, @unchecked Sendable {
    private let timeoutSeconds: TimeInterval

    public init(timeoutSeconds: TimeInterval = 15) {
        self.timeoutSeconds = timeoutSeconds
    }

    public func connect(url: URL, bearerToken: String) async throws -> any AccountSignalWebSocketConnection {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.timeoutIntervalForRequest = timeoutSeconds
        config.timeoutIntervalForResource = timeoutSeconds
        let session = URLSession(configuration: config)

        var request = URLRequest(url: url)
        request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")

        let task = session.webSocketTask(with: request)
        task.resume()
        return URLSessionSignalWebSocketConnection(session: session, task: task)
    }
}

private final class URLSessionSignalWebSocketConnection: AccountSignalWebSocketConnection, @unchecked Sendable {
    private let session: URLSession
    private let task: URLSessionWebSocketTask

    init(session: URLSession, task: URLSessionWebSocketTask) {
        self.session = session
        self.task = task
    }

    func sendText(_ text: String) async throws {
        try await task.send(.string(text))
    }

    func receiveText() async throws -> String {
        while true {
            do {
                let message = try await task.receive()
                switch message {
                case .string(let text):
                    return text
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8) {
                        return text
                    }
                @unknown default:
                    continue
                }
            } catch {
                let closeCode = task.closeCode.rawValue
                if closeCode > 0 {
                    let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
                    throw AccountSignalWebSocketCloseError(code: closeCode, reason: reason)
                }
                throw error
            }
        }
    }

    func close(code: Int, reason: String?) async {
        let wsCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
        task.cancel(with: wsCode, reason: reason.flatMap { $0.data(using: .utf8) })
        session.finishTasksAndInvalidate()
    }
}

/// Persists non-sensitive discovered `[AccountDevice]` metadata per `userId` for local-cache-first
/// rendering and weak-network recovery. Cleared immediately on sign-out or session expiry.
public final class AccountDeviceCatalogCache: @unchecked Sendable {
    private struct Snapshot: Codable {
        let userId: String
        let updatedAtMs: Int64
        let devices: [AccountDevice]
    }

    private let lock = NSLock()
    private let defaults: UserDefaults?
    private let key: String
    private var memorySnapshot: Snapshot?

    public init(
        userDefaults: UserDefaults? = .standard,
        key: String = "codexhost.account.devicesCache.v1"
    ) {
        self.defaults = userDefaults
        self.key = key
    }

    public static func inMemory() -> AccountDeviceCatalogCache {
        AccountDeviceCatalogCache(userDefaults: nil)
    }

    public func load(userId: String) -> [AccountDevice] {
        let trimmed = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        return lock.withLock {
            if let snapshot = memorySnapshot, snapshot.userId == trimmed {
                return snapshot.devices
            }
            guard let defaults, let data = defaults.data(forKey: key),
                  let decoded = try? JSONDecoder().decode(Snapshot.self, from: data),
                  decoded.userId == trimmed else {
                return []
            }
            memorySnapshot = decoded
            return decoded.devices
        }
    }

    public func save(userId: String, devices: [AccountDevice], now: Date = Date()) {
        let trimmed = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let snapshot = Snapshot(
            userId: trimmed,
            updatedAtMs: Int64(now.timeIntervalSince1970 * 1000),
            devices: devices
        )
        lock.withLock {
            memorySnapshot = snapshot
            if let defaults, let encoded = try? JSONEncoder().encode(snapshot) {
                defaults.set(encoded, forKey: key)
            }
        }
    }

    public func clear() {
        lock.withLock {
            memorySnapshot = nil
            defaults?.removeObject(forKey: key)
        }
    }
}

public enum AccountSignalPolicy {
    public static let minRetryAfterSeconds: TimeInterval = 1
    public static let maxRetryAfterSeconds: TimeInterval = 30 * 60
    public static let defaultDisabledRetrySeconds: TimeInterval = 15 * 60
    public static let tokenRefreshMarginSeconds: TimeInterval = 60
    public static let wsCloseSignalDisabled = 4410

    public static func parseRetryAfterSeconds(
        response: HTTPURLResponse?,
        data: Data?,
        now: Date = Date()
    ) -> TimeInterval? {
        func clamp(_ seconds: TimeInterval) -> TimeInterval {
            min(maxRetryAfterSeconds, max(minRetryAfterSeconds, seconds))
        }

        if let rawHeader = response?.value(forHTTPHeaderField: "Retry-After")?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !rawHeader.isEmpty {
            if let intSec = TimeInterval(rawHeader), intSec > 0 {
                return clamp(intSec)
            }
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = "EEE',' dd MMM yyyy HH':'mm':'ss 'GMT'"
            if let date = formatter.date(from: rawHeader) {
                let delta = date.timeIntervalSince(now)
                if delta > 0 {
                    return clamp(delta)
                }
            }
        }

        if let data {
            struct RetryBody: Decodable {
                let retryAfterSec: Double?
            }
            if let body = try? JSONDecoder().decode(RetryBody.self, from: data),
               let sec = body.retryAfterSec, sec > 0 {
                return clamp(sec)
            }
        }
        return nil
    }

    public static func isSignalDisabledResponse(statusCode: Int, data: Data?) -> Bool {
        if statusCode == 503 { return true }
        guard let data else { return false }
        struct ErrorBody: Decodable {
            let error: String?
        }
        return (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error == "signal_disabled"
    }

    public static func resolveSignalWebSocketURL(signalUrl: String?, accountBaseURL: String) -> URL? {
        guard let base = URL(string: accountBaseURL), let baseScheme = base.scheme?.lowercased() else {
            return nil
        }
        let allowInsecureWS = baseScheme == "http"

        let candidateString: String
        if let raw = signalUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            candidateString = raw
        } else {
            let wsBase = accountBaseURL.hasPrefix("https://")
                ? "wss://" + accountBaseURL.dropFirst("https://".count)
                : (accountBaseURL.hasPrefix("http://")
                    ? "ws://" + accountBaseURL.dropFirst("http://".count)
                    : accountBaseURL)
            candidateString = "\(wsBase)/v1/signal/ws"
        }

        guard var components = URLComponents(string: candidateString) else {
            return nil
        }
        if components.user != nil || components.password != nil {
            return nil
        }
        let scheme = (components.scheme ?? "").lowercased()
        if scheme == "https" {
            components.scheme = "wss"
        } else if scheme == "http" && allowInsecureWS {
            components.scheme = "ws"
        }

        let finalScheme = (components.scheme ?? "").lowercased()
        if finalScheme == "wss" {
            return components.url
        }
        if finalScheme == "ws" && allowInsecureWS {
            return components.url
        }
        return nil
    }

    /// Authoritative merge of DO signaling devices with official Relay v2 hosts.
    ///
    /// - Devices with `signalManaged == true` strictly follow `signalOnline`, so disconnects
    ///   reflect offline immediately without waiting for stale Relay/D1 timeouts.
    /// - Legacy non-signal devices (`signalManaged == false`) keep Relay v2 compatibility.
    public static func mergeDevices(
        signalDevices: [SignalDeviceRecord],
        relayHosts: [RelayOnlineHost]?,
        defaultRelayBaseURL: String = AccountServiceConstants.defaultRelayBaseURL,
        selfDeviceId: String? = nil
    ) -> [AccountDevice] {
        let mapped: [AccountDevice] = signalDevices.compactMap { record in
            if let selfDeviceId, record.deviceId == selfDeviceId { return nil }
            if record.clientRole?.lowercased() == "client" { return nil }

            let mappedReachability: DeviceReachability
            switch (record.reachability ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "global", "tailscale":
                mappedReachability = .global
            case "lan":
                mappedReachability = .lan
            default:
                mappedReachability = .none
            }

            let remoteAccess = record.remoteAccessEnabled ?? record.shareable ?? false
            let effectiveOnline = record.signalManaged
                ? record.signalOnline
                : (record.online ?? record.signalOnline)

            return AccountDevice(
                deviceId: record.deviceId,
                name: record.name?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal ?? record.deviceId,
                platform: record.platform?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal ?? "unknown",
                appVersion: record.appVersion?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal,
                relayHostId: record.relayHostId?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal,
                relayUrl: record.relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal,
                supportsAccountPair: record.supportsAccountPair,
                supportsSignalPair: record.supportsSignalPair && record.signalOnline,
                shareable: remoteAccess,
                shareFingerprint: record.shareFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal,
                reachability: mappedReachability,
                online: effectiveOnline,
                signalManaged: record.signalManaged,
                signalOnline: record.signalOnline,
                transportKinds: record.transportKinds,
                lastSeenAt: record.lastSeenAt
            )
        }

        guard let relayHosts, !relayHosts.isEmpty else {
            return mapped
        }

        var authoritativeOfflineIds = Set<String>()
        var authoritativeOfflineRelayHostIds = Set<String>()
        for dev in mapped where dev.signalManaged && !dev.signalOnline {
            authoritativeOfflineIds.insert(dev.deviceId)
            if let hostId = dev.relayHostId?.lowercased() {
                authoritativeOfflineRelayHostIds.insert(hostId)
            }
        }

        let eligibleRelayHosts = relayHosts.filter { host in
            if let devId = host.deviceId?.trimmingCharacters(in: .whitespacesAndNewlines),
               authoritativeOfflineIds.contains(devId) {
                return false
            }
            if authoritativeOfflineRelayHostIds.contains(host.hostId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
                return false
            }
            return true
        }

        let merged = AccountDeviceRelayMerger.merge(
            directoryDevices: mapped,
            relayHosts: eligibleRelayHosts,
            defaultRelayBaseURL: defaultRelayBaseURL
        )
        if let selfDeviceId {
            return merged.filter { $0.deviceId != selfDeviceId }
        }
        return merged
    }
}

enum AccountSignalPairExecutor {
    private struct OutgoingPairRequest: Encodable {
        let type = "pair_request"
        let requestId: String
        let toDeviceId: String
        let fromPublicKey: String
        let fromName: String
        let fromPlatform: String
    }

    private struct OutgoingPairFinalize: Encodable {
        let type = "pair_finalize"
        let requestId: String
        let initiatorShareUnavailable = true
    }

    private struct OutgoingPairCancel: Encodable {
        let type = "pair_cancel"
        let requestId: String
        let reason: String
    }

    private struct IncomingFrame: Decodable {
        let type: String?
        let requestId: String?
        let ok: Bool?
        let toDeviceId: String?
        let toPublicKey: String?
        let bToACiphertext: String?
        let code: String?
        let error: String?
        let reason: String?
    }

    static func execute(
        transport: AccountSignalWebSocketTransport,
        wsURL: URL,
        signalToken: String,
        targetDeviceId: String,
        requestId: String,
        fromName: String,
        fromPlatform: String,
        initiatorPubKey: String,
        timeoutSeconds: TimeInterval = 15,
        onSignalDisabled: @escaping @Sendable () async -> Void
    ) async -> SignalAccountPairAttemptResult {
        let conn: any AccountSignalWebSocketConnection
        do {
            conn = try await transport.connect(url: wsURL, bearerToken: signalToken)
        } catch let closeError as AccountSignalWebSocketCloseError {
            if closeError.code == AccountSignalPolicy.wsCloseSignalDisabled {
                await onSignalDisabled()
            }
            return .unavailable
        } catch {
            return .unavailable
        }

        let requestPayload = OutgoingPairRequest(
            requestId: requestId,
            toDeviceId: targetDeviceId,
            fromPublicKey: initiatorPubKey,
            fromName: fromName.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptySignal ?? "iPhone",
            fromPlatform: fromPlatform
        )
        guard let encodedReq = try? JSONEncoder().encode(requestPayload),
              let reqText = String(data: encodedReq, encoding: .utf8) else {
            await conn.close(code: 1000, reason: "encode_failed")
            return .unavailable
        }

        do {
            try await conn.sendText(reqText)
        } catch {
            await conn.close(code: 1000, reason: "send_failed")
            return .unavailable
        }

        let result: SignalAccountPairAttemptResult = await withTaskGroup(
            of: SignalAccountPairAttemptResult?.self
        ) { group in
            group.addTask {
                await readPairLoop(
                    conn: conn,
                    requestId: requestId,
                    targetDeviceId: targetDeviceId,
                    onSignalDisabled: onSignalDisabled
                )
            }
            group.addTask {
                let ns = UInt64(max(0.2, timeoutSeconds) * 1_000_000_000)
                try? await Task.sleep(nanoseconds: ns)
                return nil
            }

            let first = await group.next() ?? nil
            group.cancelAll()
            if let resolved = first {
                return resolved
            }
            if let cancelData = try? JSONEncoder().encode(
                OutgoingPairCancel(requestId: requestId, reason: "timeout")
            ), let cancelText = String(data: cancelData, encoding: .utf8) {
                try? await conn.sendText(cancelText)
            }
            return .unavailable
        }

        await conn.close(code: 1000, reason: "done")
        return result
    }

    private static func readPairLoop(
        conn: any AccountSignalWebSocketConnection,
        requestId: String,
        targetDeviceId: String,
        onSignalDisabled: @escaping @Sendable () async -> Void
    ) async -> SignalAccountPairAttemptResult {
        while !Task.isCancelled {
            let text: String
            do {
                text = try await conn.receiveText()
            } catch let closeError as AccountSignalWebSocketCloseError {
                if closeError.code == AccountSignalPolicy.wsCloseSignalDisabled {
                    await onSignalDisabled()
                }
                return .unavailable
            } catch {
                return .unavailable
            }

            guard let data = text.data(using: .utf8),
                  let frame = try? JSONDecoder().decode(IncomingFrame.self, from: data),
                  let type = frame.type else {
                continue
            }

            if let frameReqId = frame.requestId, frameReqId != requestId {
                continue
            }

            switch type {
            case "pair_request_ack", "welcome":
                continue
            case "pair_error", "pair_aborted":
                if frame.code == "signal_disabled" || frame.reason == "signal_disabled" {
                    await onSignalDisabled()
                }
                return .unavailable
            case "pair_response":
                if frame.ok == false {
                    if frame.code == "rejected" || frame.code == "suppressed" {
                        return .rejected(frame.error)
                    }
                    return .unavailable
                }
                guard let toPublicKey = frame.toPublicKey?.nonEmptySignal,
                      let cipher = frame.bToACiphertext?.nonEmptySignal else {
                    return .unavailable
                }
                let reportedTo = frame.toDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !reportedTo.isEmpty && reportedTo != targetDeviceId {
                    return .unavailable
                }
                if let finData = try? JSONEncoder().encode(OutgoingPairFinalize(requestId: requestId)),
                   let finText = String(data: finData, encoding: .utf8) {
                    try? await conn.sendText(finText)
                    // Best-effort short wait for pair_finalized ACK before closing socket.
                    _ = await withTaskGroup(of: Bool.self) { ackGroup in
                        ackGroup.addTask {
                            while !Task.isCancelled {
                                guard let ackText = try? await conn.receiveText(),
                                      let ackData = ackText.data(using: .utf8),
                                      let ack = try? JSONDecoder().decode(IncomingFrame.self, from: ackData) else {
                                    return false
                                }
                                if ack.type == "pair_finalized" && ack.requestId == requestId {
                                    return true
                                }
                            }
                            return false
                        }
                        ackGroup.addTask {
                            try? await Task.sleep(nanoseconds: 800_000_000)
                            return false
                        }
                        let done = await ackGroup.next() ?? false
                        ackGroup.cancelAll()
                        return done
                    }
                }
                return .response(
                    SignalPairPayloadResponse(
                        toDeviceId: reportedTo.isEmpty ? targetDeviceId : reportedTo,
                        toPublicKey: toPublicKey,
                        bToACiphertext: cipher
                    )
                )
            default:
                continue
            }
        }
        return .unavailable
    }
}

private extension String {
    var nonEmptySignal: String? {
        isEmpty ? nil : self
    }
}
