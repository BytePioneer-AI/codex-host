import { deepSeekUsageHistory, deepSeekUsageRecord } from "./usage-metering.js";
import {
  MODERN_TOKEN_USAGE_KEY,
  modernSettlementCacheHitRate,
  parseModernTokenUsage,
} from "./usage.js";
import { randomUUID as nodeRandomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sessionImportTitle } from "@codexhost/harness-adapter/session-import";

import {
  HarnessOutputChannel,
  validateHostInteractionResponse,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostAgentMessageItem,
  type HostCommand,
  type HostCommandExecutionItem,
  type HostContextCompactionItem,
  type HostFileChangeItem,
  type HostItem,
  type HostItemOutcome,
  type HostInteraction,
  type HostQuestionResponse,
  type HostReasoningItem,
  type HostTextInput,
  type HostThreadSnapshot,
  type HostToolExecutionItem,
  type HostUsage,
  type InteractionClosedEvent,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import { LocalMediaMarkdownStream } from "@codexhost/harness-adapter/local-media-markdown";
import {
  harnessIdSchema,
  hostInteractionIdSchema,
  hostTurnIdSchema,
  type HarnessId,
  type HarnessModelRef,
  type HarnessPermissionModeCatalog,
  type HarnessThinkingOptionId,
  type HostInteractionId,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import { deepSeekHarnessCommandCatalog, parseDeepSeekHarnessCommand } from "../harness-commands.js";
import { isRecord, parseArguments, projectToolResult, structuredDiffs } from "../projection.js";
import { ModernModelCatalogError, type ModernModelCatalogSnapshot } from "./catalog.js";
import {
  MODERN_CONTEXT_PRESSURE_KEY,
  modernCompactionOutcome,
  withModernContextPressure,
} from "./compaction.js";
import { executeModernCommand, ModernCommandError } from "./commands.js";
import {
  modernConfigurationHarnessError,
  modernSelectionForModel,
  ModernConfigurationError,
  readModernConfigurationSnapshot,
  selectModernModel,
  selectModernPermissionMode,
  MODERN_MODEL_SELECTION_PROJECTION_KEY,
  MODERN_PERMISSION_PROJECTION_KEY,
  type ModernConfigurationControl,
  type ModernConfigurationRemote,
} from "./configuration.js";
import {
  ModernControlStoreError,
  type ModernProjectionRow,
  type ModernProjectionSeed,
} from "./control-store.js";
import {
  ModernEventGatewayError,
  type ModernEventGateway,
  type ModernEventDelivery,
  type ModernEventSink,
  type ModernQuestionAnswer,
  type ModernQuestionDelivery,
} from "./event-gateway.js";
import {
  MODERN_HISTORY_MAX_EVENTS,
  MODERN_TOOL_OUTPUT_LIMIT,
  ModernEventValidator,
  ModernHistoryError,
  isNotStartedToolResult,
  modernCheckpointRef,
  modernItemId,
  modernMediaRoots,
  modernNativeTurnRef,
  modernWorkingDirectory,
  projectModernHistory,
} from "./history.js";
import {
  MODERN_JOURNAL_MAX_BUFFERED_LIVE_BYTES,
  MODERN_JOURNAL_MAX_HISTORY_BYTES,
  MODERN_JOURNAL_RECOVERY_OPEN_TIMEOUT_MS,
  ModernJournalDesyncError,
  ModernJournalError,
  openModernJournal,
  type ModernJournal,
  type ModernJournalAssistantStream,
  type ModernJournalEvent,
  type ModernJournalOptions,
  type ModernJournalRemote,
} from "./journal.js";
import { DEEPSEEK_V4_PROFILE, type DeepSeekModernProfile } from "../profiles/profile.js";
import {
  isPtcProgramTool,
  ptcDispatchItem,
  ptcDispatchKey,
  ptcDispatchOutcome,
  ptcDispatchOutput,
} from "./ptc-dispatch.js";
import { ModernRemoteConnectionError } from "./remote-connection.js";
import {
  redactModernCredential,
  sanitizeModernRemoteFailure,
  type ModernRemoteFailure,
} from "./wire.js";

const DEEPSEEK_HARNESS_ID = harnessIdSchema.parse("deepseek-harness");
const NATIVE_CLOSE_TIMEOUT_MS = 5_000;
const CANCELLED_ASSISTANT_ATTEMPT_SUFFIX = "\n\n[生成尝试已取消 / Generation attempt cancelled]";

export const MODERN_PROMPT_CORRELATION_GRACE_MS = 5_000;
export const MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS = 300_000;
export const MODERN_STEER_CONFIRMATION_TIMEOUT_MS = 15_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DSH_COMPACT_BUSY =
  "Compaction is unavailable because this process has an active compaction, or the agent is not idle.";
const DSH_COMPACT_CANCELLED = "Compaction cancelled.";

export function modernSessionCapabilities(
  permissionModes: HarnessPermissionModeCatalog | null,
): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: true,
      selectThinkingOption: true,
      selectPermissionMode: permissionModes !== null,
      permissionModeScope: "live",
    },
    history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    autonomousTurns: { observe: true },
    confirmedSteer: "text",
  };
}

const CORRELATION_BOUNDARIES = new Set([
  "request/header",
  "request/context",
  "assistant/attempt",
  "assistant/message",
  "tool/call",
  "tool/result",
  "step/end",
  "turn/end",
]);

interface PendingPrompt {
  readonly command: TurnStartCommand;
  readonly requestId: string;
  readonly abort: AbortController;
  admissionObserved: boolean;
  observed: boolean;
  admitted: boolean;
  terminal: boolean;
  publishScheduled: boolean;
  grace: PromptCorrelationGrace | undefined;
  correlationTimer: ReturnType<typeof setTimeout> | undefined;
  buffer?: NativeTurnBuffer;
}

type PromptGraceResolution =
  | { readonly kind: "accepted" }
  | { readonly kind: "closed" }
  | { readonly kind: "fault"; readonly error: HarnessError }
  | { readonly kind: "timeout"; readonly error: HarnessError };

type SteerWaitOutcome =
  { readonly kind: "confirmed" } | { readonly kind: "unknown"; readonly message: string };

interface PendingSteer {
  readonly requestId: string;
  readonly turnId: HostTurnId;
  readonly nativeTurn: number;
  readonly expectedTexts: readonly string[];
  readonly abort: AbortController;
  admissionObserved: boolean;
  confirmed: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly resolve: (outcome: SteerWaitOutcome) => void;
  readonly promise: Promise<SteerWaitOutcome>;
}

interface PromptCorrelationGrace {
  readonly promise: Promise<PromptGraceResolution>;
  readonly resolve: (resolution: PromptGraceResolution) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
}

interface NativeTurnBuffer {
  readonly nativeTurn: number;
  readonly events: ModernJournalEvent[];
  readonly input: HostTextInput[];
  readonly initialResume: boolean;
  pending?: PendingPrompt;
  active?: ActiveHostTurn;
  compacting?: string;
  replayed: number;
  /** Working directory as of the last replayed event, which media in projected text resolves against. */
  workingDirectory: string | undefined;
  sawUserMessage: boolean;
  reachedCorrelationBoundary: boolean;
}

interface LiveTextItem<T extends HostAgentMessageItem | HostReasoningItem> {
  item: T;
  text: string;
}

/** `text` is native; `item.text` is what `media` has published from it. */
interface LiveAgentItem extends LiveTextItem<HostAgentMessageItem> {
  readonly media: LocalMediaMarkdownStream;
}

interface LiveReasoningItem extends LiveTextItem<HostReasoningItem> {
  readonly attemptId?: string;
  readonly provisional: boolean;
  pendingLineBreaks: string;
}

interface LiveTool {
  item: HostToolExecutionItem;
  readonly toolName: string;
  readonly startedAtMs: number;
}

interface ActiveHostTurn {
  readonly turnId: HostTurnId;
  readonly nativeTurn: number;
  readonly input: HostTextInput[];
  readonly autonomous: boolean;
  agent?: LiveAgentItem;
  reasoning?: LiveReasoningItem;
  reasoningOrdinal: number;
  compaction?: { nativeId: string; item: HostContextCompactionItem };
  readonly tools: Map<string, LiveTool>;
  /** Assistant tool requests not yet started, for DSH's not-started recovery results. */
  readonly advertisedTools: Map<string, AdvertisedTool>;
  /** Open PTC program calls, which project no Item of their own. */
  readonly programCalls: Set<string>;
  readonly interactions: Set<HostInteractionId>;
  terminal: boolean;
  cancelAcknowledged: boolean;
  cancelPromise?: Promise<HarnessResult<TurnCancelAccepted>>;
}

interface AdvertisedTool {
  readonly toolName: string;
  readonly arguments: string;
}

interface BufferedAssistantAttempt {
  readonly attemptId: string;
  readonly startedAfterSeq: number;
  readonly turn: number;
  readonly step: number;
  readonly chunks: Array<Extract<ModernJournalAssistantStream["frame"], { type: "chunk" }>>;
  nextIndex: number;
  projectedChunks: number;
  retainedBytes: number;
  settlement?: {
    readonly eventType: "assistant/message" | "assistant/attempt";
    readonly seq: number;
  };
  ended: boolean;
  projected: boolean;
}

interface ActiveInteraction {
  readonly delivery: ModernEventDelivery;
  readonly interaction: HostInteraction;
  responding: boolean;
  /**
   * DSH released this timed question's foreground wait while the Host Turn went on:
   * `released` until the call's native result is known, `continued` once it recorded pending.
   */
  continuation?: "released" | "continued";
  /**
   * Wakes an answer held until the call's native result shows whether DSH received it;
   * `null` when the interaction closes first.
   */
  heldAnswer?: (outcome: TimedQuestionOutcome | null) => void;
}

interface ActiveCommand {
  readonly command: HarnessCommandInvocation;
  readonly line: string;
  readonly abort: AbortController;
  readonly item: HostContextCompactionItem | HostCommandExecutionItem;
  cancellationRequested: boolean;
}

interface CommandAdmission {
  readonly turnId: HostTurnId;
  readonly abort: AbortController;
  readonly configurationRevision: number;
  cancellationRequested: boolean;
}

export interface ModernHarnessSessionOptions {
  readonly remote: ModernJournalRemote & ModernConfigurationRemote;
  readonly journal: ModernJournal;
  readonly control: ModernSessionControl;
  readonly modelCatalog: ModernModelCatalogSnapshot;
  readonly refreshModelCatalog?: () => Promise<ModernModelCatalogSnapshot>;
  readonly permissionModes: HarnessPermissionModeCatalog | null;
  readonly eventGateway: ModernEventGateway;
  readonly sessionId: string;
  readonly harnessId?: HarnessId;
  readonly randomUUID?: () => string;
  readonly now?: () => number;
  readonly toolOutputLimit?: number;
  readonly maxEvents?: number;
  readonly maxHistoryBytes?: number;
  readonly maxBufferedLiveBytes?: number;
  readonly recoveryOpenTimeoutMs?: number;
  readonly promptCorrelationGraceMs?: number;
  readonly acceptedCorrelationTimeoutMs?: number;
  readonly steerConfirmationTimeoutMs?: number;
  readonly onClosed?: () => void | Promise<void>;
  readonly flushSession?: () => Promise<void>;
  /**
   * Returns the active fault teardown Promise for the owning managed `dsh web` connection, or
   * `undefined` when no Adapter fault teardown has started. Resolution signals managed teardown
   * completion (on Windows `.cmd` wrappers, `taskkill` status `128` after the wrapper exits cannot
   * prove orphaned child processes have exited); rejection reports cleanup failure.
   */
  readonly managedProcessStop?: () => Promise<void> | undefined;
}

export interface ModernSessionControl extends ModernConfigurationControl {
  seed(sessionId: string, seed: ModernProjectionSeed): void;
  subscribe(
    sessionId: string,
    key: string,
    listener: (row: ModernProjectionRow | undefined) => void,
  ): () => void;
}

/** Directly constructible Modern Session core; Adapter lifecycle wiring stays outside this module. */
export class ModernHarnessSession implements HarnessSession, ModernEventSink {
  readonly harnessId: HarnessId;
  readonly capabilities: HarnessSessionCapabilities;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly commands: HarnessCommandCapability;

  readonly #remote: ModernJournalRemote & ModernConfigurationRemote;
  #journal: ModernJournal;
  readonly #profile: DeepSeekModernProfile;
  readonly #control: ModernSessionControl;
  #modelCatalog: ModernModelCatalogSnapshot;
  readonly #refreshModelCatalog: (() => Promise<ModernModelCatalogSnapshot>) | undefined;
  readonly #permissionModes: HarnessPermissionModeCatalog | null;
  readonly #detachEvents: () => Promise<void>;
  readonly #sessionId: string;
  readonly #nativeRef: NativeSessionRef;
  readonly #randomUUID: () => string;
  readonly #now: () => number;
  readonly #toolOutputLimit: number;
  readonly #maxEvents: number;
  readonly #maxHistoryBytes: number;
  readonly #maxBufferedLiveBytes: number;
  readonly #recoveryOpenTimeoutMs: number;
  readonly #promptCorrelationGraceMs: number;
  readonly #acceptedCorrelationTimeoutMs: number;
  readonly #steerConfirmationTimeoutMs: number;
  readonly #onClosed: () => void | Promise<void>;
  readonly #flushSession: (() => Promise<void>) | undefined;
  readonly #managedProcessStop: (() => Promise<void> | undefined) | undefined;
  readonly #fallbackModel: HarnessModelRef;
  readonly #fallbackThinkingOptionId: HarnessThinkingOptionId | undefined;
  readonly #sessionDirectory: string | undefined;
  #workingDirectory: string | undefined;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #validator: ModernEventValidator;
  readonly #events: ModernJournalEvent[];
  #publishedTitle: string | undefined;
  readonly #journalLifetime = new AbortController();
  readonly #pendingByRequestId = new Map<string, PendingPrompt>();
  readonly #pendingSteersByRequestId = new Map<string, PendingSteer>();
  readonly #boundRequestIds = new Set<string>();
  readonly #operationControllers = new Set<AbortController>();
  readonly #removeControlSubscriptions: (() => void)[];
  readonly #acceptedTurnIds = new Set<HostTurnId>();
  readonly #interactions = new Map<HostInteractionId, ActiveInteraction>();
  readonly #interactionByEventId = new Map<string, HostInteractionId>();
  readonly #usedInteractionIds = new Set<HostInteractionId>();
  readonly #queuedDeliveries = new Map<string, ModernEventDelivery>();
  #buffer: NativeTurnBuffer | undefined;
  #assistantAttempt: BufferedAssistantAttempt | undefined;
  #assistantRebaseline = false;
  #active: ActiveHostTurn | undefined;
  #activeCommand: ActiveCommand | undefined;
  #commandAdmission: CommandAdmission | undefined;
  #configuring = false;
  #configurationDirty = false;
  #configurationRevision = 0;
  #reading = false;
  #state: HarnessSessionState;
  #usage: HostUsage | null;
  #tokenUsage: HostUsage | null = null;
  #latestCacheHitRatePercent: number | undefined;
  #historyBytes: number;
  #closed = false;
  #closing = false;
  #nativeCloseTerminal: (() => void) | undefined;
  #closedNotified = false;
  #closedNotificationFailed = false;
  #faulted?: HarnessError;
  #faultMayHaveNativeWork = false;
  #closeStopUnconfirmed = false;
  #localClosePromise?: Promise<void>;
  readonly #pumpPromise: Promise<void>;

