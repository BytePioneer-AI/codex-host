import { isAbsoluteWorkspacePath, pathPartsOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { ChatFileMentions } from "@deepseek-ai/dsh-client-ui-chat/client";

export interface InlineFileLocation {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
}

const HASH_LINE_SUFFIX = /#L(\d+)(?:-L(\d+))?$/u;
const COLON_LINE_SUFFIX = /:(\d+)(?::\d+|-(\d+))?$/u;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[/\\]/u;
const URI_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const MULTI_TOKEN_FILE_GAP = /\S\.(?=[\p{L}\p{N}]{0,15}\p{L})[\p{L}\p{N}]{1,16}\s/u;

/**
 * Recognize local absolute or separator-qualified relative file paths with optional
 * 1-based line suffixes (`:line`, `:line:col`, `:line-endLine`, `#Lline`, `#Lline-LendLine`).
 * Directories, bare filenames, URLs, network paths, and ambiguous code stay inert.
 */
export function parseInlineFilePath(value: string): InlineFileLocation | undefined {
  if (
    value === "" ||
    value.trim() !== value ||
    /[\x00-\x1f\x7f<>"`|*?;&]/u.test(value) ||
    value.startsWith("'") ||
    value.endsWith("'") ||
    /^[/\\]{2}/u.test(value) ||
    /\s--?[A-Za-z0-9]/u.test(value) ||
    (URI_SCHEME_PREFIX.test(value) && !WINDOWS_DRIVE_PREFIX.test(value))
  )
    return undefined;

  let path = value;
  let line: number | undefined;
  let endLine: number | undefined;

  const lineMatch = HASH_LINE_SUFFIX.exec(value) ?? COLON_LINE_SUFFIX.exec(value);
  if (lineMatch !== null) {
    const start = Number(lineMatch[1]);
    const end = lineMatch[2] === undefined ? start : Number(lineMatch[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      return undefined;
    }
    path = value.slice(0, -lineMatch[0].length);
    line = start;
    if (end > start) endLine = end;
  }

  if (path === "" || path.trim() !== path) return undefined;
  const withoutDrive = WINDOWS_DRIVE_PREFIX.test(path) ? path.slice(2) : path;
  if (
    withoutDrive.includes(":") ||
    /\s(?:\.{1,2}[/\\]|[/\\]|[A-Za-z]:[/\\])/u.test(path) ||
    MULTI_TOKEN_FILE_GAP.test(path)
  )
    return undefined;

  if (!isAbsoluteWorkspacePath(path)) {
    const sepIndex = path.search(/[/\\]/u);
    if (sepIndex <= 0) return undefined;
    const firstSegment = path.slice(0, sepIndex);
    if (firstSegment.startsWith("-") || firstSegment.startsWith("@") || /[\s=]/u.test(firstSegment))
      return undefined;
  }

  const name = path.split(/[/\\]/u).at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const extension = name.slice(dot + 1);
  if (!/^[\p{L}\p{N}]{1,16}$/u.test(extension) || !/\p{L}/u.test(extension)) return undefined;

  return line === undefined
    ? { path }
    : endLine === undefined
      ? { path, line }
      : { path, line, endLine };
}

/** Recognize local absolute or separator-qualified relative file paths; non-files stay inert. */
export function inlineFilePath(value: string): string | undefined {
  return parseInlineFilePath(value)?.path;
}

/** Use the viewed Thread's opener, including its Host identity and normal preview errors. */
export const chatFileMentions: ChatFileMentions = {
  forClosing: (owner) => ({
    resolve: (value) => {
      const location = parseInlineFilePath(value);
      if (location === undefined) return undefined;
      return {
        path: location.path,
        label: pathPartsOf(location.path).name,
        title: value,
        open: () => {
          if (location.line === undefined) owner.openFile(location.path);
          else owner.openFile(location.path, { line: location.line });
        },
      };
    },
  }),
};
