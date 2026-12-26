/**
 * Zero-DOM-mutation visible-text range walker, collapsed-container auto-expander,
 * and CSS Custom Highlight API manager for in-conversation search.
 */
import { logicalToRawScrollTop, normalizedScrollMetrics } from "../scroll-metrics.ts";

import type { LoadedChatFindMatch } from "./find-loaded-model.ts";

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

const VISIBLE_HIGHLIGHT_SELECTOR =
  '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-chat-flow-kind="assistant-step"], [data-chat-flow-kind="tool-call"]';

const BLOCKING_OVERLAY_SELECTOR = [
  "[data-shortcut-modal]",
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

export interface FindDomWalkOptions {
  readonly includeReasoning?: boolean;
  readonly includeExpandedReasoning?: boolean;
  readonly includeToolSummaryButtons?: boolean;
}

function normalizeWalkOptions(options: boolean | FindDomWalkOptions | undefined): {
  readonly includeExpandedReasoning: boolean;
  readonly includeToolSummaryButtons: boolean;
} {
  if (typeof options === "boolean") {
    return { includeExpandedReasoning: options, includeToolSummaryButtons: false };
  }
  return {
    includeExpandedReasoning: options?.includeExpandedReasoning === true,
    includeToolSummaryButtons: options?.includeToolSummaryButtons === true,
  };
}

/** True when a button renders a tool row's clickable file-path summary rather than an action control. */
function isToolSummaryPathButton(button: Element, stopAt: Element): boolean {
  if (button.tagName !== "BUTTON") return false;
  if (button.querySelector("svg") !== null) return false;
  if (button.closest('[data-tool="ask_user_question"]') !== null) return false;
  return (
    stopAt.matches("[data-disclosure-row]") || button.closest("[data-disclosure-row]") !== null
  );
}

/** True when a text node lives inside a hidden or non-body UI control subtree. */
export function isExcludedTextNode(
  node: Text,
  stopAt: Element,
  options?: boolean | FindDomWalkOptions,
): boolean {
  const { includeExpandedReasoning, includeToolSummaryButtons } = normalizeWalkOptions(options);
  const selector =
    typeof options === "object" && options.includeReasoning
      ? EXCLUDED_ANCESTOR_WITH_REASONING_SELECTOR
      : EXCLUDED_ANCESTOR_SELECTOR;
  let parent = node.parentElement;
  let insideReasoningBody = false;
  while (parent !== null && parent !== stopAt) {
    if (includeExpandedReasoning && parent.hasAttribute("data-chat-reasoning-body")) {
      insideReasoningBody = true;
    }
    if (parent.matches(selector)) {
      const allowedReasoning =
        includeExpandedReasoning && insideReasoningBody && parent.matches('[data-variant="think"]');
      const allowedToolSummaryButton =
        includeToolSummaryButtons && isToolSummaryPathButton(parent, stopAt);
      if (!allowedReasoning && !allowedToolSummaryButton) {
        return true;
      }
    }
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
function buildFoldedDomText(root: Element, options?: boolean | FindDomWalkOptions): FoldedDomText {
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
  options?: boolean | FindDomWalkOptions,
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

const TOOL_SUMMARY_HEADER_SELECTOR = '[data-disclosure-row], [data-sample="bash"]';

function isInsideDisclosurePanel(el: Element, stopAt: Element): boolean {
  let current = el.parentElement;
  while (current !== null && current !== stopAt) {
    if (current.hasAttribute("data-phase")) return true;
    current = current.parentElement;
  }
  return false;
}

function findOwnToolSummaryRow(callScope: HTMLElement): HTMLElement | null {
  const rows = callScope.querySelectorAll<HTMLElement>(TOOL_SUMMARY_HEADER_SELECTOR);
  for (const row of rows) {
    if (
      row.closest("[data-chat-call-id]") === callScope &&
      !isInsideDisclosurePanel(row, callScope)
    ) {
      return row;
    }
  }
  return null;
}

/**
 * Collect all visible highlight `Range`s across mounted message bodies, expanded reasoning bodies,
 * and visible tool-call summary headers (excluding expanded tool output panels to stay aligned
 * with the model-level match counter).
 */
export function collectVisibleFindRanges(container: Element, foldedQuery: string): Range[] {
  if (foldedQuery.length === 0) return [];
  const rows = container.querySelectorAll<HTMLElement>(VISIBLE_HIGHLIGHT_SELECTOR);
  const ranges: Range[] = [];
  for (const row of rows) {
    if (row.hasAttribute("hidden") || row.hasAttribute("data-turn-process-hidden")) continue;
    if (row.getAttribute("data-chat-flow-kind") === "tool-call") {
      const summaryRows = row.querySelectorAll<HTMLElement>(TOOL_SUMMARY_HEADER_SELECTOR);
      if (summaryRows.length > 0) {
        for (const summaryRow of summaryRows) {
          if (isInsideDisclosurePanel(summaryRow, row)) continue;
          const found = findRangesInElement(summaryRow, foldedQuery, {
            includeToolSummaryButtons: true,
          });
          for (const range of found) ranges.push(range);
        }
      } else {
        const found = findRangesInElement(row, foldedQuery, {
          includeToolSummaryButtons: true,
        });
        for (const range of found) ranges.push(range);
      }
      continue;
    }
    const found = findRangesInElement(row, foldedQuery, { includeExpandedReasoning: true });
    for (const range of found) ranges.push(range);
  }
  return ranges;
}

export interface ResolvedLoadedMatchScope {
  readonly scope: HTMLElement;
  readonly includeExpandedReasoning: boolean;
  readonly includeToolSummaryButtons: boolean;
}

/** Resolve the mounted DOM subtree corresponding to a model-level `LoadedChatFindMatch`. */
export function resolveLoadedMatchScope(
  container: Element,
  match: LoadedChatFindMatch,
): ResolvedLoadedMatchScope | null {
  let scope: HTMLElement | null = null;
  if (match.flowKey !== undefined) {
    scope = container.querySelector<HTMLElement>(
      `[data-chat-flow-key="${escapeAttrValue(match.flowKey)}"]`,
    );
  }
  if (scope === null && match.nodeKey !== undefined) {
    scope = container.querySelector<HTMLElement>(
      `[data-chat-node-key="${escapeAttrValue(match.nodeKey)}"]`,
    );
  }
  if (scope === null) {
    scope = container.querySelector<HTMLElement>(
      `[data-chat-row-key="${escapeAttrValue(match.rowKey)}"]`,
    );
  }
  if (scope === null) return null;

  if (match.reasoningBlockIndex !== undefined) {
    const reasoningScope = scope.querySelector<HTMLElement>(
      `[data-chat-reasoning-index="${String(match.reasoningBlockIndex)}"]`,
    );
    if (reasoningScope === null) return null;
    const bodyScope = reasoningScope.querySelector<HTMLElement>("[data-chat-reasoning-body]");
    if (bodyScope === null) return null;
    return {
      scope: bodyScope,
      includeExpandedReasoning: true,
      includeToolSummaryButtons: false,
    };
  }

  if (match.callId !== undefined) {
    const callScope = scope.querySelector<HTMLElement>(
      `[data-chat-call-id="${escapeAttrValue(match.callId)}"]`,
    );
    const resolvedCall = callScope ?? scope;
    const summaryRow = findOwnToolSummaryRow(resolvedCall);
    return {
      scope: summaryRow ?? resolvedCall,
      includeExpandedReasoning: false,
      includeToolSummaryButtons: true,
    };
  }

  return {
    scope,
    includeExpandedReasoning: false,
    includeToolSummaryButtons: false,
  };
}

/**
 * Narrowly locate the DOM `Range` for a model-level `LoadedChatFindMatch` inside the mounted
 * transcript column (targeting exact flow node, expanded reasoning body, or tool-call summary row).
 */
export function locateLoadedMatchRange(
  container: Element,
  match: LoadedChatFindMatch,
  foldedQuery: string,
  options?: { readonly strictOccurrence?: boolean },
): Range | null {
  if (foldedQuery.length === 0) return null;
  const resolved = resolveLoadedMatchScope(container, match);
  if (resolved === null) return null;

  const ranges = findRangesInElement(resolved.scope, foldedQuery, {
    includeExpandedReasoning: resolved.includeExpandedReasoning,
    includeToolSummaryButtons: resolved.includeToolSummaryButtons,
  });
  if (ranges.length === 0) return null;
  if (options?.strictOccurrence === true) {
    const candidate = ranges[match.occurrenceInTarget];
    if (candidate === undefined) return null;
    // Earlier truncated code can hide occurrences and shift this visible range's index.
    const folded = resolved.scope.querySelectorAll(
      'button[data-code-fold-toggle][aria-expanded="false"]',
    );
    for (const toggle of folded) {
      if (
        toggle.compareDocumentPosition(candidate.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING
      )
        return null;
    }
  }
  return ranges[Math.min(match.occurrenceInTarget, ranges.length - 1)] ?? null;
}

/**
 * Temporarily expand collapsed code block(s) wrapping `target` (or inside `target` when `target`
 * is a message/reasoning scope) and return the clicked toggle buttons so the find controller can
 * cleanly re-collapse them when navigating away or closing.
 */
export function expandTransientCodeBlocks(target: Node | Element): HTMLButtonElement[] {
  const toggled: HTMLButtonElement[] = [];
  const startEl =
    target.nodeType === 1 /* Node.ELEMENT_NODE */ ? (target as Element) : target.parentElement;
  if (startEl === null) return toggled;

  const codeContent = startEl.closest<HTMLElement>("[data-code-block-content]");
  if (codeContent !== null) {
    const toggle = codeContent.parentElement?.querySelector<HTMLButtonElement>(
      'button[data-code-fold-toggle][aria-expanded="false"]',
    );
    if (toggle !== null && toggle !== undefined) {
      toggle.click();
      toggled.push(toggle);
    }
    return toggled;
  }

  const foldedToggles = startEl.querySelectorAll<HTMLButtonElement>(
    'button[data-code-fold-toggle][aria-expanded="false"]',
  );
  for (const toggle of foldedToggles) {
    toggle.click();
    toggled.push(toggle);
  }
  return toggled;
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

  // Never hijack shortcuts when focus is inside a right-sidebar / floating dockkit pane,
  // terminal (`.xterm`), or settings page outside this ChatView.
  if (
    targetEl !== null &&
    targetEl.closest("[data-dockkit-pane], [data-dockkit-float], .xterm, [data-settings-page]") !==
      null &&
    (scopeEl === null || !scopeEl.contains(targetEl))
  ) {
    return false;
  }

  const scopeOwnsTarget = (candidate: HTMLElement, target: Element): boolean => {
    if (candidate.contains(target)) return true;
    const findBar = target.closest("[data-chat-find-bar]");
    if (findBar !== null) {
      const contentHost = candidate.closest("[data-conversation-content]");
      if (contentHost !== null && contentHost.contains(findBar)) return true;
    }
    return false;
  };

  if (scopeEl === null) return true;
  if (scopeEl.closest("[hidden]") !== null) return false;
  const ownSplitPane = scopeEl.closest<HTMLElement>('[data-split-pane="true"]');
  if (
    ownSplitPane !== null &&
    ownSplitPane.getAttribute("data-split-focused") === "false" &&
    (targetEl === null || !scopeOwnsTarget(scopeEl, targetEl))
  ) {
    return false;
  }

  const scopes = Array.from(doc.querySelectorAll<HTMLElement>("[data-chat-find-scope]"));
  if (scopes.length <= 1) return true;

  const activeOwner =
    targetEl !== null
      ? scopes.find((candidate) => scopeOwnsTarget(candidate, targetEl))
      : undefined;
  if (activeOwner !== undefined) {
    return activeOwner === scopeEl;
  }
  if (mode === "escape") {
    return true;
  }
  const focusedSplitScope = scopes.find(
    (candidate) =>
      candidate
        .closest<HTMLElement>('[data-split-pane="true"]')
        ?.getAttribute("data-split-focused") === "true",
  );
  if (focusedSplitScope !== undefined) {
    return focusedSplitScope === scopeEl;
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

  // 1. If the match resides inside a height-capped process group body, scroll the inner scroller first.
  const innerProcessBody = anchorEl.closest<HTMLElement>("[data-step-process-body]");
  if (
    innerProcessBody !== null &&
    innerProcessBody.scrollHeight > innerProcessBody.clientHeight + 1 &&
    typeof target.getBoundingClientRect === "function"
  ) {
    const innerRect = target.getBoundingClientRect();
    const bodyRect = innerProcessBody.getBoundingClientRect();
    if (innerRect.height > 0 && bodyRect.height > 0) {
      const offsetTop = innerRect.top - bodyRect.top;
      if (offsetTop < 24 || innerRect.bottom > bodyRect.bottom - 24) {
        const innerMetrics = normalizedScrollMetrics(innerProcessBody);
        const nextInnerTop = logicalToRawScrollTop(
          innerMetrics.top + offsetTop - bodyRect.height * 0.4,
          innerMetrics.floor,
          innerMetrics.reversed,
        );
        if (typeof innerProcessBody.scrollTo === "function") {
          innerProcessBody.scrollTo({ top: nextInnerTop, behavior: "auto" });
        } else {
          innerProcessBody.scrollTop = nextInnerTop;
        }
      }
    }
  }

  // 2. Scroll the outer conversation scrollport with safe margins clear of headerInset and the Find Bar.
  const scroller = findScrollContainer(anchorEl);
  const targetRect =
    typeof target.getBoundingClientRect === "function"
      ? target.getBoundingClientRect()
      : anchorEl.getBoundingClientRect();
  if (scroller !== null && targetRect.height > 0) {
    const scrollerRect = scroller.getBoundingClientRect();
    const visibleTop = scrollerRect.top + topMarginPx;
    const visibleBottom = scrollerRect.bottom - 32;
    if (targetRect.top >= visibleTop && targetRect.bottom <= visibleBottom) {
      return;
    }
    const desiredOffset = Math.max(topMarginPx + 16, scrollerRect.height * 0.35);
    const delta = targetRect.top - (scrollerRect.top + desiredOffset);
    const metrics = normalizedScrollMetrics(scroller);
    scroller.scrollTo({
      top: logicalToRawScrollTop(metrics.top + delta, metrics.floor, metrics.reversed),
      behavior,
    });
    return;
  }

  anchorEl.scrollIntoView?.({ behavior, block: "center" });
}
