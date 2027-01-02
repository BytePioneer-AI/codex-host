import Foundation
#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.1, macOS 27.3, macCatalyst 27.3, *)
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

    public init(hostId: String, hostName: String) {
        self.hostId = hostId
        self.hostName = hostName
    }

    public func deepLinkURL(for state: ContentState) -> URL? {
        var components = URLComponents()
        components.scheme = "codexhost"
        components.host = "open"
        components.queryItems = [
            URLQueryItem(name: "hostId", value: hostId),
            URLQueryItem(name: "sessionId", value: state.sessionId),
            URLQueryItem(name: "roomId", value: state.roomId),
        ]
        return components.url
    }
}
#endif
