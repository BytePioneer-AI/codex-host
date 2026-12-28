package ai.bytepioneer.codexhost.android.core

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyPair
import java.security.MessageDigest
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLProtocolException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class RelayV2EventSessionTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient

    private val hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
    private val psk = "test-relay-v2-session-secret"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder().build()
    }

    @After
    fun tearDown() {
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
        server.shutdown()
    }

    @Test
    fun `builds HTTPS connect request with optional subpath and rejects plaintext relay URLs`() {
        val official = RelayV2EventSession.buildConnectRequest(
            RelayV2Profile(relayUrl = "https://ws.chost.dev", hostId = hostId),
        )
        assertEquals("https://ws.chost.dev/v2/connect/$hostId", official.url.toString())

        val subpath = RelayV2EventSession.buildConnectRequest(
            RelayV2Profile(relayUrl = "wss://relay.example.com:8443/prefix/", hostId = hostId),
        )
        assertEquals("https://relay.example.com:8443/prefix/v2/connect/$hostId", subpath.url.toString())

        assertTrue(
            runCatching {
                RelayV2EventSession.buildConnectRequest(
                    RelayV2Profile(relayUrl = "http://ws.chost.dev", hostId = hostId),
                )
            }.isFailure,
        )
        assertTrue(
            runCatching {
                RelayV2EventSession.buildConnectRequest(
                    RelayV2Profile(relayUrl = "ws://192.168.1.2:8080", hostId = hostId),
                )
            }.isFailure,
        )
    }

    @Test
    fun `completes E2EE handshake subscribes streams fragmented alerts echoes ping and closes with 1000`() {
        val events = LinkedBlockingQueue<DirectEvent>()
        val terminations = LinkedBlockingQueue<RelayV2Termination>()
        val serverOpenedJson = LinkedBlockingQueue<JsonObject>()
        val serverSubscribedText = LinkedBlockingQueue<String>()
        val serverPongPayload = LinkedBlockingQueue<String>()
        val serverCloseCode = LinkedBlockingQueue<Int>()
        val serverReceivedWsClose = LinkedBlockingQueue<RelayV2MuxFrame.WsClose>()

        val alertJson =
            """{"type":"item","streamId":"notifications","value":{"type":"emit","event":"codexhost/notification","args":[{"kind":"approval","sessionId":"sess-42","title":"Run command","body":"Approve deployment"}]}}"""
        val part1 = alertJson.substring(0, 48)
        val part2 = alertJson.substring(48)

        server.enqueue(
            MockResponse().withWebSocketUpgrade(
                FakeRelayHostListener(hostId = hostId, psk = psk) { host ->
                    host.onDecrypted = { ws, frame ->
                        when (frame) {
                            is FakeServerFrame.WsOpen -> {
                                serverOpenedJson.add(frame.payload)
                                host.sendMux(ws, RelayV2MuxFrame.WsOpenOk(frame.streamId, ""))
                            }
                            is FakeServerFrame.WsText -> {
                                serverSubscribedText.add(frame.text)
                                // Send PING, ACK, Ready, and fragmented Alert
                                host.sendMux(
                                    ws,
                                    RelayV2MuxFrame.Ping(0, "hb-1".toByteArray(Charsets.UTF_8)),
                                )
                                host.sendMux(ws, RelayV2MuxFrame.Ack(0, 2UL))
                                host.sendMux(
                                    ws,
                                    RelayV2MuxFrame.WsText(
                                        frame.streamId,
                                        """{"type":"item","streamId":"notifications","value":{"type":"ready"}}""",
                                    ),
                                )
                                host.sendMux(ws, RelayV2MuxFrame.WsTextPart(frame.streamId, part1))
                                host.sendMux(ws, RelayV2MuxFrame.WsText(frame.streamId, part2))
                            }
                            is FakeServerFrame.Pong -> {
                                serverPongPayload.add(frame.payload.toString(Charsets.UTF_8))
                            }
                            is FakeServerFrame.WsClose -> {
                                serverReceivedWsClose.add(
                                    RelayV2MuxFrame.WsClose(frame.streamId, frame.code, frame.reason),
                                )
                            }
                            else -> Unit
                        }
                    }
                    host.onClosing = { code -> serverCloseCode.add(code) }
                },
            ),
        )

        val session = openTestSession(events, terminations)
        try {
            val openPayload = serverOpenedJson.poll(5, TimeUnit.SECONDS)
            assertNotNull(openPayload)
            assertEquals("/api/remote.mux", openPayload!!["path"]?.jsonPrimitive?.content)
            assertFalse("WS_OPEN must not request gzip", openPayload.containsKey("acceptEncoding"))

            assertEquals(DirectEvents.subscribe, serverSubscribedText.poll(5, TimeUnit.SECONDS))
            assertEquals("hb-1", serverPongPayload.poll(5, TimeUnit.SECONDS))
            assertEquals(DirectEvent.Ready, events.poll(5, TimeUnit.SECONDS))
            assertEquals(
                DirectEvent.Alert("approval", "Run command", "Approve deployment", "sess-42", null),
                events.poll(5, TimeUnit.SECONDS),
            )
            assertTrue(terminations.isEmpty())

            session.closeGracefully()
            val innerClose = serverReceivedWsClose.poll(5, TimeUnit.SECONDS)
            assertEquals(RelayV2MuxFrame.WsClose(1, 1000, ""), innerClose)
            assertEquals(1000, serverCloseCode.poll(5, TimeUnit.SECONDS))
        } finally {
            session.closeGracefully()
        }
    }

    @Test
    fun `maps relay close codes and HTTP failures to STOP or RETRY`() {
        assertEquals(RelayV2Termination.STOP, RelayV2EventSession.classifyCloseCode(4401))
        assertEquals(RelayV2Termination.STOP, RelayV2EventSession.classifyCloseCode(4403))
        for (code in listOf(4404, 4408, 4429, 1001, 1000)) {
            assertEquals(RelayV2Termination.RETRY, RelayV2EventSession.classifyCloseCode(code))
        }
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(SSLHandshakeException("pin mismatch"), null),
        )
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(SSLHandshakeException("handshake failed"), null, subscribed = true),
        )
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(SSLPeerUnverifiedException("unverified peer"), null, subscribed = true),
        )
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(SSLProtocolException("bad record mac"), null, subscribed = true),
        )
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(SSLException("pre-subscribe tls failure"), null, subscribed = false),
        )
        assertEquals(
            RelayV2Termination.RETRY,
            RelayV2EventSession.classifyFailure(SSLException("Connection reset by peer"), null, subscribed = true),
        )
        assertEquals(
            RelayV2Termination.RETRY,
            RelayV2EventSession.classifyFailure(RuntimeException("busy"), 503),
        )
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(RuntimeException("not found"), 404),
        )
        assertEquals(
            RelayV2Termination.STOP,
            RelayV2EventSession.classifyFailure(RuntimeException("redirect"), 302),
        )

        // End-to-end pre-pair WebSocket close codes: 4401 before ClientHello must STOP.
        val prePairCases = listOf(
            4401 to RelayV2Termination.STOP,
            4403 to RelayV2Termination.STOP,
            4404 to RelayV2Termination.RETRY,
            4408 to RelayV2Termination.RETRY,
            4429 to RelayV2Termination.RETRY,
            1001 to RelayV2Termination.RETRY,
        )
        for ((closeCode, expected) in prePairCases) {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        webSocket.close(closeCode, "test-$closeCode")
                    }
                }),
            )
            val terminations = LinkedBlockingQueue<RelayV2Termination>()
            val session = openTestSession(LinkedBlockingQueue(), terminations)
            try {
                assertEquals("closeCode=$closeCode", expected, terminations.poll(5, TimeUnit.SECONDS))
            } finally {
                session.closeGracefully()
            }
        }

        // A 4401 after ClientHello is still an unauthenticated outer close.
        server.enqueue(
            MockResponse().withWebSocketUpgrade(
                FakeRelayHostListener(hostId = hostId, psk = "different-host-psk") {},
            ),
        )
        val postHandshake4401 = LinkedBlockingQueue<RelayV2Termination>()
        val authSession = openTestSession(LinkedBlockingQueue(), postHandshake4401)
        try {
            assertEquals(RelayV2Termination.STOP, postHandshake4401.poll(5, TimeUnit.SECONDS))
        } finally {
            authSession.closeGracefully()
        }

        // HTTP 503 upgrade rejection -> RETRY
        server.enqueue(MockResponse().setResponseCode(503).setBody("service unavailable"))
        val http503Term = LinkedBlockingQueue<RelayV2Termination>()
        val s503 = openTestSession(LinkedBlockingQueue(), http503Term)
        try {
            assertEquals(RelayV2Termination.RETRY, http503Term.poll(5, TimeUnit.SECONDS))
        } finally {
            s503.closeGracefully()
        }
    }

    @Test
    fun `rejects oversized fragmented websocket message and triggers retry`() {
        val terminations = LinkedBlockingQueue<RelayV2Termination>()
        val closeSent = CountDownLatch(1)

        server.enqueue(
            MockResponse().withWebSocketUpgrade(
                FakeRelayHostListener(hostId = hostId, psk = psk) { host ->
                    host.onDecrypted = { ws, frame ->
                        when (frame) {
                            is FakeServerFrame.WsOpen ->
                                host.sendMux(ws, RelayV2MuxFrame.WsOpenOk(frame.streamId, ""))
                            is FakeServerFrame.WsText -> {
                                host.sendMux(ws, RelayV2MuxFrame.WsTextPart(frame.streamId, "a".repeat(40)))
                                host.sendMux(ws, RelayV2MuxFrame.WsText(frame.streamId, "b".repeat(40)))
                            }
                            is FakeServerFrame.WsClose -> {
                                if (frame.code == 1009) closeSent.countDown()
                            }
                            else -> Unit
                        }
                    }
                },
            ),
        )

        val session = openTestSession(LinkedBlockingQueue(), terminations, maxWsTextBytes = 64)
        try {
            assertTrue(closeSent.await(5, TimeUnit.SECONDS))
            assertEquals(RelayV2Termination.RETRY, terminations.poll(5, TimeUnit.SECONDS))
        } finally {
            session.closeGracefully()
        }
    }

    private fun openTestSession(
        events: LinkedBlockingQueue<DirectEvent>,
        terminations: LinkedBlockingQueue<RelayV2Termination>,
        maxWsTextBytes: Int = WsTextAssembler.DEFAULT_MAX_WS_TEXT_BYTES,
    ): RelayV2EventSession {
        val request = Request.Builder().url(server.url("/v2/connect/$hostId")).build()
        return RelayV2EventSession.openWithRequest(
            client = client,
            request = request,
            hostId = hostId,
            psk = psk,
            listener = object : RelayV2EventListener {
                override fun onEvent(event: DirectEvent) {
                    events.add(event)
                }

                override fun onTerminated(termination: RelayV2Termination) {
                    terminations.add(termination)
                }
            },
            maxWsTextBytes = maxWsTextBytes,
        )
    }

    @Test
    fun `unverified ServerHello proof stops only the current connection`() {
        server.enqueue(MockResponse().withWebSocketUpgrade(
            FakeRelayHostListener(hostId, psk) { it.invalidProof = true },
        ))
        val terminations = LinkedBlockingQueue<RelayV2Termination>()
        val session = openTestSession(LinkedBlockingQueue(), terminations)
        try {
            assertEquals(RelayV2Termination.STOP, terminations.poll(5, TimeUnit.SECONDS))
        } finally {
            session.closeGracefully()
        }
    }

    private sealed interface FakeServerFrame {
        data class WsOpen(val streamId: Int, val payload: JsonObject) : FakeServerFrame
        data class WsText(val streamId: Int, val text: String) : FakeServerFrame
        data class WsClose(val streamId: Int, val code: Int, val reason: String) : FakeServerFrame
        data class Pong(val streamId: Int, val payload: ByteArray) : FakeServerFrame
        data class Other(val type: Byte, val streamId: Int) : FakeServerFrame
    }

    private class FakeRelayHostListener(
        private val hostId: String,
        private val psk: String,
        private val configure: (FakeRelayHostListener) -> Unit,
    ) : WebSocketListener() {
        var invalidProof = false
        var onDecrypted: ((WebSocket, FakeServerFrame) -> Unit)? = null
        var onClosing: ((Int) -> Unit)? = null
        private var cipher: RelayV2Cipher? = null

        init {
            configure(this)
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            webSocket.send("""{"type":"paired"}""")
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val raw = bytes.toByteArray()
            val active = cipher
            if (active == null) {
                completeHandshake(webSocket, raw)
                return
            }
            val plaintext = active.decrypt(raw)
            val type = plaintext[0]
            val streamId = ByteBuffer.wrap(plaintext, 1, 4).order(ByteOrder.BIG_ENDIAN).int
            val payload = plaintext.copyOfRange(5, plaintext.size)
            val decoded = when (type) {
                RelayV2Crypto.MUX_WS_OPEN -> FakeServerFrame.WsOpen(
                    streamId,
                    Json.parseToJsonElement(payload.toString(Charsets.UTF_8)).jsonObject,
                )
                RelayV2Crypto.MUX_WS_TEXT -> FakeServerFrame.WsText(
                    streamId,
                    payload.toString(Charsets.UTF_8),
                )
                RelayV2Crypto.MUX_WS_CLOSE -> {
                    val obj = Json.parseToJsonElement(payload.toString(Charsets.UTF_8)).jsonObject
                    FakeServerFrame.WsClose(
                        streamId,
                        obj["code"]?.jsonPrimitive?.content?.toInt() ?: 1000,
                        obj["reason"]?.jsonPrimitive?.content.orEmpty(),
                    )
                }
                RelayV2Crypto.MUX_PONG -> FakeServerFrame.Pong(streamId, payload)
                else -> FakeServerFrame.Other(type, streamId)
            }
            onDecrypted?.invoke(webSocket, decoded)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            onClosing?.invoke(code)
            webSocket.close(code, reason)
        }

        fun sendMux(ws: WebSocket, frame: RelayV2MuxFrame) {
            val packet = cipher!!.encryptMuxFrame(frame)
            ws.send(ByteString.of(*packet))
        }

        private fun completeHandshake(ws: WebSocket, clientHello: ByteArray) {
            assertEquals(RelayV2Crypto.CLIENT_HELLO_BYTES, clientHello.size)
            assertEquals(RelayV2Crypto.PACKET_CLIENT_HELLO, clientHello[0])
            val clientPub = clientHello.copyOfRange(1, 66)
            val clientNonce = clientHello.copyOfRange(66, 82)
            val clientProof = clientHello.copyOfRange(82, 114)

            val pskBytes = psk.toByteArray(Charsets.UTF_8)
            val expectedClientProof = hmac(
                pskBytes,
                "ch-v2-c2h|".toByteArray(),
                hostId.toByteArray(),
                "|".toByteArray(),
                clientPub,
                "|".toByteArray(),
                clientNonce,
            )
            if (!MessageDigest.isEqual(expectedClientProof, clientProof)) {
                ws.close(4401, "unauthorized")
                return
            }

            val serverPair: KeyPair = RelayV2Crypto.generateP256KeyPair()
            val serverPub = RelayV2Crypto.encodeUncompressedP256(serverPair.public as ECPublicKey)
            val serverNonce = ByteArray(16) { (0xA0 + it).toByte() }
            val ecPrivate = serverPair.private as ECPrivateKey
            val clientPublicKey = RelayV2Crypto.decodeUncompressedP256(clientPub, ecPrivate.params)
            val agreement = KeyAgreement.getInstance("ECDH")
            agreement.init(ecPrivate)
            agreement.doPhase(clientPublicKey, true)
            val sharedSecret = RelayV2Crypto.normalizeFixed32Bytes(agreement.generateSecret())

            val keys = RelayV2Crypto.deriveSessionKeys(
                sharedSecret = sharedSecret,
                psk = psk,
                hostId = hostId,
                clientNonce = clientNonce,
                serverNonce = serverNonce,
            )
            val serverProof = hmac(
                pskBytes,
                "ch-v2-h2c|".toByteArray(),
                hostId.toByteArray(),
                "|".toByteArray(),
                clientPub,
                "|".toByteArray(),
                serverPub,
                "|".toByteArray(),
                clientNonce,
                "|".toByteArray(),
                serverNonce,
            )
            val meta = buildJsonObject {
                put("protocol", 2)
                put("appVersion", "0.53.0")
                put("hostId", hostId)
                put("hostName", "Test Host")
                put("platform", "win32")
            }.toString().toByteArray(Charsets.UTF_8)
            val encryptedMeta = RelayV2Crypto.encryptAesGcm(SecretKeySpec(keys.keyH2C, "AES"), 0UL, meta)

            val out = ByteArray(RelayV2Crypto.SERVER_HELLO_HEADER_BYTES + encryptedMeta.size)
            out[0] = RelayV2Crypto.PACKET_SERVER_HELLO
            serverPub.copyInto(out, 1)
            serverNonce.copyInto(out, 66)
            if (invalidProof) serverProof.fill(0)
            serverProof.copyInto(out, 82)
            out[114] = ((encryptedMeta.size ushr 8) and 0xFF).toByte()
            out[115] = (encryptedMeta.size and 0xFF).toByte()
            encryptedMeta.copyInto(out, 116)

            cipher = RelayV2Cipher(sendKey = keys.keyH2C, recvKey = keys.keyC2H)
            ws.send(ByteString.of(*out))
        }

        private fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(key, "HmacSHA256"))
            for (part in parts) mac.update(part)
            return mac.doFinal()
        }
    }
}
