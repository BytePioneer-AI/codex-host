import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";

/** Bounded within Host ExternalThreadIdleRelease CLOSE_TIMEOUT_MS (60s). */
export const WINDOWS_TASKKILL_TIMEOUT_MS = 45_000;
const MAX_DIAGNOSTIC_LENGTH = 400;

let taskkillQueue: Promise<void> = Promise.resolve();

function windowsTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  return root && path.win32.isAbsolute(root)
    ? path.win32.join(root, "System32", "taskkill.exe")
    : "taskkill";
}

function compactDiagnostic(value: string): string {
  const sanitized = sanitizeDiagnosticTail(value).replace(/\s+/gu, " ").trim();
  return sanitized.length <= MAX_DIAGNOSTIC_LENGTH
    ? sanitized
    : `${sanitized.slice(0, MAX_DIAGNOSTIC_LENGTH)}...`;
}

function formatTaskkillError(error: unknown, stderr?: string | Buffer): string {
  const info = (
    typeof error === "object" && error !== null ? error : {}
  ) as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: NodeJS.Signals | null;
    stderr?: unknown;
  };
  const parts = [
    ...(info.code != null ? [`code=${String(info.code)}`] : []),
    ...(info.signal ? [`signal=${info.signal}`] : []),
    `killed=${Boolean(info.killed)}`,
  ];
  const rawStderr =
    typeof stderr === "string"
      ? stderr
      : Buffer.isBuffer(stderr)
        ? stderr.toString("utf8")
        : typeof info.stderr === "string"
          ? info.stderr
          : "";
  const detail = compactDiagnostic(rawStderr);
  if (detail) parts.push(`stderr=${detail}`);
  else {
    const message = compactDiagnostic(error instanceof Error ? error.message : String(error));
    if (message) parts.push(`error=${message}`);
  }
  return `taskkill failed (${parts.join(", ")})`;
}

/**
 * Serializes Windows `taskkill /T /F` calls within the Host process to avoid WMI contention,
 * converges early if the child exits, and returns a redacted diagnostic string on failure.
 */
export async function terminateWindowsProcessTree(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">,
  exited: Promise<void>,
  timeoutMs = WINDOWS_TASKKILL_TIMEOUT_MS,
): Promise<string | undefined> {
  const exitedNow = () => child.exitCode !== null || child.signalCode !== null;
  if (!child.pid || exitedNow()) return undefined;

  const deadline = Date.now() + timeoutMs;
  const previous = taskkillQueue;
  const slot = Promise.withResolvers<void>();
  taskkillQueue = previous.then(() => slot.promise);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const status = await Promise.race([
    previous.then(() => "ready" as const),
    exited.then(() => "exited" as const),
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
    }),
  ]).finally(() => clearTimeout(timer));

  if (status === "exited" || exitedNow()) {
    slot.resolve();
    return undefined;
  }
  const remainingMs = deadline - Date.now();
  if (status === "timeout" || remainingMs <= 0) {
    slot.resolve();
    return `taskkill timed out waiting in termination queue after ${timeoutMs}ms`;
  }

  const execution = new Promise<string | undefined>((resolve) => {
    try {
      execFile(
        windowsTaskkillPath(),
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: remainingMs },
        (error, _stdout, stderr) => {
          slot.resolve();
          resolve(error && !exitedNow() ? formatTaskkillError(error, stderr) : undefined);
        },
      );
    } catch (error) {
      slot.resolve();
      resolve(exitedNow() ? undefined : formatTaskkillError(error));
    }
  });
  return Promise.race([execution, exited.then(() => undefined)]);
}

export interface ProcessTerminationOptions {
  detached?: boolean;
  termGraceMs?: number;
}

export async function waitForProcessExit(
  exited: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function signalTarget(target: number, value: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32" || pid <= 0) return false;
  return signalTarget(-pid, 0);
}

/** Dispatches termination while the owned process or its POSIX process group is still alive. */
export async function terminateProcessTree(
  child: ChildProcess,
  exited: Promise<void>,
  { detached = false, termGraceMs = 500 }: ProcessTerminationOptions = {},
): Promise<string | undefined> {
  const pid = child.pid;
  const leaderExited = child.exitCode !== null || child.signalCode !== null;
  if (!pid) return;
  if (process.platform === "win32") {
    if (leaderExited) return;
    const detail = await terminateWindowsProcessTree(child, exited);
    if (!detail) return;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may have already exited between checks.
      }
    }
    return child.exitCode !== null ||
      child.signalCode !== null ||
      (await waitForProcessExit(exited, 3_000))
      ? undefined
      : detail;
  }
  if (!detached && leaderExited) return;

  const target = detached ? -pid : pid;
  const signal = (value: NodeJS.Signals | 0) => signalTarget(target, value);
  if (leaderExited && !signal(0)) return;
  if (!signal("SIGTERM")) return;
  const deadline = Date.now() + termGraceMs;
  const parentExited = leaderExited || (await waitForProcessExit(exited, termGraceMs));
  if (parentExited && (!detached || !signal(0))) return;
  // A tool can outlive the group leader after SIGTERM. Give it the remaining grace period.
  if (parentExited) {
    while (signal(0) && Date.now() < deadline) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(25, Math.max(0, deadline - Date.now()))),
      );
    }
    if (!signal(0)) return;
  }
  signal("SIGKILL");
  return child.exitCode !== null ||
    child.signalCode !== null ||
    (await waitForProcessExit(exited, 3_000))
    ? undefined
    : "ACP process did not exit after SIGKILL";
}
