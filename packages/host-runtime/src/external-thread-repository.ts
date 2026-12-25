import type {
  PersistedThreadUsageValues,
  ThreadHandoffMetadata,
  UsageMeasurementsSnapshot,
} from "@codexhost/shared-contracts";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import type { HostSubagentState, HostThreadSnapshot } from "@codexhost/harness-adapter";
import {
  MappingStore,
  hasDisplacedAntigravityTurn,
  type CommitReadyThreadInput,
  type CreateDelegationInput,
  type CreateProvisionalThreadInput,
  type DelegationStatus,
  type FindRecentDelegationInput,
  type InjectedTurnPrefix,
  type ListScheduleRunsOptions,
  type RebindSubagentSessionInput,
  type ReplaceReadySessionAfterLastTurnInput,
  type ReplaceReadySessionInput,
  type ReplaceReadySessionPrefixInput,
  type SectionDefinitionPatch,
  type StoredDelegationRecordV1,
  type StoredSectionPlacementV1,
  type StoredThreadHandoffV1,
  type StoredThreadRecordV1,
  type StoredThreadSection,
  type StoredThreadSummaryV1,
  type StoredTurnMappingV1,
  type StoredTurnTimingV1,
  type ThreadMetadataPatch,
  type UpsertTurnMappingsMetadataBatch,
} from "@codexhost/mapping-store";
import type { JsonObject, TodoPlan } from "@codexhost/protocol-core";
import {
  THREAD_STEER_STRICT_TARGET_FIELD,
  THREAD_STEER_CONFIRM_FIELD,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type HostThreadId,
  type HostTurnId,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ThreadRoleSnapshot,
  type NativeCheckpointRef,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";
import { firstUserMessagePreview } from "./external-thread-preview.js";
import {
  materializeExternalSubagent,
  projectExistingExternalSnapshot,
  projectExternalSnapshot,
} from "./external-subagent-threads.js";
import { ownTurns } from "./external-thread-side-chat.js";
import type { GroupRoomStore } from "./group-room-host.js";

export type FailedTurn = NonNullable<StoredThreadRecordV1["failedTurns"]>[number] & {
  submissionId?: string;
};

export interface ExternalThreadStore extends GroupRoomStore {
  initialize(): Promise<void>;
  getThread(hostThreadId: HostThreadId): Promise<StoredThreadRecordV1 | null>;
  getThreadSummary?(
    hostThreadId: HostThreadId,
    options?: { readonly?: boolean },
  ): StoredThreadSummaryV1 | null;
  listThreads(): Promise<StoredThreadRecordV1[]>;
  listThreadSummaries(options?: { readonly?: boolean }): Promise<StoredThreadSummaryV1[]>;
  findSubagentThread?(
    parentHostThreadId: HostThreadId,
    nativeSubagentId: string,
    nativeSessionId?: string | null,
  ): Promise<StoredThreadSummaryV1 | null>;
  listSubagentThreads?(parentHostThreadId?: HostThreadId): Promise<StoredThreadSummaryV1[]>;
  getThreadByCreateRequest(createRequestId: string): Promise<StoredThreadRecordV1 | null>;
  getDelegation(delegationId: HostThreadId): Promise<StoredDelegationRecordV1 | null>;
  getDelegationByChild(
    childHostThreadId: HostThreadId,
    options?: { includeDetached?: boolean },
  ): Promise<StoredDelegationRecordV1 | null>;
  findDelegationByRequest(requestId: string): Promise<StoredDelegationRecordV1 | null>;
  findRecentDelegation(input: FindRecentDelegationInput): Promise<StoredDelegationRecordV1 | null>;
  listDelegations(
    parentHostThreadId?: HostThreadId,
    options?: { readonly?: boolean },
  ): Promise<StoredDelegationRecordV1[]>;
  createDelegation(input: CreateDelegationInput): Promise<StoredDelegationRecordV1>;
  setDelegationStatus(
    delegationId: HostThreadId,
    status: DelegationStatus,
  ): Promise<StoredDelegationRecordV1>;
  detachDelegation(delegationId: HostThreadId): Promise<boolean>;
  removeDelegation(delegationId: HostThreadId): Promise<void>;
  createProvisional(input: CreateProvisionalThreadInput): Promise<StoredThreadRecordV1>;
  commitReady(input: CommitReadyThreadInput): Promise<StoredThreadRecordV1>;
  rebindSubagentSession(input: RebindSubagentSessionInput): Promise<StoredThreadRecordV1>;
  replaceReadySession(input: ReplaceReadySessionInput): Promise<StoredThreadRecordV1>;
  /** Optional so a Store without this knowledge simply filters nothing. */
  supersededNativeSessionIds?(harnessId: HarnessId): string[];
  replaceReadySessionAfterLastTurn(
    input: ReplaceReadySessionAfterLastTurnInput,
  ): Promise<StoredThreadRecordV1>;
  replaceReadySessionPrefix?(input: ReplaceReadySessionPrefixInput): Promise<StoredThreadRecordV1>;
  saveUsageMeasurements?(
    hostThreadId: HostThreadId,
    expectedNativeSessionRef: NativeSessionRef,
    values: UsageMeasurementsSnapshot,
  ): Promise<StoredThreadRecordV1>;
  saveUsageSnapshot?(
    hostThreadId: HostThreadId,
    expectedNativeSessionRef: NativeSessionRef,
    values: PersistedThreadUsageValues | null,
    expectedBoundary?: {
      readonly turnCount?: number;
      readonly lastHostTurnId?: HostTurnId;
    },
  ): Promise<StoredThreadRecordV1>;
  saveTurnTimes?(
    hostThreadId: HostThreadId,
    timings: Record<HostTurnId, StoredTurnTimingV1>,
  ): Promise<StoredThreadRecordV1>;
  upsertTurnMappings(
    hostThreadId: HostThreadId,
    mappings: StoredTurnMappingV1[],
    batch?: UpsertTurnMappingsMetadataBatch,
  ): Promise<StoredThreadRecordV1>;
  saveFailedTurn: MappingStore["saveFailedTurn"];
  removeUnmappedFailedTurns?: MappingStore["removeUnmappedFailedTurns"];
  repairAntigravityTurnMappings: MappingStore["repairAntigravityTurnMappings"];
  reconcileTurnMappings(
    hostThreadId: HostThreadId,
    mappings: StoredTurnMappingV1[],
    options?: { preserveUpdatedAt?: boolean },
  ): Promise<StoredThreadRecordV1>;
  setTitle: MappingStore["setTitle"];
  touch(hostThreadId: HostThreadId): Promise<StoredThreadRecordV1>;
  setTransportModelId(
    hostThreadId: HostThreadId,
    transportModelId: string,
  ): Promise<StoredThreadRecordV1>;
  setArchived(hostThreadId: HostThreadId, archived: boolean): Promise<StoredThreadRecordV1>;
  appendPendingInjectedText(
    hostThreadId: HostThreadId,
    texts: readonly string[],
  ): Promise<StoredThreadRecordV1>;
  consumePendingInjectedText(
    hostThreadId: HostThreadId,
    through: number,
    prefix: InjectedTurnPrefix,
  ): Promise<StoredThreadRecordV1>;
  updateMetadata(
    hostThreadId: HostThreadId,
    patch: ThreadMetadataPatch,
    options?: { ifProjectId?: string; ifCwd?: string },
  ): Promise<StoredThreadRecordV1>;
  removeProvisional(hostThreadId: HostThreadId): Promise<void>;
  removeThread(hostThreadId: HostThreadId): Promise<void>;
  listSectionPlacements(): Promise<StoredSectionPlacementV1[]>;
  replaceSectionPlacements(
    placements: readonly StoredSectionPlacementV1[],
  ): Promise<StoredSectionPlacementV1[]>;
  listSectionDefinitions?(): Promise<StoredThreadSection[]>;
  createSectionDefinition?(section: StoredThreadSection): Promise<StoredThreadSection>;
  updateSectionDefinition?(
    sectionId: string,
    patch: SectionDefinitionPatch,
  ): Promise<StoredThreadSection | null>;
  deleteSectionDefinition?(sectionId: string): Promise<boolean>;
  getPendingRoleInstructions?: MappingStore["getPendingRoleInstructions"];
  savePendingRoleInstructions?: MappingStore["savePendingRoleInstructions"];
  removePendingRoleInstructions?: MappingStore["removePendingRoleInstructions"];
  getOfficialRoleSnapshot?: MappingStore["getOfficialRoleSnapshot"];
  saveOfficialRoleSnapshot?: MappingStore["saveOfficialRoleSnapshot"];
  removeOfficialRoleSnapshot?: MappingStore["removeOfficialRoleSnapshot"];
  listOfficialRoleSnapshots?: MappingStore["listOfficialRoleSnapshots"];
  listThreadHandoffs?(): Promise<StoredThreadHandoffV1[]>;
  getThreadHandoff?(targetThreadId: HostThreadId): Promise<ThreadHandoffMetadata | null>;
  saveThreadHandoff?(
    targetThreadId: HostThreadId,
    handoff: ThreadHandoffMetadata,
  ): Promise<ThreadHandoffMetadata>;
  removeThreadHandoff?(targetThreadId: HostThreadId): Promise<void>;
  listSchedules?(): Promise<ScheduleRecord[]>;
  getSchedule?(scheduleId: string): Promise<ScheduleRecord | null>;
  saveSchedule?(record: ScheduleRecord): Promise<ScheduleRecord>;
  deleteSchedule?(scheduleId: string): Promise<boolean>;
  listScheduleRuns?(
    scheduleId: string,
    options?: ListScheduleRunsOptions,
  ): Promise<ScheduleRunRecord[]>;
  appendScheduleRun?(run: ScheduleRunRecord): Promise<ScheduleRunRecord>;
  updateScheduleRun?(run: ScheduleRunRecord): Promise<ScheduleRunRecord>;
  appendOrCoalesceSkipScheduleRun?(
    run: ScheduleRunRecord,
    options?: { readonly replaceRunId?: string | undefined },
  ): Promise<ScheduleRunRecord>;
  markRunningScheduleRunsInterrupted?(
    finishedAtMs: number,
    reason?: string,
  ): Promise<ScheduleRunRecord[]>;
  close(): Promise<void>;
}

/** A live Turn that succeeded before its native identity became available. */
export interface PendingTurnIdentityHint {
  hostTurnId: HostTurnId;
  submissionId?: string;
  afterHostTurnId?: HostTurnId;
  timing?: { startedAtMs: number; completedAtMs: number };
}

export interface AlignedExternalSnapshot {
  record: StoredThreadRecordV1;
  turns: JsonObject[];
  historicalPlans: ReadonlyMap<string, TodoPlan>;
}

function nativeTurnKey(ref: NativeTurnRef): string {
  return `${ref.harnessId}\u0000${ref.nativeSessionId}\u0000${ref.nativeTurnKey}\u0000${ref.formatVersion}`;
}

/** Subagent Turns have no Host start event. Derive their initial opaque IDs from the
 * child and native identity so a stateless view and a later ordinary read agree. */
function newSnapshotTurnId(record: StoredThreadRecordV1, ref: NativeTurnRef): HostTurnId {
  if (!record.subagent) return hostTurnIdSchema.parse(randomUUID());
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        record.hostThreadId,
        record.subagent.nativeSubagentId,
        ref.harnessId,
        ref.nativeSessionId,
        ref.nativeTurnKey,
        ref.formatVersion,
      ]),
    )
    .digest("hex");
  return hostTurnIdSchema.parse(`subagent-turn-${digest}`);
}

