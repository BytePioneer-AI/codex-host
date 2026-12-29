import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { commandInvocation } from "./invocation.js";
import { withNodeRuntimeOnPath } from "./node-runtime.js";
import { resolveWindowsTaskkillPath, terminateWindowsProcessTree } from "./process-tree.js";

/** Default timeout for CLI install/update commands (30 minutes for large packages). */
export const DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS = 30 * 60 * 1_000;
/** Grace period between SIGTERM and SIGKILL when an installation command times out. */
export const INSTALLATION_COMMAND_KILL_GRACE_MS = 5_000;

const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 128 * 1024;
const POST_KILL_SAFETY_MS = 5_000;

export type InstallationErrorReason =
  "timeout" | "command_failed" | "not_installed" | "version_unconfirmed";

export interface InstallationState {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  canUpdate: boolean;
  latestVerifiedVersion?: string;
  /** Update preflight stopped before running the installer. */
  confirmationRequired?: true;
  message?: string;
  messageCode?: string;
  /** Adapter-owned display text; Host validates locales and the English fallback. */
  notice?: Record<string, string>;
  latestVersionKind?: "unknown" | "tracking-branch";
}

export interface RunInstallationCommandOptions {
  /** Override the SIGTERM -> SIGKILL grace period in milliseconds (defaults to 5000ms). */
  readonly killGraceMs?: number;
  /** Explicit credential-free manual command shown to users on failure. Set null to suppress. */
  readonly displayCommand?: string | null;
}

export interface InstallationCommandErrorDetails {
  readonly timedOut: boolean;
  readonly timeoutMs: number;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly commandText?: string;
  readonly stderrSummary?: string;
  readonly stdoutSummary?: string;
  readonly stderrLog?: string;
  readonly spawnErrorCode?: string;
}

export const INSTALLATION_COMMAND_ERROR_BRAND = Symbol.for("codexhost.InstallationCommandError.v1");
export const INSTALLATION_DIAGNOSTIC_ERROR_BRAND = Symbol.for(
  "codexhost.InstallationDiagnosticError.v1",
);

const VALID_INSTALLATION_ERROR_REASONS = new Set<string>([
  "timeout",
  "command_failed",
  "not_installed",
  "version_unconfirmed",
]);

function isInstallationErrorReason(value: unknown): value is InstallationErrorReason {
  return typeof value === "string" && VALID_INSTALLATION_ERROR_REASONS.has(value);
}

export class InstallationCommandError extends Error {
  readonly [INSTALLATION_COMMAND_ERROR_BRAND] = true as const;
  readonly timedOut: boolean;
  readonly timeoutMs: number;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly commandText?: string;
  readonly stderrSummary?: string;
  readonly stdoutSummary?: string;
  readonly stderrLog?: string;
  readonly spawnErrorCode?: string;

  constructor(message: string, details: InstallationCommandErrorDetails) {
    super(message);
    this.name = "InstallationCommandError";
    this.timedOut = details.timedOut;
    this.timeoutMs = details.timeoutMs;
    this.durationMs = details.durationMs;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    if (details.commandText !== undefined) this.commandText = details.commandText;
    if (details.stderrSummary !== undefined) this.stderrSummary = details.stderrSummary;
    if (details.stdoutSummary !== undefined) this.stdoutSummary = details.stdoutSummary;
    if (details.stderrLog !== undefined) this.stderrLog = details.stderrLog;
    if (details.spawnErrorCode !== undefined) this.spawnErrorCode = details.spawnErrorCode;
  }
}

export class InstallationDiagnosticError extends Error {
  readonly [INSTALLATION_DIAGNOSTIC_ERROR_BRAND] = true as const;
  readonly reason: InstallationErrorReason;
  readonly detail?: string;
  readonly manualUpdateCommand?: string;

  constructor(
    reason: InstallationErrorReason,
    message: string,
    options?: { readonly detail?: string; readonly manualUpdateCommand?: string },
  ) {
    super(message);
    this.name = "InstallationDiagnosticError";
    this.reason = reason;
    if (options?.detail !== undefined) this.detail = options.detail;
    if (options?.manualUpdateCommand !== undefined) {
      this.manualUpdateCommand = options.manualUpdateCommand;
    }
  }
}

function readOptionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : undefined;
}

