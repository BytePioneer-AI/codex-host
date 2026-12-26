import CryptoKit
import Foundation

public enum AccountServiceConstants {
    public static let defaultBaseURL = "https://account.chost.dev"
    public static let defaultRelayBaseURL = "https://ws.chost.dev"
    public static let accountManageURL = "https://chost.dev/account"
    public static let clientKind = "ios"
}

public struct AccountUser: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let email: String?
    public let avatarUrl: String?
    public let tier: String?
    public let providers: [String]?

    public init(
        id: String,
        displayName: String,
        email: String? = nil,
        avatarUrl: String? = nil,
        tier: String? = nil,
        providers: [String]? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.email = email
        self.avatarUrl = avatarUrl
        self.tier = tier
        self.providers = providers
    }

    public var initials: String {
        let source = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = (email ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let text = source.isEmpty ? fallback : source
        guard !text.isEmpty else { return "U" }

        let parts = text.split(whereSeparator: { $0.isWhitespace })
        if parts.count >= 2,
           let first = parts.first?.first,
           let second = parts.dropFirst().first?.first {
            return String([first, second]).uppercased()
        }
        return String(text.prefix(1)).uppercased()
    }

    public var formattedProviders: [String] {
        guard let providers else { return [] }
        return providers.compactMap { raw in
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            switch trimmed.lowercased() {
            case "github": return "GitHub"
            case "apple": return "Apple"
            case "google": return "Google"
            default: return trimmed.capitalized
            }
        }
    }
}

public struct AccountCredentials: Codable, Equatable, Sendable {
    public let accessToken: String
    public let refreshToken: String
    public let relayToken: String?
    public let user: AccountUser
    public let mobileDeviceId: String

    public init(
        accessToken: String,
        refreshToken: String,
        relayToken: String? = nil,
        user: AccountUser,
        mobileDeviceId: String
    ) {
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.relayToken = relayToken
        self.user = user
        self.mobileDeviceId = mobileDeviceId
    }
}

public struct DeviceCodeStartResponse: Codable, Equatable, Sendable {
    public let deviceCode: String
    public let userCode: String
    public let verificationUri: String
    public let verificationUriComplete: String
    public let expiresIn: Double
    public let interval: Double?

    public init(
        deviceCode: String,
        userCode: String,
        verificationUri: String,
        verificationUriComplete: String,
        expiresIn: Double,
        interval: Double? = nil
    ) {
        self.deviceCode = deviceCode
        self.userCode = userCode
        self.verificationUri = verificationUri
        self.verificationUriComplete = verificationUriComplete
        self.expiresIn = expiresIn
        self.interval = interval
    }

    public var effectiveIntervalSeconds: Double {
        max(1, interval ?? 5)
    }
}

public enum DeviceCodePollStatus: String, Codable, Equatable, Sendable {
    case pending
    case slowDown = "slow_down"
    case expired
    case denied
    case approved
}

public struct DeviceCodePollResponse: Codable, Equatable, Sendable {
    public let status: DeviceCodePollStatus
    public let accessToken: String?
    public let refreshToken: String?
    public let relayToken: String?
    public let user: AccountUser?

    public init(
        status: DeviceCodePollStatus,
        accessToken: String? = nil,
        refreshToken: String? = nil,
        relayToken: String? = nil,
        user: AccountUser? = nil
    ) {
        self.status = status
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.relayToken = relayToken
        self.user = user
    }
}

public struct AuthRefreshResponse: Codable, Equatable, Sendable {
    public let accessToken: String
    public let refreshToken: String
    public let relayToken: String?
    public let user: AccountUser?

    public init(
        accessToken: String,
        refreshToken: String,
        relayToken: String? = nil,
        user: AccountUser? = nil
    ) {
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.relayToken = relayToken
        self.user = user
    }
}

public struct RelayTokenResponse: Codable, Equatable, Sendable {
    public let relayToken: String
    public let expiresAt: Int64?

    public init(relayToken: String, expiresAt: Int64? = nil) {
        self.relayToken = relayToken
        self.expiresAt = expiresAt
    }
}

public struct RelayOnlineHost: Codable, Equatable, Hashable, Sendable {
    public let hostId: String
    public let deviceId: String?
    public let name: String?
    public let platform: String?
    public let appVersion: String?
    public let primaryRelayUrl: String?
    public let shareFingerprint: String?
    public let shareable: Bool
    public let supportsAccountPair: Bool
    public let online: Bool
    public let connectedAt: Int64

