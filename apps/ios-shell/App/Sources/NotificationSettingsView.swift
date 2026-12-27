import CodexHostCore
import SwiftUI
import UserNotifications

struct NotificationSettingsView: View {
    @ObservedObject var appState: AppState
    @ObservedObject var pushManager: PushNotificationManager
    @Environment(\.dismiss) private var dismiss

    private var canSendTest: Bool {
        appState.activeHostID != nil
            && pushManager.preferences.enabled
            && pushManager.authorizationStatus != .denied
            && pushManager.testState != .sending
    }

    var body: some View {
        NavigationStack {
            Form {
                if pushManager.authorizationStatus == .denied {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            Label(
                                L10n.Notifications.deniedTitle,
                                systemImage: "bell.slash.fill"
                            )
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.orange)

                            Text(L10n.Notifications.deniedDescription)
                                .font(.footnote)
                                .foregroundStyle(.secondary)

                            Button {
                                pushManager.openSystemNotificationSettings()
                            } label: {
                                Text(L10n.Notifications.openSystemSettings)
                                    .font(.footnote.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section {
                    Toggle(
                        L10n.Notifications.allowTaskNotifications,
                        isOn: Binding(
                            get: { pushManager.preferences.enabled },
                            set: { pushManager.setNotificationsEnabled($0) }
                        )
                    )
                } footer: {
                    Text(L10n.Notifications.apnsFooter)
                }

                Section(L10n.Notifications.sectionAlertContent) {
                    Toggle(
                        L10n.Notifications.toggleNeedsAttention,
                        isOn: $pushManager.preferences.needsAttention
                    )
                    .disabled(!pushManager.preferences.enabled)

                    Toggle(
                        L10n.Notifications.toggleTaskFinished,
                        isOn: $pushManager.preferences.taskFinished
                    )
                    .disabled(!pushManager.preferences.enabled)
                }

                Section {
                    Toggle(
                        L10n.Notifications.toggleHideTitles,
                        isOn: $pushManager.preferences.hideTitles
                    )
                } header: {
                    Text(L10n.Notifications.sectionPrivacy)
                } footer: {
                    Text(L10n.Notifications.privacyFooter)
                }

                Section {
                    Toggle(
                        L10n.Notifications.toggleLiveActivities,
                        isOn: $pushManager.preferences.liveActivityEnabled
                    )

                    if !pushManager.areLiveActivitiesEnabled {
                        VStack(alignment: .leading, spacing: 8) {
                            Label(
                                L10n.Notifications.liveActivitiesDisabled,
                                systemImage: "exclamationmark.triangle.fill"
                            )
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.orange)

                            Button(L10n.Notifications.openSystemSettings) {
                                pushManager.openSystemAppSettings()
                            }
                            .font(.footnote.weight(.semibold))
                        }
                        .padding(.vertical, 2)
                    }
                } header: {
                    Text(L10n.Notifications.sectionLiveActivities)
                }

                Section(L10n.Notifications.sectionSystemAndTest) {
                    Button {
                        pushManager.openSystemNotificationSettings()
                    } label: {
                        HStack {
                            Text(L10n.Notifications.rowBannersSoundsBadges)
                                .foregroundStyle(.primary)
                            Spacer()
                            Text(L10n.Common.openSettings)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            Image(systemName: "arrow.up.forward")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                    }

                    Button {
                        pushManager.sendTestNotification()
                    } label: {
                        HStack {
                            Text(L10n.Notifications.actionSendTest)
                            Spacer()
                            if pushManager.testState == .sending {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                    }
                    .disabled(!canSendTest)

                    if pushManager.testState != .idle && pushManager.testState != .sending {
                        testFeedbackView
                    } else if appState.activeHostID == nil {
                        Text(L10n.Notifications.openSessionHint)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }

                    if shouldShowDiagnostics {
                        diagnosticsView
                    }
                }
            }
            .navigationTitle(L10n.Notifications.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.Common.done) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .onAppear {
                pushManager.refreshSystemPermissions()
            }
            .onDisappear {
                pushManager.resetTestState()
            }
        }
    }

    private var shouldShowDiagnostics: Bool {
        pushManager.preferences.enabled
            && (pushManager.lastRegistrationError != nil
                || pushManager.lastSyncError != nil
                || pushManager.alertToken == nil)
    }

    @ViewBuilder
    private var diagnosticsView: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let apnsError = pushManager.lastRegistrationError {
                Label(
                    L10n.Notifications.statusApnsError(apnsError),
                    systemImage: "exclamationmark.triangle.fill"
                )
                .font(.footnote)
                .foregroundStyle(.red)
            } else if let syncError = pushManager.lastSyncError {
                Label(
                    L10n.Notifications.statusSyncError(syncError),
                    systemImage: "exclamationmark.triangle.fill"
                )
                .font(.footnote)
                .foregroundStyle(.orange)
            } else if pushManager.alertToken == nil {
                Label(
                    L10n.Notifications.statusAwaitingToken,
                    systemImage: "clock"
                )
                .font(.footnote)
                .foregroundStyle(.secondary)
            }

            Text(L10n.Notifications.statusDiagnostics(pushManager.diagnosticSummary))
                .font(.caption2.monospaced())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private var testFeedbackView: some View {
        switch pushManager.testState {
        case .idle, .sending:
            EmptyView()
        case .succeeded(let sent):
            Label(
                sent > 0
                    ? L10n.Notifications.testSent
                    : L10n.Notifications.testAwaitingToken,
                systemImage: "checkmark.circle.fill"
            )
            .font(.footnote)
            .foregroundStyle(.green)
        case .failed(let reason):
            Label(
                localizedFailureReason(reason),
                systemImage: "exclamationmark.circle.fill"
            )
            .font(.footnote)
            .foregroundStyle(.red)
        }
    }

    private func localizedFailureReason(_ reason: String) -> String {
        switch reason {
        case "no_active_host":
            return L10n.Notifications.testErrorNoActiveHost
        case "notifications_disabled":
            return L10n.Notifications.testErrorDisabled
        case "timeout":
            return L10n.Notifications.testErrorTimeout
        case "gateway_address_blocked":
            return L10n.Notifications.testErrorGatewayAddressBlocked
        case "unknown":
            return L10n.Notifications.testErrorGeneric
        default:
            return L10n.Notifications.testErrorWithReason(reason)
        }
    }
}
