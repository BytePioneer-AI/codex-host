import { stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessResult, HarnessSession } from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  mapExternalThreadHarnessError,
  type ExternalThreadRpcError,
} from "@codexhost/protocol-core";

export type ProjectRootsResolver = (projectId: string) => Promise<readonly string[]>;

export interface PersistExternalCwdConditions {
  ifCwd: string;
  ifProjectId?: string;
}

export interface ReplacementExternalCwd {
  cwd: string;
  source: "requested" | "project";
}

export async function isExistingDirectory(directory: string): Promise<boolean> {
  if (!directory || !path.isAbsolute(directory)) return false;
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

export function missingExternalThreadCwdError(cwd: string): ExternalThreadRpcError {
  return {
    code: -32602,
    message: `External Thread working directory is unavailable: ${cwd}`,
  };
}

/**
 * Resolve a trusted replacement working directory when a stored External Thread's
 * `cwd` no longer exists on disk (for example after renaming a project folder).
 */
export async function resolveReplacementExternalCwd(options: {
  record: Pick<StoredThreadRecordV1, "cwd" | "projectId">;
  requestedCwd?: string;
  resolveProjectRoots?: ProjectRootsResolver;
  checkDirectory?: (directory: string) => Promise<boolean>;
}): Promise<ReplacementExternalCwd | null> {
  const check = options.checkDirectory ?? isExistingDirectory;
  if (
    options.requestedCwd &&
    options.requestedCwd !== options.record.cwd &&
    (await check(options.requestedCwd))
  ) {
    return { cwd: options.requestedCwd, source: "requested" };
  }
  if (options.record.projectId && options.resolveProjectRoots) {
    let roots: readonly string[];
    try {
      roots = await options.resolveProjectRoots(options.record.projectId);
    } catch {
      return null;
    }
    for (const root of roots) {
      if (root && root !== options.record.cwd && (await check(root))) {
        return { cwd: root, source: "project" };
      }
    }
  }
  return null;
}

export type OpenWithMissingCwdRecoveryResult =
  | { ok: true; session: HarnessSession; record: StoredThreadRecordV1 }
  | { ok: false; error: ExternalThreadRpcError };

/**
 * Open an External Thread Session, trying a trusted replacement directory in memory
 * when the persisted `cwd` no longer exists. The replacement is persisted only after
 * `adapter.open` accepts it and the original cwd/project preconditions still hold,
 * so rejected opens (e.g. pending reservations) or concurrent project deletions never
 * corrupt the stored Thread binding.
 */
export async function openWithMissingCwdRecovery(options: {
  record: StoredThreadRecordV1;
  operation: "create" | "resume";
  open: (record: StoredThreadRecordV1) => Promise<HarnessResult<HarnessSession>>;
  persistCwd: (
    hostThreadId: StoredThreadRecordV1["hostThreadId"],
    cwd: string,
    conditions: PersistExternalCwdConditions,
  ) => Promise<StoredThreadRecordV1>;
  releaseSession: (session: HarnessSession) => Promise<void>;
  requestedCwd?: string;
  resolveProjectRoots?: ProjectRootsResolver;
  checkDirectory?: (directory: string) => Promise<boolean>;
}): Promise<OpenWithMissingCwdRecoveryResult> {
  const check = options.checkDirectory ?? isExistingDirectory;
  const hasReplacementCandidate =
    Boolean(options.requestedCwd && options.requestedCwd !== options.record.cwd) ||
    Boolean(options.record.projectId && options.resolveProjectRoots);

  let replacement: ReplacementExternalCwd | null = null;
  let checkedOriginalMissing = false;
  if (hasReplacementCandidate && !(await check(options.record.cwd))) {
    checkedOriginalMissing = true;
    replacement = await resolveReplacementExternalCwd({
      record: options.record,
      ...(options.requestedCwd ? { requestedCwd: options.requestedCwd } : {}),
      ...(options.resolveProjectRoots ? { resolveProjectRoots: options.resolveProjectRoots } : {}),
      checkDirectory: check,
    });
  }

  const candidateRecord = replacement
    ? { ...options.record, cwd: replacement.cwd }
    : options.record;
  const opened = await options.open(candidateRecord);
  if (opened.ok) {
    if (!replacement) {
      return { ok: true, session: opened.value, record: options.record };
    }
    const conditions: PersistExternalCwdConditions = {
      ifCwd: options.record.cwd,
      ...(replacement.source === "project" && options.record.projectId
        ? { ifProjectId: options.record.projectId }
        : {}),
    };
    let persisted: StoredThreadRecordV1;
    try {
      persisted = await options.persistCwd(
        options.record.hostThreadId,
        replacement.cwd,
        conditions,
      );
    } catch (error) {
      await options.releaseSession(opened.value);
      throw error;
    }
    if (persisted.cwd !== replacement.cwd) {
      await options.releaseSession(opened.value);
      return {
        ok: false,
        error: { code: -32076, message: "External Thread recovery failed; retry the request" },
      };
    }
    return { ok: true, session: opened.value, record: persisted };
  }

  if (!replacement) {
    const missing = checkedOriginalMissing || !(await check(options.record.cwd));
    if (missing) {
      return { ok: false, error: missingExternalThreadCwdError(options.record.cwd) };
    }
  }
  return {
    ok: false,
    error: mapExternalThreadHarnessError(opened.error, options.operation),
  };
}