    enum CodingKeys: String, CodingKey {
        case hostId
        case deviceId
        case name
        case platform
        case appVersion
        case primaryRelayUrl
        case shareFingerprint
        case shareable
        case supportsAccountPair
        case online
        case connectedAt
    }

    public init(
        hostId: String,
        deviceId: String? = nil,
        name: String? = nil,
        platform: String? = nil,
        appVersion: String? = nil,
        primaryRelayUrl: String? = nil,
        shareFingerprint: String? = nil,
        shareable: Bool = true,
        supportsAccountPair: Bool = false,
        online: Bool = true,
        connectedAt: Int64 = 0
    ) {
        self.hostId = hostId
        self.deviceId = deviceId
        self.name = name
        self.platform = platform
        self.appVersion = appVersion
        self.primaryRelayUrl = primaryRelayUrl
        self.shareFingerprint = shareFingerprint
        self.shareable = shareable
        self.supportsAccountPair = supportsAccountPair
        self.online = online
        self.connectedAt = connectedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        hostId = try container.decode(String.self, forKey: .hostId)
        deviceId = try container.decodeIfPresent(String.self, forKey: .deviceId)
        name = try container.decodeIfPresent(String.self, forKey: .name)
        platform = try container.decodeIfPresent(String.self, forKey: .platform)
        appVersion = try container.decodeIfPresent(String.self, forKey: .appVersion)
        primaryRelayUrl = try container.decodeIfPresent(String.self, forKey: .primaryRelayUrl)
        shareFingerprint = try container.decodeIfPresent(String.self, forKey: .shareFingerprint)
        shareable = try container.decodeIfPresent(Bool.self, forKey: .shareable) ?? true
        supportsAccountPair = try container.decodeIfPresent(Bool.self, forKey: .supportsAccountPair) ?? false
        online = try container.decodeIfPresent(Bool.self, forKey: .online) ?? true
        connectedAt = try container.decodeIfPresent(Int64.self, forKey: .connectedAt) ?? 0
    }
}

public struct RelayAccountHostsResponse: Codable, Equatable, Sendable {
    public let hosts: [RelayOnlineHost]

    public init(hosts: [RelayOnlineHost]) {
        self.hosts = hosts
    }
}

public struct RelayAccountPairResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let error: String?
    public let code: String?
    public let toDeviceId: String?
    public let toPublicKey: String?
    public let bToACiphertext: String?

    public init(
        ok: Bool,
        error: String? = nil,
        code: String? = nil,
        toDeviceId: String? = nil,
        toPublicKey: String? = nil,
        bToACiphertext: String? = nil
    ) {
        self.ok = ok
        self.error = error
        self.code = code
        self.toDeviceId = toDeviceId
        self.toPublicKey = toPublicKey
        self.bToACiphertext = bToACiphertext
    }
}

public enum DeviceReachability: String, Codable, Equatable, Hashable, Sendable {
    case global
    case lan
    case none
}

