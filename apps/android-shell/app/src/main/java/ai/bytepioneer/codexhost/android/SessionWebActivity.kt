package ai.bytepioneer.codexhost.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.net.ConnectivityManager
import android.net.Network
import android.net.http.SslError
import android.os.Bundle
import android.os.Message
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import ai.bytepioneer.codexhost.android.core.AuthResult
import ai.bytepioneer.codexhost.android.core.AuthSessionClient
import ai.bytepioneer.codexhost.android.core.HostProfile
import ai.bytepioneer.codexhost.android.core.NetworkLossAction
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.RemoteNotificationMessage
import ai.bytepioneer.codexhost.android.core.RemoteNotificationProtocol
import ai.bytepioneer.codexhost.android.core.RenderProcessRecovery
import ai.bytepioneer.codexhost.android.core.SessionAuthRecovery
import ai.bytepioneer.codexhost.android.core.SessionNetworkRecovery
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.CircularProgressIndicator
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal class SessionWebActivity : NativeActivity() {
    private enum class SessionState { CONNECTING, CONNECTED, ERROR }

    private inner class AndroidHostSwitcherBridge {
        @JavascriptInterface
        fun getCurrentHostName(): String = currentHostName

        @JavascriptInterface
        fun registerMounted() {
            runOnUiThread {
                if (!isFinishing && !isDestroyed) {
                    bridgeMounted = true
                    fallbackJob?.cancel()
                    fallbackPillBar.isVisible = false
                }
            }
        }

        @JavascriptInterface
        fun openHostSwitcher() {
            runOnUiThread {
                if (!isFinishing && !isDestroyed) switcherSheet.show()
            }
        }
    }

    private data class PendingSessionTarget(
        val hostId: String,
        val sessionId: String,
        var deliveredViaUrl: Boolean = false,
    )

    private fun handleNotificationChannelMessage(raw: String, reply: (String) -> Unit) {
        if (isFinishing || isDestroyed) return
        val root = runCatching { bridgeJson.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return
        val requestId = root["id"]?.jsonPrimitive?.intOrNull ?: return
        val method = root["method"]?.jsonPrimitive?.contentOrNull ?: return
        val params = root["params"] as? JsonObject
        fun sendReply(result: kotlinx.serialization.json.JsonElement) {
            if (isFinishing || isDestroyed) return
            runCatching {
                reply(
                    buildJsonObject {
                        put("id", requestId)
                        put("result", result)
                    }.toString(),
                )
            }
        }
        when (method) {
            "getState" -> {
                val permission = NotificationCenter.permissionState(this)
                val enabled = NotificationPreferences.isEnabled(this) && permission == "granted"
                sendReply(
                    buildJsonObject {
                        put("enabled", enabled)
                        put("permission", permission)
                    },
                )
            }
            "requestPermission" -> {
                requestNotificationPermission { permission ->
                    sendReply(JsonPrimitive(permission))
                }
            }
            "setEnabled" -> {
                val enabled = params?.get("enabled")?.jsonPrimitive?.booleanOrNull == true
                val effective = if (enabled && !NotificationCenter.canPostNotifications(this)) {
                    NotificationPreferences.setEnabled(this, false)
                    false
                } else {
                    NotificationPreferences.setEnabled(this, enabled)
                    enabled
                }
                NotificationRuntime.sync(this)
                sendReply(JsonPrimitive(effective))
            }
            "send" -> {
                val sent = NotificationCenter.postAlert(
                    context = this,
                    hostId = id,
                    hostName = currentHostName.takeIf { it.isNotBlank() },
                    message = RemoteNotificationMessage(
                        kind = params?.get("kind")?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifEmpty { "turn" },
                        title = params?.get("title")?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
                        body = params?.get("body")?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
                        tag = params?.get("tag")?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                        sessionId = params?.get("sessionId")?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                    ),
                )
                sendReply(JsonPrimitive(sent))
            }
            "openSettings" -> {
                notificationSettingsSheet.show()
                sendReply(JsonPrimitive(true))
            }
        }
    }

    private val uploads = AttachmentPicker(this) { tell(R.string.picker_error) }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val networkListener = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = runOnUiThread {
            if (!isFinishing && !isDestroyed) maybeAutoReconnectOnNetwork()
        }

        override fun onLost(network: Network) = runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            when (
                SessionNetworkRecovery.onNetworkLost(
                    opened = opened,
                    online = isOnline(),
                    revoked = revoked,
                )
            ) {
                NetworkLossAction.IGNORE,
                NetworkLossAction.KEEP_LIVE_WEBVIEW -> Unit
                NetworkLossAction.SHOW_OFFLINE_AND_AWAIT_NETWORK -> {
                    connection?.cancel()
                    showError(R.string.offline, retryOnNetwork = true)
                }
            }
        }
    }
    private var observingNetwork = false
    private val proxyOwner = Any()
    private var networkConfigured = false
    private var connection: Job? = null
    private var fallbackJob: Job? = null
    private var web: WebView? = null
    private var popup: WebView? = null
    private var failed = false
    private var retryWhenOnline = false
    private var reconnectOnResume = false
    private var autoRecoveredRendererCrash = false
    private var pageFinishedAtMillis: Long? = null
    private var authRecovery: SessionAuthRecovery = SessionAuthRecovery.Ready
    private var revoked = false
    private var opened = false
    private var deleting = false
    private var checkingUpdate = false
    @Volatile
    private var bridgeMounted = false
    @Volatile
    private var currentHostName = ""
    private var sessionState = SessionState.CONNECTING
    private var notificationsBridgeInstalled = false
    private var pendingSessionTarget: PendingSessionTarget? = null
    private lateinit var id: String
    private lateinit var notificationSettingsSheet: NotificationSettingsSheet
    private lateinit var fallbackPillBar: View
    private lateinit var pillStatusDot: View
    private lateinit var pillHostName: TextView
    private lateinit var pane: FrameLayout
    private lateinit var cover: LinearLayout
    private lateinit var coverIconTile: FrameLayout
    private lateinit var coverIcon: ImageView
    private lateinit var coverProgress: CircularProgressIndicator
    private lateinit var coverTitle: TextView
    private lateinit var coverMessage: TextView
    private lateinit var retry: MaterialButton
    private lateinit var switcherSheet: HostSwitcherSheet
    private var origin: Origin? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        id = intent.getStringExtra(EXTRA_ID).orEmpty()
        val initialSessionId = intent.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
        pendingSessionTarget = if (id.isNotBlank() && initialSessionId != null) {
            PendingSessionTarget(hostId = id, sessionId = initialSessionId)
        } else {
            null
        }
        setContentView(R.layout.activity_session_web)

        val root = findViewById<View>(R.id.rootContainer)
        installEdgeToEdge(root, root, root, includeIme = true)

        fallbackPillBar = findViewById(R.id.fallbackPillBar)
        pillStatusDot = findViewById(R.id.pillStatusDot)
        pillHostName = findViewById(R.id.pillHostName)
        pane = findViewById(R.id.sessionPane)
        cover = findViewById(R.id.coverPanel)
        coverIconTile = findViewById(R.id.coverIconTile)
        coverIcon = findViewById(R.id.coverIcon)
        coverProgress = findViewById(R.id.coverProgress)
        coverTitle = findViewById(R.id.coverTitle)
        coverMessage = findViewById(R.id.coverMessage)
        retry = findViewById(R.id.retryButton)

        notificationSettingsSheet = NotificationSettingsSheet(
            activity = this,
            requestPermission = ::requestNotificationPermission,
            activeHostForTest = { id.takeIf { it.isNotBlank() }?.let { it to currentHostName.takeIf { n -> n.isNotBlank() } } },
            onOpenUrl = ::openInBrowser,
        )

        switcherSheet = HostSwitcherSheet(
            activity = this,
            loadHosts = { store.list() },
            activeHostId = { id },
            statusColorRes = ::sessionStatusColorRes,
            onSelect = { targetId -> if (!deleting) switchToHost(targetId) },
            onRename = ::renameHost,
            onDelete = ::deleteHost,
            onAddHost = { if (!deleting) startActivity(Intent(this, PairHostActivity::class.java)) },
            onAllHosts = { finish() },
            onCheckUpdates = {
                HostActions.checkForUpdates(this, { checkingUpdate }, { checkingUpdate = it }, ::openInBrowser)
            },
            onOpenNotifications = { notificationSettingsSheet.show() },
        )

        findViewById<View>(R.id.hostPill).setOnClickListener { switcherSheet.show() }
        findViewById<MaterialButton>(R.id.switchCoverButton).setOnClickListener { switcherSheet.show() }
        retry.setOnClickListener {
            if (revoked) {
                pairAgain()
            } else {
                autoRecoveredRendererCrash = false
                connect()
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (!cover.isVisible && web?.canGoBack() == true) web?.goBack() else finish()
            }
        })
        connectivity?.let {
            observingNetwork = runCatching { it.registerDefaultNetworkCallback(networkListener) }.isSuccess
        }
        updatePillStatusDot()
        refreshHostUi()
        connect()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val targetId = intent.getStringExtra(EXTRA_ID).orEmpty()
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
        if (targetId.isBlank()) return
        if (targetId == id && !revoked && !failed) {
            if (sessionId != null) {
                if (!cover.isVisible && web != null) {
                    pendingSessionTarget = null
                    dispatchNotificationClickToWeb(sessionId)
                } else {
                    pendingSessionTarget = PendingSessionTarget(hostId = targetId, sessionId = sessionId)
                }
            }
            return
        }
        pendingSessionTarget = if (sessionId != null) {
            PendingSessionTarget(hostId = targetId, sessionId = sessionId)
        } else {
            null
        }
        switchToHost(targetId)
    }

    override fun onResume() {
        super.onResume()
        syncForegroundHostId()
        NotificationRuntime.sync(this)
        if (notificationSettingsSheet.isShowing) notificationSettingsSheet.refresh()
        refreshHostUi()
        if (reconnectOnResume && !revoked) {
            reconnectOnResume = false
            connect()
        } else {
            maybeAutoReconnectOnNetwork()
        }
        ApkUpdater.resumePendingInstall(this)
    }

    override fun onPause() {
        NotificationForegroundService.setForegroundHostId(null)
        super.onPause()
    }

    private fun syncForegroundHostId() {
        val active = lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED) &&
            !cover.isVisible &&
            web != null &&
            !failed &&
            !revoked &&
            id.isNotBlank()
        NotificationForegroundService.setForegroundHostId(if (active) id else null)
    }

    private fun maybeAutoReconnectOnNetwork() {
        if (
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = opened,
                retryWhenOnline = retryWhenOnline,
                connecting = connection?.isActive == true,
                revoked = revoked,
                online = isOnline(),
            )
        ) {
            connect()
        }
    }

    private fun isOnline() = connectivity?.activeNetwork != null

    private fun sessionStatusColorRes(): Int = when (sessionState) {
        SessionState.CONNECTED -> R.color.status_connected
        SessionState.CONNECTING -> R.color.status_connecting
        SessionState.ERROR -> R.color.status_error
    }

    private fun updatePillStatusDot() {
        pillStatusDot.backgroundTintList = ColorStateList.valueOf(
            ContextCompat.getColor(this, sessionStatusColorRes()),
        )
    }

    private fun updateHostNameCache() {
        runCatching { store.get(id)?.profile?.name }
            .getOrNull()
            ?.let {
                currentHostName = it
                pillHostName.text = it
            }
    }

    private fun refreshHostUi() {
        updateHostNameCache()
        if (switcherSheet.isShowing) switcherSheet.refresh()
    }

    private fun switchToHost(targetId: String) {
        switcherSheet.dismiss()
        if (targetId == id && !revoked && !failed) return
        connection?.cancel()
        connection = null
        fallbackJob?.cancel()
        fallbackJob = null
        bridgeMounted = false
        fallbackPillBar.isVisible = false
        closeWebView()
        if (networkConfigured) {
            runCatching { BrowserBoundary.block(proxyOwner, uiExecutor) }
            networkConfigured = false
        }
        id = targetId
        intent.putExtra(EXTRA_ID, targetId)
        origin = null
        revoked = false
        opened = false
        failed = false
        retryWhenOnline = false
        reconnectOnResume = false
        autoRecoveredRendererCrash = false
        authRecovery = SessionAuthRecovery.Ready
        retry.setText(R.string.retry)
        updateHostNameCache()
        connect()
        refreshHostUi()
    }

    private fun connect(forceRefresh: Boolean = false) {
        if (connection?.isActive == true || revoked || isFinishing) return
        authRecovery = SessionAuthRecovery.Ready
        failed = false
        retryWhenOnline = false
        reconnectOnResume = false
        bridgeMounted = false
        fallbackJob?.cancel()
        fallbackJob = null
        fallbackPillBar.isVisible = false
        closeWebView() // Discard callbacks and script activity from the previous connection attempt.
        showConnectingCover()
        connection = lifecycleScope.launch {
            try {
                if (!BrowserBoundary.supported()) return@launch showError(R.string.webview_unsupported, false)
                val stored = store.get(id) ?: return@launch showError(R.string.storage_error, false)
                currentHostName = stored.profile.name
                pillHostName.text = stored.profile.name
                val selected = Origin.parse(stored.profile.origin)
                    ?: return@launch showError(R.string.storage_error, false)
                origin = selected
                val token = stored.token
                if (token == null) return@launch showRevoked()
                if (!isOnline()) return@launch showError(R.string.offline, retryOnNetwork = true)
                BrowserBoundary.initialize(uiExecutor)
                BrowserBoundary.prepareHost(applicationContext, id)
                val cookies = BrowserBoundary.cookiesFor(id)
                val hasCookie = cookies.getCookie(selected.address).orEmpty().split(';').any { part ->
                    part.substringBefore('=').trim() == selected.cookieName && part.substringAfter('=', "").isNotEmpty()
                }
                if (!hasCookie || forceRefresh) {
                    when (val auth = withContext(Dispatchers.IO) { AuthSessionClient().login(selected, token) }) {
                        is AuthResult.Authenticated -> {
                            if (!BrowserBoundary.setCookie(id, selected, auth.setCookie)) {
                                return@launch showError(R.string.cookie_error)
                            }
                            authRecovery = SessionAuthRecovery.LoadingWithFreshCookie
                        }
                        AuthResult.TokenExpiredOrInvalid -> {
                            closeWebView()
                            runCatching { BrowserBoundary.block(proxyOwner, uiExecutor) }
                            // Persist the revocation independently of WebView's cookie operations.
                            val persisted = runCatching { store.clearToken(id) }.isSuccess
                            showRevoked()
                            try {
                                BrowserBoundary.clearCookies(applicationContext, id)
                            } finally {
                                if (!persisted) tell(R.string.storage_error)
                            }
                            return@launch
                        }
                        AuthResult.RateLimited -> return@launch showError(R.string.rate_limited)
                        AuthResult.Unavailable -> return@launch showError(
                            if (isOnline()) R.string.host_unreachable else R.string.offline,
                            retryOnNetwork = true,
                        )
                        AuthResult.Rejected -> return@launch showError(R.string.host_rejected)
                    }
                }
                if (!networkConfigured) {
                    BrowserBoundary.allow(proxyOwner, selected, uiExecutor)
                    networkConfigured = true
                }
                if (!isOnline()) return@launch showError(R.string.offline, retryOnNetwork = true)
                val browser = web ?: createWebView(selected)
                val targetForHost = pendingSessionTarget?.takeIf { it.hostId == id }
                val targetUrl = RemoteNotificationProtocol.buildSessionDeepLink(selected, targetForHost?.sessionId)
                targetForHost?.deliveredViaUrl = true
                browser.loadUrl(targetUrl)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (!revoked) showError(R.string.web_session_error) else tell(R.string.storage_error)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled") // Only the paired codexhost origin can run inside this WebView.
    private fun createWebView(selected: Origin): WebView = WebView(this).also { view ->
        web = view
        BrowserBoundary.attachProfile(view, id)
        BrowserBoundary.installCompatPolyfills(view, selected)
        notificationsBridgeInstalled = BrowserBoundary.installNotificationsBridge(
            view = view,
            origin = selected,
            onMessage = ::handleNotificationChannelMessage,
        )
        BrowserBoundary.cookiesFor(id).setAcceptThirdPartyCookies(view, false)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(true)
        }
        view.addJavascriptInterface(AndroidHostSwitcherBridge(), BRIDGE_NAME)
        view.webViewClient = SessionClient(selected)
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean {
                if (failed || cover.isVisible || web !== view) callback.onReceiveValue(null) else uploads.choose(callback, params)
                return true
            }

            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean =
                isUserGesture && !failed && openPopup(selected, resultMsg)
        }
        pane.addView(view, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        view.isVisible = false
    }

    private fun scheduleFallbackPillIfUnmounted() {
        fallbackJob?.cancel()
        if (bridgeMounted) return
        fallbackJob = lifecycleScope.launch {
            delay(FALLBACK_WAIT_MS)
            if (!bridgeMounted && !cover.isVisible && !isFinishing && !isDestroyed) {
                fallbackPillBar.isVisible = true
            }
        }
    }

    private inner class SessionClient(private val selected: Origin) : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (failed || web !== view) return true
            val target = request.url.toString()
            if (Origin.parse(target) == selected) return false
            if (request.isForMainFrame && Origin.parse(target) != null) {
                if (cover.isVisible) showError(R.string.web_session_error)
                openInBrowser(target)
            }
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            blockForeignRequest(request, selected)

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (web !== view || failed || Origin.parse(url) != selected) return
            authRecovery = authRecovery.onPageVisible(SystemClock.elapsedRealtime())
            retryWhenOnline = false
            reconnectOnResume = false
            sessionState = SessionState.CONNECTED
            updatePillStatusDot()
            view.isVisible = true
            cover.isVisible = false
            syncForegroundHostId()
            if (!notificationsBridgeInstalled) {
                BrowserBoundary.injectNotificationsBridgeFallback(view)
            }
            val pendingTarget = pendingSessionTarget
            if (pendingTarget != null && pendingTarget.hostId == id) {
                pendingSessionTarget = null
                if (!pendingTarget.deliveredViaUrl) {
                    dispatchNotificationClickToWeb(pendingTarget.sessionId)
                }
            }
            refreshHostUi()
            scheduleFallbackPillIfUnmounted()
            if (!opened) {
                opened = true
                if (runCatching { store.markOpened(id) }.isFailure) tell(R.string.storage_error)
            }
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (web !== view || failed || !opened || Origin.parse(url) != selected) return
            if (pageFinishedAtMillis == null) {
                pageFinishedAtMillis = SystemClock.elapsedRealtime()
            }
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) {
            if (failed || web !== view || Origin.parse(request.url.toString()) != selected) return
            if (!request.isForMainFrame && request.url.path != "/api/auth/status") return
            when (error.statusCode) {
                401 -> if (authRecovery.canRefreshAfterUnauthorized(SystemClock.elapsedRealtime())) {
                    connect(forceRefresh = true)
                } else {
                    showError(R.string.host_rejected)
                }
                429 -> showError(R.string.rate_limited)
                else -> if (request.isForMainFrame) showError(R.string.web_session_error)
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (
                web === view &&
                !failed &&
                !opened &&
                request.isForMainFrame &&
                Origin.parse(request.url.toString()) == selected
            ) {
                showError(
                    if (isOnline()) R.string.host_unreachable else R.string.offline,
                    retryOnNetwork = true,
                )
            }
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (web === view && !failed && Origin.parse(error.url) == selected) showError(R.string.untrusted_tls)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (web === view) {
                val stableSession = SessionNetworkRecovery.isRendererSessionStable(
                    pageFinishedAtMillis = pageFinishedAtMillis,
                    nowMillis = SystemClock.elapsedRealtime(),
                )
                closeWebView()
                if (stableSession) autoRecoveredRendererCrash = false
                val activityStarted = lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)
                when (
                    SessionNetworkRecovery.onRenderProcessGone(
                        didCrash = detail.didCrash(),
                        activityStarted = activityStarted,
                        autoRecoveredCrash = autoRecoveredRendererCrash,
                        stableSession = stableSession,
                    )
                ) {
                    RenderProcessRecovery.RECONNECT_ON_RESUME -> {
                        reconnectOnResume = true
                        showConnectingCover()
                    }
                    RenderProcessRecovery.RECONNECT_NOW -> {
                        if (detail.didCrash()) autoRecoveredRendererCrash = true
                        connect()
                    }
                    RenderProcessRecovery.SHOW_ERROR -> showError(R.string.web_session_error)
                }
            }
            return true
        }
    }

    private fun blockForeignRequest(request: WebResourceRequest, selected: Origin): WebResourceResponse? =
        if (selected.allowsWebRequest(request.url.toString(), request.isForMainFrame)) null else
            WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), null)

    private fun openPopup(selected: Origin, resultMsg: Message): Boolean {
        val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
        closePopup()
        val child = WebView(this)
        popup = child
        BrowserBoundary.attachProfile(child, id)
        child.settings.allowFileAccess = false
        child.settings.allowContentAccess = false
        child.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url.toString()
                if (url == "about:blank") return false // Some pages open a blank window before setting its URL.
                if (request.isForMainFrame && !failed) {
                    val target = Origin.parse(url)
                    if (target == selected) web?.loadUrl(url) else if (target != null) openInBrowser(url)
                    pane.post { if (popup === view) closePopup() }
                }
                return true
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                blockForeignRequest(request, selected)

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (popup === view) closePopup()
                return true
            }
        }
        transport.webView = child
        resultMsg.sendToTarget()
        return true
    }

    private fun showConnectingCover() {
        sessionState = SessionState.CONNECTING
        updatePillStatusDot()
        web?.isVisible = false
        cover.isVisible = true
        syncForegroundHostId()
        coverIconTile.setBackgroundResource(R.drawable.bg_emblem_tile)
        coverIcon.clearColorFilter()
        coverIcon.setImageResource(R.drawable.ic_codexhost_mark)
        coverProgress.isVisible = true
        coverTitle.setText(R.string.session_connecting)
        coverMessage.setText(R.string.connecting_subtitle)
        retry.isVisible = false
        refreshHostUi()
    }

    private fun showError(text: Int, canRetry: Boolean = true, retryOnNetwork: Boolean = false) {
        opened = false
        pageFinishedAtMillis = null
        failed = true
        retryWhenOnline = retryOnNetwork && canRetry && !revoked
        sessionState = SessionState.ERROR
        updatePillStatusDot()
        fallbackJob?.cancel()
        fallbackJob = null
        fallbackPillBar.isVisible = false
        closePopup()
        web?.stopLoading()
        web?.isVisible = false
        cover.isVisible = true
        syncForegroundHostId()
        coverIconTile.setBackgroundResource(R.drawable.bg_error_tile)
        coverIcon.setImageResource(R.drawable.ic_alert)
        coverIcon.setColorFilter(ContextCompat.getColor(this, R.color.error_red))
        coverProgress.isVisible = false
        coverTitle.setText(if (revoked) R.string.token_revoked_title else R.string.connection_failed_title)
        coverMessage.setText(text)
        retry.isVisible = canRetry
        refreshHostUi()
    }

    private fun showRevoked() {
        revoked = true
        retry.setText(R.string.scan_again)
        showError(R.string.token_invalid)
        if (!isFinishing && lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.token_revoked_title)
                .setMessage(R.string.token_invalid)
                .setPositiveButton(R.string.scan_again) { _, _ -> pairAgain() }
                .setNegativeButton(android.R.string.cancel, null)
                .show()
        }
    }

    private fun pairAgain() {
        startActivity(Intent(this, PairHostActivity::class.java).putExtra(PairHostActivity.EXTRA_ORIGIN, origin?.address))
        finish()
    }

    private fun dispatchNotificationClickToWeb(sessionId: String) {
        val payload = buildJsonObject { put("sessionId", sessionId) }.toString()
        val js = "window.__codexhostDispatchNotificationClick && window.__codexhostDispatchNotificationClick($payload);"
        web?.evaluateJavascript(js, null)
    }

    private fun renameHost(profile: HostProfile) {
        if (deleting) return
        HostActions.showRenameDialog(this, profile) { name ->
            if (runCatching { store.rename(profile.id, name) }.isFailure) tell(R.string.storage_error)
            NotificationRuntime.sync(this)
            refreshHostUi()
        }
    }

    private fun deleteHost(profile: HostProfile) {
        if (deleting) return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.delete)
            .setMessage(getString(R.string.delete_host_message, profile.name))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.delete) { _, _ ->
                deleting = true
                lifecycleScope.launch {
                    try {
                        if (!BrowserBoundary.supported()) {
                            tell(R.string.webview_unsupported)
                            return@launch
                        }
                        val deletingCurrent = profile.id == id
                        if (deletingCurrent) {
                            connection?.cancel()
                            connection = null
                            closeWebView()
                            if (networkConfigured) {
                                runCatching { BrowserBoundary.block(proxyOwner, uiExecutor) }
                                networkConfigured = false
                            }
                        }
                        val storedBeforeDelete = runCatching { store.get(profile.id) }.getOrNull()
                        BrowserBoundary.initialize(uiExecutor)
                        BrowserBoundary.deleteProfileData(applicationContext, profile.id)
                        store.delete(profile.id)
                        UnifiedPushCoordinator.onHostDeleted(
                            this@SessionWebActivity,
                            profile.id,
                            storedBeforeDelete?.profile?.origin,
                            storedBeforeDelete?.token,
                        )
                        NotificationRuntime.sync(this@SessionWebActivity)
                        val remaining = store.list()
                        if (deletingCurrent) {
                            if (remaining.isEmpty()) {
                                switcherSheet.dismiss()
                                finish()
                            } else {
                                switchToHost(remaining.first().id)
                            }
                        } else {
                            refreshHostUi()
                        }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        tell(R.string.storage_error)
                    } finally {
                        deleting = false
                    }
                }
            }
            .show()
    }

    private fun closePopup() {
        val child = popup ?: return
        popup = null
        child.destroy()
    }

    private fun closeWebView() {
        opened = false
        pageFinishedAtMillis = null
        notificationsBridgeInstalled = false
        closePopup()
        uploads.close()
        val browser = web ?: return
        web = null
        pane.removeView(browser)
        browser.destroy()
    }

    override fun onDestroy() {
        NotificationForegroundService.setForegroundHostId(null)
        notificationSettingsSheet.dismiss()
        switcherSheet.dismiss()
        fallbackJob?.cancel()
        connection?.cancel()
        if (observingNetwork) connectivity?.unregisterNetworkCallback(networkListener)
        closeWebView()
        runCatching { BrowserBoundary.block(proxyOwner, uiExecutor) }
        super.onDestroy()
    }

    companion object {
        private val bridgeJson = Json { ignoreUnknownKeys = true }
        private const val EXTRA_ID = "hostId"
        private const val EXTRA_SESSION_ID = "sessionId"
        private const val BRIDGE_NAME = "__codexhostAndroidHostSwitcher"
        private const val FALLBACK_WAIT_MS = 1800L
        fun intent(context: Context, id: String, sessionId: String? = null) =
            Intent(context, SessionWebActivity::class.java)
                .putExtra(EXTRA_ID, id)
                .apply {
                    if (!sessionId.isNullOrBlank()) putExtra(EXTRA_SESSION_ID, sessionId)
                }
    }
}
