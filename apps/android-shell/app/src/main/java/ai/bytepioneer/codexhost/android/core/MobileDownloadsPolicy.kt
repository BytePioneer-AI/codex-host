package ai.bytepioneer.codexhost.android.core

import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal sealed interface MobileDownloadBridgeCommand {
    data class Begin(
        val requestId: String,
        val id: String,
        val fileName: String,
        val mimeType: String?,
        val totalBytes: Long?,
    ) : MobileDownloadBridgeCommand

    data class WriteChunk(
        val requestId: String,
        val id: String,
        val dataBase64: String,
    ) : MobileDownloadBridgeCommand

    data class Finish(
        val requestId: String,
        val id: String,
    ) : MobileDownloadBridgeCommand

    data class Open(
        val requestId: String,
        val id: String,
    ) : MobileDownloadBridgeCommand

    data class Abort(
        val requestId: String,
        val id: String,
    ) : MobileDownloadBridgeCommand

    data class Invalid(
        val requestId: String,
        val code: String,
        val message: String,
    ) : MobileDownloadBridgeCommand
}

internal sealed interface DecodeChunkResult {
    class Success(val bytes: ByteArray) : DecodeChunkResult
    data class Failure(val code: String, val message: String) : DecodeChunkResult
}

internal sealed interface FallbackDownloadDecision {
    data class AllowTrustedHttp(val url: HttpUrl) : FallbackDownloadDecision
    data object UntrustedOrigin : FallbackDownloadDecision
    data class UnsupportedScheme(val scheme: String) : FallbackDownloadDecision
}

internal enum class BeginDownloadCheck {
    ALLOWED,
    DUPLICATE_ID,
    TOO_MANY_ACTIVE,
}

internal class MobileDownloadSessionTracker<ActiveHandle, CompletedHandle>(
    private val maxActive: Int = MobileDownloadsPolicy.MAX_ACTIVE_DOWNLOADS,
    private val maxCompleted: Int = MobileDownloadsPolicy.MAX_COMPLETED_DOWNLOADS,
) {
    private val active = LinkedHashMap<String, ActiveHandle>()
    private val completed = LinkedHashMap<String, CompletedHandle>()

    val activeCount: Int get() = active.size
    val completedCount: Int get() = completed.size

    fun canBegin(id: String): BeginDownloadCheck = when {
        active.containsKey(id) -> BeginDownloadCheck.DUPLICATE_ID
        active.size >= maxActive -> BeginDownloadCheck.TOO_MANY_ACTIVE
        else -> BeginDownloadCheck.ALLOWED
    }

    fun putActive(id: String, handle: ActiveHandle) {
        completed.remove(id)
        active[id] = handle
    }

    fun getActive(id: String): ActiveHandle? = active[id]

    fun removeActive(id: String): ActiveHandle? = active.remove(id)

    fun recordCompleted(id: String, handle: CompletedHandle) {
        completed.remove(id)
        completed[id] = handle
        while (completed.size > maxCompleted) {
            val oldestKey = completed.keys.firstOrNull() ?: break
            completed.remove(oldestKey)
        }
    }

    fun getCompleted(id: String): CompletedHandle? = completed[id]

    fun drainActive(): List<ActiveHandle> {
        if (active.isEmpty()) return emptyList()
        val handles = active.values.toList()
        active.clear()
        return handles
    }

    fun clearAll(): List<ActiveHandle> {
        completed.clear()
        return drainActive()
    }
}

internal object MobileDownloadsPolicy {
    const val MAX_ID_LENGTH: Int = 128
    const val MAX_REQUEST_ID_LENGTH: Int = 128
    const val MAX_FILE_NAME_LENGTH: Int = 180
    const val MAX_FILE_NAME_UTF8_BYTES: Int = 200
    const val MAX_MIME_TYPE_LENGTH: Int = 128
    const val MAX_ACTIVE_DOWNLOADS: Int = 8
    const val MAX_COMPLETED_DOWNLOADS: Int = 32
    const val MAX_CHUNK_DECODED_BYTES: Int = 2 * 1024 * 1024
    const val MAX_CHUNK_BASE64_LENGTH: Int = ((MAX_CHUNK_DECODED_BYTES + 2) / 3) * 4

