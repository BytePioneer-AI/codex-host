import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { commandInvocation, terminateWindowsProcessTree } from "@codexhost/harness-discovery";

import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
  type Client,
  type InitializeResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

import { parseKiroAvailableCommands, type KiroAvailableCommand } from "./kiro-slash-commands.js";
import { KiroExecutableError, kiroInvocation, resolveKiroExecutable } from "./command.js";
import type { KiroUserInputParams, KiroUserInputResult } from "./projection.js";
import {
  confirmedKiroConfig,
  hasIncompleteKiroModelCatalog,
  hasPlaceholderKiroModelOption,
  kiroConfigValue,
  parseKiroCliModels,
  parseKiroModelCatalog,
  preferKiroConfigOptions,
  kiroThinkingState,
} from "./models.js";

export type KiroTransportFaultKind =
  | "notInstalled"
  | "authenticationRequired"
  | "unavailable"
  | "protocolError"
  | "processExited"
  | "checkpointNotFound"
  | "unsupported"
  | "invalidRequest";

export class KiroTransportError extends Error {
  readonly diagnostic: string | undefined;

  constructor(
    readonly kind: KiroTransportFaultKind,
    message: string,
    options?: ErrorOptions & { diagnostic?: string },
  ) {
    super(message, options);
    this.diagnostic = options?.diagnostic;
    this.name = "KiroTransportError";
  }
}

export interface KiroRateLimitInfo {
  message?: string | undefined;
  resetsAt?: string | undefined;
  retryAfterMs?: number | undefined;
  reason?: string | undefined;
}

export const KIRO_ACP_CLIENT_INFO = {
  name: "codexhost",
  version: "1",
} as const;

export type KiroTransportEvent =
  | {
      type: "user.text";
      text: string;
      messageId?: string | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      type: "agent.text";
      text: string;
      messageId?: string | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      type: "agent.thought";
      text: string;
      messageId?: string | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      type: "tool.call";
      callId: string;
      title: string;
      name?: string | undefined;
      kind?: string | undefined;
      status?: string | undefined;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown[] | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      type: "tool.update";
      callId: string;
      title?: string | null | undefined;
      name?: string | null | undefined;
      kind?: string | null | undefined;
      status?: string | null | undefined;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown[] | null | undefined;
      metadata?: Record<string, unknown> | undefined;
    }
  | { type: "usage"; update: SessionUpdate; metadata?: Record<string, unknown> | undefined }
  | {
      type: "error.rate_limit";
      info: KiroRateLimitInfo;
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      type: "compaction.completed";
      outcome: "succeeded" | "failed";
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      type: "turn.completed";
      nativeTurnKey: string;
      stopReason: string;
      metadata?: Record<string, unknown> | undefined;
    };

export interface KiroAcpTransportOptions {
  cwd: string;
  command?: string | undefined;
  environment?: NodeJS.ProcessEnv | undefined;
  commandTimeoutMs?: number | undefined;
  closeTimeoutMs?: number | undefined;
  onFault?: ((error: KiroTransportError) => void) | undefined;
  onUsage?: ((event: Extract<KiroTransportEvent, { type: "usage" }>) => void) | undefined;
  onTitle?: ((title: string) => void) | undefined;
  onConfigOptions?: ((configOptions: unknown[]) => void) | undefined;
  onModeUpdate?: ((modeId: string) => void) | undefined;
  onRateLimit?: ((info: KiroRateLimitInfo) => void) | undefined;
}

export interface KiroForkOpenInput {
  kind: "fork";
  sourceSessionId: string;
  sourceCwd: string;
  checkpointMessageId: string;
  modelId?: string | undefined;
  autopilot?: "on" | "off" | undefined;
  effortLevel?: string | undefined;
}

export interface KiroRollbackOpenInput {
  kind: "rollbackLastTurn";
  sourceSessionId: string;
  sourceCwd: string;
  checkpointMessageId: string;
  modelId?: string | undefined;
  autopilot?: "on" | "off" | undefined;
  effortLevel?: string | undefined;
}

export type KiroOpenInput = { policyPreset?: "allow-all" } & (
  | {
      kind: "create";
      modelId?: string | undefined;
      autopilot?: "on" | "off" | undefined;
      modeId?: string | undefined;
      effortLevel?: string | undefined;
    }
  | {
      kind: "resume";
      sessionId: string;
      modelId?: string | undefined;
      autopilot?: "on" | "off" | undefined;
      effortLevel?: string | undefined;
    }
  | KiroForkOpenInput
  | KiroRollbackOpenInput
);

