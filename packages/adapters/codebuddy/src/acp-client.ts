import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
  type ExecFileException,
} from "node:child_process";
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

const sessionEndCarrier = "codexhost.codebuddy/sessionEnd";

/**
 * Windows `taskkill /T /F` can take tens of seconds when CIM/WMI queries are
 * slow or several process trees are killed at once. A 3s `execFile` timeout
 * aborts taskkill itself, leaves the tree running, and then `#closeProcess`
 * rejects. The Host caches that rejection as `closeFailed`, so the Thread can
 * never recover even if a later untimed taskkill would have succeeded.
 *
 * The Host idle-release wait is 60s; this bound is long enough for observed
 * slow teardowns while still finishing so a late close can be confirmed.
 */
export const WINDOWS_PROCESS_TREE_TIMEOUT_MS = 60_000;
/** Wait for the child's `close` event after signaling the tree to exit. */
export const PROCESS_EXIT_CONFIRM_MS = 60_000;

export function describeTaskkillResult(
  error: ExecFileException | Error | null | undefined,
  stdout: string,
  stderr: string,
): string | undefined {
  if (!error) return undefined;
  const parts: string[] = [];
  if ("killed" in error && error.killed) parts.push("timed out");
  if ("code" in error && error.code != null) parts.push(`code=${String(error.code)}`);
  if ("signal" in error && error.signal) parts.push(`signal=${error.signal}`);
  const message = error.message.trim();
  if (message) parts.push(message);
  const err = stderr.trim();
  const out = stdout.trim();
  if (err) parts.push(`stderr=${err}`);
  if (out) parts.push(`stdout=${out}`);
  return parts.join(", ") || "unknown error";
}

export function killWindowsProcessTree(
  pid: number,
  options: { execFile?: typeof execFile; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const run = options.execFile ?? execFile;
  const timeoutMs = options.timeoutMs ?? WINDOWS_PROCESS_TREE_TIMEOUT_MS;
  return new Promise((resolve) => {
    run(
      "taskkill",
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, timeout: timeoutMs },
      (error, stdout, stderr) => {
        resolve(describeTaskkillResult(error, String(stdout ?? ""), String(stderr ?? "")));
      },
    );
  });
}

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
    this.#exited = new Promise((resolve) => this.#child.once("close", () => resolve()));
    this.#child.stderr.on("data", () => {
      /* Native diagnostics can contain credentials. */
    });
    this.#child.on("error", (error) => {
      this.#fault(error);
    });
    this.#child.once("exit", (code, signal) => {
      if (this.#closing || this.#failure) return;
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
          if (!this.#closing && !this.#failure)
            options.handlers.update(restoreSessionEnd(notification));
        },
        requestPermission: (request) =>
          !this.#exitFailure && !this.#closing && !this.#failure
            ? options.handlers.permission(request)
            : Promise.resolve({ outcome: { outcome: "cancelled" } }),
        extMethod: async (method, params) => {
          if (method !== "_codebuddy.ai/question") throw RequestError.methodNotFound(method);
          if (this.#exitFailure || this.#closing || this.#failure) return { outcome: "cancelled" };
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
    if (this.#closing || this.#failure) return;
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
    if (this.#closing) throw new CodeBuddyError("invalidState", "ACP client is closed");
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
      15_000,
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
        20_000,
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
    clearTimeout(this.#exitDrainTimer);
    this.#rejectFailure(new CodeBuddyError("invalidState", "ACP client is closed"));
    // Cache a successful close, but not a rejection: a timed-out taskkill must
    // be retryable once the process is still alive, and a later `close` event
    // must be able to confirm shutdown.
    this.#closing ??= this.#closeProcess().catch((error: unknown) => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }

  async #closeProcess() {
    this.#child.stdin.end();
    const exited = await bounded(
      this.#exited.then(() => true),
      1_000,
      "ACP shutdown",
    ).catch(() => false);
    if (exited) return;
    // A dead parent's PID can be reused while descendants keep its pipes open.
    // Never target such a PID with taskkill or a process-group signal.
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
      await bounded(this.#exited, 3_000, "ACP closed process pipes");
      return;
    }
    const pid = this.#child.pid;
    let taskkillDetail: string | undefined;
    if (pid && process.platform === "win32") {
      taskkillDetail = await killWindowsProcessTree(pid);
    } else if (pid) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    }
    try {
      await bounded(this.#exited, PROCESS_EXIT_CONFIRM_MS, "ACP process exit");
    } catch (error) {
      if (!taskkillDetail) throw error;
      throw new CodeBuddyError("unavailable", `ACP process exit timed out (${taskkillDetail})`);
    }
  }
}
