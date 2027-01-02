import { isDeepStrictEqual } from "node:util";
import {
  CreateElicitationRequest,
  RequestError,
  type ContentBlock,
  type CreateElicitationResponse,
  type RequestPermissionResponse,
  type Usage,
} from "@agentclientprotocol/sdk";
import {
  HarnessOutputChannel,
  LiveHarnessCommandCatalog,
  type HarnessCommandCapability,
  type HarnessError,
  type HarnessModelCatalog,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostCommand,
  type HostEvent,
  type HostItemOutcome,
  type HostItemSnapshot,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type HostUsage,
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
import {
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";
import type { GenericAcpConnection } from "./generic-acp-connection.js";
import { GenericAcpError, genericAcpError, rejected } from "./generic-acp-errors.js";
import { extractStableTurnId } from "./generic-acp-extensions.js";
import {
  genericAcpCapabilities,
  genericAcpCatalog,
  genericAcpModelChoice,
  genericAcpPermissionModes,
  genericAcpState,
  genericAcpThinkingChoice,
  resolveGenericAcpLiveOnly,
} from "./generic-acp-models.js";
import { buildAcpPromptBlocks } from "./generic-acp-prompt-blocks.js";
import {
  ElicitationCompletionTracker,
  requestUrlElicitation,
} from "./generic-acp-url-elicitation.js";
import {
  buildPromptUsageRequest,
  diffCumulativePromptUsage,
  mergeSessionUsage,
  parsePromptUsage,
  type CumulativeTokenUsage,
} from "./generic-acp-usage.js";
import { AcpInteractions } from "./interactions.js";
import { AcpTurnOutput, defaultClassifyAcpTool } from "./turn-output.js";

const DEFAULT_CANCEL_GRACE_MS = 10_000;

interface ActiveTurn {
  command: TurnStartCommand;
  promptBlocks: readonly ContentBlock[];
  phase: "beforePrompt" | "prompting" | "afterPrompt";
  cancelled: boolean;
  sawToolOrApproval: boolean;
  task: Promise<void>;
}

type ConfigurationCommand =
  ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand;

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const CANCELLED_ELICITATION: CreateElicitationResponse = { action: "cancel" };

export interface GenericAcpSessionOptions {
  readonly harnessId: HarnessId;
  readonly liveOnly?: boolean;
  readonly cancelGraceMs?: number;
  readonly openLocalUrl?: (url: string) => Promise<void>;
  readonly initialHistory?: readonly HostTurnSnapshot[];
  readonly onClose: () => void;
}

function historicalOutcome(outcome: TurnOutcome): HostTurnSnapshot["outcome"] {
  if (outcome.status === "succeeded") return { status: "succeeded" };
  if (outcome.status === "cancelled") {
    return { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) };
  }
  return { status: "failed", error: outcome.error };
}

function itemOutcomeFor(outcome: TurnOutcome): HostItemOutcome {
  if (outcome.status === "succeeded") return { status: "succeeded" };
  if (outcome.status === "cancelled") {
    return { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) };
  }
  return { status: "failed", error: outcome.error };
}

export class GenericAcpSession implements HarnessSession {
  readonly harnessId: HarnessId;
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #interactions = new AcpInteractions({ emit: (output) => this.#channel.emit(output) });
  readonly #elicitationTracker = new ElicitationCompletionTracker();
  readonly #catalog: LiveHarnessCommandCatalog;
  readonly #history: HostTurnSnapshot[] = [];
  readonly #submitted = new Set<string>();
  readonly #liveOnly: boolean;
  readonly #cancelGraceMs: number;
  readonly #openLocalUrl: ((url: string) => Promise<void>) | undefined;
  readonly #onClose: () => void;
  #active: ActiveTurn | undefined;
  #configuring = false;
  #opening = true;
  #closing: Promise<void> | undefined;
  #fault: HarnessError | undefined;
  #initialUsage: HostUsage | null = null;
  #cumulativeTokens: CumulativeTokenUsage | null = null;
  readonly #reportedUsageRequestIds = new Set<string>();
  #lastTitle: string | undefined;

