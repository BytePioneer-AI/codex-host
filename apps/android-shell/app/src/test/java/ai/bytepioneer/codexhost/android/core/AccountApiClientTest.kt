package ai.bytepioneer.codexhost.android.core

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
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
    fun `refreshes access token on 401 and parses directory connect entry fields without calling relay hosts`() {
        storage.saveSession(
            AccountSession(
                accessToken = "expired_access",
                refreshToken = "refresh_v1",
                user = AccountUser(id = "usr_1", displayName = "Bob"),
            ),
        )
        val hostPubKey = "o-8lZlcK3LawV-19FMck1mmtUpiNnVLsLEa6LeLwnmg"
        val relayPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"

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
        // Retried GET /v1/devices -> 200 with new public entry fields and cloud online=false (must be ignored!)
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "devices": [
                    {
                      "deviceId": "desk_mac_01",
                      "name": "Studio Mac",
                      "platform": "darwin",
                      "appVersion": "0.62.1",
                      "relayHostId": "hostid1234567890abcdefghij",
                      "relayUrl": "https://relay.selfhosted.example",
                      "relayPin": "$relayPin",
                      "directOrigin": "http://192.168.1.50:4400",
                      "hostPublicKey": "$hostPubKey",
                      "shareable": true,
                      "shareFingerprint": "fp1234567890abcd",
                      "reachability": "global",
                      "online": false,
                      "lastSeenAt": 1766600000000
                    }
                  ]
                }
                """.trimIndent(),
            ),
        )

        val devices = api.listDevices()
        assertEquals(1, devices.size)
        val dev = devices[0]
        assertEquals("desk_mac_01", dev.deviceId)
        assertEquals("macOS", dev.normalizedPlatform)
        assertEquals("https://relay.selfhosted.example", dev.relayUrl)
        assertEquals(relayPin, dev.relayPin)
        assertEquals("http://192.168.1.50:4400", dev.directOrigin)
        assertEquals(hostPubKey, dev.hostPublicKey)
        assertTrue(dev.hasRelayEntry)
        assertTrue(dev.hasDirectOriginEntry)
        assertTrue(dev.hasValidHostPublicKey)
        assertTrue(dev.isDirectConnectReady)

        val saved = storage.loadSession()
        assertNotNull(saved)
        assertEquals("fresh_access", saved?.accessToken)
        assertEquals("refresh_v2", saved?.refreshToken)
        assertEquals("Bob Updated", saved?.user?.displayName)

        // Exactly 3 requests total: GET /v1/devices (401), POST /v1/auth/refresh, GET /v1/devices (200)
        // ZERO /v2/account/hosts or /v1/relay-token requests!
        assertEquals(3, server.requestCount)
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
    fun `requests single-target connect-ticket with bearer token and client metadata`() {
        storage.saveSession(
            AccountSession(
                accessToken = "acc_ticket_tok",
                refreshToken = "ref_ticket_tok",
                user = AccountUser(id = "usr_1", displayName = "Alice"),
            ),
        )
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "ticket": "eyJ.ed25519.ticket",
                  "expiresAt": 1766600060000,
                  "targetDeviceId": "desk_target_01"
                }
                """.trimIndent(),
            ),
        )

        val res = api.requestConnectTicket(
            deviceId = "desk_target_01",
            clientName = "Google Pixel 9",
            clientPlatform = "android",
        )
        assertEquals("eyJ.ed25519.ticket", res.ticket)
        assertEquals(1766600060000L, res.expiresAt)
        assertEquals("desk_target_01", res.targetDeviceId)

        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/v1/devices/desk_target_01/connect-ticket", req.path)
        assertEquals("Bearer acc_ticket_tok", req.getHeader("Authorization"))
        val body = AccountJson.parseToJsonElement(req.body.readUtf8()) as JsonObject
        assertEquals("mob_android_test_001", body["clientDeviceId"]?.jsonPrimitive?.content)
        assertEquals("Google Pixel 9", body["clientName"]?.jsonPrimitive?.content)
        assertEquals("android", body["clientPlatform"]?.jsonPrimitive?.content)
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

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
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
}
