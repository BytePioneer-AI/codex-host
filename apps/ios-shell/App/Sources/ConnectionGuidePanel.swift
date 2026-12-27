import SwiftUI
import UserNotifications

struct ConnectionGuidePanel: View {
    @ObservedObject var pushManager: PushNotificationManager
    let compact: Bool

    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var enablingInSettings = false

    var body: some View {
        VStack(spacing: 0) {
            row("person.badge.key", title: L10n.Onboarding.accountTitle, detail: L10n.Onboarding.accountDetail)
            Divider().padding(.leading, 38)
            row("bell.badge", title: L10n.Onboarding.alertsTitle, detail: L10n.Onboarding.alertsDetail, alerts: true)
            Divider().padding(.leading, 38)
            row("qrcode", title: L10n.Onboarding.permissionsTitle, detail: L10n.Onboarding.permissionsDetail)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 3)
        .onboardingGlass(in: RoundedRectangle(cornerRadius: 24))
        .onAppear { pushManager.refreshSystemPermissions() }
        .onChange(of: pushManager.authorizationStatus) { _, status in
            guard enablingInSettings, status == .authorized else { return }
            enablingInSettings = false
            pushManager.setNotificationsEnabled(true)
        }
    }

    private func row(_ symbol: String, title: String, detail: String, alerts: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .font(.title3.weight(.medium))
                .foregroundStyle(OnboardingStyle.accent)
                .frame(width: 26)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: compact ? 4 : 5) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(compact ? .subheadline.weight(.semibold) : .headline)
                    Spacer(minLength: 0)
                    if alerts && !typeSize.isAccessibilitySize {
                        notificationControl
                    }
                }
                Text(detail)
                    .font(compact ? .footnote : .subheadline)
                    .lineSpacing(compact ? 1 : 2)
                    .foregroundStyle(.primary.opacity(0.68))
                    .fixedSize(horizontal: false, vertical: true)
                if alerts && typeSize.isAccessibilitySize {
                    notificationControl
                }
            }
        }
        .padding(.vertical, compact ? 8 : 15)
    }

    @ViewBuilder
    private var notificationControl: some View {
        if pushManager.notificationsEnabled {
            HStack(spacing: 4) {
                Text(L10n.Onboarding.enabled)
                Image(systemName: "checkmark")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(OnboardingStyle.accent)
            .padding(.horizontal, 10)
            .frame(minHeight: 28)
            .background(OnboardingStyle.accent.opacity(0.11), in: Capsule())
            .fixedSize()
        } else {
            let denied = pushManager.authorizationStatus == .denied
            Button {
                if denied {
                    enablingInSettings = true
                    pushManager.openSystemNotificationSettings()
                } else {
                    pushManager.setNotificationsEnabled(true)
                }
            } label: {
                Text(denied ? L10n.Onboarding.settings : L10n.Onboarding.enable)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(OnboardingStyle.accent)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 28)
                    .background(OnboardingStyle.accent.opacity(0.13), in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .fixedSize()
            .padding(.vertical, -8)
        }
    }
}
