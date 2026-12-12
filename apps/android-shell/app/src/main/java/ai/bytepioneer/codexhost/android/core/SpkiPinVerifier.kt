package ai.bytepioneer.codexhost.android.core

import java.security.MessageDigest
import java.security.cert.X509Certificate
import java.util.Base64

internal object SpkiPinVerifier {
    private val PIN_PATTERN = Regex("^[A-Za-z0-9_-]{43}$")

    fun isValidPin(pin: String): Boolean = PIN_PATTERN.matches(pin)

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
        if (relayOrigin == null || expectedPin == null) return false
        val errorOrigin = parseTlsOrigin(errorUrl) ?: return false
        if (errorOrigin != relayOrigin) return false
        return matches(certificate, expectedPin)
    }
}