    const val DEFAULT_FILE_NAME: String = "download"
    const val DEFAULT_MIME_TYPE: String = "application/octet-stream"
    const val DOWNLOADS_DISPLAY_PREFIX: String = "Downloads"

    const val ERROR_INVALID_ARGUMENT: String = "invalid_argument"
    const val ERROR_TOO_MANY_DOWNLOADS: String = "too_many_downloads"
    const val ERROR_DUPLICATE_ID: String = "duplicate_id"
    const val ERROR_NOT_FOUND: String = "not_found"
    const val ERROR_CHUNK_TOO_LARGE: String = "chunk_too_large"
    const val ERROR_INVALID_BASE64: String = "invalid_base64"
    const val ERROR_IO_ERROR: String = "io_error"
    const val ERROR_OPEN_FAILED: String = "open_failed"
    const val ERROR_NO_VIEWER: String = "no_viewer"
    const val ERROR_CANCELLED: String = "cancelled"

    private const val MAX_RAW_BASE64_WITH_WHITESPACE: Int = MAX_CHUNK_BASE64_LENGTH + 65_536
    private const val MAX_PRESERVED_EXTENSION_LENGTH: Int = 16

    private val MIME_TYPE_PATTERN =
        Regex("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$")

    private val COMPOUND_EXTENSIONS = listOf(
        ".tar.gz",
        ".tar.bz2",
        ".tar.xz",
        ".tar.zst",
    )

    private val EXTENSION_TO_MIME: Map<String, String> = mapOf(
        "aac" to "audio/aac",
        "apk" to "application/vnd.android.package-archive",
        "avif" to "image/avif",
        "bmp" to "image/bmp",
        "css" to "text/css",
        "csv" to "text/csv",
        "doc" to "application/msword",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "flac" to "audio/flac",
        "gif" to "image/gif",
        "gz" to "application/gzip",
        "htm" to "text/html",
        "html" to "text/html",
        "jpeg" to "image/jpeg",
        "jpg" to "image/jpeg",
        "js" to "text/javascript",
        "json" to "application/json",
        "log" to "text/plain",
        "m4a" to "audio/mp4",
        "md" to "text/markdown",
        "mjs" to "text/javascript",
        "mov" to "video/quicktime",
        "mp3" to "audio/mpeg",
        "mp4" to "video/mp4",
        "ogg" to "audio/ogg",
        "opus" to "audio/ogg",
        "pdf" to "application/pdf",
        "png" to "image/png",
        "ppt" to "application/vnd.ms-powerpoint",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "py" to "text/plain",
        "sh" to "text/plain",
        "svg" to "image/svg+xml",
        "tar" to "application/x-tar",
        "ts" to "text/plain",
        "tsx" to "text/plain",
        "txt" to "text/plain",
        "wav" to "audio/wav",
        "webm" to "video/webm",
        "webp" to "image/webp",
        "xls" to "application/vnd.ms-excel",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xml" to "application/xml",
        "yaml" to "text/plain",
        "yml" to "text/plain",
        "zip" to "application/zip",
    )

    private val MIME_TO_DEFAULT_EXTENSION: Map<String, String> = mapOf(
        "application/gzip" to "gz",
        "application/json" to "json",
        "application/pdf" to "pdf",
        "application/vnd.android.package-archive" to "apk",
        "application/xml" to "xml",
        "application/zip" to "zip",
        "audio/mpeg" to "mp3",
        "audio/mp4" to "m4a",
        "audio/wav" to "wav",
        "image/gif" to "gif",
        "image/jpeg" to "jpg",
        "image/png" to "png",
        "image/svg+xml" to "svg",
        "image/webp" to "webp",
        "text/csv" to "csv",
        "text/html" to "html",
        "text/markdown" to "md",
        "text/plain" to "txt",
        "video/mp4" to "mp4",
        "video/webm" to "webm",
    )

    fun isValidId(id: String?): Boolean =
        id != null &&
            id.isNotBlank() &&
            id.length <= MAX_ID_LENGTH &&
            id.none { it.isISOControl() }

