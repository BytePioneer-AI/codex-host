import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

public enum TransportSecurityLevel: Equatable, Sendable {
    case https
    case localUnencryptedHttp
    case publicUnencryptedHttp
}

public enum TransportSecurity {
    public static func classify(_ origin: Origin) -> TransportSecurityLevel {
        if origin.secure {
            return .https
        }
        return isPrivateOrLoopback(origin) ? .localUnencryptedHttp : .publicUnencryptedHttp
    }

    public static func isPrivateOrLoopback(_ origin: Origin) -> Bool {
        isPrivateOrLoopbackHost(origin.host)
    }

    public static func isPrivateOrLoopbackHost(_ rawHost: String) -> Bool {
        let host = rawHost.lowercased()
        if host == "localhost" {
            return true
        }
        if let octets = parseIPv4Octets(host) {
            let a = octets[0]
            let b = octets[1]
            return a == 127
                || a == 10
                || (a == 172 && (16...31).contains(b))
                || (a == 192 && b == 168)
                || (a == 100 && (64...127).contains(b))
        }
        if host.contains(":") {
            var addr = in6_addr()
            guard host.withCString({ inet_pton(AF_INET6, $0, &addr) }) == 1 else {
                return false
            }
            let bytes = withUnsafeBytes(of: &addr) { Array($0) }
            guard bytes.count == 16 else { return false }
            let isLoopback = bytes[0..<15].allSatisfy { $0 == 0 } && bytes[15] == 1
            let a = bytes[0]
            let b = bytes[1]
            let isUniqueLocal = a == 0xFC || a == 0xFD
            let isLinkLocal = a == 0xFE && (0x80...0xBF).contains(b)
            return isLoopback || isUniqueLocal || isLinkLocal
        }
        return false
    }

    public static func badgeLabel(for origin: Origin, isRelayV2: Bool = false) -> String {
        switch classify(origin) {
        case .https:
            return isRelayV2 ? "Relay · HTTPS" : "HTTPS"
        case .localUnencryptedHttp:
            return "Local network · Unencrypted HTTP"
        case .publicUnencryptedHttp:
            return "Unencrypted HTTP"
        }
    }

    private static func parseIPv4Octets(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
            if part.count > 1 && part.first == "0" { return nil }
            guard let value = Int(part), (0...255).contains(value) else { return nil }
            octets.append(value)
        }
        return octets
    }
}
