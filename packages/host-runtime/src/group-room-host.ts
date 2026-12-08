import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { MappingStore } from "@codexhost/mapping-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_MAX_ACTIVE_DISPATCHES_PER_ROOM,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  GROUP_TASK_SUMMARY_MAX_LENGTH,
  GROUP_WAIT_DEFAULT_TIMEOUT_MS,
  GROUP_WAIT_MAX_TIMEOUT_MS,
  encodeGroupMaxAgentHops,
  formatRoleModel,
  groupUtf8ByteLength,
  hasGroupNoReplyDirective,
  isGroupNoReply,
  maskGroupMentionCode,
  resolveGroupMaxAgentHops,
  resolveGroupMemoryMaxBytes,
  resolveGroupRoomMode,
  splitGroupMentionSegments,
  type GroupCliListEntry,
  type GroupCliListMember,
  type GroupCliListResult,
  type GroupCliRebindMemberParams,
  type GroupCliResetMemberParams,
  type GroupDispatchRecord,
  type GroupMember,
  type GroupMemberRuntimeState,
  type GroupMemberStatusSnapshot,
  type GroupMessage,
  type GroupMessageChannel,
  type GroupRoom,
  type GroupRoutingDecision,
  type GroupWaitUntil,
  type GroupsAddMemberParams,
  type GroupsCreateParams,
  type GroupsDispatchParams,
  type GroupsDispatchResult,
  type GroupsExplainParams,
  type GroupsExplainResult,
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
  type GroupsResetMemberParams,
  type GroupsResetMemberResult,
  type GroupsStatusParams,
  type GroupsStatusResult,
  type GroupsStopParams,
  type GroupsStopResult,
  type GroupsUpdateMemberConfigParams,
  type GroupsUpdateMemberConfigResult,
  type GroupsUpdateMemberParams,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type GroupsUpdateParams,
  type GroupsWaitParams,
  type GroupsWaitResult,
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
  isWorkbenchMessageDirectedToMember,
  packGroupContextWithImages,
  type GroupMemberActivity,
} from "./group-context-packer.js";
import {
  GroupDispatchTracker,
  isTerminalDispatchStatus,
  type DispatchWakeDirective,
} from "./group-dispatch-queue.js";
import {
  inspectGroupMembersConfig,
  updateGroupMemberConfig,
  type GroupMemberConfigAccess,
} from "./group-member-config.js";
import { canonicalizeAgentGroupMentions, parseGroupMentions } from "./group-mention-parser.js";
import { GroupWakeSuperseded } from "./group-native-turns.js";
import type { GroupTurnFinalResult } from "./group-turn-text.js";
import {
  createResetGroupMemberThread,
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
  cancelTurn?: (threadId: string, turnId?: string) => Promise<boolean>;
  isBlocked?: (threadId: string) => boolean;
  busyRetryDelaysMs?: readonly number[];
  transientRetryDelaysMs?: readonly number[];
  memberConfig?: GroupMemberConfigAccess | undefined;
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
  dispatch?: DispatchWakeDirective | undefined;
  /** Non-dispatch wake (e.g. background report callback) preserved when merged with a dispatch wake. */
  deferredFollowUp?: Wake | undefined;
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
interface Flight {
  wake: Wake;
  bindingGeneration: number;
  stopGeneration: number;
  previousDeliveredSeq: number;
  startedAtMs: number;
  turnId?: string;
  observedTurnId?: string;
  startOutcomeUnknown?: boolean;
  startSettled?: Promise<void>;
  interrupted?: boolean;
  early: Map<string, EarlyTurnCompletion>;
  completing?: boolean;
  cliAppended?: boolean;
  cliPostedContents: string[];
  cliAwakenedMemberIds: Set<string>;
  cliDispatchedIds: Set<string>;
  consumedDispatchIds: Set<string>;
  unawaitedReports: Array<{ readonly dispatchId: string; readonly seq: number }>;
}
interface DeferredRequesterCallback {
  readonly roomId: string;
  readonly dispatchId: string;
  readonly requesterMemberId: string;
  readonly requesterThreadId: string;
  readonly requesterDisplayName: string;
  readonly senderMemberId: string;
  readonly epoch: number;
  readonly hop: number;
  readonly relayGeneration: number;
  readonly triggerSeq: number;
}
const dispatchCallbackKey = (roomId: string, dispatchId: string) => `${roomId}:${dispatchId}`;
interface StickyReplyTarget {
  readonly roomId: string;
  readonly memberId: string;
  readonly bindingGeneration: number;
  readonly stopGeneration: number;
}
interface PreparedMemberReset {
  readonly previousThreadId: HostThreadId;
  readonly newThreadId: HostThreadId;
  readonly commitMemoryState: () => void;
}
interface PublishOptions {
  readonly viaCli?: boolean;
  readonly stickyReply?: boolean;
  readonly suppressMemberIds?: ReadonlySet<string>;
  readonly onAppended?: (message: GroupMessage) => void;
  readonly onSaved?: () => void;
  readonly messageKind?: "message" | "dispatch" | "report";
  readonly channel?: GroupMessageChannel;
  readonly dispatchId?: string;
}

const MAX_RELAY_BUDGET_ENTRIES = 512;
const MAX_ROUTING_DECISIONS_PER_ROOM = 100;
const WAIT_FALLBACK_POLL_MS = 300;
const PROMOTION_RETRY_DELAYS_MS = [100, 250, 500] as const;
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

function deriveTaskSummary(content: string, explicit?: string): string | undefined {
  const raw = (explicit?.trim() || content.trim()).replace(/\r\n?/gu, "\n");
  if (!raw) return undefined;
  const firstLine =
    raw
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return undefined;
  return firstLine.length > GROUP_TASK_SUMMARY_MAX_LENGTH
    ? `${firstLine.slice(0, GROUP_TASK_SUMMARY_MAX_LENGTH - 1)}…`
    : firstLine;
}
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
function formatInternalDispatchTerminalReport(
  status: "failed" | "stopped",
  displayName: string,
  rawReason?: string,
): string {
  if (status === "stopped") {
    return `${displayName} was stopped before completing the task.`;
  }
  const reason = sanitizeGroupFailureReason(rawReason);
  return reason
    ? `${displayName} failed before completing the task: ${reason}`
    : `${displayName} failed before completing the task.`;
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
  readonly #stoppingRooms = new Set<string>();
  readonly #pausingRelayRooms = new Set<string>();
  readonly #relayGenerations = new Map<string, number>();
  readonly #stopGenerations = new Map<string, number>();
  readonly #cancelGenerations = new Map<string, number>();
  readonly #deferredRequesterCallbacks = new Map<string, DeferredRequesterCallback>();
  readonly #roomCurrentEpochs = new Map<string, number>();
  readonly #relayBudgets = new Map<string, number>();
  readonly #memberBindingGenerations = new Map<string, number>();
  readonly #roomIndexRevisions = new Map<string, number>();
  readonly #compactedRoomThreads = new Map<string, number>();
  readonly #unresolvedCompactions = new Map<string, Set<string>>();
  readonly #roomMemberThreads = new Map<string, Set<string>>();
  readonly #memberRoomsByThread = new Map<string, Set<string>>();
  readonly #settledTurnNotifications = new Map<
    string,
    { readonly roomId: string; readonly silent: boolean }
  >();
  readonly #routingLog = new Map<string, GroupRoutingDecision[]>();
  readonly #waiters = new Map<string, Set<() => void>>();
  readonly #flightStartedWallMs = new Map<string, number>();
  readonly #dispatches = new GroupDispatchTracker();
  readonly #promotingQueues = new Set<string>();
  readonly #promotionRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #promotionRetryCounts = new Map<string, number>();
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
    this.#stoppingRooms.clear();
    this.#pausingRelayRooms.clear();
    this.#relayGenerations.clear();
    this.#stopGenerations.clear();
    this.#cancelGenerations.clear();
    this.#deferredRequesterCallbacks.clear();
    this.#roomCurrentEpochs.clear();
    this.#relayBudgets.clear();
    this.#memberBindingGenerations.clear();
    this.#roomIndexRevisions.clear();
    this.#compactedRoomThreads.clear();
    this.#unresolvedCompactions.clear();
    this.#roomMemberThreads.clear();
    this.#memberRoomsByThread.clear();
    this.#settledTurnNotifications.clear();
    this.#routingLog.clear();
    this.#flightStartedWallMs.clear();
    this.#dispatches.clear();
    this.#promotingQueues.clear();
    for (const timer of this.#promotionRetryTimers.values()) clearTimeout(timer);
    this.#promotionRetryTimers.clear();
    this.#promotionRetryCounts.clear();
    for (const listeners of this.#waiters.values()) {
      for (const notify of listeners) notify();
    }
    this.#waiters.clear();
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
    let stoppedDispatch = false;
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId !== roomId) continue;
        if (wake.hop > 0) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          if (
            wake.dispatch !== undefined &&
            !this.#dispatches.isTerminal(roomId, wake.dispatch.dispatchId)
          ) {
            this.#dispatches.update(roomId, wake.dispatch.dispatchId, {
              status: "stopped",
              completedAt: now(),
            });
            stoppedDispatch = true;
          }
        } else {
          const retainedFollowUp =
            wake.deferredFollowUp !== undefined && wake.deferredFollowUp.hop === 0
              ? { ...wake.deferredFollowUp, relayGeneration: next }
              : undefined;
          const { deferredFollowUp: _droppedFollowUp, ...baseWake } = wake;
          wakes.set(key, {
            ...baseWake,
            relayGeneration: next,
            ...(retainedFollowUp !== undefined ? { deferredFollowUp: retainedFollowUp } : {}),
          });
        }
      }
      if (!wakes.size) {
        this.#pending.delete(threadId);
        this.#clearRetry(threadId);
      }
    }
    if (stoppedDispatch) this.#notifyWaiters(roomId);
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

  #recordDecision(roomId: string, decision: Omit<GroupRoutingDecision, "timestamp">): void {
    if (this.#closed) return;
    let list = this.#routingLog.get(roomId);
    if (!list) {
      list = [];
      this.#routingLog.set(roomId, list);
    }
    list.push({ ...decision, timestamp: now() });
    if (list.length > MAX_ROUTING_DECISIONS_PER_ROOM) {
      list.splice(0, list.length - MAX_ROUTING_DECISIONS_PER_ROOM);
    }
  }

  #notifyWaiters(roomId: string): void {
    const listeners = this.#waiters.get(roomId);
    if (!listeners || listeners.size === 0) return;
    for (const notify of [...listeners]) {
      notify();
    }
  }

  #subscribeWaiter(roomId: string, listener: () => void): () => void {
    let listeners = this.#waiters.get(roomId);
    if (!listeners) {
      listeners = new Set();
      this.#waiters.set(roomId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.#waiters.get(roomId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.#waiters.delete(roomId);
    };
  }

  #memberRuntimeState(roomId: string, member: GroupMember): GroupMemberRuntimeState {
    if (this.options.isBlocked?.(member.threadId)) return "blocked";
    if (this.#flights.has(member.threadId) || this.options.activeTurn(member.threadId)) {
      return "working";
    }
    const pendingForThread = this.#pending.get(member.threadId);
    if (
      pendingForThread?.has(roomMemberKey(roomId, member.memberId)) ||
      this.#dispatches.queuedCount(roomId, member.memberId) > 0
    ) {
      return "queued";
    }
    return "idle";
  }

  #toMemberStatusSnapshot(room: GroupRoom, member: GroupMember): GroupMemberStatusSnapshot {
    const runtimeState = this.#memberRuntimeState(room.roomId, member);
    const flight = this.#flights.get(member.threadId);
    const activeTurnId = flight?.turnId ?? this.options.activeTurn(member.threadId) ?? undefined;
    const activeDispatchId =
      flight && flight.wake.roomId === room.roomId ? flight.wake.dispatch?.dispatchId : undefined;
    const queuedDispatchCount = this.#dispatches.queuedCount(room.roomId, member.memberId);
    const startedAtMs = this.#flightStartedWallMs.get(member.threadId);
    return {
      memberId: member.memberId,
      threadId: member.threadId,
      handle: member.handle,
      displayName: member.displayName,
      harnessId: member.harnessId,
      status: member.status,
      runtimeState,
      isLeader: room.leaderMemberId === member.memberId,
      ...(activeTurnId !== undefined ? { activeTurnId } : {}),
      ...(activeDispatchId !== undefined ? { activeDispatchId } : {}),
      ...(queuedDispatchCount > 0 ? { queuedDispatchCount } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(member.currentTask !== undefined ? { currentTask: member.currentTask } : {}),
      ...(member.currentTaskAt !== undefined ? { currentTaskAt: member.currentTaskAt } : {}),
      ...(member.worktree !== undefined ? { worktree: member.worktree } : {}),
      lastDeliveredSeq: member.lastDeliveredSeq,
      contextResetCount: member.contextResetCount ?? 0,
    };
  }

  #resolveSelectorMember(
    room: GroupRoom,
    selector: { memberId?: string | undefined; memberHandle?: string | undefined },
    options?: { allowRemoved?: boolean },
  ): GroupMember {
    if (selector.memberId !== undefined) {
      const match = room.members.find((m) => m.memberId === selector.memberId);
      if (!match) throw invalid("Group member not found");
      if (!options?.allowRemoved && match.status === "removed") {
        throw invalid("Group member has been removed");
      }
      return match;
    }
    if (selector.memberHandle !== undefined) {
      const needle = selector.memberHandle.toLowerCase();
      const match =
        room.members.find((m) => m.handle.toLowerCase() === needle && m.status !== "removed") ??
        (options?.allowRemoved
          ? room.members.find((m) => m.handle.toLowerCase() === needle)
          : undefined);
      if (!match) throw invalid(`Unknown group handle @${selector.memberHandle}`);
      return match;
    }
    throw invalid("Provide memberId or memberHandle");
  }

  async #save(room: GroupRoom): Promise<GroupRoom> {
    room.updatedAt = now();
    const saved = await this.options.store.saveGroupRoom(room);
    this.#roomIndexRevisions.set(saved.roomId, ++this.#nextRoomIndexRevision);
    this.#syncRoomMembershipIndex(saved);
    this.options.changed(room.roomId);
    this.#notifyWaiters(room.roomId);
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
        mode: resolveGroupRoomMode(room),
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

  #authorizeMember(
    room: GroupRoom,
    callerThreadId: string | undefined,
    access: "read" | "write",
    mutedMessage = "Muted group members cannot modify this room",
  ): GroupMember | undefined {
    if (!callerThreadId) return undefined;
    const member = room.members.find(
      (member) => member.threadId === callerThreadId && member.status !== "removed",
    );
    if (!member) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "The calling Thread is not a member of this room",
      );
    }
    if (access === "write" && member.status !== "active") {
      throw new DelegationControlError("FORBIDDEN", mutedMessage);
    }
    return member;
  }

  readMemoryFromCli(
    input: GroupsReadMemoryParams,
    callerThreadId?: string,
  ): Promise<GroupsReadMemoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      return this.#readMemoryLocked(room);
    });
  }

  updateMemoryFromCli(
    input: GroupsUpdateMemoryParams,
    callerThreadId?: string,
  ): Promise<GroupsUpdateMemoryResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(
        room,
        callerThreadId,
        "write",
        "Muted group members cannot update shared room memory",
      );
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
    const initialMember = room.members.find(
      (m) => m.memberId === params.memberId && m.status !== "removed",
    );
    const originalThreadId = initialMember?.threadId;
    const originalBindingGeneration = this.#memberBindingGeneration(params.roomId, params.memberId);
    const result = await updateGroupMemberConfig(room, params, this.options.memberConfig);
    await this.#lock(params.roomId, async () => {
      if (
        originalThreadId === undefined ||
        this.#memberBindingGeneration(params.roomId, params.memberId) !== originalBindingGeneration
      ) {
        return;
      }
      const current = await this.options.store.getGroupRoom(params.roomId);
      const member = current?.members.find(
        (m) =>
          m.memberId === params.memberId &&
          m.status !== "removed" &&
          m.threadId === originalThreadId &&
          m.threadId === result.threadId,
      );
      if (!current || !member) return;
      let changed = false;
      let modelChanged = false;
      if (result.configuration.effectiveModel !== undefined) {
        const nextModel = formatRoleModel(result.configuration.effectiveModel);
        if (member.model !== nextModel) {
          member.model = nextModel;
          changed = true;
          modelChanged = true;
        }
      }
      if (
        modelChanged ||
        params.model !== undefined ||
        params.thinkingOptionId !== undefined ||
        result.configuration.effectiveThinkingOptionId !== undefined
      ) {
        const nextThinking = result.configuration.effectiveThinkingOptionId;
        if (nextThinking !== undefined && member.thinkingOptionId !== nextThinking) {
          member.thinkingOptionId = nextThinking;
          changed = true;
        } else if (nextThinking === undefined && member.thinkingOptionId !== undefined) {
          delete member.thinkingOptionId;
          changed = true;
        }
      }
      if (result.configuration.effectivePermissionModeId !== undefined) {
        if (member.permissionModeId !== result.configuration.effectivePermissionModeId) {
          member.permissionModeId = result.configuration.effectivePermissionModeId;
          changed = true;
        }
      }
      if (changed) {
        await this.#save(current);
      }
    }).catch((error) => this.options.diagnose(error));
    return result;
  }

  async create(input: GroupsCreateParams) {
    const room: GroupRoom = {
      roomId: randomUUID(),
      title: input.title ?? "Group Chat",
      ...(input.mode === "workbench" ? { mode: "workbench" } : {}),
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
    const resolvedLeaderIndex =
      input.leaderMemberIndex !== undefined
        ? input.leaderMemberIndex
        : input.mode === "workbench" && room.members.length > 0
          ? 0
          : undefined;
    if (resolvedLeaderIndex !== undefined) {
      const leader = room.members[resolvedLeaderIndex];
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
          const started = await start();
          member.threadId = started.threadId;
          if (started.worktree) member.worktree = started.worktree;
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
          if (resolveGroupRoomMode(room) === "workbench") {
            throw invalid(
              "Workbench rooms require a Lead coordinator; assign another active member as Lead instead of clearing it",
            );
          }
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
            room.leaderChangedRosterVersion = room.rosterVersion;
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
            room.leaderChangedRosterVersion = room.rosterVersion;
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

  #cancelGeneration(roomId: string): number {
    return this.#cancelGenerations.get(roomId) ?? 0;
  }

  #clearDeferredCallbacksForRoom(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of [...this.#deferredRequesterCallbacks.keys()]) {
      if (key.startsWith(prefix)) this.#deferredRequesterCallbacks.delete(key);
    }
  }

  async stop({ roomId, cancelActiveTurns }: GroupsStopParams): Promise<GroupsStopResult> {
    const locked = await this.#lock(roomId, async () => {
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
      const willCancelActiveTurns = cancelActiveTurns !== false && Boolean(this.options.cancelTurn);
      this.#stopGenerations.set(roomId, this.#stopGeneration(roomId) + 1);
      if (willCancelActiveTurns) {
        this.#cancelGenerations.set(roomId, this.#cancelGeneration(roomId) + 1);
      }
      this.#relayGenerations.set(roomId, this.#relayGeneration(roomId) + 1);
      this.#invalidateStickyForRoom(roomId, saved.members);
      this.#purgeRoomRelayBudgets(roomId);
      this.#clearDeferredCallbacksForRoom(roomId);
      this.#clearPending(roomId, (wake) => {
        clearedMemberIds.add(wake.memberId);
        return true;
      });
      for (const memberId of this.#dispatches.markRoomStopped(roomId, now())) {
        clearedMemberIds.add(memberId);
      }
      this.#clearPromotionRetriesForRoom(roomId);
      const activeTargets: Array<{
        readonly memberId: string;
        readonly threadId: string;
        readonly turnId?: string;
        readonly pendingFlight?: Flight;
      }> = [];
      if (willCancelActiveTurns) {
        for (const member of saved.members) {
          if (member.status === "removed") continue;
          const flight = this.#flights.get(member.threadId);
          if (flight !== undefined && flight.wake.roomId !== roomId) {
            // The Thread is currently executing a group Flight for a different room; do not cancel it.
            continue;
          }
          if (flight !== undefined && flight.wake.roomId === roomId) {
            if (flight.turnId !== undefined) {
              activeTargets.push({
                memberId: member.memberId,
                threadId: member.threadId,
                turnId: flight.turnId,
              });
            } else {
              const activeTurnAtStop = this.options.activeTurn(member.threadId) ?? undefined;
              activeTargets.push({
                memberId: member.memberId,
                threadId: member.threadId,
                ...(activeTurnAtStop !== undefined ? { turnId: activeTurnAtStop } : {}),
                pendingFlight: flight,
              });
            }
            continue;
          }
          const turnId = this.options.activeTurn(member.threadId) ?? undefined;
          if (turnId !== undefined) {
            activeTargets.push({
              memberId: member.memberId,
              threadId: member.threadId,
              turnId,
            });
          }
        }
      }
      this.#stoppingRooms.delete(roomId);
      this.#notifyWaiters(roomId);
      return {
        room: saved,
        clearedPendingMemberIds: [...clearedMemberIds],
        activeTargets,
      };
    });

    if (cancelActiveTurns === false || !this.options.cancelTurn) {
      return {
        room: locked.room,
        clearedPendingMemberIds: locked.clearedPendingMemberIds,
      };
    }

    const cancelledMemberIds: string[] = [];
    const cancelFailedMemberIds: string[] = [];
    await Promise.all(
      locked.activeTargets.map(async (target) => {
        try {
          let resolvedTurnId = target.turnId;
          if (target.pendingFlight !== undefined) {
            await target.pendingFlight.startSettled;
            resolvedTurnId =
              target.pendingFlight.turnId ?? target.pendingFlight.observedTurnId ?? target.turnId;
            if (resolvedTurnId === undefined) {
              if (target.pendingFlight.startOutcomeUnknown) {
                cancelFailedMemberIds.push(target.memberId);
              }
              return;
            }
          }
          if (resolvedTurnId === undefined) return;
          const ok = await this.options.cancelTurn!(target.threadId, resolvedTurnId);
          if (ok) cancelledMemberIds.push(target.memberId);
        } catch (error) {
          this.options.diagnose(error);
          cancelFailedMemberIds.push(target.memberId);
        }
      }),
    );
    this.#notifyWaiters(roomId);
    return {
      room: locked.room,
      clearedPendingMemberIds: locked.clearedPendingMemberIds,
      cancelledMemberIds,
      ...(cancelFailedMemberIds.length > 0 ? { cancelFailedMemberIds } : {}),
    };
  }

  delete({ roomId }: { roomId: string }) {
    return this.#lock(roomId, async () => {
      const deleted = await this.options.store.deleteGroupRoom(roomId);
      this.#roomIndexRevisions.set(roomId, ++this.#nextRoomIndexRevision);
      this.#clearPending(roomId, () => true);
      this.#dispatches.deleteRoom(roomId);
      this.#clearPromotionRetriesForRoom(roomId);
      this.#relayGenerations.delete(roomId);
      this.#stopGenerations.delete(roomId);
      this.#cancelGenerations.delete(roomId);
      this.#clearDeferredCallbacksForRoom(roomId);
      this.#roomCurrentEpochs.delete(roomId);
      this.#invalidateStickyForRoom(roomId);
      this.#purgeRoomRelayBudgets(roomId);
      this.#purgeRoomBindingGenerations(roomId);
      this.#purgeRoomCompaction(roomId);
      this.#routingLog.delete(roomId);
      if (deleted) this.options.changed(roomId);
      this.#notifyWaiters(roomId);
      return { deleted };
    });
  }

  addMember({ roomId, member: input }: GroupsAddMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const { member, start } = await planGroupMember(room, input, this.options);
      room.members.push(member);
      let assignedLeader = false;
      if (
        resolveGroupRoomMode(room) === "workbench" &&
        room.leaderMemberId === undefined &&
        member.status === "active"
      ) {
        room.leaderMemberId = member.memberId;
        assignedLeader = true;
        if (room.unmentionedPolicy === "none" && room.unmentionedMemberId === undefined) {
          room.unmentionedMemberId = member.memberId;
          room.leaderSyncedDefaultMember = true;
        }
      }
      room.rosterVersion++;
      if (assignedLeader) {
        delete room.leaderClearedRosterVersion;
        room.leaderChangedRosterVersion = room.rosterVersion;
      }
      validateGroupRoster(room);
      if (start) {
        const started = await start();
        member.threadId = started.threadId;
        if (started.worktree) member.worktree = started.worktree;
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
      const isWorkbench = resolveGroupRoomMode(room) === "workbench";
      const removingCurrentLeader =
        normalizedPatch.status === "removed" && room.leaderMemberId === memberId;
      let promotedWorkbenchLeader: GroupMember | undefined;
      if (isWorkbench && removingCurrentLeader) {
        const remainingNonRemoved = room.members.filter(
          (m) => m.memberId !== memberId && m.status !== "removed",
        );
        if (remainingNonRemoved.length > 0) {
          promotedWorkbenchLeader = remainingNonRemoved.find((m) => m.status === "active");
          if (!promotedWorkbenchLeader) {
            throw invalid(
              "Cannot remove the Workbench Lead while remaining members are muted; unmute or assign another Lead first",
            );
          }
        }
      }
      Object.assign(member, normalizedPatch);
      const wasLeaderSyncedDefault =
        room.leaderSyncedDefaultMember === true && room.unmentionedMemberId === memberId;
      if (member.status === "removed" && room.unmentionedMemberId === memberId) {
        delete room.unmentionedMemberId;
        delete room.leaderSyncedDefaultMember;
      }
      let clearedLeader = false;
      let switchedLeader = false;
      if (member.status === "removed" && room.leaderMemberId === memberId) {
        if (promotedWorkbenchLeader) {
          room.leaderMemberId = promotedWorkbenchLeader.memberId;
          delete room.leaderClearedRosterVersion;
          switchedLeader = true;
          if (
            room.unmentionedPolicy === "none" &&
            (wasLeaderSyncedDefault || room.unmentionedMemberId === undefined)
          ) {
            room.unmentionedMemberId = promotedWorkbenchLeader.memberId;
            room.leaderSyncedDefaultMember = true;
          }
        } else {
          if (wasLeaderSyncedDefault) {
            delete room.unmentionedMemberId;
          }
          delete room.leaderSyncedDefaultMember;
          delete room.leaderMemberId;
          clearedLeader = true;
        }
      }
      if (rosterChanged) room.rosterVersion++;
      if (clearedLeader) {
        room.leaderClearedRosterVersion = room.rosterVersion;
        room.leaderChangedRosterVersion = room.rosterVersion;
      } else if (switchedLeader) {
        room.leaderChangedRosterVersion = room.rosterVersion;
      }
      validateGroupRoster(room);
      const saved = await this.#save(room);
      if (switchedLeader) {
        this.#clearPending(
          roomId,
          (wake) => wake.hop > 0 && !this.#relayPermittedByLeader(saved, wake),
        );
      }
      if (!wasRemoved && member.status === "removed") {
        this.#bumpMemberBindingGeneration(roomId, memberId);
        this.#compactedRoomThreads.delete(roomThreadKey(roomId, member.threadId));
        this.#excludeUnresolvedCompaction(roomId, member.threadId);
      }
      if (member.status !== "active") {
        this.#invalidateStickyForRoomMember(roomId, memberId, member.threadId);
        this.#clearPending(roomId, (wake) => wake.memberId === memberId, null);
        this.#dispatches.markMemberTerminated(
          roomId,
          memberId,
          member.status === "removed" ? "removed" : "stopped",
          now(),
        );
        this.#notifyWaiters(roomId);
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
              member.status === "active" ? null : "rebound",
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
      delete member.worktree;
      member.lastRosterVersion = 0;
      member.lastMemoryVersion = 0;
      member.lastDeliveredSeq =
        input.redeliverFrom !== undefined ? input.redeliverFrom - 1 : room.lastSeq;
      if (input.note !== undefined) member.note = input.note;
      room.rosterVersion++;
      validateGroupRoster(room);
      const saved = await this.#save(room);
      this.#bumpMemberBindingGeneration(room.roomId, member.memberId);
      this.#invalidateStickyForRoomMember(room.roomId, member.memberId, previousThreadId);
      this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, previousThreadId));
      this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, member.threadId));
      this.#excludeUnresolvedCompaction(room.roomId, previousThreadId);
      this.#excludeUnresolvedCompaction(room.roomId, member.threadId);
      this.#clearPending(
        input.roomId,
        (wake, wakeThreadId) =>
          wakeThreadId === previousThreadId || wake.memberId === member.memberId,
        null,
      );
      this.#dispatches.markMemberTerminated(room.roomId, member.memberId, "rebound", now());
      this.#notifyWaiters(room.roomId);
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

  async #prepareResetMemberLocked(
    room: GroupRoom,
    member: GroupMember,
    options?: { readonly preserveDispatchQueue?: boolean },
  ): Promise<PreparedMemberReset> {
    if (member.status === "removed") {
      throw invalid("Cannot reset a removed group member");
    }
    if (this.#flights.has(member.threadId) || Boolean(this.options.activeTurn(member.threadId))) {
      throw new DelegationControlError(
        "THREAD_BUSY",
        "Cannot reset this member while a Turn is still running. Stop it or wait for it to finish first.",
      );
    }
    const previousThreadId = member.threadId;
    const memberThreads: GroupMemberThreads = this.options.memberConfig
      ? {
          ...this.options,
          inspectMemberThread: (target) => this.options.memberConfig!.inspectThread(target),
        }
      : this.options;
    const created = await createResetGroupMemberThread(room, member, memberThreads);
    member.threadId = created.threadId;
    if (created.roleSnapshot) member.roleSnapshot = created.roleSnapshot;
    if (created.model !== undefined) member.model = created.model;
    if (created.thinkingOptionId !== undefined) member.thinkingOptionId = created.thinkingOptionId;
    else if (created.model !== undefined) delete member.thinkingOptionId;
    if (created.permissionModeId !== undefined) member.permissionModeId = created.permissionModeId;
    member.lastRosterVersion = 0;
    member.lastMemoryVersion = 0;
    member.lastDeliveredSeq = room.lastSeq;
    member.contextResetCount = (member.contextResetCount ?? 0) + 1;
    delete member.currentTask;
    delete member.currentTaskAt;
    room.rosterVersion++;
    validateGroupRoster(room);
    const newThreadId = created.threadId;
    const commitMemoryState = () => {
      this.#bumpMemberBindingGeneration(room.roomId, member.memberId);
      this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, previousThreadId));
      this.#compactedRoomThreads.delete(roomThreadKey(room.roomId, newThreadId));
      this.#excludeUnresolvedCompaction(room.roomId, previousThreadId);
      this.#excludeUnresolvedCompaction(room.roomId, newThreadId);
      this.#clearPending(
        room.roomId,
        (wake, wakeThreadId) =>
          wakeThreadId === previousThreadId || wake.memberId === member.memberId,
        options?.preserveDispatchQueue === true ? "rebound" : null,
      );
      if (options?.preserveDispatchQueue !== true) {
        this.#dispatches.markMemberTerminated(room.roomId, member.memberId, "rebound", now());
        this.#notifyWaiters(room.roomId);
      }
      this.#recordDecision(room.roomId, {
        memberId: member.memberId,
        displayName: member.displayName,
        action: "reset",
        reasonCode: "context_reset",
        detail: `${previousThreadId} -> ${newThreadId}`,
      });
    };
    return { previousThreadId, newThreadId, commitMemoryState };
  }

  resetMember(input: GroupsResetMemberParams): Promise<GroupsResetMemberResult> {
    return this.resetMemberFromCli(input);
  }

  resetMemberFromCli(
    input: GroupCliResetMemberParams | GroupsResetMemberParams,
    callerThreadId?: string,
  ): Promise<GroupsResetMemberResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const caller = this.#authorizeMember(room, callerThreadId, "write");
      const target = this.#resolveSelectorMember(room, input);
      if (
        caller &&
        caller.memberId !== target.memberId &&
        room.leaderMemberId !== undefined &&
        caller.memberId !== room.leaderMemberId
      ) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "In leader mode, only the room leader can reset another member's context",
        );
      }
      const prepared = await this.#prepareResetMemberLocked(room, target);
      let saved: GroupRoom;
      try {
        saved = await this.#save(room);
        prepared.commitMemoryState();
      } catch (error) {
        this.options.diagnose(
          new Error(
            `Reset persistence failed for member ${target.memberId}; created replacement Thread ${prepared.newThreadId} was not bound`,
            { cause: error },
          ),
        );
        const code = error instanceof DelegationControlError ? error.code : "DELEGATION_FAILED";
        const detail = nonBlankErrorMessage(error, "Failed to persist member context reset");
        const existingDetails = error instanceof DelegationControlError ? error.details : undefined;
        throw new DelegationControlError(
          code,
          `${detail} (new Thread ${prepared.newThreadId} was created but not bound; previous binding preserved)`,
          { ...existingDetails, orphanedThreadId: prepared.newThreadId },
        );
      }
      try {
        await this.#append(room, {
          senderType: "system",
          kind: "system",
          content: `${target.displayName} context reset (fresh session started).`,
          mentionedMemberIds: [],
          targetMemberIds: [target.memberId],
          hopCount: 0,
        });
        saved = await this.#save(room);
      } catch (noticeError) {
        this.options.diagnose(
          new Error(
            `Member ${target.memberId} reset committed to Thread ${prepared.newThreadId}, but failed to append reset notice`,
            { cause: noticeError },
          ),
        );
      }
      return { room: saved, member: target, previousThreadId: prepared.previousThreadId };
    });
  }

  status(input: GroupsStatusParams): Promise<GroupsStatusResult> {
    return this.statusFromCli(input);
  }

  statusFromCli(input: GroupsStatusParams, callerThreadId?: string): Promise<GroupsStatusResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      const nonRemoved = room.members.filter((m) => m.status !== "removed");
      const selected =
        input.memberId !== undefined || input.memberHandle !== undefined
          ? [this.#resolveSelectorMember(room, input)]
          : nonRemoved;
      const activeDispatches = this.#dispatches
        .listActiveAndRecent(room.roomId)
        .map(({ reply: _omitReply, ...summary }) => summary);
      return {
        roomId: room.roomId,
        title: room.title,
        mode: resolveGroupRoomMode(room),
        relayPaused: room.relayPaused,
        lastSeq: room.lastSeq,
        updatedAt: room.updatedAt,
        members: selected.map((member) => this.#toMemberStatusSnapshot(room, member)),
        ...(activeDispatches.length > 0 ? { activeDispatches } : {}),
      };
    });
  }

  explain(input: GroupsExplainParams): Promise<GroupsExplainResult> {
    return this.explainFromCli(input);
  }

  explainFromCli(
    input: GroupsExplainParams,
    callerThreadId?: string,
  ): Promise<GroupsExplainResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      this.#authorizeMember(room, callerThreadId, "read");
      const filterMember =
        input.memberId !== undefined || input.memberHandle !== undefined
          ? this.#resolveSelectorMember(room, input, { allowRemoved: true })
          : undefined;
      let decisions = [...(this.#routingLog.get(room.roomId) ?? [])];
      if (input.seq !== undefined) {
        decisions = decisions.filter((item) => item.seq === input.seq);
      }
      if (filterMember !== undefined) {
        decisions = decisions.filter((item) => item.memberId === filterMember.memberId);
      }
      const limit = input.limit ?? 50;
      if (decisions.length > limit) {
        decisions = decisions.slice(decisions.length - limit);
      }
      return {
        roomId: room.roomId,
        mode: resolveGroupRoomMode(room),
        relayPaused: room.relayPaused,
        allowAgentMentions: room.allowAgentMentions,
        ...(room.leaderMemberId !== undefined ? { leaderMemberId: room.leaderMemberId } : {}),
        decisions,
      };
    });
  }

  wait(input: GroupsWaitParams): Promise<GroupsWaitResult> {
    return this.waitFromCli(input);
  }

  async waitFromCli(
    input: GroupsWaitParams,
    callerThreadId?: string,
    internal?: {
      readonly expectedBindingGeneration?: number;
      readonly waiterAlreadyRegistered?: boolean;
    },
  ): Promise<GroupsWaitResult> {
    const initial = await this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const caller = this.#authorizeMember(room, callerThreadId, "read");
      const target =
        input.memberId !== undefined || input.memberHandle !== undefined
          ? this.#resolveSelectorMember(room, input)
          : undefined;
      const callerFlight = caller ? this.#flights.get(caller.threadId) : undefined;
      let targetDispatchIds: string[] | undefined;
      if (
        (input.dispatchId !== undefined || input.dispatchIds !== undefined || input.all === true) &&
        input.until?.includes("message")
      ) {
        throw invalid(
          "Cannot combine until=message with dispatchId, dispatchIds, or all; use idle or blocked",
        );
      }
      if (input.dispatchId !== undefined) {
        const record = this.#dispatches.get(room.roomId, input.dispatchId);
        if (!record) {
          throw invalid(`Unknown group dispatch: ${input.dispatchId}`);
        }
        targetDispatchIds = [record.dispatchId];
      } else if (input.dispatchIds !== undefined) {
        if (input.dispatchIds.length === 0) {
          throw invalid("dispatchIds must not be empty");
        }
        const ids = new Set<string>();
        const missing: string[] = [];
        for (const id of input.dispatchIds) {
          if (this.#dispatches.get(room.roomId, id)) ids.add(id);
          else if (!missing.includes(id)) missing.push(id);
        }
        if (missing.length > 0) {
          throw invalid(`Unknown group dispatch: ${missing.join(", ")}`);
        }
        targetDispatchIds = [...ids];
      } else if (input.all === true) {
        const ids = new Set<string>();
        if (callerFlight && callerFlight.wake.roomId === room.roomId) {
          for (const id of callerFlight.cliDispatchedIds) {
            if (
              !callerFlight.consumedDispatchIds.has(id) &&
              this.#dispatches.get(room.roomId, id)
            ) {
              ids.add(id);
            }
          }
        }
        for (const rec of this.#dispatches.list(room.roomId)) {
          if (
            !isTerminalDispatchStatus(rec.status) &&
            (caller === undefined ||
              rec.requesterMemberId === undefined ||
              rec.requesterMemberId === caller.memberId)
          ) {
            ids.add(rec.dispatchId);
          }
        }
        targetDispatchIds = [...ids];
      }
      const releases =
        internal?.waiterAlreadyRegistered === true ||
        targetDispatchIds === undefined ||
        targetDispatchIds.length === 0
          ? []
          : targetDispatchIds.map((id) =>
              this.#dispatches.registerWaiter(room.roomId, id, caller?.memberId),
            );
      const releaseWaiter = () => {
        for (const release of releases) release();
      };
      return {
        room,
        callerMemberId: caller?.memberId,
        callerThreadId: caller?.threadId,
        targetMemberId: target?.memberId,
        targetDispatchIds,
        releaseWaiter,
        bindingGeneration: target
          ? (internal?.expectedBindingGeneration ??
            this.#memberBindingGeneration(room.roomId, target.memberId))
          : undefined,
        stopGeneration: this.#stopGeneration(room.roomId),
        afterSeq: input.afterSeq ?? room.lastSeq,
      };
    });

    const releaseWaiter = initial.releaseWaiter;
    const deliveredConsumedIds = new Set<string>();

    const markDispatchesConsumed = (ids: readonly string[]) => {
      if (ids.length === 0) return;
      for (const id of ids) {
        deliveredConsumedIds.add(id);
        const key = dispatchCallbackKey(input.roomId, id);
        const pending = this.#deferredRequesterCallbacks.get(key);
        if (pending && pending.requesterMemberId === initial.callerMemberId) {
          this.#deferredRequesterCallbacks.delete(key);
        }
      }
      if (!initial.callerThreadId) return;
      const callerFlight = this.#flights.get(initial.callerThreadId);
      if (!callerFlight || callerFlight.wake.roomId !== input.roomId) return;
      for (const id of ids) {
        callerFlight.consumedDispatchIds.add(id);
      }
    };

    try {
      const until: readonly GroupWaitUntil[] =
        input.until && input.until.length > 0
          ? input.until
          : initial.targetMemberId !== undefined || initial.targetDispatchIds !== undefined
            ? ["idle", "blocked"]
            : ["message"];
      const timeoutMs = Math.min(
        GROUP_WAIT_MAX_TIMEOUT_MS,
        Math.max(1, input.timeoutMs ?? GROUP_WAIT_DEFAULT_TIMEOUT_MS),
      );
      const deadline = Date.now() + timeoutMs;

      const resolveTerminalDispatchWait = (
        room: GroupRoom | null,
        records: readonly GroupDispatchRecord[],
      ): GroupsWaitResult | null => {
        const baseLastSeq = room?.lastSeq ?? initial.afterSeq;
        const observedLastSeq = records.reduce(
          (max, rec) => (rec.reply !== undefined ? Math.max(max, rec.reply.seq) : max),
          baseLastSeq,
        );
        if (input.dispatchId !== undefined) {
          const rec = records[0];
          if (!rec) {
            return {
              roomId: room?.roomId ?? input.roomId,
              matched: false,
              timedOut: false,
              reason: "room_stopped",
              lastSeq: baseLastSeq,
              dispatchId: input.dispatchId,
            };
          }
          if (!isTerminalDispatchStatus(rec.status)) return null;
          markDispatchesConsumed([rec.dispatchId]);
          const targetMember = room?.members.find((m) => m.memberId === rec.targetMemberId);
          const memberSnap =
            room && targetMember && targetMember.status !== "removed"
              ? this.#toMemberStatusSnapshot(room, targetMember)
              : undefined;
          const reason =
            rec.status === "completed"
              ? "completed"
              : rec.status === "failed"
                ? "failed"
                : rec.status === "removed"
                  ? "member_removed"
                  : rec.status === "rebound"
                    ? "member_rebound"
                    : "room_stopped";
          return {
            roomId: room?.roomId ?? input.roomId,
            matched: rec.status === "completed",
            timedOut: false,
            reason,
            lastSeq: observedLastSeq,
            dispatchId: rec.dispatchId,
            ...(memberSnap ? { member: memberSnap } : {}),
            ...(rec.reply ? { latestMessage: rec.reply } : {}),
            completedDispatches: [rec],
          };
        }
        if (records.length === 0) {
          return {
            roomId: room?.roomId ?? input.roomId,
            matched: false,
            timedOut: false,
            reason: "room_stopped",
            lastSeq: baseLastSeq,
            completedDispatches: [],
          };
        }
        if (!records.every((rec) => isTerminalDispatchStatus(rec.status))) return null;
        markDispatchesConsumed(records.map((rec) => rec.dispatchId));
        const anyCompleted = records.some((rec) => rec.status === "completed");
        const latestReply = [...records].reverse().find((rec) => rec.reply !== undefined)?.reply;
        if (!anyCompleted) {
          const reason = records.some((rec) => rec.status === "failed")
            ? "failed"
            : records.some((rec) => rec.status === "removed")
              ? "member_removed"
              : records.some((rec) => rec.status === "rebound")
                ? "member_rebound"
                : "room_stopped";
          return {
            roomId: room?.roomId ?? input.roomId,
            matched: false,
            timedOut: false,
            reason,
            lastSeq: observedLastSeq,
            completedDispatches: [...records],
          };
        }
        return {
          roomId: room?.roomId ?? input.roomId,
          matched: true,
          timedOut: false,
          reason: "completed",
          lastSeq: observedLastSeq,
          ...(latestReply ? { latestMessage: latestReply } : {}),
          completedDispatches: [...records],
        };
      };

      const evaluate = async (): Promise<GroupsWaitResult | null> => {
        if (this.#closed) {
          return {
            roomId: input.roomId,
            matched: false,
            timedOut: true,
            reason: "timeout",
            lastSeq: initial.afterSeq,
            ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
          };
        }
        // Snapshot dispatch records before reading room state so any terminal record whose
        // reply was already persisted before `#dispatches.complete/update` is paired with a
        // room snapshot whose `lastSeq` reflects that save.
        const preReadRecords: GroupDispatchRecord[] | undefined =
          initial.targetDispatchIds !== undefined
            ? initial.targetDispatchIds
                .map((id) => this.#dispatches.get(input.roomId, id))
                .filter((rec): rec is GroupDispatchRecord => rec !== undefined)
            : undefined;
        const room = await this.options.store.getGroupRoom(input.roomId);
        if (!room) {
          return {
            roomId: input.roomId,
            matched: false,
            timedOut: false,
            reason: "room_deleted",
            lastSeq: initial.afterSeq,
            ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
          };
        }

        // Dispatch-targeted wait (single --dispatch <id> or batch --all).
        if (initial.targetDispatchIds !== undefined) {
          const trackedIds = initial.targetDispatchIds;
          if (trackedIds.length === 0) {
            return {
              roomId: room.roomId,
              matched: true,
              timedOut: false,
              reason: "completed",
              lastSeq: room.lastSeq,
              completedDispatches: [],
            };
          }
          const records = preReadRecords ?? [];
          const observedLastSeq = records.reduce(
            (max, rec) => (rec.reply !== undefined ? Math.max(max, rec.reply.seq) : max),
            room.lastSeq,
          );

          if (input.dispatchId !== undefined) {
            const terminal = resolveTerminalDispatchWait(room, records);
            if (terminal) return terminal;
            const rec = records[0]!;
            const targetMember = room.members.find((m) => m.memberId === rec.targetMemberId);
            const memberSnap =
              targetMember && targetMember.status !== "removed"
                ? this.#toMemberStatusSnapshot(room, targetMember)
                : undefined;
            if (
              until.includes("blocked") &&
              rec.status === "running" &&
              memberSnap?.runtimeState === "blocked"
            ) {
              return {
                roomId: room.roomId,
                matched: true,
                timedOut: false,
                reason: "blocked",
                lastSeq: observedLastSeq,
                dispatchId: rec.dispatchId,
                member: memberSnap,
                completedDispatches: [rec],
              };
            }
            return null;
          }

          // Batch --all wait: return immediately if any active target enters blocked state,
          // or once every tracked dispatch reaches a terminal status.
          if (until.includes("blocked")) {
            for (const rec of records) {
              if (rec.status !== "running") continue;
              const targetMember = room.members.find(
                (m) => m.memberId === rec.targetMemberId && m.status !== "removed",
              );
              if (!targetMember) continue;
              const snap = this.#toMemberStatusSnapshot(room, targetMember);
              if (snap.runtimeState === "blocked") {
                markDispatchesConsumed(
                  records
                    .filter((item) => isTerminalDispatchStatus(item.status))
                    .map((item) => item.dispatchId),
                );
                return {
                  roomId: room.roomId,
                  matched: true,
                  timedOut: false,
                  reason: "blocked",
                  lastSeq: observedLastSeq,
                  dispatchId: rec.dispatchId,
                  member: snap,
                  completedDispatches: records,
                };
              }
            }
          }
          return resolveTerminalDispatchWait(room, records);
        }

        if (this.#stopGeneration(input.roomId) !== initial.stopGeneration) {
          const currentMember = initial.targetMemberId
            ? room.members.find(
                (m) => m.memberId === initial.targetMemberId && m.status !== "removed",
              )
            : undefined;
          return {
            roomId: room.roomId,
            matched: false,
            timedOut: false,
            reason: "room_stopped",
            lastSeq: room.lastSeq,
            ...(currentMember ? { member: this.#toMemberStatusSnapshot(room, currentMember) } : {}),
          };
        }
        let memberSnapshot: GroupMemberStatusSnapshot | undefined;
        if (initial.targetMemberId !== undefined) {
          const member = room.members.find((m) => m.memberId === initial.targetMemberId);
          if (!member || member.status === "removed") {
            return {
              roomId: room.roomId,
              matched: false,
              timedOut: false,
              reason: "member_removed",
              lastSeq: room.lastSeq,
            };
          }
          if (
            initial.bindingGeneration !== undefined &&
            this.#memberBindingGeneration(room.roomId, member.memberId) !==
              initial.bindingGeneration
          ) {
            return {
              roomId: room.roomId,
              matched: false,
              timedOut: false,
              reason: "member_rebound",
              lastSeq: room.lastSeq,
              member: this.#toMemberStatusSnapshot(room, member),
            };
          }
          memberSnapshot = this.#toMemberStatusSnapshot(room, member);
        }

        if (until.includes("message") && room.lastSeq > initial.afterSeq) {
          const { messages } = await this.options.store.readGroupMessages(room.roomId, {
            fromSeq: initial.afterSeq + 1,
            toSeq: room.lastSeq,
          });
          const matching = [...messages]
            .reverse()
            .find(
              (msg) =>
                msg.senderType !== "system" &&
                (initial.targetMemberId === undefined ||
                  msg.senderMemberId === initial.targetMemberId),
            );
          if (matching) {
            return {
              roomId: room.roomId,
              matched: true,
              timedOut: false,
              reason: "message",
              lastSeq: room.lastSeq,
              ...(memberSnapshot ? { member: memberSnapshot } : {}),
              latestMessage: matching,
            };
          }
        }

        if (memberSnapshot) {
          if (until.includes("blocked") && memberSnapshot.runtimeState === "blocked") {
            return {
              roomId: room.roomId,
              matched: true,
              timedOut: false,
              reason: "blocked",
              lastSeq: room.lastSeq,
              member: memberSnapshot,
            };
          }
          if (until.includes("idle") && memberSnapshot.runtimeState === "idle") {
            let latestMessage: GroupMessage | undefined;
            if (room.lastSeq > initial.afterSeq) {
              const { messages } = await this.options.store.readGroupMessages(room.roomId, {
                fromSeq: initial.afterSeq + 1,
                toSeq: room.lastSeq,
              });
              latestMessage = [...messages]
                .reverse()
                .find((msg) => msg.senderMemberId === memberSnapshot.memberId);
            }
            return {
              roomId: room.roomId,
              matched: true,
              timedOut: false,
              reason: "idle",
              lastSeq: room.lastSeq,
              member: memberSnapshot,
              ...(latestMessage ? { latestMessage } : {}),
            };
          }
        } else {
          const nonRemoved = room.members.filter((m) => m.status !== "removed");
          if (until.includes("blocked")) {
            for (const member of nonRemoved) {
              const snap = this.#toMemberStatusSnapshot(room, member);
              if (snap.runtimeState === "blocked") {
                return {
                  roomId: room.roomId,
                  matched: true,
                  timedOut: false,
                  reason: "blocked",
                  lastSeq: room.lastSeq,
                  member: snap,
                };
              }
            }
          }
          if (
            until.includes("idle") &&
            nonRemoved.every((member) => this.#memberRuntimeState(room.roomId, member) === "idle")
          ) {
            let latestMessage: GroupMessage | undefined;
            if (room.lastSeq > initial.afterSeq) {
              const { messages } = await this.options.store.readGroupMessages(room.roomId, {
                fromSeq: initial.afterSeq + 1,
                toSeq: room.lastSeq,
              });
              latestMessage = [...messages].reverse().find((msg) => msg.senderType !== "system");
            }
            return {
              roomId: room.roomId,
              matched: true,
              timedOut: false,
              reason: "idle",
              lastSeq: room.lastSeq,
              ...(latestMessage ? { latestMessage } : {}),
            };
          }
        }
        return null;
      };

      const immediate = await evaluate();
      if (immediate) return { ...immediate, afterSeq: initial.afterSeq };

      return await new Promise<GroupsWaitResult>((resolve, reject) => {
        let finished = false;
        let checking = false;
        let recheck = false;

        const finish = (outcome: GroupsWaitResult) => {
          if (finished) return;
          finished = true;
          clearTimeout(timeoutTimer);
          clearInterval(pollTimer);
          unsubscribe();
          resolve({ ...outcome, afterSeq: initial.afterSeq });
        };
        const fail = (error: unknown) => {
          if (finished) return;
          finished = true;
          clearTimeout(timeoutTimer);
          clearInterval(pollTimer);
          unsubscribe();
          reject(error);
        };

        const runCheck = () => {
          if (finished) return;
          if (checking) {
            recheck = true;
            return;
          }
          checking = true;
          void evaluate()
            .then((result) => {
              checking = false;
              if (result) {
                finish(result);
                return;
              }
              if (Date.now() >= deadline) {
                void this.options.store
                  .getGroupRoom(input.roomId)
                  .then((room) => {
                    const trackedRecords = initial.targetDispatchIds
                      ?.map((id) => this.#dispatches.get(input.roomId, id))
                      .filter((rec): rec is GroupDispatchRecord => rec !== undefined);
                    if (initial.targetDispatchIds !== undefined) {
                      const terminal = resolveTerminalDispatchWait(room, trackedRecords ?? []);
                      if (terminal) {
                        finish(terminal);
                        return;
                      }
                    }
                    const member =
                      room && initial.targetMemberId
                        ? room.members.find(
                            (m) => m.memberId === initial.targetMemberId && m.status !== "removed",
                          )
                        : undefined;
                    if (trackedRecords && trackedRecords.length > 0) {
                      markDispatchesConsumed(
                        trackedRecords
                          .filter((rec) => isTerminalDispatchStatus(rec.status))
                          .map((rec) => rec.dispatchId),
                      );
                    }
                    const timeoutLastSeq = (trackedRecords ?? []).reduce(
                      (max, rec) => (rec.reply !== undefined ? Math.max(max, rec.reply.seq) : max),
                      room?.lastSeq ?? initial.afterSeq,
                    );
                    finish({
                      roomId: input.roomId,
                      matched: false,
                      timedOut: true,
                      reason: "timeout",
                      lastSeq: timeoutLastSeq,
                      ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
                      ...(room && member
                        ? { member: this.#toMemberStatusSnapshot(room, member) }
                        : {}),
                      ...(trackedRecords && trackedRecords.length > 0
                        ? { completedDispatches: trackedRecords }
                        : {}),
                    });
                  })
                  .catch(fail);
                return;
              }
              if (recheck) {
                recheck = false;
                runCheck();
              }
            })
            .catch(fail);
        };

        const unsubscribe = this.#subscribeWaiter(input.roomId, runCheck);
        const pollTimer = setInterval(runCheck, WAIT_FALLBACK_POLL_MS);
        pollTimer.unref?.();
        const timeoutTimer = setTimeout(runCheck, Math.max(1, deadline - Date.now()));
        timeoutTimer.unref?.();
        runCheck();
      });
    } finally {
      releaseWaiter();
      if (initial.targetDispatchIds) {
        this.#recoverUnconsumedRequesterCallbacks(
          input.roomId,
          initial.callerMemberId,
          initial.targetDispatchIds,
          deliveredConsumedIds,
        );
      }
    }
  }

  #recoverUnconsumedRequesterCallbacks(
    roomId: string,
    requesterMemberId: string | undefined,
    dispatchIds: readonly string[],
    consumedIds?: ReadonlySet<string>,
  ): void {
    if (!requesterMemberId || this.#closed || dispatchIds.length === 0) return;
    const unconsumedCallbacks: DeferredRequesterCallback[] = [];
    for (const id of dispatchIds) {
      if (consumedIds?.has(id)) continue;
      const key = dispatchCallbackKey(roomId, id);
      const pending = this.#deferredRequesterCallbacks.get(key);
      if (
        pending &&
        pending.requesterMemberId === requesterMemberId &&
        !this.#dispatches.hasActiveRequesterWaiter(roomId, id, requesterMemberId)
      ) {
        this.#deferredRequesterCallbacks.delete(key);
        unconsumedCallbacks.push(pending);
      }
    }
    if (unconsumedCallbacks.length > 0) {
      void this.#flushDeferredRequesterCallbacks(roomId, unconsumedCallbacks);
    }
  }

  dispatch(input: GroupsDispatchParams): Promise<GroupsDispatchResult> {
    return this.dispatchFromCli(input);
  }

  async dispatchFromCli(
    input: GroupsDispatchParams,
    callerThreadId?: string,
  ): Promise<GroupsDispatchResult> {
    if (input.wait === true && input.waitUntil?.includes("message")) {
      throw invalid("Dispatch wait supports only idle or blocked (not message)");
    }
    let releasePreWaiter: (() => void) | undefined;
    let preWaiterDispatchId: string | undefined;
    let preWaiterRequesterMemberId: string | undefined;
    try {
      const dispatched = await this.#lock(input.roomId, async () => {
        const room = await this.#room(input.roomId);
        const sender = this.#authorizeMember(room, callerThreadId, "write");
        const target = this.#resolveSelectorMember(room, input);
        if (target.status !== "active") {
          throw invalid(`Target member @${target.handle} is muted and cannot receive dispatches`);
        }
        if (sender && sender.memberId === target.memberId) {
          throw invalid("Cannot dispatch a task to yourself");
        }
        if (
          sender &&
          room.leaderMemberId !== undefined &&
          sender.memberId !== room.leaderMemberId &&
          target.memberId !== room.leaderMemberId
        ) {
          throw new DelegationControlError(
            "FORBIDDEN",
            "In leader mode, non-leader members may only dispatch back to the room leader",
          );
        }
        const isWorkbench = resolveGroupRoomMode(room) === "workbench";
        const internal = isWorkbench && sender !== undefined;
        const effectiveFreshContext =
          input.freshContext !== undefined ? input.freshContext : internal;
        const taskSummary = deriveTaskSummary(input.content, input.taskSummary);
        const senderFlight = sender ? this.#flights.get(sender.threadId) : undefined;
        const activeTurn = sender ? this.options.activeTurn(sender.threadId) : undefined;
        const matchingFlight =
          sender &&
          senderFlight &&
          senderFlight.wake.roomId === room.roomId &&
          senderFlight.wake.memberId === sender.memberId &&
          (senderFlight.turnId === undefined ||
            activeTurn === undefined ||
            activeTurn === senderFlight.turnId)
            ? senderFlight
            : undefined;
        const wake = matchingFlight?.wake;
        const hop = sender ? (wake?.hop ?? 0) : 0;
        const epoch = sender ? (wake?.epoch ?? room.humanEpoch) : room.humanEpoch + 1;
        const currentRelayGeneration = this.#relayGeneration(room.roomId);
        const relayGeneration = sender
          ? (wake?.relayGeneration ?? currentRelayGeneration)
          : currentRelayGeneration;
        const nextHop = sender ? hop + 1 : 0;
        const maxAgentHops = resolveGroupMaxAgentHops(room);
        const hopLimitHit = sender !== undefined && maxAgentHops > 0 && nextHop > maxAgentHops;
        const relayAllowed =
          !sender ||
          (room.allowAgentMentions &&
            !room.relayPaused &&
            this.#relayValid(room.roomId, relayGeneration));
        const canDispatch = relayAllowed && !hopLimitHit;
        if (
          canDispatch &&
          this.#dispatches.activeCount(room.roomId) >= GROUP_MAX_ACTIVE_DISPATCHES_PER_ROOM
        ) {
          throw invalid(
            `Room has reached the maximum of ${GROUP_MAX_ACTIVE_DISPATCHES_PER_ROOM} active dispatches`,
          );
        }
        const memberKey = roomMemberKey(room.roomId, target.memberId);
        const targetBusy =
          this.#flights.has(target.threadId) ||
          Boolean(this.options.activeTurn(target.threadId)) ||
          this.#dispatches.queuedCount(room.roomId, target.memberId) > 0 ||
          Boolean(this.#pending.get(target.threadId)?.has(memberKey));

        let resetApplied = false;
        let previousThreadId: HostThreadId | undefined;
        let pendingReset: PreparedMemberReset | undefined;
        if (canDispatch && !targetBusy && effectiveFreshContext) {
          pendingReset = await this.#prepareResetMemberLocked(room, target, {
            preserveDispatchQueue: true,
          });
          resetApplied = true;
          previousThreadId = pendingReset.previousThreadId;
        }
        if (canDispatch && !targetBusy) {
          if (taskSummary !== undefined) {
            target.currentTask = taskSummary;
            target.currentTaskAt = now();
          } else {
            delete target.currentTask;
            delete target.currentTaskAt;
          }
        }
        const tailMessage = (await this.options.store.readGroupMessages(room.roomId, { limit: 1 }))
          .messages[0];
        const nextSeq = Math.max(room.lastSeq, tailMessage?.seq ?? 0) + 1;
        const dispatchId = `D-${nextSeq}`;
        if (input.wait === true) {
          preWaiterDispatchId = dispatchId;
          preWaiterRequesterMemberId = sender?.memberId;
          releasePreWaiter = this.#dispatches.registerWaiter(
            room.roomId,
            dispatchId,
            sender?.memberId,
          );
        }
        const createdAt = now();
        let message: GroupMessage;
        let saved: GroupRoom;
        try {
          message = await this.#append(room, {
            senderType: sender ? "agent" : "user",
            ...(internal ? { channel: "internal" as const } : {}),
            kind: "dispatch",
            dispatchId,
            content: input.content,
            ...(input.attachments?.length ? { attachments: input.attachments } : {}),
            mentionedMemberIds: [target.memberId],
            targetMemberIds: [target.memberId],
            ...(effectiveFreshContext ? { freshContext: true } : {}),
            ...(taskSummary !== undefined ? { taskSummary } : {}),
            hopCount: hop,
            ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
            ...(sender
              ? {
                  senderMemberId: sender.memberId,
                  senderHandle: sender.handle,
                  senderName: sender.displayName,
                  senderThreadId: sender.threadId,
                  ...(activeTurn ? { sourceTurnId: activeTurn } : {}),
                }
              : {}),
          });
          if (!sender) {
            room.humanEpoch = epoch;
            room.relayPaused = false;
          }
          saved = await this.#save(room);
          pendingReset?.commitMemoryState();
        } catch (error) {
          if (pendingReset) {
            this.options.diagnose(
              new Error(
                `Dispatch persistence failed after creating reset Thread ${pendingReset.newThreadId}`,
                { cause: error },
              ),
            );
          }
          throw error;
        }
        const updatedMember = saved.members.find((m) => m.memberId === target.memberId) ?? target;
        const bindingGeneration = this.#memberBindingGeneration(saved.roomId, target.memberId);

        if (sender && matchingFlight && matchingFlight.wake.roomId === saved.roomId) {
          matchingFlight.cliAwakenedMemberIds.add(target.memberId);
          matchingFlight.cliDispatchedIds.add(dispatchId);
        }

        const directive: DispatchWakeDirective = {
          dispatchId,
          dispatchSeq: message.seq,
          ...(sender ? { requesterMemberId: sender.memberId } : {}),
          freshContext: targetBusy ? effectiveFreshContext : false,
          ...(taskSummary !== undefined ? { taskSummary } : {}),
          internal,
        };

        if (!canDispatch) {
          const reasonCode = hopLimitHit
            ? "hop_limit_hit"
            : room.relayPaused
              ? "relay_paused"
              : !room.allowAgentMentions
                ? "agent_mentions_disabled"
                : "relay_invalidated";
          this.#recordDecision(saved.roomId, {
            seq: message.seq,
            memberId: target.memberId,
            displayName: target.displayName,
            action: "suppressed",
            reasonCode,
          });
          this.#dispatches.record(saved.roomId, {
            dispatchId,
            dispatchSeq: message.seq,
            targetMemberId: target.memberId,
            targetHandle: target.handle,
            targetDisplayName: target.displayName,
            ...(sender ? { requesterMemberId: sender.memberId } : {}),
            status: "stopped",
            ...(effectiveFreshContext ? { freshContext: true } : {}),
            ...(taskSummary !== undefined ? { taskSummary } : {}),
            createdAt,
            completedAt: now(),
          });
          this.#notifyWaiters(saved.roomId);
          this.#scheduleQueuedDispatchPromotion(saved.roomId, target.memberId);
          return {
            room: saved,
            dispatchId,
            queued: false,
            message,
            member: updatedMember,
            resetApplied,
            previousThreadId,
            awakenedMemberIds: [] as string[],
            bindingGeneration,
          };
        }

        if (targetBusy) {
          const queuePosition = this.#dispatches.enqueue(saved.roomId, target.memberId, {
            dispatch: directive,
            ...(sender ? { senderMemberId: sender.memberId } : {}),
            epoch,
            hop: nextHop,
            relayGeneration,
          });
          this.#dispatches.record(saved.roomId, {
            dispatchId,
            dispatchSeq: message.seq,
            targetMemberId: target.memberId,
            targetHandle: target.handle,
            targetDisplayName: target.displayName,
            ...(sender ? { requesterMemberId: sender.memberId } : {}),
            status: "queued",
            ...(effectiveFreshContext ? { freshContext: true } : {}),
            ...(taskSummary !== undefined ? { taskSummary } : {}),
            createdAt,
          });
          this.#recordDecision(saved.roomId, {
            seq: message.seq,
            memberId: target.memberId,
            displayName: target.displayName,
            action: "queued",
            reasonCode: "dispatch_queued",
            detail: `Queued as #${queuePosition} behind active work`,
          });
          this.#notifyWaiters(saved.roomId);
          this.#scheduleQueuedDispatchPromotion(saved.roomId, target.memberId);
          return {
            room: saved,
            dispatchId,
            queued: true,
            queuePosition,
            message,
            member: updatedMember,
            resetApplied,
            previousThreadId,
            awakenedMemberIds: [target.memberId],
            bindingGeneration,
          };
        }

        this.#dispatches.record(saved.roomId, {
          dispatchId,
          dispatchSeq: message.seq,
          targetMemberId: target.memberId,
          targetHandle: target.handle,
          targetDisplayName: target.displayName,
          ...(sender ? { requesterMemberId: sender.memberId } : {}),
          status: "running",
          ...(effectiveFreshContext ? { freshContext: true } : {}),
          ...(taskSummary !== undefined ? { taskSummary } : {}),
          createdAt,
          startedAt: now(),
        });
        this.#recordDecision(saved.roomId, {
          seq: message.seq,
          memberId: target.memberId,
          displayName: target.displayName,
          action: "awakened",
          reasonCode: "dispatch",
        });
        this.#enqueue(updatedMember.threadId, {
          roomId: saved.roomId,
          memberId: updatedMember.memberId,
          ...(sender ? { senderMemberId: sender.memberId } : {}),
          epoch,
          hop: nextHop,
          relayGeneration,
          triggerSeq: message.seq,
          dispatch: directive,
        });
        return {
          room: saved,
          dispatchId,
          queued: false,
          message,
          member: updatedMember,
          resetApplied,
          previousThreadId,
          awakenedMemberIds: [updatedMember.memberId],
          bindingGeneration,
        };
      });

      let waitResult: GroupsWaitResult | undefined;
      if (input.wait === true) {
        waitResult = await this.waitFromCli(
          {
            roomId: input.roomId,
            dispatchId: dispatched.dispatchId,
            until: input.waitUntil ?? ["idle", "blocked"],
            afterSeq: dispatched.message.seq,
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          },
          callerThreadId,
          { waiterAlreadyRegistered: true },
        );
      }

      const reply = waitResult?.latestMessage;
      return {
        room: dispatched.room,
        dispatchId: dispatched.dispatchId,
        queued: dispatched.queued,
        ...(dispatched.queuePosition !== undefined
          ? { queuePosition: dispatched.queuePosition }
          : {}),
        message: dispatched.message,
        member: dispatched.member,
        resetApplied: dispatched.resetApplied,
        ...(dispatched.previousThreadId !== undefined
          ? { previousThreadId: dispatched.previousThreadId }
          : {}),
        awakenedMemberIds: dispatched.awakenedMemberIds,
        ...(reply !== undefined ? { reply } : {}),
        ...(waitResult !== undefined ? { waitResult } : {}),
      };
    } finally {
      releasePreWaiter?.();
      if (preWaiterDispatchId !== undefined) {
        this.#recoverUnconsumedRequesterCallbacks(input.roomId, preWaiterRequesterMemberId, [
          preWaiterDispatchId,
        ]);
      }
    }
  }

  post(input: GroupsPostMessageParams) {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (input.notice) return this.#publishNotice(room, input);
      let pendingReset: PreparedMemberReset | undefined;
      if (input.freshContext === true) {
        const parsed = parseGroupMentions({
          content: input.content,
          senderType: "user",
          members: room.members,
        });
        const mentionAll = input.mentionAll === true || parsed.mentionAll;
        if (mentionAll) {
          throw invalid("freshContext cannot be combined with mentionAll");
        }
        const active = room.members.filter((m) => m.status === "active");
        const namedIds = new Set([...parsed.memberIds, ...(input.targetMemberIds ?? [])]);
        let resolvedTargets: GroupMember[];
        if (namedIds.size > 0) {
          if ((input.targetMemberIds ?? []).some((id) => !active.some((m) => m.memberId === id))) {
            throw invalid("freshContext requires an active target member");
          }
          resolvedTargets = active.filter((m) => namedIds.has(m.memberId));
        } else if (!parsed.addressed && input.targetMemberIds === undefined) {
          resolvedTargets =
            room.unmentionedMemberId !== undefined
              ? active.filter((m) => m.memberId === room.unmentionedMemberId)
              : room.unmentionedPolicy === "all"
                ? active
                : room.unmentionedPolicy === "last_speaker"
                  ? active.filter((m) => m.memberId === room.lastSpeakerMemberId)
                  : [];
        } else {
          resolvedTargets = [];
        }
        if (resolvedTargets.length !== 1) {
          throw invalid("freshContext requires exactly one active target member");
        }
        pendingReset = await this.#prepareResetMemberLocked(room, resolvedTargets[0]!);
      }
      try {
        return await this.#publish(
          room,
          input,
          undefined,
          undefined,
          undefined,
          pendingReset ? { onSaved: pendingReset.commitMemoryState } : undefined,
        );
      } catch (error) {
        if (pendingReset) {
          this.options.diagnose(
            new Error(
              `Post persistence failed after creating reset Thread ${pendingReset.newThreadId}`,
              { cause: error },
            ),
          );
        }
        throw error;
      }
    });
  }

  postFromCli(input: GroupsPostMessageParams, handles: readonly string[], threadId?: string) {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (input.freshContext === true) {
        throw invalid(
          "group post does not support freshContext; use `codexhost group dispatch --fresh` instead",
        );
      }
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
    const isWorkbench = resolveGroupRoomMode(room) === "workbench";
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
    const pendingDecisions: Array<Omit<GroupRoutingDecision, "timestamp" | "seq">> = [];
    let targets = mentioned;
    if (sender && room.leaderMemberId !== undefined && sender.memberId !== room.leaderMemberId) {
      // In leader mode, non-leader members may only auto-wake the group leader (no peer-to-peer relays).
      for (const m of targets) {
        if (m.memberId !== room.leaderMemberId) {
          pendingDecisions.push({
            memberId: m.memberId,
            displayName: m.displayName,
            action: "suppressed",
            reasonCode: "leader_only_relay",
            detail: "Non-leader agent may only auto-wake the room leader",
          });
        }
      }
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
        for (const m of targets) {
          pendingDecisions.push({
            memberId: m.memberId,
            displayName: m.displayName,
            action: "suppressed",
            reasonCode: "no_reply_directive",
          });
        }
        targets = [];
      } else {
        const suppressed = publishOptions?.suppressMemberIds;
        const nextTargets: GroupMember[] = [];
        for (const m of targets) {
          if (suppressed?.has(m.memberId)) {
            pendingDecisions.push({
              memberId: m.memberId,
              displayName: m.displayName,
              action: "suppressed",
              reasonCode: "already_awakened_via_cli",
            });
            continue;
          }
          if (this.options.isBlocked?.(m.threadId)) {
            pendingDecisions.push({
              memberId: m.memberId,
              displayName: m.displayName,
              action: "suppressed",
              reasonCode: "member_blocked",
            });
            continue;
          }
          nextTargets.push(m);
        }
        targets = nextTargets;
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
    const explicitTargetIds = input.targetMemberIds?.length
      ? [...new Set(input.targetMemberIds)]
      : isWorkbench && !mentionAll && targets.length > 0
        ? targets.map((m) => m.memberId)
        : undefined;
    const resolvedKind =
      publishOptions?.messageKind ??
      (isWorkbench && !sender && (explicitTargetIds?.length ?? 0) > 0 ? "dispatch" : undefined);
    const resolvedTaskSummary =
      input.taskSummary ?? (resolvedKind === "dispatch" ? deriveTaskSummary(content) : undefined);
    if (isWorkbench && !sender && publishOptions?.messageKind !== "dispatch") {
      const taskSummary = resolvedTaskSummary;
      if (taskSummary && explicitTargetIds && explicitTargetIds.length > 0) {
        const stampedAt = now();
        for (const targetId of explicitTargetIds) {
          const targetMember = room.members.find(
            (m) => m.memberId === targetId && m.status === "active",
          );
          if (!targetMember) continue;
          const targetBusy =
            this.#flights.has(targetMember.threadId) ||
            Boolean(this.options.activeTurn(targetMember.threadId)) ||
            this.#pending
              .get(targetMember.threadId)
              ?.has(roomMemberKey(room.roomId, targetMember.memberId)) === true ||
            this.#dispatches.queuedCount(room.roomId, targetMember.memberId) > 0;
          if (!targetBusy) {
            targetMember.currentTask = taskSummary;
            targetMember.currentTaskAt = stampedAt;
          }
        }
      }
    }
    const triggerSeq =
      sender && sameFlightRoomAndMember && wake?.triggerSeq !== undefined
        ? wake.triggerSeq
        : undefined;
    const message = await this.#append(room, {
      senderType,
      content,
      ...(resolvedKind !== undefined ? { kind: resolvedKind } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      mentionedMemberIds: mentioned.map((m) => m.memberId),
      ...(explicitTargetIds && explicitTargetIds.length > 0
        ? { targetMemberIds: explicitTargetIds }
        : {}),
      ...(input.freshContext === true ? { freshContext: true } : {}),
      ...(resolvedTaskSummary !== undefined ? { taskSummary: resolvedTaskSummary } : {}),
      hopCount: hop,
      ...(mentionAll ? { mentionAll: true } : {}),
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
      ...(triggerSeq !== undefined ? { triggerSeq } : {}),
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
    publishOptions?.onAppended?.(message);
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
    for (const decision of pendingDecisions) {
      this.#recordDecision(room.roomId, { ...decision, seq: message.seq });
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
    publishOptions?.onSaved?.();
    if (breaker) {
      this.#interruptRelays(room.roomId);
    }
    if (!relayAllowed || breaker) {
      const reasonCode = breaker
        ? hopLimitHit
          ? "hop_limit_hit"
          : "budget_limit_hit"
        : !room.allowAgentMentions
          ? "agent_mentions_disabled"
          : room.relayPaused
            ? "relay_paused"
            : "relay_disallowed";
      for (const m of targets) {
        this.#recordDecision(room.roomId, {
          seq: message.seq,
          memberId: m.memberId,
          displayName: m.displayName,
          action: "suppressed",
          reasonCode,
        });
      }
      targets = [];
    }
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
        for (const m of targets) {
          this.#recordDecision(room.roomId, {
            seq: message.seq,
            memberId: m.memberId,
            displayName: m.displayName,
            action: "suppressed",
            reasonCode: "budget_limit_hit",
          });
        }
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
    const wakeReasonCode =
      resolvedKind === "dispatch"
        ? "dispatch"
        : sender
          ? "agent_mention"
          : mentionAll
            ? "mention_all"
            : named.size > 0
              ? "direct_mention"
              : "unmentioned_policy";
    for (const member of targets) {
      const alreadyPending = Boolean(
        this.#pending.get(member.threadId)?.has(roomMemberKey(room.roomId, member.memberId)),
      );
      this.#recordDecision(room.roomId, {
        seq: message.seq,
        memberId: member.memberId,
        displayName: member.displayName,
        action: alreadyPending ? "coalesced" : "awakened",
        reasonCode: wakeReasonCode,
      });
      this.#enqueue(member.threadId, {
        roomId: room.roomId,
        memberId: member.memberId,
        ...(sender ? { senderMemberId: sender.memberId } : {}),
        epoch,
        hop: sender ? hop + 1 : 0,
        relayGeneration,
        triggerSeq: message.seq,
      });
    }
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
        this.#dispatches.queuedCount(room.roomId, member.memberId) > 0
      ) {
        activities.push({ memberId: member.memberId, state: "queued" });
      }
    }
    return activities;
  }

  #clearPending(
    roomId: string,
    clear: (wake: Wake, threadId: string) => boolean,
    clearedDispatchStatus: "stopped" | "removed" | "rebound" | null = "stopped",
  ) {
    let settledDispatch = false;
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId === roomId && clear(wake, threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          if (
            clearedDispatchStatus !== null &&
            wake.dispatch !== undefined &&
            !this.#dispatches.isTerminal(roomId, wake.dispatch.dispatchId)
          ) {
            this.#dispatches.update(roomId, wake.dispatch.dispatchId, {
              status: clearedDispatchStatus,
              completedAt: now(),
            });
            settledDispatch = true;
          }
        }
      }
      if (!wakes.size) {
        this.#pending.delete(threadId);
        this.#clearRetry(threadId);
      }
    }
    if (settledDispatch) this.#notifyWaiters(roomId);
  }

  #requeueOrSettleDisplacedDispatch(displaced: Wake): void {
    const dispatch = displaced.dispatch;
    if (!dispatch) return;
    if (this.#dispatches.isTerminal(displaced.roomId, dispatch.dispatchId)) return;
    const stillValid =
      displaced.hop === 0 || this.#relayValid(displaced.roomId, displaced.relayGeneration);
    if (stillValid && !this.#closed && !this.#stoppingRooms.has(displaced.roomId)) {
      this.#dispatches.unshift(displaced.roomId, displaced.memberId, {
        dispatch,
        ...(displaced.senderMemberId !== undefined
          ? { senderMemberId: displaced.senderMemberId }
          : {}),
        epoch: displaced.epoch,
        hop: displaced.hop,
        relayGeneration: displaced.relayGeneration,
      });
      this.#dispatches.update(displaced.roomId, dispatch.dispatchId, {
        status: "queued",
      });
      this.#notifyWaiters(displaced.roomId);
      return;
    }
    this.#dispatches.update(displaced.roomId, dispatch.dispatchId, {
      status: "stopped",
      completedAt: now(),
    });
    this.#notifyWaiters(displaced.roomId);
  }

  #settleDroppedDispatch(
    wake: Wake,
    status: "stopped" | "failed" | "removed" | "rebound",
    error?: string,
  ): void {
    const dispatch = wake.dispatch;
    if (!dispatch) return;
    if (!this.#dispatches.isTerminal(wake.roomId, dispatch.dispatchId)) {
      this.#dispatches.update(wake.roomId, dispatch.dispatchId, {
        status,
        completedAt: now(),
        ...(error !== undefined ? { error } : {}),
      });
      this.#notifyWaiters(wake.roomId);
    }
    this.#scheduleQueuedDispatchPromotion(wake.roomId, wake.memberId);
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

  #mergeNonDispatchWake(existing: Wake, incoming: Wake): Wake {
    const preferIncoming = this.#preferWake(incoming, existing);
    const winner = preferIncoming ? incoming : existing;
    const mergedTriggerSeq =
      winner.triggerSeq === undefined
        ? undefined
        : existing.triggerSeq === undefined
          ? incoming.triggerSeq
          : incoming.triggerSeq === undefined
            ? existing.triggerSeq
            : Math.max(existing.triggerSeq, incoming.triggerSeq);
    const { dispatch: _omitDispatch, deferredFollowUp: _omitFollowUp, ...cleanWinner } = winner;
    return {
      ...cleanWinner,
      ...(mergedTriggerSeq !== undefined ? { triggerSeq: mergedTriggerSeq } : {}),
    };
  }

  #keepWake(threadId: string, wake: Wake) {
    if (this.#closed) return;
    const wakes = this.#pending.get(threadId) ?? new Map<string, Wake>();
    const key = wakeKey(wake);
    const old = wakes.get(key);
    if (!old) {
      wakes.set(key, wake);
    } else {
      const preferIncoming = this.#preferWake(wake, old);
      const winner = preferIncoming ? wake : old;
      const displaced = preferIncoming ? old : wake;
      if (
        displaced.dispatch !== undefined &&
        displaced.dispatch.dispatchId !== winner.dispatch?.dispatchId
      ) {
        this.#requeueOrSettleDisplacedDispatch(displaced);
      }
      if (winner.dispatch !== undefined) {
        let deferredFollowUp = winner.deferredFollowUp;
        if (displaced.dispatch === undefined) {
          deferredFollowUp = deferredFollowUp
            ? this.#mergeNonDispatchWake(deferredFollowUp, displaced)
            : this.#mergeNonDispatchWake(displaced, displaced);
        } else if (displaced.deferredFollowUp !== undefined) {
          deferredFollowUp = deferredFollowUp
            ? this.#mergeNonDispatchWake(deferredFollowUp, displaced.deferredFollowUp)
            : displaced.deferredFollowUp;
        }
        wakes.set(key, {
          ...winner,
          ...(deferredFollowUp !== undefined ? { deferredFollowUp } : {}),
        });
      } else {
        let merged = this.#mergeNonDispatchWake(old, wake);
        if (displaced.deferredFollowUp !== undefined) {
          merged = this.#mergeNonDispatchWake(merged, displaced.deferredFollowUp);
        }
        wakes.set(key, merged);
      }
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
    if (this.#closed) return;
    if (this.#handoffPausedThreads.has(threadId)) return;
    if (!this.#pending.has(threadId)) {
      this.#scheduleQueuedDispatchPromotionsForThread(threadId);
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
        else this.#scheduleQueuedDispatchPromotionsForThread(threadId);
      });
  }

  #scheduleQueuedDispatchPromotionsForThread(threadId: string): void {
    if (this.#closed || this.#flights.has(threadId) || this.options.activeTurn(threadId)) return;
    const roomIds = this.#memberRoomsByThread.get(threadId);
    if (!roomIds || roomIds.size === 0) return;
    for (const roomId of roomIds) {
      const records = this.#dispatches.list(roomId);
      for (const rec of records) {
        if (rec.status === "queued") {
          this.#scheduleQueuedDispatchPromotion(roomId, rec.targetMemberId);
        }
      }
    }
  }

  #clearPromotionRetry(roomId: string, memberId: string): void {
    const key = roomMemberKey(roomId, memberId);
    const timer = this.#promotionRetryTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#promotionRetryTimers.delete(key);
    }
    this.#promotionRetryCounts.delete(key);
  }

  #clearPromotionRetriesForRoom(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const [key, timer] of [...this.#promotionRetryTimers.entries()]) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.#promotionRetryTimers.delete(key);
    }
    for (const key of [...this.#promotionRetryCounts.keys()]) {
      if (key.startsWith(prefix)) this.#promotionRetryCounts.delete(key);
    }
  }

  #scheduleQueuedDispatchPromotion(roomId: string, memberId: string): void {
    if (this.#closed || this.#dispatches.queuedCount(roomId, memberId) === 0) return;
    const key = roomMemberKey(roomId, memberId);
    if (this.#promotingQueues.has(key)) return;
    const existingTimer = this.#promotionRetryTimers.get(key);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.#promotionRetryTimers.delete(key);
    }
    this.#promotingQueues.add(key);
    void this.#promoteNextQueuedDispatch(roomId, memberId)
      .catch(this.options.diagnose)
      .finally(() => {
        this.#promotingQueues.delete(key);
      });
  }

  async #promoteNextQueuedDispatch(roomId: string, memberId: string): Promise<void> {
    if (this.#closed) return;
    const key = roomMemberKey(roomId, memberId);
    await this.#lock(roomId, async () => {
      while (!this.#closed && !this.#stoppingRooms.has(roomId)) {
        const peeked = this.#dispatches.peek(roomId, memberId);
        if (!peeked) {
          this.#clearPromotionRetry(roomId, memberId);
          return;
        }
        let room: GroupRoom | null;
        try {
          room = await this.options.store.getGroupRoom(roomId);
        } catch (error) {
          this.options.diagnose(error);
          const attempt = (this.#promotionRetryCounts.get(key) ?? 0) + 1;
          const retryDelayMs = PROMOTION_RETRY_DELAYS_MS[attempt - 1];
          if (
            retryDelayMs !== undefined &&
            !this.#closed &&
            !this.#stoppingRooms.has(roomId) &&
            this.#dispatches.queuedCount(roomId, memberId) > 0
          ) {
            this.#promotionRetryCounts.set(key, attempt);
            const timer = setTimeout(() => {
              this.#promotionRetryTimers.delete(key);
              this.#scheduleQueuedDispatchPromotion(roomId, memberId);
            }, retryDelayMs);
            timer.unref?.();
            this.#promotionRetryTimers.set(key, timer);
            return;
          }
          this.#clearPromotionRetry(roomId, memberId);
          const detail = nonBlankErrorMessage(
            error,
            "Failed to read group room for queued dispatch",
          );
          for (
            let failedItem = this.#dispatches.dequeue(roomId, memberId);
            failedItem !== undefined;
            failedItem = this.#dispatches.dequeue(roomId, memberId)
          ) {
            this.#dispatches.update(roomId, failedItem.dispatch.dispatchId, {
              status: "failed",
              completedAt: now(),
              error: detail,
            });
          }
          this.#notifyWaiters(roomId);
          return;
        }
        this.#clearPromotionRetry(roomId, memberId);
        if (!room) {
          this.#dispatches.deleteRoom(roomId);
          this.#notifyWaiters(roomId);
          return;
        }
        const member = room.members.find((m) => m.memberId === memberId);
        if (!member || member.status !== "active") {
          this.#dispatches.markMemberTerminated(
            roomId,
            memberId,
            member?.status === "removed" || !member ? "removed" : "stopped",
            now(),
          );
          this.#notifyWaiters(roomId);
          return;
        }
        if (
          this.#flights.has(member.threadId) ||
          Boolean(this.options.activeTurn(member.threadId)) ||
          Boolean(this.#pending.get(member.threadId)?.has(roomMemberKey(roomId, memberId)))
        ) {
          return;
        }
        const next = this.#dispatches.dequeue(roomId, memberId);
        if (!next) return;
        const maxAgentHops = resolveGroupMaxAgentHops(room);
        const relayInvalid =
          next.hop > 0 &&
          (!this.#relayValid(roomId, next.relayGeneration) ||
            room.relayPaused ||
            !room.allowAgentMentions ||
            (maxAgentHops > 0 && next.hop > maxAgentHops) ||
            !this.#relayPermittedByLeader(room, {
              roomId,
              memberId,
              ...(next.senderMemberId !== undefined ? { senderMemberId: next.senderMemberId } : {}),
              epoch: next.epoch,
              hop: next.hop,
              relayGeneration: next.relayGeneration,
            }));
        if (relayInvalid) {
          this.#dispatches.update(roomId, next.dispatch.dispatchId, {
            status: "stopped",
            completedAt: now(),
          });
          this.#notifyWaiters(roomId);
          continue;
        }
        let pendingReset: PreparedMemberReset | undefined;
        try {
          if (next.dispatch.freshContext) {
            pendingReset = await this.#prepareResetMemberLocked(room, member, {
              preserveDispatchQueue: true,
            });
          }
          if (next.dispatch.taskSummary !== undefined) {
            member.currentTask = next.dispatch.taskSummary;
            member.currentTaskAt = now();
          } else {
            delete member.currentTask;
            delete member.currentTaskAt;
          }
          const saved = await this.#save(room);
          pendingReset?.commitMemoryState();
          const updatedMember = saved.members.find((m) => m.memberId === memberId) ?? member;
          this.#dispatches.update(roomId, next.dispatch.dispatchId, {
            status: "running",
            startedAt: now(),
          });
          this.#recordDecision(roomId, {
            seq: next.dispatch.dispatchSeq,
            memberId: updatedMember.memberId,
            displayName: updatedMember.displayName,
            action: "awakened",
            reasonCode: "dispatch_dequeued",
          });
          this.#enqueue(updatedMember.threadId, {
            roomId,
            memberId: updatedMember.memberId,
            ...(next.senderMemberId !== undefined ? { senderMemberId: next.senderMemberId } : {}),
            epoch: next.epoch,
            hop: next.hop,
            relayGeneration: next.relayGeneration,
            triggerSeq: next.dispatch.dispatchSeq,
            dispatch: { ...next.dispatch, freshContext: false },
          });
          this.#notifyWaiters(roomId);
          return;
        } catch (error) {
          if (pendingReset) {
            this.options.diagnose(
              new Error(
                `Queued dispatch persistence failed after creating reset Thread ${pendingReset.newThreadId}`,
                { cause: error },
              ),
            );
          }
          const detail = nonBlankErrorMessage(error, "Failed to start queued dispatch");
          this.#recordDecision(roomId, {
            seq: next.dispatch.dispatchSeq,
            memberId: member.memberId,
            displayName: member.displayName,
            action: "failed",
            reasonCode:
              error instanceof DelegationControlError ? error.code : "DISPATCH_PROMOTE_FAILED",
            detail,
          });
          this.options.diagnose(error);
          if (next.dispatch.internal) {
            try {
              const persistedRoom = await this.options.store.getGroupRoom(roomId);
              if (!persistedRoom) {
                this.#dispatches.update(roomId, next.dispatch.dispatchId, {
                  status: "failed",
                  completedAt: now(),
                  error: detail,
                });
                this.#notifyWaiters(roomId);
                return;
              }
              const persistedSender =
                persistedRoom.members.find((m) => m.memberId === memberId) ?? member;
              const displayName =
                persistedSender.displayName.trim() || persistedSender.handle || "Member";
              await this.#deliverInternalDispatchReportLocked({
                room: persistedRoom,
                sender: persistedSender,
                dispatch: next.dispatch,
                wakeContext: next,
                status: "failed",
                content: formatInternalDispatchTerminalReport("failed", displayName, detail),
                durationMs: 0,
                error: detail,
              });
            } catch (reportError) {
              this.options.diagnose(reportError);
              this.#dispatches.update(roomId, next.dispatch.dispatchId, {
                status: "failed",
                completedAt: now(),
                error: detail,
              });
              this.#notifyWaiters(roomId);
            }
          } else {
            this.#dispatches.update(roomId, next.dispatch.dispatchId, {
              status: "failed",
              completedAt: now(),
              error: detail,
            });
            this.#notifyWaiters(roomId);
          }
          continue;
        }
      }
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
      const next = wakes?.entries().next().value;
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
        deliveredSeq: number;
        followUpTaskSummary?: string | undefined;
      } | null;
      try {
        prepared = await this.#lock(wake.roomId, async () => {
          if (wakes.get(key) !== wake || this.#closed) return null;
          const target = await this.#eligible(threadId, wake);
          if (!target) {
            wakes.delete(key);
            this.#clearTransientRetryForWake(threadId, key);
            this.#settleDroppedDispatch(wake, "stopped");
            if (
              wake.deferredFollowUp !== undefined &&
              !this.#closed &&
              !this.#stoppingRooms.has(wake.roomId)
            ) {
              this.#keepWake(threadId, wake.deferredFollowUp);
            }
            return null;
          }
          const { room, member } = target;
          if (wake.hop > 0 && this.options.isBlocked?.(threadId)) {
            this.#recordDecision(wake.roomId, {
              ...(wake.triggerSeq !== undefined ? { seq: wake.triggerSeq } : {}),
              memberId: member.memberId,
              displayName: member.displayName,
              action: "skipped",
              reasonCode: "member_blocked_at_drain",
            });
            wakes.delete(key);
            this.#clearTransientRetryForWake(threadId, key);
            this.#settleDroppedDispatch(wake, "stopped");
            if (
              wake.deferredFollowUp !== undefined &&
              !this.#closed &&
              !this.#stoppingRooms.has(wake.roomId)
            ) {
              this.#keepWake(threadId, wake.deferredFollowUp);
            }
            return null;
          }
          if (
            !wake.dispatch &&
            wake.hop > 0 &&
            wake.triggerSeq !== undefined &&
            member.lastDeliveredSeq >= wake.triggerSeq
          ) {
            this.#recordDecision(wake.roomId, {
              seq: wake.triggerSeq,
              memberId: member.memberId,
              displayName: member.displayName,
              action: "skipped",
              reasonCode: "already_delivered",
            });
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
          const { messages } =
            wake.dispatch !== undefined
              ? await this.options.store.readGroupMessages(wake.roomId, {
                  fromSeq: wake.dispatch.dispatchSeq,
                  toSeq: wake.dispatch.dispatchSeq,
                })
              : await this.options.store.readGroupMessages(wake.roomId, {
                  fromSeq: member.lastDeliveredSeq + 1,
                });
          const isWorkbench = resolveGroupRoomMode(room) === "workbench";
          let latestSelfSeq = 0;
          let latestUnreadOtherSeq = 0;
          let followUpTaskSummary: string | undefined;
          if (!wake.dispatch) {
            for (const msg of messages) {
              if (msg.senderType === "system") continue;
              if (msg.kind === "dispatch" && Boolean(msg.dispatchId)) continue;
              if (
                msg.senderThreadId === member.threadId ||
                msg.senderMemberId === member.memberId
              ) {
                if (msg.seq > latestSelfSeq) latestSelfSeq = msg.seq;
              } else {
                if (isWorkbench && !isWorkbenchMessageDirectedToMember(msg, member.memberId)) {
                  continue;
                }
                if (msg.seq > latestUnreadOtherSeq) {
                  latestUnreadOtherSeq = msg.seq;
                }
                if (
                  isWorkbench &&
                  msg.senderType === "user" &&
                  msg.taskSummary !== undefined &&
                  msg.taskSummary.trim().length > 0
                ) {
                  followUpTaskSummary = msg.taskSummary;
                }
              }
            }
          }
          const supersededBySelfSeq =
            !wake.dispatch &&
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
                    m.memberId === wake.memberId &&
                    m.threadId === threadId &&
                    m.status !== "removed",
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
          const memberForPack =
            followUpTaskSummary !== undefined
              ? { ...activeMember, currentTask: followUpTaskSummary }
              : activeMember;
          const packed = packGroupContextWithImages(activeRoom, memberForPack, messages, {
            ...(memoryContent !== undefined
              ? { memory: { version: activeRoom.memoryVersion, content: memoryContent } }
              : {}),
            includeMemory,
            forceRules: compacted,
            activities: this.#roomActivities(activeRoom),
            ...(supersededBySelfSeq !== undefined ? { supersededBySelfSeq } : {}),
            ...(wake.dispatch !== undefined
              ? {
                  onlySeq: wake.dispatch.dispatchSeq,
                  dispatchId: wake.dispatch.dispatchId,
                }
              : {}),
          });
          const needsMetadataSync = compacted || activeMember.lastRosterVersion === 0;
          if (packed.unreadMessageCount === 0 && !needsMetadataSync) {
            this.#recordDecision(wake.roomId, {
              ...(wake.triggerSeq !== undefined ? { seq: wake.triggerSeq } : {}),
              memberId: activeMember.memberId,
              displayName: activeMember.displayName,
              action: "skipped",
              reasonCode: "no_unread_messages",
            });
            wakes.delete(key);
            this.#clearTransientRetryForWake(threadId, key);
            this.#settleDroppedDispatch(wake, "stopped");
            if (
              wake.deferredFollowUp !== undefined &&
              !this.#closed &&
              !this.#stoppingRooms.has(wake.roomId)
            ) {
              this.#keepWake(threadId, wake.deferredFollowUp);
            }
            return null;
          }
          const memoryDelivered = !memoryUnavailable && packed.memoryDelivered;
          const maxReadSeq = messages.reduce((max, msg) => Math.max(max, msg.seq), 0);
          return {
            room: activeRoom,
            member: activeMember,
            context: packed.context,
            imagePaths: packed.imagePaths,
            bindingGeneration,
            compactedToken,
            memoryDelivered,
            deliveredSeq: Math.max(activeRoom.lastSeq, maxReadSeq),
            ...(followUpTaskSummary !== undefined ? { followUpTaskSummary } : {}),
          };
        });
      } catch (error) {
        if (wakes.get(key) === wake) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          if (
            wake.deferredFollowUp !== undefined &&
            !this.#closed &&
            !this.#stoppingRooms.has(wake.roomId)
          ) {
            this.#keepWake(threadId, wake.deferredFollowUp);
            this.#nudged.add(threadId);
          }
        }
        this.#settleDroppedDispatch(
          wake,
          "failed",
          nonBlankErrorMessage(error, "Failed to prepare member turn"),
        );
        throw error;
      }
      if (!prepared) {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        continue;
      }
      if (wakes.get(key) !== wake || this.#closed) continue;
      if (this.#handoffPausedThreads.has(threadId)) return;
      // Claim only at the native send boundary. New posts can cancel or coalesce until then.
      let claimed = false;
      let droppedInClaim = false;
      let claimedStopGeneration = this.#stopGeneration(wake.roomId);
      let claimedCancelGeneration = this.#cancelGeneration(wake.roomId);
      let turnBeforeClaim: string | undefined;
      const { deferredFollowUp: wakeDeferredFollowUp, ...wakeWithoutDeferred } = wake;
      let resolveStartSettled!: () => void;
      const startSettled = new Promise<void>((resolve) => {
        resolveStartSettled = resolve;
      });
      const flight: Flight = {
        wake: { ...wakeWithoutDeferred },
        bindingGeneration: prepared.bindingGeneration,
        stopGeneration: claimedStopGeneration,
        previousDeliveredSeq: prepared.member.lastDeliveredSeq,
        startedAtMs: performance.now(),
        startSettled,
        early: new Map(),
        cliPostedContents: [],
        cliAwakenedMemberIds: new Set(),
        cliDispatchedIds: new Set(),
        consumedDispatchIds: new Set(),
        unawaitedReports: [],
      };
      this.#flights.set(threadId, flight);
      this.#flightStartedWallMs.set(threadId, Date.now());
      this.#notifyWaiters(wake.roomId);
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
          this.#clearTransientRetryForWake(threadId, key);
          if (wakeDeferredFollowUp !== undefined) {
            this.#keepWake(threadId, wakeDeferredFollowUp);
          }
          droppedInClaim = true;
          return false;
        }
        claimedStopGeneration = this.#stopGeneration(wake.roomId);
        claimedCancelGeneration = this.#cancelGeneration(wake.roomId);
        turnBeforeClaim = this.options.activeTurn(threadId) ?? undefined;
        flight.stopGeneration = claimedStopGeneration;
        if (wake.hop === 0) {
          flight.wake.relayGeneration = this.#relayGeneration(wake.roomId);
        }
        wakes.delete(key);
        if (wakeDeferredFollowUp !== undefined) {
          this.#keepWake(threadId, wakeDeferredFollowUp);
        }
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
        if (!turnId) {
          resolveStartSettled();
          if (droppedInClaim || claimed) {
            this.#settleDroppedDispatch(wake, "stopped");
          }
          continue;
        }
        this.#clearRetry(threadId, true);
        flight.turnId = turnId;
        resolveStartSettled();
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
            flight.interrupted ||
            this.#cancelGeneration(wake.roomId) !== claimedCancelGeneration ||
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
          if (prepared.deliveredSeq > room.lastSeq) {
            room.lastSeq = prepared.deliveredSeq;
          }
          if (wake.dispatch === undefined) {
            member.lastDeliveredSeq = Math.max(member.lastDeliveredSeq, prepared.deliveredSeq);
          }
          member.lastRosterVersion = prepared.room.rosterVersion;
          if (prepared.memoryDelivered) {
            member.lastMemoryVersion = prepared.room.memoryVersion;
          }
          if (prepared.followUpTaskSummary !== undefined) {
            member.currentTask = prepared.followUpTaskSummary;
            member.currentTaskAt = now();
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
        if (claimed && !flight.turnId) {
          const confirmedNotStarted =
            error instanceof GroupWakeSuperseded ||
            (error instanceof DelegationControlError &&
              (error.code === "THREAD_BUSY" ||
                error.details?.notStarted === true ||
                NON_RETRYABLE_START_ERROR_CODES.has(error.code)));
          if (!confirmedNotStarted) {
            const observed = this.options.activeTurn(threadId) ?? undefined;
            if (observed !== undefined && observed !== turnBeforeClaim) {
              flight.observedTurnId = observed;
            } else {
              flight.startOutcomeUnknown = true;
            }
          }
        }
        resolveStartSettled();
        if (
          !flight.turnId &&
          error instanceof DelegationControlError &&
          error.code === "THREAD_BUSY"
        ) {
          if (claimed)
            await this.#lock(wake.roomId, async () => {
              if (this.#stopGeneration(wake.roomId) !== claimedStopGeneration) {
                this.#settleDroppedDispatch(wake, "stopped");
                return;
              }
              const requeued =
                wake.hop === 0
                  ? { ...wakeWithoutDeferred, relayGeneration: this.#relayGeneration(wake.roomId) }
                  : wakeWithoutDeferred;
              const target = await this.#eligible(threadId, requeued);
              if (target) this.#keepWake(threadId, requeued);
              else this.#settleDroppedDispatch(wake, "stopped");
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
            if (
              wakeDeferredFollowUp !== undefined &&
              !this.#closed &&
              !this.#stoppingRooms.has(wake.roomId)
            ) {
              this.#keepWake(threadId, wakeDeferredFollowUp);
            }
          }
          if (this.#pending.get(threadId)?.size) {
            this.#nudged.add(threadId);
          }
          this.#settleDroppedDispatch(wake, "stopped");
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
          if (
            wakeDeferredFollowUp !== undefined &&
            !this.#closed &&
            !this.#stoppingRooms.has(wake.roomId)
          ) {
            this.#keepWake(threadId, wakeDeferredFollowUp);
          }
        }
        const reasonCode =
          error instanceof DelegationControlError ? error.code : "TURN_START_FAILED";
        const detail = nonBlankErrorMessage(error, "Failed to start member turn");
        this.#recordDecision(wake.roomId, {
          ...(wake.triggerSeq !== undefined ? { seq: wake.triggerSeq } : {}),
          memberId: prepared.member.memberId,
          displayName: prepared.member.displayName,
          action: "failed",
          reasonCode,
          detail,
        });
        if (wake.dispatch?.internal && !flight.turnId && !this.#closed) {
          await this.#deliverInternalDispatchTerminalOutcome({
            roomId: wake.roomId,
            memberId: wake.memberId,
            threadId,
            dispatch: wake.dispatch,
            flight,
            status: flight.interrupted ? "stopped" : "failed",
            durationMs: Math.max(0, Math.round(performance.now() - flight.startedAtMs)),
            ...(flight.interrupted ? {} : { error: detail }),
          });
        } else {
          if (wake.dispatch !== undefined) {
            this.#dispatches.update(wake.roomId, wake.dispatch.dispatchId, {
              status: "failed",
              completedAt: now(),
              error: detail,
            });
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
        }
      } finally {
        resolveStartSettled();
        if (!wakes.size && this.#pending.get(threadId) === wakes) {
          this.#pending.delete(threadId);
          this.#clearRetry(threadId, true);
        }
        if (!flight.turnId) {
          this.#flights.delete(threadId);
          this.#flightStartedWallMs.delete(threadId);
          this.#drainEarlyTurnNotifications(threadId, flight.early, undefined, priorStickyTarget);
          this.#notifyWaiters(wake.roomId);
          this.#scheduleQueuedDispatchPromotion(wake.roomId, wake.memberId);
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
      if (flight.wake.dispatch !== undefined) {
        this.#dispatches.update(flight.wake.roomId, flight.wake.dispatch.dispatchId, {
          status: "stopped",
          completedAt: now(),
        });
      }
      this.#flights.delete(threadId);
      this.#flightStartedWallMs.delete(threadId);
      this.#drainEarlyTurnNotifications(threadId, flight.early);
      this.#notifyWaiters(flight.wake.roomId);
      this.threadIdle(threadId);
      this.#scheduleQueuedDispatchPromotion(flight.wake.roomId, flight.wake.memberId);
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
    let notified = false;
    let published = false;
    let appendedMessage: GroupMessage | undefined;
    void this.#complete(
      threadId,
      turnId,
      flight,
      finalText,
      details,
      () => {
        notified = true;
      },
      (message) => {
        published = true;
        if (message !== undefined) appendedMessage = message;
      },
    )
      .catch(async (error: unknown) => {
        this.options.diagnose(error);
        const dispatch = flight.wake.dispatch;
        if (
          dispatch !== undefined &&
          !this.#dispatches.isTerminal(flight.wake.roomId, dispatch.dispatchId)
        ) {
          const durationMs = Math.max(0, Math.round(performance.now() - flight.startedAtMs));
          if (appendedMessage !== undefined) {
            this.#dispatches.complete(
              flight.wake.roomId,
              dispatch.dispatchId,
              now(),
              durationMs,
              appendedMessage,
            );
          } else {
            this.#dispatches.update(flight.wake.roomId, dispatch.dispatchId, {
              status: "failed",
              completedAt: now(),
              error: nonBlankErrorMessage(error, "Failed to record dispatch reply"),
            });
          }
          this.#notifyWaiters(flight.wake.roomId);
        }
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
        this.#flightStartedWallMs.delete(threadId);
        this.#notifyWaiters(flight.wake.roomId);
        const pendingReports = flight.unawaitedReports.filter(
          (entry) => !flight.consumedDispatchIds.has(entry.dispatchId),
        );
        if (
          pendingReports.length > 0 &&
          !this.#closed &&
          !this.#stoppingRooms.has(flight.wake.roomId) &&
          this.#relayValid(flight.wake.roomId, flight.wake.relayGeneration)
        ) {
          const latestSeq = Math.max(...pendingReports.map((entry) => entry.seq));
          this.#enqueue(threadId, {
            roomId: flight.wake.roomId,
            memberId: flight.wake.memberId,
            epoch: flight.wake.epoch,
            hop: flight.wake.hop + 1,
            relayGeneration: flight.wake.relayGeneration,
            triggerSeq: latestSeq,
          });
        } else {
          this.threadIdle(threadId);
        }
        this.#scheduleQueuedDispatchPromotion(flight.wake.roomId, flight.wake.memberId);
      });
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
        targetMemberIds: [member.memberId],
        hopCount: input.hopCount,
      });
      await this.#save(room);
      return true;
    });
  }

  async #deliverInternalDispatchReportLocked(input: {
    readonly room: GroupRoom;
    readonly sender: GroupMember;
    readonly dispatch: DispatchWakeDirective;
    readonly wakeContext: {
      readonly epoch: number;
      readonly hop: number;
      readonly relayGeneration: number;
    };
    readonly status: "completed" | "failed" | "stopped";
    readonly content: string;
    readonly durationMs: number;
    readonly turnId?: string | undefined;
    readonly error?: string | undefined;
    readonly markPublished?: ((message?: GroupMessage) => void) | undefined;
  }): Promise<void> {
    const {
      room,
      sender,
      dispatch,
      wakeContext,
      status,
      content,
      durationMs,
      turnId,
      error,
      markPublished,
    } = input;
    const roomId = room.roomId;
    if (this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) return;
    const requesterId = dispatch.requesterMemberId ?? room.leaderMemberId;
    const requester = requesterId
      ? room.members.find((m) => m.memberId === requesterId && m.status === "active")
      : undefined;
    const reportMessage = await this.#append(room, {
      senderType: "agent",
      channel: "internal",
      kind: "report",
      dispatchId: dispatch.dispatchId,
      replyToSeq: dispatch.dispatchSeq,
      content,
      mentionedMemberIds: requester ? [requester.memberId] : [],
      targetMemberIds: requester ? [requester.memberId] : [],
      hopCount: wakeContext.hop,
      senderMemberId: sender.memberId,
      senderHandle: sender.handle,
      senderName: sender.displayName,
      senderThreadId: sender.threadId,
      ...(turnId !== undefined ? { sourceTurnId: turnId } : {}),
      durationMs,
    });
    markPublished?.(reportMessage);
    // Persist the updated `room.lastSeq` before exposing the terminal dispatch record so
    // concurrent `waitFromCli` callers never observe `room.lastSeq < reportMessage.seq`.
    let saved = room;
    try {
      saved = await this.#save(room);
    } catch (saveError) {
      this.options.diagnose(saveError);
    }
    if (status === "completed") {
      this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs, reportMessage);
    } else {
      this.#dispatches.update(roomId, dispatch.dispatchId, {
        status,
        completedAt: now(),
        durationMs,
        reply: reportMessage,
        ...(error !== undefined ? { error } : {}),
      });
    }
    if (requester) {
      const requesterFlight = this.#flights.get(requester.threadId);
      if (
        requesterFlight &&
        requesterFlight.wake.roomId === roomId &&
        requesterFlight.cliDispatchedIds.has(dispatch.dispatchId)
      ) {
        if (
          !requesterFlight.unawaitedReports.some(
            (entry) => entry.dispatchId === dispatch.dispatchId,
          )
        ) {
          requesterFlight.unawaitedReports.push({
            dispatchId: dispatch.dispatchId,
            seq: reportMessage.seq,
          });
        }
      } else {
        const callbackCandidate: DeferredRequesterCallback = {
          roomId,
          dispatchId: dispatch.dispatchId,
          requesterMemberId: requester.memberId,
          requesterThreadId: requester.threadId,
          requesterDisplayName: requester.displayName,
          senderMemberId: sender.memberId,
          epoch: wakeContext.epoch,
          hop: wakeContext.hop + 1,
          relayGeneration: wakeContext.relayGeneration,
          triggerSeq: reportMessage.seq,
        };
        if (
          this.#dispatches.hasActiveRequesterWaiter(roomId, dispatch.dispatchId, requester.memberId)
        ) {
          this.#deferredRequesterCallbacks.set(
            dispatchCallbackKey(roomId, dispatch.dispatchId),
            callbackCandidate,
          );
        } else {
          this.#scheduleRequesterReportCallback(saved, callbackCandidate);
        }
      }
    }
    this.#notifyWaiters(roomId);
  }

  #scheduleRequesterReportCallback(room: GroupRoom, callback: DeferredRequesterCallback): void {
    if (
      this.#closed ||
      room.relayPaused ||
      !room.allowAgentMentions ||
      !this.#relayValid(callback.roomId, callback.relayGeneration) ||
      this.options.isBlocked?.(callback.requesterThreadId)
    ) {
      return;
    }
    this.#recordDecision(callback.roomId, {
      seq: callback.triggerSeq,
      memberId: callback.requesterMemberId,
      displayName: callback.requesterDisplayName,
      action: "awakened",
      reasonCode: "dispatch_report_callback",
    });
    this.#enqueue(callback.requesterThreadId, {
      roomId: callback.roomId,
      memberId: callback.requesterMemberId,
      senderMemberId: callback.senderMemberId,
      epoch: callback.epoch,
      hop: callback.hop,
      relayGeneration: callback.relayGeneration,
      triggerSeq: callback.triggerSeq,
    });
  }

  async #flushDeferredRequesterCallbacks(
    roomId: string,
    callbacks: readonly DeferredRequesterCallback[],
  ): Promise<void> {
    if (this.#closed || callbacks.length === 0) return;
    let room: GroupRoom | null = null;
    let readFailed = false;
    try {
      room = await this.options.store.getGroupRoom(roomId);
    } catch (error) {
      readFailed = true;
      this.options.diagnose(error);
    }
    if (!readFailed && !room) return;
    for (const callback of callbacks) {
      if (this.#closed) return;
      if (room) {
        const requester = room.members.find(
          (m) => m.memberId === callback.requesterMemberId && m.status === "active",
        );
        if (!requester) continue;
        this.#scheduleRequesterReportCallback(room, {
          ...callback,
          requesterThreadId: requester.threadId,
          requesterDisplayName: requester.displayName,
        });
      } else if (
        !this.#stoppingRooms.has(roomId) &&
        this.#relayValid(roomId, callback.relayGeneration) &&
        !this.options.isBlocked?.(callback.requesterThreadId)
      ) {
        this.#recordDecision(callback.roomId, {
          seq: callback.triggerSeq,
          memberId: callback.requesterMemberId,
          displayName: callback.requesterDisplayName,
          action: "awakened",
          reasonCode: "dispatch_report_callback",
        });
        this.#enqueue(callback.requesterThreadId, {
          roomId: callback.roomId,
          memberId: callback.requesterMemberId,
          senderMemberId: callback.senderMemberId,
          epoch: callback.epoch,
          hop: callback.hop,
          relayGeneration: callback.relayGeneration,
          triggerSeq: callback.triggerSeq,
        });
      }
    }
  }

  async #deliverInternalDispatchTerminalOutcome(input: {
    readonly roomId: string;
    readonly memberId: string;
    readonly threadId: string;
    readonly dispatch: DispatchWakeDirective;
    readonly flight: Flight;
    readonly status: "failed" | "stopped";
    readonly durationMs: number;
    readonly turnId?: string | undefined;
    readonly error?: string | undefined;
    readonly markPublished?: ((message?: GroupMessage) => void) | undefined;
  }): Promise<void> {
    const {
      roomId,
      memberId,
      threadId,
      dispatch,
      flight,
      status,
      durationMs,
      turnId,
      error,
      markPublished,
    } = input;
    if (this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) return;
    const fallbackUpdate = () => {
      if (!this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) {
        this.#dispatches.update(roomId, dispatch.dispatchId, {
          status,
          completedAt: now(),
          durationMs,
          ...(error !== undefined ? { error } : {}),
        });
        this.#notifyWaiters(roomId);
      }
    };
    if (
      this.#closed ||
      this.#stoppingRooms.has(roomId) ||
      this.#stopGeneration(roomId) !== flight.stopGeneration ||
      this.#memberBindingGeneration(roomId, memberId) !== flight.bindingGeneration
    ) {
      fallbackUpdate();
      return;
    }
    try {
      await this.#lock(roomId, async () => {
        if (this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) return;
        if (
          this.#closed ||
          this.#stoppingRooms.has(roomId) ||
          this.#stopGeneration(roomId) !== flight.stopGeneration ||
          this.#memberBindingGeneration(roomId, memberId) !== flight.bindingGeneration
        ) {
          fallbackUpdate();
          return;
        }
        const room = await this.options.store.getGroupRoom(roomId);
        const sender = room?.members.find(
          (m) => m.memberId === memberId && m.threadId === threadId && m.status !== "removed",
        );
        if (!room || !sender) {
          fallbackUpdate();
          return;
        }
        const displayName = sender.displayName.trim() || sender.handle || "Member";
        await this.#deliverInternalDispatchReportLocked({
          room,
          sender,
          dispatch,
          wakeContext: flight.wake,
          status,
          content: formatInternalDispatchTerminalReport(status, displayName, error),
          durationMs,
          turnId,
          error,
          markPublished,
        });
      });
    } catch (err) {
      this.options.diagnose(err);
      fallbackUpdate();
    }
  }

  async #complete(
    threadId: string,
    turnId: string,
    flight: Flight,
    finalText: FinalText,
    details: GroupTurnCompletionDetails | undefined,
    markNotified: () => void,
    markPublished: (message?: GroupMessage) => void,
  ) {
    const { roomId, memberId, hop, dispatch } = flight.wake;
    const durationMs = Math.max(0, Math.round(performance.now() - flight.startedAtMs));
    const emit = (silent: boolean, failed = false) => {
      if (this.#closed) return;
      markNotified();
      this.#recordTurnNotification(threadId, turnId, roomId, silent, failed);
    };
    if (details?.status === "failed") {
      if (dispatch?.internal) {
        await this.#deliverInternalDispatchTerminalOutcome({
          roomId,
          memberId,
          threadId,
          dispatch,
          flight,
          status: flight.interrupted ? "stopped" : "failed",
          durationMs,
          turnId,
          ...(flight.interrupted
            ? {}
            : details.errorMessage
              ? { error: details.errorMessage }
              : {}),
          markPublished,
        });
        emit(true, !flight.interrupted);
        return;
      }
      if (dispatch !== undefined && !this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) {
        this.#dispatches.update(roomId, dispatch.dispatchId, {
          status: "failed",
          completedAt: now(),
          ...(details.errorMessage ? { error: details.errorMessage } : {}),
        });
        this.#notifyWaiters(roomId);
      }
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
      if (dispatch?.internal) {
        await this.#deliverInternalDispatchTerminalOutcome({
          roomId,
          memberId,
          threadId,
          dispatch,
          flight,
          status: "stopped",
          durationMs,
          turnId,
          markPublished,
        });
        emit(true);
        return;
      }
      if (dispatch !== undefined && !this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) {
        this.#dispatches.update(roomId, dispatch.dispatchId, {
          status: "stopped",
          completedAt: now(),
        });
        this.#notifyWaiters(roomId);
      }
      emit(true);
      return;
    }
    const raw = await finalText();
    const primary = typeof raw === "string" ? raw : raw?.text;
    const commentaryFallback = typeof raw === "string" ? undefined : raw?.commentaryFallback;
    const trailingNoReply = typeof raw === "string" ? false : raw?.trailingNoReply === true;
    const hasPrimary = Boolean(primary?.trim());
    if (this.#closed) return;
    if (dispatch !== undefined && this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) {
      emit(true);
      return;
    }
    const posted = await this.#lock(roomId, async () => {
      this.#cliPostedWithoutTurn.delete(roomThreadKey(roomId, threadId));
      if (dispatch !== undefined && this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) {
        return false;
      }
      const hasCliPost = Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
      if (hasPrimary && (isGroupNoReply(primary!) || (hasCliPost && trailingNoReply))) {
        if (dispatch !== undefined) {
          this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs);
          this.#notifyWaiters(roomId);
        }
        return hasCliPost;
      }
      if (!hasPrimary && !commentaryFallback?.trim()) {
        if (dispatch !== undefined) {
          this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs);
          this.#notifyWaiters(roomId);
        }
        return hasCliPost;
      }
      if (this.#memberBindingGeneration(roomId, memberId) !== flight.bindingGeneration) {
        if (dispatch !== undefined) {
          this.#dispatches.update(roomId, dispatch.dispatchId, {
            status: "rebound",
            completedAt: now(),
          });
          this.#notifyWaiters(roomId);
        }
        return hasCliPost;
      }
      const room = await this.options.store.getGroupRoom(roomId);
      const sender = room?.members.find(
        (m) => m.memberId === memberId && m.threadId === threadId && m.status !== "removed",
      );
      if (!room || !sender) {
        if (dispatch !== undefined && !this.#dispatches.isTerminal(roomId, dispatch.dispatchId)) {
          this.#dispatches.update(roomId, dispatch.dispatchId, {
            status: !room ? "stopped" : "removed",
            completedAt: now(),
          });
          this.#notifyWaiters(roomId);
        }
        return hasCliPost;
      }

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
          if (dispatch !== undefined) {
            this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs);
            this.#notifyWaiters(roomId);
          }
          return hasCliPost;
        }
        if (isGroupNoReply(commentaryFallback) || hasGroupNoReplyDirective(commentaryFallback)) {
          if (dispatch !== undefined) {
            this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs);
            this.#notifyWaiters(roomId);
          }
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
        if (relayTargets.length === 0) {
          if (dispatch !== undefined) {
            this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs);
            this.#notifyWaiters(roomId);
          }
          return hasCliPost;
        }
        content = commentaryFallback;
      }

      // Internal workbench background dispatch: write a private report back to the Lead /
      // requester instead of polluting the public timeline or broadcasting to peers.
      if (dispatch !== undefined && dispatch.internal) {
        await this.#deliverInternalDispatchReportLocked({
          room,
          sender,
          dispatch,
          wakeContext: flight.wake,
          status: "completed",
          content,
          durationMs,
          turnId,
          markPublished,
        });
        return false;
      }
      if (
        hasCliPost &&
        flight.cliPostedContents.includes(
          normalizeComparableGroupText(content, room.members, sender.memberId),
        )
      ) {
        if (dispatch !== undefined) {
          this.#dispatches.complete(roomId, dispatch.dispatchId, now(), durationMs);
          this.#notifyWaiters(roomId);
        }
        return true;
      }
      const published = await this.#publish(room, { roomId, content }, sender, flight, turnId, {
        ...(flight.cliAwakenedMemberIds.size > 0
          ? { suppressMemberIds: flight.cliAwakenedMemberIds }
          : {}),
        onAppended: markPublished,
      });
      if (dispatch !== undefined) {
        this.#dispatches.complete(
          roomId,
          dispatch.dispatchId,
          now(),
          durationMs,
          published.message,
        );
        this.#notifyWaiters(roomId);
      }
      return true;
    });
    emit(!posted);
  }
}
