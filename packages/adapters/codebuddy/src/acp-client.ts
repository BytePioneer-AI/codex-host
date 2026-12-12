import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  ClientSideConnection,
  ndJsonStream,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type AnyMessage,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { CodeBuddyCopyCleanup } from "./copy-cleanup.js";
import { codeBuddyAcpOutput } from "./acp-stdio.js";
import { codeBuddyInvocation } from "./command.js";
import { bounded, CodeBuddyError, record } from "./common.js";
import { terminateWindowsProcessTree } from "./process-termination.js";

const sessionEndCarrier = "codexhost.codebuddy/sessionEnd";

/**
 * Starting the native CLI in `--acp` mode loads its headless bundle; measured cold starts on
 * Windows reached 11.5-16s before `initialize` answered, and `session/new` follows it. The
 * budget leaves room for that distribution instead of dying at the threshold, and stays finite
 * so a wedged CLI still fails.
 */
export const CODEBUDDY_STARTUP_TIMEOUT_MS = 45_000;

/** Availability budget with headroom for process startup and routine shutdown around initialize. */
export const CODEBUDDY_AVAILABILITY_TIMEOUT_MS = 60_000;

/**
 * Native `session_end` is not an ACP SDK 1.3 update variant, so the SDK rejects it before the
 * handler. Carry it inside an accepted update; it keeps its place among the other updates.
 */
function carrySessionEnd(message: AnyMessage): AnyMessage {
  if (!("method" in message) || message.method !== "session/update") return message;
  const params = record(message.params);
  const update = record(params.update);
  if (update.sessionUpdate !== "session_end") return message;
  return {
    ...message,
    params: {
      ...params,
      update: { sessionUpdate: "session_info_update", _meta: { [sessionEndCarrier]: update } },
    },
  };
}

function restoreSessionEnd(notification: SessionNotification): SessionNotification {
  const update = notification.update;
  if (update.sessionUpdate !== "session_info_update" || !update._meta?.[sessionEndCarrier])
    return notification;
  return {
    ...notification,
    update: update._meta[sessionEndCarrier] as SessionNotification["update"],
  };
}

