import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { Readable, type Writable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { once } from "node:events";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { JsonObject } from "@codexhost/protocol-core";
import { readLfFrames } from "@codexhost/protocol-core";
import {
  DesktopMcpConfigTransform,
  desktopStdioConfig,
  desktopNativeMcpOverrides,
} from "./desktop-mcp-config.js";
import { jsonBody } from "./delegation-control-server.js";
import { OfficialProcessLifecycle } from "./official-process-lifecycle.js";
import {
  DESKTOP_APP_TOOLS_PIPE_ENV,
  DESKTOP_BROWSER_ACCESS_ENV,
  DESKTOP_BROWSER_MCP_ARGUMENTS_ENV,
} from "./desktop-context-environment.js";

const MAX_MCP_REQUEST_BYTES = 16 * 1024 * 1024;
// A live client keeps its standalone SSE stream open and reconnects it within seconds.
const DETACHED_SESSION_TIMEOUT_MS = 30_000;
// Tool hosts that have only completed discovery (no tools/call yet) hibernate until needed.
const UNTOUCHED_TOOL_IDLE_TIMEOUT_MS = 2 * 60_000;
const TOOL_REINIT_TIMEOUT_MS = 10_000;
const SSE_KEEP_ALIVE_MS = 15_000;
const TERMINATE_SESSION_TIMEOUT_MS = 2_000;

const STATELESS_MCP_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "ping",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
]);

/**
 * Self-contained ESM stdio wrapper executed by the signed Desktop Node runtime without loading
 * the 4.3 MB Host Runtime bundle. Preserves parent/grandparent runtime lineage and 500ms
 * EOF -> SIGTERM -> SIGKILL shutdown draining.
 */
const DESKTOP_MCP_SERVER_WRAPPER_SCRIPT = `
import { spawn } from "node:child_process";
const [command, ...args] = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"));
const child = spawn(command, args, { stdio: "pipe", windowsHide: true });
let settled = false;
let exitResult;
const exitWaiters = [];
const settle = (res) => {
  if (settled) return;
  settled = true;
  exitResult = res;
  for (const resolve of exitWaiters.splice(0)) resolve(res);
};
let spawned = child.pid !== undefined;
child.once("spawn", () => { spawned = true; });
child.on("error", (err) => { if (!spawned && child.pid === undefined) settle({ code: 1, err }); });
child.once("exit", (code) => settle({ code: code ?? 1 }));
const waitExit = (ms) => settled ? Promise.resolve(true) : new Promise((r) => {
  const t = setTimeout(() => r(false), ms);
  exitWaiters.push(() => { clearTimeout(t); r(true); });
});
let stopping;
const stop = () => {
  if (settled) return Promise.resolve();
  stopping ??= (async () => {
    try { child.stdin.end(); } catch {}
    if (await waitExit(500)) return;
    try { child.kill("SIGTERM"); } catch {}
    if (await waitExit(500)) return;
    try { child.kill("SIGKILL"); } catch {}
    await waitExit(500);
  })();
  return stopping;
};
const interrupt = () => { try { child.kill("SIGINT"); } catch {} void stop(); };
process.on("SIGINT", interrupt);
process.on("SIGTERM", stop);
process.stdin.once("end", stop);
process.stdin.once("close", stop);
for (const s of [child.stdin, child.stdout, child.stderr, process.stdin, process.stdout, process.stderr]) {
  s.on("error", stop);
}
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout, { end: false });
child.stderr.pipe(process.stderr, { end: false });
if (process.stdin.readableEnded || process.stdin.destroyed) void stop();
const final = settled ? exitResult : await new Promise((r) => exitWaiters.push(r));
process.stdin.unpipe(child.stdin);
process.stdin.pause();
child.stdin.destroy();
process.exitCode = final.code ?? 1;
`;

interface Profile {
  id: string;
  token: string;
  runtimePath: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  sessions: Map<string, DesktopMcpSession>;
}

interface ActiveStdioHandle {
  readonly transport: StdioClientTransport;
  readonly closed: PromiseWithResolvers<undefined>;
  hibernating: boolean;
  reinitRequestId: string | undefined;
  reinitDone: PromiseWithResolvers<void> | undefined;
  reinitAbort: PromiseWithResolvers<never> | undefined;
}

