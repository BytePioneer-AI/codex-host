package ai.bytepioneer.codexhost.android

import android.app.*
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import ai.bytepioneer.codexhost.android.core.DirectEvent
import ai.bytepioneer.codexhost.android.core.DirectEvents
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.RelayClientKeyManager
import ai.bytepioneer.codexhost.android.core.RelayV2EventListener
import ai.bytepioneer.codexhost.android.core.RelayV2EventSession
import ai.bytepioneer.codexhost.android.core.RelayV2Profile
import ai.bytepioneer.codexhost.android.core.RelayV2Termination
import ai.bytepioneer.codexhost.android.core.SpkiPinVerifier
import ai.bytepioneer.codexhost.android.core.StoredHost
import ai.bytepioneer.codexhost.android.core.systemDefaultTrustManager
import java.net.Proxy
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManager
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.*

internal class DirectNotificationService : Service() {
    companion object {
        const val LINK = "direct-link"

        fun statusChannel(context: Context): NotificationChannel {
            val manager = context.getSystemService(NotificationManager::class.java)!!
            manager.createNotificationChannel(NotificationChannel(
                LINK, context.getString(R.string.notify_status), NotificationManager.IMPORTANCE_LOW,
            ))
            return manager.getNotificationChannel(LINK)
        }
        private const val STATUS_ID = 80
        private const val TASK_ID = 81
        private const val HOST = "pairedHost"
        const val SESSION = "notificationSession"
        const val ROOM = "notificationRoom"
        @Volatile var listening: String? = null
            private set

        private val readyRelay = MutableStateFlow<Pair<String, RelayV2Profile>?>(null)
        val readyRelayHost = readyRelay.asStateFlow()

        fun start(context: Context, id: String) {
            ContextCompat.startForegroundService(context, Intent(context, DirectNotificationService::class.java).putExtra(HOST, id))
        }

        fun stop(context: Context, id: String) {
            TaskNotifications.forget(id)
            if (id == listening) context.stopService(Intent(context, DirectNotificationService::class.java))
            clearAlerts(context, id)
        }

        private fun clearAlerts(context: Context, id: String) {
            val manager = context.getSystemService(NotificationManager::class.java)!!
            for (item in manager.activeNotifications) {
                if (item.id != TASK_ID) continue
                val uri = item.tag?.let(Uri::parse) ?: continue
                if (uri.scheme == "codexhost" && uri.authority == "notification" &&
                    uri.pathSegments.firstOrNull() == id
                ) manager.cancel(item.tag, TASK_ID)
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val manager by lazy { getSystemService(NotificationManager::class.java)!! }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java)!! }
    private var network: Network? = null
    private var socket: WebSocket? = null
    private var relaySession: RelayV2EventSession? = null
    private var attempt = 0
    private var hostName = ""
    private var client: OkHttpClient? = null
    private var clientHost: StoredHost? = null
    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onLost(old: Network) {
            main.post { if (old == network) changeNetwork() }
        }

        override fun onAvailable(available: Network) {
            main.post { if (network != available && available == connectivity.activeNetwork) changeNetwork() }
        }
    }

    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        super.onCreate()
        statusChannel(this)
        connectivity.registerDefaultNetworkCallback(networks)
    }

    private fun status(message: Int) {
        val stop = PendingIntent.getService(this, 0, Intent(this, DirectNotificationService::class.java)
            .setAction("stop"), PendingIntent.FLAG_IMMUTABLE)
        val notice = NotificationCompat.Builder(this, LINK)
            .setSmallIcon(R.drawable.ic_direct_bell)
            .setContentTitle(getString(message)).setContentText(hostName)
            .setOngoing(true).setOnlyAlertOnce(true)
            .addAction(0, getString(R.string.notify_stop), stop)
            .build()
        startForeground(STATUS_ID, notice)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        reset()
        val id = intent?.getStringExtra(HOST)
        if (intent?.action == "stop") TaskNotifications.enable(this, false)
        if (id == null || id != TaskNotifications.current || !TaskNotifications.enabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        listening = id
        attempt = 0
        hostName = ""
        status(R.string.notify_connecting)
        changeNetwork()
        return START_NOT_STICKY
    }

    private fun changeNetwork() {
        val id = listening ?: return
        disconnect()
        val current = connectivity.activeNetwork
        val snapshot = runCatching { HostStore.getInstance(this).get(id) }.getOrNull()
            ?: return finishListening(R.string.notify_failed)
        val profile = snapshot.profile
        val relayV2 = profile.relayV2
        val builder = OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
            .pingInterval(30, TimeUnit.SECONDS)
        if (relayV2 != null) {
            val relayOrigin = SpkiPinVerifier.parseTlsOrigin(relayV2.relayUrl)
                ?.takeIf { it.secure }
                ?: return finishListening(R.string.notify_failed)
            val rawPin = relayV2.pin
            if (rawPin != null && !SpkiPinVerifier.isValidPin(rawPin)) {
                return finishListening(R.string.notify_failed)
            }
            val pin = rawPin?.takeIf { SpkiPinVerifier.allowsCustomPinTrust(relayOrigin) }
            val clientCert = TaskNotifications.relayClientCertificates.get(id, relayOrigin)
            if (pin != null || clientCert != null) {
                val trustManager = if (pin != null) {
                    SpkiPinVerifier.createPinnedTrustManager(pin)
                } else {
                    runCatching { systemDefaultTrustManager() }.getOrNull()
                        ?: return finishListening(R.string.notify_failed)
                }
                val keyManagers = clientCert?.let {
                    arrayOf<KeyManager>(RelayClientKeyManager(relayOrigin, it.privateKey, it.chain))
                }
                val sslContext = runCatching {
                    SSLContext.getInstance("TLS").apply {
                        init(keyManagers, arrayOf<TrustManager>(trustManager), null)
                    }
                }.getOrNull() ?: return finishListening(R.string.notify_failed)
                builder.sslSocketFactory(sslContext.socketFactory, trustManager)
                if (pin != null) {
                    builder.hostnameVerifier(SpkiPinVerifier.createPinnedHostnameVerifier(relayOrigin, pin))
                }
            }
        } else {
            val origin = Origin.parse(profile.origin) ?: return finishListening(R.string.notify_failed)
            if (!origin.secure && !TaskNotifications.httpNetworks.permits(id, current)) {
                return finishListening(R.string.notify_network_lost)
            }
        }
        if (current == null) return status(R.string.notify_retry)
        network = current
        clientHost = snapshot
        client = builder
            .socketFactory(current.socketFactory).dns(object : Dns {
                override fun lookup(hostname: String) = current.getAllByName(hostname).toList()
            })
            .build()
        connect()
    }

    private fun finishListening(message: Int) {
        reset()
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        stopSelf()
    }

    private fun reset() {
        listening = null
        disconnect()
    }

    private fun disconnect() {
        network = null
        main.removeCallbacks(reconnect)
        main.removeCallbacks(timeout)
        relaySession?.closeGracefully()
        readyRelay.value = null
        relaySession = null
        socket?.cancel()
        socket = null
        client?.dispatcher?.cancelAll()
        client = null
        clientHost = null
    }

    private val reconnect = Runnable { connect() }
    private val timeout = Runnable {
        socket?.let { retry(it) }
        relaySession?.let { retryRelay(it) }
    }

    private fun scheduleBackoffReconnect() {
        main.removeCallbacks(timeout)
        status(R.string.notify_retry)
        main.postDelayed(reconnect, (2000L shl attempt.coerceAtMost(4)).coerceAtMost(30000L))
        attempt = (attempt + 1).coerceAtMost(4)
    }

    private fun retry(ws: WebSocket) {
        if (socket !== ws) return
        socket = null
        ws.cancel()
        scheduleBackoffReconnect()
    }

    private fun retryRelay(session: RelayV2EventSession) {
        if (relaySession !== session) return
        readyRelay.value = null
        relaySession = null
        session.closeGracefully()
        scheduleBackoffReconnect()
    }

    private fun connect() {
        val id = listening ?: return
        if (id != TaskNotifications.current || !TaskNotifications.enabled(this)) return stopSelf()
        if (network != connectivity.activeNetwork) return changeNetwork()
        val snapshot = clientHost?.takeIf { it.profile.id == id }
            ?: return finishListening(R.string.notify_failed)
        val token = snapshot.token?.takeIf { it.isNotBlank() }
            ?: return finishListening(R.string.notify_failed)
        val started = runCatching {
            HostStore.getInstance(this).startIfCurrent(snapshot) { name ->
                hostName = name
                val relayV2 = snapshot.profile.relayV2
                if (relayV2 != null) {
                    connectRelayV2(id, relayV2, token)
                } else {
                    connectDirect(id, snapshot.profile.origin, token)
                }
            }
        }.getOrDefault(false)
        if (!started) finishListening(R.string.notify_failed)
    }

    private fun connectRelayV2(id: String, relayV2: RelayV2Profile, psk: String) {
        val activeClient = client ?: return finishListening(R.string.notify_failed)
        status(R.string.notify_connecting)
        var created: RelayV2EventSession? = null
        val session = runCatching {
            RelayV2EventSession.open(
                client = activeClient,
                relayV2 = relayV2,
                psk = psk,
                listener = object : RelayV2EventListener {
                    override fun onEvent(event: DirectEvent) {
                        main.post {
                            val current = created ?: return@post
                            if (relaySession !== current) return@post
                            when (event) {
                                DirectEvent.Ready -> {
                                    main.removeCallbacks(timeout)
                                    attempt = 0
                                    readyRelay.value = id to relayV2
                                    status(R.string.notify_connected)
                                }
                                DirectEvent.Closed -> retryRelay(current)
                                is DirectEvent.Alert -> if (TaskNotifications.accepts(this@DirectNotificationService, id, event)) {
                                    publish(id, event)
                                }
                            }
                        }
                    }

                    override fun onTerminated(termination: RelayV2Termination) {
                        main.post {
                            val current = created ?: return@post
                            if (relaySession !== current) return@post
                            when (termination) {
                                RelayV2Termination.STOP -> finishListening(R.string.notify_failed)
                                RelayV2Termination.RETRY -> retryRelay(current)
                            }
                        }
                    }
                },
            )
        }.getOrNull() ?: return finishListening(R.string.notify_failed)
        created = session
        relaySession = session
        main.postDelayed(timeout, 20000)
    }

    private fun connectDirect(id: String, rawOrigin: String, token: String) {
        val request = runCatching {
            val origin = requireNotNull(Origin.parse(rawOrigin))
            require(origin.secure || TaskNotifications.httpNetworks.permits(id, network))
            DirectEvents.request(origin, token)
        }.getOrNull() ?: return finishListening(R.string.notify_failed)
        status(R.string.notify_connecting)
        socket = client?.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send(DirectEvents.subscribe)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val event = DirectEvents.parse(text) ?: return
                main.post {
                    if (socket !== webSocket) return@post
                    when (event) {
                        DirectEvent.Ready -> {
                            main.removeCallbacks(timeout)
                            attempt = 0
                            status(R.string.notify_connected)
                        }
                        DirectEvent.Closed -> retry(webSocket)
                        is DirectEvent.Alert -> if (TaskNotifications.accepts(this@DirectNotificationService, id, event)) {
                            publish(id, event)
                        }
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                main.post { retry(webSocket) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                main.post {
                    if (socket !== webSocket) return@post
                    if (response?.code == 401 || response?.code == 403) {
                        main.removeCallbacks(timeout)
                        // A rejected upgrade can also mean a peer or Origin check failed.
                        val status = request.newBuilder().url(request.url.newBuilder().encodedPath("/api/auth/status").build()).build()
                        client?.newCall(status)?.enqueue(object : Callback {
                            override fun onFailure(call: Call, e: java.io.IOException) = finish(false)
                            override fun onResponse(call: Call, response: Response) {
                                response.use { finish(it.code == 401) }
                            }

                            private fun finish(invalid: Boolean) {
                                main.post verified@{
                                    if (socket !== webSocket) return@verified
                                    if (invalid) {
                                        TaskNotifications.markInvalid(id)
                                        clearAlerts(this@DirectNotificationService, id)
                                    }
                                    finishListening(R.string.notify_failed)
                                }
                            }
                        })
                    } else if (response?.code in listOf(301, 302, 303, 307, 308, 404) || t is javax.net.ssl.SSLException) {
                        finishListening(R.string.notify_failed)
                    } else retry(webSocket)
                }
            }
        })
        main.postDelayed(timeout, 20000)
    }

    private fun publish(id: String, event: DirectEvent.Alert) {
        if (!manager.areNotificationsEnabled()) return finishListening(R.string.notify_failed)
        val label = TaskNotifications.categories[event.kind] ?: return
        val channel = "task-" + event.kind
        val importance = when (event.kind) {
            "approval", "question" -> NotificationManager.IMPORTANCE_HIGH
            else -> NotificationManager.IMPORTANCE_DEFAULT
        }
        manager.createNotificationChannel(NotificationChannel(channel, getString(label), importance))
        val identity = Uri.Builder().scheme("codexhost").authority("notification").appendPath(id)
            .appendPath(channel).appendQueryParameter("room", event.room).appendQueryParameter("session", event.session).build()
        val intent = SessionWebActivity.intent(this, id).setData(identity)
            .putExtra(SESSION, event.session).putExtra(ROOM, event.room)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val click = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notice = NotificationCompat.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_direct_bell)
            .setContentTitle(event.title.ifBlank { hostName })
            .setContentText(event.body.ifBlank { getString(label) })
            .setContentIntent(click).setAutoCancel(true).build()
        manager.notify(identity.toString(), TASK_ID, notice)
    }

    override fun onDestroy() {
        reset()
        connectivity.unregisterNetworkCallback(networks)
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
