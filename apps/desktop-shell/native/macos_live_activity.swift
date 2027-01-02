import Foundation
#if CODEXHOST_MACOS_ACTIVITYKIT && canImport(ActivityKit)
import ActivityKit
#endif

public typealias CHLiveActivityCallback = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void

private func copyOptionalUTF8(_ raw: UnsafePointer<CChar>?) -> String {
    guard let raw else { return "" }
    return String(cString: raw)
}

private func bundleSupportsLiveActivities() -> Bool {
    let bundle = Bundle.main
    guard let bundleId = bundle.bundleIdentifier, !bundleId.isEmpty else {
        return false
    }
    guard bundle.bundleURL.pathExtension.caseInsensitiveCompare("app") == .orderedSame else {
        return false
    }
    guard let value = bundle.object(forInfoDictionaryKey: "NSSupportsLiveActivities") else {
        return false
    }
    let plistEnabled: Bool
    if let flag = value as? Bool {
        plistEnabled = flag
    } else if let number = value as? NSNumber {
        plistEnabled = number.boolValue
    } else {
        return false
    }
    guard plistEnabled else { return false }
    guard let builtInPlugInsURL = bundle.builtInPlugInsURL else {
        return false
    }
    let appexURL = builtInPlugInsURL.appendingPathComponent("CodexHostLiveActivity.appex")
    var isDirectory: ObjCBool = false
    return FileManager.default.fileExists(atPath: appexURL.path, isDirectory: &isDirectory) && isDirectory.boolValue
}

#if CODEXHOST_MACOS_ACTIVITYKIT && canImport(ActivityKit)
@available(macOS 27.3, *)
private struct SyncRequest: Sendable {
    let hostId: String
    let hostName: String
    let phase: String
    let title: String
    let subtitle: String
    let runningCount: Int
    let pendingCount: Int
    let sessionId: String
    let roomId: String
    let updatedAt: Int
    let runningStartedAt: Int?
}

@available(macOS 27.3, *)
@MainActor
private final class MacosLiveActivityStore {
    static let shared = MacosLiveActivityStore()

    private var lifecycleGeneration: UInt64 = 0

    private func currentActiveActivities() -> [Activity<CodexHostLiveActivityAttributes>] {
        Activity<CodexHostLiveActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
    }

    private func currentVisibleEndedActivities() -> [Activity<CodexHostLiveActivityAttributes>] {
        Activity<CodexHostLiveActivityAttributes>.activities.filter {
            $0.activityState == .ended
        }
    }

