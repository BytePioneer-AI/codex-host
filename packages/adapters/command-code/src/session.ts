import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  CreateElicitationResponse,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { AcpInteractions } from "@codexhost/adapter-acp";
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
  type HostTextInput,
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
  harnessIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import { COMMAND_CODE_HARNESS_ID } from "./command.js";
import type { CommandCodeConnection } from "./connection.js";
import { CommandCodeError, commandCodeError, rejected } from "./errors.js";
import { CommandCodeTranscriptReader } from "./history.js";
import { interceptCommandCodePermission } from "./interactions.js";
import {
  commandCodeCapabilities,
  commandCodeCatalog,
  commandCodeEffortChoice,
  commandCodeModelChoice,
  commandCodePermissionModes,
  commandCodeState,
} from "./models.js";
import { CommandCodeTurnProjection } from "./projection.js";

const CANCEL_GRACE_MS = 10_000;
const IDENTITY_WAIT_MS = 2_500;
const SLASH_IDENTITY_WAIT_MS = 500;
const FAILED_IDENTITY_WAIT_MS = 800;

type ConfigurationCommand =
  ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand;

interface ActiveTurn {
  command: TurnStartCommand;
  phase: "beforePrompt" | "prompting" | "afterPrompt";
  cancelled: boolean;
  task: Promise<void>;
}

interface PendingTurn {
  input: HostTextInput[];
  items: HostItemSnapshot[];
  outcome: HostTurnSnapshot["outcome"];
}

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const CANCELLED_ELICITATION: CreateElicitationResponse = { action: "cancel" };

export interface CommandCodeSessionOptions {
  environment: NodeJS.ProcessEnv;
  cwd: string;
  history: HostTurnSnapshot[];
  onClose: () => void;
}

function isSlashCommandText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("/") &&
    !trimmed.includes("\n") &&
    /^\/([A-Za-z0-9_:-]+)(?:\s|$)/u.test(trimmed)
  );
}

function historicalOutcome(outcome: TurnOutcome): HostTurnSnapshot["outcome"] {
  if (outcome.status === "succeeded") return { status: "succeeded" };
  if (outcome.status === "cancelled") {
    return { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) };
  }
  return { status: "failed", error: outcome.error };
}

