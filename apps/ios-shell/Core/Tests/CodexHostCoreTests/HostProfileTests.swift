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
}
