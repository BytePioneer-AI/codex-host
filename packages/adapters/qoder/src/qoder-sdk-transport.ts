import { randomUUID } from "node:crypto";
import type {
  HarnessError,
  HarnessOutput,
  HarnessResult,
  HarnessSession,
  HarnessSessionCapabilities,
  HarnessSessionState,
  HostApprovalAction,
  HostApprovalInteraction,
  HostCommand,
  HostContextCompactionItem,
  HostEvent,
  HostItemOutcome,
  HostQuestion,
  HostQuestionInteraction,
  HostThreadSnapshot,
  HostUsage,
  InteractionRespondAccepted,
  InteractionRespondCommand,
  ModelSelectCommand,
  ModelSelectCompleted,
  PermissionModeSelectCommand,
  PermissionModeSelectCompleted,
  ThinkingSelectCommand,
  ThinkingSelectCompleted,
  HarnessCommandAccepted,
  HarnessCommandCapability,
  HarnessCommandInvocation,
  TurnCancelAccepted,
  TurnCancelCommand,
  TurnStartAccepted,
  TurnStartCommand,
  TurnSteerAccepted,
  TurnSteerCommand,
} from "@codexhost/harness-adapter";
import {
  unsupportedSteer,
  HarnessOutputChannel,
  validateHostApprovalResponse,
  validateHostQuestionResponse,
} from "@codexhost/harness-adapter";
import {
  QODER_FALLBACK_COMMAND_CATALOG,
  isQoderCompactionCommand,
  mapQoderSlashCommands,
  parseQoderCommandInvocation,
} from "./qoder-slash-commands.js";
import {
  catalogModelForRef,
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessCommandCatalog,
  type HarnessId,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
  type JsonValue,
  type NativeCheckpointRef,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

import { QODER_RUNTIMES, qoderAuthForEnvironment, type QoderVariant } from "./qoder-runtime.js";

import { mapQoderException, mapQoderResultError } from "./qoder-errors.js";
import { qoderEnvironment } from "./qoder-command.js";
import { mapQoderSnapshot } from "./qoder-history.js";
import {
  qoderModelValue,
  qoderModelRef,
  QODER_DEFAULT_MODEL_REF,
  qoderAvailableThinkingOptions,
} from "./qoder-models.js";
import {
  isQoderPlanModeId,
  mapToQoderPermissionModeExcludingPlan,
} from "./qoder-permission-modes.js";
import type {
  CanUseToolContext,
  GetSessionMessagesOptions,
  PermissionResult,
  QoderContextUsage,
  QoderOptions,
  QoderQuery,
  QoderQueryFactory,
  QoderSlashCommand,
  SDKAssistantMessage,
  SDKCommandsChangedMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKSystemMessage,
  SDKUserMessage,
  SessionMessage,
} from "./qoder-sdk-types.js";
import {
  buildQoderUsageRequest,
  parseQoderConfiguredContextWindows,
  QoderUsageTracker,
} from "./qoder-usage.js";

export class PushableInput<T> implements AsyncIterable<T> {
  #queue: T[] = [];
  #waiters: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;

  push(value: T): void {
    if (this.#closed) throw new Error("Input queue is closed");
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ done: false, value });
    } else {
      this.#queue.push(value);
    }
  }

  end(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.#queue.shift();
        if (value !== undefined) return Promise.resolve({ done: false, value });
        if (this.#closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise<IteratorResult<T>>((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

interface ActiveStreamRequest {
  requestId: string;
  model?: string;
  startedAtMs: number;
  firstOutputAtMs?: number;
}

interface ActiveTurnState {
  turnId: HostTurnId;
  userMessageUuid: string;
  startedToolIds: Set<string>;
  projectedTextSnapshots: Set<string>;
  lastAssistantMessageUuid?: string | undefined;
  activeStreamingMessageItemId?: HostItemId | undefined;
  accumulatedStreamingText: string;
  activeStreamingReasoningItemId?: HostItemId | undefined;
  accumulatedStreamingReasoning: string;
  activeRequest?: ActiveStreamRequest | undefined;
  cancellationRequested?: boolean;
  isCompaction?: boolean | undefined;
  compactionItemId?: HostItemId | undefined;
}

interface ActiveTool {
  itemId: HostItemId;
  toolName: string;
  arguments: JsonValue;
  startedAtMs: number;
}

interface PendingInteraction {
  id: HostInteractionId;
  interaction: HostApprovalInteraction | HostQuestionInteraction;
  resolve: (result: PermissionResult) => void;
  questionPrompts?: string[];
  rawInput?: unknown;
  toolUseID?: string;
}

export interface QoderSessionOptions {
  variant?: QoderVariant;
  sessionId: string;
  cwd: string;
  environment?: Record<string, string | undefined>;
  model?: HarnessModelRef;
  permissionModeId?: HarnessPermissionModeId;
  thinkingOptionId?: HarnessThinkingOptionId;
  catalog?: HarnessModelCatalog;
  catalogContextWindows?: Readonly<Record<string, number>>;
  resume?: string;
  queryFactory: QoderQueryFactory;
  getSessionMessages?: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
  pathToQoderCLIExecutable?: string;
  /** Daemon that owns env, auth and the CLI path for this Session's launch config. */
  daemon?: NonNullable<QoderOptions["daemon"]>;
  onClosed?: () => void;
}

/** Upper bound on how long a usage refresh waits for `get_settings`. */
const QODER_SETTINGS_WAIT_MS = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface QoderNativeConfiguration {
  model: string;
  effort: string | undefined;
}

async function readQoderNativeConfiguration(query: QoderQuery): Promise<QoderNativeConfiguration> {
  if (typeof query.request !== "function") {
    throw new Error("Qoder native model readback is unsupported");
  }
  const settings = await query.request({ type: "get_settings" });
  let model: string | undefined;
  if (
    isRecord(settings) &&
    isRecord(settings.effective) &&
    isRecord(settings.effective.model) &&
    typeof settings.effective.model.name === "string" &&
    settings.effective.model.name.length > 0
  ) {
    model = settings.effective.model.name;
  } else if (typeof query.getContextUsage === "function") {
    try {
      const usage = await query.getContextUsage();
      if (isRecord(usage) && typeof usage.model === "string" && usage.model.length > 0) {
        model = usage.model;
      }
    } catch {
      // A settings response is authoritative; usage data is only a fallback.
    }
  }
  if (!model) {
    throw new Error("Qoder did not provide the current model in its native readback");
  }
  if (!isRecord(settings) || !isRecord(settings.applied)) {
    throw new Error("Qoder did not provide applied thinking settings in its native readback");
  }
  const effort = settings.applied.effort;
  if (
    effort !== null &&
    effort !== undefined &&
    (typeof effort !== "string" || effort.length === 0)
  ) {
    throw new Error("Qoder returned an invalid applied thinking setting");
  }
  return { model, effort: effort ?? undefined };
}

function qoderNativeModelMatches(requested: string, confirmed: string): boolean {
  const normalize = (model: string): string =>
    /^qoder\/[^/\s]+$/u.test(model) ? model.slice("qoder/".length) : model;
  const normalizedRequested = normalize(requested);
  const normalizedConfirmed = normalize(confirmed);
  return (
    normalizedRequested === normalizedConfirmed ||
    (normalizedRequested === "qmodel_latest" && normalizedConfirmed === "qmodel_latest_preview")
  );
}

function qoderNativeEffortMatches(
  requested: string | undefined,
  confirmed: string | undefined,
): boolean {
  return (
    requested === confirmed ||
    (requested === "off" && confirmed === "none") ||
    (requested === "none" && confirmed === "off")
  );
}

function unconfirmedConfigurationError(setting: string, error: unknown): HarnessError {
  const mapped = mapQoderException(error);
  return {
    ...mapped,
    message: `Qoder did not confirm the requested ${setting}; native state may have changed. ${mapped.message}`,
    retryable: true,
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isUsableUsageInfoResponse(info: unknown): boolean {
  if (!info || typeof info !== "object" || Array.isArray(info)) return false;
  const raw = info as Record<string, unknown>;
  if (raw.session && typeof raw.session === "object" && !Array.isArray(raw.session)) return true;
  if (raw.usage && typeof raw.usage === "object" && !Array.isArray(raw.usage)) return true;
  if (raw.userQuota && typeof raw.userQuota === "object" && !Array.isArray(raw.userQuota)) {
    return true;
  }
  return (
    typeof raw.totalUsagePercentage === "number" ||
    typeof raw.total_credits === "number" ||
    typeof raw.totalCredits === "number"
  );
}

export class QoderSession implements HarnessSession {
  readonly harnessId: HarnessId;
  readonly capabilities: HarnessSessionCapabilities;
  readonly commands: HarnessCommandCapability;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null = null;
  readonly outputs: AsyncIterable<HarnessOutput>;

  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #pushableInput = new PushableInput<SDKUserMessage>();
  readonly #usageTracker: QoderUsageTracker;
  readonly #pendingInteractions = new Map<string, PendingInteraction>();
  readonly #activeTools = new Map<string, ActiveTool>();
  readonly #emittedUsageRequestIds = new Set<string>();
  readonly #query: QoderQuery;
  readonly #sessionId: string;
  readonly #cwd: string;
  readonly #catalog: HarnessModelCatalog | undefined;
  readonly #getSessionMessages: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
  readonly #onClosed: (() => void) | undefined;

  #commandCatalog: HarnessCommandCatalog = QODER_FALLBACK_COMMAND_CATALOG;
  #state: HarnessSessionState;
  #preferredThinkingOptionId: HarnessThinkingOptionId | undefined;
  #activeTurn: ActiveTurnState | null = null;
  #configurationSelectionInProgress: Promise<void> | undefined;
  readonly #waitingTurns = new Map<string, { cancelled: boolean; wake: () => void }>();
  #closed = false;
  #consumerLoopDone: Promise<void>;
  #configuredContextWindows: Promise<void> | undefined;
  /** Set when a usage refresh stopped waiting for `get_settings`. */
  #usageRefreshedWithoutSettings = false;
  #usageModelRevision = 0;

  constructor(options: QoderSessionOptions) {
    const variant = options.variant ?? "global";
    const runtime = QODER_RUNTIMES[variant];
    this.harnessId = harnessIdSchema.parse(runtime.harnessId);
    this.outputs = this.#channel.outputs;
    this.commands = {
      list: async () => ({ ok: true, value: this.#commandCatalog }),
      execute: (command) => this.#executeHarnessCommand(command),
    };
    this.#sessionId = options.sessionId;
    this.#cwd = options.cwd;
    this.#catalog = options.catalog;
    this.#getSessionMessages =
      options.getSessionMessages ??
      (async (...args) => (await runtime.loadSdk()).getSessionMessages(...args));
    this.#onClosed = options.onClosed;

    const nativeRef: NativeSessionRef = nativeSessionRefSchema.parse({
      harnessId: this.harnessId,
      nativeSessionId: options.sessionId,
      formatVersion: 1,
    });

    // Without an explicit Model the CLI runs its native default, which the catalog reports.
    const effectiveModel =
      options.model ?? options.catalog?.defaultModel ?? QODER_DEFAULT_MODEL_REF;
    const availableThinkingOptions = qoderAvailableThinkingOptions(options.catalog, effectiveModel);
    this.#preferredThinkingOptionId =
      !availableThinkingOptions ||
      availableThinkingOptions.some(({ id }) => id === options.thinkingOptionId)
        ? options.thinkingOptionId
        : undefined;
    const effectiveThinkingOptionId =
      this.#preferredThinkingOptionId ??
      catalogModelForRef(options.catalog, effectiveModel)?.supportedThinkingOptionIds?.[0];

    this.#state = {
      nativeRef,
      effectiveModel,
      ...(options.permissionModeId ? { effectivePermissionModeId: options.permissionModeId } : {}),
      ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
      ...(availableThinkingOptions && availableThinkingOptions.length > 0
        ? { availableThinkingOptions }
        : {}),
    };
    this.initialState = { ...this.#state };

    const nativeModel = options.model ? qoderModelValue(options.model) : undefined;
    this.#usageTracker = new QoderUsageTracker({
      ...(nativeModel ? { modelId: nativeModel } : {}),
      ...(options.catalogContextWindows ? { catalogWindows: options.catalogContextWindows } : {}),
    });
    const planMode = isQoderPlanModeId(options.permissionModeId);
    const permissionMode = mapToQoderPermissionModeExcludingPlan(options.permissionModeId);

    const environment = qoderEnvironment(options.environment, variant);
    const auth = qoderAuthForEnvironment(variant, environment);

    const extraArgs: Record<string, string | null> = {};
    if (effectiveThinkingOptionId) {
      extraArgs["reasoning-effort"] = effectiveThinkingOptionId;
    }

    const qoderOptions: QoderOptions = {
      cwd: options.cwd,
      ...(options.resume ? {} : { sessionId: options.sessionId }),
      // SDK 1.0.58 rejects launch options on a daemon-bound Query; the daemon owns them.
      ...(options.daemon
        ? { daemon: options.daemon }
        : {
            ...(options.pathToQoderCLIExecutable
              ? { pathToQoderCLIExecutable: options.pathToQoderCLIExecutable }
              : {}),
            env: environment,
            auth,
          }),
      ...(nativeModel ? { model: nativeModel } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(planMode ? { planMode: true } : {}),
      ...(permissionMode === "bypassPermissions" || permissionMode === "yolo"
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      includePartialMessages: true,
      canUseTool: this.#handleCanUseTool.bind(this),
    };

    this.#query = options.queryFactory({
      prompt: this.#pushableInput,
      options: qoderOptions,
    });
    this.capabilities = {
      configuration: {
        selectModel: typeof this.#query.request === "function",
        selectThinkingOption: options.catalog
          ? options.catalog.thinkingOptions.length > 0 && typeof this.#query.request === "function"
          : Boolean(effectiveThinkingOptionId || options.thinkingOptionId) &&
            typeof this.#query.request === "function",
        selectPermissionMode: true,
        permissionModeScope: "live",
      },
      history: {
        fork: true,
        forkAcrossCwd: false,
        rollbackLastTurn: true,
      },
    };

    void this.#initSupportedCommands();
    this.#consumerLoopDone = this.#consumeMessages();
    void this.#loadConfiguredContextWindows();
    void this.refreshUsage();
  }

  async #initSupportedCommands(): Promise<void> {
    if (typeof this.#query.supportedCommands === "function") {
      try {
        const commands = await this.#query.supportedCommands();
        if (Array.isArray(commands) && commands.length > 0 && !this.#closed) {
          this.#commandCatalog = mapQoderSlashCommands(commands);
        }
      } catch {
        // Keep fallback or existing catalog on error
      }
    }
  }

  #emitEvent(event: HostEvent): void {
    this.#channel.emit({ kind: "event", event });
  }

  #invalidateModelSelection(): void {
    const nextState = { ...this.#state };
    delete nextState.effectiveModel;
    delete nextState.effectiveThinkingOptionId;
    delete nextState.availableThinkingOptions;
    this.#state = nextState;
    this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
  }

  #nativeModelRef(model: string): HarnessModelRef {
    return (
      this.#catalog?.models.find((entry) => qoderNativeModelMatches(entry.ref.id, model))?.ref ??
      qoderModelRef(model)
    );
  }

  #applyNativeConfiguration(configuration: QoderNativeConfiguration): void {
    const model = this.#nativeModelRef(configuration.model);
    const available = this.#catalog
      ? qoderAvailableThinkingOptions(this.#catalog, model)
      : this.#state.effectiveModel &&
          qoderNativeModelMatches(this.#state.effectiveModel.id, configuration.model)
        ? this.#state.availableThinkingOptions
        : undefined;
    const effort =
      available?.find(({ id }) => qoderNativeEffortMatches(id, configuration.effort))?.id ??
      (configuration.effort
        ? harnessThinkingOptionIdSchema.parse(configuration.effort)
        : undefined);
    this.#state = { ...this.#state, effectiveModel: model };
    if (effort) {
      this.#state.effectiveThinkingOptionId = effort;
    } else {
      delete this.#state.effectiveThinkingOptionId;
    }
    if (available?.length) {
      this.#state.availableThinkingOptions = available;
    } else {
      delete this.#state.availableThinkingOptions;
    }
    this.#usageModelRevision += 1;
    this.#usageTracker.setModel(configuration.model);
    this.#emitEvent({ type: "session.usage.changed", usage: this.#usageTracker.snapshot() });
    this.#emitEvent({ type: "session.state.changed", state: { ...this.#state } });
  }

  async #restoreNativeConfiguration(previous: QoderNativeConfiguration): Promise<boolean> {
    if (typeof this.#query.request !== "function") {
      return false;
    }
    try {
      await this.#query.request({
        type: "set_model",
        model: previous.model,
        ...(previous.effort ? { reasoningEffort: previous.effort } : {}),
      });
      const restored = await readQoderNativeConfiguration(this.#query);
      if (this.#closed) {
        return false;
      }
      if (
        !qoderNativeModelMatches(previous.model, restored.model) ||
        !qoderNativeEffortMatches(previous.effort, restored.effort)
      ) {
        return false;
      }
      this.#applyNativeConfiguration(restored);
      return true;
    } catch {
      return false;
    }
  }

  async #recoverConfiguration(
    previous: QoderNativeConfiguration,
    setting: string,
    cause: unknown,
  ): Promise<HarnessError> {
    const error = unconfirmedConfigurationError(setting, cause);
    if (this.#closed) {
      return { code: "invalidState", message: "Session is closed", retryable: false };
    }
    if (await this.#restoreNativeConfiguration(previous)) {
      return {
        ...error,
        message: `Qoder did not confirm the requested ${setting}; previous native settings were restored. ${mapQoderException(cause).message}`,
      };
    }
    if (this.#closed) {
      return { code: "invalidState", message: "Session is closed", retryable: false };
    }
    this.#invalidateModelSelection();
    await this.#close(error);
    return error;
  }

  #emitInteraction(interaction: HostApprovalInteraction | HostQuestionInteraction): void {
    this.#channel.emit({ kind: "interaction", interaction });
  }

  #createNativeTurnRef(nativeTurnKey: string): NativeTurnRef {
    return nativeTurnRefSchema.parse({
      harnessId: this.harnessId,
      nativeSessionId: this.#state.nativeRef?.nativeSessionId ?? this.#sessionId,
      nativeTurnKey,
      formatVersion: 1,
    });
  }

  async #consumeMessages(): Promise<void> {
    try {
      for await (const message of this.#query) {
        if (this.#closed) break;
        await this.#dispatchMessage(message);
      }
      await this.#close({
        code: "processExited",
        message: "Qoder message stream ended unexpectedly",
        retryable: true,
      });
    } catch (error) {
      await this.#close(mapQoderException(error));
    }
  }

  async #dispatchMessage(message: SDKMessage): Promise<void> {
    if (
      (message.type === "assistant" ||
        message.type === "stream_event" ||
        message.type === "user") &&
      message.parent_tool_use_id !== null &&
      message.parent_tool_use_id !== undefined
    )
      return;
    switch (message.type) {
      case "system":
        this.#handleSystemMessage(message as SDKSystemMessage);
        break;
      case "assistant":
        this.#handleAssistantMessage(message as SDKAssistantMessage);
        break;
      case "stream_event":
        this.#handleStreamEvent(message as SDKPartialAssistantMessage);
        break;
      case "user":
        this.#handleUserMessage(message as SDKUserMessage);
        break;
      case "result":
        this.#handleResultMessage(message as SDKResultMessage);
        break;
      default:
        // Diagnostic or progress events (model_queue_status, status, hook_*, task_*, files_persisted, mirror_error, etc.)
        // Never terminate the turn.
        break;
    }
  }

  #handleSystemMessage(message: SDKSystemMessage | SDKCommandsChangedMessage): void {
    const subtype = (message as { subtype?: string }).subtype;
    if (subtype === "init") {
      if (message.session_id) {
        this.#state = {
          ...this.#state,
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: this.harnessId,
            nativeSessionId: message.session_id,
            formatVersion: 1,
          }),
        };
        this.#emitEvent({
          type: "session.state.changed",
          state: { ...this.#state },
        });
      }
      const rawCommands = (message as { commands?: unknown }).commands;
      if (Array.isArray(rawCommands) && rawCommands.length > 0) {
        try {
          this.#commandCatalog = mapQoderSlashCommands(rawCommands as QoderSlashCommand[]);
        } catch {
          // Ignore invalid commands snapshot to avoid breaking session loop
        }
      }
    } else if (subtype === "commands_changed") {
      const rawCommands = (message as { commands?: unknown }).commands;
      if (Array.isArray(rawCommands)) {
        try {
          this.#commandCatalog = mapQoderSlashCommands(rawCommands as QoderSlashCommand[]);
        } catch {
          // Ignore invalid commands snapshot to avoid breaking session loop
        }
      }
    } else if (subtype === "compact_boundary") {
      if (this.#activeTurn && !this.#activeTurn.isCompaction) {
        const autoCompactionItemId = hostItemIdSchema.parse(`compact-${randomUUID()}`);
        const compactionItem: HostContextCompactionItem = {
          type: "contextCompaction",
          itemId: autoCompactionItemId,
        };
        this.#emitEvent({
          type: "item.started",
          turnId: this.#activeTurn.turnId,
          item: compactionItem,
        });
        this.#emitEvent({
          type: "item.completed",
          turnId: this.#activeTurn.turnId,
          snapshot: {
            item: compactionItem,
            outcome: { status: "succeeded" },
          },
        });
      }
    }
  }

  #emitUsageRequestIfNew(input: {
    turnId: HostTurnId;
    requestId: string;
    model?: string;
    rawUsage: Record<string, unknown>;
    requestStartedAtMs?: number;
    firstOutputAtMs?: number;
    completedAtMs?: number;
  }): void {
    if (this.#emittedUsageRequestIds.has(input.requestId)) return;
    const hasOutputTiming =
      input.firstOutputAtMs !== undefined &&
      input.completedAtMs !== undefined &&
      Number.isSafeInteger(input.firstOutputAtMs) &&
      Number.isSafeInteger(input.completedAtMs) &&
      input.firstOutputAtMs >= 0 &&
      input.completedAtMs >= input.firstOutputAtMs;
    const request = buildQoderUsageRequest({
      requestId: input.requestId,
      ...(input.model ? { model: input.model } : {}),
      rawUsage: input.rawUsage,
      ...(hasOutputTiming
        ? { startedAtMs: input.firstOutputAtMs, completedAtMs: input.completedAtMs }
        : {}),
    });
    if (!request) return;
    this.#emittedUsageRequestIds.add(input.requestId);
    this.#emitEvent({ type: "usage.request", request });
    if (
      input.requestStartedAtMs !== undefined &&
      input.firstOutputAtMs !== undefined &&
      Number.isSafeInteger(input.requestStartedAtMs) &&
      Number.isSafeInteger(input.firstOutputAtMs) &&
      input.firstOutputAtMs >= input.requestStartedAtMs
    ) {
      this.#emitEvent({
        type: "usage.request.timing",
        turnId: input.turnId,
        timing: {
          requestId: input.requestId,
          requestStartedAtMs: input.requestStartedAtMs,
          timeToFirstOutputMs: input.firstOutputAtMs - input.requestStartedAtMs,
        },
      });
    }
  }

  #handleStreamEvent(event: SDKPartialAssistantMessage): void {
    if (!this.#activeTurn) return;
    if (this.#activeTurn.isCompaction) return;

    const rawEvent = (event as Record<string, unknown>).event as
      Record<string, unknown> | undefined;

    if (rawEvent?.type === "message_start") {
      const rawMessage =
        rawEvent.message && typeof rawEvent.message === "object"
          ? (rawEvent.message as Record<string, unknown>)
          : undefined;
      const msgUsage =
        rawMessage?.usage && typeof rawMessage.usage === "object"
          ? (rawMessage.usage as Record<string, unknown>)
          : undefined;
      const requestId =
        nonEmptyString(msgUsage?.request_id) ??
        nonEmptyString(rawMessage?.id) ??
        `qoder-req-${randomUUID()}`;
      const model = nonEmptyString(rawMessage?.model);
      this.#activeTurn.activeRequest = {
        requestId,
        ...(model ? { model } : {}),
        startedAtMs: Date.now(),
      };
      return;
    }

    if (rawEvent?.type === "message_delta") {
      const rawUsage =
        rawEvent.usage && typeof rawEvent.usage === "object"
          ? (rawEvent.usage as Record<string, unknown>)
          : undefined;
      if (rawUsage) {
        const completedAtMs = Date.now();
        const activeReq = this.#activeTurn.activeRequest;
        const requestId =
          nonEmptyString(rawUsage.request_id) ??
          activeReq?.requestId ??
          `qoder-req-${randomUUID()}`;
        this.#usageTracker.observeStreamUsage(rawUsage, requestId);
        const usage = this.#usageTracker.snapshot();
        if (usage) {
          this.#emitEvent({
            type: "session.usage.changed",
            usage,
            observedForTurnId: this.#activeTurn.turnId,
          });
        }
        this.#emitUsageRequestIfNew({
          turnId: this.#activeTurn.turnId,
          requestId,
          ...(activeReq?.model ? { model: activeReq.model } : {}),
          rawUsage,
          ...(activeReq?.startedAtMs !== undefined
            ? { requestStartedAtMs: activeReq.startedAtMs }
            : {}),
          ...(activeReq?.firstOutputAtMs !== undefined
            ? { firstOutputAtMs: activeReq.firstOutputAtMs }
            : {}),
          completedAtMs,
        });
      }
      return;
    }

    const rawDelta = (rawEvent?.delta ?? (event as Record<string, unknown>).delta) as
      Record<string, unknown> | undefined;

    let thinkingDelta: string | undefined;
    if (typeof rawDelta?.thinking === "string") {
      thinkingDelta = rawDelta.thinking;
    } else if (typeof (event as Record<string, unknown>).thinking_delta === "string") {
      thinkingDelta = (event as Record<string, unknown>).thinking_delta as string;
    } else if (rawDelta?.type === "thinking_delta" && typeof rawDelta.thinking === "string") {
      thinkingDelta = rawDelta.thinking as string;
    }

    if (thinkingDelta && thinkingDelta.length > 0) {
      if (
        this.#activeTurn.activeRequest &&
        this.#activeTurn.activeRequest.firstOutputAtMs === undefined
      ) {
        this.#activeTurn.activeRequest.firstOutputAtMs = Date.now();
      }
      let itemId = this.#activeTurn.activeStreamingReasoningItemId;
      if (!itemId) {
        itemId = hostItemIdSchema.parse(`reasoning-${randomUUID()}`);
        this.#activeTurn.activeStreamingReasoningItemId = itemId;
        this.#activeTurn.accumulatedStreamingReasoning = "";
        this.#emitEvent({
          type: "item.started",
          turnId: this.#activeTurn.turnId,
          item: {
            type: "reasoning",
            itemId,
            text: "",
          },
        });
      }

      this.#activeTurn.accumulatedStreamingReasoning += thinkingDelta;
      this.#emitEvent({
        type: "item.updated",
        turnId: this.#activeTurn.turnId,
        itemId,
        update: {
          type: "text.append",
          text: thinkingDelta,
        },
      });
      return;
    }

    let textDelta: string | undefined;
    if (typeof rawDelta?.text === "string") {
      textDelta = rawDelta.text;
    } else if (typeof (event as Record<string, unknown>).text_delta === "string") {
      textDelta = (event as Record<string, unknown>).text_delta as string;
    } else if (rawDelta?.type === "text_delta" && typeof rawDelta.text === "string") {
      textDelta = rawDelta.text as string;
    }

    if (textDelta && textDelta.length > 0) {
      if (
        this.#activeTurn.activeRequest &&
        this.#activeTurn.activeRequest.firstOutputAtMs === undefined
      ) {
        this.#activeTurn.activeRequest.firstOutputAtMs = Date.now();
      }
      let itemId = this.#activeTurn.activeStreamingMessageItemId;
      if (!itemId) {
        itemId = hostItemIdSchema.parse(`item-${randomUUID()}`);
        this.#activeTurn.activeStreamingMessageItemId = itemId;
        this.#activeTurn.accumulatedStreamingText = "";
        this.#emitEvent({
          type: "item.started",
          turnId: this.#activeTurn.turnId,
          item: {
            type: "agentMessage",
            itemId,
            text: "",
            phase: "commentary",
          },
        });
      }

      this.#activeTurn.accumulatedStreamingText += textDelta;
      this.#emitEvent({
        type: "item.updated",
        turnId: this.#activeTurn.turnId,
        itemId,
        update: {
          type: "text.append",
          text: textDelta,
        },
      });
    }
  }

  #handleAssistantMessage(message: SDKAssistantMessage): void {
    if (!this.#activeTurn) return;

    if (message.uuid) {
      this.#activeTurn.lastAssistantMessageUuid = message.uuid;
    }

    this.#usageTracker.observeAssistant(message);
    const usage = this.#usageTracker.snapshot();
    if (usage) {
      this.#emitEvent({
        type: "session.usage.changed",
        usage,
        observedForTurnId: this.#activeTurn.turnId,
      });
    }

    const rawAssistantUsage = message.message?.usage as Record<string, unknown> | undefined;
    if (rawAssistantUsage && typeof rawAssistantUsage === "object") {
      const assistantRequestId =
        nonEmptyString(rawAssistantUsage.request_id) ??
        nonEmptyString(message.message?.id) ??
        nonEmptyString(message.uuid);
      if (assistantRequestId) {
        const activeReq =
          this.#activeTurn.activeRequest?.requestId === assistantRequestId
            ? this.#activeTurn.activeRequest
            : undefined;
        const assistantModel =
          nonEmptyString((message.message as Record<string, unknown> | undefined)?.model) ??
          activeReq?.model;
        this.#emitUsageRequestIfNew({
          turnId: this.#activeTurn.turnId,
          requestId: assistantRequestId,
          ...(assistantModel ? { model: assistantModel } : {}),
          rawUsage: rawAssistantUsage,
          ...(activeReq?.startedAtMs !== undefined
            ? { requestStartedAtMs: activeReq.startedAtMs }
            : {}),
          ...(activeReq?.firstOutputAtMs !== undefined
            ? { firstOutputAtMs: activeReq.firstOutputAtMs }
            : {}),
          ...(activeReq ? { completedAtMs: Date.now() } : {}),
        });
      }
    }

    if (this.#activeTurn.isCompaction) return;

    const content = message.message?.content;
    if (!Array.isArray(content)) return;

    const hasToolUseInMessage = content.some(
      (block) =>
        typeof block === "object" &&
        block !== null &&
        (block as Record<string, unknown>).type === "tool_use",
    );

    for (const [index, block] of content.entries()) {
      if (message.uuid && typeof block === "object" && block !== null) {
        const raw = block as Record<string, unknown>;
        const text =
          raw.type === "text" ? raw.text : raw.type === "thinking" ? raw.thinking : undefined;
        if (typeof text === "string") {
          const key = JSON.stringify([message.uuid, index, raw.type, text]);
          if (this.#activeTurn.projectedTextSnapshots.has(key)) continue;
          this.#activeTurn.projectedTextSnapshots.add(key);
        }
      }
      this.#projectAssistantBlock(block, hasToolUseInMessage);
    }
  }

  #projectAssistantBlock(block: unknown, hasToolUseInMessage = false): void {
    if (!this.#activeTurn || typeof block !== "object" || block === null) return;
    const turnId = this.#activeTurn.turnId;
    const rawBlock = block as Record<string, unknown>;

    if (rawBlock.type === "text" && typeof rawBlock.text === "string") {
      const activeStreamingId = this.#activeTurn.activeStreamingMessageItemId;
      const accumulated = this.#activeTurn.accumulatedStreamingText;
      const phase: "commentary" | "final_answer" = hasToolUseInMessage
        ? "commentary"
        : "final_answer";

      if (activeStreamingId && rawBlock.text.startsWith(accumulated)) {
        const remaining = rawBlock.text.slice(accumulated.length);
        if (remaining.length > 0) {
          this.#emitEvent({
            type: "item.updated",
            turnId,
            itemId: activeStreamingId,
            update: {
              type: "text.append",
              text: remaining,
            },
          });
        }
        this.#emitEvent({
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "agentMessage",
              itemId: activeStreamingId,
              text: rawBlock.text,
              phase,
            },
            outcome: { status: "succeeded" },
          },
        });
        this.#activeTurn.activeStreamingMessageItemId = undefined;
        this.#activeTurn.accumulatedStreamingText = "";
      } else {
        const itemId = hostItemIdSchema.parse(`item-${randomUUID()}`);
        this.#emitEvent({
          type: "item.started",
          turnId,
          item: {
            type: "agentMessage",
            itemId,
            text: rawBlock.text,
            phase,
          },
        });
        this.#emitEvent({
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "agentMessage",
              itemId,
              text: rawBlock.text,
              phase,
            },
            outcome: { status: "succeeded" },
          },
        });
      }
    } else if (rawBlock.type === "thinking" && typeof rawBlock.thinking === "string") {
      const activeStreamingId = this.#activeTurn.activeStreamingReasoningItemId;
      const accumulated = this.#activeTurn.accumulatedStreamingReasoning;

      if (activeStreamingId && rawBlock.thinking.startsWith(accumulated)) {
        const remaining = rawBlock.thinking.slice(accumulated.length);
        if (remaining.length > 0) {
          this.#emitEvent({
            type: "item.updated",
            turnId,
            itemId: activeStreamingId,
            update: {
              type: "text.append",
              text: remaining,
            },
          });
        }
        this.#emitEvent({
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "reasoning",
              itemId: activeStreamingId,
              text: rawBlock.thinking,
            },
            outcome: { status: "succeeded" },
          },
        });
        this.#activeTurn.activeStreamingReasoningItemId = undefined;
        this.#activeTurn.accumulatedStreamingReasoning = "";
      } else {
        const itemId = hostItemIdSchema.parse(`reasoning-${randomUUID()}`);
        this.#emitEvent({
          type: "item.started",
          turnId,
          item: {
            type: "reasoning",
            itemId,
            text: rawBlock.thinking,
          },
        });
        this.#emitEvent({
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "reasoning",
              itemId,
              text: rawBlock.thinking,
            },
            outcome: { status: "succeeded" },
          },
        });
      }
    } else if (rawBlock.type === "tool_use") {
      if (typeof rawBlock.id === "string" && rawBlock.id.trim()) {
        if (this.#activeTurn.startedToolIds.has(rawBlock.id)) return;
        this.#activeTurn.startedToolIds.add(rawBlock.id);
      }

      if (this.#activeTurn.activeStreamingMessageItemId) {
        this.#emitEvent({
          type: "item.completed",
          turnId,
          snapshot: {
            item: {
              type: "agentMessage",
              itemId: this.#activeTurn.activeStreamingMessageItemId,
              text: this.#activeTurn.accumulatedStreamingText,
              phase: "commentary",
            },
            outcome: { status: "succeeded" },
          },
        });
        this.#activeTurn.activeStreamingMessageItemId = undefined;
        this.#activeTurn.accumulatedStreamingText = "";
      }

      const toolId = typeof rawBlock.id === "string" ? rawBlock.id : `tool-${randomUUID()}`;
      const itemId = hostItemIdSchema.parse(toolId.trim() ? toolId : `tool-${randomUUID()}`);
      const toolName = typeof rawBlock.name === "string" ? rawBlock.name : "unknown";
      const toolArgs = (rawBlock.input as JsonValue) ?? {};

      this.#activeTools.set(toolId, {
        itemId,
        toolName,
        arguments: toolArgs,
        startedAtMs: Date.now(),
      });

      this.#emitEvent({
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId,
          toolName,
          arguments: toolArgs,
        },
      });
    }
  }

  #handleUserMessage(message: SDKUserMessage): void {
    const content = message.message?.content;
    if (!Array.isArray(content)) return;

    for (const block of content) {
      if (
        typeof block === "object" &&
        block !== null &&
        (block as Record<string, unknown>).type === "tool_result"
      ) {
        const toolResult = block as {
          type: "tool_result";
          tool_use_id: string;
          content: string | unknown[];
          is_error?: boolean;
        };

        const activeTool = this.#activeTools.get(toolResult.tool_use_id);
        if (activeTool) {
          const isError = toolResult.is_error === true;
          const outputText =
            typeof toolResult.content === "string"
              ? toolResult.content
              : JSON.stringify(toolResult.content);

          const durationMs = Math.max(0, Date.now() - activeTool.startedAtMs);
          this.#emitEvent({
            type: "item.completed",
            turnId: this.#activeTurn?.turnId ?? hostTurnIdSchema.parse("turn-fallback"),
            snapshot: {
              item: {
                type: "toolExecution",
                itemId: activeTool.itemId,
                toolName: activeTool.toolName,
                arguments: activeTool.arguments,
                output: {
                  content: [{ type: "text", text: outputText }],
                },
                durationMs,
              },
              outcome: isError
                ? {
                    status: "failed",
                    error: {
                      code: "nativeFailure",
                      message: outputText || `Tool '${activeTool.toolName}' failed`,
                      retryable: false,
                    },
                  }
                : { status: "succeeded" },
            },
          });
          this.#activeTools.delete(toolResult.tool_use_id);
        }
      }
    }
  }

  #handleResultMessage(result: SDKResultMessage): void {
    if (!this.#activeTurn) {
      if (result.subtype !== "success") void this.#close(mapQoderResultError(result));
      return;
    }

    const turnId = this.#activeTurn.turnId;
    const cancelled: HostItemOutcome | undefined = this.#activeTurn.cancellationRequested
      ? { status: "cancelled", reason: "User cancelled turn" }
      : undefined;
    this.#cancelPendingInteractions(turnId, "Turn ended");
    this.#usageTracker.observeResult(result);
    const usage = this.#usageTracker.snapshot();
    if (usage) {
      this.#emitEvent({
        type: "session.usage.changed",
        usage,
        observedForTurnId: turnId,
      });
    }
    void this.refreshUsage(turnId);

    // Complete any open tools
    for (const activeTool of this.#activeTools.values()) {
      this.#emitEvent({
        type: "item.completed",
        turnId: this.#activeTurn.turnId,
        snapshot: {
          item: {
            type: "toolExecution",
            itemId: activeTool.itemId,
            toolName: activeTool.toolName,
            arguments: activeTool.arguments,
            durationMs: Math.max(0, Date.now() - activeTool.startedAtMs),
          },
          outcome:
            cancelled ??
            (result.subtype === "success"
              ? { status: "succeeded" }
              : {
                  status: "failed",
                  error: {
                    code: "nativeFailure",
                    message: "Tool incomplete on result",
                    retryable: false,
                  },
                }),
        },
      });
    }
    this.#activeTools.clear();

    // Close any active streaming text message item
    if (this.#activeTurn.activeStreamingMessageItemId) {
      this.#emitEvent({
        type: "item.completed",
        turnId: this.#activeTurn.turnId,
        snapshot: {
          item: {
            type: "agentMessage",
            itemId: this.#activeTurn.activeStreamingMessageItemId,
            text: this.#activeTurn.accumulatedStreamingText,
            phase: !cancelled && result.subtype === "success" ? "final_answer" : "commentary",
          },
          outcome: cancelled ?? { status: "succeeded" },
        },
      });
      this.#activeTurn.activeStreamingMessageItemId = undefined;
      this.#activeTurn.accumulatedStreamingText = "";
    }

    // Close any active streaming reasoning item
    if (this.#activeTurn.activeStreamingReasoningItemId) {
      this.#emitEvent({
        type: "item.completed",
        turnId: this.#activeTurn.turnId,
        snapshot: {
          item: {
            type: "reasoning",
            itemId: this.#activeTurn.activeStreamingReasoningItemId,
            text: this.#activeTurn.accumulatedStreamingReasoning,
          },
          outcome: cancelled ?? { status: "succeeded" },
        },
      });
      this.#activeTurn.activeStreamingReasoningItemId = undefined;
      this.#activeTurn.accumulatedStreamingReasoning = "";
    }

    // Close any active compaction item
    if (this.#activeTurn.compactionItemId) {
      const outcome: HostItemOutcome =
        cancelled ??
        (result.subtype === "success"
          ? { status: "succeeded" }
          : {
              status: "failed",
              error: mapQoderResultError(result),
            });
      this.#emitEvent({
        type: "item.completed",
        turnId: this.#activeTurn.turnId,
        snapshot: {
          item: {
            type: "contextCompaction",
            itemId: this.#activeTurn.compactionItemId,
          },
          outcome,
        },
      });
      this.#activeTurn.compactionItemId = undefined;
    }

    const userMessageUuid = this.#activeTurn.userMessageUuid;
    const lastAssistantMessageUuid = this.#activeTurn.lastAssistantMessageUuid;
    this.#activeTurn = null;

    const nativeTurnRef = this.#createNativeTurnRef(userMessageUuid);
    const checkpoint: NativeCheckpointRef | undefined = lastAssistantMessageUuid
      ? nativeCheckpointRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: this.#state.nativeRef?.nativeSessionId ?? this.#sessionId,
          checkpointId: lastAssistantMessageUuid,
          formatVersion: 1,
        })
      : undefined;

    if (cancelled) {
      this.#emitEvent({ type: "turn.completed", turnId, nativeTurnRef, outcome: cancelled });
    } else if (result.subtype === "success") {
      this.#emitEvent({
        type: "turn.completed",
        turnId,
        nativeTurnRef,
        outcome: checkpoint ? { status: "succeeded", checkpoint } : { status: "succeeded" },
      });
    } else {
      const error = mapQoderResultError(result);
      this.#emitEvent({
        type: "turn.completed",
        turnId,
        nativeTurnRef,
        outcome: checkpoint ? { status: "failed", error, checkpoint } : { status: "failed", error },
      });
    }
  }

  async #handleCanUseTool(
    toolName: string,
    input: unknown,
    context: CanUseToolContext,
  ): Promise<PermissionResult> {
    if (this.#closed || !this.#activeTurn || this.#activeTurn.cancellationRequested) {
      return { behavior: "deny", message: "Session is not active", interrupt: true };
    }

    const interactionId = hostInteractionIdSchema.parse(randomUUID());
    const turnId = this.#activeTurn.turnId;

    if (toolName === "AskUserQuestion") {
      return this.#bridgeAskUserQuestion(interactionId, turnId, input, context);
    }

    return this.#bridgeToolApproval(interactionId, turnId, toolName, input, context);
  }

  async #bridgeAskUserQuestion(
    interactionId: HostInteractionId,
    turnId: HostTurnId,
    input: unknown,
    context: CanUseToolContext,
  ): Promise<PermissionResult> {
    const raw = input as Record<string, unknown> | undefined;
    const rawQuestions = Array.isArray(raw?.questions) ? raw.questions : [];

    const questionPrompts: string[] = [];
    const questions: HostQuestion[] = rawQuestions.map((qItem, idx) => {
      const qObj = (typeof qItem === "object" && qItem !== null ? qItem : {}) as Record<
        string,
        unknown
      >;
      const promptText = typeof qObj.question === "string" ? qObj.question : `Question ${idx + 1}`;
      questionPrompts.push(promptText);

      const options = Array.isArray(qObj.options)
        ? qObj.options.map((opt) => {
            if (typeof opt === "string") return { value: opt, label: opt };
            const optObj = (opt ?? {}) as Record<string, unknown>;
            const val = String(optObj.label ?? optObj.value ?? "");
            const desc = typeof optObj.description === "string" ? optObj.description : undefined;
            return {
              value: val,
              label: val,
              ...(desc ? { description: desc } : {}),
            };
          })
        : [];

      if (options.length > 0) {
        return {
          id: promptText,
          type: "choice" as const,
          prompt: promptText,
          options,
          multiple: Boolean(qObj.multiSelect),
          allowOther: false,
          optional: false,
        };
      }

      return {
        id: promptText,
        type: "text" as const,
        prompt: promptText,
        multiline: false,
        secret: false,
        optional: false,
      };
    });

    const interaction: HostQuestionInteraction = {
      type: "question",
      interactionId,
      turnId,
      title: "Question from Qoder",
      questions,
    };

    return new Promise<PermissionResult>((resolve) => {
      const cleanup = () => {
        this.#pendingInteractions.delete(interactionId);
        context.signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanup();
        this.#emitEvent({
          type: "interaction.closed",
          interactionId,
          turnId,
          reason: "cancelled",
        });
        resolve({
          behavior: "deny",
          message: "Question interaction aborted",
          ...(context.toolUseID ? { toolUseID: context.toolUseID } : {}),
        });
      };

      context.signal.addEventListener("abort", onAbort, { once: true });

      this.#pendingInteractions.set(interactionId, {
        id: interactionId,
        interaction,
        questionPrompts,
        rawInput: input,
        toolUseID: context.toolUseID,
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
      });

      this.#emitInteraction(interaction);
    });
  }

  async #bridgeToolApproval(
    interactionId: HostInteractionId,
    turnId: HostTurnId,
    toolName: string,
    input: unknown,
    context: CanUseToolContext,
  ): Promise<PermissionResult> {
    const actions: HostApprovalAction[] = [
      { id: "allowOnce", label: "Allow", effect: "allowOnce" },
      { id: "deny", label: "Deny", effect: "deny" },
    ];

    const interaction: HostApprovalInteraction = {
      type: "approval",
      interactionId,
      turnId,
      title: `Approve tool: ${toolName}`,
      description:
        typeof input === "object" && input !== null ? JSON.stringify(input) : String(input),
      subject: { type: "nativeAction" },
      actions,
    };

    return new Promise<PermissionResult>((resolve) => {
      const cleanup = () => {
        this.#pendingInteractions.delete(interactionId);
        context.signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanup();
        this.#emitEvent({
          type: "interaction.closed",
          interactionId,
          turnId,
          reason: "cancelled",
        });
        resolve({
          behavior: "deny",
          message: "Approval aborted",
          ...(context.toolUseID ? { toolUseID: context.toolUseID } : {}),
        });
      };

      context.signal.addEventListener("abort", onAbort, { once: true });

      this.#pendingInteractions.set(interactionId, {
        id: interactionId,
        interaction,
        rawInput: input,
        toolUseID: context.toolUseID,
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
      });

      this.#emitInteraction(interaction);
    });
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#activeTurn) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Qoder session cannot read history during an active turn",
          retryable: true,
        },
      };
    }
    try {
      const messages = await this.#getSessionMessages(this.#sessionId, {
        dir: this.#cwd,
        view: "historical",
      });
      const snapshot = mapQoderSnapshot(messages, this.#sessionId, this.harnessId);
      return { ok: true, value: snapshot };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isNotFound =
        message.toLowerCase().includes("not found") ||
        message.toLowerCase().includes("cannot find") ||
        message.toLowerCase().includes("no such file") ||
        message.toLowerCase().includes("enoent");
      if (isNotFound) {
        return { ok: true, value: { turns: [] } };
      }
      return {
        ok: false,
        error: {
          code: "nativeFailure",
          message: error instanceof Error ? error.message : "Failed to read Qoder session history",
          retryable: false,
        },
      };
    }
  }

  /**
   * `get_context_usage` may report only a percentage, so read the effective per-model
   * `contextWindow` from `get_settings`. If no window is known, report only the measured usage.
   */
  #loadConfiguredContextWindows(): Promise<void> {
    if (typeof this.#query.request !== "function") return Promise.resolve();
    this.#usageRefreshedWithoutSettings = false;
    const loading = Promise.resolve().then(async () => {
      try {
        const settings = await this.#query.request?.({ type: "get_settings" });
        const configured = parseQoderConfiguredContextWindows(settings);
        if (configured && !this.#closed && loading === this.#configuredContextWindows) {
          this.#usageTracker.setConfiguredContextWindows(configured);
          // Publish the configured window even if a refresh already stopped waiting for it.
          if (this.#usageRefreshedWithoutSettings) {
            this.#usageRefreshedWithoutSettings = false;
            void this.refreshUsage();
          }
        }
      } catch {
        // Optional telemetry; a settings failure cannot fail a Turn.
      }
    });
    this.#configuredContextWindows = loading;
    return loading;
  }

  async #awaitConfiguredContextWindows(): Promise<void> {
    const loading = this.#configuredContextWindows;
    // Only the first wait for this request pays the timeout; new requests reset the flag.
    if (!loading || this.#usageRefreshedWithoutSettings) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      loading.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), QODER_SETTINGS_WAIT_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!settled && loading === this.#configuredContextWindows) {
      this.#usageRefreshedWithoutSettings = true;
    }
  }

  async refreshUsage(forTurnId?: HostTurnId): Promise<void> {
    const revision = this.#usageModelRevision;
    await this.#awaitConfiguredContextWindows();
    if (revision !== this.#usageModelRevision || this.#closed) return;
    let changed = false;

    let contextObserved = false;
    if (typeof this.#query.request === "function") {
      try {
        const v2 = await this.#query.request({
          type: "get_context_usage_v2",
          detail: "summary",
        });
        if (revision !== this.#usageModelRevision || this.#closed) return;
        if (v2 && this.#usageTracker.observeContextUsage(v2 as QoderContextUsage)) {
          contextObserved = true;
          changed = true;
        }
      } catch {
        // v2 may be disabled or unsupported on older CLIs; fall back to v1 below.
      }
    }
    if (!contextObserved && this.#query.getContextUsage) {
      try {
        const usage = await this.#query.getContextUsage();
        if (revision !== this.#usageModelRevision || this.#closed) return;
        if (usage) {
          this.#usageTracker.observeContextUsage(usage as QoderContextUsage);
          changed = true;
        }
      } catch {
        // Diagnostic failure only, never fails turn
      }
    }

    let usageInfoObserved = false;
    if (typeof this.#query.request === "function") {
      try {
        const info = await this.#query.request({ type: "get_usage_info" });
        if (revision !== this.#usageModelRevision || this.#closed) return;
        if (isUsableUsageInfoResponse(info)) {
          this.#usageTracker.observeUsageInfo(info);
          usageInfoObserved = true;
          changed = true;
        }
      } catch {
        // Session control request may be unsupported on older CLIs; fall back below.
      }
    }
    if (!usageInfoObserved && this.#query.getUsageInfo) {
      try {
        const info = await this.#query.getUsageInfo();
        if (revision !== this.#usageModelRevision || this.#closed) return;
        if (info) {
          this.#usageTracker.observeUsageInfo(info);
          changed = true;
        }
      } catch {
        // Diagnostic failure only, never fails turn
      }
    }

    if (changed && !this.#closed && revision === this.#usageModelRevision) {
      const snapshot = this.#usageTracker.snapshot();
      if (snapshot) {
        const targetTurnId = forTurnId ?? this.#activeTurn?.turnId;
        this.#emitEvent({
          type: "session.usage.changed",
          usage: snapshot,
          ...(targetTurnId ? { observedForTurnId: targetTurnId } : {}),
        });
      }
    }
  }

  async execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  async execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  async execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  async execute(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>>;
  async execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  async execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  async execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(command: HostCommand): Promise<HarnessResult<unknown>> {
    if (command.type === "turn.start" && this.#configurationSelectionInProgress) {
      if (this.#waitingTurns.has(command.turnId)) {
        return {
          ok: false,
          error: { code: "sessionBusy", message: "Turn is already waiting", retryable: true },
        };
      }
      let wake!: () => void;
      const interrupted = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const waiting = { cancelled: false, wake };
      this.#waitingTurns.set(command.turnId, waiting);
      try {
        while (
          this.#configurationSelectionInProgress !== undefined &&
          !this.#closed &&
          !waiting.cancelled
        ) {
          await Promise.race([this.#configurationSelectionInProgress, interrupted]);
        }
      } finally {
        this.#waitingTurns.delete(command.turnId);
      }
      if (waiting.cancelled && !this.#closed) {
        return {
          ok: false,
          error: {
            code: "invalidState",
            message: "Turn cancelled before admission",
            retryable: false,
          },
        };
      }
    }
    if (this.#closed) {
      return {
        ok: false,
        error: { code: "invalidState", message: "Session is closed", retryable: false },
      };
    }

    switch (command.type) {
      case "turn.steer":
        return unsupportedSteer("Qoder");
      case "turn.start": {
        if (this.#activeTurn || this.#configurationSelectionInProgress) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Another turn is currently running",
              retryable: true,
            },
          };
        }

        const userMessageUuid = `qoder-msg-${randomUUID()}`;
        this.#activeTurn = {
          turnId: command.turnId,
          userMessageUuid,
          startedToolIds: new Set(),
          projectedTextSnapshots: new Set(),
          accumulatedStreamingText: "",
          accumulatedStreamingReasoning: "",
        };

        this.#emitEvent({
          type: "turn.started",
          turnId: command.turnId,
        });

        const textContent = command.input.map((item) => item.text).join("\n");
        const sdkMessage: SDKUserMessage = {
          type: "user",
          uuid: userMessageUuid,
          ...(this.#state.nativeRef?.nativeSessionId
            ? { session_id: this.#state.nativeRef.nativeSessionId }
            : {}),
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "text", text: textContent }],
          },
        };

        this.#pushableInput.push(sdkMessage);
        return { ok: true, value: { turnId: command.turnId } };
      }

      case "turn.cancel": {
        const waiting = this.#waitingTurns.get(command.turnId);
        if (waiting) {
          waiting.cancelled = true;
          waiting.wake();
          return { ok: true, value: { cancellationRequested: true } };
        }
        if (!this.#activeTurn || this.#activeTurn.turnId !== command.turnId) {
          return { ok: true, value: { cancellationRequested: true } };
        }

        const turn = this.#activeTurn;
        turn.cancellationRequested = true;
        this.#cancelPendingInteractions(command.turnId, "Turn cancelled by user");

        try {
          await this.#query.interrupt();
        } catch (error) {
          // Do not release the Turn lock when interruption was not confirmed.
          if (this.#activeTurn === turn) turn.cancellationRequested = false;
          return { ok: false, error: mapQoderException(error) };
        }
        // The receipt is not a Turn boundary. Keep routing late output to this
        // Turn until its native result arrives, even if a follow-up is requested.

        return { ok: true, value: { cancellationRequested: true } };
      }

      case "interaction.respond": {
        const pending = this.#pendingInteractions.get(command.interactionId);
        if (!pending) {
          return {
            ok: false,
            error: {
              code: "invalidRequest",
              message: `No pending interaction with ID '${command.interactionId}'`,
              retryable: false,
            },
          };
        }

        if (pending.interaction.type === "approval") {
          if (command.response.type !== "approval") {
            return {
              ok: false,
              error: {
                code: "invalidRequest",
                message: "Expected approval response for approval interaction",
                retryable: false,
              },
            };
          }

          const validationError = validateHostApprovalResponse(
            pending.interaction,
            command.response,
          );
          if (validationError) {
            return { ok: false, error: validationError };
          }

          this.#emitEvent({
            type: "interaction.closed",
            interactionId: command.interactionId,
            turnId: pending.interaction.turnId,
            reason: "responded",
          });

          if (command.response.actionId === "allowOnce") {
            const rawInputObj =
              typeof pending.rawInput === "object" && pending.rawInput !== null
                ? (pending.rawInput as Record<string, unknown>)
                : {};
            pending.resolve({
              behavior: "allow",
              updatedInput: rawInputObj,
              ...(pending.toolUseID !== undefined ? { toolUseID: pending.toolUseID } : {}),
            });
          } else {
            pending.resolve({
              behavior: "deny",
              message: "User denied permission",
              ...(pending.toolUseID !== undefined ? { toolUseID: pending.toolUseID } : {}),
            });
          }

          return { ok: true, value: { accepted: true } };
        }

        if (pending.interaction.type === "question") {
          if (command.response.type !== "question") {
            return {
              ok: false,
              error: {
                code: "invalidRequest",
                message: "Expected question response for question interaction",
                retryable: false,
              },
            };
          }

          const validationError = validateHostQuestionResponse(
            pending.interaction,
            command.response,
          );
          if (validationError) {
            return { ok: false, error: validationError };
          }

          this.#emitEvent({
            type: "interaction.closed",
            interactionId: command.interactionId,
            turnId: pending.interaction.turnId,
            reason: "responded",
          });

          if (command.response.cancelled) {
            pending.resolve({
              behavior: "deny",
              message: "User cancelled question",
              ...(pending.toolUseID !== undefined ? { toolUseID: pending.toolUseID } : {}),
            });
          } else {
            // Qoder requires answers keyed by full question prompt text!
            const answers: Record<string, string> = {};
            for (const prompt of pending.questionPrompts ?? []) {
              const answerList = command.response.answers[prompt];
              if (Array.isArray(answerList) && answerList.length > 0) {
                answers[prompt] = answerList.join(", ");
              }
            }

            const rawInputObj =
              typeof pending.rawInput === "object" && pending.rawInput !== null
                ? (pending.rawInput as Record<string, unknown>)
                : {};

            pending.resolve({
              behavior: "allow",
              updatedInput: {
                ...rawInputObj,
                answers,
              },
              ...(pending.toolUseID !== undefined ? { toolUseID: pending.toolUseID } : {}),
            });
          }

          return { ok: true, value: { accepted: true } };
        }

        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Unsupported interaction type",
            retryable: false,
          },
        };
      }

      case "model.select": {
        if (this.#configurationSelectionInProgress) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Another configuration change is currently running",
              retryable: true,
            },
          };
        }
        let releaseSelection!: () => void;
        this.#configurationSelectionInProgress = new Promise<void>((resolve) => {
          releaseSelection = resolve;
        });
        try {
          if (this.#activeTurn) {
            return {
              ok: false,
              error: {
                code: "sessionBusy",
                message: "Cannot switch model during active turn",
                retryable: true,
              },
            };
          }

          const nativeModel = qoderModelValue(command.model);
          if (!nativeModel) {
            return {
              ok: false,
              error: {
                code: "invalidRequest",
                message: "Invalid Qoder model ref",
                retryable: false,
              },
            };
          }

          const availableThinkingOptions = this.#catalog
            ? qoderAvailableThinkingOptions(this.#catalog, command.model)
            : this.#state.availableThinkingOptions;

          const compatiblePreference = availableThinkingOptions?.some(
            ({ id }) => id === this.#preferredThinkingOptionId,
          )
            ? this.#preferredThinkingOptionId
            : undefined;
          const effectiveThinkingOptionId =
            compatiblePreference ??
            catalogModelForRef(this.#catalog, command.model)?.supportedThinkingOptionIds?.[0] ??
            availableThinkingOptions?.[0]?.id;

          if (typeof this.#query.request !== "function") {
            return {
              ok: false,
              error: {
                code: "unsupported",
                message: "This Qoder SDK does not support changing models",
                retryable: false,
              },
            };
          }

          let previousConfiguration: QoderNativeConfiguration;
          try {
            previousConfiguration = await readQoderNativeConfiguration(this.#query);
          } catch (err) {
            return {
              ok: false,
              error: unconfirmedConfigurationError("previous model settings", err),
            };
          }

          if (this.#closed) {
            return {
              ok: false,
              error: { code: "invalidState", message: "Session is closed", retryable: false },
            };
          }

          try {
            await this.#query.request({
              type: "set_model",
              model: nativeModel,
              ...(effectiveThinkingOptionId ? { reasoningEffort: effectiveThinkingOptionId } : {}),
            });
          } catch (err) {
            return {
              ok: false,
              error: await this.#recoverConfiguration(
                previousConfiguration,
                "model selection",
                err,
              ),
            };
          }

          try {
            const confirmed = await readQoderNativeConfiguration(this.#query);
            if (!qoderNativeModelMatches(nativeModel, confirmed.model)) {
              throw new Error(
                `Qoder applied model '${confirmed.model}' instead of '${nativeModel}'`,
              );
            }
            if (
              effectiveThinkingOptionId &&
              !qoderNativeEffortMatches(effectiveThinkingOptionId, confirmed.effort)
            ) {
              throw new Error(
                `Qoder applied thinking '${confirmed.effort ?? "default"}' instead of '${effectiveThinkingOptionId}'`,
              );
            }
          } catch (err) {
            return {
              ok: false,
              error: await this.#recoverConfiguration(
                previousConfiguration,
                "model selection",
                err,
              ),
            };
          }

          if (this.#closed) {
            return {
              ok: false,
              error: { code: "invalidState", message: "Session is closed", retryable: false },
            };
          }
          const nextState: HarnessSessionState = {
            ...this.#state,
            effectiveModel: command.model,
          };
          this.#preferredThinkingOptionId = compatiblePreference;
          if (effectiveThinkingOptionId) {
            nextState.effectiveThinkingOptionId = effectiveThinkingOptionId;
          } else {
            delete nextState.effectiveThinkingOptionId;
          }
          if (availableThinkingOptions && availableThinkingOptions.length > 0) {
            nextState.availableThinkingOptions = availableThinkingOptions;
          } else {
            delete nextState.availableThinkingOptions;
          }
          this.#state = nextState;
          this.#usageModelRevision += 1;
          this.#usageTracker.setModel(nativeModel);
          this.#emitEvent({ type: "session.usage.changed", usage: this.#usageTracker.snapshot() });
          void this.#loadConfiguredContextWindows();
          void this.refreshUsage();
          this.#emitEvent({
            type: "session.state.changed",
            state: { ...this.#state },
          });

          return { ok: true, value: { completed: true } };
        } finally {
          this.#configurationSelectionInProgress = undefined;
          releaseSelection();
        }
      }

      case "thinking.select": {
        if (this.#configurationSelectionInProgress) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Another configuration change is currently running",
              retryable: true,
            },
          };
        }
        let releaseSelection!: () => void;
        this.#configurationSelectionInProgress = new Promise<void>((resolve) => {
          releaseSelection = resolve;
        });
        try {
          if (this.#activeTurn) {
            return {
              ok: false,
              error: {
                code: "sessionBusy",
                message: "Cannot switch thinking option during active turn",
                retryable: true,
              },
            };
          }

          const thinkingOptionId = command.thinkingOptionId;
          if (typeof this.#query.request !== "function") {
            return {
              ok: false,
              error: {
                code: "unsupported",
                message: "This Qoder SDK does not support changing Thinking settings",
                retryable: false,
              },
            };
          }
          let previousConfiguration: QoderNativeConfiguration;
          try {
            previousConfiguration = await readQoderNativeConfiguration(this.#query);
          } catch (err) {
            return {
              ok: false,
              error: unconfirmedConfigurationError("previous Thinking settings", err),
            };
          }

          if (this.#closed) {
            return {
              ok: false,
              error: { code: "invalidState", message: "Session is closed", retryable: false },
            };
          }

          const available = qoderAvailableThinkingOptions(
            this.#catalog,
            this.#nativeModelRef(previousConfiguration.model),
          );
          if (available && !available.some((option) => option.id === thinkingOptionId)) {
            this.#applyNativeConfiguration(previousConfiguration);
            return {
              ok: false,
              error: {
                code: "invalidRequest",
                message: `Thinking option '${thinkingOptionId}' is not supported by current model`,
                retryable: false,
              },
            };
          }

          try {
            await this.#query.request({
              type: "set_model",
              model: previousConfiguration.model,
              reasoningEffort: thinkingOptionId,
            });
          } catch (err) {
            return {
              ok: false,
              error: await this.#recoverConfiguration(
                previousConfiguration,
                "Thinking selection",
                err,
              ),
            };
          }

          let confirmed: QoderNativeConfiguration;
          try {
            confirmed = await readQoderNativeConfiguration(this.#query);
            if (!qoderNativeModelMatches(previousConfiguration.model, confirmed.model)) {
              throw new Error(
                `Qoder applied model '${confirmed.model}' instead of '${previousConfiguration.model}'`,
              );
            }
            if (!qoderNativeEffortMatches(thinkingOptionId, confirmed.effort)) {
              throw new Error(
                `Qoder applied thinking '${confirmed.effort ?? "default"}' instead of '${thinkingOptionId}'`,
              );
            }
          } catch (err) {
            return {
              ok: false,
              error: await this.#recoverConfiguration(
                previousConfiguration,
                "Thinking selection",
                err,
              ),
            };
          }

          if (this.#closed) {
            return {
              ok: false,
              error: { code: "invalidState", message: "Session is closed", retryable: false },
            };
          }
          this.#preferredThinkingOptionId = thinkingOptionId;
          this.#applyNativeConfiguration(confirmed);

          return { ok: true, value: { completed: true } };
        } finally {
          this.#configurationSelectionInProgress = undefined;
          releaseSelection();
        }
      }

      case "permissionMode.select": {
        if (this.#activeTurn) {
          return {
            ok: false,
            error: {
              code: "sessionBusy",
              message: "Cannot switch permission mode during active turn",
              retryable: true,
            },
          };
        }

        const planMode = isQoderPlanModeId(command.permissionModeId);
        const mode = mapToQoderPermissionModeExcludingPlan(command.permissionModeId);
        if (!planMode && !mode) {
          return {
            ok: false,
            error: {
              code: "invalidRequest",
              message: `Unknown permission mode '${command.permissionModeId}'`,
              retryable: false,
            },
          };
        }

        const wasPlan = isQoderPlanModeId(this.#state.effectivePermissionModeId);
        if ((planMode || wasPlan) && !this.#query.setPlanMode) {
          return {
            ok: false,
            error: {
              code: "unsupported",
              message: "This Qoder SDK does not support switching Plan mode",
              retryable: false,
            },
          };
        }

        try {
          if (planMode) {
            await this.#query.setPlanMode?.(true);
          } else {
            if (wasPlan) await this.#query.setPlanMode?.(false);
            if (mode && this.#query.setPermissionMode) {
              try {
                await this.#query.setPermissionMode(mode);
              } catch (err) {
                if (wasPlan) {
                  try {
                    // Keep the live Session in Plan so it matches the unchanged state.
                    await this.#query.setPlanMode?.(true);
                  } catch {
                    // Report the original failure.
                  }
                }
                throw err;
              }
            }
          }
        } catch (err) {
          return {
            ok: false,
            error: mapQoderException(err),
          };
        }

        this.#state = {
          ...this.#state,
          effectivePermissionModeId: command.permissionModeId,
        };
        this.#emitEvent({
          type: "session.state.changed",
          state: { ...this.#state },
        });

        return { ok: true, value: { completed: true } };
      }

      default:
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: "Command not supported",
            retryable: false,
          },
        };
    }
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    if (this.#closed) {
      return {
        ok: false,
        error: {
          code: "invalidState",
          message: "Qoder Session is closed",
          retryable: false,
        },
      };
    }
    if (this.#activeTurn || this.#configurationSelectionInProgress) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Another turn is currently running",
          retryable: true,
        },
      };
    }

    const parsed = parseQoderCommandInvocation(command, this.#commandCatalog);
    if (!parsed.ok) {
      return parsed;
    }

    const isCompaction = isQoderCompactionCommand(
      parsed.value.descriptor.id || parsed.value.descriptor.invocation,
    );
    const compactionItemId = isCompaction
      ? hostItemIdSchema.parse(`compact-${randomUUID()}`)
      : undefined;

    const userMessageUuid = `qoder-msg-${randomUUID()}`;
    this.#activeTurn = {
      turnId: command.turnId,
      userMessageUuid,
      startedToolIds: new Set(),
      projectedTextSnapshots: new Set(),
      accumulatedStreamingText: "",
      accumulatedStreamingReasoning: "",
      isCompaction,
      compactionItemId,
    };

    this.#emitEvent({
      type: "turn.started",
      turnId: command.turnId,
    });

    if (compactionItemId) {
      const compactionItem: HostContextCompactionItem = {
        type: "contextCompaction",
        itemId: compactionItemId,
      };
      this.#emitEvent({
        type: "item.started",
        turnId: command.turnId,
        item: compactionItem,
      });
    }

    const sdkMessage: SDKUserMessage = {
      type: "user",
      uuid: userMessageUuid,
      ...(this.#state.nativeRef?.nativeSessionId
        ? { session_id: this.#state.nativeRef.nativeSessionId }
        : {}),
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "text", text: parsed.value.prompt }],
      },
    };

    this.#pushableInput.push(sdkMessage);
    return { ok: true, value: { turnId: command.turnId } };
  }

  #cancelPendingInteractions(turnId: HostTurnId, reason: string): void {
    for (const [id, pending] of this.#pendingInteractions) {
      this.#emitEvent({
        type: "interaction.closed",
        interactionId: pending.id,
        turnId,
        reason: "cancelled",
      });
      pending.resolve({ behavior: "deny", message: reason });
      this.#pendingInteractions.delete(id);
    }
  }

  async close(): Promise<void> {
    await this.#close();
  }

  async #close(error?: HarnessError): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiting of this.#waitingTurns.values()) {
      waiting.wake();
    }
    const outcome: HostItemOutcome = error
      ? { status: "failed", error }
      : { status: "cancelled", reason: "Session closed" };

    if (this.#activeTurn) {
      this.#cancelPendingInteractions(this.#activeTurn.turnId, "Session closed");
      for (const activeTool of this.#activeTools.values()) {
        this.#emitEvent({
          type: "item.completed",
          turnId: this.#activeTurn.turnId,
          snapshot: {
            item: {
              type: "toolExecution",
              itemId: activeTool.itemId,
              toolName: activeTool.toolName,
              arguments: activeTool.arguments,
              durationMs: Math.max(0, Date.now() - activeTool.startedAtMs),
            },
            outcome: {
              status: "failed",
              error: error ?? {
                code: "nativeFailure",
                message: "Session closed",
                retryable: false,
              },
            },
          },
        });
      }
      this.#activeTools.clear();

      // Close any active streaming text message item
      if (this.#activeTurn.activeStreamingMessageItemId) {
        this.#emitEvent({
          type: "item.completed",
          turnId: this.#activeTurn.turnId,
          snapshot: {
            item: {
              type: "agentMessage",
              itemId: this.#activeTurn.activeStreamingMessageItemId,
              text: this.#activeTurn.accumulatedStreamingText,
            },
            outcome,
          },
        });
        this.#activeTurn.activeStreamingMessageItemId = undefined;
        this.#activeTurn.accumulatedStreamingText = "";
      }

      // Close any active streaming reasoning item
      if (this.#activeTurn.activeStreamingReasoningItemId) {
        this.#emitEvent({
          type: "item.completed",
          turnId: this.#activeTurn.turnId,
          snapshot: {
            item: {
              type: "reasoning",
              itemId: this.#activeTurn.activeStreamingReasoningItemId,
              text: this.#activeTurn.accumulatedStreamingReasoning,
            },
            outcome,
          },
        });
        this.#activeTurn.activeStreamingReasoningItemId = undefined;
        this.#activeTurn.accumulatedStreamingReasoning = "";
      }

      // Close any active compaction item
      if (this.#activeTurn.compactionItemId) {
        this.#emitEvent({
          type: "item.completed",
          turnId: this.#activeTurn.turnId,
          snapshot: {
            item: {
              type: "contextCompaction",
              itemId: this.#activeTurn.compactionItemId,
            },
            outcome,
          },
        });
        this.#activeTurn.compactionItemId = undefined;
      }

      const turnId = this.#activeTurn.turnId;
      const nativeTurnRef = this.#createNativeTurnRef(this.#activeTurn.userMessageUuid);
      this.#activeTurn = null;
      this.#emitEvent({
        type: "turn.completed",
        turnId,
        nativeTurnRef,
        outcome,
      });
    } else {
      for (const [id, pending] of this.#pendingInteractions) {
        this.#emitEvent({
          type: "interaction.closed",
          interactionId: pending.id,
          turnId: pending.interaction.turnId,
          reason: "cancelled",
        });
        pending.resolve({ behavior: "deny", message: "Session closed" });
        this.#pendingInteractions.delete(id);
      }
    }

    if (error) this.#emitEvent({ type: "session.faulted", error });
    this.#pushableInput.end();

    try {
      await this.#query.close();
    } catch {
      // Ignored during shutdown
    }

    this.#channel.end();
    this.#onClosed?.();
  }
}
