package ai.bytepioneer.codexhost.android.core

import java.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileDownloadsPolicyTest {
    @Test fun `sanitizes filenames against traversal separators control chars and empty names`() {
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName(null))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName(""))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName("   "))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName("."))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName(".."))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName("..."))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName("../../.."))
        assertEquals("download", MobileDownloadsPolicy.sanitizeFileName("foo/bar/"))

        assertEquals("report.pdf", MobileDownloadsPolicy.sanitizeFileName("report.pdf"))
        assertEquals("中文 报告 (1).pdf", MobileDownloadsPolicy.sanitizeFileName("中文 报告 (1).pdf"))
        assertEquals("passwd", MobileDownloadsPolicy.sanitizeFileName("../../etc/passwd"))
        assertEquals("secret.txt", MobileDownloadsPolicy.sanitizeFileName("""C:\Users\alice\..\secret.txt"""))
        assertEquals("badname.txt", MobileDownloadsPolicy.sanitizeFileName("bad\u0000name\r\n.txt"))
        assertEquals("spoofed.pdf", MobileDownloadsPolicy.sanitizeFileName("spoof\u202Eed.pdf"))
        assertEquals("a.b.txt", MobileDownloadsPolicy.sanitizeFileName("a..b..txt"))
        assertEquals("hidden", MobileDownloadsPolicy.sanitizeFileName("..hidden"))
        assertEquals("a_b_c_d.txt", MobileDownloadsPolicy.sanitizeFileName("a:b*c?d.txt"))

        val longName = "a".repeat(240) + ".tar.gz"
        val sanitizedLong = MobileDownloadsPolicy.sanitizeFileName(longName)
        assertTrue(sanitizedLong.length <= MobileDownloadsPolicy.MAX_FILE_NAME_LENGTH)
        assertTrue(sanitizedLong.endsWith(".tar.gz"))
        assertFalse(sanitizedLong.contains(".."))
    }

    @Test fun `deduplicates colliding filenames while preserving simple and compound extensions`() {
        val existing = mutableSetOf("report.pdf", "report (1).pdf", "archive.tar.gz", "README")
        assertEquals(
            "report (2).pdf",
            MobileDownloadsPolicy.deduplicateFileName("report.pdf") { it in existing },
        )
        assertEquals(
            "archive (1).tar.gz",
            MobileDownloadsPolicy.deduplicateFileName("archive.tar.gz") { it in existing },
        )
        assertEquals(
            "README (1)",
            MobileDownloadsPolicy.deduplicateFileName("README") { it in existing },
        )
        assertEquals(
            "fresh.txt",
            MobileDownloadsPolicy.deduplicateFileName("fresh.txt") { it in existing },
        )
    }

    @Test fun `truncates and deduplicates long cjk filenames within utf8 byte budget without splitting code points`() {
        val longCjk = "文".repeat(90) + ".pdf"
        val sanitized = MobileDownloadsPolicy.sanitizeFileName(longCjk)
        val sanitizedBytes = sanitized.toByteArray(Charsets.UTF_8).size
        assertTrue("Expected <= ${MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES} bytes, got $sanitizedBytes", sanitizedBytes <= MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES)
        assertTrue(sanitized.endsWith(".pdf"))
        assertFalse(sanitized.contains('\uFFFD'))
        assertEquals(sanitized, String(sanitized.toByteArray(Charsets.UTF_8), Charsets.UTF_8))

        val existing = mutableSetOf(sanitized)
        val dedup1 = MobileDownloadsPolicy.deduplicateFileName(longCjk) { it in existing }
        val dedup1Bytes = dedup1.toByteArray(Charsets.UTF_8).size
        assertTrue("Expected <= ${MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES} bytes, got $dedup1Bytes", dedup1Bytes <= MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES)
        assertTrue(dedup1.endsWith(" (1).pdf"))
        assertFalse(dedup1.contains('\uFFFD'))
        assertEquals(dedup1, String(dedup1.toByteArray(Charsets.UTF_8), Charsets.UTF_8))

        existing.add(dedup1)
        val dedup2 = MobileDownloadsPolicy.deduplicateFileName(longCjk) { it in existing }
        val dedup2Bytes = dedup2.toByteArray(Charsets.UTF_8).size
        assertTrue("Expected <= ${MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES} bytes, got $dedup2Bytes", dedup2Bytes <= MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES)
        assertTrue(dedup2.endsWith(" (2).pdf"))
        assertFalse(dedup2.contains('\uFFFD'))

        val longEmoji = "📄".repeat(70) + ".pdf"
        val sanitizedEmoji = MobileDownloadsPolicy.sanitizeFileName(longEmoji)
        assertTrue(sanitizedEmoji.toByteArray(Charsets.UTF_8).size <= MobileDownloadsPolicy.MAX_FILE_NAME_UTF8_BYTES)
        assertTrue(sanitizedEmoji.endsWith(".pdf"))
        assertFalse(sanitizedEmoji.any { it.isHighSurrogate() } && sanitizedEmoji.none { it.isLowSurrogate() })
        assertEquals(sanitizedEmoji, String(sanitizedEmoji.toByteArray(Charsets.UTF_8), Charsets.UTF_8))
    }

    @Test fun `sanitizes mime types and infers fallback from extension`() {
        assertEquals("application/pdf", MobileDownloadsPolicy.sanitizeMimeType("APPLICATION/PDF; charset=utf-8", "doc.bin"))
        assertEquals("image/png", MobileDownloadsPolicy.sanitizeMimeType(null, "shot.PNG"))
        assertEquals("text/markdown", MobileDownloadsPolicy.sanitizeMimeType("application/octet-stream", "README.md"))
        assertEquals("application/octet-stream", MobileDownloadsPolicy.sanitizeMimeType("not a mime\r\n", "unknown.customext"))
    }

    @Test fun `decodes base64 chunks and enforces 2 MiB decoded limit`() {
        val empty = MobileDownloadsPolicy.decodeChunkBase64("")
        assertTrue(empty is DecodeChunkResult.Success)
        assertEquals(0, (empty as DecodeChunkResult.Success).bytes.size)

        val payload = "hello streaming download".toByteArray()
        val encoded = Base64.getEncoder().encodeToString(payload)
        val ok = MobileDownloadsPolicy.decodeChunkBase64(encoded)
        assertTrue(ok is DecodeChunkResult.Success)
        assertArrayEquals(payload, (ok as DecodeChunkResult.Success).bytes)

        val exactMax = ByteArray(MobileDownloadsPolicy.MAX_CHUNK_DECODED_BYTES) { 7 }
        val exactMaxResult = MobileDownloadsPolicy.decodeChunkBase64(Base64.getEncoder().encodeToString(exactMax))
        assertTrue(exactMaxResult is DecodeChunkResult.Success)
        assertEquals(MobileDownloadsPolicy.MAX_CHUNK_DECODED_BYTES, (exactMaxResult as DecodeChunkResult.Success).bytes.size)

        val overLimit = ByteArray(MobileDownloadsPolicy.MAX_CHUNK_DECODED_BYTES + 1) { 9 }
        val overLimitResult = MobileDownloadsPolicy.decodeChunkBase64(Base64.getEncoder().encodeToString(overLimit))
        assertTrue(overLimitResult is DecodeChunkResult.Failure)
        assertEquals(
            MobileDownloadsPolicy.ERROR_CHUNK_TOO_LARGE,
            (overLimitResult as DecodeChunkResult.Failure).code,
        )

        val malformed = MobileDownloadsPolicy.decodeChunkBase64("!!!not-base64!!!")
        assertTrue(malformed is DecodeChunkResult.Failure)
        assertEquals(
            MobileDownloadsPolicy.ERROR_INVALID_BASE64,
            (malformed as DecodeChunkResult.Failure).code,
        )
    }

    @Test fun `parses protocol commands and rejects malformed payloads`() {
        assertEquals(
            MobileDownloadBridgeCommand.Begin(
                requestId = "dl_1",
                id = "job-1",
                fileName = "report.pdf",
                mimeType = "application/pdf",
                totalBytes = 1024L,
            ),
            MobileDownloadsPolicy.parseCommand(
                """{"type":"begin","requestId":"dl_1","id":"job-1","fileName":"report.pdf","mimeType":"application/pdf","totalBytes":1024}""",
            ),
        )
        assertEquals(
            MobileDownloadBridgeCommand.Begin(
                requestId = "dl_2",
                id = "job-2",
                fileName = "notes.txt",
                mimeType = null,
                totalBytes = null,
            ),
            MobileDownloadsPolicy.parseCommand(
                """{"type":"begin","requestId":"dl_2","id":"job-2","fileName":"notes.txt","totalBytes":null}""",
            ),
        )
        assertEquals(
            MobileDownloadBridgeCommand.WriteChunk(requestId = "dl_3", id = "job-1", dataBase64 = "QUJD"),
            MobileDownloadsPolicy.parseCommand(
                """{"type":"writeChunk","requestId":"dl_3","id":"job-1","dataBase64":"QUJD"}""",
            ),
        )
        assertEquals(
            MobileDownloadBridgeCommand.Finish(requestId = "dl_4", id = "job-1"),
            MobileDownloadsPolicy.parseCommand("""{"type":"finish","requestId":"dl_4","id":"job-1"}"""),
        )
        assertEquals(
            MobileDownloadBridgeCommand.Open(requestId = "dl_5", id = "job-1"),
            MobileDownloadsPolicy.parseCommand("""{"type":"open","requestId":"dl_5","id":"job-1"}"""),
        )
        assertEquals(
            MobileDownloadBridgeCommand.Abort(requestId = "dl_6", id = "job-1"),
            MobileDownloadsPolicy.parseCommand("""{"type":"abort","requestId":"dl_6","id":"job-1"}"""),
        )

        // Missing/invalid arguments with a valid requestId return Invalid so JS promises reject cleanly.
        val missingFileName = MobileDownloadsPolicy.parseCommand("""{"type":"begin","requestId":"dl_7","id":"job-1"}""")
        assertTrue(missingFileName is MobileDownloadBridgeCommand.Invalid)
        assertEquals("dl_7", (missingFileName as MobileDownloadBridgeCommand.Invalid).requestId)

        val negativeBytes = MobileDownloadsPolicy.parseCommand(
            """{"type":"begin","requestId":"dl_8","id":"job-1","fileName":"a.txt","totalBytes":-5}""",
        )
        assertTrue(negativeBytes is MobileDownloadBridgeCommand.Invalid)

        val emptyId = MobileDownloadsPolicy.parseCommand("""{"type":"finish","requestId":"dl_9","id":"  "}""")
        assertTrue(emptyId is MobileDownloadBridgeCommand.Invalid)

        // Malformed JSON or missing requestId or unknown type is ignored.
        listOf(
            "",
            "not-json",
            "[]",
            """{}""",
            """{"type":"begin","id":"job-1","fileName":"a.txt"}""",
            """{"type":"unknown","requestId":"dl_10","id":"job-1"}""",
        ).forEach { raw ->
            assertNull("Expected null for: $raw", MobileDownloadsPolicy.parseCommand(raw))
        }
    }

    @Test fun `encodes ok finish and error result payloads`() {
        val ok = parseJsonObject(MobileDownloadsPolicy.encodeOk("dl_1"))
        assertEquals("result", ok.str("type"))
        assertEquals("dl_1", ok.str("requestId"))
        assertEquals(true, ok.bool("ok"))

        val finishOk = parseJsonObject(MobileDownloadsPolicy.encodeFinishOk("dl_2", "Downloads/report.pdf"))
        assertEquals("result", finishOk.str("type"))
        assertEquals("dl_2", finishOk.str("requestId"))
        assertEquals(true, finishOk.bool("ok"))
        assertEquals("downloads", finishOk.str("destination"))
        assertEquals(true, finishOk.bool("canOpen"))
        assertEquals("Downloads/report.pdf", finishOk.str("savedPath"))

        val err = parseJsonObject(MobileDownloadsPolicy.encodeError("dl_3", "chunk_too_large", "Too big"))
        assertEquals("result", err.str("type"))
        assertEquals("dl_3", err.str("requestId"))
        assertEquals(false, err.bool("ok"))
        assertEquals("chunk_too_large", err.str("code"))
        assertEquals("Too big", err.str("message"))
    }

    @Test fun `enforces active concurrency limit duplicate ids bounded completed history and cleanup`() {
        val tracker = MobileDownloadSessionTracker<String, String>(maxActive = 8, maxCompleted = 3)
        for (i in 1..8) {
            assertEquals(BeginDownloadCheck.ALLOWED, tracker.canBegin("id-$i"))
            tracker.putActive("id-$i", "handle-$i")
        }
        assertEquals(BeginDownloadCheck.DUPLICATE_ID, tracker.canBegin("id-1"))
        assertEquals(BeginDownloadCheck.TOO_MANY_ACTIVE, tracker.canBegin("id-9"))

        assertEquals("handle-1", tracker.removeActive("id-1"))
        tracker.recordCompleted("id-1", "done-1")
        assertEquals(BeginDownloadCheck.ALLOWED, tracker.canBegin("id-9"))

        tracker.recordCompleted("id-a", "done-a")
        tracker.recordCompleted("id-b", "done-b")
        tracker.recordCompleted("id-c", "done-c")
        // Bounded completed cache (maxCompleted = 3) evicts oldest "id-1".
        assertNull(tracker.getCompleted("id-1"))
        assertEquals("done-a", tracker.getCompleted("id-a"))
        assertEquals("done-c", tracker.getCompleted("id-c"))

        val drained = tracker.drainActive()
        assertEquals(7, drained.size)
        assertEquals(0, tracker.activeCount)
        assertEquals(3, tracker.completedCount)

        tracker.putActive("id-z", "handle-z")
        val cleared = tracker.clearAll()
        assertEquals(listOf("handle-z"), cleared)
        assertEquals(0, tracker.activeCount)
        assertEquals(0, tracker.completedCount)
    }

    @Test fun `validates fallback download origins schemes and content disposition filenames`() {
        val trusted = Origin.parse("https://host.example.com:8443")!!

        val allowed = MobileDownloadsPolicy.shouldAllowFallbackHttpDownload(
            "https://host.example.com:8443/api/files/report.pdf?download=1",
            trusted,
        )
        assertTrue(allowed is FallbackDownloadDecision.AllowTrustedHttp)

        assertEquals(
            FallbackDownloadDecision.UntrustedOrigin,
            MobileDownloadsPolicy.shouldAllowFallbackHttpDownload("https://evil.example.com/a.pdf", trusted),
        )
        assertEquals(
            FallbackDownloadDecision.UntrustedOrigin,
            MobileDownloadsPolicy.shouldAllowFallbackHttpDownload("http://host.example.com:8443/a.pdf", trusted),
        )
        assertEquals(
            FallbackDownloadDecision.UnsupportedScheme("blob"),
            MobileDownloadsPolicy.shouldAllowFallbackHttpDownload("blob:https://host.example.com:8443/uuid", trusted),
        )
        assertEquals(
            FallbackDownloadDecision.UnsupportedScheme("data"),
            MobileDownloadsPolicy.shouldAllowFallbackHttpDownload("data:text/plain;base64,SGVsbG8=", trusted),
        )

        assertEquals(
            "季度报告.pdf",
            MobileDownloadsPolicy.extractFileNameFromContentDisposition(
                """attachment; filename="fallback.pdf"; filename*=UTF-8''%E5%AD%A3%E5%BA%A6%E6%8A%A5%E5%91%8A.pdf""",
            ),
        )
        assertEquals(
            "sales report.csv",
            MobileDownloadsPolicy.extractFileNameFromContentDisposition(
                """attachment; filename="sales report.csv"""",
            ),
        )
        assertEquals(
            "export.json",
            MobileDownloadsPolicy.resolveFallbackDownloadFileName(
                url = "https://host.example.com:8443/api/v1/export.json?token=1",
                contentDisposition = null,
                mimeType = "application/json",
            ),
        )
        assertEquals(
            "download.pdf",
            MobileDownloadsPolicy.resolveFallbackDownloadFileName(
                url = "https://host.example.com:8443/",
                contentDisposition = null,
                mimeType = "application/pdf",
            ),
        )
    }

    @Test fun `mobile downloads bridge script exposes frozen v1 android contract`() {
        val script = NativeBridgeScript.MOBILE_DOWNLOADS_SCRIPT
        assertTrue(script.contains("__codexhostMobileDownloads"))
        assertTrue(script.contains(NativeBridgeScript.MOBILE_DOWNLOADS_CHANNEL_NAME))
        assertTrue(script.contains("version: 1"))
        assertTrue(script.contains("""platform: "android""""))
        assertTrue(script.contains("window.top !== window"))
        assertTrue(script.contains("Object.freeze"))
        assertTrue(script.contains("Object.defineProperty"))
        assertTrue(script.contains("begin:"))
        assertTrue(script.contains("writeChunk:"))
        assertTrue(script.contains("finish:"))
        assertTrue(script.contains("open:"))
        assertTrue(script.contains("abort:"))
        assertTrue(script.contains("""destination: "downloads""""))
        assertTrue(script.contains("canOpen: true"))
        assertNotNull(MobileDownloadsPolicy.formatSavedPath("report.pdf"))
        assertEquals("Downloads/report.pdf", MobileDownloadsPolicy.formatSavedPath("../report.pdf"))
    }

    private fun parseJsonObject(raw: String): JsonObject =
        Json.parseToJsonElement(raw) as JsonObject

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
}
