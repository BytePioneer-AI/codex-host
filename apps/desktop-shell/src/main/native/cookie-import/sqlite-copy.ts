import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/**
 * Copies a SQLite database (plus any active `-wal`, `-shm`, or `-journal` sidecars)
 * into a mode-`0700` temporary directory, invokes `fn` against the isolated copy,
 * and removes the temporary directory in `finally`.
 *
 * Callers must close any open SQLite handle before `fn` returns so cleanup succeeds
 * deterministically across POSIX and Windows.
 */
export function withTempSqliteCopy<T>(dbPath: string, fn: (copiedDbPath: string) => T): T {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-cookie-db-"));
  try {
    try {
      fs.chmodSync(tmpDir, 0o700);
    } catch {
      // chmod may be a no-op on Windows.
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
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}
