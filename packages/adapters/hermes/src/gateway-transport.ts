import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access } from "node:fs/promises";
import { createInterface } from "node:readline";
import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import { terminateWindowsProcessTree } from "@codexhost/harness-discovery";
import { inventoryPythonCandidates, venvPythonFromShim } from "./hermes-inventory.js";
import { prepareGatewayDelegation } from "./gateway-delegation.js";
import { withTimeout, HermesTransportError } from "./hermes-transport.js";
import {
  hermesPythonCommand,
  legacyHermesPythonCommand,
  nativeHermesPythonCommand,
  type HermesPythonRuntime,
} from "./hermes-runtime.js";

export type GatewayRecord = Record<string, unknown>;
export interface GatewaySessionCreateSupport {
  readonly sources: ReadonlySet<string>;
  readonly parameters: ReadonlySet<string>;
  readonly capabilities: ReadonlySet<string>;
}
const EMPTY_SESSION_CREATE_SUPPORT: GatewaySessionCreateSupport = {
  sources: new Set(),
  parameters: new Set(),
  capabilities: new Set(),
};
function stringSet(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((entry): entry is string => typeof entry === "string" && !!entry));
}
function parseSessionCreateSupport(description: GatewayRecord): GatewaySessionCreateSupport {
  const sessionCreate = gatewayRecord(description.session_create);
  return {
    sources: stringSet(sessionCreate.sources),
    parameters: stringSet(sessionCreate.parameters),
    capabilities: stringSet(description.capabilities),
  };
}
export function gatewayRecord(value: unknown): GatewayRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as GatewayRecord)
    : {};
}
export function gatewayString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Compatibility is determined by native capabilities and RPC results, not version numbers.
//
// Attach to the resident gateway instead of launching the standalone tui_gateway.entry stdio
// server. That server must own HERMES_HOME exclusively (its gateway.lock reservation refuses to
// start beside a running gateway — upstream fix 9595c3f345), so it can never coexist with the
// messaging gateway. This bridge is a thin pipe: stdin JSON-RPC lines are forwarded to the
// gateway's canonical WebSocket (official client path: ensure runtime -> control-socket ticket
// -> WS), and frames flow back to stdout. Same tui_gateway.server.dispatch, same wire protocol,
// and every attached client (Ink TUI, Desktop, this bridge) coexists with the resident gateway.
export const GATEWAY_LAUNCH = `import asyncio
import sys


async def _bridge():
    from hermes_constants import get_hermes_home
    from hermes_cli.gateway_client import _session_ticket, gateway_ws_target
    from hermes_cli.gateway_runtime import (
        attachable,
        ensure_gateway_runtime,
        gateway_profile_home,
    )
    from gateway.session_contract import CANONICAL_GATEWAY_PROTOCOL
    from websockets.asyncio.client import connect

    home = gateway_profile_home(get_hermes_home())
    result = await asyncio.to_thread(ensure_gateway_runtime, home, idle_exit=True)
    if not attachable(result):
        detail = f" ({result.detail})" if result.detail else ""
        raise SystemExit(
            f"[bridge-exit] gateway not attachable: {result.state} "
            f"{result.reason_code or 'not ready'}{detail}"
        )
    endpoint = result.endpoint
    ticket = await asyncio.to_thread(_session_ticket, home, endpoint)
    url, protocols = gateway_ws_target(endpoint, ticket)

    # The gateway is local (loopback), and Hermes's own client disables WebSocket
    # pings there: a busy event loop can starve pongs, so the 20s default would
    # kill a healthy bridge mid-turn. A dead gateway still closes the socket.
    async with connect(
        url,
        subprotocols=protocols,
        open_timeout=10,
        max_size=8 * 1024 * 1024,
        proxy=None,
        ping_interval=None,
        ping_timeout=None,
    ) as ws:
        if protocols and ws.subprotocol != CANONICAL_GATEWAY_PROTOCOL:
            raise SystemExit("[bridge-exit] gateway protocol mismatch; update/restart required")

        loop = asyncio.get_running_loop()
        # A full prompt rides on ONE JSON-RPC line, and StreamReader's default
        # 64 KiB line limit aborts the bridge on large pastes (LimitOverrunError),
        # so the cap matches the WebSocket side's 8 MiB frame ceiling. On Windows
        # the Proactor loop cannot connect_read_pipe() a stdio file object
        # (bpo-26832), so stdin is read in a worker thread there instead.
        LINE_LIMIT = 8 * 1024 * 1024

        if sys.platform == "win32":
            import queue
            import threading

            async def read_stdin():
                requests = queue.Queue(maxsize=1)
                stopped = threading.Event()

                def deliver(future, raw):
                    if not future.done():
                        if isinstance(raw, Exception):
                            future.set_exception(raw)
                        else:
                            future.set_result(raw)

                def read():
                    stream = None
                    try:
                        while not stopped.is_set():
                            future = requests.get()
                            if future is None or stopped.is_set():
                                return
                            try:
                                # A separate buffer avoids holding sys.stdin's
                                # lock during interpreter shutdown.
                                if stream is None:
                                    stream = open(sys.stdin.fileno(), "rb", closefd=False)
                                raw = stream.readline(LINE_LIMIT + 1)
                            except Exception as exc:
                                raw = exc
                            try:
                                loop.call_soon_threadsafe(deliver, future, raw)
                            except RuntimeError:
                                return  # The event loop already closed.
                            if isinstance(raw, Exception) or not raw:
                                return
                    finally:
                        if stream is not None:
                            stream.close()

                # A blocked pipe read cannot be cancelled. One daemon worker,
                # outside the default executor, must not delay bridge exit.
                threading.Thread(target=read, daemon=True).start()
                try:
                    while True:
                        future = loop.create_future()
                        requests.put_nowait(future)
                        raw = await future
                        if not raw:
                            break
                        # StreamReader's content ceiling excludes the newline.
                        if len(raw) > LINE_LIMIT and not raw.endswith(b"\\n"):
                            raise ValueError("stdin line exceeds the 8 MiB bridge limit")
                        yield raw
                finally:
                    stopped.set()
                    try:
                        requests.put_nowait(None)
                    except queue.Full:
                        pass  # The worker will observe stopped on that request.
        else:
            reader = asyncio.StreamReader(limit=LINE_LIMIT)
            await loop.connect_read_pipe(
                lambda: asyncio.StreamReaderProtocol(reader), sys.stdin
            )

            async def read_stdin():
                async for raw in reader:
                    yield raw

        async def pump_in():
            async for raw in read_stdin():
                line = raw.decode("utf-8", "replace").strip()
                if line:
                    await ws.send(line)

        async def pump_out():
            async for raw in ws:
                if isinstance(raw, bytes):
                    raw = raw.decode("utf-8", "replace")
                sys.stdout.write(raw + "\\n")
                sys.stdout.flush()

        pump_out_task = asyncio.create_task(pump_out())
        pump_in_task = asyncio.create_task(pump_in())
        # stdin EOF (host closed us) or socket close (gateway went away): end both.
        done, _pending = await asyncio.wait(
            {pump_in_task, pump_out_task}, return_when=asyncio.FIRST_COMPLETED
        )
        for task in (pump_in_task, pump_out_task):
            task.cancel()
        for task in done:
            if task.cancelled():
                continue
            exc = task.exception()
            if exc is not None:
                raise exc


# No __main__ guard: the native launcher spawns this through exec(script, {})
# whose fresh globals lack __name__; top-level code runs in both the legacy
# (-c) and native (exec) spawn forms.
try:
    asyncio.run(_bridge())
except SystemExit:
    raise
except Exception as exc:
    raise SystemExit(f"[bridge-exit] bridge failed: {type(exc).__name__}: {exc}")
`;

