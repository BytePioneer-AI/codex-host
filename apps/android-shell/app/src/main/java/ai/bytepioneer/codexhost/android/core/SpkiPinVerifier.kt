package ai.bytepioneer.codexhost.android.core

import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.X509TrustManager

internal object SpkiPinVerifier {
    private const val OFFICIAL_RELAY_V2_HOST = "ws.chost.dev"
    private const val OFFICIAL_RELAY_V2_NODE_DOMAIN_SUFFIX = ".n.chost.dev"
    private val PIN_PATTERN = Regex("^[A-Za-z0-9_-]{43}$")

    fun isValidPin(pin: String): Boolean = PIN_PATTERN.matches(pin)

    /** Official relay endpoints always rely on platform CA verification rather than custom SPKI pin trust. */
    fun allowsCustomPinTrust(relayOrigin: Origin?): Boolean {
        if (relayOrigin == null || !relayOrigin.secure) return false
        val host = relayOrigin.url.host
        return !host.equals(OFFICIAL_RELAY_V2_HOST, ignoreCase = true) &&
            !host.endsWith(OFFICIAL_RELAY_V2_NODE_DOMAIN_SUFFIX, ignoreCase = true)
    }

    fun computePin(certificate: X509Certificate): String =
        computePinFromSpki(certificate.publicKey.encoded)

    fun computePinFromSpki(spkiDer: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(spkiDer)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
    }

    fun matches(certificate: X509Certificate?, expectedPin: String?): Boolean {
        if (certificate == null || expectedPin == null || !isValidPin(expectedPin)) return false
        val actual = runCatching { computePin(certificate) }.getOrNull() ?: return false
        return MessageDigest.isEqual(
            actual.toByteArray(Charsets.UTF_8),
            expectedPin.toByteArray(Charsets.UTF_8),
        )
    }

    fun createPinnedTrustManager(expectedPin: String): X509TrustManager {
        require(isValidPin(expectedPin)) { "Invalid SPKI pin" }
        return object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                throw CertificateException("Client certificates are not supported")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                val leaf = chain?.firstOrNull()
                    ?: throw CertificateException("Missing server certificate")
                if (!matches(leaf, expectedPin)) {
                    throw CertificateException("Server certificate SPKI pin mismatch")
                }
                leaf.checkValidity()
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
    }

    fun createPinnedHostnameVerifier(expectedOrigin: Origin, expectedPin: String): HostnameVerifier {
        require(allowsCustomPinTrust(expectedOrigin)) {
            "SPKI pinning is only supported for non-official HTTPS/WSS origins"
        }
        require(isValidPin(expectedPin)) { "Invalid SPKI pin" }
        return HostnameVerifier { hostname, session ->
            val hostMatches = hostname.equals(expectedOrigin.url.host, ignoreCase = true) ||
                hostname.equals(expectedOrigin.socketHost, ignoreCase = true)
            if (!hostMatches) return@HostnameVerifier false
            val leaf = runCatching { session.peerCertificates.firstOrNull() as? X509Certificate }
                .getOrNull()
            matches(leaf, expectedPin)
        }
    }

    fun parseTlsOrigin(rawUrl: String?): Origin? {
        if (rawUrl.isNullOrBlank()) return null
        val normalized = when {
            rawUrl.startsWith("wss://", ignoreCase = true) -> "https://${rawUrl.substring(6)}"
            rawUrl.startsWith("ws://", ignoreCase = true) -> "http://${rawUrl.substring(5)}"
            else -> rawUrl
        }
        return Origin.parse(normalized)
    }

    fun shouldProceedPinnedSslError(
        errorUrl: String?,
        certificate: X509Certificate?,
        relayOrigin: Origin?,
        expectedPin: String?,
    ): Boolean {
        if (!allowsCustomPinTrust(relayOrigin) || expectedPin == null) return false
        val errorOrigin = parseTlsOrigin(errorUrl) ?: return false
        if (errorOrigin != relayOrigin) return false
        return matches(certificate, expectedPin)
    }
}
