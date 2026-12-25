import Foundation
import Testing
@testable import CodexHostCore

@Suite("Notifications & Live Activities")
struct NotificationAndLiveActivityTests {
    @Test func notificationPreferencesDefaultsAndCodable() throws {
        let defaults = MobileNotificationPreferences.default
        #expect(defaults.enabled == false)
        #expect(defaults.needsAttention == true)
        #expect(defaults.taskFinished == true)
        #expect(defaults.hideTitles == false)
        #expect(defaults.liveActivityEnabled == true)
        #expect(defaults.shouldUnregister == false)

        let custom = MobileNotificationPreferences(
            enabled: true,
            needsAttention: false,
            taskFinished: true,
            hideTitles: true,
            liveActivityEnabled: false
        )
        let encoded = try JSONEncoder().encode(custom)
        let decoded = try JSONDecoder().decode(MobileNotificationPreferences.self, from: encoded)
        #expect(decoded == custom)

        // Partial JSON falls back to defaults for omitted fields.
        let partial = Data(#"{"enabled":true}"#.utf8)
        let decodedPartial = try JSONDecoder().decode(MobileNotificationPreferences.self, from: partial)
        #expect(decodedPartial.enabled == true)
        #expect(decodedPartial.needsAttention == true)
        #expect(decodedPartial.taskFinished == true)
        #expect(decodedPartial.hideTitles == false)
        #expect(decodedPartial.liveActivityEnabled == true)

        let allOff = MobileNotificationPreferences(
            enabled: false,
            needsAttention: true,
            taskFinished: true,
            hideTitles: false,
            liveActivityEnabled: false
        )
        #expect(allOff.shouldUnregister == true)
    }

    @Test func deepLinkRoundTripAndValidation() throws {
        let link = NotificationDeepLink(
            hostId: "host-abc-123",
            sessionId: "sess_42",
            roomId: "room-9"
        )
        let url = try #require(link.buildURL())
        #expect(url.absoluteString == "codexhost://open?hostId=host-abc-123&sessionId=sess_42&roomId=room-9")

        let reparsed = try #require(NotificationDeepLink.parse(url: url))
        #expect(reparsed.hostId == "host-abc-123")
        #expect(reparsed.sessionId == "sess_42")
        #expect(reparsed.roomId == "room-9")

        // Percent-encoded characters survive round-trip.
        let encodedLink = NotificationDeepLink(
            hostId: "host/1",
            sessionId: "sess?a=1&b=2",
            roomId: ""
        )
        let encodedURL = try #require(encodedLink.buildURL())
        let decodedLink = try #require(NotificationDeepLink.parse(url: encodedURL))
        #expect(decodedLink.hostId == "host/1")
        #expect(decodedLink.sessionId == "sess?a=1&b=2")
        #expect(decodedLink.roomId == "")

        // Invalid scheme, host, path, empty payload, oversized or control-char values are rejected.
        #expect(NotificationDeepLink.parse(urlString: "https://app.chost.dev/open?hostId=h1") == nil)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://other?hostId=h1") == nil)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open/extra?hostId=h1") == nil)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open") == nil)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open?hostId=&sessionId=&roomId=") == nil)

        let oversized = String(repeating: "a", count: NotificationDeepLink.maxFieldLength + 1)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open?hostId=\(oversized)") == nil)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open?hostId=abc%0Adef") == nil)

