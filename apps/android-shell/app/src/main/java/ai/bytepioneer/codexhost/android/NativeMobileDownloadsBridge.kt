package ai.bytepioneer.codexhost.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import ai.bytepioneer.codexhost.android.core.BeginDownloadCheck
import ai.bytepioneer.codexhost.android.core.DecodeChunkResult
import ai.bytepioneer.codexhost.android.core.MobileDownloadBridgeCommand
import ai.bytepioneer.codexhost.android.core.MobileDownloadSessionTracker
import ai.bytepioneer.codexhost.android.core.MobileDownloadsPolicy
import ai.bytepioneer.codexhost.android.core.NativeBridgeScript
import ai.bytepioneer.codexhost.android.core.Origin
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

internal class NativeMobileDownloadsBridge(
    context: Context,
    private val entryOrigin: Origin,
    private val openCompletedFile: (CompletedDownload) -> OpenDownloadResult,
    private val showToast: (Int) -> Unit,
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val worker: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "codexhost-downloads-bridge").apply { isDaemon = true }
    }
    private val tracker = MobileDownloadSessionTracker<ActiveDownloadHandle, CompletedDownload>()

    @Volatile
    private var destroyed = false

    @Volatile
    private var activeReplyProxy: JavaScriptReplyProxy? = null

    @Volatile
    private var generation: Long = 0L

    fun install(view: WebView, current: () -> Boolean): Boolean {
        if (
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            return false
        }
        WebViewCompat.addWebMessageListener(
            view,
            NativeBridgeScript.MOBILE_DOWNLOADS_CHANNEL_NAME,
            setOf(entryOrigin.address),
        ) { _, message, sourceOrigin, isMainFrame, replyProxy ->
            if (
                destroyed ||
                !isMainFrame ||
                !current() ||
                Origin.parse(sourceOrigin.toString()) != entryOrigin ||
                message.type != WebMessageCompat.TYPE_STRING
            ) {
                return@addWebMessageListener
            }
            handleMessage(message.data.orEmpty(), replyProxy)
        }
        WebViewCompat.addDocumentStartJavaScript(
            view,
            NativeBridgeScript.MOBILE_DOWNLOADS_SCRIPT,
            setOf(entryOrigin.address),
        )
        return true
    }

    fun onPageReset() {
        if (destroyed) return
        generation++
        activeReplyProxy = null
        submitWorker {
            abortAllActive()
        }
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        generation++
        activeReplyProxy = null
        val submitted = runCatching {
            worker.execute {
                val activeHandles = tracker.clearAll()
                for (handle in activeHandles) {
                    MobileDownloadStorage.abortDownload(appContext, handle)
                }
            }
        }.isSuccess
        if (!submitted) {
            val activeHandles = tracker.clearAll()
            for (handle in activeHandles) {
                MobileDownloadStorage.abortDownload(appContext, handle)
            }
        }
        worker.shutdown()
    }

    private fun handleMessage(rawJson: String, replyProxy: JavaScriptReplyProxy) {
        val command = MobileDownloadsPolicy.parseCommand(rawJson) ?: return
        activeReplyProxy = replyProxy
        val expectedGeneration = generation
        when (command) {
            is MobileDownloadBridgeCommand.Invalid -> {
                postToJs(
                    MobileDownloadsPolicy.encodeError(command.requestId, command.code, command.message),
                    replyProxy,
                    expectedGeneration,
                )
            }
            is MobileDownloadBridgeCommand.Begin -> handleBegin(command, replyProxy, expectedGeneration)
            is MobileDownloadBridgeCommand.WriteChunk -> handleWriteChunk(command, replyProxy, expectedGeneration)
            is MobileDownloadBridgeCommand.Finish -> handleFinish(command, replyProxy, expectedGeneration)
            is MobileDownloadBridgeCommand.Open -> handleOpen(command, replyProxy, expectedGeneration)
            is MobileDownloadBridgeCommand.Abort -> handleAbort(command, replyProxy, expectedGeneration)
        }
    }

    private fun handleBegin(
        command: MobileDownloadBridgeCommand.Begin,
        replyProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            when (tracker.canBegin(command.id)) {
                BeginDownloadCheck.DUPLICATE_ID -> {
                    postToJs(
                        MobileDownloadsPolicy.encodeError(
                            requestId = command.requestId,
                            code = MobileDownloadsPolicy.ERROR_DUPLICATE_ID,
                            message = "Download id is already active",
                        ),
                        replyProxy,
                        expectedGeneration,
                    )
                    return@submitWorker
                }
                BeginDownloadCheck.TOO_MANY_ACTIVE -> {
                    postToJs(
                        MobileDownloadsPolicy.encodeError(
                            requestId = command.requestId,
                            code = MobileDownloadsPolicy.ERROR_TOO_MANY_DOWNLOADS,
                            message = "Too many concurrent downloads",
                        ),
                        replyProxy,
                        expectedGeneration,
                    )
                    return@submitWorker
                }
                BeginDownloadCheck.ALLOWED -> Unit
            }
            val handle = try {
                MobileDownloadStorage.openDownload(
                    context = appContext,
                    id = command.id,
                    rawFileName = command.fileName,
                    rawMimeType = command.mimeType,
                )
            } catch (error: Exception) {
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = MobileDownloadsPolicy.ERROR_IO_ERROR,
                        message = error.message ?: "Failed to create download file",
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            if (destroyed || generation != expectedGeneration) {
                MobileDownloadStorage.abortDownload(appContext, handle)
                return@submitWorker
            }
            tracker.putActive(command.id, handle)
            postToJs(
                MobileDownloadsPolicy.encodeOk(command.requestId),
                replyProxy,
                expectedGeneration,
            )
        }
    }

    private fun handleWriteChunk(
        command: MobileDownloadBridgeCommand.WriteChunk,
        replyProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val handle = tracker.getActive(command.id)
            if (handle == null) {
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = MobileDownloadsPolicy.ERROR_NOT_FOUND,
                        message = "Active download not found",
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            val decoded = MobileDownloadsPolicy.decodeChunkBase64(command.dataBase64)
            if (decoded is DecodeChunkResult.Failure) {
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = decoded.code,
                        message = decoded.message,
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            val bytes = (decoded as DecodeChunkResult.Success).bytes
            try {
                MobileDownloadStorage.writeChunk(handle, bytes)
            } catch (error: Exception) {
                tracker.removeActive(command.id)
                MobileDownloadStorage.abortDownload(appContext, handle)
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = MobileDownloadsPolicy.ERROR_IO_ERROR,
                        message = error.message ?: "Failed to write download chunk",
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            postToJs(
                MobileDownloadsPolicy.encodeOk(command.requestId),
                replyProxy,
                expectedGeneration,
            )
        }
    }

    private fun handleFinish(
        command: MobileDownloadBridgeCommand.Finish,
        replyProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val handle = tracker.removeActive(command.id)
            if (handle == null) {
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = MobileDownloadsPolicy.ERROR_NOT_FOUND,
                        message = "Active download not found",
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            val completed = try {
                MobileDownloadStorage.finishDownload(appContext, handle)
            } catch (error: Exception) {
                MobileDownloadStorage.abortDownload(appContext, handle)
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = MobileDownloadsPolicy.ERROR_IO_ERROR,
                        message = error.message ?: "Failed to finalize download",
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            tracker.recordCompleted(command.id, completed)
            MobileDownloadStorage.postCompletedNotification(appContext, completed)
            postToJs(
                MobileDownloadsPolicy.encodeFinishOk(command.requestId, completed.savedPath),
                replyProxy,
                expectedGeneration,
            )
        }
    }

    private fun handleOpen(
        command: MobileDownloadBridgeCommand.Open,
        replyProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val completed = tracker.getCompleted(command.id)
            if (completed == null) {
                postToJs(
                    MobileDownloadsPolicy.encodeError(
                        requestId = command.requestId,
                        code = MobileDownloadsPolicy.ERROR_NOT_FOUND,
                        message = "Completed download not found",
                    ),
                    replyProxy,
                    expectedGeneration,
                )
                return@submitWorker
            }
            mainHandler.post {
                if (destroyed || generation != expectedGeneration) return@post
                when (openCompletedFile(completed)) {
                    OpenDownloadResult.OPENED -> {
                        postToJs(
                            MobileDownloadsPolicy.encodeOk(command.requestId),
                            replyProxy,
                            expectedGeneration,
                        )
                    }
                    OpenDownloadResult.NO_VIEWER -> {
                        showToast(R.string.download_no_viewer)
                        postToJs(
                            MobileDownloadsPolicy.encodeError(
                                requestId = command.requestId,
                                code = MobileDownloadsPolicy.ERROR_NO_VIEWER,
                                message = "No app available to open this file",
                            ),
                            replyProxy,
                            expectedGeneration,
                        )
                    }
                    OpenDownloadResult.FAILED -> {
                        showToast(R.string.download_open_failed)
                        postToJs(
                            MobileDownloadsPolicy.encodeError(
                                requestId = command.requestId,
                                code = MobileDownloadsPolicy.ERROR_OPEN_FAILED,
                                message = "Could not open downloaded file",
                            ),
                            replyProxy,
                            expectedGeneration,
                        )
                    }
                }
            }
        }
    }

    private fun handleAbort(
        command: MobileDownloadBridgeCommand.Abort,
        replyProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            tracker.removeActive(command.id)?.let { handle ->
                MobileDownloadStorage.abortDownload(appContext, handle)
            }
            postToJs(
                MobileDownloadsPolicy.encodeOk(command.requestId),
                replyProxy,
                expectedGeneration,
            )
        }
    }

    private fun abortAllActive() {
        val activeHandles = tracker.drainActive()
        for (handle in activeHandles) {
            MobileDownloadStorage.abortDownload(appContext, handle)
        }
    }

    private fun submitWorker(task: () -> Unit) {
        if (destroyed) return
        runCatching { worker.execute(task) }
    }

    private fun postToJs(
        payload: String,
        targetProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        mainHandler.post {
            if (destroyed || generation != expectedGeneration || activeReplyProxy !== targetProxy) return@post
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return@post
            runCatching { targetProxy.postMessage(payload) }
        }
    }
}