/** One genuine stdio tool process for each standard MCP HTTP session, hibernating while untouched. */
class DesktopMcpSession {
  readonly http: WebStandardStreamableHTTPServerTransport;
  readonly #profile: Profile;
  readonly #remove: () => void;
  readonly #pending = new Set<RequestId>();
  readonly #queued: JSONRPCMessage[] = [];
  #stdio: ActiveStdioHandle | undefined;
  #pendingStartHandle: ActiveStdioHandle | undefined;
  #startingStdio: Promise<StdioClientTransport> | undefined;
  #hibernatingStdio: Promise<void> | undefined;
  #outgoing = Promise.resolve();
  #incoming = Promise.resolve();
  #standaloneReady = false;
  #standaloneGeneration = 0;
  #closing: Promise<void> | undefined;
  #starting: Promise<void> | undefined;
  readonly #detachedTimeoutMs: number;
  readonly #untouchedToolIdleTimeoutMs: number;
  readonly #toolReinitTimeoutMs: number;
  #connections = 0;
  #detached: NodeJS.Timeout | undefined;
  #idleToolTimer: NodeJS.Timeout | undefined;
  #forwardedInitializeParams: unknown;
  #forwardedInitialize = false;
  #forwardedInitializedNotification = false;
  #stateful = false;
  #inFlightIncoming = 0;

