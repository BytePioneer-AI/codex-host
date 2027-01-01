import { statSync } from "node:fs";
import path from "node:path";
import type {
  DeleteSessionResponse,
  DisableProviderRequest,
  DisableProviderResponse,
  ListProvidersResponse,
  SetProviderRequest,
  SetProviderResponse,
} from "@agentclientprotocol/sdk";
import type {
  CreateSessionInput,
  HarnessAdapter,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HarnessSessionImportCapability,
  HarnessSessionState,
  HostThreadSnapshot,
  HostTurnSnapshot,
  InspectHarnessInput,
  ModelSelectCommand,
  OpenSessionInput,
  PermissionModeSelectCommand,
  ReadThreadSnapshotInput,
  ThinkingSelectCommand,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  harnessInspectionSchema,
  nativeSessionRefSchema,
  type HarnessId,
} from "@codexhost/shared-contracts";
import {
  createGenericAcpAuth,
  type GenericAcpAuthController,
  type GenericAcpAuthSessionState,
} from "./generic-acp-auth.js";
import {
  resolveGenericAcpInvocation,
  sanitizeGenericAcpEnvironment,
  type GenericAcpConfig,
} from "./generic-acp-config.js";
import { GenericAcpConnection, type GenericAcpProcessFactory } from "./generic-acp-connection.js";
import { GenericAcpError, genericAcpError, rejected } from "./generic-acp-errors.js";
import type { AcpExtensionHandler } from "./generic-acp-extensions.js";
import { validateGenericAcpMcpServers, type GenericAcpMcpServerConfig } from "./generic-acp-mcp.js";
import {
  genericAcpCapabilities,
  genericAcpCatalog,
  genericAcpHistoryCapabilities,
  genericAcpPermissionModes,
  genericAcpState,
  resolveGenericAcpLiveOnly,
} from "./generic-acp-models.js";
import { GenericAcpSession } from "./generic-acp-session.js";
import {
  createGenericAcpSessionImport,
  replayAcpSessionSnapshot,
} from "./generic-acp-session-import.js";

const DEFAULT_AVAILABILITY_TTL_MS = 30_000;

type ConfigurationCommand =
  ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand;

export interface GenericAcpAdapterOptions {
  readonly config: GenericAcpConfig;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly availabilityCacheTtlMs?: number;
  /** Phase 1 default is true (live-only sessions without cross-restart persistence). */
  readonly liveOnly?: boolean;
  /** Optional pluggable extension handlers negotiated against `agentCapabilities._meta`. */
  readonly extensions?: readonly AcpExtensionHandler[];
  /** Optional host URL opener used by URL-mode elicitation approvals. */
  readonly openLocalUrl?: (url: string) => Promise<void>;
  /** Optional process factory override for in-memory stream tests. */
  readonly spawn?: GenericAcpProcessFactory;
}

function existingDirectory(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    // Checked below.
  }
  throw new GenericAcpError("invalidRequest", "ACP workspace must be an existing directory");
}

