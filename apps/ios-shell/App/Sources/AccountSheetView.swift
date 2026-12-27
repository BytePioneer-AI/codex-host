import CodexHostCore
import SwiftUI

struct AccountAvatarView: View {
    let user: AccountUser
    let size: CGFloat

    var body: some View {
        Group {
            if let raw = user.avatarUrl, let url = URL(string: raw) {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .scaledToFill()
                    default:
                        monogram
                    }
                }
            } else {
                monogram
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }

    private var monogram: some View {
        ZStack {
            Circle()
                .fill(OnboardingStyle.accent.opacity(0.18))
            Text(user.initials)
                .font(.system(size: max(11, size * 0.42), weight: .semibold, design: .rounded))
                .foregroundStyle(OnboardingStyle.accent)
        }
    }
}

struct AccountSheetView: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var appState: AppState

    @State private var isConfirmingLogout = false
    @State private var isLoggingOut = false

    var body: some View {
        NavigationStack {
            List {
                if let user = appState.accountManager.user {
                    Section {
                        HStack(spacing: 14) {
                            AccountAvatarView(user: user, size: 52)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(user.displayName)
                                        .font(.headline)
                                        .lineLimit(1)
                                    if let tier = user.tier?.trimmingCharacters(in: .whitespacesAndNewlines),
                                       !tier.isEmpty,
                                       tier.lowercased() != "free" {
                                        Text(tier.uppercased())
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(OnboardingStyle.accent)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(OnboardingStyle.accent.opacity(0.14), in: Capsule())
                                    }
                                }
                                if let email = user.email, !email.isEmpty {
                                    Text(email)
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    }

                    let providers = user.formattedProviders
                    if !providers.isEmpty {
                        Section(L10n.Account.sectionProviders) {
                            ForEach(providers, id: \.self) { provider in
                                HStack {
                                    Label(provider, systemImage: providerSymbol(provider))
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    Text(L10n.Account.providerConnected)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }

                    Section {
                        Button {
                            appState.accountManager.openAccountManagementWebPage()
                        } label: {
                            HStack {
                                Label(L10n.Account.manageInBrowser, systemImage: "safari")
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Button {
                            Task {
                                await appState.refreshAccountDevices()
                            }
                        } label: {
                            HStack {
                                Label(L10n.Account.refreshDevices, systemImage: "arrow.clockwise")
                                Spacer()
                                if appState.accountManager.isLoadingDevices {
                                    ProgressView()
                                        .controlSize(.small)
                                }
                            }
                        }
                        .disabled(appState.accountManager.isLoadingDevices)
                    }

                    Section {
                        Button(role: .destructive) {
                            isConfirmingLogout = true
                        } label: {
                            HStack {
                                Label(L10n.Account.signOut, systemImage: "rectangle.portrait.and.arrow.right")
                                if isLoggingOut {
                                    Spacer()
                                    ProgressView()
                                        .controlSize(.small)
                                }
                            }
                        }
                        .disabled(isLoggingOut)
                    } footer: {
                        Text(L10n.Account.signOutFooter)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(L10n.Account.manageTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.Common.done) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .confirmationDialog(
                L10n.Account.signOutConfirmTitle,
                isPresented: $isConfirmingLogout,
                titleVisibility: .visible
            ) {
                Button(L10n.Account.signOut, role: .destructive) {
                    isLoggingOut = true
                    Task {
                        await appState.logoutAccount()
                        isLoggingOut = false
                        dismiss()
                    }
                }
                Button(L10n.Common.cancel, role: .cancel) {}
            } message: {
                Text(L10n.Account.signOutConfirmMessage)
            }
        }
    }

    private func providerSymbol(_ provider: String) -> String {
        switch provider.lowercased() {
        case "apple": return "apple.logo"
        case "github": return "chevron.left.forwardslash.chevron.right"
        case "google": return "globe"
        default: return "person.crop.circle"
        }
    }
}
