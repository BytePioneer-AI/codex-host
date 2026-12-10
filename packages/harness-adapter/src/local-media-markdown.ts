import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MEDIA_EXISTS_POSITIVE_TTL_MS = 2_000;
const MEDIA_EXISTS_NEGATIVE_TTL_MS = 5_000;
const MEDIA_EXISTS_CACHE_MAX = 1_024;
const mediaExistsCache = new Map<
  string,
  { readonly exists: boolean; readonly expiresAtMs: number }
>();

const MEDIA_EXTENSIONS = new Set([
  ".aac",
  ".gif",
  ".jpeg",
  ".jpg",
  ".m4a",
  ".m4v",
  ".mov",
  ".mp3",
  ".mp4",
  ".ogg",
  ".png",
  ".svg",
  ".wav",
  ".webm",
  ".webp",
]);

/** Whether an absolute candidate path is a media file Codex Desktop can load. */
export type LocalMediaExists = (absolutePath: string) => boolean;

export interface RewriteLocalMediaMarkdownOptions {
  exists?: LocalMediaExists;
  /** Only rewrite relative Markdown image destinations; leave code spans and absolute/URL targets alone. */
  relativeImagesOnly?: boolean;
  /**
   * Hold back a trailing construct that later text could still complete or invalidate
   * (an open image or inline code span), so a growing text projects prefix-stably.
   */
  holdIncomplete?: boolean;
}

/**
 * Codex Desktop loads a Markdown image from local disk only when its destination is an absolute
 * path or `file:` URL; it resolves any other destination against its own page. Rewrite local
 * media in image destinations, and inline code holding only a media path, to absolute paths
 * found using `roots` as search order, not as a sandbox. Remote URLs and missing files stay
 * unchanged; container/indented fence-like regions keep the remaining message verbatim.
 */
export function rewriteLocalMediaMarkdown(
  text: string,
  roots: readonly string[],
  options: RewriteLocalMediaMarkdownOptions = {},
): string {
  return projectLocalMedia(
    text,
    roots,
    options.exists ?? mediaFileExists,
    options.holdIncomplete === true,
    options.relativeImagesOnly === true,
  ).text;
}

/**
 * Streams native agent text through {@link rewriteLocalMediaMarkdown} as append-only deltas.
 * Published text never changes: a trailing construct waits until later text decides it, `flush`
 * releases it, and each file check is remembered so one message resolves a path one way.
 */
