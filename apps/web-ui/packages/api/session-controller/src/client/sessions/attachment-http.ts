/**
 * Same-origin binary HTTP attachment reader with precise legacy-gateway RPC fallback.
 * Eliminates base64 + `atob()` transient memory amplification on modern gateways
 * while preserving the exact `Session.readAttachment()` public contract.
 */

import type { AttachmentIdType, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  RemoteError,
  type RemoteErrorCode,
  type RemoteFailure,
  type RemoteResult,
} from "@deepseek-ai/dsh-typert-protocol";
import type { SessionRemotes } from "./remotes.ts";

export const SESSION_ATTACHMENT_HTTP_PATH = "/api/session-attachment";
export const SESSION_ATTACHMENT_ENDPOINT_HEADER = "x-codexhost-endpoint";
export const SESSION_ATTACHMENT_ENDPOINT_VALUE = "session-attachment";
export const SESSION_ATTACHMENT_META_HEADER = "x-codexhost-attachment-meta";

const VALID_IMAGE_MEDIA_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/** Connections known to talk to a legacy gateway without `/api/session-attachment`. */
const binaryUnsupportedRemotes = new WeakSet<SessionRemotes>();

function decodeBase64UrlBytes(input: string): Uint8Array | undefined {
  if (input.length === 0 || input.length % 4 === 1) return undefined;
  const outputLength = (input.length * 3) >> 2;
  const output = new Uint8Array(outputLength);
  let outIndex = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 128) return undefined;
    const value = BASE64URL_LOOKUP[code];
    if (value === undefined || value < 0) return undefined;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output[outIndex++] = (buffer >>> bits) & 0xff;
    }
  }
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return undefined;
  return outIndex === outputLength ? output : output.subarray(0, outIndex);
}

/** Decode the UTF-8 base64url JSON metadata header without invoking `atob()`. */
export function decodeAttachmentMetaHeader(
  headerValue: string | null,
  expectedAttachmentId: AttachmentIdType,
  byteLength: number,
): ImageAttachmentRef | undefined {
  if (!headerValue) return undefined;
  const decodedBytes = decodeBase64UrlBytes(headerValue.trim());
  if (decodedBytes === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodedBytes));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (
    record.attachmentId !== expectedAttachmentId ||
    typeof record.mediaType !== "string" ||
    !VALID_IMAGE_MEDIA_TYPES.has(record.mediaType) ||
    typeof record.bytes !== "number" ||
    !Number.isSafeInteger(record.bytes) ||
    record.bytes < 0 ||
    record.bytes !== byteLength ||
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
  if (record.fingerprint !== undefined && typeof record.fingerprint !== "string") return undefined;

  let originalDimensions: { width: number; height: number } | undefined;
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

  const attachment: ImageAttachmentRef & { fingerprint?: string } = {
    attachmentId: expectedAttachmentId,
    mediaType: record.mediaType as ImageAttachmentRef["mediaType"],
    bytes: record.bytes,
    width: record.width,
    height: record.height,
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(originalDimensions !== undefined ? { originalDimensions } : {}),
    ...(record.fingerprint !== undefined ? { fingerprint: record.fingerprint } : {}),
  };
  return attachment;
}

interface ResolvedSameOriginRequest {
  readonly url: string;
  readonly origin: string;
}

function resolveSameOriginRequest(
  sessionId: SessionId,
  attachmentId: AttachmentIdType,
): ResolvedSameOriginRequest | undefined {
  if (typeof globalThis.fetch !== "function") return undefined;
  const globals = globalThis as {
    readonly location?: {
      readonly protocol?: unknown;
      readonly origin?: unknown;
      readonly href?: unknown;
    };
    readonly document?: { readonly baseURI?: unknown };
    readonly __DSH_TRANSPORT__?: {
      readonly streamBaseUrl?: unknown;
      readonly binaryAttachmentHttp?: unknown;
    };
  };
  if (globals.__DSH_TRANSPORT__?.binaryAttachmentHttp === false) return undefined;
  const loc = globals.location;
  if (
    !loc ||
    (loc.protocol !== "http:" && loc.protocol !== "https:") ||
    typeof loc.origin !== "string" ||
    loc.origin.length === 0 ||
    loc.origin === "null"
  ) {
    return undefined;
  }
  const streamBaseUrl = globals.__DSH_TRANSPORT__?.streamBaseUrl;
  if (typeof streamBaseUrl === "string" && streamBaseUrl.length > 0) {
    try {
      if (new URL(streamBaseUrl).origin !== loc.origin) return undefined;
    } catch {
      return undefined;
    }
  }
  let target: URL;
  try {
    const baseURI = globals.document?.baseURI;
    if (typeof baseURI === "string" && baseURI.length > 0) {
      target = new URL(SESSION_ATTACHMENT_HTTP_PATH.slice(1), baseURI);
    } else {
      target = new URL(SESSION_ATTACHMENT_HTTP_PATH, loc.origin);
    }
  } catch {
    return undefined;
  }
  if (
    target.origin !== loc.origin ||
    (target.protocol !== "http:" && target.protocol !== "https:")
  ) {
    return undefined;
  }
  target.searchParams.set("sessionId", sessionId);
  target.searchParams.set("attachmentId", attachmentId);
  return { url: target.href, origin: loc.origin };
}

