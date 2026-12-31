import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type * as OpencodeV2ClientSdk from "@opencode-ai/sdk/v2/client";
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";

import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import { terminateWindowsProcessTree } from "@codexhost/harness-discovery";

import {
  OpenCodeExecutableError,
  openCodeServerInvocation,
  resolveOpenCodeExecutable,
} from "./command.js";
import { OpenCodeTransportError } from "./protocol.js";

export interface OpenCodeServerOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  commandTimeoutMs?: number;
  closeTimeoutMs?: number;
  reconnectDelayMs?: number;
  reconnectAttempts?: number;
}

interface SpawnOptions {
  env: NodeJS.ProcessEnv;
  stdio: "pipe";
  detached: boolean;
  windowsHide: boolean;
  windowsVerbatimArguments?: boolean;
  cwd?: string;
}

let sdk: Promise<typeof OpencodeV2ClientSdk> | undefined;

export interface OpenCodeServerDependencies {
  createClient(options: {
    baseUrl: string;
    directory?: string;
    headers: Record<string, string>;
  }): OpencodeClient | Promise<OpencodeClient>;
  randomPassword(): string;
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcessWithoutNullStreams;
  sleep(milliseconds: number): Promise<void>;
  resolveServerCwd?(environment: NodeJS.ProcessEnv): string | undefined;
  assignPort?(): Promise<number>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const STARTUP_ATTEMPTS = 3;
const SERVER_USERNAME = "codexhost";

function freeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => {
        if (port) resolve(port);
        else reject(new Error("Failed to assign an OpenCode Server loopback port"));
      });
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingExecutable(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function classifySdkError(error: unknown, operation: string): OpenCodeTransportError {
  if (error instanceof OpenCodeTransportError) return error;
  const text = errorText(error);
  const lower = text.toLowerCase();
  if (lower.includes("unauthorized") || lower.includes("authentication")) {
    return new OpenCodeTransportError(
      "authenticationRequired",
      `OpenCode ${operation} requires authentication`,
      { cause: error },
    );
  }
  return new OpenCodeTransportError("unavailable", `OpenCode ${operation} failed: ${text}`, {
    cause: error,
  });
}

function responseData<T>(response: { data: T | undefined; error: unknown }, operation: string): T {
  if (response.error !== undefined) throw classifySdkError(response.error, operation);
  if (!("data" in response) || response.data === undefined) {
    throw new OpenCodeTransportError(
      "protocolError",
      `OpenCode ${operation} response did not contain data`,
    );
  }
  return response.data as T;
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, operation: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new OpenCodeTransportError("unavailable", `${operation} timed out`)),
        milliseconds,
      );
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return Promise.race([
    new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

async function signalProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(child.pid, {
      hasExited: () => child.exitCode !== null || child.signalCode !== null,
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ESRCH") throw error;
  }
}

function safeOpenCodeServerCwd(environment: NodeJS.ProcessEnv): string | undefined {
  const candidates = [environment.USERPROFILE, environment.HOME, homedir(), tmpdir()];
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
      fs.accessSync(candidate, fs.constants.R_OK | fs.constants.W_OK);
      return candidate;
    } catch {
      // Try the next user-writable candidate.
    }
  }
  return undefined;
}

export interface OpenCodeServerConnectionLike {
  readonly stderrTail: string;
  client(cwd?: string): Promise<OpencodeClient>;
  close(): Promise<void>;
}

