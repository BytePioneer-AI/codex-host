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
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { isMobileDevice } from "./focus.ts";
import { highlightResponseRanges, lastSelectionRect } from "./ResponseAnnotationMarks.tsx";
import {
  EXCLUDED_SELECTION,
  captureResponseAnnotationAnchor,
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
    "__codexhostAndroidHostSwitcher" in window ||
    userAgentData?.platform === "Android" ||
    isMobileDevice()
  );
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

/**
 * Read the current selection when it belongs to exactly one answer body.
 * @param root - the scrolling transcript that holds every rendered answer.
 * @param mobileTouch - whether a finger started the selection on a phone or tablet.
 * @returns the selection, or null for a collapsed, empty, or cross-owner range.
 */
function readSelection(root: Element | null, mobileTouch: boolean): AnswerSelection | null {
  if (root === null || typeof window === "undefined") return null;
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = elementOf(range.startContainer);
  const end = elementOf(range.endContainer);
  const host = start?.closest("[data-selection-answer]");
  if (
    host === null ||
    host === undefined ||
    !root.contains(host) ||
    end?.closest("[data-selection-answer]") !== host ||
    host.hasAttribute("data-selection-answer-streaming") ||
    start?.closest(EXCLUDED_SELECTION) != null ||
    end?.closest(EXCLUDED_SELECTION) != null
  )
    return null;
  const text = selectedText(range);
  const rect = lastSelectionRect(range);
  if (text === "" || rect === undefined) return null;
  return {
    text,
    rect,
    range: range.cloneRange(),
    host,
    ...(mobileTouch ? { touchBounds: range.getBoundingClientRect() } : {}),
  };
}

function clearSelection(host: Element): void {
  const live = window.getSelection();
  if (live !== null && host.contains(live.anchorNode) && host.contains(live.focusNode))
    live.removeAllRanges();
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
  extraActions,
  container,
  portalZIndex,
  onComposingAnswerChange,
}: {
  labels: SelectionActionsLabels;
  onAdd: (annotation: SelectionAnnotationDraft, host: Element) => boolean;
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

  const updateSelection = useCallback((next: AnswerSelection | null) => {
    visibleSelectionRef.current = next;
    setSelection(next);
  }, []);

  const closeComposing = useCallback(() => {
    composingRef.current = false;
    setComposing(null);
  }, []);

  const sync = useCallback(() => {
    frameRef.current = null;
    if (suppressRef.current || composingRef.current) return;
    // Keep the latest range endpoints even when the selected text and line
    // remain unchanged; repeated prose can otherwise retain an old anchor.
    const next = readSelection(container.current, mobileTouchRef.current);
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
    frameRef.current = window.requestAnimationFrame(sync);
  }, [sync]);

  useEffect(() => {
    // A pointer release ends a drag selection; keyboard and double-click
    // selection settle without one.
    const onPointerUp = (): void => {
      suppressRef.current = false;
      schedule();
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      // The note card is itself a `data-selection-actions` element, so a press
      // on its padding must count as inside; `closest` starts at the element.
      const origin =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (origin?.closest("[data-selection-actions]") != null) return;
      // Long-press may end in pointercancel. Keep its input type through handle drags.
      mobileTouchRef.current = isMobileTouch(event, origin);
      suppressRef.current = true;
      dismissedRef.current = null;
      updateSelection(null);
      closeComposing();
    };
    const onSelectionChange = (): void => {
      const live = window.getSelection();
      if (live === null || live.rangeCount === 0 || live.isCollapsed) {
        dismissedRef.current = null;
        updateSelection(null);
        return;
      }
      schedule();
    };
    const onScroll = (event: Event): void => {
      // The note field scrolls itself when its text overflows; that is not
      // the transcript moving away from the passage.
      const target = event.target;
      if (target instanceof Element && target.closest("[data-selection-actions]") !== null) return;
      // Opening the keyboard or incoming messages can also scroll the transcript.
      // Keep the card mounted while editing, focused inside the card, or holding a draft.
      const field = commentFieldRef.current;
      const card = field?.closest("[data-selection-actions]") ?? null;
      if (
        field !== null &&
        (field === document.activeElement ||
          card?.contains(document.activeElement) === true ||
          field.value !== "")
      )
        return;
      updateSelection(null);
      closeComposing();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      mobileTouchRef.current = false;
      const visible = visibleSelectionRef.current;
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        composingRef.current ||
        visible === null
      )
        return;
      event.preventDefault();
      dismissedRef.current = { host: visible.host, text: visible.text };
      updateSelection(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", schedule);
    // Capture also observes non-bubbling scrolls in the containing chat scrollport.
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", schedule);
      window.removeEventListener("scroll", onScroll, true);
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [schedule, closeComposing, updateSelection]);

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
          closeComposing();
          return true;
        }}
        onCancel={closeComposing}
      />,
      document.body,
    );
  }
  if (selection === null) return null;
  const placed = placeSelection(selection.rect, 0, selection.touchBounds);
  const stillInTranscript = (): boolean =>
    selection.host.isConnected && container.current?.contains(selection.host) === true;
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
      <button
        type="button"
        className={css.action}
        onClick={() => {
          if (!stillInTranscript()) return;
          const anchor = captureResponseAnnotationAnchor(selection.host, selection.range);
          const annotation: SelectionAnnotationDraft =
            anchor === undefined ? { text: selection.text } : { text: selection.text, anchor };
          if (!onAdd(annotation, selection.host)) return;
          clearSelection(selection.host);
          updateSelection(null);
        }}
      >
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
      <button
        type="button"
        className={css.action}
        onClick={() => {
          if (!stillInTranscript()) return;
          // Capture the live range before the card focuses its input and the
          // browser collapses the page selection. A missing anchor is valid:
          // the text-only comment remains attachable.
          const anchor = captureResponseAnnotationAnchor(selection.host, selection.range);
          clearSelection(selection.host);
          // Set before state so a selection frame already queued sees the card.
          composingRef.current = true;
          setComposing({
            ...selection,
            anchor,
            placement: placeSelection(selection.rect, COMMENT_CARD_HEIGHT),
          });
          updateSelection(null);
        }}
      >
        <span>{labels.comment}</span>
      </button>
      {extraActions?.map((action) => (
        <button
          key={action.id}
          type="button"
          className={css.action}
          data-selection-extra-action={action.id}
          onClick={() => {
            if (!stillInTranscript()) return;
            const anchor = captureResponseAnnotationAnchor(selection.host, selection.range);
            const draft: SelectionAnnotationDraft =
              anchor === undefined ? { text: selection.text } : { text: selection.text, anchor };
            if (!action.onSelect(draft, selection.host)) return;
            clearSelection(selection.host);
            updateSelection(null);
          }}
        >
          <span>{action.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
