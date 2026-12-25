import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

public struct RelayCatalogNode: Hashable, Sendable {
    public let id: String?
    public let origin: Origin
    public let region: String?
    public let label: String?
    public let healthy: Bool

    public init(
        id: String? = nil,
        origin: Origin,
        region: String? = nil,
        label: String? = nil,
        healthy: Bool = true
    ) {
        self.id = id
        self.origin = origin
        self.region = region
        self.label = label
        self.healthy = healthy
    }
}

public struct RelayPinnedNode: Hashable, Sendable {
    public let id: String?
    public let origin: Origin
    public let pin: String
    public let region: String?
    public let label: String?
    public let healthy: Bool

    public init(
        id: String? = nil,
        origin: Origin,
        pin: String,
        region: String? = nil,
        label: String? = nil,
        healthy: Bool = true
    ) {
        self.id = id
        self.origin = origin
        self.pin = pin
        self.region = region
        self.label = label
        self.healthy = healthy
    }
}

public struct RelayCatalogSnapshot: Equatable, Sendable {
    public let nodes: [RelayCatalogNode]
    public let pinnedNodes: [RelayPinnedNode]

    public init(nodes: [RelayCatalogNode] = [], pinnedNodes: [RelayPinnedNode] = []) {
        self.nodes = nodes
        self.pinnedNodes = pinnedNodes
    }
}

public struct AuthorizedRelayFetch: Equatable, Sendable {
    public let origin: Origin
    public let requestTarget: String
    public let pin: String?
    public let headers: [(name: String, value: String)]
    public let isOfficialCatalog: Bool

    public static func == (lhs: AuthorizedRelayFetch, rhs: AuthorizedRelayFetch) -> Bool {
        lhs.origin == rhs.origin
            && lhs.requestTarget == rhs.requestTarget
            && lhs.pin == rhs.pin
            && lhs.isOfficialCatalog == rhs.isOfficialCatalog
            && lhs.headers.count == rhs.headers.count
            && zip(lhs.headers, rhs.headers).allSatisfy { $0.name == $1.name && $0.value == $1.value }
    }
}

public enum RelayFetchAuthorization: Equatable, Sendable {
    case allowed(AuthorizedRelayFetch)
    case denied(reason: String)
}

public struct AuthorizedRelayWebSocket: Equatable, Sendable {
    public let url: URL
    public let origin: Origin
    public let pin: String?
    public let protocols: [String]
}

public enum RelayWebSocketAuthorization: Equatable, Sendable {
    case allowed(AuthorizedRelayWebSocket)
    case denied(reason: String)
}

public struct CachedOfficialRelayCatalog: Equatable, Sendable {
    public let bodyText: String
    public let savedAt: Date

    public init(bodyText: String, savedAt: Date) {
        self.bodyText = bodyText
        self.savedAt = savedAt
    }
}

public protocol OfficialRelayCatalogStore: Sendable {
    func load() -> CachedOfficialRelayCatalog?
    func save(bodyText: String, savedAt: Date)
}

public final class UserDefaultsOfficialRelayCatalogStore: OfficialRelayCatalogStore, @unchecked Sendable {
    private static let bodyKey = "codexhost.relayV2.officialCatalog.body.v1"
    private static let savedAtKey = "codexhost.relayV2.officialCatalog.savedAt.v1"

    private let defaults: UserDefaults

    public init(userDefaults: UserDefaults = .standard) {
        self.defaults = userDefaults
    }

    public func load() -> CachedOfficialRelayCatalog? {
        guard let body = defaults.string(forKey: Self.bodyKey), !body.isEmpty else {
            return nil
        }
        let savedAtEpoch = defaults.double(forKey: Self.savedAtKey)
        guard savedAtEpoch > 0 else { return nil }
        return CachedOfficialRelayCatalog(
            bodyText: body,
            savedAt: Date(timeIntervalSince1970: savedAtEpoch)
        )
    }

