import CodexHostCore
import UIKit
import WebKit

/// Keeps the session's web view clear of the software keyboard.
///
/// By default the web view's bottom edge is pinned to the keyboard, which makes the page jump to
/// its final layout before the keyboard arrives. A page that asks to follow the keyboard instead
/// is told where the keyboard goes and offsets its content, and this class resizes the web view
/// only while the affected strip is covered (see `KeyboardFollowState`).
@MainActor
final class KeyboardFollowController: NSObject {
    private static let pathSampleCount = 25
    /// How long the first keyboard of a session may take to get going.
    private static let startTimeout: TimeInterval = 0.5
    /// How long a busy page may keep the web view at the size it has during the motion.
    private static let settleTimeout: TimeInterval = 0.25

    private unowned let view: UIView
    private unowned let container: UIView
    private let currentWebView: () -> WKWebView?

    private let keyboardPin: NSLayoutConstraint
    private let fixedPin: NSLayoutConstraint
    private let tracker = KeyboardTrackerView()

    private var state = KeyboardFollowState()
    private var pageFollows = false
    private var dismissRegion: CGRect?
    /// Motions the keyboard has completed, and the page has caught up with.
    private var endedGeneration: UInt64?
    private var settledGeneration: UInt64?
    private weak var touchObserverWebView: WKWebView?
    private weak var dismissScrollView: UIScrollView?
    /// Pan that dismisses the keyboard when no transcript scroller can.
    private var fallbackDismissPan: UIPanGestureRecognizer?
    private var fallbackDismissConsumed = false
    /// Bounce flags to restore when a non-overflowing dismiss scroller is released.
    private weak var dismissBounceScrollView: UIScrollView?
    private var dismissBounceWasEnabled = false
    private var dismissBounceWasVertical = false

    init(view: UIView, container: UIView, currentWebView: @escaping () -> WKWebView?) {
        self.view = view
        self.container = container
        self.currentWebView = currentWebView
        view.keyboardLayoutGuide.usesBottomSafeArea = false
        keyboardPin = container.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        fixedPin = container.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        super.init()
        keyboardPin.isActive = true
        // Only iPhone keyboards are always docked and full width.
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        installTracker()
        observeKeyboard()
    }

    // MARK: - Page

    /// The page says whether its focused field can follow the keyboard (`configureKeyboard`).
    func configure(follow: Bool, dismissRegion: [String: Double]?) {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        pageFollows = follow
        if follow, let rect = dismissRegion,
           let x = rect["x"], let y = rect["y"], let width = rect["width"], let height = rect["height"],
           x.isFinite, y.isFinite, width.isFinite, height.isFinite, width > 0, height > 0 {
            self.dismissRegion = CGRect(x: x, y: y, width: width, height: height)
        } else {
            self.dismissRegion = nil
        }
        if self.dismissRegion == nil { setDismissScrollView(nil) }
        if let webView = currentWebView(), touchObserverWebView !== webView {
            touchObserverWebView = webView
            let observer = UIGestureRecognizer()
            observer.delegate = self
            webView.addGestureRecognizer(observer)
            installFallbackDismissPan(on: webView)
        }
        applyPageConfiguration()
    }

    /// Nothing in the page moves any more (`keyboardSettled`).
    func pageSettled() {
        settledGeneration = state.generation
        if endedGeneration == state.generation { finishMotion(state.generation) }
    }

    /// A new document has not asked for anything yet.
    func resetPage() {
        pageFollows = false
        dismissRegion = nil
        setDismissScrollView(nil)
        setFollowing(false)
    }

    /// Drop the current motion and take the final layout (rotation, app switch).
    func finishImmediately() {
        guard isFollowing, state.phase != .resting else { return }
        apply(state.reset(to: guideInset))
    }

    private var isFollowing: Bool { fixedPin.isActive }

