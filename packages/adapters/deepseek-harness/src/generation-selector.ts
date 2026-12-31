import { spawn, type ChildProcess } from "node:child_process";

import { filterAmbientNodeWarnings, sanitizeDiagnosticTail } from "@codexhost/harness-adapter";

import {
  DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS,
  WINDOWS_ROOT_EXITED_PATTERN,
  WINDOWS_TASKKILL_ROOT_NOT_FOUND_PATTERN,
  deepSeekEnvironment,
  deepSeekProcessInvocation,
  killDeepSeekProcessTree,
  resolveDeepSeekCommand,
  type DeepSeekCommandInvocation,
} from "./executable.js";

import {
  DEEPSEEK_MINIMUM_VERSION,
  isSupportedDeepSeekVersion,
  type DeepSeekModernVersion,
} from "./profiles/profile.js";

export type DeepSeekProtocolGeneration = "modern";

export interface DeepSeekExecutableGeneration {
  readonly generation: DeepSeekProtocolGeneration;
  readonly version: DeepSeekModernVersion;
  readonly command: DeepSeekCommandInvocation;
}

export type DeepSeekGenerationProbeErrorCode =
  | "authenticationRequired"
  | "notInstalled"
  | "unavailable"
  | "protocolError"
  | "processExited"
  | "cancelled"
  | "unsupported";

export class DeepSeekGenerationProbeError extends Error {
  readonly retryable: boolean;
  readonly cleanupFailed: boolean;
  readonly stderrTail?: string;

  constructor(
    readonly code: DeepSeekGenerationProbeErrorCode,
    message: string,
    options?: ErrorOptions & {
      readonly retryable?: boolean;
      readonly cleanupFailed?: boolean;
      readonly stderrTail?: string;
    },
  ) {
    super(message, options);
    this.name = "DeepSeekGenerationProbeError";
    this.retryable = options?.retryable ?? (code === "unavailable" || code === "processExited");
    this.cleanupFailed = options?.cleanupFailed ?? false;
    if (options?.stderrTail !== undefined) this.stderrTail = options.stderrTail;
  }
}

export interface ProbeDeepSeekGenerationOptions {
  readonly command?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly outputLimitBytes?: number;
}

export interface DeepSeekGenerationProbeDependencies {
  spawn(
    command: string,
    args: string[],
    options: {
      env: NodeJS.ProcessEnv;
      detached: boolean;
      stdio: "pipe";
      windowsHide: true;
      windowsVerbatimArguments?: boolean;
    },
  ): ChildProcess;
  terminateProcessTree(child: ChildProcess, timeoutMs: number): void | Promise<void>;
}

// `dsh --version` competes with the rest of startup for CPU and disk; 5 s was not always enough.
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 1_000;
const DEFAULT_OUTPUT_LIMIT_BYTES = 16 * 1024;
const DIAGNOSTIC_RAW_TAIL_BYTES = 16 * 1024;
const MAX_TIMER_MILLISECONDS = 2_147_483_647;
const NUMERIC_IDENTIFIER = String.raw`(?:0|[1-9]\d*)`;
const PRERELEASE_IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER_PATTERN = new RegExp(
  String.raw`^${NUMERIC_IDENTIFIER}\.${NUMERIC_IDENTIFIER}\.${NUMERIC_IDENTIFIER}` +
    String.raw`(?:-${PRERELEASE_IDENTIFIER}(?:\.${PRERELEASE_IDENTIFIER})*)?` +
    String.raw`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`,
  "u",
);

export const DEEPSEEK_NEWEST_VERIFIED_VERSION = "0.4.0-rc.2";
/** Releases that passed the fixed-tag audit and the real CLI Gate, oldest first. */
export const DEEPSEEK_VERIFIED_VERSIONS: readonly string[] = [
  "0.1.7-rc.1",
  "0.1.7-rc.2",
  "0.2.0-rc.1",
  "0.2.0-rc.2",
  "0.2.1-rc.1",
  "0.2.1-rc.2",
  "0.2.1-rc.3",
  "0.2.1-rc.4",
  "0.2.1-rc.5",
  "0.2.2-rc.1",
  "0.2.2-rc.2",
  "0.2.2-rc.3",
  "0.2.2-rc.4",
  "0.2.2-rc.5",
  "0.3.0-rc.1",
  "0.3.0-rc.2",
  "0.3.0-rc.3",
  "0.3.0-rc.4",
  "0.3.0-rc.5",
  "0.4.0-rc.1",
  DEEPSEEK_NEWEST_VERIFIED_VERSION,
] as const;