  constructor(options: ModernHarnessSessionOptions) {
    if (!options.sessionId || options.sessionId.trim() === "") {
      throw new TypeError("sessionId must be a non-empty string");
    }
    if (options.journal.header.id !== options.sessionId) {
      throw new ModernHistoryError("protocolError", "Modern journal Session identity mismatch");
    }
    if (options.journal.cursor !== options.journal.events.length - 1) {
      throw new ModernHistoryError("protocolError", "Modern journal cursor does not match history");
    }
    this.harnessId = options.harnessId ?? DEEPSEEK_HARNESS_ID;
    this.#remote = options.remote;
    this.#journal = options.journal;
    this.#profile = options.journal.profile ?? DEEPSEEK_V4_PROFILE;
    this.#control = options.control;
    this.#modelCatalog = options.modelCatalog;
    this.#refreshModelCatalog = options.refreshModelCatalog;
    this.#permissionModes = options.permissionModes;
    this.#sessionId = options.sessionId;
    this.#randomUUID = options.randomUUID ?? nodeRandomUUID;
    this.#now = options.now ?? Date.now;
    this.#toolOutputLimit = safeLimit(
      options.toolOutputLimit ?? MODERN_TOOL_OUTPUT_LIMIT,
      "toolOutputLimit",
      0,
    );
    this.#maxEvents = safeLimit(options.maxEvents ?? MODERN_HISTORY_MAX_EVENTS, "maxEvents", 1);
    this.#maxHistoryBytes = safeLimit(
      options.maxHistoryBytes ?? MODERN_JOURNAL_MAX_HISTORY_BYTES,
      "maxHistoryBytes",
      1,
    );
    this.#maxBufferedLiveBytes = safeLimit(
      options.maxBufferedLiveBytes ?? MODERN_JOURNAL_MAX_BUFFERED_LIVE_BYTES,
      "maxBufferedLiveBytes",
      1,
    );
    this.#recoveryOpenTimeoutMs = safeTimerDelay(
      options.recoveryOpenTimeoutMs ?? MODERN_JOURNAL_RECOVERY_OPEN_TIMEOUT_MS,
      "recoveryOpenTimeoutMs",
    );
    this.#promptCorrelationGraceMs = safeTimerDelay(
      options.promptCorrelationGraceMs ?? MODERN_PROMPT_CORRELATION_GRACE_MS,
      "promptCorrelationGraceMs",
    );
    this.#acceptedCorrelationTimeoutMs = safeTimerDelay(
      options.acceptedCorrelationTimeoutMs ?? MODERN_ACCEPTED_CORRELATION_TIMEOUT_MS,
      "acceptedCorrelationTimeoutMs",
    );
    this.#steerConfirmationTimeoutMs = safeTimerDelay(
      options.steerConfirmationTimeoutMs ?? MODERN_STEER_CONFIRMATION_TIMEOUT_MS,
      "steerConfirmationTimeoutMs",
    );
    this.#onClosed = options.onClosed ?? (() => undefined);
    this.#flushSession = options.flushSession;
    this.#managedProcessStop = options.managedProcessStop;
    this.#events = [...options.journal.events];
    this.#historyBytes = journalHistoryBytes(this.#events, this.#maxHistoryBytes);
    this.#validator = new ModernEventValidator(this.#maxEvents, this.#profile);
    this.#sessionDirectory = options.journal.header.cwd;
    this.#workingDirectory = this.#sessionDirectory;
    for (const event of this.#events) {
      this.#validator.accept(event);
      this.#workingDirectory = modernWorkingDirectory(this.#workingDirectory, event);
      this.#latestCacheHitRatePercent =
        modernSettlementCacheHitRate(event, this.#profile) ?? this.#latestCacheHitRatePercent;
    }

    const projection = projectModernHistory({
      modelIndex: this.#modelCatalog.index,
      harnessId: this.harnessId,
      sessionId: this.#sessionId,
      events: this.#events,
      profile: this.#profile,
      toolOutputLimit: this.#toolOutputLimit,
      maxEvents: this.#maxEvents,
    });
    const configuration = readModernConfigurationSnapshot({
      control: this.#control,
      sessionId: this.#sessionId,
      nativeRef: projection.nativeRef,
      modelCatalog: this.#modelCatalog,
      permissionModes: this.#permissionModes,
    });
    this.#nativeRef = projection.nativeRef;
    this.initialState = configuration.state;
    this.initialUsage = this.#readUsage();
    this.#state = this.initialState;
    this.#usage = this.initialUsage;
    this.#fallbackModel = configuration.state.effectiveModel as HarnessModelRef;
    this.#fallbackThinkingOptionId = configuration.state.effectiveThinkingOptionId;
    this.capabilities = ((session) => ({
      ...modernSessionCapabilities(session.#permissionModes),
      nativeAutoTitle: true,
      get steer(): boolean {
        return session.#canSteerActiveTurn();
      },
    }))(this);
    this.outputs = this.#channel.outputs;
    // A fork's inherited journal can contain the parent Session's title.
    const latestTitle = this.#events.findLast(
      (event) =>
        event.type === "session/title" && event.seq >= (this.#journal.inheritedEventCount ?? 0),
    );
    if (latestTitle) this.#publishTitle(latestTitle);
    // Every request already in the journal, replayed for Host usage metering.
    const usageHistory = deepSeekUsageHistory(this.#events);
    for (const request of usageHistory.requests) this.#emit({ type: "usage.request", request });
    this.#emit({ type: "usage.history", complete: usageHistory.complete });
    this.commands = {
      list: () => this.#listHarnessCommands(),
      execute: (command) => this.#executeHarnessCommand(command),
    };
    let resumedAutonomousBuffer: NativeTurnBuffer | undefined;
    if (projection.incompleteTurn) {
      // The incomplete Turn is the journal's tail; replay starts from the directory before it.
      let workingDirectory = this.#sessionDirectory;
      const turnStart = this.#events.length - projection.incompleteTurn.events.length;
      for (const event of this.#events.slice(0, turnStart)) {
        workingDirectory = modernWorkingDirectory(workingDirectory, event);
      }
      const buffer: NativeTurnBuffer = {
        nativeTurn: projection.incompleteTurn.turn,
        events: [...projection.incompleteTurn.events],
        input: [],
        initialResume: true,
        replayed: 0,
        workingDirectory,
        sawUserMessage: false,
        reachedCorrelationBoundary: false,
      };
      for (const event of buffer.events) this.#observeBufferedCorrelation(buffer, event, false);
      this.#buffer = buffer;
      if (this.#resumeNeedsAutonomousTurn(buffer)) resumedAutonomousBuffer = buffer;
    }
    const removeControlSubscriptions: (() => void)[] = [];
    try {
      removeControlSubscriptions.push(
        this.#control.subscribe(this.#sessionId, MODERN_MODEL_SELECTION_PROJECTION_KEY, () =>
          this.#onConfigurationProjection(),
        ),
      );
      removeControlSubscriptions.push(
        this.#control.subscribe(this.#sessionId, MODERN_PERMISSION_PROJECTION_KEY, () =>
          this.#onConfigurationProjection(),
        ),
      );
      for (const key of [MODERN_TOKEN_USAGE_KEY, MODERN_CONTEXT_PRESSURE_KEY]) {
        removeControlSubscriptions.push(
          this.#control.subscribe(this.#sessionId, key, () => {
            if (!this.#closed && !this.#closing) {
              this.#publishUsageChanges();
            }
          }),
        );
      }
      this.#detachEvents = options.eventGateway.attach(this.#sessionId, this);
    } catch (error) {
      for (const unsubscribe of removeControlSubscriptions.reverse()) unsubscribe();
      throw error;
    }
    this.#removeControlSubscriptions = removeControlSubscriptions;
    this.#pumpPromise = this.#pump();
    if (resumedAutonomousBuffer) {
      queueMicrotask(() => {
        if (!this.#closed && !this.#closing && this.#buffer === resumedAutonomousBuffer) {
          this.#activateBufferedAutonomous(true);
        }
      });
    }
  }

  readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed || this.#closing) return Promise.resolve({ ok: false, error: closedError() });
    if (this.#reading) return Promise.resolve({ ok: false, error: busyError("read history") });
    this.#reading = true;
    try {
      const projection = this.#project(true);
      const configuration = this.#readConfiguration();
      return Promise.resolve({
        ok: true,
        value: { ...projection.snapshot, state: configuration.state },
      });
    } catch (error) {
      const failure = configurationOrProtocolError(
        error,
        "DeepSeek Harness history projection failed",
      );
      this.#fault(failure);
      return Promise.resolve({ ok: false, error: failure });
    } finally {
      this.#reading = false;
      this.#activateBufferedAutonomous();
    }
  }

  readCapabilities(): Promise<HarnessSessionCapabilities> {
    return Promise.resolve({
      ...modernSessionCapabilities(this.#permissionModes),
      nativeAutoTitle: true,
      steer: this.#canSteerActiveTurn(),
    });
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  execute(
    command: HostCommand,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
    >
  > {
    if (this.#closed || this.#closing) return Promise.resolve({ ok: false, error: closedError() });
    switch (command.type) {
      case "turn.start":
        return this.#start(command);
      case "turn.steer":
        return this.#steer(command);
      case "turn.cancel":
        return this.#cancel(command);
      case "interaction.respond":
        return this.#respond(command);
      case "model.select":
        return this.#selectModel(command);
      case "thinking.select":
        return this.#selectThinking(command);
      case "permissionMode.select":
        return this.#selectPermissionMode(command);
    }
  }

  close(): Promise<void> {
    return this.#close(true);
  }

  /** Local teardown must drain before the Adapter can stop the managed process. */
  closeForAdapter(): Promise<void> {
    return this.#close(false);
  }

  #close(waitForManagedStop: boolean): Promise<void> {
    this.#localClosePromise ??= this.#performClose();
    return this.#localClosePromise.then(
      () => {
        if (!this.#faultMayHaveNativeWork) {
          return;
        }
        const processStop = this.#managedProcessStop?.();
        if (processStop) {
          return waitForManagedStop ? processStop : undefined;
        }
        // Local fault cleanup cannot certify that the managed DSH process tree exited.
        throw new Error(
          "DeepSeek Harness native execution stop was not confirmed before the Session fault",
        );
      },
      (error: unknown) => {
        // A stop result can confirm release after a fault or unconfirmed cancellation,
        // but cannot replace a failed persistence or cleanup confirmation.
        if (!this.#closedNotificationFailed && (this.#faulted || this.#closeStopUnconfirmed)) {
          const processStop = this.#managedProcessStop?.();
          if (processStop) {
            return waitForManagedStop ? processStop : undefined;
          }
        }
        throw error;
      },
    );
  }

  /** Adapter-owned local teardown drain after fault; never waits on managed process exit. */
  async waitForFaultCleanup(): Promise<void> {
    try {
      await this.#localClosePromise;
    } catch (error) {
      // The Adapter confirms native stop after this drain, without replacing cleanup failures.
      if (!this.#closedNotificationFailed && (this.#faulted || this.#closeStopUnconfirmed)) {
        return;
      }
      throw error;
    }
  }

  /** Adapter-owned transport/control fault convergence. */
  fault(error: HarnessError): void {
    this.#fault(error);
  }

  onDelivery(delivery: ModernEventDelivery): void {
    if (delivery.sessionId !== this.#sessionId) {
      throw new ModernEventGatewayError(
        "protocolError",
        "DeepSeek Harness event delivery targeted the wrong Session",
      );
    }
    if (
      this.#queuedDeliveries.has(delivery.eventId) ||
      this.#interactionByEventId.has(delivery.eventId)
    ) {
      throw new ModernEventGatewayError(
        "protocolError",
        "DeepSeek Harness event delivery was duplicated",
      );
    }
    if (this.#closed || this.#closing) {
      this.#queuedDeliveries.set(delivery.eventId, delivery);
      return;
    }
    const active = this.#active;
    if (active && !active.terminal) {
      this.#publishInteraction(delivery, active);
      return;
    }
    this.#queuedDeliveries.set(delivery.eventId, delivery);
  }

  onCancel(eventId: string): void {
    if (this.#queuedDeliveries.delete(eventId)) return;
    const interactionId = this.#interactionByEventId.get(eventId);
    if (!interactionId) return;
    const pending = this.#interactions.get(interactionId);
    if (pending && this.#outlivesReleasedWait(pending)) {
      // DSH ended only the foreground wait; the call's native result decides what follows.
      pending.continuation ??= "released";
      return;
    }
    this.#closeInteraction(interactionId, "cancelled");
  }

  async cancelNative(): Promise<void> {
    const active = this.#active;
    if (active?.cancelAcknowledged) return;
    const operation = active?.cancelPromise ?? this.#requestNativeCancel(active);
    if (active && !active.cancelPromise) active.cancelPromise = operation;
    await operation;
  }

  onFault(error: ModernEventGatewayError): void {
    this.#fault(eventGatewayHarnessError(error));
  }

  async #respond(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const pending = this.#interactions.get(command.interactionId);
    const validationError = validateHostInteractionResponse(pending?.interaction, command.response);
    if (validationError) return { ok: false, error: validationError };
    if (
      pending?.delivery.type === "question" &&
      command.response.type === "question" &&
      !command.response.cancelled
    ) {
      const answerError = validateModernQuestionAnswer(pending.delivery, command.response.answers);
      if (answerError) return { ok: false, error: answerError };
    }
    if (!pending || pending.responding) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness Interaction response is already in progress"),
      };
    }
    if (
      pending.continuation &&
      pending.delivery.type === "question" &&
      command.response.type === "question"
    ) {
      return this.#respondAfterReleasedWait(
        command.interactionId,
        pending,
        pending.delivery,
        command.response,
      );
    }
    pending.responding = true;
    let held: HeldTimedAnswer | undefined;
    try {
      if (pending.delivery.type === "approval") {
        if (command.response.type !== "approval") throw new Error("unreachable response type");
        await pending.delivery.respond(
          command.response.actionId === "allow-once" ? "allowed-once" : "rejected",
        );
      } else {
        if (command.response.type !== "question") throw new Error("unreachable response type");
        if (command.response.cancelled) await pending.delivery.reject();
        else {
          const answer = questionAnswer(pending.delivery, command.response.answers);
          const wait = pending.delivery.request.wait;
          // DSH drops a result for a wait it already released without reporting it.
          if (wait?.timed === true) held = this.#holdAnswer(pending, wait.callId, answer);
          await pending.delivery.respond(answer);
        }
      }
      if (this.#interactions.get(command.interactionId) !== pending || this.#closed) {
        return {
          ok: false,
          error: invalidState("DeepSeek Harness Interaction is no longer active"),
        };
      }
      if (held) return await this.#settleHeldAnswer(command.interactionId, pending, held, true);
      this.#closeInteraction(
        command.interactionId,
        command.response.type === "question" && command.response.cancelled
          ? "cancelled"
          : "responded",
      );
      return { ok: true, value: { accepted: true } };
    } catch (error) {
      if (held) delete pending.heldAnswer;
      if (this.#faulted) return { ok: false, error: this.#faulted };
      if (this.#interactions.get(command.interactionId) !== pending || this.#closed) {
        return {
          ok: false,
          error: invalidState("DeepSeek Harness Interaction is no longer active"),
        };
      }
      pending.responding = false;
      const failure = eventGatewayHarnessError(error);
      if (eventGatewayFailureRequiresSessionFault(error)) this.#fault(failure);
      return { ok: false, error: failure };
    }
  }

  /** Answer a timed question whose foreground wait DSH already released. */
  async #respondAfterReleasedWait(
    interactionId: HostInteractionId,
    pending: ActiveInteraction,
    delivery: ModernQuestionDelivery,
    response: HostQuestionResponse,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const callId = delivery.request.wait?.callId;
    if (callId === undefined) throw new Error("unreachable released question without a call");
    if (response.cancelled) {
      // Like closing DSH's own panel, skipping writes no native reply.
      this.#closeInteraction(interactionId, "cancelled");
      return { ok: true, value: { accepted: true } };
    }
    const answer = questionAnswer(delivery, response.answers);
    if (pending.continuation === "released") {
      // DSH has not recorded whether this call continued; answer only once it has.
      pending.responding = true;
      const held = this.#holdAnswer(pending, callId, answer);
      return this.#settleHeldAnswer(interactionId, pending, held, false);
    }
    return this.#answerContinued(interactionId, pending, callId, answer);
  }

  /**
   * Finish an answer held for its call's native result. Only a recorded pending
   * payload leaves the question answerable, so only then does the answer go
   * through the late-answer Remote, whose receipt decides the reply. `sent`
   * marks an answer already given to the foreground wait.
   */
  async #settleHeldAnswer(
    interactionId: HostInteractionId,
    pending: ActiveInteraction,
    held: HeldTimedAnswer,
    sent: boolean,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const outcome = await held.outcome;
    if (this.#faulted) return { ok: false, error: this.#faulted };
    if (
      outcome === null ||
      this.#interactions.get(interactionId) !== pending ||
      this.#closed ||
      this.#closing
    ) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness Interaction is no longer active"),
      };
    }
    if (outcome === "continued") {
      return this.#answerContinued(interactionId, pending, held.callId, held.answer);
    }
    if (sent && outcome === "answered") {
      this.#closeInteraction(interactionId, "responded");
      return { ok: true, value: { accepted: true } };
    }
    // The call settled natively without this answer: answered elsewhere, or failed
    // (for example aborted by a Turn cancellation) even after an in-time answer.
    this.#closeInteraction(interactionId, outcome === "answered" ? "superseded" : "cancelled");
    return {
      ok: false,
      error: invalidState("DeepSeek Harness question can no longer be answered"),
    };
  }

  /** Answer a continued question; a transport failure leaves it open for another attempt. */
  async #answerContinued(
    interactionId: HostInteractionId,
    pending: ActiveInteraction,
    callId: string,
    answer: ModernQuestionAnswer,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    pending.responding = true;
    let result: HarnessResult<boolean>;
    try {
      result = await this.#answerContinuedQuestion(callId, answer);
    } finally {
      pending.responding = false;
    }
    if (this.#faulted) return { ok: false, error: this.#faulted };
    if (this.#interactions.get(interactionId) !== pending || this.#closed) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness Interaction is no longer active"),
      };
    }
    if (!result.ok) {
      if (result.error.code !== "unavailable") this.#closeInteraction(interactionId, "superseded");
      return result;
    }
    if (!result.value) {
      this.#closeInteraction(interactionId, "superseded");
      return {
        ok: false,
        error: invalidState("DeepSeek Harness question can no longer be answered"),
      };
    }
    this.#closeInteraction(interactionId, "responded");
    return { ok: true, value: { accepted: true } };
  }

  /** Steer an answer for a continued timed question into the native Agent. */
  async #answerContinuedQuestion(
    callId: string,
    answer: ModernQuestionAnswer,
  ): Promise<HarnessResult<boolean>> {
    const abort = new AbortController();
    this.#operationControllers.add(abort);
    try {
      const response = await callAbortable(
        this.#remote.call<unknown>(
          "userQuestions/answer",
          { agentId: this.#sessionId, callId, answer },
          abort.signal,
        ),
        abort.signal,
      );
      if (!response.ok) {
        return { ok: false, error: remoteFailure("userQuestions/answer", response.error) };
      }
      if (typeof response.value !== "boolean") {
        const error: HarnessError = {
          code: "protocolError",
          message: "DeepSeek Harness userQuestions/answer returned an invalid receipt",
          retryable: false,
        };
        this.#fault(error);
        return { ok: false, error };
      }
      return { ok: true, value: response.value };
    } catch (error) {
      return {
        ok: false,
        error: this.#closed
          ? closedError()
          : unavailableError(error, "DeepSeek Harness userQuestions/answer failed"),
      };
    } finally {
      this.#operationControllers.delete(abort);
    }
  }

  #outlivesReleasedWait(pending: ActiveInteraction): boolean {
    const active = this.#active;
    return (
      !this.#closed &&
      !this.#closing &&
      pending.delivery.type === "question" &&
      pending.delivery.request.wait?.timed === true &&
      active !== undefined &&
      !active.terminal &&
      active.interactions.has(pending.interaction.interactionId)
    );
  }

  /** Keep a timed answer pending until its call's native result arrives or the interaction closes. */
  #holdAnswer(
    pending: ActiveInteraction,
    callId: string,
    answer: ModernQuestionAnswer,
  ): HeldTimedAnswer {
    const outcome = new Promise<TimedQuestionOutcome | null>((resolve) => {
      pending.heldAnswer = resolve;
    });
    return { callId, answer, outcome };
  }

  /** Apply the native result of a timed question's call to its Host interaction. */
  #observeTimedQuestion(
    active: ActiveHostTurn,
    callId: string,
    readOutcome: () => TimedQuestionOutcome,
  ): void {
    let interactionId: HostInteractionId | undefined;
    for (const candidate of active.interactions) {
      const delivery = this.#interactions.get(candidate)?.delivery;
      if (
        delivery?.type === "question" &&
        delivery.request.wait?.timed === true &&
        delivery.request.wait.callId === callId
      ) {
        interactionId = candidate;
        break;
      }
    }
    const pending = interactionId ? this.#interactions.get(interactionId) : undefined;
    if (!interactionId || !pending) return;
    const outcome = readOutcome();
    if (outcome === "continued") pending.continuation = "continued";
    const held = pending.heldAnswer;
    if (held) {
      // The held answer decides how this interaction closes.
      delete pending.heldAnswer;
      held(outcome);
      return;
    }
    // The call settled natively: answered elsewhere in time, skipped, cancelled, or failed.
    if (outcome !== "continued" && !pending.responding) {
      this.#closeInteraction(interactionId, outcome === "answered" ? "superseded" : "cancelled");
    }
  }

  #publishInteraction(delivery: ModernEventDelivery, active: ActiveHostTurn): void {
    const interactionId = hostInteractionIdSchema.parse(this.#randomUUID());
    if (this.#usedInteractionIds.has(interactionId)) {
      throw new ModernEventGatewayError(
        "protocolError",
        "DeepSeek Harness Host interaction identity was duplicated",
      );
    }
    let interaction: HostInteraction;
    if (delivery.type === "approval") {
      interaction = {
        type: "approval",
        interactionId,
        turnId: active.turnId,
        title:
          delivery.request.displayReason?.en ??
          delivery.request.reason ??
          `Allow ${delivery.request.toolName}?`,
        description: delivery.request.callId
          ? `${delivery.request.toolName} (${delivery.request.callId})`
          : delivery.request.toolName,
        subject: { type: "nativeAction" },
        actions: [
          { id: "allow-once", label: "Allow once", effect: "allowOnce" },
          { id: "reject", label: "Reject", effect: "deny" },
        ],
      };
    } else {
      const first = delivery.request.questions[0];
      if (!first) {
        throw new ModernEventGatewayError(
          "protocolError",
          "DeepSeek Harness Question request is empty",
        );
      }
      interaction = {
        type: "question",
        interactionId,
        turnId: active.turnId,
        title: first.header ?? "DeepSeek Harness question",
        questions: delivery.request.questions.map((question) => {
          const prompt = question.detail
            ? `${question.question}\n\n${question.detail}`
            : question.question;
          return question.options && question.options.length > 0
            ? {
                id: question.id,
                type: "choice" as const,
                prompt,
                options: question.options.map((option) => ({
                  value: option.label,
                  label: option.label,
                  ...(option.description ? { description: option.description } : {}),
                })),
                multiple: question.multiSelect === true,
                allowOther: question.intent === undefined,
                optional: false,
              }
            : {
                id: question.id,
                type: "text" as const,
                prompt,
                multiline: true,
                secret: false,
                optional: false,
              };
        }),
      };
    }
    this.#queuedDeliveries.delete(delivery.eventId);
    this.#usedInteractionIds.add(interactionId);
    this.#interactions.set(interactionId, { delivery, interaction, responding: false });
    this.#interactionByEventId.set(delivery.eventId, interactionId);
    active.interactions.add(interactionId);
    this.#channel.emit({ kind: "interaction", interaction });
  }

  #publishQueuedInteractions(active: ActiveHostTurn): void {
    for (const delivery of [...this.#queuedDeliveries.values()]) {
      this.#publishInteraction(delivery, active);
    }
  }

  #closeInteraction(
    interactionId: HostInteractionId,
    reason: InteractionClosedEvent["reason"],
  ): void {
    const pending = this.#interactions.get(interactionId);
    if (!pending) return;
    this.#interactions.delete(interactionId);
    this.#interactionByEventId.delete(pending.delivery.eventId);
    this.#active?.interactions.delete(interactionId);
    const held = pending.heldAnswer;
    delete pending.heldAnswer;
    held?.(null);
    this.#emit({
      type: "interaction.closed",
      interactionId,
      turnId: pending.interaction.turnId,
      reason,
    });
  }

  #closeActiveInteractions(active: ActiveHostTurn): void {
    for (const interactionId of [...active.interactions]) {
      const pending = this.#interactions.get(interactionId);
      if (pending?.continuation) {
        // DSH released this wait earlier; answers cannot cross into another Host Turn.
        this.#closeInteraction(interactionId, "expired");
        continue;
      }
      if (pending) void settleCancelledInteraction(pending.delivery).catch(() => undefined);
      this.#closeInteraction(interactionId, "cancelled");
    }
  }

  #closeAllInteractions(): void {
    for (const interactionId of [...this.#interactions.keys()]) {
      this.#closeInteraction(interactionId, "cancelled");
    }
    this.#queuedDeliveries.clear();
  }

  #readConfiguration(): ReturnType<typeof readModernConfigurationSnapshot> {
    return readModernConfigurationSnapshot({
      control: this.#control,
      sessionId: this.#sessionId,
      nativeRef: this.#nativeRef,
      modelCatalog: this.#modelCatalog,
      permissionModes: this.#permissionModes,
    });
  }

  #onConfigurationProjection(): void {
    if (this.#closed) return;
    this.#configurationRevision += 1;
    if (this.#configuring) {
      this.#configurationDirty = true;
      return;
    }
    try {
      this.#publishConfiguration(false);
    } catch (error) {
      this.#fault(configurationOrProtocolError(error, "DeepSeek Harness configuration changed"));
    }
  }

  #publishConfiguration(force: boolean): void {
    const next = this.#readConfiguration().state;
    const changed = JSON.stringify(next) !== JSON.stringify(this.#state);
    this.#state = next;
    this.#configurationDirty = false;
    if (force || changed) this.#emit({ type: "session.state.changed", state: next });
  }

  #configurationBusy(area: string, allowActiveTurn = false): HarnessError | undefined {
    if (
      this.#configuring ||
      this.#reading ||
      (!allowActiveTurn &&
        (this.#active ||
          this.#buffer ||
          this.#pendingByRequestId.size > 0 ||
          this.#activeCommand ||
          this.#commandAdmission ||
          this.#queuedDeliveries.size > 0))
    ) {
      return busyError(`select ${area}`);
    }
    return undefined;
  }

  async #selectModel(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    const busy = this.#configurationBusy("a Model", true);
    if (busy) return { ok: false, error: busy };
    let initial: ReturnType<typeof modernSelectionForModel> | undefined;
    try {
      initial = modernSelectionForModel(this.#modelCatalog, command.model);
    } catch (error) {
      if (!this.#refreshModelCatalog) {
        return { ok: false, error: configurationOrProtocolError(error, "Model selection failed") };
      }
    }
    return this.#runConfiguration(async (signal) => {
      let catalog = this.#modelCatalog;
      let requested = initial;
      if (!requested) {
        let refreshed: ModernModelCatalogSnapshot;
        try {
          refreshed = await this.#refreshModelCatalog!();
        } catch (error) {
          throw new ModernCatalogRefreshError(catalogRefreshError(error));
        }
        requested = modernSelectionForModel(refreshed, command.model);
        catalog = refreshed;
      }
      const selected = await selectModernModel(
        this.#remote,
        this.#control,
        this.#sessionId,
        catalog,
        requested,
        signal,
      );
      this.#modelCatalog = catalog;
      return { value: { completed: true } as const, changed: selected.changed };
    });
  }

  async #selectThinking(
    command: ThinkingSelectCommand,
  ): Promise<HarnessResult<ThinkingSelectCompleted>> {
    const busy = this.#configurationBusy("Thinking", true);
    if (busy) return { ok: false, error: busy };
    let requested;
    try {
      const current = this.#readConfiguration();
      requested = modernSelectionForModel(
        this.#modelCatalog,
        current.state.effectiveModel as HarnessModelRef,
        command.thinkingOptionId,
      );
    } catch (error) {
      return {
        ok: false,
        error: configurationOrProtocolError(error, "Thinking selection failed"),
      };
    }
    return this.#runConfiguration(async (signal) => {
      const selected = await selectModernModel(
        this.#remote,
        this.#control,
        this.#sessionId,
        this.#modelCatalog,
        requested,
        signal,
      );
      return { value: { completed: true } as const, changed: selected.changed };
    });
  }

  async #selectPermissionMode(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>> {
    if (!this.#permissionModes) {
      return { ok: false, error: unsupportedError(command.type) };
    }
    const busy = this.#configurationBusy("a Permission Mode");
    if (busy) return { ok: false, error: busy };
    return this.#runConfiguration(async (signal) => {
      const selected = await selectModernPermissionMode(
        this.#remote,
        this.#control,
        this.#sessionId,
        this.#permissionModes,
        command.permissionModeId,
        signal,
      );
      return { value: { completed: true } as const, changed: selected.changed };
    });
  }

  async #runConfiguration<T extends { readonly completed: true }>(
    operation: (signal: AbortSignal) => Promise<{ readonly value: T; readonly changed: boolean }>,
  ): Promise<HarnessResult<T>> {
    const abort = new AbortController();
    this.#configuring = true;
    this.#operationControllers.add(abort);
    try {
      const result = await operation(abort.signal);
      if (this.#closed || this.#closing) return { ok: false, error: closedError() };
      this.#publishConfiguration(true);
      return { ok: true, value: result.value };
    } catch (error) {
      if (this.#faulted) return { ok: false, error: this.#faulted };
      if (this.#closed || this.#closing) return { ok: false, error: closedError() };
      const failure = configurationOrProtocolError(error, "DeepSeek Harness configuration failed");
      if (configurationFailureRequiresSessionFault(error)) this.#fault(failure);
      return { ok: false, error: failure };
    } finally {
      this.#operationControllers.delete(abort);
      this.#configuring = false;
      if (!this.#closed && this.#configurationDirty) {
        try {
          this.#publishConfiguration(false);
        } catch (error) {
          this.#fault(
            configurationOrProtocolError(error, "DeepSeek Harness configuration changed"),
          );
        }
      }
      this.#activateBufferedAutonomous();
    }
  }

  async #start(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>> {
    if (
      !Array.isArray(command.input) ||
      command.input.length === 0 ||
      command.input.some((part) => part.type !== "text" || typeof part.text !== "string") ||
      !command.input.some(({ text }) => text.trim().length > 0)
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "DeepSeek Harness Turn input must contain text",
          retryable: false,
        },
      };
    }
    if (
      this.#pendingByRequestId.size > 0 ||
      this.#buffer !== undefined ||
      this.#active !== undefined ||
      this.#activeCommand !== undefined ||
      this.#commandAdmission !== undefined ||
      this.#queuedDeliveries.size > 0 ||
      this.#configuring ||
      this.#reading ||
      this.#acceptedTurnIds.has(command.turnId)
    ) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "DeepSeek Harness Session already has a pending Host Turn",
          retryable: true,
        },
      };
    }

    const requestId = this.#randomUUID();
    if (
      !requestId ||
      this.#pendingByRequestId.has(requestId) ||
      this.#pendingSteersByRequestId.has(requestId) ||
      this.#boundRequestIds.has(requestId)
    ) {
      return {
        ok: false,
        error: {
          code: "internalError",
          message: "DeepSeek Harness request identity generation failed",
          retryable: false,
        },
      };
    }
    const abort = new AbortController();
    const pending: PendingPrompt = {
      command,
      requestId,
      abort,
      admissionObserved: false,
      observed: false,
      admitted: false,
      terminal: false,
      publishScheduled: false,
      grace: undefined,
      correlationTimer: undefined,
    };
    this.#pendingByRequestId.set(requestId, pending);
    this.#operationControllers.add(abort);
    try {
      const response = await callAbortable(
        this.#remote.call<unknown>(
          "session/prompt",
          {
            request: {
              requestId,
              sessionId: this.#sessionId,
              mode: "queue",
              content: command.input.map(({ text }) => ({ type: "text", text })),
            },
          },
          abort.signal,
        ),
        abort.signal,
      );
      if (!response.ok) {
        if (pending.admissionObserved) {
          pending.admitted = true;
          this.#acceptedTurnIds.add(command.turnId);
          const error: HarnessError = {
            code: "protocolError",
            message: "DeepSeek Harness session/prompt rejected an already durable prompt requestId",
            retryable: false,
          };
          this.#fault(error);
          return { ok: false, error };
        }
        this.#rejectPending(pending);
        return { ok: false, error: remoteFailure("session/prompt", response.error) };
      }
      if (!acceptedValue(response.value)) {
        if (pending.admissionObserved) {
          pending.admitted = true;
          this.#acceptedTurnIds.add(command.turnId);
        } else this.#rejectPending(pending);
        const error: HarnessError = {
          code: "protocolError",
          message: "DeepSeek Harness session/prompt returned an invalid receipt",
          retryable: false,
        };
        this.#fault(error);
        return { ok: false, error };
      }
      return this.#acceptPrompt(pending);
    } catch (error) {
      if (this.#faulted) return { ok: false, error: this.#faulted };
      if (this.#closed || this.#closing) return { ok: false, error: closedError() };
      if (pending.admissionObserved) return this.#acceptPrompt(pending);

      // The Modern protocol has no requestId idempotency guarantee. Do not resend an uncertain prompt:
      // wait briefly for its durable requestId echo, then fail the Session closed.
      const resolution = await this.#beginPromptCorrelationGrace(
        pending,
        unavailableError(
          error,
          "session/prompt outcome remained uncertain after correlation grace",
          false,
        ),
      );
      if (resolution.kind === "accepted") {
        if (this.#faulted) return { ok: false, error: this.#faulted };
        if (this.#closed || this.#closing) return { ok: false, error: closedError() };
        return this.#acceptPrompt(pending);
      }
      if (resolution.kind === "closed") return { ok: false, error: closedError() };
      return { ok: false, error: resolution.error };
    } finally {
      this.#operationControllers.delete(abort);
    }
  }

  #acceptPrompt(pending: PendingPrompt): HarnessResult<TurnStartAccepted> {
    pending.admitted = true;
    this.#acceptedTurnIds.add(pending.command.turnId);
    this.#scheduleBoundTurn(pending);
    this.#armAcceptedPromptCorrelation(pending);
    return { ok: true, value: { turnId: pending.command.turnId } };
  }

  #canSteerActiveTurn(turnId?: HostTurnId): boolean {
    if (this.#closed || this.#closing || this.#faulted) return false;
    const active = this.#active;
    if (!active || active.terminal) return false;
    if (turnId !== undefined && active.turnId !== turnId) return false;
    if (active.cancelAcknowledged || active.cancelPromise) return false;
    if (active.interactions.size > 0) return false;
    if (active.compaction || this.#buffer?.compacting) return false;
    if (this.#activeCommand || this.#commandAdmission) return false;
    return true;
  }

  async #steer(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    if (this.#closed || this.#closing) return { ok: false, error: closedError() };
    if (command.imagePaths?.length) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness native steer does not support image attachments"),
      };
    }
    if (
      !Array.isArray(command.input) ||
      command.input.length === 0 ||
      command.input.some((part) => part.type !== "text" || typeof part.text !== "string") ||
      !command.input.some(({ text }) => text.trim().length > 0)
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "DeepSeek Harness steer input must contain text",
          retryable: false,
        },
      };
    }
    const active = this.#active;
    if (!active || active.terminal || active.turnId !== command.turnId) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target is not the active Turn"),
      };
    }
    if (active.cancelAcknowledged || active.cancelPromise) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target is being cancelled"),
      };
    }
    if (active.interactions.size > 0) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target has pending interactions"),
      };
    }
    if (active.compaction || this.#buffer?.compacting) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness steer target is compacting"),
      };
    }
    if (this.#activeCommand || this.#commandAdmission) {
      return {
        ok: false,
        error: invalidState("DeepSeek Harness has an active command"),
      };
    }

    const requestId = this.#randomUUID();
    if (
      !requestId ||
      this.#pendingByRequestId.has(requestId) ||
      this.#pendingSteersByRequestId.has(requestId) ||
      this.#boundRequestIds.has(requestId)
    ) {
      return {
        ok: false,
        error: {
          code: "internalError",
          message: "DeepSeek Harness request identity generation failed",
          retryable: false,
        },
      };
    }

    let resolve!: (outcome: SteerWaitOutcome) => void;
    const promise = new Promise<SteerWaitOutcome>((settle) => {
      resolve = settle;
    });
    const abort = new AbortController();
    const pendingSteer: PendingSteer = {
      requestId,
      turnId: active.turnId,
      nativeTurn: active.nativeTurn,
      expectedTexts: command.input.map(({ text }) => text),
      abort,
      admissionObserved: false,
      confirmed: false,
      settled: false,
      timer: undefined,
      resolve,
      promise,
    };
    this.#pendingSteersByRequestId.set(requestId, pendingSteer);
    this.#operationControllers.add(abort);
    try {
      const rpcPromise = this.#remote.call<unknown>(
        "session/prompt",
        {
          request: {
            requestId,
            sessionId: this.#sessionId,
            mode: "steer",
            content: command.input.map(({ text }) => ({ type: "text", text })),
          },
        },
        abort.signal,
      );
      void rpcPromise.catch(() => undefined);
      const response = await callAbortable(rpcPromise, abort.signal);
      if (!response.ok) {
        if (pendingSteer.confirmed) {
          return { ok: true, value: { accepted: true } };
        }
        if (pendingSteer.admissionObserved) {
          this.#settlePendingSteer(pendingSteer, {
            kind: "unknown",
            message: "DeepSeek Harness session/prompt steer rejected after admission was observed",
          });
          throw new Error(
            "DeepSeek Harness session/prompt steer rejected after admission was observed",
          );
        }
        this.#settlePendingSteer(pendingSteer, {
          kind: "unknown",
          message: "DeepSeek Harness session/prompt steer was rejected",
        });
        return { ok: false, error: remoteFailure("session/prompt", response.error) };
      }
      if (!acceptedValue(response.value)) {
        if (pendingSteer.confirmed) {
          return { ok: true, value: { accepted: true } };
        }
        const message = "DeepSeek Harness session/prompt steer returned an invalid receipt";
        this.#settlePendingSteer(pendingSteer, { kind: "unknown", message });
        throw new Error(message);
      }
    } catch (error) {
      if (pendingSteer.confirmed) {
        return { ok: true, value: { accepted: true } };
      }
      if (pendingSteer.settled) {
        const outcome = await pendingSteer.promise;
        if (outcome.kind === "confirmed") {
          return { ok: true, value: { accepted: true } };
        }
        throw new Error(outcome.message);
      }
      if (this.#closed || this.#closing || this.#faulted || this.#active !== active) {
        const message =
          error instanceof Error
            ? error.message
            : "DeepSeek Harness steer outcome remained unknown";
        this.#settlePendingSteer(pendingSteer, { kind: "unknown", message });
        throw new Error(message);
      }
      // The request may already have reached the gateway; wait for same-Turn durable echo
      // within the confirmation window before declaring the outcome unknown.
      const outcome = await this.#awaitSteerConfirmation(pendingSteer);
      if (outcome.kind === "confirmed") {
        return { ok: true, value: { accepted: true } };
      }
      throw new Error(outcome.message);
    } finally {
      this.#operationControllers.delete(abort);
    }

    // RPC ack only confirms gateway admission; require a matching durable user/message
    // event in the same nativeTurn before confirming insertion.
    if (pendingSteer.confirmed) {
      return { ok: true, value: { accepted: true } };
    }
    const outcome = await this.#awaitSteerConfirmation(pendingSteer);
    if (outcome.kind === "confirmed") {
      return { ok: true, value: { accepted: true } };
    }
    throw new Error(outcome.message);
  }

  #awaitSteerConfirmation(pendingSteer: PendingSteer): Promise<SteerWaitOutcome> {
    if (!pendingSteer.settled && pendingSteer.timer === undefined) {
      const timer = setTimeout(() => {
        if (pendingSteer.timer !== timer) return;
        this.#settlePendingSteer(pendingSteer, {
          kind: "unknown",
          message:
            "DeepSeek Harness steer was admitted but not confirmed in the active Turn before timeout",
        });
      }, this.#steerConfirmationTimeoutMs);
      pendingSteer.timer = timer;
    }
    return pendingSteer.promise;
  }

  #settlePendingSteer(pendingSteer: PendingSteer, outcome: SteerWaitOutcome): void {
    if (pendingSteer.settled) return;
    pendingSteer.settled = true;
    if (pendingSteer.timer !== undefined) {
      clearTimeout(pendingSteer.timer);
      pendingSteer.timer = undefined;
    }
    if (this.#pendingSteersByRequestId.get(pendingSteer.requestId) === pendingSteer) {
      this.#pendingSteersByRequestId.delete(pendingSteer.requestId);
    }
    pendingSteer.resolve(outcome);
    if (!pendingSteer.abort.signal.aborted) {
      pendingSteer.abort.abort();
    }
  }

  #settlePendingSteersForTurn(nativeTurn: number, message: string): void {
    for (const pendingSteer of [...this.#pendingSteersByRequestId.values()]) {
      if (pendingSteer.nativeTurn === nativeTurn) {
        this.#settlePendingSteer(pendingSteer, { kind: "unknown", message });
      }
    }
  }

  #settleAllPendingSteers(message: string): void {
    for (const pendingSteer of [...this.#pendingSteersByRequestId.values()]) {
      this.#settlePendingSteer(pendingSteer, { kind: "unknown", message });
    }
  }

  #armAcceptedPromptCorrelation(pending: PendingPrompt): void {
    // DSH can compact in pre-step before appending the requestId-bearing user message.
    // Wait for native completion rather than timing out a known accepted prompt.
    if (!pending.buffer && !pending.correlationTimer && !this.#buffer?.compacting) {
      const timer = setTimeout(() => {
        if (pending.correlationTimer !== timer) return;
        pending.correlationTimer = undefined;
        this.#fault({
          code: "protocolError",
          message:
            "DeepSeek Harness accepted session/prompt but did not produce a correlatable durable user message within the correlation grace",
          retryable: false,
        });
      }, this.#acceptedCorrelationTimeoutMs);
      pending.correlationTimer = timer;
    }
  }

  #beginPromptCorrelationGrace(
    pending: PendingPrompt,
    timeoutFailure: HarnessError,
  ): Promise<PromptGraceResolution> {
    if (pending.grace) return pending.grace.promise;
    let resolve!: (resolution: PromptGraceResolution) => void;
    const promise = new Promise<PromptGraceResolution>((settle) => {
      resolve = settle;
    });
    const grace: PromptCorrelationGrace = {
      promise,
      resolve,
      timer: undefined,
      settled: false,
    };
    pending.grace = grace;
    grace.timer = setTimeout(() => {
      if (
        !this.#settlePromptCorrelationGrace(pending, {
          kind: "timeout",
          error: timeoutFailure,
        })
      ) {
        return;
      }
      this.#fault(timeoutFailure);
    }, this.#promptCorrelationGraceMs);
    return promise;
  }

  #settlePromptCorrelationGrace(
    pending: PendingPrompt,
    resolution: PromptGraceResolution,
  ): boolean {
    const grace = pending.grace;
    if (!grace || grace.settled) return false;
    grace.settled = true;
    if (grace.timer) clearTimeout(grace.timer);
    grace.timer = undefined;
    pending.grace = undefined;
    grace.resolve(resolution);
    return true;
  }

  async #listHarnessCommands(): Promise<
    HarnessResult<ReturnType<typeof deepSeekHarnessCommandCatalog>>
  > {
    if (this.#closed || this.#closing) return { ok: false, error: closedError() };
    return { ok: true, value: deepSeekHarnessCommandCatalog() };
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    if (this.#closed || this.#closing) return { ok: false, error: closedError() };
    const parsed = parseDeepSeekHarnessCommand(command);
    if (!parsed.ok) return parsed;
    if (this.#hasCommandConflict() || this.#acceptedTurnIds.has(command.turnId)) {
      return { ok: false, error: busyError("execute a command") };
    }

    const admission: CommandAdmission = {
      turnId: command.turnId,
      abort: new AbortController(),
      configurationRevision: this.#configurationRevision,
      cancellationRequested: false,
    };
    this.#commandAdmission = admission;
    this.#operationControllers.add(admission.abort);
    try {
      const catalog = await this.#listHarnessCommands();
      if (!catalog.ok) return catalog;
      if (this.#closed || this.#closing) return { ok: false, error: closedError() };
      if (admission.cancellationRequested) {
        return { ok: false, error: invalidState("DeepSeek Harness command was cancelled") };
      }
      if (!catalog.value.commands.some(({ id }) => id === parsed.value.commandId)) {
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: `DeepSeek Harness does not currently expose command '${command.commandId}'`,
            retryable: false,
          },
        };
      }
      if (
        this.#hasCommandConflict(true) ||
        this.#configurationRevision !== admission.configurationRevision
      ) {
        return { ok: false, error: busyError("execute a command") };
      }

      const itemId = modernItemId(this.#sessionId, `host-command:${command.turnId}`);
      const item: ActiveCommand["item"] =
        parsed.value.commandId === "dsh.compact"
          ? { type: "contextCompaction", itemId }
          : { type: "commandExecution", itemId, command: parsed.value.line };
      const active: ActiveCommand = {
        command,
        line: parsed.value.line,
        abort: new AbortController(),
        item,
        cancellationRequested: false,
      };
      this.#activeCommand = active;
      this.#acceptedTurnIds.add(command.turnId);
      this.#operationControllers.add(active.abort);
      this.#emit({ type: "turn.started", turnId: command.turnId });
      this.#emit({ type: "item.started", turnId: command.turnId, item });
      void this.#runHarnessCommand(active);
      return { ok: true, value: { turnId: command.turnId } };
    } finally {
      this.#operationControllers.delete(admission.abort);
      if (this.#commandAdmission === admission) this.#commandAdmission = undefined;
      this.#activateBufferedAutonomous();
    }
  }

  #hasCommandConflict(ignoreOwnOperation = false): boolean {
    return Boolean(
      this.#active ||
      this.#buffer ||
      this.#pendingByRequestId.size > 0 ||
      this.#activeCommand ||
      (!ignoreOwnOperation && this.#commandAdmission) ||
      this.#queuedDeliveries.size > 0 ||
      this.#configuring ||
      this.#reading,
    );
  }

  async #runHarnessCommand(active: ActiveCommand): Promise<void> {
    try {
      const execution = await executeModernCommand(
        this.#remote,
        this.#sessionId,
        active.line,
        active.abort.signal,
      );
      if (this.#activeCommand !== active) return;
      if (!execution) {
        this.#finishCommand(active, {
          status: "failed",
          error: {
            code: "nativeFailure",
            message: `DeepSeek Harness did not resolve registered command '${active.command.commandId}'`,
            retryable: false,
          },
        });
        return;
      }
      if (execution.result.kind === "success") {
        this.#finishCommand(active, { status: "succeeded" }, execution.result.text);
      } else if (
        active.cancellationRequested ||
        (active.command.commandId === "dsh.compact" &&
          execution.result.text === DSH_COMPACT_CANCELLED)
      ) {
        this.#finishCommand(
          active,
          { status: "cancelled", reason: execution.result.text },
          execution.result.text,
        );
      } else {
        this.#finishCommand(
          active,
          {
            status: "failed",
            error: {
              code:
                active.command.commandId === "dsh.compact" &&
                execution.result.text === DSH_COMPACT_BUSY
                  ? "sessionBusy"
                  : "nativeFailure",
              message: execution.result.text,
              retryable: true,
            },
          },
          execution.result.text,
        );
      }
    } catch (error) {
      if (this.#activeCommand !== active) return;
      if (active.cancellationRequested || active.abort.signal.aborted) {
        this.#finishCommand(active, {
          status: "cancelled",
          reason:
            active.command.commandId === "dsh.compact"
              ? "DeepSeek Harness context compaction was cancelled"
              : "DeepSeek Harness command was cancelled",
        });
      } else {
        const failure = commandHarnessError(error);
        if (commandFailureRequiresSessionFault(error)) this.#fault(failure);
        else this.#finishCommand(active, { status: "failed", error: failure });
      }
    } finally {
      this.#operationControllers.delete(active.abort);
    }
  }

  #finishCommand(active: ActiveCommand, outcome: HostItemOutcome, output?: string): void {
    if (this.#activeCommand !== active) return;
    this.#activeCommand = undefined;
    const item =
      active.item.type === "commandExecution" && output !== undefined
        ? { ...active.item, output }
        : active.item;
    this.#emit({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot: { item, outcome },
    });
    this.#emit({ type: "turn.completed", turnId: active.command.turnId, outcome });
    this.#activateBufferedAutonomous();
  }

  #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const admission = this.#commandAdmission;
    if (admission?.turnId === command.turnId) {
      if (!admission.cancellationRequested) {
        admission.cancellationRequested = true;
        admission.abort.abort(new OperationAborted());
      }
      return Promise.resolve({ ok: true, value: { cancellationRequested: true } });
    }
    const activeCommand = this.#activeCommand;
    if (activeCommand?.command.turnId === command.turnId) {
      if (!activeCommand.cancellationRequested) {
        activeCommand.cancellationRequested = true;
        activeCommand.abort.abort(new OperationAborted());
      }
      return Promise.resolve({ ok: true, value: { cancellationRequested: true } });
    }
    const active = this.#active;
    if (!active || active.terminal || active.turnId !== command.turnId) {
      return Promise.resolve({
        ok: false,
        error: invalidState("DeepSeek Harness cancel requires the active Turn"),
      });
    }
    if (active.cancelAcknowledged) {
      return Promise.resolve({ ok: true, value: { cancellationRequested: true } });
    }
    if (active.cancelPromise) return active.cancelPromise;
    const operation = this.#requestNativeCancel(active);
    active.cancelPromise = operation;
    return operation;
  }

  #requestNativeCancel(
    active: ActiveHostTurn | undefined,
  ): Promise<HarnessResult<TurnCancelAccepted>> {
    const abort = new AbortController();
    this.#operationControllers.add(abort);
    const operation = (async (): Promise<HarnessResult<TurnCancelAccepted>> => {
      try {
        const response = await callAbortable(
          this.#remote.call<unknown>(
            "session/cancel",
            { request: { sessionId: this.#sessionId } },
            abort.signal,
          ),
          abort.signal,
        );
        if (!response.ok) {
          return { ok: false, error: remoteFailure("session/cancel", response.error) };
        }
        if (!acceptedValue(response.value)) {
          const error: HarnessError = {
            code: "protocolError",
            message: "DeepSeek Harness session/cancel returned an invalid receipt",
            retryable: false,
          };
          this.#fault(error);
          return { ok: false, error };
        }
        if (active) active.cancelAcknowledged = true;
        return { ok: true, value: { cancellationRequested: true } };
      } catch (error) {
        return {
          ok: false,
          error: this.#closed ? closedError() : unavailableError(error, "session/cancel failed"),
        };
      } finally {
        this.#operationControllers.delete(abort);
        if (active && !active.cancelAcknowledged) delete active.cancelPromise;
      }
    })();
    return operation;
  }

  async #pump(): Promise<void> {
    let replacementUsed = false;
    while (!this.#closed) {
      const journal = this.#journal;
      try {
        for await (const item of journal.live) {
          if (this.#closed) return;
          if (this.#assistantRebaseline && (!("frame" in item) || item.frame.type !== "start")) {
            this.#discardAssistantAttempt();
            this.#assistantRebaseline = false;
          }
          if ("frame" in item) this.#receiveAssistantFrame(item.frame);
          else this.#appendJournalEvent(item);
        }
        if (this.#closed) return;
        throw new ModernJournalError("unavailable", "DeepSeek Harness journal ended unexpectedly");
      } catch (error) {
        if (this.#closed) return;
        if (!replacementUsed && isRecoverableJournalFailure(error)) {
          replacementUsed = true;
          try {
            await this.#replaceJournal(journal);
            continue;
          } catch (replacementError) {
            if (!this.#closed) this.#fault(journalFailure(replacementError));
            return;
          }
        }
        this.#fault(journalFailure(error));
        return;
      }
    }
  }

  #appendJournalEvent(event: ModernJournalEvent): void {
    const bytes = journalEventBytes(event);
    if (bytes > this.#maxHistoryBytes - this.#historyBytes) {
      throw new ModernJournalError(
        "limitExceeded",
        "DeepSeek Harness journal exceeded maxHistoryBytes",
      );
    }
    this.#validator.accept(event);
    this.#observeAssistantSettlement(event);
    this.#events.push(event);
    this.#workingDirectory = modernWorkingDirectory(this.#workingDirectory, event);
    this.#latestCacheHitRatePercent =
      modernSettlementCacheHitRate(event, this.#profile) ?? this.#latestCacheHitRatePercent;
    this.#meterUsage(event);
    this.#historyBytes += bytes;
    this.#receive(event);
  }

  #receiveAssistantFrame(frame: ModernJournalAssistantStream["frame"]): void {
    switch (frame.type) {
      case "start": {
        const previous = this.#assistantAttempt;
        if (this.#assistantRebaseline && previous?.attemptId === frame.attemptId) {
          if (
            previous.startedAfterSeq !== frame.startedAfterSeq ||
            previous.turn !== frame.turn ||
            previous.step !== frame.step
          ) {
            throw new ModernJournalDesyncError("DSH Assistant baseline changed attempt identity");
          }
          previous.nextIndex = 0;
          this.#assistantRebaseline = false;
          return;
        }
        if (previous && !previous.ended && !this.#assistantRebaseline && frame.revision !== 1) {
          throw new ModernJournalDesyncError("DSH Assistant attempts overlap");
        }
        if (frame.startedAfterSeq > this.#events.length - 1) {
          throw new ModernJournalDesyncError(
            "DSH Assistant attempt starts after the durable cursor",
          );
        }
        this.#discardAssistantAttempt();
        this.#assistantRebaseline = false;
        let settlement: ModernJournalEvent | undefined;
        for (let index = frame.startedAfterSeq + 1; index < this.#events.length; index += 1) {
          const event = this.#events[index];
          if (
            event &&
            event.seq > frame.startedAfterSeq &&
            isRecord(event.data) &&
            event.data.turn === frame.turn &&
            event.data.step === frame.step &&
            (event.type === "assistant/attempt" ||
              (event.type === "assistant/message" && event.surfaceOp === "append"))
          ) {
            settlement = event;
            break;
          }
        }
        this.#assistantAttempt = {
          attemptId: frame.attemptId,
          startedAfterSeq: frame.startedAfterSeq,
          turn: frame.turn,
          step: frame.step,
          chunks: [],
          nextIndex: 0,
          projectedChunks: 0,
          retainedBytes: 0,
          ended: false,
          projected: settlement !== undefined,
          ...(settlement
            ? {
                settlement: {
                  eventType: settlement.type as "assistant/message" | "assistant/attempt",
                  seq: settlement.seq,
                },
              }
            : {}),
        };
        const buffer = this.#buffer;
        if (buffer?.nativeTurn === frame.turn && buffer.sawUserMessage) {
          buffer.reachedCorrelationBoundary = true;
          this.#activateBufferedAutonomous();
        }
        return;
      }
      case "chunk": {
        const attempt = this.#assistantAttempt;
        if (!attempt || attempt.ended || attempt.attemptId !== frame.attemptId) return;
        if (frame.index !== attempt.nextIndex) {
          throw new ModernJournalDesyncError("DSH Assistant stream is not attempt-contiguous");
        }
        this.#profile.validateChunk(frame.chunk);
        const replayed = attempt.chunks[frame.index];
        if (replayed) {
          if (replayed.time !== frame.time || !isDeepStrictEqual(replayed.chunk, frame.chunk)) {
            throw new ModernJournalDesyncError(
              "DSH Assistant baseline conflicts with streamed chunks",
            );
          }
          attempt.nextIndex += 1;
          return;
        }
        const bytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
        if (bytes > this.#maxBufferedLiveBytes - attempt.retainedBytes) {
          throw new ModernJournalError(
            "limitExceeded",
            "DSH Assistant attempt exceeded maxBufferedLiveBytes",
          );
        }
        attempt.retainedBytes += bytes;
        attempt.chunks.push(frame);
        attempt.nextIndex += 1;
        this.#projectAssistantLiveChunks();
        return;
      }
      case "end": {
        const attempt = this.#assistantAttempt;
        if (!attempt || attempt.attemptId !== frame.attemptId || attempt.ended) return;
        if (frame.index !== attempt.nextIndex || frame.index !== attempt.chunks.length) {
          throw new ModernJournalDesyncError("DSH Assistant stream ended outside its attempt");
        }
        if (frame.outcome.kind === "abandoned") {
          if (attempt.settlement) {
            throw new ModernJournalDesyncError(
              "DSH abandoned Assistant attempt has a durable settlement",
            );
          }
          this.#discardAssistantAttempt();
          return;
        }
        if (
          !attempt.settlement ||
          attempt.settlement.eventType !== frame.outcome.eventType ||
          attempt.settlement.seq !== frame.outcome.seq
        ) {
          if (this.#matchesDurableAssistantSettlement(attempt, frame.outcome)) {
            this.#assistantAttempt = undefined;
            return;
          }
          throw new ModernJournalDesyncError(
            "DSH Assistant settlement does not match its stream end",
          );
        }
        attempt.ended = true;
        if (attempt.projected) this.#assistantAttempt = undefined;
      }
    }
  }

  #discardAssistantAttempt(): void {
    const attempt = this.#assistantAttempt;
    const active = this.#active;
    if (attempt && !attempt.projected && active?.nativeTurn === attempt.turn && active.agent) {
      this.#cancelAgentItem(active);
    }
    if (attempt && active?.reasoning?.attemptId === attempt.attemptId) {
      this.#cancelReasoningItem(active);
    }
    this.#assistantAttempt = undefined;
  }

  #cancelAgentItem(active: ActiveHostTurn): void {
    const agent = active.agent;
    if (!agent) return;
    this.#flushAgent(active, agent);
    agent.item = { ...agent.item, text: agent.item.text + CANCELLED_ASSISTANT_ATTEMPT_SUFFIX };
    this.#emit({
      type: "item.updated",
      turnId: active.turnId,
      itemId: agent.item.itemId,
      update: { type: "text.append", text: CANCELLED_ASSISTANT_ATTEMPT_SUFFIX },
    });
    delete active.agent;
    this.#completeItem(active, agent.item, { status: "cancelled" });
  }

  #cancelReasoningItem(active: ActiveHostTurn): void {
    const reasoning = active.reasoning;
    if (!reasoning) return;
    delete active.reasoning;
    this.#completeItem(active, reasoning.item, { status: "cancelled" });
  }

  #projectAssistantLiveChunks(): void {
    const attempt = this.#assistantAttempt;
    const active = this.#active;
    if (
      !attempt ||
      attempt.projected ||
      !active ||
      active.terminal ||
      active.nativeTurn !== attempt.turn
    )
      return;
    while (attempt.projectedChunks < attempt.chunks.length) {
      const frame = attempt.chunks[attempt.projectedChunks++];
      if (frame)
        this.#projectAssistantChunk(active, frame.chunk, attempt.step, false, attempt.attemptId);
    }
  }

  #matchesDurableAssistantSettlement(
    attempt: BufferedAssistantAttempt,
    outcome: Extract<
      Extract<ModernJournalAssistantStream["frame"], { type: "end" }>["outcome"],
      { kind: "committed" }
    >,
  ): boolean {
    const event = this.#events[outcome.seq];
    return Boolean(
      event?.seq === outcome.seq &&
      event.type === outcome.eventType &&
      isRecord(event.data) &&
      event.data.turn === attempt.turn &&
      event.data.step === attempt.step &&
      event.seq > attempt.startedAfterSeq &&
      (event.type === "assistant/attempt" || event.surfaceOp === "append"),
    );
  }

  #observeAssistantSettlement(event: ModernJournalEvent): void {
    const attempt = this.#assistantAttempt;
    if (
      !attempt ||
      !isRecord(event.data) ||
      (event.type !== "assistant/attempt" &&
        (event.type !== "assistant/message" || event.surfaceOp !== "append")) ||
      event.data.turn !== attempt.turn ||
      event.data.step !== attempt.step ||
      event.seq <= attempt.startedAfterSeq
    ) {
      return;
    }
    if (attempt.settlement) {
      throw new ModernHistoryError(
        "protocolError",
        "DSH Assistant attempt has multiple durable settlements",
      );
    }
    attempt.settlement = { eventType: event.type, seq: event.seq };
  }

  #projectAssistantSettlement(
    active: ActiveHostTurn,
    event: ModernJournalEvent,
    initialReplay: boolean,
  ): void {
    const attempt = this.#assistantAttempt;
    if (!attempt || attempt.settlement?.seq !== event.seq || attempt.projected) return;
    if (event.type === "assistant/message") {
      if (!initialReplay) this.#projectAssistantLiveChunks();
    } else {
      this.#cancelAgentItem(active);
      this.#cancelReasoningItem(active);
    }
    attempt.projected = true;
    if (attempt.ended) this.#assistantAttempt = undefined;
  }

  async #replaceJournal(previous: ModernJournal): Promise<void> {
    let replacement: ModernJournal | undefined;
    let adopted = false;
    try {
      const options: ModernJournalOptions = {
        profile: this.#profile,
        maxEvents: this.#maxEvents,
        maxHistoryBytes: this.#maxHistoryBytes,
        maxBufferedLiveBytes: this.#maxBufferedLiveBytes,
        openingTimeoutMs: this.#recoveryOpenTimeoutMs,
        signal: this.#journalLifetime.signal,
      };
      replacement = await openModernJournal(
        this.#remote,
        {
          sessionId: this.#sessionId,
          ...(previous.header.cwd === undefined ? {} : { cwd: previous.header.cwd }),
        },
        options,
      );
      if (this.#closed) return;
      if (!isDeepStrictEqual(replacement.header, previous.header)) {
        throw new ModernJournalError(
          "protocolError",
          "DeepSeek Harness replacement journal changed immutable Session metadata",
        );
      }
      if (replacement.events.length < this.#events.length) {
        throw new ModernJournalError(
          "protocolError",
          "DeepSeek Harness replacement journal is behind the committed history",
        );
      }
      for (let index = 0; index < this.#events.length; index += 1) {
        if (!isDeepStrictEqual(replacement.events[index], this.#events[index])) {
          throw new ModernJournalError(
            "protocolError",
            "DeepSeek Harness replacement journal conflicts with committed history",
          );
        }
      }

      const validator = new ModernEventValidator(this.#maxEvents, this.#profile);
      for (const event of replacement.events) validator.accept(event);
      journalHistoryBytes(replacement.events, this.#maxHistoryBytes);
      const suffix = replacement.events.slice(this.#events.length);

      this.#journal = replacement;
      adopted = true;
      this.#control.seed(this.#sessionId, replacement.projections);
      if (this.#closed) return;
      for (const event of suffix) {
        if (this.#closed) return;
        // Recovery omits stream end frames; a durable settlement retires the old attempt.
        if (this.#assistantAttempt?.settlement) this.#discardAssistantAttempt();
        this.#appendJournalEvent(event);
      }
      this.#assistantRebaseline = true;
    } finally {
      const closing: Promise<void>[] = [previous.close()];
      if (replacement && !adopted) closing.push(replacement.close());
      await Promise.allSettled(closing);
    }
  }

  #publishTitle({ data }: ModernJournalEvent): void {
    if (!isRecord(data) || !isRecord(data.source) || data.source.kind === "fallback") return;
    const title = sessionImportTitle(data.title);
    if (!title || title === this.#publishedTitle) return;
    this.#publishedTitle = title;
    this.#emit({ type: "session.title.changed", title });
  }

  #receive(event: ModernJournalEvent): void {
    // Native title generation can finish after turn/end.
    if (event.type === "session/title") this.#publishTitle(event);
    this.#observePromptAdmission(event);
    if (event.type === "turn/start") {
      if (this.#buffer) throw new ModernHistoryError("protocolError", "Modern Turns overlap");
      const data = event.data as Record<string, unknown>;
      this.#buffer = {
        nativeTurn: data.turn as number,
        events: [event],
        input: [],
        initialResume: false,
        replayed: 0,
        workingDirectory: this.#workingDirectory,
        sawUserMessage: false,
        reachedCorrelationBoundary: false,
      };
      return;
    }

    const buffer = this.#buffer;
    if (!buffer) return;
    buffer.events.push(event);
    if (isRecord(event.data) && event.data.turn === buffer.nativeTurn) {
      if (event.type === "compaction/start" && event.data.sourceCommandId === undefined) {
        buffer.compacting = event.data.compactionId as string;
        for (const pending of this.#pendingByRequestId.values()) {
          if (pending.admitted) this.#clearPromptCorrelationTimer(pending);
        }
      } else if (
        (event.type === "compaction/end" && event.data.compactionId === buffer.compacting) ||
        event.type === "turn/end"
      ) {
        delete buffer.compacting;
        for (const pending of this.#pendingByRequestId.values()) {
          if (pending.admitted) this.#armAcceptedPromptCorrelation(pending);
        }
      }
    }
    this.#observeBufferedCorrelation(buffer, event, true);

    if (buffer.active) {
      this.#flush(buffer, false);
    } else if (buffer.pending?.admitted) {
      this.#scheduleBoundTurn(buffer.pending);
    } else if (
      !buffer.pending &&
      (buffer.reachedCorrelationBoundary || event.type === "turn/end") &&
      !this.#deferAutonomousTurn()
    ) {
      this.#materializeAutonomous(buffer, false);
    }
  }

  #observeBufferedCorrelation(
    buffer: NativeTurnBuffer,
    event: ModernJournalEvent,
    allowBinding: boolean,
  ): void {
    if (!isRecord(event.data)) return;
    if (event.type === "user/message" && event.surfaceOp === "append") {
      buffer.sawUserMessage = true;
      const source = isRecord(event.data.source) ? event.data.source : undefined;
      if (source?.kind === "user") {
        buffer.input.push(...textInputs(event.data.content));
        if (allowBinding && typeof source.rpcId === "string") {
          const pendingSteer = this.#pendingSteersByRequestId.get(source.rpcId);
          if (pendingSteer) {
            const observedTexts = textInputs(event.data.content).map(({ text }) => text);
            const active = buffer.active;
            if (
              buffer.nativeTurn === pendingSteer.nativeTurn &&
              active !== undefined &&
              active.turnId === pendingSteer.turnId &&
              !active.terminal &&
              !active.cancelAcknowledged &&
              !active.cancelPromise &&
              !buffer.compacting &&
              !active.compaction &&
              isDeepStrictEqual(observedTexts, pendingSteer.expectedTexts)
            ) {
              pendingSteer.admissionObserved = true;
              pendingSteer.confirmed = true;
              this.#boundRequestIds.add(source.rpcId);
              this.#settlePendingSteer(pendingSteer, { kind: "confirmed" });
            } else {
              this.#settlePendingSteer(pendingSteer, {
                kind: "unknown",
                message:
                  "DeepSeek Harness steer echo did not satisfy active-Turn confirmation invariants",
              });
            }
            return;
          }
          if (this.#boundRequestIds.has(source.rpcId)) {
            throw new ModernHistoryError(
              "protocolError",
              "Modern journal reused a bound prompt requestId",
            );
          }
          const pending = this.#pendingByRequestId.get(source.rpcId);
          if (pending) this.#bind(buffer, pending);
        }
      }
      return;
    }
    const replacementSurfaceBoundary =
      (event.type === "assistant/message" || event.type === "tool/result") &&
      event.surfaceOp !== "append";
    if (
      buffer.sawUserMessage &&
      CORRELATION_BOUNDARIES.has(event.type) &&
      !replacementSurfaceBoundary
    ) {
      buffer.reachedCorrelationBoundary = true;
    }
  }

  #bind(buffer: NativeTurnBuffer, pending: PendingPrompt): void {
    if (buffer.active) {
      throw new ModernHistoryError(
        "protocolError",
        "Modern prompt requestId appeared after Turn correlation was finalized",
      );
    }
    if (buffer.pending && buffer.pending !== pending) {
      throw new ModernHistoryError("protocolError", "Modern Turn matched multiple Host prompts");
    }
    if (pending.buffer && pending.buffer !== buffer) {
      throw new ModernHistoryError("protocolError", "Modern prompt matched multiple native Turns");
    }
    buffer.pending = pending;
    pending.buffer = buffer;
    pending.admissionObserved = true;
    pending.observed = true;
    this.#pendingByRequestId.delete(pending.requestId);
    this.#boundRequestIds.add(pending.requestId);
    this.#clearPromptCorrelationTimer(pending);
    this.#settlePromptCorrelationGrace(pending, { kind: "accepted" });
  }

  #observePromptAdmission(event: ModernJournalEvent): void {
    if (event.type !== "agent/inbox/spliced" || !isRecord(event.data)) return;
    const inserted = event.data.inserted;
    if (!Array.isArray(inserted)) return;
    for (const message of inserted) {
      if (!isRecord(message) || !isRecord(message.source) || message.source.kind !== "user") {
        continue;
      }
      const rpcId = message.source.rpcId;
      if (typeof rpcId !== "string") continue;
      const pendingSteer = this.#pendingSteersByRequestId.get(rpcId);
      if (pendingSteer) {
        pendingSteer.admissionObserved = true;
        continue;
      }
      const pending = this.#pendingByRequestId.get(rpcId);
      if (!pending) continue;
      pending.admissionObserved = true;
      if (!pending.admitted) {
        this.#settlePromptCorrelationGrace(pending, { kind: "accepted" });
      }
    }
  }

  #scheduleBoundTurn(pending: PendingPrompt): void {
    const buffer = pending.buffer;
    if (
      !buffer ||
      !pending.admitted ||
      pending.publishScheduled ||
      buffer.active ||
      this.#closed ||
      this.#closing
    ) {
      return;
    }
    pending.publishScheduled = true;
    // The second microtask puts output after the execute() promise reaction even when
    // durable events arrived before the unary receipt.
    queueMicrotask(() =>
      queueMicrotask(() => {
        pending.publishScheduled = false;
        if (
          !this.#closed &&
          !this.#closing &&
          pending.admitted &&
          pending.buffer === buffer &&
          this.#buffer === buffer &&
          !buffer.active
        ) {
          this.#materialize(buffer, pending.command.turnId, pending.command.input, false, false);
        }
      }),
    );
  }

  #rejectPending(pending: PendingPrompt): void {
    this.#clearPromptCorrelationTimer(pending);
    if (this.#pendingByRequestId.get(pending.requestId) === pending) {
      this.#pendingByRequestId.delete(pending.requestId);
    }
    const buffer = pending.buffer;
    if (buffer?.pending === pending) {
      delete buffer.pending;
      delete pending.buffer;
      if (buffer.reachedCorrelationBoundary || buffer.events.at(-1)?.type === "turn/end") {
        queueMicrotask(() => {
          if (
            !this.#closed &&
            !this.#closing &&
            this.#buffer === buffer &&
            !buffer.active &&
            !buffer.pending
          ) {
            this.#materializeAutonomous(buffer, false);
          }
        });
      }
    }
  }

  #resumeNeedsAutonomousTurn(buffer: NativeTurnBuffer): boolean {
    return buffer.sawUserMessage || buffer.events.some((event) => isVisibleWork(event));
  }

  #deferAutonomousTurn(): boolean {
    return Boolean(
      this.#active ||
      this.#activeCommand ||
      this.#commandAdmission ||
      this.#configuring ||
      this.#reading,
    );
  }

  #activateBufferedAutonomous(initialReplay = false): void {
    const buffer = this.#buffer;
    if (
      this.#closed ||
      this.#closing ||
      !buffer ||
      buffer.active ||
      buffer.pending ||
      this.#deferAutonomousTurn() ||
      (!this.#resumeNeedsAutonomousTurn(buffer) &&
        !buffer.reachedCorrelationBoundary &&
        buffer.events.at(-1)?.type !== "turn/end")
    ) {
      return;
    }
    this.#materializeAutonomous(buffer, initialReplay || buffer.initialResume);
  }

  #materializeAutonomous(buffer: NativeTurnBuffer, initialReplay: boolean): void {
    if (this.#closed || this.#closing) return;
    const turnId = hostTurnIdSchema.parse(this.#randomUUID());
    this.#emit({
      type: "turn.autonomous.started",
      turnId,
      input: [...buffer.input],
    });
    this.#materialize(buffer, turnId, buffer.input, true, initialReplay);
  }

  #materialize(
    buffer: NativeTurnBuffer,
    turnId: HostTurnId,
    input: readonly HostTextInput[],
    autonomous: boolean,
    initialReplay: boolean,
  ): void {
    if (buffer.active || this.#active) {
      throw new ModernHistoryError("protocolError", "Modern Host Turns overlap");
    }
    const active: ActiveHostTurn = {
      turnId,
      nativeTurn: buffer.nativeTurn,
      input: [...input],
      autonomous,
      tools: new Map(),
      advertisedTools: new Map(),
      programCalls: new Set(),
      reasoningOrdinal: 0,
      interactions: new Set(),
      terminal: false,
      cancelAcknowledged: false,
    };
    buffer.active = active;
    this.#active = active;
    this.#flush(buffer, initialReplay);
  }

  #flush(buffer: NativeTurnBuffer, initialReplay: boolean): void {
    while (!this.#closed && buffer.replayed < buffer.events.length) {
      const event = buffer.events[buffer.replayed] as ModernJournalEvent;
      buffer.replayed += 1;
      buffer.workingDirectory = modernWorkingDirectory(buffer.workingDirectory, event);
      this.#projectLiveEvent(buffer, event, initialReplay);
    }
    this.#projectAssistantLiveChunks();
  }

  #projectLiveEvent(
    buffer: NativeTurnBuffer,
    event: ModernJournalEvent,
    initialReplay: boolean,
  ): void {
    const active = buffer.active;
    if (!active || !isRecord(event.data)) return;
    const data = event.data;
    switch (event.type) {
      case "turn/start":
        this.#emit({ type: "turn.started", turnId: active.turnId });
        this.#publishQueuedInteractions(active);
        return;
      case "request/header":
      case "request/context":
      case "model/selection":
        return;
      case "compaction/start": {
        // Manual commands own a separate Host Turn; do not duplicate their Item.
        if (data.turn !== active.nativeTurn || data.sourceCommandId !== undefined) return;
        if (active.compaction)
          throw new ModernHistoryError("protocolError", "Modern compactions overlap");
        const nativeId = data.compactionId as string;
        const item: HostContextCompactionItem = {
          type: "contextCompaction",
          itemId: modernItemId(this.#sessionId, `compaction:${nativeId}`),
        };
        active.compaction = { nativeId, item };
        this.#emit({ type: "item.started", turnId: active.turnId, item });
        return;
      }
      case "compaction/end": {
        if (data.turn !== active.nativeTurn || data.sourceCommandId !== undefined) return;
        if (!active.compaction || active.compaction.nativeId !== data.compactionId) {
          throw new ModernHistoryError(
            "protocolError",
            "Modern compaction ended without its start",
          );
        }
        const { item } = active.compaction;
        delete active.compaction;
        this.#completeItem(active, item, modernCompactionOutcome(data));
        if (!initialReplay) this.#publishUsageChanges(active.turnId);
        return;
      }
      case "assistant/message":
        this.#projectAssistantSettlement(active, event, initialReplay);
        if (event.surfaceOp === "append") this.#completeAssistant(active, data);
        if (event.surfaceOp === "append" && !initialReplay) {
          this.#publishUsageChanges(active.turnId);
        }
        return;
      case "assistant/attempt":
        this.#projectAssistantSettlement(active, event, initialReplay);
        if (!initialReplay) this.#publishUsageChanges(active.turnId);
        return;
      case "tool/call":
        this.#startTool(active, data, event.seq);
        return;
      case "tool/result":
        if (event.surfaceOp === "append") {
          const callId = this.#completeTool(active, event);
          this.#observeTimedQuestion(active, callId, () => toolResultQuestionOutcome(data));
        }
        return;
      case "tool/ptc-dispatch-start":
        this.#startPtcDispatch(active, data, event.seq, event.time);
        return;
      case "tool/ptc-dispatch":
        this.#settlePtcDispatch(active, data, event.seq, event.time);
        if (typeof data.subCallId === "string") {
          this.#observeTimedQuestion(active, data.subCallId, () =>
            ptcDispatchQuestionOutcome(data),
          );
        }
        return;
      case "step/end":
        this.#cancelReasoningItem(active);
        return;
      case "turn/end":
        this.#finishTurn(buffer, active, data.reason, event.seq);
        return;
      default:
        return;
    }
  }

  #projectAssistantChunk(
    active: ActiveHostTurn,
    chunk: Readonly<Record<string, unknown>>,
    step: number,
    initialReplay: boolean,
    attemptId?: string,
  ): void {
    if (chunk.type === "text-delta") {
      this.#appendAgent(active, chunk.text as string, step, attemptId);
    } else if (chunk.type === "reasoning-delta") {
      this.#appendReasoning(active, chunk.text as string, step, true, attemptId);
    } else if (chunk.type === "usage" && !initialReplay) {
      this.#publishUsageChanges(active.turnId);
    }
  }

  #appendAgent(active: ActiveHostTurn, text: string, step: number, attemptId?: string): void {
    if (!text) return;
    if (!active.agent) {
      const item: HostAgentMessageItem = {
        type: "agentMessage",
        itemId: modernItemId(
          this.#sessionId,
          `turn:${active.nativeTurn}:step:${step}:${attemptId ? `attempt:${attemptId}:` : ""}assistant`,
        ),
        text: "",
      };
      // The directory where the Turn's replay stands, not the journal's latest: replay may lag.
      const buffer = this.#buffer;
      const workingDirectory =
        buffer?.active === active ? buffer.workingDirectory : this.#workingDirectory;
      const roots = modernMediaRoots(workingDirectory, this.#sessionDirectory);
      active.agent = { item, text: "", media: new LocalMediaMarkdownStream(roots) };
      this.#emit({ type: "item.started", turnId: active.turnId, item });
    }
    active.agent.text += text;
    this.#publishAgent(active, active.agent, active.agent.media.append(text));
  }

  /** Publish text the media projection held for a trailing construct before the Item ends. */
  #flushAgent(active: ActiveHostTurn, agent: LiveAgentItem): void {
    this.#publishAgent(active, agent, agent.media.flush());
  }

  #publishAgent(active: ActiveHostTurn, agent: LiveAgentItem, delta: string): void {
    if (!delta) return;
    agent.item = { ...agent.item, text: agent.media.text };
    this.#emit({
      type: "item.updated",
      turnId: active.turnId,
      itemId: agent.item.itemId,
      update: { type: "text.append", text: delta },
    });
  }

  #startReasoning(
    active: ActiveHostTurn,
    step: number,
    provisional: boolean,
    attemptId?: string,
  ): LiveReasoningItem {
    if (!active.reasoning) {
      const key = provisional ? `reasoning:provisional:${++active.reasoningOrdinal}` : "reasoning";
      const item: HostReasoningItem = {
        type: "reasoning",
        itemId: modernItemId(this.#sessionId, `turn:${active.nativeTurn}:step:${step}:${key}`),
        text: "",
      };
      active.reasoning = {
        item,
        text: "",
        provisional,
        pendingLineBreaks: "",
        ...(attemptId ? { attemptId } : {}),
      };
      this.#emit({ type: "item.started", turnId: active.turnId, item });
    }
    return active.reasoning;
  }

  #appendReasoning(
    active: ActiveHostTurn,
    text: string,
    step: number,
    provisional = false,
    attemptId?: string,
    final = false,
  ): void {
    if (!text) return;
    const reasoning = this.#startReasoning(active, step, provisional, attemptId);
    const candidate = final ? text : reasoning.pendingLineBreaks + text;
    const appended = final ? candidate : candidate.replace(/[\r\n]+$/u, "");
    reasoning.pendingLineBreaks = final ? "" : candidate.slice(appended.length);
    if (!appended) return;
    reasoning.text += appended;
    reasoning.item = { ...reasoning.item, text: reasoning.text };
    this.#emit({
      type: "item.updated",
      turnId: active.turnId,
      itemId: reasoning.item.itemId,
      update: { type: "text.append", text: appended },
    });
  }

  #completeAssistant(active: ActiveHostTurn, data: Record<string, unknown>): void {
    const message = data.message as Record<string, unknown>;
    const step = data.step as number;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (
          isRecord(block) &&
          block.type === "tool-call" &&
          typeof block.id === "string" &&
          typeof block.name === "string" &&
          typeof block.arguments === "string"
        ) {
          active.advertisedTools.set(block.id, {
            toolName: block.name,
            arguments: block.arguments,
          });
        }
      }
    }
    const reasoning = contentText(message.content, "reasoning");
    const text = contentText(message.content, "text");
    // A settled message that revised its streamed text cancels the streamed Item.
    if (active.agent && !text.startsWith(active.agent.text)) this.#cancelAgentItem(active);
    this.#completeReasoning(active, reasoning, step);
    this.#completeAgentPrefix(active, text, step);
  }

  #completeReasoning(active: ActiveHostTurn, finalText: string, step: number): void {
    if (active.reasoning && !finalText.startsWith(active.reasoning.text)) {
      this.#cancelReasoningItem(active);
    }
    const suffix = finalText.slice(active.reasoning?.text.length ?? 0);
    if (suffix) this.#appendReasoning(active, suffix, step, false, undefined, true);
    const current = active.reasoning;
    if (!current) return;
    delete active.reasoning;
    this.#completeItem(active, current.item, { status: "succeeded" });
  }

  #completeAgentPrefix(active: ActiveHostTurn, finalText: string, step: number): void {
    let current = active.agent;
    if (!current && finalText) {
      this.#appendAgent(active, finalText, step);
      current = active.agent;
    } else if (current && finalText !== current.text) {
      if (!finalText.startsWith(current.text)) {
        throw new ModernHistoryError(
          "protocolError",
          "Modern assistant message does not match its streamed prefix",
        );
      }
      const suffix = finalText.slice(current.text.length);
      this.#appendAgent(active, suffix, step);
      current = active.agent;
    }
    if (!current) return;
    this.#flushAgent(active, current);
    delete active.agent;
    this.#completeItem(active, current.item, { status: "succeeded" });
  }

  #startTool(active: ActiveHostTurn, data: Record<string, unknown>, seq: number): void {
    const callId = data.callId as string;
    if (active.tools.has(callId) || active.programCalls.has(callId)) {
      throw new ModernHistoryError("protocolError", "Modern tool/call is duplicated");
    }
    active.advertisedTools.delete(callId);
    if (isPtcProgramTool(data.name as string)) {
      active.programCalls.add(callId);
      return;
    }
    this.#openTool(active, callId, seq, data.name as string, data.arguments);
  }

  #openTool(
    active: ActiveHostTurn,
    callId: string,
    seq: number,
    toolName: string,
    rawArguments: unknown,
  ): LiveTool {
    const item: HostToolExecutionItem = {
      type: "toolExecution",
      itemId: modernItemId(this.#sessionId, `event:${seq}:tool`),
      toolName,
      arguments: parseArguments(rawArguments),
    };
    const tool = { item, toolName, startedAtMs: this.#now() };
    active.tools.set(callId, tool);
    this.#emit({ type: "item.started", turnId: active.turnId, item });
    return tool;
  }

  /** Complete the Tool Item of one appended native result and return its call. */
  #completeTool(active: ActiveHostTurn, event: ModernJournalEvent): string {
    const data = event.data as Record<string, unknown>;
    const seq = event.seq;
    const result = projectToolResult(data.message, this.#toolOutputLimit);
    if (!result) throw new ModernHistoryError("protocolError", "Modern tool/result is malformed");
    const advertised = active.advertisedTools.get(result.callId);
    active.advertisedTools.delete(result.callId);
    if (active.programCalls.delete(result.callId)) return result.callId;
    let tool = active.tools.get(result.callId);
    if (!tool && advertised && isNotStartedToolResult(data, event.sourceEventSeqs, seq)) {
      // Cold history shows a call DSH closed before it started as one failed Tool.
      if (isPtcProgramTool(advertised.toolName)) return result.callId;
      tool = this.#openTool(active, result.callId, seq, advertised.toolName, advertised.arguments);
    }
    if (!tool) throw new ModernHistoryError("protocolError", "Modern tool/result is unmatched");
    active.tools.delete(result.callId);
    const item: HostToolExecutionItem = {
      ...tool.item,
      ...(result.output ? { output: result.output } : {}),
      durationMs: Math.max(0, this.#now() - tool.startedAtMs),
    };
    const failed = result.failed || data.error !== undefined;
    this.#completeItem(
      active,
      item,
      failed
        ? {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: redactModernCredential(`DeepSeek Harness Tool '${tool.toolName}' failed`),
              retryable: false,
            },
          }
        : { status: "succeeded" },
    );
    if (!failed) {
      const changes = structuredDiffs(data.meta);
      if (changes) {
        const fileItem: HostFileChangeItem = {
          type: "fileChange",
          itemId: modernItemId(this.#sessionId, `event:${seq}:file-change`),
          sourceItemIds: [item.itemId],
          changes,
        };
        this.#emit({ type: "item.started", turnId: active.turnId, item: fileItem });
        this.#completeItem(active, fileItem, { status: "succeeded" });
      }
    }
    return result.callId;
  }

  #startPtcDispatch(
    active: ActiveHostTurn,
    data: Record<string, unknown>,
    seq: number,
    time: number,
  ): LiveTool {
    const key = ptcDispatchKey(data);
    if (active.tools.has(key)) {
      throw new ModernHistoryError("protocolError", "Modern PTC dispatch is duplicated");
    }
    const item = ptcDispatchItem(modernItemId(this.#sessionId, `event:${seq}:tool`), data);
    // Native event times give the sub-call's real duration, including on replay.
    const tool = { item, toolName: item.toolName, startedAtMs: time };
    active.tools.set(key, tool);
    this.#emit({ type: "item.started", turnId: active.turnId, item });
    return tool;
  }

  #settlePtcDispatch(
    active: ActiveHostTurn,
    data: Record<string, unknown>,
    seq: number,
    time: number,
  ): void {
    // Dispatch events are log-only; a settle without its start still shows the call.
    const tool =
      active.tools.get(ptcDispatchKey(data)) ?? this.#startPtcDispatch(active, data, seq, time);
    active.tools.delete(ptcDispatchKey(data));
    const output = ptcDispatchOutput(data, this.#toolOutputLimit);
    const item: HostToolExecutionItem = {
      ...tool.item,
      ...(output ? { output } : {}),
      durationMs: Math.max(0, time - tool.startedAtMs),
    };
    this.#completeItem(active, item, ptcDispatchOutcome(data, tool.toolName));
  }

  #finishTurn(
    buffer: NativeTurnBuffer,
    active: ActiveHostTurn,
    reason: unknown,
    seq: number,
  ): void {
    if (active.terminal) return;
    const projected = turnOutcome(reason);
    const itemOutcome = toItemOutcome(projected);
    this.#discardAssistantAttempt();
    this.#cancelReasoningItem(active);
    this.#closeActiveInteractions(active);
    this.#completeOpenItems(active, itemOutcome);
    active.terminal = true;
    if (buffer.pending) buffer.pending.terminal = true;
    this.#settlePendingSteersForTurn(
      active.nativeTurn,
      "DeepSeek Harness Turn ended before steer confirmation arrived",
    );
    this.#nativeCloseTerminal?.();
    const checkpoint = modernCheckpointRef(this.harnessId, this.#sessionId, seq, this.#profile);
    this.#emit({
      type: "turn.completed",
      turnId: active.turnId,
      nativeTurnRef: modernNativeTurnRef(this.harnessId, this.#sessionId, active.nativeTurn),
      outcome: { ...projected, checkpoint },
    });
    if (this.#active === active) this.#active = undefined;
    if (this.#buffer === buffer) this.#buffer = undefined;
  }

  #completeOpenItems(active: ActiveHostTurn, outcome: HostItemOutcome): void {
    if (active.compaction) {
      this.#completeItem(
        active,
        active.compaction.item,
        outcome.status === "succeeded"
          ? {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: "DeepSeek Harness compaction ended without a terminal event",
                retryable: true,
              },
            }
          : outcome,
      );
      delete active.compaction;
    }
    if (active.reasoning) {
      const item = active.reasoning.item;
      delete active.reasoning;
      this.#completeItem(active, item, outcome);
    }
    if (active.agent) {
      const agent = active.agent;
      this.#flushAgent(active, agent);
      delete active.agent;
      this.#completeItem(active, agent.item, outcome);
    }
    for (const tool of active.tools.values()) this.#completeItem(active, tool.item, outcome);
    active.tools.clear();
  }

  #completeItem(active: ActiveHostTurn, item: HostItem, outcome: HostItemOutcome): void {
    this.#emit({
      type: "item.completed",
      turnId: active.turnId,
      snapshot: { item, outcome },
    });
  }

  #publishUsageChanges(observedForTurnId?: HostTurnId): void {
    const usage = this.#readUsage();
    if (JSON.stringify(usage) !== JSON.stringify(this.#usage)) {
      this.#usage = usage;
      this.#emit({
        type: "session.usage.changed",
        usage,
        ...(observedForTurnId ? { observedForTurnId } : {}),
      });
    }
  }

  #readUsage(): HostUsage | null {
    const rows = this.#control.snapshot(this.#sessionId);
    const tokenRow = rows?.[MODERN_TOKEN_USAGE_KEY];
    // Absence clears native totals; malformed telemetry preserves the last valid observation.
    this.#tokenUsage = tokenRow ? (parseModernTokenUsage(tokenRow) ?? this.#tokenUsage) : null;
    const tokens: HostUsage = this.#tokenUsage ?? { tokenUsageUnknown: true };
    const usage =
      this.#latestCacheHitRatePercent === undefined
        ? tokens
        : { ...tokens, cacheHitRatePercent: this.#latestCacheHitRatePercent };
    return withModernContextPressure(usage, rows?.[MODERN_CONTEXT_PRESSURE_KEY]);
  }

  /** `media` also resolves local media paths, which only displayed history needs. */
  #project(media = false): ReturnType<typeof projectModernHistory> {
    return projectModernHistory({
      modelIndex: this.#modelCatalog.index,
      harnessId: this.harnessId,
      sessionId: this.#sessionId,
      events: this.#events,
      profile: this.#profile,
      ...(media
        ? {
            media: true,
            ...(this.#sessionDirectory !== undefined ? { cwd: this.#sessionDirectory } : {}),
          }
        : {}),
      ...(this.#fallbackModel ? { fallbackModel: this.#fallbackModel } : {}),
      ...(this.#fallbackThinkingOptionId
        ? { fallbackThinkingOptionId: this.#fallbackThinkingOptionId }
        : {}),
      toolOutputLimit: this.#toolOutputLimit,
      maxEvents: this.#maxEvents,
    });
  }

  #fault(error: HarnessError): void {
    if (this.#closed) return;
    const failure = sanitizedHarnessError(error);
    const acceptedPending = this.#acceptedPending();
    this.#faultMayHaveNativeWork = Boolean(
      (this.#active && !this.#active.terminal) ||
      this.#pendingByRequestId.size > 0 ||
      this.#pendingSteersByRequestId.size > 0 ||
      this.#buffer ||
      this.#commandAdmission ||
      this.#activeCommand,
    );
    this.#faulted = failure;
    this.#closed = true;
    this.#settleAllPendingSteers(failure.message);
    this.#journalLifetime.abort(new Error("DeepSeek Harness Session faulted"));
    this.#unsubscribeControl();
    const admission = this.#commandAdmission;
    if (admission) {
      admission.cancellationRequested = true;
      admission.abort.abort(new OperationAborted());
      this.#commandAdmission = undefined;
    }
    const activeCommand = this.#activeCommand;
    if (activeCommand) {
      activeCommand.cancellationRequested = true;
      activeCommand.abort.abort(new OperationAborted());
      this.#finishCommand(activeCommand, { status: "failed", error: failure });
    }
    this.#settleAllPromptCorrelationGraces({ kind: "fault", error: failure });
    this.#abortOperations();
    this.#nativeCloseTerminal?.();
    this.#localClosePromise ??= this.#performFault(failure, acceptedPending);
    // Observe background cleanup while preserving its failure for close().
    void this.#localClosePromise.catch(() => undefined);
  }

  async #performFault(failure: HarnessError, acceptedPending: PendingPrompt[]): Promise<void> {
    await this.#detachEvents().catch(() => undefined);
    this.#closeAllInteractions();
    let active = this.#active;
    const buffer = this.#buffer;
    if (!active && buffer) {
      const pending = buffer.pending;
      const hostBound =
        pending !== undefined &&
        (pending.admissionObserved || pending.observed || pending.admitted);
      const turnId = hostBound
        ? pending.command.turnId
        : hostTurnIdSchema.parse(this.#randomUUID());
      if (!hostBound) {
        this.#emit({
          type: "turn.autonomous.started",
          turnId,
          input: [...buffer.input],
        });
      }
      active = {
        turnId,
        nativeTurn: buffer.nativeTurn,
        input: hostBound ? [...pending.command.input] : [...buffer.input],
        autonomous: !hostBound,
        tools: new Map(),
        advertisedTools: new Map(),
        programCalls: new Set(),
        reasoningOrdinal: 0,
        interactions: new Set(),
        terminal: false,
        cancelAcknowledged: false,
      };
      buffer.active = active;
      this.#active = active;
      this.#emit({ type: "turn.started", turnId });
    }
    if (active && !active.terminal) {
      this.#completeOpenItems(active, { status: "failed", error: failure });
      active.terminal = true;
      if (buffer?.pending?.command.turnId === active.turnId) buffer.pending.terminal = true;
      this.#emit({
        type: "turn.completed",
        turnId: active.turnId,
        nativeTurnRef: modernNativeTurnRef(this.harnessId, this.#sessionId, active.nativeTurn),
        outcome: { status: "failed", error: failure },
      });
    }
    for (const pending of acceptedPending) {
      this.#settlePending(pending, { status: "failed", error: failure });
    }
    this.#active = undefined;
    this.#buffer = undefined;
    this.#emit({ type: "session.faulted", error: failure });
    this.#channel.end();
    await Promise.allSettled([this.#journal.close(), this.#pumpPromise]);
    await this.#notifyClosed();
  }

  async #performClose(): Promise<void> {
    this.#closing = true;
    this.#settleAllPendingSteers(
      "DeepSeek Harness Session closed before steer confirmation arrived",
    );
    let stopFailure: unknown;
    const activeAtClose = this.#active;
    const pendingAtClose = new Set(this.#pendingByRequestId.values());
    if (this.#buffer?.pending) pendingAtClose.add(this.#buffer.pending);
    const correlatedPending =
      activeAtClose && this.#buffer?.active === activeAtClose ? this.#buffer.pending : undefined;
    const uncorrelatedExecution =
      [...pendingAtClose].some((pending) => !pending.terminal && pending !== correlatedPending) ||
      (!activeAtClose && this.#buffer !== undefined) ||
      this.#commandAdmission !== undefined ||
      this.#activeCommand !== undefined;
    if (!this.#closed && ((activeAtClose && !activeAtClose.terminal) || uncorrelatedExecution)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const terminal = new Promise<void>((resolve) => {
        this.#nativeCloseTerminal = () => {
          if (activeAtClose?.terminal || this.#faulted) resolve();
        };
      });
      try {
        await Promise.race([
          (async () => {
            const result = await (activeAtClose?.cancelPromise ??
              this.#requestNativeCancel(activeAtClose));
            if (!result.ok) throw new Error(result.error.message);
            if (uncorrelatedExecution) {
              throw new Error(
                "DeepSeek Harness cannot confirm stop before the native Turn is correlated",
              );
            }
            // A cancel receipt only confirms admission. Keep consuming native history until
            // turn/end establishes that execution stopped before detaching the Session.
            await terminal;
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error("DeepSeek Harness did not confirm native Turn stop before close")),
              NATIVE_CLOSE_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (error) {
        stopFailure = error;
      } finally {
        if (timer) clearTimeout(timer);
        this.#nativeCloseTerminal = undefined;
      }
    }
    if (this.#faulted) {
      // A fault can close admission while this Promise already owns cleanup.
      try {
        await this.#performFault(this.#faulted, this.#acceptedPending(pendingAtClose));
      } catch (error) {
        throw sessionCloseFailure(stopFailure, error);
      }
      throw stopFailure ?? new Error(this.#faulted.message);
    }
    if (!this.#closed) {
      const acceptedPending = this.#acceptedPending();
      this.#closed = true;
      this.#journalLifetime.abort(new Error("DeepSeek Harness Session closed"));
      this.#unsubscribeControl();
      const admission = this.#commandAdmission;
      if (admission) {
        admission.cancellationRequested = true;
        admission.abort.abort(new OperationAborted());
        this.#commandAdmission = undefined;
      }
      const activeCommand = this.#activeCommand;
      if (activeCommand) {
        activeCommand.cancellationRequested = true;
        activeCommand.abort.abort(new OperationAborted());
        this.#finishCommand(activeCommand, {
          status: "cancelled",
          reason: "DeepSeek Harness command was cancelled because the Session closed",
        });
      }
      this.#settleAllPromptCorrelationGraces({ kind: "closed" });
      this.#abortOperations();
      await this.#detachEvents().catch(() => undefined);
      this.#closeAllInteractions();
      const active = this.#active;
      if (active && !active.terminal) {
        const outcome: HostItemOutcome = {
          status: "cancelled",
          reason: "DeepSeek Harness Session closed",
        };
        this.#completeOpenItems(active, outcome);
        active.terminal = true;
        if (this.#buffer?.pending?.command.turnId === active.turnId) {
          this.#buffer.pending.terminal = true;
        }
        this.#emit({
          type: "turn.completed",
          turnId: active.turnId,
          nativeTurnRef: modernNativeTurnRef(this.harnessId, this.#sessionId, active.nativeTurn),
          outcome,
        });
      }
      for (const pending of acceptedPending) {
        this.#settlePending(pending, {
          status: "cancelled",
          reason: "DeepSeek Harness Session closed",
        });
      }
      this.#active = undefined;
      this.#buffer = undefined;
      this.#channel.end();
    }
    await Promise.allSettled([this.#journal.close(), this.#pumpPromise]);
    let flushFailure: unknown;
    try {
      await this.#flushSession?.();
    } catch (error) {
      flushFailure = error;
      stopFailure ??= error;
    }
    try {
      await this.#notifyClosed();
    } catch (error) {
      throw sessionCloseFailure(stopFailure, error);
    }
    if (stopFailure) {
      this.#closeStopUnconfirmed = !flushFailure;
      throw stopFailure;
    }
  }

  #abortOperations(): void {
    for (const controller of this.#operationControllers) {
      controller.abort(new OperationAborted());
    }
    this.#operationControllers.clear();
    this.#pendingByRequestId.clear();
  }

  #unsubscribeControl(): void {
    for (const unsubscribe of this.#removeControlSubscriptions.splice(0)) unsubscribe();
  }

  #acceptedPending(values = new Set(this.#pendingByRequestId.values())): PendingPrompt[] {
    if (this.#buffer?.pending) values.add(this.#buffer.pending);
    return [...values].filter(
      (pending) =>
        (pending.admitted || pending.admissionObserved || pending.observed) && !pending.terminal,
    );
  }

  #settleAllPromptCorrelationGraces(resolution: PromptGraceResolution): void {
    const values = new Set(this.#pendingByRequestId.values());
    if (this.#buffer?.pending) values.add(this.#buffer.pending);
    for (const pending of values) {
      this.#clearPromptCorrelationTimer(pending);
      this.#settlePromptCorrelationGrace(pending, resolution);
    }
  }

  #settlePending(pending: PendingPrompt, outcome: TurnOutcome): void {
    if (pending.terminal) return;
    this.#clearPromptCorrelationTimer(pending);
    pending.terminal = true;
    this.#emit({
      type: "turn.completed",
      turnId: pending.command.turnId,
      outcome,
    });
  }

  #clearPromptCorrelationTimer(pending: PendingPrompt): void {
    if (pending.correlationTimer) clearTimeout(pending.correlationTimer);
    pending.correlationTimer = undefined;
  }

  async #notifyClosed(): Promise<void> {
    if (this.#closedNotified) {
      return;
    }
    this.#closedNotified = true;
    try {
      await this.#onClosed();
    } catch (error) {
      this.#closedNotificationFailed = true;
      throw error;
    }
  }

  #emit(event: Extract<HarnessOutput, { kind: "event" }>["event"]): void {
    this.#channel.emit({ kind: "event", event });
  }

  /** Publishes a live model request settled in the journal to Host usage metering. */
  #meterUsage(event: ModernJournalEvent): void {
    const record = deepSeekUsageRecord(event, false);
    if (record.kind === "request") this.#emit({ type: "usage.request", request: record.request });
    else if (record.kind === "missing") this.#emit({ type: "usage.history", complete: false });
  }
}

