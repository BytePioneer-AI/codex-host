import type {
  OpenCodeClient,
  OpenCodeEvent,
  SessionInfo,
  SessionMessageInfo,
} from "@opencode/client";
import {
  unsupportedSteer,
  HarnessOutputChannel,
  type HarnessSession,
  type HarnessOutput,
  type HarnessResult,
  type HostCommand,
  type TurnStartCommand,
  type TurnStartAccepted,
  type TurnSteerCommand,
  type TurnSteerAccepted,
  type TurnCancelCommand,
  type TurnCancelAccepted,
  type InteractionRespondCommand,
  type InteractionRespondAccepted,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type HostEvent,
  type HostUsageRequest,
  type HostItem,
  type HostTurnSnapshot,
  type HostItemSnapshot,
  type HostItemOutcome,
  type HarnessExecutionPolicy,
  type HarnessCommandAccepted,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessError,
  type HarnessSessionCapabilities,
} from "@codexhost/harness-adapter";
import { sessionImportTitle } from "@codexhost/harness-adapter/session-import";
import type { HarnessModelCatalog, HostTurnId } from "@codexhost/shared-contracts";
import { decodeOpenCodeModelRef, resolveOpenCodeVariantSelection } from "../model-catalog.js";
import {
  OPENCODE_COMMAND_DISCOVERY_TIMEOUT_MS,
  OPENCODE_COMPACT_COMMAND_ID,
  OPENCODE_STATIC_COMMAND_CATALOG,
  OpenCodeLiveCommandCatalog,
  parseLiveCommandArguments,
} from "../slash-commands.js";
import type { V2Connection } from "./connection.js";
import {
  contentId,
  projectHistory,
  readHistory,
  readMessages,
  terminalItemOutcome,
} from "./history.js";
import { v2ContextUsage, v2UsageRequest, type V2OutputTiming } from "./usage.js";
import {
  type V2ModelCatalog,
  V2RequestError,
  errorResult,
  failure,
  harnessId,
  v2Permissions,
  v2State,
  v2Usage,
} from "./state.js";
import {
  formInteraction,
  permissionInteraction,
  replyInteraction,
  type V2Interaction,
} from "./interactions.js";

interface ActiveTurn {
  turnId: HostTurnId;
  admitted: boolean;
  executionOutcome?: HostItemOutcome;
  kind: "prompt" | "compact" | "command";
  baseline: Set<string>;
  live: Map<string, HostItem>;
  completedItems: Set<string>;
  assistants: Set<string>;
  outputTiming: Map<string, V2OutputTiming>;
  transient: Map<string, Extract<HostItem, { type: "agentMessage" | "reasoning" }>>;
  interactions: Map<string, V2Interaction>;
  replying: Set<string>;
  settledInteractions: Set<string>;
  done: Promise<void>;
  resolve(): void;
}

export function v2Capabilities(catalog: HarnessModelCatalog): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: catalog.models.length > 0,
      selectThinkingOption: true,
      selectPermissionMode: true,
      permissionModeScope: "live",
    },
    history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
  };
}

/** Running tools and compactions have a cancelled outcome in cold history. */
function isSettledDuringTurn(snapshot: HostItemSnapshot): boolean {
  return (
    (snapshot.item.type === "contextCompaction" || snapshot.item.type === "toolExecution") &&
    (snapshot.outcome.status === "succeeded" || snapshot.outcome.status === "failed")
  );
}

/** Stream events that carry a step's first output token, matching Pi's first-block timing. */
const FIRST_OUTPUT_EVENTS = new Set<string>([
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.text.started",
  "session.text.delta",
  "session.tool.input.started",
  "session.tool.input.delta",
]);