    func sync(_ request: SyncRequest) async -> String? {
        guard bundleSupportsLiveActivities() else {
            return "macOS Live Activities require a packaged app bundle with NSSupportsLiveActivities"
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            await endAll(immediate: true)
            return nil
        }

        let phase = request.phase
        let normalizedHostId = request.hostId.isEmpty ? "local" : request.hostId
        let normalizedHostName = request.hostName.isEmpty ? "CodexHost" : request.hostName
        let activeActivities = currentActiveActivities()

        if phase == "idle" {
            lifecycleGeneration &+= 1
            for activity in activeActivities {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
            return nil
        }

        let contentState = CodexHostLiveActivityAttributes.ContentState(
            phase: phase,
            title: request.title,
            subtitle: request.subtitle,
            runningCount: max(0, request.runningCount),
            pendingCount: max(0, request.pendingCount),
            sessionId: request.sessionId,
            roomId: request.roomId,
            updatedAt: max(0, request.updatedAt),
            runningStartedAt: request.runningStartedAt
        )

        if phase == "completed" || phase == "error" {
            lifecycleGeneration &+= 1
            guard !activeActivities.isEmpty else { return nil }
            let dismissDate = Date().addingTimeInterval(90)
            let finalContent = ActivityContent(state: contentState, staleDate: dismissDate)
            for activity in activeActivities {
                let content = activity.attributes.hostId == normalizedHostId ? finalContent : nil
                await activity.end(content, dismissalPolicy: .after(dismissDate))
            }
            return nil
        }

        let staleSeconds: TimeInterval = phase == "needs_you" ? 3_600 : 900
        let staleDate = Date().addingTimeInterval(staleSeconds)
        let relevanceScore: Double = phase == "needs_you" ? 100.0 : 50.0
        let content = ActivityContent(
            state: contentState,
            staleDate: staleDate,
            relevanceScore: relevanceScore
        )

        if let matching = activeActivities.first(where: {
            $0.attributes.hostId == normalizedHostId && $0.attributes.hostName == normalizedHostName
        }) {
            lifecycleGeneration &+= 1
            let extras = activeActivities.filter { $0.id != matching.id }
            for extra in extras {
                await extra.end(nil, dismissalPolicy: .immediate)
            }
            await matching.update(content)
            return nil
        }

        lifecycleGeneration &+= 1
        let generation = lifecycleGeneration
        for existing in activeActivities {
            await existing.end(nil, dismissalPolicy: .immediate)
        }

        guard lifecycleGeneration == generation, ActivityAuthorizationInfo().areActivitiesEnabled else {
            return nil
        }

        let attributes = CodexHostLiveActivityAttributes(
            hostId: normalizedHostId,
            hostName: normalizedHostName
        )

        do {
            let created = try Activity<CodexHostLiveActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            if lifecycleGeneration != generation || !ActivityAuthorizationInfo().areActivitiesEnabled {
                await created.end(nil, dismissalPolicy: .immediate)
            }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    func endAll(immediate: Bool) async {
        lifecycleGeneration &+= 1
        let activeActivities = currentActiveActivities()
        let activitiesToEnd = immediate
            ? activeActivities + currentVisibleEndedActivities()
            : activeActivities
        guard !activitiesToEnd.isEmpty else { return }
        let policy: ActivityUIDismissalPolicy = immediate
            ? .immediate
            : .after(Date().addingTimeInterval(90))
        for activity in activitiesToEnd {
            await activity.end(nil, dismissalPolicy: policy)
        }
    }
}
#endif

private final class CallbackContext: @unchecked Sendable {
    let raw: UnsafeMutableRawPointer?
    init(_ raw: UnsafeMutableRawPointer?) {
        self.raw = raw
    }
}

private func invokeCallback(_ callback: CHLiveActivityCallback?, _ ctx: UnsafeMutableRawPointer?, _ error: String?) {
    guard let callback else { return }
    if let error, !error.isEmpty {
        error.withCString { cstr in
            callback(ctx, cstr)
        }
    } else {
        callback(ctx, nil)
    }
}

@_cdecl("codexhost_macos_live_activity_is_supported")
public func codexhost_macos_live_activity_is_supported() -> Int32 {
    #if CODEXHOST_MACOS_ACTIVITYKIT && canImport(ActivityKit)
    if #available(macOS 27.3, *) {
        return bundleSupportsLiveActivities() ? 1 : 0
    }
    #endif
    return 0
}

@_cdecl("codexhost_macos_live_activity_are_enabled")
public func codexhost_macos_live_activity_are_enabled() -> Int32 {
    #if CODEXHOST_MACOS_ACTIVITYKIT && canImport(ActivityKit)
    if #available(macOS 27.3, *) {
        guard bundleSupportsLiveActivities() else { return 0 }
        return ActivityAuthorizationInfo().areActivitiesEnabled ? 1 : 0
    }
    #endif
    return 0
}

@_cdecl("codexhost_macos_live_activity_sync")
public func codexhost_macos_live_activity_sync(
    _ hostIdPtr: UnsafePointer<CChar>?,
    _ hostNamePtr: UnsafePointer<CChar>?,
    _ phasePtr: UnsafePointer<CChar>?,
    _ titlePtr: UnsafePointer<CChar>?,
    _ subtitlePtr: UnsafePointer<CChar>?,
    _ runningCount: Int32,
    _ pendingCount: Int32,
    _ sessionIdPtr: UnsafePointer<CChar>?,
    _ roomIdPtr: UnsafePointer<CChar>?,
    _ updatedAt: Int64,
    _ runningStartedAt: Int64,
    _ ctx: UnsafeMutableRawPointer?,
    _ callback: CHLiveActivityCallback?
) {
    #if CODEXHOST_MACOS_ACTIVITYKIT && canImport(ActivityKit)
    if #available(macOS 27.3, *) {
        let request = SyncRequest(
            hostId: copyOptionalUTF8(hostIdPtr),
            hostName: copyOptionalUTF8(hostNamePtr),
            phase: copyOptionalUTF8(phasePtr),
            title: copyOptionalUTF8(titlePtr),
            subtitle: copyOptionalUTF8(subtitlePtr),
            runningCount: Int(runningCount),
            pendingCount: Int(pendingCount),
            sessionId: copyOptionalUTF8(sessionIdPtr),
            roomId: copyOptionalUTF8(roomIdPtr),
            updatedAt: Int(updatedAt),
            runningStartedAt: runningStartedAt > 0 ? Int(runningStartedAt) : nil
        )
        let box = CallbackContext(ctx)
        Task { @MainActor in
            let error = await MacosLiveActivityStore.shared.sync(request)
            invokeCallback(callback, box.raw, error)
        }
        return
    }
    #endif
    invokeCallback(callback, ctx, nil)
}

@_cdecl("codexhost_macos_live_activity_end_all")
public func codexhost_macos_live_activity_end_all(
    _ immediate: Int32,
    _ ctx: UnsafeMutableRawPointer?,
    _ callback: CHLiveActivityCallback?
) {
    #if CODEXHOST_MACOS_ACTIVITYKIT && canImport(ActivityKit)
    if #available(macOS 27.3, *) {
        let box = CallbackContext(ctx)
        let isImmediate = immediate != 0
        Task { @MainActor in
            await MacosLiveActivityStore.shared.endAll(immediate: isImmediate)
            invokeCallback(callback, box.raw, nil)
        }
        return
    }
    #endif
    invokeCallback(callback, ctx, nil)
}
