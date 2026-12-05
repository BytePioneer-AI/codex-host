import type {
  AvailableCommand,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeResponse,
  ListSessionsResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { AcpSessionRouter, type AcpProcess, type AcpProcessOptions } from "@codexhost/adapter-acp";
import { DoubaoError } from "./errors.js";
import type { DoubaoSessionInfo } from "./models.js";

export type DoubaoProcessFactory = (
  options: Omit<AcpProcessOptions, "invocation"> & { arguments: readonly string[] },
) => AcpProcess;

/** Session-owned callbacks; the connection drops native requests that arrive without one. */
export interface DoubaoClient {
  stateChanged?(): void;
  commandsChanged?(): void;
  permission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  elicitation?(request: CreateElicitationRequest): Promise<CreateElicitationResponse>;
}

export interface DoubaoConnectionOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  arguments: readonly string[];
  spawn: DoubaoProcessFactory;
  timeoutMs?: number;
}

const LOAD_TIMEOUT_MS = 120_000;

/** One `doubao acp serve` process bound to at most one ACP Session. */
export class DoubaoConnection {
  readonly acp: AcpProcess;
  readonly router = new AcpSessionRouter();
  readonly info: DoubaoSessionInfo = {};
  availableCommands: readonly AvailableCommand[] | null = null;
  client: DoubaoClient = {};
  agent: InitializeResponse | undefined;

  constructor(options: DoubaoConnectionOptions) {
    this.acp = options.spawn({
      arguments: options.arguments,
      cwd: options.cwd,
      environment: options.environment,
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      stderr: { mode: "tail" },
      clientHandlers: {
        requestPermission: (request) =>
          request.sessionId === this.router.sessionId && this.client.permission
            ? this.client.permission(request)
            : Promise.resolve({ outcome: { outcome: "cancelled" } }),
        createElicitation: (request) =>
          (!("sessionId" in request) || request.sessionId === this.router.sessionId) &&
          this.client.elicitation
            ? this.client.elicitation(request)
            : Promise.resolve({ action: "cancel" }),
      },
      onSessionUpdate: (notification) => this.#update(notification),
    });
  }

  get sessionId(): string {
    if (!this.router.sessionId) throw new DoubaoError("invalidState", "Doubao Session is not open");
    return this.router.sessionId;
  }

  #update(notification: SessionNotification): void | Promise<void> {
    if (this.router.sessionId !== undefined && notification.sessionId !== this.router.sessionId)
      return;
    const { update } = notification;
    switch (update.sessionUpdate) {
      case "current_mode_update":
        if (this.info.modes)
          this.info.modes = { ...this.info.modes, currentModeId: update.currentModeId };
        this.client.stateChanged?.();
        return;
      case "config_option_update":
        this.info.configOptions = update.configOptions;
        this.client.stateChanged?.();
        return;
      case "available_commands_update":
        this.availableCommands = update.availableCommands;
        this.client.commandsChanged?.();
        return;
      case "session_info_update":
        return;
    }
    return this.router.update(notification);
  }

  async initialize(): Promise<void> {
    const agent = await this.acp.bounded(
      this.acp.connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: "codexhost", version: "1" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          // Without form support Doubao turns questions into text and interrupts the Turn.
          elicitation: { form: {} },
        },
      }),
    );
    if (agent.protocolVersion !== 1 || !agent.agentCapabilities?.loadSession)
      throw new DoubaoError("protocolError", "Doubao ACP does not support resumable v1 Sessions");
    this.agent = agent;
  }

  #adopt(response: DoubaoSessionInfo): void {
    if (response.modes !== undefined) this.info.modes = response.modes;
    if (response.configOptions !== undefined) this.info.configOptions = response.configOptions;
  }

  async newSession(cwd: string): Promise<void> {
    const response = await this.acp.bounded(
      this.acp.connection.newSession({ cwd, mcpServers: [] }),
    );
    this.router.sessionId = response.sessionId;
    this.#adopt(response);
  }

  /** Loads a Session and returns its replayed history updates. */
  async loadSession(sessionId: string, cwd: string): Promise<readonly SessionNotification[]> {
    this.router.sessionId = sessionId;
    this.router.startReplay();
    try {
      this.#adopt(
        await this.acp.bounded(
          this.acp.connection.loadSession({ sessionId, cwd, mcpServers: [] }),
          LOAD_TIMEOUT_MS,
        ),
      );
      const overflow = this.router.replayOverflow;
      const replay = this.router.takeReplay();
      if (overflow)
        throw new DoubaoError("protocolError", "Doubao history exceeds the supported replay limit");
      return replay;
    } finally {
      this.router.setIdle();
      this.router.takeReplay();
    }
  }

  listSessions(cursor?: string): Promise<ListSessionsResponse> {
    if (!this.agent?.agentCapabilities?.sessionCapabilities?.list)
      throw new DoubaoError("unsupported", "Doubao ACP does not list Sessions");
    return this.acp.bounded(this.acp.connection.listSessions(cursor ? { cursor } : {}));
  }

  /** Sends one prompt; `update` receives the Turn's updates in wire order until it resolves. */
  async prompt(
    text: string,
    update: (notification: SessionNotification) => void,
  ): Promise<PromptResponse> {
    this.router.startTurn(update);
    try {
      return await this.acp.bounded(
        this.acp.connection.prompt({ sessionId: this.sessionId, prompt: [{ type: "text", text }] }),
        null,
      );
    } finally {
      this.router.setIdle();
    }
  }

  cancel(timeoutMs?: number): Promise<void> {
    return this.acp.bounded(this.acp.connection.cancel({ sessionId: this.sessionId }), timeoutMs);
  }

  async setMode(modeId: string): Promise<void> {
    await this.acp.bounded(
      this.acp.connection.setSessionMode({ sessionId: this.sessionId, modeId }),
    );
  }

  async setConfigOption(configId: string, value: string): Promise<void> {
    const response = await this.acp.bounded(
      this.acp.connection.setSessionConfigOption({ sessionId: this.sessionId, configId, value }),
    );
    this.info.configOptions = response.configOptions;
  }

  close(): Promise<void> {
    this.client = {};
    return this.acp.close();
  }
}
