import Foundation
import Testing
@testable import CodexHostCore

@Suite("Native Settings Index")
struct NativeSettingsIndexTests {
    private let body: [String: Any] = [
        "action": "presentSettings",
        "sectionId": "codexhost-updates",
        "presentation": "p1",
        "index": [
            "title": "Settings",
            "searchPlaceholder": "Search settings",
            "searchEmpty": "No matching settings",
            "groups": [
                [
                    "key": "preferences",
                    "label": "Preferences",
                    "rows": [
                        ["id": "appearance", "label": "Appearance", "icon": "appearance", "keywords": ["theme", "dark", 3]],
                        ["id": "general", "label": "General", "icon": "settings", "badge": false],
                        ["id": "", "label": "Dropped"],
                        ["id": "appearance", "label": "Duplicate"],
                    ],
                ],
                ["key": "empty", "label": "Empty", "rows": [["label": "No id"]]],
                ["key": "preferences", "label": "Extensions", "rows": [["id": "ext", "label": "Ext"]]],
                [
                    "key": "system",
                    "label": "System",
                    "rows": [["id": "codexhost-updates", "label": "Updates", "icon": "updates", "badge": true]],
                ],
            ],
        ],
    ]

    @Test func parsesGroupsAndDropsInvalidRows() throws {
        let index = try #require(NativeSettingsIndexParser.parse(body))
        #expect(index.title == "Settings")
        #expect(index.groups.map(\.key) == ["preferences", "preferences-2", "system"])
        #expect(index.groups[0].rows.map(\.id) == ["appearance", "general"])
        #expect(index.groups[0].rows[0].keywords == ["theme", "dark"])
        #expect(index.groups[2].rows[0].badge)
        let request = try #require(NativeSettingsIndexParser.parseRequest(body))
        #expect(request.sectionID == "codexhost-updates")
        #expect(request.presentation == "p1")
        var noPresentation = body
        noPresentation["presentation"] = nil
        #expect(NativeSettingsIndexParser.parseRequest(noPresentation) == nil)
        var unknown = body
        unknown["sectionId"] = "missing"
        #expect(NativeSettingsIndexParser.initialSectionID(unknown, in: index) == nil)
    }

    @Test func rejectsPayloadWithoutTitleOrRows() {
        #expect(NativeSettingsIndexParser.parse(["index": ["title": "", "groups": []]]) == nil)
        #expect(NativeSettingsIndexParser.parse(["index": ["title": "Settings", "groups": [["rows": []]]]]) == nil)
    }

    @Test func searchMatchesEveryTokenAcrossLabelsAndKeywords() throws {
        let index = try #require(NativeSettingsIndexParser.parse(body))
        #expect(index.filtered(by: "  ").map(\.key) == ["preferences", "preferences-2", "system"])
        #expect(index.filtered(by: "DARK").flatMap { $0.rows.map(\.id) } == ["appearance"])
        #expect(index.filtered(by: "preferences gen").flatMap { $0.rows.map(\.id) } == ["general"])
        #expect(index.filtered(by: "theme updates").isEmpty)
    }

    @Test func settingsEventScriptEscapesIds() {
        let script = NativeBridgeScript.makeSettingsEventDispatchScript(.select("a\"b", presentation: "p2"))
        #expect(script.contains("id:\"a\\\"b\",presentation:\"p2\""))
        #expect(NativeBridgeScript.makeSettingsEventDispatchScript(.back(presentation: nil)).contains("{type:\"back\"}"))
        #expect(
            NativeBridgeScript.makeSettingsEventDispatchScript(.dismissed(presentation: "p1"))
                .contains("type:\"dismissed\",presentation:\"p1\"")
        )
        #expect(!NativeBridgeScript.makeDocumentStartScript(initialHostName: "", allowedOrigins: [])
            .contains("__codexhostMobileSettings"))
        #expect(NativeBridgeScript.makeDocumentStartScript(initialHostName: "", allowedOrigins: [], enableNativeSettings: true)
            .contains("__codexhostMobileSettings"))
    }
}
