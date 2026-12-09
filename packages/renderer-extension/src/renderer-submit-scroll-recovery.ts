import { committedReactAncestors } from "@codexhost/desktop-control/renderer-bindings";

import {
  CODEX_COMPOSER_SELECTOR,
  EDITOR_SELECTOR,
  composerForEditor,
  editorForElement,
  sendButtonWithin,
} from "./renderer-composer-dom.js";
import { findComposerDomIdentity } from "./versioned-renderer-adapter.js";

const SCROLL_CONTAINER_SELECTOR = ".thread-scroll-container";
const LAYOUT_ROOT_SELECTOR = "[data-request-input-activity-root]";
const TRANSCRIPT_CONTENT_SELECTOR = "[data-thread-user-message-navigation-content]";
const SCROLL_FOOTER_SELECTOR = '[data-thread-scroll-footer="true"]';
const TURN_KEY_ATTRIBUTE = "data-turn-key";
const TURN_KEY_SELECTOR = `[${TURN_KEY_ATTRIBUTE}]`;
const PENDING_USER_TURN_PREFIX = "pending-user-message:";
const USER_MESSAGE_BUBBLE_SELECTOR = "[data-user-message-bubble]";
const USER_ATTACHMENT_SELECTOR =
  '[aria-label="User attachment"], img[alt="User attachment"], [data-composer-attachment-pill], [data-thread-navigation-content="attachment"]';
const USER_SUBMISSION_ITEM_SELECTOR = `${USER_MESSAGE_BUBBLE_SELECTOR}, ${USER_ATTACHMENT_SELECTOR}`;
const SCROLL_TO_BOTTOM_BUTTON_CLASS = "group/scroll-to-bottom";
const QUEUED_STEER_EXCLUDE_ATTRIBUTE = "data-markdown-copy";

const NEAR_BOTTOM_THRESHOLD_PX = 300;
const DEFAULT_SETTLE_DELAY_MS = 120;
const DEFAULT_MAX_WATCH_MS = 2_500;
const CLIP_TOLERANCE_PX = 8;
const MIN_VISIBLE_OPENING_PX = 48;
const DUPLICATE_SUBMIT_WINDOW_MS = 100;
const SCROLL_DELTA_TOLERANCE_PX = 2;
const MAX_RETARGET_RESETS = 3;
const MAX_CONTROLLER_FIBER_DEPTH = 32;
const MAX_QUEUED_STEER_FIBER_DEPTH = 24;

const SCROLL_NAVIGATION_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Spacebar",
]);

export type SubmitScrollTrigger = "enter" | "click" | "submit" | "queued-steer";

export interface NativeResponseSpacerController {
  getHeightPx?: () => number;
  scrollToBottom?: (options?: { source?: string }) => void;
}

export interface NativeThreadScrollController {
  getScrollElement: () => Element | null;
  getLastScrollDistanceFromBottomPx?: (options?: { includePendingUserScroll?: boolean }) => number;
  getResponseSpacer: () => NativeResponseSpacerController | null;
  scrollToBottom: (options?: { source?: string; followContentGrowth?: boolean }) => void;
}

export interface RendererSubmitScrollContractInspection {
  /** Thread scroll containers rendered in the active document. */
  scrollContainerCount: number;
  /** Scroll containers backed by a verified committed ThreadScrollController binding. */
  verifiedControllerCount: number;
  /** Scroll footer containers hosting the Composer and queued-message controls. */
  footerCount: number;
}

export interface RendererSubmitScrollRecoveryOptions {
  /** Delay (ms) after a submitted user turn/bubble renders so Desktop's own reveal runs first. Defaults to 120. */
  settleDelayMs?: number;
  /** Hard upper bound (ms) a post-submit watch remains active. Defaults to 2500. */
  maxWatchMs?: number;
}

export interface RendererSubmitScrollRecovery {
  notifySubmission(composer: Element, trigger?: SubmitScrollTrigger): void;
  dispose(): void;
}

