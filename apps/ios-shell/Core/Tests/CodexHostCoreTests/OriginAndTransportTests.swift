import Foundation
import Testing
@testable import CodexHostCore

@Suite("Origin & TransportSecurity")
struct OriginAndTransportTests {
    @Test func normalizesOriginsIDNAAndIPv6() {
        #expect(Origin.parse("HTTPS://EXAMPLE.NET:443/a?b=1")?.address == "https://example.net")
        #expect(Origin.parse("http://EXAMPLE.NET:80/")?.address == "http://example.net")
        #expect(Origin.parse("http://EXAMPLE.NET:4400/")?.address == "http://example.net:4400")
        #expect(Origin.parse("https://bücher.example/")?.address == "https://xn--bcher-kva.example")
        #expect(Origin.parse("https://bu\u{0308}cher.example/") == Origin.parse("https://bücher.example/"))
        #expect(Origin.parse("http://[0:0:0:0:0:0:0:1]:4400/")?.address == "http://[::1]:4400")
    }

    @Test func clientCertAndTlsHostMatching() {
        let relay = Origin.parse("https://relay.example")!
        #expect(relay.matchesClientCertRequest(host: "RELAY.example", port: 443))
        #expect(!relay.matchesClientCertRequest(host: "relay.example", port: 8443))
        #expect(!relay.matchesClientCertRequest(host: "relay.example.invalid", port: 443))
        #expect(!Origin.parse("http://relay.example:443")!.matchesClientCertRequest(host: "relay.example", port: 443))

        let ipv6 = Origin.parse("https://[2001:db8::1]:8443")!
        #expect(ipv6.matchesClientCertRequest(host: "2001:db8::1", port: 8443))
        #expect(ipv6.matchesClientCertRequest(host: "[2001:db8::1]", port: 8443))
        #expect(ipv6.matchesClientCertRequest(host: "2001:0db8:0:0:0:0:0:1", port: 8443))
    }

    @Test func webNavigationAndRequestBoundaries() {
        let selected = Origin.parse("https://desktop.example:4400")!
        let previewBlob = "blob:\(selected.address)/550e8400-e29b-41d4-a716-446655440000"

        #expect(selected.allowsWebNavigation(target: previewBlob, isMainFrame: false))
        #expect(!selected.allowsWebNavigation(target: previewBlob, isMainFrame: true))
        #expect(!selected.allowsWebNavigation(target: "data:text/html,preview", isMainFrame: false))

        for srcdoc in ["about:srcdoc", "ABOUT:SRCDOC"] {
            #expect(selected.allowsWebNavigation(target: srcdoc, isMainFrame: false), "\(srcdoc)")
            #expect(!selected.allowsWebNavigation(target: srcdoc, isMainFrame: true), "\(srcdoc)")
            #expect(selected.allowsWebRequest(target: srcdoc, isMainFrame: false), "\(srcdoc)")
            #expect(!selected.allowsWebRequest(target: srcdoc, isMainFrame: true), "\(srcdoc)")
        }

        #expect(selected.allowsWebRequest(target: "data:image/png;base64,AA==", isMainFrame: false))
        #expect(!selected.allowsWebRequest(target: "data:image/png;base64,AA==", isMainFrame: true))
        #expect(selected.allowsWebRequest(target: previewBlob, isMainFrame: false))
        #expect(!selected.allowsWebRequest(target: previewBlob, isMainFrame: true))

        for blocked in [
            "blob:null/id",
            "blob:blob:https://desktop.example:4400/id",
            "blob:http://desktop.example:4400/id",
            "blob:https://desktop.example/id",
            "blob:https://other.example:4400/id",
            "file:///preview.png",
            "about:blank",
            "about:srcdoc?a=1",
            "about:srcdoc#h",
            "about:srcdoc/x",
        ] {
            #expect(!selected.allowsWebRequest(target: blocked, isMainFrame: false), "\(blocked)")
            #expect(!selected.allowsWebNavigation(target: blocked, isMainFrame: false), "\(blocked)")
        }

        let entry = Origin.parse("https://app.chost.dev")!
        let relay = Origin.parse("https://ws.chost.dev")!
        #expect(entry.allowsWebRequest(target: "https://ws.chost.dev/v2/info", isMainFrame: false, extraSubresourceOrigins: [relay]))
        #expect(!entry.allowsWebRequest(target: "https://ws.chost.dev/", isMainFrame: true, extraSubresourceOrigins: [relay]))
        #expect(!entry.allowsWebRequest(target: "https://evil.example/v2/info", isMainFrame: false, extraSubresourceOrigins: [relay]))
    }

