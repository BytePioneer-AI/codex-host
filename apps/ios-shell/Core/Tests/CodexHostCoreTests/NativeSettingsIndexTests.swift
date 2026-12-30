import Foundation
import Testing
@testable import CodexHostCore

@Suite("Native Settings Index")
struct NativeSettingsIndexTests {
    private let body: [String: Any] = [
        "action": "presentSettings",
        "sectionId": "codexhost-updates",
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
        #expect(index.groups.map(\.key) == ["preferences", "system"])
        #expect(index.groups[0].rows.map(\.id) == ["appearance", "general"])
        #expect(index.groups[0].rows[0].keywords == ["theme", "dark"])
        #expect(index.groups[1].rows[0].badge)
        #expect(NativeSettingsIndexParser.initialSectionID(body, in: index) == "codexhost-updates")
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
        #expect(index.filtered(by: "  ").map(\.key) == ["preferences", "system"])
        #expect(index.filtered(by: "DARK").flatMap { $0.rows.map(\.id) } == ["appearance"])
        #expect(index.filtered(by: "preferences gen").flatMap { $0.rows.map(\.id) } == ["general"])
        #expect(index.filtered(by: "theme updates").isEmpty)
    }

    @Test func settingsEventScriptEscapesIds() {
        let script = NativeBridgeScript.makeSettingsEventDispatchScript(.select("a\"b"))
        #expect(script.contains("id:\"a\\\"b\""))
        #expect(NativeBridgeScript.makeSettingsEventDispatchScript(.dismissed).contains("type:\"dismissed\""))
    }
}