class OperationAborted extends Error {
  constructor() {
    super("Modern Session operation aborted");
    this.name = "OperationAborted";
  }
}

async function callAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new OperationAborted();
  let rejectAbort: ((reason: OperationAborted) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => rejectAbort?.(new OperationAborted());
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function acceptedValue(value: unknown): boolean {
  return isRecord(value) && Reflect.ownKeys(value).length === 1 && value.accepted === true;
}

function remoteFailure(endpoint: string, failure: ModernRemoteFailure): HarnessError {
  const safe = sanitizeModernRemoteFailure(failure);
  return nativeFailure(safe.code, `DeepSeek Harness ${endpoint} failed: ${safe.message}`);
}

function nativeFailure(nativeCode: string, message: string): HarnessError {
  const code =
    nativeCode === "session/not-found"
      ? "sessionNotFound"
      : nativeCode === "session/agent-busy"
        ? "sessionBusy"
        : nativeCode.includes("auth")
          ? "authenticationRequired"
          : "nativeFailure";
  return {
    code,
    message: redactModernCredential(message),
    retryable: code === "sessionBusy",
    diagnostic: redactModernCredential(nativeCode),
  };
}

function journalFailure(error: unknown): HarnessError {
  if (error instanceof ModernRemoteConnectionError) {
    const code = error.code === "cancelled" ? "unavailable" : error.code;
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernJournalError) {
    if (error.code === "remoteError" && error.nativeCode) {
      return nativeFailure(error.nativeCode, error.message);
    }
    const code =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited"
        ? error.code
        : error.code === "protocolError" || error.code === "limitExceeded"
          ? "protocolError"
          : error.code === "remoteError"
            ? "nativeFailure"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.code,
    });
  }
  return protocolError(error, "DeepSeek Harness journal failed");
}

