import path from "node:path";
import {
  RequestError,
  type AgentCapabilities,
  type AuthMethod,
  type AvailableCommand,
  type CompleteElicitationNotification,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type DeleteSessionResponse,
  type DisableProviderRequest,
  type DisableProviderResponse,
  type ForkSessionResponse,
  type InitializeResponse,
  type ListProvidersResponse,
  type LogoutResponse,
  type McpServer,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionModeState,
  type SessionNotification,
  type SetProviderRequest,
  type SetProviderResponse,
} from "@agentclientprotocol/sdk";
import { parseHostUsage, type HostUsage } from "@codexhost/harness-adapter";
import type { CommandInvocation } from "@codexhost/harness-discovery";
import { AcpProcess, type AcpProcessOptions } from "./acp-process.js";
import { GenericAcpClientFs } from "./generic-acp-client-fs.js";
import { GenericAcpClientTerminals } from "./generic-acp-client-terminal.js";
import { GenericAcpError, genericAcpError } from "./generic-acp-errors.js";
import {
  createEmptyAcpExtensionNegotiation,
  negotiateAcpExtensions,
  type AcpExtensionEmit,
  type AcpExtensionHandler,
  type AcpExtensionNegotiation,
  type AcpExtensionPromptResultContext,
} from "./generic-acp-extensions.js";
import { toAcpMcpServers, type GenericAcpMcpServerConfig } from "./generic-acp-mcp.js";
import { disableProvider, listProviders, setProvider } from "./generic-acp-providers.js";
import {
  listAllAcpSessions,
  type ListAllAcpSessionsOptions,
} from "./generic-acp-session-import.js";
import {
  deleteAcpSession,
  forkAcpSession,
  loadAcpSession,
  resumeAcpSession,
  validateAdditionalDirectories,
  type LoadAcpSessionResult,
} from "./generic-acp-session-ops.js";
import { AcpSessionRouter } from "./session-router.js";

export interface GenericAcpSessionInfo {
  modes?: SessionModeState | null;
  configOptions?: SessionConfigOption[] | null;
}

export interface GenericAcpClient {
  stateChanged?(): void;
  commandsChanged?(): void;
  usageChanged?(): void;
  titleChanged?(title: string): void;
  permission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  elicitation?(request: CreateElicitationRequest): Promise<CreateElicitationResponse>;
  completeElicitation?(notification: CompleteElicitationNotification): void | Promise<void>;
  extNotification?(method: string, params: Readonly<Record<string, unknown>>): void | Promise<void>;
}

export type GenericAcpProcessFactory = (options: AcpProcessOptions) => AcpProcess;

export interface GenericAcpConnectionOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  invocation: CommandInvocation;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  spawn?: GenericAcpProcessFactory;
  /** Explicitly authorized MCP servers passed to `session/new`. Defaults to `[]`. */
  mcpServers?: readonly GenericAcpMcpServerConfig[];
  /** Additional workspace directories authorized for client FS/terminal access and session creation. */
  additionalDirectories?: readonly string[];
  /** Enables workspace-jailed client `fs/read_text_file` & `fs/write_text_file`. Defaults to `true`. */
  enableClientFs?: boolean;
  /** Enables workspace-jailed client `terminal/*` methods. Defaults to `true`. */
  enableClientTerminal?: boolean;
  /** Optional pluggable extension handlers negotiated against `agentCapabilities._meta`. */
  extensions?: readonly AcpExtensionHandler[];
}

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const CANCELLED_ELICITATION: CreateElicitationResponse = { action: "cancel" };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNonEmptySessionId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}

function projectUsage(update: Record<string, unknown>): HostUsage | undefined {
  const usage: HostUsage = {};
  const { used, size } = update;
  if (
    typeof used === "number" &&
    Number.isSafeInteger(used) &&
    used >= 0 &&
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size > 0
  ) {
    usage.contextUsedTokens = used;
    usage.contextWindowTokens = size;
  }
  const cost = asRecord(update.cost);
  if (
    cost?.currency === "USD" &&
    typeof cost.amount === "number" &&
    Number.isFinite(cost.amount) &&
    cost.amount >= 0
  ) {
    usage.totalCostUsd = cost.amount;
    usage.costSource = "native";
  }
  if (!Object.keys(usage).length) return undefined;
  try {
    return parseHostUsage(usage);
  } catch {
    return undefined;
  }
}

