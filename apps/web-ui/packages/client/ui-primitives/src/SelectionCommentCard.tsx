/**
 * The comment card that opens beside a selected passage: the passage as a
 * quoted excerpt and a borderless note field beside a monochrome submit pill.
 * Enter attaches, Shift+Enter breaks the line, Escape and outside presses close it.
 *
 * The card only collects text. Where it sits, whether the selection is still
 * valid, and how the note joins the draft belong to {@link SelectionActions}.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { observeComposition } from "./keyboard-composition.ts";
import { useBackDismiss } from "./useModalLayer.ts";
import css from "./SelectionCommentCard.module.css";

/** Approximate drawn height in px (excerpt + single-row input), used before measurement. */
export const COMMENT_CARD_HEIGHT = 104;
const FIELD_MAX_HEIGHT = 116;
const VIEWPORT_MARGIN = 8;

interface DragPosition {
  readonly left: number;
  readonly top: number;
}

interface ActiveDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly originLeft: number;
  readonly originTop: number;
  width: number;
  height: number;
  moved: boolean;
}

function measureCardLayoutSize(
  card: HTMLElement,
  rect?: DOMRect,
): { readonly width: number; readonly height: number } {
  const width =
    card.offsetWidth > 0 ? card.offsetWidth : (rect ?? card.getBoundingClientRect()).width;
  const height =
    card.offsetHeight > 0 ? card.offsetHeight : (rect ?? card.getBoundingClientRect()).height;
  return { width, height };
}

function clampCardPosition(left: number, top: number, width: number, height: number): DragPosition {
  const viewport = window.visualViewport;
  const offsetLeft = viewport?.offsetLeft ?? 0;
  const offsetTop = viewport?.offsetTop ?? 0;
  const viewportWidth = viewport?.width ?? window.innerWidth;
  const viewportHeight = viewport?.height ?? window.innerHeight;
  const minLeft = offsetLeft + VIEWPORT_MARGIN;
  const maxLeft = Math.max(minLeft, offsetLeft + viewportWidth - VIEWPORT_MARGIN - width);
  const minTop = offsetTop + VIEWPORT_MARGIN;
  const maxTop = Math.max(minTop, offsetTop + viewportHeight - VIEWPORT_MARGIN - height);
  return {
    left: Math.min(Math.max(left, minLeft), maxLeft),
    top: Math.min(Math.max(top, minTop), maxTop),
  };
}

function supportsFieldSizingContent(): boolean {
  return (
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("field-sizing", "content")
  );
}

/** Owner-provided copy for the card. */
export interface SelectionCommentLabels {
  /** Accessible name and placeholder of the note field. */
  readonly placeholder: string;
  /** Button label: attach the passage together with the note. */
  readonly submit: string;
  /** Button label: close the note field without attaching it. */
  readonly cancel: string;
  /** Feedback shown when the draft can no longer be attached. */
  readonly unavailable: string;
}

/**
 * Collect one note for a selected passage.
 * @param props.excerpt - the selected text, shown as a compact quote.
 * @param props.labels - localized copy.
 * @param props.fieldRef - lets the owner preserve the draft on background scroll.
 * @param props.style - fixed-position anchor resolved by the caller.
 * @param props.below - whether the card is drawn below the selection.
 * @param props.onSubmit - attaches the passage with the trimmed note; false keeps the card open.
 * @param props.onCancel - closes the card without attaching.
 * @returns the card.
 */
