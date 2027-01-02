/** Authenticated binary HTTP transport and shared reader for Session image attachments. */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthorizedBinaryAttachment, AuthorizedImageRef } from "./ch-attachments.ts";
import {
  IMAGE_PREVIEW_HEADER,
  IMAGE_PREVIEW_QUERY_PARAM,
  IMAGE_PREVIEW_THUMBNAIL_VALUE,
  IMAGE_PREVIEW_WIDTH_QUERY_PARAM,
  isThumbnailAbortError,
  parseStrictImagePreviewRequest,
  resolveHttpImagePreview,
  type ImagePreviewRequest,
} from "./image-preview-thumbnail.ts";
import { matchesImageETag, PEER_IMAGE_SECURITY_HEADERS } from "./peer-image-http.ts";
import type { RemoteAttachmentReadOptions } from "./remote-peer-attachments.ts";
import type { RequestTrust } from "./request-trust.ts";
import { RpcError } from "./transport.ts";

export const SESSION_ATTACHMENT_HTTP_PATH = "/api/session-attachment";
export const SESSION_ATTACHMENT_ENDPOINT_HEADER = "X-CodexHost-Endpoint";
export const SESSION_ATTACHMENT_ENDPOINT_VALUE = "session-attachment";
export const SESSION_ATTACHMENT_META_HEADER = "X-CodexHost-Attachment-Meta";

const REMOTE_SESSION_PREFIX = "web-remote:";
const MAX_META_NAME_LENGTH = 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface SessionAttachmentMetadata {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly name?: string;
  readonly fingerprint?: string;
  readonly originalDimensions?: { readonly width: number; readonly height: number };
}

export interface LocalSessionAttachmentTarget {
  readAttachmentBytes(
    sessionId: string,
    attachmentId: string,
  ): Promise<AuthorizedBinaryAttachment<AuthorizedImageRef>>;
}

export interface RemoteSessionAttachmentTarget {
  readAttachmentBytes(
    sessionId: string,
    attachmentId: string,
    options?: RemoteAttachmentReadOptions,
  ): Promise<AuthorizedBinaryAttachment<AuthorizedImageRef>>;
}

export interface SessionAttachmentTargets {
  readonly sessions?: LocalSessionAttachmentTarget | undefined;
  readonly remoteSessions?: RemoteSessionAttachmentTarget | undefined;
}

export function toBase64AttachmentResponse<Ref extends AuthorizedImageRef>(
  result: AuthorizedBinaryAttachment<Ref>,
): { attachment: Ref; data: string } {
  return { attachment: result.attachment, data: result.bytes.toString("base64") };
}

/**
 * Single authorized binary attachment reader shared by `/api/session-attachment`
 * and legacy JSON-RPC `session/attachment` for both local and remote sessions.
 */
export async function readAuthorizedSessionAttachment(
  targets: SessionAttachmentTargets,
  sessionId: string,
  attachmentId: string,
  options?: RemoteAttachmentReadOptions,
): Promise<AuthorizedBinaryAttachment<AuthorizedImageRef>> {
  if (!sessionId || !attachmentId) {
    throw new RpcError("session/attachment-not-found", "The referenced image is unavailable.");
  }
  if (sessionId.startsWith(REMOTE_SESSION_PREFIX)) {
    if (!targets.remoteSessions) {
      throw new RpcError("remote/unsupported", "This operation is unavailable for remote Threads");
    }
    return targets.remoteSessions.readAttachmentBytes(sessionId, attachmentId, options);
  }
  if (!targets.sessions) {
    throw new RpcError("session/attachment-not-found", "Image previews are unavailable.");
  }
  return targets.sessions.readAttachmentBytes(sessionId, attachmentId);
}

/**
 * Encode `ImageAttachmentRef` metadata as pure-ASCII base64url UTF-8 JSON so
 * non-ASCII filenames or punctuation never trigger invalid HTTP header errors.
 */
