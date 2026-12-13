package ai.bytepioneer.codexhost.android.core

import java.net.URI
import java.net.URLDecoder
import java.util.Base64
import java.util.Locale

internal class PairingLink(
    val origin: Origin,
    val token: String,
    val relayV2: RelayV2Profile? = null,
    val suggestedName: String? = null,
) {
    val isRelayV2: Boolean get() = relayV2 != null

    val manualAddress: String
        get() = relayV2?.buildUrl(origin, key = null, name = suggestedName) ?: origin.address

    val defaultDisplayName: String
        get() {
            val cleanSuggested = suggestedName?.trim().orEmpty()
            if (cleanSuggested.isNotEmpty()) return cleanSuggested.take(MAX_HOST_NAME_LENGTH)
            val v2 = relayV2 ?: return origin.socketHost
            val shortHost = v2.hostId.take(6)
            return "${origin.socketHost} · $shortHost"
        }

    private companion object {
        private const val MAX_HOST_NAME_LENGTH = 80
    }
}

internal object PairingLinkParser {
    private const val OFFICIAL_WEB_ENTRY_HOST = "app.chost.dev"
    private const val OFFICIAL_RELAY_V2_URL = "https://ws.chost.dev"
    private const val BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
    private const val TIER1C_PREFIX = "2."
    private const val TIER1C_RAW_BYTES = 48
    private const val TIER1C_HOST_BYTES = 16
    private val TIER1C_PAYLOAD_PATTERN = Regex("^[A-Za-z0-9_-]{64}$")
    private val COMPACT_HOST_ID_PATTERN = Regex("^[a-z2-7]{26}$")
    private val V2_HOST_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,128}$")

    fun parse(text: String, manualToken: String = ""): PairingLink? = try {
        parseLink(URI(text.trim()), manualToken.trim())
    } catch (_: Exception) {
        null
    }

    private fun parseLink(uri: URI, manualToken: String): PairingLink? {
        val origin = Origin.parseUri(uri) ?: return null
        val rawFragment = uri.rawFragment.orEmpty()

        if (rawFragment.isNotEmpty()) {
            if (isTier1CCompactCandidate(rawFragment)) {
                return parseTier1CCompactRelayV2(uri, origin, rawFragment, manualToken)
            }
            if (isCompactRelayV2Candidate(rawFragment)) {
                return parseCompactRelayV2(uri, origin, rawFragment, manualToken)
            }
            val fields = parseFragmentFields(rawFragment) ?: return null
            if (fields.containsKey("v")) {
                return parseRelayV2(uri, origin, fields, manualToken)
            }
            val fragmentToken = fields["token"]
            if (manualToken.isNotEmpty() && fragmentToken != null && manualToken != fragmentToken) return null
            val token = fragmentToken ?: manualToken
            if (!isToken(token)) return null
            return PairingLink(origin, token)
        }

        if (!isToken(manualToken)) return null
        return PairingLink(origin, manualToken)
    }

    private fun parseFragmentFields(rawFragment: String): Map<String, String>? {
        val result = LinkedHashMap<String, String>()
        for (field in rawFragment.split('&')) {
            if (field.isEmpty()) continue
            val eq = field.indexOf('=')
            val rawName = if (eq >= 0) field.substring(0, eq) else field
            val rawValue = if (eq >= 0) field.substring(eq + 1) else ""
            val name = decodeField(rawName) ?: return null
            val value = decodeField(rawValue) ?: return null
            if (name in result) return null
            result[name] = value
        }
        return result
    }

    private fun decodeField(raw: String): String? {
        val decoded = try {
            URLDecoder.decode(raw, "UTF-8")
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (decoded.any { it.isISOControl() || it == '\uFFFD' }) return null
        return decoded
    }

    private fun parseRelayV2(
        uri: URI,
        origin: Origin,
        fields: Map<String, String>,
        manualToken: String,
    ): PairingLink? {
        if (fields["v"] != "2") return null
        val rawRelay = fields["relay"]?.trim().orEmpty()
        val relayUrl = normalizeRelayUrl(rawRelay) ?: return null
        val hostId = fields["host"]?.trim().orEmpty()
        if (!V2_HOST_ID_PATTERN.matches(hostId)) return null

        val fragmentKey = fields["key"]
        if (manualToken.isNotEmpty() && fragmentKey != null && manualToken != fragmentKey) return null
        val key = fragmentKey ?: manualToken
        if (!isToken(key)) return null

        val rawPin = fields["pin"]?.trim()
        val pin = when {
            rawPin == null -> null
            SpkiPinVerifier.isValidPin(rawPin) -> rawPin
            else -> return null
        }

        val suggestedName = fields["name"]?.trim()?.takeIf { it.isNotEmpty() }?.take(80)
        val entryPath = normalizeSafeEntryPath(uri.rawPath) ?: return null
        return PairingLink(
            origin = origin,
            token = key,
            relayV2 = RelayV2Profile(
                relayUrl = relayUrl,
                hostId = hostId,
                entryPath = entryPath,
                pin = pin,
            ),
            suggestedName = suggestedName,
        )
    }

    private fun isTier1CCompactCandidate(rawFragment: String): Boolean {
        val firstSegment = rawFragment.substringBefore('&')
        return firstSegment.startsWith(TIER1C_PREFIX) && '=' !in firstSegment
    }

    private fun parseTier1CCompactRelayV2(
        uri: URI,
        origin: Origin,
        rawFragment: String,
        manualToken: String,
    ): PairingLink? {
        val amp = rawFragment.indexOf('&')
        val firstSegment = if (amp >= 0) rawFragment.substring(0, amp) else rawFragment
        val payload = firstSegment.removePrefix(TIER1C_PREFIX)
        if (!TIER1C_PAYLOAD_PATTERN.matches(payload)) return null

        val decoded = try {
            Base64.getUrlDecoder().decode(payload)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (decoded.size != TIER1C_RAW_BYTES) return null

        val hostId = encodeBase32Lower(decoded.copyOfRange(0, TIER1C_HOST_BYTES))
        val key = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(decoded.copyOfRange(TIER1C_HOST_BYTES, TIER1C_RAW_BYTES))
        if (!isToken(key)) return null
        if (manualToken.isNotEmpty() && manualToken != key) return null

        val fields = if (amp >= 0) {
            parseFragmentFields(rawFragment.substring(amp + 1)) ?: return null
        } else {
            emptyMap()
        }

        val entryPath = normalizeSafeEntryPath(uri.rawPath) ?: return null
        val relayUrl = if ("r" in fields) {
            normalizeCompactRelayParam(fields["r"].orEmpty()) ?: return null
        } else {
            defaultRelayUrl(origin, entryPath)
        }

        val rawPin = fields["p"]?.trim()
        val pin = when {
            rawPin == null -> null
            SpkiPinVerifier.isValidPin(rawPin) -> rawPin
            else -> return null
        }

        val suggestedName = fields["n"]?.trim()?.takeIf { it.isNotEmpty() }?.take(80)
        return PairingLink(
            origin = origin,
            token = key,
            relayV2 = RelayV2Profile(
                relayUrl = relayUrl,
                hostId = hostId,
                entryPath = entryPath,
                pin = pin,
            ),
            suggestedName = suggestedName,
        )
    }

    private fun normalizeCompactRelayParam(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.startsWith('/')) return null
        val withScheme = if ("://" in trimmed) trimmed else "https://$trimmed"
        return normalizeRelayUrl(withScheme)
    }

    private fun defaultRelayUrl(origin: Origin, entryPath: String): String =
        if (origin.secure && origin.url.host == OFFICIAL_WEB_ENTRY_HOST && origin.url.port == 443) {
            OFFICIAL_RELAY_V2_URL
        } else {
            val basePath = entryPath.trimEnd('/')
            "${origin.address}$basePath"
        }

    private fun encodeBase32Lower(bytes: ByteArray): String {
        val out = StringBuilder((bytes.size * 8 + 4) / 5)
        var bits = 0
        var value = 0
        for (byte in bytes) {
            value = (value shl 8) or (byte.toInt() and 0xFF)
            bits += 8
            while (bits >= 5) {
                bits -= 5
                out.append(BASE32_ALPHABET[(value ushr bits) and 0x1F])
            }
            value = value and ((1 shl bits) - 1)
        }
        if (bits > 0) {
            out.append(BASE32_ALPHABET[(value shl (5 - bits)) and 0x1F])
        }
        return out.toString()
    }

    private fun isCompactRelayV2Candidate(rawFragment: String): Boolean {
        if ('=' in rawFragment || '&' in rawFragment) return false
        val dot = rawFragment.indexOf('.')
        if (dot <= 0) return false
        val hostId = decodeField(rawFragment.substring(0, dot)) ?: return false
        return COMPACT_HOST_ID_PATTERN.matches(hostId)
    }

    private fun parseCompactRelayV2(
        uri: URI,
        origin: Origin,
        rawFragment: String,
        manualToken: String,
    ): PairingLink? {
        val dot = rawFragment.indexOf('.')
        val hostId = decodeField(rawFragment.substring(0, dot)) ?: return null
        val fragmentKey = decodeField(rawFragment.substring(dot + 1)) ?: return null
        if (!isToken(fragmentKey)) return null
        if (manualToken.isNotEmpty() && manualToken != fragmentKey) return null

        val entryPath = normalizeSafeEntryPath(uri.rawPath) ?: return null
        val relayUrl = defaultRelayUrl(origin, entryPath)
        return PairingLink(
            origin = origin,
            token = fragmentKey,
            relayV2 = RelayV2Profile(
                relayUrl = relayUrl,
                hostId = hostId,
                entryPath = entryPath,
                pin = null,
            ),
        )
    }

    private fun normalizeRelayUrl(raw: String): String? {
        if (raw.isEmpty() || raw.length > 1024 || raw.any { it.isWhitespace() || it.isISOControl() }) return null
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return null
        }
        if (uri.rawQuery != null || uri.rawFragment != null) return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        val normalizedScheme = when (scheme) {
            "https", "wss" -> "https"
            "http", "ws" -> "http"
            else -> return null
        }
        val httpUri = if (scheme == normalizedScheme) {
            uri
        } else {
            try {
                URI("$normalizedScheme:${uri.rawSchemeSpecificPart}")
            } catch (_: Exception) {
                return null
            }
        }
        val relayOrigin = Origin.parseUri(httpUri) ?: return null
        val safePath = normalizeSafeRelayPath(uri.rawPath) ?: return null
        return "${relayOrigin.address}$safePath"
    }

    private fun normalizeSafeEntryPath(rawPath: String?): String? {
        val path = rawPath.orEmpty()
        if (path.any { it.isISOControl() || it == '\\' }) return null
        return normalizeRelayEntryPath(path)
    }

    private fun normalizeSafeRelayPath(rawPath: String?): String? {
        val path = rawPath.orEmpty()
        if (path.any { it.isISOControl() || it == '\\' }) return null
        if (path.isEmpty() || path == "/") return ""
        val withLeading = if (path.startsWith('/')) path else "/$path"
        return withLeading.trimEnd('/')
    }
}

internal fun isToken(token: String): Boolean =
    token.length in 1..4096 && token.none { it.isWhitespace() || it.isISOControl() || it == '\uFFFD' }
