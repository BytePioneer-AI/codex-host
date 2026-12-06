import { randomUUID } from "node:crypto";
import path from "node:path";
import type { MappingStore } from "@codexhost/mapping-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  encodeGroupMaxAgentHops,
  hasGroupNoReplyDirective,
  isGroupNoReply,
  maskGroupMentionCode,
  resolveGroupMaxAgentHops,
  splitGroupMentionSegments,
  type AgentRole,
  type GroupCliListEntry,
  type GroupCliListMember,
  type GroupCliListResult,
  type GroupCliRebindMemberParams,
  type GroupMember,
  type GroupMemoryStoreState,
  type GroupMessage,
  type GroupRoom,
  type GroupsAddMemberParams,
  type GroupsCreateParams,
  type GroupsGetParams,
  type GroupsInspectCwdParams,
  type GroupsInspectCwdResult,
  type GroupsMemoryConsolidateParams,
  type GroupsMemoryConsolidateResult,
  type GroupsMemoryHistoryParams,
  type GroupsMemoryHistoryResult,
  type GroupsMemoryItemAddParams,
  type GroupsMemoryItemAddResult,
  type GroupsMemoryItemGetParams,
  type GroupsMemoryItemGetResult,
  type GroupsMemoryItemReinforceParams,
  type GroupsMemoryItemReinforceResult,
  type GroupsMemoryItemTransitionParams,
  type GroupsMemoryItemTransitionResult,
  type GroupsMemoryItemsListParams,
  type GroupsMemoryItemsListResult,
  type GroupsMemoryPromoteApplyParams,
  type GroupsMemoryPromoteApplyResult,
  type GroupsMemoryPromotePlanParams,
  type GroupsMemoryPromotePlanResult,
  type GroupsMemoryRollbackParams,
  type GroupsMemoryRollbackResult,
  type GroupsPostMessageParams,
  type GroupsReadMemoryParams,
  type GroupsReadMemoryResult,
  type GroupsReadMessagesParams,
  type GroupsRebindMemberParams,
  type GroupsRebindMemberResult,
  type GroupsReflectParams,
  type GroupsReflectResult,
  type GroupsRemoveMemberParams,
  type GroupsStopParams,
  type GroupsStopResult,
  type GroupsUpdateMemberParams,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type GroupsUpdateParams,
  type HarnessId,
  type HostThreadId,
  type SaveAgentRoleInput,
  type ThreadHandoffExpectedGroupMember,
  type ThreadHandoffGroupRebindFailure,
  type ThreadHandoffReboundGroup,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { canAutoInitGitDirectory, inspectGitWorkingTree } from "./delegation-worktree.js";
import { packGroupContextWithImages, type GroupMemberActivity } from "./group-context-packer.js";
import { GroupMemoryController, memberActor } from "./group-memory-controller.js";
import type { UpdateRoleInstructionsIfUnchanged } from "./group-memory-promotion.js";
import {
  buildGroupReflectContext,
  computeGroupImprovementHint,
  createEmptyGroupMemoryStoreState,
  isItemFlaggedHarmful,
  rankGroupMemoryItems,
} from "./group-memory-engine.js";
import { canonicalizeAgentGroupMentions, parseGroupMentions } from "./group-mention-parser.js";
import {
  planGroupMember,
  validateGroupRoster,
  type GroupMemberThreads,
} from "./group-room-members.js";
import {
  allocateProjectlessWorkspace,
  type ProjectlessWorkspace,
} from "./projectless-workspace.js";

type OptionalGroupRoomMemoryMethods = Pick<
  MappingStore,
  | "readGroupMemoryItems"
  | "quarantineCorruptGroupMemoryItems"
  | "writeGroupMemoryItems"
  | "readGroupMemoryHistory"
  | "readGroupMemoryHistorySummaries"
  | "readGroupMemoryHistorySnapshot"
  | "appendGroupMemoryHistory"
  | "readGroupMemoryRollbackIntent"
  | "writeGroupMemoryRollbackIntent"
>;

export type GroupRoomStore = Pick<
  MappingStore,
  | "listGroupRooms"
  | "getGroupRoom"
  | "saveGroupRoom"
  | "deleteGroupRoom"
  | "appendGroupMessage"
  | "readGroupMessages"
  | "readGroupMemory"
  | "writeGroupMemory"
> & {
  [K in keyof OptionalGroupRoomMemoryMethods]?: OptionalGroupRoomMemoryMethods[K] | undefined;
};

interface GroupRoomHostOptions extends GroupMemberThreads {
  store: GroupRoomStore;
  saveRole?: (input: SaveAgentRoleInput) => Promise<AgentRole>;
  updateRoleInstructionsIfUnchanged?: UpdateRoleInstructionsIfUnchanged;
  reflectRetryDelaysMs?: readonly number[];
  allocateDefaultCwd?: (prompt: string) => Promise<ProjectlessWorkspace>;
  startTurn(
    threadId: string,
    context: string,
    claimWake: () => boolean,
    imagePaths?: readonly string[],
  ): Promise<string | null>;
  activeTurn(threadId: string): string | null | undefined;
  isBlocked?: (threadId: string) => boolean;
  changed(roomId: string): void;
  diagnose(error: unknown): void;
}
interface ReflectWakeDirective {
  readonly fromSeq: number;
  readonly requestSeq: number;
  readonly focus?: string | undefined;
}
interface Wake {
  roomId: string;
  memberId: string;
  senderMemberId?: string | undefined;
  epoch: number;
  hop: number;
  relayGeneration: number;
  triggerSeq?: number | undefined;
  reflect?: ReflectWakeDirective | undefined;
}
type FinalText = () => string | undefined | Promise<string | undefined>;
interface Flight {
  wake: Wake;
  bindingGeneration: number;
  previousDeliveredSeq: number;
  startedAtMs: number;
  turnId?: string;
  early: Map<string, FinalText>;
  completing?: boolean;
  cliPostedContents: string[];
  cliAwakenedMemberIds: Set<string>;
}
interface PublishOptions {
  readonly viaCli?: boolean;
  readonly suppressMemberIds?: ReadonlySet<string>;
}

const MAX_RELAY_BUDGET_ENTRIES = 512;
const DEFAULT_REFLECT_RETRY_DELAYS_MS = [250, 1_000] as const;
const now = () => new Date().toISOString();
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const nonBlankErrorMessage = (error: unknown, fallback: string): string => {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};
const roomMemberKey = (roomId: string, memberId: string) => `${roomId}:${memberId}`;
const reflectWakeKey = (roomId: string, memberId: string) =>
  `${roomMemberKey(roomId, memberId)}:reflect`;
const roomThreadKey = (roomId: string, threadId: string) => `${roomId}\0${threadId}`;
const relayBudgetKey = (roomId: string, relayGeneration: number, epoch: number) =>
  `${roomId}:${relayGeneration}:${epoch}`;
const wakeKey = (wake: Wake) =>
  wake.reflect
    ? reflectWakeKey(wake.roomId, wake.memberId)
    : roomMemberKey(wake.roomId, wake.memberId);
function normalizeComparableGroupText(
  text: string,
  members: readonly GroupMember[],
  senderMemberId?: string,
): string {
  const canonical = canonicalizeAgentGroupMentions(text, members, senderMemberId);
  const byMemberId = new Set<string>();
  const byHandle = new Map<string, string>();
  for (const member of members) {
    if (member.status === "removed") continue;
    byMemberId.add(member.memberId);
    const handle = member.handle.trim().toLowerCase();
    if (handle.length > 0) byHandle.set(handle, member.memberId);
  }
  for (const member of members) {
    if (member.status !== "removed") continue;
    byMemberId.add(member.memberId);
    const handle = member.handle.trim().toLowerCase();
    if (handle.length > 0 && !byHandle.has(handle)) byHandle.set(handle, member.memberId);
  }
  let normalized = "";
  let offset = 0;
  for (const segment of splitGroupMentionSegments(maskGroupMentionCode(canonical))) {
    if (segment.kind === "mention") {
      const target = segment.target.trim();
      const resolved = byMemberId.has(target)
        ? target
        : (byHandle.get(target.toLowerCase()) ?? target);
      normalized += `\0mention:${resolved}\0`;
      offset += segment.raw.length;
    } else {
      normalized += canonical.slice(offset, offset + segment.text.length);
      offset += segment.text.length;
    }
  }
  return normalized.replace(/\r\n?/gu, "\n").trim();
}

