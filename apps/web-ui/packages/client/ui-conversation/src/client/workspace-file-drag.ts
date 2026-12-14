/** HTML5 drag-and-drop payload parsing and `@file` mention formatting for workspace files. */
import { formatFileMention } from "@deepseek-ai/dsh-file-reference/grammar";

export const WORKSPACE_FILE_DRAG_MIME = "application/x-codexhost-workspace-file";

export interface WorkspaceFileDragPayload {
  readonly path: string;
  readonly relativePath: string;
  readonly kind: "file" | "directory";
  readonly workspaceRoot?: string;
  readonly sessionId?: string;
}

export interface WorkspaceFileDropTarget {
  readonly sessionId?: string | undefined;
  readonly cwd?: string | undefined;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

function normalizeWorkspaceRoot(root: string | undefined): string | undefined {
  if (root === undefined || root.trim() === "") return undefined;
  const slashed = root.replaceAll("\\", "/");
  const stripped = slashed.replace(/\/+$/u, "");
  return stripped === "" && slashed !== "" ? "/" : stripped;
}

/** Parse and validate one JSON drag payload from `FilesBody`. */
export function parseWorkspaceFileDrag(raw: string): WorkspaceFileDragPayload | undefined {
  if (raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const candidate = parsed as Record<string, unknown>;
    const path = typeof candidate.path === "string" ? candidate.path : "";
    const relativePath = typeof candidate.relativePath === "string" ? candidate.relativePath : "";
    const kind = candidate.kind;
    if (
      path.trim() === "" ||
      relativePath.trim() === "" ||
      CONTROL_CHARS_RE.test(path) ||
      CONTROL_CHARS_RE.test(relativePath) ||
      (kind !== "file" && kind !== "directory")
    ) {
      return undefined;
    }
    const workspaceRoot =
      typeof candidate.workspaceRoot === "string" &&
      candidate.workspaceRoot.trim() !== "" &&
      !CONTROL_CHARS_RE.test(candidate.workspaceRoot)
        ? candidate.workspaceRoot
        : undefined;
    const sessionId =
      typeof candidate.sessionId === "string" &&
      candidate.sessionId.trim() !== "" &&
      !CONTROL_CHARS_RE.test(candidate.sessionId)
        ? candidate.sessionId
        : undefined;
    return {
      path,
      relativePath,
      kind,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(sessionId === undefined ? {} : { sessionId }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Check whether a dragged workspace item belongs to the target composer's workspace.
 * Rejects payloads without origin metadata and rejects cross-workspace drops.
 */
export function isSameWorkspaceDropTarget(
  payload: WorkspaceFileDragPayload,
  target: WorkspaceFileDropTarget,
): boolean {
  const sourceRoot = normalizeWorkspaceRoot(payload.workspaceRoot);
  const targetRoot = normalizeWorkspaceRoot(target.cwd);
  if (sourceRoot !== undefined && targetRoot !== undefined) {
    if (sourceRoot === "." || targetRoot === ".") {
      return (
        sourceRoot === targetRoot &&
        payload.sessionId !== undefined &&
        payload.sessionId === target.sessionId
      );
    }
    return sourceRoot === targetRoot;
  }
  if (sourceRoot !== undefined || targetRoot !== undefined) {
    return false;
  }
  return payload.sessionId !== undefined && payload.sessionId === target.sessionId;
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
