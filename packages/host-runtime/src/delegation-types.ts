import type { WatchSetSnapshot } from "./delegation-watch-set.js";
import type { ThreadExportInput, ThreadExportResult } from "./delegation-thread-export.js";
import type { DelegationWorktree } from "./delegation-worktree.js";
import type { GroupCliApi } from "./group-cli.js";
import type { ScheduleCliApi } from "./schedule-cli.js";
import type {
  SidebarBrowserControlApi,
  SidebarBrowserThreadMetadata,
} from "./sidebar-browser-bridge-client.js";
import type { ArtifactsCliApi } from "./artifacts/control-routes.js";
import type { UiCardsCliApi } from "./ui-cards-control-routes.js";
import type { JsonObject, JsonValue, RoutedHarnessId } from "@codexhost/protocol-core";
import type {
  HarnessAccountInspectResult,
  PeerDelegationHostsResult,
  SessionsRecycleResult,
  ThreadScheduleRef,
} from "@codexhost/shared-contracts";
import type {
  HarnessInspection,
  HarnessModelRef,
  HarnessSessionState,
  HarnessThinkingOptionId,
} from "@codexhost/harness-adapter";

export const DELEGATION_RUNTIME_ENDPOINT_ENV = "CODEXHOST_RUNTIME_ENDPOINT";
export const DELEGATION_RUNTIME_TOKEN_ENV = "CODEXHOST_RUNTIME_TOKEN";
export const DELEGATION_CLI_PATH_ENV = "CODEXHOST_CLI_PATH";
/** Node for the Launcher's delegation CLI in npm installations; read only by the Launcher. */
export const DELEGATION_CLI_NODE_PATH_ENV = "CODEXHOST_CLI_NODE_PATH";
export const DELEGATION_THREAD_ID_ENV = "CODEXHOST_THREAD_ID";
/** An external client token from `codexhost client add`, used when no Host connection is provided. */
export const EXTERNAL_CLIENT_TOKEN_ENV = "CODEXHOST_CLIENT_TOKEN";
export const EXTERNAL_CLIENT_TOKEN_FILE_ENV = "CODEXHOST_CLIENT_TOKEN_FILE";
/** Port of the external client listener; `off` disables it. */
export const EXTERNAL_CLIENT_PORT_ENV = "CODEXHOST_EXTERNAL_CLIENT_PORT";
/**
 * Native Codex shares one app-server across Threads, so the Host cannot set
 * CODEXHOST_THREAD_ID per Thread; Codex exports the calling Thread here instead.
 */
export const NATIVE_CODEX_THREAD_ID_ENV = "CODEX_THREAD_ID";
/** Default watch expiry; callers adjust it with --timeout-ms. */
export const DEFAULT_WATCH_TIMEOUT_MS = 29 * 60_000;
/** Default `thread wait` budget; callers adjust it with --timeout-ms. */
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
/** Default `thread list` page size and ordering. */
export const DEFAULT_LIST_LIMIT = 25;
export const DEFAULT_LIST_SORT = "created-desc";

export type DelegationCallerAuthContext =
  | { readonly kind: "external-client"; readonly client: string }
  | { readonly kind: "agent"; readonly boundThreadId?: string };

/**
 * Private side-table attaching Host-verified caller auth context to an input object without
 * mutating its keys or shape. JSON HTTP payloads can never populate this WeakMap.
 */
const callerAuthContexts = new WeakMap<object, DelegationCallerAuthContext>();

export function attachCallerAuthContext<T extends object>(
  value: T,
  context: DelegationCallerAuthContext | undefined,
): T {
  if (context) callerAuthContexts.set(value, context);
  return value;
}

export function getCallerAuthContext(
  value: object | undefined,
): DelegationCallerAuthContext | undefined {
  return value ? callerAuthContexts.get(value) : undefined;
}

export interface PersistedDelegationLookup {
  delegationId: string;
  parentHostThreadId: string;
  childHostThreadId: string;
  targetHarnessId: RoutedHarnessId;
  status: DelegationThreadStatus;
  taskDigest: string;
  cwd?: string;
  title?: string;
}

export type DelegationThreadStatus =
  "creating" | "running" | "completed" | "failed" | "interrupted";

export type DelegationResultAvailability = "pending" | "available" | "unavailable";

export interface DelegationMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  phase?: "final";
}

