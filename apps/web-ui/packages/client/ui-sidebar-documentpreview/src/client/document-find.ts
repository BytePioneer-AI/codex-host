/**
 * In-document text search and CSS Custom Highlight coordination for file previews.
 *
 * Preview mode walks rendered DOM text nodes without mutating React's tree, maps
 * offset matches back to DOM `Range` objects (handling inline spans in Markdown and
 * syntax-highlighted code while separating block boundaries), and publishes highlights
 * through a shared registry so multiple open panes never clobber one another.
 */

export const MAX_FIND_MATCHES = 2000;
export const FIND_HIGHLIGHT_ALL = "codexhost-doc-find";
export const FIND_HIGHLIGHT_ACTIVE = "codexhost-doc-find-active";

export interface TextMatchOffset {
  readonly start: number;
  readonly end: number;
}

export interface TextSearchResult<T> {
  readonly matches: readonly T[];
  readonly truncated: boolean;
}

/** Lowercase, with `İ` and `i` plus a combining dot, its lowercase form, both read as a plain `i`. */
function foldCase(text: string): string {
  return text.replace(/İ\u0307?|[iI]\u0307/gu, "i").toLocaleLowerCase();
}

/** Where each code unit of the folded text starts in `text`, followed by the length of `text`. */
function foldedOffsets(text: string): readonly number[] | null {
  if (!text.includes("\u0307")) return null;
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (index > 0 && text[index] === "\u0307" && /[iIİ]/u.test(text.charAt(index - 1))) continue;
    offsets.push(index);
  }
  return [...offsets, text.length];
}

/** Find non-overlapping occurrences of `query` in `text`, bounded by `limit`. */
export function findTextOffsets(
  text: string,
  query: string,
  matchCase: boolean,
  limit = MAX_FIND_MATCHES,
): TextSearchResult<TextMatchOffset> {
  if (query.length === 0 || text.length === 0 || limit <= 0) {
    return { matches: [], truncated: false };
  }
  const haystack = matchCase ? text : foldCase(text);
  const needle = matchCase ? query : foldCase(query);
  if (needle.length === 0) return { matches: [], truncated: false };

  const offsets = matchCase ? null : foldedOffsets(text);
  const matches: TextMatchOffset[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, from);
    if (found < 0) break;
    if (matches.length >= limit) {
      return { matches, truncated: true };
    }
    const end = found + needle.length;
    matches.push({ start: offsets?.[found] ?? found, end: offsets?.[end] ?? end });
    from = end;
  }
  return { matches, truncated: false };
}

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "TEXTAREA", "INPUT"]);
const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "BR",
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
  "HR",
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

interface TextSegment {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

function nearestBlockAncestor(node: Node, root: HTMLElement): Element | null {
  let current: Node | null = node.parentNode;
  while (current !== null && current !== root) {
    if (current instanceof Element && BLOCK_TAGS.has(current.tagName)) return current;
    current = current.parentNode;
  }
  return root;
}

function shouldSkipTextNode(node: Text, root: HTMLElement): boolean {
  let current: Node | null = node.parentNode;
  while (current !== null && current !== root) {
    if (current instanceof Element) {
      if (SKIP_TAGS.has(current.tagName)) return true;
      if (current.getAttribute("aria-hidden") === "true") return true;
      if (current.hasAttribute("hidden")) return true;
      if (
        current.hasAttribute("data-document-find-bar") ||
        current.hasAttribute("data-textpreview-more")
      ) {
        return true;
      }
    }
    current = current.parentNode;
  }
  return false;
}

function locateSegment(segments: readonly TextSegment[], offset: number): TextSegment | undefined {
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const seg = segments[mid]!;
    if (offset < seg.start) high = mid - 1;
    else if (offset >= seg.end) low = mid + 1;
    else return seg;
  }
  return undefined;
}

/**
 * Walk rendered text nodes under `root` and return exact DOM `Range` matches for `query`.
 * Preserves matches spanning inline formatting/syntax spans while breaking across block elements.
 */
export function collectDomTextMatches(
  root: HTMLElement,
  query: string,
  matchCase: boolean,
  limit = MAX_FIND_MATCHES,
): TextSearchResult<Range> {
  if (query.length === 0 || typeof document === "undefined") {
    return { matches: [], truncated: false };
  }
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: TextSegment[] = [];
  const chunks: string[] = [];
  let cursor = 0;
  let lastBlock: Element | null = null;

  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const textNode = current as Text;
    const value = textNode.nodeValue;
    if (!value || shouldSkipTextNode(textNode, root)) continue;
    const block = nearestBlockAncestor(textNode, root);
    if (lastBlock !== null && block !== lastBlock) {
      chunks.push("\n");
      cursor += 1;
    }
    lastBlock = block;
    const start = cursor;
    const end = start + value.length;
    segments.push({ node: textNode, start, end });
    chunks.push(value);
    cursor = end;
  }

  if (segments.length === 0) return { matches: [], truncated: false };
  const combined = chunks.join("");
  const { matches: offsets, truncated } = findTextOffsets(combined, query, matchCase, limit);
  if (offsets.length === 0) return { matches: [], truncated };

  const ranges: Range[] = [];
  for (const offset of offsets) {
    const startSeg = locateSegment(segments, offset.start);
    const endSeg = locateSegment(segments, offset.end - 1);
    if (startSeg === undefined || endSeg === undefined) continue;
    const range = doc.createRange();
    range.setStart(startSeg.node, offset.start - startSeg.start);
    range.setEnd(endSeg.node, offset.end - endSeg.start);
    ranges.push(range);
  }
  return { matches: ranges, truncated };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Scroll `scroller` (or nearest ancestor) so `range` sits comfortably in view. */
