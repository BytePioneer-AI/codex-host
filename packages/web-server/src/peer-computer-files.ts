import fs, {
  rename,
  realpath,
  lstat,
  open,
  opendir,
  readdir,
  mkdir,
  rmdir,
  link,
  unlink,
} from "node:fs/promises";
import { lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  computerFiles,
  NativeFailure,
  RecoveryRequired,
  replaceWindowsFile,
} from "./peer-computer-native.ts";
import { basename, sep, join, dirname, isAbsolute, relative, resolve } from "node:path";
import type * as c from "@codexhost/shared-contracts";
import { defaultWebDataDirectory } from "./data-paths.ts";
import { PeerComputerError } from "./peer-computer-driver.ts";

async function entryAt(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function protectRoot(path: string, roots: string[]) {
  const canonical = await realpath(path);
  for (const root of roots) {
    const resolved = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (withinRoot(root, path) || (resolved && withinRoot(resolved, canonical)))
      throw new PeerComputerError(
        "policyDenied",
        "Cannot change an authorized root or its ancestor",
      );
  }
}
function writeBytes(request: c.PeerComputerRequest) {
  const { data, text, encoding } = request;
  if (text !== undefined && data === undefined && encoding !== "base64")
    return Buffer.from(text, "utf8");
  if (data !== undefined && text === undefined && encoding !== "utf8") {
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") === data) return bytes;
  }
  throw new PeerComputerError(
    "invalidRequest",
    "Provide exactly one of UTF-8 text or canonical Base64 data",
  );
}
function withinRoot(target: string, root: string): string | undefined {
  const resolved = resolve(target);
  const base = resolve(root);
  const rel = relative(base, resolved);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel) ? resolved : undefined;
}

// Writes and recursive mkdir can address paths that do not exist yet.
async function canonicalPath(path: string) {
  const target = resolve(path);
  let cursor = target;
  while (!(await entryAt(cursor)) && cursor !== dirname(cursor)) cursor = dirname(cursor);
  return resolve(await realpath(cursor), relative(cursor, target));
}

function comparable(path: string) {
  return process.platform === "darwin" ? path.normalize("NFD").toLowerCase() : path;
}

async function protectData(path: string, dataDirectory: string, protectAncestors = false) {
  const targets = [resolve(path), await canonicalPath(path)].map(comparable);
  for (const root of [dirname(defaultWebDataDirectory()), dataDirectory]) {
    for (const data of [resolve(root), await canonicalPath(root)].map(comparable)) {
      for (const target of targets) {
        if (withinRoot(target, data) || (protectAncestors && withinRoot(data, target)))
          throw new PeerComputerError("policyDenied", "CodexHost data is private");
      }
    }
  }
}

export async function safeFilePath(
  path: string,
  roots: string[],
  allowMissing = false,
): Promise<string> {
  if (!isAbsolute(path)) throw new PeerComputerError("policyDenied", "Absolute path required");
  for (const root of roots) {
    const candidate = withinRoot(path, root);
    if (!candidate) continue;
    const rootEntry = await entryAt(root);
    if (!rootEntry?.isDirectory()) continue;
    const realRoot = await realpath(root);
    let cursor = candidate;
    while (!(await entryAt(cursor)) && cursor !== resolve(root)) cursor = dirname(cursor);
    if ((await lstat(cursor)).isSymbolicLink() || !withinRoot(await realpath(cursor), realRoot))
      continue;
    if (cursor === candidate || (allowMissing && cursor === dirname(candidate))) return candidate;
    throw new PeerComputerError("fileNotFound", "File or parent directory not found");
  }
  throw new PeerComputerError("policyDenied", "Path is outside the authorized roots");
}

