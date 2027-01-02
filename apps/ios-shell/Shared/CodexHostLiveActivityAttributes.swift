import ActivityKit
import Foundation

public struct CodexHostLiveActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        public var phase: String        // "running" | "needs_you" | "completed" | "error"
        public var title: String
        public var subtitle: String
        public var runningCount: Int
        public var pendingCount: Int
        public var sessionId: String
        public var roomId: String
        public var updatedAt: Int
        public var runningStartedAt: Int?

        public init(
            phase: String,
            title: String,
            subtitle: String,
            runningCount: Int,
            pendingCount: Int,
            sessionId: String,
            roomId: String,
            updatedAt: Int,
            runningStartedAt: Int? = nil
        ) {
            self.phase = phase
            self.title = title
            self.subtitle = subtitle
            self.runningCount = runningCount
            self.pendingCount = pendingCount
            self.sessionId = sessionId
            self.roomId = roomId
            self.updatedAt = updatedAt
            self.runningStartedAt = runningStartedAt
        }
    }

    public var hostId: String
    public var hostName: String
    public var hostProfileId: String?

    public init(hostId: String, hostName: String, hostProfileId: String? = nil) {
        self.hostId = hostId
        self.hostName = hostName
        let trimmedProfileId = hostProfileId?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostProfileId = (trimmedProfileId?.isEmpty == false) ? trimmedProfileId : nil
    }

    public func deepLinkURL(for state: ContentState) -> URL? {
        var components = URLComponents()
        components.scheme = "codexhost"
        components.host = "open"
        var items = [
            URLQueryItem(name: "hostId", value: hostId),
            URLQueryItem(name: "sessionId", value: state.sessionId),
            URLQueryItem(name: "roomId", value: state.roomId),
        ]
        if let profileId = hostProfileId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !profileId.isEmpty {
            items.append(URLQueryItem(name: "hostProfileId", value: profileId))
        }
        components.queryItems = items
        return components.url
    }
}
