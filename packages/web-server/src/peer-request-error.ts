import { setTimeout as sleep } from "node:timers/promises";
import { RpcError } from "./transport.ts";

const TRANSIENT_GATEWAY_HTTP_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_PEER_READ_RPC_METHODS = new Set(["thread/turns/list", "thread/read"]);
const DEFAULT_TRANSIENT_READ_RETRY_DELAYS_MS: readonly number[] = [300, 800];

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);
const OTHER_CODES = new Set([
  "ABORT_ERR",
  "EPERM",
  "ECONNRESET",
  "EPIPE",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_ABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_REQ_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);
const ERROR_TYPES = new Set([
  "AbortError",
  "TimeoutError",
  "TypeError",
  "SyntaxError",
  "AggregateError",
  "PeerHostPolicyError",
  "PeerProxyConfigError",
  "Error",
]);
const UPLOAD_REASONS = new Set([
  "IMAGE_TOO_LARGE",
  "IMAGE_TOO_MANY_PIXELS",
  "IMAGE_TYPE_MISMATCH",
  "INVALID_IMAGE",
  "FILE_NOT_STAGED",
  "FILE_UNAVAILABLE",
]);

const MACOS_LOCAL_NETWORK_CODES = new Set(["EHOSTUNREACH", "ENETUNREACH"]);

function safeCauseCode(code: unknown): string | undefined {
  return typeof code === "string" &&
    (TIMEOUT_CODES.has(code) || UNREACHABLE_CODES.has(code) || OTHER_CODES.has(code))
    ? code
    : undefined;
}

/** Only emit recognized types and codes, never arbitrary messages, paths or causes. */
function requestErrorDetails(error: unknown): { errorType: string; causeCode?: string } {
  const errorType = error instanceof Error && ERROR_TYPES.has(error.name) ? error.name : "Error";
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && pending.length > 0; depth++) {
    const current = pending.shift();
    if (current === undefined || seen.has(current) || !(current instanceof Error)) continue;
    seen.add(current);
    const causeCode = safeCauseCode("code" in current ? current.code : undefined);
    if (causeCode !== undefined) return { errorType, causeCode };
    if (current.cause !== undefined) pending.push(current.cause);
    if (current instanceof AggregateError) pending.push(...current.errors);
  }
  return { errorType };
}

/**
 * Build a human-facing message for a failed peer request. Surfaces the underlying cause code that
 * `peerRequestError` / undici attach (e.g. `EHOSTUNREACH`), and on macOS adds a Local Network
 * privacy hint when the failure looks like the OS blocking the app's outbound connections: macOS
 * enforces Local Network permission per responsible process and never prompts for bundled helpers,
 * so a blocked manifest probe reports as an unreachable peer (see issue #1439).
 */
export function peerRequestFailureMessage(error: unknown, fallback: string): string {
  const details = requestErrorDetails(error);
  let causeCode = details.causeCode;
  if (causeCode === undefined && error instanceof RpcError) {
    const recorded = (error.details as { causeCode?: unknown } | undefined)?.causeCode;
    causeCode = safeCauseCode(recorded);
  }
  if (causeCode === undefined) return fallback;
  const hint =
    process.platform === "darwin" && MACOS_LOCAL_NETWORK_CODES.has(causeCode)
      ? "; if this peer is on your local network, macOS Local Network privacy may be blocking the app — allow it in System Settings → Privacy & Security → Local Network"
      : "";
  return `${fallback} (${causeCode}${hint})`;
}

export function peerRequestError(error: unknown): RpcError {
  const details = requestErrorDetails(error);
  if (
    details.errorType === "TimeoutError" ||
    details.errorType === "AbortError" ||
    (details.causeCode !== undefined && TIMEOUT_CODES.has(details.causeCode))
  ) {
    return new RpcError("remote/timeout", "Remote peer request timed out", details);
  }
  if (details.causeCode !== undefined && UNREACHABLE_CODES.has(details.causeCode)) {
    return new RpcError("remote/offline", "Remote peer is unreachable", details);
  }
  const message =
    details.causeCode !== undefined
      ? `Remote peer request failed (${details.causeCode})`
      : "Remote peer request failed";
  return new RpcError("remote/request-failed", message, details);
}

