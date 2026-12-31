import Foundation

public struct ValidatedAuthCookie: Equatable, Sendable {
    public let name: String
    public let value: String
    public let path: String
    public let isSecure: Bool
    public let isHTTPOnly: Bool
    public let expiresAt: Date?
    public let rawHeader: String

    public init(
        name: String,
        value: String,
        path: String,
        isSecure: Bool,
        isHTTPOnly: Bool,
        expiresAt: Date?,
        rawHeader: String
    ) {
        self.name = name
        self.value = value
        self.path = path
        self.isSecure = isSecure
        self.isHTTPOnly = isHTTPOnly
        self.expiresAt = expiresAt
        self.rawHeader = rawHeader
    }

    public func makeHTTPCookie(for origin: Origin) -> HTTPCookie? {
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: name,
            .value: value,
            .domain: origin.host,
            .path: path,
            .originURL: origin.url,
            .discard: expiresAt == nil ? "TRUE" : "FALSE",
        ]
        if isSecure {
            properties[.secure] = "TRUE"
        }
        if isHTTPOnly {
            properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE"
        }
        if let expiresAt {
            properties[.expires] = expiresAt
        }
        return HTTPCookie(properties: properties)
    }
}

public enum AuthLoginOutcome: Equatable, Sendable {
    case authenticated(ValidatedAuthCookie)
    case tokenExpiredOrInvalid
    case rateLimited
    case unavailable
    case rejected
}

public enum AuthCookieValidator {
    private static let maxLoginBodyBytes = 4096

    private struct LoginBody: Decodable {
        let ok: Bool
    }

    public static func validateResponse(
        origin: Origin,
        statusCode: Int,
        setCookieHeaders: [String],
        bodyData: Data,
        now: Date = Date()
    ) -> AuthLoginOutcome {
        switch statusCode {
        case 401:
            return .tokenExpiredOrInvalid
        case 429:
            return .rateLimited
        case 200:
            guard bodyData.count <= maxLoginBodyBytes,
                  let decoded = try? JSONDecoder().decode(LoginBody.self, from: bodyData),
                  decoded.ok else {
                return .rejected
            }
            let validCookies = setCookieHeaders.compactMap {
                parseAndValidateCookie(header: $0, origin: origin, now: now)
            }
            guard validCookies.count == 1, let single = validCookies.first else {
                return .rejected
            }
            return .authenticated(single)
        default:
            return .rejected
        }
    }

    /// Extracts individual `Set-Cookie` header values from `HTTPURLResponse.allHeaderFields`,
    /// preserving commas inside `Expires=Wed, 21 Oct ...` attributes.
    public static func extractSetCookieHeaders(from response: HTTPURLResponse) -> [String] {
        var headers: [String] = []
        for (rawKey, rawValue) in response.allHeaderFields {
            guard let key = rawKey as? String, key.caseInsensitiveCompare("Set-Cookie") == .orderedSame else {
                continue
            }
            if let str = rawValue as? String {
                headers.append(contentsOf: splitCombinedSetCookieHeader(str))
            } else if let list = rawValue as? [String] {
                for item in list {
                    headers.append(contentsOf: splitCombinedSetCookieHeader(item))
                }
            }
        }
        return headers
    }

    public static func splitCombinedSetCookieHeader(_ combined: String) -> [String] {
        guard !combined.isEmpty else { return [] }
        let chars = Array(combined)
        var results: [String] = []
        var start = 0
        var i = 0
        while i < chars.count {
            if chars[i] == "," {
                // Only split when the preceding token is NOT a weekday inside Expires=<Day>, ...
                let before = String(chars[start..<i])
                if !endsWithExpiresWeekday(before) {
                    let segment = before.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !segment.isEmpty {
                        results.append(segment)
                    }
                    start = i + 1
                }
            }
            i += 1
        }
        let tail = String(chars[start...]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty {
            results.append(tail)
        }
        return results
    }

    private static func endsWithExpiresWeekday(_ prefix: String) -> Bool {
        let lower = prefix.lowercased()
        guard let expiresRange = lower.range(of: "expires=", options: .backwards) else {
            return false
        }
        let afterEquals = lower[expiresRange.upperBound...].trimmingCharacters(in: .whitespaces)
        // If there is already a semicolon after Expires=, we are past the Expires attribute.
        if afterEquals.contains(";") {
            return false
        }
        let weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun",
                        "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
        return weekdays.contains(afterEquals)
    }

    private static func parseAndValidateCookie(
        header: String,
        origin: Origin,
        now: Date
    ) -> ValidatedAuthCookie? {
        let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let segments = trimmed.split(separator: ";", omittingEmptySubsequences: false)
        guard let first = segments.first else { return nil }
        guard let eqIndex = first.firstIndex(of: "=") else { return nil }

        let name = String(first[..<eqIndex]).trimmingCharacters(in: .whitespaces)
        let value = String(first[first.index(after: eqIndex)...]).trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !value.isEmpty else { return nil }
        guard origin.matchesCookieName(name) else { return nil }

        var hasHttpOnly = false
        var hasSecure = false
        var path: String?
        var domain: String?
        var maxAge: Int?
        var maxAgeInvalid = false
        var expires: Date?
        var expiresInvalid = false

        for rawAttr in segments.dropFirst() {
            let attr = rawAttr.trimmingCharacters(in: .whitespaces)
            if attr.isEmpty { continue }
            if let attrEq = attr.firstIndex(of: "=") {
                let attrName = String(attr[..<attrEq]).trimmingCharacters(in: .whitespaces).lowercased()
                let attrValue = String(attr[attr.index(after: attrEq)...]).trimmingCharacters(in: .whitespaces)
                switch attrName {
                case "path":
                    path = attrValue
                case "domain":
                    domain = attrValue
                case "max-age":
                    if let parsed = Int(attrValue) {
                        maxAge = parsed
                    } else {
                        maxAgeInvalid = true
                    }
                case "expires":
                    if let parsed = parseHttpDate(attrValue) {
                        expires = parsed
                    } else {
                        expiresInvalid = true
                    }
                default:
                    break
                }
            } else {
                let flag = attr.lowercased()
                if flag == "httponly" {
                    hasHttpOnly = true
                } else if flag == "secure" {
                    hasSecure = true
                }
            }
        }

        // Strict host-only: Domain attribute must not be present (RFC 6265 host-only & __Host- rule).
        guard domain == nil else { return nil }
        guard hasHttpOnly else { return nil }
        guard hasSecure == origin.secure else { return nil }
        guard path == "/" else { return nil }

        let resolvedExpiresAt: Date?
        if maxAgeInvalid {
            return nil
        } else if let maxAge {
            guard maxAge > 0 else { return nil }
            resolvedExpiresAt = now.addingTimeInterval(TimeInterval(maxAge))
        } else if expiresInvalid {
            return nil
        } else if let expires {
            guard expires > now else { return nil }
            resolvedExpiresAt = expires
        } else {
            resolvedExpiresAt = nil
        }

        return ValidatedAuthCookie(
            name: name,
            value: value,
            path: "/",
            isSecure: hasSecure,
            isHTTPOnly: hasHttpOnly,
            expiresAt: resolvedExpiresAt,
            rawHeader: trimmed
        )
    }

    private static func parseHttpDate(_ raw: String) -> Date? {
        let formats = [
            "EEE, dd MMM yyyy HH:mm:ss zzz",
            "EEEE, dd-MMM-yy HH:mm:ss zzz",
            "EEE MMM d HH:mm:ss yyyy",
        ]
        for format in formats {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = format
            if let date = formatter.date(from: raw) {
                return date
            }
        }
        return nil
    }
}
