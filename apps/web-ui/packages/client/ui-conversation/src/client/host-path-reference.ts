/**
 * Composer references to Host files and folders picked outside the `@` menu
 * (drag and drop). A chip shows the name; its ref is the absolute Host path,
 * with a trailing `/` for a folder, and the agent receives the folder's name
 * and absolute path.
 */
import { formatFileMention } from "@deepseek-ai/dsh-file-reference/grammar";
import { relativizeToCwd } from "@deepseek-ai/dsh-util-workspace-path";
import type { ReferenceInsert } from "./contract/draft-editor.ts";

/**
 * Drop trailing separators but keep a root. A backslash is a separator only in
 * a Windows path; on macOS and Linux it can end a real file name.
 */
function trimSeparators(path: string): string {
  const trimmed = path.replace(isWindowsPath(path) ? /[/\\]+$/u : /\/+$/u, "");
  return trimmed === "" || /^[A-Za-z]:$/u.test(trimmed) ? path : trimmed;
}

function isWindowsPath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(path);
}

/** Last path segment, splitting on `\` only in a Windows path. */
function nameOf(path: string): string {
  const trimmed = trimSeparators(path);
  return trimmed.split(isWindowsPath(trimmed) ? /[/\\]/u : "/").pop() || trimmed;
}

/** Input-trigger source name owning these chips; its codec is {@link serializeHostPathReference}. */
export const HOST_PATH_REFERENCE_SOURCE = "reference";

/**
 * Chip insertion for one Host path.
 * @param path - absolute Host path.
 * @param kind - whether the path names a folder.
 * @param cwd - session workspace; shortens the copy/draft text only.
 * @returns the insertion, or undefined for a path the composer grammar cannot carry.
 */
export function hostPathReferenceInsert(
  path: string,
  kind: "file" | "folder",
  cwd: string | undefined,
): ReferenceInsert | undefined {
  const absolute = trimSeparators(path);
  const folder = kind === "folder";
  const relative = relativizeToCwd(absolute, cwd);
  // A completed folder chip needs closed quotes; the directory grammar keeps them open for drill.
  const mention = formatFileMention(
    { path: folder ? `${relative}/` : relative, kind: "file" },
    false,
  );
  if (mention === undefined) return undefined;
  return {
    source: HOST_PATH_REFERENCE_SOURCE,
    ref: folder ? `${absolute}/` : absolute,
    label: nameOf(absolute),
    appearance: folder ? "folder" : "file",
    clipboardText: mention,
  };
}

/**
 * Model form of one Host path chip, read inline with the user's own words
 * ("the notes are in Payload (`/Users/me/Downloads/Payload/`)"): a folder
 * becomes its name and absolute path; a file stays an `@path` mention.
 * @param ref - the chip's ref (absolute path, trailing `/` for a folder).
 */
export function serializeHostPathReference(ref: string): string {
  if (!ref.endsWith("/")) return formatFileMention({ path: ref, kind: "file" }, false) ?? ref;
  const name = nameOf(ref);
  // JSON quoting keeps backticks and unusual characters from breaking the code span.
  const quoted = /[`\u0000-\u001f\u007f]/u.test(ref) ? JSON.stringify(ref) : `\`${ref}\``;
  return `${name} (${quoted})`;
}

/** Most first-level names a dropped-folder description carries. */
const MAX_FOLDER_CHILDREN = 200;

/** What the page can tell the Host about one dropped folder. */
export interface DroppedFolderDescription {
  readonly name: string;
  readonly children: readonly string[];
  readonly complete: boolean;
  readonly lastModified?: number;
  /** Absolute path the Desktop shell's native drop hook reported, for the Host to check. */
  readonly path?: string;
}

/**
 * Read a dropped folder's own name and first-level entry names; nothing deeper.
 * @param entry - the drop's directory entry.
 * @param file - the File the same drop item produced, for its lastModified.
 */
export async function describeDroppedFolder(
  entry: FileSystemDirectoryEntry,
  file: File | undefined,
): Promise<DroppedFolderDescription> {
  const reader = entry.createReader();
  const children: string[] = [];
  let complete = false;
  // WebKit can answer an empty first batch for a non-empty folder; an empty
  // answer counts as the end only when a second read agrees.
  let emptyReads = 0;
  while (children.length <= MAX_FOLDER_CHILDREN) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) {
      emptyReads += 1;
      if (children.length > 0 || emptyReads >= 2) {
        complete = true;
        break;
      }
      continue;
    }
    for (const child of batch) children.push(child.name);
  }
  return {
    name: entry.name,
    children: children.slice(0, MAX_FOLDER_CHILDREN),
    complete: complete && children.length <= MAX_FOLDER_CHILDREN,
    ...(file && file.lastModified > 0 ? { lastModified: file.lastModified } : {}),
  };
}
