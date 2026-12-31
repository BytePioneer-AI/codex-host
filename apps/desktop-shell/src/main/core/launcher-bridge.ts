import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import {
  ENV_DATA_DIR,
  ENV_LAUNCHER_EXECUTABLE,
  type ProcessIdentityResult,
} from "../../shared/contracts.js";
import { parseProcessIdentityJson } from "./process-identity.js";
import type { LaunchSurface } from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_CAPTURED_STDERR_BYTES = 16 * 1024;
const STDERR_DRAIN_GRACE_MS = 250;
const CODEX_LAUNCH_TIMEOUT_MS = 150_000;
// Aligns with serial backend shutdown: web_service::STOP_WAIT (60s) + host_service::SHUTDOWN_STOP_TIMEOUT (20s) + margin.
export const LAUNCHER_STOP_TIMEOUT_MS = 90_000;

function isSameExecutable(
  candidate: string,
  shellExecutable: string,
  platform: NodeJS.Platform,
): boolean {
  if (candidate === shellExecutable) {
    return true;
  }
  try {
    if (fs.realpathSync(candidate) === fs.realpathSync(shellExecutable)) {
      return true;
    }
  } catch {
    // ignore unresolved paths
  }
  if (platform === "darwin" || platform === "win32") {
    return (
      path.dirname(candidate) === path.dirname(shellExecutable) &&
      path.basename(candidate).toLowerCase() === path.basename(shellExecutable).toLowerCase()
    );
  }
  return false;
}

function isRegularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function findLauncherExecutable(
  shellExecutable: string,
  envOverride: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const name = platform === "win32" ? "codexhost.exe" : "codexhost";
  const candidates: string[] = [];
  if (typeof envOverride === "string" && envOverride.trim().length > 0) {
    candidates.push(envOverride.trim());
  }
  const dir = path.dirname(shellExecutable);
  candidates.push(path.join(dir, name));

  let parent = path.dirname(dir);
  for (let depth = 0; depth < 4; depth += 1) {
    candidates.push(path.join(parent, "bin", name));
    candidates.push(path.join(parent, "MacOS", name));
    const nextParent = path.dirname(parent);
    if (nextParent === parent) {
      break;
    }
    parent = nextParent;
  }

  for (const candidate of candidates) {
    if (
      path.isAbsolute(candidate) &&
      isRegularFile(candidate) &&
      !isSameExecutable(candidate, shellExecutable, platform)
    ) {
      return candidate;
    }
  }
  return null;
}

