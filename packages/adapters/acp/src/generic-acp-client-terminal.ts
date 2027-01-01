import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  RequestError,
  type CreateTerminalRequest,
  type CreateTerminalResponse,
  type EnvVariable,
  type KillTerminalRequest,
  type KillTerminalResponse,
  type ReleaseTerminalRequest,
  type ReleaseTerminalResponse,
  type TerminalExitStatus,
  type TerminalOutputRequest,
  type TerminalOutputResponse,
  type WaitForTerminalExitRequest,
  type WaitForTerminalExitResponse,
} from "@agentclientprotocol/sdk";
import { commandInvocation, resolveHarnessExecutable } from "@codexhost/harness-discovery";
import { resolveJailedDirectoryPath } from "./generic-acp-client-fs.js";
import { sanitizeGenericAcpEnvironment } from "./generic-acp-config.js";
import { GenericAcpError } from "./generic-acp-errors.js";
import { terminateProcessTree } from "./process-termination.js";

export const DEFAULT_ACP_MAX_TERMINALS = 16;
export const DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 1024 * 1024;
export const MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024;

const FORBIDDEN_TERMINAL_ENV_KEYS = new Set([
  "COMSPEC",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "__PROTO__",
  "CONSTRUCTOR",
  "PROTOTYPE",
]);
const FORBIDDEN_TERMINAL_ENV_PREFIXES = ["LD_", "DYLD_", "CODEXHOST_"] as const;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface GenericAcpClientTerminalsOptions {
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly maxTerminals?: number;
  readonly defaultOutputByteLimit?: number;
  readonly maxOutputByteLimit?: number;
  readonly platform?: NodeJS.Platform;
}

interface TerminalEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly detached: boolean;
  readonly output: BoundedUtf8TailBuffer;
  readonly exitedPromise: Promise<void>;
  readonly completedPromise: Promise<TerminalExitStatus>;
  exitStatus: TerminalExitStatus | undefined;
  released: boolean;
}

function invalidParams(message: string): RequestError {
  return RequestError.invalidParams(undefined, message);
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function expectedUtf8SequenceLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0x00) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

/**
 * Strips an incomplete trailing UTF-8 codepoint sequence so mid-stream reads never surface `\uFFFD`.
 */
function trimIncompleteTrailingUtf8(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer;
  let index = buffer.length - 1;
  let continuationCount = 0;
  while (index >= 0 && continuationCount < 3 && isUtf8ContinuationByte(buffer[index]!)) {
    continuationCount += 1;
    index -= 1;
  }
  if (index < 0) return buffer;
  const lead = buffer[index]!;
  const expected = expectedUtf8SequenceLength(lead);
  const available = buffer.length - index;
  return available < expected ? buffer.subarray(0, index) : buffer;
}

/**
 * Keeps the trailing `maxBytes` of combined stdout/stderr output.
 * Whenever truncation occurs, drops from the beginning and advances past any leading
 * UTF-8 continuation bytes so decoded output always starts on a valid character boundary.
 */