function readOptionalManualCommand(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n]/u.test(trimmed)) return undefined;
  if (hasEmbeddedCredentials(trimmed)) return undefined;
  return trimmed;
}

/** Reads and validates an {@link InstallationCommandError} across separately bundled plugin boundaries. */
export function readInstallationCommandError(
  error: unknown,
): InstallationCommandErrorDetails | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<PropertyKey, unknown>;
  if (
    !(error instanceof InstallationCommandError) &&
    record[INSTALLATION_COMMAND_ERROR_BRAND] !== true
  ) {
    return undefined;
  }
  if (
    typeof record.timedOut !== "boolean" ||
    typeof record.timeoutMs !== "number" ||
    !Number.isFinite(record.timeoutMs) ||
    record.timeoutMs < 0 ||
    typeof record.durationMs !== "number" ||
    !Number.isFinite(record.durationMs) ||
    record.durationMs < 0
  ) {
    return undefined;
  }
  const exitCode =
    record.exitCode === null ||
    (typeof record.exitCode === "number" && Number.isInteger(record.exitCode))
      ? record.exitCode
      : null;
  const signal =
    typeof record.signal === "string" && record.signal.length > 0 && record.signal.length <= 32
      ? (record.signal as NodeJS.Signals)
      : null;
  const commandText = readOptionalManualCommand(record.commandText);
  const stderrSummary =
    typeof record.stderrSummary === "string"
      ? sanitizeInstallationOutput(record.stderrSummary, { maxLines: 4, maxChars: 360 })
      : undefined;
  const stdoutSummary =
    typeof record.stdoutSummary === "string"
      ? sanitizeInstallationOutput(record.stdoutSummary, { maxLines: 4, maxChars: 360 })
      : undefined;
  const stderrLog =
    typeof record.stderrLog === "string"
      ? sanitizeInstallationOutput(record.stderrLog, { maxLines: 40, maxChars: 2000 })
      : undefined;
  const spawnErrorCode = readOptionalString(record.spawnErrorCode, 64);
  return {
    timedOut: record.timedOut,
    timeoutMs: record.timeoutMs,
    durationMs: record.durationMs,
    exitCode,
    signal,
    ...(commandText ? { commandText } : {}),
    ...(stderrSummary ? { stderrSummary } : {}),
    ...(stdoutSummary ? { stdoutSummary } : {}),
    ...(stderrLog ? { stderrLog } : {}),
    ...(spawnErrorCode ? { spawnErrorCode } : {}),
  };
}

/** Reads and validates an {@link InstallationDiagnosticError} across separately bundled plugin boundaries. */
export function readInstallationDiagnosticError(error: unknown):
  | {
      readonly reason: InstallationErrorReason;
      readonly detail?: string;
      readonly manualUpdateCommand?: string;
    }
  | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<PropertyKey, unknown>;
  if (
    !(error instanceof InstallationDiagnosticError) &&
    record[INSTALLATION_DIAGNOSTIC_ERROR_BRAND] !== true
  ) {
    return undefined;
  }
  if (!isInstallationErrorReason(record.reason)) return undefined;
  const detail =
    typeof record.detail === "string" ? sanitizeInstallationOutput(record.detail) : undefined;
  const manualUpdateCommand = readOptionalManualCommand(record.manualUpdateCommand);
  return {
    reason: record.reason,
    ...(detail ? { detail } : {}),
    ...(manualUpdateCommand ? { manualUpdateCommand } : {}),
  };
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

