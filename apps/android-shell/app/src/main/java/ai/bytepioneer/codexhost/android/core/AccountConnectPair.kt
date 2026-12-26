package ai.bytepioneer.codexhost.android.core

import java.io.IOException
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal const val PACKET_ACCOUNT_PAIR_HELLO: Byte = 0x07
internal const val PACKET_ACCOUNT_PAIR_OK: Byte = 0x08
internal const val PACKET_ACCOUNT_PAIR_ERROR: Byte = 0x09
internal const val MAX_ACCOUNT_PAIR_FRAME_BYTES: Int = 32 * 1024
internal const val ACCOUNT_CONNECT_PAIR_TRANSCRIPT_PREFIX: String = "codexhost-account-connect-pair-v1"
internal const val ACCOUNT_CONNECT_PAIR_HTTP_PATH: String = "/api/account-connect-pair"
internal const val DEFAULT_DIRECT_CONNECT_TIMEOUT_MS: Long = 12_000L

@Serializable
internal data class AccountConnectPairRequest(
    val v: Int = 1,
    val requestId: String,
    val ticket: String,
    val fromDeviceId: String,
    val clientPubKey: String,
    val clientName: String? = null,
    val clientPlatform: String = "android",
)

internal sealed interface AccountConnectPairReply {
    val v: Int
    val ok: Boolean
    val requestId: String

    @Serializable
    data class Ok(
        override val v: Int = 1,
        override val ok: Boolean = true,
        override val requestId: String,
        val toDeviceId: String,
        val serverPubKey: String,
        val ciphertext: String,
        val hostSignature: String,
    ) : AccountConnectPairReply

    @Serializable
    data class Error(
        override val v: Int = 1,
        override val ok: Boolean = false,
        override val requestId: String = "",
        val code: String = "",
        val error: String = "",
    ) : AccountConnectPairReply
}

internal sealed interface DirectConnectChannel {
    data class RelayV2(
        val relayUrl: String,
        val hostId: String,
        val relayPin: String?,
    ) : DirectConnectChannel

    data class DirectHttp(
        val directOrigin: String,
    ) : DirectConnectChannel
}

internal data class DirectConnectResult(
    val requestId: String,
    val sasCode: String,
    val payload: PairPeerSharePayload,
)

internal object AccountConnectPairCodec {
    private val json = Json { ignoreUnknownKeys = true }