interface ActiveSubmitWatch {
  trigger: SubmitScrollTrigger;
  composer: Element | null;
  footer: Element | null;
  scrollContainer: HTMLElement;
  layoutRoot: Element;
  conversationId: string | null;
  initialHref: string | null;
  initialEditorText: string;
  initialEditorBreakCount: number;
  initialLastTurn: Element | null;
  initialLastTurnKey: string | null;
  initialTurnKeys: Set<string>;
  initialLastUserItem: Element | null;
  initialLastTurnUserItemCount: number;
  startedAtMs: number;
  lastSampledScrollTop: number;
  detectedTarget: Element | null;
  detectedTargetTurnKey: string | null;
  retargetCount: number;
  settleTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  mutationScanFrame: number | null;
  mutationScanQueued: boolean;
  observer: MutationObserver | null;
  removeUserScrollListeners: () => void;
  cancelled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isScrollableElement(element: Element | null): element is HTMLElement {
  return (
    element !== null &&
    element.nodeType === 1 &&
    typeof (element as HTMLElement).scrollTop === "number" &&
    typeof (element as HTMLElement).scrollHeight === "number" &&
    typeof (element as HTMLElement).clientHeight === "number"
  );
}

function eventTargetElement(target: EventTarget | null): Element | null {
  if (target !== null && typeof target === "object" && "nodeType" in target) {
    const node = target as Node;
    if (node.nodeType === 1) return node as Element;
    return node.parentElement;
  }
  return null;
}

function isEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if ((element as HTMLElement).isContentEditable) return true;
  return element.closest("input, select, textarea, [contenteditable='true']") !== null;
}

function readLocationHref(ownerWindow: Window): string | null {
  try {
    return typeof ownerWindow.location?.href === "string" ? ownerWindow.location.href : null;
  } catch {
    return null;
  }
}

function readComposerConversationId(composer: Element | null): string | null {
  if (!composer) return null;
  const identity = findComposerDomIdentity(composer);
  return identity.kind === "conversation" ? identity.threadId : null;
}

function readComposerEditorState(composer: Element | null): { text: string; breakCount: number } {
  if (!composer) return { text: "", breakCount: 0 };
  const editor = composer.querySelector(EDITOR_SELECTOR);
  if (!editor) return { text: "", breakCount: 0 };
  const text =
    "value" in editor && typeof (editor as HTMLTextAreaElement).value === "string"
      ? (editor as HTMLTextAreaElement).value
      : (editor.textContent ?? "");
  return {
    text,
    breakCount: editor.querySelectorAll("p, br, div").length,
  };
}

function isEnterSubmissionDisabled(composer: Element): boolean {
  const sendButton = sendButtonWithin(composer);
  if (!sendButton) return false;
  return sendButton.disabled || sendButton.getAttribute("aria-disabled") === "true";
}

function readDistanceFromBottomPx(scrollContainer: HTMLElement): number {
  return Math.max(
    0,
    scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop,
  );
}