  constructor(
    profile: Profile,
    remove: () => void,
    detachedTimeoutMs: number,
    sseKeepAliveMs: number,
    untouchedToolIdleTimeoutMs: number,
    toolReinitTimeoutMs: number,
  ) {
    this.#profile = profile;
    this.#remove = remove;
    this.#detachedTimeoutMs = detachedTimeoutMs;
    this.#untouchedToolIdleTimeoutMs = untouchedToolIdleTimeoutMs;
    this.#toolReinitTimeoutMs = toolReinitTimeoutMs;
    this.http = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        profile.sessions.set(id, this);
      },
      onsessionclosed: () => this.close(),
      keepAliveMs: sseKeepAliveMs,
    });
    this.http.onmessage = (message) => {
      this.#inFlightIncoming += 1;
      this.#recordClientArrival(message);
      this.#incoming = this.#incoming
        .then(async () => {
          const stdio = await this.#ensureStdio();
          await this.#flush();
          this.#recordForwardedHandshake(message);
          await stdio.send(message);
        })
        .catch(() => {
          void this.close().catch(() => undefined);
        })
        .finally(() => {
          this.#inFlightIncoming -= 1;
          this.#scheduleToolIdleHibernate();
        });
    };
    this.http.onclose = () => {
      void this.close().catch(() => undefined);
    };
  }

  #cleanupRegistration(): void {
    if (this.http.sessionId) this.#profile.sessions.delete(this.http.sessionId);
    this.#remove();
  }

  #recordForwardedHandshake(message: JSONRPCMessage): void {
    if (!("method" in message)) return;
    if (message.method === "initialize") {
      this.#forwardedInitializeParams = message.params;
      this.#forwardedInitialize = true;
    } else if (message.method === "notifications/initialized") {
      this.#forwardedInitializedNotification = true;
    }
  }

  #recordClientArrival(message: JSONRPCMessage): void {
    clearTimeout(this.#idleToolTimer);
    this.#idleToolTimer = undefined;
    if ("method" in message) {
      if (!STATELESS_MCP_METHODS.has(message.method)) {
        this.#stateful = true;
      }
      if ("id" in message) {
        this.#pending.add(message.id);
      }
      if (message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        if (typeof id === "string" || typeof id === "number") {
          this.#pending.delete(id);
          this.#scheduleToolIdleHibernate();
        }
      }
    } else {
      // Client responses (e.g. elicitation / sampling) imply interactive session state.
      this.#stateful = true;
    }
  }

  #scheduleToolIdleHibernate(): void {
    clearTimeout(this.#idleToolTimer);
    this.#idleToolTimer = undefined;
    if (
      this.#closing ||
      this.#stateful ||
      this.#inFlightIncoming > 0 ||
      this.#pending.size > 0 ||
      !this.#stdio ||
      !this.#forwardedInitialize ||
      this.#untouchedToolIdleTimeoutMs <= 0
    ) {
      return;
    }
    this.#idleToolTimer = setTimeout(() => {
      this.#idleToolTimer = undefined;
      if (
        this.#closing ||
        this.#stateful ||
        this.#inFlightIncoming > 0 ||
        this.#pending.size > 0 ||
        !this.#stdio
      ) {
        return;
      }
      void this.#hibernateStdio();
    }, this.#untouchedToolIdleTimeoutMs).unref();
  }

  #failReinit(handle: ActiveStdioHandle, reason: Error): void {
    const abort = handle.reinitAbort;
    const waiter = handle.reinitDone;
    handle.reinitAbort = undefined;
    handle.reinitDone = undefined;
    handle.reinitRequestId = undefined;
    abort?.reject(reason);
    waiter?.reject(reason);
    if (abort || waiter) {
      handle.hibernating = true;
      void handle.transport.close().catch(() => undefined);
    }
  }

  #createStdioHandle(): ActiveStdioHandle {
    const encodedTarget = Buffer.from(
      JSON.stringify([this.#profile.command, ...this.#profile.args]),
    ).toString("base64");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--max-old-space-size=32",
        "--input-type=module",
        "--eval",
        DESKTOP_MCP_SERVER_WRAPPER_SCRIPT,
        encodedTarget,
      ],
      env: this.#profile.env,
      ...(this.#profile.cwd === undefined ? {} : { cwd: this.#profile.cwd }),
      stderr: "pipe",
      maxBufferSize: Number.MAX_SAFE_INTEGER,
    });
    const handle: ActiveStdioHandle = {
      transport,
      closed: Promise.withResolvers<undefined>(),
      hibernating: false,
      reinitRequestId: undefined,
      reinitDone: undefined,
      reinitAbort: undefined,
    };
    transport.onmessage = (message) => {
      if (
        !("method" in message) &&
        handle.reinitRequestId !== undefined &&
        message.id === handle.reinitRequestId
      ) {
        if ("error" in message) {
          this.#failReinit(handle, new Error("Desktop MCP tool re-initialization failed"));
        } else {
          const waiter = handle.reinitDone;
          handle.reinitDone = undefined;
          handle.reinitRequestId = undefined;
          waiter?.resolve();
        }
        return;
      }
      this.#outgoing = this.#outgoing
        .then(() => this.#forward(message))
        .catch(() => this.close().catch(() => undefined));
    };
    transport.onclose = () => {
      handle.closed.resolve(undefined);
      this.#failReinit(
        handle,
        new Error("Desktop MCP tool exited before re-initialization completed"),
      );
      if (this.#stdio === handle) {
        this.#stdio = undefined;
      }
      if (!handle.hibernating && !this.#closing) {
        this.#cleanupRegistration();
        void this.http.close();
      }
    };
    transport.stderr?.on("data", () => {});
    transport.onerror = () => {
      this.#failReinit(
        handle,
        new Error("Desktop MCP tool transport failed during re-initialization"),
      );
      if (!handle.hibernating) {
        void this.close().catch(() => undefined);
      }
    };
    return handle;
  }

  async #closeStdioHandle(handle: ActiveStdioHandle): Promise<void> {
    await handle.transport.close();
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Desktop MCP tool host exit could not be confirmed")),
        2_000,
      );
      void handle.closed.promise.then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  #hibernateStdio(): Promise<void> {
    if (this.#hibernatingStdio) return this.#hibernatingStdio;
    const handle = this.#stdio;
    if (!handle) return Promise.resolve();
    handle.hibernating = true;
    this.#stdio = undefined;
    this.#startingStdio = undefined;
    const task = this.#closeStdioHandle(handle)
      .catch(() => undefined)
      .finally(() => {
        if (this.#hibernatingStdio === task) this.#hibernatingStdio = undefined;
      });
    this.#hibernatingStdio = task;
    return task;
  }

  #ensureStdio(initialStart = false): Promise<StdioClientTransport> {
    if (this.#stdio) return Promise.resolve(this.#stdio.transport);
    this.#startingStdio ??= (async () => {
      await this.#hibernatingStdio?.catch(() => undefined);
      if (this.#closing) throw new Error("Desktop MCP session is closing");
      const handle = this.#createStdioHandle();
      this.#pendingStartHandle = handle;
      let reinitTimer: NodeJS.Timeout | undefined;
      try {
        await handle.transport.start();
        if (this.#closing) throw new Error("Desktop MCP session is closing");
        if (!initialStart && this.#forwardedInitialize) {
          const reinitId = `__codexhost_reinit_${randomUUID()}`;
          const waiter = Promise.withResolvers<void>();
          const abort = Promise.withResolvers<never>();
          // Prevent unhandledRejection when timeout/close fires while send() is backpressured.
          waiter.promise.catch(() => undefined);
          abort.promise.catch(() => undefined);
          handle.reinitRequestId = reinitId;
          handle.reinitDone = waiter;
          handle.reinitAbort = abort;
          reinitTimer = setTimeout(() => {
            this.#failReinit(handle, new Error("Desktop MCP tool re-initialization timed out"));
          }, this.#toolReinitTimeoutMs).unref();
          await Promise.race([
            (async () => {
              await handle.transport.send({
                jsonrpc: "2.0",
                id: reinitId,
                method: "initialize",
                params: (this.#forwardedInitializeParams ?? {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name: "codexhost-mcp-bridge", version: "1" },
                }) as Record<string, unknown>,
              });
              await waiter.promise;
              if (this.#forwardedInitializedNotification) {
                await handle.transport.send({
                  jsonrpc: "2.0",
                  method: "notifications/initialized",
                  params: {},
                });
              }
            })(),
            abort.promise,
          ]);
          handle.reinitAbort = undefined;
          clearTimeout(reinitTimer);
          reinitTimer = undefined;
        }
        if (this.#closing) throw new Error("Desktop MCP session is closing");
        this.#stdio = handle;
        return handle.transport;
      } catch (error) {
        handle.hibernating = true;
        this.#failReinit(handle, error instanceof Error ? error : new Error(String(error)));
        if (this.#stdio === handle) this.#stdio = undefined;
        await this.#closeStdioHandle(handle).catch(() => undefined);
        throw error;
      } finally {
        clearTimeout(reinitTimer);
        if (this.#pendingStartHandle === handle) {
          this.#pendingStartHandle = undefined;
        }
        this.#startingStdio = undefined;
      }
    })();
    return this.#startingStdio;
  }

  start(): Promise<void> {
    this.#starting ??= (async () => {
      try {
        await this.http.start();
        await this.#ensureStdio(true);
      } catch (error) {
        void this.close().catch(() => undefined);
        throw error;
      }
    })();
    return this.#starting;
  }

  /**
   * Counts one open HTTP exchange; the returned release ends it. A session left without any
   * exchange (no standalone stream, no request in flight) past the timeout is abandoned, as a
   * killed client never sends DELETE.
   */
  attach(): () => void {
    this.#connections += 1;
    clearTimeout(this.#detached);
    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      this.#connections -= 1;
      if (this.#connections > 0 || this.#closing) return;
      this.#detached = setTimeout(() => {
        void this.close().catch(() => undefined);
      }, this.#detachedTimeoutMs).unref();
    };
  }

  async handle(request: Request, body?: unknown): Promise<Response> {
    const response = await this.http.handleRequest(request, { parsedBody: body });
    if (request.method === "GET" && response.status === 200) {
      const generation = ++this.#standaloneGeneration;
      const closeStandalone = () => {
        if (this.#standaloneGeneration !== generation) return;
        this.#standaloneReady = false;
        this.http.closeStandaloneSSEStream();
      };
      if (request.signal.aborted) {
        closeStandalone();
        return response;
      }
      this.#standaloneReady = true;
      request.signal.addEventListener("abort", closeStandalone, { once: true });
      await this.#flush();
    }
    return response;
  }

  async #forward(message: JSONRPCMessage): Promise<void> {
    if (!("method" in message)) {
      await this.http.send(message);
      if (message.id !== undefined) {
        this.#pending.delete(message.id);
        this.#scheduleToolIdleHibernate();
      }
      await this.#flush();
      return;
    }
    // Server-initiated requests/notifications indicate active server state; keep tool host pinned.
    this.#stateful = true;
    clearTimeout(this.#idleToolTimer);
    this.#idleToolTimer = undefined;
    if (!this.#standaloneReady && this.#pending.size !== 1) {
      this.#queued.push(message);
      return;
    }
    const relatedRequestId =
      !this.#standaloneReady && this.#pending.size === 1
        ? this.#pending.values().next().value
        : undefined;
    await this.http.send(
      message,
      relatedRequestId === undefined ? undefined : { relatedRequestId },
    );
  }

  async #flush(): Promise<void> {
    while (this.#queued.length && (this.#standaloneReady || this.#pending.size === 1)) {
      const message = this.#queued.shift();
      if (message) await this.#forward(message);
    }
  }

  close(): Promise<void> {
    clearTimeout(this.#detached);
    clearTimeout(this.#idleToolTimer);
    this.#idleToolTimer = undefined;
    this.#closing ??= Promise.resolve().then(async () => {
      try {
        const startingHandle = this.#pendingStartHandle;
        if (startingHandle) {
          startingHandle.hibernating = true;
          this.#failReinit(startingHandle, new Error("Desktop MCP session closed"));
          void startingHandle.transport.close().catch(() => undefined);
        }
        await this.#starting?.catch(() => undefined);
        await this.#startingStdio?.catch(() => undefined);
        await this.#hibernatingStdio?.catch(() => undefined);
        await this.http.close();
        const active = this.#stdio;
        this.#stdio = undefined;
        if (active) {
          active.hibernating = true;
          await this.#closeStdioHandle(active);
        }
      } finally {
        this.#cleanupRegistration();
      }
    });
    return this.#closing;
  }
}

