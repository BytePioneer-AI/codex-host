import Foundation

// MARK: - Notification Preferences

public struct MobileNotificationPreferences: Codable, Equatable, Hashable, Sendable {
    public var enabled: Bool
    public var needsAttention: Bool
    public var taskFinished: Bool
    public var hideTitles: Bool
    public var liveActivityEnabled: Bool

    public static let `default` = MobileNotificationPreferences()

    public init(
        enabled: Bool = false,
        needsAttention: Bool = true,
        taskFinished: Bool = true,
        hideTitles: Bool = false,
        liveActivityEnabled: Bool = true
    ) {
        self.enabled = enabled
        self.needsAttention = needsAttention
        self.taskFinished = taskFinished
        self.hideTitles = hideTitles
        self.liveActivityEnabled = liveActivityEnabled
    }

    private enum CodingKeys: String, CodingKey {
        case enabled
        case needsAttention
        case taskFinished
        case hideTitles
        case liveActivityEnabled
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
        self.needsAttention = try container.decodeIfPresent(Bool.self, forKey: .needsAttention) ?? true
        self.taskFinished = try container.decodeIfPresent(Bool.self, forKey: .taskFinished) ?? true
        self.hideTitles = try container.decodeIfPresent(Bool.self, forKey: .hideTitles) ?? false
        self.liveActivityEnabled = try container.decodeIfPresent(Bool.self, forKey: .liveActivityEnabled) ?? true
    }

    public var shouldUnregister: Bool {
        !enabled && !liveActivityEnabled
    }
}

public enum NotificationOnboardingAction: Equatable, Sendable {
    case requestSystemPermission
    case autoEnableWithoutPrompt
    case doNothing
}

public enum NotificationOnboardingPolicy {
    /// Determines whether opening a paired computer session should guide the user into enabling
    /// notifications automatically. Prompts at most once per install and never overrides an
    /// explicit manual opt-out or prior system denial.
    public static func actionOnFirstSessionOpen(
        hasPromptedBefore: Bool,
        preferencesEnabled: Bool,
        systemAuthorized: Bool?
    ) -> NotificationOnboardingAction {
        guard !hasPromptedBefore, !preferencesEnabled else {
            return .doNothing
        }
        switch systemAuthorized {
        case nil:
            return .requestSystemPermission
        case true?:
            return .autoEnableWithoutPrompt
        case false?:
            return .doNothing
        }
    }
}

// MARK: - APNs Environment & Registration Payload

public enum ApnsEnvironment: String, Codable, Equatable, Hashable, Sendable {
    case sandbox
    case production

    public static var current: ApnsEnvironment {
        #if DEBUG
        return .sandbox
        #else
        return .production
        #endif
    }
}

public enum ApnsTokenFormatting {
    public static func hexString(from data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    public static func normalizeHexToken(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty, trimmed.count % 2 == 0, trimmed.count <= 512 else {
            return nil
        }
        let isValidHex = trimmed.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57) || (scalar.value >= 97 && scalar.value <= 102)
        }
        return isValidHex ? trimmed : nil
    }
}

public struct ApnsRegistrationPayload: Codable, Equatable, Hashable, Sendable {
    public static let officialGatewayUrl = "https://push.chost.dev/v2/push/apns"

    public enum Action: String, Codable, Equatable, Hashable, Sendable {
        case register
        case unregister
    }

    public let action: Action
    public let deviceId: String
    public let requestId: String?
    public let alertToken: String?
    public let pushToStartToken: String?
    public let activityToken: String?
    public let environment: ApnsEnvironment?
    public let gatewayUrl: String?
    public let preferences: MobileNotificationPreferences?

    public init(
        action: Action,
        deviceId: String,
        requestId: String? = nil,
        alertToken: String? = nil,
        pushToStartToken: String? = nil,
        activityToken: String? = nil,
        environment: ApnsEnvironment? = nil,
        gatewayUrl: String? = nil,
        preferences: MobileNotificationPreferences? = nil
    ) {
        self.action = action
        self.deviceId = deviceId
        self.requestId = requestId
        self.alertToken = alertToken
        self.pushToStartToken = pushToStartToken
        self.activityToken = activityToken
        self.environment = environment
        self.gatewayUrl = gatewayUrl
        self.preferences = preferences
    }

