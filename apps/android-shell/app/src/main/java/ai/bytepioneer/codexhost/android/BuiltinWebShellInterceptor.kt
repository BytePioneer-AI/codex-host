package ai.bytepioneer.codexhost.android

import android.content.Context
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import ai.bytepioneer.codexhost.android.core.BuiltinWebShellLoader
import java.io.ByteArrayInputStream

internal class BuiltinWebShellInterceptor(
    private val loader: BuiltinWebShellLoader,
) {
    constructor(context: Context) : this(
        BuiltinWebShellLoader(
            // Resolve on request so switching icons doesn't require recreating the WebView.
            openLauncherPng = {
                val artwork = when (LauncherIcons.active(context).singleOrNull()) {
                    LauncherIcon.WHITE -> R.drawable.ic_otter_white
                    LauncherIcon.WAVE -> R.drawable.ic_otter_wave
                    LauncherIcon.MIDNIGHT -> R.drawable.ic_otter_midnight
                    LauncherIcon.CLASSIC, null -> null
                }
                artwork?.let { context.resources.openRawResource(it) }
            },
            openAsset = { path -> context.assets.open(path) },
        ),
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