function readScrollPaddingBottomPx(scrollContainer: HTMLElement): number {
  const raw =
    scrollContainer.style?.getPropertyValue("--thread-scroll-padding-bottom") ||
    scrollContainer.style?.getPropertyValue("--thread-scroll-seeded-padding-bottom") ||
    "";
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function reactFiberOf(element: Element): unknown {
  const fiberKey = Object.getOwnPropertyNames(element).find((name) =>
    name.startsWith("__reactFiber$"),
  );
  return fiberKey ? Reflect.get(element, fiberKey) : null;
}

function isMatchingScrollController(
  value: unknown,
  scrollContainer: Element,
): value is NativeThreadScrollController {
  if (!isRecord(value)) return false;
  if (
    typeof value.getScrollElement !== "function" ||
    typeof value.scrollToBottom !== "function" ||
    typeof value.getResponseSpacer !== "function"
  ) {
    return false;
  }
  try {
    return value.getScrollElement() === scrollContainer;
  } catch {
    return false;
  }
}

/**
 * Resolves Codex Desktop's `ThreadScrollController` from the committed React
 * Context provider fiber wrapping `.thread-scroll-container`. Never reads the
 * stale alternate tree, verifies ownership by identity (`getScrollElement() ===
 * scrollContainer`), and fails closed to `null`.
 */
export function findNativeThreadScrollController(
  scrollContainer: Element,
): NativeThreadScrollController | null {
  const firstFiber = reactFiberOf(scrollContainer);
  if (!firstFiber) return null;

  const ancestors = committedReactAncestors(firstFiber);
  const limit = Math.min(ancestors.length, MAX_CONTROLLER_FIBER_DEPTH);
  for (let index = 0; index < limit; index += 1) {
    const props = ancestors[index]?.memoizedProps;
    if (isRecord(props) && isMatchingScrollController(props.value, scrollContainer)) {
      return props.value;
    }
  }
  return null;
}

/**
 * Read-only structural inspection of Desktop's thread scroll container and
 * `ThreadScrollController` contract for `audit:codex-desktop`.
 */
export function inspectRendererSubmitScrollContract(
  root: ParentNode = document,
): RendererSubmitScrollContractInspection {
  const scrollContainers = [...root.querySelectorAll(SCROLL_CONTAINER_SELECTOR)];
  let verifiedControllerCount = 0;
  for (const container of scrollContainers) {
    if (findNativeThreadScrollController(container) !== null) {
      verifiedControllerCount += 1;
    }
  }
  return {
    scrollContainerCount: scrollContainers.length,
    verifiedControllerCount,
    footerCount: root.querySelectorAll(SCROLL_FOOTER_SELECTOR).length,
  };
}

function isQueuedSendNowButton(button: Element): boolean {
  if (button.getAttribute(QUEUED_STEER_EXCLUDE_ATTRIBUTE) !== "exclude") return false;
  const firstFiber = reactFiberOf(button);
  if (!firstFiber) return false;

  const ancestors = committedReactAncestors(firstFiber);
  const limit = Math.min(ancestors.length, MAX_QUEUED_STEER_FIBER_DEPTH);
  for (let index = 0; index < limit; index += 1) {
    const props = ancestors[index]?.memoizedProps;
    if (
      isRecord(props) &&
      typeof props.onSendNowMessage === "function" &&
      typeof props.messageId === "string"
    ) {
      return true;
    }
  }
  return false;
}

function readSpacerHeightPx(controller: NativeThreadScrollController | null): number {
  if (!controller) return 0;
  try {
    const height = controller.getResponseSpacer()?.getHeightPx?.();
    return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : 0;
  } catch {
    return 0;
  }
}

function readControllerDistanceFromBottomPx(
  controller: NativeThreadScrollController | null,
): number | null {
  if (!controller || typeof controller.getLastScrollDistanceFromBottomPx !== "function") {
    return null;
  }
  try {
    const distance = controller.getLastScrollDistanceFromBottomPx({
      includePendingUserScroll: true,
    });
    return typeof distance === "number" && Number.isFinite(distance) ? Math.max(0, distance) : null;
  } catch {
    return null;
  }
}

/**
 * Finds the `.thread-scroll-container` paired with a Composer or footer across
 * both default (footer nested inside scroll container) and compact (footer
 * sibling inside `[data-request-input-activity-root]`) Desktop presentations.
 */
export function findScrollContainerForComposer(composerOrFooter: Element): HTMLElement | null {
  const ancestor = composerOrFooter.closest(SCROLL_CONTAINER_SELECTOR);
  if (isScrollableElement(ancestor)) return ancestor;

  const layoutRoot = composerOrFooter.closest(LAYOUT_ROOT_SELECTOR);
  if (!layoutRoot) return null;
  for (const child of layoutRoot.children) {
    if (child.matches(SCROLL_CONTAINER_SELECTOR) && isScrollableElement(child)) {
      return child;
    }
  }
  const nested = layoutRoot.querySelector(SCROLL_CONTAINER_SELECTOR);
  return isScrollableElement(nested) ? nested : null;
}

function transcriptRootFor(scrollContainer: Element): Element {
  return scrollContainer.querySelector(TRANSCRIPT_CONTENT_SELECTOR) ?? scrollContainer;
}

function isInsideScrollFooter(element: Element, stopAt: Element): boolean {
  const footer = element.closest(SCROLL_FOOTER_SELECTOR);
  return footer !== null && stopAt.contains(footer);
}

function transcriptElements(scrollContainer: Element, selector: string): Element[] {
  const root = transcriptRootFor(scrollContainer);
  const candidates = [...root.querySelectorAll(selector)];
  if (root !== scrollContainer) return candidates;
  return candidates.filter((element) => !isInsideScrollFooter(element, scrollContainer));
}

function lastTurnElement(scrollContainer: Element): Element | null {
  const turns = transcriptElements(scrollContainer, TURN_KEY_SELECTOR);
  return turns.length > 0 ? (turns[turns.length - 1] ?? null) : null;
}

function findUserSubmissionTargetInTurn(turn: Element, turnKey: string | null): Element | null {
  const bubbles = turn.querySelectorAll(USER_MESSAGE_BUBBLE_SELECTOR);
  if (bubbles.length > 0) return bubbles[bubbles.length - 1] ?? null;

  const attachments = turn.querySelectorAll(USER_ATTACHMENT_SELECTOR);
  if (attachments.length > 0) return attachments[attachments.length - 1] ?? null;

  if (turnKey !== null && turnKey.startsWith(PENDING_USER_TURN_PREFIX)) {
    return turn;
  }
  return null;
}

function lastTranscriptUserItem(scrollContainer: Element): Element | null {
  const items = transcriptElements(scrollContainer, USER_SUBMISSION_ITEM_SELECTOR);
  return items.length > 0 ? (items[items.length - 1] ?? null) : null;
}

function hasUpwardScrollableAncestor(element: Element | null, stopAt: Element): boolean {
  let cursor: Element | null = element;
  while (cursor && cursor !== stopAt) {
    if (
      isScrollableElement(cursor) &&
      cursor.scrollTop > 0 &&
      cursor.scrollHeight > cursor.clientHeight
    ) {
      const style = cursor.ownerDocument?.defaultView?.getComputedStyle?.(cursor);
      const overflowY = style?.overflowY ?? "";
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "") {
        return true;
      }
    }
    cursor = cursor.parentElement;
  }
  return false;
}

