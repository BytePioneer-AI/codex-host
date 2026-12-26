import CodexHostCore
import Foundation
import Security

public final class KeychainAccountStore: @unchecked Sendable {
    private static let keychainService = "ai.bytepioneer.codexhost.ios.account-session"
    private static let credentialsAccountKey = "credentials-v1"
    private static let mobileDeviceIdAccountKey = "mobile-device-id-v1"

    private let lock = NSLock()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init() {}

    public func loadCredentials() -> AccountCredentials? {
        lock.lock()
        defer { lock.unlock() }
        guard let data = readItemLocked(account: Self.credentialsAccountKey) else {
            return nil
        }
        return try? decoder.decode(AccountCredentials.self, from: data)
    }

    public func saveCredentials(_ credentials: AccountCredentials) throws {
        lock.lock()
        defer { lock.unlock() }
        let data: Data
        do {
            data = try encoder.encode(credentials)
        } catch {
            throw KeychainHostStoreError.encodingFailure
        }
        try writeItemLocked(data, account: Self.credentialsAccountKey)
    }

    public func clearCredentials() throws {
        lock.lock()
        defer { lock.unlock() }
        try deleteItemLocked(account: Self.credentialsAccountKey)
    }

    public func loadOrCreateMobileDeviceId() -> String {
        lock.lock()
        defer { lock.unlock() }
        if let data = readItemLocked(account: Self.mobileDeviceIdAccountKey),
           let existing = String(data: data, encoding: .utf8)?
               .trimmingCharacters(in: .whitespacesAndNewlines),
           !existing.isEmpty {
            return existing
        }
        let generated = "ios_\(UUID().uuidString.lowercased())"
        if let data = generated.data(using: .utf8) {
            try? writeItemLocked(data, account: Self.mobileDeviceIdAccountKey)
        }
        return generated
    }

    private func baseQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: account,
        ]
    }

    private func readItemLocked(account: String) -> Data? {
        var query = baseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        return data
    }

    private func writeItemLocked(_ data: Data, account: String) throws {
        var query = baseQuery(account: account)
        let update = [kSecValueData as String: data]
        let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        guard updateStatus == errSecItemNotFound else {
            throw KeychainHostStoreError.keychainFailure(updateStatus)
        }

        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(query as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw KeychainHostStoreError.keychainFailure(addStatus)
        }
    }

    private func deleteItemLocked(account: String) throws {
        let status = SecItemDelete(baseQuery(account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainHostStoreError.keychainFailure(status)
        }
    }
}
