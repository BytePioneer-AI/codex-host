import {
  configureSubagentEvent,
  configureSubagentSnapshot,
  type SubagentConfiguration,
} from "@codexhost/harness-adapter";
import path from "node:path";
import { fetchCursorAccount } from "./account-usage.js";
import { CursorAuthController, type CursorAuthDependencies } from "./auth.js";
import { CursorSessionImport } from "./session-import.js";
import {
  unsupportedSteer,
  HarnessOutputChannel,
  sanitizeDiagnosticTail,
  type HarnessAdapter,
  type HarnessCommandCapability,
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
  type ForkSessionInput,
  type RollbackLastTurnSessionInput,
  type TurnOutcome,
  type TurnStartCommand,
  type TurnStartAccepted,
  type TurnCancelCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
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
  nativeTurnRefSchema,
  sameHarnessModelRef,
} from "@codexhost/shared-contracts";
import {
  cursorCapabilities,
  CURSOR_MODES,
  cursorCatalog,
  cursorConfiguredModelRef,
  cursorModelRef,
  cursorModels,
  isCursorFastOption,
  normalizeStoredCursorModelRef,
  recoverStoredCursorThinkingOption,
  resolveCursorModelSelection,
} from "./models.js";
import {
  CursorTransport,
  type CursorSessionInfo,
  type CursorTransportOptions,
} from "./transport.js";
import {
  cursorSameWorkspace,
  readCursorNativeTurns,
  readCursorNativeHistory,
  type CursorNativeTurn,
} from "./native-history.js";
import { CursorTurnOutput, cursorSnapshot } from "./projection.js";
import { isCursorWritableIterableClosed } from "./stream-error.js";
import {
  cursorThinking,
  cursorThinkingState,
  normalizeStoredCursorThinkingOptionId,
} from "./thinking.js";
import { CURSOR_COMMAND_CATALOG, cursorCommands, cursorCommandPrompt } from "./slash-commands.js";
import { CursorInteractions } from "./interactions.js";
import { cursorExecutionPolicy, cursorNativeSessionRef } from "./session-ref.js";
import { cursorTurnsStartWith, forkCursorSession, validateCursorFork } from "./fork.js";
import { cursorForkAvailable, cursorCheckpoint } from "./fork-support.js";
import { type CursorSubagents, cursorTaskAddress } from "./subagents.js";
import type { HarnessExecutionPolicy, HarnessSubagentCapability } from "@codexhost/harness-adapter";

