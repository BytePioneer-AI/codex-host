/**
 * Zero-DOM-mutation visible-text range walker, collapsed-container auto-expander,
 * and CSS Custom Highlight API manager for in-conversation search.
 */
import { logicalToRawScrollTop, normalizedScrollMetrics } from "../scroll-metrics.ts";

export const FIND_HIGHLIGHT_ALL = "codexhost-find-match";
export const FIND_HIGHLIGHT_ACTIVE = "codexhost-find-active";

export interface DomFindMatch {
  readonly range: Range;
  readonly messageEl: HTMLElement;
  readonly seq?: number;
  readonly messageId?: string;
  readonly occurrenceInMessage: number;
}

const VISIBLE_MESSAGE_SELECTOR =
  '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-chat-flow-kind="assistant-step"]';

const EXCLUDED_ANCESTOR_PARTS = [
  ".katex-mathml",
  "annotation",
  "math",
  "[data-user-bubble-toggle-row]",
  "[data-user-bubble-toggle]",
  "[data-code-block-banner]",
  "[data-code-block-controls]",
  "[data-code-fold-toggle]",
  "[data-turn-tail]",
  "[data-turn-navigation]",
  "[data-chat-find-bar]",
  "[data-chat-actions]",
  "[data-json-block]",
  "button",
  "svg",
  "style",
  "script",
  "noscript",
  "template",
  "[aria-hidden='true']",
  "[hidden]",
] as const;

const EXCLUDED_ANCESTOR_SELECTOR = [...EXCLUDED_ANCESTOR_PARTS, '[data-variant="think"]'].join(
  ", ",
);
const EXCLUDED_ANCESTOR_WITH_REASONING_SELECTOR = EXCLUDED_ANCESTOR_PARTS.join(", ");

const BLOCKING_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([data-chat-find-bar])',
  '[role="alertdialog"]',
  '[role="menu"]',
  "[data-radix-popper-content-wrapper]",
  "[data-image-preview-dialog]",
].join(", ");

interface CharMapping {
  readonly node: Text;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface FoldedDomText {
  readonly text: string;
  readonly map: readonly CharMapping[];
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/gu, "\\$&");
}

function isWhitespaceChar(ch: string): boolean {
  return /\s/u.test(ch);
}

/** True when the runtime supports the CSS Custom Highlight API (`CSS.highlights` + `Highlight`). */
export function supportsCustomHighlights(): boolean {
  return (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    CSS.highlights != null &&
    typeof Highlight !== "undefined"
  );
}

const DEFAULT_HIGHLIGHT_OWNER = Symbol("codexhost-find-default");
const highlightOwners = new Map<
  symbol,
  { readonly allRanges: readonly Range[]; readonly activeRange: Range | null }
>();

function syncCustomHighlightRegistry(): void {
  if (!supportsCustomHighlights()) return;
  const registry = CSS.highlights;
  const mergedAll: Range[] = [];
  const mergedActive: Range[] = [];
  for (const entry of highlightOwners.values()) {
    for (const r of entry.allRanges) mergedAll.push(r);
    if (entry.activeRange !== null) mergedActive.push(entry.activeRange);
  }
  if (mergedAll.length === 0) {
    registry.delete(FIND_HIGHLIGHT_ALL);
  } else {
    registry.set(FIND_HIGHLIGHT_ALL, new Highlight(...mergedAll));
  }
  if (mergedActive.length === 0) {
    registry.delete(FIND_HIGHLIGHT_ACTIVE);
  } else {
    registry.set(FIND_HIGHLIGHT_ACTIVE, new Highlight(...mergedActive));
  }
}

/** Apply `codexhost-find-match` and `codexhost-find-active` highlights without mutating the DOM. */
export function applyFindHighlights(
  allRanges: readonly Range[],
  activeRange: Range | null,
  owner: symbol = DEFAULT_HIGHLIGHT_OWNER,
): void {
  if (allRanges.length === 0 && activeRange === null) {
    highlightOwners.delete(owner);
  } else {
    highlightOwners.set(owner, { allRanges, activeRange });
  }
  syncCustomHighlightRegistry();
}

/** Remove in-conversation find highlights (for `owner`, or all owners when omitted) from `CSS.highlights`. */
export function clearFindHighlights(owner?: symbol): void {
  if (owner === undefined) {
    highlightOwners.clear();
  } else {
    highlightOwners.delete(owner);
  }
  syncCustomHighlightRegistry();
}

