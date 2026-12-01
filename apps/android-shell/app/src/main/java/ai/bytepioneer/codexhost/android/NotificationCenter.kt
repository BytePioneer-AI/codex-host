package ai.bytepioneer.codexhost.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import ai.bytepioneer.codexhost.android.core.RemoteNotificationMessage

internal object NotificationCenter {
    const val CHANNEL_ALERTS = "codexhost_alerts"
    const val CHANNEL_BACKGROUND = "codexhost_background"
    const val FOREGROUND_NOTIFICATION_ID = 1001

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val alertsChannel = NotificationChannel(
            CHANNEL_ALERTS,
            context.getString(R.string.notification_channel_alerts_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = context.getString(R.string.notification_channel_alerts_desc)
        }
        val backgroundChannel = NotificationChannel(
            CHANNEL_BACKGROUND,
            context.getString(R.string.notification_channel_background_name),
            NotificationManager.IMPORTANCE_MIN,
        ).apply {
            description = context.getString(R.string.notification_channel_background_desc)
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
        }
        manager.createNotificationChannel(alertsChannel)
        manager.createNotificationChannel(backgroundChannel)
    }

    fun permissionState(context: Context): String {
        val notificationsEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (granted) return if (notificationsEnabled) "granted" else "denied"
            return if (NotificationPreferences.hasRequestedPermission(context)) "denied" else "prompt"
        }
        return if (notificationsEnabled) "granted" else "denied"
    }

    fun canPostNotifications(context: Context): Boolean = permissionState(context) == "granted"

    @SuppressLint("MissingPermission")
    fun postAlert(
        context: Context,
        hostId: String,
        hostName: String?,
        message: RemoteNotificationMessage,
    ): Boolean {
        if (!canPostNotifications(context)) return false
        ensureChannels(context)
        val openIntent = SessionWebActivity.intent(context, hostId, message.sessionId).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val requestCode = stableNotificationId(hostId, message.tag ?: message.sessionId ?: message.kind)
        val pendingOpen = PendingIntent.getActivity(
            context,
            requestCode,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val title = message.title.ifBlank { context.getString(R.string.app_name) }
        val body = message.body.ifBlank { context.getString(R.string.notification_default_body) }
        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notifications)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .apply {
                if (!hostName.isNullOrBlank()) setSubText(hostName)
            }
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingOpen)
            .build()
        return runCatching {
            NotificationManagerCompat.from(context).notify(requestCode, notification)
            true
        }.getOrDefault(false)
    }

    fun buildForegroundServiceNotification(
        context: Context,
        connectedCount: Int,
        totalCount: Int,
    ): Notification {
        ensureChannels(context)
        val openIntent = Intent(context, HostListActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pendingOpen = PendingIntent.getActivity(
            context,
            FOREGROUND_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = Intent(context, NotificationForegroundService::class.java).apply {
            action = NotificationForegroundService.ACTION_STOP
        }
        val pendingStop = PendingIntent.getService(
            context,
            FOREGROUND_NOTIFICATION_ID + 1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val statusText = when {
            totalCount <= 0 -> context.getString(R.string.notification_bg_status_idle)
            connectedCount > 0 -> context.getString(
                R.string.notification_bg_status_connected,
                connectedCount,
                totalCount,
            )
            else -> context.getString(R.string.notification_bg_status_reconnecting, totalCount)
        }
        return NotificationCompat.Builder(context, CHANNEL_BACKGROUND)
            .setSmallIcon(R.drawable.ic_notifications)
            .setContentTitle(context.getString(R.string.notification_bg_title))
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pendingOpen)
            .addAction(0, context.getString(R.string.notification_bg_stop), pendingStop)
            .build()
    }

    fun openAppNotificationSettings(context: Context) {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { context.startActivity(intent) }
            .onFailure { runCatching { context.startActivity(fallback) } }
    }

    fun openBatteryOptimizationSettings(context: Context) {
        val batteryIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val appDetails = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { context.startActivity(batteryIntent) }
            .onFailure { runCatching { context.startActivity(appDetails) } }
    }

    private fun stableNotificationId(hostId: String, key: String): Int {
        val hash = "$hostId:$key".hashCode()
        val positive = if (hash == Int.MIN_VALUE) 0 else kotlin.math.abs(hash)
        return 2000 + (positive % 1_000_000)
    }
}
