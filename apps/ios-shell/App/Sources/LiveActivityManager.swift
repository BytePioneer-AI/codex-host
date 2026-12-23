import ActivityKit
import CodexHostCore
import Combine
import Foundation

@MainActor
final class LiveActivityManager: ObservableObject {
    @Published private(set) var areActivitiesEnabled: Bool

    var onPushToStartTokenChange: ((String?) -> Void)?
    var onActivityTokenChange: ((String?) -> Void)?

    private var started = false
    private var enablementTask: Task<Void, Never>?
    private var pushToStartTask: Task<Void, Never>?
    private var activityUpdatesTask: Task<Void, Never>?
    private var perActivityTasks: [String: (token: Task<Void, Never>, state: Task<Void, Never>)] = [:]
    private var lastSyncedKey: String?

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

    func syncForegroundState(
        _ state: ForegroundNotificationState,
        hostId: String,
        hostName: String,
        preferences: MobileNotificationPreferences
    ) {
        refreshAuthorizationStatus()

        guard preferences.liveActivityEnabled, areActivitiesEnabled else {
            endAllActivities(immediate: true)
            return
        }

        let updatedAt = Int(Date().timeIntervalSince1970)
        let rawSnapshot = state.makeLiveActivitySnapshot(updatedAt: updatedAt)
        let snapshot = rawSnapshot.sanitized(
            hideTitles: preferences.hideTitles,
            fallbackHostName: hostName.isEmpty ? "codexhost" : hostName
        )
        let phase = snapshot.parsedPhase

        let dedupeKey = [
            hostId,
            hostName,
            snapshot.phase,
            snapshot.title,
            snapshot.subtitle,
            String(snapshot.runningCount),
            String(snapshot.pendingCount),
            snapshot.sessionId,
            snapshot.roomId,
        ].joined(separator: "|")

        let activeActivities = currentActiveActivities()

        if phase == .idle {
            lastSyncedKey = nil
            if !activeActivities.isEmpty {
                endAllActivities(immediate: true)
            }
            return
        }

        let contentState = CodexHostLiveActivityAttributes.ContentState(
            phase: snapshot.phase,
            title: snapshot.title,
            subtitle: snapshot.subtitle,
            runningCount: snapshot.runningCount,
            pendingCount: snapshot.pendingCount,
            sessionId: snapshot.sessionId,
            roomId: snapshot.roomId,
            updatedAt: snapshot.updatedAt
        )

        if phase.isTerminal {
            guard !activeActivities.isEmpty else {
                lastSyncedKey = nil
                return
            }
            if lastSyncedKey == dedupeKey { return }
            lastSyncedKey = dedupeKey

            let dismissDate = Date().addingTimeInterval(90)
            let finalContent = ActivityContent(state: contentState, staleDate: dismissDate)
            Task { [weak self] in
                for activity in activeActivities {
                    await activity.end(finalContent, dismissalPolicy: .after(dismissDate))
                }
                await MainActor.run {
                    self?.onActivityTokenChange?("")
                }
            }
            return
        }

        // Active phase: running or needs_you
        if lastSyncedKey == dedupeKey && activeActivities.contains(where: { $0.attributes.hostId == hostId }) {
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

        if let matching = activeActivities.first(where: { $0.attributes.hostId == hostId }) {
            let extras = activeActivities.filter { $0.id != matching.id }
            Task {
                for extra in extras {
                    await extra.end(nil, dismissalPolicy: .immediate)
                }
                await matching.update(content)
            }
            return
        }

        let attributes = CodexHostLiveActivityAttributes(
            hostId: hostId,
            hostName: hostName.isEmpty ? "codexhost" : hostName
        )
        Task { [weak self] in
            for existing in activeActivities {
                await existing.end(nil, dismissalPolicy: .immediate)
            }
            do {
                let created = try Activity<CodexHostLiveActivityAttributes>.request(
                    attributes: attributes,
                    content: content,
                    pushType: .token
                )
                await MainActor.run {
                    self?.observeActivity(created)
                }
            } catch {
                // Live Activity creation can fail if disabled or background-restricted; push-to-start covers background starts.
            }
        }
    }

    func endAllActivities(immediate: Bool = true) {
        lastSyncedKey = nil
        let activeActivities = currentActiveActivities()
        guard !activeActivities.isEmpty else {
            onActivityTokenChange?("")
            return
        }
        let policy: ActivityUIDismissalPolicy = immediate
            ? .immediate
            : .after(Date().addingTimeInterval(90))
        Task { [weak self] in
            for activity in activeActivities {
                await activity.end(nil, dismissalPolicy: policy)
            }
            await MainActor.run {
                self?.onActivityTokenChange?("")
            }
        }
    }

    // MARK: - Private

    private func currentActiveActivities() -> [Activity<CodexHostLiveActivityAttributes>] {
        Activity<CodexHostLiveActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
    }

    private func observeActivity(_ activity: Activity<CodexHostLiveActivityAttributes>) {
        let activityId = activity.id
        guard perActivityTasks[activityId] == nil else { return }

        if let initialToken = activity.pushToken {
            let hex = ApnsTokenFormatting.hexString(from: initialToken)
            onActivityTokenChange?(hex)
        }

        let tokenTask = Task { [weak self] in
            for await tokenData in activity.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                let hex = ApnsTokenFormatting.hexString(from: tokenData)
                await MainActor.run {
                    self?.onActivityTokenChange?(hex)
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

        perActivityTasks[activityId] = (token: tokenTask, state: stateTask)
    }

    private func handleActivityEnded(id: String) {
        if let tasks = perActivityTasks.removeValue(forKey: id) {
            tasks.token.cancel()
            tasks.state.cancel()
        }
        if currentActiveActivities().isEmpty {
            lastSyncedKey = nil
            onActivityTokenChange?("")
        }
    }
}
