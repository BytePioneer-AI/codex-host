import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

public struct Origin: Hashable, Sendable, CustomStringConvertible {
    public let scheme: String
    public let host: String
    public let port: Int

    private static let scopedHttpCookieRegex = try! NSRegularExpression(
        pattern: "^codexhost_token_[0-9a-f]{12}$"
    )

    private init(scheme: String, host: String, port: Int) {
        self.scheme = scheme
        self.host = host
        self.port = port
    }

    public var secure: Bool {
        scheme == "https"
    }

    public var defaultPort: Int {
        secure ? 443 : 80
    }

    public var socketHost: String {
        host.contains(":") ? "[\(host)]" : host
    }

    public var address: String {
        if port == defaultPort {
            return "\(scheme)://\(socketHost)"
        }
        return "\(scheme)://\(socketHost):\(port)"
    }

    public var description: String {
        address
    }

    public var url: URL {
        URL(string: address)!
    }

    public var cookieName: String {
        secure ? "__Host-codexhost_token" : "codexhost_token"
    }

    public func matchesCookieName(_ name: String) -> Bool {
        if name == cookieName {
            return true
        }
        guard !secure else { return false }
        let range = NSRange(name.startIndex..<name.endIndex, in: name)
        return Self.scopedHttpCookieRegex.firstMatch(in: name, range: range) != nil
    }

    public func matchesHostAndPort(host candidateHost: String, port candidatePort: Int) -> Bool {
        guard port == candidatePort else { return false }
        let stripped = Self.stripBrackets(candidateHost.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !stripped.isEmpty else { return false }
        if stripped.contains(":"), let normalizedIPv6 = Self.normalizeIPv6(stripped) {
            return normalizedIPv6 == self.host
        }
        return stripped.lowercased() == self.host
    }

    public func matchesClientCertRequest(host candidateHost: String, port candidatePort: Int) -> Bool {
        secure && matchesHostAndPort(host: candidateHost, port: candidatePort)
    }

    public func allowsWebNavigation(target: String, isMainFrame: Bool) -> Bool {
        if Self.parse(target) == self {
            return true
        }
        return !isMainFrame && (isLocalBlob(target) || isSubframeSrcdoc(target))
    }

    public func allowsWebDownload(target: String) -> Bool {
        if Self.parse(target) == self {
            return true
        }
        return isLocalBlob(target)
    }

    public func allowsWebRequest(
        target: String,
        isMainFrame: Bool,
        extraSubresourceOrigins: Set<Origin> = []
    ) -> Bool {
        if !isMainFrame {
            let lower = target.lowercased()
            if lower.hasPrefix("data:") {
                return true
            }
            if isLocalBlob(target) || isSubframeSrcdoc(target) {
                return true
            }
        }
        guard let parsed = Self.parse(target) else { return false }
        return parsed == self || (!isMainFrame && extraSubresourceOrigins.contains(parsed))
    }

    private func isLocalBlob(_ target: String) -> Bool {
        guard target.count > 5 else { return false }
        let prefix = target.prefix(5).lowercased()
        guard prefix == "blob:" else { return false }
        return Self.parse(String(target.dropFirst(5))) == self
    }

    private func isSubframeSrcdoc(_ target: String) -> Bool {
        target.lowercased() == "about:srcdoc"
    }

    public static func parse(_ text: String) -> Origin? {
        guard !text.isEmpty else { return nil }
        for scalar in text.unicodeScalars {
            if scalar.value <= 0x20 || scalar.value == 0x7F || scalar == "\\" {
                return nil
            }
        }

        guard let schemeRange = text.range(of: "://") else { return nil }
        let rawScheme = String(text[..<schemeRange.lowerBound]).lowercased()
        guard rawScheme == "http" || rawScheme == "https" else { return nil }

        let afterScheme = text[schemeRange.upperBound...]
        let authorityEnd = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterScheme.endIndex
        let authority = String(afterScheme[..<authorityEnd])
        guard !authority.isEmpty else { return nil }
        guard !authority.hasSuffix(":"), !authority.contains("@"), !authority.contains("%") else {
            return nil
        }

        let rawHost: String
        let explicitPort: Int?

        if authority.hasPrefix("[") {
            guard let closeBracket = authority.firstIndex(of: "]") else { return nil }
            rawHost = String(authority[authority.index(after: authority.startIndex)..<closeBracket])
            guard !rawHost.isEmpty, !rawHost.contains("["), !rawHost.contains("]") else { return nil }
            let remainder = authority[authority.index(after: closeBracket)...]
            if remainder.isEmpty {
                explicitPort = nil
            } else if remainder.hasPrefix(":") {
                let portStr = String(remainder.dropFirst())
                guard let parsedPort = parsePort(portStr) else { return nil }
                explicitPort = parsedPort
            } else {
                return nil
            }
        } else {
            if authority.contains("[") || authority.contains("]") {
                return nil
            }
            if let colon = authority.lastIndex(of: ":") {
                let hostPart = String(authority[..<colon])
                let portPart = String(authority[authority.index(after: colon)...])
                guard !hostPart.contains(":"), let parsedPort = parsePort(portPart) else { return nil }
                rawHost = hostPart
                explicitPort = parsedPort
            } else {
                rawHost = authority
                explicitPort = nil
            }
        }

        guard let normalizedHost = normalizeHost(rawHost) else { return nil }
        let resolvedPort = explicitPort ?? (rawScheme == "https" ? 443 : 80)
        return Origin(scheme: rawScheme, host: normalizedHost, port: resolvedPort)
    }

    private static func parsePort(_ raw: String) -> Int? {
        guard !raw.isEmpty, raw.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
        guard let value = Int(raw), (1...65535).contains(value) else { return nil }
        return value
    }

    private static func stripBrackets(_ host: String) -> String {
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
            return String(host.dropFirst().dropLast())
        }
        return host
    }

