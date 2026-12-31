import CodexHostCore
import Foundation
import Network
import OSLog
import Security

/// Native Relay v2 transport backed exclusively by Apple `Network.framework` (`NWConnection` +
/// `NWProtocolTLS` + `NWProtocolWebSocket`) so pinned bare-IP high-port nodes verify the leaf
/// certificate SPKI during the TLS handshake before sending any HTTP/WebSocket bytes and bypass
/// `WKWebView` / `URLSession` ATS restrictions cleanly.
final class NativeRelayTransport: @unchecked Sendable {
    private static let logger = Logger(subsystem: "ai.bytepioneer.codexhost.ios", category: "NativeRelayTransport")
    private static let defaultTimeoutMs = 10_000
    private static let minTimeoutMs = 1_000
    private static let maxTimeoutMs = 30_000
    private static let webSocketConnectTimeoutSeconds = 15
    private static let maxWebSocketMessageBytes = 16 * 1024 * 1024
    private static let maxRawHttpResponseBytes = RelayHTTPResponseParser.maxBodyBytes + RelayHTTPResponseParser.maxHeaderBytes

    struct SessionID: Hashable, Sendable {
        let docId: String
        let requestId: String

        init?(_ body: [String: Any]) {
            guard let docId = body["docId"] as? String, !docId.isEmpty,
                  let requestId = body["id"] as? String, !requestId.isEmpty else { return nil }
            self.docId = docId
            self.requestId = requestId
        }
    }

    private final class FetchSession {
        let id: SessionID
        let request: AuthorizedRelayFetch
        let connection: NWConnection
        var timeoutItem: DispatchWorkItem?
        var buffer = Data()
        var finished = false

        init(id: SessionID, request: AuthorizedRelayFetch, connection: NWConnection) {
            self.id = id
            self.request = request
            self.connection = connection
        }
    }

    private final class WebSocketSession {
        let id: SessionID
        let connection: NWConnection
        var connectTimeoutItem: DispatchWorkItem?
        var opened = false
        var closed = false

        init(id: SessionID, connection: NWConnection) {
            self.id = id
            self.connection = connection
        }
    }

    private let queue = DispatchQueue(label: "ai.bytepioneer.codexhost.ios.relay-transport")
    private var policy: RelayTransportPolicy
    private let emitEventJSON: @Sendable (String) -> Void

    private var fetchSessions: [SessionID: FetchSession] = [:]
    private var webSocketSessions: [SessionID: WebSocketSession] = [:]
    private var invalidated = false

    init(
        policy: RelayTransportPolicy,
        emitEventJSON: @escaping @Sendable (String) -> Void
    ) {
        self.policy = policy
        self.emitEventJSON = emitEventJSON
    }

    // MARK: - Public Bridge Commands

    func currentCachedNodes() -> [RelayCatalogNode] {
        queue.sync { policy.cachedNodes }
    }

    func handleFetchJson(
        id: SessionID,
        url: String,
        pin: String?,
        timeoutMs: Int?,
        headers: [String: String]?
    ) {
        queue.async { [weak self] in
            guard let self, !self.invalidated else { return }
            switch self.policy.authorizeFetchJson(url: url, pin: pin, headers: headers) {
            case .denied(let reason):
                self.emitFetchReject(id: id, message: reason)
            case .allowed(let authorized):
                let clampedTimeout = min(
                    max(timeoutMs ?? Self.defaultTimeoutMs, Self.minTimeoutMs),
                    Self.maxTimeoutMs
                )
                self.startFetch(id: id, request: authorized, timeoutMs: clampedTimeout)
            }
        }
    }

    func handleWebSocketOpen(
        id: SessionID,
        url: String,
        pin: String?,
        protocols: [String]?
    ) {
        queue.async { [weak self] in
            guard let self, !self.invalidated else { return }
            switch self.policy.authorizeWebSocket(url: url, pin: pin, protocols: protocols) {
            case .denied(let reason):
                self.emitWsError(id: id, message: reason)
                self.emitWsClose(id: id, code: 1008, reason: "policy_violation", wasClean: false)
            case .allowed(let authorized):
                self.startWebSocket(id: id, request: authorized)
            }
        }
    }