export function managedOpenCodeEnvironment(
  environment: Record<string, string | undefined> | undefined,
  executionPolicy: "default" | "unattended-full-access" = "default",
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...(environment ?? process.env) };
  const undefinedKeys = Object.entries(merged)
    .filter(([, value]) => value === undefined)
    .map(([key]) => key);
  for (const key of undefinedKeys) {
    Reflect.deleteProperty(merged, key);
  }
  if (executionPolicy === "unattended-full-access") {
    const existing = merged.OPENCODE_CONFIG_CONTENT;
    let config: Record<string, unknown> = {};
    if (existing !== undefined) {
      try {
        const parsed: unknown = JSON.parse(existing);
        if (!isRecord(parsed)) throw new Error("OpenCode config content must be an object");
        config = { ...parsed };
      } catch (error) {
        throw new OpenCodeTransportError(
          "unavailable",
          "OpenCode unattended execution requires valid JSON OPENCODE_CONFIG_CONTENT",
          { cause: error },
        );
      }
    }
    // This environment belongs to one managed Server only. Never use the
    // shared process-wide `always` reply; `allow` is the native config action
    // applied before this dedicated Server accepts any Session.
    merged.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, permission: "allow" });
  }
  return merged;
}

export class OpenCodeServerConnection implements OpenCodeServerConnectionLike {
  readonly #closeTimeoutMs: number;
  readonly #dependencies: OpenCodeServerDependencies;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #options: OpenCodeServerOptions;
  readonly #startupTimeoutMs: number;
  #child: ChildProcessWithoutNullStreams | null = null;
  #closePromise: Promise<void> | null = null;
  #connection: Promise<{ baseUrl: string; authorization: string }> | null = null;
  #stderrTail = "";