export class HermesGatewayTransport {
  onEvent: (event: GatewayRecord) => void = () => undefined;
  onRequest: (id: string, method: string, params: GatewayRecord) => void = (id) =>
    this.rejectRequest(id);
  onFault: (error: Error) => void = () => undefined;
  #child: ChildProcessWithoutNullStreams | null = null;
  #nextId = 0;
  #pending = new Map<string, { resolve(value: GatewayRecord): void; reject(error: Error): void }>();
  #closed = false;
  #startRequested = false;
  #closePromise: Promise<void> | null = null;
  #processClosed: Promise<void> = Promise.resolve();
  #sessionErrors = new Map<string, Error>();
  #sessionReady = new Map<string, GatewayRecord>();
  #sessionWaiters = new Map<
    string,
    { resolve(value: GatewayRecord): void; reject(error: Error): void }
  >();
  #stderr = "";
  #delegation: Awaited<ReturnType<typeof prepareGatewayDelegation>> | undefined;
  #sessionCreateSupport: GatewaySessionCreateSupport = EMPTY_SESSION_CREATE_SUPPORT;
  constructor(
    readonly runtime: HermesPythonRuntime,
    readonly cwd: string,
    readonly environment: NodeJS.ProcessEnv,
    readonly timeoutMs = 30_000,
  ) {}
  /** Model-facing delegation guidance for this Thread, or null without delegation. */
  get delegationGuidance(): string | null {
    return this.#delegation?.guidance ?? null;
  }
  /** Canonical session.create fields/sources advertised by runtime.describe, if supported. */
  get sessionCreateSupport(): GatewaySessionCreateSupport {
    return this.#sessionCreateSupport;
  }
  /** Whether start() already ran (a warm transport skips prepare/start on reuse). */
  get started(): boolean {
    return this.#startRequested;
  }
  /** Whether the bridge child is gone; a closed transport cannot be reused. */
  get closed(): boolean {
    return this.#closed;
  }

