import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  type AnyMessage,
  type Client,
  type InitializeResponse,
  type Stream,
} from "@agentclientprotocol/sdk";
import {
  parseHostUsage,
  sanitizeDiagnosticTail,
  type HostUsage,
  type LiveHarnessCommand,
} from "@codexhost/harness-adapter";
import type { Invocation } from "./installation.js";
import { HARNESS_ID, MiniMaxError, nativeId, record } from "./native.js";

export class AcpRequestTimeoutError extends MiniMaxError {
  constructor(stderrTail?: string) {
    super("unavailable", "MiniMax Code ACP request timed out", stderrTail);
  }
}

const MAX_FRAME = 8 * 1024 * 1024;
// Raw stderr is kept unredacted so a credential split across chunks still matches; sanitation runs
// on the accumulated text and caps the exposed tail. Drop whole leading lines when trimming so a
// credential key is never cut from its value.
const STDERR_BUFFER_MAX = 32 * 1024;

function trimStderr(value: string): string {
  if (value.length <= STDERR_BUFFER_MAX) return value;
  const start = value.indexOf("\n", value.length - STDERR_BUFFER_MAX);
  return start === -1 ? value.slice(-STDERR_BUFFER_MAX) : value.slice(start + 1);
}

type MiniMaxCommand = LiveHarnessCommand & { input?: { hint: string } };

export type MiniMaxSessionObservation =
  | { type: "commands.update"; commands: MiniMaxCommand[] }
  | { type: "usage.update"; usage: HostUsage };

export function projectMiniMaxSessionObservation(
  update: Record<string, unknown>,
): MiniMaxSessionObservation | undefined {
  if (update.sessionUpdate === "available_commands_update") {
    if (!Array.isArray(update.availableCommands)) return;
    const commands = update.availableCommands.flatMap((raw): MiniMaxCommand[] => {
      const command = record(raw);
      if (!nativeId(command?.name)) return [];
      const hint = record(command.input)?.hint;
      return [
        {
          name: command.name,
          ...(typeof command.description === "string" ? { description: command.description } : {}),
          ...(typeof hint === "string" ? { input: { hint } } : {}),
        },
      ];
    });
    return { type: "commands.update", commands };
  }
  if (update.sessionUpdate === "usage_update") {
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
    const amount = cost?.amount;
    if (
      cost?.currency === "USD" &&
      typeof amount === "number" &&
      Number.isFinite(amount) &&
      amount >= 0
    )
      usage.totalCostUsd = amount;
    if (Object.keys(usage).length) return { type: "usage.update", usage: parseHostUsage(usage) };
  }
}

// The SDK's default decoder logs malformed frames verbatim and accepts truncated EOF frames.
function acpStream(
  child: ChildProcessWithoutNullStreams,
  fault: (error: MiniMaxError) => void,
): Stream {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const stdin = (Writable.toWeb(child.stdin) as WritableStream<Uint8Array>).getWriter();
  const chunks = (async function* () {
    let pending = Buffer.alloc(0);
    for await (const bytes of child.stdout as AsyncIterable<Buffer>) {
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(10, start);
        const part = bytes.subarray(start, end === -1 ? bytes.length : end);
        if (pending.length + part.length > MAX_FRAME) throw new Error("oversize frame");
        if (end === -1) {
          pending = Buffer.concat([pending, part]);
          break;
        }
        const frame = pending.length ? Buffer.concat([pending, part]) : part;
        pending = Buffer.alloc(0);
        start = end + 1;
        const line = decoder.decode(frame).trim();
        if (!line) continue;
        const message = record(JSON.parse(line));
        if (
          message?.jsonrpc !== "2.0" ||
          ("result" in message || "error" in message
            ? !("id" in message)
            : typeof message.method !== "string")
        ) {
          throw new Error("invalid ACP message");
        }
        yield message as AnyMessage;
      }
    }
    if (pending.length) throw new Error("incomplete ACP frame");
  })();
  return {
    readable: new ReadableStream({
      async pull(controller) {
        try {
          const next = await chunks.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch {
          const error = new MiniMaxError("protocolError", "Invalid MiniMax Code ACP stdout frame");
          fault(error);
          controller.error(error);
        }
      },
      async cancel() {
        child.stdout.destroy();
        await chunks.return(undefined);
      },
    }),
    writable: new WritableStream({
      write(message) {
        return stdin.write(encoder.encode(`${JSON.stringify(message)}\n`));
      },
    }),
  };
}

export class AcpTransport {
  readonly connection: ClientSideConnection;
  readonly #child;
  readonly #exit: Promise<void>;
  readonly #pending = new Set<(error: MiniMaxError) => void>();
  #closing?: Promise<void>;
  #failure?: MiniMaxError;
  #stderr = "";
  readonly #reportFault;

