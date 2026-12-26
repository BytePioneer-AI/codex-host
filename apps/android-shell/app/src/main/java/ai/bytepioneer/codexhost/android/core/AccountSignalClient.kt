package ai.bytepioneer.codexhost.android.core

import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

@Serializable
internal data class SignalTokenResponse(
    val signalToken: String,
    val expiresAt: Long? = null,
    val signalUrl: String? = null,
    val keepaliveIntervalMs: Long? = null,
    val onlineTimeoutMs: Long? = null,
    val directoryRenewIntervalMs: Long? = null,
)

@Serializable
internal data class SignalDeviceRecord(
    val deviceId: String,
    val name: String? = null,
    val platform: String? = null,
    val appVersion: String? = null,
    val clientRole: String? = "host",
    val signalOnline: Boolean = false,
    val signalManaged: Boolean = false,
    val remoteAccessEnabled: Boolean? = null,
    val shareable: Boolean? = null,
    val reachability: String? = null,
    val transportKinds: List<String> = emptyList(),
    val relayHostId: String? = null,
    val relayUrl: String? = null,
    val shareFingerprint: String? = null,
    val supportsSignalPair: Boolean = false,
    val supportsAccountPair: Boolean = false,
    val online: Boolean? = null,
    val lastSeenAt: Long = 0L,
)

@Serializable
internal data class SignalDevicesResponse(
    val serverTime: Long? = null,
    val devices: List<SignalDeviceRecord> = emptyList(),
)

internal data class SignalPairPayloadResponse(
    val toDeviceId: String,
    val toPublicKey: String,
    val bToACiphertext: String,
)

internal sealed interface SignalPairAttemptResult {
    data class Approved(val response: SignalPairPayloadResponse) : SignalPairAttemptResult
    data class Rejected(val message: String?) : SignalPairAttemptResult
    data object Unavailable : SignalPairAttemptResult
}

internal interface AccountSignalWebSocketOpener {
    fun open(url: String, bearerToken: String, listener: WebSocketListener): WebSocket
}

internal class OkHttpSignalWebSocketOpener(
    private val httpClient: OkHttpClient,
) : AccountSignalWebSocketOpener {
    override fun open(url: String, bearerToken: String, listener: WebSocketListener): WebSocket {
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $bearerToken")
            .header("Cache-Control", "no-store")
            .build()
        return httpClient.newWebSocket(request, listener)
    }
}

internal object AccountSignalPolicy {
    const val MIN_RETRY_AFTER_MS = 1_000L
    const val MAX_RETRY_AFTER_MS = 30 * 60 * 1_000L
    const val DEFAULT_DISABLED_RETRY_MS = 15 * 60 * 1_000L
    const val TOKEN_REFRESH_MARGIN_MS = 60_000L
    const val WS_CLOSE_SIGNAL_DISABLED = 4410

    fun parseRetryAfterMillis(
        retryAfterHeader: String?,
        bodyText: String?,
        nowMs: Long = System.currentTimeMillis(),
    ): Long? {
        fun clamp(ms: Long): Long = ms.coerceIn(MIN_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS)

        val trimmed = retryAfterHeader?.trim().orEmpty()
        if (trimmed.isNotEmpty()) {
            val seconds = trimmed.toLongOrNull()
            if (seconds != null && seconds > 0L) {
                return clamp(seconds * 1_000L)
            }
            val parsedDate = runCatching {
                val fmt = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US)
                fmt.timeZone = TimeZone.getTimeZone("GMT")
                fmt.parse(trimmed)?.time
            }.getOrNull()
            if (parsedDate != null && parsedDate > nowMs) {
                return clamp(parsedDate - nowMs)
            }
        }

