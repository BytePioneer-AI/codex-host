package ai.bytepioneer.codexhost.android.core

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal data class PinnedRelayNode(
    val origin: Origin,
    val pin: String,
)

internal data class AuthorizedFetchJson(
    val url: HttpUrl,
    val origin: Origin,
    val pin: String?,
    val timeoutMs: Long,
    val headers: Map<String, String>,
    val isOfficialNodesCatalog: Boolean,
)

internal data class AuthorizedWebSocket(
    val httpUrl: HttpUrl,
    val origin: Origin,
    val pin: String?,
    val protocols: List<String>,
)

internal sealed interface RelayBridgeCommand {
    data object Init : RelayBridgeCommand

    data class FetchJson(
        val requestId: String,
        val url: String,
        val pin: String?,
        val timeoutMs: Long?,
        val headers: Map<String, String>,
    ) : RelayBridgeCommand

    data class WsOpen(
        val id: String,
        val url: String,
        val pin: String?,
        val protocols: List<String>,
    ) : RelayBridgeCommand

    data class WsSendText(
        val id: String,
        val data: String,
    ) : RelayBridgeCommand

    data class WsSendBinary(
        val id: String,
        val base64Data: String,
    ) : RelayBridgeCommand

    data class WsClose(
        val id: String,
        val code: Int?,
        val reason: String?,
    ) : RelayBridgeCommand
}

internal data class CachedOfficialCatalog(
    val bodyText: String,
    val savedAtMillis: Long,
)

internal interface OfficialCatalogStore {
    fun load(): CachedOfficialCatalog?
    fun save(bodyText: String, savedAtMillis: Long)
}

