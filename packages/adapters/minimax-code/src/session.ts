import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { RequestError } from "@agentclientprotocol/sdk";
import type {
  Client,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import {
  HarnessOutputChannel,
  LiveHarnessCommandCatalog,
  validateHostApprovalResponse,
  validateHostQuestionResponse,
  type CreateSessionInput,
  type HarnessCommandCapability,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HostApprovalEffect,
  type HostApprovalInteraction,
  type HostCommand,
  type HostEvent,
  type HostInteraction,
  type HostInteractionResponse,
  type HostItemOutcome,
  type HostItemSnapshot,
  type HostQuestionInteraction,
  type HostThreadSnapshot,
  type HostUsage,
  type InteractionClosedEvent,
  type OpenSessionInput,
  type TurnOutcome,
  type TurnStartCommand,
} from "@codexhost/harness-adapter";
import {
  hostInteractionIdSchema,
  type HarnessCommandCatalog,
  type HostItemId,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";
import {
  AcpRequestTimeoutError,
  AcpTransport,
  projectMiniMaxSessionObservation,
  type MiniMaxSessionObservation,
} from "./acp-transport.js";
import { capabilities, Configuration } from "./configuration.js";
import {
  correlatedFailedTurn,
  correlatedTurn,
  declaredTurnChain,
  readHistory,
  readTurnIds,
  sessionRef,
  validateKnownTurns,
  validateSessionRef,
} from "./history.js";
import type { Invocation } from "./installation.js";
import {
  BYPASS_PERMISSIONS,
  failure,
  HARNESS_ID,
  MiniMaxError,
  nativeError,
  nativeId,
  record,
} from "./native.js";
import { itemId, toolItems } from "./projection.js";
import { questionnaire, questionnaireRequestId, questionnaireResponse } from "./questionnaire.js";
import { DELEGATION_UPDATE, MiniMaxSubagents } from "./subagents.js";

const CANCEL_GRACE_MS = 5_000;
const QUESTION_READY_MS = 5_000;
// A Turn prompt has no other RPC guard: if the native process stays alive but
// makes no observable progress (deadlock, stalled upstream gateway), the Turn
// would otherwise hang until the Host reclaims an idle Session after its
// default 10-minute inactive timer (`IDLE_RELEASE_TIMEOUT_MINUTES_DEFAULT = 10`).
// Other RPCs carry 5–30s guards. This idle guard resets on meaningful Turn
// progress (nonblank text/thought deltas, tool or subagent changes, and
// interaction progress), so a long Turn that keeps working is not failed.
const PROMPT_IDLE_TIMEOUT_MS = 10 * 60_000;
const REALTIME_KINDS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
]);
const TOOL_PROGRESS_FIELDS = [
  "name",
  "title",
  "kind",
  "status",
  "content",
  "locations",
  "rawInput",
  "rawOutput",
] as const;

function hasProgressText(content: unknown): boolean {
  const value = record(content);
  return value?.type === "text" && typeof value.text === "string" && value.text.trim() !== "";
}

function toolProgressSnapshot(tool: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(TOOL_PROGRESS_FIELDS.map((field) => [field, tool[field]]));
}