    public func save(bodyText: String, savedAt: Date) {
        guard bodyText.utf8.count <= RelayTransportPolicy.maxPersistedCatalogBytes else { return }
        defaults.set(bodyText, forKey: Self.bodyKey)
        defaults.set(savedAt.timeIntervalSince1970, forKey: Self.savedAtKey)
    }
}

public struct RelayTransportPolicy: Sendable {
    public static let officialEntryOrigin = Origin.parse("https://app.chost.dev")!
    public static let catalogCacheTTL: TimeInterval = 7 * 24 * 60 * 60
    public static let catalogMaxFutureSkew: TimeInterval = 5 * 60
    public static let maxPersistedCatalogBytes = 64 * 1024
    public static let allowedFetchPaths: Set<String> = [
        "/v2/nodes.json",
        "/v2/info",
        "/healthz",
    ]
    private static let allowedCustomHeaderNames: Set<String> = [
        "accept",
        "accept-language",
        "cache-control",
        "if-none-match",
        "if-modified-since",
        "pragma",
    ]
    private static let maxCustomHeaders = 16
    private static let maxHeaderValueLength = 1024
    private static let maxProtocolCount = 8

    public let entryOrigin: Origin
    public let pairedRelayOrigin: Origin?
    public let pairedRelayPin: String?
    public private(set) var cachedNodes: [RelayCatalogNode] = []
    public private(set) var cachedPinnedNodes: [RelayPinnedNode] = []
    private let catalogStore: (any OfficialRelayCatalogStore)?
    private let now: @Sendable () -> Date

    public init(
        entryOrigin: Origin,
        pairedRelayOrigin: Origin? = nil,
        pairedRelayPin: String? = nil,
        catalogStore: (any OfficialRelayCatalogStore)? = nil,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.entryOrigin = entryOrigin
        self.pairedRelayOrigin = pairedRelayOrigin
        if let pairedRelayPin, SpkiPinVerifier.isValidPin(pairedRelayPin) {
            self.pairedRelayPin = pairedRelayPin
        } else {
            self.pairedRelayPin = nil
        }
        self.catalogStore = catalogStore
        self.now = now

        if entryOrigin == Self.officialEntryOrigin, let cached = catalogStore?.load() {
            let age = now().timeIntervalSince(cached.savedAt)
            if age <= Self.catalogCacheTTL && age >= -Self.catalogMaxFutureSkew,
               cached.bodyText.utf8.count <= Self.maxPersistedCatalogBytes,
               let snapshot = Self.parseCatalog(bodyText: cached.bodyText),
               (!snapshot.nodes.isEmpty || !snapshot.pinnedNodes.isEmpty) {
                self.cachedNodes = snapshot.nodes
                self.cachedPinnedNodes = snapshot.pinnedNodes
            }
        }
    }

    public var isOfficialEntry: Bool {
        entryOrigin == Self.officialEntryOrigin
    }

    public var shouldExposeBridge: Bool {
        pairedRelayOrigin != nil || isOfficialEntry
    }

    @discardableResult
    public mutating func ingestCatalog(bodyText: String) -> RelayCatalogSnapshot? {
        guard isOfficialEntry else { return nil }
        guard let snapshot = Self.parseCatalog(bodyText: bodyText) else { return nil }
        self.cachedNodes = snapshot.nodes
        self.cachedPinnedNodes = snapshot.pinnedNodes
        if bodyText.utf8.count <= Self.maxPersistedCatalogBytes {
            catalogStore?.save(bodyText: bodyText, savedAt: now())
        }
        return snapshot
    }

    public static func parseCatalog(bodyText: String) -> RelayCatalogSnapshot? {
        guard let data = bodyText.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }

