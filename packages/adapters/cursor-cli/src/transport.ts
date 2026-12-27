import { AcpProcess, AcpSessionRouter } from "@codexhost/adapter-acp";
import { RequestError } from "@agentclientprotocol/sdk";
import type {
  NewSessionResponse,
  LoadSessionResponse,
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
  AvailableCommand,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { cursorInvocation } from "./command.js";
import { cursorNativeLogin } from "./login-status.js";
import { cursorCliApprovalModeIsUnrestricted } from "./native-history.js";
import { parseCursorNativeModels } from "./models.js";
import type { HarnessExecutionPolicy } from "@codexhost/harness-adapter";

export interface CursorTransportOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  command?: string;
  timeoutMs?: number;
  /** Native `--force` is requested for delegated unattended full access, and for interactive sessions when the user's Cursor CLI config already asks for Run Everything. */
  executionPolicy?: HarnessExecutionPolicy;
  /** History replay needs session/load, not the account model catalog. */
  loadModelCatalog?: boolean;
}
export type CursorSessionInfo = (NewSessionResponse | LoadSessionResponse) & {
  nativeModels?: CursorNativeModel[];
};
export interface CursorNativeModel {
  value: string;
  name: string;
  configOptions: SessionConfigOption[];
}
export interface CursorCallbacks {
  update(value: SessionNotification): void;
  permission(value: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  extension(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  notification?(method: string, params: Record<string, unknown>): void;
}
export class CursorTransport {
  availableCommands: AvailableCommand[] = [];
  readonly #router = new AcpSessionRouter();
  #process: AcpProcess | undefined;
  #callbacks: CursorCallbacks | undefined;
  #closed = false;
  #opened = false;
  #preparation: Promise<void> | undefined;
  #canLoad = false;
  #canLogin = false;

  constructor(
    readonly options: CursorTransportOptions,
    readonly cachedModels?: CursorNativeModel[],
  ) {}

  get sessionId(): string {
    return this.#router.sessionId ?? "";
  }

  set sessionId(value: string) {
    this.#router.sessionId = value || undefined;
  }

  get replay(): readonly SessionNotification[] {
    return this.#router.replay;
  }

  /** Start the owned process with existing native authentication, without touching any session. */
  prepare(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Cursor session closed"));
    return (this.#preparation ??= this.#prepare());
  }

  async #prepare(): Promise<void> {
    // Program options must precede the `acp` subcommand. ACP cannot answer Cursor's
    // workspace-trust prompt, so ordinary launches pass --trust. Unattended full access
    // requests Run Everything with --force, which also satisfies that trust check.
    // Interactive sessions request --force only when the user's own CLI config already set
    // approvalMode to unrestricted; that does not change Host executionPolicy or the
    // unattended cancel-and-fail approval path.
    const useForce =
      this.options.executionPolicy === "unattended-full-access" ||
      cursorCliApprovalModeIsUnrestricted(this.options.environment, this.options.cwd);
    const invocation = cursorInvocation(
      this.options.environment,
      this.options.command,
      useForce ? ["--force", "acp"] : ["--trust", "acp"],
    );
    const process = AcpProcess.spawn({
      invocation,
      cwd: this.options.cwd,
      environment: { ...this.options.environment, NO_OPEN_BROWSER: "1" },
      ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
      stderr: "discard",
      onSessionUpdate: (notification) => {
        if (notification.update.sessionUpdate === "available_commands_update") {
          if (!this.sessionId || notification.sessionId === this.sessionId)
            this.availableCommands = notification.update.availableCommands;
          return;
        }
        return this.#router.update(notification);
      },
      clientHandlers: {
        requestPermission: async (request) =>
          this.#callbacks && request.sessionId === this.sessionId
            ? this.#callbacks.permission(request)
            : { outcome: { outcome: "cancelled" } },
        extMethod: async (method, params) =>
          this.#callbacks
            ? this.#callbacks.extension(method, params)
            : { outcome: { outcome: "cancelled" } },
        extNotification: async (method, params) => {
          this.#callbacks?.notification?.(method, params);
        },
      },
    });
    this.#process = process;
    try {
      const init = await process.bounded(
        process.connection.initialize({
          protocolVersion: 1,
          clientCapabilities: { _meta: { parameterizedModelPicker: true } },
          clientInfo: { name: "codexhost", version: "0.6.2" },
        }),
      );
      if (init.protocolVersion !== 1)
        throw new Error("Cursor does not support the required ACP session protocol");
      this.#canLoad = init.agentCapabilities?.loadSession === true;
      this.#canLogin = init.authMethods?.some(({ id }) => id === "cursor_login") === true;
      if (this.#closed) throw new Error("Cursor session closed");
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  // cursor_login can launch a browser when the CLI has no saved login. Only
  // attempt it for an existing native login, never to replace explicit credentials.
  async #hasNativeLogin(): Promise<boolean> {
    const { environment, command, cwd, timeoutMs } = this.options;
    return (await cursorNativeLogin(environment, command, cwd, timeoutMs)) !== null;
  }

  async open(sessionId?: string): Promise<CursorSessionInfo> {
    if (this.#closed || this.#opened) throw new Error("Cursor transport cannot be reopened");
    this.#opened = true;
    try {
      await this.prepare();
      const process = this.#process;
      if (!process || this.#closed || process.isClosedOrFaulted)
        throw new Error("Cursor session closed");
      if (sessionId && !this.#canLoad)
        throw new Error("Cursor does not support the required ACP session protocol");
      // Outbound delegation uses the Host CLI from the native shell; no Host MCP server is injected.
      const mcpServers: [] = [];
      this.sessionId = sessionId ?? "";
      const openSession = () => {
        if (sessionId) this.#router.startReplay();
        const params = { cwd: this.options.cwd, mcpServers };
        return sessionId
          ? process.bounded(process.connection.loadSession({ sessionId, ...params }))
          : process.bounded(process.connection.newSession(params));
      };
      const info = await openSession().catch(async (error: unknown) => {
        if (
          !(error instanceof RequestError) ||
          error.code !== -32000 ||
          !this.#canLogin ||
          !(await this.#hasNativeLogin()) ||
          this.#closed ||
          process.isClosedOrFaulted
        )
          throw error;
        await process.bounded(process.connection.authenticate({ methodId: "cursor_login" }));
        return openSession();
      });
      if ("sessionId" in info && typeof info.sessionId === "string")
        this.sessionId = info.sessionId;
      this.#router.setIdle();
      if (!this.sessionId) throw new Error("Cursor returned no native session ID");
      if (this.#router.replayOverflow)
        throw new Error("Cursor replay exceeds the supported history limit");
      if (this.options.loadModelCatalog === false) return info;
      // The live load response remains authoritative for selection and available models.
      // Only reuse the source's full parameter catalog when its model list still matches.
      const modelOption = info.configOptions?.find((option) => option.id === "model");
      const available =
        modelOption?.type === "select"
          ? modelOption.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
          : undefined;
      if (
        this.cachedModels?.length &&
        available?.length === this.cachedModels.length &&
        available.every((model) =>
          this.cachedModels?.some(
            (cached) => cached.value === model.value && cached.name === model.name,
          ),
        )
      )
        return { ...info, nativeModels: structuredClone(this.cachedModels) };
      try {
        const models = await process.bounded(
          process.connection.extMethod("cursor/list_available_models", {}),
        );
        return { ...info, nativeModels: parseCursorNativeModels(models) };
      } catch (error) {
        // Older Cursor releases may only expose the standard ACP configuration.
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== -32601
        )
          throw error;
        return info;
      }
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  async configure(configId: string, value: string) {
    const process = this.#process;
    if (!process) throw new Error("Cursor session is not open");
    return process.bounded(
      process.connection.setSessionConfigOption({ sessionId: this.sessionId, configId, value }),
    );
  }

  async prompt(text: string, callbacks: CursorCallbacks) {
    const process = this.#process;
    if (!process || this.#closed || process.isClosedOrFaulted || this.#callbacks)
      throw new Error("Cursor session is closed or busy");
    this.#callbacks = callbacks;
    this.#router.startTurn(callbacks.update);
    try {
      // Native turns settle on cancellation, close, process exit, or a native response.
      return await process.bounded(
        process.connection.prompt({ sessionId: this.sessionId, prompt: [{ type: "text", text }] }),
        null,
      );
    } finally {
      this.#router.setIdle();
      this.#callbacks = undefined;
    }
  }

  async cancel() {
    const process = this.#process;
    if (process && !this.#closed)
      await process.bounded(process.connection.cancel({ sessionId: this.sessionId }));
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#router.setIdle();
    await this.#process?.close();
  }
}
