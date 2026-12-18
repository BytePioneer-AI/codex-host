import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import {
  GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
  GROUP_ATTACHMENT_FILE_ID_PREFIX,
  GROUP_ATTACHMENT_ID_MAX_LENGTH,
  GROUP_ATTACHMENT_IMAGE_MAX_PIXELS,
  GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES,
  GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH,
  GROUP_ATTACHMENT_RPC_MAX_BYTES,
  buildGroupFileAttachmentId,
  sanitizeGroupAttachmentFilename,
  type GroupAttachment,
  type GroupRoom,
  type GroupsReadAttachmentImageResult,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

export const WEB_IMAGE_ATTACHMENT_PREFIX = "web-image:";
export const WEB_FILE_ATTACHMENT_PREFIX = GROUP_ATTACHMENT_FILE_ID_PREFIX;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const WEB_IMAGE_LEAF_PATTERN = /^([a-f0-9]{64})\.(png|jpg|webp|gif)$/u;
const RASTER_EXTENSION_PATTERN = /\.(png|jpe?g|webp|gif)$/iu;
const SUPPORTED_RASTER_MEDIA_TYPES: ReadonlySet<string> = new Set(
  GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES,
);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export interface InspectedRasterImage {
  readonly mediaType: (typeof GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES)[number];
  readonly extension: "png" | "jpg" | "webp" | "gif";
  readonly width: number;
  readonly height: number;
}

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new DelegationControlError("INVALID_ARGUMENT", message, details);
}

function forbidden(message: string, details?: Record<string, unknown>): never {
  throw new DelegationControlError("FORBIDDEN", message, details);
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizeDeclaredMediaType(mediaType: string | undefined): string | undefined {
  if (mediaType === undefined) return undefined;
  const normalized = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Shared attachment root under `<hostDataDir>/web/attachments`, matching `WebImages` and `WebFiles`
 * in `packages/web-server` so Desktop and Web read and write the exact same store.
 */
export function groupAttachmentsRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), "web", "attachments");
}

export function groupAttachmentImagesDirectory(dataDir: string): string {
  return path.join(groupAttachmentsRoot(dataDir), "images");
}

export function groupAttachmentFilesDirectory(dataDir: string): string {
  return path.join(groupAttachmentsRoot(dataDir), "files");
}

async function ensurePrivateDirectory(directory: string, label: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) {
    throw new DelegationControlError("INTERNAL_ERROR", `${label} must not be a symlink`);
  }
  const canonical = await realpath(directory);
  if (CONTROL_CHAR_PATTERN.test(canonical)) {
    throw new DelegationControlError(
      "INTERNAL_ERROR",
      `${label} cannot contain control characters`,
    );
  }
  return canonical;
}

/** Strip a leading slash before a Windows drive prefix (`/D:/...` -> `D:/...`). */
export function normalizeLocalFilePath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? filePath.replace(/^\/(?=[A-Za-z]:[/\\])/u, "") : filePath;
}

/**
 * Pure lexical path gate run BEFORE any filesystem syscall (`realpath`, `lstat`, `open`).
 * Rejects control characters, URL schemes, relative paths, `..` traversal, UNC / mixed-separator
 * network paths (`\\`, `//`, `\/`, `/\`), Win32 / NT device paths (`\\?\`, `\\.\`, `\??\`), and ADS.
 */
export function isSafeAbsoluteLocalPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!rawPath || CONTROL_CHAR_PATTERN.test(rawPath)) return false;
  if (/^[\\/]{2}/u.test(rawPath) || /^\\[?]{2}[\\/]/u.test(rawPath)) return false;
  if (platform === "win32") {
    const normalized = normalizeLocalFilePath(rawPath, platform);
    if (/^[\\/]{2}/u.test(normalized) || /^\\[?]{2}[\\/]/u.test(normalized)) return false;
    if (!/^[A-Za-z]:[\\/]/u.test(normalized)) return false;
    if (normalized.slice(2).includes(":")) return false;
    return !normalized.split(/[\\/]/u).includes("..");
  }
  if (URL_SCHEME_PATTERN.test(rawPath)) return false;
  if (!path.posix.isAbsolute(rawPath)) return false;
  return !rawPath.split("/").includes("..");
}

