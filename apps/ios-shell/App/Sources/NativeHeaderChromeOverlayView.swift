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
            hideImmediately()
        }
    }

    /// Tears the glass views down without a SwiftUI transition: iOS 26 Liquid Glass inside a
    /// GlassEffectContainer can keep compositing over opening sheets and drawers.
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

/// Holds the glass buttons above the page: lets other taps through, and carries the buttons along
/// when a drawer moves the chat card.
final class PassThroughHeaderChromeContainerView: UIView {
    private static let fadeDuration: TimeInterval = 0.14
    private static let transformKey = "stageTransform"
    private static let clipKey = "stageClip"

    var hitRects: [CGRect] = []
    /// Its width ends where the right panel starts, so the buttons go under the panel.
    private let clipView = UIView()
    private weak var contentView: UIView?
    private var motion = NativeHeaderChromeStageMotion.atRest

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        isHidden = true
        clipView.clipsToBounds = true
        clipView.layer.anchorPoint = .zero
        addSubview(clipView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, isUserInteractionEnabled, alpha > 0.01, !hitRects.isEmpty,
              let contentView else { return nil }
        let clip = clipView.layer.presentation() ?? clipView.layer
        guard clip.bounds.contains(point) else { return nil }

        // Core Animation has already moved the model to the destination. Hit test the
        // visible button so a tap can reverse a drawer while it is still closing.
        let live = contentView.layer.presentation() ?? contentView.layer
        let relative = CGPoint(x: point.x - live.position.x, y: point.y - live.position.y)
        let untransformed = relative.applying(live.affineTransform().inverted())
        let local = CGPoint(
            x: untransformed.x + contentView.bounds.midX,
            y: untransformed.y + contentView.bounds.midY
        )
        guard hitRects.contains(where: { $0.contains(local) }) else { return nil }
        return contentView.hitTest(local, with: event)
    }

    func embed(_ content: UIView) {
        contentView = content
        clipView.addSubview(content)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let contentView, contentView.bounds.size != bounds.size || clipView.bounds.height != bounds.height else {
            return
        }
        contentView.bounds.size = bounds.size
        contentView.center = CGPoint(x: bounds.midX, y: bounds.midY)
        place()
    }

    func move(_ motion: NativeHeaderChromeStageMotion) {
        self.motion = motion
        place()
        let elapsed = max(0, -motion.startedAt.timeIntervalSinceNow)
        guard let contentView, elapsed < motion.duration else { return }
        let start = CACurrentMediaTime() - elapsed
        let frames = motion.frames
        play(
            "transform",
            frames.map { transform(at: $0) },
            on: contentView.layer,
            from: start,
            as: Self.transformKey
        )
        if frames.contains(where: { $0.coveredFrom != nil }) {
            play(
                "bounds.size.width",
                frames.map { visibleWidth(at: $0) },
                on: clipView.layer,
                from: start,
                as: Self.clipKey
            )
        }
    }

    func show(animated: Bool) {
        guard isHidden || alpha < 1 else { return }
        if isHidden {
            alpha = 0
            isHidden = false
        }
        fade(to: 1, animated: animated) {}
    }

    /// `completion` tears down the glass, which would otherwise keep compositing over a sheet.
    func hide(animated: Bool, completion: @escaping () -> Void) {
        fade(to: 0, animated: animated && !isHidden) { [weak self] in
            self?.isHidden = true
            completion()
        }
    }

    private func fade(to alpha: CGFloat, animated: Bool, completion: @escaping () -> Void) {
        guard animated else {
            layer.removeAllAnimations()
            self.alpha = alpha
            completion()
            return
        }
        UIView.animate(
            withDuration: Self.fadeDuration,
            delay: 0,
            options: [.beginFromCurrentState, .allowUserInteraction]
        ) {
            self.alpha = alpha
        } completion: { _ in
            // A newer fade has moved the target on; backgrounding the app only cuts this one short.
            if self.alpha == alpha { completion() }
        }
    }