    fun parseCommand(rawJson: String): MobileDownloadBridgeCommand? {
        val root = runCatching { Json.parseToJsonElement(rawJson) }.getOrNull() as? JsonObject ?: return null
        val requestId = root.optValidRequestId("requestId") ?: return null
        val type = root.optString("type") ?: return null

        val id = root.optString("id")
        if (!isValidId(id)) {
            return if (type in KNOWN_COMMAND_TYPES) {
                MobileDownloadBridgeCommand.Invalid(
                    requestId = requestId,
                    code = ERROR_INVALID_ARGUMENT,
                    message = "Invalid download id",
                )
            } else {
                null
            }
        }
        val validId = id!!

        return when (type) {
            "begin" -> {
                val fileName = root.optString("fileName")
                    ?: return MobileDownloadBridgeCommand.Invalid(
                        requestId = requestId,
                        code = ERROR_INVALID_ARGUMENT,
                        message = "Missing fileName",
                    )
                val mimeElement = root["mimeType"]
                val mimeType = when (mimeElement) {
                    null, JsonNull -> null
                    is JsonPrimitive -> if (mimeElement.isString) mimeElement.content else {
                        return MobileDownloadBridgeCommand.Invalid(
                            requestId = requestId,
                            code = ERROR_INVALID_ARGUMENT,
                            message = "Invalid mimeType",
                        )
                    }
                    else -> return MobileDownloadBridgeCommand.Invalid(
                        requestId = requestId,
                        code = ERROR_INVALID_ARGUMENT,
                        message = "Invalid mimeType",
                    )
                }
                val totalElement = root["totalBytes"]
                val totalBytes = when (totalElement) {
                    null, JsonNull -> null
                    is JsonPrimitive -> {
                        if (totalElement.isString) {
                            return MobileDownloadBridgeCommand.Invalid(
                                requestId = requestId,
                                code = ERROR_INVALID_ARGUMENT,
                                message = "Invalid totalBytes",
                            )
                        }
                        val parsed = totalElement.longOrNull
                        if (parsed == null || parsed < 0L) {
                            return MobileDownloadBridgeCommand.Invalid(
                                requestId = requestId,
                                code = ERROR_INVALID_ARGUMENT,
                                message = "Invalid totalBytes",
                            )
                        }
                        parsed
                    }
                    else -> return MobileDownloadBridgeCommand.Invalid(
                        requestId = requestId,
                        code = ERROR_INVALID_ARGUMENT,
                        message = "Invalid totalBytes",
                    )
                }
                MobileDownloadBridgeCommand.Begin(
                    requestId = requestId,
                    id = validId,
                    fileName = fileName,
                    mimeType = mimeType,
                    totalBytes = totalBytes,
                )
            }

            "writeChunk" -> {
                val dataBase64 = root.optString("dataBase64")
                    ?: return MobileDownloadBridgeCommand.Invalid(
                        requestId = requestId,
                        code = ERROR_INVALID_ARGUMENT,
                        message = "Missing dataBase64",
                    )
                MobileDownloadBridgeCommand.WriteChunk(
                    requestId = requestId,
                    id = validId,
                    dataBase64 = dataBase64,
                )
            }

            "finish" -> MobileDownloadBridgeCommand.Finish(requestId = requestId, id = validId)
            "open" -> MobileDownloadBridgeCommand.Open(requestId = requestId, id = validId)
            "abort" -> MobileDownloadBridgeCommand.Abort(requestId = requestId, id = validId)
            else -> null
        }
    }

    fun encodeOk(requestId: String): String =
        buildJsonObject {
            put("type", "result")
            put("requestId", requestId)
            put("ok", true)
        }.toString()

    fun encodeFinishOk(requestId: String, savedPath: String?): String =
        buildJsonObject {
            put("type", "result")
            put("requestId", requestId)
            put("ok", true)
            put("destination", "downloads")
            put("canOpen", true)
            if (!savedPath.isNullOrBlank()) {
                put("savedPath", savedPath)
            }
        }.toString()

