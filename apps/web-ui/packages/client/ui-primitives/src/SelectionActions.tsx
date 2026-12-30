/**
 * Selection actions over assistant responses: selecting text inside one
 * finished answer offers "Add to chat", which attaches the passage to the
 * Composer as a response annotation, and "Comment", which opens a note field
 * beside the passage and attaches both together.
 *
 * Moving focus into the note field collapses the browser selection, so the
 * passage is captured when the field opens and the selection listeners stand
 * down until it closes.
 *
 * The selection must start and end inside the same answer, and must not touch
 * chrome the answer does not own as prose (code-block toolbars, composer
 * editors): a passage spanning two answers, or one anchored inside a control,
 * has no single owner and is ignored. Placement follows Desktop — 8px above
 * the selection, drawn upward — except for mobile touch selections, which
 * need clearance for both the native callout and the selection handles.
 *
 * Inside the iOS app the actions join the system edit menu instead (see
 * native-selection-menu.ts): no popover is drawn, and the comment card opens
 * from the native item.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { isMobileDevice } from "./focus.ts";
import { observeComposition } from "./keyboard-composition.ts";
import { layoutMotionFor } from "./layout-motion-gate.ts";
import { topModal } from "./useModalLayer.ts";
import { highlightResponseRanges, lastSelectionRect } from "./ResponseAnnotationMarks.tsx";
import {
  hasNativeSelectionMenu,
  publishNativeSelectionMenu,
  type NativeSelectionMenuItem,
} from "./native-selection-menu.ts";
import {
  captureResponseAnnotationAnchor,
  resolveAnswerSelectionRange,
  selectedText,
  type ResponseAnnotationAnchor,
} from "./response-selection.ts";
import css from "./SelectionActions.module.css";
import { COMMENT_CARD_HEIGHT, SelectionCommentCard } from "./SelectionCommentCard.tsx";
import type { SelectionCommentLabels } from "./SelectionCommentCard.tsx";

/** Relative positioning hook for answer hosts that render margin annotation marks. */
export const selectionAnswerClassName = css.answer;

/** Draft annotation payload produced when the user attaches a selection. */
export interface SelectionAnnotationDraft {
  readonly text: string;
  readonly annotation?: string;
  readonly anchor?: ResponseAnnotationAnchor;
}

/** Optional extra action rendered beside the default selection actions. */
export interface SelectionExtraAction {
  readonly id: string;
  readonly label: string;
  /** When provided, the action is only offered for hosts that satisfy this check. */
  readonly available?: ((host: Element) => boolean) | undefined;
  readonly onSelect: (draft: SelectionAnnotationDraft, host: Element) => boolean;
}

/** Owner-provided copy for the action. */
export interface SelectionActionsLabels extends SelectionCommentLabels {
  /** Button label: attach the selection to the chat. */
  readonly addToChat: string;
  /** Button label: attach the selection with a note of the user's own. */
  readonly comment: string;
}

/** One resolved selection inside an answer. */
interface AnswerSelection {
  /** Selected text, trimmed. */
  readonly text: string;
  /** Viewport rect of the selection's last line. */
  readonly rect: DOMRect;
  /** The whole passage matters when clearing native touch controls on either end. */
  readonly touchBounds?: DOMRect;
  /** A range snapshot retained while the page selection is focused elsewhere. */
  readonly range: Range;
  /** Element that owns the selection (the answer body). */
  readonly host: Element;
}

const POPOVER_GAP = 8;
const VIEWPORT_MARGIN = 8;
// Include the line box descent and native handles on both phone and tablet densities.
const TOUCH_HANDLE_GAP = 44;
const TOUCH_CALLOUT_GAP = 72;
// 44px touch target plus the island's padding and border.
const TOUCH_ACTIONS_HEIGHT = 50;

