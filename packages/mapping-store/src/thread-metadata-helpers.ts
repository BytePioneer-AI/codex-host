import {
  threadRoleSnapshotSchema,
  type HostThreadId,
  type HostTurnId,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

import { MappingStoreError } from "./errors.js";

import {
  THREAD_METADATA_FIELDS,
  type StoredThreadMetadataV1,
  type CreateProvisionalThreadInput,
  type StoredThreadRecordV1,
  type StoredThreadSummaryV1,
  type StoredTurnMappingV1,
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
    runtimeWorkspaceRoots,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
  ];
  return core;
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
    if (patch.projectId === null) delete next.projectId;
    else next.projectId = patch.projectId;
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
export function provisionalWorkspaceMetadata(input: CreateProvisionalThreadInput) {
  return {
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.runtimeWorkspaceRoots?.length
      ? { runtimeWorkspaceRoots: [...input.runtimeWorkspaceRoots] }
      : {}),
    ...(input.projectlessWorkspace ? { projectlessWorkspace: input.projectlessWorkspace } : {}),
  };
}

/** Build the initial provisional Thread record payload prior to schema validation. */
export function buildProvisionalThreadPayload(input: CreateProvisionalThreadInput, now: Date) {
  const timestamp = now.toISOString();
  return {
    formatVersion: 1,
    revision: 1,
    hostThreadId: input.hostThreadId,
    createRequestId: input.createRequestId,
    harnessId: input.harnessId,
    ...(input.importSourceRef ? { importSourceRef: input.importSourceRef } : {}),
    state: "creating",
    cwd: input.cwd,
    title: input.title ?? "",
    archived: false,
    transportModelId: input.transportModelId,
    ephemeral: input.ephemeral,
    historyMode: input.historyMode,
    ...provisionalWorkspaceMetadata(input),
    ...(input.forkSource ? { forkSource: input.forkSource } : {}),
    ...(input.attachedToThreadId ? { attachedToThreadId: input.attachedToThreadId } : {}),
    ...(input.inheritedTurnCount !== undefined
      ? { inheritedTurnCount: input.inheritedTurnCount }
      : {}),
    ...(input.subagent ? { subagent: input.subagent } : {}),
    ...(input.roleSnapshot ? { roleSnapshot: input.roleSnapshot } : {}),
    ...(input.scheduleRef ? { scheduleRef: input.scheduleRef } : {}),
    ...(input.showInSidebar !== undefined ? { showInSidebar: input.showInSidebar } : {}),
    ...(input.pendingInjectedText ? { pendingInjectedText: input.pendingInjectedText } : {}),
    turnMappings: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/** Find a Subagent Thread summary by native IDs within a parent Thread's indexed children. */
export function findSubagentSummaryByNativeId(
  records: ReadonlyMap<string, StoredThreadSummaryV1>,
  childIds: ReadonlySet<string> | undefined,
  nativeSubagentId: string,
  nativeSessionId?: string | null,
): StoredThreadSummaryV1 | null {
  if (!childIds) return null;
  for (const childId of childIds) {
    const candidate = records.get(childId);
    if (!candidate?.subagent || candidate.subagent.nativeSubagentId !== nativeSubagentId) continue;
    if (
      nativeSessionId !== undefined &&
      (candidate.nativeSessionRef?.nativeSessionId ?? null) !== nativeSessionId
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

/** Collect Subagent Thread summaries from one or all parent index buckets. */
export function collectSubagentSummaries(
  records: ReadonlyMap<string, StoredThreadSummaryV1>,
  groups: Iterable<ReadonlySet<string> | undefined>,
): StoredThreadSummaryV1[] {
  const results: StoredThreadSummaryV1[] = [];
  for (const childIds of groups) {
    if (!childIds) continue;
    for (const childId of childIds) {
      const candidate = records.get(childId);
      if (candidate?.subagent) results.push(candidate);
    }
  }
  return results;
}

export function nativeSessionKey(ref: { harnessId: string; nativeSessionId: string }): string {
  return `${ref.harnessId}\u0000${ref.nativeSessionId}`;
}

export function nativeTurnKey(mapping: StoredTurnMappingV1): string {
  const ref = mapping.nativeTurnRef;
  return `${ref.harnessId}\u0000${ref.nativeSessionId}\u0000${ref.nativeTurnKey}`;
}

/** Update an external Thread's Role snapshot and replace any unsent `<codexhost_role>` envelope. */
export function applyExternalThreadRoleUpdate(
  current: StoredThreadRecordV1,
  snapshot: StoredThreadRecordV1["roleSnapshot"] | null,
  pendingRoleText: string | null,
): StoredThreadRecordV1 {
  const existingPending = current.pendingInjectedText ?? [];
  const preservedPending = existingPending.filter(
    (entry) => !entry.trimStart().startsWith("<codexhost_role "),
  );
  const removedCount = existingPending.length - preservedPending.length;
  const nextPending =
    pendingRoleText !== null ? [...preservedPending, pendingRoleText] : preservedPending;
  const next: StoredThreadRecordV1 = { ...current };
  if (removedCount > 0) {
    next.releasedInjectedTexts = (current.releasedInjectedTexts ?? 0) + removedCount;
  }
  if (snapshot !== null && snapshot !== undefined) next.roleSnapshot = snapshot;
  else delete next.roleSnapshot;
  if (nextPending.length > 0) next.pendingInjectedText = nextPending;
  else delete next.pendingInjectedText;
  return next;
}

export interface OfficialRoleOverrideEntry {
  readonly envelope: string;
  readonly fresh: boolean;
}

/** Disk-backed store for unsent mid-thread official Role switch/clear envelopes. */
export class OfficialRoleOverridesStore {
  readonly #entries = new Map<string, OfficialRoleOverrideEntry>();

  constructor(
    readonly directory: string,
    private readonly diagnose?: (message: string) => void,
  ) {}

  #filePath(threadId: string): string {
    return path.join(this.directory, `${encodeURIComponent(threadId)}.json`);
  }

  async load(): Promise<void> {
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let threadId: string;
      try {
        threadId = decodeURIComponent(name.slice(0, -".json".length));
      } catch {
        continue;
      }
      const file = path.join(this.directory, name);
      const raw = await readFile(file, "utf8").catch(() => null);
      if (raw === null) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          typeof (parsed as { envelope?: unknown }).envelope === "string" &&
          typeof (parsed as { fresh?: unknown }).fresh === "boolean"
        ) {
          this.#entries.set(threadId, {
            envelope: (parsed as { envelope: string }).envelope,
            fresh: (parsed as { fresh: boolean }).fresh,
          });
        }
      } catch (error) {
        this.diagnose?.(`${file}: ${String(error)}`);
      }
    }
  }

  get(threadId: string): OfficialRoleOverrideEntry | undefined {
    const entry = this.#entries.get(threadId);
    return entry ? { ...entry } : undefined;
  }

  async save(threadId: string, entry: OfficialRoleOverrideEntry): Promise<void> {
    const file = this.#filePath(threadId);
    const temp = `${file}.${randomUUID()}.tmp`;
    await mkdir(this.directory, { recursive: true });
    let handle: FileHandle | undefined;
    try {
      handle = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.writeFile(
        `${JSON.stringify({ envelope: entry.envelope, fresh: entry.fresh })}\n`,
        "utf8",
      );
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temp, file);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    this.#entries.set(threadId, { envelope: entry.envelope, fresh: entry.fresh });
  }

  async remove(threadId: string): Promise<void> {
    if (!this.#entries.has(threadId)) return;
    await rm(this.#filePath(threadId), { force: true });
    this.#entries.delete(threadId);
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** Read all pending official Role instruction `.txt` files from a directory into `target`. */
export async function loadPendingRoleInstructionsDir(
  directory: string,
  target: Map<string, string>,
): Promise<void> {
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.endsWith(".txt")) continue;
    const text = await readFile(path.join(directory, entry), "utf8").catch(() => null);
    if (text !== null) target.set(entry, text);
  }
}

/** Read all official Role snapshot JSON files from a directory into `target`. */
export async function loadOfficialRoleSnapshotsDir(
  directory: string,
  target: Map<string, ThreadRoleSnapshot>,
  freeze: <T>(value: T) => T,
  diagnose?: (message: string) => void,
): Promise<void> {
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const loaded = await readOfficialRoleSnapshotEntry(directory, entry, diagnose);
    if (loaded) target.set(loaded.threadId, freeze(loaded.snapshot));
  }
}

