import { closeSync, openSync, readSync, statSync, type BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

const activeFingerprintExclusionPaths = new Map<string, number>();
const activeFingerprintExclusionInodes = new Map<string, number>();

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function inodeKey(info: BigIntStats): string | null {
  return info.ino === 0n ? null : `${info.dev}:${info.ino}`;
}

function incrementCount(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function decrementCount(counts: Map<string, number>, key: string): void {
  const next = (counts.get(key) ?? 0) - 1;
  if (next <= 0) counts.delete(key);
  else counts.set(key, next);
}

/**
 * Lightweight async fingerprint for append-mostly files such as `transcript.jsonl`.
 * Returns `"missing"` when absent, or `null` when stat fails unexpectedly (caller must not skip).
 */
export async function readFileFingerprint(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if (isMissing(error)) return "missing";
    return null;
  }
}

/**
 * Suppress raw file-descriptor fingerprinting for `dbPath` while this process holds a SQLite
 * connection open across an `await`.
 *
 * On POSIX, closing any file descriptor to an inode releases every `fcntl` lock held by the
 * process on that inode, including SQLite's WAL `WAL_DMS` and read-mark locks on `-shm` and main
 * `.db` locks. Synchronous fingerprinting already cannot overlap synchronous `DatabaseSync` calls;
 * this guard protects connections kept open across async boundaries such as `backup()`.
 */
export function holdNativeDbFingerprintExclusion(dbPath: string): () => void {
  const pathKey = normalizePathKey(dbPath);
  incrementCount(activeFingerprintExclusionPaths, pathKey);
  let fileInodeKey: string | null = null;
  try {
    fileInodeKey = inodeKey(statSync(dbPath, { bigint: true }));
  } catch {
    fileInodeKey = null;
  }
  if (fileInodeKey !== null) incrementCount(activeFingerprintExclusionInodes, fileInodeKey);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    decrementCount(activeFingerprintExclusionPaths, pathKey);
    if (fileInodeKey !== null) decrementCount(activeFingerprintExclusionInodes, fileInodeKey);
  };
}

function readSqlitePartSync(
  filePath: string,
  headerOffset: number,
  headerLength: number,
  existingInfo?: BigIntStats,
): string | null {
  let info: BigIntStats;
  if (existingInfo !== undefined) {
    info = existingInfo;
  } else {
    try {
      info = statSync(filePath, { bigint: true });
    } catch (error) {
      if (isMissing(error)) return "missing";
      return null;
    }
  }
  let head = "";
  if (info.size > BigInt(headerOffset)) {
    let fd: number | undefined;
    try {
      fd = openSync(filePath, "r");
      const buffer = Buffer.allocUnsafe(headerLength);
      const bytesRead = readSync(fd, buffer, 0, headerLength, headerOffset);
      head = buffer.subarray(0, bytesRead).toString("hex");
    } catch (error) {
      if (isMissing(error)) return "missing";
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Best-effort close on read-only fingerprint descriptor.
        }
      }
    }
  }
  return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${head}`;
}

/**
 * Synchronous change fingerprint for a SQLite database covering DELETE and WAL modes without
 * opening `DatabaseSync`:
 * - `.db` stat + 4-byte file change counter (offset 24..27), which increments on every non-WAL
 *   commit even for same-millisecond in-page writes that keep file size unchanged.
 * - `-wal` stat + 32-byte WAL header (checkpoint sequence & salts).
 * - `-shm` stat + first 48 bytes (WAL-index header `mxFrame` & checksums), which update on every
 *   WAL commit even when rewriting frames inside a pre-allocated `-wal` file.
 *
 * Returns `null` on unexpected I/O error or when fingerprinting is excluded for an in-process
 * SQLite handle spanning `await`, so callers fall back to reading via `DatabaseSync`.
 */
export function readNativeDbFingerprintSync(dbPath: string): string | null {
  if (activeFingerprintExclusionPaths.has(normalizePathKey(dbPath))) return null;
  let dbInfo: BigIntStats | undefined;
  try {
    dbInfo = statSync(dbPath, { bigint: true });
  } catch (error) {
    if (!isMissing(error)) return null;
  }
  if (dbInfo !== undefined) {
    const dbInodeKey = inodeKey(dbInfo);
    if (dbInodeKey !== null && activeFingerprintExclusionInodes.has(dbInodeKey)) return null;
  }
  const dbPart = dbInfo === undefined ? "missing" : readSqlitePartSync(dbPath, 24, 4, dbInfo);
  if (dbPart === null) return null;
  const walPart = readSqlitePartSync(`${dbPath}-wal`, 0, 32);
  if (walPart === null) return null;
  const shmPart = readSqlitePartSync(`${dbPath}-shm`, 0, 48);
  if (shmPart === null) return null;
  return `${dbPart}|${walPart}|${shmPart}`;
}

/**
 * Async wrapper around `readNativeDbFingerprintSync`.
 *
 * Raw `open`/`close` reads stay synchronous rather than running on libuv's worker pool so a
 * background `close(2)` cannot overlap an active `DatabaseSync` call on the same inode and drop
 * its POSIX `fcntl` locks.
 */
export function readNativeDbFingerprint(dbPath: string): Promise<string | null> {
  return Promise.resolve(readNativeDbFingerprintSync(dbPath));
}