function sameNativeTurnRef(left: NativeTurnRef, right: NativeTurnRef): boolean {
  return (
    left.harnessId === right.harnessId &&
    left.nativeSessionId === right.nativeSessionId &&
    left.nativeTurnKey === right.nativeTurnKey &&
    left.formatVersion === right.formatVersion
  );
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJsonValue(item, right[index]))
    );
  }
  if (typeof left !== "object" || typeof right !== "object") return false;
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(rightObj, key) && sameJsonValue(leftObj[key], rightObj[key]),
  );
}

function sameNativeCheckpointRef(
  left: NativeCheckpointRef | undefined,
  right: NativeCheckpointRef | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.harnessId === right.harnessId &&
    left.nativeSessionId === right.nativeSessionId &&
    left.checkpointId === right.checkpointId &&
    left.formatVersion === right.formatVersion &&
    sameJsonValue(left.locator, right.locator)
  );
}

function sameMapping(left: StoredTurnMappingV1, right: StoredTurnMappingV1): boolean {
  return (
    left.hostTurnId === right.hostTurnId &&
    sameNativeTurnRef(left.nativeTurnRef, right.nativeTurnRef) &&
    sameNativeCheckpointRef(left.nativeCheckpointRef, right.nativeCheckpointRef)
  );
}

export function normalizeTurnTiming(
  timing: { startedAtMs?: number | undefined; completedAtMs?: number | undefined } | undefined,
): { startedAtMs: number; completedAtMs: number } | undefined {
  const rawStart = timing?.startedAtMs;
  const rawEnd = timing?.completedAtMs;
  if (
    rawStart === undefined ||
    rawEnd === undefined ||
    !Number.isFinite(rawStart) ||
    !Number.isFinite(rawEnd) ||
    rawStart < 0 ||
    rawEnd < rawStart
  ) {
    return undefined;
  }
  const startedAtMs = Math.floor(rawStart);
  const completedAtMs = Math.floor(rawEnd);
  if (
    !Number.isSafeInteger(startedAtMs) ||
    !Number.isSafeInteger(completedAtMs) ||
    completedAtMs < startedAtMs
  ) {
    return undefined;
  }
  return { startedAtMs, completedAtMs };
}

export function defaultMappingStoreDirectory(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR;
  return path.join(
    dataDirectory ? path.resolve(dataDirectory) : path.join(os.homedir(), ".codexhost"),
    "mapping-store",
  );
}

export function createProductionExternalThreadStore(
  environment: NodeJS.ProcessEnv,
  options: { diagnose?: (message: string) => void } = {},
): ExternalThreadStore {
  return new MappingStore({
    directory: defaultMappingStoreDirectory(environment),
    ...(options.diagnose ? { diagnose: options.diagnose } : {}),
  });
}

export class ExternalThreadRepository {
  constructor(
    private readonly store: ExternalThreadStore,
    private readonly diagnose?: (error: unknown) => void,
    private readonly onSubagentChanged?: (record: StoredThreadRecordV1) => void,
  ) {}

  initialize(): Promise<void> {
    return this.store.initialize();
  }

  close(): Promise<void> {
    return this.store.close();
  }

  listGroupRooms: GroupRoomStore["listGroupRooms"] = () => this.store.listGroupRooms();
  listGroupRoomsStrict: GroupRoomStore["listGroupRoomsStrict"] = () =>
    this.store.listGroupRoomsStrict();
  listGroupRoomIds: GroupRoomStore["listGroupRoomIds"] = () => this.store.listGroupRoomIds();
  getGroupRoom: GroupRoomStore["getGroupRoom"] = (id) => this.store.getGroupRoom(id);
  getGroupRoomStrict: GroupRoomStore["getGroupRoomStrict"] = (id) =>
    this.store.getGroupRoomStrict(id);
  readFormerGroupSeatThreads: GroupRoomStore["readFormerGroupSeatThreads"] = (room, signal) =>
    this.store.readFormerGroupSeatThreads(room, signal);
  saveGroupRoom: GroupRoomStore["saveGroupRoom"] = (room) => this.store.saveGroupRoom(room);
  deleteGroupRoom: GroupRoomStore["deleteGroupRoom"] = (id) => this.store.deleteGroupRoom(id);
  appendGroupMessage: GroupRoomStore["appendGroupMessage"] = (message) =>
    this.store.appendGroupMessage(message);
  readGroupMessages: GroupRoomStore["readGroupMessages"] = (id, options) =>
    this.store.readGroupMessages(id, options);
  readGroupMemory: GroupRoomStore["readGroupMemory"] = (id) => this.store.readGroupMemory(id);
  writeGroupMemory: GroupRoomStore["writeGroupMemory"] = (id, content) =>
    this.store.writeGroupMemory(id, content);

