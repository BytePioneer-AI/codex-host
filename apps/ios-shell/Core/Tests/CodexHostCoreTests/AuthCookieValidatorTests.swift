import Foundation
import Testing
@testable import CodexHostCore

@Suite("AuthCookieValidator")
struct AuthCookieValidatorTests {
    private let okBody = Data("{\"ok\":true}".utf8)
    private let httpOrigin = Origin.parse("http://192.168.1.5:4400")!
    private let loopbackOrigin = Origin.parse("http://127.0.0.1:4400")!
    private let httpsOrigin = Origin.parse("https://workstation.example.com")!
    private let baseCookie = "codexhost_token=s%2B1; Path=/; HttpOnly; SameSite=Lax; Max-Age=60"

    @Test func acceptsStandardAndScopedHttpCookies() {
        let lanResult = AuthCookieValidator.validateResponse(
            origin: httpOrigin,
            statusCode: 200,
            setCookieHeaders: ["other=1", baseCookie],
            bodyData: okBody
        )
        guard case .authenticated(let lanCookie) = lanResult else {
            Issue.record("Expected authenticated cookie, got \(lanResult)")
            return
        }
        #expect(lanCookie.name == "codexhost_token")
        #expect(lanCookie.value == "s%2B1")
        #expect(!lanCookie.isSecure)
        #expect(lanCookie.isHTTPOnly)
        #expect(lanCookie.makeHTTPCookie(for: httpOrigin) != nil)

        let scopedHeader = "codexhost_token_0123456789ab=s%2B1; Path=/; HttpOnly; SameSite=Lax; Max-Age=60"
        let scopedResult = AuthCookieValidator.validateResponse(
            origin: loopbackOrigin,
            statusCode: 200,
            setCookieHeaders: [scopedHeader],
            bodyData: okBody
        )
        guard case .authenticated(let scopedCookie) = scopedResult else {
            Issue.record("Expected scoped HTTP cookie, got \(scopedResult)")
            return
        }
        #expect(scopedCookie.name == "codexhost_token_0123456789ab")

        #expect(
            AuthCookieValidator.validateResponse(
                origin: loopbackOrigin,
                statusCode: 200,
                setCookieHeaders: ["codexhost_token_nothex123456=s%2B1; Path=/; HttpOnly; Max-Age=60"],
                bodyData: okBody
            ) == .rejected
        )
    }

    @Test func httpsRequiresHostPrefixAndSecureFlag() {
        let secureHeader = "__Host-\(baseCookie); Secure"
        let result = AuthCookieValidator.validateResponse(
            origin: httpsOrigin,
            statusCode: 200,
            setCookieHeaders: [secureHeader],
            bodyData: okBody
        )
        guard case .authenticated(let cookie) = result else {
            Issue.record("Expected authenticated HTTPS cookie, got \(result)")
            return
        }
        #expect(cookie.name == "__Host-codexhost_token")
        #expect(cookie.isSecure)

        for bad in [
            "\(baseCookie); Secure",
            "__Host-\(baseCookie)",
            "codexhost_token_0123456789ab=s%2B1; Path=/; HttpOnly; Secure; Max-Age=60",
        ] {
            #expect(
                AuthCookieValidator.validateResponse(
                    origin: httpsOrigin,
                    statusCode: 200,
                    setCookieHeaders: [bad],
                    bodyData: okBody
                ) == .rejected,
                "\(bad)"
            )
        }
    }

    @Test func rejectsMissingAttributesExpiredCookiesDomainScopeAndBadStatuses() {
        #expect(
            AuthCookieValidator.validateResponse(origin: httpOrigin, statusCode: 401, setCookieHeaders: [], bodyData: Data())
                == .tokenExpiredOrInvalid
        )
        #expect(
            AuthCookieValidator.validateResponse(origin: httpOrigin, statusCode: 429, setCookieHeaders: [], bodyData: Data())
                == .rateLimited
        )
        #expect(
            AuthCookieValidator.validateResponse(origin: httpOrigin, statusCode: 503, setCookieHeaders: [], bodyData: Data())
                == .rejected
        )
        #expect(
            AuthCookieValidator.validateResponse(origin: httpOrigin, statusCode: 200, setCookieHeaders: [baseCookie], bodyData: Data("{}".utf8))
                == .rejected
        )
        #expect(
            AuthCookieValidator.validateResponse(origin: httpOrigin, statusCode: 200, setCookieHeaders: [baseCookie], bodyData: Data("{\"ok\":\"true\"}".utf8))
                == .rejected
        )

        let badHeaderSets: [[String]] = [
            [],
            [baseCookie, baseCookie],
            [baseCookie.replacingOccurrences(of: "s%2B1", with: "")],
            [baseCookie.replacingOccurrences(of: "Max-Age=60", with: "Max-Age=0")],
            [baseCookie.replacingOccurrences(of: "Path=/", with: "Path=/api")],
            [baseCookie.replacingOccurrences(of: "; HttpOnly", with: "")],
            ["\(baseCookie); Domain=192.168.1.5"],
            ["\(baseCookie); Domain=.example.com"],
            ["\(baseCookie); Secure"],
            ["codexhost_token=s%2B1; Path=/; HttpOnly; Expires=Wed, 21 Oct 2015 07:28:00 GMT"],
        ]
        for headers in badHeaderSets {
            #expect(
                AuthCookieValidator.validateResponse(
                    origin: httpOrigin,
                    statusCode: 200,
                    setCookieHeaders: headers,
                    bodyData: okBody,
                    now: Date(timeIntervalSince1970: 1_800_000_000)
                ) == .rejected,
                "Expected rejection for headers: \(headers)"
            )
        }
    }

    @Test func splitsCombinedSetCookieHeaderWithoutBreakingExpiresDate() {
        let combined = "other=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, \(baseCookie)"
        let split = AuthCookieValidator.splitCombinedSetCookieHeader(combined)
        #expect(split.count == 2)
        #expect(split[0] == "other=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/")
        #expect(split[1] == baseCookie)
    }
}
