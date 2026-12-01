package ai.bytepioneer.codexhost.android

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.RemoteNotificationProtocol
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

internal class NotificationForegroundService : Service() {
    internal data class Status(
        val running: Boolean,
        val connectedHosts: Int,
        val totalHosts: Int,
    )

    private data class HostConnectionTarget(
        val hostId: String,
        val hostName: String,
        val origin: Origin,
        val token: String,
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val client by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }
    private val store by lazy { HostStore(this) }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val watchers = ConcurrentHashMap<String, HostWatcher>()
    private var observingNetwork = false

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            watchers.values.forEach { it.nudgeReconnect() }
        }
    }

    override fun onCreate() {
        super.onCreate()
        NotificationCenter.ensureChannels(this)
        connectivity?.let {
            observingNetwork = runCatching { it.registerDefaultNetworkCallback(networkCallback) }.isSuccess
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            NotificationPreferences.setEnabled(this, false)
            stopSelf()
            return START_NOT_STICKY
        }
        promoteForeground()
        reconcileWatchers()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        if (observingNetwork) {
            runCatching { connectivity?.unregisterNetworkCallback(networkCallback) }
            observingNetwork = false
        }
        watchers.values.forEach { it.close() }
        watchers.clear()
        currentStatus = Status(running = false, connectedHosts = 0, totalHosts = 0)
        scope.cancel()
        super.onDestroy()
    }

    private fun promoteForeground() {
        val snapshot = computeStatus(running = true)
        currentStatus = snapshot
        val notification = NotificationCenter.buildForegroundServiceNotification(
            context = this,
            connectedCount = snapshot.connectedHosts,
            totalCount = snapshot.totalHosts,
        )
        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        } else {
            0
        }
        ServiceCompat.startForeground(
            this,
            NotificationCenter.FOREGROUND_NOTIFICATION_ID,
            notification,
            serviceType,
        )
    }

    private fun updateForegroundNotification() {
        val snapshot = computeStatus(running = true)
        currentStatus = snapshot
        val notification = NotificationCenter.buildForegroundServiceNotification(
            context = this,
            connectedCount = snapshot.connectedHosts,
            totalCount = snapshot.totalHosts,
        )
        val manager = getSystemService(android.app.NotificationManager::class.java)
        manager?.notify(NotificationCenter.FOREGROUND_NOTIFICATION_ID, notification)
    }

    private fun computeStatus(running: Boolean): Status {
        val total = watchers.size
        val connected = watchers.values.count { it.isConnected }
        return Status(running = running, connectedHosts = connected, totalHosts = total)
    }

    private fun reconcileWatchers() {
        if (
            !NotificationPreferences.isEnabled(this) ||
            NotificationPreferences.transportMode(this) != NotificationTransportMode.DIRECT_BACKGROUND ||
            !NotificationCenter.canPostNotifications(this)
        ) {
            stopSelf()
            return
        }
        val targets = loadTargets()
        if (targets.isEmpty()) {
            stopSelf()
            return
        }
        val targetMap = targets.associateBy { it.hostId }
        for ((hostId, watcher) in watchers.entries.toList()) {
            val next = targetMap[hostId]
            if (next == null || watcher.target != next) {
                watchers.remove(hostId)?.close()
            }
        }
        for (target in targets) {
            if (!watchers.containsKey(target.hostId)) {
                val watcher = HostWatcher(target)
                watchers[target.hostId] = watcher
                watcher.start()
            }
        }
        updateForegroundNotification()
    }

    private fun loadTargets(): List<HostConnectionTarget> = runCatching {
        store.list().mapNotNull { profile ->
            val stored = store.get(profile.id) ?: return@mapNotNull null
            val token = stored.token?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val origin = Origin.parse(stored.profile.origin) ?: return@mapNotNull null
            HostConnectionTarget(
                hostId = stored.profile.id,
                hostName = stored.profile.name,
                origin = origin,
                token = token,
            )
        }
    }.getOrDefault(emptyList())

    private inner class HostWatcher(val target: HostConnectionTarget) {
        private val streamId = "android-bg-events"
        @Volatile
        var isConnected: Boolean = false
            private set
        @Volatile
        private var closed = false
        @Volatile
        private var authFailed = false
        @Volatile
        private var socket: WebSocket? = null
        private var reconnectJob: Job? = null
        private var heartbeatJob: Job? = null
        private var attempts = 0

        fun start() {
            if (closed || authFailed) return
            connect()
        }

        fun nudgeReconnect() {
            if (closed || authFailed || isConnected) return
            reconnectJob?.cancel()
            reconnectJob = null
            attempts = 0
            connect()
        }

        fun close() {
            closed = true
            isConnected = false
            reconnectJob?.cancel()
            heartbeatJob?.cancel()
            socket?.close(1000, "stopped")
            socket = null
        }

        private fun connect() {
            if (closed || authFailed) return
            socket?.cancel()
            val request = Request.Builder()
                .url(RemoteNotificationProtocol.buildMuxWebSocketUrl(target.origin))
                .header("Authorization", "Bearer ${target.token}")
                .build()
            socket = client.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (closed || socket !== webSocket) {
                        webSocket.close(1000, "stale")
                        return
                    }
                    attempts = 0
                    isConnected = true
                    webSocket.send(RemoteNotificationProtocol.openEventsFrame(streamId))
                    startHeartbeat(webSocket)
                    updateForegroundNotification()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (closed || socket !== webSocket) return
                    val message = RemoteNotificationProtocol.parseNotificationFrame(text, streamId) ?: return
                    // When the user is actively viewing this exact host in SessionWebActivity,
                    // let the live Web UI bridge decide whether to notify (suppresses duplicate alerts).
                    if (foregroundHostId == target.hostId) return
                    NotificationCenter.postAlert(
                        context = this@NotificationForegroundService,
                        hostId = target.hostId,
                        hostName = target.hostName,
                        message = message,
                    )
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (socket !== webSocket) return
                    handleDisconnect(httpStatus = null)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (socket !== webSocket) return
                    handleDisconnect(httpStatus = response?.code)
                }
            })
        }

        private fun startHeartbeat(webSocket: WebSocket) {
            heartbeatJob?.cancel()
            heartbeatJob = scope.launch {
                while (isActive && !closed && socket === webSocket) {
                    delay(HEARTBEAT_INTERVAL_MS)
                    if (!closed && socket === webSocket) {
                        webSocket.send(RemoteNotificationProtocol.pingFrame("hb"))
                    }
                }
            }
        }

        private fun handleDisconnect(httpStatus: Int?) {
            isConnected = false
            heartbeatJob?.cancel()
            heartbeatJob = null
            socket = null
            updateForegroundNotification()
            if (closed) return
            if (RemoteNotificationProtocol.shouldStopRetryingForHttpStatus(httpStatus)) {
                authFailed = true
                return
            }
            val delayMs = RemoteNotificationProtocol.computeReconnectDelayMillis(attempts)
            attempts += 1
            reconnectJob?.cancel()
            reconnectJob = scope.launch {
                delay(delayMs)
                if (!closed && !authFailed) connect()
            }
        }
    }

    companion object {
        const val ACTION_SYNC = "ai.bytepioneer.codexhost.android.action.SYNC_NOTIFICATIONS"
        const val ACTION_STOP = "ai.bytepioneer.codexhost.android.action.STOP_NOTIFICATIONS"
        private const val HEARTBEAT_INTERVAL_MS = 30_000L

        @Volatile
        private var foregroundHostId: String? = null

        @Volatile
        private var currentStatus: Status = Status(running = false, connectedHosts = 0, totalHosts = 0)

        fun setForegroundHostId(hostId: String?) {
            foregroundHostId = hostId
        }

        fun activeForegroundHostId(): String? = foregroundHostId

        fun status(): Status = currentStatus

        fun sync(context: Context) {
            val appContext = context.applicationContext
            val shouldRun = NotificationPreferences.isEnabled(appContext) &&
                NotificationPreferences.transportMode(appContext) == NotificationTransportMode.DIRECT_BACKGROUND &&
                NotificationCenter.canPostNotifications(appContext) &&
                runCatching { HostStore(appContext).list().isNotEmpty() }.getOrDefault(false)
            val intent = Intent(appContext, NotificationForegroundService::class.java).apply {
                action = ACTION_SYNC
            }
            if (shouldRun) {
                runCatching { ContextCompat.startForegroundService(appContext, intent) }
            } else {
                runCatching { appContext.stopService(intent) }
            }
        }
    }
}
