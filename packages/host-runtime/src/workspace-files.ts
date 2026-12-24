/** Confined read-only workspace filesystem operations (`list` / `stat` / `read`) for Host RPCs. */
import { constants, type BigIntStats, type Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  WORKSPACE_FILES_CONTRACT_VERSION,
  WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES,
  WORKSPACE_FILES_MAX_IMAGE_BYTES,
  WORKSPACE_FILES_MAX_IMAGE_PIXELS,
  WORKSPACE_FILES_MAX_TEXT_BYTES,
  WORKSPACE_FILES_MAX_TEXT_LINES,
  type WorkspaceFilesDirectoryEntry,
  type WorkspaceFilesEntryType,
  type WorkspaceFilesListResult,
  type WorkspaceFilesReadMode,
  type WorkspaceFilesReadResult,
  type WorkspaceFilesStatResult,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { inspectRasterImage } from "./group-attachments.js";
import {
  DEFAULT_WORKSPACE_FILES_FS_OPS,
  assertTargetStillConfined,
  isErrnoCode,
  isPathWithinRoot,
  mapWorkspaceFsErrno,
  mtimeMsOf,
  normalizeWorkspaceRelativePath,
  pinWorkspaceRoot,
  resolveConfinedTarget,
  sameFileIdentity,
  statKind,
  versionOf,
  workspaceFileError,
  type NormalizedRelativePath,
  type PinnedWorkspaceRoot,
  type ResolvedConfinedTarget,
  type WorkspaceFilesFsOps,
} from "./workspace-files-path.js";

export {
  isPathWithinRoot,
  normalizeWorkspaceRelativePath,
  type NormalizedRelativePath,
  type WorkspaceFilesFsOps,
};

const RASTER_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SVG_EXTENSIONS = new Set([".svg", ".svgz"]);
const HTML_EXTENSIONS = new Set([".html", ".htm", ".xhtml", ".mhtml", ".mht"]);
const PROBE_BYTES = 4_096;
const READ_CHUNK_BYTES = 64 * 1024;
const OPEN_READONLY_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface ListWorkspaceDirectoryInput {
  readonly workspaceRoot: string;
  readonly path?: string | undefined;
  readonly limit?: number | undefined;
  readonly fsOps?: WorkspaceFilesFsOps | undefined;
}

/**
 * List direct children of a confined directory inside `workspaceRoot`.
 * Symlinks pointing outside `workspaceRoot` are reported as `type: "other"` without following them
 * or leaking target type or file size.
 */
export async function listWorkspaceDirectory(
  input: ListWorkspaceDirectoryInput,
): Promise<WorkspaceFilesListResult> {
  const fsOps = input.fsOps ?? DEFAULT_WORKSPACE_FILES_FS_OPS;
  const pinned = await pinWorkspaceRoot(input.workspaceRoot, fsOps);
  const normalized = normalizeWorkspaceRelativePath(input.path, pinned.platform, {
    allowRoot: true,
  });
  const target = await resolveConfinedTarget(pinned, normalized, true, fsOps);

  const kind = statKind(target.finalStat);
  if (kind !== "directory") {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "NOT_DIRECTORY",
      `"${target.relativePath}" is a ${kind}.`,
      { path: target.relativePath, kind },
    );
  }

  if (fsOps.beforeOpen) await fsOps.beforeOpen(target.realTarget);

  let preStat: BigIntStats;
  try {
    preStat = await fsOps.lstat(target.realTarget, { bigint: true });
  } catch {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Directory changed before listing.", {
      path: target.relativePath,
    });
  }
  if (
    preStat.isSymbolicLink() ||
    !preStat.isDirectory() ||
    !sameFileIdentity(preStat, target.finalStat)
  ) {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Directory changed before listing.", {
      path: target.relativePath,
    });
  }
  await assertTargetStillConfined(pinned, target, true, fsOps);

  let dirents: Dirent<string>[];
  try {
    dirents = await fsOps.readdir(target.realTarget, { withFileTypes: true, encoding: "utf8" });
  } catch (error) {
    mapWorkspaceFsErrno(error, target.relativePath);
  }

  const effectiveLimit = Math.min(
    input.limit ?? WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES,
    WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES,
  );
  const sorted = [...dirents].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const truncated = sorted.length > effectiveLimit;
  const bounded = sorted.slice(0, effectiveLimit);
  const entries: WorkspaceFilesDirectoryEntry[] = [];

  for (const dirent of bounded) {
    if (!dirent.name || dirent.name === "." || dirent.name === "..") continue;
    const childRelPath = target.relativePath
      ? `${target.relativePath}/${dirent.name}`
      : dirent.name;
    const childFullPath = pinned.pathOps.join(target.realTarget, dirent.name);
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: childRelPath, type: "directory" });
    } else if (dirent.isFile()) {
      const info = await fsOps.lstat(childFullPath).catch(() => undefined);
      entries.push({
        name: dirent.name,
        path: childRelPath,
        type: "file",
        ...(info?.isFile() ? { size: info.size } : {}),
      });
    } else if (dirent.isSymbolicLink()) {
      const linkTarget = await fsOps.realpath(childFullPath).catch(() => null);
      // Enforce the same workspace-root boundary on child symlinks so outside targets never leak type or size.
      if (
        linkTarget !== null &&
        isPathWithinRoot(linkTarget, pinned.realRoot, pinned.platform, true)
      ) {
        const info = await fsOps.lstat(linkTarget).catch(() => undefined);
        if (info?.isDirectory()) {
          entries.push({ name: dirent.name, path: childRelPath, type: "directory" });
        } else if (info?.isFile()) {
          entries.push({ name: dirent.name, path: childRelPath, type: "file", size: info.size });
        } else {
          entries.push({ name: dirent.name, path: childRelPath, type: "other" });
        }
      } else {
        entries.push({ name: dirent.name, path: childRelPath, type: "other" });
      }
    } else {
      entries.push({ name: dirent.name, path: childRelPath, type: "other" });
    }
  }

  let postStat: BigIntStats;
  try {
    postStat = await fsOps.lstat(target.realTarget, { bigint: true });
  } catch {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Directory changed while listing.", {
      path: target.relativePath,
    });
  }
  if (!sameFileIdentity(postStat, preStat)) {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Directory changed while listing.", {
      path: target.relativePath,
    });
  }
  await assertTargetStillConfined(pinned, target, true, fsOps);

  return {
    contractVersion: WORKSPACE_FILES_CONTRACT_VERSION,
    path: target.relativePath,
    entries,
    truncated,
  };
}

