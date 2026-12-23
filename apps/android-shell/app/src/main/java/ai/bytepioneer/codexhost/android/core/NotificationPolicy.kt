package ai.bytepioneer.codexhost.android.core

/** First direct connection pins the network. Only a user action may replace it. */
internal class HttpNetworkPins<N : Any> {
    private val pins = java.util.concurrent.ConcurrentHashMap<String, N>()

    fun remember(id: String, network: N?) {
        if (network != null) pins.putIfAbsent(id, network)
    }

    fun confirm(id: String, network: N?) {
        if (network != null) pins.replace(id, network)
    }

    fun forget(id: String) { pins.remove(id) }
    fun permits(id: String, network: N?) = network != null && pins[id] == network
    fun needsConfirmation(id: String, network: N?) = pins.containsKey(id) && !permits(id, network)
}

internal class NotificationDelivery {
    private enum class State { SENT, WAITING_FOR_VISIBILITY, RETRY }
    private var id: String? = null
    private var expectedTarget: String? = null
    private var state = State.SENT
    val pending get() = id != null

    // Waiting for a parent sidebar is still in flight. Only retry after the page
    // acknowledges an unseen target or hands a failed navigation back to us.
    fun canSend(recovering: Boolean): Boolean = !pending || (recovering && state != State.SENT)

    fun begin(relayTarget: String? = null): String {
        expectedTarget = relayTarget
        state = State.SENT
        // The ID stays opaque to older pages. New pages send extended receipts
        // only for Relay clicks, leaving direct and older shells on v2.
        val prefix = if (relayTarget != null) "relay-" else ""
        return (prefix + java.util.UUID.randomUUID()).also { id = it }
    }

    fun reset(navigationId: String? = null) {
        if (navigationId != null && id == navigationId) return
        id = null
        expectedTarget = null
        state = State.SENT
    }

    fun onReceipt(message: String, visible: String? = null): Boolean {
        if (message.substringAfter(':') != id) return false
        when (message.substringBefore(':')) {
            "received" -> if (expectedTarget != null) {
                state = State.WAITING_FOR_VISIBILITY
                return onVisible(visible)
            }
            // A child opens in the sidebar while its parent remains in the main view.
            "opened" -> if (expectedTarget?.startsWith("session:") != true) return false
            "retry" -> {
                if (expectedTarget != null) state = State.RETRY
                return false
            }
            "cancelled" -> Unit
            else -> return false
        }
        reset()
        return true
    }

    fun onVisible(target: String?): Boolean {
        if (state != State.WAITING_FOR_VISIBILITY || target != expectedTarget) return false
        reset()
        return true
    }
}

internal enum class InitialNotificationOnboardingAction {
    NONE,
    REQUEST_PERMISSION,
    AUTO_ENABLE,
}

internal object NotificationPolicy {
    fun initialNotificationOnboardingAction(
        hostAllowed: Boolean,
        alreadyOnboarded: Boolean,
        notificationsEnabled: Boolean,
        needsNetworkConfirmation: Boolean,
        sdkInt: Int,
        runtimePermissionGranted: Boolean,
        systemNotificationsEnabled: Boolean,
        permissionAlreadyRequested: Boolean = false,
    ): InitialNotificationOnboardingAction {
        if (!hostAllowed || alreadyOnboarded || notificationsEnabled || needsNetworkConfirmation) {
            return InitialNotificationOnboardingAction.NONE
        }
        if (sdkInt >= 33) {
            return when {
                runtimePermissionGranted && systemNotificationsEnabled ->
                    InitialNotificationOnboardingAction.AUTO_ENABLE
                !runtimePermissionGranted && !permissionAlreadyRequested ->
                    InitialNotificationOnboardingAction.REQUEST_PERMISSION
                else -> InitialNotificationOnboardingAction.NONE
            }
        }
        return if (systemNotificationsEnabled) {
            InitialNotificationOnboardingAction.AUTO_ENABLE
        } else {
            InitialNotificationOnboardingAction.NONE
        }
    }

    fun shouldPromptInitialNotificationOnboarding(
        hostAllowed: Boolean,
        alreadyOnboarded: Boolean,
        notificationsEnabled: Boolean,
        needsNetworkConfirmation: Boolean,
        sdkInt: Int,
        runtimePermissionGranted: Boolean,
        systemNotificationsEnabled: Boolean,
        permissionAlreadyRequested: Boolean = false,
    ): Boolean = initialNotificationOnboardingAction(
        hostAllowed = hostAllowed,
        alreadyOnboarded = alreadyOnboarded,
        notificationsEnabled = notificationsEnabled,
        needsNetworkConfirmation = needsNetworkConfirmation,
        sdkInt = sdkInt,
        runtimePermissionGranted = runtimePermissionGranted,
        systemNotificationsEnabled = systemNotificationsEnabled,
        permissionAlreadyRequested = permissionAlreadyRequested,
    ) != InitialNotificationOnboardingAction.NONE

    fun canDeliverRelay(
        host: String,
        profile: RelayV2Profile,
        ready: Pair<String, RelayV2Profile>?,
        entry: Origin,
        committedPath: String?,
        supportsReceipt: Boolean,
    ): Boolean {
        if (!entry.secure || !supportsReceipt || ready?.first != host || ready.second != profile) return false
        if (committedPath == null) return false
        // Decode per segment so an escaped slash never becomes a path separator.
        fun segments(path: String) =
            entry.url.newBuilder().encodedPath(normalizeRelayEntryPath(path)).build().pathSegments
        return segments(committedPath) == segments(profile.entryPath)
    }

    fun target(current: String?, enabled: Boolean, allowed: Boolean): String? =
        current?.takeIf { it.isNotBlank() && enabled && allowed }

    fun destination(session: String?, room: String?): String? = when {
        !room.isNullOrBlank() -> "room:$room"
        !session.isNullOrBlank() -> "session:$session"
        else -> null
    }

    fun deliver(
        source: String, current: String?, visible: String?, enabled: Boolean,
        session: String? = null, room: String? = null,
    ): Boolean {
        if (!enabled || source != current) return false
        return visible == null || visible != destination(session, room)
    }
}
