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

public enum DeviceReachability: String, Codable, Equatable, Hashable, Sendable {
    case global
    case lan
    case none
}

public enum AccountDeviceEndpointKind: Equatable, Hashable, Sendable {
    case relay(relayUrl: String, hostId: String, pin: String?)
    case direct(origin: String)
    case unavailable
}

public struct AccountDevice: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { deviceId }

    public let deviceId: String
    public let name: String
    public let platform: String
    public let appVersion: String?
    public let relayHostId: String?
    public let relayUrl: String?
    public let relayPin: String?
    public let directOrigin: String?
    public let hostPublicKey: String?
    public let shareable: Bool
    public let shareFingerprint: String?
    public let reachability: DeviceReachability?
    public let lastSeenAt: Int64

    enum CodingKeys: String, CodingKey {
        case deviceId
        case name
        case platform
        case appVersion
        case relayHostId
        case relayUrl
        case relayPin
        case directOrigin
        case hostPublicKey
        case shareable
        case shareFingerprint
        case reachability
        case lastSeenAt
    }

    public init(
        deviceId: String,
        name: String,
        platform: String,
        appVersion: String? = nil,
        relayHostId: String? = nil,
        relayUrl: String? = nil,
        relayPin: String? = nil,
        directOrigin: String? = nil,
        hostPublicKey: String? = nil,
        shareable: Bool = true,
        shareFingerprint: String? = nil,
        reachability: DeviceReachability? = nil,
        lastSeenAt: Int64 = 0
    ) {
        self.deviceId = deviceId
        self.name = name
        self.platform = platform
        self.appVersion = appVersion
        self.relayHostId = relayHostId
        self.relayUrl = relayUrl
        self.relayPin = relayPin
        self.directOrigin = directOrigin
        self.hostPublicKey = hostPublicKey
        self.shareable = shareable
        self.shareFingerprint = shareFingerprint
        self.reachability = reachability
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
        relayPin = try container.decodeIfPresent(String.self, forKey: .relayPin)
        directOrigin = try container.decodeIfPresent(String.self, forKey: .directOrigin)
        hostPublicKey = try container.decodeIfPresent(String.self, forKey: .hostPublicKey)
        shareable = try container.decodeIfPresent(Bool.self, forKey: .shareable) ?? true
        shareFingerprint = try container.decodeIfPresent(String.self, forKey: .shareFingerprint)
        reachability = try container.decodeIfPresent(DeviceReachability.self, forKey: .reachability)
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

    public var normalizedRelayHostId: String? {
        guard let raw = relayHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
              AccountConnectPairCrypto.isValidRelayHostId(raw) else {
            return nil
        }
        return raw
    }

    public var normalizedRelayUrl: String? {
        guard let raw = relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let parsed = URL(string: raw),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = parsed.host, !host.isEmpty else {
            return nil
        }
        return raw.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
    }

    public var normalizedRelayPin: String? {
        guard let raw = relayPin?.trimmingCharacters(in: .whitespacesAndNewlines),
              SpkiPinVerifier.isValidPin(raw) else {
            return nil
        }
        return raw
    }

    public var normalizedDirectOrigin: String? {
        guard let raw = directOrigin?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let origin = Origin.parse(raw) else {
            return nil
        }
        return origin.address
    }

    public var normalizedHostPublicKey: String? {
        guard let raw = hostPublicKey?.trimmingCharacters(in: .whitespacesAndNewlines),
              AccountConnectPairCrypto.isValidHostPublicKey(raw) else {
            return nil
        }
        return raw
    }

    public var hasValidHostPublicKey: Bool {
        normalizedHostPublicKey != nil
    }

    /// Channel A (Relay v2) takes priority when both `relayUrl` and `relayHostId` are present;
    /// otherwise Channel B (`directOrigin`) is used for LAN/Tailscale direct connect.
    public var endpointKind: AccountDeviceEndpointKind {
        if let url = normalizedRelayUrl, let hostId = normalizedRelayHostId {
            return .relay(relayUrl: url, hostId: hostId, pin: normalizedRelayPin)
        }
        if let direct = normalizedDirectOrigin {
            return .direct(origin: direct)
        }
        return .unavailable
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
        accountUserId: String? = nil,
        shareFingerprint: String? = nil,
        fallbackRelayPin: String? = nil,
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
                  AccountConnectPairCrypto.isValidRelayHostId(trimmedHostId),
                  let parsedRelayOrigin = Origin.parse(trimmedRelayUrl) else {
                throw PairPeerShareConversionError.invalidRelayV2
            }
            let cleanedPin: String?
            if let rawPin = rawRelay.pin?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPin.isEmpty {
                guard SpkiPinVerifier.isValidPin(rawPin) else {
                    throw PairPeerShareConversionError.invalidRelayV2
                }
                cleanedPin = rawPin
            } else if let fallback = fallbackRelayPin?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !fallback.isEmpty,
                      SpkiPinVerifier.isValidPin(fallback) {
                cleanedPin = fallback
            } else {
                cleanedPin = nil
            }

            let resolvedTrustDomain: String?
            if let rawDomain = rawRelay.trustDomain?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawDomain.isEmpty {
                guard rawDomain == "official" || rawDomain == "self-hosted" else {
                    throw PairPeerShareConversionError.invalidRelayV2
                }
                resolvedTrustDomain = rawDomain
            } else if cleanedPin != nil || !HostProfile.isOfficialRelayHost(parsedRelayOrigin.host) {
                resolvedTrustDomain = "self-hosted"
            } else {
                resolvedTrustDomain = "official"
            }

            convertedRelayV2 = RelayV2Profile(
                relayUrl: trimmedRelayUrl,
                hostId: trimmedHostId,
                entryPath: "/",
                pin: cleanedPin,
                trustDomain: resolvedTrustDomain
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

        let resolvedDeviceId = accountDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            ?? existing?.accountDeviceId
        let resolvedUserId = accountUserId?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            ?? existing?.accountUserId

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
                accountDeviceId: resolvedDeviceId,
                accountUserId: resolvedUserId,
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
            accountDeviceId: resolvedDeviceId,
            accountUserId: resolvedUserId,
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
