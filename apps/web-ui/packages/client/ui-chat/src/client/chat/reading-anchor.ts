/**
 * Fine-grained live reading anchor for in-place width changes (sidebar toggles,
 * drag-resizing, and floating summary island transitions).
 *
 * Cross-session persistence still stores the outer `[data-chat-anchor-key]`
 * `ChatScrollPosition`. When the reader has scrolled partway into a tall
 * message (`row.top < viewport.top`), anchoring only the outer row lets wrapped
 * lines above the viewport push the visible reading line downward. Refining the
 * live anchor to the visible descendant block — and, when that leaf block is
 * itself partially clipped above the viewport, to the top visible character
 * `Range` — keeps the reading line pinned without altering persisted contracts.
 */
import type { ChatScrollPosition } from "../contract/slots.ts";

/** Live DOM reading anchor retained while the transcript remains mounted. */
export interface LiveReadingAnchor {
  /** Serializable outer row fallback when inner markdown DOM is replaced. */
  readonly fallback: ChatScrollPosition;
  /** Deepest visible non-sticky block element at the top of the scrollport. */
  readonly element: HTMLElement | null;
  /** Viewport-relative top of `element` at capture time (`element.top - scroller.top`). */
  readonly elementOffsetTop: number;
  /** Optional text node pinned when `element` itself extends above the scrollport top. */
  readonly textNode: Text | null;
  /** UTF-16 offset of the anchored glyph inside `textNode`. */
  readonly textOffset: number;
  /** Viewport-relative top of the anchored glyph at capture time. */
  readonly textOffsetTop: number;
}

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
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

function isStickyOrFixed(element: HTMLElement): boolean {
  if (typeof getComputedStyle !== "function") return false;
  const position = getComputedStyle(element).position;
  return position === "sticky" || position === "fixed";
}

function isBlockCandidate(element: HTMLElement): boolean {
  if (
    element.hasAttribute("hidden") ||
    element.hasAttribute("data-composer-seat") ||
    element.dataset.chatFlowKind === "turn-process"
  ) {
    return false;
  }
  if (isStickyOrFixed(element)) return false;
  if (BLOCK_TAGS.has(element.tagName)) return true;
  if (typeof getComputedStyle === "function") {
    const display = getComputedStyle(element).display;
    return (
      display !== "" &&
      !display.startsWith("inline") &&
      display !== "contents" &&
      display !== "none"
    );
  }
  return false;
}

/** True when `parent` owns non-whitespace direct text crossing above `childTop`. */
function hasDirectTextAboveChild(
  parent: HTMLElement,
  viewportTop: number,
  childTop: number,
): boolean {
  if (typeof document.createRange !== "function") return false;
  const range = document.createRange();
  if (typeof range.getBoundingClientRect !== "function") return false;
  for (let node = parent.firstChild; node !== null; node = node.nextSibling) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const text = node.nodeValue;
    if (text === null || text.trim() === "") continue;
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > viewportTop + 1 && rect.top < childTop - 1) {
      return true;
    }
  }
  return false;
}

function measureCharTop(range: Range, node: Text, offset: number): DOMRect | null {
  if (offset < 0 || offset >= node.data.length) return null;
  if (
    typeof range.getClientRects !== "function" &&
    typeof range.getBoundingClientRect !== "function"
  ) {
    return null;
  }
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  if (typeof range.getClientRects === "function") {
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i += 1) {
      const rect = rects.item(i);
      if (rect !== null && (rect.height > 0 || rect.width > 0)) return rect;
    }
  }
  if (typeof range.getBoundingClientRect === "function") {
    const fallback = range.getBoundingClientRect();
    return fallback.height > 0 || fallback.width > 0 ? fallback : null;
  }
  return null;
}

/**
 * Find the first visible non-whitespace character at or just below `viewportTop`
 * inside a leaf block that extends above the scrollport top edge.
 */
function captureTextLineAnchor(
  block: HTMLElement,
  viewportTop: number,
): { readonly textNode: Text; readonly textOffset: number; readonly textOffsetTop: number } | null {
  if (
    typeof document.createTreeWalker !== "function" ||
    typeof document.createRange !== "function"
  ) {
    return null;
  }
  const range = document.createRange();
  if (typeof range.getBoundingClientRect !== "function") return null;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const textNode = current as Text;
    const data = textNode.data;
    if (data.length === 0 || data.trim().length === 0) continue;
    const parent = textNode.parentElement;
    if (parent !== null && (parent.closest("[hidden]") !== null || isStickyOrFixed(parent))) {
      continue;
    }
    range.selectNodeContents(textNode);
    const nodeRect = range.getBoundingClientRect();
    if (nodeRect.height <= 0 || nodeRect.bottom <= viewportTop + 1) continue;

    // Binary search the smallest character offset whose bottom clears viewportTop + 1.
    let low = 0;
    let high = data.length - 1;
    let foundRect: DOMRect | null = null;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const rect = measureCharTop(range, textNode, mid);
      if (rect !== null && rect.bottom > viewportTop + 1) {
        high = mid;
        foundRect = rect;
      } else {
        low = mid + 1;
      }
    }
    // Prefer a non-whitespace glyph on the same visible line so line-break
    // whitespace cannot jump between lines on reflow.
    let offset = low;
    while (offset < data.length && /\s/u.test(data.charAt(offset))) {
      offset += 1;
    }
    if (offset >= data.length) offset = low;
    const rect = measureCharTop(range, textNode, offset) ?? foundRect;
    if (rect !== null && rect.bottom > viewportTop + 1) {
      return {
        textNode,
        textOffset: offset,
        textOffsetTop: rect.top - viewportTop,
      };
    }
  }
  return null;
}

