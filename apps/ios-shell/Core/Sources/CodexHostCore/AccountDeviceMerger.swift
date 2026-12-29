import Foundation

public enum AccountDeviceUnavailableReason: Equatable, Sendable {
    case remoteAccessDisabled
    case missingHostPublicKey
    case missingEndpoint
}

public enum AccountDeviceConnectionAction: Equatable, Sendable {
    /// Local cached credentials are present and usable; connect directly without knocking.
    case directConnect(HostProfile)
    /// Tap to mint a 60s connect-ticket and knock the computer directly (Relay v2 or LAN/Tailscale).
    case directKnock(existingProfile: HostProfile?)
    /// Computer has no valid local credentials and lacks remote access, hostPublicKey, or endpoint.
    case unavailable(AccountDeviceUnavailableReason)
}

public struct MergedAccountDevice: Identifiable, Equatable, Sendable {
    public var id: String { device.deviceId }

    public let device: AccountDevice
    public let localProfile: HostProfile?
    public let action: AccountDeviceConnectionAction

    public init(
        device: AccountDevice,
        localProfile: HostProfile?,
        action: AccountDeviceConnectionAction
    ) {
        self.device = device
        self.localProfile = localProfile
        self.action = action
    }

    public var isPairedLocally: Bool {
        localProfile != nil
    }

    public var displayName: String {
        if let localProfile,
           !localProfile.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !HostProfile.isDefaultRelayV2DisplayName(localProfile.name) {
            return localProfile.name
        }
        return device.name
    }
}

public struct MergedHostCatalog: Equatable, Sendable {
    public let accountDevices: [MergedAccountDevice]
    public let localOnlyHosts: [HostProfile]

    public init(
        accountDevices: [MergedAccountDevice],
        localOnlyHosts: [HostProfile]
    ) {
        self.accountDevices = accountDevices
        self.localOnlyHosts = localOnlyHosts
    }

    public var isEmpty: Bool {
        accountDevices.isEmpty && localOnlyHosts.isEmpty
    }
}

public enum AccountDeviceMerger {
    public static func merge(
        devices: [AccountDevice],
        localHosts: [HostProfile],
        currentMobileDeviceId: String?,
        currentUserId: String? = nil,
        tokenFor: (UUID) -> String?
    ) -> MergedHostCatalog {
        let computerDevices = devices.filter { device in
            if let currentMobileDeviceId, device.deviceId == currentMobileDeviceId {
                return false
            }
            return !device.isMobilePlatform
        }

        // Deduplicate directory entries by deviceId, preferring newer lastSeenAt.
        var byDeviceId: [String: AccountDevice] = [:]
        for device in computerDevices {
            if let existing = byDeviceId[device.deviceId] {
                if device.lastSeenAt > existing.lastSeenAt {
                    byDeviceId[device.deviceId] = device
                }
            } else {
                byDeviceId[device.deviceId] = device
            }
        }
        let uniqueDevices = Array(byDeviceId.values)

        let normalizedUserId = currentUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let eligibleLocalHosts = localHosts.filter { host in
            guard let normalizedUserId, !normalizedUserId.isEmpty,
                  let owner = host.accountUserId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !owner.isEmpty else {
                return true
            }
            return owner == normalizedUserId
        }

        var matchedHostIds = Set<UUID>()
        var deviceToProfile: [String: HostProfile] = [:]

        // Pass 1: Match by explicit accountDeviceId first.
        for device in uniqueDevices {
            if let match = bestMatchingProfile(
                in: eligibleLocalHosts.filter { !matchedHostIds.contains($0.id) && $0.accountDeviceId == device.deviceId },
                tokenFor: tokenFor
            ) {
                deviceToProfile[device.deviceId] = match
                matchedHostIds.insert(match.id)
            }
        }

        // Pass 2: Fallback match by relayV2.hostId == device.relayHostId.
        for device in uniqueDevices where deviceToProfile[device.deviceId] == nil {
            guard let relayHostId = device.relayHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !relayHostId.isEmpty else {
                continue
            }
            if let match = bestMatchingProfile(
                in: eligibleLocalHosts.filter {
                    !matchedHostIds.contains($0.id)
                        && $0.relayV2?.hostId.caseInsensitiveCompare(relayHostId) == .orderedSame
                },
                tokenFor: tokenFor
            ) {
                deviceToProfile[device.deviceId] = match
                matchedHostIds.insert(match.id)
            }
        }

        var accountItems: [MergedAccountDevice] = []
        accountItems.reserveCapacity(uniqueDevices.count)

        for device in uniqueDevices {
            let local = deviceToProfile[device.deviceId]
            let action = resolveAction(device: device, localProfile: local, tokenFor: tokenFor)
            accountItems.append(
                MergedAccountDevice(device: device, localProfile: local, action: action)
            )
        }

        accountItems.sort { lhs, rhs in
            switch (lhs.localProfile?.lastOpenedAt, rhs.localProfile?.lastOpenedAt) {
            case (let l?, let r?):
                if l != r { return l > r }
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            case (nil, nil):
                break
            }
            if lhs.isPairedLocally != rhs.isPairedLocally {
                return lhs.isPairedLocally && !rhs.isPairedLocally
            }
            let lhsAvailable = !isUnavailable(lhs.action)
            let rhsAvailable = !isUnavailable(rhs.action)
            if lhsAvailable != rhsAvailable {
                return lhsAvailable && !rhsAvailable
            }
            if lhs.device.lastSeenAt != rhs.device.lastSeenAt {
                return lhs.device.lastSeenAt > rhs.device.lastSeenAt
            }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }

        let localOnly = localHosts.filter { !matchedHostIds.contains($0.id) }
        return MergedHostCatalog(
            accountDevices: accountItems,
            localOnlyHosts: localOnly
        )
    }

