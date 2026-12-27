package ai.bytepioneer.codexhost.android.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.Request

internal sealed interface DirectEvent {
    data object Ready : DirectEvent
    data object Closed : DirectEvent
    data class Alert(val kind: String, val title: String, val body: String, val session: String?, val room: String?) : DirectEvent
}

internal object DirectEvents {
    private const val STREAM = "notifications"

    val subscribe = buildJsonObject {
        put("type", "open")
        put("streamId", STREAM)
        put("endpoint", "\$events")
        put("payload", buildJsonObject { put("args", buildJsonObject {}) })
    }.toString()

    fun request(origin: Origin, token: String): Request {
        require(origin.secure || NetworkSecurityPolicy.isPrivateOrLoopback(origin))
        require(token.isNotBlank())
        return Request.Builder().url(origin.url.newBuilder().encodedPath("/api/remote.mux").build())
            .header("Origin", origin.address).header("Authorization", "Bearer $token").build()
    }

    fun destination(origin: Origin, session: String?, room: String?, deliveryId: String? = null): HttpUrl {
        val url = origin.url.newBuilder()
        if (!room.isNullOrBlank()) url.addQueryParameter("room", room)
        else if (!session.isNullOrBlank()) url.addQueryParameter("session", session)
        if (deliveryId != null) url.addQueryParameter("notificationClick", deliveryId)
        return url.build()
    }

    private fun JsonObject.text(key: String) =
        (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }

    fun parse(raw: String): DirectEvent? {
        val frame = runCatching { Json.parseToJsonElement(raw) }.getOrNull() as? JsonObject ?: return null
        if (frame.text("streamId") != STREAM) return null
        when (frame.text("type")) {
            "error", "end" -> return DirectEvent.Closed
            "item" -> Unit
            else -> return null
        }
        val value = frame["value"] as? JsonObject ?: return null
        if (value.text("type") == "ready") return DirectEvent.Ready
        if (value.text("type") != "emit" || value.text("event") != "codexhost/notification") return null
        val args = value["args"] as? kotlinx.serialization.json.JsonArray ?: return null
        val item = args.firstOrNull() as? JsonObject ?: return null
        val kind = item.text("kind") ?: return null
        if (kind !in setOf("turn", "approval", "error", "question")) return null
        return DirectEvent.Alert(kind, item.text("title").orEmpty().take(160), item.text("body").orEmpty().take(512),
            item.text("sessionId"), item.text("roomId"))
    }
}
