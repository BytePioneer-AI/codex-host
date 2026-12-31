import Foundation
import Testing
@testable import CodexHostCore

@Suite("Recovery & Bridge")
struct RecoveryAndBridgeTests {
    @Test func sessionAuthRecoveryGracePeriod() {
        var state = SessionAuthRecovery.ready
        #expect(state.canRefreshAfterUnauthorized(nowMs: 1_000))

        state = .loadingWithFreshCookie
        #expect(!state.canRefreshAfterUnauthorized(nowMs: 1_000))

        state = state.onPageVisible(nowMs: 10_000)
        #expect(state == .settling(visibleSinceMs: 10_000))
        #expect(!state.canRefreshAfterUnauthorized(nowMs: 14_999))
        #expect(state.canRefreshAfterUnauthorized(nowMs: 15_000))
    }

    @Test func sessionNetworkAndRendererRecovery() {
        #expect(
            SessionNetworkRecovery.onNetworkLost(opened: false, online: false, revoked: false)
                == .showOfflineAndAwaitNetwork
        )
        #expect(
            SessionNetworkRecovery.onNetworkLost(opened: true, online: false, revoked: false)
                == .keepLiveWebView
        )
        #expect(
            SessionNetworkRecovery.onNetworkLost(opened: false, online: true, revoked: false)
                == .ignore
        )
        #expect(
            SessionNetworkRecovery.onNetworkLost(opened: false, online: false, revoked: true)
                == .ignore
        )

        #expect(
            SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened: false,
                retryWhenOnline: true,
                connecting: false,
                revoked: false,
                online: true
            )
        )
        #expect(
            !SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened: true,
                retryWhenOnline: true,
                connecting: false,
                revoked: false,
                online: true
            )
        )

        #expect(!SessionNetworkRecovery.isRendererSessionStable(pageFinishedAtMs: nil, nowMs: 20_000))
        #expect(!SessionNetworkRecovery.isRendererSessionStable(pageFinishedAtMs: 10_000, nowMs: 19_999))
        #expect(SessionNetworkRecovery.isRendererSessionStable(pageFinishedAtMs: 10_000, nowMs: 20_000))

        #expect(
            SessionNetworkRecovery.onWebContentProcessTerminated(isForeground: false, autoRecoveredCrash: true)
                == .reconnectOnResume
        )
        #expect(
            SessionNetworkRecovery.onWebContentProcessTerminated(isForeground: true, autoRecoveredCrash: false)
                == .reconnectNow
        )
        #expect(
            SessionNetworkRecovery.onWebContentProcessTerminated(isForeground: true, autoRecoveredCrash: true, stableSession: false)
                == .showError
        )
        #expect(
            SessionNetworkRecovery.onWebContentProcessTerminated(isForeground: true, autoRecoveredCrash: true, stableSession: true)
                == .reconnectNow
        )
    }

    @Test func webChromeThemeParserAndBridgeScriptGeneration() {
        let dark = WebChromeThemeParser.parse(rawColor: "#151517", darkHint: true, themeSource: "dark")
        #expect(dark?.backgroundColor == WebChromeColor(red: 0x15, green: 0x15, blue: 0x17))
        #expect(dark?.lightSystemBars == false)
        #expect(dark?.themeSource == .dark)

        let light = WebChromeThemeParser.parse(rawColor: "rgb(255, 255, 255)", darkHint: false, themeSource: "light")
        #expect(light?.lightSystemBars == true)
        #expect(light?.themeSource == .light)

        let systemDark = WebChromeThemeParser.parse(rawColor: "#14161b", darkHint: true, themeSource: "system")
        #expect(systemDark?.lightSystemBars == false)
        #expect(systemDark?.themeSource == .system)

        let legacyFallback = WebChromeThemeParser.parse(rawColor: "#151517", darkHint: true)
        #expect(legacyFallback?.themeSource == .dark)

        let extreme = WebChromeThemeParser.parse(rawColor: "rgb(1e20, -1e20, 1e308%)", darkHint: false)
        #expect(extreme?.backgroundColor == WebChromeColor(red: 255, green: 0, blue: 255))

        let origin = Origin.parse("https://app.chost.dev")!
        let relay = Origin.parse("https://ws.chost.dev")!
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Work \"Mac\"",
            allowedOrigins: [origin, relay]
        )
        #expect(script.contains("__CODEXHOST_NATIVE_SHELL__ = true"))
        #expect(script.contains("__codexhostMobileHostSwitcher"))
        #expect(script.contains("__codexhostAndroidHostSwitcher"))
        #expect(script.contains("hardReload: function ()"))
        #expect(script.contains(#"postToNative({ action: "hardReload" })"#))
        #expect(script.contains("readThemeSource"))
        #expect(script.contains("wss://app.chost.dev"))
        #expect(script.contains("wss://ws.chost.dev"))

        let ruleJson = NativeBridgeScript.makeContentRuleListJSON(allowedOrigins: [origin, relay])
        let parsed = try? JSONSerialization.jsonObject(with: Data(ruleJson.utf8)) as? [[String: Any]]
        #expect(parsed != nil)
        #expect(parsed?.count == 1 + 2 * 3)
        let blocked = (parsed?.first?["trigger"] as? [String: Any])?["resource-type"] as? [String]
        #expect(blocked?.contains("script") == true)
        #expect(blocked?.contains("popup") == false)
    }
}