    /// A motion in flight keeps the mode it started with.
    @objc private func applyPageConfiguration() {
        guard state.phase == .resting else { return }
        setFollowing(pageFollows)
    }

    /// The keyboard is gone. Drop the dismiss scroller in every phase so a short
    /// transcript gets its bounce flags back. `dismissRegion` stays; the next touch
    /// binds the scroller again. Unbinding mid-drag removes the pan target that
    /// would have scheduled `checkRest()`.
    @objc private func keyboardDidHide() {
        let settleDrag = state.phase == .tracking && dismissScrollView != nil
        setDismissScrollView(nil)
        if settleDrag { checkRest() }
        applyPageConfiguration()
    }

    private func setFollowing(_ follow: Bool) {
        guard follow != isFollowing else { return }
        if follow {
            _ = state.reset(to: guideInset)
            fixedPin.constant = -state.layoutInset
            keyboardPin.isActive = false
            fixedPin.isActive = true
        } else {
            setDismissScrollView(nil)
            fixedPin.isActive = false
            keyboardPin.isActive = true
            _ = state.reset(to: guideInset)
        }
        send(.rest(inset: state.layoutInset))
    }

    // MARK: - Keyboard

    private func installTracker() {
        tracker.isHidden = true
        tracker.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(tracker, at: 0)
        NSLayoutConstraint.activate([
            tracker.topAnchor.constraint(equalTo: view.topAnchor),
            tracker.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tracker.widthAnchor.constraint(equalToConstant: 1),
            tracker.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        tracker.onLayout = { [weak self] in self?.keyboardGuideMoved() }
    }

    private func observeKeyboard() {
        let center = NotificationCenter.default
        for name in [
            UIResponder.keyboardWillChangeFrameNotification,
            UIResponder.keyboardWillShowNotification,
            UIResponder.keyboardWillHideNotification,
        ] {
            center.addObserver(self, selector: #selector(keyboardWillMove(_:)), name: name, object: nil)
        }
        // A keyboard that was not the page's is gone. Hide also releases the
        // dismiss scroller: once target is 0 the touch observer will not.
        center.addObserver(
            self, selector: #selector(keyboardDidHide),
            name: UIResponder.keyboardDidHideNotification, object: nil
        )
    }

    /// Where the keyboard rests, or is heading to.
    private var guideInset: Double {
        Double(max(0, view.bounds.maxY - view.keyboardLayoutGuide.layoutFrame.minY))
    }

    /// Where the keyboard is on screen right now.
    private var visibleInset: Double {
        let frame = tracker.layer.presentation()?.frame ?? tracker.frame
        return Double(max(0, view.bounds.maxY - frame.maxY))
    }

    @objc private func keyboardWillMove(_ notification: Notification) {
        guard isFollowing, let info = notification.userInfo,
              let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else {
            return
        }
        let next = notification.name == UIResponder.keyboardWillHideNotification ? 0 : inset(covering: end)
        if state.phase == .resting, state.target == 0, next > 0, !canFollow {
            setFollowing(false)
            return
        }
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0
        let from = state.phase == .resting ? state.target : visibleInset
        let effects = state.keyboardWillMove(
            from: from, to: next, animated: duration > 0 && UIView.areAnimationsEnabled
        )
        guard !effects.isEmpty else { return }
        apply(effects)
        guard state.phase == .moving else { return }
        let assumed = KeyboardMotion.Animation(
            offset: from - next, startedAt: 0, duration: duration, curve: .keyboardDefault
        )
        announceStart(
            of: state.generation, assuming: assumed, deadline: CACurrentMediaTime() + Self.startTimeout
        )
    }

    private var canFollow: Bool {
        guard pageFollows, let webView = currentWebView(), webView.superview === container,
              // The keyboard fades in place with this setting, so there is no motion to follow.
              !UIAccessibility.prefersCrossFadeTransitions else {
            return false
        }
        // Another field's keyboard, e.g. a native sheet over the session, is not the page's.
        return webView.scrollView.subviews.contains { $0.isFirstResponder }
    }

    private func inset(covering screenFrame: CGRect) -> Double {
        let space = view.window?.screen.coordinateSpace ?? UIScreen.main.coordinateSpace
        let frame = view.convert(screenFrame, from: space)
        guard frame.intersects(view.bounds) else { return 0 }
        return Double(max(0, view.bounds.maxY - frame.minY))
    }

    /// The notification comes before the keyboard moves, by up to 100 ms while UIKit builds it.
    /// Wait for Core Animation to start it, and tell the page when that was.
    private func announceStart(
        of generation: UInt64, assuming assumed: KeyboardMotion.Animation, deadline: CFTimeInterval
    ) {
        guard state.phase == .moving, state.generation == generation else { return }
        let now = CACurrentMediaTime()
        var animations = tracker.keyboardAnimations
        let waitingForClock = animations.contains(where: { $0.startedAt == 0 })
        if waitingForClock || animations.isEmpty {
            // The keyboard can be moving before the tracker's animation publishes a begin time.
            if let visible = assumed.matchingVisibleOffset(visibleInset - state.target, at: now) {
                animations = [visible]
            } else if waitingForClock && now < deadline {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(4)) { [weak self] in
                    self?.announceStart(of: generation, assuming: assumed, deadline: deadline)
                }
                return
            } else {
                var fallback = assumed
                fallback.startedAt = now
                animations = [fallback]
            }
        }
        let motion = KeyboardMotion(target: state.target, animations: animations)
        let remaining = max(0, (motion.endsAt ?? now) - now)
        send(.move(
            startedAtMs: Date().timeIntervalSince1970 * 1000,
            durationMs: remaining * 1000,
            insets: motion.insets(from: now, count: Self.pathSampleCount)
        ))
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining) { [weak self] in
            self?.motionEnded(generation)
        }
    }

    private func motionEnded(_ generation: UInt64) {
        guard state.generation == generation else { return }
        endedGeneration = generation
        guard state.layoutInset != state.target, settledGeneration != generation else {
            finishMotion(generation)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.settleTimeout) { [weak self] in
            self?.finishMotion(generation)
        }
    }

    private func finishMotion(_ generation: UInt64) {
        apply(state.finishMotion(generation))
        applyPageConfiguration()
    }

    private func apply(_ effects: [KeyboardFollowState.Effect]) {
        for effect in effects {
            switch effect {
            case .layout(let inset):
                // Notifications arrive inside the keyboard's animation; the web view must not join it.
                UIView.performWithoutAnimation {
                    fixedPin.constant = -inset
                    view.layoutIfNeeded()
                }
            case .prepare(let from, let to, let layout):
                send(.prepare(from: from, to: to, layout: layout))
            case .track(let inset, let layout):
                send(.track(inset: inset, layout: layout, atMs: CACurrentMediaTime() * 1000))
            case .rest(let inset):
                send(.rest(inset: inset))
            }
        }
    }

    private func send(_ event: NativeBridgeScript.KeyboardEvent) {
        currentWebView()?.evaluateJavaScript(
            NativeBridgeScript.makeKeyboardEventDispatchScript(event, viewHeight: Double(view.bounds.height)),
            completionHandler: nil
        )
    }

    // MARK: - Dragging the keyboard away

    /// UIKit moves the keyboard under the finger by itself; it only reports it through the guide.
    private func keyboardGuideMoved() {
        guard isFollowing, state.phase != .moving else { return }
        guard let pan = dismissScrollView?.panGestureRecognizer, pan.state == .began || pan.state == .changed else {
            checkRest()
            return
        }
        // On release the guide jumps to its destination before the keyboard is announced to move.
        let keyboardTop = view.keyboardLayoutGuide.layoutFrame.minY
        guard abs(keyboardTop - pan.location(in: view).y) < 40 else { return }
        apply(state.keyboardTracked(to: guideInset))
    }

    @objc private func dismissPanChanged(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .ended, .cancelled, .failed:
            checkRest()
        default:
            break
        }
    }

