package ai.bytepioneer.codexhost.android.core

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceRecorderPolicyTest {
    @Test fun `parses start stop cancel commands and defaults unknown audioFormat to native`() {
        assertEquals(
            VoiceRecorderBridgeCommand.Start(requestId = "vr_1", audioFormat = VoiceAudioFormat.NATIVE),
            VoiceRecorderPolicy.parseCommand("""{"type":"start","requestId":"vr_1","audioFormat":"native"}"""),
        )
        assertEquals(
            VoiceRecorderBridgeCommand.Start(requestId = "vr_2", audioFormat = VoiceAudioFormat.WAV),
            VoiceRecorderPolicy.parseCommand("""{"type":"start","requestId":"vr_2","audioFormat":"wav"}"""),
        )
        assertEquals(
            VoiceRecorderBridgeCommand.Start(requestId = "vr_3", audioFormat = VoiceAudioFormat.NATIVE),
            VoiceRecorderPolicy.parseCommand("""{"type":"start","requestId":"vr_3"}"""),
        )
        assertEquals(
            VoiceRecorderBridgeCommand.Start(requestId = "vr_4", audioFormat = VoiceAudioFormat.NATIVE),
            VoiceRecorderPolicy.parseCommand("""{"type":"start","requestId":"vr_4","audioFormat":"ogg"}"""),
        )
        assertEquals(
            VoiceRecorderBridgeCommand.Start(requestId = "vr_5", audioFormat = VoiceAudioFormat.NATIVE),
            VoiceRecorderPolicy.parseCommand("""{"type":"start","requestId":"vr_5","audioFormat":123}"""),
        )
        assertEquals(
            VoiceRecorderBridgeCommand.Stop(requestId = "vr_6"),
            VoiceRecorderPolicy.parseCommand("""{"type":"stop","requestId":"vr_6"}"""),
        )
        assertEquals(
            VoiceRecorderBridgeCommand.Cancel(requestId = "vr_7"),
            VoiceRecorderPolicy.parseCommand("""{"type":"cancel","requestId":"vr_7"}"""),
        )
    }

    @Test fun `rejects malformed commands or invalid request ids`() {
        val tooLongId = "a".repeat(VoiceRecorderPolicy.MAX_ID_LENGTH + 1)
        listOf(
            "",
            "not-json",
            "[]",
            """{}""",
            """{"type":"start"}""",
            """{"type":"start","requestId":""}""",
            """{"type":"start","requestId":"   "}""",
            """{"type":"start","requestId":123}""",
            """{"type":"start","requestId":"$tooLongId"}""",
            """{"type":"stop","requestId":""}""",
            """{"type":"cancel","requestId":" "}""",
            """{"type":"unknown","requestId":"vr_1"}""",
        ).forEach { raw ->
            assertNull("Expected null for: $raw", VoiceRecorderPolicy.parseCommand(raw))
        }

        val maxLenId = "b".repeat(VoiceRecorderPolicy.MAX_ID_LENGTH)
        assertEquals(
            VoiceRecorderBridgeCommand.Stop(requestId = maxLenId),
            VoiceRecorderPolicy.parseCommand("""{"type":"stop","requestId":"$maxLenId"}"""),
        )
    }

    @Test fun `encodes bridge results level and error payloads accurately`() {
        val startOk = parseJsonObject(VoiceRecorderPolicy.encodeStartOk("r1"))
        assertEquals("startResult", startOk.str("type"))
        assertEquals("r1", startOk.str("requestId"))
        assertEquals(true, startOk.bool("ok"))

        val startErr = parseJsonObject(VoiceRecorderPolicy.encodeStartError("r2", "permission_denied", "Denied"))
        assertEquals("startResult", startErr.str("type"))
        assertEquals("r2", startErr.str("requestId"))
        assertEquals(false, startErr.bool("ok"))
        assertEquals("permission_denied", startErr.str("code"))
        assertEquals("Denied", startErr.str("message"))

        val startErrNoMsg = parseJsonObject(VoiceRecorderPolicy.encodeStartError("r3", "busy"))
        assertFalse(startErrNoMsg.containsKey("message"))

        val stopOk = parseJsonObject(VoiceRecorderPolicy.encodeStopOk("r4", "QUJD", "audio/wav"))
        assertEquals("stopResult", stopOk.str("type"))
        assertEquals("r4", stopOk.str("requestId"))
        assertEquals(true, stopOk.bool("ok"))
        assertEquals("QUJD", stopOk.str("audioBase64"))
        assertEquals("audio/wav", stopOk.str("mimeType"))

        val stopErr = parseJsonObject(VoiceRecorderPolicy.encodeStopError("r5", "audio_empty", "Empty"))
        assertEquals("stopResult", stopErr.str("type"))
        assertEquals("r5", stopErr.str("requestId"))
        assertEquals(false, stopErr.bool("ok"))
        assertEquals("audio_empty", stopErr.str("code"))
        assertEquals("Empty", stopErr.str("message"))

        val cancelOk = parseJsonObject(VoiceRecorderPolicy.encodeCancelOk("r6"))
        assertEquals("cancelResult", cancelOk.str("type"))
        assertEquals("r6", cancelOk.str("requestId"))
        assertEquals(true, cancelOk.bool("ok"))

        val levelLow = parseJsonObject(VoiceRecorderPolicy.encodeLevel(-0.5))
        assertEquals("level", levelLow.str("type"))
        assertEquals(0.0, levelLow.dbl("level")!!, 1e-9)

        val levelHigh = parseJsonObject(VoiceRecorderPolicy.encodeLevel(1.8))
        assertEquals(1.0, levelHigh.dbl("level")!!, 1e-9)

        val levelNaN = parseJsonObject(VoiceRecorderPolicy.encodeLevel(Double.NaN))
        assertEquals(0.0, levelNaN.dbl("level")!!, 1e-9)

        val levelNormal = parseJsonObject(VoiceRecorderPolicy.encodeLevel(0.42))
        assertEquals(0.42, levelNormal.dbl("level")!!, 1e-9)

        val errorPayload = parseJsonObject(VoiceRecorderPolicy.encodeError("too_large", "Max size"))
        assertEquals("error", errorPayload.str("type"))
        assertEquals("too_large", errorPayload.str("code"))
        assertEquals("Max size", errorPayload.str("message"))

        val errorNoMsg = parseJsonObject(VoiceRecorderPolicy.encodeError("interrupted"))
        assertEquals("interrupted", errorNoMsg.str("code"))
        assertFalse(errorNoMsg.containsKey("message"))
    }

    @Test fun `builds valid 44-byte little-endian riff wave header`() {
        val pcmBytes = 32_000L
        val header = VoiceRecorderPolicy.buildWavHeader(pcmDataSize = pcmBytes)
        assertEquals(44, header.size)

        assertEquals("RIFF", String(header, 0, 4, Charsets.US_ASCII))
        assertEquals("WAVE", String(header, 8, 4, Charsets.US_ASCII))
        assertEquals("fmt ", String(header, 12, 4, Charsets.US_ASCII))
        assertEquals("data", String(header, 36, 4, Charsets.US_ASCII))

        val buf = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(36 + pcmBytes.toInt(), buf.getInt(4))
        assertEquals(16, buf.getInt(16)) // PCM fmt chunk size
        assertEquals(1.toShort(), buf.getShort(20)) // AudioFormat = PCM
        assertEquals(1.toShort(), buf.getShort(22)) // Channels = mono
        assertEquals(16_000, buf.getInt(24)) // SampleRate = 16kHz
        assertEquals(32_000, buf.getInt(28)) // ByteRate = 16000 * 1 * 2
        assertEquals(2.toShort(), buf.getShort(32)) // BlockAlign = 1 * 2
        assertEquals(16.toShort(), buf.getShort(34)) // BitsPerSample = 16
        assertEquals(pcmBytes.toInt(), buf.getInt(40)) // Subchunk2Size

        val emptyHeader = VoiceRecorderPolicy.buildWavHeader(pcmDataSize = 0L)
        val emptyBuf = ByteBuffer.wrap(emptyHeader).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(36, emptyBuf.getInt(4))
        assertEquals(0, emptyBuf.getInt(40))
    }

    @Test fun `normalizes media recorder amplitude monotonically within unit interval`() {
        assertEquals(0.0, VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(-10), 1e-9)
        assertEquals(0.0, VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(0), 1e-9)
        assertEquals(1.0, VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(32_767), 1e-9)
        assertEquals(1.0, VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(50_000), 1e-9)

        val l1 = VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(200)
        val l2 = VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(2_000)
        val l3 = VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(10_000)
        val l4 = VoiceRecorderPolicy.normalizeMediaRecorderAmplitude(32_767)
        assertTrue(l1 > 0.0 && l1 < l2 && l2 < l3 && l3 < l4)
    }

    @Test fun `normalizes pcm16 rms safely and monotonically`() {
        assertEquals(0.0, VoiceRecorderPolicy.normalizePcm16Rms(ShortArray(0), 0), 1e-9)
        assertEquals(0.0, VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(1000, 2000), 0), 1e-9)
        assertEquals(0.0, VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(0, 0, 0, 0), 4), 1e-9)

        val minValLevel = VoiceRecorderPolicy.normalizePcm16Rms(
            shortArrayOf(Short.MIN_VALUE, Short.MIN_VALUE, Short.MIN_VALUE, Short.MIN_VALUE),
            4,
        )
        assertEquals(1.0, minValLevel, 1e-9)

        // Respects count parameter when smaller than array size.
        assertEquals(0.0, VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(0, 0, 20_000, 20_000), 2), 1e-9)

        val quiet = VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(300, -300, 300, -300), 4)
        val speech = VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(3_000, -3_000, 3_000, -3_000), 4)
        val loud = VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(15_000, -15_000, 15_000, -15_000), 4)
        val peak = VoiceRecorderPolicy.normalizePcm16Rms(shortArrayOf(Short.MAX_VALUE, Short.MAX_VALUE), 2)
        assertTrue(quiet > 0.0 && quiet < speech && speech < loud && loud < peak && peak <= 1.0)
    }

    @Test fun `voice recorder bridge script exposes frozen v1 mobile contract`() {
        val script = NativeBridgeScript.VOICE_RECORDER_SCRIPT
        assertTrue(script.contains("__codexhostMobileVoiceRecorder"))
        assertTrue(script.contains("version: 1"))
        assertTrue(script.contains(NativeBridgeScript.VOICE_RECORDER_CHANNEL_NAME))
        assertTrue(script.contains("window.top !== window"))
        assertTrue(script.contains("Object.freeze"))
        assertTrue(script.contains("Object.defineProperty"))
        assertTrue(script.contains("onLevel"))
        assertTrue(script.contains("onError"))
    }

    private fun parseJsonObject(raw: String): JsonObject =
        Json.parseToJsonElement(raw) as JsonObject

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull

    private fun JsonObject.dbl(key: String): Double? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
}
