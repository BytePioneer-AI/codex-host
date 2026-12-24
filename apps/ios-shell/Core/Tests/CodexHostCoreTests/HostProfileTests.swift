import Foundation
import Testing
@testable import CodexHostCore

@Suite("HostProfile")
struct HostProfileTests {
    @Test func hostProfileCodableExcludesSecretsAndMatchesPairingLinks() throws {
        let link = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=aaaaaaaaaaaaaaaaaaaaaaaaaa&key=super_secret&name=MacBook"
            )
        )
        let profile = HostProfile(
            name: link.defaultDisplayName,
            origin: link.origin.address,
            lastOpenedAt: Date(timeIntervalSince1970: 1_700_000_000),
            relayV2: link.relayV2
        )

        let encoded = try JSONEncoder().encode(profile)
        let jsonString = try #require(String(data: encoded, encoding: .utf8))
        #expect(!jsonString.contains("super_secret"))

        let decoded = try JSONDecoder().decode(HostProfile.self, from: encoded)
        #expect(decoded == profile)
        #expect(decoded.matches(link))
        #expect(decoded.displayAddress == "app.chost.dev · aaaaaaaa…")

        let directLink = try #require(PairingLinkParser.parse("http://192.168.1.5:4400/#token=lansecret"))
        #expect(!decoded.matches(directLink))
    }

    @Test func officialHostMatchesAcrossRelayNodesWhileSelfHostedAndPinnedStayIsolated() throws {
        let hostA = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        let hostB = "bbbbbbbbbbbbbbbbbbbbbbbbbb"
        let pin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"

        let linkWs = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(hostA)&key=secret1"
            )
        )
        let linkHk = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fhk-1.n.chost.dev&host=\(hostA)&key=secret2"
            )
        )
        let linkOtherHost = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fhk-1.n.chost.dev&host=\(hostB)&key=secret3"
            )
        )
        let linkSelfHosted = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Frelay.example.com&host=\(hostA)&key=secret4"
            )
        )
        let linkPinned = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(hostA)&key=secret5&pin=\(pin)"
            )
        )

        let officialProfile = HostProfile(
            name: "Studio Mac",
            origin: linkWs.origin.address,
            relayV2: linkWs.relayV2
        )
        #expect(officialProfile.matches(linkHk))
        #expect(!officialProfile.matches(linkOtherHost))
        #expect(!officialProfile.matches(linkSelfHosted))
        #expect(!officialProfile.matches(linkPinned))

        let pinnedProfile = HostProfile(
            name: "Pinned Host",
            origin: linkPinned.origin.address,
            relayV2: linkPinned.relayV2
        )
        let rotatedPin = "1111111111111111111111111111111111111111111"
        let linkRotatedPin = try #require(
            PairingLinkParser.parse(
                "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(hostA)&key=secret5&pin=\(rotatedPin)"
            )
        )
        #expect(pinnedProfile.matches(linkRotatedPin))
        #expect(pinnedProfile.updating(with: linkRotatedPin).relayV2?.pin == rotatedPin)
        #expect(!pinnedProfile.matches(linkWs))

        let hkProfile = HostProfile(
            name: "HK",
            origin: linkHk.origin.address,
            relayV2: linkHk.relayV2
        )
        #expect(hkProfile.displayAddress == "app.chost.dev · aaaaaaaa…")

        let selfHostedProfile = HostProfile(
            name: "Self Hosted",
            origin: linkSelfHosted.origin.address,
            relayV2: linkSelfHosted.relayV2
        )
        #expect(!selfHostedProfile.matches(linkWs))
        #expect(selfHostedProfile.displayAddress == "relay.example.com · aaaaaaaa…")

        // P0-5: Same-key official duplicates merge losslessly; distinct-key duplicates are NEVER dropped.
        let olderOfficial = HostProfile(
            id: UUID(),
            name: "Custom Studio",
            origin: linkWs.origin.address,
            lastOpenedAt: Date(timeIntervalSince1970: 1_000),
            relayV2: linkWs.relayV2
        )
        let newerOfficialDefaultName = HostProfile(
            id: UUID(),
            name: "app.chost.dev · aaaaaa",
            origin: linkHk.origin.address,
            lastOpenedAt: Date(timeIntervalSince1970: 2_000),
            relayV2: linkHk.relayV2
        )
        let sameKeyTokens: [UUID: String] = [
            olderOfficial.id: "same-secret",
            newerOfficialDefaultName.id: "same-secret",
            selfHostedProfile.id: "self-secret",
        ]
        let dedupedSameKey = HostProfile.deduplicateOfficialProfiles([
            olderOfficial,
            newerOfficialDefaultName,
            selfHostedProfile,
        ]) { id in sameKeyTokens[id] }
        #expect(dedupedSameKey.profiles.count == 2)
        #expect(dedupedSameKey.removedIds == [olderOfficial.id])
        #expect(dedupedSameKey.profiles[0].id == newerOfficialDefaultName.id)
        #expect(dedupedSameKey.profiles[0].name == "Custom Studio")
        #expect(dedupedSameKey.profiles[0].relayV2?.relayUrl == "https://hk-1.n.chost.dev")

        let distinctKeyTokens: [UUID: String] = [
            olderOfficial.id: "secret-old",
            newerOfficialDefaultName.id: "secret-new",
            selfHostedProfile.id: "self-secret",
        ]
        let dedupedDistinct = HostProfile.deduplicateOfficialProfiles([
            olderOfficial,
            newerOfficialDefaultName,
            selfHostedProfile,
        ]) { id in distinctKeyTokens[id] }
        #expect(dedupedDistinct.profiles.count == 3)
        #expect(dedupedDistinct.removedIds.isEmpty)

        // UI display folding collapses distinct-key official entries into one card without removing them.
        let folded = HostProfile.foldOfficialProfilesForDisplay([
            olderOfficial,
            newerOfficialDefaultName,
            selfHostedProfile,
        ]) { id in distinctKeyTokens[id] }
        #expect(folded.count == 2)
        #expect(folded[0].id == newerOfficialDefaultName.id)
        #expect(folded[0].name == "Custom Studio")

        // P1-9: Deleting a folded official card targets the entire official group while isolating self-hosted.
        let groupIds = Set(
            HostProfile.idsMatchingLogicalIdentity(
                in: [olderOfficial, newerOfficialDefaultName, selfHostedProfile],
                targetId: newerOfficialDefaultName.id
            )
        )
        #expect(groupIds == Set([olderOfficial.id, newerOfficialDefaultName.id]))
        #expect(
            HostProfile.idsMatchingLogicalIdentity(
                in: [olderOfficial, newerOfficialDefaultName, selfHostedProfile],
                targetId: selfHostedProfile.id
            ) == [selfHostedProfile.id]
        )

        // P0-C: Multiple self-hosted profiles sharing (origin, relayUrl, hostId) with distinct keys
        // remain isolated per profile ID so deleting one never removes a preserved backup key.
        let selfHostedRotated = HostProfile(
            id: UUID(),
            name: "Self Hosted Rotated",
            origin: linkSelfHosted.origin.address,
            lastOpenedAt: Date(timeIntervalSince1970: 3_000),
            relayV2: linkSelfHosted.relayV2
        )
        #expect(
            HostProfile.idsMatchingLogicalIdentity(
                in: [selfHostedProfile, selfHostedRotated],
                targetId: selfHostedRotated.id
            ) == [selfHostedRotated.id]
        )
        #expect(
            HostProfile.idsMatchingLogicalIdentity(
                in: [selfHostedProfile, selfHostedRotated],
                targetId: selfHostedProfile.id
            ) == [selfHostedProfile.id]
        )
    }

    @Test func nativeBridgeScriptExposesStagedAttemptIdAndClearHook() throws {
        let origin = try #require(Origin.parse("https://app.chost.dev"))
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Studio Mac",
            allowedOrigins: [origin],
            observeAuthStatus401: false,
            enableNativeRelayTransport: true,
            stagedAttemptId: "attempt-uuid-123"
        )
        #expect(script.contains("getStagedAttemptId"))
        #expect(script.contains("clearStagedAttempt"))
        #expect(script.contains("attempt-uuid-123"))
        #expect(script.contains("payload.attemptId = attemptId"))
    }

    @Test func officialRelayHintValidationEnforcesTrustBoundaries() throws {
        let appOrigin = Origin.parse("https://app.chost.dev")!
        let selfOrigin = Origin.parse("https://relay.example.com")!
        let hostA = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
        let currentOfficial = RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: hostA, pin: nil)
        let currentPinned = RelayV2Profile(
            relayUrl: "https://ws.chost.dev",
            hostId: hostA,
            pin: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
        )
        let currentSelfHosted = RelayV2Profile(relayUrl: "https://relay.example.com", hostId: hostA, pin: nil)

        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentOfficial,
                reportedHostId: hostA,
                nextRelayUrl: "https://hk-1.n.chost.dev/"
            ) == "https://hk-1.n.chost.dev"
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentOfficial,
                reportedHostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
                nextRelayUrl: "https://hk-1.n.chost.dev"
            ) == nil
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentOfficial,
                reportedHostId: hostA,
                nextRelayUrl: "https://evil.example.com"
            ) == nil
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentOfficial,
                reportedHostId: hostA,
                nextRelayUrl: "http://hk-1.n.chost.dev"
            ) == nil
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentOfficial,
                reportedHostId: hostA,
                nextRelayUrl: "https://8.8.8.10:28443"
            ) == nil
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentPinned,
                reportedHostId: hostA,
                nextRelayUrl: "https://hk-1.n.chost.dev"
            ) == nil
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: appOrigin,
                currentRelayV2: currentSelfHosted,
                reportedHostId: hostA,
                nextRelayUrl: "https://hk-1.n.chost.dev"
            ) == nil
        )
        #expect(
            RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: selfOrigin,
                currentRelayV2: currentOfficial,
                reportedHostId: hostA,
                nextRelayUrl: "https://hk-1.n.chost.dev"
            ) == nil
        )
    }
}