function isTerminalAuthMethod(method: AuthMethod): boolean {
  return "type" in method && method.type === "terminal";
}

export class GenericAcpConnection {
  readonly acp: AcpProcess;
  readonly router = new AcpSessionRouter();
  readonly info: GenericAcpSessionInfo = {};
  availableCommands: readonly AvailableCommand[] | null = null;
  latestUsage: HostUsage | null = null;
  latestTitle: string | null = null;
  client: GenericAcpClient = {};
  agent: InitializeResponse | undefined;
  agentCapabilities: AgentCapabilities | undefined;
  authMethods: readonly AuthMethod[] = [];
  negotiatedExtensions: AcpExtensionNegotiation = createEmptyAcpExtensionNegotiation();
  readonly #timeoutMs: number | undefined;
  readonly #mcpServers: readonly McpServer[];
  readonly #additionalDirectories: readonly string[];
  readonly #enableClientFs: boolean;
  readonly #enableClientTerminal: boolean;
  readonly #clientFs: GenericAcpClientFs | undefined;
  readonly #terminals: GenericAcpClientTerminals | undefined;
  readonly #extensions: readonly AcpExtensionHandler[];
  #activeExtensions: readonly AcpExtensionHandler[] = [];
  #allowedExtMethods = new Set<string>();
  #modeUpdateCount = 0;
  #closing: Promise<void> | undefined;