    /// The keyboard can end up somewhere without announcing it, e.g. back where a drag began.
    private func checkRest() {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(100)) { [weak self] in
            guard let self, self.isFollowing, self.state.phase != .moving else { return }
            let panState = self.dismissScrollView?.panGestureRecognizer.state
            guard panState != .began, panState != .changed else { return }
            if self.state.phase == .tracking || abs(self.guideInset - self.state.target) >= 1 {
                self.apply(self.state.reset(to: self.guideInset))
            }
        }
    }

    private func setDismissScrollView(_ scrollView: UIScrollView?) {
        guard dismissScrollView !== scrollView else { return }
        dismissScrollView?.keyboardDismissMode = .none
        dismissScrollView?.panGestureRecognizer.removeTarget(self, action: #selector(dismissPanChanged(_:)))
        if let bounced = dismissBounceScrollView, bounced === dismissScrollView {
            bounced.bounces = dismissBounceWasEnabled
            bounced.alwaysBounceVertical = dismissBounceWasVertical
        }
        dismissBounceScrollView = nil
        dismissScrollView = scrollView
        scrollView?.panGestureRecognizer.addTarget(self, action: #selector(dismissPanChanged(_:)))
        scrollView?.keyboardDismissMode = .interactive
        // A short transcript cannot scroll. Interactive dismiss needs a bounce, then the previous
        // values go back so the scroller does not keep rubber-banding.
        guard let scrollView, !scrollView.overflowsVertically else { return }
        dismissBounceWasEnabled = scrollView.bounces
        dismissBounceWasVertical = scrollView.alwaysBounceVertical
        dismissBounceScrollView = scrollView
        scrollView.bounces = true
        scrollView.alwaysBounceVertical = true
    }

    /// One pan per web view, including after the page replaces it. The passive observer stays separate.
    private func installFallbackDismissPan(on webView: WKWebView) {
        if let pan = fallbackDismissPan {
            pan.view?.removeGestureRecognizer(pan)
        }
        let pan = UIPanGestureRecognizer(target: self, action: #selector(fallbackDismissPanned(_:)))
        pan.delegate = self
        pan.cancelsTouchesInView = false
        pan.delaysTouchesBegan = false
        pan.delaysTouchesEnded = false
        webView.addGestureRecognizer(pan)
        fallbackDismissPan = pan
        fallbackDismissConsumed = false
    }

    @objc private func fallbackDismissPanned(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            fallbackDismissConsumed = false
        case .changed:
            dismissFallbackIfDraggedDown(pan)
        case .ended:
            dismissFallbackIfDraggedDown(pan)
            fallbackDismissConsumed = false
        case .cancelled, .failed:
            fallbackDismissConsumed = false
        default:
            break
        }
    }

    /// One downward drag per gesture. The keyboard then hides on its own.
    private func dismissFallbackIfDraggedDown(_ pan: UIPanGestureRecognizer) {
        guard !fallbackDismissConsumed else { return }
        let translation = pan.translation(in: pan.view)
        guard translation.y > abs(translation.x) else { return }
        fallbackDismissConsumed = true
        currentWebView()?.endEditing(true)
    }
}

// MARK: - UIGestureRecognizerDelegate

extension KeyboardFollowController: UIGestureRecognizerDelegate {
    /// The passive observer sees every touch before the web view's scroll views do, and never takes
    /// one. The fallback pan takes only a drag that has no transcript scroller to dismiss with.
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gestureRecognizer !== fallbackDismissPan else {
            return fallbackDismissShouldReceive(touch, on: gestureRecognizer)
        }
        guard isFollowing, state.phase == .resting, state.target > 0,
              let region = dismissRegion, let webView = gestureRecognizer.view as? WKWebView,
              webView === currentWebView(), webView.scrollView.zoomScale == 1 else { return false }
        let scroller = region.contains(touch.location(in: webView))
            ? webView.scrollView.verticalScroller(covering: region, in: webView)
            : nil
        setDismissScrollView(scroller)
        return false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        gestureRecognizer === fallbackDismissPan
    }

    /// A touch in the transcript while following, at rest, keyboard open, and not zoomed, and only
    /// when no descendant scroller covers that region. The composer sits outside the region.
    private func fallbackDismissShouldReceive(_ touch: UITouch, on recognizer: UIGestureRecognizer) -> Bool {
        guard isFollowing, state.phase == .resting, state.target > 0,
              let region = dismissRegion, let webView = recognizer.view as? WKWebView,
              webView === currentWebView(), webView.scrollView.zoomScale == 1,
              region.contains(touch.location(in: webView)) else {
            return false
        }
        return webView.scrollView.verticalScroller(covering: region, in: webView) == nil
    }
}

