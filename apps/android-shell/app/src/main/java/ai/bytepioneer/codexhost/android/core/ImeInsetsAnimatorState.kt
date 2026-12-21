package ai.bytepioneer.codexhost.android.core

/**
 * Coordinates [androidx.core.view.OnApplyWindowInsetsListener] with
 * [androidx.core.view.WindowInsetsAnimationCompat.Callback] so bottom IME padding
 * animates frame-by-frame instead of snapping to the end height on frame 0.
 */
internal class ImeInsetsAnimatorState {
    private var activeImeAnimationCount: Int = 0
    private var latestBottomInset: Int? = null

    val isAnimating: Boolean
        get() = activeImeAnimationCount > 0

    fun onApplyWindowInsets(bottomInset: Int): Int? {
        latestBottomInset = bottomInset
        return if (activeImeAnimationCount > 0) null else bottomInset
    }

    fun onAnimationPrepare(isImeAnimation: Boolean) {
        if (isImeAnimation) {
            activeImeAnimationCount += 1
        }
    }

    fun onAnimationProgress(bottomInset: Int, hasImeAnimation: Boolean): Int? =
        if (hasImeAnimation) bottomInset else null

    fun onAnimationEnd(isImeAnimation: Boolean): Int? {
        if (!isImeAnimation) return null
        activeImeAnimationCount = (activeImeAnimationCount - 1).coerceAtLeast(0)
        return if (activeImeAnimationCount == 0) latestBottomInset else null
    }
}
