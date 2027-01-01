import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  RequestError,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
} from "@agentclientprotocol/sdk";
import { GenericAcpError } from "./generic-acp-errors.js";

export const DEFAULT_ACP_FS_MAX_READ_BYTES = 10 * 1024 * 1024;
export const DEFAULT_ACP_FS_MAX_WRITE_BYTES = 10 * 1024 * 1024;

const MAX_SYMLINK_DEPTH = 40;

export interface GenericAcpClientFsOptions {
  readonly roots: readonly string[];
  readonly maxReadBytes?: number;
  readonly maxWriteBytes?: number;
}

interface NormalizedRoot {
  readonly lexical: string;
  readonly real: string;
}

function invalidParams(message: string): RequestError {
  return RequestError.invalidParams(undefined, message);
}

function assertPositiveByteLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GenericAcpError("invalidRequest", `${label} must be a positive safe integer`);
  }
  return value;
}

function normalizeAbsoluteRoot(root: string): string {
  if (typeof root !== "string" || root.length === 0 || root.includes("\0")) {
    throw new GenericAcpError(
      "invalidRequest",
      "Authorized workspace root must be a non-empty path without NUL bytes",
    );
  }
  if (!path.isAbsolute(root)) {
    throw new GenericAcpError(
      "invalidRequest",
      `Authorized workspace root must be an absolute path: ${root}`,
    );
  }
  return path.resolve(root);
}

/**
 * Returns `true` when `candidate` is identical to `root` or strictly nested inside it.
 * Caller should pass normalized/canonical paths.
 */
export function isPathWithinRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isWithinAnyRoot(candidate: string, roots: readonly NormalizedRoot[]): boolean {
  return roots.some((root) => isPathWithinRoot(candidate, root.real));
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function splitRawSegments(rawRelative: string): string[] {
  const separatorPattern = process.platform === "win32" ? /[/\\]+/u : /\/+/u;
  return rawRelative
    .split(separatorPattern)
    .filter((segment) => segment.length > 0 && segment !== ".");
}

function stripRootPrefix(rawPath: string, rootPrefix: string): string | undefined {
  const normalizeSeparators = (value: string): string =>
    process.platform === "win32" ? value.replaceAll("/", "\\") : value;
  const raw = normalizeSeparators(rawPath);
  const root = normalizeSeparators(rootPrefix).replace(/[/\\]+$/u, "");
  const rootCompare = process.platform === "win32" ? root.toLowerCase() : root;
  const rawCompare = process.platform === "win32" ? raw.toLowerCase() : raw;
  if (rawCompare === rootCompare) return "";
  const sep = process.platform === "win32" ? "\\" : "/";
  if (root === "" || root === sep) {
    return raw.startsWith(sep) ? raw.slice(sep.length) : undefined;
  }
  if (rawCompare.startsWith(`${rootCompare}${sep}`)) {
    return raw.slice(root.length + sep.length);
  }
  return undefined;
}

async function resolveAuthorizedRoots(roots: readonly string[]): Promise<NormalizedRoot[]> {
  const resolved: NormalizedRoot[] = [];
  const seen = new Set<string>();
  for (const lexical of roots) {
    let real: string;
    try {
      real = await realpath(lexical);
    } catch {
      continue;
    }
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ lexical, real });
  }
  if (resolved.length === 0) {
    throw invalidParams("No accessible authorized workspace roots are available");
  }
  return resolved;
}

function validateRawTargetPath(rawPath: unknown, label: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw invalidParams(`${label} must be a non-empty string`);
  }
  if (rawPath.includes("\0")) {
    throw invalidParams(`${label} must not contain NUL bytes`);
  }
  if (!path.isAbsolute(rawPath)) {
    throw invalidParams(`${label} must be an absolute path`);
  }
  return rawPath;
}

function findMatchingRootStart(
  rawPath: string,
  roots: readonly NormalizedRoot[],
): { root: NormalizedRoot; segments: string[] } | undefined {
  // Prefer the most specific matching root prefix so nested additionalDirectories resolve accurately.
  let best: { root: NormalizedRoot; segments: string[]; prefixLength: number } | undefined;
  for (const root of roots) {
    for (const prefix of [root.real, root.lexical]) {
      const rest = stripRootPrefix(rawPath, prefix);
      if (rest === undefined) continue;
      if (!best || prefix.length > best.prefixLength) {
        best = { root, segments: splitRawSegments(rest), prefixLength: prefix.length };
      }
    }
  }
  return best ? { root: best.root, segments: best.segments } : undefined;
}

interface ResolvedWorkspaceTarget {
  readonly canonicalPath: string;
  readonly existingParent: string;
  readonly missingSegments: readonly string[];
  readonly exists: boolean;
}

/**
 * Walks a target path segment-by-segment from an authorized root, verifying that every
 * intermediate directory, `..` traversal, and symlink target (including dangling symlinks)
 * stays strictly within the authorized `roots`.
 */
