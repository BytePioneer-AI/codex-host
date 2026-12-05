import { createHash, randomUUID } from "node:crypto";
import type { MappingStore } from "@codexhost/mapping-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_BOARD_MAX_TASKS,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH,
  GROUP_TASK_DETAIL_MAX_LENGTH,
  GROUP_TASK_MAX_ARTIFACTS,
  GROUP_TASK_NOTE_MAX_LENGTH,
  GROUP_TASK_TITLE_MAX_LENGTH,
  encodeGroupMaxAgentHops,
  groupUtf8ByteLength,
  isGroupNoReply,
  resolveGroupMaxAgentHops,
  resolveGroupMemoryMaxBytes,
  type GroupCliListEntry,
  type GroupCliListMember,
  type GroupCliListResult,
  type GroupCliRebindMemberParams,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
  type GroupTaskActorType,
  type GroupTaskArtifact,
  type GroupTaskArtifactKind,
  type GroupTaskBoardState,
  type GroupsAddMemberParams,
  type GroupsCreateParams,
  type GroupsCreateTaskParams,
  type GroupsCreateTaskResult,
  type GroupsDeleteTaskParams,
  type GroupsDeleteTaskResult,
  type GroupsGetParams,
  type GroupsInspectCwdParams,
  type GroupsInspectCwdResult,
  type GroupsListTasksParams,
  type GroupsListTasksResult,
  type GroupsPostMessageParams,
  type GroupsReadMemoryParams,
  type GroupsReadMemoryResult,
  type GroupsReadMessagesParams,
  type GroupsRebindMemberParams,
  type GroupsRebindMemberResult,
  type GroupsRemoveMemberParams,
  type GroupsUpdateMemberParams,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type GroupsUpdateParams,
  type GroupsUpdateTaskParams,
  type GroupsUpdateTaskResult,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { isGitWorkingTree } from "./delegation-worktree.js";
import { packGroupContextWithImages, type GroupMemberActivity } from "./group-context-packer.js";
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
  | "readGroupTasks"
  | "writeGroupTasks"
>;

interface GroupRoomHostOptions extends GroupMemberThreads {
  store: GroupRoomStore;
  allocateDefaultCwd?: (prompt: string) => Promise<ProjectlessWorkspace>;
  startTurn(
    threadId: string,
    context: string,
    claimWake: () => boolean,
    imagePaths?: readonly string[],
  ): Promise<string | null>;
  activeTurn(threadId: string): string | null | undefined;
  changed(roomId: string): void;
  diagnose(error: unknown): void;
}
interface Wake {
  roomId: string;
  memberId: string;
  epoch: number;
  hop: number;
  relayGeneration: number;
}
type FinalText = () => string | undefined | Promise<string | undefined>;
interface Flight {
  wake: Wake;
  bindingGeneration: number;
  startedAtMs: number;
  turnId?: string;
  early: Map<string, FinalText>;
  completing?: boolean;
}

interface CompactionRecovery {
  token: number;
  memory: boolean;
  board: boolean;
}

const now = () => new Date().toISOString();
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const roomMemberKey = (roomId: string, memberId: string) => `${roomId}:${memberId}`;
const roomThreadKey = (roomId: string, threadId: string) => `${roomId}\0${threadId}`;
const wakeKey = (wake: Wake) => roomMemberKey(wake.roomId, wake.memberId);

const TASK_ARTIFACT_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const TASK_ARTIFACT_VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);
const TASK_ARTIFACT_AUDIO_EXTENSIONS = new Set([".mp3"]);

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function inferTaskArtifactKind(filePath: string): GroupTaskArtifactKind {
  const slashIndex = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const base = slashIndex >= 0 ? filePath.slice(slashIndex + 1) : filePath;
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex <= 0) return "file";
  const ext = base.slice(dotIndex).toLowerCase();
  if (TASK_ARTIFACT_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (TASK_ARTIFACT_VIDEO_EXTENSIONS.has(ext)) return "video";
  if (TASK_ARTIFACT_AUDIO_EXTENSIONS.has(ext)) return "audio";
  return "file";
}

