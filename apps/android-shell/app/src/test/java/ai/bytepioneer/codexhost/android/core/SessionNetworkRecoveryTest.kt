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
}
