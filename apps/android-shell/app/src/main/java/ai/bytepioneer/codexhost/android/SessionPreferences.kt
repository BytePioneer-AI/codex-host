package ai.bytepioneer.codexhost.android

import android.content.Context

internal object SessionPreferences {
    private const val PREFS_NAME = "session"
    private const val KEEP_ALIVE_IN_BACKGROUND = "keep_alive_in_background"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun keepAliveInBackground(context: Context): Boolean =
        prefs(context).getBoolean(KEEP_ALIVE_IN_BACKGROUND, false)

    fun setKeepAliveInBackground(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEEP_ALIVE_IN_BACKGROUND, enabled).apply()
    }
}
