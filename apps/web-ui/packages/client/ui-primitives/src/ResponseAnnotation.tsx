/**
 * One response-annotation reference: the composer rail entry, the inline label
 * a reply uses, and the card both open. Presentation only — the annotation's
 * text and comment arrive from the message that carries them.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  IconCloseFillRegular,
  IconCloseOutlineRegular,
  IconCornerDownLeftOutlineRegular,
  IconEditOutlineRegular,
  IconTrashOutlineRegular,
} from "./icons/index.tsx";
import { observeComposition } from "./keyboard-composition.ts";
import { overlayTopMargin } from "./overlay-top-margin.ts";
import { useDismissOnOutsidePointer } from "./useDismissOnOutsidePointer.ts";
import css from "./ResponseAnnotation.module.css";

/** Localized strings for the annotation card and its triggers. */
export interface ResponseAnnotationLabels {
  /** Visible label of annotation N, e.g. "Annotation 1". */
  label: (index: number) => string;
  /** Rail entry body, e.g. "1.". */
  railLabel: (index: number) => string;
  /** Card heading above the quoted selection. */
  selectedText: string;
  /** Card heading above the optional comment. */
  userComment: string;
  /** Accessible name of a rail entry. */
  railTitle: (index: number, excerpt: string) => string;
  /** Remove-button label. */
  remove: (index: number) => string;
  /** Optional placeholder when editing a draft annotation's comment in the popover. */
  editPlaceholder?: string;
  /** Optional save button label when editing a draft annotation in the popover. */
  save?: string;
  /** Optional cancel button label when editing a draft annotation in the popover. */
  cancel?: string;
  /** Optional compact remove button label inside an editable popover. */
  removeAction?: string;
}

/** One annotation's content as both the rail and the inline label show it. */
export interface ResponseAnnotationView {
  /** Selected text, already trimmed. */
  readonly text: string;
  /** Optional user comment. */
  readonly annotation?: string;
  /** Optional source speaker display name (used by Group Chat). */
  readonly from?: string;
  /** Optional source Thread or conversation ID (e.g. a Side Chat ID). */
  readonly sourceId?: string;
  /** Optional source message sequence number (used by Group Chat). */
  readonly seq?: number;
}

function formatAnnotationSource(annotation: ResponseAnnotationView): string | undefined {
  const from = annotation.from?.trim();
  const seq =
    annotation.seq !== undefined && Number.isSafeInteger(annotation.seq) && annotation.seq > 0
      ? `#${String(annotation.seq)}`
      : undefined;
  if (from && seq) return `${from} · ${seq}`;
  return from || seq || undefined;
}

const MAX_RAIL_EXCERPT = 48;
const CARD_WIDTH = 320;
const CARD_GAP = 8;
const VIEWPORT_MARGIN = 8;

/** One line of the rail entry: the selection with its line breaks folded. */
function excerptOf(text: string): string {
  const folded = text.replace(/\s+/gu, " ").trim();
  return folded.length <= MAX_RAIL_EXCERPT ? folded : `${folded.slice(0, MAX_RAIL_EXCERPT - 1)}…`;
}

/** Compact single-line chip preview: strips light inline Markdown without altering stored text. */
function previewExcerptOf(text: string): string {
  const cleaned = text
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/__(.+?)__/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|-|\*|\d+\.)\s+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length <= MAX_RAIL_EXCERPT
    ? cleaned
    : `${cleaned.slice(0, MAX_RAIL_EXCERPT - 1)}…`;
}

/**
 * The annotation body: quoted selection, then the optional comment.
 * @param props.annotation - the annotation to describe.
 * @param props.labels - localized headings.
 * @returns the card content.
 */
