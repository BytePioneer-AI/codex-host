import CryptoKit
import Foundation
import Testing
@testable import CodexHostCore

@Suite("AccountSignalClient")
struct AccountSignalTests {
    private final class MutableClock: @unchecked Sendable {
        private let lock = NSLock()
        private var current: Date

        init(_ start: Date) {
            self.current = start
        }

        func now() -> Date {
            lock.withLock { current }
        }

        func advance(seconds: TimeInterval) {
            lock.withLock { current = current.addingTimeInterval(seconds) }
        }
    }

    private final class MockSignalWSConnection: AccountSignalWebSocketConnection, @unchecked Sendable {
        private let lock = NSLock()
        private var incoming: [Result<String, Error>]
        private(set) var sentTexts: [String] = []
        private(set) var closedCode: Int?

        init(incoming: [Result<String, Error>]) {
            self.incoming = incoming
        }

        func sendText(_ text: String) async throws {
            lock.withLock {
                sentTexts.append(text)
            }
        }

        func receiveText() async throws -> String {
            let next: Result<String, Error>? = lock.withLock {
                guard !incoming.isEmpty else { return nil }
                return incoming.removeFirst()
            }
            guard let next else {
                throw AccountSignalWebSocketCloseError(code: 1000, reason: "eof")
            }
            return try next.get()
        }

        func close(code: Int, reason: String?) async {
            lock.withLock {
                closedCode = code
            }
        }
    }

    private final class MockSignalWSTransport: AccountSignalWebSocketTransport, @unchecked Sendable {
        private let lock = NSLock()
        private let handler: @Sendable (URL, String) throws -> any AccountSignalWebSocketConnection
        private(set) var seenURLs: [URL] = []
        private(set) var seenBearers: [String] = []

        init(handler: @escaping @Sendable (URL, String) throws -> any AccountSignalWebSocketConnection) {
            self.handler = handler
        }

        func connect(url: URL, bearerToken: String) async throws -> any AccountSignalWebSocketConnection {
            lock.withLock {
                seenURLs.append(url)
                seenBearers.append(bearerToken)
            }
            return try handler(url, bearerToken)
        }
    }

