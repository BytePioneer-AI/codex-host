import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  GROUP_WORKSPACE_FILES_MAX_ENTRIES,
  GROUP_WORKSPACE_IMAGE_MAX_BYTES,
  GROUP_WORKSPACE_TEXT_MAX_BYTES,
  type GroupRoom,
  type GroupWorkspaceFileEntry,
  type GroupsListWorkspaceFilesResult,
  type GroupsReadWorkspaceFileResult,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import {
  inspectRasterImage,
  isPathWithinAllowedRoots,
  isSafeAbsoluteLocalPath,
  normalizeLocalFilePath,
  resolveGroupRoomAllowedRoots,
} from "./group-attachments.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const IMAGE_HEAD_BYTES = 16;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface GroupWorkspaceFileAccess {
  readonly room: GroupRoom;
}

function invalid(message: string): never {
  throw new DelegationControlError("INVALID_ARGUMENT", message);
}

/** Workspace files live on the room's own Host; never fall through to another Host. */
function assertLocalRoom(room: GroupRoom): void {
  if (room.remote !== undefined) {
    throw new DelegationControlError(
      "UNSUPPORTED",
      "File preview is unavailable for remote rooms.",
    );
  }
}

/** Workspace-relative paths only: no control characters, absolute prefix, drive letter or `..`. */
export function isSafeWorkspaceRelativePath(relativePath: string): boolean {
  if (relativePath === "") return true;
  if (CONTROL_CHAR_PATTERN.test(relativePath)) return false;
  if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) return false;
  return !relativePath
    .split(/[\\/]/u)
    .some((segment) => segment === ".." || /^[A-Za-z]:$/u.test(segment));
}

export function groupWorkspaceTextMimeType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".md" || extension === ".markdown") return "text/markdown";
  if (extension === ".json") return "application/json";
  return "text/plain";
}

function looksLikeRasterImage(head: Buffer): boolean {
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE)) return true;
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (
    head.length >= 6 &&
    (head.toString("ascii", 0, 6) === "GIF87a" || head.toString("ascii", 0, 6) === "GIF89a")
  ) {
    return true;
  }
  return (
    head.length >= 12 &&
    head.toString("ascii", 0, 4) === "RIFF" &&
    head.toString("ascii", 8, 12) === "WEBP"
  );
}

async function workspaceRoot(room: GroupRoom): Promise<string> {
  if (!room.defaultCwd.trim()) invalid("Group Chat workspace directory is not configured.");
  try {
    return await realpath(path.resolve(room.defaultCwd));
  } catch {
    return invalid("Group Chat workspace directory does not exist.");
  }
}

/** Canonical directory for a workspace-relative path; symlinked entries must stay inside the root. */
async function resolveWorkspaceDirectory(root: string, relativePath: string): Promise<string> {
  let realTarget: string;
  try {
    realTarget = relativePath === "" ? root : await realpath(path.resolve(root, relativePath));
  } catch {
    return invalid("Workspace directory does not exist.");
  }
  if (!isPathWithinAllowedRoots(realTarget, [root], { allowEqualRoot: true })) {
    throw new DelegationControlError("FORBIDDEN", "Path is outside the Group Chat workspace.");
  }
  return realTarget;
}