export interface DesktopMcpBridge {
  input: DesktopMcpConfigTransform;
  environment: Record<string, string>;
  close(): Promise<void>;
}

function isTrustedBrowserServer(
  definition: ReturnType<typeof desktopStdioConfig.parse>,
  nodeReplExecutable: string | undefined,
): boolean {
  if (!nodeReplExecutable) return false;
  try {
    const wrapper =
      definition.command === "/bin/sh" &&
      definition.args.length === 4 &&
      definition.args[0] === "-c" &&
      definition.args[1] ===
        'export BROWSER_USE_ACCESS_EXECUTOR_ID="${BROWSER_USE_ACCESS_EXECUTOR_ID-}"; exec "$@"' &&
      definition.args[2] === "cua-repl";
    const target = wrapper ? definition.args[3] : definition.command;
    if (target === undefined || realpathSync(target) !== nodeReplExecutable) return false;
  } catch {
    return false;
  }
  let services: unknown;
  try {
    services = JSON.parse(String(definition.env.NODE_REPL_TRUSTED_SERVICES ?? "{}"));
  } catch {
    return false;
  }
  return typeof services === "object" && services !== null && "browser" in services;
}

interface TrustedAppToolsInvocation {
  command: string;
  args: string[];
  cwd: string;
}

function resolveTrustedAppToolsServer(
  definition: ReturnType<typeof desktopStdioConfig.parse>,
  environment: NodeJS.ProcessEnv,
): TrustedAppToolsInvocation | undefined {
  if (!environment[DESKTOP_APP_TOOLS_PIPE_ENV]) return undefined;
  if (!definition.env_vars.includes(DESKTOP_APP_TOOLS_PIPE_ENV)) return undefined;
  if (definition.args.length < 1 || !definition.args[0]) return undefined;
  const codexHome = environment.CODEX_HOME ?? path.join(environment.HOME ?? homedir(), ".codex");
  try {
    const cacheRoot = realpathSync(
      path.join(codexHome, "plugins", "cache", "openai-bundled", "codex-app-tools"),
    );
    if (definition.cwd === undefined && !path.isAbsolute(definition.command)) {
      return undefined;
    }
    const commandTarget =
      definition.cwd === undefined
        ? definition.command
        : path.resolve(definition.cwd, definition.command);
    const commandPath = realpathSync(commandTarget);
    const relative = path.relative(cacheRoot, commandPath);
    const [version, scriptsDir, scriptName] = relative.split(path.sep);
    if (
      path.isAbsolute(relative) ||
      relative.split(path.sep).length !== 3 ||
      !version ||
      !/^[a-zA-Z0-9._-]+$/u.test(version) ||
      version === "." ||
      version === ".." ||
      scriptsDir !== "scripts" ||
      scriptName !== "launch_codex_app_tools_mcp"
    ) {
      return undefined;
    }
    const pluginVersionDir = path.join(cacheRoot, version);
    if (definition.cwd !== undefined && realpathSync(definition.cwd) !== pluginVersionDir) {
      return undefined;
    }
    const entrypoint = realpathSync(path.resolve(pluginVersionDir, definition.args[0]));
    if (entrypoint !== realpathSync(path.join(pluginVersionDir, "server.mjs"))) {
      return undefined;
    }
    return {
      command: commandPath,
      args: [entrypoint, ...definition.args.slice(1)],
      cwd: pluginVersionDir,
    };
  } catch {
    return undefined;
  }
}