export interface CodeBuddyClientHandlers {
  update(notification: SessionNotification): void;
  permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  question(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  fault(error: unknown): void;
}

export interface CodeBuddyClient {
  initialize(): Promise<Record<string, unknown>>;
  open(cwd: string, sessionId?: string): Promise<Record<string, unknown>>;
  configure(sessionId: string, configId: string, value: string): Promise<Record<string, unknown>>;
  prompt(sessionId: string, input: string): Promise<Record<string, unknown>>;
  cancel(sessionId: string): Promise<void>;
  removeCopy?(): Promise<void>;
  rollback?(sessionId: string, forkPointId: string | null): Promise<Record<string, unknown>>;
  answer(
    sessionId: string,
    toolCallId: string,
    answers: Record<string, string[]> | null,
  ): Promise<void>;
  close(): Promise<void>;
}

export type CodeBuddyClientFactory = (options: {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  ephemeral: boolean;
  temporarySessionId?: string;
  handlers: CodeBuddyClientHandlers;
}) => CodeBuddyClient;
export type CodeBuddyInvocationFactory = typeof codeBuddyInvocation;

/** One native process per Session; all tool execution stays in CodeBuddy. */
export class CodeBuddyAcpClient implements CodeBuddyClient {
  readonly #copyCleanup: CodeBuddyCopyCleanup | undefined;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #connection: ClientSideConnection;
  readonly #exited: Promise<void>;
  #exitedSettled = false;
  #closeRequested = false;
  #stdinEnded = false;
  #closing: Promise<void> | undefined;
  #failure: unknown;
  #exitFailure: CodeBuddyError | undefined;
  #exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
  #rejectFailure!: (error: unknown) => void;
  readonly #failed = new Promise<never>((_, reject) => {
    this.#rejectFailure = reject;
  });

  constructor(
    readonly options: Parameters<CodeBuddyClientFactory>[0],
    readonly operationTimeoutMs = 15_000,
    readonly invocationFactory: CodeBuddyInvocationFactory = codeBuddyInvocation,
  ) {
    void this.#failed.catch(() => {});
    this.#copyCleanup = options.temporarySessionId
      ? new CodeBuddyCopyCleanup(options.temporarySessionId, options.cwd)
      : undefined;
    const invocation = invocationFactory(
      this.#copyCleanup?.environment(options.environment) ?? options.environment,
      options.ephemeral,
      this.#copyCleanup?.arguments,
    );
    this.#child = spawn(invocation.command, invocation.arguments, {
      cwd: options.cwd,
      env: invocation.environment,
      stdio: "pipe",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      detached: process.platform !== "win32",
    });
    this.#exited = new Promise((resolve) =>
      this.#child.once("close", () => {
        this.#exitedSettled = true;
        resolve();
      }),
    );
    this.#child.stderr.on("data", () => {
      /* Native diagnostics can contain credentials. */
    });
    this.#child.on("error", (error) => {
      this.#fault(error);
    });
    this.#child.once("exit", (code, signal) => {
      if (this.#closeRequested || this.#failure) return;
      const error = new CodeBuddyError(
        "processExited",
        `ACP process exited (${code ?? signal ?? "unknown"})`,
      );
      this.#exitFailure = error;
      // Pipe data can arrive after exit. Briefly drain already-written updates,
      // but do not wait indefinitely for EOF held open by a descendant.
      this.#exitDrainTimer = setTimeout(() => this.#fault(error), 250);
    });
    this.#child.stdin.on("error", () => {
      /* The connection/close path owns failures. */
    });
    this.#connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async (notification) => {
          if (!this.#closeRequested && !this.#failure)
            options.handlers.update(restoreSessionEnd(notification));
        },
        requestPermission: (request) =>
          !this.#exitFailure && !this.#closeRequested && !this.#failure
            ? options.handlers.permission(request)
            : Promise.resolve({ outcome: { outcome: "cancelled" } }),
        extMethod: async (method, params) => {
          if (method !== "_codebuddy.ai/question") throw RequestError.methodNotFound(method);
          if (this.#exitFailure || this.#closeRequested || this.#failure)
            return { outcome: "cancelled" };
          return options.handlers.question(params);
        },
      }),
      this.#protocolStream(invocation.arguments.includes("--serve")),
    );
    void this.#connection.closed
      .then(() => {
        this.#fault(new CodeBuddyError("processExited", "ACP connection closed"));
      })
      .catch((error) => {
        this.#fault(error);
      });
  }

  #protocolStream(serve: boolean) {
    const stream = ndJsonStream(
      Writable.toWeb(this.#child.stdin) as Parameters<typeof ndJsonStream>[0],
      Readable.toWeb(
        this.#copyCleanup?.protocolOutput(this.#child.stdout) ??
          (serve ? codeBuddyAcpOutput(this.#child.stdout) : this.#child.stdout),
      ) as Parameters<typeof ndJsonStream>[1],
    );
    return {
      writable: stream.writable,
      readable: stream.readable.pipeThrough(
        new TransformStream<AnyMessage, AnyMessage>({
          transform: (message, controller) => {
            controller.enqueue(carrySessionEnd(message));
          },
        }),
      ),
    };
  }

  #fault(error: unknown) {
    if (this.#closeRequested || this.#failure) return;
    clearTimeout(this.#exitDrainTimer);
    this.#failure = error;
    this.#rejectFailure(error);
    this.options.handlers.fault(error);
    void this.close().catch(() => {});
  }

  async #request<T>(
    operation: () => Promise<T>,
    label?: string,
    timeout = this.operationTimeoutMs,
  ): Promise<T> {
    if (this.#failure) throw this.#failure;
    if (this.#exitFailure) throw this.#exitFailure;
    if (this.#closeRequested) throw new CodeBuddyError("invalidState", "ACP client is closed");
    const work = Promise.race([operation(), this.#failed]);
    return label ? bounded(work, timeout, label, (error) => this.#fault(error)) : work;
  }

  async initialize() {
    const result = await this.#request(
      () =>
        this.#connection.initialize({
          protocolVersion: 1,
          clientInfo: { name: "codexhost", version: "0.0.0" },
          clientCapabilities: { _meta: { "codebuddy.ai": { question: true } } },
        }),
      "ACP initialize",
      CODEBUDDY_STARTUP_TIMEOUT_MS,
    );
    if (result.protocolVersion !== 1 || !result.agentCapabilities?.loadSession) {
      throw new CodeBuddyError("unsupported", "ACP v1 with session/load is required");
    }
    return record(result);
  }

  async open(cwd: string, sessionId?: string) {
    return record(
      await this.#request(
        () =>
          sessionId
            ? this.#connection.loadSession({ cwd, sessionId, mcpServers: [] })
            : this.#connection.newSession({ cwd, mcpServers: [] }),
        "ACP Session open",
        CODEBUDDY_STARTUP_TIMEOUT_MS,
      ),
    );
  }

  async configure(sessionId: string, configId: string, value: string) {
    return record(
      await this.#request(
        () => this.#connection.setSessionConfigOption({ sessionId, configId, value }),
        "ACP configuration",
      ),
    );
  }

  async prompt(sessionId: string, input: string) {
    return record(
      await this.#request(() =>
        this.#connection.prompt({ sessionId, prompt: [{ type: "text", text: input }] }),
      ),
    );
  }

  async cancel(sessionId: string) {
    await this.#request(() => this.#connection.cancel({ sessionId }), "ACP cancel");
  }

  async removeCopy() {
    const cleanup = this.#copyCleanup;
    if (!cleanup)
      throw new CodeBuddyError("invalidState", "No temporary copy is owned by this process");
    await this.#request(() => cleanup.remove(), "Native temporary Session cleanup");
  }

  async rollback(sessionId: string, forkPointId: string | null) {
    return record(
      await this.#request(
        () =>
          this.#connection.extMethod("_codebuddy.ai/session/rollback", {
            sessionId,
            forkPointId,
            reason: "resend_edit",
            files: false,
          }),
        "ACP history rewind",
      ),
    );
  }

  async answer(sessionId: string, toolCallId: string, answers: Record<string, string[]> | null) {
    const response = await this.#request(
      () =>
        this.#connection.extMethod("_codebuddy.ai/resolveInterruption", {
          sessionId,
          toolCallId,
          decision: answers === null ? "deny" : "allow",
          ...(answers ? { answers } : {}),
        }),
      "ACP question response",
    );
    if (record(response).resolved !== true)
      throw new CodeBuddyError("protocolError", "Native question is no longer pending");
  }

  close(): Promise<void> {
    this.#closeRequested = true;
    clearTimeout(this.#exitDrainTimer);
    this.#rejectFailure(new CodeBuddyError("invalidState", "ACP client is closed"));
    if (this.#closing) return this.#closing;
    const closing = this.#closeProcess().catch((error) => {
      if (this.#closing === closing) this.#closing = undefined;
      throw error;
    });
    this.#closing = closing;
    return closing;
  }

  async #closeProcess() {
    if (this.#exitedSettled) return;
    if (!this.#stdinEnded) {
      this.#stdinEnded = true;
      this.#child.stdin.end();
      const exited = await bounded(
        this.#exited.then(() => true),
        1_000,
        "ACP shutdown",
      ).catch(() => false);
      if (exited) return;
    }
    // A dead parent's PID can be reused while descendants keep its pipes open.
    // Never target such a PID with taskkill or a process-group signal.
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
      await bounded(this.#exited, 3_000, "ACP closed process pipes");
      return;
    }
    const pid = this.#child.pid;
    let terminationDetail: string | undefined;
    if (pid && process.platform === "win32") {
      terminationDetail = await terminateWindowsProcessTree(this.#child, this.#exited);
    } else if (pid) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    }
    try {
      await bounded(this.#exited, 3_000, "ACP process exit");
    } catch (error) {
      if (terminationDetail && error instanceof CodeBuddyError) {
        throw new CodeBuddyError(error.code, `${error.message} (${terminationDetail})`);
      }
      throw error;
    }
  }
}
