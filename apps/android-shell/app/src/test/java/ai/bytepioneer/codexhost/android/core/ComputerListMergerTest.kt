package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerListMergerTest {
    @Test
    fun `merges deduplicates sorts online first and decides direct open vs E2EE re-pair`() {
        val relayHostIdMac = "mac1234567890abcdefghijklm"
        val tokenMac = "SecretMacToken123"
        val expectedMacFp = computeShareFingerprint("https://app.chost.dev", tokenMac)

        // Locally paired Mac (originally via QR code without accountDeviceId, matched by relayHostId!)
        val localQrMac = StoredHost(
            profile = HostProfile(
                id = "profile-mac-1",
                name = "My Work Mac",
                origin = "https://app.chost.dev",
                lastOpenedAtMillis = 2_000L,
                relayV2 = RelayV2Profile("https://ws.chost.dev", relayHostIdMac),
            ),
            token = tokenMac,
        )

        // Locally paired Linux with stale fingerprint -> must trigger PAIR_AND_OPEN
        val localStaleLinux = StoredHost(
            profile = HostProfile(
                id = "profile-linux-1",
                name = "Linux Box",
                origin = "https://app.chost.dev",
                lastOpenedAtMillis = 5_000L,
                relayV2 = RelayV2Profile("https://ws.chost.dev", "linuxhostid1234567890abcde"),
                accountDeviceId = "desk_linux",
                shareFingerprint = "old_fingerprint_11",
            ),
            token = "OldLinuxToken",
        )

        // Local-only manually added LAN host not on account
        val localOnlyLan = StoredHost(
            profile = HostProfile(
                id = "profile-lan-1",
                name = "Office LAN",
                origin = "http://192.168.1.42:4400",
                lastOpenedAtMillis = 10_000L,
            ),
            token = "LanToken",
        )

        val accountDevices = listOf(
            AccountDevice(
                deviceId = "desk_offline_win",
                name = "Home Windows",
                platform = "win32",
                appVersion = "0.4.9",
                shareable = true,
                online = false,
                lastSeenAt = 1_766_500_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_mac",
                name = "MacBook Pro",
                platform = "darwin",
                appVersion = "0.5.0",
                relayHostId = relayHostIdMac,
                shareable = true,
                shareFingerprint = expectedMacFp,
                reachability = "global",
                online = true,
                lastSeenAt = 1_766_600_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_linux",
                name = "Linux Server",
                platform = "linux",
                appVersion = "0.5.0",
                shareable = true,
                shareFingerprint = "new_fingerprint_22",
                reachability = "global",
                online = true,
                lastSeenAt = 1_766_590_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_new_unpaired",
                name = "Brand New Mac",
                platform = "darwin",
                shareable = true,
                reachability = "lan",
                online = true,
                lastSeenAt = 1_766_580_000_000L,
            ),
        )

        val merged = ComputerListMerger.merge(
            localHosts = listOf(localQrMac, localStaleLinux, localOnlyLan),
            accountDevices = accountDevices,
        )

        // 4 account devices + 1 local-only = 5 (no duplicate for Mac or Linux!)
        assertEquals(5, merged.size)

        // Bucket 0: Online account devices first (ordered by lastOpenedAt desc, then lastSeenAt desc)
        assertEquals("desk_linux", merged[0].accountDevice?.deviceId)
        assertEquals("profile-linux-1", merged[0].localProfile?.id)
        assertEquals(ComputerTapAction.PAIR_AND_OPEN, merged[0].action)

        assertEquals("desk_mac", merged[1].accountDevice?.deviceId)
        assertEquals("profile-mac-1", merged[1].localProfile?.id)
        assertEquals("My Work Mac", merged[1].displayName)
        assertEquals(ComputerTapAction.OPEN_DIRECTLY, merged[1].action)

        assertEquals("desk_new_unpaired", merged[2].accountDevice?.deviceId)
        assertNull(merged[2].localProfile)
        assertEquals(ComputerTapAction.PAIR_AND_OPEN, merged[2].action)

        // Bucket 1: Local-only hosts
        assertNull(merged[3].accountDevice)
        assertEquals("profile-lan-1", merged[3].localProfile?.id)
        assertEquals(ComputerTapAction.OPEN_DIRECTLY, merged[3].action)

        // Bucket 2: Offline account devices last
        assertEquals("desk_offline_win", merged[4].accountDevice?.deviceId)
        assertEquals(ComputerTapAction.OFFLINE_UNPAIRED, merged[4].action)
    }

    @Test
    fun `converts PairPeerSharePayload to HostProfile preserving profile id on in-place update`() {
        val payload = PairPeerSharePayload(
            v = 1,
            origin = "https://app.chost.dev",
            token = "NewRelayKeyBase64UrlValue1234567890",
            name = "MacBook Pro M4",
            relayV2 = PairPeerRelayV2(
                relayUrl = "wss://ws.chost.dev/",
                hostId = "abcdefghijklmnopqrstuvwx23",
                trustDomain = "official",
            ),
        )

        // Fresh pairing creates a new HostProfile with normalized relayUrl and fingerprint.
        val (freshProfile, freshToken) = payload.toHostProfileAndToken(
            existingProfile = null,
            accountDeviceId = "desk_mac_001",
            shareFingerprint = "fp_server_0001",
            nowMillis = 123_456L,
        )
        assertEquals("MacBook Pro M4", freshProfile.name)
        assertEquals("https://app.chost.dev", freshProfile.origin)
        assertEquals("NewRelayKeyBase64UrlValue1234567890", freshToken)
        assertEquals("https://ws.chost.dev", freshProfile.relayV2?.relayUrl)
        assertEquals("abcdefghijklmnopqrstuvwx23", freshProfile.relayV2?.hostId)
        assertEquals("desk_mac_001", freshProfile.accountDeviceId)
        assertEquals("fp_server_0001", freshProfile.shareFingerprint)
        assertEquals(123_456L, freshProfile.lastOpenedAtMillis)

        // Updating an existing profile preserves its ID (WebView isolated storage) & custom name.
        val existing = HostProfile(
            id = "stable-webview-profile-id",
            name = "Custom Studio Name",
            origin = "https://app.chost.dev",
            lastOpenedAtMillis = 99_999L,
            relayV2 = RelayV2Profile("https://hk-1.n.chost.dev", "abcdefghijklmnopqrstuvwx23", entryPath = "/app/"),
            accountDeviceId = "desk_mac_001",
            shareFingerprint = "fp_old_0000",
        )
        val matched = ComputerListMerger.findExistingProfileForPairing(
            localHosts = listOf(StoredHost(existing, "OldToken")),
            accountDeviceId = "desk_mac_001",
            payload = payload,
        )
        assertEquals("stable-webview-profile-id", matched?.id)

        val (updatedProfile, updatedToken) = payload.toHostProfileAndToken(
            existingProfile = matched,
            accountDeviceId = "desk_mac_001",
            shareFingerprint = null, // Falls back to SHA-256 fingerprint
        )
        assertEquals("stable-webview-profile-id", updatedProfile.id)
        assertEquals("Custom Studio Name", updatedProfile.name)
        assertEquals(99_999L, updatedProfile.lastOpenedAtMillis)
        assertEquals("/app/", updatedProfile.relayV2?.entryPath)
        assertEquals("https://ws.chost.dev", updatedProfile.relayV2?.relayUrl)
        assertEquals(
            computeShareFingerprint("https://app.chost.dev", updatedToken),
            updatedProfile.shareFingerprint,
        )

        // Serialization round-trip preserves new optional fields.
        val restored = StoredHost.deserialize(StoredHost(updatedProfile, updatedToken).serialize())
        assertEquals(updatedProfile, restored.profile)
        assertEquals(updatedToken, restored.token)
    }

    @Test
    fun `converts direct LAN PairPeerSharePayload without relayV2 and formats Android client name`() {
        val lanPayload = PairPeerSharePayload(
            v = 1,
            origin = "http://192.168.1.50:4400",
            token = "DirectLanToken1234",
            name = "Home Server",
            relayV2 = null,
        )
        val (profile, token) = lanPayload.toHostProfileAndToken(
            existingProfile = null,
            accountDeviceId = "desk_lan_01",
        )
        assertEquals("http://192.168.1.50:4400", profile.origin)
        assertEquals("DirectLanToken1234", token)
        assertNull(profile.relayV2)
        assertEquals("desk_lan_01", profile.accountDeviceId)
        assertNotNull(profile.shareFingerprint)
        assertEquals(16, profile.shareFingerprint?.length)

        assertEquals("Google Pixel 9", formatAndroidClientName("Google", "Pixel 9"))
        assertEquals("Samsung SM-S928U", formatAndroidClientName("Samsung", "Samsung SM-S928U"))
        assertEquals("CodexHost Android", formatAndroidClientName("", "  "))
        assertTrue(AccountUser("u1", "  zhang").badgeInitial == "Z")
    }
}
