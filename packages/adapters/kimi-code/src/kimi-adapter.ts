import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessErrorCode,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HarnessSessionState,
  InspectHarnessAccountInput,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  type HarnessCommandCatalog,
  type HarnessId,
  type HarnessModelCatalog,
} from "@codexhost/shared-contracts";
import type { InitializeResponse, PromptResponse } from "@agentclientprotocol/sdk";

import {
  KimiAcpTransport,
  KimiTransportError,
  type ActivePromptHandler,
  type KimiAcpTransportOptions,
  type SessionEventHandler,
} from "./acp-transport.js";
import { fetchKimiAccount } from "./account-identity.js";
import { KimiAuthCapability } from "./auth.js";
import { resolveKimiExecutable } from "./command.js";
import {
  createKimiNativeSessionRef,
  getKimiCodeHome,
  locateKimiSession,
  readKimiSessionSnapshot,
  readKimiSessionUsage,
} from "./history.js";
import { KimiSessionImport } from "./session-import.js";
import {
  buildModelCatalogFromConfig,
  kimiModelRef,
  normalizeStoredKimiModelRef,
  isKimiModeId,
  kimiPermissionModeCatalog,
  parseKimiConfigToml,
  readKimiEffectiveConfig,
  readKimiThinkingOptions,
  KimiThinkingSelectionError,
  resolveKimiContextWindow,
  type KimiNativeConfig,
} from "./models.js";
import { KimiSession, kimiSessionCapabilities } from "./kimi-session.js";
import { KIMI_DEFAULT_COMMAND_CATALOG } from "./slash-commands.js";
import { copyKimiCommandHistory, readKimiCommandHistory } from "./command-history.js";
import { KimiRollbackError, rollbackKimiNativeSession } from "./native-rollback.js";

const kimiHarnessId: HarnessId = harnessIdSchema.parse("kimi-code");

function ok<T>(value: T): HarnessResult<T> {
  return { ok: true, value };
}

function err<T>(code: HarnessErrorCode, message: string, retryable = false): HarnessResult<T> {
  return { ok: false, error: { code, message, retryable } };
}

export interface KimiAcpTransportLike {
  readonly sessionId: string | null;
  readonly isClosed: boolean;
  setActivePromptHandler(handler: ActivePromptHandler | null): void;
  setSessionEventHandler(handler: SessionEventHandler | null): void;
  inspect(): Promise<{
    initialize: InitializeResponse;
    authReady: boolean;
  }>;
  openSession(input: {
    kind: "create" | "resume" | "load" | "fork";
    sessionId?: string;
    cwd?: string;
  }): Promise<{
    sessionId: string;
    configOptions?: unknown[];
    modes?: unknown;
  }>;
  setConfigOption(configId: string, value: string): Promise<unknown[]>;
  prompt(text: string, handler: ActivePromptHandler): Promise<PromptResponse>;
  cancel(): Promise<void>;
  logout?(): Promise<void>;
  close(): Promise<void>;
}

export interface KimiAdapterDependencies {
  rollbackNativeSession?: typeof rollbackKimiNativeSession;
  createTransport?: (options: KimiAcpTransportOptions) => KimiAcpTransportLike;
  fetchAccount?: typeof fetchKimiAccount;
  resolveExecutable?: (input: {
    command?: string;
    environment?: NodeJS.ProcessEnv;
    homeDirectory?: string;
  }) => string;
}

export interface KimiAdapterOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  closeTimeoutMs?: number;
  homeDirectory?: string;
  authSlotsDir?: string;
  loginTimeoutMs?: number;
}

async function applyRequestedConfig(
  transport: KimiAcpTransportLike,
  configOptions: unknown[] | undefined,
  requested: Array<{
    id: "model" | "thinking" | "mode";
    value: string;
    optionalIfUnavailable?: boolean;
  }>,
): Promise<unknown[]> {
  let confirmed = configOptions ?? [];
  for (const option of requested) {
    if (
      option.id === "mode" &&
      option.value === "plan" &&
      readKimiEffectiveConfig(confirmed).permissionModeId === "plan"
    ) {
      continue;
    }
    if (option.id === "thinking") {
      const available = readKimiThinkingOptions(confirmed);
      if (option.optionalIfUnavailable && available.length === 0) {
        continue;
      }
      if (!available.some(({ id }) => id === option.value)) {
        throw new KimiThinkingSelectionError(option.value);
      }
    }
    confirmed = await transport.setConfigOption(option.id, option.value);
    const effective = readKimiEffectiveConfig(confirmed);
    const actual =
      option.id === "model"
        ? effective.modelAlias
        : option.id === "thinking"
          ? effective.thinkingOptionId
          : effective.permissionModeId;
    if (actual !== option.value) {
      throw new Error(`Kimi did not confirm ${option.id}=${option.value}`);
    }
  }
  return confirmed;
}