  constructor(options: GenericAcpConnectionOptions) {
    this.#timeoutMs = options.timeoutMs;
    this.#mcpServers = toAcpMcpServers(options.mcpServers);
    this.#additionalDirectories = validateAdditionalDirectories(options.additionalDirectories);
    this.#enableClientFs = options.enableClientFs ?? true;
    this.#enableClientTerminal = options.enableClientTerminal ?? true;
    const resolvedCwd = path.resolve(options.cwd);
    const authorizedRoots = [resolvedCwd, ...this.#additionalDirectories];
    this.#clientFs = this.#enableClientFs
      ? new GenericAcpClientFs({ roots: authorizedRoots })
      : undefined;
    this.#terminals = this.#enableClientTerminal
      ? new GenericAcpClientTerminals({
          cwd: resolvedCwd,
          additionalDirectories: this.#additionalDirectories,
          environment: options.environment,
          ...(options.platform ? { platform: options.platform } : {}),
        })
      : undefined;
    this.#extensions = options.extensions ? [...options.extensions] : [];
    const spawnProcess = options.spawn ?? AcpProcess.spawn;
    this.acp = spawnProcess({
      invocation: options.invocation,
      cwd: options.cwd,
      environment: options.environment,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      stderr: { mode: "tail" },
      clientHandlers: {
        requestPermission: (request) =>
          request.sessionId === this.router.sessionId && this.client.permission
            ? this.client.permission(request)
            : Promise.resolve(CANCELLED_PERMISSION),
        ...(this.#clientFs
          ? {
              readTextFile: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#clientFs!.readTextFile(request);
              },
              writeTextFile: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#clientFs!.writeTextFile(request);
              },
            }
          : {}),
        ...(this.#terminals
          ? {
              createTerminal: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#terminals!.createTerminal(request);
              },
              terminalOutput: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#terminals!.terminalOutput(request);
              },
              waitForTerminalExit: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#terminals!.waitForTerminalExit(request);
              },
              killTerminal: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#terminals!.killTerminal(request);
              },
              releaseTerminal: (request) => {
                this.#assertSessionMatches(request.sessionId);
                return this.#terminals!.releaseTerminal(request);
              },
            }
          : {}),
        createElicitation: (request) =>
          (!("sessionId" in request) || request.sessionId === this.router.sessionId) &&
          this.client.elicitation
            ? this.client.elicitation(request)
            : Promise.resolve(CANCELLED_ELICITATION),
        completeElicitation: (notification) => this.client.completeElicitation?.(notification),
        extNotification: (method, params) => this.#onExtNotification(method, params),
      },
      onSessionUpdate: (notification) => this.#onUpdate(notification),
    });
  }

  #assertSessionMatches(sessionId: string): void {
    if (this.router.sessionId === undefined || sessionId !== this.router.sessionId) {
      throw RequestError.invalidParams(undefined, `Unknown ACP sessionId: ${sessionId}`);
    }
  }

  #effectiveAdditionalDirectories(): string[] | undefined {
    if (
      this.#additionalDirectories.length === 0 ||
      this.agentCapabilities?.sessionCapabilities?.additionalDirectories == null
    ) {
      return undefined;
    }
    return [...this.#additionalDirectories];
  }

  get activeExtensions(): readonly AcpExtensionHandler[] {
    return this.#activeExtensions;
  }

  #onExtNotification(method: string, params: Record<string, unknown>): void | Promise<void> {
    if (!this.client.extNotification || this.#activeExtensions.length === 0) return;
    const safeParams = asRecord(params) ?? {};
    return this.client.extNotification(method, safeParams);
  }

  async dispatchExtNotification(
    method: string,
    params: Readonly<Record<string, unknown>>,
    emit: AcpExtensionEmit,
  ): Promise<void> {
    for (const handler of this.#activeExtensions) {
      if (!handler.onExtNotification) continue;
      try {
        await handler.onExtNotification(method, params, emit);
      } catch {
        // Isolate extension notification failures so one bad handler cannot fault the session.
      }
    }
  }

  notifyPromptResult(response: PromptResponse, context?: AcpExtensionPromptResultContext): void {
    for (const handler of this.#activeExtensions) {
      if (!handler.onPromptResult) continue;
      try {
        handler.onPromptResult(response, context);
      } catch {
        // Isolate extension prompt-result failures so turn completion remains reliable.
      }
    }
  }

  get sessionId(): string {
    if (!this.router.sessionId) {
      throw new GenericAcpError("invalidState", "Generic ACP Session is not open");
    }
    return this.router.sessionId;
  }

  #onUpdate(notification: SessionNotification): void | Promise<void> {
    if (this.router.sessionId !== undefined && notification.sessionId !== this.router.sessionId) {
      return;
    }
    const update = asRecord(notification.update);
    if (!update) return;
    switch (update.sessionUpdate) {
      case "current_mode_update":
        if (typeof update.currentModeId === "string") {
          this.#modeUpdateCount += 1;
          if (this.info.modes) {
            this.info.modes = { ...this.info.modes, currentModeId: update.currentModeId };
          }
          this.client.stateChanged?.();
        }
        return;
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.info.configOptions = update.configOptions as SessionConfigOption[];
          this.client.stateChanged?.();
        }
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          this.availableCommands = update.availableCommands as AvailableCommand[];
          this.client.commandsChanged?.();
        }
        return;
      case "usage_update": {
        const usage = projectUsage(update);
        if (usage) {
          this.latestUsage = usage;
          this.client.usageChanged?.();
        }
        return;
      }
      case "session_info_update": {
        if (typeof update.title === "string") {
          const trimmed = update.title.trim();
          if (trimmed.length > 0) {
            this.latestTitle = trimmed;
            this.client.titleChanged?.(trimmed);
          }
        }
        return;
      }
      default:
        break;
    }
    return this.router.update(notification);
  }

  async initialize(): Promise<InitializeResponse> {
    const agent = await this.acp.bounded(
      this.acp.connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: "codexhost", version: "1" },
        clientCapabilities: {
          fs: {
            readTextFile: this.#enableClientFs,
            writeTextFile: this.#enableClientFs,
          },
          terminal: this.#enableClientTerminal,
          plan: {},
          elicitation: { form: {}, url: {} },
        },
      }),
      this.#timeoutMs ?? 15_000,
    );
    if (agent.protocolVersion !== 1) {
      throw new GenericAcpError(
        "protocolError",
        `Unsupported ACP protocol version: ${String(agent.protocolVersion)}`,
      );
    }
    this.agent = agent;
    this.agentCapabilities = agent.agentCapabilities ?? undefined;
    this.authMethods = Array.isArray(agent.authMethods) ? agent.authMethods : [];
    const { negotiation, activeHandlers } = negotiateAcpExtensions(
      this.agentCapabilities,
      this.#extensions,
    );
    this.negotiatedExtensions = negotiation;
    this.#activeExtensions = activeHandlers;
    const allowedMethods = new Set<string>();
    if (negotiation.steer.enabled && negotiation.steer.method) {
      allowedMethods.add(negotiation.steer.method);
    }
    for (const handler of activeHandlers) {
      if (!Array.isArray(handler.allowedMethods)) continue;
      for (const method of handler.allowedMethods) {
        if (
          typeof method === "string" &&
          method.trim().length > 0 &&
          !/[\u0000-\u001f\u007f]/u.test(method)
        ) {
          allowedMethods.add(method);
        }
      }
    }
    this.#allowedExtMethods = allowedMethods;
    return agent;
  }

  async authenticate(methodId?: string): Promise<void> {
    const explicit = methodId?.trim() || undefined;
    let target = explicit;
    if (!target) {
      const nonTerminal = this.authMethods.filter((method) => !isTerminalAuthMethod(method));
      if (nonTerminal.length === 1) {
        target = nonTerminal[0]!.id;
      } else if (this.authMethods.length > 0) {
        const available = this.authMethods.map((method) => method.id).join(", ");
        throw new GenericAcpError(
          "authenticationRequired",
          `ACP agent requires authentication (available methods: ${available}); configure authMethodId or authenticate the CLI`,
        );
      } else {
        return;
      }
    }
    try {
      await this.acp.bounded(
        this.acp.connection.authenticate({ methodId: target }),
        this.#timeoutMs ?? 15_000,
      );
    } catch (error) {
      const mapped = genericAcpError(error, "authenticationRequired");
      throw new GenericAcpError(mapped.code, mapped.message, mapped.retryable, mapped.stderrTail);
    }
  }

  #adopt(response: unknown): void {
    const state = asRecord(response);
    if (!state) return;
    if (state.modes !== undefined) {
      this.info.modes = state.modes as SessionModeState | null;
    }
    if (state.configOptions !== undefined) {
      if (state.configOptions === null) this.info.configOptions = null;
      else if (Array.isArray(state.configOptions)) {
        this.info.configOptions = state.configOptions as SessionConfigOption[];
      }
    }
  }

  async newSession(cwd: string, mcpServers?: readonly GenericAcpMcpServerConfig[]): Promise<void> {
    const servers = mcpServers !== undefined ? toAcpMcpServers(mcpServers) : [...this.#mcpServers];
    const additionalDirectories = this.#effectiveAdditionalDirectories();
    const response = await this.acp.bounded(
      this.acp.connection.newSession({
        cwd,
        mcpServers: servers,
        ...(additionalDirectories ? { additionalDirectories } : {}),
      }),
      this.#timeoutMs ?? 60_000,
    );
    if (!isNonEmptySessionId(response.sessionId)) {
      throw new GenericAcpError("protocolError", "ACP agent did not return a valid Session ID");
    }
    this.router.sessionId = response.sessionId;
    this.#adopt(response);
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers?: readonly GenericAcpMcpServerConfig[],
  ): Promise<LoadAcpSessionResult> {
    const servers = mcpServers !== undefined ? toAcpMcpServers(mcpServers) : [...this.#mcpServers];
    const additionalDirectories = this.#effectiveAdditionalDirectories();
    const result = await loadAcpSession(
      this.acp,
      this.router,
      {
        sessionId,
        cwd,
        mcpServers: servers,
        ...(additionalDirectories ? { additionalDirectories } : {}),
        capabilities: this.agentCapabilities ?? {},
      },
      this.#timeoutMs ?? 60_000,
    );
    this.#adopt(result.response);
    return result;
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers?: readonly GenericAcpMcpServerConfig[],
  ): Promise<ResumeSessionResponse> {
    const servers = mcpServers !== undefined ? toAcpMcpServers(mcpServers) : [...this.#mcpServers];
    const additionalDirectories = this.#effectiveAdditionalDirectories();
    const response = await resumeAcpSession(
      this.acp,
      this.agentCapabilities,
      {
        sessionId,
        cwd,
        mcpServers: servers,
        ...(additionalDirectories ? { additionalDirectories } : {}),
      },
      this.#timeoutMs ?? 60_000,
    );
    this.router.sessionId = sessionId;
    this.#adopt(response);
    return response;
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    mcpServers?: readonly GenericAcpMcpServerConfig[],
  ): Promise<ForkSessionResponse> {
    const servers = mcpServers !== undefined ? toAcpMcpServers(mcpServers) : [...this.#mcpServers];
    const additionalDirectories = this.#effectiveAdditionalDirectories();
    const response = await forkAcpSession(
      this.acp,
      this.agentCapabilities,
      {
        sessionId,
        cwd,
        mcpServers: servers,
        ...(additionalDirectories ? { additionalDirectories } : {}),
      },
      this.#timeoutMs ?? 60_000,
    );
    this.router.sessionId = response.sessionId;
    this.#adopt(response);
    return response;
  }

  deleteSession(sessionId: string): Promise<DeleteSessionResponse> {
    return deleteAcpSession(this.acp, this.agentCapabilities, sessionId, this.#timeoutMs ?? 30_000);
  }

  listSessions(options?: ListAllAcpSessionsOptions): Promise<SessionInfo[]> {
    return listAllAcpSessions(this, {
      ...(this.#timeoutMs !== undefined ? { timeoutMs: this.#timeoutMs } : {}),
      ...options,
    });
  }

  logout(): Promise<LogoutResponse> {
    if (this.agentCapabilities?.auth?.logout == null) {
      throw new GenericAcpError(
        "unsupported",
        "ACP agent does not advertise auth.logout capability",
      );
    }
    return this.acp.bounded(this.acp.connection.logout({}), this.#timeoutMs ?? 15_000);
  }

  listProviders(): Promise<ListProvidersResponse> {
    return listProviders(this.acp, this.agentCapabilities, this.#timeoutMs ?? 15_000);
  }

  setProvider(request: SetProviderRequest): Promise<SetProviderResponse> {
    return setProvider(this.acp, this.agentCapabilities, request, this.#timeoutMs ?? 15_000);
  }

  disableProvider(request: DisableProviderRequest): Promise<DisableProviderResponse> {
    return disableProvider(this.acp, this.agentCapabilities, request, this.#timeoutMs ?? 15_000);
  }

  /**
   * Invokes a negotiated ACP extension RPC method.
   * Rejects unnegotiated or non-allowlisted method names before writing to the wire.
   */
  async extMethod(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (!this.#allowedExtMethods.has(method)) {
      throw new GenericAcpError(
        "unsupported",
        `ACP extension method "${method}" has not been negotiated`,
      );
    }
    return this.acp.bounded(
      this.acp.connection.extMethod(method, params),
      timeoutMs ?? this.#timeoutMs ?? 30_000,
    );
  }

  async prompt(
    input: string | readonly ContentBlock[],
    onUpdate: (notification: SessionNotification) => void,
  ): Promise<PromptResponse> {
    const prompt: ContentBlock[] =
      typeof input === "string" ? [{ type: "text", text: input }] : [...input];
    this.router.startTurn(onUpdate);
    try {
      return await this.acp.bounded(
        this.acp.connection.prompt({
          sessionId: this.sessionId,
          prompt,
        }),
        null,
      );
    } finally {
      this.router.setIdle();
    }
  }

  cancel(graceMs?: number): Promise<void> {
    return this.acp.bounded(
      this.acp.connection.cancel({ sessionId: this.sessionId }),
      graceMs ?? 5_000,
    );
  }

  async setMode(modeId: string): Promise<void> {
    const updatesBefore = this.#modeUpdateCount;
    await this.acp.bounded(
      this.acp.connection.setSessionMode({ sessionId: this.sessionId, modeId }),
      this.#timeoutMs ?? 30_000,
    );
    // Standard ACP `session/set_mode` returns `{}` and may omit a redundant `current_mode_update`.
    if (this.#modeUpdateCount === updatesBefore && this.info.modes) {
      this.info.modes = { ...this.info.modes, currentModeId: modeId };
    }
  }

  async setConfigOption(configId: string, value: string): Promise<void> {
    const response = await this.acp.bounded(
      this.acp.connection.setSessionConfigOption({
        sessionId: this.sessionId,
        configId,
        value,
      }),
      this.#timeoutMs ?? 30_000,
    );
    const configOptions = asRecord(response)?.configOptions;
    if (Array.isArray(configOptions)) {
      this.info.configOptions = configOptions as SessionConfigOption[];
    }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.client = {};
      const sessionId = this.router.sessionId;
      if (
        sessionId &&
        !this.acp.isClosedOrFaulted &&
        this.agentCapabilities?.sessionCapabilities?.close != null
      ) {
        await this.acp
          .bounded(this.acp.connection.closeSession({ sessionId }), 1_000)
          .catch(() => undefined);
      }
      try {
        await this.#terminals?.closeAll();
      } finally {
        await this.acp.close();
      }
    })();
    return this.#closing;
  }
}