export interface DelegationMessageTurn {
  turnId: string | null;
  turnNumber: number;
  status: DelegationThreadStatus;
  messages: DelegationMessage[];
}

export interface DelegationProgress {
  id: string;
  turnId: string;
  text: string;
}

/**
 * One Question request the Host is waiting to answer. It is reported by
 * `thread read`, so a caller can answer it without registering a watch, and it
 * uses the same Question contract the Harness Adapter reported.
 */
export interface DelegationPendingQuestion {
  /** Opaque Host request identity accepted by `thread answer --interaction`, not an Adapter ID. */
  interactionId: string;
  kind: "requestUserInput" | "requestUserInputAsync";
  /** Turn that asked the question; asynchronous questions do not pause it. */
  turnId: string;
  expiresAt?: string;
  /** Original request params, or one native async question with its source identity. */
  request: JsonObject;
}

export interface DelegationThreadSnapshot {
  hostId?: string;
  threadId: string;
  harnessId: RoutedHarnessId;
  cwd?: string;
  title?: string;
  /** Role identity captured at Thread creation; omitted when the Thread has no Role. */
  roleSlug?: string;
  roleName?: string;
  status: DelegationThreadStatus;
  turn: { turnId: string; status: DelegationThreadStatus } | null;
  progress: DelegationProgress[];
  result: {
    availability: DelegationResultAvailability;
    text?: string;
    message?: string;
  };
  /** Status (and final text/error) of requested historical Turns in the same read as the current Turn. */
  matchedTurns?: {
    turnId: string;
    status: DelegationThreadStatus;
    text?: string;
    errorMessage?: string;
  }[];
  turns?: DelegationMessageTurn[];
  totalTurns?: number;
  /** Inclusive absolute Turn numbers; null when the range contains no Turns. */
  from?: number | null;
  to?: number | null;
  /** Omitted when the Thread carries no references. */
  refs?: string[];
  /** Empty when the Thread has no unanswered questions. */
  pendingQuestions?: DelegationPendingQuestion[];
}

export interface DelegationStartInput {
  /** Internal caller context for hop checks; not forwarded to remote Hosts. */
  callerThreadId?: string;
  /** Target Host identity (e.g. `remote-peer:<peerId>`); omit or `"local"` for this Host. */
  hostId?: string;
  /** SSH execution Host assigned by the Registry for a local Delegation. */
  sourceHostId?: string;
  harnessId?: RoutedHarnessId;
  roleSlug?: string;
  task: string;
  /** Short display name; the full task remains the initial message. */
  taskName?: string;
  cwd?: string;
  /** New Git branch prepared on the execution Host (forwarded to B for remote peer starts). */
  worktree?: string;
  /** Base Git ref for `worktree` (forwarded to B for remote peer starts). */
  base?: string;
  parentThreadId?: string;
  requestId?: string;
  model?: HarnessModelRef | string;
  officialModelArgument?: string;
  thinkingOptionId?: HarnessThinkingOptionId;
  /** Optional explicit Permission Mode; omitted keeps unattended-full-access delegation defaults. */
  permissionModeId?: string;
  /** Optional sidebar visibility hint persisted on newly created External Threads. */
  showInSidebar?: boolean;
  /** Optional schedule provenance persisted on newly created External Threads. */
  scheduleRef?: ThreadScheduleRef;
  /** Absolute URIs of where the work came from; children inherit them. */
  refs?: string[];
}

export interface HarnessInspectInput {
  callerThreadId?: string;
  hostId?: string;
  harnessId: RoutedHarnessId;
  cwd?: string;
  refresh?: boolean;
  credentialAccess?: "allow" | "retry";
  /** Calling Thread; an official parent cannot inspect a Harness Desktop must not present. */
  parentThreadId?: string;
}

export interface HarnessListInput {
  callerThreadId?: string;
  hostId?: string;
  /** Calling Thread; an official parent cannot list a Harness Desktop must not present. */
  parentThreadId?: string;
}

export interface HarnessInspectResult {
  hostId?: string;
  harnessId: RoutedHarnessId;
  inspection: HarnessInspection;
}

export interface HarnessListResult {
  hostId?: string;
  harnesses: RoutedHarnessId[];
}

export interface DelegationConfigurationResult {
  requested?: { model?: HarnessModelRef; thinkingOptionId?: HarnessThinkingOptionId };
  effective?: Pick<
    HarnessSessionState,
    "effectiveModel" | "resolvedModelLabel" | "effectiveThinkingOptionId"
  >;
}

