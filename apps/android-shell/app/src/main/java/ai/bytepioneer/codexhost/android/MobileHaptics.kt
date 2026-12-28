package ai.bytepioneer.codexhost.android

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View

internal object MobileHaptics {
    fun impact(view: View?, style: String? = "light") {
        if (view == null) return
        val constant = when (style) {
            "heavy" -> HapticFeedbackConstants.LONG_PRESS
            "medium" -> HapticFeedbackConstants.CONTEXT_CLICK
            else -> HapticFeedbackConstants.CLOCK_TICK
        }
        view.performHapticFeedback(constant)
    }

    fun selection(view: View?) {
        if (view == null) return
        val constant = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            HapticFeedbackConstants.SEGMENT_TICK
        } else {
            HapticFeedbackConstants.CLOCK_TICK
        }
        view.performHapticFeedback(constant)
    }

    fun notification(view: View?, type: String?) {
        if (view == null) return
        val constant = when (type) {
            "success" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                HapticFeedbackConstants.CONFIRM
            } else {
                HapticFeedbackConstants.VIRTUAL_KEY
            }
            "warning" -> HapticFeedbackConstants.CONTEXT_CLICK
            "error" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                HapticFeedbackConstants.REJECT
            } else {
                HapticFeedbackConstants.LONG_PRESS
            }
            else -> return
        }
        view.performHapticFeedback(constant)
    }
}
