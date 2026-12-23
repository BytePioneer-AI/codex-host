import CodexHostCore
import SwiftUI
import UserNotifications

struct NotificationSettingsView: View {
    @ObservedObject var appState: AppState
    @ObservedObject var pushManager: PushNotificationManager
    @Environment(\.dismiss) private var dismiss

    private var isChinese: Bool {
        Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
    }

    private func L(_ en: String, _ zh: String) -> String {
        isChinese ? zh : en
    }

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
                                L("System Notifications Disabled", "系统通知权限已关闭"),
                                systemImage: "bell.slash.fill"
                            )
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.orange)

                            Text(
                                L(
                                    "Allow notifications for codexhost in iOS Settings to receive lock-screen alerts when tasks need you or finish.",
                                    "请在 iOS 系统设置中为 codexhost 开启通知权限，以便在任务需要处理或结束时接收锁屏提醒。"
                                )
                            )
                            .font(.footnote)
                            .foregroundStyle(.secondary)

                            Button {
                                pushManager.openSystemNotificationSettings()
                            } label: {
                                Text(L("Open System Settings", "打开系统设置"))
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
                        L("Allow Task Notifications", "允许任务通知"),
                        isOn: Binding(
                            get: { pushManager.preferences.enabled },
                            set: { pushManager.setNotificationsEnabled($0) }
                        )
                    )
                } footer: {
                    Text(
                        L(
                            "Delivered via Apple Push Notification service even when codexhost is in the background or closed.",
                            "通过 Apple 推送服务（APNs）送达，锁屏或关闭 App 后也能及时收到提醒。"
                        )
                    )
                }

                Section(L("Alert Content", "提醒内容")) {
                    Toggle(
                        L("Needs Attention (Approvals & Questions)", "需要我处理时（审批 / 提问）"),
                        isOn: $pushManager.preferences.needsAttention
                    )
                    .disabled(!pushManager.preferences.enabled)

                    Toggle(
                        L("Task Finished (Completed & Failed)", "任务结束时（完成 / 失败）"),
                        isOn: $pushManager.preferences.taskFinished
                    )
                    .disabled(!pushManager.preferences.enabled)
                }

                Section {
                    Toggle(
                        L("Hide Session Titles", "隐藏会话标题"),
                        isOn: $pushManager.preferences.hideTitles
                    )
                } header: {
                    Text(L("Privacy", "隐私"))
                } footer: {
                    Text(
                        L(
                            "Replaces session titles with generic status text on both lock-screen alerts and Live Activities.",
                            "开启后，锁屏推送和灵动岛都会隐藏具体会话标题，仅显示通用状态提示。"
                        )
                    )
                }

                Section {
                    Toggle(
                        L("Dynamic Island & Lock Screen", "灵动岛与锁屏实时活动"),
                        isOn: $pushManager.preferences.liveActivityEnabled
                    )

                    if !pushManager.areLiveActivitiesEnabled {
                        VStack(alignment: .leading, spacing: 8) {
                            Label(
                                L("Live Activities are disabled in iOS Settings.", "系统未开启实时活动权限。"),
                                systemImage: "exclamationmark.triangle.fill"
                            )
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.orange)

                            Button(L("Open System Settings", "打开系统设置")) {
                                pushManager.openSystemAppSettings()
                            }
                            .font(.footnote.weight(.semibold))
                        }
                        .padding(.vertical, 2)
                    }
                } header: {
                    Text(L("Live Activities", "灵动岛"))
                }

                Section(L("System & Test", "系统与测试")) {
                    Button {
                        pushManager.openSystemNotificationSettings()
                    } label: {
                        HStack {
                            Text(L("Banners, Sounds & Badges", "横幅、声音与角标"))
                                .foregroundStyle(.primary)
                            Spacer()
                            Text(L("Open Settings", "打开系统设置"))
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
                            Text(L("Send Test Notification", "发送测试通知"))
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
                        Text(
                            L(
                                "Open a paired computer session to send a test push.",
                                "进入任意已配对电脑的会话后即可发送测试通知。"
                            )
                        )
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle(L("Notifications", "通知"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L("Done", "完成")) {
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

    @ViewBuilder
    private var testFeedbackView: some View {
        switch pushManager.testState {
        case .idle, .sending:
            EmptyView()
        case .succeeded(let sent):
            Label(
                sent > 0
                    ? L("Test notification sent.", "测试通知已发送。")
                    : L("Request accepted, awaiting device token sync.", "请求已受理，等待设备令牌同步。"),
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
            return L("Connect to a paired computer first.", "请先连接到一台已配对电脑。")
        case "notifications_disabled":
            return L("Enable task notifications first.", "请先开启任务通知。")
        case "timeout":
            return L("No response from the computer. Update codexhost on your computer and try again.", "电脑端未响应，请确认电脑端 codexhost 已更新后重试。")
        default:
            return L("Test notification failed: \(reason)", "测试通知发送失败：\(reason)")
        }
    }
}
