package ai.bytepioneer.codexhost.android.core

import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

internal sealed interface WebPushConfigResult {
    data class Ready(val publicKey: String) : WebPushConfigResult
    data object Unauthorized : WebPushConfigResult
    data class Failed(val message: String) : WebPushConfigResult
}

internal class WebPushRpcClient(
    private val client: OkHttpClient = defaultClient(),
) {
    fun fetchConfig(origin: Origin, token: String): WebPushConfigResult {
        val response = call(origin, token, "codexhost/pushConfig", buildJsonObject {})
        return when (response) {
            is RpcCallOutcome.Unauthorized -> WebPushConfigResult.Unauthorized
            is RpcCallOutcome.TransportError -> WebPushConfigResult.Failed(response.message)
            is RpcCallOutcome.RpcFailure -> WebPushConfigResult.Failed(response.message)
            is RpcCallOutcome.Success -> {
                val publicKey = (response.value as? JsonObject)
                    ?.get("publicKey")
                    ?.jsonPrimitive
                    ?.contentOrNull
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
                if (publicKey != null) WebPushConfigResult.Ready(publicKey)
                else WebPushConfigResult.Failed("Missing VAPID public key")
            }
        }
    }

    fun subscribe(
        origin: Origin,
        token: String,
        endpoint: String,
        p256dh: String,
        auth: String,
        userAgent: String,
    ): Boolean {
        val args = buildJsonObject {
            put(
                "subscription",
                buildJsonObject {
                    put("endpoint", endpoint)
                    put(
                        "keys",
                        buildJsonObject {
                            put("p256dh", p256dh)
                            put("auth", auth)
                        },
                    )
                },
            )
            put("userAgent", userAgent)
        }
        val response = call(origin, token, "codexhost/pushSubscribe", args)
        return response is RpcCallOutcome.Success &&
            ((response.value as? JsonObject)?.get("subscribed")?.jsonPrimitive?.booleanOrNull == true)
    }

    fun unsubscribe(origin: Origin, token: String, endpoint: String): Boolean {
        val args = buildJsonObject { put("endpoint", endpoint) }
        val response = call(origin, token, "codexhost/pushUnsubscribe", args)
        return response is RpcCallOutcome.Success
    }

    fun sendTest(origin: Origin, token: String, endpoint: String): Boolean {
        val args = buildJsonObject { put("endpoint", endpoint) }
        val response = call(origin, token, "codexhost/pushTest", args)
        return response is RpcCallOutcome.Success &&
            (((response.value as? JsonObject)?.get("sent")?.jsonPrimitive?.intOrNull ?: 0) > 0)
    }

    private sealed interface RpcCallOutcome {
        data class Success(val value: Any?) : RpcCallOutcome
        data class RpcFailure(val message: String) : RpcCallOutcome
        data object Unauthorized : RpcCallOutcome
        data class TransportError(val message: String) : RpcCallOutcome
    }

    private fun call(
        origin: Origin,
        token: String,
        method: String,
        args: JsonObject,
    ): RpcCallOutcome {
        val envelope = buildRpcRequestEnvelope(method, args)
        val request = Request.Builder()
            .url("${origin.address}/api/$method")
            .header("Authorization", "Bearer $token")
            .post(envelope.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        return try {
            client.newCall(request).execute().use { response ->
                if (response.code == 401 || response.code == 403) return RpcCallOutcome.Unauthorized
                val bodyText = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    return RpcCallOutcome.TransportError("HTTP ${response.code}")
                }
                parseRpcResponse(bodyText)
            }
        } catch (error: Exception) {
            RpcCallOutcome.TransportError(error.message ?: "Network error")
        }
    }

    private fun parseRpcResponse(bodyText: String): RpcCallOutcome {
        val root = runCatching { json.parseToJsonElement(bodyText) as? JsonObject }.getOrNull()
            ?: return RpcCallOutcome.TransportError("Invalid RPC JSON")
        val result = root["result"] as? JsonObject
            ?: return RpcCallOutcome.TransportError("Missing RPC result")
        val ok = result["ok"]?.jsonPrimitive?.booleanOrNull == true
        if (ok) return RpcCallOutcome.Success(result["value"])
        val message = (result["error"] as? JsonObject)
            ?.get("message")
            ?.jsonPrimitive
            ?.contentOrNull
            ?: "RPC failed"
        return RpcCallOutcome.RpcFailure(message)
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val json = Json { ignoreUnknownKeys = true }

        fun buildRpcRequestEnvelope(method: String, args: JsonObject, rpcId: String = UUID.randomUUID().toString()): String =
            buildJsonObject {
                put("type", "client-request")
                put("rpcId", rpcId)
                put("method", method)
                put("payload", buildJsonObject { put("args", args) })
            }.toString()

        fun parsePushMessageJson(text: String): RemoteNotificationMessage? {
            val payload = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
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

        private fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }
}
