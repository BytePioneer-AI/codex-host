import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessError,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  type HarnessId,
} from "@codexhost/shared-contracts";
import { qoderEnvironment, resolveQoderExecutable } from "./qoder-command.js";
import { extractQoderNativeAuth, projectQoderAccount } from "./qoder-account.js";
import { mapQoderException } from "./qoder-errors.js";
import { checkQoderLogin, qoderLoginRequired } from "./qoder-login-check.js";
import { mapQoderSnapshot } from "./qoder-history.js";
import {
  normalizeStoredQoderModelRef,
  parseQoderModelCatalog,
  parseQoderModelContextWindows,
  qoderModelValue,
} from "./qoder-models.js";
import {
  mapToQoderPermissionMode,
  QODER_PERMISSION_MODE_CATALOG,
} from "./qoder-permission-modes.js";
import { QODER_FALLBACK_COMMAND_CATALOG } from "./qoder-slash-commands.js";
import type {
  ForkSessionOptions,
  ForkSessionResult,
  GetSessionInfoOptions,
  GetSessionMessagesOptions,
  QoderModelInfo,
  QoderOptions,
  QoderQuery,
  QoderQueryFactory,
  SDKSessionInfo,
  SessionMessage,
} from "./qoder-sdk-types.js";
import {
  QoderDaemonPool,
  type QoderDaemonLease,
  type QoderStartDaemon,
} from "./qoder-daemon-pool.js";
import { QoderSession } from "./qoder-sdk-transport.js";
import { loadQoderModels, MODEL_INSPECTION_TIMEOUT_MS } from "./qoder-model-inspection.js";
import { QoderSessionImport } from "./qoder-session-import.js";
import { createQoderUsageStatistics } from "./qoder-usage-statistics.js";

import { QODER_RUNTIMES, qoderAuthForEnvironment, type QoderVariant } from "./qoder-runtime.js";
import {
  createQoderAuth,
  type QoderAuthController,
  type QoderNativeAuthInfo,
  type QoderProbeNativeAuth,
  type QoderRunLogout,
  type QoderSpawnLogin,
} from "./qoder-auth.js";

export interface QoderAdapterOptions {
  variant?: QoderVariant;
  commandOverride?: string;
  environment?: Record<string, string | undefined>;
  authSlotsDir?: string;
  platform?: NodeJS.Platform;
  spawnLogin?: QoderSpawnLogin;
  runLogout?: QoderRunLogout;
  probeNativeAuth?: QoderProbeNativeAuth;
  queryFactory?: QoderQueryFactory;
  forkSession?: (sessionId: string, options?: ForkSessionOptions) => Promise<ForkSessionResult>;
  getSessionMessages?: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
  getSessionInfo?: (
    sessionId: string,
    options?: GetSessionInfoOptions,
  ) => Promise<SDKSessionInfo | undefined>;
  listSessions?: () => Promise<SDKSessionInfo[]>;
  getAvailableModels?: () => Promise<QoderModelInfo[]>;
  resolveExecutable?: typeof resolveQoderExecutable;
  /**
   * Starts a config-scoped SDK daemon. Defaults to the SDK's startDaemon() when no
   * queryFactory is injected; an injected queryFactory runs without daemons unless
   * this is also given.
   */
  startDaemon?: QoderStartDaemon;
}

type QoderInspection =
  | Extract<HarnessInspection, { status: "ready" }>
  | { status: "unavailable" | "notInstalled"; error: HarnessError };

