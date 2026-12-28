package ai.bytepioneer.codexhost.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import ai.bytepioneer.codexhost.android.core.NativeBridgeScript
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.VoiceAudioFormat
import ai.bytepioneer.codexhost.android.core.VoiceRecorderBridgeCommand
import ai.bytepioneer.codexhost.android.core.VoiceRecorderPolicy
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

internal class NativeVoiceRecorderBridge(
    context: Context,
    private val entryOrigin: Origin,
    private val hasAudioPermission: () -> Boolean,
    private val requestAudioPermission: ((Boolean) -> Unit) -> Unit,
) {
    private data class PendingStart(
        val requestId: String,
        val audioFormat: VoiceAudioFormat,
        val replyProxy: JavaScriptReplyProxy,
        val generation: Long,
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val worker: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "codexhost-voice-bridge").apply { isDaemon = true }
    }

    @Volatile
    private var destroyed = false

    @Volatile
    private var activeReplyProxy: JavaScriptReplyProxy? = null

    @Volatile
    private var generation: Long = 0L
    private var pendingStart: PendingStart? = null

    private val recorder = NativeVoiceRecorder(
        context = context.applicationContext,
        onLevel = { level ->
            val proxy = activeReplyProxy
            if (!destroyed && proxy != null) {
                postToJs(VoiceRecorderPolicy.encodeLevel(level), proxy)
            }
        },
        onError = { code, message ->
            val proxy = activeReplyProxy
            if (!destroyed && proxy != null) {
                postToJs(VoiceRecorderPolicy.encodeError(code, message), proxy)
            }
        },
    )

    fun install(view: WebView, current: () -> Boolean): Boolean {
        if (
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            return false
        }
        WebViewCompat.addWebMessageListener(
            view,
            NativeBridgeScript.VOICE_RECORDER_CHANNEL_NAME,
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
            NativeBridgeScript.VOICE_RECORDER_SCRIPT,
            setOf(entryOrigin.address),
        )
        return true
    }

    fun onPageReset() {
        if (destroyed) return
        generation++
        pendingStart = null
        activeReplyProxy = null
        submitWorker {
            if (!destroyed) {
                recorder.cancel()
            }
        }
    }

    fun onBackground() {
        if (destroyed) return
        val expectedGeneration = generation
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val proxy = activeReplyProxy
            if (recorder.cancel() && proxy != null) {
                postToJs(
                    VoiceRecorderPolicy.encodeError(
                        code = VoiceRecorderPolicy.ERROR_INTERRUPTED,
                        message = "Recording interrupted by backgrounding",
                    ),
                    proxy,
                )
            }
        }
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        generation++
        pendingStart = null
        activeReplyProxy = null
        recorder.markDestroyed()
        val submitted = runCatching {
            worker.execute { recorder.destroy() }
        }.isSuccess
        if (!submitted) {
            recorder.destroy()
        }
        worker.shutdown()
    }

    private fun handleMessage(rawJson: String, replyProxy: JavaScriptReplyProxy) {
        val command = VoiceRecorderPolicy.parseCommand(rawJson) ?: return
        activeReplyProxy = replyProxy
        when (command) {
            is VoiceRecorderBridgeCommand.Start -> handleStart(command, replyProxy)
            is VoiceRecorderBridgeCommand.Stop -> handleStop(command, replyProxy)
            is VoiceRecorderBridgeCommand.Cancel -> handleCancel(command, replyProxy)
        }
    }

    private fun handleStart(
        command: VoiceRecorderBridgeCommand.Start,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (pendingStart != null) {
            postToJs(
                VoiceRecorderPolicy.encodeStartError(
                    requestId = command.requestId,
                    code = VoiceRecorderPolicy.ERROR_BUSY,
                    message = "Permission request already in progress",
                ),
                replyProxy,
            )
            return
        }

        val currentGeneration = generation
        if (hasAudioPermission()) {
            startRecordingOnWorker(command.requestId, command.audioFormat, replyProxy, currentGeneration)
            return
        }

        val pending = PendingStart(
            requestId = command.requestId,
            audioFormat = command.audioFormat,
            replyProxy = replyProxy,
            generation = currentGeneration,
        )
        pendingStart = pending
        requestAudioPermission { granted ->
            runOnMain {
                if (pendingStart !== pending) return@runOnMain
                pendingStart = null
                if (destroyed || generation != pending.generation || activeReplyProxy !== pending.replyProxy) {
                    return@runOnMain
                }
                if (!granted || !hasAudioPermission()) {
                    postToJs(
                        VoiceRecorderPolicy.encodeStartError(
                            requestId = pending.requestId,
                            code = VoiceRecorderPolicy.ERROR_PERMISSION_DENIED,
                            message = "Microphone permission denied",
                        ),
                        pending.replyProxy,
                    )
                    return@runOnMain
                }
                startRecordingOnWorker(
                    requestId = pending.requestId,
                    audioFormat = pending.audioFormat,
                    replyProxy = pending.replyProxy,
                    expectedGeneration = pending.generation,
                )
            }
        }
    }

    private fun startRecordingOnWorker(
        requestId: String,
        audioFormat: VoiceAudioFormat,
        replyProxy: JavaScriptReplyProxy,
        expectedGeneration: Long,
    ) {
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val result = recorder.start(audioFormat)
            if (destroyed || generation != expectedGeneration) {
                if (result is VoiceRecorderStartResult.Started) {
                    recorder.cancel()
                }
                return@submitWorker
            }
            val payload = when (result) {
                VoiceRecorderStartResult.Started -> VoiceRecorderPolicy.encodeStartOk(requestId)
                is VoiceRecorderStartResult.Failure -> VoiceRecorderPolicy.encodeStartError(
                    requestId = requestId,
                    code = result.code,
                    message = result.message,
                )
            }
            postToJs(payload, replyProxy)
        }
    }

    private fun handleStop(
        command: VoiceRecorderBridgeCommand.Stop,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (pendingStart != null) {
            postToJs(
                VoiceRecorderPolicy.encodeStopError(
                    requestId = command.requestId,
                    code = VoiceRecorderPolicy.ERROR_NOT_RECORDING,
                    message = "Recorder is not active",
                ),
                replyProxy,
            )
            return
        }
        val expectedGeneration = generation
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val result = recorder.stop()
            if (destroyed || generation != expectedGeneration) return@submitWorker
            val payload = when (result) {
                is VoiceRecorderStopResult.Success -> VoiceRecorderPolicy.encodeStopOk(
                    requestId = command.requestId,
                    audioBase64 = result.audioBase64,
                    mimeType = result.mimeType,
                )
                is VoiceRecorderStopResult.Failure -> VoiceRecorderPolicy.encodeStopError(
                    requestId = command.requestId,
                    code = result.code,
                    message = result.message,
                )
            }
            postToJs(payload, replyProxy)
        }
    }

    private fun handleCancel(
        command: VoiceRecorderBridgeCommand.Cancel,
        replyProxy: JavaScriptReplyProxy,
    ) {
        val pending = pendingStart
        if (pending != null) {
            pendingStart = null
            postToJs(
                VoiceRecorderPolicy.encodeStartError(
                    requestId = pending.requestId,
                    code = VoiceRecorderPolicy.ERROR_INTERRUPTED,
                    message = "Recording cancelled",
                ),
                pending.replyProxy,
            )
            postToJs(VoiceRecorderPolicy.encodeCancelOk(command.requestId), replyProxy)
            return
        }
        val expectedGeneration = generation
        submitWorker {
            if (destroyed || generation != expectedGeneration) return@submitWorker
            recorder.cancel()
            if (destroyed || generation != expectedGeneration) return@submitWorker
            postToJs(VoiceRecorderPolicy.encodeCancelOk(command.requestId), replyProxy)
        }
    }

    private fun submitWorker(task: () -> Unit) {
        if (destroyed) return
        runCatching { worker.execute(task) }
    }

    private fun runOnMain(action: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action()
        } else {
            mainHandler.post(action)
        }
    }

    private fun postToJs(payload: String, targetProxy: JavaScriptReplyProxy) {
        mainHandler.post {
            if (destroyed || activeReplyProxy !== targetProxy) return@post
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return@post
            runCatching { targetProxy.postMessage(payload) }
        }
    }
}