export function encodeSessionAttachmentMeta(attachment: SessionAttachmentMetadata): string {
  const name =
    typeof attachment.name === "string"
      ? attachment.name.length > MAX_META_NAME_LENGTH
        ? attachment.name.slice(0, MAX_META_NAME_LENGTH)
        : attachment.name
      : undefined;
  const payload: SessionAttachmentMetadata = {
    attachmentId: attachment.attachmentId,
    mediaType: attachment.mediaType,
    bytes: attachment.bytes,
    width: attachment.width,
    height: attachment.height,
    ...(name !== undefined ? { name } : {}),
    ...(typeof attachment.fingerprint === "string" && attachment.fingerprint.length > 0
      ? { fingerprint: attachment.fingerprint }
      : {}),
    ...(attachment.originalDimensions !== undefined
      ? { originalDimensions: attachment.originalDimensions }
      : {}),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeSessionAttachmentMeta(
  headerValue: string,
): SessionAttachmentMetadata | undefined {
  if (!headerValue || !/^[A-Za-z0-9_-]+$/u.test(headerValue)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(headerValue, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.attachmentId !== "string" ||
      record.attachmentId.length === 0 ||
      typeof record.mediaType !== "string" ||
      record.mediaType.length === 0 ||
      typeof record.bytes !== "number" ||
      !Number.isSafeInteger(record.bytes) ||
      record.bytes < 0 ||
      typeof record.width !== "number" ||
      !Number.isSafeInteger(record.width) ||
      record.width <= 0 ||
      typeof record.height !== "number" ||
      !Number.isSafeInteger(record.height) ||
      record.height <= 0
    ) {
      return undefined;
    }
    if (record.name !== undefined && typeof record.name !== "string") return undefined;
    if (record.fingerprint !== undefined && typeof record.fingerprint !== "string")
      return undefined;
    let originalDimensions: { readonly width: number; readonly height: number } | undefined;
    if (record.originalDimensions !== undefined) {
      const dims = record.originalDimensions as Record<string, unknown>;
      if (
        !dims ||
        typeof dims !== "object" ||
        typeof dims.width !== "number" ||
        !Number.isSafeInteger(dims.width) ||
        dims.width <= 0 ||
        typeof dims.height !== "number" ||
        !Number.isSafeInteger(dims.height) ||
        dims.height <= 0
      ) {
        return undefined;
      }
      originalDimensions = { width: dims.width, height: dims.height };
    }
    return {
      attachmentId: record.attachmentId,
      mediaType: record.mediaType,
      bytes: record.bytes,
      width: record.width,
      height: record.height,
      ...(record.name !== undefined ? { name: record.name } : {}),
      ...(record.fingerprint !== undefined ? { fingerprint: record.fingerprint } : {}),
      ...(originalDimensions !== undefined ? { originalDimensions } : {}),
    };
  } catch {
    return undefined;
  }
}

function parseStrictAttachmentParams(rawUrl: string | undefined):
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly attachmentId: string;
      readonly preview?: ImagePreviewRequest;
    }
  | { readonly ok: false; readonly message: string } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl ?? "", "http://localhost");
  } catch {
    return { ok: false, message: "Invalid request URL." };
  }
  for (const [key] of parsedUrl.searchParams.entries()) {
    if (
      key !== "sessionId" &&
      key !== "attachmentId" &&
      key !== IMAGE_PREVIEW_QUERY_PARAM &&
      key !== IMAGE_PREVIEW_WIDTH_QUERY_PARAM
    ) {
      return { ok: false, message: `Unsupported query parameter: ${key}` };
    }
  }
  const sessionIds = parsedUrl.searchParams.getAll("sessionId");
  const attachmentIds = parsedUrl.searchParams.getAll("attachmentId");
  if (sessionIds.length !== 1 || attachmentIds.length !== 1) {
    return { ok: false, message: "sessionId and attachmentId are required." };
  }
  const sessionId = sessionIds[0] ?? "";
  const attachmentId = attachmentIds[0] ?? "";
  if (
    !sessionId ||
    !attachmentId ||
    CONTROL_CHAR_PATTERN.test(sessionId) ||
    CONTROL_CHAR_PATTERN.test(attachmentId)
  ) {
    return { ok: false, message: "Invalid sessionId or attachmentId." };
  }
  const parsedPreview = parseStrictImagePreviewRequest(parsedUrl.searchParams);
  if (!parsedPreview.ok) return parsedPreview;
  return {
    ok: true,
    sessionId,
    attachmentId,
    ...(parsedPreview.preview !== undefined ? { preview: parsedPreview.preview } : {}),
  };
}