    fun encodeRequestJson(request: AccountConnectPairRequest): String =
        buildJsonObject {
            put("v", request.v)
            put("requestId", request.requestId)
            put("ticket", request.ticket)
            put("fromDeviceId", request.fromDeviceId)
            put("clientPubKey", request.clientPubKey)
            val cleanName = request.clientName?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanName != null) {
                put("clientName", cleanName)
            }
            put("clientPlatform", request.clientPlatform)
        }.toString()

    fun encodeHelloFrame(request: AccountConnectPairRequest): ByteArray {
        val jsonBytes = encodeRequestJson(request).toByteArray(Charsets.UTF_8)
        require(jsonBytes.size + 1 <= MAX_ACCOUNT_PAIR_FRAME_BYTES) {
            "Account pair hello frame exceeds maximum allowed size"
        }
        val frame = ByteArray(1 + jsonBytes.size)
        frame[0] = PACKET_ACCOUNT_PAIR_HELLO
        jsonBytes.copyInto(frame, 1)
        return frame
    }

    fun encodeOkFrame(reply: AccountConnectPairReply.Ok): ByteArray {
        val jsonBytes = buildJsonObject {
            put("v", reply.v)
            put("ok", reply.ok)
            put("requestId", reply.requestId)
            put("toDeviceId", reply.toDeviceId)
            put("serverPubKey", reply.serverPubKey)
            put("ciphertext", reply.ciphertext)
            put("hostSignature", reply.hostSignature)
        }.toString().toByteArray(Charsets.UTF_8)
        require(jsonBytes.size + 1 <= MAX_ACCOUNT_PAIR_FRAME_BYTES) {
            "Account pair ok frame exceeds maximum allowed size"
        }
        val frame = ByteArray(1 + jsonBytes.size)
        frame[0] = PACKET_ACCOUNT_PAIR_OK
        jsonBytes.copyInto(frame, 1)
        return frame
    }

    fun encodeErrorFrame(reply: AccountConnectPairReply.Error): ByteArray {
        val jsonBytes = buildJsonObject {
            put("v", reply.v)
            put("ok", reply.ok)
            put("requestId", reply.requestId)
            put("code", reply.code)
            put("error", reply.error)
        }.toString().toByteArray(Charsets.UTF_8)
        require(jsonBytes.size + 1 <= MAX_ACCOUNT_PAIR_FRAME_BYTES) {
            "Account pair error frame exceeds maximum allowed size"
        }
        val frame = ByteArray(1 + jsonBytes.size)
        frame[0] = PACKET_ACCOUNT_PAIR_ERROR
        jsonBytes.copyInto(frame, 1)
        return frame
    }

    fun decodeReplyFrame(raw: ByteArray): AccountConnectPairReply {
        require(raw.size in 2..MAX_ACCOUNT_PAIR_FRAME_BYTES) {
            "Invalid account pair reply frame length: ${raw.size}"
        }
        val packetType = raw[0]
        val jsonText = raw.copyOfRange(1, raw.size).toString(Charsets.UTF_8)
        return when (packetType) {
            PACKET_ACCOUNT_PAIR_OK -> {
                val parsed = json.decodeFromString<AccountConnectPairReply.Ok>(jsonText)
                require(parsed.v == 1 && parsed.ok) { "Invalid account pair OK payload" }
                parsed
            }
            PACKET_ACCOUNT_PAIR_ERROR -> {
                val parsed = json.decodeFromString<AccountConnectPairReply.Error>(jsonText)
                require(parsed.v == 1 && !parsed.ok) { "Invalid account pair ERROR payload" }
                parsed
            }
            else -> throw IllegalArgumentException(
                "Unexpected account pair reply packet type 0x${(packetType.toInt() and 0xFF).toString(16)}",
            )
        }
    }

    fun decodeReplyJson(jsonText: String): AccountConnectPairReply {
        val element = json.parseToJsonElement(jsonText) as? JsonObject
            ?: throw IllegalArgumentException("Account pair response must be a JSON object")
        val okPrimitive = element["ok"] as? JsonPrimitive
        val isOk = okPrimitive != null && !okPrimitive.isString && okPrimitive.content == "true"
        return if (isOk) {
            val parsed = json.decodeFromString<AccountConnectPairReply.Ok>(jsonText)
            require(parsed.v == 1 && parsed.ok) { "Invalid account pair OK payload" }
            parsed
        } else {
            json.decodeFromString<AccountConnectPairReply.Error>(jsonText)
        }
    }

    /**
     * Exact 7-segment `\n`-delimited UTF-8 transcript (no trailing newline) signed by the
     * desktop's persistent Ed25519 identity key.
     */
    fun buildTranscript(
        requestId: String,
        toDeviceId: String,
        fromDeviceId: String,
        clientPubKey: String,
        serverPubKey: String,
        ciphertext: String,
    ): ByteArray = listOf(
        ACCOUNT_CONNECT_PAIR_TRANSCRIPT_PREFIX,
        requestId,
        toDeviceId,
        fromDeviceId,
        clientPubKey,
        serverPubKey,
        ciphertext,
    ).joinToString("\n").toByteArray(Charsets.UTF_8)

    fun verifyHostSignature(
        hostPublicKeyBase64Url: String,
        signatureBase64Url: String,
        requestId: String,
        toDeviceId: String,
        fromDeviceId: String,
        clientPubKey: String,
        serverPubKey: String,
        ciphertext: String,
    ): Boolean {
        val transcript = buildTranscript(
            requestId = requestId,
            toDeviceId = toDeviceId,
            fromDeviceId = fromDeviceId,
            clientPubKey = clientPubKey,
            serverPubKey = serverPubKey,
            ciphertext = ciphertext,
        )
        return Ed25519Verifier.verifyBase64Url(
            publicKeyBase64Url = hostPublicKeyBase64Url,
            signatureBase64Url = signatureBase64Url,
            message = transcript,
        )
    }
}

