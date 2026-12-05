import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  ClientSideConnection,
  RequestError,
  ndJsonStream,
  type AnyMessage,
  type Client,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
  sanitizeDiagnosticTail,
  type HarnessError,
  type HarnessErrorCode,
} from "@codexhost/harness-adapter";
import type { CommandInvocation } from "@codexhost/harness-discovery";
import { terminateProcessTree, waitForProcessExit } from "./process-termination.js";

export type AcpClientHandlers = Partial<
  Pick<Client, "requestPermission" | "extMethod" | "extNotification">
> & {
  createElicitation?: NonNullable<Client["unstable_createElicitation"]>;
};

export interface AcpConnectionOptions {
  timeoutMs?: number;
  stdoutFilter?: { onLine?: (line: string) => boolean | void };
  transformIncoming?: (message: AnyMessage) => AnyMessage | null;
  transformOutgoing?: (message: AnyMessage) => AnyMessage;
  clientHandlers?: AcpClientHandlers;
  /** Called in wire order. Handlers must finish processing each update before returning. */
  onSessionUpdate?: (notification: SessionNotification) => void | Promise<void>;
}

export type AcpStderrPolicy =
  | "discard"
  | { mode: "tail"; maxBytes?: number }
  | { mode: "lines"; onLine: (line: string) => void; keepTail?: boolean };

export interface AcpProcessOptions extends AcpConnectionOptions {
  invocation: CommandInvocation;
  cwd?: string;
  environment?: NodeJS.ProcessEnv;
  detached?: boolean;
  exitDrainMs?: number;
  stderr?: AcpStderrPolicy;
}

export interface AcpByteStreams {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

function failure(code: HarnessErrorCode, message: string, stderrTail?: string): HarnessError {
  return Object.assign(new Error(message), {
    code,
    retryable: false,
    ...(stderrTail ? { stderrTail } : {}),
  });
}

function lineDecoder(onLine: (line: string) => void) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const flush = () => {
    pending += decoder.end();
    if (pending) onLine(pending.replace(/\r$/u, ""));
  };
  return {
    write(bytes: Uint8Array) {
      const lines = (pending + decoder.write(Buffer.from(bytes))).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) onLine(line.replace(/\r$/u, ""));
    },
    flush,
  };
}

export class AcpProcess {
  readonly connection: ClientSideConnection;
  readonly #retirement = new AbortController();
  readonly #io = new AbortController();
  readonly #failure = Promise.withResolvers<never>();
  readonly failed = this.#failure.promise;
  readonly #cancelCallbacks = new Set<() => void>();
  #stderr = Buffer.alloc(0);
  #stderrStartsMidLine = false;
  #exitTimer: ReturnType<typeof setTimeout> | undefined;
  #exiting = false;
  #closing: Promise<void> | undefined;
  #closeProcess: ((graceMs: number) => Promise<void>) | undefined;

  static spawn(options: AcpProcessOptions): AcpProcess {
    const { invocation } = options;
    const detached = process.platform !== "win32" && (options.detached ?? true);
    const child = spawn(invocation.command, invocation.arguments, {
      cwd: options.cwd,
      env: options.environment,
      detached,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: "pipe",
    });
    const acp = new AcpProcess(
      {
        readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      },
      options,
    );
    acp.#attachChild(child, options, detached);
    return acp;
  }

  static fromStreams(streams: AcpByteStreams, options: AcpConnectionOptions = {}): AcpProcess {
    return new AcpProcess(streams, options);
  }

  readonly #streams: AcpByteStreams;
  readonly #timeoutMs: number;

