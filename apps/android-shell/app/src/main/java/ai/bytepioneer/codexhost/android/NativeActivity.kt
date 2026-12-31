package ai.bytepioneer.codexhost.android

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.view.View
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import ai.bytepioneer.codexhost.android.core.ImeInsetsAnimatorState
import ai.bytepioneer.codexhost.android.core.SystemBarAppearancePolicy

internal abstract class NativeActivity : AppCompatActivity() {
    protected val store by lazy { HostStore.getInstance(applicationContext) }
    protected val uiExecutor by lazy { ContextCompat.getMainExecutor(this) }

    protected fun isSystemNightMode(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

    @Suppress("DEPRECATION")
    protected fun applySystemBarAppearance(
        lightSystemBars: Boolean,
        backgroundColor: Int? = null,
    ) {
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = lightSystemBars
            isAppearanceLightNavigationBars = lightSystemBars
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        } else {
            SystemBarAppearancePolicy.resolveLegacyWindowColors(
                sdkInt = Build.VERSION.SDK_INT,
                lightSystemBars = lightSystemBars,
                backgroundColor = backgroundColor,
            )?.let { colors ->
                window.statusBarColor = colors.statusBarColor
                window.navigationBarColor = colors.navigationBarColor
            }
        }
    }

    protected fun installEdgeToEdge(
        root: View,
        topView: View,
        bottomView: View,
        includeIme: Boolean = false,
    ) {
        enableEdgeToEdge()
        applySystemBarAppearance(
            lightSystemBars = !isSystemNightMode(),
            backgroundColor = ContextCompat.getColor(this, R.color.canvas_bg),
        )

        val initialRootLeft = root.paddingLeft
        val initialRootRight = root.paddingRight
        val initialTop = topView.paddingTop
        val initialBottom = bottomView.paddingBottom
        val baseTypes = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        val allTypes = baseTypes or if (includeIme) WindowInsetsCompat.Type.ime() else 0
        val imeState = if (includeIme) ImeInsetsAnimatorState() else null

        fun applyBottomInset(bottomInset: Int) {
            val targetBottom = initialBottom + bottomInset
            if (bottomView.paddingBottom != targetBottom) {
                bottomView.updatePadding(bottom = targetBottom)
            }
        }

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val safe = insets.getInsets(allTypes)
            val targetLeft = initialRootLeft + safe.left
            val targetRight = initialRootRight + safe.right
            if (root.paddingLeft != targetLeft || root.paddingRight != targetRight) {
                root.updatePadding(left = targetLeft, right = targetRight)
            }
            val targetTop = initialTop + safe.top
            if (topView.paddingTop != targetTop) {
                topView.updatePadding(top = targetTop)
            }
            val bottomToApply = if (imeState != null) {
                imeState.onApplyWindowInsets(safe.bottom)
            } else {
                safe.bottom
            }
            if (bottomToApply != null) {
                applyBottomInset(bottomToApply)
            }
            // The native container has applied these insets; do not let WebView apply them again.
            WindowInsetsCompat.CONSUMED
        }

        if (imeState != null) {
            ViewCompat.setWindowInsetsAnimationCallback(
                root,
                object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_STOP) {
                    override fun onPrepare(animation: WindowInsetsAnimationCompat) {
                        imeState.onAnimationPrepare(
                            isImeAnimation = (animation.typeMask and WindowInsetsCompat.Type.ime()) != 0,
                        )
                    }

                    override fun onProgress(
                        insets: WindowInsetsCompat,
                        runningAnimations: List<WindowInsetsAnimationCompat>,
                    ): WindowInsetsCompat {
                        val hasImeAnimation = runningAnimations.any {
                            (it.typeMask and WindowInsetsCompat.Type.ime()) != 0
                        }
                        val safe = insets.getInsets(allTypes)
                        imeState.onAnimationProgress(safe.bottom, hasImeAnimation)?.let(::applyBottomInset)
                        return insets
                    }

                    override fun onEnd(animation: WindowInsetsAnimationCompat) {
                        val isImeAnimation = (animation.typeMask and WindowInsetsCompat.Type.ime()) != 0
                        val settled = imeState.onAnimationEnd(isImeAnimation)
                        if (settled != null) {
                            applyBottomInset(settled)
                        } else if (isImeAnimation && !imeState.isAnimating) {
                            ViewCompat.getRootWindowInsets(root)?.getInsets(allTypes)?.bottom?.let(::applyBottomInset)
                        }
                    }
                },
            )
        }
    }

    internal fun hideImeIfVisible(targetView: View = window.decorView) {
        val imeVisible = ViewCompat.getRootWindowInsets(targetView)?.isVisible(WindowInsetsCompat.Type.ime())
        if (imeVisible != false) {
            WindowCompat.getInsetsController(window, targetView).hide(WindowInsetsCompat.Type.ime())
        }
    }

    protected val notificationSettings = NotificationSettingsDialog(this)
    protected val launcherIconPicker by lazy { LauncherIconPicker(this) }

    internal fun showNotificationSettings() = notificationSettings.show()

    internal fun dp(value: Int) = (value * resources.displayMetrics.density + 0.5f).toInt()

    internal fun tell(text: Int) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    protected fun openInBrowser(rawUrl: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(rawUrl)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            tell(R.string.no_browser)
        }
    }
}
