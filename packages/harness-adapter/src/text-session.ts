import type { HarnessUsageStatisticsCapability } from "./usage-statistics.js";
import type { HarnessAuthCapability } from "./auth.js";
import type {
  HarnessAccountSnapshot,
  AccountBalanceSnapshot,
  AccountCreditsSnapshot,
  HarnessInstallationState,
  HarnessCommandCatalog,
  HarnessId,
  HarnessInspection,
  HarnessModel,
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessPermissionModeId,
  HarnessSessionCapabilities,
  HarnessSessionImportCandidate,
  HarnessThinkingOption,
  HarnessThinkingOptionId,
  HostInteractionId,
  HostItemId,
  HostTurnId,
  JsonObject,
  JsonValue,
  NativeCheckpointRef,
  NativeSessionRef,
  NativeTurnRef,
} from "@codexhost/shared-contracts";

import type { HostUsage, HostUsageRequest, HostUsageRequestTiming } from "./usage.js";
import type { HarnessSessionUsageCapability } from "./session-usage.js";
import type { HarnessCredentialExport, HarnessCredentialImports } from "./credential-imports.js";

export type {
  HarnessAuthParams,
  HarnessAuthStatus,
  HarnessInspection,
  HarnessModel,
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessPermissionMode,
  HarnessPermissionModeCatalog,
  HarnessPermissionModeId,
  HarnessSessionCapabilities,
  HarnessSessionImportCandidate,
  HarnessThinkingOption,
  HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

export type HarnessErrorCode =
  | "notInstalled"
  | "unavailable"
  | "authenticationRequired"
  | "configurationRequired"
  | "credentialAccessRequired"
  | "rateLimited"
  | "quotaExhausted"
  | "sessionNotFound"
  | "sessionBusy"
  | "checkpointNotFound"
  | "unsupported"
  | "invalidRequest"
  | "invalidState"
  | "protocolError"
  | "processExited"
  | "nativeFailure"
  | "internalError";

export interface HarnessError {
  code: HarnessErrorCode;
  message: string;
  retryable: boolean;
  /** Optional ISO-8601 timestamp when the blocking quota window is expected to reset. */
  resetsAt?: string;
  diagnostic?: string;
  stage?: string;
  durationMs?: number;
  stderrTail?: string;
}

export type HarnessResult<T> = { ok: true; value: T } | { ok: false; error: HarnessError };

export interface InspectHarnessAccountInput {
  refresh?: boolean;
  /** Adapters may refresh native credentials for telemetry; maintenance routes set this false. */
  allowCredentialRefresh?: boolean;
}

export interface InspectHarnessInput {
  cwd?: string;
  refresh?: boolean;
  /**
   * `availability`: the caller uses only the status and error. An Adapter may then answer
   * without starting a native Session, so Harnesses the user has not chosen incur no Session
   * startup work. Its catalog may omit the native default Model and Thinking option, so it must
   * not stand in for a full inspection.
   */
  purpose?: "availability";
  /** Interactive credential access: `allow` permits a first prompt, `retry` also permits retrying a failed read. */
  credentialAccess?: "allow" | "retry";
}

export type HarnessExecutionPolicy = "default" | "unattended-full-access";

export interface CreateSessionInput {
  kind: "create";
  cwd: string;
  /** Additional local workspace roots granted alongside `cwd` for multi-root projects. */
  additionalDirectories?: readonly string[];
  environment?: Record<string, string | undefined>;
  executionPolicy?: HarnessExecutionPolicy;
  /** Speculative draft creation, without an explicit request to run this Harness. */
  prewarm?: true;
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
}

export interface ResumeSessionInput {
  /** Persisted configuration hints, not new user commands. The Adapter owns restoration:
   * initialize lazy configuration, restore a saved mode, or retain authoritative native state.
   * Host never replays configuration commands after open; publish the confirmed state.
   */
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  kind: "resume";
  nativeRef: NativeSessionRef;
  cwd: string;
  /** Additional local workspace roots granted alongside `cwd` for multi-root projects. */
  additionalDirectories?: readonly string[];
  environment?: Record<string, string | undefined>;
  knownTurnRefs?: NativeTurnRef[];
  permissionModeId?: HarnessPermissionModeId;
}

export interface ForkSessionInput {
  kind: "fork";
  sourceRef: NativeSessionRef;
  checkpoint: NativeCheckpointRef;
  /** Execution cwd for the derived Native Session. */
  cwd: string;
  additionalDirectories?: readonly string[];
  environment?: Record<string, string | undefined>;
}

export interface RollbackLastTurnSessionInput {
  /** Current settings required by a derived Session before it can start native work. */
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
  kind: "rollbackLastTurn";
  sourceRef: NativeSessionRef;
  cwd: string;
  additionalDirectories?: readonly string[];
  environment?: Record<string, string | undefined>;
}

export type OpenSessionInput =
  CreateSessionInput | ResumeSessionInput | ForkSessionInput | RollbackLastTurnSessionInput;

export interface HarnessSessionState {
  nativeRef?: NativeSessionRef;
  effectiveModel?: HarnessModelRef;
  resolvedModelLabel?: string;
  effectiveThinkingOptionId?: HarnessThinkingOptionId;
  availableThinkingOptions?: HarnessThinkingOption[];
  effectivePermissionModeId?: HarnessPermissionModeId;
}

export interface HostTextInput {
  type: "text";
  text: string;
}

export interface TurnStartCommand {
  type: "turn.start";
  turnId: HostTurnId;
  input: HostTextInput[];
  /**
   * Whether a page shows suggestions for the next message after this Turn. Sent only to Sessions
   * with the `composerSuggestions` capability; without it the Session keeps its last choice.
   */
  composerSuggestions?: boolean | undefined;
}

/**
 * Native same-Turn input. Capability inspection is advisory; the Adapter must recheck the target
 * and native admission conditions before writing. A failure result guarantees input was not taken.
 * Once written, an uncertain receipt must not be reported as rejection or retried automatically.
 * The Harness takes input at its safe boundary without cancelling the Turn. The Host shows accepted
 * input live; history snapshots group it however the native history does.
 */
export interface TurnSteerCommand {
  type: "turn.steer";
  turnId: HostTurnId;
  input: HostTextInput[];
  /** Group delivery needs a native receipt. Reject the Promise if a submitted input cannot be confirmed. */
  requireConfirmation?: true | undefined;
  /** Only for confirmedSteer=textAndImages. Refuse before submission if any image cannot be included. */
  imagePaths?: readonly string[] | undefined;
}

export interface TurnCancelCommand {
  type: "turn.cancel";
  turnId: HostTurnId;
}

export interface HostChoiceQuestion {
  id: string;
  type: "choice";
  prompt: string;
  options: Array<{
    value: string;
    label: string;
    description?: string;
  }>;
  multiple: boolean;
  allowOther: boolean;
  optional: boolean;
}

export interface HostTextQuestion {
  id: string;
  type: "text";
  prompt: string;
  multiline: boolean;
  secret: boolean;
  optional: boolean;
  placeholder?: string;
  prefill?: string;
}

export type HostQuestion = HostChoiceQuestion | HostTextQuestion;

export interface HostQuestionInteraction {
  type: "question";
  interactionId: HostInteractionId;
  turnId: HostTurnId;
  itemId?: HostItemId;
  title?: string;
  questions: HostQuestion[];
  /** Render through codexhost's shared question card instead of the native one. */
  sharedCard?: boolean;
  expiresAt?: string;
}

export type HostApprovalEffect = "allowOnce" | "allowForSession" | "allowAlways" | "deny";

export interface HostApprovalAction {
  id: string;
  label: string;
  effect: HostApprovalEffect;
}

export interface HostApprovalInteraction {
  type: "approval";
  interactionId: HostInteractionId;
  turnId: HostTurnId;
  title: string;
  description?: string;
  subject: { type: "nativeAction" };
  actions: HostApprovalAction[];
  expiresAt?: string;
}

export type HostInteraction = HostQuestionInteraction | HostApprovalInteraction;

export interface HostQuestionResponse {
  type: "question";
  answers: Record<string, string[]>;
  cancelled?: boolean;
}

export interface HostApprovalResponse {
  type: "approval";
  actionId: string;
}

export type HostInteractionResponse = HostQuestionResponse | HostApprovalResponse;

export interface InteractionRespondCommand {
  type: "interaction.respond";
  interactionId: HostInteractionId;
  response: HostInteractionResponse;
}

export interface ModelSelectCommand {
  type: "model.select";
  model: HarnessModelRef;
}

export interface ThinkingSelectCommand {
  type: "thinking.select";
  thinkingOptionId: HarnessThinkingOptionId;
}

export interface PermissionModeSelectCommand {
  type: "permissionMode.select";
  permissionModeId: HarnessPermissionModeId;
}

export interface HarnessCommandInvocation {
  turnId: HostTurnId;
  commandId: string;
  arguments?: JsonObject;
  /** Same choice as {@link TurnStartCommand.composerSuggestions}. */
  composerSuggestions?: boolean | undefined;
}

export interface HarnessCommandAccepted {
  turnId: HostTurnId;
}

export interface HarnessCommandCapability {
  /**
   * Immutable built-in commands that this Session can always execute directly
   * without waiting for a live `list()` scan. Omit unless every command here
   * is guaranteed valid for this Session regardless of live updates.
   */
  readonly staticCatalog?: HarnessCommandCatalog;
  list(): Promise<HarnessResult<HarnessCommandCatalog>>;
  execute(command: HarnessCommandInvocation): Promise<HarnessResult<HarnessCommandAccepted>>;
}

export type HostCommand =
  | TurnStartCommand
  | TurnSteerCommand
  | TurnCancelCommand
  | InteractionRespondCommand
  | ModelSelectCommand
  | ThinkingSelectCommand
  | PermissionModeSelectCommand;

export interface TurnStartAccepted {
  turnId: HostTurnId;
}

export interface TurnSteerAccepted {
  accepted: true;
}

export interface TurnCancelAccepted {
  cancellationRequested: true;
}

export interface InteractionRespondAccepted {
  accepted: true;
}

export interface ModelSelectCompleted {
  completed: true;
}

export interface ThinkingSelectCompleted {
  completed: true;
}

export interface PermissionModeSelectCompleted {
  completed: true;
}

export interface HostAgentMessageItem {
  type: "agentMessage";
  itemId: HostItemId;
  text: string;
  /**
   * Omit when the Harness cannot distinguish progress from its final answer; the
   * Host then treats the message that ends a succeeded Turn as its final answer.
   * Set `commentary` to keep such a message out of that inference.
   */
  phase?: "commentary" | "final_answer";
}

/** User input steered into a running Turn; the Host publishes it when the Harness accepts it. */
export interface HostUserMessageItem {
  type: "userMessage";
  itemId: HostItemId;
  input: HostTextInput[];
}

export interface HostReasoningItem {
  type: "reasoning";
  itemId: HostItemId;
  text: string;
}

export interface HostContextCompactionItem {
  type: "contextCompaction";
  itemId: HostItemId;
  /** Manual result, independent of the command Turn's execution status. */
  compactionResult?: "committed" | "noop" | "failed" | "unconfirmed";
}

export interface HostCommandExecutionItem {
  type: "commandExecution";
  itemId: HostItemId;
  command: string;
  cwd?: string;
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
  durationMs?: number;
}

export interface HostToolOutput {
  content: Array<
    { type: "text"; text: string } | { type: "image"; mimeType: string; base64Data: string }
  >;
  truncated?: boolean;
}

export interface HostToolExecutionItem {
  type: "toolExecution";
  itemId: HostItemId;
  toolName: string;
  namespace?: string;
  arguments: JsonValue;
  output?: HostToolOutput;
  durationMs?: number;
}

/** A call to a tool served by an MCP server; Codex shows it as an MCP tool call. */
export interface HostMcpToolCallItem {
  type: "mcpToolCall";
  itemId: HostItemId;
  /** The MCP server name as the Harness configured it. */
  server: string;
  /** The tool name on that server, without any Harness prefix. */
  tool: string;
  arguments: JsonValue;
  /** The tool result; a failed outcome presents its text as the call error. */
  output?: HostToolOutput;
  durationMs?: number;
}

/** A native web search; Codex shows its query. */
export interface HostWebSearchItem {
  type: "webSearch";
  itemId: HostItemId;
  query: string;
  /** The native result; Codex's web search Item has no status, so only an unsuccessful search shows it. */
  output?: HostToolOutput;
}

export interface HostFileChange {
  path: string;
  kind: "add" | "update" | "delete";
  unifiedDiff: string;
  /** Local snippets have no file coordinates and cannot be composed as whole-file patches. */
  diffScope?: "fragment";
}

export interface HostFileChangeItem {
  type: "fileChange";
  itemId: HostItemId;
  changes: HostFileChange[];
  /** Native results supersede inferred previews from these tool Items. */
  sourceItemIds?: HostItemId[];
}

export type HostSubagentStatus = "pending" | "running" | "completed" | "failed" | "interrupted";

export interface HostSubagentState {
  subagentId: string;
  nativeSubagentId?: string;
  description: string;
  role?: string;
  /** Native child Model ID, or the parent selection when the CLI does not report one. */
  model?: string;
  /** Native child reasoning effort; falls back to the parent selection when unreported. */
  reasoningEffort?: string;
  background: boolean;
  status: HostSubagentStatus;
  resultSummary?: string;
}

export interface HostSubagentDelegationItem {
  type: "subagentDelegation";
  itemId: HostItemId;
  operation: "spawn" | "send";
  prompt?: string;
  subagents: HostSubagentState[];
}

export type HostItem =
  | HostUserMessageItem
  | HostAgentMessageItem
  | HostReasoningItem
  | HostContextCompactionItem
  | HostCommandExecutionItem
  | HostToolExecutionItem
  | HostMcpToolCallItem
  | HostWebSearchItem
  | HostFileChangeItem
  | HostSubagentDelegationItem;

export type HostItemUpdate =
  | { type: "text.append"; text: string }
  /** Replaces append-only text when a durable snapshot is authoritative. */
  | { type: "text.replace"; text: string }
  | { type: "output.append"; text: string }
  | { type: "output.replace"; output: HostToolOutput }
  | { type: "fileChanges.replace"; changes: HostFileChange[] }
  | { type: "subagents.replace"; subagents: HostSubagentState[] };

export type HostItemOutcome =
  | { status: "succeeded" }
  | { status: "failed"; error: HarnessError }
  | { status: "cancelled"; reason?: string };

export interface HostItemSnapshot {
  item: HostItem;
  outcome: HostItemOutcome;
}

export type HistoricalTurnOutcome =
  | { status: "succeeded" }
  | { status: "failed"; error: HarnessError }
  | { status: "cancelled"; reason?: string }
  | { status: "unknown"; reason: string };

export interface HostTurnSnapshot {
  nativeTurnRef: NativeTurnRef;
  /** Native history's echo of the client's unique submission ID, if persisted. */
  submissionId?: string;
  checkpoint?: NativeCheckpointRef;
  input: HostTextInput[];
  items: HostItemSnapshot[];
  outcome: HistoricalTurnOutcome;
  model?: HarnessModelRef;
  /** Native wall-clock timestamps; omit when unavailable. */
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface HostThreadSnapshot {
  turns: HostTurnSnapshot[];
  /** Current Native Session configuration observed with this history read. */
  state?: HarnessSessionState;
  /** True when this Harness's plan outlives a single Turn and should replay on read. */
  persistentPlan?: boolean;
}

export type TurnOutcome =
  | { status: "succeeded"; checkpoint?: NativeCheckpointRef }
  | { status: "failed"; error: HarnessError; checkpoint?: NativeCheckpointRef }
  | { status: "cancelled"; reason?: string; checkpoint?: NativeCheckpointRef };

export interface SessionStateChangedEvent {
  type: "session.state.changed";
  state: HarnessSessionState;
}

/** A display title from the native Session, available to an unnamed Host Thread. */
export interface SessionTitleChangedEvent {
  type: "session.title.changed";
  title: string;
}

export interface SessionUsageChangedEvent {
  type: "session.usage.changed";
  usage: HostUsage | null;
  observedForTurnId?: HostTurnId;
}

/** Invalidate an account quota projection without changing token usage. */
export interface SessionAccountCreditsChangedEvent {
  type: "session.accountCredits.changed";
}

/** One native model request's usage; Host derives cost, cache and speed metrics from these. */
export interface UsageRequestEvent {
  type: "usage.request";
  request: HostUsageRequest;
}

export interface UsageRequestTimingEvent {
  type: "usage.request.timing";
  turnId: HostTurnId;
  timing: HostUsageRequestTiming;
}

/**
 * Sent after replaying native history on every open, and again with `complete: false` when a
 * running request's usage is missing. The first one switches the Thread to Host metering.
 */
export interface UsageHistoryEvent {
  type: "usage.history";
  complete: boolean;
}

export interface SubagentStateChangedEvent {
  type: "subagent.state.changed";
  nativeSubagentId: string;
  status: HostSubagentStatus;
  resultSummary?: string;
}

export interface SubagentTranscriptChangedEvent {
  type: "subagent.transcript.changed";
  nativeSubagentId: string;
}

export interface TurnStartedEvent {
  type: "turn.started";
  turnId: HostTurnId;
}

export interface AutonomousTurnStartedEvent {
  type: "turn.autonomous.started";
  turnId: HostTurnId;
  input: HostTextInput[];
}

/** A native autonomous Turn observed only after it commits. It does not acquire
 * the foreground execution slot and its snapshot must also appear in history. */
export interface AutonomousTurnCompletedEvent {
  type: "turn.autonomous.completed";
  snapshot: HostTurnSnapshot;
}

export interface ItemStartedEvent {
  type: "item.started";
  turnId: HostTurnId;
  item: HostItem;
}

export interface ItemUpdatedEvent {
  type: "item.updated";
  turnId: HostTurnId;
  itemId: HostItemId;
  update: HostItemUpdate;
}

export interface ItemCompletedEvent {
  type: "item.completed";
  turnId: HostTurnId;
  snapshot: HostItemSnapshot;
}

/**
 * The Item keeps running after its Turn completes (a native background command).
 * It settles later with `item.updated` / `item.completed` on the same Turn.
 */
export interface ItemDetachedEvent {
  type: "item.detached";
  turnId: HostTurnId;
  itemId: HostItemId;
}

/**
 * The Harness produced new output after its Turn completed (idle-time
 * background work). The Item starts and stays detached on the completed
 * Turn; it settles later with `item.updated` / `item.completed` on the
 * same Turn, exactly like an `item.detached` Item. Adapters must emit it
 * only while no successor Turn has started, and only for text Items.
 */
export interface ItemBackgroundStartedEvent {
  type: "item.background.started";
  turnId: HostTurnId;
  item: HostItem;
}

export interface TurnCompletedEvent {
  type: "turn.completed";
  turnId: HostTurnId;
  nativeTurnRef?: NativeTurnRef;
  /** Native operation completed without a history Turn; project without persisting an identity. */
  ephemeral?: true;
  /** Native Turn likely committed asynchronously; retain live output and reconcile on next history read. */
  identityPending?: true | { submissionId: string };
  outcome: TurnOutcome;
}

/** Predicted next user message. Sent after its Turn completed; live only, never part of history. */
export interface TurnSuggestionEvent {
  type: "turn.suggestion";
  turnId: HostTurnId;
  text: string;
}

export interface InteractionClosedEvent {
  type: "interaction.closed";
  interactionId: HostInteractionId;
  turnId: HostTurnId;
  reason: "responded" | "cancelled" | "expired" | "superseded";
}

export interface SessionFaultedEvent {
  type: "session.faulted";
  error: HarnessError;
}

export type HostEvent =
  | SessionStateChangedEvent
  | SessionTitleChangedEvent
  | SessionUsageChangedEvent
  | SessionAccountCreditsChangedEvent
  | UsageRequestEvent
  | UsageRequestTimingEvent
  | UsageHistoryEvent
  | SubagentStateChangedEvent
  | SubagentTranscriptChangedEvent
  | TurnStartedEvent
  | AutonomousTurnStartedEvent
  | AutonomousTurnCompletedEvent
  | ItemStartedEvent
  | ItemUpdatedEvent
  | ItemCompletedEvent
  | ItemDetachedEvent
  | ItemBackgroundStartedEvent
  | InteractionClosedEvent
  | TurnCompletedEvent
  | TurnSuggestionEvent
  | SessionFaultedEvent;

export type HarnessOutput =
  { kind: "event"; event: HostEvent } | { kind: "interaction"; interaction: HostInteraction };

/** One question to the Model outside the native conversation, which must not change or show it. */
export interface HarnessSampleRequest {
  instructions: string;
  input: string;
  /** Stops the native request. Its answer is no longer wanted. */
  signal: AbortSignal;
}

export interface HarnessSession {
  readonly harnessId: HarnessId;
  readonly capabilities: HarnessSessionCapabilities;
  readonly initialState: HarnessSessionState;
  /**
   * Immutable identity reserved for this Session's native writes, when known before native
   * creation. Not evidence of durable history: only state.nativeRef confirms resumability.
   * An Adapter supplying this must not write to the identity during open; the caller reserves
   * it before executing commands. Subsequent state.nativeRef must match it exactly.
   */
  readonly nativeWriterRef?: NativeSessionRef;
  readonly initialUsage: HostUsage | null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly commands?: HarnessCommandCapability;
  /** True after a failed first startup has released its native resources. Reset on retry. */
  readonly failedStartupReleased?: boolean;
  /**
   * Whether the underlying Adapter supports independent history reads for this Session.
   * Proxies report this when their Adapter-level readSnapshot method can return unsupported.
   * Direct Adapters can omit it and rely on the presence of their readSnapshot method.
   */
  readonly supportsIndependentSnapshotRead?: boolean;

  /**
   * Fresh capabilities for transports whose synchronous property is only an open-time snapshot.
   * Direct Adapters may omit this and expose live capabilities through the property instead.
   * Only offer opt-in steer receipts if the caller will set requireConfirmation on the command.
   * A read is advisory: turn.steer must recheck admission before handing input to the Harness.
   */
  readCapabilities?(
    options?: Pick<TurnSteerCommand, "requireConfirmation">,
  ): Promise<HarnessSessionCapabilities>;
  /**
   * Catalog that contains this Session's effective Model. Thread inspection uses it
   * when that Model is more specific than the Adapter's separate inspection catalog.
   */
  modelCatalog?(): HarnessModelCatalog | undefined;
  refreshUsage?(): Promise<void>;
  /**
   * Answers a {@link HarnessSampleRequest} on this Session's account and Model, without tools.
   * Rejects when it fails or is aborted; closing the Session aborts it and waits for its cleanup.
   * Omit it if the Harness predicts the next message itself.
   */
  sample?(request: HarnessSampleRequest): Promise<string>;
  /** Account quota attributed to this Session, rather than shared across the Adapter. */
  readAccountCredits?(): Promise<AccountCreditsSnapshot | null>;
  /** Native background work (e.g. a background command) is still running; the Session must not be released. */
  hasBackgroundWork?(): boolean;
  /** Recheck native work across a process boundary before an automatic idle release. */
  readBackgroundWork?(): Promise<boolean>;
  /** Stops every running detached Item; each still settles through its own events. */
  stopBackgroundWork?(): Promise<HarnessResult<void>>;
  readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>>;
  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  /** Queued transports check room admission after waiting, immediately before the request
   * leaves the Host. The callback stays local and may throw to veto the write. */
  executeQueuedSteer?(
    command: TurnSteerCommand,
    beforeSend: () => void,
  ): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  close(): Promise<void>;
}

export interface HarnessSubagentCapability {
  /** Opts into availableOnly reads. Older plugins must never be called with this restriction. */
  readonly supportsAvailableOnly?: true;
  /**
   * Lightweight local read-only lookup of a native Subagent's current status.
   * Must never start or resume a Session, transport, or broker, or mutate native state.
   */
  readStatus?(input: {
    parent: NativeSessionRef;
    nativeSubagentId: string;
    cwd: string;
  }): Promise<HostSubagentStatus | null>;
  readSnapshot(input: {
    parent: NativeSessionRef;
    nativeSubagentId: string;
    cwd: string;
    /** Use only existing native state or durable transcripts. Return unsupported if reading
     * would require starting/resuming a Session, transport or broker, or writing native state. */
    availableOnly?: true;
  }): Promise<HarnessResult<HostThreadSnapshot>>;
}

export interface HarnessWebUiAction {
  open(): Promise<HarnessResult<void>>;
}

/** Fresh native metadata and the complete resumable identity; never sent to Renderer. */
export interface HarnessSessionImportSource {
  candidate: HarnessSessionImportCandidate;
  nativeRef: NativeSessionRef;
}

/** Confirmed import destination, with its live Session when initialization succeeded. */
export interface HarnessSessionImportPrepared {
  nativeRef: NativeSessionRef;
  session?: HarnessSession;
}

/** Optional discovery of existing Native Sessions that codexhost can map and resume. */
export interface HarnessSessionImportCapability {
  listCandidates(): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>>;
  /** Read-only revalidation. Omission keeps older discovery-only plugins valid, not importable. */
  resolveCandidate?(nativeSessionId: string): Promise<HarnessResult<HarnessSessionImportSource>>;
  /** Prepare an import, optionally deriving a different Native Session. A failure result confirms
   * that no derived Session was created; reject when the outcome is unconfirmed. Any known new
   * nativeRef must be returned successfully, even without a usable Session. The Host owns a
   * returned Session and persists the destination before reading its snapshot.
   */
  prepareImport?(input: {
    source: HarnessSessionImportSource;
    environment?: Record<string, string | undefined>;
  }): Promise<HarnessResult<HarnessSessionImportPrepared>>;
}

export interface ReadThreadSnapshotInput {
  nativeRef: NativeSessionRef;
  cwd: string;
  environment?: Record<string, string | undefined>;
}

export type { HarnessAuthCapability } from "./auth.js";

export interface HarnessAdapter {
  /** Native CLI version checks and explicit updates. Never updates the Host plugin,
   * starts a model Turn, or restarts existing Sessions. Commands are Adapter-owned.
   */
  installation?(
    action: "check" | "update",
    confirmedVersion?: string,
  ): Promise<HarnessInstallationState>;
  /** Explicit first-time CLI installation using an Adapter-owned official source. */
  install?(): Promise<void>;
  readonly credentialExport?: HarnessCredentialExport;
  readonly credentialImports?: HarnessCredentialImports;
  readonly auth?: HarnessAuthCapability;
  readonly harnessId: HarnessId;
  /**
   * Budget the Host grants one `purpose: "availability"` probe of this Harness.
   * A cold native CLI start can outlast the Host default, so an Adapter whose
   * probe still starts a native process declares its own budget here. Omitted
   * means the Host default applies. Hosts without this field ignore it.
   */
  readonly availabilityTimeoutMs?: number;
  /** Static command metadata. Reading it must not inspect, connect to, or open a Native Session. */
  readonly commandCatalog?: HarnessCommandCatalog;
  /**
   * True when a Session whose native process runs reports workspace commands
   * and skills beyond {@link commandCatalog}. The Composer then tells a draft
   * without them that they load after its first message.
   */
  readonly liveCommandCatalog?: boolean;
  /** True when `open()` natively forwards `additionalDirectories` to the Harness runtime. */
  readonly supportsAdditionalDirectories?: boolean;
  /**
   * True when creating a normal Thread with an explicit Model and Thinking selection can skip the
   * upfront `inspect()` catalog probe and let the native Session validate the selection on first
   * open. Host still probes on demand before pre-Turn configuration switches and for stored or
   * inherited selections.
   */
  readonly deferCreateSelectionInspect?: boolean;
  readonly sessionImport?: HarnessSessionImportCapability;
  /** Read-only local usage for the machine-wide statistics; never starts a native process. */
  readonly usageStatistics?: HarnessUsageStatisticsCapability;
  /** Optional read-only usage for sessions on an already-owned native connection. */
  readonly sessionUsage?: HarnessSessionUsageCapability;
  readonly subagents?: HarnessSubagentCapability;
  readonly webUi?: HarnessWebUiAction;
  /** Read-only quota for current native authentication. Return null when unavailable;
   * never return session spend, old authentication caches, or start a model Turn.
   * Adapters with an internal cooldown may serve cached quota unless `input?.refresh` is true.
   * Implementations must bound requests and release inspection resources on close.
   */
  inspectAccount?(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null>;
  /** Optional opaque local version for native login changes outside Host auth operations.
   * Never return credentials. The Host compares it only in memory. */
  accountCacheVersion?(): string | null;
  /** Optional account-wide telemetry cache, not historical Thread billing attribution.
   * Read synchronously without I/O; null means no reliable cached quota. Native
   * authentication, freshness and invalidation remain Adapter-owned.
   */
  credits?(): AccountCreditsSnapshot | null;
  /** Best-effort refresh of the same cache. Must not start a model Turn. Host
   * observes a later read, does not await this call, and isolates rejection.
   */
  refreshCredits?(): Promise<AccountCreditsSnapshot | null>;
  /** Optional cached prepaid balance for Harnesses whose Billing Source reports funds, not a
   * percentage quota. Same contract as `credits()`: synchronous, no I/O, null when unknown.
   */
  balance?(): AccountBalanceSnapshot | null;
  /** Best-effort refresh of the `balance()` cache. Must not start a model Turn; Host does
   * not await it and isolates rejection.
   */
  refreshBalance?(): Promise<AccountBalanceSnapshot | null>;
  /**
   * The same read when one Harness exposes several Billing Sources. Host prefers
   * this method and retains the first snapshot as the compatibility `account`.
   */
  inspectAccounts?(input?: InspectHarnessAccountInput): Promise<readonly HarnessAccountSnapshot[]>;

  /**
   * Answers a {@link HarnessSampleRequest} on a lightweight Model without tools or durable
   * history. Implementations must clean up ephemeral state on success, failure, or abort.
   */
  sample?(request: HarnessSampleRequest): Promise<string>;
  inspect(input?: InspectHarnessInput): Promise<HarnessInspection>;
  /**
   * Optional stateless history read for an unloaded Native Session.
   * Reads durable local storage without spawning a persistent Native Session process.
   */
  readSnapshot?(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>>;
  /**
   * Maps a Model Ref saved by an earlier release to the matching entry of `catalog`.
   * Host calls it only for a saved Ref that the catalog does not contain. Return
   * undefined when the saved value matches no single current Model. Local implementations
   * are pure; a Broker proxy may return a Promise.
   */
  normalizeStoredModelRef?(
    ref: HarnessModelRef,
    catalog: HarnessModelCatalog,
  ): HarnessModelRef | undefined | Promise<HarnessModelRef | undefined>;
  /** Maps a historical Thinking ID independently of any legacy Model encoding. */
  normalizeStoredThinkingOptionId?(
    id: HarnessThinkingOptionId,
    catalog: HarnessModelCatalog,
    model?: HarnessModelRef,
  ): HarnessThinkingOptionId | undefined | Promise<HarnessThinkingOptionId | undefined>;
  /** Recovers a Thinking option encoded in a stored Model Ref when restoring a migrated Thread. */
  recoverStoredThinkingOption?(
    stored: HarnessModelRef,
    model: HarnessModel,
  ): HarnessThinkingOptionId | undefined;
  open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>>;
  close(): Promise<void>;
}
