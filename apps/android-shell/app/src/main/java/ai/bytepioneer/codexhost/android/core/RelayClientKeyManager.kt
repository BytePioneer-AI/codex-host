package ai.bytepioneer.codexhost.android.core

import java.net.InetSocketAddress
import java.net.Socket
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager

/** Process-local cache binding a user-selected mTLS identity to one paired host and relay origin. */
internal class RelayClientCertificateStore<T : Any> {
    private data class Entry<T : Any>(val origin: Origin, val identity: T)

    private val entries = ConcurrentHashMap<String, Entry<T>>()

    fun remember(hostId: String, relayOrigin: Origin, identity: T) {
        require(relayOrigin.secure) { "Client certificates require an HTTPS/WSS origin" }
        entries[hostId] = Entry(relayOrigin, identity)
    }

    fun get(hostId: String, relayOrigin: Origin): T? =
        entries[hostId]?.takeIf { it.origin == relayOrigin }?.identity

    fun forget(hostId: String) {
        entries.remove(hostId)
    }
}

/**
 * TLS client [X509ExtendedKeyManager] strictly scoped to [expectedOrigin]'s host and port.
 * Refuses to present the selected client identity to any other endpoint.
 */
internal class RelayClientKeyManager(
    private val expectedOrigin: Origin,
    private val privateKey: PrivateKey,
    chain: Array<X509Certificate>,
) : X509ExtendedKeyManager() {
    private val certChain = chain.copyOf()

    init {
        require(expectedOrigin.secure) { "Client certificates require an HTTPS/WSS origin" }
        require(certChain.isNotEmpty()) { "Client certificate chain must not be empty" }
    }

    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? =
        if (matchesKeyTypes(keyType?.let { arrayOf(it) }) && matchesIssuers(issuers)) {
            arrayOf(ALIAS)
        } else {
            null
        }

    override fun chooseClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? {
        val (host, port) = extractPeer(socket) ?: return null
        return selectAlias(host, port, keyType, issuers)
    }

    override fun chooseEngineClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        engine: SSLEngine?,
    ): String? {
        val host = engine?.peerHost ?: return null
        val port = engine.peerPort
        if (port <= 0) return null
        return selectAlias(host, port, keyType, issuers)
    }

    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null

    override fun chooseServerAlias(
        keyType: String?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? = null

    override fun getCertificateChain(alias: String?): Array<X509Certificate>? =
        if (alias == ALIAS) certChain.copyOf() else null

    override fun getPrivateKey(alias: String?): PrivateKey? =
        if (alias == ALIAS) privateKey else null

    private fun extractPeer(socket: Socket?): Pair<String, Int>? = extractRelayPeer(socket)

    private fun selectAlias(
        host: String,
        port: Int,
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
    ): String? {
        if (!expectedOrigin.matchesClientCertRequest(host, port)) return null
        if (!matchesKeyTypes(keyType)) return null
        if (!matchesIssuers(issuers)) return null
        return ALIAS
    }

    private fun matchesKeyTypes(keyTypes: Array<out String>?): Boolean {
        if (keyTypes.isNullOrEmpty()) return true
        val algorithm = privateKey.algorithm
        return keyTypes.any { requested -> matchesAlgorithm(algorithm, requested) }
    }

    private fun matchesAlgorithm(keyAlgorithm: String, requested: String): Boolean {
        if (keyAlgorithm.equals(requested, ignoreCase = true)) return true
        val isEcKey = keyAlgorithm.equals("EC", ignoreCase = true) ||
            keyAlgorithm.equals("ECDSA", ignoreCase = true)
        if (isEcKey && (requested.equals("EC", ignoreCase = true) ||
                requested.equals("ECDSA", ignoreCase = true) ||
                requested.startsWith("EC_", ignoreCase = true))
        ) {
            return true
        }
        return false
    }

    private fun matchesIssuers(issuers: Array<out Principal>?): Boolean {
        if (issuers.isNullOrEmpty()) return true
        return certChain.any { cert ->
            issuers.any { issuer ->
                issuer == cert.issuerX500Principal || issuer == cert.subjectX500Principal
            }
        }
    }

    companion object {
        internal const val ALIAS = "relay-client"
    }
}

internal fun extractRelayPeer(socket: Socket?): Pair<String, Int>? {
    val session = (socket as? SSLSocket)?.handshakeSession
    val sessionHost = session?.peerHost
    val sessionPort = session?.peerPort ?: -1
    if (!sessionHost.isNullOrBlank() && sessionPort > 0) {
        return sessionHost to sessionPort
    }
    val remote = socket?.remoteSocketAddress as? InetSocketAddress ?: return null
    val host = remote.hostString
    val port = remote.port
    if (host.isNullOrBlank() || port <= 0) return null
    return host to port
}

/**
 * TLS client [X509ExtendedKeyManager] strictly scoped to [expectedOrigin]'s host and port
 * that lazily resolves an identity at most once per instance when no cached certificate exists.
 */
internal class LazyRelayClientKeyManager(
    private val expectedOrigin: Origin,
    initialManager: RelayClientKeyManager? = null,
    private val resolveManager: (keyTypes: Array<out String>?, issuers: Array<out Principal>?) -> RelayClientKeyManager?,
) : X509ExtendedKeyManager() {
    private val lock = Any()

    @Volatile
    private var delegate: RelayClientKeyManager? = initialManager
    private var prompted = false

    init {
        require(expectedOrigin.secure) { "Client certificates require an HTTPS/WSS origin" }
    }

    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? =
        delegate?.getClientAliases(keyType, issuers)

    override fun chooseClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? {
        val (host, port) = extractRelayPeer(socket) ?: return null
        if (!expectedOrigin.matchesClientCertRequest(host, port)) return null
        return ensureDelegate(keyType, issuers)?.chooseClientAlias(keyType, issuers, socket)
    }

    override fun chooseEngineClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        engine: SSLEngine?,
    ): String? {
        val host = engine?.peerHost ?: return null
        val port = engine.peerPort
        if (port <= 0 || !expectedOrigin.matchesClientCertRequest(host, port)) return null
        return ensureDelegate(keyType, issuers)?.chooseEngineClientAlias(keyType, issuers, engine)
    }

    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null

    override fun chooseServerAlias(
        keyType: String?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? = null

    override fun getCertificateChain(alias: String?): Array<X509Certificate>? =
        delegate?.getCertificateChain(alias)

    override fun getPrivateKey(alias: String?): PrivateKey? =
        delegate?.getPrivateKey(alias)

    private fun ensureDelegate(
        keyTypes: Array<out String>?,
        issuers: Array<out Principal>?,
    ): RelayClientKeyManager? {
        delegate?.let { return it }
        synchronized(lock) {
            delegate?.let { return it }
            if (prompted) return null
            prompted = true
            return resolveManager(keyTypes, issuers)?.also { delegate = it }
        }
    }
}

internal fun systemDefaultTrustManager(): X509TrustManager {
    val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
    factory.init(null as KeyStore?)
    return factory.trustManagers.filterIsInstance<X509TrustManager>().first()
}
