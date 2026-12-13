import { RequestError } from "@agentclientprotocol/sdk";
import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";

export class DoubaoError extends Error {
  constructor(
    readonly code: HarnessErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

/** Error codes printed by the Doubao CLI as `code: message`. */
const CLI_CODES: Readonly<Record<string, HarnessErrorCode>> = {
  login_required: "authenticationRequired",
  not_found: "sessionNotFound",
  invalid_arguments: "invalidRequest",
  busy: "sessionBusy",
};

/** JSON-RPC codes that `doubao acp serve` derives from the same CLI codes. */
const RPC_CODES: Readonly<Record<number, HarnessErrorCode>> = {
  [-32000]: "authenticationRequired",
  [-32002]: "sessionNotFound",
  [-32602]: "invalidRequest",
  [-32901]: "sessionBusy",
};

export function doubaoCliErrorCode(code: string | undefined): HarnessErrorCode | undefined {
  return code && Object.hasOwn(CLI_CODES, code) ? CLI_CODES[code] : undefined;
}

function message(value: unknown): string {
  const text = sanitizeDiagnosticTail(value instanceof Error ? value.message : "").trim();
  return text || "Doubao operation failed";
}

export function doubaoError(
  error: unknown,
  fallback: HarnessErrorCode = "nativeFailure",
): HarnessError {
  if (error instanceof DoubaoError)
    return { code: error.code, message: message(error), retryable: error.retryable };
  if (error instanceof RequestError) {
    const code = RPC_CODES[error.code] ?? fallback;
    return { code, message: message(error), retryable: code === "sessionBusy" };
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
    return {
      code: error.code as HarnessErrorCode,
      message: message(error),
      retryable: error.retryable === true,
      ...stderrTail,
    };
  }
  return { code: fallback, message: message(error), retryable: false };
}

export function rejected(
  code: HarnessErrorCode,
  text: string,
  retryable = false,
): { ok: false; error: HarnessError } {
  return { ok: false, error: { code, message: text, retryable } };
}
