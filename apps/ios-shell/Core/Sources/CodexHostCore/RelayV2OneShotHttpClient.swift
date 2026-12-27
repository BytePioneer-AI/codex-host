import CryptoKit
import Foundation
import Security

public enum RelayV2OneShotError: Error, Equatable, Sendable {
    case invalidEndpoint
    case invalidAccessKey
    case invalidFrame
    case serverAuthFailed
    case transportFailed(String)
}

public struct RelayV2OneShotMuxFrame: Equatable, Sendable {
    public let type: UInt8
    public let streamId: UInt32
    public let payload: Data

    public init(type: UInt8, streamId: UInt32, payload: Data) {
        self.type = type
        self.streamId = streamId
        self.payload = payload
    }
}

public struct RelayV2OneShotKeys: Sendable {
    public let keyC2H: SymmetricKey
    public let keyH2C: SymmetricKey

    public init(keyC2H: SymmetricKey, keyH2C: SymmetricKey) {
        self.keyC2H = keyC2H
        self.keyH2C = keyH2C
    }
}

public enum RelayV2OneShotE2eeCodec {
    public static let packetClientHello: UInt8 = 0x01
    public static let packetServerHello: UInt8 = 0x02
    public static let packetEncryptedMux: UInt8 = 0x03

    public static let muxHttpReqHead: UInt8 = 0x10
    public static let muxHttpReqBody: UInt8 = 0x11
    public static let muxHttpReqEnd: UInt8 = 0x12
    public static let muxHttpResHead: UInt8 = 0x13
    public static let muxHttpResBody: UInt8 = 0x14
    public static let muxHttpResEnd: UInt8 = 0x15
    public static let muxStreamRst: UInt8 = 0x16

    public static let p256UncompressedKeyLength = 65
    public static let nonceLength = 16
    public static let proofLength = 32
    public static let aesGcmNonceLength = 12
    public static let aesGcmTagLength = 16

    public static func randomNonce() -> Data {
        var bytes = [UInt8](repeating: 0, count: nonceLength)
        for i in bytes.indices {
            bytes[i] = UInt8.random(in: 0...255)
        }
        return Data(bytes)
    }

    public static func encodeUInt64BE(_ value: UInt64) -> Data {
        var big = value.bigEndian
        return withUnsafeBytes(of: &big) { Data($0) }
    }

    public static func decodeUInt64BE(_ data: Data, offset: Int = 0) throws -> UInt64 {
        guard offset >= 0, data.count >= offset + 8 else {
            throw RelayV2OneShotError.invalidFrame
        }
        var value: UInt64 = 0
        for i in 0..<8 {
            value = (value << 8) | UInt64(data[data.startIndex + offset + i])
        }
        return value
    }

    public static func computeClientProof(
        psk: Data,
        hostId: String,
        clientPub: Data,
        clientNonce: Data
    ) -> Data {
        var msg = Data()
        msg.append(Data("ch-v2-c2h|".utf8))
        msg.append(Data(hostId.utf8))
        msg.append(Data("|".utf8))
        msg.append(clientPub)
        msg.append(Data("|".utf8))
        msg.append(clientNonce)
        let mac = HMAC<SHA256>.authenticationCode(for: msg, using: SymmetricKey(data: psk))
        return Data(mac)
    }

    public static func computeServerProof(
        psk: Data,
        hostId: String,
        clientPub: Data,
        serverPub: Data,
        clientNonce: Data,
        serverNonce: Data
    ) -> Data {
        var msg = Data()
        msg.append(Data("ch-v2-h2c|".utf8))
        msg.append(Data(hostId.utf8))
        msg.append(Data("|".utf8))
        msg.append(clientPub)
        msg.append(Data("|".utf8))
        msg.append(serverPub)
        msg.append(Data("|".utf8))
        msg.append(clientNonce)
        msg.append(Data("|".utf8))
        msg.append(serverNonce)
        let mac = HMAC<SHA256>.authenticationCode(for: msg, using: SymmetricKey(data: psk))
        return Data(mac)
    }

