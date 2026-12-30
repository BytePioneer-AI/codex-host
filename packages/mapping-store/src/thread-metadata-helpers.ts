import path from "node:path";

import {
  THREAD_METADATA_FIELDS,
  type StoredThreadMetadataV1,
  type CreateProvisionalThreadInput,
  type StoredThreadRecordV1,
  type StoredThreadSummaryV1,
  type StoredUsageSnapshotV1,
  type ThreadMetadataPatch,
} from "./records.js";
import { withoutUrlCredentials } from "./url-credentials.js";

export function sameUsageSnapshotPayload(
  left: StoredUsageSnapshotV1 | undefined,
  right: StoredUsageSnapshotV1 | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    JSON.stringify(left.nativeSessionRef) === JSON.stringify(right.nativeSessionRef) &&
    left.lastHostTurnId === right.lastHostTurnId &&
    left.turnCount === right.turnCount &&
    JSON.stringify(left.values) === JSON.stringify(right.values)
  );
}

export function isUsageSnapshotConsistent(record: StoredThreadRecordV1): boolean {
  const saved = record.usageSnapshot;
  if (!saved) return true;
  if (
    record.state !== "ready" ||
    !record.nativeSessionRef ||
    JSON.stringify(saved.nativeSessionRef) !== JSON.stringify(record.nativeSessionRef)
  ) {
    return false;
  }
  if (saved.turnCount !== undefined && record.turnMappings.length < saved.turnCount) {
    return false;
  }
  if (
    saved.lastHostTurnId !== undefined &&
    !record.turnMappings.some((mapping) => mapping.hostTurnId === saved.lastHostTurnId)
  ) {
    return false;
  }
  return true;
}

/** The Desktop metadata file content for a record, or null when it carries none. */
export function threadMetadataOf(
  record: Pick<StoredThreadSummaryV1, (typeof THREAD_METADATA_FIELDS)[number] | "hostThreadId">,
): StoredThreadMetadataV1 | null {
  const fields = Object.fromEntries(
    THREAD_METADATA_FIELDS.filter((name) => record[name] !== undefined).map((name) => [
      name,
      record[name],
    ]),
  );
  if (Object.keys(fields).length === 0) return null;
  return { formatVersion: 1, hostThreadId: record.hostThreadId, ...fields };
}

/** The record as written to the Thread file, which older releases must still accept. */
export function withoutThreadMetadata(record: StoredThreadRecordV1): StoredThreadRecordV1 {
  const {
    usageMeasurements,
    usageSnapshot,
    turnTimes,
    preview,
    projectId,
    scopedProjectIds,
    runtimeWorkspaceRoots,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
    ...core
  } = record;
  void [
    usageMeasurements,
    usageSnapshot,
    turnTimes,
    preview,
    projectId,
    scopedProjectIds,
    runtimeWorkspaceRoots,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
  ];
  return core;
}

/** Resolve the effective `projectId` for the active Codex scope without mutating persisted state. */
export function effectiveThreadProjectId(
  record: Pick<StoredThreadSummaryV1, "projectId" | "scopedProjectIds">,
  projectScopeKey?: string,
): string | undefined {
  if (!projectScopeKey) return record.projectId;
  return record.scopedProjectIds?.[projectScopeKey];
}

/** Return a view whose `projectId` reflects `projectScopeKey` while stripping internal `scopedProjectIds`. */
export function projectThreadForScope<
  T extends Pick<StoredThreadSummaryV1, "projectId" | "scopedProjectIds">,
>(record: T, projectScopeKey?: string): T {
  const hasScoped = record.scopedProjectIds !== undefined;
  if (!projectScopeKey) {
    if (!hasScoped) return record;
    const { scopedProjectIds: _scoped, ...rest } = record;
    return rest as T;
  }
  const scopedProjectId = record.scopedProjectIds?.[projectScopeKey];
  if (!hasScoped && scopedProjectId === record.projectId) return record;
  const { scopedProjectIds: _scoped, ...rest } = record;
  const projected = rest as T;
  if (scopedProjectId === undefined) delete projected.projectId;
  else projected.projectId = scopedProjectId;
  return projected;
}

export function withThreadMetadata(
  record: StoredThreadRecordV1,
  metadata: StoredThreadMetadataV1,
): StoredThreadRecordV1 {
  const core = withoutThreadMetadata(record);
  for (const name of THREAD_METADATA_FIELDS) {
    if (metadata[name] !== undefined) Object.assign(core, { [name]: metadata[name] });
  }
  return core;
}

export function applyThreadMetadataPatch(
  current: StoredThreadRecordV1,
  patch: ThreadMetadataPatch,
  projectScopeKey?: string,
): StoredThreadRecordV1 {
  const next = { ...current };
  if (patch.cwd !== undefined) {
    if (!patch.cwd || !path.isAbsolute(patch.cwd)) {
      throw new Error("External Thread cwd must be an absolute path");
    }
    next.cwd = patch.cwd;
  }
  if (patch.preview !== undefined) {
    if (patch.preview === null) delete next.preview;
    else next.preview = patch.preview;
  }
  if (patch.projectId !== undefined) {
    if (projectScopeKey) {
      const nextScoped = { ...(current.scopedProjectIds ?? {}) };
      if (patch.projectId === null) delete nextScoped[projectScopeKey];
      else nextScoped[projectScopeKey] = patch.projectId;
      if (Object.keys(nextScoped).length === 0) delete next.scopedProjectIds;
      else next.scopedProjectIds = nextScoped;
    } else if (patch.projectId === null) {
      delete next.projectId;
    } else {
      next.projectId = patch.projectId;
    }
  }
  if (patch.runtimeWorkspaceRoots !== undefined) {
    if (patch.runtimeWorkspaceRoots === null || patch.runtimeWorkspaceRoots.length === 0) {
      delete next.runtimeWorkspaceRoots;
    } else {
      next.runtimeWorkspaceRoots = [...patch.runtimeWorkspaceRoots];
    }
  }
  if (patch.projectlessWorkspace !== undefined) {
    if (patch.projectlessWorkspace === null) delete next.projectlessWorkspace;
    else next.projectlessWorkspace = patch.projectlessWorkspace;
  }
  if (patch.daybreakEnabled !== undefined) next.daybreakEnabled = patch.daybreakEnabled;
  if (patch.gitInfo !== undefined) {
    const gitInfo: NonNullable<StoredThreadRecordV1["gitInfo"]> = {};
    for (const name of ["branch", "originUrl", "sha"] as const) {
      const value =
        patch.gitInfo[name] === undefined ? current.gitInfo?.[name] : patch.gitInfo[name];
      if (value) gitInfo[name] = name === "originUrl" ? withoutUrlCredentials(value) : value;
    }
    if (Object.keys(gitInfo).length === 0) delete next.gitInfo;
    else next.gitInfo = gitInfo;
  }
  return next;
}

/** Workspace ownership metadata for newly created Threads. */
export function provisionalWorkspaceMetadata(
  input: CreateProvisionalThreadInput,
  projectScopeKey?: string,
) {
  return {
    ...(input.projectId === undefined
      ? {}
      : projectScopeKey
        ? { scopedProjectIds: { [projectScopeKey]: input.projectId } }
        : { projectId: input.projectId }),
    ...(input.runtimeWorkspaceRoots?.length
      ? { runtimeWorkspaceRoots: [...input.runtimeWorkspaceRoots] }
      : {}),
    ...(input.projectlessWorkspace ? { projectlessWorkspace: input.projectlessWorkspace } : {}),
  };
}
