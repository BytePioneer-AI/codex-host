package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PublicKey
import java.security.cert.Certificate
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSessionContext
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

    @Test fun `pinned trust manager and hostname verifier enforce strict leaf SPKI validity and host matching`() {
        val relayOrigin = Origin.parse("https://203.0.113.10:18443")!!
        val officialRelayOrigin = Origin.parse("https://ws.chost.dev")!!
        val officialNodeOrigin = Origin.parse("https://hk-1.n.chost.dev")!!
        val pinA = SpkiPinVerifier.computePin(certA)
        val trustManager = SpkiPinVerifier.createPinnedTrustManager(pinA)

        trustManager.checkServerTrusted(arrayOf(certA), "ECDHE_ECDSA")
        assertTrue(runCatching { trustManager.checkServerTrusted(arrayOf(certB), "ECDHE_ECDSA") }.exceptionOrNull() is CertificateException)
        assertTrue(runCatching { trustManager.checkServerTrusted(emptyArray(), "ECDHE_ECDSA") }.exceptionOrNull() is CertificateException)
        assertTrue(runCatching { trustManager.checkClientTrusted(arrayOf(certA), "ECDHE_ECDSA") }.exceptionOrNull() is CertificateException)

        val expiredCertA = stubCertificate(keyA, validityError = CertificateExpiredException("expired"))
        val futureCertA = stubCertificate(keyA, validityError = CertificateNotYetValidException("not yet valid"))
        assertTrue(runCatching { trustManager.checkServerTrusted(arrayOf(expiredCertA), "ECDHE_ECDSA") }.exceptionOrNull() is CertificateExpiredException)
        assertTrue(runCatching { trustManager.checkServerTrusted(arrayOf(futureCertA), "ECDHE_ECDSA") }.exceptionOrNull() is CertificateNotYetValidException)

        assertTrue(SpkiPinVerifier.allowsCustomPinTrust(relayOrigin))
        assertTrue(SpkiPinVerifier.allowsCustomPinTrust(Origin.parse("https://198.51.100.42:8443")!!))
        assertTrue(SpkiPinVerifier.allowsCustomPinTrust(Origin.parse("https://relay.example.com:8443")!!))
        assertFalse(SpkiPinVerifier.allowsCustomPinTrust(officialRelayOrigin))
        assertFalse(SpkiPinVerifier.allowsCustomPinTrust(Origin.parse("https://WS.CHOST.DEV:443")!!))
        assertFalse(SpkiPinVerifier.allowsCustomPinTrust(officialNodeOrigin))
        assertFalse(SpkiPinVerifier.allowsCustomPinTrust(Origin.parse("https://HK-1.N.CHOST.DEV:443")!!))
        assertFalse(SpkiPinVerifier.allowsCustomPinTrust(Origin.parse("http://203.0.113.10")!!))
        assertFalse(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "https://ws.chost.dev/",
                certificate = certA,
                relayOrigin = officialRelayOrigin,
                expectedPin = pinA,
            ),
        )
        assertFalse(
            SpkiPinVerifier.shouldProceedPinnedSslError(
                errorUrl = "https://hk-1.n.chost.dev/",
                certificate = certA,
                relayOrigin = officialNodeOrigin,
                expectedPin = pinA,
            ),
        )

        val verifier = SpkiPinVerifier.createPinnedHostnameVerifier(relayOrigin, pinA)
        assertTrue(verifier.verify("203.0.113.10", stubSession(arrayOf(certA))))
        assertFalse(verifier.verify("203.0.113.10", stubSession(arrayOf(certB))))
        assertFalse(verifier.verify("app.chost.dev", stubSession(arrayOf(certA))))

        assertTrue(runCatching { SpkiPinVerifier.createPinnedTrustManager("bad-pin") }.isFailure)
        assertTrue(
            runCatching {
                SpkiPinVerifier.createPinnedHostnameVerifier(officialRelayOrigin, pinA)
            }.isFailure,
        )
        assertTrue(
            runCatching {
                SpkiPinVerifier.createPinnedHostnameVerifier(officialNodeOrigin, pinA)
            }.isFailure,
        )
        assertTrue(
            runCatching {
                SpkiPinVerifier.createPinnedHostnameVerifier(Origin.parse("http://203.0.113.10")!!, pinA)
            }.isFailure,
        )
    }

    private fun stubSession(certs: Array<Certificate>): SSLSession = object : SSLSession {
        override fun getPeerCertificates(): Array<Certificate> = certs
        override fun getId(): ByteArray = byteArrayOf()
        override fun getSessionContext(): SSLSessionContext? = null
        override fun getCreationTime(): Long = 0
        override fun getLastAccessedTime(): Long = 0
        override fun invalidate() = Unit
        override fun isValid(): Boolean = true
        override fun putValue(name: String?, value: Any?) = Unit
        override fun getValue(name: String?): Any? = null
        override fun removeValue(name: String?) = Unit
        override fun getValueNames(): Array<String> = emptyArray()
        override fun getLocalCertificates(): Array<Certificate>? = null
        @Suppress("DEPRECATION")
        override fun getPeerCertificateChain(): Array<javax.security.cert.X509Certificate> = emptyArray()
        override fun getPeerPrincipal(): Principal? = null
        override fun getLocalPrincipal(): Principal? = null
        override fun getCipherSuite(): String = "TLS_AES_256_GCM_SHA384"
        override fun getProtocol(): String = "TLSv1.3"
        override fun getPeerHost(): String = "203.0.113.10"
        override fun getPeerPort(): Int = 18443
        override fun getPacketBufferSize(): Int = 16384
        override fun getApplicationBufferSize(): Int = 16384
    }

    private fun generateEcPublicKey(): PublicKey =
        KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair().public

    private fun stubCertificate(
        publicKey: PublicKey,
        validityError: CertificateException? = null,
    ): X509Certificate = object : X509Certificate() {
        override fun getPublicKey(): PublicKey = publicKey
        override fun getEncoded(): ByteArray = byteArrayOf()
        override fun verify(key: PublicKey?) = Unit
        override fun verify(key: PublicKey?, sigProvider: String?) = Unit
        override fun toString(): String = "StubX509Certificate"
        override fun hasUnsupportedCriticalExtension(): Boolean = false
        override fun getCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
        override fun getNonCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
        override fun getExtensionValue(oid: String?): ByteArray? = null
        override fun checkValidity() {
            validityError?.let { throw it }
        }
        override fun checkValidity(date: Date?) {
            validityError?.let { throw it }
        }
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
