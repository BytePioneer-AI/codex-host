import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessError } from "@codexhost/harness-adapter";
import { nativeStepCreatedAtMs } from "./native-request-timing.js";
import { decodeNativeUserInputText } from "./native-replay.js";

export const ANTIGRAVITY_STEER_CONFIRMATION_TIMEOUT_MS = 15_000;
const STEER_POLL_INTERVALS_MS = [25, 50, 100, 150, 250, 400, 500] as const;

export function nativeConversationDbPath(id: string, home = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
}

/** Read the current highest step index before dispatching a steer, or null if unreadable. */
export async function readNativeMaxStepIndex(dbPath: string): Promise<number | null> {
  try {
    return await withReadSnapshot(dbPath, (db) => {
      const row = db.prepare("SELECT MAX(idx) AS maxIdx FROM steps").get() as
        { maxIdx?: unknown } | undefined;
      return row?.maxIdx === null || row?.maxIdx === undefined ? -1 : Number(row.maxIdx);
    });
  } catch {
    return null;
  }
}

/**
 * Poll fresh read-only SQLite snapshots with progressive backoff until a newly appended
 * `step_type = 14` (`USER_INPUT`) step after `afterIdx` matches `expectedText`, or until
 * `signal` aborts / `timeoutMs` expires.
 */
export async function observeNativeSteerInput(
  dbPath: string,
  afterIdx: number,
  expectedText: string,
  signal: AbortSignal,
  options?: {
    timeoutMs?: number;
    pollIntervalsMs?: readonly number[];
  },
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? ANTIGRAVITY_STEER_CONFIRMATION_TIMEOUT_MS;
  const intervals = options?.pollIntervalsMs ?? STEER_POLL_INTERVALS_MS;
  const deadline = performance.now() + Math.max(0, timeoutMs);
  let attempt = 0;

  while (!signal.aborted) {
    try {
      const matched = await withReadSnapshot(dbPath, (db) => {
        const rows = db
          .prepare(
            "SELECT idx, step_payload FROM steps WHERE idx > ? AND step_type = 14 ORDER BY idx",
          )
          .all(afterIdx) as Array<{ idx?: unknown; step_payload?: unknown }>;
        for (const row of rows) {
          const decoded = decodeNativeUserInputText(row.step_payload);
          if (decoded !== null && decoded === expectedText) {
            return true;
          }
        }
        return false;
      });
      if (matched) return true;
    } catch (error) {
      if (!sqliteErrorInfo(error).transient) return false;
    }

    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0 || signal.aborted) break;
    const stepDelayMs = intervals[Math.min(attempt, intervals.length - 1)] ?? 500;
    attempt += 1;
    await delay(Math.min(stepDelayMs, Math.ceil(remainingMs)), undefined, { signal }).catch(
      () => undefined,
    );
  }
  return false;
}

/** Read native user-input boundaries without creating or repairing a missing store. */
export async function readNativeTurnCount(dbPath: string): Promise<number> {
  return withReadSnapshot(dbPath, countInputs);
}

function countInputs(db: DatabaseSync): number {
  return Number(db.prepare("SELECT count(*) AS n FROM steps WHERE step_type = 14").get()?.n ?? 0);
}

function latestInputCreatedAtMs(db: DatabaseSync): number | undefined {
  const columns = db.prepare("PRAGMA table_info(steps)").all() as { name?: unknown }[];
  if (!columns.some((column) => column.name === "metadata")) return undefined;
  const row = db
    .prepare("SELECT metadata FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1")
    .get();
  return nativeStepCreatedAtMs(row?.metadata);
}

type ReadSnapshotStage = "access" | "open" | "begin" | "query";

async function withReadSnapshot<T>(
  dbPath: string,
  read: (db: DatabaseSync) => T,
  onStage?: (stage: ReadSnapshotStage) => void,
): Promise<T> {
  onStage?.("access");
  await access(dbPath);
  onStage?.("open");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    onStage?.("begin");
    db.exec("BEGIN");
    onStage?.("query");
    return read(db);
  } finally {
    db.close();
  }
}

const COMMIT_BUDGET_MS = 500;
const COMMIT_RECHECK_MS = [0, 25, 75, 175, 325, COMMIT_BUDGET_MS];
const CLOCK_SKEW_TOLERANCE_MS = 50;
// SQLITE_BUSY (5), SQLITE_LOCKED (6), SQLITE_IOERR (10), SQLITE_CANTOPEN (14),
// SQLITE_PROTOCOL (15), SQLITE_SCHEMA (17) can occur transiently on a live WAL store.
const TRANSIENT_SQLITE_PRIMARY_CODES = new Set([5, 6, 10, 14, 15, 17]);
const TRANSIENT_FS_ERROR_CODES = new Set(["ENOENT", "EBUSY", "EAGAIN", "EPERM", "EACCES"]);

