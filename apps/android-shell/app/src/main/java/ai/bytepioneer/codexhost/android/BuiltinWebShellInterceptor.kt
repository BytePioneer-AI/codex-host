package ai.bytepioneer.codexhost.android

import android.content.res.AssetManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import ai.bytepioneer.codexhost.android.core.BuiltinWebShellLoader
import java.io.ByteArrayInputStream

internal class BuiltinWebShellInterceptor(
    private val loader: BuiltinWebShellLoader,
) {
    constructor(assets: AssetManager) : this(
        BuiltinWebShellLoader(openAsset = { path -> assets.open(path) }),
    )

    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        val rawUrl = request.url?.toString().orEmpty()
        val method = (request.method ?: "GET").ifBlank { "GET" }
        val loaded = loader.load(rawUrl = rawUrl, method = method) ?: return null
        return try {
            WebResourceResponse(
                loaded.mimeType,
                loaded.encoding,
                loaded.statusCode,
                loaded.reasonPhrase,
                loaded.headers,
                loaded.body ?: ByteArrayInputStream(ByteArray(0)),
            )
        } catch (_: RuntimeException) {
            runCatching { loaded.close() }
            null
        }
    }
}