export interface DelegationStartResult {
  hostId?: string;
  delegationId: string;
  threadId: string;
  turnId: string;
  harnessId: RoutedHarnessId;
  deepLink: string;
  status: DelegationThreadStatus;
  cwd?: string;
  title?: string;
  parentThreadId?: string;
  configuration?: DelegationConfigurationResult;
  /** References the child carries, inherited ones first; omitted when there are none. */
  refs?: string[];
  /** Present when `delegate start` registers a watch (default in managed sessions, or explicit `--watch true`). */
  watch?: ThreadWatchResult | { state: "notRegistered"; reason: string };
  /** Present when start prepared an isolated Git checkout. */
  worktree?: DelegationWorktree;
  next: { read: string; wait: string };
}

/** In-process marker for queued watch/mailbox delivery; never accepted from JSON requests. */
export const AUTOMATIC_THREAD_DELIVERY = Symbol("automaticThreadDelivery");

export interface ThreadSendInput {
  [AUTOMATIC_THREAD_DELIVERY]?: true;
  callerThreadId?: string;
  hostId?: string;
  /** SSH execution Host assigned by the Registry for an authorized same-Host send. */
  sourceHostId?: string;
  threadId: string;
  message: string;
  /**
   * Stop the current Turn and confirm idle before sending; preserve existing watches. The
   * registry sends with it after the stop, so the message goes ahead of queued follow-ups.
   */
  interrupt?: boolean;
  /** Use the existing steering operation when running; idle Threads start a Turn. */
  steer?: boolean;
}

/** The message started a Turn, or steered into the running one. */
export interface ThreadSendResult {
  hostId?: string;
  threadId: string;
  turnId: string;
  harnessId: RoutedHarnessId;
  status: "running";
  /** Present only for mailbox sends. */
  delivery?: "started";
  /** Present only when send also requested a watch, in the same shape as delegate start. */
  watch?: DelegationStartResult["watch"];
  next: { read: string; wait: string };
}

/**
 * `thread send --mailbox`: a busy Thread keeps the message instead of returning THREAD_BUSY, and
 * everything waiting for it is delivered as one Turn once it is free. Local only, like watches.
 */
export interface ThreadMailInput {
  /** Sender named by the CLI; Host-verified caller identity takes precedence. */
  callerThreadId?: string;
  threadId: string;
  message: string;
  /** Optional deduplication key; pending undelivered mailbox entries with the same key coalesce in place. */
  dedupeKey?: string;
  /** Deliver as a direct 1:1 send (detaching sticky group reply) rather than an automatic watch notification. */
  directDelivery?: true;
  /** Mark the delivered Turn as schedule-originated so it cannot recursively mutate schedules. */
  scheduleOriginated?: true;
  /** Watch the Turn that delivers this message, notifying this Thread or client. */
  watch?: { notifyThreadId: string; timeoutMs: number };
}

/** A mailbox send to a busy Thread: the message waits and is delivered when the Thread is free. */
export interface ThreadSendMailboxResult {
  hostId?: string;
  threadId: string;
  harnessId: RoutedHarnessId;
  /** The recipient's status when the message was kept. */
  status: DelegationThreadStatus;
  delivery: "mailbox";
  /** True when the message coalesced into an existing undelivered mailbox entry with the same dedupeKey. */
  coalesced?: boolean;
  /** Number of updates merged into this mailbox entry when deduplicated. */
  coalescedCount?: number;
  /** Present when a watch was requested; it is registered once the message is delivered. */
  watch?:
    | { state: "afterDelivery"; notifyThreadId: string; timeoutMs: number }
    | { state: "notRegistered"; reason: string };
  next: { read: string; wait: string };
}

export interface ThreadCancelInput {
  callerThreadId?: string;
  hostId?: string;
  threadId: string;
}

export interface ThreadCancelResult {
  hostId?: string;
  threadId: string;
  turnId: string | null;
  harnessId: RoutedHarnessId;
  cancelled: boolean;
}

export interface ThreadRenameInput {
  threadId: string;
  title: string;
}

export interface ThreadRenameResult {
  threadId: string;
  harnessId: RoutedHarnessId;
  title: string;
}

