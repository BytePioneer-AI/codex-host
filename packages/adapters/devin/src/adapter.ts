import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  HarnessOutputChannel,
  sanitizeDiagnosticTail,
  type HarnessAdapter,
  type HarnessAuthCapability,
  type HarnessError,
  type HarnessInspection,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionState,
  type HostCommand,
  type HostThreadSnapshot,
  type InspectHarnessInput,
  type OpenSessionInput,
  type TurnOutcome,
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
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import {
  canonicalDevinThinkingOptionId,
  decodeDevinThinkingValue,
  devinCapabilities,
  devinCatalog,
  devinConfigurationState,
  devinThinking,
  devinModels,
  normalizeStoredDevinModelRef,
  normalizeStoredDevinThinkingOptionId,
  devinModes,
  devinNativeModel,
} from "./models.js";
import {
  DevinTransport,
  DevinTransportError,
  type DevinSessionInfo,
  type DevinTransportOptions,
} from "./transport.js";
import { listDevinSessionCandidates, resolveDevinSessionCandidate } from "./import.js";
import { DevinTurnOutput, devinPromptTurnKey, devinSnapshot } from "./projection.js";
import { DevinInteractions } from "./interactions.js";
import { DevinAccountQuota } from "./account-usage.js";
import { createDevinAuth, type DevinAuthController } from "./auth.js";
import {
  DevinHistoryError,
  assertDevinCheckpointOwner,
  deriveDevinHistory,
  devinAddedPromptKey,
  devinCheckpoint,
  devinHistorySteps,
  readDevinHistory,
  type DevinHistoryInput,
  type DevinHistoryStep,
} from "./history.js";

