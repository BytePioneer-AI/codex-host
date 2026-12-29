/**
 * Browser-safe `@file` token grammar shared by terminal and web clients.
 *
 * @module @deepseek-ai/dsh-file-reference/grammar
 */

import type { FileReferenceCandidate } from "./types.ts";

/** Active `@` token ending at the editor cursor. */
export interface ActiveAtToken {
  /** Complete token replaced when the user accepts a completion. */
  prefix: string;
  /** Path query after `@` or `@"`. */
  query: string;
  /** Whether the user opened a quoted path. */
  quoted: boolean;
}

/**
 * Extract an `@path` or `@"path with spaces` token at the cursor. An `@`
 * inside another token, such as an email address, is not a completion trigger.
 * @param line - current editor line.
 * @param cursorCol - cursor column within that line.
 * @param trigger - the reference-menu prefix; hash is an equivalent UI alias.
 * @returns the active token, or `undefined` outside a reference token.
 */
export function activeAtToken(
  line: string,
  cursorCol: number,
  trigger: "@" | "#" = "@",
): ActiveAtToken | undefined {
  const beforeCursor = line.slice(0, cursorCol);
  const quoted = (trigger === "@" ? /(?:^|\s)(@"([^"]*))$/u : /(?:^|\s)(#"([^"]*))$/u).exec(
    beforeCursor,
  );
  if (quoted?.[1] !== undefined && quoted[2] !== undefined) {
    return { prefix: quoted[1], query: quoted[2], quoted: true };
  }
  const plain = (trigger === "@" ? /(?:^|\s)(@([^\s]*))$/u : /(?:^|\s)(#([^\s]*))$/u).exec(
    beforeCursor,
  );
  if (plain?.[1] === undefined || plain[2] === undefined) return undefined;
  return { prefix: plain[1], query: plain[2], quoted: false };
}

export const FILE_MENTION_PUNCTUATION: ReadonlySet<string> = new Set(".,;:!?，。；：！？");

/** Display may recognize legacy bare filenames. New selections still quote them explicitly. */
export function unquotedFilePath(
  value: string,
  isKnownFileName?: (name: string) => boolean,
): string | undefined {
  let end = value.length;
  while (end > 0 && FILE_MENTION_PUNCTUATION.has(value.charAt(end - 1))) {
    end--;
  }
  const path = value.slice(0, end);
  if (path.includes("://") || path.includes('"')) {
    return undefined;
  }
  if (/[/\\]/u.test(path) || (path.includes(".") && !path.includes("@"))) {
    return path;
  }
  return isKnownFileName?.(path) ? path : undefined;
}

/**
 * Format a selected path as prompt text. Whitespace and bare names use the quoted
 * `@"path"` grammar; a quoted directory keeps that quote open after its
 * trailing slash so completion can descend another level.
 * @param candidate - selected file or directory.
 * @param preserveQuote - retain an explicitly opened quote even when unnecessary.
 * @returns the insertion value, or `undefined` for a path the editor grammar cannot represent safely.
 */
export function formatFileMention(
  candidate: FileReferenceCandidate,
  preserveQuote: boolean,
): string | undefined {
  const selected = candidate.kind === "directory" ? `${candidate.path}/` : candidate.path;
  // A selected "~" directory is relative to the workspace, even when chat expands authored ~/ paths.
  const path = /^~[/\\]/u.test(selected) ? `./${selected}` : selected;
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return undefined;
  const quoted = preserveQuote || /\s/u.test(path) || unquotedFilePath(path) !== path;
  if (!quoted) return `@${path}`;
  if (candidate.kind === "directory") return `@"${path}`;
  return `@"${path}"`;
}
