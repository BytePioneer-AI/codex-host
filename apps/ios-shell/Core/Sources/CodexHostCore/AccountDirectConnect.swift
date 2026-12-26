import CryptoKit
import Foundation
import Security

public enum AccountConnectPairPacketType {
    public static let hello: UInt8 = 0x07
    public static let ok: UInt8 = 0x08
    public static let error: UInt8 = 0x09
}

public enum AccountConnectPairConstants {
    public static let protocolVersion = 1
    public static let transcriptPrefix = "codexhost-account-connect-pair-v1"
    public static let httpPath = "/api/account-connect-pair"
    public static let defaultTimeoutSeconds: TimeInterval = 12
}

public struct AccountConnectTicketResponse: Codable, Equatable, Sendable {
    public let ticket: String
    public let expiresAt: Int64?
    public let targetDeviceId: String

    public init(ticket: String, expiresAt: Int64? = nil, targetDeviceId: String) {
        self.ticket = ticket
        self.expiresAt = expiresAt
        self.targetDeviceId = targetDeviceId
    }
}

public struct AccountConnectPairRequest: Codable, Equatable, Sendable {
    public let v: Int
    public let requestId: String
    public let ticket: String
    public let fromDeviceId: String
    public let clientPubKey: String
    public let clientName: String?
    public let clientPlatform: String?

    public init(
        v: Int = AccountConnectPairConstants.protocolVersion,
        requestId: String,
        ticket: String,
        fromDeviceId: String,
        clientPubKey: String,
        clientName: String? = nil,
        clientPlatform: String? = AccountServiceConstants.clientKind
    ) {
        self.v = v
        self.requestId = requestId
        self.ticket = ticket
        self.fromDeviceId = fromDeviceId
        self.clientPubKey = clientPubKey
        let trimmedName = clientName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.clientName = (trimmedName?.isEmpty == false) ? String(trimmedName!.prefix(120)) : nil
        let trimmedPlatform = clientPlatform?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.clientPlatform = (trimmedPlatform?.isEmpty == false) ? trimmedPlatform : nil
    }
}

public struct AccountConnectPairOkResponse: Codable, Equatable, Sendable {
    public let v: Int
    public let ok: Bool
    public let requestId: String
    public let toDeviceId: String
    public let serverPubKey: String
    public let ciphertext: String
    public let hostSignature: String

    public init(
        v: Int = AccountConnectPairConstants.protocolVersion,
        ok: Bool = true,
        requestId: String,
        toDeviceId: String,
        serverPubKey: String,
        ciphertext: String,
        hostSignature: String
    ) {
        self.v = v
        self.ok = ok
        self.requestId = requestId
        self.toDeviceId = toDeviceId
        self.serverPubKey = serverPubKey
        self.ciphertext = ciphertext
        self.hostSignature = hostSignature
    }
}

public struct AccountConnectPairErrorResponse: Codable, Equatable, Sendable {
    public let v: Int
    public let ok: Bool
    public let requestId: String
    public let code: String
    public let error: String

    public init(
        v: Int = AccountConnectPairConstants.protocolVersion,
        ok: Bool = false,
        requestId: String,
        code: String,
        error: String
    ) {
        self.v = v
        self.ok = ok
        self.requestId = requestId
        self.code = code
        self.error = error
    }
}

public enum AccountConnectPairReply: Equatable, Sendable {
    case ok(AccountConnectPairOkResponse)
    case error(AccountConnectPairErrorResponse)
}

public enum AccountDirectConnectError: Error, Equatable, Sendable {
    case invalidDevice
    case missingHostPublicKey
    case missingEndpoint
    case hostUnreachable(closeCode: Int?, detail: String?)
    case hostSignatureInvalid
    case hostRejected(code: String, message: String?)
    case ticketInvalid(message: String?)
    case malformedResponse
    case cryptoFailure(DevicePairCryptoError)
    case payloadInvalid(PairPeerShareConversionError)
}

public struct AccountDirectConnectResult: Equatable, Sendable {
    public let requestId: String
    public let sasCode: String
    public let payload: PairPeerSharePayload

    public init(requestId: String, sasCode: String, payload: PairPeerSharePayload) {
        self.requestId = requestId
        self.sasCode = sasCode
        self.payload = payload
    }
}