    public static func buildClientHello(
        hostId: String,
        psk: String,
        privateKey: P256.KeyAgreement.PrivateKey = P256.KeyAgreement.PrivateKey(),
        clientNonce: Data = randomNonce()
    ) throws -> (clientHello: Data, privateKey: P256.KeyAgreement.PrivateKey, clientNonce: Data) {
        let pskData = Data(psk.utf8)
        guard !pskData.isEmpty else {
            throw RelayV2OneShotError.invalidAccessKey
        }
        let clientPub = privateKey.publicKey.x963Representation
        guard clientPub.count == p256UncompressedKeyLength,
              clientNonce.count == nonceLength else {
            throw RelayV2OneShotError.invalidFrame
        }
        let proof = computeClientProof(
            psk: pskData,
            hostId: hostId,
            clientPub: clientPub,
            clientNonce: clientNonce
        )
        var frame = Data(capacity: 1 + p256UncompressedKeyLength + nonceLength + proofLength)
        frame.append(packetClientHello)
        frame.append(clientPub)
        frame.append(clientNonce)
        frame.append(proof)
        return (frame, privateKey, clientNonce)
    }

    public static func finishServerHello(
        serverHello: Data,
        hostId: String,
        psk: String,
        privateKey: P256.KeyAgreement.PrivateKey,
        clientNonce: Data
    ) throws -> RelayV2OneShotKeys {
        let pskData = Data(psk.utf8)
        guard !pskData.isEmpty else {
            throw RelayV2OneShotError.invalidAccessKey
        }
        let headerLen = 1 + p256UncompressedKeyLength + nonceLength + proofLength + 2
        guard serverHello.count >= headerLen + aesGcmTagLength,
              serverHello[serverHello.startIndex] == packetServerHello else {
            throw RelayV2OneShotError.invalidFrame
        }

        let base = serverHello.startIndex
        var offset = base + 1
        let serverPub = serverHello.subdata(in: offset..<(offset + p256UncompressedKeyLength))
        offset += p256UncompressedKeyLength
        let serverNonce = serverHello.subdata(in: offset..<(offset + nonceLength))
        offset += nonceLength
        let serverProof = serverHello.subdata(in: offset..<(offset + proofLength))
        offset += proofLength
        let metaLen = (Int(serverHello[offset]) << 8) | Int(serverHello[offset + 1])
        offset += 2
        guard serverHello.endIndex - offset == metaLen else {
            throw RelayV2OneShotError.invalidFrame
        }
        let encryptedMeta = serverHello.subdata(in: offset..<serverHello.endIndex)

        let clientPub = privateKey.publicKey.x963Representation
        let expectedProof = computeServerProof(
            psk: pskData,
            hostId: hostId,
            clientPub: clientPub,
            serverPub: serverPub,
            clientNonce: clientNonce,
            serverNonce: serverNonce
        )
        guard constantTimeEqual(serverProof, expectedProof) else {
            throw RelayV2OneShotError.serverAuthFailed
        }

        let peerPublicKey: P256.KeyAgreement.PublicKey
        do {
            peerPublicKey = try P256.KeyAgreement.PublicKey(x963Representation: serverPub)
        } catch {
            throw RelayV2OneShotError.invalidFrame
        }
        let sharedSecret: SharedSecret
        do {
            sharedSecret = try privateKey.sharedSecretFromKeyAgreement(with: peerPublicKey)
        } catch {
            throw RelayV2OneShotError.invalidFrame
        }

        let sharedSecretBytes = sharedSecret.withUnsafeBytes { Data($0) }
        var ikm = Data(capacity: sharedSecretBytes.count + pskData.count)
        ikm.append(sharedSecretBytes)
        ikm.append(pskData)

        var salt = Data(capacity: clientNonce.count + serverNonce.count)
        salt.append(clientNonce)
        salt.append(serverNonce)

        var info = Data()
        info.append(Data("ch-v2-session|".utf8))
        info.append(Data(hostId.utf8))

        let derived = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: ikm),
            salt: salt,
            info: info,
            outputByteCount: 96
        )
        let okm = derived.withUnsafeBytes { Data($0) }
        guard okm.count == 96 else {
            throw RelayV2OneShotError.invalidFrame
        }
        let keyC2H = SymmetricKey(data: okm.subdata(in: 0..<32))
        let keyH2C = SymmetricKey(data: okm.subdata(in: 32..<64))

        // Verify ServerHello encrypted metadata authenticates cleanly under keyH2C with seq 0.
        _ = try decryptAead(key: keyH2C, seq: 0, ciphertextAndTag: encryptedMeta)
        return RelayV2OneShotKeys(keyC2H: keyC2H, keyH2C: keyH2C)
    }

    public static func encodePlainMuxFrame(_ frame: RelayV2OneShotMuxFrame) -> Data {
        var out = Data(capacity: 5 + frame.payload.count)
        out.append(frame.type)
        var sid = frame.streamId.bigEndian
        withUnsafeBytes(of: &sid) { out.append(contentsOf: $0) }
        out.append(frame.payload)
        return out
    }

    public static func decodePlainMuxFrame(_ data: Data) throws -> RelayV2OneShotMuxFrame {
        guard data.count >= 5 else {
            throw RelayV2OneShotError.invalidFrame
        }
        let base = data.startIndex
        let type = data[base]
        let streamId =
            (UInt32(data[base + 1]) << 24)
            | (UInt32(data[base + 2]) << 16)
            | (UInt32(data[base + 3]) << 8)
            | UInt32(data[base + 4])
        let payload = data.subdata(in: (base + 5)..<data.endIndex)
        return RelayV2OneShotMuxFrame(type: type, streamId: streamId, payload: payload)
    }

    public static func encryptMuxFrame(
        key: SymmetricKey,
        seq: UInt64,
        frame: RelayV2OneShotMuxFrame
    ) throws -> Data {
        let seqBytes = encodeUInt64BE(seq)
        var nonceData = Data(repeating: 0, count: 4)
        nonceData.append(seqBytes)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let plaintext = encodePlainMuxFrame(frame)
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: seqBytes)

        var out = Data(capacity: 1 + 8 + sealed.ciphertext.count + sealed.tag.count)
        out.append(packetEncryptedMux)
        out.append(seqBytes)
        out.append(sealed.ciphertext)
        out.append(sealed.tag)
        return out
    }

    public static func decryptMuxFrame(
        key: SymmetricKey,
        expectedSeq: UInt64,
        encryptedFrame: Data
    ) throws -> RelayV2OneShotMuxFrame {
        guard encryptedFrame.count >= 1 + 8 + aesGcmTagLength,
              encryptedFrame[encryptedFrame.startIndex] == packetEncryptedMux else {
            throw RelayV2OneShotError.invalidFrame
        }
        let seq = try decodeUInt64BE(encryptedFrame, offset: 1)
        guard seq == expectedSeq else {
            throw RelayV2OneShotError.invalidFrame
        }
        let ciphertextAndTag = encryptedFrame.subdata(
            in: (encryptedFrame.startIndex + 9)..<encryptedFrame.endIndex
        )
        let plaintext = try decryptAead(key: key, seq: seq, ciphertextAndTag: ciphertextAndTag)
        return try decodePlainMuxFrame(plaintext)
    }

    private static func decryptAead(
        key: SymmetricKey,
        seq: UInt64,
        ciphertextAndTag: Data
    ) throws -> Data {
        guard ciphertextAndTag.count >= aesGcmTagLength else {
            throw RelayV2OneShotError.invalidFrame
        }
        let seqBytes = encodeUInt64BE(seq)
        var nonceData = Data(repeating: 0, count: 4)
        nonceData.append(seqBytes)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let splitIndex = ciphertextAndTag.endIndex - aesGcmTagLength
        let ciphertext = ciphertextAndTag.subdata(in: ciphertextAndTag.startIndex..<splitIndex)
        let tag = ciphertextAndTag.subdata(in: splitIndex..<ciphertextAndTag.endIndex)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
        do {
            return try AES.GCM.open(box, using: key, authenticating: seqBytes)
        } catch {
            throw RelayV2OneShotError.serverAuthFailed
        }
    }

    private static func constantTimeEqual(_ lhs: Data, _ rhs: Data) -> Bool {
        guard lhs.count == rhs.count else { return false }
        var diff: UInt8 = 0
        for (a, b) in zip(lhs, rhs) {
            diff |= (a ^ b)
        }
        return diff == 0
    }
}

