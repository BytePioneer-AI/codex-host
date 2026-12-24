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
        let deduped = HostProfile.deduplicateOfficialProfiles(loadProfilesLocked()) { id in
            token(for: id) != nil
        }.profiles
        return sortProfiles(deduped)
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

    public func upsert(from link: PairingLink, customName: String? = nil) throws -> HostProfile {
        lock.lock()
        defer { lock.unlock() }

        var profiles = loadProfilesLocked()
        let trimmedName = customName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedName = (trimmedName?.isEmpty == false ? trimmedName! : link.defaultDisplayName)
        let clampedName = String(resolvedName.prefix(PairingLink.maxHostNameLength))

        let savedProfile: HostProfile
        var redundantDuplicateIds: [UUID] = []
        let matchingIndices = profiles.indices.filter { profiles[$0].matches(link) }
        if !matchingIndices.isEmpty {
            let bestIndex = matchingIndices.max { lhsIdx, rhsIdx in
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
            if let trimmedName, !trimmedName.isEmpty {
                updated.name = clampedName
            } else if HostProfile.isDefaultRelayV2DisplayName(updated.name),
                      let customIdx = matchingIndices.first(where: { !HostProfile.isDefaultRelayV2DisplayName(profiles[$0].name) }) {
                updated.name = profiles[customIdx].name
            }
            profiles[bestIndex] = updated
            redundantDuplicateIds = matchingIndices.filter { $0 != bestIndex }.map { profiles[$0].id }
            let removeSet = Set(matchingIndices.filter { $0 != bestIndex })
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
        for dupId in redundantDuplicateIds {
            try? clearToken(for: dupId)
        }
        return savedProfile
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
        profiles[index].name = clean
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
            try await WKWebsiteDataStore.remove(forIdentifier: targetId)
            try clearToken(for: targetId)
        }
        try removeProfileMetadata(ids: Set(targetIds))
    }

    private func deletionIds(for id: UUID) -> [UUID] {
        lock.lock()
        defer { lock.unlock() }
        let profiles = loadProfilesLocked()
        guard let target = profiles.first(where: { $0.id == id }),
              target.isUnpinnedOfficialRelayV2,
              let targetHostId = target.relayV2?.hostId else {
            return [id]
        }
        let grouped = profiles
            .filter {
                $0.isUnpinnedOfficialRelayV2 &&
                    $0.origin == target.origin &&
                    $0.relayV2?.hostId == targetHostId
            }
            .map(\.id)
        return grouped.contains(id) ? grouped : grouped + [id]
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