/** Hosts only Desktop-selected first-party browser and app-tools MCP processes inside its tree. */
export async function createDesktopMcpBridge(options: {
  nodeReplPath: string;
  runtimePath: string;
  environment: NodeJS.ProcessEnv;
  native?: { executable: string; arguments: readonly string[] };
  detachedSessionTimeoutMs?: number;
  sseKeepAliveMs?: number;
  untouchedToolIdleTimeoutMs?: number;
  toolReinitTimeoutMs?: number;
}): Promise<DesktopMcpBridge | undefined> {
  let nodeReplExecutable: string | undefined;
  try {
    nodeReplExecutable = realpathSync(options.nodeReplPath);
  } catch {
    nodeReplExecutable = undefined;
  }
  if (!nodeReplExecutable && !options.environment[DESKTOP_APP_TOOLS_PIPE_ENV]) {
    return undefined;
  }
  const profiles = new Map<string, Profile>();
  const configurations = new Map<string, Profile>();
  const sessions = new Set<DesktopMcpSession>();
  let closing: Promise<void> | undefined;
  let address = "";

  function register(config: JsonObject, threadCwd?: string): JsonObject | undefined {
    const parsed = desktopStdioConfig.safeParse(config);
    if (!parsed.success) return;
    const definition = parsed.data;
    const isBrowser = isTrustedBrowserServer(definition, nodeReplExecutable);
    const appTools = isBrowser
      ? undefined
      : resolveTrustedAppToolsServer(definition, options.environment);
    if (!isBrowser && !appTools) return;
    const { env: overrides, env_vars: inherited } = definition;
    const command = appTools ? appTools.command : definition.command;
    const args = appTools ? appTools.args : definition.args;
    const env = { ...getDefaultEnvironment() };
    for (const key of Object.keys(env)) {
      const value = options.environment[key];
      if (value !== undefined) env[key] = value;
    }
    const bridgeContextEnv = isBrowser ? DESKTOP_BROWSER_ACCESS_ENV : [DESKTOP_APP_TOOLS_PIPE_ENV];
    for (const name of [...bridgeContextEnv, ...inherited]) {
      const value = options.environment[name];
      if (value !== undefined) env[name] = value;
    }
    const childEnv = { ...env, ...overrides };
    if (appTools) {
      childEnv.CODEX_MCP_NODE_PATH =
        options.environment.CODEX_MCP_NODE_PATH?.trim() || process.execPath;
      const pipePath = options.environment[DESKTOP_APP_TOOLS_PIPE_ENV];
      if (pipePath !== undefined) childEnv[DESKTOP_APP_TOOLS_PIPE_ENV] = pipePath;
    }
    const cwd = appTools ? appTools.cwd : (definition.cwd ?? threadCwd);
    const signature = createHash("sha256")
      .update(JSON.stringify([command, args, childEnv, cwd]))
      .digest("hex");
    let profile = configurations.get(signature);
    if (!profile) {
      profile = {
        id: randomUUID(),
        token: randomBytes(32).toString("base64url"),
        runtimePath: options.runtimePath,
        command,
        args,
        env: childEnv,
        ...(cwd === undefined ? {} : { cwd }),
        sessions: new Map(),
      };
      profiles.set(profile.id, profile);
      configurations.set(signature, profile);
    }
    return {
      ...config,
      command: process.execPath,
      args: [
        options.runtimePath,
        "--codexhost-desktop-mcp-client",
        `${address}/${profile.id}`,
        `Bearer ${profile.token}`,
      ],
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (closing) {
      response.writeHead(503).end();
      return;
    }
    if (request.headers.host !== new URL(address).host || request.headers.origin !== undefined) {
      response.writeHead(403).end();
      return;
    }
    const profile = profiles.get(new URL(request.url ?? "/", address).pathname.slice(1));
    if (!profile) {
      response.writeHead(404).end();
      return;
    }
    const expected = Buffer.from(`Bearer ${profile.token}`);
    const supplied = Buffer.from(
      typeof request.headers.authorization === "string" ? request.headers.authorization : "",
    );
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(401, { "www-authenticate": "Bearer" }).end();
      return;
    }
    const sseKeepAliveMs = options.sseKeepAliveMs ?? SSE_KEEP_ALIVE_MS;
    const attachResponse = (target: DesktopMcpSession) => {
      const release = target.attach();
      if (response.closed || response.destroyed) {
        release();
      } else {
        response.once("close", release);
      }
    };
    const id = request.headers["mcp-session-id"];
    let session = typeof id === "string" ? profile.sessions.get(id) : undefined;
    if (session) attachResponse(session);
    let body: Record<string, unknown> | undefined;
    if (request.method === "POST") {
      try {
        body = await jsonBody(request, MAX_MCP_REQUEST_BYTES);
      } catch {
        response.writeHead(400).end();
        return;
      }
    }
    const initializing = session === undefined;
    const controller = new AbortController();
    const onResponseClose = () => {
      controller.abort();
      if (!response.writableEnded && initializing) void session?.close().catch(() => undefined);
    };
    if (response.closed || response.destroyed) {
      onResponseClose();
      return;
    }
    response.once("close", onResponseClose);
    if (!session) {
      if (id !== undefined || request.method !== "POST" || body?.method !== "initialize") {
        response.writeHead(id === undefined ? 400 : 404).end();
        return;
      }
      const created = new DesktopMcpSession(
        profile,
        () => {
          sessions.delete(created);
        },
        options.detachedSessionTimeoutMs ?? DETACHED_SESSION_TIMEOUT_MS,
        sseKeepAliveMs,
        options.untouchedToolIdleTimeoutMs ?? UNTOUCHED_TOOL_IDLE_TIMEOUT_MS,
        options.toolReinitTimeoutMs ?? TOOL_REINIT_TIMEOUT_MS,
      );
      sessions.add(created);
      session = created;
      attachResponse(session);
    }
    if (initializing) await session.start();
    if (controller.signal.aborted) {
      if (initializing) await session.close();
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) value.forEach((part) => headers.append(key, part));
      else if (value !== undefined) headers.set(key, value);
    }
    const result = await session.handle(
      new Request(new URL(request.url ?? "/", address), {
        method: request.method ?? "GET",
        headers,
        signal: controller.signal,
      }),
      body,
    );
    if (initializing && result.status >= 400) await session.close();
    if (response.closed || response.destroyed) {
      await result.body?.cancel().catch(() => undefined);
      return;
    }
    response.writeHead(result.status, Object.fromEntries(result.headers));
    if (!result.body) {
      response.end();
      return;
    }
    const isStandaloneSse = request.method === "GET" && result.status === 200;
    const readable = Readable.fromWeb(result.body as unknown as NodeReadableStream<Uint8Array>);
    const destroyResponse = () => {
      if (!response.destroyed) response.destroy();
    };
    response.on("error", destroyResponse);
    readable.on("error", destroyResponse);
    if (isStandaloneSse) {
      request.socket?.setKeepAlive(true, sseKeepAliveMs);
      response.flushHeaders();
      let stallTimer: NodeJS.Timeout | undefined;
      const clearStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      };
      const onDrain = () => {
        clearStallTimer();
        if (!response.closed && !response.destroyed && !readable.destroyed) readable.resume();
      };
      response.once("close", () => {
        clearStallTimer();
        response.off("drain", onDrain);
        readable.destroy();
      });
      readable.on("data", (chunk: Buffer | Uint8Array) => {
        if (response.closed || response.destroyed || response.writableEnded) {
          readable.destroy();
          return;
        }
        let ok: boolean;
        try {
          ok = response.write(chunk, (error) => {
            if (error) destroyResponse();
          });
        } catch {
          destroyResponse();
          return;
        }
        if (!ok) {
          readable.pause();
          clearStallTimer();
          stallTimer = setTimeout(destroyResponse, sseKeepAliveMs).unref();
          response.once("drain", onDrain);
        }
      });
      readable.once("end", () => {
        clearStallTimer();
        response.off("drain", onDrain);
        if (!response.writableEnded && !response.destroyed) response.end();
      });
    } else {
      response.once("close", () => {
        readable.destroy();
      });
      readable.pipe(response);
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (response.destroyed) return;
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (bound === null || typeof bound === "string")
    throw new Error("Desktop MCP listener has no address");
  address = `http://127.0.0.1:${bound.port}`;
  const overrides = await desktopNativeMcpOverrides(options.native, options.environment, register);
  return {
    input: new DesktopMcpConfigTransform(register),
    environment: overrides.length
      ? { [DESKTOP_BROWSER_MCP_ARGUMENTS_ENV]: JSON.stringify(overrides) }
      : {},
    close() {
      closing ??= Promise.resolve().then(async () => {
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
        server.closeAllConnections();
        await Promise.all([...sessions].map((session) => session.close()));
        await closed;
      });
      return closing;
    },
  };
}