/** Install command offered when the local CLI predates Session Format V4. */
export const DEEPSEEK_UPGRADE_COMMAND = "npm install -g @deepseek-ai/dsh@latest";

export const DEFAULT_DEEPSEEK_ENDPOINT = "http://127.0.0.1:3080/";
const MODERN_AUTHENTICATION_FINGERPRINT = Buffer.from(
  "dsh web authentication required; reopen the URL printed by dsh web.\n",
);
const MODERN_AUTHENTICATION_PROBE_TIMEOUT_MS = 1_000;

async function hasExactModernAuthenticationBody(response: Response): Promise<boolean> {
  if (
    response.status !== 401 ||
    response.headers.get("cache-control") !== "no-store" ||
    response.headers.get("content-type") !== "text/plain; charset=utf-8"
  ) {
    await response.body?.cancel().catch(() => undefined);
    return false;
  }
  const body = response.body;
  if (!body) return false;
  const reader = body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return offset === MODERN_AUTHENTICATION_FINGERPRINT.byteLength;
      if (
        offset + item.value.byteLength > MODERN_AUTHENTICATION_FINGERPRINT.byteLength ||
        !item.value.every(
          (byte: number, index: number) =>
            byte === MODERN_AUTHENTICATION_FINGERPRINT[offset + index],
        )
      ) {
        await reader.cancel().catch(() => undefined);
        return false;
      }
      offset += item.value.byteLength;
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

/** Identify the unauthenticated root served by supported Modern DSH without accepting credentials. */
export async function hasDeepSeekModernAuthenticationFingerprint(
  endpoint: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(MODERN_AUTHENTICATION_PROBE_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const requestInit: RequestInit = {
    method: "GET",
    credentials: "omit",
    redirect: "manual",
    signal: requestSignal,
  };
  let response: Response;
  try {
    response = await globalThis.fetch(endpoint, requestInit);
  } catch {
    return false;
  }
  if (
    response.status === 401 &&
    response.headers.get("cache-control") === "no-store" &&
    response.headers.get("content-type") === "text/html; charset=utf-8"
  ) {
    // DSH 0.4.0+ serves an HTML authentication page on `GET /` while keeping the plain-text
    // 401 fingerprint on `GET /connect`.
    await response.body?.cancel().catch(() => undefined);
    let connectUrl: string;
    try {
      connectUrl = new URL("connect", endpoint).href;
    } catch {
      return false;
    }
    let connectResponse: Response;
    try {
      connectResponse = await globalThis.fetch(connectUrl, requestInit);
    } catch {
      return false;
    }
    return hasExactModernAuthenticationBody(connectResponse);
  }
  return hasExactModernAuthenticationBody(response);
}

function loopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^(?:0|[1-9]\d{0,2})$/u.test(octet) && Number(octet) <= 255)
  );
}

/** Validate and canonicalize the only endpoint form eligible for local DSH wire probes. */
export function parseDeepSeekEndpoint(endpoint = DEFAULT_DEEPSEEK_ENDPOINT): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw probeError("protocolError", "DeepSeek Harness endpoint is invalid");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !loopbackHostname(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== "/"
  ) {
    throw probeError(
      "protocolError",
      "DeepSeek Harness endpoint must be an uncredentialed loopback HTTP root",
    );
  }
  if (parsed.searchParams.has("token")) {
    throw probeError(
      "authenticationRequired",
      "DeepSeek Harness Web bootstrap URL 不可作为连接端点；请关闭该实例，让 codexhost 启动本地 DSH Web。\nA DeepSeek Harness Web bootstrap URL cannot be used as an endpoint. Close that instance and let codexhost start the local DSH Web.",
    );
  }
  if (parsed.search !== "") {
    throw probeError("protocolError", "DeepSeek Harness endpoint must not contain a query");
  }
  return parsed.href;
}

function probeError(
  code: DeepSeekGenerationProbeErrorCode,
  message: string,
  options?: ErrorOptions & {
    readonly retryable?: boolean;
    readonly cleanupFailed?: boolean;
    readonly stderrTail?: string;
  },
): DeepSeekGenerationProbeError {
  return new DeepSeekGenerationProbeError(code, message, options);
}

function isMissingExecutableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function positiveSafeInteger(
  value: number,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new TypeError(
      `${name} must be a positive safe integer no greater than ${String(maximum)}`,
    );
  }
  return value;
}

function singleOutputLine(output: string): string | null {
  let line = output;
  if (line.endsWith("\r\n")) line = line.slice(0, -2);
  else if (line.endsWith("\n")) line = line.slice(0, -1);
  return line.length > 0 && !line.includes("\r") && !line.includes("\n") ? line : null;
}

/** Syntax-only check for one normative SemVer; support is decided separately. */
export function isDeepSeekSemVer(value: string): boolean {
  return SEMVER_PATTERN.test(value);
}

export function classifyDeepSeekVersionOutput(
  output: string,
  options?: { readonly desktopBundle?: boolean },
): Pick<DeepSeekExecutableGeneration, "generation" | "version"> {
  const version = singleOutputLine(output);
  if (version === null || !isDeepSeekSemVer(version)) {
    throw probeError(
      "protocolError",
      "DeepSeek Harness --version did not return exactly one semantic version",
    );
  }
  if (!isSupportedDeepSeekVersion(version)) {
    throw probeError("unsupported", olderThanMinimumMessage(version, options?.desktopBundle), {
      retryable: false,
    });
  }
  return { generation: "modern", version };
}

function olderThanMinimumMessage(version: string, desktopBundle = false): string {
  const zhUpgrade = desktopBundle
    ? "请在 DeepSeek Harness 桌面应用内更新或安装新版桌面端，然后重新运行连接诊断。"
    : `请运行 \`${DEEPSEEK_UPGRADE_COMMAND}\` 升级，然后重新运行连接诊断。`;
  const enUpgrade = desktopBundle
    ? "Update the DeepSeek Harness desktop app, then run connection diagnostics again."
    : `Run \`${DEEPSEEK_UPGRADE_COMMAND}\` to upgrade, then run connection diagnostics again.`;
  return (
    `当前 DeepSeek Harness 版本 ${version} 低于最低版本 ${DEEPSEEK_MINIMUM_VERSION}，不受支持。` +
    `${zhUpgrade}\n` +
    `DeepSeek Harness ${version} is older than the minimum version ${DEEPSEEK_MINIMUM_VERSION} and is not supported. ` +
    enUpgrade
  );
}

interface CapturedVersionOutput {
  readonly stdout: string;
  readonly stderr: string;
}

interface OutputBuffer {
  readonly chunks: Buffer[];
  bytes: number;
}

interface VersionProcessFailure {
  readonly error: DeepSeekGenerationProbeError;
  readonly requiresCleanup: boolean;
}

function appendOutput(target: OutputBuffer, value: unknown, limit: number): boolean {
  const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  if (target.bytes + chunk.byteLength > limit) return false;
  target.chunks.push(chunk);
  target.bytes += chunk.byteLength;
  return true;
}

function capturedText(output: OutputBuffer): string {
  return Buffer.concat(output.chunks, output.bytes).toString("utf8");
}

async function terminateVersionProcess(
  child: ChildProcess,
  closed: Promise<void>,
  cleanupTimeoutMs: number,
  dependencies: Pick<DeepSeekGenerationProbeDependencies, "terminateProcessTree">,
): Promise<Error | null> {
  const deadline = Date.now() + cleanupTimeoutMs;
  const failures: Error[] = [];
  try {
    await dependencies.terminateProcessTree(child, cleanupTimeoutMs);
  } catch (error) {
    failures.push(error instanceof Error ? error : new Error(String(error)));
  }
  const remaining = Math.max(0, deadline - Date.now());
  const closedInTime = await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), remaining);
    void closed.then(() => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
  if (!closedInTime) {
    failures.push(
      new Error("DeepSeek Harness version process did not close within cleanup bounds"),
    );
  } else if (
    failures.length === 1 &&
    (child.exitCode !== null || child.signalCode !== null) &&
    (WINDOWS_ROOT_EXITED_PATTERN.test(failures[0]!.message) ||
      WINDOWS_TASKKILL_ROOT_NOT_FOUND_PATTERN.test(failures[0]!.message))
  ) {
    return null;
  }
  return failures.length === 0
    ? null
    : new AggregateError(failures, "DeepSeek Harness version process cleanup failed");
}