export interface StatWorkspaceEntryInput {
  readonly workspaceRoot: string;
  readonly path?: string | undefined;
  readonly fsOps?: WorkspaceFilesFsOps | undefined;
}

/** Stat a confined entry inside `workspaceRoot`, returning only workspace-relative metadata. */
export async function statWorkspaceEntry(
  input: StatWorkspaceEntryInput,
): Promise<WorkspaceFilesStatResult> {
  const fsOps = input.fsOps ?? DEFAULT_WORKSPACE_FILES_FS_OPS;
  const pinned = await pinWorkspaceRoot(input.workspaceRoot, fsOps);
  const normalized = normalizeWorkspaceRelativePath(input.path, pinned.platform, {
    allowRoot: true,
  });
  const target = await resolveConfinedTarget(pinned, normalized, true, fsOps);
  await assertTargetStillConfined(pinned, target, true, fsOps);

  const kind = statKind(target.finalStat);
  const type: WorkspaceFilesEntryType =
    kind === "file" ? "file" : kind === "directory" ? "directory" : "other";
  const name =
    normalized.segments.at(-1) ?? (pinned.pathOps.basename(pinned.realRoot) || pinned.realRoot);

  return {
    contractVersion: WORKSPACE_FILES_CONTRACT_VERSION,
    path: target.relativePath,
    name,
    type,
    version: versionOf(target.finalStat),
    ...(type === "file" ? { size: Number(target.finalStat.size) } : {}),
    mtimeMs: mtimeMsOf(target.finalStat),
  };
}

function extensionLower(relativePath: string): string {
  const dot = relativePath.lastIndexOf(".");
  const slash = relativePath.lastIndexOf("/");
  if (dot <= slash || dot === -1) return "";
  return relativePath.slice(dot).toLowerCase();
}

function unsafeInlineFormatByExtension(ext: string): "svg" | "html" | undefined {
  if (SVG_EXTENSIONS.has(ext)) return "svg";
  if (HTML_EXTENSIONS.has(ext)) return "html";
  return undefined;
}

function hasRasterMagicBytes(probe: Buffer): boolean {
  if (
    probe.length >= 8 &&
    probe.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return true;
  }
  if (probe.length >= 3 && probe[0] === 0xff && probe[1] === 0xd8 && probe[2] === 0xff) {
    return true;
  }
  if (
    probe.length >= 6 &&
    (probe.toString("ascii", 0, 6) === "GIF87a" || probe.toString("ascii", 0, 6) === "GIF89a")
  ) {
    return true;
  }
  return (
    probe.length >= 12 &&
    probe.toString("ascii", 0, 4) === "RIFF" &&
    probe.toString("ascii", 8, 12) === "WEBP"
  );
}

