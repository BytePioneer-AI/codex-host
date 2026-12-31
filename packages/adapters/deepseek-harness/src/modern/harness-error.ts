import { sanitizeDiagnosticTail, type HarnessError } from "@codexhost/harness-adapter";

import { WINDOWS_ROOT_EXITED_PATTERN } from "../executable.js";
import { redactModernCredential } from "./wire.js";

export function sanitizedHarnessError(error: HarnessError): HarnessError {
  return {
    ...error,
    message: redactModernCredential(error.message),
    ...(error.diagnostic
      ? { diagnostic: sanitizeDiagnosticTail(redactModernCredential(error.diagnostic)) }
      : {}),
    ...(error.stderrTail
      ? { stderrTail: sanitizeDiagnosticTail(redactModernCredential(error.stderrTail)) }
      : {}),
  };
}

export function isRootExitedCloseFailure(error: unknown): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 4) return false;
    if (typeof value === "string") return WINDOWS_ROOT_EXITED_PATTERN.test(value);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof AggregateError) {
      return value.errors.some((item) => visit(item, depth + 1));
    }
    if (value instanceof Error && WINDOWS_ROOT_EXITED_PATTERN.test(value.message)) return true;
    const cause = Reflect.get(value, "cause");
    return cause !== undefined && visit(cause, depth + 1);
  };
  return visit(error, 0);
}
