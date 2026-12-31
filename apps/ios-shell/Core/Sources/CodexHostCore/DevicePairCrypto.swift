import CryptoKit
import Foundation

public enum DevicePairCryptoError: Error, Equatable, Sendable {
    case invalidPublicKey
    case invalidPrivateKey
    case invalidCiphertext
    case decryptionFailed
    case invalidPayload
}

public struct EphemeralPairKeyPair: Sendable {
    public let privateKey: P256.KeyAgreement.PrivateKey
    public let publicKeyBase64Url: String

    public init(privateKey: P256.KeyAgreement.PrivateKey, publicKeyBase64Url: String) {
        self.privateKey = privateKey
        self.publicKeyBase64Url = publicKeyBase64Url
    }
}

public struct DerivedPairSessionKeys: Sendable {
    public let sasCode: String
    public let keyBtoA: SymmetricKey
    public let keyAtoB: SymmetricKey

    public init(sasCode: String, keyBtoA: SymmetricKey, keyAtoB: SymmetricKey) {
        self.sasCode = sasCode
        self.keyBtoA = keyBtoA
        self.keyAtoB = keyAtoB
    }
}

public enum DevicePairCrypto {
    private static let uncompressedPublicKeyByteCount = 65
    private static let privateKeyScalarByteCount = 32
    private static let aesGcmIvByteCount = 12
    private static let aesGcmTagByteCount = 16

    public static func generateEphemeralKeyPair() -> EphemeralPairKeyPair {
        let privateKey = P256.KeyAgreement.PrivateKey()
        let rawPublic = privateKey.publicKey.x963Representation
        let encoded = PairingLinkParser.encodeBase64URLWithoutPadding(rawPublic)
        return EphemeralPairKeyPair(privateKey: privateKey, publicKeyBase64Url: encoded)
    }

    public static func privateKey(
        fromRawScalarBase64Url rawScalarBase64Url: String
    ) throws -> P256.KeyAgreement.PrivateKey {
        guard let raw = PairingLinkParser.decodeBase64URL(rawScalarBase64Url),
              raw.count == privateKeyScalarByteCount else {
            throw DevicePairCryptoError.invalidPrivateKey
        }
        do {
            return try P256.KeyAgreement.PrivateKey(rawRepresentation: raw)
        } catch {
            throw DevicePairCryptoError.invalidPrivateKey
        }
    }

    public static func uncompressedPublicKeyBase64Url(
        for privateKey: P256.KeyAgreement.PrivateKey
    ) -> String {
        PairingLinkParser.encodeBase64URLWithoutPadding(privateKey.publicKey.x963Representation)
    }

    public static func deriveSessionKeys(
        ownPrivateKey: P256.KeyAgreement.PrivateKey,
        peerPublicKeyBase64Url: String,
        requestId: String,
        fromDeviceId: String,
        toDeviceId: String
    ) throws -> DerivedPairSessionKeys {
        guard let peerRaw = PairingLinkParser.decodeBase64URL(peerPublicKeyBase64Url),
              peerRaw.count == uncompressedPublicKeyByteCount,
              peerRaw.first == 0x04 else {
            throw DevicePairCryptoError.invalidPublicKey
        }

        let peerPublicKey: P256.KeyAgreement.PublicKey
        do {
            peerPublicKey = try P256.KeyAgreement.PublicKey(x963Representation: peerRaw)
        } catch {
            throw DevicePairCryptoError.invalidPublicKey
        }

        let sharedSecret: SharedSecret
        do {
            sharedSecret = try ownPrivateKey.sharedSecretFromKeyAgreement(with: peerPublicKey)
        } catch {
            throw DevicePairCryptoError.invalidPublicKey
        }

        let salt = Data(requestId.utf8)
        let scope = "\(fromDeviceId):\(toDeviceId)"

        let sasKey = sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: Data("codexhost-device-pair-sas-v1:\(scope)".utf8),
            outputByteCount: 4
        )
        let sasBytes = sasKey.withUnsafeBytes { Array($0) }
        guard sasBytes.count == 4 else {
            throw DevicePairCryptoError.invalidPayload
        }
        let sasUInt32 =
            (UInt32(sasBytes[0]) << 24)
            | (UInt32(sasBytes[1]) << 16)
            | (UInt32(sasBytes[2]) << 8)
            | UInt32(sasBytes[3])
        let sasNumber = sasUInt32 % 1_000_000
        let sasCode = String(format: "%03u-%03u", sasNumber / 1000, sasNumber % 1000)

        let keyBtoA = sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: Data("codexhost-device-pair-b2a-v1:\(scope)".utf8),
            outputByteCount: 32
        )

        let keyAtoB = sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: Data("codexhost-device-pair-a2b-v1:\(scope)".utf8),
            outputByteCount: 32
        )

        return DerivedPairSessionKeys(
            sasCode: sasCode,
            keyBtoA: keyBtoA,
            keyAtoB: keyAtoB
        )
    }

    public static func decryptPeerShareEnvelope(
        key: SymmetricKey,
        ciphertextBase64Url: String,
        requestId: String,
        fromDeviceId: String,
        toDeviceId: String,
        direction: String = "b2a"
    ) throws -> PairPeerSharePayload {
        guard let raw = PairingLinkParser.decodeBase64URL(ciphertextBase64Url),
              raw.count >= aesGcmIvByteCount + aesGcmTagByteCount else {
            throw DevicePairCryptoError.invalidCiphertext
        }

        let iv = raw.prefix(aesGcmIvByteCount)
        let tag = raw.suffix(aesGcmTagByteCount)
        let ciphertext = raw.dropFirst(aesGcmIvByteCount).dropLast(aesGcmTagByteCount)

        let sealedBox: AES.GCM.SealedBox
        do {
            let nonce = try AES.GCM.Nonce(data: iv)
            sealedBox = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        } catch {
            throw DevicePairCryptoError.invalidCiphertext
        }

        let aad = Data("\(requestId):\(fromDeviceId):\(toDeviceId):\(direction)".utf8)
        let plaintext: Data
        do {
            plaintext = try AES.GCM.open(sealedBox, using: key, authenticating: aad)
        } catch {
            throw DevicePairCryptoError.decryptionFailed
        }

        let payload: PairPeerSharePayload
        do {
            payload = try JSONDecoder().decode(PairPeerSharePayload.self, from: plaintext)
        } catch {
            throw DevicePairCryptoError.invalidPayload
        }

        guard payload.v == 1,
              !payload.origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !payload.token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !payload.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw DevicePairCryptoError.invalidPayload
        }
        return payload
    }
}
