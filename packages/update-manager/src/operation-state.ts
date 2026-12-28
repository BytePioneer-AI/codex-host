import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import path from "node:path";

import {
  buildInterruptedUpdateStatus,
  isInterruptedUpdatePhase,
  parseUpdateStatus,
  type BackgroundUpdateStatus,
} from "./status.js";

const LOCK_FILE = "active-update-v1.lock";
const STATUS_FILE = "status-v1.json";
const UPDATER_LOG_FILE = "updater.log";
const TERMINAL_PHASES = new Set(["succeeded", "failed"]);
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 30, 70, 150, 300] as const;

export const OPERATION_ARTIFACT_FILES = {
  "windows-installer": "update.exe",
  "macos-dmg": "update.dmg",
  "linux-archive": "update.tar.gz",
} as const;

export interface DiscoveredUpdateStatus {
  statusPath: string;
  status: BackgroundUpdateStatus;
}

export interface UpdateOperationLock {
  readonly path: string;
  setStatusPath(statusPath: string): Promise<void>;
  transferTo(ownerPid: number): Promise<void>;
  release(): Promise<void>;
}

async function regularFile(filePath: string): Promise<boolean> {
  try {
    const metadata = await lstat(filePath);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function isUpdateOperationActive(stateDirectory: string): Promise<boolean> {
  if (!path.isAbsolute(stateDirectory)) throw new Error("update state directory must be absolute");
  return regularFile(path.join(stateDirectory, LOCK_FILE));
}

// Recover only the operation named by the lock, never an unrelated historical result.
export async function discoverActiveUpdateStatus(
  stateDirectory: string,
): Promise<DiscoveredUpdateStatus | null> {
  if (!path.isAbsolute(stateDirectory)) throw new Error("update state directory must be absolute");
  const lockPath = path.join(stateDirectory, LOCK_FILE);
  if (!(await regularFile(lockPath))) return null;
  try {
    const lock = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
    if (typeof lock.statusPath !== "string" || !path.isAbsolute(lock.statusPath)) return null;
    if (!(await regularFile(lock.statusPath))) return null;
    const status = parseUpdateStatus(JSON.parse(await readFile(lock.statusPath, "utf8")));
    if (TERMINAL_PHASES.has(status.phase)) return null;
    return { statusPath: lock.statusPath, status };
  } catch {
    return null;
  }
}

export async function discoverLatestUpdateStatus(
  stateDirectory: string,
): Promise<DiscoveredUpdateStatus | null> {
  if (!path.isAbsolute(stateDirectory)) throw new Error("update state directory must be absolute");
  let entries;
  try {
    entries = await readdir(stateDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const candidates: DiscoveredUpdateStatus[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith("update-"))
      continue;
    const statusPath = path.join(stateDirectory, entry.name, STATUS_FILE);
    if (!(await regularFile(statusPath))) continue;
    try {
      candidates.push({
        statusPath,
        status: parseUpdateStatus(JSON.parse(await readFile(statusPath, "utf8"))),
      });
    } catch {
      // Malformed local state is not authoritative for a later operation.
    }
  }
  candidates.sort((left, right) => right.status.updatedAt - left.status.updatedAt);
  return candidates[0] ?? null;
}

/** Restore the latest completed operation for 24 hours, including failures before service stop. */
export async function discoverRecentCompletedUpdateStatus(
  stateDirectory: string,
): Promise<DiscoveredUpdateStatus | null> {
  const latest = await discoverLatestUpdateStatus(stateDirectory);
  if (
    !latest ||
    !TERMINAL_PHASES.has(latest.status.phase) ||
    latest.status.updatedAt < Math.floor(Date.now() / 1000) - 24 * 60 * 60
  )
    return null;
  return latest;
}

export async function cleanupTerminalUpdateState(
  stateDirectory: string,
  options: { now?: number; retentionSeconds?: number } = {},
): Promise<void> {
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const retentionSeconds = options.retentionSeconds ?? 7 * 24 * 60 * 60;
  const artifacts: { file: string; updatedAt: number }[] = [];
  let entries;
  try {
    entries = await readdir(stateDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith("update-"))
      continue;
    const directory = path.join(stateDirectory, entry.name);
    const statusPath = path.join(directory, STATUS_FILE);
    try {
      if (!(await regularFile(statusPath))) continue;
      const status = parseUpdateStatus(JSON.parse(await readFile(statusPath, "utf8")));
      if (!TERMINAL_PHASES.has(status.phase)) continue;
      if (now - status.updatedAt > retentionSeconds) {
        await rm(directory, { recursive: true, force: true });
        continue;
      }
      if (status.installation === "npm" || !entry.name.startsWith(`update-${status.version}-`))
        continue;
      const file = path.join(directory, OPERATION_ARTIFACT_FILES[status.installation]);
      if (await regularFile(file)) artifacts.push({ file, updatedAt: status.updatedAt });
    } catch {
      // Preserve malformed state for bounded diagnostics rather than deleting unknown files.
    }
  }

  // Keep one installer for manual recovery. A failed download may have no package at all.
  artifacts.sort((a, b) => b.updatedAt - a.updatedAt || a.file.localeCompare(b.file));
  for (const { file } of artifacts.slice(1)) {
    // A busy installer can be retried on the next check.
    await unlink(file).catch(() => undefined);
  }
}

export async function acquireUpdateOperationLock(
  stateDirectory: string,
): Promise<UpdateOperationLock | null> {
  if (!path.isAbsolute(stateDirectory)) throw new Error("update state directory must be absolute");
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const lockPath = path.join(stateDirectory, LOCK_FILE);
  let handle: FileHandle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  await handle.writeFile(
    `${JSON.stringify({ ownerPid: process.pid, statusPath: null })}\n`,
    "utf8",
  );
  await handle.sync();
  await handle.close();
  let released = false;
  let operationStatusPath: string | null = null;
  return {
    path: lockPath,
    async setStatusPath(statusPath: string) {
      if (released) throw new Error("update operation lock is released");
      if (!path.isAbsolute(statusPath)) throw new Error("update status path must be absolute");
      await writeFile(
        lockPath,
        `${JSON.stringify({ ownerPid: process.pid, statusPath: path.normalize(statusPath) })}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      operationStatusPath = path.normalize(statusPath);
    },
    async transferTo(ownerPid: number) {
      if (released || !operationStatusPath) throw new Error("Update operation is not prepared");
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0)
        throw new Error("Invalid update owner PID");
      const temporary = `${lockPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(
          temporary,
          `${JSON.stringify({ ownerPid, statusPath: operationStatusPath })}\n`,
          {
            encoding: "utf8",
            mode: 0o600,
            flag: "wx",
          },
        );
        await rename(temporary, lockPath);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async release() {
      if (released) return;
      released = true;
      await rm(lockPath, { force: true });
    },
  };
}

function processIsAlive(processId: number): boolean {
  if (!Number.isSafeInteger(processId) || processId <= 0) return false;
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Host and standalone Console can both recover the same pre-preparation lock. Pin the
// inspected inode so a late contender cannot unlink the next update's live lock.
async function removeUnpreparedLock(
  file: string,
  inspected: string,
  original: BigIntStats,
): Promise<void> {
  const directory = path.dirname(file);
  const prefix = `${path.basename(file)}.recover-`;
  for (const entry of await readdir(directory)) {
    if (!entry.startsWith(prefix)) continue;
    const pid = Number(entry.slice(prefix.length).split("-")[0]);
    if (Number.isSafeInteger(pid) && pid > 0 && !processIsAlive(pid)) {
      try {
        await rm(path.join(directory, entry), { force: true });
      } catch {
        // A claim we cannot remove still pins the lock. Leave it busy until the next recovery.
        return;
      }
    }
  }
  const claim = `${file}.recover-${process.pid}-${randomUUID()}`;
  try {
    await link(file, claim);
  } catch {
    // If we cannot own a claim (e.g. hard links are unsupported), leave the lock busy.
    return;
  }
  try {
    const pinned = await lstat(claim, { bigint: true });
    if (
      !pinned.isFile() ||
      pinned.ino === 0n ||
      pinned.ino !== original.ino ||
      pinned.dev !== original.dev ||
      pinned.nlink !== 2n ||
      (await readFile(claim, "utf8")) !== inspected
    ) {
      return;
    }
    const current = await lstat(file, { bigint: true });
    if (current.ino !== pinned.ino || current.dev !== pinned.dev) return;
    await unlink(file);
  } catch (error) {
    // If the lock vanished, a different contender already recovered it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    await rm(claim, { force: true });
  }
}

async function replaceFileAtomically(filePath: string, content: string): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    let retryIndex = 0;
    for (;;) {
      try {
        await rename(temporary, filePath);
        return;
      } catch (error) {
        const retryDelay = WINDOWS_RENAME_RETRY_DELAYS_MS[retryIndex];
        const code = (error as NodeJS.ErrnoException).code;
        if (
          process.platform !== "win32" ||
          retryDelay === undefined ||
          (code !== "EACCES" && code !== "EBUSY" && code !== "EPERM")
        ) {
          throw error;
        }
        retryIndex += 1;
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

async function isOperationStatusPath(stateDirectory: string, statusPath: string): Promise<boolean> {
  if (path.basename(statusPath) !== STATUS_FILE) return false;
  if (!(await regularFile(statusPath))) return false;
  try {
    const resolvedState = await realpath(stateDirectory);
    const resolvedOperation = await realpath(path.dirname(statusPath));
    return (
      path.dirname(resolvedOperation) === resolvedState &&
      path.basename(resolvedOperation).startsWith("update-")
    );
  } catch {
    return false;
  }
}

async function finalizeInterruptedStatus(
  stateDirectory: string,
  statusPath: string,
  status: BackgroundUpdateStatus,
): Promise<void> {
  if (!isInterruptedUpdatePhase(status.phase)) return;
  if (!(await isOperationStatusPath(stateDirectory, statusPath))) return;
  const updaterLogPath = path.join(path.dirname(statusPath), UPDATER_LOG_FILE);
  const hasUpdaterLog = await regularFile(updaterLogPath);
  const failed = buildInterruptedUpdateStatus(
    status,
    hasUpdaterLog ? { updaterLogPath } : undefined,
  );
  await replaceFileAtomically(statusPath, `${JSON.stringify(failed)}\n`);
}

async function recoverOrphanedInterruptedStatuses(
  stateDirectory: string,
  lockPath: string,
): Promise<void> {
  if (!path.isAbsolute(stateDirectory)) return;
  let entries;
  try {
    entries = await readdir(stateDirectory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith("update-"))
      continue;
    if (await regularFile(lockPath)) return;
    const statusPath = path.join(stateDirectory, entry.name, STATUS_FILE);
    if (!(await regularFile(statusPath))) continue;
    try {
      const status = parseUpdateStatus(JSON.parse(await readFile(statusPath, "utf8")));
      if (!isInterruptedUpdatePhase(status.phase)) continue;
      if (await regularFile(lockPath)) return;
      await finalizeInterruptedStatus(stateDirectory, statusPath, status);
    } catch {
      // Preserve malformed local state for diagnostics.
    }
  }
}

export async function recoverUpdateOperationLock(stateDirectory: string): Promise<void> {
  const lockPath = path.join(stateDirectory, LOCK_FILE);
  if (await regularFile(lockPath)) {
    let ownerPid: unknown;
    let statusPath: unknown;
    let remoteUpdate = false;
    let inspected: string;
    let original: BigIntStats;
    try {
      const handle = await open(lockPath, "r");
      try {
        original = await handle.stat({ bigint: true });
        inspected = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
      const value = JSON.parse(inspected) as Record<string, unknown>;
      ownerPid = value.ownerPid;
      statusPath = value.statusPath;
      remoteUpdate = value.remoteUpdate === true;
    } catch {
      return;
    }
    if (
      (remoteUpdate || statusPath === null) &&
      typeof ownerPid === "number" &&
      Number.isSafeInteger(ownerPid) &&
      ownerPid > 0 &&
      !processIsAlive(ownerPid)
    ) {
      if (remoteUpdate) await rm(lockPath, { force: true });
      else await removeUnpreparedLock(lockPath, inspected, original);
    } else {
      if (typeof statusPath !== "string" || !path.isAbsolute(statusPath)) return;
      try {
        const status = parseUpdateStatus(JSON.parse(await readFile(statusPath, "utf8")));
        const ownerDead = typeof ownerPid !== "number" || !processIsAlive(ownerPid);
        if (TERMINAL_PHASES.has(status.phase)) {
          await rm(lockPath, { force: true });
        } else if (ownerDead) {
          try {
            await finalizeInterruptedStatus(stateDirectory, statusPath, status);
          } catch {
            // Diagnostic status finalization is best-effort and must not block unlocking.
          }
          await rm(lockPath, { force: true });
        } else {
          return;
        }
      } catch {
        // Keep an ambiguous active lock fail-closed.
        return;
      }
    }
  }
  if (!(await regularFile(lockPath))) {
    await recoverOrphanedInterruptedStatuses(stateDirectory, lockPath);
  }
}
