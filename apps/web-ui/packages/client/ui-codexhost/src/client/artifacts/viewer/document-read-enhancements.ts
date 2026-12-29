/**
 * Self-contained DOM reading-mode enhancement engine for rendered artifact documents:
 * 1. Upgrades GFM Alerts and Chinese/English/Emoji semantic blockquotes into subtle callout cards.
 * 2. Marks blocks added or modified relative to the previous version with a refined left gutter
 *    indicator bar and appends lightweight `vN` micro-badges to affected headings.
 *
 * Safe to compose with `applyDocumentAnnotationHighlights` without disturbing `<mark>` nodes,
 * and returns an idempotent `cleanup()` callback that restores the original DOM cleanly.
 */
import { stripInlineMarkdown } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import css from "./document-read-enhancements.module.css";

export type CalloutTone = "info" | "tip" | "important" | "warn" | "danger";

export interface DocumentReadEnhancementsOptions {
  readonly activeVersion?: number | undefined;
  readonly oldText?: string | null | undefined;
  readonly newText?: string | null | undefined;
}

export interface CalloutClassification {
  readonly tone: CalloutTone;
  readonly label: string;
  readonly stripPrefixLength: number;
}

/* -------------------------------------------------------------------------- */
/*  Capability A: GFM Alert & Chinese/English/Emoji semantic callout matcher  */
/* -------------------------------------------------------------------------- */

const GFM_ALERT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/iu;

const GFM_ALERT_MAP: Readonly<
  Record<string, { readonly tone: CalloutTone; readonly label: string }>
> = {
  NOTE: { tone: "info", label: "Note" },
  TIP: { tone: "tip", label: "Tip" },
  IMPORTANT: { tone: "important", label: "Important" },
  WARNING: { tone: "warn", label: "Warning" },
  CAUTION: { tone: "danger", label: "Caution" },
};

const EMOJI_PREFIX_RE = /^(💡|✅|📌|ℹ️?|⚠️?|❗|🚨)[ \t]*/u;

const EMOJI_TONE_MAP: Readonly<
  Record<string, { readonly tone: CalloutTone; readonly label: string }>
> = {
  "💡": { tone: "tip", label: "Tip" },
  "✅": { tone: "tip", label: "Tip" },
  "📌": { tone: "info", label: "Info" },
  ℹ: { tone: "info", label: "Info" },
  ℹ️: { tone: "info", label: "Info" },
  "⚠": { tone: "warn", label: "Warning" },
  "⚠️": { tone: "warn", label: "Warning" },
  "❗": { tone: "danger", label: "Caution" },
  "🚨": { tone: "danger", label: "Caution" },
};

const KEYWORD_TONE_RULES: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly tone: CalloutTone;
}> = [
  {
    pattern: /^(出行提示|小贴士|贴士|提示|建议|推荐|pro\s+tip|tip)\s*[:：]/iu,
    tone: "tip",
  },
  {
    pattern: /^(重点|说明|备注|信息|note|info)\s*[:：]/iu,
    tone: "info",
  },
  {
    pattern: /^(重要|核心|关键|important)\s*[:：]/iu,
    tone: "important",
  },
  {
    pattern: /^(注意事项|注意|提醒|当心|warning|warn)\s*[:：]/iu,
    tone: "warn",
  },
  {
    pattern: /^(小心|警告|危险|严禁|禁止|caution|danger)\s*[:：]/iu,
    tone: "danger",
  },
];

const CALLOUT_TONE_CLASS: Readonly<Record<CalloutTone, string>> = {
  info: css.calloutInfo,
  tip: css.calloutTip,
  important: css.calloutImportant,
  warn: css.calloutWarn,
  danger: css.calloutDanger,
};

function matchKeywordPrefix(
  trimmed: string,
): { readonly tone: CalloutTone; readonly label: string } | null {
  for (const rule of KEYWORD_TONE_RULES) {
    const match = rule.pattern.exec(trimmed);
    if (match !== null && match[1] !== undefined) {
      return { tone: rule.tone, label: match[1] };
    }
  }
  return null;
}