export function SelectionCommentCard({
  excerpt,
  labels,
  fieldRef,
  style,
  below,
  onSubmit,
  onCancel,
}: {
  excerpt: string;
  labels: SelectionCommentLabels;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  style: CSSProperties;
  below: boolean;
  onSubmit: (comment: string) => boolean;
  onCancel: () => void;
}): ReactNode {
  const [value, setValue] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [dragPosition, setDragPosition] = useState<DragPosition | null>(null);
  const [dragging, setDragging] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveDrag | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const comment = value.trim();
  useBackDismiss(fieldRef, true, onCancel);

  useEffect(() => {
    // The card is placed from the selection's rect; letting focus scroll the
    // page would move the passage away from it.
    fieldRef.current?.focus({ preventScroll: true });
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      if (compositionRef.current === observer) compositionRef.current = null;
    };
  }, [fieldRef]);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (field === null || supportsFieldSizingContent()) return;
    field.style.height = "auto";
    field.style.height = `${String(Math.min(field.scrollHeight, FIELD_MAX_HEIGHT))}px`;
  }, [fieldRef, value]);

  const hasDragPosition = dragPosition !== null;
  useEffect(() => {
    if (!hasDragPosition) return;
    const card = cardRef.current;
    const viewport = window.visualViewport;
    const reclamp = (): void => {
      const currentCard = cardRef.current;
      if (currentCard === null) return;
      const { width, height } = measureCardLayoutSize(currentCard);
      if (dragRef.current !== null) {
        dragRef.current.width = width;
        dragRef.current.height = height;
      }
      setDragPosition((current) => {
        if (current === null) return null;
        const clamped = clampCardPosition(current.left, current.top, width, height);
        return clamped.left === current.left && clamped.top === current.top ? current : clamped;
      });
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reclamp);
    if (card !== null) resize?.observe(card);
    window.addEventListener("resize", reclamp);
    viewport?.addEventListener("resize", reclamp);
    viewport?.addEventListener("scroll", reclamp, { passive: true });
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", reclamp);
      viewport?.removeEventListener("resize", reclamp);
      viewport?.removeEventListener("scroll", reclamp);
    };
  }, [hasDragPosition]);

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Synthetic pointer events in tests may not have an active capture.
    }
  };

  const onHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current !== null) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button") !== null) return;
    const card = cardRef.current;
    if (card === null) return;
    const rect = card.getBoundingClientRect();
    const { width, height } = measureCardLayoutSize(card, rect);
    // Compensate for the centered enter animation `scale` so grabbing the
    // header during the 170ms mount transition keeps the unscaled origin.
    const originLeft = rect.left + (rect.width - width) / 2;
    const originTop = rect.top + (rect.height - height) / 2;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft,
      originTop,
      width,
      height,
      moved: false,
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore capture failures for synthetic events.
    }
  };

  const onHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = dragRef.current;
    if (active === null || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (!active.moved && dx === 0 && dy === 0) return;
    active.moved = true;
    setDragPosition(
      clampCardPosition(active.originLeft + dx, active.originTop + dy, active.width, active.height),
    );
  };

  const resolvedStyle: CSSProperties =
    dragPosition === null
      ? style
      : {
          ...style,
          left: dragPosition.left,
          top: dragPosition.top,
          transform: "translateZ(0)",
        };

  const submit = (): void => {
    if (comment === "") return;
    setUnavailable(false);
    if (!onSubmit(comment)) setUnavailable(true);
  };

  return (
    <div
      ref={cardRef}
      className={css.card}
      role="dialog"
      aria-label={labels.placeholder}
      data-placement={below ? "below" : "above"}
      data-dragging={dragging ? "true" : undefined}
      data-dragged={hasDragPosition ? "true" : undefined}
      style={resolvedStyle}
      data-selection-actions
      onKeyDown={(event) => {
        // Escape closes from any control in the card, but while an IME is
        // composing it belongs to the composition.
        if (event.key !== "Escape") return;
        if (compositionRef.current?.guards(event.nativeEvent) === true) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      onMouseDown={(event) => {
        // Pressing the card's padding or its button must not take focus from the
        // field; only the field itself may place the caret.
        if (event.target !== fieldRef.current) event.preventDefault();
      }}
    >
      <div
        className={css.header}
        data-comment-drag-handle
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        <blockquote className={css.excerpt}>{excerpt.replace(/\s+/gu, " ")}</blockquote>
        <button
          type="button"
          className={css.close}
          aria-label={labels.cancel}
          title={labels.cancel}
          onClick={onCancel}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
          </svg>
        </button>
      </div>
      <div className={css.inputRow}>
        <textarea
          ref={fieldRef}
          className={css.field}
          rows={1}
          value={value}
          placeholder={labels.placeholder}
          aria-label={labels.placeholder}
          onChange={(event) => {
            if (unavailable) setUnavailable(false);
            setValue(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            // An Enter that confirms an IME candidate must not attach the note.
            if (compositionRef.current?.guards(event.nativeEvent) === true) return;
            event.preventDefault();
            submit();
          }}
        />
        <button type="button" className={css.submit} disabled={comment === ""} onClick={submit}>
          <span>{labels.submit}</span>
          <kbd className={css.kbd} aria-hidden="true">
            ↵
          </kbd>
        </button>
      </div>
      {unavailable && (
        <div role="alert" className={css.error}>
          {labels.unavailable}
        </div>
      )}
    </div>
  );
}
