/**
 * Access-token authentication for the Web server.
 *
 * A request presents a token as an HttpOnly cookie or as `Authorization: Bearer <token>` (native
 * clients). Browsers obtain the cookie from `POST /api/auth/login`, used by the sign-in page and by
 * `#token=` links, or from `?token=`, which exchanges any token valid for this connection for a
 * cookie and redirects to strip the query parameter. `POST /api/auth/logout` removes the cookie
 * from this browser only.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import { sharedWorkspace, type AccessTokenStore } from "./access-tokens.ts";
import { ProjectAccess } from "./project-access.ts";
import type { Workspaces } from "./workspaces.ts";
import { remotePairingHint, signInDocument, type SignInNotice } from "./auth-page.ts";
import { isLocalConnection, type RequestTrust } from "./request-trust.ts";

const baseCookieName = (secure: boolean): string =>
  secure ? "__Host-codexhost_token" : "codexhost_token";
const COOKIE_SCOPE_DOMAIN = "codexhost-auth-cookie-scope-v1\0";
const COOKIE_SCOPE_HEX_LEN = 12;
const COOKIE_MAX_AGE_SECONDS = 31_536_000;
const LOGIN_BODY_LIMIT_BYTES = 4096;
const FAILURE_LIMIT = 10;
const FAILURE_WINDOW_MS = 60_000;
/** Static shell assets carry no data, so they load without a token and never count as failures. */
const PUBLIC_ASSET =
  /^\/(assets\/.*|favicon[^/]*\.(?:svg|ico|png)|manifest\.webmanifest|apple-touch-icon(?:-\d+x\d+)?(?:-precomposed)?\.png|icon-\d+\.png|sw\.js)$/u;

/** Credential id of the local token; the access token uses its own id. */
export const LOCAL_CREDENTIAL = "local";

/** What one authenticated request established. */
export interface RequestAuth {
  readonly project?: ProjectAccess | undefined;
  /** Owner of this request's connections and push subscriptions. */
  readonly credential: string;
  readonly local: boolean;
  /** Keep this response alive through a revocation it caused, so it can report the result. */
  release(): void;
  /** Replace this request's access-token cookie when it rotates the token it presented. */
  renewCookie?(secret: string): void;
}

/** Live connections per credential, destroyed when that credential is revoked. */
export class CredentialConnections {
  private readonly open = new Map<string, Set<{ destroy(): unknown }>>();

  /** @returns a function that stops tracking the connection. */
  track(
    credential: string,
    connection: { destroy(): unknown; once(event: "close", listener: () => void): unknown },
  ): () => void {
    let connections = this.open.get(credential);
    if (connections === undefined) {
      connections = new Set();
      this.open.set(credential, connections);
    }
    const tracked = connections;
    tracked.add(connection);
    const release = (): void => {
      tracked.delete(connection);
      if (tracked.size === 0 && this.open.get(credential) === tracked) this.open.delete(credential);
    };
    connection.once("close", release);
    return release;
  }

  revoke(credential: string): void {
    const connections = this.open.get(credential);
    this.open.delete(credential);
    for (const connection of connections ?? []) connection.destroy();
  }
}

/** Failed-token counting per client address: fixed window, then a block of the same length. */
export class FailedSignInLimit {
  private readonly entries = new Map<
    string,
    { windowStart: number; failures: number; blockedUntil: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  blocked(address: string): boolean {
    return (this.entries.get(address)?.blockedUntil ?? 0) > this.now();
  }

  fail(address: string): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.blockedUntil <= now && now - entry.windowStart >= FAILURE_WINDOW_MS)
        this.entries.delete(key);
    }
    const entry = this.entries.get(address) ?? { windowStart: now, failures: 0, blockedUntil: 0 };
    entry.failures += 1;
    if (entry.failures >= FAILURE_LIMIT) entry.blockedUntil = now + FAILURE_WINDOW_MS;
    this.entries.set(address, entry);
  }
}

interface PresentedToken {
  readonly token: string;
  readonly source: "bearer" | "cookie";
  readonly cookieName?: string;
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === undefined || header === "") return cookies;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    const name = trimmed.slice(0, separator).trim();
    if (cookies.has(name)) continue;
    const rawValue = trimmed.slice(separator + 1);
    try {
      cookies.set(name, decodeURIComponent(rawValue));
    } catch {
      cookies.set(name, "");
    }
  }
  return cookies;
}