/** List one directory below the room's `defaultCwd`, sorted by name and capped for the drawer. */
export async function listGroupWorkspaceFiles(
  input: GroupWorkspaceFileAccess & { readonly path?: string | undefined },
): Promise<GroupsListWorkspaceFilesResult> {
  const { room } = input;
  assertLocalRoom(room);
  const relativePath = input.path ?? "";
  if (!isSafeWorkspaceRelativePath(relativePath)) {
    invalid("A directory path relative to the Group Chat workspace is required.");
  }
  const root = await workspaceRoot(room);
  const directory = await resolveWorkspaceDirectory(root, relativePath);
  const directoryInfo = await stat(directory).catch(() => null);
  if (!directoryInfo?.isDirectory()) invalid("Workspace path is not a directory.");
  let dirents;
  try {
    dirents = await readdir(directory, { withFileTypes: true });
  } catch {
    return invalid("Workspace directory cannot be listed.");
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entries = await Promise.all(
    dirents
      .slice(0, GROUP_WORKSPACE_FILES_MAX_ENTRIES)
      .map(async (dirent): Promise<GroupWorkspaceFileEntry> => {
        const entryPath = path.join(directory, dirent.name);
        const target = dirent.isSymbolicLink() ? await stat(entryPath).catch(() => null) : dirent;
        if (target?.isDirectory()) return { name: dirent.name, type: "directory" };
        if (!target?.isFile()) return { name: dirent.name, type: "other" };
        const size = await stat(entryPath).then(
          (info) => info.size,
          () => undefined,
        );
        return size === undefined
          ? { name: dirent.name, type: "other" }
          : { name: dirent.name, type: "file", size };
      }),
  );
  return { roomId: room.roomId, path: relativePath, entries };
}

async function readUpTo(handle: Awaited<ReturnType<typeof open>>, maxBytes: number) {
  const buffer = Buffer.alloc(maxBytes);
  let total = 0;
  while (total < maxBytes) {
    const { bytesRead } = await handle.read(buffer, total, maxBytes - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

/**
 * Read one regular file inside the room's allowed directories for in-app preview. Text is capped
 * and decoded as UTF-8; PNG / JPEG / GIF / WebP are returned as base64; everything else is
 * reported as `binary` or `too-large` without content.
 */
export async function readGroupWorkspaceFile(
  input: GroupWorkspaceFileAccess & {
    readonly dataDir: string;
    readonly path: string;
  },
): Promise<GroupsReadWorkspaceFileResult> {
  const { room } = input;
  assertLocalRoom(room);
  const rawPath = input.path;
  const isAbsolute = path.posix.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath);
  let absolutePath: string;
  if (isAbsolute) {
    if (!isSafeAbsoluteLocalPath(rawPath)) {
      invalid("A valid absolute local file path is required.");
    }
    absolutePath = normalizeLocalFilePath(rawPath);
  } else {
    if (!isSafeWorkspaceRelativePath(rawPath)) {
      invalid("A file path relative to the Group Chat workspace is required.");
    }
    absolutePath = path.join(await workspaceRoot(room), rawPath);
  }
  let realTarget: string;
  try {
    realTarget = await realpath(absolutePath);
  } catch {
    return invalid("Target local file does not exist.");
  }
  const allowedRoots = await resolveGroupRoomAllowedRoots(room, input.dataDir);
  if (!isPathWithinAllowedRoots(realTarget, allowedRoots)) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "Path is outside the allowed Group Room directories.",
    );
  }
  const info = await stat(realTarget).catch(() => null);
  if (!info?.isFile()) invalid("Only regular files can be previewed.");
  const identity = { roomId: room.roomId, absolutePath: realTarget };
  const tooLarge = (): GroupsReadWorkspaceFileResult => ({
    ...identity,
    kind: "too-large",
    size: info.size,
  });
  if (info.size > GROUP_WORKSPACE_IMAGE_MAX_BYTES) return tooLarge();

  let handle;
  try {
    handle = await open(realTarget, "r");
  } catch {
    return invalid("Target local file cannot be read.");
  }
  try {
    const head = await readUpTo(handle, IMAGE_HEAD_BYTES);
    const image = looksLikeRasterImage(head);
    const limit = image ? GROUP_WORKSPACE_IMAGE_MAX_BYTES : GROUP_WORKSPACE_TEXT_MAX_BYTES;
    if (!image && info.size > limit) return tooLarge();
    const bytes = await readUpTo(handle, limit + 1);
    if (bytes.length > limit) return tooLarge();
    if (image) {
      try {
        const inspected = inspectRasterImage(bytes);
        return {
          ...identity,
          kind: "image",
          size: bytes.length,
          mimeType: inspected.mediaType,
          dataBase64: bytes.toString("base64"),
        };
      } catch {
        return { ...identity, kind: "binary", size: bytes.length };
      }
    }
    if (bytes.includes(0)) return { ...identity, kind: "binary", size: bytes.length };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ...identity, kind: "binary", size: bytes.length };
    }
    return {
      ...identity,
      kind: "text",
      size: bytes.length,
      mimeType: groupWorkspaceTextMimeType(realTarget),
      text,
    };
  } finally {
    await handle.close();
  }
}