export class LocalMediaMarkdownStream {
  readonly #roots: readonly string[];
  readonly #exists: LocalMediaExists;
  readonly #relativeImagesOnly: boolean;
  #textChunks: string[] = [];
  #materializedText = "";
  #pending = "";
  /** Verbatim prefix of `#pending` already published (only non-zero for open `![...` images). */
  #pendingEmitted = 0;
  /** Verbatim prefix of the current line before `#pending`, or `null` if non-fence text appeared. */
  #linePrefix: string | null = "";
  #fence: {
    readonly marker: string;
    readonly length: number;
    readonly closing: RegExp;
    onOpeningLine: boolean;
    line: string;
    lineInvalid: boolean;
  } | null = null;
  #openCode: { readonly length: number; scanIndex: number } | null = null;
  #verbatim = false;

  constructor(
    roots: readonly string[],
    exists: LocalMediaExists = mediaFileExists,
    options: { relativeImagesOnly?: boolean } = {},
  ) {
    this.#roots = [...roots];
    this.#relativeImagesOnly = options.relativeImagesOnly === true;
    const known = new Map<string, boolean>();
    this.#exists = (absolutePath) => {
      let found = known.get(absolutePath);
      if (found === undefined) {
        found = exists(absolutePath);
        known.set(absolutePath, found);
      }
      return found;
    };
  }

  /** Projected text published so far: every returned delta, concatenated. */
  get text(): string {
    if (this.#textChunks.length > 0) {
      this.#materializedText +=
        this.#textChunks.length === 1 ? this.#textChunks[0]! : this.#textChunks.join("");
      this.#textChunks = [];
    }
    return this.#materializedText;
  }

  /** Add native text and return the projected text it makes publishable, possibly empty. */
  append(text: string): string {
    if (text.length === 0) return "";
    if (this.#verbatim) {
      this.#textChunks.push(text);
      return text;
    }
    this.#pending = this.#pending.length === 0 ? text : this.#pending + text;
    return this.#advance(true);
  }

  /** Return the projected text still held at the end of the stream. */
  flush(): string {
    if (this.#pending.length === 0) return "";
    return this.#advance(false);
  }

  #advanceLinePrefix(slice: string): void {
    const lastNl = slice.lastIndexOf("\n");
    if (lastNl !== -1) {
      const after = slice.slice(lastNl + 1);
      this.#linePrefix = isPossibleFencePrefix(after) ? after : null;
    } else if (this.#linePrefix !== null) {
      this.#linePrefix = isPossibleFencePrefix(slice) ? this.#linePrefix + slice : null;
    }
  }

  #indexOfLineStartTilde(text: string, start: number): number {
    let tilde = text.indexOf("~", start);
    while (tilde !== -1) {
      const lastNl = text.lastIndexOf("\n", tilde - 1);
      let kind: "flat" | "opaque" | null;
      if (lastNl >= start) {
        kind = fenceLineKindPrefix(text.slice(lastNl + 1, tilde));
      } else if (this.#linePrefix === null) {
        kind = null;
      } else {
        const prefix = this.#linePrefix + text.slice(start, tilde);
        kind = fenceLineKindPrefix(prefix);
      }
      if (kind !== null) return tilde;
      tilde = text.indexOf("~", tilde + 1);
    }
    return -1;
  }

  #advance(holdIncomplete: boolean): string {
    const text = this.#pending;
    let index = 0;
    let emitted = this.#pendingEmitted;
    const parts: string[] = [];
    const emit = (chunk: string): void => {
      if (chunk.length > 0) parts.push(chunk);
    };
    const emitVerbatimTo = (end: number): void => {
      if (end > emitted) {
        emit(text.slice(emitted, end));
        emitted = end;
      }
    };
    const commitParts = (): string => {
      const delta = parts.length === 0 ? "" : parts.length === 1 ? parts[0]! : parts.join("");
      if (delta.length > 0) this.#textChunks.push(delta);
      return delta;
    };

    if (this.#verbatim) {
      emitVerbatimTo(text.length);
      this.#pending = "";
      this.#pendingEmitted = 0;
      this.#openCode = null;
      return commitParts();
    }

    while (index < text.length) {
      if (this.#fence) {
        const fence = this.#fence;
        const nl = text.indexOf("\n", index);
        if (fence.onOpeningLine) {
          if (nl === -1) {
            emitVerbatimTo(text.length);
            index = text.length;
            break;
          }
          emitVerbatimTo(nl + 1);
          index = nl + 1;
          fence.onOpeningLine = false;
          fence.line = "";
          fence.lineInvalid = false;
          continue;
        }
        if (nl === -1) {
          if (!fence.lineInvalid) {
            const seg = text.slice(index);
            if (
              fence.line.length + seg.length > fence.length + 1_024 ||
              hasNonClosingFenceChar(seg, fence.marker)
            ) {
              fence.lineInvalid = true;
              fence.line = "";
            } else {
              fence.line += seg;
            }
          }
          emitVerbatimTo(text.length);
          index = text.length;
          break;
        }
        const closed = !fence.lineInvalid && fence.closing.test(fence.line + text.slice(index, nl));
        emitVerbatimTo(nl + 1);
        index = nl + 1;
        if (closed) {
          this.#fence = null;
          this.#linePrefix = "";
        } else {
          fence.line = "";
          fence.lineInvalid = false;
        }
        continue;
      }

      const next = earliestIndex([
        text.indexOf("![", index),
        text.indexOf("`", index),
        this.#indexOfLineStartTilde(text, index),
      ]);
      if (next === -1) {
        this.#advanceLinePrefix(text.slice(index));
        emitVerbatimTo(text.length);
        if (holdIncomplete && text.length > index && text[text.length - 1] === "!") {
          this.#pending = "!";
          this.#pendingEmitted = 1;
          this.#openCode = null;
          return commitParts();
        }
        index = text.length;
        break;
      }
      if (next > index) {
        this.#advanceLinePrefix(text.slice(index, next));
        emitVerbatimTo(next);
        index = next;
      }
      const marker = text[next];
      let markerLength = 1;
      if (marker === "`" || marker === "~") {
        let runEnd = next;
        while (text[runEnd] === marker) runEnd += 1;
        markerLength = runEnd - next;
        if (runEnd === text.length && holdIncomplete) {
          this.#pending = next === 0 ? text : text.slice(next);
          this.#pendingEmitted = Math.max(0, emitted - next);
          this.#openCode = null;
          return commitParts();
        }
        if (markerLength >= 3) {
          const kind = this.#linePrefix === null ? null : fenceLineKindPrefix(this.#linePrefix);
          if (kind === "opaque") {
            this.#verbatim = true;
            emitVerbatimTo(text.length);
            this.#pending = "";
            this.#pendingEmitted = 0;
            this.#openCode = null;
            return commitParts();
          }
          if (kind === "flat") {
            this.#fence = {
              marker,
              length: markerLength,
              closing: new RegExp(
                `^ {0,3}${marker === "`" ? "`" : "~"}{${markerLength},}[ \\t]*\\r?$`,
                "u",
              ),
              onOpeningLine: true,
              line: "",
              lineInvalid: false,
            };
            this.#openCode = null;
            emitVerbatimTo(runEnd);
            index = runEnd;
            continue;
          }
        }
        if (marker === "~") {
          this.#advanceLinePrefix(text.slice(next, runEnd));
          emitVerbatimTo(runEnd);
          index = runEnd;
          this.#openCode = null;
          continue;
        }
      }
      if (text.startsWith("![", next)) {
        this.#openCode = null;
        const image = parseMarkdownImage(text, next);
        if (image.kind === "text") {
          this.#advanceLinePrefix(text.slice(next, image.end));
          emitVerbatimTo(image.end);
          index = image.end;
          continue;
        }
        if (image.kind === "open") {
          if (!holdIncomplete) {
            this.#advanceLinePrefix(text.slice(index));
            emitVerbatimTo(text.length);
            index = text.length;
            break;
          }
          emitVerbatimTo(image.holdFrom);
          this.#pending = next === 0 ? text : text.slice(next);
          this.#pendingEmitted = Math.max(0, emitted - next);
          return commitParts();
        }
        const resolved =
          this.#relativeImagesOnly && /^(?:[\\/]|[a-z][a-z\d+.-]*:)/i.test(image.destination.trim())
            ? null
            : resolveLocalMediaPath(image.destination, this.#roots, this.#exists);
        const replacement =
          resolved === null
            ? text.slice(next, image.end)
            : text.slice(next, image.destinationStart) +
              markdownDestination(resolved, image.bracketed) +
              text.slice(image.destinationEnd, image.end);
        const skip = Math.max(0, emitted - next);
        emit(skip > 0 ? replacement.slice(skip) : replacement);
        emitted = Math.max(emitted, image.end);
        this.#advanceLinePrefix(text.slice(next, image.end));
        index = image.end;
        continue;
      }

      const scanFrom =
        next === 0 && this.#openCode?.length === markerLength
          ? this.#openCode.scanIndex
          : next + markerLength;
      const code = parseInlineCodeIncremental(text, next, markerLength, scanFrom);
      if (code.kind !== "code" || (holdIncomplete && code.end === text.length)) {
        if (holdIncomplete && code.kind !== "text") {
          const resume = code.kind === "code" ? code.tick : code.resume;
          this.#pending = next === 0 ? text : text.slice(next);
          this.#pendingEmitted = Math.max(0, emitted - next);
          this.#openCode = {
            length: markerLength,
            scanIndex: Math.max(markerLength, resume - next),
          };
          return commitParts();
        }
        this.#openCode = null;
        this.#advanceLinePrefix(text.slice(next, next + markerLength));
        emitVerbatimTo(next + markerLength);
        index = next + markerLength;
        continue;
      }
      this.#openCode = null;
      const resolved =
        this.#relativeImagesOnly || markerLength !== 1 || /[\r\n]/u.test(code.content)
          ? null
          : resolveLocalMediaPath(code.content, this.#roots, this.#exists);
      const replacement =
        resolved === null ? text.slice(next, code.end) : mediaMarkdownImage(resolved);
      const skip = Math.max(0, emitted - next);
      emit(skip > 0 ? replacement.slice(skip) : replacement);
      emitted = Math.max(emitted, code.end);
      this.#advanceLinePrefix(text.slice(next, code.end));
      index = code.end;
    }

    this.#pending = "";
    this.#pendingEmitted = 0;
    this.#openCode = null;
    return commitParts();
  }
}