  listSchedules(): Promise<ScheduleRecord[]> {
    return this.store.listSchedules ? this.store.listSchedules() : Promise.resolve([]);
  }

  getSchedule(scheduleId: string): Promise<ScheduleRecord | null> {
    return this.store.getSchedule ? this.store.getSchedule(scheduleId) : Promise.resolve(null);
  }

  saveSchedule(record: ScheduleRecord): Promise<ScheduleRecord> {
    if (!this.store.saveSchedule) throw new Error("Thread Store cannot persist schedules");
    return this.store.saveSchedule(record);
  }

  deleteSchedule(scheduleId: string): Promise<boolean> {
    if (!this.store.deleteSchedule) return Promise.resolve(false);
    return this.store.deleteSchedule(scheduleId);
  }

  listScheduleRuns(
    scheduleId: string,
    options?: ListScheduleRunsOptions,
  ): Promise<ScheduleRunRecord[]> {
    return this.store.listScheduleRuns
      ? this.store.listScheduleRuns(scheduleId, options)
      : Promise.resolve([]);
  }

  appendScheduleRun(run: ScheduleRunRecord): Promise<ScheduleRunRecord> {
    if (!this.store.appendScheduleRun) throw new Error("Thread Store cannot persist schedule runs");
    return this.store.appendScheduleRun(run);
  }

  updateScheduleRun(run: ScheduleRunRecord): Promise<ScheduleRunRecord> {
    if (!this.store.updateScheduleRun) throw new Error("Thread Store cannot persist schedule runs");
    return this.store.updateScheduleRun(run);
  }

  appendOrCoalesceSkipScheduleRun(
    run: ScheduleRunRecord,
    options?: { readonly replaceRunId?: string | undefined },
  ): Promise<ScheduleRunRecord> {
    if (!this.store.appendOrCoalesceSkipScheduleRun) {
      throw new Error("Thread Store cannot persist schedule runs");
    }
    return this.store.appendOrCoalesceSkipScheduleRun(run, options);
  }

  markRunningScheduleRunsInterrupted(
    finishedAtMs: number,
    reason?: string,
  ): Promise<ScheduleRunRecord[]> {
    return this.store.markRunningScheduleRunsInterrupted
      ? this.store.markRunningScheduleRunsInterrupted(finishedAtMs, reason)
      : Promise.resolve([]);
  }

  getPendingRoleInstructions(threadId: string): string | undefined {
    return this.store.getPendingRoleInstructions?.(threadId);
  }

  savePendingRoleInstructions(threadId: string, instructions: string): Promise<void> {
    if (!this.store.savePendingRoleInstructions)
      throw new Error("Thread Store cannot persist pending Role instructions");
    return this.store.savePendingRoleInstructions(threadId, instructions);
  }

  async removePendingRoleInstructions(threadId: string): Promise<void> {
    await this.store.removePendingRoleInstructions?.(threadId);
  }

  async getOfficialRoleSnapshot(threadId: string): Promise<ThreadRoleSnapshot | null> {
    return (await this.store.getOfficialRoleSnapshot?.(threadId)) ?? null;
  }

  saveOfficialRoleSnapshot(threadId: string, snapshot: ThreadRoleSnapshot): Promise<void> {
    if (!this.store.saveOfficialRoleSnapshot)
      throw new Error("Thread Store cannot persist an official Role snapshot");
    return this.store.saveOfficialRoleSnapshot(threadId, snapshot);
  }

  async removeOfficialRoleSnapshot(threadId: string): Promise<void> {
    await this.store.removeOfficialRoleSnapshot?.(threadId);
  }

  async listOfficialRoleSnapshots(): Promise<Map<string, ThreadRoleSnapshot>> {
    return (await this.store.listOfficialRoleSnapshots?.()) ?? new Map();
  }

  /** Native Sessions a Thread of this Harness left behind when a message was edited or rolled back. */
  supersededNativeSessionIds(harnessId: HarnessId): ReadonlySet<string> {
    return new Set(this.store.supersededNativeSessionIds?.(harnessId) ?? []);
  }

  async find(threadId: string): Promise<StoredThreadRecordV1 | null> {
    const parsed = hostThreadIdSchema.safeParse(threadId);
    return parsed.success ? this.store.getThread(parsed.data) : null;
  }

  /** Fast O(1) in-memory summary lookup when Turn mappings are not needed. */
  async findSummary(threadId: string): Promise<StoredThreadSummaryV1 | null> {
    const parsed = hostThreadIdSchema.safeParse(threadId);
    if (!parsed.success) return null;
    if (this.store.getThreadSummary) {
      return this.store.getThreadSummary(parsed.data, { readonly: true });
    }
    return this.store.getThread(parsed.data);
  }

  list(): Promise<StoredThreadRecordV1[]> {
    return this.store.listThreads();
  }

  /** Catalog reads; Turn mappings are omitted. */
  listSummaries(): Promise<StoredThreadSummaryV1[]> {
    return this.store.listThreadSummaries({ readonly: true });
  }

  /** Indexed lookup for a Subagent Thread owned by a parent Host Thread. */
  async findSubagent(
    parentHostThreadId: HostThreadId,
    nativeSubagentId: string,
    nativeSessionId?: string | null,
  ): Promise<StoredThreadSummaryV1 | null> {
    if (this.store.findSubagentThread) {
      return this.store.findSubagentThread(parentHostThreadId, nativeSubagentId, nativeSessionId);
    }
    const summaries = await this.store.listThreadSummaries();
    return (
      summaries.find(
        (candidate) =>
          candidate.subagent?.parentHostThreadId === parentHostThreadId &&
          candidate.subagent.nativeSubagentId === nativeSubagentId &&
          (nativeSessionId === undefined ||
            (candidate.nativeSessionRef?.nativeSessionId ?? null) === nativeSessionId),
      ) ?? null
    );
  }

  listSectionPlacements(): Promise<StoredSectionPlacementV1[]> {
    return this.store.listSectionPlacements();
  }

  replaceSectionPlacements(
    placements: readonly StoredSectionPlacementV1[],
  ): Promise<StoredSectionPlacementV1[]> {
    return this.store.replaceSectionPlacements(placements);
  }

  async listSectionDefinitions(): Promise<StoredThreadSection[]> {
    return (await this.store.listSectionDefinitions?.()) ?? [];
  }

  createSectionDefinition(section: StoredThreadSection): Promise<StoredThreadSection> {
    if (!this.store.createSectionDefinition)
      throw new Error("Thread Store cannot persist local Thread sections");
    return this.store.createSectionDefinition(section);
  }

  async updateSectionDefinition(
    sectionId: string,
    patch: SectionDefinitionPatch,
  ): Promise<StoredThreadSection | null> {
    return (await this.store.updateSectionDefinition?.(sectionId, patch)) ?? null;
  }

  async deleteSectionDefinition(sectionId: string): Promise<boolean> {
    return (await this.store.deleteSectionDefinition?.(sectionId)) ?? false;
  }

  async listThreadHandoffs(): Promise<StoredThreadHandoffV1[]> {
    if (!this.store.listThreadHandoffs) return [];
    return this.store.listThreadHandoffs();
  }

