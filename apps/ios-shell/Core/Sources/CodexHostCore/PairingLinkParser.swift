import Foundation

public struct PairingLink: Equatable, Sendable {
    public let origin: Origin
    public let token: String
    public let relayV2: RelayV2Profile?
    public let suggestedName: String?

    public init(
        origin: Origin,
        token: String,
        relayV2: RelayV2Profile? = nil,
        suggestedName: String? = nil
    ) {
        self.origin = origin
        self.token = token
        self.relayV2 = relayV2
        self.suggestedName = suggestedName
    }

    public var isRelayV2: Bool {
        relayV2 != nil
    }

    public var manualAddress: String {
        relayV2?.buildUrl(entryOrigin: origin, key: nil, name: suggestedName) ?? origin.address
    }

    public var defaultDisplayName: String {
        if let suggestedName {
            let clean = suggestedName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                return String(clean.prefix(Self.maxHostNameLength))
            }
        }
        guard let v2 = relayV2 else { return origin.socketHost }
        return "\(origin.socketHost) · \(v2.hostId.prefix(6))"
    }

    public static let maxHostNameLength = 80
}

public func isValidToken(_ token: String) -> Bool {
    guard !token.isEmpty, token.count <= 4096 else { return false }
    for scalar in token.unicodeScalars {
        if scalar == "\u{FFFD}" || isWhitespaceOrControl(scalar) {
            return false
        }
    }
    return true
}

private func isISOControl(_ scalar: UnicodeScalar) -> Bool {
    scalar.value <= 0x1F || (scalar.value >= 0x7F && scalar.value <= 0x9F)
}

private func isWhitespaceOrControl(_ scalar: UnicodeScalar) -> Bool {
    isISOControl(scalar) || CharacterSet.whitespacesAndNewlines.contains(scalar)
}

public enum PairingLinkParser {
    private static let officialWebEntryHost = "app.chost.dev"
    private static let officialRelayV2Url = "https://ws.chost.dev"
    private static let base32Alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")
    private static let tier1cPrefix = "2."
    private static let tier1cRawBytes = 48
    private static let tier1cHostBytes = 16

