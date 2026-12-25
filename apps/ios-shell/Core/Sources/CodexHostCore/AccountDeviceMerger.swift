import Foundation

public enum AccountDeviceConnectionAction: Equatable, Sendable {
    /// Local credentials are present and match the computer's current share fingerprint.
    case directConnect(HostProfile)
    /// Computer is online and shareable, and either unpaired or its share fingerprint changed.
    case autoPair(existingProfile: HostProfile?)
    /// Computer is online but has not enabled shareable remote access and has no valid local credentials.
    case notShareable
    /// Computer is offline and has no usable local pairing.
    case offlineUnpaired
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
    public let onlineDevices: [MergedAccountDevice]
    public let offlineDevices: [MergedAccountDevice]
    public let localOnlyHosts: [HostProfile]

    public init(
        onlineDevices: [MergedAccountDevice],
        offlineDevices: [MergedAccountDevice],
        localOnlyHosts: [HostProfile]
    ) {
        self.onlineDevices = onlineDevices
        self.offlineDevices = offlineDevices
        self.localOnlyHosts = localOnlyHosts
    }

    public var isEmpty: Bool {
        onlineDevices.isEmpty && offlineDevices.isEmpty && localOnlyHosts.isEmpty
    }
}

public enum AccountDeviceMerger {
    public static func merge(
        devices: [AccountDevice],
        localHosts: [HostProfile],
        currentMobileDeviceId: String?,
        tokenFor: (UUID) -> String?
    ) -> MergedHostCatalog {
        let computerDevices = devices.filter { device in
            if let currentMobileDeviceId, device.deviceId == currentMobileDeviceId {
                return false
            }
            return !device.isMobilePlatform
        }

        // Deduplicate remote list by deviceId, preferring online / newer lastSeenAt.
        var byDeviceId: [String: AccountDevice] = [:]
        for device in computerDevices {
            if let existing = byDeviceId[device.deviceId] {
                if (!existing.online && device.online)
                    || (existing.online == device.online && device.lastSeenAt > existing.lastSeenAt) {
                    byDeviceId[device.deviceId] = device
                }
            } else {
                byDeviceId[device.deviceId] = device
            }
        }
        let uniqueDevices = Array(byDeviceId.values)

        var matchedHostIds = Set<UUID>()
        var deviceToProfile: [String: HostProfile] = [:]

        // Pass 1: Match by explicit accountDeviceId first.
        for device in uniqueDevices {
            if let match = bestMatchingProfile(
                in: localHosts.filter { !matchedHostIds.contains($0.id) && $0.accountDeviceId == device.deviceId },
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
                in: localHosts.filter {
                    !matchedHostIds.contains($0.id) && $0.relayV2?.hostId == relayHostId
                },
                tokenFor: tokenFor
            ) {
                deviceToProfile[device.deviceId] = match
                matchedHostIds.insert(match.id)
            }
        }

        var online: [MergedAccountDevice] = []
        var offline: [MergedAccountDevice] = []

        for device in uniqueDevices {
            let local = deviceToProfile[device.deviceId]
            let action = resolveAction(device: device, localProfile: local, tokenFor: tokenFor)
            let merged = MergedAccountDevice(device: device, localProfile: local, action: action)
            if device.online {
                online.append(merged)
            } else {
                offline.append(merged)
            }
        }

        online.sort { lhs, rhs in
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
            if lhs.device.shareable != rhs.device.shareable {
                return lhs.device.shareable && !rhs.device.shareable
            }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }

        offline.sort { lhs, rhs in
            if lhs.device.lastSeenAt != rhs.device.lastSeenAt {
                return lhs.device.lastSeenAt > rhs.device.lastSeenAt
            }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }

        let localOnly = localHosts.filter { !matchedHostIds.contains($0.id) }
        return MergedHostCatalog(
            onlineDevices: online,
            offlineDevices: offline,
            localOnlyHosts: localOnly
        )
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
            if device.online && device.shareable {
                return .autoPair(existingProfile: localProfile)
            }
            return .directConnect(localProfile)
        }

        if device.online {
            if device.shareable {
                return .autoPair(existingProfile: localProfile)
            }
            return .notShareable
        }

        return .offlineUnpaired
    }
}