class BoundedUtf8TailBuffer {
  readonly #limit: number;
  #chunks: Buffer[] = [];
  #headOffset = 0;
  #byteLength = 0;
  #truncated = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get truncated(): boolean {
    return this.#truncated;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.#limit === 0) {
      this.#truncated = true;
      return;
    }

    if (chunk.length >= this.#limit) {
      const sliceStart = chunk.length - this.#limit;
      if (this.#byteLength > 0 || sliceStart > 0) {
        this.#truncated = true;
      }
      const tail = Buffer.from(chunk.subarray(sliceStart));
      let offset = 0;
      if (this.#truncated) {
        while (offset < tail.length && isUtf8ContinuationByte(tail[offset]!)) {
          offset += 1;
        }
      }
      const aligned = offset > 0 ? tail.subarray(offset) : tail;
      this.#chunks = aligned.length > 0 ? [aligned] : [];
      this.#headOffset = 0;
      this.#byteLength = aligned.length;
      return;
    }

    this.#chunks.push(Buffer.from(chunk));
    this.#byteLength += chunk.length;

    if (this.#byteLength > this.#limit) {
      this.#truncated = true;
      this.#dropFrontBytes(this.#byteLength - this.#limit);
      this.#skipLeadingContinuationBytes();
    }

    if (this.#chunks.length > 256) {
      const compacted = this.#toBuffer();
      this.#chunks = compacted.length > 0 ? [compacted] : [];
      this.#headOffset = 0;
    }
  }

  read(complete: boolean): string {
    if (this.#byteLength === 0) return "";
    const combined = this.#toBuffer();
    const view = complete ? combined : trimIncompleteTrailingUtf8(combined);
    return view.toString("utf8");
  }

  clear(): void {
    this.#chunks = [];
    this.#headOffset = 0;
    this.#byteLength = 0;
  }

  #dropFrontBytes(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.#chunks.length > 0) {
      const first = this.#chunks[0]!;
      const available = first.length - this.#headOffset;
      if (remaining >= available) {
        remaining -= available;
        this.#byteLength -= available;
        this.#chunks.shift();
        this.#headOffset = 0;
      } else {
        this.#headOffset += remaining;
        this.#byteLength -= remaining;
        remaining = 0;
      }
    }
  }

  #skipLeadingContinuationBytes(): void {
    while (this.#chunks.length > 0) {
      const first = this.#chunks[0]!;
      while (this.#headOffset < first.length && isUtf8ContinuationByte(first[this.#headOffset]!)) {
        this.#headOffset += 1;
        this.#byteLength -= 1;
      }
      if (this.#headOffset >= first.length) {
        this.#chunks.shift();
        this.#headOffset = 0;
      } else {
        break;
      }
    }
  }

  #toBuffer(): Buffer {
    if (this.#chunks.length === 0) return Buffer.alloc(0);
    if (this.#chunks.length === 1) {
      const only = this.#chunks[0]!;
      return this.#headOffset > 0 ? only.subarray(this.#headOffset) : only;
    }
    const slices: Buffer[] = [];
    for (let index = 0; index < this.#chunks.length; index += 1) {
      const chunk = this.#chunks[index]!;
      slices.push(index === 0 && this.#headOffset > 0 ? chunk.subarray(this.#headOffset) : chunk);
    }
    return Buffer.concat(slices, this.#byteLength);
  }
}

function isForbiddenTerminalEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_TERMINAL_ENV_KEYS.has(upper)) return true;
  return FORBIDDEN_TERMINAL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function buildTerminalEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  requestedEnv: readonly EnvVariable[] | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const overrides: Record<string, string> = {};
  if (requestedEnv) {
    for (const entry of requestedEnv) {
      if (
        typeof entry.name !== "string" ||
        entry.name.length === 0 ||
        entry.name.includes("=") ||
        CONTROL_CHAR_PATTERN.test(entry.name)
      ) {
        throw invalidParams(`Invalid terminal environment variable name: ${entry.name}`);
      }
      if (isForbiddenTerminalEnvKey(entry.name)) {
        throw invalidParams(`Terminal environment variable "${entry.name}" is forbidden`);
      }
      if (typeof entry.value !== "string" || entry.value.includes("\0")) {
        throw invalidParams(`Invalid terminal environment variable value for "${entry.name}"`);
      }
      overrides[entry.name] = entry.value;
    }
  }
  return sanitizeGenericAcpEnvironment(baseEnvironment, overrides, platform);
}

function validateAuthorizedDirectoryOption(dir: string, label: string): string {
  if (typeof dir !== "string" || dir.length === 0 || dir.includes("\0") || !path.isAbsolute(dir)) {
    throw new GenericAcpError("invalidRequest", `${label} must be an absolute path without NUL`);
  }
  return path.resolve(dir);
}

/**
 * Workspace-jailed ACP Client terminal manager implementing `terminal/create`,
 * `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, and `terminal/release`.
 */
export class GenericAcpClientTerminals {
  readonly #cwd: string;
  readonly #roots: readonly string[];
  readonly #environment: NodeJS.ProcessEnv;
  readonly #maxTerminals: number;
  readonly #defaultOutputByteLimit: number;
  readonly #maxOutputByteLimit: number;
  readonly #platform: NodeJS.Platform;
  readonly #terminals = new Map<string, TerminalEntry>();
  #reservedSlots = 0;
  #closing: Promise<void> | undefined;
  #closed = false;