    fun encodeError(requestId: String, code: String, message: String? = null): String =
        buildJsonObject {
            put("type", "result")
            put("requestId", requestId)
            put("ok", false)
            put("code", code)
            if (!message.isNullOrEmpty()) {
                put("message", message)
            }
        }.toString()

    fun formatSavedPath(displayName: String): String =
        "$DOWNLOADS_DISPLAY_PREFIX/${sanitizeFileName(displayName)}"

    fun sanitizeFileName(rawName: String?): String {
        if (rawName.isNullOrBlank()) return DEFAULT_FILE_NAME
        val strippedControl = buildString(rawName.length) {
            for (ch in rawName) {
                if (!isDisallowedControlOrBidi(ch)) {
                    append(ch)
                }
            }
        }
        val lastSegment = strippedControl
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .trim()
        if (lastSegment.isEmpty()) return DEFAULT_FILE_NAME

        val replaced = buildString(lastSegment.length) {
            for (ch in lastSegment) {
                when (ch) {
                    '/', '\\', ':', '*', '?', '"', '<', '>', '|' -> append('_')
                    else -> append(ch)
                }
            }
        }

        var collapsed = replaced
        while (".." in collapsed) {
            collapsed = collapsed.replace("..", ".")
        }
        val trimmed = collapsed.trim { it.isWhitespace() || it == '.' }
        if (trimmed.isEmpty() || trimmed == "." || trimmed == "..") {
            return DEFAULT_FILE_NAME
        }
        val bounded = truncateFileName(trimmed, MAX_FILE_NAME_LENGTH, MAX_FILE_NAME_UTF8_BYTES)
        return bounded.ifBlank { DEFAULT_FILE_NAME }
    }

    fun deduplicateFileName(baseName: String, exists: (String) -> Boolean): String {
        val clean = sanitizeFileName(baseName)
        if (!exists(clean)) return clean
        val (stem, ext) = splitStemAndExtension(clean)
        for (index in 1..999) {
            val suffix = " ($index)$ext"
            val candidate = appendSuffixWithinLimit(stem, suffix)
            if (!exists(candidate)) return candidate
        }
        val fallbackSuffix = "-${System.currentTimeMillis()}$ext"
        return appendSuffixWithinLimit(stem, fallbackSuffix)
    }

    fun sanitizeMimeType(rawMimeType: String?, fileName: String): String {
        val cleaned = rawMimeType
            ?.substringBefore(';')
            ?.trim()
            ?.lowercase(Locale.ROOT)
            ?.takeIf { it.length <= MAX_MIME_TYPE_LENGTH && MIME_TYPE_PATTERN.matches(it) }
        if (cleaned != null && cleaned != DEFAULT_MIME_TYPE) {
            return cleaned
        }
        return inferMimeTypeFromFileName(fileName) ?: DEFAULT_MIME_TYPE
    }

    fun inferMimeTypeFromFileName(fileName: String): String? {
        val ext = fileName.substringAfterLast('.', missingDelimiterValue = "")
            .lowercase(Locale.ROOT)
            .takeIf { it.isNotEmpty() && it.length <= MAX_PRESERVED_EXTENSION_LENGTH }
            ?: return null
        return EXTENSION_TO_MIME[ext]
    }

    fun decodeChunkBase64(dataBase64: String): DecodeChunkResult {
        if (dataBase64.isEmpty()) {
            return DecodeChunkResult.Success(ByteArray(0))
        }
        if (dataBase64.length > MAX_RAW_BASE64_WITH_WHITESPACE) {
            return DecodeChunkResult.Failure(
                code = ERROR_CHUNK_TOO_LARGE,
                message = "Chunk exceeds 2 MiB limit",
            )
        }
        val hasWhitespace = dataBase64.any { it == '\n' || it == '\r' || it == ' ' || it == '\t' }
        val normalized = if (hasWhitespace) {
            buildString(dataBase64.length) {
                for (ch in dataBase64) {
                    if (ch != '\n' && ch != '\r' && ch != ' ' && ch != '\t') {
                        append(ch)
                    }
                }
            }
        } else {
            dataBase64
        }
        if (normalized.isEmpty()) {
            return DecodeChunkResult.Success(ByteArray(0))
        }
        if (normalized.length > MAX_CHUNK_BASE64_LENGTH) {
            return DecodeChunkResult.Failure(
                code = ERROR_CHUNK_TOO_LARGE,
                message = "Chunk exceeds 2 MiB limit",
            )
        }
        val decoded = try {
            Base64.getDecoder().decode(normalized)
        } catch (_: IllegalArgumentException) {
            return DecodeChunkResult.Failure(
                code = ERROR_INVALID_BASE64,
                message = "Invalid base64 chunk",
            )
        }
        if (decoded.size > MAX_CHUNK_DECODED_BYTES) {
            return DecodeChunkResult.Failure(
                code = ERROR_CHUNK_TOO_LARGE,
                message = "Chunk exceeds 2 MiB limit",
            )
        }
        return DecodeChunkResult.Success(decoded)
    }