/** True when a text node lives inside a hidden or non-body UI control subtree. */
export function isExcludedTextNode(
  node: Text,
  stopAt: Element,
  options?: { readonly includeReasoning?: boolean },
): boolean {
  const selector = options?.includeReasoning
    ? EXCLUDED_ANCESTOR_WITH_REASONING_SELECTOR
    : EXCLUDED_ANCESTOR_SELECTOR;
  let parent = node.parentElement;
  while (parent !== null && parent !== stopAt) {
    if (parent.matches(selector)) return true;
    parent = parent.parentElement;
  }
  return false;
}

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

function nearestBlockAncestor(node: Text, stopAt: Element): Element {
  let current = node.parentElement;
  while (current !== null && current !== stopAt) {
    if (BLOCK_BOUNDARY_TAGS.has(current.tagName)) return current;
    current = current.parentElement;
  }
  return stopAt;
}

/**
 * Walk visible text nodes under `root`, collapsing whitespace runs to a single space and
 * inserting a space across block-level element boundaries (`<p>`, `<li>`, `<pre>`, `<br>`, etc.)
 * while preserving exact `{ node, startOffset, endOffset }` character mappings back to the DOM.
 */
function buildFoldedDomText(
  root: Element,
  options?: { readonly includeReasoning?: boolean },
): FoldedDomText {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 5 /* NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT */);
  const chars: string[] = [];
  const map: CharMapping[] = [];
  let prevWasSpace = true;
  let prevBlock: Element | null = null;
  let sawLineBreakElement = false;

  let current = walker.nextNode();
  while (current !== null) {
    if (current.nodeType === 1 /* Node.ELEMENT_NODE */) {
      const el = current as Element;
      if (el.tagName === "BR" || el.tagName === "HR") {
        sawLineBreakElement = true;
      }
      current = walker.nextNode();
      continue;
    }
    const textNode = current as Text;
    if (!isExcludedTextNode(textNode, root, options)) {
      const block = nearestBlockAncestor(textNode, root);
      const crossedBlockBoundary =
        prevBlock !== null && (block !== prevBlock || sawLineBreakElement);
      const raw = textNode.data;
      let emittedFromNode = false;
      for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (ch === undefined || ch === "\0") continue;
        if (isWhitespaceChar(ch)) {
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
        const lower = ch.toLowerCase();
        for (let k = 0; k < lower.length; k += 1) {
          const lowerCh = lower[k];
          if (lowerCh === undefined) continue;
          chars.push(lowerCh);
          map.push({ node: textNode, startOffset: i, endOffset: i + 1 });
        }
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

  // Trim trailing folded space to match `foldSearchText`.
  while (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    map.pop();
  }

  return { text: chars.join(""), map };
}

/** Find all non-overlapping literal case-insensitive `Range`s for `foldedQuery` inside `root`. */
export function findRangesInElement(
  root: Element,
  foldedQuery: string,
  options?: { readonly includeReasoning?: boolean },
): Range[] {
  if (foldedQuery.length === 0) return [];
  const { text, map } = buildFoldedDomText(root, options);
  if (text.length < foldedQuery.length) return [];

  const doc = root.ownerDocument;
  const ranges: Range[] = [];
  let pos = 0;
  while (pos <= text.length - foldedQuery.length) {
    const idx = text.indexOf(foldedQuery, pos);
    if (idx < 0) break;
    const endIdx = idx + foldedQuery.length - 1;
    const startMap = map[idx];
    const endMap = map[endIdx];
    if (startMap !== undefined && endMap !== undefined) {
      const range = doc.createRange();
      range.setStart(startMap.node, startMap.startOffset);
      range.setEnd(endMap.node, endMap.endOffset);
      ranges.push(range);
    }
    pos = idx + foldedQuery.length;
  }
  return ranges;
}

/** Collect all visible message-body matches across the rendered conversation container. */
export function collectConversationMatches(
  container: Element,
  foldedQuery: string,
): DomFindMatch[] {
  if (foldedQuery.length === 0) return [];
  const rows = container.querySelectorAll<HTMLElement>(VISIBLE_MESSAGE_SELECTOR);
  const matches: DomFindMatch[] = [];
  for (const row of rows) {
    if (row.hasAttribute("hidden") || row.hasAttribute("data-turn-process-hidden")) continue;
    const seqAttr = row.getAttribute("data-chat-seq");
    const parsedSeq = seqAttr !== null ? Number(seqAttr) : NaN;
    const seq = Number.isFinite(parsedSeq) ? parsedSeq : undefined;
    const messageIdAttr = row.getAttribute("data-message-id");
    const messageId =
      messageIdAttr !== null && messageIdAttr.length > 0 ? messageIdAttr : undefined;
    const ranges = findRangesInElement(row, foldedQuery);
    for (const [i, range] of ranges.entries()) {
      matches.push({
        range,
        messageEl: row,
        ...(seq !== undefined ? { seq } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        occurrenceInMessage: i,
      });
    }
  }
  return matches;
}

function isVisibleBodyMessage(el: HTMLElement): boolean {
  return (
    el.matches(VISIBLE_MESSAGE_SELECTOR) &&
    !el.matches('[data-variant="think"]') &&
    el.closest('[data-variant="think"]') === null
  );
}

/** Locate a rendered message row by `messageId` first, then by `seq`, preferring body nodes over reasoning blocks. */
export function findMessageElement(
  container: Element,
  target: { readonly seq?: number; readonly messageId?: string },
): HTMLElement | null {
  const explicitMessageId =
    typeof target.messageId === "string" && target.messageId.length > 0
      ? target.messageId
      : undefined;
  if (explicitMessageId !== undefined) {
    const byIdCandidates = container.querySelectorAll<HTMLElement>(
      `[data-message-id="${escapeAttrValue(explicitMessageId)}"]`,
    );
    for (const candidate of byIdCandidates) {
      if (isVisibleBodyMessage(candidate)) return candidate;
    }
    const firstById = byIdCandidates[0] ?? null;
    if (firstById !== null) return firstById;
  }
  if (typeof target.seq === "number" && Number.isFinite(target.seq)) {
    const bySeqCandidates = container.querySelectorAll<HTMLElement>(
      `[data-chat-seq="${String(target.seq)}"]`,
    );
    let fallback: HTMLElement | null = null;
    for (const candidate of bySeqCandidates) {
      const domMessageId = candidate.getAttribute("data-message-id");
      if (explicitMessageId !== undefined && domMessageId && domMessageId !== explicitMessageId) {
        continue;
      }
      if (isVisibleBodyMessage(candidate)) return candidate;
      if (fallback === null) fallback = candidate;
    }
    if (fallback !== null) return fallback;
  }
  return null;
}

/**
 * Expand any collapsed user message bubble, collapsed code block, or `hidden="until-found"`
 * container wrapping `target` (or inside `target` if `target` is a message root).
 * Returns `true` if at least one collapsed container was expanded.
 */
export function expandCollapsedAncestors(target: Node | Element): boolean {
  let expanded = false;
  const startEl =
    target.nodeType === 1 /* Node.ELEMENT_NODE */ ? (target as Element) : target.parentElement;
  if (startEl === null) return false;

  // 1. Expand collapsed user message bubble (ancestor or descendant of message root).
  const collapsedBubble =
    startEl.closest<HTMLElement>("[data-user-bubble-collapsed]") ??
    startEl.querySelector<HTMLElement>("[data-user-bubble-collapsed]");
  if (collapsedBubble !== null) {
    const toggle = collapsedBubble.querySelector<HTMLButtonElement>(
      'button[data-user-bubble-toggle][aria-expanded="false"]',
    );
    if (toggle !== null) {
      toggle.click();
      expanded = true;
    }
  }

  // 2. Expand collapsed code block(s) containing the target (or inside a targeted message).
  const codeContent = startEl.closest<HTMLElement>("[data-code-block-content]");
  if (codeContent !== null) {
    const card = codeContent.parentElement;
    const toggle = card?.querySelector<HTMLButtonElement>(
      'button[data-code-fold-toggle][aria-expanded="false"]',
    );
    if (toggle !== null) {
      toggle.click();
      expanded = true;
    }
  } else {
    const foldedToggles = startEl.querySelectorAll<HTMLButtonElement>(
      'button[data-code-fold-toggle][aria-expanded="false"]',
    );
    for (const toggle of foldedToggles) {
      toggle.click();
      expanded = true;
    }
  }

  // 3. Reveal any `hidden="until-found"` ancestors.
  let ancestor: HTMLElement | null = startEl as HTMLElement;
  while (ancestor !== null) {
    if (ancestor.getAttribute("hidden") === "until-found") {
      ancestor.dispatchEvent(new Event("beforematch", { bubbles: true }));
      expanded = true;
    }
    ancestor = ancestor.parentElement;
  }

  return expanded;
}

/** True when a modal, popover, menu, or lightbox is currently open above the conversation. */
export function hasBlockingOverlayAboveConversation(doc: Document): boolean {
  const overlays = doc.querySelectorAll<HTMLElement>(BLOCKING_OVERLAY_SELECTOR);
  for (const el of overlays) {
    if (el.hasAttribute("hidden")) continue;
    if (el.getAttribute("aria-hidden") === "true") continue;
    return true;
  }
  return false;
}

/**
 * Determine whether a `ChatView` find scope should handle a global `Cmd/Ctrl+F` or `Escape` event.
 * Yields to already-handled events (such as right-sidebar document preview `use-document-find`),
 * external dockkit panes, and sibling split-view `ChatView` scopes when focus is elsewhere.
 */
export function shouldHandleChatFindKeyEvent(
  event: { readonly defaultPrevented?: boolean; readonly target?: EventTarget | null },
  doc: Document,
  scopeEl: HTMLElement | null,
  mode: "open" | "escape",
): boolean {
  if (event.defaultPrevented === true) return false;
  if (hasBlockingOverlayAboveConversation(doc)) return false;

  const targetEl =
    event.target instanceof Element
      ? event.target
      : doc.activeElement instanceof Element
        ? doc.activeElement
        : null;

  // Never hijack shortcuts when focus is inside a right-sidebar / floating dockkit pane outside this ChatView.
  if (
    targetEl !== null &&
    targetEl.closest("[data-dockkit-pane], [data-dockkit-float]") !== null &&
    (scopeEl === null || !scopeEl.contains(targetEl))
  ) {
    return false;
  }

  if (scopeEl === null) return true;
  const scopes = Array.from(doc.querySelectorAll<HTMLElement>("[data-chat-find-scope]"));
  if (scopes.length <= 1) return true;

  const activeOwner =
    targetEl !== null ? scopes.find((candidate) => candidate.contains(targetEl)) : undefined;
  if (activeOwner !== undefined) {
    return activeOwner === scopeEl;
  }
  if (mode === "escape") {
    return true;
  }
  return scopes[0] === scopeEl;
}

function findScrollContainer(element: Element): HTMLElement | null {
  const shared = element.closest<HTMLElement>("[data-conversation-scroll]");
  if (shared !== null) return shared;
  let current = element.parentElement;
  while (current !== null) {
    if (typeof getComputedStyle === "function") {
      const overflowY = getComputedStyle(current).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") return current;
    }
    current = current.parentElement;
  }
  return null;
}

/**
 * Scroll a DOM `Range` or `Element` into view while preserving a top margin (`topMarginPx`)
 * so the floating Find Bar never obscures the matched line.
 */
export function scrollRangeIntoViewWithMargin(target: Range | Element, topMarginPx = 76): void {
  const anchorEl =
    target instanceof Element
      ? target
      : target.startContainer.nodeType === 1
        ? (target.startContainer as Element)
        : target.startContainer.parentElement;
  if (anchorEl === null) return;

  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  const behavior: ScrollBehavior = reducedMotion ? "auto" : "smooth";

  const scroller = findScrollContainer(anchorEl);
  const targetRect = target.getBoundingClientRect();
  if (scroller !== null && targetRect.height > 0) {
    const scrollerRect = scroller.getBoundingClientRect();
    const visibleTop = scrollerRect.top + topMarginPx;
    const visibleBottom = scrollerRect.bottom - 32;
    if (targetRect.top >= visibleTop && targetRect.bottom <= visibleBottom) {
      return;
    }
    const desiredOffset = Math.max(topMarginPx, scrollerRect.height * 0.35);
    const delta = targetRect.top - (scrollerRect.top + desiredOffset);
    const metrics = normalizedScrollMetrics(scroller);
    scroller.scrollTo({
      top: logicalToRawScrollTop(metrics.top + delta, metrics.floor, metrics.reversed),
      behavior,
    });
    return;
  }

  anchorEl.scrollIntoView({ behavior, block: "center" });
}
