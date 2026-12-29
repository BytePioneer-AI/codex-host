/** Pure Markdown heading extraction, slugging, and TOC tree construction. */
import { splitFrontmatter } from "./frontmatter.ts";

export type MarkdownHeadingDepth = 1 | 2 | 3 | 4 | 5 | 6;

export interface MarkdownHeading {
  /** Stable unique identifier within the document. */
  readonly id: string;
  /** Heading level (1–6). */
  readonly depth: MarkdownHeadingDepth;
  /** Plain display text with inline Markdown markers stripped. */
  readonly text: string;
  /** 1-based source line number in the full Markdown file. */
  readonly line: number;
  /** 0-based order among top-level headings in the rendered body. */
  readonly index: number;
}

export interface MarkdownTocNode extends MarkdownHeading {
  /** Normalized visual indent level relative to the shallowest heading in the document. */
  readonly indent: number;
  /** Nested child headings under this section. */
  readonly children: readonly MarkdownTocNode[];
}

interface MutableTocNode {
  readonly id: string;
  readonly depth: MarkdownHeadingDepth;
  readonly text: string;
  readonly line: number;
  readonly index: number;
  readonly indent: number;
  readonly children: MutableTocNode[];
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(=+|-+)[ \t]*$/u;
const BLOCKQUOTE_RE = /^[ ]{0,3}>/u;
const LIST_OR_RULE_RE = /^[ ]{0,3}(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+|(?:[*_-][ \t]*){3,}$)/u;

function previousCodePoint(input: string, index: number): string {
  const low = input.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = input.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return input.slice(index - 2, index);
  }
  return input[index - 1] ?? "";
}

/**
 * Replace global matches while testing the preceding code point without consuming it.
 * Used in place of RegExp lookbehind assertions, which Safari 15 does not support.
 */