function initialConfigCommands(input: CreateSessionInput): ConfigurationCommand[] {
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

export class GenericAcpAdapter implements HarnessAdapter {
  readonly harnessId: HarnessId;
  readonly liveCommandCatalog = true;
  readonly sessionImport?: HarnessSessionImportCapability;
  readonly auth: GenericAcpAuthController;
  readonly #config: GenericAcpConfig;
  readonly #baseEnvironment: NodeJS.ProcessEnv | undefined;
  readonly #platform: NodeJS.Platform | undefined;
  readonly #timeoutMs: number | undefined;
  readonly #cancelGraceMs: number | undefined;
  readonly #availabilityCacheTtlMs: number;
  readonly #liveOnly: boolean;
  readonly #mcpServers: readonly GenericAcpMcpServerConfig[];
  readonly #extensions: readonly AcpExtensionHandler[];
  readonly #openLocalUrl: ((url: string) => Promise<void>) | undefined;
  readonly #spawn: GenericAcpProcessFactory | undefined;
  readonly #sessions = new Set<GenericAcpSession>();
  readonly #connections = new Set<GenericAcpConnection>();
  #authState: GenericAcpAuthSessionState;
  #availabilityCache: { cwd: string; checkedAt: number; inspection: HarnessInspection } | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: GenericAcpAdapterOptions) {
    this.#config = options.config;
    this.harnessId = harnessIdSchema.parse(options.config.id);
    this.#mcpServers = validateGenericAcpMcpServers(options.config.mcpServers);
    this.#extensions = options.extensions ? [...options.extensions] : [];
    this.#openLocalUrl = options.openLocalUrl;
    this.#baseEnvironment = options.environment;
    this.#platform = options.platform;
    this.#timeoutMs = options.timeoutMs;
    this.#cancelGraceMs = options.cancelGraceMs;
    this.#availabilityCacheTtlMs = options.availabilityCacheTtlMs ?? DEFAULT_AVAILABILITY_TTL_MS;
    this.#liveOnly = options.liveOnly ?? true;
    this.#spawn = options.spawn;
    this.#authState = {
      ...(this.#config.authMethodId ? { activeMethodId: this.#config.authMethodId } : {}),
      loggedOut: false,
    };
    if (!this.#liveOnly) {
      this.sessionImport = createGenericAcpSessionImport({
        harnessId: this.harnessId,
        createConnection: () => {
          this.#checkOpen();
          const cwd = existingDirectory(process.cwd());
          return this.#createConnection(cwd, this.#buildEnvironment(), {
            enableClientFs: false,
            enableClientTerminal: false,
          });
        },
        ...(this.#config.authMethodId ? { authMethodId: this.#config.authMethodId } : {}),
        ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      });
    }
    this.auth = createGenericAcpAuth({
      harnessId: this.harnessId,
      createConnection: (environmentOverrides) => {
        this.#checkOpen();
        const cwd = existingDirectory(process.cwd());
        const baseEnv = this.#buildEnvironment();
        const env = environmentOverrides
          ? sanitizeGenericAcpEnvironment(baseEnv, environmentOverrides, this.#platform)
          : baseEnv;
        return this.#createConnection(cwd, env, {
          enableClientFs: false,
          enableClientTerminal: false,
        });
      },
      ...(this.#config.name ? { displayName: this.#config.name } : {}),
      command: this.#config.command,
      ...(this.#config.authMethodId ? { configuredAuthMethodId: this.#config.authMethodId } : {}),
      ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      onAuthChanged: (state) => {
        this.#authState = state;
        this.#availabilityCache = undefined;
      },
    });
  }

  #buildEnvironment(sessionOverrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
    const base = this.#baseEnvironment ?? process.env;
    const stripped = sanitizeGenericAcpEnvironment(base, sessionOverrides, this.#platform);
    const withConfig = sanitizeGenericAcpEnvironment(stripped, this.#config.env, this.#platform);
    return this.#authState.envOverrides
      ? sanitizeGenericAcpEnvironment(withConfig, this.#authState.envOverrides, this.#platform)
      : withConfig;
  }

  #createConnection(
    cwd: string,
    environment: NodeJS.ProcessEnv,
    clientOverrides?: { enableClientFs?: boolean; enableClientTerminal?: boolean },
  ): GenericAcpConnection {
    const invocation = resolveGenericAcpInvocation(this.#config, {
      environment,
      ...(this.#platform ? { platform: this.#platform } : {}),
    });
    const enableClientFs = clientOverrides?.enableClientFs ?? this.#config.enableClientFs;
    const enableClientTerminal =
      clientOverrides?.enableClientTerminal ?? this.#config.enableClientTerminal;
    const connection = new GenericAcpConnection({
      cwd,
      environment,
      invocation,
      mcpServers: this.#mcpServers,
      ...(this.#config.additionalDirectories !== undefined
        ? { additionalDirectories: this.#config.additionalDirectories }
        : {}),
      ...(enableClientFs !== undefined ? { enableClientFs } : {}),
      ...(enableClientTerminal !== undefined ? { enableClientTerminal } : {}),
      ...(this.#platform ? { platform: this.#platform } : {}),
      ...(this.#extensions.length > 0 ? { extensions: this.#extensions } : {}),
      ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      ...(this.#spawn ? { spawn: this.#spawn } : {}),
    });
    this.#connections.add(connection);
    void connection.acp.failed
      .catch(() => undefined)
      .finally(() => {
        this.#connections.delete(connection);
      });
    return connection;
  }

  async #runWithOptionalAuth<T>(
    connection: GenericAcpConnection,
    operation: () => Promise<T>,
  ): Promise<T> {
    const preferredMethodId = this.#authState.loggedOut
      ? undefined
      : (this.#authState.activeMethodId ?? this.#config.authMethodId);
    if (
      preferredMethodId &&
      connection.authMethods.some((method) => method.id === preferredMethodId)
    ) {
      await connection.authenticate(preferredMethodId);
      this.auth.recordAuthenticated?.(preferredMethodId);
      this.#checkOpen();
      return operation();
    }
    try {
      return await operation();
    } catch (error) {
      const mapped = genericAcpError(error);
      if (mapped.code !== "authenticationRequired" || connection.authMethods.length === 0) {
        throw error;
      }
      this.#checkOpen();
      await connection.authenticate();
      const nonTerminal = connection.authMethods.filter(
        (method) => !("type" in method && method.type === "terminal"),
      );
      if (nonTerminal.length === 1) {
        this.#authState = {
          ...this.#authState,
          activeMethodId: nonTerminal[0]!.id,
          loggedOut: false,
        };
        this.auth.recordAuthenticated?.(nonTerminal[0]!.id);
      }
      this.#checkOpen();
      return operation();
    }
  }

  #openNativeSession(connection: GenericAcpConnection, cwd: string): Promise<void> {
    return this.#runWithOptionalAuth(connection, () => connection.newSession(cwd));
  }

  async #runShortLived<T>(
    cwd: string | undefined,
    environment: Record<string, string | undefined> | undefined,
    operation: (connection: GenericAcpConnection, resolvedCwd: string) => Promise<T>,
  ): Promise<HarnessResult<T>> {
    if (this.#closed) return rejected("invalidState", "Generic ACP adapter is closed");
    let resolvedCwd: string;
    try {
      resolvedCwd = existingDirectory(cwd ?? process.cwd());
    } catch (error) {
      return { ok: false, error: genericAcpError(error) };
    }
    let connection: GenericAcpConnection | undefined;
    try {
      connection = this.#createConnection(resolvedCwd, this.#buildEnvironment(environment), {
        enableClientFs: false,
        enableClientTerminal: false,
      });
      await connection.initialize();
      this.#checkOpen();
      const value = await operation(connection, resolvedCwd);
      this.#checkOpen();
      return { ok: true, value };
    } catch (error) {
      const failure = genericAcpError(error);
      const stderrTail = connection?.acp.stderrTail;
      if (!failure.stderrTail && stderrTail) failure.stderrTail = stderrTail;
      return { ok: false, error: failure };
    } finally {
      if (connection) {
        await connection.close().catch(() => undefined);
        this.#connections.delete(connection);
      }
    }
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (this.#closed) {
      return {
        status: "unavailable",
        error: { code: "invalidState", message: "Generic ACP adapter is closed", retryable: false },
      };
    }
    let connection: GenericAcpConnection | undefined;
    try {
      const cwd = existingDirectory(input.cwd ?? process.cwd());
      const availabilityOnly = input.purpose === "availability";
      if (input.refresh) this.#availabilityCache = undefined;
      if (
        availabilityOnly &&
        this.#availabilityCache &&
        this.#availabilityCache.cwd === cwd &&
        Date.now() - this.#availabilityCache.checkedAt < this.#availabilityCacheTtlMs
      ) {
        return this.#availabilityCache.inspection;
      }
      const environment = this.#buildEnvironment();
      connection = this.#createConnection(cwd, environment, {
        enableClientFs: false,
        enableClientTerminal: false,
      });
      await connection.initialize();
      this.#checkOpen();
      const effectiveLiveOnly = resolveGenericAcpLiveOnly(
        this.#liveOnly,
        connection.negotiatedExtensions,
      );
      if (availabilityOnly) {
        const steerEnabled = connection.negotiatedExtensions.steer.enabled;
        const inspection = harnessInspectionSchema.parse({
          status: "ready",
          catalog: { models: [], thinkingOptions: [] },
          capabilities: {
            configuration: {
              selectModel: false,
              selectThinkingOption: false,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: genericAcpHistoryCapabilities({ liveOnly: effectiveLiveOnly }),
            ...(steerEnabled ? { steer: true } : {}),
          },
        });
        this.#availabilityCache = { cwd, checkedAt: Date.now(), inspection };
        return inspection;
      }
      await this.#openNativeSession(connection, cwd);
      this.#checkOpen();
      const catalog = genericAcpCatalog(connection.info);
      const permissionModes = genericAcpPermissionModes(connection.info);
      const capabilities = genericAcpCapabilities(connection.info, {
        liveOnly: effectiveLiveOnly,
        negotiatedExtensions: connection.negotiatedExtensions,
      });
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog,
        ...(permissionModes ? { permissionModes } : {}),
        capabilities,
      });
    } catch (error) {
      const failure = genericAcpError(error);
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

  readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    if (input.nativeRef.harnessId !== this.harnessId) {
      return Promise.resolve(
        rejected(
          "invalidRequest",
          `Native session ref harnessId "${input.nativeRef.harnessId}" does not match "${this.harnessId}"`,
        ),
      );
    }
    return this.#runShortLived(input.cwd, input.environment, async (connection, resolvedCwd) => {
      if (connection.agentCapabilities?.loadSession !== true) {
        throw new GenericAcpError(
          "unsupported",
          "ACP agent does not advertise loadSession capability",
        );
      }
      const loaded = await this.#runWithOptionalAuth(connection, () =>
        connection.loadSession(input.nativeRef.nativeSessionId, resolvedCwd),
      );
      const replayed = replayAcpSessionSnapshot(
        this.harnessId,
        input.nativeRef.nativeSessionId,
        loaded.replayNotifications,
        { replayOverflow: loaded.replayOverflow },
      );
      if (replayed.replayOverflow) {
        throw new GenericAcpError(
          "unsupported",
          "ACP session/load replay overflowed; refusing truncated snapshot",
        );
      }
      const state: HarnessSessionState = {
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: input.nativeRef.nativeSessionId,
          formatVersion: 1,
        }),
        ...genericAcpState(connection.info),
      };
      return { turns: replayed.turns, state };
    });
  }

  deleteNativeSession(
    sessionId: string,
    cwd?: string,
  ): Promise<HarnessResult<DeleteSessionResponse>> {
    return this.#runShortLived(cwd, undefined, (connection) =>
      this.#runWithOptionalAuth(connection, () => connection.deleteSession(sessionId)),
    );
  }

  listProviders(cwd?: string): Promise<HarnessResult<ListProvidersResponse>> {
    return this.#runShortLived(cwd, undefined, (connection) =>
      this.#runWithOptionalAuth(connection, () => connection.listProviders()),
    );
  }

  setProvider(
    request: SetProviderRequest,
    cwd?: string,
  ): Promise<HarnessResult<SetProviderResponse>> {
    return this.#runShortLived(cwd, undefined, (connection) =>
      this.#runWithOptionalAuth(connection, () => connection.setProvider(request)),
    );
  }

  disableProvider(
    request: DisableProviderRequest,
    cwd?: string,
  ): Promise<HarnessResult<DisableProviderResponse>> {
    return this.#runShortLived(cwd, undefined, (connection) =>
      this.#runWithOptionalAuth(connection, () => connection.disableProvider(request)),
    );
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return rejected("invalidState", "Generic ACP adapter is closed");
    if (input.kind === "rollbackLastTurn") {
      return rejected("unsupported", "Generic ACP does not support rolling back the last Turn");
    }
    if (input.kind === "resume") {
      if (this.#liveOnly) {
        return rejected("unsupported", "Generic ACP Phase 1 does not support resuming Sessions");
      }
      if (input.nativeRef.harnessId !== this.harnessId) {
        return rejected(
          "invalidRequest",
          `Native session ref harnessId "${input.nativeRef.harnessId}" does not match "${this.harnessId}"`,
        );
      }
    }
    if (input.kind === "fork") {
      if (this.#liveOnly) {
        return rejected("unsupported", "Generic ACP does not support native Session fork");
      }
      if (input.sourceRef.harnessId !== this.harnessId) {
        return rejected(
          "invalidRequest",
          `Source session ref harnessId "${input.sourceRef.harnessId}" does not match "${this.harnessId}"`,
        );
      }
    }
    if (input.kind === "create" && input.executionPolicy === "unattended-full-access") {
      return rejected(
        "unsupported",
        "Generic ACP does not guarantee unattended-full-access permissions",
      );
    }
    let cwd: string;
    try {
      cwd = existingDirectory(input.cwd);
    } catch (error) {
      return { ok: false, error: genericAcpError(error) };
    }
    let connection: GenericAcpConnection | undefined;
    let session: GenericAcpSession | undefined;
    try {
      const environment = this.#buildEnvironment(input.environment);
      connection = this.#createConnection(cwd, environment);
      await connection.initialize();
      this.#checkOpen();
      let initialHistory: HostTurnSnapshot[] | undefined;
      if (input.kind === "create") {
        await this.#openNativeSession(connection, cwd);
      } else if (input.kind === "resume") {
        const supportsLoad = connection.agentCapabilities?.loadSession === true;
        const supportsResume = connection.agentCapabilities?.sessionCapabilities?.resume != null;
        if (!supportsLoad && !supportsResume) {
          throw new GenericAcpError(
            "unsupported",
            "ACP agent does not advertise loadSession or session/resume capability",
          );
        }
        if (supportsLoad) {
          const loaded = await this.#runWithOptionalAuth(connection, () =>
            connection!.loadSession(input.nativeRef.nativeSessionId, cwd),
          );
          const replayed = replayAcpSessionSnapshot(
            this.harnessId,
            input.nativeRef.nativeSessionId,
            loaded.replayNotifications,
            { replayOverflow: loaded.replayOverflow },
          );
          if (replayed.replayOverflow) {
            throw new GenericAcpError(
              "unsupported",
              "ACP session/load replay overflowed; cannot safely resume",
            );
          }
          if (replayed.turns.length > 0 && !replayed.hasStableTurnIds) {
            throw new GenericAcpError(
              "unsupported",
              "ACP session/load replay did not provide stable Turn IDs",
            );
          }
          initialHistory = replayed.turns;
        } else {
          await this.#runWithOptionalAuth(connection, () =>
            connection!.resumeSession(input.nativeRef.nativeSessionId, cwd),
          );
        }
      } else {
        if (connection.agentCapabilities?.sessionCapabilities?.fork == null) {
          throw new GenericAcpError(
            "unsupported",
            "ACP agent does not advertise session/fork capability",
          );
        }
        await this.#runWithOptionalAuth(connection, () =>
          connection!.forkSession(input.sourceRef.nativeSessionId, cwd),
        );
      }
      this.#checkOpen();
      const opened = new GenericAcpSession(connection, {
        harnessId: this.harnessId,
        liveOnly: this.#liveOnly,
        ...(this.#cancelGraceMs !== undefined ? { cancelGraceMs: this.#cancelGraceMs } : {}),
        ...(this.#openLocalUrl ? { openLocalUrl: this.#openLocalUrl } : {}),
        ...(initialHistory?.length ? { initialHistory } : {}),
        onClose: () => this.#sessions.delete(opened),
      });
      session = opened;
      if (input.kind === "create") {
        for (const command of initialConfigCommands(input)) {
          if (
            command.type === "thinking.select" &&
            input.model &&
            !opened.capabilities.configuration.selectThinkingOption
          ) {
            continue;
          }
          const result = await opened.configure(command);
          if (!result.ok) {
            throw new GenericAcpError(
              result.error.code,
              result.error.message,
              result.error.retryable,
            );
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
      const failure = genericAcpError(error);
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
    if (this.#closed) {
      throw new GenericAcpError("invalidState", "Generic ACP adapter is closed");
    }
  }

  close(): Promise<void> {
    this.#closed = true;
    this.auth.dispose?.();
    this.#closing ??= (async () => {
      await Promise.allSettled([
        ...[...this.#sessions].map((session) => session.close()),
        ...[...this.#connections].map((connection) => connection.close()),
      ]);
      this.#sessions.clear();
      this.#connections.clear();
      this.#availabilityCache = undefined;
    })();
    return this.#closing;
  }
}