class IdleTimer {
  readonly #expired: Promise<never>;
  #reject!: (error: MiniMaxError) => void;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly timeoutMs: number,
    readonly makeError: () => MiniMaxError,
  ) {
    this.#expired = new Promise<never>((_, reject) => {
      this.#reject = reject;
    });
  }

  get expired(): Promise<never> {
    return this.#expired;
  }

  reset(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#reject(this.makeError()), this.timeoutMs);
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
const CANCELLED_PERMISSION = { outcome: { outcome: "cancelled" } } as const;
// Upper bound on remembered message/tool/questionnaire notification IDs. The
// set only deduplicates late notifications, so the oldest entries may be
// evicted once the cap is reached without affecting the live Turn.
export const MAX_PAST_NOTIFICATIONS = 4_096;

/** Remember a notification ID, evicting the oldest entry if the cap is full. */
export function rememberPastNotification(remembered: Set<string>, key: string): void {
  if (remembered.has(key)) return;
  if (remembered.size >= MAX_PAST_NOTIFICATIONS) {
    const oldest = remembered.keys().next().value;
    if (oldest !== undefined) remembered.delete(oldest);
  }
  remembered.add(key);
}
// MiniMax Code 0.7.1 直接在 ACP 中处理这些命令，不创建 journal Turn。
const LOCAL_COMMAND_PROMPT = /^\/(?:help|status|doctor|context|skills|usage|compact)(?:\s|$)/u;

type NativeObservation = { sessionId: string; event: MiniMaxSessionObservation };

type Turn = {
  id: TurnStartCommand["turnId"];
  commandItemId?: HostItemId;
  messageIds: Set<string>;
  segmentMessageIds: Set<string>;
  noticeCount: number;
  questionnaireCalls: Map<string, string>;
  submittedQuestionnaires: Set<string>;
  items: Map<string, HostItemSnapshot>;
  tools: Map<string, Record<string, unknown>>;
  settled?: boolean;
  cancel?: Promise<void>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  idle?: IdleTimer | undefined;
  done?: Promise<void>;
};
export interface MiniMaxSessionOptions {
  readonly promptIdleTimeoutMs?: number;
}
type PendingInteraction = {
  interaction: HostInteraction;
  respond: (response: HostInteractionResponse) => void | Promise<void>;
  responding?: boolean;
  cancel: () => void;
};
type CommandResult =
  | { turnId: TurnStartCommand["turnId"] }
  | { cancellationRequested: true }
  | { accepted: true }
  | { completed: true };

export class MiniMaxSession implements HarnessSession {
  readonly harnessId = HARNESS_ID;
  initialUsage: HostUsage | null = null;
  readonly #commandCatalog = new LiveHarnessCommandCatalog({
    idPrefix: `${HARNESS_ID}:live:`,
    builtIns: { commands: [] },
  });
  #commands: HarnessCommandCatalog = { commands: [], source: "static" };
  readonly commands: HarnessCommandCapability = {
    list: async () => ({ ok: true, value: this.#commands }),
    execute: async ({ turnId, commandId, arguments: args }) => {
      const text = this.#commandCatalog.promptFor(commandId, args?.text);
      if (text === null)
        return failure(new MiniMaxError("invalidRequest", "Unknown MiniMax Code command"));
      return this.execute({ type: "turn.start", turnId, input: [{ type: "text", text }] });
    },
  };
  readonly #output = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#output.outputs;
  readonly #transport: AcpTransport;
  readonly #subagents = new MiniMaxSubagents((event) => this.#event(event));
  readonly #interactions = new Map<string, PendingInteraction>();
  readonly #pastNotifications = new Set<string>();
  #configuration = new Configuration(undefined);
  #pendingConfigOptions: SessionConfigOption[] | undefined;
  #opening = true;
  #newSessionObservations: NativeObservation[] | undefined;
  #sessionId?: string;
  #nativeRef?: NativeSessionRef;
  #kind: "create" | "resume" = "create";
  #hasDurableHistory = false;
  #active: Turn | undefined;
  #configuring = false;
  #configUnsupported = false;
  #closeSession = false;
  #closing?: Promise<void>;
  #fault?: MiniMaxError;
  readonly #promptIdleTimeoutMs: number;

  constructor(
    readonly cwd: string,
    readonly root: string,
    invocation: Invocation,
    env: NodeJS.ProcessEnv,
    readonly onClose: () => void,
    options: MiniMaxSessionOptions = {},
  ) {
    this.#promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? PROMPT_IDLE_TIMEOUT_MS;
    const handler: Client = {
      sessionUpdate: (params) => this.#update(params),
      extNotification: (method, params) => {
        if (method === DELEGATION_UPDATE && this.#sessionId && !this.#closing && !this.#fault) {
          const turn = this.#active;
          const activeTurnId = turn && !turn.settled ? turn.id : undefined;
          if (this.#subagents.observe(this.#sessionId, params, activeTurnId) && turn)
            this.#progress(turn);
        }
      },
      requestPermission: (params) => this.#permission(params),
      unstable_createElicitation: (params) => this.#question(params),
    };
    this.#transport = new AcpTransport(invocation, cwd, env, handler, (error) => {
      this.#fault = error;
      this.#closeInteractions();
      if (!this.#active) this.#finishFault();
    });
  }

  childCreatedAtMs(parent: string, child: string): number | undefined {
    if (!this.#closing && !this.#fault && parent === this.#sessionId) {
      return this.#subagents.childCreatedAtMs(child);
    }
  }

  get initialState() {
    return this.#state();
  }
  get capabilities() {
    return capabilities(this.#configuration);
  }
  modelCatalog() {
    return this.#configuration.catalog;
  }

  async initialize(
    version: string,
    input: Extract<OpenSessionInput, { kind: "create" | "resume" }>,
  ): Promise<void> {
    const initialized = await this.#transport.initialize(version);
    this.#closeSession = initialized.agentCapabilities?.sessionCapabilities?.close != null;
    if (input.kind === "resume") {
      this.#kind = "resume";
      if (initialized.agentCapabilities?.loadSession !== true)
        throw new MiniMaxError("unsupported", "MiniMax Code does not advertise Session load");
      const id = validateSessionRef(input.nativeRef, this.root);
      validateKnownTurns(readHistory(this.root, this.cwd, id), input.knownTurnRefs ?? []);
      this.#sessionId = id;
      const response = await this.#transport.rpc(
        this.#transport.connection.loadSession({ sessionId: id, cwd: this.cwd, mcpServers: [] }),
        30_000,
      );
      this.#configuration = new Configuration(response?.configOptions);
      this.#nativeRef = input.nativeRef;
    } else if (!input.prewarm) {
      await this.#create(input);
    } else {
      this.#prewarmInput = input;
    }
    this.#opening = false;
  }

  #prewarmInput: CreateSessionInput | undefined;

  async #create(input: CreateSessionInput): Promise<void> {
    const observations: NativeObservation[] = [];
    this.#newSessionObservations = observations;
    let response;
    try {
      response = await this.#transport.rpc(
        this.#transport.connection.newSession({ cwd: this.cwd, mcpServers: [] }),
        30_000,
      );
      if (!nativeId(response?.sessionId))
        throw new MiniMaxError("protocolError", "MiniMax Code did not return a Session ID");
      sessionRef(response.sessionId, this.root);
      this.#sessionId = response.sessionId;
    } finally {
      this.#newSessionObservations = undefined;
    }
    for (const { sessionId, event } of observations) {
      if (sessionId === this.#sessionId) this.#observe(event);
    }
    this.#configuration = new Configuration(response.configOptions);
    const pending = this.#pendingConfigOptions;
    this.#pendingConfigOptions = undefined;
    // The create response is authoritative; an earlier prewarm notice must not
    // override it, or the equality short-circuit in #setConfiguration skips the
    // native set_config_option RPC (including unattended-full-access).
    if (!response.configOptions?.length && pending) {
      this.#configuration = new Configuration(pending);
      if (this.#configUnsupported) this.#configuration.disableWrites();
    }
    if (input.model)
      await this.#setConfiguration(
        "model",
        this.#configuration.select("model", input.model),
        false,
      );
    if (input.thinkingOptionId)
      await this.#setConfiguration(
        "thinkingEffort",
        this.#configuration.select("thinkingEffort", input.thinkingOptionId),
        false,
      );
    if (input.permissionModeId)
      await this.#setConfiguration(
        "permissionMode",
        this.#configuration.select("permissionMode", input.permissionModeId),
        false,
      );
    if (input.executionPolicy === "unattended-full-access") {
      if (!this.#configuration.permissionModes?.modes.some(({ id }) => id === BYPASS_PERMISSIONS))
        throw new MiniMaxError(
          "unsupported",
          "MiniMax Code does not advertise bypassPermissions for unattended execution",
        );
      await this.#setConfiguration("permissionMode", BYPASS_PERMISSIONS, false);
      if (this.#configuration.state.effectivePermissionModeId !== BYPASS_PERMISSIONS)
        throw new MiniMaxError(
          "unsupported",
          "MiniMax Code did not confirm bypassPermissions for unattended execution",
        );
    }
    // A delegated Thread needs the native identity immediately, while an
    // interactive Session keeps waiting for verified durable history so a
    // zero-history Session is never exposed as resumable.
    if (input.executionPolicy === "unattended-full-access") {
      this.#nativeRef = sessionRef(this.#sessionId, this.root);
    }
  }

  #state() {
    return {
      ...this.#configuration.state,
      ...(this.#nativeRef ? { nativeRef: this.#nativeRef } : {}),
    };
  }
  #event(event: HostEvent): void {
    this.#output.emit({ kind: "event", event });
  }
  #stateChanged() {
    this.#event({ type: "session.state.changed", state: this.#state() });
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    try {
      const snapshot = this.#nativeRef
        ? readHistory(this.root, this.cwd, this.#nativeRef.nativeSessionId)
        : { turns: [] };
      if (snapshot.turns.length) this.#hasDurableHistory = true;
      return { ok: true, value: { ...snapshot, state: this.#state() } };
    } catch (error) {
      // Only a freshly created Session with no confirmed durable history may treat
      // sessionNotFound as an empty Thread. Resumed or previously persisted Sessions
      // must keep reporting a missing history so callers never clear Turn mappings.
      if (
        this.#kind === "create" &&
        !this.#hasDurableHistory &&
        error instanceof MiniMaxError &&
        error.code === "sessionNotFound"
      )
        return { ok: true, value: { turns: [], state: this.#state() } };
      return failure(error);
    }
  }

  execute(
    command: Extract<HostCommand, { type: "turn.start" }>,
  ): Promise<HarnessResult<{ turnId: TurnStartCommand["turnId"] }>>;
  execute(
    command: Extract<HostCommand, { type: "turn.cancel" }>,
  ): Promise<HarnessResult<{ cancellationRequested: true }>>;
  execute(
    command: Extract<HostCommand, { type: "turn.steer" | "interaction.respond" }>,
  ): Promise<HarnessResult<{ accepted: true }>>;
  execute(
    command: Extract<
      HostCommand,
      { type: "model.select" | "thinking.select" | "permissionMode.select" }
    >,
  ): Promise<HarnessResult<{ completed: true }>>;
  async execute(command: HostCommand): Promise<HarnessResult<CommandResult>> {
    try {
      if (this.#fault) throw this.#fault;
      if (this.#closing) throw new MiniMaxError("invalidState", "MiniMax Code Session is closed");
      switch (command.type) {
        case "turn.start":
          return { ok: true, value: await this.#start(command) };
        case "turn.steer":
          throw new MiniMaxError("unsupported", "MiniMax Code does not support Turn steering");
        case "turn.cancel": {
          const active = this.#active;
          if (active?.id !== command.turnId || active.settled)
            throw new MiniMaxError("invalidState", "MiniMax Code Turn is not active");
          await this.#cancel(active);
          return { ok: true, value: { cancellationRequested: true } };
        }
        case "interaction.respond": {
          const pending = this.#interactions.get(command.interactionId);
          if (!pending)
            throw new MiniMaxError("invalidState", "MiniMax Code Interaction is not active");
          const { interaction } = pending;
          const { response } = command;
          const error =
            interaction.type === "approval" && response.type === "approval"
              ? validateHostApprovalResponse(interaction, response)
              : interaction.type === "question" && response.type === "question"
                ? validateHostQuestionResponse(interaction, response)
                : nativeError(
                    new MiniMaxError(
                      "invalidRequest",
                      "MiniMax Code Interaction response type does not match",
                    ),
                  );
          if (error) return { ok: false, error };
          if (pending.responding)
            throw new MiniMaxError(
              "sessionBusy",
              "MiniMax Code Interaction response is in progress",
            );
          pending.responding = true;
          try {
            const active = this.#active;
            if (active && active.id === interaction.turnId) this.#progress(active);
            const delivery = pending.respond(response);
            if (delivery) await delivery;
            if (this.#interactions.get(interaction.interactionId) !== pending)
              throw new MiniMaxError(
                "invalidState",
                "MiniMax Code Interaction is no longer active",
              );
            this.#closeInteraction(interaction, "responded");
            if (active && active.id === interaction.turnId) this.#progress(active);
            return { ok: true, value: { accepted: true } };
          } finally {
            pending.responding = false;
          }
        }
        case "model.select":
          await this.#setConfiguration("model", this.#configuration.select("model", command.model));
          break;
        case "thinking.select":
          await this.#setConfiguration(
            "thinkingEffort",
            this.#configuration.select("thinkingEffort", command.thinkingOptionId),
          );
          break;
        case "permissionMode.select":
          await this.#setConfiguration(
            "permissionMode",
            this.#configuration.select("permissionMode", command.permissionModeId),
          );
          break;
      }
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return failure(error);
    }
  }

  async #setConfiguration(
    id: "model" | "thinkingEffort" | "permissionMode",
    value: string,
    emit = true,
  ): Promise<void> {
    if (!this.#sessionId)
      throw new MiniMaxError(
        "unsupported",
        "MiniMax Code has no active native Session configuration",
      );
    if (this.#active || this.#configuring)
      throw new MiniMaxError(
        "sessionBusy",
        "MiniMax Code is already performing a Session operation",
      );
    if (this.#configuration.current(id) === value) return;
    const sessionId = this.#sessionId;
    const setOption = (wireValue: string) =>
      this.#transport.rpc(
        this.#transport.connection.setSessionConfigOption({
          sessionId,
          configId: id,
          value: wireValue,
        }),
        30_000,
      );
    this.#configuring = true;
    try {
      let appliedValue = value;
      const fallback = id === "model" ? this.#configuration.modelVariantFallback(value) : undefined;
      const response = await setOption(value).catch((error: unknown) => {
        if (
          fallback &&
          error instanceof RequestError &&
          error.code === -32603 &&
          record(error.data)?.details === "Invalid model reasoning"
        ) {
          appliedValue = fallback;
          return setOption(fallback);
        }
        throw error;
      });
      if (!Array.isArray(response?.configOptions))
        throw new MiniMaxError("protocolError", "Missing MiniMax Code configuration confirmation");
      this.#configuration = new Configuration(response.configOptions);
      if (emit) this.#stateChanged();
      if (this.#configuration.current(id) !== appliedValue)
        throw new MiniMaxError(
          "invalidState",
          "MiniMax Code did not apply the requested configuration",
        );
    } catch (error) {
      if (nativeError(error).code === "unsupported") {
        this.#configUnsupported = true;
        this.#configuration.disableWrites();
        if (emit) this.#stateChanged();
      } else if (
        error instanceof MiniMaxError &&
        (error.code === "unavailable" || error.code === "protocolError")
      ) {
        this.#transport.fault(error);
      }
      throw error;
    } finally {
      this.#configuring = false;
    }
  }

  async #start(command: TurnStartCommand): Promise<{ turnId: TurnStartCommand["turnId"] }> {
    if (this.#active || this.#creating || this.#configuring)
      throw new MiniMaxError(
        "sessionBusy",
        "MiniMax Code is already performing a Session operation",
      );
    if (!command.input.length || !command.input.some(({ text }) => text.trim()))
      throw new MiniMaxError("invalidRequest", "MiniMax Code needs nonempty text input");
    if (this.#prewarmInput) {
      const input = this.#prewarmInput;
      this.#prewarmInput = undefined;
      try {
        await this.#createForStart(input);
      } catch (error) {
        this.#transport.fault(
          new MiniMaxError(nativeError(error).code, nativeError(error).message),
        );
        throw error;
      }
      this.#stateChanged();
    }
    const sessionId = this.#sessionId;
    if (!sessionId || this.#closing || this.#fault)
      throw new MiniMaxError("invalidState", "MiniMax Code Session is not available");
    const turn: Turn = {
      id: command.turnId,
      ...(command.input.length === 1 && LOCAL_COMMAND_PROMPT.test(command.input[0]?.text ?? "")
        ? { commandItemId: itemId("agentMessage", `command:${command.turnId}`) }
        : {}),
      messageIds: new Set(),
      segmentMessageIds: new Set(),
      noticeCount: 0,
      questionnaireCalls: new Map(),
      submittedQuestionnaires: new Set(),
      items: new Map(),
      tools: new Map(),
    };
    this.#active = turn;
    this.#event({ type: "turn.started", turnId: turn.id });
    turn.done = this.#run(turn, sessionId, command.input);
    return { turnId: turn.id };
  }

  #creating = false;
  async #createForStart(input: CreateSessionInput): Promise<void> {
    this.#creating = true;
    try {
      await this.#create(input);
    } finally {
      this.#creating = false;
    }
  }

  async #run(turn: Turn, sessionId: string, prompt: TurnStartCommand["input"]): Promise<void> {
    let outcome: TurnOutcome;
    let metadata: unknown;
    let before: Set<string> | undefined;
    try {
      before = readTurnIds(this.root, this.cwd, sessionId);
    } catch (error) {
      if (error instanceof MiniMaxError && error.code === "sessionNotFound") before = new Set();
      // Without a verified baseline, use only the ACP message/Question identity path.
    }
    let idle: IdleTimer | undefined;
    try {
      idle = new IdleTimer(
        this.#promptIdleTimeoutMs,
        () => new AcpRequestTimeoutError(this.#transport.stderrTail || undefined),
      );
      turn.idle = idle;
      idle.reset();
      const response = await Promise.race([
        this.#transport.rpc(this.#transport.connection.prompt({ sessionId, prompt })),
        idle.expired,
      ]);
      metadata = response?._meta;
      switch (response?.stopReason) {
        case "end_turn":
          outcome = { status: "succeeded" };
          break;
        case "cancelled":
          outcome = { status: "cancelled" };
          break;
        case "refusal":
        case "max_tokens":
        case "max_turn_requests":
          outcome = {
            status: "failed",
            error: nativeError(
              new MiniMaxError("nativeFailure", `MiniMax Code stopped: ${response.stopReason}`),
            ),
          };
          break;
        default:
          outcome = {
            status: "failed",
            error: nativeError(
              new MiniMaxError("protocolError", "Unrecognized MiniMax Code Prompt stop reason"),
            ),
          };
      }
    } catch (error) {
      if (error instanceof AcpRequestTimeoutError) this.#transport.fault(error);
      outcome = { status: "failed", error: nativeError(error) };
    } finally {
      idle?.clear();
      if (turn.idle === idle) turn.idle = undefined;
    }
    turn.settled = true;
    for (const id of turn.messageIds)
      rememberPastNotification(this.#pastNotifications, `message:${id}`);
    for (const id of turn.tools.keys())
      rememberPastNotification(this.#pastNotifications, `tool:${id}`);
    for (const id of turn.questionnaireCalls.keys())
      rememberPastNotification(this.#pastNotifications, `questionnaire:${id}`);
    clearTimeout(turn.cancelTimer);
    this.#closeInteractions();
    let nativeTurnRef: NativeTurnRef | undefined;
    // True while correlation could not complete because the native history was
    // still absent or mid-flight, as opposed to definitively ambiguous.
    let historyPending = false;
    const terminal =
      outcome.status === "succeeded"
        ? "completed"
        : outcome.status === "cancelled"
          ? "aborted"
          : "failed";
    try {
      const chain = declaredTurnChain(metadata);
      if (turn.messageIds.size || turn.questionnaireCalls.size) {
        const until = Date.now() + 5_000;
        do {
          try {
            nativeTurnRef = correlatedTurn(
              this.root,
              this.cwd,
              sessionId,
              turn.messageIds,
              turn.questionnaireCalls,
              terminal,
              chain,
            );
          } catch (error) {
            if (!(error instanceof MiniMaxError) || error.code !== "sessionNotFound") throw error;
          }
          if (nativeTurnRef) break;
          // The native ledger/SQLite row has not landed yet (or the Turn row is
          // still incomplete); keep polling rather than treating this as a
          // failed correlation.
          historyPending = true;
          if (Date.now() >= until) break;
          await delay(50);
        } while (true);
      } else if (outcome.status === "failed" && before && this.#transport.pid !== undefined) {
        nativeTurnRef = correlatedFailedTurn(
          this.root,
          this.cwd,
          sessionId,
          before,
          this.#transport.pid,
        );
      }
    } catch (error) {
      if (outcome.status === "succeeded") outcome = { status: "failed", error: nativeError(error) };
    }
    const ephemeral =
      outcome.status === "succeeded" &&
      turn.commandItemId !== undefined &&
      turn.items.has(turn.commandItemId) &&
      !turn.messageIds.size &&
      !turn.tools.size;
    if (outcome.status === "succeeded" && !nativeTurnRef && !ephemeral) {
      outcome = {
        status: "failed",
        error: nativeError(
          new MiniMaxError(
            historyPending ? "unavailable" : "protocolError",
            historyPending
              ? "MiniMax Code durable history has not landed yet; the Turn may be retried"
              : "MiniMax Code completed without a uniquely correlated durable Turn",
          ),
        ),
      };
    }
    if (nativeTurnRef) this.#hasDurableHistory = true;
    if (!this.#nativeRef) {
      try {
        if (nativeTurnRef || readHistory(this.root, this.cwd, sessionId, false).turns.length) {
          this.#hasDurableHistory = true;
          this.#nativeRef = sessionRef(sessionId, this.root);
          this.#stateChanged();
        }
      } catch {
        /* Wait for verified durable history before publishing the Session ref. */
      }
    }
    for (const snapshot of turn.items.values())
      this.#event({ type: "item.completed", turnId: turn.id, snapshot });
    this.#subagents.finish(turn.id);
    this.#active = undefined;
    this.#event({
      type: "turn.completed",
      turnId: turn.id,
      outcome,
      ...(ephemeral ? { ephemeral: true } : {}),
      ...(nativeTurnRef ? { nativeTurnRef } : {}),
    });
    if (this.#fault) this.#finishFault();
  }

  #cancel(turn: Turn): Promise<void> {
    if (turn.settled) return Promise.resolve();
    if (turn.cancel) return turn.cancel;
    turn.idle?.clear();
    turn.idle = undefined;
    turn.cancel = this.#transport.rpc(
      this.#transport.connection.cancel({ sessionId: this.#sessionId! }),
      CANCEL_GRACE_MS,
    );
    this.#closeInteractions();
    turn.cancelTimer = setTimeout(
      () =>
        this.#transport.fault(
          new MiniMaxError("unavailable", "MiniMax Code did not confirm Turn cancellation"),
        ),
      CANCEL_GRACE_MS,
    );
    return turn.cancel;
  }

  #progress(turn: Turn): void {
    if (this.#active === turn && !turn.settled) turn.idle?.reset();
  }

  #update(params: SessionNotification): void {
    try {
      this.#applyUpdate(params);
    } catch {
      this.#transport.fault(
        new MiniMaxError("protocolError", "Invalid MiniMax Code Session update"),
      );
    }
  }

  #onCommandsUpdate(
    commands: Extract<MiniMaxSessionObservation, { type: "commands.update" }>["commands"] | null,
  ): void {
    const catalog = this.#commandCatalog.update(commands);
    this.#commands = {
      source: commands === null ? "static" : "live",
      commands: catalog.commands.map((command) =>
        command.description?.startsWith("[Skill]") ? { ...command, kind: "skill" } : command,
      ),
    };
  }

  #observe(event: MiniMaxSessionObservation): void {
    if (this.#closing || this.#fault) return;
    if (event.type === "commands.update") this.#onCommandsUpdate(event.commands);
    else if (this.#opening) this.initialUsage = event.usage;
    else this.#event({ type: "session.usage.changed", usage: event.usage });
  }

  #applyUpdate(params: SessionNotification): void {
    const update = record(params?.update);
    if (!update || !nativeId(params?.sessionId) || !nativeId(update.sessionUpdate))
      throw new Error();
    const kind = update.sessionUpdate;
    if (kind === "available_commands_update" || kind === "usage_update") {
      if (this.#closing || this.#fault) return;
      if (params.sessionId !== this.#sessionId && !this.#newSessionObservations) return;
      const event = projectMiniMaxSessionObservation(update);
      if (event) {
        if (params.sessionId === this.#sessionId) this.#observe(event);
        else this.#newSessionObservations?.push({ sessionId: params.sessionId, event });
      }
      return;
    }
    if (kind === "config_option_update") {
      if (
        params.update.sessionUpdate !== "config_option_update" ||
        !Array.isArray(params.update.configOptions)
      )
        throw new Error();
      if (this.#sessionId !== undefined && params.sessionId !== this.#sessionId) return;
      if (this.#sessionId === undefined && !this.#active && !this.#nativeRef) {
        // Prewarm Sessions receive the native default configuration before a
        // native Session exists; cache it so the first Turn's create can apply
        // it instead of dropping the update. Once the Session is bound the
        // update is live and must not be replayed over the create response.
        this.#pendingConfigOptions = params.update.configOptions;
        return;
      }
      this.#configuration = new Configuration(params.update.configOptions);
      if (this.#configUnsupported) this.#configuration.disableWrites();
      this.#stateChanged();
      return;
    }
    if (params.sessionId !== this.#sessionId) return;
    if (!REALTIME_KINDS.has(kind)) return;
    const turn = this.#active;
    if (kind === "agent_message_chunk" && update.messageId === undefined) {
      const content = record(update.content);
      const isReplacement =
        content?.type === "text" &&
        typeof content.text === "string" &&
        /^Model replacement: requested .+, served by .+\.$/u.test(content.text);
      if (!turn || turn.settled) {
        if (isReplacement) return;
      } else if (turn.commandItemId || isReplacement) {
        const key =
          turn.commandItemId ??
          itemId("modelReplacement", String(++turn.noticeCount) + ":" + turn.id);
        this.#textUpdate(turn, key, "agentMessage", content);
        if (hasProgressText(content)) this.#progress(turn);
        return;
      }
    }
    const textKind = kind === "agent_message_chunk" || kind === "agent_thought_chunk";
    const id = textKind ? update.messageId : update.toolCallId;
    if (!nativeId(id)) throw new Error();
    const notificationKey = `${textKind ? "message" : "tool"}:${id}`;
    const requestId =
      kind === "tool_call_update" && update.status === "completed"
        ? questionnaireRequestId(update.rawOutput)
        : undefined;
    if (!turn || turn.settled) {
      rememberPastNotification(this.#pastNotifications, notificationKey);
      if (requestId)
        rememberPastNotification(this.#pastNotifications, `questionnaire:${requestId}`);
      return;
    }
    // A fresh ask_user or task call can reuse the model's tool ID. Their native request / child IDs are independent.
    const toolName = kind === "tool_call" ? update.name : turn.tools.get(id)?.name;
    const reusedNativeTool = !textKind && (toolName === "ask_user" || toolName === "task");
    if (this.#pastNotifications.has(notificationKey) && !reusedNativeTool) return;
    if (textKind) {
      if (!turn.messageIds.has(id)) turn.segmentMessageIds.add(id);
      turn.messageIds.add(id);
      const type = kind === "agent_message_chunk" ? "agentMessage" : "reasoning";
      this.#textUpdate(turn, itemId(type, id), type, update.content);
      if (hasProgressText(update.content)) this.#progress(turn);
      return;
    }
    const previous = turn.tools.get(id);
    const current = { ...previous, ...update };
    turn.tools.set(id, current);
    const toolChanged =
      previous === undefined ||
      !isDeepStrictEqual(toolProgressSnapshot(previous), toolProgressSnapshot(current));
    let subagentChanged = false;
    if (kind === "tool_call_update" && previous?.name === "task") {
      subagentChanged = this.#subagents.taskResult(turn.id, params.sessionId, current);
    }
    const status = current.status;
    if (
      previous?.name === "ask_user" &&
      requestId &&
      !this.#pastNotifications.has(`questionnaire:${requestId}`)
    ) {
      const observedCall = turn.questionnaireCalls.get(requestId);
      if (observedCall && observedCall !== id) throw new Error();
      turn.questionnaireCalls.set(requestId, id);
    }
    const outcome: HostItemOutcome =
      status === "failed"
        ? { status: "failed", error: nativeError(undefined) }
        : status === "completed"
          ? { status: "succeeded" }
          : { status: "cancelled" };
    for (const item of toolItems(id, current, this.cwd)) {
      const previousItem = turn.items.get(item.itemId)?.item;
      turn.items.set(item.itemId, { item, outcome });
      if (!previousItem) this.#event({ type: "item.started", turnId: turn.id, item });
      else if (item.type === "toolExecution" && item.output)
        this.#event({
          type: "item.updated",
          turnId: turn.id,
          itemId: item.itemId,
          update: { type: "output.replace", output: item.output },
        });
      else if (item.type === "fileChange")
        this.#event({
          type: "item.updated",
          turnId: turn.id,
          itemId: item.itemId,
          update: { type: "fileChanges.replace", changes: item.changes },
        });
    }
    if (toolChanged || subagentChanged) this.#progress(turn);
  }

  #textUpdate(
    turn: Turn,
    key: HostItemId,
    type: "agentMessage" | "reasoning",
    rawContent: unknown,
  ): void {
    const content = record(rawContent);
    if (content?.type !== "text" || typeof content.text !== "string") throw new Error();
    const previous = turn.items.get(key)?.item;
    if (previous?.type === type) {
      turn.items.set(key, {
        item: { ...previous, text: previous.text + content.text },
        outcome: { status: "succeeded" },
      });
      this.#event({
        type: "item.updated",
        turnId: turn.id,
        itemId: key,
        update: { type: "text.append", text: content.text },
      });
    } else {
      const item = { type, itemId: key, text: content.text } as const;
      turn.items.set(key, { item, outcome: { status: "succeeded" } });
      this.#event({ type: "item.started", turnId: turn.id, item });
    }
  }

  #permission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> | RequestPermissionResponse {
    const turn = this.#active;
    if (
      !turn ||
      turn.settled ||
      this.#closing ||
      turn.cancel ||
      params?.sessionId !== this.#sessionId
    )
      return CANCELLED_PERMISSION;
    if (!Array.isArray(params.options) || !nativeId(params.toolCall?.toolCallId)) {
      this.#transport.fault(
        new MiniMaxError("protocolError", "Invalid MiniMax Code Approval request"),
      );
      return CANCELLED_PERMISSION;
    }
    const actions: HostApprovalInteraction["actions"] = [];
    const used = new Set<string>();
    for (const option of params.options) {
      if (!nativeId(option?.optionId) || !nativeId(option?.name) || used.has(option.optionId)) {
        this.#transport.fault(
          new MiniMaxError("protocolError", "Invalid MiniMax Code Approval options"),
        );
        return CANCELLED_PERMISSION;
      }
      used.add(option.optionId);
      let effect: HostApprovalEffect;
      switch (option.kind) {
        case "allow_once":
          effect = "allowOnce";
          break;
        case "allow_always":
          effect = "allowAlways";
          break;
        case "reject_once":
        case "reject_always":
          effect = "deny";
          break;
        default:
          continue;
      }
      actions.push({ id: option.optionId, label: option.name, effect });
    }
    if (!actions.length) return CANCELLED_PERMISSION;
    this.#progress(turn);
    const interactionId = hostInteractionIdSchema.parse(randomUUID());
    const interaction: HostApprovalInteraction = {
      type: "approval",
      interactionId,
      turnId: turn.id,
      title: nativeId(params.toolCall.title)
        ? params.toolCall.title
        : "MiniMax Code requests permission",
      subject: { type: "nativeAction" },
      actions,
    };
    return new Promise((resolve) => {
      this.#addInteraction({
        interaction,
        respond: (response) => {
          if (response.type === "approval")
            resolve({ outcome: { outcome: "selected", optionId: response.actionId } });
        },
        cancel: () => resolve(CANCELLED_PERMISSION),
      });
    });
  }

  async #waitForQuestionnaire(turn: Turn, sessionId: string, signal: AbortSignal): Promise<string> {
    const deadline = performance.now() + QUESTION_READY_MS;
    // MiniMax Code 0.7.1 can queue a reply it cannot admit while the original Turn is active.
    // The request ID arrives in a separate tool update, sometimes after the form request.
    for (;;) {
      signal.throwIfAborted();
      const calls = [...turn.questionnaireCalls].filter(
        ([id]) => !turn.submittedQuestionnaires.has(id),
      );
      if (calls.length > 1)
        throw new MiniMaxError("protocolError", "MiniMax Code Questionnaire identity is ambiguous");
      const [call] = calls;
      if (call) {
        try {
          const ready = correlatedTurn(
            this.root,
            this.cwd,
            sessionId,
            turn.segmentMessageIds,
            new Map([call]),
            "completed",
          );
          if (ready) return call[0];
        } catch (error) {
          if (!(error instanceof MiniMaxError) || error.code !== "sessionNotFound") throw error;
        }
      }
      // A delayed timer can wake after ingress becomes ready and the deadline has passed.
      if (performance.now() >= deadline) break;
      await delay(25);
    }
    signal.throwIfAborted();
    throw new MiniMaxError(
      "unavailable",
      "MiniMax Code did not confirm it was ready for the Question response",
    );
  }

  #question(
    params: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> | CreateElicitationResponse {
    const turn = this.#active;
    const sessionId = this.#sessionId;
    if (
      !turn ||
      turn.settled ||
      this.#closing ||
      turn.cancel ||
      !sessionId ||
      !params ||
      !("sessionId" in params) ||
      params.sessionId !== sessionId
    )
      return { action: "cancel" };
    const fields = questionnaire(params);
    if (
      !fields ||
      [...this.#interactions.values()].some(({ interaction }) => interaction.type === "question")
    )
      return { action: "decline" };
    this.#progress(turn);
    const abort = new AbortController();
    const interaction: HostQuestionInteraction = {
      type: "question",
      interactionId: hostInteractionIdSchema.parse(randomUUID()),
      turnId: turn.id,
      title: nativeId(params.message) ? params.message : "MiniMax Code needs your input",
      questions: fields.map(({ question }) => question),
    };
    return new Promise((resolve) => {
      this.#addInteraction({
        interaction,
        respond: async (response) => {
          if (response.type !== "question") return;
          const answer = questionnaireResponse(fields, response);
          if (answer.action === "accept") {
            const requestId = await this.#waitForQuestionnaire(turn, sessionId, abort.signal);
            abort.signal.throwIfAborted();
            turn.submittedQuestionnaires.add(requestId);
            turn.segmentMessageIds.clear();
          }
          resolve(answer);
        },
        cancel: () => {
          abort.abort(
            new MiniMaxError("invalidState", "MiniMax Code Question is no longer active"),
          );
          resolve({ action: "cancel" });
        },
      });
    });
  }

  #addInteraction(pending: PendingInteraction): void {
    this.#interactions.set(pending.interaction.interactionId, pending);
    this.#output.emit({ kind: "interaction", interaction: pending.interaction });
  }

  #closeInteraction(interaction: HostInteraction, reason: InteractionClosedEvent["reason"]): void {
    const { interactionId, turnId } = interaction;
    this.#interactions.delete(interactionId);
    this.#event({ type: "interaction.closed", interactionId, turnId, reason });
  }

  #closeInteractions(): void {
    for (const pending of this.#interactions.values()) {
      pending.cancel();
      this.#closeInteraction(pending.interaction, "cancelled");
    }
  }

  #finishFault(): void {
    if (this.#fault) this.#event({ type: "session.faulted", error: nativeError(this.#fault) });
    void this.close();
  }

  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#onCommandsUpdate(null);
    const turn = this.#active;
    if (turn && !this.#fault) await this.#cancel(turn).catch(() => {});
    if (turn) await turn.done;
    this.#closeInteractions();
    this.#subagents.close();
    await this.#transport.close(this.#closeSession ? this.#sessionId : undefined);
    this.#output.end();
    this.onClose();
  }
}
