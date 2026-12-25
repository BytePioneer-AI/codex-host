package ai.bytepioneer.codexhost.android.core

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AccountApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var storage: InMemoryAccountStorage
    private lateinit var api: AccountApiClient

    private class InMemoryAccountStorage(
        @Volatile private var session: AccountSession? = null,
        private val mobileId: String = "mob_android_test_001",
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

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        storage = InMemoryAccountStorage()
        api = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun `completes RFC 8628 device code flow from start through pending slow_down and approved`() {
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "deviceCode": "dev_code_123",
                  "userCode": "ABCD-EFGH",
                  "verificationUri": "https://chost.dev/device",
                  "verificationUriComplete": "https://chost.dev/device?code=ABCD-EFGH",
                  "expiresIn": 600,
                  "interval": 5
                }
                """.trimIndent(),
            ),
        )
        server.enqueue(MockResponse().setBody("""{"status":"pending"}"""))
        server.enqueue(MockResponse().setBody("""{"status":"slow_down"}"""))
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "status": "approved",
                  "accessToken": "acc_token_1",
                  "refreshToken": "ref_token_1",
                  "user": {
                    "id": "usr_1",
                    "displayName": "Alice Dev",
                    "email": "alice@example.com",
                    "tier": "pro",
                    "providers": ["github", "google"]
                  }
                }
                """.trimIndent(),
            ),
        )

        val start = api.startDeviceLogin("Google Pixel 9")
        assertEquals("dev_code_123", start.deviceCode)
        assertEquals("ABCD-EFGH", start.userCode)
        assertEquals("https://chost.dev/device?code=ABCD-EFGH", start.verificationUriComplete)
        assertEquals(5L, start.interval)

        val startReq = server.takeRequest()
        assertEquals("POST", startReq.method)
        assertEquals("/v1/device/start", startReq.path)
        val startJson = AccountJson.parseToJsonElement(startReq.body.readUtf8()) as JsonObject
        assertEquals("android", startJson["clientKind"]?.jsonPrimitive?.content)
        assertEquals("Google Pixel 9", startJson["clientName"]?.jsonPrimitive?.content)

        assertEquals(DeviceLoginPollResult.Pending, api.pollDeviceLogin(start.deviceCode))
        assertEquals(DeviceLoginPollResult.SlowDown, api.pollDeviceLogin(start.deviceCode))

        val approved = api.pollDeviceLogin(start.deviceCode) as DeviceLoginPollResult.Approved
        assertEquals("acc_token_1", approved.session.accessToken)
        assertEquals("ref_token_1", approved.session.refreshToken)
        assertEquals("Alice Dev", approved.session.user.displayName)
        assertEquals("A", approved.session.user.badgeInitial)
        assertEquals(listOf("github", "google"), approved.session.user.providers)
        assertEquals(approved.session, storage.loadSession())
    }

    @Test
    fun `handles expired and denied device login poll responses`() {
        server.enqueue(MockResponse().setResponseCode(410).setBody("""{"error":"expired"}"""))
        server.enqueue(MockResponse().setBody("""{"status":"denied"}"""))

        assertEquals(DeviceLoginPollResult.Expired, api.pollDeviceLogin("code_old"))
        assertEquals(DeviceLoginPollResult.Denied, api.pollDeviceLogin("code_denied"))
        assertNull(storage.loadSession())
    }

    @Test
    fun `refreshes access token automatically on 401 and retries listDevices`() {
        storage.saveSession(
            AccountSession(
                accessToken = "expired_access",
                refreshToken = "refresh_v1",
                user = AccountUser(id = "usr_1", displayName = "Bob"),
            ),
        )

        // 1st GET /v1/devices -> 401
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"token_expired"}"""))
        // POST /v1/auth/refresh -> 200 with rotated tokens
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "accessToken": "fresh_access",
                  "refreshToken": "refresh_v2",
                  "user": { "id": "usr_1", "displayName": "Bob Updated", "email": "bob@example.com" }
                }
                """.trimIndent(),
            ),
        )
        // Retried GET /v1/devices -> 200
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "devices": [
                    {
                      "deviceId": "desk_mac_01",
                      "name": "Studio Mac",
                      "platform": "darwin",
                      "appVersion": "0.5.0",
                      "relayHostId": "hostid1234567890abcdefghij",
                      "shareable": true,
                      "shareFingerprint": "fp1234567890abcd",
                      "reachability": "global",
                      "online": true,
                      "lastSeenAt": 1766600000000
                    }
                  ]
                }
                """.trimIndent(),
            ),
        )

        val devices = api.listDevices()
        assertEquals(1, devices.size)
        assertEquals("desk_mac_01", devices[0].deviceId)
        assertEquals("macOS", devices[0].normalizedPlatform)
        assertTrue(devices[0].online)

        val saved = storage.loadSession()
        assertNotNull(saved)
        assertEquals("fresh_access", saved?.accessToken)
        assertEquals("refresh_v2", saved?.refreshToken)
        assertEquals("Bob Updated", saved?.user?.displayName)

        val req1 = server.takeRequest()
        assertEquals("GET", req1.method)
        assertEquals("/v1/devices", req1.path)
        assertEquals("Bearer expired_access", req1.getHeader("Authorization"))

        val req2 = server.takeRequest()
        assertEquals("POST", req2.method)
        assertEquals("/v1/auth/refresh", req2.path)
        val refreshBody = AccountJson.parseToJsonElement(req2.body.readUtf8()) as JsonObject
        assertEquals("refresh_v1", refreshBody["refreshToken"]?.jsonPrimitive?.content)

        val req3 = server.takeRequest()
        assertEquals("GET", req3.method)
        assertEquals("/v1/devices", req3.path)
        assertEquals("Bearer fresh_access", req3.getHeader("Authorization"))
    }

    @Test
    fun `clears local session when refresh returns 401`() {
        storage.saveSession(
            AccountSession(
                accessToken = "expired_access",
                refreshToken = "revoked_refresh",
                user = AccountUser(id = "usr_1", displayName = "Bob"),
            ),
        )
        server.enqueue(MockResponse().setResponseCode(401))
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"revoked"}"""))

        val failure = runCatching { api.listDevices() }.exceptionOrNull()
        assertTrue(failure is AccountAuthExpiredException)
        assertNull(storage.loadSession())
    }

    @Test
    fun `logout clears local credentials and notifies server best-effort`() {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_1",
                refreshToken = "ref_1",
                user = AccountUser(id = "usr_1", displayName = "Carol"),
            ),
        )
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))

        api.logout()
        assertNull(storage.loadSession())

        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/v1/auth/logout", req.path)
        assertEquals("Bearer acc_1", req.getHeader("Authorization"))
        val body = AccountJson.parseToJsonElement(req.body.readUtf8()) as JsonObject
        assertEquals("ref_1", body["refreshToken"]?.jsonPrimitive?.content)
    }

    @Test
    fun `logout during in-flight 401 refresh does not resurrect session and revokes rotated token`() {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_old",
                refreshToken = "ref_old",
                user = AccountUser(id = "usr_1", displayName = "Carol"),
            ),
        )
        val refreshStarted = CountDownLatch(1)
        val allowRefreshResponse = CountDownLatch(1)
        val revokedRefreshTokens = CopyOnWriteArrayList<String>()

        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse = when {
                request.method == "GET" && request.path == "/v1/devices" ->
                    MockResponse().setResponseCode(401).setBody("""{"error":"token_expired"}""")
                request.method == "POST" && request.path == "/v1/auth/refresh" -> {
                    refreshStarted.countDown()
                    allowRefreshResponse.await(5, TimeUnit.SECONDS)
                    MockResponse().setBody(
                        """
                        {
                          "accessToken": "acc_refreshed",
                          "refreshToken": "ref_refreshed"
                        }
                        """.trimIndent(),
                    )
                }
                request.method == "POST" && request.path == "/v1/auth/logout" -> {
                    val json = AccountJson.parseToJsonElement(request.body.readUtf8()) as JsonObject
                    json["refreshToken"]?.jsonPrimitive?.content?.let { revokedRefreshTokens.add(it) }
                    MockResponse().setBody("""{"ok":true}""")
                }
                else -> MockResponse().setResponseCode(404)
            }
        }

        val failure = AtomicReference<Throwable?>(null)
        val worker = thread(start = true) {
            failure.set(runCatching { api.listDevices() }.exceptionOrNull())
        }

        assertTrue(refreshStarted.await(5, TimeUnit.SECONDS))
        api.logout()
        assertNull(storage.loadSession())

        allowRefreshResponse.countDown()
        worker.join(5_000L)
        assertTrue(!worker.isAlive)
        assertNull(storage.loadSession())
        assertTrue(failure.get() is AccountNotSignedInException)
        assertEquals(setOf("ref_old", "ref_refreshed"), revokedRefreshTokens.toSet())
    }

    @Test
    fun `completes full E2EE device pairing handshake and finalizes with initiatorShareUnavailable`() = runBlocking {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_pair",
                refreshToken = "ref_pair",
                user = AccountUser(id = "usr_1", displayName = "Dana"),
            ),
        )

        val requestId = "pair_req_e2e_01"
        val fromDeviceId = storage.getOrCreateMobileDeviceId()
        val toDeviceId = "desk_mac_target"
        val responderKeys = DevicePairCrypto.generateEphemeralKeyPair()

        // Use a custom dispatcher so the mock server dynamically reads the Android initiator's
        // freshly generated ephemeral public key, derives the real ECDH+HKDF session key, and
        // encrypts the PairPeerSharePayload just like desktop `AccountDevicePairingService`!
        val expectedPayload = PairPeerSharePayload(
            v = 1,
            origin = "https://app.chost.dev",
            token = "LiveDecryptedRelayE2EEKey1234567890",
            name = "MacBook Air M3",
            relayV2 = PairPeerRelayV2(
                relayUrl = "https://ws.chost.dev",
                hostId = "mnbvcxzlkjhgfdsapoiuytrewq",
                trustDomain = "official",
            ),
        )
        var capturedInitiatorPubKey: String? = null
        var expectedSas: String? = null
        var pollCount = 0
        var finalizeBody: String? = null

        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
                return when {
                    request.method == "POST" && request.path == "/v1/devices/pair-requests" -> {
                        val json = AccountJson.parseToJsonElement(request.body.readUtf8()) as JsonObject
                        assertEquals(fromDeviceId, json["fromDeviceId"]?.jsonPrimitive?.content)
                        assertEquals("android", json["fromPlatform"]?.jsonPrimitive?.content)
                        assertEquals(toDeviceId, json["toDeviceId"]?.jsonPrimitive?.content)
                        capturedInitiatorPubKey = json["initiatorPubKey"]?.jsonPrimitive?.content
                        MockResponse().setBody(
                            """{"request":{"id":"$requestId","status":"pending","expiresAt":${System.currentTimeMillis() + 120_000}}}""",
                        )
                    }
                    request.method == "GET" && request.path == "/v1/devices/pair-requests/$requestId" -> {
                        pollCount += 1
                        when (pollCount) {
                            1 -> MockResponse().setBody(
                                """{"request":{"id":"$requestId","status":"pending"}}""",
                            )
                            2 -> MockResponse().setBody(
                                """{"request":{"id":"$requestId","status":"verifying","responderPubKey":"${responderKeys.publicKeyBase64Url}"}}""",
                            )
                            else -> {
                                val derived = DevicePairCrypto.deriveSessionKeys(
                                    ownPrivateKey = responderKeys.privateKey,
                                    peerPublicKeyBase64Url = capturedInitiatorPubKey!!,
                                    requestId = requestId,
                                    fromDeviceId = fromDeviceId,
                                    toDeviceId = toDeviceId,
                                )
                                expectedSas = derived.sasCode
                                val ciphertext = DevicePairCrypto.encryptPeerShareEnvelope(
                                    key = derived.keyBtoA,
                                    payload = expectedPayload,
                                    requestId = requestId,
                                    fromDeviceId = fromDeviceId,
                                    toDeviceId = toDeviceId,
                                    direction = "b2a",
                                )
                                derived.clear()
                                MockResponse().setBody(
                                    """{"request":{"id":"$requestId","status":"approved","responderPubKey":"${responderKeys.publicKeyBase64Url}","responderCiphertext":"$ciphertext"}}""",
                                )
                            }
                        }
                    }
                    request.method == "POST" && request.path == "/v1/devices/pair-requests/$requestId/finalize" -> {
                        finalizeBody = request.body.readUtf8()
                        MockResponse().setBody("""{"ok":true}""")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val observedProgress = mutableListOf<PairProgress>()
        val pairer = AccountDevicePairer(api = api)
        val completed = pairer.pairWithDevice(
            targetDeviceId = toDeviceId,
            fromName = "Pixel 9",
            pollIntervalMs = 10L,
            timeoutMs = 5_000L,
            onProgress = { observedProgress.add(it) },
        )

        assertEquals(requestId, completed.requestId)
        assertEquals(expectedSas, completed.sasCode)
        assertEquals(expectedPayload, completed.payload)
        assertTrue(observedProgress.any { it is PairProgress.Verifying && it.sasCode == expectedSas })

        assertNotNull(finalizeBody)
        val finalizeJson = AccountJson.parseToJsonElement(finalizeBody!!) as JsonObject
        assertEquals(fromDeviceId, finalizeJson["deviceId"]?.jsonPrimitive?.content)
        assertEquals("true", finalizeJson["initiatorShareUnavailable"]?.jsonPrimitive?.content)
    }

    @Test
    fun `sends reject best-effort when E2EE pairing coroutine is cancelled`() = runBlocking {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_cancel",
                refreshToken = "ref_cancel",
                user = AccountUser(id = "usr_1", displayName = "Eve"),
            ),
        )

        val requestId = "pair_req_cancel_01"
        var rejectedBody: String? = null
        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse = when {
                request.method == "POST" && request.path == "/v1/devices/pair-requests" ->
                    MockResponse().setBody("""{"request":{"id":"$requestId","status":"pending"}}""")
                request.method == "GET" && request.path == "/v1/devices/pair-requests/$requestId" ->
                    MockResponse().setBody("""{"request":{"id":"$requestId","status":"pending"}}""")
                request.method == "POST" && request.path == "/v1/devices/pair-requests/$requestId/reject" -> {
                    rejectedBody = request.body.readUtf8()
                    MockResponse().setBody("""{"ok":true}""")
                }
                else -> MockResponse().setResponseCode(404)
            }
        }

        val pairer = AccountDevicePairer(api = api)
        val job = launch {
            pairer.pairWithDevice(
                targetDeviceId = "desk_mac_01",
                fromName = "Pixel 9",
                pollIntervalMs = 50L,
                timeoutMs = 5_000L,
            )
        }
        // Let pair request creation + first poll happen, then cancel.
        delay(80L)
        job.cancel(CancellationException("User cancelled"))
        job.join()

        assertNotNull(rejectedBody)
        val rejectJson = AccountJson.parseToJsonElement(rejectedBody!!) as JsonObject
        assertEquals(storage.getOrCreateMobileDeviceId(), rejectJson["deviceId"]?.jsonPrimitive?.content)
    }

    @Test
    fun `merges live Relay v2 online hosts and completes 1-RTT E2EE pairing without account-worker pairing calls`() = runBlocking {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_live",
                refreshToken = "ref_live",
                relayToken = "relay_jwt_live",
                user = AccountUser(id = "usr_1", displayName = "Ada"),
            ),
        )

        val desktopKeyPair = DevicePairCrypto.generateEphemeralKeyPair()
        val seenPaths = CopyOnWriteArrayList<String>()

        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                seenPaths.add(path)
                return when {
                    request.method == "GET" && path == "/v1/devices" -> MockResponse().setBody(
                        """
                        {
                          "devices": [
                            {
                              "deviceId": "desk_mac_live",
                              "name": "Stale Mac",
                              "platform": "darwin",
                              "relayHostId": "abcdefghijklmnopqrstuvwx23",
                              "shareable": true,
                              "shareFingerprint": "old_fp",
                              "reachability": "global",
                              "online": false,
                              "lastSeenAt": 1760000000000
                            }
                          ]
                        }
                        """.trimIndent(),
                    )
                    request.method == "GET" && path == "/v2/account/hosts" -> {
                        assertEquals("Bearer relay_jwt_live", request.getHeader("Authorization"))
                        MockResponse().setBody(
                            """
                            {
                              "hosts": [
                                {
                                  "hostId": "abcdefghijklmnopqrstuvwx23",
                                  "deviceId": "desk_mac_live",
                                  "name": "Studio Mac",
                                  "platform": "darwin",
                                  "appVersion": "0.58.0",
                                  "primaryRelayUrl": "${server.url("/").toString().trimEnd('/')}",
                                  "shareFingerprint": "live_fp_1234",
                                  "shareable": true,
                                  "supportsAccountPair": true,
                                  "online": true,
                                  "connectedAt": 1766700000000
                                }
                              ]
                            }
                            """.trimIndent(),
                        )
                    }
                    request.method == "POST" && path == "/v2/account/pair/abcdefghijklmnopqrstuvwx23" -> {
                        assertEquals("Bearer relay_jwt_live", request.getHeader("Authorization"))
                        val bodyJson = AccountJson.parseToJsonElement(request.body.readUtf8()) as JsonObject
                        val reqId = bodyJson["requestId"]?.jsonPrimitive?.content.orEmpty()
                        val fromDeviceId = bodyJson["fromDeviceId"]?.jsonPrimitive?.content.orEmpty()
                        val fromPubKey = bodyJson["fromPublicKey"]?.jsonPrimitive?.content.orEmpty()
                        val derived = DevicePairCrypto.deriveSessionKeys(
                            ownPrivateKey = desktopKeyPair.privateKey,
                            peerPublicKeyBase64Url = fromPubKey,
                            requestId = reqId,
                            fromDeviceId = fromDeviceId,
                            toDeviceId = "desk_mac_live",
                        )
                        val sharePayload = PairPeerSharePayload(
                            v = 1,
                            origin = "https://app.chost.dev",
                            token = "relay_1rtt_android_secret_token",
                            name = "Studio Mac",
                            relayV2 = PairPeerRelayV2(
                                relayUrl = "https://ws.chost.dev",
                                hostId = "abcdefghijklmnopqrstuvwx23",
                                trustDomain = "official",
                            ),
                        )
                        val ciphertext = DevicePairCrypto.encryptPeerShareEnvelope(
                            key = derived.keyBtoA,
                            payload = sharePayload,
                            requestId = reqId,
                            fromDeviceId = fromDeviceId,
                            toDeviceId = "desk_mac_live",
                            direction = "b2a",
                        )
                        derived.clear()
                        MockResponse().setBody(
                            """
                            {
                              "ok": true,
                              "toDeviceId": "desk_mac_live",
                              "toPublicKey": "${desktopKeyPair.publicKeyBase64Url}",
                              "bToACiphertext": "$ciphertext"
                            }
                            """.trimIndent(),
                        )
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val relayApi = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
            allowInsecureRelayHttpForTesting = true,
        )
        val devices = relayApi.listDevices()
        assertEquals(1, devices.size)
        assertTrue(devices[0].online)
        assertEquals("Studio Mac", devices[0].name)
        assertTrue(devices[0].supportsAccountPair)

        val pairer = AccountDevicePairer(api = relayApi)
        val completed = pairer.pairWithDevice(
            targetDeviceId = devices[0].deviceId,
            fromName = "Pixel 9",
            targetRelayHostId = devices[0].relayHostId,
            targetRelayUrl = devices[0].relayUrl,
            supportsRelayAccountPair = devices[0].supportsAccountPair,
        )
        assertEquals("relay_1rtt_android_secret_token", completed.payload.token)
        assertTrue(seenPaths.none { it.startsWith("/v1/devices/pair-requests") })
    }

    @Test
    fun `rejects plaintext http relay URLs without sending relayToken and auto-fetches missing relayToken`() {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_legacy",
                refreshToken = "ref_legacy",
                relayToken = null,
                user = AccountUser(id = "usr_1", displayName = "Ada"),
            ),
        )
        val seenPaths = CopyOnWriteArrayList<String>()
        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                seenPaths.add(path)
                return when {
                    request.method == "POST" && path == "/v1/relay-token" ->
                        MockResponse().setBody("""{"relayToken":"fetched_android_relay_jwt"}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        // Default client must refuse plaintext http:// relay URLs (both public and loopback/LAN).
        assertNull(api.fetchRelayOnlineHosts())
        val pairBlocked = api.sendRelayPairRequest(
            relayBaseUrlOverride = "http://relay.example.com",
            hostId = "abcdefghijklmnopqrstuvwx23",
            requestId = "rpair_http_block",
            fromDeviceId = storage.getOrCreateMobileDeviceId(),
            fromName = "Pixel 9",
            initiatorPubKey = "pub",
        )
        assertEquals(RelayPairAttemptResult.Unavailable, pairBlocked)
        assertTrue(seenPaths.isEmpty())

        // With allowed local HTTP test flag, missing relayToken on legacy session is auto-fetched.
        val testRelayApi = AccountApiClient(
            storage = storage,
            baseUrl = server.url("/").toString().trimEnd('/'),
            relayBaseUrl = server.url("/").toString().trimEnd('/'),
            httpClient = OkHttpClient.Builder().build(),
            allowInsecureRelayHttpForTesting = true,
        )
        testRelayApi.fetchRelayOnlineHosts()
        assertEquals("fetched_android_relay_jwt", storage.loadSession()?.relayToken)
        assertTrue(seenPaths.contains("/v1/relay-token"))
    }
}
