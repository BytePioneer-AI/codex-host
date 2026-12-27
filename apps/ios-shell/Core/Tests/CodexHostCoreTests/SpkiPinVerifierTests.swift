import CryptoKit
import Foundation
import Testing
@testable import CodexHostCore

@Suite("SpkiPinVerifier")
struct SpkiPinVerifierTests {
    @Test func extractsSpkiFromSyntheticEcAndRsaDerCertificates() throws {
        let ecKey = P256.Signing.PrivateKey()
        let ecSpki = ecKey.publicKey.derRepresentation
        let ecCert = buildMinimalX509Cert(spkiDer: ecSpki, includeV3Version: true)

        #expect(SpkiPinVerifier.extractSpkiDer(fromCertificateDer: ecCert) == ecSpki)
        let ecPin = try #require(SpkiPinVerifier.computePin(fromCertificateDer: ecCert))
        #expect(ecPin == SpkiPinVerifier.computePin(fromSpkiDer: ecSpki))
        #expect(ecPin.count == 43)
        #expect(SpkiPinVerifier.isValidPin(ecPin))
        #expect(SpkiPinVerifier.matches(certificateDer: ecCert, expectedPin: ecPin))

        // Synthetic RSA SPKI (long-form DER length > 128 bytes) and v1 certificate (without [0] version tag).
        let rsaModulus = Data([0x00] + (0..<256).map { UInt8(($0 * 17 + 3) & 0xFF) })
        let rsaPubKeySeq = derSequence([derInteger(rsaModulus), derInteger(Data([0x01, 0x00, 0x01]))])
        let rsaAlgId = derSequence([
            derTLV(tag: 0x06, content: Data([0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01])),
            Data([0x05, 0x00]),
        ])
        let rsaSpki = derSequence([rsaAlgId, derBitString(rsaPubKeySeq)])
        let rsaCertV1 = buildMinimalX509Cert(spkiDer: rsaSpki, includeV3Version: false)

        #expect(SpkiPinVerifier.extractSpkiDer(fromCertificateDer: rsaCertV1) == rsaSpki)
        let rsaPin = try #require(SpkiPinVerifier.computePin(fromCertificateDer: rsaCertV1))
        #expect(SpkiPinVerifier.matches(certificateDer: rsaCertV1, expectedPin: rsaPin))
        #expect(!SpkiPinVerifier.matches(certificateDer: ecCert, expectedPin: rsaPin))
    }

    @Test func pinnedChallengeRequiresExactRelayOriginAndMatchingPin() throws {
        let certA = buildMinimalX509Cert(spkiDer: P256.Signing.PrivateKey().publicKey.derRepresentation, includeV3Version: true)
        let certB = buildMinimalX509Cert(spkiDer: P256.Signing.PrivateKey().publicKey.derRepresentation, includeV3Version: true)
        let pinA = try #require(SpkiPinVerifier.computePin(fromCertificateDer: certA))
        let relayOrigin = Origin.parse("https://203.0.113.10:18443")!

        #expect(
            SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: "203.0.113.10",
                port: 18443,
                certificateDer: certA,
                relayOrigin: relayOrigin,
                expectedPin: pinA
            )
        )
        #expect(
            SpkiPinVerifier.shouldProceedPinnedChallenge(
                url: "wss://203.0.113.10:18443/v2/connect/abc",
                certificateDer: certA,
                relayOrigin: relayOrigin,
                expectedPin: pinA
            )
        )

        #expect(
            !SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: "203.0.113.10",
                port: 18443,
                certificateDer: certB,
                relayOrigin: relayOrigin,
                expectedPin: pinA
            )
        )
        #expect(
            !SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: "app.chost.dev",
                port: 443,
                certificateDer: certA,
                relayOrigin: relayOrigin,
                expectedPin: pinA
            )
        )
        #expect(
            !SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: "203.0.113.10",
                port: 8443,
                certificateDer: certA,
                relayOrigin: relayOrigin,
                expectedPin: pinA
            )
        )
        #expect(
            !SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: "203.0.113.10",
                port: 18443,
                certificateDer: certA,
                relayOrigin: relayOrigin,
                expectedPin: nil
            )
        )
    }

    @Test func rejectsMalformedDerAndInvalidPinStrings() {
        #expect(SpkiPinVerifier.extractSpkiDer(fromCertificateDer: Data()) == nil)
        #expect(SpkiPinVerifier.extractSpkiDer(fromCertificateDer: Data([0x30, 0x80, 0x00, 0x00])) == nil)
        #expect(!SpkiPinVerifier.isValidPin(""))
        #expect(!SpkiPinVerifier.isValidPin("short"))
        #expect(!SpkiPinVerifier.isValidPin(String(repeating: "A", count: 42) + "+"))
        #expect(!SpkiPinVerifier.isValidPin(String(repeating: "A", count: 43) + "="))
    }

    private func buildMinimalX509Cert(spkiDer: Data, includeV3Version: Bool) -> Data {
        var tbsFields: [Data] = []
        if includeV3Version {
            tbsFields.append(derTLV(tag: 0xA0, content: derInteger(Data([0x02]))))
        }
        tbsFields.append(derInteger(Data([0x01])))
        tbsFields.append(derSequence([derTLV(tag: 0x06, content: Data([0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))]))
        tbsFields.append(derSequence([]))
        tbsFields.append(derSequence([]))
        tbsFields.append(derSequence([]))
        tbsFields.append(spkiDer)

        let tbs = derSequence(tbsFields)
        let sigAlg = derSequence([derTLV(tag: 0x06, content: Data([0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))])
        let sigVal = derBitString(Data([0x01, 0x02, 0x03]))
        return derSequence([tbs, sigAlg, sigVal])
    }

    private func derSequence(_ items: [Data]) -> Data {
        var body = Data()
        for item in items { body.append(item) }
        return derTLV(tag: 0x30, content: body)
    }

    private func derInteger(_ value: Data) -> Data {
        derTLV(tag: 0x02, content: value)
    }

    private func derBitString(_ value: Data) -> Data {
        var body = Data([0x00])
        body.append(value)
        return derTLV(tag: 0x03, content: body)
    }

    private func derTLV(tag: UInt8, content: Data) -> Data {
        var out = Data([tag])
        let length = content.count
        if length < 0x80 {
            out.append(UInt8(length))
        } else {
            var lengthBytes: [UInt8] = []
            var remaining = length
            while remaining > 0 {
                lengthBytes.insert(UInt8(remaining & 0xFF), at: 0)
                remaining >>= 8
            }
            out.append(0x80 | UInt8(lengthBytes.count))
            out.append(contentsOf: lengthBytes)
        }
        out.append(content)
        return out
    }
}
