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

internal object NotificationPolicy {
    fun target(current: String?, enabled: Boolean, allowed: Boolean): String? =
        current?.takeIf { it.isNotBlank() && enabled && allowed }

    fun destination(session: String?, room: String?): String? = when {
        !room.isNullOrBlank() -> "room:$room"
        !session.isNullOrBlank() -> "session:$session"
        else -> null
    }

    fun deliver(
        source: String, current: String?, visible: String?, enabled: Boolean,
        category: Boolean, session: String? = null, room: String? = null,
    ): Boolean {
        if (!enabled || !category || source != current) return false
        return visible == null || visible != destination(session, room)
    }
}
