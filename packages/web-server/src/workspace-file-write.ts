/** Local text file writer with optimistic locking and atomic replacement. */
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { RpcError, type RpcRegistry } from "./transport.ts";

export const WORKSPACE_FILE_WRITE_METHOD = "codexhost/workspaceFiles/write";
export const WORKSPACE_FILE_WRITE_MAX_BYTES = 2 * 1024 * 1024;

const MAX_PATH_LENGTH = 8192;
const READ_CHUNK_BYTES = 64 * 1024;
const UNSUPPORTED_SYNC_ERRNOS = ["ENOSYS", "EINVAL", "ENOTSUP", "EOPNOTSUPP"] as const;
const OPEN_READONLY_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const OPEN_TEMP_WRITE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

export interface WorkspaceFileWriteParams {
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
  readonly expectedVersion?: string;
  readonly expectedSha256?: string;
  readonly force?: boolean;
}

export interface WorkspaceFileWriteSuccess {
  readonly ok: true;
  readonly version: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export interface WorkspaceFileWriteConflict {
  readonly ok: false;
  readonly conflict: true;
  readonly currentVersion: string;
  readonly currentSha256: string;
  readonly currentContent?: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export type WorkspaceFileWriteResult = WorkspaceFileWriteSuccess | WorkspaceFileWriteConflict;

export interface WorkspaceFileWriteFsOps {
  readonly lstat: typeof lstat;
  readonly open: typeof open;
  readonly realpath: typeof realpath;
  readonly rename: typeof rename;
  readonly unlink: typeof unlink;
  readonly platform: NodeJS.Platform;
  /** Optional hook invoked right before writing the temp file (used for concurrency tests). */
  readonly beforeWrite?: (realPath: string) => Promise<void> | void;
}

const DEFAULT_FS_OPS: WorkspaceFileWriteFsOps = {
  lstat,
  open,
  realpath,
  rename,
  unlink,
  platform: process.platform,
};

// Shared by all workspace file writes in this Web server process.
const fileOperationTails = new Map<string, Promise<void>>();

async function withFileLock<T>(
  realPath: string,
  platform: NodeJS.Platform,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const normalized = pathOpsFor(platform).normalize(realPath);
  const key = platform === "win32" ? normalized.toLowerCase() : normalized;
  const previous = fileOperationTails.get(key);
  const { promise, resolve } = Promise.withResolvers<void>();
  fileOperationTails.set(key, promise);
  try {
    await previous;
    if (signal?.aborted) {
      throw new RpcError("gateway/cancelled", "The request was cancelled.");
    }
    return await work();
  } finally {
    resolve();
    if (fileOperationTails.get(key) === promise) fileOperationTails.delete(key);
  }
}

type PathOps = typeof posix | typeof win32;

function pathOpsFor(platform: NodeJS.Platform): PathOps {
  return platform === "win32" ? win32 : posix;
}

function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && codes.includes(code);
}

function sameFileIdentity(
  left: Pick<Stats | BigIntStats, "dev" | "ino">,
  right: Pick<Stats | BigIntStats, "dev" | "ino">,
): boolean {
  return BigInt(left.dev) === BigInt(right.dev) && BigInt(left.ino) === BigInt(right.ino);
}

/** Match `dsh-web-backend` / `fs-local` / `peer-confined-fs` `version` formatting. */
export function workspaceFileVersionOf(info: Stats | BigIntStats): string {
  if ("mtimeNs" in info && "ctimeNs" in info) {
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  }
  return `${info.dev}:${info.ino}:${info.size}:${Math.trunc(info.mtimeMs * 1_000_000)}:${Math.trunc(info.ctimeMs * 1_000_000)}`;
}

function statKind(info: Stats | BigIntStats): "directory" | "symlink" | "other" | "file" {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isDirectory()) return "directory";
  if (info.isFile()) return "file";
  return "other";
}

function isRemoteSessionId(sessionId: string): boolean {
  return sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:");
}

