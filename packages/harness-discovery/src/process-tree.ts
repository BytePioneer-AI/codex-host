import { execFile, spawnSync } from "node:child_process";
import path from "node:path";

export const DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS = 10_000;
export const DEFAULT_WINDOWS_TASKKILL_SYNC_TIMEOUT_MS = 2_000;

const WINDOWS_TASKKILL_QUEUE_SYMBOL = Symbol.for("codexhost.windowsTaskkillQueue");

type GlobalTaskkillQueueHost = typeof globalThis & {
  [WINDOWS_TASKKILL_QUEUE_SYMBOL]?: Promise<void>;
};

export interface TerminateWindowsProcessTreeOptions {
  /** Maximum total wait (queue wait + taskkill execution) in milliseconds. */
  timeoutMs?: number;
  /** Optional promise that settles when the target root process exits. */
  exited?: Promise<void>;
  /** Optional fast check indicating the target process already exited. */
  hasExited?: () => boolean;
  /** Environment used to resolve SystemRoot\System32\taskkill.exe. */
  env?: NodeJS.ProcessEnv;
  /** Optional liveness check override (defaults to `isProcessAlive`). */
  checkAlive?: (pid: number) => boolean;
}

export interface WindowsProcessTreeTerminationResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly timedOut?: boolean;
  readonly error?: unknown;
  readonly stderr?: string;
}

export interface TerminateWindowsProcessTreeSyncOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  checkAlive?: (pid: number) => boolean;
}

/**
 * Resolves `taskkill.exe` via `SystemRoot` to avoid PATH hijacking on Windows,
 * falling back to `taskkill.exe` if `SystemRoot` is absent or not an absolute path.
 */
export function resolveWindowsTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  return root && path.win32.isAbsolute(root)
    ? path.win32.join(root, "System32", "taskkill.exe")
    : "taskkill.exe";
}

/** Returns whether the OS currently reports a live process for `pid`. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code !== "ESRCH";
  }
}

function enqueueTaskkillSlot(): { previous: Promise<void>; release: () => void } {
  const host = globalThis as GlobalTaskkillQueueHost;
  const previous = host[WINDOWS_TASKKILL_QUEUE_SYMBOL] ?? Promise.resolve();
  let release!: () => void;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  host[WINDOWS_TASKKILL_QUEUE_SYMBOL] = previous.then(() => slot);
  return { previous, release };
}

function normalizeStderr(stderr: string | Buffer | undefined): string | undefined {
  if (typeof stderr === "string") return stderr.length > 0 ? stderr : undefined;
  if (Buffer.isBuffer(stderr)) {
    const decoded = stderr.toString("utf8");
    return decoded.length > 0 ? decoded : undefined;
  }
  return undefined;
}

/**
 * Serializes Windows `taskkill.exe /PID <pid> /T /F` calls across the entire Node process
 * to prevent concurrent WMI/process-enumeration storms, checks liveness via `process.kill(pid, 0)`
 * before dispatching, and enforces a bounded timeout with `windowsHide: true`.
 */
export async function terminateWindowsProcessTree(
  pid: number | undefined,
  options: TerminateWindowsProcessTreeOptions = {},
): Promise<WindowsProcessTreeTerminationResult> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return { ok: true, skipped: true };
  }

  const checkAlive = options.checkAlive ?? isProcessAlive;
  const isGone = () => Boolean(options.hasExited?.()) || !checkAlive(pid);
  if (isGone()) {
    return { ok: true, skipped: true };
  }

  const rawTimeout = options.timeoutMs ?? DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  const { previous, release } = enqueueTaskkillSlot();
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    release();
  };

  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  const waitCandidates: Array<Promise<"ready" | "exited" | "timeout">> = [
    previous.then(() => "ready" as const),
    new Promise<"timeout">((resolve) => {
      queueTimer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
      queueTimer.unref?.();
    }),
  ];
  if (options.exited) {
    waitCandidates.push(options.exited.then(() => "exited" as const));
  }

  const queueState = await Promise.race(waitCandidates).finally(() => {
    clearTimeout(queueTimer);
  });

  if (queueState === "exited" || isGone()) {
    releaseOnce();
    return { ok: true, skipped: true };
  }

  const remainingMs = deadline - Date.now();
  if (queueState === "timeout" || remainingMs <= 0) {
    releaseOnce();
    return { ok: false, timedOut: true };
  }

  const taskkillPath = resolveWindowsTaskkillPath(options.env);
  const execution = new Promise<WindowsProcessTreeTerminationResult>((resolve) => {
    try {
      execFile(
        taskkillPath,
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: remainingMs },
        (error, _stdout, stderr) => {
          releaseOnce();
          if (!error) {
            resolve({ ok: true });
            return;
          }
          if (isGone()) {
            resolve({ ok: true, skipped: true });
            return;
          }
          const errInfo = error as NodeJS.ErrnoException & { killed?: boolean };
          const text = normalizeStderr(stderr);
          resolve({
            ok: false,
            ...(errInfo.killed ? { timedOut: true } : {}),
            error,
            ...(text !== undefined ? { stderr: text } : {}),
          });
        },
      );
    } catch (error) {
      releaseOnce();
      if (isGone()) {
        resolve({ ok: true, skipped: true });
        return;
      }
      resolve({ ok: false, error });
    }
  });

  if (!options.exited) return execution;
  return Promise.race([
    execution,
    options.exited.then((): WindowsProcessTreeTerminationResult => ({ ok: true, skipped: true })),
  ]);
}

/**
 * Synchronous Windows process-tree kill reserved strictly for `process.on("exit")` hooks
 * where the Node event loop cannot execute async callbacks.
 */
export function terminateWindowsProcessTreeSync(
  pid: number | undefined,
  options: TerminateWindowsProcessTreeSyncOptions = {},
): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  const checkAlive = options.checkAlive ?? isProcessAlive;
  if (!checkAlive(pid)) return;
  const rawTimeout = options.timeoutMs ?? DEFAULT_WINDOWS_TASKKILL_SYNC_TIMEOUT_MS;
  const timeout =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_WINDOWS_TASKKILL_SYNC_TIMEOUT_MS;
  try {
    spawnSync(resolveWindowsTaskkillPath(options.env), ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout,
    });
  } catch {
    // Best-effort orphan cleanup during synchronous process teardown.
  }
}
