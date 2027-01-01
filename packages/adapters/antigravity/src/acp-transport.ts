import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";

import {
  ClientSideConnection,
  ndJsonStream,
  type AnyMessage,
  type Client,
  type InitializeResponse,
  type JsonRpcId,
} from "@agentclientprotocol/sdk";
import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import {
  commandInvocation as antigravityInvocation,
  terminateWindowsProcessTree,
  terminateWindowsProcessTreeSync,
} from "@codexhost/harness-discovery";

import { projectAcpSessionUpdate } from "./acp-projection.js";
import { resolveAntigravityExecutable } from "./command.js";
import { resolveAntigravityProcessCwd } from "./antigravity-process-cwd.js";
import {
  ANTIGRAVITY_DESKTOP_APP_DATA_DIR,
  assertAntigravityAppDataDir,
} from "./native-app-data.js";
import {
  AntigravityTransportError,
  type AntigravityAcpConfigOption,
  type AntigravityAcpEvent,
  type AntigravityAcpSessionOpenResult,
  type AntigravityAcpTransportLike,
  type AntigravityAcpTransportOptions,
  type AntigravityActivePromptHandler,
  type AntigravityOpenAcpSessionInput,
  type AntigravityPromptInputPart,
  type AntigravityPromptResult,
  type AntigravitySessionInteractionHandler,
  type AntigravitySessionEventHandler,
} from "./acp-types.js";

interface PromptChain {
  handler: AntigravityActivePromptHandler;
  interrupted: AbortController;
  requestIds: Set<JsonRpcId>;
  promises: Set<Promise<AntigravityPromptResult>>;
  awaitingResponses: number;
  pending: number;
  started: boolean;
  acceptCallbacks: boolean;
  responded: boolean;
  parked: boolean;
  failed: boolean;
}

interface PendingPromptWrite {
  chain: PromptChain;
  assignWireId: (id: JsonRpcId) => void;
}

function signalProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      child.kill(signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return;
    // macOS can reject a negative-PID signal with EPERM while the group leader is exiting.
    try {
      child.kill(signal);
    } catch (fallback) {
      const code = (fallback as NodeJS.ErrnoException)?.code;
      if (code !== "ESRCH" && code !== "EPERM") throw fallback;
    }
  }
}

