import CoreGraphics
import Foundation
import Testing
@testable import CodexHostCore

@Suite("Native Header Chrome")
struct NativeHeaderChromeTests {
    @Test func parsesFullLeadingAndTwoButtonTrailingState() {
        let body: [String: Any] = [
            "action": "updateHeaderChrome",
            "state": [
                "visible": true,
                "leading": [
                    "visible": true,
                    "rect": ["x": 12.0, "y": 63.0, "width": 36.0, "height": 36.0],
                    "indicator": "done",
                    "label": "Open sidebar",
                ],
                "trailing": [
                    "visible": true,
                    "rect": ["x": 307.0, "y": 63.0, "width": 74.0, "height": 36.0],
                    "buttons": [
                        [
                            "id": "newSession",
                            "label": "New session",
                            "disabled": false,
                            "active": false,
                        ],
                        [
                            "id": "rightSidebar",
                            "label": "Open right sidebar",
                            "disabled": true,
                            "active": true,
                        ],
                    ],
                ],
            ],
        ]

        let parsed = NativeHeaderChromeParser.parse(body)
        #expect(parsed != nil)
        #expect(parsed?.visible == true)
        #expect(parsed?.leading == NativeHeaderChromeLeading(
            rect: NativeHeaderChromeRect(x: 12, y: 63, width: 36, height: 36),
            indicator: .done,
            label: "Open sidebar"
        ))
        #expect(parsed?.trailing == NativeHeaderChromeTrailing(
            rect: NativeHeaderChromeRect(x: 307, y: 63, width: 74, height: 36),
            buttons: [
                NativeHeaderChromeTrailingButton(
                    id: .newSession,
                    label: "New session",
                    disabled: false,
                    active: false
                ),
                NativeHeaderChromeTrailingButton(
                    id: .rightSidebar,
                    label: "Open right sidebar",
                    disabled: true,
                    active: true
                ),
            ]
        ))
    }

    @Test func parsesSingleButtonTrailingAndWarningIndicator() {
        let statePayload: [String: Any] = [
            "visible": true,
            "leading": [
                "visible": true,
                "rect": ["x": 12, "y": 60, "width": 36, "height": 36],
                "indicator": "warning",
                "label": "   ",
            ],
            "trailing": [
                "visible": true,
                "rect": ["x": 345, "y": 60, "width": 36, "height": 36],
                "buttons": [
                    ["id": "newSession", "label": "新建对话"],
                ],
            ],
        ]

        let parsed = NativeHeaderChromeParser.parse(statePayload)
        #expect(parsed?.visible == true)
        #expect(parsed?.leading?.indicator == .warning)
        #expect(parsed?.leading?.label == "Open sidebar")
        #expect(parsed?.trailing?.buttons.count == 1)
        #expect(parsed?.trailing?.buttons.first == NativeHeaderChromeTrailingButton(
            id: .newSession,
            label: "新建对话",
            disabled: false,
            active: false
        ))
    }

    @Test func normalizesHiddenAndInvisibleControlsToHidden() {
        let hiddenBody: [String: Any] = [
            "action": "updateHeaderChrome",
            "state": [
                "visible": false,
                "leading": [
                    "visible": true,
                    "rect": ["x": 12, "y": 63, "width": 36, "height": 36],
                ],
            ],
        ]
        #expect(NativeHeaderChromeParser.parse(hiddenBody) == .hidden)

        let nullStateBody: [String: Any] = [
            "action": "updateHeaderChrome",
            "state": NSNull(),
        ]
        #expect(NativeHeaderChromeParser.parse(nullStateBody) == .hidden)

        let noVisibleSlots: [String: Any] = [
            "visible": true,
            "leading": [
                "visible": false,
                "rect": ["x": 12, "y": 63, "width": 36, "height": 36],
            ],
            "trailing": [
                "visible": true,
                "rect": ["x": 307, "y": 63, "width": 74, "height": 36],
                "buttons": [],
            ],
        ]
        #expect(NativeHeaderChromeParser.parse(noVisibleSlots) == .hidden)
    }

    @Test func rejectsInvalidRectsUnknownIndicatorsAndDeduplicatesButtons() {
        let body: [String: Any] = [
            "visible": true,
            "leading": [
                "visible": true,
                "rect": ["x": 12.0, "y": 63.0, "width": 12.0, "height": 36.0],
                "indicator": "invalid",
            ],
            "trailing": [
                "visible": true,
                "rect": ["x": 307.0, "y": 63.0, "width": 74.0, "height": 36.0],
                "buttons": [
                    ["id": "unknownAction", "label": "Nope"],
                    ["id": "rightSidebar", "label": "Right"],
                    ["id": "rightSidebar", "label": "Duplicate Right"],
                    ["id": "newSession", "label": "New"],
                ],
            ],
        ]

        let parsed = NativeHeaderChromeParser.parse(body)
        #expect(parsed?.visible == true)
        #expect(parsed?.leading == nil)
        #expect(parsed?.trailing?.buttons.map(\.id) == [.rightSidebar, .newSession])

        let hugeAndNonFinite: [String: Any] = [
            "visible": true,
            "leading": [
                "visible": true,
                "rect": ["x": 12.0, "y": 63.0, "width": 9_999.0, "height": 36.0],
                "indicator": NSNull(),
            ],
            "trailing": [
                "visible": true,
                "rect": ["x": Double.nan, "y": 63.0, "width": 74.0, "height": 36.0],
                "buttons": [["id": "newSession"]],
            ],
        ]
        #expect(NativeHeaderChromeParser.parse(hugeAndNonFinite) == .hidden)

        let unknownIndicatorOnValidLeading: [String: Any] = [
            "visible": true,
            "leading": [
                "visible": true,
                "rect": ["x": 12.0, "y": 63.0, "width": 36.0, "height": 36.0],
                "indicator": "error",
            ],
        ]
        let validWithUnknownIndicator = NativeHeaderChromeParser.parse(unknownIndicatorOnValidLeading)
        #expect(validWithUnknownIndicator?.visible == true)
        #expect(validWithUnknownIndicator?.leading?.indicator == nil)

        #expect(NativeHeaderChromeParser.parse(["action": "updateHeaderChrome"]) == nil)
        #expect(NativeHeaderChromeParser.parse(["visible": 1]) == nil)
    }

    @Test func expandsHitRectsToMinimumAppleHIGSizeAndEmptiesWhenHidden() {
        let state = NativeHeaderChromeState(
            visible: true,
            leading: NativeHeaderChromeLeading(
                rect: NativeHeaderChromeRect(x: 12, y: 63, width: 36, height: 36)
            ),
            trailing: NativeHeaderChromeTrailing(
                rect: NativeHeaderChromeRect(x: 307, y: 63, width: 74, height: 36),
                buttons: [
                    NativeHeaderChromeTrailingButton(id: .newSession),
                    NativeHeaderChromeTrailingButton(id: .rightSidebar),
                ]
            )
        )

        let rects = state.hitRects()
        #expect(rects.count == 2)
        #expect(rects[0] == CGRect(x: 8, y: 59, width: 44, height: 44))
        #expect(rects[1] == CGRect(x: 307, y: 59, width: 74, height: 44))
        #expect(NativeHeaderChromeState.hidden.hitRects().isEmpty)
    }

    @Test func bridgeScriptInjectsHeaderChromeAndFormatsDispatchScript() {
        let origin = Origin.parse("https://app.chost.dev")!
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Mac",
            allowedOrigins: [origin]
        )

        #expect(script.contains("__codexhostNativeHeaderChrome"))
        #expect(script.contains("version: 1"))
        #expect(script.contains("platform: \"ios\""))
        #expect(script.contains("hideSafe: true"))
        #expect(script.contains("action: \"updateHeaderChrome\""))
        #expect(script.contains("__codexhostDispatchHeaderChromeAction"))
        #expect(script.contains("__codexhostDispatchHeaderChromeTransition"))
        #expect(script.contains("onTransitionState"))

        let dispatch = NativeBridgeScript.makeHeaderChromeActionDispatchScript(actionId: "newSession")
        #expect(
            dispatch
                == "window.__codexhostDispatchHeaderChromeAction && window.__codexhostDispatchHeaderChromeAction({id:\"newSession\"});"
        )
        #expect(
            NativeBridgeScript.makeHeaderChromeTransitionStateScript(suspended: true)
                == "window.__codexhostDispatchHeaderChromeTransition && window.__codexhostDispatchHeaderChromeTransition({suspended:true});"
        )
        #expect(
            NativeBridgeScript.makeHeaderChromeTransitionStateScript(suspended: false)
                == "window.__codexhostDispatchHeaderChromeTransition && window.__codexhostDispatchHeaderChromeTransition({suspended:false});"
        )
        let resync = NativeBridgeScript.makeHeaderChromeResyncScript()
        #expect(resync.contains("codexhost:native-header-chrome-resync"))
        #expect(resync.contains("new Event(\"resize\")"))
        #expect(NativeHeaderChromeAction.leftSidebar.rawValue == "toggleLeftSidebar")
        #expect(NativeHeaderChromeAction.newSession.rawValue == "newSession")
        #expect(NativeHeaderChromeAction.rightSidebar.rawValue == "rightSidebar")
    }
}