export interface ThreadReadInput {
  /** Internal caller context from the CLI; not forwarded to another Host. */
  callerThreadId?: string;
  /** Explicit Desktop Host identity; never inferred from the Thread ID. */
  hostId?: string;
  threadId: string;
  /** Additional Turn statuses requested by a watch observation. */
  watchTurnIds?: string[];
  view: "result" | "messages";
  from?: number;
  to?: number;
}

export interface ThreadWaitInput extends ThreadReadInput {
  timeoutMs: number;
}

export interface ThreadAnswerInput {
  callerThreadId?: string;
  hostId?: string;
  threadId: string;
  /** Interaction ID reported by `thread read` in `pendingQuestions`. */
  interactionId: string;
  /** Existing requestUserInput result, or { answer: string } for a native async question. */
  result: JsonValue;
}

export interface ThreadAnswerResult {
  hostId?: string;
  threadId: string;
  interactionId: string;
  turnId: string;
  harnessId: RoutedHarnessId;
  /** Reply submission receipt; read the Thread for its actual execution state. */
  status: "running";
  next: { read: string; wait: string };
}

export interface ThreadListInput {
  callerThreadId?: string;
  hostId?: string;
  cwd?: string;
  /** Threads whose workspace is this directory or below it, across worktrees. */
  cwdPrefix?: string;
  parentThreadId?: string;
  /** Threads an external client started without a parent Thread. */
  client?: string;
  /** Threads that carry this reference. */
  ref?: string;
  limit: number;
  cursor?: string;
  sort:
    | "created-asc"
    | "created-desc"
    | "updated-asc"
    | "updated-desc"
    | "recency-asc"
    | "recency-desc";
}

export interface DelegationThreadListItem {
  hostId?: string;
  threadId: string;
  harnessId: RoutedHarnessId;
  deepLink: string;
  status: DelegationThreadStatus;
  cwd?: string;
  title?: string;
  /** Role identity captured at Thread creation; omitted when the Thread has no Role. */
  roleSlug?: string;
  roleName?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Set by native rows; recency-* sorts order by it, falling back to updatedAt. */
  recencyAt?: string;
  refs?: string[];
  /** Thread that delegated this one: the Delegation parent, else native Codex's own parent. */
  parentThreadId?: string;
  /** Workspace listing only: the Thread's current Model and Thinking selection. */
  model?: string;
  thinking?: string;
  /** Workspace listing of a running Thread only: Turns so far, including the running one. */
  turnCount?: number;
  /** Workspace listing of a running Thread only: when the running Turn started. */
  turnStartedAt?: string;
}

export interface DelegationThreadListResult {
  hostId?: string;
  threads: DelegationThreadListItem[];
  nextCursor: string | null;
}

export interface ThreadWatchInput {
  /** Internal caller context for 1-hop verification on remote Peer watches. */
  callerThreadId?: string;
  hostId?: string;
  /** Thread observed until it stops. */
  threadId: string;
  /** Thread that receives the single notification. */
  notifyThreadId: string;
  timeoutMs: number;
  /** Pending Question interaction IDs this watch ignores. */
  skipQuestions?: string[];
}

export type ThreadWatchOutcome =
  | "completed"
  | "failed"
  | "interrupted"
  /** The Thread is running but waiting for an answer. */
  | "needsInput"
  /** The Thread was still running when the watch expired. */
  | "timedOut"
  /** Reads kept failing, so the state of the Thread is unknown. */
  | "unreadable"
  | "notFound";

export interface ThreadWatchResult {
  hostId?: string;
  threadId: string;
  notifyThreadId: string;
  /**
   * `alreadyTerminal` and `alreadyNeedsInput` do not register a new watch.
   */
  state: "watching" | "alreadyTerminal" | "alreadyNeedsInput";
  status: DelegationThreadStatus;
  timeoutMs: number;
  /** Effective list for a watching result, omitted when empty. */
  skipQuestions?: string[];
  /** Present for `alreadyNeedsInput`, so the caller can answer without re-reading. */
  pendingQuestions?: DelegationPendingQuestion[];
}

