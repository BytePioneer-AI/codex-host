import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type OpenSessionInput,
} from "@codexhost/harness-adapter";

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

export function stripRevocationCleanupErrors(
  error: unknown,
  revocationErrors: ReadonlySet<unknown> | undefined,
): unknown[] {
  if (!revocationErrors || revocationErrors.size === 0) return [error];
  if (revocationErrors.has(error)) return [];
  if (error instanceof AggregateError) {
    const remaining = error.errors.flatMap((item) =>
      stripRevocationCleanupErrors(item, revocationErrors),
    );
    if (
      remaining.length === error.errors.length &&
      remaining.every((item, i) => item === error.errors[i])
    ) {
      return [error];
    }
    return remaining;
  }
  return [error];
}

export function throwCleanupFailures(
  results: readonly PromiseSettledResult<unknown>[],
  openingFailures: readonly unknown[],
): void {
  const failures = [
    ...new Set([
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      ...openingFailures,
    ]),
  ];
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      redactModernCredential(
        `DeepSeek Harness cleanup failed: ${failures
          .map((error) => (error instanceof Error ? error.message : "Cleanup failed"))
          .join("; ")}`,
      ),
    );
  }
}

export function validateOpen(input: OpenSessionInput): HarnessError | undefined {
  if (typeof input.cwd !== "string" || input.cwd.trim() === "") {
    return {
      code: "invalidRequest",
      message: "DeepSeek Harness requires cwd",
      retryable: false,
    };
  }
  const kind: unknown = input.kind;
  if (kind !== "create" && kind !== "resume" && kind !== "fork" && kind !== "rollbackLastTurn") {
    return {
      code: "unsupported",
      message: `DeepSeek Harness Modern does not support '${String(kind)}'`,
      retryable: false,
    };
  }
  if (
    input.kind === "create" &&
    input.permissionModeId &&
    input.executionPolicy === "unattended-full-access"
  ) {
    return {
      code: "invalidRequest",
      message: "DeepSeek Harness cannot combine an explicit Permission Mode with delegation",
      retryable: false,
    };
  }
  return undefined;
}

export interface RetainedSessionCleanupFailure {
  readonly error: unknown;
  stopUnconfirmed: boolean;
}

export function retainSessionCleanupFailures(
  retained: RetainedSessionCleanupFailure[],
  errors: readonly unknown[],
  flushFailure: unknown,
  closeStopUnconfirmed: boolean,
): void {
  const add = (error: unknown, stopUnconfirmed: boolean): void => {
    const existing = retained.find((entry) => entry.error === error);
    if (existing) {
      if (!stopUnconfirmed) existing.stopUnconfirmed = false;
      return;
    }
    retained.push({ error, stopUnconfirmed });
  };
  if (flushFailure !== undefined) add(flushFailure, false);
  for (const error of errors) {
    if (flushFailure !== undefined && error === flushFailure) continue;
    add(error, flushFailure !== undefined ? true : closeStopUnconfirmed);
  }
}
