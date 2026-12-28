import { RequestError } from "@agentclientprotocol/sdk";
import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";

export class CommandCodeError extends Error {
  stderrTail?: string;

  constructor(
    readonly code: HarnessErrorCode,
    message: string,
    readonly retryable = false,
    stderrTail?: string,
  ) {
    super(message);
    if (stderrTail) this.stderrTail = stderrTail;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function messageOf(error: unknown): string {
  return sanitizeDiagnosticTail(error instanceof Error ? error.message : "").trim();
}

export function commandCodeError(
  error: unknown,
  fallback: HarnessErrorCode = "nativeFailure",
): HarnessError {
  if (error instanceof CommandCodeError) {
    return {
      code: error.code,
      message: messageOf(error) || "Command Code operation failed",
      retryable: error.retryable,
      ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}),
    };
  }
  if (error instanceof RequestError) {
    const message = messageOf(error) || "Command Code operation failed";
    const data = record(error.data);
    const status = typeof data?.status === "number" ? data.status : undefined;
    let code: HarnessErrorCode = fallback;
    let retryable = false;
    if (
      error.code === -32000 ||
      /not authenticated|authentication required|unauthorized|invalid api key/iu.test(message) ||
      status === 401
    ) {
      code = "authenticationRequired";
    } else if (/unknown session|session not found/iu.test(message)) {
      code = "sessionNotFound";
    } else if (
      /prompt is already running|session is busy|active turn|session busy/iu.test(message)
    ) {
      code = "sessionBusy";
      retryable = true;
    } else if (
      /insufficient credits|out of credits|premium credits|quota|usage limit|model not in plan|upgrade your plan/iu.test(
        message,
      ) ||
      status === 402
    ) {
      code = "quotaExhausted";
    } else if (error.code === -32601 || /method not found|not supported/iu.test(message)) {
      code = "unsupported";
    } else if (
      error.code === -32602 ||
      /invalid params|unknown mode|unknown model|unknown effort|unknown config option/iu.test(
        message,
      )
    ) {
      code = "invalidRequest";
    } else if (status === 429 || /rate.?limit|too many requests/iu.test(message)) {
      code = "rateLimited";
      retryable = true;
    } else if (status !== undefined && status >= 500) {
      code = "unavailable";
      retryable = true;
    } else if (/timed out|timeout/iu.test(message)) {
      code = "unavailable";
      retryable = true;
    }
    return { code, message, retryable };
  }
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    "retryable" in error
  ) {
    const stderrTail =
      "stderrTail" in error && typeof error.stderrTail === "string" && error.stderrTail
        ? { stderrTail: error.stderrTail }
        : {};
    const code = error.code as HarnessErrorCode;
    return {
      code,
      message: messageOf(error) || "Command Code operation failed",
      retryable: error.retryable === true,
      ...stderrTail,
    };
  }
  return {
    code: fallback,
    message: messageOf(error) || "Command Code operation failed",
    retryable: false,
  };
}

export function rejected(
  code: HarnessErrorCode,
  message: string,
  retryable = false,
): { ok: false; error: HarnessError } {
  return { ok: false, error: { code, message, retryable } };
}