/// Spans from the top of the session to the keyboard. Its layer carries the keyboard's animations.
private final class KeyboardTrackerView: UIView {
    var onLayout: (() -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }

    /// `startedAt` is 0 until Core Animation has started the animation.
    var keyboardAnimations: [KeyboardMotion.Animation] {
        (layer.animationKeys() ?? []).compactMap { key in
            guard let animation = layer.animation(forKey: key) as? CABasicAnimation,
                  animation.keyPath == "bounds.size",
                  let from = (animation.fromValue as? NSValue)?.cgSizeValue else {
                return nil
            }
            let to = (animation.toValue as? NSValue)?.cgSizeValue ?? .zero
            return KeyboardMotion.Animation(
                offset: Double(to.height - from.height),
                startedAt: animation.beginTime,
                duration: animation.duration,
                curve: Self.curve(of: animation)
            )
        }
    }

    private static func curve(of animation: CABasicAnimation) -> KeyboardCurve {
        if let spring = animation as? CASpringAnimation {
            return .spring(
                mass: Double(spring.mass),
                stiffness: Double(spring.stiffness),
                damping: Double(spring.damping),
                velocity: Double(spring.initialVelocity)
            )
        }
        var first: [Float] = [0, 0]
        var second: [Float] = [1, 1]
        animation.timingFunction?.getControlPoint(at: 1, values: &first)
        animation.timingFunction?.getControlPoint(at: 2, values: &second)
        return .bezier(x1: Double(first[0]), y1: Double(first[1]), x2: Double(second[0]), y2: Double(second[1]))
    }
}

