/** Shared content-addressed Web-owned file bytes. */
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, link, mkdir, open, realpath, rm, type FileHandle } from "node:fs/promises";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  ATTACHMENT_DATA_DIRECTORY,
  ATTACHMENT_FILE_DIRECTORY,
  WEB_FILE_ATTACHMENT_PREFIX,
} from "./constants.js";
import { AttachmentStoreError } from "./errors.js";

const WEB_FILE_ATTACHMENT_HASH_LENGTH = 64;
const WEB_FILE_ATTACHMENT_NAME_MAX_BYTES = 160;

export interface WebFileRef {
  attachmentId: string;
  name: string;
  bytes: number;
}
interface StoredAttachmentFile {
  readonly path: string;
  readonly file: WebFileRef;
  readonly hash: string;
  readonly bytes: number;
}

const MAX_EXTENSION_BYTES = 32;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function invalid(message: string): never {
  throw new AttachmentStoreError("session/attachment-invalid", message, "FILE_UNAVAILABLE");
}

/** Longest prefix of `value` within `bytes` UTF-8 bytes, never splitting a code point. */
function truncateBytes(value: string, bytes: number): string {
  let result = "";
  for (const char of value) {
    if (Buffer.byteLength(result + char) > bytes) break;
    result += char;
  }
  return result;
}
// Windows drops trailing dots and spaces. Strip dots and every `trim()` whitespace in one
// pass, so a cut ending in "\u00a0." cannot leave a no-break space that a second pass removes.
const trimName = (value: string): string => value.trim().replace(/[.\s]+$/u, "");
/** Fits an already trimmed name within `limit` bytes, keeping a short extension. */
function fitName(clean: string, limit: number): string {
  if (Buffer.byteLength(clean) <= limit) return clean;
  // Keep a short extension so a long file name still opens as its type.
  const extension = /\.[^. ]+$/u.exec(clean)?.[0] ?? "";
  const kept = Buffer.byteLength(extension) <= MAX_EXTENSION_BYTES ? extension : "";
  const stem = trimName(
    truncateBytes(clean.slice(0, clean.length - kept.length), limit - Buffer.byteLength(kept)),
  );
  // A cut may end on a dot or space, which Windows drops and `trimName` removes.
  if (stem) return `${stem}${kept}`;
  // A stem of only dots or spaces trims away; name it so the extension survives.
  return kept ? `attachment${kept}` : trimName(truncateBytes(clean, limit));
}

