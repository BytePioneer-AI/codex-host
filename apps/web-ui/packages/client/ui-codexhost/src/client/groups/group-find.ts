/**
 * Pure search matching, sender filtering, DOM range resolution, and CSS Custom Highlight
 * management for in-room Group Chat find (Cmd/Ctrl+F).
 */
import type { GroupMessage } from "@codexhost/shared-contracts";
import { matchesSenderFilter } from "./sender-filter.ts";

export const GROUP_FIND_HIGHLIGHT_ALL = "codexhost-group-find-match";
export const GROUP_FIND_HIGHLIGHT_ACTIVE = "codexhost-group-find-active";

const MAX_PREFILL_LEN = 120;

export interface GroupFindHit {
  readonly seq: number;
  readonly messageId: string;
  readonly occurrenceInMessage: number;
}

const EXCLUDED_ANCESTOR_SELECTOR = [
  ".katex-mathml",
  "annotation",
  "math",
  "[data-code-block-banner]",
  "[data-code-block-controls]",
  "[data-code-fold-toggle]",
  "[data-group-find-bar]",
  "[data-group-msg-copy]",
  "[data-group-msg-private-badge]",
  "[data-message-annotations]",
  "button",
  "svg",
  "style",
  "script",
  "noscript",
  "template",
  "[aria-hidden='true']",
  "[hidden]",
].join(", ");

const BLOCKING_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([data-group-find-bar])',
  '[role="alertdialog"]',
  '[role="menu"]',
  "[data-radix-popper-content-wrapper]",
  "[data-image-preview-dialog]",
  "[data-group-member-preview]",
].join(", ");

const BLOCK_BOUNDARY_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

interface CharMapping {
  readonly node: Text;
  readonly startOffset: number;
  readonly endOffset: number;
}

/** Fold whitespace runs and case so message content and DOM text match consistently. */
export function foldGroupFindQuery(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim().toLowerCase();
}

/** Extract a clean single-line selection prefill when opening the find bar. */
export function extractGroupSelectionPrefill(raw: string): string | null {
  if (/[\r\n]/u.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PREFILL_LEN) return null;
  return trimmed;
}

/** True for Cmd+F on macOS or Ctrl+F on other platforms (ignoring Shift/Alt). */
export function isGroupFindShortcutEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  isMac: boolean,
): boolean {
  if (event.shiftKey || event.altKey) return false;
  if (!(event.code === "KeyF" || event.key.toLowerCase() === "f")) return false;
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** Decide whether a keydown event should open/focus the Group Chat find bar. */
export function shouldHandleGroupFindKeyEvent(
  event: KeyboardEvent,
  doc: Document,
  scopeEl: HTMLElement | null,
): boolean {
  if (scopeEl === null || !scopeEl.isConnected) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(BLOCKING_OVERLAY_SELECTOR) !== null) return false;
  if (
    doc.querySelector('[role="dialog"]:not([data-group-find-bar]), [role="alertdialog"]') !== null
  ) {
    return false;
  }
  const activeEl = doc.activeElement instanceof Element ? doc.activeElement : null;
  if (activeEl?.closest(BLOCKING_OVERLAY_SELECTOR) !== null) return false;
  return true;
}

/** Wrap-around index stepping for Next / Previous match navigation. */
export function stepGroupFindIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) {
    return delta === 1 ? 0 : total - 1;
  }
  return (current + delta + total) % total;
}

/**
 * Linear-time stripper for Markdown links (`[label](url)`) and images (`![alt](url)`).
 * Never rescans unclosed suffixes, avoiding quadratic backtracking on repeated `[` or `![`.
 */
