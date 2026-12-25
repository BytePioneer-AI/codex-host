import SwiftUI

enum OnboardingStyle {
    static let background = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 9/255, green: 14/255, blue: 22/255, alpha: 1)
            : UIColor(red: 244/255, green: 247/255, blue: 250/255, alpha: 1)
    })

    static let accent = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.40, green: 0.89, blue: 0.82, alpha: 1)
            : UIColor(red: 0.01, green: 0.41, blue: 0.39, alpha: 1)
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
                        colors: [Color(red: 0.04, green: 0.52, blue: 0.48),
                                 Color(red: 0.01, green: 0.39, blue: 0.40)],
                        startPoint: .topLeading, endPoint: .bottomTrailing
                    ))
                    .overlay { Capsule().strokeBorder(.white.opacity(0.28), lineWidth: 0.8) }
                    .shadow(color: .teal.opacity(0.22), radius: 10, y: 5)
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}
