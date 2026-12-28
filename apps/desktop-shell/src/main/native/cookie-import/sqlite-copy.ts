import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
export const COOKIE_DB_TEMP_PREFIX = "codexhost-cookie-db-";
const PID_TAGGED_TEMP_RE = /^codexhost-cookie-db-(\d+)-/;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

/**
 * Creates a mode-`0700` temporary working directory for isolated cookie SQLite copies.
 * The directory name embeds the owning PID so crash recovery can distinguish stale
 * directories from active ones created by live processes.
 */
export function createCookieDbTempDir(tmpRoot: string = os.tmpdir()): string {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${COOKIE_DB_TEMP_PREFIX}${process.pid}-`));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // chmod may be a no-op on Windows.
  }
  return dir;
}

/** Best-effort synchronous recursive removal of a cookie SQLite temp directory. */
export function removeCookieDbTempDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Removes leftover `codexhost-cookie-db-*` temporary directories left behind by
 * crashed or older processes while sparing directories owned by live PIDs.
 */
export function cleanupStaleCookieDbTempDirs(tmpRoot: string = os.tmpdir()): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(tmpRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(COOKIE_DB_TEMP_PREFIX)) {
      continue;
    }
    const pidMatch = PID_TAGGED_TEMP_RE.exec(name);
    if (pidMatch) {
      const ownerPid = Number.parseInt(pidMatch[1]!, 10);
      if (isPidAlive(ownerPid)) {
        continue;
      }
    }
    removeCookieDbTempDir(path.join(tmpRoot, name));
  }
}

/**
 * Copies a SQLite database (plus any active `-wal`, `-shm`, or `-journal` sidecars)
 * into a mode-`0700` temporary directory, invokes `fn` against the isolated copy,
 * and removes the temporary directory in `finally`.
 *
 * When `workRootDir` is supplied by the main process, the copy lives inside that
 * managed directory so the main process can remove it deterministically even if
 * the worker thread is force-terminated.
 *
 * Callers must close any open SQLite handle before `fn` returns so cleanup succeeds
 * deterministically across POSIX and Windows.
 */
export function withTempSqliteCopy<T>(
  dbPath: string,
  fn: (copiedDbPath: string) => T,
  workRootDir?: string,
): T {
  const tmpDir = workRootDir
    ? fs.mkdtempSync(path.join(workRootDir, "copy-"))
    : createCookieDbTempDir();
  try {
    if (workRootDir) {
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        // chmod may be a no-op on Windows.
      }
    }

    const copiedDbPath = path.join(tmpDir, "cookies.sqlite");
    fs.copyFileSync(dbPath, copiedDbPath);
    try {
      fs.chmodSync(copiedDbPath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems.
    }

    for (const suffix of SIDECAR_SUFFIXES) {
      const srcSidecar = `${dbPath}${suffix}`;
      if (!fs.existsSync(srcSidecar)) {
        continue;
      }
      const dstSidecar = `${copiedDbPath}${suffix}`;
      try {
        fs.copyFileSync(srcSidecar, dstSidecar);
        try {
          fs.chmodSync(dstSidecar, 0o600);
        } catch {
          // Ignore chmod failures on non-POSIX filesystems.
        }
      } catch {
        // Ignore ENOENT race if the source browser checkpointed or removed the sidecar mid-copy.
      }
    }

    return fn(copiedDbPath);
  } finally {
    removeCookieDbTempDir(tmpDir);
  }
}
