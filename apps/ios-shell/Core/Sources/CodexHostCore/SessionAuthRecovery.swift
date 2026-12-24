import Foundation

public enum SessionAuthRecovery: Equatable, Sendable {
    case ready
    case loadingWithFreshCookie
    case settling(visibleSinceMs: Int64)

    public static let gracePeriodMs: Int64 = 5_000

    public func onPageVisible(nowMs: Int64) -> SessionAuthRecovery {
        switch self {
        case .loadingWithFreshCookie:
            return .settling(visibleSinceMs: nowMs)
        case .ready, .settling:
            return self
        }
    }

    /// A newly issued cookie that immediately fails must not trigger another reload loop.
    /// Start the 5-second grace period at the first visible commit rather than while loading.
    public func canRefreshAfterUnauthorized(nowMs: Int64) -> Bool {
        switch self {
        case .ready:
            return true
        case .loadingWithFreshCookie:
            return false
        case .settling(let visibleSinceMs):
            return nowMs - visibleSinceMs >= Self.gracePeriodMs
        }
    }
}
