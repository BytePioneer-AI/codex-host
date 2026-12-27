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
        var opened = [], reports = [];
        window.webkit = {messageHandlers: {codexhostNotifications: {
          postMessage: function (msg) { reports.push(msg); }
        }}};
        """)
        let tap = NativeBridgeScript.makeNotificationClickDispatchScript(
            payloadJSON: #"{"sessionId":"original-42","deliveryId":"first"}"#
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
        var receipt;
        var dispose = subscribe(function (tap, report) { opened.push(tap.sessionId); receipt = report; }, "receipts:v2");
        dispose();
        subscribe(function (tap) { opened.push(tap.sessionId); });
        """)
        #expect(context.exception == nil)
        #expect(context.evaluateScript("opened.join(',')")?.toString() == "original-42")
        #expect(context.evaluateScript("reports.length")?.toInt32() == 0)
        context.evaluateScript("receipt('received'); receipt('retry');")
        #expect(context.evaluateScript("reports.length")?.toInt32() == 0)
        context.evaluateScript("receipt('opened'); receipt('cancelled');")
        #expect(context.exception == nil)
        #expect(context.evaluateScript("reports.length")?.toInt32() == 1)
        #expect(context.evaluateScript("reports[0].action")?.toString() == "notificationClickReceipt")
        #expect(context.evaluateScript("reports[0].deliveryId")?.toString() == "first")
        #expect(context.evaluateScript("reports[0].result")?.toString() == "opened")
        let next = NativeBridgeScript.makeNotificationClickDispatchScript(
            payloadJSON: #"{"sessionId":"next-43","deliveryId":"next"}"#
        )
        #expect(context.evaluateScript(next)?.toBool() == true)
        #expect(context.evaluateScript("opened.join(',')")?.toString() == "original-42,next-43")
        context.evaluateScript("""
        var update = window.__codexhostMobileNotifications.updateForegroundState;
        update({ activeSessionId: "other" });
        update({ activeSessionId: "next-43" });
        update({ activeSessionId: "next-43" });
        """)
        #expect(context.evaluateScript("reports.filter(function (m) { return m.deliveryId === 'next'; }).length")?.toInt32() == 1)
    }
}
