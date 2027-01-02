import UIKit

/// Haptics for a session page. A generator made for a single tap finds the Taptic Engine
/// asleep and lands late, so these live as long as the page, wake when a finger goes down,
/// and re-arm after use for the next tick of the same gesture. UIKit keeps them silent
/// when the user has turned System Haptics off.
@MainActor
final class SessionHaptics {
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let medium = UIImpactFeedbackGenerator(style: .medium)
    private let heavy = UIImpactFeedbackGenerator(style: .heavy)
    private let selection = UISelectionFeedbackGenerator()
    private let notification = UINotificationFeedbackGenerator()

    func prepareOnTouchDown(in view: UIView) {
        view.addGestureRecognizer(TouchDownObserver { [weak self] in
            self?.light.prepare()
            self?.medium.prepare()
            self?.selection.prepare()
        })
    }

    func impactLight() {
        light.impactOccurred()
        light.prepare()
    }

    /// Plays one `window.__codexhostMobileHaptics` request.
    func play(_ body: [String: Any]) {
        switch body["kind"] as? String {
        case "impact":
            let generator: UIImpactFeedbackGenerator
            switch body["style"] as? String {
            case "medium": generator = medium
            case "heavy": generator = heavy
            default: generator = light
            }
            generator.impactOccurred()
            generator.prepare()
        case "selection":
            selection.selectionChanged()
            selection.prepare()
        case "notification":
            switch body["type"] as? String {
            case "success": notification.notificationOccurred(.success)
            case "warning": notification.notificationOccurred(.warning)
            case "error": notification.notificationOccurred(.error)
            default: break
            }
        default:
            break
        }
    }
}

/// Reports touch-down and fails at once, so the web view's own gestures never wait on it.
private final class TouchDownObserver: UIGestureRecognizer {
    private let onTouchDown: () -> Void

    init(onTouchDown: @escaping () -> Void) {
        self.onTouchDown = onTouchDown
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesEnded = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        onTouchDown()
        state = .failed
    }
}
