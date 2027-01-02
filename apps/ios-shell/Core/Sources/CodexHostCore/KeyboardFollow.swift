import Foundation

/// Timing of a system keyboard animation.
public enum KeyboardCurve: Equatable, Sendable {
    /// `velocity` is normalized to the travelled distance (1/s, positive towards the target).
    case spring(mass: Double, stiffness: Double, damping: Double, velocity: Double)
    case bezier(x1: Double, y1: Double, x2: Double, y2: Double)

    /// Curve 7 of the software keyboard, for when Core Animation offers nothing to read.
    public static let keyboardDefault = KeyboardCurve.spring(
        mass: 1, stiffness: 555, damping: 47.1, velocity: 0
    )

    /// Progress (0 at the start, 1 at the target) `elapsed` seconds into the animation.
    public func progress(at elapsed: Double, duration: Double) -> Double {
        guard duration > 0, elapsed < duration else { return 1 }
        guard elapsed > 0 else { return 0 }
        switch self {
        case .spring(let mass, let stiffness, let damping, let velocity):
            return 1 - Self.springDisplacement(
                at: elapsed, mass: mass, stiffness: stiffness, damping: damping, velocity: velocity
            )
        case .bezier(let x1, let y1, let x2, let y2):
            return Self.bezierValue(at: elapsed / duration, x1: x1, y1: y1, x2: x2, y2: y2)
        }
    }

    /// Remaining distance of a unit spring released at 1 with `velocity` towards 0.
    private static func springDisplacement(
        at time: Double, mass: Double, stiffness: Double, damping: Double, velocity: Double
    ) -> Double {
        guard mass > 0, stiffness > 0 else { return 0 }
        let omega = (stiffness / mass).squareRoot()
        let zeta = damping / (2 * (stiffness * mass).squareRoot())
        if abs(zeta - 1) < 1e-3 {
            return (1 + (omega - velocity) * time) * exp(-omega * time)
        }
        if zeta < 1 {
            let damped = omega * (1 - zeta * zeta).squareRoot()
            return exp(-zeta * omega * time)
                * (cos(damped * time) + (zeta * omega - velocity) / damped * sin(damped * time))
        }
        let root = (zeta * zeta - 1).squareRoot()
        let slow = -omega * (zeta - root)
        let fast = -omega * (zeta + root)
        let slowShare = (-velocity - fast) / (slow - fast)
        return slowShare * exp(slow * time) + (1 - slowShare) * exp(fast * time)
    }

    private static func bezierValue(
        at x: Double, x1: Double, y1: Double, x2: Double, y2: Double
    ) -> Double {
        func component(_ t: Double, _ a: Double, _ b: Double) -> Double {
            let inverse = 1 - t
            return 3 * inverse * inverse * t * a + 3 * inverse * t * t * b + t * t * t
        }
        var low = 0.0
        var high = 1.0
        for _ in 0..<24 {
            let middle = (low + high) / 2
            if component(middle, x1, x2) < x { low = middle } else { high = middle }
        }
        return component((low + high) / 2, y1, y2)
    }
}

/// Where the keyboard is during a system animation, as its overlap with the bottom of the session.
///
/// Core Animation stacks additive animations when the keyboard turns around midway, so the path is
/// the target plus what is left of every animation still running.
public struct KeyboardMotion: Equatable, Sendable {
    public struct Animation: Equatable, Sendable {
        /// Distance from the target at the start of the animation.
        public var offset: Double
        public var startedAt: Double
        public var duration: Double
        public var curve: KeyboardCurve

        public init(offset: Double, startedAt: Double, duration: Double, curve: KeyboardCurve) {
            self.offset = offset
            self.startedAt = startedAt
            self.duration = duration
            self.curve = curve
        }

        var endsAt: Double { startedAt + duration }