// An Android tablet can request desktop sites while still exposing the platform hint.
function isMobileTouch(event: PointerEvent, origin: Element | null): boolean {
  if (event.pointerType !== "touch" || !origin?.closest("[data-selection-answer]")) return false;
  const { userAgentData } = navigator as Navigator & { userAgentData?: { platform?: string } };
  return (
    "__codexhostMobileHostSwitcher" in window ||
    "__codexhostAndroidHostSwitcher" in window ||
    userAgentData?.platform === "Android" ||
    isMobileDevice()
  );
}

type SelectionReadResult =
  | { readonly kind: "none" }
  | { readonly kind: "offscreen"; readonly host: Element; readonly text: string }
  | { readonly kind: "ready"; readonly selection: AnswerSelection };

const CLIP_OVERFLOW = new Set(["auto", "scroll", "hidden", "clip"]);

/** Intersect the visual viewport with `root` and any vertically clipping/scrolling ancestors. */
function visibleVerticalBounds(root: Element): { readonly top: number; readonly bottom: number } {
  let top = window.visualViewport?.offsetTop ?? 0;
  let bottom = top + (window.visualViewport?.height ?? window.innerHeight);
  const rootRect = root.getBoundingClientRect();
  if (rootRect.width > 0 || rootRect.height > 0) {
    top = Math.max(top, rootRect.top);
    bottom = Math.min(bottom, rootRect.bottom);
  }
  for (let el = root.parentElement; el !== null; el = el.parentElement) {
    if (el === document.documentElement || el === document.body) break;
    const style = window.getComputedStyle(el);
    if (!CLIP_OVERFLOW.has(style.overflowY) && !CLIP_OVERFLOW.has(style.overflow)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
    }
  }
  return { top, bottom };
}

/** Pick the last non-zero client rect of `range` that intersects `[visibleTop, visibleBottom]`. */
function lastVisibleSelectionRect(
  range: Range,
  visibleTop: number,
  visibleBottom: number,
): DOMRect | undefined {
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 || rect.height > 0,
  );
  if (rects.length === 0) {
    const fallback = lastSelectionRect(range);
    if (fallback === undefined) return undefined;
    return fallback.bottom > visibleTop && fallback.top < visibleBottom ? fallback : undefined;
  }
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    const rect = rects[i]!;
    if (rect.bottom > visibleTop && rect.top < visibleBottom) return rect;
  }
  return undefined;
}

/**
 * Read the current selection when it belongs to exactly one answer body.
 * @param root - the scrolling transcript that holds every rendered answer.
 * @param mobileTouch - whether a finger started the selection on a phone or tablet.
 * @returns the resolved selection, a streaming host to watch, offscreen state, or none.
 */
function readSelection(root: Element | null, mobileTouch: boolean): SelectionReadResult {
  if (root === null || typeof window === "undefined") return { kind: "none" };
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
    return { kind: "none" };
  }
  const resolved = resolveAnswerSelectionRange(root, selection.getRangeAt(0));
  if (resolved.kind === "none") return { kind: "none" };

  const { host, range } = resolved;
  const text = selectedText(range);
  if (text === "") return { kind: "none" };
  // Hide when every client rect of the selected passage has scrolled outside the visible viewport/clipping ancestor.
  const { top: visibleTop, bottom: visibleBottom } = visibleVerticalBounds(root);
  const rect = lastVisibleSelectionRect(range, visibleTop, visibleBottom);
  if (rect === undefined) {
    return lastSelectionRect(range) === undefined
      ? { kind: "none" }
      : { kind: "offscreen", host, text };
  }
  return {
    kind: "ready",
    selection: {
      text,
      rect,
      range,
      host,
      ...(mobileTouch ? { touchBounds: range.getBoundingClientRect() } : {}),
    },
  };
}

function clearSelection(host: Element): void {
  const live = window.getSelection();
  if (live === null || live.rangeCount === 0 || live.isCollapsed) return;
  const liveRange = live.getRangeAt(0);
  if (
    host.contains(live.anchorNode) ||
    host.contains(live.focusNode) ||
    liveRange.intersectsNode(host)
  ) {
    live.removeAllRanges();
  }
}

