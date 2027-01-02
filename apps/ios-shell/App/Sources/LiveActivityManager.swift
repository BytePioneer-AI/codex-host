import ActivityKit
import CodexHostCore
import Combine
import Foundation

@MainActor
final class LiveActivityManager: ObservableObject {
    @Published private(set) var areActivitiesEnabled: Bool

    var onPushToStartTokenChange: ((String?) -> Void)?
    var onActivityTokenChange: ((String, String?) -> Void)?

    private struct SyncContext {
        let state: ForegroundNotificationState
        let hostProfileId: UUID?
        let hostId: String
        let hostName: String
    }

    private struct RunningContext {
        let hostId: String
        let phase: LiveActivityPhase
        let sessionId: String
        let roomId: String
        let runningStartedAt: Int?
    }

    private var started = false
    private var enablementTask: Task<Void, Never>?
    private var pushToStartTask: Task<Void, Never>?
    private var activityUpdatesTask: Task<Void, Never>?
    private var perActivityTasks: [String: (hostId: String, token: Task<Void, Never>, state: Task<Void, Never>)] = [:]
    private var lifecycleGeneration: UInt64 = 0
    private var lastLiveActivityEnabled = true
    private var lastSyncedKey: String?
    private var lastSyncContext: SyncContext?
    private var lastRunningContext: RunningContext?

    init() {
        self.areActivitiesEnabled = ActivityAuthorizationInfo().areActivitiesEnabled
    }

    deinit {
        enablementTask?.cancel()
        pushToStartTask?.cancel()
        activityUpdatesTask?.cancel()
        for entry in perActivityTasks.values {
            entry.token.cancel()
            entry.state.cancel()
        }
    }

    func startObserving() {
        guard !started else { return }
        started = true

        refreshAuthorizationStatus()

        enablementTask = Task { [weak self] in
            for await enabled in ActivityAuthorizationInfo().activityEnablementUpdates {
                guard !Task.isCancelled else { return }
                await MainActor.run {
                    self?.areActivitiesEnabled = enabled
                }
            }
        }

        if #available(iOS 17.2, *) {
            if let initialToken = Activity<CodexHostLiveActivityAttributes>.pushToStartToken {
                onPushToStartTokenChange?(ApnsTokenFormatting.hexString(from: initialToken))
            }
            pushToStartTask = Task { [weak self] in
                for await tokenData in Activity<CodexHostLiveActivityAttributes>.pushToStartTokenUpdates {
                    guard !Task.isCancelled else { return }
                    let hex = ApnsTokenFormatting.hexString(from: tokenData)
                    await MainActor.run {
                        self?.onPushToStartTokenChange?(hex)
                    }
                }
            }
        }

        for existing in Activity<CodexHostLiveActivityAttributes>.activities {
            observeActivity(existing)
        }

