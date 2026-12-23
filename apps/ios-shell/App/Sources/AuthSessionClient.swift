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
