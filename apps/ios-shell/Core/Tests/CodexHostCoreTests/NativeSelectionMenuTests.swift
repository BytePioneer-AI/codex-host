import Foundation
import Testing
@testable import CodexHostCore

@Suite("Native Selection Menu")
struct NativeSelectionMenuTests {
    @Test func keepsValidItemsInOrderAndDropsMalformedOnes() {
        let body: [String: Any] = [
            "action": "updateSelectionMenu",
            "items": [
                ["id": "add-to-chat", "label": "  Add to chat "],
                ["id": "", "label": "No id"],
                ["id": "blank", "label": "   "],
                ["id": "add-to-chat", "label": "Duplicate"],
                "not an object",
                ["id": "comment", "label": String(repeating: "x", count: 80)],
            ],
        ]

        let items = NativeSelectionMenuParser.parse(body)

        #expect(items.map(\.id) == ["add-to-chat", "comment"])
        #expect(items[0].title == "Add to chat")
        #expect(items[1].title.count == NativeSelectionMenuParser.maxTitleLength)
    }

    @Test func clearsOnMissingOrEmptyItemsAndCapsTheCount() {
        #expect(NativeSelectionMenuParser.parse(["action": "updateSelectionMenu"]).isEmpty)
        #expect(NativeSelectionMenuParser.parse(["items": []]).isEmpty)
        let many = (0..<10).map { ["id": "a\($0)", "label": "A\($0)"] }
        #expect(NativeSelectionMenuParser.parse(["items": many]).count == NativeSelectionMenuParser.maxItems)
    }

    @Test func bridgeScriptInstallsTheMenuAndDispatchEscapesIds() {
        let script = NativeBridgeScript.makeDocumentStartScript(initialHostName: "Mac", allowedOrigins: [])
        #expect(script.contains("__codexhostNativeSelectionMenu"))
        #expect(script.contains("updateSelectionMenu"))
        let dispatch = NativeBridgeScript.makeSelectionMenuActionDispatchScript(actionId: "a\"b")
        #expect(dispatch.contains("{id:\"a\\\"b\"}"))
    }
}
