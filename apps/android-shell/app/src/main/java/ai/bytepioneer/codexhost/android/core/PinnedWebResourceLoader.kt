package ai.bytepioneer.codexhost.android.core

import java.io.ByteArrayInputStream
import java.io.Closeable
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.security.GeneralSecurityException
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.KeyManager
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.TrustManager
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

internal enum class PinnedResourceFailure {
    TLS_UNTRUSTED,
    NETWORK_ERROR,
    CANCELLED,
}

internal sealed interface PinnedResourceResult {
    data class Success(
        val statusCode: Int,
        val reasonPhrase: String,
        val mimeType: String?,
        val encoding: String?,
        val headers: Map<String, String>,
        val body: InputStream?,
        private val closeable: Closeable? = null,
    ) : PinnedResourceResult, Closeable {
        override fun close() {
            closeable?.close()
        }
    }

    data class Failure(
        val kind: PinnedResourceFailure,
    ) : PinnedResourceResult
}

internal data class ParsedContentType(
    val mimeType: String?,
    val encoding: String?,
)

/**
 * Fetches GET/HEAD documents and static subresources for a pinned self-signed Relay v2 origin
 * through OkHttp with strict leaf SPKI SHA-256 verification and disabled redirects.
 */
internal class PinnedWebResourceLoader(
    val pinnedOrigin: Origin,
    val expectedPin: String,
    clientKeyManager: KeyManager? = null,
    clientBuilder: OkHttpClient.Builder? = null,
) {
    private class ResponseClosingInputStream(
        delegate: InputStream,
        private val response: Response,
    ) : FilterInputStream(delegate) {
        private val closed = AtomicBoolean(false)

        override fun close() {
            if (closed.compareAndSet(false, true)) {
                try {
                    super.close()
                } finally {
                    response.close()
                }
            }
        }
    }

    private val dispatcher = Dispatcher()
    private val connectionPool = ConnectionPool()
    private val client: OkHttpClient

    @Volatile
    private var destroyed = false

    init {
        require(SpkiPinVerifier.allowsCustomPinTrust(pinnedOrigin)) {
            "SPKI pinning is only supported for non-official HTTPS origins"
        }
        require(SpkiPinVerifier.isValidPin(expectedPin)) {
            "Invalid SPKI pin"
        }
        val trustManager = SpkiPinVerifier.createPinnedTrustManager(expectedPin)
        val keyManagers = clientKeyManager?.let { arrayOf(it) }
        val sslContext = SSLContext.getInstance("TLS").apply {
            init(keyManagers, arrayOf<TrustManager>(trustManager), null)
        }
        client = (clientBuilder ?: OkHttpClient.Builder())
            .dispatcher(dispatcher)
            .connectionPool(connectionPool)
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .hostnameVerifier(SpkiPinVerifier.createPinnedHostnameVerifier(pinnedOrigin, expectedPin))
            .build()
    }

    fun isDestroyed(): Boolean = destroyed

    fun shouldIntercept(rawUrl: String): Boolean = Origin.parse(rawUrl) == pinnedOrigin

    fun load(
        rawUrl: String,
        method: String = "GET",
        requestHeaders: Map<String, String> = emptyMap(),
    ): PinnedResourceResult? {
        if (!shouldIntercept(rawUrl)) return null
        if (destroyed) return PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)

        val httpUrl = rawUrl.toHttpUrlOrNull() ?: return null
        if (!httpUrl.isHttps || Origin.parse(httpUrl.toString()) != pinnedOrigin) return null

        val upperMethod = method.trim().uppercase(Locale.ROOT)
        if (upperMethod != "GET" && upperMethod != "HEAD") {
            return PinnedResourceResult.Success(
                statusCode = 405,
                reasonPhrase = "Method Not Allowed",
                mimeType = "text/plain",
                encoding = "UTF-8",
                headers = mapOf("Allow" to "GET, HEAD"),
                body = null,
            )
        }

        var currentUrl = httpUrl
        var currentMethod = upperMethod
        var redirectsFollowed = 0

        while (true) {
            val request = buildRequest(currentUrl, currentMethod, requestHeaders)
            val call = client.newCall(request)
            if (destroyed) {
                call.cancel()
                return PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)
            }

            val response = try {
                call.execute()
            } catch (e: IOException) {
                return if (destroyed || call.isCanceled()) {
                    PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)
                } else if (isTlsFailure(e)) {
                    PinnedResourceResult.Failure(PinnedResourceFailure.TLS_UNTRUSTED)
                } else {
                    PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR)
                }
            } catch (_: GeneralSecurityException) {
                return if (destroyed || call.isCanceled()) {
                    PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)
                } else {
                    PinnedResourceResult.Failure(PinnedResourceFailure.TLS_UNTRUSTED)
                }
            } catch (_: SecurityException) {
                return if (destroyed || call.isCanceled()) {
                    PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)
                } else {
                    PinnedResourceResult.Failure(PinnedResourceFailure.TLS_UNTRUSTED)
                }
            } catch (_: IllegalStateException) {
                return if (destroyed || call.isCanceled()) {
                    PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)
                } else {
                    PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR)
                }
            }

            if (destroyed) {
                response.close()
                return PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED)
            }

            val statusCode = response.code
            if (statusCode in REDIRECT_STATUS_CODES) {
                val resolved = response.header("Location")
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
                    ?.let { currentUrl.resolve(it) }
                val isSameOriginHttps = resolved != null &&
                    resolved.isHttps &&
                    Origin.parse(resolved.toString()) == pinnedOrigin
                if (!isSameOriginHttps) {
                    return convertResponse(response, isHead = currentMethod == "HEAD")
                }
                response.close()
                if (redirectsFollowed >= MAX_SAME_ORIGIN_REDIRECTS) {
                    return PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR)
                }
                redirectsFollowed++
                currentUrl = resolved!!
                if (statusCode == 303) {
                    currentMethod = "GET"
                }
                continue
            }

            return convertResponse(response, isHead = currentMethod == "HEAD")
        }
    }

    private fun buildRequest(
        httpUrl: HttpUrl,
        upperMethod: String,
        requestHeaders: Map<String, String>,
    ): Request {
        val requestBuilder = Request.Builder().url(httpUrl)
        if (upperMethod == "HEAD") {
            requestBuilder.head()
        } else {
            requestBuilder.get()
        }
        for ((rawName, rawValue) in requestHeaders) {
            val name = rawName.trim()
            if (name.isEmpty()) continue
            if (name.lowercase(Locale.ROOT) in STRIPPED_REQUEST_HEADERS) continue
            if (!isSafeHeaderField(name, rawValue)) continue
            requestBuilder.header(name, rawValue)
        }
        return requestBuilder.build()
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        dispatcher.cancelAll()
        connectionPool.evictAll()
        dispatcher.executorService.shutdown()
    }

    private fun convertResponse(response: Response, isHead: Boolean): PinnedResourceResult {
        val code = response.code
        if (code !in 100..599) {
            response.close()
            return PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR)
        }

        val reasonPhrase = normalizeReasonPhrase(response.message, code)
        val parsedContentType = parseContentType(response.header("Content-Type"))
        val safeHeaders = normalizeResponseHeaders(response.headers)
        val bodyless = isHead || code in 100..199 || code == 204 || code == 205 || code == 304
        if (bodyless) {
            response.close()
            return PinnedResourceResult.Success(
                statusCode = code,
                reasonPhrase = reasonPhrase,
                mimeType = parsedContentType.mimeType,
                encoding = parsedContentType.encoding,
                headers = safeHeaders,
                body = null,
            )
        }

        val responseBody = response.body
        if (responseBody == null) {
            response.close()
            return PinnedResourceResult.Success(
                statusCode = code,
                reasonPhrase = reasonPhrase,
                mimeType = parsedContentType.mimeType,
                encoding = parsedContentType.encoding,
                headers = safeHeaders,
                body = ByteArrayInputStream(ByteArray(0)),
            )
        }

        val stream = ResponseClosingInputStream(responseBody.byteStream(), response)
        return PinnedResourceResult.Success(
            statusCode = code,
            reasonPhrase = reasonPhrase,
            mimeType = parsedContentType.mimeType,
            encoding = parsedContentType.encoding,
            headers = safeHeaders,
            body = stream,
            closeable = stream,
        )
    }

    companion object {
        internal const val MAX_SAME_ORIGIN_REDIRECTS: Int = 3
        private val REDIRECT_STATUS_CODES = setOf(301, 302, 303, 307, 308)

        // Strip hop-by-hop headers and Accept-Encoding so OkHttp manages gzip decompression transparently.
        private val STRIPPED_REQUEST_HEADERS = setOf(
            "host",
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailer",
            "transfer-encoding",
            "upgrade",
            "content-length",
            "accept-encoding",
        )

        private val STRIPPED_RESPONSE_HEADERS = setOf(
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailer",
            "transfer-encoding",
            "upgrade",
            "content-encoding",
            "content-length",
        )

        fun forProfile(
            relayOrigin: Origin?,
            pin: String?,
            clientKeyManager: KeyManager? = null,
        ): PinnedWebResourceLoader? {
            if (relayOrigin == null || pin == null) return null
            if (!SpkiPinVerifier.isValidPin(pin)) return null
            if (!SpkiPinVerifier.allowsCustomPinTrust(relayOrigin)) return null
            return PinnedWebResourceLoader(
                pinnedOrigin = relayOrigin,
                expectedPin = pin,
                clientKeyManager = clientKeyManager,
            )
        }

        internal fun parseContentType(rawHeader: String?): ParsedContentType {
            if (rawHeader.isNullOrBlank()) return ParsedContentType(null, null)
            val parts = rawHeader.split(';')
            val rawMime = parts.firstOrNull()?.trim()?.lowercase(Locale.ROOT).orEmpty()
            val mimeType = rawMime.takeIf { it.isNotEmpty() && '/' in it }
            var encoding: String? = null
            for (i in 1 until parts.size) {
                val param = parts[i].trim()
                val eq = param.indexOf('=')
                if (eq <= 0) continue
                val key = param.substring(0, eq).trim()
                if (key.equals("charset", ignoreCase = true)) {
                    val value = param.substring(eq + 1).trim()
                        .removeSurrounding("\"")
                        .trim()
                    if (value.isNotEmpty()) {
                        encoding = value
                        break
                    }
                }
            }
            return ParsedContentType(mimeType = mimeType, encoding = encoding)
        }

        internal fun normalizeReasonPhrase(rawMessage: String?, statusCode: Int): String {
            val trimmed = rawMessage?.trim().orEmpty()
            if (trimmed.isNotEmpty() && trimmed.all { it.code in 0x20..0x7E }) {
                return trimmed
            }
            return when (statusCode) {
                100 -> "Continue"
                101 -> "Switching Protocols"
                200 -> "OK"
                201 -> "Created"
                202 -> "Accepted"
                204 -> "No Content"
                206 -> "Partial Content"
                301 -> "Moved Permanently"
                302 -> "Found"
                304 -> "Not Modified"
                307 -> "Temporary Redirect"
                308 -> "Permanent Redirect"
                400 -> "Bad Request"
                401 -> "Unauthorized"
                403 -> "Forbidden"
                404 -> "Not Found"
                405 -> "Method Not Allowed"
                429 -> "Too Many Requests"
                500 -> "Internal Server Error"
                502 -> "Bad Gateway"
                503 -> "Service Unavailable"
                504 -> "Gateway Timeout"
                in 100..199 -> "Informational"
                in 200..299 -> "OK"
                in 300..399 -> "Redirection"
                in 400..499 -> "Client Error"
                else -> "Server Error"
            }
        }

        internal fun normalizeResponseHeaders(headers: Headers): Map<String, String> {
            if (headers.size == 0) return emptyMap()
            val grouped = LinkedHashMap<String, MutableList<String>>()
            val canonicalNames = LinkedHashMap<String, String>()
            for (i in 0 until headers.size) {
                val name = headers.name(i)
                val value = headers.value(i)
                val lower = name.lowercase(Locale.ROOT)
                if (lower in STRIPPED_RESPONSE_HEADERS) continue
                if (!isSafeHeaderField(name, value)) continue
                canonicalNames.putIfAbsent(lower, name)
                grouped.getOrPut(lower) { ArrayList(1) }.add(value)
            }
            val result = LinkedHashMap<String, String>(grouped.size)
            for ((lower, values) in grouped) {
                val canonical = canonicalNames[lower] ?: continue
                // RFC 9110 §5.3 forbids comma-joining Set-Cookie (Expires contains commas), and
                // WebResourceResponse.responseHeaders is a single-value-per-name Map<String, String>.
                result[canonical] = if (lower == "set-cookie") values.first() else values.joinToString(", ")
            }
            return result
        }

        internal fun isTlsFailure(error: Throwable): Boolean {
            var current: Throwable? = error
            var depth = 0
            while (current != null && depth < 16) {
                if (current is SSLException || current is GeneralSecurityException) {
                    return true
                }
                current = current.cause
                depth++
            }
            return false
        }

        private fun isSafeHeaderField(name: String, value: String): Boolean {
            if (name.any { it.code <= 0x20 || it.code >= 0x7F || it == ':' }) return false
            return !value.any { it != '\t' && (it.code < 0x20 || it.code == 0x7F || it.code > 0xFF) }
        }
    }
}
