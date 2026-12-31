package ai.bytepioneer.codexhost.android

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import ai.bytepioneer.codexhost.android.core.MobileDownloadsPolicy
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

internal data class ActiveDownloadHandle(
    val id: String,
    val safeFileName: String,
    val resolvedMimeType: String,
    val outputStream: OutputStream,
    val mediaStoreUri: Uri? = null,
    val tempFile: File? = null,
    val targetDir: File? = null,
    var writtenBytes: Long = 0L,
)

internal data class CompletedDownload(
    val id: String,
    val uri: Uri,
    val displayName: String,
    val mimeType: String,
    val savedPath: String,
)

internal enum class OpenDownloadResult {
    OPENED,
    NO_VIEWER,
    FAILED,
}

internal object MobileDownloadStorage {
    private const val NOTIFICATION_CHANNEL_ID = "downloads"
    private const val NOTIFICATION_ID = 90
    private const val NOTIFICATION_TAG_PREFIX = "codexhost:download:"
    private const val STREAM_BUFFER_BYTES = 64 * 1024
    private const val INTERNAL_DOWNLOADS_DIR = "downloads"
    private val nextNotificationRequestCode = AtomicInteger(20_000)
    private val legacyFileCommitLock = Any()

    fun openDownload(
        context: Context,
        id: String,
        rawFileName: String,
        rawMimeType: String?,
    ): ActiveDownloadHandle {
        val safeFileName = MobileDownloadsPolicy.sanitizeFileName(rawFileName)
        val resolvedMimeType = resolveMimeType(rawMimeType, safeFileName)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            openMediaStoreDownload(context, id, safeFileName, resolvedMimeType)
        } else {
            openLegacyAppDownload(context, id, safeFileName, resolvedMimeType)
        }
    }

    fun writeChunk(handle: ActiveDownloadHandle, bytes: ByteArray, offset: Int = 0, length: Int = bytes.size) {
        if (length <= 0) return
        handle.outputStream.write(bytes, offset, length)
        handle.writtenBytes += length.toLong()
    }

    fun finishDownload(context: Context, handle: ActiveDownloadHandle): CompletedDownload {
        handle.outputStream.flush()
        handle.outputStream.close()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && handle.mediaStoreUri != null) {
            finishMediaStoreDownload(context, handle, handle.mediaStoreUri)
        } else {
            finishLegacyAppDownload(context, handle)
        }
    }

    fun abortDownload(context: Context, handle: ActiveDownloadHandle) {
        runCatching { handle.outputStream.close() }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && handle.mediaStoreUri != null) {
            runCatching { context.contentResolver.delete(handle.mediaStoreUri, null, null) }
        }
        handle.tempFile?.let { file ->
            runCatching { file.delete() }
        }
    }

    fun postCompletedNotification(context: Context, completed: CompletedDownload) {
        if (!canPostNotifications(context)) return
        runCatching {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            manager.createNotificationChannel(
                NotificationChannel(
                    NOTIFICATION_CHANNEL_ID,
                    context.getString(R.string.download_notification_channel),
                    NotificationManager.IMPORTANCE_DEFAULT,
                ),
            )
            val viewIntent = buildViewIntent(
                uri = completed.uri,
                mimeType = completed.mimeType,
                displayName = completed.displayName,
                newTask = true,
            )
            val requestCode = nextNotificationRequestCode.incrementAndGet()
            val pendingIntent = PendingIntent.getActivity(
                context,
                requestCode,
                viewIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val notification = NotificationCompat.Builder(context, NOTIFICATION_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_download_done)
                .setContentTitle(completed.displayName)
                .setContentText(context.getString(R.string.download_notification_saved))
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .build()
            manager.notify("$NOTIFICATION_TAG_PREFIX${completed.id}", NOTIFICATION_ID, notification)
        }
    }

    fun openDownloadedFile(context: Context, completed: CompletedDownload): OpenDownloadResult {
        val newTask = context !is android.app.Activity
        val primaryIntent = buildViewIntent(
            uri = completed.uri,
            mimeType = completed.mimeType,
            displayName = completed.displayName,
            newTask = newTask,
        )
        return try {
            context.startActivity(primaryIntent)
            OpenDownloadResult.OPENED
        } catch (_: ActivityNotFoundException) {
            if (completed.mimeType == "*/*") {
                return OpenDownloadResult.NO_VIEWER
            }
            val fallbackIntent = buildViewIntent(
                uri = completed.uri,
                mimeType = "*/*",
                displayName = completed.displayName,
                newTask = newTask,
            )
            try {
                context.startActivity(fallbackIntent)
                OpenDownloadResult.OPENED
            } catch (_: ActivityNotFoundException) {
                OpenDownloadResult.NO_VIEWER
            } catch (_: Exception) {
                OpenDownloadResult.FAILED
            }
        } catch (_: Exception) {
            OpenDownloadResult.FAILED
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun openMediaStoreDownload(
        context: Context,
        id: String,
        safeFileName: String,
        resolvedMimeType: String,
    ): ActiveDownloadHandle {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, safeFileName)
            mediaStoreSafeMimeType(safeFileName, resolvedMimeType)?.let { mime ->
                put(MediaStore.Downloads.MIME_TYPE, mime)
            }
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Could not create MediaStore Downloads entry")
        val rawStream = try {
            resolver.openOutputStream(uri, "w")
                ?: throw IOException("Could not open MediaStore Downloads output stream")
        } catch (error: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw error
        }
        return ActiveDownloadHandle(
            id = id,
            safeFileName = safeFileName,
            resolvedMimeType = resolvedMimeType,
            outputStream = BufferedOutputStream(rawStream, STREAM_BUFFER_BYTES),
            mediaStoreUri = uri,
        )
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun finishMediaStoreDownload(
        context: Context,
        handle: ActiveDownloadHandle,
        uri: Uri,
    ): CompletedDownload {
        val resolver = context.contentResolver
        val doneValues = ContentValues().apply {
            put(MediaStore.Downloads.IS_PENDING, 0)
        }
        resolver.update(uri, doneValues, null, null)
        val actualName = queryDisplayName(context, uri) ?: handle.safeFileName
        return CompletedDownload(
            id = handle.id,
            uri = uri,
            displayName = actualName,
            mimeType = handle.resolvedMimeType,
            savedPath = MobileDownloadsPolicy.formatSavedPath(actualName),
        )
    }

    private fun openLegacyAppDownload(
        context: Context,
        id: String,
        safeFileName: String,
        resolvedMimeType: String,
    ): ActiveDownloadHandle {
        val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: File(context.filesDir, INTERNAL_DOWNLOADS_DIR)
        if (!dir.exists() && !dir.mkdirs()) {
            throw IOException("Could not create downloads directory")
        }
        val tempFile = File(dir, ".download-${UUID.randomUUID()}.part")
        val stream = BufferedOutputStream(FileOutputStream(tempFile), STREAM_BUFFER_BYTES)
        return ActiveDownloadHandle(
            id = id,
            safeFileName = safeFileName,
            resolvedMimeType = resolvedMimeType,
            outputStream = stream,
            tempFile = tempFile,
            targetDir = dir,
        )
    }

    private fun finishLegacyAppDownload(
        context: Context,
        handle: ActiveDownloadHandle,
    ): CompletedDownload {
        val tempFile = handle.tempFile ?: throw IOException("Missing temporary download file")
        val dir = handle.targetDir ?: tempFile.parentFile ?: throw IOException("Missing target directory")
        val (finalName, targetFile) = commitLegacyFile(dir, tempFile, handle.safeFileName)
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.upload",
            targetFile,
        )
        return CompletedDownload(
            id = handle.id,
            uri = uri,
            displayName = finalName,
            mimeType = handle.resolvedMimeType,
            savedPath = MobileDownloadsPolicy.formatSavedPath(finalName),
        )
    }

    private fun commitLegacyFile(
        dir: File,
        tempFile: File,
        safeFileName: String,
    ): Pair<String, File> = synchronized(legacyFileCommitLock) {
        var reservedFile: File? = null
        val finalName = try {
            MobileDownloadsPolicy.deduplicateFileName(safeFileName) { candidate ->
                val candidateFile = File(dir, candidate)
                if (candidateFile.createNewFile()) {
                    reservedFile = candidateFile
                    false
                } else {
                    true
                }
            }
        } catch (error: IOException) {
            reservedFile?.let { runCatching { it.delete() } }
            throw error
        }
        val targetFile = reservedFile ?: File(dir, finalName).also { candidateFile ->
            if (!candidateFile.createNewFile()) {
                throw IOException("Could not reserve unique download filename")
            }
            reservedFile = candidateFile
        }
        try {
            if (!tempFile.renameTo(targetFile)) {
                tempFile.copyTo(targetFile, overwrite = true)
                runCatching { tempFile.delete() }
            }
        } catch (error: Exception) {
            runCatching { targetFile.delete() }
            throw error
        }
        finalName to targetFile
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun queryDisplayName(context: Context, uri: Uri): String? =
        runCatching {
            context.contentResolver.query(
                uri,
                arrayOf(MediaStore.Downloads.DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    cursor.getString(0)?.takeIf { it.isNotBlank() }
                } else {
                    null
                }
            }
        }.getOrNull()

    private fun resolveMimeType(rawMimeType: String?, fileName: String): String {
        val policyMime = MobileDownloadsPolicy.sanitizeMimeType(rawMimeType, fileName)
        if (policyMime != MobileDownloadsPolicy.DEFAULT_MIME_TYPE) {
            return policyMime
        }
        val ext = fileName.substringAfterLast('.', missingDelimiterValue = "")
            .lowercase(Locale.ROOT)
        if (ext.isNotEmpty()) {
            val systemMime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
            if (!systemMime.isNullOrBlank()) {
                return MobileDownloadsPolicy.sanitizeMimeType(systemMime, fileName)
            }
        }
        return policyMime
    }

    // Avoid passing a MIME type that causes MediaStore to append a duplicate extension
    // (for example, turning "main.kt" into "main.kt.txt" when MIME is text/plain).
    private fun mediaStoreSafeMimeType(fileName: String, resolvedMimeType: String): String? {
        val ext = fileName.substringAfterLast('.', missingDelimiterValue = "")
            .lowercase(Locale.ROOT)
        if (ext.isEmpty()) {
            return resolvedMimeType
        }
        val systemMime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
        if (!systemMime.isNullOrBlank()) {
            return systemMime
        }
        return if (resolvedMimeType == MobileDownloadsPolicy.DEFAULT_MIME_TYPE) {
            resolvedMimeType
        } else {
            null
        }
    }

    private fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    private fun buildViewIntent(
        uri: Uri,
        mimeType: String,
        displayName: String,
        newTask: Boolean,
    ): Intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, mimeType)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (newTask) {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        clipData = ClipData.newRawUri(displayName, uri)
    }
}
