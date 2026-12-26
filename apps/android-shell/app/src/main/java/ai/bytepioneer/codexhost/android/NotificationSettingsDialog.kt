package ai.bytepioneer.codexhost.android

import android.Manifest
import android.app.Dialog
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.Window
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.widget.SwitchCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner

internal class NotificationSettingsDialog(private val activity: NativeActivity) : DefaultLifecycleObserver {
    init { activity.lifecycle.addObserver(this) }

    private var panel: Dialog? = null
    private var refreshPanel: (() -> Unit)? = null
    private var pendingHost: String? = null
    private var pendingNetwork: Network? = null

    private fun rememberPendingContext() {
        pendingHost = TaskNotifications.current
        pendingNetwork = TaskNotifications.activeNetwork(activity)
    }

    private fun clearPendingContext() {
        pendingHost = null
        pendingNetwork = null
    }

    private fun completePendingEnable() {
        val host = pendingHost
        val network = pendingNetwork
        clearPendingContext()
        val currentHost = TaskNotifications.current
        val currentNetwork = TaskNotifications.activeNetwork(activity)
        if (currentHost != null &&
            (currentHost != host || currentNetwork != network || TaskNotifications.needsConfirmation(activity))
        ) {
            refreshPanel?.invoke()
            return
        }
        TaskNotifications.confirmAndEnable(activity)
        refreshPanel?.invoke()
    }