  async getThreadHandoff(targetThreadId: string): Promise<ThreadHandoffMetadata | null> {
    if (!this.store.getThreadHandoff) return null;
    const parsed = hostThreadIdSchema.safeParse(targetThreadId);
    return parsed.success ? this.store.getThreadHandoff(parsed.data) : null;
  }

  async saveThreadHandoff(
    targetThreadId: HostThreadId,
    handoff: ThreadHandoffMetadata,
  ): Promise<ThreadHandoffMetadata> {
    if (!this.store.saveThreadHandoff) return handoff;
    return this.store.saveThreadHandoff(targetThreadId, handoff);
  }

  async removeThreadHandoff(targetThreadId: string): Promise<void> {
    if (!this.store.removeThreadHandoff) return;
    const parsed = hostThreadIdSchema.safeParse(targetThreadId);
    if (parsed.success) await this.store.removeThreadHandoff(parsed.data);
  }

  materializeSubagent(
    parent: StoredThreadRecordV1,
    child: HostSubagentState,
    options?: { notify?: boolean },
  ) {
    return materializeExternalSubagent(
      this.store,
      parent,
      child,
      options?.notify ? this.onSubagentChanged : undefined,
    );
  }

  findByCreateRequest(createRequestId: string): Promise<StoredThreadRecordV1 | null> {
    return this.store.getThreadByCreateRequest(createRequestId);
  }

  getDelegation(delegationId: HostThreadId): Promise<StoredDelegationRecordV1 | null> {
    return this.store.getDelegation(delegationId);
  }

  getDelegationByChild(
    childHostThreadId: HostThreadId,
    options?: { includeDetached?: boolean },
  ): Promise<StoredDelegationRecordV1 | null> {
    return this.store.getDelegationByChild(childHostThreadId, options);
  }

  findDelegationByRequest(requestId: string): Promise<StoredDelegationRecordV1 | null> {
    return this.store.findDelegationByRequest(requestId);
  }

  findRecentDelegation(input: FindRecentDelegationInput): Promise<StoredDelegationRecordV1 | null> {
    return this.store.findRecentDelegation(input);
  }

  listDelegations(parentHostThreadId?: HostThreadId): Promise<StoredDelegationRecordV1[]> {
    return this.store.listDelegations(parentHostThreadId, { readonly: true });
  }

  createDelegation(input: CreateDelegationInput): Promise<StoredDelegationRecordV1> {
    return this.store.createDelegation(input);
  }

  setDelegationStatus(
    delegationId: HostThreadId,
    status: DelegationStatus,
  ): Promise<StoredDelegationRecordV1> {
    return this.store.setDelegationStatus(delegationId, status);
  }

  detachDelegation(delegationId: HostThreadId): Promise<boolean> {
    return this.store.detachDelegation(delegationId);
  }

  removeDelegation(delegationId: HostThreadId): Promise<void> {
    return this.store.removeDelegation(delegationId);
  }

  createProvisional(input: CreateProvisionalThreadInput): Promise<StoredThreadRecordV1> {
    return this.store.createProvisional(input);
  }

  commitNative(
    hostThreadId: HostThreadId,
    nativeSessionRef: NativeSessionRef,
    turnMappings: StoredTurnMappingV1[] = [],
  ): Promise<StoredThreadRecordV1> {
    return this.store.commitReady({ hostThreadId, nativeSessionRef, turnMappings });
  }

  setTitle(
    hostThreadId: HostThreadId,
    title: string,
    options?: Parameters<MappingStore["setTitle"]>[2],
  ): Promise<StoredThreadRecordV1> {
    return this.store.setTitle(hostThreadId, title, options);
  }

  /** A presentation hint, never a title. Call with the known beginning of history. */
  async updatePreview(
    record: StoredThreadRecordV1,
    turns: readonly JsonObject[],
    clearMissing = false,
    failures: readonly FailedTurn[] = record.failedTurns ?? [],
  ): Promise<StoredThreadRecordV1> {
    const failedIds = new Set<string>(failures.map(({ hostTurnId }) => hostTurnId));
    const preview = firstUserMessagePreview(
      turns.filter((turn) => turn.status === "completed" && !failedIds.has(String(turn.id))),
    );
    if (preview === record.preview || (preview === undefined && !clearMissing)) return record;
    return this.store.updateMetadata(record.hostThreadId, { preview: preview ?? null });
  }

  touch(hostThreadId: HostThreadId): Promise<StoredThreadRecordV1> {
    return this.store.touch(hostThreadId);
  }

  setTransportModelId(
    hostThreadId: HostThreadId,
    transportModelId: string,
  ): Promise<StoredThreadRecordV1> {
    return this.store.setTransportModelId(hostThreadId, transportModelId);
  }

  appendPendingInjectedText(
    hostThreadId: HostThreadId,
    texts: readonly string[],
  ): Promise<StoredThreadRecordV1> {
    return this.store.appendPendingInjectedText(hostThreadId, texts);
  }

  consumePendingInjectedText(
    hostThreadId: HostThreadId,
    through: number,
    prefix: InjectedTurnPrefix,
  ): Promise<StoredThreadRecordV1> {
    return this.store.consumePendingInjectedText(hostThreadId, through, prefix);
  }

  setArchived(hostThreadId: HostThreadId, archived: boolean): Promise<StoredThreadRecordV1> {
    return this.store.setArchived(hostThreadId, archived);
  }

  updateMetadata(
    hostThreadId: HostThreadId,
    patch: ThreadMetadataPatch,
    options?: { ifProjectId?: string; ifCwd?: string },
  ): Promise<StoredThreadRecordV1> {
    return this.store.updateMetadata(hostThreadId, patch, options);
  }

  removeProvisional(hostThreadId: HostThreadId): Promise<void> {
    return this.store.removeProvisional(hostThreadId);
  }

  removeThread(hostThreadId: HostThreadId): Promise<void> {
    return this.store.removeThread(hostThreadId);
  }

  async saveUsageMeasurements(
    record: StoredThreadRecordV1,
    values: UsageMeasurementsSnapshot,
  ): Promise<StoredThreadRecordV1> {
    if (!record.nativeSessionRef || !this.store.saveUsageMeasurements) return record;
    return this.store.saveUsageMeasurements(record.hostThreadId, record.nativeSessionRef, values);
  }

  async saveUsageSnapshot(
    record: StoredThreadRecordV1,
    values: PersistedThreadUsageValues | null,
  ): Promise<StoredThreadRecordV1> {
    if (!record.nativeSessionRef || !this.store.saveUsageSnapshot) return record;
    const lastHostTurnId = record.turnMappings.at(-1)?.hostTurnId;
    return this.store.saveUsageSnapshot(record.hostThreadId, record.nativeSessionRef, values, {
      turnCount: record.turnMappings.length,
      ...(lastHostTurnId ? { lastHostTurnId } : {}),
    });
  }

