package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.*
import org.junit.Test

class NotificationPolicyTest {
    @Test fun resumeCannotMoveHttpCredentialsToAnotherNetwork() {
        val pins = HttpNetworkPins<String>()
        pins.remember("host", "home")
        pins.remember("host", "other")
        assertTrue(pins.permits("host", "home"))
        assertFalse(pins.permits("host", null))
        assertFalse(pins.permits("host", "other"))
        assertTrue(pins.needsConfirmation("host", "other"))
        pins.confirm("host", "other")
        assertTrue(pins.permits("host", "other"))
        assertFalse(pins.permits("another", "other"))
        pins.forget("host")
        assertFalse(pins.permits("host", "other"))
    }

    @Test fun globalSwitchAndPermissionGateEveryHost() {
        for (host in listOf("a", "b")) {
            assertEquals(host, NotificationPolicy.target(host, true, true))
            assertNull(NotificationPolicy.target(host, false, true))
            assertNull(NotificationPolicy.target(host, true, false))
        }
        assertNull(NotificationPolicy.target(null, true, true))
    }

    @Test fun noStaleAlertsOrForegroundDuplicates() {
        assertFalse(NotificationPolicy.deliver("a", "b", null, true, true))
        fun deliver(target: String?, session: String?, room: String? = null) =
            NotificationPolicy.deliver("b", "b", target, true, true, session, room)
        assertFalse(deliver("session:x", "x"))
        assertTrue(deliver("session:x", "y"))
        assertTrue(deliver("session:x", null))
        assertTrue(deliver(null, "x"))
        assertTrue(deliver("session:x", "x", "x"))
        assertFalse(deliver("room:x", "y", "x"))
        assertTrue(deliver("room:x", "x", "y"))
        assertTrue(NotificationPolicy.deliver("b", "b", null, true, true))
    }

    @Test fun categoryCannotOverrideMaster() {
        assertFalse(NotificationPolicy.deliver("a", "a", null, false, true))
        assertFalse(NotificationPolicy.deliver("a", "a", null, true, false))
    }
}
