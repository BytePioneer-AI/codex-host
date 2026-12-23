import Foundation

public struct RelayV2Profile: Hashable, Codable, Sendable {
    public let relayUrl: String
    public let hostId: String
    public let entryPath: String
    public let pin: String?

    public init(relayUrl: String, hostId: String, entryPath: String = "/", pin: String? = nil) {
        self.relayUrl = relayUrl
        self.hostId = hostId
        self.entryPath = entryPath
        self.pin = pin
    }

    public var relayOrigin: Origin? {
        Origin.parse(relayUrl)
    }

    public func buildUrl(entryOrigin: Origin, key: String? = nil, name: String? = nil) -> String {
        let normalizedPath = normalizeRelayEntryPath(entryPath)
        var params: [String] = [
            "v=2",
            "relay=\(encodeFragmentValue(relayUrl))",
            "host=\(encodeFragmentValue(hostId))",
        ]
        if let key, !key.isEmpty {
            params.append("key=\(encodeFragmentValue(key))")
        }
        if let pin, !pin.isEmpty {
            params.append("pin=\(encodeFragmentValue(pin))")
        }
        if let name {
            let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanName.isEmpty {
                params.append("name=\(encodeFragmentValue(cleanName))")
            }
        }
        return "\(entryOrigin.address)\(normalizedPath)#\(params.joined(separator: "&"))"
    }
}

public struct HostProfile: Identifiable, Hashable, Codable, Sendable {
    public let id: UUID
    public var name: String
    public var origin: String
    public var lastOpenedAt: Date?
    public var relayV2: RelayV2Profile?

    public init(
        id: UUID = UUID(),
        name: String,
        origin: String,
        lastOpenedAt: Date? = nil,
        relayV2: RelayV2Profile? = nil
    ) {
        self.id = id
        self.name = name
        self.origin = origin
        self.lastOpenedAt = lastOpenedAt
        self.relayV2 = relayV2
    }

    public var isRelayV2: Bool {
        relayV2 != nil
    }

    public var parsedOrigin: Origin? {
        Origin.parse(origin)
    }

    public var displayAddress: String {
        guard let v2 = relayV2 else { return origin }
        let parsedRelay = Origin.parse(v2.relayUrl)
        let labelHost: String
        if let parsedRelay, parsedRelay.host == Self.officialRelayV2Host {
            labelHost = Origin.parse(origin)?.socketHost ?? Self.officialWebEntryHost
        } else {
            labelHost = parsedRelay?.socketHost ?? v2.relayUrl
        }
        let shortHostId = v2.hostId.count > 8 ? "\(v2.hostId.prefix(8))…" : v2.hostId
        return "\(labelHost) · \(shortHostId)"
    }

    public func matches(_ link: PairingLink) -> Bool {
        guard let linkV2 = link.relayV2 else {
            return relayV2 == nil && origin == link.origin.address
        }
        guard let currentV2 = relayV2 else { return false }
        return origin == link.origin.address
            && currentV2.relayUrl == linkV2.relayUrl
            && currentV2.hostId == linkV2.hostId
    }

    public func updating(with link: PairingLink) -> HostProfile {
        var copy = self
        if let linkV2 = link.relayV2 {
            copy.relayV2 = linkV2
        }
        return copy
    }

    private static let officialRelayV2Host = "ws.chost.dev"
    private static let officialWebEntryHost = "app.chost.dev"
}

public func normalizeRelayEntryPath(_ rawPath: String?) -> String {
    let trimmed = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty || trimmed == "/" {
        return "/"
    }
    let withLeading = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
    let stripped = String(withLeading.reversed().drop(while: { $0 == "/" }).reversed())
    return stripped.isEmpty ? "/" : "\(stripped)/"
}

func encodeFragmentValue(_ value: String) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
}
