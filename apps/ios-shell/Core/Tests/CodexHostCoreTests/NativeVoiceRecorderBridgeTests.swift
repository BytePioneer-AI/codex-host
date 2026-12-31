import Foundation
import JavaScriptCore
import Testing
@testable import CodexHostCore

@Suite("Native Voice Recorder Bridge")
struct NativeVoiceRecorderBridgeTests {
    @Test func documentStartScriptInjectsFrozenVoiceRecorderBridge() throws {
        let origin = Origin.parse("http://192.168.1.20:4400")!
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Local Mac",
            allowedOrigins: [origin]
        )

        #expect(script.contains("__codexhostMobileVoiceRecorder"))
        #expect(script.contains("__codexhostDispatchVoiceRecorderEvent"))
        #expect(script.contains("action: \"voiceRecorderStart\""))
        #expect(script.contains("action: \"voiceRecorderStop\""))
        #expect(script.contains("action: \"voiceRecorderCancel\""))

        let context = JSContext()!
        context.evaluateScript("""
        var window = this;
        window.top = window;
        window.location = { href: "http://192.168.1.20:4400/" };
        window.setTimeout = function () { return 0; };
        window.clearTimeout = function () {};
        var document = { readyState: "complete", documentElement: null, body: null, head: null };
        var postedMessages = [];
        window.webkit = {
          messageHandlers: {
            codexhostHostSwitcher: {
              postMessage: function (payload) {
                postedMessages.push(JSON.parse(JSON.stringify(payload)));
              }
            }
          }
        };
        """)
        context.evaluateScript(script)
        #expect(context.exception == nil)

        let bridgeCheck = context.evaluateScript("""
        (function () {
          var desc = Object.getOwnPropertyDescriptor(window, "__codexhostMobileVoiceRecorder");
          var b = window.__codexhostMobileVoiceRecorder;
          return {
            exists: !!b,
            version: b && b.version,
            frozen: Object.isFrozen(b),
            writable: desc && desc.writable,
            configurable: desc && desc.configurable,
            enumerable: desc && desc.enumerable
          };
        })()
        """)?.toDictionary()

        #expect(bridgeCheck?["exists"] as? Bool == true)
        #expect(bridgeCheck?["version"] as? Int == 1)
        #expect(bridgeCheck?["frozen"] as? Bool == true)
        #expect(bridgeCheck?["writable"] as? Bool == false)
        #expect(bridgeCheck?["configurable"] as? Bool == false)
        #expect(bridgeCheck?["enumerable"] as? Bool == true)

        context.evaluateScript("""
        var results = { startOk: false, startErrCode: "", startErrIsError: false, stopRes: null, cancelOk: false };
        var levels = [];
        var finished = [];
        var removeFinished = window.__codexhostMobileVoiceRecorder.onCaptureFinished(function (seconds) {
          finished.push(seconds);
        });
        var errors = [];
        var unsubLevel = window.__codexhostMobileVoiceRecorder.onLevel(function (lvl) {
          levels.push(lvl);
        });
        window.__codexhostMobileVoiceRecorder.onLevel(function () {
          throw new Error("listener boom");
        });
        var unsubError = window.__codexhostMobileVoiceRecorder.onError(function (err) {
          errors.push(err);
        });
        window.__codexhostMobileVoiceRecorder.onError(function () {
          throw new Error("error listener boom");
        });

        window.__codexhostMobileVoiceRecorder.start().then(function () {
          results.startOk = true;
        });
        window.__codexhostMobileVoiceRecorder.start({ audioFormat: "wav" }).catch(function (err) {
          results.startErrCode = err && err.code;
          results.startErrIsError = err instanceof Error;
        });
        window.__codexhostMobileVoiceRecorder.stop().then(function (res) {
          results.stopRes = res;
        });
        window.__codexhostMobileVoiceRecorder.cancel().then(function () {
          results.cancelOk = true;
        });
        """)
        #expect(context.exception == nil)

        let messages = context.evaluateScript("postedMessages")?.toArray() as? [[String: Any]] ?? []
        try #require(messages.count == 4)
        #expect(messages[0]["action"] as? String == "voiceRecorderStart")
        #expect(messages[0]["audioFormat"] as? String == "native")
        #expect(messages[1]["action"] as? String == "voiceRecorderStart")
        #expect(messages[1]["audioFormat"] as? String == "wav")
        #expect(messages[2]["action"] as? String == "voiceRecorderStop")
        #expect(messages[3]["action"] as? String == "voiceRecorderCancel")