/**
 * Classifies the leading text of a blockquote as a GFM alert or semantic callout.
 * - GFM `[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` markers return a
 *   positive `stripPrefixLength` so the raw bracket token can be replaced with a clean header.
 * - Natural Chinese/English/Emoji prefixes return `stripPrefixLength: 0` so user prose is never
 *   swallowed.
 */
export function classifyBlockquoteCallout(text: string): CalloutClassification | null {
  if (text.length === 0) return null;

  const gfmMatch = GFM_ALERT_RE.exec(text);
  if (gfmMatch !== null && gfmMatch[1] !== undefined) {
    const meta = GFM_ALERT_MAP[gfmMatch[1].toUpperCase()];
    if (meta !== undefined) {
      return {
        tone: meta.tone,
        label: meta.label,
        stripPrefixLength: gfmMatch[0].length,
      };
    }
  }

  const trimmed = text.trimStart();
  if (trimmed.length === 0) return null;

  const emojiMatch = EMOJI_PREFIX_RE.exec(trimmed);
  if (emojiMatch !== null && emojiMatch[1] !== undefined) {
    const rest = trimmed.slice(emojiMatch[0].length);
    const keywordMatch = matchKeywordPrefix(rest);
    if (keywordMatch !== null) {
      return {
        tone: keywordMatch.tone,
        label: keywordMatch.label,
        stripPrefixLength: 0,
      };
    }
    const emojiMeta = EMOJI_TONE_MAP[emojiMatch[1]];
    if (emojiMeta !== undefined) {
      return {
        tone: emojiMeta.tone,
        label: emojiMeta.label,
        stripPrefixLength: 0,
      };
    }
  }

  const keywordMatch = matchKeywordPrefix(trimmed);
  if (keywordMatch !== null) {
    return {
      tone: keywordMatch.tone,
      label: keywordMatch.label,
      stripPrefixLength: 0,
    };
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/*  Capability B: Lightweight Markdown block normalization & diff detection   */
/* -------------------------------------------------------------------------- */

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(=+|-+)[ \t]*$/u;
const BLOCKQUOTE_LINE_RE = /^[ ]{0,3}>[ ]?/u;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/u;
const BULLET_ITEM_RE = /^([ ]*)([-*+])[ \t]+(.*)$/u;
const ORDERED_ITEM_RE = /^([ ]*)(\d{1,9})([.)])[ \t]+(.*)$/u;
const TASK_CHECKBOX_RE = /^\[[ xX]\][ \t]+/u;
const TABLE_ALIGN_CELL_RE = /^:?-{3,}:?$/u;

type NormalizedBlockKind = "heading" | "paragraph" | "list_item" | "blockquote" | "code" | "table";

interface NormalizedMarkdownBlock {
  readonly kind: NormalizedBlockKind;
  readonly key: string;
  readonly headingDepth?: number | undefined;
}

interface MarkdownBlockSets {
  readonly blocks: readonly NormalizedMarkdownBlock[];
  readonly headings: ReadonlySet<string>;
  readonly paragraphs: ReadonlySet<string>;
  readonly listItems: ReadonlySet<string>;
  readonly blockquotes: ReadonlySet<string>;
  readonly codeBlocks: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
  readonly sectionsByHeadingOccurrence: ReadonlyMap<string, string>;
}

function normalizeText(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
}

function normalizeInlineMarkdown(raw: string): string {
  return normalizeText(stripInlineMarkdown(raw));
}

function stripClosingHashes(raw: string): string {
  return raw.replace(/[ \t]+#+[ \t]*$/u, "").replace(/^#+$/u, "");
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.replace(/^[ ]{0,3}/u, "");
  return (
    trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
    new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`, "u").test(trimmed)
  );
}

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

function isTableHeaderPair(headerLine: string, separatorLine: string | undefined): boolean {
  if (separatorLine === undefined || !headerLine.includes("|") || !separatorLine.includes("|")) {
    return false;
  }
  const sepCells = parseTableRowCells(separatorLine);
  if (sepCells.length === 0 || !sepCells.every((cell) => TABLE_ALIGN_CELL_RE.test(cell))) {
    return false;
  }
  const headerCells = parseTableRowCells(headerLine);
  return headerCells.length === sepCells.length;
}

function isListLine(line: string): boolean {
  if (THEMATIC_BREAK_RE.test(line)) return false;
  return BULLET_ITEM_RE.test(line) || ORDERED_ITEM_RE.test(line);
}

function startsSpecialBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  return (
    line.trim().length === 0 ||
    FENCE_OPEN_RE.test(line) ||
    ATX_HEADING_RE.test(line) ||
    THEMATIC_BREAK_RE.test(line) ||
    BLOCKQUOTE_LINE_RE.test(line) ||
    isListLine(line) ||
    isTableHeaderPair(line, lines[index + 1])
  );
}

function stripFrontmatterLines(lines: readonly string[]): readonly string[] {
  if (lines.length < 3 || lines[0]?.trim() !== "---") return lines;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (trimmed === "---" || trimmed === "...") {
      return lines.slice(i + 1);
    }
  }
  return lines;
}

function buildSectionMap(blocks: readonly NormalizedMarkdownBlock[]): Map<string, string> {
  const sections = new Map<string, string>();
  const occurrenceCounts = new Map<string, number>();

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.kind !== "heading" || block.headingDepth === undefined) continue;
    const count = (occurrenceCounts.get(block.key) ?? 0) + 1;
    occurrenceCounts.set(block.key, count);

    const parts: string[] = [block.key];
    for (let j = i + 1; j < blocks.length; j += 1) {
      const next = blocks[j]!;
      if (
        next.kind === "heading" &&
        next.headingDepth !== undefined &&
        next.headingDepth <= block.headingDepth
      ) {
        break;
      }
      parts.push(`${next.kind}:${next.key}`);
    }
    sections.set(`${block.key}#${count}`, parts.join("\u001e"));
  }

  return sections;
}

function parseNormalizedMarkdownBlocks(markdown: string): MarkdownBlockSets {
  const blocks: NormalizedMarkdownBlock[] = [];
  const headings = new Set<string>();
  const paragraphs = new Set<string>();
  const listItems = new Set<string>();
  const blockquotes = new Set<string>();
  const codeBlocks = new Set<string>();
  const tables = new Set<string>();

  const normalized = markdown.replace(/\r\n?/gu, "\n");
  if (normalized.trim().length === 0) {
    return {
      blocks,
      headings,
      paragraphs,
      listItems,
      blockquotes,
      codeBlocks,
      tables,
      sectionsByHeadingOccurrence: new Map(),
    };
  }

  const lines = stripFrontmatterLines(normalized.split("\n"));
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      const info = fenceMatch[2] ?? "";
      if (marker[0] === "~" || !info.includes("`")) {
        const fenceChar = marker[0]!;
        const fenceLen = marker.length;
        const bodyLines: string[] = [];
        i += 1;
        while (i < lines.length) {
          const cur = lines[i]!;
          i += 1;
          if (isClosingFence(cur, fenceChar, fenceLen)) break;
          bodyLines.push(cur);
        }
        const key = normalizeText(bodyLines.join("\n"));
        if (key.length > 0) {
          codeBlocks.add(key);
          blocks.push({ kind: "code", key });
        }
        continue;
      }
    }

    // ATX heading
    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch !== null) {
      const depth = headingMatch[1]!.length;
      const title = normalizeInlineMarkdown(stripClosingHashes((headingMatch[2] ?? "").trim()));
      if (title.length > 0) {
        const key = `h${depth}:${title}`;
        headings.add(key);
        blocks.push({ kind: "heading", key, headingDepth: depth });
      }
      i += 1;
      continue;
    }

    // Thematic break
    if (THEMATIC_BREAK_RE.test(line)) {
      i += 1;
      continue;
    }

    // GFM table
    if (isTableHeaderPair(line, lines[i + 1])) {
      const headerCells = parseTableRowCells(line).map(normalizeInlineMarkdown);
      const allCells: string[] = [...headerCells];
      i += 2;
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
        const rowCells = parseTableRowCells(rowLine).map(normalizeInlineMarkdown);
        allCells.push(...rowCells);
        i += 1;
      }
      const key = normalizeText(allCells.join(" "));
      if (key.length > 0) {
        tables.add(key);
        blocks.push({ kind: "table", key });
      }
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_LINE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_LINE_RE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(BLOCKQUOTE_LINE_RE, ""));
        i += 1;
      }
      const key = normalizeInlineMarkdown(quoteLines.join(" "));
      if (key.length > 0) {
        blockquotes.add(key);
        blocks.push({ kind: "blockquote", key });
      }
      continue;
    }

    // Bullet / ordered list items
    if (isListLine(line)) {
      const pendingItems: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trim().length === 0) {
          const next = lines[i + 1];
          if (next !== undefined && (isListLine(next) || /^[ ]{2,}\S/u.test(next))) {
            i += 1;
            continue;
          }
          break;
        }
        const bulletMatch = BULLET_ITEM_RE.exec(cur);
        const orderedMatch = bulletMatch === null ? ORDERED_ITEM_RE.exec(cur) : null;
        if (bulletMatch !== null || orderedMatch !== null) {
          const rawItem = (bulletMatch !== null ? bulletMatch[3]! : orderedMatch![4]!)
            .trim()
            .replace(TASK_CHECKBOX_RE, "");
          pendingItems.push(rawItem);
          i += 1;
        } else if (/^[ \t]+/u.test(cur) && pendingItems.length > 0) {
          pendingItems[pendingItems.length - 1] =
            `${pendingItems[pendingItems.length - 1]!} ${cur.trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      for (const rawItem of pendingItems) {
        const key = normalizeInlineMarkdown(rawItem);
        if (key.length > 0) {
          listItems.add(key);
          blocks.push({ kind: "list_item", key });
        }
      }
      continue;
    }

    // Setext heading
    const nextLine = lines[i + 1];
    if (nextLine !== undefined && SETEXT_UNDERLINE_RE.test(nextLine)) {
      const depth = nextLine.trim().startsWith("=") ? 1 : 2;
      const title = normalizeInlineMarkdown(line.trim());
      if (title.length > 0) {
        const key = `h${depth}:${title}`;
        headings.add(key);
        blocks.push({ kind: "heading", key, headingDepth: depth });
      }
      i += 2;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !startsSpecialBlock(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    const key = normalizeInlineMarkdown(paraLines.join(" "));
    if (key.length > 0) {
      paragraphs.add(key);
      blocks.push({ kind: "paragraph", key });
    }
  }

  return {
    blocks,
    headings,
    paragraphs,
    listItems,
    blockquotes,
    codeBlocks,
    tables,
    sectionsByHeadingOccurrence: buildSectionMap(blocks),
  };
}

/* -------------------------------------------------------------------------- */
/*  DOM Helpers (annotation-safe text extraction & reversible DOM mutations)  */
/* -------------------------------------------------------------------------- */

const BOUNDARY_SEPARATED_TAGS = new Set([
  "BR",
  "P",
  "DIV",
  "LI",
  "TR",
  "TD",
  "TH",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
]);

function isIgnoredOverlayElement(el: Element): boolean {
  return (
    el.hasAttribute("data-artifact-comment-badge") ||
    el.hasAttribute("data-artifact-read-version-badge") ||
    el.hasAttribute("data-artifact-callout-header")
  );
}

/**
 * Extracts normalized readable text from a rendered DOM element while skipping overlay badges
 * (annotation pills, version badges, callout headers) and preserving `<mark>` highlight text.
 */
function extractCleanElementText(root: Element, skipNestedLists = false): string {
  const parts: string[] = [];

  const visit = (node: Node): void => {
    if (node.nodeType === 3) {
      parts.push((node as Text).data);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isIgnoredOverlayElement(el)) return;
    if (skipNestedLists && el !== root && (el.tagName === "UL" || el.tagName === "OL")) return;

    if (el.tagName === "BR") {
      parts.push(" ");
      return;
    }

    const addBoundarySpace = el !== root && BOUNDARY_SEPARATED_TAGS.has(el.tagName);
    if (addBoundarySpace) parts.push(" ");
    for (let child = el.firstChild; child !== null; child = child.nextSibling) {
      visit(child);
    }
    if (addBoundarySpace) parts.push(" ");
  };

  visit(root);
  return normalizeText(parts.join(""));
}

/**
 * Extracts leading blockquote text, preserving `<br>` as `\n` so GFM alert markers separated
 * by a hard line break (`[!NOTE]<br>Body`) classify identically to `[!NOTE]\nBody`.
 */
function extractLeadTextWithLineBreaks(root: Element): string {
  const parts: string[] = [];

  const visit = (node: Node): void => {
    if (node.nodeType === 3) {
      parts.push((node as Text).data);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isIgnoredOverlayElement(el)) return;
    if (el.tagName === "BR") {
      parts.push("\n");
      return;
    }
    for (let child = el.firstChild; child !== null; child = child.nextSibling) {
      visit(child);
    }
  };

  visit(root);
  return parts.join("");
}

/**
 * Strips `count` leading characters (counting `<br>` as 1 newline char) from `root` and registers
 * exact undo steps in `undoSteps` so `cleanup()` restores the original text nodes and `<br>`s.
 */
function stripLeadingCharactersReversibly(
  root: Element,
  count: number,
  undoSteps: Array<() => void>,
): void {
  let remaining = count;

  const walk = (node: Node): void => {
    if (remaining <= 0) return;

    if (node.nodeType === 3) {
      const textNode = node as Text;
      const len = textNode.data.length;
      if (len === 0) return;
      const originalData = textNode.data;
      const take = Math.min(remaining, len);
      textNode.data = originalData.slice(take);
      remaining -= take;
      undoSteps.push(() => {
        textNode.data = originalData;
      });
      return;
    }

    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isIgnoredOverlayElement(el)) return;

    if (el.tagName === "BR") {
      const parent = el.parentNode;
      const nextSibling = el.nextSibling;
      if (parent !== null) {
        parent.removeChild(el);
        undoSteps.push(() => {
          parent.insertBefore(el, nextSibling);
        });
      }
      remaining -= 1;
      return;
    }

    // Snapshot children because removing a <br> mutates childNodes during traversal.
    const children = Array.from(el.childNodes);
    for (const child of children) {
      if (remaining <= 0) break;
      walk(child);
    }
  };

  walk(root);
}

function isHeadingTag(tagName: string): boolean {
  return tagName === "H1" || tagName === "H2" || tagName === "H3" || tagName === "H4";
}

function headingLevelForTag(tagName: string): number {
  return Number.parseInt(tagName.slice(1), 10);
}

function hasAnyNormalizedDiff(oldSets: MarkdownBlockSets, newSets: MarkdownBlockSets): boolean {
  if (oldSets.blocks.length !== newSets.blocks.length) return true;
  for (let i = 0; i < oldSets.blocks.length; i += 1) {
    const prev = oldSets.blocks[i]!;
    const next = newSets.blocks[i]!;
    if (prev.kind !== next.kind || prev.key !== next.key) return true;
  }
  return false;
}

function addReversibleClasses(
  el: Element,
  classNames: readonly (string | undefined)[],
  undoSteps: Array<() => void>,
): void {
  const toAdd: string[] = [];
  for (const name of classNames) {
    if (typeof name === "string" && name.length > 0 && !el.classList.contains(name)) {
      toAdd.push(name);
    }
  }
  if (toAdd.length === 0) return;

  const hadClassAttr = el.hasAttribute("class");
  el.classList.add(...toAdd);
  undoSteps.push(() => {
    el.classList.remove(...toAdd);
    if (!hadClassAttr && el.classList.length === 0) {
      el.removeAttribute("class");
    }
  });
}

function applyChangedBlockIndicators(
  container: HTMLElement,
  activeVersion: number,
  oldText: string,
  newText: string,
  undoSteps: Array<() => void>,
): void {
  const oldSets = parseNormalizedMarkdownBlocks(oldText);
  const newSets = parseNormalizedMarkdownBlocks(newText);
  if (!hasAnyNormalizedDiff(oldSets, newSets)) return;

  const candidates = container.querySelectorAll<HTMLElement>(
    "h1, h2, h3, h4, p, li, blockquote, pre, table",
  );

  const headingStack: Array<{ readonly level: number; readonly el: HTMLElement }> = [];
  const headingsNeedingBadge = new Set<HTMLElement>();
  const headingOccurrences = new Map<string, number>();

  const markBlockChanged = (el: HTMLElement): void => {
    if (el.getAttribute("data-artifact-read-changed") === "true") return;
    el.setAttribute("data-artifact-read-changed", "true");
    undoSteps.push(() => {
      el.removeAttribute("data-artifact-read-changed");
    });
    addReversibleClasses(el, [css.changedBlock], undoSteps);
  };

  for (const el of candidates) {
    const tag = el.tagName;

    // Skip inner blocks owned by an enclosing table, code block, blockquote, or list item.
    const parent = el.parentElement;
    if (parent !== null) {
      const enclosingBlockquote = parent.closest("blockquote");
      if (enclosingBlockquote !== null && container.contains(enclosingBlockquote)) continue;

      const enclosingPre = parent.closest("pre");
      if (enclosingPre !== null && container.contains(enclosingPre)) continue;

      const enclosingTable = parent.closest("table");
      if (enclosingTable !== null && container.contains(enclosingTable)) continue;

      if (tag === "P") {
        const enclosingLi = parent.closest("li");
        if (enclosingLi !== null && container.contains(enclosingLi)) continue;
      }
    }

    if (isHeadingTag(tag)) {
      const level = headingLevelForTag(tag);
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, el });

      const cleanText = extractCleanElementText(el);
      if (cleanText.length === 0) continue;
      const headingKey = `h${level}:${cleanText}`;
      const occ = (headingOccurrences.get(headingKey) ?? 0) + 1;
      headingOccurrences.set(headingKey, occ);

      const isSelfChanged = !oldSets.headings.has(headingKey);
      if (isSelfChanged) {
        markBlockChanged(el);
        for (const entry of headingStack) headingsNeedingBadge.add(entry.el);
      } else {
        const occKey = `${headingKey}#${occ}`;
        const prevSection = oldSets.sectionsByHeadingOccurrence.get(occKey);
        const nextSection = newSets.sectionsByHeadingOccurrence.get(occKey);
        if (
          nextSection !== undefined &&
          (prevSection === undefined || prevSection !== nextSection)
        ) {
          headingsNeedingBadge.add(el);
        }
      }
      continue;
    }

    let isChanged = false;
    if (tag === "P") {
      const text = extractCleanElementText(el);
      isChanged = text.length > 0 && !oldSets.paragraphs.has(text);
    } else if (tag === "LI") {
      const text = extractCleanElementText(el, true);
      isChanged = text.length > 0 && !oldSets.listItems.has(text);
    } else if (tag === "BLOCKQUOTE") {
      const text = extractCleanElementText(el);
      isChanged = text.length > 0 && !oldSets.blockquotes.has(text);
    } else if (tag === "PRE") {
      const codeTarget = el.querySelector("code") ?? el;
      const text = extractCleanElementText(codeTarget);
      isChanged = text.length > 0 && !oldSets.codeBlocks.has(text);
    } else if (tag === "TABLE") {
      const text = extractCleanElementText(el);
      isChanged = text.length > 0 && !oldSets.tables.has(text);
    }

    if (isChanged) {
      markBlockChanged(el);
      for (const entry of headingStack) {
        headingsNeedingBadge.add(entry.el);
      }
    }
  }

  const doc = container.ownerDocument;
  for (const headingEl of headingsNeedingBadge) {
    if (headingEl.querySelector("[data-artifact-read-version-badge]") !== null) continue;
    const badge = doc.createElement("span");
    badge.setAttribute("data-artifact-read-version-badge", "");
    badge.setAttribute("aria-hidden", "true");
    badge.className = css.versionBadge;
    badge.textContent = `v${activeVersion}`;
    headingEl.appendChild(badge);
    undoSteps.push(() => {
      badge.remove();
    });
  }
}

