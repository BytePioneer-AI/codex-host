import Foundation
import Testing
@testable import CodexHostCore

@Suite("Keyboard Follow")
struct KeyboardFollowTests {
    // MARK: - State

    @Test func opensInTheTallLayoutAndResizesOnceAtRest() {
        var state = KeyboardFollowState()
        #expect(state.keyboardWillMove(from: 0, to: 329, animated: true)
            == [.prepare(from: 0, to: 329, layout: 0)])
        // UIKit announces every motion twice.
        #expect(state.keyboardWillMove(from: 10, to: 329, animated: true).isEmpty)
        #expect(state.finishMotion(state.generation) == [.layout(329), .rest(inset: 329)])
        #expect(state.phase == .resting)
    }

    @Test func closesInTheTallLayoutFromTheStart() {
        var state = opened()
        #expect(state.keyboardWillMove(from: 329, to: 0, animated: true)
            == [.prepare(from: 329, to: 0, layout: 0), .layout(0)])
        #expect(state.finishMotion(state.generation) == [.layout(0), .rest(inset: 0)])
    }

    @Test func turningAroundMidwayNeedsNoOtherLayout() {
        var state = KeyboardFollowState()
        _ = state.keyboardWillMove(from: 0, to: 329, animated: true)
        let abandoned = state.generation
        #expect(state.keyboardWillMove(from: 200, to: 0, animated: true)
            == [.prepare(from: 200, to: 0, layout: 0)])
        #expect(state.finishMotion(abandoned).isEmpty)
        #expect(state.phase == .moving)
    }

    @Test func heightChangesKeepTheLargerOfTheTwoLayouts() {
        var growing = opened()
        #expect(growing.keyboardWillMove(from: 329, to: 374, animated: true)
            == [.prepare(from: 329, to: 374, layout: 329)])
        var shrinking = opened()
        #expect(shrinking.keyboardWillMove(from: 329, to: 285, animated: true)
            == [.prepare(from: 329, to: 285, layout: 285), .layout(285)])
    }

    @Test func settlesAtOnceWithoutAnimation() {
        var state = KeyboardFollowState()
        #expect(state.keyboardWillMove(from: 0, to: 55, animated: false) == [.layout(55), .rest(inset: 55)])
    }

    @Test func dragPreparesTheLayoutThenTracksAndHandsOverToTheReleaseMotion() {
        var state = opened()
        #expect(state.keyboardTracked(to: 300)
            == [.track(inset: 329, layout: 0), .layout(0), .track(inset: 300, layout: 0)])
        #expect(state.keyboardTracked(to: 200) == [.track(inset: 200, layout: 0)])
        // Let go to close, or to spring back to where it was.
        var closing = state
        #expect(closing.keyboardWillMove(from: 200, to: 0, animated: true)
            == [.prepare(from: 200, to: 0, layout: 0)])
        #expect(state.keyboardWillMove(from: 200, to: 329, animated: true)
            == [.prepare(from: 200, to: 329, layout: 0)])
    }

    @Test func aGuideThatHasNotMovedIsNotADrag() {
        var state = opened()
        #expect(state.keyboardTracked(to: 329).isEmpty)
        #expect(state.layoutInset == 329)
        #expect(state.phase == .resting)
    }

    private func opened() -> KeyboardFollowState {
        var state = KeyboardFollowState()
        _ = state.reset(to: 329)
        return state
    }

    // MARK: - Motion

    @Test func samplesTheSystemSpringToItsTarget() {
        let motion = KeyboardMotion(
            target: 329,
            animations: [.init(offset: -329, startedAt: 10, duration: 0.3833, curve: .keyboardDefault)]
        )
        let insets = motion.insets(from: 10, count: 25)
        #expect(insets.count == 25)
        #expect(abs(insets[0]) < 1e-9)
        #expect(insets[24] == 329)
        #expect(zip(insets, insets.dropFirst()).allSatisfy { $0 <= $1 })
        // Read off the simulator's keyboard: 136 pt after 61 ms.
        #expect(abs(motion.inset(at: 10.061) - 136) < 8)
    }

    @Test func stackedAnimationsTurnAroundWithoutAJump() throws {
        let opening = KeyboardMotion.Animation(offset: -329, startedAt: 0, duration: 0.3833, curve: .keyboardDefault)
        let before = KeyboardMotion(target: 329, animations: [opening]).inset(at: 0.1)
        let closing = KeyboardMotion.Animation(offset: 329, startedAt: 0.1, duration: 0.3833, curve: .keyboardDefault)
        let turned = KeyboardMotion(target: 0, animations: [opening, closing])
        #expect(abs(turned.inset(at: 0.1) - before) < 1e-9)
        #expect(abs(try #require(turned.endsAt) - 0.4833) < 1e-9)
        #expect(turned.inset(at: 0.49) == 0)
    }

    @Test func fallbackStartsFromWhereTheKeyboardAlreadyIs() throws {
        let fallback = KeyboardMotion.Animation(offset: 329, startedAt: 0, duration: 0.3833, curve: .keyboardDefault)
        let now = 10.0
        let aligned = try #require(fallback.matchingVisibleOffset(180, at: now))
        let motion = KeyboardMotion(target: 0, animations: [aligned])
        #expect(aligned.startedAt < now)
        #expect(abs(motion.inset(at: now) - 180) < 0.1)
        #expect(motion.inset(at: now + 0.016) < 180)
        #expect(fallback.matchingVisibleOffset(329, at: now) == nil)
        #expect(fallback.matchingVisibleOffset(0, at: now) == nil)
    }

    @Test func readsSpringsOfEveryDampingAndBezierCurves() {
        for damping in [20.0, 47.1, 90.0] {
            let curve = KeyboardCurve.spring(mass: 1, stiffness: 555, damping: damping, velocity: 0)
            #expect(abs(curve.progress(at: 1e-6, duration: 1)) < 1e-3)
            #expect(abs(curve.progress(at: 0.9, duration: 1) - 1) < 0.05)
        }
        let easeInOut = KeyboardCurve.bezier(x1: 0.42, y1: 0, x2: 0.58, y2: 1)
        #expect(abs(easeInOut.progress(at: 0.1, duration: 0.2) - 0.5) < 1e-3)
        #expect(easeInOut.progress(at: 0.05, duration: 0.2) < 0.2)
    }

    // MARK: - Bridge

    @Test func dispatchScriptsCarryPlainNumbers() {
        let move = NativeBridgeScript.makeKeyboardEventDispatchScript(
            .move(startedAtMs: 1_798_860_643_739.5, durationMs: 383.3, insets: [0, 164.25, 329]),
            viewHeight: 874
        )
        #expect(move.contains(
            "{type:\"move\",startedAt:1798860643739.50,duration:383.30,insets:[0.00,164.25,329.00],viewHeight:874.00}"
        ))
        let rest = NativeBridgeScript.makeKeyboardEventDispatchScript(.rest(inset: .nan), viewHeight: 874)
        #expect(rest.contains("inset:0,"))
    }

    @Test func documentStartScriptInstallsTheBridge() {
        let defaultScript = NativeBridgeScript.makeDocumentStartScript(initialHostName: "Mac", allowedOrigins: [])
        #expect(!defaultScript.contains("__codexhostNativeKeyboard"))
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Mac", allowedOrigins: [], enableKeyboardFollow: true
        )
        #expect(script.contains("__codexhostNativeKeyboard"))
        #expect(script.contains("configureKeyboard"))
        #expect(script.contains("dismissRegion"))
        #expect(script.contains("keyboardSettled"))
    }
}
