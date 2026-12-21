import {
  configureSubagentEvent,
  configureSubagentSnapshot,
  type SubagentConfiguration,
} from "@codexhost/harness-adapter";
import { subagentConfiguration } from "@codexhost/harness-adapter";
import { createGrokUsageStatistics } from "./usage-statistics.js";
import { randomUUID } from "node:crypto";
import { readGrokCredentials } from "./grok-credential-export.js";
import path from "node:path";

import type {
  PermissionOption,
  PromptResponse,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import {
  unsupportedSteer,
  HarnessOutputChannel,
  liveHarnessCommandPrompt,
  mergeLiveHarnessCommands,
  validateHostApprovalResponse,
  type HarnessAdapter,
  type HarnessAuthCapability,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessInspection,
  type HarnessModelRef,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HarnessSubagentCapability,
  type HostAgentMessageItem,
  type HostApprovalInteraction,
  type HostCommand,
  type HostContextCompactionItem,
  type HostEvent,
  type HostFileChangeItem,
  type HostItem,
  type HostItemOutcome,
  type HostItemSnapshot,
  type HostReasoningItem,
  type HostThreadSnapshot,
  type HostUsage,
  type InspectHarnessAccountInput,
  type InspectHarnessInput,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type OpenSessionInput,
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
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
  harnessIdSchema,
  type HarnessPermissionModeId,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  nativeSessionRefSchema,
  type HarnessId,
  type HarnessThinkingOptionId,
  type HostInteractionId,
  type NativeCheckpointRef,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

import {
  GrokAcpTransport,
  GrokTransportError,
  grokNativeSessionDirectory,
  locateGrokNativeSession,
  readGrokNativeHistory,
  type GrokAcpTransportOptions,
  type GrokNativeSessionLocation,
  type GrokOpenInput,
  type GrokOpenResult,
  type GrokPermissionRequest,
  type GrokTransportEvent,
} from "./acp-transport.js";
import { GrokSessionImport } from "./session-import.js";
import {
  GrokQuestions,
  type GrokQuestionRequest,
  type GrokQuestionResponse,
} from "./grok-questions.js";
import { grokMediaResolveRoots } from "./local-media-markdown.js";
import { GrokSubagentLifecycle } from "./grok-subagent-lifecycle.js";
import {
  grokNativeSubagentId,
  grokSubagentBackground,
  grokSubagentDescription,
  grokSubagentModel,
  grokSubagentOperation,
  grokSubagentPrompt,
  grokSubagentResultSummary,
  grokSubagentRole,
  grokSubagentWaitSettlements,
} from "./grok-subagent.js";
import type { GrokCompactResult } from "./grok-manual-compaction.js";
import { projectGrokFileChanges } from "./grok-file-change.js";
import { forkGrokSession } from "./grok-fork.js";
import { mapGrokReplay } from "./grok-history.js";
import { rewindGrokLastTurn } from "./grok-rewind.js";
import {
  GROK_DEFAULT_PERMISSION_MODE_ID,
  GROK_PERMISSION_MODE_CATALOG,
  decodeGrokPermissionModeId,
} from "./permission-modes.js";
import {
  applyGrokToolProjection,
  DEFAULT_GROK_TOOL_OUTPUT_LIMIT,
  grokToolLabel,
  hasGrokToolProjection,
  projectGrokToolOutput,
  startGrokToolItem,
  type GrokProjectedToolItem,
} from "./grok-tool-output.js";
import {
  normalizeStoredGrokModelRef,
  modelStateFromInitialize,
  modelStateFromSessionResponse,
  stateForGrokModel,
  type GrokModelState,
} from "./grok-models.js";
import {
  authVersion,
  fetchGrokAccount,
  resolveGrokHome,
  type GrokCreditsSnapshot,
  type UnifiedQuotaCache,
} from "./grok-credits.js";
import { GrokAuthCapability } from "./auth.js";
import { resolveGrokExecutable } from "./command.js";
import type { HarnessAccountSnapshot } from "@codexhost/shared-contracts";
import {
  combineUsage,
  GrokTurnUsage,
  sessionCostFromNative,
  sessionUsageFromHistory,
  usageFromCompact,
  usageFromSignals,
  usageFromUpdate,
} from "./grok-usage.js";
import {
  GROK_LIVE_COMMAND_ID_PREFIX,
  grokLiveCommands,
  type GrokAvailableCommand,
} from "./grok-slash-commands.js";

export interface GrokAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  closeTimeoutMs?: number;
  toolOutputLimit?: number;
  authSlotsDir?: string;
  loginTimeoutMs?: number;
}

export interface GrokAdapterDependencies {
  createTransport(options: GrokAcpTransportOptions): GrokAcpTransportLike;
  randomUUID(): string;
  fetchCredits?(input: { environment?: NodeJS.ProcessEnv }): Promise<GrokCreditsSnapshot | null>;
  fetchAccount?(input: {
    allowCredentialRefresh?: boolean;
    command?: string;
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<HarnessAccountSnapshot | null>;
}

export interface GrokAcpTransportLike {
  readonly sessionId: string;
  readonly stderrTail?: string;
  inspect(): Promise<GrokOpenResult["initialize"]>;
  open(input: GrokOpenInput): Promise<GrokOpenResult>;
  getHistory(): Promise<GrokTransportEvent[]>;
  getUsage(): Promise<unknown>;
  readHistory(sessionId: string, cwd?: string): Promise<GrokTransportEvent[]>;
  locateSession(sessionId: string): Promise<GrokNativeSessionLocation | null>;
  deleteSession(sessionId: string): Promise<void>;
  runTurn(
    text: string,
    onEvent: (event: GrokTransportEvent) => void,
    onPermission: (request: GrokPermissionRequest) => Promise<RequestPermissionResponse>,
    onQuestion: (request: GrokQuestionRequest) => Promise<GrokQuestionResponse>,
  ): Promise<PromptResponse>;
  compact(
    userContext: string | undefined,
    onEvent: (event: GrokTransportEvent) => void,
  ): Promise<GrokCompactResult>;
  setModel(modelId: string, reasoningEffort?: string, contextWindowTokens?: number): Promise<void>;
  setPermissionMode(permissionModeId: HarnessPermissionModeId): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  /** Latest native command list of the open Session; absent on older transports. */
  readonly availableCommands?: readonly GrokAvailableCommand[] | null;
}

interface ActiveTool {
  item: GrokProjectedToolItem;
  status?: string;
}

interface ActiveApproval {
  interaction: HostApprovalInteraction;
  options: Map<string, PermissionOption>;
  resolve(response: RequestPermissionResponse): void;
}

interface ActiveTurn {
  command: TurnStartCommand;
  usage?: GrokTurnUsage;
  agent: HostAgentMessageItem | null;
  agentMessageId: string | null;
  agentMedia: LocalMediaMarkdownStream | null;
  reasoning: HostReasoningItem | null;
  reasoningMessageId: string | null;
  compactionItem: HostContextCompactionItem | null;
  compactionContextWindow: number | undefined;
  compactionTerminal: Extract<GrokTransportEvent, { type: "compaction.completed" }> | null;
  tools: Map<string, ActiveTool>;
  subagents: GrokSubagentLifecycle;
  completedItems: HostItemSnapshot[];
  approvals: Map<HostInteractionId, ActiveApproval>;
  questions: GrokQuestions;
  cancellationRequested: boolean;
  beforeNativeTurnKeys: Set<string>;
  completion: Promise<void>;
  resolveCompletion(): void;
}

type SessionPhase = "open" | "closing" | "closed" | "faulted";

const grokHarnessId = harnessIdSchema.parse("grok");
const grokCommandCatalog = harnessCommandCatalogSchema.parse({
  commands: [
    {
      id: "grok.compact",
      invocation: "/compact",
      localizations: { "zh-CN": { label: "压缩上下文", description: "压缩当前对话上下文" } },
      label: "Compact context",
      description: "Compact the current conversation context",
      argumentMode: "text",
    },
  ],
});
function capabilitiesForModels(modelState: GrokModelState): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: modelState.catalog.models.length > 0,
      selectThinkingOption: modelState.catalog.thinkingOptions.length > 0,
      selectPermissionMode: true,
      permissionModeScope: "live",
    },
    history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
    subagents: { observe: true, readTranscript: true },
  };
}
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const INSPECTION_CACHE_TTL_MS = 30_000;

function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

function normalizeError(error: unknown, fallback: HarnessError["code"]): HarnessError {
  if (error instanceof GrokTransportError) {
    return {
      code: error.kind,
      message: error.message,
      retryable: !["notInstalled", "protocolError"].includes(error.kind),
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    };
  }
  return {
    code: fallback,
    message: error instanceof Error ? error.message : String(error),
    retryable: fallback === "unavailable" || fallback === "nativeFailure",
  };
}

function nativeRef(sessionId: string): NativeSessionRef {
  return nativeSessionRefSchema.parse({
    harnessId: grokHarnessId,
    nativeSessionId: sessionId,
    formatVersion: 1,
  });
}