function isRecoverableJournalFailure(error: unknown): boolean {
  return (
    error instanceof ModernJournalDesyncError ||
    (error instanceof ModernJournalError && error.code === "unavailable")
  );
}

function journalHistoryBytes(events: readonly ModernJournalEvent[], maximum: number): number {
  let bytes = 0;
  for (const event of events) {
    const eventBytes = journalEventBytes(event);
    if (eventBytes > maximum - bytes) {
      throw new ModernJournalError(
        "limitExceeded",
        "DeepSeek Harness journal exceeded maxHistoryBytes",
      );
    }
    bytes += eventBytes;
  }
  return bytes;
}

function journalEventBytes(event: ModernJournalEvent): number {
  return Buffer.byteLength(JSON.stringify(event), "utf8");
}

function sessionCloseFailure(stopFailure: unknown, cleanupFailure: unknown): unknown {
  if (stopFailure === undefined) {
    return cleanupFailure;
  }
  const stopMessage =
    stopFailure instanceof Error ? stopFailure.message : "Native stop or persistence failed";
  const cleanupMessage =
    cleanupFailure instanceof Error ? cleanupFailure.message : "Session cleanup failed";
  return new AggregateError(
    [stopFailure, cleanupFailure],
    redactModernCredential(
      `DeepSeek Harness Session close failed: ${stopMessage}; ${cleanupMessage}`,
    ),
  );
}