async function resolveJailedPath(
  rawPath: string,
  roots: readonly NormalizedRoot[],
  mode: "read" | "write",
  depth = 0,
): Promise<ResolvedWorkspaceTarget> {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw invalidParams("Too many symbolic links while resolving workspace path");
  }
  validateRawTargetPath(rawPath, "path");

  const start = findMatchingRootStart(rawPath, roots);
  if (!start) {
    throw invalidParams(`Path is outside authorized workspace roots: ${rawPath}`);
  }

  let current = start.root.real;
  const segments = start.segments;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment === "..") {
      const parent = path.dirname(current);
      if (!isWithinAnyRoot(parent, roots)) {
        throw invalidParams(`Path escapes authorized workspace roots: ${rawPath}`);
      }
      current = parent;
      continue;
    }

    const next = path.join(current, segment);
    if (!isWithinAnyRoot(next, roots)) {
      throw invalidParams(`Path escapes authorized workspace roots: ${rawPath}`);
    }

    let stats;
    try {
      stats = await lstat(next);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        if (mode === "read") {
          throw RequestError.resourceNotFound(rawPath);
        }
        const remaining = segments.slice(index);
        // Any remaining segments containing `..` must be rebased and recursively re-verified
        // so existing symlinks, FIFOs, or paths outside the workspace can never bypass checks.
        if (remaining.some((part) => part === "..")) {
          const rebased = path.resolve(current, ...remaining);
          if (!isWithinAnyRoot(rebased, roots)) {
            throw invalidParams(`Path escapes authorized workspace roots: ${rawPath}`);
          }
          return resolveJailedPath(rebased, roots, mode, depth + 1);
        }
        return {
          canonicalPath: path.join(current, ...remaining),
          existingParent: current,
          missingSegments: remaining,
          exists: false,
        };
      }
      throw invalidParams(
        `Unable to inspect path: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (stats.isSymbolicLink()) {
      const linkTarget = await readlink(next);
      const resolvedLink = path.resolve(path.dirname(next), linkTarget);
      const remaining = segments.slice(index + 1);
      const nextRaw = remaining.length > 0 ? path.join(resolvedLink, ...remaining) : resolvedLink;
      return resolveJailedPath(nextRaw, roots, mode, depth + 1);
    }

    current = next;
  }

  return {
    canonicalPath: current,
    existingParent: path.dirname(current),
    missingSegments: [],
    exists: true,
  };
}

/**
 * Resolves and verifies that `directoryPath` is an existing directory strictly inside
 * the authorized `roots`, rejecting `..` and symlink escapes.
 */
export async function resolveJailedDirectoryPath(
  directoryPath: string,
  roots: readonly string[],
): Promise<string> {
  const normalizedRoots = roots.map(normalizeAbsoluteRoot);
  const authorized = await resolveAuthorizedRoots(normalizedRoots);
  const resolved = await resolveJailedPath(directoryPath, authorized, "read");
  const realDir = await realpath(resolved.canonicalPath);
  if (!isWithinAnyRoot(realDir, authorized)) {
    throw invalidParams(`Directory escapes authorized workspace roots: ${directoryPath}`);
  }
  const dirStats = await stat(realDir);
  if (!dirStats.isDirectory()) {
    throw invalidParams(`Path is not a directory: ${directoryPath}`);
  }
  return realDir;
}

function sliceLines(
  content: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): string {
  if (line == null && limit == null) {
    return content;
  }
  if (line != null && (!Number.isSafeInteger(line) || line < 1)) {
    throw invalidParams("line must be a positive integer (1-based)");
  }
  if (limit != null && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw invalidParams("limit must be a non-negative integer");
  }
  if (content.length === 0 || limit === 0) {
    return "";
  }
  const lines = content.split("\n");
  // Drop the trailing empty sentinel created by a final newline so line count matches real lines.
  if (content.endsWith("\n")) {
    lines.pop();
  }
  const startIndex = (line ?? 1) - 1;
  if (startIndex >= lines.length) {
    return "";
  }
  const endIndex = limit == null ? lines.length : startIndex + limit;
  return lines.slice(startIndex, endIndex).join("\n");
}

/**
 * Workspace-jailed ACP Client file system handler implementing `fs/read_text_file`
 * and `fs/write_text_file` with segment-by-segment symlink escape protection and byte caps.
 */
export class GenericAcpClientFs {
  readonly #roots: readonly string[];
  readonly #maxReadBytes: number;
  readonly #maxWriteBytes: number;

  constructor(options: GenericAcpClientFsOptions) {
    if (!Array.isArray(options.roots) || options.roots.length === 0) {
      throw new GenericAcpError(
        "invalidRequest",
        "GenericAcpClientFs requires at least one authorized root directory",
      );
    }
    this.#roots = options.roots.map(normalizeAbsoluteRoot);
    this.#maxReadBytes = assertPositiveByteLimit(
      options.maxReadBytes ?? DEFAULT_ACP_FS_MAX_READ_BYTES,
      "maxReadBytes",
    );
    this.#maxWriteBytes = assertPositiveByteLimit(
      options.maxWriteBytes ?? DEFAULT_ACP_FS_MAX_WRITE_BYTES,
      "maxWriteBytes",
    );
  }

  get roots(): readonly string[] {
    return this.#roots;
  }

  async readTextFile(request: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    if (request.line != null && (!Number.isSafeInteger(request.line) || request.line < 1)) {
      throw invalidParams("line must be a positive integer (1-based)");
    }
    if (request.limit != null && (!Number.isSafeInteger(request.limit) || request.limit < 0)) {
      throw invalidParams("limit must be a non-negative integer");
    }

    const authorized = await resolveAuthorizedRoots(this.#roots);
    const resolved = await resolveJailedPath(request.path, authorized, "read");

    const preStats = await lstat(resolved.canonicalPath).catch((error: unknown) => {
      if (isErrnoCode(error, "ENOENT")) throw RequestError.resourceNotFound(request.path);
      throw invalidParams(
        `Unable to stat file: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (preStats.isSymbolicLink() || !preStats.isFile()) {
      throw invalidParams("Target path must be a regular file");
    }
    if (preStats.size > this.#maxReadBytes) {
      throw invalidParams(`File exceeds maximum readable size of ${this.#maxReadBytes} bytes`);
    }

    const openFlags =
      process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
        ? fsConstants.O_RDONLY |
          fsConstants.O_NOFOLLOW |
          (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
        : "r";
    const handle = await open(resolved.canonicalPath, openFlags).catch((error: unknown) => {
      if (isErrnoCode(error, "ENOENT")) throw RequestError.resourceNotFound(request.path);
      throw invalidParams(
        `Unable to open file: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    try {
      const fdStats = await handle.stat();
      if (!fdStats.isFile()) {
        throw invalidParams("Target path must be a regular file");
      }
      if (fdStats.size > this.#maxReadBytes) {
        throw invalidParams(`File exceeds maximum readable size of ${this.#maxReadBytes} bytes`);
      }

      const chunks: Buffer[] = [];
      let totalRead = 0;
      const chunkSize = Math.min(64 * 1024, this.#maxReadBytes + 1);
      const scratch = Buffer.allocUnsafe(chunkSize);
      while (true) {
        const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
        if (totalRead > this.#maxReadBytes) {
          throw invalidParams(`File exceeds maximum readable size of ${this.#maxReadBytes} bytes`);
        }
        chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      }
      const rawContent = Buffer.concat(chunks, totalRead).toString("utf8");
      return { content: sliceLines(rawContent, request.line, request.limit) };
    } finally {
      await handle.close();
    }
  }

  async writeTextFile(request: WriteTextFileRequest): Promise<WriteTextFileResponse> {
    if (typeof request.content !== "string") {
      throw invalidParams("content must be a string");
    }
    const payload = Buffer.from(request.content, "utf8");
    if (payload.byteLength > this.#maxWriteBytes) {
      throw invalidParams(`Content exceeds maximum writable size of ${this.#maxWriteBytes} bytes`);
    }

    const authorized = await resolveAuthorizedRoots(this.#roots);
    const resolved = await resolveJailedPath(request.path, authorized, "write");

    if (resolved.exists) {
      const existingStats = await lstat(resolved.canonicalPath);
      if (existingStats.isSymbolicLink() || !existingStats.isFile()) {
        throw invalidParams("Target path must be a regular file");
      }
    } else {
      const parentReal = await realpath(resolved.existingParent);
      if (!isWithinAnyRoot(parentReal, authorized)) {
        throw invalidParams(`Parent directory escapes authorized workspace roots: ${request.path}`);
      }
      const parentStats = await lstat(parentReal);
      if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
        throw invalidParams("Parent path is not a directory");
      }
      // Create any missing intermediate directories safely one segment at a time.
      const missingDirSegments = resolved.missingSegments.slice(0, -1);
      let currentDir = parentReal;
      for (const segment of missingDirSegments) {
        currentDir = path.join(currentDir, segment);
        if (!isWithinAnyRoot(currentDir, authorized)) {
          throw invalidParams(
            `Parent directory escapes authorized workspace roots: ${request.path}`,
          );
        }
        await mkdir(currentDir, { recursive: false }).catch(async (error: unknown) => {
          if (!isErrnoCode(error, "EEXIST")) throw error;
          const dirStats = await lstat(currentDir);
          if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
            throw invalidParams("Parent path is not a real directory");
          }
        });
      }
    }

    const openFlags =
      process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
        ? fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_TRUNC |
          fsConstants.O_NOFOLLOW |
          (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0)
        : "w";
    const handle = await open(resolved.canonicalPath, openFlags, 0o666).catch((error: unknown) => {
      throw invalidParams(
        `Unable to open file for writing: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    try {
      const fdStats = await handle.stat();
      if (!fdStats.isFile()) {
        throw invalidParams("Target path must be a regular file");
      }
      await handle.writeFile(payload);
    } finally {
      await handle.close();
    }
    return {};
  }
}
