import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { MappingStore } from "@codexhost/mapping-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  encodeGroupMaxAgentHops,
  formatRoleModel,
  formerThreadIdsAfterRebind,
  groupMemberThreadKey,
  groupUtf8ByteLength,
  harnessIdSchema,
  hasGroupNoReplyDirective,
  isGroupMessageVisibleToMember,
  isGroupNoReply,
  maskGroupMentionCode,
  resolveGroupMaxAgentHops,
  resolveGroupMemoryMaxBytes,
  roleSlugSchema,
  splitGroupMentionSegments,
  type ClientInteraction,
  type GroupCliAddMemberParams,
  type GroupCliCreateParams,
  type GroupCliDeleteFailedThread,
  type GroupCliDeleteParams,
  type GroupCliDeleteResult,
  type GroupCliDeleteSkippedThread,
  type GroupCliListEntry,
  type GroupCliListMember,
  type GroupCliListResult,
  type GroupCliMemberInput,
  type GroupCliRebindMemberParams,
  type GroupCliRemoveMemberParams,
  type GroupCliRemoveMemberResult,
  type GroupCliResetMemberParams,
  type GroupCreateMemberInput,
  type GroupInteractionQuestionAnswer,
  type GroupMember,
  type GroupMemberInteractionEntry,
  type GroupMessage,
  type GroupPendingWake,
  type GroupResetEntry,
  type GroupRoom,
  type GroupSteerStatus,
  type GroupsAddMemberParams,
  type GroupsCancelWakeParams,
  type GroupsCancelWakeResult,
  type GroupsSteerWakeParams,
  type GroupsSteerWakeResult,
  type GroupsCompactMemberParams,
  type GroupsCompactMemberResult,
  type GroupsCreateMemberThreadParams,
  type GroupsCreateMemberThreadResult,
  type GroupsCreateParams,
  type GroupsGetParams,
  type GroupsInspectCwdParams,
  type GroupsInspectCwdResult,
  type GroupsInspectMemberConfigParams,
  type GroupsInspectMemberConfigResult,
  type GroupsInspectUsageParams,
  type GroupsInspectUsageResult,
  type GroupsListInteractionsParams,
  type GroupsListInteractionsResult,
  type GroupsOpenLocalFileParams,
  type GroupsOpenLocalFileResult,
  type GroupsPostMessageParams,
  type GroupsReadAttachmentImageParams,
  type GroupsReadAttachmentImageResult,
  type GroupsReadMemoryParams,
  type GroupsReadMemoryResult,
  type GroupsReadMessagesParams,
  type GroupsRebindMemberParams,
  type GroupsRebindMemberResult,
  type GroupsRecordInteractionAnswerParams,
  type GroupsRecordInteractionAnswerResult,
  type GroupsRemoveMemberParams,
  type GroupsResetMemberParams,
  type GroupsResetMemberResult,
  type GroupsResetMembersParams,
  type GroupsResetMembersResult,
  type GroupsRespondInteractionParams,
  type GroupsRespondInteractionResult,
  type GroupsStopParams,
  type GroupsStopResult,
  type GroupsUpdateMemberConfigParams,
  type GroupsUpdateMemberConfigResult,
  type GroupsUpdateMemberParams,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type GroupsUpdateParams,
  type GroupsUploadAttachmentParams,
  type GroupsUploadAttachmentResult,
  type HarnessId,
  type HostThreadId,
  type RemotePeerHostId,
  type ThreadHandoffExpectedGroupMember,
  type ThreadHandoffGroupRebindFailure,
  type ThreadHandoffReboundGroup,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { codexhostDataDirectory } from "./external-clients.js";
import type { TurnNotificationClassification } from "./client-channel-events.js";
import {
  canAutoInitGitDirectory,
  inspectGitWorkingTree,
  isLinkedGitWorktreeOf,
  startWithDelegationWorktree,
} from "./delegation-worktree.js";
import { resolvePathComparison, resolvePathComparisonKey } from "./delegation-worktree-paths.js";
import { packGroupContextWithImages, type GroupMemberActivity } from "./group-context-packer.js";
import { GroupRoomLocks } from "./group-room-locks.js";
import {
  GroupSteerReceipts,
  reserveGroupSteer,
  releaseGroupSteer,
  unconfirmedSteerNotice,
} from "./group-steer.js";
import { buildGroupQuestionAnswerWriteback } from "./group-interactions.js";
import { readGroupAttachmentImage, uploadGroupAttachment } from "./group-attachments.js";
import { openGroupLocalFile, type GroupLocalFileOpener } from "./group-local-files.js";
import {
  backfillFormerSeatThreads,
  FORMER_SEAT_HISTORY_VERSION,
} from "./group-former-seat-backfill.js";
import {
  inspectGroupMembersConfig,
  updateGroupMemberConfig,
  type GroupMemberConfigAccess,
  type InspectedGroupMemberThread,
} from "./group-member-config.js";
import {
  compactGroupMember,
  inspectGroupMembersUsage,
  type GroupMemberUsageAccess,
} from "./group-member-usage.js";
import { canonicalizeAgentGroupMentions, parseGroupMentions } from "./group-mention-parser.js";
import {
  deliveryWake,
  mergeWakes,
  nextWake,
  preferWake,
  retainWakes,
  wakeMessages,
  recordWakeDelivery,
  type Wake,
} from "./group-wakes.js";
import { INTERRUPT_STOP_TIMEOUT_MS } from "./delegation-interrupt-send.js";
import { GroupWakeSuperseded } from "./group-native-turns.js";
import type { GroupTurnFinalResult } from "./group-turn-text.js";
import {
  planGroupMember,
  validateGroupRoster,
  type GroupMemberThreads,
  type NewGroupThread,
} from "./group-room-members.js";
import {
  allocateProjectlessWorkspace,
  type ProjectlessWorkspace,
} from "./projectless-workspace.js";
import { roleSnapshot } from "./role-threads.js";

export type GroupRoomStore = Pick<
  MappingStore,
  | "listGroupRooms"
  | "listGroupRoomsStrict"
  | "listGroupRoomIds"
  | "getGroupRoom"
  | "getGroupRoomStrict"
  | "saveGroupRoom"
  | "deleteGroupRoom"
  | "appendGroupMessage"
  | "readGroupMessages"
  | "readFormerGroupSeatThreads"
  | "readGroupMemory"
  | "writeGroupMemory"
>;

export interface GroupMemberInteractionsAccess {
  epoch(): string;
  listForThread(
    threadId: HostThreadId,
  ): Promise<readonly ClientInteraction[]> | readonly ClientInteraction[];
  respondForThread(input: {
    readonly threadId: HostThreadId;
    readonly requestId: string | number;
    readonly epoch: string;
    readonly result: unknown;
  }): Promise<{ readonly resolved: boolean }>;
}

