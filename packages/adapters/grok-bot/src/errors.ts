// SPDX-License-Identifier: LGPL-3.0-only

import {
  redactDiagnosticSecrets,
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";

/** ConnectRPC / HTTP failure returned by the Grok Bot cloud API. */
export class GrokConnectError extends Error {
  readonly status: number;
  readonly code?: string | undefined;
  readonly body: string;
  readonly retryAfterMs?: number | undefined;

  constructor(status: number, body: string, code?: string, retryAfterMs?: number) {
    const snippet = sanitizeGrokDiagnostic(body, 240) ?? "";
    super(
      `Grok Bot ConnectRPC ${status}${code ? ` (${code})` : ""}${snippet ? `: ${snippet}` : ""}`,
    );
    this.name = "GrokConnectError";
    this.status = status;
    this.body = body;
    this.code = code;
    this.retryAfterMs =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : undefined;
  }
}

export function sanitizeGrokDiagnostic(
  raw: string | undefined,
  maxBytes = 512,
  extraSecrets: readonly (string | undefined)[] = [],
): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw;
  for (const secret of extraSecrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      cleaned = cleaned.replaceAll(trimmed, "[redacted]");
    }
  }
  cleaned = cleaned
    .replace(/\bWorkosCursorSessionToken\s*=\s*[^;\s"']+/giu, "WorkosCursorSessionToken=[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/gu, "[redacted-jwt]")
    .replace(/\b(?:key|crsr)_[A-Za-z0-9._-]{8,}\b/gu, "[redacted-key]");
  cleaned = redactDiagnosticSecrets(cleaned);
  const sanitized = sanitizeDiagnosticTail(cleaned);
  if (!sanitized) return undefined;
  return sanitized.length > maxBytes ? sanitized.slice(-maxBytes) : sanitized;
}

export function isGrokAuthError(error: unknown): boolean {
  return (
    error instanceof GrokConnectError &&
    (error.status === 401 || error.code === "unauthenticated" || error.code === "not-connected")
  );
}

export function isGrokProtocolStaleError(error: unknown): boolean {
  if (!(error instanceof GrokConnectError)) return false;
  if (
    error.status !== 400 &&
    error.status !== 401 &&
    error.status !== 403 &&
    error.status !== 412
  ) {
    return false;
  }
  return /\b(?:checksum|client[-_\s]?version|outdated|upgrade|unsupported\s+client|x-cursor-)\b/iu.test(
    `${error.code ?? ""} ${error.body}`,
  );
}

export function makeHarnessError(
  code: HarnessErrorCode,
  message: string,
  options: {
    retryable?: boolean | undefined;
    stage?: string | undefined;
    diagnostic?: string | undefined;
    resetsAt?: string | undefined;
  } = {},
): HarnessError {
  const diagnostic = sanitizeGrokDiagnostic(options.diagnostic);
  return {
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.stage ? { stage: options.stage } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    ...(options.resetsAt ? { resetsAt: options.resetsAt } : {}),
  };
}

export function toHarnessError(
  error: unknown,
  stage?: string,
  extraSecrets: readonly (string | undefined)[] = [],
): HarnessError {
  if (error instanceof GrokConnectError) {
    const diagnostic = sanitizeGrokDiagnostic(error.body, 512, extraSecrets);
    if (isGrokProtocolStaleError(error)) {
      return makeHarnessError(
        "protocolError",
        "Grok Bot cloud protocol headers or client version were rejected by the server; plugin headers may need an update.",
        { retryable: false, stage, diagnostic },
      );
    }
    if (error.status === 429 || error.code === "resource_exhausted") {
      const resetsAt = error.retryAfterMs
        ? new Date(Date.now() + error.retryAfterMs).toISOString()
        : undefined;
      return makeHarnessError(
        "rateLimited",
        "Grok Bot rate limit reached. Please retry after a short wait.",
        { retryable: true, stage, diagnostic, resetsAt },
      );
    }
    if (
      error.status === 401 ||
      error.status === 403 ||
      error.code === "unauthenticated" ||
      error.code === "permission_denied" ||
      error.code === "not-connected"
    ) {
      return makeHarnessError(
        "authenticationRequired",
        "Grok Bot authentication expired or was denied. Please sign in again.",
        { retryable: false, stage, diagnostic },
      );
    }
    if (error.status === 404 || error.code === "not_found") {
      return makeHarnessError(
        "sessionNotFound",
        "Grok Bot agent or session was not found on this account.",
        { retryable: false, stage, diagnostic },
      );
    }
    if (error.status >= 500 || error.status === 0) {
      return makeHarnessError("unavailable", "Grok Bot cloud service is temporarily unavailable.", {
        retryable: true,
        stage,
        diagnostic,
      });
    }
    return makeHarnessError(
      "nativeFailure",
      sanitizeGrokDiagnostic(error.message, 240, extraSecrets) ?? "Grok Bot request failed.",
      { retryable: false, stage, diagnostic },
    );
  }

  if (error instanceof Error) {
    const clean = sanitizeGrokDiagnostic(error.message, 240, extraSecrets);
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return makeHarnessError("unavailable", clean ?? "Grok Bot network request timed out.", {
        retryable: true,
        stage,
      });
    }
    if (/fetch failed|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network/iu.test(error.message)) {
      return makeHarnessError("unavailable", "Unable to reach Grok Bot cloud service.", {
        retryable: true,
        stage,
        diagnostic: clean,
      });
    }
    return makeHarnessError("nativeFailure", clean ?? "Grok Bot operation failed.", {
      retryable: false,
      stage,
    });
  }

  return makeHarnessError("nativeFailure", "Grok Bot operation failed.", {
    retryable: false,
    stage,
  });
}