export function scrollRangeIntoView(range: Range, scroller: HTMLElement | null): void {
  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
  if (scroller !== null && typeof range.getBoundingClientRect === "function") {
    const canScrollVert = scroller.scrollHeight > scroller.clientHeight + 1;
    const canScrollHoriz = scroller.scrollWidth > scroller.clientWidth + 1;
    const rect = range.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (
      (canScrollVert || canScrollHoriz) &&
      (rect.width > 0 || rect.height > 0) &&
      scrollerRect.height > 0
    ) {
      const topOffset = rect.top - scrollerRect.top;
      const inVerticalBand = topOffset >= 40 && topOffset <= scrollerRect.height - 48;
      const nextTop = inVerticalBand
        ? scroller.scrollTop
        : Math.max(0, scroller.scrollTop + topOffset - scrollerRect.height * 0.35);
      let nextLeft = scroller.scrollLeft;
      if (scroller.scrollWidth > scroller.clientWidth) {
        const leftOffset = rect.left - scrollerRect.left;
        if (leftOffset < 24 || rect.right > scrollerRect.right - 24) {
          nextLeft = Math.max(0, scroller.scrollLeft + leftOffset - scrollerRect.width * 0.2);
        }
      }
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: nextTop, left: nextLeft, behavior });
      } else {
        scroller.scrollTop = nextTop;
        scroller.scrollLeft = nextLeft;
      }
      return;
    }
  }
  const el =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  if (el !== null && typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior });
  }
}

/** Select and scroll a character range inside an inline `<textarea>` editor. */
export function scrollTextareaMatchIntoView(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
): void {
  try {
    textarea.setSelectionRange(start, end);
  } catch {
    return;
  }
  const before = textarea.value.slice(0, start);
  const lineIndex = before.split("\n").length - 1;
  const computed = typeof getComputedStyle === "function" ? getComputedStyle(textarea) : null;
  const lineHeight = Number.parseFloat(computed?.lineHeight ?? "") || 22;
  const paddingTop = Number.parseFloat(computed?.paddingTop ?? "") || 12;
  const approxY = paddingTop + lineIndex * lineHeight;
  const targetTop = Math.max(0, approxY - textarea.clientHeight * 0.35);
  if (typeof textarea.scrollTo === "function") {
    textarea.scrollTo({ top: targetTop, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  } else {
    textarea.scrollTop = targetTop;
  }
}

interface HighlightRegistryEntry {
  readonly all: readonly Range[];
  readonly active: Range | undefined;
}

const highlightRegistry = new Map<object, HighlightRegistryEntry>();

function supportsCustomHighlight(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

function flushCustomHighlights(): void {
  if (!supportsCustomHighlight()) return;
  const mergedAll: Range[] = [];
  const mergedActive: Range[] = [];
  for (const entry of highlightRegistry.values()) {
    for (const range of entry.all) {
      if (range.startContainer.isConnected && range.endContainer.isConnected) {
        mergedAll.push(range);
      }
    }
    if (
      entry.active !== undefined &&
      entry.active.startContainer.isConnected &&
      entry.active.endContainer.isConnected
    ) {
      mergedActive.push(entry.active);
    }
  }
  const highlights = (CSS as unknown as { highlights: Map<string, Highlight> }).highlights;
  if (mergedAll.length > 0) {
    highlights.set(FIND_HIGHLIGHT_ALL, new Highlight(...mergedAll));
  } else {
    highlights.delete(FIND_HIGHLIGHT_ALL);
  }
  if (mergedActive.length > 0) {
    highlights.set(FIND_HIGHLIGHT_ACTIVE, new Highlight(...mergedActive));
  } else {
    highlights.delete(FIND_HIGHLIGHT_ACTIVE);
  }
}

/** Publish one document pane's match ranges into CSS Custom Highlights without clobbering siblings. */
export function syncDocumentFindHighlights(
  owner: object,
  allRanges: readonly Range[],
  activeRange: Range | undefined,
): void {
  if (allRanges.length === 0) {
    highlightRegistry.delete(owner);
  } else {
    highlightRegistry.set(owner, { all: allRanges, active: activeRange });
  }
  flushCustomHighlights();
}

/** Remove one document pane's match highlights. */
export function clearDocumentFindHighlights(owner: object): void {
  if (!highlightRegistry.delete(owner)) return;
  flushCustomHighlights();
}

/** Read a short single-line selection inside `root` to pre-fill `⌘F` like native editors. */
export function selectedFindSeed(root: HTMLElement | null): string | undefined {
  if (root === null || typeof window === "undefined") return undefined;
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement && root.contains(active)) {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    if (end > start && end - start <= 120) {
      const text = active.value.slice(start, end);
      if (!text.includes("\n") && !text.includes("\r") && text.trim().length > 0) return text;
    }
    return undefined;
  }
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return undefined;
  const text = selection.toString();
  if (text.length === 0 || text.length > 120 || text.includes("\n") || text.includes("\r")) {
    return undefined;
  }
  return text.trim().length > 0 ? text : undefined;
}