export interface NativeTurnBoundaryDiagnostic {
  reason:
    | "aborted"
    | "nonTransientReadError"
    | "transientReadErrorExhausted"
    | "countNotReached"
    | "timestampMismatch"
    | "countMismatchWithoutMetadata";
  stage: ReadSnapshotStage | "evaluate" | "wait";
  attempts: number;
  elapsedMs: number;
  retry: boolean;
  before: number | null;
  expectedInputs: number;
  observedCount?: number;
  minCount?: number;
  createdAtDeltaFromSubmittedMs?: number;
  createdAtDeltaFromCompletedMs?: number;
  errorCode?: string;
  sqliteErrcode?: number;
  sqlitePrimaryErrcode?: number;
}

function sqliteErrorInfo(error: unknown): {
  errorCode?: string;
  sqliteErrcode?: number;
  sqlitePrimaryErrcode?: number;
  transient: boolean;
} {
  const err = error as { code?: unknown; errcode?: unknown } | undefined;
  const errorCode = typeof err?.code === "string" ? err.code : undefined;
  const sqliteErrcode = typeof err?.errcode === "number" ? err.errcode : undefined;
  const sqlitePrimaryErrcode =
    errorCode === "ERR_SQLITE_ERROR" && sqliteErrcode !== undefined
      ? sqliteErrcode & 0xff
      : undefined;
  const transient =
    (sqlitePrimaryErrcode !== undefined &&
      TRANSIENT_SQLITE_PRIMARY_CODES.has(sqlitePrimaryErrcode)) ||
    (errorCode !== undefined && TRANSIENT_FS_ERROR_CODES.has(errorCode));
  return {
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(sqliteErrcode !== undefined ? { sqliteErrcode } : {}),
    ...(sqlitePrimaryErrcode !== undefined ? { sqlitePrimaryErrcode } : {}),
    transient,
  };
}

function emitBoundaryDiagnostic(
  diagnostic: NativeTurnBoundaryDiagnostic,
  onDiagnostic?: (entry: NativeTurnBoundaryDiagnostic) => void,
): void {
  if (onDiagnostic) {
    onDiagnostic(diagnostic);
    return;
  }
  if (diagnostic.reason === "aborted") return;
  try {
    process.stderr.write(`[antigravity-turn-boundary] ${JSON.stringify(diagnostic)}\n`);
  } catch {
    // Diagnostic emission must never affect Turn settlement.
  }
}

