package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DevicePairCryptoTest {
    @Test
    fun `matches desktop cross-platform ECDH HKDF AES-GCM test vector byte for byte`() {
        val requestId = "pair_vec_001"
        val fromDeviceId = "mob_ios_001"
        val toDeviceId = "desk_mac_001"
        val initiatorPrivPkcs8 =
            "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0l7kM64Xgda-tjS81oQjIckhpqhIRU9z-vshgR3MJKGhRANCAAS5HXAQKwu35XDTEU9DdlolD4RSUueG1zo2UOaTMMCN7ysUCp2kGSTJLejslsHfQ1TFdhkWeD3rNmBIDOhSKZDc"
        val expectedInitiatorPubKey =
            "BLkdcBArC7flcNMRT0N2WiUPhFJS54bXOjZQ5pMwwI3vKxQKnaQZJMkt6OyWwd9DVMV2GRZ4Pes2YEgM6FIpkNw"
        val responderPubKey =
            "BDTU8GTO-MnfiHqqNxmFB9UDRp_BhgOOPGh_aGSoxt-5oMG-NK1rpQwzhx1qyF2ityXpErRpIsSYTQiwfYUyPIA"
        val responderCiphertext =
            "OEeYpIEWajyGyBiWio7kHveo8oCnSB45B6bj8rrPyih5cvmSsPDug3xT1c5NAIi2Bp5vL0N4nktLbDi9c8z8j73hr9Zz2_9XezpF9zIvFSGvbNOr7fMX8Tbaro_Twu-VBebKxrSWd-M49fUmI7j-eFQAdr7575avyaRGk3WbrqEnBYIUFNVEBTdCD9R0Or3FXrJ7oFu8yFusyNOCA221-ymUiSdw0vQgCvgwb7rMF6VKu7b20CtVeMjGFWdyPu55qomuM_hV5aWGD8g5uSiYxVCcn_cNFBy-bZezzeXlwCxk657rit7POLjwblZNxSomGh45J-WDyzqdKgoaVMUU"

        val initiatorPrivateKey = DevicePairCrypto.decodePrivateKeyPkcs8(initiatorPrivPkcs8)
        val decodedInitiatorPub = DevicePairCrypto.decodeUncompressedPublicKey(expectedInitiatorPubKey)
        assertEquals(expectedInitiatorPubKey, DevicePairCrypto.encodeUncompressedPublicKey(decodedInitiatorPub))

        val derived = DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey = initiatorPrivateKey,
            peerPublicKeyBase64Url = responderPubKey,
            requestId = requestId,
            fromDeviceId = fromDeviceId,
            toDeviceId = toDeviceId,
        )
        try {
            assertEquals("041-899", derived.sasCode)

            val payload = DevicePairCrypto.decryptPeerShareEnvelope(
                key = derived.keyBtoA,
                ciphertextBase64Url = responderCiphertext,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = toDeviceId,
                direction = "b2a",
            )
            assertEquals(1, payload.v)
            assertEquals("https://app.chost.dev", payload.origin)
            assertEquals("RelayE2EEKeyBase64UrlTestValue1234567890abc", payload.token)
            assertEquals("MacBook Pro M4", payload.name)
            assertNotNull(payload.relayV2)
            assertEquals("https://ws.chost.dev", payload.relayV2?.relayUrl)
            assertEquals("abcdefghijklmnopqrstuvwx23", payload.relayV2?.hostId)
        } finally {
            derived.clear()
        }
    }

    @Test
    fun `round trips ephemeral ECDH key exchange SAS symmetry and AES-GCM envelope`() {
        val initiator = DevicePairCrypto.generateEphemeralKeyPair()
        val responder = DevicePairCrypto.generateEphemeralKeyPair()

        val initiatorRaw = Base64.getUrlDecoder().decode(initiator.publicKeyBase64Url)
        assertEquals(65, initiatorRaw.size)
        assertEquals(0x04.toByte(), initiatorRaw[0])
        assertTrue(!initiator.publicKeyBase64Url.contains('='))

        val requestId = "pair_roundtrip_01"
        val fromDeviceId = "mob_android_a"
        val toDeviceId = "desk_linux_b"

        val initKeys = DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey = initiator.privateKey,
            peerPublicKeyBase64Url = responder.publicKeyBase64Url,
            requestId = requestId,
            fromDeviceId = fromDeviceId,
            toDeviceId = toDeviceId,
        )
        val respKeys = DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey = responder.privateKey,
            peerPublicKeyBase64Url = initiator.publicKeyBase64Url,
            requestId = requestId,
            fromDeviceId = fromDeviceId,
            toDeviceId = toDeviceId,
        )
        try {
            assertEquals(initKeys.sasCode, respKeys.sasCode)
            assertTrue(Regex("^\\d{3}-\\d{3}$").matches(initKeys.sasCode))
            assertArrayEquals(initKeys.keyBtoA, respKeys.keyBtoA)
            assertArrayEquals(initKeys.keyAtoB, respKeys.keyAtoB)
            assertNotEquals(
                Base64.getEncoder().encodeToString(initKeys.keyBtoA),
                Base64.getEncoder().encodeToString(initKeys.keyAtoB),
            )

            val original = PairPeerSharePayload(
                v = 1,
                origin = "https://app.chost.dev",
                token = "SecretShareToken9876543210",
                name = "Workstation Linux",
                relayV2 = PairPeerRelayV2(
                    relayUrl = "https://ws.chost.dev",
                    hostId = "zzzzzzzzzzzzzzzzzzzzzzzzzz",
                    trustDomain = "official",
                ),
            )
            val encrypted = DevicePairCrypto.encryptPeerShareEnvelope(
                key = respKeys.keyBtoA,
                payload = original,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = toDeviceId,
                direction = "b2a",
            )
            val decrypted = DevicePairCrypto.decryptPeerShareEnvelope(
                key = initKeys.keyBtoA,
                ciphertextBase64Url = encrypted,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = toDeviceId,
                direction = "b2a",
            )
            assertEquals(original, decrypted)

            // Wrong AAD direction must fail authentication.
            assertTrue(
                runCatching {
                    DevicePairCrypto.decryptPeerShareEnvelope(
                        key = initKeys.keyBtoA,
                        ciphertextBase64Url = encrypted,
                        requestId = requestId,
                        fromDeviceId = fromDeviceId,
                        toDeviceId = toDeviceId,
                        direction = "a2b",
                    )
                }.isFailure,
            )

            // Wrong requestId in AAD must fail authentication.
            assertTrue(
                runCatching {
                    DevicePairCrypto.decryptPeerShareEnvelope(
                        key = initKeys.keyBtoA,
                        ciphertextBase64Url = encrypted,
                        requestId = "pair_other",
                        fromDeviceId = fromDeviceId,
                        toDeviceId = toDeviceId,
                        direction = "b2a",
                    )
                }.isFailure,
            )
        } finally {
            initKeys.clear()
            respKeys.clear()
        }
    }

    @Test
    fun `normalizes 32-byte big-endian unsigned coordinates and rejects invalid peer public keys`() {
        // 33-byte signed BigInteger with leading 0x00 sign byte (high bit set on 32nd byte).
        val highBitCoord = BigInteger(1, ByteArray(32) { 0xFF.toByte() })
        assertEquals(33, highBitCoord.toByteArray().size)
        val normalizedHigh = DevicePairCrypto.toFixed32UnsignedBytes(highBitCoord)
        assertEquals(32, normalizedHigh.size)
        assertEquals(0xFF.toByte(), normalizedHigh[0])

        // Short BigInteger (< 32 bytes) must be left-padded with zeros.
        val shortCoord = BigInteger.valueOf(0x1234)
        val normalizedShort = DevicePairCrypto.toFixed32UnsignedBytes(shortCoord)
        assertEquals(32, normalizedShort.size)
        assertEquals(0.toByte(), normalizedShort[0])
        assertEquals(0x12.toByte(), normalizedShort[30])
        assertEquals(0x34.toByte(), normalizedShort[31])

        // Negative coordinate rejected.
        assertTrue(runCatching { DevicePairCrypto.toFixed32UnsignedBytes(BigInteger.valueOf(-1)) }.isFailure)

        // Invalid prefix / truncated / off-curve peer public key rejected.
        val badPrefix = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(65) { 0x02 })
        assertTrue(runCatching { DevicePairCrypto.decodeUncompressedPublicKey(badPrefix) }.isFailure)

        val offCurveRaw = ByteArray(65).apply {
            this[0] = 0x04
            this[32] = 0x01
            this[64] = 0x01
        }
        val offCurve = Base64.getUrlEncoder().withoutPadding().encodeToString(offCurveRaw)
        assertTrue(runCatching { DevicePairCrypto.decodeUncompressedPublicKey(offCurve) }.isFailure)
    }
}