  async persistTurn(
    record: StoredThreadRecordV1,
    hostTurnId: StoredTurnMappingV1["hostTurnId"],
    nativeTurnRef: NativeTurnRef,
    nativeCheckpointRef?: NativeCheckpointRef,
    timing?: { startedAtMs: number; completedAtMs: number },
    options?: {
      liveOutcome?: StoredTurnMappingV1["liveOutcome"];
      usageMeasurements?: UsageMeasurementsSnapshot;
      usageSnapshot?: PersistedThreadUsageValues | null;
      metadataPatch?: ThreadMetadataPatch;
    },
  ): Promise<StoredThreadRecordV1> {
    if (
      record.state !== "ready" ||
      !record.nativeSessionRef ||
      nativeTurnRef.harnessId !== record.harnessId ||
      nativeTurnRef.nativeSessionId !== record.nativeSessionRef.nativeSessionId ||
      (nativeCheckpointRef &&
        (nativeCheckpointRef.harnessId !== record.harnessId ||
          nativeCheckpointRef.nativeSessionId !== record.nativeSessionRef.nativeSessionId))
    ) {
      throw new Error("Live Turn identity does not belong to the stored Thread");
    }
    const normalizedTiming = normalizeTurnTiming(timing);
    const turnTimes =
      normalizedTiming && !record.turnTimes?.[hostTurnId]
        ? { [hostTurnId]: normalizedTiming }
        : undefined;
    const usageMeasurements = options?.usageMeasurements
      ? {
          expectedNativeSessionRef: record.nativeSessionRef,
          values: options.usageMeasurements,
        }
      : undefined;
    const usageSnapshot =
      options?.usageSnapshot !== undefined
        ? {
            expectedNativeSessionRef: record.nativeSessionRef,
            values: options.usageSnapshot,
          }
        : undefined;
    const metadataPatch = options?.metadataPatch;
    const batch: UpsertTurnMappingsMetadataBatch | undefined =
      turnTimes || usageMeasurements || usageSnapshot || metadataPatch
        ? {
            ...(turnTimes ? { turnTimes } : {}),
            ...(usageMeasurements ? { usageMeasurements } : {}),
            ...(usageSnapshot ? { usageSnapshot } : {}),
            ...(metadataPatch ? { metadataPatch } : {}),
            onMetadataError: (error) => this.diagnose?.(error),
          }
        : undefined;
    return this.store.upsertTurnMappings(
      record.hostThreadId,
      [
        {
          hostTurnId,
          nativeTurnRef,
          ...(nativeCheckpointRef ? { nativeCheckpointRef } : {}),
          ...(options?.liveOutcome ? { liveOutcome: options.liveOutcome } : {}),
        },
      ],
      batch,
    );
  }

  saveFailedTurn(
    record: StoredThreadRecordV1,
    { submissionId, ...failure }: FailedTurn,
  ): Promise<StoredThreadRecordV1> {
    return this.store.saveFailedTurn(record.hostThreadId, failure, submissionId);
  }

  removeUnmappedFailedTurns(record: StoredThreadRecordV1, hostTurnIds: readonly HostTurnId[]) {
    if (!this.store.removeUnmappedFailedTurns) throw new Error("Store cannot remove failed Turns");
    return this.store.removeUnmappedFailedTurns(record.hostThreadId, record.revision, hostTurnIds);
  }

  async commitDerivedSnapshot(
    record: StoredThreadRecordV1,
    nativeSessionRef: NativeSessionRef,
    snapshot: HostThreadSnapshot,
  ): Promise<AlignedExternalSnapshot> {
    if (record.state !== "creating" || record.turnMappings.length !== 0) {
      throw new Error("Derived Thread must be provisional before Snapshot commit");
    }
    const mappings = snapshot.turns.map((turn): StoredTurnMappingV1 => {
      if (
        turn.nativeTurnRef.harnessId !== record.harnessId ||
        turn.nativeTurnRef.nativeSessionId !== nativeSessionRef.nativeSessionId ||
        (turn.checkpoint &&
          (turn.checkpoint.harnessId !== record.harnessId ||
            turn.checkpoint.nativeSessionId !== nativeSessionRef.nativeSessionId))
      ) {
        throw new Error("Derived Snapshot identity does not belong to its Native Session");
      }
      return {
        hostTurnId: hostTurnIdSchema.parse(randomUUID()),
        nativeTurnRef: turn.nativeTurnRef,
        ...(turn.checkpoint ? { nativeCheckpointRef: turn.checkpoint } : {}),
      };
    });
    const committed = await this.commitNative(record.hostThreadId, nativeSessionRef, mappings);
    const nextRecord = await this.#syncTurnTimes(committed, snapshot);
    return this.#projectSnapshot(nextRecord, snapshot);
  }

  async commitForkRollback(
    derived: StoredThreadRecordV1,
    source: StoredThreadRecordV1,
    nativeSessionRef: NativeSessionRef,
    snapshot: HostThreadSnapshot,
  ): Promise<AlignedExternalSnapshot> {
    if (
      derived.state !== "ready" ||
      !derived.nativeSessionRef ||
      source.state !== "ready" ||
      !source.nativeSessionRef ||
      !derived.forkSource ||
      derived.forkSource.hostThreadId !== source.hostThreadId ||
      derived.harnessId !== source.harnessId
    ) {
      throw new Error("External rollback lineage is not a ready source prefix");
    }
    const sourceBoundaryIndex = source.turnMappings.findIndex(
      ({ hostTurnId }) => hostTurnId === derived.forkSource?.hostTurnId,
    );
    const retainedCount = snapshot.turns.length;
    if (
      sourceBoundaryIndex < 0 ||
      derived.turnMappings.length !== sourceBoundaryIndex + 1 ||
      retainedCount < 1 ||
      retainedCount >= derived.turnMappings.length
    ) {
      throw new Error("External rollback does not retain an exact shorter source prefix");
    }
    const selectedSource = source.turnMappings[retainedCount - 1];
    if (!selectedSource?.nativeCheckpointRef) {
      throw new Error("External rollback source Checkpoint is unavailable");
    }
    if (
      nativeSessionRef.harnessId !== derived.harnessId ||
      nativeSessionRef.nativeSessionId === derived.nativeSessionRef.nativeSessionId ||
      nativeSessionRef.nativeSessionId === source.nativeSessionRef.nativeSessionId
    ) {
      throw new Error("External rollback did not create a distinct Native Session");
    }

    const mappings = snapshot.turns.map((turn, index): StoredTurnMappingV1 => {
      const previous = derived.turnMappings[index];
      if (
        !previous ||
        turn.nativeTurnRef.harnessId !== derived.harnessId ||
        turn.nativeTurnRef.nativeSessionId !== nativeSessionRef.nativeSessionId ||
        (turn.checkpoint &&
          (turn.checkpoint.harnessId !== derived.harnessId ||
            turn.checkpoint.nativeSessionId !== nativeSessionRef.nativeSessionId))
      ) {
        throw new Error("External rollback Snapshot identity is invalid");
      }
      return {
        hostTurnId: previous.hostTurnId,
        ...(previous.liveOutcome ? { liveOutcome: previous.liveOutcome } : {}),
        nativeTurnRef: turn.nativeTurnRef,
        ...(turn.checkpoint ? { nativeCheckpointRef: turn.checkpoint } : {}),
      };
    });
    const replaced = await this.store.replaceReadySession({
      hostThreadId: derived.hostThreadId,
      expectedRevision: derived.revision,
      expectedNativeSessionRef: derived.nativeSessionRef,
      nativeSessionRef,
      turnMappings: mappings,
      forkSource: {
        hostThreadId: source.hostThreadId,
        hostTurnId: selectedSource.hostTurnId,
      },
    });
    const nextRecord = await this.#syncTurnTimes(replaced, snapshot);
    return this.#projectSnapshot(nextRecord, snapshot, derived);
  }