        activityUpdatesTask = Task { [weak self] in
            for await activity in Activity<CodexHostLiveActivityAttributes>.activityUpdates {
                guard !Task.isCancelled else { return }
                await MainActor.run {
                    self?.observeActivity(activity)
                }
            }
        }
    }

    func refreshAuthorizationStatus() {
        areActivitiesEnabled = ActivityAuthorizationInfo().areActivitiesEnabled
    }

    func reapplyPreferences(_ preferences: MobileNotificationPreferences) {
        refreshAuthorizationStatus()
        lastLiveActivityEnabled = preferences.liveActivityEnabled

        guard preferences.liveActivityEnabled, areActivitiesEnabled else {
            endAllActivities(immediate: true)
            return
        }

        if preferences.hideTitles {
            dismissEndedActivitiesImmediately()
        }

        let activeActivities = currentActiveActivities()
        guard !activeActivities.isEmpty else { return }

        let syncedHostId: String?
        if let context = lastSyncContext,
           activeActivities.contains(where: { $0.attributes.hostId == context.hostId }) {
            syncedHostId = context.hostId
            syncForegroundState(
                context.state,
                hostProfileId: context.hostProfileId,
                hostId: context.hostId,
                hostName: context.hostName,
                preferences: preferences
            )
        } else {
            syncedHostId = nil
        }

        guard preferences.hideTitles else { return }
        let fallbackActivities = activeActivities.filter { $0.attributes.hostId != syncedHostId }
        guard !fallbackActivities.isEmpty else { return }

        Task {
            for activity in fallbackActivities {
                let current = activity.content.state
                let raw = LiveActivitySnapshot(
                    phase: current.phase,
                    title: current.title,
                    subtitle: current.subtitle,
                    runningCount: current.runningCount,
                    pendingCount: current.pendingCount,
                    sessionId: current.sessionId,
                    roomId: current.roomId,
                    updatedAt: current.updatedAt
                )
                let redacted = Self.localizeSnapshot(
                    raw,
                    hideTitles: true,
                    fallbackHostName: activity.attributes.hostName
                )
                let updatedState = CodexHostLiveActivityAttributes.ContentState(
                    phase: redacted.phase,
                    title: redacted.title,
                    subtitle: redacted.subtitle,
                    runningCount: redacted.runningCount,
                    pendingCount: redacted.pendingCount,
                    sessionId: redacted.sessionId,
                    roomId: redacted.roomId,
                    updatedAt: redacted.updatedAt,
                    runningStartedAt: current.runningStartedAt
                )
                guard updatedState != current else { continue }
                let updatedContent = ActivityContent(
                    state: updatedState,
                    staleDate: activity.content.staleDate,
                    relevanceScore: activity.content.relevanceScore
                )
                await activity.update(updatedContent)
            }
        }
    }

    func syncForegroundState(
        _ state: ForegroundNotificationState,
        hostProfileId: UUID? = nil,
        hostId: String,
        hostName: String,
        preferences: MobileNotificationPreferences
    ) {
        refreshAuthorizationStatus()
        lastLiveActivityEnabled = preferences.liveActivityEnabled

        guard preferences.liveActivityEnabled, areActivitiesEnabled else {
            endAllActivities(immediate: true)
            return
        }

        let updatedAt = Int(Date().timeIntervalSince1970)
        let resolvedHostName = hostName.isEmpty ? "codexhost" : hostName
        let normalizedProfileId = hostProfileId?.uuidString
        let rawSnapshot = state.makeLiveActivitySnapshot(updatedAt: updatedAt)
        let snapshot = Self.localizeSnapshot(
            rawSnapshot,
            hideTitles: preferences.hideTitles,
            fallbackHostName: resolvedHostName
        )
        let phase = snapshot.parsedPhase

        let activeActivities = currentActiveActivities()

        if phase == .idle {
            lifecycleGeneration &+= 1
            lastSyncedKey = nil
            lastSyncContext = nil
            lastRunningContext = nil
            if !activeActivities.isEmpty {
                endAllActivities(immediate: true)
            }
            return
        }

        lastSyncContext = SyncContext(
            state: state,
            hostProfileId: hostProfileId,
            hostId: hostId,
            hostName: hostName
        )

        let matchingActivity = activeActivities.first(where: {
            $0.attributes.hostId == hostId
                && $0.attributes.hostProfileId == normalizedProfileId
                && $0.attributes.hostName == resolvedHostName
        })
        let sameHostActivity = matchingActivity ?? activeActivities.first(where: { $0.attributes.hostId == hostId })
        let previousHostId: String?
        let previousPhase: LiveActivityPhase?
        let previousSessionId: String?
        let previousRoomId: String?
        let previousRunningStartedAt: Int?
        if let lastRunningContext, lastRunningContext.hostId == hostId {
            previousHostId = lastRunningContext.hostId
            previousPhase = lastRunningContext.phase
            previousSessionId = lastRunningContext.sessionId
            previousRoomId = lastRunningContext.roomId
            previousRunningStartedAt = lastRunningContext.runningStartedAt
        } else if let matchingState = sameHostActivity?.content.state {
            previousHostId = hostId
            previousPhase = LiveActivityPhase(rawOrFallback: matchingState.phase)
            previousSessionId = matchingState.sessionId
            previousRoomId = matchingState.roomId
            previousRunningStartedAt = matchingState.runningStartedAt
        } else {
            previousHostId = nil
            previousPhase = nil
            previousSessionId = nil
            previousRoomId = nil
            previousRunningStartedAt = nil
        }

        let runningStartedAt = LiveActivitySnapshot.resolveRunningStartedAt(
            previousHostId: previousHostId,
            previousPhase: previousPhase,
            previousSessionId: previousSessionId,
            previousRoomId: previousRoomId,
            previousRunningStartedAt: previousRunningStartedAt,
            hostId: hostId,
            phase: phase,
            sessionId: snapshot.sessionId,
            roomId: snapshot.roomId,
            now: updatedAt
        )

        let dedupeKey = [
            hostId,
            normalizedProfileId ?? "",
            resolvedHostName,
            snapshot.phase,
            snapshot.title,
            snapshot.subtitle,
            String(snapshot.runningCount),
            String(snapshot.pendingCount),
            snapshot.sessionId,
            snapshot.roomId,
            String(runningStartedAt ?? 0),
        ].joined(separator: "|")

        let contentState = CodexHostLiveActivityAttributes.ContentState(
            phase: snapshot.phase,
            title: snapshot.title,
            subtitle: snapshot.subtitle,
            runningCount: snapshot.runningCount,
            pendingCount: snapshot.pendingCount,
            sessionId: snapshot.sessionId,
            roomId: snapshot.roomId,
            updatedAt: snapshot.updatedAt,
            runningStartedAt: runningStartedAt
        )

        if phase.isTerminal {
            lifecycleGeneration &+= 1
            lastRunningContext = nil
            guard !activeActivities.isEmpty else {
                lastSyncedKey = nil
                lastSyncContext = nil
                return
            }
            if lastSyncedKey == dedupeKey { return }
            lastSyncedKey = dedupeKey

            let endedHostIds = Set(activeActivities.map { $0.attributes.hostId })
            let dismissDate = Date().addingTimeInterval(90)
            let finalContent = ActivityContent(state: contentState, staleDate: dismissDate)
            Task { [weak self] in
                for activity in activeActivities {
                    let content = activity.attributes.hostId == hostId ? finalContent : nil
                    await activity.end(content, dismissalPolicy: .after(dismissDate))
                }
                await MainActor.run {
                    self?.clearTokensForHostsWithoutActiveActivity(endedHostIds)
                }
            }
            return
        }

        lastRunningContext = RunningContext(
            hostId: hostId,
            phase: phase,
            sessionId: snapshot.sessionId,
            roomId: snapshot.roomId,
            runningStartedAt: runningStartedAt
        )

        // Active phase: running or needs_you
        if lastSyncedKey == dedupeKey && matchingActivity != nil {
            return
        }
        lastSyncedKey = dedupeKey

        let staleSeconds: TimeInterval = phase == .needsYou ? 3_600 : 900
        let staleDate = Date().addingTimeInterval(staleSeconds)
        let relevanceScore: Double = phase == .needsYou ? 100.0 : 50.0
        let content = ActivityContent(
            state: contentState,
            staleDate: staleDate,
            relevanceScore: relevanceScore
        )

        if let matching = matchingActivity {
            lifecycleGeneration &+= 1
            let extras = activeActivities.filter { $0.id != matching.id }
            let extraHostIds = Set(extras.map { $0.attributes.hostId }).subtracting([hostId])
            for extra in extras {
                stopObservingActivity(id: extra.id)
            }
            Task { [weak self] in
                for extra in extras {
                    await extra.end(nil, dismissalPolicy: .immediate)
                }
                await MainActor.run {
                    self?.clearTokensForHostsWithoutActiveActivity(extraHostIds)
                }
                await matching.update(content)
            }
            return
        }

        lifecycleGeneration &+= 1
        let generation = lifecycleGeneration
        let replacedHostIds = Set(activeActivities.map { $0.attributes.hostId }).subtracting([hostId])
        let attributes = CodexHostLiveActivityAttributes(
            hostId: hostId,
            hostName: resolvedHostName,
            hostProfileId: normalizedProfileId
        )
        Task { [weak self] in
            let canCreate = await MainActor.run { [weak self] () -> Bool in
                guard let self else { return false }
                return self.lifecycleGeneration == generation
                    && self.areActivitiesEnabled
                    && self.lastLiveActivityEnabled
            }
            guard canCreate else { return }
            do {
                let created = try Activity<CodexHostLiveActivityAttributes>.request(
                    attributes: attributes,
                    content: content,
                    pushType: .token
                )
                let shouldObserve = await MainActor.run { [weak self] () -> Bool in
                    guard let self,
                          self.lifecycleGeneration == generation,
                          self.areActivitiesEnabled,
                          self.lastLiveActivityEnabled else {
                        return false
                    }
                    let replaced = activeActivities.filter { $0.id != created.id }
                    for existing in replaced {
                        self.stopObservingActivity(id: existing.id)
                    }
                    if created.pushToken == nil,
                       replaced.contains(where: { $0.attributes.hostId == hostId }) {
                        self.onActivityTokenChange?(hostId, "")
                    }
                    self.observeActivity(created)
                    return true
                }
                if !shouldObserve {
                    await created.end(nil, dismissalPolicy: .immediate)
                    return
                }
                for existing in activeActivities where existing.id != created.id {
                    await existing.end(nil, dismissalPolicy: .immediate)
                }
                await MainActor.run { [weak self] in
                    self?.clearTokensForHostsWithoutActiveActivity(replacedHostIds)
                }
            } catch {
                // Live Activity creation can fail if disabled or background-restricted; keep any
                // existing activity (e.g., APNs push-to-start) intact and update it in place if it
                // already represents the same host.
                if let fallback = sameHostActivity {
                    let canUpdateFallback = await MainActor.run { [weak self] () -> Bool in
                        guard let self else { return false }
                        return self.lifecycleGeneration == generation
                            && self.areActivitiesEnabled
                            && self.lastLiveActivityEnabled
                    }
                    guard canUpdateFallback else { return }
                    await fallback.update(content)
                }
            }
        }
    }

    func endAllActivities(immediate: Bool = true) {
        lifecycleGeneration &+= 1
        lastSyncedKey = nil
        lastSyncContext = nil
        lastRunningContext = nil
        let activeActivities = currentActiveActivities()
        let activitiesToEnd = immediate
            ? activeActivities + currentVisibleEndedActivities()
            : activeActivities
        let affectedHostIds = Set(activeActivities.map { $0.attributes.hostId })
            .union(perActivityTasks.values.map { $0.hostId })
        guard !activitiesToEnd.isEmpty else {
            clearTokensForHostsWithoutActiveActivity(affectedHostIds)
            return
        }
        let policy: ActivityUIDismissalPolicy = immediate
            ? .immediate
            : .after(Date().addingTimeInterval(90))
        Task { [weak self] in
            for activity in activitiesToEnd {
                await activity.end(nil, dismissalPolicy: policy)
            }
            await MainActor.run {
                self?.clearTokensForHostsWithoutActiveActivity(affectedHostIds)
            }
        }
    }

    // MARK: - Private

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

    private func dismissEndedActivitiesImmediately() {
        let endedActivities = currentVisibleEndedActivities()
        guard !endedActivities.isEmpty else { return }
        Task {
            for activity in endedActivities {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
    }

    private func clearTokensForHostsWithoutActiveActivity(_ hostIds: Set<String>) {
        guard !hostIds.isEmpty else { return }
        let remainingHostIds = Set(currentActiveActivities().map { $0.attributes.hostId })
        for hostId in hostIds where !remainingHostIds.contains(hostId) {
            onActivityTokenChange?(hostId, "")
        }
    }

    private func observeActivity(_ activity: Activity<CodexHostLiveActivityAttributes>) {
        let activityId = activity.id
        let hostId = activity.attributes.hostId
        guard perActivityTasks[activityId] == nil else { return }

        if let initialToken = activity.pushToken {
            let hex = ApnsTokenFormatting.hexString(from: initialToken)
            onActivityTokenChange?(hostId, hex)
        }

        let tokenTask = Task { [weak self] in
            for await tokenData in activity.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                let hex = ApnsTokenFormatting.hexString(from: tokenData)
                await MainActor.run {
                    guard self?.perActivityTasks[activityId] != nil else { return }
                    self?.onActivityTokenChange?(hostId, hex)
                }
            }
        }

        let stateTask = Task { [weak self] in
            for await state in activity.activityStateUpdates {
                guard !Task.isCancelled else { return }
                if state == .ended || state == .dismissed {
                    await MainActor.run {
                        self?.handleActivityEnded(id: activityId)
                    }
                    return
                }
            }
        }

        perActivityTasks[activityId] = (hostId: hostId, token: tokenTask, state: stateTask)
    }

    private func stopObservingActivity(id: String) {
        guard let entry = perActivityTasks.removeValue(forKey: id) else { return }
        entry.token.cancel()
        entry.state.cancel()
    }

    private func handleActivityEnded(id: String) {
        guard let entry = perActivityTasks.removeValue(forKey: id) else { return }
        entry.token.cancel()
        entry.state.cancel()
        clearTokensForHostsWithoutActiveActivity([entry.hostId])
        if currentActiveActivities().isEmpty {
            lastSyncedKey = nil
            lastSyncContext = nil
            lastRunningContext = nil
        }
    }

    private static func localizeSnapshot(
        _ raw: LiveActivitySnapshot,
        hideTitles: Bool,
        fallbackHostName: String
    ) -> LiveActivitySnapshot {
        var sanitized = raw.sanitized(
            hideTitles: hideTitles,
            fallbackHostName: fallbackHostName
        )
        let phase = sanitized.parsedPhase
        let cleanHost = fallbackHostName.trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultHost = cleanHost.isEmpty ? "codexhost" : cleanHost

        if hideTitles {
            switch phase {
            case .needsYou:
                sanitized.title = L10n.LiveActivity.redactedTitleNeedsYou
                sanitized.subtitle = sanitized.pendingCount > 1
                    ? L10n.LiveActivity.redactedSubtitleNeedsYouMany(sanitized.pendingCount)
                    : L10n.LiveActivity.redactedSubtitleNeedsYouOne(hostName: defaultHost)
            case .running:
                sanitized.title = L10n.LiveActivity.redactedTitleRunning
                sanitized.subtitle = sanitized.runningCount > 1
                    ? L10n.LiveActivity.redactedSubtitleRunningMany(sanitized.runningCount)
                    : L10n.LiveActivity.redactedSubtitleRunningOne(hostName: defaultHost)
            case .completed:
                sanitized.title = L10n.LiveActivity.redactedTitleCompleted
                sanitized.subtitle = L10n.LiveActivity.redactedSubtitleCompleted(hostName: defaultHost)
            case .error:
                sanitized.title = L10n.LiveActivity.redactedTitleError
                sanitized.subtitle = L10n.LiveActivity.redactedSubtitleError(hostName: defaultHost)
            case .idle:
                sanitized.title = "codexhost"
                sanitized.subtitle = defaultHost
            }
        } else if raw.subtitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            switch phase {
            case .needsYou:
                sanitized.subtitle = L10n.LiveActivity.fallbackNeedsYou
            case .running:
                sanitized.subtitle = L10n.LiveActivity.fallbackRunning
            case .completed:
                sanitized.subtitle = L10n.LiveActivity.fallbackCompleted
            case .error:
                sanitized.subtitle = L10n.LiveActivity.fallbackError
            case .idle:
                sanitized.subtitle = L10n.LiveActivity.fallbackActive
            }
        }
        return sanitized
    }
}