/**
 * Resolve canonical (`realpath`) root directories that a Group Room is allowed to access for local
 * image previews and controlled file open/reveal operations.
 */
export async function resolveGroupRoomAllowedRoots(
  room: GroupRoom,
  dataDir: string,
): Promise<string[]> {
  const candidates = new Set<string>();
  const addCandidate = (candidate: string | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    candidates.add(path.resolve(trimmed));
  };
  addCandidate(room.defaultCwd);
  addCandidate(room.projectlessWorkspace?.workspaceRoot);
  addCandidate(room.projectlessWorkspace?.outputDirectory);
  for (const member of room.members) {
    if (member.status === "removed" || member.hostId !== undefined) continue;
    addCandidate(member.cwd);
  }
  addCandidate(groupAttachmentsRoot(dataDir));

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    try {
      const canonical = await realpath(candidate);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        resolved.push(canonical);
      }
    } catch {
      // Missing or inaccessible roots cannot contain readable files.
    }
  }
  return resolved;
}

export function isPathWithinAllowedRoots(
  realTarget: string,
  allowedRoots: readonly string[],
  options: { readonly allowEqualRoot?: boolean } = {},
): boolean {
  const allowEqualRoot = options.allowEqualRoot === true;
  for (const root of allowedRoots) {
    const rel = path.relative(root, realTarget);
    if (rel === "") {
      if (allowEqualRoot) return true;
      continue;
    }
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

function parsePngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes.toString("ascii", 12, 16) !== "IHDR") return null;
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

function parseGifDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  return {
    width: bytes.readUInt16LE(6),
    height: bytes.readUInt16LE(8),
  };
}

function parseWebpDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 16) return null;
  const chunk = bytes.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    if (bytes.length < 30) return null;
    if ((bytes[20]! & 1) !== 0) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return {
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (chunk === "VP8X") {
    if (bytes.length < 30) return null;
    return {
      width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)),
      height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)),
    };
  }
  return null;
}

function parseJpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0x00) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return null;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) return null;
      return {
        height: bytes.readUInt16BE(offset + 3),
        width: bytes.readUInt16BE(offset + 5),
      };
    }
    offset += segmentLength;
  }
  return null;
}

/**
 * Inspect raw bytes for supported raster image formats (PNG, JPEG, WebP, GIF) using magic bytes
 * and binary header dimensions. Rejects SVG, HTML, and all non-raster formats.
 */
export function inspectRasterImage(
  bytes: Buffer,
  declaredMediaType?: string,
): InspectedRasterImage {
  if (!bytes.length) invalid("Image is empty.", { reason: "INVALID_IMAGE" });
  if (bytes.length > GROUP_ATTACHMENT_RPC_MAX_BYTES) {
    invalid("Image exceeds 10 MiB.", { reason: "IMAGE_TOO_LARGE" });
  }
  let mediaType: InspectedRasterImage["mediaType"] | undefined;
  let extension: InspectedRasterImage["extension"] | undefined;
  let dimensions: { width: number; height: number } | null = null;

  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    mediaType = "image/png";
    extension = "png";
    dimensions = parsePngDimensions(bytes);
  } else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    mediaType = "image/jpeg";
    extension = "jpg";
    dimensions = parseJpegDimensions(bytes);
  } else if (
    bytes.length >= 6 &&
    (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")
  ) {
    mediaType = "image/gif";
    extension = "gif";
    dimensions = parseGifDimensions(bytes);
  } else if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    mediaType = "image/webp";
    extension = "webp";
    dimensions = parseWebpDimensions(bytes);
  }

  if (!mediaType || !extension) {
    invalid("Only PNG, JPEG, WebP and GIF images are supported.", { reason: "INVALID_IMAGE" });
  }
  if (!dimensions) {
    invalid("Image header is invalid.", { reason: "INVALID_IMAGE" });
  }
  const normalizedDeclared = normalizeDeclaredMediaType(declaredMediaType);
  if (normalizedDeclared && normalizedDeclared !== mediaType) {
    invalid("Image bytes do not match the declared type.", { reason: "IMAGE_TYPE_MISMATCH" });
  }
  const { width, height } = dimensions;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    invalid("Image dimensions are invalid.", { reason: "INVALID_IMAGE" });
  }
  if (width * height > GROUP_ATTACHMENT_IMAGE_MAX_PIXELS) {
    invalid("Image exceeds 64 million pixels.", { reason: "IMAGE_TOO_MANY_PIXELS" });
  }
  return { mediaType, extension, width, height };
}