interface LocalMediaProjection {
  readonly text: string;
  /** Length of the native text the projection covers. */
  readonly consumed: number;
}

function projectLocalMedia(
  text: string,
  roots: readonly string[],
  exists: LocalMediaExists,
  holdIncomplete: boolean,
  relativeImagesOnly: boolean,
): LocalMediaProjection {
  let output = "";
  let index = 0;
  let fence: { readonly marker: string; readonly length: number } | null = null;
  while (index < text.length) {
    if (fence) {
      // Fenced code is copied verbatim through its closing fence line.
      const close = closingFenceEnd(text, index, fence.marker, fence.length);
      if (close === -1) break;
      output += text.slice(index, close);
      index = close;
      fence = null;
      continue;
    }
    const next = earliestIndex([
      text.indexOf("![", index),
      text.indexOf("`", index),
      indexOfLineStartTilde(text, index),
    ]);
    if (next === -1) break;
    output += text.slice(index, next);
    index = next;
    const marker = text[next];
    let markerLength = 1;
    if (marker === "`" || marker === "~") {
      let runEnd = next;
      while (text[runEnd] === marker) runEnd += 1;
      markerLength = runEnd - next;
      if (runEnd === text.length && holdIncomplete) {
        // The run may still grow into a fence, or a backtick may open a media path.
        return { text: output, consumed: next };
      }
      if (runEnd - next >= 3) {
        const kind = fenceLineKind(text, next);
        // Container nesting/indentation is not reconstructed. Keep the rest of the message
        // verbatim rather than risk rewriting code after an uncertain closing boundary.
        if (kind === "opaque") break;
        if (kind === "flat") {
          fence = { marker, length: runEnd - next };
          output += text.slice(next, runEnd);
          index = runEnd;
          continue;
        }
      }
      if (marker === "~") {
        output += text.slice(next, runEnd);
        index = runEnd;
        continue;
      }
    }
    if (text.startsWith("![", next)) {
      const image = parseMarkdownImage(text, next);
      if (image.kind === "text") {
        output += text.slice(next, image.end);
        index = image.end;
        continue;
      }
      if (image.kind === "open") {
        if (!holdIncomplete) break;
        return { text: output + text.slice(next, image.holdFrom), consumed: image.holdFrom };
      }
      const resolved =
        relativeImagesOnly && /^(?:[\\/]|[a-z][a-z\d+.-]*:)/i.test(image.destination.trim())
          ? null
          : resolveLocalMediaPath(image.destination, roots, exists);
      output +=
        resolved === null
          ? text.slice(next, image.end)
          : text.slice(next, image.destinationStart) +
            markdownDestination(resolved, image.bracketed) +
            text.slice(image.destinationEnd, image.end);
      index = image.end;
      continue;
    }
    const code = parseInlineCode(text, next, markerLength);
    if (code.kind !== "code" || (holdIncomplete && code.end === text.length)) {
      // A trailing closing run can still grow into a different-length, non-closing run.
      if (holdIncomplete && code.kind !== "text") return { text: output, consumed: next };
      // Once the paragraph or Item ends, an unmatched delimiter is ordinary text.
      output += text.slice(next, next + markerLength);
      index = next + markerLength;
      continue;
    }
    const resolved =
      relativeImagesOnly || markerLength !== 1 || /[\r\n]/u.test(code.content)
        ? null
        : resolveLocalMediaPath(code.content, roots, exists);
    output += resolved === null ? text.slice(next, code.end) : mediaMarkdownImage(resolved);
    index = code.end;
  }
  return { text: output + text.slice(index), consumed: text.length };
}

