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

        val renamed = profileA.copy(name = "Renamed", lastOpenedAtMillis = 1L)
        assertTrue(restored.sameConnectionAs(StoredHost(renamed, linkA.token)))
        assertFalse(restored.sameConnectionAs(StoredHost(profileA, "rotated")))
        val unpinned = profileA.copy(relayV2 = linkA.relayV2!!.copy(pin = null))
        assertFalse(restored.sameConnectionAs(StoredHost(unpinned, linkA.token)))

        val rotatedPin = "1111111111111111111111111111111111111111111"
        val linkRotatedPin = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secretA&pin=$rotatedPin",
        )!!
        assertTrue(profileA.matches(linkRotatedPin))
        assertEquals(rotatedPin, profileA.withUpdatedLink(linkRotatedPin).relayV2?.pin)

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
    }

    @Test fun `matches official hosts by hostId across sibling nodes while isolating self-hosted and validating hints`() {
        val hostA = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        val hostB = "bbbbbbbbbbbbbbbbbbbbbbbbbb"
        val pin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"

        val linkWs = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secret1",
        )!!
        val linkHk = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fhk-1.n.chost.dev&host=$hostA&key=secret2",
        )!!
        val linkOtherHost = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fhk-1.n.chost.dev&host=$hostB&key=secret3",
        )!!
        val linkSelfHosted = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Frelay.example.com&host=$hostA&key=secret4",
        )!!
        val linkPinned = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=$hostA&key=secret5&pin=$pin",
        )!!

        val officialProfile = HostProfile("uuid-ws", "Studio Mac", linkWs.origin.address, relayV2 = linkWs.relayV2)
        assertTrue(officialProfile.matches(linkHk))
        assertFalse(officialProfile.matches(linkOtherHost))
        assertFalse(officialProfile.matches(linkSelfHosted))
        assertFalse(officialProfile.matches(linkPinned))

        val hkProfile = HostProfile("uuid-hk", "HK", linkHk.origin.address, relayV2 = linkHk.relayV2)
        assertEquals("app.chost.dev · aaaaaaaa…", hkProfile.displayAddress)

        val selfHostedProfile = HostProfile("uuid-sh", "Self Hosted", linkSelfHosted.origin.address, relayV2 = linkSelfHosted.relayV2)
        assertFalse(selfHostedProfile.matches(linkWs))

        // P0-5: Same-key official duplicates merge losslessly; distinct-key duplicates are NEVER dropped.
        val sameKeyDeduped = HostProfile.deduplicateOfficialStoredHosts(
            listOf(
                StoredHost(
                    HostProfile("uuid-old", "Custom Studio", linkWs.origin.address, 1000L, linkWs.relayV2),
                    "secret1",
                ),
                StoredHost(
                    HostProfile("uuid-new", "app.chost.dev · aaaaaa", linkHk.origin.address, 2000L, linkHk.relayV2),
                    "secret1",
                ),
                StoredHost(selfHostedProfile, "secret4"),
            ),
        )
        assertEquals(2, sameKeyDeduped.size)
        assertEquals("uuid-new", sameKeyDeduped[0].profile.id)
        assertEquals("Custom Studio", sameKeyDeduped[0].profile.name)
        assertEquals("https://hk-1.n.chost.dev", sameKeyDeduped[0].profile.relayV2?.relayUrl)

        val distinctKeyStored = listOf(
            StoredHost(
                HostProfile("uuid-old", "Custom Studio", linkWs.origin.address, 1000L, linkWs.relayV2),
                "secret1",
            ),
            StoredHost(
                HostProfile("uuid-new", "app.chost.dev · aaaaaa", linkHk.origin.address, 2000L, linkHk.relayV2),
                "secret2",
            ),
            StoredHost(selfHostedProfile, "secret4"),
        )
        val dedupedDistinct = HostProfile.deduplicateOfficialStoredHosts(distinctKeyStored)
        assertEquals(3, dedupedDistinct.size)
        assertEquals(setOf("secret1", "secret2", "secret4"), dedupedDistinct.map { it.token }.toSet())

        // UI display folding collapses distinct-key official entries into one logical card without deleting them.
        val folded = HostProfile.foldOfficialStoredHostsForDisplay(distinctKeyStored)
        assertEquals(2, folded.size)
        assertEquals("uuid-new", folded[0].profile.id)
        assertEquals("Custom Studio", folded[0].profile.name)

        // P1-9: Deleting a folded official card targets the entire official logical group while keeping self-hosted isolated.
        assertEquals(
            setOf("uuid-old", "uuid-new"),
            HostProfile.idsMatchingLogicalIdentity(distinctKeyStored, "uuid-new").toSet(),
        )
        assertEquals(
            listOf("uuid-sh"),
            HostProfile.idsMatchingLogicalIdentity(distinctKeyStored, "uuid-sh"),
        )

        // P0-C: Multiple self-hosted profiles sharing (origin, relayUrl, hostId) with distinct keys
        // remain isolated per profile ID so deleting one never destroys a preserved backup key.
        val selfHostedBackup = StoredHost(
            HostProfile("uuid-sh-2", "Self Hosted New", linkSelfHosted.origin.address, 3000L, linkSelfHosted.relayV2),
            "secret4-rotated",
        )
        val selfHostedPair = distinctKeyStored + selfHostedBackup
        assertEquals(
            listOf("uuid-sh-2"),
            HostProfile.idsMatchingLogicalIdentity(selfHostedPair, "uuid-sh-2"),
        )
        assertEquals(
            listOf("uuid-sh"),
            HostProfile.idsMatchingLogicalIdentity(selfHostedPair, "uuid-sh"),
        )

        val appOrigin = Origin.parse("https://app.chost.dev")!!
        val selfOrigin = Origin.parse("https://relay.example.com")!!
        assertEquals(
            "https://hk-1.n.chost.dev",
            RelayTransportPolicy.validateOfficialRelayHint(
                appOrigin,
                linkWs.relayV2,
                hostA,
                "https://hk-1.n.chost.dev",
            ),
        )
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(appOrigin, linkWs.relayV2, hostB, "https://hk-1.n.chost.dev"))
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(appOrigin, linkWs.relayV2, hostA, "https://evil.example.com"))
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(appOrigin, linkWs.relayV2, hostA, "http://hk-1.n.chost.dev"))
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(appOrigin, linkWs.relayV2, hostA, "https://8.8.8.10:28443"))
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(appOrigin, linkPinned.relayV2, hostA, "https://hk-1.n.chost.dev"))
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(appOrigin, linkSelfHosted.relayV2, hostA, "https://hk-1.n.chost.dev"))
        assertNull(RelayTransportPolicy.validateOfficialRelayHint(selfOrigin, linkWs.relayV2, hostA, "https://hk-1.n.chost.dev"))
    }
}
