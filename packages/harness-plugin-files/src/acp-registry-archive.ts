import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, createGunzip, inflateRaw } from "node:zlib";

import {
  ACP_REGISTRY_BINARY_MAX_BYTES,
  ACP_REGISTRY_UNPACKED_MAX_BYTES,
  acpRegistryCmdSchema,
  acpRegistrySha256Schema,
} from "@codexhost/shared-contracts";

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_EXPANSION_RATIO = 200;
const DEFAULT_EXPANSION_FLOOR_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 32;
const MAX_PAX_HEADER_BYTES = 64 * 1024;
const MAX_GNU_LONGNAME_BYTES = 4096;

const ZIP_END = 0x06054b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_LOCAL = 0x04034b50;
const TAR_BLOCK_SIZE = 512;

const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const inflate = promisify(inflateRaw);

export class AcpRegistryArchiveError extends Error {}

export type AcpRegistryArchiveFormat = "zip" | "tar.gz" | "tar";

export interface AcpRegistryArchiveLimits {
  readonly maxArchiveBytes?: number | undefined;
  readonly maxUnpackedBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxExpansionRatio?: number | undefined;
  readonly expansionFloorBytes?: number | undefined;
  readonly maxDepth?: number | undefined;
}

export interface AcpRegistryExtractResult {
  readonly format: AcpRegistryArchiveFormat;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: readonly string[];
}

interface ResolvedArchiveLimits {
  readonly maxArchiveBytes: number;
  readonly maxUnpackedBytes: number;
  readonly maxEntries: number;
  readonly maxExpansionRatio: number;
  readonly expansionFloorBytes: number;
  readonly maxDepth: number;
}

function resolveLimits(limits: AcpRegistryArchiveLimits = {}): ResolvedArchiveLimits {
  return {
    maxArchiveBytes: limits.maxArchiveBytes ?? ACP_REGISTRY_BINARY_MAX_BYTES,
    maxUnpackedBytes: limits.maxUnpackedBytes ?? ACP_REGISTRY_UNPACKED_MAX_BYTES,
    maxEntries: limits.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxExpansionRatio: limits.maxExpansionRatio ?? DEFAULT_MAX_EXPANSION_RATIO,
    expansionFloorBytes: limits.expansionFloorBytes ?? DEFAULT_EXPANSION_FLOOR_BYTES,
    maxDepth: limits.maxDepth ?? DEFAULT_MAX_DEPTH,
  };
}

function checkArchive(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AcpRegistryArchiveError(`Invalid ACP Registry archive: ${message}`);
}

export function isPathInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Constant-time, case-insensitive 64-char hexadecimal SHA-256 verification. */
export function verifySha256(bytes: Uint8Array, expectedHex: string): boolean {
  if (!acpRegistrySha256Schema.safeParse(expectedHex).success) return false;
  const actual = createHash("sha256").update(bytes).digest();
  const expected = Buffer.from(expectedHex.toLowerCase(), "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function assertSha256(bytes: Uint8Array, expectedHex: string): string {
  if (!acpRegistrySha256Schema.safeParse(expectedHex).success) {
    throw new AcpRegistryArchiveError("Expected a valid 64-character SHA-256 digest");
  }
  const actualHex = computeSha256Hex(bytes);
  const actualBuf = Buffer.from(actualHex, "hex");
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AcpRegistryArchiveError(
      `SHA-256 digest mismatch: expected ${expectedHex.toLowerCase()}, got ${actualHex}`,
    );
  }
  return actualHex;
}

export function isSupportedArchiveUrl(archiveUrl: string): boolean {
  try {
    detectArchiveFormat(archiveUrl);
    return true;
  } catch {
    return false;
  }
}

export function detectArchiveFormat(archiveUrl: string): AcpRegistryArchiveFormat {
  let pathname: string;
  try {
    pathname = new URL(archiveUrl).pathname.toLowerCase();
  } catch {
    pathname = archiveUrl.split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  }
  if (pathname.endsWith(".zip")) return "zip";
  if (pathname.endsWith(".tar.gz") || pathname.endsWith(".tgz")) return "tar.gz";
  if (pathname.endsWith(".tar")) return "tar";
  throw new AcpRegistryArchiveError(
    `Unsupported archive format for "${pathname || archiveUrl}" (expected .zip, .tar.gz, .tgz, or .tar)`,
  );
}