    private val notificationAccess = activity.registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) {
        if (NotificationManagerCompat.from(activity).areNotificationsEnabled()) {
            completePendingEnable()
        } else {
            clearPendingContext()
            refreshPanel?.invoke()
        }
    }

    private val permission = activity.registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            completePendingEnable()
        } else {
            clearPendingContext()
            TaskNotifications.enable(activity, false)
            activity.tell(R.string.notify_permission)
            refreshPanel?.invoke()
        }
    }

    override fun onResume(owner: LifecycleOwner) { refreshPanel?.invoke() }
    override fun onDestroy(owner: LifecycleOwner) { panel?.dismiss() }

    private fun settings(intent: Intent, requestAccess: Boolean = false) = with(activity) {
        fun launch(target: Intent) {
            if (requestAccess) notificationAccess.launch(target) else startActivity(target)
        }
        try { launch(intent) } catch (_: ActivityNotFoundException) {
            launch(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
    }

    fun canRequestPermission(): Boolean = with(activity) {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED &&
            !TaskNotifications.prefs(this).getBoolean("requested", false)
    }

    fun requestEnable() = with(activity) {
        when {
            canRequestPermission() -> {
                rememberPendingContext()
                TaskNotifications.prefs(this).edit().putBoolean("requested", true).apply()
                permission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            !NotificationManagerCompat.from(this).areNotificationsEnabled() -> {
                rememberPendingContext()
                settings(
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, packageName),
                    requestAccess = true,
                )
            }
            else -> TaskNotifications.confirmAndEnable(this)
        }
    }

    fun show() = with(activity) {
        if (isFinishing || isDestroyed || panel != null) return@with
        fun color(id: Int) = ContextCompat.getColor(this, id)
        fun rounded(id: Int, radius: Int) = GradientDrawable().apply {
            setColor(color(id))
            cornerRadius = dp(radius).toFloat()
        }
        val dialog = Dialog(this)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        val frame = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = rounded(R.color.surface_card, 18)
            clipToOutline = true
        }
        val header = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(20), dp(6), dp(6), dp(6))
            frame.addView(this, -1, -2)
        }
        header.addView(TextView(this).apply {
            setText(R.string.notify_settings)
            setTextColor(color(R.color.text_primary))
            textSize = 18f
            setTypeface(typeface, Typeface.BOLD)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(ImageButton(this).apply {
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
        fun label(parent: LinearLayout, textId: Int, topMarginDp: Int = 0) = TextView(this).apply {
            setText(textId)
            textSize = 12f
            setTextColor(color(R.color.text_secondary))
            setLineSpacing(dp(2).toFloat(), 1f)
            parent.addView(this, LinearLayout.LayoutParams(-1, -2).apply {
                if (topMarginDp > 0) topMargin = dp(topMarginDp)
            })
        }
        fun toggle(textId: Int) = SwitchCompat(this).apply {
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
                override fun getPadding(padding: Rect): Boolean {
                    padding.set(inset, 0, inset, 0)
                    return true
                }
            }.apply {
                setSize(dp(36), dp(20))
                cornerRadius = dp(10).toFloat()
                setColor(Color.WHITE)
            }
            trackTintList = ColorStateList(states, intArrayOf(
                color(R.color.notify_track_on), color(R.color.notify_track_off),
            ))
            // Optical insets on the thumb would also shrink the track in SwitchCompat.
            thumbDrawable = object : GradientDrawable() {
                override fun draw(canvas: Canvas) {
                    val save = canvas.save()
                    canvas.scale(1f, 0.8f, bounds.exactCenterX(), bounds.exactCenterY())
                    super.draw(canvas)
                    canvas.restoreToCount(save)
                }
            }.apply {
                shape = GradientDrawable.OVAL
                setSize(dp(16), dp(20))
                setColor(Color.WHITE)
            }
            thumbTintList = ColorStateList(states, intArrayOf(
                color(R.color.notify_thumb_on), color(R.color.notify_thumb_off),
            ))
            body.addView(this, -1, -2)
        }
        fun action(parent: LinearLayout, title: Int, topMarginDp: Int = 0, click: () -> Unit): TextView {
            val row = LinearLayout(this).apply {
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = dp(48)
                parent.addView(this, LinearLayout.LayoutParams(-1, -2).apply {
                    if (topMarginDp > 0) topMargin = dp(topMarginDp)
                })
            }
            row.addView(TextView(this).apply {
                setText(title)
                setPadding(0, 0, dp(16), 0)
                setTextColor(color(R.color.text_primary))
                textSize = 14f
            }, LinearLayout.LayoutParams(0, -2, 1f))
            return TextView(this).apply {
                gravity = Gravity.CENTER
                setTextColor(color(R.color.text_primary))
                textSize = 14f
                val surface = rounded(R.color.notify_action, 10)
                background = InsetDrawable(RippleDrawable(
                    ColorStateList.valueOf(color(R.color.border_hairline)), surface, null,
                ), 0, dp(5), 0, dp(5))
                minHeight = dp(50)
                minWidth = dp(80)
                setPaddingRelative(dp(16), dp(10), dp(16), dp(10))
                isFocusable = true
                setOnClickListener { click() }
                row.addView(this)
            }
        }
        val master = toggle(R.string.notify_master)
        val detail = label(body, R.string.notify_no_host, topMarginDp = 2)

        val systemSection = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            body.addView(this, LinearLayout.LayoutParams(-1, -2))
        }
        systemSection.addView(View(this).apply { setBackgroundColor(color(R.color.border_hairline)) },
            LinearLayout.LayoutParams(-1, 1).apply { topMargin = dp(14) })
        label(systemSection, R.string.notify_system_settings).apply {
            setPadding(0, dp(14), 0, dp(6))
            setTypeface(typeface, Typeface.BOLD)
            ViewCompat.setAccessibilityHeading(this, true)
        }
        val power = getSystemService(PowerManager::class.java)!!
        val battery = action(systemSection, R.string.notify_battery) {
            if (power.isIgnoringBatteryOptimizations(packageName)) {
                settings(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } else {
                settings(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            }
        }
        val ongoing = action(systemSection, R.string.notify_ongoing, topMarginDp = 4) {
            settings(Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, DirectNotificationService.LINK))
        }
        label(systemSection, R.string.notify_ongoing_hint, topMarginDp = 2)

        val manager = NotificationManagerCompat.from(this)
        var updating = false
        refreshPanel = {
            updating = true
            val confirm = TaskNotifications.needsConfirmation(this)
            val masterOn = TaskNotifications.enabled(this) && manager.areNotificationsEnabled() && !confirm
            master.isChecked = masterOn
            systemSection.visibility = if (masterOn) View.VISIBLE else View.GONE
            val name = TaskNotifications.current?.let { runCatching { HostStore.getInstance(this).get(it)?.profile?.name }.getOrNull() }
            detail.text = getString(
                if (confirm) R.string.notify_network_confirm else R.string.notify_follow,
                name ?: getString(R.string.notify_no_host),
            )
            val batteryLabel = getString(
                if (power.isIgnoringBatteryOptimizations(packageName)) R.string.notify_enabled else R.string.notify_open_settings,
            )
            battery.text = batteryLabel
            battery.contentDescription = "${getString(R.string.notify_battery)}, $batteryLabel"
            val ongoingLabel = getString(
                if (DirectNotificationService.statusChannel(this).importance == NotificationManager.IMPORTANCE_NONE) {
                    R.string.notify_hidden
                } else {
                    R.string.notify_channel_settings
                },
            )
            ongoing.text = ongoingLabel
            ongoing.contentDescription = "${getString(R.string.notify_ongoing)}, $ongoingLabel"
            updating = false
        }
        master.setOnCheckedChangeListener { _, on ->
            if (!updating) {
                if (on) requestEnable() else TaskNotifications.enable(this, false)
                refreshPanel?.invoke()
            }
        }
        refreshPanel?.invoke()
        frame.addView(ScrollView(this).apply { addView(body) }, LinearLayout.LayoutParams(-1, -2, 1f))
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