function hasProcessGroupMembers(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function sweepPosixProcessGroup(pid: number, timeoutMs: number): Promise<void> {
  if (process.platform === "win32" || !hasProcessGroupMembers(pid)) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return;
  }
  const deadline = Date.now() + Math.max(10, Math.min(200, Math.floor(timeoutMs / 2)));
  while (hasProcessGroupMembers(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!hasProcessGroupMembers(pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

const ACTIVE_ACP_CHILDREN = new Set<ChildProcessWithoutNullStreams>();
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
// agy acp lazily boots its embedded backend on the first session/new or session/resume
// and may block up to 30s on its post-sign-in experiment poll before falling back.
const DEFAULT_OPEN_SESSION_TIMEOUT_MS = 45_000;
let parentExitHookInstalled = false;

function cleanupActiveAcpChildrenOnParentExit(): void {
  for (const child of ACTIVE_ACP_CHILDREN) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (process.platform === "win32") terminateWindowsProcessTreeSync(child.pid);
        else signalProcessGroup(child, "SIGTERM");
      } catch {
        // Best-effort orphan prevention during synchronous process exit.
      }
    }
  }
  ACTIVE_ACP_CHILDREN.clear();
}

function trackActiveAcpChild(child: ChildProcessWithoutNullStreams): void {
  ACTIVE_ACP_CHILDREN.add(child);
  if (!parentExitHookInstalled) {
    parentExitHookInstalled = true;
    process.once("exit", cleanupActiveAcpChildrenOnParentExit);
  }
}

function untrackActiveAcpChild(child: ChildProcessWithoutNullStreams): void {
  ACTIVE_ACP_CHILDREN.delete(child);
  if (ACTIVE_ACP_CHILDREN.size === 0 && parentExitHookInstalled) {
    parentExitHookInstalled = false;
    process.off("exit", cleanupActiveAcpChildrenOnParentExit);
  }
}

export class AntigravityAcpTransport implements AntigravityAcpTransportLike {
  readonly skipPermissions: boolean;
  #child: ChildProcessWithoutNullStreams | null = null;
  #connection: ClientSideConnection | null = null;
  #initializing: Promise<InitializeResponse> | null = null;
  #sessionId: string | null = null;
  #sessionHandler: AntigravitySessionEventHandler | null = null;
  #sessionInteractionHandler: AntigravitySessionInteractionHandler | null = null;
  #active: PromptChain | null = null;
  #parked = new Set<PromptChain>();
  #pendingPromptWrites: PendingPromptWrite[] = [];
  #callbacks = new Map<() => void, "prompt" | "session">();
  #acceptedCallbacks = new WeakSet<object>();
  #opening: Array<{ sessionId: string; event: AntigravityAcpEvent }> | null = null;
  #pendingEvents: AntigravityAcpEvent[] = [];
  #closed = false;
  #closing: Promise<void> | null = null;
  #groupSweep: Promise<void> | null = null;
  #stderrRaw = "";
  get #stderr(): string {
    return sanitizeDiagnosticTail(this.#stderrRaw);
  }
  #faultSignal = new AbortController();

  constructor(private readonly options: AntigravityAcpTransportOptions) {
    this.skipPermissions = options.skipPermissions === true;
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }
  get isClosed(): boolean {
    return this.#closed;
  }

  setSessionEventHandler(handler: AntigravitySessionEventHandler | null): void {
    this.#sessionHandler = handler;
    if (handler) for (const event of this.#pendingEvents.splice(0)) handler(event);
  }

  setSessionInteractionHandler(handler: AntigravitySessionInteractionHandler | null): void {
    this.#sessionInteractionHandler = handler;
  }

  initialize(): Promise<InitializeResponse> {
    if (this.#closed)
      return Promise.reject(
        new AntigravityTransportError("unavailable", "Antigravity ACP is closed"),
      );
    return (this.#initializing ??= this.#start());
  }

  async #start(): Promise<InitializeResponse> {
    try {
      const executable = resolveAntigravityExecutable(this.options);
      if (!executable)
        throw new AntigravityTransportError("notInstalled", "Antigravity CLI was not found");
      const appDataDir = this.options.appDataDir
        ? assertAntigravityAppDataDir(this.options.appDataDir)
        : undefined;
      const environment = this.options.environment ?? process.env;
      const invocation = antigravityInvocation(
        executable,
        [
          "acp",
          ...(appDataDir === ANTIGRAVITY_DESKTOP_APP_DATA_DIR
            ? ["--app-data-dir", appDataDir]
            : []),
          ...(this.options.agent ? ["--agent", this.options.agent] : []),
          ...(this.options.logFile ? ["--log-file", this.options.logFile] : []),
          ...(this.skipPermissions ? ["--dangerously-skip-permissions"] : []),
        ],
        environment,
      );
      const child = spawn(invocation.command, invocation.arguments, {
        cwd: resolveAntigravityProcessCwd(this.options.cwd, environment),
        env: environment,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
      this.#child = child;
      trackActiveAcpChild(child);
      child.stderr.on("data", (chunk: Buffer) => {
        this.#stderrRaw = (this.#stderrRaw + chunk.toString()).slice(-32_000);
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        untrackActiveAcpChild(child);
        this.#fault(
          new AntigravityTransportError(
            error.code === "ENOENT" ? "notInstalled" : "unavailable",
            error.message,
            { diagnostic: this.#stderr },
          ),
        );
      });
      child.on("exit", (code, signal) => {
        untrackActiveAcpChild(child);
        // Sweep immediately on unexpected exit so orphan grandchildren cannot survive
        // and the group PID is reaped once before the OS can recycle it.
        void this.#sweepProcessGroupOnce(child.pid, this.options.closeTimeoutMs ?? 2000).catch(
          () => {},
        );
        this.#fault(
          new AntigravityTransportError(
            "processExited",
            `Antigravity ACP exited (code ${code}, signal ${signal})`,
            { diagnostic: this.#stderr },
          ),
        );
      });
      child.stdin.on("error", (error) => this.#fault(this.#error(error)));
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        // Keep draining ACP stdout even when the consumer is slow.
        Readable.toWeb(child.stdout, {
          strategy: { highWaterMark: Infinity },
        }) as ReadableStream<Uint8Array>,
      );
      const writer = stream.writable.getWriter();
      stream.writable = new WritableStream<AnyMessage>({
        write: (message) => {
          if ("method" in message && message.method === "session/prompt" && "id" in message) {
            const pendingWrite = this.#pendingPromptWrites.shift();
            if (pendingWrite) {
              pendingWrite.chain.requestIds.add(message.id);
              pendingWrite.chain.started = true;
              pendingWrite.assignWireId(message.id);
            }
          }
          return writer.write(message);
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      });
      // agy extends the SDK's tool/permission/form shapes (args, allow_session,
      // and oneOf array items). Dispatch those incoming payloads through the SDK's
      // extension handlers so its standard schemas do not discard native fields.
      const nativeMethods = new Set(["session/request_permission", "elicitation/create"]);
      const extensionPrefix = "_antigravity/";
      stream.readable = stream.readable.pipeThrough(
        new TransformStream({
          transform: (message, controller) => {
            if ("method" in message && message.method === "session/update") {
              const params = message.params as {
                sessionId: string;
                update: Record<string, unknown>;
              };
              // Consume updates in wire order: the SDK may resolve a response before
              // queued notification handlers, dropping the tail of prompt output.
              this.#update(params.sessionId, params.update);
              return;
            }
            if ("method" in message && typeof message.method === "string") {
              const method = message.method.startsWith(extensionPrefix)
                ? message.method.slice(extensionPrefix.length)
                : message.method;
              if (nativeMethods.has(method)) {
                message.method = extensionPrefix + method;
                // Admit callbacks in wire order even if the SDK dispatches them later.
                if (
                  this.#active?.acceptCallbacks &&
                  "id" in message &&
                  typeof message.params === "object" &&
                  message.params !== null
                )
                  this.#acceptedCallbacks.add(message.params);
              }
            }
            if (
              !("method" in message) &&
              "id" in message &&
              ("result" in message || "error" in message)
            ) {
              const active = this.#active;
              if (active?.requestIds.delete(message.id)) {
                if (--active.awaitingResponses === 0) {
                  // The next update is idle output, even if the SDK has not settled prompt().
                  active.acceptCallbacks = false;
                  if (!active.responded) {
                    active.responded = true;
                    active.handler.onResponse?.();
                  }
                }
              } else {
                for (const parked of this.#parked) {
                  if (parked.requestIds.delete(message.id)) {
                    if (parked.awaitingResponses > 0) parked.awaitingResponses--;
                    break;
                  }
                }
              }
            }
            controller.enqueue(message);
          },
        }),
      );
      const onElicitation: NonNullable<Client["unstable_createElicitation"]> = (request) =>
        this.#callback(request, (handler) => handler.onElicitation(request), { action: "cancel" });
      const client: Client = {
        sessionUpdate: ({ sessionId, update }) =>
          this.#update(sessionId, update as Record<string, unknown>),
        requestPermission: (request) =>
          this.#callback(request, (handler) => handler.onPermission(request), {
            outcome: { outcome: "cancelled" },
          }),
        unstable_createElicitation: onElicitation,
        extMethod: async (method, params) => {
          if (method === "_antigravity/session/request_permission")
            return (await client.requestPermission(
              params as Parameters<Client["requestPermission"]>[0],
            )) as unknown as Record<string, unknown>;
          if (method === "_antigravity/elicitation/create")
            return (await onElicitation(
              params as Parameters<NonNullable<Client["unstable_createElicitation"]>>[0],
            )) as unknown as Record<string, unknown>;
          throw new AntigravityTransportError(
            "unsupported",
            `Unsupported ACP client method: ${method}`,
          );
        },
      };
      const connection = new ClientSideConnection(() => client, stream);
      this.#connection = connection;
      connection.signal.addEventListener(
        "abort",
        () =>
          this.#fault(
            new AntigravityTransportError("processExited", "Antigravity ACP connection closed", {
              diagnostic: this.#stderr,
            }),
          ),
        { once: true },
      );
      const response = await this.#request(
        connection.initialize({
          protocolVersion: 1,
          clientCapabilities: { elicitation: { form: {} } },
        }),
        "initialize",
        this.options.initializeTimeoutMs ??
          this.options.commandTimeoutMs ??
          DEFAULT_COMMAND_TIMEOUT_MS,
      );
      if (response.protocolVersion !== 1)
        throw new AntigravityTransportError(
          "protocolError",
          `Unsupported ACP version ${response.protocolVersion}`,
        );
      return response;
    } catch (error) {
      await this.close();
      throw this.#error(error);
    }
  }

  async openSession(
    input: AntigravityOpenAcpSessionInput,
  ): Promise<{ opened: AntigravityAcpSessionOpenResult }> {
    await this.initialize();
    if (
      this.#closed ||
      !this.#connection ||
      this.#active ||
      this.#parked.size > 0 ||
      this.#opening ||
      this.#sessionId
    )
      throw new AntigravityTransportError(
        "unavailable",
        "Close the current ACP session before opening another",
      );
    const connection = this.#connection;
    const buffered: Array<{ sessionId: string; event: AntigravityAcpEvent }> = [];
    this.#opening = buffered;
    this.#pendingEvents = [];
    this.#pendingPromptWrites = [];
    const params = {
      cwd: input.cwd,
      mcpServers: [],
      ...(input.additionalDirectories?.length
        ? { additionalDirectories: input.additionalDirectories }
        : {}),
    };
    try {
      let request: Promise<unknown>;
      if (input.kind === "create") request = connection.newSession(params);
      else {
        if (!input.sessionId)
          throw new AntigravityTransportError("protocolError", "Session ID required for resume");
        request = connection.resumeSession({ ...params, sessionId: input.sessionId });
      }
      const result = await this.#request(
        request,
        `session/${input.kind === "create" ? "new" : input.kind}`,
        this.options.openSessionTimeoutMs ??
          this.options.commandTimeoutMs ??
          DEFAULT_OPEN_SESSION_TIMEOUT_MS,
      );
      const raw = result as unknown as Omit<AntigravityAcpSessionOpenResult, "sessionId"> & {
        sessionId?: string;
        _meta?: { antigravity?: { tier?: AntigravityAcpSessionOpenResult["tier"] } };
      };
      const sessionId = raw.sessionId ?? input.sessionId;
      if (!sessionId)
        throw new AntigravityTransportError(
          "protocolError",
          "Antigravity session/new returned no sessionId",
        );
      this.#sessionId = sessionId;
      for (const entry of buffered) if (entry.sessionId === sessionId) this.#dispatch(entry.event);
      return {
        opened: {
          sessionId,
          ...(raw.models ? { models: raw.models } : {}),
          ...(raw.modes ? { modes: raw.modes } : {}),
          ...(raw.configOptions ? { configOptions: raw.configOptions } : {}),
          ...(raw._meta?.antigravity?.tier ? { tier: raw._meta.antigravity.tier } : {}),
        },
      };
    } finally {
      this.#opening = null;
    }
  }

  async setMode(modeId: string): Promise<void> {
    const { connection, sessionId } = this.#session();
    await this.#request(connection.setSessionMode({ sessionId, modeId }), "session/set_mode");
  }

  async setConfigOption(configId: string, value: string): Promise<AntigravityAcpConfigOption[]> {
    const { connection, sessionId } = this.#session();
    const response = await this.#request(
      connection.setSessionConfigOption({ sessionId, configId, value }),
      "session/set_config_option",
    );
    return response.configOptions as AntigravityAcpConfigOption[];
  }

  prompt(
    parts: readonly AntigravityPromptInputPart[],
    handler: AntigravityActivePromptHandler,
  ): Promise<AntigravityPromptResult> {
    let session: { connection: ClientSideConnection; sessionId: string };
    try {
      session = this.#session();
      if (this.#active)
        throw new AntigravityTransportError("unavailable", "An ACP prompt is already active");
    } catch (error) {
      return Promise.reject(error);
    }
    const active = (this.#active = {
      handler,
      interrupted: new AbortController(),
      requestIds: new Set<JsonRpcId>(),
      promises: new Set<Promise<AntigravityPromptResult>>(),
      awaitingResponses: 0,
      pending: 0,
      started: false,
      acceptCallbacks: true,
      responded: false,
      parked: false,
      failed: false,
    });
    return this.#sendPrompt(session, active, parts);
  }

  steer(parts: readonly AntigravityPromptInputPart[]): Promise<AntigravityPromptResult> {
    const active = this.#active;
    if (!active?.acceptCallbacks)
      throw new AntigravityTransportError("unavailable", "No steerable ACP prompt is active");
    return this.#sendPrompt(this.#session(), active, parts);
  }

  parkActivePrompt(): boolean {
    const active = this.#active;
    if (this.#closed || !active) return false;
    active.parked = true;
    active.acceptCallbacks = false;
    this.#active = null;
    this.#parked.add(active);
    this.#clearCallbacks("prompt");
    // Parked prompts remain open in the background; absorb rejections on shutdown or fault.
    for (const promise of active.promises) promise.catch(() => {});
    return true;
  }

  hasParkedPrompt(): boolean {
    return this.#parked.size > 0;
  }

  #sendPrompt(
    session: { connection: ClientSideConnection; sessionId: string },
    active: PromptChain,
    parts: readonly AntigravityPromptInputPart[],
  ): Promise<AntigravityPromptResult> {
    let settled = false;
    const promise: Promise<AntigravityPromptResult> = this.#runPrompt(
      session,
      active,
      parts,
      () => {
        settled = true;
        active.promises.delete(promise);
      },
    );
    if (!settled) active.promises.add(promise);
    return promise;
  }

  async #runPrompt(
    { connection, sessionId }: { connection: ClientSideConnection; sessionId: string },
    active: PromptChain,
    parts: readonly AntigravityPromptInputPart[],
    onSettled: () => void,
  ): Promise<AntigravityPromptResult> {
    // Count queued writes as well as requests that already have a wire ID.
    active.awaitingResponses++;
    active.pending++;
    let wireId: JsonRpcId | undefined;
    const pendingWrite: PendingPromptWrite = {
      chain: active,
      assignWireId: (id) => {
        wireId = id;
      },
    };
    this.#pendingPromptWrites.push(pendingWrite);
    let resolvedNormally = false;
    try {
      const result = await this.#request(
        connection.prompt({ sessionId, prompt: [...parts] }) as Promise<AntigravityPromptResult>,
        "session/prompt",
        null,
        active.interrupted.signal,
      );
      resolvedNormally = true;
      return result;
    } catch (error) {
      active.failed = true;
      throw error;
    } finally {
      onSettled();
      active.pending--;
      let unresponded = false;
      if (wireId !== undefined) {
        unresponded = active.requestIds.delete(wireId);
      } else {
        if (!active.interrupted.signal.aborted && !this.#faultSignal.signal.aborted) {
          const index = this.#pendingPromptWrites.indexOf(pendingWrite);
          if (index !== -1) this.#pendingPromptWrites.splice(index, 1);
        }
        unresponded = true;
      }
      if (unresponded && active.awaitingResponses > 0) {
        active.awaitingResponses--;
        if (active.awaitingResponses === 0) {
          active.acceptCallbacks = false;
          if (!active.parked && !active.responded) {
            active.responded = true;
            active.handler.onResponse?.();
          }
        }
      }
      if (active.pending === 0) {
        if (this.#active === active) {
          this.#clearCallbacks("prompt");
          this.#active = null;
        }
        const wasParked = this.#parked.delete(active);
        if (
          wasParked &&
          resolvedNormally &&
          !active.failed &&
          this.#parked.size === 0 &&
          this.#active === null &&
          !this.#closed &&
          !this.#faultSignal.signal.aborted &&
          !active.interrupted.signal.aborted
        ) {
          this.options.onParkedPromptSettled?.();
        }
      }
    }
  }

  async cancel(): Promise<void> {
    const { connection, sessionId } = this.#session();
    if (this.#active) this.#active.acceptCallbacks = false;
    for (const parked of this.#parked) parked.acceptCallbacks = false;
    this.#clearCallbacks("prompt");
    await this.#request(connection.cancel({ sessionId }), "session/cancel");
  }

  #clearSessionState(): string | null {
    const sessionId = this.#sessionId;
    this.#sessionId = null;
    const closed = new AntigravityTransportError("unavailable", "ACP session closed");
    this.#active?.interrupted.abort(closed);
    this.#active = null;
    for (const parked of this.#parked) {
      parked.acceptCallbacks = false;
      parked.interrupted.abort(closed);
    }
    this.#parked.clear();
    this.#pendingEvents = [];
    this.#clearCallbacks();
    this.#sessionInteractionHandler = null;
    return sessionId;
  }

  async closeSession(): Promise<void> {
    const sessionId = this.#clearSessionState();
    if (sessionId && this.#connection)
      await this.#request(
        this.#connection.closeSession({ sessionId }),
        "session/close",
        this.options.closeTimeoutMs ?? 2000,
      );
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    return (this.#closing = this.#shutdown());
  }

  #sweepProcessGroupOnce(pid: number | undefined, timeoutMs: number): Promise<void> {
    if (!pid) return Promise.resolve();
    return (this.#groupSweep ??= sweepPosixProcessGroup(pid, timeoutMs));
  }

  async #shutdown(): Promise<void> {
    // End stdin without sending session/close: in agy ACP, session/close
    // force-cancels any background tasks and subagents owned by the conversation.
    this.#clearSessionState();
    this.#pendingPromptWrites = [];
    this.#faultSignal.abort(new AntigravityTransportError("unavailable", "Antigravity ACP closed"));
    this.#opening = null;
    this.#sessionHandler = null;
    const child = this.#child;
    const pid = child?.pid;
    const timeout = this.options.closeTimeoutMs ?? 2000;
    if (child && pid) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        const signalSafely = (signal: NodeJS.Signals): void => {
          try {
            signalProcessGroup(child, signal);
          } catch {
            // Shutdown timers must not throw uncaught exceptions if signaling fails.
          }
        };
        if (process.platform === "win32") {
          child.stdin.end();
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const exitedGracefully = await Promise.race([
            exited.then(() => true),
            new Promise<boolean>((resolve) => {
              graceTimer = setTimeout(() => resolve(false), Math.max(1, Math.floor(timeout / 2)));
            }),
          ]).finally(() => clearTimeout(graceTimer));
          if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
            await terminateWindowsProcessTree(pid, {
              exited,
              hasExited: () => child.exitCode !== null || child.signalCode !== null,
              timeoutMs: Math.max(timeout, 5_000),
            });
            if (child.exitCode === null && child.signalCode === null) {
              signalSafely("SIGKILL");
              let killTimer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                exited,
                new Promise<void>((resolve) => {
                  killTimer = setTimeout(resolve, Math.max(1, timeout));
                }),
              ]).finally(() => clearTimeout(killTimer));
            }
          }
        } else {
          const term = setTimeout(() => signalSafely("SIGTERM"), Math.max(1, timeout / 2));
          const kill = setTimeout(() => signalSafely("SIGKILL"), Math.max(2, timeout));
          child.stdin.end();
          try {
            await exited;
          } finally {
            clearTimeout(term);
            clearTimeout(kill);
          }
        }
      }
      await this.#sweepProcessGroupOnce(pid, timeout);
      untrackActiveAcpChild(child);
    }
    this.#connection = null;
    this.#child = null;
  }

  #session(): { connection: ClientSideConnection; sessionId: string } {
    if (this.#closed || !this.#connection || !this.#sessionId)
      throw new AntigravityTransportError("unavailable", "Antigravity ACP session is unavailable");
    return { connection: this.#connection, sessionId: this.#sessionId };
  }

  #update(sessionId: string, raw: Record<string, unknown>): void {
    if (this.#closed) return;
    const event = projectAcpSessionUpdate(raw);
    if (!event) return;
    if (this.#opening) {
      this.#opening.push({ sessionId, event });
      return;
    }
    if (sessionId === this.#sessionId) this.#dispatch(event);
  }

  #dispatch(event: AntigravityAcpEvent): void {
    if (
      ["config.update", "mode.update", "commands.update", "session.info", "usage.context"].includes(
        event.type,
      ) ||
      // The wire request bounds foreground updates; the handler may still
      // be present to let the SDK finish processing earlier callbacks.
      (!(this.#active?.started && this.#active.awaitingResponses > 0) && !this.#opening)
    ) {
      if (this.#sessionHandler) this.#sessionHandler(event);
      else this.#pendingEvents.push(event);
    } else this.#active?.handler.onEvent(event);
  }

  async #callback<T>(
    request: object,
    invoke: (handler: AntigravitySessionInteractionHandler) => Promise<T>,
    cancelled: T,
  ): Promise<T> {
    const active = this.#active;
    const accepted = this.#acceptedCallbacks.delete(request);
    const session = this.#sessionInteractionHandler;
    const callbackHandler = active && accepted ? active.handler : session;
    // Session handlers own cancellation by tool owner, including older Turns.
    const scope = session ? "session" : "prompt";
    if (
      !callbackHandler ||
      !("sessionId" in request) ||
      request.sessionId !== this.#sessionId ||
      this.#closed
    )
      return cancelled;
    let cancel!: () => void;
    const cancellation = new Promise<T>((resolve) => {
      cancel = () => resolve(cancelled);
    });
    this.#callbacks.set(cancel, scope);
    try {
      return await Promise.race([invoke(callbackHandler), cancellation]);
    } finally {
      this.#callbacks.delete(cancel);
    }
  }

  #clearCallbacks(scope?: "prompt" | "session"): void {
    this.#acceptedCallbacks = new WeakSet();
    for (const [cancel, callbackScope] of this.#callbacks) {
      if (scope === undefined || scope === callbackScope) {
        cancel();
        this.#callbacks.delete(cancel);
      }
    }
  }

  async #request<T>(
    promise: Promise<T>,
    operation: string,
    timeoutMs: number | null = this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let abort!: () => void;
    const signals = [this.#faultSignal.signal, ...(signal ? [signal] : [])];
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(signal?.aborted ? signal.reason : this.#faultSignal.signal.reason);
      if (signals.some((candidate) => candidate.aborted)) abort();
      else
        for (const candidate of signals) candidate.addEventListener("abort", abort, { once: true });
      if (timeoutMs !== null)
        timer = setTimeout(
          () =>
            reject(
              new AntigravityTransportError(
                "unavailable",
                `${operation} timed out after ${timeoutMs}ms`,
                { diagnostic: this.#stderr },
              ),
            ),
          timeoutMs,
        );
    });
    try {
      return await Promise.race([promise, interrupted]);
    } catch (error) {
      const normalized = this.#error(error);
      // An unanswered request has an uncertain native outcome; retire this process
      // instead of allowing its eventual response to affect another session.
      if (normalized.kind === "unavailable" && normalized.message.includes("timed out"))
        void this.close();
      throw normalized;
    } finally {
      clearTimeout(timer);
      for (const candidate of signals) candidate.removeEventListener("abort", abort);
    }
  }

  #error(error: unknown): AntigravityTransportError {
    if (error instanceof AntigravityTransportError) return error;
    const message = sanitizeDiagnosticTail(error instanceof Error ? error.message : String(error));
    const code = (error as { code?: number } | null)?.code;
    return new AntigravityTransportError(
      code === -32000 || /auth|login|sign[ -]?in|unauthenticated/iu.test(message)
        ? "authenticationRequired"
        : "unavailable",
      message,
      { cause: error, diagnostic: this.#stderr },
    );
  }

  #fault(error: AntigravityTransportError): void {
    if (this.#closed || this.#faultSignal.signal.aborted) return;
    this.#faultSignal.abort(error);
    this.#clearCallbacks();
    void this.close();
    this.options.onFault?.(error);
  }
}
