package ai.bytepioneer.codexhost.android

import android.graphics.Typeface
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import com.google.android.material.dialog.MaterialAlertDialogBuilder

internal object AppSettingsDialog {
    fun show(activity: NativeActivity) {
        fun color(id: Int) = ContextCompat.getColor(activity, id)
        val toggle = SwitchCompat(activity).apply {
            isChecked = SessionPreferences.keepAliveInBackground(activity)
            contentDescription = activity.getString(R.string.settings_keep_alive)
            setOnCheckedChangeListener { _, checked ->
                SessionPreferences.setKeepAliveInBackground(activity, checked)
            }
        }
        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(activity.dp(20), activity.dp(8), activity.dp(20), activity.dp(4))
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = activity.dp(48)
                addView(TextView(activity).apply {
                    setText(R.string.settings_keep_alive)
                    setTextColor(color(R.color.text_primary))
                    textSize = 15f
                    setTypeface(typeface, Typeface.BOLD)
                }, LinearLayout.LayoutParams(0, -2, 1f))
                addView(toggle, LinearLayout.LayoutParams(-2, -2))
            }, LinearLayout.LayoutParams(-1, -2))
            addView(TextView(activity).apply {
                setText(R.string.settings_keep_alive_detail)
                setTextColor(color(R.color.text_secondary))
                textSize = 13f
                setLineSpacing(activity.dp(2).toFloat(), 1f)
            }, LinearLayout.LayoutParams(-1, -2))
        }
        MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.settings_title)
            .setView(container)
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }
}
