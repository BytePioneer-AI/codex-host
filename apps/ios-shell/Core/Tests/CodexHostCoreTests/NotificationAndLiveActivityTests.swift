import CryptoKit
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
        #expect(reparsed.hostProfileId == "")
        #expect(reparsed.sessionId == "sess_42")
        #expect(reparsed.roomId == "room-9")

        // Optional hostProfileId survives URL round-trip while legacy URLs without it remain valid.
        let profileUUID = UUID()
        let profiledLink = NotificationDeepLink(
            hostId: "host-abc-123",
            hostProfileId: profileUUID.uuidString,
            sessionId: "sess_42",
            roomId: "room-9"
        )
        let profiledURL = try #require(profiledLink.buildURL())
        #expect(
            profiledURL.absoluteString
                == "codexhost://open?hostId=host-abc-123&sessionId=sess_42&roomId=room-9&hostProfileId=\(profileUUID.uuidString)"
        )
        let reparsedProfiled = try #require(NotificationDeepLink.parse(url: profiledURL))
        #expect(reparsedProfiled.hostId == "host-abc-123")
        #expect(reparsedProfiled.hostProfileId == profileUUID.uuidString)
        #expect(reparsedProfiled.sessionId == "sess_42")
        #expect(reparsedProfiled.roomId == "room-9")

        // Oversized or control-character hostProfileId is rejected.
        let oversizedProfile = String(repeating: "p", count: NotificationDeepLink.maxFieldLength + 1)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open?hostId=h1&hostProfileId=\(oversizedProfile)") == nil)
        #expect(NotificationDeepLink.parse(urlString: "codexhost://open?hostId=h1&hostProfileId=abc%0Adef") == nil)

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
                "alert": ["title": "Approval Needed", "subtitle": "Studio Mac", "body": "Run tests?"],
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
        #expect(parsed.hostName == "Studio Mac")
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

        // Empty hostId is never suppressed in foreground (fail-closed).
        let hostlessForeground = NotificationDeepLink(hostId: "", sessionId: "session-7", roomId: "")
        #expect(
            hostlessForeground.shouldSuppressInForeground(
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
            origin: "http://192.168.1.5:3210",
            serverHostId: "direct-server-id-42"
        )
        let relayHost = HostProfile(
            id: UUID(),
            name: "Relay Mac",
            origin: "https://app.chost.dev",
            relayV2: RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: "relay-host-xyz")
        )

        #expect(directHost.notificationHostId == "direct-server-id-42")
        #expect(relayHost.notificationHostId == "relay-host-xyz")
        #expect(HostProfile.findMatch(hostId: "relay-host-xyz", in: [directHost, relayHost]) == relayHost)
        #expect(HostProfile.findMatch(hostId: "direct-server-id-42", in: [directHost, relayHost]) == directHost)
        #expect(HostProfile.findMatch(hostId: directHost.id.uuidString.lowercased(), in: [directHost, relayHost]) == directHost)
        #expect(HostProfile.findMatch(hostId: "unknown", in: [directHost, relayHost]) == nil)

        // Legacy Keychain JSON without serverHostId decodes cleanly with serverHostId == nil.
        let legacyJSON = Data(#"{"id":"11111111-2222-3333-4444-555555555555","name":"Legacy Mac","origin":"http://192.168.1.10:3210"}"#.utf8)
        let decodedLegacy = try JSONDecoder().decode(HostProfile.self, from: legacyJSON)
        #expect(decodedLegacy.serverHostId == nil)
        #expect(decodedLegacy.notificationHostId == "11111111-2222-3333-4444-555555555555")
    }

    @Test func deepLinkTargetHostResolutionIsStrictlyFailClosed() {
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
        let directHost = HostProfile(
            id: UUID(),
            name: "LAN Mac",
            origin: "http://192.168.1.8:3210",
            serverHostId: "lan-server-99"
        )

        // Explicit unknown hostId stops routing even when another host is active or is the only saved host.
        let staleLink = NotificationDeepLink(hostId: "relay-deleted-a", sessionId: "sess-a", roomId: "")
        #expect(staleLink.resolveTargetHostID(in: [hostB], activeHostID: hostB.id) == nil)
        #expect(staleLink.resolveTargetHostID(in: [hostB], activeHostID: nil) == nil)

        // Explicit known hostId routes to the matching Relay or direct host.
        let knownLink = NotificationDeepLink(hostId: "relay-a", sessionId: "sess-a", roomId: "")
        #expect(knownLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: hostB.id) == hostA.id)

        let directLink = NotificationDeepLink(hostId: "lan-server-99", sessionId: "sess-lan", roomId: "")
        #expect(directLink.resolveTargetHostID(in: [hostB, directHost], activeHostID: hostB.id) == directHost.id)

        // Empty hostId is strictly fail-closed: never falls back to activeHostID or single remaining host.
        let hostlessLink = NotificationDeepLink(hostId: "", sessionId: "sess-1", roomId: "")
        #expect(hostlessLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: hostB.id) == nil)
        #expect(hostlessLink.resolveTargetHostID(in: [hostB], activeHostID: hostB.id) == nil)
        #expect(hostlessLink.resolveTargetHostID(in: [hostB], activeHostID: nil) == nil)
        #expect(hostlessLink.resolveTargetHostID(in: [hostA, hostB], activeHostID: nil) == nil)

        // Empty hostId with hostProfileId still fails closed.
        let hostlessWithProfile = NotificationDeepLink(
            hostId: "",
            hostProfileId: directHost.id.uuidString,
            sessionId: "sess-1",
            roomId: ""
        )
        #expect(hostlessWithProfile.resolveTargetHostID(in: [directHost], activeHostID: directHost.id) == nil)
    }

    @Test func deepLinkPreservesLanProfileWhenLanAndRelayShareHostId() {
        let sharedHostId = "shared-mac-host-id"
        let relayProfile = HostProfile(
            id: UUID(),
            name: "Mac (Relay)",
            origin: "https://app.chost.dev",
            lastOpenedAt: Date(timeIntervalSince1970: 1_000),
            relayV2: RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: sharedHostId)
        )
        let lanProfile = HostProfile(
            id: UUID(),
            name: "Mac (LAN)",
            origin: "http://192.168.1.8:3210",
            lastOpenedAt: Date(timeIntervalSince1970: 2_000),
            serverHostId: sharedHostId
        )
        let otherHost = HostProfile(
            id: UUID(),
            name: "Other Mac",
            origin: "https://app.chost.dev",
            lastOpenedAt: Date(timeIntervalSince1970: 3_000),
            relayV2: RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: "other-host-id")
        )
        let hosts = [relayProfile, lanProfile, otherHost]

        // Warm resume without hostProfileId (e.g., APNs alert or push-to-start Live Activity):
        // stays on whichever matching profile is currently active.
        let hostOnlyLink = NotificationDeepLink(hostId: sharedHostId, sessionId: "sess-1", roomId: "")
        #expect(hostOnlyLink.resolveTargetHostID(in: hosts, activeHostID: lanProfile.id) == lanProfile.id)
        #expect(hostOnlyLink.resolveTargetHostID(in: hosts, activeHostID: relayProfile.id) == relayProfile.id)

        // Cold start without hostProfileId selects the most recently opened matching profile
        // regardless of array order, and falls back to Relay when timestamps are equal/absent.
        #expect(hostOnlyLink.resolveTargetHostID(in: hosts, activeHostID: nil) == lanProfile.id)
        let relayNewer = HostProfile(
            id: relayProfile.id,
            name: relayProfile.name,
            origin: relayProfile.origin,
            lastOpenedAt: Date(timeIntervalSince1970: 4_000),
            relayV2: relayProfile.relayV2
        )
        #expect(hostOnlyLink.resolveTargetHostID(in: [lanProfile, relayNewer], activeHostID: nil) == relayNewer.id)

        let relayNeverOpened = HostProfile(
            id: relayProfile.id,
            name: relayProfile.name,
            origin: relayProfile.origin,
            relayV2: relayProfile.relayV2
        )
        let lanNeverOpened = HostProfile(
            id: lanProfile.id,
            name: lanProfile.name,
            origin: lanProfile.origin,
            serverHostId: sharedHostId
        )
        #expect(hostOnlyLink.resolveTargetHostID(in: [lanNeverOpened, relayNeverOpened], activeHostID: nil) == relayNeverOpened.id)

        // Explicit hostProfileId from a locally started Live Activity restores LAN on cold start
        // even if Relay has a newer lastOpenedAt.
        let lanProfiledLink = NotificationDeepLink(
            hostId: sharedHostId,
            hostProfileId: lanProfile.id.uuidString,
            sessionId: "sess-1",
            roomId: ""
        )
        #expect(lanProfiledLink.resolveTargetHostID(in: [relayNewer, lanProfile], activeHostID: nil) == lanProfile.id)

        // Deleted explicit hostProfileId falls back cleanly to another profile for the same hostId.
        #expect(lanProfiledLink.resolveTargetHostID(in: [relayProfile, otherHost], activeHostID: nil) == relayProfile.id)

        // Cross-host hostProfileId mismatch cannot hijack routing onto another computer.
        let crossHostTampered = NotificationDeepLink(
            hostId: "other-host-id",
            hostProfileId: lanProfile.id.uuidString,
            sessionId: "sess-2",
            roomId: ""
        )
        #expect(crossHostTampered.resolveTargetHostID(in: hosts, activeHostID: lanProfile.id) == otherHost.id)

        let unknownHostWithLocalProfile = NotificationDeepLink(
            hostId: "unknown-host-id",
            hostProfileId: lanProfile.id.uuidString,
            sessionId: "sess-3",
            roomId: ""
        )
        #expect(unknownHostWithLocalProfile.resolveTargetHostID(in: hosts, activeHostID: lanProfile.id) == nil)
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

    @Test func relayV2OneShotUnregisterCompletesE2eeHandshakeAndSendsRpc() async throws {
        let hostId = "hostaaaaaaaaaaaaaaaaaaaaaa"
        let accessKey = "super-secret-relay-access-key-0123456789"
        let deviceId = "iphone-test-device-1"

        final class MockRelayServerConnection: RelayV2OneShotConnection, @unchecked Sendable {
            private let lock = NSLock()
            private let hostId: String
            private let psk: String
            private let failAuth: Bool
            private var incomingQueue: [URLSessionWebSocketTask.Message] = [
                .string(#"{"type":"paired"}"#)
            ]
            private var hostKeys: (keyH2C: SymmetricKey, keyC2H: SymmetricKey)?
            private var expectedClientSeq: UInt64 = 1
            private(set) var receivedReqHead: [String: Any]?
            private(set) var receivedReqBody: [String: Any]?
            private(set) var closed = false

            init(hostId: String, psk: String, failAuth: Bool = false) {
                self.hostId = hostId
                self.psk = psk
                self.failAuth = failAuth
            }

            func receive() async throws -> URLSessionWebSocketTask.Message {
                try lock.withLock {
                    guard !incomingQueue.isEmpty else {
                        throw RelayV2OneShotError.transportFailed("queue_empty")
                    }
                    return incomingQueue.removeFirst()
                }
            }

            func send(_ message: URLSessionWebSocketTask.Message) async throws {
                guard case .data(let raw) = message else { return }
                try lock.withLock {
                    let packetType = raw[raw.startIndex]
                if packetType == RelayV2OneShotE2eeCodec.packetClientHello {
                    let clientPub = raw.subdata(in: 1..<66)
                    let clientNonce = raw.subdata(in: 66..<82)
                    let clientProof = raw.subdata(in: 82..<114)
                    let pskData = Data(psk.utf8)
                    let expected = RelayV2OneShotE2eeCodec.computeClientProof(
                        psk: pskData,
                        hostId: hostId,
                        clientPub: clientPub,
                        clientNonce: clientNonce
                    )
                    #expect(clientProof == expected)

                    let serverPrivate = P256.KeyAgreement.PrivateKey()
                    let serverPub = serverPrivate.publicKey.x963Representation
                    let serverNonce = RelayV2OneShotE2eeCodec.randomNonce()
                    var serverProof = RelayV2OneShotE2eeCodec.computeServerProof(
                        psk: pskData,
                        hostId: hostId,
                        clientPub: clientPub,
                        serverPub: serverPub,
                        clientNonce: clientNonce,
                        serverNonce: serverNonce
                    )
                    if failAuth {
                        serverProof[0] ^= 0xff
                    }

                    let clientPubKey = try P256.KeyAgreement.PublicKey(x963Representation: clientPub)
                    let shared = try serverPrivate.sharedSecretFromKeyAgreement(with: clientPubKey)
                    var ikm = shared.withUnsafeBytes { Data($0) }
                    ikm.append(pskData)
                    var salt = Data()
                    salt.append(clientNonce)
                    salt.append(serverNonce)
                    let okm = HKDF<SHA256>.deriveKey(
                        inputKeyMaterial: SymmetricKey(data: ikm),
                        salt: salt,
                        info: Data("ch-v2-session|\(hostId)".utf8),
                        outputByteCount: 96
                    ).withUnsafeBytes { Data($0) }
                    let keyC2H = SymmetricKey(data: okm.subdata(in: 0..<32))
                    let keyH2C = SymmetricKey(data: okm.subdata(in: 32..<64))
                    hostKeys = (keyH2C: keyH2C, keyC2H: keyC2H)

                    let seq0 = RelayV2OneShotE2eeCodec.encodeUInt64BE(0)
                    var nonce0 = Data(repeating: 0, count: 4)
                    nonce0.append(seq0)
                    let sealedMeta = try AES.GCM.seal(
                        Data(#"{"appVersion":"1.0.0"}"#.utf8),
                        using: keyH2C,
                        nonce: try AES.GCM.Nonce(data: nonce0),
                        authenticating: seq0
                    )
                    var encryptedMeta = Data(sealedMeta.ciphertext)
                    encryptedMeta.append(sealedMeta.tag)

                    var serverHello = Data()
                    serverHello.append(RelayV2OneShotE2eeCodec.packetServerHello)
                    serverHello.append(serverPub)
                    serverHello.append(serverNonce)
                    serverHello.append(serverProof)
                    serverHello.append(UInt8((encryptedMeta.count >> 8) & 0xff))
                    serverHello.append(UInt8(encryptedMeta.count & 0xff))
                    serverHello.append(encryptedMeta)
                    incomingQueue.append(.data(serverHello))
                    return
                }

                if packetType == RelayV2OneShotE2eeCodec.packetEncryptedMux, let keys = hostKeys {
                    let frame = try RelayV2OneShotE2eeCodec.decryptMuxFrame(
                        key: keys.keyC2H,
                        expectedSeq: expectedClientSeq,
                        encryptedFrame: raw
                    )
                    expectedClientSeq += 1
                    if frame.type == RelayV2OneShotE2eeCodec.muxHttpReqHead {
                        receivedReqHead = try JSONSerialization.jsonObject(with: frame.payload) as? [String: Any]
                    } else if frame.type == RelayV2OneShotE2eeCodec.muxHttpReqBody {
                        receivedReqBody = try JSONSerialization.jsonObject(with: frame.payload) as? [String: Any]
                    } else if frame.type == RelayV2OneShotE2eeCodec.muxHttpReqEnd {
                        let resHead = try RelayV2OneShotE2eeCodec.encryptMuxFrame(
                            key: keys.keyH2C,
                            seq: 1,
                            frame: RelayV2OneShotMuxFrame(
                                type: RelayV2OneShotE2eeCodec.muxHttpResHead,
                                streamId: frame.streamId,
                                payload: Data(#"{"status":200,"headers":{}}"#.utf8)
                            )
                        )
                        let resEnd = try RelayV2OneShotE2eeCodec.encryptMuxFrame(
                            key: keys.keyH2C,
                            seq: 2,
                            frame: RelayV2OneShotMuxFrame(
                                type: RelayV2OneShotE2eeCodec.muxHttpResEnd,
                                streamId: frame.streamId,
                                payload: Data()
                            )
                        )
                        incomingQueue.append(.data(resHead))
                        incomingQueue.append(.data(resEnd))
                    }
                }
                }
            }

            func close() {
                lock.withLock {
                    closed = true
                }
            }
        }

        final class MockTransport: RelayV2OneShotWebSocketTransport, @unchecked Sendable {
            let connection: MockRelayServerConnection
            init(connection: MockRelayServerConnection) {
                self.connection = connection
            }
            func connect(
                wsURL: URL,
                relayOrigin: Origin?,
                relayPin: String?,
                timeoutSeconds: TimeInterval
            ) async throws -> any RelayV2OneShotConnection {
                connection
            }
        }

        let profile = RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: hostId)

        // 1. Happy path completes 1-RTT E2EE handshake, sends apnsUnregister RPC, and closes socket.
        let okConn = MockRelayServerConnection(hostId: hostId, psk: accessKey)
        let ok = await RelayV2OneShotHttpClient.unregisterApns(
            relayV2: profile,
            accessKey: accessKey,
            deviceId: deviceId,
            transport: MockTransport(connection: okConn)
        )
        #expect(ok == true)
        #expect(okConn.closed == true)
        #expect(okConn.receivedReqHead?["method"] as? String == "POST")
        #expect(okConn.receivedReqHead?["path"] as? String == "/api/codexhost/apnsUnregister")
        #expect(okConn.receivedReqBody?["method"] as? String == "codexhost/apnsUnregister")
        let payload = try #require(okConn.receivedReqBody?["payload"] as? [String: Any])
        let args = try #require(payload["args"] as? [String: Any])
        #expect(args["deviceId"] as? String == deviceId)

        // 2. Tampered server proof fails cleanly and closes socket without throwing.
        let badConn = MockRelayServerConnection(hostId: hostId, psk: accessKey, failAuth: true)
        let badOk = await RelayV2OneShotHttpClient.unregisterApns(
            relayV2: profile,
            accessKey: accessKey,
            deviceId: deviceId,
            transport: MockTransport(connection: badConn)
        )
        #expect(badOk == false)
        #expect(badConn.closed == true)
    }
}
