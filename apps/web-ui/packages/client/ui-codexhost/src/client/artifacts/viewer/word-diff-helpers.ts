/** Rich-text Markdown word-level diff (CJK + Latin friendly) and changed-heading helpers. */
import { diffArrays } from "diff";
import {
  extractMarkdownHeadings,
  slugifyHeading,
  stripInlineMarkdown,
  type MarkdownHeading,
  type MarkdownHeadingDepth,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import { normalizeHeadingSlug } from "./viewer-reading-helpers.ts";

export type WordDiffSegmentKind = "equal" | "added" | "removed";

export interface WordDiffSegment {
  readonly kind: WordDiffSegmentKind;
  readonly text: string;
  /** 0-based logical change block index shared by contiguous removed/added segments. */
  readonly changeIndex?: number | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly code?: boolean | undefined;
  readonly href?: string | undefined;
}

export type WordDiffBlockKind =
  | "heading"
  | "code"
  | "blockquote"
  | "paragraph"
  | "bullet_list"
  | "ordered_list"
  | "table"
  | "thematic_break";

export interface WordDiffListItem {
  readonly id: string;
  readonly status: "unchanged" | "modified" | "added" | "removed";
  readonly depth: number;
  readonly segments: readonly WordDiffSegment[];
  readonly firstChangeIndex?: number | undefined;
}

export type WordDiffTableAlign = "left" | "center" | "right" | null;

export interface WordDiffTableCell {
  readonly status: "unchanged" | "modified" | "added" | "removed" | "empty";
  readonly align?: WordDiffTableAlign | undefined;
  readonly segments: readonly WordDiffSegment[];
  readonly firstChangeIndex?: number | undefined;
}

export interface WordDiffTableRow {
  readonly id: string;
  readonly status: "unchanged" | "modified" | "added" | "removed";
  readonly cells: readonly WordDiffTableCell[];
  readonly firstChangeIndex?: number | undefined;
}

export interface WordDiffTable {
  readonly headerRow: WordDiffTableRow;
  readonly bodyRows: readonly WordDiffTableRow[];
}

export interface WordDiffParagraph {
  readonly id: string;
  readonly status: "unchanged" | "modified" | "added" | "removed";
  readonly blockKind: WordDiffBlockKind;
  readonly headingDepth?: MarkdownHeadingDepth | undefined;
  readonly headingId?: string | undefined;
  readonly codeLanguage?: string | undefined;
  readonly orderedStart?: number | undefined;
  readonly segments: readonly WordDiffSegment[];
  readonly items?: readonly WordDiffListItem[] | undefined;
  readonly table?: WordDiffTable | undefined;
  readonly firstChangeIndex?: number | undefined;
}

export interface WordDiffDocument {
  readonly paragraphs: readonly WordDiffParagraph[];
  readonly totalChanges: number;
}

/**
 * Tokenize text so CJK ideographs/kana/hangul diff at character granularity while
 * Latin/alphanumeric words stay whole and whitespace stays intact.
 */
const WORD_TOKEN_RE =
  /\r?\n|[ \t]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}_])+|./gu;

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/u;
const BLOCKQUOTE_LINE_RE = /^[ ]{0,3}>[ ]?/u;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/u;
const BULLET_ITEM_RE = /^([ ]*)([-*+])[ \t]+(.*)$/u;
const ORDERED_ITEM_RE = /^([ ]*)(\d{1,9})([.)])[ \t]+(.*)$/u;
const TABLE_ALIGN_CELL_RE = /^:?-{3,}:?$/u;

export function tokenizeForWordDiff(text: string): string[] {
  return text.length === 0 ? [] : (text.match(WORD_TOKEN_RE) ?? []);
}

/* Inline Markdown parsing + styled-token diff */

interface InlineStyle {
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly code?: boolean | undefined;
  readonly href?: string | undefined;
}

interface InlineSpan extends InlineStyle {
  readonly text: string;
}

interface StyledToken {
  readonly text: string;
  readonly style: InlineStyle;
}

function sameStyle(a: InlineStyle, b: InlineStyle): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.code) === Boolean(b.code) &&
    (a.href ?? undefined) === (b.href ?? undefined)
  );
}

