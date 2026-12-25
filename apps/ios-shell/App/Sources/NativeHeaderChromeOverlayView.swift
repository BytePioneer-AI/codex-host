import CodexHostCore
import SwiftUI
import UIKit

@MainActor
final class NativeHeaderChromeModel: ObservableObject {
    @Published private(set) var isVisible = false
    @Published private(set) var renderedLeading: NativeHeaderChromeLeading?
    @Published private(set) var renderedTrailing: NativeHeaderChromeTrailing?

    private(set) var state: NativeHeaderChromeState = .hidden

    func update(_ nextState: NativeHeaderChromeState) {
        guard nextState != state else { return }
        state = nextState
        if nextState.visible {
            renderedLeading = nextState.leading
            renderedTrailing = nextState.trailing
            isVisible = true
        } else {
            // Preserve the last rendered geometry during the brief fade-out animation.
            isVisible = false
        }
    }

    func hideImmediately() {
        state = .hidden
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            isVisible = false
            renderedLeading = nil
            renderedTrailing = nil
        }
    }
}

final class PassThroughHeaderChromeContainerView: UIView {
    var hitRects: [CGRect] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard !isHidden, isUserInteractionEnabled, alpha > 0.01, !hitRects.isEmpty else {
            return false
        }
        return hitRects.contains { $0.contains(point) }
    }
}

struct NativeHeaderChromeOverlayView: View {
    @ObservedObject var model: NativeHeaderChromeModel
    let onAction: (NativeHeaderChromeAction) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let minHitTargetSize: CGFloat = 44
    private static let iconPointSize: CGFloat = 15.5

    var body: some View {
        ZStack(alignment: .topLeading) {
            #if compiler(>=6.2)
            if #available(iOS 26.0, *), !reduceTransparency {
                GlassEffectContainer(spacing: 8) {
                    controlsLayer(useLiquidGlass: true)
                }
            } else {
                controlsLayer(useLiquidGlass: false)
            }
            #else
            controlsLayer(useLiquidGlass: false)
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .ignoresSafeArea()
        .allowsHitTesting(model.isVisible)
    }