function decodeCanonicalBase64(dataBase64: string): Buffer {
  if (dataBase64.length > GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH) {
    invalid("Attachment exceeds 10 MiB.", { reason: "ATTACHMENT_TOO_LARGE" });
  }
  if (dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(dataBase64)) {
    invalid("Attachment payload must use canonical base64.", { reason: "INVALID_BASE64" });
  }
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.toString("base64") !== dataBase64) {
    invalid("Attachment payload must use canonical base64.", { reason: "INVALID_BASE64" });
  }
  if (bytes.byteLength > GROUP_ATTACHMENT_RPC_MAX_BYTES) {
    invalid("Attachment exceeds 10 MiB.", { reason: "ATTACHMENT_TOO_LARGE" });
  }
  return bytes;
}

async function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  options: { readonly requireNoSymlink?: boolean } = {},
): Promise<Buffer> {
  if (options.requireNoSymlink) {
    const statBefore = await lstat(filePath);
    if (statBefore.isSymbolicLink()) {
      forbidden("Symlinked attachment file is not allowed.");
    }
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat();
    if (!before.isFile()) {
      invalid("Referenced path is not a regular file.");
    }
    if (before.size > maxBytes) {
      invalid("Image exceeds 10 MiB.", { reason: "IMAGE_TOO_LARGE" });
    }
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      invalid("File changed while reading.");
    }
    return buffer.subarray(0, length);
  } finally {
    await handle?.close();
  }
}

async function verifyStoredFileHash(
  filePath: string,
  expectedHash: string,
  expectedBytes: number,
): Promise<void> {
  const [realTarget, linkStat] = await Promise.all([realpath(filePath), lstat(filePath)]);
  if (realTarget !== filePath || linkStat.isSymbolicLink()) {
    throw new DelegationControlError("INTERNAL_ERROR", "Stored attachment symlink refused");
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const before = await handle.stat();
    if (!before.isFile() || before.size !== expectedBytes) {
      throw new DelegationControlError("INTERNAL_ERROR", "Existing attachment content mismatch");
    }
    const digest = createHash("sha256");
    let length = 0;
    for await (const chunk of createReadStream(filePath, { fd: handle.fd, autoClose: false })) {
      const buf = chunk as Buffer;
      length += buf.length;
      if (length > expectedBytes) {
        throw new DelegationControlError(
          "INTERNAL_ERROR",
          "Existing attachment grew while reading",
        );
      }
      digest.update(buf);
    }
    const after = await handle.stat();
    if (
      length !== expectedBytes ||
      digest.digest("hex") !== expectedHash ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs
    ) {
      throw new DelegationControlError("INTERNAL_ERROR", "Existing attachment content mismatch");
    }
  } finally {
    await handle?.close();
  }
}

