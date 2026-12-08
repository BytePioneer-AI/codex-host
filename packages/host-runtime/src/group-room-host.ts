import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { MappingStore } from "@codexhost/mapping-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  encodeGroupMaxAgentHops,
  groupUtf8ByteLength,
  hasGroupNoReplyDirective,
  isGroupNoReply,
  maskGroupMentionCode,
  resolveGroupMaxAgentHops,
  resolveGroupMemoryMaxBytes,
  splitGroupMentionSegments,
  type GroupCliListEntry,
  type GroupCliListMember,
  type GroupCliListResult,
  type GroupCliRebindMemberParams,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupsAddMemberParams,
  type GroupsCreateParams,
  type GroupsGetParams,
  type GroupsInspectCwdParams,
  type GroupsInspectCwdResult,
  type GroupsInspectMemberConfigParams,
  type GroupsInspectMemberConfigResult,
  type GroupsPostMessageParams,
  type GroupsReadMemoryParams,
  type GroupsReadMemoryResult,
  type GroupsReadMessagesParams,
  type GroupsRebindMemberParams,
  type GroupsRebindMemberResult,
  type GroupsRemoveMemberParams,
  type GroupsStopParams,
  type GroupsStopResult,
  type GroupsUpdateMemberConfigParams,
  type GroupsUpdateMemberConfigResult,
  type GroupsUpdateMemberParams,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type GroupsUpdateParams,
  type HarnessId,
  type HostThreadId,
  type ThreadHandoffExpectedGroupMember,
  type ThreadHandoffGroupRebindFailure,
  type ThreadHandoffReboundGroup,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import type { TurnNotificationClassification } from "./client-channel-events.js";
import { canAutoInitGitDirectory, inspectGitWorkingTree } from "./delegation-worktree.js";
import {
  DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT,
  buildGroupAutoHandoffDistillContext,
  packGroupContextWithImages,
  type GroupMemberActivity,
} from "./group-context-packer.js";
import {
  inspectGroupMembersConfig,
  updateGroupMemberConfig,
  type GroupMemberConfigAccess,
} from "./group-member-config.js";
import { canonicalizeAgentGroupMentions, parseGroupMentions } from "./group-mention-parser.js";
import { GroupWakeSuperseded } from "./group-native-turns.js";
import type { GroupTurnFinalResult } from "./group-turn-text.js";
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
>;

export interface GroupAutoHandoffGuard {
  readonly roomId: string;
  readonly memberId: string;
  readonly bindingGeneration: number;
  readonly stopGeneration: number;
}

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
  isBlocked?: (threadId: string) => boolean;
  busyRetryDelaysMs?: readonly number[];
  transientRetryDelaysMs?: readonly number[];
  memberConfig?: GroupMemberConfigAccess | undefined;
  memberContextPercent?: (threadId: string) => number | undefined;
  autoHandoffMember?: (input: {
    roomId: string;
    memberId: string;
    threadId: string;
    harnessId: HarnessId;
    contextPercent: number;
    bindingGeneration: number;
    stopGeneration: number;
  }) => Promise<{ newThreadId: string } | null>;
  changed(roomId: string): void;
  onTurnNotification?(event: {
    readonly threadId: string;
    readonly turnId: string;
    readonly roomId?: string;
    readonly silent: boolean;
    readonly failed?: boolean;
  }): void;
  diagnose(error: unknown): void;
}
interface Wake {
  roomId: string;
  memberId: string;
  senderMemberId?: string | undefined;
  epoch: number;
  hop: number;
  relayGeneration: number;
  triggerSeq?: number | undefined;
}
type FinalTextValue = string | GroupTurnFinalResult | undefined;
type FinalText = () => FinalTextValue | Promise<FinalTextValue>;
export interface GroupTurnCompletionDetails {
  readonly status?: string | undefined;
  readonly errorMessage?: string | undefined;
}
interface EarlyTurnCompletion {
  readonly finalText: FinalText;
  readonly details?: GroupTurnCompletionDetails | undefined;
}
interface AutoHandoffDistillInfo {
  readonly roomId: string;
  readonly memberId: string;
  readonly harnessId: HarnessId;
  readonly contextPercent: number;
}
interface Flight {
  wake: Wake;
  bindingGeneration: number;
  stopGeneration: number;
  previousDeliveredSeq: number;
  startedAtMs: number;
  turnId?: string;
  interrupted?: boolean;
  early: Map<string, EarlyTurnCompletion>;
  completing?: boolean;
  cliAppended?: boolean;
  cliPostedContents: string[];
  cliAwakenedMemberIds: Set<string>;
  readonly autoHandoffDistill?: AutoHandoffDistillInfo | undefined;
}
interface StickyReplyTarget {
  readonly roomId: string;
  readonly memberId: string;
  readonly bindingGeneration: number;
  readonly stopGeneration: number;
}
interface PublishOptions {
  readonly viaCli?: boolean;
  readonly stickyReply?: boolean;
  readonly suppressMemberIds?: ReadonlySet<string>;
  readonly onAppended?: () => void;
}

const MAX_RELAY_BUDGET_ENTRIES = 512;
const DEFAULT_BUSY_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [250, 1_000] as const;
const NON_RETRYABLE_START_ERROR_CODES = new Set([
  "THREAD_NOT_FOUND",
  "INVALID_ARGUMENT",
  "FORBIDDEN",
  "ROLE_NOT_FOUND",
  "UNSUPPORTED",
  "CONFLICT",
]);

function isRetryableStartTurnError(error: unknown, claimed: boolean): boolean {
  if (error instanceof DelegationControlError) {
    if (NON_RETRYABLE_START_ERROR_CODES.has(error.code)) return false;
    // Once claimWake() has crossed the send boundary, only retry when the backend explicitly
    // rejected the Turn before starting it (never re-send outcome-unknown submissions).
    return !claimed || error.details?.notStarted === true;
  }
  if (claimed) return false;
  if (error instanceof Error && error.message === "Group roster exceeds the context budget") {
    return false;
  }
  return true;
}
const MAX_STICKY_REPLIES = 2048;
const MAX_STICKY_DEDUPE_ENTRIES = 512;
const MAX_DETACHED_STICKY_THREADS = 2048;
const MAX_PENDING_STICKY_NOTIFICATIONS = 256;
const RECENT_CLI_DEDUPE_MESSAGES = 20;
const MAX_SETTLED_TURN_NOTIFICATIONS = 256;
const GROUP_FAILURE_REASON_MAX_LENGTH = 240;
const ANSI_ESCAPE_RE =
  /[\u001b\u009b](?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const now = () => new Date().toISOString();
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const nonBlankErrorMessage = (error: unknown, fallback: string): string => {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const rawErrorMessage = (error: unknown): string | undefined => {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (isPlainRecord(error) && typeof error.message === "string") return error.message;
  return undefined;
};

export function extractGroupTurnErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error.trim() ? error : undefined;
  if (!isPlainRecord(error)) return undefined;
  const message = typeof error.message === "string" ? error.message.trim() : "";
  const additionalDetails =
    typeof error.additionalDetails === "string" ? error.additionalDetails.trim() : "";
  if (message && additionalDetails) {
    return message.includes(additionalDetails) ? message : `${message}: ${additionalDetails}`;
  }
  if (message) return message;
  if (additionalDetails) return additionalDetails;
  if (typeof error.codexErrorInfo === "string" && error.codexErrorInfo.trim()) {
    return error.codexErrorInfo;
  }
  if (typeof error.code === "string" && error.code.trim()) {
    return error.code;
  }
  return undefined;
}

export function extractGroupTurnCompletion(
  turn: Record<string, unknown>,
): GroupTurnCompletionDetails {
  const status = typeof turn.status === "string" ? turn.status : undefined;
  const errorMessage = status === "failed" ? extractGroupTurnErrorMessage(turn.error) : undefined;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

export function sanitizeGroupFailureReason(
  raw: string | undefined,
  maxLength = GROUP_FAILURE_REASON_MAX_LENGTH,
): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxLength) return cleaned;
  if (maxLength <= 1) return "…";
  return `${chars
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd()}…`;
}

function formatMemberFailureNotice(displayName: string, rawReason: string | undefined): string {
  const reason = sanitizeGroupFailureReason(rawReason);
  return reason ? `${displayName} failed to reply: ${reason}` : `${displayName} failed to reply.`;
}
const roomMemberKey = (roomId: string, memberId: string) => `${roomId}:${memberId}`;
const roomThreadKey = (roomId: string, threadId: string) => `${roomId}\0${threadId}`;
const threadTurnKey = (threadId: string, turnId: string) => `${threadId}\0${turnId}`;
const roomThreadTurnKey = (roomId: string, threadId: string, turnId: string) =>
  `${roomId}\0${threadId}\0${turnId}`;
