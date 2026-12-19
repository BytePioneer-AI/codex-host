import { homedir } from "node:os";
import path from "node:path";
import type {
  CreateSessionInput,
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HostTurnSnapshot,
  InspectHarnessInput,
  ModelSelectCommand,
  OpenSessionInput,
  PermissionModeSelectCommand,
  ThinkingSelectCommand,
} from "@codexhost/harness-adapter";
import { SessionImportScope } from "@codexhost/harness-adapter/session-import";
import { harnessInspectionSchema } from "@codexhost/shared-contracts";
import { DoubaoAuthCapability } from "./auth.js";
import {
  doubaoCliFailure,
  doubaoEnvironment,
  doubaoHelperEnvironment,
  resolveDoubaoExecutable,
  runDoubaoCli,
  spawnDoubaoProcess,
} from "./command.js";
import { DoubaoConnection, type DoubaoProcessFactory } from "./connection.js";
import { DOUBAO_HARNESS_ID, DoubaoSession } from "./doubao-session.js";
import { DoubaoError, doubaoError, rejected } from "./errors.js";
import {
  BYPASS_PERMISSIONS,
  DOUBAO_PERMISSION_MODES,
  NO_HISTORY_OPERATIONS,
  doubaoCatalog,
  parseDoubaoModelList,
} from "./models.js";
import { doubaoReplayTurns } from "./projection.js";
import { listDoubaoCandidates, resolveDoubaoCandidate } from "./session-import.js";

export interface DoubaoAdapterOptions {
  environment?: NodeJS.ProcessEnv;
  /** Explicit CLI path; otherwise CODEXHOST_DOUBAO_COMMAND or discovery. */
  command?: string;
  timeoutMs?: number;
  loginTimeoutMs?: number;
  allowedQrRoots?: readonly string[];
  /** Replaces the ACP process launcher, for tests over in-memory streams. */
  spawn?: DoubaoProcessFactory;
}

function configurationCommands(
  input: CreateSessionInput,
): Array<ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand> {
  return [
    ...(input.model ? [{ type: "model.select" as const, model: input.model }] : []),
    ...(input.thinkingOptionId
      ? [{ type: "thinking.select" as const, thinkingOptionId: input.thinkingOptionId }]
      : []),
    ...(input.permissionModeId
      ? [{ type: "permissionMode.select" as const, permissionModeId: input.permissionModeId }]
      : []),
  ];
}