  readonly commands: HarnessCommandCapability = {
    list: async () =>
      this.#closing
        ? rejected("invalidState", "Generic ACP session is closed")
        : { ok: true, value: this.#catalog.catalog },
    execute: async (command) => {
      if (this.#closing) return rejected("invalidState", "Generic ACP session is closed");
      const text = this.#catalog.promptFor(command.commandId, command.arguments?.text);
      if (text === null) return rejected("invalidRequest", "Unknown ACP command");
      return this.execute({
        type: "turn.start",
        turnId: command.turnId,
        input: [{ type: "text", text }],
      });
    },
  };

  constructor(
    readonly connection: GenericAcpConnection,
    options: GenericAcpSessionOptions,
  ) {
    this.harnessId = options.harnessId;
    this.#liveOnly = options.liveOnly ?? true;
    this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.#openLocalUrl = options.openLocalUrl;
    this.#onClose = options.onClose;
    if (options.initialHistory?.length) {
      this.#history.push(...structuredClone(options.initialHistory));
    }
    this.#catalog = new LiveHarnessCommandCatalog({
      idPrefix: `${options.harnessId}.`,
      builtIns: { commands: [] },
    });
    this.initialState = {
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: options.harnessId,
        nativeSessionId: connection.sessionId,
        formatVersion: 1,
      }),
      ...genericAcpState(connection.info),
    };
    if (connection.latestUsage) this.#initialUsage = connection.latestUsage;
    if (connection.latestTitle) this.#lastTitle = connection.latestTitle;
    this.#updateCommands();
    connection.client = {
      stateChanged: () => this.#publishState(),
      commandsChanged: () => this.#updateCommands(),
      usageChanged: () => this.#onUsage(),
      titleChanged: (title) => this.#onTitleChanged(title),
      permission: (request) => {
        const active = this.#active;
        if (active?.phase === "prompting" && !active.cancelled) {
          active.sawToolOrApproval = true;
          return this.#interactions.requestPermission(request, { turnId: active.command.turnId });
        }
        return Promise.resolve(CANCELLED_PERMISSION);
      },
      elicitation: (request) => {
        const active = this.#active;
        if (active?.phase !== "prompting" || active.cancelled) {
          return Promise.resolve(CANCELLED_ELICITATION);
        }
        active.sawToolOrApproval = true;
        if (CreateElicitationRequest.isUrl(request)) {
          return requestUrlElicitation(
            request,
            { turnId: active.command.turnId },
            {
              ...(this.#openLocalUrl ? { openLocalUrl: this.#openLocalUrl } : {}),
              tracker: this.#elicitationTracker,
              present: (interaction) => this.#interactions.requestInteraction(interaction),
              onComplete: (interaction) => {
                this.#interactions.close(interaction.interactionId, "responded");
              },
            },
          ).catch((error: unknown) => {
            if (error instanceof GenericAcpError && error.code === "invalidRequest") {
              throw RequestError.invalidParams(undefined, error.message);
            }
            return CANCELLED_ELICITATION;
          });
        }
        return this.#interactions.requestElicitation(request, { turnId: active.command.turnId });
      },
      completeElicitation: (notification) => {
        this.#elicitationTracker.complete(notification);
      },
      extNotification: (method, params) => {
        if (this.#closing) return;
        return this.connection.dispatchExtNotification(method, params, (event) => {
          if (!this.#closing) this.#emit(event);
        });
      },
    };
    connection.acp.failed.catch((error: unknown) => {
      if (this.#closing || this.#fault) return;
      const failure = genericAcpError(error);
      this.#fault = failure;
      if (this.#active) return;
      this.#emit({ type: "session.faulted", error: failure });
      void this.close().catch(() => undefined);
    });
  }

  get initialUsage(): HostUsage | null {
    return this.#initialUsage;
  }

  get capabilities(): HarnessSessionCapabilities {
    const liveOnly = resolveGenericAcpLiveOnly(
      this.#liveOnly,
      this.connection.negotiatedExtensions,
    );
    return genericAcpCapabilities(this.connection.info, {
      liveOnly,
      negotiatedExtensions: this.connection.negotiatedExtensions,
    });
  }

  modelCatalog(): HarnessModelCatalog | undefined {
    const catalog = genericAcpCatalog(this.connection.info);
    return catalog.models.length > 0 ? catalog : undefined;
  }

  /** Publishes state and usage changes from here on; open-time configuration belongs to initialState. */
  opened(): void {
    this.#opening = false;
  }

  #emit(event: HostEvent): void {
    this.#channel.emit({ kind: "event", event });
  }

  #updateCommands(): void {
    const live = this.connection.availableCommands;
    this.#catalog.update(
      live?.map(({ name, description }) => ({
        name,
        ...(description ? { description } : {}),
      })) ?? null,
    );
  }

  #onUsage(): void {
    const usage = mergeSessionUsage(this.connection.latestUsage, this.#cumulativeTokens);
    if (!usage) return;
    if (this.#opening) {
      this.#initialUsage = usage;
      return;
    }
    if (this.#closing) return;
    this.#emit({ type: "session.usage.changed", usage });
  }

  #onTitleChanged(title: string): void {
    const trimmed = title.trim();
    if (!trimmed || this.#closing) return;
    if (this.#opening) {
      this.#lastTitle = trimmed;
      return;
    }
    if (this.#lastTitle === trimmed) return;
    this.#lastTitle = trimmed;
    this.#emit({ type: "session.title.changed", title: trimmed });
  }

  #recordPromptUsage(
    turnId: TurnStartCommand["turnId"],
    rawUsage: Usage | null | undefined,
    firstOutputAtMs: number | undefined,
    completedAtMs: number,
    options: { readonly sawToolOrApproval: boolean; readonly sawThoughtChunk: boolean },
  ): void {
    if (this.#closing) return;
    const normalized = parsePromptUsage(rawUsage);
    if (!normalized) return;
    const { delta, cumulative } = diffCumulativePromptUsage(this.#cumulativeTokens, normalized);
    this.#cumulativeTokens = cumulative;
    if (delta && !this.#reportedUsageRequestIds.has(turnId)) {
      // Generation speed must exclude tool execution, approval waits, and unobservable hidden thinking.
      const hasUnobservedThinking =
        delta.reasoningOutputTokens !== undefined &&
        delta.reasoningOutputTokens > 0 &&
        !options.sawThoughtChunk;
      const reliableTiming =
        !options.sawToolOrApproval && !hasUnobservedThinking && firstOutputAtMs !== undefined;
      const request = buildPromptUsageRequest(delta, {
        requestId: turnId,
        model: this.initialState.effectiveModel?.id,
        firstOutputAtMs: reliableTiming ? firstOutputAtMs : undefined,
        completedAtMs: reliableTiming ? completedAtMs : undefined,
      });
      if (request) {
        this.#reportedUsageRequestIds.add(turnId);
        this.#emit({ type: "usage.request", request });
      }
    }
    const merged = mergeSessionUsage(this.connection.latestUsage, this.#cumulativeTokens);
    if (merged) {
      this.#emit({ type: "session.usage.changed", usage: merged, observedForTurnId: turnId });
    }
  }

  #publishState(): void {
    const previous = structuredClone(this.initialState);
    delete this.initialState.effectiveModel;
    delete this.initialState.resolvedModelLabel;
    delete this.initialState.effectiveThinkingOptionId;
    delete this.initialState.effectivePermissionModeId;
    Object.assign(this.initialState, genericAcpState(this.connection.info));
    if (this.#opening || this.#closing || isDeepStrictEqual(previous, this.initialState)) return;
    this.#emit({ type: "session.state.changed", state: structuredClone(this.initialState) });
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closing) return rejected("invalidState", "Generic ACP session is closed");
    if (this.#active || this.#configuring) {
      return rejected("sessionBusy", "Generic ACP session is busy", true);
    }
    return {
      ok: true,
      value: {
        turns: structuredClone(this.#history),
        state: structuredClone(this.initialState),
      },
    };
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
  async execute(
    command: HostCommand,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
    >
  > {
    if (this.#closing) return rejected("invalidState", "Generic ACP session is closed");
    switch (command.type) {
      case "turn.steer":
        return this.#steer(command);
      case "interaction.respond":
        return this.#interactions.respond(command);
      case "turn.cancel":
        return this.#cancel(command);
      case "turn.start":
        return this.#start(command);
      default:
        return this.configure(command);
    }
  }

  async #steer(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>> {
    const steer = this.connection.negotiatedExtensions.steer;
    if (!steer.enabled || !steer.method) {
      return rejected("unsupported", "Generic ACP does not support steering a running Turn");
    }
    if (command.imagePaths && command.imagePaths.length > 0) {
      return rejected("unsupported", "Generic ACP steer does not support image attachments");
    }
    if (!command.input.some((part) => part.type === "text" && part.text.trim())) {
      return rejected("invalidRequest", "Generic ACP steer requires nonempty text input");
    }
    const active = this.#active;
    if (
      !active ||
      active.command.turnId !== command.turnId ||
      active.phase !== "prompting" ||
      active.cancelled
    ) {
      return rejected("invalidState", "Generic ACP turn is not actively prompting");
    }
    try {
      await this.connection.extMethod(steer.method, {
        sessionId: this.connection.sessionId,
        prompt: [{ type: "text", text: command.input.map((part) => part.text).join("\n") }],
      });
      return { ok: true, value: { accepted: true } };
    } catch (error) {
      return { ok: false, error: genericAcpError(error) };
    }
  }

  #start(command: TurnStartCommand): HarnessResult<TurnStartAccepted> {
    if (this.#active || this.#configuring) {
      return rejected("sessionBusy", "Generic ACP session is busy", true);
    }
    if (this.#submitted.has(command.turnId)) {
      return rejected("invalidState", "Generic ACP turn was already submitted");
    }
    const filteredInput = command.input.filter(
      (part) => part.type !== "text" || part.text.trim().length > 0,
    );
    if (filteredInput.length === 0) {
      return rejected("invalidRequest", "Generic ACP requires nonempty text input");
    }
    let blocks: ContentBlock[];
    try {
      blocks = buildAcpPromptBlocks(
        filteredInput,
        this.connection.agentCapabilities?.promptCapabilities,
      );
    } catch (error) {
      return { ok: false, error: genericAcpError(error) };
    }
    this.#submitted.add(command.turnId);
    const active: ActiveTurn = {
      command,
      promptBlocks: blocks,
      phase: "beforePrompt",
      cancelled: false,
      sawToolOrApproval: false,
      task: Promise.resolve(),
    };
    this.#active = active;
    active.task = this.#run(active);
    return { ok: true, value: { turnId: command.turnId } };
  }

  async #run(active: ActiveTurn): Promise<void> {
    const { turnId, input } = active.command;
    const items: HostItemSnapshot[] = [];
    const output = new AcpTurnOutput({
      turnId,
      classifyTool: defaultClassifyAcpTool,
      emit: (event) => {
        this.#emit(event);
        if (event.type === "item.completed") items.push(event.snapshot);
      },
    });
    this.#emit({ type: "turn.started", turnId });
    let outcome: TurnOutcome;
    let fault: HarnessError | undefined;
    let stableNativeTurnRef: NativeTurnRef | undefined;
    try {
      await Promise.resolve();
      if (active.cancelled) {
        outcome = { status: "cancelled" };
      } else {
        active.phase = "prompting";
        let response;
        let firstOutputAtMs: number | undefined;
        let sawThoughtChunk = false;
        try {
          response = await this.connection.prompt(active.promptBlocks, (notification) => {
            const kind = notification.update.sessionUpdate;
            if (kind === "tool_call" || kind === "tool_call_update") {
              active.sawToolOrApproval = true;
            }
            if (kind === "agent_thought_chunk") {
              sawThoughtChunk = true;
            }
            if (
              firstOutputAtMs === undefined &&
              (kind === "agent_message_chunk" || kind === "agent_thought_chunk")
            ) {
              firstOutputAtMs = Date.now();
            }
            output.update(notification);
          });
        } finally {
          active.phase = "afterPrompt";
        }
        const completedAtMs = Date.now();
        this.#recordPromptUsage(turnId, response.usage, firstOutputAtMs, completedAtMs, {
          sawToolOrApproval: active.sawToolOrApproval,
          sawThoughtChunk,
        });
        this.connection.notifyPromptResult(response, {
          turnId,
          response,
          emit: (event) => {
            if (!this.#closing) this.#emit(event);
          },
        });
        const stableTurnId = extractStableTurnId(response, this.connection.negotiatedExtensions);
        if (stableTurnId !== undefined) {
          const parsedRef = nativeTurnRefSchema.safeParse({
            harnessId: this.harnessId,
            nativeSessionId: this.connection.sessionId,
            nativeTurnKey: stableTurnId,
            formatVersion: 1,
          });
          if (parsedRef.success) {
            stableNativeTurnRef = parsedRef.data;
          }
        }
        outcome =
          active.cancelled || response.stopReason === "cancelled"
            ? { status: "cancelled" }
            : response.stopReason === "end_turn"
              ? { status: "succeeded" }
              : {
                  status: "failed",
                  error: {
                    code: "nativeFailure",
                    message: `ACP agent stopped: ${response.stopReason}`,
                    retryable: false,
                  },
                };
      }
    } catch (error) {
      const failure = genericAcpError(error);
      if (this.connection.acp.isClosedOrFaulted && !this.#closing) fault = failure;
      outcome = active.cancelled ? { status: "cancelled" } : { status: "failed", error: failure };
    }
    this.#interactions.cancelAll();
    this.#elicitationTracker.clear();
    output.finish(itemOutcomeFor(outcome));
    this.#history.push({
      nativeTurnRef:
        stableNativeTurnRef ??
        nativeTurnRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: this.connection.sessionId,
          nativeTurnKey: turnId,
          formatVersion: 1,
        }),
      input: structuredClone(input),
      items,
      outcome: historicalOutcome(outcome),
    });
    this.#active = undefined;
    // Emit nativeTurnRef only when stableTurnId was negotiated and the agent returned a valid turnId.
    this.#emit({
      type: "turn.completed",
      turnId,
      ...(stableNativeTurnRef ? { nativeTurnRef: stableNativeTurnRef } : {}),
      outcome,
    });
    if (fault && !this.#closing) {
      this.#fault ??= fault;
      this.#emit({ type: "session.faulted", error: fault });
      void this.close().catch(() => undefined);
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return rejected("invalidState", "Generic ACP turn is not active");
    }
    const accepted = { ok: true as const, value: { cancellationRequested: true as const } };
    if (active.cancelled) return accepted;
    active.cancelled = true;
    this.#interactions.cancelAll();
    if (active.phase !== "prompting") return accepted;
    const closeQuietly = () => {
      void this.connection.close().catch(() => undefined);
    };
    const timer = setTimeout(() => {
      if (this.#active === active) closeQuietly();
    }, this.#cancelGraceMs);
    void active.task.finally(() => clearTimeout(timer));
    try {
      await this.connection.cancel(this.#cancelGraceMs);
    } catch {
      clearTimeout(timer);
      closeQuietly();
    }
    return accepted;
  }

  /** Applies one configuration change (while idle or running) and confirms native state. */
  async configure(command: ConfigurationCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    if (this.#closing) return rejected("invalidState", "Generic ACP session is closed");
    if (this.#configuring) return rejected("sessionBusy", "Generic ACP session is busy", true);
    const { info } = this.connection;
    let apply: () => Promise<boolean>;
    if (command.type === "permissionMode.select") {
      const modeId = command.permissionModeId;
      const modes = genericAcpPermissionModes(info);
      if (!modes) return rejected("unsupported", "ACP agent did not advertise permission modes");
      if (!modes.modes.some(({ id }) => id === modeId)) {
        return rejected("invalidRequest", `Unknown ACP permission mode: ${modeId}`);
      }
      apply = async () => {
        await this.connection.setMode(modeId);
        return this.connection.info.modes?.currentModeId === modeId;
      };
    } else {
      const choice =
        command.type === "model.select"
          ? genericAcpModelChoice(info)
          : genericAcpThinkingChoice(info);
      const value = command.type === "model.select" ? command.model.id : command.thinkingOptionId;
      if (!choice?.values.length) {
        return rejected(
          "unsupported",
          command.type === "model.select"
            ? "ACP agent did not advertise a Model selector"
            : "ACP agent did not advertise a Thinking option selector",
        );
      }
      if (!choice.values.some((option) => option.value === value)) {
        return rejected("invalidRequest", `Value "${value}" is not in the ACP agent catalog`);
      }
      apply = async () => {
        await this.connection.setConfigOption(choice.configId, value);
        const confirmed = this.connection.info.configOptions?.find(
          (option) => option.id === choice.configId,
        );
        return confirmed?.currentValue === value;
      };
    }
    this.#configuring = true;
    try {
      const confirmed = await apply();
      this.#publishState();
      if (!confirmed) {
        throw new GenericAcpError(
          "protocolError",
          "ACP agent did not confirm the configuration change",
        );
      }
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: genericAcpError(error) };
    } finally {
      this.#configuring = false;
    }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      const active = this.#active;
      if (active) active.cancelled = true;
      this.#interactions.cancelAll();
      this.#elicitationTracker.clear();
      try {
        await this.connection.close();
        await active?.task;
      } catch {
        // Closing still ends outputs and releases the Session.
      } finally {
        this.#channel.end();
        this.#onClose();
      }
    })();
    return this.#closing;
  }
}
