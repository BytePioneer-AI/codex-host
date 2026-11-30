package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionNetworkRecoveryTest {
    @Test
    fun keepsLiveWebViewMountedAcrossTransientNetworkLossOnceOpened() {
        assertEquals(
            NetworkLossAction.KEEP_LIVE_WEBVIEW,
            SessionNetworkRecovery.onNetworkLost(opened = true, online = false, revoked = false),
        )
        assertEquals(
            NetworkLossAction.SHOW_OFFLINE_AND_AWAIT_NETWORK,
            SessionNetworkRecovery.onNetworkLost(opened = false, online = false, revoked = false),
        )
        assertEquals(
            NetworkLossAction.IGNORE,
            SessionNetworkRecovery.onNetworkLost(opened = false, online = true, revoked = false),
        )
        assertEquals(
            NetworkLossAction.IGNORE,
            SessionNetworkRecovery.onNetworkLost(opened = false, online = false, revoked = true),
        )
    }

    @Test
    fun autoRetriesInitialConnectionOnlyWhenAwaitingNetworkAndOnline() {
        assertTrue(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = false,
                retryWhenOnline = true,
                connecting = false,
                revoked = false,
                online = true,
            ),
        )
        assertFalse(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = true,
                retryWhenOnline = true,
                connecting = false,
                revoked = false,
                online = true,
            ),
        )
        assertFalse(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = false,
                retryWhenOnline = true,
                connecting = true,
                revoked = false,
                online = true,
            ),
        )
        assertFalse(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = false,
                retryWhenOnline = true,
                connecting = false,
                revoked = true,
                online = true,
            ),
        )
        assertFalse(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = false,
                retryWhenOnline = false,
                connecting = false,
                revoked = false,
                online = true,
            ),
        )
    }

    @Test
    fun recoversBackgroundRendererEvictionOnResumeAndBoundsForegroundCrashRetries() {
        assertEquals(
            RenderProcessRecovery.RECONNECT_ON_RESUME,
            SessionNetworkRecovery.onRenderProcessGone(
                didCrash = false,
                activityStarted = false,
                autoRecoveredCrash = false,
            ),
        )
        assertEquals(
            RenderProcessRecovery.RECONNECT_NOW,
            SessionNetworkRecovery.onRenderProcessGone(
                didCrash = false,
                activityStarted = true,
                autoRecoveredCrash = true,
            ),
        )
        assertEquals(
            RenderProcessRecovery.RECONNECT_NOW,
            SessionNetworkRecovery.onRenderProcessGone(
                didCrash = true,
                activityStarted = true,
                autoRecoveredCrash = false,
            ),
        )
        assertEquals(
            RenderProcessRecovery.SHOW_ERROR,
            SessionNetworkRecovery.onRenderProcessGone(
                didCrash = true,
                activityStarted = true,
                autoRecoveredCrash = true,
            ),
        )
    }

    @Test
    fun resetsOpenedStateForRebuildSoOfflineErrorsAndAutoRetryWorkAgain() {
        // While a live session is open, transient drops keep the WebView mounted.
        assertEquals(
            NetworkLossAction.KEEP_LIVE_WEBVIEW,
            SessionNetworkRecovery.onNetworkLost(opened = true, online = false, revoked = false),
        )
        assertFalse(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = true,
                retryWhenOnline = true,
                connecting = false,
                revoked = false,
                online = true,
            ),
        )

        // After connect()/closeWebView() resets opened = false (e.g. 401 refresh rebuild),
        // offline drops and network recovery auto-retry must work again.
        assertEquals(
            NetworkLossAction.SHOW_OFFLINE_AND_AWAIT_NETWORK,
            SessionNetworkRecovery.onNetworkLost(opened = false, online = false, revoked = false),
        )
        assertTrue(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened = false,
                retryWhenOnline = true,
                connecting = false,
                revoked = false,
                online = true,
            ),
        )
    }

    @Test
    fun keepsRendererCrashCircuitBreakerArmedUntilSessionStabilizes() {
        // Before onPageFinished (e.g. right after onPageCommitVisible), the session is not stable.
        assertFalse(
            SessionNetworkRecovery.isRendererSessionStable(
                pageFinishedAtMillis = null,
                nowMillis = 60_000L,
            ),
        )
        assertFalse(
            SessionNetworkRecovery.isRendererSessionStable(
                pageFinishedAtMillis = 10_000L,
                nowMillis = 10_000L + SessionNetworkRecovery.RENDERER_CRASH_STABILITY_WINDOW_MS - 1L,
            ),
        )
        assertEquals(
            RenderProcessRecovery.SHOW_ERROR,
            SessionNetworkRecovery.onRenderProcessGone(
                didCrash = true,
                activityStarted = true,
                autoRecoveredCrash = true,
                stableSession = false,
            ),
        )

        // Once the page stays loaded past the stability window, a later crash may auto-recover once.
        assertTrue(
            SessionNetworkRecovery.isRendererSessionStable(
                pageFinishedAtMillis = 10_000L,
                nowMillis = 10_000L + SessionNetworkRecovery.RENDERER_CRASH_STABILITY_WINDOW_MS,
            ),
        )
        assertEquals(
            RenderProcessRecovery.RECONNECT_NOW,
            SessionNetworkRecovery.onRenderProcessGone(
                didCrash = true,
                activityStarted = true,
                autoRecoveredCrash = true,
                stableSession = true,
            ),
        )
    }
}
