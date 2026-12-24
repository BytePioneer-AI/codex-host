import SwiftUI

struct EmptyHostListView: View {
    @ObservedObject var appState: AppState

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
                        Text(L10n.HostList.emptyTitle)
                            .font(.title2.bold())
                        Text(L10n.HostList.emptyDescription)
                            .font(.subheadline)
                            .foregroundStyle(.primary.opacity(0.68))
                        OnboardingButton(title: L10n.HostList.addComputer, symbol: "qrcode.viewfinder") {
                            appState.presentPairNewHost()
                        }
                        .padding(.top, 12)
                        Button(L10n.Onboarding.guide) {
                            appState.onboardingStep = .welcome
                        }
                        .font(.subheadline.weight(.medium))
                        .tint(OnboardingStyle.accent)
                        .frame(minHeight: 44)
                    }
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 22)
                    .padding(.top, 24)
                    .padding(.bottom, 10)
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
}