export function ResponseAnnotationCard({
  annotation,
  labels,
}: {
  annotation: ResponseAnnotationView;
  labels: ResponseAnnotationLabels;
}): ReactNode {
  const multiline = annotation.text.includes("\n");
  const source = formatAnnotationSource(annotation);
  return (
    <div className={css.card}>
      <div className={css.cardSection}>
        <div className={css.cardHeadingRow}>
          <div className={css.cardHeading}>{labels.selectedText}</div>
          {source !== undefined && <span className={css.cardSource}>{source}</span>}
        </div>
        {multiline ? (
          <pre className={css.cardPre} tabIndex={0}>
            {annotation.text}
          </pre>
        ) : (
          <div className={css.cardText}>{annotation.text}</div>
        )}
      </div>
      {annotation.annotation === undefined ? null : (
        <div className={css.cardSection}>
          <div className={css.cardHeading}>{labels.userComment}</div>
          <div className={css.cardText}>{annotation.annotation}</div>
        </div>
      )}
    </div>
  );
}

/** Anchor geometry of an open card, resolved before paint and while it is open. */
interface CardPosition {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly width: number;
  readonly maxHeight: number;
}

function EditableAnnotationCard({
  annotation,
  index,
  labels,
  disabled = false,
  onSave,
  onCancel,
  onRemove,
}: {
  annotation: ResponseAnnotationView;
  index?: number | undefined;
  labels: ResponseAnnotationLabels;
  disabled?: boolean | undefined;
  onSave: (next: string | undefined) => void;
  onCancel: () => void;
  onRemove?: (() => void) | undefined;
}): ReactNode {
  const [draft, setDraft] = useState(annotation.annotation ?? "");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const multiline = annotation.text.includes("\n");
  const source = formatAnnotationSource(annotation);

  useEffect(() => {
    setDraft(annotation.annotation ?? "");
  }, [annotation.annotation]);

  useEffect(() => {
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      if (compositionRef.current === observer) compositionRef.current = null;
    };
  }, []);

  useEffect(() => {
    const field = fieldRef.current;
    if (field === null || disabled) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    // Only focus on initial mount; transient disabled flips must not jump the caret.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if (fieldRef.current !== null) syncAutoHeight(fieldRef.current, TRAY_EDIT_MAX_HEIGHT);
  }, [draft]);

  const commit = (): void => {
    if (disabled) return;
    const trimmed = draft.trim();
    onSave(trimmed === "" ? undefined : trimmed);
  };

  return (
    <div
      className={css.card}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (compositionRef.current?.guards(event.nativeEvent) === true) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <div className={css.cardSection}>
        <div className={css.cardHeadingRow}>
          <div className={css.cardHeading}>{labels.selectedText}</div>
          {source !== undefined && <span className={css.cardSource}>{source}</span>}
        </div>
        {multiline ? (
          <pre className={css.cardPre} tabIndex={0}>
            {annotation.text}
          </pre>
        ) : (
          <div className={css.cardText}>{annotation.text}</div>
        )}
      </div>
      <div className={css.cardSection}>
        <div className={css.cardHeading}>{labels.userComment}</div>
        <textarea
          ref={fieldRef}
          rows={1}
          className={css.cardEditField}
          value={draft}
          disabled={disabled}
          placeholder={labels.editPlaceholder}
          aria-label={labels.userComment}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            if (compositionRef.current?.guards(event.nativeEvent) === true) return;
            event.preventDefault();
            event.stopPropagation();
            commit();
          }}
        />
      </div>
      <div className={css.cardActions}>
        {onRemove === undefined ? (
          <span />
        ) : (
          <button
            type="button"
            className={css.cardRemoveBtn}
            disabled={disabled}
            aria-label={labels.remove(index ?? 1)}
            onClick={onRemove}
          >
            <IconTrashOutlineRegular size={12} />
            <span>{labels.removeAction ?? labels.remove(index ?? 1)}</span>
          </button>
        )}
        <div className={css.cardActionGroup}>
          <button type="button" className={css.cardCancelBtn} onClick={onCancel}>
            {labels.cancel ?? "Cancel"}
          </button>
          <button type="button" className={css.cardSaveBtn} disabled={disabled} onClick={commit}>
            <span>{labels.save ?? "Save"}</span>
            <kbd className={css.cardKbd} aria-hidden="true">
              ↵
            </kbd>
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Show the annotation card anchored to a trigger, dismissed by an outside
 * pointer or Escape. When `onUpdate` is supplied, the card opens an inline
 * editor for the annotation's comment and optional remove control.
 * @param props.anchor - the trigger element (rendered in place).
 * @param props.annotation - content of the card.
 * @param props.labels - localized headings.
 * @param props.className - anchor styling from the caller.
 * @param props.open - controlled open state when paired with `onOpenChange`, or initial open state.
 * @param props.onOpenChange - controlled open-state handler.
 * @param props.onActivate - runs when the trigger is clicked, before toggling the card.
 * @param props.onUpdate - enables inline editing inside the popover card.
 * @param props.onRemove - optional remove action shown inside an editable popover card.
 * @param props.editDisabled - disables inline editing controls while the draft is locked.
 * @param props.index - one-based annotation position for accessible labels.
 * @returns the trigger and, while open, its portaled card.
 */