function applyBlockquoteCallouts(container: HTMLElement, undoSteps: Array<() => void>): void {
  const blockquotes = container.querySelectorAll<HTMLElement>("blockquote");
  const doc = container.ownerDocument;

  for (const blockquote of blockquotes) {
    // Skip nested or already-enhanced blockquotes.
    const parentQuote = blockquote.parentElement?.closest("blockquote");
    if (parentQuote !== null && parentQuote !== undefined && container.contains(parentQuote)) {
      continue;
    }
    if (blockquote.hasAttribute("data-artifact-callout")) continue;

    const firstEl = blockquote.firstElementChild;
    const leadTarget: Element = firstEl !== null && firstEl.tagName === "P" ? firstEl : blockquote;
    const leadText = extractLeadTextWithLineBreaks(leadTarget);
    const classification = classifyBlockquoteCallout(leadText);
    if (classification === null) continue;

    const toneClass = CALLOUT_TONE_CLASS[classification.tone];
    blockquote.setAttribute("data-artifact-callout", classification.tone);
    undoSteps.push(() => {
      blockquote.removeAttribute("data-artifact-callout");
    });
    addReversibleClasses(blockquote, [css.callout, toneClass], undoSteps);

    if (classification.stripPrefixLength > 0) {
      stripLeadingCharactersReversibly(leadTarget, classification.stripPrefixLength, undoSteps);

      // Hide lead paragraph if stripping the GFM marker left it empty (e.g. `> [!NOTE]\n>\n> Body`).
      const leadBecameEmpty =
        leadTarget !== blockquote &&
        leadTarget.textContent?.trim().length === 0 &&
        leadTarget.querySelector("img, svg, table, code, pre, hr") === null;
      if (leadBecameEmpty) {
        addReversibleClasses(leadTarget, [css.calloutEmptyLead], undoSteps);
      }

      const header = doc.createElement("div");
      header.setAttribute("data-artifact-callout-header", "");
      header.className = css.calloutHeader;
      header.textContent = classification.label;
      blockquote.insertBefore(header, blockquote.firstChild);
      undoSteps.push(() => {
        header.remove();
      });
    } else {
      addReversibleClasses(blockquote, [css.calloutNatural], undoSteps);
    }
  }
}

