// SPDX-License-Identifier: LGPL-3.0-or-later
// Risk classification and error normalization for Meta Muse (muse.ai).

import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";

export type MuseRiskLevel = "anomaly" | "checkpoint" | "quota" | "needs_login";

export type MuseProtocolErrorCode =
  | "cvm_required"
  | "signed_out"
  | "anomaly"
  | "checkpoint"
  | "quota"
  | "vm_unavailable"
  | "handshake_failed"
  | "timeout"
  | "closed"
  | "http"
  | "payload_too_large"
  | "reset"
  | "unknown_method"
  | "invalid_session";

export class MuseProtocolError extends Error {
  readonly code: MuseProtocolErrorCode;
  readonly status?: number | undefined;
  readonly riskLevel?: MuseRiskLevel | undefined;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: MuseProtocolErrorCode,
    options?: {
      status?: number | undefined;
      riskLevel?: MuseRiskLevel | undefined;
      retryable?: boolean | undefined;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MuseProtocolError";
    this.code = code;
    this.status = options?.status;
    this.riskLevel = options?.riskLevel;
    this.retryable = options?.retryable ?? defaultRetryable(code);
  }
}

function defaultRetryable(code: MuseProtocolErrorCode): boolean {
  switch (code) {
    case "timeout":
    case "closed":
    case "reset":
    case "vm_unavailable":
      return true;
    default:
      return false;
  }
}