const relayBudgetKey = (roomId: string, relayGeneration: number, epoch: number) =>
  `${roomId}:${relayGeneration}:${epoch}`;
const wakeKey = (wake: Wake) => roomMemberKey(wake.roomId, wake.memberId);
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
  readonly #stickyReplies = new Map<string, StickyReplyTarget>();
  readonly #detachedStickyThreads = new Set<string>();
  readonly #cliPostedTurns = new Set<string>();
  readonly #cliPostedWithoutTurn = new Set<string>();
  readonly #handledStickyTurns = new Set<string>();
  readonly #activeStickyTurns = new Set<string>();
  readonly #pendingStickyNotifications = new Set<string>();
  readonly #pumps = new Set<string>();
  readonly #nudged = new Set<string>();
  readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #busyRetryAttempts = new Map<string, number>();
  readonly #transientRetryAttempts = new Map<string, Map<string, number>>();
  readonly #handoffPausedThreads = new Set<string>();
  readonly #autoHandoffAttemptedThreads = new Set<string>();
  readonly #autoHandoffDistillingThreads = new Set<string>();
  readonly #autoHandoffPendingThreads = new Set<string>();
  readonly #autoHandoffExecutingThreads = new Set<string>();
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
  readonly #lastNotifiedHighContextPercent = new Map<string, number>();
  readonly #settledTurnNotifications = new Map<
    string,
    { readonly roomId: string; readonly silent: boolean }
  >();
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
    this.#clearAllRetries();
    this.#pending.clear();
    this.#flights.clear();
    this.#stickyReplies.clear();
    this.#detachedStickyThreads.clear();
    this.#cliPostedTurns.clear();
    this.#cliPostedWithoutTurn.clear();
    this.#handledStickyTurns.clear();
    this.#activeStickyTurns.clear();
    this.#pendingStickyNotifications.clear();
    this.#handoffPausedThreads.clear();
    this.#autoHandoffAttemptedThreads.clear();
    this.#autoHandoffDistillingThreads.clear();
    this.#autoHandoffPendingThreads.clear();
    this.#autoHandoffExecutingThreads.clear();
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
    this.#lastNotifiedHighContextPercent.clear();
    this.#settledTurnNotifications.clear();
    this.#compactionIndexLoaded = false;
    this.#compactionIndexPromise = null;
    this.#pendingCompactionSync = Promise.resolve();
  }

  #recordBoundedSet(set: Set<string>, key: string, maxEntries: number): void {
    set.delete(key);
    set.add(key);
    while (set.size > maxEntries) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  #clearCliPostedWithoutTurnForThread(threadId: string): void {
    const suffix = `\0${threadId}`;
    for (const key of this.#cliPostedWithoutTurn) {
      if (key.endsWith(suffix)) this.#cliPostedWithoutTurn.delete(key);
    }
  }

  #bindStickyReply(threadId: string, target: StickyReplyTarget): void {
    if (this.#closed) return;
    this.#detachedStickyThreads.delete(threadId);
    this.#stickyReplies.delete(threadId);
    this.#stickyReplies.set(threadId, target);
    while (this.#stickyReplies.size > MAX_STICKY_REPLIES) {
      const oldest = this.#stickyReplies.keys().next().value;
      if (oldest === undefined) break;
      this.#stickyReplies.delete(oldest);
    }
  }

  #validExplicitStickyTarget(
    threadId: string,
    override?: StickyReplyTarget,
  ): StickyReplyTarget | undefined {
    const target = override ?? this.#stickyReplies.get(threadId);
    if (!target) return undefined;
    if (
      this.#stoppingRooms.has(target.roomId) ||
      this.#stopGeneration(target.roomId) !== target.stopGeneration ||
      this.#memberBindingGeneration(target.roomId, target.memberId) !== target.bindingGeneration
    ) {
      return undefined;
    }
    return target;
  }

  /** Detach a Thread from sticky group auto-reply (e.g. when a direct 1:1 turn starts). */
  clearStickyReply(threadId: string): void {
    if (this.#closed) return;
    this.#stickyReplies.delete(threadId);
    this.#clearCliPostedWithoutTurnForThread(threadId);
    this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
  }

  /** Clean up in-memory sticky tracking when an underlying Thread is deleted. */
  forgetThread(threadId: string): void {
    if (this.#closed) return;
    this.#stickyReplies.delete(threadId);
    this.#clearCliPostedWithoutTurnForThread(threadId);
    if (this.#memberRoomsByThread.has(threadId)) {
      this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
    } else {
      this.#detachedStickyThreads.delete(threadId);
    }
  }

  #invalidateStickyForRoomMember(roomId: string, memberId: string, threadId: string): void {
    this.#cliPostedWithoutTurn.delete(roomThreadKey(roomId, threadId));
    const existing = this.#stickyReplies.get(threadId);
    if (existing !== undefined) {
      if (existing.roomId !== roomId || existing.memberId !== memberId) return;
      this.#stickyReplies.delete(threadId);
    }
    this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
  }

  #invalidateStickyForRoom(roomId: string, members?: readonly GroupMember[]): void {
    const cliPrefix = `${roomId}\0`;
    for (const key of this.#cliPostedWithoutTurn) {
      if (key.startsWith(cliPrefix)) this.#cliPostedWithoutTurn.delete(key);
    }
    for (const [threadId, target] of this.#stickyReplies) {
      if (target.roomId === roomId) {
        this.#stickyReplies.delete(threadId);
        this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
      }
    }
    const threadIds = new Set<string>(this.#roomMemberThreads.get(roomId));
    if (members) {
      for (const member of members) {
        if (member.status !== "removed") threadIds.add(member.threadId);
      }
    }
    for (const threadId of threadIds) {
      if (!this.#stickyReplies.has(threadId)) {
        this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
      }
    }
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
        this.#lastNotifiedHighContextPercent.delete(roomThreadKey(room.roomId, oldThreadId));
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
        this.#lastNotifiedHighContextPercent.delete(roomThreadKey(roomId, threadId));
      }
      this.#roomMemberThreads.delete(roomId);
    }
    const prefix = `${roomId}\0`;
    for (const key of this.#compactedRoomThreads.keys()) {
      if (key.startsWith(prefix)) this.#compactedRoomThreads.delete(key);
    }
    for (const key of this.#lastNotifiedHighContextPercent.keys()) {
      if (key.startsWith(prefix)) this.#lastNotifiedHighContextPercent.delete(key);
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

  #deleteNotifiedHighContextPercentForThread(threadId: string): void {
    const suffix = `\0${threadId}`;
    for (const key of this.#lastNotifiedHighContextPercent.keys()) {
      if (key.endsWith(suffix)) this.#lastNotifiedHighContextPercent.delete(key);
    }
  }

  #notifyMemberUsageChanged(threadId: string): void {
    if (this.#closed) return;
    const rooms = this.#memberRoomsByThread.get(threadId);
    if (!rooms || rooms.size === 0) {
      this.#deleteNotifiedHighContextPercentForThread(threadId);
      return;
    }
    const rawPct = this.options.memberContextPercent?.(threadId);
    const pct =
      typeof rawPct === "number" && Number.isFinite(rawPct)
        ? Math.max(0, Math.min(100, Math.round(rawPct)))
        : undefined;
    const waterlineValue =
      pct !== undefined && pct >= DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT ? pct : undefined;
    for (const roomId of rooms) {
      const key = roomThreadKey(roomId, threadId);
      if (this.#lastNotifiedHighContextPercent.get(key) === waterlineValue) continue;
      if (waterlineValue === undefined) {
        this.#lastNotifiedHighContextPercent.delete(key);
      } else {
        this.#lastNotifiedHighContextPercent.set(key, waterlineValue);
      }
      this.options.changed(roomId);
    }
  }

  memberUsageChanged(threadId: string): void {
    if (this.#closed) return;
    this.#notifyMemberUsageChanged(threadId);
    void this.#maybeTriggerAutoHandoff(threadId);
  }

  threadCompacted(threadId: string): void {
    if (this.#closed) return;
    const knownRooms = this.#memberRoomsByThread.get(threadId);
    if (this.#compactionIndexLoaded) {
      if (!knownRooms || knownRooms.size === 0) return;
      this.#markCompactedForRooms(threadId, knownRooms);
      this.memberUsageChanged(threadId);
      return;
    }
    const marked = new Set<string>();
    if (knownRooms && knownRooms.size > 0) {
      for (const roomId of knownRooms) marked.add(roomId);
      this.#markCompactedForRooms(threadId, marked);
      this.memberUsageChanged(threadId);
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
    const sync = this.#ensureCompactionIndex().then(() => {
      this.memberUsageChanged(threadId);
    });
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
          this.#clearTransientRetryForWake(threadId, key);
        } else {
          wakes.set(key, { ...wake, relayGeneration: next });
        }
      }
      if (!wakes.size) {
        this.#pending.delete(threadId);
        this.#clearRetry(threadId);
      }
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
      this.#syncRoomMembershipIndex(room);
      const memberContextPercents: Record<string, number> = {};
      if (this.options.memberContextPercent) {
        for (const member of room.members) {
          if (member.status === "removed") continue;
          const pct = this.options.memberContextPercent(member.threadId);
          const key = roomThreadKey(roomId, member.threadId);
          if (typeof pct === "number" && Number.isFinite(pct)) {
            const rounded = Math.max(0, Math.min(100, Math.round(pct)));
            memberContextPercents[member.memberId] = rounded;
            if (rounded >= DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT) {
              this.#lastNotifiedHighContextPercent.set(key, rounded);
            } else {
              this.#lastNotifiedHighContextPercent.delete(key);
            }
          } else {
            this.#lastNotifiedHighContextPercent.delete(key);
          }
        }
      }
      return {
        room,
        ...(await this.options.store.readGroupMessages(roomId, {
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          limit,
        })),
        ...(Object.keys(memberContextPercents).length > 0 ? { memberContextPercents } : {}),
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

  async inspectMemberConfig({
    roomId,
    memberId,
  }: GroupsInspectMemberConfigParams): Promise<GroupsInspectMemberConfigResult> {
    if (!this.options.memberConfig) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Member configuration inspection is unavailable on this Host",
      );
    }
    const room = await this.options.store.getGroupRoom(roomId);
    if (!room) throw new DelegationControlError("THREAD_NOT_FOUND", "Group room not found");
    return inspectGroupMembersConfig(room, this.options.memberConfig, memberId);
  }

  async updateMemberConfig(
    params: GroupsUpdateMemberConfigParams,
  ): Promise<GroupsUpdateMemberConfigResult> {
    if (!this.options.memberConfig) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Member configuration update is unavailable on this Host",
      );
    }
    const room = await this.options.store.getGroupRoom(params.roomId);
    if (!room) throw new DelegationControlError("THREAD_NOT_FOUND", "Group room not found");
    return updateGroupMemberConfig(room, params, this.options.memberConfig);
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
      this.#invalidateStickyForRoom(roomId, saved.members);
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
      this.#invalidateStickyForRoom(roomId);
      this.#purgeRoomRelayBudgets(roomId);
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
      if (member.status !== "active") {
        this.#invalidateStickyForRoomMember(roomId, memberId, member.threadId);
        this.#clearPending(roomId, (wake) => wake.memberId === memberId);
      }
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

  #isAutoHandoffGuardValid(guard: GroupAutoHandoffGuard, room?: GroupRoom): boolean {
    if (
      this.#closed ||
      this.#stoppingRooms.has(guard.roomId) ||
      this.#stopGeneration(guard.roomId) !== guard.stopGeneration ||
      this.#memberBindingGeneration(guard.roomId, guard.memberId) !== guard.bindingGeneration
    ) {
      return false;
    }
    if (room && room.roomId === guard.roomId && room.relayPaused) {
      return false;
    }
    return true;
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
    autoHandoffGuard?: GroupAutoHandoffGuard | undefined;
  }): Promise<() => void> {
    if (this.#closed) return () => {};
    let released = false;
    const pauseSource = input.rebindGroupMembers;
    if (pauseSource) {
      if (
        this.#handoffPausedThreads.has(input.sourceThreadId) ||
        this.#autoHandoffDistillingThreads.has(input.sourceThreadId) ||
        (this.#autoHandoffPendingThreads.has(input.sourceThreadId) &&
          !this.#autoHandoffExecutingThreads.has(input.sourceThreadId))
      ) {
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
            input.autoHandoffGuard &&
            !this.#isAutoHandoffGuardValid(input.autoHandoffGuard, room)
          ) {
            throw new DelegationControlError(
              "CONFLICT",
              "Automatic handoff was cancelled because the group was stopped or the member binding changed.",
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
    autoHandoffGuard?: GroupAutoHandoffGuard | undefined;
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
              input.autoHandoffGuard &&
              !this.#isAutoHandoffGuardValid(input.autoHandoffGuard, room)
            ) {
              if (
                input.autoHandoffGuard.roomId === room.roomId ||
                (isExpectedRoom && expected.memberId === candidate.memberId)
              ) {
                return {
                  ok: false,
                  failure: {
                    roomId: room.roomId,
                    roomTitle: room.title,
                    memberId: member.memberId,
                    displayName: member.displayName,
                    message:
                      "Automatic handoff was cancelled because the group was stopped or the member binding changed.",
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
            this.#lastNotifiedHighContextPercent.delete(
              roomThreadKey(saved.roomId, previousThreadId),
            );
            this.#invalidateStickyForRoomMember(saved.roomId, member.memberId, previousThreadId);
            this.#compactedRoomThreads.delete(roomThreadKey(saved.roomId, previousThreadId));
            this.#compactedRoomThreads.delete(roomThreadKey(saved.roomId, member.threadId));
            this.#excludeUnresolvedCompaction(saved.roomId, previousThreadId);
            this.#excludeUnresolvedCompaction(saved.roomId, member.threadId);
            let migratedWake: Wake | undefined = matchingFlight
              ? { ...matchingFlight.wake, memberId: member.memberId }
              : undefined;
            for (const [wakeThreadId, wakes] of this.#pending) {
              for (const wake of wakes.values()) {
                if (
                  wake.roomId === saved.roomId &&
                  (wakeThreadId === previousThreadId || wake.memberId === member.memberId)
                ) {
                  if (!migratedWake || this.#preferWake(wake, migratedWake)) {
                    migratedWake = { ...wake, memberId: member.memberId };
                  }
                }
              }
            }
            this.#clearPending(
              saved.roomId,
              (wake, wakeThreadId) =>
                wakeThreadId === previousThreadId || wake.memberId === member.memberId,
            );
            if (migratedWake && member.status === "active") {
              const nextWake: Wake =
                migratedWake.hop === 0
                  ? { ...migratedWake, relayGeneration: this.#relayGeneration(saved.roomId) }
                  : migratedWake;
              this.#enqueue(member.threadId, nextWake);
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
      this.#lastNotifiedHighContextPercent.delete(roomThreadKey(room.roomId, previousThreadId));
      this.#invalidateStickyForRoomMember(room.roomId, member.memberId, previousThreadId);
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
      const activeFlight = member ? this.#flights.get(member.threadId) : undefined;
      if (
        activeFlight?.autoHandoffDistill ||
        (member && this.#autoHandoffDistillingThreads.has(member.threadId))
      ) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "Group members cannot post messages during an automatic handoff maintenance turn",
        );
      }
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
    const sameFlightRoomAndMember =
      matchingFlight !== undefined &&
      wake?.roomId === room.roomId &&
      wake?.memberId === sender?.memberId;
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
          : !flight && Boolean(activeTurn || publishOptions?.stickyReply)));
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
    publishOptions?.onAppended?.();
    if (publishOptions?.viaCli && sender) {
      if (sameFlightRoomAndMember) {
        matchingFlight.cliAppended = true;
      }
      if (resolvedSourceTurnId !== undefined) {
        this.#recordBoundedSet(
          this.#cliPostedTurns,
          roomThreadTurnKey(room.roomId, sender.threadId, resolvedSourceTurnId),
          MAX_STICKY_DEDUPE_ENTRIES,
        );
      } else {
        this.#recordBoundedSet(
          this.#cliPostedWithoutTurn,
          roomThreadKey(room.roomId, sender.threadId),
          MAX_STICKY_DEDUPE_ENTRIES,
        );
      }
    }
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
      const contextPercent = this.options.memberContextPercent?.(member.threadId);
      if (this.options.isBlocked?.(member.threadId)) {
        activities.push({
          memberId: member.memberId,
          state: "blocked",
          ...(contextPercent !== undefined ? { contextPercent } : {}),
        });
        continue;
      }
      if (this.#flights.has(member.threadId) || this.options.activeTurn(member.threadId)) {
        activities.push({
          memberId: member.memberId,
          state: "working",
          ...(contextPercent !== undefined ? { contextPercent } : {}),
        });
        continue;
      }
      if (this.#pending.get(member.threadId)?.has(roomMemberKey(room.roomId, member.memberId))) {
        activities.push({
          memberId: member.memberId,
          state: "queued",
          ...(contextPercent !== undefined ? { contextPercent } : {}),
        });
        continue;
      }
      if (
        member.status === "active" &&
        contextPercent !== undefined &&
        contextPercent >= DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT
      ) {
        activities.push({
          memberId: member.memberId,
          state: "idle",
          contextPercent,
        });
      }
    }
    return activities;
  }

  #clearPending(roomId: string, clear: (wake: Wake, threadId: string) => boolean) {
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId === roomId && clear(wake, threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
        }
      }
      if (!wakes.size) {
        this.#pending.delete(threadId);
        this.#clearRetry(threadId);
      }
    }
  }

  #transientRetryAttempt(threadId: string, key: string): number {
    return this.#transientRetryAttempts.get(threadId)?.get(key) ?? 0;
  }

  #recordTransientRetryAttempt(threadId: string, key: string, nextAttempt: number): void {
    let byWake = this.#transientRetryAttempts.get(threadId);
    if (!byWake) {
      byWake = new Map();
      this.#transientRetryAttempts.set(threadId, byWake);
    }
    byWake.set(key, nextAttempt);
  }

  #clearTransientRetryForWake(threadId: string, key: string): void {
    const byWake = this.#transientRetryAttempts.get(threadId);
    if (!byWake) return;
    byWake.delete(key);
    if (byWake.size === 0) this.#transientRetryAttempts.delete(threadId);
  }

  #clearRetry(threadId: string, resetCounts = true): void {
    const timer = this.#retryTimers.get(threadId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#retryTimers.delete(threadId);
    }
    if (resetCounts) {
      this.#busyRetryAttempts.delete(threadId);
      this.#transientRetryAttempts.delete(threadId);
    }
  }

  #clearAllRetries(): void {
    for (const timer of this.#retryTimers.values()) clearTimeout(timer);
    this.#retryTimers.clear();
    this.#busyRetryAttempts.clear();
    this.#transientRetryAttempts.clear();
  }

  #scheduleRetry(threadId: string, delayMs: number): void {
    if (this.#closed) return;
    this.#clearRetry(threadId, false);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(threadId);
      this.#pumpThread(threadId, true);
    }, delayMs);
    timer.unref?.();
    this.#retryTimers.set(threadId, timer);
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
      wakes.set(key, wake);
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
    this.#pumpThread(threadId, false);
  }

  #pumpThread(threadId: string, fromRetry: boolean): void {
    if (!fromRetry) this.#clearRetry(threadId, true);
    if (this.#closed || !this.#pending.has(threadId)) return;
    if (
      this.#handoffPausedThreads.has(threadId) ||
      this.#autoHandoffDistillingThreads.has(threadId) ||
      this.#autoHandoffPendingThreads.has(threadId)
    ) {
      return;
    }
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
      if (
        this.#handoffPausedThreads.has(threadId) ||
        this.#autoHandoffDistillingThreads.has(threadId) ||
        this.#autoHandoffPendingThreads.has(threadId)
      ) {
        return;
      }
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
          this.#clearTransientRetryForWake(threadId, key);
          return null;
        }
        const { room, member } = target;
        if (wake.hop > 0 && this.options.isBlocked?.(threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          return null;
        }
        if (
          wake.hop > 0 &&
          wake.triggerSeq !== undefined &&
          member.lastDeliveredSeq >= wake.triggerSeq
        ) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          return null;
        }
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
        const bindingGeneration = this.#memberBindingGeneration(wake.roomId, wake.memberId);
        const compactionKey = roomThreadKey(wake.roomId, threadId);
        const compactedToken = this.#compactedRoomThreads.get(compactionKey) ?? 0;
        const compacted = compactedToken > 0;
        const memoryUnavailable = memoryContent === undefined;
        const includeMemory =
          !memoryUnavailable &&
          (compacted ||
            activeMember.lastRosterVersion === 0 ||
            activeMember.lastMemoryVersion !== activeRoom.memoryVersion);
        const selfContextPercent = this.options.memberContextPercent?.(threadId);
        const packed = packGroupContextWithImages(activeRoom, activeMember, messages, {
          ...(memoryContent !== undefined
            ? { memory: { version: activeRoom.memoryVersion, content: memoryContent } }
            : {}),
          includeMemory,
          forceRules: compacted,
          activities: this.#roomActivities(activeRoom),
          ...(selfContextPercent !== undefined ? { selfContextPercent } : {}),
          ...(supersededBySelfSeq !== undefined ? { supersededBySelfSeq } : {}),
        });
        const needsMetadataSync = compacted || activeMember.lastRosterVersion === 0;
        if (packed.unreadMessageCount === 0 && !needsMetadataSync) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          return null;
        }
        const memoryDelivered = !memoryUnavailable && packed.memoryDelivered;
        return {
          room: activeRoom,
          member: activeMember,
          context: packed.context,
          imagePaths: packed.imagePaths,
          bindingGeneration,
          compactedToken,
          memoryDelivered,
        };
      });
      if (!prepared) {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        continue;
      }
      if (wakes.get(key) !== wake || this.#closed) continue;
      if (
        this.#handoffPausedThreads.has(threadId) ||
        this.#autoHandoffDistillingThreads.has(threadId) ||
        this.#autoHandoffPendingThreads.has(threadId)
      ) {
        return;
      }
      // Claim only at the native send boundary. New posts can cancel or coalesce until then.
      let claimed = false;
      let claimedStopGeneration = this.#stopGeneration(wake.roomId);
      const flight: Flight = {
        wake: { ...wake },
        bindingGeneration: prepared.bindingGeneration,
        stopGeneration: claimedStopGeneration,
        previousDeliveredSeq: prepared.member.lastDeliveredSeq,
        startedAtMs: performance.now(),
        early: new Map(),
        cliPostedContents: [],
        cliAwakenedMemberIds: new Set(),
      };
      this.#flights.set(threadId, flight);
      const claimWake = () => {
        if (
          this.#closed ||
          this.#handoffPausedThreads.has(threadId) ||
          this.#autoHandoffDistillingThreads.has(threadId) ||
          this.#autoHandoffPendingThreads.has(threadId) ||
          this.#stoppingRooms.has(wake.roomId) ||
          (wake.hop > 0 && this.#pausingRelayRooms.has(wake.roomId)) ||
          wakes.get(key) !== wake
        ) {
          return false;
        }
        if (wake.hop > 0 && this.options.isBlocked?.(threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          return false;
        }
        claimedStopGeneration = this.#stopGeneration(wake.roomId);
        flight.stopGeneration = claimedStopGeneration;
        if (wake.hop === 0) {
          flight.wake.relayGeneration = this.#relayGeneration(wake.roomId);
        }
        wakes.delete(key);
        claimed = true;
        return true;
      };
      const priorStickyTarget = this.#stickyReplies.get(threadId);
      try {
        const turnId = await this.options.startTurn(
          threadId,
          prepared.context,
          claimWake,
          prepared.imagePaths,
        );
        if (!turnId) continue;
        this.#clearRetry(threadId, true);
        flight.turnId = turnId;
        if (
          !this.#closed &&
          !this.#stoppingRooms.has(wake.roomId) &&
          this.#stopGeneration(wake.roomId) === claimedStopGeneration &&
          this.#memberBindingGeneration(wake.roomId, wake.memberId) === prepared.bindingGeneration
        ) {
          this.#bindStickyReply(threadId, {
            roomId: wake.roomId,
            memberId: wake.memberId,
            bindingGeneration: prepared.bindingGeneration,
            stopGeneration: claimedStopGeneration,
          });
        }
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
      } catch (error) {
        if (
          !flight.turnId &&
          error instanceof DelegationControlError &&
          error.code === "THREAD_BUSY"
        ) {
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
          if (
            !this.#closed &&
            this.#pending.get(threadId)?.size &&
            !this.#handoffPausedThreads.has(threadId) &&
            !this.options.activeTurn(threadId)
          ) {
            const attempt = this.#busyRetryAttempts.get(threadId) ?? 0;
            const delays = this.options.busyRetryDelaysMs ?? DEFAULT_BUSY_RETRY_DELAYS_MS;
            const delayMs = delays[attempt];
            if (delayMs !== undefined) {
              this.#busyRetryAttempts.set(threadId, attempt + 1);
              this.#scheduleRetry(threadId, delayMs);
            }
          }
          return;
        }
        if (error instanceof GroupWakeSuperseded) {
          if (!flight.turnId && wakes.get(key) === wake) {
            wakes.delete(key);
            this.#clearTransientRetryForWake(threadId, key);
          }
          return;
        }
        const transientDelays =
          this.options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
        const transientAttempt = this.#transientRetryAttempt(threadId, key);
        const retryDelayMs =
          !flight.turnId && !flight.interrupted && isRetryableStartTurnError(error, claimed)
            ? transientDelays[transientAttempt]
            : undefined;
        this.options.diagnose(error);
        if (retryDelayMs !== undefined && !this.#closed) {
          if (claimed) {
            await this.#lock(wake.roomId, async () => {
              if (this.#stopGeneration(wake.roomId) !== claimedStopGeneration) return;
              const requeued =
                wake.hop === 0
                  ? { ...wake, relayGeneration: this.#relayGeneration(wake.roomId) }
                  : wake;
              const target = await this.#eligible(threadId, requeued);
              if (target) this.#keepWake(threadId, requeued);
            });
          }
          if (
            this.#pending.get(threadId)?.size &&
            !this.#handoffPausedThreads.has(threadId) &&
            !flight.interrupted
          ) {
            this.#recordTransientRetryAttempt(threadId, key, transientAttempt + 1);
            this.#scheduleRetry(threadId, retryDelayMs);
            return;
          }
        }
        if (!flight.turnId && wakes.get(key) === wake) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
        }
        if (!flight.turnId && !flight.interrupted && !this.#closed) {
          await this.#appendFailureNotice({
            roomId: wake.roomId,
            memberId: wake.memberId,
            threadId,
            bindingGeneration: prepared.bindingGeneration,
            stopGeneration: claimedStopGeneration,
            hopCount: wake.hop,
            rawReason: rawErrorMessage(error),
            flight,
          }).catch(this.options.diagnose);
        }
      } finally {
        if (!wakes.size && this.#pending.get(threadId) === wakes) {
          this.#pending.delete(threadId);
          this.#clearRetry(threadId, true);
        }
        if (!flight.turnId) {
          this.#flights.delete(threadId);
          this.#drainEarlyTurnNotifications(threadId, flight.early, undefined, priorStickyTarget);
        }
      }
      if (flight.turnId) {
        const early = flight.early.get(flight.turnId);
        this.#drainEarlyTurnNotifications(threadId, flight.early, flight.turnId, priorStickyTarget);
        if (early) {
          this.turnCompleted(threadId, flight.turnId, early.finalText, early.details);
        }
      }
    }
  }

  markTurnInterrupted(threadId: string, turnId?: string): void {
    const flight = this.#flights.get(threadId);
    if (!flight) return;
    if (turnId && flight.turnId !== undefined && flight.turnId !== turnId) return;
    flight.interrupted = true;
  }

  classifyTurnNotification(threadId: string, turnId: string): TurnNotificationClassification {
    const flight = this.#flights.get(threadId);
    if (flight && (flight.turnId === turnId || flight.turnId === undefined)) {
      return { kind: "pending" };
    }
    const settled = this.#settledTurnNotifications.get(roomThreadKey(threadId, turnId));
    if (settled) {
      return { kind: "resolved", roomId: settled.roomId, silent: settled.silent };
    }
    const turnKey = threadTurnKey(threadId, turnId);
    if (this.#activeStickyTurns.has(turnKey)) {
      return { kind: "pending" };
    }
    const explicitTarget = this.#validExplicitStickyTarget(threadId);
    const fallbackCandidate =
      explicitTarget === undefined &&
      !this.#detachedStickyThreads.has(threadId) &&
      this.#compactionIndexLoaded &&
      this.#memberRoomsByThread.get(threadId)?.size === 1;
    if (explicitTarget !== undefined || fallbackCandidate) {
      this.#recordBoundedSet(
        this.#pendingStickyNotifications,
        turnKey,
        MAX_PENDING_STICKY_NOTIFICATIONS,
      );
      return { kind: "pending" };
    }
    return { kind: "none" };
  }

  #recordTurnNotification(
    threadId: string,
    turnId: string,
    roomId: string | undefined,
    silent: boolean,
    failed = false,
  ): void {
    if (roomId !== undefined) {
      const key = roomThreadKey(threadId, turnId);
      this.#settledTurnNotifications.delete(key);
      this.#settledTurnNotifications.set(key, { roomId, silent });
      if (this.#settledTurnNotifications.size > MAX_SETTLED_TURN_NOTIFICATIONS) {
        const oldest = this.#settledTurnNotifications.keys().next().value;
        if (oldest !== undefined) this.#settledTurnNotifications.delete(oldest);
      }
    }
    this.options.onTurnNotification?.({
      threadId,
      turnId,
      ...(roomId !== undefined ? { roomId } : {}),
      silent,
      failed,
    });
  }

  #drainEarlyTurnNotifications(
    threadId: string,
    earlyMap: Map<string, EarlyTurnCompletion>,
    excludeTurnId?: string,
    priorStickyTarget?: StickyReplyTarget,
  ): void {
    for (const [earlyTurnId, early] of earlyMap) {
      if (earlyTurnId === excludeTurnId) continue;
      if (
        this.#maybeCompleteStickyReply(threadId, earlyTurnId, early.finalText, early.details, {
          explicitOverride: { target: priorStickyTarget },
          forceNotifyPending: true,
        })
      ) {
        continue;
      }
      if (this.#settledTurnNotifications.has(roomThreadKey(threadId, earlyTurnId))) {
        continue;
      }
      const status = early.details?.status;
      this.#recordTurnNotification(
        threadId,
        earlyTurnId,
        undefined,
        status === "interrupted" || status === "cancelled",
        status === "failed",
      );
    }
    earlyMap.clear();
  }

  releaseFlights(predicate: (threadId: string) => boolean): void {
    for (const [threadId, flight] of this.#flights) {
      if (flight.completing || !predicate(threadId)) continue;
      this.#flights.delete(threadId);
      this.#autoHandoffDistillingThreads.delete(threadId);
      this.#drainEarlyTurnNotifications(threadId, flight.early);
      this.threadIdle(threadId);
    }
  }

  turnCompleted(
    threadId: string,
    turnId: string,
    finalText: FinalText,
    details?: GroupTurnCompletionDetails,
  ): void {
    const flight = this.#flights.get(threadId);
    if (!flight) {
      if (!this.#maybeCompleteStickyReply(threadId, turnId, finalText, details)) {
        this.threadIdle(threadId);
        this.#notifyMemberUsageChanged(threadId);
        const status = details?.status;
        if (
          !this.#closed &&
          (status === undefined || status === "completed") &&
          (this.#pending.get(threadId)?.size ?? 0) === 0
        ) {
          void this.#maybeTriggerAutoHandoff(threadId);
        }
      }
      return;
    }
    if (!flight.turnId) {
      flight.early.set(turnId, { finalText, details });
      this.threadIdle(threadId);
      return;
    }
    if (flight.turnId !== turnId || flight.completing) return;
    flight.completing = true;
    if (flight.autoHandoffDistill) {
      const distillInfo = flight.autoHandoffDistill;
      const status = details?.status;
      const succeeded =
        !this.#closed &&
        !flight.interrupted &&
        status !== "failed" &&
        status !== "interrupted" &&
        status !== "cancelled";
      this.#recordTurnNotification(threadId, turnId, distillInfo.roomId, true, false);
      this.#flights.delete(threadId);
      this.#autoHandoffDistillingThreads.delete(threadId);
      if (succeeded) {
        this.#autoHandoffPendingThreads.add(threadId);
        void this.#executeAutoHandoff(
          distillInfo,
          threadId,
          flight.bindingGeneration,
          flight.stopGeneration,
        );
      } else {
        this.threadIdle(threadId);
      }
      return;
    }
    let notified = false;
    let published = false;
    let completeErrored = false;
    void this.#complete(
      threadId,
      turnId,
      flight,
      finalText,
      details,
      () => {
        notified = true;
      },
      () => {
        published = true;
      },
    )
      .catch(async (error: unknown) => {
        completeErrored = true;
        this.options.diagnose(error);
        if (!notified && !this.#closed) {
          await this.#lock(flight.wake.roomId, async () => {});
          if (notified || this.#closed) return;
          const isFailed = details?.status === "failed";
          const hasPublished =
            published || Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
          const silent = isFailed ? Boolean(flight.interrupted) : !hasPublished;
          this.#recordTurnNotification(
            threadId,
            turnId,
            flight.wake.roomId,
            silent,
            isFailed && !flight.interrupted,
          );
        }
      })
      .finally(() => {
        this.#flights.delete(threadId);
        this.threadIdle(threadId);
        this.#notifyMemberUsageChanged(threadId);
        const normalCompletion =
          !this.#closed &&
          !completeErrored &&
          !flight.interrupted &&
          flight.stopGeneration === this.#stopGeneration(flight.wake.roomId) &&
          details?.status !== "failed" &&
          details?.status !== "interrupted" &&
          details?.status !== "cancelled";
        if (normalCompletion) {
          void this.#maybeTriggerAutoHandoff(threadId);
        }
      });
  }

  async #maybeTriggerAutoHandoff(threadId: string): Promise<void> {
    let addedDistilling = false;
    let startedDistill = false;
    try {
      if (
        this.#closed ||
        this.options.autoHandoffMember === undefined ||
        this.#autoHandoffAttemptedThreads.has(threadId) ||
        this.#autoHandoffDistillingThreads.has(threadId) ||
        this.#autoHandoffPendingThreads.has(threadId) ||
        this.#handoffPausedThreads.has(threadId) ||
        this.#flights.has(threadId) ||
        this.options.activeTurn(threadId) ||
        this.options.isBlocked?.(threadId) ||
        (this.#pending.get(threadId)?.size ?? 0) > 0
      ) {
        return;
      }
      const rawPct = this.options.memberContextPercent?.(threadId);
      if (
        typeof rawPct !== "number" ||
        !Number.isFinite(rawPct) ||
        rawPct < DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT
      ) {
        return;
      }
      const candidateRooms = [...(this.#memberRoomsByThread.get(threadId) ?? [])].filter(
        (roomId) => !this.#stoppingRooms.has(roomId),
      );
      if (candidateRooms.length === 0) return;

      this.#autoHandoffDistillingThreads.add(threadId);
      addedDistilling = true;
      let prepared:
        | {
            readonly room: GroupRoom;
            readonly member: GroupMember;
            readonly context: string;
            readonly bindingGeneration: number;
            readonly stopGeneration: number;
            readonly distillInfo: AutoHandoffDistillInfo;
          }
        | undefined;

      for (const roomId of candidateRooms) {
        if (
          this.#closed ||
          this.#autoHandoffAttemptedThreads.has(threadId) ||
          this.#handoffPausedThreads.has(threadId) ||
          this.#flights.has(threadId) ||
          this.options.activeTurn(threadId) ||
          this.options.isBlocked?.(threadId) ||
          (this.#pending.get(threadId)?.size ?? 0) > 0 ||
          this.#stoppingRooms.has(roomId)
        ) {
          return;
        }
        const candidate = await this.#lock(roomId, async () => {
          if (
            this.#closed ||
            this.#stoppingRooms.has(roomId) ||
            this.#autoHandoffAttemptedThreads.has(threadId) ||
            this.#handoffPausedThreads.has(threadId) ||
            this.#flights.has(threadId) ||
            this.options.activeTurn(threadId) ||
            this.options.isBlocked?.(threadId) ||
            (this.#pending.get(threadId)?.size ?? 0) > 0
          ) {
            return null;
          }
          const latestPct = this.options.memberContextPercent?.(threadId);
          if (
            typeof latestPct !== "number" ||
            !Number.isFinite(latestPct) ||
            latestPct < DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT
          ) {
            return null;
          }
          const resolvedPct = Math.max(0, Math.min(100, Math.round(latestPct)));
          const room = await this.options.store.getGroupRoom(roomId);
          if (!room || room.relayPaused || this.#stoppingRooms.has(roomId)) return null;
          this.#syncRoomMembershipIndex(room);
          const member = room.members.find((m) => m.threadId === threadId && m.status === "active");
          if (!member) return null;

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
                    m.memberId === member.memberId &&
                    m.threadId === threadId &&
                    m.status === "active",
                ) ?? member;
              memoryContent = reconciled.content;
              break;
            } catch (error) {
              this.options.diagnose(error);
              memoryContent = undefined;
            }
          }

          if (activeRoom.relayPaused || this.#stoppingRooms.has(roomId)) return null;

          this.#autoHandoffAttemptedThreads.add(threadId);

          const displayName = activeMember.displayName.trim() || activeMember.handle || "Member";
          await this.#append(activeRoom, {
            senderType: "system",
            content: `${displayName} context reached ${resolvedPct}%; persisting notes before automatic session handoff...`,
            mentionedMemberIds: [],
            hopCount: 0,
          });
          const savedRoom = await this.#save(activeRoom);
          const savedMember =
            savedRoom.members.find(
              (m) =>
                m.memberId === activeMember.memberId &&
                m.threadId === threadId &&
                m.status === "active",
            ) ?? activeMember;

          const includeMemory =
            memoryContent !== undefined &&
            (savedMember.lastRosterVersion === 0 ||
              savedMember.lastMemoryVersion !== savedRoom.memoryVersion);
          const context = buildGroupAutoHandoffDistillContext(
            savedRoom,
            savedMember,
            resolvedPct,
            DEFAULT_GROUP_CONTEXT_WATERLINE_PERCENT,
            {
              ...(memoryContent !== undefined
                ? { memory: { version: savedRoom.memoryVersion, content: memoryContent } }
                : {}),
              includeMemory,
            },
          );
          const bindingGeneration = this.#memberBindingGeneration(
            savedRoom.roomId,
            savedMember.memberId,
          );
          const stopGeneration = this.#stopGeneration(savedRoom.roomId);
          return {
            room: savedRoom,
            member: savedMember,
            context,
            bindingGeneration,
            stopGeneration,
            distillInfo: {
              roomId: savedRoom.roomId,
              memberId: savedMember.memberId,
              harnessId: savedMember.harnessId,
              contextPercent: resolvedPct,
            },
          };
        });
        if (candidate) {
          prepared = candidate;
          break;
        }
      }

      if (!prepared) return;

      const { room, member, context, bindingGeneration, stopGeneration, distillInfo } = prepared;
      if (
        this.#closed ||
        this.#stoppingRooms.has(room.roomId) ||
        this.#stopGeneration(room.roomId) !== stopGeneration ||
        this.#memberBindingGeneration(room.roomId, member.memberId) !== bindingGeneration ||
        this.#handoffPausedThreads.has(threadId) ||
        this.#flights.has(threadId) ||
        this.options.activeTurn(threadId)
      ) {
        return;
      }

      const flight: Flight = {
        wake: {
          roomId: room.roomId,
          memberId: member.memberId,
          epoch: room.humanEpoch,
          hop: 0,
          relayGeneration: this.#relayGeneration(room.roomId),
        },
        bindingGeneration,
        stopGeneration,
        previousDeliveredSeq: member.lastDeliveredSeq,
        startedAtMs: performance.now(),
        early: new Map(),
        cliPostedContents: [],
        cliAwakenedMemberIds: new Set(),
        autoHandoffDistill: distillInfo,
      };
      this.#flights.set(threadId, flight);
      const claimDistill = () =>
        !this.#closed &&
        !this.#stoppingRooms.has(room.roomId) &&
        this.#stopGeneration(room.roomId) === stopGeneration &&
        this.#memberBindingGeneration(room.roomId, member.memberId) === bindingGeneration &&
        !this.#handoffPausedThreads.has(threadId);
      const priorStickyTarget = this.#stickyReplies.get(threadId);
      try {
        const turnId = await this.options.startTurn(threadId, context, claimDistill);
        if (!turnId) return;
        flight.turnId = turnId;
        startedDistill = true;
        const early = flight.early.get(turnId);
        this.#drainEarlyTurnNotifications(threadId, flight.early, turnId, priorStickyTarget);
        if (early) {
          this.turnCompleted(threadId, turnId, early.finalText, early.details);
        }
      } catch (error) {
        if (!(error instanceof GroupWakeSuperseded)) {
          this.options.diagnose(error);
        }
      } finally {
        if (!flight.turnId) {
          this.#flights.delete(threadId);
          this.#drainEarlyTurnNotifications(threadId, flight.early, undefined, priorStickyTarget);
        }
      }
    } catch (error) {
      this.options.diagnose(error);
    } finally {
      if (addedDistilling && !startedDistill) {
        this.#autoHandoffDistillingThreads.delete(threadId);
        this.threadIdle(threadId);
      }
    }
  }

  async #executeAutoHandoff(
    info: AutoHandoffDistillInfo,
    threadId: string,
    bindingGeneration: number,
    stopGeneration: number,
  ): Promise<void> {
    try {
      await Promise.resolve();
      if (
        this.#closed ||
        this.#stoppingRooms.has(info.roomId) ||
        this.#stopGeneration(info.roomId) !== stopGeneration ||
        this.#memberBindingGeneration(info.roomId, info.memberId) !== bindingGeneration
      ) {
        return;
      }
      const preCheckRoom = await this.options.store.getGroupRoom(info.roomId);
      const preCheckMember = preCheckRoom?.members.find(
        (m) => m.memberId === info.memberId && m.threadId === threadId && m.status === "active",
      );
      if (
        !preCheckRoom ||
        preCheckRoom.relayPaused ||
        !preCheckMember ||
        this.#closed ||
        this.#stoppingRooms.has(info.roomId) ||
        this.#stopGeneration(info.roomId) !== stopGeneration ||
        this.#memberBindingGeneration(info.roomId, info.memberId) !== bindingGeneration
      ) {
        return;
      }
      this.#autoHandoffExecutingThreads.add(threadId);
      let res: { newThreadId: string } | null | undefined;
      try {
        res = await this.options.autoHandoffMember?.({
          roomId: info.roomId,
          memberId: info.memberId,
          threadId,
          harnessId: info.harnessId,
          contextPercent: info.contextPercent,
          bindingGeneration,
          stopGeneration,
        });
      } finally {
        this.#autoHandoffExecutingThreads.delete(threadId);
      }
      if (res?.newThreadId && !this.#closed) {
        await this.#lock(info.roomId, async () => {
          if (
            this.#closed ||
            this.#stoppingRooms.has(info.roomId) ||
            this.#stopGeneration(info.roomId) !== stopGeneration
          ) {
            return;
          }
          const room = await this.options.store.getGroupRoom(info.roomId);
          const member = room?.members.find(
            (m) =>
              m.memberId === info.memberId &&
              m.status !== "removed" &&
              (m.threadId === res.newThreadId ||
                this.#memberBindingGeneration(info.roomId, info.memberId) === bindingGeneration),
          );
          if (!room || !member) return;
          const displayName = member.displayName.trim() || member.handle || "Member";
          await this.#append(room, {
            senderType: "system",
            content: `${displayName} automatically handed off to a fresh session.`,
            mentionedMemberIds: [],
            hopCount: 0,
          });
          await this.#save(room);
        });
      }
    } catch (error) {
      this.options.diagnose(error);
    } finally {
      this.#autoHandoffPendingThreads.delete(threadId);
      this.threadIdle(threadId);
    }
  }

  #maybeCompleteStickyReply(
    threadId: string,
    turnId: string,
    finalText: FinalText,
    details?: GroupTurnCompletionDetails,
    options?: {
      readonly explicitOverride?: { readonly target: StickyReplyTarget | undefined };
      readonly forceNotifyPending?: boolean;
    },
  ): boolean {
    if (this.#closed) return false;
    const dedupeKey = threadTurnKey(threadId, turnId);
    const wasPending =
      this.#pendingStickyNotifications.delete(dedupeKey) || Boolean(options?.forceNotifyPending);
    const rawTarget = options?.explicitOverride
      ? options.explicitOverride.target
      : this.#stickyReplies.get(threadId);
    const explicitTarget = rawTarget
      ? this.#validExplicitStickyTarget(threadId, rawTarget)
      : undefined;
    const status = details?.status;
    if (status !== undefined && status !== "completed") {
      this.#clearCliPostedWithoutTurnForThread(threadId);
      if (wasPending) {
        if (explicitTarget) {
          this.#recordTurnNotification(threadId, turnId, explicitTarget.roomId, true);
        } else if (!options?.forceNotifyPending) {
          this.#recordTurnNotification(
            threadId,
            turnId,
            undefined,
            status === "interrupted" || status === "cancelled",
            status === "failed",
          );
        }
      }
      return false;
    }
    if (rawTarget !== undefined && explicitTarget === undefined) {
      this.#clearCliPostedWithoutTurnForThread(threadId);
      if (wasPending && !options?.forceNotifyPending) {
        this.#recordTurnNotification(threadId, turnId, undefined, false);
      }
      return false;
    }
    if (!explicitTarget) {
      if (this.#detachedStickyThreads.has(threadId)) {
        if (wasPending && !options?.forceNotifyPending) {
          this.#recordTurnNotification(threadId, turnId, undefined, false);
        }
        return false;
      }
      if (this.#compactionIndexLoaded) {
        const rooms = this.#memberRoomsByThread.get(threadId);
        if (!rooms || rooms.size !== 1) {
          if (wasPending && !options?.forceNotifyPending) {
            this.#recordTurnNotification(threadId, turnId, undefined, false);
          }
          return false;
        }
      }
    } else if (
      this.#cliPostedTurns.has(roomThreadTurnKey(explicitTarget.roomId, threadId, turnId))
    ) {
      this.#cliPostedWithoutTurn.delete(roomThreadKey(explicitTarget.roomId, threadId));
      this.#recordTurnNotification(threadId, turnId, explicitTarget.roomId, false);
      return false;
    }
    if (this.#handledStickyTurns.has(dedupeKey)) {
      if (wasPending && !options?.forceNotifyPending) {
        const settled = this.#settledTurnNotifications.get(roomThreadKey(threadId, turnId));
        if (!settled) this.#recordTurnNotification(threadId, turnId, undefined, false);
      }
      return false;
    }
    this.#recordBoundedSet(this.#handledStickyTurns, dedupeKey, MAX_STICKY_DEDUPE_ENTRIES);
    this.#activeStickyTurns.add(dedupeKey);
    let notified = false;
    let publishedRoomId: string | undefined;
    let resolvedRoomId: string | undefined = explicitTarget?.roomId;
    void this.#completeSticky(
      threadId,
      turnId,
      explicitTarget,
      finalText,
      wasPending,
      () => {
        notified = true;
      },
      (roomId) => {
        publishedRoomId = roomId;
      },
      (roomId) => {
        resolvedRoomId = roomId;
      },
    )
      .catch(async (error: unknown) => {
        this.options.diagnose(error);
        if (!notified && !this.#closed) {
          if (resolvedRoomId !== undefined) {
            await this.#lock(resolvedRoomId, async () => {});
          }
          if (notified || this.#closed) return;
          if (publishedRoomId !== undefined) {
            this.#recordTurnNotification(threadId, turnId, publishedRoomId, false);
          } else if (resolvedRoomId !== undefined) {
            this.#recordTurnNotification(threadId, turnId, resolvedRoomId, true);
          } else if (wasPending) {
            this.#recordTurnNotification(threadId, turnId, undefined, false);
          }
        }
      })
      .finally(() => {
        this.#activeStickyTurns.delete(dedupeKey);
        this.threadIdle(threadId);
        this.memberUsageChanged(threadId);
      });
    return true;
  }

  async #resolveRestartFallbackSticky(threadId: string): Promise<StickyReplyTarget | null> {
    if (this.#closed || this.#detachedStickyThreads.has(threadId)) return null;
    if (!this.#compactionIndexLoaded) {
      await this.#ensureCompactionIndex();
    }
    if (
      this.#closed ||
      this.#stickyReplies.has(threadId) ||
      this.#detachedStickyThreads.has(threadId)
    ) {
      return null;
    }
    const rooms = this.#memberRoomsByThread.get(threadId);
    if (!rooms || rooms.size !== 1) return null;
    const onlyRoomId = rooms.values().next().value;
    if (!onlyRoomId || this.#stoppingRooms.has(onlyRoomId)) return null;
    const room = await this.options.store.getGroupRoom(onlyRoomId);
    if (!room || room.relayPaused) return null;
    const member = room.members.find((m) => m.threadId === threadId && m.status !== "removed");
    if (
      !member ||
      member.status !== "active" ||
      member.showInSidebar !== false ||
      (member.lastDeliveredSeq <= 0 && member.lastRosterVersion <= 0)
    ) {
      return null;
    }
    return {
      roomId: room.roomId,
      memberId: member.memberId,
      bindingGeneration: this.#memberBindingGeneration(room.roomId, member.memberId),
      stopGeneration: this.#stopGeneration(room.roomId),
    };
  }

  async #completeSticky(
    threadId: string,
    turnId: string,
    explicitTarget: StickyReplyTarget | undefined,
    finalText: FinalText,
    wasPending: boolean,
    markNotified: () => void,
    markPublished: (roomId: string) => void,
    noteResolvedRoom: (roomId: string) => void,
  ): Promise<void> {
    const emit = (roomId: string | undefined, silent: boolean) => {
      if (this.#closed) return;
      markNotified();
      this.#recordTurnNotification(threadId, turnId, roomId, silent);
    };
    const isFallback = explicitTarget === undefined;
    const target = explicitTarget ?? (await this.#resolveRestartFallbackSticky(threadId));
    if (this.#closed) return;
    if (!target) {
      this.#clearCliPostedWithoutTurnForThread(threadId);
      if (wasPending) emit(undefined, false);
      return;
    }
    noteResolvedRoom(target.roomId);
    if (this.#cliPostedTurns.has(roomThreadTurnKey(target.roomId, threadId, turnId))) {
      this.#cliPostedWithoutTurn.delete(roomThreadKey(target.roomId, threadId));
      emit(target.roomId, false);
      return;
    }
    const raw = await finalText();
    const content = typeof raw === "string" ? raw : raw?.text;
    if (this.#closed) return;
    const outcome = await this.#lock(
      target.roomId,
      async (): Promise<"published" | "silent" | "none"> => {
        const cliWithoutTurn = this.#cliPostedWithoutTurn.delete(
          roomThreadKey(target.roomId, threadId),
        );
        if (
          this.#closed ||
          this.#stoppingRooms.has(target.roomId) ||
          this.#stopGeneration(target.roomId) !== target.stopGeneration ||
          this.#memberBindingGeneration(target.roomId, target.memberId) !== target.bindingGeneration
        ) {
          return isFallback ? "none" : "silent";
        }
        if (isFallback) {
          if (this.#detachedStickyThreads.has(threadId)) return "none";
          const rooms = this.#memberRoomsByThread.get(threadId);
          if (!rooms || rooms.size !== 1 || !rooms.has(target.roomId)) return "none";
        }
        const room = await this.options.store.getGroupRoom(target.roomId);
        const sender = room?.members.find(
          (m) => m.memberId === target.memberId && m.threadId === threadId && m.status === "active",
        );
        if (!room || !sender) return isFallback ? "none" : "silent";
        if (isFallback) {
          if (
            room.relayPaused ||
            sender.showInSidebar !== false ||
            (sender.lastDeliveredSeq <= 0 && sender.lastRosterVersion <= 0)
          ) {
            return "none";
          }
        }
        if (
          cliWithoutTurn ||
          this.#cliPostedTurns.has(roomThreadTurnKey(target.roomId, threadId, turnId))
        ) {
          return "published";
        }
        if (!content?.trim() || isGroupNoReply(content)) {
          return "silent";
        }
        const recent = await this.options.store.readGroupMessages(target.roomId, {
          limit: RECENT_CLI_DEDUPE_MESSAGES,
        });
        if (
          recent.messages.some(
            (msg) => msg.senderThreadId === threadId && msg.sourceTurnId === turnId,
          )
        ) {
          return "published";
        }
        await this.#publish(room, { roomId: target.roomId, content }, sender, undefined, turnId, {
          stickyReply: true,
          onAppended: () => markPublished(target.roomId),
        });
        return "published";
      },
    );
    if (outcome === "published") {
      emit(target.roomId, false);
    } else if (outcome === "silent") {
      emit(target.roomId, true);
    } else if (wasPending) {
      emit(undefined, false);
    }
  }

  async #appendFailureNotice(input: {
    roomId: string;
    memberId: string;
    threadId: string;
    bindingGeneration: number;
    stopGeneration: number;
    hopCount: number;
    rawReason: string | undefined;
    flight?: Flight;
  }): Promise<boolean> {
    if (input.flight?.interrupted) return false;
    return this.#lock(input.roomId, async () => {
      if (
        this.#closed ||
        input.flight?.interrupted ||
        this.#stoppingRooms.has(input.roomId) ||
        this.#stopGeneration(input.roomId) !== input.stopGeneration ||
        this.#memberBindingGeneration(input.roomId, input.memberId) !== input.bindingGeneration
      ) {
        return false;
      }
      const room = await this.options.store.getGroupRoom(input.roomId);
      const member = room?.members.find(
        (m) =>
          m.memberId === input.memberId && m.threadId === input.threadId && m.status !== "removed",
      );
      if (!room || !member) return false;
      const displayName = member.displayName.trim() || member.handle || "Member";
      await this.#append(room, {
        senderType: "system",
        content: formatMemberFailureNotice(displayName, input.rawReason),
        mentionedMemberIds: [],
        hopCount: input.hopCount,
      });
      await this.#save(room);
      return true;
    });
  }

  async #complete(
    threadId: string,
    turnId: string,
    flight: Flight,
    finalText: FinalText,
    details: GroupTurnCompletionDetails | undefined,
    markNotified: () => void,
    markPublished: () => void,
  ) {
    const { roomId, memberId, hop } = flight.wake;
    const emit = (silent: boolean, failed = false) => {
      if (this.#closed) return;
      markNotified();
      this.#recordTurnNotification(threadId, turnId, roomId, silent, failed);
    };
    if (details?.status === "failed") {
      if (flight.interrupted) {
        emit(true);
        return;
      }
      const appended = await this.#appendFailureNotice({
        roomId,
        memberId,
        threadId,
        bindingGeneration: flight.bindingGeneration,
        stopGeneration: flight.stopGeneration,
        hopCount: hop,
        rawReason: details.errorMessage,
        flight,
      });
      if (flight.interrupted || !appended) {
        emit(true);
        return;
      }
      emit(false, true);
      return;
    }
    if (details?.status === "interrupted" || details?.status === "cancelled") {
      emit(true);
      return;
    }
    const raw = await finalText();
    const primary = typeof raw === "string" ? raw : raw?.text;
    const commentaryFallback = typeof raw === "string" ? undefined : raw?.commentaryFallback;
    const hasPrimary = Boolean(primary?.trim());
    if (this.#closed) return;
    const posted = await this.#lock(roomId, async () => {
      this.#cliPostedWithoutTurn.delete(roomThreadKey(roomId, threadId));
      const hasCliPost = Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
      if (hasPrimary && isGroupNoReply(primary!)) {
        return hasCliPost;
      }
      if (!hasPrimary && !commentaryFallback?.trim()) {
        return hasCliPost;
      }
      if (this.#memberBindingGeneration(roomId, memberId) !== flight.bindingGeneration) {
        return hasCliPost;
      }
      const room = await this.options.store.getGroupRoom(roomId);
      const sender = room?.members.find(
        (m) => m.memberId === memberId && m.threadId === threadId && m.status !== "removed",
      );
      if (!room || !sender) return hasCliPost;
      let content: string | undefined = hasPrimary ? primary : undefined;
      if (content === undefined) {
        // Rescue commentary-only turns only when no CLI post was sent, relays are active,
        // and the commentary explicitly @mentions an eligible unblocked teammate to continue a relay.
        if (
          hasCliPost ||
          !commentaryFallback?.trim() ||
          !room.allowAgentMentions ||
          room.relayPaused ||
          !this.#relayValid(room.roomId, flight.wake.relayGeneration)
        ) {
          return hasCliPost;
        }
        if (isGroupNoReply(commentaryFallback) || hasGroupNoReplyDirective(commentaryFallback)) {
          return hasCliPost;
        }
        const canonical = canonicalizeAgentGroupMentions(
          commentaryFallback,
          room.members,
          sender.memberId,
        );
        const parsed = parseGroupMentions({
          content: canonical,
          senderType: "agent",
          members: room.members,
          senderMemberId: sender.memberId,
        });
        const relayTargets = parsed.memberIds.filter((id) => {
          if (room.leaderMemberId !== undefined && sender.memberId !== room.leaderMemberId) {
            if (id !== room.leaderMemberId) return false;
          }
          const target = room.members.find((m) => m.memberId === id);
          return target !== undefined && !this.options.isBlocked?.(target.threadId);
        });
        if (relayTargets.length === 0) return hasCliPost;
        content = commentaryFallback;
      }
      if (
        hasCliPost &&
        flight.cliPostedContents.includes(
          normalizeComparableGroupText(content, room.members, sender.memberId),
        )
      ) {
        return true;
      }
      await this.#publish(room, { roomId, content }, sender, flight, turnId, {
        ...(flight.cliAwakenedMemberIds.size > 0
          ? { suppressMemberIds: flight.cliAwakenedMemberIds }
          : {}),
        onAppended: markPublished,
      });
      return true;
    });
    emit(!posted);
  }
}