    func handleWebSocketSendText(id: SessionID, data: String) {
        queue.async { [weak self] in
            guard let self, !self.invalidated, let session = self.webSocketSessions[id], !session.closed else {
                return
            }
            let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
            let context = NWConnection.ContentContext(identifier: "relay-text", metadata: [metadata])
            session.connection.send(
                content: Data(data.utf8),
                contentContext: context,
                isComplete: true,
                completion: .contentProcessed { [weak self] error in
                    guard let self, let error else { return }
                    self.failWebSocket(id: id, errorMessage: error.localizedDescription, reason: "send_failed")
                }
            )
        }
    }

    func handleWebSocketSendBinary(id: SessionID, base64Data: String) {
        queue.async { [weak self] in
            guard let self, !self.invalidated, let session = self.webSocketSessions[id], !session.closed else {
                return
            }
            guard let raw = Data(base64Encoded: base64Data) else {
                self.emitWsError(id: id, message: "invalid_base64_payload")
                return
            }
            let metadata = NWProtocolWebSocket.Metadata(opcode: .binary)
            let context = NWConnection.ContentContext(identifier: "relay-binary", metadata: [metadata])
            session.connection.send(
                content: raw,
                contentContext: context,
                isComplete: true,
                completion: .contentProcessed { [weak self] error in
                    guard let self, let error else { return }
                    self.failWebSocket(id: id, errorMessage: error.localizedDescription, reason: "send_failed")
                }
            )
        }
    }

    func handleWebSocketClose(id: SessionID, code: Int?, reason: String?) {
        queue.async { [weak self] in
            guard let self, !self.invalidated, let session = self.webSocketSessions[id], !session.closed else {
                return
            }
            let rawCode = code ?? 1000
            let normalizedCode = (rawCode == 1000 || (3000...4999).contains(rawCode)) ? rawCode : 1000
            let closeCodeValue = UInt16(normalizedCode)
            let closeReason = Self.truncateCloseReason(reason ?? "")
            if !session.opened {
                self.finishWebSocket(
                    id: id,
                    code: Int(closeCodeValue),
                    reason: closeReason,
                    wasClean: true,
                    cancelImmediately: true
                )
                return
            }

            let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
            metadata.closeCode = (try? NWProtocolWebSocket.CloseCode(rawValue: closeCodeValue))
                ?? .protocolCode(.normalClosure)
            let context = NWConnection.ContentContext(identifier: "relay-close", metadata: [metadata])
            let reasonData = closeReason.isEmpty ? nil : Data(closeReason.utf8)

            self.finishWebSocket(
                id: id,
                code: Int(closeCodeValue),
                reason: closeReason,
                wasClean: true,
                cancelImmediately: false
            )
            session.connection.send(
                content: reasonData,
                contentContext: context,
                isComplete: true,
                completion: .contentProcessed { _ in
                    session.connection.cancel()
                }
            )
        }
    }

    /// Cancels sockets that may have become half-open while suspended in the background and
    /// notifies JS with close code 1006 (`app_resumed`) so the relay mux reconnects immediately.
    func handleDidBecomeActiveAfterBackground(completion: @escaping @MainActor @Sendable () -> Void) {
        queue.async { [weak self] in
            guard let self, !self.invalidated else { return }
            let socketIDs = Array(self.webSocketSessions.keys)
            for id in socketIDs {
                self.finishWebSocket(id: id, code: 1006, reason: "app_resumed", wasClean: false)
            }
            let fetchIDs = Array(self.fetchSessions.keys)
            for id in fetchIDs {
                self.finishFetchWithError(id: id, message: "app_resumed")
            }
            // The close events and this barrier travel on the same serial queues.
            DispatchQueue.main.async(execute: completion)
        }
    }

    func invalidateAll() {
        queue.async {
            self.invalidated = true
            for session in self.fetchSessions.values {
                session.finished = true
                session.timeoutItem?.cancel()
                session.connection.cancel()
            }
            self.fetchSessions.removeAll()

            for session in self.webSocketSessions.values {
                session.closed = true
                session.connectTimeoutItem?.cancel()
                session.connectTimeoutItem = nil
                session.connection.cancel()
            }
            self.webSocketSessions.removeAll()
        }
    }