export interface CursorAdapterOptions {
  environment?: NodeJS.ProcessEnv;
  command?: string;
  timeoutMs?: number;
  authSlotsDir?: string;
  authDependencies?: CursorAuthDependencies;
}
export function cursorError(error: unknown): HarnessError {
  const message = sanitizeDiagnosticTail(
    error instanceof Error ? error.message : "Cursor operation failed",
  );
  if (isCursorWritableIterableClosed(message)) {
    return {
      code: "nativeFailure",
      message: "Cursor stream closed (WritableIterable)",
      retryable: true,
    };
  }
  const code = /not installed/iu.test(message)
    ? "notInstalled"
    : /auth|not logged in|login/iu.test(message)
      ? "authenticationRequired"
      : /exited|closed/iu.test(message)
        ? "processExited"
        : "protocolError";
  return { code, message, retryable: false };
}
function rejected(code: HarnessError["code"], message: string): { ok: false; error: HarnessError } {
  return { ok: false, error: { code, message, retryable: false } };
}
const openingSessions = new WeakSet<CursorSession>();
export class CursorAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredCursorModelRef;
  readonly normalizeStoredThinkingOptionId = normalizeStoredCursorThinkingOptionId;
  readonly recoverStoredThinkingOption = recoverStoredCursorThinkingOption;
  readonly commandCatalog = CURSOR_COMMAND_CATALOG;
  readonly liveCommandCatalog = true;
  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async ({ parent, nativeSubagentId, cwd, availableOnly }) => {
      if (parent.harnessId !== this.harnessId || this.#closed)
        return rejected("invalidRequest", "Invalid Cursor parent");
      let replay: CursorTransport | undefined;
      try {
        cursorTaskAddress(nativeSubagentId);
        const session = [...this.#sessions].find(
          (s) => s.transport.sessionId === parent.nativeSessionId,
        );
        if (session && path.resolve(session.transport.options.cwd) !== path.resolve(cwd))
          return rejected("invalidRequest", "Cursor parent workspace does not match");
        const active = session?.subagentSnapshot(nativeSubagentId);
        if (active) return { ok: true, value: active };
        if (availableOnly) return rejected("unsupported", "Cursor Subagent requires replay");
        if (this.options.authSlotsDir) await this.auth.ensureEnvironmentLoaded();
        const options = session?.transport.options ?? this.transportOptions(cwd);
        const before = readCursorNativeTurns(parent.nativeSessionId, cwd, options.environment);
        replay = new CursorTransport({
          ...options,
          executionPolicy: "default",
          loadModelCatalog: false,
        });
        await replay.open(parent.nativeSessionId);
        const after = readCursorNativeTurns(parent.nativeSessionId, cwd, options.environment);
        if (JSON.stringify(before) !== JSON.stringify(after))
          throw new Error("Cursor native history changed during child read");
        return {
          ok: true,
          value: cursorSnapshot(parent.nativeSessionId, after, replay.replay, nativeSubagentId),
        };
      } catch (error) {
        return { ok: false, error: cursorError(error) };
      } finally {
        await replay?.close().catch(() => undefined);
      }
    },
  };
  readonly harnessId = harnessIdSchema.parse("cursor-cli");
  readonly #sessions = new Set<CursorSession>();
  readonly #forks = new Map<AbortController, Promise<HarnessResult<HarnessSession>>>();
  readonly #inspections = new Map<string, Promise<HarnessInspection>>();
  readonly #inspectionTasks = new Set<Promise<HarnessInspection>>();
  #closed = false;
  readonly sessionImport: CursorSessionImport;
  readonly auth: CursorAuthController;
  constructor(readonly options: CursorAdapterOptions = {}) {
    this.sessionImport = new CursorSessionImport(options.environment ?? process.env);
    this.auth = new CursorAuthController({
      baseEnvironment: options.environment ?? process.env,
      command: options.command,
      authSlotsDir: options.authSlotsDir,
      dependencies: options.authDependencies,
      onAuthChanged: () => {
        this.#inspections.clear();
      },
    });
  }
  async inspectAccount() {
    if (this.#closed) return null;
    const environment = this.options.authSlotsDir
      ? await this.auth.ensureEnvironmentLoaded()
      : (this.options.environment ?? process.env);
    return fetchCursorAccount({ environment });
  }
  transportOptions(cwd: string, environment?: NodeJS.ProcessEnv): CursorTransportOptions {
    return {
      cwd: path.resolve(cwd),
      environment: { ...this.auth.effectiveEnvironment(), ...environment },
      ...(this.options.command ? { command: this.options.command } : {}),
      ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
    };
  }
  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed)
      return {
        status: "unavailable",
        error: { code: "unavailable", message: "Cursor adapter is closed", retryable: false },
      };
    const cwd = path.resolve(input.cwd ?? process.cwd());
    const cached = this.#inspections.get(cwd);
    if (input.refresh) {
      this.#inspections.clear();
      if (cached && this.#inspectionTasks.has(cached)) this.#inspections.set(cwd, cached);
    }
    const current = this.#inspections.get(cwd);
    if (current) return current;
    const result = (async (): Promise<HarnessInspection> => {
      let transport: CursorTransport | undefined;
      try {
        if (this.options.authSlotsDir) await this.auth.ensureEnvironmentLoaded();
        transport = new CursorTransport(this.transportOptions(cwd));
        const info = await transport.open();
        return {
          status: "ready",
          catalog: cursorCatalog(info),
          capabilities: cursorCapabilities(info),
          permissionModes: CURSOR_MODES,
        };
      } catch (error) {
        const failure = cursorError(error);
        return {
          status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
          error: failure,
        };
      } finally {
        await transport?.close().catch(() => undefined);
      }
    })();
    // Keep results, including failures, until explicit refresh or Adapter shutdown.
    this.#inspections.set(cwd, result);
    this.#inspectionTasks.add(result);
    void result.finally(() => this.#inspectionTasks.delete(result)).catch(() => undefined);
    return result;
  }
  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return rejected("invalidState", "Cursor adapter is closed");
    if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
      const controller = new AbortController();
      const pending = this.#fork(input, controller);
      this.#forks.set(controller, pending);
      try {
        return await pending;
      } finally {
        this.#forks.delete(controller);
      }
    }
    return this.#openSession(input);
  }
  async #openSession(
    input: Exclude<OpenSessionInput, ForkSessionInput | RollbackLastTurnSessionInput>,
    prepared?: CursorTransport,
  ): Promise<HarnessResult<HarnessSession>> {
    if (input.kind === "resume" && input.nativeRef.harnessId !== this.harnessId)
      return rejected("invalidRequest", "Session belongs to another Harness");
    let executionPolicy: HarnessExecutionPolicy;
    try {
      executionPolicy =
        input.kind === "create"
          ? (input.executionPolicy ?? "default")
          : cursorExecutionPolicy(input.nativeRef);
    } catch {
      return rejected("invalidRequest", "Invalid Cursor Native Session locator");
    }
    if (this.options.authSlotsDir) await this.auth.ensureEnvironmentLoaded();
    const options = {
      ...this.transportOptions(input.cwd, input.environment),
      executionPolicy,
    };
    const transport = prepared ?? new CursorTransport(options);
    try {
      const before =
        input.kind === "resume"
          ? readCursorNativeHistory(
              input.nativeRef.nativeSessionId,
              options.cwd,
              options.environment,
            )
          : undefined;
      const info = await transport.open(
        input.kind === "resume" ? input.nativeRef.nativeSessionId : undefined,
      );
      let loadedSnapshot: CursorLoadedSnapshot | undefined;
      if (input.kind === "resume") {
        const native = readCursorNativeHistory(
          transport.sessionId,
          options.cwd,
          options.environment,
        );
        const snapshot = cursorSnapshot(transport.sessionId, native.turns, transport.replay);
        if (
          input.knownTurnRefs?.some(
            (ref) =>
              ref.harnessId !== this.harnessId ||
              ref.nativeSessionId !== transport.sessionId ||
              !native.turns.some((turn) => turn.id === ref.nativeTurnKey),
          )
        )
          throw new Error("Saved Cursor turn identity no longer exists in native history");
        if (native.revision && before?.revision === native.revision)
          loadedSnapshot = { revision: native.revision, snapshot };
      }
      const session = new CursorSession(
        transport,
        info,
        () => {
          this.#sessions.delete(session);
        },
        input.kind === "create",
        loadedSnapshot,
      );
      openingSessions.add(session);
      if (input.model) {
        const selected = await session.execute({ type: "model.select", model: input.model });
        if (!selected.ok) throw new Error(selected.error.message);
      }
      if (input.thinkingOptionId) {
        const selected = await session.execute({
          type: "thinking.select",
          thinkingOptionId: input.thinkingOptionId,
        });
        if (!selected.ok) throw new Error(selected.error.message);
      }
      if (input.permissionModeId) {
        const selected = await session.execute({
          type: "permissionMode.select",
          permissionModeId: input.permissionModeId,
        });
        if (!selected.ok) throw new Error(selected.error.message);
      }
      if (this.#closed) {
        await session.close();
        return rejected("invalidState", "Cursor adapter closed during session startup");
      }
      openingSessions.delete(session);
      this.#sessions.add(session);
      return { ok: true, value: session };
    } catch (error) {
      await transport.close().catch(() => undefined);
      return { ok: false, error: cursorError(error) };
    }
  }
  async #fork(
    input: ForkSessionInput | RollbackLastTurnSessionInput,
    controller: AbortController,
  ): Promise<HarnessResult<HarnessSession>> {
    const signal = controller.signal;
    if (!cursorForkAvailable())
      return rejected("unsupported", "Cursor Fork requires macOS/Linux with /usr/bin/script");
    let executionPolicy: HarnessExecutionPolicy;
    try {
      if (input.kind === "fork") validateCursorFork(input.sourceRef, input.checkpoint);
      else if (input.sourceRef.harnessId !== this.harnessId || input.sourceRef.formatVersion !== 1)
        return rejected("invalidRequest", "Invalid Cursor rollback source");
      executionPolicy = cursorExecutionPolicy(input.sourceRef);
    } catch {
      return rejected("invalidRequest", "Invalid Cursor fork checkpoint");
    }
    const source = [...this.#sessions].find(
      (session) => session.transport.sessionId === input.sourceRef.nativeSessionId,
    );
    if (source && !cursorSameWorkspace(source.transport.options.cwd, input.cwd))
      return rejected("unsupported", "Cursor Fork does not support changing workspace");
    // A completed boundary can be forked while a later source Turn keeps running. Only the
    // retained native prefix must stay stable; the running Turn is never paused or locked.
    const sourceRunning = input.kind === "fork" && source?.turnRunningForFork() === true;
    const release = sourceRunning ? undefined : source?.lockForFork();
    if (source && !release && !sourceRunning)
      return rejected("sessionBusy", "Cursor source session is busy");
    let derived: Awaited<ReturnType<typeof forkCursorSession>> | undefined;
    let session: HarnessSession | undefined;
    let transport: CursorTransport | undefined;
    const cancel = () => {
      void transport?.close().catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (this.options.authSlotsDir) await this.auth.ensureEnvironmentLoaded();
      const options = source
        ? {
            ...source.transport.options,
            environment: { ...source.transport.options.environment, ...input.environment },
          }
        : this.transportOptions(input.cwd, input.environment);
      const native = readCursorNativeTurns(
        input.sourceRef.nativeSessionId,
        input.cwd,
        options.environment,
      );
      const retained =
        input.kind === "fork"
          ? native.findIndex((turn) => turn.id === input.checkpoint.checkpointId) + 1
          : native.length - 1;
      if (!native.length || (input.kind === "fork" && retained === 0))
        return rejected("checkpointNotFound", "Cursor derivation boundary no longer exists");
      if (native[retained] && !native[retained]?.rewindRoot)
        return rejected("unsupported", "Cursor target has no native rewind checkpoint");
      signal.throwIfAborted();
      const sourceEnvironment = source?.transport.options.environment;
      const sameEnvironment =
        sourceEnvironment &&
        [
          ...new Set([...Object.keys(sourceEnvironment), ...Object.keys(options.environment)]),
        ].every((key) => sourceEnvironment[key] === options.environment[key]);
      transport = new CursorTransport(
        { ...options, executionPolicy },
        sameEnvironment ? source?.info.nativeModels : undefined,
      );
      // Authentication needs no target ID; overlap it with the native CLI transaction.
      // Join both operations before cleanup, including a target returned after cancellation.
      const abort = (error: unknown): never => {
        controller.abort(error);
        throw error;
      };
      const [staged, ready] = await Promise.allSettled([
        forkCursorSession(
          input.sourceRef,
          input.kind === "fork" ? input.checkpoint : undefined,
          options,
          signal,
          { sourceRunning },
        ).catch(abort),
        transport.prepare().catch(abort),
      ]);
      if (staged.status === "fulfilled") derived = staged.value;
      signal.throwIfAborted();
      if (ready.status === "rejected") throw ready.reason;
      if (staged.status === "rejected") throw staged.reason;
      if (!derived) throw new Error("Cursor native fork did not return a target");
      const model =
        input.kind === "rollbackLastTurn"
          ? (input.model ?? source?.initialState.effectiveModel)
          : source?.initialState.effectiveModel;
      const thinking =
        input.kind === "rollbackLastTurn"
          ? (input.thinkingOptionId ?? source?.initialState.effectiveThinkingOptionId)
          : source?.initialState.effectiveThinkingOptionId;
      const mode =
        input.kind === "rollbackLastTurn"
          ? (input.permissionModeId ?? source?.initialState.effectivePermissionModeId)
          : source?.initialState.effectivePermissionModeId;
      const opened = await this.#openSession(
        {
          kind: "resume",
          cwd: input.cwd,
          environment: options.environment,
          nativeRef: cursorNativeSessionRef(derived.sessionId, executionPolicy),
          ...(model ? { model } : {}),
          ...(thinking ? { thinkingOptionId: thinking } : {}),
          ...(mode ? { permissionModeId: mode } : {}),
        },
        transport,
      );
      if (!opened.ok) throw new Error(opened.error.message);
      session = opened.value;
      // Resume verifies ACP replay against native IDs. Check the derived prefix again after load.
      if (
        JSON.stringify(readCursorNativeTurns(derived.sessionId, input.cwd, options.environment)) !==
        JSON.stringify(derived.expected)
      )
        throw new Error("Cursor derived history changed during ACP adoption");
      const sourceTurns = readCursorNativeTurns(
        input.sourceRef.nativeSessionId,
        input.cwd,
        options.environment,
      );
      if (
        sourceRunning
          ? !cursorTurnsStartWith(sourceTurns, derived.expected)
          : JSON.stringify(sourceTurns) !== JSON.stringify(derived.sourceTurns)
      )
        throw new Error("Cursor source changed before fork adoption");
      derived.commit();
      return { ok: true, value: session };
    } catch (error) {
      await session?.close().catch(() => undefined);
      await transport?.close().catch(() => undefined);
      await derived?.discard();
      return { ok: false, error: cursorError(error) };
    } finally {
      signal.removeEventListener("abort", cancel);
      release?.();
    }
  }
  async close() {
    this.#closed = true;
    const importing = this.sessionImport.close();
    const disposingAuth = this.auth.dispose();
    for (const controller of this.#forks.keys()) controller.abort();
    await Promise.allSettled([importing, disposingAuth, ...this.#forks.values()]);
    await Promise.allSettled([...this.#sessions].map((session) => session.close()));
    await Promise.allSettled(this.#inspectionTasks);
  }
}

interface CursorLoadedSnapshot {
  revision: string;
  snapshot: HostThreadSnapshot;
}

export class CursorSession implements HarnessSession {
  readonly harnessId = harnessIdSchema.parse("cursor-cli");
  get capabilities() {
    return cursorCapabilities(this.info);
  }
  /** The live Session catalog from the active Cursor ACP session. */
  modelCatalog() {
    return cursorCatalog(this.info);
  }
  readonly initialUsage = null;
  readonly commands: HarnessCommandCapability = {
    list: async () =>
      this.#closed
        ? rejected("invalidState", "Cursor session is closed")
        : { ok: true, value: cursorCommands(this.transport.availableCommands) },
    execute: async (command) => {
      if (this.#closed) return rejected("invalidState", "Cursor session is closed");
      const prompt = cursorCommandPrompt(command, cursorCommands(this.transport.availableCommands));
      if (!prompt.ok) return prompt;
      return this.execute({
        type: "turn.start",
        turnId: command.turnId,
        input: [{ type: "text", text: prompt.value }],
      });
    },
  };
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #interactions: CursorInteractions;
  readonly #executionPolicy: HarnessExecutionPolicy;
  readonly #submitted = new Set<string>();
  #active: { command: TurnStartCommand; cancelled: boolean; task: Promise<void> } | undefined;
  #unattendedApproval = false;
  #configuring = false;
  #closed = false;
  #fresh: boolean;
  #snapshot: CursorLoadedSnapshot | undefined;
  #subagentOutput: CursorSubagents | undefined;
  /** A Turn is running and no configuration change is in flight. */
  turnRunningForFork(): boolean {
    return !this.#closed && !this.#configuring && this.#active !== undefined;
  }
  lockForFork(): (() => void) | undefined {
    if (this.#closed || this.#active || this.#configuring) return;
    this.#configuring = true;
    return () => {
      this.#configuring = false;
    };
  }
  subagentSnapshot(callId: string): HostThreadSnapshot | undefined {
    try {
      return this.#subagentOutput?.snapshot(this.transport.sessionId, callId);
    } catch {
      return undefined;
    }
  }
  constructor(
    readonly transport: CursorTransport,
    readonly info: CursorSessionInfo,
    readonly onClose: () => void,
    created = true,
    loadedSnapshot?: CursorLoadedSnapshot,
  ) {
    this.info = structuredClone(info);
    this.#fresh = created;
    this.#snapshot = loadedSnapshot;
    this.#executionPolicy = transport.options.executionPolicy ?? "default";
    this.#interactions = new CursorInteractions(
      (output) => this.#channel.emit(output),
      this.#executionPolicy === "unattended-full-access"
        ? () => this.#refuseUnattendedApproval()
        : undefined,
    );
    this.initialState = {
      nativeRef: cursorNativeSessionRef(transport.sessionId, this.#executionPolicy),
      effectiveModel: cursorConfiguredModelRef(cursorModels(info).current, info.configOptions),
      ...cursorThinkingState(info),
      effectivePermissionModeId: harnessPermissionModeIdSchema.parse(
        info.configOptions?.find((option) => option.id === "mode")?.currentValue ??
          info.modes?.currentModeId ??
          "agent",
      ),
    };
  }
  #native(allowMissing = false) {
    return readCursorNativeTurns(
      this.transport.sessionId,
      this.transport.options.cwd,
      this.transport.options.environment,
      allowMissing,
    );
  }
  /** Bound to unattended full access only; Cursor itself keeps enforcing its team policy. */
  #refuseUnattendedApproval(): Promise<void> {
    this.#unattendedApproval = true;
    return this.transport.cancel();
  }
  #subagentConfiguration(): SubagentConfiguration {
    const state = this.initialState;
    const model = state.effectiveModel ? cursorModels(this.info).current : undefined;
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
    if (this.#closed) return rejected("invalidState", "Cursor session is closed");
    if (this.#active || this.#configuring) return rejected("sessionBusy", "Cursor session is busy");
    this.#configuring = true;
    let replay: CursorTransport | undefined;
    try {
      const history = () =>
        readCursorNativeHistory(
          this.transport.sessionId,
          this.transport.options.cwd,
          this.transport.options.environment,
          this.#fresh,
        );
      const before = history();
      if (before.turns.length === 0 && this.#fresh)
        return { ok: true, value: { turns: [], state: structuredClone(this.initialState) } };
      if (!this.#snapshot || !before.revision || this.#snapshot.revision !== before.revision) {
        replay = new CursorTransport({
          ...this.transport.options,
          executionPolicy: "default",
          loadModelCatalog: false,
        });
        await replay.open(this.transport.sessionId);
        const after = history();
        if (JSON.stringify(before) !== JSON.stringify(after) || !after.revision)
          throw new Error("Cursor native history changed during snapshot read");
        this.#snapshot = {
          revision: after.revision,
          snapshot: cursorSnapshot(this.transport.sessionId, after.turns, replay.replay),
        };
      }
      return {
        ok: true,
        value: {
          ...structuredClone(this.#snapshot.snapshot),
          state: structuredClone(this.initialState),
        },
      };
    } catch (error) {
      return { ok: false, error: cursorError(error) };
    } finally {
      await replay?.close().catch(() => undefined);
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
    if (this.#closed) return rejected("invalidState", "Cursor session is closed");
    if (command.type === "interaction.respond") return this.#interactions.respond(command);
    // Cursor ACP cancels the running prompt on a second session/prompt; it has no native steer.
    if (command.type === "turn.steer") return unsupportedSteer("Cursor ACP");
    if (command.type === "turn.cancel") {
      if (!this.#active || this.#active.command.turnId !== command.turnId)
        return rejected("invalidState", "Cursor turn is not active");
      const active = this.#active;
      active.cancelled = true;
      this.#interactions.cancelAll();
      try {
        await this.transport.cancel();
      } catch {
        await this.transport.close().catch(() => undefined);
      }
      const timer = setTimeout(() => {
        if (this.#active === active) void this.transport.close().catch(() => undefined);
      }, 5_000);
      void active.task.finally(() => clearTimeout(timer));
      return { ok: true, value: { cancellationRequested: true } };
    }
    if (
      this.#configuring ||
      (this.#active && command.type !== "model.select" && command.type !== "thinking.select")
    )
      return rejected("sessionBusy", "Cursor session is busy");
    if (command.type === "turn.start") {
      if (this.#submitted.has(command.turnId))
        return rejected("invalidState", "Cursor turn was already submitted");
      if (
        !command.input.length ||
        command.input.some((part) => part.type !== "text") ||
        !command.input.some((part) => part.text.trim())
      )
        return rejected("invalidRequest", "Cursor requires nonempty text input");
      let before: CursorNativeTurn[];
      try {
        before = this.#native(this.#fresh);
      } catch (error) {
        return { ok: false, error: cursorError(error) };
      }
      this.#submitted.add(command.turnId);
      this.#snapshot = undefined;
      const active = { command, cancelled: false, task: Promise.resolve() };
      this.#active = active;
      active.task = this.#run(command, before);
      return { ok: true, value: { turnId: command.turnId } };
    }
    this.#configuring = true;
    try {
      let published = false;
      const publish = (): void => {
        published = true;
        if (openingSessions.has(this)) return;
        this.#channel.emit({
          kind: "event",
          event: { type: "session.state.changed", state: structuredClone(this.initialState) },
        });
      };
      const applySelection = async (configId: string, value: string): Promise<void> => {
        // Recheck after each response: selecting a model may change other configuration values.
        if (
          this.info.configOptions?.some(
            (option) => option.id === configId && option.currentValue === value,
          )
        )
          return;
        const result = await this.transport.configure(configId, value);
        if (
          !result.configOptions.some(
            (option) => option.id === configId && option.currentValue === value,
          )
        )
          throw new Error("Cursor did not confirm configuration selection");
        // Apply the complete confirmed configuration, including changes caused by selecting a model.
        this.info.configOptions = result.configOptions;
        const model = result.configOptions.find((option) => option.id === "model");
        if (model?.type === "select")
          this.initialState.effectiveModel = cursorConfiguredModelRef(
            model.currentValue,
            result.configOptions,
          );
        const mode = result.configOptions.find((option) => option.id === "mode");
        if (mode)
          this.initialState.effectivePermissionModeId = harnessPermissionModeIdSchema.parse(
            mode.currentValue,
          );
        delete this.initialState.effectiveThinkingOptionId;
        Object.assign(this.initialState, cursorThinkingState(this.info));
        publish();
      };

      if (command.type === "thinking.select") {
        const option = cursorThinking(this.info.configOptions).find(
          ({ id }) => id === command.thinkingOptionId,
        );
        if (!option)
          return rejected("unsupported", "Thinking option is not available for this Cursor model");
        for (const [configId, value] of option.values) await applySelection(configId, value);
      } else if (command.type === "model.select") {
        const plan = resolveCursorModelSelection(this.info, command.model);
        await applySelection("model", plan.nativeModel);
        if (plan.expectedServiceTier !== undefined) {
          // Re-verify Fast capability and state against the target model's live configOptions.
          const liveFast = this.info.configOptions?.find(isCursorFastOption);
          if (plan.expectedServiceTier === "priority") {
            if (!liveFast) throw new Error("Cursor model does not support Fast mode");
            await applySelection("fast", "true");
          } else if (liveFast) {
            await applySelection("fast", "false");
          }
          const expectedModel = cursorModelRef(
            plan.nativeModel,
            plan.expectedServiceTier === "priority" ? "priority" : undefined,
          );
          if (!sameHarnessModelRef(this.initialState.effectiveModel, expectedModel))
            throw new Error("Cursor did not confirm model selection");
        } else {
          for (const [configId, value] of plan.selections.slice(1)) {
            if (configId === "fast" && !this.info.configOptions?.find(isCursorFastOption))
              throw new Error("Cursor model does not support Fast mode");
            await applySelection(configId, value);
          }
        }
      } else {
        if (!CURSOR_MODES.modes.some((mode) => mode.id === command.permissionModeId))
          return rejected("invalidRequest", "Unknown Cursor execution mode");
        await applySelection("mode", command.permissionModeId);
      }
      // An already-applied selection is still a confirmation. Desktop waits for this event.
      if (!published) publish();
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: cursorError(error) };
    } finally {
      this.#configuring = false;
    }
  }
  async #run(command: TurnStartCommand, before: CursorNativeTurn[]) {
    let fault: HarnessError | undefined;
    const output = new CursorTurnOutput(
      command.turnId,
      (event) =>
        this.#channel.emit({
          kind: "event",
          event: configureSubagentEvent(event, this.#subagentConfiguration()),
        }),
      before.length,
    );
    this.#subagentOutput = output.subagents;
    this.#unattendedApproval = false;
    this.#channel.emit({ kind: "event", event: { type: "turn.started", turnId: command.turnId } });
    let outcome: TurnOutcome = {
      status: "failed",
      error: { code: "nativeFailure", message: "Cursor turn failed", retryable: false },
    };
    let nativeTurnRef: ReturnType<typeof nativeTurnRefSchema.parse> | undefined;
    try {
      const result = await this.transport.prompt(
        command.input.map((part) => part.text).join("\n"),
        {
          update: (event) => output.update(event),
          permission: (request) => this.#interactions.permission(command.turnId, request),
          extension: (method, params) =>
            Promise.resolve(
              output.subagents.extension(method, params) ??
                this.#interactions.extension(command.turnId, method, params),
            ),
          notification: (method, params) => {
            output.subagents.extension(method, params);
          },
        },
      );
      const streamClosed = output.sawWritableIterableClosed() && !output.hasVisibleAssistantText();
      // Do not resubmit a prompt automatically: missing history does not prove
      // that native tools or an outbound delegation did not already execute.
      outcome =
        this.#active?.cancelled || result.stopReason === "cancelled"
          ? { status: "cancelled" }
          : streamClosed
            ? {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: "Cursor stream closed (WritableIterable)",
                  retryable: true,
                },
              }
            : result.stopReason === "end_turn"
              ? { status: "succeeded" }
              : {
                  status: "failed",
                  error: {
                    code: "nativeFailure",
                    message: `Cursor stopped: ${result.stopReason}`,
                    retryable: false,
                  },
                };
    } catch (error) {
      fault = cursorError(error);
      outcome = this.#active?.cancelled
        ? { status: "cancelled" }
        : { status: "failed", error: cursorError(error) };
    }
    // A native approval request in unattended full access terminates the Turn as an explicit
    // native failure; it is never answered with an approval the Host did not grant. An explicit
    // user cancel keeps its terminal state, including the Adapter's own cancel that releases it.
    if (!this.#active?.cancelled && this.#unattendedApproval)
      outcome = {
        status: "failed",
        error: {
          code: "nativeFailure",
          message: "Cursor requested approval during unattended full access",
          retryable: false,
        },
      };
    try {
      const after = this.#native(this.#fresh);
      const added = after.filter((turn) => !before.some((old) => old.id === turn.id));
      const administrative =
        command.input
          .map((part) => part.text)
          .join("\n")
          .trim()
          .toLowerCase() === "/copy-request-id";
      if (administrative && JSON.stringify(before) === JSON.stringify(after)) {
        // This native command returns a local message without persisting a user Turn.
      } else {
        // Cursor appends its own user records when a background task finishes; those are not
        // the echo of this prompt and must not make the prompt's identity ambiguous.
        const prompted = added.filter((turn) => !turn.notification);
        const own = prompted[0];
        if (
          !own ||
          prompted.length !== 1 ||
          after.length !== before.length + added.length ||
          before.some((turn, index) => after[index]?.id !== turn.id) ||
          own.text !== command.input.map((part) => part.text).join("\n")
        )
          throw new Error("Cursor terminal has no unique, verified native turn identity");
        nativeTurnRef = nativeTurnRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: this.transport.sessionId,
          nativeTurnKey: own.id,
          formatVersion: 1,
        });
        this.#fresh = false;
        const ownIndex = after.findIndex((turn) => turn.id === own.id);
        if (
          outcome.status === "succeeded" &&
          cursorForkAvailable() &&
          (ownIndex === after.length - 1 || after[ownIndex + 1]?.rewindRoot)
        )
          outcome = {
            ...outcome,
            checkpoint: cursorCheckpoint(this.transport.sessionId, own.id),
          };
      }
    } catch (error) {
      if (outcome.status === "succeeded") outcome = { status: "failed", error: cursorError(error) };
    }
    this.#interactions.cancelAll();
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
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const active = this.#active;
    if (active) active.cancelled = true;
    this.#interactions.cancelAll();
    try {
      await this.transport.close();
      await active?.task;
    } finally {
      this.#channel.end();
      this.onClose();
    }
  }
}
