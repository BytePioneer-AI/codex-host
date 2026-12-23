import CoreGraphics
import Foundation

public enum NativeHeaderChromeAction: String, Equatable, Hashable, Sendable {
    case leftSidebar = "toggleLeftSidebar"
    case newSession
    case rightSidebar
}

public enum NativeHeaderChromeIndicator: String, Equatable, Hashable, Sendable {
    case warning
    case done
}

public enum NativeHeaderChromeTrailingButtonID: String, Equatable, Hashable, Sendable {
    case newSession
    case rightSidebar

    public var action: NativeHeaderChromeAction {
        switch self {
        case .newSession:
            return .newSession
        case .rightSidebar:
            return .rightSidebar
        }
    }

    public var defaultLabel: String {
        switch self {
        case .newSession:
            return "New session"
        case .rightSidebar:
            return "Open right sidebar"
        }
    }
}

public struct NativeHeaderChromeRect: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var cgRect: CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }

    public var midX: CGFloat {
        CGFloat(x + width / 2.0)
    }

    public var midY: CGFloat {
        CGFloat(y + height / 2.0)
    }

    public func expandedHitRect(minTargetSize: CGFloat = 44) -> CGRect {
        let floorSize = max(0, minTargetSize)
        let targetWidth = max(CGFloat(width), floorSize)
        let targetHeight = max(CGFloat(height), floorSize)
        return CGRect(
            x: midX - targetWidth / 2.0,
            y: midY - targetHeight / 2.0,
            width: targetWidth,
            height: targetHeight
        )
    }
}

public struct NativeHeaderChromeLeading: Equatable, Sendable {
    public let rect: NativeHeaderChromeRect
    public let indicator: NativeHeaderChromeIndicator?
    public let label: String
    public let explicitLabel: String?

    public init(
        rect: NativeHeaderChromeRect,
        indicator: NativeHeaderChromeIndicator? = nil,
        label: String? = nil
    ) {
        self.rect = rect
        self.indicator = indicator
        let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.explicitLabel = trimmed.isEmpty ? nil : trimmed
        self.label = trimmed.isEmpty ? "Open sidebar" : trimmed
    }
}

public struct NativeHeaderChromeTrailingButton: Equatable, Hashable, Sendable, Identifiable {
    public let id: NativeHeaderChromeTrailingButtonID
    public let label: String
    public let explicitLabel: String?
    public let disabled: Bool
    public let active: Bool

    public init(
        id: NativeHeaderChromeTrailingButtonID,
        label: String? = nil,
        disabled: Bool = false,
        active: Bool = false
    ) {
        self.id = id
        let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.explicitLabel = trimmed.isEmpty ? nil : trimmed
        self.label = trimmed.isEmpty ? id.defaultLabel : trimmed
        self.disabled = disabled
        self.active = active
    }
}

public struct NativeHeaderChromeTrailing: Equatable, Sendable {
    public let rect: NativeHeaderChromeRect
    public let buttons: [NativeHeaderChromeTrailingButton]

    public init(rect: NativeHeaderChromeRect, buttons: [NativeHeaderChromeTrailingButton]) {
        self.rect = rect
        self.buttons = buttons
    }
}

public struct NativeHeaderChromeState: Equatable, Sendable {
    public let visible: Bool
    public let leading: NativeHeaderChromeLeading?
    public let trailing: NativeHeaderChromeTrailing?

    public static let hidden = NativeHeaderChromeState(visible: false, leading: nil, trailing: nil)

    public init(
        visible: Bool,
        leading: NativeHeaderChromeLeading? = nil,
        trailing: NativeHeaderChromeTrailing? = nil
    ) {
        if !visible || (leading == nil && trailing == nil) {
            self.visible = false
            self.leading = nil
            self.trailing = nil
        } else {
            self.visible = true
            self.leading = leading
            self.trailing = trailing
        }
    }

    public func hitRects(minTargetSize: CGFloat = 44) -> [CGRect] {
        guard visible else { return [] }
        var rects: [CGRect] = []
        if let leading {
            rects.append(leading.rect.expandedHitRect(minTargetSize: minTargetSize))
        }
        if let trailing {
            rects.append(trailing.rect.expandedHitRect(minTargetSize: minTargetSize))
        }
        return rects
    }
}

