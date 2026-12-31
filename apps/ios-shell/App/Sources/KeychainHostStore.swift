import CodexHostCore
import Foundation
import Security
import WebKit

public enum KeychainHostStoreError: Error, LocalizedError {
    case keychainFailure(OSStatus)
    case encodingFailure

    public var errorDescription: String? {
        switch self {
        case .keychainFailure(let status):
            return L10n.Keychain.failure(status)
        case .encodingFailure:
            return L10n.Keychain.encodingFailure
        }
    }
}

public enum RelayV2PairingPlan: Sendable {
    case saveImmediately(HostProfile)
    case stageUntilVerified(
        existingProfile: HostProfile,
        relayV2: RelayV2Profile,
        token: String,
        explicitCustomName: String?
    )
    case saveWithDeferredCleanup(
        newProfile: HostProfile,
        supersededProfileIds: [UUID]
    )
}

public final class KeychainHostStore: @unchecked Sendable {
    private static let keychainService = "ai.bytepioneer.codexhost.ios.host-tokens"

    private let lock = NSLock()
    private let fileURL: URL
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(directoryURL: URL? = nil) {
        let baseDir: URL
        if let directoryURL {
            baseDir = directoryURL
        } else {
            let appSupport = FileManager.default.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            ).first ?? FileManager.default.temporaryDirectory
            baseDir = appSupport.appendingPathComponent("CodexHost", isDirectory: true)
        }
        self.fileURL = baseDir.appendingPathComponent("hosts.json")

        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        self.encoder = encoder

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        self.decoder = decoder
    }

    public func list() -> [HostProfile] {
        lock.lock()
        defer { lock.unlock() }
        let folded = HostProfile.foldOfficialProfilesForDisplay(loadProfilesLocked()) { id in
            token(for: id)
        }
        return sortProfiles(folded)
    }

    public func get(id: UUID) -> HostProfile? {
        lock.lock()
        defer { lock.unlock() }
        return loadProfilesLocked().first { $0.id == id }
    }

    public func token(for id: UUID) -> String? {
        var query = tokenQuery(for: id)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    public func prepareOrUpsertRelayV2(
        from link: PairingLink,
        customName: String? = nil,
        isUserEditedName: Bool = false
    ) throws -> RelayV2PairingPlan {
        guard let linkV2 = link.relayV2 else {
            return .saveImmediately(try upsert(from: link, customName: customName, isUserEditedName: isUserEditedName))
        }

        lock.lock()
        let profiles = loadProfilesLocked()
        let matching = profiles.filter { $0.matches(link) }
        let hasSameKeyMatch = matching.contains { token(for: $0.id) == link.token }
        let hasAnyDifferentNonEmptyKey = matching.contains {
            if let existingTok = token(for: $0.id), !existingTok.isEmpty {
                return existingTok != link.token
            }
            return false
        }
        let winner = matching.isEmpty
            ? nil
            : HostProfile.foldOfficialProfilesForDisplay(matching, tokenFor: { self.token(for: $0) }).first
        lock.unlock()

        if matching.isEmpty || hasSameKeyMatch || !hasAnyDifferentNonEmptyKey {
            let saved = try upsert(from: link, customName: customName, isUserEditedName: isUserEditedName)
            return .saveImmediately(saved)
        }

        guard let existingWinner = winner else {
            let saved = try upsert(from: link, customName: customName, isUserEditedName: isUserEditedName)
            return .saveImmediately(saved)
        }

        let trimmedName = customName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitName: String? = (isUserEditedName && trimmedName?.isEmpty == false)
            ? String(trimmedName!.prefix(PairingLink.maxHostNameLength))
            : nil

        if HostProfile.isUnpinnedOfficialRelayV2(entryOrigin: link.origin, profile: linkV2) {
            // Official app.chost.dev always supports attemptId-bound notifySessionReady:
            // stage candidate in memory until E2EE handshake succeeds.
            return .stageUntilVerified(
                existingProfile: existingWinner,
                relayV2: linkV2,
                token: link.token,
                explicitCustomName: explicitName
            )
        }

        // Self-hosted relay may run an older Shell without notifySessionReady:
        // persist the newly scanned credential non-destructively while keeping existing keys intact,
        // and clean up superseded records only if a newer Shell confirms E2EE ready with attemptId.
        let resolvedName: String
        if let explicitName {
            resolvedName = explicitName
        } else if let trimmedName, !trimmedName.isEmpty {
            resolvedName = String(trimmedName.prefix(PairingLink.maxHostNameLength))
        } else if !existingWinner.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedName = existingWinner.name
        } else {
            resolvedName = String(link.defaultDisplayName.prefix(PairingLink.maxHostNameLength))
        }

        let created = HostProfile(
            id: UUID(),
            name: resolvedName,
            origin: link.origin.address,
            lastOpenedAt: Date(),
            relayV2: linkV2
        )
        let supersededIds = matching.map(\.id)

        lock.lock()
        do {
            var currentProfiles = loadProfilesLocked()
            currentProfiles.append(created)
            try saveTokenLocked(link.token, for: created.id)
            try persistProfilesLocked(currentProfiles)
            lock.unlock()
        } catch {
            lock.unlock()
            throw error
        }

        return .saveWithDeferredCleanup(
            newProfile: created,
            supersededProfileIds: supersededIds
        )
    }

    public func upsert(
        from link: PairingLink,
        customName: String? = nil,
        isUserEditedName: Bool = false
    ) throws -> HostProfile {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        let trimmedName = customName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedName = (trimmedName?.isEmpty == false ? trimmedName! : link.defaultDisplayName)
        let clampedName = String(resolvedName.prefix(PairingLink.maxHostNameLength))

        let savedProfile: HostProfile
        var redundantSameKeyIds: [UUID] = []
        let matchingIndices = profiles.indices.filter { profiles[$0].matches(link) }
        if !matchingIndices.isEmpty {
            let sameKeyIndices = matchingIndices.filter { token(for: profiles[$0].id) == link.token }
            let candidateIndices = sameKeyIndices.isEmpty ? matchingIndices : sameKeyIndices
            let bestIndex = candidateIndices.max { lhsIdx, rhsIdx in
                let lhs = profiles[lhsIdx]
                let rhs = profiles[rhsIdx]
                let lhsToken = token(for: lhs.id) != nil
                let rhsToken = token(for: rhs.id) != nil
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
                let lhsDefault = HostProfile.isDefaultRelayV2DisplayName(lhs.name)
                let rhsDefault = HostProfile.isDefaultRelayV2DisplayName(rhs.name)
                if lhsDefault != rhsDefault { return lhsDefault && !rhsDefault }
                return false
            }!
            var updated = profiles[bestIndex].updating(with: link)
            updated.lastOpenedAt = matchingIndices.compactMap { profiles[$0].lastOpenedAt }.max()
            let existingIsCustom = !HostProfile.isDefaultRelayV2DisplayName(updated.name)
            if isUserEditedName, let trimmedName, !trimmedName.isEmpty {
                updated.name = clampedName
            } else if !existingIsCustom {
                if let customIdx = matchingIndices.first(where: { !HostProfile.isDefaultRelayV2DisplayName(profiles[$0].name) }) {
                    updated.name = profiles[customIdx].name
                } else if let trimmedName, !trimmedName.isEmpty {
                    updated.name = clampedName
                }
            }
            profiles[bestIndex] = updated

            // Only remove duplicates sharing the same key (or empty/nil key); never destroy distinct keys.
            let removableIndices = matchingIndices.filter { idx in
                guard idx != bestIndex else { return false }
                let tok = token(for: profiles[idx].id)
                return tok == nil || tok?.isEmpty == true || tok == link.token
            }
            redundantSameKeyIds = removableIndices.map { profiles[$0].id }
            let removeSet = Set(removableIndices)
            profiles = profiles.enumerated().compactMap { removeSet.contains($0.offset) ? nil : $0.element }
            savedProfile = updated
        } else {
            let created = HostProfile(
                id: UUID(),
                name: clampedName,
                origin: link.origin.address,
                lastOpenedAt: nil,
                relayV2: link.relayV2
            )
            profiles.append(created)
            savedProfile = created
        }

        try saveTokenLocked(link.token, for: savedProfile.id)
        try persistProfilesLocked(profiles)
        for dupId in redundantSameKeyIds {
            try? clearToken(for: dupId)
        }
        return savedProfile
    }

    /// Saves or updates a `HostProfile` obtained from same-account direct connect.
    /// Only matches existing account-managed profiles so manually scanned local hosts are never
    /// converted into account-cached credentials or removed on sign-out.
    @discardableResult
    public func upsertFromAccountPairing(
        payload: PairPeerSharePayload,
        accountDeviceId: String,
        accountUserId: String? = nil,
        shareFingerprint: String? = nil,
        fallbackRelayPin: String? = nil,
        existingProfileId: UUID? = nil,
        now: Date = Date()
    ) throws -> HostProfile {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        let normalizedOrigin = Origin.parse(payload.origin.trimmingCharacters(in: .whitespacesAndNewlines))?.address
        let normalizedUserId = accountUserId?.trimmingCharacters(in: .whitespacesAndNewlines)

        let belongsToSameAccount: (HostProfile) -> Bool = { profile in
            guard profile.isAccountCachedCredential else { return false }
            guard let normalizedUserId, !normalizedUserId.isEmpty,
                  let owner = profile.accountUserId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !owner.isEmpty else {
                return true
            }
            return owner == normalizedUserId
        }

        let matchedIndex: Int? = {
            if let existingProfileId,
               let idx = profiles.firstIndex(where: { $0.id == existingProfileId && belongsToSameAccount($0) }) {
                return idx
            }
            if let idx = profiles.firstIndex(where: { $0.accountDeviceId == accountDeviceId && belongsToSameAccount($0) }) {
                return idx
            }
            if let payloadHostId = payload.relayV2?.hostId.trimmingCharacters(in: .whitespacesAndNewlines),
               !payloadHostId.isEmpty,
               let idx = profiles.firstIndex(where: {
                   belongsToSameAccount($0) && $0.relayV2?.hostId == payloadHostId
               }) {
                return idx
            }
            if payload.relayV2 == nil, let normalizedOrigin,
               let idx = profiles.firstIndex(where: {
                   belongsToSameAccount($0)
                       && $0.relayV2 == nil
                       && $0.origin == normalizedOrigin
               }) {
                return idx
            }
            return nil
        }()

        let existing = matchedIndex.map { profiles[$0] }
        let (converted, token) = try payload.toHostProfile(
            existing: existing,
            accountDeviceId: accountDeviceId,
            accountUserId: accountUserId,
            shareFingerprint: shareFingerprint,
            fallbackRelayPin: fallbackRelayPin,
            now: now
        )

        if let matchedIndex {
            profiles[matchedIndex] = converted
        } else {
            profiles.append(converted)
        }

        try saveTokenLocked(token, for: converted.id)
        try persistProfilesLocked(profiles)
        return converted
    }

    /// Clears all credentials automatically cached by an account sign-in (or belonging to other
    /// accounts when `excludingUserId` is set), preserving manually scanned local hosts intact.
    @discardableResult
    public func clearAccountCachedHosts(excludingUserId: String? = nil) async -> [UUID] {
        let removedIds: [UUID] = {
            lock.lock()
            defer { lock.unlock() }
            let profiles = loadProfilesLocked()
            if let excludingUserId {
                return HostProfile.removingAccountCachedCredentials(
                    from: profiles,
                    excludingUserId: excludingUserId
                ).removedIds
            }
            return HostProfile.removingAccountCachedCredentials(from: profiles).removedIds
        }()
        guard !removedIds.isEmpty else { return [] }

        for targetId in removedIds {
            try? clearToken(for: targetId)
            await Self.clearWebsiteDataStore(forIdentifier: targetId)
        }
        try? removeProfileMetadata(ids: Set(removedIds))
        return removedIds
    }

    @discardableResult
    public func commitVerifiedRelayV2Pairing(
        targetProfileId: UUID,
        relayV2: RelayV2Profile,
        token newToken: String,
        explicitCustomName: String? = nil
    ) throws -> HostProfile? {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        guard let index = profiles.firstIndex(where: { $0.id == targetProfileId }) else {
            return nil
        }
        var updated = profiles[index]
        updated.relayV2 = relayV2
        updated.lastOpenedAt = Date()
        if let explicitCustomName {
            let clean = String(explicitCustomName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(PairingLink.maxHostNameLength))
            if !clean.isEmpty {
                updated.name = clean
            }
        }
        profiles[index] = updated

        let supersededIds: [UUID]
        if updated.isUnpinnedOfficialRelayV2 {
            supersededIds = profiles
                .filter { $0.id != targetProfileId && updated.matchesLogicalIdentity($0) }
                .map(\.id)
            let removeSet = Set(supersededIds)
            profiles.removeAll { removeSet.contains($0.id) }
        } else {
            supersededIds = []
        }

        try saveTokenLocked(newToken, for: targetProfileId)
        try persistProfilesLocked(profiles)
        for dupId in supersededIds {
            try? clearToken(for: dupId)
        }
        return updated
    }

    public func pruneVerifiedOfficialDuplicates(id: UUID, hostId: String) throws {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        guard let target = profiles.first(where: { $0.id == id }),
              target.isUnpinnedOfficialRelayV2,
              target.relayV2?.hostId == hostId else {
            return
        }
        let redundantIds = profiles
            .filter { $0.id != id && target.matchesLogicalIdentity($0) }
            .map(\.id)
        guard !redundantIds.isEmpty else { return }
        let removeSet = Set(redundantIds)
        profiles.removeAll { removeSet.contains($0.id) }
        try persistProfilesLocked(profiles)
        for dupId in redundantIds {
            try? clearToken(for: dupId)
        }
    }

    public func pruneSupersededProfiles(keepProfileId: UUID, supersededIds: [UUID]) async throws {
        let targets: [UUID] = {
            lock.lock()
            defer { lock.unlock() }
            let profiles = loadProfilesLocked()
            guard profiles.contains(where: { $0.id == keepProfileId }) else {
                return []
            }
            let existingIds = Set(profiles.map(\.id))
            var seen = Set<UUID>()
            return supersededIds.filter { id in
                id != keepProfileId && existingIds.contains(id) && seen.insert(id).inserted
            }
        }()
        guard !targets.isEmpty else { return }
        for targetId in targets {
            try? clearToken(for: targetId)
            await Self.clearWebsiteDataStore(forIdentifier: targetId)
        }
        try removeProfileMetadata(ids: Set(targets))
    }

    @discardableResult
    public func updateServerHostId(id: UUID, serverHostId: String) throws -> HostProfile? {
        let clean = serverHostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }

        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        guard let index = profiles.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        if profiles[index].serverHostId == clean {
            return profiles[index]
        }
        profiles[index].serverHostId = clean
        try persistProfilesLocked(profiles)
        return profiles[index]
    }

    public func profilesForDeletion(id: UUID) -> [(profile: HostProfile, token: String?)] {
        lock.lock()
        defer { lock.unlock() }
        let profiles = loadProfilesLocked()
        let ids = Set(HostProfile.idsMatchingLogicalIdentity(in: profiles, targetId: id))
        return profiles
            .filter { ids.contains($0.id) }
            .map { ($0, token(for: $0.id)) }
    }

    public func accountCachedProfilesForCleanup(
        excludingUserId: String? = nil
    ) -> [(profile: HostProfile, token: String?)] {
        lock.lock()
        defer { lock.unlock() }
        let profiles = loadProfilesLocked()
        let removedIds: Set<UUID>
        if let excludingUserId {
            removedIds = Set(
                HostProfile.removingAccountCachedCredentials(
                    from: profiles,
                    excludingUserId: excludingUserId
                ).removedIds
            )
        } else {
            removedIds = Set(HostProfile.removingAccountCachedCredentials(from: profiles).removedIds)
        }
        return profiles
            .filter { removedIds.contains($0.id) }
            .map { ($0, token(for: $0.id)) }
    }

    @discardableResult
    public func updateOfficialRelayHint(id: UUID, hostId: String, nextRelayUrl: String) throws -> HostProfile? {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        guard let index = profiles.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        var profile = profiles[index]
        guard profile.isUnpinnedOfficialRelayV2,
              let currentV2 = profile.relayV2,
              currentV2.hostId == hostId else {
            return nil
        }
        if currentV2.relayUrl == nextRelayUrl {
            return profile
        }
        profile.relayV2 = RelayV2Profile(
            relayUrl: nextRelayUrl,
            hostId: currentV2.hostId,
            entryPath: currentV2.entryPath,
            pin: nil
        )
        profiles[index] = profile
        try persistProfilesLocked(profiles)
        return profile
    }

    @discardableResult
    public func rename(id: UUID, name: String) throws -> HostProfile? {
        let clean = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(PairingLink.maxHostNameLength))
        guard !clean.isEmpty else { return nil }

        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        guard let index = profiles.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        let matchingIds = Set(HostProfile.idsMatchingLogicalIdentity(in: profiles, targetId: id))
        for i in profiles.indices where matchingIds.contains(profiles[i].id) {
            profiles[i].name = clean
        }
        let updated = profiles[index]
        try persistProfilesLocked(profiles)
        return updated
    }

    public func markOpened(id: UUID, at date: Date = Date()) throws {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        guard let index = profiles.firstIndex(where: { $0.id == id }) else {
            return
        }
        profiles[index].lastOpenedAt = date
        try persistProfilesLocked(profiles)
    }

    private func tokenQuery(for id: UUID) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: id.uuidString,
        ]
    }

    public func clearToken(for id: UUID) throws {
        let status = SecItemDelete(tokenQuery(for: id) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainHostStoreError.keychainFailure(status)
        }
    }

    public func delete(id: UUID) async throws {
        let targetIds = deletionIds(for: id)
        for targetId in targetIds {
            try clearToken(for: targetId)
        }
        try removeProfileMetadata(ids: Set(targetIds))
        for targetId in targetIds {
            await Self.clearWebsiteDataStore(forIdentifier: targetId)
        }
    }

    @MainActor
    private static func clearWebsiteDataStore(forIdentifier id: UUID) async {
        let existingIdentifiers = await WKWebsiteDataStore.allDataStoreIdentifiers
        guard existingIdentifiers.contains(id) else {
            return
        }
        do {
            try await WKWebsiteDataStore.remove(forIdentifier: id)
        } catch {
            let dataStore = WKWebsiteDataStore(forIdentifier: id)
            await dataStore.removeData(
                ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
                modifiedSince: .distantPast
            )
            try? await WKWebsiteDataStore.remove(forIdentifier: id)
        }
    }

    private func deletionIds(for id: UUID) -> [UUID] {
        lock.lock()
        defer { lock.unlock() }
        return HostProfile.idsMatchingLogicalIdentity(in: loadProfilesLocked(), targetId: id)
    }

    private func removeProfileMetadata(ids: Set<UUID>) throws {
        lock.lock()
        defer { lock.unlock() }
        var profiles = loadProfilesLocked()
        profiles.removeAll { ids.contains($0.id) }
        try persistProfilesLocked(profiles)
    }

    private func saveTokenLocked(_ token: String, for id: UUID) throws {
        guard let data = token.data(using: .utf8) else {
            throw KeychainHostStoreError.encodingFailure
        }
        var query = tokenQuery(for: id)
        let update = [kSecValueData as String: data]
        let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw KeychainHostStoreError.keychainFailure(updateStatus)
        }

        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw KeychainHostStoreError.keychainFailure(status)
        }
    }

    private func loadProfilesLocked() -> [HostProfile] {
        guard let data = try? Data(contentsOf: fileURL) else {
            return []
        }
        return (try? decoder.decode([HostProfile].self, from: data)) ?? []
    }

    private func persistProfilesLocked(_ profiles: [HostProfile]) throws {
        let dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let data = try encoder.encode(profiles)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])

        var excludedURL = fileURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? excludedURL.setResourceValues(values)
    }

    private func sortProfiles(_ profiles: [HostProfile]) -> [HostProfile] {
        profiles.sorted { lhs, rhs in
            switch (lhs.lastOpenedAt, rhs.lastOpenedAt) {
            case (let l?, let r?):
                if l != r { return l > r }
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            case (nil, nil):
                break
            }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }
}