interface GroupRoomHostOptions extends GroupMemberThreads {
  store: GroupRoomStore;
  dataDir?: string | undefined;
  localFileOpener?: GroupLocalFileOpener | undefined;
  roomLocks?: Map<string, Promise<unknown>> | undefined;
  allocateDefaultCwd?: (prompt: string) => Promise<ProjectlessWorkspace>;
  startTurn(
    threadId: string,
    context: string,
    claimWake: () => boolean,
    imagePaths?: readonly string[],
    firstWake?: boolean,
  ): Promise<string | null>;
  interruptTurn?(member: GroupMember, turnId: string): Promise<unknown>;
  steerTurn?(
    member: GroupMember,
    turnId: string,
    context: string,
    imagePaths: readonly string[],
    beforeSend: () => void,
  ): Promise<boolean | "unconfirmed">;
  startRemoteTurn?(input: {
    hostId: RemotePeerHostId;
    threadId: HostThreadId;
    roomId: string;
    memberId: string;
    context: string;
    claimWake: () => boolean;
    imagePaths?: readonly string[] | undefined;
  }): Promise<string | null>;
  inspectRemoteCwd?(hostId: RemotePeerHostId, cwd: string): Promise<GroupsInspectCwdResult>;
  trackRemoteMember?(hostId: RemotePeerHostId, threadId: HostThreadId): void;
  untrackRemoteMember?(threadKey: string): void;
  cancelRemoteMonitor?(threadKey: string): void;
  cancelRemoteRoomMonitors?(roomId: string): void;
  activeTurn(threadKey: string): string | null | undefined;
  isBlocked?: (threadKey: string) => boolean;
  busyRetryDelaysMs?: readonly number[];
  transientRetryDelaysMs?: readonly number[];
  memberConfig?: GroupMemberConfigAccess | undefined;
  memberUsage?: GroupMemberUsageAccess | undefined;
  memberInteractions?: GroupMemberInteractionsAccess | undefined;
  /** Releases a local member's never-started draft Thread (no Native Session identity, no
   * Turns) when it leaves the roster; resolves false when the Thread must be kept. */
  discardUnstartedThread?(threadId: HostThreadId): Promise<boolean>;
  /** Local Harness IDs available on this Host (used to disambiguate CLI auto member targets). */
  knownHarnesses?(): readonly string[];
  /** Archives (or discards if unstarted) a local member Thread when dissolving a room via CLI. */
  archiveThread?(
    threadId: HostThreadId,
    harnessId: HarnessId,
  ): Promise<{
    archived: boolean;
    discarded?: boolean;
    alreadyArchived?: boolean;
    busy?: boolean;
    shared?: boolean;
  }>;
  /** Opens a local Thread's underlying Session to confirm a seat can run Turns on it before the
   * seat is rebound to that Thread, and rejects when it cannot. */
  verifyThreadSession?(threadId: HostThreadId): Promise<void>;
  changed(roomId: string): void;
  onTurnNotification?(event: {
    readonly threadId: string;
    readonly turnId: string;
    readonly roomId?: string;
    readonly silent: boolean;
    readonly failed?: boolean;
  }): void;
  diagnose(error: unknown): void;
  now?: () => number;
}
type FinalTextValue = string | GroupTurnFinalResult | undefined;
type FinalText = (groupSteers?: readonly string[]) => FinalTextValue | Promise<FinalTextValue>;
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
  startedWallMs: number;
  turnId?: string;
  interrupted?: boolean;
  /** Direct 1:1 steering detaches a Turn. Confirmed in-room inputs keep its replies in the room. */
  steered?: boolean;
  steering?: GroupSteerReceipts;
  pendingSteerTurnIds?: Set<string>;
  early: Map<string, EarlyTurnCompletion>;
  completing?: boolean;
  cliAppended?: boolean;
  cliPostedContents: string[];
  cliAwakenedMemberIds: Set<string>;
  isPrivate?: boolean;
}
interface StickyReplyTarget {
  readonly roomId: string;
  readonly memberId: string;
  readonly bindingGeneration: number;
  readonly stopGeneration: number;
  readonly turnId?: string | undefined;
  readonly isPrivate?: boolean | undefined;
}
interface PublishOptions {
  readonly viaCli?: boolean;
  readonly stickyReply?: boolean;
  readonly privateReply?: boolean;
  readonly creatorThreadId?: HostThreadId;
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
const NON_RETRYABLE_EXTERNAL_THREAD_ERROR_CODES = new Set([
  -32602, // Invalid request or parameters
  -32070, // External Harness is unavailable
  -32077, // Authentication, configuration, rate limit, quota, or CLI unavailable
  -32079, // External Native Session not found
  -32080, // External Fork Checkpoint not found
]);

function isRetryableStartTurnError(error: unknown, claimed: boolean): boolean {
  if (error instanceof DelegationControlError) {
    if (NON_RETRYABLE_START_ERROR_CODES.has(error.code)) return false;
    if (error.details?.peerOffline === true) return false;
    const externalThreadCode = error.details?.externalThreadCode;
    if (
      typeof externalThreadCode === "number" &&
      NON_RETRYABLE_EXTERNAL_THREAD_ERROR_CODES.has(externalThreadCode)
    )
      return false;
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

function replaceSeatThread(
  member: GroupMember,
  target: Pick<GroupMember, "threadId" | "harnessId">,
  options: { readonly createdByRoom?: boolean | undefined } = {},
): void {
  member.formerThreadIds = formerThreadIdsAfterRebind(member, target.threadId);
  member.threadId = target.threadId;
  member.harnessId = target.harnessId;
  // The reclaim marker follows the seat's current Thread: a Thread the room did not create
  // (handoff target, user draft) is never a release candidate on member removal.
  if (options.createdByRoom !== undefined) {
    if (options.createdByRoom) member.threadCreatedByRoom = true;
    else delete member.threadCreatedByRoom;
  }
  member.lastRosterVersion = 0;
  member.lastMemoryVersion = 0;
}

function formatMemberFailureNotice(displayName: string, rawReason: string | undefined): string {
  const reason = sanitizeGroupFailureReason(rawReason);
  return reason ? `${displayName} failed to reply: ${reason}` : `${displayName} failed to reply.`;
}
const memberThreadKey = (member: Pick<GroupMember, "hostId" | "threadId">) =>
  groupMemberThreadKey(member.hostId, member.threadId);
const roomMemberKey = (roomId: string, memberId: string) => `${roomId}:${memberId}`;
const roomThreadKey = (roomId: string, threadId: string) => `${roomId}\0${threadId}`;
const threadTurnKey = (threadId: string, turnId: string) => `${threadId}\0${turnId}`;
const roomThreadTurnKey = (roomId: string, threadId: string, turnId: string) =>
  `${roomId}\0${threadId}\0${turnId}`;
const relayBudgetKey = (roomId: string, relayGeneration: number, epoch: number) =>
  `${roomId}:${relayGeneration}:${epoch}`;
const wakeKey = (wake: Wake) =>
  roomMemberKey(wake.roomId, wake.memberId) + (wake.priority ? ":" + wake.triggerSeq : "");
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
  readonly #locks: GroupRoomLocks;
  readonly #backfillAbort = new AbortController();
  readonly #pending = new Map<string, Map<string, Wake>>();
  readonly #flights = new Map<string, Flight>();
  readonly #stickyReplies = new Map<string, StickyReplyTarget>();
  readonly #recentRemoteTurns = new Map<string, StickyReplyTarget>();
  readonly #recordedQuestionAnswers = new Set<string>();
  readonly #lastGroupWakeAtMs = new Map<string, number>();
  readonly #detachedStickyThreads = new Set<string>();
  readonly #directInputDetachedThreads = new Set<string>();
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
  readonly #pendingNotifyRooms = new Set<string>();
  readonly #threadBindingLocks = new Map<string, Promise<void>>();
  #pendingNotifyScheduled = false;
  #nextBindingGeneration = 0;
  #nextRoomIndexRevision = 0;
  #nextCompactionToken = 0;
  #compactionIndexLoaded = false;
  #compactionIndexPromise: Promise<void> | null = null;
  #pendingCompactionSync: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(private readonly options: GroupRoomHostOptions) {
    this.#locks = new GroupRoomLocks(options.roomLocks);
  }

  backfillFormerSeatThreads(): Promise<void> {
    return backfillFormerSeatThreads(
      this.options.store,
      (roomId, work) => this.#lock(roomId, work),
      this.#backfillAbort.signal,
      this.options.changed,
      this.options.diagnose,
    );
  }

  close(): void {
    this.#closed = true;
    this.#backfillAbort.abort();
    this.#clearAllRetries();
    this.#pending.clear();
    this.#flights.clear();
    this.#stickyReplies.clear();
    this.#recentRemoteTurns.clear();
    this.#recordedQuestionAnswers.clear();
    this.#lastGroupWakeAtMs.clear();
    this.#detachedStickyThreads.clear();
    this.#directInputDetachedThreads.clear();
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
    this.#roomCurrentEpochs.clear();
    this.#relayBudgets.clear();
    this.#memberBindingGenerations.clear();
    this.#roomIndexRevisions.clear();
    this.#compactedRoomThreads.clear();
    this.#unresolvedCompactions.clear();
    this.#roomMemberThreads.clear();
    this.#memberRoomsByThread.clear();
    this.#settledTurnNotifications.clear();
    this.#pendingNotifyRooms.clear();
    this.#pendingNotifyScheduled = false;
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

  #nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }

  #recordGroupWakeAtMs(threadId: string, timestampMs: number): void {
    this.#lastGroupWakeAtMs.delete(threadId);
    this.#lastGroupWakeAtMs.set(threadId, timestampMs);
    while (this.#lastGroupWakeAtMs.size > MAX_STICKY_REPLIES) {
      const oldest = this.#lastGroupWakeAtMs.keys().next().value;
      if (oldest === undefined) break;
      this.#lastGroupWakeAtMs.delete(oldest);
    }
  }

  #bindStickyReply(threadId: string, target: StickyReplyTarget): void {
    if (this.#closed) return;
    this.#recordGroupWakeAtMs(threadId, this.#nowMs());
    this.#detachedStickyThreads.delete(threadId);
    this.#directInputDetachedThreads.delete(threadId);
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

  #detachStickyState(threadId: string): void {
    this.#stickyReplies.delete(threadId);
    this.#recentRemoteTurns.delete(threadId);
    this.#clearCliPostedWithoutTurnForThread(threadId);
    this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
    this.#recordBoundedSet(this.#directInputDetachedThreads, threadId, MAX_DETACHED_STICKY_THREADS);
  }

  /** Detach a Thread from sticky group auto-reply (e.g. when a direct 1:1 turn starts). */
  clearStickyReply(
    threadId: string,
    options?: {
      readonly issuedAtMs?: number;
      readonly steerActiveTurn?: boolean;
      readonly turnId?: string;
    },
  ): void {
    if (this.#closed) return;
    const flight = this.#flights.get(threadId);
    const matchesActiveSteerTurn =
      options?.steerActiveTurn === true &&
      options.turnId !== undefined &&
      flight?.turnId === options.turnId;
    if (options?.issuedAtMs !== undefined && !matchesActiveSteerTurn) {
      const lastWakeAtMs = this.#lastGroupWakeAtMs.get(threadId);
      if (lastWakeAtMs !== undefined && lastWakeAtMs > options.issuedAtMs) {
        if (
          options.steerActiveTurn &&
          options.turnId !== undefined &&
          flight &&
          flight.turnId === undefined
        ) {
          (flight.pendingSteerTurnIds ??= new Set()).add(options.turnId);
        }
        return;
      }
    }
    this.#detachStickyState(threadId);
    if (options?.steerActiveTurn && flight) {
      if (flight.turnId !== undefined) {
        if (options.turnId === undefined || flight.turnId === options.turnId) {
          flight.steered = true;
        }
      } else if (options.turnId !== undefined) {
        (flight.pendingSteerTurnIds ??= new Set()).add(options.turnId);
      } else if (options.issuedAtMs === undefined || options.issuedAtMs >= flight.startedWallMs) {
        flight.steered = true;
      }
    }
  }

  /** Clean up in-memory sticky tracking when an underlying Thread is deleted. */
  forgetThread(threadId: string): void {
    if (this.#closed) return;
    this.#stickyReplies.delete(threadId);
    this.#recentRemoteTurns.delete(threadId);
    this.#lastGroupWakeAtMs.delete(threadId);
    this.#clearCliPostedWithoutTurnForThread(threadId);
    this.#directInputDetachedThreads.delete(threadId);
    if (this.#memberRoomsByThread.has(threadId)) {
      this.#recordBoundedSet(this.#detachedStickyThreads, threadId, MAX_DETACHED_STICKY_THREADS);
    } else {
      this.#detachedStickyThreads.delete(threadId);
    }
  }

  #invalidateStickyForRoomMember(roomId: string, memberId: string, threadId: string): void {
    this.#cliPostedWithoutTurn.delete(roomThreadKey(roomId, threadId));
    const existing = this.#stickyReplies.get(threadId);
    const existingRemote = this.#recentRemoteTurns.get(threadId);
    if (
      existingRemote &&
      existingRemote.roomId === roomId &&
      existingRemote.memberId === memberId
    ) {
      this.#recentRemoteTurns.delete(threadId);
    }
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
        if (member.status !== "removed") threadIds.add(memberThreadKey(member));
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
        nextThreads.add(memberThreadKey(member));
        if (member.hostId !== undefined) {
          this.options.trackRemoteMember?.(member.hostId, member.threadId);
        }
      }
    }
    if (prevThreads) {
      for (const oldThreadId of prevThreads) {
        if (nextThreads.has(oldThreadId)) continue;
        const rooms = this.#memberRoomsByThread.get(oldThreadId);
        if (rooms) {
          rooms.delete(room.roomId);
          if (rooms.size === 0) {
            this.#memberRoomsByThread.delete(oldThreadId);
            if (oldThreadId.includes("\0")) {
              this.options.untrackRemoteMember?.(oldThreadId);
            }
          }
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
          if (rooms.size === 0) {
            this.#memberRoomsByThread.delete(threadId);
            if (threadId.includes("\0")) {
              this.options.untrackRemoteMember?.(threadId);
            }
          }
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
    this.#restrictPending(roomId, (wake) => wake.hop === 0, next);
    return next;
  }

  #restrictPending(roomId: string, keep: (wake: Wake) => boolean, generation?: number) {
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId !== roomId) continue;
        const retained = retainWakes(wake, keep, generation);
        if (retained === wake) continue;
        if (retained) wakes.set(key, retained);
        else {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
        }
        this.#schedulePendingChanged(roomId);
      }
      if (!wakes.size) {
        this.#pending.delete(threadId);
        this.#clearRetry(threadId);
      }
    }
  }

  #relayValid(roomId: string, relayGeneration: number): boolean {
    return relayGeneration === this.#relayGeneration(roomId);
  }

  #lock<T>(roomId: string, work: () => Promise<T>): Promise<T> {
    return this.#locks.run(roomId, "normal", work);
  }

  async #room(roomId: string): Promise<GroupRoom> {
    const room = await this.options.store.getGroupRoom(roomId);
    if (!room) throw invalid(`Group Room not found: ${roomId}`);
    this.#syncRoomMembershipIndex(room);
    return room;
  }

  #schedulePendingChanged(roomId: string): void {
    if (this.#closed) return;
    this.#pendingNotifyRooms.add(roomId);
    if (this.#pendingNotifyScheduled) return;
    this.#pendingNotifyScheduled = true;
    queueMicrotask(() => {
      this.#pendingNotifyScheduled = false;
      if (this.#closed) {
        this.#pendingNotifyRooms.clear();
        return;
      }
      const roomIds = [...this.#pendingNotifyRooms];
      this.#pendingNotifyRooms.clear();
      for (const id of roomIds) {
        this.options.changed(id);
      }
    });
  }

  #isThreadDeferred(threadId: string): boolean {
    return (
      this.#flights.has(threadId) ||
      Boolean(this.options.activeTurn(threadId)) ||
      this.#handoffPausedThreads.has(threadId) ||
      this.#retryTimers.has(threadId) ||
      Boolean(this.options.isBlocked?.(threadId))
    );
  }

  #pendingWakesForRoom(room: GroupRoom): GroupPendingWake[] {
    const byMember = new Map<string, GroupPendingWake>();
    for (const [threadId, threadWakes] of this.#pending) {
      if (!this.#isThreadDeferred(threadId)) continue;
      for (const wake of threadWakes.values()) {
        if (wake.roomId !== room.roomId) continue;
        byMember.set(wake.memberId, {
          memberId: wake.memberId,
          hop: wake.hop,
          ...(wake.triggerSeq !== undefined ? { triggerSeq: wake.triggerSeq } : {}),
        });
      }
    }
    return room.members.flatMap(({ memberId }) => byMember.get(memberId) ?? []);
  }

  #steerableFlight(roomId: string, member: GroupMember) {
    const key = memberThreadKey(member);
    const flight = this.#flights.get(key);
    if (
      !this.options.steerTurn ||
      this.#closed ||
      member.status !== "active" ||
      !flight?.turnId ||
      flight.wake.roomId !== roomId ||
      flight.wake.memberId !== member.memberId ||
      flight.completing ||
      flight.steered ||
      flight.interrupted ||
      this.#stoppingRooms.has(roomId) ||
      flight.stopGeneration !== this.#stopGeneration(roomId) ||
      flight.bindingGeneration !== this.#memberBindingGeneration(roomId, member.memberId) ||
      this.#handoffPausedThreads.has(key) ||
      this.options.isBlocked?.(key) ||
      this.options.activeTurn(key) !== flight.turnId
    )
      return undefined;
    return flight;
  }

  #withRuntimeState(room: GroupRoom): GroupRoom {
    const pendingWakes = this.#pendingWakesForRoom(room);
    const steerTargets = room.members.flatMap((member) => {
      const expectedTurnId =
        member.status === "active" && this.options.activeTurn(memberThreadKey(member));
      if (!expectedTurnId) return [];
      const target = { memberId: member.memberId, expectedTurnId };
      const flight = this.#steerableFlight(room.roomId, member);
      return [flight?.isPrivate ? { ...target, private: true } : target];
    });
    const { pendingWakes: _pending, steerTargets: _targets, ...clean } = room;
    return {
      ...clean,
      ...(pendingWakes.length ? { pendingWakes } : {}),
      ...(steerTargets.length ? { steerTargets } : {}),
    };
  }

  async #save(room: GroupRoom): Promise<GroupRoom> {
    room.updatedAt = now();
    const cleanMembers = room.members.some((member) => member.remote !== undefined)
      ? room.members.map((member) => {
          if (member.remote === undefined) return member;
          const { remote: _omittedRemote, ...cleanMember } = member;
          return cleanMember;
        })
      : room.members;
    const { pendingWakes: _omitted, steerTargets: _targets, ...cleanRoom } = room;
    const toPersist: GroupRoom =
      cleanMembers === room.members ? cleanRoom : { ...cleanRoom, members: cleanMembers };
    const saved = await this.options.store.saveGroupRoom(toPersist);
    this.#roomIndexRevisions.set(saved.roomId, ++this.#nextRoomIndexRevision);
    this.#syncRoomMembershipIndex(saved);
    this.#pendingNotifyRooms.delete(room.roomId);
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
    return { rooms: rooms.map((room) => this.#withRuntimeState(room)) };
  }

  async listForThread(threadId?: string, callerThreadId?: string): Promise<GroupCliListResult> {
    const rooms = await this.options.store.listGroupRooms();
    const entries: GroupCliListEntry[] = [];
    for (const room of rooms) {
      const boundMembers = room.members.filter((m) => m.status !== "removed");
      const isCallerCreator =
        callerThreadId !== undefined && room.createdByThreadId === callerThreadId;
      if (
        callerThreadId &&
        !isCallerCreator &&
        !boundMembers.some((m) => m.hostId === undefined && m.threadId === callerThreadId)
      )
        continue;
      const targetThreadId = threadId ?? callerThreadId;
      let memberEntry: GroupCliListMember | undefined;
      if (targetThreadId !== undefined) {
        const match = boundMembers.find(
          (m) => m.hostId === undefined && m.threadId === targetThreadId,
        );
        if (!match) {
          if (threadId !== undefined || !isCallerCreator) continue;
        } else {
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
        room: this.#withRuntimeState(room),
        ...(await this.options.store.readGroupMessages(roomId, {
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          limit,
        })),
      };
    });
  }

  read({ roomId, fromSeq, toSeq, limit }: GroupsReadMessagesParams, callerThreadId?: string) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq)
        throw invalid("fromSeq must not exceed toSeq");
      if (callerThreadId === undefined) {
        const { messages } = await this.options.store.readGroupMessages(roomId, {
          ...(fromSeq === undefined ? {} : { fromSeq }),
          ...(toSeq === undefined ? {} : { toSeq }),
          ...(limit === undefined ? {} : { limit }),
        });
        return { roomId, messages, totalSeq: room.lastSeq };
      }
      const callerMember = room.members.find(
        (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
      );
      const callerMemberId = callerMember?.memberId;
      const callerFlight = callerMember
        ? this.#flights.get(memberThreadKey(callerMember))
        : undefined;
      const hideUndeliveredPrivate = Boolean(
        callerMember !== undefined && callerFlight !== undefined && !callerFlight.isPrivate,
      );
      const { messages } = await this.options.store.readGroupMessages(roomId, {
        ...(fromSeq === undefined ? {} : { fromSeq }),
        ...(toSeq === undefined ? {} : { toSeq }),
      });
      const visible = messages.filter((msg) => {
        if (!isGroupMessageVisibleToMember(msg, callerMemberId)) return false;
        if (
          hideUndeliveredPrivate &&
          msg.visibleToMemberIds !== undefined &&
          msg.seq > callerMember!.lastDeliveredSeq
        ) {
          return false;
        }
        return true;
      });
      return {
        roomId,
        messages: limit !== undefined && visible.length > limit ? visible.slice(-limit) : visible,
        totalSeq: room.lastSeq,
      };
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
      room: this.#withRuntimeState(saved),
      memoryVersion: saved.memoryVersion,
      content: normalized,
      updatedAt: saved.updatedAt,
    };
  }

  readMemory({ roomId }: GroupsReadMemoryParams): Promise<GroupsReadMemoryResult> {
    return this.#lock(roomId, async () => this.#readMemoryLocked(await this.#room(roomId)));
  }

  #dataDir(): string {
    return this.options.dataDir !== undefined
      ? path.resolve(this.options.dataDir)
      : codexhostDataDirectory(this.options.environment ?? process.env);
  }

  async uploadAttachment(
    input: GroupsUploadAttachmentParams,
  ): Promise<GroupsUploadAttachmentResult> {
    await this.#room(input.roomId);
    const attachment = await uploadGroupAttachment({
      dataDir: this.#dataDir(),
      name: input.name,
      mediaType: input.mediaType,
      dataBase64: input.dataBase64,
    });
    return { attachment };
  }

  async readAttachmentImage(
    input: GroupsReadAttachmentImageParams,
  ): Promise<GroupsReadAttachmentImageResult> {
    const room = await this.#room(input.roomId);
    return readGroupAttachmentImage({
      room,
      dataDir: this.#dataDir(),
      attachmentId: input.attachmentId,
      path: input.path,
    });
  }

  async openLocalFile(input: GroupsOpenLocalFileParams): Promise<GroupsOpenLocalFileResult> {
    const room = await this.#room(input.roomId);
    return openGroupLocalFile({
      room,
      dataDir: this.#dataDir(),
      path: input.path,
      mode: input.mode,
      line: input.line,
      column: input.column,
      opener: this.options.localFileOpener,
    });
  }

  async listInteractions(
    input: GroupsListInteractionsParams,
  ): Promise<GroupsListInteractionsResult> {
    const room = await this.#room(input.roomId);
    const access = this.options.memberInteractions;
    if (!access) return { roomId: room.roomId, interactions: [] };
    const epoch = access.epoch();
    const interactions: GroupMemberInteractionEntry[] = [];
    for (const member of room.members) {
      if (member.status === "removed" || member.hostId !== undefined) continue;
      const pending = await access.listForThread(member.threadId);
      for (const interaction of pending) {
        interactions.push({
          memberId: member.memberId,
          threadId: member.threadId,
          epoch,
          interaction,
        });
      }
    }
    return { roomId: room.roomId, interactions };
  }

  async respondInteraction(
    input: GroupsRespondInteractionParams,
  ): Promise<GroupsRespondInteractionResult> {
    const room = await this.#room(input.roomId);
    const member = room.members.find(
      (candidate) => candidate.memberId === input.memberId && candidate.status !== "removed",
    );
    if (!member) {
      throw invalid("Target member is not an active seat in this Group Room");
    }
    if (member.hostId !== undefined) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Remote member interactions must be answered via their Peer host",
      );
    }
    const access = this.options.memberInteractions;
    if (!access) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Group interaction responses are unavailable on this Host",
      );
    }
    return access.respondForThread({
      threadId: member.threadId,
      requestId: input.requestId,
      epoch: input.epoch,
      result: input.result,
    });
  }

  async recordInteractionAnswer(
    input: GroupsRecordInteractionAnswerParams,
  ): Promise<GroupsRecordInteractionAnswerResult> {
    const recorded = await this.recordQuestionAnswer({
      threadKey: groupMemberThreadKey(input.hostId, input.threadId),
      requestId: input.requestId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      allowSticky: true,
      items: input.items,
    });
    return { recorded };
  }

  #resolveQuestionWritebackTarget(
    threadKey: string,
    turnId: string | undefined,
    allowSticky: boolean,
    allowCompleting = false,
  ): {
    readonly roomId: string;
    readonly memberId: string;
    readonly bindingGeneration: number;
    readonly stopGeneration: number;
    readonly turnId?: string | undefined;
    readonly isPrivate: boolean;
  } | null {
    if (allowSticky && turnId === undefined) return null;
    const flight = this.#flights.get(threadKey);
    if (flight) {
      if (
        flight.steered ||
        flight.interrupted ||
        (flight.completing && !allowCompleting) ||
        this.#stoppingRooms.has(flight.wake.roomId) ||
        this.#stopGeneration(flight.wake.roomId) !== flight.stopGeneration ||
        this.#memberBindingGeneration(flight.wake.roomId, flight.wake.memberId) !==
          flight.bindingGeneration
      ) {
        return null;
      }
      if (turnId === undefined || flight.turnId === turnId) {
        return {
          roomId: flight.wake.roomId,
          memberId: flight.wake.memberId,
          bindingGeneration: flight.bindingGeneration,
          stopGeneration: flight.stopGeneration,
          ...(flight.turnId !== undefined ? { turnId: flight.turnId } : {}),
          isPrivate: flight.isPrivate === true,
        };
      }
      if (!allowSticky) return null;
    }
    if (!allowSticky || !turnId || this.#detachedStickyThreads.has(threadKey)) {
      return null;
    }
    const target = threadKey.includes("\0")
      ? this.#validExplicitStickyTarget(threadKey, this.#recentRemoteTurns.get(threadKey))
      : this.#validExplicitStickyTarget(threadKey);
    if (!target || target.turnId !== turnId) return null;
    return {
      roomId: target.roomId,
      memberId: target.memberId,
      bindingGeneration: target.bindingGeneration,
      stopGeneration: target.stopGeneration,
      turnId: target.turnId,
      isPrivate: target.isPrivate === true,
    };
  }

  /**
   * Passively records an answered member question into the Group Room timeline without waking
   * any member or modifying relay/epoch state. Enforces active flight / sticky turn ownership,
   * private visibility, and bounded idempotency.
   */
  async recordQuestionAnswer(input: {
    readonly threadKey: string;
    readonly requestId: string | number;
    readonly turnId?: string | undefined;
    readonly allowSticky?: boolean | undefined;
    readonly items: readonly GroupInteractionQuestionAnswer[];
  }): Promise<boolean> {
    if (this.#closed) return false;
    const match = this.#resolveQuestionWritebackTarget(
      input.threadKey,
      input.turnId,
      input.allowSticky === true,
    );
    if (!match) return false;
    const dedupeKey = JSON.stringify([match.roomId, input.threadKey, String(input.requestId)]);
    if (this.#recordedQuestionAnswers.has(dedupeKey)) return false;
    return this.#lock(match.roomId, async () => {
      if (this.#closed || this.#recordedQuestionAnswers.has(dedupeKey)) return false;
      const verified = this.#resolveQuestionWritebackTarget(
        input.threadKey,
        input.turnId ?? match.turnId,
        true,
        true,
      );
      if (
        !verified ||
        verified.roomId !== match.roomId ||
        verified.memberId !== match.memberId ||
        verified.bindingGeneration !== match.bindingGeneration ||
        verified.stopGeneration !== match.stopGeneration ||
        verified.isPrivate !== match.isPrivate ||
        verified.turnId !== match.turnId
      ) {
        return false;
      }
      const room = await this.options.store.getGroupRoom(match.roomId);
      const member = room?.members.find(
        (candidate) =>
          candidate.memberId === match.memberId &&
          memberThreadKey(candidate) === input.threadKey &&
          candidate.status !== "removed",
      );
      if (!room || !member) return false;
      const writeback = buildGroupQuestionAnswerWriteback(
        member.displayName,
        input.items,
        member.memberId,
      );
      if (!writeback) return false;
      await this.#append(room, {
        senderType: "user",
        content: writeback.content,
        interactionAnswer: writeback.interactionAnswer,
        mentionedMemberIds: [],
        hopCount: 0,
        ...(verified.isPrivate ? { visibleToMemberIds: [member.memberId] } : {}),
      });
      this.#recordBoundedSet(this.#recordedQuestionAnswers, dedupeKey, 512);
      await this.#save(room);
      return true;
    });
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
      const isMember = room.members.some(
        (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
      );
      const isCreator =
        room.createdByThreadId !== undefined && room.createdByThreadId === callerThreadId;
      if (callerThreadId && !isMember && !isCreator) {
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
          (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
        );
        if (member) {
          if (member.status !== "active") {
            throw new DelegationControlError(
              "FORBIDDEN",
              "Muted group members cannot update shared room memory",
            );
          }
        } else if (room.createdByThreadId !== callerThreadId) {
          throw new DelegationControlError(
            "FORBIDDEN",
            "The calling Thread is not a member of this room",
          );
        }
      }
      return this.#updateMemoryLocked(room, input);
    });
  }

  async inspectCwd({
    cwd,
    roomId,
    hostId,
  }: GroupsInspectCwdParams): Promise<GroupsInspectCwdResult> {
    if (hostId !== undefined && hostId !== "local") {
      if (!this.options.inspectRemoteCwd) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Remote workspace inspection is unavailable on this Host",
        );
      }
      return this.options.inspectRemoteCwd(hostId, cwd);
    }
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

  /**
   * Creates a standalone native Thread on this Host for membership in a remote coordinator's
   * cross-host Group Chat, supporting Roles, Permission Modes, projectless workspaces, and
   * isolated Git worktrees on this Host's filesystem.
   */
  async createMemberThread(
    input: GroupsCreateMemberThreadParams,
  ): Promise<GroupsCreateMemberThreadResult> {
    const role =
      input.roleSlug !== undefined
        ? ((await this.options.getRole(input.roleSlug)) ?? undefined)
        : undefined;
    if (input.roleSlug !== undefined && !role) {
      throw new DelegationControlError("ROLE_NOT_FOUND", `Role not found: ${input.roleSlug}`);
    }
    if (role && input.harnessId !== undefined && role.harnessId !== input.harnessId) {
      throw invalid(
        `Role '${role.slug}' uses Harness '${role.harnessId}', which does not match requested Harness '${input.harnessId}'.`,
      );
    }
    const harnessId = role?.harnessId ?? input.harnessId;
    if (!harnessId) {
      throw invalid("Provide harnessId or roleSlug");
    }
    const title = input.title?.trim() || role?.name || harnessId;
    let projectlessWorkspace: ProjectlessWorkspace | undefined;
    let baseCwd = input.cwd;
    if (baseCwd === undefined) {
      const prompt = input.projectlessPrompt?.trim() || title;
      projectlessWorkspace = this.options.allocateDefaultCwd
        ? await this.options.allocateDefaultCwd(prompt)
        : await allocateProjectlessWorkspace(this.options.environment ?? process.env, prompt);
      baseCwd = projectlessWorkspace.cwd;
    }
    let finalCwd = baseCwd;
    const created = await startWithDelegationWorktree(
      {
        cwd: baseCwd,
        environment: this.options.environment,
        ...(input.worktree === true
          ? {
              branch: input.branch ?? `codexhost-group-${randomUUID()}`,
              autoInitGit: true,
              ...(projectlessWorkspace ? { ceilingDirectory: path.dirname(baseCwd) } : {}),
            }
          : {}),
      },
      (resolvedCwd) => {
        finalCwd = resolvedCwd ?? baseCwd;
        return this.options.createThread({
          harnessId,
          cwd: finalCwd,
          title,
          ...(role ? { role } : {}),
          model: input.model ?? role?.model,
          ...(input.model === undefined && role?.model ? { storedModel: true } : {}),
          thinkingOptionId: input.thinkingOptionId ?? role?.thinkingOptionId,
          ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
          ...(projectlessWorkspace
            ? {
                projectlessWorkspace: {
                  workspaceRoot: projectlessWorkspace.workspaceRoot,
                  outputDirectory: projectlessWorkspace.outputDirectory,
                },
              }
            : {}),
        });
      },
    );
    const snapshot = role ? roleSnapshot(role) : undefined;
    return {
      threadId: created.threadId,
      harnessId,
      cwd: finalCwd,
      ...(projectlessWorkspace ? { projectless: true } : {}),
      ...(snapshot ? { roleSnapshot: snapshot } : {}),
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

  async inspectUsage({
    roomId,
    memberId,
  }: GroupsInspectUsageParams): Promise<GroupsInspectUsageResult> {
    if (!this.options.memberUsage) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Member usage inspection is unavailable on this Host",
      );
    }
    const room = await this.options.store.getGroupRoom(roomId);
    if (!room) throw new DelegationControlError("THREAD_NOT_FOUND", "Group room not found");
    const usageAccess = this.options.memberUsage;
    return inspectGroupMembersUsage(
      room,
      {
        inspectUsage: (member) => usageAccess.inspectUsage(member),
        isBusy: (threadId, hostId) => {
          const key = groupMemberThreadKey(hostId, threadId);
          return (
            this.#flights.has(key) ||
            Boolean(this.options.activeTurn(key)) ||
            usageAccess.isBusy(threadId, hostId)
          );
        },
      },
      memberId,
    );
  }

  async compactMember(params: GroupsCompactMemberParams): Promise<GroupsCompactMemberResult> {
    if (!this.options.memberUsage) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Member compaction is unavailable on this Host",
      );
    }
    const room = await this.options.store.getGroupRoom(params.roomId);
    if (!room) throw new DelegationControlError("THREAD_NOT_FOUND", "Group room not found");
    const usageAccess = this.options.memberUsage;
    return compactGroupMember(room, params, {
      isBusy: (threadId, hostId) => {
        const key = groupMemberThreadKey(hostId, threadId);
        return (
          this.#flights.has(key) ||
          Boolean(this.options.activeTurn(key)) ||
          usageAccess.isBusy(threadId, hostId)
        );
      },
      compact: (member) => usageAccess.compact(member),
    });
  }

  async #resolveCliMemberInput(input: GroupCliMemberInput): Promise<GroupCreateMemberInput> {
    if (input.kind !== "auto") return input;
    const { kind: _kind, target, ...rest } = input;
    const trimmed = target.trim();
    if (roleSlugSchema.safeParse(trimmed).success) {
      const role =
        rest.hostId !== undefined
          ? this.options.getRemoteRole
            ? await this.options.getRemoteRole(rest.hostId, trimmed)
            : null
          : await this.options.getRole(trimmed);
      if (role) {
        return { kind: "role", roleSlug: role.slug, ...rest };
      }
    }
    const parsedHarness = harnessIdSchema.safeParse(trimmed);
    if (
      parsedHarness.success &&
      (rest.hostId !== undefined ||
        !this.options.knownHarnesses ||
        this.options.knownHarnesses().includes(parsedHarness.data))
    ) {
      return { kind: "harness", harnessId: parsedHarness.data, ...rest };
    }
    throw new DelegationControlError(
      "ROLE_NOT_FOUND",
      `Unknown role or harness '${trimmed}'; use role:<slug>, harness:<id>, or existing:<threadId>`,
    );
  }

  async createFromCli(input: GroupCliCreateParams, callerThreadId?: HostThreadId) {
    const { initialMemory, leaderHandle, members: rawMembers, ...rest } = input;
    if (initialMemory !== undefined) {
      const limit = resolveGroupMemoryMaxBytes(
        input.memoryMaxBytes !== undefined ? { memoryMaxBytes: input.memoryMaxBytes } : undefined,
      );
      const actual = groupUtf8ByteLength(initialMemory);
      if (actual > limit) {
        throw invalid(`Shared room memory (${actual} bytes) exceeds the ${limit}-byte room limit`);
      }
    }
    const members: GroupCreateMemberInput[] = [];
    for (const member of rawMembers) {
      members.push(await this.#resolveCliMemberInput(member));
    }
    const created = await this.create(
      { ...rest, members },
      {
        ...(callerThreadId !== undefined ? { createdByThreadId: callerThreadId } : {}),
        ...(leaderHandle !== undefined ? { leaderHandle } : {}),
      },
    );
    if (initialMemory !== undefined && initialMemory.trim().length > 0) {
      try {
        const updated = await this.updateMemory({
          roomId: created.room.roomId,
          content: initialMemory,
        });
        return { room: updated.room };
      } catch (error) {
        const code = error instanceof DelegationControlError ? error.code : "INTERNAL_ERROR";
        const message = nonBlankErrorMessage(error, "Failed to save initial shared room memory");
        throw new DelegationControlError(code, message, {
          ...(error instanceof DelegationControlError ? error.details : undefined),
          roomId: created.room.roomId,
        });
      }
    }
    return created;
  }

  async create(
    input: GroupsCreateParams,
    options?: { readonly createdByThreadId?: HostThreadId; readonly leaderHandle?: string },
  ) {
    const room: GroupRoom = {
      roomId: randomUUID(),
      title: input.title ?? "Group Chat",
      ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
      defaultCwd: input.defaultCwd ?? "projectless",
      ...(options?.createdByThreadId !== undefined
        ? { createdByThreadId: options.createdByThreadId }
        : {}),
      unmentionedPolicy: input.unmentionedPolicy ?? "none",
      allowAgentMentions: input.allowAgentMentions ?? true,
      ...encodeGroupMaxAgentHops(input.maxAgentHops ?? DEFAULT_GROUP_MAX_AGENT_HOPS),
      lastSeq: 0,
      rosterVersion: 1,
      formerSeatHistoryVersion: FORMER_SEAT_HISTORY_VERSION,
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
    } else if (options?.leaderHandle !== undefined) {
      const leader = room.members.find((m) => m.handle === options.leaderHandle);
      if (!leader) {
        throw invalid(
          `Leader handle @${options.leaderHandle} does not match any member in the room`,
        );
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
        : await allocateProjectlessWorkspace(this.options.environment ?? process.env, prompt);
      room.defaultCwd = allocated.cwd;
      room.projectlessWorkspace = {
        workspaceRoot: allocated.workspaceRoot,
        outputDirectory: allocated.outputDirectory,
      };
      for (const [index, plan] of plans.entries()) {
        const inputMember = input.members[index];
        if (
          inputMember?.kind !== "existing" &&
          inputMember?.hostId === undefined &&
          inputMember?.cwd === undefined
        ) {
          plan.member.projectless = true;
        }
      }
    }
    const createdThreads: Array<{
      memberIndex: number;
      displayName: string;
      threadId: string;
      hostId?: string;
    }> = [];
    try {
      for (const [memberIndex, { member, start }] of plans.entries()) {
        if (start) {
          try {
            const created = await start();
            if (created.harnessId !== undefined && created.harnessId !== member.harnessId) {
              createdThreads.push({
                memberIndex,
                displayName: member.displayName,
                threadId: created.threadId,
                ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
              });
              throw new DelegationControlError(
                "DELEGATION_FAILED",
                `Remote Thread creation returned Harness '${created.harnessId}' instead of '${member.harnessId}'.`,
              );
            }
            member.threadId = created.threadId;
            if (created.cwd !== undefined) member.cwd = created.cwd;
            if (created.projectless !== undefined) member.projectless = created.projectless;
            if (created.roleSnapshot !== undefined) {
              member.roleSlug = created.roleSnapshot.slug;
              member.roleSnapshot = created.roleSnapshot;
            }
          } catch (error) {
            const code = error instanceof DelegationControlError ? error.code : "DELEGATION_FAILED";
            const reason = sanitizeGroupFailureReason(
              error instanceof Error ? error.message : String(error),
            );
            throw new DelegationControlError(
              code,
              `Could not create member "${member.displayName}" (Harness: ${member.harnessId}${member.hostId ? `, Host: ${member.hostId}` : ""}): ${reason || "Thread creation failed"}`,
              error instanceof DelegationControlError ? error.details : undefined,
            );
          }
          createdThreads.push({
            memberIndex,
            displayName: member.displayName,
            threadId: member.threadId,
            ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
          });
        }
      }
      validateGroupRoster(room);
      const localThreadIds = room.members
        .filter((member) => member.hostId === undefined && member.status !== "removed")
        .map((member) => member.threadId);
      const saved = await this.#withThreadBindingLock(localThreadIds, () => this.#save(room));
      return { room: this.#withRuntimeState(saved) };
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
    const interruptsRelays = patch.relayPaused === true || patch.allowAgentMentions === false;
    return this.#locks.run(roomId, interruptsRelays ? "pause" : "normal", async () => {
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
      if (patch.avatar !== undefined) {
        if (patch.avatar === null) delete room.avatar;
        else room.avatar = patch.avatar;
      }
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
        this.#restrictPending(
          roomId,
          (wake) =>
            wake.hop === 0 ||
            (!saved.relayPaused &&
              (saved.allowAgentMentions || Boolean(wake.byCreator)) &&
              (maxAgentHops === 0 || wake.hop <= maxAgentHops) &&
              this.#relayPermittedByLeader(saved, wake)),
        );
      }
      return { room: this.#withRuntimeState(saved) };
    });
  }

  #stopGeneration(roomId: string): number {
    return this.#stopGenerations.get(roomId) ?? 0;
  }

  stop({ roomId }: GroupsStopParams): Promise<GroupsStopResult> {
    return this.#locks.run(roomId, "stop", async () => {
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
      this.#releaseRemoteRoomFlights(roomId);
      this.#purgeRoomRelayBudgets(roomId);
      this.#clearPending(roomId, (wake) => {
        clearedMemberIds.add(wake.memberId);
        return true;
      });
      this.#stoppingRooms.delete(roomId);
      return {
        room: this.#withRuntimeState(saved),
        clearedPendingMemberIds: [...clearedMemberIds],
      };
    });
  }

  // An appended message already has a durable sequence. A subsequent metadata or notice
  // failure must not turn it back into an unsent draft on the client.
  async #savePostedRoom(room: GroupRoom) {
    try {
      return await this.#save(room);
    } catch (error) {
      this.options.diagnose(error);
      this.#schedulePendingChanged(room.roomId);
      return room;
    }
  }

  async #restoreRefusedSteer(threadId: string, flight: Flight, wake: Wake, seq: number) {
    const { roomId, memberId } = wake;
    if (
      this.#closed ||
      flight.stopGeneration !== this.#stopGeneration(roomId) ||
      flight.bindingGeneration !== this.#memberBindingGeneration(roomId, memberId)
    )
      return;
    const target = await this.#eligible(threadId, wake);
    if (!target || target.member.lastDeliveredSeq >= seq) return;
    if (!releaseGroupSteer(target.member, seq)) return;
    // The pending trigger overrides an unsaved reservation when draining the next wake.
    await this.#savePostedRoom(target.room);
    this.#queueSteer(target.member, wake);
  }

  #queueSteer(member: GroupMember, { previous: _previous, ...wake }: Wake) {
    const key = memberThreadKey(member);
    const turnId = this.options.activeTurn(key);
    // Register the wake before interrupt. turnCompleted -> threadIdle drains it even
    // for synchronous cancellation. A timeout only rechecks idle, never forces a start.
    this.#enqueue(key, {
      ...wake,
      priority: Boolean(turnId || this.#pending.has(key) || this.#flights.has(key)),
    });
    if (!turnId || !this.options.interruptTurn) return;
    const flight = this.#flights.get(key);
    if (flight?.interrupted) return;
    if (!flight) this.#detachStickyState(key);
    this.markTurnInterrupted(key, turnId);
    this.#scheduleRetry(key, INTERRUPT_STOP_TIMEOUT_MS, turnId);
    void this.options.interruptTurn(member, turnId).catch(this.options.diagnose);
  }

  /** Called under the room lock. Only the selected message may skip the unread cursor. */
  async #trySteer(
    room: GroupRoom,
    member: GroupMember,
    message: GroupMessage,
    wake: Wake,
    expectedTurnId?: string,
  ): Promise<GroupSteerStatus> {
    const flight = this.#steerableFlight(room.roomId, member);
    const { steerTurn } = this.options;
    if (!flight || !steerTurn) return "queued";
    const reserved = reserveGroupSteer(room, member, message, flight, expectedTurnId);
    if (!reserved) return "queued";
    const { turnId, context, imagePaths } = reserved;
    try {
      await this.#save(room);
    } catch (error) {
      releaseGroupSteer(member, message.seq);
      this.options.diagnose(error);
      return "queued";
    }
    const current = () => this.#steerableFlight(room.roomId, member) === flight;
    if (current()) {
      const result = await (flight.steering ??= new GroupSteerReceipts()).send(
        this.#locks,
        room.roomId,
        reserved,
        current,
        (beforeSend) => steerTurn(member, turnId, context, imagePaths, beforeSend),
        () => this.#restoreRefusedSteer(memberThreadKey(member), flight, wake, message.seq),
        this.options.diagnose,
      );
      if (result === true) return "inserted";
      if (result === "unconfirmed") {
        try {
          await this.#append(room, unconfirmedSteerNotice(member, message.seq));
          await this.#save(room);
        } catch (error) {
          this.options.diagnose(error);
        }
        return "unconfirmed";
      }
    }
    // Only a proven non-delivery releases the reservation.
    releaseGroupSteer(member, message.seq);
    await this.#savePostedRoom(room);
    return "queued";
  }

  steerWake({
    roomId,
    memberId,
    triggerSeq,
    expectedTurnId,
  }: GroupsSteerWakeParams): Promise<GroupsSteerWakeResult> {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const member = room.members.find((m) => m.memberId === memberId && m.status === "active");
      if (!member) throw invalid("Unknown group member");
      const threadId = memberThreadKey(member);
      const key = roomMemberKey(roomId, memberId);
      const wake = this.#pending.get(threadId)?.get(key);
      if (!wake || wake.triggerSeq !== triggerSeq || !(await this.#eligible(threadId, wake))) {
        return { room: this.#withRuntimeState(room), steered: false };
      }
      const { messages } = await this.options.store.readGroupMessages(roomId, {
        fromSeq: triggerSeq,
        toSeq: triggerSeq,
      });
      const message = messages.find((m) => m.seq === triggerSeq);
      if (!message) return { room: this.#withRuntimeState(room), steered: false };
      const status = await this.#trySteer(room, member, message, wake, expectedTurnId);
      this.#clearPending(roomId, (current) => current === wake);
      if (wake.previous) this.#keepWake(threadId, wake.previous);
      if (status === "queued") this.#queueSteer(member, wake);
      return { room: this.#withRuntimeState(room), steered: status === "inserted", status };
    });
  }

  cancelWake({
    roomId,
    memberId,
    memberIds,
  }: GroupsCancelWakeParams): Promise<GroupsCancelWakeResult> {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const filterByMembers = memberId !== undefined || memberIds !== undefined;
      const targetMemberIds = filterByMembers
        ? new Set<string>([...(memberId !== undefined ? [memberId] : []), ...(memberIds ?? [])])
        : null;
      const clearedMemberIds = new Set<string>();
      if (!filterByMembers || (targetMemberIds !== null && targetMemberIds.size > 0)) {
        this.#locks.cancelRecoveries(roomId, targetMemberIds);
        this.#clearPending(roomId, (wake) => {
          if (targetMemberIds !== null && !targetMemberIds.has(wake.memberId)) return false;
          clearedMemberIds.add(wake.memberId);
          return true;
        });
      }
      if (clearedMemberIds.size > 0) {
        this.#pendingNotifyRooms.delete(roomId);
        this.options.changed(roomId);
      }
      return {
        room: this.#withRuntimeState(room),
        clearedPendingMemberIds: [...clearedMemberIds],
      };
    });
  }

  async #deleteRoomLocked(roomId: string): Promise<{ deleted: boolean }> {
    const deleted = await this.options.store.deleteGroupRoom(roomId);
    this.#locks.cancelRecoveries(roomId, null);
    this.#roomIndexRevisions.set(roomId, ++this.#nextRoomIndexRevision);
    this.#clearPending(roomId, () => true);
    this.#relayGenerations.delete(roomId);
    this.#stopGenerations.delete(roomId);
    this.#roomCurrentEpochs.delete(roomId);
    this.#invalidateStickyForRoom(roomId);
    this.#releaseRemoteRoomFlights(roomId);
    this.#purgeRoomRelayBudgets(roomId);
    this.#purgeRoomBindingGenerations(roomId);
    this.#purgeRoomCompaction(roomId);
    this.#pendingNotifyRooms.delete(roomId);
    if (deleted) this.options.changed(roomId);
    return { deleted };
  }

  delete({ roomId }: { roomId: string }) {
    return this.#lock(roomId, () => this.#deleteRoomLocked(roomId));
  }

  async deleteFromCli(
    input: GroupCliDeleteParams,
    callerThreadId?: string,
  ): Promise<GroupCliDeleteResult> {
    const { roomId, archiveThreads } = input;
    const outcome = await this.#lock(roomId, async () => {
      const room = await this.options.store.getGroupRoom(roomId);
      if (callerThreadId !== undefined) {
        if (!room || room.createdByThreadId !== callerThreadId) {
          throw new DelegationControlError(
            "FORBIDDEN",
            "Only the room creator or a dispatch client can delete this group room",
          );
        }
      }
      if (!room) {
        return { deleted: false, snapshot: null as GroupRoom | null };
      }
      const { deleted } = await this.#deleteRoomLocked(roomId);
      return { deleted, snapshot: room };
    });
    const archivedThreadIds: HostThreadId[] = [];
    const discardedThreadIds: HostThreadId[] = [];
    const skippedThreads: GroupCliDeleteSkippedThread[] = [];
    const failedThreads: GroupCliDeleteFailedThread[] = [];
    if (!outcome.deleted || !outcome.snapshot || archiveThreads !== true) {
      return {
        roomId,
        deleted: outcome.deleted,
        archivedThreadIds,
        discardedThreadIds,
        skippedThreads,
        failedThreads,
      };
    }

    // Deduplicate local and remote members by composite identity. If a local Thread appeared
    // as both room-created and pre-existing in the room history, fail closed as preexisting.
    const candidates = new Map<
      string,
      {
        member: GroupMember;
        createdByRoom: boolean;
      }
    >();
    for (const member of outcome.snapshot.members) {
      const key = memberThreadKey(member);
      const prev = candidates.get(key);
      if (!prev) {
        candidates.set(key, {
          member,
          createdByRoom: member.threadCreatedByRoom === true,
        });
      } else {
        if (member.threadCreatedByRoom !== true) prev.createdByRoom = false;
        if (prev.member.status === "removed" && member.status !== "removed") {
          prev.member = member;
        }
      }
    }

    let sharedThreadIds: Set<string> | null = null;
    try {
      const remainingRooms = this.options.store.listGroupRoomsStrict
        ? await this.options.store.listGroupRoomsStrict()
        : await this.options.store.listGroupRooms();
      sharedThreadIds = new Set<string>();
      for (const other of remainingRooms) {
        for (const m of other.members) {
          if (m.status !== "removed" && m.hostId === undefined) {
            sharedThreadIds.add(m.threadId);
          }
        }
      }
    } catch (error) {
      this.options.diagnose(error);
    }

    const toArchive: GroupMember[] = [];
    for (const { member, createdByRoom } of candidates.values()) {
      if (member.hostId !== undefined) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "remote",
        });
        continue;
      }
      if (!createdByRoom) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "preexisting",
        });
        continue;
      }
      if (sharedThreadIds === null) {
        failedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          message: "Could not verify whether the member Thread is shared with other rooms",
        });
        continue;
      }
      if (sharedThreadIds.has(member.threadId)) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "shared",
        });
        continue;
      }
      if (this.#seatBusy(member)) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "busy",
        });
        continue;
      }
      if (!this.options.archiveThread) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "unsupported",
        });
        continue;
      }
      toArchive.push(member);
    }

    const settled = await Promise.allSettled(
      toArchive.map(async (member) => ({
        member,
        result: await this.#withThreadBindingLock([member.threadId], async () => {
          if (await this.#threadStillBoundElsewhere(memberThreadKey(member), true)) {
            return { archived: false, shared: true };
          }
          if (this.#seatBusy(member)) {
            return { archived: false, busy: true };
          }
          return this.options.archiveThread!(member.threadId, member.harnessId);
        }),
      })),
    );
    for (const [index, entry] of settled.entries()) {
      const member = toArchive[index]!;
      if (entry.status === "rejected") {
        failedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          message: nonBlankErrorMessage(entry.reason, "Failed to archive member Thread"),
        });
        continue;
      }
      const { result } = entry.value;
      if (result.discarded) {
        discardedThreadIds.push(member.threadId);
      } else if (result.archived) {
        archivedThreadIds.push(member.threadId);
      } else if (result.shared) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "shared",
        });
      } else if (result.busy) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "busy",
        });
      } else if (result.alreadyArchived) {
        skippedThreads.push({
          threadId: member.threadId,
          displayName: member.displayName,
          reason: "already_archived",
        });
      }
    }

    return {
      roomId,
      deleted: true,
      archivedThreadIds,
      discardedThreadIds,
      skippedThreads,
      failedThreads,
    };
  }

  async #addMemberLocked(room: GroupRoom, input: GroupCreateMemberInput) {
    const { roomId } = room;
    const { member, start } = await planGroupMember(room, input, this.options);
    room.members.push(member);
    room.rosterVersion++;
    validateGroupRoster(room);
    let createdThread:
      | {
          memberIndex: number;
          displayName: string;
          threadId: HostThreadId;
          hostId?: RemotePeerHostId;
        }
      | undefined;
    try {
      if (start) {
        const created = await start();
        createdThread = {
          memberIndex: room.members.indexOf(member),
          displayName: member.displayName,
          threadId: created.threadId,
          ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
        };
        if (created.harnessId !== undefined && created.harnessId !== member.harnessId) {
          throw new DelegationControlError(
            "DELEGATION_FAILED",
            `Remote Thread creation returned Harness '${created.harnessId}' instead of '${member.harnessId}'.`,
          );
        }
        member.threadId = created.threadId;
        if (created.cwd !== undefined) member.cwd = created.cwd;
        if (created.projectless !== undefined) member.projectless = created.projectless;
        if (created.roleSnapshot !== undefined) {
          member.roleSlug = created.roleSnapshot.slug;
          member.roleSnapshot = created.roleSnapshot;
        }
        validateGroupRoster(room);
      }
      const saved =
        member.hostId === undefined
          ? await this.#withThreadBindingLock([member.threadId], () => this.#save(room))
          : await this.#save(room);
      this.#excludeUnresolvedCompaction(roomId, memberThreadKey(member));
      return { room: this.#withRuntimeState(saved), member };
    } catch (error) {
      if (createdThread !== undefined) {
        const code = error instanceof DelegationControlError ? error.code : "DELEGATION_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        const existingDetails = error instanceof DelegationControlError ? error.details : undefined;
        throw new DelegationControlError(code, message, {
          ...existingDetails,
          createdThreads: [createdThread],
        });
      }
      throw error;
    }
  }

  addMember({ roomId, member: input }: GroupsAddMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      return this.#addMemberLocked(room, input);
    });
  }

  addMemberFromCli(input: GroupCliAddMemberParams, callerThreadId?: string) {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (callerThreadId !== undefined && room.createdByThreadId !== callerThreadId) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "Only the room creator or a dispatch client can add group members",
        );
      }
      const resolved = await this.#resolveCliMemberInput(input.member);
      return this.#addMemberLocked(room, resolved);
    });
  }

  async #updateMemberLocked(
    room: GroupRoom,
    memberId: string,
    patch: Omit<GroupsUpdateMemberParams, "roomId" | "memberId">,
  ) {
    const { roomId } = room;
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
    if (!changed) return { room: this.#withRuntimeState(room), member };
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
      const key = memberThreadKey(member);
      this.#bumpMemberBindingGeneration(roomId, memberId);
      this.#compactedRoomThreads.delete(roomThreadKey(roomId, key));
      this.#excludeUnresolvedCompaction(roomId, key);
      if (member.hostId !== undefined) {
        this.#releaseRemoteFlight(key, roomId);
      } else if (
        this.options.discardUnstartedThread &&
        // Only a Thread this room created itself is a release candidate; a member added from
        // an existing (possibly user-created) draft keeps its Thread. Rooms written before the
        // flag have no marker and keep their Threads.
        member.threadCreatedByRoom === true
      ) {
        await this.#withThreadBindingLock([member.threadId], async () => {
          if (await this.#threadStillBoundElsewhere(key)) return;
          // A member that never ran leaves a draft Thread behind; releasing it here keeps a
          // removed seat from leaving an empty Thread.
          await this.options.discardUnstartedThread!(member.threadId).catch((error: unknown) =>
            this.options.diagnose(error),
          );
        });
      }
    }
    if (member.status !== "active") {
      const key = memberThreadKey(member);
      this.#invalidateStickyForRoomMember(roomId, memberId, key);
      this.#clearPending(roomId, (wake) => wake.memberId === memberId);
      if (member.hostId !== undefined) {
        this.#releaseRemoteFlight(key, roomId);
      }
    }
    return { room: this.#withRuntimeState(saved), member };
  }

  updateMember({ roomId, memberId, ...patch }: GroupsUpdateMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      return this.#updateMemberLocked(room, memberId, patch);
    });
  }

  async removeMember(input: GroupsRemoveMemberParams) {
    return { room: (await this.updateMember({ ...input, status: "removed" })).room };
  }

  removeMemberFromCli(
    input: GroupCliRemoveMemberParams,
    callerThreadId?: string,
  ): Promise<GroupCliRemoveMemberResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (callerThreadId !== undefined && room.createdByThreadId !== callerThreadId) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "Only the room creator or a dispatch client can remove group members",
        );
      }
      const member = this.#seatMember(room, input, {
        allowDisplayName: true,
        removedMessage: "Group member is already removed",
      });
      return this.#updateMemberLocked(room, member.memberId, { status: "removed" });
    });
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
          let room: GroupRoom | null;
          if (input.rebindGroupMembers) {
            try {
              room = await this.options.store.getGroupRoomStrict(expected.roomId);
            } catch (error) {
              throw new DelegationControlError(
                "DELEGATION_FAILED",
                `Group handoff could not read group room "${expected.roomId}": ${nonBlankErrorMessage(error, "Group room is unavailable")}`,
              );
            }
          } else {
            room = await this.options.store.getGroupRoom(expected.roomId);
          }
          const member = room?.members.find((m) => m.memberId === expected.memberId);
          if (!room || !member || member.status === "removed") {
            throw invalid("This group member is no longer active in the group.");
          }
          if (member.hostId !== undefined || member.threadId !== input.sourceThreadId) {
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
      let rooms: GroupRoom[];
      try {
        rooms = await this.options.store.listGroupRoomsStrict();
      } catch (error) {
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          `Group handoff could not read group rooms: ${nonBlankErrorMessage(error, "Group rooms are unavailable")}`,
        );
      }
      const isGroupMember = rooms.some((room) =>
        room.members.some(
          (member) =>
            member.status !== "removed" &&
            member.hostId === undefined &&
            member.threadId === input.sourceThreadId,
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

  #handoffMatchingMember(
    room: GroupRoom,
    sourceThreadId: HostThreadId,
    expected: ThreadHandoffExpectedGroupMember | undefined,
  ): GroupMember | undefined {
    if (expected?.roomId === room.roomId) {
      return room.members.find(
        (member) =>
          member.status !== "removed" &&
          member.hostId === undefined &&
          member.memberId === expected.memberId &&
          member.threadId === sourceThreadId,
      );
    }
    return room.members.find(
      (member) =>
        member.status !== "removed" &&
        member.hostId === undefined &&
        member.threadId === sourceThreadId,
    );
  }

  async #withRoomLocks<T>(roomIds: readonly string[], work: () => Promise<T>): Promise<T> {
    const next = async (index: number): Promise<T> =>
      index >= roomIds.length ? work() : this.#lock(roomIds[index]!, () => next(index + 1));
    return next(0);
  }

  async #handoffDeliveredInfo(
    room: GroupRoom,
    member: GroupMember,
  ): Promise<{
    previousThreadId: HostThreadId;
    matchingFlight: Flight | undefined;
    nextDeliveredSeq: number;
  }> {
    const previousThreadId = member.threadId;
    const currentBindingGeneration = this.#memberBindingGeneration(room.roomId, member.memberId);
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
        if (
          msg.senderMemberId === member.memberId ||
          msg.senderType === "system" ||
          !isGroupMessageVisibleToMember(msg, member.memberId)
        ) {
          nextDeliveredSeq = msg.seq;
        } else {
          break;
        }
      }
    }
    return { previousThreadId, matchingFlight, nextDeliveredSeq };
  }

  #finalizeHandoffRebind(
    saved: GroupRoom,
    member: GroupMember,
    previousThreadId: HostThreadId,
    matchingFlight: Flight | undefined,
  ): ThreadHandoffReboundGroup {
    this.#bumpMemberBindingGeneration(saved.roomId, member.memberId);
    this.#invalidateStickyForRoomMember(saved.roomId, member.memberId, previousThreadId);
    this.#compactedRoomThreads.delete(roomThreadKey(saved.roomId, previousThreadId));
    this.#compactedRoomThreads.delete(roomThreadKey(saved.roomId, member.threadId));
    this.#excludeUnresolvedCompaction(saved.roomId, previousThreadId);
    this.#excludeUnresolvedCompaction(saved.roomId, member.threadId);
    const migratedWake = this.#carriedWake(
      saved.roomId,
      previousThreadId,
      member.memberId,
      matchingFlight ? { ...matchingFlight.wake, memberId: member.memberId } : undefined,
    );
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
      roomId: saved.roomId,
      roomTitle: saved.title,
      memberId: member.memberId,
      displayName: member.displayName,
    };
  }

  async #rebindThreadsForHandoffWithWorkspace(
    input: {
      sourceThreadId: HostThreadId;
      targetThread: {
        threadId: HostThreadId;
        harnessId: HarnessId;
        cwd?: string | undefined;
        sourceCwd?: string | undefined;
      };
      expectedGroupMember?: ThreadHandoffExpectedGroupMember | undefined;
    },
    candidates: Array<{
      roomId: string;
      roomTitle: string;
      memberId: string;
      displayName: string;
    }>,
    targetCwd: string,
    expectedFailure: ThreadHandoffGroupRebindFailure | undefined,
  ): Promise<{
    reboundGroups: ThreadHandoffReboundGroup[];
    failures: ThreadHandoffGroupRebindFailure[];
  }> {
    if (expectedFailure) return { reboundGroups: [], failures: [expectedFailure] };
    const roomIds = [...new Set(candidates.map((candidate) => candidate.roomId))].sort();
    if (roomIds.length === 0) return { reboundGroups: [], failures: [] };
    const sourceCwd = input.targetThread.sourceCwd ?? targetCwd;
    const targetPathKey = await resolvePathComparisonKey(targetCwd);
    const expected = input.expectedGroupMember;
    try {
      return await this.#withRoomLocks(roomIds, async () => {
        type Prepared = {
          room: GroupRoom;
          member: GroupMember;
          previousThreadId: HostThreadId;
          matchingFlight: Flight | undefined;
          nextDeliveredSeq: number;
        };
        const prepared: Prepared[] = [];
        const validationFailures: ThreadHandoffGroupRebindFailure[] = [];
        for (const candidate of candidates) {
          try {
            const room = await this.options.store.getGroupRoomStrict(candidate.roomId);
            if (!room) {
              validationFailures.push({
                roomId: candidate.roomId,
                roomTitle: candidate.roomTitle,
                memberId: candidate.memberId,
                displayName: candidate.displayName,
                message: "Group room no longer exists.",
              });
              continue;
            }
            const member = this.#handoffMatchingMember(room, input.sourceThreadId, expected);
            if (!member || member.memberId !== candidate.memberId) {
              validationFailures.push({
                roomId: room.roomId,
                roomTitle: room.title,
                memberId: candidate.memberId,
                displayName: candidate.displayName,
                message: "Group member seat changed during handoff; no group seats were updated.",
              });
              continue;
            }
            if (
              room.members.some(
                (m) =>
                  m.status !== "removed" &&
                  m.hostId === undefined &&
                  m.threadId === input.targetThread.threadId,
              )
            ) {
              validationFailures.push({
                roomId: room.roomId,
                roomTitle: room.title,
                memberId: member.memberId,
                displayName: member.displayName,
                message: "Target Thread is already a member of this room.",
              });
              continue;
            }
            const { cwd, pathKey } = await this.#resolveMemberWorkspace(room, member, sourceCwd);
            if (pathKey !== targetPathKey) {
              validationFailures.push({
                roomId: room.roomId,
                roomTitle: room.title,
                memberId: member.memberId,
                displayName: member.displayName,
                message: `Group handoff workspace conflict: this seat now resolves to '${cwd}', but the handoff target uses '${targetCwd}'. No group seats were updated.`,
              });
              continue;
            }
            const delivered = await this.#handoffDeliveredInfo(room, member);
            prepared.push({ room, member, ...delivered });
          } catch (error) {
            this.options.diagnose(error);
            validationFailures.push({
              roomId: candidate.roomId,
              roomTitle: candidate.roomTitle,
              memberId: candidate.memberId,
              displayName: candidate.displayName,
              message: `${nonBlankErrorMessage(error, "Failed to prepare group seat handoff update.")} No group seats were updated.`,
            });
          }
        }
        if (validationFailures.length > 0) {
          return { reboundGroups: [], failures: validationFailures };
        }
        const reboundGroups: ThreadHandoffReboundGroup[] = [];
        const writeFailures: ThreadHandoffGroupRebindFailure[] = [];
        for (const entry of prepared) {
          const { room, member, nextDeliveredSeq } = entry;
          try {
            const legacyPinned = this.#isLegacyPinnedMember(member);
            replaceSeatThread(member, input.targetThread, { createdByRoom: false });
            if (legacyPinned) member.cwdPinned = true;
            member.cwd = targetCwd;
            member.lastDeliveredSeq = nextDeliveredSeq;
            room.rosterVersion++;
            validateGroupRoster(room);
            const saved = await this.#save(room);
            reboundGroups.push(
              this.#finalizeHandoffRebind(
                saved,
                member,
                entry.previousThreadId,
                entry.matchingFlight,
              ),
            );
          } catch (error) {
            this.options.diagnose(error);
            writeFailures.push({
              roomId: room.roomId,
              roomTitle: room.title,
              memberId: member.memberId,
              displayName: member.displayName,
              message: nonBlankErrorMessage(
                error,
                "Failed to update group member binding after handoff.",
              ),
            });
          }
        }
        return { reboundGroups, failures: writeFailures };
      });
    } catch (error) {
      this.options.diagnose(error);
      return {
        reboundGroups: [],
        failures: [
          {
            ...(expected ? { roomId: expected.roomId, memberId: expected.memberId } : {}),
            message: nonBlankErrorMessage(
              error,
              "Failed to update group member bindings after handoff.",
            ),
          },
        ],
      };
    }
  }

  /**
   * Rebind every non-removed group member seat currently pointing at `sourceThreadId`
   * to the freshly handed-off `targetThread`, preserving seat identity, sidebar visibility,
   * unread message cursor, and queued wakes while returning per-room failures explicitly.
   */
  async rebindThreadsForHandoff(input: {
    sourceThreadId: HostThreadId;
    targetThread: {
      threadId: HostThreadId;
      harnessId: HarnessId;
      cwd?: string | undefined;
      sourceCwd?: string | undefined;
    };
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
      rooms =
        input.targetThread.cwd !== undefined
          ? await this.options.store.listGroupRoomsStrict()
          : await this.options.store.listGroupRooms();
    } catch (error) {
      this.options.diagnose(error);
      return {
        reboundGroups: [],
        failures: [
          {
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
      const member = this.#handoffMatchingMember(room, input.sourceThreadId, expected);
      if (member) {
        matchingRooms.push({
          roomId: room.roomId,
          roomTitle: room.title,
          memberId: member.memberId,
          displayName: member.displayName,
        });
      }
    }
    const expectedFailure =
      expected !== undefined &&
      !matchingRooms.some(
        (candidate) =>
          candidate.roomId === expected.roomId && candidate.memberId === expected.memberId,
      )
        ? (() => {
            const expectedRoom = rooms.find((room) => room.roomId === expected.roomId);
            const expectedMember = expectedRoom?.members.find(
              (m) => m.memberId === expected.memberId,
            );
            return {
              roomId: expected.roomId,
              ...(expectedRoom ? { roomTitle: expectedRoom.title } : {}),
              memberId: expected.memberId,
              ...(expectedMember ? { displayName: expectedMember.displayName } : {}),
              message:
                "Group member seat changed during handoff; target session was created without updating the seat.",
            } satisfies ThreadHandoffGroupRebindFailure;
          })()
        : undefined;
    if (input.targetThread.cwd !== undefined) {
      return this.#rebindThreadsForHandoffWithWorkspace(
        input,
        matchingRooms,
        input.targetThread.cwd,
        expectedFailure,
      );
    }
    const reboundGroups: ThreadHandoffReboundGroup[] = [];
    const failures: ThreadHandoffGroupRebindFailure[] = [];
    if (expectedFailure) failures.push(expectedFailure);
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
            const member = this.#handoffMatchingMember(room, input.sourceThreadId, expected);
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
                (m) =>
                  m.status !== "removed" &&
                  m.hostId === undefined &&
                  m.threadId === input.targetThread.threadId,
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
            const { previousThreadId, matchingFlight, nextDeliveredSeq } =
              await this.#handoffDeliveredInfo(room, member);
            replaceSeatThread(member, input.targetThread, { createdByRoom: false });
            member.lastDeliveredSeq = nextDeliveredSeq;
            room.rosterVersion++;
            validateGroupRoster(room);
            const saved = await this.#save(room);
            return {
              ok: true,
              entry: this.#finalizeHandoffRebind(saved, member, previousThreadId, matchingFlight),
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

  /**
   * Target workspace and title for a handoff that will rebind local group seats. Every matching
   * local seat is resolved independently; seats with different effective workspaces reject the
   * handoff before any target Thread is created. Explicit cwd/worktree seats and legacy linked
   * worktrees keep their checkout, other local seats follow the room's current defaultCwd, and
   * the title comes from the expected seat or the first matching seat.
   */
  async resolveHandoffTargetContext(input: {
    sourceThreadId: HostThreadId;
    sourceCwd: string;
    expectedGroupMember?: ThreadHandoffExpectedGroupMember | undefined;
  }): Promise<
    | { cwd?: string; title: string; projectlessWorkspace?: GroupRoom["projectlessWorkspace"] }
    | undefined
  > {
    if (this.#closed) return undefined;
    let rooms: GroupRoom[];
    try {
      rooms = await this.options.store.listGroupRoomsStrict();
    } catch (error) {
      this.options.diagnose(error);
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        `Group handoff could not read group rooms: ${nonBlankErrorMessage(error, "Group rooms are unavailable")}`,
      );
    }
    const expected = input.expectedGroupMember;
    const lockedIds = new Set<string>();
    for (const room of rooms) {
      if (this.#handoffMatchingMember(room, input.sourceThreadId, expected)) {
        lockedIds.add(room.roomId);
      }
    }
    if (expected) lockedIds.add(expected.roomId);
    if (lockedIds.size === 0) return undefined;
    try {
      return await this.#withRoomLocks([...lockedIds].sort(), async () => {
        const seats: Array<{ room: GroupRoom; member: GroupMember; cwd: string; pathKey: string }> =
          [];
        for (const roomSnapshot of rooms) {
          if (!lockedIds.has(roomSnapshot.roomId)) continue;
          let room: GroupRoom | null;
          try {
            room = await this.options.store.getGroupRoomStrict(roomSnapshot.roomId);
          } catch (error) {
            throw new DelegationControlError(
              "DELEGATION_FAILED",
              `Group handoff could not read group room "${roomSnapshot.title}": ${nonBlankErrorMessage(error, "Group room is unavailable")}`,
            );
          }
          if (!room) continue;
          const member = this.#handoffMatchingMember(room, input.sourceThreadId, expected);
          if (!member) continue;
          const workspace = await this.#resolveMemberWorkspace(room, member, input.sourceCwd);
          seats.push({ room, member, ...workspace });
        }
        if (
          expected !== undefined &&
          !seats.some(
            (seat) =>
              seat.room.roomId === expected.roomId && seat.member.memberId === expected.memberId,
          )
        ) {
          throw new DelegationControlError(
            "CONFLICT",
            "This group member's session changed before handoff started. Refresh and try again.",
          );
        }
        if (seats.length === 0) return undefined;
        if (new Set(seats.map((seat) => seat.pathKey)).size > 1) {
          const details = seats
            .map(
              (seat) =>
                `"${seat.room.title}" (${seat.member.displayName}) resolves to '${seat.cwd}'`,
            )
            .join("; ");
          throw new DelegationControlError(
            "CONFLICT",
            `Group handoff workspace conflict: matched group seats resolve to different working directories (${details}). Align the room defaultCwd values or turn off group seat sync.`,
          );
        }
        const titleSeat = expected
          ? seats.find(
              (seat) =>
                seat.room.roomId === expected.roomId && seat.member.memberId === expected.memberId,
            )
          : undefined;
        const targetSeat = titleSeat ?? seats[0]!;
        const projectlessWorkspace =
          targetSeat.room.projectlessWorkspace !== undefined &&
          targetSeat.pathKey === (await resolvePathComparisonKey(targetSeat.room.defaultCwd))
            ? targetSeat.room.projectlessWorkspace
            : undefined;
        return {
          cwd: seats[0]!.cwd,
          title: targetSeat.member.displayName,
          ...(projectlessWorkspace ? { projectlessWorkspace } : {}),
        };
      });
    } catch (error) {
      if (error instanceof DelegationControlError) throw error;
      this.options.diagnose(error);
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        `Group handoff could not read group context: ${nonBlankErrorMessage(error, "Group context is unavailable")}`,
      );
    }
  }

  #seatMember(
    room: GroupRoom,
    target: {
      memberId?: string | undefined;
      memberHandle?: string | undefined;
      memberName?: string | undefined;
    },
    options?: {
      allowDisplayName?: boolean | undefined;
      removedMessage?: string | undefined;
    },
  ): GroupMember {
    const allowDisplayName = options?.allowDisplayName === true;
    if (target.memberId !== undefined) {
      const member = room.members.find((m) => m.memberId === target.memberId);
      if (!member) throw invalid("Group member not found");
      if (member.status === "removed") {
        throw invalid(options?.removedMessage ?? "Cannot rebind a removed group member");
      }
      return member;
    }
    if (target.memberHandle !== undefined) {
      const byHandle = room.members.find(
        (m) => m.handle === target.memberHandle && m.status !== "removed",
      );
      if (byHandle) return byHandle;
      if (allowDisplayName) {
        const byName = this.#seatMemberByName(room, target.memberHandle);
        if (byName) return byName;
      }
      throw invalid(`Unknown group handle @${target.memberHandle}`);
    }
    if (target.memberName !== undefined) {
      if (!allowDisplayName) {
        throw invalid(`Unknown group member name @${target.memberName}`);
      }
      const member = this.#seatMemberByName(room, target.memberName);
      if (!member) throw invalid(`Unknown group member name @${target.memberName}`);
      return member;
    }
    throw invalid("Provide memberId, memberHandle or memberName");
  }

  /** Roster display names are unique among active seats, so a case-insensitive match is stable. */
  #seatMemberByName(room: GroupRoom, name: string): GroupMember | undefined {
    const normalized = name.trim().toLowerCase();
    if (!normalized) return undefined;
    const matches = room.members.filter(
      (m) => m.status !== "removed" && m.displayName.trim().toLowerCase() === normalized,
    );
    if (matches.length > 1) throw invalid(`Ambiguous group member name @${name}`);
    return matches[0];
  }

  /** Reads the room and the seat a rebind names, rejecting a request the room cannot accept. */
  async #rebindSeat(input: {
    roomId: string;
    memberId?: string | undefined;
    memberHandle?: string | undefined;
    threadId: HostThreadId;
    hostId?: RemotePeerHostId | undefined;
    redeliverFrom?: number | undefined;
  }): Promise<{ room: GroupRoom; member: GroupMember }> {
    const room = await this.#room(input.roomId);
    const member = this.#seatMember(room, input);
    if (input.redeliverFrom !== undefined && input.redeliverFrom > room.lastSeq) {
      throw invalid(
        `redeliverFrom (${input.redeliverFrom}) must not exceed room lastSeq (${room.lastSeq})`,
      );
    }
    const targetKey = groupMemberThreadKey(input.hostId, input.threadId);
    if (room.members.some((m) => m.status !== "removed" && memberThreadKey(m) === targetKey)) {
      throw invalid("This Thread is already a member of the room");
    }
    return { room, member };
  }

  async #rebind(input: {
    roomId: string;
    memberId?: string | undefined;
    memberHandle?: string | undefined;
    threadId: HostThreadId;
    hostId?: RemotePeerHostId | undefined;
    redeliverFrom?: number | undefined;
    note?: string | undefined;
  }): Promise<GroupsRebindMemberResult> {
    // A remote target is answered by its owning Peer, which holds the Session. For a local
    // target, decline first what the room and the stored record already reject so an invalid
    // request never opens its Session. Opening it can take a Harness resume and stays outside
    // the room lock; the seat moves only after a full re-check under the lock.
    if (input.hostId === undefined) {
      await this.#lock(input.roomId, async () => {
        await this.#rebindSeat(input);
        if (!(await this.options.getThread(input.threadId, { metadataOnly: true }))) {
          throw new DelegationControlError("THREAD_NOT_FOUND", "Member Thread is unavailable");
        }
      });
      await this.options.verifyThreadSession?.(input.threadId);
    }
    return this.#lock(input.roomId, async () => {
      const { room, member } = await this.#rebindSeat(input);
      let existing: {
        threadId: HostThreadId;
        harnessId: HarnessId;
        cwd?: string | undefined;
        roleSnapshot?: GroupMember["roleSnapshot"];
      } | null;
      if (input.hostId !== undefined) {
        if (!this.options.getRemoteThread) {
          throw new DelegationControlError(
            "UNSUPPORTED",
            "Remote group members are not supported on this Host",
          );
        }
        existing = await this.options.getRemoteThread(input.hostId, input.threadId);
      } else {
        existing = await this.options.getThread(input.threadId);
      }
      if (!existing) {
        throw new DelegationControlError("THREAD_NOT_FOUND", "Member Thread is unavailable");
      }
      return this.#swapSeat(
        room,
        member,
        {
          threadId: existing.threadId,
          harnessId: existing.harnessId,
          ...(input.hostId !== undefined ? { hostId: input.hostId } : {}),
          ...(existing.cwd !== undefined ? { cwd: existing.cwd } : {}),
          ...(existing.roleSnapshot !== undefined ? { roleSnapshot: existing.roleSnapshot } : {}),
        },
        {
          ...(input.redeliverFrom !== undefined ? { redeliverFrom: input.redeliverFrom } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
          // A caller-chosen existing Thread was not created by the room.
          createdByRoom: false,
        },
      );
    });
  }

  /**
   * Moves a seat to `target` Thread and makes its next wake a first wake, so the group rules and
   * the current shared memory are injected again. With `keepCursor` the seat keeps its unread
   * cursor and its queued wake moves to the new Thread; otherwise the seat starts from the current
   * end of the room log, or from `redeliverFrom` when a replay is requested. Rebinding to a
   * caller-chosen Thread surfaces the seat in the sidebar; a reset keeps the user's own
   * visibility choice via `preserveSidebarVisibility`.
   */
  async #swapSeat(
    room: GroupRoom,
    member: GroupMember,
    target: {
      threadId: HostThreadId;
      harnessId: HarnessId;
      hostId?: RemotePeerHostId | undefined;
      cwd?: string | undefined;
      roleSnapshot?: GroupMember["roleSnapshot"];
    },
    options: {
      readonly keepCursor?: boolean;
      readonly preserveSidebarVisibility?: boolean;
      readonly redeliverFrom?: number;
      readonly note?: string;
      /** Whether the room created the target Thread; drives the reclaim marker. */
      readonly createdByRoom?: boolean;
    },
  ): Promise<GroupsRebindMemberResult> {
    const { roomId } = room;
    const previousThreadId = member.threadId;
    const previousKey = memberThreadKey(member);
    const previousHostId = member.hostId;
    replaceSeatThread(member, target, { createdByRoom: options.createdByRoom });
    if (previousHostId !== target.hostId) {
      delete member.formerThreadIds;
      if (target.roleSnapshot !== undefined) {
        member.roleSlug = target.roleSnapshot.slug;
        member.roleSnapshot = target.roleSnapshot;
      } else {
        delete member.roleSlug;
        delete member.roleSnapshot;
      }
    } else if (target.roleSnapshot !== undefined) {
      member.roleSlug = target.roleSnapshot.slug;
      member.roleSnapshot = target.roleSnapshot;
    }
    if (target.hostId !== undefined) member.hostId = target.hostId;
    else delete member.hostId;
    if (target.cwd !== undefined) member.cwd = target.cwd;
    else delete member.cwd;
    const nextKey = memberThreadKey(member);
    if (options.preserveSidebarVisibility !== true) member.showInSidebar = true;
    if (options.keepCursor !== true) {
      delete member.steeredSeqs;
      member.lastDeliveredSeq =
        options.redeliverFrom !== undefined ? options.redeliverFrom - 1 : room.lastSeq;
    }
    member.lastDeliveredPrivate = false;
    if (options.note !== undefined) member.note = options.note;
    room.rosterVersion++;
    validateGroupRoster(room);
    const saved = await this.#save(room);
    this.#bumpMemberBindingGeneration(roomId, member.memberId);
    if (previousHostId !== undefined) {
      this.#releaseRemoteFlight(previousKey, roomId);
    }
    this.#invalidateStickyForRoomMember(roomId, member.memberId, previousKey);
    this.#compactedRoomThreads.delete(roomThreadKey(roomId, previousKey));
    this.#compactedRoomThreads.delete(roomThreadKey(roomId, nextKey));
    this.#excludeUnresolvedCompaction(roomId, previousKey);
    this.#excludeUnresolvedCompaction(roomId, nextKey);
    const carried =
      options.keepCursor === true
        ? this.#carriedWake(roomId, previousKey, member.memberId)
        : undefined;
    this.#clearPending(
      roomId,
      (wake, wakeThreadKey) => wakeThreadKey === previousKey || wake.memberId === member.memberId,
    );
    let awakened = false;
    if (member.status === "active") {
      if (carried !== undefined) {
        this.#enqueue(
          nextKey,
          carried.hop === 0
            ? { ...carried, relayGeneration: this.#relayGeneration(roomId) }
            : carried,
        );
        awakened = true;
      } else if (options.keepCursor !== true && options.redeliverFrom !== undefined) {
        this.#enqueue(nextKey, {
          roomId,
          memberId: member.memberId,
          epoch: room.humanEpoch,
          hop: 0,
          relayGeneration: this.#relayGeneration(roomId),
        });
        awakened = true;
      }
    }
    return {
      room: this.#withRuntimeState(saved),
      member,
      previousThreadId,
      ...(previousHostId !== undefined ? { previousHostId } : {}),
      awakened,
    };
  }

  /**
   * Replaces a member's Thread with a fresh empty one created from the seat's Harness, Role,
   * Model, reasoning effort and Permission Mode, without any handoff summary. Local seats use the
   * room's current defaultCwd unless they own an explicit cwd/worktree or a linked worktree;
   * remote seats keep their remote workspace. A running member is rejected before a Thread is
   * created.
   */
  async #resetMemberLocked(
    room: GroupRoom,
    input: GroupsResetMemberParams | GroupCliResetMemberParams,
  ): Promise<GroupsResetMemberResult> {
    const member = this.#seatMember(room, input, { allowDisplayName: true });
    const previousThreadId = member.threadId;
    const previousKey = memberThreadKey(member);
    if (this.#seatBusy(member)) throw this.#seatBusyError();
    // Pause the seat's Thread across every room for the whole inspect/create/swap window: the
    // room lock above covers this room only, while another room holding the same Thread could
    // otherwise start a Turn on it before the seat moves off.
    const legacyPinned = this.#isLegacyPinnedMember(member);
    const release = this.#pauseSeatThread(previousKey);
    try {
      const config = await this.#inspectIdleSeat(member);
      let threadId: HostThreadId;
      let nextCwd: string | undefined;
      if (member.hostId !== undefined) {
        if (config.error) throw new DelegationControlError("DELEGATION_FAILED", config.error);
        nextCwd = config.cwd ?? member.cwd;
        if (!this.options.createRemoteThread) {
          throw new DelegationControlError(
            "UNSUPPORTED",
            "Remote group members are not supported on this Host",
          );
        }
        // Preserve the seat's original Harness on reset: omit deleted or harness-drifted Roles.
        let resetRoleSlug: string | undefined = member.roleSlug;
        if (resetRoleSlug !== undefined && this.options.getRemoteRole) {
          const currentRole = await this.options
            .getRemoteRole(member.hostId, resetRoleSlug)
            .catch(() => undefined);
          if (currentRole === null || (currentRole && currentRole.harnessId !== member.harnessId)) {
            resetRoleSlug = undefined;
          }
        }
        const buildResetRequest = (roleSlug?: string) => ({
          hostId: member.hostId!,
          harnessId: member.harnessId,
          ...(roleSlug ? { roleSlug } : {}),
          ...(nextCwd ? { cwd: nextCwd } : { projectlessPrompt: room.title || member.displayName }),
          title: member.displayName,
          ...(config.effectiveModel ? { model: formatRoleModel(config.effectiveModel) } : {}),
          ...(config.effectiveThinkingOptionId
            ? { thinkingOptionId: config.effectiveThinkingOptionId }
            : {}),
          ...(config.effectivePermissionModeId
            ? { permissionModeId: config.effectivePermissionModeId }
            : {}),
        });
        let created: Awaited<ReturnType<NonNullable<typeof this.options.createRemoteThread>>>;
        try {
          created = await this.options.createRemoteThread(buildResetRequest(resetRoleSlug));
        } catch (error) {
          if (
            resetRoleSlug !== undefined &&
            error instanceof DelegationControlError &&
            error.code === "ROLE_NOT_FOUND"
          ) {
            created = await this.options.createRemoteThread(buildResetRequest(undefined));
          } else {
            throw error;
          }
        }
        if (created.harnessId !== undefined && created.harnessId !== member.harnessId) {
          throw new DelegationControlError(
            "DELEGATION_FAILED",
            `Remote reset returned Harness '${created.harnessId}' instead of '${member.harnessId}'.`,
          );
        }
        threadId = created.threadId;
        nextCwd = created.cwd ?? nextCwd;
      } else {
        const resetInput = await this.#resetThreadInput(room, member, config);
        nextCwd = resetInput.cwd;
        ({ threadId } = await this.options.createThread(resetInput));
      }
      try {
        if (legacyPinned) member.cwdPinned = true;
        const { room: saved, member: seat } = await this.#swapSeat(
          room,
          member,
          {
            threadId,
            harnessId: member.harnessId,
            ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
            ...(nextCwd !== undefined ? { cwd: nextCwd } : {}),
          },
          {
            keepCursor: true,
            preserveSidebarVisibility: true,
            // The replacement Thread exists because the room created it for this seat.
            createdByRoom: true,
          },
        );
        return { room: saved, member: seat, previousThreadId };
      } catch (error) {
        const code = error instanceof DelegationControlError ? error.code : "DELEGATION_FAILED";
        throw new DelegationControlError(
          code,
          nonBlankErrorMessage(error, "Failed to bind the new member session to the seat."),
          {
            ...(error instanceof DelegationControlError ? error.details : undefined),
            createdThreads: [
              {
                memberIndex: room.members.indexOf(member),
                displayName: member.displayName,
                threadId,
                ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
              },
            ],
          },
        );
      }
    } finally {
      release();
    }
  }

  resetMember(
    input: GroupsResetMemberParams | GroupCliResetMemberParams,
  ): Promise<GroupsResetMemberResult> {
    return this.#lock(input.roomId, async () =>
      this.#resetMemberLocked(await this.#room(input.roomId), input),
    );
  }

  /**
   * `group member reset` entry: with a `callerThreadId` the reset is attributed to that Thread and
   * must satisfy the leader rules; without one the caller is a dispatch-scoped client or the local
   * CLI, which keeps the unrestricted behavior the RPC method already has.
   */
  resetMemberFromCli(
    input: GroupCliResetMemberParams,
    callerThreadId?: string,
  ): Promise<GroupsResetMemberResult> {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      if (callerThreadId !== undefined) this.#authorizeLeaderReset(room, input, callerThreadId);
      return this.#resetMemberLocked(room, input);
    });
  }

  /**
   * Authorizes a managed member session acting as the current group leader to reset one idle
   * non-leader seat of the same room. Runs under the room lock, before any seat state is read or
   * changed, and rejects cross-room callers, non-leaders, muted leaders and self-resets.
   */
  #authorizeLeaderReset(
    room: GroupRoom,
    input: GroupCliResetMemberParams,
    callerThreadId: string,
  ): void {
    const caller = room.members.find(
      (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
    );
    if (!caller) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "The calling Thread is not a member of this room",
      );
    }
    if (room.leaderMemberId === undefined || room.leaderMemberId !== caller.memberId) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Only the active group leader can reset teammate sessions",
      );
    }
    if (caller.status !== "active") {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Muted group leaders cannot reset teammate sessions",
      );
    }
    const member = this.#seatMember(room, input, { allowDisplayName: true });
    if (
      member.memberId === caller.memberId ||
      (member.hostId === undefined && member.threadId === callerThreadId)
    ) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "The group leader cannot reset its own session",
      );
    }
  }

  /** Live Turn state the Host already treats as busy, independent of this room's bookkeeping. */
  #seatBusy(member: GroupMember): boolean {
    const key = memberThreadKey(member);
    return (
      this.#handoffPausedThreads.has(key) ||
      this.#flights.has(key) ||
      Boolean(this.options.activeTurn(key)) ||
      this.options.memberConfig?.isBusy(member.threadId, member.hostId) === true
    );
  }

  #seatBusyError(): DelegationControlError {
    return new DelegationControlError(
      "THREAD_BUSY",
      "Cannot reset this group member while a Turn is still running. Wait for it to finish and try again.",
    );
  }

  /** Inspects the seat under the pause and rejects it if a Turn is still reported as running. */
  async #inspectIdleSeat(member: GroupMember): Promise<InspectedGroupMemberThread> {
    if (!this.options.memberConfig) return {};
    const inspected = await this.options.memberConfig.inspectThread(member);
    if (inspected.running === true) throw this.#seatBusyError();
    return inspected;
  }

  /**
   * Pauses wake dispatch on a seat Thread for every room until the returned release runs. The
   * caller has already rejected a Thread paused by a handoff, so the pause is owned here.
   */
  #pauseSeatThread(threadKey: string): () => void {
    this.#handoffPausedThreads.add(threadKey);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#handoffPausedThreads.delete(threadKey);
      this.threadIdle(threadKey);
    };
  }

  /** Resets every non-removed member in turn; running members are skipped, other failures reported. */
  async resetMembers(input: GroupsResetMembersParams): Promise<GroupsResetMembersResult> {
    const initial = await this.#lock(input.roomId, async () =>
      this.#withRuntimeState(await this.#room(input.roomId)),
    );
    const reset: GroupResetEntry[] = [];
    const skipped: GroupsResetMembersResult["skipped"] = [];
    const failed: GroupsResetMembersResult["failed"] = [];
    let latest = initial;
    for (const member of initial.members) {
      if (member.status === "removed") continue;
      const entry = { memberId: member.memberId, displayName: member.displayName };
      try {
        latest = (await this.resetMember({ roomId: input.roomId, memberId: member.memberId })).room;
        reset.push(entry);
      } catch (error) {
        if (error instanceof DelegationControlError && error.code === "THREAD_BUSY") {
          skipped.push({ ...entry, reason: error.message });
        } else {
          failed.push({
            ...entry,
            message: nonBlankErrorMessage(error, "Failed to reset the member session."),
          });
        }
      }
    }
    // Members reset one at a time, so the last success is not the room as it ended: a trailing
    // skip or failure may follow concurrent writes. Re-read the room, keeping the last known
    // snapshot if it was deleted meanwhile.
    const finalRoom = await this.options.store.getGroupRoom(input.roomId);
    return {
      room: finalRoom ? this.#withRuntimeState(finalRoom) : latest,
      reset,
      skipped,
      failed,
    };
  }

  /**
   * Pre-`cwdPinned` room-created local seats stored their initial explicit cwd on the member.
   * Only a seat whose current Thread is still the room-created one (no previous Threads) proves
   * that cwd was chosen explicitly rather than inherited from an attached, rebound or reset Thread.
   */
  #isLegacyPinnedMember(member: GroupMember): boolean {
    return (
      member.hostId === undefined &&
      member.cwdPinned === undefined &&
      member.threadCreatedByRoom === true &&
      (member.formerThreadIds?.length ?? 0) === 0 &&
      member.cwd !== undefined
    );
  }

  /**
   * Workspace for a local seat. Remote seats keep their remote checkout; explicit cwd/worktree
   * seats, qualifying legacy explicit-cwd seats and legacy linked worktrees keep their current
   * checkout; other local seats follow the room's current defaultCwd.
   */
  async #memberWorkspaceCwd(
    room: GroupRoom,
    member: GroupMember,
    currentCwd: string | undefined,
  ): Promise<string | undefined> {
    if (member.hostId !== undefined) return currentCwd ?? member.cwd;
    if (member.cwdPinned === true) return currentCwd ?? member.cwd ?? room.defaultCwd;
    if (
      currentCwd !== undefined &&
      (await isLinkedGitWorktreeOf(currentCwd, room.defaultCwd, this.options.environment))
    ) {
      return currentCwd;
    }
    if (this.#isLegacyPinnedMember(member)) {
      if (
        currentCwd !== undefined &&
        member.cwd !== undefined &&
        (await isLinkedGitWorktreeOf(currentCwd, member.cwd, this.options.environment))
      ) {
        return currentCwd;
      }
      return member.cwd ?? currentCwd ?? room.defaultCwd;
    }
    return room.defaultCwd;
  }

  async #resolveMemberWorkspace(
    room: GroupRoom,
    member: GroupMember,
    currentCwd: string | undefined,
  ): Promise<{ cwd: string; pathKey: string }> {
    const cwd = (await this.#memberWorkspaceCwd(room, member, currentCwd)) ?? room.defaultCwd;
    const { realPath, key } = await resolvePathComparison(cwd);
    // Adapters may collapse `..` before following symlinks. Keep ordinary aliases intact.
    const hasParentSegment = cwd
      .split(process.platform === "win32" ? /[\\/]/u : "/")
      .includes("..");
    return { cwd: hasParentSegment ? (realPath ?? cwd) : cwd, pathKey: key };
  }

  async #resetThreadInput(
    room: GroupRoom,
    member: GroupMember,
    config: InspectedGroupMemberThread,
  ): Promise<NewGroupThread> {
    if (config.error) throw new DelegationControlError("DELEGATION_FAILED", config.error);
    const { cwd } = await this.#resolveMemberWorkspace(room, member, config.cwd ?? member.cwd);
    const role = member.roleSlug
      ? ((await this.options.getRole(member.roleSlug)) ?? undefined)
      : undefined;
    return {
      harnessId: member.harnessId,
      cwd,
      title: member.displayName,
      ...(role ? { role } : {}),
      ...(config.effectiveModel
        ? { model: formatRoleModel(config.effectiveModel), storedModel: true }
        : {}),
      ...(config.effectiveThinkingOptionId
        ? { thinkingOptionId: config.effectiveThinkingOptionId }
        : {}),
      ...(config.effectivePermissionModeId
        ? { permissionModeId: config.effectivePermissionModeId }
        : {}),
      ...(room.projectlessWorkspace ? { projectlessWorkspace: room.projectlessWorkspace } : {}),
    };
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
        ? room.members.find(
            (m) => m.hostId === undefined && m.threadId === threadId && m.status !== "removed",
          )
        : undefined;
      const isCreator =
        threadId !== undefined &&
        room.createdByThreadId !== undefined &&
        room.createdByThreadId === threadId;
      if (threadId && !member && !isCreator)
        throw new DelegationControlError(
          "FORBIDDEN",
          "The calling Thread is not a member of this room",
        );
      const threadKey = member ? memberThreadKey(member) : undefined;
      const flight = threadKey !== undefined ? this.#flights.get(threadKey) : undefined;
      const hasActiveRoomFlight =
        flight !== undefined &&
        flight.turnId !== undefined &&
        !flight.completing &&
        !flight.steered &&
        flight.wake.roomId === room.roomId;
      if (
        member &&
        threadKey !== undefined &&
        !hasActiveRoomFlight &&
        this.#directInputDetachedThreads.has(threadKey)
      ) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "This Thread is currently in a 1:1 direct chat session and cannot post to the group room. Reply directly in the 1:1 conversation instead; wait for an @mention in the group or a group-initiated turn before posting to the group.",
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
          ...(!threadId && handles.includes("all") ? { mentionAll: true } : {}),
        },
        member,
        flight,
        undefined,
        {
          viaCli: true,
          ...(!member && isCreator && room.createdByThreadId !== undefined
            ? { creatorThreadId: room.createdByThreadId }
            : {}),
        },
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
      input.private === true ||
      (input.attachments?.length ?? 0) > 0
    ) {
      throw invalid("System notices cannot be private, target members, or include attachments");
    }
    const message = await this.#append(room, {
      senderType: "system",
      content: input.content,
      mentionedMemberIds: [],
      hopCount: 0,
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
    });
    const saved = await this.#save(room);
    return { room: this.#withRuntimeState(saved), message, awakenedMemberIds: [] };
  }

  async #publish(
    room: GroupRoom,
    input: GroupsPostMessageParams,
    sender?: GroupMember,
    flight?: Flight,
    sourceTurnId?: string,
    publishOptions?: PublishOptions,
  ) {
    const creatorThreadId = !sender ? publishOptions?.creatorThreadId : undefined;
    const isCreatorAgent = creatorThreadId !== undefined;
    const isAgentSender = Boolean(sender || isCreatorAgent);
    const senderType = isAgentSender ? "agent" : "user";
    const senderKey = sender ? memberThreadKey(sender) : undefined;
    const activeTurn = senderKey !== undefined ? this.options.activeTurn(senderKey) : undefined;
    const matchingFlight =
      flight?.turnId && (sourceTurnId ?? activeTurn) === flight.turnId ? flight : undefined;
    const wake = matchingFlight?.wake;
    const sameFlightRoomAndMember =
      matchingFlight !== undefined &&
      wake?.roomId === room.roomId &&
      wake?.memberId === sender?.memberId;
    const isPrivateUserMessage = !isAgentSender && input.private === true;
    const stickyTarget =
      publishOptions?.viaCli && !flight && senderKey !== undefined
        ? this.#validExplicitStickyTarget(senderKey)
        : undefined;
    const isPrivateStickyCliPost = Boolean(
      stickyTarget !== undefined
        ? stickyTarget.isPrivate &&
            stickyTarget.roomId === room.roomId &&
            stickyTarget.memberId === sender?.memberId
        : publishOptions?.viaCli &&
            !flight &&
            sender !== undefined &&
            senderKey !== undefined &&
            !this.#detachedStickyThreads.has(senderKey) &&
            (await this.#deliveredWindowHasPrivateMessage(room.roomId, sender, senderKey)),
    );
    const isPrivateAgentReply = Boolean(
      sender &&
      (publishOptions?.privateReply ||
        (sameFlightRoomAndMember && matchingFlight.isPrivate) ||
        (publishOptions?.viaCli &&
          flight?.isPrivate &&
          flight.wake.roomId === room.roomId &&
          flight.wake.memberId === sender.memberId &&
          !flight.steered) ||
        isPrivateStickyCliPost),
    );
    const content =
      isAgentSender && !isPrivateAgentReply
        ? canonicalizeAgentGroupMentions(input.content, room.members, sender?.memberId)
        : !isAgentSender && /[@＠]!/u.test(input.content)
          ? canonicalizeAgentGroupMentions(input.content, room.members, undefined, true)
          : input.content;
    const parsed = isPrivateAgentReply
      ? { memberIds: [], mentionAll: false, addressed: false }
      : parseGroupMentions({
          content,
          senderType,
          members: room.members,
          senderMemberId: sender?.memberId,
        });
    const mentionAll = !isAgentSender && (input.mentionAll === true || parsed.mentionAll);
    if (isPrivateUserMessage && mentionAll) {
      throw invalid("Private messages cannot mention @all");
    }
    const active = room.members.filter(
      (m) => m.status === "active" && m.memberId !== sender?.memberId,
    );
    const named = isPrivateAgentReply
      ? new Set<string>()
      : new Set([...parsed.memberIds, ...(input.targetMemberIds ?? [])]);
    const mentioned = isPrivateAgentReply
      ? []
      : active.filter((m) => mentionAll || named.has(m.memberId));
    const hasExplicitTarget = mentionAll || parsed.addressed || input.targetMemberIds !== undefined;
    let replyTargetMember: GroupMember | undefined;
    if (
      !sender &&
      !hasExplicitTarget &&
      input.replyToSeq !== undefined &&
      input.replyWake !== false
    ) {
      const { messages: replied } = await this.options.store.readGroupMessages(room.roomId, {
        fromSeq: input.replyToSeq,
        toSeq: input.replyToSeq,
        limit: 1,
      });
      const repliedMessage = replied[0];
      if (repliedMessage?.senderType === "agent" && repliedMessage.senderMemberId !== undefined) {
        const candidate = active.find((m) => m.memberId === repliedMessage.senderMemberId);
        if (
          candidate &&
          (!isPrivateUserMessage ||
            isGroupMessageVisibleToMember(repliedMessage, candidate.memberId))
        ) {
          replyTargetMember = candidate;
        }
      }
    }
    const privateTargets = isPrivateUserMessage
      ? mentioned.length > 0
        ? mentioned
        : replyTargetMember
          ? [replyTargetMember]
          : []
      : [];
    if (isPrivateUserMessage && privateTargets.length === 0) {
      throw invalid("Private messages must explicitly @mention at least one active member");
    }
    const visibleToMemberIds = isPrivateUserMessage
      ? privateTargets.map((m) => m.memberId)
      : isPrivateAgentReply && sender
        ? [sender.memberId]
        : undefined;
    let targets = isPrivateAgentReply ? [] : isPrivateUserMessage ? privateTargets : mentioned;
    if (
      !isPrivateAgentReply &&
      sender &&
      room.leaderMemberId !== undefined &&
      sender.memberId !== room.leaderMemberId
    ) {
      // In leader mode, non-leader members may only auto-wake the group leader (no peer-to-peer relays).
      targets = targets.filter((m) => m.memberId === room.leaderMemberId);
    }
    if (!isAgentSender && !isPrivateUserMessage && !hasExplicitTarget) {
      targets =
        input.replyToSeq !== undefined && input.replyWake === false
          ? []
          : replyTargetMember !== undefined
            ? [replyTargetMember]
            : room.unmentionedMemberId !== undefined
              ? active.filter((m) => m.memberId === room.unmentionedMemberId)
              : room.unmentionedPolicy === "all"
                ? active
                : room.unmentionedPolicy === "last_speaker"
                  ? active.filter((m) => m.memberId === room.lastSpeakerMemberId)
                  : [];
    }
    if (isAgentSender && !isPrivateAgentReply) {
      if (hasGroupNoReplyDirective(content)) {
        targets = [];
      } else {
        const suppressed = publishOptions?.suppressMemberIds;
        targets = targets.filter(
          (m) =>
            !suppressed?.has(m.memberId) &&
            (parsed.steerMemberIds?.includes(m.memberId) ||
              !this.options.isBlocked?.(memberThreadKey(m))),
        );
      }
    }
    const durationMs =
      sender && matchingFlight !== undefined
        ? Math.max(0, Math.round(performance.now() - matchingFlight.startedAtMs))
        : undefined;
    const hop = sender ? (wake?.hop ?? 0) : 0;
    const epoch = isAgentSender ? (wake?.epoch ?? room.humanEpoch) : room.humanEpoch + 1;
    const currentRelayGeneration = this.#relayGeneration(room.roomId);
    const relayGeneration = isAgentSender
      ? (wake?.relayGeneration ?? currentRelayGeneration)
      : currentRelayGeneration;
    const relayAllowed = isCreatorAgent
      ? !room.relayPaused && this.#relayValid(room.roomId, relayGeneration)
      : !sender ||
        (!isPrivateAgentReply &&
          room.allowAgentMentions &&
          !room.relayPaused &&
          this.#relayValid(room.roomId, relayGeneration) &&
          (wake
            ? wake.roomId === room.roomId && wake.memberId === sender.memberId
            : !flight && Boolean(activeTurn || publishOptions?.stickyReply)));
    const steerIds = new Set(
      input.steer && !isAgentSender ? [input.steer.memberId] : parsed.steerMemberIds,
    );
    if (input.steer && !isAgentSender) {
      const selected = targets.find((m) => m.memberId === input.steer!.memberId);
      if (!selected) throw invalid("Unknown group steer target");
    }
    const maxAgentHops = resolveGroupMaxAgentHops(room);
    const budgetKey = relayBudgetKey(room.roomId, relayGeneration, epoch);
    const usedRelays = isAgentSender ? (this.#relayBudgets.get(budgetKey) ?? 0) : 0;
    const needsWake = (member: GroupMember) =>
      !this.#pending.get(memberThreadKey(member))?.has(roomMemberKey(room.roomId, member.memberId));
    const newRelayTargets = isAgentSender ? targets.filter(needsWake) : targets;
    const hopLimitHit = Boolean(
      isAgentSender && relayAllowed && targets.length && maxAgentHops > 0 && hop >= maxAgentHops,
    );
    const budgetLimitHit = Boolean(
      isAgentSender &&
      relayAllowed &&
      !hopLimitHit &&
      newRelayTargets.length > 0 &&
      maxAgentHops > 0 &&
      usedRelays + newRelayTargets.length > maxAgentHops,
    );
    const breaker = hopLimitHit || budgetLimitHit;
    const resolvedSourceTurnId = sourceTurnId ?? activeTurn ?? undefined;
    const triggerSeq =
      sender && sameFlightRoomAndMember && wake?.triggerSeq !== undefined
        ? wake.triggerSeq
        : undefined;
    const message = await this.#append(room, {
      senderType,
      content,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      mentionedMemberIds: mentioned.map((m) => m.memberId),
      hopCount: hop,
      ...(mentionAll ? { mentionAll: true } : {}),
      ...(visibleToMemberIds !== undefined ? { visibleToMemberIds } : {}),
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
      ...(triggerSeq !== undefined ? { triggerSeq } : {}),
      ...(sender
        ? {
            senderMemberId: sender.memberId,
            senderHandle: sender.handle,
            senderName: sender.displayName,
            senderThreadId: sender.threadId,
            ...(sender.hostId !== undefined ? { senderHostId: sender.hostId } : {}),
            ...(resolvedSourceTurnId !== undefined ? { sourceTurnId: resolvedSourceTurnId } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          }
        : isCreatorAgent
          ? {
              senderName: "Room Creator",
              senderThreadId: creatorThreadId,
            }
          : {}),
    });
    publishOptions?.onAppended?.();
    if (publishOptions?.viaCli && sender && senderKey !== undefined) {
      if (sameFlightRoomAndMember) {
        matchingFlight.cliAppended = true;
      }
      if (resolvedSourceTurnId !== undefined) {
        this.#recordBoundedSet(
          this.#cliPostedTurns,
          roomThreadTurnKey(room.roomId, senderKey, resolvedSourceTurnId),
          MAX_STICKY_DEDUPE_ENTRIES,
        );
      } else {
        this.#recordBoundedSet(
          this.#cliPostedWithoutTurn,
          roomThreadKey(room.roomId, senderKey),
          MAX_STICKY_DEDUPE_ENTRIES,
        );
      }
    }
    if (sender) {
      if (!isPrivateAgentReply) room.lastSpeakerMemberId = sender.memberId;
    } else if (!isCreatorAgent) {
      room.humanEpoch = epoch;
      if (!isPrivateUserMessage) room.relayPaused = false;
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
    let saved = steerIds.size ? await this.#savePostedRoom(room) : await this.#save(room);
    if (breaker) {
      this.#interruptRelays(room.roomId);
    }
    if (!relayAllowed || breaker) targets = [];
    // Re-evaluate pending membership synchronously after all awaits so the charged budget
    // matches the exact set of newly enqueued wakes even if a queued wake was claimed mid-await.
    // If a mid-await claim pushed newly requested wakes past maxAgentHops, trip the same breaker
    // transition (pause room, interrupt relays, and append the limit notice) instead of dropping
    // targets silently.
    if (isAgentSender && targets.length > 0 && maxAgentHops > 0) {
      const currentUsed = this.#relayBudgets.get(budgetKey) ?? 0;
      const remainingBudget = Math.max(0, maxAgentHops - currentUsed);
      const actualNewTargets = targets.filter(needsWake);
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
    const steerResults: Array<{ memberId: string; status: GroupSteerStatus }> = [];
    for (const member of targets) {
      const wake: Wake = {
        roomId: room.roomId,
        memberId: member.memberId,
        ...(sender ? { senderMemberId: sender.memberId } : {}),
        ...(isCreatorAgent ? { byCreator: true } : {}),
        epoch,
        hop: isAgentSender ? hop + 1 : 0,
        relayGeneration,
        triggerSeq: message.seq,
        ...(isPrivateUserMessage ? { private: true } : {}),
      };
      if (steerIds.has(member.memberId)) {
        const extra = isAgentSender && maxAgentHops > 0 && !needsWake(member);
        const used = this.#relayBudgets.get(budgetKey) ?? 0;
        if (!extra || used < maxAgentHops) {
          const status = await this.#trySteer(
            room,
            member,
            message,
            wake,
            input.steer?.expectedTurnId,
          );
          steerResults.push({ memberId: member.memberId, status });
          if (extra) this.#recordRelayBudget(budgetKey, used + 1);
          if (status === "queued") this.#queueSteer(member, wake);
          continue;
        }
        steerResults.push({ memberId: member.memberId, status: "queued" });
      }
      this.#enqueue(memberThreadKey(member), wake);
    }
    return {
      room: this.#withRuntimeState(steerResults.length ? room : saved),
      message,
      ...(steerResults.length ? { steerResults } : {}),
      awakenedMemberIds: targets.map((m) => m.memberId),
    };
  }

  #roomActivities(room: GroupRoom): GroupMemberActivity[] {
    const activities: GroupMemberActivity[] = [];
    for (const member of room.members) {
      if (member.status === "removed") continue;
      const key = memberThreadKey(member);
      if (this.options.isBlocked?.(key)) {
        activities.push({ memberId: member.memberId, state: "blocked" });
        continue;
      }
      if (this.#flights.has(key) || this.options.activeTurn(key)) {
        activities.push({ memberId: member.memberId, state: "working" });
        continue;
      }
      if (this.#pending.get(key)?.has(roomMemberKey(room.roomId, member.memberId))) {
        activities.push({ memberId: member.memberId, state: "queued" });
      }
    }
    return activities;
  }

  #clearPending(roomId: string, clear: (wake: Wake, threadId: string) => boolean) {
    let removedAny = false;
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) {
        if (wake.roomId === roomId && clear(wake, threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          removedAny = true;
        }
      }
      if (!wakes.size) {
        this.#pending.delete(threadId);
        this.#clearRetry(threadId);
      }
    }
    if (removedAny) this.#schedulePendingChanged(roomId);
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

  #scheduleRetry(threadId: string, delayMs: number, interruptedTurnId?: string): void {
    if (this.#closed) return;
    this.#clearRetry(threadId, false);
    const timer = setTimeout(() => {
      this.#retryTimers.delete(threadId);
      if (
        interruptedTurnId &&
        this.#flights.get(threadId)?.turnId === interruptedTurnId &&
        !this.options.activeTurn(threadId)
      ) {
        this.turnCompleted(threadId, interruptedTurnId, () => undefined, { status: "interrupted" });
      }
      this.#pumpThread(threadId, true);
    }, delayMs);
    timer.unref?.();
    this.#retryTimers.set(threadId, timer);
    const wakes = this.#pending.get(threadId);
    if (wakes) for (const wake of wakes.values()) this.#schedulePendingChanged(wake.roomId);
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
    const next = old ? mergeWakes(old, wake) : wake;
    wakes.set(key, next);
    const changed =
      !old ||
      old.hop !== next.hop ||
      old.triggerSeq !== next.triggerSeq ||
      Boolean(old.private) !== Boolean(next.private);
    this.#pending.set(threadId, wakes);
    if (changed && this.#isThreadDeferred(threadId)) this.#schedulePendingChanged(wake.roomId);
  }

  /**
   * The single wake a seat keeps when it moves to another Thread: `claimed` when a Turn already
   * started, otherwise the queued wake that would have run next.
   */
  #carriedWake(
    roomId: string,
    previousThreadId: string,
    memberId: string,
    claimed?: Wake,
  ): Wake | undefined {
    let carried = claimed;
    let anyPrivate = Boolean(claimed?.private);
    for (const [wakeThreadId, wakes] of this.#pending) {
      for (const wake of wakes.values()) {
        if (wake.roomId !== roomId) continue;
        if (wakeThreadId !== previousThreadId && wake.memberId !== memberId) continue;
        if (wake.private) anyPrivate = true;
        if (!carried || preferWake(wake, carried)) carried = { ...wake, memberId };
      }
    }
    return carried ? { ...carried, ...(anyPrivate ? { private: true } : {}) } : undefined;
  }

  threadIdle(threadId: string): void {
    this.#pumpThread(threadId, false);
  }

  #pumpThread(threadId: string, fromRetry: boolean): void {
    // Enqueue also nudges busy Threads. Keep their interrupt timeout until completion.
    if (this.#flights.get(threadId)?.interrupted) return;
    if (!fromRetry && !this.options.activeTurn(threadId)) this.#clearRetry(threadId);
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
    if (wake.hop === 0 || wake.byCreator || room.leaderMemberId === undefined) return true;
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
          (!room.allowAgentMentions && !wake.byCreator) ||
          (maxAgentHops > 0 && wake.hop > maxAgentHops) ||
          !this.#relayPermittedByLeader(room, wake)))
    )
      return null;
    const member = room.members.find(
      (m) =>
        m.memberId === wake.memberId && memberThreadKey(m) === threadId && m.status === "active",
    );
    return member ? { room, member } : null;
  }

  async #restoreClaimed(threadId: string, pending: Wake) {
    const room = await this.options.store.getGroupRoom(pending.roomId);
    if (!room) return;
    const max = resolveGroupMaxAgentHops(room);
    const retained = retainWakes(
      pending,
      (w) =>
        w.hop === 0 ||
        (this.#relayValid(w.roomId, w.relayGeneration) &&
          !room.relayPaused &&
          (room.allowAgentMentions || Boolean(w.byCreator)) &&
          (!max || w.hop <= max) &&
          this.#relayPermittedByLeader(room, w)),
      this.#relayGeneration(room.roomId),
    );
    if (retained && (await this.#eligible(threadId, deliveryWake(retained))))
      this.#keepWake(threadId, retained);
  }

  async #drain(threadId: string) {
    while (!this.#closed && !this.#flights.has(threadId)) {
      if (this.#handoffPausedThreads.has(threadId)) return;
      if (this.options.activeTurn(threadId)) return;
      const wakes = this.#pending.get(threadId);
      const next = wakes && nextWake(wakes);
      if (!wakes || !next) return;
      const [key, pending] = next;
      const stillFirst = () => nextWake(wakes)?.[1] === pending;
      const wake = deliveryWake(pending);
      const prepared = await this.#lock(wake.roomId, async () => {
        if (!stillFirst() || this.#closed) return null;
        const target = await this.#eligible(threadId, wake);
        if (!target) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          this.#schedulePendingChanged(wake.roomId);
          return null;
        }
        const { room, member } = target;
        if (!wake.priority && wake.hop > 0 && this.options.isBlocked?.(threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          this.#schedulePendingChanged(wake.roomId);
          return null;
        }
        if (
          wake.hop > 0 &&
          wake.triggerSeq !== undefined &&
          member.lastDeliveredSeq >= wake.triggerSeq
        ) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          this.#schedulePendingChanged(wake.roomId);
          return null;
        }
        await this.#pendingCompactionSync;
        if (!this.#compactionIndexLoaded && this.#unresolvedCompactions.size > 0) {
          await this.#ensureCompactionIndex();
        }
        if (!this.#compactionIndexLoaded) {
          this.#consumeUnresolvedCompactionForRoom(wake.roomId, threadId);
        }
        const { messages: unread } = await this.options.store.readGroupMessages(wake.roomId, {
          fromSeq: member.lastDeliveredSeq + 1,
        });
        const { messages, supersededBySelfSeq } = wakeMessages(
          unread,
          member,
          threadId,
          pending,
          wake,
        );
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
                  memberThreadKey(m) === threadId &&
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
        const packed = packGroupContextWithImages(activeRoom, activeMember, messages, {
          ...(memoryContent !== undefined
            ? { memory: { version: activeRoom.memoryVersion, content: memoryContent } }
            : {}),
          includeMemory,
          forceRules: compacted,
          activities: this.#roomActivities(activeRoom),
          ...(supersededBySelfSeq !== undefined ? { supersededBySelfSeq } : {}),
        });
        const needsMetadataSync = compacted || activeMember.lastRosterVersion === 0;
        if (packed.unreadMessageCount === 0 && !needsMetadataSync) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          this.#schedulePendingChanged(wake.roomId);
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
          isPrivate: Boolean(wake.private || packed.hasPrivateMessages),
        };
      });
      if (!prepared) {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        continue;
      }
      if (!stillFirst() || this.#closed) continue;
      if (this.#handoffPausedThreads.has(threadId)) return;
      // Claim only at the native send boundary. New posts can cancel or coalesce until then.
      let claimed = false;
      let claimedStopGeneration = this.#stopGeneration(wake.roomId);
      const startedWallMs = this.#nowMs();
      const flight: Flight = {
        wake: { ...wake },
        bindingGeneration: prepared.bindingGeneration,
        stopGeneration: claimedStopGeneration,
        previousDeliveredSeq: prepared.member.lastDeliveredSeq,
        startedAtMs: performance.now(),
        startedWallMs,
        early: new Map(),
        cliPostedContents: [],
        cliAwakenedMemberIds: new Set(),
        ...(prepared.isPrivate ? { isPrivate: true } : {}),
      };
      this.#flights.set(threadId, flight);
      const claimWake = () => {
        if (
          this.#closed ||
          this.#handoffPausedThreads.has(threadId) ||
          this.#stoppingRooms.has(wake.roomId) ||
          (wake.hop > 0 && this.#pausingRelayRooms.has(wake.roomId)) ||
          !stillFirst()
        ) {
          return false;
        }
        if (!wake.priority && wake.hop > 0 && this.options.isBlocked?.(threadId)) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          this.#schedulePendingChanged(wake.roomId);
          return false;
        }
        claimedStopGeneration = this.#stopGeneration(wake.roomId);
        flight.stopGeneration = claimedStopGeneration;
        if (wake.hop === 0) {
          flight.wake.relayGeneration = this.#relayGeneration(wake.roomId);
        }
        wakes.delete(key);
        this.#schedulePendingChanged(wake.roomId);
        claimed = true;
        return true;
      };
      const priorStickyTarget = this.#stickyReplies.get(threadId);
      try {
        let turnId: string | null;
        if (prepared.member.hostId !== undefined) {
          if (!this.options.startRemoteTurn) {
            throw new DelegationControlError(
              "UNSUPPORTED",
              "Remote group members are not supported on this Host",
            );
          }
          turnId = await this.options.startRemoteTurn({
            hostId: prepared.member.hostId,
            threadId: prepared.member.threadId,
            roomId: wake.roomId,
            memberId: wake.memberId,
            context: prepared.context,
            claimWake,
            imagePaths: prepared.imagePaths,
          });
        } else {
          turnId = await this.options.startTurn(
            prepared.member.threadId,
            prepared.context,
            claimWake,
            prepared.imagePaths,
            prepared.member.lastRosterVersion === 0,
          );
        }
        if (!turnId) continue;
        if (prepared.member.hostId !== undefined && flight.interrupted) {
          this.options.cancelRemoteMonitor?.(threadId);
          continue;
        }
        this.#clearRetry(threadId, true);
        flight.turnId = turnId;
        if (flight.pendingSteerTurnIds?.has(turnId)) {
          flight.steered = true;
          this.#detachStickyState(threadId);
        }
        delete flight.pendingSteerTurnIds;
        if (
          !this.#closed &&
          !flight.steered &&
          !flight.interrupted &&
          !this.#stoppingRooms.has(wake.roomId) &&
          this.#stopGeneration(wake.roomId) === claimedStopGeneration &&
          this.#memberBindingGeneration(wake.roomId, wake.memberId) === prepared.bindingGeneration
        ) {
          const turnTarget: StickyReplyTarget = {
            roomId: wake.roomId,
            memberId: wake.memberId,
            bindingGeneration: prepared.bindingGeneration,
            stopGeneration: claimedStopGeneration,
            turnId,
            ...(flight.isPrivate ? { isPrivate: true } : {}),
          };
          if (prepared.member.hostId === undefined) {
            this.#bindStickyReply(threadId, turnTarget);
          } else {
            this.#detachedStickyThreads.delete(threadId);
            this.#recentRemoteTurns.delete(threadId);
            this.#recentRemoteTurns.set(threadId, turnTarget);
            while (this.#recentRemoteTurns.size > MAX_STICKY_REPLIES) {
              const oldest = this.#recentRemoteTurns.keys().next().value;
              if (oldest === undefined) break;
              this.#recentRemoteTurns.delete(oldest);
            }
          }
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
              m.memberId === wake.memberId &&
              memberThreadKey(m) === threadId &&
              m.status !== "removed",
          );
          if (!room || !member) return;
          recordWakeDelivery(member, wake, prepared.room.lastSeq);
          member.lastDeliveredPrivate = prepared.isPrivate;
          member.lastRosterVersion = prepared.room.rosterVersion;
          if (prepared.memoryDelivered) {
            member.lastMemoryVersion = prepared.room.memoryVersion;
          }
          await this.#save(room);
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
              await this.#restoreClaimed(threadId, pending);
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
          if (!flight.turnId && stillFirst()) {
            wakes.delete(key);
            this.#clearTransientRetryForWake(threadId, key);
            this.#schedulePendingChanged(wake.roomId);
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
              await this.#restoreClaimed(threadId, pending);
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
        if (!flight.turnId && wakes.get(key) === pending) {
          wakes.delete(key);
          this.#clearTransientRetryForWake(threadId, key);
          this.#schedulePendingChanged(wake.roomId);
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

  markTurnInterrupted(
    threadId: string,
    turnId?: string,
    options?: { readonly issuedAtMs?: number },
  ): void {
    const flight = this.#flights.get(threadId);
    if (!flight) return;
    if (turnId !== undefined && flight.turnId !== undefined) {
      if (flight.turnId !== turnId) return;
    } else if (options?.issuedAtMs !== undefined && flight.startedWallMs > options.issuedAtMs) {
      return;
    }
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

  #releaseRemoteFlight(threadKey: string, roomId?: string): void {
    if (!threadKey.includes("\0")) return;
    const flight = this.#flights.get(threadKey);
    if (!flight) {
      if (roomId === undefined) {
        this.options.cancelRemoteMonitor?.(threadKey);
      }
      return;
    }
    if (roomId !== undefined && flight.wake.roomId !== roomId) return;
    this.options.cancelRemoteMonitor?.(threadKey);
    flight.interrupted = true;
    if (flight.turnId !== undefined && !flight.completing) {
      this.#flights.delete(threadKey);
      this.#drainEarlyTurnNotifications(threadKey, flight.early);
      this.threadIdle(threadKey);
    }
  }

  /**
   * Serializes local Thread binding writes (create/addMember) against cross-room shared checks
   * and archive/discard cleanup. Always acquired after any single room lock, in sorted Thread ID
   * order, so lock acquisition is acyclic.
   */
  #withThreadBindingLock<T>(threadIds: readonly string[], work: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(threadIds)].sort();
    const acquire = (index: number): Promise<T> => {
      const threadId = sorted[index];
      if (threadId === undefined) return work();
      const previous = this.#threadBindingLocks.get(threadId) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => current);
      this.#threadBindingLocks.set(threadId, tail);
      return previous
        .then(() => acquire(index + 1))
        .finally(() => {
          release();
          if (this.#threadBindingLocks.get(threadId) === tail) {
            this.#threadBindingLocks.delete(threadId);
          }
        });
    };
    return acquire(0);
  }

  /**
   * Authoritative cross-room binding check: reads every persisted room strictly when supported,
   * so a Thread still bound by another room's active member stays kept even when that room lives
   * in a shared MappingStore behind a different GroupRoomHost instance. A read failure keeps the
   * Thread.
   */
  async #threadStillBoundElsewhere(threadKey: string, strict = false): Promise<boolean> {
    let rooms: GroupRoom[];
    try {
      rooms =
        strict && this.options.store.listGroupRoomsStrict
          ? await this.options.store.listGroupRoomsStrict()
          : await this.options.store.listGroupRooms();
    } catch (error) {
      this.options.diagnose(error);
      return true;
    }
    return rooms.some((room) =>
      room.members.some(
        (member) => member.status !== "removed" && memberThreadKey(member) === threadKey,
      ),
    );
  }

  #releaseRemoteRoomFlights(roomId: string): void {
    this.options.cancelRemoteRoomMonitors?.(roomId);
    for (const [threadKey, flight] of [...this.#flights]) {
      if (!threadKey.includes("\0") || flight.wake.roomId !== roomId) continue;
      flight.interrupted = true;
      if (flight.turnId !== undefined && !flight.completing) {
        this.#flights.delete(threadKey);
        this.#drainEarlyTurnNotifications(threadKey, flight.early);
        this.threadIdle(threadKey);
      }
    }
  }

  releaseFlights(predicate: (threadId: string) => boolean): void {
    for (const [threadId, flight] of this.#flights) {
      if (flight.completing || !predicate(threadId)) continue;
      this.#flights.delete(threadId);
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
      }
      return;
    }
    if (!flight.turnId) {
      flight.early.set(turnId, { finalText, details });
      this.threadIdle(threadId);
      return;
    }
    if (flight.turnId !== turnId || flight.completing) return;
    this.#clearRetry(threadId);
    flight.completing = true;
    let notified = false;
    let published = false;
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
        // A silent completion does not publish a message to invalidate cached steerTargets.
        if (!published) this.#schedulePendingChanged(flight.wake.roomId);
        this.threadIdle(threadId);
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

  async #deliveredWindowHasPrivateMessage(
    roomId: string,
    member: GroupMember,
    threadId: string,
  ): Promise<boolean> {
    if (member.lastDeliveredPrivate !== undefined) {
      return member.lastDeliveredPrivate;
    }
    if (member.lastDeliveredSeq <= 0) return false;
    const { messages } = await this.options.store.readGroupMessages(roomId, {
      toSeq: member.lastDeliveredSeq,
    });
    let seenNonSelf = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.senderType === "system") continue;
      if (!isGroupMessageVisibleToMember(msg, member.memberId)) continue;
      const sameThread =
        msg.senderThreadId !== undefined &&
        groupMemberThreadKey(msg.senderHostId, msg.senderThreadId) === threadId;
      if (sameThread || msg.senderMemberId === member.memberId) {
        if (seenNonSelf) {
          break;
        }
        if (msg.visibleToMemberIds !== undefined) {
          return true;
        }
        continue;
      }
      seenNonSelf = true;
      if (msg.visibleToMemberIds !== undefined) {
        return true;
      }
    }
    return false;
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
    const member = room.members.find(
      (m) => memberThreadKey(m) === threadId && m.status !== "removed",
    );
    if (
      !member ||
      member.hostId !== undefined ||
      member.status !== "active" ||
      member.showInSidebar !== false ||
      (member.lastDeliveredSeq <= 0 && member.lastRosterVersion <= 0)
    ) {
      return null;
    }
    const isPrivate = await this.#deliveredWindowHasPrivateMessage(room.roomId, member, threadId);
    return {
      roomId: room.roomId,
      memberId: member.memberId,
      bindingGeneration: this.#memberBindingGeneration(room.roomId, member.memberId),
      stopGeneration: this.#stopGeneration(room.roomId),
      ...(isPrivate ? { isPrivate: true } : {}),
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
          (m) =>
            m.memberId === target.memberId &&
            memberThreadKey(m) === threadId &&
            m.status === "active",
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
            (msg) =>
              msg.senderThreadId !== undefined &&
              groupMemberThreadKey(msg.senderHostId, msg.senderThreadId) === threadId &&
              msg.sourceTurnId === turnId,
          )
        ) {
          return "published";
        }
        const isPrivateReply = isFallback
          ? await this.#deliveredWindowHasPrivateMessage(room.roomId, sender, threadId)
          : Boolean(target.isPrivate);
        await this.#publish(room, { roomId: target.roomId, content }, sender, undefined, turnId, {
          stickyReply: true,
          ...(isPrivateReply ? { privateReply: true } : {}),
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
    if (input.flight?.interrupted || input.flight?.steered) return false;
    return this.#lock(input.roomId, async () => {
      if (
        this.#closed ||
        input.flight?.interrupted ||
        input.flight?.steered ||
        this.#stoppingRooms.has(input.roomId) ||
        this.#stopGeneration(input.roomId) !== input.stopGeneration ||
        this.#memberBindingGeneration(input.roomId, input.memberId) !== input.bindingGeneration
      ) {
        return false;
      }
      const room = await this.options.store.getGroupRoom(input.roomId);
      const member = room?.members.find(
        (m) =>
          m.memberId === input.memberId &&
          memberThreadKey(m) === input.threadId &&
          m.status !== "removed",
      );
      if (!room || !member) return false;
      const displayName = member.displayName.trim() || member.handle || "Member";
      const isPrivate =
        input.flight !== undefined
          ? Boolean(input.flight.isPrivate)
          : await this.#deliveredWindowHasPrivateMessage(room.roomId, member, input.threadId);
      await this.#append(room, {
        senderType: "system",
        content: formatMemberFailureNotice(displayName, input.rawReason),
        mentionedMemberIds: [],
        hopCount: input.hopCount,
        ...(isPrivate ? { visibleToMemberIds: [input.memberId] } : {}),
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
      if (flight.interrupted || flight.steered) {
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
      if (flight.interrupted || flight.steered || !appended) {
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
    if (flight.interrupted || flight.steered) {
      const hasCliPost = Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
      emit(!hasCliPost);
      return;
    }
    const raw = await finalText(await flight.steering?.confirmed());
    const primary = typeof raw === "string" ? raw : raw?.text;
    const commentaryFallback = typeof raw === "string" ? undefined : raw?.commentaryFallback;
    const trailingNoReply = typeof raw === "string" ? false : raw?.trailingNoReply === true;
    const hasPrimary = Boolean(primary?.trim());
    if (this.#closed) return;
    const posted = await this.#lock(roomId, async () => {
      this.#cliPostedWithoutTurn.delete(roomThreadKey(roomId, threadId));
      const hasCliPost = Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
      if (flight.interrupted || flight.steered) {
        return hasCliPost;
      }
      if (hasPrimary && (isGroupNoReply(primary!) || (hasCliPost && trailingNoReply))) {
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
        (m) => m.memberId === memberId && memberThreadKey(m) === threadId && m.status !== "removed",
      );
      if (!room || !sender) return hasCliPost;
      let content: string | undefined = hasPrimary ? primary : undefined;
      if (content === undefined) {
        // Rescue commentary-only turns only when no CLI post was sent, relays are active,
        // and the commentary explicitly @mentions an eligible unblocked teammate to continue a relay.
        if (
          flight.isPrivate ||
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
          return (
            target !== undefined &&
            (parsed.steerMemberIds?.includes(id) ||
              !this.options.isBlocked?.(memberThreadKey(target)))
          );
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
        ...(flight.isPrivate ? { privateReply: true } : {}),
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
