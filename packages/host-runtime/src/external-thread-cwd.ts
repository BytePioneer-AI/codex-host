import { stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessResult, HarnessSession } from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  mapExternalThreadHarnessError,
  type ExternalThreadRpcError,
} from "@codexhost/protocol-core";

export type ProjectRootsResolver = (projectId: string) => Promise<readonly string[]>;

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
}): Promise<string | null> {
  const check = options.checkDirectory ?? isExistingDirectory;
  if (
    options.requestedCwd &&
    options.requestedCwd !== options.record.cwd &&
    (await check(options.requestedCwd))
  ) {
    return options.requestedCwd;
  }
  if (options.record.projectId && options.resolveProjectRoots) {
    let roots: readonly string[];
    try {
      roots = await options.resolveProjectRoots(options.record.projectId);
    } catch {
      return null;
    }
    for (const root of roots) {
      if (root && root !== options.record.cwd && (await check(root))) return root;
    }
  }
  return null;
}

export type OpenWithMissingCwdRecoveryResult =
  | { ok: true; session: HarnessSession; record: StoredThreadRecordV1 }
  | { ok: false; error: ExternalThreadRpcError };

/**
 * Open an External Thread Session, migrating a missing persisted `cwd` to a
 * trusted replacement directory before `adapter.open` runs so lazy-transport
 * adapters (such as Claude Code) also receive the updated directory on resume.
 */
export async function openWithMissingCwdRecovery(options: {
  record: StoredThreadRecordV1;
  operation: "create" | "resume";
  open: (record: StoredThreadRecordV1) => Promise<HarnessResult<HarnessSession>>;
  persistCwd: (
    hostThreadId: StoredThreadRecordV1["hostThreadId"],
    cwd: string,
  ) => Promise<StoredThreadRecordV1>;
  requestedCwd?: string;
  resolveProjectRoots?: ProjectRootsResolver;
  checkDirectory?: (directory: string) => Promise<boolean>;
}): Promise<OpenWithMissingCwdRecoveryResult> {
  const check = options.checkDirectory ?? isExistingDirectory;
  const hasReplacementCandidate =
    Boolean(options.requestedCwd && options.requestedCwd !== options.record.cwd) ||
    Boolean(options.record.projectId && options.resolveProjectRoots);

  let targetRecord = options.record;
  let checkedOriginalMissing = false;
  if (hasReplacementCandidate && !(await check(options.record.cwd))) {
    checkedOriginalMissing = true;
    const replacement = await resolveReplacementExternalCwd({
      record: options.record,
      ...(options.requestedCwd ? { requestedCwd: options.requestedCwd } : {}),
      ...(options.resolveProjectRoots ? { resolveProjectRoots: options.resolveProjectRoots } : {}),
      checkDirectory: check,
    });
    if (replacement) {
      targetRecord = await options.persistCwd(options.record.hostThreadId, replacement);
    }
  }

  const opened = await options.open(targetRecord);
  if (opened.ok) {
    return { ok: true, session: opened.value, record: targetRecord };
  }
  if (targetRecord === options.record) {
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