  constructor(options: GenericAcpClientTerminalsOptions) {
    this.#cwd = validateAuthorizedDirectoryOption(options.cwd, "cwd");
    const extraDirs = (options.additionalDirectories ?? []).map((dir, index) =>
      validateAuthorizedDirectoryOption(dir, `additionalDirectories[${index}]`),
    );
    this.#roots = [this.#cwd, ...extraDirs];
    this.#environment = { ...options.environment };
    const maxTerminals = options.maxTerminals ?? DEFAULT_ACP_MAX_TERMINALS;
    if (!Number.isSafeInteger(maxTerminals) || maxTerminals <= 0) {
      throw new GenericAcpError("invalidRequest", "maxTerminals must be a positive safe integer");
    }
    this.#maxTerminals = maxTerminals;
    const maxOutputByteLimit = options.maxOutputByteLimit ?? MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT;
    if (!Number.isSafeInteger(maxOutputByteLimit) || maxOutputByteLimit < 0) {
      throw new GenericAcpError(
        "invalidRequest",
        "maxOutputByteLimit must be a non-negative safe integer",
      );
    }
    this.#maxOutputByteLimit = maxOutputByteLimit;
    const defaultOutputByteLimit =
      options.defaultOutputByteLimit ?? DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT;
    if (!Number.isSafeInteger(defaultOutputByteLimit) || defaultOutputByteLimit < 0) {
      throw new GenericAcpError(
        "invalidRequest",
        "defaultOutputByteLimit must be a non-negative safe integer",
      );
    }
    this.#defaultOutputByteLimit = Math.min(defaultOutputByteLimit, this.#maxOutputByteLimit);
    this.#platform = options.platform ?? process.platform;
  }

  get activeCount(): number {
    return this.#terminals.size;
  }

  async createTerminal(request: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    if (this.#closed) {
      throw invalidParams("Terminal manager is closed");
    }
    if (
      typeof request.command !== "string" ||
      request.command.trim().length === 0 ||
      request.command.includes("\0")
    ) {
      throw invalidParams("command must be a non-empty string without NUL bytes");
    }
    const args = request.args ?? [];
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
      throw invalidParams("args must be an array of strings without NUL bytes");
    }

