/** Target detection and snippet window math for inline file-path hover previews in chat. */

export const INLINE_FILE_HOVER_DELAY_MS = 220;
export const INLINE_FILE_HOVER_CLOSE_GRACE_MS = 160;

export interface InlineFileHoverTarget {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface HoverPreviewWindow {
  readonly offset: number;
  readonly limit: number;
  readonly highlightStart?: number;
  readonly highlightEnd?: number;
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
  "avif",
  "heic",
]);

function isImagePath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

function parseRangeFromText(
  text: string,
): { readonly startLine: number; readonly endLine: number } | undefined {
  const hashMatch = /#L(\d+)(?:-L?(\d+))?/iu.exec(text);
  if (hashMatch?.[1] !== undefined) {
    const start = Number(hashMatch[1]);
    const end = hashMatch[2] === undefined ? start : Number(hashMatch[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
      return { startLine: start, endLine: end };
    }
  }
  const colonMatch = /:(\d+)(?:-(\d+)|:\d+)?(?:\b|$)/u.exec(text);
  if (colonMatch?.[1] !== undefined) {
    const start = Number(colonMatch[1]);
    const end = colonMatch[2] === undefined ? start : Number(colonMatch[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
      return { startLine: start, endLine: end };
    }
  }
  const parenLineMatch = /\bL(\d+)(?:[-–]L?(\d+))?\b/u.exec(text);
  if (parenLineMatch?.[1] !== undefined) {
    const start = Number(parenLineMatch[1]);
    const end = parenLineMatch[2] === undefined ? start : Number(parenLineMatch[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
      return { startLine: start, endLine: end };
    }
  }
  return undefined;
}

export type HoverPreviewErrorKey =
  | "fileHover.notFound"
  | "fileHover.outsideWorkspace"
  | "fileHover.notText"
  | "fileHover.tooLarge"
  | "fileHover.notFile"
  | "fileHover.remoteOffline"
  | "fileHover.remoteUnsupported"
  | "fileHover.unavailable";

/** Map a `workspaceFiles.read` failure code to a concise localized status key. */
export function hoverPreviewErrorKey(code?: string): HoverPreviewErrorKey {
  switch (code) {
    case "workspace-file/not-found":
      return "fileHover.notFound";
    case "workspace-file/outside-workspace":
      return "fileHover.outsideWorkspace";
    case "workspace-file/not-text":
      return "fileHover.notText";
    case "workspace-file/too-large":
      return "fileHover.tooLarge";
    case "workspace-file/not-regular-file":
      return "fileHover.notFile";
    case "remote/offline":
      return "fileHover.remoteOffline";
    case "remote/workspace-files-unsupported":
      return "fileHover.remoteUnsupported";
    default:
      return "fileHover.unavailable";
  }
}

/**
 * Parse a workspace file path and optional 1-based line range from an inline
 * mention's `title` and visible label text.
 */
export function parseInlineFileLocation(
  rawTitle: string,
  labelText = "",
): InlineFileHoverTarget | undefined {
  let candidate = rawTitle.trim();
  if (candidate === "") return undefined;
  if (candidate.startsWith("@")) {
    candidate = candidate.slice(1).replace(/^"|"$/gu, "").trim();
  }
  if (
    candidate === "" ||
    candidate.endsWith("/") ||
    candidate.endsWith("\\") ||
    /[\u0000-\u001f\u007f]/u.test(candidate) ||
    /^(?:https?|mailto|thread|codex|dsh-session):/iu.test(candidate)
  ) {
    return undefined;
  }

  let range: { readonly startLine: number; readonly endLine: number } | undefined;
  const hashSuffix = /#L(\d+)(?:-L?(\d+))?$/iu.exec(candidate);
  if (hashSuffix !== null && hashSuffix.index > 0 && hashSuffix[1] !== undefined) {
    const start = Number(hashSuffix[1]);
    const end = hashSuffix[2] === undefined ? start : Number(hashSuffix[2]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
      range = { startLine: start, endLine: end };
      candidate = candidate.slice(0, hashSuffix.index);
    }
  } else {
    const colonSuffix = /:(\d+)(?:-(\d+)|:\d+)?$/u.exec(candidate);
    if (colonSuffix?.[1] !== undefined) {
      const start = Number(colonSuffix[1]);
      const end = colonSuffix[2] === undefined ? start : Number(colonSuffix[2]);
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
        range = { startLine: start, endLine: end };
      }
      candidate = candidate.slice(0, -colonSuffix[0].length);
    }
  }

  if (candidate === "" || isImagePath(candidate)) return undefined;
  if (range === undefined && labelText !== "") {
    range = parseRangeFromText(labelText);
  }
  return {
    path: candidate,
    ...(range === undefined ? {} : { startLine: range.startLine, endLine: range.endLine }),
  };
}

/** Compute the bounded 1-based line read window and highlight range for a hover snippet. */
export function computeHoverPreviewWindow(
  startLine?: number,
  endLine?: number,
): HoverPreviewWindow {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine < 1) {
    return { offset: 1, limit: 22 };
  }
  const normalizedEnd =
    endLine !== undefined && Number.isSafeInteger(endLine) && endLine >= startLine
      ? endLine
      : startLine;
  const offset = Math.max(1, startLine - 4);
  const span = normalizedEnd - startLine + 1;
  const limit = Math.min(36, Math.max(16, span + 10));
  return {
    offset,
    limit,
    highlightStart: startLine,
    highlightEnd: Math.min(normalizedEnd, offset + limit - 1),
  };
}

/** Inspect an event target inside the chat transcript for an interactive file link/mention. */
export function extractHoverTargetFromElement(
  element: Element | null,
): { readonly anchor: HTMLElement; readonly target: InlineFileHoverTarget } | undefined {
  if (element === null) return undefined;
  const candidate = element.closest<HTMLElement>(
    'button[data-ref-chip="file"][title], code button[title], span[role="button"][data-file-path], span[role="button"][aria-haspopup="menu"][title]',
  );
  if (candidate === null) return undefined;
  const structuredPath = candidate.getAttribute("data-file-path");
  const rawLocation = structuredPath ?? candidate.getAttribute("title") ?? "";
  const parsed = parseInlineFileLocation(rawLocation, candidate.textContent ?? "");
  if (parsed === undefined) return undefined;

  const lineAttr = Number(candidate.getAttribute("data-file-line"));
  if (Number.isSafeInteger(lineAttr) && lineAttr >= 1) {
    const endLineAttr = Number(candidate.getAttribute("data-file-end-line"));
    const endLine =
      Number.isSafeInteger(endLineAttr) && endLineAttr >= lineAttr ? endLineAttr : lineAttr;
    return {
      anchor: candidate,
      target: {
        path: parsed.path,
        startLine: lineAttr,
        endLine,
      },
    };
  }
  return { anchor: candidate, target: parsed };
}