function sanitizeInputPath(rawPath: unknown, platform: NodeJS.Platform): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) {
    throw new RpcError("gateway/bad-request", "path is required");
  }
  if (/[\u0000-\u001f\u007f]/u.test(rawPath)) {
    throw new RpcError("gateway/bad-request", "path contains invalid control characters");
  }
  const normalized = platform === "win32" ? rawPath.replace(/^\/(?=[A-Za-z]:[/\\])/u, "") : rawPath;
  if (normalized.startsWith("\\\\") || normalized.startsWith("//")) {
    throw new RpcError("gateway/bad-request", "UNC and network paths are not supported", {
      path: rawPath,
    });
  }
  if (platform === "win32" && /^[A-Za-z]:(?![/\\])/u.test(normalized)) {
    throw new RpcError("gateway/bad-request", "drive-relative paths are not supported");
  }
  return normalized;
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function resolveWritableFile(input: {
  workspaceRoot: string;
  rawPath: string;
  fsOps: WorkspaceFileWriteFsOps;
  signal?: AbortSignal;
}): Promise<{ readonly realRoot: string; readonly realPath: string }> {
  const { workspaceRoot, rawPath, fsOps, signal } = input;
  if (signal?.aborted) {
    throw new RpcError("gateway/cancelled", "The request was cancelled.");
  }
  const pathOps = pathOpsFor(fsOps.platform);
  const normalized = sanitizeInputPath(rawPath, fsOps.platform);
  let realRoot = "";
  let candidate: string;

  if (pathOps.isAbsolute(normalized)) {
    candidate = pathOps.resolve(normalized);
  } else {
    if (
      !workspaceRoot ||
      /[\u0000-\u001f\u007f]/u.test(workspaceRoot) ||
      !pathOps.isAbsolute(workspaceRoot)
    ) {
      throw new RpcError("workspace-file/not-found", "Workspace root is unavailable", {
        path: rawPath,
      });
    }
    const resolvedRoot = pathOps.resolve(workspaceRoot);
    try {
      realRoot = await fsOps.realpath(resolvedRoot);
      const rootStat = await fsOps.lstat(realRoot, { bigint: true });
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new RpcError("workspace-file/not-found", "Workspace root is unavailable", {
          path: rawPath,
        });
      }
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError("workspace-file/not-found", "Workspace root is unavailable", {
        path: rawPath,
      });
    }
    candidate = pathOps.resolve(realRoot, normalized);
  }

  let entryStat: Stats;
  try {
    entryStat = await fsOps.lstat(candidate);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT", "ENOTDIR")) {
      throw new RpcError("workspace-file/not-found", `no entry at "${rawPath}"`, {
        path: rawPath,
      });
    }
    throw error;
  }

  const entryKind = statKind(entryStat);
  if (entryKind !== "file" && entryKind !== "symlink") {
    throw new RpcError("workspace-file/not-regular-file", `"${rawPath}" is a ${entryKind}`, {
      path: rawPath,
      kind: entryKind,
    });
  }

  let realPath: string;
  let finalStat: Stats;
  try {
    realPath = await fsOps.realpath(candidate);
    finalStat = await fsOps.lstat(realPath);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (isErrnoCode(error, "ENOENT", "ENOTDIR")) {
      throw new RpcError("workspace-file/not-found", `no entry at "${rawPath}"`, {
        path: rawPath,
      });
    }
    throw error;
  }

  const finalKind = statKind(finalStat);
  if (finalKind !== "file") {
    throw new RpcError("workspace-file/not-regular-file", `"${rawPath}" is a ${finalKind}`, {
      path: rawPath,
      kind: finalKind,
    });
  }

  return { realRoot, realPath };
}

interface FileSnapshot {
  readonly stat: BigIntStats;
  readonly version: string;
  readonly sha256: string;
  readonly tooLarge: boolean;
  readonly utf8Text?: string;
}