    public static func build(
        deviceId: String,
        alertToken: String?,
        pushToStartToken: String?,
        activityToken: String?,
        environment: ApnsEnvironment = .current,
        gatewayUrl: String = officialGatewayUrl,
        preferences: MobileNotificationPreferences
    ) -> ApnsRegistrationPayload {
        let cleanDeviceId = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        if preferences.shouldUnregister {
            return ApnsRegistrationPayload(
                action: .unregister,
                deviceId: cleanDeviceId
            )
        }

        let normalizedAlertToken = preferences.enabled
            ? ApnsTokenFormatting.normalizeHexToken(alertToken)
            : nil
        let normalizedPushToStart = preferences.liveActivityEnabled
            ? ApnsTokenFormatting.normalizeHexToken(pushToStartToken)
            : nil

        let normalizedActivityToken: String?
        if !preferences.liveActivityEnabled {
            // Explicitly clear any stale activity token on the host when Live Activities are disabled.
            normalizedActivityToken = ""
        } else if let rawActivityToken = activityToken {
            let trimmed = rawActivityToken.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                normalizedActivityToken = ""
            } else {
                normalizedActivityToken = ApnsTokenFormatting.normalizeHexToken(trimmed)
            }
        } else {
            normalizedActivityToken = nil
        }

        let cleanGateway = gatewayUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedGateway = cleanGateway.isEmpty ? officialGatewayUrl : cleanGateway

        return ApnsRegistrationPayload(
            action: .register,
            deviceId: cleanDeviceId,
            alertToken: normalizedAlertToken,
            pushToStartToken: normalizedPushToStart,
            activityToken: normalizedActivityToken,
            environment: environment,
            gatewayUrl: resolvedGateway,
            preferences: preferences
        )
    }

    public func toJSONString() -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self) else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

// MARK: - Notification Deep Link & APNs Payload Parsing

public struct NotificationDeepLink: Equatable, Hashable, Sendable {
    public static let scheme = "codexhost"
    public static let openHost = "open"
    public static let maxFieldLength = 256

    public let kind: String?
    public let hostId: String
    public let hostName: String
    public let hostProfileId: String
    public let sessionId: String
    public let roomId: String

    public init(
        kind: String? = nil,
        hostId: String = "",
        hostName: String = "",
        hostProfileId: String = "",
        sessionId: String = "",
        roomId: String = ""
    ) {
        self.kind = Self.sanitizeOptional(kind)
        self.hostId = Self.sanitize(hostId) ?? ""
        self.hostName = Self.sanitize(hostName) ?? ""
        self.hostProfileId = Self.sanitize(hostProfileId) ?? ""
        self.sessionId = Self.sanitize(sessionId) ?? ""
        self.roomId = Self.sanitize(roomId) ?? ""
    }

    public func buildURL() -> URL? {
        guard !hostId.isEmpty || !sessionId.isEmpty || !roomId.isEmpty else {
            return nil
        }
        guard Self.isValidField(hostId),
              Self.isValidField(hostProfileId),
              Self.isValidField(sessionId),
              Self.isValidField(roomId) else {
            return nil
        }
        var components = URLComponents()
        components.scheme = Self.scheme
        components.host = Self.openHost
        var items = [
            URLQueryItem(name: "hostId", value: hostId),
            URLQueryItem(name: "sessionId", value: sessionId),
            URLQueryItem(name: "roomId", value: roomId),
        ]
        if !hostProfileId.isEmpty {
            items.append(URLQueryItem(name: "hostProfileId", value: hostProfileId))
        }
        components.queryItems = items
        return components.url
    }

    public static func parse(urlString: String) -> NotificationDeepLink? {
        guard let url = URL(string: urlString) else { return nil }
        return parse(url: url)
    }