        // Click event JSON omits empty fields.
        #expect(decodedLink.clickEventJSON() == #"{"sessionId":"sess?a=1&b=2"}"#)
        #expect(reparsed.clickEventJSON() == #"{"roomId":"room-9","sessionId":"sess_42"}"#)
    }

    @Test func apnsUserInfoParsingAndForegroundSuppression() throws {
        let userInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "Approval Needed", "body": "Run tests?"],
                "sound": "default",
                "badge": 1,
            ],
            "codexhost": [
                "kind": "approval",
                "hostId": "relay-host-1",
                "sessionId": "session-7",
                "roomId": "",
            ],
        ]

        let parsed = try #require(NotificationDeepLink.parse(apnsUserInfo: userInfo))
        #expect(parsed.kind == "approval")
        #expect(parsed.hostId == "relay-host-1")
        #expect(parsed.sessionId == "session-7")
        #expect(parsed.roomId == "")

        let activeUUID = UUID()
        // Same host + same session -> suppress in foreground.
        #expect(
            parsed.shouldSuppressInForeground(
                activeHostId: "relay-host-1",
                activeHostUUID: activeUUID,
                activeSessionId: "session-7",
                activeRoomId: ""
            ) == true
        )
        // Different session -> show banner.
        #expect(
            parsed.shouldSuppressInForeground(
                activeHostId: "relay-host-1",
                activeHostUUID: activeUUID,
                activeSessionId: "session-8",
                activeRoomId: ""
            ) == false
        )
        // Different host -> show banner.
        #expect(
            parsed.shouldSuppressInForeground(
                activeHostId: "relay-host-2",
                activeHostUUID: activeUUID,
                activeSessionId: "session-7",
                activeRoomId: ""
            ) == false
        )
        // Test notification without sessionId/roomId -> never suppressed.
        let testPush = try #require(
            NotificationDeepLink.parse(apnsUserInfo: [
                "codexhost": ["kind": "test", "hostId": "relay-host-1", "sessionId": "", "roomId": ""]
            ])
        )
        #expect(
            testPush.shouldSuppressInForeground(
                activeHostId: "relay-host-1",
                activeHostUUID: activeUUID,
                activeSessionId: "session-7",
                activeRoomId: ""
            ) == false
        )

        // Malformed userInfo rejected.
        #expect(NotificationDeepLink.parse(apnsUserInfo: ["aps": [:]]) == nil)
        #expect(NotificationDeepLink.parse(apnsUserInfo: ["codexhost": "not-a-dict"]) == nil)
        #expect(NotificationDeepLink.parse(apnsUserInfo: ["codexhost": [:]]) == nil)
    }

    @Test func liveActivitySnapshotContractAndRedaction() throws {
        // Matches backend APNs content-state JSON contract 1:1.
        let json = """
        {
          "phase": "needs_you",
          "title": "Refactor billing webhook",
          "subtitle": "Waiting for approval",
          "runningCount": 2,
          "pendingCount": 1,
          "sessionId": "sess-123",
          "roomId": "",
          "updatedAt": 1735000000
        }
        """
        let snapshot = try JSONDecoder().decode(LiveActivitySnapshot.self, from: Data(json.utf8))
        #expect(snapshot.phase == "needs_you")
        #expect(snapshot.parsedPhase == .needsYou)
        #expect(snapshot.title == "Refactor billing webhook")
        #expect(snapshot.subtitle == "Waiting for approval")
        #expect(snapshot.runningCount == 2)
        #expect(snapshot.pendingCount == 1)
        #expect(snapshot.sessionId == "sess-123")
        #expect(snapshot.roomId == "")
        #expect(snapshot.updatedAt == 1_735_000_000)

        let redacted = snapshot.sanitized(hideTitles: true, fallbackHostName: "Work Mac")
        #expect(!redacted.title.contains("billing"))
        #expect(!redacted.subtitle.contains("billing"))
        #expect(redacted.title == "Needs Your Attention")
        #expect(redacted.phase == "needs_you")

        let running = LiveActivitySnapshot(
            phase: "running",
            title: "Build",
            subtitle: "Compiling",
            runningCount: 1,
            pendingCount: 0,
            sessionId: "s1",
            roomId: "",
            updatedAt: 1_735_000_999
        )
        // needs_you takes priority over newer running snapshot.
        #expect(LiveActivitySnapshot.preferred(running, snapshot) == snapshot)
    }

    @Test func apnsRegistrationPayloadRegisterAndUnregister() throws {
        let prefs = MobileNotificationPreferences(
            enabled: true,
            needsAttention: true,
            taskFinished: true,
            hideTitles: false,
            liveActivityEnabled: true
        )
        let registerPayload = ApnsRegistrationPayload.build(
            deviceId: "device-uuid-1",
            alertToken: "AABBCCDD",
            pushToStartToken: "11223344",
            activityToken: "55667788",
            environment: .production,
            preferences: prefs
        )
        #expect(registerPayload.action == .register)
        #expect(registerPayload.alertToken == "aabbccdd")
        #expect(registerPayload.pushToStartToken == "11223344")
        #expect(registerPayload.activityToken == "55667788")
        #expect(registerPayload.environment == .production)
        #expect(registerPayload.gatewayUrl == "https://push.chost.dev/v2/push/apns")

        let jsonString = try #require(registerPayload.toJSONString())
        let jsonObject = try #require(
            JSONSerialization.jsonObject(with: Data(jsonString.utf8)) as? [String: Any]
        )
        #expect(jsonObject["action"] as? String == "register")
        #expect(jsonObject["deviceId"] as? String == "device-uuid-1")
        #expect(jsonObject["alertToken"] as? String == "aabbccdd")
        #expect(jsonObject["pushToStartToken"] as? String == "11223344")
        #expect(jsonObject["activityToken"] as? String == "55667788")
        #expect(jsonObject["environment"] as? String == "production")
        #expect(jsonObject["gatewayUrl"] as? String == "https://push.chost.dev/v2/push/apns")

        // Clearing activityToken preserves explicit empty string in JSON.
        let clearedActivity = ApnsRegistrationPayload.build(
            deviceId: "device-uuid-1",
            alertToken: "aabb",
            pushToStartToken: "ccdd",
            activityToken: "",
            environment: .sandbox,
            preferences: prefs
        )
        let clearedJSON = try #require(clearedActivity.toJSONString())
        #expect(clearedJSON.contains(#""activityToken":"""#))

        // Turning off both notifications and Live Activities emits unregister payload.
        let disabledPrefs = MobileNotificationPreferences(
            enabled: false,
            needsAttention: true,
            taskFinished: true,
            hideTitles: false,
            liveActivityEnabled: false
        )
        let unregisterPayload = ApnsRegistrationPayload.build(
            deviceId: "device-uuid-1",
            alertToken: "aabb",
            pushToStartToken: "ccdd",
            activityToken: "eeff",
            environment: .production,
            preferences: disabledPrefs
        )
        #expect(unregisterPayload.action == .unregister)
        #expect(unregisterPayload.alertToken == nil)
        #expect(unregisterPayload.preferences == nil)
        let unregisterJSON = try #require(unregisterPayload.toJSONString())
        #expect(unregisterJSON == #"{"action":"unregister","deviceId":"device-uuid-1"}"#)
    }

    @Test func hostProfileMatchingAndTokenFormatting() throws {
        let hex = ApnsTokenFormatting.hexString(from: Data([0x0a, 0xff, 0x10]))
        #expect(hex == "0aff10")
        #expect(ApnsTokenFormatting.normalizeHexToken("not-hex") == nil)
        #expect(ApnsTokenFormatting.normalizeHexToken("abc") == nil)

        let directHost = HostProfile(
            id: UUID(),
            name: "Direct Mac",
            origin: "http://192.168.1.5:3210"
        )
        let relayHost = HostProfile(
            id: UUID(),
            name: "Relay Mac",
            origin: "https://app.chost.dev",
            relayV2: RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: "relay-host-xyz")
        )

        #expect(HostProfile.findMatch(hostId: "relay-host-xyz", in: [directHost, relayHost]) == relayHost)
        #expect(HostProfile.findMatch(hostId: directHost.id.uuidString.lowercased(), in: [directHost, relayHost]) == directHost)
        #expect(HostProfile.findMatch(hostId: "unknown", in: [directHost, relayHost]) == nil)
    }

    @Test func deepLinkTargetHostResolutionDoesNotFallbackForUnknownHostId() {
        let hostA = HostProfile(
            id: UUID(),
            name: "Mac A",
            origin: "https://app.chost.dev",
            relayV2: RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: "relay-a")
        )
        let hostB = HostProfile(
            id: UUID(),
            name: "Mac B",
            origin: "https://app.chost.dev",
            relayV2: RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: "relay-b")
        )

        // Explicit unknown hostId stops routing even when another host is active or is the only saved host.
        let staleLink = NotificationDeepLink(hostId: "relay-deleted-a", sessionId: "sess-a", roomId: "")
        #expect(staleLink.resolveTargetHostID(in: [hostB], activeHostID: hostB.id) == nil)
        #expect(staleLink.resolveTargetHostID(in: [hostB], activeHostID: nil) == nil)

        // Explicit known hostId routes to the matching host.
        let knownLink = NotificationDeepLink(hostId: "relay-a", sessionId: "sess-a", roomId: "")
        #expect(knownLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: hostB.id) == hostA.id)

        // Empty hostId falls back to active host, or the only remaining host, otherwise stops.
        let hostlessLink = NotificationDeepLink(hostId: "", sessionId: "sess-1", roomId: "")
        #expect(hostlessLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: hostB.id) == hostB.id)
        #expect(hostlessLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: UUID()) == nil)
        #expect(hostlessLink.resolveTargetHostID(in: [hostB], activeHostID: nil) == hostB.id)
        #expect(hostlessLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: nil) == nil)
    }

    @Test func runningStartedAtRemainsStableWithinSameRunningPhase() {
        let initial = LiveActivitySnapshot.resolveRunningStartedAt(
            previousHostId: nil,
            previousPhase: nil,
            previousSessionId: nil,
            previousRoomId: nil,
            previousRunningStartedAt: nil,
            hostId: "host-a",
            phase: .running,
            sessionId: "sess-1",
            roomId: "",
            now: 1_735_000_100
        )
        #expect(initial == 1_735_000_100)

        // Same host/phase/session/room preserves start time across content/subtitle updates.
        let unchanged = LiveActivitySnapshot.resolveRunningStartedAt(
            previousHostId: "host-a",
            previousPhase: .running,
            previousSessionId: "sess-1",
            previousRoomId: "",
            previousRunningStartedAt: initial,
            hostId: "host-a",
            phase: .running,
            sessionId: "sess-1",
            roomId: "",
            now: 1_735_000_250
        )
        #expect(unchanged == 1_735_000_100)

        // Switching session resets start time.
        let newSession = LiveActivitySnapshot.resolveRunningStartedAt(
            previousHostId: "host-a",
            previousPhase: .running,
            previousSessionId: "sess-1",
            previousRoomId: "",
            previousRunningStartedAt: initial,
            hostId: "host-a",
            phase: .running,
            sessionId: "sess-2",
            roomId: "",
            now: 1_735_000_300
        )
        #expect(newSession == 1_735_000_300)

        // Re-entering running after needs_you resets start time.
        let resumed = LiveActivitySnapshot.resolveRunningStartedAt(
            previousHostId: "host-a",
            previousPhase: .needsYou,
            previousSessionId: "sess-1",
            previousRoomId: "",
            previousRunningStartedAt: nil,
            hostId: "host-a",
            phase: .running,
            sessionId: "sess-1",
            roomId: "",
            now: 1_735_000_400
        )
        #expect(resumed == 1_735_000_400)

        // Non-running phase has no timer start time.
        let waiting = LiveActivitySnapshot.resolveRunningStartedAt(
            previousHostId: "host-a",
            previousPhase: .running,
            previousSessionId: "sess-1",
            previousRoomId: "",
            previousRunningStartedAt: initial,
            hostId: "host-a",
            phase: .needsYou,
            sessionId: "sess-1",
            roomId: "",
            now: 1_735_000_500
        )
        #expect(waiting == nil)
    }

    @Test func notificationOnboardingPolicyPromptsAtMostOnce() {
        #expect(
            NotificationOnboardingPolicy.actionOnFirstSessionOpen(
                hasPromptedBefore: false,
                preferencesEnabled: false,
                systemAuthorized: nil
            ) == .requestSystemPermission
        )
        #expect(
            NotificationOnboardingPolicy.actionOnFirstSessionOpen(
                hasPromptedBefore: false,
                preferencesEnabled: false,
                systemAuthorized: true
            ) == .autoEnableWithoutPrompt
        )
        #expect(
            NotificationOnboardingPolicy.actionOnFirstSessionOpen(
                hasPromptedBefore: false,
                preferencesEnabled: false,
                systemAuthorized: false
            ) == .doNothing
        )
        #expect(
            NotificationOnboardingPolicy.actionOnFirstSessionOpen(
                hasPromptedBefore: true,
                preferencesEnabled: false,
                systemAuthorized: nil
            ) == .doNothing
        )
        #expect(
            NotificationOnboardingPolicy.actionOnFirstSessionOpen(
                hasPromptedBefore: false,
                preferencesEnabled: true,
                systemAuthorized: nil
            ) == .doNothing
        )
    }

    @Test func nativeBridgeScriptIncludesMobileNotificationsContract() {
        let origin = Origin.parse("https://app.chost.dev")!
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Work Mac",
            allowedOrigins: [origin],
            initialNotificationRegistrationJSON: #"{"action":"unregister","deviceId":"dev-1"}"#
        )
        #expect(NativeBridgeScript.notificationsMessageHandlerName == "codexhostNotifications")
        #expect(script.contains("__codexhostMobileNotifications"))
        #expect(script.contains("codexhostNotifications"))
        #expect(script.contains("openSettings"))
        #expect(script.contains("onRegistrationChange"))
        #expect(script.contains("onTestRequest"))
        #expect(script.contains("reportTestResult"))
        #expect(script.contains("reportRegistrationSync"))
        #expect(script.contains("onNotificationClick"))
        #expect(script.contains("updateForegroundState"))
        #expect(script.contains("__codexhostDispatchNotificationEvent"))
        // Existing bridges remain intact.
        #expect(script.contains("__codexhostMobileHostSwitcher"))
        #expect(script.contains("__codexhostMobileHaptics"))

        let dispatchReg = NativeBridgeScript.makeNotificationRegistrationDispatchScript(
            payloadJSON: #"{"action":"unregister","deviceId":"dev-1"}"#
        )
        #expect(dispatchReg.contains("__codexhostDispatchNotificationEvent"))
        #expect(dispatchReg.contains(#"type:"registration""#))
        #expect(dispatchReg.contains("return true;"))

        let dispatchTest = NativeBridgeScript.makeNotificationTestRequestDispatchScript(deviceId: "dev-1")
        #expect(dispatchTest.contains(#"type:"testRequest""#))
        #expect(dispatchTest.contains(#""dev-1""#))

        let dispatchClick = NativeBridgeScript.makeNotificationClickDispatchScript(
            payloadJSON: #"{"sessionId":"s1"}"#
        )
        #expect(dispatchClick.contains(#"type:"notificationClick""#))
    }
}