        var nodes: [RelayCatalogNode] = []
        var seenNodeOrigins = Set<Origin>()
        if let rawNodes = root["nodes"] as? [[String: Any]] {
            for item in rawNodes {
                guard let rawUrl = item["url"] as? String,
                      let origin = parseCatalogPublicDomainOrigin(rawUrl),
                      seenNodeOrigins.insert(origin).inserted else {
                    continue
                }
                let healthy = (item["healthy"] as? Bool) ?? true
                nodes.append(
                    RelayCatalogNode(
                        id: sanitizedOptionalString(item["id"]),
                        origin: origin,
                        region: sanitizedOptionalString(item["region"]),
                        label: sanitizedOptionalString(item["label"]),
                        healthy: healthy
                    )
                )
            }
        }

        var pinnedNodes: [RelayPinnedNode] = []
        var seenPinnedPairs = Set<String>()
        if let rawPinned = root["pinnedNodes"] as? [[String: Any]] {
            for item in rawPinned {
                guard let rawUrl = item["url"] as? String,
                      let rawPin = item["pin"] as? String else {
                    continue
                }
                let pin = rawPin.trimmingCharacters(in: .whitespacesAndNewlines)
                guard SpkiPinVerifier.isValidPin(pin),
                      let origin = parseCatalogPinnedPublicIPOrigin(rawUrl) else {
                    continue
                }
                let dedupeKey = "\(origin.address)|\(pin)"
                guard seenPinnedPairs.insert(dedupeKey).inserted else {
                    continue
                }
                let healthy = (item["healthy"] as? Bool) ?? true
                pinnedNodes.append(
                    RelayPinnedNode(
                        id: sanitizedOptionalString(item["id"]),
                        origin: origin,
                        pin: pin,
                        region: sanitizedOptionalString(item["region"]),
                        label: sanitizedOptionalString(item["label"]),
                        healthy: healthy
                    )
                )
            }
        }

