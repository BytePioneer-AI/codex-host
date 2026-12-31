package ai.bytepioneer.codexhost.android.core

import java.io.Closeable
import java.io.InputStream
import java.net.URI
import java.util.Locale

internal data class BuiltinWebShellRoute(
    val assetPath: String,
    val mimeType: String,
    val encoding: String?,
    val contentTypeHeader: String,
)

internal data class BuiltinWebShellResponse(
    val statusCode: Int,
    val reasonPhrase: String,
    val mimeType: String,
    val encoding: String?,
    val headers: Map<String, String>,
    val body: InputStream?,
) : Closeable {
    override fun close() {
        body?.close()
    }
}

/**
 * Resolves and loads built-in Relay v2 Web Shell assets bundled into the APK for
 * `https://app.chost.dev` GET/HEAD requests, falling back to `null` (network) on any
 * non-matching URL, unsupported method, or missing asset.
 */
internal class BuiltinWebShellLoader(
    private val openLauncherPng: () -> InputStream? = { null },
    private val openAsset: (String) -> InputStream?,
) {
    fun resolveRoute(rawUrl: String, method: String = "GET"): BuiltinWebShellRoute? {
        val upperMethod = method.trim().uppercase(Locale.ROOT)
        if (upperMethod != "GET" && upperMethod != "HEAD") return null
        if (rawUrl.isBlank() || rawUrl.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) {
            return null
        }
        val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return null
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        if (Origin.parseUri(uri) != RelayTransportPolicy.OFFICIAL_ENTRY_ORIGIN) return null
        val rawPath = uri.rawPath.orEmpty().ifEmpty { "/" }
        return ROUTES[rawPath]
    }

    fun load(rawUrl: String, method: String = "GET"): BuiltinWebShellResponse? {
        val upperMethod = method.trim().uppercase(Locale.ROOT)
        val route = resolveRoute(rawUrl, upperMethod) ?: return null
        // The bundled shell uses its favicon as the connecting and pairing emblem.
        val png = if (route == ROUTES["/favicon.svg"]) runCatching { openLauncherPng() }.getOrNull() else null
        val stream = png ?: runCatching { openAsset(route.assetPath) }.getOrNull() ?: return null
        val headers = mapOf(
            "Content-Type" to if (png != null) "image/png" else route.contentTypeHeader,
            "Cache-Control" to if (png != null) "no-store" else CACHE_CONTROL_NO_CACHE,
        )
        val head = upperMethod == "HEAD"
        if (head) runCatching { stream.close() }
        return BuiltinWebShellResponse(
            statusCode = 200,
            reasonPhrase = "OK",
            mimeType = if (png != null) "image/png" else route.mimeType,
            encoding = if (png != null) null else route.encoding,
            headers = headers,
            body = if (head) null else stream,
        )
    }

    companion object {
        const val CACHE_CONTROL_NO_CACHE: String = "no-cache"

        private val INDEX_ROUTE = BuiltinWebShellRoute(
            assetPath = "webshell/index.html",
            mimeType = "text/html",
            encoding = "UTF-8",
            contentTypeHeader = "text/html; charset=utf-8",
        )

        internal val ROUTES: Map<String, BuiltinWebShellRoute> = mapOf(
            "/" to INDEX_ROUTE,
            "/index.html" to INDEX_ROUTE,
            "/sw.js" to BuiltinWebShellRoute(
                assetPath = "webshell/sw.js",
                mimeType = "text/javascript",
                encoding = "UTF-8",
                contentTypeHeader = "text/javascript; charset=utf-8",
            ),
            "/manifest.webmanifest" to BuiltinWebShellRoute(
                assetPath = "webshell/manifest.webmanifest",
                mimeType = "application/manifest+json",
                encoding = "UTF-8",
                contentTypeHeader = "application/manifest+json; charset=utf-8",
            ),
            "/favicon.svg" to BuiltinWebShellRoute(
                assetPath = "webshell/favicon.svg",
                mimeType = "image/svg+xml",
                encoding = "UTF-8",
                contentTypeHeader = "image/svg+xml; charset=utf-8",
            ),
            "/favicon.ico" to BuiltinWebShellRoute(
                assetPath = "webshell/favicon.ico",
                mimeType = "image/x-icon",
                encoding = null,
                contentTypeHeader = "image/x-icon",
            ),
            "/apple-touch-icon.png" to BuiltinWebShellRoute(
                assetPath = "webshell/apple-touch-icon.png",
                mimeType = "image/png",
                encoding = null,
                contentTypeHeader = "image/png",
            ),
            "/icon-192.png" to BuiltinWebShellRoute(
                assetPath = "webshell/icon-192.png",
                mimeType = "image/png",
                encoding = null,
                contentTypeHeader = "image/png",
            ),
            "/icon-512.png" to BuiltinWebShellRoute(
                assetPath = "webshell/icon-512.png",
                mimeType = "image/png",
                encoding = null,
                contentTypeHeader = "image/png",
            ),
            "/cove-otter-day.webp" to BuiltinWebShellRoute(
                assetPath = "webshell/cove-otter-day.webp",
                mimeType = "image/webp",
                encoding = null,
                contentTypeHeader = "image/webp",
            ),
            "/cove-otter-night.webp" to BuiltinWebShellRoute(
                assetPath = "webshell/cove-otter-night.webp",
                mimeType = "image/webp",
                encoding = null,
                contentTypeHeader = "image/webp",
            ),
        )
    }
}
