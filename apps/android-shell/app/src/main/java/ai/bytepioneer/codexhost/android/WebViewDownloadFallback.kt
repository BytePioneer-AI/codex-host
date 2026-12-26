package ai.bytepioneer.codexhost.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import ai.bytepioneer.codexhost.android.core.FallbackDownloadDecision
import ai.bytepioneer.codexhost.android.core.MobileDownloadsPolicy
import ai.bytepioneer.codexhost.android.core.Origin
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

internal class WebViewDownloadFallback(
    context: Context,
    private val entryOrigin: Origin,
    private val cookieForUrl: (String) -> String?,
    private val showFeedback: (String) -> Unit,
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor: ExecutorService = Executors.newFixedThreadPool(MAX_CONCURRENT_FALLBACK_DOWNLOADS) { runnable ->
        Thread(runnable, "codexhost-webview-download").apply { isDaemon = true }
    }
    private val client: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    private val activeCalls = ConcurrentHashMap.newKeySet<Call>()
    private val inFlightCount = AtomicInteger(0)
    private val generation = AtomicLong(0L)

    @Volatile
    private var destroyed = false

    fun onDownloadStart(
        url: String?,
        userAgent: String?,
        contentDisposition: String?,
        mimeType: String?,
    ) {
        if (destroyed) return
        val rawUrl = url?.trim().orEmpty()
        if (rawUrl.isEmpty()) {
            notifyUser(appContext.getString(R.string.download_unsupported_url))
            return
        }
        val decision = MobileDownloadsPolicy.shouldAllowFallbackHttpDownload(rawUrl, entryOrigin)
        val initialUrl = when (decision) {
            is FallbackDownloadDecision.AllowTrustedHttp -> decision.url
            FallbackDownloadDecision.UntrustedOrigin -> {
                notifyUser(appContext.getString(R.string.download_untrusted_origin))
                return
            }
            is FallbackDownloadDecision.UnsupportedScheme -> {
                notifyUser(appContext.getString(R.string.download_unsupported_url))
                return
            }
        }
        if (inFlightCount.incrementAndGet() > MAX_CONCURRENT_FALLBACK_DOWNLOADS) {
            inFlightCount.decrementAndGet()
            notifyUser(appContext.getString(R.string.download_too_many))
            return
        }
        val initialCookie = runCatching { cookieForUrl(rawUrl) }.getOrNull()
        val initialFileName = MobileDownloadsPolicy.resolveFallbackDownloadFileName(
            url = rawUrl,
            contentDisposition = contentDisposition,
            mimeType = mimeType,
        )
        val expectedGeneration = generation.get()
        notifyUser(appContext.getString(R.string.download_started, initialFileName), expectedGeneration)

        val submitted = runCatching {
            executor.execute {
                try {
                    executeStreamingDownload(
                        initialUrl = initialUrl,
                        initialCookie = initialCookie,
                        userAgent = userAgent,
                        initialContentDisposition = contentDisposition,
                        initialMimeType = mimeType,
                        fallbackFileName = initialFileName,
                        expectedGeneration = expectedGeneration,
                    )
                } finally {
                    inFlightCount.decrementAndGet()
                }
            }
        }.isSuccess
        if (!submitted) {
            inFlightCount.decrementAndGet()
            if (!isCancelled(expectedGeneration)) {
                notifyUser(appContext.getString(R.string.download_failed, initialFileName), expectedGeneration)
            }
        }
    }

    fun onPageReset() {
        if (destroyed) return
        generation.incrementAndGet()
        cancelActiveCalls()
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        generation.incrementAndGet()
        cancelActiveCalls()
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
        executor.shutdownNow()
    }

    private fun cancelActiveCalls() {
        for (call in activeCalls) {
            runCatching { call.cancel() }
        }
    }

    private fun isCancelled(expectedGeneration: Long): Boolean =
        destroyed || generation.get() != expectedGeneration

    private fun executeStreamingDownload(
        initialUrl: HttpUrl,
        initialCookie: String?,
        userAgent: String?,
        initialContentDisposition: String?,
        initialMimeType: String?,
        fallbackFileName: String,
        expectedGeneration: Long,
    ) {
        var activeCall: Call? = null
        var response: Response? = null
        var handle: ActiveDownloadHandle? = null
        var displayName = fallbackFileName
        try {
            if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                throw InterruptedException("Download cancelled")
            }
            val opened = openSameOriginResponse(initialUrl, initialCookie, userAgent, expectedGeneration)
            activeCall = opened.first
            response = opened.second
            val activeResponse = response
            if (!activeResponse.isSuccessful) {
                throw IOException("HTTP ${activeResponse.code}")
            }
            val body = activeResponse.body ?: throw IOException("Empty response body")
            val responseDisposition = activeResponse.header("Content-Disposition") ?: initialContentDisposition
            val responseMime = activeResponse.header("Content-Type") ?: initialMimeType
            displayName = MobileDownloadsPolicy.resolveFallbackDownloadFileName(
                url = activeResponse.request.url.toString(),
                contentDisposition = responseDisposition,
                mimeType = responseMime,
            )
            if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                throw InterruptedException("Download cancelled")
            }
            val downloadId = "fallback-${UUID.randomUUID()}"
            handle = MobileDownloadStorage.openDownload(
                context = appContext,
                id = downloadId,
                rawFileName = displayName,
                rawMimeType = responseMime,
            )
            if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                throw InterruptedException("Download cancelled")
            }
            val buffer = ByteArray(STREAM_COPY_BUFFER_BYTES)
            body.byteStream().use { input ->
                while (true) {
                    if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                        throw InterruptedException("Download cancelled")
                    }
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (read > 0) {
                        MobileDownloadStorage.writeChunk(handle, buffer, 0, read)
                    }
                }
            }
            if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                throw InterruptedException("Download cancelled")
            }
            val completed = MobileDownloadStorage.finishDownload(appContext, handle)
            handle = null
            MobileDownloadStorage.postCompletedNotification(appContext, completed)
            notifyUser(appContext.getString(R.string.download_saved, completed.displayName), expectedGeneration)
        } catch (_: UntrustedRedirectException) {
            handle?.let { MobileDownloadStorage.abortDownload(appContext, it) }
            if (!isCancelled(expectedGeneration)) {
                notifyUser(appContext.getString(R.string.download_untrusted_origin), expectedGeneration)
            }
        } catch (_: InterruptedException) {
            handle?.let { MobileDownloadStorage.abortDownload(appContext, it) }
            if (destroyed) {
                Thread.currentThread().interrupt()
            }
        } catch (_: Exception) {
            handle?.let { MobileDownloadStorage.abortDownload(appContext, it) }
            if (!isCancelled(expectedGeneration)) {
                notifyUser(appContext.getString(R.string.download_failed, displayName), expectedGeneration)
            }
        } finally {
            runCatching { response?.close() }
            activeCall?.let { activeCalls.remove(it) }
        }
    }

    private fun openSameOriginResponse(
        startUrl: HttpUrl,
        cookie: String?,
        userAgent: String?,
        expectedGeneration: Long,
    ): Pair<Call, Response> {
        var currentUrl = startUrl
        for (redirectCount in 0..MAX_REDIRECTS) {
            if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                throw InterruptedException("Download cancelled")
            }
            val requestBuilder = Request.Builder().url(currentUrl).get()
            if (!cookie.isNullOrBlank()) {
                requestBuilder.header("Cookie", cookie)
            }
            if (!userAgent.isNullOrBlank()) {
                requestBuilder.header("User-Agent", userAgent)
            }
            val call = client.newCall(requestBuilder.build())
            activeCalls.add(call)
            if (isCancelled(expectedGeneration) || Thread.currentThread().isInterrupted) {
                activeCalls.remove(call)
                runCatching { call.cancel() }
                throw InterruptedException("Download cancelled")
            }
            val response = try {
                call.execute()
            } catch (error: Exception) {
                activeCalls.remove(call)
                throw error
            }
            if (response.code !in REDIRECT_CODES) {
                return call to response
            }
            activeCalls.remove(call)
            val location = response.header("Location")
            response.close()
            if (location.isNullOrBlank() || redirectCount == MAX_REDIRECTS) {
                throw IOException("Invalid or excessive redirects")
            }
            val nextUrl = currentUrl.resolve(location) ?: throw IOException("Invalid redirect URL")
            if (Origin.parse(nextUrl.toString()) != entryOrigin) {
                throw UntrustedRedirectException()
            }
            currentUrl = nextUrl
        }
        throw IOException("Too many redirects")
    }

    private fun notifyUser(message: String, expectedGeneration: Long? = null) {
        mainHandler.post {
            if (destroyed) return@post
            if (expectedGeneration != null && generation.get() != expectedGeneration) return@post
            showFeedback(message)
        }
    }

    private class UntrustedRedirectException : IOException("Redirect left trusted origin")

    companion object {
        private const val MAX_CONCURRENT_FALLBACK_DOWNLOADS = 4
        private const val MAX_REDIRECTS = 5
        private const val STREAM_COPY_BUFFER_BYTES = 64 * 1024
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
    }
}