private extension UIScrollView {
    /// Content taller than the viewport, with 1pt of slack for rounding.
    var overflowsVertically: Bool {
        contentSize.height > bounds.height + 1
    }

    /// The descendant scroll view covering the transcript, including a touch over a code block.
    ///
    /// An overflowing scroller wins, so a wrapper that does not overflow cannot hide it. A short
    /// transcript that does not overflow still qualifies when it covers the whole region; small
    /// inner scrollers do not. The root web view scroll view never qualifies: its bounce stays off
    /// and its delegate pins `contentOffset` to zero, so a drag there cannot dismiss the keyboard.
    func verticalScroller(covering region: CGRect, in source: UIView) -> UIScrollView? {
        scroller(covering: region, in: source, overflowing: true)
            ?? scroller(covering: region, in: source, overflowing: false)
    }

    private func scroller(covering region: CGRect, in source: UIView, overflowing: Bool) -> UIScrollView? {
        var queue = subviews
        while !queue.isEmpty {
            let candidate = queue.removeFirst()
            if let scroller = candidate as? UIScrollView,
               scroller.overflowsVertically == overflowing,
               scroller.bounds.insetBy(dx: -1, dy: -1).contains(scroller.convert(region, from: source)) {
                return scroller
            }
            queue.append(contentsOf: candidate.subviews)
        }
        return nil
    }
}
