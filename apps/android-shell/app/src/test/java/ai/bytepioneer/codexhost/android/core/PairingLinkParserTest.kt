package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.*
import org.junit.Test

class PairingLinkParserTest {
    private val validHostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
    private val validPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
    private val tier1cPayload = "bb-kig2SdplKsTX974yGHr9ORSggSAzMmN0pb6gVD-GlDr2rTS877xkJYsUU8OlT"
    private val tier1cExpectedHostId = "nw72jcqnsj3jssvrgx667degdy"
    private val tier1cExpectedKey = "v05FKCBIDMyY3SlvqBUP4aUOvatNLzvvGQlixRTw6VM"

    @Test fun `normalizes origins and decodes share-link tokens`() {
        val link = PairingLinkParser.parse("  HTTPS://EXAMPLE.net:443/some/path?q=1#token=a%2Bb%3D\n")!!
        assertEquals("https://example.net", link.origin.address)
        assertEquals("a+b=", link.token)
        assertFalse(link.isRelayV2)
        assertNull(link.relayV2)
        assertEquals("https://xn--bcher-kva.example", Origin.parse("https://bücher.example/")!!.address)
        assertEquals("http://[::1]:4400", Origin.parse("http://[0:0:0:0:0:0:0:1]:4400/")!!.address)
    }

    @Test fun `legacy relay v1 lan and tailscale token links keep working`() {
        val v1 = PairingLinkParser.parse("https://mybox.r.chost.dev/#token=v1secret")!!
        assertFalse(v1.isRelayV2)
        assertEquals("https://mybox.r.chost.dev", v1.origin.address)
        assertEquals("v1secret", v1.token)

        val lan = PairingLinkParser.parse("http://192.168.1.5:4400/#token=lansecret")!!
        assertFalse(lan.isRelayV2)
        assertEquals("http://192.168.1.5:4400", lan.origin.address)
        assertEquals("lansecret", lan.token)

        val tailscale = PairingLinkParser.parse("https://workstation.tailnet.ts.net/#token=tssecret")!!
        assertFalse(tailscale.isRelayV2)
        assertEquals("https://workstation.tailnet.ts.net", tailscale.origin.address)
        assertEquals("tssecret", tailscale.token)
    }

    @Test fun `manual token works with a bare origin or a normal link`() {
        assertEquals("manual", PairingLinkParser.parse("http://192.168.1.4:4400", " manual ")!!.token)
        assertEquals("manual", PairingLinkParser.parse("https://desktop.example/a#view", "manual")!!.token)
        assertNull(PairingLinkParser.parse("https://desktop.example/#token=scan", "manual"))
    }

    @Test fun `parses official relay v2 QR links and preserves fragment parameters`() {
        val url = "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=secret_123&name=Work%20Mac"
        val link = PairingLinkParser.parse(url)!!
        assertTrue(link.isRelayV2)
        assertEquals("https://app.chost.dev", link.origin.address)
        assertEquals("secret_123", link.token)
        assertEquals("Work Mac", link.suggestedName)
        assertEquals("Work Mac", link.defaultDisplayName)
        assertEquals(RelayV2Profile("https://ws.chost.dev", validHostId, "/", null), link.relayV2)

        // Secret-free manualAddress round-trips with the separate token input.
        assertFalse(link.manualAddress.contains("secret_123"))
        val reparsed = PairingLinkParser.parse(link.manualAddress, link.token)!!
        assertTrue(reparsed.isRelayV2)
        assertEquals(link.origin, reparsed.origin)
        assertEquals(link.relayV2, reparsed.relayV2)
        assertEquals(link.token, reparsed.token)
        assertEquals(link.suggestedName, reparsed.suggestedName)
    }