function unavailableError(error: unknown, message: string, retryable = true): HarnessError {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    code: "unavailable",
    message: redactModernCredential(`${message}: ${detail}`),
    retryable,
  };
}

function protocolError(error: unknown, message: string): HarnessError {
  if (error instanceof ModernHistoryError) {
    return {
      code: "protocolError",
      message: redactModernCredential(error.message),
      retryable: false,
    };
  }
  return {
    code: "protocolError",
    message: redactModernCredential(
      `${message}: ${error instanceof Error ? error.message : String(error)}`,
    ),
    retryable: false,
  };
}

function sanitizedHarnessError(error: HarnessError): HarnessError {
  return {
    ...error,
    message: redactModernCredential(error.message),
    ...(error.diagnostic ? { diagnostic: redactModernCredential(error.diagnostic) } : {}),
    ...(error.stderrTail ? { stderrTail: redactModernCredential(error.stderrTail) } : {}),
  };
}

function closedError(): HarnessError {
  return {
    code: "invalidState",
    message: "DeepSeek Harness Session is closed",
    retryable: false,
  };
}

function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

function busyError(operation: string): HarnessError {
  return {
    code: "sessionBusy",
    message: `DeepSeek Harness Session cannot ${operation} while another operation is active`,
    retryable: true,
  };
}