public enum AccountConnectPairWire {
    public static func encodeHelloFrame(_ request: AccountConnectPairRequest) throws -> Data {
        let jsonData = try JSONEncoder().encode(request)
        var frame = Data(capacity: 1 + jsonData.count)
        frame.append(AccountConnectPairPacketType.hello)
        frame.append(jsonData)
        return frame
    }

    public static func decodeReplyFrame(_ data: Data) throws -> AccountConnectPairReply {
        guard data.count >= 2 else {
            throw AccountDirectConnectError.malformedResponse
        }
        let packetType = data[data.startIndex]
        let payloadData = data.subdata(in: (data.startIndex + 1)..<data.endIndex)
        let decoder = JSONDecoder()

        switch packetType {
        case AccountConnectPairPacketType.ok:
            guard let ok = try? decoder.decode(AccountConnectPairOkResponse.self, from: payloadData),
                  ok.v == AccountConnectPairConstants.protocolVersion,
                  ok.ok else {
                throw AccountDirectConnectError.malformedResponse
            }
            return .ok(ok)
        case AccountConnectPairPacketType.error:
            guard let err = try? decoder.decode(AccountConnectPairErrorResponse.self, from: payloadData),
                  err.v == AccountConnectPairConstants.protocolVersion,
                  !err.ok else {
                throw AccountDirectConnectError.malformedResponse
            }
            return .error(err)
        default:
            throw AccountDirectConnectError.malformedResponse
        }
    }
}

public enum AccountConnectPairCrypto {
    private static let ed25519PublicKeyRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}$")
    private static let ed25519SignatureRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{86}$")
    private static let relayHostIdRegex = try! NSRegularExpression(pattern: "^[a-z2-7]{26}$")

    public static func isValidHostPublicKey(_ base64Url: String) -> Bool {
        let trimmed = base64Url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard matches(ed25519PublicKeyRegex, trimmed),
              let raw = PairingLinkParser.decodeBase64URL(trimmed),
              raw.count == 32 else {
            return false
        }
        return (try? Curve25519.Signing.PublicKey(rawRepresentation: raw)) != nil
    }

    public static func isValidRelayHostId(_ hostId: String) -> Bool {
        matches(relayHostIdRegex, hostId)
    }

    /// Exact 7-line UTF-8 transcript signed by the desktop's Ed25519 identity key (no trailing newline).
    public static func buildTranscript(
        requestId: String,
        toDeviceId: String,
        fromDeviceId: String,
        clientPubKey: String,
        serverPubKey: String,
        ciphertext: String
    ) -> Data {
        let joined = [
            AccountConnectPairConstants.transcriptPrefix,
            requestId,
            toDeviceId,
            fromDeviceId,
            clientPubKey,
            serverPubKey,
            ciphertext,
        ].joined(separator: "\n")
        return Data(joined.utf8)
    }

    public static func verifyHostSignature(
        hostPublicKeyBase64Url: String,
        signatureBase64Url: String,
        requestId: String,
        toDeviceId: String,
        fromDeviceId: String,
        clientPubKey: String,
        serverPubKey: String,
        ciphertext: String
    ) -> Bool {
        let trimmedKey = hostPublicKeyBase64Url.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSig = signatureBase64Url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard matches(ed25519PublicKeyRegex, trimmedKey),
              matches(ed25519SignatureRegex, trimmedSig),
              let keyBytes = PairingLinkParser.decodeBase64URL(trimmedKey),
              keyBytes.count == 32,
              let sigBytes = PairingLinkParser.decodeBase64URL(trimmedSig),
              sigBytes.count == 64 else {
            return false
        }
        guard let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: keyBytes) else {
            return false
        }
        let transcript = buildTranscript(
            requestId: requestId,
            toDeviceId: toDeviceId,
            fromDeviceId: fromDeviceId,
            clientPubKey: clientPubKey,
            serverPubKey: serverPubKey,
            ciphertext: ciphertext
        )
        return publicKey.isValidSignature(sigBytes, for: transcript)
    }

    public static func generateRequestId() -> String {
        var bytes = [UInt8](repeating: 0, count: 12)
        for i in bytes.indices {
            bytes[i] = UInt8.random(in: 0...255)
        }
        return "ac_\(PairingLinkParser.encodeBase64URLWithoutPadding(Data(bytes)))"
    }

    public static func buildRelayConnectWebSocketURL(relayUrl: String, hostId: String) -> URL? {
        let trimmedRelay = relayUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedHostId = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidRelayHostId(trimmedHostId),
              var components = URLComponents(string: trimmedRelay),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http" || scheme == "wss" || scheme == "ws",
              let host = components.host, !host.isEmpty else {
            return nil
        }
        components.scheme = (scheme == "http" || scheme == "ws") ? "ws" : "wss"
        let basePath = components.path.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        components.path = "\(basePath)/v2/connect/\(trimmedHostId)"
        components.query = nil
        components.fragment = nil
        return components.url
    }

    public static func buildDirectPairHTTPURL(directOrigin: String) -> URL? {
        let trimmed = directOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let origin = Origin.parse(trimmed) else {
            return nil
        }
        return URL(string: "\(origin.address)\(AccountConnectPairConstants.httpPath)")
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return regex.firstMatch(in: value, range: range) != nil
    }
}

