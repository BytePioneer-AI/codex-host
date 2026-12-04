package ai.bytepioneer.codexhost.android

import ai.bytepioneer.codexhost.android.core.WebPushRpcClient
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

internal class UnifiedPushNotificationService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        UnifiedPushCoordinator.onEndpointReceived(this, instance, endpoint)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) return
        if (!NotificationPreferences.isEnabled(this)) return
        if (NotificationPreferences.transportMode(this) != NotificationTransportMode.UNIFIED_PUSH) return
        val raw = message.content.decodeToString()
        val parsed = WebPushRpcClient.parsePushMessageJson(raw) ?: return
        // Suppress duplicate native alerts when the user is actively viewing the same host
        // (except explicit test notifications triggered from settings).
        if (parsed.kind != "test" && NotificationForegroundService.activeForegroundHostId() == instance) return
        val hostName = runCatching { HostStore(this).get(instance)?.profile?.name }.getOrNull()
        NotificationCenter.postAlert(
            context = this,
            hostId = instance,
            hostName = hostName,
            message = parsed,
        )
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        UnifiedPushCoordinator.onRegistrationFailed(this, instance, reason)
    }

    override fun onUnregistered(instance: String) {
        UnifiedPushCoordinator.onUnregistered(this, instance)
    }
}
