package ai.bytepioneer.codexhost.android

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.PinnedResourceFailure
import ai.bytepioneer.codexhost.android.core.PinnedResourceResult
import ai.bytepioneer.codexhost.android.core.PinnedWebResourceLoader
import java.io.ByteArrayInputStream
import java.util.Locale

internal class PinnedWebResourceInterceptor(
    private val loader: PinnedWebResourceLoader,
    private val isActive: () -> Boolean,
    private val onTlsUntrusted: (Origin) -> Unit,
    private val onMainFrameNetworkError: (Origin) -> Unit,
) {
    fun intercept(request: WebResourceRequest, isServiceWorker: Boolean): WebResourceResponse? {
        val rawUrl = request.url?.toString().orEmpty()
        if (!loader.shouldIntercept(rawUrl)) return null
        if (!isActive()) return emptyErrorResponse(503, "Service Unavailable")

        val filteredHeaders = filterConditionalHeaders(request.requestHeaders ?: emptyMap())
        val result = loader.load(
            rawUrl = rawUrl,
            method = (request.method ?: "GET").ifBlank { "GET" },
            requestHeaders = filteredHeaders,
        ) ?: return null

        return when (result) {
            is PinnedResourceResult.Success -> toWebResourceResponse(result)
            is PinnedResourceResult.Failure -> {
                when (result.kind) {
                    PinnedResourceFailure.TLS_UNTRUSTED -> {
                        onTlsUntrusted(loader.pinnedOrigin)
                        emptyErrorResponse(502, "Bad Gateway")
                    }
                    PinnedResourceFailure.NETWORK_ERROR -> {
                        if (!isServiceWorker && request.isForMainFrame) {
                            onMainFrameNetworkError(loader.pinnedOrigin)
                        }
                        emptyErrorResponse(502, "Bad Gateway")
                    }
                    PinnedResourceFailure.CANCELLED -> {
                        emptyErrorResponse(503, "Service Unavailable")
                    }
                }
            }
        }
    }

    private fun toWebResourceResponse(success: PinnedResourceResult.Success): WebResourceResponse {
        if (success.statusCode in 300..399) {
            // Android WebResourceResponse rejects 3xx status codes and cross-origin redirects must not be followed.
            val location = success.headers.entries
                .firstOrNull { it.key.equals("location", ignoreCase = true) }
                ?.value
            val targetOrigin = location?.let { loc ->
                runCatching { loader.pinnedOrigin.url.resolve(loc)?.toString() }
                    .getOrNull()
                    ?.let(Origin::parse)
            }
            success.close()
            return if (targetOrigin != null && targetOrigin != loader.pinnedOrigin) {
                emptyErrorResponse(403, "Forbidden", syntheticError = false)
            } else {
                emptyErrorResponse(502, "Bad Gateway", syntheticError = false)
            }
        }
        return try {
            WebResourceResponse(
                success.mimeType,
                success.encoding,
                success.statusCode,
                success.reasonPhrase,
                success.headers,
                success.body,
            )
        } catch (_: IllegalArgumentException) {
            success.close()
            emptyErrorResponse(502, "Bad Gateway", syntheticError = false)
        }
    }

    companion object {
        internal const val SYNTHETIC_ERROR_HEADER: String = "X-Codexhost-Pinned-Error"

        // Android WebResourceResponse rejects 304 Not Modified, so omit conditional validators that
        // can trigger 304/412 while keeping If-Range (which returns 206 Partial Content or 200 OK).
        private val CONDITIONAL_REQUEST_HEADERS = setOf(
            "if-none-match",
            "if-modified-since",
            "if-match",
            "if-unmodified-since",
        )

        internal fun filterConditionalHeaders(rawHeaders: Map<String, String>): Map<String, String> {
            if (rawHeaders.isEmpty()) return emptyMap()
            return rawHeaders.filterKeys { it.lowercase(Locale.ROOT) !in CONDITIONAL_REQUEST_HEADERS }
        }

        fun emptyErrorResponse(
            statusCode: Int,
            reasonPhrase: String,
            syntheticError: Boolean = true,
        ): WebResourceResponse {
            val headers = if (syntheticError) mapOf(SYNTHETIC_ERROR_HEADER to "1") else emptyMap()
            return WebResourceResponse(
                "text/plain",
                "UTF-8",
                statusCode,
                reasonPhrase,
                headers,
                ByteArrayInputStream(ByteArray(0)),
            )
        }
    }
}