    fun shouldAllowFallbackHttpDownload(url: String, trustedOrigin: Origin): FallbackDownloadDecision {
        val trimmed = url.trim()
        val scheme = trimmed.substringBefore(':', missingDelimiterValue = "").lowercase(Locale.ROOT)
        if (scheme != "http" && scheme != "https") {
            return FallbackDownloadDecision.UnsupportedScheme(scheme.ifEmpty { "unknown" })
        }
        val parsedOrigin = Origin.parse(trimmed) ?: return FallbackDownloadDecision.UntrustedOrigin
        if (parsedOrigin != trustedOrigin) {
            return FallbackDownloadDecision.UntrustedOrigin
        }
        val httpUrl = trimmed.toHttpUrlOrNull() ?: return FallbackDownloadDecision.UntrustedOrigin
        return FallbackDownloadDecision.AllowTrustedHttp(httpUrl)
    }

    fun extractFileNameFromContentDisposition(contentDisposition: String?): String? {
        if (contentDisposition.isNullOrBlank()) return null
        val utf8Match = RFC5987_FILENAME_REGEX.find(contentDisposition)
        if (utf8Match != null) {
            val rawEncoded = utf8Match.groupValues[1].trim().trim('"')
            val decoded = runCatching {
                URLDecoder.decode(rawEncoded.replace("+", "%2B"), StandardCharsets.UTF_8.name())
            }.getOrNull()
            if (!decoded.isNullOrBlank()) {
                return decoded
            }
        }
        val quotedMatch = QUOTED_FILENAME_REGEX.find(contentDisposition)
        if (quotedMatch != null) {
            val unescaped = quotedMatch.groupValues[1].replace("\\\"", "\"").replace("\\\\", "\\")
            if (unescaped.isNotBlank()) return unescaped
        }
        val bareMatch = BARE_FILENAME_REGEX.find(contentDisposition)
        if (bareMatch != null) {
            val candidate = bareMatch.groupValues[1].trim()
            if (candidate.isNotBlank()) return candidate
        }
        return null
    }

    fun resolveFallbackDownloadFileName(
        url: String,
        contentDisposition: String?,
        mimeType: String?,
    ): String {
        val fromHeader = extractFileNameFromContentDisposition(contentDisposition)
        if (!fromHeader.isNullOrBlank()) {
            return sanitizeFileName(fromHeader)
        }
        val fromPath = url.toHttpUrlOrNull()
            ?.pathSegments
            ?.lastOrNull { it.isNotBlank() }
        if (!fromPath.isNullOrBlank()) {
            return sanitizeFileName(fromPath)
        }
        val cleanMime = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
        val ext = cleanMime?.let { MIME_TO_DEFAULT_EXTENSION[it] }
        return if (ext != null) "$DEFAULT_FILE_NAME.$ext" else DEFAULT_FILE_NAME
    }

    private fun truncateFileName(name: String, maxChars: Int, maxUtf8Bytes: Int): String {
        if (name.length <= maxChars && utf8ByteLength(name) <= maxUtf8Bytes) return name
        val (stem, ext) = splitStemAndExtension(name)
        val extBytes = utf8ByteLength(ext)
        if (ext.isNotEmpty() && ext.length < maxChars && extBytes < maxUtf8Bytes) {
            val truncatedStem = truncateByCodePointLimits(
                value = stem,
                maxChars = maxChars - ext.length,
                maxUtf8Bytes = maxUtf8Bytes - extBytes,
            ).trimEnd { it.isWhitespace() || it == '.' }
            if (truncatedStem.isNotEmpty()) {
                return "$truncatedStem$ext"
            }
        }
        return truncateByCodePointLimits(name, maxChars, maxUtf8Bytes)
            .trimEnd { it.isWhitespace() || it == '.' }
    }