    /// Rests the layers on the last frame, so a finished animation leaves nothing to restore.
    private func place() {
        guard let contentView, let last = motion.frames.last else { return }
        contentView.layer.removeAnimation(forKey: Self.transformKey)
        clipView.layer.removeAnimation(forKey: Self.clipKey)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        contentView.layer.transform = transform(at: last)
        clipView.layer.bounds.size = CGSize(width: visibleWidth(at: last), height: bounds.height)
        CATransaction.commit()
    }

    private func play(
        _ keyPath: String,
        _ values: [Any],
        on layer: CALayer,
        from start: CFTimeInterval,
        as key: String
    ) {
        let animation = CAKeyframeAnimation(keyPath: keyPath)
        animation.values = values
        animation.duration = motion.duration
        animation.beginTime = layer.convertTime(start, from: nil)
        layer.add(animation, forKey: key)
    }

    private func transform(at frame: NativeHeaderChromeStageFrame) -> CATransform3D {
        CATransform3DMakeAffineTransform(frame.transform(in: bounds.size, originY: motion.originY))
    }

    private func visibleWidth(at frame: NativeHeaderChromeStageFrame) -> CGFloat {
        min(frame.coveredFrom ?? bounds.width, bounds.width)
    }
}

struct NativeHeaderChromeOverlayView: View {
    @ObservedObject var model: NativeHeaderChromeModel
    let onAction: (NativeHeaderChromeAction) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let minHitTargetSize: CGFloat = 44
    /// Distance between the two icons of the page's own capsule.
    private static let capsuleIconPitch: CGFloat = 36

    var body: some View {
        ZStack(alignment: .topLeading) {
            if model.isVisible {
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
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .ignoresSafeArea()
        .allowsHitTesting(model.isVisible)
    }

    @ViewBuilder
    private func controlsLayer(useLiquidGlass: Bool) -> some View {
        ZStack(alignment: .topLeading) {
            if let leading = model.renderedLeading {
                leadingControl(leading, useLiquidGlass: useLiquidGlass)
                    .position(x: leading.rect.midX, y: leading.rect.midY)
            }

            if let trailing = model.renderedTrailing {
                trailingControl(trailing, useLiquidGlass: useLiquidGlass)
                    .position(x: trailing.rect.midX, y: trailing.rect.midY)
            }
        }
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
                    icon: HeaderChromeIcon(name: "HeaderSidebar", size: 18),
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
                    icon: icon(for: buttonModel.id),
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
        let inset = (segmentWidth - Self.capsuleIconPitch) / 2
        let row = HStack(spacing: 0) {
            ForEach(buttons) { buttonModel in
                Button {
                    onAction(buttonModel.id.action)
                } label: {
                    icon(for: buttonModel.id)
                        .foregroundStyle(iconForegroundStyle(active: buttonModel.active))
                        .offset(x: buttonModel.id == buttons.first?.id ? inset : -inset)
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
        icon: HeaderChromeIcon,
        width: CGFloat,
        height: CGFloat,
        active: Bool,
        useLiquidGlass: Bool
    ) -> some View {
        let icon = icon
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

    private func icon(for id: NativeHeaderChromeTrailingButtonID) -> HeaderChromeIcon {
        switch id {
        case .newSession:
            return HeaderChromeIcon(name: "HeaderNewSession", size: 17)
        case .rightSidebar:
            return HeaderChromeIcon(name: "HeaderSidebar", size: 18, mirrored: true)
        }
    }
}

/// The page's own header icon at the page's size, so a fade between the two shows no change.
private struct HeaderChromeIcon: View {
    let name: String
    let size: CGFloat
    var mirrored = false

    var body: some View {
        Image(name)
            .resizable()
            .frame(width: size, height: size)
            .scaleEffect(x: mirrored ? -1 : 1)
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
