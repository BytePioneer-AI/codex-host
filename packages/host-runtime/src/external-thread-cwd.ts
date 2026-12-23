import { stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessAdapter, HarnessResult, HarnessSession } from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  desktopProjectPathKey,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";
import {
  mapExternalThreadHarnessError,
  type ExternalThreadRpcError,
} from "@codexhost/protocol-core";

export type ProjectRootsResolver = (projectId: string) => Promise<readonly string[]>;

/** Parse official `project/read` JSON-RPC response into existence + ordered root paths. */
export function parseOfficialProjectReadResponse(
  projectId: string,
  response: unknown,
): { exists: boolean; rootPaths: string[] } {
  const rec =
    typeof response === "object" && response !== null
      ? (response as Record<string, unknown>)
      : undefined;
  const result =
    rec && typeof rec.result === "object" && rec.result !== null
      ? (rec.result as Record<string, unknown>)
      : undefined;
  const project =
    result && typeof result.project === "object" && result.project !== null
      ? (result.project as Record<string, unknown>)
      : undefined;
  if (
    (rec && typeof rec.error === "object" && rec.error !== null) ||
    !project ||
    project.id !== projectId
  ) {
    return { exists: false, rootPaths: [] };
  }
  const rootPaths = Array.isArray(project.roots)
    ? project.roots.flatMap((root) => {
        if (typeof root !== "object" || root === null) return [];
        const rootPath = (root as Record<string, unknown>).path;
        return typeof rootPath === "string" && rootPath.length > 0 ? [rootPath] : [];
      })
    : [];
  return { exists: true, rootPaths };
}

/**
 * Filter and deduplicate project/runtime workspace roots into additional absolute directories
 * beyond `cwd`, using platform-consistent path keys so `cwd` and duplicates are never repeated.
 */
export function additionalDirectoriesForRoots(
  cwd: string,
  roots: readonly string[] | undefined,
): string[] {
  if (!roots || roots.length === 0) return [];
  const seen = new Set<string>();
  if (cwd) seen.add(desktopProjectPathKey(path.resolve(cwd)));
  const extras: string[] = [];
  for (const raw of roots) {
    if (typeof raw !== "string" || !raw.trim() || !path.isAbsolute(raw)) continue;
    const resolved = path.resolve(raw);
    const key = desktopProjectPathKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    extras.push(resolved);
  }
  return extras;
}

/** Build optional `{ additionalDirectories }` spread for adapters that natively support multi-root sessions. */
export function additionalDirectoriesParam(
  adapter: Pick<HarnessAdapter, "supportsAdditionalDirectories">,
  cwd: string,
  rawRequestedRoots: unknown,
  fallbackRoots?: readonly string[],
): { additionalDirectories?: string[] } {
  if (adapter.supportsAdditionalDirectories !== true) return {};
  const requested = Array.isArray(rawRequestedRoots)
    ? rawRequestedRoots.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
    : undefined;
  const dirs = additionalDirectoriesForRoots(
    cwd,
    requested && requested.length > 0 ? requested : fallbackRoots,
  );
  return dirs.length > 0 ? { additionalDirectories: dirs } : {};
}

/** Resolve runtime workspace roots for reopening/resuming an External Thread on a multi-root adapter. */
export async function resolveExternalRuntimeRoots(
  adapter: Pick<HarnessAdapter, "supportsAdditionalDirectories">,
  record: Pick<StoredThreadRecordV1, "projectId">,
  requestedRoots: readonly string[] | undefined,
  resolveProjectRoots: ProjectRootsResolver | undefined,
): Promise<readonly string[] | undefined> {
  if (adapter.supportsAdditionalDirectories !== true) return undefined;
  if (requestedRoots?.length) return requestedRoots;
  if (record.projectId && resolveProjectRoots) {
    return resolveProjectRoots(record.projectId).catch(() => undefined);
  }
  return undefined;
}

/** Build create/resume `adapter.open` inputs with restored selection and multi-root directories. */
export function buildExternalSessionOpeners(options: {
  adapter: HarnessAdapter;
  environment: NodeJS.ProcessEnv;
  runtimeRoots: readonly string[] | undefined;
  restoredSelection?: {
    model?: HarnessModelRef | undefined;
    thinkingOptionId?: HarnessThinkingOptionId | undefined;
    permissionModeId?: HarnessPermissionModeId | undefined;
  };
  threadEnvironment: (
    env: NodeJS.ProcessEnv,
    threadId: StoredThreadRecordV1["hostThreadId"],
  ) => NodeJS.ProcessEnv;
}) {
  const { adapter, environment, runtimeRoots, restoredSelection, threadEnvironment } = options;
  const selectionFields = {
    ...(restoredSelection?.model ? { model: restoredSelection.model } : {}),
    ...(restoredSelection?.thinkingOptionId
      ? { thinkingOptionId: restoredSelection.thinkingOptionId }
      : {}),
    ...(restoredSelection?.permissionModeId
      ? { permissionModeId: restoredSelection.permissionModeId }
      : {}),
  };
  return {
    openCreate: (target: StoredThreadRecordV1) =>
      adapter.open({
        kind: "create",
        cwd: target.cwd,
        ...additionalDirectoriesParam(adapter, target.cwd, runtimeRoots),
        environment: threadEnvironment(environment, target.hostThreadId),
        ...selectionFields,
      }),
    openResume: (target: StoredThreadRecordV1) =>
      adapter.open({
        kind: "resume",
        cwd: target.cwd,
        ...additionalDirectoriesParam(adapter, target.cwd, runtimeRoots),
        environment: threadEnvironment(environment, target.hostThreadId),
        nativeRef: target.nativeSessionRef as NonNullable<StoredThreadRecordV1["nativeSessionRef"]>,
        knownTurnRefs: target.turnMappings.map(({ nativeTurnRef }) => nativeTurnRef),
        ...selectionFields,
      }),
  };
}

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