/**
 * Capture a live reading anchor for `row` at the current scrollport top edge.
 * When `row` starts at or below `viewport.top`, `row` itself is exact; when
 * scrolled partway inside a tall `row`, descends to the deepest visible block
 * and (if still clipped above the top edge) to the top visible text glyph.
 */
export function captureLiveReadingAnchor(
  scroller: HTMLElement,
  row: HTMLElement,
  fallback: ChatScrollPosition,
  bottom: number,
): LiveReadingAnchor {
  const viewport = scroller.getBoundingClientRect();
  const viewportTop = viewport.top;
  const effectiveBottom = bottom > viewportTop ? bottom : viewport.bottom;
  const rowTop = row.getBoundingClientRect().top - viewportTop;
  if (rowTop >= -1) {
    return {
      fallback,
      element: row,
      elementOffsetTop: rowTop,
      textNode: null,
      textOffset: 0,
      textOffsetTop: 0,
    };
  }

  let current = row;
  let currentTop = rowTop;
  for (let depth = 0; depth < 24; depth += 1) {
    let nextChild: HTMLElement | null = null;
    let nextChildRect: DOMRect | null = null;
    for (let child = current.firstElementChild; child !== null; child = child.nextElementSibling) {
      if (!(child instanceof HTMLElement)) continue;
      if (!isBlockCandidate(child)) continue;
      const rect = child.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= viewportTop + 1) continue;
      if (rect.top >= effectiveBottom) break;
      nextChild = child;
      nextChildRect = rect;
      break;
    }
    if (nextChild === null || nextChildRect === null) break;

    const childTop = nextChildRect.top - viewportTop;
    if (childTop >= -1) {
      // Stop on the parent if its own text directly crosses viewportTop above this child
      // (e.g. an <li> whose lead paragraph wraps above a nested <ul>).
      if (hasDirectTextAboveChild(current, viewportTop, nextChildRect.top)) {
        break;
      }
      current = nextChild;
      currentTop = childTop;
      break;
    }
    current = nextChild;
    currentTop = childTop;
  }

  const textAnchor = currentTop < -1 ? captureTextLineAnchor(current, viewportTop) : null;
  return {
    fallback,
    element: current,
    elementOffsetTop: currentTop,
    textNode: textAnchor?.textNode ?? null,
    textOffset: textAnchor?.textOffset ?? 0,
    textOffsetTop: textAnchor?.textOffsetTop ?? 0,
  };
}

/** Build a fallback-only live anchor from a persisted `ChatScrollPosition`. */
export function liveAnchorFromPosition(
  position: ChatScrollPosition,
  row: HTMLElement | null,
): LiveReadingAnchor {
  return {
    fallback: position,
    element: row,
    elementOffsetTop: position.anchorTop,
    textNode: null,
    textOffset: 0,
    textOffsetTop: 0,
  };
}

/**
 * Compute how many pixels the anchored content drifted relative to its saved
 * viewport offset (`positive` means content moved down, requiring `scrollTop += delta`).
 */
export function measureLiveReadingAnchorDelta(
  anchor: LiveReadingAnchor,
  list: HTMLElement,
  scroller: HTMLElement,
  fallbackRow: HTMLElement | null,
): number | null {
  const viewportTop = scroller.getBoundingClientRect().top;
  if (
    anchor.textNode !== null &&
    anchor.textNode.isConnected &&
    list.contains(anchor.textNode) &&
    anchor.textOffset < anchor.textNode.data.length &&
    typeof document.createRange === "function"
  ) {
    const parent = anchor.textNode.parentElement;
    if (parent === null || parent.closest("[hidden]") === null) {
      const range = document.createRange();
      const rect = measureCharTop(range, anchor.textNode, anchor.textOffset);
      if (rect !== null) {
        return rect.top - viewportTop - anchor.textOffsetTop;
      }
    }
  }

  if (
    anchor.element !== null &&
    anchor.element.isConnected &&
    list.contains(anchor.element) &&
    anchor.element.closest("[hidden]") === null
  ) {
    const rect = anchor.element.getBoundingClientRect();
    if (rect.height > 0) {
      return rect.top - viewportTop - anchor.elementOffsetTop;
    }
  }

  if (fallbackRow !== null && fallbackRow.isConnected && fallbackRow.closest("[hidden]") === null) {
    return fallbackRow.getBoundingClientRect().top - viewportTop - anchor.fallback.anchorTop;
  }

  return null;
}
