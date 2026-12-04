package ai.bytepioneer.codexhost.android

import android.content.Context

internal object NotificationRuntime {
    fun sync(context: Context) {
        NotificationForegroundService.sync(context)
        UnifiedPushCoordinator.sync(context)
    }
}