public struct AccountDevice: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { deviceId }

    public let deviceId: String
    public let name: String
    public let platform: String
    public let appVersion: String?
    public let relayHostId: String?
    public let relayUrl: String?
    public let supportsAccountPair: Bool
    public let supportsSignalPair: Bool
    public let shareable: Bool
    public let shareFingerprint: String?
    public let reachability: DeviceReachability?
    public let online: Bool
    public let signalManaged: Bool
    public let signalOnline: Bool
    public let transportKinds: [String]
    public let lastSeenAt: Int64

    enum CodingKeys: String, CodingKey {
        case deviceId
        case name
        case platform
        case appVersion
        case relayHostId
        case relayUrl
        case supportsAccountPair
        case supportsSignalPair
        case shareable
        case shareFingerprint
        case reachability
        case online
        case signalManaged
        case signalOnline
        case transportKinds
        case lastSeenAt
    }

    public init(
        deviceId: String,
        name: String,
        platform: String,
        appVersion: String? = nil,
        relayHostId: String? = nil,
        relayUrl: String? = nil,
        supportsAccountPair: Bool = false,
        supportsSignalPair: Bool = false,
        shareable: Bool = false,
        shareFingerprint: String? = nil,
        reachability: DeviceReachability? = nil,
        online: Bool = false,
        signalManaged: Bool = false,
        signalOnline: Bool = false,
        transportKinds: [String] = [],
        lastSeenAt: Int64
    ) {
        self.deviceId = deviceId
        self.name = name
        self.platform = platform
        self.appVersion = appVersion
        self.relayHostId = relayHostId
        self.relayUrl = relayUrl
        self.supportsAccountPair = supportsAccountPair
        self.supportsSignalPair = supportsSignalPair
        self.shareable = shareable
        self.shareFingerprint = shareFingerprint
        self.reachability = reachability
        self.online = online
        self.signalManaged = signalManaged
        self.signalOnline = signalOnline
        self.transportKinds = transportKinds
        self.lastSeenAt = lastSeenAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try container.decode(String.self, forKey: .deviceId)
        name = try container.decode(String.self, forKey: .name)
        platform = try container.decode(String.self, forKey: .platform)
        appVersion = try container.decodeIfPresent(String.self, forKey: .appVersion)
        relayHostId = try container.decodeIfPresent(String.self, forKey: .relayHostId)
        relayUrl = try container.decodeIfPresent(String.self, forKey: .relayUrl)
        supportsAccountPair = try container.decodeIfPresent(Bool.self, forKey: .supportsAccountPair) ?? false
        supportsSignalPair = try container.decodeIfPresent(Bool.self, forKey: .supportsSignalPair) ?? false
        shareable = try container.decodeIfPresent(Bool.self, forKey: .shareable) ?? false
        shareFingerprint = try container.decodeIfPresent(String.self, forKey: .shareFingerprint)
        reachability = try container.decodeIfPresent(DeviceReachability.self, forKey: .reachability)
        online = try container.decodeIfPresent(Bool.self, forKey: .online) ?? false
        signalManaged = try container.decodeIfPresent(Bool.self, forKey: .signalManaged) ?? false
        signalOnline = try container.decodeIfPresent(Bool.self, forKey: .signalOnline) ?? false
        transportKinds = try container.decodeIfPresent([String].self, forKey: .transportKinds) ?? []
        lastSeenAt = try container.decodeIfPresent(Int64.self, forKey: .lastSeenAt) ?? 0
    }

    public var lastSeenDate: Date {
        AccountTimestamp.toDate(lastSeenAt)
    }

    public var normalizedShareFingerprint: String? {
        guard let raw = shareFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    public var platformDisplayName: String {
        switch platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "darwin", "macos", "mac":
            return "macOS"
        case "win32", "windows", "win":
            return "Windows"
        case "linux":
            return "Linux"
        case "ios":
            return "iOS"
        case "android":
            return "Android"
        default:
            return platform
        }
    }

    public var platformSymbolName: String {
        switch platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "darwin", "macos", "mac":
            return "laptopcomputer"
        case "win32", "windows", "win":
            return "desktopcomputer"
        case "linux":
            return "server.rack"
        case "ios", "android":
            return "iphone"
        default:
            return "desktopcomputer"
        }
    }

    public var isMobilePlatform: Bool {
        let lower = platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "ios" || lower == "android"
    }
}

public struct AccountDevicesResponse: Codable, Equatable, Sendable {
    public let devices: [AccountDevice]

    public init(devices: [AccountDevice]) {
        self.devices = devices
    }
}

public enum AccountDeviceRelayMerger {
    public static func merge(
        directoryDevices: [AccountDevice],
        relayHosts: [RelayOnlineHost]?,
        defaultRelayBaseURL: String = AccountServiceConstants.defaultRelayBaseURL
    ) -> [AccountDevice] {
        guard let relayHosts else { return directoryDevices }
        let normalizedDefaultRelay = defaultRelayBaseURL.hasSuffix("/")
            ? String(defaultRelayBaseURL.dropLast())
            : defaultRelayBaseURL

        var result = directoryDevices
        var matchedIndices = Set<Int>()

        for host in relayHosts {
            let hostId = host.hostId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !hostId.isEmpty else { continue }
            let hostDeviceId = host.deviceId?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            let hostRelayURL = host.primaryRelayUrl?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
                .map { $0.hasSuffix("/") ? String($0.dropLast()) : $0 }
                ?? normalizedDefaultRelay

            let matchIdx = result.indices.first { idx in
                if matchedIndices.contains(idx) { return false }
                let existing = result[idx]
                if let hostDeviceId, existing.deviceId == hostDeviceId { return true }
                if let existingHostId = existing.relayHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
                   existingHostId.caseInsensitiveCompare(hostId) == .orderedSame {
                    return true
                }
                return false
            }

            if let idx = matchIdx {
                matchedIndices.insert(idx)
                let existing = result[idx]
                result[idx] = AccountDevice(
                    deviceId: existing.deviceId,
                    name: host.name?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? existing.name,
                    platform: host.platform?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? existing.platform,
                    appVersion: host.appVersion?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? existing.appVersion,
                    relayHostId: hostId,
                    relayUrl: hostRelayURL,
                    supportsAccountPair: host.supportsAccountPair,
                    supportsSignalPair: existing.supportsSignalPair,
                    shareable: host.shareable,
                    shareFingerprint: host.shareFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? existing.shareFingerprint,
                    reachability: .global,
                    online: true,
                    signalManaged: existing.signalManaged,
                    signalOnline: existing.signalOnline,
                    transportKinds: existing.transportKinds,
                    lastSeenAt: max(existing.lastSeenAt, host.connectedAt)
                )
            } else {
                let synthId = hostDeviceId ?? hostId
                let fallbackName = String(hostId.prefix(12))
                result.append(
                    AccountDevice(
                        deviceId: synthId,
                        name: host.name?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? fallbackName,
                        platform: host.platform?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? "unknown",
                        appVersion: host.appVersion?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                        relayHostId: hostId,
                        relayUrl: hostRelayURL,
                        supportsAccountPair: host.supportsAccountPair,
                        shareable: host.shareable,
                        shareFingerprint: host.shareFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                        reachability: .global,
                        online: true,
                        lastSeenAt: host.connectedAt > 0 ? host.connectedAt : Int64(Date().timeIntervalSince1970 * 1000)
                    )
                )
            }
        }

        return result
    }
}

