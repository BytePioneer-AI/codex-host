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

function decodeWindowsTaskkillOutput(value: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(value);
    } catch {
      return value.toString("latin1");
    }
  }
}

function toTaskkillBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.alloc(0);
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
        ? decodeWindowsTaskkillOutput(stderr)
        : typeof info.stderr === "string"
          ? info.stderr
          : Buffer.isBuffer(info.stderr)
            ? decodeWindowsTaskkillOutput(info.stderr)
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

function isClaudeProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

const WINDOWS_EN_SUCCESS =
  /^SUCCESS:\s*The process with PID (\d+) \(child process of PID (\d+)\) has been terminated\.$/u;
const WINDOWS_EN_ERROR =
  /^ERROR:\s*The process with PID (\d+) \(child process of PID (\d+)\) could not be terminated\.$/u;
const WINDOWS_ZH_SUCCESS =
  /^成功\s*[:：]\s*已终止\s+PID\s*(?:为\s*)?(\d+)\s*\(\s*属于\s+PID\s*(?:为\s*)?(\d+)\s+子进程\s*\)的进程。$/u;
const WINDOWS_ZH_ERROR =
  /^错误\s*[:：]\s*无法终止\s+PID\s*(?:为\s*)?(\d+)\s*\(\s*属于\s+PID\s*(?:为\s*)?(\d+)\s+子进程\s*\)的进程。$/u;
const WINDOWS_REASON_EN = /^Reason:\s+(.+)$/u;
const WINDOWS_REASON_ZH = /^原因\s*[:：]\s*(.+)$/u;

function matchClaudeWindowsReason(line: string): string | null {
  const match = WINDOWS_REASON_EN.exec(line) ?? WINDOWS_REASON_ZH.exec(line);
  const reason = match?.[1]?.trim();
  if (!reason || !/[.。]$/u.test(reason)) return null;
  return reason;
}

function isAbsentClaudeProcessReason(reason: string, pid: number): boolean {
  if (/^There is no running instance of the task\.$/u.test(reason)) return true;
  if (/^没有此任务的实例在运行。$/u.test(reason)) return true;
  const english = /^The process "(\d+)" not found\.$/u.exec(reason);
  if (english) return Number(english[1]) === pid;
  const chinese = /^没有找到进程\s*"(\d+)"。$/u.exec(reason);
  return chinese !== null && Number(chinese[1]) === pid;
}

interface ClaudeWindowsProcessReport {
  readonly pid: number;
  readonly parent: number;
  readonly failed: boolean;
}

function parseClaudeWindowsProcessReports(
  stdout: Buffer,
  stderr: Buffer,
): ClaudeWindowsProcessReport[] | null {
  const stdoutLines = decodeWindowsTaskkillOutput(stdout)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const stderrLines = decodeWindowsTaskkillOutput(stderr)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (stderrLines.length === 0 || stderrLines.length % 2 !== 0) return null;
  const reports = new Map<number, ClaudeWindowsProcessReport>();
  const addReport = (report: ClaudeWindowsProcessReport): boolean => {
    if (report.pid <= 0 || report.pid > 0x7fffffff || reports.has(report.pid)) return false;
    reports.set(report.pid, report);
    return true;
  };
  for (const line of stdoutLines) {
    const match = WINDOWS_EN_SUCCESS.exec(line) ?? WINDOWS_ZH_SUCCESS.exec(line);
    if (!match) return null;
    if (!addReport({ pid: Number(match[1]), parent: Number(match[2]), failed: false })) {
      return null;
    }
  }
  for (let index = 0; index < stderrLines.length; index += 2) {
    const line = stderrLines[index]!;
    const reason = matchClaudeWindowsReason(stderrLines[index + 1]!);
    const match = WINDOWS_EN_ERROR.exec(line) ?? WINDOWS_ZH_ERROR.exec(line);
    if (!match || !reason) return null;
    const pid = Number(match[1]);
    if (!isAbsentClaudeProcessReason(reason, pid)) return null;
    if (!addReport({ pid, parent: Number(match[2]), failed: true })) return null;
  }
  return reports.size === 0 ? null : [...reports.values()];
}