        if (!bodyText.isNullOrBlank()) {
            val json = runCatching { AccountJson.parseToJsonElement(bodyText) as? JsonObject }.getOrNull()
            val retrySec = (json?.get("retryAfterSec") as? JsonPrimitive)?.content?.toDoubleOrNull()
            if (retrySec != null && retrySec > 0.0) {
                return clamp((retrySec * 1_000.0).toLong())
            }
        }
        return null
    }

    fun isSignalDisabledResponse(statusCode: Int, bodyText: String?): Boolean {
        if (statusCode == 503) return true
        if (bodyText.isNullOrBlank()) return false
        val json = runCatching { AccountJson.parseToJsonElement(bodyText) as? JsonObject }.getOrNull()
        val error = (json?.get("error") as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
        return error == "signal_disabled"
    }

    fun resolveSignalWebSocketUrl(
        signalUrl: String?,
        accountBaseUrl: String,
        allowInsecureForTesting: Boolean = false,
    ): String? {
        val baseParsed = accountBaseUrl.toHttpUrlOrNull() ?: return null
        val allowInsecureWs = allowInsecureForTesting || !baseParsed.isHttps

        val candidate = signalUrl?.trim()?.takeIf { it.isNotEmpty() }
            ?: run {
                val wsBase = when {
                    accountBaseUrl.startsWith("https://", ignoreCase = true) ->
                        "wss://" + accountBaseUrl.substring("https://".length)
                    accountBaseUrl.startsWith("http://", ignoreCase = true) ->
                        "ws://" + accountBaseUrl.substring("http://".length)
                    else -> accountBaseUrl
                }.trimEnd('/')
                "$wsBase/v1/signal/ws"
            }

        val httpEquivalent = when {
            candidate.startsWith("wss://", ignoreCase = true) ->
                "https://" + candidate.substring("wss://".length)
            candidate.startsWith("ws://", ignoreCase = true) ->
                "http://" + candidate.substring("ws://".length)
            else -> candidate
        }
        val parsed = httpEquivalent.toHttpUrlOrNull() ?: return null
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null

        return when {
            parsed.isHttps -> "wss://" + parsed.toString().substring("https://".length)
            allowInsecureWs -> "ws://" + parsed.toString().substring("http://".length)
            else -> null
        }
    }

    /**
     * Authoritative merge of DO signaling devices with official Relay v2 hosts.
     *
     * - Devices with `signalManaged == true` strictly follow `signalOnline` so disconnects
     *   immediately show offline without waiting for stale Relay/D1 timeouts.
     * - Legacy non-signal devices (`signalManaged == false`) keep full Relay v2 compatibility.
     */
    fun mergeSignalDevicesWithDirectory(
        signalDevices: List<SignalDeviceRecord>,
        relayHosts: List<RelayOnlineHost>?,
        defaultRelayBaseUrl: String = DEFAULT_RELAY_V2_URL,
        selfDeviceId: String = "",
    ): List<AccountDevice> {
        val mapped = signalDevices.mapNotNull { record ->
            if (selfDeviceId.isNotEmpty() && record.deviceId == selfDeviceId) return@mapNotNull null
            if (record.clientRole.equals("client", ignoreCase = true)) return@mapNotNull null

            val reach = when (record.reachability?.trim()?.lowercase(Locale.ROOT)) {
                "global", "tailscale" -> "global"
                "lan" -> "lan"
                else -> "none"
            }
            val remoteAccess = record.remoteAccessEnabled ?: record.shareable ?: false
            val effectiveOnline = if (record.signalManaged) {
                record.signalOnline
            } else {
                record.online ?: record.signalOnline
            }

            AccountDevice(
                deviceId = record.deviceId,
                name = record.name?.trim()?.takeIf { it.isNotEmpty() } ?: record.deviceId,
                platform = record.platform?.trim()?.takeIf { it.isNotEmpty() } ?: "unknown",
                appVersion = record.appVersion?.trim()?.takeIf { it.isNotEmpty() },
                relayHostId = record.relayHostId?.trim()?.takeIf { it.isNotEmpty() },
                relayUrl = record.relayUrl?.trim()?.takeIf { it.isNotEmpty() },
                supportsAccountPair = record.supportsAccountPair,
                supportsSignalPair = record.supportsSignalPair && record.signalOnline,
                shareable = remoteAccess,
                shareFingerprint = record.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() },
                reachability = reach,
                online = effectiveOnline,
                signalManaged = record.signalManaged,
                signalOnline = record.signalOnline,
                transportKinds = record.transportKinds,
                lastSeenAt = record.lastSeenAt,
            )
        }

        if (relayHosts.isNullOrEmpty()) return mapped

        val authoritativeOfflineIds = HashSet<String>()
        val authoritativeOfflineHostIds = HashSet<String>()
        for (dev in mapped) {
            if (dev.signalManaged && !dev.signalOnline) {
                authoritativeOfflineIds.add(dev.deviceId)
                dev.relayHostId?.trim()?.lowercase(Locale.ROOT)?.let { authoritativeOfflineHostIds.add(it) }
            }
        }

        val eligibleRelayHosts = relayHosts.filter { host ->
            val devId = host.deviceId?.trim().orEmpty()
            val hostId = host.hostId.trim().lowercase(Locale.ROOT)
            if (devId.isNotEmpty() && devId in authoritativeOfflineIds) return@filter false
            if (hostId.isNotEmpty() && hostId in authoritativeOfflineHostIds) return@filter false
            true
        }

        val merged = mergeRelayOnlineHostsWithDirectory(
            directoryDevices = mapped,
            relayHosts = eligibleRelayHosts,
            defaultRelayBaseUrl = defaultRelayBaseUrl,
        )
        return if (selfDeviceId.isNotEmpty()) merged.filter { it.deviceId != selfDeviceId } else merged
    }
}

internal object AccountSignalPairExecutor {
    private const val FINALIZE_ACK_WAIT_MS = 800L

