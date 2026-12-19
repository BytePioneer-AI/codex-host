package ai.bytepioneer.codexhost.android

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import ai.bytepioneer.codexhost.android.core.NotificationPolicy
import ai.bytepioneer.codexhost.android.core.DirectEvent
import android.view.accessibility.AccessibilityEvent
import androidx.core.app.NotificationManagerCompat

internal object TaskNotifications {
    val categories = mapOf(
        "turn" to R.string.notify_turn,
        "error" to R.string.notify_error,
        "approval" to R.string.notify_approval,
        "question" to R.string.notify_question,
    )

    fun prefs(context: Context) = context.getSharedPreferences("task_notifications", Context.MODE_PRIVATE)
    fun enabled(context: Context) = prefs(context).getBoolean("enabled", false)
    var visible: Pair<String, String>? = null
    fun accepts(context: Context, source: String, event: DirectEvent.Alert) = NotificationPolicy.deliver(
        source, current, visible?.takeIf { it.first == source }?.second,
        enabled(context), kind(context, event.kind), event.session, event.room,
    )
    fun setKind(context: Context, kind: String, value: Boolean) {
        prefs(context).edit().putBoolean(kind, value).apply()
    }
    fun kind(context: Context, kind: String) = prefs(context).getBoolean(kind, true)

    // Process-local: do not silently reopen a saved computer after a cold start.
    @Volatile var current: String? = null
        private set

    val httpNetworks = ai.bytepioneer.codexhost.android.core.HttpNetworkPins<Network>()

    private fun network(context: Context) = context.getSystemService(ConnectivityManager::class.java)?.activeNetwork
    fun needsConfirmation(context: Context) = current?.let { httpNetworks.needsConfirmation(it, network(context)) } == true

    // Permission callbacks must never authorize a different HTTP network.
    fun confirmAndEnable(context: Context) {
        current?.let { httpNetworks.confirm(it, network(context)) }
        enable(context, true)
    }

    fun enable(context: Context, value: Boolean) {
        prefs(context).edit().putBoolean("enabled", value).apply()
        follow(context, current)
    }

    fun forget(id: String) {
        httpNetworks.forget(id)
        if (current == id) current = null
    }

    fun follow(context: Context, id: String?) {
        current = id
        val target = NotificationPolicy.target(id, enabled(context), NotificationManagerCompat.from(context).areNotificationsEnabled())
        if (target == null || needsConfirmation(context)) {
            context.stopService(android.content.Intent(context, DirectNotificationService::class.java))
        } else if (DirectNotificationService.listening != target) {
            DirectNotificationService.start(context, target)
        }
    }
}

// Optional binding only. No event types, window retrieval, screenshots or gesture capabilities.
internal class NotificationBinding : AccessibilityService() {
    companion object {
        @Volatile var bound = false
            private set
    }
    override fun onServiceConnected() { bound = true }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
    override fun onDestroy() {
        bound = false
        super.onDestroy()
    }
}