function sniffUnsafeInlineContent(probe: Buffer): "svg" | "html" | undefined {
  if (probe.length === 0 || probe.includes(0)) return undefined;
  let text = new TextDecoder("utf-8", { fatal: false }).decode(probe);
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  for (let step = 0; step < 16; step++) {
    text = text.trimStart();
    if (text.startsWith("<?")) {
      const end = text.indexOf("?>");
      if (end === -1) return undefined;
      text = text.slice(end + 2);
      continue;
    }
    if (text.startsWith("<!--")) {
      const end = text.indexOf("-->");
      if (end === -1) return undefined;
      text = text.slice(end + 3);
      continue;
    }
    break;
  }
  if (/^(?:<!doctype\s+svg(?=[\s>]|$)|<svg(?=[\s/>]|$))/iu.test(text)) return "svg";
  if (/^(?:<!doctype\s+html(?=[\s>]|$)|<html(?=[\s/>]|$))/iu.test(text)) return "html";
  return undefined;
}

function isBinaryProbe(probe: Buffer): boolean {
  if (probe.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(probe, { stream: true });
    return false;
  } catch {
    return true;
  }
}

async function readHandlePrefix(handle: FileHandle, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buf, total, length - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buf : buf.subarray(0, total);
}

async function readHandleBounded(
  handle: FileHandle,
  startPosition: number,
  prefix: Buffer,
  maxBytes: number,
): Promise<{ readonly bytes: Buffer; readonly overflowed: boolean }> {
  const chunks: Buffer[] = prefix.length > 0 ? [prefix] : [];
  let total = prefix.length;
  let position = startPosition;
  const targetLimit = maxBytes + 1;
  if (total > maxBytes) {
    return { bytes: Buffer.alloc(0), overflowed: true };
  }
  while (total < targetLimit) {
    const want = Math.min(READ_CHUNK_BYTES, targetLimit - total);
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(buf, 0, want, position);
    if (bytesRead === 0) {
      return { bytes: Buffer.concat(chunks, total), overflowed: false };
    }
    position += bytesRead;
    total += bytesRead;
    if (total > maxBytes) {
      return { bytes: Buffer.alloc(0), overflowed: true };
    }
    chunks.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
  }
  return { bytes: Buffer.concat(chunks, total), overflowed: false };
}

function sliceTextLines(
  fullText: string,
  offset: number,
  limit: number,
): { readonly text: string; readonly lines: number; readonly eof: boolean } {
  if (fullText.length === 0) {
    return { text: "", lines: 0, eof: true };
  }
  const allLines = fullText.split("\n");
  if (fullText.endsWith("\n")) allLines.pop();
  const startIndex = offset - 1;
  const slice = allLines.slice(startIndex, startIndex + limit);
  const eof = startIndex + slice.length >= allLines.length;
  return {
    text: slice.join("\n"),
    lines: slice.length,
    eof,
  };
}

async function verifyPostReadIntegrity(
  handle: FileHandle,
  openedStat: BigIntStats,
  bytesRead: number,
  pinned: PinnedWorkspaceRoot,
  target: ResolvedConfinedTarget,
  fsOps: WorkspaceFilesFsOps,
): Promise<void> {
  const afterStat = await handle.stat({ bigint: true });
  if (
    !afterStat.isFile() ||
    !sameFileIdentity(afterStat, openedStat) ||
    afterStat.size !== openedStat.size ||
    afterStat.size !== BigInt(bytesRead) ||
    versionOf(afterStat) !== versionOf(openedStat)
  ) {
    workspaceFileError(
      "CONFLICT",
      "CONCURRENT_CHANGE",
      `"${target.relativePath}" changed while reading.`,
      { path: target.relativePath },
    );
  }
  await assertTargetStillConfined(pinned, target, false, fsOps);
}

export interface ReadWorkspaceFileInput {
  readonly workspaceRoot: string;
  readonly path: string;
  readonly mode?: WorkspaceFilesReadMode | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly fsOps?: WorkspaceFilesFsOps | undefined;
}

/**
 * Read a confined regular file inside `workspaceRoot` with strict TOCTOU handle pinning, separate
 * text (2 MiB) and raster image (10 MiB / 64M pixels) caps, and safe metadata-only degradation for
 * oversized, binary, and inline SVG/HTML files.
 */
