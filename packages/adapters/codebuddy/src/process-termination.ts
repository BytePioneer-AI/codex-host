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
          resolve(error ? formatTaskkillError(error, stderr) : undefined);
        },
      );
    } catch (error) {
      slot.resolve();
      resolve(formatTaskkillError(error));
    }
  });
  return Promise.race([execution, exited.then(() => undefined)]);
}