        let req0 = messages[0]["requestId"] as! String
        let req1 = messages[1]["requestId"] as! String
        let req2 = messages[2]["requestId"] as! String
        let req3 = messages[3]["requestId"] as! String

        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"startResult","requestId":"\#(req0)","ok":true}"#
            )
        )
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"startResult","requestId":"\#(req1)","ok":false,"code":"busy","message":"Already recording"}"#
            )
        )
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"stopResult","requestId":"\#(req2)","ok":true,"audioBase64":"QUJD","mimeType":"audio/wav"}"#
            )
        )
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"cancelResult","requestId":"\#(req3)","ok":true}"#
            )
        )
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"level","level":1.8}"#
            )
        )
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"level","level":-0.5}"#
            )
        )
        let finished = NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
            payloadJSON: #"{"type":"captureFinished","seconds":7}"#
        )
        context.evaluateScript(finished)
        context.evaluateScript("removeFinished(); removeFinished();")
        context.evaluateScript(finished)
        #expect(context.evaluateScript("finished.join(',')")?.toString() == "7")
        context.evaluateScript("unsubLevel(); unsubLevel();")
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"level","level":0.4}"#
            )
        )
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"error","code":"interrupted","message":"Phone \"call\"\nline2"}"#
            )
        )
        context.evaluateScript("unsubError(); unsubError();")
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
                payloadJSON: #"{"type":"error","code":"record_failed","message":"ignored after unsub"}"#
            )
        )
        #expect(context.exception == nil)

        let results = context.evaluateScript("results")?.toDictionary()
        #expect(results?["startOk"] as? Bool == true)
        #expect(results?["startErrCode"] as? String == "busy")
        #expect(results?["startErrIsError"] as? Bool == true)
        let stopRes = results?["stopRes"] as? [String: Any]
        #expect(stopRes?["audioBase64"] as? String == "QUJD")
        #expect(stopRes?["mimeType"] as? String == "audio/wav")
        #expect(results?["cancelOk"] as? Bool == true)

        let levels = context.evaluateScript("levels")?.toArray() as? [Double]
        #expect(levels == [1.0, 0.0])

        let errors = context.evaluateScript("errors")?.toArray() as? [[String: Any]]
        #expect(errors?.count == 1)
        #expect(errors?.first?["code"] as? String == "interrupted")
        #expect(errors?.first?["message"] as? String == "Phone \"call\"\nline2")
    }

    @Test func voiceRecorderEventDispatchScriptEscapesSpecialCharactersAndBlocksInjection() {
        let payloadWithSpecialChars = #"{"type":"error","code":"record_failed","message":"quote \" backslash \\ line1\nsep"# + "\u{2028}\u{2029}</script>\"}"
        let dispatchScript = NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
            payloadJSON: payloadWithSpecialChars
        )

        #expect(dispatchScript.contains("__codexhostDispatchVoiceRecorderEvent"))
        #expect(dispatchScript.contains("JSON.parse("))
        #expect(!dispatchScript.contains("\u{2028}"))
        #expect(!dispatchScript.contains("\u{2029}"))
        #expect(dispatchScript.contains("\\u2028"))
        #expect(dispatchScript.contains("\\u2029"))

        // Malicious payload attempting to break out of the call must not execute.
        let context = JSContext()!
        context.evaluateScript("""
        var window = this;
        var pwned = false;
        var received = null;
        window.__codexhostDispatchVoiceRecorderEvent = function (payload) {
          received = payload;
        };
        """)
        let injectionAttempt = "}); pwned = true; ({"
        let injectionScript = NativeBridgeScript.makeVoiceRecorderEventDispatchScript(
            payloadJSON: injectionAttempt
        )
        context.evaluateScript(injectionScript)
        #expect(context.exception == nil)
        #expect(context.evaluateScript("pwned")?.toBool() == false)
        #expect(context.evaluateScript("received")?.isNull == true)

        // Valid JSON with quotes, backslashes, newlines, and line/paragraph separators round-trips cleanly.
        let validPayload = #"{"type":"error","code":"interrupted","message":"a\"b\\c\nd"# + "\u{2028}\u{2029}\"}"
        context.evaluateScript(
            NativeBridgeScript.makeVoiceRecorderEventDispatchScript(payloadJSON: validPayload)
        )
        #expect(context.exception == nil)
        let received = context.evaluateScript("received")?.toDictionary()
        #expect(received?["type"] as? String == "error")
        #expect(received?["code"] as? String == "interrupted")
        #expect(received?["message"] as? String == "a\"b\\c\nd\u{2028}\u{2029}")
    }
}
