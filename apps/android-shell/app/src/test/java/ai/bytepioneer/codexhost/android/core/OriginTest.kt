package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginTest {
    private val selected = Origin.parse("https://desktop.example:4400")!!

    @Test fun `client certificate challenges must match the HTTPS relay host and port`() {
        val relay = Origin.parse("https://relay.example")!!
        assertTrue(relay.matchesClientCertRequest("RELAY.example", 443))
        assertFalse(relay.matchesClientCertRequest("relay.example", 8443))
        assertFalse(relay.matchesClientCertRequest("relay.example.invalid", 443))
        assertFalse(Origin.parse("http://relay.example:443")!!.matchesClientCertRequest("relay.example", 443))

        val ipv6 = Origin.parse("https://[2001:db8::1]:8443")!!
        assertTrue(ipv6.matchesClientCertRequest("2001:db8::1", 8443))
        assertTrue(ipv6.matchesClientCertRequest("[2001:db8::1]", 8443))
    }

    @Test fun `only subframes can navigate to a local blob preview or about srcdoc`() {
        val preview = "blob:${selected.address}/550e8400-e29b-41d4-a716-446655440000"
        assertTrue(selected.allowsWebNavigation(preview, isMainFrame = false))
        assertFalse(selected.allowsWebNavigation(preview, isMainFrame = true))
        assertFalse(selected.allowsWebNavigation("data:text/html,preview", isMainFrame = false))

        listOf("about:srcdoc", "ABOUT:SRCDOC").forEach { srcdoc ->
            assertTrue(srcdoc, selected.allowsWebNavigation(srcdoc, isMainFrame = false))
            assertFalse(srcdoc, selected.allowsWebNavigation(srcdoc, isMainFrame = true))
        }
    }

    @Test fun `allows local preview resources but not local documents`() {
        listOf(
            "data:image/png;base64,AA==",
            "blob:https://desktop.example:4400/550e8400-e29b-41d4-a716-446655440000",
            "about:srcdoc",
            "ABOUT:SRCDOC",
        ).forEach { url ->
            assertTrue(url, selected.allowsWebRequest(url, isMainFrame = false))
            assertFalse(url, selected.allowsWebRequest(url, isMainFrame = true))
        }

        val lan = Origin.parse("http://192.168.0.10:4400")!!
        assertTrue(lan.allowsWebRequest("blob:http://192.168.0.10:4400/id", isMainFrame = false))
    }

    @Test fun `blocks opaque and foreign preview origins`() {
        listOf(
            "blob:null/id", "blob:blob:https://desktop.example:4400/id",
            "blob:http://desktop.example:4400/id", "blob:https://desktop.example/id",
            "blob:https://other.example:4400/id", "blob:https://desktop.example:4400@other.example/id",
            "file:///preview.png", "content://provider/preview.png",
            "about:blank", "about:srcdoc?a=1", "about:srcdoc#h", "about:srcdoc/x",
        ).forEach { url ->
            assertFalse(url, selected.allowsWebRequest(url, isMainFrame = false))
            assertFalse(url, selected.allowsWebNavigation(url, isMainFrame = false))
            assertFalse(url, selected.allowsWebRequest(url, isMainFrame = true))
            assertFalse(url, selected.allowsWebNavigation(url, isMainFrame = true))
        }
    }

    @Test fun `regular requests still require exact origin for documents and resources`() {
        for (isMainFrame in listOf(false, true)) {
            assertTrue(selected.allowsWebNavigation("https://desktop.example:4400/chat", isMainFrame))
            assertFalse(selected.allowsWebNavigation("https://desktop.example/chat", isMainFrame))
            assertTrue(selected.allowsWebRequest("https://desktop.example:4400/chat", isMainFrame))
            assertFalse(selected.allowsWebRequest("https://desktop.example/chat", isMainFrame))
        }
    }

    @Test fun `relay v2 allows configured relay origin for subresources only`() {
        val entry = Origin.parse("https://app.chost.dev")!!
        val relay = Origin.parse("https://ws.chost.dev")!!
        val extra = setOf(relay)

        assertTrue(entry.allowsWebRequest("https://app.chost.dev/", isMainFrame = true, extra))
        assertTrue(entry.allowsWebRequest("https://ws.chost.dev/v2/info", isMainFrame = false, extra))
        assertFalse(entry.allowsWebNavigation("blob:https://ws.chost.dev/id", isMainFrame = false))
        assertFalse(entry.allowsWebRequest("https://ws.chost.dev/", isMainFrame = true, extra))
        assertFalse(entry.allowsWebRequest("https://evil.example/v2/info", isMainFrame = false, extra))
    }

    @Test fun `matchesCookieName restricts HTTPS and accepts instance-scoped HTTP cookies`() {
        val https = Origin.parse("https://desktop.example:4400")!!
        val http = Origin.parse("http://127.0.0.1:4400")!!

        assertTrue(https.matchesCookieName("__Host-codexhost_token"))
        assertFalse(https.matchesCookieName("codexhost_token"))
        assertFalse(https.matchesCookieName("codexhost_token_0123456789ab"))

        assertTrue(http.matchesCookieName("codexhost_token"))
        assertTrue(http.matchesCookieName("codexhost_token_0123456789ab"))
        assertFalse(http.matchesCookieName("__Host-codexhost_token"))
        assertFalse(http.matchesCookieName("codexhost_token_0123456789AB"))
        assertFalse(http.matchesCookieName("codexhost_token_0123456789a"))
        assertFalse(http.matchesCookieName("codexhost_token_0123456789abc"))
    }
}