export async function readPeerJson(
  response: Response,
  invalidCode: string,
  invalidMessage: string,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new RpcError(invalidCode, invalidMessage, { errorType: "SyntaxError" });
    }
    throw peerRequestError(error);
  }
}

export function uploadErrorDetails(error: unknown) {
  if (!(error instanceof RpcError)) {
    return { errorCode: "gateway/internal", ...requestErrorDetails(error) };
  }
  const { errorType, causeCode, reason, httpStatus } = error.details as Record<string, unknown>;
  return {
    errorCode: /^[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9-]{0,47}$/u.test(error.code)
      ? error.code
      : "gateway/internal",
    errorType: typeof errorType === "string" && ERROR_TYPES.has(errorType) ? errorType : "RpcError",
    causeCode: safeCauseCode(causeCode),
    ...(typeof reason === "string" && UPLOAD_REASONS.has(reason) ? { reason } : {}),
    ...(typeof httpStatus === "number" &&
    Number.isInteger(httpStatus) &&
    httpStatus >= 400 &&
    httpStatus <= 599
      ? { httpStatus }
      : {}),
  };
}

/** Parse an optional `{ error: string | { message: string; code?: number } }` JSON error body. */
export function parsePeerErrorPayload(
  payload: unknown,
): { message: string; code?: number | string } | undefined {
  if (!payload || typeof payload !== "object" || !("error" in payload)) return undefined;
  const err = payload.error;
  if (typeof err === "string") return { message: err };
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    const code =
      "code" in err && (typeof err.code === "number" || typeof err.code === "string")
        ? err.code
        : undefined;
    return {
      message: err.message,
      ...(code === undefined ? {} : { code }),
    };
  }
  return undefined;
}

/** True only for strictly idempotent Peer history reads; write RPCs and responds are never retried. */
export function isRetryablePeerRead(route: "rpc" | "snapshot" | "respond", body: object): boolean {
  if (route === "snapshot") return true;
  if (route !== "rpc") return false;
  const method = (body as { method?: unknown }).method;
  return typeof method === "string" && RETRYABLE_PEER_READ_RPC_METHODS.has(method);
}

/** True when a Peer HTTP call failed with a transient gateway 502/503/504 response. */
export function isTransientPeerGatewayError(error: unknown): boolean {
  if (!(error instanceof RpcError) || error.code !== "remote/request-failed") return false;
  const status = (error.details as { httpStatus?: unknown } | undefined)?.httpStatus;
  return typeof status === "number" && TRANSIENT_GATEWAY_HTTP_STATUSES.has(status);
}

/**
 * Retry strictly idempotent Peer read calls across brief 502/503/504 gateway glitches while the
 * Peer remains HTTP-ready (connected or inside its reconnect grace window).
 */
export async function retryTransientPeerRead<T>(
  route: "rpc" | "snapshot" | "respond",
  body: object,
  canRetry: () => boolean,
  signal: AbortSignal,
  attempt: (timeoutMs?: number) => Promise<T>,
  delaysMs: readonly number[] = DEFAULT_TRANSIENT_READ_RETRY_DELAYS_MS,
  timeoutMs?: number,
): Promise<T> {
  const retryable = isRetryablePeerRead(route, body);
  const hasDeadline = timeoutMs !== undefined && Number.isFinite(timeoutMs);
  const deadlineMs = hasDeadline ? Date.now() + Math.max(0, timeoutMs) : undefined;
  let attemptTimeoutMs = timeoutMs;
  for (let index = 0; ; index += 1) {
    try {
      return await attempt(attemptTimeoutMs);
    } catch (error) {
      const delayMs = retryable ? delaysMs[index] : undefined;
      if (
        delayMs === undefined ||
        signal.aborted ||
        !canRetry() ||
        !isTransientPeerGatewayError(error)
      ) {
        throw error;
      }
      if (deadlineMs !== undefined && deadlineMs - Date.now() <= delayMs) {
        throw error;
      }
      try {
        await sleep(delayMs, undefined, { signal });
      } catch {
        throw error;
      }
      if (signal.aborted || !canRetry()) {
        throw error;
      }
      if (deadlineMs !== undefined) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          throw error;
        }
        attemptTimeoutMs = remainingMs;
      }
    }
  }
}
