/** HTML5 drag-and-drop payload parsing and `@file` mention formatting for workspace files. */
import { formatFileMention } from "@deepseek-ai/dsh-file-reference/grammar";

export const WORKSPACE_FILE_DRAG_MIME = "application/x-codexhost-workspace-file";

export interface WorkspaceFileDragPayload {
  readonly path: string;
  readonly relativePath: string;
  readonly kind: "file" | "directory";
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

/** Parse and validate one JSON drag payload from `FilesBody`. */
export function parseWorkspaceFileDrag(raw: string): WorkspaceFileDragPayload | undefined {
  if (raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const candidate = parsed as Record<string, unknown>;
    const path = typeof candidate.path === "string" ? candidate.path.trim() : "";
    const relativePath =
      typeof candidate.relativePath === "string" ? candidate.relativePath.trim() : "";
    const kind = candidate.kind;
    if (
      path === "" ||
      relativePath === "" ||
      CONTROL_CHARS_RE.test(path) ||
      CONTROL_CHARS_RE.test(relativePath) ||
      (kind !== "file" && kind !== "directory")
    ) {
      return undefined;
    }
    return { path, relativePath, kind };
  } catch {
    return undefined;
  }
}

/**
 * Format a dropped workspace file/directory as a complete `@relativePath` mention.
 * Closes the quote on quoted directory paths so the dropped token is self-contained.
 */
export function formatWorkspaceFileDropMention(
  payload: WorkspaceFileDragPayload,
): string | undefined {
  const normalized = payload.relativePath
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "")
    .replace(/\/+$/u, "");
  if (normalized === "") return undefined;
  const mention = formatFileMention({ path: normalized, kind: payload.kind }, false);
  if (mention === undefined) return undefined;
  if (payload.kind === "directory" && mention.startsWith('@"') && !mention.endsWith('"')) {
    return `${mention}"`;
  }
  return mention;
}

/** Surround a formatted mention with natural whitespace relative to existing draft text. */
export function formatMentionInsertionText(
  draft: string,
  caretStart: number,
  mention: string,
): string {
  const before = caretStart > 0 ? draft[caretStart - 1] : undefined;
  const needsLeadingSpace = before !== undefined && !/\s/u.test(before);
  return `${needsLeadingSpace ? " " : ""}${mention} `;
}
