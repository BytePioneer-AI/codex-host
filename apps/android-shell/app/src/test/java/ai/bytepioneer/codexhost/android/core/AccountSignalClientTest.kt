package ai.bytepioneer.codexhost.android.core

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AccountSignalClientTest {
    private lateinit var server: MockWebServer
    private lateinit var storage: InMemorySignalStorage

    private class InMemorySignalStorage(
        @Volatile private var session: AccountSession? = null,
        private val mobileId: String = "mob_android_sig_01",
    ) : AccountSessionStorage {
        private var cachedUserId: String? = null
        private var cachedDevices: List<AccountDevice> = emptyList()

        override fun loadSession(): AccountSession? = session
        override fun saveSession(session: AccountSession) {
            this.session = session
        }
        override fun clearSession() {
            session = null
        }
        override fun getOrCreateMobileDeviceId(): String = mobileId
        override fun loadCachedDevices(userId: String): List<AccountDevice> =
            if (cachedUserId == userId) cachedDevices else emptyList()
        override fun saveCachedDevices(userId: String, devices: List<AccountDevice>) {
            cachedUserId = userId
            cachedDevices = devices
        }
        override fun clearCachedDevices() {
            cachedUserId = null
            cachedDevices = emptyList()
        }
    }

    private class FakeWebSocket(
        private val onSend: (FakeWebSocket, String) -> Unit,
    ) : WebSocket {
        val sentMessages = CopyOnWriteArrayList<String>()
        @Volatile var closedCode: Int? = null

        override fun request(): Request = Request.Builder().url("https://signal.chost.dev/v1/signal/ws").build()
        override fun queueSize(): Long = 0L
        override fun send(text: String): Boolean {
            sentMessages.add(text)
            onSend(this, text)
            return true
        }
        override fun send(bytes: ByteString): Boolean = false
        override fun close(code: Int, reason: String?): Boolean {
            closedCode = code
            return true
        }
        override fun cancel() {
            closedCode = 1006
        }
    }

    private fun fakeUpgradeResponse(): Response = Response.Builder()
        .request(Request.Builder().url("https://signal.chost.dev/v1/signal/ws").build())
        .protocol(Protocol.HTTP_1_1)
        .code(101)
        .message("Switching Protocols")
        .build()

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        storage = InMemorySignalStorage(
            session = AccountSession(
                accessToken = "acc_sig_1",
                refreshToken = "ref_sig_1",
                relayToken = "rel_sig_1",
                user = AccountUser(id = "u_android", displayName = "Ada"),
            ),
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun `default client does not call signal endpoints when opt-in flag is false`() {
        val seenPaths = CopyOnWriteArrayList<String>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seenPaths.add(request.path.orEmpty())
                return when (request.path) {
                    "/v1/devices" -> MockResponse().setBody("""{"devices":[]}""")
                    "/v2/account/hosts" -> MockResponse().setBody("""{"hosts":[]}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        val api = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
            allowInsecureRelayHttpForTesting = true,
        )

        api.listDevices()
        assertTrue(seenPaths.none { it.startsWith("/v1/signal/") })
    }

    @Test
    fun `discovers multi-network hosts enforces signalManaged offline and completes 1-RTT self-hosted E2EE pairing`() =
        runBlocking {
            val responderKeys = DevicePairCrypto.generateEphemeralKeyPair()
            val expectedPayload = PairPeerSharePayload(
                v = 1,
                origin = "https://self-relay.example.com",
                token = "SelfHostedAndroidSecretToken1234567890",
                name = "Home Self-Hosted Linux",
                relayV2 = PairPeerRelayV2(
                    relayUrl = "https://self-relay.example.com",
                    hostId = "m5q2x7k3n3p4r4t6v2w5y7z2ab",
                    trustDomain = "self-hosted",
                ),
            )

            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/v1/signal/token" -> MockResponse().setBody(
                        """{"signalToken":"sig_android_jwt_1","expiresAt":${System.currentTimeMillis() + 3_600_000},"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}""",
                    )
                    "/v1/signal/devices" -> {
                        assertEquals("Bearer sig_android_jwt_1", request.getHeader("Authorization"))
                        MockResponse().setBody(
                            """
                            {
                              "serverTime": 1766700000000,
                              "devices": [
                                {
                                  "deviceId": "desk_self_hosted_1",
                                  "name": "Home Self-Hosted Linux",
                                  "platform": "linux",
                                  "clientRole": "host",
                                  "signalManaged": true,
                                  "signalOnline": true,
                                  "remoteAccessEnabled": true,
                                  "reachability": "tailscale",
                                  "transportKinds": ["self_hosted_relay", "tailscale"],
                                  "relayHostId": "m5q2x7k3n3p4r4t6v2w5y7z2ab",
                                  "shareFingerprint": "fp_self_android_1",
                                  "supportsSignalPair": true,
                                  "lastSeenAt": 1766700000000
                                },
                                {
                                  "deviceId": "desk_signal_off",
                                  "name": "Disconnected Signal Mac",
                                  "platform": "darwin",
                                  "clientRole": "host",
                                  "signalManaged": true,
                                  "signalOnline": false,
                                  "remoteAccessEnabled": true,
                                  "reachability": "global",
                                  "relayHostId": "zzzzzzzzzzzzzzzzzzzzzzzz23",
                                  "supportsSignalPair": false,
                                  "lastSeenAt": 1766699900000
                                }
                              ]
                            }
                            """.trimIndent(),
                        )
                    }
                    "/v2/account/hosts" -> MockResponse().setBody(
                        """
                        {
                          "hosts": [
                            {
                              "hostId": "zzzzzzzzzzzzzzzzzzzzzzzz23",
                              "deviceId": "desk_signal_off",
                              "name": "Stale Relay Mac",
                              "online": true,
                              "connectedAt": 1766699990000
                            },
                            {
                              "hostId": "abcdefghijklmnopqrstuvwx23",
                              "deviceId": "desk_legacy_1",
                              "name": "Legacy Official Mac",
                              "platform": "darwin",
                              "primaryRelayUrl": "https://ws.chost.dev",
                              "supportsAccountPair": true,
                              "shareable": true,
                              "online": true,
                              "connectedAt": 1766700000000
                            }
                          ]
                        }
                        """.trimIndent(),
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }

            val openedUrls = CopyOnWriteArrayList<String>()
            val openedBearers = CopyOnWriteArrayList<String>()
            var finalizeSeen = false
            val wsOpener = object : AccountSignalWebSocketOpener {
                override fun open(url: String, bearerToken: String, listener: WebSocketListener): WebSocket {
                    openedUrls.add(url)
                    openedBearers.add(bearerToken)
                    val fakeWs = FakeWebSocket { ws, text ->
                        val json = AccountJson.parseToJsonElement(text) as JsonObject
                        val type = json["type"]?.jsonPrimitive?.content
                        if (type == "pair_request") {
                            val reqId = json["requestId"]!!.jsonPrimitive.content
                            val fromPub = json["fromPublicKey"]!!.jsonPrimitive.content
                            val keys = DevicePairCrypto.deriveSessionKeys(
                                ownPrivateKey = responderKeys.privateKey,
                                peerPublicKeyBase64Url = fromPub,
                                requestId = reqId,
                                fromDeviceId = storage.getOrCreateMobileDeviceId(),
                                toDeviceId = "desk_self_hosted_1",
                            )
                            val ct = DevicePairCrypto.encryptPeerShareEnvelope(
                                key = keys.keyBtoA,
                                payload = expectedPayload,
                                requestId = reqId,
                                fromDeviceId = storage.getOrCreateMobileDeviceId(),
                                toDeviceId = "desk_self_hosted_1",
                                direction = "b2a",
                            )
                            keys.clear()
                            listener.onMessage(
                                ws,
                                """{"type":"pair_response","requestId":"$reqId","toDeviceId":"desk_self_hosted_1","ok":true,"toPublicKey":"${responderKeys.publicKeyBase64Url}","bToACiphertext":"$ct"}""",
                            )
                        } else if (type == "pair_finalize") {
                            val reqId = json["requestId"]!!.jsonPrimitive.content
                            assertEquals("true", json["initiatorShareUnavailable"]?.jsonPrimitive?.content)
                            finalizeSeen = true
                            listener.onMessage(ws, """{"type":"pair_finalized","requestId":"$reqId"}""")
                        }
                    }
                    listener.onOpen(fakeWs, fakeUpgradeResponse())
                    return fakeWs
                }
            }

            val api = AccountApiClient(
                storage = storage,
                baseUrl = server.url("/").toString().trimEnd('/'),
                relayBaseUrl = server.url("/").toString().trimEnd('/'),
                httpClient = OkHttpClient.Builder().build(),
                allowInsecureRelayHttpForTesting = true,
                enableSignalChannel = true,
                signalWebSocketOpener = wsOpener,
            )

            val devices = api.listDevices()
            val selfHosted = devices.firstOrNull { it.deviceId == "desk_self_hosted_1" }
            val disconnected = devices.firstOrNull { it.deviceId == "desk_signal_off" }
            val legacy = devices.firstOrNull { it.deviceId == "desk_legacy_1" }

            assertNotNull(selfHosted)
            assertTrue(selfHosted!!.online)
            assertTrue(selfHosted.supportsSignalPair)
            assertTrue(selfHosted.isRemoteRelay)

            // Authoritative signalManaged offline MUST NOT be overridden by stale Relay v2!
            assertNotNull(disconnected)
            assertTrue(disconnected!!.signalManaged)
            assertFalse(disconnected.online)

            // Legacy non-signal host stays compatible.
            assertNotNull(legacy)
            assertTrue(legacy!!.online)

            val pairer = AccountDevicePairer(api = api)
            val completed = pairer.pairWithDevice(
                targetDeviceId = selfHosted.deviceId,
                fromName = "Pixel 9",
                supportsSignalPair = selfHosted.supportsSignalPair,
            )
            assertEquals("https://self-relay.example.com", completed.payload.relayV2?.relayUrl)
            assertEquals("self-hosted", completed.payload.relayV2?.trustDomain)
            assertEquals("SelfHostedAndroidSecretToken1234567890", completed.payload.token)
            assertTrue(finalizeSeen)
            assertEquals(listOf("wss://signal.chost.dev/v1/signal/ws"), openedUrls)
            assertEquals(listOf("sig_android_jwt_1"), openedBearers)
        }

    @Test
    fun `propagates terminal REJECTED without falling back to legacy pair-requests`() = runBlocking {
        val legacyCalls = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/signal/token" -> MockResponse().setBody(
                    """{"signalToken":"sig_rej","expiresAt":${System.currentTimeMillis() + 3_600_000},"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}""",
                )
                "/v1/devices/pair-requests" -> {
                    legacyCalls.incrementAndGet()
                    MockResponse().setResponseCode(500)
                }
                else -> MockResponse().setResponseCode(404)
            }
        }
        val wsOpener = object : AccountSignalWebSocketOpener {
            override fun open(url: String, bearerToken: String, listener: WebSocketListener): WebSocket {
                val fakeWs = FakeWebSocket { ws, text ->
                    val json = AccountJson.parseToJsonElement(text) as JsonObject
                    if (json["type"]?.jsonPrimitive?.content == "pair_request") {
                        val reqId = json["requestId"]!!.jsonPrimitive.content
                        listener.onMessage(
                            ws,
                            """{"type":"pair_response","requestId":"$reqId","ok":false,"code":"rejected","error":"auto_pair_disabled"}""",
                        )
                    }
                }
                listener.onOpen(fakeWs, fakeUpgradeResponse())
                return fakeWs
            }
        }

        val api = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
            allowInsecureRelayHttpForTesting = true,
            enableSignalChannel = true,
            signalWebSocketOpener = wsOpener,
        )
        val pairer = AccountDevicePairer(api = api)
        val error = runCatching {
            pairer.pairWithDevice(
                targetDeviceId = "desk_locked",
                fromName = "Pixel 9",
                supportsSignalPair = true,
            )
        }.exceptionOrNull() as? DevicePairException
        assertNotNull(error)
        assertEquals(DevicePairErrorCode.REJECTED, error!!.code)
        assertEquals(0, legacyCalls.get())
    }

    @Test
    fun `enforces unified 15-minute Retry-After cooldown even with cached token and serves local cache on weak network`() {
        val nowMs = AtomicLong(1_766_800_000_000L)
        val signalDisabled = AtomicBoolean(false)
        val outage = AtomicBoolean(false)
        val tokenCalls = AtomicInteger(0)
        val signalDevicesCalls = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (outage.get()) {
                    return MockResponse().setResponseCode(503).setBody("""{"error":"unavailable"}""")
                }
                return when (request.path) {
                    "/v2/account/hosts" -> MockResponse().setResponseCode(503)
                    "/v1/signal/token" -> {
                        tokenCalls.incrementAndGet()
                        if (signalDisabled.get()) {
                            MockResponse()
                                .setResponseCode(503)
                                .setHeader("Retry-After", "900")
                                .setBody("""{"ok":false,"error":"signal_disabled","retryAfterSec":900}""")
                        } else {
                            MockResponse().setBody(
                                """{"signalToken":"sig_cached_android","expiresAt":${nowMs.get() + 3_600_000},"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}""",
                            )
                        }
                    }
                    "/v1/signal/devices" -> {
                        signalDevicesCalls.incrementAndGet()
                        if (signalDisabled.get()) {
                            MockResponse()
                                .setResponseCode(503)
                                .setHeader("Retry-After", "900")
                                .setBody("""{"ok":false,"error":"signal_disabled","retryAfterSec":900}""")
                        } else {
                            MockResponse().setBody(
                                """{"serverTime":${nowMs.get()},"devices":[{"deviceId":"desk_cached_android","name":"Cached Mac","platform":"darwin","clientRole":"host","signalManaged":true,"signalOnline":true,"remoteAccessEnabled":true,"reachability":"global","supportsSignalPair":true,"lastSeenAt":${nowMs.get()}}]}""",
                            )
                        }
                    }
                    "/v1/devices" -> MockResponse().setBody(
                        """{"devices":[{"deviceId":"desk_cached_android","name":"Cached Mac","platform":"darwin","shareable":true,"reachability":"global","online":true,"lastSeenAt":${nowMs.get()}}]}""",
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val api = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
            allowInsecureRelayHttpForTesting = true,
            enableSignalChannel = true,
            nowMillis = { nowMs.get() },
        )

        // 1. Prime cached signalToken + device cache.
        val first = api.listDevices()
        assertEquals(1, first.size)
        assertEquals(1, api.loadCachedDevices().size)
        assertEquals(1, tokenCalls.get())
        assertEquals(1, signalDevicesCalls.get())

        // 2. Server disables signaling (503 + Retry-After: 900).
        signalDisabled.set(true)
        api.listDevices()
        assertEquals(2, signalDevicesCalls.get())

        for (minute in 1..14) {
            nowMs.addAndGet(60_000L)
            api.listDevices()
        }
        assertEquals(1, tokenCalls.get())
        assertEquals(2, signalDevicesCalls.get())
        assertNotNull(storage.loadSession())

        // 3. After 15m cooldown, signaling automatically resumes.
        signalDisabled.set(false)
        nowMs.addAndGet(120_000L)
        api.listDevices()
        assertEquals(2, tokenCalls.get())
        assertEquals(3, signalDevicesCalls.get())

        // 4. Complete outage returns cached devices cleanly without signing out.
        outage.set(true)
        val fallback = api.listDevices()
        assertEquals(1, fallback.size)
        assertEquals("desk_cached_android", fallback[0].deviceId)
        assertNotNull(storage.loadSession())

        // 5. Logout clears device cache immediately.
        outage.set(false)
        api.logout()
        assertTrue(storage.loadCachedDevices("u_android").isEmpty())
    }

    @Test
    fun `engages cooldown when WebSocket closes with 4410 signal_disabled`() {
        val nowMs = AtomicLong(1_766_900_000_000L)
        val tokenCalls = AtomicInteger(0)
        val wsOpens = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/signal/token" -> {
                    tokenCalls.incrementAndGet()
                    MockResponse().setBody(
                        """{"signalToken":"sig_4410","expiresAt":${nowMs.get() + 3_600_000},"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}""",
                    )
                }
                else -> MockResponse().setResponseCode(404)
            }
        }
        val wsOpener = object : AccountSignalWebSocketOpener {
            override fun open(url: String, bearerToken: String, listener: WebSocketListener): WebSocket {
                wsOpens.incrementAndGet()
                val fakeWs = FakeWebSocket { _, _ -> }
                listener.onClosed(fakeWs, AccountSignalPolicy.WS_CLOSE_SIGNAL_DISABLED, "signal_disabled")
                return fakeWs
            }
        }

        val api = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
            allowInsecureRelayHttpForTesting = true,
            enableSignalChannel = true,
            signalWebSocketOpener = wsOpener,
            nowMillis = { nowMs.get() },
        )

        val first = api.sendSignalPairRequest(
            targetDeviceId = "desk_1",
            requestId = "spair_4410_1",
            fromName = "Pixel 9",
            initiatorPubKey = "pub",
        )
        assertEquals(SignalPairAttemptResult.Unavailable, first)
        assertEquals(1, tokenCalls.get())
        assertEquals(1, wsOpens.get())

        // Subsequent attempt within 15 minutes must make 0 calls.
        nowMs.addAndGet(60_000L)
        val second = api.sendSignalPairRequest(
            targetDeviceId = "desk_1",
            requestId = "spair_4410_2",
            fromName = "Pixel 9",
            initiatorPubKey = "pub",
        )
        assertEquals(SignalPairAttemptResult.Unavailable, second)
        assertEquals(1, tokenCalls.get())
        assertEquals(1, wsOpens.get())
    }
}