/**
 * Applies reading-mode DOM enhancements to `container`:
 * - When `activeVersion > 1` and `oldText !== newText`, marks changed blocks with a left brand-blue
 *   gutter bar (`data-artifact-read-changed="true"`) and appends `v{activeVersion}` micro-badges to
 *   affected headings.
 * - Upgrades GFM Alert and Chinese/English/Emoji semantic blockquotes into subtle callout cards.
 *
 * Returns an idempotent `cleanup()` function that reverts all DOM mutations cleanly.
 */
export function applyDocumentReadEnhancements(
  container: HTMLElement,
  options: DocumentReadEnhancementsOptions,
): () => void {
  const undoSteps: Array<() => void> = [];

  // Run change detection before callout header insertion so blockquote text matches Markdown source.
  if (
    options.activeVersion !== undefined &&
    options.activeVersion > 1 &&
    typeof options.oldText === "string" &&
    typeof options.newText === "string" &&
    options.oldText !== options.newText
  ) {
    applyChangedBlockIndicators(
      container,
      options.activeVersion,
      options.oldText,
      options.newText,
      undoSteps,
    );
  }

  applyBlockquoteCallouts(container, undoSteps);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (let i = undoSteps.length - 1; i >= 0; i -= 1) {
      undoSteps[i]!();
    }
  };
}
