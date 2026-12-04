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
import java.util.concurrent.CopyOnWriteArraySet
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

    private val stateLock = Any()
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
    private val watchers = LinkedHashMap<String, HostWatcher>()
    private var destroyed = false
    private var observingNetwork = false

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val activeWatchers = synchronized(stateLock) {
                if (destroyed) emptyList() else watchers.values.toList()
            }
            activeWatchers.forEach { it.nudgeReconnect() }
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
        val toClose = synchronized(stateLock) {
            destroyed = true
            val list = watchers.values.toList()
            watchers.clear()
            list.forEach { it.markClosedLocked() }
            currentStatus = Status(running = false, connectedHosts = 0, totalHosts = 0)
            list
        }
        toClose.forEach { it.closeSocketOutsideLock() }
        notifyStatusListeners()
        scope.cancel()
        super.onDestroy()
    }

    private fun promoteForeground() {
        val snapshot = synchronized(stateLock) {
            if (destroyed) return
            computeStatusLocked(running = true).also { currentStatus = it }
        }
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
        notifyStatusListeners()
    }

    private fun publishStatusIfAlive() {
        val snapshot = synchronized(stateLock) {
            if (destroyed) return
            computeStatusLocked(running = true).also { currentStatus = it }
        }
        val notification = NotificationCenter.buildForegroundServiceNotification(
            context = this,
            connectedCount = snapshot.connectedHosts,
            totalCount = snapshot.totalHosts,
        )
        val manager = getSystemService(android.app.NotificationManager::class.java)
        manager?.notify(NotificationCenter.FOREGROUND_NOTIFICATION_ID, notification)
        notifyStatusListeners()
    }

    private fun computeStatusLocked(running: Boolean): Status {
        val total = watchers.size
        val connected = watchers.values.count { it.isConnectedLocked }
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
        val removed = mutableListOf<HostWatcher>()
        val added = mutableListOf<HostWatcher>()
        synchronized(stateLock) {
            if (destroyed) return
            val iterator = watchers.entries.iterator()
            while (iterator.hasNext()) {
                val (hostId, watcher) = iterator.next()
                val next = targetMap[hostId]
                if (next == null || watcher.target != next) {
                    watcher.markClosedLocked()
                    removed.add(watcher)
                    iterator.remove()
                }
            }
            for (target in targets) {
                if (!watchers.containsKey(target.hostId)) {
                    val watcher = HostWatcher(target)
                    watchers[target.hostId] = watcher
                    added.add(watcher)
                }
            }
        }
        removed.forEach { it.closeSocketOutsideLock() }
        added.forEach { it.start() }
        publishStatusIfAlive()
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
        var isConnectedLocked: Boolean = false
            private set
        private var closed = false
        private var authFailed = false
        private var socket: WebSocket? = null
        private var pendingCloseSocket: WebSocket? = null
        private var reconnectJob: Job? = null
        private var heartbeatJob: Job? = null
        private var attempts = 0

        fun start() {
            connect()
        }

        fun nudgeReconnect() {
            val shouldConnect = synchronized(stateLock) {
                if (destroyed || closed || authFailed || isConnectedLocked) return
                reconnectJob?.cancel()
                reconnectJob = null
                attempts = 0
                true
            }
            if (shouldConnect) connect()
        }

        fun markClosedLocked() {
            closed = true
            isConnectedLocked = false
            reconnectJob?.cancel()
            reconnectJob = null
            heartbeatJob?.cancel()
            heartbeatJob = null
            pendingCloseSocket = socket
            socket = null
        }

        fun closeSocketOutsideLock() {
            pendingCloseSocket?.close(1000, "stopped")
            pendingCloseSocket = null
        }

        private fun connect() {
            val previousSocket: WebSocket?
            val newSocket: WebSocket
            synchronized(stateLock) {
                if (destroyed || closed || authFailed) return
                previousSocket = socket
                isConnectedLocked = false
                heartbeatJob?.cancel()
                heartbeatJob = null
                val request = Request.Builder()
                    .url(RemoteNotificationProtocol.buildMuxWebSocketUrl(target.origin))
                    .header("Authorization", "Bearer ${target.token}")
                    .build()
                newSocket = client.newWebSocket(request, object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        val active = synchronized(stateLock) {
                            if (destroyed || closed || socket !== webSocket) {
                                false
                            } else {
                                attempts = 0
                                isConnectedLocked = true
                                startHeartbeatLocked(webSocket)
                                true
                            }
                        }
                        if (!active) {
                            webSocket.close(1000, "stale")
                            return
                        }
                        webSocket.send(RemoteNotificationProtocol.openEventsFrame(streamId))
                        publishStatusIfAlive()
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        val isCurrent = synchronized(stateLock) {
                            !destroyed && !closed && socket === webSocket
                        }
                        if (!isCurrent) return
                        val message = RemoteNotificationProtocol.parseNotificationFrame(text, streamId) ?: return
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
                        handleDisconnect(webSocket, httpStatus = null)
                    }

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        handleDisconnect(webSocket, httpStatus = response?.code)
                    }
                })
                socket = newSocket
            }
            previousSocket?.cancel()
        }

        private fun startHeartbeatLocked(webSocket: WebSocket) {
            heartbeatJob?.cancel()
            heartbeatJob = scope.launch {
                while (isActive) {
                    delay(HEARTBEAT_INTERVAL_MS)
                    val stillCurrent = synchronized(stateLock) {
                        !destroyed && !closed && socket === webSocket
                    }
                    if (!stillCurrent) break
                    webSocket.send(RemoteNotificationProtocol.pingFrame("hb"))
                }
            }
        }

        private fun handleDisconnect(failedSocket: WebSocket, httpStatus: Int?) {
            val shouldPublish = synchronized(stateLock) {
                if (socket !== failedSocket) return
                isConnectedLocked = false
                heartbeatJob?.cancel()
                heartbeatJob = null
                socket = null
                if (destroyed || closed) return
                if (RemoteNotificationProtocol.shouldStopRetryingForHttpStatus(httpStatus)) {
                    authFailed = true
                } else {
                    val delayMs = RemoteNotificationProtocol.computeReconnectDelayMillis(attempts)
                    attempts += 1
                    reconnectJob?.cancel()
                    reconnectJob = scope.launch {
                        delay(delayMs)
                        connect()
                    }
                }
                true
            }
            if (shouldPublish) publishStatusIfAlive()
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

        private val statusListeners = CopyOnWriteArraySet<() -> Unit>()

        fun addStatusListener(listener: () -> Unit) {
            statusListeners.add(listener)
        }

        fun removeStatusListener(listener: () -> Unit) {
            statusListeners.remove(listener)
        }

        private fun notifyStatusListeners() {
            statusListeners.forEach { runCatching { it() } }
        }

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