export class CommandCodeSession implements HarnessSession {
  readonly harnessId = harnessIdSchema.parse(COMMAND_CODE_HARNESS_ID);
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #interactions = new AcpInteractions({
    emit: (output) => this.#channel.emit(output),
    interceptPermission: interceptCommandCodePermission,
  });
  readonly #catalog = new LiveHarnessCommandCatalog({
    idPrefix: "command-code.",
    builtIns: { commands: [] },
  });
  readonly #history: HostTurnSnapshot[];
  readonly #submitted = new Set<string>();
  readonly #environment: NodeJS.ProcessEnv;
  readonly #cwd: string;
  readonly #transcript: CommandCodeTranscriptReader;
  readonly #onClose: () => void;
  readonly #pendingTurns: PendingTurn[] = [];
  readonly #knownTurnKeys = new Set<string>();
  #active: ActiveTurn | undefined;
  #configuring = false;
  #opening = true;
  #closing: Promise<void> | undefined;
  #fault: HarnessError | undefined;
  #initialUsage: HostUsage | null = null;

  readonly commands: HarnessCommandCapability = {
    list: async () =>
      this.#closing
        ? rejected("invalidState", "Command Code session is closed")
        : { ok: true, value: this.#catalog.catalog },
    execute: async (command) => {
      if (this.#closing) return rejected("invalidState", "Command Code session is closed");
      const text = this.#catalog.promptFor(command.commandId, command.arguments?.text);
      if (text === null) return rejected("invalidRequest", "Unknown Command Code command");
      return this.execute({
        type: "turn.start",
        turnId: command.turnId,
        input: [{ type: "text", text }],
      });
    },
  };

  constructor(
    readonly connection: CommandCodeConnection,
    options: CommandCodeSessionOptions,
  ) {
    this.#environment = options.environment;
    this.#cwd = options.cwd;
    this.#transcript = new CommandCodeTranscriptReader(
      options.environment,
      options.cwd,
      connection.sessionId,
    );
    this.#history = options.history;
    for (const turn of options.history) this.#knownTurnKeys.add(turn.nativeTurnRef.nativeTurnKey);
    this.#onClose = options.onClose;
    this.initialState = {
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: COMMAND_CODE_HARNESS_ID,
        nativeSessionId: connection.sessionId,
        formatVersion: 1,
      }),
      ...commandCodeState(connection.info),
    };
    if (connection.latestUsage) this.#initialUsage = connection.latestUsage;
    this.#updateCommands();
    connection.client = {
      stateChanged: () => this.#publishState(),
      commandsChanged: () => this.#updateCommands(),
      usageChanged: () => this.#onUsage(),
      permission: (request) => {
        const active = this.#active;
        return active?.phase === "prompting" && !active.cancelled
          ? this.#interactions.requestPermission(request, { turnId: active.command.turnId })
          : Promise.resolve(CANCELLED_PERMISSION);
      },
      elicitation: (request) => {
        const active = this.#active;
        return active?.phase === "prompting" && !active.cancelled
          ? this.#interactions.requestElicitation(request, { turnId: active.command.turnId })
          : Promise.resolve(CANCELLED_ELICITATION);
      },
    };
    connection.acp.failed.catch((error: unknown) => {
      if (this.#closing || this.#fault) return;
      const failure = commandCodeError(error);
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
    return commandCodeCapabilities(this.connection.info);
  }

  modelCatalog(): HarnessModelCatalog | undefined {
    const catalog = commandCodeCatalog(this.connection.info);
    return catalog.models.length ? catalog : undefined;
  }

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
    const usage = this.connection.latestUsage;
    if (!usage) return;
    if (this.#opening) {
      this.#initialUsage = usage;
      return;
    }
    if (this.#closing) return;
    this.#emit({ type: "session.usage.changed", usage });
  }

  #publishState(): void {
    const next = commandCodeState(this.connection.info);
    const previous = structuredClone(this.initialState);
    delete this.initialState.effectiveModel;
    delete this.initialState.resolvedModelLabel;
    delete this.initialState.effectiveThinkingOptionId;
    delete this.initialState.effectivePermissionModeId;
    Object.assign(this.initialState, next);
    if (this.#opening || this.#closing || isDeepStrictEqual(previous, this.initialState)) return;
    this.#emit({ type: "session.state.changed", state: structuredClone(this.initialState) });
  }

  async #resolvePendingTurns(): Promise<void> {
    if (!this.#pendingTurns.length || this.#configuring) return;
    let turns: Array<{ key: string; text: string }>;
    try {
      turns = await this.#transcript.currentTurns();
    } catch {
      return;
    }
    let resolved = 0;
    for (const pending of this.#pendingTurns) {
      const text = pending.input.map((part) => part.text).join("\n");
      const match = turns.find(
        (turn) =>
          turn.text === text &&
          !this.#knownTurnKeys.has(turn.key) &&
          !this.#history.some((entry) => entry.nativeTurnRef.nativeTurnKey === turn.key),
      );
      if (!match) break;
      this.#history.push({
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId: COMMAND_CODE_HARNESS_ID,
          nativeSessionId: this.connection.sessionId,
          nativeTurnKey: match.key,
          formatVersion: 1,
        }),
        input: structuredClone(pending.input),
        items: structuredClone(pending.items),
        outcome: structuredClone(pending.outcome),
      });
      this.#knownTurnKeys.add(match.key);
      resolved += 1;
    }
    if (resolved) this.#pendingTurns.splice(0, resolved);
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closing) return rejected("invalidState", "Command Code session is closed");
    if (this.#active || this.#configuring) {
      return rejected("sessionBusy", "Command Code session is busy", true);
    }
    await this.#resolvePendingTurns();
    return {
      ok: true,
      value: { turns: structuredClone(this.#history), state: structuredClone(this.initialState) },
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
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
    >
  > {
    if (this.#closing) return rejected("invalidState", "Command Code session is closed");
    if (this.#fault) return rejected("invalidState", "Command Code session is unavailable");
    switch (command.type) {
      case "turn.steer":
        return rejected(
          "unsupported",
          "Command Code ACP does not accept input into a running Turn",
        );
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

  #start(command: TurnStartCommand): HarnessResult<TurnStartAccepted> {
    if (this.#active || this.#configuring) {
      return rejected("sessionBusy", "Command Code session is busy", true);
    }
    if (this.#submitted.has(command.turnId)) {
      return rejected("invalidState", "Command Code turn was already submitted");
    }
    if (!command.input.some((part) => part.type === "text" && part.text.trim())) {
      return rejected("invalidRequest", "Command Code requires nonempty text input");
    }
    this.#submitted.add(command.turnId);
    const active: ActiveTurn = {
      command,
      phase: "beforePrompt",
      cancelled: false,
      task: Promise.resolve(),
    };
    this.#active = active;
    active.task = this.#run(active);
    return { ok: true, value: { turnId: command.turnId } };
  }

  async #readBaseline(): Promise<ReadonlySet<string> | undefined> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.#transcript.currentKeys();
      } catch {
        if (attempt < 2) await delay(50);
      }
    }
    return undefined;
  }

  async #waitForTurnKey(
    text: string,
    baseline: ReadonlySet<string> | undefined,
    timeoutMs: number,
  ): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#closing || this.#fault) return undefined;
      try {
        await this.#resolvePendingTurns();
        if (baseline) {
          const excluded = new Set<string>(baseline);
          for (const key of this.#knownTurnKeys) excluded.add(key);
          const matched = await this.#transcript.findNewKeyForText(text, excluded);
          if (matched) return matched;
          if (!this.#pendingTurns.length) {
            const fallback = await this.#transcript.findNewKey(excluded);
            if (fallback) return fallback;
          }
        }
      } catch {
        // Transcript may be between writes; keep polling until the deadline.
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await delay(Math.min(50, remaining));
    }
  }

  async #run(active: ActiveTurn): Promise<void> {
    const { turnId, input } = active.command;
    const emit = (event: HostEvent) => this.#emit(event);
    const projection = new CommandCodeTurnProjection(turnId, emit);
    emit({ type: "turn.started", turnId });
    let outcome: TurnOutcome;
    let fault: HarnessError | undefined;
    let promptStarted = false;
    let baseline: ReadonlySet<string> | undefined;
    let identityKey: string | undefined;
    let ephemeral = false;
    try {
      await Promise.resolve();
      if (active.cancelled) {
        outcome = { status: "cancelled" };
      } else {
        baseline = await this.#readBaseline();
        if (active.cancelled) {
          outcome = { status: "cancelled" };
        } else {
          active.phase = "prompting";
          promptStarted = true;
          const text = input.map((part) => part.text).join("\n");
          let response;
          try {
            response = await this.connection.prompt(text, (notification) =>
              projection.update(notification),
            );
          } finally {
            active.phase = "afterPrompt";
          }
          if (active.cancelled || response.stopReason === "cancelled") {
            outcome = { status: "cancelled" };
          } else if (response.stopReason === "end_turn") {
            outcome = { status: "succeeded" };
          } else {
            outcome = {
              status: "failed",
              error: {
                code: "nativeFailure",
                message: `Command Code stopped: ${response.stopReason}`,
                retryable: false,
              },
            };
          }
          if (outcome.status === "succeeded") {
            if (baseline) {
              identityKey = await this.#waitForTurnKey(
                text,
                baseline,
                isSlashCommandText(text) ? SLASH_IDENTITY_WAIT_MS : IDENTITY_WAIT_MS,
              );
              if (!identityKey && isSlashCommandText(text)) ephemeral = true;
            } else if (isSlashCommandText(text)) {
              ephemeral = true;
            }
          } else {
            identityKey = await this.#waitForTurnKey(text, baseline, FAILED_IDENTITY_WAIT_MS);
          }
        }
      }
    } catch (error) {
      const failure = commandCodeError(error);
      if (this.connection.acp.isClosedOrFaulted && !this.#closing) fault = failure;
      outcome = active.cancelled ? { status: "cancelled" } : { status: "failed", error: failure };
      if (promptStarted) {
        identityKey = await this.#waitForTurnKey(
          input.map((part) => part.text).join("\n"),
          baseline,
          FAILED_IDENTITY_WAIT_MS,
        ).catch(() => undefined);
      }
    }
    this.#interactions.cancelAll();
    const itemOutcome: HostItemOutcome =
      outcome.status === "succeeded"
        ? { status: "succeeded" }
        : outcome.status === "failed"
          ? { status: "failed", error: outcome.error }
          : { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) };
    projection.finish(itemOutcome);
    const nativeTurnRef = identityKey
      ? nativeTurnRefSchema.parse({
          harnessId: COMMAND_CODE_HARNESS_ID,
          nativeSessionId: this.connection.sessionId,
          nativeTurnKey: identityKey,
          formatVersion: 1,
        })
      : undefined;
    if (nativeTurnRef) {
      this.#history.push({
        nativeTurnRef,
        input: structuredClone(input),
        items: structuredClone(projection.items),
        outcome: historicalOutcome(outcome),
      });
      this.#knownTurnKeys.add(nativeTurnRef.nativeTurnKey);
    } else if (outcome.status === "succeeded" && !ephemeral) {
      this.#pendingTurns.push({
        input: structuredClone(input),
        items: structuredClone(projection.items),
        outcome: historicalOutcome(outcome),
      });
    }
    this.#active = undefined;
    emit({
      type: "turn.completed",
      turnId,
      outcome,
      ...(nativeTurnRef
        ? { nativeTurnRef }
        : outcome.status === "succeeded"
          ? ephemeral
            ? { ephemeral: true as const }
            : { identityPending: true as const }
          : {}),
    });
    const faultToReport = fault ?? this.#fault;
    if (faultToReport) {
      emit({ type: "session.faulted", error: faultToReport });
      void this.close().catch(() => undefined);
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId) {
      return rejected("invalidState", "Command Code turn is not active");
    }
    const accepted = { ok: true as const, value: { cancellationRequested: true as const } };
    if (active.cancelled) return accepted;
    if (active.phase === "afterPrompt") {
      return rejected("invalidState", "Command Code turn has already completed native work");
    }
    active.cancelled = true;
    this.#interactions.cancelAll();
    if (active.phase !== "prompting") return accepted;
    const closeQuietly = () => {
      void this.connection.close().catch(() => undefined);
    };
    const timer = setTimeout(() => {
      if (this.#active === active) closeQuietly();
    }, CANCEL_GRACE_MS);
    void active.task.finally(() => clearTimeout(timer));
    try {
      await this.connection.cancel(CANCEL_GRACE_MS);
    } catch {
      clearTimeout(timer);
      closeQuietly();
    }
    return accepted;
  }

  async configure(
    command: ConfigurationCommand,
  ): Promise<
    HarnessResult<ModelSelectCompleted | ThinkingSelectCompleted | PermissionModeSelectCompleted>
  > {
    if (this.#closing) return rejected("invalidState", "Command Code session is closed");
    if (this.#configuring) return rejected("sessionBusy", "Command Code session is busy", true);
    const info = this.connection.info;
    let apply: () => Promise<boolean>;
    if (command.type === "permissionMode.select") {
      const modes = commandCodePermissionModes(info);
      if (!modes) return rejected("unsupported", "Command Code did not advertise permission modes");
      const modeId = command.permissionModeId;
      if (!modes.modes.some(({ id }) => id === modeId)) {
        return rejected("invalidRequest", "Unknown Command Code permission mode");
      }
      apply = async () => {
        await this.connection.setMode(modeId);
        return this.connection.info.modes?.currentModeId === modeId;
      };
    } else if (command.type === "model.select") {
      const choice = commandCodeModelChoice(info);
      if (!choice?.values.length) {
        return rejected("unsupported", "Command Code did not advertise a Model selector");
      }
      if (command.model.serviceTier !== undefined) {
        return rejected("invalidRequest", "Command Code does not advertise Model service tiers");
      }
      const value = command.model.id;
      if (!choice.values.some((option) => option.value === value)) {
        return rejected("invalidRequest", "Unknown Command Code Model");
      }
      const configId = choice.configId;
      apply = async () => {
        await this.connection.setConfigOption(configId, value);
        return commandCodeModelChoice(this.connection.info)?.current === value;
      };
    } else {
      const choice = commandCodeEffortChoice(info);
      if (!choice?.values.length) {
        return rejected(
          "unsupported",
          "The current Command Code Model has no reasoning effort selector",
        );
      }
      const value = command.thinkingOptionId;
      if (!choice.values.some((option) => option.value === value)) {
        return rejected("invalidRequest", "Unknown Command Code reasoning effort");
      }
      const configId = choice.configId;
      apply = async () => {
        await this.connection.setConfigOption(configId, value);
        return commandCodeEffortChoice(this.connection.info)?.current === value;
      };
    }
    this.#configuring = true;
    try {
      const confirmed = await apply();
      this.#publishState();
      if (!confirmed) {
        throw new CommandCodeError(
          "protocolError",
          "Command Code did not confirm the configuration change",
        );
      }
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: commandCodeError(error) };
    } finally {
      this.#configuring = false;
    }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      const active = this.#active;
      if (active) active.cancelled = true;
      this.#interactions.cancelAll();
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