public enum DevicePairRequestStatus: String, Codable, Equatable, Sendable {
    case pending
    case verifying
    case approved
    case completed
    case rejected
    case expired
    case failed
}

public struct DevicePairRequest: Codable, Equatable, Sendable {
    public let id: String
    public let status: DevicePairRequestStatus
    public let responderPubKey: String?
    public let responderCiphertext: String?
    public let expiresAt: Int64?

    enum CodingKeys: String, CodingKey {
        case id
        case requestId
        case status
        case responderPubKey
        case responderCiphertext
        case expiresAt
    }

    public init(
        id: String,
        status: DevicePairRequestStatus,
        responderPubKey: String? = nil,
        responderCiphertext: String? = nil,
        expiresAt: Int64? = nil
    ) {
        self.id = id
        self.status = status
        self.responderPubKey = responderPubKey
        self.responderCiphertext = responderCiphertext
        self.expiresAt = expiresAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let rawId = try container.decodeIfPresent(String.self, forKey: .id), !rawId.isEmpty {
            id = rawId
        } else if let rawRequestId = try container.decodeIfPresent(String.self, forKey: .requestId), !rawRequestId.isEmpty {
            id = rawRequestId
        } else {
            throw DecodingError.keyNotFound(
                CodingKeys.id,
                DecodingError.Context(
                    codingPath: decoder.codingPath,
                    debugDescription: "Missing id/requestId in DevicePairRequest"
                )
            )
        }
        status = try container.decode(DevicePairRequestStatus.self, forKey: .status)
        responderPubKey = try container.decodeIfPresent(String.self, forKey: .responderPubKey)
        responderCiphertext = try container.decodeIfPresent(String.self, forKey: .responderCiphertext)
        expiresAt = try container.decodeIfPresent(Int64.self, forKey: .expiresAt)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(responderPubKey, forKey: .responderPubKey)
        try container.encodeIfPresent(responderCiphertext, forKey: .responderCiphertext)
        try container.encodeIfPresent(expiresAt, forKey: .expiresAt)
    }

    public var expiresAtDate: Date? {
        guard let expiresAt, expiresAt > 0 else { return nil }
        return AccountTimestamp.toDate(expiresAt)
    }
}

public struct DevicePairRequestEnvelope: Decodable, Equatable, Sendable {
    public let request: DevicePairRequest

    enum CodingKeys: String, CodingKey {
        case request
    }

    public init(request: DevicePairRequest) {
        self.request = request
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let wrapped = try container.decodeIfPresent(DevicePairRequest.self, forKey: .request) {
            request = wrapped
        } else {
            request = try DevicePairRequest(from: decoder)
        }
    }
}

public struct PairPeerShareRelayV2: Codable, Equatable, Hashable, Sendable {
    public let relayUrl: String
    public let hostId: String
    public let pin: String?
    public let trustDomain: String?

    public init(
        relayUrl: String,
        hostId: String,
        pin: String? = nil,
        trustDomain: String? = nil
    ) {
        self.relayUrl = relayUrl
        self.hostId = hostId
        self.pin = pin
        self.trustDomain = trustDomain
    }
}

