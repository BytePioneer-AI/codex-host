package ai.bytepioneer.codexhost.android

import android.content.Intent
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import ai.bytepioneer.codexhost.android.core.NotificationPolicy
import ai.bytepioneer.codexhost.android.core.Origin

internal class NotificationBridge(
    private val activity: NativeActivity,
    private val pageVisible: () -> Boolean,
) {
    private var deliveryId: String? = null
    val hasPendingDelivery: Boolean get() = deliveryId != null
    var supportsReceipt = false
        private set
    private var port: JavaScriptReplyProxy? = null
    private var host: String? = null
    private var target: String? = null
    val resumed get() = host != null

    fun resume(id: String) {
        if (host != null && host != id) reset()
        host = id
        refresh()
    }

    fun pause() {
        if (TaskNotifications.visible?.first == host) TaskNotifications.visible = null
        host = null
    }

    fun refresh() {
        val id = host ?: return
        TaskNotifications.visible = target?.takeIf { activity.hasWindowFocus() && pageVisible() }?.let { id to it }
    }

    fun reset() {
        deliveryId = null
        port = null
        supportsReceipt = false
        target = null
        refresh()
    }

    // Older pages use the existing URL deep link when no click listener is registered.
    fun beginDelivery(intent: Intent): String? {
        deliveryId = if (destination(intent) == null) null else java.util.UUID.randomUUID().toString()
        return deliveryId
    }

    private fun destination(intent: Intent) = NotificationPolicy.destination(
        intent.getStringExtra(DirectNotificationService.SESSION),
        intent.getStringExtra(DirectNotificationService.ROOM),
    )

    fun open(intent: Intent): Boolean {
        val destination = destination(intent) ?: return false
        val listener = port ?: return false
        if (!pageVisible() || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return false
        val id = if (supportsReceipt) beginDelivery(intent) else null
        val message = if (id != null) "click:$id:$destination" else destination
        return runCatching { listener.postMessage(message) }
            .onFailure { if (id != null && deliveryId == id) deliveryId = null }
            .isSuccess
    }

    fun install(
        view: WebView,
        origin: Origin,
        current: () -> Boolean,
        received: () -> Unit,
        onListen: () -> Unit = {},
    ) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(
            view, "__codexhostAndroidNotifications", setOf(origin.address),
        ) { _, message, source, mainFrame, proxy ->
            if (!mainFrame || !current() || Origin.parse(source.toString()) != origin ||
                message.type != WebMessageCompat.TYPE_STRING
            ) return@addWebMessageListener
            when (val data = message.data.orEmpty()) {
                "receipts:v2" -> supportsReceipt = true
                "listen" -> {
                    port = proxy
                    onListen()
                }
                "unlisten" -> port = null
                "settings" -> if (view.hasWindowFocus() && pageVisible()) activity.showNotificationSettings()
                else -> {
                    if (data.startsWith("received:") || data.startsWith("cancelled:")) {
                        if (deliveryId == data.substringAfter(':')) {
                            deliveryId = null
                            received()
                        }
                        return@addWebMessageListener
                    }
                    target = data.takeIf { it.length <= 4096 && (it.startsWith("session:") || it.startsWith("room:")) }
                    refresh()
                }
            }
        }
    }
}
