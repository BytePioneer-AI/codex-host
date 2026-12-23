import Foundation
import Testing
@testable import CodexHostCore

@Suite("RelayTransportPolicy")
struct RelayTransportPolicyTests {
    private let validPinA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_"
    private let validPinB = "0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"
    private let officialEntry = Origin.parse("https://app.chost.dev")!
    private let officialRelay = Origin.parse("https://ws.chost.dev")!

    @Test func officialCatalogIngestFiltersInvalidPinnedAndDomainNodes() throws {
        let payload = """
        {
          "nodes": [
            { "id": "hk-1", "url": "https://hk-1.n.chost.dev", "region": "HK", "healthy": true },
            { "id": "bad-http", "url": "http://hk-2.n.chost.dev" },
            { "id": "bad-ip", "url": "https://203.0.113.10:8443" },
            { "id": "bad-local", "url": "https://localhost:8443" }
          ],
          "pinnedNodes": [
            { "id": "cn-v4", "url": "https://203.0.113.10:18443", "pin": "\(validPinA)", "region": "CN", "healthy": true },
            { "id": "cn-v6", "url": "https://[2001:db8::1]:18443", "pin": "\(validPinB)", "region": "CN" },
            { "id": "bad-priv-10", "url": "https://10.0.0.5:18443", "pin": "\(validPinA)" },
            { "id": "bad-priv-192", "url": "https://192.168.1.5:18443", "pin": "\(validPinA)" },
            { "id": "bad-priv-172", "url": "https://172.16.0.1:18443", "pin": "\(validPinA)" },
            { "id": "bad-loopback", "url": "https://127.0.0.1:18443", "pin": "\(validPinA)" },
            { "id": "bad-linklocal", "url": "https://169.254.1.1:18443", "pin": "\(validPinA)" },
            { "id": "bad-cgnat", "url": "https://100.64.0.1:18443", "pin": "\(validPinA)" },
            { "id": "bad-v6-ula", "url": "https://[fd7a:115c:a1e0::1]:18443", "pin": "\(validPinA)" },
            { "id": "bad-v6-ll", "url": "https://[fe80::1]:18443", "pin": "\(validPinA)" },
            { "id": "bad-v6-loop", "url": "https://[::1]:18443", "pin": "\(validPinA)" },
            { "id": "bad-domain", "url": "https://evil.example.com:18443", "pin": "\(validPinA)" },
            { "id": "bad-port-443", "url": "https://203.0.113.10:443", "pin": "\(validPinA)" },
            { "id": "bad-port-80", "url": "https://203.0.113.10:80", "pin": "\(validPinA)" },
            { "id": "bad-port-low", "url": "https://203.0.113.10:444", "pin": "\(validPinA)" },
            { "id": "bad-pin", "url": "https://203.0.113.11:18443", "pin": "short" }
          ]
        }
        """

        var policy = RelayTransportPolicy(entryOrigin: officialEntry, pairedRelayOrigin: officialRelay)
        #expect(policy.shouldExposeBridge)

        // Official catalog endpoint is allowed without a pin before ingest.
        let catalogAuth = policy.authorizeFetchJson(url: "https://app.chost.dev/v2/nodes.json?t=1")
        guard case .allowed(let catalogReq) = catalogAuth else {
            Issue.record("Expected official catalog fetch to be allowed, got \(catalogAuth)")
            return
        }
        #expect(catalogReq.isOfficialCatalog)
        #expect(catalogReq.requestTarget == "/v2/nodes.json?t=1")

        // Before catalog ingest, pinned IP is denied.
        if case .allowed = policy.authorizeFetchJson(url: "https://203.0.113.10:18443/healthz", pin: validPinA) {
            Issue.record("Pinned IP must be denied before catalog ingest")
        }

        let ingestedSnapshot = policy.ingestCatalog(bodyText: payload)
        let snapshot = try #require(ingestedSnapshot)
        #expect(snapshot.nodes.map(\.origin.address) == ["https://hk-1.n.chost.dev"])
        #expect(snapshot.pinnedNodes.map(\.origin.address) == [
            "https://203.0.113.10:18443",
            "https://[2001:db8::1]:18443",
        ])

        // After catalog ingest, exact (origin, pin) pairs and domain nodes are authorized.
        if case .denied(let reason) = policy.authorizeFetchJson(url: "https://203.0.113.10:18443/healthz", pin: validPinA) {
            Issue.record("Expected catalog pinned node fetch to succeed, denied with \(reason)")
        }
        if case .denied(let reason) = policy.authorizeWebSocket(
            url: "wss://203.0.113.10:18443/v2/connect/abc",
            pin: validPinA,
            protocols: ["codexhost-v2"]
        ) {
            Issue.record("Expected catalog pinned node WS to succeed, denied with \(reason)")
        }
        if case .denied(let reason) = policy.authorizeWebSocket(url: "wss://hk-1.n.chost.dev/v2/connect/abc") {
            Issue.record("Expected catalog domain node WS to succeed, denied with \(reason)")
        }

        // Wrong pin or arbitrary uncataloged host must be rejected.
        if case .allowed = policy.authorizeWebSocket(url: "wss://203.0.113.10:18443/v2/connect/abc", pin: validPinB) {
            Issue.record("Mismatched pin must be rejected")
        }
        if case .allowed = policy.authorizeFetchJson(url: "https://203.0.113.99:18443/v2/info", pin: validPinA) {
            Issue.record("Uncataloged IP must be rejected")
        }
        if case .allowed = policy.authorizeFetchJson(url: "https://203.0.113.10:18443/v2/secret", pin: validPinA) {
            Issue.record("Disallowed path must be rejected")
        }
        if case .allowed = policy.authorizeFetchJson(url: "https://203.0.113.10:18443/v2/../healthz", pin: validPinA) {
            Issue.record("Path traversal must be rejected")
        }
        if case .allowed = policy.authorizeFetchJson(
            url: "https://203.0.113.10:18443/healthz",
            pin: validPinA,
            headers: ["Accept": "application/json\r\nX-Injected: 1"]
        ) {
            Issue.record("CRLF header injection must be rejected")
        }
        if case .allowed = policy.authorizeFetchJson(
            url: "https://203.0.113.10:18443/healthz",
            pin: validPinA,
            headers: ["Authorization": "Bearer secret"]
        ) {
            Issue.record("Forbidden Authorization header must be rejected")
        }
        if case .allowed = policy.authorizeWebSocket(url: "ws://203.0.113.10:18443/v2/connect/abc", pin: validPinA) {
            Issue.record("Plain ws:// must be rejected")
        }
    }

    @Test func pairedSelfHostedPrivateRelayWithPinIsAllowedWhileCatalogIngestIsBlocked() {
        let selfHostedOrigin = Origin.parse("https://192.168.1.50:18443")!
        var policy = RelayTransportPolicy(
            entryOrigin: selfHostedOrigin,
            pairedRelayOrigin: selfHostedOrigin,
            pairedRelayPin: validPinA
        )

        #expect(policy.shouldExposeBridge)
        #expect(!policy.isOfficialEntry)
        let blockedIngest = policy.ingestCatalog(bodyText: #"{"nodes":[{"url":"https://hk-1.n.chost.dev"}]}"#)
        #expect(blockedIngest == nil)

        if case .denied(let reason) = policy.authorizeFetchJson(url: "https://192.168.1.50:18443/v2/info", pin: validPinA) {
            Issue.record("Expected paired self-hosted private relay + pin to be allowed, denied with \(reason)")
        }
        if case .denied(let reason) = policy.authorizeWebSocket(url: "wss://192.168.1.50:18443/v2/connect/host1", pin: validPinA) {
            Issue.record("Expected paired self-hosted private relay WS + pin to be allowed, denied with \(reason)")
        }

        // Unpinned access to a pinned self-hosted relay or official catalog on non-official entry must fail.
        if case .allowed = policy.authorizeFetchJson(url: "https://192.168.1.50:18443/v2/info", pin: nil) {
            Issue.record("Unpinned access to a pinned relay must be denied")
        }
        if case .allowed = policy.authorizeFetchJson(url: "https://app.chost.dev/v2/nodes.json") {
            Issue.record("Non-official entry must not fetch official catalog")
        }
    }

    @Test func directNonOfficialSessionDoesNotExposeRelayBridge() {
        let lan = Origin.parse("http://192.168.1.5:4400")!
        let policy = RelayTransportPolicy(entryOrigin: lan)
        #expect(!policy.shouldExposeBridge)

        let scriptWithoutRelay = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "LAN Mac",
            allowedOrigins: [lan],
            observeAuthStatus401: true,
            enableNativeRelayTransport: false
        )
        #expect(scriptWithoutRelay.contains("__codexhostMobileHaptics"))
        #expect(!scriptWithoutRelay.contains("__codexhostNativeRelayTransport"))

        let scriptWithRelay = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Relay Mac",
            allowedOrigins: [officialEntry, officialRelay],
            observeAuthStatus401: false,
            enableNativeRelayTransport: true
        )
        #expect(scriptWithRelay.contains("__codexhostMobileHaptics"))
        #expect(scriptWithRelay.contains("__codexhostNativeRelayTransport"))
        #expect(scriptWithRelay.contains("supportsPinnedIp: true"))
        #expect(scriptWithRelay.contains("subscribeWebSocket"))
        #expect(scriptWithRelay.contains("sendWebSocketText"))
        #expect(scriptWithRelay.contains("sendWebSocketBinary"))
        #expect(scriptWithRelay.contains("closeWebSocket"))
    }

    @Test func parsesHttp11ContentLengthAndChunkedResponses() throws {
        let rawFixed = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}".utf8)
        let fixed = try #require(RelayHTTPResponseParser.parse(rawFixed))
        #expect(fixed.status == 200)
        #expect(fixed.bodyText == "{\"ok\":true}")

        let rawChunked = Data("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"ok\":\r\n5\r\ntrue}\r\n0\r\n\r\n".utf8)
        let chunked = try #require(RelayHTTPResponseParser.parse(rawChunked))
        #expect(chunked.status == 200)
        #expect(chunked.bodyText == "{\"ok\":true}")

        #expect(RelayHTTPResponseParser.parse(rawFixed, maxBodyBytes: 4) == nil)
    }
}