/**
 * Browsers scope cookies by host without considering port. Plain-HTTP loopback origins (such as
 * `127.0.0.1:<localPort>` alongside `127.0.0.1:<sshTunnelPort>`) would otherwise overwrite each
 * other's `codexhost_token`. Keep non-loopback LAN hosts (like `192.168.x.x:4400`) on the standard
 * `codexhost_token` cookie so native mobile clients remain compatible.
 */
function shouldScopeCookieToInstance(request: IncomingMessage, secure: boolean): boolean {
  if (secure) return false;
  const host = request.headers.host;
  if (typeof host !== "string" || host.trim() === "") return false;
  try {
    const parsed = new URL(`http://${host}`);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export class AccessAuth {
  private readonly limit = new FailedSignInLimit();
  private readonly instanceScope: string;

  constructor(
    private readonly tokens: AccessTokenStore,
    private readonly trust: RequestTrust,
    private readonly connections: CredentialConnections,
    private readonly workspaces?: Workspaces,
  ) {
    this.instanceScope = createHash("sha256")
      .update(COOKIE_SCOPE_DOMAIN)
      .update(tokens.localToken)
      .digest("hex")
      .slice(0, COOKIE_SCOPE_HEX_LEN);
  }

  private cookieNames(request: IncomingMessage): { primary: string; fallback?: string } {
    const secure = this.trust.secure(request);
    const base = baseCookieName(secure);
    if (secure) return { primary: base };
    const scoped = `${base}_${this.instanceScope}`;
    return shouldScopeCookieToInstance(request, secure)
      ? { primary: scoped, fallback: base }
      : { primary: base, fallback: scoped };
  }

  private presentedToken(request: IncomingMessage): PresentedToken | undefined {
    const header = request.headers.authorization;
    if (typeof header === "string" && header.startsWith("Bearer "))
      return { token: header.slice("Bearer ".length).trim(), source: "bearer" };
    const cookies = parseCookies(request.headers.cookie);
    const { primary, fallback } = this.cookieNames(request);
    const primaryToken = cookies.get(primary);
    const fallbackToken = fallback === undefined ? undefined : cookies.get(fallback);
    if (primaryToken !== undefined) {
      if (
        this.credentialFor(primaryToken, request) !== undefined ||
        fallback === undefined ||
        fallbackToken === undefined
      ) {
        return { token: primaryToken, source: "cookie", cookieName: primary };
      }
      if (this.credentialFor(fallbackToken, request) !== undefined) {
        return { token: fallbackToken, source: "cookie", cookieName: fallback };
      }
      return { token: primaryToken, source: "cookie", cookieName: primary };
    }
    if (fallback !== undefined && fallbackToken !== undefined)
      return { token: fallbackToken, source: "cookie", cookieName: fallback };
    return undefined;
  }

  /** @returns the credential this token grants on this connection, if any. */
  private credentialFor(token: string, request: IncomingMessage): string | undefined {
    if (this.tokens.isLocalToken(token))
      return isLocalConnection(request) ? LOCAL_CREDENTIAL : undefined;
    const credential = this.tokens.resolve(token);
    return this.workspaces || sharedWorkspace(credential) === undefined ? credential : undefined;
  }

  project(credential?: string): ProjectAccess | undefined {
    const id = sharedWorkspace(credential);
    return id !== undefined && this.workspaces ? new ProjectAccess(this.workspaces, id) : undefined;
  }

  private connected(request: IncomingMessage, credential: string): void {
    const workspace = sharedWorkspace(credential);
    // A v2 tunnel was recorded at authentication. Its inner streams share a loopback peer.
    if (workspace !== undefined && !this.trust.isRelayV2Bridge(request))
      this.tokens.recordProjectConnection(workspace, this.trust.connectionIp(request));
  }

  private cookie(
    request: IncomingMessage,
    value: string,
    maxAge: number,
    name = this.cookieNames(request).primary,
  ): string {
    const isExtensionIframe =
      !this.trust.isRelay(request) &&
      isLocalConnection(request) &&
      request.headers["sec-fetch-dest"] === "iframe";
    if (isExtensionIframe) {
      return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=${String(maxAge)}`;
    }
    const secure = this.trust.secure(request) ? "; Secure" : "";
    return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(maxAge)}${secure}`;
  }

  private signInPage(
    request: IncomingMessage,
    response: ServerResponse,
    status: 401 | 429,
    notice?: SignInNotice,
  ): void {
    response
      .writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(signInDocument(request, notice));
  }

  /**
   * Admit one HTTP request or answer it.
   * @returns `handled` when the response was written; otherwise the request's authentication, which
   * is undefined only for a public asset requested without a valid token.
   */
  async gate(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<{ handled: true } | { handled: false; auth: RequestAuth | undefined }> {
    if (pathname === "/api/auth/login" && request.method === "POST") {
      await this.serveLogin(request, response);
      return { handled: true };
    }
    if (pathname === "/api/auth/logout" && request.method === "POST") {
      this.serveLogout(request, response);
      return { handled: true };
    }
    if ((pathname === "/" || pathname === "/index.html") && this.exchange(request, response))
      return { handled: true };
    const presented = this.presentedToken(request);
    const credential =
      presented === undefined ? undefined : this.credentialFor(presented.token, request);
    if (presented !== undefined && credential !== undefined) {
      const auth = this.admit(request, response, credential, presented);
      if (auth.project && !auth.project.allowsHttp(request, pathname)) {
        response.writeHead(403, { "cache-control": "no-store" }).end("Project access only");
        return { handled: true };
      }
      if (pathname !== "/api/auth/status") return { handled: false, auth };
      response
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ authenticated: true, local: auth.local }));
      return { handled: true };
    }
    if (PUBLIC_ASSET.test(pathname)) return { handled: false, auth: undefined };
    const status = presented === undefined ? 401 : this.countFailure(request);
    if (presented?.source === "cookie")
      response.setHeader("set-cookie", this.cookie(request, "", 0, presented.cookieName));
    if (pathname.startsWith("/api/") || pathname.startsWith("/plugins/")) {
      const hint =
        status === 401 && presented !== undefined ? remotePairingHint(request) : undefined;
      const reason = status === 429 ? "too many attempts" : "authentication required";
      response
        .writeHead(status, {
          "content-type": hint ? "text/plain; charset=utf-8" : "text/plain",
          "cache-control": "no-store",
        })
        .end(hint ? `${reason}\n${hint}` : reason);
    } else {
      const notice = status === 429 ? "limited" : presented === undefined ? undefined : "expired";
      this.signInPage(request, response, status, notice);
    }
    return { handled: true };
  }

  /**
   * Authenticate a WebSocket upgrade and tie the socket to its credential.
   * @returns the credential; otherwise the socket has been answered and closed.
   * A signaling upgrade tracks its session instead, so revocation stops direct writes first.
   */
  admitUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    trackSocket = true,
    bearerOnly = false,
  ): string | undefined {
    const presented = this.presentedToken(request);
    const allowedSource = presented !== undefined && (!bearerOnly || presented.source === "bearer");
    const credential = allowedSource ? this.credentialFor(presented.token, request) : undefined;
    if (credential !== undefined) {
      if (
        sharedWorkspace(credential) !== undefined &&
        request.url?.split("?")[0] !== "/api/remote.mux"
      ) {
        socket.destroy();
        return undefined;
      }
      if (trackSocket) this.connections.track(credential, socket);
      this.connected(request, credential);
      this.trust.authenticated(request);
      return credential;
    }
    const status = !allowedSource ? 401 : this.countFailure(request);
    socket.write(
      `HTTP/1.1 ${status === 429 ? "429 Too Many Requests" : "401 Unauthorized"}\r\nConnection: close\r\n\r\n`,
    );
    socket.destroy();
    return undefined;
  }

  private admit(
    request: IncomingMessage,
    response: ServerResponse,
    credential: string,
    presented: PresentedToken,
  ): RequestAuth {
    this.trust.authenticated(request);
    const { primary } = this.cookieNames(request);
    if (presented.source === "cookie" && presented.cookieName !== primary) {
      response.setHeader(
        "set-cookie",
        this.cookie(request, presented.token, COOKIE_MAX_AGE_SECONDS, primary),
      );
    }
    return {
      credential,
      project: this.project(credential),
      local: credential === LOCAL_CREDENTIAL && isLocalConnection(request),
      release: this.connections.track(credential, response),
      ...(presented.source === "cookie" && credential !== LOCAL_CREDENTIAL
        ? {
            renewCookie: (secret: string): void => {
              response.setHeader(
                "set-cookie",
                this.cookie(request, secret, COOKIE_MAX_AGE_SECONDS, primary),
              );
            },
          }
        : {}),
    };
  }

  /** Count an invalid token unless the address is already blocked. */
  private countFailure(request: IncomingMessage): 401 | 429 {
    const address = this.trust.clientAddress(request);
    if (this.limit.blocked(address)) return 429;
    this.limit.fail(address);
    return 401;
  }

  /** Handle `?token=` on a document request. @returns true when the response was written. */
  private exchange(request: IncomingMessage, response: ServerResponse): boolean {
    const url = new URL(request.url ?? "/", "http://local");
    const token = url.searchParams.get("token");
    if (token === null) return false;
    const credential = this.credentialFor(token, request);
    if (credential === undefined) {
      const status = this.countFailure(request);
      this.signInPage(request, response, status, status === 429 ? "limited" : "invalid");
      return true;
    }
    this.trust.authenticated(request);
    this.connected(request, credential);
    url.searchParams.delete("token");
    response
      .writeHead(302, {
        "set-cookie": this.cookie(request, token, COOKIE_MAX_AGE_SECONDS),
        location: `${url.pathname}${url.search}`,
        "cache-control": "no-store",
      })
      .end();
    return true;
  }

  private serveLogout(request: IncomingMessage, response: ServerResponse): void {
    request.resume();
    const sameOrigin = this.trust.sameOrigin(request);
    let setCookie: string | string[] | undefined;
    if (sameOrigin) {
      const { primary, fallback } = this.cookieNames(request);
      const clearPrimary = this.cookie(request, "", 0, primary);
      if (fallback !== undefined) {
        const fallbackToken = parseCookies(request.headers.cookie).get(fallback);
        if (
          fallbackToken !== undefined &&
          this.credentialFor(fallbackToken, request) !== undefined
        ) {
          setCookie = [clearPrimary, this.cookie(request, "", 0, fallback)];
        } else {
          setCookie = clearPrimary;
        }
      } else {
        setCookie = clearPrimary;
      }
    }
    response
      .writeHead(sameOrigin ? 200 : 403, {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...(setCookie === undefined ? {} : { "set-cookie": setCookie }),
      })
      .end(JSON.stringify(sameOrigin ? { ok: true } : { error: { code: "auth/cross-origin" } }));
  }

  private async serveLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown, cookie?: string): void => {
      response
        .writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          ...(cookie === undefined ? {} : { "set-cookie": cookie }),
        })
        .end(JSON.stringify(body));
    };
    const fail = (status: number, code: string): void => {
      request.resume();
      reply(status, { error: { code } });
    };
    if (!this.trust.sameOrigin(request)) {
      fail(403, "auth/cross-origin");
      return;
    }
    if (this.limit.blocked(this.trust.clientAddress(request))) {
      fail(429, "auth/rate-limited");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (size > LOGIN_BODY_LIMIT_BYTES) {
        fail(413, "auth/request-too-large");
        return;
      }
      chunks.push(chunk as Buffer);
    }
    // Other logins may exhaust the limit while this request awaits its body.
    if (this.limit.blocked(this.trust.clientAddress(request))) {
      fail(429, "auth/rate-limited");
      return;
    }
    let token: unknown;
    try {
      token = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { token?: unknown }).token;
    } catch {
      token = undefined;
    }
    const credential = typeof token === "string" ? this.credentialFor(token, request) : undefined;
    if (typeof token !== "string" || credential === undefined) {
      this.countFailure(request);
      const message = remotePairingHint(request);
      reply(401, { error: { code: "auth/invalid-token", ...(message ? { message } : {}) } });
      return;
    }
    const presented = this.presentedToken(request);
    const unchanged =
      presented?.source === "cookie" && this.credentialFor(presented.token, request) === credential;
    this.connected(request, credential);
    this.trust.authenticated(request);
    reply(
      200,
      { ok: true, ...(unchanged ? { unchanged: true } : {}) },
      this.cookie(request, token, COOKIE_MAX_AGE_SECONDS),
    );
  }
}
