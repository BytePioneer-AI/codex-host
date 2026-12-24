package ai.bytepioneer.codexhost.android.core

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.pow
import kotlin.math.sqrt
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal enum class VoiceAudioFormat(
    val wireValue: String,
    val mimeType: String,
) {
    NATIVE("native", "audio/mp4"),
    WAV("wav", "audio/wav"),
    ;

    companion object {
        fun fromWireValue(raw: String?): VoiceAudioFormat =
            if (raw == WAV.wireValue) WAV else NATIVE
    }
}

internal sealed interface VoiceRecorderBridgeCommand {
    data class Start(
        val requestId: String,
        val audioFormat: VoiceAudioFormat,
    ) : VoiceRecorderBridgeCommand

    data class Stop(
        val requestId: String,
    ) : VoiceRecorderBridgeCommand

    data class Cancel(
        val requestId: String,
    ) : VoiceRecorderBridgeCommand
}

internal object VoiceRecorderPolicy {
    const val MAX_ID_LENGTH: Int = 128
    const val WAV_HEADER_SIZE_BYTES: Int = 44
    const val DEFAULT_WAV_SAMPLE_RATE: Int = 16_000
    const val DEFAULT_WAV_CHANNELS: Int = 1
    const val DEFAULT_WAV_BITS_PER_SAMPLE: Int = 16

    const val ERROR_PERMISSION_DENIED: String = "permission_denied"
    const val ERROR_NO_MICROPHONE: String = "no_microphone"
    const val ERROR_BUSY: String = "busy"
    const val ERROR_NOT_RECORDING: String = "not_recording"
    const val ERROR_INTERRUPTED: String = "interrupted"
    const val ERROR_AUDIO_EMPTY: String = "audio_empty"
    const val ERROR_TOO_LARGE: String = "too_large"
    const val ERROR_RECORD_FAILED: String = "record_failed"

    private const val MEDIA_RECORDER_MAX_AMPLITUDE: Double = 32_767.0
    private const val PCM16_FULL_SCALE: Double = 32_768.0
    private const val PCM16_RMS_GAMMA: Double = 0.45

    fun parseCommand(rawJson: String): VoiceRecorderBridgeCommand? {
        val root = runCatching { Json.parseToJsonElement(rawJson) }.getOrNull() as? JsonObject ?: return null
        val requestId = root.optValidRequestId("requestId") ?: return null
        return when (root.optString("type")) {
            "start" -> VoiceRecorderBridgeCommand.Start(
                requestId = requestId,
                audioFormat = VoiceAudioFormat.fromWireValue(root.optString("audioFormat")),
            )
            "stop" -> VoiceRecorderBridgeCommand.Stop(requestId = requestId)
            "cancel" -> VoiceRecorderBridgeCommand.Cancel(requestId = requestId)
            else -> null
        }
    }

    fun encodeStartOk(requestId: String): String =
        buildJsonObject {
            put("type", "startResult")
            put("requestId", requestId)
            put("ok", true)
        }.toString()

    fun encodeStartError(requestId: String, code: String, message: String? = null): String =
        buildJsonObject {
            put("type", "startResult")
            put("requestId", requestId)
            put("ok", false)
            put("code", code)
            if (!message.isNullOrEmpty()) {
                put("message", message)
            }
        }.toString()

    fun encodeStopOk(requestId: String, audioBase64: String, mimeType: String): String =
        buildJsonObject {
            put("type", "stopResult")
            put("requestId", requestId)
            put("ok", true)
            put("audioBase64", audioBase64)
            put("mimeType", mimeType)
        }.toString()

    fun encodeStopError(requestId: String, code: String, message: String? = null): String =
        buildJsonObject {
            put("type", "stopResult")
            put("requestId", requestId)
            put("ok", false)
            put("code", code)
            if (!message.isNullOrEmpty()) {
                put("message", message)
            }
        }.toString()