public protocol AccountDirectConnectKnockTransport: Sendable {
    func knockViaRelayV2(
        wsURL: URL,
        relayOrigin: Origin,
        relayPin: String?,
        helloFrame: Data,
        timeoutSeconds: TimeInterval
    ) async throws -> Data

    func knockViaDirectHTTP(
        url: URL,
        body: Data,
        timeoutSeconds: TimeInterval
    ) async throws -> (Data, HTTPURLResponse)
}

private final class PinnedRelayKnockDelegate: NSObject, URLSessionWebSocketDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let relayOrigin: Origin?
    private let expectedPin: String?
    private let lock = NSLock()
    private var capturedCloseCode: Int?

    init(relayOrigin: Origin?, expectedPin: String?) {
        self.relayOrigin = relayOrigin
        self.expectedPin = expectedPin
    }

    var closeCode: Int? {
        lock.withLock { capturedCloseCode }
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

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        lock.withLock {
            capturedCloseCode = closeCode.rawValue
        }
    }
}

private final class TimeoutFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var timedOut = false

    func markTimedOut() {
        lock.withLock { timedOut = true }
    }

    var isTimedOut: Bool {
        lock.withLock { timedOut }
    }
}

public final class URLSessionAccountKnockTransport: AccountDirectConnectKnockTransport, @unchecked Sendable {
    public init() {}

    public func knockViaRelayV2(
        wsURL: URL,
        relayOrigin: Origin,
        relayPin: String?,
        helloFrame: Data,
        timeoutSeconds: TimeInterval
    ) async throws -> Data {
        let delegate = PinnedRelayKnockDelegate(relayOrigin: relayOrigin, expectedPin: relayPin)
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = timeoutSeconds
        config.timeoutIntervalForResource = timeoutSeconds

        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        var request = URLRequest(url: wsURL)
        request.httpShouldHandleCookies = false
        // Explicitly never attach Authorization headers to Relay v2 connect sockets.
        let task = session.webSocketTask(with: request)

        let timeoutBox = TimeoutFlag()
        let timeoutTask = Task {
            let ns = UInt64(max(1, timeoutSeconds) * 1_000_000_000)
            try? await Task.sleep(nanoseconds: ns)
            guard !Task.isCancelled else { return }
            timeoutBox.markTimedOut()
            task.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
        }

        defer {
            timeoutTask.cancel()
            task.cancel(with: .normalClosure, reason: nil)
            session.invalidateAndCancel()
        }

        return try await withTaskCancellationHandler {
            task.resume()
            var sentHello = false

            while true {
                if Task.isCancelled {
                    throw CancellationError()
                }
                let message: URLSessionWebSocketTask.Message
                do {
                    message = try await task.receive()
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    if timeoutBox.isTimedOut {
                        throw AccountDirectConnectError.hostUnreachable(
                            closeCode: nil,
                            detail: "timeout"
                        )
                    }
                    let closeCode = delegate.closeCode ?? (task.closeCode == .invalid ? nil : task.closeCode.rawValue)
                    throw AccountDirectConnectError.hostUnreachable(
                        closeCode: closeCode,
                        detail: error.localizedDescription
                    )
                }

                switch message {
                case .string(let text):
                    guard let data = text.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let msgType = obj["type"] as? String else {
                        continue
                    }
                    if msgType == "paired", !sentHello {
                        sentHello = true
                        do {
                            try await task.send(.data(helloFrame))
                        } catch is CancellationError {
                            throw CancellationError()
                        } catch {
                            if timeoutBox.isTimedOut {
                                throw AccountDirectConnectError.hostUnreachable(
                                    closeCode: nil,
                                    detail: "timeout"
                                )
                            }
                            let closeCode = delegate.closeCode ?? (task.closeCode == .invalid ? nil : task.closeCode.rawValue)
                            throw AccountDirectConnectError.hostUnreachable(
                                closeCode: closeCode,
                                detail: error.localizedDescription
                            )
                        }
                    }
                case .data(let binaryData):
                    return binaryData
                @unknown default:
                    continue
                }
            }
        } onCancel: {
            timeoutTask.cancel()
            task.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
        }
    }