function assertEditableTextTarget(snapshot: FileSnapshot, displayPath: string): void {
  if (snapshot.tooLarge) {
    throw new RpcError(
      "workspace-file/too-large",
      `"${displayPath}" exceeds the ${WORKSPACE_FILE_WRITE_MAX_BYTES} byte limit`,
      {
        path: displayPath,
        limit: WORKSPACE_FILE_WRITE_MAX_BYTES,
        bytes: Number(snapshot.stat.size),
        reason: "too_large",
      },
    );
  }
  if (snapshot.utf8Text === undefined) {
    throw new RpcError(
      "workspace-file/not-text",
      `"${displayPath}" is binary or non-UTF-8 text and cannot be overwritten`,
      {
        path: displayPath,
        reason: "binary_or_non_utf8",
      },
    );
  }
}

async function readCurrentFileSnapshot(
  realPath: string,
  displayPath: string,
  fsOps: WorkspaceFileWriteFsOps,
  signal?: AbortSignal,
): Promise<FileSnapshot> {
  let handle: FileHandle | undefined;
  try {
    const preStat = await fsOps.lstat(realPath, { bigint: true });
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      const kind = statKind(preStat);
      throw new RpcError("workspace-file/not-regular-file", `"${displayPath}" is a ${kind}`, {
        path: displayPath,
        kind,
      });
    }
    handle = await fsOps.open(realPath, OPEN_READONLY_FLAGS);
    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile() || !sameFileIdentity(openedStat, preStat)) {
      throw new RpcError(
        "workspace-file/not-regular-file",
        `"${displayPath}" changed while opening`,
        { path: displayPath },
      );
    }

    if (openedStat.size > BigInt(WORKSPACE_FILE_WRITE_MAX_BYTES)) {
      return {
        stat: openedStat,
        version: workspaceFileVersionOf(openedStat),
        sha256: "",
        tooLarge: true,
      };
    }

    const digest = createHash("sha256");
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let position = 0;
    for (;;) {
      if (signal?.aborted) {
        throw new RpcError("gateway/cancelled", "The request was cancelled.");
      }
      const { bytesRead } = await handle.read(buf, 0, buf.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      total += bytesRead;
      if (total > WORKSPACE_FILE_WRITE_MAX_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        break;
      }
      const slice = buf.subarray(0, bytesRead);
      digest.update(slice);
      chunks.push(Buffer.from(slice));
    }

    let utf8Text: string | undefined;
    if (!tooLarge) {
      const full = Buffer.concat(chunks, total);
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(full);
        if (!decoded.includes("\0")) utf8Text = decoded;
      } catch {
        // Non-UTF-8 current disk file: omit `currentContent` on conflict rather than failing conflict reporting.
      }
    }

    return {
      stat: openedStat,
      version: workspaceFileVersionOf(openedStat),
      sha256: tooLarge ? "" : digest.digest("hex"),
      tooLarge,
      ...(utf8Text !== undefined ? { utf8Text } : {}),
    };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (isErrnoCode(error, "ELOOP")) {
      throw new RpcError("workspace-file/not-regular-file", `"${displayPath}" is a symlink`, {
        path: displayPath,
        kind: "symlink",
      });
    }
    if (isErrnoCode(error, "ENOENT", "ENOTDIR")) {
      throw new RpcError("workspace-file/not-found", `no entry at "${displayPath}"`, {
        path: displayPath,
      });
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

async function writeAtomicFile(
  realPath: string,
  contentBuffer: Buffer,
  mode: number,
  fsOps: WorkspaceFileWriteFsOps,
): Promise<BigIntStats> {
  const pathOps = pathOpsFor(fsOps.platform);
  const directory = pathOps.dirname(realPath);
  const tmpName = `.codexhost-write-${process.pid}-${randomUUID()}.tmp`;
  const tmpPath = pathOps.join(directory, tmpName);
  const effectiveMode = mode > 0 ? mode & 0o777 : 0o644;

  let handle: FileHandle | undefined;
  let renamed = false;
  try {
    handle = await fsOps.open(tmpPath, OPEN_TEMP_WRITE_FLAGS, effectiveMode);
    let offset = 0;
    while (offset < contentBuffer.length) {
      const { bytesWritten } = await handle.write(
        contentBuffer,
        offset,
        contentBuffer.length - offset,
      );
      if (bytesWritten <= 0) {
        throw new Error("Atomic file write made no progress");
      }
      offset += bytesWritten;
    }
    // Explicitly restore the original permission bits so process umask does not narrow them.
    if (fsOps.platform !== "win32") {
      await handle.chmod(effectiveMode).catch(() => undefined);
    }
    try {
      await handle.datasync();
    } catch (error) {
      if (!isErrnoCode(error, ...UNSUPPORTED_SYNC_ERRNOS)) {
        throw error;
      }
      try {
        await handle.sync();
      } catch (syncError) {
        if (!isErrnoCode(syncError, ...UNSUPPORTED_SYNC_ERRNOS)) {
          throw syncError;
        }
      }
    }
    await handle.close();
    handle = undefined;

    await fsOps.rename(tmpPath, realPath);
    renamed = true;
    return await fsOps.lstat(realPath, { bigint: true });
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    if (!renamed) {
      await fsOps.unlink(tmpPath).catch(() => undefined);
    }
  }
}

export function parseWorkspaceFileWriteParams(
  args: Record<string, unknown>,
): WorkspaceFileWriteParams {
  const raw =
    typeof args.request === "object" && args.request !== null && !Array.isArray(args.request)
      ? (args.request as Record<string, unknown>)
      : args;

  const sessionId = raw.sessionId;
  const path = raw.path;
  const content = raw.content;
  const expectedVersion = raw.expectedVersion;
  const expectedSha256 = raw.expectedSha256;
  const force = raw.force;

  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new RpcError("gateway/bad-request", "sessionId is required");
  }
  if (typeof path !== "string" || path.length === 0) {
    throw new RpcError("gateway/bad-request", "path is required");
  }
  if (typeof content !== "string") {
    throw new RpcError("gateway/bad-request", "content must be a string");
  }
  if (expectedVersion !== undefined && typeof expectedVersion !== "string") {
    throw new RpcError("gateway/bad-request", "expectedVersion must be a string");
  }
  if (expectedSha256 !== undefined && typeof expectedSha256 !== "string") {
    throw new RpcError("gateway/bad-request", "expectedSha256 must be a string");
  }
  if (force !== undefined && typeof force !== "boolean") {
    throw new RpcError("gateway/bad-request", "force must be a boolean");
  }

  return {
    sessionId,
    path,
    content,
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    ...(force !== undefined ? { force } : {}),
  };
}