    @ViewBuilder
    private func controlsLayer(useLiquidGlass: Bool) -> some View {
        // Hidden controls leave the hierarchy instead of fading to opacity 0: Liquid Glass
        // inside a GlassEffectContainer is composited by the container and keeps drawing
        // through an `.opacity(0)` on the child, which left the buttons floating over the
        // phone drawer and the Settings sheet.
        ZStack(alignment: .topLeading) {
            if model.isVisible, let leading = model.renderedLeading {
                leadingControl(leading, useLiquidGlass: useLiquidGlass)
                    .position(x: leading.rect.midX, y: leading.rect.midY)
                    .transition(.opacity)
            }

            if model.isVisible, let trailing = model.renderedTrailing {
                trailingControl(trailing, useLiquidGlass: useLiquidGlass)
                    .position(x: trailing.rect.midX, y: trailing.rect.midY)
                    .transition(.opacity)
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: model.isVisible)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder
    private func leadingControl(
        _ leading: NativeHeaderChromeLeading,
        useLiquidGlass: Bool
    ) -> some View {
        let visualWidth = CGFloat(leading.rect.width)
        let visualHeight = CGFloat(leading.rect.height)
        let hitWidth = max(visualWidth, Self.minHitTargetSize)
        let hitHeight = max(visualHeight, Self.minHitTargetSize)

        let button = Button {
            onAction(.leftSidebar)
        } label: {
            ZStack {
                circleVisualSurface(
                    symbolName: "sidebar.left",
                    width: visualWidth,
                    height: visualHeight,
                    active: false,
                    useLiquidGlass: useLiquidGlass
                )
                .overlay(alignment: .topTrailing) {
                    if let indicator = leading.indicator {
                        indicatorDot(indicator)
                            .offset(x: -0.5, y: 0.5)
                    }
                }
            }
            .frame(width: hitWidth, height: hitHeight)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(leading.explicitLabel ?? L10n.HeaderChrome.openSidebar)

        if useLiquidGlass {
            button.buttonStyle(.plain)
        } else {
            button.buttonStyle(
                FrostedCircleButtonStyle(
                    visualWidth: visualWidth,
                    visualHeight: visualHeight,
                    colorScheme: colorScheme,
                    reduceMotion: reduceMotion
                )
            )
        }
    }

    @ViewBuilder
    private func trailingControl(
        _ trailing: NativeHeaderChromeTrailing,
        useLiquidGlass: Bool
    ) -> some View {
        if trailing.buttons.count == 1, let single = trailing.buttons.first {
            trailingSingleButton(
                single,
                rect: trailing.rect,
                useLiquidGlass: useLiquidGlass
            )
        } else if trailing.buttons.count >= 2 {
            trailingCapsuleControl(
                buttons: Array(trailing.buttons.prefix(2)),
                rect: trailing.rect,
                useLiquidGlass: useLiquidGlass
            )
        }
    }

    @ViewBuilder
    private func trailingSingleButton(
        _ buttonModel: NativeHeaderChromeTrailingButton,
        rect: NativeHeaderChromeRect,
        useLiquidGlass: Bool
    ) -> some View {
        let visualWidth = CGFloat(rect.width)
        let visualHeight = CGFloat(rect.height)
        let hitWidth = max(visualWidth, Self.minHitTargetSize)
        let hitHeight = max(visualHeight, Self.minHitTargetSize)

        let button = Button {
            onAction(buttonModel.id.action)
        } label: {
            ZStack {
                circleVisualSurface(
                    symbolName: symbolName(for: buttonModel.id),
                    width: visualWidth,
                    height: visualHeight,
                    active: buttonModel.active,
                    useLiquidGlass: useLiquidGlass
                )
            }
            .frame(width: hitWidth, height: hitHeight)
            .contentShape(Rectangle())
        }
        .disabled(buttonModel.disabled)
        .opacity(buttonModel.disabled ? 0.38 : 1.0)
        .accessibilityLabel(localizedTrailingLabel(for: buttonModel))
        .accessibilityAddTraits(buttonModel.active ? .isSelected : [])

        if useLiquidGlass {
            button.buttonStyle(.plain)
        } else {
            button.buttonStyle(
                FrostedCircleButtonStyle(
                    visualWidth: visualWidth,
                    visualHeight: visualHeight,
                    colorScheme: colorScheme,
                    reduceMotion: reduceMotion
                )
            )
        }
    }

    @ViewBuilder
    private func trailingCapsuleControl(
        buttons: [NativeHeaderChromeTrailingButton],
        rect: NativeHeaderChromeRect,
        useLiquidGlass: Bool
    ) -> some View {
        let visualWidth = CGFloat(rect.width)
        let visualHeight = CGFloat(rect.height)
        let hitWidth = max(visualWidth, Self.minHitTargetSize)
        let hitHeight = max(visualHeight, Self.minHitTargetSize)

        if useLiquidGlass {
            ZStack {
                // Expand vertical tap area to 44pt behind the 36pt glass capsule so
                // taps near the top/bottom edges inside PassThrough hitRects never drop.
                HStack(spacing: 0) {
                    ForEach(buttons) { buttonModel in
                        Button {
                            onAction(buttonModel.id.action)
                        } label: {
                            Color.clear
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(buttonModel.disabled)
                        .accessibilityHidden(true)
                    }
                }
                .frame(width: hitWidth, height: hitHeight)

                capsuleInteractiveContent(
                    buttons: buttons,
                    visualWidth: visualWidth,
                    visualHeight: visualHeight,
                    hitHeight: visualHeight,
                    useLiquidGlass: true
                )
            }
            .frame(width: hitWidth, height: hitHeight)
        } else {
            ZStack {
                frostedOrOpaqueSurface(shape: Capsule())
                    .frame(width: visualWidth, height: visualHeight)

                capsuleInteractiveContent(
                    buttons: buttons,
                    visualWidth: visualWidth,
                    visualHeight: visualHeight,
                    hitHeight: hitHeight,
                    useLiquidGlass: false
                )
            }
            .frame(width: hitWidth, height: hitHeight)
        }
    }

    @ViewBuilder
    private func capsuleInteractiveContent(
        buttons: [NativeHeaderChromeTrailingButton],
        visualWidth: CGFloat,
        visualHeight: CGFloat,
        hitHeight: CGFloat,
        useLiquidGlass: Bool
    ) -> some View {
        let segmentWidth = visualWidth / CGFloat(max(buttons.count, 1))
        let row = HStack(spacing: 0) {
            ForEach(buttons) { buttonModel in
                Button {
                    onAction(buttonModel.id.action)
                } label: {
                    Image(systemName: symbolName(for: buttonModel.id))
                        .font(.system(size: Self.iconPointSize, weight: .medium))
                        .foregroundStyle(iconForegroundStyle(active: buttonModel.active))
                        .frame(width: segmentWidth, height: visualHeight)
                        .frame(height: hitHeight)
                        .contentShape(Rectangle())
                }
                .buttonStyle(
                    CapsuleSegmentButtonStyle(
                        segmentWidth: segmentWidth,
                        visualHeight: visualHeight,
                        colorScheme: colorScheme,
                        reduceMotion: reduceMotion
                    )
                )
                .disabled(buttonModel.disabled)
                .opacity(buttonModel.disabled ? 0.38 : 1.0)
                .accessibilityLabel(localizedTrailingLabel(for: buttonModel))
                .accessibilityAddTraits(buttonModel.active ? .isSelected : [])
            }
        }
        .frame(width: visualWidth, height: hitHeight)

        #if compiler(>=6.2)
        if #available(iOS 26.0, *), useLiquidGlass {
            row
                .frame(width: visualWidth, height: visualHeight)
                .glassEffect(.regular.interactive(), in: Capsule())
        } else {
            row
        }
        #else
        row
        #endif
    }

    @ViewBuilder
    private func circleVisualSurface(
        symbolName: String,
        width: CGFloat,
        height: CGFloat,
        active: Bool,
        useLiquidGlass: Bool
    ) -> some View {
        let icon = Image(systemName: symbolName)
            .font(.system(size: Self.iconPointSize, weight: .medium))
            .foregroundStyle(iconForegroundStyle(active: active))
            .frame(width: width, height: height)

        #if compiler(>=6.2)
        if #available(iOS 26.0, *), useLiquidGlass {
            icon
                .glassEffect(.regular.interactive(), in: Circle())
        } else {
            icon
                .background {
                    frostedOrOpaqueSurface(shape: Circle())
                }
        }
        #else
        icon
            .background {
                frostedOrOpaqueSurface(shape: Circle())
            }
        #endif
    }

    @ViewBuilder
    private func frostedOrOpaqueSurface<S: InsettableShape>(shape: S) -> some View {
        if reduceTransparency {
            shape
                .fill(Color(uiColor: .secondarySystemBackground))
                .overlay {
                    shape.strokeBorder(Color(uiColor: .separator), lineWidth: 0.75)
                }
                .shadow(
                    color: Color.black.opacity(colorScheme == .dark ? 0.28 : 0.08),
                    radius: 4,
                    x: 0,
                    y: 2
                )
        } else {
            shape
                .fill(.ultraThinMaterial)
                .overlay {
                    shape.strokeBorder(glassBorderGradient, lineWidth: 0.5)
                }
                .shadow(
                    color: Color.black.opacity(colorScheme == .dark ? 0.36 : 0.09),
                    radius: colorScheme == .dark ? 10 : 8,
                    x: 0,
                    y: colorScheme == .dark ? 4 : 3
                )
                .shadow(
                    color: Color.black.opacity(colorScheme == .dark ? 0.16 : 0.05),
                    radius: 1.5,
                    x: 0,
                    y: 1
                )
        }
    }

    private var glassBorderGradient: LinearGradient {
        if colorScheme == .dark {
            return LinearGradient(
                colors: [
                    Color.white.opacity(0.28),
                    Color.white.opacity(0.06),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        }
        return LinearGradient(
            colors: [
                Color.white.opacity(0.85),
                Color.black.opacity(0.10),
            ],
            startPoint: .top,
            endPoint: .bottom
        )
    }

    private func indicatorDot(_ indicator: NativeHeaderChromeIndicator) -> some View {
        ZStack {
            Circle()
                .fill(Color(uiColor: .systemBackground).opacity(reduceTransparency ? 1.0 : 0.88))
                .frame(width: 10.5, height: 10.5)
            Circle()
                .fill(indicator == .done ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
                .frame(width: 7.5, height: 7.5)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func iconForegroundStyle(active: Bool) -> Color {
        active ? Color.accentColor : Color(uiColor: .label)
    }

    private func localizedTrailingLabel(for button: NativeHeaderChromeTrailingButton) -> String {
        if let explicit = button.explicitLabel {
            return explicit
        }
        switch button.id {
        case .newSession:
            return L10n.HeaderChrome.newSession
        case .rightSidebar:
            return L10n.HeaderChrome.openRightSidebar
        }
    }

    private func symbolName(for id: NativeHeaderChromeTrailingButtonID) -> String {
        switch id {
        case .newSession:
            return "square.and.pencil"
        case .rightSidebar:
            return "sidebar.right"
        }
    }
}

private struct FrostedCircleButtonStyle: ButtonStyle {
    let visualWidth: CGFloat
    let visualHeight: CGFloat
    let colorScheme: ColorScheme
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .overlay {
                if configuration.isPressed {
                    Circle()
                        .fill(Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.08))
                        .frame(width: visualWidth, height: visualHeight)
                        .allowsHitTesting(false)
                }
            }
            .scaleEffect(configuration.isPressed ? 0.93 : 1.0)
            .animation(
                reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.72),
                value: configuration.isPressed
            )
    }
}

private struct CapsuleSegmentButtonStyle: ButtonStyle {
    let segmentWidth: CGFloat
    let visualHeight: CGFloat
    let colorScheme: ColorScheme
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                if configuration.isPressed {
                    Capsule()
                        .fill(Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.08))
                        .frame(
                            width: max(segmentWidth - 6, 16),
                            height: max(visualHeight - 6, 16)
                        )
                        .allowsHitTesting(false)
                }
            }
            .scaleEffect(configuration.isPressed ? 0.93 : 1.0)
            .animation(
                reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.72),
                value: configuration.isPressed
            )
    }
}