    public static func parse(url: URL) -> NotificationDeepLink? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == Self.scheme,
              components.host?.lowercased() == Self.openHost,
              components.path.isEmpty || components.path == "/" else {
            return nil
        }

        var hostId = ""
        var hostName = ""
        var hostProfileId = ""
        var sessionId = ""
        var roomId = ""

        for item in components.queryItems ?? [] {
            guard let rawValue = item.value else { continue }
            guard let clean = sanitize(rawValue) else {
                // Reject oversized or control-character-bearing parameters.
                return nil
            }
            switch item.name {
            case "hostId":
                hostId = clean
            case "hostName":
                hostName = clean
            case "hostProfileId":
                hostProfileId = clean
            case "sessionId":
                sessionId = clean
            case "roomId":
                roomId = clean
            default:
                break
            }
        }

        guard !hostId.isEmpty || !sessionId.isEmpty || !roomId.isEmpty else {
            return nil
        }

        return NotificationDeepLink(
            kind: nil,
            hostId: hostId,
            hostName: hostName,
            hostProfileId: hostProfileId,
            sessionId: sessionId,
            roomId: roomId
        )
    }

    public static func parse(apnsUserInfo: [AnyHashable: Any]) -> NotificationDeepLink? {
        guard let rawPayload = apnsUserInfo["codexhost"] else { return nil }
        let dict: [String: Any]
        if let typed = rawPayload as? [String: Any] {
            dict = typed
        } else if let anyDict = rawPayload as? [AnyHashable: Any] {
            var converted: [String: Any] = [:]
            for (k, v) in anyDict {
                if let ks = k as? String {
                    converted[ks] = v
                }
            }
            dict = converted
        } else {
            return nil
        }

        let kindRaw = dict["kind"] as? String
        let hostIdRaw = dict["hostId"] as? String ?? ""
        let hostNameRaw: String = {
            if let explicit = dict["hostName"] as? String, !explicit.trimmingCharacters(in: .whitespaces).isEmpty {
                return explicit
            }
            if let aps = apnsUserInfo["aps"] as? [AnyHashable: Any],
               let alert = aps["alert"] as? [AnyHashable: Any],
               let subtitle = alert["subtitle"] as? String {
                return subtitle
            }
            return ""
        }()
        let sessionIdRaw = dict["sessionId"] as? String ?? ""
        let roomIdRaw = dict["roomId"] as? String ?? ""

        let kind: String?
        if let kindRaw {
            guard let cleanKind = sanitize(kindRaw) else { return nil }
            kind = cleanKind.isEmpty ? nil : cleanKind
        } else {
            kind = nil
        }

        guard let hostId = sanitize(hostIdRaw),
              let sessionId = sanitize(sessionIdRaw),
              let roomId = sanitize(roomIdRaw) else {
            return nil
        }
        let hostName = sanitize(hostNameRaw) ?? ""

        guard kind != nil || !hostId.isEmpty || !sessionId.isEmpty || !roomId.isEmpty else {
            return nil
        }

        return NotificationDeepLink(
            kind: kind,
            hostId: hostId,
            hostName: hostName,
            sessionId: sessionId,
            roomId: roomId
        )
    }

    public func clickEventJSON(deliveryId: UUID? = nil) -> String {
        var obj: [String: String] = [:]
        if let deliveryId { obj["deliveryId"] = deliveryId.uuidString }
        if !sessionId.isEmpty {
            obj["sessionId"] = sessionId
        }
        if !roomId.isEmpty {
            obj["roomId"] = roomId
        }
        guard let data = try? JSONSerialization.data(
            withJSONObject: obj,
            options: [.sortedKeys, .withoutEscapingSlashes]
        ),
              let json = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return json
    }

    public func resolveTargetHostID(
        in hosts: [HostProfile],
        activeHostID: UUID?
    ) -> UUID? {
        let trimmedHostId = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHostId.isEmpty else {
            return nil
        }

        let trimmedProfileId = hostProfileId.trimmingCharacters(in: .whitespacesAndNewlines)
        if let profileUUID = UUID(uuidString: trimmedProfileId),
           let explicitProfile = hosts.first(where: { $0.id == profileUUID }),
           explicitProfile.matchesNotificationHostId(trimmedHostId) {
            return explicitProfile.id
        }

        if let activeHostID,
           let activeProfile = hosts.first(where: { $0.id == activeHostID }),
           activeProfile.matchesNotificationHostId(trimmedHostId) {
            return activeProfile.id
        }

        return HostProfile.findMatch(hostId: trimmedHostId, in: hosts)?.id
    }

    public func shouldSuppressInForeground(
        activeHostId: String?,
        activeHostUUID: UUID?,
        activeSessionId: String,
        activeRoomId: String
    ) -> Bool {
        guard activeHostUUID != nil else { return false }
        let trimmedHostId = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHostId.isEmpty else { return false }

        let matchesActiveHostId = activeHostId.map { !$0.isEmpty && $0 == trimmedHostId } ?? false
        let matchesUUID = activeHostUUID.map {
            $0.uuidString.caseInsensitiveCompare(trimmedHostId) == .orderedSame
        } ?? false
        guard matchesActiveHostId || matchesUUID else {
            return false
        }

        if !roomId.isEmpty {
            return roomId == activeRoomId
        }
        if !sessionId.isEmpty {
            return sessionId == activeSessionId
        }
        return false
    }

    private static func isValidField(_ value: String) -> Bool {
        guard value.count <= maxFieldLength else { return false }
        return !value.unicodeScalars.contains { scalar in
            CharacterSet.controlCharacters.contains(scalar)
        }
    }

    private static func sanitize(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard isValidField(trimmed) else { return nil }
        return trimmed
    }

    private static func sanitizeOptional(_ raw: String?) -> String? {
        guard let raw, let clean = sanitize(raw), !clean.isEmpty else { return nil }
        return clean
    }
}

