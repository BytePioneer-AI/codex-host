import {
  persistedThreadUsageValuesSchema,
  usageMeasurementsSchema,
  mergeUsageOutputTimings,
  threadRoleSnapshotSchema,
  type PersistedThreadUsageValues,
  type ThreadRoleSnapshot,
  type UsageMeasurementsSnapshot,
} from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

import {
  hostTurnIdSchema,
  type GroupMessage,
  type GroupRoom,
  type HarnessId,
  type HostThreadId,
  type HostTurnId,
  type NativeSessionRef,
  type ThreadHandoffMetadata,
} from "@codexhost/shared-contracts";

import {
  hasDisplacedAntigravityTurn,
  planAntigravityTurnRepair,
  type SnapshotTurnIdentity,
} from "./antigravity-turn-repair.js";
import { GroupRooms, type ReadGroupMessagesOptions } from "./group-rooms.js";
import {
  MAX_PENDING_INJECTED_TEXTS,
  THREAD_METADATA_FIELDS,
  storedDelegationRecordV1Schema,
  storedThreadMetadataV1Schema,
  storedThreadRecordV1Schema,
  storedTurnTimingV1Schema,
  type CommitReadyThreadInput,
  type CreateDelegationInput,
  type CreateProvisionalThreadInput,
  type DelegationStatus,
  type FindRecentDelegationInput,
  type InjectedTurnPrefix,
  type RebindSubagentSessionInput,
  type ReplaceReadySessionAfterLastTurnInput,
  type ReplaceReadySessionInput,
  type StoredDelegationRecordV1,
  type StoredThreadMetadataV1,
  type StoredThreadRecordV1,
  type StoredThreadSummaryV1,
  type StoredTurnMappingV1,
  type StoredTurnTimingV1,
  type StoredUsageSnapshotV1,
  type ThreadMetadataPatch,
} from "./records.js";
import {
  isThreadTreePlacementParseError,
  readThreadTreePlacementsFile,
  writeThreadTreePlacementsFile,
  type StoredThreadTreePlacementV1,
} from "./thread-tree-placements.js";
import {
  parseSectionDefinitions,
  readSectionDefinitionsFile,
  writeSectionDefinitionsFile,
  type SectionDefinitionPatch,
} from "./section-definitions.js";
import {
  readSectionPlacementsFile,
  writeSectionPlacementsFile,
  type StoredSectionPlacementV1,
  type StoredThreadSection,
} from "./section-placements.js";
import {
  readThreadHandoffsFile,
  writeThreadHandoffsFile,
  type StoredThreadHandoffV1,
} from "./thread-handoffs.js";
import {
  readSupersededSessionsFile,
  writeSupersededSessionsFile,
  type StoredSupersededSessionV1,
} from "./superseded-sessions.js";
import { readStartupBatches } from "./startup-reads.js";
import {
  createLockFile,
  currentLockIdentity,
  lockOwnerIsLive,
  removeStaleLock,
  type LockRecord,
} from "./lock-file.js";

export type MappingStoreErrorCode =
  | "STORE_LOCKED"
  | "STORE_NOT_INITIALIZED"
  | "THREAD_NOT_FOUND"
  | "DELEGATION_NOT_FOUND"
  | "DUPLICATE_THREAD_ID"
  | "DUPLICATE_DELEGATION_ID"
  | "DUPLICATE_CREATE_REQUEST"
  | "DUPLICATE_NATIVE_SESSION"
  | "MAPPING_CONFLICT"
  | "INVALID_RECORD"
  | "IO_ERROR";

export class MappingStoreError extends Error {
  constructor(
    readonly code: MappingStoreErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MappingStoreError";
  }
}

export interface MappingStoreOptions {
  directory: string;
  instanceId?: string;
  now?: () => Date;
  beforeReplace?: (record: StoredThreadRecordV1) => Promise<void> | void;
  diagnose?: (message: string) => void;
}

export interface UpsertTurnMappingsMetadataBatch {
  readonly turnTimes?: Readonly<Record<HostTurnId, StoredTurnTimingV1>>;
  readonly usageMeasurements?: {
    readonly expectedNativeSessionRef: NativeSessionRef;
    readonly values: UsageMeasurementsSnapshot;
  };
  readonly usageSnapshot?: {
    readonly expectedNativeSessionRef: NativeSessionRef;
    readonly values: PersistedThreadUsageValues | null;
  };
  readonly metadataPatch?: Omit<ThreadMetadataPatch, "cwd">;
  readonly onMetadataError?: (error: unknown) => void;
}

interface GlobalIndexReservation {
  readonly createRequestId: string | null;
  readonly nativeSessionKey: string | null;
  readonly hostTurnIds: HostTurnId[];
  readonly nativeTurnKeys: string[];
}

const MAX_CACHED_TURN_MAPPING_THREADS = 128;

function cloneRecord<T>(record: T): T {
  return structuredClone(record);
}

/** Freeze stored summary/delegation records once so read-only catalog listings avoid cloning. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      deepFreeze(value[index]);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function toThreadSummary(record: StoredThreadRecordV1): StoredThreadSummaryV1 {
  const { turnMappings: _turnMappings, ...summary } = record;
  return deepFreeze(summary);
}

function hydrateRecord(
  summary: StoredThreadSummaryV1,
  turnMappings: StoredTurnMappingV1[],
): StoredThreadRecordV1 {
  const { createdAt, updatedAt, ...rest } = summary;
  return { ...rest, turnMappings, createdAt, updatedAt } as StoredThreadRecordV1;
}

function isAbandonedProvisionalThread(
  record: StoredThreadRecordV1,
  activeGroupThreadIds?: ReadonlySet<HostThreadId>,
): boolean {
  return (
    record.state === "creating" &&
    !record.nativeSessionRef &&
    !record.importSourceRef &&
    (record.pendingInjectedText?.length ?? 0) === 0 &&
    !activeGroupThreadIds?.has(record.hostThreadId)
  );
}

function nativeSessionKey(ref: { harnessId: string; nativeSessionId: string }): string {
  return `${ref.harnessId}\u0000${ref.nativeSessionId}`;
}

function nativeTurnKey(mapping: StoredTurnMappingV1): string {
  const ref = mapping.nativeTurnRef;
  return `${ref.harnessId}\u0000${ref.nativeSessionId}\u0000${ref.nativeTurnKey}`;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The same Turns in the same order; what the Harness records about each may differ. */
function sameTurns(left: StoredTurnMappingV1[], right: StoredTurnMappingV1[]): boolean {
  return (
    left.length === right.length &&
    left.every((mapping, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        mapping.hostTurnId === other.hostTurnId &&
        sameJson(mapping.nativeTurnRef, other.nativeTurnRef)
      );
    })
  );
}

function failuresBeforeRollback(
  record: StoredThreadRecordV1,
  retained: StoredTurnMappingV1[],
): StoredThreadRecordV1["failedTurns"] {
  if (!record.failedTurns) return;
  const undone = new Set(
    record.turnMappings.slice(retained.length).map(({ hostTurnId }) => hostTurnId),
  );
  const kept = record.failedTurns
    .filter(
      ({ hostTurnId, afterTurnId }) =>
        !undone.has(hostTurnId) && (afterTurnId === undefined || !undone.has(afterTurnId)),
    )
    .map((failure) => ({
      ...failure,
      nativeTurnRef: retained.find(({ hostTurnId }) => hostTurnId === failure.hostTurnId)
        ?.nativeTurnRef,
    }));
  return kept.length ? kept : undefined;
}

function retainedTurnTimes(
  turnTimes: StoredThreadRecordV1["turnTimes"],
  retained: readonly StoredTurnMappingV1[],
): StoredThreadRecordV1["turnTimes"] {
  if (!turnTimes) return undefined;
  const keepIds = new Set<string>(retained.map((mapping) => mapping.hostTurnId));
  const kept = Object.fromEntries(
    Object.entries(turnTimes).filter(([turnId]) => keepIds.has(turnId)),
  ) as Record<HostTurnId, StoredTurnTimingV1>;
  return Object.keys(kept).length ? kept : undefined;
}

/** Records must not persist credentials, such as a token embedded in a Git remote URL. */
function withoutUrlCredentials(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return withoutUnparsedUrlCredentials(value);
  }
  // `user:token@host:path` parses as an opaque `user:` URL with no host; treat it as unparsed.
  if (!url.host) return withoutUnparsedUrlCredentials(value);
  // An ssh user name (usually `git`) identifies the account, not a secret.
  const keepUser = url.protocol === "ssh:" || url.protocol === "git+ssh:";
  if (!url.password && (keepUser || !url.username)) return value;
  url.password = "";
  if (!keepUser) url.username = "";
  return url.toString();
}

/**
 * Fallback for text the URL parser rejects (a malformed port, or an scp-style remote such as
 * git@host:path). A user name alone is kept for ssh and scp-style remotes; any other user info
 * in front of the authority is dropped so a malformed value cannot smuggle a token into storage.
 */