  private constructor(streams: AcpByteStreams, options: AcpConnectionOptions) {
    this.#streams = streams;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    void this.failed.catch(() => undefined);
    const observe = options.stdoutFilter?.onLine;
    let decoder: ReturnType<typeof lineDecoder>;
    const input = observe
      ? streams.readable.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            start: (controller) => {
              const encoder = new TextEncoder();
              decoder = lineDecoder((line) => {
                if (!this.isClosedOrFaulted && observe(line) !== false)
                  controller.enqueue(encoder.encode(line + "\n"));
              });
            },
            transform: (bytes) => decoder.write(bytes),
            flush: () => decoder.flush(),
          }),
        )
      : streams.readable;
    const stream = ndJsonStream(streams.writable, input);
    const { requestPermission, createElicitation, extMethod, extNotification } =
      options.clientHandlers ?? {};
    this.connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async () => {},
        requestPermission: (request) =>
          this.#callback(requestPermission && (() => requestPermission(request)), {
            outcome: { outcome: "cancelled" },
          }),
        unstable_createElicitation: (request) =>
          this.#callback(createElicitation && (() => createElicitation(request)), {
            action: "cancel",
          }),
        extMethod: (method, params) =>
          this.#callback(
            () => {
              if (!extMethod) throw RequestError.methodNotFound(method);
              return extMethod(method, params);
            },
            { outcome: { outcome: "cancelled" } },
          ),
        extNotification: (method, params) =>
          this.#callback(extNotification && (() => extNotification(method, params)), undefined),
      }),
      {
        readable: stream.readable.pipeThrough(
          new TransformStream<AnyMessage, AnyMessage>({
            transform: async (raw, controller) => {
              if (this.isClosedOrFaulted) return;
              const message = options.transformIncoming ? options.transformIncoming(raw) : raw;
              if (message === null || this.isClosedOrFaulted) return;
              if (
                "method" in message &&
                message.method === "session/update" &&
                !("id" in message)
              ) {
                // SDK notification handlers may run after a later response has resolved.
                // Consume updates here, before making that response visible to the SDK.
                const params = message.params;
                if (
                  message.jsonrpc !== "2.0" ||
                  typeof params !== "object" ||
                  params === null ||
                  !("sessionId" in params) ||
                  typeof params.sessionId !== "string" ||
                  !("update" in params) ||
                  typeof params.update !== "object" ||
                  params.update === null ||
                  !("sessionUpdate" in params.update) ||
                  typeof params.update.sessionUpdate !== "string"
                ) {
                  this.#fault(failure("protocolError", "Invalid ACP session update envelope"));
                  return;
                }
                const delivery = options.onSessionUpdate?.(params as SessionNotification);
                if (delivery) await this.bounded(delivery, null);
                return;
              }
              controller.enqueue(message);
            },
          }),
          { signal: this.#io.signal },
        ),
        writable: new WritableStream<AnyMessage>({
          write: async (raw) => {
            if (this.#exiting || this.isClosedOrFaulted) return;
            const writer = stream.writable.getWriter();
            try {
              await writer.write(options.transformOutgoing ? options.transformOutgoing(raw) : raw);
            } finally {
              writer.releaseLock();
            }
          },
        }),
      },
    );
    this.connection.signal.addEventListener(
      "abort",
      () => {
        this.#fault(failure("processExited", "ACP connection closed", this.stderrTail));
      },
      { once: true },
    );
  }

  get isClosedOrFaulted(): boolean {
    return this.#retirement.signal.aborted;
  }

  get stderrTail(): string {
    // The beginning of a clipped line may contain the label needed to redact a secret.
    const firstNewline = this.#stderrStartsMidLine ? this.#stderr.indexOf(10) : -1;
    if (this.#stderrStartsMidLine && firstNewline === -1) return "";
    return sanitizeDiagnosticTail(this.#stderr.toString("utf8", firstNewline + 1));
  }

  async bounded<T>(
    work: Promise<T>,
    timeoutMs: number | null = this.#timeoutMs,
    closeOnTimeout = true,
  ): Promise<T> {
    const signal = this.#retirement.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      if (timeoutMs !== null) {
        timer = setTimeout(() => {
          const error = failure(
            "unavailable",
            `ACP request timed out after ${timeoutMs}ms`,
            this.stderrTail,
          );
          reject(error);
          if (closeOnTimeout) this.#fault(error);
        }, timeoutMs);
      }
    });
    try {
      return await Promise.race([interrupted, work]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  close(graceMs = 500): Promise<void> {
    if (this.#closing) return this.#closing;
    const closing = Promise.withResolvers<void>();
    this.#closing = closing.promise;
    this.#retire(failure("invalidState", "ACP connection closed"));
    this.#closeResources(graceMs).then(closing.resolve, closing.reject);
    return this.#closing;
  }

  async #closeResources(graceMs: number): Promise<void> {
    try {
      if (this.#closeProcess) await this.#closeProcess(graceMs);
      else {
        this.#io.abort();
        if (!this.#streams.writable.locked)
          await this.#streams.writable.close().catch(() => undefined);
      }
    } finally {
      this.#io.abort();
    }
  }

  #fault(error: HarnessError): void {
    if (this.isClosedOrFaulted) return;
    this.#retire(error);
    void this.close().catch(() => undefined);
  }

  #retire(error: HarnessError): void {
    if (this.isClosedOrFaulted) return;
    clearTimeout(this.#exitTimer);
    this.#retirement.abort(error);
    this.#failure.reject(error);
    this.#cancelPendingCallbacks();
  }

  #cancelPendingCallbacks(): void {
    for (const cancel of this.#cancelCallbacks) cancel();
    this.#cancelCallbacks.clear();
  }

  async #callback<T>(invoke: (() => T | Promise<T>) | undefined, cancelled: T): Promise<T> {
    if (this.#exiting || this.isClosedOrFaulted || !invoke) return cancelled;
    const deferred = Promise.withResolvers<T>();
    const cancel = () => deferred.resolve(cancelled);
    this.#cancelCallbacks.add(cancel);
    try {
      return await Promise.race([
        deferred.promise,
        Promise.resolve().then(() =>
          this.#exiting || this.isClosedOrFaulted ? cancelled : invoke(),
        ),
      ]);
    } finally {
      this.#cancelCallbacks.delete(cancel);
    }
  }

  #attachChild(
    child: ChildProcessWithoutNullStreams,
    options: AcpProcessOptions,
    detached: boolean,
  ): void {
    const closed = new Promise<void>((resolve) => child.once("close", resolve));
    const exited = new Promise<void>((resolve) => child.once("exit", resolve));
    this.#closeProcess = async (graceMs) => {
      child.stdin.end();
      let detail: string | undefined;
      try {
        if (
          child.pid &&
          child.exitCode === null &&
          child.signalCode === null &&
          !(await waitForProcessExit(closed, graceMs))
        ) {
          detail = await terminateProcessTree(child, exited, { detached });
        }
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
      const pipesClosed = await waitForProcessExit(closed, 3_000);
      if (detail || !pipesClosed)
        throw failure("unavailable", detail ?? "ACP process pipes did not close", this.stderrTail);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      this.#exiting = true;
      if (this.isClosedOrFaulted) return;
      this.#cancelPendingCallbacks();
      const fault = () =>
        this.#fault(
          failure(
            "processExited",
            `ACP process exited (${code ?? signal ?? "unknown"})`,
            this.stderrTail,
          ),
        );
      const drainMs = options.exitDrainMs ?? 0;
      if (drainMs > 0) this.#exitTimer = setTimeout(fault, drainMs);
      else fault();
    };
    child.once("exit", onExit);
    child.on("error", () => this.#fault(failure("processExited", "ACP process could not start")));
    child.stdin.on("error", () => {
      if (!this.#exiting)
        this.#fault(failure("processExited", "ACP stdin closed", this.stderrTail));
    });
    const stderr = options.stderr ?? "discard";
    if (stderr === "discard") {
      child.stderr.resume();
      return;
    }
    const maxBytes =
      stderr.mode === "tail" ? (stderr.maxBytes ?? 4_096) : stderr.keepTail ? 4_096 : 0;
    const lines =
      stderr.mode === "lines"
        ? lineDecoder((line) => {
            if (!this.isClosedOrFaulted) stderr.onLine(line);
          })
        : undefined;
    child.stderr.on("data", (bytes: Buffer) => {
      try {
        if (maxBytes > 0) {
          const tail = Buffer.concat([this.#stderr, bytes]);
          const start = Math.max(0, tail.length - maxBytes);
          if (start > 0) this.#stderrStartsMidLine = tail[start - 1] !== 10;
          this.#stderr = Buffer.from(tail.subarray(start));
        }
        lines?.write(bytes);
      } catch {
        this.#fault(failure("internalError", "ACP stderr handler failed"));
      }
    });
    child.stderr.on("end", () => {
      try {
        lines?.flush();
      } catch {
        this.#fault(failure("internalError", "ACP stderr handler failed"));
      }
    });
  }
}
