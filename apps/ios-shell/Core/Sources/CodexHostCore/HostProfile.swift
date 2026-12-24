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
        if let parsedRelay, Self.isOfficialRelayHost(parsedRelay.host) {
            labelHost = Origin.parse(origin)?.socketHost ?? Self.officialWebEntryHost
        } else {
            labelHost = parsedRelay?.socketHost ?? v2.relayUrl
        }
        let shortHostId = v2.hostId.count > 8 ? "\(v2.hostId.prefix(8))…" : v2.hostId
        return "\(labelHost) · \(shortHostId)"
    }

    public var isUnpinnedOfficialRelayV2: Bool {
        guard let v2 = relayV2 else { return false }
        return Self.isUnpinnedOfficialRelayV2(entryOrigin: parsedOrigin, profile: v2)
    }

    public func matches(_ link: PairingLink) -> Bool {
        guard let linkV2 = link.relayV2 else {
            return relayV2 == nil && origin == link.origin.address
        }
        guard let currentV2 = relayV2 else { return false }
        guard origin == link.origin.address, currentV2.hostId == linkV2.hostId else {
            return false
        }
        if Self.isUnpinnedOfficialRelayV2(entryOrigin: parsedOrigin, profile: currentV2)
            && Self.isUnpinnedOfficialRelayV2(entryOrigin: link.origin, profile: linkV2) {
            return true
        }
        let currentHasPin = currentV2.pin.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        let linkHasPin = linkV2.pin.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        let pinsCompatible = currentV2.pin == linkV2.pin || (currentHasPin && linkHasPin)
        return currentV2.relayUrl == linkV2.relayUrl && pinsCompatible
    }

    public func updating(with link: PairingLink) -> HostProfile {
        var copy = self
        if let linkV2 = link.relayV2 {
            copy.relayV2 = linkV2
        }
        return copy
    }

    public static func isOfficialRelayHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        return lower == officialRelayV2Host || lower.hasSuffix(officialRelayDirectorySuffix)
    }

    public static func isUnpinnedOfficialRelayV2(entryOrigin: Origin?, profile: RelayV2Profile) -> Bool {
        guard entryOrigin?.address == officialWebEntryOriginAddress else { return false }
        if let pin = profile.pin, !pin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        guard let relayOrigin = profile.relayOrigin, relayOrigin.secure else { return false }
        return isOfficialRelayHost(relayOrigin.host)
    }

    public static func isDefaultRelayV2DisplayName(_ name: String) -> Bool {
        name.hasPrefix("\(officialWebEntryHost) · ")
    }

    public static func deduplicateOfficialProfiles(
        _ profiles: [HostProfile],
        hasToken: (UUID) -> Bool = { _ in true }
    ) -> (profiles: [HostProfile], removedIds: [UUID]) {
        struct OfficialGroupKey: Hashable {
            let origin: String
            let hostId: String
        }

        var result: [HostProfile] = []
        var groupIndices: [OfficialGroupKey: [Int]] = [:]
        var allRemovedIds: [UUID] = []

        for profile in profiles {
            if profile.isUnpinnedOfficialRelayV2, let v2 = profile.relayV2 {
                let key = OfficialGroupKey(origin: profile.origin, hostId: v2.hostId)
                groupIndices[key, default: []].append(result.count)
            }
            result.append(profile)
        }

        var dropIndices = Set<Int>()
        for (_, indices) in groupIndices where indices.count > 1 {
            let candidates = indices.map { result[$0] }
            let winner = candidates.max { lhs, rhs in
                let lhsToken = hasToken(lhs.id)
                let rhsToken = hasToken(rhs.id)
                if lhsToken != rhsToken { return !lhsToken && rhsToken }

                switch (lhs.lastOpenedAt, rhs.lastOpenedAt) {
                case (let l?, let r?):
                    if l != r { return l < r }
                case (nil, _?):
                    return true
                case (_?, nil):
                    return false
                case (nil, nil):
                    break
                }

                let lhsDefault = isDefaultRelayV2DisplayName(lhs.name)
                let rhsDefault = isDefaultRelayV2DisplayName(rhs.name)
                if lhsDefault != rhsDefault { return lhsDefault && !rhsDefault }
                return false
            }!

            var merged = winner
            merged.lastOpenedAt = candidates.compactMap(\.lastOpenedAt).max()
            if isDefaultRelayV2DisplayName(merged.name),
               let customCandidate = candidates.first(where: { !isDefaultRelayV2DisplayName($0.name) }) {
                merged.name = customCandidate.name
            }

            let keepIndex = indices.first { result[$0].id == winner.id } ?? indices[0]
            result[keepIndex] = merged
            for idx in indices where idx != keepIndex {
                dropIndices.insert(idx)
                allRemovedIds.append(result[idx].id)
            }
        }

        if dropIndices.isEmpty {
            return (result, [])
        }
        let filtered = result.enumerated().compactMap { dropIndices.contains($0.offset) ? nil : $0.element }
        return (filtered, allRemovedIds)
    }

    private static let officialRelayV2Host = "ws.chost.dev"
    private static let officialRelayDirectorySuffix = ".n.chost.dev"
    private static let officialWebEntryHost = "app.chost.dev"
    private static let officialWebEntryOriginAddress = "https://app.chost.dev"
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
