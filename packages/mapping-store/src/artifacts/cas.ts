import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const DEFAULT_ORPHAN_GRACE_MS = 10 * 60 * 1_000;

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export interface CasPutResult {
  readonly sha256: string;
  readonly byteLength: number;
}

export interface CasReadSliceResult {
  readonly data: Buffer;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

/**
 * SHA-256 content-addressed blob store under `<artifactsDir>/blobs/<sha256[0..2]>/<sha256>`.
 * Writes are atomic via same-directory `.tmp-<uuid>` + rename.
 */
export class ArtifactCasStore {
  readonly #blobsDir: string;

  constructor(artifactsDirectory: string) {
    this.#blobsDir = path.join(path.resolve(artifactsDirectory), "blobs");
  }

  get blobsDirectory(): string {
    return this.#blobsDir;
  }

  blobPath(sha256: string): string {
    if (!SHA256_HEX_PATTERN.test(sha256)) {
      throw new Error(`Invalid CAS sha256 digest: ${sha256}`);
    }
    return path.join(this.#blobsDir, sha256.slice(0, 2), sha256);
  }

  async put(data: Buffer): Promise<CasPutResult> {
    const sha256 = createHash("sha256").update(data).digest("hex");
    const target = this.blobPath(sha256);
    try {
      const existing = await stat(target);
      if (existing.isFile() && existing.size === data.byteLength) {
        return { sha256, byteLength: data.byteLength };
      }
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    const bucketDir = path.dirname(target);
    await mkdir(bucketDir, { recursive: true, mode: 0o700 });
    const temp = `${target}.tmp-${randomUUID()}`;
    const handle = await open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return { sha256, byteLength: data.byteLength };
  }

  async readAll(sha256: string): Promise<Buffer> {
    return readFile(this.blobPath(sha256));
  }

  /**
   * Share extents, never an inode, with a validated workspace file. The workspace
   * can change at any time: only publish a verified, private copy-on-write snapshot.
   * Unsupported volumes and failed clones leave the original CAS blob intact.
   */
  async shareWorkspaceSnapshot(sha256: string, source: string): Promise<void> {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    const target = this.blobPath(sha256);
    const temp = `${target}.tmp-${randomUUID()}`;
    let staged = false;
    try {
      const [info, blob] = await Promise.all([lstat(source), stat(target)]);
      if (!info.isFile() || !info.size || info.size !== blob.size || info.dev !== blob.dev) return;
      staged = true;
      if (process.platform === "darwin") {
        // libuv returns ENOSYS for COPYFILE_FICLONE_FORCE on macOS.
        await execFileAsync("/bin/cp", ["-cn", source, temp]);
      } else {
        await copyFile(source, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
      }
      const file = await open(temp, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const snapshot = await file.stat();
        if (!snapshot.isFile() || snapshot.ino === info.ino || snapshot.size !== blob.size) return;
        await file.chmod(0o600);
        if (process.platform === "darwin") {
          // clonefile also copies extended attributes. Keep only file content in the CAS.
          await execFileAsync("/usr/bin/xattr", ["-c", temp]);
        }
        const digest = createHash("sha256")
          .update(await file.readFile())
          .digest("hex");
        if (digest !== sha256) return;
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, target);
      staged = false;
    } catch {
      // A failed optimization must not invalidate a successful sync or its original snapshot.
    } finally {
      if (staged) await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  async readSlice(
    sha256: string,
    options?: { readonly offset?: number | undefined; readonly limit?: number | undefined },
  ): Promise<CasReadSliceResult> {
    const filePath = this.blobPath(sha256);
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = options?.limit;
    const handle = await open(filePath, "r");
    try {
      const info = await handle.stat();
      const totalBytes = info.size;
      if (offset >= totalBytes) {
        return { data: Buffer.alloc(0), totalBytes, truncated: false };
      }
      const remaining = totalBytes - offset;
      const toRead = limit !== undefined ? Math.min(remaining, limit) : remaining;
      const buffer = Buffer.allocUnsafe(toRead);
      let bytesRead = 0;
      while (bytesRead < toRead) {
        const chunk = await handle.read(buffer, bytesRead, toRead - bytesRead, offset + bytesRead);
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      const slice = bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
      return {
        data: slice,
        totalBytes,
        truncated: offset + bytesRead < totalBytes,
      };
    } finally {
      await handle.close();
    }
  }

  /**
   * Remove unreferenced blobs older than `minAgeMs` (default 10 min) and stale `.tmp-*` files.
   */
  async sweepOrphans(
    referencedSha256s: ReadonlySet<string>,
    nowMs = Date.now(),
    minAgeMs = DEFAULT_ORPHAN_GRACE_MS,
  ): Promise<number> {
    let buckets: string[];
    try {
      buckets = await readdir(this.#blobsDir);
    } catch (error) {
      if (isEnoent(error)) return 0;
      throw error;
    }

    let deleted = 0;
    const cutoffMs = nowMs - minAgeMs;
    for (const bucket of buckets) {
      if (!/^[0-9a-f]{2}$/u.test(bucket)) continue;
      const bucketPath = path.join(this.#blobsDir, bucket);
      let entries: string[];
      try {
        entries = await readdir(bucketPath);
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        const entryPath = path.join(bucketPath, entry);
        const isTemp = /\.tmp-[0-9a-f-]{36}$/u.test(entry);
        if (!isTemp && (!SHA256_HEX_PATTERN.test(entry) || referencedSha256s.has(entry))) {
          continue;
        }
        try {
          const info = await stat(entryPath);
          if (!info.isFile()) continue;
          if (info.mtimeMs >= cutoffMs) continue;
          await rm(entryPath, { force: true });
          deleted += 1;
        } catch (error) {
          if (!isEnoent(error)) throw error;
        }
      }
    }
    return deleted;
  }
}