export interface ThreadWatchEntry {
  hostId?: string;
  threadId: string;
  notifyThreadId: string;
  state: "watching" | "pendingDelivery" | "undeliverable";
  outcome?: ThreadWatchOutcome;
  /** Turn that reached the reported outcome, when the Thread reported one. */
  turnId?: string;
  /** Question request that reported `needsInput`. */
  interactionId?: string;
  /** Present for `undeliverable`. */
  reason?: string;
  registeredAt: string;
  /** Current title, or the last observed title when the Thread cannot be read. */
  taskName?: string;
  /** Current Thread status; omitted when the Thread cannot be read. */
  threadStatus?: DelegationThreadStatus;
  /** Elapsed time since registration, including Host downtime. */
  watchedForMs?: number;
  /**
   * Present for a mailbox message instead of a watch: `threadId` and `notifyThreadId` are both
   * the recipient, and the entry is `pendingDelivery` or `undeliverable` from the start.
   */
  message?: string;
  /** Mailbox message sender: a Thread ID or `client:<name>`; absent when unidentified. */
  from?: string;
  /** Optional deduplication key for coalescing pending mailbox updates. */
  dedupeKey?: string;
  /** Number of updates merged into this mailbox entry. */
  coalescedCount?: number;
}

export interface ThreadWatchListResult {
  watches: ThreadWatchEntry[];
  watchSets?: WatchSetSnapshot[];
}

/** `thread unwatch`: stop notifying a Thread, for example when a successor takes over its work. */
export interface ThreadUnwatchInput {
  /** Thread whose notifications are removed. */
  notifyThreadId: string;
  /** Only the watch on this Thread; otherwise every watch notifying `notifyThreadId`. */
  threadId?: string;
}

export interface ThreadUnwatchResult {
  notifyThreadId: string;
  threadId?: string;
  /**
   * Watches removed, by their state then. `afterDelivery` is a mailbox message the notified
   * Thread sent with a watch: the message is still delivered, only its watch is removed.
   */
  removed: {
    threadId: string;
    state: ThreadWatchEntry["state"] | "afterDelivery";
  }[];
  /** Notifications already being sent; they cannot be withdrawn. */
  inFlight: { threadId: string }[];
}

/**
 * Opt-in, one-shot notifications when a watched Thread stops. Separate from
 * DelegationControlApi so Host sessions keep implementing only the per-Thread
 * operations.
 */
export interface ThreadWatchAllInput {
  members: { threadId: string; hostId?: string; turnId?: string }[];
  notifyThreadId: string;
  callerThreadId?: string;
  requestId?: string;
  timeoutMs?: number;
}
export interface WatchSetLookup {
  watchSetId: string;
  notifyThreadId: string;
  callerThreadId?: string;
}
export interface DelegationWatchApi {
  watchAll?(input: ThreadWatchAllInput): Promise<WatchSetSnapshot>;
  unwatchAll?(
    input: WatchSetLookup,
  ): Promise<{ watchSetId: string; inFlight: boolean; removed: boolean }>;
  getWatchSetSnapshot?(input: WatchSetLookup): Promise<WatchSetSnapshot>;
  watch(input: ThreadWatchInput): Promise<ThreadWatchResult>;
  watches(input?: { callerThreadId?: string }): Promise<ThreadWatchListResult>;
  unwatch(input: ThreadUnwatchInput): Promise<ThreadUnwatchResult>;
  mail(input: ThreadMailInput): Promise<ThreadSendResult | ThreadSendMailboxResult>;
}

/** Explicit idle-session recycle; `harnessId` may be an external Harness or `codex`. */
export interface HarnessRecycleInput {
  /** Remote Hosts are not supported; omit it or pass `"local"`. */
  hostId?: string;
  harnessId?: string;
  refreshAccount?: boolean;
}
/** Read-only Account and quota snapshots of the external Harnesses with account telemetry. */
export interface HarnessAccountCliListInput {
  /** Remote Hosts are not supported; omit it or pass `"local"`. */
  hostId?: string;
  harnessId?: string;
  /** Probe the Harness and refresh the Host cache instead of reading the cached snapshot. */
  refresh?: boolean;
}
export interface HarnessAccountCliListResult {
  accounts: HarnessAccountInspectResult[];
}