/**
 * Validate and normalize an archive entry path.
 * Returns `null` only for a benign archive root directory entry (`.` or `./`).
 */
function sanitizeArchivePath(
  rawName: string,
  directory: boolean,
  maxDepth: number,
  allowBackslashNormalization: boolean,
): string | null {
  checkArchive(rawName.length <= 512, "entry path is too long");
  checkArchive(!/[\x00-\x1f\x7f]/u.test(rawName), "entry path contains control characters");
  checkArchive(
    !rawName.startsWith("/") && !rawName.startsWith("\\") && !/^[A-Za-z]:/u.test(rawName),
    "unsafe absolute entry path",
  );
  if (!allowBackslashNormalization) {
    checkArchive(!rawName.includes("\\"), "unsafe backslash in entry path");
  }
  let normalized = allowBackslashNormalization ? rawName.replaceAll("\\", "/") : rawName;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (directory && (normalized === "" || normalized === ".")) return null;
  if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  checkArchive(normalized.length > 0 && normalized !== ".", "unsafe empty entry path");

  const parts = normalized.split("/");
  checkArchive(parts.length <= maxDepth, "entry path is nested too deeply");
  for (const part of parts) {
    checkArchive(
      part.length > 0 &&
        part !== "." &&
        part !== ".." &&
        !/[. ]$/u.test(part) &&
        !/[\\<>:"|?*]/u.test(part) &&
        !WINDOWS_RESERVED_NAME_PATTERN.test(part),
      `unsafe entry path "${rawName}"`,
    );
  }
  return parts.join("/");
}

type PathRegistry = Map<string, { name: string; directory: boolean; explicit: boolean }>;

function registerValidatedPath(paths: PathRegistry, relative: string, directory: boolean): void {
  const parts = relative.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    const segment = parts.slice(0, i).join("/");
    const key = segment.normalize("NFC").toLowerCase();
    const explicit = i === parts.length;
    const isDirectory = !explicit || directory;
    const previous = paths.get(key);
    checkArchive(
      !previous ||
        (previous.name === segment &&
          previous.directory === isDirectory &&
          !(previous.explicit && explicit)),
      `duplicate or conflicting entry path "${relative}"`,
    );
    if (!previous || explicit) {
      paths.set(key, { name: segment, directory: isDirectory, explicit });
    }
  }
}

async function ensureSafeDirectory(destReal: string, relativeDir: string): Promise<string> {
  const target = relativeDir ? path.resolve(destReal, relativeDir) : destReal;
  checkArchive(isPathInside(target, destReal), `directory escapes destination: "${relativeDir}"`);
  await mkdir(target, { recursive: true, mode: 0o755 });
  const targetReal = await realpath(target);
  checkArchive(
    isPathInside(targetReal, destReal),
    `resolved directory escapes destination: "${relativeDir}"`,
  );
  return targetReal;
}

async function writeSafeFile(
  destReal: string,
  relativeFile: string,
  contents: Uint8Array,
  executable: boolean,
): Promise<void> {
  const target = path.resolve(destReal, relativeFile);
  checkArchive(
    isPathInside(target, destReal) && target !== destReal,
    `file escapes destination: "${relativeFile}"`,
  );
  const parentRel = path.dirname(relativeFile);
  await ensureSafeDirectory(destReal, parentRel === "." ? "" : parentRel);
  const parentReal = await realpath(path.dirname(target));
  checkArchive(
    isPathInside(parentReal, destReal),
    `parent directory escapes destination: "${relativeFile}"`,
  );
  const finalTarget = path.join(parentReal, path.basename(target));
  checkArchive(
    isPathInside(finalTarget, destReal) && finalTarget !== destReal,
    `resolved file escapes destination: "${relativeFile}"`,
  );
  await writeFile(finalTarget, contents, {
    flag: "wx",
    mode: executable ? 0o755 : 0o644,
  });
}