function stripMarkdownLinksAndImages(raw: string): string {
  const len = raw.length;
  let out = "";
  let i = 0;
  let cachedCloseBracket = -2;

  while (i < len) {
    const ch = raw[i];
    const isImage = ch === "!" && raw[i + 1] === "[";
    const isLink = ch === "[";
    if (!isImage && !isLink) {
      out += ch;
      i += 1;
      continue;
    }

    const bracketStart = isImage ? i + 1 : i;
    if (cachedCloseBracket <= bracketStart) {
      cachedCloseBracket = raw.indexOf("]", bracketStart + 1);
    }
    const closeBracket = cachedCloseBracket;
    if (closeBracket === -1) {
      // No closing `]` anywhere in the remainder — copy rest verbatim in O(N).
      out += raw.slice(i);
      break;
    }

    // If another `[` appears before `closeBracket`, emit up to that inner `[` so we never
    // rescan the outer prefix while still matching valid inner links like `[[label](url)`.
    const innerBracket = raw.indexOf("[", bracketStart + 1);
    if (innerBracket !== -1 && innerBracket < closeBracket) {
      const nextPos =
        innerBracket > 0 && raw[innerBracket - 1] === "!" ? innerBracket - 1 : innerBracket;
      if (nextPos > i) {
        out += raw.slice(i, nextPos);
        i = nextPos;
        continue;
      }
    }

    if (raw[closeBracket + 1] === "(") {
      const closeParen = raw.indexOf(")", closeBracket + 2);
      if (closeParen === -1) {
        // No closing `)` anywhere in the remainder — copy rest verbatim in O(N).
        out += raw.slice(i);
        break;
      }
      const label = raw.slice(bracketStart + 1, closeBracket);
      const urlLen = closeParen - (closeBracket + 2);
      if (urlLen > 0 && (isImage || label.length > 0)) {
        out += label;
        i = closeParen + 1;
        continue;
      }
    }

    // Not a valid `[label](url)` — advance past `closeBracket` in one step.
    out += raw.slice(i, closeBracket + 1);
    i = closeBracket + 1;
  }

  return out;
}

/**
 * Convert raw Markdown from an agent message into an approximation of its rendered visible text
 * so `hello **world**` matches `hello world` and link URLs do not create phantom hits.
 */
