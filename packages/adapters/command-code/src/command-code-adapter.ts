import { statSync } from "node:fs";
import path from "node:path";
import type {
  HarnessAdapter,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HostThreadSnapshot,
  InspectHarnessInput,
  ModelSelectCommand,
  OpenSessionInput,
  PermissionModeSelectCommand,
  ReadThreadSnapshotInput,
  ThinkingSelectCommand,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  harnessInspectionSchema,
  type HarnessAccountSnapshot,
  type HarnessSessionCapabilities,
} from "@codexhost/shared-contracts";
import { readCommandCodeAccountUsage } from "./account-usage.js";
import {
  commandCodeNativeAuthVersion,
  commandCodeNativeCredential,
  createCommandCodeAuth,
  type CommandCodeAuthController,
} from "./auth.js";
import {
  cliVersion,
  COMMAND_CODE_BYPASS_PERMISSIONS,
  COMMAND_CODE_HARNESS_ID,
  readCommandCodeStatus,
  resolveCommandCode,
} from "./command.js";
import { CommandCodeConnection } from "./connection.js";
import { CommandCodeError, commandCodeError, rejected } from "./errors.js";
import { locateCommandCodeTranscriptFile, readCommandCodeSnapshot } from "./history.js";
import { isSessionId } from "./native.js";
import {
  commandCodeCapabilities,
  commandCodeCatalog,
  commandCodePermissionModes,
  NO_HISTORY_OPERATIONS,
} from "./models.js";
import { CommandCodeSession } from "./session.js";

const AVAILABILITY_TTL_MS = 30_000;

type ConfigurationCommand =
  ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand;

function workspacePath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    // The workspace must exist before opening native storage or a child process.
  }
  throw new CommandCodeError(
    "invalidRequest",
    "Command Code workspace must be an existing directory",
  );
}

export interface CommandCodeAdapterOptions {
  environment?: NodeJS.ProcessEnv;
  launchCommand?: string;
  authSlotsDir?: string;
  timeoutMs?: number;
  now?: () => Date;
}

