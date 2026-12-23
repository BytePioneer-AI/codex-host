import Foundation

public struct WebChromeColor: Equatable, Sendable {
    public let red: UInt8
    public let green: UInt8
    public let blue: UInt8

    public init(red: UInt8, green: UInt8, blue: UInt8) {
        self.red = red
        self.green = green
        self.blue = blue
    }

    public static let defaultLight = WebChromeColor(red: 0xFF, green: 0xFF, blue: 0xFF)
    public static let defaultDark = WebChromeColor(red: 0x15, green: 0x15, blue: 0x17)

    public var relativeLuminance: Double {
        let r = Self.linearize(red)
        let g = Self.linearize(green)
        let b = Self.linearize(blue)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    private static func linearize(_ channel: UInt8) -> Double {
        let normalized = Double(channel) / 255.0
        if normalized <= 0.03928 {
            return normalized / 12.92
        }
        return pow((normalized + 0.055) / 1.055, 2.4)
    }
}

public enum WebChromeThemeSource: String, Equatable, Sendable {
    case system
    case light
    case dark

    public static func parse(_ raw: String?) -> WebChromeThemeSource? {
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty else {
            return nil
        }
        return WebChromeThemeSource(rawValue: normalized)
    }
}

public struct WebChromeTheme: Equatable, Sendable {
    public let backgroundColor: WebChromeColor
    public let lightSystemBars: Bool
    public let themeSource: WebChromeThemeSource

    public init(
        backgroundColor: WebChromeColor,
        lightSystemBars: Bool,
        themeSource: WebChromeThemeSource? = nil
    ) {
        self.backgroundColor = backgroundColor
        self.lightSystemBars = lightSystemBars
        self.themeSource = themeSource ?? (lightSystemBars ? .light : .dark)
    }
}

public enum WebChromeThemeParser {
    private static let lightLuminanceThreshold = 0.179

    private static let hexRegex = try! NSRegularExpression(
        pattern: "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"
    )
    private static let rgbCommaRegex = try! NSRegularExpression(
        pattern: "^rgba?\\(\\s*([^,\\s/]+)\\s*,\\s*([^,\\s/]+)\\s*,\\s*([^,\\s/]+)(?:\\s*,\\s*([^,\\s/]+))?\\s*\\)$",
        options: .caseInsensitive
    )
    private static let rgbSpaceRegex = try! NSRegularExpression(
        pattern: "^rgba?\\(\\s*([^,\\s/]+)\\s+([^,\\s/]+)\\s+([^,\\s/]+)(?:\\s*/\\s*([^,\\s/]+))?\\s*\\)$",
        options: .caseInsensitive
    )

    public static func parse(
        rawColor: String?,
        darkHint: Bool? = nil,
        themeSource: String? = nil
    ) -> WebChromeTheme? {
        let fallback: WebChromeColor?
        switch darkHint {
        case true?: fallback = .defaultDark
        case false?: fallback = .defaultLight
        case nil: fallback = nil
        }

        let trimmed = rawColor?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let parsed = trimmed.isEmpty ? nil : parseCssColor(trimmed, fallback: fallback)
        guard let opaque = parsed ?? fallback else { return nil }
        let lightBars = opaque.relativeLuminance > lightLuminanceThreshold
        let resolvedSource = WebChromeThemeSource.parse(themeSource) ?? (lightBars ? .light : .dark)
        return WebChromeTheme(
            backgroundColor: opaque,
            lightSystemBars: lightBars,
            themeSource: resolvedSource
        )
    }

    private static func parseCssColor(_ input: String, fallback: WebChromeColor?) -> WebChromeColor? {
        if input.caseInsensitiveCompare("transparent") == .orderedSame {
            return nil
        }
        if let rgba = parseHexColor(input) {
            return flatten(rgba, fallback: fallback)
        }
        if let rgba = parseRgbColor(input) {
            return flatten(rgba, fallback: fallback)
        }
        return nil
    }

    private struct RGBA {
        let r: UInt8
        let g: UInt8
        let b: UInt8
        let a: UInt8
    }