function makeRemoteError(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  cause?: unknown,
): RemoteFailure {
  return new RemoteError(
    code as RemoteErrorCode,
    message,
    details as never,
    cause === undefined ? undefined : { cause },
  );
}

interface StructuredWireError {
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

async function readStructuredOrTextError(response: Response): Promise<{
  readonly structured?: StructuredWireError;
  readonly text: string;
  readonly readFailed?: true;
  readonly readError?: unknown;
}> {
  let text = "";
  try {
    text = (await response.text()).trim();
  } catch (error) {
    return { text: "", readFailed: true, readError: error };
  }
  if (!text) return { text: "" };
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as {
        readonly error?: {
          readonly code?: unknown;
          readonly message?: unknown;
          readonly details?: unknown;
        };
      };
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.error &&
        typeof parsed.error === "object" &&
        typeof parsed.error.code === "string" &&
        parsed.error.code.length > 0 &&
        typeof parsed.error.message === "string"
      ) {
        const details =
          parsed.error.details &&
          typeof parsed.error.details === "object" &&
          !Array.isArray(parsed.error.details)
            ? (parsed.error.details as Record<string, unknown>)
            : {};
        return {
          structured: {
            code: parsed.error.code,
            message: parsed.error.message,
            details,
          },
          text,
        };
      }
    } catch {
      // Non-JSON error body; keep plain text diagnostic.
    }
  }
  return { text };
}

function mapHttpError(
  status: number,
  structured: StructuredWireError | undefined,
  text: string,
): RemoteFailure {
  if (structured !== undefined) {
    return makeRemoteError(structured.code, structured.message, structured.details);
  }
  switch (status) {
    case 401:
      return makeRemoteError("auth/unauthorized", text || "Authentication required.", {
        status: 401,
      });
    case 403:
      return makeRemoteError("auth/forbidden", text || "Attachment access denied.", {
        status: 403,
      });
    case 413:
      return makeRemoteError("session/attachment-invalid", text || "Image exceeds 50 MiB.", {
        reason: "IMAGE_TOO_LARGE",
      });
    case 429:
      return makeRemoteError("auth/rate-limited", text || "Too many requests.", {
        status: 429,
      });
    case 400:
      return makeRemoteError("session/attachment-invalid", text || "Invalid attachment request.", {
        reason: "INVALID_PARAMETERS",
      });
    case 404:
      return makeRemoteError(
        "session/attachment-not-found",
        text || "The referenced image is unavailable.",
        {},
      );
    default:
      return makeRemoteError(
        "gateway/internal",
        text || `Attachment request failed with HTTP ${String(status)}.`,
        { status },
      );
  }
}

async function readAttachmentViaRpc(
  remote: SessionRemotes,
  sessionId: SessionId,
  attachmentId: AttachmentIdType,
): Promise<RemoteResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>> {
  const result = await remote.session.attachment({ sessionId, attachmentId });
  if (!result.ok) return result;
  const binary = atob(result.value.data);
  const data = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return { ok: true, value: { attachment: result.value.attachment, data } };
}

function isLegacyHtmlFallbackResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const mime = contentType.split(";", 1)[0]?.trim() ?? "";
  return mime === "text/html" || mime === "application/xhtml+xml";
}

/**
 * Read one session attachment via same-origin binary HTTP when supported by the
 * connected gateway, falling back to JSON-RPC `session/attachment` only when
 * the gateway does not expose `/api/session-attachment`.
 */
