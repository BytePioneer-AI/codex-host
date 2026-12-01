package ai.bytepioneer.codexhost.android.core

import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal data class RemoteNotificationMessage(
    val kind: String,
    val title: String,
    val body: String,
    val tag: String? = null,
    val sessionId: String? = null,
)

internal object RemoteNotificationProtocol {
    const val MUX_PATH: String = "/api/remote.mux"
    const val EVENTS_ENDPOINT: String = "\$events"
    const val NOTIFICATION_EVENT: String = "codexhost/notification"

    private val json = Json { ignoreUnknownKeys = true }
    private val backoffMillis = longArrayOf(2_000L, 4_000L, 8_000L, 15_000L, 30_000L)

    fun buildMuxWebSocketUrl(origin: Origin): String {
        val scheme = if (origin.secure) "wss" else "ws"
        val httpUrl = origin.url
        val defaultPort = if (origin.secure) 443 else 80
        val portSuffix = if (httpUrl.port == defaultPort) "" else ":${httpUrl.port}"
        return "$scheme://${origin.socketHost}$portSuffix$MUX_PATH"
    }

    fun buildSessionDeepLink(origin: Origin, sessionId: String?): String {
        val base = origin.url.toString()
        val trimmed = sessionId?.trim()?.takeIf { it.isNotEmpty() } ?: return base
        val encoded = URLEncoder.encode(trimmed, StandardCharsets.UTF_8.name()).replace("+", "%20")
        return "$base?session=$encoded"
    }

    fun openEventsFrame(streamId: String): String = buildJsonObject {
        put("type", "open")
        put("streamId", streamId)
        put("endpoint", EVENTS_ENDPOINT)
        put("payload", buildJsonObject { put("args", buildJsonObject {}) })
    }.toString()

    fun pingFrame(streamId: String): String = buildJsonObject {
        put("type", "ping")
        put("streamId", streamId)
    }.toString()

    fun parseNotificationFrame(text: String, expectedStreamId: String): RemoteNotificationMessage? {
        val root = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
        if (root["type"]?.jsonPrimitive?.contentOrNull != "item") return null
        if (root["streamId"]?.jsonPrimitive?.contentOrNull != expectedStreamId) return null
        val value = root["value"] as? JsonObject ?: return null
        if (value["type"]?.jsonPrimitive?.contentOrNull != "emit") return null
        if (value["event"]?.jsonPrimitive?.contentOrNull != NOTIFICATION_EVENT) return null
        val args = runCatching { value["args"]?.jsonArray }.getOrNull() ?: return null
        val payload = args.firstOrNull() as? JsonObject ?: return null
        val title = (payload["title"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        val body = (payload["body"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        if (title.isEmpty() && body.isEmpty()) return null
        val kind = (payload["kind"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty().ifEmpty { "turn" }
        val tag = (payload["tag"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        val sessionId = (payload["sessionId"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        return RemoteNotificationMessage(
            kind = kind,
            title = title,
            body = body,
            tag = tag,
            sessionId = sessionId,
        )
    }

    fun computeReconnectDelayMillis(attempt: Int): Long =
        backoffMillis[attempt.coerceIn(0, backoffMillis.lastIndex)]

    fun shouldStopRetryingForHttpStatus(code: Int?): Boolean = code == 401 || code == 403
}