    fun execute(
        opener: AccountSignalWebSocketOpener,
        wsUrl: String,
        signalToken: String,
        targetDeviceId: String,
        requestId: String,
        fromName: String,
        fromPlatform: String,
        initiatorPubKey: String,
        timeoutMs: Long = 15_000L,
        onSignalDisabled: () -> Unit,
    ): SignalPairAttemptResult {
        val resultRef = AtomicReference<SignalPairAttemptResult>(SignalPairAttemptResult.Unavailable)
        val mainLatch = CountDownLatch(1)
        val finalizeLatch = CountDownLatch(1)
        val awaitingFinalize = AtomicBoolean(false)
        val settled = AtomicBoolean(false)

        fun finish(result: SignalPairAttemptResult) {
            if (settled.compareAndSet(false, true)) {
                resultRef.set(result)
                mainLatch.countDown()
            }
        }

        val requestJson = buildJsonObject {
            put("type", "pair_request")
            put("requestId", requestId)
            put("toDeviceId", targetDeviceId)
            put("fromPublicKey", initiatorPubKey)
            put("fromName", fromName.ifBlank { "CodexHost Android" })
            put("fromPlatform", fromPlatform)
        }.toString()

        val ws = opener.open(
            url = wsUrl,
            bearerToken = signalToken,
            listener = object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (!webSocket.send(requestJson)) {
                        finish(SignalPairAttemptResult.Unavailable)
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val json = runCatching { AccountJson.parseToJsonElement(text) as? JsonObject }
                        .getOrNull() ?: return
                    val type = (json["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return
                    val msgReqId = (json["requestId"] as? JsonPrimitive)?.takeIf { it.isString }?.content

                    if (type == "pair_finalized" && msgReqId == requestId && awaitingFinalize.get()) {
                        finalizeLatch.countDown()
                        return
                    }
                    if (msgReqId != null && msgReqId != requestId) return

                    when (type) {
                        "pair_request_ack", "welcome" -> Unit
                        "pair_error", "pair_aborted" -> {
                            val code = (json["code"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                            val reason = (json["reason"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                            if (code == "signal_disabled" || reason == "signal_disabled") {
                                onSignalDisabled()
                            }
                            if (awaitingFinalize.get()) {
                                finalizeLatch.countDown()
                            } else {
                                finish(SignalPairAttemptResult.Unavailable)
                            }
                        }
                        "pair_response" -> {
                            val ok = (json["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
                            if (!ok) {
                                val code = (json["code"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                                val error = (json["error"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                                if (code == "rejected" || code == "suppressed") {
                                    finish(SignalPairAttemptResult.Rejected(error))
                                } else {
                                    finish(SignalPairAttemptResult.Unavailable)
                                }
                                return
                            }

                            val toPub = (json["toPublicKey"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                                ?.trim().orEmpty()
                            val cipher = (json["bToACiphertext"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                                ?.trim().orEmpty()
                            val reportedTo = (json["toDeviceId"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                                ?.trim().orEmpty()
                            if (toPub.isEmpty() || cipher.isEmpty()) {
                                finish(SignalPairAttemptResult.Unavailable)
                                return
                            }
                            if (reportedTo.isNotEmpty() && reportedTo != targetDeviceId) {
                                finish(SignalPairAttemptResult.Unavailable)
                                return
                            }

                            val approved = SignalPairAttemptResult.Approved(
                                SignalPairPayloadResponse(
                                    toDeviceId = reportedTo.ifEmpty { targetDeviceId },
                                    toPublicKey = toPub,
                                    bToACiphertext = cipher,
                                ),
                            )
                            awaitingFinalize.set(true)
                            resultRef.set(approved)
                            val finalizeJson = buildJsonObject {
                                put("type", "pair_finalize")
                                put("requestId", requestId)
                                put("initiatorShareUnavailable", true)
                            }.toString()
                            webSocket.send(finalizeJson)
                            finish(approved)
                        }
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    if (code == AccountSignalPolicy.WS_CLOSE_SIGNAL_DISABLED) {
                        onSignalDisabled()
                    }
                    if (awaitingFinalize.get()) {
                        finalizeLatch.countDown()
                    } else {
                        finish(SignalPairAttemptResult.Unavailable)
                    }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (code == AccountSignalPolicy.WS_CLOSE_SIGNAL_DISABLED) {
                        onSignalDisabled()
                    }
                    if (awaitingFinalize.get()) {
                        finalizeLatch.countDown()
                    } else {
                        finish(SignalPairAttemptResult.Unavailable)
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (response?.code == 503) {
                        onSignalDisabled()
                    }
                    if (awaitingFinalize.get()) {
                        finalizeLatch.countDown()
                    } else {
                        finish(SignalPairAttemptResult.Unavailable)
                    }
                }
            },
        )

        val completed = try {
            mainLatch.await(timeoutMs.coerceAtLeast(200L), TimeUnit.MILLISECONDS)
        } catch (interrupted: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }

        if (!completed && !settled.get()) {
            val cancelJson = buildJsonObject {
                put("type", "pair_cancel")
                put("requestId", requestId)
                put("reason", "timeout")
            }.toString()
            runCatching { ws.send(cancelJson) }
        } else if (awaitingFinalize.get()) {
            runCatching { finalizeLatch.await(FINALIZE_ACK_WAIT_MS, TimeUnit.MILLISECONDS) }
        }

        runCatching { ws.close(1000, "done") }
        return resultRef.get()
    }
}
