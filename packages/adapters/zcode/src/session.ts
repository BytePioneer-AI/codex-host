import {
  configureSubagentEvent,
  configureSubagentSnapshot,
  type SubagentConfiguration,
} from "@codexhost/harness-adapter";
import { randomUUID } from "node:crypto";
import {
  unsupportedSteer,
  HarnessOutputChannel,
  LiveHarnessCommandCatalog,
  parseHostUsage,
  type HarnessCommandCapability,
  type HarnessCommandInvocation,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionState,
  type HostCommand,
  type HostEvent,
  type HostThreadSnapshot,
  type HostUsage,
  type TurnOutcome,
  type HostItemOutcome,
  type TurnStartCommand,
  type TurnSteerCommand,
  type TurnCancelCommand,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ThinkingSelectCommand,
  type PermissionModeSelectCommand,
  type TurnStartAccepted,
  type TurnSteerAccepted,
  type TurnCancelAccepted,
  type InteractionRespondAccepted,
  type ModelSelectCompleted,
  type ThinkingSelectCompleted,
  type PermissionModeSelectCompleted,
} from "@codexhost/harness-adapter";
import {
  hostTurnIdSchema,
  hostItemIdSchema,
  type HarnessCommandCatalog,
  type HostTurnId,
} from "@codexhost/shared-contracts";
import type { CliTransport } from "./transport.js";
import {
  eventSchema,
  snapshotSchema,
  record,
  text,
  type NativeEvent,
  type NativeSnapshot,
} from "./protocol.js";
import {
  ZCODE_ID,
  sessionUsage,
  selectNativeModel,
  sessionState,
  modelCatalog,
  permissionModes,
} from "./models.js";
import { failure, nativeError, ZcodeError } from "./errors.js";
import { TurnProjection } from "./projection.js";
import { nativeTurnRef, eventOutcome } from "./history.js";
import { makeInteraction, type PendingInteraction } from "./interactions.js";
import { COMMAND_CATALOG, ZCODE_LIVE_COMMAND_ID_PREFIX, goalArguments } from "./commands.js";
import { readHistory } from "./read-history.js";
import { ZCODE_CAPABILITIES } from "./capabilities.js";
import { ZcodeUsage } from "./usage.js";

