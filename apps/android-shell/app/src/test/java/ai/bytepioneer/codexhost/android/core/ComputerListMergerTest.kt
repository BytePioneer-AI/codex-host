package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerListMergerTest {
    private val validHostPubKey = "o-8lZlcK3LawV-19FMck1mmtUpiNnVLsLEa6LeLwnmg"

    @Test
    fun `merges all computers without fake online offline buckets and selects direct open vs direct connect`() {
        val relayHostIdMac = "mac1234567890abcdefghijklm"
        val tokenMac = "SecretMacToken123"
        val expectedMacFp = computeShareFingerprint("https://app.chost.dev", tokenMac)

        // Locally QR-paired Mac (no accountDeviceId, matched by relayHostId) -> OPEN_DIRECTLY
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

        // Account-cached Linux whose remote shareFingerprint rotated -> DIRECT_CONNECT_AND_OPEN
        val localStaleLinux = StoredHost(
            profile = HostProfile(
                id = "profile-linux-1",
                name = "Linux Box",
                origin = "https://app.chost.dev",
                lastOpenedAtMillis = 5_000L,
                relayV2 = RelayV2Profile("https://ws.chost.dev", "linuxhostid1234567890abcde"),
                accountDeviceId = "desk_linux",
                accountUserId = "usr_alice",
                shareFingerprint = "old_fingerprint_11",
            ),
            token = "OldLinuxToken",
        )

        // Manual LAN host not on account -> OPEN_DIRECTLY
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
                deviceId = "desk_no_entry",
                name = "No Remote Entry Win",
                platform = "win32",
                appVersion = "0.62.0",
                hostPublicKey = validHostPubKey,
                lastSeenAt = 1_766_500_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_no_key",
                name = "Legacy Mac",
                platform = "darwin",
                relayHostId = "legacyhostid1234567890abcd",
                relayUrl = "https://ws.chost.dev",
                hostPublicKey = null,
                lastSeenAt = 1_766_550_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_mac",
                name = "MacBook Pro",
                platform = "darwin",
                appVersion = "0.62.1",
                relayHostId = relayHostIdMac,
                relayUrl = "https://ws.chost.dev",
                hostPublicKey = validHostPubKey,
                shareFingerprint = expectedMacFp,
                lastSeenAt = 1_766_600_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_linux",
                name = "Linux Server",
                platform = "linux",
                appVersion = "0.62.1",
                relayHostId = "linuxhostid1234567890abcde",
                relayUrl = "https://ws.chost.dev",
                hostPublicKey = validHostPubKey,
                shareFingerprint = "new_fingerprint_22",
                lastSeenAt = 1_766_590_000_000L,
            ),
            AccountDevice(
                deviceId = "desk_new_lan",
                name = "Brand New LAN Mac",
                platform = "darwin",
                directOrigin = "http://192.168.1.88:4400",
                hostPublicKey = validHostPubKey,
                lastSeenAt = 1_766_580_000_000L,
            ),
        )

        val merged = ComputerListMerger.merge(
            localHosts = listOf(localQrMac, localStaleLinux, localOnlyLan),
            accountDevices = accountDevices,
            currentUserId = "usr_alice",
        )

        // 5 account devices + 1 local-only = 6 (no duplicate for Mac or Linux!)
        assertEquals(6, merged.size)

        // Unified sort by lastOpenedAtMillis desc, then lastSeenAtMillis desc (zero online/offline buckets!)
        assertEquals("profile-lan-1", merged[0].localProfile?.id)
        assertEquals(ComputerTapAction.OPEN_DIRECTLY, merged[0].action)

        assertEquals("desk_linux", merged[1].accountDevice?.deviceId)
        assertEquals(ComputerTapAction.DIRECT_CONNECT_AND_OPEN, merged[1].action)

        assertEquals("desk_mac", merged[2].accountDevice?.deviceId)
        assertEquals("My Work Mac", merged[2].displayName)
        assertEquals(ComputerTapAction.OPEN_DIRECTLY, merged[2].action)

        assertEquals("desk_new_lan", merged[3].accountDevice?.deviceId)
        assertNull(merged[3].localProfile)
        assertEquals(ComputerTapAction.DIRECT_CONNECT_AND_OPEN, merged[3].action)

        assertEquals("desk_no_key", merged[4].accountDevice?.deviceId)
        assertEquals(ComputerTapAction.HOST_KEY_MISSING, merged[4].action)

        assertEquals("desk_no_entry", merged[5].accountDevice?.deviceId)
        assertEquals(ComputerTapAction.NO_ENTRY, merged[5].action)
    }

    @Test
    fun `preserves self-hosted trustDomain and pin and isolates from official folding`() {
        val selfPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
        val selfPayload = PairPeerSharePayload(
            v = 1,
            origin = "https://relay.self.example",
            token = "SelfHostedKeyBase64UrlValue1234567890",
            name = "Self-Hosted Studio",
            relayV2 = PairPeerRelayV2(
                relayUrl = "wss://relay.self.example/",
                hostId = "abcdefghijklmnopqrstuvwx23",
                pin = selfPin,
                trustDomain = "self-hosted",
            ),
        )

        val (profile, token) = selfPayload.toHostProfileAndToken(
            existingProfile = null,
            accountDeviceId = "desk_self_001",
            accountUserId = "usr_alice",
            shareFingerprint = "fp_self_0001",
            nowMillis = 123_456L,
        )
        assertEquals("Self-Hosted Studio", profile.name)
        assertEquals("https://relay.self.example", profile.origin)
        assertEquals("SelfHostedKeyBase64UrlValue1234567890", token)
        assertEquals("https://relay.self.example", profile.relayV2?.relayUrl)
        assertEquals("abcdefghijklmnopqrstuvwx23", profile.relayV2?.hostId)
        assertEquals(selfPin, profile.relayV2?.pin)
        assertEquals("self-hosted", profile.relayV2?.trustDomain)
        assertEquals("desk_self_001", profile.accountDeviceId)
        assertEquals("usr_alice", profile.accountUserId)
        assertTrue(profile.isAccountCached)
        assertFalse(profile.isUnpinnedOfficialRelayV2())

        // Even if origin looks official, trustDomain == "self-hosted" MUST NEVER be treated as official
        val sneakySelfHosted = RelayV2Profile(
            relayUrl = "https://ws.chost.dev",
            hostId = "abcdefghijklmnopqrstuvwx23",
            pin = null,
            trustDomain = "self-hosted",
        )
        assertFalse(
            HostProfile.isUnpinnedOfficialRelayV2(
                Origin.parse("https://app.chost.dev"),
                sneakySelfHosted,
            ),
        )

        // Serialization round-trip preserves trustDomain & accountUserId
        val restored = StoredHost.deserialize(StoredHost(profile, token).serialize())
        assertEquals(profile, restored.profile)
        assertEquals(token, restored.token)
    }

    @Test
    fun `clears only account-cached hosts on logout or account switch while preserving manual QR hosts`() {
        val manualQrRelay = StoredHost(
            profile = HostProfile(
                id = "manual-qr-1",
                name = "Manual QR Mac",
                origin = "https://app.chost.dev",
                relayV2 = RelayV2Profile("https://ws.chost.dev", "aaaaaaaaaaaaaaaaaaaaaaaaaa"),
            ),
            token = "ManualQrToken",
        )
        val manualLan = StoredHost(
            profile = HostProfile(
                id = "manual-lan-1",
                name = "Manual LAN",
                origin = "http://192.168.1.10:4400",
            ),
            token = "ManualLanToken",
        )
        val aliceCached = StoredHost(
            profile = HostProfile(
                id = "alice-cached-1",
                name = "Alice Mac",
                origin = "https://app.chost.dev",
                relayV2 = RelayV2Profile("https://ws.chost.dev", "bbbbbbbbbbbbbbbbbbbbbbbbbb", trustDomain = "official"),
                accountDeviceId = "desk_alice_1",
                accountUserId = "usr_alice",
            ),
            token = "AliceCachedToken",
        )
        val bobCached = StoredHost(
            profile = HostProfile(
                id = "bob-cached-1",
                name = "Bob Linux",
                origin = "https://relay.bob.example",
                relayV2 = RelayV2Profile("https://relay.bob.example", "cccccccccccccccccccccccccc", trustDomain = "self-hosted"),
                accountDeviceId = "desk_bob_1",
                accountUserId = "usr_bob",
            ),
            token = "BobCachedToken",
        )
        val legacyAccountCached = StoredHost(
            profile = HostProfile(
                id = "legacy-cached-1",
                name = "Legacy Synced",
                origin = "https://app.chost.dev",
                accountDeviceId = "desk_legacy_1",
                accountUserId = null,
            ),
            token = "LegacyToken",
        )

        val all = listOf(manualQrRelay, manualLan, aliceCached, bobCached, legacyAccountCached)

        // Sign-out (keepUserId = null) -> clears all account-cached hosts, NEVER manual QR/LAN hosts
        val onLogout = HostProfile.accountCachedHostIdsToClear(all, keepUserId = null)
        assertEquals(setOf("alice-cached-1", "bob-cached-1", "legacy-cached-1"), onLogout.toSet())
        assertFalse("manual-qr-1" in onLogout)
        assertFalse("manual-lan-1" in onLogout)

        // Account switch to Bob (keepUserId = "usr_bob") -> clears Alice + legacy, keeps Bob + manual hosts
        val onSwitchToBob = HostProfile.accountCachedHostIdsToClear(all, keepUserId = "usr_bob")
        assertEquals(setOf("alice-cached-1", "legacy-cached-1"), onSwitchToBob.toSet())

        // findExistingProfileForPairing must NEVER overwrite a manual QR host
        val payloadMatchingManualQr = PairPeerSharePayload(
            v = 1,
            origin = "https://app.chost.dev",
            token = "NewToken1234",
            name = "Manual QR Mac",
            relayV2 = PairPeerRelayV2("https://ws.chost.dev", "aaaaaaaaaaaaaaaaaaaaaaaaaa", trustDomain = "official"),
        )
        assertNull(
            ComputerListMerger.findExistingProfileForPairing(
                localHosts = listOf(manualQrRelay),
                accountDeviceId = "desk_new_1",
                accountUserId = "usr_alice",
                payload = payloadMatchingManualQr,
            ),
        )

        // Updating an existing account-cached profile preserves its profile ID and custom name
        val existingAlice = ComputerListMerger.findExistingProfileForPairing(
            localHosts = all,
            accountDeviceId = "desk_alice_1",
            accountUserId = "usr_alice",
            payload = PairPeerSharePayload(
                v = 1,
                origin = "https://app.chost.dev",
                token = "RotatedAliceToken",
                name = "Alice Mac",
                relayV2 = PairPeerRelayV2("https://ws.chost.dev", "bbbbbbbbbbbbbbbbbbbbbbbbbb", trustDomain = "official"),
            ),
        )
        assertEquals("alice-cached-1", existingAlice?.id)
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
            accountUserId = "usr_alice",
        )
        assertEquals("http://192.168.1.50:4400", profile.origin)
        assertEquals("DirectLanToken1234", token)
        assertNull(profile.relayV2)
        assertEquals("desk_lan_01", profile.accountDeviceId)
        assertEquals("usr_alice", profile.accountUserId)
        assertNotNull(profile.shareFingerprint)
        assertEquals(16, profile.shareFingerprint?.length)

        assertEquals("Google Pixel 9", formatAndroidClientName("Google", "Pixel 9"))
        assertEquals("Samsung SM-S928U", formatAndroidClientName("Samsung", "Samsung SM-S928U"))
        assertEquals("CodexHost Android", formatAndroidClientName("", "  "))
        assertTrue(AccountUser("u1", "  zhang").badgeInitial == "Z")
    }

    @Test
    fun `treats shareable false devices as unavailable and avoids re-knocking stale local cache`() {
        val disabledDevice = AccountDevice(
            deviceId = "desk_disabled",
            name = "Disabled Mac",
            platform = "darwin",
            relayHostId = "disabledhost1234567890abcd",
            relayUrl = "https://ws.chost.dev",
            hostPublicKey = validHostPubKey,
            shareable = false,
            shareFingerprint = "new_fp_disabled",
            lastSeenAt = 1_766_600_000_000L,
        )
        assertFalse(disabledDevice.isDirectConnectReady)

        val uncachedMerged = ComputerListMerger.merge(
            localHosts = emptyList(),
            accountDevices = listOf(disabledDevice),
            currentUserId = "usr_alice",
        )
        assertEquals(ComputerTapAction.NO_ENTRY, uncachedMerged.single().action)

        val cachedHost = StoredHost(
            profile = HostProfile(
                id = "profile-disabled-1",
                name = "Disabled Mac",
                origin = "https://app.chost.dev",
                relayV2 = RelayV2Profile("https://ws.chost.dev", "disabledhost1234567890abcd"),
                accountDeviceId = "desk_disabled",
                accountUserId = "usr_alice",
                shareFingerprint = "old_fp_disabled",
            ),
            token = "ExistingCachedToken",
        )
        val cachedMerged = ComputerListMerger.merge(
            localHosts = listOf(cachedHost),
            accountDevices = listOf(disabledDevice),
            currentUserId = "usr_alice",
        )
        assertEquals(ComputerTapAction.OPEN_DIRECTLY, cachedMerged.single().action)
    }
}