public enum NativeHeaderChromeParser {
    private static let minDimension: Double = 16.0
    private static let maxWidth: Double = 512.0
    private static let maxHeight: Double = 128.0
    private static let minCoordinate: Double = -64.0
    private static let maxCoordinate: Double = 4096.0
    private static let maxTrailingButtons = 2

    public static func parse(_ body: [String: Any]) -> NativeHeaderChromeState? {
        let stateDict: [String: Any]
        if let nested = body["state"] {
            if nested is NSNull {
                return .hidden
            }
            guard let dict = nested as? [String: Any] else {
                return nil
            }
            stateDict = dict
        } else {
            stateDict = body
        }

        guard let visible = parseBool(stateDict["visible"]) else {
            return nil
        }
        if !visible {
            return .hidden
        }

        let leading = parseLeading(stateDict["leading"])
        let trailing = parseTrailing(stateDict["trailing"])
        return NativeHeaderChromeState(visible: true, leading: leading, trailing: trailing)
    }

    private static func parseLeading(_ raw: Any?) -> NativeHeaderChromeLeading? {
        guard let dict = raw as? [String: Any],
              parseBool(dict["visible"]) == true,
              let rect = parseRect(dict["rect"]) else {
            return nil
        }
        let indicator: NativeHeaderChromeIndicator?
        if let rawIndicator = dict["indicator"] as? String {
            indicator = NativeHeaderChromeIndicator(rawValue: rawIndicator)
        } else {
            indicator = nil
        }
        let label = dict["label"] as? String
        return NativeHeaderChromeLeading(rect: rect, indicator: indicator, label: label)
    }

    private static func parseTrailing(_ raw: Any?) -> NativeHeaderChromeTrailing? {
        guard let dict = raw as? [String: Any],
              parseBool(dict["visible"]) == true,
              let rect = parseRect(dict["rect"]),
              let rawButtons = dict["buttons"] as? [[String: Any]] else {
            return nil
        }

        var buttons: [NativeHeaderChromeTrailingButton] = []
        var seen = Set<NativeHeaderChromeTrailingButtonID>()
        for rawButton in rawButtons {
            guard buttons.count < maxTrailingButtons else { break }
            guard let rawId = rawButton["id"] as? String,
                  let buttonId = NativeHeaderChromeTrailingButtonID(rawValue: rawId),
                  seen.insert(buttonId).inserted else {
                continue
            }
            let label = rawButton["label"] as? String
            let disabled = parseBool(rawButton["disabled"]) ?? false
            let active = parseBool(rawButton["active"]) ?? false
            buttons.append(
                NativeHeaderChromeTrailingButton(
                    id: buttonId,
                    label: label,
                    disabled: disabled,
                    active: active
                )
            )
        }

        guard !buttons.isEmpty else {
            return nil
        }
        return NativeHeaderChromeTrailing(rect: rect, buttons: buttons)
    }

    private static func parseRect(_ raw: Any?) -> NativeHeaderChromeRect? {
        guard let dict = raw as? [String: Any],
              let x = parseDouble(dict["x"]),
              let y = parseDouble(dict["y"]),
              let width = parseDouble(dict["width"]),
              let height = parseDouble(dict["height"]) else {
            return nil
        }
        guard width >= minDimension,
              height >= minDimension,
              width <= maxWidth,
              height <= maxHeight,
              x >= minCoordinate,
              x <= maxCoordinate,
              y >= minCoordinate,
              y <= maxCoordinate else {
            return nil
        }
        return NativeHeaderChromeRect(x: x, y: y, width: width, height: height)
    }

    private static func parseBool(_ raw: Any?) -> Bool? {
        guard let raw else { return nil }
        if let number = raw as? NSNumber {
            guard CFGetTypeID(number) == CFBooleanGetTypeID() else {
                return nil
            }
            return number.boolValue
        }
        return raw as? Bool
    }

    private static func parseDouble(_ raw: Any?) -> Double? {
        guard let raw else { return nil }
        if let number = raw as? NSNumber {
            guard CFGetTypeID(number) != CFBooleanGetTypeID() else {
                return nil
            }
            let value = number.doubleValue
            return value.isFinite ? value : nil
        }
        if let value = raw as? Double {
            return value.isFinite ? value : nil
        }
        if let value = raw as? CGFloat {
            let doubleValue = Double(value)
            return doubleValue.isFinite ? doubleValue : nil
        }
        if let value = raw as? Int {
            return Double(value)
        }
        return nil
    }
}