export interface DelegationControlApi {
  groups?: GroupCliApi | undefined;
  schedules?: ScheduleCliApi | undefined;
  sidebarBrowser?: SidebarBrowserControlApi | undefined;
  uiCards?: UiCardsCliApi | undefined;
  artifacts?: ArtifactsCliApi | undefined;
  listHosts?(): Promise<PeerDelegationHostsResult>;
  listHarnesses(input?: HarnessListInput): Promise<HarnessListResult>;
  inspect(input: HarnessInspectInput): Promise<HarnessInspectResult>;
  /** Optional for older control registrations that cannot recycle idle Sessions. */
  recycleHarness?(input?: HarnessRecycleInput): Promise<SessionsRecycleResult>;
  listHarnessAccounts?(input?: HarnessAccountCliListInput): Promise<HarnessAccountCliListResult>;
  start(input: DelegationStartInput): Promise<DelegationStartResult>;
  send(input: ThreadSendInput): Promise<ThreadSendResult>;
  cancel(input: ThreadCancelInput): Promise<ThreadCancelResult>;
  /** Optional for older control registrations that do not support renaming Threads. */
  rename?(input: ThreadRenameInput): Promise<ThreadRenameResult>;
  read(input: ThreadReadInput): Promise<DelegationThreadSnapshot>;
  /** Optional for older control registrations that do not support debug exports. */
  exportThread?(input: ThreadExportInput): Promise<ThreadExportResult>;
  wait(input: ThreadWaitInput): Promise<DelegationThreadSnapshot & { timedOut: boolean }>;
  answer(input: ThreadAnswerInput): Promise<ThreadAnswerResult>;
  list(input: ThreadListInput): Promise<DelegationThreadListResult>;
}

export type DelegationTurnNotificationFilter = (
  threadId: string,
  turnId: string,
  status: "completed" | "failed",
) => boolean;

export type DelegationTurnNotifier = (
  ...turn: Parameters<DelegationTurnNotificationFilter>
) => void;

export interface DelegationControlRegistration extends DelegationControlApi {
  normalizeStartSelection?(input: DelegationStartInput): Promise<{
    model: DelegationStartInput["model"];
    thinkingOptionId: DelegationStartInput["thinkingOptionId"];
  }>;
  roleHarness?(slug: string): Promise<RoutedHarnessId | undefined>;
  executionHostId?(threadId: string): string | undefined;
  nativeExecutionHostId?(threadId: string): string | undefined;
  delegationParent?(threadId: string): Promise<string | undefined>;
  /** Active native Codex Thread IDs eligible to authenticate with the shared Runtime token. */
  activeNativeThreadIds?(): string[] | Promise<string[]>;
  /** Live official turns only, even on a proxy without its own Group Room host. */
  liveGroupNativeThreadIds?(): readonly string[];
  /** Resolve Role/Group/Harness display metadata for sidebar browser HUD labeling. */
  resolveSidebarBrowserThreadMetadata?(
    threadId: string,
  ): SidebarBrowserThreadMetadata | null | Promise<SidebarBrowserThreadMetadata | null>;
  findDelegationByRequest?(requestId: string): Promise<PersistedDelegationLookup | null>;
  onThreadIdle?(listener: (threadId: string) => void): () => void;
  setTurnNotificationFilter?(filter: DelegationTurnNotificationFilter | undefined): void;
  notifyTurn?: DelegationTurnNotifier;
  canHandleStart(input: DelegationStartInput): boolean | Promise<boolean>;
  ownsThread(threadId: string): boolean | Promise<boolean>;
}

export type DelegationControlErrorCode =
  | "INVALID_ARGUMENT"
  | "HARNESS_NOT_FOUND"
  | "ROLE_NOT_FOUND"
  | "THREAD_NOT_FOUND"
  | "THREAD_BUSY"
  | "PARENT_THREAD_AMBIGUOUS"
  | "RESPONSE_TOO_LARGE"
  | "RUNTIME_UNREACHABLE"
  | "DELEGATION_FAILED"
  /** The client lacks the scope, or a result file is outside the Thread's exportable files. */
  | "FORBIDDEN"
  /** The operation requires a known local execution workspace. */
  | "UNSUPPORTED"
  /** The external client token is missing, unknown, or revoked. */
  | "UNAUTHORIZED"
  /** The event cursor is older than the oldest retained event. */
  | "CURSOR_EXPIRED"
  /** The Question request is unknown, already answered, or no longer pending. */
  | "QUESTION_NOT_PENDING"
  /** The recipient Thread's pending mailbox reached its message or size limit. */
  | "MAILBOX_FULL"
  /** Optimistic concurrency conflict (e.g. stale expectedVersion when updating shared memory). */
  | "CONFLICT"
  | "INTERNAL_ERROR";

export class DelegationControlError extends Error {
  constructor(
    readonly code: DelegationControlErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DelegationControlError";
  }
}