interface IndexedZipEntry {
  readonly input: Buffer;
  readonly method: number;
  readonly size: number;
  readonly crc: number;
  readonly name: string | null;
  readonly directory: boolean;
  readonly executable: boolean;
}

function indexZipEntries(zip: Buffer, limits: ResolvedArchiveLimits): IndexedZipEntry[] {
  checkArchive(zip.length <= limits.maxArchiveBytes, "archive exceeds the safety size limit");
  checkArchive(zip.length >= 22, "truncated ZIP archive");

  const u16 = (offset: number) => zip.readUInt16LE(offset);
  const u32 = (offset: number) => zip.readUInt32LE(offset);
  let end = zip.length - 22;
  const earliest = Math.max(0, end - 0xffff);
  while (end >= earliest && (u32(end) !== ZIP_END || end + 22 + u16(end + 20) !== zip.length)) {
    end -= 1;
  }
  checkArchive(end >= earliest, "missing end of central directory");

  const count = u16(end + 10);
  const start = u32(end + 16);
  checkArchive(
    u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === count,
    "multi-disk archive is unsupported",
  );
  checkArchive(
    start + u32(end + 12) === end,
    "invalid central directory bounds (ZIP64 is unsupported)",
  );
  checkArchive(count > 0 && count <= limits.maxEntries, `expected 1–${limits.maxEntries} entries`);

  const paths: PathRegistry = new Map();
  const ranges: { start: number; end: number }[] = [];
  const entries: IndexedZipEntry[] = [];
  let total = 0;
  let totalCompressed = 0;
  let central = start;

  for (let index = 0; index < count; index += 1) {
    checkArchive(central + 46 <= end && u32(central) === ZIP_CENTRAL, "truncated central entry");
    const flags = u16(central + 8);
    const method = u16(central + 10);
    const crc = u32(central + 16);
    const compressed = u32(central + 20);
    const size = u32(central + 24);
    const nameLength = u16(central + 28);
    const next = central + 46 + nameLength + u16(central + 30) + u16(central + 32);
    const attr = u32(central + 38);
    const unixMode = (attr >>> 16) & 0xffff;
    const fileType = unixMode & 0xf000;
    const local = u32(central + 42);

    checkArchive(next <= end && u16(central + 34) === 0, "invalid central entry bounds");
    checkArchive(
      (flags & ~0x080e) === 0 && (method === 0 || method === 8),
      "unsupported ZIP flags or compression",
    );
    const rawName = zip.subarray(central + 46, central + 46 + nameLength);
    const decodedName = utf8.decode(rawName);
    const directory = decodedName.endsWith("/") || decodedName.endsWith("\\");
    checkArchive(
      fileType === 0 || fileType === (directory ? 0x4000 : 0x8000),
      "symlink or special file is forbidden",
    );
    checkArchive(directory || !(attr & 0x10), "inconsistent directory attribute");

    const relative = sanitizeArchivePath(decodedName, directory, limits.maxDepth, true);
    if (relative !== null) {
      registerValidatedPath(paths, relative, directory);
    }

    checkArchive(local + 30 <= start && u32(local) === ZIP_LOCAL, "invalid local header");
    const data = local + 30 + nameLength + u16(local + 28);
    checkArchive(
      data + compressed <= start &&
        u16(local + 26) === nameLength &&
        u16(local + 6) === flags &&
        u16(local + 8) === method &&
        zip.subarray(local + 30, local + 30 + nameLength).equals(rawName),
      "local header disagrees with central directory",
    );

    let localEnd = data + compressed;
    if (flags & 8) {
      const matches = (offset: number) =>
        offset + 12 <= start &&
        u32(offset) === crc &&
        u32(offset + 4) === compressed &&
        u32(offset + 8) === size;
      if (localEnd + 4 <= start && u32(localEnd) === 0x08074b50 && matches(localEnd + 4)) {
        localEnd += 16;
      } else {
        checkArchive(matches(localEnd), "invalid data descriptor");
        localEnd += 12;
      }
    } else {
      checkArchive(
        u32(local + 14) === crc && u32(local + 18) === compressed && u32(local + 22) === size,
        "local entry sizes or CRC disagree",
      );
    }

    ranges.push({ start: local, end: localEnd });
    total += size;
    totalCompressed += compressed;
    checkArchive(total <= limits.maxUnpackedBytes, "unpacked data exceeds the safety size limit");
    checkArchive(
      size <= Math.max(limits.expansionFloorBytes, compressed * limits.maxExpansionRatio),
      "entry exceeds the safety compression ratio",
    );
    checkArchive(
      total <= Math.max(limits.expansionFloorBytes, totalCompressed * limits.maxExpansionRatio),
      "archive exceeds the safety compression ratio",
    );
    checkArchive(!directory || size === 0, "directory contains file data");

    entries.push({
      input: zip.subarray(data, data + compressed),
      method,
      size,
      crc,
      name: relative,
      directory,
      executable: !directory && (unixMode & 0o100) !== 0,
    });
    central = next;
  }

  checkArchive(central === end, "incorrect central directory size");
  ranges.sort((a, b) => a.start - b.start);
  let previousEnd = 0;
  for (const range of ranges) {
    checkArchive(previousEnd <= range.start, "overlapping local entries");
    previousEnd = range.end;
  }
  return entries;
}

