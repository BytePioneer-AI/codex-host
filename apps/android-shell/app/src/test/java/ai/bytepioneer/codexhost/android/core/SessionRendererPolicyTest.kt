package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionRendererPolicyTest {
    @Test
    fun keepsTheMemoryFriendlyWaiverByDefault() {
        assertTrue(SessionRendererPolicy.waivedWhenNotVisible(keepAliveInBackground = false))
    }

    @Test
    fun stopsWaivingRendererPriorityWhenKeepingSessionsAlive() {
        assertFalse(SessionRendererPolicy.waivedWhenNotVisible(keepAliveInBackground = true))
    }
}