    private fun appendSuffixWithinLimit(stem: String, suffix: String): String {
        val maxStemChars = (MAX_FILE_NAME_LENGTH - suffix.length).coerceAtLeast(0)
        val maxStemBytes = (MAX_FILE_NAME_UTF8_BYTES - utf8ByteLength(suffix)).coerceAtLeast(0)
        val truncatedStem = truncateByCodePointLimits(stem, maxStemChars, maxStemBytes)
            .trimEnd { it.isWhitespace() || it == '.' }
            .ifEmpty { DEFAULT_FILE_NAME }
        return "$truncatedStem$suffix"
    }

    private fun truncateByCodePointLimits(value: String, maxChars: Int, maxUtf8Bytes: Int): String {
        if (maxChars <= 0 || maxUtf8Bytes <= 0) return ""
        val out = StringBuilder(minOf(value.length, maxChars))
        var charCount = 0
        var byteCount = 0
        var index = 0
        while (index < value.length) {
            val codePoint = value.codePointAt(index)
            val cpChars = Character.charCount(codePoint)
            val cpBytes = utf8ByteLength(codePoint)
            if (charCount + cpChars > maxChars || byteCount + cpBytes > maxUtf8Bytes) {
                break
            }
            out.appendCodePoint(codePoint)
            charCount += cpChars
            byteCount += cpBytes
            index += cpChars
        }
        return out.toString()
    }

    private fun utf8ByteLength(codePoint: Int): Int = when {
        codePoint <= 0x7F -> 1
        codePoint <= 0x7FF -> 2
        codePoint <= 0xFFFF -> 3
        else -> 4
    }

    private fun utf8ByteLength(value: String): Int =
        value.toByteArray(StandardCharsets.UTF_8).size

    private fun splitStemAndExtension(name: String): Pair<String, String> {
        val lower = name.lowercase(Locale.ROOT)
        for (compound in COMPOUND_EXTENSIONS) {
            if (lower.endsWith(compound) && name.length > compound.length) {
                val splitIdx = name.length - compound.length
                return name.substring(0, splitIdx) to name.substring(splitIdx)
            }
        }
        val dotIdx = name.lastIndexOf('.')
        if (dotIdx > 0 && dotIdx < name.length - 1) {
            val ext = name.substring(dotIdx)
            if (ext.length <= MAX_PRESERVED_EXTENSION_LENGTH + 1) {
                return name.substring(0, dotIdx) to ext
            }
        }
        return name to ""
    }

    private fun isDisallowedControlOrBidi(ch: Char): Boolean {
        val code = ch.code
        if (code < 0x20 || code == 0x7F || ch.isISOControl()) return true
        return code == 0x200E ||
            code == 0x200F ||
            code in 0x202A..0x202E ||
            code in 0x2066..0x2069
    }

    private fun JsonObject.optString(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonObject.optValidRequestId(key: String): String? =
        optString(key)?.takeIf {
            it.isNotBlank() && it.length <= MAX_REQUEST_ID_LENGTH && it.none { ch -> ch.isISOControl() }
        }

    private val KNOWN_COMMAND_TYPES = setOf("begin", "writeChunk", "finish", "open", "abort")
    private val RFC5987_FILENAME_REGEX =
        Regex("""filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)""")
    private val QUOTED_FILENAME_REGEX =
        Regex("""(?:^|[;\s])filename\s*=\s*"((?:[^"\\]|\\.)*)"(?=[\s;]|$)""", RegexOption.IGNORE_CASE)
    private val BARE_FILENAME_REGEX =
        Regex("""(?:^|[;\s])filename\s*=\s*([^;\s"\r\n]+)""", RegexOption.IGNORE_CASE)
}
