/** HTTP routing and wire policy for interactive preview image handles. */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PREVIEW_IMAGE_ACTIVATE_PATH,
  PREVIEW_IMAGE_ID_PATTERN,
  PREVIEW_IMAGE_INSECURE_CONTEXT_CODE,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_IMAGE_MEDIA_TYPES,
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
const REGISTER_MAX_IN_FLIGHT_REQUESTS = 64;
const REGISTER_MAX_IN_FLIGHT_BYTES = 256 * 1024 * 1024;
const REGISTER_MAX_CREDENTIAL_IN_FLIGHT_REQUESTS = 16;
const REGISTER_MAX_CREDENTIAL_IN_FLIGHT_BYTES = 64 * 1024 * 1024;
const REGISTER_BODY_TIMEOUT_MS = 30 * 1000;

export interface PreviewImageUploadLimits {
  readonly maxInFlightRequests?: number;
  readonly maxInFlightBytes?: number;
  readonly maxCredentialInFlightRequests?: number;
  readonly maxCredentialInFlightBytes?: number;
  readonly uploadTimeoutMs?: number;
}

interface UploadBudgetUsage {
  requests: number;
  bytes: number;
}

interface ActiveRegistration {
  readonly previewId: string;
  revoked: boolean;
  readonly abortController: AbortController;
}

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
  private readonly registrations = new Map<string, Set<ActiveRegistration>>();
  private readonly activateFailures = new Map<string, { count: number; resetAt: number }>();
  private readonly uploadLimits: Required<PreviewImageUploadLimits>;
  private readonly globalUploads: UploadBudgetUsage = { requests: 0, bytes: 0 };
  private readonly credentialUploads = new Map<string, UploadBudgetUsage>();

  constructor(
    private readonly images: PreviewImages,
    uploadLimits: PreviewImageUploadLimits = {},
  ) {
    this.uploadLimits = {
      maxInFlightRequests: uploadLimits.maxInFlightRequests ?? REGISTER_MAX_IN_FLIGHT_REQUESTS,
      maxInFlightBytes: uploadLimits.maxInFlightBytes ?? REGISTER_MAX_IN_FLIGHT_BYTES,
      maxCredentialInFlightRequests:
        uploadLimits.maxCredentialInFlightRequests ?? REGISTER_MAX_CREDENTIAL_IN_FLIGHT_REQUESTS,
      maxCredentialInFlightBytes:
        uploadLimits.maxCredentialInFlightBytes ?? REGISTER_MAX_CREDENTIAL_IN_FLIGHT_BYTES,
      uploadTimeoutMs: uploadLimits.uploadTimeoutMs ?? REGISTER_BODY_TIMEOUT_MS,
    };
    this.revoke = (credential) => {
      this.invalidateRegistrations(credential);
      return images.revoke(credential);
    };
  }

  private invalidateRegistrations(credential: string, previewId?: string): void {
    for (const registration of this.registrations.get(credential) ?? []) {
      if (previewId === undefined || registration.previewId === previewId) {
        registration.revoked = true;
        registration.abortController.abort();
      }
    }
  }

  private acquireUpload(credential: string, reservedBytes: number): (() => void) | undefined {
    const limits = this.uploadLimits;
    const perCredential = this.credentialUploads.get(credential) ?? { requests: 0, bytes: 0 };
    if (
      this.globalUploads.requests + 1 > limits.maxInFlightRequests ||
      this.globalUploads.bytes + reservedBytes > limits.maxInFlightBytes ||
      perCredential.requests + 1 > limits.maxCredentialInFlightRequests ||
      perCredential.bytes + reservedBytes > limits.maxCredentialInFlightBytes
    ) {
      return undefined;
    }
    this.globalUploads.requests += 1;
    this.globalUploads.bytes += reservedBytes;
    perCredential.requests += 1;
    perCredential.bytes += reservedBytes;
    this.credentialUploads.set(credential, perCredential);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.globalUploads.requests -= 1;
      this.globalUploads.bytes -= reservedBytes;
      perCredential.requests -= 1;
      perCredential.bytes -= reservedBytes;
      if (perCredential.requests === 0) {
        this.credentialUploads.delete(credential);
      }
    };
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
        const registration: ActiveRegistration = {
          previewId: requestUrl.searchParams.get("previewId") ?? "",
          revoked: false,
          abortController: new AbortController(),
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
    registration: ActiveRegistration,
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
    if (!PREVIEW_IMAGE_ID_PATTERN.test(registration.previewId)) {
      request.resume();
      writeControlError(response, 400, "preview-image/invalid", "Invalid preview identifier");
      return;
    }
    const mediaType =
      String(request.headers["content-type"] ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase() ?? "";
    if (!(PREVIEW_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)) {
      request.resume();
      writeControlError(response, 415, "preview-image/unsupported-type", "Unsupported image type");
      return;
    }
    const declaredLength = parseContentLength(request.headers["content-length"]);
    if (declaredLength === "invalid") {
      request.resume();
      writeControlError(response, 400, "preview-image/invalid", "Invalid content length");
      return;
    }
    if (declaredLength !== undefined && declaredLength > PREVIEW_IMAGE_MAX_BYTES) {
      request.resume();
      writeControlError(response, 413, "preview-image/too-large", "Request body is too large");
      return;
    }

    // Known Content-Length fills one exact Buffer; chunked concat peak needs 2x the body limit.
    const reservedBytes = declaredLength ?? PREVIEW_IMAGE_MAX_BYTES * 2;
    const releaseBudget = this.acquireUpload(credential, reservedBytes);
    if (releaseBudget === undefined) {
      request.resume();
      writeControlError(
        response,
        429,
        "preview-image/too-many-uploads",
        "Too many concurrent image uploads",
        { connection: "close" },
      );
      return;
    }
    try {
      const bodyResult = await readLimitedBody(request, PREVIEW_IMAGE_MAX_BYTES, {
        ...(declaredLength === undefined ? {} : { expectedLength: declaredLength }),
        signal: registration.abortController.signal,
        timeoutMs: this.uploadLimits.uploadTimeoutMs,
        releaseBudget,
      });
      if (!("bytes" in bodyResult)) {
        if ("failure" in bodyResult && !response.writableEnded && !response.destroyed) {
          writeControlError(
            response,
            bodyResult.failure.status,
            bodyResult.failure.code,
            bodyResult.failure.message,
            bodyResult.close ? { connection: "close" } : undefined,
          );
        }
        return;
      }
      if (registration.revoked || registration.abortController.signal.aborted) {
        writeControlError(response, 401, "preview-image/revoked", "Preview credential was revoked");
        return;
      }
      const result = this.images.register({
        previewId: registration.previewId,
        credential,
        mediaType,
        bytes: bodyResult.bytes,
      });
      writeControlJson(
        response,
        200,
        JSON.stringify({ id: result.id, ticket: result.ticket, tokenKey: result.tokenKey }),
      );
    } catch (error) {
      if (!response.writableEnded && !response.destroyed) {
        writeFailure(response, error);
      }
    } finally {
      releaseBudget();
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
    const bodyResult = await readLimitedBody(request, ACTIVATE_BODY_LIMIT);
    if (!("bytes" in bodyResult)) {
      if ("failure" in bodyResult && !response.writableEnded && !response.destroyed) {
        writeControlError(
          response,
          bodyResult.failure.status,
          bodyResult.failure.code,
          bodyResult.failure.message,
          bodyResult.close ? { connection: "close" } : undefined,
        );
      }
      return;
    }
    const bytes = bodyResult.bytes;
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
    const bodyResult = await readLimitedBody(request, CONTROL_BODY_LIMIT);
    if (!("bytes" in bodyResult)) {
      if ("failure" in bodyResult && !response.writableEnded && !response.destroyed) {
        writeControlError(
          response,
          bodyResult.failure.status,
          bodyResult.failure.code,
          bodyResult.failure.message,
          bodyResult.close ? { connection: "close" } : undefined,
        );
      }
      return;
    }
    const bytes = bodyResult.bytes;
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

function writeControlJson(
  response: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function writeControlError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): void {
  writeControlJson(response, status, JSON.stringify({ error: { code, message } }), headers);
}

function writeFailure(response: ServerResponse, error: unknown): void {
  if (error instanceof PreviewImageError) {
    writeControlError(response, error.status, error.code, error.message);
    return;
  }
  writeControlError(response, 500, "preview-image/internal", "Preview image operation failed");
}

function parseContentLength(value: string | string[] | undefined): number | "invalid" | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value) || !/^\d+$/u.test(value)) {
    return "invalid";
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : "invalid";
}

type BodyReadResult =
  | { readonly bytes: Buffer }
  | {
      readonly failure: {
        readonly status: number;
        readonly code: string;
        readonly message: string;
      };
      readonly close: boolean;
    }
  | { readonly disconnected: true };

function readLimitedBody(
  request: IncomingMessage,
  limit: number,
  options: {
    readonly expectedLength?: number;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly releaseBudget?: () => void;
  } = {},
): Promise<BodyReadResult> {
  const expectedLength = options.expectedLength;
  const capacityLimit = expectedLength ?? limit;
  return new Promise((resolve) => {
    let settled = false;
    let size = 0;
    let chunks: Buffer[] | undefined = expectedLength === undefined ? [] : undefined;
    let buffer: Buffer | undefined =
      expectedLength === undefined ? undefined : Buffer.alloc(expectedLength);
    const noop = (): void => {};
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: BodyReadResult, drain = false): void => {
      if (settled) {
        return;
      }
      settled = true;
      options.releaseBudget?.();
      chunks = undefined;
      buffer = undefined;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
      request.off("close", onClose);
      options.signal?.removeEventListener("abort", onAbort);
      if (drain) {
        // Discard remaining incoming bytes without retaining chunks; close on response finish.
        request.on("error", noop);
        request.once("close", () => request.off("error", noop));
        request.resume();
      }
      resolve(result);
    };
    const onData = (chunk: unknown): void => {
      const current = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      if (size + current.length > capacityLimit) {
        finish(
          {
            failure: {
              status: 413,
              code: "preview-image/too-large",
              message: "Request body is too large",
            },
            close: true,
          },
          true,
        );
        return;
      }
      if (buffer !== undefined) {
        current.copy(buffer, size);
      } else {
        chunks?.push(current);
      }
      size += current.length;
    };
    const onEnd = (): void => {
      if (expectedLength !== undefined) {
        if (size !== expectedLength || buffer === undefined) {
          finish(
            {
              failure: {
                status: 400,
                code: "preview-image/invalid",
                message: "Incomplete request body",
              },
              close: true,
            },
            true,
          );
          return;
        }
        finish({ bytes: buffer });
        return;
      }
      finish({ bytes: Buffer.concat(chunks ?? [], size) });
    };
    const onError = (): void => finish({ disconnected: true });
    const onAborted = (): void => finish({ disconnected: true });
    const onClose = (): void => {
      if (!request.complete) {
        finish({ disconnected: true });
      }
    };
    const onAbort = (): void =>
      finish(
        {
          failure: {
            status: 401,
            code: "preview-image/revoked",
            message: "Preview credential was revoked",
          },
          close: true,
        },
        true,
      );

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("aborted", onAborted);
    request.on("close", onClose);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish(
        {
          failure: {
            status: 408,
            code: "preview-image/timeout",
            message: "Request body upload timed out",
          },
          close: true,
        },
        true,
      );
    }, options.timeoutMs ?? REGISTER_BODY_TIMEOUT_MS);
    timer.unref();

    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

/** Shared HTTP adapter for the Web entry point; token revocation is wired lazily on first use. */
export const previewImages = new PreviewImageHttp(new PreviewImages());
