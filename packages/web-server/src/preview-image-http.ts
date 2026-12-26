/** HTTP routing and wire policy for interactive preview image handles. */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PREVIEW_IMAGE_ACTIVATE_PATH,
  PREVIEW_IMAGE_ID_PATTERN,
  PREVIEW_IMAGE_INSECURE_CONTEXT_CODE,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_IMAGE_PATH_PREFIX,
  PREVIEW_IMAGE_REGISTER_PATH,
  PREVIEW_IMAGE_RELEASE_PATH,
  previewImageReleaseRequestSchema,
} from "@codexhost/shared-contracts";
import type { AccessTokenStore } from "./access-tokens.ts";
import type { AccessAuth } from "./auth.ts";
import { isLocalConnection, type RequestTrust } from "./request-trust.ts";
import { PreviewImageError, PreviewImages } from "./preview-images.ts";

const PREVIEW_IMAGE_CSP =
  "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const CONTROL_BODY_LIMIT = 4096;
const ACTIVATE_BODY_LIMIT = 1024;
const ACTIVATE_FAILURE_WINDOW_MS = 60 * 1000;
const ACTIVATE_MAX_FAILURES = 30;

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || header === "") {
    return undefined;
  }
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator <= 0 || trimmed.slice(0, separator).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(trimmed.slice(separator + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Plain HTTP only sets Secure cookies on browser-trusted loopback hostnames. */
function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined || hostHeader === "") {
    return false;
  }
  try {
    const hostname = new URL(`http://${hostHeader}`).hostname;
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function isSecurePreviewRequest(request: IncomingMessage, trust: RequestTrust): boolean {
  return (
    trust.secure(request) ||
    (isLocalConnection(request) && isLoopbackHostHeader(request.headers.host))
  );
}

export class PreviewImageHttp {
  readonly revoke: (credential: string) => string[];
  private readonly revocationStores = new WeakSet<AccessTokenStore>();
  private readonly registrations = new Map<
    string,
    Set<{ readonly previewId: string; revoked: boolean }>
  >();
  private readonly activateFailures = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly images: PreviewImages) {
    this.revoke = (credential) => {
      this.invalidateRegistrations(credential);
      return images.revoke(credential);
    };
  }

  private invalidateRegistrations(credential: string, previewId?: string): void {
    for (const registration of this.registrations.get(credential) ?? []) {
      if (previewId === undefined || registration.previewId === previewId) {
        registration.revoked = true;
      }
    }
  }

  /** Single HTTP entry for handle GET/HEAD and authenticated register/release POST. */
  async serve(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    auth: AccessAuth | undefined,
    trust: RequestTrust,
    accessTokens?: AccessTokenStore,
  ): Promise<boolean> {
    if (accessTokens !== undefined && !this.revocationStores.has(accessTokens)) {
      this.revocationStores.add(accessTokens);
      accessTokens.onRevoked((id) => {
        this.invalidateRegistrations(id);
        this.images.deleteCredential(id);
      });
    }
    if (pathname === PREVIEW_IMAGE_ACTIVATE_PATH) {
      if (request.method !== "POST") {
        request.resume();
        writeControlError(response, 405, "preview-image/method", "Method not allowed");
        return true;
      }
      await this.serveActivate(request, response, trust);
      return true;
    }
    if (pathname === PREVIEW_IMAGE_REGISTER_PATH || pathname === PREVIEW_IMAGE_RELEASE_PATH) {
      if (request.method !== "POST") {
        request.resume();
        writeControlError(response, 405, "preview-image/method", "Method not allowed");
        return true;
      }
      let credential = "anonymous";
      if (auth !== undefined) {
        const admission = await auth.gate(request, response, pathname);
        if (admission.handled) {
          return true;
        }
        credential = admission.auth?.credential ?? "anonymous";
      }
      if (!trust.sameOrigin(request)) {
        response
          .writeHead(403, { "content-type": "text/plain", "cache-control": "no-store" })
          .end("cross-origin request rejected");
        return true;
      }
      if (pathname === PREVIEW_IMAGE_REGISTER_PATH) {
        const secure = isSecurePreviewRequest(request, trust);
        const requestUrl = new URL(request.url ?? "/", "http://localhost");
        const registration = {
          previewId: requestUrl.searchParams.get("previewId") ?? "",
          revoked: false,
        };
        const registrations = this.registrations.get(credential) ?? new Set();
        registrations.add(registration);
        this.registrations.set(credential, registrations);
        try {
          await this.serveRegister(request, response, credential, secure, registration);
        } finally {
          registrations.delete(registration);
          if (registrations.size === 0) {
            this.registrations.delete(credential);
          }
        }
      } else {
        await this.serveRelease(request, response, credential);
      }
      return true;
    }
    if (pathname.startsWith(PREVIEW_IMAGE_PATH_PREFIX)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        request.resume();
        writeControlError(response, 405, "preview-image/method", "Method not allowed");
        return true;
      }
      this.serveGet(request, response, pathname);
      return true;
    }
    return false;
  }

  private async serveRegister(
    request: IncomingMessage,
    response: ServerResponse,
    credential: string,
    secure: boolean,
    registration: { readonly previewId: string; readonly revoked: boolean },
  ): Promise<void> {
    if (!secure) {
      request.resume();
      writeControlError(
        response,
        409,
        PREVIEW_IMAGE_INSECURE_CONTEXT_CODE,
        "Interactive local images require HTTPS or loopback access",
      );
      return;
    }
    const mediaType =
      String(request.headers["content-type"] ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase() ?? "";
    const bytes = await readLimitedBody(request, response, PREVIEW_IMAGE_MAX_BYTES);
    if (bytes === undefined) {
      return;
    }
    if (registration.revoked) {
      writeControlError(response, 401, "preview-image/revoked", "Preview credential was revoked");
      return;
    }
    try {
      const result = this.images.register({
        previewId: registration.previewId,
        credential,
        mediaType,
        bytes,
      });
      writeControlJson(
        response,
        200,
        JSON.stringify({ id: result.id, ticket: result.ticket, tokenKey: result.tokenKey }),
      );
    } catch (error) {
      writeFailure(response, error);
    }
  }

  /**
   * Redeem a one-time activation ticket from an opaque sandbox (`Origin: null`) without main-cookie
   * auth: the single-use high-entropy ticket, text/plain content type and per-IP failure limit gate
   * setting the Partitioned cookie. No CORS headers are emitted.
   */
  private async serveActivate(
    request: IncomingMessage,
    response: ServerResponse,
    trust: RequestTrust,
  ): Promise<void> {
    if (!isSecurePreviewRequest(request, trust)) {
      request.resume();
      writeControlError(
        response,
        409,
        PREVIEW_IMAGE_INSECURE_CONTEXT_CODE,
        "Interactive local images require HTTPS or loopback access",
      );
      return;
    }
    const contentType = String(request.headers["content-type"] ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== "text/plain") {
      request.resume();
      writeControlError(response, 400, "preview-image/invalid", "Ticket body must be text/plain");
      return;
    }
    const clientAddress = trust.clientAddress(request);
    const now = Date.now();
    if (!this.activateFailures.has(clientAddress) && this.activateFailures.size >= 1000) {
      for (const [address, entry] of this.activateFailures) {
        if (now >= entry.resetAt) {
          this.activateFailures.delete(address);
        }
      }
      if (this.activateFailures.size >= 1000) {
        request.resume();
        writeControlError(
          response,
          429,
          "preview-image/rate-limited",
          "Too many activation attempts",
        );
        return;
      }
    }
    const failure = this.activateFailures.get(clientAddress);
    if (failure !== undefined && now >= failure.resetAt) {
      this.activateFailures.delete(clientAddress);
    } else if (failure !== undefined && failure.count >= ACTIVATE_MAX_FAILURES) {
      request.resume();
      writeControlError(
        response,
        429,
        "preview-image/rate-limited",
        "Too many invalid activation tickets",
      );
      return;
    }
    const bytes = await readLimitedBody(request, response, ACTIVATE_BODY_LIMIT);
    if (bytes === undefined) {
      return;
    }
    try {
      const result = this.images.activate(bytes.toString("utf8").trim());
      response
        .writeHead(204, {
          "Set-Cookie": result.cookie,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
        })
        .end();
    } catch (error) {
      if (error instanceof PreviewImageError && error.status === 401) {
        this.recordActivateFailure(clientAddress, Date.now());
      }
      writeFailure(response, error);
    }
  }

  private recordActivateFailure(clientAddress: string, now: number): void {
    const existing = this.activateFailures.get(clientAddress);
    if (existing === undefined && this.activateFailures.size >= 1000) {
      return;
    }
    if (existing === undefined || now >= existing.resetAt) {
      this.activateFailures.set(clientAddress, {
        count: 1,
        resetAt: now + ACTIVATE_FAILURE_WINDOW_MS,
      });
      return;
    }
    existing.count += 1;
  }

  private async serveRelease(
    request: IncomingMessage,
    response: ServerResponse,
    credential: string,
  ): Promise<void> {
    const bytes = await readLimitedBody(request, response, CONTROL_BODY_LIMIT);
    if (bytes === undefined) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      writeControlError(response, 400, "preview-image/invalid", "Invalid release request");
      return;
    }
    const body = previewImageReleaseRequestSchema.safeParse(parsed);
    if (!body.success) {
      writeControlError(response, 400, "preview-image/invalid", "Invalid release request");
      return;
    }
    try {
      this.invalidateRegistrations(credential, body.data.previewId);
      this.images.release(body.data.previewId, credential);
      writeControlJson(response, 200, JSON.stringify({ ok: true }));
    } catch (error) {
      writeFailure(response, error);
    }
  }

  private serveGet(request: IncomingMessage, response: ServerResponse, pathname: string): void {
    const head = request.method === "HEAD";
    const rest = pathname.slice(PREVIEW_IMAGE_PATH_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || slash === rest.length - 1 || rest.indexOf("/", slash + 1) !== -1) {
      writeImageHeaders(response, 404, "text/plain; charset=utf-8");
      response.end(head ? undefined : "image unavailable");
      return;
    }
    const previewId = rest.slice(0, slash);
    const handleId = rest.slice(slash + 1);
    const cookieName = PREVIEW_IMAGE_ID_PATTERN.test(previewId)
      ? this.images.previewCookieName(previewId)
      : undefined;
    const cookie =
      cookieName === undefined ? undefined : parseCookie(request.headers.cookie, cookieName);
    const result = this.images.read(previewId, handleId, cookie);
    if (result.status !== "ok" || result.bytes === undefined || result.mediaType === undefined) {
      writeImageHeaders(
        response,
        result.status === "unauthorized" ? 401 : 404,
        "text/plain; charset=utf-8",
      );
      response.end(head ? undefined : "image unavailable");
      return;
    }
    writeImageHeaders(response, 200, result.mediaType, result.bytes.length);
    response.end(head ? undefined : result.bytes);
  }
}