  async commitLastTurnRollback(
    current: StoredThreadRecordV1,
    nativeSessionRef: NativeSessionRef,
    snapshot: HostThreadSnapshot,
  ): Promise<AlignedExternalSnapshot> {
    if (
      current.state !== "ready" ||
      !current.nativeSessionRef ||
      nativeSessionRef.harnessId !== current.harnessId ||
      snapshot.turns.length !== current.turnMappings.length - 1
    ) {
      throw new Error("Last-Turn rollback is not an exact ready Session replacement");
    }
    const mappings = snapshot.turns.map((turn, index): StoredTurnMappingV1 => {
      const previous = current.turnMappings[index];
      if (
        !previous ||
        turn.nativeTurnRef.harnessId !== current.harnessId ||
        turn.nativeTurnRef.nativeSessionId !== nativeSessionRef.nativeSessionId ||
        (turn.checkpoint &&
          (turn.checkpoint.harnessId !== current.harnessId ||
            turn.checkpoint.nativeSessionId !== nativeSessionRef.nativeSessionId))
      ) {
        throw new Error("Last-Turn rollback Snapshot identity is invalid");
      }
      return {
        hostTurnId: previous.hostTurnId,
        ...(previous.liveOutcome ? { liveOutcome: previous.liveOutcome } : {}),
        nativeTurnRef: turn.nativeTurnRef,
        ...(turn.checkpoint ? { nativeCheckpointRef: turn.checkpoint } : {}),
      };
    });
    const replaced = await this.store.replaceReadySessionAfterLastTurn({
      hostThreadId: current.hostThreadId,
      expectedRevision: current.revision,
      expectedNativeSessionRef: current.nativeSessionRef,
      nativeSessionRef,
      turnMappings: mappings,
    });
    const nextRecord = await this.#syncTurnTimes(replaced, snapshot);
    const projection = await projectExternalSnapshot(
      this.store,
      nextRecord,
      snapshot,
      current,
      this.onSubagentChanged,
    );
    return {
      record: await this.#updatePreviewBestEffort(
        nextRecord,
        ownTurns(nextRecord, projection.turns),
        true,
        nextRecord.failedTurns ?? [],
      ),
      ...projection,
    };
  }

  async commitTurnPrefixRollback(
    current: StoredThreadRecordV1,
    nativeSessionRef: NativeSessionRef,
    snapshot: HostThreadSnapshot,
    expectedRetainedCount: number,
  ): Promise<AlignedExternalSnapshot> {
    if (
      current.state !== "ready" ||
      !current.nativeSessionRef ||
      nativeSessionRef.harnessId !== current.harnessId ||
      expectedRetainedCount < 0 ||
      expectedRetainedCount >= current.turnMappings.length ||
      snapshot.turns.length !== expectedRetainedCount
    ) {
      throw new Error("Prefix rollback is not an exact ready Session replacement");
    }
    const mappings = snapshot.turns.map((turn, index): StoredTurnMappingV1 => {
      const previous = current.turnMappings[index];
      if (
        !previous ||
        turn.nativeTurnRef.harnessId !== current.harnessId ||
        turn.nativeTurnRef.nativeSessionId !== nativeSessionRef.nativeSessionId ||
        (turn.checkpoint &&
          (turn.checkpoint.harnessId !== current.harnessId ||
            turn.checkpoint.nativeSessionId !== nativeSessionRef.nativeSessionId))
      ) {
        throw new Error("Prefix rollback Snapshot identity is invalid");
      }
      return {
        hostTurnId: previous.hostTurnId,
        ...(previous.liveOutcome ? { liveOutcome: previous.liveOutcome } : {}),
        nativeTurnRef: turn.nativeTurnRef,
        ...(turn.checkpoint ? { nativeCheckpointRef: turn.checkpoint } : {}),
      };
    });
    const replacePrefix = this.store.replaceReadySessionPrefix
      ? this.store.replaceReadySessionPrefix.bind(this.store)
      : expectedRetainedCount === current.turnMappings.length - 1
        ? this.store.replaceReadySessionAfterLastTurn.bind(this.store)
        : undefined;
    if (!replacePrefix) {
      throw new Error("Mapping store does not support multi-turn prefix Session replacement");
    }
    const replaced = await replacePrefix({
      hostThreadId: current.hostThreadId,
      expectedRevision: current.revision,
      expectedNativeSessionRef: current.nativeSessionRef,
      nativeSessionRef,
      turnMappings: mappings,
    });
    const nextRecord = await this.#syncTurnTimes(replaced, snapshot);
    const projection = await projectExternalSnapshot(
      this.store,
      nextRecord,
      snapshot,
      current,
      this.onSubagentChanged,
    );
    return {
      record: await this.#updatePreviewBestEffort(
        nextRecord,
        ownTurns(nextRecord, projection.turns),
        true,
        nextRecord.failedTurns ?? [],
      ),
      ...projection,
    };
  }

  async sessionTreeId(record: StoredThreadRecordV1): Promise<string> {
    let current = record;
    const visited = new Set<string>();
    while (current.subagent || current.forkSource) {
      if (visited.has(current.hostThreadId))
        throw new Error("External Thread Fork tree contains a cycle");
      visited.add(current.hostThreadId);
      const parentId = current.subagent?.parentHostThreadId ?? current.forkSource?.hostThreadId;
      if (!parentId) break;
      const source = await this.find(parentId);
      if (!source) break;
      current = source;
    }
    return current.hostThreadId;
  }

  /** A Side Chat needs its exact stored mapping. For an independent subagent, an exact
   * stored prefix may be extended in memory with the IDs ordinary alignment would use. */
  async projectStoredSnapshot(
    record: StoredThreadRecordV1,
    snapshot: HostThreadSnapshot,
  ): Promise<AlignedExternalSnapshot | null> {
    const ref = record.nativeSessionRef;
    const mappings = record.turnMappings;
    const canExtend = record.subagent && !record.attachedToThreadId && !record.failedTurns?.length;
    if (
      !ref ||
      record.state !== "ready" ||
      mappings.length > snapshot.turns.length ||
      (!canExtend && mappings.length !== snapshot.turns.length) ||
      (!record.subagent && mappings.some(hasDisplacedAntigravityTurn))
    )
      return null;
    const hostIds = new Set<HostTurnId>();
    const nativeKeys = new Set<string>();
    const projectedMappings: StoredTurnMappingV1[] = [];
    for (const [index, turn] of snapshot.turns.entries()) {
      const mapped = mappings[index];
      // Persisted refs have already passed the store schema; new plugin-supplied refs have not.
      if (
        !mapped &&
        (!nativeTurnRefSchema.safeParse(turn.nativeTurnRef).success ||
          (turn.checkpoint !== undefined &&
            !nativeCheckpointRefSchema.safeParse(turn.checkpoint).success))
      )
        return null;
      const key = nativeTurnKey(turn.nativeTurnRef);
      if (
        turn.nativeTurnRef.harnessId !== record.harnessId ||
        turn.nativeTurnRef.nativeSessionId !== ref.nativeSessionId ||
        (turn.checkpoint &&
          (turn.checkpoint.harnessId !== record.harnessId ||
            turn.checkpoint.nativeSessionId !== ref.nativeSessionId)) ||
        (mapped &&
          (!sameNativeTurnRef(turn.nativeTurnRef, mapped.nativeTurnRef) ||
            !sameNativeCheckpointRef(turn.checkpoint, mapped.nativeCheckpointRef))) ||
        nativeKeys.has(key)
      )
        return null;
      const mapping = mapped ?? {
        hostTurnId: newSnapshotTurnId(record, turn.nativeTurnRef),
        nativeTurnRef: turn.nativeTurnRef,
        ...(turn.checkpoint ? { nativeCheckpointRef: turn.checkpoint } : {}),
      };
      if (hostIds.has(mapping.hostTurnId)) return null;
      hostIds.add(mapping.hostTurnId);
      nativeKeys.add(key);
      projectedMappings.push(mapping);
    }
    const projection = await projectExistingExternalSnapshot(
      this.store,
      { ...record, turnMappings: projectedMappings },
      snapshot,
    );
    if (!projection || (await this.find(record.hostThreadId))?.revision !== record.revision)
      return null;
    return { record, ...projection };
  }

  async alignSnapshot(
    record: StoredThreadRecordV1,
    snapshot: HostThreadSnapshot,
    failures: readonly FailedTurn[] = record.failedTurns ?? [],
    options?: {
      preserveUpdatedAt?: boolean;
      pendingIdentityTurns?: readonly PendingTurnIdentityHint[];
    },
  ): Promise<AlignedExternalSnapshot> {
    const nativeSessionRef = record.nativeSessionRef;
    // Some Harnesses establish their native identity only on the first Turn.
    // An unsent draft has no history to reconcile or persist yet.
    if (record.state === "creating" && !nativeSessionRef && snapshot.turns.length === 0) {
      return { record, turns: [], historicalPlans: new Map() };
    }
    if (!nativeSessionRef || record.state !== "ready") {
      throw new Error("External Thread has no committed Native Session identity");
    }
    for (const turn of snapshot.turns) {
      if (
        turn.nativeTurnRef.harnessId !== record.harnessId ||
        turn.nativeTurnRef.nativeSessionId !== nativeSessionRef.nativeSessionId ||
        (turn.checkpoint &&
          (turn.checkpoint.harnessId !== record.harnessId ||
            turn.checkpoint.nativeSessionId !== nativeSessionRef.nativeSessionId))
      ) {
        throw new Error("External Snapshot identity does not belong to the stored Thread");
      }
    }

    if (!record.subagent && record.turnMappings.some(hasDisplacedAntigravityTurn)) {
      record = await this.store.repairAntigravityTurnMappings(
        record.hostThreadId,
        record.revision,
        snapshot.turns.map(({ nativeTurnRef, checkpoint }) => ({
          nativeTurnRef,
          ...(checkpoint ? { nativeCheckpointRef: checkpoint } : {}),
        })),
      );
    }

    const latest = await this.find(record.hostThreadId);
    if (
      latest &&
      latest.revision > record.revision &&
      latest.state === "ready" &&
      latest.nativeSessionRef?.nativeSessionId === nativeSessionRef.nativeSessionId
    ) {
      record = latest;
      failures = latest.failedTurns ?? failures;
    }

    const mappingsByNative = new Map<string, HostTurnId>();
    const mappedHostTurns = new Set(record.turnMappings.map(({ hostTurnId }) => hostTurnId));
    for (const failure of failures) {
      // A failure's ref is only a recovery hint for an unmapped Host Turn.
      if (failure.nativeTurnRef && !mappedHostTurns.has(failure.hostTurnId))
        mappingsByNative.set(nativeTurnKey(failure.nativeTurnRef), failure.hostTurnId);
    }
    for (const mapping of record.turnMappings) {
      mappingsByNative.set(nativeTurnKey(mapping.nativeTurnRef), mapping.hostTurnId);
    }
    const resolvedHostTurnIds: (HostTurnId | undefined)[] = snapshot.turns.map((turn) =>
      mappingsByNative.get(nativeTurnKey(turn.nativeTurnRef)),
    );
    for (const failure of failures) {
      if (failure.nativeTurnRef || mappedHostTurns.has(failure.hostTurnId)) continue;
      const submissionId =
        failure.submissionId ?? record.failedTurnSubmissions?.[failure.hostTurnId];
      if (!submissionId) continue;
      const index = snapshot.turns.findIndex((turn) => turn.submissionId === submissionId);
      if (
        index < 0 ||
        resolvedHostTurnIds[index] !== undefined ||
        snapshot.turns.findLastIndex((turn) => turn.submissionId === submissionId) !== index
      )
        continue;
      resolvedHostTurnIds[index] = failure.hostTurnId;
      mappedHostTurns.add(failure.hostTurnId);
    }
    const matchedPending = new Map<HostTurnId, PendingTurnIdentityHint>();
    if (options?.pendingIdentityTurns?.length) {
      for (const pending of options.pendingIdentityTurns) {
        if (mappedHostTurns.has(pending.hostTurnId)) continue;
        if (pending.submissionId !== undefined) {
          const index = snapshot.turns.findIndex(
            (turn) => turn.submissionId === pending.submissionId,
          );
          if (index >= 0 && resolvedHostTurnIds[index] === undefined) {
            resolvedHostTurnIds[index] = pending.hostTurnId;
            mappedHostTurns.add(pending.hostTurnId);
            matchedPending.set(pending.hostTurnId, pending);
          }
          continue;
        }
        let searchStart = 0;
        if (pending.afterHostTurnId !== undefined) {
          const anchorIndex = resolvedHostTurnIds.indexOf(pending.afterHostTurnId);
          if (anchorIndex < 0) continue;
          searchStart = anchorIndex + 1;
        }
        for (let index = searchStart; index < snapshot.turns.length; index += 1) {
          // Autonomous Turns carry empty input and must not claim or block a user Turn's pending identity.
          if (snapshot.turns[index]?.input.length === 0) continue;
          if (resolvedHostTurnIds[index] !== undefined) break;
          resolvedHostTurnIds[index] = pending.hostTurnId;
          mappedHostTurns.add(pending.hostTurnId);
          matchedPending.set(pending.hostTurnId, pending);
          break;
        }
      }
    }
    const orderedMappings = snapshot.turns.map((turn, index): StoredTurnMappingV1 => {
      const hostTurnId =
        resolvedHostTurnIds[index] ?? newSnapshotTurnId(record, turn.nativeTurnRef);
      return {
        hostTurnId,
        nativeTurnRef: turn.nativeTurnRef,
        ...(turn.checkpoint ? { nativeCheckpointRef: turn.checkpoint } : {}),
        ...(matchedPending.has(hostTurnId) ? { liveOutcome: "succeeded" } : {}),
      };
    });

    const mappingsChanged =
      orderedMappings.length !== record.turnMappings.length ||
      orderedMappings.some((mapping, index) => {
        const persisted = record.turnMappings[index];
        return !persisted || !sameMapping(mapping, persisted);
      });
    const reconciled = mappingsChanged
      ? options?.preserveUpdatedAt
        ? await this.store.reconcileTurnMappings(record.hostThreadId, orderedMappings, {
            preserveUpdatedAt: true,
          })
        : await this.store.reconcileTurnMappings(record.hostThreadId, orderedMappings)
      : record;
    const nextRecord = await this.#syncTurnTimes(reconciled, snapshot, matchedPending);
    return this.#projectSnapshot(nextRecord, snapshot, undefined, failures);
  }

  async #syncTurnTimes(
    record: StoredThreadRecordV1,
    snapshot: HostThreadSnapshot,
    matchedPending?: ReadonlyMap<HostTurnId, PendingTurnIdentityHint>,
  ): Promise<StoredThreadRecordV1> {
    if (!this.store.saveTurnTimes) return record;
    const updates: Record<HostTurnId, StoredTurnTimingV1> = {};
    for (const [index, turn] of snapshot.turns.entries()) {
      const mapping = record.turnMappings[index];
      if (!mapping) continue;
      const existing = record.turnTimes?.[mapping.hostTurnId];
      const timing =
        normalizeTurnTiming(turn) ??
        (!existing
          ? normalizeTurnTiming(matchedPending?.get(mapping.hostTurnId)?.timing)
          : undefined);
      if (
        timing &&
        (timing.startedAtMs !== existing?.startedAtMs ||
          timing.completedAtMs !== existing?.completedAtMs)
      ) {
        updates[mapping.hostTurnId] = timing;
      }
    }
    return this.#saveTurnTimesBestEffort(record, updates);
  }

  async #saveTurnTimesBestEffort(
    record: StoredThreadRecordV1,
    timings: Record<HostTurnId, StoredTurnTimingV1>,
  ): Promise<StoredThreadRecordV1> {
    if (!this.store.saveTurnTimes || Object.keys(timings).length === 0) return record;
    try {
      return await this.store.saveTurnTimes(record.hostThreadId, timings);
    } catch (error) {
      this.diagnose?.(error);
      return record;
    }
  }

  async #updatePreviewBestEffort(
    record: StoredThreadRecordV1,
    turns: readonly JsonObject[],
    clearMissing = false,
    failures: readonly FailedTurn[] = record.failedTurns ?? [],
  ): Promise<StoredThreadRecordV1> {
    try {
      return await this.updatePreview(record, turns, clearMissing, failures);
    } catch (error) {
      this.diagnose?.(error);
      return record;
    }
  }

  async #projectSnapshot(
    record: StoredThreadRecordV1,
    snapshot: HostThreadSnapshot,
    previous?: StoredThreadRecordV1,
    failures: readonly FailedTurn[] = record.failedTurns ?? [],
  ): Promise<AlignedExternalSnapshot> {
    const projection = await projectExternalSnapshot(
      this.store,
      record,
      snapshot,
      previous,
      this.onSubagentChanged,
    );
    return {
      record: await this.updatePreview(
        record,
        ownTurns(record, projection.turns),
        previous !== undefined,
        failures,
      ),
      ...projection,
    };
  }
}

