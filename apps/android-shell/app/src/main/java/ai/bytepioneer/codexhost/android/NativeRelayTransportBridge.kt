package ai.bytepioneer.codexhost.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import ai.bytepioneer.codexhost.android.core.AuthorizedFetchJson
import ai.bytepioneer.codexhost.android.core.CachedOfficialCatalog
import ai.bytepioneer.codexhost.android.core.NativeBridgeScript
import ai.bytepioneer.codexhost.android.core.OfficialCatalogStore
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.RelayBridgeCommand
import ai.bytepioneer.codexhost.android.core.RelayTransportPolicy
import ai.bytepioneer.codexhost.android.core.SpkiPinVerifier
import java.io.IOException
import java.net.Socket
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.TrustManager
import javax.net.ssl.X509ExtendedTrustManager
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.toByteString

internal class SharedPreferencesOfficialCatalogStore(context: Context) : OfficialCatalogStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun load(): CachedOfficialCatalog? {
        val body = prefs.getString(KEY_BODY, null) ?: return null
        val savedAt = prefs.getLong(KEY_SAVED_AT, 0L)
        if (body.isEmpty() || savedAt <= 0L) return null
        return CachedOfficialCatalog(bodyText = body, savedAtMillis = savedAt)
    }

    override fun save(bodyText: String, savedAtMillis: Long) {
        if (bodyText.length > RelayTransportPolicy.MAX_PERSISTED_CATALOG_BYTES) return
        prefs.edit()
            .putString(KEY_BODY, bodyText)
            .putLong(KEY_SAVED_AT, savedAtMillis)
            .apply()
    }

    private companion object {
        const val PREFS_NAME = "codexhost_official_relay_catalog_v1"
        const val KEY_BODY = "body"
        const val KEY_SAVED_AT = "saved_at_ms"
    }
}