/** Check fresh WAL snapshots until the current prompt's boundary is visible. */
export async function observeNativeTurnCount(
  dbPath: string,
  before: number | null,
  submittedAtMs: number,
  completedAtMs: number,
  retry: boolean,
  signal: AbortSignal,
  options?: {
    expectedInputs?: number;
    latestSubmittedAtMs?: number;
    previousCompletedAtMs?: number;
    onDiagnostic?: (diagnostic: NativeTurnBoundaryDiagnostic) => void;
  },
): Promise<number | null> {
  const expectedInputs = Math.max(1, options?.expectedInputs ?? 1);
  const latestSubmittedAtMs = options?.latestSubmittedAtMs ?? submittedAtMs;
  const previousCompletedAtMs = options?.previousCompletedAtMs;
  const priorFloor =
    previousCompletedAtMs !== undefined ? previousCompletedAtMs + 1 : Number.NEGATIVE_INFINITY;
  const started = performance.now();
  let attempts = 0;
  let lastStage: NativeTurnBoundaryDiagnostic["stage"] = "wait";
  let lastReason: NativeTurnBoundaryDiagnostic["reason"] = "countNotReached";
  let lastObservedCount: number | undefined;
  let lastMinCount: number | undefined;
  let lastDeltaFromSubmittedMs: number | undefined;
  let lastDeltaFromCompletedMs: number | undefined;
  let lastErrorCode: string | undefined;
  let lastSqliteErrcode: number | undefined;
  let lastSqlitePrimaryErrcode: number | undefined;

  for (const at of retry ? COMMIT_RECHECK_MS : [0]) {
    if (at > 0) {
      lastStage = "wait";
      const elapsed = performance.now() - started;
      if (elapsed >= COMMIT_BUDGET_MS && at < COMMIT_BUDGET_MS) continue;
      if (elapsed < at)
        await delay(Math.ceil(at - elapsed), undefined, { signal }).catch(() => undefined);
      if (signal.aborted) {
        lastReason = "aborted";
        break;
      }
    }
    attempts += 1;
    try {
      const confirmed = await withReadSnapshot(
        dbPath,
        (db) => {
          const count = countInputs(db);
          const minCount = retry && before !== null ? before + expectedInputs : (before ?? 0) + 1;
          lastObservedCount = count;
          lastMinCount = minCount;
          lastErrorCode = undefined;
          lastSqliteErrcode = undefined;
          lastSqlitePrimaryErrcode = undefined;
          if (count < minCount) {
            lastStage = "evaluate";
            lastReason = "countNotReached";
            return null;
          }
          // Commit time and prompt text cannot distinguish an earlier late write.
          // Use the native input's creation time, not any reply or tool output.
          const createdAtMs = latestInputCreatedAtMs(db);
          if (createdAtMs !== undefined) {
            const isSteer = retry && latestSubmittedAtMs > submittedAtMs;
            const referenceSubmittedAtMs = isSteer ? latestSubmittedAtMs : submittedAtMs;
            const lowerBound = isSteer
              ? before !== null
                ? Math.max(
                    latestSubmittedAtMs - CLOCK_SKEW_TOLERANCE_MS,
                    submittedAtMs - CLOCK_SKEW_TOLERANCE_MS,
                    priorFloor,
                  )
                : Math.max(
                    latestSubmittedAtMs - CLOCK_SKEW_TOLERANCE_MS,
                    latestSubmittedAtMs - submittedAtMs > CLOCK_SKEW_TOLERANCE_MS
                      ? submittedAtMs + 1
                      : submittedAtMs,
                    priorFloor,
                  )
              : Math.max(submittedAtMs - CLOCK_SKEW_TOLERANCE_MS, priorFloor);
            const upperBound = Math.max(completedAtMs, Date.now()) + CLOCK_SKEW_TOLERANCE_MS;
            if (createdAtMs >= lowerBound && createdAtMs <= upperBound) return count;
            lastStage = "evaluate";
            lastReason = "timestampMismatch";
            lastDeltaFromSubmittedMs = createdAtMs - referenceSubmittedAtMs;
            lastDeltaFromCompletedMs = createdAtMs - completedAtMs;
            return null;
          }
          if (before !== null && count <= before + expectedInputs) return count;
          lastStage = "evaluate";
          lastReason = "countMismatchWithoutMetadata";
          return null;
        },
        (stage) => {
          lastStage = stage;
        },
      );
      if (confirmed !== null) return confirmed;
    } catch (error) {
      const info = sqliteErrorInfo(error);
      lastErrorCode = info.errorCode;
      lastSqliteErrcode = info.sqliteErrcode;
      lastSqlitePrimaryErrcode = info.sqlitePrimaryErrcode;
      if (!info.transient) {
        lastReason = "nonTransientReadError";
        break;
      }
      lastReason = "transientReadErrorExhausted";
    }
  }

  emitBoundaryDiagnostic(
    {
      reason: signal.aborted ? "aborted" : lastReason,
      stage: lastStage,
      attempts,
      elapsedMs: Math.round(performance.now() - started),
      retry,
      before,
      expectedInputs,
      ...(lastObservedCount !== undefined ? { observedCount: lastObservedCount } : {}),
      ...(lastMinCount !== undefined ? { minCount: lastMinCount } : {}),
      ...(lastDeltaFromSubmittedMs !== undefined
        ? { createdAtDeltaFromSubmittedMs: lastDeltaFromSubmittedMs }
        : {}),
      ...(lastDeltaFromCompletedMs !== undefined
        ? { createdAtDeltaFromCompletedMs: lastDeltaFromCompletedMs }
        : {}),
      ...(lastErrorCode !== undefined ? { errorCode: lastErrorCode } : {}),
      ...(lastSqliteErrcode !== undefined ? { sqliteErrcode: lastSqliteErrcode } : {}),
      ...(lastSqlitePrimaryErrcode !== undefined
        ? { sqlitePrimaryErrcode: lastSqlitePrimaryErrcode }
        : {}),
    },
    options?.onDiagnostic,
  );
  return null;
}

export function nativeHistoryError(error: unknown): HarnessError {
  const sqlite = error as { code?: string; errcode?: number } | undefined;
  if (sqlite?.code === "ERR_SQLITE_ERROR" && sqlite.errcode !== undefined) {
    const primary = sqlite.errcode & 0xff;
    if (primary === 5 || primary === 6)
      // SQLITE_BUSY / SQLITE_LOCKED, including extended codes
      return {
        code: "sessionBusy",
        message: "Antigravity native history database is locked; retry shortly",
        retryable: true,
      };
  }
  const missing = sqlite?.code === "ENOENT";
  return {
    code: missing ? "sessionNotFound" : "nativeFailure",
    message: missing
      ? "Antigravity native conversation database was not found"
      : "Cannot read or derive Antigravity native history",
    retryable: false,
  };
}