function writeImageHeaders(
  response: ServerResponse,
  status: number,
  contentType: string,
  length?: number,
): void {
  response.writeHead(status, {
    "Content-Type": contentType,
    ...(length === undefined ? {} : { "Content-Length": String(length) }),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": PREVIEW_IMAGE_CSP,
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    Vary: "Cookie",
  });
}

function writeControlJson(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function writeControlError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  writeControlJson(response, status, JSON.stringify({ error: { code, message } }));
}

function writeFailure(response: ServerResponse, error: unknown): void {
  if (error instanceof PreviewImageError) {
    writeControlError(response, error.status, error.code, error.message);
    return;
  }
  writeControlError(response, 500, "preview-image/internal", "Preview image operation failed");
}

async function readLimitedBody(
  request: IncomingMessage,
  response: ServerResponse,
  limit: number,
): Promise<Buffer | undefined> {
  if (Number(request.headers["content-length"]) > limit) {
    request.resume();
    writeControlError(response, 413, "preview-image/too-large", "Request body is too large");
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > limit) {
      request.resume();
      writeControlError(response, 413, "preview-image/too-large", "Request body is too large");
      return undefined;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Shared HTTP adapter for the Web entry point; token revocation is wired lazily on first use. */
export const previewImages = new PreviewImageHttp(new PreviewImages());
