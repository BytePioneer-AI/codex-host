package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.*
import org.junit.Test

class NotificationPolicyTest {
    private val entry = requireNotNull(Origin.parse("https://entry.example"))

    @Test fun directNavigationPreservesOnlyItsOwnReceipt() {
        val delivery = NotificationDelivery()
        val old = delivery.begin()
        val current = delivery.begin()
        val origin = requireNotNull(Origin.parse("https://host.example"))
        val url = DirectEvents.destination(origin, "session", null, current)
        delivery.reset(url.queryParameter("notificationClick"))
        assertFalse(delivery.onReceipt("received:$old"))
        assertTrue(delivery.onReceipt("received:$current"))
        assertFalse(delivery.onReceipt("received:$current"))
        val stale = delivery.begin()
        delivery.reset(current)
        assertFalse(delivery.onReceipt("received:$stale"))
        val bridge = delivery.begin()
        delivery.reset()
        assertFalse(delivery.onReceipt("received:$bridge"))
    }

    @Test fun relayClicksRequireNativeReadinessForThisProfileAndReceipts() {
        val profile = RelayV2Profile("https://relay.example", "paired", "/app/")
        fun allowed(ready: Pair<String, RelayV2Profile>?, path: String? = "/app/", receipts: Boolean = true) =
            NotificationPolicy.canDeliverRelay("a", profile, ready, entry, path, receipts)
        assertFalse(allowed(null))
        assertFalse(allowed("b" to profile))
        assertFalse(allowed("a" to profile.copy(hostId = "other")))
        assertFalse(allowed("a" to profile, path = null))
        assertFalse(allowed("a" to profile, path = "/other/"))
        assertFalse(allowed("a" to profile, receipts = false))
        assertTrue(allowed("a" to profile))
    }

    @Test fun relayEntryMatchesUnicodeWithoutDecodingPathSeparators() {
        val profile = RelayV2Profile("https://relay.example", "paired", "/中转/")
        fun allowed(path: String) = NotificationPolicy.canDeliverRelay("a", profile, "a" to profile, entry, path, true)
        assertTrue(allowed("/%E4%B8%AD%E8%BD%AC/"))
        assertFalse(allowed("/%E4%B8%AD%E8%BD%AC%2F/"))
        assertFalse(allowed("/other/"))
    }

    @Test fun relayRoomNeedsBothTheClickReceiptAndTheVisibleRoom() {
        val delivery = NotificationDelivery()
        val first = delivery.begin("room:a")
        assertFalse(delivery.onReceipt("received:$first"))
        assertTrue(delivery.pending)
        assertFalse(delivery.onVisible("room:b"))
        assertFalse(delivery.canSend(recovering = false))
        assertTrue(delivery.canSend(recovering = true))
        val retried = delivery.begin("room:a")
        assertFalse(delivery.onReceipt("cancelled:$first", null))
        assertFalse(delivery.onReceipt("opened:$retried", null))
        assertFalse(delivery.canSend(recovering = true))
        assertFalse(delivery.onReceipt("received:$retried", null))
        assertTrue(delivery.onReceipt("cancelled:$retried", null))
        assertFalse(delivery.onVisible("room:a"))
        val second = delivery.begin("room:a")
        assertFalse(delivery.onReceipt("received:$first", "room:a"))
        assertFalse(delivery.onReceipt("received:$second"))
        assertTrue(delivery.onVisible("room:a"))
        assertFalse(delivery.pending)
        assertTrue(delivery.onReceipt("received:${delivery.begin("room:b")}", "room:b"))
        assertTrue(delivery.onReceipt("cancelled:${delivery.begin("room:c")}"))
    }

    @Test fun relaySessionReceiptAloneCannotConsumeAQueuedNavigation() {
        val delivery = NotificationDelivery()
        val first = delivery.begin("session:child")
        assertFalse(delivery.onReceipt("received:$first", "session:parent"))
        assertTrue(delivery.pending)
        delivery.reset()
        val next = delivery.begin("session:child")
        assertFalse(delivery.onReceipt("received:$first", "session:child"))
        assertTrue(delivery.onReceipt("received:$next", "session:child"))
        val related = delivery.begin("session:child")
        assertFalse(delivery.canSend(recovering = true))
        assertTrue(delivery.onReceipt("opened:$related", "session:parent"))
        assertFalse(delivery.pending)
        val retry = delivery.begin("session:child")
        assertFalse(delivery.onReceipt("retry:$retry", null))
        assertFalse(delivery.canSend(recovering = false))
        assertTrue(delivery.canSend(recovering = true))
        assertFalse(delivery.onVisible("session:child"))
        assertTrue(delivery.onReceipt("cancelled:$retry", null))
        assertFalse(delivery.pending)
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

    @Test fun initialOnboardingPromptsOnceOnApi33AndNeverRepeatsAfterAllowDenyOrManualDisable() {
        // First connect on Android 13+ without permission -> request POST_NOTIFICATIONS.
        assertEquals(
            InitialNotificationOnboardingAction.REQUEST_PERMISSION,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 33,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = false,
            ),
        )
        assertTrue(
            NotificationPolicy.shouldPromptInitialNotificationOnboarding(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 33,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = false,
            ),
        )

        // After declining (alreadyOnboarded = true) -> never prompt again.
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = true,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 33,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = false,
            ),
        )
        assertFalse(
            NotificationPolicy.shouldPromptInitialNotificationOnboarding(
                hostAllowed = true,
                alreadyOnboarded = true,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 33,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = false,
            ),
        )

        // Already enabled -> never prompt or re-enable.
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = true,
                needsNetworkConfirmation = false,
                sdkInt = 34,
                runtimePermissionGranted = true,
                systemNotificationsEnabled = true,
            ),
        )

        // Manually disabled after onboarding -> never auto-re-enable even if permission is still granted.
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = true,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 34,
                runtimePermissionGranted = true,
                systemNotificationsEnabled = true,
            ),
        )

        // Already requested once via settings and denied -> do not re-prompt automatically.
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 34,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = false,
                permissionAlreadyRequested = true,
            ),
        )
    }

    @Test fun initialOnboardingAutoEnablesWhenAuthorizedAndRespectsSecurityGuards() {
        // Android 13+ with permission already granted and system switch enabled -> auto-enable once.
        assertEquals(
            InitialNotificationOnboardingAction.AUTO_ENABLE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 34,
                runtimePermissionGranted = true,
                systemNotificationsEnabled = true,
            ),
        )

        // Android 12 and below with system notifications enabled -> auto-enable once without runtime dialog.
        assertEquals(
            InitialNotificationOnboardingAction.AUTO_ENABLE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 32,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = true,
            ),
        )

        // Android 12 and below with system notifications disabled -> do nothing.
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 31,
                runtimePermissionGranted = true,
                systemNotificationsEnabled = false,
            ),
        )

        // Never bypass HTTP network confirmation or unsupported public HTTP hosts.
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = true,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = true,
                sdkInt = 32,
                runtimePermissionGranted = true,
                systemNotificationsEnabled = true,
            ),
        )
        assertEquals(
            InitialNotificationOnboardingAction.NONE,
            NotificationPolicy.initialNotificationOnboardingAction(
                hostAllowed = false,
                alreadyOnboarded = false,
                notificationsEnabled = false,
                needsNetworkConfirmation = false,
                sdkInt = 33,
                runtimePermissionGranted = false,
                systemNotificationsEnabled = false,
            ),
        )
    }
}
