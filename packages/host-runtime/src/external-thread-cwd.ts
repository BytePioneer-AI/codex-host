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
 * Open an External Thread Session, recovering once when the persisted `cwd` no
 * longer exists and a trusted replacement directory is available. On normal opens
 * (or virtual-cwd test fixtures), zero extra filesystem checks are performed.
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
  const initial = await options.open(options.record);
  if (initial.ok) {
    return { ok: true, session: initial.value, record: options.record };
  }
  const check = options.checkDirectory ?? isExistingDirectory;
  if (await check(options.record.cwd)) {
    return {
      ok: false,
      error: mapExternalThreadHarnessError(initial.error, options.operation),
    };
  }
  const replacement = await resolveReplacementExternalCwd({
    record: options.record,
    ...(options.requestedCwd ? { requestedCwd: options.requestedCwd } : {}),
    ...(options.resolveProjectRoots ? { resolveProjectRoots: options.resolveProjectRoots } : {}),
    checkDirectory: check,
  });
  if (!replacement) {
    return { ok: false, error: missingExternalThreadCwdError(options.record.cwd) };
  }
  const updatedRecord = await options.persistCwd(options.record.hostThreadId, replacement);
  const retried = await options.open(updatedRecord);
  if (retried.ok) {
    return { ok: true, session: retried.value, record: updatedRecord };
  }
  return {
    ok: false,
    error: mapExternalThreadHarnessError(retried.error, options.operation),
  };
}
