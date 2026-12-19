package ai.bytepioneer.codexhost.android.core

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