export class QoderAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredQoderModelRef;
  readonly harnessId: HarnessId;
  readonly auth: HarnessAuthCapability;
  readonly #auth: QoderAuthController;
  // Leave room for daemon startup and a CLI login diagnostic after a transport failure.
  readonly availabilityTimeoutMs = 2 * MODEL_INSPECTION_TIMEOUT_MS;
  readonly #variant: QoderVariant;
  readonly commandCatalog = QODER_FALLBACK_COMMAND_CATALOG;
  readonly liveCommandCatalog = true;
  readonly sessionImport: QoderSessionImport;
  readonly usageStatistics: ReturnType<typeof createQoderUsageStatistics>;

  readonly #commandOverride: string | undefined;
  readonly #environment: Record<string, string | undefined>;
  readonly #platform: NodeJS.Platform;
  readonly #queryFactory: QoderQueryFactory | undefined;
  readonly #forkSession: (
    sessionId: string,
    options?: ForkSessionOptions,
  ) => Promise<ForkSessionResult>;
  readonly #getSessionMessages: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
  readonly #getSessionInfo: (
    sessionId: string,
    options?: GetSessionInfoOptions,
  ) => Promise<SDKSessionInfo | undefined>;
  readonly #getAvailableModels: (() => Promise<QoderModelInfo[]>) | undefined;
  readonly #resolveExecutable: typeof resolveQoderExecutable;

  readonly #sessions = new Set<HarnessSession>();
  readonly #inspections = new Map<string, Extract<HarnessInspection, { status: "ready" }>>();
  readonly #modelContextWindows = new Map<string, Readonly<Record<string, number>>>();
  readonly #inFlightInspections = new Map<string, Promise<QoderInspection>>();
  readonly #inspectionTasks = new Set<Promise<QoderInspection>>();
  readonly #daemons: QoderDaemonPool | undefined;
  readonly #inspectionController = new AbortController();
  #inFlightNativeAccountProbe:
    | { readonly generation: number; readonly promise: Promise<QoderNativeAuthInfo | null> }
    | undefined;
  #closed = false;

  constructor(options: QoderAdapterOptions = {}) {
    this.#variant = options.variant ?? "global";
    const runtime = QODER_RUNTIMES[this.#variant];
    this.harnessId = harnessIdSchema.parse(runtime.harnessId);
    this.#commandOverride =
      options.commandOverride ?? options.environment?.[runtime.commandEnvironmentVariable];
    this.#environment = qoderEnvironment(options.environment, this.#variant);
    this.usageStatistics = createQoderUsageStatistics(
      { ...process.env, ...options.environment },
      this.#variant,
    );
    this.#platform = options.platform ?? process.platform;
    const startDaemon =
      options.startDaemon ??
      (options.queryFactory === undefined
        ? async (config: Parameters<QoderStartDaemon>[0]) =>
            (await runtime.loadSdk()).startDaemon(config)
        : undefined);
    this.#daemons = startDaemon ? new QoderDaemonPool(startDaemon) : undefined;
    this.#queryFactory = options.queryFactory;
    this.#forkSession =
      options.forkSession ?? (async (...args) => (await runtime.loadSdk()).forkSession(...args));
    this.#getSessionMessages =
      options.getSessionMessages ??
      (async (...args) => (await runtime.loadSdk()).getSessionMessages(...args));
    this.#getSessionInfo =
      options.getSessionInfo ??
      (async (...args) => (await runtime.loadSdk()).getSessionInfo(...args));
    this.sessionImport = new QoderSessionImport({
      harnessId: this.harnessId,
      displayName: this.#variant === "cn" ? "Qoder CN" : "Qoder",
      listSessions: options.listSessions ?? (async () => (await runtime.loadSdk()).listSessions()),
      getSessionInfo: this.#getSessionInfo,
    });
    this.#getAvailableModels = options.getAvailableModels;
    this.#resolveExecutable =
      options.resolveExecutable ??
      ((input, dependencies) =>
        resolveQoderExecutable({ ...input, variant: this.#variant }, dependencies));
    this.#auth = createQoderAuth({
      variant: this.#variant,
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      environment: this.#environment,
      resolveExecutable: () =>
        this.#resolveExecutable({
          ...(this.#commandOverride ? { command: this.#commandOverride } : {}),
          environment: this.#environment as NodeJS.ProcessEnv,
          platform: this.#platform,
        }),
      ...(options.spawnLogin ? { spawnLogin: options.spawnLogin } : {}),
      ...(options.runLogout ? { runLogout: options.runLogout } : {}),
      probeNativeAuth:
        options.probeNativeAuth ?? ((probeOptions) => this.#probeNativeAuth(probeOptions)),
      onAuthChanged: () => {
        this.#inspections.clear();
        this.#modelContextWindows.clear();
        this.#inFlightInspections.clear();
      },
    });
    this.auth = this.#auth;
  }

  /** Leases a daemon owning this launch config, or undefined when daemons are not managed. */
  async #leaseDaemon(input: {
    environment: Record<string, string | undefined>;
    pathToQoderCLIExecutable?: string;
  }): Promise<QoderDaemonLease | undefined> {
    if (!this.#daemons) return undefined;
    return this.#daemons.acquire({
      auth: qoderAuthForEnvironment(this.#variant, input.environment),
      env: input.environment,
      ...(input.pathToQoderCLIExecutable
        ? { pathToQoderCLIExecutable: input.pathToQoderCLIExecutable }
        : {}),
    });
  }

  /** Query options for a probe; launch config goes to the daemon when one is leased. */
  #probeLaunchOptions(
    lease: QoderDaemonLease | undefined,
    executable: string | undefined,
    environment: Record<string, string | undefined>,
  ): Partial<QoderOptions> {
    if (lease) return { daemon: lease.daemon };
    return {
      ...(executable ? { pathToQoderCLIExecutable: executable } : {}),
      env: environment,
      auth: qoderAuthForEnvironment(this.#variant, environment),
    };
  }

  async #queryAccountAndUsage(
    environment: Record<string, string | undefined>,
  ): Promise<{ usage: unknown; identity: unknown; timedOut: boolean }> {
    let probe: QoderQuery | undefined;
    let lease: QoderDaemonLease | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const executable = this.#resolveExecutable({
        ...(this.#commandOverride ? { command: this.#commandOverride } : {}),
        environment: environment as NodeJS.ProcessEnv,
        platform: this.#platform,
      });
      const query = this.#queryFactory ?? (await QODER_RUNTIMES[this.#variant].loadSdk()).query;
      lease = await this.#leaseDaemon({
        environment,
        pathToQoderCLIExecutable: executable,
      });
      probe = query({
        prompt: "",
        options: {
          cwd: process.cwd(),
          ...this.#probeLaunchOptions(lease, executable, environment),
        },
      });
      if (!probe.getUsageInfo && !probe.accountInfo) {
        return { usage: undefined, identity: undefined, timedOut: false };
      }
      return await Promise.race([
        Promise.all([
          Promise.resolve(probe.getUsageInfo?.()).catch(() => undefined),
          Promise.resolve(probe.accountInfo?.()).catch(() => undefined),
        ]).then(([usage, identity]) => ({ usage, identity, timedOut: false })),
        new Promise<{ usage: undefined; identity: undefined; timedOut: true }>((resolve) => {
          timer = setTimeout(
            () => resolve({ usage: undefined, identity: undefined, timedOut: true }),
            10_000,
          );
          timer.unref?.();
        }),
      ]);
    } catch {
      return { usage: undefined, identity: undefined, timedOut: false };
    } finally {
      clearTimeout(timer);
      try {
        await probe?.close();
      } catch {
        // The quota probe must not leak a query process.
      }
      await lease?.release();
    }
  }

  async #probeNativeAuth(probeOptions?: {
    refresh?: boolean;
  }): Promise<QoderNativeAuthInfo | null> {
    if (this.#closed) return null;
    const inFlight = this.#inFlightNativeAccountProbe;
    if (
      !probeOptions?.refresh &&
      inFlight &&
      inFlight.generation === this.#auth.getNativeAuthGeneration()
    ) {
      return inFlight.promise;
    }
    const runtime = QODER_RUNTIMES[this.#variant];
    const nativeEnvironment: Record<string, string | undefined> = { ...this.#environment };
    delete nativeEnvironment[runtime.accessTokenEnvironmentVariable];
    const environment = qoderEnvironment(nativeEnvironment, this.#variant);
    const raw = await this.#queryAccountAndUsage(environment);
    return raw.timedOut ? null : extractQoderNativeAuth(raw.usage, raw.identity);
  }

  async inspectAccount() {
    if (this.#closed) return null;
    try {
      const resolved = await this.#auth.resolveAuthEnvironment(this.#environment);
      const environment = qoderEnvironment(resolved.environment, this.#variant);
      const isNative = resolved.mode === "native";
      let resolveNativeProbe: ((info: QoderNativeAuthInfo | null) => void) | undefined;
      let nativeProbeEntry:
        | { readonly generation: number; readonly promise: Promise<QoderNativeAuthInfo | null> }
        | undefined;
      if (isNative) {
        const promise = new Promise<QoderNativeAuthInfo | null>((resolve) => {
          resolveNativeProbe = resolve;
        });
        nativeProbeEntry = { generation: resolved.generation, promise };
        this.#inFlightNativeAccountProbe = nativeProbeEntry;
      }
      try {
        const raw = await this.#queryAccountAndUsage(environment);
        if (isNative) {
          const nativeInfo = raw.timedOut ? null : extractQoderNativeAuth(raw.usage, raw.identity);
          if (!raw.timedOut) {
            this.#auth.seedNativeAuth(nativeInfo, resolved.generation);
          }
          resolveNativeProbe?.(nativeInfo);
        }
        return raw.timedOut ? null : projectQoderAccount(raw.usage, raw.identity);
      } catch {
        resolveNativeProbe?.(null);
        return null;
      } finally {
        if (nativeProbeEntry && this.#inFlightNativeAccountProbe === nativeProbeEntry) {
          this.#inFlightNativeAccountProbe = undefined;
        }
      }
    } catch {
      return null;
    }
  }

  async inspect(input?: InspectHarnessInput): Promise<QoderInspection> {
    const cacheKey = input?.cwd ?? "";
    if (this.#closed) {
      return {
        status: "unavailable",
        error: { code: "invalidState", message: "Qoder adapter is closed", retryable: false },
      };
    }

    if (input?.refresh) {
      this.#inspections.clear();
      this.#modelContextWindows.clear();
      this.#inFlightInspections.clear();
    } else {
      const cached = this.#inspections.get(cacheKey);
      if (cached) return cached;

      const inFlight = this.#inFlightInspections.get(cacheKey);
      if (inFlight) return inFlight;
    }

    const task = Promise.resolve().then(async (): Promise<QoderInspection> => {
      try {
        const environment = qoderEnvironment(
          await this.#auth.resolveEnvironment(this.#environment),
          this.#variant,
        );
        const executable = this.#resolveExecutable({
          ...(this.#commandOverride ? { command: this.#commandOverride } : {}),
          environment: environment as NodeJS.ProcessEnv,
          platform: this.#platform,
        });

        let rawModels: QoderModelInfo[] | undefined;
        if (this.#getAvailableModels) {
          try {
            rawModels = await loadQoderModels(
              { getAvailableModels: this.#getAvailableModels },
              new AbortController(),
              this.#inspectionController.signal,
            );
          } catch (error) {
            return { status: "unavailable", error: mapQoderException(error) };
          }
        } else {
          let stderr = "";
          let lease: QoderDaemonLease | undefined;
          try {
            const query =
              this.#queryFactory ?? (await QODER_RUNTIMES[this.#variant].loadSdk()).query;
            lease = await this.#leaseDaemon({
              environment,
              pathToQoderCLIExecutable: executable,
            });
            const controller = new AbortController();
            const probeQuery = query({
              prompt: "",
              options: {
                cwd: input?.cwd ?? process.cwd(),
                abortController: controller,
                stderr: (chunk) => {
                  stderr = (stderr + chunk).slice(-8192);
                },
                ...this.#probeLaunchOptions(lease, executable, environment),
              },
            });
            try {
              if (probeQuery.getAvailableModels) {
                rawModels = await loadQoderModels(
                  probeQuery,
                  controller,
                  this.#inspectionController.signal,
                );
              }
            } finally {
              // Stop an abandoned probe's daemon before waiting for its Session close handshake.
              if (controller.signal.aborted) await lease?.release();
              try {
                await probeQuery.close();
              } catch {
                // Ignore query close error
              }
            }
          } catch (error) {
            const needsLogin =
              qoderLoginRequired(stderr + (lease?.stderr() ?? "")) ||
              (error instanceof Error &&
                error.message === "Transport closed" &&
                qoderAuthForEnvironment(this.#variant, environment).type === "qodercli" &&
                (await checkQoderLogin(
                  executable,
                  environment,
                  input?.cwd,
                  this.#inspectionController.signal,
                )));
            const result: QoderInspection = {
              status: "unavailable",
              error: needsLogin
                ? {
                    code: "authenticationRequired",
                    message: `Please run ${this.#variant === "cn" ? "qoderclicn" : "qodercli"} login to authenticate.`,
                    retryable: false,
                  }
                : mapQoderException(error),
            };
            return result;
          } finally {
            await lease?.release();
          }
        }

        const catalog = parseQoderModelCatalog(rawModels);
        const catalogContextWindows = parseQoderModelContextWindows(rawModels);
        const result: Extract<HarnessInspection, { status: "ready" }> = {
          status: "ready",
          catalog,
          permissionModes: QODER_PERMISSION_MODE_CATALOG,
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: catalog.thinkingOptions.length > 0,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: {
              fork: true,
              forkAcrossCwd: false,
              rollbackLastTurn: true,
            },
          },
        };

        if (!this.#closed && this.#inFlightInspections.get(cacheKey) === task) {
          this.#inspections.set(cacheKey, result);
          this.#modelContextWindows.set(cacheKey, catalogContextWindows);
        }
        return result;
      } catch {
        const errorResult: QoderInspection = {
          status: "notInstalled",
          error: {
            code: "notInstalled",
            message: "Qoder CLI is not installed",
            retryable: false,
          },
        };
        return errorResult;
      } finally {
        this.#inspectionTasks.delete(task);
        if (this.#inFlightInspections.get(cacheKey) === task) {
          this.#inFlightInspections.delete(cacheKey);
        }
      }
    });

    this.#inspectionTasks.add(task);
    this.#inFlightInspections.set(cacheKey, task);
    return task;
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if ("model" in input && input.model && !qoderModelValue(input.model)) {
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Invalid Qoder Model Ref", retryable: false },
      };
    }
    if (
      "permissionModeId" in input &&
      input.permissionModeId &&
      !mapToQoderPermissionMode(input.permissionModeId)
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Invalid Qoder permission mode",
          retryable: false,
        },
      };
    }
    let permissionModeId = "permissionModeId" in input ? input.permissionModeId : undefined;
    if (input.kind === "create" && input.executionPolicy === "unattended-full-access") {
      if (permissionModeId && !["bypassPermissions", "yolo"].includes(permissionModeId)) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "unattended-full-access requires Qoder bypassPermissions",
            retryable: false,
          },
        };
      }
      permissionModeId = harnessPermissionModeIdSchema.parse("bypassPermissions");
    }
    const environment = qoderEnvironment(
      await this.#auth.resolveEnvironment(this.#environment, input.environment),
      this.#variant,
    );
    let pathToQoderCLIExecutable: string | undefined;
    try {
      pathToQoderCLIExecutable = this.#resolveExecutable({
        ...(this.#commandOverride ? { command: this.#commandOverride } : {}),
        environment: environment as NodeJS.ProcessEnv,
        platform: this.#platform,
      });
    } catch {
      // Ignored if queryFactory is injected
    }

    let sessionId: string;
    let openResumeId: string | undefined;
    if (input.kind === "create") {
      sessionId = randomUUID();
    } else if (input.kind === "resume") {
      const id = input.nativeRef?.nativeSessionId;
      if (!id || typeof id !== "string" || input.nativeRef.harnessId !== this.harnessId) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Native session ref missing nativeSessionId or belongs to another Harness",
            retryable: false,
          },
        };
      }
      sessionId = id;
      openResumeId = id;
    } else if (input.kind === "fork") {
      const sourceRef = nativeSessionRefSchema.safeParse(input.sourceRef);
      const checkpoint = nativeCheckpointRefSchema.safeParse(input.checkpoint);
      if (
        !sourceRef.success ||
        sourceRef.data.harnessId !== this.harnessId ||
        !checkpoint.success ||
        checkpoint.data.harnessId !== this.harnessId ||
        checkpoint.data.nativeSessionId !== sourceRef.data.nativeSessionId
      ) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Qoder Fork identity does not belong to the source Session",
            retryable: false,
          },
        };
      }

      let sourceInfo: SDKSessionInfo | undefined;
      try {
        sourceInfo = await this.#getSessionInfo(sourceRef.data.nativeSessionId, { dir: input.cwd });
      } catch {
        // Ignore info lookup failure
      }
      if (sourceInfo?.cwd && path.resolve(sourceInfo.cwd) !== path.resolve(input.cwd)) {
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: "Qoder cannot Fork across working directories",
            retryable: false,
          },
        };
      }

      let derivedSessionId: string;
      try {
        const forked = await this.#forkSession(sourceRef.data.nativeSessionId, {
          dir: input.cwd,
          upToMessageId: checkpoint.data.checkpointId,
        });
        derivedSessionId = forked.sessionId;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isNotFound =
          message.toLowerCase().includes("not found") ||
          message.toLowerCase().includes("cannot find");
        return {
          ok: false,
          error: {
            code: isNotFound ? "checkpointNotFound" : "nativeFailure",
            message: `Qoder native fork failed: ${message}`,
            retryable: false,
          },
        };
      }

      sessionId = derivedSessionId;
      openResumeId = derivedSessionId;
    } else if (input.kind === "rollbackLastTurn") {
      const sourceRef = nativeSessionRefSchema.safeParse(input.sourceRef);
      if (!sourceRef.success || sourceRef.data.harnessId !== this.harnessId) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Native session ref missing or invalid for Qoder rollbackLastTurn",
            retryable: false,
          },
        };
      }

      let sourceMessages: SessionMessage[];
      try {
        sourceMessages = await this.#getSessionMessages(sourceRef.data.nativeSessionId, {
          dir: input.cwd,
          view: "historical",
        });
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "nativeFailure",
            message:
              error instanceof Error ? error.message : "Failed to read Qoder session history",
            retryable: false,
          },
        };
      }

      const snapshot = mapQoderSnapshot(
        sourceMessages,
        sourceRef.data.nativeSessionId,
        this.harnessId,
      );
      if (snapshot.turns.length === 0) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Qoder session has no turn to roll back",
            retryable: false,
          },
        };
      }

      if (snapshot.turns.length === 1) {
        sessionId = randomUUID();
        openResumeId = undefined;
      } else {
        const retainedTurn = snapshot.turns[snapshot.turns.length - 2];
        const checkpointId =
          retainedTurn?.checkpoint?.checkpointId ?? retainedTurn?.nativeTurnRef?.nativeTurnKey;
        if (!checkpointId) {
          return {
            ok: false,
            error: {
              code: "checkpointNotFound",
              message: "Qoder rollback checkpoint is unavailable",
              retryable: false,
            },
          };
        }

        let derivedSessionId: string;
        try {
          const forked = await this.#forkSession(sourceRef.data.nativeSessionId, {
            dir: input.cwd,
            upToMessageId: checkpointId,
          });
          derivedSessionId = forked.sessionId;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const isNotFound =
            message.toLowerCase().includes("not found") ||
            message.toLowerCase().includes("cannot find");
          return {
            ok: false,
            error: {
              code: isNotFound ? "checkpointNotFound" : "nativeFailure",
              message: `Qoder native rollback fork failed: ${message}`,
              retryable: false,
            },
          };
        }

        sessionId = derivedSessionId;
        openResumeId = derivedSessionId;
      }
    } else {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "Unsupported session kind",
          retryable: false,
        },
      };
    }

    // Desktop catalog discovery may omit cwd. Only a project-scoped inspection can
    // supply the configuration for this Session; a Host-cwd catalog is not a substitute.
    const inspection = await this.inspect({ cwd: input.cwd });
    if (inspection.status !== "ready") return { ok: false, error: inspection.error };
    const catalog = inspection.catalog;
    const catalogContextWindows = this.#modelContextWindows.get(input.cwd);

    let session: QoderSession;
    let lease: QoderDaemonLease | undefined;
    try {
      // Each distinct launch config (including CODEXHOST_THREAD_ID) gets its own daemon.
      const query = this.#queryFactory ?? (await QODER_RUNTIMES[this.#variant].loadSdk()).query;
      lease = await this.#leaseDaemon({
        environment,
        ...(pathToQoderCLIExecutable ? { pathToQoderCLIExecutable } : {}),
      });
      if (this.#closed) throw new Error("Qoder adapter is closed");
      const sessionLease = lease;
      session = new QoderSession({
        variant: this.#variant,
        sessionId,
        cwd: input.cwd,
        environment,
        ...("model" in input && input.model ? { model: input.model } : {}),
        ...(permissionModeId ? { permissionModeId } : {}),
        ...("thinkingOptionId" in input && input.thinkingOptionId
          ? { thinkingOptionId: input.thinkingOptionId }
          : {}),
        ...(catalog ? { catalog } : {}),
        ...(catalogContextWindows && Object.keys(catalogContextWindows).length > 0
          ? { catalogContextWindows }
          : {}),
        ...(openResumeId ? { resume: openResumeId } : {}),
        queryFactory: query,
        getSessionMessages: this.#getSessionMessages,
        ...(pathToQoderCLIExecutable ? { pathToQoderCLIExecutable } : {}),
        ...(sessionLease ? { daemon: sessionLease.daemon } : {}),
        onClosed: () => {
          this.#sessions.delete(session);
          void sessionLease?.release();
        },
      });
    } catch (error) {
      await lease?.release();
      return { ok: false, error: mapQoderException(error) };
    }

    this.#sessions.add(session);
    return { ok: true, value: session };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#inspectionController.abort(new Error("Qoder adapter is closed"));
    const inspections = [...this.#inspectionTasks];
    const sessions = [...this.#sessions];
    this.#sessions.clear();
    this.#inspections.clear();
    this.#modelContextWindows.clear();
    this.#inFlightInspections.clear();
    this.#inFlightNativeAccountProbe = undefined;
    await Promise.all([
      this.sessionImport.close(),
      Promise.resolve(this.#auth.dispose?.()),
      ...sessions.map((s) => s.close()),
    ]);
    await this.#daemons?.close();
    await Promise.all(inspections);
  }
}
