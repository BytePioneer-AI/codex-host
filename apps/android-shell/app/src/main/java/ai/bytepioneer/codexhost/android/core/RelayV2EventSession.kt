package ai.bytepioneer.codexhost.android.core

import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLProtocolException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString

internal enum class RelayV2Termination {
    STOP,
    RETRY,
}

internal interface RelayV2EventListener {
    fun onEvent(event: DirectEvent)
    fun onTerminated(termination: RelayV2Termination)
}

internal class RelayV2EventSession private constructor(
    private val hostId: String,
    private val psk: String,
    private val listener: RelayV2EventListener,
    maxWsTextBytes: Int,
) {
    private enum class Phase {
        AWAITING_PAIRED,
        AWAITING_SERVER_HELLO,
        OPENING_MUX_WS,
        SUBSCRIBED,
    }

    private val sendLock = Any()
    private val closed = AtomicBoolean(false)
    private val assembler = WsTextAssembler(maxWsTextBytes)

    @Volatile
    private var webSocket: WebSocket? = null
    @Volatile
    private var phase: Phase = Phase.AWAITING_PAIRED
    @Volatile
    private var clientHello: RelayV2ClientHelloState? = null
    @Volatile
    private var cipher: RelayV2Cipher? = null

    private fun attach(client: OkHttpClient, request: Request) {
        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (closed.get()) return
                handleTextMessage(webSocket, text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (closed.get()) return
                handleBinaryMessage(webSocket, bytes)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                runCatching { webSocket.close(NORMAL_CLOSE_CODE, null) }
                terminate(classifyCloseCode(code))
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                terminate(classifyCloseCode(code))
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                terminate(classifyFailure(t, response?.code, subscribed = phase == Phase.SUBSCRIBED))
            }
        })
    }

    /** Cleanly closes the inner mux stream and outer WS with 1000 so the relay/host releases the slot immediately. */
    fun closeGracefully() {
        if (!closed.compareAndSet(false, true)) return
        val ws = webSocket
        synchronized(sendLock) {
            val activeCipher = cipher
            if (ws != null && activeCipher != null && (phase == Phase.OPENING_MUX_WS || phase == Phase.SUBSCRIBED)) {
                runCatching {
                    val closeFrame = activeCipher.encryptMuxFrame(
                        RelayV2MuxFrame.WsClose(MUX_STREAM_ID, NORMAL_CLOSE_CODE, ""),
                    )
                    ws.send(ByteString.of(*closeFrame))
                }
            }
            if (ws != null && !ws.close(NORMAL_CLOSE_CODE, "disconnect")) {
                ws.cancel()
            }
        }
        assembler.reset()
    }

    private fun handleTextMessage(ws: WebSocket, text: String) {
        val msg = runCatching { Json.parseToJsonElement(text) }.getOrNull() as? JsonObject
        val type = (msg?.get("type") as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (type == "drain") {
            // Relay is draining and will close with 1001; wait for close to trigger backoff retry.
            return
        }
        if (phase == Phase.AWAITING_PAIRED && type == "paired") {
            val hello = try {
                RelayV2Crypto.createClientHello(hostId = hostId, psk = psk)
            } catch (_: Exception) {
                closeAndTerminate(ws, RelayV2Termination.STOP)
                return
            }
            clientHello = hello
            phase = Phase.AWAITING_SERVER_HELLO
            val sent = synchronized(sendLock) {
                !closed.get() && ws.send(ByteString.of(*hello.frame))
            }
            if (!sent) {
                terminate(RelayV2Termination.RETRY)
            }
            return
        }
        closeAndTerminate(ws, RelayV2Termination.RETRY)
    }

    private fun handleBinaryMessage(ws: WebSocket, bytes: ByteString) {
        val raw = bytes.toByteArray()
        when (phase) {
            Phase.AWAITING_PAIRED -> {
                closeAndTerminate(ws, RelayV2Termination.RETRY)
            }
            Phase.AWAITING_SERVER_HELLO -> {
                val hello = clientHello ?: run {
                    closeAndTerminate(ws, RelayV2Termination.RETRY)
                    return
                }
                val handshake = try {
                    RelayV2Crypto.completeClientHandshake(
                        serverHelloFrame = raw,
                        hostId = hostId,
                        psk = psk,
                        clientHello = hello,
                    )
                } catch (error: RelayV2CryptoException) {
                    closeAndTerminate(ws, classifyCryptoFailure(error))
                    return
                }
                clientHello = null
                cipher = handshake.cipher
                phase = Phase.OPENING_MUX_WS
                if (!sendMuxFrame(ws, RelayV2MuxFrame.WsOpen(MUX_STREAM_ID, EVENTS_WS_PATH))) {
                    terminate(RelayV2Termination.RETRY)
                }
            }
            Phase.OPENING_MUX_WS, Phase.SUBSCRIBED -> {
                val activeCipher = cipher ?: run {
                    closeAndTerminate(ws, RelayV2Termination.RETRY)
                    return
                }
                val frame = try {
                    activeCipher.decryptMuxFrame(raw)
                } catch (error: RelayV2CryptoException) {
                    closeAndTerminate(ws, classifyCryptoFailure(error))
                    return
                }
                handleMuxFrame(ws, frame)
            }
        }
    }

    private fun handleMuxFrame(ws: WebSocket, frame: RelayV2MuxFrame) {
        when (frame) {
            is RelayV2MuxFrame.Ping -> {
                if (!sendMuxFrame(ws, RelayV2MuxFrame.Pong(frame.streamId, frame.payload))) {
                    terminate(RelayV2Termination.RETRY)
                }
            }
            is RelayV2MuxFrame.Pong, is RelayV2MuxFrame.Ack, is RelayV2MuxFrame.Ignored -> Unit
            is RelayV2MuxFrame.WsOpenOk -> {
                if (frame.streamId != MUX_STREAM_ID || phase != Phase.OPENING_MUX_WS) return
                phase = Phase.SUBSCRIBED
                if (!sendMuxFrame(ws, RelayV2MuxFrame.WsText(MUX_STREAM_ID, DirectEvents.subscribe))) {
                    terminate(RelayV2Termination.RETRY)
                }
            }
            is RelayV2MuxFrame.WsTextPart -> {
                if (frame.streamId != MUX_STREAM_ID || phase != Phase.SUBSCRIBED) return
                if (assembler.pushPart(frame.text) is WsTextAssemblyResult.Overflow) {
                    sendMuxFrame(ws, RelayV2MuxFrame.WsClose(MUX_STREAM_ID, 1009, "message too large"))
                    closeAndTerminate(ws, RelayV2Termination.RETRY)
                }
            }
            is RelayV2MuxFrame.WsText -> {
                if (frame.streamId != MUX_STREAM_ID || phase != Phase.SUBSCRIBED) return
                when (val result = assembler.pushFinal(frame.text)) {
                    is WsTextAssemblyResult.Overflow -> {
                        sendMuxFrame(ws, RelayV2MuxFrame.WsClose(MUX_STREAM_ID, 1009, "message too large"))
                        closeAndTerminate(ws, RelayV2Termination.RETRY)
                    }
                    is WsTextAssemblyResult.Complete -> {
                        val event = DirectEvents.parse(result.text) ?: return
                        if (closed.get()) return
                        if (event is DirectEvent.Closed) {
                            closeAndTerminate(ws, RelayV2Termination.RETRY)
                        } else {
                            listener.onEvent(event)
                        }
                    }
                    WsTextAssemblyResult.Incomplete -> Unit
                }
            }
            is RelayV2MuxFrame.WsClose, is RelayV2MuxFrame.StreamRst -> {
                if (frame.streamId == MUX_STREAM_ID) {
                    closeAndTerminate(ws, RelayV2Termination.RETRY)
                }
            }
            is RelayV2MuxFrame.WsOpen -> Unit
        }
    }

    private fun sendMuxFrame(ws: WebSocket, frame: RelayV2MuxFrame): Boolean = synchronized(sendLock) {
        if (closed.get()) return false
        val activeCipher = cipher ?: return false
        val packet = runCatching { activeCipher.encryptMuxFrame(frame) }.getOrNull() ?: return false
        ws.send(ByteString.of(*packet))
    }

    private fun closeAndTerminate(ws: WebSocket, termination: RelayV2Termination) {
        if (!closed.compareAndSet(false, true)) return
        synchronized(sendLock) {
            if (!ws.close(NORMAL_CLOSE_CODE, "")) {
                ws.cancel()
            }
        }
        assembler.reset()
        listener.onTerminated(termination)
    }

    private fun terminate(termination: RelayV2Termination) {
        if (!closed.compareAndSet(false, true)) return
        assembler.reset()
        listener.onTerminated(termination)
    }

    companion object {
        const val MUX_STREAM_ID = 1
        const val EVENTS_WS_PATH = "/api/remote.mux"
        const val NORMAL_CLOSE_CODE = 1000
        const val CLOSE_UNAUTHORIZED = 4401
        const val CLOSE_FORBIDDEN = 4403
        const val CLOSE_NOT_FOUND = 4404
        const val CLOSE_TIMEOUT = 4408
        const val CLOSE_TOO_MANY = 4429

        private val HOST_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,128}$")

        fun buildConnectRequest(relayV2: RelayV2Profile): Request {
            val normalized = when {
                relayV2.relayUrl.startsWith("wss://", ignoreCase = true) ->
                    "https://${relayV2.relayUrl.substring(6)}"
                else -> relayV2.relayUrl
            }
            val baseUrl = normalized.toHttpUrlOrNull()
                ?: throw IllegalArgumentException("Invalid Relay v2 URL")
            require(baseUrl.isHttps) { "Relay v2 notifications require HTTPS/WSS" }
            require(HOST_ID_PATTERN.matches(relayV2.hostId)) { "Invalid Relay v2 hostId" }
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
            builder.addPathSegment(relayV2.hostId)
            return Request.Builder().url(builder.build()).build()
        }

        fun open(
            client: OkHttpClient,
            relayV2: RelayV2Profile,
            psk: String,
            listener: RelayV2EventListener,
            maxWsTextBytes: Int = WsTextAssembler.DEFAULT_MAX_WS_TEXT_BYTES,
        ): RelayV2EventSession {
            require(psk.isNotEmpty()) { "Relay v2 PSK must be non-empty" }
            val request = buildConnectRequest(relayV2)
            return openWithRequest(client, request, relayV2.hostId, psk, listener, maxWsTextBytes)
        }

        internal fun openWithRequest(
            client: OkHttpClient,
            request: Request,
            hostId: String,
            psk: String,
            listener: RelayV2EventListener,
            maxWsTextBytes: Int = WsTextAssembler.DEFAULT_MAX_WS_TEXT_BYTES,
        ): RelayV2EventSession = RelayV2EventSession(
            hostId = hostId,
            psk = psk,
            listener = listener,
            maxWsTextBytes = maxWsTextBytes,
        ).also { it.attach(client, request) }

        // The outer socket belongs to the relay even after pairing. It cannot revoke Host credentials.
        fun classifyCloseCode(code: Int): RelayV2Termination = when (code) {
            CLOSE_UNAUTHORIZED, CLOSE_FORBIDDEN -> RelayV2Termination.STOP
            else -> RelayV2Termination.RETRY
        }

        // Failure to authenticate the peer is not evidence that the Host rejected this device.
        private fun classifyCryptoFailure(error: RelayV2CryptoException) =
            if (error.code == RelayV2CryptoErrorCode.AUTH) RelayV2Termination.STOP else RelayV2Termination.RETRY

        fun classifyFailure(
            error: Throwable,
            httpCode: Int?,
            subscribed: Boolean = false,
        ): RelayV2Termination {
            if (error is SSLException) {
                val fatalTls = error is SSLHandshakeException ||
                    error is SSLPeerUnverifiedException ||
                    error is SSLProtocolException
                return if (fatalTls || !subscribed) RelayV2Termination.STOP else RelayV2Termination.RETRY
            }
            return when (httpCode) {
                301, 302, 303, 307, 308, 401, 403, 404 -> RelayV2Termination.STOP
                else -> RelayV2Termination.RETRY
            }
        }
    }
}
