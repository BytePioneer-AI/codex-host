import {
  CLIENT_METHODS,
  RequestError,
  type ClientSideConnection,
  type NewSessionResponse,
  type LoadSessionResponse,
  type ListSessionsRequest,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { AcpProcess, AcpSessionRouter } from "@codexhost/adapter-acp";
import type { HarnessError } from "@codexhost/harness-adapter";
import { devinInvocation } from "./command.js";
import { devinApiKey } from "./credentials.js";
import { listDevinSessions } from "./sessions.js";

/** Devin's agent-type auth method; accepts `_meta.api_key` in place of its PKCE flow. */
const DEVIN_API_KEY_AUTH_METHOD = "devin-browser";
/** Client identity reported to Devin over ACP and to its API server. */
export const DEVIN_CLIENT_INFO = { name: "codexhost", version: "0.9.0" } as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const OPTIONAL_LIST_STEPS_TIMEOUT_MS = 2_000;

export interface DevinTransportOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  command?: string;
  timeoutMs?: number;
}
export class DevinTransportError extends Error {
  constructor(
    readonly code: HarnessError["code"],
    message: string,
  ) {
    super(message);
  }
}
export type DevinSessionInfo = (NewSessionResponse | LoadSessionResponse) & {
  nativeHistory?: boolean;
};
export interface DevinCallbacks {
  update(value: SessionNotification): void;
  permission(value: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  extension(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  notification?(method: string, params: Record<string, unknown>): void;
}
export class DevinTransport {
  nativeHistory = false;
  replay: readonly SessionNotification[] = [];
  onConfigOptions: ((options: NonNullable<DevinSessionInfo["configOptions"]>) => void) | undefined;
  readonly #router = new AcpSessionRouter();
  #process: AcpProcess | undefined;
  #callbacks: DevinCallbacks | undefined;
  #optionalListStepsPending = false;
  #closed = false;

  constructor(readonly options: DevinTransportOptions) {}

  get sessionId(): string {
    return this.#router.sessionId ?? "";
  }

  set sessionId(sessionId: string) {
    this.#router.sessionId = sessionId || undefined;
  }

  get isClosedOrFaulted(): boolean {
    return this.#closed || this.#process?.isClosedOrFaulted === true;
  }

  async #connect(requiresLoadSession: boolean): Promise<AcpProcess> {
    const { cwd, environment, command, timeoutMs } = this.options;
    const acp = AcpProcess.spawn({
      invocation: devinInvocation(environment, command),
      cwd,
      environment,
      stderr: "discard",
      onSessionUpdate: (notification) => {
        // Configuration notifications apply during replay, active Turns and idle sessions.
        if (
          notification.update.sessionUpdate === "config_option_update" &&
          (this.#router.sessionId === undefined ||
            this.#router.sessionId === notification.sessionId)
        )
          this.onConfigOptions?.(notification.update.configOptions);
        return this.#router.update(notification);
      },
      clientHandlers: {
        requestPermission: (value) =>
          this.#callbacks && value.sessionId === this.sessionId
            ? this.#callbacks.permission(value)
            : Promise.resolve({ outcome: { outcome: "cancelled" } }),
        createElicitation: () => {
          throw RequestError.methodNotFound(CLIENT_METHODS.elicitation_create);
        },
        extMethod: (method, params) =>
          this.#callbacks
            ? this.#callbacks.extension(method, params)
            : Promise.reject(new Error(`Devin extension ${method} is not supported`)),
        extNotification: (method, params) => {
          this.#callbacks?.notification?.(method, params);
        },
      },
    });
    this.#process = acp;
    const { connection } = acp;
    try {
      const init = await acp.bounded(
        connection.initialize({
          protocolVersion: 1,
          clientCapabilities: { _meta: { "cognition.ai/revert": true } },
          clientInfo: DEVIN_CLIENT_INFO,
        }),
        timeoutMs,
      );
      if (
        init.protocolVersion !== 1 ||
        (requiresLoadSession && !init.agentCapabilities?.loadSession)
      )
        throw new Error("Devin does not support the required ACP session protocol");
      const meta = init.agentCapabilities?._meta;
      this.nativeHistory =
        init.agentCapabilities?.loadSession === true &&
        meta?.["cognition.ai/revert"] === true &&
        meta?.["cognition.ai/revertHistoryRewound"] === true &&
        meta?.["cognition.ai/revertByUserMessageId"] === true;
      // Devin 3000.11+ advertises `devin-browser` when authentication is required
      // and accepts `_meta.api_key` in place of its interactive PKCE flow.
      // Without a usable key, fail fast as authenticationRequired rather than
      // proceeding unauthenticated into session/list or session/new.
      const authMethods = init.authMethods ?? [];
      if (authMethods.length > 0) {
        const authMethod = authMethods.find(
          (method) => method.id === DEVIN_API_KEY_AUTH_METHOD,
        )?.id;
        const apiKey = authMethod ? await devinApiKey(this.options.environment) : undefined;
        if (!authMethod || !apiKey) {
          throw new DevinTransportError(
            "authenticationRequired",
            "Devin CLI authentication is required (run `devin auth login` or configure a Devin API key)",
          );
        }
        try {
          await acp.bounded(
            connection.authenticate({ methodId: authMethod, _meta: { api_key: apiKey } }),
            timeoutMs,
          );
        } catch (error) {
          if (acp.isClosedOrFaulted) throw error;
          const detail =
            error instanceof Error && error.message.trim()
              ? error.message.replaceAll(apiKey, "[redacted]")
              : "";
          throw new DevinTransportError(
            "authenticationRequired",
            detail ? `Devin authentication failed: ${detail}` : "Devin CLI authentication failed",
          );
        }
      }
      return acp;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async open(
    sessionId?: string,
    requireSameCwd = false,
    requireNativeHistory = false,
    beforeLoad?: () => void,
  ): Promise<DevinSessionInfo> {
    if (this.#closed || this.#process) throw new Error("Devin transport cannot be reopened");
    const acp = await this.#connect(Boolean(sessionId) && !requireNativeHistory);
    const { connection } = acp;
    try {
      if (requireNativeHistory && !this.nativeHistory)
        throw new DevinTransportError(
          "unsupported",
          "Devin did not negotiate the native revert extension",
        );
      beforeLoad?.();
      this.sessionId = sessionId ?? "";
      // Derivation must not use load's cwd parameter to silently relocate its source.
      if (sessionId && requireSameCwd && this.nativeHistory) await this.verifyCwd(this.options.cwd);
      this.#router.startReplay();
      const params = { cwd: this.options.cwd, mcpServers: [] };
      let info: DevinSessionInfo;
      try {
        info = await acp.bounded(
          sessionId
            ? connection.loadSession({ ...params, sessionId })
            : connection.newSession(params),
          this.options.timeoutMs,
        );
      } finally {
        this.#finishReplay();
      }
      this.#assertReplayComplete();
      if ("sessionId" in info) {
        if (typeof info.sessionId !== "string" || !info.sessionId.trim())
          throw new Error("Devin returned an invalid native Session ID");
        if (sessionId && info.sessionId !== sessionId)
          throw new Error("Devin load returned a different native Session ID");
        this.sessionId = info.sessionId;
      }
      if (!this.sessionId.trim()) throw new Error("Devin returned no native session ID");
      return { ...info, nativeHistory: this.nativeHistory };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** One-shot sessionless connection for read-only queries like session/list. */
  async probe(): Promise<ClientSideConnection> {
    if (this.#closed || this.#process) throw new Error("Devin transport cannot be reopened");
    return (await this.#connect(false)).connection;
  }

  /**
   * Devin locks a Native Session to one process, so snapshot reads re-replay
   * through this same connection instead of spawning a second `devin acp`.
   */
  async reload(): Promise<readonly SessionNotification[]> {
    const acp = this.#process;
    if (!acp || this.#closed || !this.sessionId) throw new Error("Devin session is not open");
    this.#router.startReplay();
    try {
      const info = await acp.bounded(
        acp.connection.loadSession({
          sessionId: this.sessionId,
          cwd: this.options.cwd,
          mcpServers: [],
        }),
        this.options.timeoutMs,
      );
      if ("sessionId" in info && info.sessionId !== this.sessionId)
        throw new Error("Devin reload returned a different native Session ID");
      if (info.configOptions) this.onConfigOptions?.(info.configOptions);
    } finally {
      this.#finishReplay();
    }
    this.#assertReplayComplete();
    return this.replay;
  }

  #finishReplay() {
    this.#router.setIdle();
    this.replay = this.#router.replay;
  }

  #assertReplayComplete() {
    if (this.#router.replayOverflow)
      throw new Error("Devin replay exceeds the supported history limit");
  }

  async historyRequest(method: "listSteps" | "forkFromStep", params: Record<string, unknown> = {}) {
    const acp = this.#process;
    if (!this.nativeHistory || !acp || this.#closed || !this.sessionId)
      throw new Error("Devin native history extension is unavailable");
    return acp.bounded(
      acp.connection.request(`_cognition.ai/revert/${method}`, {
        ...params,
        sessionId: this.sessionId,
      }),
      this.options.timeoutMs,
    );
  }

  /**
   * Optional `listSteps` read with a short timeout budget and at most one unsettled request per
   * connection. Timeouts leave a healthy connection open; subsequent calls return `undefined`
   * until the unsettled request settles or the connection closes.
   */
  async optionalListSteps(): Promise<unknown> {
    const acp = this.#process;
    if (!this.nativeHistory || !acp || this.#closed || !this.sessionId)
      throw new Error("Devin native history extension is unavailable");
    if (acp.isClosedOrFaulted) return acp.failed;
    if (this.#optionalListStepsPending) return undefined;
    const work = acp.connection.request("_cognition.ai/revert/listSteps", {
      sessionId: this.sessionId,
    });
    this.#optionalListStepsPending = true;
    const clear = () => {
      this.#optionalListStepsPending = false;
    };
    void work.then(clear, clear);
    return acp.bounded(
      work,
      Math.min(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS, OPTIONAL_LIST_STEPS_TIMEOUT_MS),
      false,
    );
  }

  async listSessions(params: ListSessionsRequest = {}) {
    const acp = this.#process;
    if (!acp || this.#closed) throw new Error("Devin connection is not open");
    return acp.bounded(acp.connection.listSessions(params), this.options.timeoutMs);
  }

  async verifyCwd(cwd: string) {
    const sessions = await listDevinSessions(this);
    const rows = sessions.filter((row) => row.sessionId === this.sessionId);
    if (rows.length !== 1 || rows[0]?.cwd !== cwd)
      throw new Error("Devin native Session cwd does not match the requested directory");
  }

  async configure(configId: string, value: string) {
    const acp = this.#process;
    if (!acp) throw new Error("Devin session is not open");
    return acp.bounded(
      acp.connection.setSessionConfigOption({ sessionId: this.sessionId, configId, value }),
      this.options.timeoutMs,
    );
  }

  async prompt(text: string, callbacks: DevinCallbacks) {
    const acp = this.#process;
    if (!acp || this.#closed || this.#callbacks) throw new Error("Devin session is closed or busy");
    this.#callbacks = callbacks;
    this.#router.startTurn(callbacks.update);
    try {
      // Native turns settle on the prompt response, cancellation, close or process exit.
      return await acp.bounded(
        acp.connection.prompt({ sessionId: this.sessionId, prompt: [{ type: "text", text }] }),
        null,
      );
    } finally {
      this.#router.setIdle();
      this.#callbacks = undefined;
    }
  }

  async cancel() {
    const acp = this.#process;
    if (acp && !this.#closed)
      await acp.bounded(
        acp.connection.cancel({ sessionId: this.sessionId }),
        this.options.timeoutMs,
      );
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.#process?.close() ?? Promise.resolve();
  }
}