export class CommandCodeAdapter implements HarnessAdapter {
  readonly harnessId = COMMAND_CODE_HARNESS_ID;
  readonly liveCommandCatalog = true;
  readonly auth: CommandCodeAuthController;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #launchCommand: string | undefined;
  readonly #timeoutMs: number | undefined;
  readonly #sessions = new Set<CommandCodeSession>();
  readonly #connections = new Set<CommandCodeConnection>();
  readonly #accountAbort = new AbortController();
  #availability: { cwd: string; checkedAt: number } | undefined;
  #authGeneration = 0;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: CommandCodeAdapterOptions = {}) {
    this.#environment = options.environment ?? process.env;
    this.#launchCommand = options.launchCommand?.trim() || undefined;
    this.#timeoutMs = options.timeoutMs;
    this.auth = createCommandCodeAuth({
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      environment: this.#environment,
      ...(options.now ? { now: options.now } : {}),
      onAuthChanged: () => {
        this.#authGeneration += 1;
        this.#availability = undefined;
      },
    });
  }

  accountCacheVersion(): string {
    return `${this.#authGeneration}:${commandCodeNativeAuthVersion(this.#environment)}`;
  }

  async inspectAccount(): Promise<HarnessAccountSnapshot | null> {
    if (this.#closed) return null;
    const generation = this.#authGeneration;
    const environment = await this.auth.resolveEnvironment(this.#environment);
    const credential = await commandCodeNativeCredential(environment);
    if (!credential || this.#closed || generation !== this.#authGeneration) return null;
    const snapshot = await readCommandCodeAccountUsage(
      credential.apiKey,
      this.#accountAbort.signal,
    );
    if (!snapshot || this.#closed || generation !== this.#authGeneration) return null;
    const currentEnvironment = await this.auth.resolveEnvironment(this.#environment);
    const currentCredential = await commandCodeNativeCredential(currentEnvironment);
    return !this.#closed &&
      generation === this.#authGeneration &&
      credential.apiKey === currentCredential?.apiKey
      ? snapshot
      : null;
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "unavailable",
        error: {
          code: "invalidState",
          message: "Command Code adapter is closed",
          retryable: false,
        },
      };
    }
    let connection: CommandCodeConnection | undefined;
    try {
      const cwd = workspacePath(input.cwd ?? process.cwd());
      const availabilityOnly = input.purpose === "availability";
      if (input.refresh) this.#availability = undefined;
      if (
        availabilityOnly &&
        this.#availability?.cwd === cwd &&
        Date.now() - this.#availability.checkedAt < AVAILABILITY_TTL_MS
      ) {
        return this.#available();
      }
      const generation = this.#authGeneration;
      const environment = await this.auth.resolveEnvironment(this.#environment);
      const invocation = resolveCommandCode(environment, this.#launchCommand);
      const version = await cliVersion(invocation, environment, cwd);
      const status = await readCommandCodeStatus(invocation, environment, cwd);
      if (!status.authenticated) {
        throw new CommandCodeError(
          "authenticationRequired",
          `Command Code CLI ${version} is not signed in; run \`command-code login\` in a terminal and reconnect`,
        );
      }
      if (availabilityOnly) {
        this.#checkOpen();
        if (generation === this.#authGeneration) {
          this.#availability = { cwd, checkedAt: Date.now() };
        }
        return this.#available();
      }
      this.#checkOpen();
      connection = new CommandCodeConnection({
        cwd,
        environment,
        invocation,
        ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      });
      this.#connections.add(connection);
      await connection.initialize(version);
      await connection.authenticate();
      this.#checkOpen();
      await connection.newSession(cwd);
      const catalog = commandCodeCatalog(connection.info);
      if (!catalog.models.length || !catalog.defaultModel) {
        throw new CommandCodeError(
          "unavailable",
          "Command Code did not advertise any available Model; check your account and CLI status",
        );
      }
      const permissionModes = commandCodePermissionModes(connection.info);
      const capabilities = commandCodeCapabilities(connection.info);
      this.#checkOpen();
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog,
        ...(permissionModes ? { permissionModes } : {}),
        capabilities,
      });
    } catch (error) {
      const failure = commandCodeError(error);
      const stderrTail = connection?.acp.stderrTail;
      if (!failure.stderrTail && stderrTail) failure.stderrTail = stderrTail;
      return {
        status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: failure,
      };
    } finally {
      if (connection) {
        await connection.close().catch(() => undefined);
        this.#connections.delete(connection);
      }
    }
  }

  #available(): HarnessInspection {
    const capabilities: HarnessSessionCapabilities = {
      configuration: {
        selectModel: false,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: NO_HISTORY_OPERATIONS,
    };
    return {
      status: "ready",
      catalog: { models: [], thinkingOptions: [] },
      capabilities,
    };
  }

  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed) return rejected("invalidState", "Command Code adapter is closed");
    try {
      const { harnessId, nativeSessionId } = input.nativeRef;
      if (harnessId !== this.harnessId) {
        return rejected("invalidRequest", "Session belongs to another Harness");
      }
      if (!isSessionId(nativeSessionId)) {
        return rejected("invalidRequest", "Command Code Session ID is invalid");
      }
      const environment = await this.auth.resolveEnvironment(this.#environment, input.environment);
      return {
        ok: true,
        value: await readCommandCodeSnapshot(environment, path.resolve(input.cwd), nativeSessionId),
      };
    } catch (error) {
      return { ok: false, error: commandCodeError(error) };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return rejected("invalidState", "Command Code adapter is closed");
    if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
      return rejected(
        "unsupported",
        input.kind === "fork"
          ? "Command Code has no native Session fork"
          : "Command Code has no native rollback of the last Turn",
      );
    }
    const unattended =
      input.kind === "create" && input.executionPolicy === "unattended-full-access";
    if (input.kind === "resume") {
      const { harnessId, nativeSessionId } = input.nativeRef;
      if (harnessId !== this.harnessId) {
        return rejected("invalidRequest", "Session belongs to another Harness");
      }
      if (!isSessionId(nativeSessionId)) {
        return rejected("invalidRequest", "Command Code Session ID is invalid");
      }
      if (
        input.knownTurnRefs?.some(
          (ref) => ref.harnessId !== this.harnessId || ref.nativeSessionId !== nativeSessionId,
        )
      ) {
        return rejected("invalidRequest", "Known Turn belongs to another Session");
      }
    } else if (
      unattended &&
      input.permissionModeId &&
      input.permissionModeId !== COMMAND_CODE_BYPASS_PERMISSIONS
    ) {
      return rejected(
        "invalidRequest",
        "unattended-full-access requires Command Code's bypass permission mode",
      );
    }
    let cwd: string;
    try {
      cwd = workspacePath(input.cwd);
    } catch (error) {
      return { ok: false, error: commandCodeError(error) };
    }
    let connection: CommandCodeConnection | undefined;
    let session: CommandCodeSession | undefined;
    try {
      const environment = await this.auth.resolveEnvironment(this.#environment, input.environment);
      const invocation = resolveCommandCode(environment, this.#launchCommand);
      const version = await cliVersion(invocation, environment, cwd);
      let history: HostTurnSnapshot[] = [];
      if (input.kind === "resume") {
        const transcript = await locateCommandCodeTranscriptFile(
          environment,
          cwd,
          input.nativeRef.nativeSessionId,
        );
        if (!transcript) {
          throw new CommandCodeError(
            "sessionNotFound",
            "Command Code Session was not found in this workspace",
          );
        }
      }
      this.#checkOpen();
      connection = new CommandCodeConnection({
        cwd,
        environment,
        invocation,
        ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      });
      this.#connections.add(connection);
      await connection.initialize(version);
      await connection.authenticate();
      this.#checkOpen();
      if (input.kind === "create") await connection.newSession(cwd);
      else {
        await connection.resumeSession(input.nativeRef.nativeSessionId, cwd);
        history = (await readCommandCodeSnapshot(environment, cwd, input.nativeRef.nativeSessionId))
          .turns;
      }
      this.#checkOpen();
      const opened = new CommandCodeSession(connection, {
        environment,
        cwd,
        history,
        onClose: () => this.#sessions.delete(opened),
      });
      session = opened;
      if (input.kind === "create") {
        const commands: ConfigurationCommand[] = [
          ...(input.model ? [{ type: "model.select" as const, model: input.model }] : []),
          ...(input.thinkingOptionId
            ? [{ type: "thinking.select" as const, thinkingOptionId: input.thinkingOptionId }]
            : []),
          ...(input.permissionModeId
            ? [
                {
                  type: "permissionMode.select" as const,
                  permissionModeId: input.permissionModeId,
                },
              ]
            : []),
        ];
        for (const command of commands) {
          const result = await opened.configure(command);
          if (!result.ok) throw new CommandCodeError(result.error.code, result.error.message);
        }
        if (unattended) {
          if (opened.initialState.effectivePermissionModeId !== COMMAND_CODE_BYPASS_PERMISSIONS) {
            const result = await opened.configure({
              type: "permissionMode.select",
              permissionModeId: COMMAND_CODE_BYPASS_PERMISSIONS,
            });
            if (
              !result.ok ||
              opened.initialState.effectivePermissionModeId !== COMMAND_CODE_BYPASS_PERMISSIONS
            ) {
              throw new CommandCodeError(
                "unsupported",
                `Command Code did not confirm bypass permissions for unattended-full-access${
                  result.ok ? "" : `: ${result.error.message}`
                }`,
              );
            }
          }
        }
      }
      this.#checkOpen();
      opened.opened();
      this.#connections.delete(connection);
      this.#sessions.add(opened);
      return { ok: true, value: opened };
    } catch (error) {
      const stderrTail = connection?.acp.stderrTail;
      const failure = commandCodeError(error);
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

  #checkOpen(): void {
    if (this.#closed) throw new CommandCodeError("invalidState", "Command Code adapter is closed");
  }

  close(): Promise<void> {
    this.#closed = true;
    this.#accountAbort.abort();
    this.#closing ??= (async () => {
      await Promise.allSettled([
        Promise.resolve(this.auth.dispose?.()),
        ...[...this.#sessions].map((session) => session.close()),
        ...[...this.#connections].map((connection) => connection.close()),
      ]);
      this.#sessions.clear();
      this.#connections.clear();
      this.#availability = undefined;
    })();
    return this.#closing;
  }
}
