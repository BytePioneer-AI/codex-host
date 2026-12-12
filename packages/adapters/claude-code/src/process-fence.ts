import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { compactCloseDiagnostic } from "./close-diagnostics.js";

/** Bounded within the Host ExternalThreadIdleRelease CLOSE_TIMEOUT_MS (60s) budget. */
export const DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS = 45_000;

/**
 * One `taskkill` at a time per Host process: several Sessions releasing together would otherwise
 * contend for WMI enumeration and each look stuck at the shutdown timeout.
 */
let windowsTaskkillQueue: Promise<void> = Promise.resolve();

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // EPERM from the existence probe means the group still exists (macOS can report it while
    // exiting). Keep waiting; only ESRCH proves absence. Actual signal failures still reject.
    if (signal === 0 && (error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

/**
 * `taskkill.exe` is resolved through SystemRoot only: a bare name would run whatever `taskkill`
 * the child environment's PATH happens to expose.
 */
function windowsTaskkillPath(): string {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !path.win32.isAbsolute(root)) throw new Error("Windows SystemRoot is unavailable");
  return path.win32.join(root, "System32", "taskkill.exe");
}

/** Keeps the underlying `taskkill` outcome inspectable instead of a bare timeout. */
function taskkillFailureDetail(error: unknown, stderr?: string | Buffer): string {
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
  const detail = compactCloseDiagnostic(rawStderr);
  if (detail) {
    parts.push(`stderr=${detail}`);
  } else {
    const message = compactCloseDiagnostic(error instanceof Error ? error.message : String(error));
    if (message) parts.push(`error=${message}`);
  }
  return parts.join(", ");
}

/**
 * A live root is what makes `/T` meaningful: it is the only handle that enumerates this tree, and
 * once the PID is dead Windows may have reissued it to an unrelated process. `taskkill` is
 * therefore only ever issued for a running root, and a dead one is never signalled.
 */
function windowsRootExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Nothing was killed, so nothing is confirmed. A dying root proves neither that `/T` enumerated the
 * tree nor that inherited descendants exited, and "a kill was attempted earlier" is not evidence of
 * either — reporting success here would release an old Session while its descendants may still run.
 * Only a `taskkill` that actually completes is allowed to confirm this tree.
 */
function unconfirmedWindowsRoot(reason: string): never {
  throw new Error(`Claude process tree cannot be confirmed after ${reason}`);
}

/**
 * Serializes `taskkill /T /F` within the Host process, and always releases its queue slot so a
 * failed attempt never stalls the Sessions queued behind it.
 */
async function taskkillWindowsProcessTree(
  child: ChildProcess,
  pid: number,
  timeoutMs: number,
  exited: Promise<void>,
): Promise<void> {
  if (windowsRootExited(child)) unconfirmedWindowsRoot("its Windows root exited");

  const enqueuedAt = Date.now();
  const deadline = enqueuedAt + timeoutMs;
  const previous = windowsTaskkillQueue;
  const slot = Promise.withResolvers<void>();
  windowsTaskkillQueue = previous.then(() => slot.promise);
  // Released once the queued kill finished; a guard keeps the promise settled exactly once.
  let released = false;
  const releaseSlot = (): void => {
    if (released) return;
    released = true;
    slot.resolve();
  };

  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  const queueStatus = await Promise.race([
    previous.then(() => "ready" as const),
    exited.then(() => "exited" as const),
    new Promise<"timeout">((resolve) => {
      queueTimer = setTimeout(() => resolve("timeout"), timeoutMs);
    }),
  ]).finally(() => clearTimeout(queueTimer));

  // A root that dies while queued leaves no kill to issue: its PID may already belong to an
  // unrelated process by now. Waiting is pointless, but it is still no confirmation.
  if (queueStatus === "exited" || windowsRootExited(child)) {
    releaseSlot();
    unconfirmedWindowsRoot(
      `its Windows root exited after ${Date.now() - enqueuedAt}ms in the termination queue`,
    );
  }
  if (queueStatus === "timeout" || deadline <= Date.now()) {
    releaseSlot();
    throw new Error(
      `Claude process tree did not stop: taskkill timed out waiting in the termination queue after ${timeoutMs}ms`,
    );
  }

  // Wait for `taskkill` itself. The root's exit only says its own process ended: `/T` may still be
  // enumerating the tree, descendants may still hold inherited pipes, and a late `Access is denied`
  // would be lost — so the root exiting first must not be mistaken for a finished kill.
  const detail = await new Promise<string | undefined>((resolve) => {
    try {
      // `timeout: 0` disables the bound, so the last millisecond of the budget is still a bound.
      execFile(
        windowsTaskkillPath(),
        ["/PID", String(pid), "/T", "/F"],
        { timeout: Math.max(1, deadline - Date.now()), windowsHide: true },
        (error, _stdout, stderr) => {
          releaseSlot();
          resolve(error ? taskkillFailureDetail(error, stderr) : undefined);
        },
      );
    } catch (error) {
      releaseSlot();
      resolve(taskkillFailureDetail(error));
    }
  });
  if (detail) throw new Error(`Claude process tree did not stop: taskkill failed (${detail})`);
}

/**
 * The SDK spawn hook creates an owned process group on Unix, including wrapper children.
 * `exited` resolves when the owned root exits; on Windows it only shortens the wait for a queue
 * slot, because the kill itself is confirmed by `taskkill` completing.
 */
export async function closeClaudeProcessGroup(
  child: ChildProcess,
  timeoutMs: number,
  retry: boolean,
  exited: Promise<void>,
): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    await taskkillWindowsProcessTree(child, pid, timeoutMs, exited);
    return;
  }
  const stopGroup = (signal: "SIGTERM" | "SIGKILL"): boolean => {
    // The initial shutdown can reach descendants after the wrapper exits. On retries,
    // only the original root can establish ownership of a still-present numeric PGID.
    if (retry && (child.exitCode !== null || child.signalCode !== null)) {
      if (!signalGroup(pid, 0)) return false;
      throw new Error("Claude process group ownership cannot be confirmed after its root exited");
    }
    return signalGroup(pid, signal);
  };
  if (!stopGroup("SIGTERM")) return;
  const gracefulDeadline = Date.now() + timeoutMs;
  while (Date.now() < gracefulDeadline) {
    if (!signalGroup(pid, 0)) return;
    await delay(10);
  }
  if (!stopGroup("SIGKILL")) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!signalGroup(pid, 0)) return;
    await delay(10);
  }
  throw new Error("Claude SDK process group did not exit");
}
