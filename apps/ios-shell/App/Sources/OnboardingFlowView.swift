import SwiftUI

struct OnboardingFlowView: View {
    @ObservedObject var appState: AppState
    let step: AppState.OnboardingStep

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isWelcome: Bool { step == .welcome }

    var body: some View {
        GeometryReader { proxy in
            let height = proxy.size.height + proxy.safeAreaInsets.top
            let compact = height < 720
            let width = min(proxy.size.width, 540)
            ScrollView {
                VStack(spacing: 0) {
                    illustration(
                        width: width,
                        height: min(width * (isWelcome ? 1.15 : 0.81),
                                    max(200, height * (isWelcome ? 0.55 : 0.35))),
                        topInset: proxy.safeAreaInsets.top
                    )
                    if isWelcome {
                        welcome(compact: compact)
                    } else {
                        connect(compact: compact)
                    }
                }
                .frame(width: width)
                .frame(minHeight: height)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicators(.hidden)
            .ignoresSafeArea(edges: .top)
            .id(step)
            .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.98)))
        }
        .background(OnboardingStyle.background.ignoresSafeArea())
    }

    private func illustration(width: CGFloat, height: CGFloat, topInset: CGFloat) -> some View {
        let topClearance = isWelcome ? 0 : max(0, topInset - 32)
        return Image(decorative: isWelcome ? "OnboardingHero" : "OnboardingConnect")
            .resizable()
            .scaledToFill()
            .frame(width: width, height: height)
            .clipped()
            .mask {
                LinearGradient(
                    stops: [.init(color: topClearance > 0 ? .clear : .black, location: 0),
                            .init(color: .black, location: 0.10),
                            .init(color: .black, location: 0.83),
                            .init(color: .clear, location: 1)],
                    startPoint: .top, endPoint: .bottom
                )
            }
            .padding(.top, topClearance)
            .overlay(alignment: .top) {
                HStack {
                    if isWelcome {
                        progress
                        Spacer()
                        Button {
                            appState.completeOnboarding()
                        } label: {
                            Text(L10n.Onboarding.skip)
                                .font(.subheadline.weight(.medium))
                                .padding(.horizontal, 17)
                                .frame(minHeight: 36)
                                .onboardingGlass(in: Capsule(), interactive: true)
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                    } else {
                        Button {
                            changeStep(.welcome)
                        } label: {
                            Image(systemName: "chevron.backward")
                                .font(.body.weight(.semibold))
                                .frame(width: 40, height: 40)
                                .onboardingGlass(in: Circle(), interactive: true)
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(L10n.Onboarding.back)
                        Spacer()
                        progress
                    }
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 20)
                .padding(.top, topInset + 6)
            }
    }

    private var progress: some View {
        HStack(spacing: 5) {
            ForEach(1...2, id: \.self) { index in
                let current = index == (isWelcome ? 1 : 2)
                Capsule()
                    .fill(current ? OnboardingStyle.accent : Color.secondary.opacity(0.4))
                    .frame(width: current ? 21 : 6, height: 6)
            }
        }
        .padding(10)
        .onboardingGlass(in: Capsule())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L10n.Onboarding.step(isWelcome ? 1 : 2))
    }

    private func welcome(compact: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                ForEach(["AgentBadgeCodex", "AgentBadgeClaude", "AgentBadgeAntigravity",
                         "AgentBadgeCursor", "AgentBadgeOpenCode", "AgentBadgePi"], id: \.self) { name in
                    Image(decorative: name)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 26, height: 26)
                        .clipShape(.rect(cornerRadius: 6))
                }
            }
            .padding(.horizontal, 17)
            .padding(.vertical, 12)
            .onboardingGlass(in: Capsule())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L10n.Onboarding.agents)
            .padding(.top, -39)

            Spacer(minLength: compact ? 20 : 28)
            Text(L10n.Onboarding.welcome)
                .font(compact ? .title.bold() : .largeTitle.bold())
                .tracking(-0.9)
                .minimumScaleFactor(0.85)
                .accessibilityAddTraits(.isHeader)
            Text(L10n.Onboarding.summary)
                .font(.body)
                .lineSpacing(4)
                .foregroundStyle(.primary.opacity(0.68))
                .frame(maxWidth: 340)
                .padding(.top, 13)
            Spacer(minLength: 22)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { trustLabels }
                VStack(alignment: .leading, spacing: 8) { trustLabels }
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(.primary.opacity(0.68))
            .padding(.bottom, compact ? 22 : 32)
            OnboardingButton(title: L10n.Onboarding.start, symbol: "desktopcomputer") {
                changeStep(.connect)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 20)
        .padding(.bottom, compact ? 18 : 14)
    }

    @ViewBuilder
    private var trustLabels: some View {
        trustLabel(L10n.Onboarding.noAccount, symbol: "person.crop.circle.badge.checkmark")
        trustLabel(L10n.Onboarding.relay, symbol: "lock.shield")
        trustLabel(L10n.Onboarding.local, symbol: "internaldrive")
    }

    private func trustLabel(_ title: String, symbol: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).foregroundStyle(OnboardingStyle.accent)
            Text(title)
        }
    }

    private func connect(compact: Bool) -> some View {
        VStack(spacing: 0) {
            Text(L10n.Onboarding.connect)
                .font(compact ? .title2.bold() : .title.bold())
                .tracking(-0.6)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
                .padding(.top, compact ? 0 : 6)
            Spacer(minLength: compact ? 12 : 18)
            ConnectionGuidePanel(pushManager: appState.pushManager, compact: compact)
            Spacer(minLength: compact ? 16 : 22)
            OnboardingButton(
                title: L10n.Account.signInCodexHost,
                symbol: "person.crop.circle.badge.checkmark"
            ) {
                appState.isShowingAccountLogin = true
            }
            Button {
                pair(.scan)
            } label: {
                Text(L10n.Onboarding.continueWithoutAccount)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(OnboardingStyle.accent)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.top, compact ? 4 : 8)
        }
        .padding(.horizontal, 20)
        .padding(.bottom, compact ? 2 : 6)
    }

    private func changeStep(_ next: AppState.OnboardingStep) {
        withAnimation(.easeInOut(duration: reduceMotion ? 0.15 : 0.32)) {
            appState.onboardingStep = next
        }
    }

    private func pair(_ mode: PairHostView.Mode) {
        appState.completeOnboarding()
        appState.presentPairNewHost(initialMode: mode)
    }
}