    private static let tier1cPayloadRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{64}$")
    private static let compactHostIdRegex = try! NSRegularExpression(pattern: "^[a-z2-7]{26}$")
    private static let v2HostIdRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,128}$")

    public static func parse(_ text: String, manualToken: String = "") -> PairingLink? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = manualToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let origin = Origin.parse(trimmed) else { return nil }
        guard let parts = splitUrlParts(trimmed) else { return nil }

        if let rawFragment = parts.rawFragment, !rawFragment.isEmpty {
            if isTier1CCompactCandidate(rawFragment) {
                return parseTier1CCompactRelayV2(
                    rawPath: parts.rawPath,
                    origin: origin,
                    rawFragment: rawFragment,
                    manualToken: trimmedToken
                )
            }
            if isCompactRelayV2Candidate(rawFragment) {
                return parseCompactRelayV2(
                    rawPath: parts.rawPath,
                    origin: origin,
                    rawFragment: rawFragment,
                    manualToken: trimmedToken
                )
            }
            guard let fields = parseFragmentFields(rawFragment) else { return nil }
            if fields["v"] != nil {
                return parseRelayV2(
                    rawPath: parts.rawPath,
                    origin: origin,
                    fields: fields,
                    manualToken: trimmedToken
                )
            }
            let fragmentToken = fields["token"]
            if !trimmedToken.isEmpty, let fragmentToken, trimmedToken != fragmentToken {
                return nil
            }
            let token = fragmentToken ?? trimmedToken
            guard isValidToken(token) else { return nil }
            return PairingLink(origin: origin, token: token)
        }

        guard isValidToken(trimmedToken) else { return nil }
        return PairingLink(origin: origin, token: trimmedToken)
    }

    private struct RawUrlParts {
        let rawPath: String
        let rawQuery: String?
        let rawFragment: String?
    }

    private static func splitUrlParts(_ text: String) -> RawUrlParts? {
        guard let schemeRange = text.range(of: "://") else { return nil }
        let afterScheme = text[schemeRange.upperBound...]
        let pathStart = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterScheme.endIndex
        let rest = String(afterScheme[pathStart...])

        let withoutFragment: String
        let rawFragment: String?
        if let hashIdx = rest.firstIndex(of: "#") {
            withoutFragment = String(rest[..<hashIdx])
            rawFragment = String(rest[rest.index(after: hashIdx)...])
        } else {
            withoutFragment = rest
            rawFragment = nil
        }

        let rawPath: String
        let rawQuery: String?
        if let qIdx = withoutFragment.firstIndex(of: "?") {
            rawPath = String(withoutFragment[..<qIdx])
            rawQuery = String(withoutFragment[withoutFragment.index(after: qIdx)...])
        } else {
            rawPath = withoutFragment
            rawQuery = nil
        }

        return RawUrlParts(rawPath: rawPath, rawQuery: rawQuery, rawFragment: rawFragment)
    }

    private static func parseFragmentFields(_ rawFragment: String) -> [String: String]? {
        var result: [String: String] = [:]
        for field in rawFragment.split(separator: "&", omittingEmptySubsequences: false) {
            if field.isEmpty { continue }
            let rawName: String
            let rawValue: String
            if let eq = field.firstIndex(of: "=") {
                rawName = String(field[..<eq])
                rawValue = String(field[field.index(after: eq)...])
            } else {
                rawName = String(field)
                rawValue = ""
            }
            guard let name = decodeField(rawName), let value = decodeField(rawValue) else {
                return nil
            }
            if result[name] != nil {
                return nil
            }
            result[name] = value
        }
        return result
    }

    private static func decodeField(_ raw: String) -> String? {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(raw.utf8.count)
        let utf8 = Array(raw.utf8)
        var i = 0
        while i < utf8.count {
            let b = utf8[i]
            if b == 0x2B { // '+' -> space (form-urlencoded semantics matching URLDecoder)
                bytes.append(0x20)
                i += 1
            } else if b == 0x25 { // '%'
                guard i + 2 < utf8.count,
                      let hi = hexValue(utf8[i + 1]),
                      let lo = hexValue(utf8[i + 2]) else {
                    return nil
                }
                bytes.append((hi << 4) | lo)
                i += 3
            } else {
                bytes.append(b)
                i += 1
            }
        }
        guard let decoded = String(bytes: bytes, encoding: .utf8) else { return nil }
        for scalar in decoded.unicodeScalars {
            if isISOControl(scalar) || scalar == "\u{FFFD}" {
                return nil
            }
        }
        return decoded
    }

    private static func hexValue(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x30...0x39: return byte - 0x30
        case 0x41...0x46: return byte - 0x41 + 10
        case 0x61...0x66: return byte - 0x61 + 10
        default: return nil
        }
    }

    private static func parseRelayV2(
        rawPath: String,
        origin: Origin,
        fields: [String: String],
        manualToken: String
    ) -> PairingLink? {
        guard fields["v"] == "2" else { return nil }
        let rawRelay = (fields["relay"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let relayUrl = normalizeRelayUrl(rawRelay) else { return nil }
        let hostId = (fields["host"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard matchesRegex(v2HostIdRegex, hostId) else { return nil }

        let fragmentKey = fields["key"]
        if !manualToken.isEmpty, let fragmentKey, manualToken != fragmentKey {
            return nil
        }
        guard let key = fragmentKey ?? (manualToken.isEmpty ? nil : manualToken), isValidToken(key) else {
            return nil
        }

        let pin: String?
        if let rawPin = fields["pin"]?.trimmingCharacters(in: .whitespacesAndNewlines) {
            guard SpkiPinVerifier.isValidPin(rawPin) else { return nil }
            pin = rawPin
        } else {
            pin = nil
        }

        let suggestedName = fields["name"]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : String($0.prefix(PairingLink.maxHostNameLength)) }

        guard let entryPath = normalizeSafeEntryPath(rawPath) else { return nil }
        return PairingLink(
            origin: origin,
            token: key,
            relayV2: RelayV2Profile(
                relayUrl: relayUrl,
                hostId: hostId,
                entryPath: entryPath,
                pin: pin
            ),
            suggestedName: suggestedName
        )
    }

    private static func isTier1CCompactCandidate(_ rawFragment: String) -> Bool {
        let firstSegment = rawFragment.split(separator: "&", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rawFragment
        return firstSegment.hasPrefix(tier1cPrefix) && !firstSegment.contains("=")
    }

    private static func parseTier1CCompactRelayV2(
        rawPath: String,
        origin: Origin,
        rawFragment: String,
        manualToken: String
    ) -> PairingLink? {
        let ampIdx = rawFragment.firstIndex(of: "&")
        let firstSegment = ampIdx.map { String(rawFragment[..<$0]) } ?? rawFragment
        let payload = String(firstSegment.dropFirst(tier1cPrefix.count))
        guard matchesRegex(tier1cPayloadRegex, payload) else { return nil }

        guard let decoded = decodeBase64URL(payload), decoded.count == tier1cRawBytes else {
            return nil
        }

        let hostBytes = decoded.subdata(in: 0..<tier1cHostBytes)
        let keyBytes = decoded.subdata(in: tier1cHostBytes..<tier1cRawBytes)
        let hostId = encodeBase32Lower(hostBytes)
        let key = encodeBase64URLWithoutPadding(keyBytes)
        guard isValidToken(key) else { return nil }
        if !manualToken.isEmpty && manualToken != key {
            return nil
        }

        let fields: [String: String]
        if let ampIdx {
            guard let parsed = parseFragmentFields(String(rawFragment[rawFragment.index(after: ampIdx)...])) else {
                return nil
            }
            fields = parsed
        } else {
            fields = [:]
        }

        guard let entryPath = normalizeSafeEntryPath(rawPath) else { return nil }
        let relayUrl: String
        if let rawRelayParam = fields["r"] {
            guard let normalized = normalizeCompactRelayParam(rawRelayParam) else { return nil }
            relayUrl = normalized
        } else {
            relayUrl = defaultRelayUrl(origin: origin, entryPath: entryPath)
        }

        let pin: String?
        if let rawPin = fields["p"]?.trimmingCharacters(in: .whitespacesAndNewlines) {
            guard SpkiPinVerifier.isValidPin(rawPin) else { return nil }
            pin = rawPin
        } else {
            pin = nil
        }

        let suggestedName = fields["n"]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : String($0.prefix(PairingLink.maxHostNameLength)) }

        return PairingLink(
            origin: origin,
            token: key,
            relayV2: RelayV2Profile(
                relayUrl: relayUrl,
                hostId: hostId,
                entryPath: entryPath,
                pin: pin
            ),
            suggestedName: suggestedName
        )
    }

    private static func normalizeCompactRelayParam(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("/") else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        return normalizeRelayUrl(withScheme)
    }

    private static func defaultRelayUrl(origin: Origin, entryPath: String) -> String {
        if origin.secure && origin.host == officialWebEntryHost && origin.port == 443 {
            return officialRelayV2Url
        }
        let basePath = String(entryPath.reversed().drop(while: { $0 == "/" }).reversed())
        return "\(origin.address)\(basePath)"
    }

    private static func isCompactRelayV2Candidate(_ rawFragment: String) -> Bool {
        guard !rawFragment.contains("="), !rawFragment.contains("&") else { return false }
        guard let dot = rawFragment.firstIndex(of: "."), dot > rawFragment.startIndex else {
            return false
        }
        guard let hostId = decodeField(String(rawFragment[..<dot])) else { return false }
        return matchesRegex(compactHostIdRegex, hostId)
    }

    private static func parseCompactRelayV2(
        rawPath: String,
        origin: Origin,
        rawFragment: String,
        manualToken: String
    ) -> PairingLink? {
        guard let dot = rawFragment.firstIndex(of: ".") else { return nil }
        guard let hostId = decodeField(String(rawFragment[..<dot])),
              let fragmentKey = decodeField(String(rawFragment[rawFragment.index(after: dot)...])) else {
            return nil
        }
        guard isValidToken(fragmentKey) else { return nil }
        if !manualToken.isEmpty && manualToken != fragmentKey {
            return nil
        }

        guard let entryPath = normalizeSafeEntryPath(rawPath) else { return nil }
        let relayUrl = defaultRelayUrl(origin: origin, entryPath: entryPath)
        return PairingLink(
            origin: origin,
            token: fragmentKey,
            relayV2: RelayV2Profile(
                relayUrl: relayUrl,
                hostId: hostId,
                entryPath: entryPath,
                pin: nil
            )
        )
    }

    private static func normalizeRelayUrl(_ raw: String) -> String? {
        guard !raw.isEmpty, raw.count <= 1024 else { return nil }
        for scalar in raw.unicodeScalars {
            if isWhitespaceOrControl(scalar) {
                return nil
            }
        }
        guard let schemeRange = raw.range(of: "://") else { return nil }
        let scheme = String(raw[..<schemeRange.lowerBound]).lowercased()
        let normalizedScheme: String
        switch scheme {
        case "https", "wss": normalizedScheme = "https"
        case "http", "ws": normalizedScheme = "http"
        default: return nil
        }

        let httpCandidate = "\(normalizedScheme)://\(raw[schemeRange.upperBound...])"
        guard let parts = splitUrlParts(httpCandidate),
              parts.rawQuery == nil,
              parts.rawFragment == nil,
              let relayOrigin = Origin.parse(httpCandidate),
              let safePath = normalizeSafeRelayPath(parts.rawPath) else {
            return nil
        }
        return "\(relayOrigin.address)\(safePath)"
    }

    private static func normalizeSafeEntryPath(_ rawPath: String) -> String? {
        for scalar in rawPath.unicodeScalars {
            if isISOControl(scalar) || scalar == "\\" {
                return nil
            }
        }
        return normalizeRelayEntryPath(rawPath)
    }

    private static func normalizeSafeRelayPath(_ rawPath: String) -> String? {
        for scalar in rawPath.unicodeScalars {
            if isISOControl(scalar) || scalar == "\\" {
                return nil
            }
        }
        if rawPath.isEmpty || rawPath == "/" {
            return ""
        }
        let withLeading = rawPath.hasPrefix("/") ? rawPath : "/\(rawPath)"
        return String(withLeading.reversed().drop(while: { $0 == "/" }).reversed())
    }

    private static func matchesRegex(_ regex: NSRegularExpression, _ value: String) -> Bool {
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return regex.firstMatch(in: value, range: range) != nil
    }

    private static func encodeBase32Lower(_ data: Data) -> String {
        var out: [Character] = []
        out.reserveCapacity((data.count * 8 + 4) / 5)
        var bits = 0
        var value = 0
        for byte in data {
            value = (value << 8) | Int(byte)
            bits += 8
            while bits >= 5 {
                bits -= 5
                out.append(base32Alphabet[(value >> bits) & 0x1F])
            }
            value &= (1 << bits) - 1
        }
        if bits > 0 {
            out.append(base32Alphabet[(value << (5 - bits)) & 0x1F])
        }
        return String(out)
    }

    static func decodeBase64URL(_ input: String) -> Data? {
        var base64 = input
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder == 1 { return nil }
        if remainder > 0 {
            base64 += String(repeating: "=", count: 4 - remainder)
        }
        return Data(base64Encoded: base64)
    }

    static func encodeBase64URLWithoutPadding(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
