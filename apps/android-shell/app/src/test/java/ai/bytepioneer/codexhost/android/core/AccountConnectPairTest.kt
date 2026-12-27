package ai.bytepioneer.codexhost.android.core

import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.ByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AccountConnectPairTest {
    private lateinit var accountServer: MockWebServer
    private lateinit var targetServer: MockWebServer
    private lateinit var testHttpClient: OkHttpClient
    private lateinit var storage: TestStorage
    private lateinit var api: AccountApiClient
    private lateinit var connector: AccountDirectConnector

    private class TestStorage(
        @Volatile private var session: AccountSession? = AccountSession(
            accessToken = "acc_secret_never_forward",
            refreshToken = "ref_secret",
            user = AccountUser(id = "usr_alice", displayName = "Alice"),
        ),
        private val mobileId: String = "mob_android_direct_01",
    ) : AccountSessionStorage {
        override fun loadSession(): AccountSession? = session
        override fun saveSession(session: AccountSession) {
            this.session = session
        }
        override fun clearSession() {
            session = null
        }
        override fun getOrCreateMobileDeviceId(): String = mobileId
    }

    private fun generateEd25519HostKey(): Pair<KeyPair, String> {
        val kp = KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
        val rawPub = kp.public.encoded.takeLast(32).toByteArray()
        return kp to Base64.getUrlEncoder().withoutPadding().encodeToString(rawPub)
    }

    private fun signEd25519(kp: KeyPair, message: ByteArray): String {
        val sig = Signature.getInstance("Ed25519").apply {
            initSign(kp.private)
            update(message)
        }.sign()
        return Base64.getUrlEncoder().withoutPadding().encodeToString(sig)
    }

    private fun buildSignedOkReply(
        hostEd25519: KeyPair,
        helloJson: JsonObject,
        toDeviceId: String,
        payload: PairPeerSharePayload,
        tamperSignature: Boolean = false,
        tamperCiphertext: Boolean = false,
    ): AccountConnectPairReply.Ok {
        val requestId = helloJson["requestId"]!!.jsonPrimitive.content
        val fromDeviceId = helloJson["fromDeviceId"]!!.jsonPrimitive.content
        val clientPubKey = helloJson["clientPubKey"]!!.jsonPrimitive.content
        val serverEcdh = DevicePairCrypto.generateEphemeralKeyPair()
        val derived = DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey = serverEcdh.privateKey,
            peerPublicKeyBase64Url = clientPubKey,
            requestId = requestId,
            fromDeviceId = fromDeviceId,
            toDeviceId = toDeviceId,
        )
        val ciphertext = try {
            DevicePairCrypto.encryptPeerShareEnvelope(
                key = derived.keyBtoA,
                payload = payload,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = toDeviceId,
                direction = "b2a",
            )
        } finally {
            derived.clear()
        }
        val transcript = AccountConnectPairCodec.buildTranscript(
            requestId = requestId,
            toDeviceId = toDeviceId,
            fromDeviceId = fromDeviceId,
            clientPubKey = clientPubKey,
            serverPubKey = serverEcdh.publicKeyBase64Url,
            ciphertext = ciphertext,
        )
        var signature = signEd25519(hostEd25519, transcript)
        if (tamperSignature) {
            signature = signature.dropLast(1) + if (signature.endsWith("A")) "B" else "A"
        }
        val outCiphertext = if (tamperCiphertext) {
            ciphertext.dropLast(1) + if (ciphertext.endsWith("A")) "B" else "A"
        } else {
            ciphertext
        }
        return AccountConnectPairReply.Ok(
            v = 1,
            ok = true,
            requestId = requestId,
            toDeviceId = toDeviceId,
            serverPubKey = serverEcdh.publicKeyBase64Url,
            ciphertext = outCiphertext,
            hostSignature = signature,
        )
    }

    @Before
    fun setUp() {
        accountServer = MockWebServer()
        accountServer.start()
        targetServer = MockWebServer()
        targetServer.start()
        storage = TestStorage()
        testHttpClient = OkHttpClient.Builder().build()
        api = AccountApiClient(
            storage = storage,
            baseUrl = accountServer.url("/").toString().trimEnd('/'),
            httpClient = testHttpClient,
        )
        connector = AccountDirectConnector(
            api = api,
            httpClient = testHttpClient,
            allowInsecureRelayHttpForTesting = true,
        )
    }

    @After
    fun tearDown() {
        testHttpClient.dispatcher.executorService.shutdown()
        testHttpClient.connectionPool.evictAll()
        accountServer.shutdown()
        targetServer.shutdown()
    }

    @Test
    fun `encodes and decodes 0x07 0x08 0x09 binary frames with exact schema and rejects malformed frames`() {
        val req = AccountConnectPairRequest(
            v = 1,
            requestId = "ac_test_01",
            ticket = "eyJ.ticket.sig",
            fromDeviceId = "mob_android_01",
            clientPubKey = "client_pub_b64",
            clientName = "Pixel 9",
            clientPlatform = "android",
        )
        val helloFrame = AccountConnectPairCodec.encodeHelloFrame(req)
        assertEquals(PACKET_ACCOUNT_PAIR_HELLO, helloFrame[0])
        val parsedHello = AccountJson.parseToJsonElement(
            helloFrame.copyOfRange(1, helloFrame.size).toString(Charsets.UTF_8),
        ) as JsonObject
        assertEquals(1, parsedHello["v"]?.jsonPrimitive?.int)
        assertEquals("ac_test_01", parsedHello["requestId"]?.jsonPrimitive?.content)
        assertEquals("eyJ.ticket.sig", parsedHello["ticket"]?.jsonPrimitive?.content)
        assertEquals("mob_android_01", parsedHello["fromDeviceId"]?.jsonPrimitive?.content)
        assertEquals("client_pub_b64", parsedHello["clientPubKey"]?.jsonPrimitive?.content)
        assertEquals("Pixel 9", parsedHello["clientName"]?.jsonPrimitive?.content)
        assertEquals("android", parsedHello["clientPlatform"]?.jsonPrimitive?.content)

        val okReply = AccountConnectPairReply.Ok(
            v = 1,
            ok = true,
            requestId = "ac_test_01",
            toDeviceId = "desk_01",
            serverPubKey = "server_pub_b64",
            ciphertext = "ct_b64",
            hostSignature = "sig_b64",
        )
        val okFrame = AccountConnectPairCodec.encodeOkFrame(okReply)
        assertEquals(PACKET_ACCOUNT_PAIR_OK, okFrame[0])
        assertEquals(okReply, AccountConnectPairCodec.decodeReplyFrame(okFrame))

        val errReply = AccountConnectPairReply.Error(
            v = 1,
            ok = false,
            requestId = "ac_test_01",
            code = "rejected",
            error = "Auto-connect disabled",
        )
        val errFrame = AccountConnectPairCodec.encodeErrorFrame(errReply)
        assertEquals(PACKET_ACCOUNT_PAIR_ERROR, errFrame[0])
        assertEquals(errReply, AccountConnectPairCodec.decodeReplyFrame(errFrame))

        // Unexpected packet type & truncated frame rejected
        assertTrue(runCatching { AccountConnectPairCodec.decodeReplyFrame(byteArrayOf(0x01, '{'.code.toByte(), '}'.code.toByte())) }.isFailure)
        assertTrue(runCatching { AccountConnectPairCodec.decodeReplyFrame(byteArrayOf(0x08)) }.isFailure)
    }

    @Test
    fun `completes Channel A Relay v2 0x07 0x08 direct connect with Ed25519 verify and preserves self-hosted trustDomain`() = runBlocking {
        val (hostKey, hostPubB64) = generateEd25519HostKey()
        val hostId = "abcdefghijklmnopqrstuvwx23"
        val selfPin = "P".repeat(43)
        val observedWsAuthHeaders = CopyOnWriteArrayList<String?>()

        accountServer.enqueue(
            MockResponse().setBody(
                """{"ticket":"jwt.connect.ticket.relay","expiresAt":1766600060000,"targetDeviceId":"desk_selfhosted_1"}""",
            ),
        )

        val expectedShare = PairPeerSharePayload(
            v = 1,
            origin = "https://relay.myhome.example",
            token = "SelfHostedPskSecret999999",
            name = "Home Mac Studio",
            relayV2 = PairPeerRelayV2(
                relayUrl = "https://relay.myhome.example",
                hostId = hostId,
                pin = selfPin,
                trustDomain = "self-hosted",
            ),
        )

        targetServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/v2/connect/$hostId") {
                    observedWsAuthHeaders.add(request.getHeader("Authorization"))
                    return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            webSocket.send("""{"type":"paired"}""")
                        }

                        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                            val raw = bytes.toByteArray()
                            assertEquals(PACKET_ACCOUNT_PAIR_HELLO, raw[0])
                            val helloJson = AccountJson.parseToJsonElement(
                                raw.copyOfRange(1, raw.size).toString(Charsets.UTF_8),
                            ) as JsonObject
                            assertEquals("jwt.connect.ticket.relay", helloJson["ticket"]?.jsonPrimitive?.content)
                            assertEquals("android", helloJson["clientPlatform"]?.jsonPrimitive?.content)
                            val ok = buildSignedOkReply(
                                hostEd25519 = hostKey,
                                helloJson = helloJson,
                                toDeviceId = "desk_selfhosted_1",
                                payload = expectedShare,
                            )
                            webSocket.send(ByteString.of(*AccountConnectPairCodec.encodeOkFrame(ok)))
                            webSocket.close(1000, "done")
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, null)
                        }
                    })
                }
                return MockResponse().setResponseCode(404)
            }
        }

        val device = AccountDevice(
            deviceId = "desk_selfhosted_1",
            name = "Home Mac Studio",
            platform = "darwin",
            relayHostId = hostId,
            relayUrl = targetServer.url("/").toString().trimEnd('/'),
            hostPublicKey = hostPubB64,
        )

        val result = connector.connect(device = device, clientName = "Pixel 9")
        assertEquals(expectedShare, result.payload)
        assertEquals("self-hosted", result.payload.relayV2?.trustDomain)
        assertEquals(selfPin, result.payload.relayV2?.pin)

        // General accessToken MUST NEVER be sent to Relay v2!
        assertEquals(1, observedWsAuthHeaders.size)
        assertNull(observedWsAuthHeaders[0])

        // Convert to HostProfile and verify trustDomain == "self-hosted" is strictly preserved.
        val (profile, token) = result.payload.toHostProfileAndToken(
            accountDeviceId = device.deviceId,
            accountUserId = "usr_alice",
        )
        assertEquals("SelfHostedPskSecret999999", token)
        assertEquals("self-hosted", profile.relayV2?.trustDomain)
        assertEquals(selfPin, profile.relayV2?.pin)
        assertEquals("usr_alice", profile.accountUserId)
        assertTrue(!profile.isUnpinnedOfficialRelayV2())
    }

    @Test
    fun `rejects MITM forged signature and wrong hostPublicKey over Relay v2 before decrypting`() = runBlocking {
        val (genuineKey, genuinePubB64) = generateEd25519HostKey()
        val (attackerKey, _) = generateEd25519HostKey()
        val hostId = "mitmhostid1234567890abcdef"
        val share = PairPeerSharePayload(
            v = 1,
            origin = "https://app.chost.dev",
            token = "ValidSecretToken12345",
            name = "Mac",
            relayV2 = PairPeerRelayV2("https://ws.chost.dev", hostId, trustDomain = "official"),
        )

        // 1. Signed with attacker's key instead of directory hostPublicKey
        accountServer.enqueue(
            MockResponse().setBody("""{"ticket":"jwt.mitm.1","expiresAt":1766600060000,"targetDeviceId":"desk_mitm"}"""),
        )
        // 2. Signed with genuine key, then ciphertext tampered in transit
        accountServer.enqueue(
            MockResponse().setBody("""{"ticket":"jwt.mitm.2","expiresAt":1766600060000,"targetDeviceId":"desk_mitm"}"""),
        )

        var attempt = 0
        targetServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/v2/connect/$hostId") {
                    val currentAttempt = ++attempt
                    return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            webSocket.send("""{"type":"paired"}""")
                        }

                        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                            val helloJson = AccountJson.parseToJsonElement(
                                bytes.toByteArray().copyOfRange(1, bytes.size).toString(Charsets.UTF_8),
                            ) as JsonObject
                            val reply = if (currentAttempt == 1) {
                                buildSignedOkReply(attackerKey, helloJson, "desk_mitm", share)
                            } else {
                                buildSignedOkReply(genuineKey, helloJson, "desk_mitm", share, tamperCiphertext = true)
                            }
                            webSocket.send(ByteString.of(*AccountConnectPairCodec.encodeOkFrame(reply)))
                            webSocket.close(1000, "done")
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, null)
                        }
                    })
                }
                return MockResponse().setResponseCode(404)
            }
        }

        val device = AccountDevice(
            deviceId = "desk_mitm",
            name = "Mac",
            platform = "darwin",
            relayHostId = hostId,
            relayUrl = targetServer.url("/").toString().trimEnd('/'),
            hostPublicKey = genuinePubB64,
        )

        val err1 = runCatching { connector.connect(device, "Pixel 9") }.exceptionOrNull() as? DevicePairException
        assertEquals(DevicePairErrorCode.HOST_SIGNATURE_INVALID, err1?.code)

        val err2 = runCatching { connector.connect(device, "Pixel 9") }.exceptionOrNull() as? DevicePairException
        assertEquals(DevicePairErrorCode.HOST_SIGNATURE_INVALID, err2?.code)
    }

    @Test
    fun `maps Relay v2 close 4404 and 0x09 error codes accurately`() = runBlocking {
        val (_, hostPubB64) = generateEd25519HostKey()
        val hostId = "offlinehost1234567890abcde"

        accountServer.enqueue(
            MockResponse().setBody("""{"ticket":"jwt.4404","expiresAt":1766600060000,"targetDeviceId":"desk_off"}"""),
        )
        accountServer.enqueue(
            MockResponse().setBody("""{"ticket":"jwt.rej","expiresAt":1766600060000,"targetDeviceId":"desk_off"}"""),
        )

        var attempt = 0
        targetServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/v2/connect/$hostId") {
                    val current = ++attempt
                    return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            if (current == 1) {
                                webSocket.close(4404, "host offline")
                            } else {
                                webSocket.send("""{"type":"paired"}""")
                            }
                        }

                        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                            val errFrame = AccountConnectPairCodec.encodeErrorFrame(
                                AccountConnectPairReply.Error(
                                    v = 1,
                                    ok = false,
                                    requestId = "req",
                                    code = "rejected",
                                    error = "Disabled",
                                ),
                            )
                            webSocket.send(ByteString.of(*errFrame))
                            webSocket.close(1000, "done")
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, null)
                        }
                    })
                }
                return MockResponse().setResponseCode(404)
            }
        }

        val device = AccountDevice(
            deviceId = "desk_off",
            name = "Sleeping Mac",
            platform = "darwin",
            relayHostId = hostId,
            relayUrl = targetServer.url("/").toString().trimEnd('/'),
            hostPublicKey = hostPubB64,
        )

        val err4404 = runCatching { connector.connect(device, "Pixel 9") }.exceptionOrNull() as? DevicePairException
        assertEquals(DevicePairErrorCode.HOST_UNREACHABLE, err4404?.code)

        val errRejected = runCatching { connector.connect(device, "Pixel 9") }.exceptionOrNull() as? DevicePairException
        assertEquals(DevicePairErrorCode.REJECTED, errRejected?.code)
    }

    @Test
    fun `completes Channel B LAN HTTP direct connect without Authorization header`() = runBlocking {
        val (hostKey, hostPubB64) = generateEd25519HostKey()
        val lanOrigin = targetServer.url("/").toString().trimEnd('/')
        val observedLanAuthHeaders = CopyOnWriteArrayList<String?>()

        accountServer.enqueue(
            MockResponse().setBody("""{"ticket":"jwt.lan.ticket","expiresAt":1766600060000,"targetDeviceId":"desk_lan_1"}"""),
        )

        val expectedLanShare = PairPeerSharePayload(
            v = 1,
            origin = lanOrigin,
            token = "DirectLanSecretToken12345",
            name = "Office Linux",
            relayV2 = null,
        )

        targetServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "POST" && request.path == ACCOUNT_CONNECT_PAIR_HTTP_PATH) {
                    observedLanAuthHeaders.add(request.getHeader("Authorization"))
                    val bodyText = request.body.readUtf8()
                    val helloJson = AccountJson.parseToJsonElement(bodyText) as JsonObject
                    assertEquals(1, helloJson["v"]?.jsonPrimitive?.int)
                    assertEquals("jwt.lan.ticket", helloJson["ticket"]?.jsonPrimitive?.content)
                    assertEquals("android", helloJson["clientPlatform"]?.jsonPrimitive?.content)
                    val ok = buildSignedOkReply(hostKey, helloJson, "desk_lan_1", expectedLanShare)
                    val okFrame = AccountConnectPairCodec.encodeOkFrame(ok)
                    val okJson = okFrame.copyOfRange(1, okFrame.size).toString(Charsets.UTF_8)
                    return MockResponse()
                        .setHeader("Content-Type", "application/json")
                        .setBody(okJson)
                }
                return MockResponse().setResponseCode(404)
            }
        }

        // Device has directOrigin only (no relayUrl/relayHostId) -> must use Channel B
        val lanDevice = AccountDevice(
            deviceId = "desk_lan_1",
            name = "Office Linux",
            platform = "linux",
            directOrigin = lanOrigin,
            hostPublicKey = hostPubB64,
        )

        val result = connector.connect(lanDevice, "Pixel 9")
        assertEquals(expectedLanShare, result.payload)
        assertNull(result.payload.relayV2)
        assertEquals(1, observedLanAuthHeaders.size)
        assertNull(observedLanAuthHeaders[0])
    }

    @Test
    fun `fails fast without network calls when hostPublicKey or connect entry is missing`() = runBlocking {
        val noEntry = AccountDevice(
            deviceId = "desk_no_entry",
            name = "No Entry Mac",
            platform = "darwin",
            hostPublicKey = "A".repeat(43),
        )
        val errNoEntry = runCatching { connector.connect(noEntry, "Pixel 9") }.exceptionOrNull() as? DevicePairException
        assertEquals(DevicePairErrorCode.NO_ENTRY, errNoEntry?.code)

        val noKey = AccountDevice(
            deviceId = "desk_no_key",
            name = "Old Mac",
            platform = "darwin",
            relayHostId = "abcdefghijklmnopqrstuvwx23",
            relayUrl = "https://ws.chost.dev",
            hostPublicKey = null,
        )
        val errNoKey = runCatching { connector.connect(noKey, "Pixel 9") }.exceptionOrNull() as? DevicePairException
        assertEquals(DevicePairErrorCode.HOST_KEY_MISSING, errNoKey?.code)

        assertEquals(0, accountServer.requestCount)
        assertEquals(0, targetServer.requestCount)
    }
}