function isPossibleFencePrefix(slice: string): boolean {
  return !/[^ \t>\-+*0-9.)]/.test(slice);
}

function hasNonClosingFenceChar(slice: string, marker: string): boolean {
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (ch !== marker && ch !== " " && ch !== "\t" && ch !== "\r") return true;
  }
  return false;
}

/** Only unprefixed openers are unambiguously flat without reconstructing list nesting. */
function fenceLineKindPrefix(prefix: string): "flat" | "opaque" | null {
  if (prefix === "") return "flat";
  let remaining = prefix.replace(/^[ \t]+/u, "");
  while (remaining) {
    const marker = /^(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))[ \t]*/u.exec(remaining);
    if (!marker) return null;
    remaining = remaining.slice(marker[0].length);
  }
  return "opaque";
}

function fenceLineKind(text: string, index: number): "flat" | "opaque" | null {
  return fenceLineKindPrefix(text.slice(text.lastIndexOf("\n", index - 1) + 1, index));
}

/** A `~` that could open a fence; elsewhere tildes are ordinary text. */
function indexOfLineStartTilde(text: string, start: number): number {
  for (let tilde = text.indexOf("~", start); tilde !== -1; tilde = text.indexOf("~", tilde + 1)) {
    if (fenceLineKind(text, tilde) !== null) return tilde;
  }
  return -1;
}