/**
 * Where the action sits. Web anchors its right edge at the selection's
 * right edge 8px above the selection's top and draws the box upward, keeping
 * the box inside the viewport with a CSS clamp rather than assuming its width;
 * mobile touch actions prefer the space below the handles. The comment card
 * retains its own placement after the native selection is cleared.
 */
function placeSelection(
  rect: DOMRect,
  cardHeight = 0,
  touchBounds?: DOMRect,
): {
  left: number;
  top: number;
  maxWidth: number;
  transform: string;
  below: boolean;
} {
  const viewport = window.visualViewport;
  const width = viewport?.width ?? window.innerWidth;
  const offsetLeft = viewport?.offsetLeft ?? 0;
  const right = rect.right - offsetLeft;
  const touch = window.matchMedia("(hover: none)").matches;
  const topEdge = viewport?.offsetTop ?? 0;
  const bottomEdge = topEdge + (viewport?.height ?? window.innerHeight);
  const height = touchBounds ? TOUCH_ACTIONS_HEIGHT : cardHeight;
  // Near the top the system toolbar may appear below the selection, beside the handles.
  const calloutBelow = touchBounds && touchBounds.top - topEdge < TOUCH_CALLOUT_GAP;
  const aboveTop = touchBounds ? touchBounds.top - TOUCH_CALLOUT_GAP : rect.top - POPOVER_GAP;
  const belowTop = touchBounds
    ? touchBounds.bottom + TOUCH_HANDLE_GAP + (calloutBelow ? TOUCH_CALLOUT_GAP : 0)
    : rect.bottom + POPOVER_GAP;
  const roomAbove = aboveTop - topEdge - VIEWPORT_MARGIN;
  const roomBelow = bottomEdge - VIEWPORT_MARGIN - belowTop;
  const fitsAbove = roomAbove >= height;
  const fitsBelow = roomBelow >= height;
  let below = touch;
  if (touchBounds) {
    below = fitsBelow || roomBelow >= roomAbove;
  } else if (cardHeight > 0) {
    below = touch ? fitsBelow || !fitsAbove : !fitsAbove && fitsBelow;
  }
  // The clamp bounds the drawn box: its own width decides how far left it may
  // pull itself, and its right edge never leaves the viewport margin.
  const room = width - VIEWPORT_MARGIN - right;
  const top = below ? belowTop : aboveTop;
  const minTop = topEdge + VIEWPORT_MARGIN + (below ? 0 : height);
  const maxTop = bottomEdge - VIEWPORT_MARGIN - (below ? height : 0);
  return {
    left: rect.right,
    top: height === 0 ? top : Math.max(minTop, Math.min(top, maxTop)),
    maxWidth: width - VIEWPORT_MARGIN * 2,
    transform:
      `translateX(clamp(${String(VIEWPORT_MARGIN - right)}px, -100%, calc(${String(room)}px - 100%)))` +
      (below ? "" : " translateY(-100%)"),
    below,
  };
}

const ADD_ACTION_ID = "add-to-chat";
const COMMENT_ACTION_ID = "comment";
const EXTRA_ACTION_PREFIX = "extra:";

interface ActionGates {
  readonly labels: SelectionActionsLabels;
  readonly canAdd?: ((host: Element) => boolean) | undefined;
  readonly canComment?: ((host: Element) => boolean) | undefined;
  readonly extraActions?: readonly SelectionExtraAction[] | undefined;
}

function offeredActions(host: Element, gates: ActionGates) {
  return {
    showAdd: gates.canAdd === undefined || gates.canAdd(host),
    showComment: gates.canComment === undefined || gates.canComment(host),
    extras: gates.extraActions?.filter((action) => action.available?.(host) !== false) ?? [],
  };
}