export function createExternalThreadRecordInput(input: {
  hostThreadId?: HostThreadId;
  createRequestId?: string;
  harnessId: CreateProvisionalThreadInput["harnessId"];
  cwd: string;
  title?: string;
  transportModelId: string;
  ephemeral: boolean;
  historyMode: "legacy" | "paginated";
  projectId?: CreateProvisionalThreadInput["projectId"];
  projectlessWorkspace?: CreateProvisionalThreadInput["projectlessWorkspace"];
  forkSource?: CreateProvisionalThreadInput["forkSource"];
  attachedToThreadId?: CreateProvisionalThreadInput["attachedToThreadId"];
  inheritedTurnCount?: CreateProvisionalThreadInput["inheritedTurnCount"];
  importSourceRef?: CreateProvisionalThreadInput["importSourceRef"];
  subagent?: CreateProvisionalThreadInput["subagent"];
  roleSnapshot?: CreateProvisionalThreadInput["roleSnapshot"];
  scheduleRef?: CreateProvisionalThreadInput["scheduleRef"];
  showInSidebar?: CreateProvisionalThreadInput["showInSidebar"];
  pendingInjectedText?: CreateProvisionalThreadInput["pendingInjectedText"];
}): CreateProvisionalThreadInput {
  return {
    hostThreadId: input.hostThreadId ?? hostThreadIdSchema.parse(randomUUID()),
    createRequestId: input.createRequestId ?? randomUUID(),
    harnessId: input.harnessId,
    cwd: input.cwd,
    ...(input.title ? { title: input.title } : {}),
    transportModelId: input.transportModelId,
    ephemeral: input.ephemeral,
    historyMode: input.historyMode,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.projectlessWorkspace ? { projectlessWorkspace: input.projectlessWorkspace } : {}),
    ...(input.forkSource ? { forkSource: input.forkSource } : {}),
    ...(input.attachedToThreadId ? { attachedToThreadId: input.attachedToThreadId } : {}),
    ...(input.inheritedTurnCount !== undefined
      ? { inheritedTurnCount: input.inheritedTurnCount }
      : {}),
    ...(input.importSourceRef ? { importSourceRef: input.importSourceRef } : {}),
    ...(input.subagent ? { subagent: input.subagent } : {}),
    ...(input.roleSnapshot ? { roleSnapshot: input.roleSnapshot } : {}),
    ...(input.scheduleRef ? { scheduleRef: input.scheduleRef } : {}),
    ...(input.showInSidebar !== undefined ? { showInSidebar: input.showInSidebar } : {}),
    ...(input.pendingInjectedText ? { pendingInjectedText: input.pendingInjectedText } : {}),
  };
}