export async function readSessionAttachment(
  remote: SessionRemotes,
  sessionId: SessionId,
  attachmentId: AttachmentIdType,
): Promise<RemoteResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>> {
  if (binaryUnsupportedRemotes.has(remote)) {
    return readAttachmentViaRpc(remote, sessionId, attachmentId);
  }
  const request = resolveSameOriginRequest(sessionId, attachmentId);
  if (request === undefined) {
    return readAttachmentViaRpc(remote, sessionId, attachmentId);
  }

  let response: Response;
  try {
    response = await globalThis.fetch(request.url, {
      method: "GET",
      credentials: "same-origin",
      redirect: "error",
    });
  } catch (error) {
    const message =
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : "Failed to fetch session attachment.";
    return {
      ok: false,
      error: makeRemoteError("gateway/internal", message, { carrierFailure: true }, error),
    };
  }

  if (response.type === "opaqueredirect") {
    return {
      ok: false,
      error: makeRemoteError(
        "auth/cross-origin",
        "Attachment response redirected across origins.",
        {},
      ),
    };
  }

  if (typeof response.url === "string" && response.url.length > 0) {
    try {
      if (new URL(response.url).origin !== request.origin) {
        return {
          ok: false,
          error: makeRemoteError(
            "auth/cross-origin",
            "Attachment response redirected across origins.",
            {},
          ),
        };
      }
    } catch {
      return {
        ok: false,
        error: makeRemoteError("gateway/internal", "Invalid attachment response URL.", {}),
      };
    }
  } else if (response.redirected) {
    return {
      ok: false,
      error: makeRemoteError(
        "auth/cross-origin",
        "Attachment response redirected across origins.",
        {},
      ),
    };
  }

  const isEndpoint =
    response.headers.get(SESSION_ATTACHMENT_ENDPOINT_HEADER) === SESSION_ATTACHMENT_ENDPOINT_VALUE;

  if (response.status === 200) {
    if (!isEndpoint) {
      if (isLegacyHtmlFallbackResponse(response)) {
        // Legacy gateway served an SPA HTML fallback instead of the binary endpoint.
        binaryUnsupportedRemotes.add(remote);
        return readAttachmentViaRpc(remote, sessionId, attachmentId);
      }
      return {
        ok: false,
        error: makeRemoteError(
          "gateway/internal",
          "Unexpected attachment response without endpoint marker.",
          { status: response.status },
        ),
      };
    }
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Failed to read session attachment body.";
      return {
        ok: false,
        error: makeRemoteError("gateway/internal", message, { carrierFailure: true }, error),
      };
    }
    const data = new Uint8Array(buffer);
    let attachment: ImageAttachmentRef | undefined;
    try {
      attachment = decodeAttachmentMetaHeader(
        response.headers.get(SESSION_ATTACHMENT_META_HEADER),
        attachmentId,
        data.byteLength,
      );
    } catch (error) {
      return {
        ok: false,
        error: makeRemoteError(
          "gateway/internal",
          "Failed to decode attachment metadata header.",
          {},
          error,
        ),
      };
    }
    if (attachment === undefined || attachment.bytes !== data.byteLength) {
      return {
        ok: false,
        error: makeRemoteError(
          "gateway/internal",
          "Invalid attachment metadata header or byte length mismatch.",
          {},
        ),
      };
    }
    return { ok: true, value: { attachment, data } };
  }

  const { structured, text, readFailed, readError } = await readStructuredOrTextError(response);
  if (
    readFailed &&
    !isEndpoint &&
    (response.status === 404 || response.status === 405 || response.status === 501)
  ) {
    const message =
      readError instanceof Error && readError.message.trim().length > 0
        ? readError.message
        : "Failed to read attachment error response.";
    return {
      ok: false,
      error: makeRemoteError(
        "gateway/internal",
        message,
        { carrierFailure: true, status: response.status },
        readError,
      ),
    };
  }
  const isLegacyMissingEndpoint =
    !isEndpoint &&
    structured === undefined &&
    (response.status === 404 || response.status === 405 || response.status === 501);
  if (isLegacyMissingEndpoint) {
    binaryUnsupportedRemotes.add(remote);
    return readAttachmentViaRpc(remote, sessionId, attachmentId);
  }

  return {
    ok: false,
    error: mapHttpError(response.status, structured, text),
  };
}