/**
 * End of the line that closes a fence opened before `start`: the same marker, at least as long,
 * indented at most three spaces and followed only by spaces or tabs (and the `\r` of a CRLF line
 * ending). -1 while still inside.
 */
function closingFenceEnd(text: string, start: number, marker: string, length: number): number {
  const closing = new RegExp(`^ {0,3}${marker === "`" ? "`" : "~"}{${length},}[ \\t]*\\r?$`, "u");
  // The opening line's info string is never a closing fence.
  let lineStart = text.indexOf("\n", start);
  while (lineStart !== -1) {
    lineStart += 1;
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    if (closing.test(text.slice(lineStart, lineEnd))) return lineEnd;
    lineStart = newline;
  }
  return -1;
}

function earliestIndex(candidates: readonly number[]): number {
  let next = -1;
  for (const candidate of candidates) {
    if (candidate === -1) continue;
    if (next === -1 || candidate < next) next = candidate;
  }
  return next;
}

type ParsedInlineCode =
  | { kind: "code"; content: string; end: number; tick: number }
  | { kind: "open"; resume: number }
  | { kind: "text" };

function hasBlankLineInRange(text: string, from: number, to: number): boolean {
  const nl = text.indexOf("\n", from);
  if (nl === -1 || nl >= to) return false;
  return /\n[^\S\n]*\n/u.test(text.slice(nl, to));
}

/** Code spans can cross lines, not blank lines; only an equally long backtick run closes them. */
function parseInlineCodeIncremental(
  text: string,
  start: number,
  length: number,
  scanFrom: number,
): ParsedInlineCode {
  let index = scanFrom;
  while (index < text.length) {
    const tick = text.indexOf("`", index);
    const segEnd = tick < 0 ? text.length : tick;
    if (hasBlankLineInRange(text, index, segEnd)) {
      return { kind: "text" };
    }
    if (tick === -1) break;
    let end = tick + 1;
    while (text[end] === "`") end += 1;
    if (end - tick === length) {
      return { kind: "code", content: text.slice(start + length, tick), end, tick };
    }
    if (end === text.length) {
      return { kind: "open", resume: tick };
    }
    index = end;
  }
  const lastNl = text.lastIndexOf("\n");
  const resume = lastNl >= index ? lastNl : text.length;
  return { kind: "open", resume };
}

function parseInlineCode(text: string, start: number, length: number): ParsedInlineCode {
  return parseInlineCodeIncremental(text, start, length, start + length);
}

type ParsedMarkdownImage =
  | {
      kind: "image";
      destination: string;
      destinationStart: number;
      destinationEnd: number;
      end: number;
      bracketed: boolean;
    }
  /** Published text may end at `holdFrom`; only later text can decide the rest. */
  | { kind: "open"; holdFrom: number }
  | { kind: "text"; end: number };

/** Parses a single-line `![label](destination)` with an optional title. */
function parseMarkdownImage(text: string, start: number): ParsedMarkdownImage {
  // Until the label closes, only `![` is settled: `!` was publishable before `[` arrived.
  const openLabel = { kind: "open", holdFrom: start + 2 } as const;
  let index = start + 2;
  while (index < text.length) {
    const character = text[index];
    if (character === "\n") return { kind: "text", end: start + 1 };
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "]") break;
    index += 1;
  }
  if (index + 1 >= text.length) return openLabel;
  if (text[index + 1] !== "(") return { kind: "text", end: start + 1 };
  const destinationStart = index + 2;
  // From here `![label](` is settled; a malformed rest leaves it, and the label, as text.
  const open = { kind: "open", holdFrom: destinationStart } as const;
  const malformed = { kind: "text", end: destinationStart } as const;
  index = skipBlanks(text, destinationStart);
  if (index >= text.length) return open;
  let destination: string;
  let destinationEnd: number;
  let bracketed = false;
  if (text[index] === "<") {
    bracketed = true;
    let close = index + 1;
    while (close < text.length && text[close] !== ">" && text[close] !== "\n") close += 1;
    if (close >= text.length) return open;
    if (text[close] === "\n") return malformed;
    destination = text.slice(index + 1, close);
    destinationEnd = close + 1;
    index = destinationEnd;
  } else {
    const begin = index;
    while (index < text.length) {
      const character = text[index];
      if (character === "\n" || character === " " || character === "\t" || character === ")") break;
      index += character === "\\" ? 2 : 1;
    }
    if (index >= text.length) return open;
    destination = unescapeMarkdown(text.slice(begin, index));
    destinationEnd = index;
  }
  index = skipBlanks(text, index);
  if (index >= text.length) return open;
  const opener = text[index];
  if (opener === '"' || opener === "'" || opener === "(") {
    const closer = opener === "(" ? ")" : opener;
    index += 1;
    while (index < text.length && text[index] !== closer && text[index] !== "\n") index += 1;
    if (index >= text.length) return open;
    if (text[index] === "\n") return malformed;
    index = skipBlanks(text, index + 1);
    if (index >= text.length) return open;
  }
  if (text[index] !== ")") return malformed;
  return {
    kind: "image",
    destination,
    destinationStart,
    destinationEnd,
    end: index + 1,
    bracketed,
  };
}