// MARK: - Live Activity Snapshot & Foreground State

public enum LiveActivityPhase: String, Codable, Equatable, Hashable, Sendable {
    case idle = "idle"
    case running = "running"
    case needsYou = "needs_you"
    case completed = "completed"
    case error = "error"

    public init(rawOrFallback raw: String) {
        self = LiveActivityPhase(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) ?? .idle
    }

    public var priority: Int {
        switch self {
        case .needsYou: return 4
        case .error: return 3
        case .running: return 2
        case .completed: return 1
        case .idle: return 0
        }
    }

    public var isActive: Bool {
        self == .running || self == .needsYou
    }

    public var isTerminal: Bool {
        self == .completed || self == .error
    }
}

public struct LiveActivitySnapshot: Codable, Equatable, Hashable, Sendable {
    public static let maxTitleLength = 120
    public static let maxSubtitleLength = 160

    public var phase: String
    public var title: String
    public var subtitle: String
    public var runningCount: Int
    public var pendingCount: Int
    public var sessionId: String
    public var roomId: String
    public var updatedAt: Int

    public init(
        phase: String,
        title: String,
        subtitle: String,
        runningCount: Int,
        pendingCount: Int,
        sessionId: String,
        roomId: String,
        updatedAt: Int
    ) {
        self.phase = phase
        self.title = title
        self.subtitle = subtitle
        self.runningCount = runningCount
        self.pendingCount = pendingCount
        self.sessionId = sessionId
        self.roomId = roomId
        self.updatedAt = updatedAt
    }

    public var parsedPhase: LiveActivityPhase {
        LiveActivityPhase(rawOrFallback: phase)
    }

