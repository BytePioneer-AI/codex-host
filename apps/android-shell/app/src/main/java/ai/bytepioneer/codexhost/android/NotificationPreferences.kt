package ai.bytepioneer.codexhost.android

import android.content.Context

internal enum class NotificationTransportMode(val wireValue: String) {
    DIRECT_BACKGROUND("direct"),
    UNIFIED_PUSH("unifiedpush");

    companion object {
        fun fromWire(value: String?): NotificationTransportMode =
            entries.firstOrNull { it.wireValue == value } ?: DIRECT_BACKGROUND
    }
}

internal object NotificationPreferences {
    private const val PREFS_NAME = "notification_preferences"
    private const val KEY_ENABLED = "notifications_enabled"
    private const val KEY_TRANSPORT_MODE = "notification_transport_mode"
    private const val KEY_PERMISSION_REQUESTED = "permission_requested"
    private const val KEY_UP_ENDPOINT_PREFIX = "up_endpoint_"
    private const val KEY_UP_LAST_ERROR = "up_last_error"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)

    fun setEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_ENABLED, enabled).apply()
    }

    fun transportMode(context: Context): NotificationTransportMode =
        NotificationTransportMode.fromWire(prefs(context).getString(KEY_TRANSPORT_MODE, null))

    fun setTransportMode(context: Context, mode: NotificationTransportMode) {
        prefs(context).edit().putString(KEY_TRANSPORT_MODE, mode.wireValue).apply()
    }

    fun hasRequestedPermission(context: Context): Boolean =
        prefs(context).getBoolean(KEY_PERMISSION_REQUESTED, false)

    fun markPermissionRequested(context: Context) {
        prefs(context).edit().putBoolean(KEY_PERMISSION_REQUESTED, true).apply()
    }

    fun savedUnifiedPushEndpoint(context: Context, hostId: String): String? =
        prefs(context).getString("$KEY_UP_ENDPOINT_PREFIX$hostId", null)?.takeIf { it.isNotBlank() }

    fun setSavedUnifiedPushEndpoint(context: Context, hostId: String, endpoint: String?) {
        val editor = prefs(context).edit()
        val key = "$KEY_UP_ENDPOINT_PREFIX$hostId"
        if (endpoint.isNullOrBlank()) editor.remove(key) else editor.putString(key, endpoint)
        editor.apply()
    }

    fun savedUnifiedPushHostIds(context: Context): Set<String> =
        prefs(context).all.keys
            .filter { it.startsWith(KEY_UP_ENDPOINT_PREFIX) }
            .map { it.removePrefix(KEY_UP_ENDPOINT_PREFIX) }
            .toSet()

    fun lastUnifiedPushError(context: Context): String? =
        prefs(context).getString(KEY_UP_LAST_ERROR, null)?.takeIf { it.isNotBlank() }

    fun setLastUnifiedPushError(context: Context, error: String?) {
        val editor = prefs(context).edit()
        if (error.isNullOrBlank()) editor.remove(KEY_UP_LAST_ERROR) else editor.putString(KEY_UP_LAST_ERROR, error)
        editor.apply()
    }
}