    // MARK: - Fetch Implementation (Network.framework HTTP/1.1 over TLS)

    private func startFetch(id: SessionID, request: AuthorizedRelayFetch, timeoutMs: Int) {
        guard let port = NWEndpoint.Port(rawValue: UInt16(request.origin.port)) else {
            emitFetchReject(id: id, message: "invalid_port")
            return
        }
        let endpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(request.origin.host), port: port)
        let tlsOptions = makeTLSOptions(expectedPin: request.pin)
        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.connectionTimeout = max(1, (timeoutMs + 999) / 1000)
        let parameters = NWParameters(tls: tlsOptions, tcp: tcpOptions)
        let connection = NWConnection(to: endpoint, using: parameters)
        let session = FetchSession(id: id, request: request, connection: connection)
        fetchSessions[id] = session

        let timeoutItem = DispatchWorkItem { [weak self] in
            self?.finishFetchWithError(id: id, message: "timeout")
        }
        session.timeoutItem = timeoutItem
        queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: timeoutItem)

        connection.stateUpdateHandler = { [weak self] state in
            guard let self else {
                session.connection.cancel()
                return
            }
            switch state {
            case .ready:
                self.sendHttpGetRequest(for: session)
            case .waiting(let error):
                if Self.isTerminalWaitingError(error) {
                    self.finishFetchWithError(id: id, message: error.localizedDescription)
                } else {
                    Self.logger.debug("Fetch connection waiting (transient): \(error.localizedDescription, privacy: .public)")
                }
            case .failed(let error):
                self.finishFetchWithError(id: id, message: error.localizedDescription)
            case .cancelled:
                self.finishFetchWithError(id: id, message: "cancelled")
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func sendHttpGetRequest(for session: FetchSession) {
        guard !session.finished, !invalidated else { return }
        let origin = session.request.origin
        let hostHeader = origin.port == 443 ? origin.socketHost : "\(origin.socketHost):\(origin.port)"

        var lines: [String] = [
            "GET \(session.request.requestTarget) HTTP/1.1",
            "Host: \(hostHeader)",
            "Connection: close",
            "Accept-Encoding: identity",
        ]
        let hasAccept = session.request.headers.contains { $0.name.caseInsensitiveCompare("Accept") == .orderedSame }
        if !hasAccept {
            lines.append("Accept: application/json")
        }
        for header in session.request.headers {
            lines.append("\(header.name): \(header.value)")
        }
        lines.append("")
        lines.append("")

        let rawRequest = Data(lines.joined(separator: "\r\n").utf8)
        session.connection.send(
            content: rawRequest,
            contentContext: .defaultMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] error in
                guard let self else {
                    session.connection.cancel()
                    return
                }
                if let error {
                    self.finishFetchWithError(id: session.id, message: error.localizedDescription)
                    return
                }
                self.receiveHttpChunk(for: session)
            }
        )
    }

    private func receiveHttpChunk(for session: FetchSession) {
        guard !session.finished, !invalidated else { return }
        session.connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else {
                session.connection.cancel()
                return
            }
            guard !session.finished, !self.invalidated else { return }
            if let data, !data.isEmpty {
                if session.buffer.count + data.count > Self.maxRawHttpResponseBytes {
                    self.finishFetchWithError(id: session.id, message: "response_too_large")
                    return
                }
                session.buffer.append(data)
            }
            if let error {
                if !session.buffer.isEmpty, let parsed = RelayHTTPResponseParser.parse(session.buffer) {
                    self.finishFetchWithResponse(id: session.id, response: parsed)
                } else {
                    self.finishFetchWithError(id: session.id, message: error.localizedDescription)
                }
                return
            }
            if isComplete {
                if let parsed = RelayHTTPResponseParser.parse(session.buffer) {
                    self.finishFetchWithResponse(id: session.id, response: parsed)
                } else {
                    self.finishFetchWithError(id: session.id, message: "invalid_http_response")
                }
                return
            }
            self.receiveHttpChunk(for: session)
        }
    }

    private func finishFetchWithResponse(id: SessionID, response: RelayHTTPResponse) {
        guard let session = fetchSessions.removeValue(forKey: id), !session.finished else { return }
        session.finished = true
        session.timeoutItem?.cancel()
        session.connection.cancel()

        if session.request.isOfficialCatalog && response.status == 200 {
            _ = policy.ingestCatalog(bodyText: response.bodyText)
        }

        emitJSON(id, [
            "type": "fetchResolve",
            "status": response.status,
            "bodyText": response.bodyText,
        ])
    }

    private func finishFetchWithError(id: SessionID, message: String) {
        guard let session = fetchSessions.removeValue(forKey: id), !session.finished else { return }
        session.finished = true
        session.timeoutItem?.cancel()
        session.connection.cancel()
        emitFetchReject(id: id, message: message)
    }

    // MARK: - WebSocket Implementation (Network.framework NWProtocolWebSocket over TLS)

    private func startWebSocket(id: SessionID, request: AuthorizedRelayWebSocket) {
        let tlsOptions = makeTLSOptions(expectedPin: request.pin)
        let wsOptions = NWProtocolWebSocket.Options(.version13)
        wsOptions.autoReplyPing = true
        wsOptions.maximumMessageSize = Self.maxWebSocketMessageBytes
        if !request.protocols.isEmpty {
            wsOptions.setSubprotocols(request.protocols)
        }

        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.connectionTimeout = Self.webSocketConnectTimeoutSeconds
        let parameters = NWParameters(tls: tlsOptions, tcp: tcpOptions)
        parameters.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)

        let connection = NWConnection(to: .url(request.url), using: parameters)
        let session = WebSocketSession(id: id, connection: connection)
        webSocketSessions[id] = session

        let connectTimeoutItem = DispatchWorkItem { [weak self] in
            guard let self, let current = self.webSocketSessions[id], !current.opened, !current.closed else {
                return
            }
            self.failWebSocket(id: id, errorMessage: "timeout", reason: "connect_timeout")
        }
        session.connectTimeoutItem = connectTimeoutItem
        queue.asyncAfter(
            deadline: .now() + .seconds(Self.webSocketConnectTimeoutSeconds),
            execute: connectTimeoutItem
        )

        connection.stateUpdateHandler = { [weak self] state in
            guard let self else {
                session.connection.cancel()
                return
            }
            guard !self.invalidated else { return }
            switch state {
            case .ready:
                guard !session.closed, !session.opened else { return }
                session.connectTimeoutItem?.cancel()
                session.connectTimeoutItem = nil
                session.opened = true
                let wsMeta = connection.metadata(definition: NWProtocolWebSocket.definition)
                    as? NWProtocolWebSocket.Metadata
                let negotiated = wsMeta?.selectedSubprotocol ?? ""
                self.emitJSON(id, [
                    "type": "wsOpen",
                    "protocol": negotiated,
                ])
                self.receiveWebSocketMessage(for: session)
            case .waiting(let error):
                if Self.isTerminalWaitingError(error) {
                    self.failWebSocket(id: id, errorMessage: error.localizedDescription, reason: "network_error")
                } else {
                    Self.logger.debug("WebSocket connection waiting (transient): \(error.localizedDescription, privacy: .public)")
                }
            case .failed(let error):
                self.failWebSocket(id: id, errorMessage: error.localizedDescription, reason: "network_error")
            case .cancelled:
                self.finishWebSocket(id: id, code: 1006, reason: "cancelled", wasClean: false)
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func receiveWebSocketMessage(for session: WebSocketSession) {
        guard !session.closed, !invalidated else { return }
        session.connection.receiveMessage { [weak self] content, context, _, error in
            guard let self else {
                session.connection.cancel()
                return
            }
            guard !session.closed, !self.invalidated else { return }

            if let error {
                self.failWebSocket(id: session.id, errorMessage: error.localizedDescription, reason: "receive_error")
                return
            }

            let wsMeta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                as? NWProtocolWebSocket.Metadata
            switch wsMeta?.opcode {
            case .text:
                let text = content.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                self.emitJSON(session.id, [
                    "type": "wsMessage",
                    "kind": "text",
                    "data": text,
                ])
            case .binary:
                let b64 = (content ?? Data()).base64EncodedString()
                self.emitJSON(session.id, [
                    "type": "wsMessage",
                    "kind": "binary",
                    "base64Data": b64,
                ])
            case .close:
                let code = wsMeta.map { Self.numericCloseCode($0.closeCode) } ?? 1000
                let reason = content.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                self.finishWebSocket(id: session.id, code: code, reason: reason, wasClean: true)
                return
            default:
                if let content, !content.isEmpty {
                    let b64 = content.base64EncodedString()
                    self.emitJSON(session.id, [
                        "type": "wsMessage",
                        "kind": "binary",
                        "base64Data": b64,
                    ])
                }
            }

            if !session.closed {
                self.receiveWebSocketMessage(for: session)
            }
        }
    }

    private func failWebSocket(id: SessionID, errorMessage: String, reason: String) {
        guard let session = webSocketSessions[id], !session.closed else { return }
        emitWsError(id: id, message: errorMessage)
        finishWebSocket(id: id, code: 1006, reason: reason, wasClean: false)
    }

    private func finishWebSocket(
        id: SessionID,
        code: Int,
        reason: String,
        wasClean: Bool,
        cancelImmediately: Bool = true
    ) {
        guard let session = webSocketSessions.removeValue(forKey: id), !session.closed else { return }
        session.closed = true
        session.connectTimeoutItem?.cancel()
        session.connectTimeoutItem = nil
        if cancelImmediately {
            session.connection.cancel()
        }
        emitWsClose(id: id, code: code, reason: reason, wasClean: wasClean)
    }

    private static func isTerminalWaitingError(_ error: NWError) -> Bool {
        if case .tls = error {
            return true
        }
        return false
    }

    // MARK: - TLS Pinning & JSON Dispatch Helpers

    private func makeTLSOptions(expectedPin: String?) -> NWProtocolTLS.Options {
        let tlsOptions = NWProtocolTLS.Options()
        if let expectedPin {
            sec_protocol_options_set_verify_block(
                tlsOptions.securityProtocolOptions,
                { _, secTrust, completion in
                    let trust = sec_trust_copy_ref(secTrust).takeRetainedValue()
                    let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate]
                    let leafDer = chain?.first.map { SecCertificateCopyData($0) as Data }
                    let matched = SpkiPinVerifier.matches(certificateDer: leafDer, expectedPin: expectedPin)
                    completion(matched)
                },
                queue
            )
        }
        return tlsOptions
    }

    private static func truncateCloseReason(_ reason: String) -> String {
        let maxBytes = 123
        if reason.utf8.count <= maxBytes { return reason }
        var out = ""
        var used = 0
        for scalar in reason.unicodeScalars {
            let len = scalar.utf8.count
            if used + len > maxBytes { break }
            out.unicodeScalars.append(scalar)
            used += len
        }
        return out
    }

    private static func numericCloseCode(_ closeCode: NWProtocolWebSocket.CloseCode) -> Int {
        switch closeCode {
        case .protocolCode(let defined):
            return Int(defined.rawValue)
        case .applicationCode(let code):
            return Int(code)
        case .privateCode(let code):
            return Int(code)
        @unknown default:
            return 1000
        }
    }

    private func emitFetchReject(id: SessionID, message: String) {
        emitJSON(id, [
            "type": "fetchReject",
            "message": message,
        ])
    }

    private func emitWsError(id: SessionID, message: String) {
        emitJSON(id, [
            "type": "wsError",
            "message": message,
        ])
    }

    private func emitWsClose(id: SessionID, code: Int, reason: String, wasClean: Bool) {
        emitJSON(id, [
            "type": "wsClose",
            "code": code,
            "reason": reason,
            "wasClean": wasClean,
        ])
    }

    private func emitJSON(_ id: SessionID, _ payload: [String: Any]) {
        var object = payload
        object["docId"] = id.docId
        object["id"] = id.requestId
        guard !invalidated,
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        emitEventJSON(json)
    }
}
