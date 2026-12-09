import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";

const MAX_DIAGNOSTIC_LENGTH = 400;

/**
 * Single-line tail for close diagnostics. It applies the shared
 * `sanitizeDiagnosticTail` redaction rules and truncates; those rules cover common
 * credential shapes, so a newly introduced key spelling may still pass through.
 */
export function compactCloseDiagnostic(value: string): string {
  const sanitized = sanitizeDiagnosticTail(value).replace(/\s+/gu, " ").trim();
  return sanitized.length <= MAX_DIAGNOSTIC_LENGTH
    ? sanitized
    : `${sanitized.slice(0, MAX_DIAGNOSTIC_LENGTH)}...`;
}

function closeFailureDetail(error: unknown): string {
  // The first failure is the one that blocked release; later stages report its fallout. An aggregate
  // may still lead with an empty member, so take the first one that carries a usable reason.
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const detail = closeFailureDetail(inner);
      if (detail) return detail;
    }
    return compactCloseDiagnostic(error.message);
  }
  return compactCloseDiagnostic(error instanceof Error ? error.message : String(error));
}

/**
 * Keeps the summary prefix Host diagnostics match on, and appends the concrete reason so a
 * failed release reports what actually blocked it.
 */
export function withCloseFailureDetail(summary: string, failures: readonly unknown[]): string {
  for (const failure of failures) {
    const detail = closeFailureDetail(failure);
    if (detail) return `${summary}: ${detail}`;
  }
  return summary;
}
