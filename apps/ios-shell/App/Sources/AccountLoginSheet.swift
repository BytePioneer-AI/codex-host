import CodexHostCore
import SwiftUI
import UIKit

struct AccountLoginSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var accountManager: AccountManager

    @State private var copiedCode = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 22) {
                    headerIcon

                    switch accountManager.loginState {
                    case .idle, .starting:
                        startingContent
                    case .awaitingApproval(let started):
                        awaitingApprovalContent(started)
                    case .approved:
                        approvedContent
                    case .failed(let message):
                        failedContent(message)
                    }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 28)
                .frame(maxWidth: 460)
                .frame(maxWidth: .infinity)
            }
            .background(OnboardingStyle.background.ignoresSafeArea())
            .navigationTitle(L10n.Account.loginTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.Common.cancel) {
                        accountManager.cancelDeviceLogin()
                        dismiss()
                    }
                }
            }
            .onAppear {
                switch accountManager.loginState {
                case .idle:
                    accountManager.startDeviceLogin()
                case .approved where !accountManager.isSignedIn:
                    accountManager.cancelDeviceLogin()
                    accountManager.startDeviceLogin()
                default:
                    break
                }
            }
            .onDisappear {
                if case .approved = accountManager.loginState {
                    return
                }
                accountManager.cancelDeviceLogin()
            }
            .onChange(of: accountManager.loginState) { _, next in
                if case .approved = next {
                    let feedback = UINotificationFeedbackGenerator()
                    feedback.notificationOccurred(.success)
                    dismiss()
                }
            }
        }
    }

    private var headerIcon: some View {
        ZStack {
            Circle()
                .fill(OnboardingStyle.accent.opacity(0.14))
                .frame(width: 68, height: 68)
            Image(systemName: "person.badge.key.fill")
                .font(.system(size: 30, weight: .semibold))
                .foregroundStyle(OnboardingStyle.accent)
        }
        .accessibilityHidden(true)
    }

    private var startingContent: some View {
        VStack(spacing: 14) {
            Text(L10n.Account.loginStarting)
                .font(.headline)
            Text(L10n.Account.loginSubtitle)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            ProgressView()
                .controlSize(.regular)
                .padding(.top, 8)
        }
    }

    private func awaitingApprovalContent(_ started: DeviceCodeStartResponse) -> some View {
        VStack(spacing: 20) {
            VStack(spacing: 8) {
                Text(L10n.Account.loginVerifyTitle)
                    .font(.title3.bold())
                    .multilineTextAlignment(.center)
                Text(L10n.Account.loginVerifyDescription)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

            VStack(spacing: 12) {
                Text(L10n.Account.loginCodeLabel)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .textCase(.uppercase)

                Text(started.userCode)
                    .font(.system(size: 30, weight: .bold, design: .monospaced))
                    .tracking(3)
                    .foregroundStyle(.primary)
                    .minimumScaleFactor(0.75)
                    .lineLimit(1)
                    .textSelection(.enabled)

                Button {
                    copyUserCode(started.userCode)
                } label: {
                    Label(
                        copiedCode ? L10n.Account.codeCopied : L10n.Account.copyCode,
                        systemImage: copiedCode ? "checkmark" : "doc.on.doc"
                    )
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(OnboardingStyle.accent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(OnboardingStyle.accent.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .padding(.horizontal, 16)
            .onboardingGlass(in: RoundedRectangle(cornerRadius: 22))

            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text(L10n.Account.loginWaitingBrowser)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            VStack(spacing: 10) {
                OnboardingButton(
                    title: L10n.Account.reopenBrowser,
                    symbol: "safari"
                ) {
                    accountManager.reopenLoginBrowser()
                }

                Button(L10n.Common.cancel) {
                    accountManager.cancelDeviceLogin()
                    dismiss()
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
                .frame(minHeight: 40)
            }
            .padding(.top, 4)
        }
    }

    private var approvedContent: some View {
        VStack(spacing: 12) {
            Image(systemName: "checkmark.circle.fill")
                .font(.largeTitle)
                .foregroundStyle(.green)
            Text(L10n.Account.loginApproved)
                .font(.headline)
        }
    }

    private func failedContent(_ message: String) -> some View {
        VStack(spacing: 16) {
            Text(L10n.Account.loginFailedTitle)
                .font(.title3.bold())
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            OnboardingButton(
                title: L10n.Common.retry,
                symbol: "arrow.clockwise"
            ) {
                accountManager.startDeviceLogin()
            }
            .padding(.top, 6)
        }
    }

    private func copyUserCode(_ code: String) {
        UIPasteboard.general.string = code
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        copiedCode = true
        Task {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            copiedCode = false
        }
    }
}