async function captureVersionOutput(
  child: ChildProcess,
  input: {
    readonly invocationKind: DeepSeekCommandInvocation["kind"];
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
    readonly cleanupTimeoutMs: number;
    readonly outputLimitBytes: number;
  },
  dependencies: Pick<DeepSeekGenerationProbeDependencies, "terminateProcessTree">,
): Promise<CapturedVersionOutput> {
  const childStdout = child.stdout;
  const childStderr = child.stderr;
  const stdout: OutputBuffer = { chunks: [], bytes: 0 };
  const stderr: OutputBuffer = { chunks: [], bytes: 0 };
  let stderrDiagnosticTail = "";
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const lifetime = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let closeObserved = false;
  let resolveClosed = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let cleanup = (): void => undefined;

  const capture = new Promise<CapturedVersionOutput>((resolve, reject) => {
    let finished = false;
    const rejectOnce = (error: DeepSeekGenerationProbeError, requiresCleanup: boolean): void => {
      if (finished) return;
      finished = true;
      reject({ error, requiresCleanup } satisfies VersionProcessFailure);
    };
    const append = (target: OutputBuffer, value: unknown): void => {
      if (finished || appendOutput(target, value, input.outputLimitBytes)) return;
      rejectOnce(
        probeError("protocolError", "DeepSeek Harness --version exceeded the bounded output limit"),
        true,
      );
    };
    const onStdout = (value: unknown): void => append(stdout, value);
    const onStderr = (value: unknown): void => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      stderrDiagnosticTail = `${stderrDiagnosticTail}${chunk
        .subarray(Math.max(0, chunk.byteLength - DIAGNOSTIC_RAW_TAIL_BYTES))
        .toString("utf8")}`.slice(-DIAGNOSTIC_RAW_TAIL_BYTES);
      append(stderr, value);
    };
    const onError = (error: Error): void => {
      rejectOnce(
        isMissingExecutableError(error)
          ? probeError("notInstalled", "DeepSeek Harness executable is not installed")
          : probeError("processExited", "DeepSeek Harness --version could not start"),
        false,
      );
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      closeObserved = true;
      resolveClosed();
      if (finished) return;
      finished = true;
      if (code !== 0) {
        reject({
          error:
            input.invocationKind === "npx"
              ? probeError("notInstalled", "DeepSeek Harness package is not installed")
              : probeError(
                  "processExited",
                  `DeepSeek Harness --version exited ${
                    signal ? `with signal ${signal}` : `with code ${String(code)}`
                  }`,
                ),
          requiresCleanup: false,
        } satisfies VersionProcessFailure);
        return;
      }
      resolve({ stdout: capturedText(stdout), stderr: capturedText(stderr) });
    };
    const onAbort = (): void => {
      rejectOnce(
        input.signal?.aborted
          ? probeError("cancelled", "DeepSeek Harness version probe was cancelled")
          : probeError("unavailable", "DeepSeek Harness version probe timed out"),
        true,
      );
    };

    cleanup = (): void => {
      childStdout?.off("data", onStdout);
      childStderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
      lifetime.removeEventListener("abort", onAbort);
    };

    childStdout?.on("data", onStdout);
    childStderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("close", onClose);
    lifetime.addEventListener("abort", onAbort, { once: true });
    if (!childStdout || !childStderr) {
      rejectOnce(
        probeError("protocolError", "DeepSeek Harness --version did not expose piped output"),
        true,
      );
    } else if (lifetime.aborted) {
      onAbort();
    }
  });

  try {
    return await capture;
  } catch (value) {
    const failure = value as VersionProcessFailure;
    const stderrTail = sanitizeDiagnosticTail(stderrDiagnosticTail);
    if (!failure.requiresCleanup) {
      if (!stderrTail) throw failure.error;
      throw probeError(failure.error.code, failure.error.message, {
        cause: failure.error.cause,
        retryable: failure.error.retryable,
        stderrTail,
      });
    }
    const cleanupError = await terminateVersionProcess(
      child,
      closeObserved ? Promise.resolve() : closed,
      input.cleanupTimeoutMs,
      dependencies,
    );
    if (cleanupError) {
      throw probeError(
        "processExited",
        "DeepSeek Harness version probe failed and its process cleanup did not complete",
        {
          cause: new AggregateError([failure.error, cleanupError]),
          cleanupFailed: true,
          retryable: false,
          ...(stderrTail ? { stderrTail } : {}),
        },
      );
    }
    if (!stderrTail) throw failure.error;
    throw probeError(failure.error.code, failure.error.message, {
      cause: failure.error.cause,
      retryable: failure.error.retryable,
      stderrTail,
    });
  } finally {
    cleanup();
  }
}

