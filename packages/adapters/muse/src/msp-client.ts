import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import readline from "node:readline";

import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";

export interface MspClientInfo {
  name: string;
  title?: string;
  version: string;
}

export interface MspInitializeResult {
  experimentalApi: boolean;
  grantedCapabilities: string[];
  museHome: string;
  platformFamily: string;
  platformOs: string;
  schema: { version: number; fingerprint: string };
  serverInfo: { name: string; version: string };
  sessionDurability?: "durable" | "ephemeral";
}

export interface MspErrorPayload {
  code: number;
  message: string;
  data?: {
    kind?: string;
    detail?: string;
    [key: string]: unknown;
  };
}

export class MspRpcError extends Error {
  readonly code: number;
  readonly kind: string | undefined;
  readonly data: Record<string, unknown> | undefined;

  constructor(payload: MspErrorPayload) {
    super(payload.message);
    this.name = "MspRpcError";
    this.code = payload.code;
    this.kind = typeof payload.data?.kind === "string" ? payload.data.kind : undefined;
    this.data = payload.data;
  }
}

export interface MspClientOptions {
  executable: string;
  args: string[];
  cwd?: string;
  environment?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  onNotification?: (method: string, params: unknown) => void;
  onNotificationError?: (error: unknown, method: string) => void;
  onServerRequest?: (
    method: string,
    params: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onExit?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_STDERR_CHARS = 4_096;

export function generateUuidV7(): string {
  const timestamp = BigInt(Date.now());
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[0] = Number((timestamp >> 40n) & 0xffn);
  bytes[1] = Number((timestamp >> 32n) & 0xffn);
  bytes[2] = Number((timestamp >> 24n) & 0xffn);
  bytes[3] = Number((timestamp >> 16n) & 0xffn);
  bytes[4] = Number((timestamp >> 8n) & 0xffn);
  bytes[5] = Number(timestamp & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class MspClient {
  #child: ChildProcessWithoutNullStreams | null = null;
  #rl: readline.Interface | null = null;
  #nextId = 1;
  #pending = new Map<number, PendingRequest>();
  #stderrBuffer = "";
  #closed = false;
  #exited = false;
  readonly #options: MspClientOptions;
  readonly #requestTimeoutMs: number;

  constructor(options: MspClientOptions) {
    this.#options = options;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get stderrTail(): string {
    return sanitizeDiagnosticTail(this.#stderrBuffer) ?? "";
  }

  get isClosed(): boolean {
    return this.#closed || this.#exited;
  }

  async start(): Promise<void> {
    if (this.#child) return;
    if (this.#closed) {
      throw new Error("MSP client is already closed");
    }
    const invocation = commandInvocation(
      this.#options.executable,
      this.#options.args,
      this.#options.environment ?? process.env,
    );
    const child = spawn(invocation.command, invocation.arguments, {
      cwd: this.#options.cwd,
      env: this.#options.environment ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    this.#child = child;

    child.stdin.on("error", (error) => {
      this.#rejectAllPending(error);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderrBuffer = (this.#stderrBuffer + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#rl = rl;
    rl.on("line", (line) => this.#handleLine(line));

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onError = (error: Error) => {
        if (!settled) {
          settled = true;
          this.#exited = true;
          reject(error);
        }
      };
      const onSpawn = () => {
        if (!settled) {
          settled = true;
          child.off("error", onError);
          resolve();
        }
      };
      child.once("error", onError);
      child.once("spawn", onSpawn);
    });

    child.once("error", (error) => {
      this.#rejectAllPending(error);
    });
    child.once("exit", (code, signal) => {
      this.#exited = true;
      const err = new Error(
        `muse serve exited (${code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`})`,
      );
      this.#rejectAllPending(err);
      if (!this.#closed) {
        this.#options.onExit?.({ code, signal, stderrTail: this.stderrTail });
      }
    });
  }

  async initialize(clientInfo: MspClientInfo): Promise<MspInitializeResult> {
    const result = await this.request<MspInitializeResult>("initialize", { clientInfo });
    this.notify("initialized");
    return result;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.isClosed || !this.#child || !this.#child.stdin.writable) {
      return Promise.reject(new Error(`Cannot send MSP request '${method}': transport is closed`));
    }
    const id = this.#nextId++;
    const effectiveTimeout = timeoutMs ?? this.#requestTimeoutMs;
    const message =
      params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new Error(`MSP request '${method}' timed out after ${effectiveTimeout}ms`));
            }, effectiveTimeout)
          : null;
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.#child!.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          const entry = this.#pending.get(id);
          if (entry) {
            if (entry.timer) clearTimeout(entry.timer);
            this.#pending.delete(id);
            entry.reject(error);
          }
        }
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.isClosed || !this.#child || !this.#child.stdin.writable) return;
    const message =
      params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #sendResponse(id: number | string, result: Record<string, unknown>): void {
    if (this.isClosed || !this.#child || !this.#child.stdin.writable) return;
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const payload = parsed as Record<string, unknown>;

    const hasId = typeof payload.id === "number" || typeof payload.id === "string";
    const hasMethod = typeof payload.method === "string";

    if (hasId && !hasMethod) {
      const entry = typeof payload.id === "number" ? this.#pending.get(payload.id) : undefined;
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      this.#pending.delete(payload.id as number);
      if (payload.error && typeof payload.error === "object") {
        entry.reject(new MspRpcError(payload.error as MspErrorPayload));
      } else {
        entry.resolve(payload.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      const reqId = payload.id as number | string;
      const method = payload.method as string;
      const handler = this.#options.onServerRequest;
      if (!handler) {
        this.#sendResponse(reqId, {});
        return;
      }
      Promise.resolve(handler(method, payload.params))
        .then((result) => this.#sendResponse(reqId, result ?? {}))
        .catch(() => this.#sendResponse(reqId, {}));
      return;
    }

    if (hasMethod) {
      const method = payload.method as string;
      try {
        this.#options.onNotification?.(method, payload.params);
      } catch (error) {
        this.#options.onNotificationError?.(error, method);
      }
    }
  }

  #rejectAllPending(error: Error): void {
    for (const [id, entry] of this.#pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
      this.#pending.delete(id);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectAllPending(new Error("MSP client closed"));
    if (this.#rl) {
      this.#rl.close();
      this.#rl = null;
    }
    const child = this.#child;
    this.#child = null;
    if (!child || this.#exited) return;

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 2_000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill();
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }
}