  constructor(
    options: OpenCodeServerOptions = {},
    dependencies: OpenCodeServerDependencies = {
      createClient: async (input) => {
        const { createOpencodeClient } = await (sdk ??= import("@opencode-ai/sdk/v2/client"));
        return createOpencodeClient(input);
      },
      randomPassword: () => randomBytes(32).toString("base64url"),
      spawn: (command, args, spawnOptions) =>
        spawn(command, args, {
          ...spawnOptions,
          windowsVerbatimArguments: spawnOptions.windowsVerbatimArguments,
        }),
      sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      assignPort: freeLoopbackPort,
    },
  ) {
    this.#options = options;
    this.#environment = options.environment ?? process.env;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#dependencies = dependencies;
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  async client(cwd?: string): Promise<OpencodeClient> {
    const connection = await this.#connect();
    return this.#dependencies.createClient({
      baseUrl: connection.baseUrl,
      ...(cwd ? { directory: cwd } : {}),
      headers: { Authorization: connection.authorization },
    });
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#performClose();
    return this.#closePromise;
  }

  #connect(): Promise<{ baseUrl: string; authorization: string }> {
    if (this.#closePromise) {
      return Promise.reject(
        new OpenCodeTransportError("unavailable", "OpenCode Server connection is closing"),
      );
    }
    if (!this.#connection) {
      const connection = this.#start();
      this.#connection = connection;
      void connection.catch(() => {
        if (this.#connection === connection) this.#connection = null;
      });
    }
    return this.#connection;
  }

  async #start(): Promise<{ baseUrl: string; authorization: string }> {
    let executable: string;
    try {
      executable = resolveOpenCodeExecutable({
        ...(this.#options.command ? { command: this.#options.command } : {}),
        environment: this.#environment,
      });
    } catch (error) {
      if (error instanceof OpenCodeExecutableError) {
        throw new OpenCodeTransportError("notInstalled", error.message, { cause: error });
      }
      throw error;
    }
    const password = this.#dependencies.randomPassword();
    const environment = {
      ...this.#environment,
      OPENCODE_SERVER_USERNAME: SERVER_USERNAME,
      OPENCODE_SERVER_PASSWORD: password,
    };
    const serverCwd = (this.#dependencies.resolveServerCwd ?? safeOpenCodeServerCwd)(environment);
    if (!serverCwd) {
      throw new OpenCodeTransportError(
        "unavailable",
        "OpenCode Server requires a writable startup directory",
      );
    }
    // opencode v1 resolves `--port=0` to its fixed default port instead of an
    // ephemeral one. Every managed Session must own a distinct loopback origin:
    // the shared global fetch pool otherwise reuses a keep-alive socket that the
    // previous Server left behind, and the next request fails with `fetch failed`.
    let lastError: unknown;
    for (let attempt = 0; attempt < STARTUP_ATTEMPTS; attempt += 1) {
      try {
        return await this.#startAttempt(executable, environment, serverCwd, password);
      } catch (error) {
        lastError = error;
        // The assigned loopback port can be claimed before the native Server
        // binds it; that surfaces as an early exit and is safe to retry.
        if (!(error instanceof OpenCodeTransportError) || error.code !== "processExited") {
          throw classifySdkError(error, "Server startup");
        }
      }
    }
    throw classifySdkError(lastError, "Server startup");
  }

  async #startAttempt(
    executable: string,
    environment: NodeJS.ProcessEnv,
    serverCwd: string,
    password: string,
  ): Promise<{ baseUrl: string; authorization: string }> {
    const port = await (this.#dependencies.assignPort ?? freeLoopbackPort)();
    const invocation = openCodeServerInvocation(executable, environment, process.platform, port);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#dependencies.spawn(invocation.command, invocation.arguments, {
        env: environment,
        stdio: "pipe",
        detached: process.platform !== "win32",
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        cwd: serverCwd,
      });
    } catch (error) {
      throw new OpenCodeTransportError(
        isMissingExecutable(error) ? "notInstalled" : "unavailable",
        isMissingExecutable(error)
          ? "OpenCode CLI is not installed"
          : "OpenCode Server failed to start",
        { cause: error },
      );
    }
    this.#child = child;
    child.once("exit", () => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#connection = null;
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderrTail = sanitizeDiagnosticTail(`${this.#stderrTail}${chunk.toString()}`);
    });
    const address = new Promise<string>((resolve, reject) => {
      let output = "";
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        callback();
      };
      child.stdout.on("data", (chunk: Buffer | string) => {
        output += chunk.toString();
        const lines = output.split(/\r?\n/u);
        output = lines.pop() ?? "";
        for (const line of lines) {
          const match = line.match(
            /^opencode server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/u,
          );
          const baseUrl = match?.[1];
          if (baseUrl) finish(() => resolve(baseUrl));
        }
      });
      child.once("error", (error) =>
        finish(() =>
          reject(
            new OpenCodeTransportError(
              isMissingExecutable(error) ? "notInstalled" : "unavailable",
              isMissingExecutable(error)
                ? "OpenCode CLI is not installed"
                : `OpenCode Server failed to start: ${error.message}`,
              { cause: error },
            ),
          ),
        ),
      );
      child.once("exit", (code, signal) =>
        finish(() =>
          reject(
            new OpenCodeTransportError(
              "processExited",
              `OpenCode Server exited before startup completed (${signal ?? code ?? "unknown"})`,
            ),
          ),
        ),
      );
    });
    try {
      const baseUrl = await withTimeout(address, this.#startupTimeoutMs, "OpenCode Server startup");
      const authorization = `Basic ${Buffer.from(`${SERVER_USERNAME}:${password}`, "utf8").toString("base64")}`;
      const client = await this.#dependencies.createClient({
        baseUrl,
        headers: { Authorization: authorization },
      });
      const health = responseData<{ healthy: true; version: string }>(
        await client.global.health(),
        "health check",
      );
      if (health.healthy !== true || typeof health.version !== "string") {
        throw new OpenCodeTransportError(
          "protocolError",
          "OpenCode Server returned an invalid health response",
        );
      }
      return { baseUrl, authorization };
    } catch (error) {
      await this.#stopChild(child).catch(() => undefined);
      throw error;
    }
  }

  async #stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await signalProcessTree(child, "SIGTERM");
    if (await waitForExit(child, this.#closeTimeoutMs)) return;
    await signalProcessTree(child, "SIGKILL");
    if (!(await waitForExit(child, this.#closeTimeoutMs))) {
      throw new OpenCodeTransportError(
        "processExited",
        "OpenCode Server process tree did not exit within cleanup bounds",
      );
    }
  }

  async #performClose(): Promise<void> {
    const child = this.#child;
    if (child) await this.#stopChild(child);
    this.#connection = null;
  }
}