public enum PairPeerShareConversionError: Error, Equatable, Sendable {
    case unsupportedVersion(Int)
    case invalidOrigin
    case invalidToken
    case invalidRelayV2
}

public struct PairPeerSharePayload: Codable, Equatable, Hashable, Sendable {
    public let v: Int
    public let origin: String
    public let token: String
    public let name: String
    public let relayV2: PairPeerShareRelayV2?

    public init(
        v: Int = 1,
        origin: String,
        token: String,
        name: String,
        relayV2: PairPeerShareRelayV2? = nil
    ) {
        self.v = v
        self.origin = origin
        self.token = token
        self.name = name
        self.relayV2 = relayV2
    }

    public func toHostProfile(
        existing: HostProfile? = nil,
        accountDeviceId: String? = nil,
        shareFingerprint: String? = nil,
        now: Date = Date()
    ) throws -> (profile: HostProfile, token: String) {
        guard v == 1 else {
            throw PairPeerShareConversionError.unsupportedVersion(v)
        }
        let trimmedOrigin = origin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsedOrigin = Origin.parse(trimmedOrigin) else {
            throw PairPeerShareConversionError.invalidOrigin
        }
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidToken(trimmedToken) else {
            throw PairPeerShareConversionError.invalidToken
        }

        let convertedRelayV2: RelayV2Profile?
        if let rawRelay = relayV2 {
            let trimmedRelayUrl = rawRelay.relayUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedHostId = rawRelay.hostId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedRelayUrl.isEmpty,
                  !trimmedHostId.isEmpty,
                  Origin.parse(trimmedRelayUrl) != nil else {
                throw PairPeerShareConversionError.invalidRelayV2
            }
            let cleanedPin: String?
            if let rawPin = rawRelay.pin?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPin.isEmpty {
                guard SpkiPinVerifier.isValidPin(rawPin) else {
                    throw PairPeerShareConversionError.invalidRelayV2
                }
                cleanedPin = rawPin
            } else {
                cleanedPin = nil
            }
            convertedRelayV2 = RelayV2Profile(
                relayUrl: trimmedRelayUrl,
                hostId: trimmedHostId,
                entryPath: "/",
                pin: cleanedPin
            )
        } else {
            convertedRelayV2 = nil
        }

        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallbackName = convertedRelayV2 != nil
            ? "\(parsedOrigin.socketHost) · \(convertedRelayV2!.hostId.prefix(6))"
            : parsedOrigin.socketHost
        let candidateName = String((trimmedName.isEmpty ? fallbackName : trimmedName).prefix(PairingLink.maxHostNameLength))

        let computedFingerprint = shareFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            ?? AccountShareFingerprint.compute(origin: parsedOrigin.address, token: trimmedToken)

        if let existing {
            let keepExistingCustomName = !existing.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !HostProfile.isDefaultRelayV2DisplayName(existing.name)
            let resolvedName = keepExistingCustomName ? existing.name : candidateName
            let updated = HostProfile(
                id: existing.id,
                name: resolvedName,
                origin: parsedOrigin.address,
                lastOpenedAt: now,
                relayV2: convertedRelayV2,
                accountDeviceId: accountDeviceId ?? existing.accountDeviceId,
                shareFingerprint: computedFingerprint
            )
            return (updated, trimmedToken)
        }

        let created = HostProfile(
            id: UUID(),
            name: candidateName,
            origin: parsedOrigin.address,
            lastOpenedAt: now,
            relayV2: convertedRelayV2,
            accountDeviceId: accountDeviceId,
            shareFingerprint: computedFingerprint
        )
        return (created, trimmedToken)
    }
}

public enum AccountShareFingerprint {
    /// Non-plaintext 16-char lowercase hex SHA-256 prefix matching desktop `computeShareFingerprint`.
    public static func compute(origin: String, token: String) -> String? {
        guard !origin.isEmpty, !token.isEmpty else { return nil }
        let digest = SHA256.hash(data: Data("\(origin)\0\(token)".utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return String(hex.prefix(16))
    }
}

enum AccountTimestamp {
    static func toDate(_ raw: Int64) -> Date {
        if raw > 10_000_000_000 {
            return Date(timeIntervalSince1970: Double(raw) / 1000.0)
        }
        return Date(timeIntervalSince1970: Double(raw))
    }
}

private extension String {
    var nonEmpty: String? {
        isEmpty ? nil : self
    }
}