        return RelayCatalogSnapshot(nodes: nodes, pinnedNodes: pinnedNodes)
    }

    public func authorizeFetchJson(
        url rawUrl: String,
        pin rawPin: String? = nil,
        headers rawHeaders: [String: String]? = nil
    ) -> RelayFetchAuthorization {
        let trimmedUrl = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedUrl.isEmpty,
              trimmedUrl.count <= 2048,
              !containsControlOrBackslash(trimmedUrl),
              !trimmedUrl.contains("#") else {
            return .denied(reason: "invalid_url")
        }
        guard trimmedUrl.lowercased().hasPrefix("https://"),
              let origin = Origin.parse(trimmedUrl),
              origin.secure else {
            return .denied(reason: "https_required")
        }

        guard let (rawPath, rawQuery) = extractPathAndQuery(trimmedUrl) else {
            return .denied(reason: "invalid_path")
        }
        guard !hasPathTraversal(rawPath), Self.allowedFetchPaths.contains(rawPath) else {
            return .denied(reason: "disallowed_path")
        }

        let normalizedPin: String?
        if let rawPin {
            let trimmedPin = rawPin.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedPin.isEmpty {
                normalizedPin = nil
            } else {
                guard SpkiPinVerifier.isValidPin(trimmedPin) else {
                    return .denied(reason: "invalid_pin")
                }
                normalizedPin = trimmedPin
            }
        } else {
            normalizedPin = nil
        }

        guard let sanitizedHeaders = sanitizeCustomHeaders(rawHeaders) else {
            return .denied(reason: "disallowed_headers")
        }

        let requestTarget = rawQuery.map { "\(rawPath)?\($0)" } ?? rawPath

        if isOfficialEntry
            && origin == Self.officialEntryOrigin
            && rawPath == "/v2/nodes.json"
            && normalizedPin == nil {
            return .allowed(
                AuthorizedRelayFetch(
                    origin: origin,
                    requestTarget: requestTarget,
                    pin: nil,
                    headers: sanitizedHeaders,
                    isOfficialCatalog: true
                )
            )
        }

        guard isAuthorizedEndpoint(origin: origin, pin: normalizedPin) else {
            return .denied(reason: "policy_violation")
        }

        return .allowed(
            AuthorizedRelayFetch(
                origin: origin,
                requestTarget: requestTarget,
                pin: normalizedPin,
                headers: sanitizedHeaders,
                isOfficialCatalog: false
            )
        )
    }

    public func authorizeWebSocket(
        url rawUrl: String,
        pin rawPin: String? = nil,
        protocols rawProtocols: [String]? = nil
    ) -> RelayWebSocketAuthorization {
        let trimmedUrl = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedUrl.isEmpty,
              trimmedUrl.count <= 2048,
              !containsControlOrBackslash(trimmedUrl),
              !trimmedUrl.contains("#") else {
            return .denied(reason: "invalid_url")
        }
        guard trimmedUrl.lowercased().hasPrefix("wss://") else {
            return .denied(reason: "wss_required")
        }

        let httpsEquivalent = "https://\(trimmedUrl.dropFirst(6))"
        guard let origin = Origin.parse(httpsEquivalent), origin.secure else {
            return .denied(reason: "invalid_origin")
        }
        guard let (rawPath, _) = extractPathAndQuery(httpsEquivalent), !hasPathTraversal(rawPath) else {
            return .denied(reason: "invalid_path")
        }
        guard let parsedUrl = URL(string: trimmedUrl) else {
            return .denied(reason: "invalid_url")
        }

        let normalizedPin: String?
        if let rawPin {
            let trimmedPin = rawPin.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedPin.isEmpty {
                normalizedPin = nil
            } else {
                guard SpkiPinVerifier.isValidPin(trimmedPin) else {
                    return .denied(reason: "invalid_pin")
                }
                normalizedPin = trimmedPin
            }
        } else {
            normalizedPin = nil
        }

        guard let validatedProtocols = sanitizeSubprotocols(rawProtocols) else {
            return .denied(reason: "invalid_protocols")
        }

        guard isAuthorizedEndpoint(origin: origin, pin: normalizedPin) else {
            return .denied(reason: "policy_violation")
        }

        return .allowed(
            AuthorizedRelayWebSocket(
                url: parsedUrl,
                origin: origin,
                pin: normalizedPin,
                protocols: validatedProtocols
            )
        )
    }

    public static func validateOfficialRelayHint(
        entryOrigin: Origin,
        currentRelayV2: RelayV2Profile?,
        reportedHostId: String,
        nextRelayUrl: String,
        cachedNodes: [RelayCatalogNode] = []
    ) -> String? {
        guard entryOrigin == officialEntryOrigin,
              let currentV2 = currentRelayV2,
              HostProfile.isUnpinnedOfficialRelayV2(entryOrigin: entryOrigin, profile: currentV2) else {
            return nil
        }
        let cleanReportedHostId = reportedHostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanReportedHostId.isEmpty, cleanReportedHostId == currentV2.hostId else {
            return nil
        }
        let trimmedUrl = nextRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let nextOrigin = parseCatalogPublicDomainOrigin(trimmedUrl),
              let parsedUrl = URL(string: trimmedUrl),
              parsedUrl.path.isEmpty || parsedUrl.path == "/" else {
            return nil
        }
        let isKnownOfficial =
            (HostProfile.isOfficialRelayHost(nextOrigin.host) && nextOrigin.port == 443)
            || cachedNodes.contains(where: { $0.origin == nextOrigin })
        guard isKnownOfficial else {
            return nil
        }
        return nextOrigin.address
    }

    private func isAuthorizedEndpoint(origin: Origin, pin: String?) -> Bool {
        if let pin {
            if let pairedRelayOrigin,
               let pairedRelayPin,
               pairedRelayOrigin == origin,
               constantTimeEqual(pairedRelayPin, pin) {
                return true
            }
            return cachedPinnedNodes.contains { node in
                node.origin == origin && constantTimeEqual(node.pin, pin)
            }
        } else {
            if let pairedRelayOrigin, pairedRelayOrigin == origin, pairedRelayPin == nil {
                return true
            }
            return cachedNodes.contains { $0.origin == origin }
        }
    }

    // MARK: - Catalog & Host Classification Helpers

    /// Public CA domain node in `nodes[]`: HTTPS, non-IP domain name, non-private/loopback.
    public static func parseCatalogPublicDomainOrigin(_ rawUrl: String) -> Origin? {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("https://"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              let origin = Origin.parse(trimmed),
              origin.secure else {
            return nil
        }
        guard !isIPLiteral(origin.host),
              !TransportSecurity.isPrivateOrLoopbackHost(origin.host),
              origin.host.contains(".") else {
            return nil
        }
        return origin
    }

    /// Pinned bare-IP node in `pinnedNodes[]`: HTTPS, public IPv4 or IPv6 literal, high port (!= 80, != 443, >= 1024).
    public static func parseCatalogPinnedPublicIPOrigin(_ rawUrl: String) -> Origin? {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("https://"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              let origin = Origin.parse(trimmed),
              origin.secure else {
            return nil
        }
        guard origin.port != 80, origin.port != 443, origin.port >= 1024, origin.port <= 65535 else {
            return nil
        }
        guard isPublicIPLiteral(origin.host) else {
            return nil
        }
        return origin
    }

    public static func isIPLiteral(_ host: String) -> Bool {
        parseIPv4Octets(host) != nil || parseIPv6Bytes(host) != nil
    }

    public static func isPublicIPLiteral(_ host: String) -> Bool {
        if let octets = parseIPv4Octets(host) {
            return isPublicIPv4(octets)
        }
        if let bytes = parseIPv6Bytes(host) {
            return isPublicIPv6(bytes)
        }
        return false
    }

    private static func isPublicIPv4(_ octets: [Int]) -> Bool {
        let a = octets[0]
        let b = octets[1]
        if a == 0 { return false } // 0.0.0.0/8 unspecified
        if a == 10 { return false } // RFC1918
        if a == 100 && (64...127).contains(b) { return false } // CGNAT / Tailscale 100.64.0.0/10
        if a == 127 { return false } // loopback
        if a == 169 && b == 254 { return false } // link-local
        if a == 172 && (16...31).contains(b) { return false } // RFC1918
        if a == 192 && b == 168 { return false } // RFC1918
        if a >= 224 { return false } // multicast, reserved, broadcast
        return true
    }

    private static func isPublicIPv6(_ bytes: [UInt8]) -> Bool {
        guard bytes.count == 16 else { return false }
        let isUnspecified = bytes.allSatisfy { $0 == 0 }
        let isLoopback = bytes[0..<15].allSatisfy { $0 == 0 } && bytes[15] == 1
        if isUnspecified || isLoopback { return false }

        // IPv4-mapped IPv6 (::ffff:a.b.c.d)
        let isIPv4Mapped = bytes[0..<10].allSatisfy { $0 == 0 } && bytes[10] == 0xFF && bytes[11] == 0xFF
        if isIPv4Mapped {
            return isPublicIPv4([Int(bytes[12]), Int(bytes[13]), Int(bytes[14]), Int(bytes[15])])
        }

        let a = bytes[0]
        let b = bytes[1]
        if a == 0xFC || a == 0xFD { return false } // ULA fc00::/7
        if a == 0xFE && (0x80...0xBF).contains(b) { return false } // link-local fe80::/10
        if a == 0xFF { return false } // multicast ff00::/8
        // Allow only Global Unicast IPv6 addresses (2000::/3).
        return (a & 0xE0) == 0x20
    }

    private static func parseIPv4Octets(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
            if part.count > 1 && part.first == "0" { return nil }
            guard let val = Int(part), (0...255).contains(val) else { return nil }
            octets.append(val)
        }
        return octets
    }

    private static func parseIPv6Bytes(_ host: String) -> [UInt8]? {
        guard host.contains(":") else { return nil }
        var addr = in6_addr()
        guard host.withCString({ inet_pton(AF_INET6, $0, &addr) }) == 1 else {
            return nil
        }
        return withUnsafeBytes(of: &addr) { Array($0) }
    }

    private func extractPathAndQuery(_ url: String) -> (path: String, query: String?)? {
        guard let schemeRange = url.range(of: "://") else { return nil }
        let afterScheme = url[schemeRange.upperBound...]
        guard let slashOrQuery = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" }) else {
            return ("/", nil)
        }
        let rest = String(afterScheme[slashOrQuery...])
        if let qIdx = rest.firstIndex(of: "?") {
            let path = qIdx == rest.startIndex ? "/" : String(rest[..<qIdx])
            let query = String(rest[rest.index(after: qIdx)...])
            return (path, query)
        }
        return (rest, nil)
    }

    private func hasPathTraversal(_ path: String) -> Bool {
        let lower = path.lowercased()
        if lower.contains("..") || lower.contains("//") || lower.contains("\\") {
            return true
        }
        if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
            return true
        }
        return false
    }

    private func containsControlOrBackslash(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            if scalar.value <= 0x20 || scalar.value == 0x7F || scalar == "\\" {
                return true
            }
        }
        return false
    }

    private func sanitizeCustomHeaders(_ raw: [String: String]?) -> [(name: String, value: String)]? {
        guard let raw, !raw.isEmpty else { return [] }
        guard raw.count <= Self.maxCustomHeaders else { return nil }
        var sanitized: [(name: String, value: String)] = []
        for (rawName, rawValue) in raw.sorted(by: { $0.key.lowercased() < $1.key.lowercased() }) {
            let name = rawName.trimmingCharacters(in: .whitespaces)
            let lowerName = name.lowercased()
            guard !name.isEmpty, name.count <= 128 else { return nil }
            guard isValidHttpHeaderToken(name) else { return nil }
            let isAllowedName = Self.allowedCustomHeaderNames.contains(lowerName)
                || lowerName.hasPrefix("x-codexhost-")
            guard isAllowedName else { return nil }

            let value = rawValue.trimmingCharacters(in: .whitespaces)
            guard value.count <= Self.maxHeaderValueLength else { return nil }
            guard isValidHttpHeaderValue(value) else { return nil }
            sanitized.append((name: name, value: value))
        }
        return sanitized
    }

    private func isValidHttpHeaderToken(_ token: String) -> Bool {
        for scalar in token.unicodeScalars {
            let v = scalar.value
            let isAlphaNum = (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
            let isPunct = v == 0x2D || v == 0x5F // '-' or '_'
            if !isAlphaNum && !isPunct { return false }
        }
        return true
    }

    private func isValidHttpHeaderValue(_ value: String) -> Bool {
        for scalar in value.unicodeScalars {
            // Reject CR, LF, NUL, and non-TAB control characters.
            if scalar.value == 0x0D || scalar.value == 0x0A || scalar.value == 0x00 || scalar.value == 0x7F {
                return false
            }
            if scalar.value < 0x20 && scalar.value != 0x09 {
                return false
            }
        }
        return true
    }

    private func sanitizeSubprotocols(_ raw: [String]?) -> [String]? {
        guard let raw, !raw.isEmpty else { return [] }
        guard raw.count <= Self.maxProtocolCount else { return nil }
        var cleaned: [String] = []
        for proto in raw {
            let trimmed = proto.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty, trimmed.count <= 128 else { return nil }
            for scalar in trimmed.unicodeScalars {
                if scalar.value <= 0x20 || scalar.value >= 0x7F || scalar == "," {
                    return nil
                }
            }
            cleaned.append(trimmed)
        }
        return cleaned
    }

    private static func sanitizedOptionalString(_ raw: Any?) -> String? {
        guard let str = raw as? String else { return nil }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : String(trimmed.prefix(128))
    }

    private func constantTimeEqual(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count {
            diff |= a[i] ^ b[i]
        }
        return diff == 0
    }
}