function skipBlanks(text: string, start: number): number {
  let index = start;
  while (text[index] === " " || text[index] === "\t") index += 1;
  return index;
}

function mediaMarkdownImage(absolutePath: string): string {
  const name = path.basename(absolutePath).replaceAll("]", "\\]");
  return `![${name}](${markdownDestination(absolutePath, false)})`;
}

function markdownDestination(absolutePath: string, bracketed: boolean): string {
  // CommonMark drops a backslash before punctuation (`C:\Users\me\.codex`), and Codex reads
  // `C:/…` as absolute; other paths keep their backslashes escaped.
  // Desktop decodes the local path in two stages (Markdown token conversion, then media loading),
  // so a literal `%` must survive both: `%2525` decodes to `%25`, then to `%`.
  // Encode only the resolved filesystem path, never a file: URL's own URI escapes.
  const encoded = absolutePath.replaceAll("%", "%2525");
  const destination = /^[A-Za-z]:\\/.test(encoded)
    ? encoded.replaceAll("\\", "/")
    : encoded.replaceAll("\\", "\\\\");
  return bracketed || /[\s()]/.test(destination) ? `<${destination}>` : destination;
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\([\\()])/g, "$1");
}

/** Resolve a media reference to an existing absolute file, trying relative paths under `roots`. */
export function resolveLocalMediaPath(
  raw: string,
  roots: readonly string[],
  exists: LocalMediaExists = mediaFileExists,
): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || isRemoteMediaUrl(trimmed)) return null;
  const stripped = stripFileUrl(trimmed);
  if (stripped === null) return null;
  if (isAbsoluteMediaPath(stripped)) {
    const absolute = path.resolve(stripped);
    return hasMediaExtension(absolute) && exists(absolute) ? absolute : null;
  }
  for (const root of roots) {
    const absolute = path.resolve(root, stripped);
    if (hasMediaExtension(absolute) && exists(absolute)) return absolute;
  }
  return null;
}

function isRemoteMediaUrl(value: string): boolean {
  return /^(?:https?:|data:|app:|blob:)/i.test(value);
}

function stripFileUrl(value: string): string | null {
  if (!value.toLowerCase().startsWith("file:")) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return null;
  }
}

function isAbsoluteMediaPath(value: string): boolean {
  return path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value);
}

function hasMediaExtension(value: string): boolean {
  return MEDIA_EXTENSIONS.has(path.extname(value).toLowerCase());
}

function mediaFileExists(absolutePath: string): boolean {
  const now = Date.now();
  const cached = mediaExistsCache.get(absolutePath);
  if (cached && now < cached.expiresAtMs) {
    return cached.exists;
  }
  let exists = false;
  try {
    exists = statSync(absolutePath, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    exists = false;
  }
  if (mediaExistsCache.size >= MEDIA_EXISTS_CACHE_MAX) {
    const oldest = mediaExistsCache.keys().next().value;
    if (oldest !== undefined) mediaExistsCache.delete(oldest);
  }
  mediaExistsCache.set(absolutePath, {
    exists,
    expiresAtMs: now + (exists ? MEDIA_EXISTS_POSITIVE_TTL_MS : MEDIA_EXISTS_NEGATIVE_TTL_MS),
  });
  return exists;
}