function withoutUnparsedUrlCredentials(value: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  const authorityStart = scheme ? scheme[0].length : 0;
  const authorityEnd = value.slice(authorityStart).search(scheme ? /[/?#]/ : /\//);
  const authority =
    authorityEnd === -1
      ? value.slice(authorityStart)
      : value.slice(authorityStart, authorityStart + authorityEnd);
  // A URL password may itself contain "@"; an scp-style path may too, after the host.
  const at = scheme ? authority.lastIndexOf("@") : authority.indexOf("@");
  if (at === -1) return value;
  const userInfo = authority.slice(0, at);
  const protocol = scheme?.[1]?.toLowerCase();
  const keepUser = scheme ? protocol === "ssh" || protocol === "git+ssh" : true;
  const kept = keepUser && !userInfo.includes(":") ? `${userInfo}@` : "";
  return value.slice(0, authorityStart) + kept + value.slice(authorityStart + at + 1);
}

/** The Desktop metadata file content for a record, or null when it carries none. */
function threadMetadataOf(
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
function withoutThreadMetadata(record: StoredThreadRecordV1): StoredThreadRecordV1 {
  const {
    usageSnapshot,
    turnTimes,
    preview,
    projectId,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
    ...core
  } = record;
  void [
    usageSnapshot,
    turnTimes,
    preview,
    projectId,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
  ];
  return core;
}

function sameUsageSnapshotPayload(
  left: StoredUsageSnapshotV1 | undefined,
  right: StoredUsageSnapshotV1 | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    sameJson(left.nativeSessionRef, right.nativeSessionRef) &&
    left.lastHostTurnId === right.lastHostTurnId &&
    left.turnCount === right.turnCount &&
    sameJson(left.values, right.values)
  );
}

function isUsageSnapshotConsistent(record: StoredThreadRecordV1): boolean {
  const saved = record.usageSnapshot;
  if (!saved) return true;
  if (
    record.state !== "ready" ||
    !record.nativeSessionRef ||
    !sameJson(saved.nativeSessionRef, record.nativeSessionRef)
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

function withThreadMetadata(
  record: StoredThreadRecordV1,
  metadata: StoredThreadMetadataV1,
): StoredThreadRecordV1 {
  const core = withoutThreadMetadata(record);
  for (const name of THREAD_METADATA_FIELDS) {
    if (metadata[name] !== undefined) Object.assign(core, { [name]: metadata[name] });
  }
  return core;
}

function applyThreadMetadataPatch(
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

function systemErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : null;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (systemErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

export class MappingStore {
  readonly #backupsDirectory: string;
  readonly #delegationsDirectory: string;
  readonly #groupRooms: GroupRooms;
  readonly #handoffsDirectory: string;
  readonly #beforeReplace: MappingStoreOptions["beforeReplace"];
  readonly #directory: string;
  readonly #diagnose: ((message: string) => void) | undefined;
  readonly #instanceId: string;
  readonly #lockPath: string;
  readonly #metadataDirectory: string;
  readonly #now: () => Date;
  readonly #quarantineDirectory: string;
  readonly #sectionsDirectory: string;
  readonly #threadsDirectory: string;
  readonly #records = new Map<HostThreadId, StoredThreadSummaryV1>();
  #summariesSnapshot: StoredThreadSummaryV1[] | null = null;
  readonly #hasTurnMappings = new Set<HostThreadId>();
  readonly #turnMappingsCache = new Map<HostThreadId, StoredTurnMappingV1[]>();
  readonly #pendingRoleInstructions = new Map<string, string>();
  readonly #officialRoleSnapshots = new Map<string, ThreadRoleSnapshot>();
  readonly #delegations = new Map<HostThreadId, StoredDelegationRecordV1>();
  #delegationsSnapshot: StoredDelegationRecordV1[] | null = null;
  readonly #delegationRequests = new Map<string, HostThreadId>();
  readonly #delegationChildren = new Map<HostThreadId, HostThreadId>();
  readonly #createRequests = new Map<string, HostThreadId>();
  readonly #nativeSessions = new Map<string, HostThreadId>();
  readonly #subagentsByParent = new Map<HostThreadId, Set<HostThreadId>>();
  readonly #hostTurns = new Map<HostTurnId, HostThreadId>();
  readonly #nativeTurns = new Map<string, HostTurnId>();
  readonly #inflightCreateRequests = new Map<string, HostThreadId>();
  readonly #pendingCreateRequests = new Map<string, Promise<void>>();
  readonly #inflightNativeSessions = new Map<string, HostThreadId>();
  readonly #inflightHostTurns = new Map<HostTurnId, HostThreadId>();
  readonly #inflightNativeTurns = new Map<string, HostTurnId>();
  #sectionPlacements: StoredSectionPlacementV1[] = [];
  #sectionDefinitions: StoredThreadSection[] = [];
  #threadTreePlacements = new Map<HostThreadId, StoredThreadTreePlacementV1>();
  #threadHandoffs = new Map<HostThreadId, ThreadHandoffMetadata>();
  #supersededSessions: StoredSupersededSessionV1[] = [];
  readonly #threadWriteTails = new Map<HostThreadId, Promise<void>>();
  #globalWriteTail: Promise<void> = Promise.resolve();
  #initialized = false;

  constructor(options: MappingStoreOptions) {
    this.#directory = path.resolve(options.directory);
    this.#threadsDirectory = path.join(this.#directory, "threads");
    this.#delegationsDirectory = path.join(this.#directory, "delegations");
    this.#groupRooms = new GroupRooms(path.join(this.#directory, "groups"), options.diagnose);
    this.#handoffsDirectory = path.join(this.#directory, "handoffs");
    this.#backupsDirectory = path.join(this.#directory, "backups");
    this.#quarantineDirectory = path.join(this.#directory, "quarantine");
    this.#sectionsDirectory = path.join(this.#directory, "sections");
    this.#metadataDirectory = path.join(this.#directory, "thread-metadata");
    this.#lockPath = path.join(this.#directory, "store.lock");
    this.#instanceId = options.instanceId ?? randomUUID();
    this.#now = options.now ?? (() => new Date());
    this.#beforeReplace = options.beforeReplace;
    this.#diagnose = options.diagnose;
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    await Promise.all([
      mkdir(this.#threadsDirectory, { recursive: true }),
      mkdir(this.#delegationsDirectory, { recursive: true }),
      mkdir(this.#handoffsDirectory, { recursive: true }),
      mkdir(this.#backupsDirectory, { recursive: true }),
      mkdir(this.#quarantineDirectory, { recursive: true }),
      mkdir(this.#sectionsDirectory, { recursive: true }),
      mkdir(this.#metadataDirectory, { recursive: true }),
    ]);
    await this.#acquireLock();
    try {
      await this.#cleanupResidue();
      await this.#groupRooms.initialize();
      const activeGroupThreadIds = new Set<HostThreadId>();
      for (const room of await this.#groupRooms.list()) {
        for (const member of room.members) {
          if (member.status !== "removed") activeGroupThreadIds.add(member.threadId);
        }
      }
      const names = (await readdir(this.#threadsDirectory)).filter((name) =>
        name.endsWith(".json"),
      );
      const pendingQuarantines = new Set<string>();
      const threadReads = readStartupBatches(names, (name) =>
        this.#readStartupThread(name, activeGroupThreadIds),
      );
      for await (const { name, record: primaryRecord, metadataText } of threadReads) {
        const primary = path.join(this.#threadsDirectory, name);
        const backup = path.join(this.#backupsDirectory, name);
        let record = primaryRecord;
        if (!record) {
          try {
            record = await this.#readRecord(backup, name);
            await this.#replaceFile(primary, record, false);
          } catch {
            const quarantine = path.join(
              this.#quarantineDirectory,
              `${name}.${this.#now().getTime()}.invalid`,
            );
            const metadataSource = path.join(this.#metadataDirectory, name);
            pendingQuarantines.add(name);
            try {
              // Preserve existing archives, including a copy left by an interrupted quarantine.
              if (await exists(quarantine)) continue;
              try {
                // Keep the source metadata until the record moves; no rollback is needed if
                // that rename fails. Orphan cleanup can remove it once the pair is archived.
                await copyFile(metadataSource, `${quarantine}.metadata`, constants.COPYFILE_EXCL);
              } catch (error) {
                // ENOENT also means a missing quarantine/; skip only absent metadata.
                if (systemErrorCode(error) !== "ENOENT" || (await exists(metadataSource)))
                  throw error;
              }
              await rename(primary, quarantine);
              pendingQuarantines.delete(name);
            } catch {
              // Leave the source pair for a later startup and protect its metadata below.
              // One failed quarantine must not block access to healthy Threads.
            }
            continue;
          }
        }
        if (isAbandonedProvisionalThread(record, activeGroupThreadIds)) {
          await rm(primary, { force: true });
          await rm(backup, { force: true });
          await rm(this.#metadataPath(record.hostThreadId), { force: true });
          continue;
        }
        const metadata = primaryRecord
          ? await this.#parseMetadata(record.hostThreadId, metadataText)
          : await this.#readMetadata(record.hostThreadId);
        if (metadata) {
          record = withThreadMetadata(record, metadata);
        } else if (threadMetadataOf(record)) {
          // Pre-release builds wrote metadata inline; move it out so older releases can load the record.
          await this.#writeMetadataFile(record.hostThreadId, threadMetadataOf(record));
          await this.#replaceFile(primary, record, false);
        }
        this.#validateGlobal(record, record.hostThreadId);
        this.#storeRecord(record);
        this.#indexRecord(record);
      }
      // An older release may have removed a Thread without knowing about its metadata file.
      await Promise.all(
        (await readdir(this.#metadataDirectory))
          .filter(
            (name) =>
              name.endsWith(".json") &&
              !this.#records.has(name.slice(0, -5) as HostThreadId) &&
              !pendingQuarantines.has(name),
          )
          // Cleanup is best effort, including a source whose quarantine copy is already safe.
          .map((name) =>
            rm(path.join(this.#metadataDirectory, name), { force: true }).catch(() => undefined),
          ),
      );
      const delegationNames = (await readdir(this.#delegationsDirectory)).filter((name) =>
        name.endsWith(".json"),
      );
      const delegationReads = readStartupBatches(delegationNames, async (name) => {
        const file = path.join(this.#delegationsDirectory, name);
        try {
          const record = storedDelegationRecordV1Schema.parse(
            JSON.parse(await readFile(file, "utf8")),
          ) as StoredDelegationRecordV1;
          if (`${record.delegationId}.json` !== name) throw new Error("filename mismatch");
          return { name, file, record };
        } catch {
          return { name, file, record: null };
        }
      });
      for await (const { name, file, record } of delegationReads) {
        if (record) {
          this.#indexDelegation(record);
          this.#setDelegation(record.delegationId, record);
        } else {
          const quarantine = path.join(
            this.#quarantineDirectory,
            `${name}.${this.#now().getTime()}.invalid-delegation`,
          );
          await rename(file, quarantine).catch(() => undefined);
        }
      }
      try {
        this.#sectionPlacements = await readSectionPlacementsFile(this.#sectionPlacementsPath);
      } catch {
        // Placements are presentation state; losing them must not block Thread access.
        await rename(
          this.#sectionPlacementsPath,
          path.join(
            this.#quarantineDirectory,
            `section-placements.json.${this.#now().getTime()}.invalid`,
          ),
        ).catch(() => undefined);
        this.#sectionPlacements = [];
      }
      try {
        this.#sectionDefinitions = await readSectionDefinitionsFile(this.#sectionDefinitionsPath);
      } catch {
        // Local section definitions are presentation state; losing them must not block Thread access.
        await rename(
          this.#sectionDefinitionsPath,
          path.join(
            this.#quarantineDirectory,
            `section-definitions.json.${this.#now().getTime()}.invalid`,
          ),
        ).catch(() => undefined);
        this.#sectionDefinitions = [];
      }
      try {
        this.#threadHandoffs = await readThreadHandoffsFile(this.#threadHandoffsPath);
      } catch {
        // Handoff provenance is presentation metadata; losing it must not block Thread access.
        await rename(
          this.#threadHandoffsPath,
          path.join(
            this.#quarantineDirectory,
            `thread-handoffs.json.${this.#now().getTime()}.invalid`,
          ),
        ).catch(() => undefined);
        this.#threadHandoffs = new Map();
      }
      try {
        this.#threadTreePlacements = await readThreadTreePlacementsFile(
          this.#threadTreePlacementsPath,
        );
      } catch (error) {
        if (!isThreadTreePlacementParseError(error)) throw error;
        // Manual tree placements are presentation state; quarantine only deterministic parse/schema corruption.
        await rename(
          this.#threadTreePlacementsPath,
          path.join(
            this.#quarantineDirectory,
            `thread-tree-manual-parents.json.${this.#now().getTime()}.invalid`,
          ),
        ).catch(() => undefined);
        this.#threadTreePlacements = new Map();
      }
      try {
        this.#supersededSessions = await readSupersededSessionsFile(this.#supersededSessionsPath);
      } catch {
        // Only import suggestions depend on this; losing it must not block Thread access.
        await rename(
          this.#supersededSessionsPath,
          path.join(
            this.#quarantineDirectory,
            `superseded-sessions.json.${this.#now().getTime()}.invalid`,
          ),
        ).catch(() => undefined);
        this.#supersededSessions = [];
      }
      await this.#loadOfficialRoleSnapshots();
      await this.#loadPendingRoleInstructions();
      this.#initialized = true;
    } catch (error) {
      // A retry on this instance must reload from disk, not reuse a partial load.
      this.#records.clear();
      this.#summariesSnapshot = null;
      this.#hasTurnMappings.clear();
      this.#turnMappingsCache.clear();
      this.#officialRoleSnapshots.clear();
      this.#pendingRoleInstructions.clear();
      this.#delegations.clear();
      this.#delegationsSnapshot = null;
      this.#sectionPlacements = [];
      this.#sectionDefinitions = [];
      this.#threadTreePlacements.clear();
      this.#threadHandoffs.clear();
      this.#supersededSessions = [];
      this.#clearIndexes();
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  async getThread(hostThreadId: HostThreadId): Promise<StoredThreadRecordV1 | null> {
    this.#requireInitialized();
    const record = await this.#loadRecord(hostThreadId, true, true);
    return record ? cloneRecord(record) : null;
  }

  /** Fast O(1) in-memory summary lookup without hydrating Turn mappings from disk. */
  getThreadSummary(
    hostThreadId: HostThreadId,
    options?: { readonly?: boolean },
  ): StoredThreadSummaryV1 | null {
    this.#requireInitialized();
    const summary = this.#records.get(hostThreadId);
    if (!summary) return null;
    return options?.readonly ? summary : cloneRecord(summary);
  }

  async listThreads(): Promise<StoredThreadRecordV1[]> {
    this.#requireInitialized();
    const ids = [...this.#records.keys()];
    const records: StoredThreadRecordV1[] = [];
    for (const id of ids) {
      const record = await this.#loadRecord(id, false, true);
      if (record) records.push(cloneRecord(record));
    }
    return records;
  }

  /** Every Thread without Turn mappings, which dominate record size and no catalog reads. */
  async listThreadSummaries(options?: { readonly?: boolean }): Promise<StoredThreadSummaryV1[]> {
    this.#requireInitialized();
    this.#summariesSnapshot ??= [...this.#records.values()];
    return options?.readonly
      ? [...this.#summariesSnapshot]
      : this.#summariesSnapshot.map(cloneRecord);
  }

  /** Indexed lookup for a Subagent Thread owned by a parent Host Thread. */
  async findSubagentThread(
    parentHostThreadId: HostThreadId,
    nativeSubagentId: string,
    nativeSessionId?: string | null,
  ): Promise<StoredThreadSummaryV1 | null> {
    this.#requireInitialized();
    const childIds = this.#subagentsByParent.get(parentHostThreadId);
    if (!childIds) return null;
    for (const childId of childIds) {
      const candidate = this.#records.get(childId);
      if (!candidate?.subagent) continue;
      if (candidate.subagent.nativeSubagentId !== nativeSubagentId) continue;
      if (
        nativeSessionId !== undefined &&
        (candidate.nativeSessionRef?.nativeSessionId ?? null) !== nativeSessionId
      ) {
        continue;
      }
      return cloneRecord(candidate);
    }
    return null;
  }

  /** Indexed listing of Subagent Thread summaries, optionally scoped to one parent Host Thread. */
  async listSubagentThreads(parentHostThreadId?: HostThreadId): Promise<StoredThreadSummaryV1[]> {
    this.#requireInitialized();
    const results: StoredThreadSummaryV1[] = [];
    const groups =
      parentHostThreadId !== undefined
        ? [this.#subagentsByParent.get(parentHostThreadId)]
        : this.#subagentsByParent.values();
    for (const childIds of groups) {
      if (!childIds) continue;
      for (const childId of childIds) {
        const candidate = this.#records.get(childId);
        if (candidate?.subagent) results.push(cloneRecord(candidate));
      }
    }
    return results;
  }

  async getThreadByCreateRequest(createRequestId: string): Promise<StoredThreadRecordV1 | null> {
    this.#requireInitialized();
    const hostThreadId = this.#createRequests.get(createRequestId);
    return hostThreadId ? this.getThread(hostThreadId) : null;
  }

  async getDelegation(delegationId: HostThreadId): Promise<StoredDelegationRecordV1 | null> {
    this.#requireInitialized();
    const record = this.#delegations.get(delegationId);
    return record ? cloneRecord(record) : null;
  }

  async getDelegationByChild(
    childHostThreadId: HostThreadId,
    options?: { includeDetached?: boolean },
  ): Promise<StoredDelegationRecordV1 | null> {
    this.#requireInitialized();
    const delegationId = this.#delegationChildren.get(childHostThreadId);
    const record = delegationId ? this.#delegations.get(delegationId) : undefined;
    if (!record || (record.detached && !options?.includeDetached)) return null;
    return cloneRecord(record);
  }

  async findDelegationByRequest(requestId: string): Promise<StoredDelegationRecordV1 | null> {
    this.#requireInitialized();
    const delegationId = this.#delegationRequests.get(requestId);
    return delegationId ? this.getDelegation(delegationId) : null;
  }

  async listDelegations(
    parentHostThreadId?: HostThreadId,
    options?: { readonly?: boolean },
  ): Promise<StoredDelegationRecordV1[]> {
    this.#requireInitialized();
    this.#delegationsSnapshot ??= [...this.#delegations.values()].filter(
      (record) => !record.detached,
    );
    const matched = parentHostThreadId
      ? this.#delegationsSnapshot.filter(
          (record) => record.parentHostThreadId === parentHostThreadId,
        )
      : [...this.#delegationsSnapshot];
    return options?.readonly ? matched : matched.map(cloneRecord);
  }

  async findRecentDelegation(
    input: FindRecentDelegationInput,
  ): Promise<StoredDelegationRecordV1 | null> {
    this.#requireInitialized();
    const threshold = input.since.getTime();
    const found = [...this.#delegations.values()]
      .filter(
        (record) =>
          record.parentHostThreadId === input.parentHostThreadId &&
          record.targetHarnessId === input.targetHarnessId &&
          record.taskDigest === input.taskDigest &&
          Date.parse(record.createdAt) >= threshold,
      )
      .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
    return found ? cloneRecord(found) : null;
  }

  async createDelegation(input: CreateDelegationInput): Promise<StoredDelegationRecordV1> {
    this.#requireInitialized();
    if (this.#delegations.has(input.delegationId)) {
      throw new MappingStoreError("DUPLICATE_DELEGATION_ID", "Delegation ID already exists");
    }
    if (this.#delegationChildren.has(input.childHostThreadId)) {
      throw new MappingStoreError("MAPPING_CONFLICT", "Child Thread already has a Delegation");
    }
    if (input.requestId && this.#delegationRequests.has(input.requestId)) {
      throw new MappingStoreError(
        "DUPLICATE_CREATE_REQUEST",
        "Delegation Request ID already exists",
      );
    }
    const timestamp = this.#now().toISOString();
    const record = storedDelegationRecordV1Schema.parse({
      formatVersion: 1,
      revision: 1,
      ...input,
      status: input.status ?? "creating",
      createdAt: timestamp,
      updatedAt: timestamp,
    }) as StoredDelegationRecordV1;
    await this.#replaceDelegationFile(record);
    this.#indexDelegation(record);
    this.#setDelegation(record.delegationId, record);
    return cloneRecord(record);
  }

  async setDelegationStatus(
    delegationId: HostThreadId,
    status: DelegationStatus,
  ): Promise<StoredDelegationRecordV1> {
    this.#requireInitialized();
    return this.#enqueue(async () => {
      const current = this.#delegations.get(delegationId);
      if (!current) {
        throw new MappingStoreError("DELEGATION_NOT_FOUND", "Delegation was not found");
      }
      if (current.status === status) return cloneRecord(current);
      const terminal = new Set<DelegationStatus>(["completed", "failed", "interrupted"]);
      if (terminal.has(current.status) && !terminal.has(status)) return cloneRecord(current);
      const next = storedDelegationRecordV1Schema.parse({
        ...current,
        revision: current.revision + 1,
        status,
        updatedAt: this.#now().toISOString(),
      }) as StoredDelegationRecordV1;
      await this.#replaceDelegationFile(next);
      this.#setDelegation(delegationId, next);
      return cloneRecord(next);
    });
  }

  /** Keep the creation receipt for retries and terminal events, but drop the live parent edge. */
  async detachDelegation(delegationId: HostThreadId): Promise<boolean> {
    this.#requireInitialized();
    return this.#enqueue(async () => {
      const current = this.#delegations.get(delegationId);
      if (!current || current.detached || current.status === "creating") return false;
      const next = {
        ...current,
        detached: true as const,
        revision: current.revision + 1,
        updatedAt: this.#now().toISOString(),
      };
      await this.#replaceDelegationFile(next);
      this.#setDelegation(delegationId, next);
      return true;
    });
  }

  async listThreadTreePlacements(): Promise<StoredThreadTreePlacementV1[]> {
    this.#requireInitialized();
    return [...this.#threadTreePlacements.values()].map((entry) => cloneRecord(entry));
  }

  async getThreadTreePlacement(
    hostThreadId: HostThreadId,
  ): Promise<StoredThreadTreePlacementV1 | null> {
    this.#requireInitialized();
    const entry = this.#threadTreePlacements.get(hostThreadId);
    return entry ? cloneRecord(entry) : null;
  }

  /**
   * Persist a manual sidebar parent placement after checking for cycles across
   * the combined effective parent graph (active delegations + manual placements).
   */
  async setThreadTreePlacement(
    hostThreadId: HostThreadId,
    parentThreadId: HostThreadId,
  ): Promise<{ placed: boolean; previousParentThreadId: HostThreadId | null }> {
    this.#requireInitialized();
    return this.#enqueue(async () => {
      if (hostThreadId === parentThreadId) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Cannot attach a Thread under itself or one of its descendants",
        );
      }
      const effectiveParents = new Map<HostThreadId, HostThreadId>();
      for (const delegation of this.#delegations.values()) {
        if (!delegation.detached) {
          effectiveParents.set(delegation.childHostThreadId, delegation.parentHostThreadId);
        }
      }
      for (const placement of this.#threadTreePlacements.values()) {
        effectiveParents.set(placement.hostThreadId, placement.parentThreadId);
      }
      const previousParentThreadId = effectiveParents.get(hostThreadId) ?? null;
      if (previousParentThreadId === parentThreadId) {
        return { placed: false, previousParentThreadId };
      }
      // Walk up from the target parent to ensure `hostThreadId` is not an ancestor.
      const visited = new Set<HostThreadId>([hostThreadId]);
      let cursor: HostThreadId | undefined = parentThreadId;
      while (cursor !== undefined) {
        if (visited.has(cursor)) {
          throw new MappingStoreError(
            "MAPPING_CONFLICT",
            "Cannot attach a Thread under itself or one of its descendants",
          );
        }
        visited.add(cursor);
        cursor = effectiveParents.get(cursor);
      }
      const next = new Map(this.#threadTreePlacements);
      const delegationId = this.#delegationChildren.get(hostThreadId);
      const activeDelegation = delegationId ? this.#delegations.get(delegationId) : undefined;
      if (
        activeDelegation &&
        !activeDelegation.detached &&
        activeDelegation.parentHostThreadId === parentThreadId
      ) {
        // Placing a delegated child back under its live delegation parent clears the override.
        next.delete(hostThreadId);
      } else {
        next.set(hostThreadId, {
          hostThreadId,
          parentThreadId,
          placedAt: this.#now().toISOString(),
        });
      }
      this.#threadTreePlacements = await writeThreadTreePlacementsFile(
        this.#threadTreePlacementsPath,
        next,
      );
      return { placed: true, previousParentThreadId };
    });
  }

  async #detachDelegationsCausingCycles(
    nextPlacements: ReadonlyMap<HostThreadId, StoredThreadTreePlacementV1>,
    candidateChildren: Iterable<HostThreadId>,
  ): Promise<void> {
    const buildEffectiveParents = (): Map<HostThreadId, HostThreadId> => {
      const effective = new Map<HostThreadId, HostThreadId>();
      for (const delegation of this.#delegations.values()) {
        if (!delegation.detached) {
          effective.set(delegation.childHostThreadId, delegation.parentHostThreadId);
        }
      }
      for (const placement of nextPlacements.values()) {
        effective.set(placement.hostThreadId, placement.parentThreadId);
      }
      return effective;
    };

    const hasCycleFrom = (
      start: HostThreadId,
      parents: ReadonlyMap<HostThreadId, HostThreadId>,
    ): boolean => {
      const visited = new Set<HostThreadId>([start]);
      let cursor = parents.get(start);
      while (cursor !== undefined) {
        if (visited.has(cursor)) return true;
        visited.add(cursor);
        cursor = parents.get(cursor);
      }
      return false;
    };

    for (const childId of candidateChildren) {
      if (nextPlacements.has(childId)) continue;
      const delegationId = this.#delegationChildren.get(childId);
      const delegation = delegationId ? this.#delegations.get(delegationId) : undefined;
      if (!delegation || delegation.detached) continue;
      const effective = buildEffectiveParents();
      if (!hasCycleFrom(childId, effective)) continue;
      // Removing a manual override would resurrect a superseded delegation edge that
      // now forms a cycle (e.g. A->B delegated, B moved under C, A moved under B, C deleted).
      // Detach the superseded delegation so the persisted effective parent graph stays acyclic.
      const detached = {
        ...delegation,
        detached: true as const,
        revision: delegation.revision + 1,
        updatedAt: this.#now().toISOString(),
      };
      await this.#replaceDelegationFile(detached);
      this.#setDelegation(delegation.delegationId, detached);
    }
  }

  async removeThreadTreePlacement(
    hostThreadId: HostThreadId,
  ): Promise<StoredThreadTreePlacementV1 | null> {
    this.#requireInitialized();
    return this.#enqueue(async () => {
      const existing = this.#threadTreePlacements.get(hostThreadId);
      if (!existing) return null;
      const next = new Map(this.#threadTreePlacements);
      next.delete(hostThreadId);
      await this.#detachDelegationsCausingCycles(next, [hostThreadId]);
      this.#threadTreePlacements = await writeThreadTreePlacementsFile(
        this.#threadTreePlacementsPath,
        next,
      );
      return cloneRecord(existing);
    });
  }

  async removeThreadTreePlacementsForThread(hostThreadId: HostThreadId): Promise<boolean> {
    this.#requireInitialized();
    return this.#enqueue(async () => {
      const removedChildren: HostThreadId[] = [];
      const next = new Map(this.#threadTreePlacements);
      for (const [key, entry] of next) {
        if (key === hostThreadId || entry.parentThreadId === hostThreadId) {
          next.delete(key);
          if (key !== hostThreadId) removedChildren.push(key);
        }
      }
      if (next.size === this.#threadTreePlacements.size) return false;
      await this.#detachDelegationsCausingCycles(next, removedChildren);
      this.#threadTreePlacements = await writeThreadTreePlacementsFile(
        this.#threadTreePlacementsPath,
        next,
      );
      return true;
    });
  }

  async removeDelegation(delegationId: HostThreadId): Promise<void> {
    this.#requireInitialized();
    return this.#enqueue(async () => {
      const current = this.#delegations.get(delegationId);
      await rm(this.#delegationPath(delegationId), { force: true });
      if (current) {
        this.#unindexDelegation(current);
        this.#delegations.delete(delegationId);
        this.#delegationsSnapshot = null;
      }
    });
  }

  async findThreadByTurn(hostTurnId: HostTurnId): Promise<StoredThreadRecordV1 | null> {
    this.#requireInitialized();
    const threadId = this.#hostTurns.get(hostTurnId);
    return threadId ? this.getThread(threadId) : null;
  }

  async createProvisional(input: CreateProvisionalThreadInput): Promise<StoredThreadRecordV1> {
    this.#requireInitialized();
    const pendingCreate = this.#pendingCreateRequests.get(input.createRequestId);
    if (pendingCreate) {
      await pendingCreate;
    }
    const gate = Promise.withResolvers<void>();
    if (!this.#pendingCreateRequests.has(input.createRequestId)) {
      this.#pendingCreateRequests.set(input.createRequestId, gate.promise);
    }
    let result: StoredThreadRecordV1 | null = null;
    try {
      await this.#enqueueThread(input.hostThreadId, async () => {
        const existingThreadId = this.#createRequests.get(input.createRequestId);
        if (existingThreadId) {
          const existing = await this.#loadRecord(existingThreadId);
          if (!existing) throw new MappingStoreError("IO_ERROR", "Create request index is stale");
          result = cloneRecord(existing);
          return;
        }
        if (this.#records.has(input.hostThreadId)) {
          throw new MappingStoreError("DUPLICATE_THREAD_ID", "Host Thread ID already exists");
        }
        const timestamp = this.#now().toISOString();
        const record = storedThreadRecordV1Schema.parse({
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
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.projectlessWorkspace
            ? { projectlessWorkspace: input.projectlessWorkspace }
            : {}),
          ...(input.forkSource ? { forkSource: input.forkSource } : {}),
          ...(input.attachedToThreadId ? { attachedToThreadId: input.attachedToThreadId } : {}),
          ...(input.inheritedTurnCount !== undefined
            ? { inheritedTurnCount: input.inheritedTurnCount }
            : {}),
          ...(input.subagent ? { subagent: input.subagent } : {}),
          ...(input.roleSnapshot ? { roleSnapshot: input.roleSnapshot } : {}),
          ...(input.pendingInjectedText ? { pendingInjectedText: input.pendingInjectedText } : {}),
          turnMappings: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        }) as StoredThreadRecordV1;
        await this.#writeNew(record);
        result = cloneRecord(record);
      });
    } finally {
      if (this.#pendingCreateRequests.get(input.createRequestId) === gate.promise) {
        this.#pendingCreateRequests.delete(input.createRequestId);
      }
      gate.resolve();
    }
    if (!result) throw new MappingStoreError("IO_ERROR", "Provisional create produced no result");
    return result;
  }

  async commitReady(input: CommitReadyThreadInput): Promise<StoredThreadRecordV1> {
    return this.#update(input.hostThreadId, (current) => ({
      ...current,
      state: "ready",
      nativeSessionRef: input.nativeSessionRef,
      turnMappings: this.#mergeMappings(current.turnMappings, input.turnMappings ?? []),
    }));
  }

  // Keep native ref, Turn mappings and the indexed create request in one serialized
  // record mutation; separate setters could leave a child pointing at mixed Sessions.
  async rebindSubagentSession(input: RebindSubagentSessionInput): Promise<StoredThreadRecordV1> {
    const rebound = await this.#update(input.hostThreadId, (current) => {
      const parent = this.#records.get(input.parentHostThreadId);
      if (
        current.state !== "ready" ||
        !current.nativeSessionRef ||
        current.subagent?.parentHostThreadId !== input.parentHostThreadId ||
        parent?.state !== "ready" ||
        parent.harnessId !== current.harnessId ||
        input.previousNativeSessionRef.harnessId !== current.harnessId ||
        input.nativeSessionRef.harnessId !== current.harnessId ||
        !sameJson(parent.nativeSessionRef, input.nativeSessionRef)
      )
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Subagent replacement must belong to its current parent Session",
        );
      if (
        sameJson(current.nativeSessionRef, input.nativeSessionRef) &&
        current.createRequestId === input.createRequestId
      )
        return null;
      if (!sameJson(current.nativeSessionRef, input.previousNativeSessionRef)) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Subagent replacement source Session is stale",
        );
      }
      const nativeSessionId = input.nativeSessionRef.nativeSessionId;
      return {
        ...current,
        createRequestId: input.createRequestId,
        nativeSessionRef: input.nativeSessionRef,
        turnMappings: current.turnMappings.map((mapping) => ({
          ...mapping,
          nativeTurnRef: { ...mapping.nativeTurnRef, nativeSessionId },
          ...(mapping.nativeCheckpointRef
            ? { nativeCheckpointRef: { ...mapping.nativeCheckpointRef, nativeSessionId } }
            : {}),
        })),
      };
    });
    return this.#pruneMetadataAfterTurnChangeBestEffort(rebound, { clearUsageSnapshot: true });
  }

  async replaceReadySession(input: ReplaceReadySessionInput): Promise<StoredThreadRecordV1> {
    const replaced = await this.#replaceReadySession(input);
    const synced = await this.#pruneMetadataAfterTurnChangeBestEffort(replaced, {
      clearUsageSnapshot: true,
    });
    await this.#recordSuperseded(input.expectedNativeSessionRef, synced);
    return synced;
  }

  #replaceReadySession(input: ReplaceReadySessionInput): Promise<StoredThreadRecordV1> {
    return this.#update(input.hostThreadId, (current) => {
      if (
        current.state !== "ready" ||
        !current.nativeSessionRef ||
        current.revision !== input.expectedRevision ||
        !sameJson(current.nativeSessionRef, input.expectedNativeSessionRef) ||
        !current.forkSource ||
        current.forkSource.hostThreadId !== input.forkSource.hostThreadId ||
        current.nativeSessionRef.nativeSessionId === input.nativeSessionRef.nativeSessionId ||
        input.turnMappings.length < 1 ||
        input.turnMappings.length >= current.turnMappings.length ||
        input.turnMappings.some(
          ({ hostTurnId }, index) => hostTurnId !== current.turnMappings[index]?.hostTurnId,
        )
      ) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Ready Session replacement must match the expected record and retain an exact shorter derived prefix",
        );
      }
      return {
        ...current,
        nativeSessionRef: input.nativeSessionRef,
        turnMappings: input.turnMappings,
        forkSource: input.forkSource,
        failedTurns: failuresBeforeRollback(current, input.turnMappings),
      };
    });
  }

  async replaceReadySessionAfterLastTurn(
    input: ReplaceReadySessionAfterLastTurnInput,
  ): Promise<StoredThreadRecordV1> {
    const replaced = await this.#replaceReadySessionAfterLastTurn(input);
    const synced = await this.#pruneMetadataAfterTurnChangeBestEffort(replaced, {
      clearUsageSnapshot: true,
    });
    await this.#recordSuperseded(input.expectedNativeSessionRef, synced);
    return synced;
  }

  async replaceReadySessionPrefix(
    input: ReplaceReadySessionAfterLastTurnInput,
  ): Promise<StoredThreadRecordV1> {
    const replaced = await this.#replaceReadySessionPrefix(input);
    const synced = await this.#pruneMetadataAfterTurnChangeBestEffort(replaced, {
      clearUsageSnapshot: true,
    });
    await this.#recordSuperseded(input.expectedNativeSessionRef, synced);
    return synced;
  }

  #replaceReadySessionPrefix(
    input: ReplaceReadySessionAfterLastTurnInput,
  ): Promise<StoredThreadRecordV1> {
    return this.#update(input.hostThreadId, (current) => {
      if (
        current.state !== "ready" ||
        !current.nativeSessionRef ||
        current.revision !== input.expectedRevision ||
        !sameJson(current.nativeSessionRef, input.expectedNativeSessionRef) ||
        input.turnMappings.length >= current.turnMappings.length ||
        input.turnMappings.some(
          ({ hostTurnId }, index) => hostTurnId !== current.turnMappings[index]?.hostTurnId,
        )
      ) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Prefix Session replacement must match the expected record and retain an exact shorter Host Turn prefix",
        );
      }
      return {
        ...current,
        nativeSessionRef: input.nativeSessionRef,
        turnMappings: input.turnMappings,
        failedTurns: failuresBeforeRollback(current, input.turnMappings),
      };
    });
  }

  #replaceReadySessionAfterLastTurn(
    input: ReplaceReadySessionAfterLastTurnInput,
  ): Promise<StoredThreadRecordV1> {
    return this.#update(input.hostThreadId, (current) => {
      if (
        current.state !== "ready" ||
        !current.nativeSessionRef ||
        current.revision !== input.expectedRevision ||
        !sameJson(current.nativeSessionRef, input.expectedNativeSessionRef) ||
        input.turnMappings.length !== current.turnMappings.length - 1 ||
        input.turnMappings.some(
          ({ hostTurnId }, index) => hostTurnId !== current.turnMappings[index]?.hostTurnId,
        )
      ) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Last-Turn Session replacement must match the expected record and retain the exact shorter Host Turn prefix",
        );
      }
      return {
        ...current,
        nativeSessionRef: input.nativeSessionRef,
        turnMappings: input.turnMappings,
        failedTurns: failuresBeforeRollback(current, input.turnMappings),
      };
    });
  }

  #applyUsageMeasurements(
    current: StoredThreadRecordV1,
    expectedNativeSessionRef: NativeSessionRef,
    parsed: UsageMeasurementsSnapshot,
  ): StoredThreadRecordV1 {
    if (
      current.state !== "ready" ||
      !sameJson(current.nativeSessionRef, expectedNativeSessionRef)
    ) {
      return current;
    }
    const retained = new Set<string>(current.turnMappings.map((mapping) => mapping.hostTurnId));
    const prior = current.usageMeasurements;
    const merged: UsageMeasurementsSnapshot = {};
    if (prior && sameJson(prior.nativeSessionRef, expectedNativeSessionRef)) {
      for (const field of ["outputTokensPerSecond", "timeToFirstOutputMs"] as const) {
        const value = prior.values[field];
        if (value && retained.has(value.turnId)) merged[field] = value;
      }
    }
    for (const field of ["outputTokensPerSecond", "timeToFirstOutputMs"] as const) {
      const value = parsed[field];
      if (value && retained.has(value.turnId) && (!merged[field] || value.at >= merged[field].at))
        merged[field] = value;
    }
    const outputTimings = mergeUsageOutputTimings(
      prior && sameJson(prior.nativeSessionRef, expectedNativeSessionRef)
        ? prior.values.outputTimings
        : undefined,
      parsed.outputTimings,
    ).filter((value) => retained.has(value.turnId));
    if (outputTimings.length) merged.outputTimings = outputTimings;
    const next = { ...current };
    if (Object.keys(merged).length)
      next.usageMeasurements = { nativeSessionRef: expectedNativeSessionRef, values: merged };
    else delete next.usageMeasurements;
    return next;
  }

  #applyUsageSnapshot(
    current: StoredThreadRecordV1,
    expectedNativeSessionRef: NativeSessionRef,
    parsed: PersistedThreadUsageValues | null,
    updatedAtMs: number,
    expectedBoundary?: {
      readonly turnCount?: number;
      readonly lastHostTurnId?: HostTurnId;
    },
  ): StoredThreadRecordV1 {
    if (
      current.state !== "ready" ||
      !sameJson(current.nativeSessionRef, expectedNativeSessionRef)
    ) {
      return current;
    }
    if (expectedBoundary !== undefined) {
      if (
        expectedBoundary.turnCount !== undefined &&
        current.turnMappings.length !== expectedBoundary.turnCount
      ) {
        return current;
      }
      if (
        expectedBoundary.lastHostTurnId !== undefined &&
        current.turnMappings.at(-1)?.hostTurnId !== expectedBoundary.lastHostTurnId
      ) {
        return current;
      }
    }
    if (parsed === null) {
      if (!current.usageSnapshot) return current;
      const next = { ...current };
      delete next.usageSnapshot;
      return next;
    }
    const lastHostTurnId = current.turnMappings.at(-1)?.hostTurnId;
    const candidate: StoredUsageSnapshotV1 = {
      nativeSessionRef: expectedNativeSessionRef,
      ...(lastHostTurnId ? { lastHostTurnId } : {}),
      turnCount: current.turnMappings.length,
      updatedAtMs,
      values: parsed,
    };
    if (sameUsageSnapshotPayload(current.usageSnapshot, candidate)) {
      return current;
    }
    return { ...current, usageSnapshot: candidate };
  }

  #applyTurnTimes(
    current: StoredThreadRecordV1,
    parsed: readonly (readonly [HostTurnId, StoredTurnTimingV1])[],
  ): StoredThreadRecordV1 {
    const retained = new Set<string>(current.turnMappings.map((mapping) => mapping.hostTurnId));
    const merged: Record<HostTurnId, StoredTurnTimingV1> = {
      ...(retainedTurnTimes(current.turnTimes, current.turnMappings) ?? {}),
    };
    for (const [turnId, timing] of parsed) {
      if (retained.has(turnId)) merged[turnId] = timing;
    }
    const next = { ...current };
    if (Object.keys(merged).length) next.turnTimes = merged;
    else delete next.turnTimes;
    return next;
  }

  /** Optional telemetry updates only the existing metadata file, never activity or identity. */
  async saveUsageMeasurements(
    hostThreadId: HostThreadId,
    expectedNativeSessionRef: NativeSessionRef,
    values: UsageMeasurementsSnapshot,
  ): Promise<StoredThreadRecordV1> {
    this.#requireInitialized();
    const parsed = usageMeasurementsSchema.parse(values);
    let result: StoredThreadRecordV1 | undefined;
    await this.#enqueueThread(hostThreadId, async () => {
      const current = await this.#loadRecord(hostThreadId);
      if (!current)
        throw new MappingStoreError("THREAD_NOT_FOUND", "External Thread was not found");
      result = current;
      const next = this.#applyUsageMeasurements(current, expectedNativeSessionRef, parsed);
      if (sameJson(current.usageMeasurements, next.usageMeasurements)) return;
      await this.#writeMetadataFile(hostThreadId, threadMetadataOf(next));
      this.#setSummary(hostThreadId, next);
      result = next;
    });
    if (!result) throw new MappingStoreError("IO_ERROR", "Measurement update produced no record");
    return cloneRecord(result);
  }

  /** Optional read-only usage snapshot updates only the metadata sidecar, never activity or identity. */
  async saveUsageSnapshot(
    hostThreadId: HostThreadId,
    expectedNativeSessionRef: NativeSessionRef,
    values: PersistedThreadUsageValues | null,
    expectedBoundary?: {
      readonly turnCount?: number;
      readonly lastHostTurnId?: HostTurnId;
    },
  ): Promise<StoredThreadRecordV1> {
    this.#requireInitialized();
    const parsed = values === null ? null : persistedThreadUsageValuesSchema.parse(values);
    let result: StoredThreadRecordV1 | undefined;
    await this.#enqueueThread(hostThreadId, async () => {
      const current = await this.#loadRecord(hostThreadId);
      if (!current)
        throw new MappingStoreError("THREAD_NOT_FOUND", "External Thread was not found");
      result = current;
      const next = this.#applyUsageSnapshot(
        current,
        expectedNativeSessionRef,
        parsed,
        this.#now().getTime(),
        expectedBoundary,
      );
      if (sameJson(current.usageSnapshot, next.usageSnapshot)) return;
      await this.#writeMetadataFile(hostThreadId, threadMetadataOf(next));
      this.#setSummary(hostThreadId, next);
      result = next;
    });
    if (!result)
      throw new MappingStoreError("IO_ERROR", "Usage snapshot update produced no record");
    return cloneRecord(result);
  }

  /** Optional turn timestamps update only the metadata sidecar, never core activity or mappings. */
  async saveTurnTimes(
    hostThreadId: HostThreadId,
    timings: Record<HostTurnId, StoredTurnTimingV1>,
  ): Promise<StoredThreadRecordV1> {
    this.#requireInitialized();
    const parsed = Object.entries(timings).map(
      ([turnId, timing]) =>
        [hostTurnIdSchema.parse(turnId), storedTurnTimingV1Schema.parse(timing)] as const,
    );
    let result: StoredThreadRecordV1 | undefined;
    await this.#enqueueThread(hostThreadId, async () => {
      const current = await this.#loadRecord(hostThreadId);
      if (!current)
        throw new MappingStoreError("THREAD_NOT_FOUND", "External Thread was not found");
      const next = this.#applyTurnTimes(current, parsed);
      if (sameJson(current.turnTimes, next.turnTimes)) {
        result = current;
        return;
      }
      await this.#writeMetadataFile(hostThreadId, threadMetadataOf(next));
      this.#setSummary(hostThreadId, next);
      result = next;
    });
    if (!result) throw new MappingStoreError("IO_ERROR", "Turn timing update produced no record");
    return cloneRecord(result);
  }

  async #pruneMetadataAfterTurnChangeBestEffort(
    record: StoredThreadRecordV1,
    options?: { clearUsageSnapshot?: boolean },
  ): Promise<StoredThreadRecordV1> {
    const prunedTimes = retainedTurnTimes(record.turnTimes, record.turnMappings);
    const shouldDropSnapshot =
      record.usageSnapshot !== undefined &&
      (options?.clearUsageSnapshot === true || !isUsageSnapshotConsistent(record));
    if (sameJson(record.turnTimes, prunedTimes) && !shouldDropSnapshot) return record;
    try {
      let result: StoredThreadRecordV1 = record;
      await this.#enqueueThread(record.hostThreadId, async () => {
        const current = await this.#loadRecord(record.hostThreadId);
        if (!current) return;
        const nextTimes = retainedTurnTimes(current.turnTimes, current.turnMappings);
        const dropCurrentSnapshot =
          current.usageSnapshot !== undefined &&
          (options?.clearUsageSnapshot === true || !isUsageSnapshotConsistent(current));
        if (sameJson(current.turnTimes, nextTimes) && !dropCurrentSnapshot) {
          result = current;
          return;
        }
        const next = { ...current };
        if (nextTimes) next.turnTimes = nextTimes;
        else delete next.turnTimes;
        if (dropCurrentSnapshot) delete next.usageSnapshot;
        await this.#writeMetadataFile(record.hostThreadId, threadMetadataOf(next));
        this.#setSummary(record.hostThreadId, next);
        result = next;
      });
      return cloneRecord(result);
    } catch {
      const next = cloneRecord(record);
      if (prunedTimes) next.turnTimes = prunedTimes;
      else delete next.turnTimes;
      if (shouldDropSnapshot) delete next.usageSnapshot;
      return next;
    }
  }

  async upsertTurnMappings(
    hostThreadId: HostThreadId,
    mappings: StoredTurnMappingV1[],
    batch?: UpsertTurnMappingsMetadataBatch,
  ): Promise<StoredThreadRecordV1> {
    if (!batch) {
      return this.#update(hostThreadId, (current) => ({
        ...current,
        turnMappings: this.#mergeMappings(current.turnMappings, mappings),
      }));
    }
    this.#requireInitialized();
    if (
      batch.metadataPatch &&
      "cwd" in batch.metadataPatch &&
      batch.metadataPatch.cwd !== undefined
    ) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        "upsertTurnMappings metadataPatch cannot modify cwd; use updateMetadata instead",
      );
    }
    const parsedTimes = batch.turnTimes
      ? Object.entries(batch.turnTimes).map(
          ([turnId, timing]) =>
            [hostTurnIdSchema.parse(turnId), storedTurnTimingV1Schema.parse(timing)] as const,
        )
      : undefined;
    const parsedUsage = batch.usageMeasurements
      ? {
          expectedNativeSessionRef: batch.usageMeasurements.expectedNativeSessionRef,
          values: usageMeasurementsSchema.parse(batch.usageMeasurements.values),
        }
      : undefined;
    const parsedUsageSnapshot = batch.usageSnapshot
      ? {
          expectedNativeSessionRef: batch.usageSnapshot.expectedNativeSessionRef,
          values:
            batch.usageSnapshot.values === null
              ? null
              : persistedThreadUsageValuesSchema.parse(batch.usageSnapshot.values),
        }
      : undefined;
    let result: StoredThreadRecordV1 | null = null;
    await this.#enqueueThread(hostThreadId, async () => {
      const current = await this.#loadRecord(hostThreadId);
      if (!current)
        throw new MappingStoreError("THREAD_NOT_FOUND", "External Thread was not found");
      const coreNext = storedThreadRecordV1Schema.parse({
        ...cloneRecord(current),
        turnMappings: this.#mergeMappings(current.turnMappings, mappings),
        revision: current.revision + 1,
        updatedAt: this.#now().toISOString(),
      }) as StoredThreadRecordV1;
      for (
        let blocker = this.#findConflictingInflight(coreNext, hostThreadId);
        blocker !== undefined;
        blocker = this.#findConflictingInflight(coreNext, hostThreadId)
      ) {
        const tail = this.#threadWriteTails.get(blocker);
        if (!tail) break;
        await tail;
      }
      this.#validateGlobal(coreNext, hostThreadId);
      const reservation = this.#reserveGlobal(coreNext);
      try {
        await this.#replaceFile(this.#recordPath(hostThreadId), coreNext, true);
      } finally {
        this.#releaseGlobal(reservation);
      }
      this.#unindexRecord(current);
      this.#storeRecord(coreNext);
      this.#indexRecord(coreNext);

      let withMetadata = coreNext;
      if (parsedTimes && parsedTimes.length > 0) {
        withMetadata = this.#applyTurnTimes(withMetadata, parsedTimes);
      }
      if (parsedUsage) {
        withMetadata = this.#applyUsageMeasurements(
          withMetadata,
          parsedUsage.expectedNativeSessionRef,
          parsedUsage.values,
        );
      }
      if (parsedUsageSnapshot) {
        withMetadata = this.#applyUsageSnapshot(
          withMetadata,
          parsedUsageSnapshot.expectedNativeSessionRef,
          parsedUsageSnapshot.values,
          this.#now().getTime(),
        );
      }
      if (batch.metadataPatch) {
        withMetadata = applyThreadMetadataPatch(withMetadata, batch.metadataPatch);
      }
      const rawMetadata = threadMetadataOf(withMetadata);
      const nextMetadata = rawMetadata ? storedThreadMetadataV1Schema.parse(rawMetadata) : null;
      if (!sameJson(threadMetadataOf(current), nextMetadata)) {
        try {
          await this.#writeMetadataFile(hostThreadId, nextMetadata);
          this.#setSummary(hostThreadId, withMetadata);
          result = cloneRecord(withMetadata);
          return;
        } catch (error) {
          if (batch.onMetadataError) {
            batch.onMetadataError(error);
            result = cloneRecord(coreNext);
            return;
          }
          throw error;
        }
      }
      result = cloneRecord(coreNext);
    });
    if (!result) throw new MappingStoreError("IO_ERROR", "Thread update produced no result");
    return result;
  }

  async saveFailedTurn(
    hostThreadId: HostThreadId,
    failure: NonNullable<StoredThreadRecordV1["failedTurns"]>[number],
    submissionId?: string,
  ): Promise<StoredThreadRecordV1> {
    return this.#update(hostThreadId, (record) => {
      const ref = failure.nativeTurnRef;
      if (
        ref &&
        (ref.harnessId !== record.harnessId ||
          ref.nativeSessionId !== record.nativeSessionRef?.nativeSessionId)
      ) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Failed Turn belongs to another Native Session",
        );
      }
      if (record.failedTurns?.some((turn) => turn.hostTurnId === failure.hostTurnId)) return null;
      return {
        ...record,
        failedTurns: [...(record.failedTurns ?? []), failure],
        ...(submissionId
          ? {
              failedTurnSubmissions: {
                ...record.failedTurnSubmissions,
                [failure.hostTurnId]: submissionId,
              },
            }
          : {}),
      };
    });
  }

  /** Rekey only confirmed Antigravity foreground boundaries, without replacing Host identities. */
  async repairAntigravityTurnMappings(
    hostThreadId: HostThreadId,
    expectedRevision: number,
    snapshot: readonly SnapshotTurnIdentity[],
  ): Promise<StoredThreadRecordV1> {
    return this.#update(
      hostThreadId,
      (current) => {
        if (current.revision !== expectedRevision) {
          throw new MappingStoreError(
            "MAPPING_CONFLICT",
            "Antigravity boundary repair source is stale",
          );
        }
        if (!current.turnMappings.some(hasDisplacedAntigravityTurn)) return null;
        const repaired = planAntigravityTurnRepair(current, snapshot);
        if (!repaired) {
          throw new MappingStoreError(
            "MAPPING_CONFLICT",
            "Antigravity Turn boundaries cannot be repaired unambiguously",
          );
        }
        return { ...current, turnMappings: repaired };
      },
      true,
      "antigravityBoundaryRepair",
    );
  }

  async reconcileTurnMappings(
    hostThreadId: HostThreadId,
    mappings: StoredTurnMappingV1[],
    options?: { preserveUpdatedAt?: boolean },
  ): Promise<StoredThreadRecordV1> {
    const reconcile = (current: StoredThreadRecordV1): StoredThreadRecordV1 | null => {
      if (current.state !== "ready" || !current.nativeSessionRef) {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Only a ready Thread can reconcile Snapshot mappings",
        );
      }

      const byHost = new Map(
        current.turnMappings.map((mapping) => [mapping.hostTurnId, mapping] as const),
      );
      const byNative = new Map(
        current.turnMappings.map((mapping) => [nativeTurnKey(mapping), mapping] as const),
      );
      const seenHost = new Set<string>();
      const seenNative = new Set<string>();
      const ordered = mappings.map((update) => {
        const hostMatch = byHost.get(update.hostTurnId);
        const nativeMatch = byNative.get(nativeTurnKey(update));
        if (hostMatch && nativeMatch && hostMatch !== nativeMatch) {
          throw new MappingStoreError("MAPPING_CONFLICT", "Turn identity mapping conflicts");
        }
        if (hostMatch && !sameJson(hostMatch.nativeTurnRef, update.nativeTurnRef)) {
          throw new MappingStoreError("MAPPING_CONFLICT", "Host Turn maps to another Native Turn");
        }
        if (nativeMatch && nativeMatch.hostTurnId !== update.hostTurnId) {
          throw new MappingStoreError("MAPPING_CONFLICT", "Native Turn maps to another Host Turn");
        }
        if (seenHost.has(update.hostTurnId) || seenNative.has(nativeTurnKey(update))) {
          throw new MappingStoreError(
            "MAPPING_CONFLICT",
            "Snapshot reconciliation contains a duplicate Turn mapping",
          );
        }
        seenHost.add(update.hostTurnId);
        seenNative.add(nativeTurnKey(update));
        return hostMatch?.liveOutcome
          ? { ...update, liveOutcome: hostMatch.liveOutcome }
          : { ...update };
      });

      return sameJson(current.turnMappings, ordered) ? null : { ...current, turnMappings: ordered };
    };
    // Clients sort by updatedAt. Rewriting what the Harness records about the same Turns, such as
    // checkpoints a newer Harness version writes, is not conversation activity; adding, removing
    // or reordering Turns is unless a read-only reconciliation explicitly preserves recency.
    const updated = await this.#update(
      hostThreadId,
      reconcile,
      options?.preserveUpdatedAt === true
        ? true
        : (current, next) => sameTurns(current.turnMappings, next.turnMappings),
    );
    return this.#pruneMetadataAfterTurnChangeBestEffort(updated);
  }

  async setTitle(
    hostThreadId: HostThreadId,
    title: string,
    options?: {
      ifUnnamed?: boolean;
      expectedTitle?: string | undefined;
      source?: "prompt-fallback" | "native";
    },
  ): Promise<StoredThreadRecordV1> {
    return this.#update(
      hostThreadId,
      (current) => {
        if (options && "expectedTitle" in options && current.title !== options.expectedTitle)
          return null;
        if (
          options?.ifUnnamed &&
          current.title &&
          !(options.source === "native" && current.titleIsPromptFallback)
        )
          return null;
        const next = { ...current, title };
        if (options?.source === "prompt-fallback") next.titleIsPromptFallback = true;
        else delete next.titleIsPromptFallback;
        return next;
      },
      options?.ifUnnamed === true,
    );
  }

  /** Marks conversation activity that changes nothing else in the record, such as a Turn starting or ending. */
  async touch(hostThreadId: HostThreadId): Promise<StoredThreadRecordV1> {
    return this.#update(hostThreadId, (current) => current);
  }

  async setTransportModelId(
    hostThreadId: HostThreadId,
    transportModelId: string,
  ): Promise<StoredThreadRecordV1> {
    return this.#update(
      hostThreadId,
      (current) =>
        current.transportModelId === transportModelId ? null : { ...current, transportModelId },
      true,
    );
  }

  async setArchived(hostThreadId: HostThreadId, archived: boolean): Promise<StoredThreadRecordV1> {
    return this.#update(hostThreadId, (current) =>
      current.archived === archived ? null : { ...current, archived },
    );
  }

  /** Hold `thread/inject_items` text for the next Turn; over the limit, fail and keep the queue. */
  async appendPendingInjectedText(
    hostThreadId: HostThreadId,
    texts: readonly string[],
  ): Promise<StoredThreadRecordV1> {
    return this.#update(
      hostThreadId,
      (current) => {
        if (texts.length === 0) return null;
        const pending = [...(current.pendingInjectedText ?? []), ...texts];
        if (pending.length > MAX_PENDING_INJECTED_TEXTS) {
          throw new MappingStoreError(
            "INVALID_RECORD",
            `At most ${MAX_PENDING_INJECTED_TEXTS} injected texts can wait for the next Turn`,
          );
        }
        return { ...current, pendingInjectedText: pending };
      },
      true,
    );
  }

  /**
   * Record that a started Turn delivered the held texts before position `through`, counted over
   * every text ever held, and release the ones still queued. Another Turn may have released
   * them already; texts held after that keep their own positions, even with the same content.
   */
  async consumePendingInjectedText(
    hostThreadId: HostThreadId,
    through: number,
    prefix: InjectedTurnPrefix,
  ): Promise<StoredThreadRecordV1> {
    return this.#update(
      hostThreadId,
      (current) => {
        const released = current.releasedInjectedTexts ?? 0;
        const queued = current.pendingInjectedText ?? [];
        const count = Math.min(Math.max(through - released, 0), queued.length);
        const pending = queued.slice(count);
        const next: StoredThreadRecordV1 = {
          ...current,
          releasedInjectedTexts: released + count,
          injectedTurnPrefixes: [...(current.injectedTurnPrefixes ?? []), prefix],
        };
        if (pending.length > 0) next.pendingInjectedText = pending;
        else delete next.pendingInjectedText;
        return next;
      },
      true,
    );
  }

  /**
   * Patch Desktop metadata. With `ifProjectId`, the patch applies only while the
   * stored assignment still equals it; otherwise the current record is returned.
   */
  async updateMetadata(
    hostThreadId: HostThreadId,
    patch: ThreadMetadataPatch,
    options: { ifProjectId?: string; ifCwd?: string } = {},
  ): Promise<StoredThreadRecordV1> {
    return this.#update(
      hostThreadId,
      (current) => {
        if (options.ifProjectId !== undefined && current.projectId !== options.ifProjectId) {
          return null;
        }
        if (options.ifCwd !== undefined && current.cwd !== options.ifCwd) {
          return null;
        }
        const next = applyThreadMetadataPatch(current, patch);
        return sameJson(next, current) ? null : next;
      },
      // Backfilling display hints or migrating a renamed cwd is not new conversation activity.
      Object.keys(patch).every((key) => key === "preview" || key === "cwd"),
    );
  }

  /** Section placements of stored External Threads, in insertion order. */
  async listSectionPlacements(): Promise<StoredSectionPlacementV1[]> {
    this.#requireInitialized();
    return this.#retainedSectionPlacements(this.#sectionPlacements);
  }

  #retainedSectionPlacements(
    placements: readonly StoredSectionPlacementV1[],
  ): StoredSectionPlacementV1[] {
    // A removed Thread's placement still names its successor; Threads anchored to it
    // follow that chain so they keep their position instead of falling to the end.
    const removedSuccessors = new Map<string, string | null>(
      placements
        .filter((placement) => !this.#records.has(placement.hostThreadId))
        .map((placement) => [placement.hostThreadId, placement.beforeThreadId]),
    );
    return placements
      .filter((placement) => this.#records.has(placement.hostThreadId))
      .map((placement) => {
        const next = cloneRecord(placement);
        const visited = new Set<string>();
        while (next.beforeThreadId !== null && removedSuccessors.has(next.beforeThreadId)) {
          if (visited.has(next.beforeThreadId)) {
            next.beforeThreadId = null;
            break;
          }
          visited.add(next.beforeThreadId);
          next.beforeThreadId = removedSuccessors.get(next.beforeThreadId) ?? null;
        }
        return next;
      });
  }

  /** Atomically replaces every section placement; placements of removed Threads are dropped. */
  async replaceSectionPlacements(
    placements: readonly StoredSectionPlacementV1[],
  ): Promise<StoredSectionPlacementV1[]> {
    this.#requireInitialized();
    let result: StoredSectionPlacementV1[] = [];
    await this.#enqueue(async () => {
      // Threads may have been removed while a reorder was awaiting the native move.
      const retained = this.#retainedSectionPlacements(placements);
      try {
        this.#sectionPlacements = await writeSectionPlacementsFile(
          this.#sectionPlacementsPath,
          retained,
        );
      } catch (error) {
        throw new MappingStoreError("IO_ERROR", "Section placements could not be persisted", {
          cause: error,
        });
      }
      result = this.#sectionPlacements.map((placement) => cloneRecord(placement));
    });
    return result;
  }

  /** Local custom Thread section definitions owned by the Host, in creation order. */
  async listSectionDefinitions(): Promise<StoredThreadSection[]> {
    this.#requireInitialized();
    return this.#sectionDefinitions.map((section) => cloneRecord(section));
  }

  /** Atomically appends a local custom Thread section definition. */
  async createSectionDefinition(section: StoredThreadSection): Promise<StoredThreadSection> {
    this.#requireInitialized();
    let created!: StoredThreadSection;
    await this.#enqueue(async () => {
      const next = [...this.#sectionDefinitions, cloneRecord(section)];
      try {
        this.#sectionDefinitions = await writeSectionDefinitionsFile(
          this.#sectionDefinitionsPath,
          next,
        );
      } catch (error) {
        throw new MappingStoreError("IO_ERROR", "Section definition could not be persisted", {
          cause: error,
        });
      }
      const saved = this.#sectionDefinitions.find((entry) => entry.id === section.id);
      if (!saved) {
        throw new MappingStoreError("IO_ERROR", "Section definition could not be persisted");
      }
      created = cloneRecord(saved);
    });
    return created;
  }

  /** Atomically updates a local custom Thread section definition and any placements referencing it. */
  async updateSectionDefinition(
    sectionId: string,
    patch: SectionDefinitionPatch,
  ): Promise<StoredThreadSection | null> {
    this.#requireInitialized();
    let updated: StoredThreadSection | null = null;
    await this.#enqueue(async () => {
      const index = this.#sectionDefinitions.findIndex((entry) => entry.id === sectionId);
      if (index < 0) return;
      const existing = this.#sectionDefinitions[index]!;
      const replacement: StoredThreadSection = {
        id: existing.id,
        name: patch.name,
        appearance: patch.appearance !== undefined ? patch.appearance : existing.appearance,
      };
      const nextDefinitions = this.#sectionDefinitions.map((entry, entryIndex) =>
        entryIndex === index ? replacement : entry,
      );
      let validatedDefinitions: StoredThreadSection[];
      try {
        validatedDefinitions = parseSectionDefinitions({
          formatVersion: 1,
          sections: nextDefinitions,
        });
      } catch (error) {
        throw new MappingStoreError("IO_ERROR", "Section definition could not be persisted", {
          cause: error,
        });
      }
      const savedDefinition = validatedDefinitions[index]!;
      const previousPlacements = this.#sectionPlacements;
      const touchesPlacements = previousPlacements.some(
        (placement) => placement.section.id === sectionId,
      );
      let savedPlacements: StoredSectionPlacementV1[] | undefined;
      if (touchesPlacements) {
        const nextPlacements = previousPlacements
          .filter((placement) => this.#records.has(placement.hostThreadId))
          .map((placement) =>
            placement.section.id === sectionId
              ? { ...placement, section: savedDefinition }
              : placement,
          );
        try {
          savedPlacements = await writeSectionPlacementsFile(
            this.#sectionPlacementsPath,
            nextPlacements,
          );
        } catch (error) {
          throw new MappingStoreError("IO_ERROR", "Section placements could not be persisted", {
            cause: error,
          });
        }
      }
      try {
        this.#sectionDefinitions = await writeSectionDefinitionsFile(
          this.#sectionDefinitionsPath,
          validatedDefinitions,
        );
      } catch (error) {
        if (savedPlacements !== undefined) {
          try {
            this.#sectionPlacements = await writeSectionPlacementsFile(
              this.#sectionPlacementsPath,
              previousPlacements,
            );
          } catch {
            this.#sectionPlacements = savedPlacements;
          }
        }
        throw new MappingStoreError("IO_ERROR", "Section definition could not be persisted", {
          cause: error,
        });
      }
      if (savedPlacements !== undefined) this.#sectionPlacements = savedPlacements;
      updated = cloneRecord(this.#sectionDefinitions[index]!);
    });
    return updated;
  }

  /** Atomically deletes a local custom Thread section definition and prunes placements in it. */
  async deleteSectionDefinition(sectionId: string): Promise<boolean> {
    this.#requireInitialized();
    let deleted = false;
    await this.#enqueue(async () => {
      if (!this.#sectionDefinitions.some((entry) => entry.id === sectionId)) return;
      const nextDefinitions = this.#sectionDefinitions.filter((entry) => entry.id !== sectionId);
      const previousPlacements = this.#sectionPlacements;
      const touchesPlacements = previousPlacements.some(
        (placement) => placement.section.id === sectionId,
      );
      let savedPlacements: StoredSectionPlacementV1[] | undefined;
      if (touchesPlacements) {
        const nextPlacements = previousPlacements.filter(
          (placement) =>
            placement.section.id !== sectionId && this.#records.has(placement.hostThreadId),
        );
        try {
          savedPlacements = await writeSectionPlacementsFile(
            this.#sectionPlacementsPath,
            nextPlacements,
          );
        } catch (error) {
          throw new MappingStoreError("IO_ERROR", "Section placements could not be persisted", {
            cause: error,
          });
        }
      }
      try {
        this.#sectionDefinitions = await writeSectionDefinitionsFile(
          this.#sectionDefinitionsPath,
          nextDefinitions,
        );
      } catch (error) {
        if (savedPlacements !== undefined) {
          try {
            this.#sectionPlacements = await writeSectionPlacementsFile(
              this.#sectionPlacementsPath,
              previousPlacements,
            );
          } catch {
            this.#sectionPlacements = savedPlacements;
          }
        }
        throw new MappingStoreError("IO_ERROR", "Section definition could not be persisted", {
          cause: error,
        });
      }
      if (savedPlacements !== undefined) this.#sectionPlacements = savedPlacements;
      deleted = true;
    });
    return deleted;
  }

  // Private, short-lived text. Never include it in the public Role identity or room records.
  #pendingRoleDirectory(): string {
    return path.join(this.#directory, "pending-official-role-instructions");
  }

  async #loadPendingRoleInstructions(): Promise<void> {
    const directory = this.#pendingRoleDirectory();
    const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const reads = readStartupBatches(
      entries.filter((entry) => entry.endsWith(".txt")),
      async (entry) => {
        const instructions = await readFile(path.join(directory, entry), "utf8");
        return { entry, instructions };
      },
    );
    for await (const { entry, instructions } of reads)
      this.#pendingRoleInstructions.set(entry, instructions);
  }

  getPendingRoleInstructions(threadId: string): string | undefined {
    this.#requireInitialized();
    return this.#pendingRoleInstructions.get(`${encodeURIComponent(threadId)}.txt`);
  }

  async savePendingRoleInstructions(threadId: string, text: string): Promise<void> {
    this.#requireInitialized();
    const entry = `${encodeURIComponent(threadId)}.txt`;
    const directory = this.#pendingRoleDirectory();
    await mkdir(directory, { recursive: true });
    await createLockFile(path.join(directory, entry), text);
    this.#pendingRoleInstructions.set(entry, text);
  }

  async removePendingRoleInstructions(threadId: string): Promise<void> {
    this.#requireInitialized();
    const entry = `${encodeURIComponent(threadId)}.txt`;
    if (!this.#pendingRoleInstructions.has(entry)) return;
    await rm(path.join(this.#pendingRoleDirectory(), entry), { force: true });
    this.#pendingRoleInstructions.delete(entry);
  }

  #officialRoleSnapshotPath(threadId: string): string {
    return path.join(
      this.#directory,
      "official-role-snapshots",
      `${encodeURIComponent(threadId)}.json`,
    );
  }

  async #loadOfficialRoleSnapshots(): Promise<void> {
    const directory = path.join(this.#directory, "official-role-snapshots");
    const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json"));
    const reads = readStartupBatches(jsonEntries, async (entry) => {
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
        return { threadId, snapshot: deepFreeze(threadRoleSnapshotSchema.parse(JSON.parse(text))) };
      } catch (error) {
        this.#diagnose?.(`${file}: ${String(error)}`);
        return null;
      }
    });
    for await (const entry of reads) {
      if (entry) this.#officialRoleSnapshots.set(entry.threadId, entry.snapshot);
    }
  }

  async getOfficialRoleSnapshot(threadId: string): Promise<ThreadRoleSnapshot | null> {
    this.#requireInitialized();
    const snapshot = this.#officialRoleSnapshots.get(threadId);
    return snapshot ? { ...snapshot } : null;
  }

  async saveOfficialRoleSnapshot(threadId: string, snapshot: ThreadRoleSnapshot): Promise<void> {
    this.#requireInitialized();
    const parsed = deepFreeze(threadRoleSnapshotSchema.parse(snapshot));
    const file = this.#officialRoleSnapshotPath(threadId);
    await mkdir(path.dirname(file), { recursive: true });
    // Publish exclusively, with no replace path for an existing snapshot.
    await createLockFile(file, `${JSON.stringify(parsed)}\n`);
    this.#officialRoleSnapshots.set(threadId, parsed);
  }

  async removeOfficialRoleSnapshot(threadId: string): Promise<void> {
    this.#requireInitialized();
    await this.removePendingRoleInstructions(threadId);
    this.#officialRoleSnapshots.delete(threadId);
    await rm(this.#officialRoleSnapshotPath(threadId), { force: true });
  }

  async listOfficialRoleSnapshots(): Promise<Map<string, ThreadRoleSnapshot>> {
    this.#requireInitialized();
    const snapshots = new Map<string, ThreadRoleSnapshot>();
    for (const [threadId, snapshot] of this.#officialRoleSnapshots) {
      snapshots.set(threadId, { ...snapshot });
    }
    return snapshots;
  }

  async listGroupRooms(): Promise<GroupRoom[]> {
    this.#requireInitialized();
    return this.#groupRooms.list();
  }

  /** Like listGroupRooms, but throws when any room file exists and cannot be read or parsed. */
  async listGroupRoomsStrict(): Promise<GroupRoom[]> {
    this.#requireInitialized();
    return this.#groupRooms.listStrict();
  }

  async listGroupRoomIds(): Promise<string[]> {
    this.#requireInitialized();
    return this.#groupRooms.listIds();
  }

  async getGroupRoom(roomId: string): Promise<GroupRoom | null> {
    this.#requireInitialized();
    return this.#groupRooms.get(roomId);
  }

  /** Like getGroupRoom, but throws when the room file exists and cannot be read or parsed. */
  async getGroupRoomStrict(roomId: string): Promise<GroupRoom | null> {
    this.#requireInitialized();
    return this.#groupRooms.getStrict(roomId);
  }

  async saveGroupRoom(room: GroupRoom): Promise<GroupRoom> {
    this.#requireInitialized();
    return this.#enqueue(() => this.#groupRooms.save(room));
  }

  async deleteGroupRoom(roomId: string): Promise<boolean> {
    this.#requireInitialized();
    return this.#enqueue(() => this.#groupRooms.delete(roomId));
  }

  /** Appends a caller-assigned sequence. Room metadata is written separately via saveGroupRoom. */
  async appendGroupMessage(message: GroupMessage): Promise<GroupMessage> {
    this.#requireInitialized();
    return this.#enqueue(() => this.#groupRooms.appendMessage(message));
  }

  /** Returns the latest matching page in ascending sequence order. */
  async readGroupMessages(
    roomId: string,
    options?: ReadGroupMessagesOptions,
  ): Promise<{ messages: GroupMessage[]; hasMore: boolean }> {
    this.#requireInitialized();
    return this.#groupRooms.readMessages(roomId, options);
  }

  async readFormerGroupSeatThreads(
    room: GroupRoom,
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, readonly HostThreadId[]>> {
    this.#requireInitialized();
    return this.#groupRooms.readFormerSeatThreads(room, signal);
  }

  async readGroupMemory(roomId: string): Promise<string> {
    this.#requireInitialized();
    return this.#groupRooms.readMemory(roomId);
  }

  async writeGroupMemory(roomId: string, content: string): Promise<string> {
    this.#requireInitialized();
    return this.#enqueue(() => this.#groupRooms.writeMemory(roomId, content));
  }

  /** Lists all persisted handoff relationships (official Codex and External Harness Targets). */
  async listThreadHandoffs(): Promise<StoredThreadHandoffV1[]> {
    this.#requireInitialized();
    return [...this.#threadHandoffs.entries()].map(([targetThreadId, handoff]) => ({
      targetThreadId,
      handoff: cloneRecord(handoff),
    }));
  }

  /** Persisted handoff metadata for a target Thread (official Codex or External Harness). */
  async getThreadHandoff(targetThreadId: HostThreadId): Promise<ThreadHandoffMetadata | null> {
    this.#requireInitialized();
    const handoff = this.#threadHandoffs.get(targetThreadId);
    return handoff ? cloneRecord(handoff) : null;
  }

  /** Atomically persists handoff metadata for a target Thread without mutating Thread records. */
  async saveThreadHandoff(
    targetThreadId: HostThreadId,
    handoff: ThreadHandoffMetadata,
  ): Promise<ThreadHandoffMetadata> {
    this.#requireInitialized();
    let result: ThreadHandoffMetadata | undefined;
    await this.#enqueue(async () => {
      const next = new Map(this.#threadHandoffs);
      next.set(targetThreadId, cloneRecord(handoff));
      try {
        this.#threadHandoffs = await writeThreadHandoffsFile(this.#threadHandoffsPath, next);
      } catch (error) {
        throw new MappingStoreError("IO_ERROR", "Thread handoff metadata could not be persisted", {
          cause: error,
        });
      }
      result = this.#threadHandoffs.get(targetThreadId);
    });
    if (!result) throw new MappingStoreError("IO_ERROR", "Thread handoff write produced no result");
    return cloneRecord(result);
  }

  /** Removes persisted handoff metadata for a target Thread, if present. */
  async removeThreadHandoff(targetThreadId: HostThreadId): Promise<void> {
    this.#requireInitialized();
    await this.#enqueue(async () => {
      if (!this.#threadHandoffs.has(targetThreadId)) return;
      const next = new Map(this.#threadHandoffs);
      next.delete(targetThreadId);
      try {
        this.#threadHandoffs = await writeThreadHandoffsFile(this.#threadHandoffsPath, next);
      } catch (error) {
        throw new MappingStoreError("IO_ERROR", "Thread handoff metadata could not be persisted", {
          cause: error,
        });
      }
    });
  }

  async removeProvisional(hostThreadId: HostThreadId): Promise<void> {
    this.#requireInitialized();
    await this.#enqueueThread(hostThreadId, async () => {
      const record = this.#records.get(hostThreadId);
      if (record?.state === "ready") {
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "Ready Thread cannot be removed as provisional",
        );
      }
      await this.#remove(hostThreadId);
    });
  }

  /** Native Sessions that an existing or former Thread of this Harness moved on from. */
  supersededNativeSessionIds(harnessId: HarnessId): string[] {
    this.#requireInitialized();
    return this.#supersededSessions
      .filter((session) => session.harnessId === harnessId)
      .map(({ nativeSessionId }) => nativeSessionId);
  }

  /**
   * Remember the Native Session a Thread just left. Best effort by design: the replacement is
   * already committed, and a lost entry only lets the old Session reappear as an import candidate.
   */
  async #recordSuperseded(
    previous: NativeSessionRef,
    replaced: StoredThreadRecordV1,
  ): Promise<void> {
    const current = replaced.nativeSessionRef?.nativeSessionId;
    if (!current || current === previous.nativeSessionId) return;
    const same = (session: StoredSupersededSessionV1, nativeSessionId: string) =>
      session.harnessId === previous.harnessId && session.nativeSessionId === nativeSessionId;
    await this.#enqueue(async () => {
      this.#supersededSessions = await writeSupersededSessionsFile(this.#supersededSessionsPath, [
        // A Session a Thread returned to is current again, and a repeated entry moves to the end.
        ...this.#supersededSessions.filter(
          (session) => !same(session, current) && !same(session, previous.nativeSessionId),
        ),
        {
          harnessId: previous.harnessId,
          nativeSessionId: previous.nativeSessionId,
          hostThreadId: replaced.hostThreadId,
          supersededAt: this.#now().toISOString(),
        },
      ]);
    }).catch(() => undefined);
  }

  async removeThread(hostThreadId: HostThreadId): Promise<void> {
    this.#requireInitialized();
    await this.#enqueueThread(hostThreadId, () => this.#remove(hostThreadId));
  }

  async #remove(hostThreadId: HostThreadId): Promise<void> {
    const current = await this.#loadRecord(hostThreadId, false);
    if (!current) return;
    await rm(this.#recordPath(hostThreadId), { force: true });
    try {
      await rm(this.#backupPath(hostThreadId), { force: true });
      // Metadata is removed last so any failed unlink leaves it intact.
      await rm(this.#metadataPath(hostThreadId), { force: true });
    } catch (error) {
      // Startup discovers Threads by their primary record, not by orphan auxiliary files.
      await this.#replaceFile(this.#recordPath(hostThreadId), current, false);
      throw error;
    }
    this.#unindexRecord(current);
    this.#records.delete(hostThreadId);
    this.#summariesSnapshot = null;
    this.#hasTurnMappings.delete(hostThreadId);
    this.#turnMappingsCache.delete(hostThreadId);
    if (this.#threadHandoffs.has(hostThreadId)) {
      await this.#enqueue(async () => {
        if (!this.#threadHandoffs.has(hostThreadId)) return;
        const next = new Map(this.#threadHandoffs);
        next.delete(hostThreadId);
        try {
          this.#threadHandoffs = await writeThreadHandoffsFile(this.#threadHandoffsPath, next);
        } catch {
          // Retain the in-memory entry when disk persistence fails so removal can be retried.
        }
      });
    }
  }

  async close(): Promise<void> {
    while (true) {
      const pending = [this.#globalWriteTail, ...this.#threadWriteTails.values()];
      await Promise.all(pending);
      if (this.#threadWriteTails.size === 0) break;
    }
    this.#initialized = false;
    this.#turnMappingsCache.clear();
    try {
      const current = JSON.parse(await readFile(this.#lockPath, "utf8")) as Partial<LockRecord>;
      if (current.instanceId === this.#instanceId) await rm(this.#lockPath, { force: true });
    } catch {
      // Lock cleanup is best effort; the next owner validates the recorded pid.
    }
  }

  async #update(
    hostThreadId: HostThreadId,
    change: (current: StoredThreadRecordV1) => StoredThreadRecordV1 | null,
    preserveUpdatedAt:
      boolean | ((current: StoredThreadRecordV1, next: StoredThreadRecordV1) => boolean) = false,
    mode?: "antigravityBoundaryRepair",
  ): Promise<StoredThreadRecordV1> {
    this.#requireInitialized();
    let result: StoredThreadRecordV1 | null = null;
    await this.#enqueueThread(hostThreadId, async () => {
      const current = await this.#loadRecord(hostThreadId);
      if (!current)
        throw new MappingStoreError("THREAD_NOT_FOUND", "External Thread was not found");
      const changed = change(cloneRecord(current));
      if (!changed) {
        result = cloneRecord(current);
        return;
      }
      const preserve =
        typeof preserveUpdatedAt === "function"
          ? preserveUpdatedAt(current, changed)
          : preserveUpdatedAt;
      const next = storedThreadRecordV1Schema.parse({
        ...changed,
        revision: current.revision + 1,
        updatedAt: preserve ? current.updatedAt : this.#now().toISOString(),
      }) as StoredThreadRecordV1;
      const allowOwn = mode === "antigravityBoundaryRepair";
      for (
        let blocker = this.#findConflictingInflight(next, hostThreadId, allowOwn);
        blocker !== undefined;
        blocker = this.#findConflictingInflight(next, hostThreadId, allowOwn)
      ) {
        const tail = this.#threadWriteTails.get(blocker);
        if (!tail) break;
        await tail;
      }
      this.#validateGlobal(next, hostThreadId, allowOwn);
      const reservation = this.#reserveGlobal(next);
      try {
        await this.#replaceFile(this.#recordPath(hostThreadId), next, true);
        const metadata = threadMetadataOf(next);
        if (!sameJson(threadMetadataOf(current), metadata)) {
          // Only a metadata patch changes metadata, and it changes nothing else in the record
          // besides Revision and updatedAt. Restoring the previous record therefore makes a failed
          // metadata write leave disk equal to memory; the metadata file itself is replaced atomically.
          try {
            await this.#writeMetadataFile(hostThreadId, metadata);
          } catch (error) {
            await this.#replaceFile(this.#recordPath(hostThreadId), current, false).catch(
              () => undefined,
            );
            throw error;
          }
        }
        this.#unindexRecord(current);
        this.#storeRecord(next);
        this.#indexRecord(next);
        result = cloneRecord(next);
      } finally {
        this.#releaseGlobal(reservation);
      }
    });
    if (!result) throw new MappingStoreError("IO_ERROR", "Thread update produced no result");
    return result;
  }

  #mergeMappings(
    current: StoredTurnMappingV1[],
    updates: StoredTurnMappingV1[],
  ): StoredTurnMappingV1[] {
    const merged = current.map((mapping) => ({ ...mapping }));
    const byHost = new Map(merged.map((mapping) => [mapping.hostTurnId, mapping] as const));
    const byNative = new Map(merged.map((mapping) => [nativeTurnKey(mapping), mapping] as const));
    for (const update of updates) {
      const hostMatch = byHost.get(update.hostTurnId);
      const nativeMatch = byNative.get(nativeTurnKey(update));
      if (hostMatch || nativeMatch) {
        if (!hostMatch || hostMatch !== nativeMatch) {
          throw new MappingStoreError("MAPPING_CONFLICT", "Turn identity mapping conflicts");
        }
        if (!sameJson(hostMatch.nativeTurnRef, update.nativeTurnRef)) {
          throw new MappingStoreError("MAPPING_CONFLICT", "Host Turn maps to another Native Turn");
        }
        if (
          hostMatch.nativeCheckpointRef &&
          update.nativeCheckpointRef &&
          !sameJson(hostMatch.nativeCheckpointRef, update.nativeCheckpointRef)
        ) {
          throw new MappingStoreError("MAPPING_CONFLICT", "Fork Checkpoint identity changed");
        }
        if (!hostMatch.nativeCheckpointRef && update.nativeCheckpointRef) {
          hostMatch.nativeCheckpointRef = update.nativeCheckpointRef;
        }
        if (update.liveOutcome) hostMatch.liveOutcome ??= update.liveOutcome;
        continue;
      }
      const added = { ...update };
      merged.push(added);
      byHost.set(added.hostTurnId, added);
      byNative.set(nativeTurnKey(added), added);
    }
    return merged;
  }

  async #writeNew(record: StoredThreadRecordV1): Promise<void> {
    for (
      let blocker = this.#findConflictingInflight(record, null);
      blocker !== undefined;
      blocker = this.#findConflictingInflight(record, null)
    ) {
      const tail = this.#threadWriteTails.get(blocker);
      if (!tail) break;
      await tail;
    }
    this.#validateGlobal(record, null);
    const reservation = this.#reserveGlobal(record);
    try {
      // Publish placement metadata first. A crash may leave an orphan sidecar
      // (initialize removes it), never an admitted Thread missing its project metadata.
      const metadata = threadMetadataOf(record);
      if (metadata) await this.#writeMetadataFile(record.hostThreadId, metadata);
      try {
        await this.#replaceFile(this.#recordPath(record.hostThreadId), record, false);
      } catch (error) {
        if (metadata)
          await rm(this.#metadataPath(record.hostThreadId), { force: true }).catch(() => undefined);
        throw error;
      }
      this.#storeRecord(record);
      this.#indexRecord(record);
    } finally {
      this.#releaseGlobal(reservation);
    }
  }

  async #replaceFile(
    target: string,
    record: StoredThreadRecordV1,
    preserveBackup: boolean,
  ): Promise<void> {
    const temp = `${target}.tmp-${randomUUID()}`;
    let handle: FileHandle | null = null;
    try {
      await this.#beforeReplace?.(cloneRecord(record));
      handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
      await handle.writeFile(`${JSON.stringify(withoutThreadMetadata(record), null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      if (preserveBackup && (await exists(target))) {
        await copyFile(target, this.#backupPath(record.hostThreadId));
      }
      await rename(temp, target);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      if (error instanceof MappingStoreError) throw error;
      throw new MappingStoreError("IO_ERROR", "Mapping Store atomic replacement failed", {
        cause: error,
      });
    }
  }

  /** Atomically patches owned metadata fields, retaining unknown fields on disk. */
  async #writeMetadataFile(
    hostThreadId: HostThreadId,
    metadata: StoredThreadMetadataV1 | null,
  ): Promise<void> {
    const target = this.#metadataPath(hostThreadId);
    const temp = `${target}.tmp-${randomUUID()}`;
    let handle: FileHandle | null = null;
    try {
      const retained = Object.fromEntries(
        Object.entries((await this.#readMetadata(hostThreadId)) ?? {}).filter(
          ([name]) => !["formatVersion", "hostThreadId", ...THREAD_METADATA_FIELDS].includes(name),
        ),
      );
      if (!metadata && Object.keys(retained).length === 0) {
        await rm(target, { force: true });
        return;
      }
      const next = { ...retained, formatVersion: 1, hostThreadId, ...metadata };
      handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
      await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temp, target);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      throw new MappingStoreError("IO_ERROR", "Thread metadata atomic replacement failed", {
        cause: error,
      });
    }
  }

  async #readMetadataText(hostThreadId: HostThreadId): Promise<string | null> {
    try {
      return await readFile(this.#metadataPath(hostThreadId), "utf8");
    } catch (error) {
      if (systemErrorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  /** Quarantine invalid metadata in the serial recovery pass. */
  async #parseMetadata(
    hostThreadId: HostThreadId,
    text: string | null,
  ): Promise<StoredThreadMetadataV1 | null> {
    if (text === null) return null;
    try {
      const parsed = storedThreadMetadataV1Schema.parse(JSON.parse(text));
      if (parsed.hostThreadId !== hostThreadId) throw new Error("Thread ID mismatch");
      return parsed;
    } catch {
      await rename(
        this.#metadataPath(hostThreadId),
        path.join(
          this.#quarantineDirectory,
          `${hostThreadId}.json.${this.#now().getTime()}.invalid-metadata`,
        ),
      ).catch(() => undefined);
      return null;
    }
  }

  async #readMetadata(hostThreadId: HostThreadId): Promise<StoredThreadMetadataV1 | null> {
    return this.#parseMetadata(hostThreadId, await this.#readMetadataText(hostThreadId));
  }

  async #replaceDelegationFile(record: StoredDelegationRecordV1): Promise<void> {
    const target = this.#delegationPath(record.delegationId);
    const temp = `${target}.tmp-${randomUUID()}`;
    let handle: FileHandle | null = null;
    try {
      handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temp, target);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      if (error instanceof MappingStoreError) throw error;
      throw new MappingStoreError("IO_ERROR", "Delegation atomic replacement failed", {
        cause: error,
      });
    }
  }

  async #readRecord(file: string, expectedName: string): Promise<StoredThreadRecordV1> {
    const parsed = storedThreadRecordV1Schema.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!parsed.success) {
      throw new MappingStoreError("INVALID_RECORD", "Mapping Store record is invalid", {
        cause: parsed.error,
      });
    }
    if (`${parsed.data.hostThreadId}.json` !== expectedName) {
      throw new MappingStoreError(
        "INVALID_RECORD",
        "Mapping Store filename does not match Thread ID",
      );
    }
    return parsed.data as StoredThreadRecordV1;
  }

  async #readStartupThread(name: string, activeGroupThreadIds: ReadonlySet<HostThreadId>) {
    const primary = path.join(this.#threadsDirectory, name);
    const record = await this.#readRecord(primary, name).catch(() => null);
    const metadataText =
      record && !isAbandonedProvisionalThread(record, activeGroupThreadIds)
        ? await this.#readMetadataText(record.hostThreadId)
        : null;
    return { name, record, metadataText };
  }

  async #cleanupResidue(): Promise<void> {
    const [threadNames, delegationNames, handoffNames, sectionNames, rootNames, metadataNames] =
      await Promise.all([
        readdir(this.#threadsDirectory),
        readdir(this.#delegationsDirectory),
        readdir(this.#handoffsDirectory),
        readdir(this.#sectionsDirectory),
        readdir(this.#directory),
        readdir(this.#metadataDirectory),
      ]);
    await Promise.all([
      ...threadNames
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.#threadsDirectory, name), { force: true })),
      ...delegationNames
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.#delegationsDirectory, name), { force: true })),
      ...handoffNames
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.#handoffsDirectory, name), { force: true })),
      ...sectionNames
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.#sectionsDirectory, name), { force: true })),
      ...metadataNames
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.#metadataDirectory, name), { force: true })),
      // Stale locks renamed aside by older releases are no longer needed.
      ...rootNames
        .filter((name) => name.startsWith(`${path.basename(this.#lockPath)}.stale-`))
        .map((name) => rm(path.join(this.#directory, name), { force: true })),
    ]);
  }

  async #acquireLock(): Promise<void> {
    const attempt = async (): Promise<void> => {
      const lock: LockRecord = {
        pid: process.pid,
        instanceId: this.#instanceId,
        startedAt: this.#now().toISOString(),
        executablePath: process.execPath,
        ...currentLockIdentity(),
      };
      return createLockFile(this.#lockPath, `${JSON.stringify(lock)}\n`);
    };
    try {
      await attempt();
      return;
    } catch (error) {
      if (systemErrorCode(error) !== "EEXIST") throw error;
    }
    let existing: Partial<LockRecord> = {};
    const inspected = await readFile(this.#lockPath, "utf8").catch(() => null);
    try {
      existing = JSON.parse(inspected ?? "") as Partial<LockRecord>;
    } catch {
      // An invalid lock cannot prove a live owner and is treated as stale.
    }
    if (typeof existing.pid === "number" && lockOwnerIsLive(existing)) {
      throw new MappingStoreError(
        "STORE_LOCKED",
        `Another codexhost process owns Mapping Store at ${this.#directory} (owner PID ${existing.pid}; startedAt: ${typeof existing.startedAt === "string" ? existing.startedAt : "unknown"})`,
      );
    }
    try {
      if (inspected !== null) {
        await removeStaleLock(this.#lockPath, inspected);
      }
      await attempt();
    } catch (error) {
      throw new MappingStoreError("STORE_LOCKED", "Mapping Store lock could not be acquired", {
        cause: error,
      });
    }
  }

  #findConflictingInflight(
    record: StoredThreadRecordV1,
    replacing: HostThreadId | null,
    allowOwnNativeTurnRekeys = false,
  ): HostThreadId | undefined {
    const createBlocker = this.#inflightCreateRequests.get(record.createRequestId);
    if (createBlocker && createBlocker !== replacing) return createBlocker;
    if (record.nativeSessionRef && !record.subagent) {
      const sessionBlocker = this.#inflightNativeSessions.get(
        nativeSessionKey(record.nativeSessionRef),
      );
      if (sessionBlocker && sessionBlocker !== replacing) return sessionBlocker;
    }
    for (const mapping of record.turnMappings) {
      const hostBlocker = this.#inflightHostTurns.get(mapping.hostTurnId);
      if (hostBlocker && hostBlocker !== replacing) return hostBlocker;
      const nativeBlockerTurn = this.#inflightNativeTurns.get(nativeTurnKey(mapping));
      if (nativeBlockerTurn && nativeBlockerTurn !== mapping.hostTurnId) {
        const owner = this.#inflightHostTurns.get(nativeBlockerTurn);
        if (owner && !(allowOwnNativeTurnRekeys && owner === replacing)) return owner;
      }
    }
    return undefined;
  }
  #validateGlobal(
    record: StoredThreadRecordV1,
    replacing: HostThreadId | null,
    allowOwnNativeTurnRekeys = false,
  ): void {
    const duplicateCreate =
      this.#createRequests.get(record.createRequestId) ??
      this.#inflightCreateRequests.get(record.createRequestId);
    if (duplicateCreate && duplicateCreate !== replacing) {
      throw new MappingStoreError("DUPLICATE_CREATE_REQUEST", "Create request is already stored");
    }
    if (record.nativeSessionRef && !record.subagent) {
      const key = nativeSessionKey(record.nativeSessionRef);
      const duplicateSession =
        this.#nativeSessions.get(key) ?? this.#inflightNativeSessions.get(key);
      if (duplicateSession && duplicateSession !== replacing) {
        throw new MappingStoreError("DUPLICATE_NATIVE_SESSION", "Native Session is already mapped");
      }
    }
    for (const mapping of record.turnMappings) {
      const duplicateHostTurn =
        this.#hostTurns.get(mapping.hostTurnId) ?? this.#inflightHostTurns.get(mapping.hostTurnId);
      if (duplicateHostTurn && duplicateHostTurn !== replacing) {
        throw new MappingStoreError("MAPPING_CONFLICT", "Host Turn is already mapped");
      }
      const nKey = nativeTurnKey(mapping);
      const duplicateNativeTurn =
        this.#nativeTurns.get(nKey) ?? this.#inflightNativeTurns.get(nKey);
      if (
        duplicateNativeTurn &&
        duplicateNativeTurn !== mapping.hostTurnId &&
        !(
          allowOwnNativeTurnRekeys &&
          (this.#hostTurns.get(duplicateNativeTurn) ??
            this.#inflightHostTurns.get(duplicateNativeTurn)) === replacing
        )
      ) {
        throw new MappingStoreError("MAPPING_CONFLICT", "Native Turn is already mapped");
      }
    }
  }

  #reserveGlobal(record: StoredThreadRecordV1): GlobalIndexReservation {
    const createRequestId = this.#inflightCreateRequests.has(record.createRequestId)
      ? null
      : record.createRequestId;
    if (createRequestId !== null) {
      this.#inflightCreateRequests.set(createRequestId, record.hostThreadId);
    }
    let sessionKey: string | null = null;
    if (record.nativeSessionRef && !record.subagent) {
      const candidate = nativeSessionKey(record.nativeSessionRef);
      if (!this.#inflightNativeSessions.has(candidate)) {
        this.#inflightNativeSessions.set(candidate, record.hostThreadId);
        sessionKey = candidate;
      }
    }
    const hostTurnIds: HostTurnId[] = [];
    const nativeTurnKeys: string[] = [];
    for (const mapping of record.turnMappings) {
      if (!this.#inflightHostTurns.has(mapping.hostTurnId)) {
        this.#inflightHostTurns.set(mapping.hostTurnId, record.hostThreadId);
        hostTurnIds.push(mapping.hostTurnId);
      }
      const key = nativeTurnKey(mapping);
      if (!this.#inflightNativeTurns.has(key)) {
        this.#inflightNativeTurns.set(key, mapping.hostTurnId);
        nativeTurnKeys.push(key);
      }
    }
    return {
      createRequestId,
      nativeSessionKey: sessionKey,
      hostTurnIds,
      nativeTurnKeys,
    };
  }

  #releaseGlobal(reservation: GlobalIndexReservation): void {
    if (reservation.createRequestId !== null) {
      this.#inflightCreateRequests.delete(reservation.createRequestId);
    }
    if (reservation.nativeSessionKey !== null) {
      this.#inflightNativeSessions.delete(reservation.nativeSessionKey);
    }
    for (const hostTurnId of reservation.hostTurnIds) {
      this.#inflightHostTurns.delete(hostTurnId);
    }
    for (const key of reservation.nativeTurnKeys) {
      this.#inflightNativeTurns.delete(key);
    }
  }

  #setSummary(hostThreadId: HostThreadId, record: StoredThreadRecordV1): void {
    this.#records.set(hostThreadId, toThreadSummary(record));
    this.#summariesSnapshot = null;
  }

  #setDelegation(delegationId: HostThreadId, record: StoredDelegationRecordV1): void {
    this.#delegations.set(delegationId, deepFreeze(record));
    this.#delegationsSnapshot = null;
  }

  #storeRecord(record: StoredThreadRecordV1): void {
    this.#setSummary(record.hostThreadId, record);
    if (record.turnMappings.length > 0) {
      this.#hasTurnMappings.add(record.hostThreadId);
      this.#setCachedTurnMappings(record.hostThreadId, record.turnMappings);
    } else {
      this.#hasTurnMappings.delete(record.hostThreadId);
      this.#turnMappingsCache.delete(record.hostThreadId);
    }
  }

  #setCachedTurnMappings(hostThreadId: HostThreadId, turnMappings: StoredTurnMappingV1[]): void {
    this.#turnMappingsCache.delete(hostThreadId);
    this.#turnMappingsCache.set(hostThreadId, turnMappings);
    while (this.#turnMappingsCache.size > MAX_CACHED_TURN_MAPPING_THREADS) {
      const oldest = this.#turnMappingsCache.keys().next().value;
      if (oldest === undefined) break;
      this.#turnMappingsCache.delete(oldest);
    }
  }

  async #readTurnMappingsFromDisk(
    hostThreadId: HostThreadId,
  ): Promise<{ revision: number; turnMappings: StoredTurnMappingV1[] }> {
    const fileName = `${hostThreadId}.json`;
    const parsed = await this.#readRecord(this.#recordPath(hostThreadId), fileName);
    return { revision: parsed.revision, turnMappings: parsed.turnMappings };
  }

  async #loadRecord(
    hostThreadId: HostThreadId,
    promoteCache = true,
    syncWrites = false,
  ): Promise<StoredThreadRecordV1 | null> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const summary = this.#records.get(hostThreadId);
      if (!summary) return null;
      if (!this.#hasTurnMappings.has(hostThreadId)) {
        return hydrateRecord(summary, []);
      }
      const cached = this.#turnMappingsCache.get(hostThreadId);
      if (cached !== undefined) {
        if (promoteCache) this.#setCachedTurnMappings(hostThreadId, cached);
        return hydrateRecord(summary, cached);
      }
      if (syncWrites) {
        await this.#threadWriteTails.get(hostThreadId);
        const afterWrite = this.#records.get(hostThreadId);
        if (!afterWrite) return null;
        if (afterWrite !== summary) continue;
        const cachedAfterWrite = this.#turnMappingsCache.get(hostThreadId);
        if (cachedAfterWrite !== undefined) {
          if (promoteCache) this.#setCachedTurnMappings(hostThreadId, cachedAfterWrite);
          return hydrateRecord(afterWrite, cachedAfterWrite);
        }
      }
      let loaded: { revision: number; turnMappings: StoredTurnMappingV1[] };
      try {
        loaded = await this.#readTurnMappingsFromDisk(hostThreadId);
      } catch (error) {
        if (syncWrites && systemErrorCode(error) === "ENOENT") {
          await this.#threadWriteTails.get(hostThreadId);
          if (!this.#records.has(hostThreadId)) return null;
          if (attempt < 3) continue;
        }
        throw error;
      }
      const current = this.#records.get(hostThreadId);
      if (!current) return null;
      if (current !== summary) continue;
      if (loaded.revision !== current.revision) {
        if (syncWrites && attempt < 3) {
          await this.#threadWriteTails.get(hostThreadId);
          continue;
        }
        throw new MappingStoreError(
          "IO_ERROR",
          "Mapping Store record revision mismatch while loading Turn mappings",
        );
      }
      if (promoteCache) this.#setCachedTurnMappings(hostThreadId, loaded.turnMappings);
      return hydrateRecord(current, loaded.turnMappings);
    }
    const summary = this.#records.get(hostThreadId);
    if (!summary) return null;
    if (!this.#hasTurnMappings.has(hostThreadId)) return hydrateRecord(summary, []);
    const cached = this.#turnMappingsCache.get(hostThreadId);
    if (cached !== undefined) return hydrateRecord(summary, cached);
    if (syncWrites) {
      await this.#threadWriteTails.get(hostThreadId);
      const afterWrite = this.#records.get(hostThreadId);
      if (!afterWrite) return null;
      const cachedAfterWrite = this.#turnMappingsCache.get(hostThreadId);
      if (cachedAfterWrite !== undefined) return hydrateRecord(afterWrite, cachedAfterWrite);
    }
    const loaded = await this.#readTurnMappingsFromDisk(hostThreadId);
    const current = this.#records.get(hostThreadId);
    if (!current) return null;
    if (loaded.revision !== current.revision) {
      throw new MappingStoreError(
        "IO_ERROR",
        "Mapping Store record revision mismatch while loading Turn mappings",
      );
    }
    if (current === summary && promoteCache) {
      this.#setCachedTurnMappings(hostThreadId, loaded.turnMappings);
    }
    return hydrateRecord(current, loaded.turnMappings);
  }

  #clearIndexes(): void {
    this.#createRequests.clear();
    this.#delegationRequests.clear();
    this.#delegationChildren.clear();
    this.#nativeSessions.clear();
    this.#subagentsByParent.clear();
    this.#hostTurns.clear();
    this.#nativeTurns.clear();
  }

  #indexDelegation(delegation: StoredDelegationRecordV1): void {
    if (this.#delegationChildren.has(delegation.childHostThreadId)) {
      throw new MappingStoreError("MAPPING_CONFLICT", "Delegation child Thread is duplicated");
    }
    if (delegation.requestId && this.#delegationRequests.has(delegation.requestId)) {
      throw new MappingStoreError("MAPPING_CONFLICT", "Delegation Request ID is duplicated");
    }
    this.#delegationChildren.set(delegation.childHostThreadId, delegation.delegationId);
    if (delegation.requestId) {
      this.#delegationRequests.set(delegation.requestId, delegation.delegationId);
    }
  }

  #unindexDelegation(delegation: StoredDelegationRecordV1): void {
    if (this.#delegationChildren.get(delegation.childHostThreadId) === delegation.delegationId) {
      this.#delegationChildren.delete(delegation.childHostThreadId);
    }
    if (
      delegation.requestId &&
      this.#delegationRequests.get(delegation.requestId) === delegation.delegationId
    ) {
      this.#delegationRequests.delete(delegation.requestId);
    }
  }

  #indexRecord(record: StoredThreadRecordV1): void {
    this.#createRequests.set(record.createRequestId, record.hostThreadId);
    if (record.nativeSessionRef && !record.subagent) {
      this.#nativeSessions.set(nativeSessionKey(record.nativeSessionRef), record.hostThreadId);
    }
    if (record.subagent) {
      let children = this.#subagentsByParent.get(record.subagent.parentHostThreadId);
      if (!children) {
        children = new Set();
        this.#subagentsByParent.set(record.subagent.parentHostThreadId, children);
      }
      children.add(record.hostThreadId);
    }
    for (const mapping of record.turnMappings) {
      this.#hostTurns.set(mapping.hostTurnId, record.hostThreadId);
      this.#nativeTurns.set(nativeTurnKey(mapping), mapping.hostTurnId);
    }
  }

  #unindexRecord(record: StoredThreadRecordV1): void {
    if (this.#createRequests.get(record.createRequestId) === record.hostThreadId) {
      this.#createRequests.delete(record.createRequestId);
    }
    if (record.nativeSessionRef && !record.subagent) {
      const key = nativeSessionKey(record.nativeSessionRef);
      if (this.#nativeSessions.get(key) === record.hostThreadId) {
        this.#nativeSessions.delete(key);
      }
    }
    if (record.subagent) {
      const children = this.#subagentsByParent.get(record.subagent.parentHostThreadId);
      if (children) {
        children.delete(record.hostThreadId);
        if (children.size === 0) {
          this.#subagentsByParent.delete(record.subagent.parentHostThreadId);
        }
      }
    }
    for (const mapping of record.turnMappings) {
      if (this.#hostTurns.get(mapping.hostTurnId) === record.hostThreadId) {
        this.#hostTurns.delete(mapping.hostTurnId);
      }
      const key = nativeTurnKey(mapping);
      if (this.#nativeTurns.get(key) === mapping.hostTurnId) {
        this.#nativeTurns.delete(key);
      }
    }
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#globalWriteTail.then(operation);
    this.#globalWriteTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #enqueueThread<T>(hostThreadId: HostThreadId, operation: () => Promise<T>): Promise<T> {
    const previous = this.#threadWriteTails.get(hostThreadId) ?? Promise.resolve();
    const next = previous.then(operation);
    const settled = next.then(
      () => {
        if (this.#threadWriteTails.get(hostThreadId) === settled) {
          this.#threadWriteTails.delete(hostThreadId);
        }
      },
      () => {
        if (this.#threadWriteTails.get(hostThreadId) === settled) {
          this.#threadWriteTails.delete(hostThreadId);
        }
      },
    );
    this.#threadWriteTails.set(hostThreadId, settled);
    return next;
  }

  #recordPath(hostThreadId: HostThreadId): string {
    return path.join(this.#threadsDirectory, `${hostThreadId}.json`);
  }

  #delegationPath(delegationId: HostThreadId): string {
    return path.join(this.#delegationsDirectory, `${delegationId}.json`);
  }

  get #sectionPlacementsPath(): string {
    return path.join(this.#sectionsDirectory, "placements.json");
  }

  get #sectionDefinitionsPath(): string {
    return path.join(this.#sectionsDirectory, "definitions.json");
  }

  get #threadHandoffsPath(): string {
    return path.join(this.#handoffsDirectory, "handoffs.json");
  }

  get #threadTreePlacementsPath(): string {
    // Dedicated filename so legacy deprecated `thread-tree-placements.json` files are never resurrected.
    return path.join(this.#directory, "thread-tree-manual-parents.json");
  }

  get #supersededSessionsPath(): string {
    return path.join(this.#directory, "superseded-sessions", "sessions.json");
  }

  #metadataPath(hostThreadId: HostThreadId): string {
    return path.join(this.#metadataDirectory, `${hostThreadId}.json`);
  }

  #backupPath(hostThreadId: HostThreadId): string {
    return path.join(this.#backupsDirectory, `${hostThreadId}.json`);
  }

  #requireInitialized(): void {
    if (!this.#initialized) {
      throw new MappingStoreError("STORE_NOT_INITIALIZED", "Mapping Store is not initialized");
    }
  }
}
