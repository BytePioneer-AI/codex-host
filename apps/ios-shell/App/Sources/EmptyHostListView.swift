import SwiftUI

struct EmptyHostListView: View {
    @ObservedObject var appState: AppState

    private var isSignedIn: Bool {
        appState.accountManager.isSignedIn
    }

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    Image(decorative: "OnboardingConnect")
                        .resizable()
                        .scaledToFill()
                        .frame(maxWidth: .infinity)
                        .frame(height: min(230, max(202, proxy.size.height * 0.34)))
                        .clipped()
                        .mask {
                            LinearGradient(
                                stops: [
                                    .init(color: .black, location: 0),
                                    .init(color: .black, location: 0.78),
                                    .init(color: .clear, location: 1),
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                        }
                    VStack(spacing: 12) {
                        if isSignedIn {
                            signedInEmptyContent
                        } else {
                            signedOutEmptyContent
                        }
                    }
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 22)
                    .padding(.top, 24)
                    .padding(.bottom, 12)
                }
                .frame(maxWidth: 420)
                .clipShape(.rect(cornerRadius: 30))
                .onboardingGlass(in: RoundedRectangle(cornerRadius: 30))
                .padding(22)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(OnboardingStyle.background.ignoresSafeArea())
    }

    @ViewBuilder
    private var signedOutEmptyContent: some View {
        Text(L10n.HostList.emptyTitle)
            .font(.title2.bold())
        Text(L10n.HostList.emptyDescription)
            .font(.subheadline)
            .foregroundStyle(.primary.opacity(0.68))

        OnboardingButton(
            title: L10n.Account.signInCodexHost,
            symbol: "person.crop.circle.badge.checkmark"
        ) {
            appState.isShowingAccountLogin = true
        }
        .padding(.top, 12)

        Button {
            appState.presentPairNewHost()
        } label: {
            Text(L10n.Onboarding.continueWithoutAccount)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(OnboardingStyle.accent)
                .frame(maxWidth: .infinity, minHeight: 42)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        Button(L10n.Onboarding.guide) {
            appState.onboardingStep = .welcome
        }
        .font(.footnote.weight(.medium))
        .foregroundStyle(.secondary)
        .frame(minHeight: 34)
    }

    @ViewBuilder
    private var signedInEmptyContent: some View {
        Text(L10n.HostList.emptySignedInTitle)
            .font(.title2.bold())
        Text(L10n.HostList.emptySignedInDescription)
            .font(.subheadline)
            .foregroundStyle(.primary.opacity(0.68))

        if let error = appState.accountManager.devicesError {
            Text(error)
                .font(.caption)
                .foregroundStyle(.red)
                .padding(.top, 4)
        }

        OnboardingButton(
            title: L10n.Account.refreshDevices,
            symbol: "arrow.clockwise"
        ) {
            Task {
                await appState.refreshAccountDevices()
            }
        }
        .padding(.top, 12)
        .disabled(appState.accountManager.isLoadingDevices)

        Button {
            appState.presentPairNewHost()
        } label: {
            Text(L10n.HostList.addComputerManualFallback)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(OnboardingStyle.accent)
                .frame(maxWidth: .infinity, minHeight: 42)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