async function storeRasterImage(
  dataDir: string,
  bytes: Buffer,
  inspected: InspectedRasterImage,
  requestedName?: string,
): Promise<GroupAttachment> {
  const imagesDir = await ensurePrivateDirectory(
    groupAttachmentImagesDirectory(dataDir),
    "Group image directory",
  );
  const hash = sha256Hex(bytes);
  const leaf = `${hash}.${inspected.extension}`;
  const destination = path.join(imagesDir, leaf);
  const tempPath = path.join(imagesDir, `.${leaf}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, bytes, { flag: "wx", mode: 0o600 });
    try {
      await link(tempPath, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readRegularFileBounded(destination, GROUP_ATTACHMENT_RPC_MAX_BYTES, {
        requireNoSymlink: true,
      });
      const verified = inspectRasterImage(existing);
      if (`${sha256Hex(existing)}.${verified.extension}` !== leaf) {
        throw new DelegationControlError("INTERNAL_ERROR", "Existing image attachment is invalid");
      }
    }
  } finally {
    await rm(tempPath, { force: true });
  }
  const displayName =
    requestedName !== undefined
      ? sanitizeGroupAttachmentFilename(requestedName)
      : `image.${inspected.extension}`;
  return {
    kind: "image",
    attachmentId: `${WEB_IMAGE_ATTACHMENT_PREFIX}${leaf}`,
    name: displayName,
    path: destination,
    bytes: bytes.byteLength,
    mediaType: inspected.mediaType,
    width: inspected.width,
    height: inspected.height,
  };
}

async function storeOpaqueFile(
  dataDir: string,
  bytes: Buffer,
  requestedName?: string,
): Promise<GroupAttachment> {
  const filesDir = await ensurePrivateDirectory(
    groupAttachmentFilesDirectory(dataDir),
    "Group file directory",
  );
  const hash = sha256Hex(bytes);
  const filename = sanitizeGroupAttachmentFilename(requestedName, {
    maxEncodedLength: GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
  });
  const attachmentId = buildGroupFileAttachmentId(hash, filename);
  if (attachmentId.length > GROUP_ATTACHMENT_ID_MAX_LENGTH) {
    throw new DelegationControlError(
      "INTERNAL_ERROR",
      "Group file attachment ID exceeds maximum length",
    );
  }
  const pendingDir = path.join(filesDir, randomUUID());
  await mkdir(pendingDir, { mode: 0o700 });
  const tempPath = path.join(pendingDir, "pending");
  try {
    await writeFile(tempPath, bytes, { flag: "wx", mode: 0o600 });
    const folder = path.join(filesDir, hash);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if ((await lstat(folder)).isSymbolicLink() || (await realpath(folder)) !== folder) {
      throw new DelegationControlError("INTERNAL_ERROR", "Group file directory symlink refused");
    }
    const destination = path.join(folder, filename);
    try {
      await link(tempPath, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await verifyStoredFileHash(destination, hash, bytes.byteLength);
    }
    return {
      kind: "file",
      attachmentId,
      name: filename,
      path: destination,
      bytes: bytes.byteLength,
    };
  } finally {
    await rm(pendingDir, { recursive: true, force: true });
  }
}

export interface UploadGroupAttachmentInput {
  readonly dataDir: string;
  readonly name?: string | undefined;
  readonly mediaType?: string | undefined;
  readonly dataBase64: string;
}

/**
 * Validate and persist a group attachment into the shared `<dataDir>/web/attachments` layout so
 * Web HTTP endpoints and Host RPCs interoperate seamlessly.
 */
export async function uploadGroupAttachment(
  input: UploadGroupAttachmentInput,
): Promise<GroupAttachment> {
  const bytes = decodeCanonicalBase64(input.dataBase64);
  const declaredMediaType = normalizeDeclaredMediaType(input.mediaType);

  // Declared supported raster image MIME: strictly require valid raster header + MIME match.
  if (declaredMediaType !== undefined && SUPPORTED_RASTER_MEDIA_TYPES.has(declaredMediaType)) {
    const inspected = inspectRasterImage(bytes, declaredMediaType);
    return storeRasterImage(input.dataDir, bytes, inspected, input.name);
  }

  // Omitted MIME with raster image extension: promote valid raster images, safely downgrade forged
  // extensions (e.g. text/HTML renamed to .png) to opaque `web-file:` attachments.
  if (declaredMediaType === undefined && input.name && RASTER_EXTENSION_PATTERN.test(input.name)) {
    let inspected: InspectedRasterImage | undefined;
    try {
      inspected = inspectRasterImage(bytes);
    } catch (error) {
      if (
        error instanceof DelegationControlError &&
        (error.details?.reason === "IMAGE_TOO_LARGE" ||
          error.details?.reason === "IMAGE_TOO_MANY_PIXELS")
      ) {
        throw error;
      }
    }
    if (inspected !== undefined) {
      return storeRasterImage(input.dataDir, bytes, inspected, input.name);
    }
  }

  // Ordinary files and non-raster image types (including SVG) are stored strictly as opaque files,
  // never as inline `web-image:` attachments.
  return storeOpaqueFile(input.dataDir, bytes, input.name);
}

export interface ReadGroupAttachmentImageInput {
  readonly room: GroupRoom;
  readonly dataDir: string;
  readonly attachmentId?: string | undefined;
  readonly path?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * Read a raster image for a Group Room either by validated `web-image:` attachment ID or by a
 * room-scoped local file path (resolved via `realpath` against the room's allowed roots).
 */
export async function readGroupAttachmentImage(
  input: ReadGroupAttachmentImageInput,
): Promise<GroupsReadAttachmentImageResult> {
  const { room, dataDir } = input;
  if (input.attachmentId !== undefined) {
    if (!input.attachmentId.startsWith(WEB_IMAGE_ATTACHMENT_PREFIX)) {
      invalid("Invalid image attachment reference.", { reason: "INVALID_IMAGE" });
    }
    const leaf = input.attachmentId.slice(WEB_IMAGE_ATTACHMENT_PREFIX.length);
    if (!WEB_IMAGE_LEAF_PATTERN.test(leaf)) {
      invalid("Invalid image attachment reference.", { reason: "INVALID_IMAGE" });
    }
    const imagesDirPath = groupAttachmentImagesDirectory(dataDir);
    let canonicalDir: string;
    try {
      if ((await lstat(imagesDirPath)).isSymbolicLink()) {
        forbidden("Group image directory must not be a symlink.");
      }
      canonicalDir = await realpath(imagesDirPath);
    } catch (error) {
      if (error instanceof DelegationControlError) throw error;
      invalid("The saved image attachment is unavailable.");
    }
    const filePath = path.join(canonicalDir, leaf);
    let bytes: Buffer;
    try {
      const resolvedFile = await realpath(filePath);
      if (resolvedFile !== filePath) {
        forbidden("Symlinked image attachment is not allowed.");
      }
      bytes = await readRegularFileBounded(filePath, GROUP_ATTACHMENT_RPC_MAX_BYTES, {
        requireNoSymlink: true,
      });
    } catch (error) {
      if (error instanceof DelegationControlError) throw error;
      invalid("The saved image attachment is unavailable.");
    }
    const inspected = inspectRasterImage(bytes);
    if (`${sha256Hex(bytes)}.${inspected.extension}` !== leaf) {
      invalid("The saved image attachment failed integrity verification.");
    }
    return {
      mediaType: inspected.mediaType,
      dataBase64: bytes.toString("base64"),
      bytes: bytes.byteLength,
      width: inspected.width,
      height: inspected.height,
    };
  }

  const rawPath = input.path;
  const platform = input.platform ?? process.platform;
  if (!rawPath || !isSafeAbsoluteLocalPath(rawPath, platform)) {
    invalid("An absolute local image path is required.");
  }
  const normalizedPath = normalizeLocalFilePath(rawPath, platform);
  if (!RASTER_EXTENSION_PATTERN.test(normalizedPath)) {
    invalid("Only PNG, JPEG, WebP and GIF local image files are supported.");
  }

  let realTarget: string;
  try {
    realTarget = await realpath(normalizedPath);
  } catch {
    invalid("The referenced local image is unavailable.");
  }

  const allowedRoots = await resolveGroupRoomAllowedRoots(room, dataDir);
  if (!isPathWithinAllowedRoots(realTarget, allowedRoots, { allowEqualRoot: false })) {
    forbidden("Image path is outside the allowed Group Room directories.");
  }

  if (!RASTER_EXTENSION_PATTERN.test(realTarget)) {
    invalid("Only PNG, JPEG, WebP and GIF local image files are supported.");
  }

  let bytes: Buffer;
  try {
    bytes = await readRegularFileBounded(realTarget, GROUP_ATTACHMENT_RPC_MAX_BYTES, {
      requireNoSymlink: true,
    });
  } catch (error) {
    if (error instanceof DelegationControlError) throw error;
    invalid("The referenced local image is unavailable.");
  }
  const inspected = inspectRasterImage(bytes);
  return {
    mediaType: inspected.mediaType,
    dataBase64: bytes.toString("base64"),
    bytes: bytes.byteLength,
    width: inspected.width,
    height: inspected.height,
  };
}