class ModernCatalogRefreshError extends Error {
  constructor(readonly harnessError: HarnessError) {
    super(harnessError.message);
    this.name = "ModernCatalogRefreshError";
  }
}

function catalogRefreshError(error: unknown): HarnessError {
  if (error instanceof ModernModelCatalogError) {
    const code: HarnessError["code"] =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited" ||
      error.code === "protocolError" ||
      error.code === "unavailable"
        ? error.code
        : error.code === "remoteError"
          ? "nativeFailure"
          : error.code === "limitExceeded"
            ? "protocolError"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "nativeFailure",
      ...(error.nativeCode ? { diagnostic: error.nativeCode } : {}),
    });
  }
  return sanitizedHarnessError({
    code: "unavailable",
    message:
      error instanceof Error && error.message.length > 0
        ? error.message
        : "DeepSeek Harness model catalog refresh failed",
    retryable: true,
  });
}

function configurationOrProtocolError(error: unknown, message: string): HarnessError {
  if (error instanceof ModernCatalogRefreshError) {
    return sanitizedHarnessError(error.harnessError);
  }
  if (error instanceof ModernConfigurationError) {
    return sanitizedHarnessError(modernConfigurationHarnessError(error));
  }
  if (error instanceof ModernControlStoreError) {
    const code =
      error.code === "protocolError" || error.code === "resourceLimit"
        ? "protocolError"
        : error.code === "closed" || error.code === "detached"
          ? "invalidState"
          : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable",
      diagnostic: error.code,
    });
  }
  return protocolError(error, message);
}

