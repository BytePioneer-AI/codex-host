package ai.bytepioneer.codexhost.android

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.os.Build
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner

internal class NotificationSettingsDialog(private val activity: NativeActivity) : DefaultLifecycleObserver {
    init { activity.lifecycle.addObserver(this) }

    private var panel: android.app.Dialog? = null
    private var refreshPanel: (() -> Unit)? = null
    private val notificationAccess = activity.registerForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult(),
    ) {
        if (androidx.core.app.NotificationManagerCompat.from(activity).areNotificationsEnabled()) {
            TaskNotifications.enable(activity, true)
        }
        refreshPanel?.invoke()
    }
    private val permission = activity.registerForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { granted ->
        TaskNotifications.enable(activity, granted)
        if (!granted) activity.tell(R.string.notify_permission)
        refreshPanel?.invoke()
    }

    override fun onResume(owner: LifecycleOwner) { refreshPanel?.invoke() }
    override fun onDestroy(owner: LifecycleOwner) { panel?.dismiss() }

    fun show() = with(activity) {
        if (isFinishing || isDestroyed || panel != null) return@with
        fun color(id: Int) = ContextCompat.getColor(this, id)
        fun rounded(id: Int, radius: Int) = GradientDrawable().apply {
            setColor(color(id))
            cornerRadius = dp(radius).toFloat()
        }
        val dialog = android.app.Dialog(this)
        dialog.requestWindowFeature(android.view.Window.FEATURE_NO_TITLE)
        val frame = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = rounded(R.color.surface_card, 18)
            clipToOutline = true
        }
        val header = LinearLayout(this).apply {
            gravity = android.view.Gravity.CENTER_VERTICAL
            setPadding(dp(20), dp(6), dp(6), dp(6))
            frame.addView(this, -1, -2)
        }
        header.addView(TextView(this).apply {
            setText(R.string.notify_settings)
            setTextColor(color(R.color.text_primary))
            textSize = 18f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(android.widget.ImageButton(this).apply {
            setImageResource(R.drawable.ic_notify_close)
            setColorFilter(color(R.color.text_secondary))
            background = null
            contentDescription = getString(R.string.notify_close)
            setOnClickListener { dialog.dismiss() }
        }, dp(48), dp(48))
        val body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), 0, dp(20), dp(18))
        }
        fun label(textId: Int) = TextView(this).apply {
            setText(textId)
            textSize = 12f
            setTextColor(color(R.color.text_secondary))
            setLineSpacing(dp(2).toFloat(), 1f)
            body.addView(this)
        }
        fun section(id: Int) {
            body.addView(View(this).apply { setBackgroundColor(color(R.color.border_hairline)) },
                LinearLayout.LayoutParams(-1, 1).apply { topMargin = dp(12) })
            label(id).apply {
                setPadding(0, dp(15), 0, dp(4))
                setTypeface(typeface, android.graphics.Typeface.BOLD)
                ViewCompat.setAccessibilityHeading(this, true)
            }
        }
        fun toggle(textId: Int) = androidx.appcompat.widget.SwitchCompat(this).apply {
            setText(textId)
            setTextColor(color(R.color.text_primary))
            minHeight = dp(48)
            textSize = 14f
            setPadding(0, 0, 0, 0)
            showText = false
            switchMinWidth = dp(36)
            switchPadding = dp(16)
            splitTrack = false
            val inset = dp(2)
            val states = arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf())
            trackDrawable = object : GradientDrawable() {
                override fun getPadding(padding: android.graphics.Rect): Boolean {
                    padding.set(inset, 0, inset, 0)
                    return true
                }
            }.apply {
                setSize(dp(36), dp(20))
                cornerRadius = dp(10).toFloat()
                setColor(android.graphics.Color.WHITE)
            }
            trackTintList = ColorStateList(states, intArrayOf(
                color(R.color.notify_track_on), color(R.color.notify_track_off),
            ))
            // Optical insets on the thumb would also shrink the track in SwitchCompat.
            thumbDrawable = object : GradientDrawable() {
                override fun draw(canvas: android.graphics.Canvas) {
                    val save = canvas.save()
                    canvas.scale(1f, 0.8f, bounds.exactCenterX(), bounds.exactCenterY())
                    super.draw(canvas)
                    canvas.restoreToCount(save)
                }
            }.apply {
                shape = GradientDrawable.OVAL
                setSize(dp(16), dp(20))
                setColor(android.graphics.Color.WHITE)
            }
            thumbTintList = ColorStateList(states, intArrayOf(
                color(R.color.notify_thumb_on), color(R.color.notify_thumb_off),
            ))
            body.addView(this, -1, -2)
        }
        fun action(title: Int, click: () -> Unit): TextView {
            val row = LinearLayout(this).apply {
                gravity = android.view.Gravity.CENTER_VERTICAL
                minimumHeight = dp(48)
                body.addView(this)
            }
            row.addView(TextView(this).apply {
                setText(title)
                setPadding(0, 0, dp(16), 0)
                setTextColor(color(R.color.text_primary))
                textSize = 14f
            }, LinearLayout.LayoutParams(0, -2, 1f))
            return TextView(this).apply {
                gravity = android.view.Gravity.CENTER
                setTextColor(color(R.color.text_primary))
                textSize = 14f
                val surface = rounded(R.color.notify_action, 10)
                background = InsetDrawable(android.graphics.drawable.RippleDrawable(
                    ColorStateList.valueOf(color(R.color.border_hairline)), surface, null,
                ), 0, dp(5), 0, dp(5))
                minHeight = dp(50)
                minWidth = dp(80)
                setPaddingRelative(dp(16), dp(10), dp(16), dp(10))
                contentDescription = getString(title)
                isFocusable = true
                setOnClickListener { click() }
                row.addView(this)
            }
        }
        fun settings(intent: Intent, requestAccess: Boolean = false) {
            fun launch(target: Intent) {
                if (requestAccess) notificationAccess.launch(target) else startActivity(target)
            }
            try { launch(intent) } catch (_: ActivityNotFoundException) {
                launch(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:$packageName")))
            }
        }
        val master = toggle(R.string.notify_master)
        val detail = label(R.string.notify_no_host)
        val ongoing = toggle(R.string.notify_ongoing)
        label(R.string.notify_ongoing_hint)
        section(R.string.notify_types)
        val categories = TaskNotifications.categories.map { (key, title) ->
            toggle(title).apply {
                isChecked = TaskNotifications.kind(activity, key)
                setOnCheckedChangeListener { _, checked -> TaskNotifications.setKind(activity, key, checked) }
            }
        }
        section(R.string.notify_optional)
        val power = getSystemService(android.os.PowerManager::class.java)!!
        val battery = action(R.string.notify_battery) {
            if (power.isIgnoringBatteryOptimizations(packageName)) {
                settings(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } else {
                settings(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:$packageName")))
            }
        }
        val binding = action(R.string.notify_accessibility) {
            settings(Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        label(R.string.notify_binding_description)
        val prefs = TaskNotifications.prefs(this)
        val manager = androidx.core.app.NotificationManagerCompat.from(this)
        var updating = false
        refreshPanel = {
            updating = true
            val confirm = TaskNotifications.needsConfirmation(this)
            master.isChecked = TaskNotifications.enabled(this) && manager.areNotificationsEnabled() && !confirm
            ongoing.isChecked = DirectNotificationService.statusChannel(this).importance !=
                android.app.NotificationManager.IMPORTANCE_NONE
            categories.forEach { it.isEnabled = master.isChecked; it.alpha = if (master.isChecked) 1f else 0.5f }
            val name = TaskNotifications.current?.let { runCatching { HostStore.getInstance(this).get(it)?.profile?.name }.getOrNull() }
            detail.text = getString(
                if (confirm) R.string.notify_network_confirm else R.string.notify_follow,
                name ?: getString(R.string.notify_no_host),
            )
            battery.setText(if (power.isIgnoringBatteryOptimizations(packageName)) R.string.notify_allowed else R.string.notify_apply)
            binding.setText(if (NotificationBinding.bound) R.string.notify_allowed else R.string.notify_apply)
            updating = false
        }
        ongoing.setOnClickListener {
            // Android owns channel importance. Reflect the actual value even if the user cancels.
            refreshPanel?.invoke()
            settings(Intent(android.provider.Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName)
                .putExtra(android.provider.Settings.EXTRA_CHANNEL_ID, DirectNotificationService.LINK))
        }
        master.setOnCheckedChangeListener { _, on ->
            if (!updating) {
                when {
                    !on -> TaskNotifications.enable(this, false)
                    Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) !=
                        android.content.pm.PackageManager.PERMISSION_GRANTED &&
                        !prefs.getBoolean("requested", false) -> {
                        prefs.edit().putBoolean("requested", true).apply()
                        permission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                    }
                    !manager.areNotificationsEnabled() -> settings(
                        Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName),
                        requestAccess = true,
                    )
                    else -> TaskNotifications.confirmAndEnable(this)
                }
                refreshPanel?.invoke()
            }
        }
        refreshPanel?.invoke()
        frame.addView(android.widget.ScrollView(this).apply { addView(body) }, LinearLayout.LayoutParams(-1, -2, 1f))
        dialog.setContentView(frame)
        dialog.setOnDismissListener { refreshPanel = null; panel = null }
        dialog.window?.apply {
            setBackgroundDrawableResource(android.R.color.transparent)
            setDimAmount(0.32f)
            setLayout(minOf(resources.displayMetrics.widthPixels - dp(32), dp(440)), -2)
        }
        panel = dialog
        dialog.show()
    }
}
