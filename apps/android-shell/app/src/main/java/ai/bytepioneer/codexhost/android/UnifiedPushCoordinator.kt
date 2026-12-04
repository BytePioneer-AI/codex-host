package ai.bytepioneer.codexhost.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.WebPushConfigResult
import ai.bytepioneer.codexhost.android.core.WebPushRpcClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint

internal object UnifiedPushCoordinator {
    internal data class DistributorInfo(
        val packageName: String,
        val label: String,
    )

    internal data class Status(
        val distributors: List<DistributorInfo>,
        val selectedDistributor: DistributorInfo?,
        val registeredHosts: Int,
        val totalHosts: Int,
        val lastError: String?,
    )

    const val DISTRIBUTORS_GUIDE_URL = "https://unifiedpush.org/users/distributors/"
    const val SUNUP_RELEASES_URL = "https://github.com/UnifiedPush/sunup/releases"
    const val NTFY_RELEASES_URL = "https://github.com/binwiederhier/ntfy-android/releases"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val syncMutex = Mutex()
    private val rpc = WebPushRpcClient()
    private val listeners = java.util.concurrent.CopyOnWriteArraySet<() -> Unit>()

    @Volatile
    private var retryNetworkObserved = false

    fun addStatusListener(listener: () -> Unit) {
        listeners.add(listener)
    }

    fun removeStatusListener(listener: () -> Unit) {
        listeners.remove(listener)
    }

    private fun notifyListeners() {
        listeners.forEach { runCatching { it() } }
    }