async function removeTree(path: string, roots: string[], check: () => Promise<void>) {
  await check();
  const target = await safeFilePath(path, roots);
  const entry = await lstat(target);
  if (entry.isDirectory()) {
    await protectRoot(target, roots);
    for (const name of await readdir(target)) {
      const child = join(target, name);
      if ((await lstat(child)).isSymbolicLink()) {
        await check();
        await unlink(child);
      } else await removeTree(child, roots, check);
    }
    await check();
    await rmdir(target);
  } else {
    await check();
    await unlink(target);
  }
}

async function createDirectory(
  path: string,
  roots: string[],
  check: () => Promise<void>,
  dataDirectory: string,
) {
  if (!isAbsolute(path)) throw new PeerComputerError("policyDenied", "Absolute path required");
  const candidates = roots.filter((r) => withinRoot(path, r)).sort((a, b) => b.length - a.length);
  let root: string | undefined;
  for (const candidate of candidates) {
    if (await entryAt(candidate)) {
      root = candidate;
      break;
    }
  }
  if (!root) throw new PeerComputerError("policyDenied", "Outside authorized roots");
  let cursor = await safeFilePath(root, [root]);
  await protectData(path, dataDirectory);
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    cursor = await safeFilePath(join(cursor, part), [root], true);
    if (!(await entryAt(cursor))) {
      await check();
      await mkdir(cursor, { mode: 0o700 });
    }
    if (!(await lstat(cursor)).isDirectory())
      throw new PeerComputerError("fileFailed", "Expected directory");
    await safeFilePath(cursor, [root]);
  }
  return { path: cursor, created: true };
}
const MAX_READ = 128 * 1024;
const MAX_SCAN = 8 * 1024 * 1024;
async function readRange(
  path: string,
  request: c.PeerComputerRequest,
  check: () => Promise<void>,
  roots: string[],
  dataDirectory: string,
) {
  const limit = Math.min(request.maxBytes ?? MAX_READ, MAX_READ);
  const encoding = request.encoding ?? "base64";
  const start = request.lineStart ?? 1,
    end = request.lineEnd ?? Infinity;
  if (end < start || (encoding === "base64" && (request.lineStart || request.lineEnd)))
    throw new PeerComputerError("invalidRequest", "Invalid text line range");
  if (!(await lstat(path)).isFile())
    throw new PeerComputerError("fileFailed", "Expected a regular file");
  const file = await open(path, "r");
  try {
    await safeFilePath(path, roots);
    await protectData(path, dataDirectory);
    const opened = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (
      !opened.isFile() ||
      !current.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino
    )
      throw new PeerComputerError("policyDenied", "File changed or has multiple links");
    const buffer = Buffer.alloc(limit + 1);
    const chunk = Buffer.alloc(16384);
    let scanned = 0,
      line = 1,
      used = 0;
    const size = Number(opened.size);
    while (scanned < size && scanned < MAX_SCAN && line <= end && used <= limit) {
      await check();
      const { bytesRead } = await file.read(
        chunk,
        0,
        Math.min(chunk.length, MAX_SCAN - scanned),
        null,
      );
      if (!bytesRead) break;
      scanned += bytesRead;
      for (let i = 0; i < bytesRead && used <= limit; i++) {
        const byte = chunk[i]!;
        if (byte === 10 && line === end) {
          if (used && buffer[used - 1] === 13) used--;
          line++;
          break;
        }
        if (line >= start) buffer[used++] = byte;
        if (byte === 10) line++;
      }
    }
    const truncated = used > limit || (line <= end && scanned < size);
    const bytes = buffer.subarray(0, Math.min(used, limit));
    if (encoding === "base64")
      return { path, encoding, data: bytes.toString("base64"), bytes: bytes.length, truncated };
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: truncated });
    return { path, text, encoding, bytes: Buffer.byteLength(text), truncated };
  } finally {
    await file.close();
  }
}
async function nativeMove(from: string, to: string, launcher?: string) {
  if (!launcher) return false;
  try {
    await computerFiles(launcher, "move-exclusive", [from, to]);
    return true;
  } catch (error) {
    if (error instanceof NativeFailure) {
      if (error.state === "unsupported") return false;
      if (error.state === "exists")
        throw new PeerComputerError("policyDenied", "Destination already exists");
      if (error.state === "crossDevice")
        throw new PeerComputerError("fileFailed", "Cross-volume moves are unsupported");
      if (error.state === "failed") throw new PeerComputerError("fileFailed", error.message);
    }
    throw new RecoveryRequired(
      "fileFailed",
      "Exclusive move outcome unknown. Check " + from + " and " + to,
    );
  }
}
async function linkExclusive(from: string, to: string) {
  try {
    await link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EXDEV")
      throw new PeerComputerError("fileFailed", "Cross-volume moves are unsupported");
    if (code === "ENOTSUP" || code === "EPERM" || code === "ENOSYS")
      throw new PeerComputerError(
        "fileFailed",
        "Filesystem supports neither exclusive moves nor hard links",
      );
    throw error;
  }
}
const writing = new Set<string>();
async function atomicWrite(
  target: string,
  bytes: Buffer,
  roots: string[],
  check: () => Promise<void>,
  launcher?: string,
  signal?: AbortSignal,
) {
  const parent = await realpath(dirname(target));
  await safeFilePath(target, roots, true);
  const path = join(parent, randomUUID() + ".tmp");
  const key = join(parent, basename(target));
  if (writing.has(key)) throw new PeerComputerError("fileFailed", "Write already in progress");
  writing.add(key);
  try {
    if ((await realpath(dirname(target))) !== parent)
      throw new PeerComputerError("policyDenied", "Directory changed");
    const original = await entryAt(target);
    if (
      original &&
      (!original.isFile() ||
        original.nlink !== 1 ||
        (process.platform !== "win32" && original.uid !== process.getuid?.()))
    )
      throw new PeerComputerError(
        "policyDenied",
        "Expected a regular file owned by the current user",
      );
    if (original) await fs.access(target, fs.constants.W_OK);
    await check();
    const file = await fs.open(path, "wx", 0o600);
    let cleanup = true;
    try {
      try {
        if (process.platform === "win32") {
          try {
            await computerFiles(launcher, "private-file", [path], signal);
          } catch {
            throw new PeerComputerError(
              "accessDenied",
              "Could not enforce a private Windows ACL for staged data",
            );
          }
        }
        await check();
        await file.writeFile(bytes);
        if (original && process.platform !== "win32") {
          await check();
          if ((await file.stat()).gid !== original.gid) {
            await check();
            await file.chown(original.uid, original.gid);
            await check();
          }
          await file.chmod(original.mode & 0o777);
        }
        await check();
        await file.sync();
      } finally {
        await file.close();
      }
      await check();
      await safeFilePath(target, roots, true);
      if ((await realpath(dirname(target))) !== parent)
        throw new PeerComputerError("policyDenied", "Directory changed");
      await check();
      // No await between the final identity check and dispatching the commit.
      const current = lstatSync(key, { throwIfNoEntry: false });
      if (
        original &&
        (!current ||
          current.dev !== original.dev ||
          current.ino !== original.ino ||
          current.ctimeMs !== original.ctimeMs ||
          current.mtimeMs !== original.mtimeMs ||
          current.size !== original.size ||
          current.nlink !== 1)
      )
        throw new PeerComputerError("fileFailed", "Destination changed");
      if (!original) {
        if (await nativeMove(path, key, launcher)) cleanup = false;
        else {
          await check();
          await linkExclusive(path, key);
        }
        return;
      }
      if (process.platform === "win32") await replaceWindowsFile(launcher, key, path);
      else await fs.rename(path, key);
      cleanup = false;
    } catch (error) {
      if (error instanceof RecoveryRequired) cleanup = false;
      throw error;
    } finally {
      if (cleanup) await unlink(path);
    }
  } finally {
    writing.delete(key);
  }
}
export async function runFileAction(
  request: c.PeerComputerRequest,
  roots: string[],
  check: () => Promise<void>,
  launcher?: string,
  signal?: AbortSignal,
  dataDirectory = defaultWebDataDirectory(),
): Promise<c.JsonValue> {
  const path = request.path;
  if (!path) throw new PeerComputerError("invalidRequest", "path is required for files");
  const action = request.fileAction;
  if (!action) throw new PeerComputerError("invalidRequest", "fileAction is required for files");
  if (action === "mkdir") return createDirectory(path, roots, check, dataDirectory);
  const target = await safeFilePath(path, roots, action === "write");
  await check();
  await protectData(target, dataDirectory, action === "move" || action === "delete");
  if (action === "read") return readRange(target, request, check, roots, dataDirectory);
  if (action === "list") {
    const entries: c.JsonObject[] = [];
    for await (const entry of await opendir(target)) {
      if (entries.length === 256) return { path: target, entries, truncated: true };
      if (entries.length % 64 === 0) await check();
      entries.push({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" });
    }
    return { path: target, entries, truncated: false };
  }
  if (action === "write") {
    const bytes = writeBytes(request);
    const encoding = request.text !== undefined ? "utf8" : "base64";
    await atomicWrite(target, bytes, roots, check, launcher, signal);
    return { path: target, written: true, encoding, bytes: bytes.byteLength };
  }
  if (action === "move") {
    if (!request.destination)
      throw new PeerComputerError("invalidRequest", "destination is required for move");
    const destination = await safeFilePath(request.destination, roots, true);
    await protectData(destination, dataDirectory, true);
    await protectRoot(target, roots);
    if (await entryAt(destination))
      throw new PeerComputerError("policyDenied", "Destination already exists");
    const source = await lstat(target);
    if (source.isDirectory()) {
      if (withinRoot(destination, target))
        throw new PeerComputerError("policyDenied", "Cannot move a directory into itself");
      await check();
      // POSIX rename may replace an empty directory. Reserve that name exclusively first.
      // Windows does not allow replacing a directory with rename.
      if (process.platform === "win32") await rename(target, destination);
      else {
        await mkdir(destination, { mode: 0o700 });
        try {
          await check();
          await rename(target, destination);
        } catch (error) {
          await rmdir(destination).catch(() => {});
          throw error;
        }
      }
      return { path: target, destination, moved: true };
    }
    if (!source.isFile())
      throw new PeerComputerError("policyDenied", "Expected regular file or directory");
    await check();
    if (await nativeMove(target, destination, launcher))
      return { path: target, destination, moved: true };
    if (launcher) await check();
    await linkExclusive(target, destination);
    try {
      await check();
      const [before, after] = await Promise.all([lstat(target), lstat(destination)]);
      if (
        before.ino !== source.ino ||
        before.dev !== source.dev ||
        after.ino !== source.ino ||
        after.dev !== source.dev
      )
        throw new PeerComputerError("policyDenied", "Source changed");
      await check();
      await unlink(target);
    } catch (error) {
      const [before, after] = await Promise.all([entryAt(target), entryAt(destination)]);
      if (
        before?.ino === source.ino &&
        before.dev === source.dev &&
        after?.ino === source.ino &&
        after.dev === source.dev
      )
        await unlink(destination);
      throw error;
    }
    return { path: target, destination, moved: true };
  }
  await protectRoot(target, roots);
  const entry = await lstat(target);
  if (entry.isDirectory() && !request.recursive && (await readdir(target)).length > 0)
    throw new PeerComputerError(
      "policyDenied",
      "Refusing to delete a non-empty directory without recursive=true",
    );
  await check();
  if (entry.isDirectory() && !request.recursive) await rmdir(target);
  else if (entry.isDirectory()) await removeTree(target, roots, check);
  else await unlink(target);
  return { path: target, deleted: true };
}