/**
 * Write UTF-8 text content to an existing local regular file (resolving relative
 * paths against `workspaceRoot` and allowing paths outside the workspace as well
 * as symlinks resolving to regular files), enforcing optimistic concurrency checks
 * unless `force === true` and replacing atomically.
 */
export async function writeConfinedWorkspaceFile(input: {
  workspaceRoot: string;
  path: string;
  content: string;
  expectedVersion?: string;
  expectedSha256?: string;
  force?: boolean;
  fsOps?: WorkspaceFileWriteFsOps;
  signal?: AbortSignal;
}): Promise<WorkspaceFileWriteResult> {
  const fsOps = input.fsOps ?? DEFAULT_FS_OPS;
  if (input.signal?.aborted) {
    throw new RpcError("gateway/cancelled", "The request was cancelled.");
  }

  if (input.content.includes("\0")) {
    throw new RpcError("workspace-file/not-text", `"${input.path}" cannot contain NUL bytes`, {
      path: input.path,
    });
  }
  const contentBuffer = Buffer.from(input.content, "utf8");
  if (contentBuffer.byteLength > WORKSPACE_FILE_WRITE_MAX_BYTES) {
    throw new RpcError(
      "workspace-file/too-large",
      `"${input.path}" exceeds the ${WORKSPACE_FILE_WRITE_MAX_BYTES} byte limit`,
      { path: input.path, limit: WORKSPACE_FILE_WRITE_MAX_BYTES },
    );
  }

  const { realPath } = await resolveWritableFile({
    workspaceRoot: input.workspaceRoot,
    rawPath: input.path,
    fsOps,
    ...(input.signal ? { signal: input.signal } : {}),
  });

  // Read the baseline under the same lock so another save cannot rename between lstat and open.
  const current = await withFileLock(realPath, fsOps.platform, input.signal, () =>
    readCurrentFileSnapshot(realPath, input.path, fsOps, input.signal),
  );

  if (input.force !== true) {
    const versionMismatch =
      input.expectedVersion !== undefined && input.expectedVersion !== current.version;
    const shaMismatch =
      input.expectedSha256 !== undefined &&
      (current.tooLarge || input.expectedSha256 !== current.sha256);
    if (versionMismatch || shaMismatch) {
      return {
        ok: false,
        conflict: true,
        currentVersion: current.version,
        currentSha256: current.sha256,
        ...(current.utf8Text !== undefined ? { currentContent: current.utf8Text } : {}),
        bytes: Number(current.stat.size),
        mtimeMs: Number(current.stat.mtimeMs),
      };
    }
  }

  if (fsOps.beforeWrite) {
    await fsOps.beforeWrite(realPath);
  }
  if (input.signal?.aborted) {
    throw new RpcError("gateway/cancelled", "The request was cancelled.");
  }

  // Keep the final snapshot, atomic replacement and resulting version in one critical section.
  return withFileLock<WorkspaceFileWriteResult>(
    realPath,
    fsOps.platform,
    input.signal,
    async () => {
      // Re-verify target is still not a symlink and check once more for concurrent external changes.
      const preCommit = await readCurrentFileSnapshot(realPath, input.path, fsOps, input.signal);
      if (input.force !== true && preCommit.version !== current.version) {
        return {
          ok: false,
          conflict: true,
          currentVersion: preCommit.version,
          currentSha256: preCommit.sha256,
          ...(preCommit.utf8Text !== undefined ? { currentContent: preCommit.utf8Text } : {}),
          bytes: Number(preCommit.stat.size),
          mtimeMs: Number(preCommit.stat.mtimeMs),
        };
      }
      assertEditableTextTarget(preCommit, input.path);
      if (input.signal?.aborted) {
        throw new RpcError("gateway/cancelled", "The request was cancelled.");
      }

      const afterStat = await writeAtomicFile(
        realPath,
        contentBuffer,
        Number(preCommit.stat.mode),
        fsOps,
      );
      return {
        ok: true,
        version: workspaceFileVersionOf(afterStat),
        sha256: sha256Hex(contentBuffer),
        bytes: Number(afterStat.size),
        mtimeMs: Number(afterStat.mtimeMs),
      };
    },
  );
}

/** Register `codexhost/workspaceFiles/write` on the Web server's RPC registry. */
export function registerWorkspaceFileWrite(
  rpc: RpcRegistry,
  resolveWorkspaceRoot: (
    sessionId: string,
    signal?: AbortSignal,
  ) => string | undefined | Promise<string | undefined>,
  fsOps?: WorkspaceFileWriteFsOps,
): void {
  rpc.register(WORKSPACE_FILE_WRITE_METHOD, async (args, context) => {
    const params = parseWorkspaceFileWriteParams(args);
    if (isRemoteSessionId(params.sessionId)) {
      throw new RpcError(
        "remote/write-unsupported",
        "Editing workspace files is only supported for local workspace sessions.",
      );
    }
    const workspaceRoot = await resolveWorkspaceRoot(params.sessionId, context.signal);
    if (workspaceRoot === undefined) {
      throw new RpcError("workspace-file/not-found", "Workspace root is unavailable", {
        path: params.path,
      });
    }
    return writeConfinedWorkspaceFile({
      workspaceRoot,
      path: params.path,
      content: params.content,
      ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
      ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
      ...(params.force !== undefined ? { force: params.force } : {}),
      ...(fsOps ? { fsOps } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
    });
  });
}