    private static func parseHexColor(_ input: String) -> RGBA? {
        let range = NSRange(input.startIndex..<input.endIndex, in: input)
        guard let match = hexRegex.firstMatch(in: input, range: range),
              let digitsRange = Range(match.range(at: 1), in: input) else {
            return nil
        }
        let digits = Array(input[digitsRange])
        switch digits.count {
        case 3:
            guard let r = expandNibble(digits[0]),
                  let g = expandNibble(digits[1]),
                  let b = expandNibble(digits[2]) else { return nil }
            return RGBA(r: r, g: g, b: b, a: 0xFF)
        case 4:
            guard let r = expandNibble(digits[0]),
                  let g = expandNibble(digits[1]),
                  let b = expandNibble(digits[2]),
                  let a = expandNibble(digits[3]) else { return nil }
            return RGBA(r: r, g: g, b: b, a: a)
        case 6:
            guard let r = UInt8(String(digits[0..<2]), radix: 16),
                  let g = UInt8(String(digits[2..<4]), radix: 16),
                  let b = UInt8(String(digits[4..<6]), radix: 16) else { return nil }
            return RGBA(r: r, g: g, b: b, a: 0xFF)
        case 8:
            guard let r = UInt8(String(digits[0..<2]), radix: 16),
                  let g = UInt8(String(digits[2..<4]), radix: 16),
                  let b = UInt8(String(digits[4..<6]), radix: 16),
                  let a = UInt8(String(digits[6..<8]), radix: 16) else { return nil }
            return RGBA(r: r, g: g, b: b, a: a)
        default:
            return nil
        }
    }

    private static func parseRgbColor(_ input: String) -> RGBA? {
        let range = NSRange(input.startIndex..<input.endIndex, in: input)
        let match = rgbCommaRegex.firstMatch(in: input, range: range)
            ?? rgbSpaceRegex.firstMatch(in: input, range: range)
        guard let match else { return nil }
        guard let rRange = Range(match.range(at: 1), in: input),
              let gRange = Range(match.range(at: 2), in: input),
              let bRange = Range(match.range(at: 3), in: input),
              let r = parseChannel(String(input[rRange])),
              let g = parseChannel(String(input[gRange])),
              let b = parseChannel(String(input[bRange])) else {
            return nil
        }
        let a: UInt8
        if match.range(at: 4).location != NSNotFound,
           let aRange = Range(match.range(at: 4), in: input) {
            guard let parsedAlpha = parseAlpha(String(input[aRange])) else { return nil }
            a = parsedAlpha
        } else {
            a = 0xFF
        }
        return RGBA(r: r, g: g, b: b, a: a)
    }

    private static func parseChannel(_ token: String) -> UInt8? {
        let value: Double
        if token.hasSuffix("%") {
            guard let pct = Double(token.dropLast()), pct.isFinite else { return nil }
            value = pct / 100.0 * 255.0
        } else {
            guard let num = Double(token), num.isFinite else { return nil }
            value = num
        }
        let clamped = min(max(value, 0.0), 255.0)
        return UInt8(Int(clamped.rounded()))
    }

    private static func parseAlpha(_ token: String) -> UInt8? {
        let alpha: Double
        if token.hasSuffix("%") {
            guard let pct = Double(token.dropLast()), pct.isFinite else { return nil }
            alpha = pct / 100.0
        } else {
            guard let num = Double(token), num.isFinite else { return nil }
            alpha = num
        }
        let clamped = min(max(alpha, 0.0), 1.0)
        return UInt8(clamping: Int((clamped * 255.0).rounded()))
    }

    private static func flatten(_ rgba: RGBA, fallback: WebChromeColor?) -> WebChromeColor? {
        if rgba.a == 0 { return nil }
        if rgba.a == 0xFF {
            return WebChromeColor(red: rgba.r, green: rgba.g, blue: rgba.b)
        }
        let backdrop = fallback ?? .defaultLight
        let alpha = Double(rgba.a) / 255.0
        let inv = 1.0 - alpha
        let r = UInt8(clamping: Int((Double(rgba.r) * alpha + Double(backdrop.red) * inv).rounded()))
        let g = UInt8(clamping: Int((Double(rgba.g) * alpha + Double(backdrop.green) * inv).rounded()))
        let b = UInt8(clamping: Int((Double(rgba.b) * alpha + Double(backdrop.blue) * inv).rounded()))
        return WebChromeColor(red: r, green: g, blue: b)
    }

    private static func expandNibble(_ ch: Character) -> UInt8? {
        guard let digit = UInt8(String(ch), radix: 16) else { return nil }
        return (digit << 4) | digit
    }
}
