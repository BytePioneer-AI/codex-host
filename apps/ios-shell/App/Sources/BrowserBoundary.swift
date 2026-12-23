import CodexHostCore
import Foundation
import Network
import Security
import WebKit

private final class OnceContinuation<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Never>?

    init(_ continuation: CheckedContinuation<T, Never>) {
        self.continuation = continuation
    }

    func resume(returning value: T) {
        lock.lock()
        let pending = continuation
        continuation = nil
        lock.unlock()
        pending?.resume(returning: value)
    }
}

/// Loopback TCP listener that rejects every incoming connection immediately.
/// Paired with `WKWebsiteDataStore.proxyConfigurations` (`allowFailover = false`),
/// any connection whose host is not explicitly excluded fails closed without leaking off-origin traffic.
actor LocalDenyProxy {
    static let shared = LocalDenyProxy()

    private let queue = DispatchQueue(label: "ai.bytepioneer.codexhost.ios.deny-proxy")
    private var listener: NWListener?
    private var boundPort: NWEndpoint.Port?

    func ensurePort() async -> NWEndpoint.Port? {
        if let port = boundPort, let listener, listener.state == .ready {
            return port
        }
        listener?.cancel()
        listener = nil
        boundPort = nil

        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)

        guard let newListener = try? NWListener(using: params) else {
            return nil
        }

        newListener.newConnectionHandler = { connection in
            connection.cancel()
        }

        let port: NWEndpoint.Port? = await withCheckedContinuation { continuation in
            let once = OnceContinuation(continuation)
            newListener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    once.resume(returning: newListener.port)
                case .failed, .cancelled:
                    once.resume(returning: nil)
                default:
                    break
                }
            }
            newListener.start(queue: queue)
        }

        if let port {
            self.listener = newListener
            self.boundPort = port
            return port
        } else {
            newListener.cancel()
            return nil
        }
    }
}

enum BrowserBoundary {
    @MainActor
    static func makeIsolatedDataStore(
        for hostID: UUID,
        allowedOrigins: [Origin]
    ) async -> WKWebsiteDataStore? {
        guard let rejectPort = await LocalDenyProxy.shared.ensurePort() else {
            return nil
        }
        let dataStore = WKWebsiteDataStore(forIdentifier: hostID)
        var proxyConfig = ProxyConfiguration(
            httpCONNECTProxy: .hostPort(host: .ipv4(.loopback), port: rejectPort)
        )
        proxyConfig.allowFailover = false
        proxyConfig.excludedDomains = allowedExcludedDomains(for: allowedOrigins)
        dataStore.proxyConfigurations = [proxyConfig]
        return dataStore
    }

    static func allowedExcludedDomains(for origins: [Origin]) -> [String] {
        var domains: [String] = []
        var seen = Set<String>()
        for origin in origins {
            if seen.insert(origin.host).inserted {
                domains.append(origin.host)
            }
        }
        return domains
    }

    @MainActor
    static func compileContentRuleList(
        hostID: UUID,
        allowedOrigins: [Origin]
    ) async -> WKContentRuleList? {
        let json = NativeBridgeScript.makeContentRuleListJSON(allowedOrigins: allowedOrigins)
        let identifier = "codexhost-boundary-\(hostID.uuidString)"
        return try? await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: identifier,
            encodedContentRuleList: json
        )
    }

    static func evaluateServerTrust(
        challenge: URLAuthenticationChallenge,
        relayOrigin: Origin?,
        expectedPin: String?
    ) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let serverTrust = challenge.protectionSpace.serverTrust else {
            return (.performDefaultHandling, nil)
        }

        let host = challenge.protectionSpace.host
        let port = challenge.protectionSpace.port

        // Only apply self-signed SPKI pinning when host + port match the configured HTTPS relay origin.
        if let relayOrigin,
           let expectedPin,
           relayOrigin.secure,
           relayOrigin.matchesHostAndPort(host: host, port: port) {
            let chain = SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate]
            let leafDer = chain?.first.map { SecCertificateCopyData($0) as Data }
            if SpkiPinVerifier.shouldProceedPinnedChallenge(
                host: host,
                port: port,
                certificateDer: leafDer,
                relayOrigin: relayOrigin,
                expectedPin: expectedPin
            ) {
                return (.useCredential, URLCredential(trust: serverTrust))
            }
            return (.cancelAuthenticationChallenge, nil)
        }

        return (.performDefaultHandling, nil)
    }

    static func matchesSecurityOrigin(_ securityOrigin: WKSecurityOrigin, expected: Origin) -> Bool {
        let scheme = securityOrigin.`protocol`.lowercased()
        guard scheme == expected.scheme else { return false }
        let port = securityOrigin.port == 0 ? (scheme == "https" ? 443 : 80) : securityOrigin.port
        return expected.matchesHostAndPort(host: securityOrigin.host, port: port)
    }
}
