import Foundation
import Testing
@testable import CodexHostCore

@Suite("PairingLinkParser")
struct PairingLinkParserTests {
    private let validHostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa"
    private let validPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
    private let tier1cPayload = "bb-kig2SdplKsTX974yGHr9ORSggSAzMmN0pb6gVD-GlDr2rTS877xkJYsUU8OlT"
    private let tier1cExpectedHostId = "nw72jcqnsj3jssvrgx667degdy"
    private let tier1cExpectedKey = "v05FKCBIDMyY3SlvqBUP4aUOvatNLzvvGQlixRTw6VM"

    @Test func directShareLinkAndManualToken() {
        let link = PairingLinkParser.parse("  HTTPS://EXAMPLE.net:443/some/path?q=1#token=a%2Bb%3D\n")
        #expect(link != nil)
        #expect(link?.origin.address == "https://example.net")
        #expect(link?.token == "a+b=")
        #expect(link?.isRelayV2 == false)
        #expect(link?.relayV2 == nil)

        #expect(PairingLinkParser.parse("http://192.168.1.4:4400", manualToken: " manual ")?.token == "manual")
        #expect(PairingLinkParser.parse("https://desktop.example/a#view", manualToken: "manual")?.token == "manual")
        #expect(PairingLinkParser.parse("https://desktop.example/#token=scan", manualToken: "manual") == nil)
    }

    @Test func relayV2FullFormatAndRoundTrip() throws {
        let url = "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(validHostId)&key=secret_123&name=Work%20Mac"
        let link = try #require(PairingLinkParser.parse(url))
        #expect(link.isRelayV2)
        #expect(link.origin.address == "https://app.chost.dev")
        #expect(link.token == "secret_123")
        #expect(link.suggestedName == "Work Mac")
        #expect(link.defaultDisplayName == "Work Mac")
        #expect(link.relayV2 == RelayV2Profile(relayUrl: "https://ws.chost.dev", hostId: validHostId, entryPath: "/", pin: nil))

        let manualAddress = link.manualAddress
        #expect(!manualAddress.contains("secret_123"))
        #expect(PairingLinkParser.parse(manualAddress, manualToken: link.token) == link)

        let selfHosted = PairingLinkParser.parse(
            "https://relay.example.com:8443/prefix/#relay=https%3A%2F%2Frelay.example.com%3A8443%2Fprefix%2F&host=\(validHostId)&v=2&key=k%2B1%3D&pin=\(validPin)"
        )
        #expect(
            selfHosted?.relayV2 == RelayV2Profile(
                relayUrl: "https://relay.example.com:8443/prefix",
                hostId: validHostId,
                entryPath: "/prefix/",
                pin: validPin
            )
        )

