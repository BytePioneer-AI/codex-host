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

    fun begin(): String = java.util.UUID.randomUUID().toString().also { id = it }

    fun reset(navigationId: String? = null) {
        // Only a direct navigation carrying our existing ID may retain a receipt across page start.
        if (id != navigationId) id = null
    }

    fun complete(receipt: String): Boolean {
        if (receipt != id) return false
        id = null
        return true
    }
}

internal object NotificationPolicy {
    fun canDeliverRelay(
        host: String,
        profile: RelayV2Profile,
        ready: Pair<String, RelayV2Profile>?,
        committedPath: String?,
        supportsReceipt: Boolean,
    ): Boolean = supportsReceipt && ready?.first == host && ready.second == profile &&
        committedPath != null && normalizeRelayEntryPath(committedPath) == normalizeRelayEntryPath(profile.entryPath)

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