export function redactQueryTokens(line: string): string {
  return line.replace(/(token=)[^\s&#"')]+/g, "$1[redacted]");
}

function isSecondaryConsoleError(line: string): boolean {
  return (
    line === "codexhost launcher: codexhost console could not be started" ||
    line === "codexhost launcher: codexhost console returned no address" ||
    line === "codexhost launcher: codexhost open failed"
  );
}

export function summarizeLauncherStderr(stderr: string | Buffer): string | null {
  const text = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : stderr;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("(node:") &&
        !line.startsWith("(Use `node --trace-warnings") &&
        !line.startsWith("codexhost console: http://127.0.0.1:") &&
        !line.startsWith("codexhost web:"),
    );

  let last: string | null = null;
  let lastPrimary: string | null = null;
  let nodeError: string | null = null;

  for (const line of lines) {
    last = line;
    if (isSecondaryConsoleError(line)) {
      continue;
    }
    if (line.startsWith("Node.js v")) {
      lastPrimary = nodeError ?? lastPrimary;
      nodeError = null;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon !== -1) {
      const kind = line.slice(0, colon);
      if (kind.endsWith("Error") || kind.includes("Error [ERR_")) {
        nodeError = line;
      }
    }
    lastPrimary = line;
  }

  const chosen = lastPrimary ?? last;
  if (!chosen) {
    return null;
  }

  let cleaned = chosen;
  for (const prefix of ["codexhost launcher:", "codexhost console:", "codexhost:"]) {
    if (cleaned.startsWith(prefix)) {
      const rest = cleaned.slice(prefix.length).trim();
      if (rest.length > 0) {
        cleaned = rest;
      }
      break;
    }
  }

  const redacted = redactQueryTokens(cleaned);
  const chars = Array.from(redacted);
  if (chars.length > 240) {
    return `${chars.slice(0, 240).join("")}…`;
  }
  return redacted;
}

export class LauncherBridge {
  readonly executable: string | null;
  readonly dataDir: string;
  private readonly explicitDataDir: boolean;
  private stopping = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: {
    shellExecutable: string;
    dataDir: string;
    explicitDataDir: boolean;
    launcherOverride?: string | null;
    platform?: NodeJS.Platform;
  }) {
    this.dataDir = options.dataDir;
    this.explicitDataDir = options.explicitDataDir;
    const override = options.launcherOverride ?? process.env[ENV_LAUNCHER_EXECUTABLE] ?? null;
    this.executable = findLauncherExecutable(
      options.shellExecutable,
      override,
      options.platform ?? process.platform,
    );
  }

  isStopping(): boolean {
    return this.stopping;
  }

  beginStop(): boolean {
    if (this.stopping) {
      return false;
    }
    this.stopping = true;
    return true;
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    if (this.explicitDataDir) {
      env[ENV_DATA_DIR] = this.dataDir;
    }
    return env;
  }

  private isStopCommand(args: readonly string[]): boolean {
    return args.length === 1 && args[0] === "stop";
  }

  private requireExecutable(args: readonly string[]): string {
    if (this.stopping && !this.isStopCommand(args)) {
      throw new Error("CodexHost is shutting down");
    }
    if (!this.executable) {
      throw new Error(
        "CodexHost launcher not found. Reinstall CodexHost or set CODEXHOST_LAUNCHER_EXECUTABLE.",
      );
    }
    return this.executable;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async execute(args: readonly string[], timeoutMs = 60_000): Promise<string> {
    const executable = this.requireExecutable(args);
    try {
      const { stdout } = await execFileAsync(executable, [...args], {
        env: this.buildEnv(),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        stderr?: string | Buffer;
        code?: number | string;
        signal?: string | null;
      };
      const detail = err.stderr ? summarizeLauncherStderr(err.stderr) : null;
      if (detail) {
        throw new Error(detail);
      }
      if (err.code && typeof err.code === "string") {
        throw new Error(`Cannot run \`codexhost ${args.join(" ")}\`: ${err.message}`);
      }
      throw new Error(
        `\`codexhost ${args.join(" ")}\` failed (${err.code ?? err.signal ?? "unknown"}). See CodexHost diagnostics for details.`,
      );
    }
  }

  async run(args: readonly string[]): Promise<void> {
    if (this.isStopCommand(args)) {
      await this.execute(args, LAUNCHER_STOP_TIMEOUT_MS);
      return;
    }
    await this.enqueue(() => this.execute(args));
  }

  async codexInstalled(): Promise<boolean> {
    const output = await this.execute(["launch-prefs", "get", "--json"]);
    try {
      const parsed = JSON.parse(output) as { codexDesktopInstalled?: unknown };
      return Boolean(parsed.codexDesktopInstalled);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot read CodexHost launch preferences: ${message}`);
    }
  }

  async setSurface(surface: LaunchSurface, remember: boolean): Promise<void> {
    await this.run([
      "launch-prefs",
      "set",
      "--surface",
      surface,
      "--onboarding-completed",
      remember ? "true" : "false",
    ]);
  }

  async openCodex(): Promise<void> {
    const installed = await this.codexInstalled();
    if (!installed) {
      throw new Error("Codex Desktop is not installed / 未安装官方 Codex Desktop");
    }
    await this.launchCodexDesktop();
  }

  async launchCodexDesktop(): Promise<void> {
    return this.enqueue(async () => {
      const args = ["launch"];
      const executable = this.requireExecutable(args);
      const child = spawn(executable, args, {
        env: this.buildEnv(),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let stdoutRemainder = "";
        let stderrBuffer = Buffer.alloc(0);

        const cleanup = () => {
          clearTimeout(timer);
          child.stdout?.resume();
          child.stderr?.resume();
          child.unref();
        };

        const finishOk = () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve();
        };

        const finishErr = (message: string) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(new Error(message));
        };

        const timer = setTimeout(() => {
          finishErr(
            "Timed out waiting for Codex Desktop readiness. Startup may still be in progress; see CodexHost diagnostics.",
          );
        }, CODEX_LAUNCH_TIMEOUT_MS);

        child.once("error", (error) => {
          finishErr(`Cannot run \`codexhost launch\`: ${error.message}`);
        });

        child.stdout?.on("data", (chunk: Buffer) => {
          if (settled) {
            return;
          }
          stdoutRemainder += chunk.toString("utf8");
          const lines = stdoutRemainder.split(/\r?\n/);
          stdoutRemainder = lines.pop() ?? "";
          if (lines.includes("ready")) {
            finishOk();
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (settled) {
            return;
          }
          stderrBuffer = Buffer.concat([stderrBuffer, chunk]);
          if (stderrBuffer.length > MAX_CAPTURED_STDERR_BYTES) {
            stderrBuffer = stderrBuffer.subarray(stderrBuffer.length - MAX_CAPTURED_STDERR_BYTES);
          }
        });

        child.once("exit", (code, signal) => {
          if (settled) {
            return;
          }
          if (code === 0) {
            finishOk();
            return;
          }
          setTimeout(() => {
            const detail = summarizeLauncherStderr(stderrBuffer);
            finishErr(
              detail ??
                `\`codexhost launch\` failed (${code ?? signal ?? "unknown"}). See CodexHost diagnostics for details.`,
            );
          }, STDERR_DRAIN_GRACE_MS);
        });
      });
    });
  }

  async listSystemFonts(): Promise<string[]> {
    const output = await this.execute(["internal", "list-fonts"], 10_000);
    try {
      const parsed = JSON.parse(output);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
      );
    } catch {
      return [];
    }
  }

  async getProcessIdentity(pid: number): Promise<ProcessIdentityResult | null> {
    try {
      const output = await this.execute(
        ["internal", "process-identity", "--pid", String(pid)],
        2_000,
      );
      return parseProcessIdentityJson(output);
    } catch {
      return null;
    }
  }
}