function stateFromConfig(
  sessionId: string,
  cwd: string,
  configOptions: unknown[],
): HarnessSessionState {
  const effective = readKimiEffectiveConfig(configOptions);
  return {
    nativeRef: createKimiNativeSessionRef(sessionId, cwd),
    availableThinkingOptions: readKimiThinkingOptions(configOptions),
    ...(effective.modelAlias ? { effectiveModel: kimiModelRef(effective.modelAlias) } : {}),
    ...(effective.thinkingOptionId
      ? { effectiveThinkingOptionId: effective.thinkingOptionId }
      : {}),
    ...(effective.permissionModeId
      ? {
          effectivePermissionModeId: harnessPermissionModeIdSchema.parse(
            effective.permissionModeId,
          ),
        }
      : {}),
  };
}

export class KimiAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredKimiModelRef;
  readonly harnessId: HarnessId = kimiHarnessId;
  readonly liveCommandCatalog = true;
  readonly commandCatalog: HarnessCommandCatalog = KIMI_DEFAULT_COMMAND_CATALOG;
  readonly sessionImport: KimiSessionImport;
  readonly auth: HarnessAuthCapability;

  #authCapability: KimiAuthCapability;
  #options: KimiAdapterOptions;
  #deps: KimiAdapterDependencies;
  #sessions = new Set<KimiSession>();
  #inspectionCache: HarnessInspection | null = null;
  #closed = false;
  #accountInspections = new Set<{ controller: AbortController; promise: Promise<unknown> }>();

  constructor(options: KimiAdapterOptions = {}, dependencies: KimiAdapterDependencies = {}) {
    this.#options = options;
    this.#deps = dependencies;
    this.sessionImport = new KimiSessionImport({
      environment: { ...process.env, ...options.environment },
      homeDirectory: options.homeDirectory,
    });
    this.#authCapability = new KimiAuthCapability({
      environment: () => ({ ...process.env, ...this.#options.environment }),
      ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      ...(options.loginTimeoutMs ? { loginTimeoutMs: options.loginTimeoutMs } : {}),
      resolveExecutable: (environment) =>
        this.#resolveExecutable({
          ...(this.#options.command ? { command: this.#options.command } : {}),
          environment,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
        }),
      runAcpLogout: (environment) => this.#runAcpLogout(environment),
      prepareForAuthMutation: () => this.#prepareForAuthMutation(),
      invalidateAfterAuthMutation: () => this.#invalidateAfterAuthMutation(),
    });
    this.auth = this.#authCapability;
  }

  async #effectiveEnvironment(overrides?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.#options.environment,
      ...overrides,
    };
    const overlay = await this.#authCapability.resolveRuntimeOverlay();
    if (overlay.apiKey) {
      environment.KIMI_CODE_API_KEY = overlay.apiKey;
      environment.KIMI_API_KEY = undefined;
    } else if (overlay.suppressEnvApiKeys) {
      environment.KIMI_CODE_API_KEY = undefined;
      environment.KIMI_API_KEY = undefined;
    }
    return environment;
  }

  async #prepareForAuthMutation(): Promise<void> {
    const inFlight = [...this.#accountInspections];
    for (const entry of inFlight) {
      entry.controller.abort();
    }
    await Promise.all(inFlight.map((entry) => entry.promise.catch(() => undefined)));
    const idleSessions = [...this.#sessions].filter((session) => !session.hasActiveTurn);
    for (const session of idleSessions) {
      this.#sessions.delete(session);
      await session.close().catch(() => undefined);
    }
  }

  #invalidateAfterAuthMutation(): void {
    this.#inspectionCache = null;
  }

  async #runAcpLogout(environment: NodeJS.ProcessEnv): Promise<void> {
    const executable = this.#resolveExecutable({
      ...(this.#options.command ? { command: this.#options.command } : {}),
      environment,
      ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
    });
    const transport = this.#createTransport({
      cwd: process.cwd(),
      command: executable,
      environment,
      commandTimeoutMs: this.#options.commandTimeoutMs ?? 15_000,
      closeTimeoutMs: this.#options.closeTimeoutMs ?? 5_000,
    });
    try {
      await transport.logout?.();
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  async inspectAccount(input?: InspectHarnessAccountInput) {
    if (this.#closed) return null;
    const controller = new AbortController();
    const fetchAccount = this.#deps.fetchAccount ?? fetchKimiAccount;
    const task = (async () => {
      const environment = await this.#effectiveEnvironment();
      if (controller.signal.aborted || this.#closed) return null;
      return fetchAccount({
        environment,
        signal: controller.signal,
        allowCredentialRefresh: input?.allowCredentialRefresh !== false,
      });
    })();
    const entry = { controller, promise: task };
    this.#accountInspections.add(entry);
    try {
      return await task;
    } finally {
      this.#accountInspections.delete(entry);
    }
  }

  #createTransport(options: KimiAcpTransportOptions): KimiAcpTransportLike {
    return this.#deps.createTransport
      ? this.#deps.createTransport(options)
      : new KimiAcpTransport(options);
  }

  #resolveExecutable(input: {
    command?: string;
    environment?: NodeJS.ProcessEnv;
    homeDirectory?: string;
  }): string {
    return this.#deps.resolveExecutable
      ? this.#deps.resolveExecutable(input)
      : resolveKimiExecutable(input);
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    if (!input.refresh && this.#inspectionCache) {
      return this.#inspectionCache;
    }

    const cwd = input.cwd ?? process.cwd();
    const environment = await this.#effectiveEnvironment();

    // 1. Resolve executable
    let executable: string;
    try {
      executable = this.#resolveExecutable({
        ...(this.#options.command ? { command: this.#options.command } : {}),
        environment,
        ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
      });
    } catch (error) {
      const result: HarnessInspection = {
        status: "notInstalled",
        error: {
          code: "notInstalled",
          message: error instanceof Error ? error.message : "Kimi Code CLI is not installed",
          retryable: false,
        },
      };
      this.#inspectionCache = result;
      return result;
    }

    // 2. Read native config.toml
    const kimiHome = getKimiCodeHome(this.#options.homeDirectory, environment);
    const configPath = path.join(kimiHome, "config.toml");
    let nativeConfig: KimiNativeConfig | null = null;

    try {
      const configContent = await readFile(configPath, "utf8");
      nativeConfig = parseKimiConfigToml(configContent);
    } catch {
      nativeConfig = null;
    }

    // 3. Test ACP handshake and auth readiness (without creating a session!)
    const transport = this.#createTransport({
      cwd,
      command: executable,
      environment,
      commandTimeoutMs: this.#options.commandTimeoutMs ?? 15_000,
      closeTimeoutMs: this.#options.closeTimeoutMs ?? 5_000,
    });

    let authReady = false;
    try {
      const inspectionResult = await transport.inspect();
      authReady = inspectionResult.authReady;
    } catch (error) {
      await transport.close().catch(() => undefined);
      const isNotInstalled = error instanceof KimiTransportError && error.kind === "notInstalled";
      const result: HarnessInspection = {
        status: isNotInstalled ? "notInstalled" : "unavailable",
        error: {
          code: isNotInstalled ? "notInstalled" : "unavailable",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        },
      };
      this.#inspectionCache = result;
      return result;
    } finally {
      await transport.close().catch(() => undefined);
    }

    if (!authReady) {
      const result: HarnessInspection = {
        status: "error",
        error: {
          code: "authenticationRequired",
          message: "Kimi Code CLI authentication is required (run `kimi login`)",
          retryable: false,
        },
      };
      this.#inspectionCache = result;
      return result;
    }

    // 4. Build Model Catalog
    let modelCatalog: HarnessModelCatalog;
    if (nativeConfig && nativeConfig.models.length > 0) {
      modelCatalog = buildModelCatalogFromConfig(nativeConfig);
    } else {
      modelCatalog = {
        models: [],
        thinkingOptions: [],
      };
    }

    const inspection: HarnessInspection = {
      status: "ready",
      catalog: modelCatalog,
      permissionModes: kimiPermissionModeCatalog,
      capabilities: kimiSessionCapabilities,
    };

    this.#inspectionCache = inspection;
    return inspection;
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    return this.#open(input);
  }

  async #open(
    input: OpenSessionInput,
    internal?: { optionalThinking?: boolean },
  ): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) {
      return err("invalidState", "Adapter is closed");
    }

    const unattended =
      input.kind === "create" && input.executionPolicy === "unattended-full-access";
    if (unattended && input.permissionModeId && input.permissionModeId !== "yolo") {
      return err(
        "invalidRequest",
        "Kimi Code unattended execution requires the yolo Permission Mode",
      );
    }
    if (
      (input.kind === "resume" && input.nativeRef.harnessId !== this.harnessId) ||
      (input.kind === "rollbackLastTurn" && input.sourceRef.harnessId !== this.harnessId)
    ) {
      return err("invalidRequest", "Native Session belongs to a different Harness");
    }
    if (
      "permissionModeId" in input &&
      input.permissionModeId &&
      !isKimiModeId(input.permissionModeId)
    ) {
      return err("invalidRequest", `Unsupported permission mode: ${input.permissionModeId}`);
    }
    const requestedModelAlias = "model" in input ? input.model?.id : undefined;
    const environment = await this.#effectiveEnvironment(input.environment);
    const cwd = input.cwd ?? process.cwd();
    const kimiCodeHome = getKimiCodeHome(this.#options.homeDirectory, environment);

    let executable: string;
    try {
      executable = this.#resolveExecutable({
        ...(this.#options.command ? { command: this.#options.command } : {}),
        environment,
        ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
      });
    } catch (error) {
      return err("notInstalled", error instanceof Error ? error.message : "Kimi CLI not found");
    }

    if (input.kind === "rollbackLastTurn") {
      return this.#rollbackLastTurn(input, executable, {
        ...environment,
        KIMI_CODE_HOME: kimiCodeHome,
      });
    }

    let session: KimiSession | null = null;
    const transport = this.#createTransport({
      cwd,
      command: executable,
      environment,
      ...(this.#options.commandTimeoutMs
        ? { commandTimeoutMs: this.#options.commandTimeoutMs }
        : {}),
      ...(this.#options.closeTimeoutMs ? { closeTimeoutMs: this.#options.closeTimeoutMs } : {}),
      onFault: (error) => session?.handleTransportFault(error),
    });

    const kimiHome = getKimiCodeHome(this.#options.homeDirectory, environment);
    const configPath = path.join(kimiHome, "config.toml");
    let nativeConfig: KimiNativeConfig | null = null;
    try {
      const configContent = await readFile(configPath, "utf8");
      nativeConfig = parseKimiConfigToml(configContent);
    } catch {
      nativeConfig = null;
    }

    const selectedModelAlias = requestedModelAlias ?? nativeConfig?.defaultModel;
    const resolveContextWindow = (modelAlias?: string) =>
      resolveKimiContextWindow(modelAlias, nativeConfig);
    const onSessionClose = () => {
      if (session) this.#sessions.delete(session);
    };

    if (input.kind === "create") {
      try {
        const sessionInfo = await transport.openSession({ kind: "create", cwd });
        if (input.permissionModeId && !isKimiModeId(input.permissionModeId)) {
          throw new Error(`Unsupported permission mode: ${input.permissionModeId}`);
        }
        const permissionModeId = input.permissionModeId ?? (unattended ? "yolo" : undefined);
        const requested = [
          ...(input.model ? [{ id: "model" as const, value: input.model.id }] : []),
          ...(input.thinkingOptionId
            ? [{ id: "thinking" as const, value: input.thinkingOptionId }]
            : []),
          ...(permissionModeId ? [{ id: "mode" as const, value: permissionModeId }] : []),
        ];
        const configOptions = await applyRequestedConfig(
          transport,
          sessionInfo.configOptions,
          requested,
        );
        const state = stateFromConfig(sessionInfo.sessionId, cwd, configOptions);
        const contextWindowTokens = resolveContextWindow(
          state.effectiveModel?.id ?? selectedModelAlias,
        );

        session = new KimiSession({
          transport,
          sessionId: sessionInfo.sessionId,
          cwd,
          initialState: state,
          contextWindowTokens,
          resolveContextWindow,
          kimiCodeHome,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
          onClose: onSessionClose,
        });

        this.#sessions.add(session);
        return ok(session);
      } catch (error) {
        await transport.close().catch(() => undefined);
        return err(
          error instanceof KimiThinkingSelectionError ? "invalidRequest" : "nativeFailure",
          `Failed to create Kimi session: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (input.kind === "fork") {
      const sourceSessionId = input.sourceRef.nativeSessionId;

      if (input.sourceRef.harnessId !== this.harnessId) {
        await transport.close().catch(() => undefined);
        return err("invalidRequest", "Native Session belongs to a different Harness");
      }

      const located = await locateKimiSession(sourceSessionId, {
        kimiCodeHome,
        ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
      });

      if (!located) {
        await transport.close().catch(() => undefined);
        return err("sessionNotFound", `Kimi source native session not found: ${sourceSessionId}`);
      }

      if (
        input.checkpoint.harnessId !== this.harnessId ||
        input.checkpoint.nativeSessionId !== sourceSessionId
      ) {
        await transport.close().catch(() => undefined);
        return err(
          "checkpointNotFound",
          "Kimi Checkpoint does not belong to the source Native Session",
        );
      }

      if (path.resolve(cwd) !== path.resolve(located.state.cwd)) {
        await transport.close().catch(() => undefined);
        return err("unsupported", "Kimi Code cannot fork across different working directories");
      }

      let sourceSnapshot;
      try {
        sourceSnapshot = await readKimiSessionSnapshot(sourceSessionId, {
          kimiCodeHome,
          includePendingNotifications: true,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
        });
      } catch (error) {
        await transport.close().catch(() => undefined);
        return err(
          "nativeFailure",
          `Failed to read Kimi source session snapshot: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const latestTurn = sourceSnapshot.turns.at(-1);
      const latestCheckpoint = latestTurn?.checkpoint;
      if (
        !latestCheckpoint ||
        latestTurn?.outcome.status === "unknown" ||
        latestCheckpoint.checkpointId !== input.checkpoint.checkpointId
      ) {
        await transport.close().catch(() => undefined);
        return err("unsupported", "Kimi native Fork only supports the latest native checkpoint");
      }

      try {
        const sessionInfo = await transport.openSession({
          kind: "fork",
          sessionId: sourceSessionId,
          cwd,
        });
        const configOptions = sessionInfo.configOptions ?? [];
        const state = stateFromConfig(sessionInfo.sessionId, cwd, configOptions);
        const contextWindowTokens = resolveContextWindow(
          state.effectiveModel?.id ?? selectedModelAlias,
        );
        const initialUsage =
          (await readKimiSessionUsage(sessionInfo.sessionId, {
            kimiCodeHome,
            ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
            contextWindowTokens,
          })) ??
          (await readKimiSessionUsage(sourceSessionId, {
            kimiCodeHome,
            ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
            contextWindowTokens,
          }));

        session = new KimiSession({
          transport,
          sessionId: sessionInfo.sessionId,
          cwd,
          initialState: state,
          initialUsage,
          contextWindowTokens,
          resolveContextWindow,
          kimiCodeHome,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
          onClose: onSessionClose,
        });

        this.#sessions.add(session);
        return ok(session);
      } catch (error) {
        await transport.close().catch(() => undefined);
        return err(
          "nativeFailure",
          `Failed to fork Kimi session: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (input.kind === "resume") {
      const sessionId = input.nativeRef.nativeSessionId;

      try {
        const located = await locateKimiSession(sessionId, {
          kimiCodeHome,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
        });
        if (!located) {
          await transport.close().catch(() => undefined);
          return err("sessionNotFound", `Kimi native session not found: ${sessionId}`);
        }
        const sessionInfo = await transport.openSession({
          kind: "load",
          sessionId,
          cwd,
        });

        if (sessionInfo.sessionId !== sessionId)
          throw new Error("Kimi resumed a different Native Session");

        if (input.permissionModeId && !isKimiModeId(input.permissionModeId)) {
          throw new Error(`Unsupported permission mode: ${input.permissionModeId}`);
        }
        const requested = [
          ...(input.model ? [{ id: "model" as const, value: input.model.id }] : []),
          ...(input.thinkingOptionId
            ? [
                {
                  id: "thinking" as const,
                  value: input.thinkingOptionId,
                  ...(internal?.optionalThinking ? { optionalIfUnavailable: true } : {}),
                },
              ]
            : []),
          ...(input.permissionModeId
            ? [{ id: "mode" as const, value: input.permissionModeId }]
            : []),
        ];
        const configOptions = await applyRequestedConfig(
          transport,
          sessionInfo.configOptions,
          requested,
        );
        const state = stateFromConfig(sessionInfo.sessionId, cwd, configOptions);
        const contextWindowTokens = resolveContextWindow(
          state.effectiveModel?.id ?? selectedModelAlias,
        );

        const initialUsage = await readKimiSessionUsage(sessionId, {
          kimiCodeHome,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
          contextWindowTokens,
        });

        session = new KimiSession({
          transport,
          sessionId: sessionInfo.sessionId,
          cwd,
          initialState: state,
          initialUsage,
          contextWindowTokens,
          resolveContextWindow,
          kimiCodeHome,
          ...(this.#options.homeDirectory ? { homeDirectory: this.#options.homeDirectory } : {}),
          onClose: onSessionClose,
        });

        this.#sessions.add(session);
        return ok(session);
      } catch (error) {
        await transport.close().catch(() => undefined);
        return err(
          error instanceof KimiThinkingSelectionError ? "invalidRequest" : "nativeFailure",
          `Failed to resume Kimi session: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    await transport.close().catch(() => undefined);
    return err("unsupported", `Unsupported open kind`);
  }

  async #rollbackLastTurn(
    input: Extract<OpenSessionInput, { kind: "rollbackLastTurn" }>,
    executable: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<HarnessResult<HarnessSession>> {
    const sourceId = input.sourceRef.nativeSessionId;
    const historyOptions = {
      kimiCodeHome: getKimiCodeHome(this.#options.homeDirectory, environment),
    };
    let derivedId: string | undefined;
    try {
      const located = await locateKimiSession(sourceId, historyOptions);
      if (!located) return err("sessionNotFound", "Kimi source session was not found");
      if (path.resolve(input.cwd) !== path.resolve(located.state.cwd))
        return err("unsupported", "Kimi cannot roll back into another working directory");
      for (const candidate of this.#sessions) {
        if (candidate.initialState.nativeRef?.nativeSessionId !== sourceId) continue;
        const snapshot = await candidate.readSnapshot();
        if (!snapshot.ok) return snapshot;
      }
      const snapshot = await readKimiSessionSnapshot(sourceId, {
        ...historyOptions,
        includePendingNotifications: true,
      });
      const commands = await readKimiCommandHistory(sourceId, historyOptions);
      const latest = [...snapshot.turns, ...commands]
        .sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0))
        .at(-1);
      if (!latest) return err("invalidState", "Kimi session has no turn to revise");
      if (latest.nativeTurnRef.nativeTurnKey.startsWith("turn:command:"))
        return err(
          "unsupported",
          "Kimi can revise conversation messages, but cannot undo slash-command side effects",
        );
      if (latest.outcome.status === "unknown")
        return err("sessionBusy", "Kimi's last turn has not reached a confirmed terminal state");

      const rolledBack = await (this.#deps.rollbackNativeSession ?? rollbackKimiNativeSession)({
        command: executable,
        cwd: input.cwd,
        environment,
        sourceSessionId: sourceId,
        timeoutMs: this.#options.commandTimeoutMs ?? 30_000,
      });
      derivedId = rolledBack.sessionId;
      if (derivedId === sourceId) throw new Error("Native rollback returned the source session");
      const derived = await readKimiSessionSnapshot(derivedId, historyOptions);
      const comparable = (turns: typeof snapshot.turns) =>
        turns.map((turn) => ({
          key: turn.nativeTurnRef.nativeTurnKey,
          input: turn.input,
          items: turn.items,
          outcome: turn.outcome,
        }));
      if (!isDeepStrictEqual(comparable(derived.turns), comparable(snapshot.turns.slice(0, -1))))
        throw new Error("Native rollback did not preserve exactly the preceding conversation");
      await copyKimiCommandHistory(commands, derivedId, historyOptions);
      const opened = await this.#open(
        {
          kind: "resume",
          nativeRef: createKimiNativeSessionRef(derivedId, input.cwd),
          cwd: input.cwd,
          environment,
          model: input.model ?? kimiModelRef(rolledBack.model),
          thinkingOptionId:
            input.thinkingOptionId ?? harnessThinkingOptionIdSchema.parse(rolledBack.thinking),
          permissionModeId:
            input.permissionModeId ?? harnessPermissionModeIdSchema.parse(rolledBack.mode),
        },
        { optionalThinking: input.thinkingOptionId === undefined },
      );
      if (!opened.ok) throw new Error(opened.error.message);
      return opened;
    } catch (error) {
      return err(
        error instanceof KimiRollbackError ? error.code : "nativeFailure",
        `${error instanceof Error ? error.message : String(error)}${derivedId ? ` (Original session preserved; derived session: ${derivedId})` : ""}`,
      );
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#inspectionCache = null;
    const inFlight = [...this.#accountInspections];
    for (const entry of inFlight) {
      entry.controller.abort();
    }
    await this.auth.dispose?.();
    await Promise.all(inFlight.map((entry) => entry.promise.catch(() => undefined)));
    await this.sessionImport.close();

    for (const session of [...this.#sessions]) {
      await session.close().catch(() => undefined);
    }
    this.#sessions.clear();
  }
}