    @Test func webDownloadBoundaryAllowsOnlySameOriginAndLocalBlobDownloads() {
        let selected = Origin.parse("https://desktop.example:4400")!
        let localBlob = "blob:\(selected.address)/550e8400-e29b-41d4-a716-446655440000"

        // Same-origin HTTP(S) and same-origin blob: are allowed for downloads.
        #expect(selected.allowsWebDownload(target: "\(selected.address)/api/workspace-file/download?path=a.txt"))
        #expect(selected.allowsWebDownload(target: localBlob))
        #expect(selected.allowsWebDownload(target: "BLOB:\(selected.address)/550e8400-e29b-41d4-a716-446655440000"))

        // Ordinary main-frame blob: navigation must remain blocked.
        #expect(!selected.allowsWebNavigation(target: localBlob, isMainFrame: true))
        #expect(selected.allowsWebNavigation(target: localBlob, isMainFrame: false))

        // Cross-origin, opaque, nested blob:, data:, and file: URLs must be blocked for downloads.
        for blocked in [
            "https://other.example:4400/file.txt",
            "http://desktop.example:4400/file.txt",
            "https://desktop.example/file.txt",
            "blob:null/id",
            "blob:blob:\(selected.address)/id",
            "blob:http://desktop.example:4400/id",
            "blob:https://desktop.example/id",
            "blob:https://other.example:4400/id",
            "data:text/plain,hello",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "about:srcdoc",
            "ABOUT:SRCDOC",
            "about:blank",
        ] {
            #expect(!selected.allowsWebDownload(target: blocked), "\(blocked)")
        }
    }

    @Test func transportSecurityClassificationAndLabels() {
        let httpsOrigin = Origin.parse("https://example.com")!
        #expect(TransportSecurity.classify(httpsOrigin) == .https)
        #expect(TransportSecurity.badgeLabel(for: httpsOrigin) == "HTTPS")
        #expect(TransportSecurity.badgeLabel(for: httpsOrigin, isRelayV2: true) == "Relay · HTTPS")

        let localOrigins = [
            "http://localhost:4400",
            "http://127.0.0.1:4400",
            "http://10.0.0.8:4400",
            "http://172.16.5.2:4400",
            "http://172.31.255.1:4400",
            "http://192.168.1.50:4400",
            "http://100.64.0.1:4400",
            "http://100.127.255.254:4400",
            "http://[::1]:4400",
            "http://[fd7a:115c:a1e0::1]:4400",
            "http://[fe80::1]:4400",
        ]
        for raw in localOrigins {
            let origin = Origin.parse(raw)!
            #expect(TransportSecurity.isPrivateOrLoopback(origin), "\(raw)")
            #expect(TransportSecurity.classify(origin) == .localUnencryptedHttp, "\(raw)")
            #expect(TransportSecurity.badgeLabel(for: origin) == "Local network · Unencrypted HTTP", "\(raw)")
        }

        let publicHttpOrigins = [
            "http://203.0.113.10:4400",
            "http://100.63.255.255:4400",
            "http://100.128.0.1:4400",
            "http://172.15.0.1:4400",
            "http://172.32.0.1:4400",
            "http://workstation.example.com:4400",
            "http://[2001:db8::1]:4400",
        ]
        for raw in publicHttpOrigins {
            let origin = Origin.parse(raw)!
            #expect(!TransportSecurity.isPrivateOrLoopback(origin), "\(raw)")
            #expect(TransportSecurity.classify(origin) == .publicUnencryptedHttp, "\(raw)")
            #expect(TransportSecurity.badgeLabel(for: origin) == "Unencrypted HTTP", "\(raw)")
        }
    }
}