/** NFC, filesystem-illegal characters become `_`, trailing dots and spaces drop. */
function cleanName(name: string): string {
  return trimName(name.normalize("NFC").replace(/[\\/<>:"|?*\u0000-\u001f\u007f]/gu, "_"));
}

/** Idempotent: `reference()` accepts a stored object only when its name is already safe. */
function safeAttachmentName(name = "attachment"): string {
  let result = fitName(cleanName(name), WEB_FILE_ATTACHMENT_NAME_MAX_BYTES);
  // Check device names on the final name: trimming a cut can expose one ("CON   .txt").
  // The prefix gets its byte from the name so the result stays within the limit.
  if (RESERVED_NAME.test(result))
    result = `_${fitName(result, WEB_FILE_ATTACHMENT_NAME_MAX_BYTES - 1)}`;
  return result || "attachment";
}

/** Longest prefix of `value` whose percent-encoded form stays within `encoded` characters and whose UTF-8 form stays within `bytes`, never splitting a code point. */
function truncateEncoded(value: string, encoded: number, bytes: number): string {
  let result = "";
  for (const char of value) {
    if (
      encodeURIComponent(result + char).length > encoded ||
      Buffer.byteLength(result + char) > bytes
    )
      break;
    result += char;
  }
  return result;
}

/**
 * Storage name whose `web-file:<sha256>/<encodedName>` managed ID stays within `idMaxLength`
 * characters, so Desktop uploads stay readable by older contract versions. Shortens only when
 * the sanitized name is over-long — UTF-8 bytes past the storage cap or the encoded form past
 * the ID budget; the shortened name keeps a readable prefix, a stable digest of the original
 * full name, and a short extension, so same-content uploads with different long names never
 * share a storage name. The result is always a `safeAttachmentName` fixed point (Web and Host
 * can both open the stored object).
 */
export function safeAttachmentNameForId(name: string, idMaxLength: number): string {
  const clean = cleanName(name);
  // `safeAttachmentName` prefixes Windows device names with "_"; reserve that extra character.
  const reservedNamePrefix = RESERVED_NAME.test(clean) ? 1 : 0;
  const byteBudget = WEB_FILE_ATTACHMENT_NAME_MAX_BYTES - reservedNamePrefix;
  const budget =
    idMaxLength -
    WEB_FILE_ATTACHMENT_PREFIX.length -
    WEB_FILE_ATTACHMENT_HASH_LENGTH -
    1 -
    reservedNamePrefix;
  if (Buffer.byteLength(clean) <= byteBudget && encodeURIComponent(clean).length <= budget)
    return safeAttachmentName(name);
  // Truncation drops trailing distinguishing characters (…稿A vs …稿B), so the digest of the
  // original name is what keeps distinct uploads on distinct storage names.
  const extension = /\.[^. ]+$/u.exec(clean)?.[0] ?? "";
  const kept = Buffer.byteLength(extension) <= MAX_EXTENSION_BYTES ? extension : "";
  const suffix = `~${createHash("sha256").update(name).digest("hex").slice(0, 8)}${kept}`;
  const stem = truncateEncoded(
    clean.slice(0, clean.length - kept.length),
    budget - encodeURIComponent(suffix).length,
    byteBudget - Buffer.byteLength(suffix),
  );
  return safeAttachmentName(`${stem}${suffix}`);
}

/** Message attachment names are capped at the Group Chat contract's 256 characters. */
const ATTACHMENT_NAME_MAX_CHARS = 256;

/**
 * Message display name: the same character cleaning as `safeAttachmentName` (NFC, filesystem
 * and control characters become `_`, trailing dots and spaces drop) without the storage byte
 * cap, so legal long display names survive. NFC can expand a schema-valid upload name past the
 * contract's attachment-name limit, so an over-long result is cut as a fallback.
 */
export function safeAttachmentDisplayName(name: string): string {
  const clean = cleanName(name);
  if (clean.length <= ATTACHMENT_NAME_MAX_CHARS) return clean || "attachment";
  let cut = clean.slice(0, ATTACHMENT_NAME_MAX_CHARS);
  // Never leave half of a surrogate pair at the cut.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return trimName(cut) || "attachment";
}

function fileRef(path: string, name: string, bytes: number): WebFileRef {
  return {
    attachmentId: `${WEB_FILE_ATTACHMENT_PREFIX}${basename(dirname(path))}/${encodeURIComponent(name)}`,
    name,
    bytes,
  };
}

export class WebFileStore {
  readonly directory: string;

  constructor(dataDirectory: string) {
    const path = join(dataDirectory, ATTACHMENT_DATA_DIRECTORY, ATTACHMENT_FILE_DIRECTORY);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (lstatSync(path).isSymbolicLink())
      throw new Error("Web file directory must not be a symlink");
    // Match fs/promises.realpath's native Windows representation (drive case,
    // junction resolution and expanded 8.3 names), not the JS fallback spelling.
    this.directory = realpathSync.native(path);
    if (/[\u0000-\u001f\u007f]/u.test(this.directory))
      throw new Error("Invalid Web file directory");
  }

  /** Store one stream as an immutable content-addressed file. */
  async storeStream(
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
  ): Promise<StoredAttachmentFile> {
    // UUID directories isolate incomplete streams; only completed objects receive a reference.
    const pending = join(this.directory, randomUUID());
    await mkdir(pending, { mode: 0o700 });
    const temporary = join(pending, "pending");
    const fd = await open(temporary, "wx", 0o600);
    const digest = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of chunks) {
        bytes += chunk.byteLength;
        if (!Number.isSafeInteger(bytes)) throw new Error("File size cannot be represented safely");
        digest.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const written = await fd.write(chunk, offset, chunk.byteLength - offset);
          if (!written.bytesWritten) throw new Error("File write made no progress");
          offset += written.bytesWritten;
        }
      }
      await fd.close();
      return await this.commitFile(temporary, digest.digest("hex"), bytes, name);
    } finally {
      await fd.close().catch(() => {});
      await rm(pending, { recursive: true, force: true });
    }
  }

  destination(hash: string, bytes: number, name?: string): StoredAttachmentFile {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid attachment digest");
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid attachment size");
    const filename = safeAttachmentName(name);
    const path = join(this.directory, hash, filename);
    return { path, file: fileRef(path, filename, bytes), hash, bytes };
  }

  /** Link an already written upload task into its immutable final location. */
  async commitFile(
    source: string,
    hash: string,
    bytes: number,
    name?: string,
  ): Promise<StoredAttachmentFile> {
    const { path } = this.destination(hash, bytes, name);
    const folder = dirname(path);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if ((await lstat(folder)).isSymbolicLink() || (await realpath(folder)) !== folder)
      throw new Error("File directory symlink refused");
    try {
      await link(source, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await this.verify(path, hash, bytes);
    }
    const file = this.reference(path);
    if (!file) throw new Error("Stored file unavailable");
    return { path, file, hash, bytes };
  }

  /** Open an owned `web-file:<sha256>/<encodedName>` object read-only without following symlinks. */
  async openByAttachmentId(attachmentId: string): Promise<
    | {
        readonly handle: FileHandle;
        readonly name: string;
        readonly bytes: number;
      }
    | undefined
  > {
    if (!attachmentId.startsWith(WEB_FILE_ATTACHMENT_PREFIX)) return undefined;
    const rest = attachmentId.slice(WEB_FILE_ATTACHMENT_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return undefined;
    const hash = rest.slice(0, slash);
    if (!/^[a-f0-9]{64}$/u.test(hash)) return undefined;
    let name: string;
    try {
      name = decodeURIComponent(rest.slice(slash + 1));
    } catch {
      return undefined;
    }
    if (!name || safeAttachmentName(name) !== name) return undefined;
    const folder = join(this.directory, hash);
    const filePath = join(folder, name);
    let handle: FileHandle | undefined;
    let keepOpen = false;
    try {
      const [folderStat, folderReal] = await Promise.all([lstat(folder), realpath(folder)]);
      if (folderStat.isSymbolicLink() || folderReal !== folder) return undefined;
      const [preStat, fileReal] = await Promise.all([lstat(filePath), realpath(filePath)]);
      if (preStat.isSymbolicLink() || !preStat.isFile() || fileReal !== filePath) return undefined;
      handle = await open(
        filePath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const opened = await handle.stat();
      if (
        !opened.isFile() ||
        opened.dev !== preStat.dev ||
        opened.ino !== preStat.ino ||
        !Number.isSafeInteger(opened.size)
      ) {
        return undefined;
      }
      keepOpen = true;
      return { handle, name, bytes: opened.size };
    } catch {
      return undefined;
    } finally {
      if (!keepOpen) await handle?.close();
    }
  }

  /** Only Web-owned paths receive byte metadata; ordinary native files remain references. */
  reference(path: string): WebFileRef | undefined {
    const folder = dirname(resolve(path));
    const name = basename(path);
    if (
      dirname(folder) !== this.directory ||
      !/^[a-f0-9]{64}$/u.test(basename(folder)) ||
      safeAttachmentName(name) !== name
    )
      return undefined;
    try {
      if (realpathSync.native(path) !== join(folder, name) || lstatSync(path).isSymbolicLink())
        return undefined;
      const stat = lstatSync(path);
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) return undefined;
      return fileRef(path, name, stat.size);
    } catch {
      return undefined;
    }
  }

  async verify(path: string, hash: string, bytes: number): Promise<void> {
    let fd: FileHandle | undefined;
    try {
      if ((await realpath(path)) !== path || (await lstat(path)).isSymbolicLink())
        throw new Error("File symlink refused");
      fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = await fd.stat();
      if (!before.isFile() || before.size !== bytes || !Number.isSafeInteger(bytes))
        throw new Error("File size changed");
      const digest = createHash("sha256");
      let length = 0;
      for await (const chunk of createReadStream(path, { fd: fd.fd, autoClose: false })) {
        length += (chunk as Buffer).length;
        if (length > bytes) throw new Error("File grew while reading");
        digest.update(chunk as Buffer);
      }
      const after = await fd.stat();
      if (
        length !== bytes ||
        digest.digest("hex") !== hash ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs
      )
        throw new Error("File content changed");
    } catch {
      invalid("The uploaded file is unavailable or changed; select it again.");
    } finally {
      await fd?.close();
    }
  }

  /** Verify an already opened handle once, leaving its descriptor available for later reads. */
  async verifyOpened(handle: FileHandle, hash: string, bytes: number): Promise<void> {
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size !== bytes || !Number.isSafeInteger(bytes))
        throw new Error("File size changed");
      const digest = createHash("sha256");
      const buffer = Buffer.allocUnsafe(256 * 1024);
      let offset = 0;
      while (offset < bytes) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, bytes - offset),
          offset,
        );
        if (!bytesRead) throw new Error("File ended before its declared size");
        digest.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (
        digest.digest("hex") !== hash ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs
      )
        throw new Error("File content changed");
    } catch {
      throw new AttachmentStoreError(
        "session/attachment-not-found",
        "The stored attachment is unavailable or changed.",
      );
    }
  }
}