export class GroupRoomHost {
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #pending = new Map<string, Map<string, Wake>>();
  readonly #flights = new Map<string, Flight>();
  readonly #pumps = new Set<string>();
  readonly #nudged = new Set<string>();
  readonly #handoffPausedThreads = new Set<string>();
  readonly #stoppingRooms = new Set<string>();
  readonly #pausingRelayRooms = new Set<string>();
  readonly #relayGenerations = new Map<string, number>();
  readonly #stopGenerations = new Map<string, number>();
  readonly #roomCurrentEpochs = new Map<string, number>();
  readonly #relayBudgets = new Map<string, number>();
  readonly #memberBindingGenerations = new Map<string, number>();
  readonly #roomIndexRevisions = new Map<string, number>();
  readonly #compactedRoomThreads = new Map<string, number>();
  readonly #unresolvedCompactions = new Map<string, Set<string>>();
  readonly #roomMemberThreads = new Map<string, Set<string>>();
  readonly #memberRoomsByThread = new Map<string, Set<string>>();
  readonly #lastHintedSeqByRoom = new Map<string, number>();
  readonly #reflectRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #reflectRetryAttempts = new Map<string, number>();
  readonly #memory: GroupMemoryController;
  #nextBindingGeneration = 0;
  #nextRoomIndexRevision = 0;
  #nextCompactionToken = 0;
  #nextReflectRequestSeq = 0;
  #compactionIndexLoaded = false;
  #compactionIndexPromise: Promise<void> | null = null;
  #pendingCompactionSync: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(private readonly options: GroupRoomHostOptions) {
    this.#memory = new GroupMemoryController({
      store: options.store,
      environment: options.environment,
      getRole: options.getRole,
      saveRole: options.saveRole,
      updateRoleInstructionsIfUnchanged: options.updateRoleInstructionsIfUnchanged,
      saveRoom: (room) => this.#save(room),
      diagnose: (error) => options.diagnose(error),
      now,
    });
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#reflectRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.#reflectRetryTimers.clear();
    this.#reflectRetryAttempts.clear();
    this.#pending.clear();
    this.#flights.clear();
    this.#handoffPausedThreads.clear();
    this.#stoppingRooms.clear();
    this.#pausingRelayRooms.clear();
    this.#relayGenerations.clear();
    this.#stopGenerations.clear();
    this.#roomCurrentEpochs.clear();
    this.#relayBudgets.clear();
    this.#memberBindingGenerations.clear();
    this.#roomIndexRevisions.clear();
    this.#compactedRoomThreads.clear();
    this.#unresolvedCompactions.clear();
    this.#roomMemberThreads.clear();
    this.#memberRoomsByThread.clear();
    this.#lastHintedSeqByRoom.clear();
    this.#compactionIndexLoaded = false;
    this.#compactionIndexPromise = null;
    this.#pendingCompactionSync = Promise.resolve();
  }

  #memberBindingGeneration(roomId: string, memberId: string): number {
    return this.#memberBindingGenerations.get(roomMemberKey(roomId, memberId)) ?? 0;
  }

  #bumpMemberBindingGeneration(roomId: string, memberId: string): number {
    const next = ++this.#nextBindingGeneration;
    this.#memberBindingGenerations.set(roomMemberKey(roomId, memberId), next);
    return next;
  }

  #purgeRoomBindingGenerations(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of this.#memberBindingGenerations.keys()) {
      if (key.startsWith(prefix)) this.#memberBindingGenerations.delete(key);
    }
  }

  #syncRoomMembershipIndex(room: GroupRoom): void {
    if (this.#closed) return;
    const prevEpoch = this.#roomCurrentEpochs.get(room.roomId) ?? -1;
    if (room.humanEpoch > prevEpoch) {
      this.#roomCurrentEpochs.set(room.roomId, room.humanEpoch);
    }
    const prevThreads = this.#roomMemberThreads.get(room.roomId);
    const nextThreads = new Set<string>();
    for (const member of room.members) {
      if (member.status !== "removed") {
        nextThreads.add(member.threadId);
      }
    }
    if (prevThreads) {
      for (const oldThreadId of prevThreads) {
        if (nextThreads.has(oldThreadId)) continue;
        const rooms = this.#memberRoomsByThread.get(oldThreadId);
        if (rooms) {
          rooms.delete(room.roomId);
          if (rooms.size === 0) this.#memberRoomsByThread.delete(oldThreadId);
        }
        this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, oldThreadId));
      }
    }
    if (nextThreads.size > 0) {
      this.#roomMemberThreads.set(room.roomId, nextThreads);
      for (const threadId of nextThreads) {
        let rooms = this.#memberRoomsByThread.get(threadId);
        if (!rooms) {
          rooms = new Set<string>();
          this.#memberRoomsByThread.set(threadId, rooms);
        }
        rooms.add(room.roomId);
      }
    } else {
      this.#roomMemberThreads.delete(room.roomId);
    }
  }

  #purgeRoomCompaction(roomId: string): void {
    const threads = this.#roomMemberThreads.get(roomId);
    if (threads) {
      for (const threadId of threads) {
        const rooms = this.#memberRoomsByThread.get(threadId);
        if (rooms) {
          rooms.delete(roomId);
          if (rooms.size === 0) this.#memberRoomsByThread.delete(threadId);
        }
        this.#compactedRoomThreads.delete(roomThreadKey(roomId, threadId));
      }
      this.#roomMemberThreads.delete(roomId);
    }
    const prefix = `${roomId}\0`;
    for (const key of this.#compactedRoomThreads.keys()) {
      if (key.startsWith(prefix)) this.#compactedRoomThreads.delete(key);
    }
    this.#excludeUnresolvedCompaction(roomId);
  }

  #excludeUnresolvedCompaction(roomId: string, threadId?: string): void {
    if (threadId !== undefined) {
      this.#unresolvedCompactions.get(threadId)?.add(roomId);
      return;
    }
    for (const marked of this.#unresolvedCompactions.values()) {
      marked.add(roomId);
    }
  }

  #flushUnresolvedCompactions(): void {
    if (this.#closed || this.#unresolvedCompactions.size === 0) return;
    const pending = [...this.#unresolvedCompactions.entries()];
    this.#unresolvedCompactions.clear();
    for (const [threadId, marked] of pending) {
      const loadedRooms = this.#memberRoomsByThread.get(threadId);
      if (!loadedRooms || loadedRooms.size === 0) continue;
      this.#markCompactedForRooms(threadId, loadedRooms, marked);
    }
  }

  #consumeUnresolvedCompactionForRoom(roomId: string, threadId: string): void {
    const marked = this.#unresolvedCompactions.get(threadId);
    if (!marked || marked.has(roomId)) return;
    this.#markCompactedForRooms(threadId, [roomId]);
    marked.add(roomId);
  }

  #syncRoomsFromListSnapshot(rooms: readonly GroupRoom[], snapshotRevision: number): void {
    for (const room of rooms) {
      if ((this.#roomIndexRevisions.get(room.roomId) ?? 0) > snapshotRevision) continue;
      this.#syncRoomMembershipIndex(room);
    }
  }

  #ensureCompactionIndex(): Promise<void> {
    if (this.#compactionIndexLoaded) return Promise.resolve();
    if (!this.#compactionIndexPromise) {
      const snapshotRevision = this.#nextRoomIndexRevision;
      this.#compactionIndexPromise = this.options.store
        .listGroupRooms()
        .then((rooms) => {
          if (this.#closed) return;
          this.#syncRoomsFromListSnapshot(rooms, snapshotRevision);
          this.#compactionIndexLoaded = true;
          this.#flushUnresolvedCompactions();
        })
        .catch((error) => {
          this.options.diagnose(error);
        })
        .finally(() => {
          this.#compactionIndexPromise = null;
        });
    }
    return this.#compactionIndexPromise;
  }

  #markCompactedForRooms(threadId: string, rooms: Iterable<string>, skip?: ReadonlySet<string>) {
    for (const roomId of rooms) {
      if (skip?.has(roomId)) continue;
      const key = roomThreadKey(roomId, threadId);
      this.#compactedRoomThreads.set(key, ++this.#nextCompactionToken);
    }
  }

  threadCompacted(threadId: string): void {
    if (this.#closed) return;
    const knownRooms = this.#memberRoomsByThread.get(threadId);
    if (this.#compactionIndexLoaded) {
      if (!knownRooms || knownRooms.size === 0) return;
      this.#markCompactedForRooms(threadId, knownRooms);
      return;
    }
    const marked = new Set<string>();
    if (knownRooms && knownRooms.size > 0) {
      for (const roomId of knownRooms) marked.add(roomId);
      this.#markCompactedForRooms(threadId, marked);
    }
    const existing = this.#unresolvedCompactions.get(threadId);
    if (existing) {
      for (const roomId of [...existing]) {
        if (!marked.has(roomId)) existing.delete(roomId);
      }
      for (const roomId of marked) existing.add(roomId);
    } else {
      this.#unresolvedCompactions.set(threadId, marked);
    }
    const sync = this.#ensureCompactionIndex();
    this.#pendingCompactionSync = this.#pendingCompactionSync.then(() => sync);
  }

  #relayGeneration(roomId: string): number {
    return this.#relayGenerations.get(roomId) ?? 0;
  }

  #purgeRoomRelayBudgets(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of this.#relayBudgets.keys()) {
      if (key.startsWith(prefix)) this.#relayBudgets.delete(key);
    }
  }

  #activeRelayBudgetKeys(): Set<string> {
    const active = new Set<string>();
    for (const [roomId, epoch] of this.#roomCurrentEpochs) {
      active.add(relayBudgetKey(roomId, this.#relayGeneration(roomId), epoch));
    }
    for (const flight of this.#flights.values()) {
      active.add(
        relayBudgetKey(flight.wake.roomId, flight.wake.relayGeneration, flight.wake.epoch),
      );
    }
    for (const wakes of this.#pending.values()) {
      for (const wake of wakes.values()) {
        active.add(relayBudgetKey(wake.roomId, wake.relayGeneration, wake.epoch));
      }
    }
    return active;
  }

  #recordRelayBudget(key: string, used: number): void {
    this.#relayBudgets.delete(key);
    this.#relayBudgets.set(key, used);
    if (this.#relayBudgets.size <= MAX_RELAY_BUDGET_ENTRIES) return;
    const activeKeys = this.#activeRelayBudgetKeys();
    for (const oldest of this.#relayBudgets.keys()) {
      if (this.#relayBudgets.size <= MAX_RELAY_BUDGET_ENTRIES) break;
      if (oldest === key || activeKeys.has(oldest)) continue;
      this.#relayBudgets.delete(oldest);
    }
  }

  #wakeRoomPendingThreads(roomId: string): void {
    for (const [threadId, wakes] of this.#pending) {
      for (const wake of wakes.values()) {
        if (wake.roomId === roomId) {
          this.threadIdle(threadId);
          break;
        }
      }
    }
  }

  #interruptRelays(roomId: string): number {
    const next = this.#relayGeneration(roomId) + 1;
    this.#relayGenerations.set(roomId, next);
    this.#purgeRoomRelayBudgets(roomId);
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId !== roomId) continue;
        if (wake.hop > 0) {
          wakes.delete(key);
        } else {
          wakes.set(key, { ...wake, relayGeneration: next });
        }
      }
      if (!wakes.size) this.#pending.delete(threadId);
    }
    return next;
  }

  #relayValid(roomId: string, relayGeneration: number): boolean {
    return relayGeneration === this.#relayGeneration(roomId);
  }

  #lock<T>(roomId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.#locks.get(roomId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.#locks.set(roomId, result);
    const clean = () => {
      if (this.#locks.get(roomId) === result) this.#locks.delete(roomId);
    };
    void result.then(clean, clean);
    return result;
  }

  async #room(roomId: string): Promise<GroupRoom> {
    const room = await this.options.store.getGroupRoom(roomId);
    if (!room) throw invalid(`Group Room not found: ${roomId}`);
    this.#syncRoomMembershipIndex(room);
    return room;
  }

  async #save(room: GroupRoom): Promise<GroupRoom> {
    room.updatedAt = now();
    const saved = await this.options.store.saveGroupRoom(room);
    this.#roomIndexRevisions.set(saved.roomId, ++this.#nextRoomIndexRevision);
    this.#syncRoomMembershipIndex(saved);
    this.options.changed(room.roomId);
    return saved;
  }

  async list() {
    const snapshotRevision = this.#nextRoomIndexRevision;
    const rooms = await this.options.store.listGroupRooms();
    if (this.#closed) return { rooms };
    this.#syncRoomsFromListSnapshot(rooms, snapshotRevision);
    this.#compactionIndexLoaded = true;
    this.#flushUnresolvedCompactions();
    return { rooms };
  }

  async listForThread(threadId?: string, callerThreadId?: string): Promise<GroupCliListResult> {
    const rooms = await this.options.store.listGroupRooms();
    const entries: GroupCliListEntry[] = [];
    for (const room of rooms) {
      const boundMembers = room.members.filter((m) => m.status !== "removed");
      if (callerThreadId && !boundMembers.some((m) => m.threadId === callerThreadId)) continue;
      const targetThreadId = threadId ?? callerThreadId;
      let memberEntry: GroupCliListMember | undefined;
      if (targetThreadId !== undefined) {
        const match = boundMembers.find((m) => m.threadId === targetThreadId);
        if (!match) continue;
        const roleSlug = match.roleSlug ?? match.roleSnapshot?.slug;
        const roleName = match.roleSnapshot?.name;
        memberEntry = {
          memberId: match.memberId,
          threadId: match.threadId,
          handle: match.handle,
          displayName: match.displayName,
          status: match.status,
          harnessId: match.harnessId,
          ...(roleSlug !== undefined ? { roleSlug } : {}),
          ...(roleName !== undefined ? { roleName } : {}),
        };
      }
      entries.push({
        roomId: room.roomId,
        title: room.title,
        memberCount: boundMembers.length,
        updatedAt: room.updatedAt,
        ...(memberEntry !== undefined ? { member: memberEntry } : {}),
      });
    }
    return { rooms: entries };
  }

  get({ roomId, beforeSeq, limit = 50 }: GroupsGetParams) {
    return this.#lock(roomId, async () => {
      const room = await this.options.store.getGroupRoom(roomId);
      if (!room) return { room: null, messages: [], hasMore: false };
      return {
        room,
        ...(await this.options.store.readGroupMessages(roomId, {
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          limit,
        })),
      };
    });
  }

  read({ roomId, fromSeq, toSeq, limit }: GroupsReadMessagesParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq)
        throw invalid("fromSeq must not exceed toSeq");
      const { messages } = await this.options.store.readGroupMessages(roomId, {
        ...(fromSeq === undefined ? {} : { fromSeq }),
        ...(toSeq === undefined ? {} : { toSeq }),
        ...(limit === undefined ? {} : { limit }),
      });
      return { roomId, messages, totalSeq: room.lastSeq };
    });
  }

  #authorizeMember(
    room: GroupRoom,
    callerThreadId: string | undefined,
    mode: "read" | "write",
  ): GroupMember | undefined {
    if (!callerThreadId) return undefined;
    const member = room.members.find(
      (m) => m.threadId === callerThreadId && m.status !== "removed",
    );
    if (!member) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "The calling Thread is not a member of this room",
      );
    }
    if (mode === "write" && member.status !== "active") {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Muted group members cannot update shared room memory",
      );
    }
    return member;
  }

  readMemory({ roomId }: GroupsReadMemoryParams): Promise<GroupsReadMemoryResult> {
    return this.#lock(roomId, async () => this.#memory.readNotesLocked(await this.#room(roomId)));
  }

  updateMemory(input: GroupsUpdateMemoryParams): Promise<GroupsUpdateMemoryResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.updateNotesLocked(await this.#room(input.roomId), input),
    );
  }

  readMemoryFromCli(
    input: GroupsReadMemoryParams,
    callerThreadId?: string,
  ): Promise<GroupsReadMemoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      return this.#memory.readNotesLocked(room);
    });
  }

  updateMemoryFromCli(
    input: GroupsUpdateMemoryParams,
    callerThreadId?: string,
  ): Promise<GroupsUpdateMemoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.updateNotesLocked(room, input, memberActor(member));
    });
  }

  listMemoryItems(input: GroupsMemoryItemsListParams): Promise<GroupsMemoryItemsListResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.listItemsLocked(await this.#room(input.roomId), input),
    );
  }

  listMemoryItemsFromCli(
    input: GroupsMemoryItemsListParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryItemsListResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      return this.#memory.listItemsLocked(room, input);
    });
  }

  getMemoryItem(input: GroupsMemoryItemGetParams): Promise<GroupsMemoryItemGetResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.getItemLocked(await this.#room(input.roomId), input),
    );
  }

  getMemoryItemFromCli(
    input: GroupsMemoryItemGetParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryItemGetResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      return this.#memory.getItemLocked(room, input);
    });
  }

  addMemoryItem(input: GroupsMemoryItemAddParams): Promise<GroupsMemoryItemAddResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.addItemLocked(await this.#room(input.roomId), input, memberActor(undefined)),
    );
  }

  addMemoryItemFromCli(
    input: GroupsMemoryItemAddParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryItemAddResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.addItemLocked(room, input, memberActor(member));
    });
  }

  reinforceMemoryItem(
    input: GroupsMemoryItemReinforceParams,
  ): Promise<GroupsMemoryItemReinforceResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.reinforceItemLocked(
        await this.#room(input.roomId),
        input,
        memberActor(undefined),
      ),
    );
  }

  reinforceMemoryItemFromCli(
    input: GroupsMemoryItemReinforceParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryItemReinforceResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.reinforceItemLocked(room, input, memberActor(member));
    });
  }

  transitionMemoryItem(
    input: GroupsMemoryItemTransitionParams,
  ): Promise<GroupsMemoryItemTransitionResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.transitionItemLocked(
        await this.#room(input.roomId),
        input,
        memberActor(undefined),
      ),
    );
  }

  transitionMemoryItemFromCli(
    input: GroupsMemoryItemTransitionParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryItemTransitionResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.transitionItemLocked(room, input, memberActor(member));
    });
  }

  consolidateMemory(input: GroupsMemoryConsolidateParams): Promise<GroupsMemoryConsolidateResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.consolidateLocked(await this.#room(input.roomId), input, memberActor(undefined)),
    );
  }

  consolidateMemoryFromCli(
    input: GroupsMemoryConsolidateParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryConsolidateResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.consolidateLocked(room, input, memberActor(member));
    });
  }

  readMemoryHistory(input: GroupsMemoryHistoryParams): Promise<GroupsMemoryHistoryResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.readHistoryLocked(await this.#room(input.roomId), input),
    );
  }

  readMemoryHistoryFromCli(
    input: GroupsMemoryHistoryParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryHistoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      return this.#memory.readHistoryLocked(room, input);
    });
  }

  rollbackMemory(input: GroupsMemoryRollbackParams): Promise<GroupsMemoryRollbackResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.rollbackLocked(await this.#room(input.roomId), input, memberActor(undefined)),
    );
  }

  rollbackMemoryFromCli(
    input: GroupsMemoryRollbackParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryRollbackResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.rollbackLocked(room, input, memberActor(member));
    });
  }

  planMemoryPromotion(
    input: GroupsMemoryPromotePlanParams,
  ): Promise<GroupsMemoryPromotePlanResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.planPromotionLocked(await this.#room(input.roomId), input),
    );
  }

  planMemoryPromotionFromCli(
    input: GroupsMemoryPromotePlanParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryPromotePlanResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "write");
      return this.#memory.planPromotionLocked(room, input, {
        redactRoleContext: callerThreadId !== undefined,
      });
    });
  }

  applyMemoryPromotion(
    input: GroupsMemoryPromoteApplyParams,
  ): Promise<GroupsMemoryPromoteApplyResult> {
    return this.#lock(input.roomId, async () =>
      this.#memory.applyPromotionLocked(
        await this.#room(input.roomId),
        input,
        memberActor(undefined),
      ),
    );
  }

  applyMemoryPromotionFromCli(
    input: GroupsMemoryPromoteApplyParams,
    callerThreadId?: string,
  ): Promise<GroupsMemoryPromoteApplyResult> {
    if (callerThreadId) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Group members cannot apply promotions directly; present the diff preview from promote-plan for human confirmation",
      );
    }
    return this.applyMemoryPromotion(input);
  }

  #resolveReflectCurator(
    room: GroupRoom,
    input: Pick<GroupsReflectParams, "memberId" | "memberHandle">,
  ): GroupMember {
    const active = room.members.filter((m) => m.status === "active");
    if (input.memberId !== undefined) {
      const match = active.find((m) => m.memberId === input.memberId);
      if (!match) throw invalid("Reflect target must be an active room member");
      return match;
    }
    if (input.memberHandle !== undefined) {
      const needle = input.memberHandle.toLowerCase();
      const match = active.find((m) => m.handle.toLowerCase() === needle);
      if (!match) throw invalid(`Reflect target @${input.memberHandle} is not an active member`);
      return match;
    }
    const preferredIds = [room.leaderMemberId, room.unmentionedMemberId, room.lastSpeakerMemberId];
    for (const id of preferredIds) {
      if (!id) continue;
      const match = active.find((m) => m.memberId === id);
      if (match) return match;
    }
    const first = active[0];
    if (!first) throw invalid("Group room has no active member to run reflection");
    return first;
  }

  reflect(input: GroupsReflectParams): Promise<GroupsReflectResult> {
    return this.reflectFromCli(input);
  }

  reflectFromCli(
    input: GroupsReflectParams,
    callerThreadId?: string,
  ): Promise<GroupsReflectResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "write");
      const { room: reconciled, itemsState } = await this.#memory.reconcileLocked(room);
      const curator = this.#resolveReflectCurator(reconciled, input);
      const lastConsolidatedSeq = Math.max(
        reconciled.lastConsolidatedSeq ?? 0,
        itemsState?.lastConsolidatedSeq ?? 0,
      );
      const defaultFromSeq =
        reconciled.lastSeq > 0 ? Math.min(reconciled.lastSeq, lastConsolidatedSeq + 1) : 1;
      const fromSeq = input.fromSeq ?? defaultFromSeq;
      if (reconciled.lastSeq > 0 && fromSeq > reconciled.lastSeq) {
        throw invalid(`fromSeq (${fromSeq}) exceeds room lastSeq (${reconciled.lastSeq})`);
      }
      const { messages } = await this.options.store.readGroupMessages(reconciled.roomId, {
        fromSeq,
        ...(reconciled.lastSeq > 0 ? { toSeq: reconciled.lastSeq } : {}),
      });
      const nonSystemCount = messages.filter((msg) => msg.senderType !== "system").length;
      const ranked = itemsState
        ? rankGroupMemoryItems(itemsState.items, { roomLastSeq: reconciled.lastSeq })
        : [];
      const activeItemCount = ranked.filter((entry) => entry.effectiveActive).length;
      const flaggedHarmfulCount = ranked.filter(
        (entry) =>
          entry.item.status !== "superseded" &&
          entry.item.status !== "archived" &&
          isItemFlaggedHarmful(entry.item),
      ).length;
      const promotionCandidateCount = ranked.filter(
        (entry) => entry.effectiveActive && entry.promotionCandidate,
      ).length;

      this.#enqueue(curator.threadId, {
        roomId: reconciled.roomId,
        memberId: curator.memberId,
        epoch: reconciled.humanEpoch,
        hop: 0,
        relayGeneration: this.#relayGeneration(reconciled.roomId),
        reflect: {
          fromSeq,
          requestSeq: ++this.#nextReflectRequestSeq,
          ...(input.focus?.trim() ? { focus: input.focus.trim() } : {}),
        },
      });

      return {
        room: reconciled,
        curatorMemberId: curator.memberId,
        curatorDisplayName: curator.displayName,
        fromSeq,
        toSeq: reconciled.lastSeq,
        messageCount: nonSystemCount,
        activeItemCount,
        flaggedHarmfulCount,
        promotionCandidateCount,
        queued: true,
      };
    });
  }

  async inspectCwd({ cwd, roomId }: GroupsInspectCwdParams): Promise<GroupsInspectCwdResult> {
    let ceilingDirectory: string | undefined;
    if (roomId !== undefined) {
      const room = await this.options.store.getGroupRoom(roomId);
      if (room?.projectlessWorkspace && path.resolve(cwd) === path.resolve(room.defaultCwd)) {
        ceilingDirectory = path.dirname(room.defaultCwd);
      }
    }
    const [inspection, autoInitGitSupported] = await Promise.all([
      inspectGitWorkingTree(cwd, { ceilingDirectory }),
      canAutoInitGitDirectory(cwd, { ceilingDirectory, environment: this.options.environment }),
    ]);
    return {
      isGitRepo: inspection.isGitRepo,
      hasCommits: inspection.hasCommits,
      hasHeadCommit: inspection.hasHeadCommit,
      autoInitGitSupported,
    };
  }

  async create(input: GroupsCreateParams) {
    const room: GroupRoom = {
      roomId: randomUUID(),
      title: input.title ?? "Group Chat",
      defaultCwd: input.defaultCwd ?? "projectless",
      unmentionedPolicy: input.unmentionedPolicy ?? "none",
      allowAgentMentions: input.allowAgentMentions ?? true,
      ...encodeGroupMaxAgentHops(input.maxAgentHops ?? DEFAULT_GROUP_MAX_AGENT_HOPS),
      lastSeq: 0,
      rosterVersion: 1,
      memoryVersion: 0,
      ...(input.memoryMaxBytes !== undefined && input.memoryMaxBytes !== GROUP_MEMORY_MAX_BYTES
        ? { memoryMaxBytes: input.memoryMaxBytes }
        : {}),
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: now(),
      updatedAt: now(),
      members: [],
    };
    const plans: Awaited<ReturnType<typeof planGroupMember>>[] = [];
    for (const inputMember of input.members) {
      const plan = await planGroupMember(room, inputMember, this.options);
      room.members.push(plan.member);
      plans.push(plan);
    }
    if (input.leaderMemberIndex !== undefined) {
      const leader = room.members[input.leaderMemberIndex];
      if (!leader) {
        throw invalid("Leader member index must reference a member in the room");
      }
      room.leaderMemberId = leader.memberId;
      if (room.unmentionedPolicy === "none") {
        room.unmentionedMemberId = leader.memberId;
        room.leaderSyncedDefaultMember = true;
      }
    }
    validateGroupRoster(room);
    if (input.defaultCwd === undefined) {
      const prompt = input.title?.trim() || "group-chat";
      const allocated = this.options.allocateDefaultCwd
        ? await this.options.allocateDefaultCwd(prompt)
        : await allocateProjectlessWorkspace(process.env, prompt);
      room.defaultCwd = allocated.cwd;
      room.projectlessWorkspace = {
        workspaceRoot: allocated.workspaceRoot,
        outputDirectory: allocated.outputDirectory,
      };
      for (const [index, plan] of plans.entries()) {
        if (input.members[index]?.kind !== "existing") {
          plan.member.projectless = true;
        }
      }
    }
    const createdThreads: Array<{ memberIndex: number; displayName: string; threadId: string }> =
      [];
    try {
      for (const [memberIndex, { member, start }] of plans.entries()) {
        if (start) {
          member.threadId = (await start()).threadId;
          createdThreads.push({
            memberIndex,
            displayName: member.displayName,
            threadId: member.threadId,
          });
        }
      }
      validateGroupRoster(room);
      return { room: await this.#save(room) };
    } catch (error) {
      if (createdThreads.length > 0) {
        const code = error instanceof DelegationControlError ? error.code : "DELEGATION_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        const existingDetails = error instanceof DelegationControlError ? error.details : undefined;
        throw new DelegationControlError(code, message, {
          ...existingDetails,
          createdThreads,
        });
      }
      throw error;
    }
  }

  update({ roomId, ...patch }: GroupsUpdateParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const previousLeaderId = room.leaderMemberId;
      const explicitUnmentionedChange =
        patch.unmentionedMemberId !== undefined || patch.unmentionedPolicy !== undefined;
      if (patch.unmentionedMemberId !== undefined && patch.unmentionedMemberId !== null) {
        if (patch.unmentionedPolicy !== undefined && patch.unmentionedPolicy !== "none") {
          throw invalid('A default member can only be set when unmentionedPolicy is "none"');
        }
        if (
          !room.members.some(
            (m) => m.memberId === patch.unmentionedMemberId && m.status !== "removed",
          )
        ) {
          throw invalid("The default reply member must be a non-removed room member");
        }
        room.unmentionedPolicy = "none";
        room.unmentionedMemberId = patch.unmentionedMemberId;
        delete room.leaderSyncedDefaultMember;
      } else if (patch.unmentionedMemberId === null) {
        delete room.unmentionedMemberId;
        delete room.leaderSyncedDefaultMember;
        if (patch.unmentionedPolicy !== undefined) room.unmentionedPolicy = patch.unmentionedPolicy;
      } else if (patch.unmentionedPolicy !== undefined) {
        room.unmentionedPolicy = patch.unmentionedPolicy;
        delete room.unmentionedMemberId;
        delete room.leaderSyncedDefaultMember;
      }
      if (patch.title !== undefined) room.title = patch.title;
      if (patch.leaderMemberId !== undefined) {
        if (patch.leaderMemberId === null) {
          if (room.leaderMemberId !== undefined) {
            if (
              !explicitUnmentionedChange &&
              room.leaderSyncedDefaultMember === true &&
              room.unmentionedMemberId === room.leaderMemberId
            ) {
              delete room.unmentionedMemberId;
            }
            delete room.leaderSyncedDefaultMember;
            delete room.leaderMemberId;
            room.rosterVersion++;
            room.leaderClearedRosterVersion = room.rosterVersion;
          }
        } else {
          const leaderCandidate = room.members.find(
            (m) => m.memberId === patch.leaderMemberId && m.status !== "removed",
          );
          if (!leaderCandidate) {
            throw invalid("The group leader must be a non-removed room member");
          }
          if (leaderCandidate.status === "muted") {
            throw invalid("A muted member cannot be assigned as the group leader");
          }
          if (room.leaderMemberId !== patch.leaderMemberId) {
            room.leaderMemberId = patch.leaderMemberId;
            delete room.leaderClearedRosterVersion;
            room.rosterVersion++;
          } else {
            delete room.leaderClearedRosterVersion;
          }
          if (!explicitUnmentionedChange && room.unmentionedPolicy === "none") {
            const canAutoSyncDefault =
              (previousLeaderId === undefined && room.unmentionedMemberId === undefined) ||
              (room.leaderSyncedDefaultMember === true &&
                room.unmentionedMemberId === previousLeaderId);
            if (canAutoSyncDefault) {
              room.unmentionedMemberId = patch.leaderMemberId;
              room.leaderSyncedDefaultMember = true;
            }
          }
        }
      }
      if (patch.allowAgentMentions !== undefined)
        room.allowAgentMentions = patch.allowAgentMentions;
      if (patch.maxAgentHops !== undefined) {
        const encoded = encodeGroupMaxAgentHops(patch.maxAgentHops);
        room.maxAgentHops = encoded.maxAgentHops;
        if (encoded.relayHopLimit === undefined) delete room.relayHopLimit;
        else room.relayHopLimit = encoded.relayHopLimit;
      }
      if (patch.memoryMaxBytes !== undefined) {
        if (patch.memoryMaxBytes === GROUP_MEMORY_MAX_BYTES) delete room.memoryMaxBytes;
        else room.memoryMaxBytes = patch.memoryMaxBytes;
      }
      if (patch.pinned !== undefined) room.pinned = patch.pinned;
      if (patch.relayPaused !== undefined) room.relayPaused = patch.relayPaused;
      validateGroupRoster(room);
      const interruptsRelays = patch.relayPaused === true || patch.allowAgentMentions === false;
      if (interruptsRelays) this.#pausingRelayRooms.add(roomId);
      let saved: GroupRoom;
      try {
        saved = await this.#save(room);
      } catch (error) {
        if (interruptsRelays) {
          this.#pausingRelayRooms.delete(roomId);
          this.#wakeRoomPendingThreads(roomId);
        }
        throw error;
      }
      const maxAgentHops = resolveGroupMaxAgentHops(saved);
      if (interruptsRelays) {
        this.#interruptRelays(roomId);
        this.#pausingRelayRooms.delete(roomId);
      } else {
        this.#clearPending(
          roomId,
          (wake) =>
            wake.hop > 0 &&
            (saved.relayPaused ||
              !saved.allowAgentMentions ||
              (maxAgentHops > 0 && wake.hop > maxAgentHops) ||
              !this.#relayPermittedByLeader(saved, wake)),
        );
      }
      return { room: saved };
    });
  }

  #stopGeneration(roomId: string): number {
    return this.#stopGenerations.get(roomId) ?? 0;
  }

  stop({ roomId }: GroupsStopParams): Promise<GroupsStopResult> {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      this.#stoppingRooms.add(roomId);
      room.relayPaused = true;
      let saved: GroupRoom;
      try {
        saved = await this.#save(room);
      } catch (error) {
        this.#stoppingRooms.delete(roomId);
        this.#wakeRoomPendingThreads(roomId);
        throw error;
      }
      const clearedMemberIds = new Set<string>();
      this.#stopGenerations.set(roomId, this.#stopGeneration(roomId) + 1);
      this.#relayGenerations.set(roomId, this.#relayGeneration(roomId) + 1);
      this.#purgeRoomRelayBudgets(roomId);
      this.#clearPending(roomId, (wake) => {
        clearedMemberIds.add(wake.memberId);
        return true;
      });
      this.#stoppingRooms.delete(roomId);
      return {
        room: saved,
        clearedPendingMemberIds: [...clearedMemberIds],
      };
    });
  }

  delete({ roomId }: { roomId: string }) {
    return this.#lock(roomId, async () => {
      const deleted = await this.options.store.deleteGroupRoom(roomId);
      this.#roomIndexRevisions.set(roomId, ++this.#nextRoomIndexRevision);
      this.#clearPending(roomId, () => true);
      this.#relayGenerations.delete(roomId);
      this.#stopGenerations.delete(roomId);
      this.#roomCurrentEpochs.delete(roomId);
      this.#purgeRoomRelayBudgets(roomId);
      this.#purgeRoomBindingGenerations(roomId);
      this.#purgeRoomCompaction(roomId);
      this.#lastHintedSeqByRoom.delete(roomId);
      this.#memory.clearRoomPendingPromotions(roomId);
      if (deleted) this.options.changed(roomId);
      return { deleted };
    });
  }

  addMember({ roomId, member: input }: GroupsAddMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const { member, start } = await planGroupMember(room, input, this.options);
      room.members.push(member);
      room.rosterVersion++;
      validateGroupRoster(room);
      if (start) {
        member.threadId = (await start()).threadId;
        validateGroupRoster(room);
      }
      const saved = await this.#save(room);
      this.#excludeUnresolvedCompaction(roomId, member.threadId);
      return { room: saved, member };
    });
  }

  updateMember({ roomId, memberId, ...patch }: GroupsUpdateMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const member = room.members.find((m) => m.memberId === memberId);
      if (!member) throw invalid("Group member not found");
      const wasRemoved = member.status === "removed";
      if (wasRemoved && patch.status !== undefined && patch.status !== "removed")
        throw invalid("Add the Thread again to rejoin the group");
      const normalizedPatch = {
        ...patch,
        ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim() } : {}),
      };
      const changed = Object.entries(normalizedPatch).some(
        ([key, value]) => value !== member[key as keyof GroupMember],
      );
      if (!changed) return { room, member };
      const rosterChanged = Object.entries(normalizedPatch).some(
        ([key, value]) => key !== "showInSidebar" && value !== member[key as keyof GroupMember],
      );
      Object.assign(member, normalizedPatch);
      if (member.status === "removed" && room.unmentionedMemberId === memberId) {
        delete room.unmentionedMemberId;
        delete room.leaderSyncedDefaultMember;
      }
      let clearedLeader = false;
      if (member.status === "removed" && room.leaderMemberId === memberId) {
        if (
          room.leaderSyncedDefaultMember === true &&
          room.unmentionedMemberId === room.leaderMemberId
        ) {
          delete room.unmentionedMemberId;
        }
        delete room.leaderSyncedDefaultMember;
        delete room.leaderMemberId;
        clearedLeader = true;
      }
      if (rosterChanged) room.rosterVersion++;
      if (clearedLeader) {
        room.leaderClearedRosterVersion = room.rosterVersion;
      }
      validateGroupRoster(room);
      const saved = await this.#save(room);
      if (!wasRemoved && member.status === "removed") {
        this.#bumpMemberBindingGeneration(roomId, memberId);
        this.#compactedRoomThreads.delete(roomThreadKey(roomId, member.threadId));
        this.#excludeUnresolvedCompaction(roomId, member.threadId);
      }
      if (member.status !== "active")
        this.#clearPending(roomId, (wake) => wake.memberId === memberId);
      return { room: saved, member };
    });
  }

  async removeMember(input: GroupsRemoveMemberParams) {
    return { room: (await this.updateMember({ ...input, status: "removed" })).room };
  }

  rebindMember(input: GroupsRebindMemberParams): Promise<GroupsRebindMemberResult> {
    return this.#rebind(input);
  }

  rebindMemberFromCli(input: GroupCliRebindMemberParams): Promise<GroupsRebindMemberResult> {
    return this.#rebind(input);
  }

  /**
   * Pause group wake dispatch on `sourceThreadId` while verifying handoff preconditions and
   * creating the target Thread, returning a release function to invoke in `finally`:
   * - Prevents a concurrent group Turn from starting and advancing `lastDeliveredSeq` between
   *   context extraction and seat rebind (queued wakes stay in `#pending` and migrate cleanly).
   * - Rejects immediately when an explicit `expectedGroupMember` no longer points at
   *   `sourceThreadId` or when a group Turn is already running on `sourceThreadId`.
   */
  async beginGroupHandoffGuard(input: {
    sourceThreadId: HostThreadId;
    expectedGroupMember?: ThreadHandoffExpectedGroupMember | undefined;
    rebindGroupMembers: boolean;
  }): Promise<() => void> {
    if (this.#closed) return () => {};
    let released = false;
    const pauseSource = input.rebindGroupMembers;
    if (pauseSource) {
      if (this.#handoffPausedThreads.has(input.sourceThreadId)) {
        throw new DelegationControlError(
          "THREAD_BUSY",
          "A group-synced handoff is already in progress for this session. Wait for it to finish or turn off group seat sync.",
        );
      }
      this.#handoffPausedThreads.add(input.sourceThreadId);
    }
    const release = () => {
      if (released) return;
      released = true;
      if (!pauseSource) return;
      this.#handoffPausedThreads.delete(input.sourceThreadId);
      this.threadIdle(input.sourceThreadId);
    };
    try {
      if (input.expectedGroupMember !== undefined) {
        const expected = input.expectedGroupMember;
        await this.#lock(expected.roomId, async () => {
          const room = await this.options.store.getGroupRoom(expected.roomId);
          const member = room?.members.find((m) => m.memberId === expected.memberId);
          if (!room || !member || member.status === "removed") {
            throw invalid("This group member is no longer active in the group.");
          }
          if (member.threadId !== input.sourceThreadId) {
            throw invalid(
              "This group member's session changed before handoff started. Refresh and try again.",
            );
          }
          if (
            input.rebindGroupMembers &&
            (this.#flights.has(input.sourceThreadId) ||
              Boolean(this.options.activeTurn(input.sourceThreadId)))
          ) {
            throw new DelegationControlError(
              "THREAD_BUSY",
              "Cannot hand off this group member while a Turn is still running. Wait for the current reply to finish and try again.",
            );
          }
        });
        return release;
      }
      if (!input.rebindGroupMembers) return release;
      const hasFlight = this.#flights.has(input.sourceThreadId);
      const hasActiveTurn = Boolean(this.options.activeTurn(input.sourceThreadId));
      if (!hasFlight && !hasActiveTurn) return release;
      if (hasFlight) {
        throw new DelegationControlError(
          "THREAD_BUSY",
          "Cannot hand off this group member while a group Turn is still running. Wait for it to finish or turn off group seat sync.",
        );
      }
      const rooms = await this.options.store.listGroupRooms();
      const isGroupMember = rooms.some((room) =>
        room.members.some(
          (member) => member.status !== "removed" && member.threadId === input.sourceThreadId,
        ),
      );
      if (isGroupMember) {
        throw new DelegationControlError(
          "THREAD_BUSY",
          "Cannot hand off this group member while a Turn is still running. Wait for it to finish or turn off group seat sync.",
        );
      }
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Rebind every non-removed group member seat currently pointing at `sourceThreadId`
   * to the freshly handed-off `targetThread`, preserving seat identity, sidebar visibility,
   * unread message cursor, and queued wakes while returning per-room failures explicitly.
   */
  async rebindThreadsForHandoff(input: {
    sourceThreadId: HostThreadId;
    targetThread: { threadId: HostThreadId; harnessId: HarnessId };
    expectedGroupMember?: ThreadHandoffExpectedGroupMember | undefined;
  }): Promise<{
    reboundGroups: ThreadHandoffReboundGroup[];
    failures: ThreadHandoffGroupRebindFailure[];
  }> {
    if (this.#closed || input.sourceThreadId === input.targetThread.threadId) {
      return { reboundGroups: [], failures: [] };
    }
    let rooms: GroupRoom[];
    try {
      rooms = await this.options.store.listGroupRooms();
    } catch (error) {
      this.options.diagnose(error);
      return {
        reboundGroups: [],
        failures: [
          {
            ...(input.expectedGroupMember
              ? {
                  roomId: input.expectedGroupMember.roomId,
                  memberId: input.expectedGroupMember.memberId,
                }
              : {}),
            message: nonBlankErrorMessage(
              error,
              "Failed to load group rooms while rebinding after handoff.",
            ),
          },
        ],
      };
    }
    const expected = input.expectedGroupMember;
    const matchingRooms: Array<{
      roomId: string;
      roomTitle: string;
      memberId: string;
      displayName: string;
    }> = [];
    for (const room of rooms) {
      const member =
        expected?.roomId === room.roomId
          ? room.members.find(
              (m) =>
                m.status !== "removed" &&
                m.memberId === expected.memberId &&
                m.threadId === input.sourceThreadId,
            )
          : room.members.find((m) => m.status !== "removed" && m.threadId === input.sourceThreadId);
      if (member) {
        matchingRooms.push({
          roomId: room.roomId,
          roomTitle: room.title,
          memberId: member.memberId,
          displayName: member.displayName,
        });
      }
    }
    const reboundGroups: ThreadHandoffReboundGroup[] = [];
    const failures: ThreadHandoffGroupRebindFailure[] = [];
    if (
      expected !== undefined &&
      !matchingRooms.some(
        (candidate) =>
          candidate.roomId === expected.roomId && candidate.memberId === expected.memberId,
      )
    ) {
      const expectedRoom = rooms.find((room) => room.roomId === expected.roomId);
      const expectedMember = expectedRoom?.members.find((m) => m.memberId === expected.memberId);
      failures.push({
        roomId: expected.roomId,
        ...(expectedRoom ? { roomTitle: expectedRoom.title } : {}),
        memberId: expected.memberId,
        ...(expectedMember ? { displayName: expectedMember.displayName } : {}),
        message:
          "Group member seat changed during handoff; target session was created without updating the seat.",
      });
    }
    for (const candidate of matchingRooms) {
      if (this.#closed) break;
      try {
        const outcome = await this.#lock(
          candidate.roomId,
          async (): Promise<
            | { ok: true; entry: ThreadHandoffReboundGroup }
            | { ok: false; failure?: ThreadHandoffGroupRebindFailure }
          > => {
            const room = await this.options.store.getGroupRoom(candidate.roomId);
            if (!room) {
              if (expected?.roomId === candidate.roomId) {
                return {
                  ok: false,
                  failure: {
                    roomId: candidate.roomId,
                    roomTitle: candidate.roomTitle,
                    memberId: candidate.memberId,
                    displayName: candidate.displayName,
                    message: "Group room no longer exists.",
                  },
                };
              }
              return { ok: false };
            }
            const isExpectedRoom = expected?.roomId === room.roomId;
            const member = isExpectedRoom
              ? room.members.find(
                  (m) =>
                    m.status !== "removed" &&
                    m.memberId === expected.memberId &&
                    m.threadId === input.sourceThreadId,
                )
              : room.members.find(
                  (m) => m.status !== "removed" && m.threadId === input.sourceThreadId,
                );
            if (!member) {
              if (isExpectedRoom && expected.memberId === candidate.memberId) {
                return {
                  ok: false,
                  failure: {
                    roomId: room.roomId,
                    roomTitle: room.title,
                    memberId: candidate.memberId,
                    displayName: candidate.displayName,
                    message:
                      "Group member seat changed during handoff; target session was created without updating the seat.",
                  },
                };
              }
              return { ok: false };
            }
            if (
              room.members.some(
                (m) => m.status !== "removed" && m.threadId === input.targetThread.threadId,
              )
            ) {
              return {
                ok: false,
                failure: {
                  roomId: room.roomId,
                  roomTitle: room.title,
                  memberId: member.memberId,
                  displayName: member.displayName,
                  message: "Target Thread is already a member of this room.",
                },
              };
            }
            const previousThreadId = member.threadId;
            const currentBindingGeneration = this.#memberBindingGeneration(
              room.roomId,
              member.memberId,
            );
            const activeFlight = this.#flights.get(previousThreadId);
            const matchingFlight =
              activeFlight &&
              activeFlight.wake.roomId === room.roomId &&
              activeFlight.wake.memberId === member.memberId &&
              activeFlight.bindingGeneration === currentBindingGeneration
                ? activeFlight
                : undefined;
            let nextDeliveredSeq = Math.min(member.lastDeliveredSeq, room.lastSeq);
            if (matchingFlight) {
              nextDeliveredSeq = Math.min(nextDeliveredSeq, matchingFlight.previousDeliveredSeq);
            }
            if (nextDeliveredSeq < room.lastSeq) {
              const { messages } = await this.options.store.readGroupMessages(room.roomId, {
                fromSeq: nextDeliveredSeq + 1,
              });
              for (const msg of messages) {
                if (msg.senderMemberId === member.memberId || msg.senderType === "system") {
                  nextDeliveredSeq = msg.seq;
                } else {
                  break;
                }
              }
            }
            member.threadId = input.targetThread.threadId;
            member.harnessId = input.targetThread.harnessId;
            member.lastRosterVersion = 0;
            member.lastMemoryVersion = 0;
            member.lastDeliveredSeq = nextDeliveredSeq;
            room.rosterVersion++;
            validateGroupRoster(room);
            const saved = await this.#save(room);
            this.#bumpMemberBindingGeneration(saved.roomId, member.memberId);
            this.#compactedRoomThreads.delete(roomThreadKey(saved.roomId, previousThreadId));
            this.#compactedRoomThreads.delete(roomThreadKey(saved.roomId, member.threadId));
            this.#excludeUnresolvedCompaction(saved.roomId, previousThreadId);
            this.#excludeUnresolvedCompaction(saved.roomId, member.threadId);
            const migratedWakes = new Map<string, Wake>();
            const recordMigratedWake = (candidateWake: Wake) => {
              const cloned: Wake = { ...candidateWake, memberId: member.memberId };
              const slotKey = wakeKey(cloned);
              const existing = migratedWakes.get(slotKey);
              if (!existing || this.#preferWake(cloned, existing)) {
                migratedWakes.set(slotKey, cloned);
              }
            };
            if (matchingFlight) recordMigratedWake(matchingFlight.wake);
            for (const [wakeThreadId, wakes] of this.#pending) {
              for (const wake of wakes.values()) {
                if (
                  wake.roomId === saved.roomId &&
                  (wakeThreadId === previousThreadId || wake.memberId === member.memberId)
                ) {
                  recordMigratedWake(wake);
                }
              }
            }
            this.#clearPending(
              saved.roomId,
              (wake, wakeThreadId) =>
                wakeThreadId === previousThreadId || wake.memberId === member.memberId,
            );
            if (member.status === "active") {
              for (const migratedWake of migratedWakes.values()) {
                const nextWake: Wake =
                  migratedWake.hop === 0
                    ? { ...migratedWake, relayGeneration: this.#relayGeneration(saved.roomId) }
                    : migratedWake;
                this.#enqueue(member.threadId, nextWake);
              }
            }
            return {
              ok: true,
              entry: {
                roomId: saved.roomId,
                roomTitle: saved.title,
                memberId: member.memberId,
                displayName: member.displayName,
              },
            };
          },
        );
        if (outcome.ok) {
          reboundGroups.push(outcome.entry);
        } else if (outcome.failure) {
          failures.push(outcome.failure);
        }
      } catch (error) {
        this.options.diagnose(error);
        failures.push({
          roomId: candidate.roomId,
          roomTitle: candidate.roomTitle,
          memberId: candidate.memberId,
          displayName: candidate.displayName,
          message: nonBlankErrorMessage(
            error,
            "Failed to update group member binding after handoff.",
          ),
        });
      }
    }
    return { reboundGroups, failures };
  }

  #rebind(input: {
    roomId: string;
    memberId?: string | undefined;
    memberHandle?: string | undefined;
    threadId: HostThreadId;
    redeliverFrom?: number | undefined;
    note?: string | undefined;
  }): Promise<GroupsRebindMemberResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      let member: GroupMember | undefined;
      if (input.memberId !== undefined) {
        member = room.members.find((m) => m.memberId === input.memberId);
        if (!member) throw invalid("Group member not found");
        if (member.status === "removed") throw invalid("Cannot rebind a removed group member");
      } else if (input.memberHandle !== undefined) {
        member = room.members.find(
          (m) => m.handle === input.memberHandle && m.status !== "removed",
        );
        if (!member) throw invalid(`Unknown group handle @${input.memberHandle}`);
      } else {
        throw invalid("Provide memberId or memberHandle");
      }
      if (input.redeliverFrom !== undefined && input.redeliverFrom > room.lastSeq) {
        throw invalid(
          `redeliverFrom (${input.redeliverFrom}) must not exceed room lastSeq (${room.lastSeq})`,
        );
      }
      if (room.members.some((m) => m.status !== "removed" && m.threadId === input.threadId)) {
        throw invalid("This Thread is already a member of the room");
      }
      const existing = await this.options.getThread(input.threadId);
      if (!existing) {
        throw new DelegationControlError("THREAD_NOT_FOUND", "Member Thread is unavailable");
      }
      const previousThreadId = member.threadId;
      member.threadId = existing.threadId;
      member.harnessId = existing.harnessId;
      member.showInSidebar = true;
      member.lastRosterVersion = 0;
      member.lastMemoryVersion = 0;
      member.lastDeliveredSeq =
        input.redeliverFrom !== undefined ? input.redeliverFrom - 1 : room.lastSeq;
      if (input.note !== undefined) member.note = input.note;
      room.rosterVersion++;
      validateGroupRoster(room);
      const saved = await this.#save(room);
      this.#bumpMemberBindingGeneration(room.roomId, member.memberId);
      this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, previousThreadId));
      this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, member.threadId));
      this.#excludeUnresolvedCompaction(room.roomId, previousThreadId);
      this.#excludeUnresolvedCompaction(room.roomId, member.threadId);
      this.#clearPending(
        input.roomId,
        (wake, wakeThreadId) =>
          wakeThreadId === previousThreadId || wake.memberId === member.memberId,
      );
      const awakened = input.redeliverFrom !== undefined && member.status === "active";
      if (awakened) {
        this.#enqueue(member.threadId, {
          roomId: room.roomId,
          memberId: member.memberId,
          epoch: room.humanEpoch,
          hop: 0,
          relayGeneration: this.#relayGeneration(room.roomId),
        });
      }
      return { room: saved, member, previousThreadId, awakened };
    });
  }

  post(input: GroupsPostMessageParams) {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      return input.notice ? this.#publishNotice(room, input) : this.#publish(room, input);
    });
  }

  postFromCli(input: GroupsPostMessageParams, handles: readonly string[], threadId?: string) {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (input.notice) {
        if (threadId)
          throw new DelegationControlError("FORBIDDEN", "Group members cannot post system notices");
        if (handles.length > 0) throw invalid("--notice cannot be combined with --to");
        return this.#publishNotice(room, input);
      }
      const member = threadId
        ? room.members.find((m) => m.threadId === threadId && m.status !== "removed")
        : undefined;
      if (threadId && !member)
        throw new DelegationControlError(
          "FORBIDDEN",
          "The calling Thread is not a member of this room",
        );
      const targets = handles
        .filter((handle) => handle !== "all")
        .map((handle) => {
          const target = room.members.find((m) => m.handle === handle && m.status !== "removed");
          if (!target) throw invalid(`Unknown group handle @${handle}`);
          return target.memberId;
        });
      return this.#publish(
        room,
        {
          ...input,
          ...(handles.length ? { targetMemberIds: targets } : {}),
          ...(!member && handles.includes("all") ? { mentionAll: true } : {}),
        },
        member,
        member ? this.#flights.get(member.threadId) : undefined,
        undefined,
        { viaCli: true },
      );
    });
  }

  async #append(
    room: GroupRoom,
    entry: Omit<GroupMessage, "roomId" | "seq" | "messageId" | "createdAt">,
  ) {
    // Recover the sequence if the process exited between appending JSONL and saving the room.
    const tail = (await this.options.store.readGroupMessages(room.roomId, { limit: 1 }))
      .messages[0];
    const seq = Math.max(room.lastSeq, tail?.seq ?? 0) + 1;
    const message = await this.options.store.appendGroupMessage({
      ...entry,
      roomId: room.roomId,
      seq,
      messageId: randomUUID(),
      createdAt: now(),
    });
    room.lastSeq = seq;
    return message;
  }

  async #publishNotice(room: GroupRoom, input: GroupsPostMessageParams) {
    if (input.content.trim().length === 0) throw invalid("Notice content is required");
    if (input.content.length > GROUP_NOTICE_MAX_LENGTH)
      throw invalid(`Notice content must be at most ${GROUP_NOTICE_MAX_LENGTH} characters`);
    if (
      (input.targetMemberIds?.length ?? 0) > 0 ||
      input.mentionAll === true ||
      (input.attachments?.length ?? 0) > 0
    ) {
      throw invalid("System notices cannot target members or include attachments");
    }
    const message = await this.#append(room, {
      senderType: "system",
      content: input.content,
      mentionedMemberIds: [],
      hopCount: 0,
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
    });
    const saved = await this.#save(room);
    return { room: saved, message, awakenedMemberIds: [] };
  }

  async #publish(
    room: GroupRoom,
    input: GroupsPostMessageParams,
    sender?: GroupMember,
    flight?: Flight,
    sourceTurnId?: string,
    publishOptions?: PublishOptions,
  ) {
    const senderType = sender ? "agent" : "user";
    const content = sender
      ? canonicalizeAgentGroupMentions(input.content, room.members, sender.memberId)
      : input.content;
    const parsed = parseGroupMentions({
      content,
      senderType,
      members: room.members,
      senderMemberId: sender?.memberId,
    });
    const mentionAll = !sender && (input.mentionAll === true || parsed.mentionAll);
    const active = room.members.filter(
      (m) => m.status === "active" && m.memberId !== sender?.memberId,
    );
    const named = new Set([...parsed.memberIds, ...(input.targetMemberIds ?? [])]);
    const mentioned = active.filter((m) => mentionAll || named.has(m.memberId));
    let targets = mentioned;
    if (sender && room.leaderMemberId !== undefined && sender.memberId !== room.leaderMemberId) {
      // In leader mode, non-leader members may only auto-wake the group leader (no peer-to-peer relays).
      targets = targets.filter((m) => m.memberId === room.leaderMemberId);
    }
    if (!sender && !mentionAll && !parsed.addressed && input.targetMemberIds === undefined) {
      targets =
        room.unmentionedMemberId !== undefined
          ? active.filter((m) => m.memberId === room.unmentionedMemberId)
          : room.unmentionedPolicy === "all"
            ? active
            : room.unmentionedPolicy === "last_speaker"
              ? active.filter((m) => m.memberId === room.lastSpeakerMemberId)
              : [];
    }
    if (sender) {
      if (hasGroupNoReplyDirective(content)) {
        targets = [];
      } else {
        const suppressed = publishOptions?.suppressMemberIds;
        targets = targets.filter(
          (m) => !suppressed?.has(m.memberId) && !this.options.isBlocked?.(m.threadId),
        );
      }
    }
    const activeTurn = sender ? this.options.activeTurn(sender.threadId) : undefined;
    const matchingFlight =
      flight?.turnId && (sourceTurnId ?? activeTurn) === flight.turnId ? flight : undefined;
    const durationMs =
      sender && matchingFlight !== undefined
        ? Math.max(0, Math.round(performance.now() - matchingFlight.startedAtMs))
        : undefined;
    const wake = matchingFlight?.wake;
    const hop = sender ? (wake?.hop ?? 0) : 0;
    const epoch = sender ? (wake?.epoch ?? room.humanEpoch) : room.humanEpoch + 1;
    const currentRelayGeneration = this.#relayGeneration(room.roomId);
    const relayGeneration = sender
      ? (wake?.relayGeneration ?? currentRelayGeneration)
      : currentRelayGeneration;
    const relayAllowed =
      !sender ||
      (room.allowAgentMentions &&
        !room.relayPaused &&
        this.#relayValid(room.roomId, relayGeneration) &&
        (wake
          ? wake.roomId === room.roomId && wake.memberId === sender.memberId
          : !flight && Boolean(activeTurn)));
    const maxAgentHops = resolveGroupMaxAgentHops(room);
    const budgetKey = relayBudgetKey(room.roomId, relayGeneration, epoch);
    const usedRelays = sender ? (this.#relayBudgets.get(budgetKey) ?? 0) : 0;
    const newRelayTargets = sender
      ? targets.filter(
          (m) => !this.#pending.get(m.threadId)?.has(roomMemberKey(room.roomId, m.memberId)),
        )
      : targets;
    const hopLimitHit = Boolean(
      sender && relayAllowed && targets.length && maxAgentHops > 0 && hop >= maxAgentHops,
    );
    const budgetLimitHit = Boolean(
      sender &&
      relayAllowed &&
      !hopLimitHit &&
      newRelayTargets.length > 0 &&
      maxAgentHops > 0 &&
      usedRelays + newRelayTargets.length > maxAgentHops,
    );
    const breaker = hopLimitHit || budgetLimitHit;
    const resolvedSourceTurnId = sourceTurnId ?? activeTurn ?? undefined;
    const message = await this.#append(room, {
      senderType,
      content,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      mentionedMemberIds: mentioned.map((m) => m.memberId),
      hopCount: hop,
      ...(mentionAll ? { mentionAll: true } : {}),
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
      ...(sender
        ? {
            senderMemberId: sender.memberId,
            senderHandle: sender.handle,
            senderName: sender.displayName,
            senderThreadId: sender.threadId,
            ...(resolvedSourceTurnId !== undefined ? { sourceTurnId: resolvedSourceTurnId } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          }
        : {}),
    });
    if (sender) room.lastSpeakerMemberId = sender.memberId;
    else {
      room.humanEpoch = epoch;
      room.relayPaused = false;
    }
    if (breaker) {
      room.relayPaused = true;
      await this.#append(room, {
        senderType: "system",
        content: hopLimitHit
          ? `Automatic relay reached the ${maxAgentHops}-hop limit. Waiting for human input.`
          : `Automatic relay reached the ${maxAgentHops}-wake limit for this round (${usedRelays} used, ${newRelayTargets.length} requested). Waiting for human input.`,
        mentionedMemberIds: [],
        hopCount: hop,
      });
    }
    let saved = await this.#save(room);
    if (breaker) {
      this.#interruptRelays(room.roomId);
    }
    if (!relayAllowed || breaker) targets = [];
    // Re-evaluate pending membership synchronously after all awaits so the charged budget
    // matches the exact set of newly enqueued wakes even if a queued wake was claimed mid-await.
    // If a mid-await claim pushed newly requested wakes past maxAgentHops, trip the same breaker
    // transition (pause room, interrupt relays, and append the limit notice) instead of dropping
    // targets silently.
    if (sender && targets.length > 0 && maxAgentHops > 0) {
      const currentUsed = this.#relayBudgets.get(budgetKey) ?? 0;
      const remainingBudget = Math.max(0, maxAgentHops - currentUsed);
      const actualNewTargets = targets.filter(
        (member) =>
          !this.#pending.get(member.threadId)?.has(roomMemberKey(room.roomId, member.memberId)),
      );
      if (actualNewTargets.length > remainingBudget) {
        targets = [];
        this.#pausingRelayRooms.add(room.roomId);
        room.relayPaused = true;
        try {
          await this.#append(room, {
            senderType: "system",
            content: `Automatic relay reached the ${maxAgentHops}-wake limit for this round (${currentUsed} used, ${actualNewTargets.length} requested). Waiting for human input.`,
            mentionedMemberIds: [],
            hopCount: hop,
          });
          saved = await this.#save(room);
          this.#interruptRelays(room.roomId);
        } catch (error) {
          this.#pausingRelayRooms.delete(room.roomId);
          this.#wakeRoomPendingThreads(room.roomId);
          throw error;
        }
        this.#pausingRelayRooms.delete(room.roomId);
      } else if (actualNewTargets.length > 0) {
        this.#recordRelayBudget(budgetKey, currentUsed + actualNewTargets.length);
      }
    }
    const sameFlightRoomAndMember =
      matchingFlight !== undefined &&
      wake?.roomId === room.roomId &&
      wake?.memberId === sender?.memberId;
    if (publishOptions?.viaCli && sameFlightRoomAndMember) {
      matchingFlight.cliPostedContents.push(
        normalizeComparableGroupText(content, room.members, sender?.memberId),
      );
      for (const member of targets) {
        matchingFlight.cliAwakenedMemberIds.add(member.memberId);
      }
    }
    for (const member of targets)
      this.#enqueue(member.threadId, {
        roomId: room.roomId,
        memberId: member.memberId,
        ...(sender ? { senderMemberId: sender.memberId } : {}),
        epoch,
        hop: sender ? hop + 1 : 0,
        relayGeneration,
        triggerSeq: message.seq,
      });
    return { room: saved, message, awakenedMemberIds: targets.map((m) => m.memberId) };
  }

  #roomActivities(room: GroupRoom): GroupMemberActivity[] {
    const activities: GroupMemberActivity[] = [];
    for (const member of room.members) {
      if (member.status === "removed") continue;
      if (this.options.isBlocked?.(member.threadId)) {
        activities.push({ memberId: member.memberId, state: "blocked" });
        continue;
      }
      if (this.#flights.has(member.threadId) || this.options.activeTurn(member.threadId)) {
        activities.push({ memberId: member.memberId, state: "working" });
        continue;
      }
      const pendingForThread = this.#pending.get(member.threadId);
      if (
        pendingForThread?.has(roomMemberKey(room.roomId, member.memberId)) ||
        pendingForThread?.has(reflectWakeKey(room.roomId, member.memberId))
      ) {
        activities.push({ memberId: member.memberId, state: "queued" });
      }
    }
    return activities;
  }

  #clearReflectRetry(key: string): void {
    const timer = this.#reflectRetryTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#reflectRetryTimers.delete(key);
    }
    this.#reflectRetryAttempts.delete(key);
  }

  #scheduleReflectRetry(threadId: string, key: string, wake: Wake, error: unknown): void {
    this.options.diagnose(error);
    const wakes = this.#pending.get(threadId);
    if (this.#closed || wakes?.get(key) !== wake) {
      this.#clearReflectRetry(key);
      return;
    }
    const delays = this.options.reflectRetryDelaysMs ?? DEFAULT_REFLECT_RETRY_DELAYS_MS;
    const attempt = this.#reflectRetryAttempts.get(key) ?? 0;
    const delayMs = error instanceof DelegationControlError ? undefined : delays[attempt];
    if (delayMs === undefined) {
      this.#clearReflectRetry(key);
      wakes.delete(key);
      if (!wakes.size && this.#pending.get(threadId) === wakes) {
        this.#pending.delete(threadId);
      }
      return;
    }
    this.#reflectRetryAttempts.set(key, attempt + 1);
    const existingTimer = this.#reflectRetryTimers.get(key);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      if (this.#reflectRetryTimers.get(key) === timer) {
        this.#reflectRetryTimers.delete(key);
      }
      if (!this.#closed) this.threadIdle(threadId);
    }, delayMs);
    timer.unref?.();
    this.#reflectRetryTimers.set(key, timer);
  }

  #clearPending(roomId: string, clear: (wake: Wake, threadId: string) => boolean) {
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId === roomId && clear(wake, threadId)) {
          wakes.delete(key);
          this.#clearReflectRetry(key);
        }
      }
      if (!wakes.size) this.#pending.delete(threadId);
    }
  }

  #enqueue(threadId: string, wake: Wake) {
    this.#keepWake(threadId, wake);
    this.threadIdle(threadId);
  }

  #keepWake(threadId: string, wake: Wake) {
    if (this.#closed) return;
    const wakes = this.#pending.get(threadId) ?? new Map<string, Wake>();
    const key = wakeKey(wake);
    const old = wakes.get(key);
    if (!old) {
      if (wake.reflect) this.#clearReflectRetry(key);
      wakes.set(key, wake);
    } else if (wake.reflect && old.reflect) {
      this.#clearReflectRetry(key);
      const winner = this.#preferWake(wake, old) ? wake : old;
      const newerReflect =
        wake.reflect.requestSeq >= old.reflect.requestSeq ? wake.reflect : old.reflect;
      const olderReflect = newerReflect === wake.reflect ? old.reflect : wake.reflect;
      const mergedFocus = newerReflect.focus ?? olderReflect.focus;
      wakes.set(key, {
        ...winner,
        reflect: {
          fromSeq: Math.min(old.reflect.fromSeq, wake.reflect.fromSeq),
          requestSeq: newerReflect.requestSeq,
          ...(mergedFocus !== undefined ? { focus: mergedFocus } : {}),
        },
      });
    } else {
      const winner = this.#preferWake(wake, old) ? wake : old;
      const mergedTriggerSeq =
        winner.triggerSeq === undefined
          ? undefined
          : old.triggerSeq === undefined
            ? wake.triggerSeq
            : wake.triggerSeq === undefined
              ? old.triggerSeq
              : Math.max(old.triggerSeq, wake.triggerSeq);
      wakes.set(key, {
        ...winner,
        ...(mergedTriggerSeq !== undefined ? { triggerSeq: mergedTriggerSeq } : {}),
      });
    }
    this.#pending.set(threadId, wakes);
  }

  #preferWake(candidate: Wake, existing: Wake): boolean {
    if (existing.hop === 0 && candidate.hop > 0) return false;
    if (existing.hop > 0 && candidate.hop === 0) return true;
    if (candidate.relayGeneration !== existing.relayGeneration) {
      return candidate.relayGeneration > existing.relayGeneration;
    }
    if (candidate.epoch !== existing.epoch) {
      return candidate.epoch > existing.epoch;
    }
    return candidate.hop <= existing.hop;
  }

  threadIdle(threadId: string): void {
    if (this.#closed || !this.#pending.has(threadId)) return;
    if (this.#handoffPausedThreads.has(threadId)) return;
    if (this.#pumps.has(threadId)) {
      this.#nudged.add(threadId);
      return;
    }
    if (this.#flights.has(threadId)) return;
    this.#pumps.add(threadId);
    void this.#drain(threadId)
      .catch(this.options.diagnose)
      .finally(() => {
        this.#pumps.delete(threadId);
        if (this.#nudged.delete(threadId)) this.threadIdle(threadId);
      });
  }

  #relayPermittedByLeader(room: GroupRoom, wake: Wake): boolean {
    if (wake.hop === 0 || room.leaderMemberId === undefined) return true;
    return wake.senderMemberId === room.leaderMemberId || wake.memberId === room.leaderMemberId;
  }

  async #eligible(threadId: string, wake: Wake) {
    const room = await this.options.store.getGroupRoom(wake.roomId);
    const maxAgentHops = room ? resolveGroupMaxAgentHops(room) : 0;
    if (
      !room ||
      (wake.hop > 0 &&
        (!this.#relayValid(room.roomId, wake.relayGeneration) ||
          room.relayPaused ||
          !room.allowAgentMentions ||
          (maxAgentHops > 0 && wake.hop > maxAgentHops) ||
          !this.#relayPermittedByLeader(room, wake)))
    )
      return null;
    const member = room.members.find(
      (m) => m.memberId === wake.memberId && m.threadId === threadId && m.status === "active",
    );
    return member ? { room, member } : null;
  }

  async #drain(threadId: string) {
    while (!this.#closed && !this.#flights.has(threadId)) {
      if (this.#handoffPausedThreads.has(threadId)) return;
      if (this.options.activeTurn(threadId)) return;
      const wakes = this.#pending.get(threadId);
      let next: [string, Wake] | undefined;
      if (wakes) {
        for (const entry of wakes.entries()) {
          if (!this.#reflectRetryTimers.has(entry[0])) {
            next = entry;
            break;
          }
        }
      }
      if (!wakes || !next) return;
      const [key, wake] = next;
      let prepared: {
        room: GroupRoom;
        member: GroupMember;
        context: string;
        imagePaths: string[];
        bindingGeneration: number;
        compactedToken: number;
        memoryDelivered: boolean;
        isReflect: boolean;
        sentImprovementHint: boolean;
      } | null;
      try {
        prepared = await this.#lock(wake.roomId, async () => {
          if (wakes.get(key) !== wake || this.#closed) return null;
          const target = await this.#eligible(threadId, wake);
          if (!target) {
            wakes.delete(key);
            this.#clearReflectRetry(key);
            return null;
          }
          const { room, member } = target;
          if (wake.hop > 0 && this.options.isBlocked?.(threadId)) {
            wakes.delete(key);
            return null;
          }
          if (
            wake.hop > 0 &&
            wake.triggerSeq !== undefined &&
            member.lastDeliveredSeq >= wake.triggerSeq
          ) {
            wakes.delete(key);
            return null;
          }
          await this.#pendingCompactionSync;
          if (!this.#compactionIndexLoaded && this.#unresolvedCompactions.size > 0) {
            await this.#ensureCompactionIndex();
          }
          if (!this.#compactionIndexLoaded) {
            this.#consumeUnresolvedCompactionForRoom(wake.roomId, threadId);
          }
          const bindingGeneration = this.#memberBindingGeneration(wake.roomId, wake.memberId);
          if (wake.reflect) {
            const reconciled = await this.#memory.reconcileLocked(room);
            const activeRoom = reconciled.room;
            const activeMember =
              activeRoom.members.find(
                (m) =>
                  m.memberId === wake.memberId && m.threadId === threadId && m.status !== "removed",
              ) ?? member;
            const { messages: reflectMessages } = await this.options.store.readGroupMessages(
              wake.roomId,
              {
                fromSeq: wake.reflect.fromSeq,
                ...(activeRoom.lastSeq > 0 ? { toSeq: activeRoom.lastSeq } : {}),
              },
            );
            const reflectContext = buildGroupReflectContext({
              room: activeRoom,
              curator: activeMember,
              messages: reflectMessages,
              notes: reconciled.content,
              itemsState: reconciled.itemsState ?? createEmptyGroupMemoryStoreState(now()),
              fromSeq: wake.reflect.fromSeq,
              focus: wake.reflect.focus,
            });
            return {
              room: activeRoom,
              member: activeMember,
              context: reflectContext,
              imagePaths: [] as string[],
              bindingGeneration,
              compactedToken: 0,
              memoryDelivered: false,
              isReflect: true,
              sentImprovementHint: false,
            };
          }
          const { messages } = await this.options.store.readGroupMessages(wake.roomId, {
            fromSeq: member.lastDeliveredSeq + 1,
          });
          let latestSelfSeq = 0;
          let latestUnreadOtherSeq = 0;
          for (const msg of messages) {
            if (msg.senderType === "system") continue;
            if (msg.senderThreadId === member.threadId || msg.senderMemberId === member.memberId) {
              if (msg.seq > latestSelfSeq) latestSelfSeq = msg.seq;
            } else if (msg.seq > latestUnreadOtherSeq) {
              latestUnreadOtherSeq = msg.seq;
            }
          }
          const supersededBySelfSeq =
            wake.hop > 0 &&
            wake.triggerSeq !== undefined &&
            latestSelfSeq > 0 &&
            latestUnreadOtherSeq > 0 &&
            latestUnreadOtherSeq < latestSelfSeq
              ? latestSelfSeq
              : undefined;
          let activeRoom = room;
          let activeMember = member;
          let memoryContent: string | undefined;
          let memoryItemsState: GroupMemoryStoreState | null | undefined;
          let memoryItemsDegraded = false;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const reconciled = await this.#memory.reconcileForWakeLocked(room);
              activeRoom = reconciled.room;
              activeMember =
                activeRoom.members.find(
                  (m) =>
                    m.memberId === wake.memberId &&
                    m.threadId === threadId &&
                    m.status !== "removed",
                ) ?? member;
              memoryContent = reconciled.content;
              memoryItemsState = reconciled.itemsState;
              memoryItemsDegraded = reconciled.itemsDegraded === true;
              break;
            } catch (error) {
              this.options.diagnose(error);
              memoryContent = undefined;
              memoryItemsState = undefined;
              memoryItemsDegraded = false;
            }
          }
          const compactionKey = roomThreadKey(wake.roomId, threadId);
          const compactedToken = this.#compactedRoomThreads.get(compactionKey) ?? 0;
          const compacted = compactedToken > 0;
          const memoryUnavailable = memoryContent === undefined;
          // When `.memory-items.json` failed to load and notes are empty, suppress `<memory>` so
          // the packer never emits a misleading `cleared="true"` tag while items are merely degraded.
          const includeMemory =
            memoryContent !== undefined &&
            !(memoryItemsDegraded && memoryContent.trim().length === 0) &&
            (compacted ||
              activeMember.lastRosterVersion === 0 ||
              activeMember.lastMemoryVersion !== activeRoom.memoryVersion);
          const improvementHint = computeGroupImprovementHint({
            room: activeRoom,
            member: activeMember,
            itemsState: memoryItemsState,
            compacted,
            lastHintedSeq: this.#lastHintedSeqByRoom.get(wake.roomId) ?? 0,
          });
          const packed = packGroupContextWithImages(activeRoom, activeMember, messages, {
            ...(memoryContent !== undefined
              ? {
                  memory: {
                    version: activeRoom.memoryVersion,
                    content: memoryContent,
                    ...(memoryItemsState ? { itemsState: memoryItemsState } : {}),
                  },
                }
              : {}),
            includeMemory,
            forceRules: compacted,
            activities: this.#roomActivities(activeRoom),
            ...(supersededBySelfSeq !== undefined ? { supersededBySelfSeq } : {}),
            ...(improvementHint !== undefined ? { improvementHint } : {}),
          });
          const needsMetadataSync = compacted || activeMember.lastRosterVersion === 0;
          if (packed.unreadMessageCount === 0 && !needsMetadataSync) {
            wakes.delete(key);
            return null;
          }
          // Do not mark this memoryVersion delivered while structured items were degraded so
          // normal wakes redeliver the version automatically once `.memory-items.json` recovers.
          const memoryDelivered =
            !memoryUnavailable && !memoryItemsDegraded && packed.memoryDelivered;
          return {
            room: activeRoom,
            member: activeMember,
            context: packed.context,
            imagePaths: packed.imagePaths,
            bindingGeneration,
            compactedToken,
            memoryDelivered,
            isReflect: false,
            sentImprovementHint:
              improvementHint !== undefined && packed.context.includes("<improvement_hint>"),
          };
        });
      } catch (error) {
        if (wake.reflect) {
          this.#scheduleReflectRetry(threadId, key, wake, error);
          continue;
        }
        throw error;
      }
      if (!prepared) {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        continue;
      }
      if (wakes.get(key) !== wake || this.#closed) continue;
      if (this.#handoffPausedThreads.has(threadId)) return;
      const flight: Flight = {
        wake: { ...wake },
        bindingGeneration: prepared.bindingGeneration,
        previousDeliveredSeq: prepared.member.lastDeliveredSeq,
        startedAtMs: performance.now(),
        early: new Map(),
        cliPostedContents: [],
        cliAwakenedMemberIds: new Set(),
      };
      this.#flights.set(threadId, flight);
      // Claim only at the native send boundary. New posts can cancel or coalesce until then.
      let claimed = false;
      let claimedStopGeneration = this.#stopGeneration(wake.roomId);
      const claimWake = () => {
        if (
          this.#closed ||
          this.#handoffPausedThreads.has(threadId) ||
          this.#stoppingRooms.has(wake.roomId) ||
          (wake.hop > 0 && this.#pausingRelayRooms.has(wake.roomId)) ||
          wakes.get(key) !== wake
        ) {
          return false;
        }
        if (wake.hop > 0 && this.options.isBlocked?.(threadId)) {
          wakes.delete(key);
          return false;
        }
        claimedStopGeneration = this.#stopGeneration(wake.roomId);
        if (wake.hop === 0) {
          flight.wake.relayGeneration = this.#relayGeneration(wake.roomId);
        }
        wakes.delete(key);
        this.#clearReflectRetry(key);
        claimed = true;
        return true;
      };
      try {
        const turnId = await this.options.startTurn(
          threadId,
          prepared.context,
          claimWake,
          prepared.imagePaths,
        );
        if (!turnId) continue;
        flight.turnId = turnId;
        if (!prepared.isReflect) {
          await this.#lock(wake.roomId, async () => {
            if (
              this.#memberBindingGeneration(wake.roomId, wake.memberId) !==
              prepared.bindingGeneration
            ) {
              return;
            }
            const room = await this.options.store.getGroupRoom(wake.roomId);
            const member = room?.members.find(
              (m) =>
                m.memberId === wake.memberId && m.threadId === threadId && m.status !== "removed",
            );
            if (!room || !member) return;
            member.lastDeliveredSeq = prepared.room.lastSeq;
            member.lastRosterVersion = prepared.room.rosterVersion;
            if (prepared.memoryDelivered) {
              member.lastMemoryVersion = prepared.room.memoryVersion;
            }
            if (prepared.sentImprovementHint) {
              this.#lastHintedSeqByRoom.set(
                wake.roomId,
                Math.max(this.#lastHintedSeqByRoom.get(wake.roomId) ?? 0, prepared.room.lastSeq),
              );
            }
            await this.options.store.saveGroupRoom(room);
            const compactionKey = roomThreadKey(wake.roomId, threadId);
            if (
              prepared.memoryDelivered &&
              prepared.compactedToken > 0 &&
              this.#compactedRoomThreads.get(compactionKey) === prepared.compactedToken
            ) {
              this.#compactedRoomThreads.delete(compactionKey);
            }
          });
        }
      } catch (error) {
        if (error instanceof DelegationControlError && error.code === "THREAD_BUSY") {
          if (claimed)
            await this.#lock(wake.roomId, async () => {
              if (this.#stopGeneration(wake.roomId) !== claimedStopGeneration) return;
              const requeued =
                wake.hop === 0
                  ? { ...wake, relayGeneration: this.#relayGeneration(wake.roomId) }
                  : wake;
              const target = await this.#eligible(threadId, requeued);
              if (target) this.#keepWake(threadId, requeued);
            });
          return;
        }
        if (wakes.get(key) === wake) {
          wakes.delete(key);
          this.#clearReflectRetry(key);
        }
        this.options.diagnose(error);
      } finally {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        if (!flight.turnId) this.#flights.delete(threadId);
      }
      if (flight.turnId) {
        const finalText = flight.early.get(flight.turnId);
        flight.early.clear();
        if (finalText) this.turnCompleted(threadId, flight.turnId, finalText);
      }
    }
  }

  releaseFlights(predicate: (threadId: string) => boolean): void {
    for (const [threadId, flight] of this.#flights) {
      if (flight.completing || !predicate(threadId)) continue;
      this.#flights.delete(threadId);
      this.threadIdle(threadId);
    }
  }

  turnCompleted(threadId: string, turnId: string, finalText: FinalText): void {
    const flight = this.#flights.get(threadId);
    if (!flight) {
      this.threadIdle(threadId);
      return;
    }
    if (!flight.turnId) {
      flight.early.set(turnId, finalText);
      this.threadIdle(threadId);
      return;
    }
    if (flight.turnId !== turnId || flight.completing) return;
    flight.completing = true;
    void this.#complete(threadId, turnId, flight, finalText)
      .catch(this.options.diagnose)
      .finally(() => {
        this.#flights.delete(threadId);
        this.threadIdle(threadId);
      });
  }

  async #complete(threadId: string, turnId: string, flight: Flight, finalText: FinalText) {
    const { roomId, memberId } = flight.wake;
    const content = await finalText();
    if (this.#closed || !content?.trim() || isGroupNoReply(content)) return;
    await this.#lock(roomId, async () => {
      if (this.#memberBindingGeneration(roomId, memberId) !== flight.bindingGeneration) {
        return;
      }
      const room = await this.options.store.getGroupRoom(roomId);
      const sender = room?.members.find(
        (m) => m.memberId === memberId && m.threadId === threadId && m.status !== "removed",
      );
      if (!room || !sender) return;
      if (
        flight.cliPostedContents.length > 0 &&
        flight.cliPostedContents.includes(
          normalizeComparableGroupText(content, room.members, sender.memberId),
        )
      ) {
        return;
      }
      await this.#publish(
        room,
        { roomId, content },
        sender,
        flight,
        turnId,
        flight.cliAwakenedMemberIds.size > 0
          ? { suppressMemberIds: flight.cliAwakenedMemberIds }
          : undefined,
      );
    });
  }
}