function pickStyle(style: InlineStyle): InlineStyle {
  return {
    ...(style.bold ? { bold: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.code ? { code: true } : {}),
    ...(style.href !== undefined ? { href: style.href } : {}),
  };
}

function makeSegment(
  kind: WordDiffSegmentKind,
  text: string,
  style: InlineStyle,
  changeIndex?: number,
): WordDiffSegment {
  return {
    kind,
    text,
    ...(changeIndex !== undefined ? { changeIndex } : {}),
    ...pickStyle(style),
  };
}

function sanitizeHref(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return undefined;
  if (/^(?:#|\/|\.\.?\/)/u.test(trimmed)) return trimmed;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme === undefined || scheme === "http" || scheme === "https" || scheme === "mailto") {
    return trimmed;
  }
  return undefined;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

function findClosingDelimiter(text: string, start: number, delim: string): number {
  const len = delim.length;
  for (let i = start; i <= text.length - len; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "`") {
      const closeTick = text.indexOf("`", i + 1);
      if (closeTick !== -1) {
        i = closeTick;
        continue;
      }
    }
    if (!text.startsWith(delim, i)) continue;
    const prev = text[i - 1];
    const next = text[i + len];
    if (prev === undefined || /\s/u.test(prev)) continue;
    if (delim[0] === "_" && isWordChar(next)) continue;
    if (len === 1 && text[i + 1] === delim) {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

function pushSpan(out: InlineSpan[], text: string, style: InlineStyle): void {
  if (text.length === 0) return;
  const prev = out[out.length - 1];
  if (prev !== undefined && sameStyle(prev, style)) {
    out[out.length - 1] = { ...prev, text: prev.text + text };
  } else {
    out.push({ text, ...pickStyle(style) });
  }
}

/** Parse inline Markdown (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`) into styled spans. */
export function parseInlineMarkdown(raw: string, inherited: InlineStyle = {}): InlineSpan[] {
  const out: InlineSpan[] = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;

    if (ch === "\\" && i + 1 < raw.length && /[\\`*_{}[\]()#+\-.!~|<>]/u.test(raw[i + 1]!)) {
      pushSpan(out, raw[i + 1]!, inherited);
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickLen = 1;
      while (raw[i + tickLen] === "`") tickLen += 1;
      const ticks = raw.slice(i, i + tickLen);
      const closeIdx = raw.indexOf(ticks, i + tickLen);
      if (closeIdx > i + tickLen) {
        pushSpan(out, raw.slice(i + tickLen, closeIdx), { ...inherited, code: true });
        i = closeIdx + tickLen;
      } else {
        pushSpan(out, ticks, inherited);
        i += tickLen;
      }
      continue;
    }

    if (ch === "[") {
      const closeBracket = raw.indexOf("]", i + 1);
      if (closeBracket > i + 1 && raw[closeBracket + 1] === "(") {
        const closeParen = raw.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const href = sanitizeHref(raw.slice(closeBracket + 2, closeParen));
          const style: InlineStyle = href !== undefined ? { ...inherited, href } : inherited;
          for (const span of parseInlineMarkdown(raw.slice(i + 1, closeBracket), style)) {
            pushSpan(out, span.text, span);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    if ((ch === "*" || ch === "_") && (ch !== "_" || !isWordChar(raw[i - 1]))) {
      let matched = false;
      for (const len of [3, 2, 1] as const) {
        const delim = ch.repeat(len);
        const afterOpen = raw[i + len];
        if (!raw.startsWith(delim, i) || afterOpen === undefined || /\s/u.test(afterOpen)) continue;
        if (len === 1 && raw[i + 1] === ch) continue;
        const closeIdx = findClosingDelimiter(raw, i + len, delim);
        if (closeIdx <= i + len) continue;
        const nextStyle: InlineStyle = {
          ...inherited,
          ...(len >= 2 ? { bold: true } : {}),
          ...(len === 1 || len === 3 ? { italic: true } : {}),
        };
        for (const span of parseInlineMarkdown(raw.slice(i + len, closeIdx), nextStyle)) {
          pushSpan(out, span.text, span);
        }
        i = closeIdx + len;
        matched = true;
        break;
      }
      if (matched) continue;
    }

    pushSpan(out, ch, inherited);
    i += 1;
  }

  return out;
}

function toStyledTokens(raw: string, parseInline: boolean): StyledToken[] {
  if (!parseInline) {
    return tokenizeForWordDiff(raw).map((text) => ({ text, style: {} }));
  }
  const tokens: StyledToken[] = [];
  for (const span of parseInlineMarkdown(raw)) {
    const style = pickStyle(span);
    for (const token of tokenizeForWordDiff(span.text)) {
      tokens.push({ text: token, style });
    }
  }
  return tokens;
}

function buildStaticSegments(
  raw: string,
  kind: WordDiffSegmentKind,
  parseInline: boolean,
  changeIndex?: number,
): readonly WordDiffSegment[] {
  if (!parseInline) return [makeSegment(kind, raw, {}, changeIndex)];
  const spans = parseInlineMarkdown(raw);
  if (spans.length === 0) return raw.length === 0 ? [] : [makeSegment(kind, raw, {}, changeIndex)];
  return spans.map((span) => makeSegment(kind, span.text, span, changeIndex));
}

function pushMergedSegment(
  segments: WordDiffSegment[],
  kind: WordDiffSegmentKind,
  text: string,
  style: InlineStyle,
  changeIndex?: number,
): void {
  if (text.length === 0) return;
  const prev = segments[segments.length - 1];
  if (
    prev !== undefined &&
    prev.kind === kind &&
    prev.changeIndex === changeIndex &&
    sameStyle(prev, style)
  ) {
    segments[segments.length - 1] = makeSegment(kind, prev.text + text, style, changeIndex);
  } else {
    segments.push(makeSegment(kind, text, style, changeIndex));
  }
}

function buildModifiedSegments(
  oldText: string,
  newText: string,
  nextChangeIndex: () => number,
  parseInline: boolean,
): {
  readonly segments: readonly WordDiffSegment[];
  readonly firstChangeIndex?: number | undefined;
} {
  const oldStyled = toStyledTokens(oldText, parseInline);
  const newStyled = toStyledTokens(newText, parseInline);
  const parts = diffArrays(
    oldStyled.map((t) => t.text),
    newStyled.map((t) => t.text),
  );

  const segments: WordDiffSegment[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let activeChange: number | undefined;
  let firstChangeIndex: number | undefined;

  for (const part of parts) {
    const count = part.value.length;
    if (count === 0) continue;

    if (part.added || part.removed) {
      const slice = part.added
        ? newStyled.slice(newCursor, (newCursor += count))
        : oldStyled.slice(oldCursor, (oldCursor += count));
      if (activeChange === undefined) {
        activeChange = nextChangeIndex();
        if (firstChangeIndex === undefined) firstChangeIndex = activeChange;
      }
      const kind: WordDiffSegmentKind = part.added ? "added" : "removed";
      for (const token of slice) {
        pushMergedSegment(segments, kind, token.text, token.style, activeChange);
      }
    } else {
      const slice = newStyled.slice(newCursor, newCursor + count);
      oldCursor += count;
      newCursor += count;
      if (part.value.join("").trim().length > 0) activeChange = undefined;
      for (const token of slice) pushMergedSegment(segments, "equal", token.text, token.style);
    }
  }

  return { segments, firstChangeIndex };
}

/* GFM table & semantic Markdown block parser */

function parseTableRowCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "`") {
      inCode = !inCode;
      current += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparatorLine(line: string): WordDiffTableAlign[] | null {
  if (!line.includes("|")) return null;
  const cells = parseTableRowCells(line);
  if (cells.length === 0) return null;
  const aligns: WordDiffTableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_ALIGN_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return aligns;
}

function isTableHeaderPair(headerLine: string, separatorLine: string | undefined): boolean {
  if (separatorLine === undefined || !headerLine.includes("|")) return false;
  const aligns = parseTableSeparatorLine(separatorLine);
  if (aligns === null) return false;
  const headers = parseTableRowCells(headerLine);
  return headers.length > 0 && aligns.length === headers.length;
}

interface ParsedListItem {
  readonly text: string;
  readonly depth: number;
}

interface ParsedTable {
  readonly headers: readonly string[];
  readonly aligns: readonly WordDiffTableAlign[];
  readonly rows: readonly (readonly string[])[];
}

interface ParsedBlock {
  readonly blockKind: WordDiffBlockKind;
  readonly headingDepth?: MarkdownHeadingDepth | undefined;
  readonly headingId?: string | undefined;
  readonly codeLanguage?: string | undefined;
  readonly orderedStart?: number | undefined;
  readonly displayText: string;
  readonly items?: readonly ParsedListItem[] | undefined;
  readonly table?: ParsedTable | undefined;
  readonly canonicalKey: string;
  readonly similarityText: string;
}

function isListStart(line: string): "bullet_list" | "ordered_list" | null {
  if (THEMATIC_BREAK_RE.test(line)) return null;
  if (BULLET_ITEM_RE.test(line)) return "bullet_list";
  if (ORDERED_ITEM_RE.test(line)) return "ordered_list";
  return null;
}

function startsSpecialBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  return (
    line.trim().length === 0 ||
    FENCE_OPEN_RE.test(line) ||
    ATX_HEADING_RE.test(line) ||
    THEMATIC_BREAK_RE.test(line) ||
    BLOCKQUOTE_LINE_RE.test(line) ||
    isListStart(line) !== null ||
    isTableHeaderPair(line, lines[index + 1])
  );
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.replace(/^[ ]{0,3}/u, "");
  return (
    trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
    new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`, "u").test(trimmed)
  );
}

function parseMarkdownBlocks(rawText: string): ParsedBlock[] {
  const normalized = rawText.replace(/\r\n?/gu, "\n");
  if (normalized.trim().length === 0) return [];

  const lines = normalized.split("\n");
  const blocks: ParsedBlock[] = [];
  const seenSlugs = new Map<string, number>();

  const nextHeadingId = (rawTitle: string): string => {
    const base = slugifyHeading(stripInlineMarkdown(rawTitle));
    const count = (seenSlugs.get(base) ?? 0) + 1;
    seenSlugs.set(base, count);
    return count === 1 ? base : `${base}-${count}`;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      const info = fenceMatch[2] ?? "";
      if (marker[0] === "~" || !info.includes("`")) {
        const fenceChar = marker[0]!;
        const fenceLen = marker.length;
        const language = info.trim().split(/\s+/u)[0] ?? "";
        const bodyLines: string[] = [];
        i += 1;
        while (i < lines.length) {
          const cur = lines[i]!;
          i += 1;
          if (isClosingFence(cur, fenceChar, fenceLen)) break;
          bodyLines.push(cur);
        }
        const codeText = bodyLines.join("\n");
        blocks.push({
          blockKind: "code",
          ...(language.length > 0 ? { codeLanguage: language } : {}),
          displayText: codeText,
          canonicalKey: `code:${language}\n${codeText}`,
          similarityText: codeText,
        });
        continue;
      }
    }

    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch !== null) {
      const depth = headingMatch[1]!.length as MarkdownHeadingDepth;
      const title = headingMatch[2]!.trim();
      blocks.push({
        blockKind: "heading",
        headingDepth: depth,
        headingId: nextHeadingId(title),
        displayText: title,
        canonicalKey: `h${depth}:${title}`,
        similarityText: stripInlineMarkdown(title),
      });
      i += 1;
      continue;
    }

    if (THEMATIC_BREAK_RE.test(line)) {
      blocks.push({
        blockKind: "thematic_break",
        displayText: "",
        canonicalKey: "hr",
        similarityText: "",
      });
      i += 1;
      continue;
    }

    if (isTableHeaderPair(line, lines[i + 1])) {
      const headers = parseTableRowCells(line);
      const aligns = parseTableSeparatorLine(lines[i + 1]!) ?? headers.map(() => null);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (
          rowLine.trim().length === 0 ||
          !rowLine.includes("|") ||
          FENCE_OPEN_RE.test(rowLine) ||
          ATX_HEADING_RE.test(rowLine) ||
          THEMATIC_BREAK_RE.test(rowLine) ||
          BLOCKQUOTE_LINE_RE.test(rowLine)
        ) {
          break;
        }
        const cells = parseTableRowCells(rowLine);
        while (cells.length < headers.length) cells.push("");
        rows.push(cells.slice(0, headers.length));
        i += 1;
      }
      blocks.push({
        blockKind: "table",
        displayText: "",
        table: { headers, aligns, rows },
        canonicalKey: `table:${[headers, ...rows].map((r) => r.join("\u001f")).join("\u001e")}`,
        similarityText: [headers, ...rows]
          .flat()
          .map((c) => stripInlineMarkdown(c))
          .join(" "),
      });
      continue;
    }

    if (BLOCKQUOTE_LINE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_LINE_RE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(BLOCKQUOTE_LINE_RE, ""));
        i += 1;
      }
      const text = quoteLines.join("\n").trim();
      blocks.push({
        blockKind: "blockquote",
        displayText: text,
        canonicalKey: `blockquote:${text}`,
        similarityText: stripInlineMarkdown(text),
      });
      continue;
    }

    const listKind = isListStart(line);
    if (listKind !== null) {
      const items: { text: string; depth: number }[] = [];
      let orderedStart: number | undefined;
      while (i < lines.length && lines[i]!.trim().length > 0) {
        const cur = lines[i]!;
        const match =
          listKind === "bullet_list" ? BULLET_ITEM_RE.exec(cur) : ORDERED_ITEM_RE.exec(cur);
        if (match !== null) {
          if (listKind === "ordered_list" && orderedStart === undefined) {
            const parsedNum = Number.parseInt(match[2]!, 10);
            if (Number.isFinite(parsedNum) && parsedNum > 1) orderedStart = parsedNum;
          }
          const textGroup = listKind === "bullet_list" ? match[3]! : match[4]!;
          items.push({
            text: textGroup.trim(),
            depth: Math.min(3, Math.floor(match[1]!.length / 2)),
          });
          i += 1;
        } else if (/^[ \t]+/u.test(cur) && items.length > 0 && isListStart(cur) === null) {
          items[items.length - 1]!.text = `${items[items.length - 1]!.text} ${cur.trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({
        blockKind: listKind,
        ...(orderedStart !== undefined ? { orderedStart } : {}),
        displayText: items.map((it) => it.text).join("\n"),
        items,
        canonicalKey: `${listKind}:${items.map((it) => `${it.depth}:${it.text}`).join("\u001e")}`,
        similarityText: items.map((it) => stripInlineMarkdown(it.text)).join("\n"),
      });
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !startsSpecialBlock(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    const text = paraLines.join("\n").trim();
    blocks.push({
      blockKind: "paragraph",
      displayText: text,
      canonicalKey: `p:${text}`,
      similarityText: stripInlineMarkdown(text),
    });
  }

  return blocks;
}

/* Similarity alignment (blocks, list items, table columns & rows) */

function tokenSimilarity(oldText: string, newText: string): number {
  const oldTokens = tokenizeForWordDiff(oldText).filter((t) => t.trim().length > 0);
  const newTokens = tokenizeForWordDiff(newText).filter((t) => t.trim().length > 0);
  if (oldTokens.length === 0 || newTokens.length === 0) return 0;

  const counts = new Map<string, number>();
  for (const token of oldTokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  let shared = 0;
  for (const token of newTokens) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      shared += 1;
      counts.set(token, remaining - 1);
    }
  }
  return (2 * shared) / (oldTokens.length + newTokens.length);
}

type AlignedOp<T> =
  | { readonly kind: "modified"; readonly oldItem: T; readonly newItem: T }
  | { readonly kind: "removed"; readonly oldItem: T }
  | { readonly kind: "added"; readonly newItem: T };

const MIN_PAIR_SIMILARITY = 0.25;
const MAX_DP_CELLS = 400;

function alignSequences<T>(
  removedItems: readonly T[],
  addedItems: readonly T[],
  getText: (item: T) => string,
  canPair: (oldItem: T, newItem: T) => boolean = () => true,
  minSimilarity = MIN_PAIR_SIMILARITY,
  requireSimilarityForSinglePair = false,
): AlignedOp<T>[] {
  const rLen = removedItems.length;
  const aLen = addedItems.length;

  if (rLen === 1 && aLen === 1) {
    const oldItem = removedItems[0]!;
    const newItem = addedItems[0]!;
    const passesSim =
      !requireSimilarityForSinglePair ||
      tokenSimilarity(getText(oldItem), getText(newItem)) >= minSimilarity;
    return canPair(oldItem, newItem) && passesSim
      ? [{ kind: "modified", oldItem, newItem }]
      : [
          { kind: "removed", oldItem },
          { kind: "added", newItem },
        ];
  }

  if (rLen * aLen > MAX_DP_CELLS) {
    const ops: AlignedOp<T>[] = [];
    const paired = Math.min(rLen, aLen);
    for (let i = 0; i < paired; i += 1) {
      const oldItem = removedItems[i]!;
      const newItem = addedItems[i]!;
      if (canPair(oldItem, newItem)) ops.push({ kind: "modified", oldItem, newItem });
      else ops.push({ kind: "removed", oldItem }, { kind: "added", newItem });
    }
    for (let i = paired; i < rLen; i += 1) ops.push({ kind: "removed", oldItem: removedItems[i]! });
    for (let i = paired; i < aLen; i += 1) ops.push({ kind: "added", newItem: addedItems[i]! });
    return ops;
  }

  const dp = Array.from({ length: rLen + 1 }, () => new Array<number>(aLen + 1).fill(0));
  const choice = Array.from({ length: rLen + 1 }, () => new Uint8Array(aLen + 1));

  for (let i = rLen - 1; i >= 0; i -= 1) {
    for (let j = aLen - 1; j >= 0; j -= 1) {
      let best = dp[i + 1]![j]!;
      let move = 1;
      if (dp[i]![j + 1]! > best) {
        best = dp[i]![j + 1]!;
        move = 2;
      }
      if (canPair(removedItems[i]!, addedItems[j]!)) {
        const sim = tokenSimilarity(getText(removedItems[i]!), getText(addedItems[j]!));
        if (sim >= minSimilarity && sim + dp[i + 1]![j + 1]! >= best) {
          best = sim + dp[i + 1]![j + 1]!;
          move = 3;
        }
      }
      dp[i]![j] = best;
      choice[i]![j] = move;
    }
  }

  const ops: AlignedOp<T>[] = [];
  let i = 0;
  let j = 0;
  while (i < rLen || j < aLen) {
    if (i < rLen && j < aLen) {
      const move = choice[i]![j]!;
      if (move === 3)
        ops.push({ kind: "modified", oldItem: removedItems[i++]!, newItem: addedItems[j++]! });
      else if (move === 1) ops.push({ kind: "removed", oldItem: removedItems[i++]! });
      else ops.push({ kind: "added", newItem: addedItems[j++]! });
    } else if (i < rLen) {
      ops.push({ kind: "removed", oldItem: removedItems[i++]! });
    } else {
      ops.push({ kind: "added", newItem: addedItems[j++]! });
    }
  }
  return ops;
}

function canPairBlocks(a: ParsedBlock, b: ParsedBlock): boolean {
  return (
    a.blockKind === b.blockKind ||
    (a.blockKind === "bullet_list" && b.blockKind === "ordered_list") ||
    (a.blockKind === "ordered_list" && b.blockKind === "bullet_list")
  );
}

/* List diffing */

function buildListDiff(
  oldItems: readonly ParsedListItem[],
  newItems: readonly ParsedListItem[],
  blockId: string,
  nextChangeIndex: () => number,
): { readonly items: readonly WordDiffListItem[]; readonly firstChangeIndex?: number | undefined } {
  const parts = diffArrays(
    oldItems.map((it) => it.text),
    newItems.map((it) => it.text),
  );
  const result: WordDiffListItem[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let firstChangeIndex: number | undefined;
  let idx = 0;

  while (idx < parts.length) {
    const part = parts[idx]!;
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k += 1) {
        const item = newItems[newCursor + k]!;
        result.push({
          id: `${blockId}-li-${result.length}`,
          status: "unchanged",
          depth: item.depth,
          segments: buildStaticSegments(item.text, "equal", true),
        });
      }
      oldCursor += part.value.length;
      newCursor += part.value.length;
      idx += 1;
      continue;
    }

    const removedSlice: ParsedListItem[] = [];
    const addedSlice: ParsedListItem[] = [];
    while (idx < parts.length && (parts[idx]!.removed || parts[idx]!.added)) {
      const cur = parts[idx]!;
      if (cur.removed)
        removedSlice.push(...oldItems.slice(oldCursor, (oldCursor += cur.value.length)));
      else addedSlice.push(...newItems.slice(newCursor, (newCursor += cur.value.length)));
      idx += 1;
    }

    for (const op of alignSequences(removedSlice, addedSlice, (it) =>
      stripInlineMarkdown(it.text),
    )) {
      if (op.kind === "modified") {
        const mod = buildModifiedSegments(op.oldItem.text, op.newItem.text, nextChangeIndex, true);
        firstChangeIndex ??= mod.firstChangeIndex;
        result.push({
          id: `${blockId}-li-${result.length}`,
          status: mod.firstChangeIndex !== undefined ? "modified" : "unchanged",
          depth: op.newItem.depth,
          segments: mod.segments,
          ...(mod.firstChangeIndex !== undefined ? { firstChangeIndex: mod.firstChangeIndex } : {}),
        });
      } else {
        const changeIndex = nextChangeIndex();
        firstChangeIndex ??= changeIndex;
        const item = op.kind === "removed" ? op.oldItem : op.newItem;
        result.push({
          id: `${blockId}-li-${result.length}`,
          status: op.kind,
          depth: item.depth,
          segments: buildStaticSegments(item.text, op.kind, true, changeIndex),
          firstChangeIndex: changeIndex,
        });
      }
    }
  }

  return { items: result, firstChangeIndex };
}

/* GFM Table diffing (column-aware + shared-column row alignment + cell word diff) */

interface AlignedColumn {
  readonly kind: "matched" | "added" | "removed";
  readonly oldIndex?: number | undefined;
  readonly newIndex?: number | undefined;
  readonly align: WordDiffTableAlign;
}

function alignTableColumns(oldTable: ParsedTable, newTable: ParsedTable): AlignedColumn[] {
  const oldNorm = oldTable.headers.map((h) => stripInlineMarkdown(h).trim());
  const newNorm = newTable.headers.map((h) => stripInlineMarkdown(h).trim());
  const parts = diffArrays(oldNorm, newNorm);
  const columns: AlignedColumn[] = [];
  let oldIdx = 0;
  let newIdx = 0;
  let p = 0;

  while (p < parts.length) {
    const part = parts[p]!;
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k += 1) {
        columns.push({
          kind: "matched",
          oldIndex: oldIdx + k,
          newIndex: newIdx + k,
          align: newTable.aligns[newIdx + k] ?? oldTable.aligns[oldIdx + k] ?? null,
        });
      }
      oldIdx += part.value.length;
      newIdx += part.value.length;
      p += 1;
      continue;
    }

    const removedCols: { index: number; label: string }[] = [];
    const addedCols: { index: number; label: string }[] = [];
    while (p < parts.length && (parts[p]!.removed || parts[p]!.added)) {
      const cur = parts[p]!;
      if (cur.removed) {
        for (let k = 0; k < cur.value.length; k += 1) {
          removedCols.push({ index: oldIdx + k, label: oldNorm[oldIdx + k] ?? "" });
        }
        oldIdx += cur.value.length;
      } else {
        for (let k = 0; k < cur.value.length; k += 1) {
          addedCols.push({ index: newIdx + k, label: newNorm[newIdx + k] ?? "" });
        }
        newIdx += cur.value.length;
      }
      p += 1;
    }

    for (const op of alignSequences(
      removedCols,
      addedCols,
      (c) => c.label,
      () => true,
      0.2,
      true,
    )) {
      if (op.kind === "modified") {
        columns.push({
          kind: "matched",
          oldIndex: op.oldItem.index,
          newIndex: op.newItem.index,
          align: newTable.aligns[op.newItem.index] ?? oldTable.aligns[op.oldItem.index] ?? null,
        });
      } else if (op.kind === "removed") {
        columns.push({
          kind: "removed",
          oldIndex: op.oldItem.index,
          align: oldTable.aligns[op.oldItem.index] ?? null,
        });
      } else {
        columns.push({
          kind: "added",
          newIndex: op.newItem.index,
          align: newTable.aligns[op.newItem.index] ?? null,
        });
      }
    }
  }

  return columns;
}

function buildStaticTable(
  table: ParsedTable,
  blockId: string,
  status: "unchanged" | "added" | "removed",
  changeIndex?: number,
): WordDiffTable {
  const segKind: WordDiffSegmentKind = status === "unchanged" ? "equal" : status;
  const mapRow = (cells: readonly string[], rowId: string): WordDiffTableRow => ({
    id: rowId,
    status,
    ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
    cells: cells.map((text, colIdx) => ({
      status,
      align: table.aligns[colIdx] ?? null,
      segments: buildStaticSegments(text, segKind, true, changeIndex),
      ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
    })),
  });
  return {
    headerRow: mapRow(table.headers, `${blockId}-tr-head`),
    bodyRows: table.rows.map((row, idx) => mapRow(row, `${blockId}-tr-${idx}`)),
  };
}

function buildModifiedTableRow(
  oldCells: readonly string[],
  newCells: readonly string[],
  columns: readonly AlignedColumn[],
  rowId: string,
  nextChangeIndex: () => number,
): WordDiffTableRow {
  const cells: WordDiffTableCell[] = [];
  let rowFirstChange: number | undefined;
  let rowChanged = false;

  for (const col of columns) {
    if (col.kind === "added" || col.kind === "removed") {
      const text =
        col.kind === "added" ? (newCells[col.newIndex!] ?? "") : (oldCells[col.oldIndex!] ?? "");
      rowChanged = true;
      if (text.length > 0) {
        const changeIndex = nextChangeIndex();
        rowFirstChange ??= changeIndex;
        cells.push({
          status: col.kind,
          align: col.align,
          segments: buildStaticSegments(text, col.kind, true, changeIndex),
          firstChangeIndex: changeIndex,
        });
      } else {
        cells.push({ status: col.kind, align: col.align, segments: [] });
      }
      continue;
    }

    const left = oldCells[col.oldIndex!] ?? "";
    const right = newCells[col.newIndex!] ?? "";
    if (left === right) {
      cells.push({
        status: "unchanged",
        align: col.align,
        segments: buildStaticSegments(right, "equal", true),
      });
    } else {
      const mod = buildModifiedSegments(left, right, nextChangeIndex, true);
      if (mod.firstChangeIndex !== undefined) {
        rowFirstChange ??= mod.firstChangeIndex;
        rowChanged = true;
      }
      cells.push({
        status: mod.firstChangeIndex !== undefined ? "modified" : "unchanged",
        align: col.align,
        segments: mod.segments,
        ...(mod.firstChangeIndex !== undefined ? { firstChangeIndex: mod.firstChangeIndex } : {}),
      });
    }
  }

  return {
    id: rowId,
    status: rowChanged ? "modified" : "unchanged",
    cells,
    ...(rowFirstChange !== undefined ? { firstChangeIndex: rowFirstChange } : {}),
  };
}

function buildWholeRowChange(
  sourceCells: readonly string[],
  columns: readonly AlignedColumn[],
  rowId: string,
  kind: "added" | "removed",
  nextChangeIndex: () => number,
): WordDiffTableRow {
  const changeIndex = nextChangeIndex();
  const cells: WordDiffTableCell[] = columns.map((col) => {
    const colIndex = kind === "added" ? col.newIndex : col.oldIndex;
    const isIncompatible = kind === "added" ? col.kind === "removed" : col.kind === "added";
    if (isIncompatible || colIndex === undefined) {
      return { status: "empty", align: col.align, segments: [] };
    }
    return {
      status: kind,
      align: col.align,
      segments: buildStaticSegments(sourceCells[colIndex] ?? "", kind, true, changeIndex),
      firstChangeIndex: changeIndex,
    };
  });
  return { id: rowId, status: kind, cells, firstChangeIndex: changeIndex };
}

function buildTableDiff(
  oldTable: ParsedTable,
  newTable: ParsedTable,
  blockId: string,
  nextChangeIndex: () => number,
): {
  readonly table: WordDiffTable;
  readonly firstChangeIndex?: number | undefined;
  readonly hasChanges: boolean;
} {
  const columns = alignTableColumns(oldTable, newTable);
  const headerRow = buildModifiedTableRow(
    oldTable.headers,
    newTable.headers,
    columns,
    `${blockId}-tr-head`,
    nextChangeIndex,
  );

  const matchedCols = columns.filter((c) => c.kind === "matched");
  const rowKey = (row: readonly string[], side: "old" | "new"): string =>
    matchedCols.length > 0
      ? matchedCols
          .map((c) =>
            stripInlineMarkdown(row[(side === "old" ? c.oldIndex : c.newIndex)!] ?? "").trim(),
          )
          .join("\u001f")
      : row.map((cell) => stripInlineMarkdown(cell).trim()).join("\u001f");

  const rowDiff = diffArrays(
    oldTable.rows.map((r) => rowKey(r, "old")),
    newTable.rows.map((r) => rowKey(r, "new")),
  );

  const bodyRows: WordDiffTableRow[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let p = 0;

  while (p < rowDiff.length) {
    const part = rowDiff[p]!;
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k += 1) {
        bodyRows.push(
          buildModifiedTableRow(
            oldTable.rows[oldCursor + k]!,
            newTable.rows[newCursor + k]!,
            columns,
            `${blockId}-tr-${bodyRows.length}`,
            nextChangeIndex,
          ),
        );
      }
      oldCursor += part.value.length;
      newCursor += part.value.length;
      p += 1;
      continue;
    }

    const removedRows: { cells: readonly string[]; keyText: string }[] = [];
    const addedRows: { cells: readonly string[]; keyText: string }[] = [];
    while (p < rowDiff.length && (rowDiff[p]!.removed || rowDiff[p]!.added)) {
      const cur = rowDiff[p]!;
      if (cur.removed) {
        for (const r of oldTable.rows.slice(oldCursor, (oldCursor += cur.value.length))) {
          removedRows.push({ cells: r, keyText: rowKey(r, "old").replaceAll("\u001f", " ") });
        }
      } else {
        for (const r of newTable.rows.slice(newCursor, (newCursor += cur.value.length))) {
          addedRows.push({ cells: r, keyText: rowKey(r, "new").replaceAll("\u001f", " ") });
        }
      }
      p += 1;
    }

    for (const op of alignSequences(
      removedRows,
      addedRows,
      (item) => item.keyText,
      () => true,
      MIN_PAIR_SIMILARITY,
      true,
    )) {
      const rowId = `${blockId}-tr-${bodyRows.length}`;
      if (op.kind === "modified") {
        bodyRows.push(
          buildModifiedTableRow(
            op.oldItem.cells,
            op.newItem.cells,
            columns,
            rowId,
            nextChangeIndex,
          ),
        );
      } else {
        const cells = op.kind === "removed" ? op.oldItem.cells : op.newItem.cells;
        bodyRows.push(buildWholeRowChange(cells, columns, rowId, op.kind, nextChangeIndex));
      }
    }
  }

  let firstChangeIndex = headerRow.firstChangeIndex;
  for (const row of bodyRows) firstChangeIndex ??= row.firstChangeIndex;
  const hasChanges =
    headerRow.status !== "unchanged" || bodyRows.some((row) => row.status !== "unchanged");

  return { table: { headerRow, bodyRows }, firstChangeIndex, hasChanges };
}

/* Top-level rich-text word diff builder */

function buildStaticParagraph(
  block: ParsedBlock,
  id: string,
  status: "unchanged" | "added" | "removed",
  allocateChangeIndex: () => number,
): WordDiffParagraph {
  const changeIndex = status === "unchanged" ? undefined : allocateChangeIndex();
  const segKind: WordDiffSegmentKind = status === "unchanged" ? "equal" : status;

  if (block.blockKind === "table" && block.table !== undefined) {
    return {
      id,
      status,
      blockKind: "table",
      segments: [],
      table: buildStaticTable(block.table, id, status, changeIndex),
      ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
    };
  }

  if (
    (block.blockKind === "bullet_list" || block.blockKind === "ordered_list") &&
    block.items !== undefined
  ) {
    return {
      id,
      status,
      blockKind: block.blockKind,
      ...(block.orderedStart !== undefined ? { orderedStart: block.orderedStart } : {}),
      segments: [],
      items: block.items.map((item, idx) => ({
        id: `${id}-li-${idx}`,
        status,
        depth: item.depth,
        segments: buildStaticSegments(item.text, segKind, true, changeIndex),
        ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
      })),
      ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
    };
  }

  if (block.blockKind === "thematic_break") {
    return {
      id,
      status,
      blockKind: "thematic_break",
      segments: [],
      ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
    };
  }

  return {
    id,
    status,
    blockKind: block.blockKind,
    ...(block.headingDepth !== undefined ? { headingDepth: block.headingDepth } : {}),
    ...(block.headingId !== undefined ? { headingId: block.headingId } : {}),
    ...(block.codeLanguage !== undefined ? { codeLanguage: block.codeLanguage } : {}),
    segments: buildStaticSegments(
      block.displayText,
      segKind,
      block.blockKind !== "code",
      changeIndex,
    ),
    ...(changeIndex !== undefined ? { firstChangeIndex: changeIndex } : {}),
  };
}

/**
 * Build rich-text paragraph/table/list word-level diffs with sequential logical change
 * indices (`0..totalChanges-1`) suitable for editorial review and next/prev change stepping.
 */
export function buildWordDiffParagraphs(oldText: string, newText: string): WordDiffDocument {
  const oldBlocks = parseMarkdownBlocks(oldText);
  const newBlocks = parseMarkdownBlocks(newText);
  if (oldBlocks.length === 0 && newBlocks.length === 0) return { paragraphs: [], totalChanges: 0 };

  const blockDiff = diffArrays(
    oldBlocks.map((b) => b.canonicalKey),
    newBlocks.map((b) => b.canonicalKey),
  );
  const paragraphs: WordDiffParagraph[] = [];
  let changeCounter = 0;
  const allocateChangeIndex = (): number => changeCounter++;

  let oldCursor = 0;
  let newCursor = 0;
  let idx = 0;

  while (idx < blockDiff.length) {
    const part = blockDiff[idx]!;
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k += 1) {
        paragraphs.push(
          buildStaticParagraph(
            newBlocks[newCursor + k]!,
            `p-${paragraphs.length}`,
            "unchanged",
            allocateChangeIndex,
          ),
        );
      }
      oldCursor += part.value.length;
      newCursor += part.value.length;
      idx += 1;
      continue;
    }

    const removedBlocks: ParsedBlock[] = [];
    const addedBlocks: ParsedBlock[] = [];
    while (idx < blockDiff.length && (blockDiff[idx]!.removed || blockDiff[idx]!.added)) {
      const cur = blockDiff[idx]!;
      if (cur.removed)
        removedBlocks.push(...oldBlocks.slice(oldCursor, (oldCursor += cur.value.length)));
      else addedBlocks.push(...newBlocks.slice(newCursor, (newCursor += cur.value.length)));
      idx += 1;
    }

    for (const op of alignSequences(
      removedBlocks,
      addedBlocks,
      (b) => b.similarityText,
      canPairBlocks,
    )) {
      const id = `p-${paragraphs.length}`;
      if (op.kind !== "modified") {
        paragraphs.push(
          buildStaticParagraph(
            op.kind === "removed" ? op.oldItem : op.newItem,
            id,
            op.kind,
            allocateChangeIndex,
          ),
        );
        continue;
      }

      const { oldItem, newItem } = op;
      if (
        oldItem.blockKind === "table" &&
        newItem.blockKind === "table" &&
        oldItem.table &&
        newItem.table
      ) {
        const diffed = buildTableDiff(oldItem.table, newItem.table, id, allocateChangeIndex);
        paragraphs.push({
          id,
          status: diffed.hasChanges ? "modified" : "unchanged",
          blockKind: "table",
          segments: [],
          table: diffed.table,
          ...(diffed.firstChangeIndex !== undefined
            ? { firstChangeIndex: diffed.firstChangeIndex }
            : {}),
        });
        continue;
      }

      if (
        (oldItem.blockKind === "bullet_list" || oldItem.blockKind === "ordered_list") &&
        (newItem.blockKind === "bullet_list" || newItem.blockKind === "ordered_list") &&
        oldItem.items &&
        newItem.items
      ) {
        const diffed = buildListDiff(oldItem.items, newItem.items, id, allocateChangeIndex);
        paragraphs.push({
          id,
          status: diffed.firstChangeIndex !== undefined ? "modified" : "unchanged",
          blockKind: newItem.blockKind,
          ...(newItem.orderedStart !== undefined ? { orderedStart: newItem.orderedStart } : {}),
          segments: [],
          items: diffed.items,
          ...(diffed.firstChangeIndex !== undefined
            ? { firstChangeIndex: diffed.firstChangeIndex }
            : {}),
        });
        continue;
      }

      const { segments, firstChangeIndex } = buildModifiedSegments(
        oldItem.displayText,
        newItem.displayText,
        allocateChangeIndex,
        newItem.blockKind !== "code",
      );
      paragraphs.push({
        id,
        status: firstChangeIndex !== undefined ? "modified" : "unchanged",
        blockKind: newItem.blockKind,
        ...(newItem.headingDepth !== undefined ? { headingDepth: newItem.headingDepth } : {}),
        ...(newItem.headingId !== undefined ? { headingId: newItem.headingId } : {}),
        ...(newItem.codeLanguage !== undefined ? { codeLanguage: newItem.codeLanguage } : {}),
        segments,
        ...(firstChangeIndex !== undefined ? { firstChangeIndex } : {}),
      });
    }
  }

  return { paragraphs, totalChanges: changeCounter };
}

/* Section-level changed heading detection */

function buildSectionMap(
  markdown: string,
  extractedHeadings?: readonly MarkdownHeading[],
): Map<string, string> {
  const headings = extractedHeadings ?? extractMarkdownHeadings(markdown);
  const map = new Map<string, string>();
  if (headings.length === 0) return map;

  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i]!;
    const startLine = Math.max(0, heading.line - 1);
    let endLine = lines.length;
    for (let j = i + 1; j < headings.length; j += 1) {
      if (headings[j]!.depth <= heading.depth) {
        endLine = Math.max(startLine, headings[j]!.line - 1);
        break;
      }
    }
    map.set(normalizeHeadingSlug(heading.id), lines.slice(startLine, endLine).join("\n").trim());
  }
  return map;
}

/**
 * Compare sections between `oldText` and `newText` (each spanning from its heading line
 * up to the next heading of the same or higher level) and return normalized heading slugs
 * whose sections were added or modified.
 */
export function collectChangedHeadingIds(
  oldText: string,
  newText: string,
  headings: readonly MarkdownHeading[],
): ReadonlySet<string> {
  if (headings.length === 0 || oldText === newText) return new Set<string>();

  const oldSections = buildSectionMap(oldText);
  const newExtracted = extractMarkdownHeadings(newText);
  const newSections =
    newExtracted.length > 0
      ? buildSectionMap(newText, newExtracted)
      : buildSectionMap(newText, headings);

  const changed = new Set<string>();
  for (const heading of headings) {
    const slug = normalizeHeadingSlug(heading.id);
    const nextSection = newSections.get(slug);
    const prevSection = oldSections.get(slug);
    if (prevSection === undefined || nextSection === undefined || prevSection !== nextSection) {
      changed.add(slug);
    }
  }
  return changed;
}
