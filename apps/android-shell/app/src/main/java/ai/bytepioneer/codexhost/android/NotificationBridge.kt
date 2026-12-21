package ai.bytepioneer.codexhost.android

import android.content.Intent
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import ai.bytepioneer.codexhost.android.core.NotificationDelivery
import ai.bytepioneer.codexhost.android.core.NotificationPolicy
import ai.bytepioneer.codexhost.android.core.Origin

internal class NotificationBridge(
    private val activity: NativeActivity,
    private val pageVisible: () -> Boolean,
) {
    val delivery = NotificationDelivery()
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

    fun reset(navigationId: String? = null) {
        delivery.reset(navigationId)
        port = null
        supportsReceipt = false
        target = null
        refresh()
    }

    // Older pages use the existing URL deep link when no click listener is registered.
    fun beginDelivery(intent: Intent): String? {
        return destination(intent)?.let { delivery.begin() }
    }

    private fun destination(intent: Intent) = NotificationPolicy.destination(
        intent.getStringExtra(DirectNotificationService.SESSION),
        intent.getStringExtra(DirectNotificationService.ROOM),
    )

    fun open(intent: Intent, relay: Boolean = false): Boolean {
        val destination = destination(intent) ?: return false
        val listener = port ?: return false
        if (!pageVisible() || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return false
        val room = destination.takeIf { relay && it.startsWith("room:") }
        val id = if (supportsReceipt) delivery.begin(room) else null
        val message = if (id != null) "click:$id:$destination" else destination
        return runCatching { listener.postMessage(message) }
            .onFailure { if (id != null) delivery.complete(id, cancelled = true) }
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
                        val cancelled = data.startsWith("cancelled:")
                        if (delivery.complete(data.substringAfter(':'), target, cancelled)) received()
                        return@addWebMessageListener
                    }
                    target = data.takeIf { it.length <= 4096 && (it.startsWith("session:") || it.startsWith("room:")) }
                    if (delivery.onVisible(target)) received()
                    refresh()
                }
            }
        }
    }
}