export function ResponseAnnotationPopover({
  anchor,
  annotation,
  labels,
  className,
  title,
  open: openProp = false,
  onOpenChange,
  onActivate,
  onUpdate,
  onRemove,
  editDisabled = false,
  index,
}: {
  anchor: ReactNode;
  annotation: ResponseAnnotationView;
  labels: ResponseAnnotationLabels;
  className?: string | undefined;
  title?: string | undefined;
  open?: boolean;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onActivate?: (() => void) | undefined;
  onUpdate?: ((annotation: string | undefined) => boolean | void) | undefined;
  onRemove?: (() => void) | undefined;
  editDisabled?: boolean | undefined;
  index?: number | undefined;
}): ReactNode {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(openProp);
  const controlled = onOpenChange !== undefined;
  const open = controlled ? openProp : uncontrolledOpen;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const controlledRef = useRef(controlled);
  controlledRef.current = controlled;
  const anchorRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CardPosition | null>(null);
  const close = useCallback(() => {
    if (controlledRef.current) onOpenChangeRef.current?.(false);
    else setUncontrolledOpen(false);
  }, []);
  const toggle = useCallback(() => {
    if (controlledRef.current) onOpenChangeRef.current?.(!open);
    else setUncontrolledOpen((current) => !current);
  }, [open]);
  useDismissOnOutsidePointer(anchorRef, open && position !== null, close, cardRef);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) close();
    };
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("keydown", dismiss);
    };
  }, [open, close]);
  useEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const place = (): void => {
      const trigger = anchorRef.current?.getBoundingClientRect();
      if (trigger === undefined) return;
      const width = Math.min(CARD_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
      const topMargin = overlayTopMargin(VIEWPORT_MARGIN);
      const belowTop = Math.max(topMargin, trigger.bottom + CARD_GAP);
      const above = Math.max(0, trigger.top - CARD_GAP - topMargin);
      const below = Math.max(0, window.innerHeight - belowTop - VIEWPORT_MARGIN);
      const onTop = below < 260 && above > below;
      setPosition({
        left: Math.max(
          VIEWPORT_MARGIN,
          Math.min(trigger.left, window.innerWidth - width - VIEWPORT_MARGIN),
        ),
        ...(onTop
          ? { bottom: Math.max(VIEWPORT_MARGIN, window.innerHeight - trigger.top + CARD_GAP) }
          : { top: belowTop }),
        width,
        maxHeight: onTop ? above : below,
      });
    };
    place();
    let resizeObserver: ResizeObserver | null = null;
    // The card's measured height feeds the placement, so place again once it
    // is in the DOM and observe height changes while editing.
    const settle = requestAnimationFrame(() => {
      place();
      if (cardRef.current !== null && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(place);
        resizeObserver.observe(cardRef.current);
      }
    });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(settle);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  return (
    <span ref={anchorRef} className={clsx(css.triggerSeat, className)}>
      <button
        type="button"
        className={css.trigger}
        title={title}
        aria-expanded={open}
        onClick={() => {
          onActivate?.();
          toggle();
        }}
      >
        {anchor}
      </button>
      {open &&
        position !== null &&
        createPortal(
          <div
            ref={cardRef}
            className={css.popover}
            role="dialog"
            aria-label={labels.selectedText}
            data-selection-actions=""
            style={{
              left: position.left,
              ...(position.top === undefined ? {} : { top: position.top }),
              ...(position.bottom === undefined ? {} : { bottom: position.bottom }),
              width: position.width,
              maxHeight: position.maxHeight,
            }}
          >
            {onUpdate !== undefined ? (
              <EditableAnnotationCard
                annotation={annotation}
                index={index}
                labels={labels}
                disabled={editDisabled}
                onSave={(next) => {
                  if (next !== annotation.annotation && onUpdate(next) === false) return;
                  close();
                }}
                onCancel={close}
                onRemove={
                  onRemove === undefined
                    ? undefined
                    : () => {
                        close();
                        onRemove();
                      }
                }
              />
            ) : (
              <ResponseAnnotationCard annotation={annotation} labels={labels} />
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}

/**
 * One composer-rail entry: its one-based number, the selection excerpt, and
 * the remove affordance; activating the body opens the card.
 * @param props.index - one-based annotation position.
 * @param props.annotation - the annotation.
 * @param props.labels - localized strings.
 * @param props.onActivate - runs when the chip body is clicked, before toggling the card.
 * @param props.onRemove - removes this annotation from the draft.
 * @returns the rail entry.
 */
export function ResponseAnnotationChip({
  index,
  annotation,
  labels,
  onActivate,
  onRemove,
}: {
  index: number;
  annotation: ResponseAnnotationView;
  labels: ResponseAnnotationLabels;
  onActivate?: (() => void) | undefined;
  /** Omitted for a sent message: its annotations are history and cannot be removed. */
  onRemove?: (() => void) | undefined;
}): ReactNode {
  const source = formatAnnotationSource(annotation);
  const title = source
    ? `${labels.railTitle(index, excerptOf(annotation.text))} (${source})`
    : labels.railTitle(index, excerptOf(annotation.text));
  return (
    <div className={css.chip} data-response-annotation={index}>
      <ResponseAnnotationPopover
        annotation={annotation}
        labels={labels}
        title={title}
        className={css.chipBody}
        onActivate={onActivate}
        anchor={
          <>
            <span className={css.chipNumber}>{labels.railLabel(index)}</span>
            {source !== undefined && <span className={css.chipSource}>{source}</span>}
            <span className={css.chipText}>{previewExcerptOf(annotation.text)}</span>
          </>
        }
      />
      {onRemove === undefined ? null : (
        <button
          type="button"
          className={css.chipRemove}
          aria-label={labels.remove(index)}
          onClick={onRemove}
        >
          <IconCloseFillRegular size={12} />
        </button>
      )}
    </div>
  );
}

/**
 * The inline label a reply uses once per answered annotation.
 * @param props.index - one-based annotation position.
 * @param props.annotation - the annotation, absent when the message no longer resolves it.
 * @param props.labels - localized strings.
 * @returns the label, opening the card only when the annotation is known.
 */
export function ResponseAnnotationLabel({
  index,
  annotation,
  labels,
}: {
  index: number;
  annotation: ResponseAnnotationView | undefined;
  labels: ResponseAnnotationLabels;
}): ReactNode {
  if (annotation === undefined) return <span className={css.label}>{labels.label(index)}</span>;
  return (
    <ResponseAnnotationPopover
      annotation={annotation}
      labels={labels}
      title={labels.railTitle(index, excerptOf(annotation.text))}
      className={css.labelSeat}
      anchor={<span className={css.label}>{labels.label(index)}</span>}
    />
  );
}

/** One unsent annotation entry displayed in the composer's embedded tray. */
export interface ResponseAnnotationTrayItem extends ResponseAnnotationView {
  readonly id: string;
  readonly canReveal?: boolean;
}

/** Localized strings for the embedded composer annotation tray. */
export interface ResponseAnnotationTrayLabels {
  readonly regionAria: string;
  readonly count: (count: number) => string;
  readonly clearAll: string;
  readonly collapse?: string;
  readonly expand?: string;
  readonly emptyComment: string;
  readonly editHint: (index: number) => string;
  readonly revealHint: (index: number) => string;
  readonly remove: (index: number) => string;
}

const TRAY_EDIT_MAX_HEIGHT = 112;

function supportsFieldSizingContent(): boolean {
  return (
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("field-sizing", "content")
  );
}

function syncAutoHeight(field: HTMLTextAreaElement, maxHeight: number): void {
  if (supportsFieldSizingContent()) return;
  field.style.height = "auto";
  field.style.height = `${String(Math.min(field.scrollHeight, maxHeight))}px`;
}

/**
 * Embedded composer annotation tray:
 * shows quoted excerpt + editable comment per row, links hover state with
 * transcript highlights, and supports inline editing and one-click clear-all.
 */
export function ResponseAnnotationTray({
  annotations,
  hoveredId,
  disabled = false,
  labels,
  cardLabels,
  onHover,
  onReveal,
  onUpdate,
  onRemove,
  onClearAll,
}: {
  annotations: readonly ResponseAnnotationTrayItem[];
  hoveredId?: string | undefined;
  disabled?: boolean | undefined;
  labels: ResponseAnnotationTrayLabels;
  cardLabels?: ResponseAnnotationLabels | undefined;
  onHover?: ((id: string | null) => void) | undefined;
  onReveal?: ((id: string) => void) | undefined;
  onUpdate?: ((id: string, annotation: string | undefined) => void) | undefined;
  onRemove?: ((id: string) => void) | undefined;
  onClearAll?: (() => void) | undefined;
}): ReactNode {
  const [collapsed, setCollapsed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const editFieldRef = useRef<HTMLTextAreaElement>(null);
  const commentButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const skipBlurCommitRef = useRef(false);
  const restoreFocusIdRef = useRef<string | null>(null);
  const ownedHoverRef = useRef<string | null>(null);
  const onHoverRef = useRef(onHover);
  onHoverRef.current = onHover;

  const canEdit = !disabled && onUpdate !== undefined;
  const canRemove = !disabled && onRemove !== undefined;
  const canClearAll = !disabled && onClearAll !== undefined;

  const setHovered = useCallback((id: string | null): void => {
    ownedHoverRef.current = id;
    onHoverRef.current?.(id);
  }, []);

  useEffect(() => {
    return () => {
      if (ownedHoverRef.current !== null) {
        ownedHoverRef.current = null;
        onHoverRef.current?.(null);
      }
    };
  }, []);

  useEffect(() => {
    skipBlurCommitRef.current = false;
    if (editingId === null) {
      const targetId = restoreFocusIdRef.current;
      if (targetId !== null) {
        restoreFocusIdRef.current = null;
        commentButtonRefs.current.get(targetId)?.focus({ preventScroll: true });
      }
      return;
    }
    const field = editFieldRef.current;
    if (field !== null) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    }
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      if (compositionRef.current === observer) compositionRef.current = null;
    };
  }, [editingId]);

  const draftNoteRef = useRef(draftNote);
  draftNoteRef.current = draftNote;
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;

  useEffect(() => {
    if (editingId === null) return;
    const active = annotations.find((item) => item.id === editingId);
    if (active === undefined) {
      skipBlurCommitRef.current = true;
      setEditingId(null);
      return;
    }
    if (disabled) {
      // Preserve typed text across transient lock transitions (e.g. history resync).
      const trimmed = draftNoteRef.current.trim();
      const next = trimmed === "" ? undefined : trimmed;
      if (next !== active.annotation) onUpdateRef.current?.(active.id, next);
      skipBlurCommitRef.current = true;
      setEditingId(null);
    }
  }, [editingId, annotations, disabled]);

  useLayoutEffect(() => {
    if (editingId === null || editFieldRef.current === null) return;
    syncAutoHeight(editFieldRef.current, TRAY_EDIT_MAX_HEIGHT);
  }, [editingId, draftNote]);

  const hasTrayRows = annotations.some(
    (item) => !(item.from !== undefined && item.canReveal === false),
  );

  useEffect(() => {
    if (!hasTrayRows) {
      setCollapsed(false);
    }
  }, [hasTrayRows]);

  if (annotations.length === 0) return null;

  const indexed = annotations.map((item, idx) => ({ item, number: idx + 1 }));
  const quoteChips = indexed.filter(
    ({ item }) => item.from !== undefined && item.canReveal === false,
  );
  const trayRows = indexed.filter(
    ({ item }) => !(item.from !== undefined && item.canReveal === false),
  );
  const resolvedCardLabels: ResponseAnnotationLabels = cardLabels ?? {
    label: (index) => `#${String(index)}`,
    railLabel: (index) => `${String(index)}.`,
    selectedText: labels.regionAria,
    userComment: labels.emptyComment,
    railTitle: (index, excerpt) => `${String(index)}. ${excerpt}`,
    remove: labels.remove,
  };

  const beginEditFromPointer = (
    event: ReactMouseEvent<HTMLButtonElement>,
    item: ResponseAnnotationTrayItem,
  ): void => {
    if (event.button !== 0 || editingId === null || editingId === item.id || onUpdate === undefined)
      return;
    // Commit the active row and switch directly so textarea collapse
    // cannot shift the target button away before click fires.
    event.preventDefault();
    const active = annotations.find((entry) => entry.id === editingId);
    if (active !== undefined) {
      const trimmed = draftNote.trim();
      const next = trimmed === "" ? undefined : trimmed;
      if (next !== active.annotation) onUpdate(active.id, next);
    }
    skipBlurCommitRef.current = true;
    setDraftNote(item.annotation ?? "");
    setEditingId(item.id);
  };

  const beginEditOnClick = (item: ResponseAnnotationTrayItem): void => {
    if (editingId === item.id) return;
    skipBlurCommitRef.current = false;
    setDraftNote(item.annotation ?? "");
    setEditingId(item.id);
  };

  const commitEdit = (item: ResponseAnnotationTrayItem, restoreFocus = false): void => {
    const trimmed = draftNote.trim();
    const next = trimmed === "" ? undefined : trimmed;
    if (next !== item.annotation) onUpdate?.(item.id, next);
    if (restoreFocus) restoreFocusIdRef.current = item.id;
    skipBlurCommitRef.current = true;
    setEditingId(null);
  };

  const handleEditKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
    item: ResponseAnnotationTrayItem,
  ): void => {
    if (event.key !== "Escape" && (event.key !== "Enter" || event.shiftKey)) return;
    if (compositionRef.current?.guards(event.nativeEvent) === true) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      restoreFocusIdRef.current = item.id;
      skipBlurCommitRef.current = true;
      setEditingId(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    commitEdit(item, true);
  };

  return (
    <>
      {quoteChips.length > 0 && (
        <div
          className={clsx(css.quoteStrip, trayRows.length > 0 && css.quoteStripWithTray)}
          role="list"
          aria-label={labels.regionAria}
          data-composer-quote-chips=""
        >
          {quoteChips.map(({ item, number }) => {
            const source = formatAnnotationSource(item);
            const preview = previewExcerptOf(item.text);
            const hasNote = Boolean(item.annotation);
            const chipTitle = source
              ? hasNote
                ? `${source} · ${preview}\n${item.annotation}`
                : `${source} · ${preview}`
              : preview;
            return (
              <div
                key={item.id}
                role="listitem"
                className={clsx(css.quoteChip, hasNote && css.quoteChipWithNote)}
                data-response-annotation={number}
                data-response-annotation-id={item.id}
                data-response-quote-chip=""
                data-source-id={item.sourceId}
              >
                <ResponseAnnotationPopover
                  annotation={item}
                  index={number}
                  labels={resolvedCardLabels}
                  title={chipTitle}
                  className={css.quoteChipTrigger}
                  editDisabled={!canEdit}
                  onUpdate={
                    onUpdate === undefined
                      ? undefined
                      : (comment) => {
                          onUpdate(item.id, comment);
                        }
                  }
                  onRemove={
                    canRemove
                      ? () => {
                          if (hoveredId === item.id) setHovered(null);
                          onRemove(item.id);
                        }
                      : undefined
                  }
                  anchor={
                    <>
                      <IconCornerDownLeftOutlineRegular size={12} className={css.quoteChipIcon} />
                      {source !== undefined && (
                        <span className={css.quoteChipSource}>{source}</span>
                      )}
                      {source !== undefined && (
                        <span className={css.quoteChipSep} aria-hidden="true" />
                      )}
                      <span className={css.quoteChipText}>{preview}</span>
                      {hasNote && <span className={css.quoteChipNoteDot} aria-hidden="true" />}
                    </>
                  }
                />
                {canRemove && (
                  <button
                    type="button"
                    className={css.quoteChipRemove}
                    aria-label={labels.remove(number)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => {
                      if (hoveredId === item.id) setHovered(null);
                      onRemove(item.id);
                    }}
                  >
                    <IconCloseOutlineRegular size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {trayRows.length > 0 && (
        <section
          className={clsx(css.tray, collapsed && css.trayCollapsed)}
          aria-label={labels.regionAria}
          data-composer-annotations
          data-collapsed={collapsed ? "true" : undefined}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return;
            setHovered(null);
          }}
        >
          <div className={clsx(css.trayHead, collapsed && css.trayHeadCollapsed)}>
            <button
              type="button"
              className={css.trayToggle}
              aria-expanded={!collapsed}
              aria-label={collapsed ? labels.expand : labels.collapse}
              title={collapsed ? labels.expand : labels.collapse}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                if (!collapsed && editingId !== null) {
                  const active = annotations.find((entry) => entry.id === editingId);
                  if (active !== undefined) {
                    const trimmed = draftNote.trim();
                    const next = trimmed === "" ? undefined : trimmed;
                    if (next !== active.annotation) onUpdate?.(active.id, next);
                  }
                  skipBlurCommitRef.current = true;
                  setEditingId(null);
                }
                setHovered(null);
                setCollapsed((prev) => !prev);
              }}
            >
              <IconChevronDownOutlineRegular
                size={12}
                className={clsx(css.trayChevron, collapsed && css.trayChevronCollapsed)}
              />
              <span className={css.trayCount}>{labels.count(trayRows.length)}</span>
            </button>
            {canClearAll && (quoteChips.length === 0 || canRemove) && (
              <button
                type="button"
                className={css.trayClear}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  skipBlurCommitRef.current = true;
                  setEditingId(null);
                  setHovered(null);
                  // Keep clear-all scoped to the rows displayed in this tray.
                  if (quoteChips.length === 0) {
                    onClearAll();
                  } else {
                    for (const { item } of trayRows) onRemove?.(item.id);
                  }
                }}
              >
                {labels.clearAll}
              </button>
            )}
          </div>
          {!collapsed && (
            <ol className={css.trayList}>
              {trayRows.map(({ item, number }) => {
                const isHovered = hoveredId === item.id;
                const isEditing = canEdit && editingId === item.id;
                const quotePreview = item.text.replace(/\s+/gu, " ").trim();
                const source = formatAnnotationSource(item);
                return (
                  <li
                    key={item.id}
                    className={clsx(css.trayRow, isHovered && css.trayRowHovered)}
                    data-response-annotation={number}
                    data-response-annotation-id={item.id}
                    onPointerEnter={(event) => {
                      if (event.pointerType === "touch") return;
                      setHovered(item.id);
                    }}
                    onFocus={(event) => {
                      if (
                        event.target instanceof Element &&
                        event.target.matches(":focus-visible")
                      ) {
                        setHovered(item.id);
                      }
                    }}
                    onBlur={(event) => {
                      if (
                        !event.currentTarget.contains(event.relatedTarget as Node | null) &&
                        hoveredId === item.id
                      ) {
                        setHovered(null);
                      }
                    }}
                  >
                    <span
                      className={clsx(css.trayNumber, isHovered && css.trayNumberHovered)}
                      aria-hidden="true"
                    >
                      {number}
                    </span>
                    <div className={css.trayBody}>
                      {source !== undefined && <div className={css.traySource}>{source}</div>}
                      {item.canReveal !== false && onReveal !== undefined ? (
                        <button
                          type="button"
                          className={css.trayQuote}
                          title={labels.revealHint(number)}
                          onClick={() => {
                            onReveal(item.id);
                          }}
                        >
                          {quotePreview}
                        </button>
                      ) : (
                        <div className={css.trayQuoteStatic}>{quotePreview}</div>
                      )}
                      {isEditing ? (
                        <textarea
                          ref={editFieldRef}
                          rows={1}
                          className={css.trayEdit}
                          aria-label={labels.editHint(number)}
                          value={draftNote}
                          onChange={(event) => {
                            setDraftNote(event.target.value);
                          }}
                          onKeyDown={(event) => {
                            handleEditKeyDown(event, item);
                          }}
                          onBlur={() => {
                            if (skipBlurCommitRef.current) {
                              skipBlurCommitRef.current = false;
                              return;
                            }
                            commitEdit(item);
                          }}
                        />
                      ) : canEdit ? (
                        <button
                          ref={(node) => {
                            if (node === null) commentButtonRefs.current.delete(item.id);
                            else commentButtonRefs.current.set(item.id, node);
                          }}
                          type="button"
                          className={clsx(
                            css.trayComment,
                            !item.annotation && css.trayCommentEmpty,
                          )}
                          aria-label={labels.editHint(number)}
                          title={labels.editHint(number)}
                          onMouseDown={(event) => {
                            beginEditFromPointer(event, item);
                          }}
                          onClick={() => {
                            beginEditOnClick(item);
                          }}
                        >
                          {item.annotation ?? labels.emptyComment}
                        </button>
                      ) : (
                        <div
                          className={clsx(
                            css.trayCommentStatic,
                            !item.annotation && css.trayCommentEmpty,
                          )}
                        >
                          {item.annotation ?? labels.emptyComment}
                        </div>
                      )}
                    </div>
                    {(canEdit || canRemove) && (
                      <div className={css.trayActions}>
                        {canEdit && !isEditing && (
                          <button
                            type="button"
                            className={css.trayEditBtn}
                            aria-label={labels.editHint(number)}
                            title={labels.editHint(number)}
                            onMouseDown={(event) => {
                              beginEditFromPointer(event, item);
                            }}
                            onClick={() => {
                              beginEditOnClick(item);
                            }}
                          >
                            <IconEditOutlineRegular size={12} />
                          </button>
                        )}
                        {canRemove && (
                          <button
                            type="button"
                            className={css.trayRemove}
                            aria-label={labels.remove(number)}
                            onMouseDown={(event) => {
                              event.preventDefault();
                            }}
                            onClick={() => {
                              if (editingId === item.id) {
                                skipBlurCommitRef.current = true;
                                setEditingId(null);
                              }
                              if (hoveredId === item.id) setHovered(null);
                              onRemove(item.id);
                            }}
                          >
                            <IconCloseOutlineRegular size={12} />
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      )}
    </>
  );
}