export async function readWorkspaceFile(
  input: ReadWorkspaceFileInput,
): Promise<WorkspaceFilesReadResult> {
  const fsOps = input.fsOps ?? DEFAULT_WORKSPACE_FILES_FS_OPS;
  const mode: WorkspaceFilesReadMode = input.mode ?? "auto";
  const offset = input.offset ?? 1;
  const limit = input.limit ?? WORKSPACE_FILES_MAX_TEXT_LINES;
  const pinned = await pinWorkspaceRoot(input.workspaceRoot, fsOps);
  const normalized = normalizeWorkspaceRelativePath(input.path, pinned.platform, {
    allowRoot: false,
  });
  const target = await resolveConfinedTarget(pinned, normalized, false, fsOps);

  const resolvedKind = statKind(target.finalStat);
  if (resolvedKind !== "file") {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "NOT_REGULAR_FILE",
      `"${target.relativePath}" is a ${resolvedKind}.`,
      { path: target.relativePath, kind: resolvedKind },
    );
  }

  if (fsOps.beforeOpen) await fsOps.beforeOpen(target.realTarget);

  let preStat: BigIntStats;
  try {
    preStat = await fsOps.lstat(target.realTarget, { bigint: true });
  } catch (error) {
    mapWorkspaceFsErrno(error, target.relativePath);
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    const kind = statKind(preStat);
    workspaceFileError(
      "INVALID_ARGUMENT",
      "NOT_REGULAR_FILE",
      `"${target.relativePath}" is a ${kind}.`,
      { path: target.relativePath, kind },
    );
  }
  if (!sameFileIdentity(preStat, target.finalStat)) {
    workspaceFileError(
      "CONFLICT",
      "CONCURRENT_CHANGE",
      `"${target.relativePath}" changed before opening.`,
      { path: target.relativePath },
    );
  }

  let handle: FileHandle | undefined;
  try {
    try {
      handle = await fsOps.open(target.realTarget, OPEN_READONLY_FLAGS);
    } catch (error) {
      if (isErrnoCode(error, "ELOOP")) {
        workspaceFileError(
          "INVALID_ARGUMENT",
          "NOT_REGULAR_FILE",
          `"${target.relativePath}" is a symlink.`,
          { path: target.relativePath, kind: "symlink" },
        );
      }
      mapWorkspaceFsErrno(error, target.relativePath);
    }

    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile() || !sameFileIdentity(openedStat, preStat)) {
      workspaceFileError(
        "CONFLICT",
        "CONCURRENT_CHANGE",
        `"${target.relativePath}" changed while opening.`,
        { path: target.relativePath },
      );
    }
    await assertTargetStillConfined(pinned, target, false, fsOps);

    const size = Number(openedStat.size);
    const base = {
      contractVersion: WORKSPACE_FILES_CONTRACT_VERSION,
      path: target.relativePath,
      size,
      version: versionOf(openedStat),
      mtimeMs: mtimeMsOf(openedStat),
    } as const;

    const requestedExt = extensionLower(target.relativePath.replace(/[. ]+$/u, ""));
    const resolvedName = pinned.pathOps.basename(target.realTarget).replace(/[. ]+$/u, "");
    const resolvedExt = extensionLower(resolvedName);
    const unsafeExt =
      unsafeInlineFormatByExtension(requestedExt) ?? unsafeInlineFormatByExtension(resolvedExt);
    if (unsafeExt !== undefined) {
      return {
        ...base,
        kind: "unsupported",
        reason: "unsafe-inline-format",
        format: unsafeExt,
        fallbackAction: "open-external",
      };
    }

    const probe = await readHandlePrefix(handle, PROBE_BYTES).catch((error) =>
      mapWorkspaceFsErrno(error, target.relativePath),
    );
    const probeReachedEof = probe.length < PROBE_BYTES;

    if (hasRasterMagicBytes(probe)) {
      if (mode === "text") {
        return {
          ...base,
          kind: "binary",
          reason: "binary-content",
          fallbackAction: "open-external",
        };
      }
      if (size > WORKSPACE_FILES_MAX_IMAGE_BYTES) {
        return {
          ...base,
          kind: "too-large",
          reason: "image-too-large",
          limitBytes: WORKSPACE_FILES_MAX_IMAGE_BYTES,
          fallbackAction: "open-external",
        };
      }
      const imageRead = probeReachedEof
        ? { bytes: probe, overflowed: false }
        : await readHandleBounded(
            handle,
            probe.length,
            probe,
            WORKSPACE_FILES_MAX_IMAGE_BYTES,
          ).catch((error) => mapWorkspaceFsErrno(error, target.relativePath));
      if (imageRead.overflowed) {
        await assertTargetStillConfined(pinned, target, false, fsOps);
        workspaceFileError(
          "CONFLICT",
          "CONCURRENT_CHANGE",
          `"${target.relativePath}" changed while reading.`,
          { path: target.relativePath },
        );
      }
      await verifyPostReadIntegrity(
        handle,
        openedStat,
        imageRead.bytes.length,
        pinned,
        target,
        fsOps,
      );
      try {
        const inspected = inspectRasterImage(imageRead.bytes);
        return {
          ...base,
          kind: "image",
          mediaType: inspected.mediaType,
          dataBase64: imageRead.bytes.toString("base64"),
          width: inspected.width,
          height: inspected.height,
        };
      } catch (error) {
        if (error instanceof DelegationControlError) {
          const reason = error.details?.reason;
          if (reason === "IMAGE_TOO_MANY_PIXELS") {
            return {
              ...base,
              kind: "too-large",
              reason: "image-too-many-pixels",
              limitPixels: WORKSPACE_FILES_MAX_IMAGE_PIXELS,
              fallbackAction: "open-external",
            };
          }
          if (reason === "IMAGE_TOO_LARGE") {
            return {
              ...base,
              kind: "too-large",
              reason: "image-too-large",
              limitBytes: WORKSPACE_FILES_MAX_IMAGE_BYTES,
              fallbackAction: "open-external",
            };
          }
        }
        return {
          ...base,
          kind: "binary",
          reason: "invalid-image",
          fallbackAction: "open-external",
        };
      }
    }

    const isRasterExt = RASTER_EXTENSIONS.has(requestedExt) || RASTER_EXTENSIONS.has(resolvedExt);
    const shouldSniffInline =
      requestedExt === "" ||
      requestedExt === ".xml" ||
      resolvedExt === "" ||
      resolvedExt === ".xml" ||
      isRasterExt;
    if (shouldSniffInline) {
      const sniffed = sniffUnsafeInlineContent(probe);
      if (sniffed !== undefined) {
        return {
          ...base,
          kind: "unsupported",
          reason: "unsafe-inline-format",
          format: sniffed,
          fallbackAction: "open-external",
        };
      }
    }

    if (mode === "image") {
      return {
        ...base,
        kind: "unsupported",
        reason: "not-raster-image",
        fallbackAction: "open-external",
      };
    }

    if (isRasterExt) {
      return {
        ...base,
        kind: "binary",
        reason: "invalid-image",
        fallbackAction: "open-external",
      };
    }

    if (size > WORKSPACE_FILES_MAX_TEXT_BYTES) {
      if (isBinaryProbe(probe)) {
        return {
          ...base,
          kind: "binary",
          reason: "binary-content",
          fallbackAction: "open-external",
        };
      }
      return {
        ...base,
        kind: "too-large",
        reason: "text-too-large",
        limitBytes: WORKSPACE_FILES_MAX_TEXT_BYTES,
        fallbackAction: "open-external",
      };
    }

    const textRead = probeReachedEof
      ? { bytes: probe, overflowed: false }
      : await readHandleBounded(handle, probe.length, probe, WORKSPACE_FILES_MAX_TEXT_BYTES).catch(
          (error) => mapWorkspaceFsErrno(error, target.relativePath),
        );
    if (textRead.overflowed) {
      await assertTargetStillConfined(pinned, target, false, fsOps);
      workspaceFileError(
        "CONFLICT",
        "CONCURRENT_CHANGE",
        `"${target.relativePath}" changed while reading.`,
        { path: target.relativePath },
      );
    }
    await verifyPostReadIntegrity(handle, openedStat, textRead.bytes.length, pinned, target, fsOps);

    if (textRead.bytes.includes(0)) {
      return {
        ...base,
        kind: "binary",
        reason: "binary-content",
        fallbackAction: "open-external",
      };
    }
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(textRead.bytes);
    } catch {
      return {
        ...base,
        kind: "binary",
        reason: "binary-content",
        fallbackAction: "open-external",
      };
    }
    const sliced = sliceTextLines(decoded, offset, limit);
    return {
      ...base,
      kind: "text",
      offset,
      text: sliced.text,
      lines: sliced.lines,
      eof: sliced.eof,
    };
  } finally {
    await handle?.close();
  }
}