function isSafeTaskArtifactPath(rawPath: string): boolean {
  if (!rawPath || /[\u0000-\u001f\u007f]/u.test(rawPath) || hasLoneSurrogate(rawPath)) return false;
  if (rawPath.startsWith("//") || rawPath.startsWith("\\\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(rawPath) && !/^[a-zA-Z]:[/\\]/u.test(rawPath)) {
    return false;
  }
  return true;
}

interface ArtifactOrigin {
  sourceMemberId?: string | undefined;
  cwd?: string | undefined;
}

function normalizeTaskArtifacts(
  artifacts: readonly GroupTaskArtifact[] | undefined,
  defaultOrigin?: ArtifactOrigin,
  existingByPath?: ReadonlyMap<string, GroupTaskArtifact>,
): GroupTaskArtifact[] | undefined {
  if (artifacts === undefined) return undefined;
  if (artifacts.length > GROUP_TASK_MAX_ARTIFACTS) {
    throw invalid(`Task supports at most ${GROUP_TASK_MAX_ARTIFACTS} artifacts`);
  }
  const seen = new Set<string>();
  const normalized: GroupTaskArtifact[] = [];
  for (const item of artifacts) {
    const filePath = item.path.trim();
    if (!filePath) throw invalid("Task artifact path is required");
    if (filePath.length > GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH) {
      throw invalid(
        `Task artifact path must be at most ${GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH} characters`,
      );
    }
    if (!isSafeTaskArtifactPath(filePath)) {
      throw invalid("Task artifact path must be a valid workspace or local file path");
    }
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    const label = item.label?.trim();
    if (label !== undefined && label.length > GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH) {
      throw invalid(
        `Task artifact label must be at most ${GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH} characters`,
      );
    }
    const existing = existingByPath?.get(filePath);
    const sourceMemberId =
      item.sourceMemberId ?? existing?.sourceMemberId ?? defaultOrigin?.sourceMemberId;
    let rawCwd = item.cwd?.trim();
    if (rawCwd === undefined) {
      if (
        existing?.cwd !== undefined &&
        (sourceMemberId === undefined || sourceMemberId === existing.sourceMemberId)
      ) {
        rawCwd = existing.cwd.trim();
      } else if (
        defaultOrigin?.cwd !== undefined &&
        (sourceMemberId === undefined || sourceMemberId === defaultOrigin.sourceMemberId)
      ) {
        rawCwd = defaultOrigin.cwd.trim();
      }
    }
    if (rawCwd !== undefined && rawCwd.length > 0) {
      if (rawCwd.length > GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH || !isSafeTaskArtifactPath(rawCwd)) {
        throw invalid("Task artifact cwd must be a valid workspace or local directory path");
      }
    }
    const kind = item.kind ?? inferTaskArtifactKind(filePath);
    normalized.push({
      path: filePath,
      ...(label ? { label } : {}),
      kind,
      ...(sourceMemberId ? { sourceMemberId } : {}),
      ...(rawCwd ? { cwd: rawCwd } : {}),
    });
  }
  return normalized.length > 0 ? normalized : undefined;
}

function taskArtifactsEqual(
  a: readonly GroupTaskArtifact[] | undefined,
  b: readonly GroupTaskArtifact[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      !left ||
      !right ||
      left.path !== right.path ||
      left.label !== right.label ||
      left.kind !== right.kind ||
      left.sourceMemberId !== right.sourceMemberId ||
      left.cwd !== right.cwd
    ) {
      return false;
    }
  }
  return true;
}

function boardStateHash(state: GroupTaskBoardState): string {
  return sha256Hex(JSON.stringify({ nextShortId: state.nextShortId, tasks: state.tasks }));
}

export class GroupRoomHost {
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #pending = new Map<string, Map<string, Wake>>();
  readonly #flights = new Map<string, Flight>();
  readonly #pumps = new Set<string>();
  readonly #nudged = new Set<string>();
  readonly #relayGenerations = new Map<string, number>();
  readonly #memberBindingGenerations = new Map<string, number>();
  readonly #roomIndexRevisions = new Map<string, number>();
  readonly #compactedRoomThreads = new Map<string, CompactionRecovery>();
  readonly #unresolvedCompactions = new Map<string, Set<string>>();
  readonly #roomMemberThreads = new Map<string, Set<string>>();
  readonly #memberRoomsByThread = new Map<string, Set<string>>();
  #nextBindingGeneration = 0;
  #nextRoomIndexRevision = 0;
  #nextCompactionToken = 0;
  #compactionIndexLoaded = false;
  #compactionIndexPromise: Promise<void> | null = null;
  #pendingCompactionSync: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(private readonly options: GroupRoomHostOptions) {}

