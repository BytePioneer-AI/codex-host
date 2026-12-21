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
    private var id: String? = null
    val pending get() = id != null

    private var expectedRoom: String? = null
    private var acknowledged = false

    fun begin(waitForRoom: String? = null): String {
        expectedRoom = waitForRoom
        acknowledged = false
        return java.util.UUID.randomUUID().toString().also { id = it }
    }

    fun reset(navigationId: String? = null) {
        // Only a direct navigation carrying our existing ID may retain a receipt across page start.
        if (navigationId != null && id == navigationId) return
        id = null
        expectedRoom = null
        acknowledged = false
    }

    fun complete(receipt: String, visible: String? = null, cancelled: Boolean = false): Boolean {
        if (receipt != id) return false
        // A room receipt may only mean that the page queued the click before its store mounted.
        if (!cancelled && expectedRoom != null) {
            acknowledged = true
            return onVisible(visible)
        }
        reset()
        return true
    }

    fun onVisible(target: String?): Boolean {
        if (!acknowledged || target != expectedRoom) return false
        reset()
        return true
    }
}

internal object NotificationPolicy {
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