export interface KiroOpenResult {
  initialize: InitializeResponse;
  session: NewSessionResponse | LoadSessionResponse;
  sessionId: string;
  configOptions?: unknown[] | undefined;
  replay: KiroTransportEvent[];
}

interface ActivePrompt {
  onEvent(event: KiroTransportEvent): void;
  onPermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  onQuestion(params: KiroUserInputParams): Promise<KiroUserInputResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAuthErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("auth_required") ||
    lower.includes("authentication") ||
    lower.includes("not logged in") ||
    lower.includes("not log in") ||
    lower.includes("sign in") ||
    lower.includes("unauthorized")
  );
}

export function isUnauthenticatedInitialize(
  initialize: InitializeResponse,
  stderrTail = "",
): boolean {
  if (initialize.agentCapabilities?.loadSession === false) return true;
  if (
    Array.isArray(initialize.authMethods) &&
    initialize.authMethods.some((method) => isRecord(method) && method.id === "kiro-login")
  ) {
    return true;
  }
  return stderrTail.length > 0 && isAuthErrorText(stderrTail);
}

function parseRateLimitInfo(params: Record<string, unknown>): KiroRateLimitInfo {
  const message =
    typeof params.message === "string" && params.message.trim()
      ? params.message.trim()
      : typeof params.error === "string" && params.error.trim()
        ? params.error.trim()
        : undefined;
  const reason =
    typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;
  const retryAfterMs =
    typeof params.retryAfterMs === "number" && Number.isFinite(params.retryAfterMs)
      ? params.retryAfterMs
      : typeof params.retryAfter === "number" && Number.isFinite(params.retryAfter)
        ? params.retryAfter * 1_000
        : undefined;
  let resetsAt: string | undefined;
  if (typeof params.resetsAt === "string" && params.resetsAt.trim()) {
    resetsAt = params.resetsAt.trim();
  } else if (typeof params.resetAt === "string" && params.resetAt.trim()) {
    resetsAt = params.resetAt.trim();
  } else if (retryAfterMs !== undefined && retryAfterMs > 0) {
    resetsAt = new Date(Date.now() + retryAfterMs).toISOString();
  }
  return {
    ...(message ? { message } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(reason ? { reason } : {}),
  };
}

function classifyStartupError(error: unknown, stderr = ""): KiroTransportError {
  if (error instanceof KiroExecutableError) {
    return new KiroTransportError("notInstalled", error.message, { cause: error });
  }
  if (isAuthErrorText(`${errorText(error)}\n${stderr}`)) {
    return new KiroTransportError(
      "authenticationRequired",
      "Kiro CLI authentication is required (run `kiro-cli login`)",
      {
        cause: error,
      },
    );
  }
  if (error instanceof KiroTransportError) return error;
  return new KiroTransportError("unavailable", "Kiro CLI could not start", { cause: error });
}

class KiroRequestTimeoutError extends KiroTransportError {}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, operation: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(
        () => reject(new KiroRequestTimeoutError("unavailable", `${operation} timed out`)),
        milliseconds,
      );
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return Promise.race([
    new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

async function signalProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(child.pid, {
      hasExited: () => child.exitCode !== null || child.signalCode !== null,
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ESRCH") throw error;
  }
}

export function resolveTransportEnvironment(
  overrides: NodeJS.ProcessEnv | undefined,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base };
  if (!overrides) return merged;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export class KiroAcpTransport {
  readonly #options: KiroAcpTransportOptions;
  readonly #commandTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  #activePrompt: ActivePrompt | null = null;
  #child: ChildProcessWithoutNullStreams | null = null;
  #closed = false;
  #closing = false;
  #connection: ClientSideConnection | null = null;
  #initialize: InitializeResponse | null = null;
  #replay: KiroTransportEvent[] | null = null;
  #sessionId: string | null = null;
  #policyPreset: "allow-all" | undefined;
  #availableCommands: KiroAvailableCommand[] | null = null;
  #stderrTail = "";
  readonly #configUpdates = new Set<{
    update(params: SessionNotification): void;
    cancel(error?: KiroTransportError): void;
  }>();

  constructor(options: KiroAcpTransportOptions) {
    this.#options = options;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
  }

  get sessionId(): string {
    if (!this.#sessionId) throw new Error("Kiro ACP Session is not open");
    return this.#sessionId;
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  get policyPreset(): "allow-all" | undefined {
    return this.#policyPreset;
  }

  async #supportsAllowAll(initialize: InitializeResponse): Promise<boolean> {
    const kiro = initialize.agentCapabilities?._meta?.kiro;
    const method = "_kiro/permissions/presets/list";
    if (
      !this.#connection ||
      !isRecord(kiro) ||
      !Array.isArray(kiro.extensionMethods) ||
      !kiro.extensionMethods.includes(method)
    )
      return false;
    const result = await withTimeout(
      this.#connection.request(method, {}),
      this.#commandTimeoutMs,
      "Kiro policy preset discovery",
    );
    return (
      isRecord(result) &&
      Array.isArray(result.presets) &&
      result.presets.some((preset) => isRecord(preset) && preset.id === "allow-all")
    );
  }

  async inspect(): Promise<unknown> {
    if (this.#sessionId) throw new Error("Kiro ACP inspection cannot reuse an open Session");
    try {
      const initialize = await this.#ensureInitialized();
      if (isUnauthenticatedInitialize(initialize, this.#stderrTail)) {
        throw new KiroTransportError(
          "authenticationRequired",
          "Kiro CLI authentication is required (run `kiro-cli login`)",
        );
      }
      const kiro = initialize.agentCapabilities?._meta?.kiro;
      if (
        isRecord(kiro) &&
        Array.isArray(kiro.extensionMethods) &&
        kiro.extensionMethods.includes("_kiro/config/template")
      ) {
        const connection = this.#connection;
        const method = initialize.authMethods?.[0];
        if (!connection || !method) {
          throw new KiroTransportError(
            "unavailable",
            "Kiro configuration discovery is unavailable",
          );
        }
        await withTimeout(
          connection.authenticate({ methodId: method.id }),
          this.#commandTimeoutMs,
          "Kiro authentication",
        );
        // Authentication starts an asynchronous catalog refresh. The template is
        // session-free and preserves effort metadata omitted by CLI --list-models.
        const deadline = Date.now() + this.#commandTimeoutMs;
        while (Date.now() < deadline) {
          const template = await withTimeout(
            connection.request("_kiro/config/template", {}),
            Math.max(1, deadline - Date.now()),
            "Kiro configuration discovery",
          );
          const templateOptions = isRecord(template) ? template.configOptions : undefined;
          const catalog = parseKiroModelCatalog(templateOptions);
          if (!hasIncompleteKiroModelCatalog(templateOptions) && catalog.models.length > 0) {
            return {
              ...initialize,
              catalog,
              supportsAllowAll: await this.#supportsAllowAll(initialize).catch(() => false),
            };
          }
          await delay(Math.min(250, Math.max(0, deadline - Date.now())));
        }
        throw new KiroTransportError("unavailable", "Kiro returned no native model catalog");
      }
      const environment = resolveTransportEnvironment(this.#options.environment);
      const executable = resolveKiroExecutable({
        ...(this.#options.command ? { command: this.#options.command } : {}),
        environment,
      });
      const invocation = commandInvocation(
        executable,
        ["chat", "--list-models", "--format", "json"],
        environment,
        process.platform,
      );
      const { stdout } = await promisify(execFile)(invocation.command, invocation.arguments, {
        cwd: this.#options.cwd,
        env: environment,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        timeout: this.#commandTimeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      });
      return {
        ...initialize,
        catalog: parseKiroCliModels(JSON.parse(stdout)),
        supportsAllowAll: await this.#supportsAllowAll(initialize).catch(() => false),
      };
    } catch (error) {
      await this.close().catch(() => undefined);
      throw classifyStartupError(error, this.#stderrTail);
    }
  }

  /** Session-free read-only account usage query via `_kiro/account/getUsage`. */
  async queryAccountUsage(): Promise<unknown> {
    if (this.#sessionId) {
      throw new Error("Kiro account usage probe cannot reuse an open Session");
    }
    try {
      const initialize = await this.#ensureInitialized();
      if (isUnauthenticatedInitialize(initialize, this.#stderrTail)) {
        throw new KiroTransportError(
          "authenticationRequired",
          "Kiro CLI authentication is required (run `kiro-cli login`)",
        );
      }
      const connection = this.#connection;
      if (!connection) {
        throw new KiroTransportError("unavailable", "Kiro ACP is unavailable");
      }
      return await withTimeout(
        connection.request("_kiro/account/getUsage", {}),
        this.#commandTimeoutMs,
        "Kiro account usage",
      );
    } catch (error) {
      throw classifyStartupError(error, this.#stderrTail);
    } finally {
      await this.close().catch(() => undefined);
    }
  }

  async open(input: KiroOpenInput): Promise<KiroOpenResult> {
    if (this.#sessionId || this.#closed) {
      throw new Error("Kiro ACP Transport cannot be opened twice");
    }
    try {
      const initialize = await this.#ensureInitialized();
      const connection = this.#connection;
      if (!connection) throw new KiroTransportError("unavailable", "Kiro ACP is unavailable");

      // The preset is accepted or rejected as part of the native open. Never write
      // a preset store or treat an Autopilot acknowledgement as a policy grant.
      if (input.policyPreset && !(await this.#supportsAllowAll(initialize))) {
        throw new KiroTransportError(
          "unsupported",
          "This Kiro CLI does not offer the allow-all policy preset",
        );
      }
      const sessionParams = {
        cwd: this.#options.cwd,
        mcpServers: [],
        ...(input.policyPreset ? { _meta: { kiro: { policyPreset: [input.policyPreset] } } } : {}),
      };
      this.#replay = [];

      let openSessionId: string | null = null;
      let latestOpenConfigOptions: unknown[] | undefined;
      const bufferedOpenConfigs = new Map<string, unknown[]>();
      const catalogReady = Promise.withResolvers<unknown[]>();
      void catalogReady.promise.catch(() => undefined);

      const openConfigListener = {
        update: (params: SessionNotification) => {
          if (
            params.update.sessionUpdate !== "config_option_update" ||
            !Array.isArray(params.update.configOptions)
          ) {
            return;
          }
          const options = params.update.configOptions;
          if (!openSessionId) {
            bufferedOpenConfigs.set(
              params.sessionId,
              preferKiroConfigOptions(bufferedOpenConfigs.get(params.sessionId), options),
            );
            return;
          }
          if (params.sessionId !== openSessionId) return;
          latestOpenConfigOptions = preferKiroConfigOptions(latestOpenConfigOptions, options);
          if (!hasIncompleteKiroModelCatalog(options)) {
            catalogReady.resolve(options);
          }
        },
        cancel: (error?: KiroTransportError) =>
          catalogReady.reject(
            error ??
              new KiroTransportError("unavailable", "Kiro Session closed during initialization"),
          ),
      };
      this.#configUpdates.add(openConfigListener);

      const bindOpenSession = (
        id: string,
        initial: unknown[] | undefined,
      ): unknown[] | undefined => {
        openSessionId = id;
        const observed = latestOpenConfigOptions ?? bufferedOpenConfigs.get(id);
        bufferedOpenConfigs.clear();
        if (observed) {
          latestOpenConfigOptions = observed;
          if (!hasIncompleteKiroModelCatalog(observed)) {
            catalogReady.resolve(observed);
            if (hasIncompleteKiroModelCatalog(initial)) return observed;
          }
        }
        return initial;
      };

      let session: NewSessionResponse | LoadSessionResponse;
      let sessionId: string;
      let configOptions: unknown[] | undefined;

      try {
        if (input.kind === "create") {
          const created = await withTimeout(
            connection.newSession(sessionParams),
            this.#commandTimeoutMs,
            "Kiro Session creation",
          );
          session = created;
          sessionId = created.sessionId;
          configOptions = bindOpenSession(
            sessionId,
            (created as { configOptions?: unknown[] }).configOptions,
          );

          if (input.modeId) {
            await withTimeout(
              connection.setSessionMode({ sessionId, modeId: input.modeId }),
              this.#commandTimeoutMs,
              "Kiro initial mode",
            );
          }
        } else if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
          const forked = await this.#forkSession({
            sourceSessionId: input.sourceSessionId,
            targetCwd: this.#options.cwd,
            checkpointMessageId: input.checkpointMessageId,
          });
          sessionId = forked.sessionId;

          session = await withTimeout(
            connection.loadSession({ ...sessionParams, sessionId }),
            this.#commandTimeoutMs,
            "Kiro Fork Session load",
          );
          configOptions = bindOpenSession(
            sessionId,
            (session as { configOptions?: unknown[] }).configOptions,
          );
        } else {
          session = await withTimeout(
            connection.loadSession({ ...sessionParams, sessionId: input.sessionId }),
            this.#commandTimeoutMs,
            "Kiro Session load",
          );
          sessionId = input.sessionId;
          configOptions = bindOpenSession(
            sessionId,
            (session as { configOptions?: unknown[] }).configOptions,
          );
        }

        if (typeof sessionId !== "string" || sessionId.length === 0) {
          throw new KiroTransportError("protocolError", "Kiro ACP returned no Session identity");
        }

        // Apply initial model before autopilot and effort; when Kiro's asynchronous catalog
        // is still loading, #setConfigOptionOnSession("model") waits for the resolved catalog.
        if (input.modelId) {
          configOptions = await this.#setConfigOptionOnSession(
            connection,
            sessionId,
            "model",
            input.modelId,
          );
        } else if (
          hasIncompleteKiroModelCatalog(configOptions) &&
          (input.effortLevel !== undefined || hasPlaceholderKiroModelOption(configOptions))
        ) {
          configOptions = await withTimeout(
            catalogReady.promise,
            this.#commandTimeoutMs,
            "Kiro model catalog discovery",
          );
        }

        if (input.autopilot) {
          configOptions = await this.#setConfigOptionOnSession(
            connection,
            sessionId,
            "autopilot",
            input.autopilot,
          );
        }

        if (input.effortLevel !== undefined) {
          const available = kiroThinkingState(configOptions).availableThinkingOptions ?? [];
          if (!available.some(({ id }) => id === input.effortLevel)) {
            throw new KiroTransportError(
              available.length === 0 ? "unsupported" : "invalidRequest",
              "The current Kiro model does not support the requested effort level",
            );
          }
          configOptions = await this.#setConfigOptionOnSession(
            connection,
            sessionId,
            "effortLevel",
            input.effortLevel,
          );
        }

        if (
          hasIncompleteKiroModelCatalog(configOptions) &&
          latestOpenConfigOptions &&
          !hasIncompleteKiroModelCatalog(latestOpenConfigOptions) &&
          (!input.autopilot ||
            kiroConfigValue(latestOpenConfigOptions, "autopilot") === input.autopilot)
        ) {
          configOptions = latestOpenConfigOptions;
        }
      } finally {
        this.#configUpdates.delete(openConfigListener);
      }

      this.#sessionId = sessionId;
      this.#policyPreset = input.policyPreset;
      const replay = this.#replay ?? [];
      this.#replay = null;

      return {
        initialize,
        session,
        sessionId,
        ...(configOptions ? { configOptions } : {}),
        replay,
      };
    } catch (error) {
      await this.close().catch(() => undefined);
      throw classifyStartupError(error, this.#stderrTail);
    }
  }

  async setConfigOption(configId: string, value: string): Promise<unknown> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new KiroTransportError("unavailable", "Kiro ACP Session is unavailable");
    }
    return {
      configOptions: await this.#setConfigOptionOnSession(
        connection,
        this.#sessionId,
        configId,
        value,
      ),
    };
  }

  async #setConfigOptionOnSession(
    connection: ClientSideConnection,
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<unknown[]> {
    // Kiro can apply Model before its asynchronous catalog is ready, either
    // omitting the Model option (3.13) or returning a synthetic single-entry
    // placeholder without metadata or effortLevel (3.14+). Subscribe before
    // writing: confirmation may arrive on either side of the RPC response, but
    // never from another Session.
    const confirmation = Promise.withResolvers<unknown[]>();
    const listener = {
      update: (params: SessionNotification) => {
        if (
          params.sessionId !== sessionId ||
          params.update.sessionUpdate !== "config_option_update"
        )
          return;
        try {
          const options = confirmedKiroConfig(params.update, configId, value);
          if (configId === "model" && hasIncompleteKiroModelCatalog(options)) return;
          confirmation.resolve(options);
        } catch {
          // Unrelated or mismatched updates cannot confirm this write.
        }
      },
      cancel: (error?: KiroTransportError) =>
        confirmation.reject(
          error ??
            new KiroTransportError("unavailable", "Kiro Session closed during configuration"),
        ),
    };
    // A rejected RPC may never consume the notification promise.
    void confirmation.promise.catch(() => undefined);
    this.#configUpdates.add(listener);
    try {
      return await withTimeout(
        (async () => {
          const result = await connection.setSessionConfigOption({ sessionId, configId, value });
          if (configId === "model" && Array.isArray(result.configOptions)) {
            const currentModel = kiroConfigValue(result.configOptions, "model");
            if (currentModel !== undefined && currentModel !== value) {
              return confirmedKiroConfig(result, configId, value);
            }
            if (hasIncompleteKiroModelCatalog(result.configOptions)) {
              return confirmation.promise;
            }
          }
          return confirmedKiroConfig(result, configId, value);
        })(),
        this.#commandTimeoutMs,
        `Kiro set_config_option (${configId})`,
      );
    } catch (error) {
      if (error instanceof KiroRequestTimeoutError) {
        // A local timeout cannot undo a native write. Do not reuse this connection
        // with stale Model/Thinking/Permission Mode state, even if a reply arrives later.
        this.#fault(error);
        await this.close().catch(() => undefined);
      }
      throw new KiroTransportError("unavailable", `Failed to set ${configId} config option`, {
        cause: error,
      });
    } finally {
      this.#configUpdates.delete(listener);
    }
  }

  async #forkSession(params: {
    sourceSessionId: string;
    targetCwd: string;
    checkpointMessageId: string;
  }): Promise<{ sessionId: string }> {
    const connection = this.#connection;
    if (!connection) throw new KiroTransportError("unavailable", "Kiro ACP is unavailable");
    try {
      const raw = await withTimeout(
        connection.request("session/fork", {
          sessionId: params.sourceSessionId,
          cwd: params.targetCwd,
          _meta: {
            kiro: {
              messageId: params.checkpointMessageId,
            },
          },
        }),
        this.#commandTimeoutMs,
        "Kiro Session fork",
      );

      if (!isRecord(raw) || typeof raw.sessionId !== "string" || raw.sessionId.length === 0) {
        throw new KiroTransportError("protocolError", "Kiro Fork returned no valid sessionId");
      }
      if (raw.sessionId === params.sourceSessionId) {
        throw new KiroTransportError(
          "protocolError",
          "Kiro Fork returned the source Session identity",
        );
      }
      return { sessionId: raw.sessionId };
    } catch (error) {
      if (error instanceof KiroTransportError) throw error;
      if (error instanceof RequestError) {
        if (error.code === -32601) {
          throw new KiroTransportError("protocolError", "Kiro ACP Method Not Found: session/fork", {
            cause: error,
          });
        }
        const detail =
          isRecord(error.data) && typeof error.data.details === "string"
            ? error.data.details
            : error.message;
        if (/message.*not found/iu.test(detail)) {
          throw new KiroTransportError(
            "checkpointNotFound",
            "Kiro no longer retains this fork position after compaction or rewind. Refresh history and fork from the latest retained position.",
            { cause: error },
          );
        }
      }
      throw new KiroTransportError("unavailable", "Kiro Native Fork failed", { cause: error });
    }
  }

  async runTurn(
    text: string,
    onEvent: ActivePrompt["onEvent"],
    onPermission: ActivePrompt["onPermission"],
    onQuestion: ActivePrompt["onQuestion"],
  ): Promise<PromptResponse> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new KiroTransportError("unavailable", "Kiro ACP Session is unavailable");
    }
    if (this.#activePrompt) throw new Error("Kiro ACP Session already has an active Prompt");

    const active: ActivePrompt = { onEvent, onPermission, onQuestion };
    this.#activePrompt = active;
    try {
      const response = await connection.prompt({
        sessionId: this.#sessionId,
        prompt: [{ type: "text", text }],
      });
      // Drain same-chunk extension notifications (e.g. `_kiro/error/rate_limit`) that travel
      // through the ACP SDK's async middleware chain right ahead of a failing prompt reply.
      const meta = isRecord(response) && isRecord(response._meta) ? response._meta : undefined;
      const kiroMeta = meta && isRecord(meta.kiro) ? meta.kiro : undefined;
      if (
        isRecord(response) &&
        ((response as { stopReason?: unknown }).stopReason === "error" ||
          typeof kiroMeta?.failureReason === "string")
      ) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return response;
    } finally {
      if (this.#activePrompt === active) this.#activePrompt = null;
    }
  }

  async cancel(): Promise<void> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) return;
    try {
      await connection.cancel({ sessionId: this.#sessionId });
    } catch {
      // Cancellation is best-effort notification
    }
  }

  async compact(): Promise<unknown> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new KiroTransportError("unavailable", "Kiro ACP Session is unavailable");
    }
    try {
      return await withTimeout(
        connection.request("_kiro/session/compact", {
          sessionId: this.#sessionId,
        }),
        this.#commandTimeoutMs,
        "Kiro session compact",
      );
    } catch (error) {
      throw new KiroTransportError("unavailable", "Kiro context compaction failed", {
        cause: error,
      });
    }
  }

  async sendExtensionRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const connection = this.#connection;
    if (!connection || !this.#sessionId || this.#closed || this.#closing) {
      throw new KiroTransportError("unavailable", "Kiro ACP Session is unavailable");
    }
    return withTimeout(
      connection.request(method, params),
      this.#commandTimeoutMs,
      `Kiro request: ${method}`,
    );
  }

  async #ensureInitialized(): Promise<InitializeResponse> {
    if (this.#initialize) return this.#initialize;
    if (this.#child || this.#closed) throw new Error("Kiro ACP Transport cannot be started twice");

    const environment = resolveTransportEnvironment(this.#options.environment);
    const executable = resolveKiroExecutable({
      ...(this.#options.command ? { command: this.#options.command } : {}),
      environment,
    });
    const invocation = kiroInvocation(executable, process.platform, environment);

    const child = spawn(invocation.command, invocation.arguments, {
      cwd: this.#options.cwd,
      env: environment,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    this.#child = child;

    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderrTail = sanitizeDiagnosticTail(`${this.#stderrTail}${chunk.toString()}`);
    });

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
      this.#commandTimeoutMs,
      "Kiro CLI startup",
    );

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const connection = new ClientSideConnection(
      () =>
        ({
          sessionUpdate: (params) => this.#handleUpdate(params),
          requestPermission: (params) => this.#handlePermission(params),
          extMethod: (method, params) => this.#handleExtMethod(method, params),
          extNotification: (method, params) => this.#handleExtNotification(method, params),
        }) satisfies Client,
      stream,
    );
    this.#connection = connection;

    child.once("error", (error) =>
      this.#fault(new KiroTransportError("processExited", error.message)),
    );
    child.once("exit", (code, signal) => {
      if (!this.#closing && !this.#closed) {
        this.#fault(
          new KiroTransportError(
            "processExited",
            `Kiro ACP exited (code=${code}, signal=${signal})`,
          ),
        );
      }
    });

    const initialize = await withTimeout(
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          _meta: {
            kiro: {
              userInput: true,
              requirementsAnalysis: true,
              specPhaseCheckpoints: true,
            },
          },
        },
        clientInfo: { ...KIRO_ACP_CLIENT_INFO },
      }),
      this.#commandTimeoutMs,
      "Kiro ACP initialize",
    );

    if (initialize.protocolVersion !== PROTOCOL_VERSION) {
      throw new KiroTransportError(
        "protocolError",
        `Kiro ACP negotiated unsupported protocol version ${initialize.protocolVersion}`,
      );
    }
    this.#initialize = initialize;
    return initialize;
  }

  /** Latest ACP `available_commands_update` of the open Session, if any. */
  get availableCommands(): readonly KiroAvailableCommand[] | null {
    return this.#availableCommands;
  }

  #handleUpdate(params: SessionNotification): void {
    const commandsUpdate = params.update as {
      sessionUpdate?: unknown;
      availableCommands?: unknown;
    };
    if (commandsUpdate.sessionUpdate === "available_commands_update") {
      // Command catalog state, not Turn or replay content.
      if (!this.#sessionId || params.sessionId === this.#sessionId) {
        this.#availableCommands = parseKiroAvailableCommands(commandsUpdate.availableCommands);
      }
      return;
    }
    for (const listener of this.#configUpdates) listener.update(params);
    const update = params.update;
    const matchesSession = !this.#sessionId || params.sessionId === this.#sessionId;
    if (update.sessionUpdate === "config_option_update") {
      if (this.#replay === null && matchesSession && Array.isArray(update.configOptions)) {
        this.#options.onConfigOptions?.(update.configOptions);
      }
      return;
    }
    if (update.sessionUpdate === "current_mode_update") {
      const modeId = (update as { currentModeId?: unknown }).currentModeId;
      if (this.#replay === null && matchesSession && typeof modeId === "string" && modeId.trim()) {
        this.#options.onModeUpdate?.(modeId.trim());
      }
      return;
    }
    const meta =
      isRecord(update) && isRecord((update as Record<string, unknown>)._meta)
        ? ((update as Record<string, unknown>)._meta as Record<string, unknown>)
        : undefined;
    const kiroMeta = meta && isRecord(meta.kiro) ? meta.kiro : undefined;

    let event: KiroTransportEvent | null = null;

    if (update.sessionUpdate === "agent_message_chunk") {
      const isReplay = Boolean(kiroMeta?.replay);
      const text = update.content?.type === "text" ? update.content.text : "";
      if (text) {
        event = {
          type: "agent.text",
          text,
          messageId:
            typeof kiroMeta?.replayId === "string"
              ? kiroMeta.replayId
              : typeof kiroMeta?.messageId === "string"
                ? kiroMeta.messageId
                : undefined,
          metadata: { isReplay },
        };
      }
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      const text = update.content?.type === "text" ? update.content.text : "";
      if (text) {
        event = {
          type: "agent.thought",
          text,
          messageId:
            typeof kiroMeta?.replayId === "string"
              ? kiroMeta.replayId
              : typeof kiroMeta?.messageId === "string"
                ? kiroMeta.messageId
                : undefined,
          metadata: meta,
        };
      }
    } else if (update.sessionUpdate === "user_message_chunk") {
      const text = update.content?.type === "text" ? update.content.text : "";
      event = {
        type: "user.text",
        text,
        messageId: typeof kiroMeta?.messageId === "string" ? kiroMeta.messageId : undefined,
      };
    } else if (update.sessionUpdate === "tool_call") {
      event = {
        type: "tool.call",
        callId: update.toolCallId,
        title: update.title,
        name: update.name ?? undefined,
        kind: update.kind ?? undefined,
        status: update.status ?? undefined,
        rawInput: update.rawInput,
        rawOutput: update.rawOutput,
        content: update.content,
        metadata: meta,
      };
    } else if (update.sessionUpdate === "tool_call_update") {
      event = {
        type: "tool.update",
        callId: update.toolCallId,
        title: update.title,
        name: update.name ?? undefined,
        kind: update.kind ?? undefined,
        status: update.status ?? undefined,
        rawInput: update.rawInput,
        rawOutput: update.rawOutput,
        content: update.content,
        metadata: meta,
      };
    } else if (update.sessionUpdate === "session_info_update") {
      const rawTitle = (update as { title?: unknown }).title ?? kiroMeta?.title;
      if (
        this.#replay === null &&
        matchesSession &&
        typeof rawTitle === "string" &&
        rawTitle.trim()
      ) {
        this.#options.onTitle?.(rawTitle.trim());
      }
      if (kiroMeta?.kind === "summarization_completed") {
        const summarization = isRecord(kiroMeta.summarization)
          ? (kiroMeta.summarization as Record<string, unknown>)
          : undefined;
        event = {
          type: "compaction.completed",
          outcome: summarization?.status === "success" ? "succeeded" : "failed",
          metadata: meta,
        };
      } else {
        event = {
          type: "usage",
          update,
          metadata: meta,
        };
      }
    }

    if (event) {
      if (this.#replay !== null) {
        this.#replay.push(event);
      } else if (this.#activePrompt) {
        this.#activePrompt.onEvent(event);
      } else if (event.type === "usage") {
        this.#options.onUsage?.(event);
      }
    }
  }

  async #handlePermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (this.#activePrompt) {
      return this.#activePrompt.onPermission(request);
    }
    return { outcome: { outcome: "cancelled" } };
  }

  async #handleExtMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === "_kiro/userInput") {
      if (this.#activePrompt) {
        const result = await this.#activePrompt.onQuestion(
          params as unknown as KiroUserInputParams,
        );
        return result as unknown as Record<string, unknown>;
      }
      return { action: "dismissed" };
    }
    throw new Error(`Unsupported Kiro client extension method: ${method}`);
  }

  async #handleExtNotification(method: string, params: Record<string, unknown>): Promise<void> {
    if (method === "_kiro/error/rate_limit") {
      const info = parseRateLimitInfo(isRecord(params) ? params : {});
      this.#options.onRateLimit?.(info);
      if (this.#activePrompt) {
        this.#activePrompt.onEvent({
          type: "error.rate_limit",
          info,
          metadata: isRecord(params) ? params : undefined,
        });
      }
    }
  }

  #fault(error: KiroTransportError): void {
    if (this.#closed || this.#closing) return;
    for (const listener of this.#configUpdates) listener.cancel(error);
    this.#configUpdates.clear();
    this.#options.onFault?.(error);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#closing = true;
    for (const listener of this.#configUpdates) listener.cancel();
    this.#configUpdates.clear();

    try {
      if (this.#child) {
        const child = this.#child;
        this.#child = null;

        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }

        const exited = await waitForExit(child, this.#closeTimeoutMs);
        if (!exited) {
          await signalProcessTree(child, "SIGKILL");
          await waitForExit(child, 1_000);
        }
      }
    } finally {
      this.#connection = null;
      this.#closing = false;
    }
  }
}
