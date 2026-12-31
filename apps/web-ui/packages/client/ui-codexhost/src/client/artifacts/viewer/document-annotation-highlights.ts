/**
 * Self-contained DOM highlight & numbered anchor badge overlay for rendered document annotations.
 * Wraps matching text ranges across inline nodes using `<mark>` without disturbing surrounding DOM
 * event handlers, and restores the original normalized text nodes cleanly on disposal.
 */
import type { ArtifactCommentRecord } from "@codexhost/shared-contracts/artifacts";
import css from "./document-annotation-highlights.module.css";

export interface ApplyDocumentAnnotationHighlightsOptions {
  readonly selectedCommentId?: string | null | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
}

interface TextSegment {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

interface IndexedTextNode {
  readonly node: Text;
  readonly block: Element | null;
}

interface NormalizedCharPos {
  readonly node: Text;
  readonly offset: number;
}

const SKIPPED_ANCESTOR_SELECTOR =
  "pre, script, style, textarea, noscript, [data-artifact-comment-highlight], [data-artifact-comment-badge]";

const BLOCK_TAG_NAMES = new Set([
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

function isEligibleDocumentComment(comment: ArtifactCommentRecord): boolean {
  return (
    comment.anchor.kind === "document_text" &&
    comment.status !== "resolved" &&
    comment.anchorStatus !== "stale"
  );
}

/**
 * Computes the deterministic 1-based numbering map for active, non-stale `document_text`
 * annotations so inline document badges and drawer cards share the exact same `#1, #2, ...` order.
 */
export function buildDocumentAnnotationIndexMap(
  comments: readonly ArtifactCommentRecord[],
): ReadonlyMap<string, number> {
  const indexById = new Map<string, number>();
  let nextIndex = 1;
  for (const comment of comments) {
    if (!isEligibleDocumentComment(comment)) continue;
    indexById.set(comment.id, nextIndex);
    nextIndex += 1;
  }
  return indexById;
}

function findNearestBlockAncestor(node: Node, root: HTMLElement): Element | null {
  let current: Node | null = node.parentNode;
  while (current !== null && current !== root) {
    if (current.nodeType === 1) {
      const el = current as Element;
      if (BLOCK_TAG_NAMES.has(el.tagName)) return el;
    }
    current = current.parentNode;
  }
  return root;
}

function collectEligibleTextNodes(container: HTMLElement): IndexedTextNode[] {
  const doc = container.ownerDocument;
  const showText = doc.defaultView?.NodeFilter?.SHOW_TEXT ?? 4;
  const walker = doc.createTreeWalker(container, showText);
  const nodes: IndexedTextNode[] = [];

  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    if (textNode.data.length > 0) {
      const parentEl = textNode.parentElement;
      if (parentEl !== null && parentEl.closest(SKIPPED_ANCESTOR_SELECTOR) === null) {
        nodes.push({
          node: textNode,
          block: findNearestBlockAncestor(textNode, container),
        });
      }
    }
    current = walker.nextNode();
  }
  return nodes;
}

function findRawQuoteSegments(
  nodes: readonly IndexedTextNode[],
  quote: string,
): TextSegment[] | null {
  if (nodes.length === 0 || quote.length === 0) return null;
  let fullText = "";
  const ranges: Array<{ readonly node: Text; readonly start: number; readonly end: number }> = [];

  for (const item of nodes) {
    const start = fullText.length;
    fullText += item.node.data;
    ranges.push({ node: item.node, start, end: fullText.length });
  }

  const matchStart = fullText.indexOf(quote);
  if (matchStart === -1) return null;
  const matchEnd = matchStart + quote.length;

  const segments: TextSegment[] = [];
  for (const range of ranges) {
    if (range.end <= matchStart) continue;
    if (range.start >= matchEnd) break;
    const segStart = Math.max(0, matchStart - range.start);
    const segEnd = Math.min(range.node.data.length, matchEnd - range.start);
    if (segEnd > segStart) {
      segments.push({ node: range.node, start: segStart, end: segEnd });
    }
  }
  return segments.length > 0 ? segments : null;
}

function findNormalizedQuoteSegments(
  nodes: readonly IndexedTextNode[],
  quote: string,
): TextSegment[] | null {
  const normalizedQuote = quote.replace(/\s+/gu, " ").trim();
  if (nodes.length === 0 || normalizedQuote.length === 0) return null;

  const chars: string[] = [];
  const positions: Array<NormalizedCharPos | null> = [];
  let prevWasSpace = true;
  let prevBlock: Element | null = null;

  for (const item of nodes) {
    if (prevBlock !== null && item.block !== prevBlock && !prevWasSpace) {
      chars.push(" ");
      positions.push(null);
      prevWasSpace = true;
    }
    prevBlock = item.block;

    const data = item.node.data;
    for (let offset = 0; offset < data.length; offset += 1) {
      const ch = data[offset]!;
      if (/\s/u.test(ch)) {
        if (!prevWasSpace) {
          chars.push(" ");
          positions.push({ node: item.node, offset });
          prevWasSpace = true;
        }
      } else {
        chars.push(ch);
        positions.push({ node: item.node, offset });
        prevWasSpace = false;
      }
    }
  }

  const normalizedText = chars.join("");
  const matchStart = normalizedText.indexOf(normalizedQuote);
  if (matchStart === -1) return null;
  const matchEnd = matchStart + normalizedQuote.length;

  let firstPos: NormalizedCharPos | null = null;
  let lastPos: NormalizedCharPos | null = null;
  for (let i = matchStart; i < matchEnd; i += 1) {
    const pos = positions[i] ?? null;
    if (pos === null) continue;
    if (firstPos === null) firstPos = pos;
    lastPos = pos;
  }
  if (firstPos === null || lastPos === null) return null;

  const segments: TextSegment[] = [];
  let capturing = false;
  for (const item of nodes) {
    if (item.node === firstPos.node) capturing = true;
    if (!capturing) continue;

    const segStart = item.node === firstPos.node ? firstPos.offset : 0;
    const segEnd = item.node === lastPos.node ? lastPos.offset + 1 : item.node.data.length;
    if (segEnd > segStart) {
      segments.push({ node: item.node, start: segStart, end: segEnd });
    }

    if (item.node === lastPos.node) break;
  }
  return segments.length > 0 ? segments : null;
}

function locateQuoteSegments(
  nodes: readonly IndexedTextNode[],
  quote: string,
): TextSegment[] | null {
  return findRawQuoteSegments(nodes, quote) ?? findNormalizedQuoteSegments(nodes, quote);
}

function wrapTextSegment(
  segment: TextSegment,
  commentId: string,
  index: number,
  selected: boolean,
  onSelectComment: ((commentId: string) => void) | undefined,
): HTMLElement | null {
  const { node, start, end } = segment;
  if (node.parentNode === null || start < 0 || end > node.data.length || end <= start) {
    return null;
  }

  let target = node;
  if (start > 0) {
    target = target.splitText(start);
  }
  const length = end - start;
  if (length < target.data.length) {
    target.splitText(length);
  }

  const doc = target.ownerDocument;
  const mark = doc.createElement("mark");
  mark.className = selected ? `${css.highlight} ${css.highlightSelected}` : css.highlight;
  mark.dataset.artifactCommentHighlight = commentId;
  mark.dataset.artifactHighlightId = commentId;
  mark.dataset.artifactHighlightIndex = String(index);
  if (selected) mark.dataset.selected = "true";

  if (onSelectComment !== undefined) {
    mark.addEventListener("click", (event) => {
      const selection = doc.defaultView?.getSelection?.();
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        return;
      }
      event.stopPropagation();
      onSelectComment(commentId);
    });
  }

  target.parentNode?.insertBefore(mark, target);
  mark.appendChild(target);
  return mark;
}

/**
 * Applies warm inline `<mark>` highlights and trailing numbered anchor pills to rendered document
 * text inside `container` for all active, non-stale `document_text` annotations.
 * Returns an idempotent `cleanup()` callback that unwraps all highlights, removes anchor pills,
 * and normalizes affected parent nodes back to their original text nodes.
 */
export function applyDocumentAnnotationHighlights(
  container: HTMLElement,
  comments: readonly ArtifactCommentRecord[],
  options: ApplyDocumentAnnotationHighlightsOptions = {},
): () => void {
  const { selectedCommentId = null, onSelectComment } = options;
  const indexById = buildDocumentAnnotationIndexMap(comments);
  if (indexById.size === 0) return () => {};

  const createdMarks: HTMLElement[] = [];
  const createdBadges: HTMLButtonElement[] = [];

  for (const comment of comments) {
    const index = indexById.get(comment.id);
    if (index === undefined || comment.anchor.kind !== "document_text") continue;

    const quote = comment.anchor.quote;
    const nodes = collectEligibleTextNodes(container);
    const segments = locateQuoteSegments(nodes, quote);
    if (segments === null || segments.length === 0) continue;

    const isSelected = selectedCommentId === comment.id;
    let lastMark: HTMLElement | null = null;

    // Wrap segments from back to front so splitting never invalidates earlier offsets.
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const mark = wrapTextSegment(segments[i]!, comment.id, index, isSelected, onSelectComment);
      if (mark !== null) {
        createdMarks.push(mark);
        if (lastMark === null) lastMark = mark;
      }
    }

    if (lastMark !== null && lastMark.parentNode !== null) {
      const doc = lastMark.ownerDocument;
      const badge = doc.createElement("button");
      badge.type = "button";
      badge.className = isSelected ? `${css.badge} ${css.badgeSelected}` : css.badge;
      badge.textContent = String(index);
      badge.dataset.artifactCommentBadge = comment.id;
      badge.dataset.artifactHighlightId = comment.id;
      badge.dataset.artifactHighlightIndex = String(index);
      badge.setAttribute("aria-label", `#${index}`);
      if (isSelected) badge.dataset.selected = "true";

      if (onSelectComment !== undefined) {
        badge.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          onSelectComment(comment.id);
        });
      }

      lastMark.after(badge);
      createdBadges.push(badge);
    }
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;

    for (let i = createdBadges.length - 1; i >= 0; i -= 1) {
      createdBadges[i]!.remove();
    }

    const parentsToNormalize = new Set<Node>();
    for (let i = createdMarks.length - 1; i >= 0; i -= 1) {
      const mark = createdMarks[i]!;
      const parent = mark.parentNode;
      if (parent === null) continue;
      while (mark.firstChild !== null) {
        parent.insertBefore(mark.firstChild, mark);
      }
      parent.removeChild(mark);
      parentsToNormalize.add(parent);
    }

    for (const parent of parentsToNormalize) {
      parent.normalize();
    }
  };
}

/**
 * Scrolls the first highlighted `<mark>` for `commentId` inside `container` into view.
 * Returns `true` when a matching highlight element was found.
 */
export function scrollToDocumentAnnotationHighlight(
  container: HTMLElement,
  commentId: string,
): boolean {
  const highlights = container.querySelectorAll<HTMLElement>("[data-artifact-comment-highlight]");
  for (const el of highlights) {
    if (el.dataset.artifactCommentHighlight === commentId) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      return true;
    }
  }
  return false;
}