public protocol RelayV2OneShotConnection: Sendable {
    func receive() async throws -> URLSessionWebSocketTask.Message
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func close()
}

public protocol RelayV2OneShotWebSocketTransport: Sendable {
    func connect(
        wsURL: URL,
        relayOrigin: Origin?,
        relayPin: String?,
        timeoutSeconds: TimeInterval
    ) async throws -> any RelayV2OneShotConnection
}

private final class PinnedOneShotDelegate: NSObject, URLSessionWebSocketDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let relayOrigin: Origin?
    private let expectedPin: String?

    init(relayOrigin: Origin?, expectedPin: String?) {
        self.relayOrigin = relayOrigin
        self.expectedPin = expectedPin
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let serverTrust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if let relayOrigin,
           let expectedPin,
           !expectedPin.isEmpty,
           relayOrigin.secure,
           relayOrigin.matchesHostAndPort(
               host: challenge.protectionSpace.host,
               port: challenge.protectionSpace.port
           ) {
            let chain = SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate]
            let leafDer = chain?.first.map { SecCertificateCopyData($0) as Data }
            if SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: challenge.protectionSpace.host,
                port: challenge.protectionSpace.port,
                certificateDer: leafDer,
                relayOrigin: relayOrigin,
                expectedPin: expectedPin
            ) {
                completionHandler(.useCredential, URLCredential(trust: serverTrust))
            } else {
                completionHandler(.cancelAuthenticationChallenge, nil)
            }
            return
        }

        completionHandler(.performDefaultHandling, nil)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private final class URLSessionOneShotConnection: RelayV2OneShotConnection, @unchecked Sendable {
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let timeoutTask: Task<Void, Never>

    init(
        session: URLSession,
        task: URLSessionWebSocketTask,
        timeoutSeconds: TimeInterval
    ) {
        self.session = session
        self.task = task
        self.timeoutTask = Task {
            let ns = UInt64(max(0.2, timeoutSeconds) * 1_000_000_000)
            try? await Task.sleep(nanoseconds: ns)
            guard !Task.isCancelled else { return }
            task.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
        }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await task.receive()
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        try await task.send(message)
    }

    func close() {
        timeoutTask.cancel()
        task.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }
}