function claudeWindowsReportsAllExited(
  child: ChildProcess,
  root: number,
  reports: readonly ClaudeWindowsProcessReport[],
): boolean {
  for (const report of reports) {
    if (report.pid === root) {
      if (!windowsRootExited(child) && isClaudeProcessAlive(root)) return false;
    } else if (isClaudeProcessAlive(report.pid)) {
      return false;
    }
  }
  return true;
}

function waitForClaudeWindowsTreeExit(
  child: ChildProcess,
  root: number,
  reports: readonly ClaudeWindowsProcessReport[],
  deadline: number,
  exited: Promise<void>,
): Promise<boolean> {
  const check = (): boolean => claudeWindowsReportsAllExited(child, root, reports);
  if (check()) return Promise.resolve(true);
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      if (typeof child.off === "function") child.off("exit", onExit);
      resolve(value);
    };
    const checkAndFinish = (): void => {
      if (check()) finish(true);
    };
    const onExit = (): void => checkAndFinish();
    const pollTimer = setInterval(checkAndFinish, Math.min(10, Math.max(1, remainingMs)));
    pollTimer.unref?.();
    const deadlineTimer = setTimeout(() => {
      checkAndFinish();
      finish(false);
    }, remainingMs);
    deadlineTimer.unref?.();
    if (typeof child.once === "function") child.once("exit", onExit);
    void exited.then(onExit, onExit);
    checkAndFinish();
  });
}

async function confirmedClaudeWindowsTreeExit(
  child: ChildProcess,
  root: number,
  stdout: Buffer,
  stderr: Buffer,
  deadline: number,
  exited: Promise<void>,
): Promise<boolean> {
  const reports = parseClaudeWindowsProcessReports(stdout, stderr);
  if (!reports) return false;
  const byPid = new Map(reports.map((report) => [report.pid, report]));
  const rootReport = byPid.get(root);
  if (!rootReport || rootReport.parent !== process.pid) return false;
  for (const report of reports) {
    const visited = new Set<number>();
    let current = report;
    while (current.pid !== root) {
      if (visited.has(current.pid)) return false;
      visited.add(current.pid);
      const parent = byPid.get(current.parent);
      if (!parent) return false;
      current = parent;
    }
  }
  for (const report of reports) {
    if (report.failed && report.pid !== root && isClaudeProcessAlive(report.pid)) return false;
  }
  if (!(await waitForClaudeWindowsTreeExit(child, root, reports, deadline, exited))) return false;
  return claudeWindowsReportsAllExited(child, root, reports);
}

type ExecFileFailure = Error & {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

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
  const result = await new Promise<{
    error: ExecFileFailure | null;
    stdout: Buffer;
    stderr: Buffer;
  }>((resolve) => {
    let settled = false;
    const finish = (error: ExecFileFailure | null, stdout?: unknown, stderr?: unknown): void => {
      if (settled) return;
      settled = true;
      releaseSlot();
      resolve({
        error,
        stdout: toTaskkillBuffer(stdout),
        stderr: toTaskkillBuffer(stderr),
      });
    };
    try {
      // `timeout: 0` disables the bound, so the last millisecond of the budget is still a bound.
      execFile(
        windowsTaskkillPath(),
        ["/PID", String(pid), "/T", "/F"],
        {
          timeout: Math.max(1, deadline - Date.now()),
          windowsHide: true,
          encoding: "buffer",
        },
        (error, stdout, stderr) => {
          finish(error as ExecFileFailure | null, stdout, stderr);
        },
      );
    } catch (error) {
      finish(error as ExecFileFailure);
    }
  });
  if (!result.error) return;
  const detail = taskkillFailureDetail(result.error, result.stderr);
  const numericCode =
    typeof result.error.code === "number"
      ? result.error.code
      : typeof result.error.code === "string" && /^\d+$/u.test(result.error.code)
        ? Number(result.error.code)
        : undefined;
  if (
    (numericCode === 128 || numericCode === 255) &&
    (await confirmedClaudeWindowsTreeExit(
      child,
      pid,
      result.stdout,
      result.stderr,
      deadline,
      exited,
    ))
  ) {
    return;
  }
  throw new Error(`Claude process tree did not stop: taskkill failed (${detail})`);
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
