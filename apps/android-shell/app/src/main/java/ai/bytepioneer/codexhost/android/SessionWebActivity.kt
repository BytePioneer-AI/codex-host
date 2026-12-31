package ai.bytepioneer.codexhost.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.ConnectivityManager
import android.net.Network
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.animation.DecelerateInterpolator
import android.webkit.ClientCertRequest
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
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
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import ai.bytepioneer.codexhost.android.core.AuthResult
import ai.bytepioneer.codexhost.android.core.AuthSessionClient
import ai.bytepioneer.codexhost.android.core.HostProfile
import ai.bytepioneer.codexhost.android.core.InitialNotificationOnboardingAction
import ai.bytepioneer.codexhost.android.core.LazyRelayClientKeyManager
import ai.bytepioneer.codexhost.android.core.NativeBridgeScript
import ai.bytepioneer.codexhost.android.core.NetworkLossAction
import ai.bytepioneer.codexhost.android.core.NotificationPolicy
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.PinnedWebResourceLoader
import ai.bytepioneer.codexhost.android.core.RelayClientKeyManager
import ai.bytepioneer.codexhost.android.core.RelayTransportPolicy
import ai.bytepioneer.codexhost.android.core.RelayV2Profile
import ai.bytepioneer.codexhost.android.core.RenderProcessRecovery
import ai.bytepioneer.codexhost.android.core.SessionAuthRecovery
import ai.bytepioneer.codexhost.android.core.SessionNetworkRecovery
import ai.bytepioneer.codexhost.android.core.SessionRendererPolicy
import ai.bytepioneer.codexhost.android.core.SpkiPinVerifier
import ai.bytepioneer.codexhost.android.core.WebChromeTheme
import ai.bytepioneer.codexhost.android.core.WebChromeThemeParser
import ai.bytepioneer.codexhost.android.core.WebChromeThemeSessionState
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.CircularProgressIndicator
import java.security.Principal
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal class SessionWebActivity : NativeActivity() {
    private enum class SessionState { CONNECTING, CONNECTED, ERROR }

    private inner class AndroidHostSwitcherBridge(
        private val ownerWebView: WebView,
        private val themeGeneration: Long,
        private val boundTargetProfileId: String,
        private val boundStagedAttemptId: String,
    ) {
        @JavascriptInterface
        fun getCurrentHostName(): String = currentHostName

        @JavascriptInterface
        fun getStagedAttemptId(): String {
            if (boundStagedAttemptId.isEmpty()) return ""
            val pending = pendingStagedAttempt ?: return ""
            return if (
                pending.attemptId == boundStagedAttemptId &&
                pending.targetProfileId == boundTargetProfileId
            ) {
                boundStagedAttemptId
            } else {
                ""
            }
        }

        @JavascriptInterface
        fun clearStagedAttempt(attemptId: String?) {
            val cleanId = attemptId?.trim().orEmpty()
            if (cleanId.isEmpty()) return
            runOnUiThread {
                if (isFinishing || isDestroyed || web !== ownerWebView) return@runOnUiThread
                if (pendingStagedAttempt?.attemptId == cleanId) {
                    pendingStagedAttempt = null
                }
            }
        }

        @JavascriptInterface
        fun registerMounted() {
            runOnUiThread {
                if (!isFinishing && !isDestroyed && web === ownerWebView) {
                    bridgeMounted = true
                    fallbackJob?.cancel()
                    fallbackPillBar.isVisible = false
                }
            }
        }

        @JavascriptInterface
        fun openHostSwitcher() {
            runOnUiThread {
                if (!isFinishing && !isDestroyed && web === ownerWebView) switcherSheet.show()
            }
        }

        @JavascriptInterface
        fun updateSystemBarsTheme(backgroundColor: String?, isDark: Boolean) {
            val parsed = WebChromeThemeParser.parse(backgroundColor, darkHint = isDark) ?: return
            runOnUiThread {
                if (isFinishing || isDestroyed || failed || web !== ownerWebView) return@runOnUiThread
                chromeThemeState.onThemeReported(
                    generation = themeGeneration,
                    theme = parsed,
                    coverVisible = coverActive,
                )?.let(::applyWebChromeTheme)
            }
        }

        @JavascriptInterface
        fun notifyOfficialRelayHint(hostId: String?, nextRelayUrl: String?) {
            if (hostId.isNullOrBlank() || nextRelayUrl.isNullOrBlank()) return
            runOnUiThread {
                if (isFinishing || isDestroyed || failed || revoked || web !== ownerWebView) return@runOnUiThread
                handleOfficialRelayHint(hostId, nextRelayUrl)
            }
        }

        @JavascriptInterface
        fun notifySessionReady(hostId: String?, relayUrl: String?) {
            notifySessionReady(hostId, relayUrl, null)
        }

        @JavascriptInterface
        fun notifySessionReady(hostId: String?, relayUrl: String?, attemptId: String?) {
            if (hostId.isNullOrBlank()) return
            runOnUiThread {
                if (isFinishing || isDestroyed || failed || revoked || web !== ownerWebView) return@runOnUiThread
                handleRelaySessionReady(hostId, relayUrl.orEmpty(), attemptId?.trim().orEmpty())
            }
        }
    }

    private sealed interface PendingStagedAttempt {
        val attemptId: String
        val targetProfileId: String
        val expectedHostId: String

        data class CommitReplacement(
            override val attemptId: String,
            override val targetProfileId: String,
            val relayV2: RelayV2Profile,
            val token: String,
        ) : PendingStagedAttempt {
            override val expectedHostId: String get() = relayV2.hostId
        }

        data class PruneSuperseded(
            override val attemptId: String,
            override val targetProfileId: String,
            override val expectedHostId: String,
            val supersededProfileIds: List<String>,
        ) : PendingStagedAttempt
    }

    private fun activeStagedReplacement(): PendingStagedAttempt.CommitReplacement? =
        (pendingStagedAttempt as? PendingStagedAttempt.CommitReplacement)?.takeIf { it.targetProfileId == id }

    private fun handleOfficialRelayHint(reportedHostId: String, nextRelayUrl: String) {
        if (failed || revoked) return
        val selected = origin ?: return
        val currentV2 = activeRelayV2 ?: return
        val cachedNodes = relayTransportBridge?.currentOfficialNodes().orEmpty()
        val validatedUrl = RelayTransportPolicy.validateOfficialRelayHint(
            entryOrigin = selected,
            currentRelayV2 = currentV2,
            reportedHostId = reportedHostId,
            nextRelayUrl = nextRelayUrl,
            cachedNodes = cachedNodes,
        ) ?: return
        if (currentV2.relayUrl != validatedUrl) {
            val updatedV2 = currentV2.copy(relayUrl = validatedUrl, pin = null)
            activeRelayV2 = updatedV2
            activeRelayOrigin = Origin.parse(validatedUrl)
            activeStagedReplacement()?.let { staged ->
                pendingStagedAttempt = staged.copy(relayV2 = updatedV2)
            }
        }
        if (activeStagedReplacement() != null) {
            // Defer persisting until E2EE handshake succeeds (notifySessionReady with matching attemptId).
            return
        }
        val targetProfileId = id
        val targetHostId = currentV2.hostId
        lifecycleScope.launch {
            val updated = withContext(Dispatchers.IO) {
                runCatching {
                    store.updateOfficialRelayHint(targetProfileId, targetHostId, validatedUrl)
                }.getOrDefault(false)
            }
            if (
                updated &&
                !isFinishing &&
                !isDestroyed &&
                !failed &&
                !revoked &&
                id == targetProfileId &&
                activeRelayV2?.hostId == targetHostId &&
                activeRelayV2?.relayUrl == validatedUrl
            ) {
                TaskNotifications.refresh(this@SessionWebActivity, targetProfileId)
            }
        }
    }

    private fun handleRelaySessionReady(
        reportedHostId: String,
        reportedRelayUrl: String,
        reportedAttemptId: String,
    ) {
        if (failed || revoked) return
        val selected = origin ?: return
        val currentV2 = activeRelayV2 ?: return
        val trimmedHostId = reportedHostId.trim()
        if (trimmedHostId != currentV2.hostId) return

        val pending = pendingStagedAttempt
        if (pending != null) {
            val matchesAttempt =
                reportedAttemptId.isNotEmpty() &&
                reportedAttemptId == pending.attemptId &&
                pending.targetProfileId == id &&
                pending.expectedHostId == trimmedHostId
            if (!matchesAttempt) {
                // Drop the superseded staged attempt if attemptId is missing or mismatched
                // (e.g. user switched back to an existing card in WebView).
                pendingStagedAttempt = null
                return
            }

            val cachedNodes = relayTransportBridge?.currentOfficialNodes().orEmpty()
            val validatedOfficialUrl = if (reportedRelayUrl.isNotBlank()) {
                RelayTransportPolicy.validateOfficialRelayHint(
                    entryOrigin = selected,
                    currentRelayV2 = currentV2,
                    reportedHostId = trimmedHostId,
                    nextRelayUrl = reportedRelayUrl,
                    cachedNodes = cachedNodes,
                )
            } else {
                null
            }
            val committedV2 = if (validatedOfficialUrl != null) {
                currentV2.copy(relayUrl = validatedOfficialUrl, pin = null)
            } else {
                currentV2
            }
            if (committedV2 != currentV2) {
                activeRelayV2 = committedV2
                activeRelayOrigin = Origin.parse(committedV2.relayUrl)
            }

            val targetProfileId = id
            when (pending) {
                is PendingStagedAttempt.CommitReplacement -> {
                    val updatedPending = pending.copy(relayV2 = committedV2)
                    pendingStagedAttempt = updatedPending
                    commitStagedReplacement(targetProfileId, updatedPending, committedV2)
                }
                is PendingStagedAttempt.PruneSuperseded -> {
                    pendingStagedAttempt = null
                    lifecycleScope.launch {
                        val removedIds = withContext(Dispatchers.IO) {
                            runCatching {
                                store.pruneSupersededProfiles(targetProfileId, pending.supersededProfileIds)
                            }.getOrDefault(emptyList())
                        }
                        if (removedIds.isNotEmpty() && BrowserBoundary.supportsMultiProfile()) {
                            for (dupId in removedIds) {
                                runCatching { BrowserBoundary.deleteProfileData(applicationContext, dupId) }
                            }
                        }
                        if (!isFinishing && !isDestroyed) {
                            refreshHostUi()
                        }
                    }
                }
            }
            return
        }

        val cachedNodes = relayTransportBridge?.currentOfficialNodes().orEmpty()
        val validatedOfficialUrl = if (reportedRelayUrl.isNotBlank()) {
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin = selected,
                currentRelayV2 = currentV2,
                reportedHostId = trimmedHostId,
                nextRelayUrl = reportedRelayUrl,
                cachedNodes = cachedNodes,
            )
        } else {
            null
        }
        val committedV2 = if (validatedOfficialUrl != null) {
            currentV2.copy(relayUrl = validatedOfficialUrl, pin = null)
        } else {
            currentV2
        }
        if (committedV2 != currentV2) {
            activeRelayV2 = committedV2
            activeRelayOrigin = Origin.parse(committedV2.relayUrl)
        }
        val targetProfileId = id
        lifecycleScope.launch(Dispatchers.IO) {
            runCatching { store.pruneVerifiedOfficialDuplicates(targetProfileId, committedV2.hostId) }
        }
    }

    private fun commitStagedReplacement(
        targetProfileId: String,
        pending: PendingStagedAttempt.CommitReplacement,
        committedV2: RelayV2Profile,
    ) {
        val updatedPending = pending.copy(relayV2 = committedV2)
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    store.commitVerifiedRelayV2Pairing(
                        targetProfileId = targetProfileId,
                        relayV2 = committedV2,
                        token = updatedPending.token,
                    )
                }
            }
            result.onSuccess { committed ->
                if (pendingStagedAttempt?.attemptId == updatedPending.attemptId) {
                    pendingStagedAttempt = null
                }
                if (
                    committed != null &&
                    !isFinishing &&
                    !isDestroyed &&
                    !failed &&
                    !revoked &&
                    id == targetProfileId &&
                    activeRelayV2?.hostId == committedV2.hostId
                ) {
                    followConnectedHost()
                }
            }.onFailure {
                if (
                    isFinishing ||
                    isDestroyed ||
                    failed ||
                    revoked ||
                    id != targetProfileId ||
                    activeRelayV2?.hostId != committedV2.hostId
                ) {
                    return@onFailure
                }
                if (pendingStagedAttempt?.attemptId == updatedPending.attemptId) {
                    pendingStagedAttempt = updatedPending
                }
                if (lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
                    MaterialAlertDialogBuilder(this@SessionWebActivity)
                        .setMessage(R.string.storage_error)
                        .setPositiveButton(R.string.retry) { _, _ ->
                            if (
                                !isFinishing &&
                                !isDestroyed &&
                                !failed &&
                                !revoked &&
                                id == targetProfileId &&
                                pendingStagedAttempt?.attemptId == updatedPending.attemptId
                            ) {
                                commitStagedReplacement(targetProfileId, updatedPending, committedV2)
                            }
                        }
                        .setNegativeButton(android.R.string.cancel, null)
                        .show()
                } else {
                    tell(R.string.storage_error)
                }
            }
        }
    }

    private inner class AndroidHapticsBridge(
        private val ownerWebView: WebView,
    ) {
        @JavascriptInterface
        fun impact(style: String?) {
            runOnUiThread {
                if (!isFinishing && !isDestroyed && web === ownerWebView) {
                    MobileHaptics.impact(ownerWebView, style)
                }
            }
        }

        @JavascriptInterface
        fun selection() {
            runOnUiThread {
                if (!isFinishing && !isDestroyed && web === ownerWebView) {
                    MobileHaptics.selection(ownerWebView)
                }
            }
        }

        @JavascriptInterface
        fun notification(type: String?) {
            runOnUiThread {
                if (!isFinishing && !isDestroyed && web === ownerWebView) {
                    MobileHaptics.notification(ownerWebView, type)
                }
            }
        }
    }

    private val uploads = AttachmentPicker(this) { tell(R.string.picker_error) }
    private val pendingAudioPermissionRequests = mutableListOf<PermissionRequest>()
    private val pendingNativeAudioPermissionCallbacks = mutableListOf<(Boolean) -> Unit>()
    private var pendingAudioPermissionWebView: WebView? = null
    private var audioPermissionInFlight = false
    private val audioPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        audioPermissionInFlight = false
        val requests = pendingAudioPermissionRequests.toList()
        val nativeCallbacks = pendingNativeAudioPermissionCallbacks.toList()
        val owner = pendingAudioPermissionWebView
        pendingAudioPermissionRequests.clear()
        pendingNativeAudioPermissionCallbacks.clear()
        pendingAudioPermissionWebView = null
        if (requests.isEmpty() && nativeCallbacks.isEmpty()) return@registerForActivityResult
        val canGrant =
            granted &&
            !isFinishing &&
            !isDestroyed &&
            !failed &&
            !coverActive &&
            web === owner &&
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        for (request in requests) {
            if (canGrant) {
                runCatching { request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) }
            } else {
                runCatching { request.deny() }
            }
        }
        for (callback in nativeCallbacks) {
            runCatching { callback(canGrant) }
        }
    }
    private var notificationOnboardingInFlight = false
    private var pendingOnboardingHost: String? = null
    private var pendingOnboardingNetwork: Network? = null
    private var pendingOnboardingRequiresPinnedNetwork = false
    private val notificationOnboardingPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            notificationOnboardingInFlight = false
            val host = pendingOnboardingHost
            val network = pendingOnboardingNetwork
            val requiresPinnedNetwork = pendingOnboardingRequiresPinnedNetwork
            pendingOnboardingHost = null
            pendingOnboardingNetwork = null
            pendingOnboardingRequiresPinnedNetwork = false
            if (
                !granted ||
                host == null ||
                isFinishing ||
                isDestroyed ||
                failed ||
                revoked ||
                TaskNotifications.current != host ||
                TaskNotifications.needsConfirmation(this) ||
                TaskNotifications.isInvalid(host)
            ) {
                return@registerForActivityResult
            }
            if (requiresPinnedNetwork && TaskNotifications.activeNetwork(this) != network) {
                return@registerForActivityResult
            }
            TaskNotifications.confirmAndEnable(this)
        }
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val networkListener = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            val secureTarget = if (activeRelayV2 != null) activeRelayOrigin?.secure == true else origin?.secure == true
            if (secureTarget && sessionState == SessionState.CONNECTED && !failed && !revoked) {
                followConnectedHost()
            }
            maybeAutoReconnectOnNetwork()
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
    private var deferredClick: Intent? = null
    private var checkingUpdate = false
    @Volatile
    private var bridgeMounted = false
    @Volatile
    private var currentHostName = ""
    private var sessionState = SessionState.CONNECTING
    private var coverActive = true
    private val chromeThemeState = WebChromeThemeSessionState()
    private var themeSyncScriptInstalled = false
    private var mobileBridgeShimInstalled = false
    private var relayTransportBridge: NativeRelayTransportBridge? = null
    private var voiceRecorderBridge: NativeVoiceRecorderBridge? = null
    private var mobileDownloadsBridge: NativeMobileDownloadsBridge? = null
    private var webViewDownloadFallback: WebViewDownloadFallback? = null
    private var pinnedResourceLoader: PinnedWebResourceLoader? = null
    private var serviceWorkerProfileId: String? = null
    private var serviceWorkerOwner: Any? = null
    private var wentToBackground = false
    private lateinit var id: String
    private lateinit var rootContainer: View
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
    private lateinit var switchCoverButton: MaterialButton
    private lateinit var switcherSheet: HostSwitcherSheet
    private var origin: Origin? = null
    private var committedRelayPath: String? = null
    private var activeRelayV2: RelayV2Profile? = null
    private var activeRelayOrigin: Origin? = null
    @Volatile
    private var pendingStagedAttempt: PendingStagedAttempt? = null
    private var clientCertJob: Job? = null

    private fun parsePendingStagedAttemptFromIntent(src: Intent): PendingStagedAttempt? {
        val targetId = src.getStringExtra(EXTRA_ID).orEmpty()
        if (targetId.isBlank()) return null
        val relayUrl = src.getStringExtra(EXTRA_STAGED_RELAY_URL).orEmpty()
        val hostId = src.getStringExtra(EXTRA_STAGED_HOST_ID).orEmpty()
        val token = src.getStringExtra(EXTRA_STAGED_TOKEN).orEmpty()
        if (relayUrl.isNotBlank() && hostId.isNotBlank() && token.isNotBlank()) {
            val entryPath = src.getStringExtra(EXTRA_STAGED_ENTRY_PATH).orEmpty().ifBlank { "/" }
            val pin = src.getStringExtra(EXTRA_STAGED_PIN)?.takeIf { it.isNotBlank() }
            return PendingStagedAttempt.CommitReplacement(
                attemptId = UUID.randomUUID().toString(),
                targetProfileId = targetId,
                relayV2 = RelayV2Profile(
                    relayUrl = relayUrl,
                    hostId = hostId,
                    entryPath = entryPath,
                    pin = pin,
                ),
                token = token,
            )
        }
        val supersededIds = src.getStringArrayListExtra(EXTRA_SUPERSEDED_PROFILE_IDS)
            ?.filter { it.isNotBlank() && it != targetId }
            .orEmpty()
        if (hostId.isNotBlank() && supersededIds.isNotEmpty()) {
            return PendingStagedAttempt.PruneSuperseded(
                attemptId = UUID.randomUUID().toString(),
                targetProfileId = targetId,
                expectedHostId = hostId,
                supersededProfileIds = supersededIds,
            )
        }
        return null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        id = intent.getStringExtra(EXTRA_ID).orEmpty()
        pendingStagedAttempt = parsePendingStagedAttemptFromIntent(intent)
        if (TaskNotifications.current != null && TaskNotifications.current != id) TaskNotifications.follow(this, null)
        setContentView(R.layout.activity_session_web)

        rootContainer = findViewById(R.id.rootContainer)
        installEdgeToEdge(rootContainer, rootContainer, rootContainer, includeIme = true)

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
        switchCoverButton = findViewById(R.id.switchCoverButton)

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
            openUrl = ::openInBrowser,
        )

        findViewById<View>(R.id.hostPill).setOnClickListener { switcherSheet.show() }
        switchCoverButton.setOnClickListener { switcherSheet.show() }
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
                if (!coverActive && web?.canGoBack() == true) web?.goBack() else finish()
            }
        })
        connectivity?.let {
            observingNetwork = runCatching { it.registerDefaultNetworkCallback(networkListener) }.isSuccess
        }
        lifecycleScope.launch {
            DirectNotificationService.readyRelayHost.collect { ready ->
                if (ready != null) deliverPendingRelayNotification(recovering = true)
            }
        }
        updatePillStatusDot()
        refreshHostUi()
        connect()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (deleting) {
            if (intent.data?.scheme == "codexhost") deferredClick = intent
            return
        }
        handleHostIntent(intent)
    }

    private fun handleHostIntent(intent: Intent) {
        val targetId = intent.getStringExtra(EXTRA_ID).orEmpty()
        if (targetId.isBlank() || runCatching { store.get(targetId) }.getOrNull() == null) return
        pendingStagedAttempt = parsePendingStagedAttemptFromIntent(intent)
        notifications.delivery.reset()
        setIntent(intent)
        switchToHost(targetId)
    }

    private fun isSessionVisible() =
        !coverActive && !failed && !revoked && web?.isVisible == true

    private val notifications = NotificationBridge(this, ::isSessionVisible)

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        notifications.refresh()
    }

    override fun onStart() {
        super.onStart()
        if (wentToBackground) {
            wentToBackground = false
            relayTransportBridge?.onResumeAfterBackground()
        }
    }

    override fun onStop() {
        wentToBackground = true
        voiceRecorderBridge?.onBackground()
        super.onStop()
    }

    override fun onPause() {
        notifications.pause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        web?.let(::applyRendererPriorityPolicy)
        notifications.resume(id)
        if (sessionState == SessionState.CONNECTED && !failed && !revoked) {
            followConnectedHost()
            maybeRunInitialNotificationOnboarding()
        }
        refreshHostUi()
        if (reconnectOnResume && !revoked) {
            reconnectOnResume = false
            connect()
        } else {
            maybeAutoReconnectOnNetwork()
        }
        deliverPendingRelayNotification(recovering = true)
        ApkUpdater.resumePendingInstall(this)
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

    private fun canFollowConnectedHost(): Boolean = if (activeRelayV2 != null) {
        activeRelayOrigin?.secure == true
    } else {
        origin?.let { it.secure || ai.bytepioneer.codexhost.android.core.NetworkSecurityPolicy.isPrivateOrLoopback(it) } == true
    }

    private fun followConnectedHost() {
        if (!notifications.resumed) return
        TaskNotifications.follow(this, id.takeIf { canFollowConnectedHost() })
    }

    private fun maybeRunInitialNotificationOnboarding() {
        if (
            !notifications.resumed ||
            isFinishing ||
            isDestroyed ||
            failed ||
            revoked ||
            sessionState != SessionState.CONNECTED ||
            audioPermissionInFlight ||
            notificationOnboardingInFlight
        ) {
            return
        }
        val hostAllowed = canFollowConnectedHost()
        if (!hostAllowed) return
        if (TaskNotifications.enabled(this)) {
            if (!TaskNotifications.isInitialOnboardingDone(this)) {
                TaskNotifications.markInitialOnboardingDone(this)
            }
            return
        }
        if (TaskNotifications.isInvalid(id)) return
        val prefs = TaskNotifications.prefs(this)
        val runtimePermissionGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        val action = NotificationPolicy.initialNotificationOnboardingAction(
            hostAllowed = hostAllowed,
            alreadyOnboarded = TaskNotifications.isInitialOnboardingDone(this),
            notificationsEnabled = TaskNotifications.enabled(this),
            needsNetworkConfirmation = TaskNotifications.needsConfirmation(this),
            sdkInt = Build.VERSION.SDK_INT,
            runtimePermissionGranted = runtimePermissionGranted,
            systemNotificationsEnabled = NotificationManagerCompat.from(this).areNotificationsEnabled(),
            permissionAlreadyRequested = prefs.getBoolean("requested", false),
        )
        when (action) {
            InitialNotificationOnboardingAction.NONE -> Unit
            InitialNotificationOnboardingAction.AUTO_ENABLE -> {
                TaskNotifications.markInitialOnboardingDone(this)
                TaskNotifications.confirmAndEnable(this)
            }
            InitialNotificationOnboardingAction.REQUEST_PERMISSION -> {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
                TaskNotifications.markInitialOnboardingDone(this)
                prefs.edit().putBoolean("requested", true).apply()
                pendingOnboardingHost = id
                pendingOnboardingNetwork = TaskNotifications.activeNetwork(this)
                pendingOnboardingRequiresPinnedNetwork = activeRelayV2 == null && origin?.secure == false
                notificationOnboardingInFlight = true
                if (runCatching { notificationOnboardingPermission.launch(Manifest.permission.POST_NOTIFICATIONS) }.isFailure) {
                    notificationOnboardingInFlight = false
                    pendingOnboardingHost = null
                    pendingOnboardingNetwork = null
                    pendingOnboardingRequiresPinnedNetwork = false
                }
            }
        }
    }

    private fun refreshHostUi() {
        updateHostNameCache()
        if (switcherSheet.isShowing) switcherSheet.refresh()
    }

    private fun clearNotificationTarget() {
        intent.data = null
        intent.removeExtra(DirectNotificationService.SESSION)
        intent.removeExtra(DirectNotificationService.ROOM)
    }

    // A page can announce a listener before the native encrypted subscription is ready.
    private fun deliverPendingRelayNotification(recovering: Boolean = false) {
        val relay = activeRelayV2 ?: return
        if (!notifications.resumed || !notifications.delivery.canSend(recovering)) return
        if (intent.data?.scheme != "codexhost" || intent.getStringExtra(EXTRA_ID) != id) return
        val entry = origin ?: return
        if (TaskNotifications.current != id) return
        val ready = DirectNotificationService.readyRelayHost.value
        val allowed = NotificationPolicy.canDeliverRelay(
            id, relay, ready, entry, committedRelayPath, notifications.supportsReceipt,
        )
        if (allowed) {
            notifications.open(intent, relay = true)
        }
    }

    private fun switchToHost(targetId: String) {
        switcherSheet.dismiss()
        if (targetId == id && !revoked && !failed && pendingStagedAttempt == null) {
            if (intent.data?.scheme != "codexhost") return
            if (activeRelayV2 != null && web != null) {
                deliverPendingRelayNotification()
                return
            }
            if (notifications.open(intent)) {
                if (!notifications.supportsReceipt) clearNotificationTarget()
                return
            }
        }
        if (targetId != id && intent.getStringExtra(EXTRA_ID) != targetId) clearNotificationTarget()
        if (notifications.resumed) notifications.resume(targetId)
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
        if (targetId != id) {
            if (pendingStagedAttempt?.targetProfileId != targetId) {
                pendingStagedAttempt = null
            }
            MobileHaptics.impact(rootContainer, "light")
            TaskNotifications.follow(this, null)
        }
        id = targetId
        intent.putExtra(EXTRA_ID, targetId)
        origin = null
        activeRelayV2 = null
        activeRelayOrigin = null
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
                val stored = withContext(Dispatchers.IO) { store.get(id) }
                    ?: return@launch showError(R.string.storage_error, false)
                currentHostName = stored.profile.name
                pillHostName.text = stored.profile.name
                val selected = Origin.parse(stored.profile.origin)
                    ?: return@launch showError(R.string.storage_error, false)
                val activeAttempt = pendingStagedAttempt?.takeIf { it.targetProfileId == id }
                val activeStaged = activeAttempt as? PendingStagedAttempt.CommitReplacement
                val relayV2 = activeStaged?.relayV2 ?: stored.profile.relayV2
                val relayOrigin = relayV2?.let { Origin.parse(it.relayUrl) }
                if (relayV2 != null && relayOrigin == null) {
                    return@launch showError(R.string.storage_error, false)
                }
                if (resolvePinnedRelayPin(relayV2, relayOrigin) != null && !BrowserBoundary.supportsPinnedRelayTransport()) {
                    return@launch showError(R.string.webview_pinned_relay_unsupported, false)
                }
                if (!selected.secure && relayV2 == null) {
                    TaskNotifications.httpNetworks.remember(id, connectivity?.activeNetwork)
                }
                origin = selected
                activeRelayV2 = relayV2
                activeRelayOrigin = relayOrigin
                val token = activeStaged?.token ?: stored.token
                if (token == null) return@launch showRevoked()
                if (!isOnline()) return@launch showError(R.string.offline, retryOnNetwork = true)
                BrowserBoundary.initialize(uiExecutor)
                BrowserBoundary.prepareHost(applicationContext, id)
                if (relayV2 == null) {
                    val cookies = BrowserBoundary.cookiesFor(id)
                    val hasCookie = cookies.getCookie(selected.address).orEmpty().split(';').any { part ->
                        selected.matchesCookieName(part.substringBefore('=').trim()) && part.substringAfter('=', "").isNotEmpty()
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
                }
                val allowedOrigins = listOfNotNull(selected, relayOrigin).distinct()
                if (!networkConfigured) {
                    BrowserBoundary.allow(proxyOwner, allowedOrigins, uiExecutor)
                    networkConfigured = true
                }
                if (!isOnline()) return@launch showError(R.string.offline, retryOnNetwork = true)
                val browser = web ?: createWebView(selected, relayV2, relayOrigin, activeAttempt?.attemptId.orEmpty()) ?: return@launch
                val targetUrl = relayV2?.buildUrl(selected, key = token, name = stored.profile.name)
                    ?: ai.bytepioneer.codexhost.android.core.DirectEvents.destination(
                        selected,
                        intent.getStringExtra(DirectNotificationService.SESSION),
                        intent.getStringExtra(DirectNotificationService.ROOM),
                        notifications.beginDelivery(intent),
                    ).toString()
                browser.loadUrl(targetUrl)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (!revoked) showError(R.string.web_session_error) else tell(R.string.storage_error)
            }
        }
    }

    private fun resolvePinnedRelayPin(relayV2: RelayV2Profile?, relayOrigin: Origin?): String? =
        relayV2?.pin?.takeIf {
            SpkiPinVerifier.isValidPin(it) && SpkiPinVerifier.allowsCustomPinTrust(relayOrigin)
        }

    /** Re-applied on resume so a settings change reaches the mounted session without a reload. */
    private fun applyRendererPriorityPolicy(view: WebView) {
        view.setRendererPriorityPolicy(
            WebView.RENDERER_PRIORITY_IMPORTANT,
            SessionRendererPolicy.waivedWhenNotVisible(SessionPreferences.keepAliveInBackground(this)),
        )
    }

    @SuppressLint("SetJavaScriptEnabled") // Only the paired codexhost origin can run inside this WebView.
    private fun createWebView(
        selected: Origin,
        relayV2: RelayV2Profile?,
        relayOrigin: Origin?,
        stagedAttemptId: String = "",
    ): WebView? {
        val view = WebView(this)
        web = view
        val themeGeneration = chromeThemeState.beginSession()
        view.setBackgroundColor(ContextCompat.getColor(this, R.color.canvas_bg))
        view.overScrollMode = View.OVER_SCROLL_NEVER
        view.isVerticalScrollBarEnabled = false
        view.isHorizontalScrollBarEnabled = false
        applyRendererPriorityPolicy(view)
        BrowserBoundary.attachProfile(view, id)
        BrowserBoundary.installCompatPolyfills(view, selected)
        themeSyncScriptInstalled = BrowserBoundary.installThemeSync(view, selected)
        mobileBridgeShimInstalled = BrowserBoundary.installMobileBridgeShim(view, selected)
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
        notifications.install(
            view,
            selected,
            { web === view },
            ::clearNotificationTarget,
            onListen = { deliverPendingRelayNotification() },
        )
        launcherIconPicker.install(view, selected) { web === view && isSessionVisible() }
        val hostSwitcherBridge = AndroidHostSwitcherBridge(view, themeGeneration, id, stagedAttemptId)
        view.addJavascriptInterface(hostSwitcherBridge, NativeBridgeScript.HOST_SWITCHER_BRIDGE_NAME)
        if (!mobileBridgeShimInstalled) {
            view.addJavascriptInterface(hostSwitcherBridge, NativeBridgeScript.MOBILE_HOST_SWITCHER_BRIDGE_NAME)
        }
        view.addJavascriptInterface(AndroidHapticsBridge(view), NativeBridgeScript.HAPTICS_NATIVE_BRIDGE_NAME)
        val pinnedPin = resolvePinnedRelayPin(relayV2, relayOrigin)
        if (RelayTransportPolicy.shouldExposeBridge(selected, relayV2 != null)) {
            val bridge = NativeRelayTransportBridge(
                context = applicationContext,
                entryOrigin = selected,
                pairedRelayOrigin = relayOrigin,
                pairedRelayPin = relayV2?.pin,
            )
            if (bridge.install(view) { web === view && !failed }) {
                relayTransportBridge = bridge
                if (relayV2 != null && relayOrigin != null && pinnedPin != null) {
                    val shimInstalled = BrowserBoundary.installPinnedRelayWebSocketShim(
                        view = view,
                        entryOrigin = selected,
                        relayUrl = relayV2.relayUrl,
                        pin = pinnedPin,
                    )
                    if (!shimInstalled) {
                        closeWebView()
                        showError(R.string.webview_pinned_relay_unsupported, false)
                        return null
                    }
                }
            } else {
                bridge.destroy()
                if (pinnedPin != null) {
                    closeWebView()
                    showError(R.string.webview_pinned_relay_unsupported, false)
                    return null
                }
            }
        }
        val voiceBridge = NativeVoiceRecorderBridge(
            context = applicationContext,
            entryOrigin = selected,
            hasAudioPermission = {
                checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            },
            requestAudioPermission = { callback ->
                requestNativeAudioPermission(view, callback)
            },
        )
        if (voiceBridge.install(view) { web === view && !failed && !isFinishing && !isDestroyed }) {
            voiceRecorderBridge = voiceBridge
        } else {
            voiceBridge.destroy()
        }
        val downloadsBridge = NativeMobileDownloadsBridge(
            context = applicationContext,
            entryOrigin = selected,
            openCompletedFile = { completed ->
                if (!isFinishing && !isDestroyed && web === view) {
                    MobileDownloadStorage.openDownloadedFile(this, completed)
                } else {
                    OpenDownloadResult.FAILED
                }
            },
            showToast = { textRes ->
                if (!isFinishing && !isDestroyed && web === view) {
                    tell(textRes)
                }
            },
        )
        if (downloadsBridge.install(view) { web === view && !failed && !isFinishing && !isDestroyed }) {
            mobileDownloadsBridge = downloadsBridge
        } else {
            downloadsBridge.destroy()
        }
        val fallbackDownloader = WebViewDownloadFallback(
            context = applicationContext,
            entryOrigin = selected,
            cookieForUrl = { targetUrl ->
                BrowserBoundary.cookiesFor(id).getCookie(targetUrl)
            },
            showFeedback = { message ->
                if (!isFinishing && !isDestroyed && web === view) {
                    Toast.makeText(this, message, Toast.LENGTH_LONG).show()
                }
            },
        )
        webViewDownloadFallback = fallbackDownloader
        view.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            if (web === view && !failed && !coverActive && !isFinishing && !isDestroyed) {
                fallbackDownloader.onDownloadStart(
                    url = url,
                    userAgent = userAgent,
                    contentDisposition = contentDisposition,
                    mimeType = mimetype,
                )
            }
        }
        val extraSubresourceOrigins =
            if (relayOrigin != null && relayOrigin != selected) setOf(relayOrigin) else emptySet()
        val pinnedKeyManager = if (relayV2 != null && relayOrigin != null && pinnedPin != null) {
            val cached = TaskNotifications.relayClientCertificates.get(id, relayOrigin)?.let {
                RelayClientKeyManager(relayOrigin, it.privateKey, it.chain)
            }
            LazyRelayClientKeyManager(
                expectedOrigin = relayOrigin,
                initialManager = cached,
                resolveManager = { keyTypes, issuers ->
                    selectPinnedClientCertificate(view, relayOrigin, keyTypes, issuers)?.let {
                        RelayClientKeyManager(relayOrigin, it.privateKey, it.chain)
                    }
                },
            )
        } else {
            null
        }
        val builtinWebShellInterceptor = if (selected == RelayTransportPolicy.OFFICIAL_ENTRY_ORIGIN) {
            BuiltinWebShellInterceptor(applicationContext.assets)
        } else {
            null
        }
        val loader = if (relayV2 != null) {
            PinnedWebResourceLoader.forProfile(relayOrigin, relayV2.pin, clientKeyManager = pinnedKeyManager)
        } else {
            null
        }
        val pinnedInterceptor = loader?.let { activeLoader ->
            pinnedResourceLoader = activeLoader
            PinnedWebResourceInterceptor(
                loader = activeLoader,
                isActive = { web === view && !failed && !isFinishing && !isDestroyed },
                onTlsUntrusted = {
                    runOnUiThread {
                        if (web === view && !failed) {
                            showError(R.string.untrusted_tls)
                        }
                    }
                },
                onMainFrameNetworkError = {
                    runOnUiThread {
                        if (web === view && !failed && !opened && selected == relayOrigin) {
                            showError(
                                if (isOnline()) R.string.host_unreachable else R.string.offline,
                                retryOnNetwork = true,
                            )
                        }
                    }
                },
            )
        }
        if (builtinWebShellInterceptor != null || pinnedInterceptor != null) {
            val swOwner = Any()
            val swProfileId = id
            serviceWorkerProfileId = swProfileId
            serviceWorkerOwner = swOwner
            BrowserBoundary.installServiceWorkerClient(
                profileId = swProfileId,
                session = swOwner,
            ) { request ->
                blockForeignRequest(request, selected, extraSubresourceOrigins)
                    ?: builtinWebShellInterceptor?.intercept(request)
                    ?: pinnedInterceptor?.intercept(request, isServiceWorker = true)
            }
        }
        view.webViewClient = SessionClient(
            selected = selected,
            relayV2 = relayV2,
            relayOrigin = relayOrigin,
            themeGeneration = themeGeneration,
            builtinWebShellInterceptor = builtinWebShellInterceptor,
            pinnedInterceptor = pinnedInterceptor,
        )
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean {
                if (failed || coverActive || web !== view) callback.onReceiveValue(null) else uploads.choose(callback, params)
                return true
            }

            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean =
                isUserGesture && !failed && openPopup(selected, relayOrigin, builtinWebShellInterceptor, pinnedInterceptor, resultMsg)

            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val resources = request.resources.orEmpty()
                    val onlyAudio = resources.isNotEmpty() && resources.all { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }
                    val requestOrigin = request.origin?.toString()?.let(Origin::parse)
                    if (
                        !onlyAudio ||
                        requestOrigin != selected ||
                        web !== view ||
                        failed ||
                        coverActive ||
                        isFinishing ||
                        isDestroyed
                    ) {
                        runCatching { request.deny() }
                        return@runOnUiThread
                    }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        runCatching { request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) }
                        return@runOnUiThread
                    }
                    if (pendingAudioPermissionWebView != null && pendingAudioPermissionWebView !== view) {
                        clearPendingAudioPermissionRequests()
                    }
                    if (pendingAudioPermissionRequests.none { it === request }) {
                        pendingAudioPermissionRequests.add(request)
                    }
                    pendingAudioPermissionWebView = view
                    if (!audioPermissionInFlight) {
                        audioPermissionInFlight = true
                        if (runCatching { audioPermission.launch(Manifest.permission.RECORD_AUDIO) }.isFailure) {
                            audioPermissionInFlight = false
                            clearPendingAudioPermissionRequests()
                        }
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                runOnUiThread {
                    pendingAudioPermissionRequests.removeAll { it === request }
                    if (pendingAudioPermissionRequests.isEmpty() && pendingNativeAudioPermissionCallbacks.isEmpty()) {
                        pendingAudioPermissionWebView = null
                    }
                }
            }
        }
        pane.addView(view, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        view.isVisible = false
        return view
    }

    private fun scheduleFallbackPillIfUnmounted() {
        fallbackJob?.cancel()
        if (bridgeMounted) return
        fallbackJob = lifecycleScope.launch {
            delay(FALLBACK_WAIT_MS)
            if (!bridgeMounted && !coverActive && !isFinishing && !isDestroyed) {
                fallbackPillBar.isVisible = true
            }
        }
    }

    private inner class SessionClient(
        private val selected: Origin,
        private val relayV2: RelayV2Profile?,
        private val relayOrigin: Origin?,
        private val themeGeneration: Long,
        private val builtinWebShellInterceptor: BuiltinWebShellInterceptor?,
        private val pinnedInterceptor: PinnedWebResourceInterceptor?,
    ) : WebViewClient() {
        private val extraSubresourceOrigins: Set<Origin> =
            if (relayOrigin != null && relayOrigin != selected) setOf(relayOrigin) else emptySet()

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (failed || web !== view) return true
            val target = request.url.toString()
            if (selected.allowsWebNavigation(target, request.isForMainFrame)) return false
            if (request.isForMainFrame && Origin.parse(target) != null) {
                if (coverActive) showError(R.string.web_session_error)
                openInBrowser(target)
            }
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            blockForeignRequest(request, selected, extraSubresourceOrigins)?.let { return it }
            builtinWebShellInterceptor?.intercept(request)?.let { return it }
            return pinnedInterceptor?.intercept(request, isServiceWorker = false)
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            if (view === web) {
                launcherIconPicker.dismiss()
                committedRelayPath = null
                val navigationId = if (relayV2 == null) {
                    url.toHttpUrlOrNull()?.queryParameter("notificationClick")
                } else null
                notifications.reset(navigationId)
                voiceRecorderBridge?.onPageReset()
                mobileDownloadsBridge?.onPageReset()
                webViewDownloadFallback?.onPageReset()
            }
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (web !== view || failed || Origin.parse(url) != selected) return
            authRecovery = authRecovery.onPageVisible(SystemClock.elapsedRealtime())
            retryWhenOnline = false
            reconnectOnResume = false
            sessionState = SessionState.CONNECTED
            followConnectedHost()
            maybeRunInitialNotificationOnboarding()
            updatePillStatusDot()
            coverActive = false
            view.isVisible = true
            if (!opened && !switcherSheet.isShowing) view.requestFocus()
            committedRelayPath = if (relayV2 != null) url.toHttpUrlOrNull()?.encodedPath else null
            notifications.refresh()
            deliverPendingRelayNotification()
            revealWebViewOverCover()
            chromeThemeState.onPageCommitVisible(themeGeneration)?.let(::applyWebChromeTheme)
            if (!themeSyncScriptInstalled || !chromeThemeState.hasAppliedTheme) {
                BrowserBoundary.injectThemeSyncFallback(view)
            }
            if (!mobileBridgeShimInstalled) {
                BrowserBoundary.injectMobileBridgeShimFallback(view)
            }
            refreshHostUi()
            scheduleFallbackPillIfUnmounted()
            if (!opened) {
                opened = true
                val hostId = id
                if (activeStagedReplacement() == null) {
                    lifecycleScope.launch {
                        try {
                            withContext(Dispatchers.IO) { store.markOpened(hostId) }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            if (!isFinishing && !isDestroyed) tell(R.string.storage_error)
                        }
                    }
                }
            }
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (web !== view || failed || !opened || Origin.parse(url) != selected) return
            // Legacy direct pages only acknowledge delivery by finishing the target URL.
            if (relayV2 == null && !notifications.supportsReceipt && intent.data?.scheme == "codexhost") {
                clearNotificationTarget()
            }
            if (pageFinishedAtMillis == null) {
                pageFinishedAtMillis = SystemClock.elapsedRealtime()
            }
            if (!chromeThemeState.hasAppliedTheme) {
                BrowserBoundary.injectThemeSyncFallback(view)
            }
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) {
            if (failed || web !== view || Origin.parse(request.url.toString()) != selected) return
            if (
                error.responseHeaders?.keys?.any {
                    it.equals(PinnedWebResourceInterceptor.SYNTHETIC_ERROR_HEADER, ignoreCase = true)
                } == true
            ) {
                return
            }
            if (relayV2 != null) {
                if (!request.isForMainFrame) return
                when (error.statusCode) {
                    429 -> showError(R.string.rate_limited)
                    else -> showError(R.string.web_session_error)
                }
                return
            }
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

        override fun onReceivedClientCertRequest(view: WebView, request: ClientCertRequest) {
            if (web !== view || failed || isFinishing || isDestroyed ||
                relayOrigin?.matchesClientCertRequest(request.host, request.port) != true ||
                clientCertJob?.isActive == true
            ) {
                request.ignore()
                return
            }
            clientCertJob = lifecycleScope.launch {
                val identity = try {
                    chooseRelayClientCertificate(this@SessionWebActivity, request)
                } catch (cancelled: CancellationException) {
                    request.ignore()
                    throw cancelled
                }
                if (identity == null || web !== view || failed || isFinishing || isDestroyed) {
                    // Unlike cancel(), ignore() lets the user retry without restarting the app.
                    request.ignore()
                } else {
                    relayOrigin?.let { origin ->
                        TaskNotifications.rememberClientCertificate(
                            this@SessionWebActivity,
                            id,
                            origin,
                            identity,
                        )
                    }
                    request.proceed(identity.privateKey, identity.chain)
                }
            }
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            val errorOrigin = SpkiPinVerifier.parseTlsOrigin(error.url)
            if (web === view && !failed && (errorOrigin == selected || errorOrigin == relayOrigin)) {
                showError(R.string.untrusted_tls)
            }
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

    private fun selectPinnedClientCertificate(
        ownerView: WebView,
        relayOrigin: Origin,
        keyTypes: Array<out String>?,
        issuers: Array<out Principal>?,
    ): RelayClientCertificate? {
        if (Looper.myLooper() == Looper.getMainLooper()) return null
        if (isFinishing || isDestroyed || failed || web !== ownerView) return null
        val requestedKeyTypes = keyTypes?.let { src -> Array<String>(src.size) { src[it] } }
        val requestedPrincipals = issuers?.let { src -> Array<Principal>(src.size) { src[it] } }
        val result = CompletableDeferred<RelayClientCertificate?>()
        runOnUiThread {
            if (isFinishing || isDestroyed || failed || web !== ownerView || clientCertJob?.isActive == true) {
                result.complete(null)
                return@runOnUiThread
            }
            val job = lifecycleScope.launch {
                val identity = try {
                    chooseRelayClientCertificate(
                        activity = this@SessionWebActivity,
                        keyTypes = requestedKeyTypes,
                        principals = requestedPrincipals,
                        host = relayOrigin.url.host,
                        port = relayOrigin.url.port,
                    )
                } catch (cancelled: CancellationException) {
                    result.complete(null)
                    throw cancelled
                }
                if (identity != null && web === ownerView && !failed && !isFinishing && !isDestroyed) {
                    TaskNotifications.rememberClientCertificate(
                        this@SessionWebActivity,
                        id,
                        relayOrigin,
                        identity,
                    )
                    result.complete(identity)
                } else {
                    result.complete(null)
                }
            }
            clientCertJob = job
            job.invokeOnCompletion { result.complete(null) }
        }
        return runBlocking { result.await() }
    }

    private fun blockForeignRequest(
        request: WebResourceRequest,
        selected: Origin,
        extraSubresourceOrigins: Set<Origin> = emptySet(),
    ): WebResourceResponse? =
        if (selected.allowsWebRequest(request.url.toString(), request.isForMainFrame, extraSubresourceOrigins)) null else
            WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), null)

    private fun openPopup(
        selected: Origin,
        relayOrigin: Origin?,
        builtinWebShellInterceptor: BuiltinWebShellInterceptor?,
        pinnedInterceptor: PinnedWebResourceInterceptor?,
        resultMsg: Message,
    ): Boolean {
        val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
        closePopup()
        val extraSubresourceOrigins =
            if (relayOrigin != null && relayOrigin != selected) setOf(relayOrigin) else emptySet()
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

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                blockForeignRequest(request, selected, extraSubresourceOrigins)?.let { return it }
                builtinWebShellInterceptor?.intercept(request)?.let { return it }
                return pinnedInterceptor?.intercept(request, isServiceWorker = false)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (popup === view) closePopup()
                return true
            }
        }
        transport.webView = child
        resultMsg.sendToTarget()
        return true
    }

    private fun applyWebChromeTheme(theme: WebChromeTheme) {
        rootContainer.setBackgroundColor(theme.backgroundColor)
        window.decorView.setBackgroundColor(theme.backgroundColor)
        web?.setBackgroundColor(theme.backgroundColor)
        applySystemBarAppearance(
            lightSystemBars = theme.lightSystemBars,
            backgroundColor = theme.backgroundColor,
        )
    }

    private fun resetChromeThemeToNative() {
        if (!chromeThemeState.resetToNative()) return
        val nativeBackground = ContextCompat.getColor(this, R.color.canvas_bg)
        rootContainer.setBackgroundColor(nativeBackground)
        window.decorView.setBackgroundColor(nativeBackground)
        applySystemBarAppearance(
            lightSystemBars = !isSystemNightMode(),
            backgroundColor = nativeBackground,
        )
    }

    private fun revealWebViewOverCover() {
        cover.animate().cancel()
        retry.isEnabled = false
        retry.isClickable = false
        switchCoverButton.isEnabled = false
        switchCoverButton.isClickable = false
        if (!cover.isVisible) {
            cover.alpha = 1f
            return
        }
        cover.animate()
            .alpha(0f)
            .setDuration(COVER_FADE_DURATION_MS)
            .setInterpolator(DecelerateInterpolator())
            .withLayer()
            .withEndAction {
                if (!coverActive && !isDestroyed) {
                    cover.isVisible = false
                    cover.alpha = 1f
                }
            }
            .start()
    }

    private fun showCoverImmediately() {
        coverActive = true
        notifications.refresh()
        cover.animate().cancel()
        cover.alpha = 1f
        cover.isVisible = true
        retry.isEnabled = true
        retry.isClickable = true
        switchCoverButton.isEnabled = true
        switchCoverButton.isClickable = true
    }

    private fun showConnectingCover() {
        resetChromeThemeToNative()
        sessionState = SessionState.CONNECTING
        updatePillStatusDot()
        web?.isVisible = false
        showCoverImmediately()
        coverIconTile.setBackgroundResource(R.drawable.bg_emblem_tile)
        coverIcon.clearColorFilter()
        coverIcon.setImageResource(LauncherIcons.currentMark(this))
        coverProgress.isVisible = true
        coverTitle.setText(R.string.session_connecting)
        coverMessage.setText(R.string.connecting_subtitle)
        retry.isVisible = false
        refreshHostUi()
    }

    private fun showError(text: Int, canRetry: Boolean = true, retryOnNetwork: Boolean = false) {
        resetChromeThemeToNative()
        opened = false
        pageFinishedAtMillis = null
        failed = true
        retryWhenOnline = retryOnNetwork && canRetry && !revoked
        sessionState = SessionState.ERROR
        updatePillStatusDot()
        fallbackJob?.cancel()
        fallbackJob = null
        fallbackPillBar.isVisible = false
        clearPendingAudioPermissionRequests()
        voiceRecorderBridge?.onPageReset()
        mobileDownloadsBridge?.onPageReset()
        webViewDownloadFallback?.onPageReset()
        closePopup()
        web?.stopLoading()
        web?.isVisible = false
        showCoverImmediately()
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
        pendingStagedAttempt = null
        DirectNotificationService.stop(this, id)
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
        val prefill = origin?.let { activeRelayV2?.buildUrl(it, key = null) ?: it.address }
        startActivity(Intent(this, PairHostActivity::class.java).putExtra(PairHostActivity.EXTRA_ORIGIN, prefill))
        finish()
    }

    private fun renameHost(profile: HostProfile) {
        if (deleting) return
        HostActions.showRenameDialog(this, profile) { name ->
            if (runCatching { store.rename(profile.id, name) }.isFailure) tell(R.string.storage_error)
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
                        BrowserBoundary.initialize(uiExecutor)
                        val deleteIds = withContext(Dispatchers.IO) { store.deletionIds(profile.id) }
                        for (targetId in deleteIds) {
                            BrowserBoundary.deleteProfileData(applicationContext, targetId)
                        }
                        store.delete(profile.id)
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
                        val pending = deferredClick
                        deferredClick = null
                        if (pending != null && !isFinishing && !isDestroyed) handleHostIntent(pending)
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

    private fun requestNativeAudioPermission(ownerView: WebView, callback: (Boolean) -> Unit) {
        runOnUiThread {
            if (web !== ownerView || failed || coverActive || isFinishing || isDestroyed) {
                callback(false)
                return@runOnUiThread
            }
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                callback(true)
                return@runOnUiThread
            }
            if (pendingAudioPermissionWebView != null && pendingAudioPermissionWebView !== ownerView) {
                clearPendingAudioPermissionRequests()
            }
            pendingNativeAudioPermissionCallbacks.add(callback)
            pendingAudioPermissionWebView = ownerView
            if (!audioPermissionInFlight) {
                audioPermissionInFlight = true
                if (runCatching { audioPermission.launch(Manifest.permission.RECORD_AUDIO) }.isFailure) {
                    audioPermissionInFlight = false
                    clearPendingAudioPermissionRequests()
                }
            }
        }
    }

    private fun clearPendingAudioPermissionRequests() {
        if (pendingAudioPermissionRequests.isEmpty() && pendingNativeAudioPermissionCallbacks.isEmpty()) {
            pendingAudioPermissionWebView = null
            return
        }
        val requests = pendingAudioPermissionRequests.toList()
        val nativeCallbacks = pendingNativeAudioPermissionCallbacks.toList()
        pendingAudioPermissionRequests.clear()
        pendingNativeAudioPermissionCallbacks.clear()
        pendingAudioPermissionWebView = null
        for (request in requests) {
            runCatching { request.deny() }
        }
        for (callback in nativeCallbacks) {
            runCatching { callback(false) }
        }
    }

    private fun closeWebView() {
        launcherIconPicker.dismiss()
        clientCertJob?.cancel()
        clientCertJob = null
        committedRelayPath = null
        val swOwner = serviceWorkerOwner
        val swProfileId = serviceWorkerProfileId
        serviceWorkerOwner = null
        serviceWorkerProfileId = null
        if (swOwner != null && swProfileId != null) {
            BrowserBoundary.clearServiceWorkerClient(swProfileId, swOwner)
        }
        pinnedResourceLoader?.destroy()
        pinnedResourceLoader = null
        relayTransportBridge?.destroy()
        relayTransportBridge = null
        voiceRecorderBridge?.destroy()
        voiceRecorderBridge = null
        mobileDownloadsBridge?.destroy()
        mobileDownloadsBridge = null
        webViewDownloadFallback?.destroy()
        webViewDownloadFallback = null
        notifications.reset()
        opened = false
        pageFinishedAtMillis = null
        chromeThemeState.invalidateSession()
        themeSyncScriptInstalled = false
        mobileBridgeShimInstalled = false
        clearPendingAudioPermissionRequests()
        closePopup()
        uploads.close()
        val browser = web ?: return
        web = null
        pane.removeView(browser)
        browser.destroy()
    }

    override fun onDestroy() {
        pendingStagedAttempt = null
        cover.animate().cancel()
        switcherSheet.dismiss()
        fallbackJob?.cancel()
        connection?.cancel()
        if (observingNetwork) connectivity?.unregisterNetworkCallback(networkListener)
        closeWebView()
        runCatching { BrowserBoundary.block(proxyOwner, uiExecutor) }
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_ID = "hostId"
        private const val EXTRA_STAGED_RELAY_URL = "stagedRelayUrl"
        private const val EXTRA_STAGED_HOST_ID = "stagedHostId"
        private const val EXTRA_STAGED_ENTRY_PATH = "stagedEntryPath"
        private const val EXTRA_STAGED_PIN = "stagedPin"
        private const val EXTRA_STAGED_TOKEN = "stagedToken"
        private const val EXTRA_SUPERSEDED_PROFILE_IDS = "supersededProfileIds"
        private const val FALLBACK_WAIT_MS = 1800L
        private const val COVER_FADE_DURATION_MS = 160L
        fun intent(context: Context, id: String) = Intent(context, SessionWebActivity::class.java).putExtra(EXTRA_ID, id)

        fun stagedRelayV2Intent(
            context: Context,
            id: String,
            relayV2: RelayV2Profile,
            token: String,
        ): Intent = Intent(context, SessionWebActivity::class.java)
            .putExtra(EXTRA_ID, id)
            .putExtra(EXTRA_STAGED_RELAY_URL, relayV2.relayUrl)
            .putExtra(EXTRA_STAGED_HOST_ID, relayV2.hostId)
            .putExtra(EXTRA_STAGED_ENTRY_PATH, relayV2.entryPath)
            .putExtra(EXTRA_STAGED_PIN, relayV2.pin)
            .putExtra(EXTRA_STAGED_TOKEN, token)

        fun deferredCleanupRelayV2Intent(
            context: Context,
            id: String,
            hostId: String,
            supersededProfileIds: List<String>,
        ): Intent = Intent(context, SessionWebActivity::class.java)
            .putExtra(EXTRA_ID, id)
            .putExtra(EXTRA_STAGED_HOST_ID, hostId)
            .putStringArrayListExtra(EXTRA_SUPERSEDED_PROFILE_IDS, ArrayList(supersededProfileIds))
    }
}