const grokGlobalAlwaysApproveOptionIds = new Set(["always-allow", "enable-always-approve"]);

function projectGrokPermissionOptions(options: PermissionOption[]): Array<{
  id: string;
  label: string;
  effect: "allowOnce" | "allowAlways" | "deny";
  option: PermissionOption;
}> {
  const allowOnce = options.find(({ kind }) => kind === "allow_once");
  const deny = options.find(({ kind }) => kind === "reject_once");
  if (!allowOnce || !deny) return [];

  const allowAlways = options.find(
    ({ kind, optionId }) =>
      kind === "allow_always" && !grokGlobalAlwaysApproveOptionIds.has(optionId),
  );
  return [
    { id: "allow-once", label: "Allow once", effect: "allowOnce", option: allowOnce },
    ...(allowAlways
      ? [
          {
            id: "allow-always",
            label: "Always allow",
            effect: "allowAlways" as const,
            option: allowAlways,
          },
        ]
      : []),
    { id: "deny", label: "Deny", effect: "deny", option: deny },
  ];
}

function terminalOutcome(response: PromptResponse, cancelled: boolean): TurnOutcome {
  if (response.stopReason === "cancelled" || cancelled) {
    return { status: "cancelled", reason: "Cancelled by user" };
  }
  if (response.stopReason === "end_turn") return { status: "succeeded" };
  return {
    status: "failed",
    error: {
      code: "nativeFailure",
      message: `Grok stopped the Turn: ${response.stopReason}`,
      retryable:
        response.stopReason === "max_tokens" || response.stopReason === "max_turn_requests",
    },
  };
}

class GrokHarnessSession implements HarnessSession {
  readonly harnessId: HarnessId = grokHarnessId;
  readonly capabilities: HarnessSessionCapabilities;
  readonly commands: HarnessCommandCapability;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #closeTimeoutMs: number;
  readonly #cwd: string;
  readonly #mediaRoots: readonly string[];
  readonly #sessionDirectory: string;
  readonly #modelState: GrokModelState;
  readonly #onClosed: () => void;
  readonly #refreshCredits: () => Promise<boolean>;
  readonly #randomUUID: () => string;
  readonly #snapshot: HostThreadSnapshot;
  readonly #toolOutputLimit: number;
  readonly #transport: GrokAcpTransportLike;
  #active: ActiveTurn | null = null;
  #closePromise: Promise<void> | null = null;
  #configuring = false;
  #phase: SessionPhase = "open";
  #state: HarnessSessionState;
  #usage: HostUsage | null = null;
  readonly #initialCostUsd: number;
  #costRequest = 0;

  constructor(
    cwd: string,
    transport: GrokAcpTransportLike,
    opened: GrokOpenResult,
    modelState: GrokModelState,
    onClosed: () => void,
    options: {
      closeTimeoutMs: number;
      history: GrokTransportEvent[];
      initialUsage?: HostUsage | null;
      initialPermissionModeId: HarnessPermissionModeId;
      knownTurnRefs?: NativeTurnRef[];
      randomUUID: () => string;
      refreshCredits: () => Promise<boolean>;
      sessionDirectory: string;
      toolOutputLimit: number;
    },
  ) {
    this.#cwd = cwd;
    this.#sessionDirectory = options.sessionDirectory;
    this.#mediaRoots = grokMediaResolveRoots(cwd, options.sessionDirectory);
    this.#transport = transport;
    this.#modelState = modelState;
    this.#onClosed = onClosed;
    this.#refreshCredits = options.refreshCredits;
    this.#closeTimeoutMs = options.closeTimeoutMs;
    this.#randomUUID = options.randomUUID;
    this.#toolOutputLimit = options.toolOutputLimit;
    this.initialUsage = options.initialUsage ?? null;
    this.#usage = this.initialUsage;
    this.#initialCostUsd = this.initialUsage?.totalCostUsd ?? 0;
    this.capabilities = capabilitiesForModels(modelState);
    this.commands = {
      list: async () => ({ ok: true, value: this.#liveCommandCatalog() }),
      execute: (command) => this.#executeHarnessCommand(command),
    };
    this.#state = stateForGrokModel(
      modelState,
      { nativeRef: nativeRef(opened.sessionId) },
      modelState.currentModel,
      modelState.currentThinkingOptionId,
      options.initialPermissionModeId,
    );
    this.initialState = this.#state;
    this.#snapshot = {
      ...mapGrokReplay(
        options.history,
        this.harnessId,
        opened.sessionId,
        cwd,
        options.knownTurnRefs,
        this.#toolOutputLimit,
        options.sessionDirectory,
      ),
      state: this.#state,
    };
    this.outputs = this.#channel.outputs;
  }