const EMBEDDED_CREDENTIAL_RE =
  /\b(?:[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/iu;

function hasEmbeddedCredentials(value: string): boolean {
  return EMBEDDED_CREDENTIAL_RE.test(value);
}

/** Strips ANSI codes and redacts credentials, tokens, and proxy passwords from CLI output. */
export function sanitizeInstallationOutput(
  raw: string,
  options?: { readonly maxLines?: number; readonly maxChars?: number },
): string | undefined {
  const maxLines = options?.maxLines ?? 4;
  const maxChars = options?.maxChars ?? 360;
  if (!raw) return undefined;
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHAR_RE, "")
    // Redact user:pass@ in URLs (proxy URLs, git remotes, private registries).
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/giu, "$1***:***@")
    // Redact Authorization / Proxy-Authorization headers.
    .replace(
      /\b((?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s,'";]+/giu,
      "$1[REDACTED]",
    )
    // Redact npm _authToken / _auth / _password lines.
    .replace(/(:_(?:authToken|auth|password)\s*=\s*)[^\s,'";]+/giu, "$1[REDACTED]")
    // Redact known token formats (OpenAI/Anthropic/GitHub/npm/Google/Slack/JWT).
    .replace(
      /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu,
      "[REDACTED]",
    )
    // Redact backslash-escaped JSON key/value pairs with sensitive names.
    .replace(
      /(\\"[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|credential|cookie|private[_-]?key|authorization)[A-Za-z0-9_.-]*\\"\s*[:=]\s*)(?:\\"(?:\\\\.|[^"\\])*\\"|[^\s,;}]+)/giu,
      "$1[REDACTED]",
    )
    // Redact quoted JSON/object key/value pairs with sensitive names.
    .replace(
      /((["'])[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|credential|cookie|private[_-]?key|authorization)[A-Za-z0-9_.-]*\2\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/giu,
      "$1[REDACTED]",
    )
    // Redact unquoted key=value or key: value pairs with sensitive names.
    .replace(
      /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|credential|cookie|private[_-]?key)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/giu,
      "$1[REDACTED]",
    );

  const lines = cleaned
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;

  const tail = lines.slice(-maxLines).join("\n");
  if (tail.length <= maxChars) return tail;
  return `…${tail.slice(tail.length - (maxChars - 1))}`;
}

/** Quotes a single command or argument token safely for copy-paste terminal execution. */
export function quoteManualCommandArg(arg: string): string {
  if (/^[A-Za-z0-9@._/:=+-]+$/u.test(arg)) return arg;
  if (process.platform === "win32") {
    return `"${arg.replace(/"/gu, '\\"')}"`;
  }
  return `'${arg.replace(/'/gu, "'\\''")}'`;
}

/** Formats a safe, credential-free CLI command preserving the selected executable path. */
export function formatManualUpdateCommand(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || /[\r\n]/u.test(trimmed)) return undefined;
  const rawName = path.basename(trimmed).replace(/\.(?:exe|cmd|bat)$/iu, "");
  if (!rawName || /^(?:node|powershell|pwsh|bash|sh|cmd)$/iu.test(rawName)) return undefined;
  if (args.some((arg) => /[\r\n]/u.test(arg))) return undefined;
  const envEntries = env
    ? Object.entries(env).filter(([key, value]) => key.length > 0 && value.length > 0)
    : [];
  if (
    envEntries.some(
      ([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || /[\r\n]/u.test(value),
    )
  ) {
    return undefined;
  }
  const base = [quoteManualCommandArg(trimmed), ...args.map(quoteManualCommandArg)]
    .join(" ")
    .trim();
  const combined =
    envEntries.length === 0
      ? base
      : process.platform === "win32"
        ? [
            ...envEntries.map(([key, value]) => `set "${key}=${value.replace(/"/gu, '\\"')}"`),
            base,
          ].join(" && ")
        : `${envEntries.map(([key, value]) => `${key}=${quoteManualCommandArg(value)}`).join(" ")} ${base}`;
  if (!combined || combined.length > 512) return undefined;
  if (hasEmbeddedCredentials(combined)) return undefined;
  return combined;
}

class TailByteBuffer {
  readonly #chunks: Buffer[] = [];
  #bytes = 0;
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.#limit) {
      this.#chunks.length = 0;
      this.#chunks.push(Buffer.from(chunk.subarray(chunk.length - this.#limit)));
      this.#bytes = this.#limit;
      return;
    }
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    while (this.#bytes > this.#limit && this.#chunks.length > 1) {
      const oldest = this.#chunks.shift()!;
      this.#bytes -= oldest.length;
    }
    if (this.#bytes > this.#limit && this.#chunks.length === 1) {
      const only = this.#chunks[0]!;
      const excess = this.#bytes - this.#limit;
      this.#chunks[0] = Buffer.from(only.subarray(excess));
      this.#bytes = this.#limit;
    }
  }

  toString(): string {
    if (this.#chunks.length === 0) return "";
    const merged = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks);
    // Avoid leading replacement character if trimming cut through a multi-byte UTF-8 sequence.
    let start = 0;
    while (start < merged.length && (merged.readUInt8(start) & 0xc0) === 0x80) start += 1;
    return merged.subarray(start).toString("utf8");
  }
}

/** Fixed adapter-owned commands only. No shell, prompt input, or raw output in errors. */
export function runInstallationCommand(
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  timeout = 30_000,
  cwd?: string,
  options?: RunInstallationCommandOptions,
): Promise<string> {
  const env = withNodeRuntimeOnPath(environment);
  const invocation = /\.[cm]?js$/i.test(command)
    ? commandInvocation(process.execPath, [command, ...args], env)
    : commandInvocation(command, args, env);
  const killGraceMs = Math.max(0, options?.killGraceMs ?? INSTALLATION_COMMAND_KILL_GRACE_MS);
  const commandText =
    options?.displayCommand === null
      ? undefined
      : readOptionalManualCommand(options?.displayCommand);
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.arguments, {
      env,
      cwd: cwd ?? env.HOME ?? env.USERPROFILE ?? homedir(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });

    const stdoutBuf = new TailByteBuffer(MAX_STDOUT_BYTES);
    const stderrBuf = new TailByteBuffer(MAX_STDERR_BYTES);
    let settled = false;
    let closed = false;
    let timedOut = false;
    let lastSignal: NodeJS.Signals | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (safetyTimer !== undefined) clearTimeout(safetyTimer);
      timeoutTimer = undefined;
      killTimer = undefined;
      safetyTimer = undefined;
    };

    const rejectStructured = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnErrorCode?: string,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      const rawStderr = stderrBuf.toString();
      const rawStdout = stdoutBuf.toString();
      const stderrSummary = sanitizeInstallationOutput(rawStderr, { maxLines: 4, maxChars: 360 });
      const stdoutSummary = sanitizeInstallationOutput(rawStdout, { maxLines: 4, maxChars: 360 });
      const stderrLog = sanitizeInstallationOutput(rawStderr, { maxLines: 40, maxChars: 2000 });
      reject(
        new InstallationCommandError(
          timedOut
            ? "Harness command timed out"
            : "Harness command failed; check the native installation and retry",
          {
            timedOut,
            timeoutMs: timeout,
            durationMs: Math.max(0, Date.now() - startedAt),
            exitCode,
            signal: signal ?? lastSignal,
            ...(commandText ? { commandText } : {}),
            ...(stderrSummary ? { stderrSummary } : {}),
            ...(stdoutSummary ? { stdoutSummary } : {}),
            ...(stderrLog ? { stderrLog } : {}),
            ...(spawnErrorCode ? { spawnErrorCode } : {}),
          },
        ),
      );
    };

    child.stdout?.on("data", (chunk: Buffer) => stdoutBuf.append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrBuf.append(chunk));

    child.once("error", (error: NodeJS.ErrnoException) => {
      closed = true;
      rejectStructured(null, null, typeof error.code === "string" ? error.code : undefined);
    });

    child.once("close", (code, signal) => {
      closed = true;
      if (settled) return;
      if (!timedOut && code === 0 && signal === null) {
        settled = true;
        clearTimers();
        const stdout = stdoutBuf.toString();
        const stderr = stderrBuf.toString();
        resolve((stdout || stderr).trim());
        return;
      }
      rejectStructured(code, signal);
    });

    if (Number.isFinite(timeout) && timeout > 0) {
      timeoutTimer = setTimeout(() => {
        if (closed || settled) return;
        timedOut = true;
        const pid = child.pid;
        if (process.platform === "win32" && pid !== undefined) {
          lastSignal = "SIGTERM";
          // Request a graceful process-tree close before forcing /F after the grace window.
          try {
            execFile(
              resolveWindowsTaskkillPath(env),
              ["/PID", String(pid), "/T"],
              { windowsHide: true, timeout: Math.min(killGraceMs || 2_000, 4_000) },
              () => undefined,
            );
          } catch {
            // Fall through to forced tree kill after grace period.
          }
          killTimer = setTimeout(() => {
            if (closed || settled) return;
            lastSignal = "SIGKILL";
            void terminateWindowsProcessTree(pid, {
              env,
              hasExited: () => closed,
            });
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already-exited child.
            }
          }, killGraceMs);
        } else {
          lastSignal = "SIGTERM";
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore already-exited child.
          }
          killTimer = setTimeout(() => {
            if (closed || settled) return;
            lastSignal = "SIGKILL";
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already-exited child.
            }
          }, killGraceMs);
        }
        // Safety net in case a detached grandchild keeps stdout/stderr pipes open after SIGKILL.
        safetyTimer = setTimeout(() => {
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          rejectStructured(null, lastSignal ?? "SIGKILL");
        }, killGraceMs + POST_KILL_SAFETY_MS);
      }, timeout);
    }
  });
}