public struct RelayHTTPResponse: Equatable, Sendable {
    public let status: Int
    public let bodyText: String

    public init(status: Int, bodyText: String) {
        self.status = status
        self.bodyText = bodyText
    }
}

public enum RelayHTTPResponseParser {
    public static let maxBodyBytes = 2 * 1024 * 1024
    public static let maxHeaderBytes = 64 * 1024

    public static func parse(_ rawData: Data, maxBodyBytes: Int = RelayHTTPResponseParser.maxBodyBytes) -> RelayHTTPResponse? {
        let separator = Data([0x0D, 0x0A, 0x0D, 0x0A]) // \r\n\r\n
        guard let sepRange = rawData.range(of: separator) else { return nil }
        let headerData = rawData[..<sepRange.lowerBound]
        guard headerData.count <= maxHeaderBytes,
              let headerText = String(data: headerData, encoding: .utf8) else {
            return nil
        }

        let lines = headerText.components(separatedBy: "\r\n")
        guard let statusLine = lines.first else { return nil }
        let statusParts = statusLine.split(separator: " ", maxSplits: 2)
        guard statusParts.count >= 2,
              statusParts[0].hasPrefix("HTTP/1."),
              let statusCode = Int(statusParts[1]),
              (100...599).contains(statusCode) else {
            return nil
        }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if let existing = headers[key] {
                headers[key] = "\(existing), \(value)"
            } else {
                headers[key] = value
            }
        }