function configurationFailureRequiresSessionFault(error: unknown): boolean {
  if (error instanceof ModernCatalogRefreshError) return false;
  if (error instanceof ModernConfigurationError) {
    return ![
      "invalidRequest",
      "remoteError",
      "unsupported",
      "authenticationRequired",
      "notInstalled",
      "cancelled",
    ].includes(error.code);
  }
  return !(error instanceof ModernControlStoreError && error.code === "cancelled");
}

function commandHarnessError(error: unknown): HarnessError {
  if (!(error instanceof ModernCommandError)) {
    return {
      code: "unavailable",
      message: "DeepSeek Harness command request failed",
      retryable: true,
    };
  }
  if (error.code === "remoteError" && error.nativeCode) {
    return nativeFailure(error.nativeCode, error.message);
  }
  const code =
    error.code === "authenticationRequired" ||
    error.code === "notInstalled" ||
    error.code === "processExited" ||
    error.code === "protocolError" ||
    error.code === "unavailable"
      ? error.code
      : error.code === "limitExceeded"
        ? "protocolError"
        : error.code === "cancelled"
          ? "unavailable"
          : "nativeFailure";
  return sanitizedHarnessError({
    code,
    message: error.message,
    retryable: code === "unavailable" || code === "processExited",
    ...(error.nativeCode ? { diagnostic: error.nativeCode } : {}),
  });
}