export interface DevinAdapterOptions {
  environment?: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  command?: string;
  timeoutMs?: number;
}
export function devinError(error: unknown): HarnessError {
  const message = sanitizeDiagnosticTail(
    error instanceof Error ? error.message : "Devin operation failed",
  );
  if (error instanceof DevinHistoryError)
    return { code: error.code, message, retryable: error.code === "sessionBusy" };
  if (error instanceof DevinTransportError) return { code: error.code, message, retryable: false };
  const code = /not installed/iu.test(message)
    ? "notInstalled"
    : /auth|not logged in|login|unauthorized|credential/iu.test(message)
      ? "authenticationRequired"
      : /session not found/iu.test(message)
        ? "sessionNotFound"
        : /already open in another process/iu.test(message)
          ? "sessionBusy"
          : /exited|closed/iu.test(message)
            ? "processExited"
            : "protocolError";
  return { code, message, retryable: false };
}
function rejected(code: HarnessError["code"], message: string): { ok: false; error: HarnessError } {
  return { ok: false, error: { code, message, retryable: false } };
}
const openingSessions = new WeakSet<DevinSession>();
export class DevinAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredDevinModelRef;
  readonly normalizeStoredThinkingOptionId = normalizeStoredDevinThinkingOptionId;
  readonly harnessId = harnessIdSchema.parse("devin");
  readonly auth: HarnessAuthCapability;
  readonly #auth: DevinAuthController;
  readonly sessionImport = {
    listCandidates: () => this.#listImportCandidates(),
    resolveCandidate: (nativeSessionId: string) => this.#resolveImportCandidate(nativeSessionId),
  };
  readonly #sessions = new Set<DevinSession>();
  readonly #probes = new Set<DevinTransport>();
  readonly #inspections = new Map<string, Promise<HarnessInspection>>();
  readonly #inspectionTasks = new Set<Promise<HarnessInspection>>();
  #closed = false;
  #closePromise: Promise<void> | undefined;
  readonly #accountQuota: DevinAccountQuota;
  constructor(readonly options: DevinAdapterOptions = {}) {
    this.#auth = createDevinAuth({
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      onAuthChanged: () => {
        this.#inspections.clear();
        this.#accountQuota.invalidate();
      },
    });
    this.auth = this.#auth;
    this.#accountQuota = new DevinAccountQuota({
      environment: options.environment ?? process.env,
      resolveEnvironment: () =>
        this.#auth.resolveEnvironment(this.options.environment ?? process.env),
    });
  }
  inspectAccount() {
    return this.#closed ? Promise.resolve(null) : this.#accountQuota.inspect();
  }
  credits() {
    return this.#accountQuota.credits();
  }
  refreshCredits() {
    return this.#accountQuota.refresh();
  }
  transportOptions(cwd: string, environment?: NodeJS.ProcessEnv): DevinTransportOptions {
    return {
      cwd: path.resolve(cwd),
      environment: { ...(this.options.environment ?? process.env), ...environment },
      ...(this.options.command ? { command: this.options.command } : {}),
      ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
    };
  }
  async #resolveTransportOptions(
    cwd: string,
    environment?: NodeJS.ProcessEnv,
  ): Promise<DevinTransportOptions> {
    const resolvedEnvironment = await this.#auth.resolveEnvironment(
      this.options.environment ?? process.env,
      environment,
    );
    return {
      cwd: path.resolve(cwd),
      environment: resolvedEnvironment,
      ...(this.options.command ? { command: this.options.command } : {}),
      ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
    };
  }
  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed)
      return {
        status: "unavailable",
        error: { code: "unavailable", message: "Devin adapter is closed", retryable: false },
      };
    const cwd = path.resolve(input.cwd ?? process.cwd());
    // Status-only observations must not replace the selected Harness's full catalog.
    const key = input.purpose === "availability" ? JSON.stringify([cwd, input.purpose]) : cwd;
    if (input.refresh) {
      this.#inspections.clear();
    } else {
      const current = this.#inspections.get(key);
      if (current) return current;
    }
    const result = (async (): Promise<HarnessInspection> => {
      if (input.purpose === "availability") {
        try {
          return await this.#withProbeConnection(async (transport) => {
            // Listing validates the native connection without creating or loading a Session.
            await transport.listSessions();
            return {
              status: "ready",
              catalog: { models: [], thinkingOptions: [] },
              capabilities: {
                configuration: {
                  selectModel: false,
                  selectThinkingOption: false,
                  selectPermissionMode: false,
                  permissionModeScope: "live",
                },
                history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
              },
            };
          }, cwd);
        } catch (error) {
          const failure = devinError(error);
          return {
            status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
            error: failure,
          };
        }
      }
      let transport: DevinTransport | undefined;
      try {
        transport = new DevinTransport(await this.#resolveTransportOptions(cwd));
        const info = await transport.open();
        return {
          status: "ready",
          catalog: devinCatalog(info),
          capabilities: devinCapabilities(info),
          permissionModes: devinModes(info),
        };
      } catch (error) {
        const failure = devinError(error);
        return {
          status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
          error: failure,
        };
      } finally {
        await transport?.close().catch(() => undefined);
      }
    })();
    // Keep results, including failures, until explicit refresh or Adapter shutdown.
    this.#inspections.set(key, result);
    this.#inspectionTasks.add(result);
    void result.finally(() => this.#inspectionTasks.delete(result)).catch(() => undefined);
    return result;
  }
  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return rejected("invalidState", "Devin adapter is closed");
    if (input.kind === "resume" && input.nativeRef.harnessId !== this.harnessId)
      return rejected("invalidRequest", "Session belongs to another Harness");
    if (
      input.kind === "create" &&
      input.executionPolicy === "unattended-full-access" &&
      input.permissionModeId !== undefined &&
      input.permissionModeId !== "bypass"
    )
      return rejected("invalidRequest", "unattended-full-access requires Devin bypass mode");
    let transport: DevinTransport | undefined;
    let session: DevinSession | undefined;
    try {
      let info: DevinSessionInfo;
      if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
        ({ transport, info } = await this.#derive(input));
      } else {
        const options = await this.#resolveTransportOptions(input.cwd, input.environment);
        transport = new DevinTransport(options);
        info = await transport.open(
          input.kind === "resume" ? input.nativeRef.nativeSessionId : undefined,
        );
      }
      if (input.kind === "resume") {
        const sessionId = transport.sessionId;
        const known = new Set(
          devinSnapshot(transport.sessionId, transport.replay).turns.map(
            (turn) => turn.nativeTurnRef.nativeTurnKey,
          ),
        );
        if (
          input.knownTurnRefs?.some(
            (ref) =>
              ref.harnessId !== this.harnessId ||
              ref.nativeSessionId !== sessionId ||
              !known.has(ref.nativeTurnKey),
          )
        )
          throw new Error("Saved Devin turn identity no longer exists in native history");
      }
      const openedSession = new DevinSession(
        transport,
        info,
        () => {
          this.#sessions.delete(openedSession);
        },
        input.kind === "create",
      );
      openingSessions.add(openedSession);
      session = openedSession;
      if ("model" in input && input.model) {
        const selected = await session.execute({ type: "model.select", model: input.model });
        if (!selected.ok) throw new DevinHistoryError(selected.error.code, selected.error.message);
      }
      if ("thinkingOptionId" in input && input.thinkingOptionId) {
        const selected = await session.execute({
          type: "thinking.select",
          thinkingOptionId: input.thinkingOptionId,
        });
        if (!selected.ok) throw new DevinHistoryError(selected.error.code, selected.error.message);
      }
      const permissionModeId =
        ("permissionModeId" in input ? input.permissionModeId : undefined) ??
        (input.kind === "create" && input.executionPolicy === "unattended-full-access"
          ? harnessPermissionModeIdSchema.parse("bypass")
          : undefined);
      if (permissionModeId) {
        const selected = await session.execute({
          type: "permissionMode.select",
          permissionModeId,
        });
        if (!selected.ok) throw new DevinHistoryError(selected.error.code, selected.error.message);
      }
      if (input.kind === "rollbackLastTurn") {
        const state = session.initialState;
        const expectedThinkingOptionId =
          input.thinkingOptionId && canonicalDevinThinkingOptionId(input.thinkingOptionId);
        if (
          (input.model && !isDeepStrictEqual(state.effectiveModel, input.model)) ||
          (input.thinkingOptionId &&
            (!expectedThinkingOptionId ||
              state.effectiveThinkingOptionId !== expectedThinkingOptionId)) ||
          (input.permissionModeId && state.effectivePermissionModeId !== input.permissionModeId)
        )
          throw new Error("Devin rollback did not preserve the requested configuration");
      }
      if (this.#closed)
        throw new DevinHistoryError("invalidState", "Devin adapter closed during session startup");
      openingSessions.delete(openedSession);
      this.#sessions.add(session);
      return { ok: true, value: session };
    } catch (error) {
      const failure = devinError(error);
      try {
        if (session) await session.close();
        else await transport?.close();
      } catch {
        failure.message += "; session resource cleanup failed";
      }
      if ((input.kind === "fork" || input.kind === "rollbackLastTurn") && transport?.sessionId)
        failure.message += `; native child ${transport.sessionId} may remain on disk (safe deletion unavailable)`;
      failure.message = sanitizeDiagnosticTail(failure.message);
      return { ok: false, error: failure };
    }
  }
  async #derive(input: DevinHistoryInput) {
    if (input.sourceRef.harnessId !== this.harnessId)
      throw new DevinHistoryError("invalidRequest", "Session belongs to another Harness");
    const options = await this.#resolveTransportOptions(input.cwd, input.environment);
    const live = [...this.#sessions].find(
      (session) => session.transport.sessionId === input.sourceRef.nativeSessionId,
    );
    if (live) {
      if (!live.transport.nativeHistory)
        throw new DevinHistoryError(
          "unsupported",
          "Devin did not negotiate the native revert extension",
        );
      return live.withHistory(() => deriveDevinHistory(input, live.transport, options));
    }
    const source = new DevinTransport(options);
    let derived: Awaited<ReturnType<typeof deriveDevinHistory>> | undefined;
    let derivationError: unknown;
    try {
      await source.open(input.sourceRef.nativeSessionId, true, true, () =>
        assertDevinCheckpointOwner(input),
      );
      derived = await deriveDevinHistory(input, source, options);
      return derived;
    } catch (error) {
      derivationError = error;
      throw error;
    } finally {
      try {
        await source.close();
      } catch (error) {
        let message = `Releasing temporary Devin source failed: ${devinError(error).message}`;
        if (derivationError) message = `${devinError(derivationError).message}; ${message}`;
        if (derived) {
          try {
            await derived.transport.close();
          } catch {
            message += "; child resource cleanup failed";
          }
          message += `; native child ${derived.transport.sessionId} may remain on disk (safe deletion unavailable)`;
        }
        throw new DevinHistoryError(devinError(derivationError ?? error).code, message);
      }
    }
  }
  /**
   * Run a one-shot read-only query against a fresh `devin acp` process
   * (initialize + session/list, no user Session creation).
   */
  async #withProbeConnection<T>(
    action: (transport: DevinTransport) => Promise<T>,
    cwd = process.cwd(),
  ): Promise<T> {
    if (this.#closed) throw new DevinHistoryError("invalidState", "Devin adapter is closed");
    const transport = new DevinTransport(await this.#resolveTransportOptions(cwd));
    this.#probes.add(transport);
    try {
      await transport.probe();
      if (this.#closed) throw new DevinHistoryError("invalidState", "Devin adapter is closed");
      const result = await action(transport);
      if (this.#closed) throw new DevinHistoryError("invalidState", "Devin adapter is closed");
      return result;
    } catch (error) {
      if (this.#closed) throw new DevinHistoryError("invalidState", "Devin adapter is closed");
      throw error;
    } finally {
      try {
        await transport.close();
      } finally {
        this.#probes.delete(transport);
      }
    }
  }

  async #listImportCandidates() {
    if (this.#closed) return rejected("invalidState", "Devin adapter is closed");
    try {
      const candidates = await this.#withProbeConnection((connection) =>
        listDevinSessionCandidates({ connection }),
      );
      return { ok: true as const, value: candidates };
    } catch (error) {
      return { ok: false as const, error: devinError(error) };
    }
  }

  async #resolveImportCandidate(nativeSessionId: string) {
    if (this.#closed) return rejected("invalidState", "Devin adapter is closed");
    try {
      const source = await this.#withProbeConnection((connection) =>
        resolveDevinSessionCandidate({ connection, nativeSessionId }),
      );
      if (!source)
        return rejected("sessionNotFound", `Devin Session ${nativeSessionId} no longer exists`);
      return { ok: true as const, value: source };
    } catch (error) {
      return { ok: false as const, error: devinError(error) };
    }
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#accountQuota.close();
    this.#closePromise = (async () => {
      await Promise.allSettled([
        ...[...this.#sessions].map((session) => session.close()),
        ...[...this.#probes].map((transport) => transport.close()),
      ]);
      await Promise.allSettled(this.#inspectionTasks);
      this.#inspections.clear();
    })();
    return this.#closePromise;
  }
}

interface DevinActiveTurn {
  command: TurnStartCommand;
  cancelled: boolean;
  phase: "beforePrompt" | "prompting" | "afterPrompt";
  beforePromptCancelled: Promise<undefined>;
  settleBeforePrompt(): void;
  task: Promise<void>;
}

export class DevinSession implements HarnessSession {
  readonly harnessId = harnessIdSchema.parse("devin");
  get capabilities() {
    return devinCapabilities(this.info);
  }
  readonly initialUsage = null;
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #interactions = new DevinInteractions((output) => this.#channel.emit(output));
  readonly #submitted = new Set<string>();
  #active: DevinActiveTurn | undefined;
  #configuring = false;
  #closed = false;
  #fresh: boolean;
  #turns = 0;
  constructor(
    readonly transport: DevinTransport,
    readonly info: DevinSessionInfo,
    readonly onClose: () => void,
    created = true,
  ) {
    this.#fresh = created;
    this.initialState = {
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "devin",
        nativeSessionId: transport.sessionId,
        formatVersion: 1,
      }),
      ...devinConfigurationState(info),
    };
    transport.onConfigOptions = (configOptions) => {
      try {
        this.#applyConfiguration(configOptions);
      } catch (error) {
        this.#channel.emit({
          kind: "event",
          event: { type: "session.faulted", error: devinError(error) },
        });
        void this.close().catch(() => {});
      }
    };
  }
  #applyConfiguration(configOptions: NonNullable<DevinSessionInfo["configOptions"]>) {
    const state = devinConfigurationState({ ...this.info, configOptions });
    this.info.configOptions = configOptions;
    if (this.info.modes && state.effectivePermissionModeId)
      this.info.modes.currentModeId = state.effectivePermissionModeId;
    const previous = structuredClone(this.initialState);
    // Complete lists can explicitly remove Thinking, so never merge a stale effective value.
    delete this.initialState.effectiveModel;
    delete this.initialState.effectiveThinkingOptionId;
    Object.assign(this.initialState, state);
    if (isDeepStrictEqual(this.initialState, previous) || openingSessions.has(this)) return;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.state.changed", state: structuredClone(this.initialState) },
    });
  }
  async withHistory<T>(action: () => Promise<T>): Promise<T> {
    if (this.#closed) throw new DevinHistoryError("invalidState", "Devin session is closed");
    if (this.#active || this.#configuring)
      throw new DevinHistoryError("sessionBusy", "Devin session is busy");
    this.#configuring = true;
    try {
      return await action();
    } finally {
      this.#configuring = false;
    }
  }
  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed) return rejected("invalidState", "Devin session is closed");
    if (this.#active || this.#configuring) return rejected("sessionBusy", "Devin session is busy");
    if (this.#fresh && this.#turns === 0)
      return { ok: true, value: { turns: [], state: structuredClone(this.initialState) } };
    this.#configuring = true;
    try {
      const snapshot = await readDevinHistory(this.transport);
      if (this.#closed)
        return rejected("invalidState", "Devin session closed during snapshot reload");
      return {
        ok: true,
        value: {
          ...snapshot,
          state: structuredClone(this.initialState),
        },
      };
    } catch (error) {
      return { ok: false, error: devinError(error) };
    } finally {
      this.#configuring = false;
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
    if (this.#closed) return rejected("invalidState", "Devin session is closed");
    if (command.type === "turn.steer")
      return rejected("unsupported", "Devin ACP steering is not supported");
    if (command.type === "interaction.respond") return this.#interactions.respond(command);
    if (command.type === "turn.cancel") {
      if (!this.#active || this.#active.command.turnId !== command.turnId)
        return rejected("invalidState", "Devin turn is not active");
      const active = this.#active;
      active.cancelled = true;
      this.#interactions.cancel();
      // Only an in-flight native session/prompt accepts session/cancel or needs a force-close timer.
      if (active.phase !== "prompting") {
        if (active.phase === "beforePrompt") active.settleBeforePrompt();
        return { ok: true, value: { cancellationRequested: true } };
      }
      try {
        await this.transport.cancel();
      } catch {
        await this.transport.close().catch(() => undefined);
      }
      if (active.phase === "prompting") {
        const timer = setTimeout(() => {
          if (this.#active === active && active.phase === "prompting")
            void this.transport.close().catch(() => {});
        }, 5_000);
        void active.task.finally(() => clearTimeout(timer));
      }
      return { ok: true, value: { cancellationRequested: true } };
    }
    if (
      this.#configuring ||
      (this.#active && command.type !== "model.select" && command.type !== "thinking.select")
    )
      return rejected("sessionBusy", "Devin session is busy");
    if (command.type === "turn.start") {
      if (this.#submitted.has(command.turnId))
        return rejected("invalidState", "Devin turn was already submitted");
      if (
        !command.input.length ||
        command.input.some((part) => part.type !== "text") ||
        !command.input.some((part) => part.text.trim())
      )
        return rejected("invalidRequest", "Devin requires nonempty text input");
      this.#submitted.add(command.turnId);
      let settleBeforePrompt = () => {};
      const beforePromptCancelled = new Promise<undefined>((resolve) => {
        settleBeforePrompt = () => resolve(undefined);
      });
      const active: DevinActiveTurn = {
        command,
        cancelled: false,
        phase: "beforePrompt",
        beforePromptCancelled,
        settleBeforePrompt,
        task: Promise.resolve(),
      };
      this.#active = active;
      active.task = this.#run(command);
      return { ok: true, value: { turnId: command.turnId } };
    }
    const thinking = devinThinking(this.info);
    if (command.type === "thinking.select" && !thinking.options.length)
      return rejected("unsupported", "Devin does not advertise a native Thinking selector");
    this.#configuring = true;
    try {
      let value: string;
      let configId: string;
      if (command.type === "model.select") {
        value = devinNativeModel(this.info, command.model.id);
        configId = devinModels(this.info).configId;
      } else if (command.type === "thinking.select") {
        const requestedNativeValue = decodeDevinThinkingValue(command.thinkingOptionId);
        const native =
          requestedNativeValue === undefined
            ? undefined
            : thinking.values.find(({ value }) => value === requestedNativeValue);
        if (!native || !thinking.selector)
          return rejected(
            "invalidRequest",
            "Thinking option is not in this Devin Model's native catalog",
          );
        value = native.value;
        configId = thinking.selector.id;
      } else {
        value = command.permissionModeId;
        configId = "mode";
      }
      if (
        command.type === "permissionMode.select" &&
        !(this.info.modes?.availableModes ?? []).some((mode) => mode.id === value)
      )
        return rejected("invalidRequest", "Unknown Devin permission mode");
      const result = await this.transport.configure(configId, value);
      if (this.#closed)
        return rejected("invalidState", "Devin session closed during configuration");
      this.#applyConfiguration(result.configOptions);
      if (
        !result.configOptions.some(
          (option) => option.id === configId && option.currentValue === value,
        )
      )
        throw new Error("Devin did not confirm configuration selection");
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: devinError(error) };
    } finally {
      this.#configuring = false;
    }
  }
  async #run(command: TurnStartCommand) {
    let fault: HarnessError | undefined;
    const output = new DevinTurnOutput(command.turnId, (event) =>
      this.#channel.emit({ kind: "event", event }),
    );
    this.#channel.emit({ kind: "event", event: { type: "turn.started", turnId: command.turnId } });
    let outcome: TurnOutcome = {
      status: "failed",
      error: { code: "nativeFailure", message: "Devin turn failed", retryable: false },
    };
    let nativeTurnRef: ReturnType<typeof nativeTurnRefSchema.parse> | undefined;
    try {
      const active = this.#active;
      // Without native history the prompt is sent without awaiting first.
      const before =
        this.transport.nativeHistory && active
          ? await Promise.race([this.#stepsBeforePrompt(), active.beforePromptCancelled])
          : undefined;
      const prompted = !active?.cancelled;
      let result: Awaited<ReturnType<DevinTransport["prompt"]>> | { stopReason: "cancelled" };
      if (!prompted) {
        result = { stopReason: "cancelled" };
      } else {
        if (active) active.phase = "prompting";
        try {
          result = await this.transport.prompt(command.input.map((part) => part.text).join("\n"), {
            update: (event) => {
              if (event.update.sessionUpdate === "current_mode_update") {
                this.initialState.effectivePermissionModeId = harnessPermissionModeIdSchema.parse(
                  event.update.currentModeId,
                );
                if (this.info.modes)
                  this.info.modes.currentModeId = this.initialState.effectivePermissionModeId;
                this.#channel.emit({
                  kind: "event",
                  event: {
                    type: "session.state.changed",
                    state: { ...this.initialState },
                  },
                });
              }
              output.update(event);
            },
            permission: (request) => this.#interactions.permission(command.turnId, request),
            extension: () => this.#interactions.extension(),
          });
        } finally {
          if (active) active.phase = "afterPrompt";
        }
      }
      outcome =
        this.#active?.cancelled || result.stopReason === "cancelled"
          ? { status: "cancelled" }
          : result.stopReason === "end_turn"
            ? { status: "succeeded" }
            : {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: `Devin stopped: ${result.stopReason}`,
                  retryable: false,
                },
              };
      let key = devinPromptTurnKey(result);
      if (prompted && this.transport.nativeHistory && (key || before)) {
        try {
          const response = key
            ? await this.transport.historyRequest("listSteps")
            : await this.transport.optionalListSteps();
          if (response !== undefined) {
            const steps = devinHistorySteps(response);
            key ??= before ? devinAddedPromptKey(before, steps) : undefined;
            const checkpoint = key && devinCheckpoint(this.transport.sessionId, key, steps);
            if (checkpoint) outcome = { ...outcome, checkpoint };
          }
        } catch (error) {
          // Optional checkpoint or identity-recovery errors do not make a healthy transport unusable.
          if (this.transport.isClosedOrFaulted) fault = devinError(error);
        }
      }
      if (key) {
        nativeTurnRef = nativeTurnRefSchema.parse({
          harnessId: "devin",
          nativeSessionId: this.transport.sessionId,
          nativeTurnKey: key,
          formatVersion: 1,
        });
        this.#turns += 1;
        this.#fresh = false;
      } else if (outcome.status === "succeeded") {
        // Never publish a success terminal with guessed identity.
        outcome = {
          status: "failed",
          error: {
            code: "protocolError",
            message: "Devin terminal has no verified native turn identity",
            retryable: false,
          },
        };
      }
    } catch (error) {
      fault = devinError(error);
      outcome = this.#active?.cancelled
        ? { status: "cancelled" }
        : { status: "failed", error: devinError(error) };
    }
    this.#interactions.cancel();
    output.finish(outcome);
    this.#active = undefined;
    this.#channel.emit({
      kind: "event",
      event: {
        type: "turn.completed",
        turnId: command.turnId,
        outcome,
        ...(nativeTurnRef ? { nativeTurnRef } : {}),
      },
    });
    if (fault && !this.#closed) {
      this.#channel.emit({ kind: "event", event: { type: "session.faulted", error: fault } });
      void this.close().catch(() => {});
    }
  }
  /** Steps before a Turn, so a result without its user message ID can be matched exactly. */
  async #stepsBeforePrompt(): Promise<DevinHistoryStep[] | undefined> {
    try {
      const response = await this.transport.optionalListSteps();
      return response === undefined ? undefined : devinHistorySteps(response);
    } catch {
      return undefined;
    }
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const active = this.#active;
    if (active) {
      active.cancelled = true;
      active.settleBeforePrompt();
    }
    this.#interactions.cancel();
    this.transport.onConfigOptions = undefined;
    try {
      await this.transport.close();
      await active?.task;
    } finally {
      this.#channel.end();
      this.onClose();
    }
  }
}
