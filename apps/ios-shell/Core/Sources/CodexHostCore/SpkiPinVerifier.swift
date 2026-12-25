import CryptoKit
import Foundation

public enum SpkiPinVerifier {
    private static let pinRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}$")

    public static func isValidPin(_ pin: String) -> Bool {
        let range = NSRange(pin.startIndex..<pin.endIndex, in: pin)
        return pinRegex.firstMatch(in: pin, range: range) != nil
    }

    public static func computePin(fromSpkiDer spkiDer: Data) -> String {
        let digest = SHA256.hash(data: spkiDer)
        return PairingLinkParser.encodeBase64URLWithoutPadding(Data(digest))
    }

    public static func computePin(fromCertificateDer certificateDer: Data) -> String? {
        guard let spkiDer = extractSpkiDer(fromCertificateDer: certificateDer) else {
            return nil
        }
        return computePin(fromSpkiDer: spkiDer)
    }

    public static func matches(certificateDer: Data?, expectedPin: String?) -> Bool {
        guard let certificateDer, let expectedPin, isValidPin(expectedPin) else {
            return false
        }
        guard let actualPin = computePin(fromCertificateDer: certificateDer) else {
            return false
        }
        return constantTimeEqual(actualPin, expectedPin)
    }

    public static func parseTlsOrigin(_ rawUrl: String?) -> Origin? {
        guard let rawUrl else { return nil }
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        let normalized: String
        if lower.hasPrefix("wss://") {
            normalized = "https://\(trimmed.dropFirst(6))"
        } else if lower.hasPrefix("ws://") {
            normalized = "http://\(trimmed.dropFirst(5))"
        } else {
            normalized = trimmed
        }
        return Origin.parse(normalized)
    }

    public static func shouldProceedPinnedChallenge(
        host: String,
        port: Int,
        certificateDer: Data?,
        relayOrigin: Origin?,
        expectedPin: String?
    ) -> Bool {
        guard let relayOrigin, relayOrigin.secure, let expectedPin else {
            return false
        }
        guard relayOrigin.matchesHostAndPort(host: host, port: port) else {
            return false
        }
        return matches(certificateDer: certificateDer, expectedPin: expectedPin)
    }

    public static func shouldProceedPinnedChallenge(
        url: String?,
        certificateDer: Data?,
        relayOrigin: Origin?,
        expectedPin: String?
    ) -> Bool {
        guard let relayOrigin, relayOrigin.secure, let expectedPin else {
            return false
        }
        guard let targetOrigin = parseTlsOrigin(url), targetOrigin == relayOrigin else {
            return false
        }
        return matches(certificateDer: certificateDer, expectedPin: expectedPin)
    }

    /// Extracts the raw ASN.1 DER `SubjectPublicKeyInfo` TLV bytes from an X.509 certificate.
    public static func extractSpkiDer(fromCertificateDer der: Data) -> Data? {
        let bytes = [UInt8](der)
        var rootOffset = 0
        guard let certSeq = readTLV(bytes, offset: &rootOffset, expectedTag: 0x30),
              rootOffset == bytes.count else {
            return nil
        }

        // Certificate.tbsCertificate is the first element (SEQUENCE, tag 0x30).
        var certBodyOffset = certSeq.contentStart
        guard let tbsSeq = readTLV(bytes, offset: &certBodyOffset, expectedTag: 0x30),
              certBodyOffset <= certSeq.tlvEnd else {
            return nil
        }

        // TBSCertificate ::= SEQUENCE {
        //   version              [0] EXPLICIT Version DEFAULT v1,
        //   serialNumber         INTEGER,
        //   signature            AlgorithmIdentifier (SEQUENCE),
        //   issuer               Name (SEQUENCE),
        //   validity             Validity (SEQUENCE),
        //   subject              Name (SEQUENCE),
        //   subjectPublicKeyInfo SubjectPublicKeyInfo (SEQUENCE),
        //   ...
        // }
        var tbsOffset = tbsSeq.contentStart

        // Optional version [0] EXPLICIT (tag 0xA0)
        if tbsOffset < tbsSeq.tlvEnd && bytes[tbsOffset] == 0xA0 {
            guard readTLV(bytes, offset: &tbsOffset, expectedTag: 0xA0) != nil else {
                return nil
            }
        }

        // serialNumber (INTEGER, 0x02)
        guard readTLV(bytes, offset: &tbsOffset, expectedTag: 0x02) != nil else { return nil }
        // signature (SEQUENCE, 0x30)
        guard readTLV(bytes, offset: &tbsOffset, expectedTag: 0x30) != nil else { return nil }
        // issuer (SEQUENCE, 0x30)
        guard readTLV(bytes, offset: &tbsOffset, expectedTag: 0x30) != nil else { return nil }
        // validity (SEQUENCE, 0x30)
        guard readTLV(bytes, offset: &tbsOffset, expectedTag: 0x30) != nil else { return nil }
        // subject (SEQUENCE, 0x30)
        guard readTLV(bytes, offset: &tbsOffset, expectedTag: 0x30) != nil else { return nil }

        // subjectPublicKeyInfo (SEQUENCE, 0x30)
        guard let spki = readTLV(bytes, offset: &tbsOffset, expectedTag: 0x30),
              spki.tlvEnd <= tbsSeq.tlvEnd else {
            return nil
        }

        return Data(bytes[spki.tlvStart..<spki.tlvEnd])
    }

    private struct Asn1TLV {
        let tag: UInt8
        let tlvStart: Int
        let contentStart: Int
        let tlvEnd: Int
    }

    private static func readTLV(_ bytes: [UInt8], offset: inout Int, expectedTag: UInt8) -> Asn1TLV? {
        let tlvStart = offset
        guard offset < bytes.count else { return nil }
        let tag = bytes[offset]
        guard tag == expectedTag else { return nil }
        offset += 1

        guard offset < bytes.count else { return nil }
        let firstLen = bytes[offset]
        offset += 1

        let length: Int
        if firstLen < 0x80 {
            length = Int(firstLen)
        } else if firstLen == 0x80 {
            // Indefinite length is forbidden in DER.
            return nil
        } else {
            let numOctets = Int(firstLen & 0x7F)
            guard (1...4).contains(numOctets), offset + numOctets <= bytes.count else {
                return nil
            }
            // Reject non-minimal DER length encoding (leading zero byte).
            if bytes[offset] == 0x00 {
                return nil
            }
            var value = 0
            for _ in 0..<numOctets {
                value = (value << 8) | Int(bytes[offset])
                offset += 1
            }
            // Reject long form for lengths < 128.
            guard value >= 128 else { return nil }
            length = value
        }

        let contentStart = offset
        guard length >= 0, contentStart <= bytes.count - length else { return nil }
        let tlvEnd = contentStart + length
        offset = tlvEnd
        return Asn1TLV(tag: tag, tlvStart: tlvStart, contentStart: contentStart, tlvEnd: tlvEnd)
    }

    private static func constantTimeEqual(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count {
            diff |= a[i] ^ b[i]
        }
        return diff == 0
    }
}