/** Read and validate one official Role snapshot JSON file from disk. */
export async function readOfficialRoleSnapshotEntry(
  directory: string,
  entry: string,
  diagnose?: (message: string) => void,
): Promise<{ threadId: string; snapshot: ThreadRoleSnapshot } | null> {
  let threadId: string;
  try {
    threadId = decodeURIComponent(entry.slice(0, -".json".length));
  } catch {
    return null;
  }
  const file = path.join(directory, entry);
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  try {
    return { threadId, snapshot: threadRoleSnapshotSchema.parse(JSON.parse(text)) };
  } catch (error) {
    diagnose?.(`${file}: ${String(error)}`);
    return null;
  }
}

/** Atomically create or overwrite an official Thread's Role snapshot file. */
export async function writeOfficialRoleSnapshotFile(
  file: string,
  snapshot: ThreadRoleSnapshot,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${randomUUID()}`;
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
    await handle.writeFile(`${JSON.stringify(snapshot)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw new MappingStoreError("IO_ERROR", "Official role snapshot replacement failed", {
      cause: error,
    });
  }
}

export interface ThreadRecordIndexes {
  readonly createRequests: Map<string, HostThreadId>;
  readonly nativeSessions: Map<string, HostThreadId>;
  readonly subagentsByParent: Map<HostThreadId, Set<HostThreadId>>;
  readonly hostTurns: Map<HostTurnId, HostThreadId>;
  readonly nativeTurns: Map<string, HostTurnId>;
}