  static async probe(
    executable: string,
    cwd: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<HermesPythonRuntime | null> {
    const override = environment.CODEXHOST_HERMES_GATEWAY_PYTHON;
    if (override) {
      const transport = new HermesGatewayTransport(override, cwd, environment, 20_000);
      try {
        await transport.start();
        return override;
      } finally {
        await transport.close();
      }
    }
    const command = await nativeHermesPythonCommand(executable, GATEWAY_LAUNCH, {
      ...process.env,
      ...environment,
    });
    if (command) {
      const runtime = { launcher: executable };
      const transport = new HermesGatewayTransport(runtime, cwd, environment, 20_000);
      try {
        await transport.start();
        return runtime;
      } finally {
        await transport.close();
      }
    }
    const shim = await venvPythonFromShim(executable);
    const candidates = [
      ...new Set(
        [shim, ...inventoryPythonCandidates(executable)].filter(
          (candidate): candidate is string => !!candidate,
        ),
      ),
    ];
    for (const candidate of candidates) {
      try {
        await access(candidate);
      } catch {
        continue;
      }
      const transport = new HermesGatewayTransport(candidate, cwd, environment, 20_000);
      try {
        await transport.start();
        return candidate;
      } catch {
        /* Try the next legacy interpreter candidate for the selected installation. */
      } finally {
        await transport.close();
      }
    }
    return null;
  }

  async prepareSession(): Promise<void> {
    if (this.#startRequested || this.#closed)
      throw new Error("Hermes gateway Session cannot be prepared after start");
    const prepared = await prepareGatewayDelegation(this.environment);
    if (this.#closed) {
      await prepared.dispose();
      throw new Error("Hermes gateway closed during Session preparation");
    }
    this.#delegation = prepared;
  }
  async start(): Promise<void> {
    if (this.#startRequested || this.#closed)
      throw new Error("Hermes gateway cannot be started twice");
    this.#startRequested = true;
    const environment = this.#delegation?.environment ?? this.environment;
    const script = (this.#delegation?.bootstrap ?? "") + GATEWAY_LAUNCH;
    const command =
      typeof this.runtime === "string"
        ? legacyHermesPythonCommand(this.runtime, script)
        : await hermesPythonCommand(
            this.runtime,
            script,
            { ...process.env, ...environment },
            this.timeoutMs,
          );
    if (this.#closed) throw new Error("Hermes gateway closed during runtime resolution");
    const child = spawn(command.command, command.arguments, {
      cwd: this.cwd,
      env: {
        ...process.env,
        ...(this.#delegation?.environment ?? this.environment),
        HERMES_TUI_TOOL_PROGRESS: "all",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    this.#child = child;
    this.#processClosed = new Promise((resolve) => child.once("close", () => resolve()));
    child.stderr.on("data", (data: Buffer) => {
      this.#stderr = sanitizeDiagnosticTail(this.#stderr + data.toString());
    });
    child.stdin.on("error", (error) => this.#fault(error));
    child.once("error", (error) => this.#fault(error));
    child.once("exit", () => {
      if (!this.#closed) this.#fault(new Error(`Hermes gateway exited: ${this.#stderr}`));
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        this.#frame(gatewayRecord(JSON.parse(line)));
      } catch (error) {
        this.#fault(error instanceof Error ? error : new Error(String(error)));
      }
    });
    const capabilities = await this.request("gateway.capabilities", {});
    if (capabilities.per_session_exclusive_submit !== true)
      throw new Error("Hermes gateway does not enforce exclusive turns");
    // Older gateways may omit runtime.describe; probe nonfatally so create can
    // negotiate native surface/client fields when advertised and fall back cleanly.
    const description = await this.request(
      "runtime.describe",
      {},
      Math.min(this.timeoutMs, 5_000),
      false,
    ).catch(() => null);
    if (description && !this.#closed)
      this.#sessionCreateSupport = parseSessionCreateSupport(description);
  }

  async waitForSession(sessionId: string): Promise<GatewayRecord> {
    const error = this.#sessionErrors.get(sessionId);
    if (error) throw error;
    const ready = this.#sessionReady.get(sessionId);
    if (ready) return ready;
    const result = new Promise<GatewayRecord>((resolve, reject) =>
      this.#sessionWaiters.set(sessionId, { resolve, reject }),
    );
    try {
      return await withTimeout(result, this.timeoutMs, "Hermes gateway agent initialization");
    } finally {
      this.#sessionWaiters.delete(sessionId);
    }
  }

  async request(
    method: string,
    params: GatewayRecord,
    timeoutMs = this.timeoutMs,
    fatalOnTimeout = true,
  ): Promise<GatewayRecord> {
    if (this.#closed || !this.#child) throw new Error("Hermes gateway is closed");
    const id = `codexhost-${++this.#nextId}`;
    const response = new Promise<GatewayRecord>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
    try {
      return await withTimeout(response, timeoutMs, `Hermes ${method}`);
    } catch (error) {
      if (fatalOnTimeout && error instanceof HermesTransportError) this.#fault(error);
      throw error;
    } finally {
      this.#pending.delete(id);
    }
  }
  respond(id: string, result: GatewayRecord): void {
    this.#send({ jsonrpc: "2.0", id, result });
  }
  rejectRequest(id: string): void {
    this.#send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Unsupported Host interaction" },
    });
  }
  #send(frame: GatewayRecord): void {
    if (!this.#child?.stdin.writable) throw new Error("Hermes gateway input is closed");
    this.#child.stdin.write(JSON.stringify(frame) + "\n");
  }
  #frame(frame: GatewayRecord): void {
    if (frame.method === "event") {
      const event = gatewayRecord(frame.params);
      const sessionId = gatewayString(event.session_id);
      const payload = gatewayRecord(event.payload);
      if (event.type === "session.info" && payload.lazy !== true) {
        this.#sessionReady.set(sessionId, payload);
        this.#sessionWaiters.get(sessionId)?.resolve(payload);
      } else if (event.type === "error") {
        const error = new Error(gatewayString(payload.message));
        this.#sessionErrors.set(sessionId, error);
        this.#sessionWaiters.get(sessionId)?.reject(error);
      }
      this.onEvent(event);
      return;
    }
    if (typeof frame.method === "string" && typeof frame.id === "string") {
      this.onRequest(frame.id, frame.method, gatewayRecord(frame.params));
      return;
    }
    const id = gatewayString(frame.id);
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (frame.error)
      pending.reject(
        new Error(
          gatewayString(gatewayRecord(frame.error).message) || "Hermes gateway request failed",
        ),
      );
    else pending.resolve(gatewayRecord(frame.result));
  }
  #fault(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    for (const waiter of this.#sessionWaiters.values()) waiter.reject(error);
    this.#sessionWaiters.clear();
    this.#pending.clear();
    if (!this.#closed) {
      this.onFault(error);
      void this.close();
    }
  }
  async #signal(signal: NodeJS.Signals): Promise<void> {
    const child = this.#child;
    const pid = child?.pid;
    if (!pid) return;
    if (process.platform === "win32") {
      await terminateWindowsProcessTree(pid, {
        exited: this.#processClosed,
        hasExited: () => child.exitCode !== null || child.signalCode !== null,
      });
      return;
    }
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (gatewayRecord(error).code !== "ESRCH") throw error;
    }
  }
  close(): Promise<void> {
    return (this.#closePromise ??= this.#close().finally(() => this.#delegation?.dispose()));
  }
  async #close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#fault(new Error("Hermes gateway closed"));
    const child = this.#child;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      await this.#signal("SIGKILL");
      return;
    }
    const exit = this.#processClosed;
    child.stdin.end();
    try {
      await withTimeout(exit, 2000, "Hermes gateway close");
    } catch {
      await this.#signal("SIGTERM");
      try {
        await withTimeout(exit, 2000, "Hermes gateway exit");
      } catch {
        await this.#signal("SIGKILL");
        await withTimeout(exit, 2000, "Hermes gateway killed").catch(() => undefined);
      }
    }
  }
}