export function installationVersion(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^v?\d+(?:\.\d+){1,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value.trim())
  )
    throw new Error("Harness returned an invalid version");
  return value.trim().replace(/^v/, "");
}

export function versionFromOutput(output: string): string {
  return installationVersion(output.match(/\b\d+(?:\.\d+){1,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?\b/)?.[0]);
}

/** Preserve release/prerelease ordering; build metadata does not select an update. */
export function newerInstallationVersion(current: string, latest: string): boolean {
  const a = installationVersion(current).replace(/\+.*/, "");
  const b = installationVersion(latest).replace(/\+.*/, "");
  const coreA = a.replace(/-.*/, "").split(".").map(BigInt);
  const coreB = b.replace(/-.*/, "").split(".").map(BigInt);
  for (let i = 0; i < Math.max(coreA.length, coreB.length); i++) {
    if ((coreA[i] ?? 0n) !== (coreB[i] ?? 0n)) return (coreB[i] ?? 0n) > (coreA[i] ?? 0n);
  }
  const preA = a.includes("-") ? a.slice(a.indexOf("-") + 1).split(".") : [];
  const preB = b.includes("-") ? b.slice(b.indexOf("-") + 1).split(".") : [];
  if (!preA.length || !preB.length) return !!preA.length && !preB.length;
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    const x = preA[i];
    const y = preB[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) {
      if (BigInt(x) === BigInt(y)) continue;
      return BigInt(y) > BigInt(x);
    }
    if (numericX !== numericY) return numericX;
    return y > x;
  }
  return false;
}