function httpErrorFromUnknown(error: unknown): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
} {
  if (error instanceof RpcError) {
    const details =
      error.details && typeof error.details === "object"
        ? (error.details as Record<string, unknown>)
        : {};
    let status = 500;
    switch (error.code) {
      case "auth/unauthorized":
        status = 401;
        break;
      case "auth/forbidden":
        status = 403;
        break;
      case "remote/auth-error":
        status = details.httpStatus === 403 ? 403 : 401;
        break;
      case "remote/request-failed":
        // A Peer 403 with a structured body can arrive under the generic error code.
        if (details.httpStatus === 401 || details.httpStatus === 403) {
          status = details.httpStatus;
        }
        break;
      case "session/attachment-not-found":
      case "session/not-found":
      case "remote/not-found":
        status = 404;
        break;
      case "session/attachment-invalid":
        status =
          details.reason === "IMAGE_TOO_LARGE" || details.reason === "IMAGE_TOO_MANY_PIXELS"
            ? 413
            : 400;
        break;
      case "remote/identity-invalid":
      case "remote/invalid-request":
      case "gateway/invalid":
        status = 400;
        break;
      case "remote/unsupported":
      case "remote/attachments-unsupported":
        status = 422;
        break;
      case "remote/offline":
      case "host/offline":
        status = 503;
        break;
      case "remote/connection-changed":
        status = 409;
        break;
      default:
        status = 500;
        break;
    }
    return { status, code: error.code, message: error.message, details };
  }
  return {
    status: 500,
    code: "gateway/internal",
    message: error instanceof Error && error.message ? error.message : "Attachment read failed.",
    details: {},
  };
}