function isFollowingInDocument(previous: Element, next: Element): boolean {
  return (previous.compareDocumentPosition(next) & 4) /* DOCUMENT_POSITION_FOLLOWING */ !== 0;
}

function detectSubmittedTarget(
  watch: ActiveSubmitWatch,
): { target: Element; turnKey: string | null } | null {
  const currentLastTurn = lastTurnElement(watch.scrollContainer);
  const currentLastTurnKey = currentLastTurn?.getAttribute(TURN_KEY_ATTRIBUTE) ?? null;

  if (currentLastTurn !== null) {
    const isNewTurnKey =
      currentLastTurnKey !== null &&
      currentLastTurnKey !== watch.initialLastTurnKey &&
      !watch.initialTurnKeys.has(currentLastTurnKey);
    const followsInitialTurn =
      watch.initialLastTurn !== null &&
      watch.initialLastTurn.isConnected &&
      currentLastTurn !== watch.initialLastTurn &&
      isFollowingInDocument(watch.initialLastTurn, currentLastTurn);

    if (isNewTurnKey || followsInitialTurn) {
      const target = findUserSubmissionTargetInTurn(currentLastTurn, currentLastTurnKey);
      if (target) {
        return { target, turnKey: currentLastTurnKey };
      }
      // Assistant-only autonomous Turns have no user item and must not trigger recovery.
      return null;
    }
  }

  // Handle steering user messages or image-only steering attachments appended
  // inside the currently active Turn.
  const currentLastUserItem = lastTranscriptUserItem(watch.scrollContainer);
  if (currentLastUserItem !== null && currentLastUserItem !== watch.initialLastUserItem) {
    const isNewUserItem =
      watch.initialLastUserItem === null
        ? true
        : watch.initialLastUserItem.isConnected
          ? isFollowingInDocument(watch.initialLastUserItem, currentLastUserItem)
          : currentLastTurn !== null &&
            currentLastTurn.contains(currentLastUserItem) &&
            currentLastTurn.querySelectorAll(USER_SUBMISSION_ITEM_SELECTOR).length >
              watch.initialLastTurnUserItemCount;
    if (isNewUserItem) {
      const owningBubble = currentLastUserItem.closest(USER_MESSAGE_BUBBLE_SELECTOR);
      return {
        target:
          owningBubble && watch.scrollContainer.contains(owningBubble)
            ? owningBubble
            : currentLastUserItem,
        turnKey: currentLastTurnKey,
      };
    }
  }

  return null;
}

function resolveVisibleTranscriptBottom(
  scrollContainer: HTMLElement,
  layoutRoot: Element,
  composer: Element | null,
  containerRect: DOMRect,
): number {
  let visibleBottom = containerRect.bottom;
  const footer = layoutRoot.querySelector(SCROLL_FOOTER_SELECTOR) ?? composer;
  if (footer && footer.isConnected) {
    const footerRect = footer.getBoundingClientRect();
    if (
      footerRect.height > 0 &&
      footerRect.top > containerRect.top &&
      footerRect.top < containerRect.bottom
    ) {
      visibleBottom = Math.min(visibleBottom, footerRect.top);
    }
  }

  if (visibleBottom === containerRect.bottom && composer && scrollContainer.contains(composer)) {
    const paddingBottomPx = readScrollPaddingBottomPx(scrollContainer);
    if (paddingBottomPx > 0) {
      const zoom =
        scrollContainer.offsetHeight > 0
          ? containerRect.height / scrollContainer.offsetHeight || 1
          : 1;
      visibleBottom = Math.max(containerRect.top, containerRect.bottom - paddingBottomPx * zoom);
    }
  }

  return visibleBottom;
}

function findVisibleScrollToBottomButton(layoutRoot: Element): HTMLButtonElement | null {
  for (const button of layoutRoot.querySelectorAll("button")) {
    if (!button.classList.contains(SCROLL_TO_BOTTOM_BUTTON_CLASS)) continue;
    if (button.getAttribute("aria-hidden") === "true") continue;
    if (button.classList.contains("pointer-events-none")) continue;
    if ((button as HTMLButtonElement).disabled) continue;
    if ((button as HTMLButtonElement).tabIndex < 0) continue;
    return button as HTMLButtonElement;
  }
  return null;
}

