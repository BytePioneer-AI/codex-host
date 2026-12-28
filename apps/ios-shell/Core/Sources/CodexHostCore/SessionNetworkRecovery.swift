import Foundation

public enum NetworkLossAction: Equatable, Sendable {
    case ignore
    case keepLiveWebView
    case showOfflineAndAwaitNetwork
}

public enum RenderProcessRecovery: Equatable, Sendable {
    case reconnectOnResume
    case reconnectNow
    case showError
}

public enum SessionNetworkRecovery {
    public static let rendererCrashStabilityWindowMs: Int64 = 10_000

    /// Once a session page has committed visibly (`opened`), keep the live WebView mounted across
    /// transient Wi-Fi/cellular/VPN handoffs so the Web UI's own connection loop recovers silently.
    public static func onNetworkLost(
        opened: Bool,
        online: Bool,
        revoked: Bool
    ) -> NetworkLossAction {
        if revoked || online {
            return .ignore
        }
        return opened ? .keepLiveWebView : .showOfflineAndAwaitNetwork
    }

    public static func shouldAutoRetryOnNetworkAvailable(
        opened: Bool,
        retryWhenOnline: Bool,
        connecting: Bool,
        revoked: Bool,
        online: Bool
    ) -> Bool {
        !opened && retryWhenOnline && !connecting && !revoked && online
    }

    public static func isRendererSessionStable(
        pageFinishedAtMs: Int64?,
        nowMs: Int64
    ) -> Bool {
        guard let pageFinishedAtMs else { return false }
        return nowMs - pageFinishedAtMs >= rendererCrashStabilityWindowMs
    }

    /// Recover automatically when iOS evicts a backgrounded WebContent process, while bounding
    /// foreground terminations to one automatic retry until the session stays stably loaded past
    /// `rendererCrashStabilityWindowMs`.
    public static func onWebContentProcessTerminated(
        isForeground: Bool,
        autoRecoveredCrash: Bool,
        stableSession: Bool = false
    ) -> RenderProcessRecovery {
        if !isForeground {
            return .reconnectOnResume
        }
        if !autoRecoveredCrash || stableSession {
            return .reconnectNow
        }
        return .showError
    }
}
