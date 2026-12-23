import type {
  AvailableCommand,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { AcpProcess, AcpSessionRouter } from "@codexhost/adapter-acp";
import { parseHostUsage, type HostUsage } from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  COMMAND_CODE_AGENT_NAME,
  COMMAND_CODE_AUTH_METHOD_ID,
  type Invocation,
} from "./command.js";
import { CommandCodeError } from "./errors.js";
import type { CommandCodeSessionInfo } from "./models.js";
import { isSessionId, record } from "./native.js";

export interface CommandCodeClient {
  stateChanged?(): void;
  commandsChanged?(): void;
  usageChanged?(): void;
  permission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  elicitation?(request: CreateElicitationRequest): Promise<CreateElicitationResponse>;
}

export interface CommandCodeConnectionOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  invocation: Invocation;
  timeoutMs?: number;
}

interface ResumeCapableConnection {
  resumeSession(params: { sessionId: string; cwd: string; mcpServers: [] }): Promise<unknown>;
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
  const cost = record(update.cost);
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

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const CANCELLED_ELICITATION: CreateElicitationResponse = { action: "cancel" };

export class CommandCodeConnection {
  readonly acp: AcpProcess;
  readonly router = new AcpSessionRouter();
  readonly info: CommandCodeSessionInfo = {};
  availableCommands: readonly AvailableCommand[] | null = null;
  latestUsage: HostUsage | null = null;
  client: CommandCodeClient = {};
  agent: InitializeResponse | undefined;
  #authMethodId = COMMAND_CODE_AUTH_METHOD_ID;
  #closing: Promise<void> | undefined;

  constructor(options: CommandCodeConnectionOptions) {
    this.acp = AcpProcess.spawn({
      invocation: commandInvocation(
        options.invocation.executable,
        [...options.invocation.args, "--no-auto-update", "acp"],
        options.environment,
      ),
      cwd: options.cwd,
      environment: options.environment,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      stderr: { mode: "tail" },
      clientHandlers: {
        requestPermission: (request) =>
          request.sessionId === this.router.sessionId && this.client.permission
            ? this.client.permission(request)
            : Promise.resolve(CANCELLED_PERMISSION),
        createElicitation: (request) =>
          (!("sessionId" in request) || request.sessionId === this.router.sessionId) &&
          this.client.elicitation
            ? this.client.elicitation(request)
            : Promise.resolve(CANCELLED_ELICITATION),
      },
      onSessionUpdate: (notification) => this.#update(notification),
    });
  }

  get sessionId(): string {
    if (!this.router.sessionId) {
      throw new CommandCodeError("invalidState", "Command Code Session is not open");
    }
    return this.router.sessionId;
  }

  #update(notification: SessionNotification): void | Promise<void> {
    if (this.router.sessionId !== undefined && notification.sessionId !== this.router.sessionId) {
      return;
    }
    const update = record(notification.update);
    if (!update) return;
    switch (update.sessionUpdate) {
      case "current_mode_update":
        if (this.info.modes && typeof update.currentModeId === "string") {
          this.info.modes = { ...this.info.modes, currentModeId: update.currentModeId };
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
      case "session_info_update":
        return;
      default:
        break;
    }
    return this.router.update(notification);
  }

  async initialize(expectedVersion: string): Promise<void> {
    const agent = await this.acp.bounded(
      this.acp.connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: "codexhost", version: "1" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
      }),
      15_000,
    );
    if (agent.protocolVersion !== 1 || agent.agentCapabilities?.loadSession !== true) {
      throw new CommandCodeError(
        "protocolError",
        "Command Code ACP does not support resumable v1 Sessions",
      );
    }
    if (
      agent.agentInfo?.name !== COMMAND_CODE_AGENT_NAME ||
      agent.agentInfo?.version !== expectedVersion
    ) {
      throw new CommandCodeError(
        "protocolError",
        "Command Code ACP identity does not match the CLI",
      );
    }
    this.agent = agent;
    this.#authMethodId =
      agent.authMethods?.find((method) => ("type" in method ? method.type !== "terminal" : true))
        ?.id ?? COMMAND_CODE_AUTH_METHOD_ID;
  }

  async authenticate(): Promise<void> {
    await this.acp.bounded(
      this.acp.connection.authenticate({ methodId: this.#authMethodId }),
      15_000,
    );
  }

  #adopt(response: unknown): void {
    const state = record(response);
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

  async newSession(cwd: string): Promise<void> {
    const response = await this.acp.bounded(
      this.acp.connection.newSession({ cwd, mcpServers: [] }),
      60_000,
    );
    if (!isSessionId(response.sessionId)) {
      throw new CommandCodeError("protocolError", "Command Code did not return a valid Session ID");
    }
    this.router.sessionId = response.sessionId;
    this.#adopt(response);
  }

  async resumeSession(sessionId: string, cwd: string): Promise<void> {
    if (!isSessionId(sessionId)) {
      throw new CommandCodeError("invalidRequest", "Command Code Session ID is invalid");
    }
    this.router.sessionId = sessionId;
    const canResume = this.agent?.agentCapabilities?.sessionCapabilities?.resume != null;
    let response: unknown;
    if (canResume) {
      response = await this.acp.bounded(
        (this.acp.connection as unknown as ResumeCapableConnection).resumeSession({
          sessionId,
          cwd,
          mcpServers: [],
        }),
        60_000,
      );
    } else {
      this.router.startReplay();
      try {
        response = await this.acp.bounded(
          this.acp.connection.loadSession({ sessionId, cwd, mcpServers: [] }),
          60_000,
        );
      } finally {
        this.router.setIdle();
        this.router.takeReplay();
      }
    }
    this.#adopt(response);
  }

  prompt(
    text: string,
    update: (notification: SessionNotification) => void,
  ): Promise<PromptResponse> {
    this.router.startTurn(update);
    return this.acp
      .bounded(
        this.acp.connection.prompt({
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
        }),
        null,
      )
      .finally(() => {
        this.router.setIdle();
      });
  }

  cancel(timeoutMs?: number): Promise<void> {
    return this.acp.bounded(
      this.acp.connection.cancel({ sessionId: this.sessionId }),
      timeoutMs ?? 5_000,
    );
  }

  async setMode(modeId: string): Promise<void> {
    await this.acp.bounded(
      this.acp.connection.setSessionMode({ sessionId: this.sessionId, modeId }),
      30_000,
    );
  }

  async setConfigOption(configId: string, value: string): Promise<void> {
    const response = await this.acp.bounded(
      this.acp.connection.setSessionConfigOption({
        sessionId: this.sessionId,
        configId,
        value,
      }),
      30_000,
    );
    const configOptions = record(response)?.configOptions;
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
        this.agent?.agentCapabilities?.sessionCapabilities?.close != null
      ) {
        await this.acp
          .bounded(this.acp.connection.closeSession({ sessionId }), 1_000)
          .catch(() => undefined);
      }
      await this.acp.close();
    })();
    return this.#closing;
  }
}