        /// Match the monotone fallback curve to a position already on screen.
        /// The endpoints can be model-layer values, so only an intermediate position counts.
        public func matchingVisibleOffset(_ visibleOffset: Double, at time: Double) -> Self? {
            guard duration.isFinite, duration > 0, offset.isFinite,
                  time.isFinite, abs(offset - visibleOffset) >= 1 else { return nil }
            let remaining = visibleOffset / offset
            guard remaining > 0, remaining < 1 else { return nil }
            let progress = 1 - remaining
            var lower = 0.0
            var upper = duration
            for _ in 0..<16 {
                let middle = (lower + upper) / 2
                if curve.progress(at: middle, duration: duration) < progress {
                    lower = middle
                } else {
                    upper = middle
                }
            }
            var aligned = self
            aligned.startedAt = time - (lower + upper) / 2
            return aligned
        }
    }

    public let target: Double
    public let animations: [Animation]

    public init(target: Double, animations: [Animation]) {
        self.target = target
        self.animations = animations
    }

    public var endsAt: Double? { animations.map(\.endsAt).max() }

    public func inset(at time: Double) -> Double {
        animations.reduce(target) { inset, animation in
            let progress = animation.curve.progress(at: time - animation.startedAt, duration: animation.duration)
            return inset + animation.offset * (1 - progress)
        }
    }

    /// Evenly spaced insets from `start` until everything has ended, both included.
    public func insets(from start: Double, count: Int) -> [Double] {
        let steps = max(1, count - 1)
        let length = max(0, (endsAt ?? start) - start)
        return (0...steps).map { index in
            index == steps ? target : inset(at: start + length * Double(index) / Double(steps))
        }
    }
}

/// Decides when the web view is laid out around the keyboard, and what the page is told.
///
/// While the keyboard moves, the web view keeps the larger of the two layouts and the page
/// offsets its content to match; the smaller layout is applied once the keyboard is at rest.
/// That costs one reflow per motion, always while the affected strip is behind the keyboard.
/// Insets are the keyboard's overlap with the bottom of the session, in points.
public struct KeyboardFollowState: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        case resting
        case moving
        /// A finger is dragging the keyboard down.
        case tracking
    }

    public enum Effect: Equatable, Sendable {
        /// Lay the web view out for this inset, without animation.
        case layout(Double)
        /// Tell the page the keyboard is about to animate, and for which inset the view is laid out
        /// meanwhile.
        case prepare(from: Double, to: Double, layout: Double)
        case track(inset: Double, layout: Double)
        /// Tell the page the layout is final; any leftover offset is stale.
        case rest(inset: Double)
    }

    public private(set) var phase: Phase = .resting
    /// Inset the keyboard rests at, or is heading to.
    public private(set) var target: Double = 0
    public private(set) var layoutInset: Double = 0
    /// Identifies the motion a delayed `finishMotion` belongs to.
    public private(set) var generation: UInt64 = 0

    public init() {}

    public mutating func keyboardWillMove(from current: Double, to next: Double, animated: Bool) -> [Effect] {
        guard next != target || phase == .tracking else { return [] }
        generation &+= 1
        target = next
        guard animated, abs(next - current) >= 1 else { return settle() }
        phase = .moving
        let motionLayout = min(layoutInset, next)
        let prepare = Effect.prepare(from: current, to: next, layout: motionLayout)
        guard motionLayout != layoutInset else { return [prepare] }
        layoutInset = motionLayout
        // The page must know about the motion before its viewport changes.
        return [prepare, .layout(motionLayout)]
    }

    public mutating func keyboardTracked(to inset: Double) -> [Effect] {
        let clamped = min(max(0, inset), target)
        if phase == .resting, clamped < target - 0.5 {
            phase = .tracking
            layoutInset = 0
            // Capture the old layout before growing the viewport.
            return [.track(inset: target, layout: 0), .layout(0), .track(inset: clamped, layout: 0)]
        }
        return phase == .tracking ? [.track(inset: clamped, layout: 0)] : []
    }

    public mutating func finishMotion(_ finished: UInt64) -> [Effect] {
        guard finished == generation, phase == .moving else { return [] }
        return settle()
    }

    /// Rotation, backgrounding or a new page: skip whatever motion is left.
    public mutating func reset(to inset: Double) -> [Effect] {
        generation &+= 1
        target = inset
        return settle()
    }

    private mutating func settle() -> [Effect] {
        phase = .resting
        layoutInset = target
        return [.layout(target), .rest(inset: target)]
    }
}
