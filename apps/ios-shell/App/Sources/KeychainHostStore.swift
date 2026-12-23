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
            return "Keychain error (\(status))."
        case .encodingFailure:
            return "Failed to encode credential."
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
        return sortProfiles(loadProfilesLocked())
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
        if let index = profiles.firstIndex(where: { $0.matches(link) }) {
            var updated = profiles[index].updating(with: link)
            if let trimmedName, !trimmedName.isEmpty {
                updated.name = clampedName
            }
            profiles[index] = updated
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
        return savedProfile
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
        try await WKWebsiteDataStore.remove(forIdentifier: id)
        try clearToken(for: id)
        try removeProfileMetadata(id: id)
    }

    private func removeProfileMetadata(id: UUID) throws {
        lock.lock()
        defer { lock.unlock() }
        var profiles = loadProfilesLocked()
        profiles.removeAll { $0.id == id }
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