        let rawBody = Data(rawData[sepRange.upperBound...])
        let decodedBody: Data
        if let transferEncoding = headers["transfer-encoding"]?.lowercased(),
           transferEncoding.contains("chunked") {
            guard let unchunked = decodeChunkedBody(rawBody, maxBodyBytes: maxBodyBytes) else {
                return nil
            }
            decodedBody = unchunked
        } else if let contentLengthStr = headers["content-length"],
                  let contentLength = Int(contentLengthStr),
                  contentLength >= 0 {
            guard contentLength <= maxBodyBytes, rawBody.count >= contentLength else {
                return nil
            }
            decodedBody = rawBody.prefix(contentLength)
        } else {
            guard rawBody.count <= maxBodyBytes else { return nil }
            decodedBody = rawBody
        }

        guard let bodyText = String(data: decodedBody, encoding: .utf8) else {
            return nil
        }
        return RelayHTTPResponse(status: statusCode, bodyText: bodyText)
    }

    private static func decodeChunkedBody(_ data: Data, maxBodyBytes: Int) -> Data? {
        let bytes = [UInt8](data)
        var offset = 0
        var output = Data()

        while true {
            guard let crlfIndex = findCRLF(in: bytes, from: offset) else { return nil }
            guard let sizeLine = String(bytes: bytes[offset..<crlfIndex], encoding: .ascii) else {
                return nil
            }
            let sizeToken = sizeLine.split(separator: ";", maxSplits: 1).first?
                .trimmingCharacters(in: .whitespaces) ?? ""
            guard !sizeToken.isEmpty, let chunkSize = Int(sizeToken, radix: 16), chunkSize >= 0 else {
                return nil
            }
            offset = crlfIndex + 2

            if chunkSize == 0 {
                return output
            }
            guard chunkSize <= maxBodyBytes - output.count else { return nil }
            guard offset + chunkSize + 2 <= bytes.count else { return nil }
            output.append(contentsOf: bytes[offset..<(offset + chunkSize)])
            offset += chunkSize
            guard bytes[offset] == 0x0D && bytes[offset + 1] == 0x0A else { return nil }
            offset += 2
        }
    }

    private static func findCRLF(in bytes: [UInt8], from start: Int) -> Int? {
        guard start + 1 < bytes.count else { return nil }
        var i = start
        while i + 1 < bytes.count {
            if bytes[i] == 0x0D && bytes[i + 1] == 0x0A {
                return i
            }
            i += 1
        }
        return nil
    }
}
