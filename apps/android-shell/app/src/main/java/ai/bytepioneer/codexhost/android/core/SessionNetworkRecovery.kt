package ai.bytepioneer.codexhost.android.core

internal enum class NetworkLossAction {
    IGNORE,
    KEEP_LIVE_WEBVIEW,
    SHOW_OFFLINE_AND_AWAIT_NETWORK,
}

internal enum class RenderProcessRecovery {
    RECONNECT_ON_RESUME,
    RECONNECT_NOW,
    SHOW_ERROR,
}

internal object SessionNetworkRecovery {
    const val RENDERER_CRASH_STABILITY_WINDOW_MS = 10_000L

    /**
     * Once a session page has committed visibly (`opened`), keep the live WebView mounted across
     * transient Wi-Fi/cellular/VPN handoffs and background network drops so the Web UI's own
     * connection controller can recover silently without destroying DOM/session state.
     */
    fun onNetworkLost(opened: Boolean, online: Boolean, revoked: Boolean): NetworkLossAction {
        if (revoked || online) return NetworkLossAction.IGNORE
        return if (opened) {
            NetworkLossAction.KEEP_LIVE_WEBVIEW
        } else {
            NetworkLossAction.SHOW_OFFLINE_AND_AWAIT_NETWORK
        }
    }

    fun shouldAutoRetryOnNetworkAvailable(
        opened: Boolean,
        retryWhenOnline: Boolean,
        connecting: Boolean,
        revoked: Boolean,
        online: Boolean,
    ): Boolean = !opened && retryWhenOnline && !connecting && !revoked && online

    fun isRendererSessionStable(pageFinishedAtMillis: Long?, nowMillis: Long): Boolean =
        pageFinishedAtMillis != null &&
            nowMillis - pageFinishedAtMillis >= RENDERER_CRASH_STABILITY_WINDOW_MS

    /**
     * Recover automatically when Android reclaims a backgrounded WebView renderer process, while
     * bounding foreground renderer crash recovery to a single automatic attempt until the user
     * retries or the session remains stably loaded past [RENDERER_CRASH_STABILITY_WINDOW_MS].
     */
    fun onRenderProcessGone(
        didCrash: Boolean,
        activityStarted: Boolean,
        autoRecoveredCrash: Boolean,
        stableSession: Boolean = false,
    ): RenderProcessRecovery {
        if (!activityStarted) return RenderProcessRecovery.RECONNECT_ON_RESUME
        if (!didCrash || !autoRecoveredCrash || stableSession) {
            return RenderProcessRecovery.RECONNECT_NOW
        }
        return RenderProcessRecovery.SHOW_ERROR
    }
}
