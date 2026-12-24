package ai.bytepioneer.codexhost.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import androidx.core.content.ContextCompat
import ai.bytepioneer.codexhost.android.core.VoiceAudioFormat
import ai.bytepioneer.codexhost.android.core.VoiceRecorderPolicy
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

internal sealed interface VoiceRecorderStartResult {
    data object Started : VoiceRecorderStartResult

    data class Failure(
        val code: String,
        val message: String? = null,
    ) : VoiceRecorderStartResult
}

internal sealed interface VoiceRecorderStopResult {
    data class Success(
        val audioBase64: String,
        val mimeType: String,
    ) : VoiceRecorderStopResult

    data class Failure(
        val code: String,
        val message: String? = null,
    ) : VoiceRecorderStopResult
}

internal class NativeVoiceRecorder(
    private val context: Context,
    private val onLevel: (Double) -> Unit,
    private val onError: (String, String?) -> Unit,
) {
    private sealed class RecordingSession(
        val format: VoiceAudioFormat,
        val tempFile: File,
        val startedAtMs: Long,
    )

    private class MediaRecorderSession(
        val recorder: MediaRecorder,
        tempFile: File,
        startedAtMs: Long,
    ) : RecordingSession(VoiceAudioFormat.NATIVE, tempFile, startedAtMs) {
        var levelFuture: ScheduledFuture<*>? = null
    }

    private class AudioRecordSession(
        val audioRecord: AudioRecord,
        tempFile: File,
        startedAtMs: Long,
        val stopping: AtomicBoolean = AtomicBoolean(false),
        val abortedError: AtomicReference<Pair<String, String?>?> = AtomicReference(null),
    ) : RecordingSession(VoiceAudioFormat.WAV, tempFile, startedAtMs) {
        lateinit var readerThread: Thread
    }

    private val stateLock = Any()
    private val levelScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "codexhost-voice-level").apply { isDaemon = true }
    }

    @Volatile
    private var destroyed = false
    private var activeSession: RecordingSession? = null

    fun start(format: VoiceAudioFormat): VoiceRecorderStartResult {
        if (destroyed) {
            return VoiceRecorderStartResult.Failure(VoiceRecorderPolicy.ERROR_INTERRUPTED, "Recorder destroyed")
        }
        if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)) {
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_NO_MICROPHONE,
                "Device has no microphone",
            )
        }
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_PERMISSION_DENIED,
                "Microphone permission denied",
            )
        }

        synchronized(stateLock) {
            if (destroyed) {
                return VoiceRecorderStartResult.Failure(VoiceRecorderPolicy.ERROR_INTERRUPTED, "Recorder destroyed")
            }
            if (activeSession != null) {
                return VoiceRecorderStartResult.Failure(VoiceRecorderPolicy.ERROR_BUSY, "Recorder is already active")
            }
            return when (format) {
                VoiceAudioFormat.NATIVE -> startMediaRecorderLocked()
                VoiceAudioFormat.WAV -> startAudioRecordLocked()
            }
        }
    }

    fun stop(): VoiceRecorderStopResult {
        val session = synchronized(stateLock) {
            val current = activeSession ?: return VoiceRecorderStopResult.Failure(
                VoiceRecorderPolicy.ERROR_NOT_RECORDING,
                "Recorder is not active",
            )
            activeSession = null
            if (current is MediaRecorderSession) {
                current.levelFuture?.cancel(false)
                current.levelFuture = null
            } else if (current is AudioRecordSession) {
                current.stopping.set(true)
            }
            current
        }

        return when (session) {
            is MediaRecorderSession -> stopMediaRecorder(session)
            is AudioRecordSession -> stopAudioRecord(session)
        }
    }

    fun cancel(): Boolean {
        val session = takeActiveSessionForCancellation() ?: return false
        cleanupSessionSilently(session)
        return true
    }

    fun markDestroyed() {
        destroyed = true
    }

    fun destroy() {
        val session = synchronized(stateLock) {
            destroyed = true
            val current = activeSession
            activeSession = null
            if (current is MediaRecorderSession) {
                current.levelFuture?.cancel(false)
                current.levelFuture = null
            } else if (current is AudioRecordSession) {
                current.stopping.set(true)
            }
            current
        }
        if (session != null) {
            cleanupSessionSilently(session)
        }
        levelScheduler.shutdownNow()
    }

    private fun startMediaRecorderLocked(): VoiceRecorderStartResult {
        var tempFile: File? = null
        var recorder: MediaRecorder? = null
        try {
            tempFile = File.createTempFile("codexhost-voice-", ".m4a", context.cacheDir)
            recorder = createMediaRecorder()
            val startedAtMs = SystemClock.elapsedRealtime()
            val session = MediaRecorderSession(
                recorder = recorder,
                tempFile = tempFile,
                startedAtMs = startedAtMs,
            )

            recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            recorder.setAudioSamplingRate(AAC_SAMPLE_RATE)
            recorder.setAudioChannels(AAC_CHANNELS)
            recorder.setAudioEncodingBitRate(AAC_BIT_RATE)
            recorder.setMaxDuration(MAX_DURATION_MS.toInt())
            recorder.setMaxFileSize(MAX_AUDIO_BYTES.toLong())
            recorder.setOutputFile(tempFile.absolutePath)
            recorder.setOnErrorListener { _, what, extra ->
                scheduleMediaRecorderAbort(
                    session = session,
                    code = VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                    message = "MediaRecorder error ($what/$extra)",
                )
            }
            recorder.setOnInfoListener { _, what, _ ->
                when (what) {
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED -> {
                        scheduleMediaRecorderAbort(
                            session = session,
                            code = VoiceRecorderPolicy.ERROR_TOO_LARGE,
                            message = "Recording exceeded maximum size",
                        )
                    }
                    MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED -> {
                        scheduleMediaRecorderAbort(
                            session = session,
                            code = VoiceRecorderPolicy.ERROR_TOO_LARGE,
                            message = "Recording exceeded maximum duration",
                        )
                    }
                }
            }

            recorder.prepare()
            recorder.start()
            activeSession = session
            session.levelFuture = runCatching {
                levelScheduler.scheduleAtFixedRate(
                    { pollMediaRecorderLevel(session) },
                    LEVEL_INTERVAL_MS,
                    LEVEL_INTERVAL_MS,
                    TimeUnit.MILLISECONDS,
                )
            }.getOrNull()
            return VoiceRecorderStartResult.Started
        } catch (e: SecurityException) {
            releaseMediaRecorderSilently(recorder)
            deleteQuietly(tempFile)
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_PERMISSION_DENIED,
                e.message ?: "Microphone permission denied",
            )
        } catch (e: Exception) {
            releaseMediaRecorderSilently(recorder)
            deleteQuietly(tempFile)
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                e.message ?: "Failed to start MediaRecorder",
            )
        }
    }

    @SuppressLint("MissingPermission")
    private fun startAudioRecordLocked(): VoiceRecorderStartResult {
        val minBufferSize = AudioRecord.getMinBufferSize(
            WAV_SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBufferSize == AudioRecord.ERROR || minBufferSize == AudioRecord.ERROR_BAD_VALUE || minBufferSize <= 0) {
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_NO_MICROPHONE,
                "AudioRecord configuration unsupported",
            )
        }

        val bufferSizeBytes = maxOf(minBufferSize * 2, READ_CHUNK_SAMPLES * 2 * 4)
        var tempFile: File? = null
        var audioRecord: AudioRecord? = null
        try {
            tempFile = File.createTempFile("codexhost-voice-", ".pcm", context.cacheDir)
            audioRecord = AudioRecord(
                MediaRecorder.AudioSource.MIC,
                WAV_SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufferSizeBytes,
            )
            if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
                releaseAudioRecordSilently(audioRecord)
                deleteQuietly(tempFile)
                return VoiceRecorderStartResult.Failure(
                    VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                    "AudioRecord failed to initialize",
                )
            }

            audioRecord.startRecording()
            if (audioRecord.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                releaseAudioRecordSilently(audioRecord)
                deleteQuietly(tempFile)
                return VoiceRecorderStartResult.Failure(
                    VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                    "AudioRecord failed to start",
                )
            }

            val session = AudioRecordSession(
                audioRecord = audioRecord,
                tempFile = tempFile,
                startedAtMs = SystemClock.elapsedRealtime(),
            )
            val thread = Thread({ runAudioRecordLoop(session) }, "codexhost-voice-pcm").apply {
                isDaemon = true
            }
            session.readerThread = thread
            activeSession = session
            thread.start()
            return VoiceRecorderStartResult.Started
        } catch (e: SecurityException) {
            releaseAudioRecordSilently(audioRecord)
            deleteQuietly(tempFile)
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_PERMISSION_DENIED,
                e.message ?: "Microphone permission denied",
            )
        } catch (e: Exception) {
            releaseAudioRecordSilently(audioRecord)
            deleteQuietly(tempFile)
            return VoiceRecorderStartResult.Failure(
                VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                e.message ?: "Failed to start AudioRecord",
            )
        }
    }

    private fun stopMediaRecorder(session: MediaRecorderSession): VoiceRecorderStopResult {
        try {
            try {
                session.recorder.stop()
            } catch (e: RuntimeException) {
                val elapsedMs = SystemClock.elapsedRealtime() - session.startedAtMs
                val code = if (elapsedMs < SHORT_RECORDING_THRESHOLD_MS || session.tempFile.length() == 0L) {
                    VoiceRecorderPolicy.ERROR_AUDIO_EMPTY
                } else {
                    VoiceRecorderPolicy.ERROR_RECORD_FAILED
                }
                return VoiceRecorderStopResult.Failure(code, e.message ?: "MediaRecorder stop failed")
            }

            val fileLength = session.tempFile.length()
            if (fileLength <= 0L) {
                return VoiceRecorderStopResult.Failure(
                    VoiceRecorderPolicy.ERROR_AUDIO_EMPTY,
                    "Recorded audio is empty",
                )
            }
            if (fileLength > MAX_AUDIO_BYTES.toLong()) {
                return VoiceRecorderStopResult.Failure(
                    VoiceRecorderPolicy.ERROR_TOO_LARGE,
                    "Recorded audio exceeds size limit",
                )
            }

            val bytes = session.tempFile.readBytes()
            if (bytes.isEmpty()) {
                return VoiceRecorderStopResult.Failure(
                    VoiceRecorderPolicy.ERROR_AUDIO_EMPTY,
                    "Recorded audio is empty",
                )
            }
            val base64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            return VoiceRecorderStopResult.Success(
                audioBase64 = base64,
                mimeType = VoiceAudioFormat.NATIVE.mimeType,
            )
        } catch (e: Exception) {
            return VoiceRecorderStopResult.Failure(
                VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                e.message ?: "Failed to finalize recorded audio",
            )
        } finally {
            releaseMediaRecorderSilently(session.recorder)
            deleteQuietly(session.tempFile)
        }
    }

    private fun stopAudioRecord(session: AudioRecordSession): VoiceRecorderStopResult {
        try {
            runCatching { session.audioRecord.stop() }
            runCatching { session.readerThread.join(READER_JOIN_TIMEOUT_MS) }

            val aborted = session.abortedError.get()
            if (aborted != null) {
                return VoiceRecorderStopResult.Failure(aborted.first, aborted.second)
            }

            val pcmLength = session.tempFile.length()
            if (pcmLength <= 0L) {
                return VoiceRecorderStopResult.Failure(
                    VoiceRecorderPolicy.ERROR_AUDIO_EMPTY,
                    "Recorded audio is empty",
                )
            }
            if (pcmLength + VoiceRecorderPolicy.WAV_HEADER_SIZE_BYTES.toLong() > MAX_AUDIO_BYTES.toLong()) {
                return VoiceRecorderStopResult.Failure(
                    VoiceRecorderPolicy.ERROR_TOO_LARGE,
                    "Recorded audio exceeds size limit",
                )
            }

            val header = VoiceRecorderPolicy.buildWavHeader(pcmDataSize = pcmLength)
            val wavBytes = ByteArray(header.size + pcmLength.toInt())
            System.arraycopy(header, 0, wavBytes, 0, header.size)
            FileInputStream(session.tempFile).use { input ->
                var offset = header.size
                while (offset < wavBytes.size) {
                    val read = input.read(wavBytes, offset, wavBytes.size - offset)
                    if (read <= 0) break
                    offset += read
                }
                if (offset != wavBytes.size) {
                    return VoiceRecorderStopResult.Failure(
                        VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                        "Failed to read recorded PCM audio",
                    )
                }
            }
            val base64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP)
            return VoiceRecorderStopResult.Success(
                audioBase64 = base64,
                mimeType = VoiceAudioFormat.WAV.mimeType,
            )
        } catch (e: Exception) {
            return VoiceRecorderStopResult.Failure(
                VoiceRecorderPolicy.ERROR_RECORD_FAILED,
                e.message ?: "Failed to finalize WAV audio",
            )
        } finally {
            releaseAudioRecordSilently(session.audioRecord)
            deleteQuietly(session.tempFile)
        }
    }

    private fun runAudioRecordLoop(session: AudioRecordSession) {
        val sampleBuffer = ShortArray(READ_CHUNK_SAMPLES)
        val byteBuffer = ByteArray(READ_CHUNK_SAMPLES * 2)
        val maxPcmBytes = (MAX_AUDIO_BYTES - VoiceRecorderPolicy.WAV_HEADER_SIZE_BYTES).toLong()
        var totalPcmBytes = 0L
        var lastLevelAtMs = 0L
        var errorPair: Pair<String, String?>? = null

        try {
            BufferedOutputStream(FileOutputStream(session.tempFile)).use { output ->
                while (!destroyed && !session.stopping.get()) {
                    val readCount = session.audioRecord.read(sampleBuffer, 0, sampleBuffer.size)
                    if (readCount > 0) {
                        val chunkBytes = readCount * 2
                        if (totalPcmBytes + chunkBytes.toLong() > maxPcmBytes) {
                            errorPair = VoiceRecorderPolicy.ERROR_TOO_LARGE to "Recording exceeded maximum size"
                            break
                        }
                        for (i in 0 until readCount) {
                            val sample = sampleBuffer[i].toInt()
                            byteBuffer[i * 2] = (sample and 0xFF).toByte()
                            byteBuffer[i * 2 + 1] = ((sample ushr 8) and 0xFF).toByte()
                        }
                        output.write(byteBuffer, 0, chunkBytes)
                        totalPcmBytes += chunkBytes.toLong()

                        val nowMs = SystemClock.elapsedRealtime()
                        if (nowMs - lastLevelAtMs >= LEVEL_INTERVAL_MS) {
                            lastLevelAtMs = nowMs
                            val level = VoiceRecorderPolicy.normalizePcm16Rms(sampleBuffer, readCount)
                            if (!destroyed && !session.stopping.get()) {
                                runCatching { onLevel(level) }
                            }
                        }
                        if (nowMs - session.startedAtMs >= MAX_DURATION_MS) {
                            errorPair = VoiceRecorderPolicy.ERROR_TOO_LARGE to "Recording exceeded maximum duration"
                            break
                        }
                    } else if (readCount == 0) {
                        if (session.stopping.get() || destroyed) break
                    } else {
                        if (!session.stopping.get() && !destroyed) {
                            errorPair = VoiceRecorderPolicy.ERROR_RECORD_FAILED to "AudioRecord read error ($readCount)"
                        }
                        break
                    }
                }
                output.flush()
            }
        } catch (e: Exception) {
            if (!session.stopping.get() && !destroyed) {
                errorPair = VoiceRecorderPolicy.ERROR_RECORD_FAILED to (e.message ?: "AudioRecord write failed")
            }
        }

        val failure = errorPair ?: return
        session.abortedError.compareAndSet(null, failure)
        val tookOwnership = synchronized(stateLock) {
            if (activeSession === session) {
                activeSession = null
                session.stopping.set(true)
                true
            } else {
                false
            }
        }
        if (tookOwnership) {
            try {
                runCatching { session.audioRecord.stop() }
            } finally {
                releaseAudioRecordSilently(session.audioRecord)
                deleteQuietly(session.tempFile)
            }
            if (!destroyed) {
                runCatching { onError(failure.first, failure.second) }
            }
        }
    }

    private fun pollMediaRecorderLevel(session: MediaRecorderSession) {
        val amplitude = synchronized(stateLock) {
            if (destroyed || activeSession !== session) return
            runCatching { session.recorder.maxAmplitude }.getOrNull() ?: return
        }
        val normalized = VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(amplitude)
        if (!destroyed) {
            runCatching { onLevel(normalized) }
        }
    }

    private fun scheduleMediaRecorderAbort(
        session: MediaRecorderSession,
        code: String,
        message: String,
    ) {
        runCatching {
            levelScheduler.execute {
                val tookOwnership = synchronized(stateLock) {
                    if (activeSession !== session) return@synchronized false
                    activeSession = null
                    session.levelFuture?.cancel(false)
                    session.levelFuture = null
                    true
                }
                if (!tookOwnership) return@execute
                cleanupSessionSilently(session)
                if (!destroyed) {
                    runCatching { onError(code, message) }
                }
            }
        }
    }

    private fun takeActiveSessionForCancellation(): RecordingSession? = synchronized(stateLock) {
        val current = activeSession ?: return null
        activeSession = null
        if (current is MediaRecorderSession) {
            current.levelFuture?.cancel(false)
            current.levelFuture = null
        } else if (current is AudioRecordSession) {
            current.stopping.set(true)
        }
        current
    }

    private fun cleanupSessionSilently(session: RecordingSession) {
        try {
            when (session) {
                is MediaRecorderSession -> {
                    runCatching { session.recorder.stop() }
                    releaseMediaRecorderSilently(session.recorder)
                }
                is AudioRecordSession -> {
                    runCatching { session.audioRecord.stop() }
                    if (Thread.currentThread() !== session.readerThread) {
                        runCatching { session.readerThread.join(READER_JOIN_TIMEOUT_MS) }
                    }
                    releaseAudioRecordSilently(session.audioRecord)
                }
            }
        } finally {
            deleteQuietly(session.tempFile)
        }
    }

    private fun createMediaRecorder(): MediaRecorder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            MediaRecorder(context)
        } else {
            @Suppress("DEPRECATION")
            MediaRecorder()
        }

    private fun releaseMediaRecorderSilently(recorder: MediaRecorder?) {
        if (recorder == null) return
        runCatching { recorder.reset() }
        runCatching { recorder.release() }
    }

    private fun releaseAudioRecordSilently(audioRecord: AudioRecord?) {
        if (audioRecord == null) return
        runCatching { audioRecord.release() }
    }

    private fun deleteQuietly(file: File?) {
        if (file == null) return
        runCatching {
            if (file.exists()) {
                file.delete()
            }
        }
    }

    companion object {
        const val MAX_AUDIO_BYTES: Int = 10 * 1024 * 1024
        const val MAX_DURATION_MS: Long = 305_000L
        private const val LEVEL_INTERVAL_MS: Long = 60L
        private const val SHORT_RECORDING_THRESHOLD_MS: Long = 500L
        private const val READER_JOIN_TIMEOUT_MS: Long = 2_000L
        private const val WAV_SAMPLE_RATE: Int = VoiceRecorderPolicy.DEFAULT_WAV_SAMPLE_RATE
        private const val READ_CHUNK_SAMPLES: Int = 960
        private const val AAC_SAMPLE_RATE: Int = 16_000
        private const val AAC_CHANNELS: Int = 1
        private const val AAC_BIT_RATE: Int = 32_000
    }
}
