package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PublicKey
import java.security.cert.Certificate
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.net.ssl.HandshakeCompletedListener
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLEngineResult
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSessionContext
import javax.net.ssl.SSLSocket
import javax.security.auth.x500.X500Principal
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayClientKeyManagerTest {
    private val relayOrigin = Origin.parse("https://relay.example.com:8443")!!
    private val keyPair = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()
    private val issuer = X500Principal("CN=Relay Client CA")
    private val otherIssuer = X500Principal("CN=Other CA")
    private val cert = stubCertificate(keyPair.public, issuer)

    @Test
    fun `store scopes remembered client identity by hostId and exact relay origin`() {
        val store = RelayClientCertificateStore<String>()
        val otherPort = Origin.parse("https://relay.example.com:9443")!!

        store.remember("host-1", relayOrigin, "cert-1")
        assertEquals("cert-1", store.get("host-1", relayOrigin))
        assertNull(store.get("host-2", relayOrigin))
        assertNull(store.get("host-1", otherPort))

        store.forget("host-1")
        assertNull(store.get("host-1", relayOrigin))

        assertTrue(
            runCatching {
                store.remember("host-1", Origin.parse("http://relay.example.com:8443")!!, "cert-1")
            }.isFailure,
        )
    }

    @Test
    fun `key manager presents identity only for matching host port key type and issuer`() {
        val manager = RelayClientKeyManager(relayOrigin, keyPair.private, arrayOf(cert))

        val matchingSocket = stubSslSocket("relay.example.com", 8443)
        assertEquals(
            RelayClientKeyManager.ALIAS,
            manager.chooseClientAlias(arrayOf("EC"), arrayOf(issuer), matchingSocket),
        )
        assertEquals(
            RelayClientKeyManager.ALIAS,
            manager.chooseClientAlias(arrayOf("EC_EC"), null, matchingSocket),
        )
        assertNull(manager.chooseClientAlias(arrayOf("RSA"), arrayOf(issuer), matchingSocket))
        assertNull(manager.chooseClientAlias(arrayOf("EC"), arrayOf(otherIssuer), matchingSocket))
        assertNull(manager.chooseClientAlias(arrayOf("EC"), arrayOf(issuer), stubSslSocket("relay.example.com", 443)))
        assertNull(manager.chooseClientAlias(arrayOf("EC"), arrayOf(issuer), stubSslSocket("evil.example.com", 8443)))

        assertEquals(
            RelayClientKeyManager.ALIAS,
            manager.chooseEngineClientAlias(arrayOf("EC"), arrayOf(issuer), stubSslEngine("relay.example.com", 8443)),
        )
        assertNull(
            manager.chooseEngineClientAlias(arrayOf("EC"), arrayOf(issuer), stubSslEngine("evil.example.com", 8443)),
        )

        assertSame(keyPair.private, manager.getPrivateKey(RelayClientKeyManager.ALIAS))
        assertArrayEquals(arrayOf(cert), manager.getCertificateChain(RelayClientKeyManager.ALIAS))
        assertNull(manager.getPrivateKey("other"))
        assertNull(manager.getCertificateChain("other"))
        assertNull(manager.chooseServerAlias("EC", null, matchingSocket))
        assertNull(manager.getServerAliases("EC", null))

        assertTrue(
            runCatching {
                RelayClientKeyManager(Origin.parse("http://relay.example.com:8443")!!, keyPair.private, arrayOf(cert))
            }.isFailure,
        )
        assertTrue(
            runCatching {
                RelayClientKeyManager(relayOrigin, keyPair.private, emptyArray())
            }.isFailure,
        )
    }

    private fun stubSslSocket(peerHost: String, peerPort: Int): SSLSocket = object : SSLSocket() {
        private val session = stubSession(peerHost, peerPort)
        override fun getHandshakeSession(): SSLSession = session
        override fun getSession(): SSLSession = session
        override fun getSupportedCipherSuites(): Array<String> = emptyArray()
        override fun getEnabledCipherSuites(): Array<String> = emptyArray()
        override fun setEnabledCipherSuites(suites: Array<out String>?) = Unit
        override fun getSupportedProtocols(): Array<String> = emptyArray()
        override fun getEnabledProtocols(): Array<String> = emptyArray()
        override fun setEnabledProtocols(protocols: Array<out String>?) = Unit
        override fun addHandshakeCompletedListener(listener: HandshakeCompletedListener?) = Unit
        override fun removeHandshakeCompletedListener(listener: HandshakeCompletedListener?) = Unit
        override fun startHandshake() = Unit
        override fun setUseClientMode(mode: Boolean) = Unit
        override fun getUseClientMode(): Boolean = true
        override fun setNeedClientAuth(need: Boolean) = Unit
        override fun getNeedClientAuth(): Boolean = false
        override fun setWantClientAuth(want: Boolean) = Unit
        override fun getWantClientAuth(): Boolean = false
        override fun setEnableSessionCreation(flag: Boolean) = Unit
        override fun getEnableSessionCreation(): Boolean = true
    }

    private fun stubSslEngine(host: String, port: Int): SSLEngine = object : SSLEngine(host, port) {
        override fun wrap(srcs: Array<out ByteBuffer>?, offset: Int, length: Int, dst: ByteBuffer?): SSLEngineResult =
            throw UnsupportedOperationException()
        override fun unwrap(src: ByteBuffer?, dsts: Array<out ByteBuffer>?, offset: Int, length: Int): SSLEngineResult =
            throw UnsupportedOperationException()
        override fun getDelegatedTask(): Runnable? = null
        override fun closeInbound() = Unit
        override fun isInboundDone(): Boolean = false
        override fun closeOutbound() = Unit
        override fun isOutboundDone(): Boolean = false
        override fun getSupportedCipherSuites(): Array<String> = emptyArray()
        override fun getEnabledCipherSuites(): Array<String> = emptyArray()
        override fun setEnabledCipherSuites(suites: Array<out String>?) = Unit
        override fun getSupportedProtocols(): Array<String> = emptyArray()
        override fun getEnabledProtocols(): Array<String> = emptyArray()
        override fun setEnabledProtocols(protocols: Array<out String>?) = Unit
        override fun getSession(): SSLSession = stubSession(host, port)
        override fun beginHandshake() = Unit
        override fun getHandshakeStatus(): SSLEngineResult.HandshakeStatus = SSLEngineResult.HandshakeStatus.NOT_HANDSHAKING
        override fun setUseClientMode(mode: Boolean) = Unit
        override fun getUseClientMode(): Boolean = true
        override fun setNeedClientAuth(need: Boolean) = Unit
        override fun getNeedClientAuth(): Boolean = false
        override fun setWantClientAuth(want: Boolean) = Unit
        override fun getWantClientAuth(): Boolean = false
        override fun setEnableSessionCreation(flag: Boolean) = Unit
        override fun getEnableSessionCreation(): Boolean = true
    }

    private fun stubSession(host: String, port: Int): SSLSession = object : SSLSession {
        override fun getPeerHost(): String = host
        override fun getPeerPort(): Int = port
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
        override fun getPeerCertificates(): Array<Certificate> = emptyArray()
        override fun getLocalCertificates(): Array<Certificate>? = null
        @Suppress("DEPRECATION")
        override fun getPeerCertificateChain(): Array<javax.security.cert.X509Certificate> = emptyArray()
        override fun getPeerPrincipal(): Principal? = null
        override fun getLocalPrincipal(): Principal? = null
        override fun getCipherSuite(): String = "TLS_AES_256_GCM_SHA384"
        override fun getProtocol(): String = "TLSv1.3"
        override fun getPacketBufferSize(): Int = 16384
        override fun getApplicationBufferSize(): Int = 16384
    }

    private fun stubCertificate(publicKey: PublicKey, issuerPrincipal: X500Principal): X509Certificate =
        object : X509Certificate() {
            override fun getPublicKey(): PublicKey = publicKey
            override fun getIssuerX500Principal(): X500Principal = issuerPrincipal
            override fun getSubjectX500Principal(): X500Principal = X500Principal("CN=Android Client")
            override fun getEncoded(): ByteArray = byteArrayOf()
            override fun verify(key: PublicKey?) = Unit
            override fun verify(key: PublicKey?, sigProvider: String?) = Unit
            override fun toString(): String = "StubClientX509Certificate"
            override fun hasUnsupportedCriticalExtension(): Boolean = false
            override fun getCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
            override fun getNonCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
            override fun getExtensionValue(oid: String?): ByteArray? = null
            override fun checkValidity() = Unit
            override fun checkValidity(date: Date?) = Unit
            override fun getVersion(): Int = 3
            override fun getSerialNumber(): BigInteger = BigInteger.ONE
            @Suppress("DEPRECATION")
            override fun getIssuerDN(): Principal = issuerPrincipal
            @Suppress("DEPRECATION")
            override fun getSubjectDN(): Principal = X500Principal("CN=Android Client")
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