    const rawByteLimit =
      request.outputByteLimit != null ? request.outputByteLimit : this.#defaultOutputByteLimit;
    if (!Number.isSafeInteger(rawByteLimit) || rawByteLimit < 0) {
      throw invalidParams("outputByteLimit must be a non-negative safe integer");
    }
    const byteLimit = Math.min(rawByteLimit, this.#maxOutputByteLimit);

    // Reserve the slot synchronously before any await so concurrent calls cannot bypass maxTerminals.
    if (this.#terminals.size + this.#reservedSlots >= this.#maxTerminals) {
      throw invalidParams(`Maximum concurrent terminals limit (${this.#maxTerminals}) reached`);
    }
    this.#reservedSlots += 1;
    let slotTransferred = false;
    try {
      const resolvedCwd = await resolveJailedDirectoryPath(request.cwd ?? this.#cwd, this.#roots);
      if (this.#closed) {
        throw invalidParams("Terminal manager is closed");
      }
      const env = buildTerminalEnvironment(this.#environment, request.env, this.#platform);
      let executable = request.command;
      if (this.#platform === "win32" && !path.win32.extname(executable)) {
        const discovered = resolveHarnessExecutable(
          { id: "terminal", command: executable },
          { command: executable, environment: env, platform: this.#platform },
        );
        if (discovered) executable = discovered.executable;
      }
      const invocation = commandInvocation(executable, args, env, this.#platform);
      const detached = this.#platform !== "win32";

      const child = spawn(invocation.command, invocation.arguments, {
        cwd: resolvedCwd,
        env,
        shell: false,
        detached,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const terminalId = randomUUID();
      const output = new BoundedUtf8TailBuffer(byteLimit);
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      const exitedDeferred = Promise.withResolvers<void>();
      const completedDeferred = Promise.withResolvers<TerminalExitStatus>();
      const startedDeferred = Promise.withResolvers<void>();
      let spawned = false;

      const entry: TerminalEntry = {
        id: terminalId,
        sessionId: request.sessionId,
        child,
        detached,
        output,
        exitedPromise: exitedDeferred.promise,
        completedPromise: completedDeferred.promise,
        exitStatus: undefined,
        released: false,
      };

      const appendDecoded = (text: string) => {
        if (!entry.released && text.length > 0) {
          output.append(Buffer.from(text, "utf8"));
        }
      };

      const recordExitStatus = (code: number | null, signal: NodeJS.Signals | null) => {
        if (!entry.exitStatus) {
          entry.exitStatus = {
            exitCode: code ?? null,
            signal: signal ?? null,
          };
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        appendDecoded(stdoutDecoder.write(chunk));
      });
      child.stdout.once("end", () => {
        appendDecoded(stdoutDecoder.end());
      });
      child.stderr.on("data", (chunk: Buffer) => {
        appendDecoded(stderrDecoder.write(chunk));
      });
      child.stderr.once("end", () => {
        appendDecoded(stderrDecoder.end());
      });

      child.once("spawn", () => {
        spawned = true;
        startedDeferred.resolve();
      });
      child.once("exit", (code, signal) => {
        recordExitStatus(code, signal);
        exitedDeferred.resolve();
      });
      child.once("close", (code, signal) => {
        appendDecoded(stdoutDecoder.end());
        appendDecoded(stderrDecoder.end());
        recordExitStatus(code, signal);
        exitedDeferred.resolve();
        completedDeferred.resolve(entry.exitStatus!);
      });
      child.once("error", (error: Error) => {
        if (!spawned) {
          this.#terminals.delete(terminalId);
          exitedDeferred.resolve();
          completedDeferred.resolve({ exitCode: null, signal: null });
          startedDeferred.reject(
            invalidParams(`Failed to spawn terminal command: ${error.message}`),
          );
          return;
        }
        recordExitStatus(child.exitCode, child.signalCode);
        exitedDeferred.resolve();
        completedDeferred.resolve(entry.exitStatus!);
      });

      this.#terminals.set(terminalId, entry);
      this.#reservedSlots -= 1;
      slotTransferred = true;
      try {
        await startedDeferred.promise;
      } catch (error) {
        this.#terminals.delete(terminalId);
        throw error;
      }
      // Guard against closeAll() racing with spawn completion.
      if (this.#closed) {
        this.#terminals.delete(terminalId);
        await this.#terminateEntry(entry);
        throw invalidParams("Terminal manager is closed");
      }
      return { terminalId };
    } finally {
      if (!slotTransferred) {
        this.#reservedSlots -= 1;
      }
    }
  }

  async terminalOutput(request: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const entry = this.#requireTerminal(request.sessionId, request.terminalId);
    const complete = entry.exitStatus !== undefined;
    return {
      output: entry.output.read(complete),
      truncated: entry.output.truncated,
      ...(entry.exitStatus ? { exitStatus: entry.exitStatus } : {}),
    };
  }

  async waitForTerminalExit(
    request: WaitForTerminalExitRequest,
  ): Promise<WaitForTerminalExitResponse> {
    const entry = this.#requireTerminal(request.sessionId, request.terminalId);
    const status = await entry.completedPromise;
    return {
      exitCode: status.exitCode ?? null,
      signal: status.signal ?? null,
    };
  }

  async killTerminal(request: KillTerminalRequest): Promise<KillTerminalResponse> {
    const entry = this.#requireTerminal(request.sessionId, request.terminalId);
    await this.#terminateEntry(entry, false);
    return {};
  }

  async releaseTerminal(request: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    const entry = this.#requireTerminal(request.sessionId, request.terminalId);
    this.#terminals.delete(entry.id);
    entry.released = true;
    await this.#terminateEntry(entry, true);
    entry.output.clear();
    return {};
  }

  closeAll(): Promise<void> {
    this.#closed = true;
    this.#closing ??= (async () => {
      const entries = [...this.#terminals.values()];
      this.#terminals.clear();
      await Promise.allSettled(
        entries.map(async (entry) => {
          entry.released = true;
          await this.#terminateEntry(entry, true);
          entry.output.clear();
        }),
      );
    })();
    return this.#closing;
  }

  #requireTerminal(sessionId: string, terminalId: string): TerminalEntry {
    const entry = this.#terminals.get(terminalId);
    if (!entry || entry.sessionId !== sessionId) {
      throw invalidParams(`Unknown terminal ID: ${terminalId}`);
    }
    return entry;
  }

  async #terminateEntry(entry: TerminalEntry, destroyStreams = true): Promise<void> {
    try {
      await terminateProcessTree(entry.child, entry.exitedPromise, {
        detached: entry.detached,
      });
    } catch {
      // Best-effort process-tree cleanup; still destroy stdio handles below.
    }
    if (destroyStreams) {
      entry.child.stdout.destroy();
      entry.child.stderr.destroy();
    }
    await Promise.race([
      entry.completedPromise.then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
  }
}