  close(): void {
    this.#closed = true;
    this.#pending.clear();
    this.#flights.clear();
    this.#relayGenerations.clear();
    this.#memberBindingGenerations.clear();
    this.#roomIndexRevisions.clear();
    this.#compactedRoomThreads.clear();
    this.#unresolvedCompactions.clear();
    this.#roomMemberThreads.clear();
    this.#memberRoomsByThread.clear();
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
      this.#compactedRoomThreads.set(key, {
        token: ++this.#nextCompactionToken,
        memory: true,
        board: true,
      });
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

  #interruptRelays(roomId: string): number {
    const next = this.#relayGeneration(roomId) + 1;
    this.#relayGenerations.set(roomId, next);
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

  async #reconcileMemoryLocked(room: GroupRoom): Promise<{ room: GroupRoom; content: string }> {
    const content = await this.options.store.readGroupMemory(room.roomId);
    const actualSha256 = sha256Hex(content);
    const diverged =
      (room.memorySha256 !== undefined && room.memorySha256 !== actualSha256) ||
      (room.memorySha256 === undefined && room.memoryVersion === 0 && content.length > 0);
    if (!diverged) return { room, content };
    const previousVersion = room.memoryVersion;
    const previousSha256 = room.memorySha256;
    room.memoryVersion = previousVersion + 1;
    room.memorySha256 = actualSha256;
    try {
      const saved = await this.#save(room);
      return { room: saved, content };
    } catch (error) {
      room.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete room.memorySha256;
      else room.memorySha256 = previousSha256;
      throw error;
    }
  }

  async #readMemoryLocked(room: GroupRoom): Promise<GroupsReadMemoryResult> {
    const { room: reconciled, content } = await this.#reconcileMemoryLocked(room);
    return {
      roomId: reconciled.roomId,
      memoryVersion: reconciled.memoryVersion,
      content,
      updatedAt: reconciled.updatedAt,
    };
  }

  async #updateMemoryLocked(
    room: GroupRoom,
    input: Pick<GroupsUpdateMemoryParams, "content" | "expectedVersion">,
  ): Promise<GroupsUpdateMemoryResult> {
    const maxBytes = resolveGroupMemoryMaxBytes(room);
    if (groupUtf8ByteLength(input.content) > maxBytes) {
      throw invalid(`Shared room memory must be at most ${maxBytes} UTF-8 bytes`);
    }
    const { room: reconciled, content: previousContent } = await this.#reconcileMemoryLocked(room);
    if (input.expectedVersion !== undefined && reconciled.memoryVersion !== input.expectedVersion) {
      throw new DelegationControlError(
        "CONFLICT",
        `Shared room memory version mismatch: expected ${input.expectedVersion}, actual ${reconciled.memoryVersion}`,
        { expectedVersion: input.expectedVersion, actualVersion: reconciled.memoryVersion },
      );
    }
    const previousVersion = reconciled.memoryVersion;
    const previousSha256 = reconciled.memorySha256;
    const normalized = input.content.trim().length === 0 ? "" : input.content;
    await this.options.store.writeGroupMemory(reconciled.roomId, normalized);
    reconciled.memoryVersion = previousVersion + 1;
    reconciled.memorySha256 = sha256Hex(normalized);
    let saved: GroupRoom;
    try {
      saved = await this.#save(reconciled);
    } catch (error) {
      reconciled.memoryVersion = previousVersion;
      if (previousSha256 === undefined) delete reconciled.memorySha256;
      else reconciled.memorySha256 = previousSha256;
      try {
        await this.options.store.writeGroupMemory(reconciled.roomId, previousContent);
      } catch (rollbackError) {
        this.options.diagnose(rollbackError);
      }
      throw error;
    }
    return {
      room: saved,
      memoryVersion: saved.memoryVersion,
      content: normalized,
      updatedAt: saved.updatedAt,
    };
  }

  readMemory({ roomId }: GroupsReadMemoryParams): Promise<GroupsReadMemoryResult> {
    return this.#lock(roomId, async () => this.#readMemoryLocked(await this.#room(roomId)));
  }

  updateMemory(input: GroupsUpdateMemoryParams): Promise<GroupsUpdateMemoryResult> {
    return this.#lock(input.roomId, async () =>
      this.#updateMemoryLocked(await this.#room(input.roomId), input),
    );
  }

  readMemoryFromCli(
    input: GroupsReadMemoryParams,
    callerThreadId?: string,
  ): Promise<GroupsReadMemoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (
        callerThreadId &&
        !room.members.some((m) => m.threadId === callerThreadId && m.status !== "removed")
      ) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "The calling Thread is not a member of this room",
        );
      }
      return this.#readMemoryLocked(room);
    });
  }

  updateMemoryFromCli(
    input: GroupsUpdateMemoryParams,
    callerThreadId?: string,
  ): Promise<GroupsUpdateMemoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (callerThreadId) {
        const member = room.members.find(
          (m) => m.threadId === callerThreadId && m.status !== "removed",
        );
        if (!member) {
          throw new DelegationControlError(
            "FORBIDDEN",
            "The calling Thread is not a member of this room",
          );
        }
        if (member.status !== "active") {
          throw new DelegationControlError(
            "FORBIDDEN",
            "Muted group members cannot update shared room memory",
          );
        }
      }
      return this.#updateMemoryLocked(room, input);
    });
  }

  #resolveCallerActor(
    room: GroupRoom,
    callerThreadId?: string,
  ): { type: GroupTaskActorType; memberId?: string } {
    if (!callerThreadId) return { type: "user" };
    const member = room.members.find(
      (m) => m.threadId === callerThreadId && m.status !== "removed",
    );
    if (!member) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "The calling Thread is not a member of this room",
      );
    }
    return { type: "agent", memberId: member.memberId };
  }

  #resolveTaskAssigneeMemberId(
    room: GroupRoom,
    assigneeMemberId?: string,
    assigneeHandle?: string,
  ): string | undefined {
    if (assigneeMemberId !== undefined && assigneeHandle !== undefined) {
      throw invalid("Provide either assigneeMemberId or assigneeHandle, not both");
    }
    if (assigneeHandle !== undefined) {
      const target = room.members.find(
        (m) => m.handle === assigneeHandle && m.status !== "removed",
      );
      if (!target) throw invalid(`Unknown group handle @${assigneeHandle}`);
      return target.memberId;
    }
    if (assigneeMemberId !== undefined) {
      const target = room.members.find(
        (m) => m.memberId === assigneeMemberId && m.status !== "removed",
      );
      if (!target) throw invalid("Task assignee must be a non-removed room member");
      return target.memberId;
    }
    return undefined;
  }

  #findTaskIndex(
    tasks: readonly GroupTask[],
    target: { taskId?: string | undefined; shortId?: number | undefined },
  ): number {
    if (target.taskId !== undefined) {
      return tasks.findIndex((task) => task.taskId === target.taskId);
    }
    if (target.shortId !== undefined) {
      return tasks.findIndex((task) => task.shortId === target.shortId);
    }
    throw invalid("Provide taskId or shortId");
  }

  async #resolveActorArtifactOrigin(
    room: GroupRoom,
    actor: { type: GroupTaskActorType; memberId?: string },
  ): Promise<ArtifactOrigin | undefined> {
    if (actor.type !== "agent" || actor.memberId === undefined) return undefined;
    const member = room.members.find((m) => m.memberId === actor.memberId);
    const thread = member ? await this.options.getThread(member.threadId).catch(() => null) : null;
    const cwd = thread?.cwd?.trim();
    return {
      sourceMemberId: actor.memberId,
      ...(cwd ? { cwd } : {}),
    };
  }

  async #reconcileBoardLocked(
    room: GroupRoom,
  ): Promise<{ room: GroupRoom; board: GroupTaskBoardState }> {
    const board = await this.options.store.readGroupTasks(room.roomId);
    const actualSha256 = boardStateHash(board);
    const diverged =
      (room.boardSha256 !== undefined && room.boardSha256 !== actualSha256) ||
      (room.boardSha256 === undefined && room.boardVersion === 0 && board.tasks.length > 0);
    if (!diverged) return { room, board };
    const previousVersion = room.boardVersion;
    const previousSha256 = room.boardSha256;
    room.boardVersion = previousVersion + 1;
    room.boardSha256 = actualSha256;
    try {
      const saved = await this.#save(room);
      return { room: saved, board };
    } catch (error) {
      room.boardVersion = previousVersion;
      if (previousSha256 === undefined) delete room.boardSha256;
      else room.boardSha256 = previousSha256;
      throw error;
    }
  }

  async #commitBoardLocked(
    room: GroupRoom,
    previousBoard: GroupTaskBoardState,
    nextBoard: GroupTaskBoardState,
  ): Promise<GroupRoom> {
    const previousVersion = room.boardVersion;
    const previousSha256 = room.boardSha256;
    const persisted = await this.options.store.writeGroupTasks(room.roomId, nextBoard);
    room.boardVersion = previousVersion + 1;
    room.boardSha256 = boardStateHash(persisted);
    try {
      return await this.#save(room);
    } catch (error) {
      room.boardVersion = previousVersion;
      if (previousSha256 === undefined) delete room.boardSha256;
      else room.boardSha256 = previousSha256;
      try {
        await this.options.store.writeGroupTasks(room.roomId, previousBoard);
      } catch (rollbackError) {
        this.options.diagnose(rollbackError);
      }
      throw error;
    }
  }

  async #listTasksLocked(room: GroupRoom): Promise<GroupsListTasksResult> {
    const { room: reconciled, board } = await this.#reconcileBoardLocked(room);
    return {
      roomId: reconciled.roomId,
      boardVersion: reconciled.boardVersion,
      tasks: board.tasks,
      updatedAt: reconciled.updatedAt,
    };
  }

  async #createTaskLocked(
    room: GroupRoom,
    input: Omit<GroupsCreateTaskParams, "roomId"> & { assigneeHandle?: string | undefined },
    actor: { type: GroupTaskActorType; memberId?: string },
  ): Promise<GroupsCreateTaskResult> {
    const title = input.title.trim();
    if (!title) throw invalid("Task title is required");
    if (title.length > GROUP_TASK_TITLE_MAX_LENGTH) {
      throw invalid(`Task title must be at most ${GROUP_TASK_TITLE_MAX_LENGTH} characters`);
    }
    const progressNote = input.progressNote?.trim();
    if (progressNote !== undefined && progressNote.length > GROUP_TASK_NOTE_MAX_LENGTH) {
      throw invalid(`Task progress note must be at most ${GROUP_TASK_NOTE_MAX_LENGTH} characters`);
    }
    const detail = input.detail?.trim();
    if (detail !== undefined && detail.length > GROUP_TASK_DETAIL_MAX_LENGTH) {
      throw invalid(`Task detail must be at most ${GROUP_TASK_DETAIL_MAX_LENGTH} characters`);
    }
    const actorOrigin = await this.#resolveActorArtifactOrigin(room, actor);
    const artifacts = normalizeTaskArtifacts(input.artifacts, actorOrigin);
    const { room: reconciled, board } = await this.#reconcileBoardLocked(room);
    if (board.tasks.length >= GROUP_BOARD_MAX_TASKS) {
      throw invalid(`Group task board supports at most ${GROUP_BOARD_MAX_TASKS} tasks`);
    }
    const assigneeMemberId = this.#resolveTaskAssigneeMemberId(
      reconciled,
      input.assigneeMemberId,
      input.assigneeHandle,
    );
    const timestamp = now();
    const status = input.status ?? "todo";
    const task: GroupTask = {
      taskId: randomUUID(),
      shortId: board.nextShortId,
      roomId: reconciled.roomId,
      title,
      status,
      needsHuman: input.needsHuman ?? false,
      createdByType: actor.type,
      ...(actor.memberId !== undefined ? { createdByMemberId: actor.memberId } : {}),
      ...(assigneeMemberId !== undefined
        ? {
            assigneeMemberId,
            assignedByType: actor.type,
            ...(actor.memberId !== undefined ? { assignedByMemberId: actor.memberId } : {}),
          }
        : {}),
      ...(progressNote ? { progressNote } : {}),
      ...(detail ? { detail } : {}),
      ...(artifacts ? { artifacts } : {}),
      ...(input.sourceMessageSeq !== undefined ? { sourceMessageSeq: input.sourceMessageSeq } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(status === "done" ? { completedAt: timestamp } : {}),
    };
    const saved = await this.#commitBoardLocked(reconciled, board, {
      nextShortId: board.nextShortId + 1,
      tasks: [...board.tasks, task],
    });
    return { room: saved, boardVersion: saved.boardVersion, task };
  }

  async #updateTaskLocked(
    room: GroupRoom,
    input: Omit<GroupsUpdateTaskParams, "roomId" | "taskId"> & {
      taskId?: string | undefined;
      shortId?: number | undefined;
      assigneeHandle?: string | undefined;
    },
    actor: { type: GroupTaskActorType; memberId?: string },
  ): Promise<GroupsUpdateTaskResult> {
    if (
      input.artifacts !== undefined &&
      (input.addArtifacts !== undefined || input.removeArtifactPaths !== undefined)
    ) {
      throw invalid("Cannot combine artifacts with addArtifacts or removeArtifactPaths");
    }
    const { room: reconciled, board } = await this.#reconcileBoardLocked(room);
    const index = this.#findTaskIndex(board.tasks, {
      taskId: input.taskId,
      shortId: input.shortId,
    });
    const existing = index >= 0 ? board.tasks[index] : undefined;
    if (!existing) throw invalid("Group task not found");

    const updated: GroupTask = { ...existing };
    let changed = false;
    const timestamp = now();

    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw invalid("Task title is required");
      if (title.length > GROUP_TASK_TITLE_MAX_LENGTH) {
        throw invalid(`Task title must be at most ${GROUP_TASK_TITLE_MAX_LENGTH} characters`);
      }
      if (title !== updated.title) {
        updated.title = title;
        changed = true;
      }
    }

    if (input.status !== undefined && input.status !== updated.status) {
      updated.status = input.status;
      if (input.status === "done") {
        updated.completedAt = timestamp;
      } else {
        delete updated.completedAt;
      }
      changed = true;
    }

    if (input.assigneeMemberId === null) {
      if (input.assigneeHandle !== undefined) {
        throw invalid("Provide either assigneeMemberId or assigneeHandle, not both");
      }
      if (
        updated.assigneeMemberId !== undefined ||
        updated.assignedByType !== undefined ||
        updated.assignedByMemberId !== undefined
      ) {
        delete updated.assigneeMemberId;
        delete updated.assignedByType;
        delete updated.assignedByMemberId;
        changed = true;
      }
    } else if (input.assigneeMemberId !== undefined || input.assigneeHandle !== undefined) {
      const nextAssignee = this.#resolveTaskAssigneeMemberId(
        reconciled,
        input.assigneeMemberId,
        input.assigneeHandle,
      );
      if (nextAssignee !== undefined && nextAssignee !== updated.assigneeMemberId) {
        updated.assigneeMemberId = nextAssignee;
        updated.assignedByType = actor.type;
        if (actor.memberId !== undefined) updated.assignedByMemberId = actor.memberId;
        else delete updated.assignedByMemberId;
        changed = true;
      }
    }

    if (input.needsHuman !== undefined && input.needsHuman !== updated.needsHuman) {
      updated.needsHuman = input.needsHuman;
      changed = true;
    }

    if (input.progressNote === null) {
      if (updated.progressNote !== undefined) {
        delete updated.progressNote;
        changed = true;
      }
    } else if (input.progressNote !== undefined) {
      const trimmed = input.progressNote.trim();
      if (trimmed.length > GROUP_TASK_NOTE_MAX_LENGTH) {
        throw invalid(
          `Task progress note must be at most ${GROUP_TASK_NOTE_MAX_LENGTH} characters`,
        );
      }
      const nextNote = trimmed.length > 0 ? trimmed : undefined;
      if (nextNote !== updated.progressNote) {
        if (nextNote === undefined) delete updated.progressNote;
        else updated.progressNote = nextNote;
        changed = true;
      }
    }

    if (input.detail === null) {
      if (updated.detail !== undefined) {
        delete updated.detail;
        changed = true;
      }
    } else if (input.detail !== undefined) {
      const trimmed = input.detail.trim();
      if (trimmed.length > GROUP_TASK_DETAIL_MAX_LENGTH) {
        throw invalid(`Task detail must be at most ${GROUP_TASK_DETAIL_MAX_LENGTH} characters`);
      }
      const nextDetail = trimmed.length > 0 ? trimmed : undefined;
      if (nextDetail !== updated.detail) {
        if (nextDetail === undefined) delete updated.detail;
        else updated.detail = nextDetail;
        changed = true;
      }
    }

    if (input.artifacts === null) {
      if (updated.artifacts !== undefined) {
        delete updated.artifacts;
        changed = true;
      }
    } else if (input.artifacts !== undefined) {
      const actorOrigin = await this.#resolveActorArtifactOrigin(reconciled, actor);
      const existingByPath =
        actor.type === "user" && updated.artifacts
          ? new Map(updated.artifacts.map((artifact) => [artifact.path, artifact]))
          : undefined;
      const nextArtifacts = normalizeTaskArtifacts(input.artifacts, actorOrigin, existingByPath);
      if (!taskArtifactsEqual(nextArtifacts, updated.artifacts)) {
        if (nextArtifacts === undefined) delete updated.artifacts;
        else updated.artifacts = nextArtifacts;
        changed = true;
      }
    } else if (input.addArtifacts !== undefined || input.removeArtifactPaths !== undefined) {
      const current = updated.artifacts ?? [];
      const removeSet = new Set(
        (input.removeArtifactPaths ?? []).map((filePath) => filePath.trim()).filter(Boolean),
      );
      const kept = current.filter((artifact) => !removeSet.has(artifact.path));
      const actorOrigin =
        input.addArtifacts && input.addArtifacts.length > 0
          ? await this.#resolveActorArtifactOrigin(reconciled, actor)
          : undefined;
      const additions = normalizeTaskArtifacts(input.addArtifacts, actorOrigin) ?? [];
      const merged: GroupTaskArtifact[] = [...kept];
      const existingPaths = new Set(kept.map((artifact) => artifact.path));
      for (const item of additions) {
        if (existingPaths.has(item.path)) continue;
        existingPaths.add(item.path);
        merged.push(item);
      }
      if (merged.length > GROUP_TASK_MAX_ARTIFACTS) {
        throw invalid(`Task supports at most ${GROUP_TASK_MAX_ARTIFACTS} artifacts`);
      }
      const nextArtifacts = merged.length > 0 ? merged : undefined;
      if (!taskArtifactsEqual(nextArtifacts, updated.artifacts)) {
        if (nextArtifacts === undefined) delete updated.artifacts;
        else updated.artifacts = nextArtifacts;
        changed = true;
      }
    }

    if (input.sourceMessageSeq === null) {
      if (updated.sourceMessageSeq !== undefined) {
        delete updated.sourceMessageSeq;
        changed = true;
      }
    } else if (
      input.sourceMessageSeq !== undefined &&
      input.sourceMessageSeq !== updated.sourceMessageSeq
    ) {
      updated.sourceMessageSeq = input.sourceMessageSeq;
      changed = true;
    }

    if (!changed) {
      return { room: reconciled, boardVersion: reconciled.boardVersion, task: existing };
    }

    updated.updatedAt = timestamp;
    const tasks = [...board.tasks];
    tasks[index] = updated;
    const saved = await this.#commitBoardLocked(reconciled, board, {
      nextShortId: board.nextShortId,
      tasks,
    });
    return { room: saved, boardVersion: saved.boardVersion, task: updated };
  }

  async #deleteTaskLocked(
    room: GroupRoom,
    target: { taskId?: string | undefined; shortId?: number | undefined },
  ): Promise<GroupsDeleteTaskResult> {
    const { room: reconciled, board } = await this.#reconcileBoardLocked(room);
    const index = this.#findTaskIndex(board.tasks, target);
    if (index < 0) {
      return { room: reconciled, boardVersion: reconciled.boardVersion, deleted: false };
    }
    const tasks = board.tasks.filter((_, currentIndex) => currentIndex !== index);
    const saved = await this.#commitBoardLocked(reconciled, board, {
      nextShortId: board.nextShortId,
      tasks,
    });
    return { room: saved, boardVersion: saved.boardVersion, deleted: true };
  }

  listTasks({ roomId }: GroupsListTasksParams): Promise<GroupsListTasksResult> {
    return this.#lock(roomId, async () => this.#listTasksLocked(await this.#room(roomId)));
  }

  createTask(input: GroupsCreateTaskParams): Promise<GroupsCreateTaskResult> {
    return this.#lock(input.roomId, async () =>
      this.#createTaskLocked(await this.#room(input.roomId), input, { type: "user" }),
    );
  }

  updateTask(input: GroupsUpdateTaskParams): Promise<GroupsUpdateTaskResult> {
    return this.#lock(input.roomId, async () =>
      this.#updateTaskLocked(await this.#room(input.roomId), input, { type: "user" }),
    );
  }

  deleteTask(input: GroupsDeleteTaskParams): Promise<GroupsDeleteTaskResult> {
    return this.#lock(input.roomId, async () =>
      this.#deleteTaskLocked(await this.#room(input.roomId), { taskId: input.taskId }),
    );
  }

  listTasksFromCli(
    input: GroupsListTasksParams,
    callerThreadId?: string,
  ): Promise<GroupsListTasksResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#resolveCallerActor(room, callerThreadId);
      return this.#listTasksLocked(room);
    });
  }

  createTaskFromCli(
    input: GroupsCreateTaskParams & { assigneeHandle?: string | undefined },
    callerThreadId?: string,
  ): Promise<GroupsCreateTaskResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const actor = this.#resolveCallerActor(room, callerThreadId);
      return this.#createTaskLocked(room, input, actor);
    });
  }

  updateTaskFromCli(
    input: Omit<GroupsUpdateTaskParams, "taskId"> & {
      taskId?: string | undefined;
      shortId?: number | undefined;
      assigneeHandle?: string | undefined;
    },
    callerThreadId?: string,
  ): Promise<GroupsUpdateTaskResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const actor = this.#resolveCallerActor(room, callerThreadId);
      return this.#updateTaskLocked(room, input, actor);
    });
  }

  deleteTaskFromCli(
    input: { roomId: string; taskId?: string | undefined; shortId?: number | undefined },
    callerThreadId?: string,
  ): Promise<GroupsDeleteTaskResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#resolveCallerActor(room, callerThreadId);
      return this.#deleteTaskLocked(room, { taskId: input.taskId, shortId: input.shortId });
    });
  }

  async inspectCwd({ cwd }: GroupsInspectCwdParams): Promise<GroupsInspectCwdResult> {
    return { isGitRepo: await isGitWorkingTree(cwd) };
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
      boardVersion: 0,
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
      } else if (patch.unmentionedMemberId === null) {
        delete room.unmentionedMemberId;
        if (patch.unmentionedPolicy !== undefined) room.unmentionedPolicy = patch.unmentionedPolicy;
      } else if (patch.unmentionedPolicy !== undefined) {
        room.unmentionedPolicy = patch.unmentionedPolicy;
        delete room.unmentionedMemberId;
      }
      if (patch.title !== undefined) room.title = patch.title;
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
      const maxAgentHops = resolveGroupMaxAgentHops(room);
      if (patch.relayPaused === true || patch.allowAgentMentions === false) {
        this.#interruptRelays(roomId);
      } else {
        this.#clearPending(
          roomId,
          (wake) =>
            wake.hop > 0 &&
            (room.relayPaused ||
              !room.allowAgentMentions ||
              (maxAgentHops > 0 && wake.hop > maxAgentHops)),
        );
      }
      return { room: await this.#save(room) };
    });
  }

  delete({ roomId }: { roomId: string }) {
    return this.#lock(roomId, async () => {
      const deleted = await this.options.store.deleteGroupRoom(roomId);
      this.#roomIndexRevisions.set(roomId, ++this.#nextRoomIndexRevision);
      this.#clearPending(roomId, () => true);
      this.#relayGenerations.delete(roomId);
      this.#purgeRoomBindingGenerations(roomId);
      this.#purgeRoomCompaction(roomId);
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
      }
      if (rosterChanged) room.rosterVersion++;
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
      member.lastBoardVersion = 0;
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
    const breaker = Boolean(
      sender && relayAllowed && targets.length && maxAgentHops > 0 && hop >= maxAgentHops,
    );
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
            sourceTurnId: sourceTurnId ?? activeTurn ?? undefined,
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
        content: `Automatic relay reached the ${maxAgentHops}-hop limit. Waiting for human input.`,
        mentionedMemberIds: [],
        hopCount: hop,
      });
    }
    const saved = await this.#save(room);
    if (breaker) {
      this.#interruptRelays(room.roomId);
    }
    if (!relayAllowed || breaker) targets = [];
    for (const member of targets)
      this.#enqueue(member.threadId, {
        roomId: room.roomId,
        memberId: member.memberId,
        epoch,
        hop: sender ? hop + 1 : 0,
        relayGeneration,
      });
    return { room: saved, message, awakenedMemberIds: targets.map((m) => m.memberId) };
  }

  #roomActivities(room: GroupRoom): GroupMemberActivity[] {
    const activities: GroupMemberActivity[] = [];
    for (const member of room.members) {
      if (member.status === "removed") continue;
      if (this.#flights.has(member.threadId) || this.options.activeTurn(member.threadId)) {
        activities.push({ memberId: member.memberId, state: "working" });
        continue;
      }
      if (this.#pending.get(member.threadId)?.has(roomMemberKey(room.roomId, member.memberId))) {
        activities.push({ memberId: member.memberId, state: "queued" });
      }
    }
    return activities;
  }

  #clearPending(roomId: string, clear: (wake: Wake, threadId: string) => boolean) {
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes)
        if (wake.roomId === roomId && clear(wake, threadId)) wakes.delete(key);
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
    if (!old || this.#preferWake(wake, old)) {
      wakes.set(key, wake);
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

  async #eligible(threadId: string, wake: Wake) {
    const room = await this.options.store.getGroupRoom(wake.roomId);
    const maxAgentHops = room ? resolveGroupMaxAgentHops(room) : 0;
    if (
      !room ||
      (wake.hop > 0 &&
        (!this.#relayValid(room.roomId, wake.relayGeneration) ||
          room.relayPaused ||
          !room.allowAgentMentions ||
          (maxAgentHops > 0 && wake.hop > maxAgentHops)))
    )
      return null;
    const member = room.members.find(
      (m) => m.memberId === wake.memberId && m.threadId === threadId && m.status === "active",
    );
    return member ? { room, member } : null;
  }

  async #drain(threadId: string) {
    while (!this.#closed && !this.#flights.has(threadId)) {
      if (this.options.activeTurn(threadId)) return;
      const wakes = this.#pending.get(threadId);
      const next = wakes?.entries().next().value;
      if (!wakes || !next) return;
      const [key, wake] = next;
      const prepared = await this.#lock(wake.roomId, async () => {
        if (wakes.get(key) !== wake || this.#closed) return null;
        const target = await this.#eligible(threadId, wake);
        if (!target) {
          wakes.delete(key);
          return null;
        }
        const { room, member } = target;
        await this.#pendingCompactionSync;
        if (!this.#compactionIndexLoaded && this.#unresolvedCompactions.size > 0) {
          await this.#ensureCompactionIndex();
        }
        if (!this.#compactionIndexLoaded) {
          this.#consumeUnresolvedCompactionForRoom(wake.roomId, threadId);
        }
        const { messages } = await this.options.store.readGroupMessages(wake.roomId, {
          fromSeq: member.lastDeliveredSeq + 1,
        });
        let activeRoom = room;
        let activeMember = member;
        let memoryContent: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const reconciled = await this.#reconcileMemoryLocked(room);
            activeRoom = reconciled.room;
            activeMember =
              activeRoom.members.find(
                (m) =>
                  m.memberId === wake.memberId && m.threadId === threadId && m.status !== "removed",
              ) ?? member;
            memoryContent = reconciled.content;
            break;
          } catch (error) {
            this.options.diagnose(error);
            memoryContent = undefined;
          }
        }
        let boardTasks: GroupTask[] | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const reconciledBoard = await this.#reconcileBoardLocked(activeRoom);
            activeRoom = reconciledBoard.room;
            activeMember =
              activeRoom.members.find(
                (m) =>
                  m.memberId === wake.memberId && m.threadId === threadId && m.status !== "removed",
              ) ?? activeMember;
            boardTasks = reconciledBoard.board.tasks;
            break;
          } catch (error) {
            this.options.diagnose(error);
            boardTasks = undefined;
          }
        }
        const bindingGeneration = this.#memberBindingGeneration(wake.roomId, wake.memberId);
        const compactionKey = roomThreadKey(wake.roomId, threadId);
        const compaction = this.#compactedRoomThreads.get(compactionKey);
        const compactedToken = compaction?.token ?? 0;
        const compacted = compaction !== undefined;
        const memoryUnavailable = memoryContent === undefined;
        const boardUnavailable = boardTasks === undefined;
        const includeMemory =
          !memoryUnavailable &&
          (compaction?.memory === true ||
            activeMember.lastRosterVersion === 0 ||
            activeMember.lastMemoryVersion !== activeRoom.memoryVersion);
        const includeBoard =
          !boardUnavailable &&
          (compaction?.board === true ||
            activeMember.lastRosterVersion === 0 ||
            activeMember.lastBoardVersion !== activeRoom.boardVersion);
        const packed = packGroupContextWithImages(activeRoom, activeMember, messages, {
          ...(memoryContent !== undefined
            ? { memory: { version: activeRoom.memoryVersion, content: memoryContent } }
            : {}),
          includeMemory,
          ...(boardTasks !== undefined
            ? { board: { version: activeRoom.boardVersion, tasks: boardTasks } }
            : {}),
          includeBoard,
          forceRules: compacted,
          activities: this.#roomActivities(activeRoom),
        });
        const memoryDelivered = !memoryUnavailable && packed.memoryDelivered;
        const boardDelivered = !boardUnavailable && packed.boardDelivered;
        return {
          room: activeRoom,
          member: activeMember,
          context: packed.context,
          imagePaths: packed.imagePaths,
          bindingGeneration,
          compactedToken,
          memoryDelivered,
          boardDelivered,
        };
      });
      if (!prepared) {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        continue;
      }
      if (wakes.get(key) !== wake || this.#closed) continue;
      const flight: Flight = {
        wake: { ...wake },
        bindingGeneration: prepared.bindingGeneration,
        startedAtMs: performance.now(),
        early: new Map(),
      };
      this.#flights.set(threadId, flight);
      // Claim only at the native send boundary. New posts can cancel or coalesce until then.
      let claimed = false;
      const claimWake = () => {
        if (this.#closed || wakes.get(key) !== wake) return false;
        if (wake.hop === 0) {
          flight.wake.relayGeneration = this.#relayGeneration(wake.roomId);
        }
        wakes.delete(key);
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
        await this.#lock(wake.roomId, async () => {
          if (
            this.#memberBindingGeneration(wake.roomId, wake.memberId) !== prepared.bindingGeneration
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
          if (prepared.boardDelivered) {
            member.lastBoardVersion = prepared.room.boardVersion;
          }
          await this.options.store.saveGroupRoom(room);
          const compactionKey = roomThreadKey(wake.roomId, threadId);
          const currentCompaction = this.#compactedRoomThreads.get(compactionKey);
          if (
            prepared.compactedToken > 0 &&
            currentCompaction !== undefined &&
            currentCompaction.token === prepared.compactedToken
          ) {
            if (prepared.memoryDelivered) currentCompaction.memory = false;
            if (prepared.boardDelivered) currentCompaction.board = false;
            if (!currentCompaction.memory && !currentCompaction.board) {
              this.#compactedRoomThreads.delete(compactionKey);
            }
          }
        });
      } catch (error) {
        if (error instanceof DelegationControlError && error.code === "THREAD_BUSY") {
          if (claimed)
            await this.#lock(wake.roomId, async () => {
              const requeued =
                wake.hop === 0
                  ? { ...wake, relayGeneration: this.#relayGeneration(wake.roomId) }
                  : wake;
              const target = await this.#eligible(threadId, requeued);
              if (target) this.#keepWake(threadId, requeued);
            });
          return;
        }
        if (wakes.get(key) === wake) wakes.delete(key);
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
      if (room && sender) await this.#publish(room, { roomId, content }, sender, flight, turnId);
    });
  }
}