    @Test fun `parses self-hosted relay v2 links including port subpath bare IP and SPKI pin`() {
        val domainUrl =
            "https://relay.example.com:8443/prefix/#relay=https%3A%2F%2Frelay.example.com%3A8443%2Fprefix%2F&host=$validHostId&v=2&key=k%2B1%3D"
        val domainLink = PairingLinkParser.parse(domainUrl)!!
        assertTrue(domainLink.isRelayV2)
        assertEquals("https://relay.example.com:8443", domainLink.origin.address)
        assertEquals("k+1=", domainLink.token)
        assertEquals(
            RelayV2Profile("https://relay.example.com:8443/prefix", validHostId, "/prefix/", null),
            domainLink.relayV2,
        )

        val ipPinnedUrl =
            "https://203.0.113.10:18443/#v=2&relay=https%3A%2F%2F203.0.113.10%3A18443&host=$validHostId&key=ipsecret&pin=$validPin"
        val ipLink = PairingLinkParser.parse(ipPinnedUrl)!!
        assertTrue(ipLink.isRelayV2)
        assertEquals("https://203.0.113.10:18443", ipLink.origin.address)
        assertEquals("ipsecret", ipLink.token)
        assertEquals(
            RelayV2Profile("https://203.0.113.10:18443", validHostId, "/", validPin),
            ipLink.relayV2,
        )

        val wssRelayUrl =
            "https://app.chost.dev/#v=2&relay=wss%3A%2F%2Frelay.example.com%3A8443&host=$validHostId&key=wssecret"
        val wssLink = PairingLinkParser.parse(wssRelayUrl)!!
        assertEquals("https://relay.example.com:8443", wssLink.relayV2?.relayUrl)
    }

    @Test fun `parses tier 1C compact relay v2 QR links`() {
        val official = PairingLinkParser.parse("https://app.chost.dev/#2.$tier1cPayload")!!
        assertTrue(official.isRelayV2)
        assertEquals("https://app.chost.dev", official.origin.address)
        assertEquals(tier1cExpectedKey, official.token)
        assertEquals(
            RelayV2Profile("https://ws.chost.dev", tier1cExpectedHostId, "/", null),
            official.relayV2,
        )
        assertNull(official.suggestedName)

        // Matching manual token is accepted; conflicting manual token is rejected.
        assertEquals(
            tier1cExpectedKey,
            PairingLinkParser.parse("https://app.chost.dev/#2.$tier1cPayload", tier1cExpectedKey)!!.token,
        )
        assertNull(PairingLinkParser.parse("https://app.chost.dev/#2.$tier1cPayload", "wrong-key"))

        // Self-hosted same-origin (root and subpath)
        val selfHosted = PairingLinkParser.parse("https://relay.example.com/#2.$tier1cPayload")!!
        assertEquals(
            RelayV2Profile("https://relay.example.com", tier1cExpectedHostId, "/", null),
            selfHosted.relayV2,
        )
        val selfHostedSubpath = PairingLinkParser.parse("https://relay.example.com:8443/prefix/#2.$tier1cPayload")!!
        assertEquals(
            RelayV2Profile("https://relay.example.com:8443/prefix", tier1cExpectedHostId, "/prefix/", null),
            selfHostedSubpath.relayV2,
        )

        // Self-hosted bare IP + SPKI pin
        val ipPinned = PairingLinkParser.parse("https://203.0.113.10:18443/#2.$tier1cPayload&p=$validPin")!!
        assertEquals(
            RelayV2Profile("https://203.0.113.10:18443", tier1cExpectedHostId, "/", validPin),
            ipPinned.relayV2,
        )

        // Cross-origin relay override (implicit https://) + pin + name
        val crossOrigin = PairingLinkParser.parse(
            "https://app.chost.dev/#2.$tier1cPayload&r=relay.example.com:8443&p=$validPin&n=Studio%20Mac",
        )!!
        assertEquals("https://app.chost.dev", crossOrigin.origin.address)
        assertEquals(tier1cExpectedKey, crossOrigin.token)
        assertEquals("Studio Mac", crossOrigin.suggestedName)
        assertEquals("Studio Mac", crossOrigin.defaultDisplayName)
        assertEquals(
            RelayV2Profile("https://relay.example.com:8443", tier1cExpectedHostId, "/", validPin),
            crossOrigin.relayV2,
        )

        // Explicit http:// relay override
        val httpRelay = PairingLinkParser.parse(
            "https://app.chost.dev/#2.$tier1cPayload&r=http%3A%2F%2F192.168.1.5%3A8080",
        )!!
        assertEquals("http://192.168.1.5:8080", httpRelay.relayV2?.relayUrl)
    }