/** Preserves the native stdio contract while its genuine tool process is owned by Desktop. */
export async function runDesktopMcpClient(
  arguments_: string[],
  streams: { input: Readable; output: Writable } = {
    input: process.stdin,
    output: process.stdout,
  },
  options: { terminateTimeoutMs?: number } = {},
): Promise<number> {
  const [url, authorization] = arguments_;
  if (!url || !authorization) throw new Error("Desktop MCP connection is unavailable");
  const http = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: authorization } },
  });
  const input = Readable.from(
    (async function* () {
      for await (const frame of readLfFrames(streams.input, {
        maxFrameBytes: MAX_MCP_REQUEST_BYTES + 1,
      })) {
        const body = frame.at(-1) === 0x0d ? frame.subarray(0, -1) : frame;
        if (body.length > MAX_MCP_REQUEST_BYTES)
          throw new Error("Desktop MCP request exceeds its limit");
        yield Buffer.concat([body, Buffer.from("\n")]);
      }
    })(),
    // Deliver each bounded frame separately to the SDK's aggregate read buffer.
    { objectMode: true, highWaterMark: 1 },
  );
  const stdio = new StdioServerTransport(input, streams.output, {
    maxBufferSize: MAX_MCP_REQUEST_BYTES + 1,
  });
  const done = Promise.withResolvers<number>();
  const failed = () => done.resolve(1);
  input.on("error", failed);
  http.onmessage = (message) => {
    void stdio.send(message).catch(failed);
  };
  stdio.onmessage = (message) => {
    void http.send(message).catch(failed);
  };
  http.onclose = () => done.resolve(0);
  stdio.onclose = () => done.resolve(0);
  http.onerror = failed;
  stdio.onerror = failed;
  const inputClosed = () => done.resolve(0);
  const listenSignals = streams.input === process.stdin;
  if (listenSignals) {
    process.once("SIGINT", inputClosed);
    process.once("SIGTERM", inputClosed);
  }
  input.once("end", inputClosed);
  input.once("close", inputClosed);
  if (input.readableEnded || input.destroyed) inputClosed();
  try {
    await http.start();
    await stdio.start();
    return await done.promise;
  } finally {
    input.off("end", inputClosed);
    input.off("close", inputClosed);
    try {
      const terminateTimeoutMs = options.terminateTimeoutMs ?? TERMINATE_SESSION_TIMEOUT_MS;
      let terminateTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          http.terminateSession().catch(() => undefined),
          new Promise<void>((resolve) => {
            terminateTimer = setTimeout(resolve, terminateTimeoutMs).unref();
          }),
        ]);
      } finally {
        clearTimeout(terminateTimer);
      }
      try {
        await http.close();
      } catch {
        // Continue destroying local streams even if HTTP transport shutdown throws.
      }
      input.destroy();
      streams.input.destroy();
      await stdio.close();
    } finally {
      if (listenSignals) {
        process.off("SIGINT", inputClosed);
        process.off("SIGTERM", inputClosed);
      }
    }
  }
}