function extractVisibleMarkdownText(raw: string): string {
  return stripMarkdownLinksAndImages(raw.replace(/^```[^\n]*$/gmu, " "))
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*(.+?)\*\*/gsu, "$1")
    .replace(/__(.+?)__/gsu, "$1")
    .replace(/~~(.+?)~~/gsu, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/gmu, "$1$2")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gmu, " ");
}

/** Collect all loaded message hits matching `foldedQuery` and optional `senderIds` filter. */
export function collectGroupMessageMatches(
  messages: readonly GroupMessage[],
  foldedQuery: string,
  senderIds: ReadonlySet<string>,
): GroupFindHit[] {
  if (foldedQuery.length === 0) return [];
  const hasSenderFilter = senderIds.size > 0;
  const hits: GroupFindHit[] = [];
  const needleLen = foldedQuery.length;

  for (const msg of messages) {
    if (msg.senderType === "system") continue;
    if (hasSenderFilter && !matchesSenderFilter(msg, senderIds)) continue;
    const rawText =
      msg.senderType === "agent" ? extractVisibleMarkdownText(msg.content) : msg.content;
    const haystack = rawText.replace(/\s+/gu, " ").toLowerCase();
    if (haystack.length < needleLen) continue;
    let occurrence = 0;
    let pos = 0;
    while (pos <= haystack.length - needleLen) {
      const idx = haystack.indexOf(foldedQuery, pos);
      if (idx === -1) break;
      hits.push({
        seq: msg.seq,
        messageId: msg.messageId,
        occurrenceInMessage: occurrence,
      });
      occurrence += 1;
      pos = idx + needleLen;
    }
  }
  return hits;
}

function supportsCustomHighlights(): boolean {
  return (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    CSS.highlights != null &&
    typeof Highlight !== "undefined"
  );
}

/** Apply `codexhost-group-find-match` and `codexhost-group-find-active` CSS custom highlights. */
export function applyGroupFindHighlights(
  allRanges: readonly Range[],
  activeRange: Range | null,
): void {
  if (!supportsCustomHighlights()) return;
  const registry = CSS.highlights;
  if (allRanges.length === 0) {
    registry.delete(GROUP_FIND_HIGHLIGHT_ALL);
  } else {
    registry.set(GROUP_FIND_HIGHLIGHT_ALL, new Highlight(...allRanges));
  }
  if (activeRange === null) {
    registry.delete(GROUP_FIND_HIGHLIGHT_ACTIVE);
  } else {
    registry.set(GROUP_FIND_HIGHLIGHT_ACTIVE, new Highlight(activeRange));
  }
}

/** Clear Group Chat find highlights from `CSS.highlights`. */
export function clearGroupFindHighlights(): void {
  if (!supportsCustomHighlights()) return;
  CSS.highlights.delete(GROUP_FIND_HIGHLIGHT_ALL);
  CSS.highlights.delete(GROUP_FIND_HIGHLIGHT_ACTIVE);
}

function isExcludedTextNode(node: Text, stopAt: Element): boolean {
  let parent = node.parentElement;
  while (parent !== null && parent !== stopAt) {
    if (parent.matches(EXCLUDED_ANCESTOR_SELECTOR)) return true;
    parent = parent.parentElement;
  }
  return false;
}

function nearestBlockAncestor(node: Text, stopAt: Element): Element {
  let current = node.parentElement;
  while (current !== null && current !== stopAt) {
    if (BLOCK_BOUNDARY_TAGS.has(current.tagName)) return current;
    current = current.parentElement;
  }
  return stopAt;
}

/** Find all visible text `Range` occurrences of `foldedQuery` within a single message row element. */
export function findRangesInGroupMessage(messageEl: HTMLElement, foldedQuery: string): Range[] {
  if (foldedQuery.length === 0) return [];
  const bodyRoot = messageEl.querySelector<HTMLElement>("[data-group-msg-body]") ?? messageEl;
  const doc = bodyRoot.ownerDocument;
  const walker = doc.createTreeWalker(
    bodyRoot,
    5 /* NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT */,
  );
  const chars: string[] = [];
  const map: CharMapping[] = [];
  let prevWasSpace = true;
  let prevBlock: Element | null = null;
  let sawLineBreakElement = false;

  let current = walker.nextNode();
  while (current !== null) {
    if (current.nodeType === 1) {
      const el = current as Element;
      if (el.tagName === "BR" || el.tagName === "HR") {
        sawLineBreakElement = true;
      }
      current = walker.nextNode();
      continue;
    }
    const textNode = current as Text;
    if (!isExcludedTextNode(textNode, bodyRoot)) {
      const block = nearestBlockAncestor(textNode, bodyRoot);
      const crossedBlockBoundary =
        prevBlock !== null && (block !== prevBlock || sawLineBreakElement);
      const raw = textNode.data;
      let emittedFromNode = false;
      for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (ch === undefined || ch === "\0") continue;
        if (/\s/u.test(ch)) {
          if (!prevWasSpace) {
            chars.push(" ");
            map.push({ node: textNode, startOffset: i, endOffset: i + 1 });
            prevWasSpace = true;
          }
          continue;
        }
        if (!emittedFromNode && crossedBlockBoundary && !prevWasSpace) {
          chars.push(" ");
          map.push({ node: textNode, startOffset: i, endOffset: i });
        }
        chars.push(ch);
        map.push({ node: textNode, startOffset: i, endOffset: i + 1 });
        prevWasSpace = false;
        emittedFromNode = true;
      }
      if (emittedFromNode) {
        prevBlock = block;
        sawLineBreakElement = false;
      }
    }
    current = walker.nextNode();
  }

  const rawText = chars.join("");
  const fullLower = rawText.toLowerCase();
  let text: string;
  let activeMap: readonly CharMapping[];
  if (fullLower.length === map.length) {
    // Fast path (covers almost all scripts including context-sensitive Greek final sigma `ΟΣ` -> `ος`).
    text = fullLower;
    activeMap = map;
  } else {
    // Rare case where lowercasing expands a UTF-16 code unit (e.g. U+0130 `İ` -> `i\u0307`).
    const expandedChars: string[] = [];
    const expandedMap: CharMapping[] = [];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      const entry = map[i];
      if (ch === undefined || entry === undefined) continue;
      const piece = ch.toLowerCase();
      for (let k = 0; k < piece.length; k += 1) {
        const lowerCh = piece[k];
        if (lowerCh === undefined) continue;
        expandedChars.push(lowerCh);
        expandedMap.push(entry);
      }
    }
    text = expandedChars.join("");
    activeMap = expandedMap;
  }

  const needleLen = foldedQuery.length;
  if (text.length < needleLen) return [];

  const ranges: Range[] = [];
  let pos = 0;
  while (pos <= text.length - needleLen) {
    const idx = text.indexOf(foldedQuery, pos);
    if (idx === -1) break;
    const startMap = activeMap[idx];
    const endMap = activeMap[idx + needleLen - 1];
    if (startMap !== undefined && endMap !== undefined) {
      try {
        const range = doc.createRange();
        range.setStart(startMap.node, startMap.startOffset);
        range.setEnd(endMap.node, endMap.endOffset);
        ranges.push(range);
      } catch {
        // Ignore stale or detached text nodes.
      }
    }
    pos = idx + needleLen;
  }
  return ranges;
}