    @Test fun `parses compact relay v2 fragment links`() {
        val official = PairingLinkParser.parse("https://app.chost.dev/#$validHostId.compactSecret_1")!!
        assertTrue(official.isRelayV2)
        assertEquals("https://app.chost.dev", official.origin.address)
        assertEquals("compactSecret_1", official.token)
        assertEquals(RelayV2Profile("https://ws.chost.dev", validHostId, "/", null), official.relayV2)

        val selfHosted = PairingLinkParser.parse("https://relay.example.com:8443/app/#$validHostId.secret2")!!
        assertTrue(selfHosted.isRelayV2)
        assertEquals(
            RelayV2Profile("https://relay.example.com:8443/app", validHostId, "/app/", null),
            selfHosted.relayV2,
        )

        // Conflicting manual token must be rejected rather than falling back to legacy mode.
        assertNull(PairingLinkParser.parse("https://app.chost.dev/#$validHostId.compactSecret_1", "other"))
        assertNull(PairingLinkParser.parse("https://app.chost.dev/#$validHostId."))
        assertNull(PairingLinkParser.parse("https://app.chost.dev/#$validHostId.", "manual"))
    }

    @Test fun `rejects ambiguous credentials and malformed URLs`() {
        listOf(
            "https://example.net", "https://example.net/?token=x", "https://example.net/#token=",
            "https://example.net/#token=x&%74oken=y", "https://example.net/#token=%0Ax",
            "https://example.net/#token=%00", "https://example.net/#token=%FF", "https://example.net/#token=%xx",
            "https://user:pass@example.net/#token=x", "https://example.net%2f/#token=x",
            "https://example.net\\@evil.net/#token=x", "https://example.net:0/#token=x",
            "https://example.net:65536/#token=x", "https://example.net:/#token=x",
            "https:example.net#token=x", "//example.net/#token=x", "ftp://example.net/#token=x",
            "file:///etc/hosts#token=x", "http://[fe80::1%25eth0]/#token=x",
            "javascript:alert(1)#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=x",
            "https://app.chost.dev/#v=3&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=x",
            "https://app.chost.dev/#v=2&host=$validHostId&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=",
            "https://app.chost.dev/#v=2&relay=javascript%3Aalert(1)&host=$validHostId&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fuser%3Apass%40ws.chost.dev&host=$validHostId&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=bad/host&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=x&pin=short",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=x&pin=",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=a&key=b",
            "https://app.chost.dev/#2.",
            "https://app.chost.dev/#2.${tier1cPayload.dropLast(1)}",
            "https://app.chost.dev/#2.${tier1cPayload}A",
            "https://app.chost.dev/#2.${tier1cPayload.dropLast(1)}+",
            "https://app.chost.dev/#2.${tier1cPayload.dropLast(1)}/",
            "https://app.chost.dev/#2.${tier1cPayload.dropLast(1)}=",
            "https://app.chost.dev/#2.$tier1cPayload&r=",
            "https://app.chost.dev/#2.$tier1cPayload&r=/relative",
            "https://app.chost.dev/#2.$tier1cPayload&r=javascript%3Aalert(1)",
            "https://app.chost.dev/#2.$tier1cPayload&r=ftp%3A%2F%2Fevil.example",
            "https://app.chost.dev/#2.$tier1cPayload&p=short",
            "https://app.chost.dev/#2.$tier1cPayload&p=",
            "https://app.chost.dev/#2.$tier1cPayload&n=a&n=b",
        ).forEach { assertNull(it, PairingLinkParser.parse(it)) }

        // Malformed Tier 1C payload must not fall back to legacy manual-token mode.
        assertNull(PairingLinkParser.parse("https://app.chost.dev/#2.${tier1cPayload.dropLast(4)}", "manual"))

        assertNull(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$validHostId&key=scan",
                "different",
            ),
        )
    }
}