    private static func normalizeHost(_ rawHost: String) -> String? {
        guard !rawHost.isEmpty else { return nil }
        if rawHost.contains(":") {
            return normalizeIPv6(rawHost)
        }
        if let ipv4 = normalizeIPv4(rawHost) {
            return ipv4
        }

        let asciiHost: String
        if rawHost.unicodeScalars.allSatisfy({ $0.isASCII }) {
            asciiHost = rawHost.lowercased()
        } else {
            guard let idna = encodeIDNA(rawHost) else { return nil }
            asciiHost = idna.lowercased()
        }

        guard isValidHostname(asciiHost) else { return nil }
        return asciiHost
    }

    private static func normalizeIPv4(_ raw: String) -> String? {
        let parts = raw.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
            if part.count > 1 && part.first == "0" { return nil }
            guard let val = Int(part), (0...255).contains(val) else { return nil }
            octets.append(val)
        }
        return octets.map(String.init).joined(separator: ".")
    }

    static func normalizeIPv6(_ raw: String) -> String? {
        var addr = in6_addr()
        let result = raw.withCString { inet_pton(AF_INET6, $0, &addr) }
        guard result == 1 else { return nil }
        var buffer = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
        guard inet_ntop(AF_INET6, &addr, &buffer, socklen_t(INET6_ADDRSTRLEN)) != nil else {
            return nil
        }
        return String(cString: buffer).lowercased()
    }

    private static func isValidHostname(_ host: String) -> Bool {
        guard !host.isEmpty, host.count <= 253 else { return false }
        let trimmed = host.hasSuffix(".") ? String(host.dropLast()) : host
        guard !trimmed.isEmpty else { return false }
        let labels = trimmed.split(separator: ".", omittingEmptySubsequences: false)
        for label in labels {
            guard !label.isEmpty, label.count <= 63 else { return false }
            guard label.first != "-", label.last != "-" else { return false }
            for ch in label {
                let valid = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch == "-"
                if !valid { return false }
            }
        }
        return true
    }

    /// Converts Unicode DNS labels to Punycode ASCII (`xn--...`) per RFC 3492.
    private static func encodeIDNA(_ host: String) -> String? {
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        var out: [String] = []
        for rawLabel in labels {
            let label = String(rawLabel).lowercased().precomposedStringWithCanonicalMapping
            if label.isEmpty {
                out.append("")
                continue
            }
            if label.unicodeScalars.allSatisfy({ $0.isASCII }) {
                out.append(label)
            } else {
                guard let puny = punycodeEncode(label) else { return nil }
                out.append("xn--\(puny)")
            }
        }
        return out.joined(separator: ".")
    }

    private static func punycodeEncode(_ input: String) -> String? {
        let base = 36
        let tmin = 1
        let tmax = 26
        let skew = 38
        let damp = 700
        let initialBias = 72
        let initialN = 128

        func encodeDigit(_ d: Int) -> Character {
            if d < 26 {
                return Character(UnicodeScalar(97 + d)!)
            }
            return Character(UnicodeScalar(22 + d)!)
        }

        func adapt(_ deltaIn: Int, _ numPoints: Int, _ firstTime: Bool) -> Int {
            var delta = firstTime ? deltaIn / damp : deltaIn / 2
            delta += delta / numPoints
            var k = 0
            while delta > ((base - tmin) * tmax) / 2 {
                delta /= (base - tmin)
                k += base
            }
            return k + ((base - tmin + 1) * delta) / (delta + skew)
        }

        let scalars = input.unicodeScalars.map { Int($0.value) }
        var output: [Character] = []
        for s in scalars where s < 128 {
            output.append(Character(UnicodeScalar(s)!))
        }

        let b = output.count
        var h = b
        if b > 0 {
            output.append("-")
        }

        var n = initialN
        var delta = 0
        var bias = initialBias

        while h < scalars.count {
            guard let m = scalars.filter({ $0 >= n }).min() else { return nil }
            let step = m - n
            if step > (Int.max - delta) / (h + 1) { return nil }
            delta += step * (h + 1)
            n = m

            for s in scalars {
                if s < n {
                    delta += 1
                    if delta < 0 { return nil }
                } else if s == n {
                    var q = delta
                    var k = base
                    while true {
                        let t = k <= bias ? tmin : (k >= bias + tmax ? tmax : k - bias)
                        if q < t { break }
                        output.append(encodeDigit(t + (q - t) % (base - t)))
                        q = (q - t) / (base - t)
                        k += base
                    }
                    output.append(encodeDigit(q))
                    bias = adapt(delta, h + 1, h == b)
                    delta = 0
                    h += 1
                }
            }
            delta += 1
            n += 1
        }

        return String(output)
    }
}
