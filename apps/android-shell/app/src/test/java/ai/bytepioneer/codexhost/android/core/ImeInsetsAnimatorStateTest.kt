package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ImeInsetsAnimatorStateTest {
    @Test
    fun appliesBottomInsetsImmediatelyWhenNoImeAnimationIsRunning() {
        val state = ImeInsetsAnimatorState()

        assertFalse(state.isAnimating)
        assertEquals(48, state.onApplyWindowInsets(48))
        assertEquals(72, state.onApplyWindowInsets(72))
    }

    @Test
    fun defersSnapDuringImeOpenAndCloseThenSettlesOnEnd() {
        val state = ImeInsetsAnimatorState()
        assertEquals(48, state.onApplyWindowInsets(48))

        // Open keyboard: prepare -> apply final inset (deferred) -> progress -> end
        state.onAnimationPrepare(isImeAnimation = true)
        assertTrue(state.isAnimating)
        assertNull(state.onApplyWindowInsets(840))
        assertEquals(220, state.onAnimationProgress(220, hasImeAnimation = true))
        assertEquals(610, state.onAnimationProgress(610, hasImeAnimation = true))
        assertEquals(840, state.onAnimationEnd(isImeAnimation = true))
        assertFalse(state.isAnimating)

        // Close keyboard: prepare -> apply nav-bar inset (deferred) -> progress -> end
        state.onAnimationPrepare(isImeAnimation = true)
        assertNull(state.onApplyWindowInsets(48))
        assertEquals(420, state.onAnimationProgress(420, hasImeAnimation = true))
        assertEquals(48, state.onAnimationEnd(isImeAnimation = true))
        assertFalse(state.isAnimating)
    }

    @Test
    fun handlesInterruptedOverlappingImeAnimationsWithoutPrematureSettle() {
        val state = ImeInsetsAnimatorState()
        assertEquals(48, state.onApplyWindowInsets(48))

        // Start open animation
        state.onAnimationPrepare(isImeAnimation = true)
        assertNull(state.onApplyWindowInsets(900))
        assertEquals(360, state.onAnimationProgress(360, hasImeAnimation = true))

        // Interrupted by close animation before open ends
        state.onAnimationPrepare(isImeAnimation = true)
        assertNull(state.onApplyWindowInsets(48))
        assertNull(state.onAnimationEnd(isImeAnimation = true))
        assertTrue(state.isAnimating)

        // Close finishes and settles to latest target (48)
        assertEquals(140, state.onAnimationProgress(140, hasImeAnimation = true))
        assertEquals(48, state.onAnimationEnd(isImeAnimation = true))
        assertFalse(state.isAnimating)
    }

    @Test
    fun ignoresNonImeAnimations() {
        val state = ImeInsetsAnimatorState()
        assertEquals(48, state.onApplyWindowInsets(48))

        state.onAnimationPrepare(isImeAnimation = false)
        assertFalse(state.isAnimating)
        assertEquals(64, state.onApplyWindowInsets(64))
        assertNull(state.onAnimationProgress(50, hasImeAnimation = false))
        assertNull(state.onAnimationEnd(isImeAnimation = false))
    }

    @Test
    fun restoresPreviousInsetIfAnimationEndsBeforeApplyWindowInsets() {
        val state = ImeInsetsAnimatorState()
        assertEquals(48, state.onApplyWindowInsets(48))

        state.onAnimationPrepare(isImeAnimation = true)
        assertEquals(180, state.onAnimationProgress(180, hasImeAnimation = true))
        assertEquals(48, state.onAnimationEnd(isImeAnimation = true))
    }
}
