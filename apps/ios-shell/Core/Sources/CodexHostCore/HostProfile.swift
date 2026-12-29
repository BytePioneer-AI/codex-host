import Foundation

public struct RelayV2Profile: Hashable, Codable, Sendable {
    public let relayUrl: String
    public let hostId: String
    public let entryPath: String
    public let pin: String?
    public let trustDomain: String?

    public init(
        relayUrl: String,
        hostId: String,
        entryPath: String = "/",
        pin: String? = nil,
        trustDomain: String? = nil
    ) {
        self.relayUrl = relayUrl
        self.hostId = hostId
        self.entryPath = entryPath
        self.pin = pin
        self.trustDomain = trustDomain
    }

    public var isSelfHostedTrustDomain: Bool {
        trustDomain?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "self-hosted"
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
    public var serverHostId: String?
    public var accountDeviceId: String?
    public var accountUserId: String?
    public var shareFingerprint: String?

    public init(
        id: UUID = UUID(),
        name: String,
        origin: String,
        lastOpenedAt: Date? = nil,
        relayV2: RelayV2Profile? = nil,
        serverHostId: String? = nil,
        accountDeviceId: String? = nil,
        accountUserId: String? = nil,
        shareFingerprint: String? = nil
    ) {
        self.id = id
        self.name = name
        self.origin = origin
        self.lastOpenedAt = lastOpenedAt
        self.relayV2 = relayV2
        self.serverHostId = serverHostId
        self.accountDeviceId = accountDeviceId
        self.accountUserId = accountUserId
        self.shareFingerprint = shareFingerprint
    }

    public var isAccountCachedCredential: Bool {
        let hasDeviceId = accountDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasUserId = accountUserId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        return hasDeviceId || hasUserId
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
        if !v2.isSelfHostedTrustDomain, let parsedRelay, Self.isOfficialRelayHost(parsedRelay.host) {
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

    public func matchesLogicalIdentity(_ other: HostProfile) -> Bool {
        guard let otherV2 = other.relayV2 else {
            return relayV2 == nil && origin == other.origin
        }
        guard let currentV2 = relayV2 else { return false }
        guard origin == other.origin, currentV2.hostId == otherV2.hostId else {
            return false
        }
        if isUnpinnedOfficialRelayV2 && other.isUnpinnedOfficialRelayV2 {
            return true
        }
        return currentV2.relayUrl == otherV2.relayUrl && currentV2.pin == otherV2.pin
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
        if profile.isSelfHostedTrustDomain {
            return false
        }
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

    private static func pickMergedWinner(
        _ candidates: [HostProfile],
        hasToken: (UUID) -> Bool
    ) -> HostProfile {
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
        if merged.serverHostId == nil,
           let candidateServerHostId = candidates.compactMap(\.serverHostId).first {
            merged.serverHostId = candidateServerHostId
        }
        if merged.accountDeviceId == nil,
           let candidateDeviceId = candidates.compactMap(\.accountDeviceId).first {
            merged.accountDeviceId = candidateDeviceId
        }
        if merged.accountUserId == nil,
           let candidateUserId = candidates.compactMap(\.accountUserId).first {
            merged.accountUserId = candidateUserId
        }
        if merged.shareFingerprint == nil,
           let candidateFingerprint = candidates.compactMap(\.shareFingerprint).first {
            merged.shareFingerprint = candidateFingerprint
        }
        return merged
    }

    /// Losslessly deduplicates official profiles ONLY when they share the exact same key (or
    /// when an entry has no token alongside a tokenized entry). Distinct non-empty keys for the
    /// same official `hostId` are NEVER dropped or returned in `removedIds`.
    public static func deduplicateOfficialProfiles(
        _ profiles: [HostProfile],
        tokenFor: (UUID) -> String?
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

        let hasNonEmptyToken: (UUID) -> Bool = { id in
            guard let tok = tokenFor(id) else { return false }
            return !tok.isEmpty
        }

        var dropIndices = Set<Int>()
        for (_, indices) in groupIndices where indices.count > 1 {
            var tokenOrder: [String] = []
            var byToken: [String: [Int]] = [:]
            var emptyTokenIndices: [Int] = []

            for idx in indices {
                if let tok = tokenFor(result[idx].id), !tok.isEmpty {
                    if byToken[tok] == nil {
                        tokenOrder.append(tok)
                    }
                    byToken[tok, default: []].append(idx)
                } else {
                    emptyTokenIndices.append(idx)
                }
            }

            if tokenOrder.isEmpty {
                let merged = pickMergedWinner(emptyTokenIndices.map { result[$0] }, hasToken: hasNonEmptyToken)
                let keepIndex = emptyTokenIndices.first { result[$0].id == merged.id } ?? emptyTokenIndices[0]
                result[keepIndex] = merged
                for idx in emptyTokenIndices where idx != keepIndex {
                    dropIndices.insert(idx)
                    allRemovedIds.append(result[idx].id)
                }
                continue
            }

            var attachedEmpty = false
            for tok in tokenOrder {
                guard let sameKeyIndices = byToken[tok] else { continue }
                let combined: [Int]
                if !attachedEmpty && !emptyTokenIndices.isEmpty {
                    attachedEmpty = true
                    combined = sameKeyIndices + emptyTokenIndices
                } else {
                    combined = sameKeyIndices
                }
                guard combined.count > 1 else { continue }
                let merged = pickMergedWinner(combined.map { result[$0] }, hasToken: hasNonEmptyToken)
                let keepIndex = combined.first { result[$0].id == merged.id } ?? combined[0]
                result[keepIndex] = merged
                for idx in combined where idx != keepIndex {
                    dropIndices.insert(idx)
                    allRemovedIds.append(result[idx].id)
                }
            }
        }

        if dropIndices.isEmpty {
            return (result, [])
        }
        let filtered = result.enumerated().compactMap { dropIndices.contains($0.offset) ? nil : $0.element }
        return (filtered, allRemovedIds)
    }

    /// Collapses official entries sharing `(origin, hostId)` into one logical card for UI display
    /// without deleting distinct-key records or their Keychain tokens from storage.
    public static func foldOfficialProfilesForDisplay(
        _ profiles: [HostProfile],
        tokenFor: (UUID) -> String? = { _ in nil }
    ) -> [HostProfile] {
        struct OfficialGroupKey: Hashable {
            let origin: String
            let hostId: String
        }

        var result = deduplicateOfficialProfiles(profiles, tokenFor: tokenFor).profiles
        var groupIndices: [OfficialGroupKey: [Int]] = [:]
        for (idx, profile) in result.enumerated() {
            if profile.isUnpinnedOfficialRelayV2, let v2 = profile.relayV2 {
                let key = OfficialGroupKey(origin: profile.origin, hostId: v2.hostId)
                groupIndices[key, default: []].append(idx)
            }
        }

        let hasNonEmptyToken: (UUID) -> Bool = { id in
            guard let tok = tokenFor(id) else { return false }
            return !tok.isEmpty
        }

        var dropIndices = Set<Int>()
        for (_, indices) in groupIndices where indices.count > 1 {
            let merged = pickMergedWinner(indices.map { result[$0] }, hasToken: hasNonEmptyToken)
            let keepIndex = indices.first { result[$0].id == merged.id } ?? indices[0]
            result[keepIndex] = merged
            for idx in indices where idx != keepIndex {
                dropIndices.insert(idx)
            }
        }

        if dropIndices.isEmpty {
            return result
        }
        return result.enumerated().compactMap { dropIndices.contains($0.offset) ? nil : $0.element }
    }

    /// Returns all profile IDs sharing the same logical host identity as `targetId` for folded
    /// official cards so deleting a folded card deletes the entire underlying group without
    /// resurrecting historical duplicates. Self-hosted/direct profiles are never folded and remain
    /// isolated per profile ID so deleting one key entry cannot destroy a preserved backup key.
    public static func idsMatchingLogicalIdentity(in profiles: [HostProfile], targetId: UUID) -> [UUID] {
        guard let target = profiles.first(where: { $0.id == targetId }) else {
            return [targetId]
        }
        guard target.isUnpinnedOfficialRelayV2 else {
            return [targetId]
        }
        var seen = Set<UUID>()
        var ids: [UUID] = []
        if seen.insert(targetId).inserted {
            ids.append(targetId)
        }
        for profile in profiles where target.matchesLogicalIdentity(profile) {
            if seen.insert(profile.id).inserted {
                ids.append(profile.id)
            }
        }
        return ids
    }

    /// Removes all credentials automatically cached through account sign-in while preserving
    /// manually scanned or manually added local hosts untouched.
    public static func removingAccountCachedCredentials(
        from profiles: [HostProfile]
    ) -> (kept: [HostProfile], removedIds: [UUID]) {
        var kept: [HostProfile] = []
        var removedIds: [UUID] = []
        for profile in profiles {
            if profile.isAccountCachedCredential {
                removedIds.append(profile.id)
            } else {
                kept.append(profile)
            }
        }
        return (kept, removedIds)
    }

    /// Removes account-cached credentials that belong to a different account (or legacy
    /// unattributed account caches) when switching accounts, while preserving both the new
    /// account's hosts and manually scanned local hosts.
    public static func removingAccountCachedCredentials(
        from profiles: [HostProfile],
        excludingUserId currentUserId: String
    ) -> (kept: [HostProfile], removedIds: [UUID]) {
        let normalizedCurrent = currentUserId.trimmingCharacters(in: .whitespacesAndNewlines)
        var kept: [HostProfile] = []
        var removedIds: [UUID] = []
        for profile in profiles {
            guard profile.isAccountCachedCredential else {
                kept.append(profile)
                continue
            }
            let owner = profile.accountUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let owner, !owner.isEmpty, owner == normalizedCurrent {
                kept.append(profile)
            } else {
                removedIds.append(profile.id)
            }
        }
        return (kept, removedIds)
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