    fun encodeCancelOk(requestId: String): String =
        buildJsonObject {
            put("type", "cancelResult")
            put("requestId", requestId)
            put("ok", true)
        }.toString()

    fun encodeLevel(level: Double): String {
        val clamped = if (level.isFinite()) level.coerceIn(0.0, 1.0) else 0.0
        return buildJsonObject {
            put("type", "level")
            put("level", clamped)
        }.toString()
    }

    fun encodeError(code: String, message: String? = null): String =
        buildJsonObject {
            put("type", "error")
            put("code", code)
            if (!message.isNullOrEmpty()) {
                put("message", message)
            }
        }.toString()

    fun buildWavHeader(
        pcmDataSize: Long,
        sampleRate: Int = DEFAULT_WAV_SAMPLE_RATE,
        channels: Int = DEFAULT_WAV_CHANNELS,
        bitsPerSample: Int = DEFAULT_WAV_BITS_PER_SAMPLE,
    ): ByteArray {
        require(pcmDataSize in 0L..(0xFFFF_FFFFL - 36L)) { "Invalid PCM data size: $pcmDataSize" }
        require(sampleRate > 0) { "Invalid sample rate: $sampleRate" }
        require(channels > 0) { "Invalid channel count: $channels" }
        require(bitsPerSample > 0 && bitsPerSample % 8 == 0) { "Invalid bitsPerSample: $bitsPerSample" }

        val bytesPerSample = bitsPerSample / 8
        val blockAlign = channels * bytesPerSample
        val byteRate = sampleRate * blockAlign
        val chunkSize = (36L + pcmDataSize).toInt()
        val subchunk2Size = pcmDataSize.toInt()

        return ByteBuffer.allocate(WAV_HEADER_SIZE_BYTES)
            .order(ByteOrder.LITTLE_ENDIAN)
            .put('R'.code.toByte())
            .put('I'.code.toByte())
            .put('F'.code.toByte())
            .put('F'.code.toByte())
            .putInt(chunkSize)
            .put('W'.code.toByte())
            .put('A'.code.toByte())
            .put('V'.code.toByte())
            .put('E'.code.toByte())
            .put('f'.code.toByte())
            .put('m'.code.toByte())
            .put('t'.code.toByte())
            .put(' '.code.toByte())
            .putInt(16)
            .putShort(1)
            .putShort(channels.toShort())
            .putInt(sampleRate)
            .putInt(byteRate)
            .putShort(blockAlign.toShort())
            .putShort(bitsPerSample.toShort())
            .put('d'.code.toByte())
            .put('a'.code.toByte())
            .put('t'.code.toByte())
            .put('a'.code.toByte())
            .putInt(subchunk2Size)
            .array()
    }

    fun normalizeMediaRecorderAmplitude(maxAmplitude: Int): Double {
        if (maxAmplitude <= 0) return 0.0
        val linear = (maxAmplitude.toDouble() / MEDIA_RECORDER_MAX_AMPLITUDE).coerceIn(0.0, 1.0)
        return sqrt(linear).coerceIn(0.0, 1.0)
    }

    fun normalizePcm16Rms(samples: ShortArray, count: Int): Double {
        if (count <= 0 || samples.isEmpty()) return 0.0
        val effectiveCount = minOf(count, samples.size)
        var sumSquares = 0.0
        for (i in 0 until effectiveCount) {
            val sample = samples[i].toDouble()
            sumSquares += sample * sample
        }
        val rms = sqrt(sumSquares / effectiveCount.toDouble())
        val normalized = (rms / PCM16_FULL_SCALE).coerceIn(0.0, 1.0)
        if (normalized <= 0.0) return 0.0
        return normalized.pow(PCM16_RMS_GAMMA).coerceIn(0.0, 1.0)
    }

    private fun JsonObject.optString(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.optValidRequestId(key: String): String? =
        optString(key)?.takeIf { it.isNotBlank() && it.length <= MAX_ID_LENGTH }
}