export function indexThreadRecord(indexes: ThreadRecordIndexes, record: StoredThreadRecordV1) {
  indexes.createRequests.set(record.createRequestId, record.hostThreadId);
  if (record.nativeSessionRef && !record.subagent) {
    indexes.nativeSessions.set(nativeSessionKey(record.nativeSessionRef), record.hostThreadId);
  }
  if (record.subagent) {
    let children = indexes.subagentsByParent.get(record.subagent.parentHostThreadId);
    if (!children) {
      children = new Set();
      indexes.subagentsByParent.set(record.subagent.parentHostThreadId, children);
    }
    children.add(record.hostThreadId);
  }
  for (const mapping of record.turnMappings) {
    indexes.hostTurns.set(mapping.hostTurnId, record.hostThreadId);
    indexes.nativeTurns.set(nativeTurnKey(mapping), mapping.hostTurnId);
  }
}

export function unindexThreadRecord(indexes: ThreadRecordIndexes, record: StoredThreadRecordV1) {
  if (indexes.createRequests.get(record.createRequestId) === record.hostThreadId) {
    indexes.createRequests.delete(record.createRequestId);
  }
  if (record.nativeSessionRef && !record.subagent) {
    const key = nativeSessionKey(record.nativeSessionRef);
    if (indexes.nativeSessions.get(key) === record.hostThreadId) {
      indexes.nativeSessions.delete(key);
    }
  }
  if (record.subagent) {
    const children = indexes.subagentsByParent.get(record.subagent.parentHostThreadId);
    if (children) {
      children.delete(record.hostThreadId);
      if (children.size === 0) {
        indexes.subagentsByParent.delete(record.subagent.parentHostThreadId);
      }
    }
  }
  for (const mapping of record.turnMappings) {
    if (indexes.hostTurns.get(mapping.hostTurnId) === record.hostThreadId) {
      indexes.hostTurns.delete(mapping.hostTurnId);
    }
    const key = nativeTurnKey(mapping);
    if (indexes.nativeTurns.get(key) === mapping.hostTurnId) {
      indexes.nativeTurns.delete(key);
    }
  }
}