    private fun ensurePendingRetryNetworkCallback(appContext: Context) {
        if (retryNetworkObserved) return
        val connectivity = appContext.getSystemService(ConnectivityManager::class.java) ?: return
        val registered = runCatching {
            connectivity.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (NotificationPreferences.pendingUnifiedPushHostIds(appContext).isNotEmpty()) {
                        sync(appContext)
                    }
                }
            })
        }.isSuccess
        if (registered) retryNetworkObserved = true
    }

    fun listDistributors(context: Context): List<DistributorInfo> {
        val appContext = context.applicationContext
        val pm = appContext.packageManager
        val packages = runCatching { UnifiedPush.getDistributors(appContext) }.getOrDefault(emptyList())
        return packages.distinct().map { pkg ->
            val label = runCatching {
                val appInfo = pm.getApplicationInfo(pkg, 0)
                pm.getApplicationLabel(appInfo).toString().ifBlank { pkg }
            }.getOrDefault(pkg)
            DistributorInfo(packageName = pkg, label = label)
        }.sortedBy { it.label.lowercase() }
    }

    fun status(context: Context): Status {
        val appContext = context.applicationContext
        val distributors = listDistributors(appContext)
        val savedPkg = runCatching { UnifiedPush.getSavedDistributor(appContext) }.getOrNull()
            ?: NotificationPreferences.preferredUnifiedPushDistributor(appContext)
        val selected = distributors.firstOrNull { it.packageName == savedPkg }
        val hosts = runCatching { HostStore(appContext).list() }.getOrDefault(emptyList())
        val registered = hosts.count { NotificationPreferences.savedUnifiedPushEndpoint(appContext, it.id) != null }
        return Status(
            distributors = distributors,
            selectedDistributor = selected,
            registeredHosts = registered,
            totalHosts = hosts.size,
            lastError = NotificationPreferences.lastUnifiedPushError(appContext),
        )
    }

    fun selectDistributor(context: Context, packageName: String) {
        val appContext = context.applicationContext
        scope.launch {
            syncMutex.withLock {
                val current = runCatching { UnifiedPush.getSavedDistributor(appContext) }.getOrNull()
                NotificationPreferences.setPreferredUnifiedPushDistributor(appContext, packageName)
                if (current != packageName) {
                    unregisterAllLocked(appContext)
                    runCatching { UnifiedPush.saveDistributor(appContext, packageName) }
                }
                NotificationPreferences.setLastUnifiedPushError(appContext, null)
                syncLocked(appContext)
            }
            notifyListeners()
        }
    }

    fun sync(context: Context) {
        val appContext = context.applicationContext
        scope.launch {
            syncMutex.withLock {
                syncLocked(appContext)
            }
            notifyListeners()
        }
    }

    fun onHostDeleted(context: Context, hostId: String, originAddress: String?, token: String?) {
        val appContext = context.applicationContext
        scope.launch {
            syncMutex.withLock {
                val savedEndpoint = NotificationPreferences.savedUnifiedPushEndpoint(appContext, hostId)
                if (savedEndpoint != null && !originAddress.isNullOrBlank() && !token.isNullOrBlank()) {
                    Origin.parse(originAddress)?.let { origin ->
                        runCatching { rpc.unsubscribe(origin, token, savedEndpoint) }
                    }
                }
                NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, hostId, null)
                NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
                runCatching { UnifiedPush.unregister(appContext, hostId) }
            }
            notifyListeners()
        }
    }

    fun onEndpointReceived(context: Context, hostId: String, endpoint: PushEndpoint) {
        val appContext = context.applicationContext
        scope.launch {
            syncMutex.withLock {
                if (
                    !NotificationPreferences.isEnabled(appContext) ||
                    NotificationPreferences.transportMode(appContext) != NotificationTransportMode.UNIFIED_PUSH
                ) {
                    NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
                    runCatching { UnifiedPush.unregister(appContext, hostId) }
                    return@withLock
                }
                val keys = endpoint.pubKeySet
                if (keys == null || keys.pubKey.isBlank() || keys.auth.isBlank()) {
                    NotificationPreferences.setLastUnifiedPushError(
                        appContext,
                        appContext.getString(R.string.notifications_up_err_missing_keys),
                    )
                    return@withLock
                }
                val pending = PendingUnifiedPushSubscription(
                    endpoint = endpoint.url,
                    p256dh = keys.pubKey,
                    auth = keys.auth,
                )
                submitPendingSubscriptionLocked(appContext, hostId, pending)
            }
            notifyListeners()
        }
    }

    fun onRegistrationFailed(context: Context, hostId: String, reason: FailedReason) {
        val appContext = context.applicationContext
        val messageRes = when (reason) {
            FailedReason.NETWORK -> R.string.notifications_up_err_network
            FailedReason.VAPID_REQUIRED -> R.string.notifications_up_err_vapid
            FailedReason.ACTION_REQUIRED -> R.string.notifications_up_err_action_required
            FailedReason.INTERNAL_ERROR -> R.string.notifications_up_err_internal
        }
        NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, hostId, null)
        NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
        NotificationPreferences.setLastUnifiedPushError(appContext, appContext.getString(messageRes))
        notifyListeners()
    }

    fun onUnregistered(context: Context, hostId: String) {
        val appContext = context.applicationContext
        scope.launch {
            syncMutex.withLock {
                val previous = NotificationPreferences.savedUnifiedPushEndpoint(appContext, hostId)
                NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, hostId, null)
                NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
                if (previous != null) {
                    val stored = runCatching { HostStore(appContext).get(hostId) }.getOrNull()
                    val token = stored?.token?.takeIf { it.isNotBlank() }
                    val origin = stored?.profile?.origin?.let(Origin::parse)
                    if (token != null && origin != null) {
                        runCatching { rpc.unsubscribe(origin, token, previous) }
                    }
                }
            }
            notifyListeners()
        }
    }

    suspend fun sendTestPush(context: Context, hostId: String): Boolean = withContext(Dispatchers.IO) {
        val appContext = context.applicationContext
        val endpoint = NotificationPreferences.savedUnifiedPushEndpoint(appContext, hostId) ?: return@withContext false
        val stored = runCatching { HostStore(appContext).get(hostId) }.getOrNull() ?: return@withContext false
        val token = stored.token?.takeIf { it.isNotBlank() } ?: return@withContext false
        val origin = Origin.parse(stored.profile.origin) ?: return@withContext false
        rpc.sendTest(origin, token, endpoint)
    }

    private fun submitPendingSubscriptionLocked(
        appContext: Context,
        hostId: String,
        pending: PendingUnifiedPushSubscription,
    ): Boolean {
        val stored = runCatching { HostStore(appContext).get(hostId) }.getOrNull()
        val token = stored?.token?.takeIf { it.isNotBlank() }
        val origin = stored?.profile?.origin?.let(Origin::parse)
        if (token == null || origin == null) {
            runCatching { UnifiedPush.unregister(appContext, hostId) }
            NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, hostId, null)
            NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
            return false
        }
        val previous = NotificationPreferences.savedUnifiedPushEndpoint(appContext, hostId)
        val subscribed = rpc.subscribe(
            origin = origin,
            token = token,
            endpoint = pending.endpoint,
            p256dh = pending.p256dh,
            auth = pending.auth,
            userAgent = userAgent(),
        )
        if (subscribed) {
            if (previous != null && previous != pending.endpoint) {
                runCatching { rpc.unsubscribe(origin, token, previous) }
            }
            NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, hostId, pending.endpoint)
            NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
            NotificationPreferences.setLastUnifiedPushError(appContext, null)
            return true
        }
        NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, pending)
        ensurePendingRetryNetworkCallback(appContext)
        NotificationPreferences.setLastUnifiedPushError(
            appContext,
            appContext.getString(R.string.notifications_up_err_subscribe),
        )
        return false
    }

    private fun syncLocked(appContext: Context) {
        val active = NotificationPreferences.isEnabled(appContext) &&
            NotificationCenter.canPostNotifications(appContext) &&
            NotificationPreferences.transportMode(appContext) == NotificationTransportMode.UNIFIED_PUSH
        if (!active) {
            unregisterAllLocked(appContext)
            NotificationPreferences.setLastUnifiedPushError(appContext, null)
            return
        }
        val distributors = listDistributors(appContext)
        if (distributors.isEmpty()) {
            NotificationPreferences.setLastUnifiedPushError(
                appContext,
                appContext.getString(R.string.notifications_up_err_no_distributor),
            )
            return
        }
        val preferred = NotificationPreferences.preferredUnifiedPushDistributor(appContext)
            ?.takeIf { pref -> distributors.any { it.packageName == pref } }
        val savedDistributor = runCatching { UnifiedPush.getSavedDistributor(appContext) }.getOrNull()
            ?.takeIf { saved -> distributors.any { it.packageName == saved } }
        val targetDistributor = preferred ?: savedDistributor ?: distributors.first().packageName
        if (savedDistributor != targetDistributor) {
            runCatching { UnifiedPush.saveDistributor(appContext, targetDistributor) }
        }
        if (preferred == null) {
            NotificationPreferences.setPreferredUnifiedPushDistributor(appContext, targetDistributor)
        }

        val store = HostStore(appContext)
        val hosts = runCatching { store.list() }.getOrDefault(emptyList())
        val activeHostIds = hosts.map { it.id }.toSet()
        for (staleId in NotificationPreferences.savedUnifiedPushHostIds(appContext) + NotificationPreferences.pendingUnifiedPushHostIds(appContext)) {
            if (staleId !in activeHostIds) {
                NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, staleId, null)
                NotificationPreferences.setPendingUnifiedPushSubscription(appContext, staleId, null)
                runCatching { UnifiedPush.unregister(appContext, staleId) }
            }
        }
        var lastError: String? = null
        for (profile in hosts) {
            val pending = NotificationPreferences.pendingUnifiedPushSubscription(appContext, profile.id)
            if (pending != null) {
                if (submitPendingSubscriptionLocked(appContext, profile.id, pending)) continue
                lastError = NotificationPreferences.lastUnifiedPushError(appContext)
                continue
            }
            val stored = runCatching { store.get(profile.id) }.getOrNull() ?: continue
            val token = stored.token?.takeIf { it.isNotBlank() } ?: continue
            val origin = Origin.parse(stored.profile.origin) ?: continue
            when (val config = rpc.fetchConfig(origin, token)) {
                is WebPushConfigResult.Ready -> {
                    val registered = runCatching {
                        UnifiedPush.register(
                            context = appContext,
                            instance = profile.id,
                            messageForDistributor = profile.name,
                            vapid = config.publicKey,
                        )
                    }
                    if (registered.isFailure) {
                        lastError = appContext.getString(R.string.notifications_up_err_internal)
                    }
                }
                WebPushConfigResult.Unauthorized -> {
                    lastError = appContext.getString(R.string.token_invalid)
                }
                is WebPushConfigResult.Failed -> {
                    lastError = appContext.getString(R.string.notifications_up_err_host_config, profile.name)
                }
            }
        }
        NotificationPreferences.setLastUnifiedPushError(appContext, lastError)
    }

    private fun unregisterAllLocked(appContext: Context) {
        // Preserve the user's distributor choice before UnifiedPush.unregister clears it on the last instance.
        val currentSaved = runCatching { UnifiedPush.getSavedDistributor(appContext) }.getOrNull()
        if (!currentSaved.isNullOrBlank() && NotificationPreferences.preferredUnifiedPushDistributor(appContext) == null) {
            NotificationPreferences.setPreferredUnifiedPushDistributor(appContext, currentSaved)
        }
        val store = HostStore(appContext)
        val hostIds = NotificationPreferences.savedUnifiedPushHostIds(appContext) +
            NotificationPreferences.pendingUnifiedPushHostIds(appContext) +
            runCatching { store.list().map { it.id } }.getOrDefault(emptyList())
        for (hostId in hostIds) {
            val savedEndpoint = NotificationPreferences.savedUnifiedPushEndpoint(appContext, hostId)
            if (savedEndpoint != null) {
                val stored = runCatching { store.get(hostId) }.getOrNull()
                val token = stored?.token?.takeIf { it.isNotBlank() }
                val origin = stored?.profile?.origin?.let(Origin::parse)
                if (token != null && origin != null) {
                    runCatching { rpc.unsubscribe(origin, token, savedEndpoint) }
                }
            }
            NotificationPreferences.setSavedUnifiedPushEndpoint(appContext, hostId, null)
            NotificationPreferences.setPendingUnifiedPushSubscription(appContext, hostId, null)
            runCatching { UnifiedPush.unregister(appContext, hostId) }
        }
    }

    private fun userAgent(): String =
        "codexhost-android/${Build.VERSION.RELEASE} (UnifiedPush)"
}
