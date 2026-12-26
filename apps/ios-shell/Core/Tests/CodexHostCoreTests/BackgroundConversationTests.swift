import Foundation
import JavaScriptCore
import Testing
@testable import CodexHostCore

@Suite("Background conversations")
struct BackgroundConversationTests {
    @Test func appDeclaresCallAudioAndRemoteNotifications() throws {
        let shell = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: shell.appendingPathComponent("App/Resources/Info.plist"))
        let info = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
        let modes = try #require(info?["UIBackgroundModes"] as? [String])
        #expect(modes.contains("audio"))
        #expect(modes.contains("remote-notification"))
    }

    @Test func notificationTapWaitsForTheBridgeAndReachesTheOriginalConversationOnce() throws {
        let context = try #require(JSContext())
        context.evaluateScript("""
        var window = this;
        window.top = window;
        window.location = { href: "https://example.org/" };
        var document = { readyState: "complete", documentElement: null, body: null, head: null };
        window.setTimeout = function () { return 0; };
        window.clearTimeout = function () {};
        var opened = [];
        """)
        let tap = NativeBridgeScript.makeNotificationClickDispatchScript(
            payloadJSON: #"{"sessionId":"original-42"}"#
        )
        // While WebKit restores a suspended document there may be no bridge yet.
        #expect(context.evaluateScript(tap)?.toBool() == false)
        context.evaluateScript(NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Mac",
            allowedOrigins: [try #require(Origin.parse("https://example.org"))]
        ))
        #expect(context.exception == nil)
        #expect(context.evaluateScript(tap)?.toBool() == true)
        context.evaluateScript("""
        var subscribe = window.__codexhostMobileNotifications.onNotificationClick;
        var dispose = subscribe(function (tap) { opened.push(tap.sessionId); });
        dispose();
        subscribe(function (tap) { opened.push(tap.sessionId); });
        """)
        #expect(context.exception == nil)
        #expect(context.evaluateScript("opened.join(',')")?.toString() == "original-42")
        let next = NativeBridgeScript.makeNotificationClickDispatchScript(
            payloadJSON: #"{"sessionId":"next-43"}"#
        )
        #expect(context.evaluateScript(next)?.toBool() == true)
        #expect(context.evaluateScript("opened.join(',')")?.toString() == "original-42,next-43")
    }
}