    public func knockViaDirectHTTP(
        url: URL,
        body: Data,
        timeoutSeconds: TimeInterval
    ) async throws -> (Data, HTTPURLResponse) {
        let delegate = PinnedRelayKnockDelegate(relayOrigin: nil, expectedPin: nil)
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = timeoutSeconds
        config.timeoutIntervalForResource = timeoutSeconds

        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer {
            session.invalidateAndCancel()
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        // Strictly omit Authorization header: only the 60s connect-ticket in JSON body is sent.
        request.httpBody = body

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw AccountDirectConnectError.hostUnreachable(closeCode: nil, detail: "Invalid HTTP response")
            }
            return (data, http)
        } catch is CancellationError {
            throw CancellationError()
        } catch let err as AccountDirectConnectError {
            throw err
        } catch {
            throw AccountDirectConnectError.hostUnreachable(
                closeCode: nil,
                detail: error.localizedDescription
            )
        }
    }
}

public enum AccountDirectConnector {
    public static func connect(
        device: AccountDevice,
        fromDeviceId: String,
        clientName: String?,
        clientPlatform: String = AccountServiceConstants.clientKind,
        apiClient: AccountAPIClient,
        knockTransport: AccountDirectConnectKnockTransport = URLSessionAccountKnockTransport(),
        timeoutSeconds: TimeInterval = AccountConnectPairConstants.defaultTimeoutSeconds
    ) async throws -> AccountDirectConnectResult {
        let targetDeviceId = device.deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetDeviceId.isEmpty else {
            throw AccountDirectConnectError.invalidDevice
        }
        guard let hostPublicKey = device.normalizedHostPublicKey else {
            throw AccountDirectConnectError.missingHostPublicKey
        }
        let endpoint = device.endpointKind
        guard endpoint != .unavailable else {
            throw AccountDirectConnectError.missingEndpoint
        }

        let ticketResponse = try await apiClient.requestConnectTicket(
            deviceId: targetDeviceId,
            clientDeviceId: fromDeviceId,
            clientName: clientName,
            clientPlatform: clientPlatform
        )
        let ticket = ticketResponse.ticket.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !ticket.isEmpty, ticketResponse.targetDeviceId == targetDeviceId else {
            throw AccountDirectConnectError.malformedResponse
        }

        let ephemeral = DevicePairCrypto.generateEphemeralKeyPair()
        let requestId = AccountConnectPairCrypto.generateRequestId()
        let requestPayload = AccountConnectPairRequest(
            v: AccountConnectPairConstants.protocolVersion,
            requestId: requestId,
            ticket: ticket,
            fromDeviceId: fromDeviceId,
            clientPubKey: ephemeral.publicKeyBase64Url,
            clientName: clientName,
            clientPlatform: clientPlatform
        )

        let okResponse: AccountConnectPairOkResponse
        switch endpoint {
        case .relay(let relayUrl, let hostId, let pin):
            guard let wsURL = AccountConnectPairCrypto.buildRelayConnectWebSocketURL(
                relayUrl: relayUrl,
                hostId: hostId
            ),
            let relayOrigin = SpkiPinVerifier.parseTlsOrigin(relayUrl) else {
                throw AccountDirectConnectError.missingEndpoint
            }
            let helloFrame = try AccountConnectPairWire.encodeHelloFrame(requestPayload)
            let replyFrame = try await knockTransport.knockViaRelayV2(
                wsURL: wsURL,
                relayOrigin: relayOrigin,
                relayPin: pin,
                helloFrame: helloFrame,
                timeoutSeconds: timeoutSeconds
            )
            switch try AccountConnectPairWire.decodeReplyFrame(replyFrame) {
            case .ok(let ok):
                okResponse = ok
            case .error(let err):
                throw mapHostPairError(code: err.code, message: err.error)
            }

        case .direct(let directOrigin):
            guard let httpURL = AccountConnectPairCrypto.buildDirectPairHTTPURL(directOrigin: directOrigin) else {
                throw AccountDirectConnectError.missingEndpoint
            }
            let bodyData = try JSONEncoder().encode(requestPayload)
            let (responseData, httpResponse) = try await knockTransport.knockViaDirectHTTP(
                url: httpURL,
                body: bodyData,
                timeoutSeconds: timeoutSeconds
            )
            let decoder = JSONDecoder()
            if (200..<300).contains(httpResponse.statusCode),
               let ok = try? decoder.decode(AccountConnectPairOkResponse.self, from: responseData),
               ok.v == AccountConnectPairConstants.protocolVersion,
               ok.ok {
                okResponse = ok
            } else if let err = try? decoder.decode(AccountConnectPairErrorResponse.self, from: responseData) {
                throw mapHostPairError(code: err.code, message: err.error)
            } else {
                throw AccountDirectConnectError.hostUnreachable(
                    closeCode: httpResponse.statusCode,
                    detail: nil
                )
            }

        case .unavailable:
            throw AccountDirectConnectError.missingEndpoint
        }

        // Verify envelope metadata and Ed25519 host signature BEFORE any ECDH or decryption.
        guard okResponse.v == AccountConnectPairConstants.protocolVersion,
              okResponse.ok,
              okResponse.requestId == requestId,
              okResponse.toDeviceId == targetDeviceId else {
            throw AccountDirectConnectError.malformedResponse
        }

        guard AccountConnectPairCrypto.verifyHostSignature(
            hostPublicKeyBase64Url: hostPublicKey,
            signatureBase64Url: okResponse.hostSignature,
            requestId: requestId,
            toDeviceId: targetDeviceId,
            fromDeviceId: fromDeviceId,
            clientPubKey: ephemeral.publicKeyBase64Url,
            serverPubKey: okResponse.serverPubKey,
            ciphertext: okResponse.ciphertext
        ) else {
            throw AccountDirectConnectError.hostSignatureInvalid
        }

        let sessionKeys: DerivedPairSessionKeys
        let payload: PairPeerSharePayload
        do {
            sessionKeys = try DevicePairCrypto.deriveSessionKeys(
                ownPrivateKey: ephemeral.privateKey,
                peerPublicKeyBase64Url: okResponse.serverPubKey,
                requestId: requestId,
                fromDeviceId: fromDeviceId,
                toDeviceId: targetDeviceId
            )
            payload = try DevicePairCrypto.decryptPeerShareEnvelope(
                key: sessionKeys.keyBtoA,
                ciphertextBase64Url: okResponse.ciphertext,
                requestId: requestId,
                fromDeviceId: fromDeviceId,
                toDeviceId: targetDeviceId,
                direction: "b2a"
            )
        } catch let cryptoError as DevicePairCryptoError {
            throw AccountDirectConnectError.cryptoFailure(cryptoError)
        }

        return AccountDirectConnectResult(
            requestId: requestId,
            sasCode: sessionKeys.sasCode,
            payload: payload
        )
    }

    private static func mapHostPairError(code: String, message: String?) -> AccountDirectConnectError {
        let normalizedCode = code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanedMessage = message?.trimmingCharacters(in: .whitespacesAndNewlines)
        let msg = (cleanedMessage?.isEmpty == false) ? cleanedMessage : nil
        switch normalizedCode {
        case "invalid_ticket", "replay":
            return .ticketInvalid(message: msg)
        case "share_unavailable":
            return .hostUnreachable(closeCode: nil, detail: msg)
        default:
            return .hostRejected(code: normalizedCode.isEmpty ? "pair_failed" : normalizedCode, message: msg)
        }
    }
}
