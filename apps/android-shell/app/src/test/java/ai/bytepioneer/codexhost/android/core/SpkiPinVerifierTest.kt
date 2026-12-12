package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PublicKey
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SpkiPinVerifierTest {
    private val keyA = generateEcPublicKey()
    private val keyB = generateEcPublicKey()
    private val certA = stubCertificate(keyA)
    private val certB = stubCertificate(keyB)

    @Test fun `validates base64url 43-character SHA-256 SPKI pin format`() {
        val computed = SpkiPinVerifier.computePin(certA)
        assertEquals(43, computed.length)
        assertTrue(SpkiPinVerifier.isValidPin(computed))

        assertFalse(SpkiPinVerifier.isValidPin(""))
        assertFalse(SpkiPinVerifier.isValidPin("short"))
        assertFalse(SpkiPinVerifier.isValidPin("${computed}="))
        assertFalse(SpkiPinVerifier.isValidPin(computed.dropLast(1) + "+"))
        assertFalse(SpkiPinVerifier.isValidPin(computed.dropLast(1) + "/"))
    }

    @Test fun `matches certificate SPKI SHA-256 pin strictly`() {
        val pinA = SpkiPinVerifier.computePin(certA)
        assertTrue(SpkiPinVerifier.matches(certA, pinA))
        assertFalse(SpkiPinVerifier.matches(certB, pinA))
        assertFalse(SpkiPinVerifier.matches(null, pinA))
        assertFalse(SpkiPinVerifier.matches(certA, null))
        assertFalse(SpkiPinVerifier.matches(certA, "invalid-pin"))
    }

    @Test fun `only proceeds pinned SSL error when origin and SPKI pin both match`() {
        val relayOrigin = Origin.parse("https://203.0.113.10:18443")!!
        val pinA = SpkiPinVerifier.computePin(certA)

        assertTrue(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "https://203.0.113.10:18443/",
                certificate = certA,
                relayOrigin = relayOrigin,
                expectedPin = pinA,
            ),
        )
        assertTrue(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "wss://203.0.113.10:18443/v2/connect/aaaaaaaaaaaaaaaaaaaaaaaaaa",
                certificate = certA,
                relayOrigin = relayOrigin,
                expectedPin = pinA,
            ),
        )

        // Wrong certificate for same IP must never proceed.
        assertFalse(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "https://203.0.113.10:18443/",
                certificate = certB,
                relayOrigin = relayOrigin,
                expectedPin = pinA,
            ),
        )
        // Foreign origin (e.g. app.chost.dev) must never bypass CA checks using a relay pin.
        assertFalse(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "https://app.chost.dev/",
                certificate = certA,
                relayOrigin = relayOrigin,
                expectedPin = pinA,
            ),
        )
        // Missing pin must never proceed.
        assertFalse(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "https://203.0.113.10:18443/",
                certificate = certA,
                relayOrigin = relayOrigin,
                expectedPin = null,
            ),
        )
    }

    private fun generateEcPublicKey(): PublicKey =
        KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair().public

    private fun stubCertificate(publicKey: PublicKey): X509Certificate = object : X509Certificate() {
        override fun getPublicKey(): PublicKey = publicKey
        override fun getEncoded(): ByteArray = byteArrayOf()
        override fun verify(key: PublicKey?) = Unit
        override fun verify(key: PublicKey?, sigProvider: String?) = Unit
        override fun toString(): String = "StubX509Certificate"
        override fun hasUnsupportedCriticalExtension(): Boolean = false
        override fun getCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
        override fun getNonCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
        override fun getExtensionValue(oid: String?): ByteArray? = null
        override fun checkValidity() = Unit
        override fun checkValidity(date: Date?) = Unit
        override fun getVersion(): Int = 3
        override fun getSerialNumber(): BigInteger = BigInteger.ONE
        @Suppress("DEPRECATION")
        override fun getIssuerDN(): Principal = object : Principal {
            override fun getName(): String = "CN=test"
        }
        @Suppress("DEPRECATION")
        override fun getSubjectDN(): Principal = object : Principal {
            override fun getName(): String = "CN=test"
        }
        override fun getNotBefore(): Date = Date(0)
        override fun getNotAfter(): Date = Date(Long.MAX_VALUE)
        override fun getTBSCertificate(): ByteArray = byteArrayOf()
        override fun getSignature(): ByteArray = byteArrayOf()
        override fun getSigAlgName(): String = "SHA256withECDSA"
        override fun getSigAlgOID(): String = "1.2.840.10045.4.3.2"
        override fun getSigAlgParams(): ByteArray? = null
        override fun getIssuerUniqueID(): BooleanArray? = null
        override fun getSubjectUniqueID(): BooleanArray? = null
        override fun getKeyUsage(): BooleanArray? = null
        override fun getBasicConstraints(): Int = -1
    }
}