const COOKIE_SECRET_PATTERN =
  /\b(hatch_sess|hatch_gw|hatch_vml|session|csrf|token|auth_token|notary_token)(\\?["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^;\s,&]+)/giu;
const COOKIE_HEADER_PATTERN = /\b(Cookie\s*:\s*)([^\r\n]+)/giu;
const COOKIE_ARRAY_PATTERN = /("(?:set-)?cookie"\s*:\s*)\[(?:"(?:\\.|[^"\\])*"|[^[\]"])*\]/giu;
// Browser exports use both {name, value} records and [name, value] pairs.
const COOKIE_VALUE_PATTERN = /("value"\s*:\s*|\[\s*"[^"\\]+"\s*,\s*)"(?:\\.|[^"\\])*"/giu;

export function sanitizeMuseDiagnostic(
  value: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let text = value;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      text = text.replaceAll(trimmed, "[redacted]");
    }
  }
  text = text
    .replace(COOKIE_ARRAY_PATTERN, '$1"[redacted]"')
    .replace(COOKIE_VALUE_PATTERN, '$1"[redacted]"')
    .replace(COOKIE_HEADER_PATTERN, "$1[redacted]")
    .replace(COOKIE_SECRET_PATTERN, "$1$2[redacted]");
  return sanitizeDiagnosticTail(text);
}

/**
 * Tracks per-slot risk state and requires 2 consecutive 401/403 responses
 * before marking credentials as expired (`needs_login`), preventing transient
 * disconnects from logging out a valid slot.
 */
export class MuseRiskGuard {
  #consecutiveAuthFailures = 0;
  #trippedRisk: MuseRiskLevel | null = null;
  #trippedReason: string | null = null;

  get riskState(): { level: MuseRiskLevel; reason: string } | null {
    if (!this.#trippedRisk) return null;
    return { level: this.#trippedRisk, reason: this.#trippedReason ?? this.#trippedRisk };
  }

  get consecutiveAuthFailures(): number {
    return this.#consecutiveAuthFailures;
  }

  recordSuccess(): void {
    this.#consecutiveAuthFailures = 0;
    if (this.#trippedRisk === "needs_login" || this.#trippedRisk === "quota") {
      this.#trippedRisk = null;
      this.#trippedReason = null;
    }
  }

  reset(): void {
    this.#consecutiveAuthFailures = 0;
    this.#trippedRisk = null;
    this.#trippedReason = null;
  }

  /**
   * Records an HTTP 401/403. Returns true once the failure threshold (2) is reached.
   */
  recordAuthFailure(reason: string): boolean {
    this.#consecutiveAuthFailures += 1;
    if (this.#consecutiveAuthFailures >= 2) {
      this.#trippedRisk = "needs_login";
      this.#trippedReason = reason;
      return true;
    }
    return false;
  }

  trip(level: MuseRiskLevel, reason: string): void {
    this.#trippedRisk = level;
    this.#trippedReason = reason;
  }

  assertNotBlocked(): void {
    if (!this.#trippedRisk) return;
    const reason = this.#trippedReason ?? this.#trippedRisk;
    if (this.#trippedRisk === "anomaly") {
      throw new MuseProtocolError(
        `Meta Muse flagged unusual account activity (${reason}). Open muse.ai in your browser to verify the account before retrying.`,
        "anomaly",
        { riskLevel: "anomaly", retryable: false },
      );
    }
    if (this.#trippedRisk === "checkpoint") {
      throw new MuseProtocolError(
        `Meta Muse requires a manual browser checkpoint (${reason}). Complete verification at https://muse.ai and sign in again.`,
        "checkpoint",
        { riskLevel: "checkpoint", retryable: false },
      );
    }
    if (this.#trippedRisk === "needs_login") {
      throw new MuseProtocolError(
        `Meta Muse session expired (${reason}). Please sign in again in Connections.`,
        "signed_out",
        { status: 401, riskLevel: "needs_login", retryable: false },
      );
    }
  }
}

export function detectMuseRiskSignal(
  status: number | undefined,
  bodyText: string,
): { code: MuseProtocolErrorCode; riskLevel?: MuseRiskLevel; message: string } | null {
  const lowered = bodyText.toLowerCase();
  if (
    /(?:checkpoint|captcha|challenge_required|two_factor|verify_identity|human_verification|account_locked|suspended)/u.test(
      lowered,
    )
  ) {
    return {
      code: "checkpoint",
      riskLevel: "checkpoint",
      message: "Meta Muse requested an interactive browser verification checkpoint.",
    };
  }
  if (
    /(?:anomaly|unusual_activity|suspicious_activity|risk_blocked|abuse_detected|blocked_by_policy)/u.test(
      lowered,
    )
  ) {
    return {
      code: "anomaly",
      riskLevel: "anomaly",
      message: "Meta Muse detected unusual account activity and temporarily blocked requests.",
    };
  }
  if (
    status === 429 ||
    /(?:quota_exceeded|rate_limit|too_many_requests|usage_limit|credit_limit)/u.test(lowered)
  ) {
    return {
      code: "quota",
      riskLevel: "quota",
      message: "Meta Muse rate limit or quota reached.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      code: "signed_out",
      riskLevel: "needs_login",
      message: `Meta Muse rejected credentials (HTTP ${status}).`,
    };
  }
  return null;
}

export function isMuseSessionLifecycleMessage(message: string): boolean {
  return /invalid session origin or lifecycle|session_(?:not_found|expired|invalid)|invalid[_ ]session/iu.test(
    message,
  );
}

export function toHarnessError(
  error: unknown,
  stage?: string,
  secrets: readonly (string | undefined)[] = [],
): HarnessError {
  if (error instanceof MuseProtocolError) {
    const code = mapProtocolCode(error);
    const diagnostic = sanitizeMuseDiagnostic(error.message, secrets);
    return {
      code,
      message: diagnostic || error.message,
      retryable: error.retryable,
      ...(stage ? { stage } : {}),
      diagnostic,
    };
  }
  const rawMessage = error instanceof Error ? error.message : String(error ?? "Meta Muse error");
  const diagnostic = sanitizeMuseDiagnostic(rawMessage, secrets);
  if (isMuseSessionLifecycleMessage(rawMessage)) {
    return {
      code: "sessionNotFound",
      message: diagnostic || "Meta Muse cloud session was not found or expired",
      retryable: false,
      ...(stage ? { stage } : {}),
      diagnostic,
    };
  }
  return {
    code: "nativeFailure",
    message: diagnostic || "Meta Muse request failed",
    retryable: false,
    ...(stage ? { stage } : {}),
    diagnostic,
  };
}

function mapProtocolCode(error: MuseProtocolError): HarnessErrorCode {
  switch (error.code) {
    case "cvm_required":
      return "configurationRequired";
    case "signed_out":
      return "authenticationRequired";
    case "checkpoint":
    case "anomaly":
      return "authenticationRequired";
    case "quota":
      return error.status === 429 ? "rateLimited" : "quotaExhausted";
    case "invalid_session":
      return "sessionNotFound";
    case "vm_unavailable":
    case "closed":
    case "timeout":
      return "unavailable";
    case "payload_too_large":
    case "unknown_method":
      return "invalidRequest";
    case "handshake_failed":
    case "reset":
      return "protocolError";
    case "http":
      return error.status === 404 ? "sessionNotFound" : "nativeFailure";
  }
}
