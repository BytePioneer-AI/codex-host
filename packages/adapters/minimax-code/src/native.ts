import { RequestError } from "@agentclientprotocol/sdk";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import type { HarnessError, HarnessErrorCode, HarnessResult } from "@codexhost/harness-adapter";

export const HARNESS_ID = harnessIdSchema.parse("minimax-code");
export function supportsCliVersion(version: string): boolean {
  const patch = /^0[.]7[.]([1-9][0-9]*)(?:[+][A-Za-z0-9.-]+)?$/u.exec(version)?.[1];
  return patch !== undefined;
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && /^mvs_[0-9a-f]{32}$/u.test(value);
}

export class MiniMaxError extends Error {
  constructor(
    readonly code: HarnessErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function nativeError(error: unknown): HarnessError {
  let code: HarnessErrorCode = "nativeFailure";
  let message = "MiniMax Code reported a native failure";
  if (error instanceof MiniMaxError) ({ code, message } = error);
  else if (error instanceof RequestError) {
    if (error.message.includes("Authentication required")) {
      code = "authenticationRequired";
      message = "Run `mcode login` to authenticate MiniMax Code";
    } else if (error.message.includes("Session already has an active Turn")) {
      code = "sessionBusy";
      message = "MiniMax Code already has an active Turn in this Session";
    } else if (error.code === -32601) {
      code = "unsupported";
      message = "MiniMax Code does not support this operation";
    } else if (error.code === -32602) {
      code = "invalidRequest";
      message = "MiniMax Code rejected the request parameters";
    }
  }
  return { code, message, retryable: code === "unavailable" || code === "sessionBusy" };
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