    public func sanitized(
        hideTitles: Bool,
        fallbackHostName: String = "codexhost"
    ) -> LiveActivitySnapshot {
        let resolvedPhase = parsedPhase
        let clampedRunning = max(0, runningCount)
        let clampedPending = max(0, pendingCount)

        let cleanHost = fallbackHostName.trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultTitle = cleanHost.isEmpty ? "codexhost" : cleanHost

        let finalTitle: String
        let finalSubtitle: String
        if hideTitles {
            finalTitle = Self.redactedTitle(for: resolvedPhase)
            finalSubtitle = Self.redactedSubtitle(
                for: resolvedPhase,
                runningCount: clampedRunning,
                pendingCount: clampedPending,
                fallbackHostName: defaultTitle
            )
        } else {
            let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedSubtitle = subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
            finalTitle = String((trimmedTitle.isEmpty ? defaultTitle : trimmedTitle).prefix(Self.maxTitleLength))
            finalSubtitle = String((trimmedSubtitle.isEmpty ? Self.defaultSubtitle(for: resolvedPhase) : trimmedSubtitle).prefix(Self.maxSubtitleLength))
        }

        return LiveActivitySnapshot(
            phase: resolvedPhase.rawValue,
            title: finalTitle,
            subtitle: finalSubtitle,
            runningCount: clampedRunning,
            pendingCount: clampedPending,
            sessionId: String(sessionId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(NotificationDeepLink.maxFieldLength)),
            roomId: String(roomId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(NotificationDeepLink.maxFieldLength)),
            updatedAt: max(0, updatedAt)
        )
    }

    public static func resolveRunningStartedAt(
        previousHostId: String?,
        previousPhase: LiveActivityPhase?,
        previousSessionId: String?,
        previousRoomId: String?,
        previousRunningStartedAt: Int?,
        hostId: String,
        phase: LiveActivityPhase,
        sessionId: String,
        roomId: String,
        now: Int
    ) -> Int? {
        guard phase == .running else { return nil }
        if previousHostId == hostId,
           previousPhase == .running,
           previousSessionId == sessionId,
           previousRoomId == roomId,
           let existing = previousRunningStartedAt,
           existing > 0 {
            return existing
        }
        return max(1, now)
    }

    public static func preferred(_ lhs: LiveActivitySnapshot, _ rhs: LiveActivitySnapshot) -> LiveActivitySnapshot {
        let lhsPriority = lhs.parsedPhase.priority
        let rhsPriority = rhs.parsedPhase.priority
        if lhsPriority != rhsPriority {
            return lhsPriority > rhsPriority ? lhs : rhs
        }
        return rhs.updatedAt >= lhs.updatedAt ? rhs : lhs
    }

    private static func redactedTitle(for phase: LiveActivityPhase) -> String {
        switch phase {
        case .needsYou: return "Needs Your Attention"
        case .running: return "Task Running"
        case .completed: return "Task Completed"
        case .error: return "Task Failed"
        case .idle: return "codexhost"
        }
    }

    private static func defaultSubtitle(for phase: LiveActivityPhase) -> String {
        switch phase {
        case .needsYou: return "Waiting for your reply"
        case .running: return "Working in progress"
        case .completed: return "Finished"
        case .error: return "Needs review"
        case .idle: return "Idle"
        }
    }

    private static func redactedSubtitle(
        for phase: LiveActivityPhase,
        runningCount: Int,
        pendingCount: Int,
        fallbackHostName: String
    ) -> String {
        switch phase {
        case .needsYou:
            return pendingCount > 1 ? "\(pendingCount) items waiting" : "Waiting on \(fallbackHostName)"
        case .running:
            return runningCount > 1 ? "\(runningCount) tasks active" : "Running on \(fallbackHostName)"
        case .completed:
            return "Completed on \(fallbackHostName)"
        case .error:
            return "Failed on \(fallbackHostName)"
        case .idle:
            return fallbackHostName
        }
    }
}

public struct ForegroundNotificationState: Equatable, Hashable, Sendable {
    public let activeSessionId: String
    public let activeRoomId: String
    public let unreadCount: Int
    public let runningCount: Int
    public let pendingCount: Int
    public let phase: String
    public let title: String
    public let subtitle: String
    public let sessionId: String
    public let roomId: String

    public init(
        activeSessionId: String = "",
        activeRoomId: String = "",
        unreadCount: Int = 0,
        runningCount: Int = 0,
        pendingCount: Int = 0,
        phase: String = "idle",
        title: String = "",
        subtitle: String = "",
        sessionId: String = "",
        roomId: String = ""
    ) {
        self.activeSessionId = activeSessionId
        self.activeRoomId = activeRoomId
        self.unreadCount = max(0, unreadCount)
        self.runningCount = max(0, runningCount)
        self.pendingCount = max(0, pendingCount)
        self.phase = phase
        self.title = title
        self.subtitle = subtitle
        self.sessionId = sessionId
        self.roomId = roomId
    }

