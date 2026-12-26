package ai.bytepioneer.codexhost.android.core

import java.security.KeyPairGenerator
import java.security.Signature
import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class Ed25519VerifierTest {
    @Test
    fun `verifies official RFC 8032 section 7_1 Ed25519 test vectors`() {
        // RFC 8032 Section 7.1 TEST 1 (empty message)
        val pub1 = hexToBytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        val sig1 = hexToBytes(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
                "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )
        assertTrue(Ed25519Verifier.verify(pub1, sig1, ByteArray(0)))
        assertFalse(Ed25519Verifier.verify(pub1, sig1, byteArrayOf(0x00)))

        // RFC 8032 Section 7.1 TEST 2 (1-byte message 0x72)
        val pub2 = hexToBytes("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
        val sig2 = hexToBytes(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
                "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        )
        assertTrue(Ed25519Verifier.verify(pub2, sig2, byteArrayOf(0x72)))
        assertFalse(Ed25519Verifier.verify(pub2, sig2, byteArrayOf(0x73)))

        // RFC 8032 Section 7.1 TEST 3 (2-byte message 0xaf82)
        val pub3 = hexToBytes("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025")
        val sig3 = hexToBytes(
            "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac" +
                "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
        )
        assertTrue(Ed25519Verifier.verify(pub3, sig3, hexToBytes("af82")))
    }

    @Test
    fun `verifies Stage 1 Node_js cross-platform Ed25519 transcript signature and decrypts self-hosted payload`() {
        val hostPublicKey = "o-8lZlcK3LawV-19FMck1mmtUpiNnVLsLEa6LeLwnmg"
        val clientPrivPkcs8 =
            "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgf9XRzhrplq-ZldwQPZ9Bokv3ISErAqhg9qz_OwVhxpKhRANCAATenGpkPqcFlBRwnOS0rbrma9jaIqkFKBzDXjwsdrQvtq6nGzdbEbLEcdGReZQ1SWWxiAVWR1QJQ618ZPuWCNJZ"
        val clientPubKey =
            "BN6camQ-pwWUFHCc5LStuuZr2NoiqQUoHMNePCx2tC-2rqcbN1sRssRx0ZF5lDVJZbGIBVZHVAlDrXxk-5YI0lk"
        val serverPubKey =
            "BBmWoJA6C3Lig7PvIaDX3muF6im60Qen8p_qpCZdGwMpufjvUyQG3ho8l6aTnwZwEAwSnFXcK3JkGS9vTiTlXoA"
        val requestId = "ac_stage1_cross_vec_01"
        val fromDeviceId = "mob_android_vec_01"
        val toDeviceId = "desk_mac_vec_01"
        val ciphertext =
            "KomBMxocqRUwMW9gF6LsVJDRuczI7hhMrYFFS8THa4sqOymlmQEyNQ5FU9be06KPCH5qZGX88WLx_06X4Pi-fTXBdCWjaHMxHne10XVs6uUm9QSnmQzu__-bVLTFN17BNWh-b91gQSuQ-h2B6MDRgRkm554k0z2KklhSjDqssLrYDnMSMGPF5ZkQcAymiEqhJhD9nj3sAP-L_iwT-Nag2coqN88smxVcZrjKtPLqIEE7fa9Q-9_gtAE4pmqpmC3bORhBUgjdGRCpVeKt1zm2uaCzc16ACpnTTy8L_F16C_FvkQuP5tX8b46Qrmec0nUzgoRchalD28DVdUPq_vrkHKiFsGN25oHmcLYQlu8dydgYfKZA5OpCtLvN1tlwgrBobkLcek7yTIWm7TeU-Noz2BvETsYHG3xvf5vxNDC0OiPaFb-xPP34"
        val hostSignature =
            "H6wsNZx741YcRqk1BvYu6H_3cQg4Sw0AXby0Z8620pdb_8heHLbsM-xwkAEly0OTT__RAGjRvrZug-EM_2c2DQ"

        assertTrue(Ed25519Verifier.isValidPublicKey(hostPublicKey))
        assertTrue(Ed25519Verifier.isValidSignature(hostSignature))
        assertTrue(
            AccountConnectPairCodec.verifyHostSignature(
                hostPublicKeyBase64Url = hostPublicKey,
                signatureBase64Url = hostSignature,
                requestId = requestId,
                toDeviceId = toDeviceId,
                fromDeviceId = fromDeviceId,
                clientPubKey = clientPubKey,
                serverPubKey = serverPubKey,
                ciphertext = ciphertext,
            ),
        )

        // Tampered ciphertext MUST fail signature verification
        val tamperedCiphertext = ciphertext.dropLast(1) + if (ciphertext.endsWith("4")) "5" else "4"
        assertFalse(
            AccountConnectPairCodec.verifyHostSignature(
                hostPublicKeyBase64Url = hostPublicKey,
                signatureBase64Url = hostSignature,
                requestId = requestId,
                toDeviceId = toDeviceId,
                fromDeviceId = fromDeviceId,
                clientPubKey = clientPubKey,
                serverPubKey = serverPubKey,
                ciphertext = tamperedCiphertext,
            ),
        )

        // Wrong host public key (MITM) MUST fail signature verification
        val wrongHostPubKey = "A".repeat(43)
        assertFalse(
            AccountConnectPairCodec.verifyHostSignature(
                hostPublicKeyBase64Url = wrongHostPubKey,
                signatureBase64Url = hostSignature,
                requestId = requestId,
                toDeviceId = toDeviceId,
                fromDeviceId = fromDeviceId,
                clientPubKey = clientPubKey,
                serverPubKey = serverPubKey,
                ciphertext = ciphertext,
            ),
        )

        // Decrypt Stage 1 ciphertext and verify self-hosted trustDomain + pin preservation
        val clientPriv = DevicePairCrypto.decodePrivateKeyPkcs8(clientPrivPkcs8)
        val keys = DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey = clientPriv,
            peerPublicKeyBase64Url = serverPubKey,
            requestId = requestId,
            fromDeviceId = fromDeviceId,
            toDeviceId = toDeviceId,
        )
        try {
            assertEquals("090-363", keys.sasCode)
            val payload = DevicePairCrypto.decryptPeerShareEnvelope(
                key = keys.keyBtoA,
                ciphertextBase64Url = ciphertext,
                requestId = requestId,
                fromDeviceId = fromDeviceId,
                toDeviceId = toDeviceId,
                direction = "b2a",
            )
            assertEquals(1, payload.v)
            assertEquals("https://relay.selfhosted.example", payload.origin)
            assertEquals("SelfHostedSecretPskToken1234567890", payload.token)
            assertEquals("Office Mac Studio", payload.name)
            assertEquals("https://relay.selfhosted.example", payload.relayV2?.relayUrl)
            assertEquals("abcdefghijklmnopqrstuvwx23", payload.relayV2?.hostId)
            assertEquals("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_", payload.relayV2?.pin)
            assertEquals("self-hosted", payload.relayV2?.trustDomain)
        } finally {
            keys.clear()
        }
    }

    @Test
    fun `rejects tampered signature bits non-canonical S and malformed keys`() {
        val kpg = KeyPairGenerator.getInstance("Ed25519")
        val kp = kpg.generateKeyPair()
        val rawPub = kp.public.encoded.takeLast(32).toByteArray()
        val msg = "codexhost-account-connect-pair-v1\nreq\nto\nfrom\ncpub\nspub\nct".toByteArray(Charsets.UTF_8)
        val sig = Signature.getInstance("Ed25519").apply {
            initSign(kp.private)
            update(msg)
        }.sign()

        val pubB64 = Base64.getUrlEncoder().withoutPadding().encodeToString(rawPub)
        val sigB64 = Base64.getUrlEncoder().withoutPadding().encodeToString(sig)
        assertTrue(Ed25519Verifier.verifyBase64Url(pubB64, sigB64, msg))

        // Flip 1 bit in signature
        val flipped = sig.copyOf().also { it[10] = (it[10].toInt() xor 0x01).toByte() }
        assertFalse(Ed25519Verifier.verify(rawPub, flipped, msg))

        // Non-canonical S >= L (all 0xFF in S)
        val highS = sig.copyOf().also { for (i in 32 until 64) it[i] = 0xFF.toByte() }
        assertFalse(Ed25519Verifier.verify(rawPub, highS, msg))

        // Invalid lengths & base64url strings
        assertFalse(Ed25519Verifier.isValidPublicKey(null))
        assertFalse(Ed25519Verifier.isValidPublicKey("too_short"))
        assertFalse(Ed25519Verifier.isValidPublicKey("A".repeat(42) + "="))
        assertFalse(Ed25519Verifier.verify(ByteArray(31), sig, msg))
        assertFalse(Ed25519Verifier.verify(rawPub, ByteArray(63), msg))
    }

    private fun hexToBytes(hex: String): ByteArray {
        val clean = hex.trim()
        val out = ByteArray(clean.length / 2)
        for (i in out.indices) {
            out[i] = clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }
}