/** A native notification, or an interaction request identified by its business request ID. */
interface NativeMessage {
  requestId?: string;
  method: string;
  params: unknown;
}
interface ActiveTurn {
  id: HostTurnId;
  accepted: boolean;
  autonomous?: boolean;
  nativeId?: string | undefined;
  messageId?: string | undefined;
  pending: NativeMessage[];
  projection: TurnProjection;
  terminal?: NativeEvent;
  finishing: boolean;
  timer?: ReturnType<typeof setTimeout>;
  cancellation?: Promise<boolean>;
}
export class ZcodeSession implements HarnessSession {
  readonly harnessId = ZCODE_ID;
  readonly capabilities;
  readonly initialState: HarnessSessionState;
  readonly initialUsage: HostUsage | null;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #liveCommands = new LiveHarnessCommandCatalog({
    idPrefix: ZCODE_LIVE_COMMAND_ID_PREFIX,
    builtIns: COMMAND_CATALOG,
  });
  #commandCatalog: HarnessCommandCatalog = COMMAND_CATALOG;
  readonly commands: HarnessCommandCapability = {
    staticCatalog: COMMAND_CATALOG,
    list: async () =>
      this.#closed || this.#faulted
        ? failure("invalidState", "ZCode session is closed")
        : { ok: true, value: this.#commandCatalog },
    execute: (command: HarnessCommandInvocation) => this.#command(command),
  };
  #state: HarnessSessionState;
  #snapshot: NativeSnapshot;
  readonly #usage: ZcodeUsage;
  #active: ActiveTurn | undefined;
  #pendingInteractions = new Map<string, PendingInteraction>();
  #closed = false;
  #faulted = false;
  #configuring = false;
  #goalActive = false;
  #lastSeq = 0;
  #closePromise: Promise<void> | undefined;
  #terminalTask: Promise<void> | undefined;
  readonly #models: ReturnType<typeof modelCatalog>;
  constructor(
    readonly transport: CliTransport,
    snapshot: NativeSnapshot,
    readonly onClose: () => void,
    readonly nativeCatalog = snapshot.settings,
    readonly isLocked = () => false,
  ) {
    this.capabilities = ZCODE_CAPABILITIES;
    this.#models = modelCatalog(nativeCatalog);
    this.#snapshot = snapshot;
    this.#syncCommands(snapshot);
    this.#usage = new ZcodeUsage(snapshot.session.sessionId, (event) => this.#emit(event));
    this.#goalActive =
      (snapshot.target === undefined ? snapshot.projection.target : snapshot.target)?.status ===
      "active";
    this.#state = sessionState(snapshot, transport.locator, this.#models.index);
    this.initialState = structuredClone(this.#state);
    this.initialUsage = sessionUsage(snapshot, nativeCatalog);
    this.#lastSeq = typeof snapshot.runtime.eventSeq === "number" ? snapshot.runtime.eventSeq : 0;
    transport.onFault = (error) => this.#fault(error);
  }
  get sessionId() {
    return this.#snapshot.session.sessionId;
  }
  get busy() {
    return Boolean(this.#active || this.#configuring || this.isLocked());
  }
  #emit(event: HostEvent) {
    event = configureSubagentEvent(event, this.#subagentConfiguration());
    this.#channel.emit({ kind: "event", event });
  }
  async subscribe() {
    this.#usage.replay(this.#snapshot.messages, true);
    await this.transport.listen(
      "onDynamicSessionEvent",
      {
        sessionId: this.sessionId,
        deliveryKind: "desktop-continuous",
        includeSnapshot: false,
      },
      (value) => {
        try {
          const event = record(value);
          if (event.type === "session.event")
            this.#message({ method: "session/event", params: event.event });
          else if (event.type === "state.updated")
            this.#message({ method: "state.updated", params: event.notification });
          else if (event.type === "permission.request" || event.type === "userInput.request") {
            const request = record(event.request),
              requestId = text(request.requestId);
            this.#nativeInteractions.set(requestId, { request, type: event.type });
            this.#message({
              requestId,
              method:
                event.type === "permission.request"
                  ? "interaction/requestPermission"
                  : "interaction/requestUserInput",
              params: request,
            });
          }
        } catch (error) {
          this.#fault(error);
        }
      },
    );
    const refreshed = await this.#readNative();
    if (refreshed.session.sessionId === this.sessionId) this.#syncCommands(refreshed);
  }
  #nativeInteractions = new Map<string, { request: Record<string, unknown>; type: string }>();
  async #respond(requestId: string, result: unknown) {
    const pending = this.#nativeInteractions.get(requestId);
    if (!pending) throw new ZcodeError("invalidRequest", "ZCode interaction is no longer pending");
    let answer = result;
    if (pending.type === "permission.request") {
      const options = Array.isArray(pending.request.options)
        ? pending.request.options.map(record)
        : [];
      const option =
        options.find((o) => JSON.stringify(o.response) === JSON.stringify(result)) ??
        (record(result).decision === "deny"
          ? options.find((o) => record(o.response).decision === "deny")
          : undefined);
      if (!option)
        throw new ZcodeError("invalidRequest", "ZCode approval does not match a native option");
      answer = { optionId: option.optionId };
    }
    // Claim the native request before sending, so a user response and Turn cleanup
    // cannot both resolve it. A rejected command releases the claim for a retry while
    // the Host interaction is still open.
    this.#nativeInteractions.delete(requestId);
    try {
      await this.transport.command(this.sessionId, "resolveInteraction", {
        interactionId: requestId,
        answer,
      });
    } catch (error) {
      // Turn cleanup may have ended the Host interaction meanwhile; do not revive it.
      if (this.#pendingInteractions.has(`zcode:${requestId}`))
        this.#nativeInteractions.set(requestId, pending);
      throw error;
    }
  }
  #reject(requestId: string) {
    const pending = this.#nativeInteractions.get(requestId);
    if (pending)
      void this.#respond(
        requestId,
        pending.type === "permission.request" ? { decision: "deny" } : { action: "cancel" },
      ).catch(() => undefined);
  }
  async #readNative() {
    return snapshotSchema.parse(
      await this.transport.request("readSession", { sessionId: this.sessionId }),
    );
  }
  #syncCommands(snapshot: NativeSnapshot) {
    if (snapshot.slashCommands === undefined) return;
    const merged = this.#liveCommands.update(
      snapshot.slashCommands.map(({ name, description }) => ({
        name,
        ...(description ? { description } : {}),
      })),
    );
    this.#commandCatalog = { ...merged, source: "live" };
  }
  #apply(snapshot: NativeSnapshot) {
    if (snapshot.session.sessionId !== this.sessionId)
      throw new ZcodeError("protocolError", "ZCode changed the native session identity");
    this.#snapshot = snapshot;
    this.#syncCommands(snapshot);
    this.#goalActive =
      (snapshot.target === undefined ? snapshot.projection.target : snapshot.target)?.status ===
      "active";
    this.#state = sessionState(snapshot, this.transport.locator, this.#models.index);
    this.#emit({ type: "session.state.changed", state: structuredClone(this.#state) });
  }
  async refreshUsage() {
    if (this.#closed || this.#faulted) return;
    try {
      const snapshot = await this.#readNative();
      if (snapshot.session.sessionId === this.sessionId) this.#syncCommands(snapshot);
      const usage = record(
        await this.transport.request("getTaskTokenUsage", { sessionId: this.sessionId }),
      );
      const fields: HostUsage = { ...(sessionUsage(snapshot, this.nativeCatalog) ?? {}) };
      for (const [source, target] of [
        ["inputTokens", "inputTokens"],
        ["outputTokens", "outputTokens"],
        ["totalTokens", "totalTokens"],
        ["reasoningTokens", "reasoningOutputTokens"],
      ] as const)
        if (typeof usage[source] === "number") fields[target] = usage[source];
      this.#emit({
        type: "session.usage.changed",
        usage: parseHostUsage(fields),
        ...(this.#active ? { observedForTurnId: this.#active.id } : {}),
      });
    } catch {
      /* Usage is optional; the transport separately reports fatal failures. */
    }
  }
  #subagentConfiguration(): SubagentConfiguration {
    const state = this.#state;
    const model = state.effectiveModel ? this.#snapshot.settings.model.current?.modelId : undefined;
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
    if (this.#closed || this.#faulted) return failure("invalidState", "ZCode session is closed");
    if (this.busy) return failure("sessionBusy", "ZCode is executing an operation", true);
    try {
      const snapshot = await this.#readNative();
      this.#apply(snapshot);
      return { ok: true, value: await readHistory(this.transport, snapshot, this.#models.index) };
    } catch (error) {
      return { ok: false, error: nativeError(error) };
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
      | ThinkingSelectCompleted
      | PermissionModeSelectCompleted
    >
  > {
    if (this.#closed || this.#faulted) return failure("invalidState", "ZCode session is closed");
    try {
      if (command.type === "turn.steer") return unsupportedSteer("ZCode");
      if (command.type === "turn.start") {
        if (
          !hostTurnIdSchema.safeParse(command.turnId).success ||
          !command.input.length ||
          command.input.some((item) => item.type !== "text") ||
          !command.input.some((item) => item.text.trim())
        )
          return failure("invalidRequest", "ZCode requires nonempty text and a turn ID");
        const content = command.input.map((item) => item.text).join("\n\n");
        const nativeCommand = /^\/(compact|goal)(?:\s+([\s\S]*))?$/u.exec(content.trim());
        if (nativeCommand?.[1])
          return this.#command({
            commandId: nativeCommand[1],
            turnId: command.turnId,
            arguments: { text: nativeCommand[2] ?? "" },
          });
        return await this.#start(command.turnId, "sendText", { text: content });
      }
      if (command.type === "turn.cancel") {
        if (this.#active?.id !== command.turnId)
          return failure("invalidRequest", "The requested ZCode turn is not active");
        const cancellation = this.transport.command(this.sessionId, "stop", {});
        this.#active.cancellation = cancellation.then(
          () => true,
          () => false,
        );
        await cancellation;
        return { ok: true, value: { cancellationRequested: true } };
      }
      if (command.type === "interaction.respond") {
        const pending = this.#pendingInteractions.get(command.interactionId);
        if (!pending || pending.interaction.turnId !== this.#active?.id)
          return failure("invalidRequest", "ZCode interaction is no longer pending");
        const value = pending.response(command.response);
        await this.#respond(pending.requestId, value);
        this.#closeInteraction(command.interactionId, "responded");
        return { ok: true, value: { accepted: true } };
      }
      if (this.#configuring || this.isLocked())
        return failure("sessionBusy", "ZCode configuration is already changing", true);
      this.#configuring = true;
      try {
        let method: "setModel" | "setThoughtLevel" | "setMode", params: Record<string, unknown>;
        if (command.type === "model.select") {
          method = "setModel";
          params = {
            model: selectNativeModel(
              command.model,
              this.#models.index,
              this.#snapshot.settings.model.current,
            ),
            persistAsWorkspaceLastUsed: false,
          };
        } else if (command.type === "thinking.select") {
          if (
            !this.#snapshot.settings.thoughtLevel.available.some(
              (option) => option.value === command.thinkingOptionId,
            )
          )
            return failure("invalidRequest", "ZCode thinking option is not available");
          method = "setThoughtLevel";
          params = { thoughtLevel: command.thinkingOptionId, persistAsWorkspaceLastUsed: false };
        } else {
          if (!permissionModes().modes.some((mode) => mode.id === command.permissionModeId))
            return failure("invalidRequest", "Unknown ZCode permission mode");
          method = "setMode";
          params = { mode: command.permissionModeId };
        }
        const snapshot = snapshotSchema.parse(
          await this.transport.request(method, { sessionId: this.sessionId, ...params }),
        );
        this.#apply(snapshot);
        if (
          (command.type === "thinking.select" &&
            this.#state.effectiveThinkingOptionId !== command.thinkingOptionId) ||
          (command.type === "model.select" &&
            this.#state.effectiveModel?.id !== command.model.id) ||
          (command.type === "permissionMode.select" &&
            this.#state.effectivePermissionModeId !== command.permissionModeId)
        )
          return failure("nativeFailure", "ZCode did not apply the requested configuration");
        return { ok: true, value: { completed: true } };
      } finally {
        this.#configuring = false;
      }
    } catch (error) {
      return { ok: false, error: nativeError(error) };
    }
  }
  async #command(command: HarnessCommandInvocation): Promise<HarnessResult<TurnStartAccepted>> {
    if (this.#closed || this.#faulted) return failure("invalidState", "ZCode session is closed");
    if (!hostTurnIdSchema.safeParse(command.turnId).success)
      return failure("invalidRequest", "Unknown ZCode command or invalid turn ID");
    if (
      command.arguments &&
      (Object.keys(command.arguments).some((key) => key !== "text") ||
        (command.arguments.text !== undefined && typeof command.arguments.text !== "string"))
    )
      return failure("invalidRequest", "ZCode command arguments must contain only text");
    try {
      if (command.commandId === "compact" || command.commandId === "goal") {
        const argument = text(command.arguments?.text);
        return await this.#start(
          command.turnId,
          command.commandId === "compact" ? "compactSession" : "goalSession",
          command.commandId === "compact"
            ? { inputId: command.turnId, ...(argument ? { instructions: argument } : {}) }
            : { inputId: command.turnId, ...goalArguments(argument) },
        );
      }
      const prompt = this.#liveCommands.promptFor(command.commandId, command.arguments?.text);
      if (prompt === null)
        return failure("invalidRequest", "Unknown ZCode command or invalid turn ID");
      return await this.#start(command.turnId, "sendText", { text: prompt });
    } catch (error) {
      return { ok: false, error: nativeError(error) };
    }
  }
  async #start(
    id: HostTurnId,
    method: "sendText" | "compactSession" | "goalSession",
    params: Record<string, unknown>,
  ): Promise<HarnessResult<TurnStartAccepted>> {
    if (this.busy) return failure("sessionBusy", "ZCode already has an active operation", true);
    const previousGoalActive = this.#goalActive;
    if (method === "goalSession" && ["set", "replace", "resume"].includes(text(params.action)))
      this.#goalActive = true;
    const active: ActiveTurn = {
      id,
      accepted: false,
      pending: [],
      finishing: false,
      projection: new TurnProjection(id, this.transport.options.cwd, (event) => this.#emit(event)),
    };
    this.#active = active;
    let result: Record<string, unknown>;
    try {
      result = record(
        method === "sendText"
          ? await this.transport.command(this.sessionId, "sendText", params, id)
          : await this.transport.request(method, { sessionId: this.sessionId, ...params }),
      );
    } catch (error) {
      if (this.#active === active) this.#active = undefined;
      this.#goalActive = previousGoalActive;
      throw error;
    }
    if (this.#closed || this.#faulted)
      return failure("invalidState", "ZCode closed before confirming the turn");
    active.accepted = true;
    this.#emit({ type: "turn.started", turnId: id });
    for (const message of active.pending.splice(0)) this.#message(message);
    if (method === "goalSession" && result.startedTurn !== true) {
      const response = text(result.response);
      if (response)
        active.projection.complete({
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse(`command:${id}`),
            text: response,
          },
          outcome: { status: "succeeded" },
        });
      if (result.snapshot) this.#apply(snapshotSchema.parse(result.snapshot));
      this.#finish(active, { status: "succeeded" });
    }
    return { ok: true, value: { turnId: id } };
  }
  #message(message: NativeMessage) {
    if (this.#closed || this.#faulted) return;
    const p = record(message.params);
    // The transport reports each business request once, so no re-announcement merging is needed.
    if (message.requestId !== undefined) {
      if (!this.#active || p.sessionId !== this.sessionId) {
        this.#reject(message.requestId);
        return;
      }
      if (!this.#active.accepted) {
        this.#active.pending.push(message);
        return;
      }
      const pending = makeInteraction(message.method, p, this.#active.id);
      this.#pendingInteractions.set(pending.interaction.interactionId, pending);
      this.#channel.emit({ kind: "interaction", interaction: pending.interaction });
      return;
    }
    if (p.sessionId !== this.sessionId) return;
    if (this.#active && !this.#active.accepted) {
      this.#active.pending.push(message);
      return;
    }
    if (message.method === "state.updated") {
      if (
        [
          "prompt_completed",
          "prompt_failed",
          "session_compacted",
          "session_compact_failed",
          "session_compact_cancelled",
          "goal_continuation_completed",
          "goal_continuation_failed",
        ].includes(text(p.reason)) &&
        this.#active &&
        !(this.#active.autonomous && text(p.reason).startsWith("prompt_"))
      )
        this.#settle(this.#active, text(p.reason));
      return;
    }
    if (message.method !== "session/event") return;
    const event = eventSchema.parse(p);
    if (event.seq <= this.#lastSeq) return;
    this.#lastSeq = event.seq;
    this.#usage.observe(event);
    if (event.type === "session.updated" && event.payload && Object.hasOwn(event.payload, "target"))
      this.#goalActive = record(event.payload.target).status === "active";
    if (event.type === "turn.started") {
      if (this.#active?.terminal && this.#active.nativeId !== event.turnId)
        this.#finish(this.#active, eventOutcome(this.#active.terminal) as TurnOutcome);
      if (!this.#active) {
        const id = hostTurnIdSchema.parse(`zcode-autonomous-${randomUUID()}`);
        this.#active = {
          id,
          accepted: true,
          autonomous: true,
          pending: [],
          finishing: false,
          projection: new TurnProjection(id, this.transport.options.cwd, (event) =>
            this.#emit(event),
          ),
        };
        this.#emit({
          type: "turn.autonomous.started",
          turnId: id,
          input:
            event.payload?.inputVisibility !== "model-only" && text(event.payload?.input)
              ? [{ type: "text", text: text(event.payload?.input) }]
              : [],
        });
        this.#emit({ type: "turn.started", turnId: id });
      }
      this.#active.nativeId = event.turnId;
      this.#active.messageId = text(event.payload?.messageId) || undefined;
      return;
    }
    if (event.type === "session.updated" && typeof event.payload?.childSessionId === "string") {
      const p = event.payload,
        status =
          p.status === "running" || p.status === "waiting" || p.status === "blocked"
            ? "running"
            : p.status === "cancelled"
              ? "interrupted"
              : p.status === "failed" || p.status === "lost"
                ? "failed"
                : "completed";
      this.#emit({
        type: "subagent.state.changed",
        nativeSubagentId: p.childSessionId as string,
        status,
      });
      this.#emit({
        type: "subagent.transcript.changed",
        nativeSubagentId: p.childSessionId as string,
      });
    }
    const active = this.#active;
    if (!active || (event.turnId && active.nativeId && event.turnId !== active.nativeId)) return;
    if (event.type === "permission.resolved" || event.type === "userInput.resolved") {
      const id = `zcode:${text(event.payload?.requestId)}`;
      this.#closeInteraction(id, "superseded");
    }
    if (event.type === "turn.completed" || event.type === "turn.failed") {
      active.terminal = event;
      if (active.autonomous && !this.#goalActive) {
        this.#settle(active, "autonomous_completed");
        return;
      }
      if (!this.#goalActive)
        active.timer = setTimeout(
          () =>
            this.#fault(
              new ZcodeError("unavailable", "ZCode did not confirm that the turn stopped"),
            ),
          this.transport.options.timeoutMs ?? 30_000,
        );
    } else if (!active.terminal) active.projection.event(event);
  }
  #settle(active: ActiveTurn, reason: string) {
    if (active.finishing) return;
    active.finishing = true;
    this.#terminalTask = (async () => {
      const snapshot = await this.#readNative();
      if (this.#active !== active || this.#closed || this.#faulted) return;
      const turns = (
        await readHistory(
          this.transport,
          snapshot,
          this.#models.index,
          active.terminal ? [active.terminal] : [],
        )
      ).turns;
      if (this.#active !== active || this.#closed || this.#faulted) return;
      const turn = turns.find((turn) => turn.nativeTurnRef.nativeTurnKey === active.messageId);
      if (turn) active.projection.reconcile(turn.items);
      this.#apply(snapshot);
      const cancelledBeforeTurnStarted = !active.nativeId && (await active.cancellation);
      const outcome = active.terminal
        ? eventOutcome(active.terminal)
        : turn?.outcome.status === "cancelled"
          ? turn.outcome
          : cancelledBeforeTurnStarted
            ? { status: "cancelled" as const }
            : reason === "session_compacted"
              ? { status: "succeeded" as const }
              : reason === "session_compact_cancelled"
                ? { status: "cancelled" as const }
                : reason.endsWith("failed")
                  ? {
                      status: "failed" as const,
                      error: {
                        code: "nativeFailure" as const,
                        message: "ZCode operation failed",
                        retryable: false,
                      },
                    }
                  : turn?.outcome;
      if (!outcome || outcome.status === "unknown")
        throw new ZcodeError("protocolError", "ZCode completed without a confirmed turn outcome");
      if (this.#active !== active || this.#closed || this.#faulted) return;
      // Reconcile finalized native messages before Turn completion so deferred stream usage
      // (e.g. cache details absent from the event) can still contribute this Turn's timing.
      this.#usage.replay(snapshot.messages, false);
      this.#finish(active, {
        ...outcome,
        ...(turn?.checkpoint ? { checkpoint: turn.checkpoint } : {}),
      });
      await this.refreshUsage();
    })().catch((error) => {
      if (this.#active === active && !this.#closed && !this.#faulted) {
        this.#fault(error);
      }
    });
  }
  #closeInteraction(id: string, reason: "responded" | "cancelled" | "superseded") {
    const pending = this.#pendingInteractions.get(id);
    if (!pending) return;
    this.#pendingInteractions.delete(id);
    this.#emit({
      type: "interaction.closed",
      interactionId: pending.interaction.interactionId,
      turnId: pending.interaction.turnId,
      reason,
    });
  }
  #finish(active: ActiveTurn, outcome: TurnOutcome) {
    if (this.#active !== active) return;
    clearTimeout(active.timer);
    for (const [id, pending] of this.#pendingInteractions) {
      void this.#respond(
        pending.requestId,
        pending.interaction.type === "approval" ? { decision: "deny" } : { action: "cancel" },
      ).catch(() => {});
      this.#closeInteraction(id, "cancelled");
    }
    active.projection.finish(
      outcome.status === "succeeded" ? { status: "succeeded" } : (outcome as HostItemOutcome),
    );
    this.#active = undefined;
    this.#emit({
      type: "turn.completed",
      turnId: active.id,
      ...(active.messageId
        ? { nativeTurnRef: nativeTurnRef(this.sessionId, active.messageId) }
        : {}),
      outcome,
    });
  }
  #fault(error: unknown) {
    if (this.#closed || this.#faulted) return;
    this.#faulted = true;
    const normalized = nativeError(error);
    if (this.#active?.accepted) this.#finish(this.#active, { status: "failed", error: normalized });
    this.#emit({ type: "session.faulted", error: normalized });
    this.#channel.end();
    // The Host does not close a faulted Session. Close it here so the Adapter releases
    // the native Session only after its service process has actually stopped.
    void this.close();
  }
  close(): Promise<void> {
    return (this.#closePromise ??= this.#close());
  }
  async #close() {
    if (this.#closed) return;
    if (this.#active?.accepted) {
      try {
        await this.transport.command(this.sessionId, "stop", {});
      } catch {
        /* Closing still owns process cleanup. */
      }
    }
    this.#closed = true;
    if (!this.#faulted) {
      try {
        await this.transport.request("closeSession", { sessionId: this.sessionId });
      } catch {
        /* Transport cleanup remains authoritative. */
      }
    }
    await this.transport.close();
    if (this.#active?.accepted)
      this.#finish(this.#active, { status: "cancelled", reason: "Session closed" });
    await this.#terminalTask;
    this.#channel.end();
    this.onClose();
  }
}