function commandFailureRequiresSessionFault(error: unknown): boolean {
  return (
    error instanceof ModernCommandError &&
    ["limitExceeded", "processExited", "protocolError", "unavailable"].includes(error.code)
  );
}

function eventGatewayHarnessError(error: unknown): HarnessError {
  if (error instanceof TypeError) {
    return {
      code: "invalidRequest",
      message: redactModernCredential(error.message),
      retryable: false,
    };
  }
  if (!(error instanceof ModernEventGatewayError)) {
    return unavailableError(error, "DeepSeek Harness Interaction failed");
  }
  const code =
    error.code === "closed"
      ? "invalidState"
      : error.code === "protocolError" || error.code === "resourceLimit"
        ? "protocolError"
        : error.code === "remoteError"
          ? "nativeFailure"
          : "unavailable";
  return sanitizedHarnessError({
    code,
    message: error.message,
    retryable: code === "unavailable",
    ...(error.nativeCode ? { diagnostic: error.nativeCode } : {}),
  });
}

function eventGatewayFailureRequiresSessionFault(error: unknown): boolean {
  return (
    error instanceof ModernEventGatewayError &&
    ["protocolError", "resourceLimit"].includes(error.code)
  );
}

function questionAnswer(
  delivery: ModernQuestionDelivery,
  answers: Readonly<Record<string, string[]>>,
): {
  readonly answers: readonly {
    readonly id: string;
    readonly selected: readonly string[];
    readonly custom?: string;
  }[];
} {
  return {
    answers: delivery.request.questions.map((question) => {
      const values = answers[question.id] ?? [];
      const labels = new Set(question.options?.map((option) => option.label) ?? []);
      const selected = values.filter((value) => labels.has(value));
      const custom = values.find((value) => !labels.has(value));
      return { id: question.id, selected, ...(custom === undefined ? {} : { custom }) };
    }),
  };
}

type TimedQuestionOutcome = "continued" | "answered" | "failed";

/** A timed answer whose delivery waits for the native result of its call. */
interface HeldTimedAnswer {
  readonly callId: string;
  readonly answer: ModernQuestionAnswer;
  /** The call's outcome, or `null` when the interaction closed first. */
  readonly outcome: Promise<TimedQuestionOutcome | null>;
}

/** DSH keeps a timed question answerable after its pending payload or an unknown outcome. */
function toolResultQuestionOutcome(data: Readonly<Record<string, unknown>>): TimedQuestionOutcome {
  const message = isRecord(data.message) ? data.message : {};
  if (
    pendingQuestionPayload(message.content) ||
    (isRecord(data.error) && data.error.code === "TOOL_OUTCOME_UNKNOWN")
  ) {
    return "continued";
  }
  return data.error === undefined && message.isError !== true ? "answered" : "failed";
}

function ptcDispatchQuestionOutcome(data: Readonly<Record<string, unknown>>): TimedQuestionOutcome {
  if (data.isError === true || data.error !== undefined) return "failed";
  return pendingQuestionPayload(data.content) ? "continued" : "answered";
}

function pendingQuestionPayload(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  const text: unknown = content.find((block) => isRecord(block) && block.type === "text");
  if (!isRecord(text) || typeof text.text !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(text.text);
    return isRecord(parsed) && parsed.pending === true;
  } catch {
    return false;
  }
}

function settleCancelledInteraction(delivery: ModernEventDelivery): Promise<void> {
  return delivery.type === "approval" ? delivery.respond("cancelled") : delivery.reject();
}

function validateModernQuestionAnswer(
  delivery: ModernQuestionDelivery,
  answers: Readonly<Record<string, string[]>>,
): HarnessError | undefined {
  for (const question of delivery.request.questions) {
    if (!question.options) continue;
    const labels = new Set(question.options.map(({ label }) => label));
    const customCount = (answers[question.id] ?? []).filter((value) => !labels.has(value)).length;
    if (customCount > 1) {
      return {
        code: "invalidRequest",
        message: "Question Response contains more than one custom answer",
        retryable: false,
      };
    }
  }
  return undefined;
}

function unsupportedError(command: HostCommand["type"]): HarnessError {
  return {
    code: "unsupported",
    message: `DeepSeek Harness Modern protocol does not yet support '${command}'`,
    retryable: false,
  };
}

function turnOutcome(reason: unknown): TurnOutcome {
  if (!isRecord(reason) || typeof reason.kind !== "string") {
    return {
      status: "failed",
      error: {
        code: "protocolError",
        message: "DeepSeek Harness returned an invalid Turn outcome",
        retryable: false,
      },
    };
  }
  if (reason.kind === "completed" || reason.kind === "max-tokens") return { status: "succeeded" };
  if (reason.kind === "aborted") {
    return { status: "cancelled", reason: "Cancelled by user" };
  }
  if (reason.kind === "forked") {
    return { status: "cancelled", reason: "Forked from parent Session" };
  }
  return {
    status: "failed",
    error: {
      code: "nativeFailure",
      message: redactModernCredential(
        reason.kind === "error" &&
          isRecord(reason.error) &&
          typeof reason.error.message === "string"
          ? reason.error.message
          : `DeepSeek Harness Turn ended with '${reason.kind}'`,
      ),
      retryable: false,
    },
  };
}

function toItemOutcome(outcome: TurnOutcome): HostItemOutcome {
  if (outcome.status === "succeeded") return { status: "succeeded" };
  if (outcome.status === "cancelled") {
    return { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) };
  }
  return { status: "failed", error: outcome.error };
}

function textInputs(value: unknown): HostTextInput[] {
  return Array.isArray(value)
    ? value.flatMap((block) =>
        isRecord(block) && block.type === "text" && typeof block.text === "string"
          ? [{ type: "text" as const, text: block.text }]
          : [],
      )
    : [];
}

function contentText(value: unknown, type: "text" | "reasoning"): string {
  return Array.isArray(value)
    ? value
        .filter((block) => isRecord(block) && block.type === type && typeof block.text === "string")
        .map((block) => (block as { text: string }).text)
        .join("")
    : "";
}

function isVisibleWork(event: ModernJournalEvent): boolean {
  if (event.type === "assistant/message" || event.type === "tool/result") {
    return event.surfaceOp === "append";
  }
  return event.type === "tool/call";
}

function safeLimit(value: number, name: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${name} must be a safe integer greater than or equal to ${minimum}`);
  }
  return value;
}

function safeTimerDelay(value: number, name: string): number {
  const delay = safeLimit(value, name, 1);
  if (delay > MAX_TIMER_DELAY_MS) {
    throw new TypeError(`${name} must not exceed ${MAX_TIMER_DELAY_MS}`);
  }
  return delay;
}
