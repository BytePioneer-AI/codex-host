// SPDX-License-Identifier: LGPL-3.0-only
// Error classification and diagnostic sanitization for OpenAI Dots.

import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";
import type { HarnessId } from "@codexhost/shared-contracts";

export const OPENAI_DOTS_HARNESS_ID = "openai-dots" as HarnessId;

export type OpenAiDotsErrorCode =
  | "auth_missing"
  | "auth_api_key"
  | "auth_expired"
  | "auth_unauthorized"
  | "dots_unavailable"
  | "rate_limited"
  | "session_not_found"
  | "timeout"
  | "network"
  | "protocol"
  | "http"
  | "closed";

export interface OpenAiDotsErrorOptions {
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly resetsAt?: string | undefined;
  readonly cause?: unknown;
}

export class OpenAiDotsError extends Error {
  readonly code: OpenAiDotsErrorCode;
  readonly status?: number | undefined;
  readonly retryable: boolean;
  readonly resetsAt?: string | undefined;

  constructor(message: string, code: OpenAiDotsErrorCode, options?: OpenAiDotsErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "OpenAiDotsError";
    this.code = code;
    this.status = options?.status;
    this.retryable = options?.retryable ?? defaultRetryable(code, options?.status);
    this.resetsAt = options?.resetsAt;
  }
}

function defaultRetryable(code: OpenAiDotsErrorCode, status?: number): boolean {
  switch (code) {
    case "timeout":
    case "network":
    case "rate_limited":
    case "closed":
      return true;
    case "http":
      return status !== undefined && status >= 500;
    default:
      return false;
  }
}

export function isDotsAuthError(error: unknown): boolean {
  if (error instanceof OpenAiDotsError) {
    return (
      error.code === "auth_missing" ||
      error.code === "auth_api_key" ||
      error.code === "auth_expired" ||
      error.code === "auth_unauthorized" ||
      error.status === 401
    );
  }
  return false;
}

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu;
const OPENAI_BEARER_SUBPROTOCOL_PATTERN = /\bopenai-bearer\.[A-Za-z0-9._~+/=-]+/giu;
const REFRESH_TOKEN_PATTERN = /\b(refresh[_-]?token|id[_-]?token)(\s*[:=]\s*)([^\s,;,"']+)/giu;

export function sanitizeDotsDiagnostic(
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
    .replace(OPENAI_BEARER_SUBPROTOCOL_PATTERN, "openai-bearer.[redacted]")
    .replace(JWT_PATTERN, "[redacted-jwt]")
    .replace(REFRESH_TOKEN_PATTERN, "$1$2[redacted]");
  return sanitizeDiagnosticTail(text);
}

export function makeHarnessError(
  code: HarnessErrorCode,
  message: string,
  options?: {
    readonly retryable?: boolean | undefined;
    readonly resetsAt?: string | undefined;
    readonly diagnostic?: string | undefined;
    readonly stage?: string | undefined;
  },
): HarnessError {
  return {
    code,
    message,
    retryable: options?.retryable ?? false,
    ...(options?.resetsAt ? { resetsAt: options.resetsAt } : {}),
    ...(options?.diagnostic ? { diagnostic: options.diagnostic } : {}),
    ...(options?.stage ? { stage: options.stage } : {}),
  };
}

export function toHarnessError(
  error: unknown,
  stage?: string,
  secrets: readonly (string | undefined)[] = [],
): HarnessError {
  if (error instanceof OpenAiDotsError) {
    const message = sanitizeDotsDiagnostic(error.message, secrets);
    const code = mapDotsErrorCode(error.code);
    return makeHarnessError(code, message, {
      retryable: error.retryable,
      resetsAt: error.resetsAt,
      stage,
    });
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = sanitizeDotsDiagnostic(rawMessage || "OpenAI Dots request failed", secrets);
  return makeHarnessError("unavailable", message, { retryable: true, stage });
}

function mapDotsErrorCode(code: OpenAiDotsErrorCode): HarnessErrorCode {
  switch (code) {
    case "auth_missing":
    case "auth_api_key":
    case "auth_expired":
    case "auth_unauthorized":
      return "authenticationRequired";
    case "dots_unavailable":
      return "configurationRequired";
    case "rate_limited":
      return "rateLimited";
    case "session_not_found":
      return "sessionNotFound";
    case "protocol":
      return "protocolError";
    case "timeout":
    case "network":
    case "http":
    case "closed":
      return "unavailable";
  }
}