/** Keeps the tool's peer, parent and grandparent on genuine signed Desktop runtimes. */
export async function runDesktopMcpServer(arguments_: string[]): Promise<number> {
  const [command, ...args] = arguments_;
  if (!command) throw new Error("Desktop MCP executable is unavailable");
  const child = spawn(command, args, { stdio: "pipe", windowsHide: true });
  const lifecycle = new OfficialProcessLifecycle(child, {
    // Finish cleanup inside the MCP SDK's tool-host shutdown grace period.
    timeoutMs: 500,
    endInput: () => child.stdin.end(),
  });
  const done = Promise.withResolvers<number>();
  void lifecycle.closed.then(({ code }) => done.resolve(code ?? 1));
  const stop = () => {
    void lifecycle.stop().catch(done.reject);
  };
  const interrupt = () => {
    child.kill("SIGINT");
    stop();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", stop);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.on("error", stop);
  process.stdin.on("error", stop);
  process.stdout.on("error", stop);
  process.stderr.on("error", stop);
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  if (process.stdin.readableEnded || process.stdin.destroyed) stop();
  try {
    return await done.promise;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", stop);
    process.stdin.off("end", stop);
    process.stdin.off("close", stop);
    process.stdin.off("error", stop);
    process.stdout.off("error", stop);
    process.stderr.off("error", stop);
    process.stdin.unpipe(child.stdin);
    process.stdin.pause();
    child.stdin.destroy();
    // The output pipes drain buffered responses before the tool host exits.
  }
}