/** Official Thread section fields; External Threads take them from their Host placement. */
export function threadSectionFields(placement?: StoredSectionPlacementV1): {
  section: StoredSectionPlacementV1["section"] | null;
  sectionEnteredAt: number | null;
} {
  return placement
    ? {
        section: placement.section,
        sectionEnteredAt: Math.floor(Date.parse(placement.enteredAt) / 1_000),
      }
    : { section: null, sectionEnteredAt: null };
}

export function externalThreadValue(input: {
  record: StoredThreadSummaryV1;
  turns: JsonObject[];
  sessionId: string;
  running?: boolean;
  activeFlags?: readonly ("waitingOnApproval" | "waitingOnUserInput")[];
  loaded?: boolean;
  fallbackPreview?: string | undefined;
  placement?: StoredSectionPlacementV1;
}): JsonObject {
  const { record } = input;
  const createdAt = Math.floor(Date.parse(record.createdAt) / 1_000);
  const updatedAt = Math.floor(Date.parse(record.updatedAt) / 1_000);
  // A Side Chat's preview comes from its own Turns only, and the record keeps it. Turns passed
  // here may still include the history it inherited.
  const previewText =
    record.preview ??
    input.fallbackPreview ??
    (record.attachedToThreadId ? undefined : firstUserMessagePreview(input.turns)) ??
    "";
  return {
    id: record.hostThreadId,
    sessionId: input.sessionId,
    path: null,
    cwd: record.cwd,
    archived: record.archived ?? false,
    source: record.subagent
      ? {
          subAgent: {
            thread_spawn: {
              parent_thread_id: record.subagent.parentHostThreadId,
              depth: 1,
              agent_path: null,
              agent_nickname: record.title || null,
              agent_role: record.subagent.role ?? null,
            },
          },
        }
      : "vscode",
    threadSource: record.subagent ? "subAgentThreadSpawn" : null,
    modelProvider: "codexhost",
    cliVersion: "codexhost",
    [THREAD_STEER_STRICT_TARGET_FIELD]: true,
    [THREAD_STEER_CONFIRM_FIELD]: true,
    createdAt,
    updatedAt,
    recencyAt: updatedAt,
    status:
      input.loaded === false
        ? { type: "notLoaded" }
        : input.running
          ? { type: "active", activeFlags: input.activeFlags ? [...input.activeFlags] : [] }
          : { type: "idle" },
    turns: input.turns,
    preview: previewText,
    name: record.title || null,
    gitInfo: record.gitInfo
      ? {
          branch: record.gitInfo.branch ?? null,
          originUrl: record.gitInfo.originUrl ?? null,
          sha: record.gitInfo.sha ?? null,
        }
      : null,
    // A Side Chat forked before its source completed a Turn has no fork boundary Turn.
    forkedFromId: record.forkSource?.hostThreadId ?? record.attachedToThreadId ?? null,
    ...(record.attachedToThreadId ? { attachedToThreadId: record.attachedToThreadId } : {}),
    ...(record.importSourceRef &&
    record.nativeSessionRef &&
    record.importSourceRef.nativeSessionId !== record.nativeSessionRef.nativeSessionId
      ? {
          codexhostImportSource: {
            harnessId: record.importSourceRef.harnessId,
            nativeSessionId: record.importSourceRef.nativeSessionId,
          },
        }
      : {}),
    parentThreadId: record.subagent?.parentHostThreadId ?? null,
    ephemeral: record.ephemeral,
    canAcceptDirectInput: record.subagent ? false : input.loaded === false ? null : true,
    historyMode: record.historyMode,
    ...(record.roleSnapshot ? { roleSnapshot: record.roleSnapshot } : {}),
    ...(record.scheduleRef ? { scheduleRef: record.scheduleRef } : {}),
    ...(record.showInSidebar !== undefined ? { showInSidebar: record.showInSidebar } : {}),
    isPinned: false,
    projectId: record.projectId ?? null,
    ...(record.projectlessWorkspace && !record.projectId
      ? {
          workspaceKind: "projectless",
          projectlessOutputDirectory: record.projectlessWorkspace.outputDirectory,
        }
      : {}),
    daybreakEnabled: record.daybreakEnabled ?? null,
    ...threadSectionFields(input.placement),
    agentNickname: record.subagent ? record.title || null : null,
    agentRole: record.subagent?.role ?? null,
    extra: null,
  };
}