  currentConfiguration(): {
    model: HarnessModelRef;
    thinkingOptionId?: HarnessThinkingOptionId;
    permissionModeId?: HarnessPermissionModeId;
  } {
    return {
      model: this.#state.effectiveModel ?? this.#modelState.currentModel,
      ...(this.#state.effectiveThinkingOptionId
        ? { thinkingOptionId: this.#state.effectiveThinkingOptionId }
        : {}),
      ...(this.#state.effectivePermissionModeId
        ? { permissionModeId: this.#state.effectivePermissionModeId }
        : {}),
    };
  }

  #subagentConfiguration(): SubagentConfiguration {
    const state = this.#state;
    const model = state.effectiveModel ? state.effectiveModel.id : undefined;
    return {
      ...(model ? { model } : {}),
      ...(state.effectiveThinkingOptionId
        ? { reasoningEffort: state.effectiveThinkingOptionId }
        : {}),
    };
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    const result = await this.#readSnapshot();
    return result.ok
      ? { ok: true, value: configureSubagentSnapshot(result.value, this.#subagentConfiguration()) }
      : result;
  }

  async #readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#phase !== "open") {
      return { ok: false, error: invalidState("Grok Session is not open") };
    }
    if (this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session cannot read history during another operation",
          retryable: true,
        },
      };
    }
    try {
      await this.#refreshSnapshot();
      return { ok: true, value: { ...this.#snapshot, state: this.#state } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
  }

  execute(command: HarnessCommandInvocation): Promise<HarnessResult<HarnessCommandAccepted>>;
  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(
    command: HostCommand | HarnessCommandInvocation,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
      | HarnessCommandAccepted
    >
  > {
    if (this.#phase !== "open")
      return { ok: false, error: invalidState("Grok Session is not open") };
    if ("commandId" in command) return this.#executeHarnessCommand(command);
    if (command.type === "turn.steer") return unsupportedSteer("Grok");
    if (command.type === "turn.cancel") return this.#cancel(command);
    if (command.type === "interaction.respond") return this.#respond(command);
    if (command.type === "model.select") return this.#selectModel(command);
    if (command.type === "thinking.select") return this.#selectThinking(command);
    if (command.type === "permissionMode.select") return this.#selectPermissionMode(command);
    if (this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session already has an active operation",
          retryable: true,
        },
      };
    }
    const text = command.input.map(({ text }) => text).join("\n");
    if (text.length === 0) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok text Turn must not be empty",
          retryable: false,
        },
      };
    }
    try {
      await this.#refreshSnapshot();
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const active: ActiveTurn = {
      command,
      questions: new GrokQuestions(command.turnId, this.#randomUUID, (output) =>
        this.#channel.emit(output),
      ),
      usage: new GrokTurnUsage(this.#usage, this.#snapshot.turns.length === 0),
      agent: null,
      agentMessageId: null,
      agentMedia: null,
      reasoning: null,
      reasoningMessageId: null,
      compactionItem: null,
      compactionContextWindow: undefined,
      compactionTerminal: null,
      tools: new Map(),
      subagents: this.#createSubagents(),
      completedItems: [],
      approvals: new Map(),
      cancellationRequested: false,
      beforeNativeTurnKeys: new Set(
        this.#snapshot.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey),
      ),
      completion,
      resolveCompletion,
    };
    this.#active = active;
    this.#event({ type: "turn.started", turnId: command.turnId });
    void this.#transport
      .runTurn(
        text,
        (event) => this.#handleEvent(active, event),
        (request) => this.#requestPermission(active, request),
        (request) =>
          this.#active === active && this.#phase === "open" && !active.cancellationRequested
            ? active.questions.ask(request)
            : Promise.resolve({ outcome: "cancelled" }),
      )
      .finally(() => active.questions.cancel())
      .then(
        (response) =>
          this.#settleFromHistory(
            active,
            terminalOutcome(response, active.cancellationRequested),
            response,
          ),
        (error) =>
          this.#settleFromHistory(active, {
            status: "failed",
            error: normalizeError(error, "nativeFailure"),
          }),
      );
    return { ok: true, value: { turnId: command.turnId } };
  }

  /** Built-ins plus the commands, workflows and skills the open Session advertises. */
  #liveCommandCatalog(): HarnessCommandCatalog {
    const native = this.#transport.availableCommands ?? null;
    return mergeLiveHarnessCommands(
      grokCommandCatalog,
      GROK_LIVE_COMMAND_ID_PREFIX,
      native ? grokLiveCommands(native) : null,
    );
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    const livePrompt = liveHarnessCommandPrompt(
      this.#liveCommandCatalog(),
      GROK_LIVE_COMMAND_ID_PREFIX,
      command.commandId,
      command.arguments?.text,
    );
    if (livePrompt !== null) {
      // ACP invokes advertised commands as prompt text starting with `/name`.
      const started = await this.execute({
        type: "turn.start",
        turnId: command.turnId,
        input: [{ type: "text", text: livePrompt }],
      });
      return started.ok ? { ok: true, value: { turnId: command.turnId } } : started;
    }
    if (command.commandId !== "grok.compact") {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: `Grok does not expose Harness command '${command.commandId}'`,
          retryable: false,
        },
      };
    }
    if (this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session already has an active operation",
          retryable: true,
        },
      };
    }
    const arguments_ = command.arguments;
    const userContext = arguments_?.text;
    if (userContext !== undefined && typeof userContext !== "string") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok compact command argument 'text' must be a string",
          retryable: false,
        },
      };
    }
    if (arguments_ && Object.keys(arguments_).some((key) => key !== "text")) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok compact command has an unknown argument",
          retryable: false,
        },
      };
    }

    let resolveCompletion = (): void => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const active: ActiveTurn = {
      command: { type: "turn.start", turnId: command.turnId, input: [] },
      questions: new GrokQuestions(command.turnId, this.#randomUUID, (output) =>
        this.#channel.emit(output),
      ),
      agent: null,
      agentMessageId: null,
      agentMedia: null,
      reasoning: null,
      reasoningMessageId: null,
      compactionItem: null,
      compactionContextWindow: undefined,
      compactionTerminal: null,
      tools: new Map(),
      subagents: this.#createSubagents(),
      completedItems: [],
      approvals: new Map(),
      cancellationRequested: false,
      beforeNativeTurnKeys: new Set(),
      completion,
      resolveCompletion,
    };
    this.#active = active;
    this.#event({ type: "turn.started", turnId: command.turnId });
    void this.#transport
      .compact(userContext, (event) => this.#handleEvent(active, event))
      .then(
        (result) => this.#settleManualCompact(active, result),
        (error) =>
          this.#finish(
            active,
            active.compactionTerminal
              ? this.#turnOutcomeFromCompaction(active.compactionTerminal)
              : {
                  status: "failed",
                  error: normalizeError(error, "nativeFailure"),
                },
          ),
      );
    return { ok: true, value: { turnId: command.turnId } };
  }

  #settleManualCompact(active: ActiveTurn, result: GrokCompactResult): void {
    if (this.#active !== active) return;
    const terminal = active.compactionTerminal;
    if (!terminal) {
      this.#completeCompaction(active, {
        type: "compaction.completed",
        outcome: result.outcome,
        ...(result.tokensBefore !== undefined ? { tokensBefore: result.tokensBefore } : {}),
        ...(result.tokensAfter !== undefined ? { tokensAfter: result.tokensAfter } : {}),
        ...(result.contextWindowTokens !== undefined
          ? { contextWindowTokens: result.contextWindowTokens }
          : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      });
    }
    this.#finish(
      active,
      terminal
        ? this.#turnOutcomeFromCompaction(terminal)
        : result.outcome === "succeeded"
          ? { status: "succeeded" }
          : result.outcome === "cancelled"
            ? { status: "cancelled", reason: "Context compaction was cancelled" }
            : {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: result.errorMessage ?? "Grok context compaction failed",
                  retryable: true,
                },
              },
    );
  }

  #turnOutcomeFromCompaction(
    event: Extract<GrokTransportEvent, { type: "compaction.completed" }>,
  ): TurnOutcome {
    return event.outcome === "succeeded"
      ? { status: "succeeded" }
      : event.outcome === "cancelled"
        ? { status: "cancelled", reason: "Context compaction was cancelled" }
        : {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: event.errorMessage ?? "Grok context compaction failed",
              retryable: true,
            },
          };
  }

  get hasActiveTurn(): boolean {
    return this.#active !== null;
  }

  notifyCreditsChanged(): void {
    if (this.#phase === "open") this.#event({ type: "session.accountCredits.changed" });
  }

  close(): Promise<void> {
    if (!this.#closePromise) this.#closePromise = this.#close().finally(this.#onClosed);
    return this.#closePromise;
  }

  handleTransportFault(error: GrokTransportError): void {
    queueMicrotask(() => this.#fault(error));
  }

  async #refreshSnapshot(): Promise<GrokTransportEvent[]> {
    const history = await this.#transport.getHistory();
    const knownTurnRefs = this.#snapshot.turns.map((turn) => turn.nativeTurnRef);
    const refreshed = mapGrokReplay(
      history,
      this.harnessId,
      this.#transport.sessionId,
      this.#cwd,
      knownTurnRefs,
      this.#toolOutputLimit,
      this.#sessionDirectory,
    );
    this.#snapshot.turns = refreshed.turns;
    return history;
  }

  async #selectModel(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    const available = this.#modelState.catalog.models.find(
      ({ ref }) => ref.id === command.model.id,
    );
    if (!available) {
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Grok Model is unavailable", retryable: false },
      };
    }
    return this.#configure(command.model, this.#state.effectiveThinkingOptionId);
  }

  async #selectThinking(
    command: ThinkingSelectCommand,
  ): Promise<HarnessResult<ThinkingSelectCompleted>> {
    const parsed = harnessThinkingOptionIdSchema.safeParse(command.thinkingOptionId);
    const model = this.#state.effectiveModel;
    const available = this.#modelState.catalog.models.find(({ ref }) => ref.id === model?.id);
    if (
      !parsed.success ||
      !model ||
      !available?.supportedThinkingOptionIds?.includes(parsed.data)
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Thinking option is unavailable",
          retryable: false,
        },
      };
    }
    return this.#configure(model, parsed.data);
  }

  async #configure(
    model: HarnessModelRef,
    thinkingOptionId?: HarnessThinkingOptionId,
  ): Promise<HarnessResult<ModelSelectCompleted | ThinkingSelectCompleted>> {
    if (this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session cannot configure during another operation",
          retryable: true,
        },
      };
    }
    this.#configuring = true;
    try {
      const contextWindow = this.#modelState.defaultContextWindowTokensByModel.get(model.id);
      await this.#transport.setModel(model.id, thinkingOptionId, contextWindow);
      if (contextWindow !== undefined) {
        this.#modelState.contextWindowTokensByModel = new Map([
          ...this.#modelState.contextWindowTokensByModel,
          [model.id, contextWindow],
        ]);
      }
      this.#state = stateForGrokModel(
        this.#modelState,
        { nativeRef: nativeRef(this.#transport.sessionId) },
        model,
        thinkingOptionId,
        this.#state.effectivePermissionModeId,
      );
      this.#event({ type: "session.state.changed", state: this.#state });
      const selectedWindow = this.#modelState.contextWindowTokensByModel.get(model.id);
      if (selectedWindow !== undefined && this.#usage?.contextUsedTokens !== undefined) {
        this.#publishUsage({ contextWindowTokens: selectedWindow });
      }
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    } finally {
      this.#configuring = false;
    }
  }

  async #selectPermissionMode(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>> {
    try {
      decodeGrokPermissionModeId(command.permissionModeId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Permission Mode is unavailable",
          retryable: false,
        },
      };
    }
    if (this.#active || this.#configuring) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Grok Session cannot configure permissions during another operation",
          retryable: true,
        },
      };
    }
    this.#configuring = true;
    try {
      await this.#transport.setPermissionMode(command.permissionModeId);
      if (this.#phase !== "open")
        return { ok: false, error: invalidState("Grok Session is closed") };
      this.#state = { ...this.#state, effectivePermissionModeId: command.permissionModeId };
      this.#event({ type: "session.state.changed", state: this.#state });
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    } finally {
      this.#configuring = false;
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return { ok: false, error: invalidState("Grok Turn Cancel must reference the active Turn") };
    }
    if (active.cancellationRequested) return { ok: true, value: { cancellationRequested: true } };
    active.cancellationRequested = true;
    active.questions.cancel();
    for (const approval of active.approvals.values()) {
      approval.resolve({ outcome: { outcome: "cancelled" } });
    }
    try {
      await this.#transport.cancel();
      return { ok: true, value: { cancellationRequested: true } };
    } catch (error) {
      return { ok: false, error: normalizeError(error, "nativeFailure") };
    }
  }

  async #respond(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const active = this.#active;
    if (active?.questions.has(command.interactionId)) return active.questions.respond(command);
    const pending = active?.approvals.get(command.interactionId);
    if (!active || !pending)
      return { ok: false, error: invalidState("Grok Interaction is not pending") };
    if (command.response.type !== "approval") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Approval requires an Approval Response",
          retryable: false,
        },
      };
    }
    const validation = validateHostApprovalResponse(pending.interaction, command.response);
    if (validation) return { ok: false, error: validation };
    const option = pending.options.get(command.response.actionId);
    if (!option)
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Approval action is unavailable",
          retryable: false,
        },
      };
    active.approvals.delete(command.interactionId);
    pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    this.#event({
      type: "interaction.closed",
      interactionId: command.interactionId,
      turnId: active.command.turnId,
      reason: "responded",
    });
    return { ok: true, value: { accepted: true } };
  }

  #requestPermission(
    active: ActiveTurn,
    request: GrokPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (this.#active !== active || active.cancellationRequested) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const projectedOptions = projectGrokPermissionOptions(request.options);
    if (projectedOptions.length === 0) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const interactionId = hostInteractionIdSchema.parse(this.#randomUUID());
    const options = new Map(projectedOptions.map(({ id, option }) => [id, option] as const));
    const actions = projectedOptions.map(({ id, label, effect }) => ({ id, label, effect }));
    const interaction: HostApprovalInteraction = {
      type: "approval",
      interactionId,
      turnId: active.command.turnId,
      title: request.request.toolCall.title ?? "Grok Tool",
      subject: { type: "nativeAction" },
      actions,
    };
    return new Promise<RequestPermissionResponse>((resolve) => {
      active.approvals.set(interactionId, { interaction, options, resolve });
      this.#channel.emit({ kind: "interaction", interaction });
    });
  }

  #handleEvent(active: ActiveTurn, event: GrokTransportEvent): void {
    if (this.#active !== active || this.#phase !== "open") return;
    if (event.type === "interaction.resolved") {
      active.questions.withdraw(event.toolCallId);
      return;
    }
    const requestUsage = active.usage?.observe(event);
    if (requestUsage) {
      this.#publishUsage(requestUsage, active.command.turnId, true);
      void this.#refreshCost(active);
    }
    const contextUsage = usageFromUpdate(
      event.type === "usage" ? event.update : undefined,
      event.metadata,
      this.#state.effectiveModel
        ? this.#modelState.contextWindowTokensByModel.get(this.#state.effectiveModel.id)
        : undefined,
    );
    if (contextUsage) this.#publishUsage(contextUsage, active.command.turnId);
    if (event.type === "agent.text") this.#appendAgent(active, event.text, event.messageId);
    else if (event.type === "agent.thought")
      this.#appendReasoning(active, event.text, event.messageId);
    else if (event.type === "tool.call") this.#startTool(active, event);
    else if (event.type === "tool.update") this.#updateTool(active, event);
    else if (event.type === "subagent.spawned") this.#bindSpawnedSubagent(active, event);
    else if (event.type === "subagent.finished") this.#finishNativeSubagent(active, event);
    else if (event.type === "compaction.started") this.#startCompaction(active, event);
    else if (event.type === "compaction.completed") {
      active.compactionTerminal = event;
      this.#completeCompaction(active, event);
    } else if (event.type === "usage" || event.type === "turn.completed") return;
  }

  async #refreshCost(active: ActiveTurn): Promise<void> {
    const request = ++this.#costRequest;
    try {
      const totalCostUsd = sessionCostFromNative(
        await this.#transport.getUsage(),
        this.#initialCostUsd,
      );
      if (this.#active !== active || this.#phase !== "open" || request !== this.#costRequest)
        return;
      if (totalCostUsd !== undefined) this.#publishUsage({ totalCostUsd }, active.command.turnId);
    } catch {
      // Older native versions or failed queries retain the last fee; settlement reconciles it.
    }
  }

  #startCompaction(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "compaction.started" }>,
  ): void {
    if (active.compactionItem) return;
    this.#completeReasoning(active, { status: "succeeded" });
    this.#completeAgent(active, { status: "succeeded" });
    if (event.contextWindowTokens !== undefined) {
      active.compactionContextWindow = event.contextWindowTokens;
    }
    const item: HostContextCompactionItem = {
      type: "contextCompaction",
      itemId: hostItemIdSchema.parse(this.#randomUUID()),
    };
    active.compactionItem = item;
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
  }

  #completeCompaction(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "compaction.completed" }>,
  ): void {
    if (!active.compactionItem) {
      this.#startCompaction(active, {
        type: "compaction.started",
        ...(event.contextWindowTokens !== undefined
          ? { contextWindowTokens: event.contextWindowTokens }
          : {}),
      });
    }
    const item = active.compactionItem;
    if (!item) return;
    active.compactionItem = null;
    const contextWindowTokens =
      event.contextWindowTokens ??
      active.compactionContextWindow ??
      (this.#state.effectiveModel
        ? this.#modelState.contextWindowTokensByModel.get(this.#state.effectiveModel.id)
        : undefined);
    active.compactionContextWindow = undefined;
    const outcome: HostItemOutcome =
      event.outcome === "succeeded"
        ? { status: "succeeded" }
        : event.outcome === "cancelled"
          ? { status: "cancelled", reason: "Context compaction was cancelled" }
          : {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: event.errorMessage ?? "Grok context compaction failed",
                retryable: true,
              },
            };
    this.#completeItem(active, item, outcome);
    if (event.outcome !== "succeeded") return;
    const usage = usageFromCompact(event.tokensAfter, contextWindowTokens);
    if (usage) this.#publishUsage(usage, active.command.turnId);
  }

  #appendAgent(active: ActiveTurn, text: string, messageId?: string): void {
    const identity = messageId ?? "agent";
    if (active.agentMessageId !== identity) {
      this.#completeReasoning(active, { status: "succeeded" });
      this.#completeAgent(active, { status: "succeeded" });
      active.agentMessageId = identity;
    }
    if (!active.agent) {
      active.agent = {
        type: "agentMessage",
        itemId: hostItemIdSchema.parse(this.#randomUUID()),
        text: "",
      };
      active.agentMedia = new LocalMediaMarkdownStream(this.#mediaRoots);
      this.#event({ type: "item.started", turnId: active.command.turnId, item: active.agent });
    }
    const delta = active.agentMedia?.append(text) ?? "";
    this.#publishAgent(active, delta);
  }

  #publishAgent(active: ActiveTurn, delta: string): void {
    if (!active.agent || !active.agentMedia || !delta) return;
    active.agent = { ...active.agent, text: active.agentMedia.text };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.agent.itemId,
      update: { type: "text.append", text: delta },
    });
  }

  #appendReasoning(active: ActiveTurn, text: string, messageId?: string): void {
    const identity = messageId ?? "thought";
    if (active.reasoningMessageId !== identity) {
      this.#completeReasoning(active, { status: "succeeded" });
      active.reasoningMessageId = identity;
    }
    if (!active.reasoning) {
      active.reasoning = {
        type: "reasoning",
        itemId: hostItemIdSchema.parse(this.#randomUUID()),
        text: "",
      };
      this.#event({ type: "item.started", turnId: active.command.turnId, item: active.reasoning });
    }
    active.reasoning = { ...active.reasoning, text: active.reasoning.text + text };
    this.#event({
      type: "item.updated",
      turnId: active.command.turnId,
      itemId: active.reasoning.itemId,
      update: { type: "text.append", text },
    });
  }

  #createSubagents(): GrokSubagentLifecycle {
    return new GrokSubagentLifecycle({
      newItemId: () => hostItemIdSchema.parse(this.#randomUUID()),
      emit: (event) => this.#event(event),
    });
  }

  #startTool(active: ActiveTurn, event: Extract<GrokTransportEvent, { type: "tool.call" }>): void {
    this.#completeReasoning(active, { status: "succeeded" });
    this.#completeAgent(active, { status: "succeeded" });
    const operation = grokSubagentOperation(event.name, event.title, event.rawInput);
    if (operation) {
      const prompt = grokSubagentPrompt(event.rawInput);
      const role = grokSubagentRole(event.rawInput);
      const nativeSubagentId = grokNativeSubagentId(event.rawInput);
      const model = grokSubagentModel(event.rawInput);
      active.subagents.start(active.command.turnId, {
        callId: event.callId,
        operation,
        description: grokSubagentDescription(event.rawInput, event.title),
        ...(prompt ? { prompt } : {}),
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        ...subagentConfiguration(event.rawInput),
        background: grokSubagentBackground(event.rawInput),
        ...(nativeSubagentId ? { nativeSubagentId } : {}),
      });
      if (event.status === "completed" || event.status === "failed") {
        this.#completeSubagentTool(active, event.callId, event.status, event);
      }
      return;
    }
    let item = startGrokToolItem({
      itemId: hostItemIdSchema.parse(this.#randomUUID()),
      name: event.name,
      title: event.title,
      kind: event.kind,
      rawInput: event.rawInput,
      cwd: this.#cwd,
    });
    const projection = projectGrokToolOutput(event.content, event.rawOutput, this.#toolOutputLimit);
    if (hasGrokToolProjection(projection)) item = applyGrokToolProjection(item, projection);
    active.tools.set(event.callId, { item, ...(event.status ? { status: event.status } : {}) });
    this.#event({ type: "item.started", turnId: active.command.turnId, item });
    if (event.status === "completed" || event.status === "failed") {
      this.#completeTool(active, event.callId, event.status, event.content, event.rawOutput);
    }
  }

  #updateTool(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "tool.update" }>,
  ): void {
    if (
      !active.subagents.has(event.callId) &&
      !active.tools.has(event.callId) &&
      grokSubagentOperation(event.name, event.title, event.rawInput)
    ) {
      this.#startTool(active, {
        type: "tool.call",
        callId: event.callId,
        title: event.title ?? "Grok Subagent",
        ...(event.name ? { name: event.name } : {}),
        ...(event.kind ? { kind: event.kind } : {}),
        ...(event.status ? { status: event.status } : {}),
        ...(event.rawInput !== undefined ? { rawInput: event.rawInput } : {}),
        ...(event.rawOutput !== undefined ? { rawOutput: event.rawOutput } : {}),
        ...(event.content ? { content: event.content } : {}),
      });
      return;
    }
    if (active.subagents.has(event.callId)) {
      if (event.status === "completed" || event.status === "failed") {
        this.#completeSubagentTool(active, event.callId, event.status, event);
        return;
      }
      const role = grokSubagentRole(event.rawInput);
      const nativeSubagentId = grokNativeSubagentId(event.rawInput, event.rawOutput, event.content);
      active.subagents.update(active.command.turnId, event.callId, {
        ...subagentConfiguration(event.rawInput),
        ...subagentConfiguration(event.rawOutput),
        ...(event.title
          ? { description: grokSubagentDescription(event.rawInput, event.title) }
          : {}),
        ...(role ? { role } : {}),
        ...(nativeSubagentId ? { nativeSubagentId } : {}),
      });
      return;
    }
    const tool = active.tools.get(event.callId);
    if (!tool) return;
    const projection = projectGrokToolOutput(event.content, event.rawOutput, this.#toolOutputLimit);
    if (hasGrokToolProjection(projection)) {
      const previous = tool.item.type === "commandExecution" ? (tool.item.output ?? "") : undefined;
      tool.item = applyGrokToolProjection(tool.item, projection);
      if (tool.item.type === "commandExecution" && projection.output) {
        const next = tool.item.output ?? "";
        if (previous !== undefined && next.startsWith(previous)) {
          const delta = next.slice(previous.length);
          if (delta.length > 0) {
            this.#event({
              type: "item.updated",
              turnId: active.command.turnId,
              itemId: tool.item.itemId,
              update: { type: "output.append", text: delta },
            });
          }
        }
      } else if (tool.item.type === "toolExecution" && projection.output) {
        this.#event({
          type: "item.updated",
          turnId: active.command.turnId,
          itemId: tool.item.itemId,
          update: { type: "output.replace", output: projection.output },
        });
      }
    }
    if (event.status) tool.status = event.status;
    if (event.status === "completed" || event.status === "failed") {
      this.#completeTool(active, event.callId, event.status, event.content, event.rawOutput);
    }
  }

  #completeTool(
    active: ActiveTurn,
    callId: string,
    status: string,
    content?: unknown[] | null,
    rawOutput?: unknown,
  ): void {
    const tool = active.tools.get(callId);
    if (!tool) return;
    active.tools.delete(callId);
    const projection = projectGrokToolOutput(content, rawOutput, this.#toolOutputLimit);
    if (hasGrokToolProjection(projection)) {
      tool.item = applyGrokToolProjection(tool.item, projection);
    }
    const outcome: HostItemOutcome =
      status === "failed"
        ? {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: `Grok Tool '${grokToolLabel(tool.item)}' failed`,
              retryable: false,
            },
          }
        : { status: "succeeded" };
    this.#completeItem(active, tool.item, outcome);
    if (status !== "completed") return;
    this.#completeWatchedSubagents(active, tool.item, content, rawOutput);
    const changes = projectGrokFileChanges(content, this.#cwd);
    if (!changes) return;
    const fileItem: HostFileChangeItem = {
      type: "fileChange",
      itemId: hostItemIdSchema.parse(this.#randomUUID()),
      sourceItemIds: [tool.item.itemId],
      changes,
    };
    this.#event({ type: "item.started", turnId: active.command.turnId, item: fileItem });
    this.#completeItem(active, fileItem, { status: "succeeded" });
  }

  #completeSubagentTool(
    active: ActiveTurn,
    callId: string,
    status: string,
    event: {
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown[] | null;
      title?: string | null;
    },
  ): void {
    const nativeSubagentId = grokNativeSubagentId(event.rawInput, event.rawOutput, event.content);
    const resultSummary = grokSubagentResultSummary(event.content, event.rawOutput);
    active.subagents.completeSpawn(active.command.turnId, callId, {
      failed: status === "failed",
      cancellationRequested: active.cancellationRequested,
      ...(nativeSubagentId ? { nativeSubagentId } : {}),
      ...(resultSummary ? { resultSummary } : {}),
    });
  }

  #completeWatchedSubagents(
    active: ActiveTurn,
    item: ActiveTool["item"],
    content?: unknown[] | null,
    rawOutput?: unknown,
  ): void {
    const name = item.type === "toolExecution" ? item.toolName : item.command;
    const rawInput = item.type === "toolExecution" ? item.arguments : undefined;
    const resultSummary = grokSubagentResultSummary(content, rawOutput);
    for (const settlement of grokSubagentWaitSettlements({
      name,
      title: name,
      rawInput,
      content,
      rawOutput,
    })) {
      active.subagents.completeByNativeId(active.command.turnId, settlement.id, {
        failed: settlement.status === "failed",
        cancellationRequested: active.cancellationRequested || settlement.status === "interrupted",
        status: settlement.status,
        ...(settlement.resultSummary
          ? { resultSummary: settlement.resultSummary }
          : resultSummary
            ? { resultSummary }
            : {}),
      });
    }
  }

  #bindSpawnedSubagent(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "subagent.spawned" }>,
  ): void {
    active.subagents.bindNativeId(active.command.turnId, {
      nativeSubagentId: event.nativeSubagentId,
      ...(event.description ? { description: event.description } : {}),
      ...(event.role ? { role: event.role } : {}),
      ...(event.model ? { model: event.model } : {}),
    });
  }

  #finishNativeSubagent(
    active: ActiveTurn,
    event: Extract<GrokTransportEvent, { type: "subagent.finished" }>,
  ): void {
    active.subagents.completeByNativeId(active.command.turnId, event.nativeSubagentId, {
      failed: event.status === "failed",
      cancellationRequested: active.cancellationRequested || event.status === "interrupted",
      status: event.status,
      ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
    });
  }

  #completeAgent(active: ActiveTurn, outcome: HostItemOutcome): void {
    const item = active.agent;
    if (item && active.agentMedia) this.#publishAgent(active, active.agentMedia.flush());
    const completed = active.agent ?? item;
    active.agent = null;
    active.agentMessageId = null;
    active.agentMedia = null;
    if (completed) this.#completeItem(active, completed, outcome);
  }

  #completeReasoning(active: ActiveTurn, outcome: HostItemOutcome): void {
    const item = active.reasoning;
    active.reasoning = null;
    active.reasoningMessageId = null;
    if (item) this.#completeItem(active, item, outcome);
  }

  #completeItem(active: ActiveTurn, item: HostItem, outcome: HostItemOutcome): void {
    const snapshot = { item, outcome };
    active.completedItems.push(snapshot);
    this.#event({
      type: "item.completed",
      turnId: active.command.turnId,
      snapshot,
    });
  }

  async #settleFromHistory(
    active: ActiveTurn,
    outcome: TurnOutcome,
    response?: PromptResponse,
  ): Promise<void> {
    let history: GrokTransportEvent[] = [];
    let nativeTurnRef: NativeTurnRef | undefined;
    let checkpoint: NativeCheckpointRef | undefined;
    try {
      history = await this.#refreshSnapshot();
      const created = this.#snapshot.turns.filter(
        (turn) => !active.beforeNativeTurnKeys.has(turn.nativeTurnRef.nativeTurnKey),
      );
      if (created.length !== 1) {
        throw new Error(
          `Grok Turn persisted ${created.length} new Native Turns; exactly one is required`,
        );
      }
      nativeTurnRef = created[0]?.nativeTurnRef;
      checkpoint = created[0]?.checkpoint;
    } catch (error) {
      if (outcome.status === "succeeded") {
        outcome = { status: "failed", error: normalizeError(error, "protocolError") };
      }
    }
    const promptUsage = response?.usage ?? response?._meta?.usage;
    if (
      nativeTurnRef &&
      promptUsage !== undefined &&
      !history.some(
        (event) =>
          event.type === "turn.completed" &&
          event.nativeTurnKey === nativeTurnRef.nativeTurnKey &&
          event.usage !== undefined,
      )
    ) {
      history.push({
        type: "turn.completed",
        nativeTurnKey: nativeTurnRef.nativeTurnKey,
        stopReason: response?.stopReason ?? "end_turn",
        usage: promptUsage,
      });
    }
    const usage = sessionUsageFromHistory(history);
    this.#finish(active, checkpoint ? { ...outcome, checkpoint } : outcome, usage, nativeTurnRef);
    void this.#refreshCredits()
      .then((changed) => {
        if (changed) this.notifyCreditsChanged();
      })
      .catch(() => undefined);
  }

  #finish(
    active: ActiveTurn,
    outcome: TurnOutcome,
    usage: HostUsage | null = null,
    nativeTurnRef?: NativeTurnRef,
  ): void {
    if (this.#active !== active) return;
    active.questions.cancel();
    const itemOutcome: HostItemOutcome = outcome;
    this.#completeReasoning(active, itemOutcome);
    this.#completeAgent(active, itemOutcome);
    active.subagents.finalize(active.command.turnId, itemOutcome);
    if (active.compactionItem) {
      this.#completeItem(active, active.compactionItem, itemOutcome);
      active.compactionItem = null;
    }
    for (const tool of active.tools.values()) this.#completeItem(active, tool.item, itemOutcome);
    active.tools.clear();
    for (const [interactionId, pending] of active.approvals) {
      active.approvals.delete(interactionId);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.#event({
        type: "interaction.closed",
        interactionId,
        turnId: active.command.turnId,
        reason: "cancelled",
      });
    }
    this.#active = null;
    if (usage || this.#usage)
      this.#publishUsage({ ...usage, ...active.usage?.metrics() }, active.command.turnId, true);
    this.#event({
      type: "turn.completed",
      turnId: active.command.turnId,
      ...(nativeTurnRef ? { nativeTurnRef } : {}),
      outcome,
    });
    active.resolveCompletion();
  }

  #publishUsage(
    usage: HostUsage,
    observedForTurnId?: TurnStartCommand["turnId"],
    replaceMetrics = false,
  ): void {
    const base = this.#usage ? { ...this.#usage } : null;
    if (base && replaceMetrics) {
      delete base.outputTokensPerSecond;
      delete base.cacheHitRatePercent;
      delete base.sessionCacheUsage;
    }
    const merged = combineUsage(base, usage);
    if (merged === null || JSON.stringify(merged) === JSON.stringify(this.#usage)) return;
    this.#usage = merged;
    this.#event({
      type: "session.usage.changed",
      usage: merged,
      ...(observedForTurnId ? { observedForTurnId } : {}),
    });
  }

  async #close(): Promise<void> {
    if (this.#phase === "closed") return;
    this.#phase = "closing";
    const active = this.#active;
    if (active) {
      active.cancellationRequested = true;
      active.questions.cancel();
      for (const approval of active.approvals.values())
        approval.resolve({ outcome: { outcome: "cancelled" } });
      await this.#transport.cancel().catch(() => undefined);
      await Promise.race([
        active.completion,
        new Promise((resolve) => setTimeout(resolve, this.#closeTimeoutMs)),
      ]);
    }
    await this.#transport.close();
    if (this.#active)
      this.#finish(this.#active, {
        status: "failed",
        error: invalidState("Grok Session closed during active Turn"),
      });
    this.#phase = "closed";
    this.#channel.end();
  }

  #fault(error: GrokTransportError): void {
    if (this.#phase !== "open") return;
    const normalized = normalizeError(error, "processExited");
    if (this.#active) this.#finish(this.#active, { status: "failed", error: normalized });
    this.#phase = "faulted";
    this.#event({ type: "session.faulted", error: normalized });
    this.#channel.end();
    void this.#transport.close().catch(() => undefined);
    this.#onClosed();
  }

  #event(event: HostEvent): void {
    event = configureSubagentEvent(event, this.#subagentConfiguration());
    this.#channel.emit({ kind: "event", event });
  }
}

export class GrokAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredGrokModelRef;
  readonly credentialExport = {
    read: async () =>
      this.#closePromise
        ? []
        : readGrokCredentials((await this.#effectiveEnvironment()) ?? process.env),
  };
  readonly commandCatalog = grokCommandCatalog;
  readonly liveCommandCatalog = true;
  readonly harnessId: HarnessId = grokHarnessId;
  readonly sessionImport: GrokSessionImport;
  readonly usageStatistics: ReturnType<typeof createGrokUsageStatistics>;
  readonly auth: HarnessAuthCapability;
  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async (input) => {
      if (input.parent.harnessId !== this.harnessId || input.nativeSubagentId.trim().length === 0) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Grok Subagent reference is invalid",
            retryable: false,
          },
        };
      }
      try {
        const location = await locateGrokNativeSession(
          this.#environment ? { environment: this.#environment } : {},
          input.nativeSubagentId,
        );
        const cwd = location?.cwd ?? input.cwd;
        const history = await readGrokNativeHistory(
          this.#environment ? { cwd, environment: this.#environment } : { cwd },
          input.nativeSubagentId,
        );
        return {
          ok: true,
          value: mapGrokReplay(
            history,
            this.harnessId,
            // Host Subagent records keep the parent Native Session identity.
            input.parent.nativeSessionId,
            cwd,
            [],
            this.#toolOutputLimit,
          ),
        };
      } catch (error) {
        return { ok: false, error: normalizeError(error, "protocolError") };
      }
    },
  };
  readonly #authCapability: GrokAuthCapability;
  readonly #closeTimeoutMs: number;
  readonly #dependencies: GrokAdapterDependencies;
  readonly #environment: NodeJS.ProcessEnv | undefined;
  readonly #inspectionCache = new Map<
    string,
    { inspection: Extract<HarnessInspection, { status: "ready" }>; expiresAt: number }
  >();
  readonly #sessions = new Set<GrokHarnessSession>();
  readonly #toolOutputLimit: number;
  #closePromise: Promise<void> | null = null;
  #creditsRefresh: Promise<GrokCreditsSnapshot | null> | null = null;
  #creditsGeneration = 0;
  readonly #accountAbort = new AbortController();
  readonly #quotaCommand: string | undefined;
  #unifiedQuota: UnifiedQuotaCache = {};
  #loginCheck: NodeJS.Timeout | undefined;

  constructor(options: GrokAdapterOptions = {}, dependencies?: GrokAdapterDependencies) {
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#environment = options.environment;
    this.#quotaCommand = options.command;
    this.sessionImport = new GrokSessionImport(options.environment);
    this.usageStatistics = createGrokUsageStatistics(options.environment ?? process.env);
    this.#toolOutputLimit = options.toolOutputLimit ?? DEFAULT_GROK_TOOL_OUTPUT_LIMIT;
    this.#dependencies = dependencies ?? {
      randomUUID,
      createTransport: (transportOptions) =>
        new GrokAcpTransport({ ...options, ...transportOptions }),
    };
    this.#authCapability = new GrokAuthCapability({
      environment: () => ({ ...process.env, ...this.#environment }),
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      ...(options.loginTimeoutMs ? { loginTimeoutMs: options.loginTimeoutMs } : {}),
      resolveExecutable: (environment) =>
        resolveGrokExecutable({
          ...(options.command ? { command: options.command } : {}),
          environment,
        }),
      prepareForAuthMutation: () => this.#prepareForAuthMutation(),
      invalidateAfterAuthMutation: () => this.#invalidateAfterAuthMutation(),
    });
    this.auth = this.#authCapability;
  }

  async #effectiveEnvironment(
    overrides?: NodeJS.ProcessEnv,
  ): Promise<NodeJS.ProcessEnv | undefined> {
    const overlay = await this.#authCapability.resolveRuntimeOverlay();
    if (!overlay.apiKey && !overlay.suppressEnvApiKeys) {
      return overrides ?? this.#environment;
    }
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.#environment,
      ...overrides,
    };
    if (overlay.apiKey) {
      merged.XAI_API_KEY = overlay.apiKey;
      merged.GROK_API_KEY = undefined;
      merged.GROK_TOKEN = undefined;
    } else if (overlay.suppressEnvApiKeys) {
      merged.XAI_API_KEY = undefined;
      merged.GROK_API_KEY = undefined;
      merged.GROK_TOKEN = undefined;
    }
    return merged;
  }

  async #prepareForAuthMutation(): Promise<void> {
    const idleSessions = [...this.#sessions].filter((session) => !session.hasActiveTurn);
    for (const session of idleSessions) {
      this.#sessions.delete(session);
      await session.close().catch(() => undefined);
    }
  }

  #invalidateAfterAuthMutation(): void {
    clearInterval(this.#loginCheck);
    this.#loginCheck = undefined;
    this.#unifiedQuota = {};
    this.#creditsRefresh = null;
    this.#creditsGeneration++;
    this.#inspectionCache.clear();
    this.#inspectionGeneration++;
  }

  accountCacheVersion(): string | null {
    return authVersion(path.join(resolveGrokHome(this.#environment), "auth.json"));
  }

  #watchUnifiedLogin(): void {
    const login = this.#unifiedQuota.entry?.unified;
    if (!login || !this.#sessions.size || this.#closePromise || this.#loginCheck) return;
    // Native CLI login bypasses the Host's auth mutation events. Only monitor
    // metadata while an open Composer can be displaying this subscription.
    this.#loginCheck = setInterval(() => {
      if (this.#sessions.size && login.isCurrent()) return;
      clearInterval(this.#loginCheck);
      this.#loginCheck = undefined;
      if (!this.#sessions.size) return;
      this.credits();
      for (const session of this.#sessions) session.notifyCreditsChanged();
      this.#watchUnifiedLogin();
    }, 1_000).unref();
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    if (this.#closePromise) return null;
    const generation = this.#creditsGeneration;
    const effectiveEnv = await this.#effectiveEnvironment();
    if (generation !== this.#creditsGeneration) return null;
    const account = await (this.#dependencies.fetchAccount ?? fetchGrokAccount)({
      unifiedCache: this.#unifiedQuota,
      ...(input?.allowCredentialRefresh === false ? { allowCredentialRefresh: false } : {}),
      ...(this.#quotaCommand ? { command: this.#quotaCommand } : {}),
      ...(effectiveEnv ? { environment: effectiveEnv } : {}),
      signal: this.#accountAbort.signal,
    });
    // A login change or close also invalidates the result for the waiting caller.
    if (generation !== this.#creditsGeneration) return null;
    this.#watchUnifiedLogin();
    // The account overview reports the shared plan cap. Product breakdowns
    // remain available through credits(), not a Renderer Harness-ID filter.
    if (!account?.credits) return account;
    const credits = { ...account.credits };
    delete credits.productUsage;
    return { ...account, credits };
  }

  credits(): GrokCreditsSnapshot | null {
    const login = this.#unifiedQuota.entry?.unified;
    if (login && (Date.now() >= login.until || !login.isCurrent())) delete this.#unifiedQuota.entry;
    return this.#unifiedQuota.entry?.snapshot ?? null;
  }

  refreshCredits(): Promise<GrokCreditsSnapshot | null> {
    if (this.#closePromise) return Promise.resolve(null);
    if (this.#creditsRefresh) return this.#creditsRefresh;
    const task = this.#loadCredits().finally(() => {
      if (this.#creditsRefresh === task) {
        this.#creditsRefresh = null;
      }
    });
    this.#creditsRefresh = task;
    return task;
  }

  #scheduleCreditsRefresh(): void {
    void this.refreshCredits();
  }

  async #refreshTurnCredits(): Promise<boolean> {
    const cache = this.#unifiedQuota;
    // credits() evicts expired entries. Compare against what the Composer last saw.
    const before = cache.entry?.snapshot ?? null;
    await this.refreshCredits();
    // A newer account inspection can supersede this refresh and commit after it.
    while (cache === this.#unifiedQuota && cache.refresh) await cache.refresh;
    return cache === this.#unifiedQuota && this.credits() !== before;
  }

  async #loadCredits(): Promise<GrokCreditsSnapshot | null> {
    const generation = this.#creditsGeneration;
    try {
      const effectiveEnv = await this.#effectiveEnvironment();
      if (generation !== this.#creditsGeneration || this.#closePromise) return null;
      const cache = this.#unifiedQuota;
      const input = effectiveEnv ? { environment: effectiveEnv } : {};
      if (this.#dependencies.fetchCredits) {
        const snapshot = await this.#dependencies.fetchCredits(input);
        if (snapshot) cache.entry = { snapshot };
      } else {
        await fetchGrokAccount({
          ...input,
          ...(this.#quotaCommand ? { command: this.#quotaCommand } : {}),
          unifiedCache: cache,
          includePlan: false,
          signal: this.#accountAbort.signal,
        });
      }
    } catch {
      // Optional telemetry cannot fail a Turn.
    }
    if (generation !== this.#creditsGeneration || this.#closePromise) return null;
    this.#watchUnifiedLogin();
    return this.credits();
  }

  #inspectionGeneration = 0;

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closePromise)
      return { status: "unavailable", error: invalidState("Grok Adapter is closed") };
    const cwd = path.resolve(input.cwd ?? process.cwd());
    if (input.refresh) {
      this.#inspectionCache.clear();
      this.#inspectionGeneration++;
    }
    const cached = this.#inspectionCache.get(cwd);
    if (cached && Date.now() < cached.expiresAt) return cached.inspection;
    const generation = this.#inspectionGeneration;
    let transport: GrokAcpTransportLike | null = null;
    const startedAt = Date.now();
    let stage = "spawn";
    try {
      const effectiveEnv = await this.#effectiveEnvironment();
      transport = this.#createTransport(cwd, () => undefined, effectiveEnv);
      stage = "startup";
      const initialize = await transport.inspect();
      stage = "model-catalog";
      const modelState = modelStateFromInitialize(initialize);
      if (!modelState)
        throw new GrokTransportError("protocolError", "Grok returned an invalid Model catalog");
      await transport.close();
      const ready: Extract<HarnessInspection, { status: "ready" }> = {
        status: "ready",
        catalog: modelState.catalog,
        permissionModes: GROK_PERMISSION_MODE_CATALOG,
        capabilities: capabilitiesForModels(modelState),
      };
      if (!this.#closePromise && generation === this.#inspectionGeneration) {
        this.#inspectionCache.set(cwd, {
          inspection: ready,
          expiresAt: Date.now() + INSPECTION_CACHE_TTL_MS,
        });
      }
      this.#scheduleCreditsRefresh();
      return ready;
    } catch (error) {
      await transport?.close().catch(() => undefined);
      const normalized = normalizeError(error, "unavailable");
      return {
        status: normalized.code === "notInstalled" ? "notInstalled" : "error",
        error: {
          ...normalized,
          stage,
          durationMs: Date.now() - startedAt,
          ...(normalized.diagnostic || !transport?.stderrTail
            ? {}
            : { stderrTail: transport.stderrTail }),
        },
      };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closePromise) return { ok: false, error: invalidState("Grok Adapter is closed") };
    if (input.cwd.length === 0)
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Grok Adapter requires cwd", retryable: false },
      };
    const requestedPermissionModeId =
      input.kind === "create"
        ? (input.permissionModeId ??
          (input.executionPolicy === "unattended-full-access"
            ? harnessPermissionModeIdSchema.parse("always-approve")
            : GROK_DEFAULT_PERMISSION_MODE_ID))
        : input.kind === "resume"
          ? (input.permissionModeId ?? GROK_DEFAULT_PERMISSION_MODE_ID)
          : GROK_DEFAULT_PERMISSION_MODE_ID;
    try {
      decodeGrokPermissionModeId(requestedPermissionModeId);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok Permission Mode is invalid",
          retryable: false,
        },
      };
    }
    const cwd = path.resolve(input.cwd);
    const parsedRef =
      input.kind === "resume" ? nativeSessionRefSchema.safeParse(input.nativeRef) : null;
    if (parsedRef && (!parsedRef.success || parsedRef.data.harnessId !== this.harnessId)) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Grok cannot resume another Harness's Native Session",
          retryable: false,
        },
      };
    }
    let session: GrokHarnessSession | null = null;
    const effectiveEnv = await this.#effectiveEnvironment(input.environment);
    const transport = this.#createTransport(
      cwd,
      (error) => session?.handleTransportFault(error),
      effectiveEnv,
    );
    let sourceConfiguration:
      | {
          model: HarnessModelRef;
          thinkingOptionId?: HarnessThinkingOptionId;
          permissionModeId?: HarnessPermissionModeId;
        }
      | undefined;
    let initialPermissionModeId = requestedPermissionModeId;
    try {
      let opened: GrokOpenResult | undefined;
      if (input.kind === "rollbackLastTurn") {
        const sourceRef = nativeSessionRefSchema.safeParse(input.sourceRef);
        if (!sourceRef.success || sourceRef.data.harnessId !== this.harnessId) {
          await transport.close().catch(() => undefined);
          return {
            ok: false,
            error: {
              code: "invalidRequest",
              message: "Grok cannot rewind another Harness's Native Session",
              retryable: false,
            },
          };
        }
        const sourceSession = [...this.#sessions].find(
          (entry) =>
            entry.initialState.nativeRef?.nativeSessionId === sourceRef.data.nativeSessionId,
        );
        sourceConfiguration = sourceSession?.currentConfiguration();
        const rewound = await rewindGrokLastTurn({
          cwd,
          harnessId: this.harnessId,
          sourceRef: sourceRef.data,
          locateSource: (sessionId) => transport.locateSession(sessionId),
          readHistory: (historyCwd, sessionId) => transport.readHistory(sessionId, historyCwd),
          rewindAndLoad: async (params) => {
            opened = await transport.open({
              kind: "rewind",
              sessionId: params.sessionId,
              targetPromptIndex: params.targetPromptIndex,
            });
            return { sessionId: opened.sessionId };
          },
        });
        if (!rewound.ok) {
          await transport.close().catch(() => undefined);
          return rewound;
        }
      } else if (input.kind === "fork") {
        const sourceSession = [...this.#sessions].find(
          (entry) =>
            input.sourceRef.harnessId === this.harnessId &&
            entry.initialState.nativeRef?.nativeSessionId === input.sourceRef.nativeSessionId,
        );
        sourceConfiguration = sourceSession?.currentConfiguration();
        const forked = await forkGrokSession({
          checkpoint: input.checkpoint,
          cwd,
          harnessId: this.harnessId,
          sourceRef: input.sourceRef,
          locateSource: (sessionId) => transport.locateSession(sessionId),
          readHistory: (historyCwd, sessionId) => transport.readHistory(sessionId, historyCwd),
          forkAndLoad: async (params) => {
            opened = await transport.open({
              kind: "fork",
              sourceSessionId: params.sourceSessionId,
              sourceCwd: params.sourceCwd,
              targetPromptIndex: params.targetPromptIndex,
              ...(params.sessionKind ? { sessionKind: params.sessionKind } : {}),
              ...(params.sourceWorkspaceDir
                ? { sourceWorkspaceDir: params.sourceWorkspaceDir }
                : {}),
            });
            return { sessionId: opened.sessionId };
          },
          deleteSession: async (_historyCwd, sessionId) => transport.deleteSession(sessionId),
        });
        if (!forked.ok) {
          await transport.close().catch(() => undefined);
          return forked;
        }
      } else {
        opened = await transport.open(
          parsedRef?.success
            ? {
                kind: "resume",
                sessionId: parsedRef.data.nativeSessionId,
                permissionModeId: requestedPermissionModeId,
              }
            : {
                kind: "create",
                permissionModeId: requestedPermissionModeId,
                ...(input.kind === "create" && input.model ? { modelId: input.model.id } : {}),
              },
        );
      }
      if (!opened) {
        await transport.close().catch(() => undefined);
        return {
          ok: false,
          error: {
            code: "nativeFailure",
            message:
              input.kind === "rollbackLastTurn"
                ? "Grok Native Rewind did not open a Session"
                : "Grok Native Fork did not open a Session",
            retryable: true,
          },
        };
      }
      const sessionModelState = modelStateFromSessionResponse(opened.session);
      const modelState = sessionModelState ?? modelStateFromInitialize(opened.initialize);
      if (!modelState)
        throw new GrokTransportError("protocolError", "Grok returned an invalid Model catalog");
      const nativeModelId = modelState.currentModel.id;
      const nativeThinkingOptionId = modelState.currentThinkingOptionId;
      const retainedConfiguration = sourceConfiguration;
      if ((input.kind === "rollbackLastTurn" || input.kind === "fork") && retainedConfiguration) {
        const operation = input.kind === "rollbackLastTurn" ? "Rewind" : "Fork";
        initialPermissionModeId =
          retainedConfiguration.permissionModeId ?? GROK_DEFAULT_PERMISSION_MODE_ID;
        const catalogModel = modelState.catalog.models.find(
          ({ ref }) => ref.id === retainedConfiguration.model.id,
        );
        if (!catalogModel) {
          throw new GrokTransportError(
            "protocolError",
            `Grok Model is unavailable after ${operation}`,
          );
        }
        if (
          retainedConfiguration.thinkingOptionId &&
          !catalogModel.supportedThinkingOptionIds?.includes(retainedConfiguration.thinkingOptionId)
        ) {
          throw new GrokTransportError(
            "protocolError",
            `Grok Thinking option is unavailable after ${operation}`,
          );
        }
        if (
          retainedConfiguration.model.id !== modelState.currentModel.id ||
          retainedConfiguration.thinkingOptionId !== modelState.currentThinkingOptionId
        ) {
          modelState.currentModel = retainedConfiguration.model;
          if (retainedConfiguration.thinkingOptionId) {
            modelState.currentThinkingOptionId = retainedConfiguration.thinkingOptionId;
          } else {
            delete modelState.currentThinkingOptionId;
          }
        }
      }
      if (input.kind === "create") {
        const selectedModel = input.model ?? modelState.currentModel;
        const selectedThinking = input.thinkingOptionId ?? modelState.currentThinkingOptionId;
        const catalogModel = modelState.catalog.models.find(
          ({ ref }) => ref.id === selectedModel.id,
        );
        if (!catalogModel)
          throw new GrokTransportError("protocolError", "Requested Grok Model is unavailable");
        if (
          selectedThinking &&
          !catalogModel.supportedThinkingOptionIds?.includes(selectedThinking)
        ) {
          throw new GrokTransportError(
            "protocolError",
            "Requested Grok Thinking option is unavailable",
          );
        }
        if (
          selectedModel.id !== modelState.currentModel.id ||
          selectedThinking !== modelState.currentThinkingOptionId
        ) {
          modelState.currentModel = selectedModel;
          if (selectedThinking) modelState.currentThinkingOptionId = selectedThinking;
          else delete modelState.currentThinkingOptionId;
        }
      }
      const savedModel =
        input.kind === "resume" && !sessionModelState && input.model
          ? modelState.catalog.models.find(({ ref }) => ref.id === input.model?.id)
          : undefined;
      if (savedModel) {
        modelState.currentModel = savedModel.ref;
        const thinking = modelState.currentThinkingOptionId;
        if (thinking && !savedModel.supportedThinkingOptionIds?.includes(thinking)) {
          delete modelState.currentThinkingOptionId;
        }
      }
      const contextWindow = modelState.defaultContextWindowTokensByModel.get(
        modelState.currentModel.id,
      );
      if (
        savedModel ||
        modelState.currentModel.id !== nativeModelId ||
        modelState.currentThinkingOptionId !== nativeThinkingOptionId ||
        (contextWindow !== undefined &&
          modelState.contextWindowTokensByModel.get(modelState.currentModel.id) !== contextWindow)
      ) {
        await transport.setModel(
          modelState.currentModel.id,
          modelState.currentThinkingOptionId,
          contextWindow,
        );
        if (contextWindow !== undefined) {
          modelState.contextWindowTokensByModel = new Map([
            ...modelState.contextWindowTokensByModel,
            [modelState.currentModel.id, contextWindow],
          ]);
        }
      }
      await transport.setPermissionMode(initialPermissionModeId);
      const history = await transport.getHistory();
      let initialUsage =
        input.kind === "resume" || input.kind === "fork" || input.kind === "rollbackLastTurn"
          ? combineUsage(sessionUsageFromHistory(history), usageFromSignals(opened.signals))
          : null;
      if (contextWindow !== undefined && initialUsage?.contextUsedTokens !== undefined) {
        initialUsage = combineUsage(initialUsage, { contextWindowTokens: contextWindow });
      }
      const environment = input.environment ?? this.#environment;
      const sessionDirectory = grokNativeSessionDirectory(
        environment ? { cwd, environment } : { cwd },
        opened.sessionId,
      );
      const openedSession = new GrokHarnessSession(
        cwd,
        transport,
        opened,
        modelState,
        () => this.#sessions.delete(openedSession),
        {
          closeTimeoutMs: this.#closeTimeoutMs,
          history,
          initialUsage,
          initialPermissionModeId,
          ...(input.kind === "resume" && input.knownTurnRefs
            ? { knownTurnRefs: input.knownTurnRefs }
            : {}),
          randomUUID: this.#dependencies.randomUUID,
          refreshCredits: () => this.#refreshTurnCredits(),
          sessionDirectory,
          toolOutputLimit: this.#toolOutputLimit,
        },
      );
      session = openedSession;
      this.#sessions.add(openedSession);
      this.#scheduleCreditsRefresh();
      return { ok: true, value: openedSession };
    } catch (error) {
      await transport.close().catch(() => undefined);
      return { ok: false, error: normalizeError(error, "unavailable") };
    }
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#accountAbort.abort();
      clearInterval(this.#loginCheck);
      this.#unifiedQuota = {};
      this.#creditsRefresh = null;
      this.#creditsGeneration++;
      this.#inspectionCache.clear();
      this.#inspectionGeneration++;
      this.#closePromise = Promise.all([
        Promise.resolve(this.auth.dispose?.()),
        this.sessionImport.close(),
        ...[...this.#sessions].map((session) => session.close()),
      ]).then(() => undefined);
    }
    return this.#closePromise;
  }

  #createTransport(
    cwd: string,
    onFault: (error: GrokTransportError) => void,
    environment?: NodeJS.ProcessEnv,
  ): GrokAcpTransportLike {
    return this.#dependencies.createTransport({
      cwd,
      onFault,
      ...(environment ? { environment } : {}),
    });
  }
}
