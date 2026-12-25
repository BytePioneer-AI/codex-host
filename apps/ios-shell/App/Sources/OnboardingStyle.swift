import SwiftUI

enum OnboardingStyle {
    static let background = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 9/255, green: 14/255, blue: 22/255, alpha: 1)
            : UIColor(red: 244/255, green: 247/255, blue: 250/255, alpha: 1)
    })

    static let accent = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.53, green: 0.72, blue: 0.91, alpha: 1)
            : UIColor(red: 0.15, green: 0.33, blue: 0.50, alpha: 1)
    })

    static let buttonTop = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.21, green: 0.42, blue: 0.64, alpha: 1)
            : UIColor(red: 0.16, green: 0.34, blue: 0.52, alpha: 1)
    })

    static let buttonBottom = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.15, green: 0.32, blue: 0.51, alpha: 1)
            : UIColor(red: 0.11, green: 0.25, blue: 0.41, alpha: 1)
    })
}

extension View {
    @ViewBuilder
    func onboardingGlass<S: InsettableShape>(in shape: S, interactive: Bool = false) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), interactive {
            glassEffect(.regular.interactive(), in: shape)
        } else {
            onboardingMaterial(in: shape)
        }
        #else
        onboardingMaterial(in: shape)
        #endif
    }

    private func onboardingMaterial<S: InsettableShape>(in shape: S) -> some View {
        background {
            shape.fill(.regularMaterial)
                .overlay {
                    shape.strokeBorder(
                        LinearGradient(colors: [.white.opacity(0.55), .primary.opacity(0.09)],
                                       startPoint: .top, endPoint: .bottom),
                        lineWidth: 0.6
                    )
                }
                .shadow(color: .black.opacity(0.09), radius: 14, y: 6)
        }
    }
}

struct OnboardingButton: View {
    let title: String
    let symbol: String
    let action: () -> Void

    var body: some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            HStack(spacing: 9) {
                Image(systemName: symbol)
                Text(title)
            }
            .font(.headline)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 54)
            .foregroundStyle(.white)
            .background {
                Capsule()
                    .fill(LinearGradient(
                        colors: [OnboardingStyle.buttonTop, OnboardingStyle.buttonBottom],
                        startPoint: .topLeading, endPoint: .bottomTrailing
                    ))
                    .overlay { Capsule().strokeBorder(.white.opacity(0.26), lineWidth: 0.8) }
                    .shadow(color: Color(red: 0.13, green: 0.29, blue: 0.47).opacity(0.28), radius: 10, y: 5)
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}