  constructor(
    invocation: Invocation,
    cwd: string,
    env: NodeJS.ProcessEnv,
    handler: Client,
    onFault: (error: MiniMaxError) => void,
  ) {
    const child = spawn(invocation.executable, [...invocation.args, "acp"], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;
    this.#reportFault = (error: MiniMaxError) => {
      if (this.#failure) return;
      this.#failure = error;
      const tail = this.stderrTail;
      if (tail) error.stderrTail = tail;
      for (const reject of this.#pending) reject(error);
      if (!this.#closing) onFault(error);
    };
    const exited = () =>
      this.#reportFault(new MiniMaxError("processExited", "MiniMax Code ACP process exited"));
    this.#exit = new Promise((resolve) => {
      child.once("exit", resolve);
      child.on("error", () => {
        resolve();
        this.#reportFault(new MiniMaxError("unavailable", "Could not start MiniMax Code ACP"));
      });
    });
    child.once("close", exited);
    child.stdin.on("error", exited);
    // Keep the last stderr segment for fault diagnostics only; the raw buffer is redacted and
    // length-capped on read by sanitizeDiagnosticTail. A streaming decoder keeps multi-byte
    // characters intact when a chunk boundary splits them.
    const stderrDecoder = new StringDecoder("utf8");
    const recordStderr = (text: string) => {
      if (!text) return;
      this.#stderr = trimStderr(`${this.#stderr}${text}`);
      if (this.#failure) this.#failure.stderrTail = this.stderrTail;
    };
    child.stderr.on("data", (chunk: Buffer | string) => {
      recordStderr(typeof chunk === "string" ? chunk : stderrDecoder.write(chunk));
    });
    child.once("close", () => recordStderr(stderrDecoder.end()));
    this.connection = new ClientSideConnection(() => handler, acpStream(child, this.#reportFault));
    void this.connection.closed.then(exited, exited);
  }

  get failure(): MiniMaxError | undefined {
    return this.#failure;
  }

  get stderrTail(): string {
    return sanitizeDiagnosticTail(this.#stderr);
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  fault(error: MiniMaxError): void {
    this.#reportFault(error);
  }

  async rpc<T>(promise: Promise<T>, timeoutMs?: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectPending!: (error: MiniMaxError) => void;
    const lost = new Promise<never>((_, reject) => {
      rejectPending = reject;
      if (this.#failure) reject(this.#failure);
      else this.#pending.add(reject);
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => reject(new AcpRequestTimeoutError(this.stderrTail || undefined)),
          timeoutMs,
        );
      }
    });
    try {
      return await Promise.race([promise, lost]);
    } finally {
      clearTimeout(timer);
      this.#pending.delete(rejectPending);
    }
  }

  async initialize(expectedVersion: string): Promise<InitializeResponse> {
    const result = await this.rpc(
      this.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          elicitation: { form: {} },
          _meta: { "minimax-code/extensions": true },
        },
        clientInfo: { name: "codexhost", version: "1" },
      }),
      10_000,
    );
    if (result?.agentInfo?.name !== HARNESS_ID || result.agentInfo.version !== expectedVersion) {
      throw new MiniMaxError("protocolError", "MiniMax Code ACP identity does not match the CLI");
    }
    if (result.protocolVersion !== PROTOCOL_VERSION) {
      throw new MiniMaxError(
        "unsupported",
        "MiniMax Code ACP version is outside the supported range",
      );
    }
    return result;
  }

  close(sessionId?: string): Promise<void> {
    this.#closing ??= this.#close(sessionId);
    return this.#closing;
  }

  async #close(sessionId?: string): Promise<void> {
    if (sessionId && !this.#failure) {
      await this.rpc(this.connection.closeSession({ sessionId }), 1_000).catch(() => {});
    }
    const child = this.#child;
    const pid = child.pid;
    if (pid && process.platform === "win32") {
      // taskkill needs the root alive to enumerate its descendants.
      if (child.exitCode === null && child.signalCode === null) {
        const windows = process.env.SystemRoot ?? "C:\\Windows";
        await new Promise<void>((resolve) =>
          execFile(
            `${windows}\\System32\\taskkill.exe`,
            ["/PID", String(pid), "/T", "/F"],
            { windowsHide: true, timeout: 5_000 },
            () => resolve(),
          ),
        );
        if (!(await this.#waitForExit(750))) child.kill();
      }
      child.stdin.end();
    } else {
      child.stdin.end();
      await this.#waitForExit(750);
      if (pid && this.#signalGroup(pid, "SIGTERM")) {
        await delay(750);
        this.#signalGroup(pid, "SIGKILL");
      }
    }
    await this.#waitForExit(750);
    child.stdout.destroy();
    child.stderr.destroy();
  }

  #signalGroup(pid: number, signal: NodeJS.Signals): boolean {
    try {
      return process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  }

  #waitForExit(ms: number): Promise<boolean> {
    const timer = new AbortController();
    return Promise.race([
      this.#exit.then(() => true),
      delay(ms, false, { signal: timer.signal }),
    ]).finally(() => timer.abort());
  }
}