async function extractZip(
  zip: Buffer,
  destReal: string,
  limits: ResolvedArchiveLimits,
): Promise<AcpRegistryExtractResult> {
  const entries = indexZipEntries(zip, limits);
  const files: string[] = [];
  let totalBytes = 0;

  for (let index = 0; index < entries.length; index += 1) {
    if (index > 0 && index % 32 === 0) await yieldToEventLoop();
    const entry = entries[index]!;
    const bytes =
      entry.method === 0
        ? entry.input
        : await inflate(entry.input, { maxOutputLength: Math.max(1, entry.size) });
    checkArchive(
      bytes.length === entry.size && crc32(bytes) === entry.crc,
      "entry size or CRC mismatch",
    );

    if (entry.name === null) continue;
    if (entry.directory) {
      await ensureSafeDirectory(destReal, entry.name);
    } else {
      await writeSafeFile(destReal, entry.name, bytes, entry.executable);
      files.push(entry.name);
      totalBytes += bytes.length;
    }
  }
  return { format: "zip", fileCount: files.length, totalBytes, files };
}

async function* iterateBufferChunks(buffer: Buffer, chunkSize = 64 * 1024): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    yield buffer.subarray(offset, Math.min(offset + chunkSize, buffer.length));
  }
}

async function* iterateGunzipBounded(
  bytes: Buffer,
  maxDecompressedBytes: number,
): AsyncGenerator<Buffer> {
  checkArchive(bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b, "invalid GZIP header");
  const gunzip = createGunzip();
  let total = 0;
  let endError: unknown;
  gunzip.on("error", (error) => {
    endError = new AcpRegistryArchiveError(`Invalid ACP Registry archive: ${error.message}`, {
      cause: error,
    });
  });
  gunzip.end(bytes);
  try {
    for await (const rawChunk of gunzip) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      total += chunk.length;
      if (total > maxDecompressedBytes) {
        gunzip.destroy();
        throw new AcpRegistryArchiveError(
          "Invalid ACP Registry archive: decompressed GZIP stream exceeds safety limit",
        );
      }
      yield chunk;
    }
    if (endError) throw endError;
  } catch (error) {
    gunzip.destroy();
    if (error instanceof AcpRegistryArchiveError) throw error;
    throw new AcpRegistryArchiveError(
      `Invalid ACP Registry archive: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

class ChunkReader {
  readonly #iterator: AsyncIterator<Buffer>;
  #chunks: Buffer[] = [];
  #headOffset = 0;
  #bufferedBytes = 0;
  #eof = false;

  constructor(source: AsyncIterable<Buffer>) {
    this.#iterator = source[Symbol.asyncIterator]();
  }

  async #fill(minBytes: number): Promise<void> {
    while (this.#bufferedBytes < minBytes && !this.#eof) {
      const next = await this.#iterator.next();
      if (next.done) {
        this.#eof = true;
        break;
      }
      if (next.value.length > 0) {
        this.#chunks.push(next.value);
        this.#bufferedBytes += next.value.length;
      }
    }
  }

  async readExactOrEof(length: number): Promise<Buffer | null> {
    await this.#fill(length);
    if (this.#bufferedBytes < length) return null;
    return this.#consume(length);
  }

  async readExact(length: number, errorMessage: string): Promise<Buffer> {
    const data = await this.readExactOrEof(length);
    checkArchive(data !== null, errorMessage);
    return data;
  }

  async skipExact(length: number, errorMessage: string): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      await this.#fill(1);
      checkArchive(this.#bufferedBytes > 0, errorMessage);
      const first = this.#chunks[0]!;
      const available = first.length - this.#headOffset;
      const take = Math.min(remaining, available);
      this.#headOffset += take;
      this.#bufferedBytes -= take;
      remaining -= take;
      if (this.#headOffset >= first.length) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
    }
  }

  #consume(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0);
    const first = this.#chunks[0]!;
    const available = first.length - this.#headOffset;
    if (available >= length) {
      const slice = first.subarray(this.#headOffset, this.#headOffset + length);
      this.#headOffset += length;
      this.#bufferedBytes -= length;
      if (this.#headOffset >= first.length) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const chunk = this.#chunks[0]!;
      const avail = chunk.length - this.#headOffset;
      const copyLen = Math.min(length - written, avail);
      chunk.copy(out, written, this.#headOffset, this.#headOffset + copyLen);
      written += copyLen;
      this.#headOffset += copyLen;
      this.#bufferedBytes -= copyLen;
      if (this.#headOffset >= chunk.length) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
    }
    return out;
  }
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readTarString(header: Buffer, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const nulIndex = slice.indexOf(0);
  const raw = nulIndex === -1 ? slice : slice.subarray(0, nulIndex);
  return utf8.decode(raw);
}

function parseTarNumber(header: Buffer, start: number, length: number): number {
  const slice = header.subarray(start, start + length);
  if ((slice[0]! & 0x80) !== 0) {
    // GNU base-256 unsigned integer encoding.
    checkArchive((slice[0]! & 0x40) === 0, "negative TAR numeric field is unsupported");
    let value = slice[0]! & 0x7f;
    for (let i = 1; i < slice.length; i += 1) {
      value = value * 256 + slice[i]!;
      checkArchive(Number.isSafeInteger(value), "TAR numeric field overflow");
    }
    return value;
  }
  const text = readTarString(header, start, length).trim();
  if (text === "") return 0;
  checkArchive(/^[0-7]+$/u.test(text), `invalid octal TAR field "${text}"`);
  const parsed = Number.parseInt(text, 8);
  checkArchive(Number.isSafeInteger(parsed) && parsed >= 0, "invalid TAR numeric value");
  return parsed;
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarNumber(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsignedSum += byte;
    signedSum += byte < 128 ? byte : byte - 256;
  }
  checkArchive(expected === unsignedSum || expected === signedSum, "invalid TAR header checksum");
}

function parsePaxRecords(payload: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const spaceIndex = payload.indexOf(0x20, offset);
    checkArchive(spaceIndex > offset, "malformed PAX extended header");
    const lengthText = utf8.decode(payload.subarray(offset, spaceIndex));
    checkArchive(/^[1-9][0-9]*$/u.test(lengthText), "invalid PAX record length");
    const recordLength = Number.parseInt(lengthText, 10);
    const recordEnd = offset + recordLength;
    checkArchive(
      recordLength > spaceIndex - offset + 1 &&
        recordEnd <= payload.length &&
        payload[recordEnd - 1] === 0x0a,
      "truncated PAX record",
    );
    const body = utf8.decode(payload.subarray(spaceIndex + 1, recordEnd - 1));
    const eqIndex = body.indexOf("=");
    checkArchive(eqIndex > 0, "malformed PAX key/value pair");
    result[body.slice(0, eqIndex)] = body.slice(eqIndex + 1);
    offset = recordEnd;
  }
  return result;
}

async function extractTarStream(
  source: AsyncIterable<Buffer>,
  destReal: string,
  format: "tar" | "tar.gz",
  limits: ResolvedArchiveLimits,
): Promise<AcpRegistryExtractResult> {
  const reader = new ChunkReader(source);
  const paths: PathRegistry = new Map();
  const files: string[] = [];
  let entryCount = 0;
  let headerCount = 0;
  let totalBytes = 0;
  let readAnyBlock = false;

  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | undefined;
  let nextGnuLongName: string | undefined;

  while (true) {
    if (headerCount > 0 && headerCount % 32 === 0) await yieldToEventLoop();
    const header = await reader.readExactOrEof(TAR_BLOCK_SIZE);
    if (header === null) break;
    readAnyBlock = true;
    if (isZeroBlock(header)) {
      break;
    }

    headerCount += 1;
    checkArchive(headerCount <= limits.maxEntries, `expected at most ${limits.maxEntries} entries`);

    verifyTarChecksum(header);
    const typeByte = header[156]!;
    const typeflag = typeByte === 0 ? "\0" : String.fromCharCode(typeByte);
    const headerSize = parseTarNumber(header, 124, 12);
    const mode = parseTarNumber(header, 100, 8);
    const rawName = readTarString(header, 0, 100);
    const magic = readTarString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? readTarString(header, 345, 155) : "";

    const effectivePax = nextPax ? { ...globalPax, ...nextPax } : globalPax;
    const size =
      typeflag === "x" || typeflag === "g" || typeflag === "L"
        ? headerSize
        : effectivePax.size !== undefined
          ? Number(effectivePax.size)
          : headerSize;
    checkArchive(Number.isSafeInteger(size) && size >= 0, "invalid TAR entry size");

    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    const padding = paddedSize - size;

    if (typeflag === "x" || typeflag === "g") {
      checkArchive(size <= MAX_PAX_HEADER_BYTES, "PAX extended header exceeds safety limit");
      const payload = await reader.readExact(size, "truncated TAR entry payload");
      if (padding > 0) await reader.skipExact(padding, "truncated TAR entry payload");
      const parsedPax = parsePaxRecords(payload);
      if (typeflag === "g") globalPax = { ...globalPax, ...parsedPax };
      else nextPax = { ...(nextPax ?? {}), ...parsedPax };
      continue;
    }
    if (typeflag === "L") {
      checkArchive(size <= MAX_GNU_LONGNAME_BYTES, "GNU LongName exceeds safety limit");
      const payload = await reader.readExact(size, "truncated TAR entry payload");
      if (padding > 0) await reader.skipExact(padding, "truncated TAR entry payload");
      const nulIndex = payload.indexOf(0);
      nextGnuLongName = utf8.decode(nulIndex === -1 ? payload : payload.subarray(0, nulIndex));
      continue;
    }

    const combinedName =
      effectivePax.path ?? nextGnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextPax = undefined;
    nextGnuLongName = undefined;

    if (typeflag === "1" || typeflag === "2" || typeflag === "K") {
      throw new AcpRegistryArchiveError(
        `Invalid ACP Registry archive: links are forbidden in TAR ("${combinedName}")`,
      );
    }
    if (typeflag === "3" || typeflag === "4" || typeflag === "6") {
      throw new AcpRegistryArchiveError(
        `Invalid ACP Registry archive: device or FIFO entries are forbidden ("${combinedName}")`,
      );
    }
    if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "5") {
      throw new AcpRegistryArchiveError(
        `Invalid ACP Registry archive: unsupported TAR entry type "${typeflag}"`,
      );
    }

    // Compatibility with V7 TAR archives that encode directories as regular/NUL typeflag ending with `/`.
    const directory =
      typeflag === "5" || ((typeflag === "0" || typeflag === "\0") && combinedName.endsWith("/"));
    checkArchive(!directory || size === 0, "directory entry contains file data");

    entryCount += 1;
    checkArchive(entryCount <= limits.maxEntries, `expected at most ${limits.maxEntries} entries`);

    const relative = sanitizeArchivePath(combinedName, directory, limits.maxDepth, false);
    if (relative === null) {
      if (paddedSize > 0) await reader.skipExact(paddedSize, "truncated TAR entry payload");
      continue;
    }
    registerValidatedPath(paths, relative, directory);

    if (directory) {
      if (paddedSize > 0) await reader.skipExact(paddedSize, "truncated TAR entry payload");
      await ensureSafeDirectory(destReal, relative);
      continue;
    }

    totalBytes += size;
    checkArchive(
      totalBytes <= limits.maxUnpackedBytes,
      "unpacked data exceeds the safety size limit",
    );
    const payload = await reader.readExact(size, "truncated TAR entry payload");
    if (padding > 0) await reader.skipExact(padding, "truncated TAR entry payload");
    await writeSafeFile(destReal, relative, payload, (mode & 0o100) !== 0);
    files.push(relative);
  }

  checkArchive(readAnyBlock, "truncated TAR archive");
  checkArchive(entryCount > 0, "archive contains no entries");
  return { format, fileCount: files.length, totalBytes, files };
}

export async function extractSafeArchive(
  bytes: Buffer | Uint8Array,
  archiveUrl: string,
  destDir: string,
  limitsInput?: AcpRegistryArchiveLimits,
): Promise<AcpRegistryExtractResult> {
  const limits = resolveLimits(limitsInput);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  checkArchive(buffer.length <= limits.maxArchiveBytes, "archive exceeds the safety size limit");

  const format = detectArchiveFormat(archiveUrl);
  await mkdir(destDir, { recursive: true, mode: 0o700 });
  const destReal = await realpath(destDir);

  if (format === "zip") {
    return extractZip(buffer, destReal, limits);
  }
  if (format === "tar.gz") {
    const tarOverheadAllowance = Math.max(limits.maxEntries * TAR_BLOCK_SIZE, 1024 * 1024);
    const maxTarStreamBytes = Math.min(
      limits.maxUnpackedBytes + tarOverheadAllowance,
      Math.max(limits.expansionFloorBytes, buffer.length * limits.maxExpansionRatio),
    );
    return extractTarStream(
      iterateGunzipBounded(buffer, maxTarStreamBytes),
      destReal,
      "tar.gz",
      limits,
    );
  }
  return extractTarStream(iterateBufferChunks(buffer), destReal, "tar", limits);
}

/**
 * Resolve an archive-relative command strictly inside `rootDir`, ensuring it is a regular
 * non-symlink file that does not escape `rootDir` via any path component, and mark executable on POSIX.
 */
export async function resolveExtractedCommand(rootDir: string, cmd: string): Promise<string> {
  const validatedCmd = acpRegistryCmdSchema.parse(cmd);
  const rootReal = await realpath(rootDir);
  const normalized = validatedCmd.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  const segments = normalized.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new AcpRegistryArchiveError(`Unsafe extracted command path "${cmd}"`);
  }
  const candidate = path.resolve(rootReal, ...segments);
  if (!isPathInside(candidate, rootReal) || candidate === rootReal) {
    throw new AcpRegistryArchiveError(`Extracted command escapes installation root: "${cmd}"`);
  }

  // Reject symlinked path components and symlinked target files.
  let current = rootReal;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await lstat(current).catch((error) => {
      throw new AcpRegistryArchiveError(`Extracted command not found: "${cmd}"`, { cause: error });
    });
    if (info.isSymbolicLink()) {
      throw new AcpRegistryArchiveError(
        `Extracted command must not traverse or be a symlink: "${cmd}"`,
      );
    }
  }

  const finalInfo = await lstat(candidate);
  if (!finalInfo.isFile()) {
    throw new AcpRegistryArchiveError(`Extracted command is not a regular file: "${cmd}"`);
  }
  const resolvedReal = await realpath(candidate);
  if (!isPathInside(resolvedReal, rootReal) || resolvedReal === rootReal) {
    throw new AcpRegistryArchiveError(`Resolved command escapes installation root: "${cmd}"`);
  }

  if (process.platform !== "win32") {
    await chmod(resolvedReal, 0o755);
  }
  return resolvedReal;
}
