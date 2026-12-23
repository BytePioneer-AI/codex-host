import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";

export function failure(code: HarnessErrorCode, message: string, retryable = false) {
  return { ok: false, error: { code, message, retryable } } as const;
}

export function bridgeError(cause: unknown): HarnessError {
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  const message =
    cause instanceof Error && cause.message
      ? sanitizeDiagnosticTail(cause.message)
      : "Antigravity Desktop did not return a result.";
  switch (code) {
    case "commandLineTooLong":
      return {
        code: "invalidRequest",
        message:
          "Shorten the message. After escaping, the Windows command line exceeds 32,767 UTF-16 units.",
        retryable: false,
      };
    case "unavailable":
    case "sessionBusy":
      return { code, message, retryable: true };
    case "notInstalled":
    case "authenticationRequired":
    case "configurationRequired":
    case "invalidState":
    case "unsupported":
    case "protocolError":
    case "invalidRequest":
    case "sessionNotFound":
      return { code, message, retryable: false };
    default:
      return { code: "nativeFailure", message, retryable: false };
  }
}