const MACOS_ELECTRON_CODESIGN_STDERR_PATTERN =
  /^\[\d{4}\/\d{6}\.\d+:ERROR:(?:[A-Za-z0-9_./-]*\/)?codesign_util\.cc:\d+\]\s+SecCodeCopyGuestWithAttributes:/u;

function filterVersionProbeStderr(stderr: string): string {
  const withoutNodeWarnings = filterAmbientNodeWarnings(stderr);
  if (withoutNodeWarnings.length === 0) return "";
  const lines = withoutNodeWarnings.split(/\r?\n/u);
  const kept = lines.filter((line) => !MACOS_ELECTRON_CODESIGN_STDERR_PATTERN.test(line));
  if (kept.length === lines.length) return withoutNodeWarnings;
  const substantive = kept.filter((line) => line.trim().length > 0);
  return substantive.length === 0 ? "" : `${substantive.join("\n")}\n`;
}

export async function probeDeepSeekExecutableGeneration(
  options: ProbeDeepSeekGenerationOptions = {},
  dependencies: DeepSeekGenerationProbeDependencies = {
    spawn: (command, args, spawnOptions) => spawn(command, args, spawnOptions),
    terminateProcessTree: (child, timeoutMs) =>
      killDeepSeekProcessTree(child, process.platform, timeoutMs),
  },
): Promise<DeepSeekExecutableGeneration> {
  if (options.signal?.aborted) {
    throw probeError("cancelled", "DeepSeek Harness version probe was cancelled");
  }
  const timeoutMs = positiveSafeInteger(
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    "timeoutMs",
    MAX_TIMER_MILLISECONDS,
  );
  const cleanupTimeoutMs = positiveSafeInteger(
    options.cleanupTimeoutMs ??
      (process.platform === "win32"
        ? DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS
        : DEFAULT_CLEANUP_TIMEOUT_MS),
    "cleanupTimeoutMs",
    MAX_TIMER_MILLISECONDS,
  );
  const outputLimitBytes = positiveSafeInteger(
    options.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT_BYTES,
    "outputLimitBytes",
  );
  const environment = options.environment ?? process.env;
  const command = resolveDeepSeekCommand(options.command, environment);
  if (!command) {
    throw probeError("notInstalled", "No local DeepSeek Harness executable was found");
  }
  const invocation = deepSeekProcessInvocation(
    command.command,
    [...command.arguments, "--version"],
    environment,
  );
  let child: ChildProcess;
  try {
    child = dependencies.spawn(invocation.command, invocation.arguments, {
      env: deepSeekEnvironment(command.command, environment),
      detached: process.platform !== "win32",
      stdio: "pipe",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
  } catch (error) {
    throw isMissingExecutableError(error)
      ? probeError("notInstalled", "DeepSeek Harness executable is not installed")
      : probeError("processExited", "DeepSeek Harness --version could not start");
  }
  const output = await captureVersionOutput(
    child,
    {
      invocationKind: command.kind,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs,
      cleanupTimeoutMs,
      outputLimitBytes,
    },
    dependencies,
  );
  // Node >= 22 emits `(node:PID) [UNDICI-EHPA] Warning: ...` (plus a
  // `--trace-warnings` hint line) on stderr whenever the runtime injects
  // NODE_USE_ENV_PROXY, and Electron builds on macOS can emit a non-fatal
  // `codesign_util.cc` `SecCodeCopyGuestWithAttributes:` diagnostic. Those
  // lines carry no harness signal, so only stderr that survives filtering
  // counts as unexpected.
  const substantiveStderr = filterVersionProbeStderr(output.stderr);
  if (substantiveStderr.length > 0) {
    throw probeError("protocolError", "DeepSeek Harness --version wrote unexpected stderr", {
      stderrTail: sanitizeDiagnosticTail(substantiveStderr),
    });
  }
  return {
    ...classifyDeepSeekVersionOutput(output.stdout, {
      ...(command.desktopBundle ? { desktopBundle: true } : {}),
    }),
    command,
  };
}