export class DoubaoAdapter implements HarnessAdapter {
  readonly harnessId = DOUBAO_HARNESS_ID;
  readonly liveCommandCatalog = true;
  readonly auth: HarnessAuthCapability;
  readonly sessionImport = {
    listCandidates: () =>
      this.#imports.read(() => this.#withListing((connection) => listDoubaoCandidates(connection))),
    resolveCandidate: (nativeSessionId: string) =>
      this.#imports.resolve(() =>
        this.#withListing((connection) => resolveDoubaoCandidate(connection, nativeSessionId)),
      ),
  };
  readonly #imports = new SessionImportScope({
    closedMessage: "Doubao adapter is closed",
    unavailableMessage: "Doubao Sessions could not be listed",
    notFoundMessage: "Doubao Session no longer exists",
  });
  readonly #spawn: DoubaoProcessFactory;
  readonly #sessions = new Set<DoubaoSession>();
  readonly #connections = new Set<DoubaoConnection>();
  readonly #inspections = new Map<string, Promise<HarnessInspection>>();
  readonly #tasks = new Set<Promise<unknown>>();
  #closing: Promise<void> | undefined;

  constructor(readonly options: DoubaoAdapterOptions = {}) {
    this.#spawn = options.spawn ?? spawnDoubaoProcess(this.#baseEnvironment, options.command);
    this.auth = new DoubaoAuthCapability({
      environment: () => doubaoHelperEnvironment(this.#baseEnvironment),
      ...(options.command ? { command: options.command } : {}),
      ...(options.allowedQrRoots ? { allowedQrRoots: options.allowedQrRoots } : {}),
      ...(options.loginTimeoutMs ? { loginTimeoutMs: options.loginTimeoutMs } : {}),
      prepareForAuthMutation: () => this.#prepareForAuthMutation(),
      invalidateAfterAuthMutation: () => {
        this.#inspections.clear();
      },
    });
  }

  async #prepareForAuthMutation(): Promise<void> {
    const sessions = [...this.#sessions];
    const connections = [...this.#connections];
    this.#sessions.clear();
    this.#connections.clear();
    await Promise.allSettled([
      ...sessions.map((session) => session.close()),
      ...connections.map((connection) => connection.close()),
    ]);
  }

  get #baseEnvironment(): NodeJS.ProcessEnv {
    return this.options.environment ?? process.env;
  }

  #environment(overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
    return doubaoEnvironment({ ...this.#baseEnvironment, ...overrides });
  }

  #helperEnvironment(): NodeJS.ProcessEnv {
    return doubaoHelperEnvironment(this.#baseEnvironment);
  }

  #track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task);
    void task.finally(() => this.#tasks.delete(task)).catch(() => undefined);
    return task;
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closing)
      return {
        status: "unavailable",
        error: { code: "unavailable", message: "Doubao adapter is closed", retryable: false },
      };
    // The Model catalog belongs to the signed-in account, not to the cwd.
    const key = input.purpose ?? "full";
    const cached = input.refresh ? undefined : this.#inspections.get(key);
    if (cached) return cached;
    const task = this.#track(
      this.#inspect(path.resolve(input.cwd ?? process.cwd()), input.purpose === "availability"),
    );
    this.#inspections.set(key, task);
    const result = await task;
    // Only ready catalogs are reused; a later login must be seen without an explicit refresh.
    if (result.status !== "ready" && this.#inspections.get(key) === task)
      this.#inspections.delete(key);
    return result;
  }

  async #inspect(cwd: string, availability: boolean): Promise<HarnessInspection> {
    try {
      const executable = resolveDoubaoExecutable(this.#baseEnvironment, this.options.command);
      const environment = this.#helperEnvironment();
      const versionTask = this.#track(
        runDoubaoCli(executable, ["--version"], environment, { cwd }),
      );
      const authTask = this.#track(
        runDoubaoCli(executable, ["auth", "status"], environment, { cwd }),
      );
      const [versionResult, authResult] = await Promise.allSettled([versionTask, authTask]);
      if (versionResult.status === "rejected") throw versionResult.reason;
      if (authResult.status === "rejected") throw authResult.reason;
      const version = versionResult.value;
      const auth = authResult.value;
      const label =
        version.exitCode === 0 ? /\d+(?:\.\d+)+\S*/u.exec(version.stdout)?.[0] : undefined;
      if (auth.exitCode !== 0) throw doubaoCliFailure(auth, label);
      if (availability)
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
            history: NO_HISTORY_OPERATIONS,
          },
        };
      const listing = await runDoubaoCli(executable, ["model", "list", "--json"], environment, {
        cwd,
        timeoutMs: 60_000,
      });
      if (listing.exitCode !== 0) throw doubaoCliFailure(listing, label);
      const catalog = doubaoCatalog(parseDoubaoModelList(listing.stdout));
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog,
        capabilities: {
          configuration: {
            selectModel: catalog.models.length > 0,
            selectThinkingOption: catalog.thinkingOptions.length > 0,
            selectPermissionMode: true,
            permissionModeScope: "live",
          },
          history: NO_HISTORY_OPERATIONS,
        },
        permissionModes: DOUBAO_PERMISSION_MODES,
      });
    } catch (error) {
      const failure = doubaoError(error, "unavailable");
      return {
        status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: failure,
      };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closing) return rejected("invalidState", "Doubao adapter is closed");
    if (input.kind === "fork" || input.kind === "rollbackLastTurn")
      return rejected(
        "unsupported",
        input.kind === "fork"
          ? "Doubao has no native Session fork"
          : "Doubao has no native rollback of the last Turn",
      );
    const unattended =
      input.kind === "create" && input.executionPolicy === "unattended-full-access";
    if (input.kind === "resume") {
      const { nativeSessionId, harnessId } = input.nativeRef;
      if (harnessId !== this.harnessId)
        return rejected("invalidRequest", "Session belongs to another Harness");
      if (
        input.knownTurnRefs?.some(
          (ref) => ref.harnessId !== this.harnessId || ref.nativeSessionId !== nativeSessionId,
        )
      )
        return rejected("invalidRequest", "Known Turn belongs to another Session");
    } else if (
      unattended &&
      input.permissionModeId &&
      input.permissionModeId !== BYPASS_PERMISSIONS
    )
      return rejected(
        "invalidRequest",
        "unattended-full-access requires Doubao's bypass_permissions mode",
      );
    const cwd = path.resolve(input.cwd);
    let connection: DoubaoConnection | undefined;
    let session: DoubaoSession | undefined;
    try {
      connection = new DoubaoConnection({
        cwd,
        environment: this.#environment(input.environment),
        arguments: [
          "acp",
          "serve",
          ...(unattended ? ["--permission-mode", "bypass_permissions"] : []),
        ],
        spawn: this.#spawn,
        ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
      });
      this.#connections.add(connection);
      await connection.initialize();
      let history: HostTurnSnapshot[] = [];
      if (input.kind === "resume") {
        const replay = await connection.loadSession(input.nativeRef.nativeSessionId, cwd);
        history = doubaoReplayTurns(connection.sessionId, replay);
      } else await connection.newSession(cwd);
      const opened: DoubaoSession = new DoubaoSession(connection, history, () =>
        this.#sessions.delete(opened),
      );
      session = opened;
      // Resume keeps the configuration Doubao restores for the Session; create applies requests.
      if (input.kind === "create") {
        for (const command of configurationCommands(input)) {
          const result = await session.configure(command);
          if (!result.ok) throw new DoubaoError(result.error.code, result.error.message);
        }
        if (unattended && session.initialState.effectivePermissionModeId !== BYPASS_PERMISSIONS) {
          const result = await session.configure({
            type: "permissionMode.select",
            permissionModeId: BYPASS_PERMISSIONS,
          });
          if (!result.ok || session.initialState.effectivePermissionModeId !== BYPASS_PERMISSIONS)
            throw new DoubaoError(
              "unsupported",
              `Doubao did not confirm bypass_permissions for unattended-full-access${
                result.ok ? "" : `: ${result.error.message}`
              }`,
            );
        }
      }
      if (this.#closing) throw new DoubaoError("invalidState", "Doubao adapter closed during open");
      session.opened();
      this.#connections.delete(connection);
      this.#sessions.add(session);
      return { ok: true, value: session };
    } catch (error) {
      const stderrTail = connection?.acp.stderrTail;
      const failure = doubaoError(error);
      if (!failure.stderrTail && stderrTail) failure.stderrTail = stderrTail;
      try {
        if (session) await session.close();
        else await connection?.close();
      } catch {
        failure.message += "; session resource cleanup failed";
      }
      if (connection) this.#connections.delete(connection);
      return { ok: false, error: failure };
    }
  }

  /** A short-lived ACP process for read-only Session listing; it never opens a Session. */
  async #withListing<T>(action: (connection: DoubaoConnection) => Promise<T>): Promise<T> {
    const connection = new DoubaoConnection({
      cwd: homedir(),
      environment: this.#helperEnvironment(),
      arguments: ["acp", "serve"],
      spawn: this.#spawn,
      ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
    });
    this.#connections.add(connection);
    try {
      await connection.initialize();
      return await action(connection);
    } finally {
      this.#connections.delete(connection);
      await connection.close();
    }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      await Promise.allSettled([
        Promise.resolve(this.auth.dispose?.()),
        this.#imports.close(),
        ...[...this.#sessions].map((session) => session.close()),
        ...[...this.#connections].map((connection) => connection.close()),
      ]);
      await Promise.allSettled(this.#tasks);
      this.#inspections.clear();
    })();
    return this.#closing;
  }
}