const NO_ITEMS: readonly NativeSelectionMenuItem[] = [];

function nativeMenuItems(
  selection: AnswerSelection | null,
  gates: ActionGates,
): readonly NativeSelectionMenuItem[] {
  if (selection === null) return NO_ITEMS;
  const offered = offeredActions(selection.host, gates);
  const items: NativeSelectionMenuItem[] = [];
  if (offered.showAdd) items.push({ id: ADD_ACTION_ID, label: gates.labels.addToChat });
  if (offered.showComment) items.push({ id: COMMENT_ACTION_ID, label: gates.labels.comment });
  for (const action of offered.extras) {
    items.push({ id: EXTRA_ACTION_PREFIX + action.id, label: action.label });
  }
  return items;
}

interface ComposingSelection extends AnswerSelection {
  readonly anchor: ResponseAnnotationAnchor | undefined;
  readonly placement: ReturnType<typeof placeSelection>;
}

/**
 * Watch answers for selections and offer the attach actions next to them.
 */
export function SelectionActions({
  labels,
  onAdd,
  canAdd,
  canComment,
  extraActions,
  container,
  portalZIndex,
  onComposingAnswerChange,
}: {
  labels: SelectionActionsLabels;
  onAdd: (annotation: SelectionAnnotationDraft, host: Element) => boolean;
  /** When provided, "addToChat" is only offered for hosts that satisfy this check. */
  canAdd?: ((host: Element) => boolean) | undefined;
  /** When provided, "comment" is only offered for hosts that satisfy this check. */
  canComment?: ((host: Element) => boolean) | undefined;
  extraActions?: readonly SelectionExtraAction[] | undefined;
  container: RefObject<Element | null>;
  /** The toolbar and note editor are both portaled outside the originating surface. */
  portalZIndex?: number | undefined;
  onComposingAnswerChange?: ((answerKey: string | null) => void) | undefined;
}): ReactNode {
  const [selection, setSelection] = useState<AnswerSelection | null>(null);
  // The passage a note is being written for. Held apart from `selection`: the
  // field takes focus, which collapses the page selection `selection` mirrors.
  const [composing, setComposing] = useState<ComposingSelection | null>(null);
  const commentFieldRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const suppressRef = useRef(false);
  const mobileTouchRef = useRef(false);
  // Selection dismissed with Escape stays suppressed until the user clears or changes selection.
  const dismissedRef = useRef<{ host: Element; text: string } | null>(null);
  const visibleSelectionRef = useRef<AnswerSelection | null>(null);
  // Mirrors whether a non-collapsed selection may exist for this container so
  // idle scroll events short-circuit without walking the DOM or querying Selection.
  const hasNonCollapsedSelectionRef = useRef(false);
  // Fixed for the page's lifetime: the shell injects the bridge before any script runs.
  const [nativeMenu] = useState(hasNativeSelectionMenu);
  const nativeOwnerRef = useRef<object>({});
  // Event handlers read the committed props; synced after each commit, not during render.
  const latestRef = useRef({ labels, onAdd, canAdd, canComment, extraActions });
  useLayoutEffect(() => {
    latestRef.current = { labels, onAdd, canAdd, canComment, extraActions };
  });

  const syncLiveSelectionPresence = useCallback((): boolean => {
    const live = window.getSelection();
    const active = live !== null && live.rangeCount > 0 && !live.isCollapsed;
    hasNonCollapsedSelectionRef.current = active;
    return active;
  }, []);

  const closeComposing = useCallback(() => {
    composingRef.current = false;
    setComposing(null);
  }, []);

  // Each runner rechecks its gate: the answer may have changed since the actions were offered.
  const stillInTranscript = useCallback(
    (host: Element): boolean => host.isConnected && container.current?.contains(host) === true,
    [container],
  );

  // `updateSelection` is declared below; runners only call it from event handlers.
  const updateSelectionRef = useRef<(next: AnswerSelection | null) => void>(() => {});

  const addToChat = useCallback(
    (current: AnswerSelection) => {
      const { canAdd: add, onAdd: attach } = latestRef.current;
      if (!stillInTranscript(current.host) || add?.(current.host) === false) return;
      // Streaming answers can still append text while a long turn runs, so attach
      // text-only annotations without fragile DOM offsets until the answer settles.
      const anchor = current.host.hasAttribute("data-selection-answer-streaming")
        ? undefined
        : captureResponseAnnotationAnchor(current.host, current.range);
      const annotation: SelectionAnnotationDraft =
        anchor === undefined ? { text: current.text } : { text: current.text, anchor };
      if (!attach(annotation, current.host)) return;
      clearSelection(current.host);
      syncLiveSelectionPresence();
      updateSelectionRef.current(null);
    },
    [stillInTranscript, syncLiveSelectionPresence],
  );

  const startComment = useCallback(
    (current: AnswerSelection) => {
      const { canComment: comment } = latestRef.current;
      if (!stillInTranscript(current.host) || comment?.(current.host) === false) return;
      // Capture the live range before the card focuses its input and the
      // browser collapses the page selection. While streaming, omit the DOM
      // offset anchor so text-only comments attach reliably even mid-turn.
      const anchor = current.host.hasAttribute("data-selection-answer-streaming")
        ? undefined
        : captureResponseAnnotationAnchor(current.host, current.range);
      clearSelection(current.host);
      syncLiveSelectionPresence();
      // Set before state so a selection frame already queued sees the card.
      composingRef.current = true;
      setComposing({
        ...current,
        anchor,
        placement: placeSelection(current.rect, COMMENT_CARD_HEIGHT),
      });
      updateSelectionRef.current(null);
    },
    [stillInTranscript, syncLiveSelectionPresence],
  );

  const runExtra = useCallback(
    (action: SelectionExtraAction, current: AnswerSelection) => {
      if (!stillInTranscript(current.host) || action.available?.(current.host) === false) return;
      const anchor = captureResponseAnnotationAnchor(current.host, current.range);
      const draft: SelectionAnnotationDraft =
        anchor === undefined ? { text: current.text } : { text: current.text, anchor };
      if (!action.onSelect(draft, current.host)) return;
      clearSelection(current.host);
      syncLiveSelectionPresence();
      updateSelectionRef.current(null);
    },
    [stillInTranscript, syncLiveSelectionPresence],
  );

  const performNative = useCallback(
    (id: string) => {
      const current = visibleSelectionRef.current;
      if (current === null || composingRef.current) return;
      if (id === ADD_ACTION_ID) {
        addToChat(current);
      } else if (id === COMMENT_ACTION_ID) {
        startComment(current);
      } else if (id.startsWith(EXTRA_ACTION_PREFIX)) {
        const extraId = id.slice(EXTRA_ACTION_PREFIX.length);
        const action = latestRef.current.extraActions?.find((item) => item.id === extraId);
        if (action !== undefined) runExtra(action, current);
      }
    },
    [addToChat, runExtra, startComment],
  );

  const updateSelection = useCallback(
    (next: AnswerSelection | null) => {
      visibleSelectionRef.current = next;
      setSelection(next);
      if (!nativeMenu) return;
      // Publish synchronously: the system menu reads the items when it appears,
      // which can be right after the selection settles.
      publishNativeSelectionMenu(
        nativeOwnerRef.current,
        nativeMenuItems(next, latestRef.current),
        performNative,
      );
    },
    [nativeMenu, performNative],
  );
  useLayoutEffect(() => {
    updateSelectionRef.current = updateSelection;
  }, [updateSelection]);

  // Gates can change while the selection stays put (an answer settles, labels
  // change); the popover re-evaluates on render, so the native items must too.
  const nativeItems = nativeMenu
    ? nativeMenuItems(selection, { labels, canAdd, canComment, extraActions })
    : NO_ITEMS;
  const nativeItemsKey = JSON.stringify(nativeItems);
  useEffect(() => {
    if (!nativeMenu || composingRef.current) return;
    publishNativeSelectionMenu(
      nativeOwnerRef.current,
      JSON.parse(nativeItemsKey) as NativeSelectionMenuItem[],
      performNative,
    );
  }, [nativeItemsKey, nativeMenu, performNative]);

  useEffect(() => {
    if (!nativeMenu) return;
    const owner = nativeOwnerRef.current;
    return () => {
      publishNativeSelectionMenu(owner, [], () => {});
    };
  }, [nativeMenu]);

  const sync = useCallback(() => {
    frameRef.current = null;
    if (suppressRef.current || composingRef.current) return;
    // Keep the latest range endpoints even when the selected text and line
    // remain unchanged; repeated prose can otherwise retain an old anchor.
    const result = readSelection(container.current, mobileTouchRef.current);
    hasNonCollapsedSelectionRef.current = result.kind !== "none";
    if (result.kind === "offscreen") {
      // Preserve Escape dismissal across offscreen scroll; only hide the popover temporarily.
      const dismissed = dismissedRef.current;
      if (
        dismissed !== null &&
        (dismissed.host !== result.host || dismissed.text !== result.text)
      ) {
        dismissedRef.current = null;
      }
      updateSelection(null);
      return;
    }
    const next = result.kind === "ready" ? result.selection : null;
    const dismissed = dismissedRef.current;
    if (
      next !== null &&
      dismissed !== null &&
      next.host === dismissed.host &&
      next.text === dismissed.text
    ) {
      updateSelection(null);
      return;
    }
    if (
      next === null ||
      dismissed === null ||
      next.host !== dismissed.host ||
      next.text !== dismissed.text
    ) {
      dismissedRef.current = null;
    }
    updateSelection(next);
  }, [container, updateSelection]);

  const schedule = useCallback(() => {
    if (frameRef.current !== null) return;
    let ran = false;
    const id = window.requestAnimationFrame(() => {
      ran = true;
      sync();
    });
    if (!ran) frameRef.current = id;
  }, [sync]);

  useEffect(() => {
    syncLiveSelectionPresence();
    const composition = observeComposition(document);
    const motion = layoutMotionFor(container.current ?? document);
    const clearDragSuppression = (): void => {
      if (!suppressRef.current) return;
      suppressRef.current = false;
      window.removeEventListener("pointermove", onPointerMoveWhileSuppressed, true);
    };
    // If a drag-selection release happens outside the window or is swallowed by
    // native drag/context-menu handling, the first button-less move recovers it.
    const onPointerMoveWhileSuppressed = (event: PointerEvent): void => {
      if (event.buttons === 0) {
        clearDragSuppression();
        syncLiveSelectionPresence();
        schedule();
      }
    };
    // A pointer release ends a drag selection; keyboard and double-click
    // selection settle without one.
    const onPointerUp = (): void => {
      clearDragSuppression();
      syncLiveSelectionPresence();
      schedule();
    };
    const onKeyUp = (): void => {
      syncLiveSelectionPresence();
      schedule();
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      // The note card is itself a `data-selection-actions` element, so a press
      // on its padding must count as inside; `closest` starts at the element.
      const origin =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (origin?.closest("[data-selection-actions]") != null) return;
      // Right-click or secondary buttons do not start a drag selection.
      if (event.button !== 0) return;
      // Preserve an open comment card while the user has typed a draft so an
      // accidental outside click does not discard unsaved note text.
      if (composingRef.current && (commentFieldRef.current?.value.trim() ?? "") !== "") {
        return;
      }
      if (nativeMenu) {
        // The system menu decides when it shows. A tap that leaves the selection
        // in place (iOS toggles the menu that way) must keep the items published,
        // so only selectionchange updates them here.
        closeComposing();
        return;
      }
      // Long-press may end in pointercancel. Keep its input type through handle drags.
      mobileTouchRef.current = isMobileTouch(event, origin);
      suppressRef.current = true;
      window.addEventListener("pointermove", onPointerMoveWhileSuppressed, true);
      dismissedRef.current = null;
      updateSelection(null);
      closeComposing();
    };
    const onSelectionChange = (): void => {
      if (!syncLiveSelectionPresence()) {
        dismissedRef.current = null;
        updateSelection(null);
        return;
      }
      if (nativeMenu) {
        // No popover to batch per frame; the menu needs the items before it appears.
        if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
        sync();
        return;
      }
      schedule();
    };
    const onScroll = (event: Event): void => {
      if (
        !composingRef.current &&
        visibleSelectionRef.current === null &&
        !hasNonCollapsedSelectionRef.current
      ) {
        return;
      }
      if (!composingRef.current && visibleSelectionRef.current === null && motion.active) {
        return;
      }
      // The note field scrolls itself when its text overflows; that is not
      // the transcript moving away from the passage.
      const target = event.target;
      if (target instanceof Element && target.closest("[data-selection-actions]") !== null) return;
      // Ignore scrolls in unrelated panes (e.g. sidebar or another split view) that
      // cannot move the transcript container or the currently selected answer.
      const anchorEl = visibleSelectionRef.current?.host ?? container.current;
      if (
        target instanceof Element &&
        anchorEl !== null &&
        !target.contains(anchorEl) &&
        !anchorEl.contains(target)
      ) {
        return;
      }
      // Opening the keyboard or incoming messages can also scroll the transcript.
      // Keep the card mounted while editing, focused inside the card, or holding a draft.
      if (composingRef.current) {
        const field = commentFieldRef.current;
        const card = field?.closest("[data-selection-actions]") ?? null;
        if (
          field !== null &&
          (field === document.activeElement ||
            card?.contains(document.activeElement) === true ||
            field.value !== "")
        )
          return;
        closeComposing();
        return;
      }
      // For a live selection popover, re-measure on the next frame instead of
      // permanently dismissing it: minor streaming/layout scroll shifts keep the
      // popover anchored, while scrolling the passage off-screen hides it and
      // scrolling it back into view restores it.
      const live = window.getSelection();
      if (
        visibleSelectionRef.current !== null ||
        (live !== null && live.rangeCount > 0 && !live.isCollapsed)
      ) {
        schedule();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      mobileTouchRef.current = false;
      clearDragSuppression();
      if (event.key !== "Escape" || event.defaultPrevented || composition.guards(event)) return;
      if (composingRef.current) {
        if (topModal(document) !== undefined) return;
        event.preventDefault();
        closeComposing();
        return;
      }
      const visible = visibleSelectionRef.current;
      if (visible === null) return;
      event.preventDefault();
      dismissedRef.current = { host: visible.host, text: visible.text };
      updateSelection(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    window.addEventListener("mouseup", onPointerUp, true);
    window.addEventListener("dragend", onPointerUp, true);
    window.addEventListener("blur", onPointerUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    // Capture also observes non-bubbling scrolls in the containing chat scrollport.
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointermove", onPointerMoveWhileSuppressed, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      window.removeEventListener("mouseup", onPointerUp, true);
      window.removeEventListener("dragend", onPointerUp, true);
      window.removeEventListener("blur", onPointerUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("scroll", onScroll, true);
      composition.dispose();
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [
    closeComposing,
    container,
    nativeMenu,
    schedule,
    sync,
    syncLiveSelectionPresence,
    updateSelection,
  ]);

  const composingRect = composing?.rect;
  const composingRange = composing?.range;
  useEffect(() => {
    if (composingRect === undefined || composingRange === undefined) return;
    const viewport = window.visualViewport;
    const card = commentFieldRef.current?.closest<HTMLElement>("[data-selection-actions]");
    const reposition = (): void => {
      const height = card?.offsetHeight ?? COMMENT_CARD_HEIGHT;
      const placement = placeSelection(composingRect, height);
      setComposing((current) =>
        current?.rect === composingRect ? { ...current, placement } : current,
      );
    };
    const clearHighlight = highlightResponseRanges([composingRange]);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reposition);
    if (card != null) resize?.observe(card);
    window.addEventListener("resize", reposition);
    viewport?.addEventListener("resize", reposition);
    viewport?.addEventListener("scroll", reposition, { passive: true });
    reposition();
    return () => {
      clearHighlight();
      resize?.disconnect();
      window.removeEventListener("resize", reposition);
      viewport?.removeEventListener("resize", reposition);
      viewport?.removeEventListener("scroll", reposition);
    };
  }, [composingRect, composingRange]);

  const composingAnswerKey = composing?.anchor?.answerKey ?? null;
  useEffect(() => {
    onComposingAnswerChange?.(composingAnswerKey);
    return () => {
      if (composingAnswerKey !== null) onComposingAnswerChange?.(null);
    };
  }, [composingAnswerKey, onComposingAnswerChange]);

  if (composing !== null) {
    const placed = composing.placement;
    return createPortal(
      <SelectionCommentCard
        excerpt={composing.text}
        labels={labels}
        fieldRef={commentFieldRef}
        below={placed.below}
        style={{
          zIndex: portalZIndex,
          left: placed.left,
          top: placed.top,
          maxWidth: placed.maxWidth,
          transform: `${placed.transform} translateZ(0)`,
        }}
        onSubmit={(comment) => {
          // The selected text and answer anchor were already captured when the
          // card opened, and SelectionActions remounts on session switch. Do
          // not fail submission if an incoming message virtualized or replaced
          // the original DOM host element while the user was typing.
          if (container.current === null) return false;
          const annotation: SelectionAnnotationDraft =
            composing.anchor === undefined
              ? { text: composing.text, annotation: comment }
              : { text: composing.text, annotation: comment, anchor: composing.anchor };
          if (!onAdd(annotation, composing.host)) return false;
          if (composing.host.isConnected) clearSelection(composing.host);
          syncLiveSelectionPresence();
          closeComposing();
          return true;
        }}
        onCancel={closeComposing}
      />,
      document.body,
    );
  }
  if (selection === null || nativeMenu) return null;
  const {
    showAdd,
    showComment,
    extras: visibleExtraActions,
  } = offeredActions(selection.host, { labels, canAdd, canComment, extraActions });
  if (!showAdd && !showComment && visibleExtraActions.length === 0) return null;
  const placed = placeSelection(selection.rect, 0, selection.touchBounds);
  return createPortal(
    <div
      className={css.popover}
      data-selection-touch={selection.touchBounds ? "" : undefined}
      data-placement={placed.below ? "below" : "above"}
      style={{
        zIndex: portalZIndex,
        left: placed.left,
        top: placed.top,
        maxWidth: placed.maxWidth,
        transform: `${placed.transform} translateZ(0)`,
      }}
      data-selection-actions
      onPointerDown={(event) => {
        // Keep focus on the control so the captured range remains meaningful.
        event.preventDefault();
      }}
    >
      {showAdd && (
        <button type="button" className={css.action} onClick={() => addToChat(selection)}>
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            <path d="M12 7v6" />
            <path d="M9 10h6" />
          </svg>
          <span>{labels.addToChat}</span>
        </button>
      )}
      {showComment && (
        <button type="button" className={css.action} onClick={() => startComment(selection)}>
          <span>{labels.comment}</span>
        </button>
      )}
      {visibleExtraActions.map((action) => (
        <button
          key={action.id}
          type="button"
          className={css.action}
          data-selection-extra-action={action.id}
          onClick={() => runExtra(action, selection)}
        >
          <span>{action.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