function replaceWithPreviousCheck(
  input: string,
  marker: string,
  pattern: RegExp,
  isBlockedPrevious: (previous: string) => boolean,
  replace: (match: RegExpExecArray) => string,
): string {
  const sticky = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}y`);
  let output = "";
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom <= input.length) {
    const start = input.indexOf(marker, searchFrom);
    if (start === -1) break;
    if (isBlockedPrevious(previousCodePoint(input, start))) {
      // Filter rejected boundaries before matching content so long runs of
      // rejected markers stay linear instead of rescanning to the end each time.
      searchFrom = start + 1;
      continue;
    }
    sticky.lastIndex = start;
    const match = sticky.exec(input);
    if (match === null) {
      // Retry from the next character so overlapping candidates can still match.
      searchFrom = start + 1;
      continue;
    }
    output += input.slice(cursor, start) + replace(match);
    cursor = start + match[0].length;
    searchFrom = cursor;
  }
  return output + input.slice(cursor);
}

const blockedByBackslash = (previous: string): boolean => previous === "\\";
const blockedByWordOrBackslash = (previous: string): boolean => /[\p{L}\p{N}_\\]/u.test(previous);

/** Strip common inline Markdown formatting so TOC labels read cleanly. */
export function stripInlineMarkdown(raw: string): string {
  // Code spans are set aside: `__init__` is literal text, not emphasis.
  const code: string[] = [];
  let text = raw
    .replace(/`([^`]+)`/gu, (_, span: string) => `\u0000${code.push(span) - 1}\u0000`)
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1");
  text = replaceWithPreviousCheck(
    text,
    "**",
    /\*\*(?=\S)(.*?[^\s\\])\*\*/gu,
    blockedByBackslash,
    (match) => match[1]!,
  );
  text = replaceWithPreviousCheck(
    text,
    "*",
    /\*(?=\S)(.*?[^\s\\])\*/gu,
    blockedByBackslash,
    (match) => match[1]!,
  );
  // Underscores inside a word, as in `foo_bar_baz`, are not emphasis.
  text = replaceWithPreviousCheck(
    text,
    "__",
    /__(?=\S)(.*?[^\s\\])__(?![\p{L}\p{N}])/gu,
    blockedByWordOrBackslash,
    (match) => match[1]!,
  );
  text = replaceWithPreviousCheck(
    text,
    "_",
    /_(?=\S)(.*?[^\s\\])_(?![\p{L}\p{N}_])/gu,
    blockedByWordOrBackslash,
    (match) => match[1]!,
  );
  return text
    .replace(/~~(.*?)~~/gu, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/gu, "$1")
    .replace(/\u0000(\d+)\u0000/gu, (_, index: string) => code[Number(index)] ?? "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Generate a readable slug that preserves Unicode letters/digits (including CJK). */
export function slugifyHeading(text: string): string {
  const slug = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .trim()
    .replace(/[\s_]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  return slug || "section";
}

function stripClosingHashes(raw: string): string {
  return raw.replace(/[ \t]+#+[ \t]*$/u, "").replace(/^#+$/u, "");
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * Extract top-level ATX and Setext headings (H1–H6) from Markdown source,
 * skipping leading YAML frontmatter, fenced code blocks, and blockquotes.
 */
export function extractMarkdownHeadings(markdown: string): readonly MarkdownHeading[] {
  if (!markdown) return [];
  const split = splitFrontmatter(markdown);
  const body = split?.body ?? markdown;
  const lineOffset =
    split === undefined ? 0 : countNewlines(markdown.slice(0, markdown.length - body.length));
  const lines = body.split(/\r?\n/u);

  const headings: MarkdownHeading[] = [];
  const seenSlugs = new Map<string, number>();

  const pushHeading = (depth: MarkdownHeadingDepth, rawText: string, line: number): void => {
    const text = stripInlineMarkdown(rawText);
    if (!text) return;
    const base = slugifyHeading(text);
    let id = base;
    let suffix = seenSlugs.get(base);
    if (suffix !== undefined) {
      do {
        id = `${base}-${++suffix}`;
      } while (seenSlugs.has(id));
      seenSlugs.set(base, suffix);
    }
    // Literal titles such as "Setup-2" share the namespace with generated suffixes.
    seenSlugs.set(id, 1);
    headings.push({
      id,
      depth,
      text,
      line,
      index: headings.length,
    });
  };

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLength = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";

    if (activeFenceChar !== null) {
      const trimmed = lineText.replace(/^[ ]{0,3}/u, "");
      if (
        trimmed.startsWith(activeFenceChar.repeat(activeFenceLength)) &&
        new RegExp(`^${activeFenceChar}{${activeFenceLength},}[ \\t]*$`, "u").test(trimmed)
      ) {
        activeFenceChar = null;
        activeFenceLength = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(lineText);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      const info = fenceMatch[2] ?? "";
      // Backtick fences cannot contain backticks in their info string (CommonMark).
      if (marker[0] === "~" || !info.includes("`")) {
        activeFenceChar = marker[0] as "`" | "~";
        activeFenceLength = marker.length;
        continue;
      }
    }

    if (BLOCKQUOTE_RE.test(lineText) || lineText.startsWith("    ") || lineText.startsWith("\t")) {
      continue;
    }

    const atxMatch = ATX_HEADING_RE.exec(lineText);
    if (atxMatch !== null) {
      const hashes = atxMatch[1] ?? "";
      const rawTitle = stripClosingHashes((atxMatch[2] ?? "").trim());
      if (rawTitle.length > 0) {
        pushHeading(hashes.length as MarkdownHeadingDepth, rawTitle, lineOffset + i + 1);
      }
      continue;
    }

    // Setext heading: underline on the next line promotes a plain paragraph line to H1/H2.
    const nextLine = lines[i + 1];
    if (
      nextLine !== undefined &&
      lineText.trim().length > 0 &&
      !LIST_OR_RULE_RE.test(lineText) &&
      SETEXT_UNDERLINE_RE.test(nextLine)
    ) {
      const underline = SETEXT_UNDERLINE_RE.exec(nextLine)?.[1] ?? "";
      const depth: MarkdownHeadingDepth = underline.startsWith("=") ? 1 : 2;
      pushHeading(depth, lineText.trim(), lineOffset + i + 1);
      i += 1;
    }
  }

  return headings;
}

/** Build a hierarchical TOC tree from flat extracted headings. */
export function buildMarkdownTocTree(
  headings: readonly MarkdownHeading[],
): readonly MarkdownTocNode[] {
  if (headings.length === 0) return [];
  const minDepth = headings.reduce(
    (min, item) => (item.depth < min ? item.depth : min),
    headings[0]!.depth,
  );
  const roots: MutableTocNode[] = [];
  const stack: MutableTocNode[] = [];

  for (const heading of headings) {
    const node: MutableTocNode = {
      ...heading,
      indent: Math.max(0, heading.depth - minDepth),
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= node.depth) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      roots.push(node);
    } else {
      parent.children.push(node);
    }
    stack.push(node);
  }

  return roots;
}

/** Filter flat headings case-insensitively by query string. */
export function filterMarkdownHeadings(
  headings: readonly MarkdownHeading[],
  query: string,
): readonly MarkdownHeading[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return headings;
  return headings.filter((heading) => heading.text.toLowerCase().includes(needle));
}

/** Collect top-level rendered heading DOM elements inside `[data-document-markdown]` (excluding blockquotes). */
export function collectRenderedMarkdownHeadings(container: HTMLElement): HTMLElement[] {
  const root = container.querySelector<HTMLElement>("[data-document-markdown]");
  if (root === null) return [];
  const candidates = root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");
  const result: HTMLElement[] = [];
  for (const el of candidates) {
    const quote = el.closest("blockquote");
    if (quote !== null && root.contains(quote)) continue;
    result.push(el);
  }
  return result;
}
