package ai.bytepioneer.codexhost.android

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import androidx.core.app.NotificationManagerCompat
import ai.bytepioneer.codexhost.android.core.DirectEvent
import ai.bytepioneer.codexhost.android.core.HttpNetworkPins
import ai.bytepioneer.codexhost.android.core.NotificationPolicy
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.RelayClientCertificateStore
import java.util.concurrent.ConcurrentHashMap

internal object TaskNotifications {
    val categories = mapOf(
        "turn" to R.string.notify_turn,
        "error" to R.string.notify_error,
        "approval" to R.string.notify_approval,
        "question" to R.string.notify_question,
    )

    private const val PREF_INITIAL_ONBOARDING_DONE = "initial_onboarding_done"

    fun prefs(context: Context) = context.getSharedPreferences("task_notifications", Context.MODE_PRIVATE)
    fun enabled(context: Context) = prefs(context).getBoolean("enabled", false)
    fun isInitialOnboardingDone(context: Context) = prefs(context).getBoolean(PREF_INITIAL_ONBOARDING_DONE, false)
    fun markInitialOnboardingDone(context: Context) {
        prefs(context).edit().putBoolean(PREF_INITIAL_ONBOARDING_DONE, true).apply()
    }
    var visible: Pair<String, String>? = null
    fun accepts(context: Context, source: String, event: DirectEvent.Alert) = NotificationPolicy.deliver(
        source, current, visible?.takeIf { it.first == source }?.second,
        enabled(context), event.session, event.room,
    )

    // Process-local: do not silently reopen a saved computer after a cold start.
    @Volatile var current: String? = null
        private set

    val httpNetworks = HttpNetworkPins<Network>()
    val relayClientCertificates = RelayClientCertificateStore<RelayClientCertificate>()
    private val invalidated = ConcurrentHashMap.newKeySet<String>()

    fun activeNetwork(context: Context): Network? =
        context.getSystemService(ConnectivityManager::class.java)?.activeNetwork

    fun needsConfirmation(context: Context) = current?.let { httpNetworks.needsConfirmation(it, activeNetwork(context)) } == true

    fun markInvalid(id: String) {
        invalidated.add(id)
    }

    fun isInvalid(id: String): Boolean = invalidated.contains(id)

    // Permission callbacks must never authorize a different HTTP network.
    fun confirmAndEnable(context: Context) {
        current?.let {
            invalidated.remove(it)
            httpNetworks.confirm(it, activeNetwork(context))
        }
        enable(context, true)
    }

    fun enable(context: Context, value: Boolean) {
        prefs(context).edit()
            .putBoolean("enabled", value)
            .putBoolean(PREF_INITIAL_ONBOARDING_DONE, true)
            .apply()
        follow(context, current)
    }

    fun rememberClientCertificate(
        context: Context,
        id: String,
        relayOrigin: Origin,
        identity: RelayClientCertificate,
    ) {
        relayClientCertificates.remember(id, relayOrigin, identity)
        val target = NotificationPolicy.target(
            current?.takeIf { it == id },
            enabled(context),
            NotificationManagerCompat.from(context).areNotificationsEnabled(),
        )
        if (target != null && !needsConfirmation(context) && !isInvalid(target)) {
            DirectNotificationService.start(context, target)
        }
    }

    fun forget(id: String) {
        invalidated.remove(id)
        httpNetworks.forget(id)
        relayClientCertificates.forget(id)
        if (current == id) current = null
    }

    fun follow(context: Context, id: String?) {
        current = id
        val target = NotificationPolicy.target(id, enabled(context), NotificationManagerCompat.from(context).areNotificationsEnabled())
        if (target == null || needsConfirmation(context) || isInvalid(target)) {
            context.stopService(Intent(context, DirectNotificationService::class.java))
        } else if (DirectNotificationService.listening != target) {
            DirectNotificationService.start(context, target)
        }
    }

    fun refresh(context: Context, id: String) {
        val target = NotificationPolicy.target(
            current?.takeIf { it == id },
            enabled(context),
            NotificationManagerCompat.from(context).areNotificationsEnabled(),
        ) ?: return
        if (DirectNotificationService.listening == target && !needsConfirmation(context) && !isInvalid(target)) {
            DirectNotificationService.start(context, target)
        }
    }
}
