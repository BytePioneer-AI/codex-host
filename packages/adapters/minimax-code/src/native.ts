import { RequestError } from "@agentclientprotocol/sdk";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
  type HarnessResult,
} from "@codexhost/harness-adapter";

export const HARNESS_ID = harnessIdSchema.parse("minimax-code");
export const BYPASS_PERMISSIONS = "bypassPermissions";
const SEMVER_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function supportsCliVersion(version: string): boolean {
  const match = SEMVER_VERSION.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major > 0) return true;
  if (minor > 7) return true;
  return minor === 7 && patch >= 1;
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && /^mvs_[0-9a-f]{32}$/u.test(value);
}

export class MiniMaxError extends Error {
  stderrTail?: string;
  constructor(
    readonly code: HarnessErrorCode,
    message: string,
    stderrTail?: string,
  ) {
    super(message);
    if (stderrTail) this.stderrTail = stderrTail;
  }
}

export function nativeError(error: unknown): HarnessError {
  let code: HarnessErrorCode = "nativeFailure";
  let message = "MiniMax Code reported a native failure";
  if (error instanceof MiniMaxError) ({ code, message } = error);
  else if (error instanceof RequestError) {
    message = sanitizeDiagnosticTail(error.message) || message;
    const data = record(error.data);
    if (
      data?.code === "local_session_busy" ||
      error.message.includes("Session already has an active Turn") ||
      error.message.includes("A prompt is already active for this session")
    ) {
      return {
        code: "sessionBusy",
        message: "MiniMax Code already has an active Turn in this Session",
        retryable: data?.retryable !== false,
      };
    }
    if (error.message.includes("Authentication required")) {
      code = "authenticationRequired";
      message = "Run `mcode login` to authenticate MiniMax Code";
    } else if (error.code === -32601) {
      code = "unsupported";
      message = "MiniMax Code does not support this operation";
    } else if (error.code === -32602) {
      code = "invalidRequest";
      message = "MiniMax Code rejected the request parameters";
    }
  }
  const mapped: HarnessError = {
    code,
    message,
    retryable: code === "unavailable" || code === "sessionBusy",
  };
  if (error instanceof MiniMaxError && error.stderrTail) mapped.stderrTail = error.stderrTail;
  return mapped;
}

export function failure(error: unknown): HarnessResult<never> {
  return { ok: false, error: nativeError(error) };
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function nativeId(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\u0000-\u001f\u007f]/u.test(value);
}