    private static func isUnavailable(_ action: AccountDeviceConnectionAction) -> Bool {
        if case .unavailable = action { return true }
        return false
    }

    private static func bestMatchingProfile(
        in candidates: [HostProfile],
        tokenFor: (UUID) -> String?
    ) -> HostProfile? {
        candidates.max { lhs, rhs in
            let lhsHasToken = !(tokenFor(lhs.id)?.isEmpty ?? true)
            let rhsHasToken = !(tokenFor(rhs.id)?.isEmpty ?? true)
            if lhsHasToken != rhsHasToken {
                return !lhsHasToken && rhsHasToken
            }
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
            return false
        }
    }

    private static func resolveAction(
        device: AccountDevice,
        localProfile: HostProfile?,
        tokenFor: (UUID) -> String?
    ) -> AccountDeviceConnectionAction {
        let localToken = localProfile.flatMap { tokenFor($0.id) }
        let hasValidLocalToken = !(localToken?.isEmpty ?? true)
        let canKnock = device.shareable && device.hasValidHostPublicKey && device.endpointKind != .unavailable

        if let localProfile, hasValidLocalToken {
            let remoteFp = device.normalizedShareFingerprint
            let localFp = localProfile.shareFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveLocalFp: String?
            if let localFp, !localFp.isEmpty {
                effectiveLocalFp = localFp
            } else if let localToken {
                effectiveLocalFp = AccountShareFingerprint.compute(
                    origin: localProfile.origin,
                    token: localToken
                )
            } else {
                effectiveLocalFp = nil
            }

            let fingerprintChanged: Bool
            if let remoteFp, let effectiveLocalFp {
                fingerprintChanged = remoteFp != effectiveLocalFp
            } else {
                fingerprintChanged = false
            }

            if !fingerprintChanged {
                return .directConnect(localProfile)
            }
            if canKnock {
                // Only overwrite in place when the existing profile is account-managed;
                // never convert a manually scanned local host into an account-managed cache.
                let reusableAccountProfile = localProfile.isAccountCachedCredential ? localProfile : nil
                return .directKnock(existingProfile: reusableAccountProfile)
            }
            return .directConnect(localProfile)
        }

        if !device.shareable {
            return .unavailable(.remoteAccessDisabled)
        }
        guard device.hasValidHostPublicKey else {
            return .unavailable(.missingHostPublicKey)
        }
        guard device.endpointKind != .unavailable else {
            return .unavailable(.missingEndpoint)
        }
        let reusableAccountProfile = (localProfile?.isAccountCachedCredential == true) ? localProfile : nil
        return .directKnock(existingProfile: reusableAccountProfile)
    }
}
