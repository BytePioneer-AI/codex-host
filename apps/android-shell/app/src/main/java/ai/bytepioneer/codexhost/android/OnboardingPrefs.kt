package ai.bytepioneer.codexhost.android

import android.content.Context

internal object OnboardingPrefs {
    private const val COMPLETED = "has_completed_onboarding_v1"

    private fun prefs(context: Context) = context.getSharedPreferences("onboarding", Context.MODE_PRIVATE)

    fun hasCompleted(context: Context) = prefs(context).getBoolean(COMPLETED, false)

    fun markCompleted(context: Context) {
        prefs(context).edit().putBoolean(COMPLETED, true).apply()
    }
}