        let wssLink = PairingLinkParser.parse(
            "https://app.chost.dev/#v=2&relay=wss%3A%2F%2Frelay.example.com%3A8443&host=\(validHostId)&key=wssecret"
        )
        #expect(wssLink?.relayV2?.relayUrl == "https://relay.example.com:8443")
    }

    @Test func tier1CCompactRelayV2Format() {
        let official = PairingLinkParser.parse("https://app.chost.dev/#2.\(tier1cPayload)")
        #expect(official?.isRelayV2 == true)
        #expect(official?.origin.address == "https://app.chost.dev")
        #expect(official?.token == tier1cExpectedKey)
        #expect(
            official?.relayV2 == RelayV2Profile(
                relayUrl: "https://ws.chost.dev",
                hostId: tier1cExpectedHostId,
                entryPath: "/",
                pin: nil
            )
        )

        #expect(
            PairingLinkParser.parse("https://app.chost.dev/#2.\(tier1cPayload)", manualToken: tier1cExpectedKey)?.token == tier1cExpectedKey
        )
        #expect(PairingLinkParser.parse("https://app.chost.dev/#2.\(tier1cPayload)", manualToken: "wrong-key") == nil)

        let selfHostedSubpath = PairingLinkParser.parse(
            "https://relay.example.com:8443/prefix/#2.\(tier1cPayload)&p=\(validPin)"
        )
        #expect(
            selfHostedSubpath?.relayV2 == RelayV2Profile(
                relayUrl: "https://relay.example.com:8443/prefix",
                hostId: tier1cExpectedHostId,
                entryPath: "/prefix/",
                pin: validPin
            )
        )

        let crossOrigin = PairingLinkParser.parse(
            "https://app.chost.dev/#2.\(tier1cPayload)&r=relay.example.com:8443&p=\(validPin)&n=Studio%20Mac"
        )
        #expect(crossOrigin?.suggestedName == "Studio Mac")
        #expect(
            crossOrigin?.relayV2 == RelayV2Profile(
                relayUrl: "https://relay.example.com:8443",
                hostId: tier1cExpectedHostId,
                entryPath: "/",
                pin: validPin
            )
        )
    }

    @Test func legacyCompactRelayV2Format() {
        let official = PairingLinkParser.parse("https://app.chost.dev/#\(validHostId).compactSecret_1")
        #expect(official?.isRelayV2 == true)
        #expect(official?.token == "compactSecret_1")
        #expect(
            official?.relayV2 == RelayV2Profile(
                relayUrl: "https://ws.chost.dev",
                hostId: validHostId,
                entryPath: "/",
                pin: nil
            )
        )

        let selfHosted = PairingLinkParser.parse("https://relay.example.com:8443/app/#\(validHostId).secret2")
        #expect(
            selfHosted?.relayV2 == RelayV2Profile(
                relayUrl: "https://relay.example.com:8443/app",
                hostId: validHostId,
                entryPath: "/app/",
                pin: nil
            )
        )

        #expect(PairingLinkParser.parse("https://app.chost.dev/#\(validHostId).compactSecret_1", manualToken: "other") == nil)
        #expect(PairingLinkParser.parse("https://app.chost.dev/#\(validHostId).") == nil)
        #expect(PairingLinkParser.parse("https://app.chost.dev/#\(validHostId).", manualToken: "manual") == nil)
    }

    @Test func rejectsMalformedAndAmbiguousLinks() {
        let invalidInputs = [
            "https://example.net",
            "https://example.net/?token=x",
            "https://example.net/#token=",
            "https://example.net/#token=x&%74oken=y",
            "https://example.net/#token=%0Ax",
            "https://example.net/#token=%00",
            "https://example.net/#token=%FF",
            "https://example.net/#token=%xx",
            "https://user:pass@example.net/#token=x",
            "https://example.net%2f/#token=x",
            "https://example.net\\@evil.net/#token=x",
            "https://example.net:0/#token=x",
            "https://example.net:65536/#token=x",
            "https://example.net:/#token=x",
            "https:example.net#token=x",
            "//example.net/#token=x",
            "ftp://example.net/#token=x",
            "file:///etc/hosts#token=x",
            "http://[fe80::1%25eth0]/#token=x",
            "javascript:alert(1)#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(validHostId)&key=x",
            "https://app.chost.dev/#v=3&relay=https%3A%2F%2Fws.chost.dev&host=\(validHostId)&key=x",
            "https://app.chost.dev/#v=2&host=\(validHostId)&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(validHostId)",
            "https://app.chost.dev/#v=2&relay=javascript%3Aalert(1)&host=\(validHostId)&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=bad/host&key=x",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(validHostId)&key=x&pin=short",
            "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=\(validHostId)&key=a&key=b",
            "https://app.chost.dev/#2.",
            "https://app.chost.dev/#2.\(tier1cPayload.dropLast(1))",
            "https://app.chost.dev/#2.\(tier1cPayload)A",
            "https://app.chost.dev/#2.\(tier1cPayload.dropLast(1))+",
            "https://app.chost.dev/#2.\(tier1cPayload)&r=",
            "https://app.chost.dev/#2.\(tier1cPayload)&r=/relative",
            "https://app.chost.dev/#2.\(tier1cPayload)&p=short",
            "https://app.chost.dev/#2.\(tier1cPayload)&n=a&n=b",
        ]
        for raw in invalidInputs {
            #expect(PairingLinkParser.parse(raw) == nil, "Expected rejection for: \(raw)")
        }

        #expect(PairingLinkParser.parse("https://app.chost.dev/#2.\(tier1cPayload.dropLast(4))", manualToken: "manual") == nil)
    }
}
