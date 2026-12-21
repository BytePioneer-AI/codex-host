package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.*
import org.junit.Test

class HostProfileTest {
    @Test fun `round trips metadata and credential without exposing the token in logs`() {
        val profile = HostProfile("host-1", "工作电脑 \"A\"", "https://desktop.example:4400", 1_700_000_000_000)
        val host = StoredHost(profile, "secret+\"value")
        val restored = StoredHost.deserialize(host.serialize())
        assertEquals(profile, restored.profile)
        assertEquals(host.token, restored.token)
        assertFalse(restored.toString().contains("secret"))
    }

    @Test fun `retains metadata when the token has been cleared`() {
        val profile = HostProfile("host-2", "Laptop", "http://100.64.0.2")
        val restored = StoredHost.deserialize(StoredHost(profile, null).serialize())
        assertEquals(profile, restored.profile)
        assertNull(restored.token)
    }

    @Test fun `deserializes legacy stored hosts without relayV2 field`() {
        val legacyJson = """{"profile":{"id":"host-3","name":"Desktop","origin":"https://box.r.chost.dev"},"token":"legacy-secret"}"""
        val restored = StoredHost.deserialize(legacyJson)
        assertEquals("host-3", restored.profile.id)
        assertEquals("https://box.r.chost.dev", restored.profile.origin)
        assertEquals("https://box.r.chost.dev", restored.profile.displayAddress)
        assertNull(restored.profile.relayV2)
        assertEquals("legacy-secret", restored.token)
    }

    @Test fun `round trips relay v2 profile distinguishes multi-host entries and builds boot URL`() {
        val hostA = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        val hostB = "bbbbbbbbbbbbbbbbbbbbbbbbbb"
        val pin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
        val linkA = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secretA&pin=$pin",
        )!!
        val linkB = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostB&key=secretB",
        )!!

        val profileA = HostProfile("uuid-a", "Work Mac", linkA.origin.address, relayV2 = linkA.relayV2)
        val restored = StoredHost.deserialize(StoredHost(profileA, linkA.token).serialize())
        assertEquals(profileA, restored.profile)
        assertEquals("secretA", restored.token)
        assertFalse(restored.toString().contains("secretA"))

        assertTrue(profileA.matches(linkA))
        assertFalse(profileA.matches(linkB))
        assertEquals("app.chost.dev · aaaaaaaa…", profileA.displayAddress)
        assertFalse(profileA.displayAddress.contains("ws.chost.dev"))

        val selfHostedLink = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Frelay.example.com%3A8443&host=$hostA&key=secretC",
        )!!
        val selfHostedProfile = HostProfile("uuid-c", "Self Hosted", selfHostedLink.origin.address, relayV2 = selfHostedLink.relayV2)
        assertEquals("relay.example.com · aaaaaaaa…", selfHostedProfile.displayAddress)

        val bootUrl = profileA.relayV2!!.buildUrl(linkA.origin, key = "secretA", name = "Work Mac")
        assertEquals(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secretA&pin=$pin&name=Work%20Mac",
            bootUrl,
        )

        val sessionDeepLink = profileA.relayV2!!.buildUrl(
            linkA.origin,
            key = "secretA",
            name = "Work Mac",
            session = "sess-1&x=2",
            notificationClick = "click-9",
        )
        assertEquals(
            "https://app.chost.dev/?session=sess-1%26x%3D2&notificationClick=click-9#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secretA&pin=$pin&name=Work%20Mac",
            sessionDeepLink,
        )

        val roomDeepLink = profileA.relayV2!!.copy(entryPath = "/sub").buildUrl(
            linkA.origin,
            key = "secretA",
            session = "ignored-session",
            room = "room-7",
            notificationClick = "click-10",
        )
        assertEquals(
            "https://app.chost.dev/sub/?room=room-7&notificationClick=click-10#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secretA&pin=$pin",
            roomDeepLink,
        )
    }
}