internal class RelayTransportPolicy(
    private val entryOrigin: Origin,
    private val pairedRelayOrigin: Origin?,
    pairedRelayPin: String?,
    private val catalogStore: OfficialCatalogStore? = null,
    private val nowMillis: () -> Long = System::currentTimeMillis,
) {
    private val pairedPin: String? = pairedRelayPin?.takeIf(SpkiPinVerifier::isValidPin)
    private val lock = Any()
    private var sessionGeneration = 0L
    private var catalogSequence = 0L
    private var committedSequence = 0L
    private var officialNodes: Set<Origin> = emptySet()
    private var officialPinnedNodes: Set<PinnedRelayNode> = emptySet()

    init {
        restorePersistedOfficialCatalog()
    }

    data class CatalogRequest(val generation: Long, val sequence: Long)

    fun startSession() {
        synchronized(lock) { sessionGeneration++ }
    }

    fun beginCatalogRequest(): CatalogRequest = synchronized(lock) {
        CatalogRequest(sessionGeneration, ++catalogSequence)
    }

    fun currentOfficialNodes(): Set<Origin> = synchronized(lock) { officialNodes }

    fun currentOfficialPinnedNodes(): Set<PinnedRelayNode> = synchronized(lock) { officialPinnedNodes }

    fun authorizeFetchJson(
        rawUrl: String,
        rawPin: String? = null,
        rawTimeoutMs: Long? = null,
        rawHeaders: Map<String, String> = emptyMap(),
    ): AuthorizedFetchJson? {
        val parsed = parseStrictHttpsUrl(rawUrl) ?: return null
        if (parsed.rawPath !in ALLOWED_FETCH_PATHS) return null
        val pin = normalizeOptionalPin(rawPin) ?: return null
        val effectivePin = pin.value

        val isOfficialCatalog = entryOrigin == OFFICIAL_ENTRY_ORIGIN &&
            parsed.origin == OFFICIAL_ENTRY_ORIGIN &&
            parsed.rawPath == OFFICIAL_NODES_PATH &&
            effectivePin == null

        if (!isOriginAuthorized(parsed.origin, effectivePin, isOfficialCatalog)) {
            return null
        }

        val timeoutMs = clampTimeoutMs(rawTimeoutMs)
        val filteredHeaders = filterFetchHeaders(rawHeaders)
        return AuthorizedFetchJson(
            url = parsed.httpUrl,
            origin = parsed.origin,
            pin = effectivePin,
            timeoutMs = timeoutMs,
            headers = filteredHeaders,
            isOfficialNodesCatalog = isOfficialCatalog,
        )
    }

    fun authorizeOpenWebSocket(
        rawUrl: String,
        rawPin: String? = null,
        rawProtocols: List<String> = emptyList(),
    ): AuthorizedWebSocket? {
        val parsed = parseStrictWssUrl(rawUrl) ?: return null
        val pin = normalizeOptionalPin(rawPin) ?: return null
        val effectivePin = pin.value
        val validatedProtocols = validateProtocols(rawProtocols) ?: return null

        if (!isOriginAuthorized(parsed.origin, effectivePin)) {
            return null
        }

        return AuthorizedWebSocket(
            httpUrl = parsed.httpUrl,
            origin = parsed.origin,
            pin = effectivePin,
            protocols = validatedProtocols,
        )
    }

    private fun parseOfficialCatalogSnapshot(bodyText: String): Pair<Set<Origin>, Set<PinnedRelayNode>>? {
        val root = runCatching { Json.parseToJsonElement(bodyText) }.getOrNull() as? JsonObject ?: return null

        val parsedNodes = LinkedHashSet<Origin>()
        val rawNodes = root["nodes"] as? JsonArray
        if (rawNodes != null) {
            for (element in rawNodes.take(MAX_CATALOG_ENTRIES)) {
                val obj = element as? JsonObject ?: continue
                val rawUrl = obj.optString("url") ?: continue
                val origin = parseOfficialDomainNodeOrigin(rawUrl) ?: continue
                parsedNodes.add(origin)
            }
        }

        val parsedPinned = LinkedHashSet<PinnedRelayNode>()
        val rawPinned = root["pinnedNodes"] as? JsonArray
        if (rawPinned != null) {
            for (element in rawPinned.take(MAX_CATALOG_ENTRIES)) {
                val obj = element as? JsonObject ?: continue
                val rawUrl = obj.optString("url") ?: continue
                val pin = obj.optString("pin") ?: continue
                if (!SpkiPinVerifier.isValidPin(pin)) continue
                val origin = parseOfficialPinnedIpOrigin(rawUrl) ?: continue
                parsedPinned.add(PinnedRelayNode(origin = origin, pin = pin))
            }
        }
        return parsedNodes.toSet() to parsedPinned.toSet()
    }

    private fun restorePersistedOfficialCatalog() {
        if (entryOrigin != OFFICIAL_ENTRY_ORIGIN) return
        val cached = runCatching { catalogStore?.load() }.getOrNull() ?: return
        val now = nowMillis()
        if (cached.savedAtMillis <= 0L) return
        val ageMs = now - cached.savedAtMillis
        if (ageMs > CATALOG_CACHE_TTL_MS || ageMs < -CATALOG_MAX_FUTURE_SKEW_MS) return
        if (cached.bodyText.length > MAX_PERSISTED_CATALOG_BYTES) return
        val (nodes, pinned) = parseOfficialCatalogSnapshot(cached.bodyText) ?: return
        if (nodes.isEmpty() && pinned.isEmpty()) return
        synchronized(lock) {
            officialNodes = nodes
            officialPinnedNodes = pinned
        }
    }

    fun ingestOfficialNodesJson(bodyText: String, request: CatalogRequest): Boolean {
        if (entryOrigin != OFFICIAL_ENTRY_ORIGIN) return false
        val (parsedNodes, parsedPinned) = parseOfficialCatalogSnapshot(bodyText) ?: return false

        val committed = synchronized(lock) {
            if (request.generation != sessionGeneration || request.sequence < committedSequence) return@synchronized false
            committedSequence = request.sequence
            officialNodes = parsedNodes
            officialPinnedNodes = parsedPinned
            true
        }
        if (committed) {
            runCatching { catalogStore?.save(bodyText, nowMillis()) }
        }
        return committed
    }

    private fun isOriginAuthorized(origin: Origin, pin: String?, isOfficialCatalog: Boolean = false): Boolean {
        if (!origin.secure) return false
        if (origin == pairedRelayOrigin && pairedPin != null) {
            return pin != null && pinsEqual(pin, pairedPin)
        }
        return synchronized(lock) {
            if (pin != null) {
                officialPinnedNodes.any { it.origin == origin && pinsEqual(pin, it.pin) }
            } else {
                officialPinnedNodes.none { it.origin == origin } &&
                    (isOfficialCatalog || origin == pairedRelayOrigin || origin in officialNodes)
            }
        }
    }

    private data class OptionalPin(val value: String?)

    private data class ParsedStrictUrl(
        val httpUrl: HttpUrl,
        val origin: Origin,
        val rawPath: String,
    )

    companion object {
        const val OFFICIAL_ENTRY_URL: String = "https://app.chost.dev"
        val OFFICIAL_ENTRY_ORIGIN: Origin = Origin.parse(OFFICIAL_ENTRY_URL)!!
        const val OFFICIAL_NODES_PATH: String = "/v2/nodes.json"
        const val DEFAULT_FETCH_TIMEOUT_MS: Long = 10_000L
        const val MIN_FETCH_TIMEOUT_MS: Long = 1_000L
        const val MAX_FETCH_TIMEOUT_MS: Long = 30_000L
        const val CATALOG_CACHE_TTL_MS: Long = 7L * 24L * 60L * 60L * 1000L
        const val CATALOG_MAX_FUTURE_SKEW_MS: Long = 5L * 60L * 1000L
        const val MAX_PERSISTED_CATALOG_BYTES: Int = 64 * 1024
        const val MAX_RESPONSE_BODY_BYTES: Int = 2 * 1024 * 1024
        const val POLICY_VIOLATION_CLOSE_CODE: Int = 1008
        const val POLICY_VIOLATION_REASON: String = "policy_violation"
        const val APP_RESUMED_CLOSE_CODE: Int = 1006
        const val APP_RESUMED_REASON: String = "app_resumed"

        private const val MAX_URL_LENGTH = 2048
        private const val MAX_ID_LENGTH = 128
        private const val MAX_CATALOG_ENTRIES = 64
        private const val MAX_HEADER_VALUE_LENGTH = 1024
        private const val MAX_PROTOCOLS = 16
        private const val MAX_PROTOCOL_LENGTH = 128
        private const val MAX_CLOSE_REASON_UTF8_BYTES = 123

        private val ALLOWED_FETCH_PATHS = setOf(
            "/v2/nodes.json",
            "/v2/info",
            "/healthz",
        )

        private val ALLOWED_FETCH_HEADERS = setOf(
            "accept",
            "accept-language",
            "cache-control",
            "if-modified-since",
            "if-none-match",
            "pragma",
        )

        private val CANONICAL_IPV4_PATTERN =
            Regex("^(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}$")
        private val DNS_LABEL_PATTERN = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
        private val DNS_TLD_PATTERN = Regex("^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$")
        private val PROTOCOL_TOKEN_PATTERN = Regex("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

        fun shouldExposeBridge(entryOrigin: Origin, isRelayV2: Boolean): Boolean =
            isRelayV2 || entryOrigin == OFFICIAL_ENTRY_ORIGIN

        fun validateOfficialRelayHint(
            entryOrigin: Origin,
            currentRelayV2: RelayV2Profile?,
            reportedHostId: String,
            nextRelayUrl: String,
            cachedNodes: Set<Origin> = emptySet(),
        ): String? {
            if (entryOrigin != OFFICIAL_ENTRY_ORIGIN) return null
            val currentV2 = currentRelayV2 ?: return null
            if (!HostProfile.isUnpinnedOfficialRelayV2(entryOrigin, currentV2)) return null
            val cleanHostId = reportedHostId.trim()
            if (cleanHostId.isEmpty() || cleanHostId != currentV2.hostId) return null
            val nextOrigin = parseOfficialDomainNodeOrigin(nextRelayUrl.trim()) ?: return null
            val isKnownOfficial =
                (HostProfile.isOfficialRelayHost(nextOrigin.url.host) && nextOrigin.url.port == 443) ||
                    nextOrigin in cachedNodes
            if (!isKnownOfficial) return null
            return nextOrigin.address
        }

        fun clampTimeoutMs(rawTimeoutMs: Long?): Long {
            val value = rawTimeoutMs ?: DEFAULT_FETCH_TIMEOUT_MS
            return value.coerceIn(MIN_FETCH_TIMEOUT_MS, MAX_FETCH_TIMEOUT_MS)
        }

        fun filterFetchHeaders(rawHeaders: Map<String, String>): Map<String, String> {
            if (rawHeaders.isEmpty()) return emptyMap()
            val result = LinkedHashMap<String, String>()
            for ((rawName, rawValue) in rawHeaders) {
                val lowerName = rawName.trim().lowercase(Locale.ROOT)
                if (lowerName !in ALLOWED_FETCH_HEADERS) continue
                if (rawValue.length > MAX_HEADER_VALUE_LENGTH) continue
                if (rawValue.any { it != '\t' && it.code !in 0x20..0x7E }) continue
                result[lowerName] = rawValue
            }
            return result
        }

        fun normalizeCloseCode(code: Int?): Int {
            val value = code ?: 1000
            return if (value == 1000 || value in 3000..4999) value else 1000
        }

        fun truncateCloseReason(reason: String?): String {
            if (reason.isNullOrEmpty()) return ""
            val bytes = reason.toByteArray(Charsets.UTF_8)
            if (bytes.size <= MAX_CLOSE_REASON_UTF8_BYTES) return reason
            val builder = StringBuilder()
            var used = 0
            var index = 0
            while (index < reason.length) {
                val codePoint = reason.codePointAt(index)
                val charCount = Character.charCount(codePoint)
                val utf8Size = when {
                    codePoint <= 0x7F -> 1
                    codePoint <= 0x7FF -> 2
                    codePoint <= 0xFFFF -> 3
                    else -> 4
                }
                if (used + utf8Size > MAX_CLOSE_REASON_UTF8_BYTES) break
                builder.appendCodePoint(codePoint)
                used += utf8Size
                index += charCount
            }
            return builder.toString()
        }

        fun parseCommand(rawJson: String): RelayBridgeCommand? {
            val root = runCatching { Json.parseToJsonElement(rawJson) }.getOrNull() as? JsonObject ?: return null
            return when (root.optString("type")) {
                "init" -> RelayBridgeCommand.Init
                "fetchJson" -> {
                    val requestId = root.optNonBlankId("requestId") ?: return null
                    val url = root.optString("url") ?: return null
                    val pin = root.optString("pin")
                    val timeoutMs = root.optTimeoutMs("timeoutMs")
                    val headers = parseHeadersMap(root["headers"] as? JsonObject)
                    RelayBridgeCommand.FetchJson(
                        requestId = requestId,
                        url = url,
                        pin = pin,
                        timeoutMs = timeoutMs,
                        headers = headers,
                    )
                }
                "wsOpen" -> {
                    val id = root.optNonBlankId("id") ?: return null
                    val url = root.optString("url") ?: return null
                    val pin = root.optString("pin")
                    val protocols = parseProtocolsList(root["protocols"]) ?: return null
                    RelayBridgeCommand.WsOpen(
                        id = id,
                        url = url,
                        pin = pin,
                        protocols = protocols,
                    )
                }
                "wsSendText" -> {
                    val id = root.optNonBlankId("id") ?: return null
                    val data = root.optString("data") ?: return null
                    RelayBridgeCommand.WsSendText(id = id, data = data)
                }
                "wsSendBinary" -> {
                    val id = root.optNonBlankId("id") ?: return null
                    val base64Data = root.optString("base64Data") ?: return null
                    RelayBridgeCommand.WsSendBinary(id = id, base64Data = base64Data)
                }
                "wsClose" -> {
                    val id = root.optNonBlankId("id") ?: return null
                    val code = root.optInt("code")
                    val reason = root.optString("reason")
                    RelayBridgeCommand.WsClose(id = id, code = code, reason = reason)
                }
                else -> null
            }
        }

        fun encodeFetchSuccess(requestId: String, status: Int, bodyText: String): String =
            buildJsonObject {
                put("type", "fetchResult")
                put("requestId", requestId)
                put("ok", true)
                put("status", status)
                put("bodyText", bodyText)
            }.toString()

        fun encodeFetchFailure(requestId: String, error: String): String =
            buildJsonObject {
                put("type", "fetchResult")
                put("requestId", requestId)
                put("ok", false)
                put("error", error)
            }.toString()

        fun encodeWsOpen(id: String, protocol: String): String =
            buildJsonObject {
                put("type", "wsEvent")
                put("id", id)
                put("event", "open")
                put("protocol", protocol)
            }.toString()

        fun encodeWsTextMessage(id: String, data: String): String =
            buildJsonObject {
                put("type", "wsEvent")
                put("id", id)
                put("event", "message")
                put("kind", "text")
                put("data", data)
            }.toString()

        fun encodeWsBinaryMessage(id: String, base64Data: String): String =
            buildJsonObject {
                put("type", "wsEvent")
                put("id", id)
                put("event", "message")
                put("kind", "binary")
                put("base64Data", base64Data)
            }.toString()

        fun encodeWsClose(id: String, code: Int, reason: String, wasClean: Boolean): String =
            buildJsonObject {
                put("type", "wsEvent")
                put("id", id)
                put("event", "close")
                put("code", code)
                put("reason", reason)
                put("wasClean", wasClean)
            }.toString()

        fun encodeWsError(id: String, message: String): String =
            buildJsonObject {
                put("type", "wsEvent")
                put("id", id)
                put("event", "error")
                put("message", message)
            }.toString()

        fun encodeWsBuffered(id: String, processedFrames: Long, queueSize: Long): String =
            buildJsonObject {
                put("type", "wsEvent")
                put("id", id)
                put("event", "buffered")
                put("processedFrames", processedFrames)
                put("queueSize", queueSize.coerceAtLeast(0L))
            }.toString()

        internal fun parseOfficialDomainNodeOrigin(rawUrl: String): Origin? {
            if (rawUrl.isBlank() || rawUrl.length > MAX_URL_LENGTH) return null
            if (rawUrl.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) return null
            val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
            val rawPath = uri.rawPath.orEmpty()
            if (rawPath.isNotEmpty() && rawPath != "/") return null
            val origin = runCatching { Origin.parseUri(uri) }.getOrNull() ?: return null
            if (!origin.secure) return null
            if (!isPublicDomainHost(origin.url.host)) return null
            return origin
        }

        internal fun parseOfficialPinnedIpOrigin(rawUrl: String): Origin? {
            if (rawUrl.isBlank() || rawUrl.length > MAX_URL_LENGTH) return null
            if (rawUrl.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) return null
            val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
            val rawPath = uri.rawPath.orEmpty()
            if (rawPath.isNotEmpty() && rawPath != "/") return null
            // Require an explicit non-80/443 high port.
            val port = uri.port
            if (!isHighNonStandardPort(port)) return null
            val rawHost = uri.host ?: return null
            val origin = runCatching { Origin.parseUri(uri) }.getOrNull() ?: return null
            if (!origin.secure || origin.url.port != port) return null
            if (!isPublicIpLiteral(rawHost, origin.url.host)) return null
            return origin
        }

        internal fun isHighNonStandardPort(port: Int): Boolean =
            port in 1024..65535 && port != 80 && port != 443

        internal fun isPublicDomainHost(host: String): Boolean {
            val lower = host.lowercase(Locale.ROOT)
            if (lower.isEmpty() || lower.length > 253) return false
            if (':' in lower) return false // IPv6 literal
            if (CANONICAL_IPV4_PATTERN.matches(lower)) return false // IPv4 literal
            if (lower == "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) return false
            if (lower.startsWith('.') || lower.endsWith('.')) return false
            val labels = lower.split('.')
            if (labels.size < 2) return false
            if (!DNS_TLD_PATTERN.matches(labels.last())) return false
            return labels.all(DNS_LABEL_PATTERN::matches)
        }

        internal fun isPublicIpLiteral(rawUriHost: String, canonicalHost: String): Boolean {
            if (rawUriHost.startsWith('[') && rawUriHost.endsWith(']')) {
                val unwrapped = rawUriHost.substring(1, rawUriHost.length - 1)
                if (unwrapped.isEmpty() || '%' in unwrapped || ':' !in unwrapped) return false
                if (':' !in canonicalHost) return false
                val addr = runCatching { InetAddress.getByName(unwrapped) }.getOrNull() ?: return false
                return when (addr) {
                    is Inet4Address -> false // Reject IPv4-mapped IPv6 literals (::ffff:a.b.c.d)
                    is Inet6Address -> isPublicIpv6(addr)
                    else -> false
                }
            }
            if (!CANONICAL_IPV4_PATTERN.matches(rawUriHost)) return false
            if (!CANONICAL_IPV4_PATTERN.matches(canonicalHost)) return false
            if (rawUriHost != canonicalHost) return false
            return isPublicIpv4(canonicalHost)
        }

        private fun isPublicIpv4(host: String): Boolean {
            val octets = host.split('.').map { it.toIntOrNull() ?: return false }
            if (octets.size != 4 || octets.any { it !in 0..255 }) return false
            val (a, b, _, _) = octets
            return when {
                a == 0 -> false // 0.0.0.0/8 unspecified / current network
                a == 10 -> false // 10.0.0.0/8 RFC 1918 private
                a == 100 && b in 64..127 -> false // 100.64.0.0/10 CGNAT
                a == 127 -> false // 127.0.0.0/8 loopback
                a == 169 && b == 254 -> false // 169.254.0.0/16 link-local
                a == 172 && b in 16..31 -> false // 172.16.0.0/12 RFC 1918 private
                a == 192 && b == 168 -> false // 192.168.0.0/16 RFC 1918 private
                a in 224..255 -> false // multicast, reserved, broadcast
                else -> true
            }
        }

        private fun isPublicIpv6(addr: Inet6Address): Boolean {
            if (addr.isAnyLocalAddress || addr.isLoopbackAddress ||
                addr.isLinkLocalAddress || addr.isSiteLocalAddress || addr.isMulticastAddress
            ) {
                return false
            }
            val bytes = addr.address
            if (bytes.size != 16) return false
            val first = bytes[0].toInt() and 0xFF
            // Reject ULA (fc00::/7) and allow only Global Unicast (2000::/3).
            if ((first and 0xFE) == 0xFC) return false
            return (first and 0xE0) == 0x20
        }

        private fun parseStrictHttpsUrl(rawUrl: String): ParsedStrictUrl? {
            if (rawUrl.isBlank() || rawUrl.length > MAX_URL_LENGTH) return null
            if (rawUrl.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) return null
            val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", ignoreCase = true)) return null
            if (uri.rawUserInfo != null || uri.rawFragment != null) return null
            val rawPath = uri.rawPath.orEmpty()
            if (!isSafeRawPath(rawPath)) return null
            val origin = runCatching { Origin.parseUri(uri) }.getOrNull() ?: return null
            if (!origin.secure) return null
            val httpUrl = rawUrl.toHttpUrlOrNull() ?: return null
            if (!httpUrl.isHttps || httpUrl.encodedPath != rawPath) return null
            if (Origin.parse(httpUrl.toString()) != origin) return null
            return ParsedStrictUrl(httpUrl = httpUrl, origin = origin, rawPath = rawPath)
        }

        private fun parseStrictWssUrl(rawUrl: String): ParsedStrictUrl? {
            if (rawUrl.isBlank() || rawUrl.length > MAX_URL_LENGTH) return null
            if (rawUrl.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) return null
            val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return null
            if (!uri.scheme.equals("wss", ignoreCase = true)) return null
            if (uri.rawUserInfo != null || uri.rawFragment != null) return null
            val rawPath = uri.rawPath.orEmpty().ifEmpty { "/" }
            if (!isSafeRawPath(rawPath)) return null
            val httpsEquivalent = "https:${uri.rawSchemeSpecificPart}"
            val httpsUri = runCatching { URI(httpsEquivalent) }.getOrNull() ?: return null
            val origin = runCatching { Origin.parseUri(httpsUri) }.getOrNull() ?: return null
            if (!origin.secure) return null
            val httpUrl = httpsEquivalent.toHttpUrlOrNull() ?: return null
            if (!httpUrl.isHttps || httpUrl.encodedPath != rawPath) return null
            if (Origin.parse(httpUrl.toString()) != origin) return null
            return ParsedStrictUrl(httpUrl = httpUrl, origin = origin, rawPath = rawPath)
        }

        private fun isSafeRawPath(rawPath: String): Boolean {
            if (!rawPath.startsWith('/')) return false
            if ("//" in rawPath || '\\' in rawPath) return false
            val lower = rawPath.lowercase(Locale.ROOT)
            if ("%2e" in lower || "%2f" in lower || "%5c" in lower) return false
            val segments = rawPath.split('/')
            return segments.none { it == "." || it == ".." }
        }

        private fun normalizeOptionalPin(rawPin: String?): OptionalPin? {
            if (rawPin == null || rawPin.isEmpty()) return OptionalPin(null)
            return if (SpkiPinVerifier.isValidPin(rawPin)) OptionalPin(rawPin) else null
        }

        private fun validateProtocols(rawProtocols: List<String>): List<String>? {
            if (rawProtocols.size > MAX_PROTOCOLS) return null
            val normalized = ArrayList<String>(rawProtocols.size)
            for (protocol in rawProtocols) {
                if (protocol.isEmpty() || protocol.length > MAX_PROTOCOL_LENGTH) return null
                if (!PROTOCOL_TOKEN_PATTERN.matches(protocol)) return null
                normalized.add(protocol)
            }
            return normalized
        }

        private fun pinsEqual(a: String, b: String): Boolean =
            MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))

        private fun JsonObject.optString(key: String): String? =
            (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

        private fun JsonObject.optNonBlankId(key: String): String? =
            optString(key)?.takeIf { it.isNotEmpty() && it.length <= MAX_ID_LENGTH }

        private fun JsonObject.optInt(key: String): Int? =
            (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull

        private fun JsonObject.optTimeoutMs(key: String): Long? {
            val primitive = (this[key] as? JsonPrimitive)?.takeIf { !it.isString } ?: return null
            primitive.longOrNull?.let { return it }
            val asDouble = primitive.doubleOrNull ?: return null
            return if (asDouble.isFinite()) asDouble.toLong() else null
        }

        private fun parseHeadersMap(obj: JsonObject?): Map<String, String> {
            if (obj == null) return emptyMap()
            val map = LinkedHashMap<String, String>(obj.size)
            for ((k, v) in obj) {
                val primitive = v as? JsonPrimitive ?: continue
                if (primitive.isString) {
                    map[k] = primitive.content
                }
            }
            return map
        }

        private fun parseProtocolsList(element: JsonElement?): List<String>? {
            if (element == null || element is JsonNull) return emptyList()
            val array = element as? JsonArray ?: return null
            val list = ArrayList<String>(array.size)
            for (item in array) {
                val primitive = item as? JsonPrimitive ?: return null
                if (!primitive.isString) return null
                list.add(primitive.content)
            }
            return list
        }
    }
}
