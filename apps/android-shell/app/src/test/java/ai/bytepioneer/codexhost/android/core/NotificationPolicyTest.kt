package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.*
import org.junit.Test

class NotificationPolicyTest {
    @Test fun directNavigationPreservesOnlyItsOwnReceipt() {
        val delivery = NotificationDelivery()
        val old = delivery.begin()
        val current = delivery.begin()
        val origin = requireNotNull(Origin.parse("https://host.example"))
        val url = DirectEvents.destination(origin, "session", null, current)
        delivery.reset(url.queryParameter("notificationClick"))
        assertFalse(delivery.complete(old))
        assertTrue(delivery.complete(current))
        assertFalse(delivery.complete(current))
        val stale = delivery.begin()
        delivery.reset(current)
        assertFalse(delivery.complete(stale))
        val bridge = delivery.begin()
        delivery.reset()
        assertFalse(delivery.complete(bridge))
    }

    @Test fun relayClicksRequireNativeReadinessForThisProfileAndReceipts() {
        val profile = RelayV2Profile("https://relay.example", "paired", "/app/")
        fun allowed(ready: Pair<String, RelayV2Profile>?, path: String? = "/app/", receipts: Boolean = true) =
            NotificationPolicy.canDeliverRelay("a", profile, ready, path, receipts)
        assertFalse(allowed(null))
        assertFalse(allowed("b" to profile))
        assertFalse(allowed("a" to profile.copy(hostId = "other")))
        assertFalse(allowed("a" to profile, path = null))
        assertFalse(allowed("a" to profile, path = "/other/"))
        assertFalse(allowed("a" to profile, receipts = false))
        assertTrue(allowed("a" to profile))
    }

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
        assertFalse(NotificationPolicy.deliver("a", "b", null, true))
        assertFalse(NotificationPolicy.deliver("b", "b", null, false))
        fun deliver(target: String?, session: String?, room: String? = null) =
            NotificationPolicy.deliver("b", "b", target, true, session, room)
        assertFalse(deliver("session:x", "x"))
        assertTrue(deliver("session:x", "y"))
        assertTrue(deliver("session:x", null))
        assertTrue(deliver(null, "x"))
        assertTrue(deliver("session:x", "x", "x"))
        assertFalse(deliver("room:x", "y", "x"))
        assertTrue(deliver("room:x", "x", "y"))
        assertTrue(NotificationPolicy.deliver("b", "b", null, true))
    }
}