/**
 * Recovers scroll only through Desktop's verified native controllers so
 * `followMode` and `shouldFollowContentGrowth()` stay synchronized. Fails
 * closed (no-op) when neither the committed `ThreadScrollController` nor a
 * visible native `ScrollToBottomButton` is available.
 */
function recoverScrollToBottom(scrollContainer: HTMLElement, layoutRoot: Element): boolean {
  const controller = findNativeThreadScrollController(scrollContainer);
  if (controller) {
    try {
      const spacer = controller.getResponseSpacer();
      if (spacer && typeof spacer.scrollToBottom === "function") {
        spacer.scrollToBottom({ source: "jump" });
        return true;
      }
      controller.scrollToBottom({ source: "jump" });
      return true;
    } catch {
      // Fall through to the visible native button if Desktop's controller throws.
    }
  }

  const scrollButton = findVisibleScrollToBottomButton(layoutRoot);
  if (scrollButton) {
    scrollButton.click();
    return true;
  }

  return false;
}

/**
 * Recovers Codex Desktop's post-submit viewport scroll when a follow-up,
 * steering, or queued-Steer submission from near the bottom leaves the newly
 * appended user message hidden below the composer footer.
 *
 * In Codex Desktop `26.1201.41126` (scroll-to-top flag `1579719221`), the
 * `followFromBottom` check requires `distanceFromBottomPx <= 2` and
 * `shouldFollowContentGrowth() === true`, and the non-following reveal path
 * drops `revealSubmittedTurn` if the `pending-user-message:<id>` key is
 * replaced by the optimistic turn key before `onTurnLayoutReady` fires (or
 * computes `r <= 0` when steering inside a turn taller than the viewport).
 *
 * This recovery never mutates React-owned DOM, never triggers for assistant-
 * only turns, never triggers when the user submitted while scrolled far above
 * the bottom or manually scrolls afterward, and fails closed if Desktop's
 * native scroll controller bindings cannot be verified.
 */