internal class AccountDirectConnector(
    private val api: AccountApiClient,
    private val httpClient: OkHttpClient = defaultHttpClient,
    private val allowInsecureRelayHttpForTesting: Boolean = false,
) {
    fun selectChannel(device: AccountDevice): DirectConnectChannel? {
        val relayUrl = device.normalizedRelayUrl
        val relayHostId = device.normalizedRelayHostId
        if (relayUrl != null && relayHostId != null) {
            return DirectConnectChannel.RelayV2(
                relayUrl = relayUrl,
                hostId = relayHostId,
                relayPin = device.normalizedRelayPin,
            )
        }
        val directOrigin = device.normalizedDirectOrigin
        if (directOrigin != null) {
            return DirectConnectChannel.DirectHttp(directOrigin = directOrigin)
        }
        return null
    }

    suspend fun connect(
        device: AccountDevice,
        clientName: String,
        timeoutMs: Long = DEFAULT_DIRECT_CONNECT_TIMEOUT_MS,
    ): DirectConnectResult = withContext(Dispatchers.Default) {
        val targetDeviceId = device.deviceId.trim()
        if (targetDeviceId.isEmpty()) {
            throw DevicePairException(DevicePairErrorCode.FAILED, "Invalid target device")
        }
        val channel = selectChannel(device)
            ?: throw DevicePairException(
                DevicePairErrorCode.NO_ENTRY,
                "Target computer has no reachable remote or direct endpoint",
            )
        val hostPublicKey = device.normalizedHostPublicKey
            ?: throw DevicePairException(
                DevicePairErrorCode.HOST_KEY_MISSING,
                "Target computer has not published a valid Ed25519 hostPublicKey",
            )

        val ticketResponse = try {
            withContext(Dispatchers.IO) {
                api.requestConnectTicket(
                    deviceId = targetDeviceId,
                    clientName = clientName,
                    clientPlatform = "android",
                )
            }
        } catch (error: AccountAuthExpiredException) {
            throw DevicePairException(DevicePairErrorCode.AUTH_EXPIRED, error.message ?: "Session expired", error)
        } catch (error: AccountNotSignedInException) {
            throw DevicePairException(DevicePairErrorCode.AUTH_EXPIRED, error.message ?: "Not signed in", error)
        } catch (error: AccountApiException) {
            throw DevicePairException(DevicePairErrorCode.NETWORK, error.message ?: "Failed to issue connect ticket", error)
        }

        val fromDeviceId = api.mobileDeviceId()
        val keyPair = DevicePairCrypto.generateEphemeralKeyPair()
        val requestId = generateRequestId()

        val pairRequest = AccountConnectPairRequest(
            v = 1,
            requestId = requestId,
            ticket = ticketResponse.ticket,
            fromDeviceId = fromDeviceId,
            clientPubKey = keyPair.publicKeyBase64Url,
            clientName = clientName.trim().takeIf { it.isNotEmpty() },
            clientPlatform = "android",
        )

        val reply = when (channel) {
            is DirectConnectChannel.RelayV2 -> knockViaRelayV2(channel, pairRequest, timeoutMs)
            is DirectConnectChannel.DirectHttp -> knockViaDirectHttp(channel, pairRequest, timeoutMs)
        }

        // Strict response header validation before cryptographic operations.
        if (reply.v != 1 ||
            !reply.ok ||
            reply.requestId != requestId ||
            reply.toDeviceId != targetDeviceId ||
            reply.serverPubKey.isBlank() ||
            reply.ciphertext.isBlank() ||
            reply.hostSignature.isBlank()
        ) {
            throw DevicePairException(DevicePairErrorCode.FAILED, "Incomplete direct-connect response")
        }

        // Anti-MITM: MUST verify Ed25519 hostSignature against directory hostPublicKey BEFORE decrypting.
        val signatureValid = AccountConnectPairCodec.verifyHostSignature(
            hostPublicKeyBase64Url = hostPublicKey,
            signatureBase64Url = reply.hostSignature,
            requestId = requestId,
            toDeviceId = targetDeviceId,
            fromDeviceId = fromDeviceId,
            clientPubKey = keyPair.publicKeyBase64Url,
            serverPubKey = reply.serverPubKey,
            ciphertext = reply.ciphertext,
        )
        if (!signatureValid) {
            throw DevicePairException(
                DevicePairErrorCode.HOST_SIGNATURE_INVALID,
                "Host identity signature verification failed",
            )
        }

        val keys = try {
            DevicePairCrypto.deriveSessionKeys(
                ownPrivateKey = keyPair.privateKey,
                peerPublicKeyBase64Url = reply.serverPubKey,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = targetDeviceId,
            )
        } catch (error: Exception) {
            throw DevicePairException(DevicePairErrorCode.FAILED, "Failed to derive session keys", error)
        }

        val payload = try {
            DevicePairCrypto.decryptPeerShareEnvelope(
                key = keys.keyBtoA,
                ciphertextBase64Url = reply.ciphertext,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = targetDeviceId,
                direction = "b2a",
            )
        } catch (error: Exception) {
            throw DevicePairException(DevicePairErrorCode.FAILED, "Failed to decrypt peer share payload", error)
        } finally {
            keys.clear()
        }

        // Validate payload shape (including pin & trustDomain if relayV2 is present) before returning.
        try {
            payload.toHostProfileAndToken(
                accountDeviceId = targetDeviceId,
                shareFingerprint = device.shareFingerprint,
            )
        } catch (error: Exception) {
            throw DevicePairException(DevicePairErrorCode.FAILED, "Invalid peer share payload", error)
        }

        DirectConnectResult(
            requestId = requestId,
            sasCode = keys.sasCode,
            payload = payload,
        )
    }

    private suspend fun knockViaRelayV2(
        channel: DirectConnectChannel.RelayV2,
        pairRequest: AccountConnectPairRequest,
        timeoutMs: Long,
    ): AccountConnectPairReply.Ok {
        val wsRequest = buildRelayConnectRequest(channel)
        val wsClient = buildRelayClient(channel, timeoutMs)
        val helloFrame = ByteString.of(*AccountConnectPairCodec.encodeHelloFrame(pairRequest))

        val result = withTimeoutOrNull(timeoutMs) {
            suspendCancellableCoroutine<AccountConnectPairReply.Ok> { cont ->
                val settled = AtomicBoolean(false)
                val sentHello = AtomicBoolean(false)

                fun resolveOk(ws: WebSocket, okReply: AccountConnectPairReply.Ok) {
                    if (!settled.compareAndSet(false, true)) return
                    runCatching { ws.close(1000, "done") }
                    if (cont.isActive) cont.resume(okReply)
                }

                fun reject(ws: WebSocket?, error: DevicePairException) {
                    if (!settled.compareAndSet(false, true)) return
                    if (ws != null) {
                        runCatching {
                            if (!ws.close(1000, "done")) ws.cancel()
                        }
                    }
                    if (cont.isActive) cont.resumeWithException(error)
                }

                val webSocket = wsClient.newWebSocket(wsRequest, object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (settled.get()) return
                        val obj = runCatching {
                            AccountJson.parseToJsonElement(text) as? JsonObject
                        }.getOrNull() ?: return
                        val type = (obj["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                        if (type == "paired" && sentHello.compareAndSet(false, true)) {
                            if (!webSocket.send(helloFrame)) {
                                reject(
                                    webSocket,
                                    DevicePairException(
                                        DevicePairErrorCode.HOST_UNREACHABLE,
                                        "Failed to send direct-connect handshake over relay",
                                    ),
                                )
                            }
                        }
                    }

                    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                        if (settled.get()) return
                        val decoded = runCatching {
                            AccountConnectPairCodec.decodeReplyFrame(bytes.toByteArray())
                        }.getOrElse { error ->
                            reject(
                                webSocket,
                                DevicePairException(
                                    DevicePairErrorCode.FAILED,
                                    "Malformed direct-connect response frame",
                                    error,
                                ),
                            )
                            return
                        }
                        when (decoded) {
                            is AccountConnectPairReply.Ok -> resolveOk(webSocket, decoded)
                            is AccountConnectPairReply.Error ->
                                reject(webSocket, mapHostPairError(decoded.code, decoded.error))
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        runCatching { webSocket.close(1000, null) }
                        if (!settled.get()) {
                            reject(
                                webSocket,
                                DevicePairException(
                                    DevicePairErrorCode.HOST_UNREACHABLE,
                                    "Computer is unreachable (close $code)",
                                ),
                            )
                        }
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        if (!settled.get()) {
                            reject(
                                null,
                                DevicePairException(
                                    DevicePairErrorCode.HOST_UNREACHABLE,
                                    "Computer is unreachable (close $code)",
                                ),
                            )
                        }
                    }

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        if (!settled.get()) {
                            reject(
                                null,
                                DevicePairException(
                                    DevicePairErrorCode.HOST_UNREACHABLE,
                                    "Unable to reach computer via relay",
                                    t,
                                ),
                            )
                        }
                    }
                })

                cont.invokeOnCancellation {
                    if (settled.compareAndSet(false, true)) {
                        runCatching {
                            if (!webSocket.close(1000, "cancelled")) webSocket.cancel()
                        }
                    }
                }
            }
        }

        return result ?: throw DevicePairException(
            DevicePairErrorCode.HOST_UNREACHABLE,
            "Timed out connecting to computer via relay",
        )
    }

    private suspend fun knockViaDirectHttp(
        channel: DirectConnectChannel.DirectHttp,
        pairRequest: AccountConnectPairRequest,
        timeoutMs: Long,
    ): AccountConnectPairReply.Ok {
        val url = "${channel.directOrigin.trimEnd('/')}$ACCOUNT_CONNECT_PAIR_HTTP_PATH"
        val body = AccountConnectPairCodec.encodeRequestJson(pairRequest)
            .toRequestBody(JSON_MEDIA_TYPE)
        // Strictly NO Authorization header on LAN/direct knock.
        val request = Request.Builder()
            .url(url)
            .post(body)
            .build()
        val client = httpClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .build()

        val result = withTimeoutOrNull(timeoutMs) {
            suspendCancellableCoroutine<AccountConnectPairReply.Ok> { cont ->
                val call = client.newCall(request)
                cont.invokeOnCancellation { call.cancel() }
                call.enqueue(object : okhttp3.Callback {
                    override fun onFailure(call: okhttp3.Call, e: IOException) {
                        if (!cont.isActive) return
                        cont.resumeWithException(
                            DevicePairException(
                                DevicePairErrorCode.HOST_UNREACHABLE,
                                "Unable to reach computer over direct origin",
                                e,
                            ),
                        )
                    }

                    override fun onResponse(call: okhttp3.Call, response: Response) {
                        response.use { res ->
                            if (!cont.isActive) return
                            val text = runCatching { res.body?.string().orEmpty() }.getOrDefault("")
                            val decoded = runCatching {
                                AccountConnectPairCodec.decodeReplyJson(text)
                            }.getOrNull()
                            when {
                                res.isSuccessful && decoded is AccountConnectPairReply.Ok ->
                                    cont.resume(decoded)
                                decoded is AccountConnectPairReply.Error ->
                                    cont.resumeWithException(mapHostPairError(decoded.code, decoded.error))
                                else ->
                                    cont.resumeWithException(
                                        DevicePairException(
                                            DevicePairErrorCode.HOST_UNREACHABLE,
                                            "Direct connect failed (HTTP ${res.code})",
                                        ),
                                    )
                            }
                        }
                    }
                })
            }
        }
        return result ?: throw DevicePairException(
            DevicePairErrorCode.HOST_UNREACHABLE,
            "Timed out connecting to computer over direct origin",
        )
    }

    private fun buildRelayConnectRequest(channel: DirectConnectChannel.RelayV2): Request {
        val baseUrl = channel.relayUrl.toHttpUrlOrNull()
            ?: throw DevicePairException(DevicePairErrorCode.FAILED, "Invalid Relay v2 URL")
        if (!baseUrl.isHttps && !allowInsecureRelayHttpForTesting) {
            throw DevicePairException(
                DevicePairErrorCode.FAILED,
                "Relay v2 direct connect requires HTTPS/WSS",
            )
        }
        val segments = baseUrl.pathSegments.filter { it.isNotEmpty() }
        val builder = baseUrl.newBuilder()
            .encodedPath("/")
            .query(null)
            .fragment(null)
        for (segment in segments) {
            builder.addPathSegment(segment)
        }
        builder.addPathSegment("v2")
        builder.addPathSegment("connect")
        builder.addPathSegment(channel.hostId)
        // Strictly NO Authorization header on Relay v2 direct-connect WebSocket.
        return Request.Builder().url(builder.build()).build()
    }

    private fun buildRelayClient(
        channel: DirectConnectChannel.RelayV2,
        timeoutMs: Long,
    ): OkHttpClient {
        val builder = httpClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)

        val rawPin = channel.relayPin
        if (!rawPin.isNullOrBlank()) {
            if (!SpkiPinVerifier.isValidPin(rawPin)) {
                throw DevicePairException(DevicePairErrorCode.FAILED, "Invalid Relay v2 SPKI pin")
            }
            val relayOrigin = SpkiPinVerifier.parseTlsOrigin(channel.relayUrl)
            if (relayOrigin != null && SpkiPinVerifier.allowsCustomPinTrust(relayOrigin)) {
                val trustManager = SpkiPinVerifier.createPinnedTrustManager(rawPin)
                val sslContext = SSLContext.getInstance("TLS").apply {
                    init(null, arrayOf<TrustManager>(trustManager), null)
                }
                builder.sslSocketFactory(sslContext.socketFactory, trustManager)
                builder.hostnameVerifier(SpkiPinVerifier.createPinnedHostnameVerifier(relayOrigin, rawPin))
            }
        }
        return builder.build()
    }

    private fun mapHostPairError(code: String?, message: String?): DevicePairException {
        val cleanMsg = message?.trim()?.takeIf { it.isNotEmpty() }
        return when (code?.trim()) {
            "rejected" -> DevicePairException(
                DevicePairErrorCode.REJECTED,
                cleanMsg ?: "Same-account auto-connect is disabled on this computer",
            )
            "signed_out", "account_mismatch", "device_mismatch" -> DevicePairException(
                DevicePairErrorCode.REJECTED,
                cleanMsg ?: "Account verification failed on computer",
            )
            "invalid_ticket", "replay" -> DevicePairException(
                DevicePairErrorCode.TICKET_INVALID,
                cleanMsg ?: "Connect ticket was rejected",
            )
            "share_unavailable" -> DevicePairException(
                DevicePairErrorCode.HOST_UNREACHABLE,
                cleanMsg ?: "Remote access is unavailable on this computer",
            )
            else -> DevicePairException(
                DevicePairErrorCode.FAILED,
                cleanMsg ?: "Direct connect handshake failed",
            )
        }
    }

    private fun generateRequestId(): String {
        val bytes = ByteArray(12).also(secureRandom::nextBytes)
        return "ac_${Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)}"
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val secureRandom = SecureRandom()

        private val defaultHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .connectTimeout(12, TimeUnit.SECONDS)
                .readTimeout(12, TimeUnit.SECONDS)
                .writeTimeout(12, TimeUnit.SECONDS)
                .build()
        }
    }
}
