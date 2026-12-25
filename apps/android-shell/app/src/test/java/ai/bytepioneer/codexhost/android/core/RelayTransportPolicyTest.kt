package ai.bytepioneer.codexhost.android.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayTransportPolicyTest {
    private val officialEntry = Origin.parse("https://app.chost.dev")!!
    private val officialRelay = Origin.parse("https://ws.chost.dev")!!
    private val selfHostedEntry = Origin.parse("https://relay.example")!!
    private val pinnedSelfRelay = Origin.parse("https://203.0.113.10:18443")!!
    private val validPinA = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    private val validPinB = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"

    private fun RelayTransportPolicy.ingestOfficialNodesJson(bodyText: String): Boolean =
        ingestOfficialNodesJson(bodyText, beginCatalogRequest())

    @Test fun `exposes bridge only for relay v2 sessions or official entry`() {
        assertTrue(RelayTransportPolicy.shouldExposeBridge(officialEntry, isRelayV2 = false))
        assertTrue(RelayTransportPolicy.shouldExposeBridge(officialEntry, isRelayV2 = true))
        assertTrue(RelayTransportPolicy.shouldExposeBridge(selfHostedEntry, isRelayV2 = true))
        assertFalse(RelayTransportPolicy.shouldExposeBridge(selfHostedEntry, isRelayV2 = false))
        assertFalse(RelayTransportPolicy.shouldExposeBridge(Origin.parse("http://192.168.1.5:4400")!!, isRelayV2 = false))
    }

    @Test fun `allows official nodes catalog unpinned only from official entry`() {
        val officialPolicy = RelayTransportPolicy(officialEntry, officialRelay, null)
        val authorized = officialPolicy.authorizeFetchJson("https://app.chost.dev/v2/nodes.json?t=1")
        assertNotNull(authorized)
        assertTrue(authorized!!.isOfficialNodesCatalog)
        assertNull(authorized.pin)

        // Pin must not be accepted on the official catalog endpoint.
        assertNull(officialPolicy.authorizeFetchJson("https://app.chost.dev/v2/nodes.json", rawPin = validPinA))

        // Self-hosted sessions must never query the official catalog.
        val selfPolicy = RelayTransportPolicy(selfHostedEntry, pinnedSelfRelay, validPinA)
        assertNull(selfPolicy.authorizeFetchJson("https://app.chost.dev/v2/nodes.json"))
        assertFalse(selfPolicy.ingestOfficialNodesJson("""{"nodes":[{"url":"https://sg1.n.chost.dev"}]}"""))
    }

    @Test fun `enforces strict https scheme allowed paths and blocks path traversal`() {
        val policy = RelayTransportPolicy(officialEntry, officialRelay, null)

        assertNotNull(policy.authorizeFetchJson("https://ws.chost.dev/v2/info"))
        assertNotNull(policy.authorizeFetchJson("https://ws.chost.dev/healthz?probe=1"))
        assertNotNull(policy.authorizeFetchJson("https://ws.chost.dev/v2/nodes.json"))

        listOf(
            "http://ws.chost.dev/v2/info",
            "wss://ws.chost.dev/v2/info",
            "https://ws.chost.dev/",
            "https://ws.chost.dev/api/auth/login",
            "https://ws.chost.dev/v2/info/extra",
            "https://ws.chost.dev/v2/../v2/info",
            "https://ws.chost.dev/v2/info/..",
            "https://ws.chost.dev/./healthz",
            "https://ws.chost.dev/%2e%2e/healthz",
            "https://ws.chost.dev/v2%2finfo",
            "https://ws.chost.dev//healthz",
            "https://ws.chost.dev/healthz#frag",
            "https://user@ws.chost.dev/healthz",
        ).forEach { badUrl ->
            assertNull("Expected rejection for $badUrl", policy.authorizeFetchJson(badUrl))
        }
    }

    @Test fun `rejects hostnames with underscores in requests and catalog nodes without throwing`() {
        val policy = RelayTransportPolicy(officialEntry, officialRelay, null)

        assertNull(policy.authorizeFetchJson("https://bad_host.example/v2/info"))
        assertNull(policy.authorizeOpenWebSocket("wss://bad_host.example/v2/ws"))
        assertNull(RelayTransportPolicy.parseOfficialDomainNodeOrigin("https://bad_host.example"))
        assertNull(RelayTransportPolicy.parseOfficialPinnedIpOrigin("https://bad_host.example:18443"))
    }

    @Test fun `ingests valid official domain nodes and pinned public ip high-port nodes only`() {
        val policy = RelayTransportPolicy(officialEntry, officialRelay, null)
        val payload = """
            {
              "version": 1,
              "nodes": [
                { "id": "sg1", "url": "https://sg1.n.chost.dev" },
                { "id": "jp1", "url": "https://jp1.n.chost.dev:8443/" },
                { "id": "bad-http", "url": "http://insecure.n.chost.dev" },
                { "id": "bad-ip", "url": "https://203.0.113.10:18443" },
                { "id": "bad-ipv6", "url": "https://[2606:4700:4700::1111]:18443" },
                { "id": "bad-local", "url": "https://localhost" },
                { "id": "bad-mdns", "url": "https://nas.local" },
                { "id": "bad-single", "url": "https://intranet" }
              ],
              "pinnedNodes": [
                { "id": "cn-v4", "url": "https://203.0.113.20:18443", "pin": "$validPinA" },
                { "id": "cn-cgnat-low", "url": "https://100.63.255.255:1024", "pin": "$validPinA" },
                { "id": "cn-cgnat-high", "url": "https://100.128.0.1:65535", "pin": "$validPinA" },
                { "id": "cn-v6", "url": "https://[2606:4700:4700::1111]:28443", "pin": "$validPinB" },
                { "id": "bad-domain", "url": "https://spoof.example:18443", "pin": "$validPinA" },
                { "id": "bad-nip", "url": "https://203.0.113.20.nip.io:18443", "pin": "$validPinA" },
                { "id": "bad-port-443", "url": "https://203.0.113.21:443", "pin": "$validPinA" },
                { "id": "bad-port-implicit", "url": "https://203.0.113.22", "pin": "$validPinA" },
                { "id": "bad-port-80", "url": "https://203.0.113.23:80", "pin": "$validPinA" },
                { "id": "bad-port-low", "url": "https://203.0.113.24:1023", "pin": "$validPinA" },
                { "id": "bad-loopback", "url": "https://127.0.0.1:18443", "pin": "$validPinA" },
                { "id": "bad-rfc1918-10", "url": "https://10.0.0.1:18443", "pin": "$validPinA" },
                { "id": "bad-rfc1918-172", "url": "https://172.16.0.1:18443", "pin": "$validPinA" },
                { "id": "bad-rfc1918-192", "url": "https://192.168.1.1:18443", "pin": "$validPinA" },
                { "id": "bad-linklocal", "url": "https://169.254.169.254:18443", "pin": "$validPinA" },
                { "id": "bad-cgnat-start", "url": "https://100.64.0.1:18443", "pin": "$validPinA" },
                { "id": "bad-cgnat-end", "url": "https://100.127.255.254:18443", "pin": "$validPinA" },
                { "id": "bad-unspec", "url": "https://0.0.0.0:18443", "pin": "$validPinA" },
                { "id": "bad-multicast", "url": "https://224.0.0.1:18443", "pin": "$validPinA" },
                { "id": "bad-broadcast", "url": "https://255.255.255.255:18443", "pin": "$validPinA" },
                { "id": "bad-octal", "url": "https://0177.0.0.1:18443", "pin": "$validPinA" },
                { "id": "bad-v6-loopback", "url": "https://[::1]:18443", "pin": "$validPinA" },
                { "id": "bad-v6-unspec", "url": "https://[::]:18443", "pin": "$validPinA" },
                { "id": "bad-v6-linklocal", "url": "https://[fe80::1]:18443", "pin": "$validPinA" },
                { "id": "bad-v6-ula", "url": "https://[fd12:3456::1]:18443", "pin": "$validPinA" },
                { "id": "bad-v6-multicast", "url": "https://[ff02::1]:18443", "pin": "$validPinA" },
                { "id": "bad-v6-mapped", "url": "https://[::ffff:127.0.0.1]:18443", "pin": "$validPinA" },
                { "id": "bad-pin", "url": "https://203.0.113.25:18443", "pin": "short" }
              ]
            }
        """.trimIndent()

        assertTrue(policy.ingestOfficialNodesJson(payload))

        assertEquals(
            setOf(
                Origin.parse("https://sg1.n.chost.dev")!!,
                Origin.parse("https://jp1.n.chost.dev:8443")!!,
            ),
            policy.currentOfficialNodes(),
        )
        assertEquals(
            setOf(
                PinnedRelayNode(Origin.parse("https://203.0.113.20:18443")!!, validPinA),
                PinnedRelayNode(Origin.parse("https://100.63.255.255:1024")!!, validPinA),
                PinnedRelayNode(Origin.parse("https://100.128.0.1:65535")!!, validPinA),
                PinnedRelayNode(Origin.parse("https://[2606:4700:4700::1111]:28443")!!, validPinB),
            ),
            policy.currentOfficialPinnedNodes(),
        )

        // Malformed payload does not wipe cached catalog.
        assertFalse(policy.ingestOfficialNodesJson("not-json"))
        assertEquals(2, policy.currentOfficialNodes().size)
        assertEquals(4, policy.currentOfficialPinnedNodes().size)
    }

    @Test fun `authorizes pinned and unpinned fetchJson and openWebSocket against paired relay and catalog`() {
        val policy = RelayTransportPolicy(officialEntry, pinnedSelfRelay, validPinA)
        assertTrue(
            policy.ingestOfficialNodesJson(
                """
                {
                  "nodes": [{ "url": "https://sg1.n.chost.dev" }],
                  "pinnedNodes": [{ "url": "https://203.0.113.99:24443", "pin": "$validPinB" }]
                }
                """.trimIndent(),
            ),
        )

        // Paired pinned relay requires exact (origin, pin) and denies unpinned access.
        assertNotNull(policy.authorizeFetchJson("https://203.0.113.10:18443/v2/info", rawPin = validPinA))
        assertNull(policy.authorizeFetchJson("https://203.0.113.10:18443/v2/info", rawPin = validPinB))
        assertNull(policy.authorizeFetchJson("https://203.0.113.10:18443/v2/info", rawPin = null))
        assertNull(policy.authorizeFetchJson("https://203.0.113.10:18444/v2/info", rawPin = validPinA))
        assertNotNull(policy.authorizeOpenWebSocket("wss://203.0.113.10:18443/v2/connect/abcdef", rawPin = validPinA))
        assertNull(policy.authorizeOpenWebSocket("wss://203.0.113.10:18443/v2/connect/abcdef", rawPin = null))

        // Official catalog pinned node requires exact (origin, pin) and does not authorize unpinned access.
        assertNotNull(policy.authorizeFetchJson("https://203.0.113.99:24443/healthz", rawPin = validPinB))
        assertNull(policy.authorizeFetchJson("https://203.0.113.99:24443/healthz", rawPin = validPinA))
        assertNull(policy.authorizeFetchJson("https://203.0.113.99:24443/healthz", rawPin = null))

        // Official catalog domain node authorizes unpinned access only.
        assertNotNull(policy.authorizeFetchJson("https://sg1.n.chost.dev/v2/info"))
        assertNull(policy.authorizeFetchJson("https://sg1.n.chost.dev/v2/info", rawPin = validPinA))

        // WebSocket: wss only, exact origin/pin matching, valid subprotocols.
        val wsPinned = policy.authorizeOpenWebSocket(
            rawUrl = "wss://203.0.113.99:24443/v2/connect/abcdef123456",
            rawPin = validPinB,
            rawProtocols = listOf("codexhost-v2"),
        )
        assertNotNull(wsPinned)
        assertEquals("https://203.0.113.99:24443/v2/connect/abcdef123456", wsPinned!!.httpUrl.toString())
        assertEquals(listOf("codexhost-v2"), wsPinned.protocols)

        assertNotNull(policy.authorizeOpenWebSocket("wss://sg1.n.chost.dev/v2/connect/abcdef123456"))
        assertNull(policy.authorizeOpenWebSocket("ws://sg1.n.chost.dev/v2/connect/abcdef123456"))
        assertNull(policy.authorizeOpenWebSocket("https://sg1.n.chost.dev/v2/connect/abcdef123456"))
        assertNull(policy.authorizeOpenWebSocket("wss://evil.example/v2/connect/abcdef123456"))
        assertNull(policy.authorizeOpenWebSocket("wss://203.0.113.99:24443/v2/connect/abcdef123456", rawPin = validPinA))
        assertNull(policy.authorizeOpenWebSocket("wss://sg1.n.chost.dev/v2/../connect/x"))
        assertNull(policy.authorizeOpenWebSocket("wss://sg1.n.chost.dev/v2/connect/x", rawProtocols = listOf("bad\r\nheader")))
    }

    @Test fun `ignores catalog responses from previous sessions and superseded requests`() {
        val policy = RelayTransportPolicy(officialEntry, officialRelay, null)
        val previous = policy.beginCatalogRequest()
        policy.startSession()
        val empty = """{"nodes":[]}"""
        assertFalse(policy.ingestOfficialNodesJson(empty, previous))

        val older = policy.beginCatalogRequest()
        val newer = policy.beginCatalogRequest()
        val catalog = """{"nodes":[{"url":"https://sg1.n.chost.dev"}]}"""
        assertTrue(policy.ingestOfficialNodesJson(catalog, newer))
        assertFalse(policy.ingestOfficialNodesJson(empty, older))
        assertNotNull(policy.authorizeFetchJson("https://sg1.n.chost.dev/v2/info"))
    }

    @Test fun `paired pin takes precedence over unpinned official nodes`() {
        val policy = RelayTransportPolicy(officialEntry, officialRelay, validPinA)
        assertTrue(policy.ingestOfficialNodesJson("""{"nodes":[{"url":"https://ws.chost.dev"}]}"""))

        for (pin in listOf(null, validPinB)) {
            assertNull(policy.authorizeFetchJson("https://ws.chost.dev/v2/info", pin))
            assertNull(policy.authorizeOpenWebSocket("wss://ws.chost.dev/v2/connect", pin))
        }
        assertNotNull(policy.authorizeFetchJson("https://ws.chost.dev/v2/info", validPinA))
        assertNotNull(policy.authorizeOpenWebSocket("wss://ws.chost.dev/v2/connect", validPinA))
    }

    @Test fun `filters fetch headers to safe whitelist and clamps timeout`() {
        val filtered = RelayTransportPolicy.filterFetchHeaders(
            mapOf(
                "Accept" to "application/json",
                "If-None-Match" to "\"etag-1\"",
                "Cache-Control" to "no-cache,\tno-store",
                "Accept-Language" to "中文",
                "Authorization" to "Bearer secret",
                "Cookie" to "codexhost_token=abc",
                "Origin" to "https://evil.example",
                "X-Evil" to "1",
                "Pragma" to "bad\r\ninjected",
            ),
        )
        assertEquals(
            mapOf(
                "accept" to "application/json",
                "if-none-match" to "\"etag-1\"",
                "cache-control" to "no-cache,\tno-store",
            ),
            filtered,
        )

        assertEquals(RelayTransportPolicy.DEFAULT_FETCH_TIMEOUT_MS, RelayTransportPolicy.clampTimeoutMs(null))
        assertEquals(RelayTransportPolicy.MIN_FETCH_TIMEOUT_MS, RelayTransportPolicy.clampTimeoutMs(50L))
        assertEquals(RelayTransportPolicy.MAX_FETCH_TIMEOUT_MS, RelayTransportPolicy.clampTimeoutMs(120_000L))
        assertEquals(5_000L, RelayTransportPolicy.clampTimeoutMs(5_000L))
    }

    @Test fun `parses bridge commands and encodes event payloads safely`() {
        assertEquals(RelayBridgeCommand.Init, RelayTransportPolicy.parseCommand("""{"type":"init"}"""))

        val fetchCmd = RelayTransportPolicy.parseCommand(
            """{"type":"fetchJson","requestId":"f_1","url":"https://app.chost.dev/v2/nodes.json","timeoutMs":4500,"headers":{"Accept":"application/json","Ignored":123}}""",
        ) as RelayBridgeCommand.FetchJson
        assertEquals("f_1", fetchCmd.requestId)
        assertEquals("https://app.chost.dev/v2/nodes.json", fetchCmd.url)
        assertNull(fetchCmd.pin)
        assertEquals(4500L, fetchCmd.timeoutMs)
        assertEquals(mapOf("Accept" to "application/json"), fetchCmd.headers)

        val wsCmd = RelayTransportPolicy.parseCommand(
            """{"type":"wsOpen","id":"ws_1","url":"wss://ws.chost.dev/v2/connect/abc","pin":null,"protocols":["v2"]}""",
        ) as RelayBridgeCommand.WsOpen
        assertEquals("ws_1", wsCmd.id)
        assertNull(wsCmd.pin)
        assertEquals(listOf("v2"), wsCmd.protocols)

        assertNull(RelayTransportPolicy.parseCommand("""{"type":"wsOpen","id":"ws_1","url":"wss://ws.chost.dev","protocols":[123]}"""))
        assertNull(RelayTransportPolicy.parseCommand("""{"type":"unknown"}"""))
        assertNull(RelayTransportPolicy.parseCommand("not-json"))

        val closePayload = Json.parseToJsonElement(
            RelayTransportPolicy.encodeWsClose("ws_1", 1008, "policy_violation", wasClean = false),
        ) as JsonObject
        assertEquals(JsonPrimitive("wsEvent"), closePayload["type"])
        assertEquals(JsonPrimitive("close"), closePayload["event"])
        assertEquals(JsonPrimitive(1008), closePayload["code"])
        assertEquals(JsonPrimitive("policy_violation"), closePayload["reason"])
        assertEquals(JsonPrimitive(false), closePayload["wasClean"])
    }

    @Test fun `normalizes websocket close code and utf8-truncates reason within rfc6455 limit`() {
        assertEquals(1000, RelayTransportPolicy.normalizeCloseCode(null))
        assertEquals(1000, RelayTransportPolicy.normalizeCloseCode(1006))
        assertEquals(3000, RelayTransportPolicy.normalizeCloseCode(3000))
        assertEquals(4999, RelayTransportPolicy.normalizeCloseCode(4999))
        assertEquals(1000, RelayTransportPolicy.normalizeCloseCode(5000))

        val multibyte = "中".repeat(60) // 180 UTF-8 bytes
        val truncated = RelayTransportPolicy.truncateCloseReason(multibyte)
        assertTrue(truncated.toByteArray(Charsets.UTF_8).size <= 123)
        assertEquals("中".repeat(41), truncated)
    }

    @Test fun `bridge scripts guard main frame and expose exact frozen global names`() {
        val relayScript = NativeBridgeScript.RELAY_TRANSPORT_SCRIPT
        assertTrue(relayScript.contains("if (window.top !== window) return;"))
        assertTrue(relayScript.contains("__codexhostNativeRelayTransport"))
        assertTrue(relayScript.contains("version: 1"))
        assertTrue(relayScript.contains("supportsPinnedIp: true"))
        assertTrue(relayScript.contains("fetchJson"))
        assertTrue(relayScript.contains("openWebSocket"))
        assertTrue(relayScript.contains("subscribeWebSocket"))
        assertTrue(relayScript.contains("sendWebSocketText"))
        assertTrue(relayScript.contains("sendWebSocketBinary"))
        assertTrue(relayScript.contains("closeWebSocket"))

        val mobileScript = NativeBridgeScript.MOBILE_SHIM_SCRIPT
        assertTrue(mobileScript.contains("if (window.top !== window) return;"))
        assertTrue(mobileScript.contains("__codexhostMobileHostSwitcher"))
        assertTrue(mobileScript.contains("__codexhostMobileHaptics"))
        assertTrue(mobileScript.contains("version: 1"))
        assertTrue(mobileScript.contains("impact"))
        assertTrue(mobileScript.contains("selection"))
        assertTrue(mobileScript.contains("notification"))
    }

    @Test fun `pinned relay websocket shim script scopes strictly to pinned wss v2 endpoints including reverse proxy base paths`() {
        val rootShim = NativeBridgeScript.pinnedRelayWebSocketShimScript(pinnedSelfRelay.address, validPinA)
        assertTrue(rootShim.contains("if (window.top !== window) return;"))
        assertTrue(rootShim.contains("var EXPECTED_HOST = \"203.0.113.10:18443\";"))
        assertTrue(rootShim.contains("var EXPECTED_BASE_PATH = \"\";"))
        assertTrue(rootShim.contains("var EXPECTED_PIN = \"$validPinA\";"))
        assertTrue(rootShim.contains("parsed.protocol !== \"wss:\""))
        assertTrue(rootShim.contains("parsed.host.toLowerCase() !== EXPECTED_HOST"))
        assertTrue(rootShim.contains("parsed.pathname.indexOf(EXPECTED_BASE_PATH + \"/v2/\") !== 0"))
        assertTrue(rootShim.contains("bridge.openWebSocket"))
        assertTrue(rootShim.contains("bridge.subscribeWebSocket"))
        assertTrue(rootShim.contains("bridge.sendWebSocketText"))
        assertTrue(rootShim.contains("bridge.sendWebSocketBinary"))
        assertTrue(rootShim.contains("bridge.closeWebSocket"))
        assertTrue(rootShim.contains("new NativeWebSocket(url"))
        assertTrue(rootShim.contains("\"arraybuffer\""))
        assertTrue(rootShim.contains("\"blob\""))

        // Reverse-proxy base path strips trailing slashes and strips implicit :443.
        val subpathShim = NativeBridgeScript.pinnedRelayWebSocketShimScript("https://203.0.113.10:443/relay/", validPinA)
        assertTrue(subpathShim.contains("var EXPECTED_HOST = \"203.0.113.10\";"))
        assertTrue(subpathShim.contains("var EXPECTED_BASE_PATH = \"/relay\";"))

        // Explicit port + nested subpath + IPv6 host normalization.
        val ipv6Shim = NativeBridgeScript.pinnedRelayWebSocketShimScript(
            "https://[2001:0DB8::1]:18443/proxy/relay/",
            validPinB,
        )
        assertTrue(ipv6Shim.contains("var EXPECTED_HOST = \"[2001:db8::1]:18443\";"))
        assertTrue(ipv6Shim.contains("var EXPECTED_BASE_PATH = \"/proxy/relay\";"))

        val ipv6DefaultPortShim = NativeBridgeScript.pinnedRelayWebSocketShimScript(
            "https://[2001:0DB8::1]:443/",
            validPinB,
        )
        assertTrue(ipv6DefaultPortShim.contains("var EXPECTED_HOST = \"[2001:db8::1]\";"))
        assertTrue(ipv6DefaultPortShim.contains("var EXPECTED_BASE_PATH = \"\";"))

        // Official origins, cleartext HTTP, query/fragment/userinfo, and invalid pins must be rejected.
        listOf(
            officialRelay.address to validPinA,
            "https://hk1.n.chost.dev" to validPinA,
            "http://203.0.113.10:18443" to validPinA,
            "https://203.0.113.10:18443/relay?a=1" to validPinA,
            "https://203.0.113.10:18443/relay#frag" to validPinA,
            "https://user@203.0.113.10:18443/relay" to validPinA,
            pinnedSelfRelay.address to "bad-pin",
        ).forEach { (url, pin) ->
            assertTrue(
                "Expected rejection for $url",
                runCatching { NativeBridgeScript.pinnedRelayWebSocketShimScript(url, pin) }.isFailure,
            )
        }
    }

    @Test fun `persists and restores validated official catalog with 7-day ttl while keeping self-hosted isolated`() {
        val officialEntry = Origin.parse("https://app.chost.dev")!!
        val officialRelay = Origin.parse("https://ws.chost.dev")!!
        val validPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
        var stored: CachedOfficialCatalog? = null
        val store = object : OfficialCatalogStore {
            override fun load(): CachedOfficialCatalog? = stored
            override fun save(bodyText: String, savedAtMillis: Long) {
                stored = CachedOfficialCatalog(bodyText, savedAtMillis)
            }
        }
        var clockMs = 1_700_000_000_000L
        val catalogJson = """
            {
              "nodes": [
                {"id": "hk-1", "url": "https://hk-1.n.chost.dev", "tier": "official", "healthy": true}
              ],
              "pinnedNodes": [
                {"id": "cn-1", "url": "https://8.8.8.10:28443", "pin": "$validPin", "tier": "official", "healthy": true},
                {"id": "bad-lan", "url": "https://192.168.1.5:28443", "pin": "$validPin", "tier": "official", "healthy": true}
              ]
            }
        """.trimIndent()

        val initialPolicy = RelayTransportPolicy(
            entryOrigin = officialEntry,
            pairedRelayOrigin = officialRelay,
            pairedRelayPin = null,
            catalogStore = store,
            nowMillis = { clockMs },
        )
        initialPolicy.startSession()
        val req = initialPolicy.beginCatalogRequest()
        assertTrue(initialPolicy.ingestOfficialNodesJson(catalogJson, req))
        assertNotNull(stored)

        // Cold start within 7-day TTL restores authorized official nodes & valid public pinned IP nodes.
        clockMs += RelayTransportPolicy.CATALOG_CACHE_TTL_MS - 60_000L
        val restoredPolicy = RelayTransportPolicy(
            entryOrigin = officialEntry,
            pairedRelayOrigin = officialRelay,
            pairedRelayPin = null,
            catalogStore = store,
            nowMillis = { clockMs },
        )
        assertNotNull(restoredPolicy.authorizeOpenWebSocket("wss://hk-1.n.chost.dev/v2/connect/host1"))
        assertNotNull(restoredPolicy.authorizeOpenWebSocket("wss://8.8.8.10:28443/v2/connect/host1", validPin))
        assertNull(restoredPolicy.authorizeOpenWebSocket("wss://8.8.8.10:28443/v2/connect/host1", null))
        assertNull(restoredPolicy.authorizeOpenWebSocket("wss://192.168.1.5:28443/v2/connect/host1", validPin))

        // Self-hosted entry never inherits persisted official catalog entries.
        val selfEntry = Origin.parse("https://relay.example.com")!!
        val selfPolicy = RelayTransportPolicy(
            entryOrigin = selfEntry,
            pairedRelayOrigin = selfEntry,
            pairedRelayPin = null,
            catalogStore = store,
            nowMillis = { clockMs },
        )
        assertNull(selfPolicy.authorizeOpenWebSocket("wss://hk-1.n.chost.dev/v2/connect/host1"))

        // Expired catalog (> 7 days) is ignored on cold start.
        clockMs += 120_000L
        val expiredPolicy = RelayTransportPolicy(
            entryOrigin = officialEntry,
            pairedRelayOrigin = officialRelay,
            pairedRelayPin = null,
            catalogStore = store,
            nowMillis = { clockMs },
        )
        assertNull(expiredPolicy.authorizeOpenWebSocket("wss://hk-1.n.chost.dev/v2/connect/host1"))
        assertNull(expiredPolicy.authorizeOpenWebSocket("wss://8.8.8.10:28443/v2/connect/host1", validPin))
    }
}
