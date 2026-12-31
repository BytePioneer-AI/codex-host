package ai.bytepioneer.codexhost.android

import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.WebView
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import ai.bytepioneer.codexhost.android.core.Origin
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.radiobutton.MaterialRadioButton

internal class LauncherIconPicker(private val activity: NativeActivity) : DefaultLifecycleObserver {
    private var dialog: AlertDialog? = null

    init { activity.lifecycle.addObserver(this) }

    // The page can open this local picker, never read a preference or choose an icon.
    fun install(view: WebView, origin: Origin, visible: () -> Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(
            view, "__codexhostAndroidLauncherIcon", setOf(origin.address),
        ) { _, message, source, mainFrame, _ ->
            if (mainFrame && Origin.parse(source.toString()) == origin &&
                message.type == WebMessageCompat.TYPE_STRING && message.data == "settings" &&
                visible() && view.hasWindowFocus()
            ) show()
        }
    }

    fun show(onChanged: () -> Unit = {}) {
        if (dialog != null || activity.isFinishing || activity.isDestroyed) return
        val enabled = runCatching { LauncherIcons.active(activity) }.getOrElse {
            activity.tell(R.string.launcher_icon_failed)
            return
        }
        val selected = enabled.singleOrNull()
        val builder = MaterialAlertDialogBuilder(activity)
        val context = builder.context
        val choices = RadioGroup(context).apply {
            orientation = RadioGroup.VERTICAL
            setPadding(activity.dp(20), activity.dp(8), activity.dp(20), 0)
            addView(TextView(context).apply {
                setText(R.string.launcher_icon_hint)
                setTextColor(context.getColor(R.color.text_secondary))
                setPadding(activity.dp(4), 0, activity.dp(4), activity.dp(10))
            })
        }
        for (preset in LauncherIcon.entries) {
            val option = MaterialRadioButton(context).apply {
                id = View.generateViewId()
                tag = preset
                minHeight = activity.dp(56)
                setText(preset.title)
                setTextColor(context.getColor(R.color.text_primary))
                val preview = context.getDrawable(preset.icon)
                preview?.setBounds(0, 0, activity.dp(36), activity.dp(36))
                setCompoundDrawablesRelative(preview, null, null, null)
                compoundDrawablePadding = activity.dp(12)
                setPaddingRelative(activity.dp(8), 0, 0, 0)
            }
            choices.addView(option, MATCH_PARENT, WRAP_CONTENT)
            if (preset == selected) choices.check(option.id)
        }
        val currentId = choices.checkedRadioButtonId
        val picker = builder.setTitle(R.string.launcher_icon_title)
            .setView(ScrollView(context).apply { addView(choices) })
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.launcher_icon_apply) { _, _ ->
                val checked = choices.findViewById<View>(choices.checkedRadioButtonId)
                val target = checked?.tag as? LauncherIcon ?: return@setPositiveButton
                runCatching { LauncherIcons.select(activity, target) }
                    .onSuccess {
                        onChanged()
                        activity.tell(R.string.launcher_icon_changed)
                    }
                    .onFailure { activity.tell(R.string.launcher_icon_failed) }
            }
            .setOnDismissListener { if (dialog === it) dialog = null }
            .show()
        dialog = picker
        val applyButton = picker.getButton(AlertDialog.BUTTON_POSITIVE)
        applyButton.isEnabled = false
        choices.setOnCheckedChangeListener { _, id ->
            applyButton.isEnabled = id != View.NO_ID && id != currentId
        }
    }

    fun dismiss() = dialog?.dismiss()

    override fun onDestroy(owner: LifecycleOwner) {
        dismiss()
    }
}