    public static func from(dictionary: [String: Any]) -> ForegroundNotificationState {
        let activeSessionId = (dictionary["activeSessionId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let activeRoomId = (dictionary["activeRoomId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let unreadCount = max(0, (dictionary["unreadCount"] as? NSNumber)?.intValue ?? 0)
        let runningCount = max(0, (dictionary["runningCount"] as? NSNumber)?.intValue ?? 0)
        let pendingCount = max(0, (dictionary["pendingCount"] as? NSNumber)?.intValue ?? 0)
        let phase = (dictionary["phase"] as? String ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines)
        let title = (dictionary["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = (dictionary["subtitle"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionId = (dictionary["sessionId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let roomId = (dictionary["roomId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        return ForegroundNotificationState(
            activeSessionId: activeSessionId,
            activeRoomId: activeRoomId,
            unreadCount: unreadCount,
            runningCount: runningCount,
            pendingCount: pendingCount,
            phase: phase.isEmpty ? "idle" : phase,
            title: title,
            subtitle: subtitle,
            sessionId: sessionId,
            roomId: roomId
        )
    }

    public func makeLiveActivitySnapshot(updatedAt: Int) -> LiveActivitySnapshot {
        LiveActivitySnapshot(
            phase: LiveActivityPhase(rawOrFallback: phase).rawValue,
            title: title,
            subtitle: subtitle,
            runningCount: runningCount,
            pendingCount: pendingCount,
            sessionId: sessionId.isEmpty ? activeSessionId : sessionId,
            roomId: roomId.isEmpty ? activeRoomId : roomId,
            updatedAt: updatedAt
        )
    }
}

// MARK: - HostProfile Matching Helper

public extension HostProfile {
    var notificationHostId: String {
        if let relayHostId = relayV2?.hostId.trimmingCharacters(in: .whitespacesAndNewlines),
           !relayHostId.isEmpty {
            return relayHostId
        }
        if let directServerId = serverHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !directServerId.isEmpty {
            return directServerId
        }
        return id.uuidString
    }

    private func notificationHostMatchRank(for trimmedHostId: String) -> Int? {
        if let relayHostId = relayV2?.hostId.trimmingCharacters(in: .whitespacesAndNewlines),
           !relayHostId.isEmpty,
           relayHostId == trimmedHostId {
            return 0
        }
        if let directServerId = serverHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !directServerId.isEmpty,
           directServerId == trimmedHostId {
            return 1
        }
        if id.uuidString.caseInsensitiveCompare(trimmedHostId) == .orderedSame {
            return 2
        }
        return nil
    }

    func matchesNotificationHostId(_ hostId: String) -> Bool {
        let trimmed = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return notificationHostMatchRank(for: trimmed) != nil
    }

    static func findMatch(hostId: String, in hosts: [HostProfile]) -> HostProfile? {
        let trimmed = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        var best: (profile: HostProfile, rank: Int)?
        for host in hosts {
            guard let rank = host.notificationHostMatchRank(for: trimmed) else { continue }
            guard let current = best else {
                best = (host, rank)
                continue
            }
            if isPreferredMatch(candidate: (host, rank), over: current) {
                best = (host, rank)
            }
        }
        return best?.profile
    }

    private static func isPreferredMatch(
        candidate: (profile: HostProfile, rank: Int),
        over current: (profile: HostProfile, rank: Int)
    ) -> Bool {
        switch (candidate.profile.lastOpenedAt, current.profile.lastOpenedAt) {
        case (let lhs?, let rhs?):
            if lhs != rhs { return lhs > rhs }
        case (_?, nil):
            return true
        case (nil, _?):
            return false
        case (nil, nil):
            break
        }
        return candidate.rank < current.rank
    }
}