export class V2Session implements HarnessSession {
  readonly harnessId = harnessId;
  readonly capabilities;
  readonly initialState;
  readonly initialUsage;
  readonly commands: HarnessCommandCapability;
  readonly #commandCatalog = new OpenCodeLiveCommandCatalog();
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #abort = new AbortController();
  #active: ActiveTurn | undefined;
  #backgroundRunning = false;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  #pump: Promise<void> | undefined;
  #reconciling: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #configuring = false;
  #cacheHitRatePercent: number | undefined;
  #context: ReturnType<typeof v2ContextUsage>;
  /** Assistant messages already published as usage requests. */
  readonly #meteredMessages = new Set<string>();

  constructor(
    readonly client: OpenCodeClient,
    readonly connection: Pick<V2Connection, "options" | "close">,
    private info: SessionInfo,
    private models: V2ModelCatalog,
    readonly policy: HarnessExecutionPolicy,
    readonly limit: number,
    readonly onClosed: () => void,
    readonly refreshModels?: () => Promise<V2ModelCatalog>,
  ) {
    this.initialState = v2State(info, models, policy);
    this.initialUsage = v2Usage(info);
    this.capabilities = { ...v2Capabilities(models.catalog), nativeAutoTitle: true };
    this.commands = {
      staticCatalog: OPENCODE_STATIC_COMMAND_CATALOG,
      list: async () => {
        if (this.#closed)
          return { ok: false, error: failure("OpenCode Session is closed", "invalidState") };
        const catalog = await this.#refreshCommands();
        return this.#closed
          ? { ok: false, error: failure("OpenCode Session is closed", "invalidState") }
          : { ok: true, value: catalog };
      },
      execute: (command) => this.#executeHarnessCommand(command),
    };
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("OpenCode v2 event subscription timed out")),
        this.connection.options.startupTimeoutMs ?? 20_000,
      );
      this.#pump = (async () => {
        try {
          for await (const event of this.client.event.subscribe({ signal: this.#abort.signal })) {
            if (this.#abort.signal.aborted) break;
            if (event.type === "server.connected") {
              clearTimeout(timer);
              resolve();
            }
            this.#onEvent(event);
          }
          if (!this.#abort.signal.aborted) throw new Error("OpenCode v2 event stream disconnected");
        } catch (error) {
          clearTimeout(timer);
          reject(error);
          if (!this.#closed)
            await this.#fault(
              failure(error instanceof Error ? error.message : String(error), "processExited"),
            );
        }
      })();
    });
    await this.#replayUsage();
    this.#timer = setInterval(() => {
      void this.#refresh();
    }, 400);
  }

  hasBackgroundWork(): boolean {
    return !this.#closed && this.#backgroundRunning;
  }

  async readBackgroundWork(): Promise<boolean> {
    // Native execution can start before its event reaches the idle-release check.
    return !this.#closed && Boolean((await this.client.session.active())[this.info.id]);
  }

  async readSnapshot() {
    if (this.#closed)
      return { ok: false as const, error: failure("OpenCode Session is closed", "invalidState") };
    if (this.#active || this.#configuring)
      return { ok: false as const, error: failure("OpenCode Session is busy", "sessionBusy") };
    try {
      this.info = await this.client.session.get({ sessionID: this.info.id });
      const { snapshot } = await readHistory(this.client, this.info, this.limit, this.models.index);
      return {
        ok: true as const,
        value: { ...snapshot, state: v2State(this.info, this.models, this.policy) },
      };
    } catch (error) {
      return errorResult(error);
    }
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
    if (this.#closed)
      return { ok: false, error: failure("OpenCode Session is closed", "invalidState") };
    // Same as v1: this Session does not declare native steer.
    if (command.type === "turn.steer") return unsupportedSteer("OpenCode");
    if (command.type === "turn.start") return this.#start(command, { kind: "prompt" });
    if (command.type === "turn.cancel") {
      const active = this.#active;
      if (!active?.admitted || active.turnId !== command.turnId)
        return { ok: false, error: failure("No matching OpenCode Turn", "invalidState") };
      try {
        await this.client.session.interrupt({ sessionID: this.info.id, resume: false });
        // Only the durable idle record finishes the Turn, never this HTTP acknowledgement.
        await this.#refresh();
        return { ok: true, value: { cancellationRequested: true } };
      } catch (error) {
        return errorResult(error);
      }
    }
    if (command.type === "interaction.respond") {
      const active = this.#active;
      const pending = active?.interactions.get(command.interactionId);
      if (!active || !pending || active.replying.has(command.interactionId))
        return {
          ok: false,
          error: failure("OpenCode interaction is no longer pending", "invalidState"),
        };
      active.replying.add(command.interactionId);
      try {
        await replyInteraction(this.client, pending, command);
        this.#closeInteraction(
          active,
          command.interactionId,
          command.response.type === "question" && command.response.cancelled
            ? "cancelled"
            : "responded",
        );
        return { ok: true, value: { accepted: true } };
      } catch (error) {
        return errorResult(error);
      } finally {
        active.replying.delete(command.interactionId);
      }
    }
    if (this.#active || this.#configuring)
      return { ok: false, error: failure("OpenCode Session is busy", "sessionBusy") };
    this.#configuring = true;
    try {
      if ((await this.client.session.active())[this.info.id])
        throw new Error("OpenCode Session is running");
      if (command.type === "permissionMode.select") {
        await this.client.session.update({
          sessionID: this.info.id,
          permissions: v2Permissions(this.info.permissions, command.permissionModeId),
        });
      } else {
        let model = this.info.model;
        if (command.type === "model.select") {
          let decoded: ReturnType<typeof decodeOpenCodeModelRef>;
          try {
            decoded = decodeOpenCodeModelRef(command.model, this.models.index);
          } catch (error) {
            if (!this.refreshModels) {
              throw new V2RequestError(
                error instanceof Error ? error.message : String(error),
                "invalidRequest",
              );
            }
            this.models = await this.refreshModels();
            try {
              decoded = decodeOpenCodeModelRef(command.model, this.models.index);
            } catch (refreshError) {
              throw new V2RequestError(
                refreshError instanceof Error ? refreshError.message : String(refreshError),
                "invalidRequest",
              );
            }
          }
          model = { providerID: decoded.providerID, id: decoded.modelID };
        } else {
          if (!model)
            throw new V2RequestError("Select a Model before a Thinking option", "invalidState");
          const state = v2State(this.info, this.models, this.policy);
          if (!state.availableThinkingOptions?.some((v) => v.id === command.thinkingOptionId))
            throw new V2RequestError(
              "Thinking option is unavailable for this Model",
              "invalidRequest",
            );
          let selection: ReturnType<typeof resolveOpenCodeVariantSelection>;
          try {
            selection = resolveOpenCodeVariantSelection(command.thinkingOptionId);
          } catch (error) {
            throw new V2RequestError(
              error instanceof Error ? error.message : String(error),
              "invalidRequest",
            );
          }
          model = {
            providerID: model.providerID,
            id: model.id,
            ...(selection.kind === "variant" ? { variant: selection.variant } : {}),
          };
        }
        await this.client.session.switchModel({ sessionID: this.info.id, model });
      }
      this.info = await this.client.session.get({ sessionID: this.info.id });
      this.#emit({
        type: "session.state.changed",
        state: v2State(this.info, this.models, this.policy),
      });
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return errorResult(error);
    } finally {
      this.#configuring = false;
    }
  }

  #refreshCommands() {
    const location = { directory: this.info.location.directory };
    const commandApi = this.client.command;
    if (!commandApi?.list) {
      return Promise.resolve(this.#commandCatalog.update(null));
    }
    const skillApi = this.client.skill;
    return this.#commandCatalog.refresh(
      {
        listCommands: async () => (await commandApi.list({ location })).data,
        ...(skillApi?.list
          ? { listSkills: async () => (await skillApi.list({ location })).data }
          : {}),
      },
      this.connection.options.commandTimeoutMs ?? OPENCODE_COMMAND_DISCOVERY_TIMEOUT_MS,
    );
  }

  async #executeHarnessCommand(
    command: HarnessCommandInvocation,
  ): Promise<HarnessResult<HarnessCommandAccepted>> {
    if (this.#closed)
      return { ok: false, error: failure("OpenCode Session is closed", "invalidState") };
    if (this.#active || this.#configuring)
      return { ok: false, error: failure("OpenCode Session is busy", "sessionBusy") };
    if (command.commandId === OPENCODE_COMPACT_COMMAND_ID) {
      if (Object.keys(command.arguments ?? {}).length)
        return {
          ok: false,
          error: failure("OpenCode compact command does not accept arguments", "invalidRequest"),
        };
      return this.#start(
        { type: "turn.start", turnId: command.turnId, input: [] },
        { kind: "compact" },
      );
    }
    if (!this.#commandCatalog.isLive) await this.#refreshCommands();
    if (this.#closed)
      return { ok: false, error: failure("OpenCode Session is closed", "invalidState") };
    if (this.#active || this.#configuring)
      return { ok: false, error: failure("OpenCode Session is busy", "sessionBusy") };
    const resolved = this.#commandCatalog.resolveCommand(command.commandId);
    if (!resolved)
      return { ok: false, error: failure("Unsupported OpenCode command", "unsupported") };
    const parsedArgs = parseLiveCommandArguments(command.arguments);
    if (!parsedArgs.ok) return parsedArgs;
    return this.#start(
      { type: "turn.start", turnId: command.turnId, input: [] },
      { kind: "command", name: resolved.name, text: parsedArgs.value },
    );
  }

  async #start(
    command: TurnStartCommand,
    mode:
      { kind: "prompt" } | { kind: "compact" } | { kind: "command"; name: string; text: string },
  ): Promise<HarnessResult<TurnStartAccepted>> {
    if (this.#closed || this.#active || this.#configuring)
      return {
        ok: false,
        error: failure(
          "OpenCode Session is closed or busy",
          this.#closed ? "invalidState" : "sessionBusy",
        ),
      };
    if (mode.kind === "prompt" && !command.input.some((p) => p.text.trim()))
      return { ok: false, error: failure("OpenCode requires text input", "invalidRequest") };
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    const active: ActiveTurn = {
      turnId: command.turnId,
      kind: mode.kind,
      admitted: false,
      baseline: new Set(),
      live: new Map(),
      completedItems: new Set(),
      assistants: new Set(),
      outputTiming: new Map(),
      transient: new Map(),
      interactions: new Map(),
      replying: new Set(),
      settledInteractions: new Set(),
      done,
      resolve,
    };
    this.#active = active;
    let attempted = false;
    try {
      if ((await this.client.session.active())[this.info.id])
        throw new Error("OpenCode Session is already running");
      this.info = await this.client.session.get({ sessionID: this.info.id });
      const before = projectHistory(
        this.info,
        await readMessages(this.client, this.info.id),
        this.limit,
        this.models.index,
      );
      if (mode.kind === "command" && before.turns.some((t) => t.outcome.status === "unknown"))
        throw new V2RequestError(
          "Cannot run OpenCode command while an earlier native Turn has no durable terminal",
          "invalidState",
        );
      active.baseline = new Set(before.turns.map((t) => t.nativeTurnRef.nativeTurnKey));
      attempted = true;
      if (mode.kind === "compact") await this.client.session.compact({ sessionID: this.info.id });
      else if (mode.kind === "command")
        await this.client.session.command({
          sessionID: this.info.id,
          name: mode.name,
          text: mode.text,
          delivery: "queue",
        });
      else
        await this.client.session.prompt({
          sessionID: this.info.id,
          text: command.input.map((p) => p.text).join("\n"),
          delivery: "queue",
          metadata: { "codexhost.turnId": active.turnId },
        });
      if (this.#closed) {
        await this.client.session.interrupt({ sessionID: this.info.id, resume: false });
        throw new Error("OpenCode Session closed during admission");
      }
      active.admitted = true;
      this.#emit({ type: "turn.started", turnId: active.turnId });
      for (const item of active.transient.values())
        this.#projectItem(active, { item, outcome: { status: "succeeded" } }, false, false);
      void this.#refresh();
      return { ok: true, value: { turnId: active.turnId } };
    } catch (error) {
      // A lost admission response must not leave native work running after a rejected Host command.
      if (attempted)
        await this.client.session
          .interrupt({ sessionID: this.info.id, resume: false })
          .catch((interruptError: unknown) => this.#fault(errorResult(interruptError).error));
      if (this.#active === active) this.#active = undefined;
      active.resolve();
      return errorResult(error);
    }
  }

  #onEvent(event: OpenCodeEvent) {
    if (!("data" in event) || !("sessionID" in event.data) || event.data.sessionID !== this.info.id)
      return;
    if (event.type === "session.renamed") this.#publishTitle(event.data.title);
    const active = this.#active;
    // A wake can start streaming before reconciliation reads the previous durable idle.
    if (event.type === "session.execution.started") {
      this.#backgroundRunning = !active || active.executionOutcome !== undefined;
    } else if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    ) {
      this.#backgroundRunning = false;
      if (active) {
        if (!active.executionOutcome) {
          active.executionOutcome =
            event.type === "session.execution.succeeded"
              ? { status: "succeeded" }
              : event.type === "session.execution.failed"
                ? {
                    status: "failed",
                    error: failure(
                      typeof event.data.error?.message === "string" &&
                        event.data.error.message.trim()
                        ? event.data.error.message
                        : "OpenCode v2 execution failed",
                    ),
                  }
                : {
                    status: "cancelled",
                    ...(event.data.reason ? { reason: event.data.reason } : {}),
                  };
        }
        void this.#refresh();
      }
    }
    if (!active || active.executionOutcome) {
      return;
    }
    if (
      FIRST_OUTPUT_EVENTS.has(event.type) &&
      "assistantMessageID" in event.data &&
      typeof event.data.assistantMessageID === "string" &&
      !this.#meteredMessages.has(event.data.assistantMessageID) &&
      (!event.type.endsWith(".delta") || ("delta" in event.data && event.data.delta.length > 0))
    ) {
      const id = event.data.assistantMessageID;
      const timing = active.outputTiming.get(id) ?? {
        firstOutputAtMs: Date.now(),
        reasoningObserved: false,
      };
      if (event.type === "session.reasoning.started" || event.type === "session.reasoning.delta")
        timing.reasoningObserved = true;
      active.outputTiming.set(id, timing);
    }
    if (event.type === "session.step.started") active.assistants.add(event.data.assistantMessageID);
    if (
      (event.type === "session.text.delta" || event.type === "session.reasoning.delta") &&
      active.assistants.has(event.data.assistantMessageID)
    ) {
      const contentType = event.type === "session.text.delta" ? "text" : "reasoning";
      const itemId = contentId(event.data.assistantMessageID, contentType, event.data.ordinal);
      const type = contentType === "text" ? "agentMessage" : "reasoning";
      const previous = active.transient.get(itemId);
      const item: Extract<HostItem, { type: "agentMessage" | "reasoning" }> = {
        type,
        itemId,
        text: (previous?.text ?? "") + event.data.delta,
      };
      active.transient.set(itemId, item);
      if (active.admitted)
        this.#projectItem(active, { item, outcome: { status: "succeeded" } }, false, false);
    }
    // Read the durable projection for tool state and terminals, including events missed during admission.
    if (!event.type.endsWith(".delta")) void this.#refresh();
  }

  /** Publishes assistant messages not yet metered; returns false when one is unusable. */
  #meterUsage(messages: readonly SessionMessageInfo[], historical: boolean): boolean {
    let usable = true;
    const previousCacheHitRate = this.#cacheHitRatePercent;
    let latestStep: HostUsageRequest | undefined;
    for (const message of messages) {
      if (message.type === "compaction" && message.status === "completed") latestStep = undefined;
      let request;
      try {
        request = v2UsageRequest(message, historical, this.#active?.outputTiming.get(message.id));
      } catch {
        this.#active?.outputTiming.delete(message.id);
        this.#cacheHitRatePercent = undefined;
        latestStep = undefined;
        if (this.#meteredMessages.has(message.id)) continue;
        this.#meteredMessages.add(message.id);
        if (!historical) this.#emit({ type: "usage.history", complete: false });
        usable = false;
        continue;
      }
      if (!request) continue;
      // Follow native message order, including requests already metered on an earlier refresh.
      latestStep = request;
      this.#cacheHitRatePercent =
        request.inputTokens > 0 && request.cachedInputTokens !== undefined
          ? (request.cachedInputTokens / request.inputTokens) * 100
          : undefined;
      if (this.#meteredMessages.has(message.id)) continue;
      this.#meteredMessages.add(message.id);
      this.#active?.outputTiming.delete(message.id);
      this.#emit({ type: "usage.request", request });
    }
    const context = v2ContextUsage(latestStep, this.models);
    if (
      this.#cacheHitRatePercent !== previousCacheHitRate ||
      context?.contextUsedTokens !== this.#context?.contextUsedTokens ||
      context?.contextWindowTokens !== this.#context?.contextWindowTokens
    ) {
      this.#context = context;
      this.#emit({ type: "session.usage.changed", usage: this.#usage() });
    }
    return usable;
  }

  #usage() {
    const usage = v2Usage(this.info);
    if (this.#cacheHitRatePercent !== undefined)
      usage.cacheHitRatePercent = this.#cacheHitRatePercent;
    return { ...usage, ...this.#context };
  }

  /** Replays every metered request of the native history, then declares it complete. */
  async #replayUsage(): Promise<void> {
    let complete = false;
    try {
      complete = this.#meterUsage(await readMessages(this.client, this.info.id), true);
    } catch {
      complete = false;
    }
    this.#emit({ type: "usage.history", complete });
  }

  #refresh(): Promise<void> {
    if (this.#closed || !this.#active?.admitted) return Promise.resolve();
    return (this.#reconciling ??= this.#reconcile()
      .catch(async (error) => {
        await this.#fault(
          failure(error instanceof Error ? error.message : String(error), "protocolError"),
        );
      })
      .finally(() => {
        this.#reconciling = undefined;
      }));
  }

  async #reconcile() {
    const active = this.#active;
    if (!active?.admitted) return;
    const info = await this.client.session.get({ sessionID: this.info.id });
    const { snapshot, messages } = await readHistory(
      this.client,
      info,
      this.limit,
      this.models.index,
      active.baseline,
    );
    if (this.#active !== active || this.#closed) return;
    this.info = info;
    this.#meterUsage(messages, false);
    const candidates = snapshot.turns.flatMap((turn) => {
      const key = turn.nativeTurnRef.nativeTurnKey;
      if (active.baseline.has(key)) {
        return [];
      }
      const prompt = messages.find((message) => message.id === key);
      return prompt?.type === "synthetic" ? [] : [{ turn, prompt }];
    });
    if (candidates.length > 1) {
      throw new Error("Concurrent native prompts cannot be assigned to one Host Turn");
    }
    const candidate = candidates[0];
    if (candidate) {
      const { turn, prompt } = candidate;
      const validCandidate =
        active.kind === "compact"
          ? turn.input.length === 0
          : active.kind === "command"
            ? (prompt?.type === "user" &&
                (prompt.metadata?.["codexhost.turnId"] === undefined ||
                  prompt.metadata?.["codexhost.turnId"] === active.turnId) &&
                turn.input.length === 1) ||
              (prompt?.type === "compaction" && turn.input.length === 0)
            : prompt?.type === "user" &&
              prompt.metadata?.["codexhost.turnId"] === active.turnId &&
              turn.input.length === 1;
      if (!validCandidate)
        throw new Error("Concurrent native input cannot be assigned to this Host Turn");
      const terminal = turn.outcome.status !== "unknown";
      for (const item of turn.items) this.#projectItem(active, item, terminal, true);
      if (terminal) {
        // A later synthetic Turn owns the running execution after this Turn's durable idle.
        if (turn === snapshot.turns.at(-1) && (await this.client.session.active())[info.id]) {
          return;
        }
        if (this.#active === active) this.#finish(active, turn);
        return;
      }
    } else if (
      active.kind === "command" &&
      active.executionOutcome &&
      !(await this.client.session.active())[info.id]
    ) {
      if (this.#active === active) this.#finishEphemeralCommand(active, active.executionOutcome);
      return;
    }
    const [permissions, forms] = await Promise.all([
      this.client.permission.list({ sessionID: info.id }),
      this.client.session.form.list({ sessionID: info.id }),
    ]);
    if (this.#active !== active || this.#closed) return;
    const current = new Map<string, V2Interaction>();
    for (const request of permissions) {
      const pending = permissionInteraction(request, active.turnId);
      current.set(pending.interaction.interactionId, pending);
    }
    for (const form of forms) {
      const pending = formInteraction(form, active.turnId);
      current.set(pending.interaction.interactionId, pending);
    }
    for (const [id, pending] of current)
      if (!active.interactions.has(id) && !active.settledInteractions.has(id)) {
        active.interactions.set(id, pending);
        this.#channel.emit({ kind: "interaction", interaction: pending.interaction });
      }
    for (const id of active.interactions.keys())
      if (!current.has(id) && !active.replying.has(id))
        this.#closeInteraction(active, id, "expired");
  }

  #projectItem(
    active: ActiveTurn,
    snapshot: HostItemSnapshot,
    terminal: boolean,
    durable: boolean,
  ) {
    const item = snapshot.item;
    if (active.completedItems.has(item.itemId)) return;
    const old = active.live.get(item.itemId);
    if (!old) {
      active.live.set(item.itemId, item);
      this.#emit({ type: "item.started", turnId: active.turnId, item });
    }
    if (isSettledDuringTurn(snapshot)) {
      this.#completeItem(active, snapshot);
      return;
    }
    if (!old) return;
    if ((item.type === "agentMessage" || item.type === "reasoning") && "text" in old) {
      if (old.text.startsWith(item.text) && (!durable || !terminal)) return; // Durable text can trail transient deltas.
      if (!item.text.startsWith(old.text)) {
        // Ephemeral deltas can be dropped or rewritten; only durable history may replace live text.
        if (!durable) return;
        active.live.set(item.itemId, item);
        active.transient.set(item.itemId, item);
        this.#emit({
          type: "item.updated",
          turnId: active.turnId,
          itemId: item.itemId,
          update: { type: "text.replace", text: item.text },
        });
        return;
      }
      const delta = item.text.slice(old.text.length);
      if (delta)
        this.#emit({
          type: "item.updated",
          turnId: active.turnId,
          itemId: item.itemId,
          update: { type: "text.append", text: delta },
        });
    }
    active.live.set(item.itemId, item);
  }

  #completeItem(active: ActiveTurn, snapshot: HostItemSnapshot) {
    if (active.completedItems.has(snapshot.item.itemId)) return;
    active.completedItems.add(snapshot.item.itemId);
    active.live.delete(snapshot.item.itemId);
    this.#emit({ type: "item.completed", turnId: active.turnId, snapshot });
  }

  #finish(active: ActiveTurn, turn: HostTurnSnapshot) {
    if (this.#active !== active || turn.outcome.status === "unknown") return;
    for (const id of active.interactions.keys()) this.#closeInteraction(active, id, "cancelled");
    for (const [id, item] of active.live) {
      const snapshot = turn.items.find((entry) => entry.item.itemId === id) ?? {
        item,
        outcome: terminalItemOutcome(turn.outcome),
      };
      this.#emit({ type: "item.completed", turnId: active.turnId, snapshot });
    }
    this.#emit({
      type: "session.state.changed",
      state: v2State(this.info, this.models, this.policy),
    });
    this.#publishTitle(this.info.title);
    this.#emit({
      type: "session.usage.changed",
      usage: this.#usage(),
      observedForTurnId: active.turnId,
    });
    this.#active = undefined;
    this.#emit({
      type: "turn.completed",
      turnId: active.turnId,
      nativeTurnRef: turn.nativeTurnRef,
      outcome: { ...turn.outcome, ...(turn.checkpoint ? { checkpoint: turn.checkpoint } : {}) },
    });
    active.resolve();
  }

  #finishEphemeralCommand(active: ActiveTurn, outcome: HostItemOutcome) {
    if (this.#active !== active) return;
    for (const id of active.interactions.keys()) this.#closeInteraction(active, id, "cancelled");
    for (const item of active.live.values())
      this.#emit({
        type: "item.completed",
        turnId: active.turnId,
        snapshot: { item, outcome },
      });
    this.#active = undefined;
    this.#emit({
      type: "turn.completed",
      turnId: active.turnId,
      ephemeral: true,
      outcome,
    });
    active.resolve();
  }

  #publishTitle(value: string | undefined) {
    const title = sessionImportTitle(value);
    if (title && !/^New session - \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(title))
      this.#emit({ type: "session.title.changed", title });
  }

  #closeInteraction(active: ActiveTurn, id: string, reason: "responded" | "cancelled" | "expired") {
    const pending = active.interactions.get(id);
    if (!pending) return;
    active.interactions.delete(id);
    active.settledInteractions.add(id);
    this.#emit({
      type: "interaction.closed",
      interactionId: pending.interaction.interactionId,
      turnId: active.turnId,
      reason,
    });
  }
  #emit(event: HostEvent) {
    this.#channel.emit({ kind: "event", event });
  }

  async #fault(error: HarnessError) {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#abort.abort();
    const active = this.#active;
    if (active?.admitted) {
      for (const id of active.interactions.keys()) this.#closeInteraction(active, id, "cancelled");
      for (const item of active.live.values())
        this.#emit({
          type: "item.completed",
          turnId: active.turnId,
          snapshot: { item, outcome: { status: "failed", error } },
        });
      this.#emit({
        type: "turn.completed",
        turnId: active.turnId,
        outcome: { status: "failed", error },
      });
    }
    this.#active = undefined;
    active?.resolve();
    this.#emit({ type: "session.faulted", error });
    this.#channel.end();
    await this.client.session
      .interrupt({ sessionID: this.info.id, resume: false })
      .catch(() => undefined);
    await this.connection.close();
    this.onClosed();
  }

  close(): Promise<void> {
    return (this.#closePromise ??= (async () => {
      const active = this.#active;
      if (active?.admitted && !this.#closed) {
        await this.client.session
          .interrupt({ sessionID: this.info.id, resume: false })
          .catch(() => undefined);
        await this.#refresh();
        if (this.#active) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            active.done,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, this.connection.options.closeTimeoutMs ?? 3000);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
        }
        if (this.#active)
          await this.#fault(
            failure(
              "OpenCode Session closed before native completion was confirmed",
              "processExited",
            ),
          );
      }
      this.#closed = true;
      if (this.#timer) clearInterval(this.#timer);
      this.#abort.abort();
      await this.connection.close();
      await this.#pump;
      this.#channel.end();
      this.onClosed();
    })());
  }
}
