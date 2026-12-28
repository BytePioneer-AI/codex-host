import CodexHostCore
import Foundation
import WebKit

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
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

public final class AuthSessionClient: @unchecked Sendable {
    private let session: URLSession
    private let delegate: NoRedirectSessionDelegate

    public init() {
        let delegate = NoRedirectSessionDelegate()
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 15
        self.delegate = delegate
        self.session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    deinit {
        session.invalidateAndCancel()
    }

    public func login(origin: Origin, token: String) async -> AuthLoginOutcome {
        guard isValidToken(token) else { return .rejected }
        guard let url = URL(string: "\(origin.address)/api/auth/login") else {
            return .rejected
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        // Intentionally omit `Origin` and `Cookie` headers for native login.

        do {
            request.httpBody = try JSONEncoder().encode(["token": token])
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .rejected
            }
            let setCookieHeaders = AuthCookieValidator.extractSetCookieHeaders(from: http)
            return AuthCookieValidator.validateResponse(
                origin: origin,
                statusCode: http.statusCode,
                setCookieHeaders: setCookieHeaders,
                bodyData: data
            )
        } catch is CancellationError {
            return .unavailable
        } catch {
            return .unavailable
        }
    }

    /// Best-effort short-timeout `codexhost/apnsUnregister` against a direct-access host.
    /// Logs in with the saved token and sends the RPC using the issued cookie without persisting state.
    public func unregisterApns(
        origin: Origin,
        token: String,
        deviceId: String,
        timeoutSeconds: TimeInterval = 2.5
    ) async {
        let cleanDeviceId = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard origin.secure, isValidToken(token), !cleanDeviceId.isEmpty else { return }
        guard let loginURL = URL(string: "\(origin.address)/api/auth/login"),
              let unregURL = URL(string: "\(origin.address)/api/codexhost/apnsUnregister") else {
            return
        }

        let clampedTimeout = max(0.5, min(timeoutSeconds, 5.0))
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = clampedTimeout
        config.timeoutIntervalForResource = clampedTimeout
        let shortSession = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { shortSession.invalidateAndCancel() }

        do {
            var loginReq = URLRequest(url: loginURL)
            loginReq.httpMethod = "POST"
            loginReq.httpShouldHandleCookies = false
            loginReq.timeoutInterval = clampedTimeout
            loginReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
            loginReq.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            loginReq.httpBody = try JSONEncoder().encode(["token": token])

            let (loginData, loginResp) = try await shortSession.data(for: loginReq)
            guard let http = loginResp as? HTTPURLResponse else { return }
            let cookies = AuthCookieValidator.extractSetCookieHeaders(from: http)
            guard case .authenticated(let validatedCookie) = AuthCookieValidator.validateResponse(
                origin: origin,
                statusCode: http.statusCode,
                setCookieHeaders: cookies,
                bodyData: loginData
            ) else {
                return
            }

            let rpcBody: [String: Any] = [
                "type": "client-request",
                "rpcId": "ios-unreg-\(UUID().uuidString.lowercased())",
                "method": "codexhost/apnsUnregister",
                "payload": [
                    "args": [
                        "deviceId": cleanDeviceId,
                    ],
                ],
            ]
            var rpcReq = URLRequest(url: unregURL)
            rpcReq.httpMethod = "POST"
            rpcReq.httpShouldHandleCookies = false
            rpcReq.timeoutInterval = clampedTimeout
            rpcReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
            rpcReq.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            rpcReq.setValue("\(validatedCookie.name)=\(validatedCookie.value)", forHTTPHeaderField: "Cookie")
            rpcReq.httpBody = try JSONSerialization.data(withJSONObject: rpcBody)
            _ = try await shortSession.data(for: rpcReq)
        } catch {
            // Best-effort cleanup; never block local deletion.
        }
    }

    @MainActor
    public static func applyCookie(
        _ cookie: ValidatedAuthCookie,
        origin: Origin,
        to dataStore: WKWebsiteDataStore
    ) async -> Bool {
        guard let httpCookie = cookie.makeHTTPCookie(for: origin) else {
            return false
        }
        await dataStore.httpCookieStore.setCookie(httpCookie)
        return true
    }

    @MainActor
    public static func hasValidCookie(
        for origin: Origin,
        in dataStore: WKWebsiteDataStore,
        now: Date = Date()
    ) async -> Bool {
        let cookies = await dataStore.httpCookieStore.allCookies()
        return cookies.contains { cookie in
            guard origin.matchesCookieName(cookie.name) else { return false }
            guard !cookie.value.isEmpty else { return false }
            guard cookie.isSecure == origin.secure else { return false }
            guard cookie.path == "/" else { return false }
            guard cookie.domain.lowercased() == origin.host else { return false }
            if let expires = cookie.expiresDate, expires <= now {
                return false
            }
            return true
        }
    }

    @MainActor
    public static func clearCookies(in dataStore: WKWebsiteDataStore) async {
        let cookies = await dataStore.httpCookieStore.allCookies()
        for cookie in cookies {
            await dataStore.httpCookieStore.deleteCookie(cookie)
        }
    }
}