public final class URLSessionRelayV2OneShotTransport: RelayV2OneShotWebSocketTransport, @unchecked Sendable {
    public init() {}

    public func connect(
        wsURL: URL,
        relayOrigin: Origin?,
        relayPin: String?,
        timeoutSeconds: TimeInterval
    ) async throws -> any RelayV2OneShotConnection {
        let clampedTimeout = max(0.5, min(timeoutSeconds, 5.0))
        let delegate = PinnedOneShotDelegate(relayOrigin: relayOrigin, expectedPin: relayPin)
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = clampedTimeout
        config.timeoutIntervalForResource = clampedTimeout

        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        var request = URLRequest(url: wsURL)
        request.httpShouldHandleCookies = false
        let task = session.webSocketTask(with: request)
        task.resume()
        return URLSessionOneShotConnection(
            session: session,
            task: task,
            timeoutSeconds: clampedTimeout
        )
    }
}

/// Short-timeout one-shot Relay v2 E2EE HTTP RPC client used to send `codexhost/apnsUnregister`
/// to non-active Relay v2 computers when deleting a computer or signing out.
public enum RelayV2OneShotHttpClient {
    @discardableResult
    public static func unregisterApns(
        relayV2: RelayV2Profile,
        accessKey: String,
        deviceId: String,
        timeoutSeconds: TimeInterval = 2.5,
        transport: any RelayV2OneShotWebSocketTransport = URLSessionRelayV2OneShotTransport()
    ) async -> Bool {
        let cleanDeviceId = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanKey = accessKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanHostId = relayV2.hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanDeviceId.isEmpty,
              !cleanKey.isEmpty,
              let wsURL = AccountConnectPairCrypto.buildRelayConnectWebSocketURL(
                  relayUrl: relayV2.relayUrl,
                  hostId: cleanHostId
              ) else {
            return false
        }

        let relayOrigin = SpkiPinVerifier.parseTlsOrigin(relayV2.relayUrl) ?? Origin.parse(relayV2.relayUrl)
        let clampedTimeout = max(0.5, min(timeoutSeconds, 5.0))

        do {
            let connection = try await transport.connect(
                wsURL: wsURL,
                relayOrigin: relayOrigin,
                relayPin: relayV2.pin,
                timeoutSeconds: clampedTimeout
            )
            defer { connection.close() }

            // 1. Wait for Relay v2 `{"type":"paired"}` control message.
            var paired = false
            while !paired {
                if Task.isCancelled { return false }
                let msg = try await connection.receive()
                if case .string(let text) = msg,
                   let data = text.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let msgType = obj["type"] as? String {
                    if msgType == "paired" {
                        paired = true
                    } else if msgType == "error" {
                        return false
                    }
                }
            }

            // 2. Complete 1-RTT E2EE handshake.
            let (clientHello, privateKey, clientNonce) = try RelayV2OneShotE2eeCodec.buildClientHello(
                hostId: cleanHostId,
                psk: cleanKey
            )
            try await connection.send(.data(clientHello))

            var serverHelloData: Data?
            while serverHelloData == nil {
                if Task.isCancelled { return false }
                let msg = try await connection.receive()
                if case .data(let data) = msg {
                    serverHelloData = data
                }
            }
            guard let serverHello = serverHelloData else { return false }
            let keys = try RelayV2OneShotE2eeCodec.finishServerHello(
                serverHello: serverHello,
                hostId: cleanHostId,
                psk: cleanKey,
                privateKey: privateKey,
                clientNonce: clientNonce
            )

            // 3. Send POST /api/codexhost/apnsUnregister over encrypted HTTP Mux stream 1.
            let rpcPayload: [String: Any] = [
                "type": "client-request",
                "rpcId": "ios-unreg-\(UUID().uuidString.lowercased())",
                "method": "codexhost/apnsUnregister",
                "payload": [
                    "args": [
                        "deviceId": cleanDeviceId,
                    ],
                ],
            ]
            let rpcBody = try JSONSerialization.data(withJSONObject: rpcPayload)
            let reqHeadObj: [String: Any] = [
                "method": "POST",
                "path": "/api/codexhost/apnsUnregister",
                "headers": [
                    "content-type": "application/json",
                ],
                "hasBody": true,
            ]
            let reqHeadData = try JSONSerialization.data(withJSONObject: reqHeadObj)

            let streamId: UInt32 = 1
            let headFrame = try RelayV2OneShotE2eeCodec.encryptMuxFrame(
                key: keys.keyC2H,
                seq: 1,
                frame: RelayV2OneShotMuxFrame(
                    type: RelayV2OneShotE2eeCodec.muxHttpReqHead,
                    streamId: streamId,
                    payload: reqHeadData
                )
            )
            let bodyFrame = try RelayV2OneShotE2eeCodec.encryptMuxFrame(
                key: keys.keyC2H,
                seq: 2,
                frame: RelayV2OneShotMuxFrame(
                    type: RelayV2OneShotE2eeCodec.muxHttpReqBody,
                    streamId: streamId,
                    payload: rpcBody
                )
            )
            let endFrame = try RelayV2OneShotE2eeCodec.encryptMuxFrame(
                key: keys.keyC2H,
                seq: 3,
                frame: RelayV2OneShotMuxFrame(
                    type: RelayV2OneShotE2eeCodec.muxHttpReqEnd,
                    streamId: streamId,
                    payload: Data()
                )
            )
            try await connection.send(.data(headFrame))
            try await connection.send(.data(bodyFrame))
            try await connection.send(.data(endFrame))

            // 4. Read HTTP response head/end frames until completion (bounded by connection timeout).
            var expectedRecvSeq: UInt64 = 1
            var statusCode: Int?
            while !Task.isCancelled {
                let msg = try await connection.receive()
                guard case .data(let rawFrame) = msg else { continue }
                let mux = try RelayV2OneShotE2eeCodec.decryptMuxFrame(
                    key: keys.keyH2C,
                    expectedSeq: expectedRecvSeq,
                    encryptedFrame: rawFrame
                )
                expectedRecvSeq += 1
                guard mux.streamId == streamId else { continue }
                if mux.type == RelayV2OneShotE2eeCodec.muxHttpResHead {
                    if let head = try? JSONSerialization.jsonObject(with: mux.payload) as? [String: Any],
                       let status = (head["status"] as? NSNumber)?.intValue {
                        statusCode = status
                    }
                } else if mux.type == RelayV2OneShotE2eeCodec.muxHttpResEnd {
                    return statusCode.map { (200..<300).contains($0) } ?? false
                } else if mux.type == RelayV2OneShotE2eeCodec.muxStreamRst {
                    return false
                }
            }
            return false
        } catch {
            // Best-effort cleanup; offline/timeout/auth errors never block local deletion.
            return false
        }
    }
}