    @Test func defaultClientDoesNotCallSignalEndpoints() async throws {
        final class RecordingTransport: AccountHTTPTransport, @unchecked Sendable {
            private let lock = NSLock()
            var paths: [String] = []

            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let url = request.url!
                lock.withLock { paths.append(url.path) }
                if url.path == "/v1/devices" {
                    return (
                        Data(#"{"devices":[]}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    )
                }
                return (
                    Data(#"{"hosts":[]}"#.utf8),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                )
            }
        }

        let transport = RecordingTransport()
        let creds = AccountCredentials(
            accessToken: "acc_1",
            refreshToken: "ref_1",
            relayToken: "rel_1",
            user: AccountUser(id: "u1", displayName: "Ada"),
            mobileDeviceId: "ios_default_1"
        )
        let client = AccountAPIClient(
            baseURL: "https://account.chost.dev",
            transport: transport,
            initialCredentials: creds
        )

        _ = try await client.fetchDevices()
        #expect(transport.paths.allSatisfy { !$0.hasPrefix("/v1/signal/") })
    }

    @Test func discoversMultiNetworkHostsEnforcesSignalManagedOfflineAndCompletesSelfHostedE2EEPairing() async throws {
        let ephemeralMobile = DevicePairCrypto.generateEphemeralKeyPair()
        let hostKeyPair = DevicePairCrypto.generateEphemeralKeyPair()
        let requestId = "spair_ios_selfhost_01"
        let fromDeviceId = "ios_mob_01"
        let targetDeviceId = "desk_self_hosted_1"

        let hostKeys = try DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey: hostKeyPair.privateKey,
            peerPublicKeyBase64Url: ephemeralMobile.publicKeyBase64Url,
            requestId: requestId,
            fromDeviceId: fromDeviceId,
            toDeviceId: targetDeviceId
        )
        let selfHostedPayload = PairPeerSharePayload(
            v: 1,
            origin: "https://self.example.com",
            token: "SelfHostedIosSecretToken1234567890",
            name: "Home Self-Hosted Mac",
            relayV2: PairPeerShareRelayV2(
                relayUrl: "https://self.example.com",
                hostId: "m5q2x7k3n3p4r4t6v2w5y7z2ab",
                trustDomain: "self-hosted"
            )
        )
        let plaintext = try JSONEncoder().encode(selfHostedPayload)
        let aad = Data("\(requestId):\(fromDeviceId):\(targetDeviceId):b2a".utf8)
        let sealed = try AES.GCM.seal(plaintext, using: hostKeys.keyBtoA, authenticating: aad)
        let encryptedBtoA = PairingLinkParser.encodeBase64URLWithoutPadding(sealed.combined!)

        final class DiscoveryTransport: AccountHTTPTransport, @unchecked Sendable {
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let url = request.url!
                if url.path == "/v1/signal/token" {
                    let body = """
                    {
                      "signalToken": "sig_ios_jwt_1",
                      "expiresAt": 1800000000000,
                      "signalUrl": "wss://signal.chost.dev/v1/signal/ws"
                    }
                    """
                    return (
                        Data(body.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    )
                }
                if url.path == "/v1/signal/devices" {
                    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer sig_ios_jwt_1")
                    let body = """
                    {
                      "serverTime": 1766700000000,
                      "devices": [
                        {
                          "deviceId": "desk_self_hosted_1",
                          "name": "Home Self-Hosted Mac",
                          "platform": "darwin",
                          "clientRole": "host",
                          "signalManaged": true,
                          "signalOnline": true,
                          "remoteAccessEnabled": true,
                          "reachability": "tailscale",
                          "transportKinds": ["self_hosted_relay", "tailscale"],
                          "relayHostId": "m5q2x7k3n3p4r4t6v2w5y7z2ab",
                          "shareFingerprint": "fp_self_12345678",
                          "supportsSignalPair": true,
                          "lastSeenAt": 1766700000000
                        },
                        {
                          "deviceId": "desk_signal_disconnected",
                          "name": "Disconnected Signal Mac",
                          "platform": "darwin",
                          "clientRole": "host",
                          "signalManaged": true,
                          "signalOnline": false,
                          "remoteAccessEnabled": true,
                          "reachability": "global",
                          "relayHostId": "zzzzzzzzzzzzzzzzzzzzzzzz23",
                          "supportsSignalPair": false,
                          "lastSeenAt": 1766699900000
                        }
                      ]
                    }
                    """
                    return (
                        Data(body.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    )
                }
                if url.host == "ws.chost.dev", url.path == "/v2/account/hosts" {
                    // Stale Relay v2 still claims desk_signal_disconnected is online,
                    // plus has a legacy non-signal host.
                    let body = """
                    {
                      "hosts": [
                        {
                          "hostId": "zzzzzzzzzzzzzzzzzzzzzzzz23",
                          "deviceId": "desk_signal_disconnected",
                          "name": "Stale Relay Mac",
                          "online": true,
                          "connectedAt": 1766699990000
                        },
                        {
                          "hostId": "abcdefghijklmnopqrstuvwx23",
                          "deviceId": "desk_legacy_1",
                          "name": "Legacy Official Mac",
                          "platform": "darwin",
                          "primaryRelayUrl": "https://ws.chost.dev",
                          "supportsAccountPair": true,
                          "shareable": true,
                          "online": true,
                          "connectedAt": 1766700000000
                        }
                      ]
                    }
                    """
                    return (
                        Data(body.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    )
                }
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }

        let pairResponseJSON = """
        {"type":"pair_response","requestId":"\(requestId)","toDeviceId":"\(targetDeviceId)","ok":true,"toPublicKey":"\(hostKeyPair.publicKeyBase64Url)","bToACiphertext":"\(encryptedBtoA)"}
        """
        let finalizedJSON = """
        {"type":"pair_finalized","requestId":"\(requestId)"}
        """
        let mockConn = MockSignalWSConnection(incoming: [
            .success(#"{"type":"welcome","protocolVersion":1}"#),
            .success(#"{"type":"pair_request_ack","requestId":"\#(requestId)"}"#),
            .success(pairResponseJSON),
            .success(finalizedJSON),
        ])
        let wsTransport = MockSignalWSTransport { _, _ in mockConn }

        let creds = AccountCredentials(
            accessToken: "acc_ios",
            refreshToken: "ref_ios",
            relayToken: "rel_ios",
            user: AccountUser(id: "u_ios", displayName: "Ada"),
            mobileDeviceId: fromDeviceId
        )
        let client = AccountAPIClient(
            baseURL: "https://account.chost.dev",
            transport: DiscoveryTransport(),
            initialCredentials: creds,
            enableSignalChannel: true,
            signalWebSocketTransport: wsTransport
        )

        let devices = try await client.fetchDevices()
        let selfHosted = devices.first { $0.deviceId == targetDeviceId }
        let disconnected = devices.first { $0.deviceId == "desk_signal_disconnected" }
        let legacy = devices.first { $0.deviceId == "desk_legacy_1" }

        #expect(selfHosted?.online == true)
        #expect(selfHosted?.reachability == .global)
        #expect(selfHosted?.supportsSignalPair == true)
        #expect(selfHosted?.transportKinds == ["self_hosted_relay", "tailscale"])

        // Authoritative signalManaged offline MUST NOT be overridden by stale Relay v2!
        #expect(disconnected?.signalManaged == true)
        #expect(disconnected?.online == false)

        // Legacy non-signal host remains online & compatible.
        #expect(legacy?.online == true)
        #expect(legacy?.supportsAccountPair == true)

        // 1-RTT DO WebSocket pairing with Bearer auth and self-hosted payload preservation.
        let pairAttempt = await client.sendSignalPairRequest(
            targetDeviceId: targetDeviceId,
            requestId: requestId,
            fromName: "Ada's iPhone",
            initiatorPubKey: ephemeralMobile.publicKeyBase64Url
        )
        guard case .response(let resp) = pairAttempt else {
            Issue.record("Expected signal pair response")
            return
        }
        #expect(wsTransport.seenURLs == [URL(string: "wss://signal.chost.dev/v1/signal/ws")!])
        #expect(wsTransport.seenBearers == ["sig_ios_jwt_1"])
        #expect(mockConn.sentTexts.count == 2)
        #expect(mockConn.sentTexts[1].contains(#""type":"pair_finalize""#))
        #expect(mockConn.sentTexts[1].contains(#""initiatorShareUnavailable":true"#))

        let mobileKeys = try DevicePairCrypto.deriveSessionKeys(
            ownPrivateKey: ephemeralMobile.privateKey,
            peerPublicKeyBase64Url: resp.toPublicKey,
            requestId: requestId,
            fromDeviceId: fromDeviceId,
            toDeviceId: resp.toDeviceId
        )
        #expect(mobileKeys.sasCode == hostKeys.sasCode)
        let decrypted = try DevicePairCrypto.decryptPeerShareEnvelope(
            key: mobileKeys.keyBtoA,
            ciphertextBase64Url: resp.bToACiphertext,
            requestId: requestId,
            fromDeviceId: fromDeviceId,
            toDeviceId: resp.toDeviceId,
            direction: "b2a"
        )
        #expect(decrypted.relayV2?.relayUrl == "https://self.example.com")
        #expect(decrypted.relayV2?.trustDomain == "self-hosted")
        #expect(decrypted.token == "SelfHostedIosSecretToken1234567890")
    }

    @Test func returnsTerminalRejectedWhenHostDisablesAutoPair() async throws {
        final class TokenTransport: AccountHTTPTransport, @unchecked Sendable {
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let url = request.url!
                let body = #"{"signalToken":"sig_rej","expiresAt":1800000000000,"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}"#
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }

        let mockConn = MockSignalWSConnection(incoming: [
            .success(#"{"type":"pair_response","requestId":"spair_rej_1","ok":false,"code":"rejected","error":"auto_pair_disabled"}"#),
        ])
        let wsTransport = MockSignalWSTransport { _, _ in mockConn }
        let creds = AccountCredentials(
            accessToken: "acc_1",
            refreshToken: "ref_1",
            user: AccountUser(id: "u1", displayName: "Ada"),
            mobileDeviceId: "ios_1"
        )
        let client = AccountAPIClient(
            baseURL: "https://account.chost.dev",
            transport: TokenTransport(),
            initialCredentials: creds,
            enableSignalChannel: true,
            signalWebSocketTransport: wsTransport
        )

        let result = await client.sendSignalPairRequest(
            targetDeviceId: "desk_1",
            requestId: "spair_rej_1",
            fromName: "iPhone",
            initiatorPubKey: "pub"
        )
        #expect(result == .rejected("auto_pair_disabled"))
    }

    @Test func enforces15MinuteRetryAfterCooldownWithCachedTokenAndServesLocalCacheOnWeakNetwork() async throws {
        let clock = MutableClock(Date(timeIntervalSince1970: 1_766_800_000))
        let cache = AccountDeviceCatalogCache.inMemory()

        final class RollbackTransport: AccountHTTPTransport, @unchecked Sendable {
            private let lock = NSLock()
            var signalDisabled = false
            var outage = false
            var signalTokenCalls = 0
            var signalDevicesCalls = 0

            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let url = request.url!
                let (isDisabled, isOutage) = lock.withLock { (signalDisabled, outage) }
                if isOutage {
                    throw AccountAPIError.networkError("offline")
                }
                if url.host == "ws.chost.dev" {
                    return (
                        Data(#"{"hosts":[]}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    )
                }
                if url.path == "/v1/signal/token" {
                    lock.withLock { signalTokenCalls += 1 }
                    if isDisabled {
                        return (
                            Data(#"{"ok":false,"error":"signal_disabled","retryAfterSec":900}"#.utf8),
                            HTTPURLResponse(
                                url: url,
                                statusCode: 503,
                                httpVersion: nil,
                                headerFields: ["Retry-After": "900"]
                            )!
                        )
                    }
                    let body = #"{"signalToken":"sig_cached","expiresAt":1766803600000,"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}"#
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
                if url.path == "/v1/signal/devices" {
                    lock.withLock { signalDevicesCalls += 1 }
                    if isDisabled {
                        return (
                            Data(#"{"ok":false,"error":"signal_disabled","retryAfterSec":900}"#.utf8),
                            HTTPURLResponse(
                                url: url,
                                statusCode: 503,
                                httpVersion: nil,
                                headerFields: ["Retry-After": "900"]
                            )!
                        )
                    }
                    let body = """
                    {
                      "serverTime": 1766800000000,
                      "devices": [
                        {
                          "deviceId": "desk_cached_ios",
                          "name": "Cached Mac",
                          "platform": "darwin",
                          "clientRole": "host",
                          "signalManaged": true,
                          "signalOnline": true,
                          "remoteAccessEnabled": true,
                          "reachability": "global",
                          "supportsSignalPair": true,
                          "lastSeenAt": 1766800000000
                        }
                      ]
                    }
                    """
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
                if url.path == "/v1/devices" {
                    let body = """
                    {"devices":[{"deviceId":"desk_cached_ios","name":"Cached Mac","platform":"darwin","shareable":true,"reachability":"global","online":true,"lastSeenAt":1766800000000}]}
                    """
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
                return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }

        let transport = RollbackTransport()
        let creds = AccountCredentials(
            accessToken: "acc_cool",
            refreshToken: "ref_cool",
            relayToken: "rel_cool",
            user: AccountUser(id: "u_cool", displayName: "Carol"),
            mobileDeviceId: "ios_cool"
        )
        let client = AccountAPIClient(
            baseURL: "https://account.chost.dev",
            transport: transport,
            initialCredentials: creds,
            enableSignalChannel: true,
            deviceCache: cache,
            nowProvider: { clock.now() }
        )

        // 1. Prime cached signalToken + device cache.
        let initial = try await client.fetchDevices()
        #expect(initial.count == 1)
        #expect(cache.load(userId: "u_cool").count == 1)
        #expect(transport.signalTokenCalls == 1)
        #expect(transport.signalDevicesCalls == 1)

        // 2. Server rolls back signaling -> 503 + Retry-After: 900.
        transport.signalDisabled = true
        _ = try await client.fetchDevices()
        #expect(transport.signalDevicesCalls == 2)

        for _ in 1...14 {
            clock.advance(seconds: 60)
            _ = try await client.fetchDevices()
        }
        #expect(transport.signalTokenCalls == 1)
        #expect(transport.signalDevicesCalls == 2)
        #expect(await client.currentCredentials() != nil)

        // 3. After 15 minutes cooldown expires, signaling resumes.
        transport.signalDisabled = false
        clock.advance(seconds: 120)
        _ = try await client.fetchDevices()
        #expect(transport.signalTokenCalls == 2)
        #expect(transport.signalDevicesCalls == 3)

        // 4. Total network outage serves local device cache cleanly without signing out.
        transport.outage = true
        let cachedFallback = try await client.fetchDevices()
        #expect(cachedFallback.count == 1)
        #expect(cachedFallback[0].deviceId == "desk_cached_ios")
        #expect(await client.currentCredentials() != nil)

        // 5. Clearing credentials clears device cache.
        await client.setCredentials(nil)
        #expect(cache.load(userId: "u_cool").isEmpty)
    }

    @Test func engagesCooldownWhenWebSocketClosesWith4410SignalDisabled() async throws {
        let clock = MutableClock(Date(timeIntervalSince1970: 1_766_900_000))

        final class CountingTransport: AccountHTTPTransport, @unchecked Sendable {
            private let lock = NSLock()
            var tokenCalls = 0

            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let url = request.url!
                if url.path == "/v1/signal/token" {
                    lock.withLock { tokenCalls += 1 }
                    let body = #"{"signalToken":"sig_4410","expiresAt":1766903600000,"signalUrl":"wss://signal.chost.dev/v1/signal/ws"}"#
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }
                return (Data(#"{"devices":[]}"#.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }

        let transport = CountingTransport()
        let wsTransport = MockSignalWSTransport { _, _ in
            MockSignalWSConnection(incoming: [
                .failure(AccountSignalWebSocketCloseError(code: 4410, reason: "signal_disabled")),
            ])
        }
        let creds = AccountCredentials(
            accessToken: "acc_1",
            refreshToken: "ref_1",
            user: AccountUser(id: "u1", displayName: "Ada"),
            mobileDeviceId: "ios_4410"
        )
        let client = AccountAPIClient(
            baseURL: "https://account.chost.dev",
            transport: transport,
            initialCredentials: creds,
            enableSignalChannel: true,
            signalWebSocketTransport: wsTransport,
            nowProvider: { clock.now() }
        )

        let attempt = await client.sendSignalPairRequest(
            targetDeviceId: "desk_1",
            requestId: "spair_4410",
            fromName: "iPhone",
            initiatorPubKey: "pub"
        )
        #expect(attempt == .unavailable)
        #expect(transport.tokenCalls == 1)

        // Subsequent signal call within 15m must be suppressed (0 WS attempts, 0 token calls).
        clock.advance(seconds: 60)
        let secondAttempt = await client.sendSignalPairRequest(
            targetDeviceId: "desk_1",
            requestId: "spair_4410_2",
            fromName: "iPhone",
            initiatorPubKey: "pub"
        )
        #expect(secondAttempt == .unavailable)
        #expect(wsTransport.seenURLs.count == 1)
        #expect(transport.tokenCalls == 1)
    }
}