/** Concurrent clicks share one update; checks cannot race its readback. */
export function createInstallationManager(options: {
  check(): Promise<InstallationState>;
  update(state: InstallationState): Promise<void>;
  manualUpdateCommand?: string | ((state: InstallationState) => string | undefined);
}) {
  let checking: Promise<InstallationState> | undefined;
  let updating: Promise<InstallationState> | undefined;
  const resolveManualCommand = (state: InstallationState): string | undefined =>
    typeof options.manualUpdateCommand === "function"
      ? options.manualUpdateCommand(state)
      : options.manualUpdateCommand;
  const check = () =>
    (checking ??= options.check().finally(() => {
      checking = undefined;
    }));
  return (action: "check" | "update", confirmedVersion?: string): Promise<InstallationState> => {
    if (updating) return updating;
    if (action === "check") return check();
    updating = (async () => {
      const before = await check();
      if (!before.updateAvailable) return before;
      if (!before.canUpdate)
        throw new Error(before.message ?? "This installation cannot be updated automatically");
      // Recheck the exact version before running the updater. A new target needs a new decision.
      if (
        (before.latestVerifiedVersion !== undefined || confirmedVersion !== undefined) &&
        before.latestVersion !== confirmedVersion
      )
        return { ...before, confirmationRequired: true as const };
      try {
        await options.update(before);
      } catch (error) {
        const commandError = readInstallationCommandError(error);
        if (commandError && !commandError.commandText) {
          const fallback = resolveManualCommand(before);
          if (fallback) {
            throw new InstallationCommandError(
              error instanceof Error ? error.message : "Harness command failed",
              {
                ...commandError,
                commandText: fallback,
              },
            );
          }
        }
        throw error;
      }
      const after = await check();
      if (after.currentVersion === before.currentVersion) {
        const manualUpdateCommand = resolveManualCommand(before);
        throw new InstallationDiagnosticError(
          "version_unconfirmed",
          "The Harness version did not change; check the native updater and retry",
          manualUpdateCommand ? { manualUpdateCommand } : undefined,
        );
      }
      return after;
    })().finally(() => {
      updating = undefined;
    });
    return updating;
  };
}

export async function fetchInstallationText(url: string): Promise<string> {
  const request = async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error("Could not check the latest Harness version");
    return response.text();
  };
  try {
    return await request();
  } catch (error) {
    if (
      error instanceof DOMException &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    )
      throw error;
    return request();
  }
}