function sendAttachmentError(
  response: ServerResponse,
  isHead: boolean,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify({ error: { code, message, details } });
  response
    .writeHead(status, {
      ...PEER_IMAGE_SECURITY_HEADERS,
      "Cache-Control": "private, no-store",
      Vary: "Authorization, Cookie",
      [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    })
    .end(isHead ? undefined : body);
}

/**
 * Serve authenticated binary session attachments (`GET` / `HEAD /api/session-attachment`).
 * Caller MUST have already enforced connection admission and HTTP authentication.
 */
export async function serveSessionAttachment(
  targets: SessionAttachmentTargets,
  trust: Pick<RequestTrust, "sameOrigin">,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const isHead = request.method === "HEAD";
  if (!trust.sameOrigin(request)) {
    sendAttachmentError(
      response,
      isHead,
      403,
      "auth/cross-origin",
      "Cross-origin request rejected.",
    );
    return;
  }
  if (request.method !== "GET" && !isHead) {
    sendAttachmentError(
      response,
      false,
      405,
      "gateway/method-not-allowed",
      "Method not allowed.",
      {},
      { Allow: "GET, HEAD" },
    );
    return;
  }
  const params = parseStrictAttachmentParams(request.url);
  if (!params.ok) {
    sendAttachmentError(response, isHead, 400, "session/attachment-invalid", params.message, {
      reason: "INVALID_PARAMETERS",
    });
    return;
  }
  const abort = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) abort.abort();
  };
  response.once("close", onClose);
  if (response.destroyed) abort.abort();
  const condition = request.headers["if-none-match"];
  let result: AuthorizedBinaryAttachment<AuthorizedImageRef>;
  try {
    result = await readAuthorizedSessionAttachment(targets, params.sessionId, params.attachmentId, {
      ...(params.preview !== undefined ? { preview: params.preview } : {}),
      ...(condition !== undefined ? { ifNoneMatch: condition } : {}),
      signal: abort.signal,
    });
  } catch (error) {
    response.off("close", onClose);
    if (
      isThumbnailAbortError(error) ||
      response.destroyed ||
      response.writableEnded ||
      response.headersSent
    )
      return;
    const mapped = httpErrorFromUnknown(error);
    sendAttachmentError(
      response,
      isHead,
      mapped.status,
      mapped.code,
      mapped.message,
      mapped.details,
    );
    return;
  }
  if (response.destroyed || response.writableEnded || response.headersSent) {
    response.off("close", onClose);
    return;
  }

  try {
    if (result.notModified && result.etag) {
      const isThumbnail = params.preview !== undefined && result.previewKind === "thumbnail";
      response
        .writeHead(304, {
          ...PEER_IMAGE_SECURITY_HEADERS,
          "Cache-Control": "private, no-cache",
          Vary: "Authorization, Cookie",
          ETag: result.etag,
          [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
          ...(isThumbnail ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {}),
        })
        .end();
      return;
    }

    if (params.preview !== undefined && !result.fromRemotePeer) {
      const sourceLeaf =
        result.etag?.replace(/^W\//u, "").replace(/^"|"$/gu, "") ||
        createHash("sha256").update(result.bytes).digest("hex");
      const resolved = await resolveHttpImagePreview(
        {
          bytes: result.bytes,
          leaf: sourceLeaf,
          mediaType: result.attachment.mediaType,
          width: result.attachment.width,
          height: result.attachment.height,
        },
        params.preview,
        condition,
        { signal: abort.signal },
      );
      if (response.destroyed || response.writableEnded || response.headersSent) return;
      const normalizedMeta: SessionAttachmentMetadata = {
        ...result.attachment,
        mediaType: resolved.mediaType,
        bytes: resolved.bytes.byteLength,
        width: resolved.width,
        height: resolved.height,
        ...(resolved.isThumbnail
          ? {
              originalDimensions: {
                width: resolved.originalWidth,
                height: resolved.originalHeight,
              },
            }
          : {}),
      };
      const cacheHeaders = {
        ...PEER_IMAGE_SECURITY_HEADERS,
        "Cache-Control": "private, no-cache",
        Vary: "Authorization, Cookie",
        ETag: resolved.etag,
        [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
        ...(resolved.isThumbnail ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {}),
        ...(resolved.notModified && resolved.bytes.byteLength === 0
          ? {}
          : { [SESSION_ATTACHMENT_META_HEADER]: encodeSessionAttachmentMeta(normalizedMeta) }),
      };
      if (resolved.notModified) {
        response.writeHead(304, cacheHeaders).end();
        return;
      }
      response.writeHead(200, {
        ...cacheHeaders,
        "Content-Type": normalizedMeta.mediaType,
        "Content-Length": String(resolved.bytes.byteLength),
      });
      response.end(isHead ? undefined : resolved.bytes);
      return;
    }

    const isThumbnail = params.preview !== undefined && result.previewKind === "thumbnail";
    const etag = result.etag ?? `"${createHash("sha256").update(result.bytes).digest("hex")}"`;
    const normalizedMeta: SessionAttachmentMetadata = {
      ...result.attachment,
      bytes: result.bytes.byteLength,
    };
    const cacheHeaders = {
      ...PEER_IMAGE_SECURITY_HEADERS,
      "Cache-Control": "private, no-cache",
      Vary: "Authorization, Cookie",
      ETag: etag,
      [SESSION_ATTACHMENT_ENDPOINT_HEADER]: SESSION_ATTACHMENT_ENDPOINT_VALUE,
      [SESSION_ATTACHMENT_META_HEADER]: encodeSessionAttachmentMeta(normalizedMeta),
      ...(isThumbnail ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {}),
    };
    // Evaluate If-None-Match only after peer admission, HTTP auth, same-origin,
    // and full attachment authorization have all passed.
    if (matchesImageETag(condition, etag)) {
      response.writeHead(304, cacheHeaders).end();
      return;
    }
    response.writeHead(200, {
      ...cacheHeaders,
      "Content-Type": normalizedMeta.mediaType,
      "Content-Length": String(result.bytes.byteLength),
    });
    response.end(isHead ? undefined : result.bytes);
  } catch (error) {
    if (
      isThumbnailAbortError(error) ||
      response.destroyed ||
      response.writableEnded ||
      response.headersSent
    )
      return;
    const mapped = httpErrorFromUnknown(error);
    sendAttachmentError(
      response,
      isHead,
      mapped.status,
      mapped.code,
      mapped.message,
      mapped.details,
    );
  } finally {
    response.off("close", onClose);
  }
}