internal class NativeRelayTransportBridge(
    context: Context,
    private val entryOrigin: Origin,
    pairedRelayOrigin: Origin?,
    pairedRelayPin: String?,
) {
    private class ManagedSocket(
        val id: String,
        val replyProxy: JavaScriptReplyProxy,
    ) {
        @Volatile
        var webSocket: WebSocket? = null
        val closedEmitted = AtomicBoolean(false)
        val processedFrames = AtomicLong(0L)
        val drainPollScheduled = AtomicBoolean(false)
    }

    private class PinnedSpkiTrustManager(
        private val expectedPin: String,
    ) : X509ExtendedTrustManager() {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            throw CertificateException("Client authentication is not supported")
        }

        override fun checkClientTrusted(
            chain: Array<out X509Certificate>?,
            authType: String?,
            socket: Socket?,
        ) {
            throw CertificateException("Client authentication is not supported")
        }

        override fun checkClientTrusted(
            chain: Array<out X509Certificate>?,
            authType: String?,
            engine: SSLEngine?,
        ) {
            throw CertificateException("Client authentication is not supported")
        }

        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            verifyLeaf(chain)
        }

        override fun checkServerTrusted(
            chain: Array<out X509Certificate>?,
            authType: String?,
            socket: Socket?,
        ) {
            verifyLeaf(chain)
        }

        override fun checkServerTrusted(
            chain: Array<out X509Certificate>?,
            authType: String?,
            engine: SSLEngine?,
        ) {
            verifyLeaf(chain)
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

        private fun verifyLeaf(chain: Array<out X509Certificate>?) {
            val leaf = chain?.firstOrNull()
                ?: throw SSLPeerUnverifiedException("Missing server certificate")
            if (!SpkiPinVerifier.matches(leaf, expectedPin)) {
                throw SSLPeerUnverifiedException("Server SPKI pin mismatch")
            }
        }
    }

    private val policy = RelayTransportPolicy(
        entryOrigin = entryOrigin,
        pairedRelayOrigin = pairedRelayOrigin,
        pairedRelayPin = pairedRelayPin,
        catalogStore = SharedPreferencesOfficialCatalogStore(context),
    )
    private val mainHandler = Handler(Looper.getMainLooper())
    private val dispatcher = Dispatcher()
    private val connectionPool = ConnectionPool()
    private val defaultClient: OkHttpClient = OkHttpClient.Builder()
        .dispatcher(dispatcher)
        .connectionPool(connectionPool)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        // Bound the HTTP upgrade even if close() is queued. OkHttp clears the call
        // timeout when it hands the connection to the WebSocket.
        .callTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val pinnedClients = ConcurrentHashMap<String, OkHttpClient>()
    private val sockets = ConcurrentHashMap<String, ManagedSocket>()

    @Volatile
    private var destroyed = false
    private var activeReplyProxy: JavaScriptReplyProxy? = null

    fun currentOfficialNodes(): Set<Origin> = policy.currentOfficialNodes()

    fun install(view: WebView, current: () -> Boolean): Boolean {
        if (
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            return false
        }
        WebViewCompat.addWebMessageListener(
            view,
            NativeBridgeScript.RELAY_CHANNEL_NAME,
            setOf(entryOrigin.address),
        ) { _, message, sourceOrigin, isMainFrame, replyProxy ->
            if (
                destroyed ||
                !isMainFrame ||
                !current() ||
                Origin.parse(sourceOrigin.toString()) != entryOrigin ||
                message.type != WebMessageCompat.TYPE_STRING
            ) {
                return@addWebMessageListener
            }
            handleMessage(message.data.orEmpty(), replyProxy)
        }
        WebViewCompat.addDocumentStartJavaScript(
            view,
            NativeBridgeScript.RELAY_TRANSPORT_SCRIPT,
            setOf(entryOrigin.address),
        )
        return true
    }

    fun onResumeAfterBackground() {
        if (destroyed) return
        val active = sockets.values.toList()
        if (active.isEmpty()) return
        for (managed in active) {
            sockets.remove(managed.id, managed)
            if (managed.closedEmitted.compareAndSet(false, true)) {
                managed.webSocket?.cancel()
                postToJs(
                    RelayTransportPolicy.encodeWsClose(
                        id = managed.id,
                        code = RelayTransportPolicy.APP_RESUMED_CLOSE_CODE,
                        reason = RelayTransportPolicy.APP_RESUMED_REASON,
                        wasClean = false,
                    ),
                    managed.replyProxy,
                )
            }
        }
    }

    fun destroy() {
        if (destroyed) return
        destroyed = true
        activeReplyProxy = null
        cancelAllSocketsSilently()
        pinnedClients.clear()
        dispatcher.cancelAll()
        connectionPool.evictAll()
        dispatcher.executorService.shutdown()
    }

    private fun handleMessage(rawJson: String, replyProxy: JavaScriptReplyProxy) {
        val command = RelayTransportPolicy.parseCommand(rawJson) ?: return
        when (command) {
            RelayBridgeCommand.Init -> {
                policy.startSession()
                if (activeReplyProxy != null && activeReplyProxy !== replyProxy) {
                    cancelAllSocketsSilently()
                }
                activeReplyProxy = replyProxy
            }
            is RelayBridgeCommand.FetchJson -> {
                activeReplyProxy = replyProxy
                handleFetchJson(command, replyProxy)
            }
            is RelayBridgeCommand.WsOpen -> {
                activeReplyProxy = replyProxy
                handleWsOpen(command, replyProxy)
            }
            is RelayBridgeCommand.WsSendText -> {
                val managed = sockets[command.id] ?: return
                val ws = managed.webSocket ?: return
                managed.processedFrames.incrementAndGet()
                val accepted = ws.send(command.data)
                if (!accepted && !managed.closedEmitted.get()) {
                    postToJs(
                        RelayTransportPolicy.encodeWsError(managed.id, "WebSocket send rejected"),
                        managed.replyProxy,
                    )
                }
                scheduleDrainPoll(managed)
            }
            is RelayBridgeCommand.WsSendBinary -> {
                val managed = sockets[command.id] ?: return
                val ws = managed.webSocket ?: return
                managed.processedFrames.incrementAndGet()
                val decoded = runCatching { Base64.getDecoder().decode(command.base64Data) }.getOrNull()
                if (decoded == null) {
                    scheduleDrainPoll(managed)
                    return
                }
                val accepted = ws.send(decoded.toByteString())
                if (!accepted && !managed.closedEmitted.get()) {
                    postToJs(
                        RelayTransportPolicy.encodeWsError(managed.id, "WebSocket send rejected"),
                        managed.replyProxy,
                    )
                }
                scheduleDrainPoll(managed)
            }
            is RelayBridgeCommand.WsClose -> {
                val managed = sockets[command.id] ?: return
                val code = RelayTransportPolicy.normalizeCloseCode(command.code)
                val reason = RelayTransportPolicy.truncateCloseReason(command.reason)
                managed.webSocket?.close(code, reason)
            }
        }
    }

    private fun handleFetchJson(
        command: RelayBridgeCommand.FetchJson,
        replyProxy: JavaScriptReplyProxy,
    ) {
        val authorized = policy.authorizeFetchJson(
            rawUrl = command.url,
            rawPin = command.pin,
            rawTimeoutMs = command.timeoutMs,
            rawHeaders = command.headers,
        )
        if (authorized == null) {
            postToJs(
                RelayTransportPolicy.encodeFetchFailure(
                    requestId = command.requestId,
                    error = RelayTransportPolicy.POLICY_VIOLATION_REASON,
                ),
                replyProxy,
            )
            return
        }
        executeFetchJson(command.requestId, authorized, replyProxy)
    }

    private fun executeFetchJson(
        requestId: String,
        authorized: AuthorizedFetchJson,
        replyProxy: JavaScriptReplyProxy,
    ) {
        val request = try {
            val requestBuilder = Request.Builder().url(authorized.url).get()
            for ((name, value) in authorized.headers) {
                requestBuilder.header(name, value)
            }
            requestBuilder.build()
        } catch (e: IllegalArgumentException) {
            postToJs(RelayTransportPolicy.encodeFetchFailure(requestId, "invalid_request"), replyProxy)
            return
        }
        val catalogRequest = if (authorized.isOfficialNodesCatalog) policy.beginCatalogRequest() else null
        val callClient = clientFor(authorized.pin)
            .newBuilder()
            .connectTimeout(authorized.timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(authorized.timeoutMs, TimeUnit.MILLISECONDS)
            .callTimeout(authorized.timeoutMs, TimeUnit.MILLISECONDS)
            .build()

        callClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (destroyed) return
                val message = e.message?.take(200) ?: e.javaClass.simpleName
                postToJs(RelayTransportPolicy.encodeFetchFailure(requestId, message), replyProxy)
            }

            override fun onResponse(call: Call, response: Response) {
                if (destroyed) {
                    response.close()
                    return
                }
                response.use { res ->
                    val bodyText = try {
                        readBodyBounded(res, RelayTransportPolicy.MAX_RESPONSE_BODY_BYTES)
                    } catch (e: IOException) {
                        val message = e.message?.take(200) ?: e.javaClass.simpleName
                        postToJs(RelayTransportPolicy.encodeFetchFailure(requestId, message), replyProxy)
                        return
                    }
                    if (bodyText == null) {
                        postToJs(
                            RelayTransportPolicy.encodeFetchFailure(requestId, "response_too_large"),
                            replyProxy,
                        )
                        return
                    }
                    if (catalogRequest != null && res.code == 200) {
                        policy.ingestOfficialNodesJson(bodyText, catalogRequest)
                    }
                    postToJs(
                        RelayTransportPolicy.encodeFetchSuccess(requestId, res.code, bodyText),
                        replyProxy,
                    )
                }
            }
        })
    }

    private fun handleWsOpen(
        command: RelayBridgeCommand.WsOpen,
        replyProxy: JavaScriptReplyProxy,
    ) {
        val authorized = policy.authorizeOpenWebSocket(
            rawUrl = command.url,
            rawPin = command.pin,
            rawProtocols = command.protocols,
        )
        if (authorized == null) {
            postToJs(
                RelayTransportPolicy.encodeWsError(
                    id = command.id,
                    message = RelayTransportPolicy.POLICY_VIOLATION_REASON,
                ),
                replyProxy,
            )
            postToJs(
                RelayTransportPolicy.encodeWsClose(
                    id = command.id,
                    code = RelayTransportPolicy.POLICY_VIOLATION_CLOSE_CODE,
                    reason = RelayTransportPolicy.POLICY_VIOLATION_REASON,
                    wasClean = false,
                ),
                replyProxy,
            )
            return
        }

        val managed = ManagedSocket(id = command.id, replyProxy = replyProxy)
        sockets.put(command.id, managed)?.let { previous ->
            previous.closedEmitted.set(true)
            previous.webSocket?.cancel()
        }

        val requestBuilder = Request.Builder().url(authorized.httpUrl)
        if (authorized.protocols.isNotEmpty()) {
            requestBuilder.header("Sec-WebSocket-Protocol", authorized.protocols.joinToString(", "))
        }

        val ws = clientFor(authorized.pin).newWebSocket(
            requestBuilder.build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (destroyed || managed.closedEmitted.get()) {
                        webSocket.cancel()
                        return
                    }
                    val protocol = response.header("Sec-WebSocket-Protocol").orEmpty()
                    postToJs(RelayTransportPolicy.encodeWsOpen(managed.id, protocol), managed.replyProxy)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (destroyed || managed.closedEmitted.get()) return
                    postToJs(RelayTransportPolicy.encodeWsTextMessage(managed.id, text), managed.replyProxy)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    if (destroyed || managed.closedEmitted.get()) return
                    postToJs(
                        RelayTransportPolicy.encodeWsBinaryMessage(managed.id, bytes.base64()),
                        managed.replyProxy,
                    )
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    val safeCode = RelayTransportPolicy.normalizeCloseCode(code)
                    val safeReason = RelayTransportPolicy.truncateCloseReason(reason)
                    webSocket.close(safeCode, safeReason)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    sockets.remove(managed.id, managed)
                    if (destroyed) return
                    if (managed.closedEmitted.compareAndSet(false, true)) {
                        postToJs(
                            RelayTransportPolicy.encodeWsClose(
                                id = managed.id,
                                code = code,
                                reason = reason,
                                wasClean = true,
                            ),
                            managed.replyProxy,
                        )
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    sockets.remove(managed.id, managed)
                    if (destroyed) return
                    if (managed.closedEmitted.compareAndSet(false, true)) {
                        val message = t.message?.take(200) ?: t.javaClass.simpleName
                        postToJs(RelayTransportPolicy.encodeWsError(managed.id, message), managed.replyProxy)
                        postToJs(
                            RelayTransportPolicy.encodeWsClose(
                                id = managed.id,
                                code = 1006,
                                reason = message.take(120),
                                wasClean = false,
                            ),
                            managed.replyProxy,
                        )
                    }
                }
            },
        )
        managed.webSocket = ws
    }

    private fun clientFor(pin: String?): OkHttpClient =
        if (pin == null) {
            defaultClient
        } else {
            pinnedClients.computeIfAbsent(pin, ::buildPinnedClient)
        }

    private fun buildPinnedClient(pin: String): OkHttpClient {
        val trustManager = PinnedSpkiTrustManager(pin)
        val sslContext = SSLContext.getInstance("TLS").apply {
            init(null, arrayOf<TrustManager>(trustManager), null)
        }
        val hostnameVerifier = HostnameVerifier { _, session ->
            val leaf = runCatching {
                session.peerCertificates.firstOrNull() as? X509Certificate
            }.getOrNull()
            SpkiPinVerifier.matches(leaf, pin)
        }
        return defaultClient.newBuilder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .hostnameVerifier(hostnameVerifier)
            .build()
    }

    private fun scheduleDrainPoll(managed: ManagedSocket) {
        if (destroyed || managed.closedEmitted.get()) return
        if (!managed.drainPollScheduled.compareAndSet(false, true)) return
        mainHandler.postDelayed(object : Runnable {
            override fun run() {
                if (destroyed || managed.closedEmitted.get() || activeReplyProxy !== managed.replyProxy) {
                    managed.drainPollScheduled.set(false)
                    return
                }
                val processed = managed.processedFrames.get()
                val queueSize = managed.webSocket?.queueSize() ?: 0L
                if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                    runCatching {
                        managed.replyProxy.postMessage(
                            RelayTransportPolicy.encodeWsBuffered(managed.id, processed, queueSize),
                        )
                    }
                }
                if (queueSize > 0L || managed.processedFrames.get() != processed) {
                    mainHandler.postDelayed(this, DRAIN_POLL_INTERVAL_MS)
                } else {
                    managed.drainPollScheduled.set(false)
                    val latestQueue = managed.webSocket?.queueSize() ?: 0L
                    if (latestQueue > 0L || managed.processedFrames.get() != processed) {
                        scheduleDrainPoll(managed)
                    }
                }
            }
        }, DRAIN_POLL_INTERVAL_MS)
    }

    private fun cancelAllSocketsSilently() {
        val active = sockets.values.toList()
        sockets.clear()
        for (managed in active) {
            managed.closedEmitted.set(true)
            managed.webSocket?.cancel()
        }
    }

    companion object {
        private const val DRAIN_POLL_INTERVAL_MS = 16L
    }

    private fun postToJs(payload: String, targetProxy: JavaScriptReplyProxy) {
        mainHandler.post {
            if (destroyed || activeReplyProxy !== targetProxy) return@post
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return@post
            runCatching { targetProxy.postMessage(payload) }
        }
    }

    private fun readBodyBounded(response: Response, maxBytes: Int): String? {
        val body = response.body ?: return ""
        val contentLength = body.contentLength()
        if (contentLength > maxBytes) return null
        val source = body.source()
        val buffer = Buffer()
        var total = 0L
        while (true) {
            val read = source.read(buffer, 8192L)
            if (read == -1L) break
            total += read
            if (total > maxBytes) return null
        }
        return buffer.readUtf8()
    }
}