export function installRendererSubmitScrollRecovery(
  ownerWindow: Window,
  options: RendererSubmitScrollRecoveryOptions = {},
): RendererSubmitScrollRecovery {
  const settleDelayMs = Math.max(0, options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS);
  const maxWatchMs = Math.max(settleDelayMs, options.maxWatchMs ?? DEFAULT_MAX_WATCH_MS);
  const MutationObserverCtor: typeof MutationObserver | undefined =
    (ownerWindow as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ??
    globalThis.MutationObserver;
  const ownerDocument = ownerWindow.document ?? (typeof document !== "undefined" ? document : null);

  const activeWatches = new Map<HTMLElement, ActiveSubmitWatch>();
  let disposed = false;

  const cancelMutationScan = (watch: ActiveSubmitWatch): void => {
    watch.mutationScanQueued = false;
    if (watch.mutationScanFrame !== null) {
      if (typeof ownerWindow.cancelAnimationFrame === "function") {
        ownerWindow.cancelAnimationFrame(watch.mutationScanFrame);
      }
      watch.mutationScanFrame = null;
    }
  };

  const teardownWatch = (watch: ActiveSubmitWatch): void => {
    if (watch.cancelled) return;
    watch.cancelled = true;
    cancelMutationScan(watch);
    if (watch.settleTimer !== null) {
      clearTimeout(watch.settleTimer);
      watch.settleTimer = null;
    }
    if (watch.deadlineTimer !== null) {
      clearTimeout(watch.deadlineTimer);
      watch.deadlineTimer = null;
    }
    watch.observer?.disconnect();
    watch.observer = null;
    watch.removeUserScrollListeners();
    if (activeWatches.get(watch.scrollContainer) === watch) {
      activeWatches.delete(watch.scrollContainer);
    }
  };

  const didEnterInsertNewline = (watch: ActiveSubmitWatch): boolean => {
    if (watch.trigger !== "enter" || !watch.composer?.isConnected) return false;
    if (watch.initialEditorText.trim().length === 0) return false;
    const current = readComposerEditorState(watch.composer);
    if (current.text.trim().length === 0) return false;
    return (
      current.text.length > watch.initialEditorText.length ||
      current.breakCount > watch.initialEditorBreakCount
    );
  };

  const isWatchStillValid = (watch: ActiveSubmitWatch): boolean => {
    if (disposed || watch.cancelled) return false;
    if (!watch.scrollContainer.isConnected || watch.scrollContainer.clientHeight <= 0) return false;
    if (watch.scrollContainer.closest('[hidden], [inert], [aria-hidden="true"]') !== null) {
      return false;
    }
    if (didEnterInsertNewline(watch)) return false;

    if (watch.composer !== null && !watch.composer.isConnected) {
      const replacement = watch.layoutRoot.isConnected
        ? watch.layoutRoot.querySelector(CODEX_COMPOSER_SELECTOR)
        : null;
      if (!replacement) return false;
      if (watch.conversationId !== null) {
        if (readComposerConversationId(replacement) !== watch.conversationId) {
          return false;
        }
      }
      watch.composer = replacement;
      watch.footer =
        replacement.closest(SCROLL_FOOTER_SELECTOR) ??
        watch.layoutRoot.querySelector(SCROLL_FOOTER_SELECTOR);
    } else if (watch.conversationId !== null && watch.composer !== null) {
      if (readComposerConversationId(watch.composer) !== watch.conversationId) {
        return false;
      }
    }

    if (
      (watch.conversationId !== null || watch.initialLastTurnKey !== null) &&
      watch.initialHref !== null &&
      readLocationHref(ownerWindow) !== watch.initialHref
    ) {
      return false;
    }
    return true;
  };

  const scheduleSettleCheck = (watch: ActiveSubmitWatch): void => {
    if (disposed || watch.cancelled) return;
    if (watch.settleTimer !== null) {
      clearTimeout(watch.settleTimer);
    }
    watch.settleTimer = setTimeout(() => {
      watch.settleTimer = null;
      evaluateWatch(watch);
    }, settleDelayMs);
  };

  const evaluateWatch = (watch: ActiveSubmitWatch): void => {
    if (!isWatchStillValid(watch)) {
      teardownWatch(watch);
      return;
    }

    const { scrollContainer } = watch;
    const currentScrollTop = scrollContainer.scrollTop;

    const detected = detectSubmittedTarget(watch);
    const target =
      detected?.target ??
      (watch.detectedTarget && watch.detectedTarget.isConnected ? watch.detectedTarget : null);
    if (!target) {
      return;
    }
    watch.detectedTarget = target;
    if (detected) watch.detectedTargetTurnKey = detected.turnKey;

    const scrollingDown = currentScrollTop > watch.lastSampledScrollTop + SCROLL_DELTA_TOLERANCE_PX;
    watch.lastSampledScrollTop = currentScrollTop;

    const containerRect = scrollContainer.getBoundingClientRect();
    if (containerRect.height <= 0) {
      teardownWatch(watch);
      return;
    }

    const targetRect = target.getBoundingClientRect();
    if (targetRect.height <= 0) {
      scheduleSettleCheck(watch);
      return;
    }

    const visibleBottom = resolveVisibleTranscriptBottom(
      scrollContainer,
      watch.layoutRoot,
      watch.composer,
      containerRect,
    );
    const requiredVisibleBottom =
      targetRect.top + Math.min(targetRect.height, MIN_VISIBLE_OPENING_PX);
    const isClippedBelow = requiredVisibleBottom > visibleBottom + CLIP_TOLERANCE_PX;

    if (!isClippedBelow) {
      // Keep watching through provisional pending-user-message rows in case the
      // replacement optimistic turn later lands clipped below a resized footer.
      if (watch.detectedTargetTurnKey?.startsWith(PENDING_USER_TURN_PREFIX)) {
        return;
      }
      teardownWatch(watch);
      return;
    }
    if (scrollingDown) {
      scheduleSettleCheck(watch);
      return;
    }
    teardownWatch(watch);
    recoverScrollToBottom(scrollContainer, watch.layoutRoot);
  };

  const scanMutations = (watch: ActiveSubmitWatch): void => {
    watch.mutationScanQueued = false;
    watch.mutationScanFrame = null;
    if (disposed || watch.cancelled || !watch.scrollContainer.isConnected) {
      teardownWatch(watch);
      return;
    }

    const detected = detectSubmittedTarget(watch);
    if (!detected) return;

    const firstDetection = watch.detectedTarget === null;
    const turnKeySwapped =
      !firstDetection &&
      detected.turnKey !== null &&
      detected.turnKey !== watch.detectedTargetTurnKey;

    watch.detectedTarget = detected.target;
    watch.detectedTargetTurnKey = detected.turnKey;

    if (firstDetection) {
      watch.lastSampledScrollTop = watch.scrollContainer.scrollTop;
      scheduleSettleCheck(watch);
      return;
    }
    if (turnKeySwapped && watch.retargetCount < MAX_RETARGET_RESETS) {
      watch.retargetCount += 1;
      watch.lastSampledScrollTop = watch.scrollContainer.scrollTop;
      scheduleSettleCheck(watch);
      return;
    }
    if (watch.settleTimer === null) {
      scheduleSettleCheck(watch);
    }
  };

  const queueMutationScan = (watch: ActiveSubmitWatch): void => {
    if (disposed || watch.cancelled || watch.mutationScanQueued) return;
    watch.mutationScanQueued = true;
    if (typeof ownerWindow.requestAnimationFrame === "function") {
      watch.mutationScanFrame = ownerWindow.requestAnimationFrame(() => scanMutations(watch));
    } else {
      queueMicrotask(() => scanMutations(watch));
    }
  };

  const handleMutations = (watch: ActiveSubmitWatch, records: readonly MutationRecord[]): void => {
    if (disposed || watch.cancelled || !watch.scrollContainer.isConnected) {
      teardownWatch(watch);
      return;
    }
    const footer = watch.footer;
    const relevant = records.some((record) => {
      const target = eventTargetElement(record.target);
      return target === null || footer === null || !footer.contains(target);
    });
    if (!relevant) return;
    queueMutationScan(watch);
  };

  const armSubmissionWatch = (
    anchor: Element,
    composer: Element | null,
    trigger: SubmitScrollTrigger,
  ): void => {
    if (disposed || !anchor.isConnected) return;
    if (trigger === "enter" && composer && isEnterSubmissionDisabled(composer)) return;

    const scrollContainer = findScrollContainerForComposer(anchor);
    if (!scrollContainer || !scrollContainer.isConnected || scrollContainer.clientHeight <= 0) {
      return;
    }

    const existing = activeWatches.get(scrollContainer);
    if (existing) {
      if (
        !existing.cancelled &&
        existing.detectedTarget === null &&
        Date.now() - existing.startedAtMs <= DUPLICATE_SUBMIT_WINDOW_MS
      ) {
        return;
      }
      teardownWatch(existing);
    }

    const controller = findNativeThreadScrollController(scrollContainer);
    const layoutRoot = scrollContainer.closest(LAYOUT_ROOT_SELECTOR) ?? scrollContainer;
    // Fail closed unless Desktop's verified scroll controller or footer button exists.
    const hasVerifiedBinding =
      controller !== null ||
      [...layoutRoot.querySelectorAll("button")].some((button) =>
        button.classList.contains(SCROLL_TO_BOTTOM_BUTTON_CLASS),
      );
    if (!hasVerifiedBinding) return;

    const domDistance = readDistanceFromBottomPx(scrollContainer);
    const controllerDistance = readControllerDistanceFromBottomPx(controller);
    const rawDistance =
      controllerDistance !== null ? Math.max(domDistance, controllerDistance) : domDistance;
    const effectiveDistance = Math.max(0, rawDistance - readSpacerHeightPx(controller));
    if (effectiveDistance > NEAR_BOTTOM_THRESHOLD_PX) return;

    const footer =
      anchor.closest(SCROLL_FOOTER_SELECTOR) ?? layoutRoot.querySelector(SCROLL_FOOTER_SELECTOR);
    const turns = transcriptElements(scrollContainer, TURN_KEY_SELECTOR);
    const initialLastTurn = turns.length > 0 ? (turns[turns.length - 1] ?? null) : null;
    const initialTurnKeys = new Set<string>();
    for (const turn of turns) {
      const key = turn.getAttribute(TURN_KEY_ATTRIBUTE);
      if (key) initialTurnKeys.add(key);
    }
    const editorState = readComposerEditorState(composer);

    const watch: ActiveSubmitWatch = {
      trigger,
      composer,
      footer,
      scrollContainer,
      layoutRoot,
      conversationId: readComposerConversationId(composer),
      initialHref: readLocationHref(ownerWindow),
      initialEditorText: editorState.text,
      initialEditorBreakCount: editorState.breakCount,
      initialLastTurn,
      initialLastTurnKey: initialLastTurn?.getAttribute(TURN_KEY_ATTRIBUTE) ?? null,
      initialTurnKeys,
      initialLastUserItem: lastTranscriptUserItem(scrollContainer),
      initialLastTurnUserItemCount: initialLastTurn
        ? initialLastTurn.querySelectorAll(USER_SUBMISSION_ITEM_SELECTOR).length
        : 0,
      startedAtMs: Date.now(),
      lastSampledScrollTop: scrollContainer.scrollTop,
      detectedTarget: null,
      detectedTargetTurnKey: null,
      retargetCount: 0,
      settleTimer: null,
      deadlineTimer: null,
      mutationScanFrame: null,
      mutationScanQueued: false,
      observer: null,
      removeUserScrollListeners: () => {},
      cancelled: false,
    };

    const isInsideFooterOrComposer = (target: EventTarget | null): boolean => {
      const element = eventTargetElement(target);
      if (!element) return false;
      return (
        (watch.composer !== null && watch.composer.contains(element)) ||
        (watch.footer !== null && watch.footer.contains(element)) ||
        element.closest(SCROLL_FOOTER_SELECTOR) !== null
      );
    };

    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.shiftKey || event.deltaY === 0) return;
      const target = eventTargetElement(event.target);
      if (isInsideFooterOrComposer(target)) {
        // After the composer clears, wheeling upward over the sticky footer
        // scrolls the transcript unless an inner footer control can scroll up.
        if (event.deltaY < 0 && !hasUpwardScrollableAncestor(target, scrollContainer)) {
          teardownWatch(watch);
        }
        return;
      }
      teardownWatch(watch);
    };
    const onTouch = (event: TouchEvent): void => {
      if (isInsideFooterOrComposer(event.target)) return;
      teardownWatch(watch);
    };
    const onPointerDown = (event: PointerEvent): void => {
      // Only scrollbar track/thumb interaction targets the scroll container directly.
      if (event.target !== scrollContainer) return;
      teardownWatch(watch);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!SCROLL_NAVIGATION_KEYS.has(event.key)) return;
      if (isInsideFooterOrComposer(event.target)) return;
      if (isEditableElement(eventTargetElement(event.target))) return;
      teardownWatch(watch);
    };

    const listenerOptions: AddEventListenerOptions = { capture: true, passive: true };
    scrollContainer.addEventListener("wheel", onWheel, listenerOptions);
    scrollContainer.addEventListener("touchstart", onTouch, listenerOptions);
    scrollContainer.addEventListener("touchmove", onTouch, listenerOptions);
    scrollContainer.addEventListener("pointerdown", onPointerDown, listenerOptions);
    scrollContainer.addEventListener("keydown", onKeyDown, listenerOptions);

    watch.removeUserScrollListeners = () => {
      scrollContainer.removeEventListener("wheel", onWheel, listenerOptions);
      scrollContainer.removeEventListener("touchstart", onTouch, listenerOptions);
      scrollContainer.removeEventListener("touchmove", onTouch, listenerOptions);
      scrollContainer.removeEventListener("pointerdown", onPointerDown, listenerOptions);
      scrollContainer.removeEventListener("keydown", onKeyDown, listenerOptions);
    };

    if (typeof MutationObserverCtor === "function") {
      const observer = new MutationObserverCtor((records) => handleMutations(watch, records));
      observer.observe(scrollContainer, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [TURN_KEY_ATTRIBUTE],
      });
      watch.observer = observer;
    }

    watch.deadlineTimer = setTimeout(() => {
      watch.deadlineTimer = null;
      teardownWatch(watch);
    }, maxWatchMs);

    activeWatches.set(scrollContainer, watch);
  };

  const onDocumentClick = (event: MouseEvent): void => {
    if (disposed) return;
    const button = eventTargetElement(event.target)?.closest("button");
    if (!button || (button as HTMLButtonElement).disabled) return;
    const footer = button.closest(SCROLL_FOOTER_SELECTOR);
    if (!footer) return;
    if (!isQueuedSendNowButton(button)) return;
    const composer = footer.querySelector(CODEX_COMPOSER_SELECTOR);
    armSubmissionWatch(footer, composer, "queued-steer");
  };

  // Build 33981 can steer directly on Cmd/Ctrl+Shift+Enter under cmdIfMultiline /
  // cmdAlways enter settings without firing a Send click or non-Shift Enter.
  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (disposed) return;
    if (
      event.key !== "Enter" ||
      event.isComposing ||
      !event.shiftKey ||
      (!event.metaKey && !event.ctrlKey)
    ) {
      return;
    }
    const element = eventTargetElement(event.target);
    const editor = element ? editorForElement(element) : null;
    const composer = editor ? composerForEditor(editor) : null;
    if (!composer || !composer.isConnected) return;
    armSubmissionWatch(composer, composer, "enter");
  };

  if (ownerDocument && typeof ownerDocument.addEventListener === "function") {
    ownerDocument.addEventListener("click", onDocumentClick, true);
    ownerDocument.addEventListener("keydown", onDocumentKeyDown, true);
  }

  return {
    notifySubmission(composer: Element, trigger: SubmitScrollTrigger = "submit") {
      armSubmissionWatch(composer, composer, trigger);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (ownerDocument && typeof ownerDocument.removeEventListener === "function") {
        ownerDocument.removeEventListener("click", onDocumentClick, true);
        ownerDocument.removeEventListener("keydown", onDocumentKeyDown, true);
      }
      for (const watch of [...activeWatches.values()]) {
        teardownWatch(watch);
      }
      activeWatches.clear();
    },
  };
}
