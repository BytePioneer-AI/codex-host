/**
 * Composer tray of picked sidebar-browser elements with desktop hover preview
 * and click-to-edit per-element note popover.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  Cancel01Icon,
  CursorRectangleSelection01Icon,
  Globe02Icon,
  Note01Icon,
} from "@hugeicons/core-free-icons";
import {
  BROWSER_ANNOTATION_LIMITS,
  browserAnnotationHost,
  browserAnnotationLabel,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import {
  hasCoarsePrimaryPointer,
  observeComposition,
  UiIcon,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { InputActions } from "../contract/input.ts";
import css from "./BrowserAnnotationChips.module.css";

/** Stable empty array for sessions without picked browser elements. */
export const EMPTY_BROWSER_ANNOTATIONS: readonly BrowserElementAnnotation[] = [];

const CARD_WIDTH = 340;
const CARD_GAP = 8;
const VIEWPORT_MARGIN = 8;
const HOVER_OPEN_DELAY_MS = 180;
const HOVER_CLOSE_DELAY_MS = 140;

interface PopoverPosition {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly width: number;
  readonly maxHeight: number;
}

type OpenState = {
  readonly id: string;
  readonly mode: "hover" | "edit";
};

function computePopoverPosition(anchor: HTMLElement): PopoverPosition {
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(CARD_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(rect.left, window.innerWidth - width - VIEWPORT_MARGIN),
  );
  const above = Math.max(0, rect.top - CARD_GAP - VIEWPORT_MARGIN);
  const below = Math.max(0, window.innerHeight - rect.bottom - CARD_GAP - VIEWPORT_MARGIN);
  const preferAbove = above >= 220 || above >= below;
  return {
    left,
    width,
    maxHeight: Math.max(120, preferAbove ? above : below),
    ...(preferAbove
      ? { bottom: Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + CARD_GAP) }
      : { top: Math.max(VIEWPORT_MARGIN, rect.bottom + CARD_GAP) }),
  };
}

function BrowserElementDetails({
  item,
  t,
}: {
  readonly item: BrowserElementAnnotation;
  readonly t: TranslateNS<"conversation">;
}): ReactNode {
  const attrEntries = Object.entries(item.attributes).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
  );
  const sizeText = `${String(Math.round(item.rect.width))} × ${String(Math.round(item.rect.height))}`;
  return (
    <>
      <div className={css.popoverHeader}>
        <UiIcon
          icon={Globe02Icon}
          size={13}
          strokeWidth={1.7}
          className={css.popoverGlobe}
          aria-hidden="true"
        />
        <div className={css.popoverPageMeta}>
          {item.pageTitle && <div className={css.popoverPageTitle}>{item.pageTitle}</div>}
          <div className={css.popoverUrl}>{item.url}</div>
        </div>
      </div>
      <div className={css.metaRow}>
        <code className={css.metaBadge}>{`<${item.tag}>`}</code>
        {item.role && <span className={css.metaBadge}>{item.role}</span>}
        <span className={css.metaSize}>{sizeText}</span>
      </div>
      <div className={css.section}>
        <div className={css.sectionLabel}>{t("browserAnnotation.selector")}</div>
        <code className={css.selectorCode}>{item.selector}</code>
      </div>
      {item.text && (
        <div className={css.section}>
          <div className={css.sectionLabel}>{t("browserAnnotation.visibleText")}</div>
          <div className={css.detailText}>{item.text}</div>
        </div>
      )}
      {attrEntries.length > 0 && (
        <div className={css.section}>
          <div className={css.sectionLabel}>{t("browserAnnotation.attributes")}</div>
          <div className={css.attrList}>
            {attrEntries.map(([key, value]) => (
              <span key={key} className={css.attrItem}>
                <span className={css.attrKey}>{key}</span>
                <span className={css.attrVal}>{value}</span>
              </span>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function BrowserAnnotationPopover({
  anchor,
  item,
  mode,
  disabled,
  onSave,
  onCancel,
  onRemove,
  onMouseEnter,
  onMouseLeave,
  t,
}: {
  readonly anchor: HTMLElement;
  readonly item: BrowserElementAnnotation;
  readonly mode: "hover" | "edit";
  readonly disabled: boolean;
  readonly onSave: (note: string | undefined) => void;
  readonly onCancel: () => void;
  readonly onRemove: () => void;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
  readonly t: TranslateNS<"conversation">;
}): ReactNode {
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement>(anchor);
  anchorRef.current = anchor;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const [draft, setDraft] = useState(item.note ?? "");
  const [position, setPosition] = useState<PopoverPosition>(() => computePopoverPosition(anchor));

  useEffect(() => {
    setDraft(item.note ?? "");
  }, [item.id, item.note]);

  useDismissOnOutsidePointer(anchorRef, mode === "edit", onCancel, cardRef);

  useEffect(() => {
    const place = (): void => {
      if (anchorRef.current.isConnected) setPosition(computePopoverPosition(anchorRef.current));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, mode]);

  useEffect(() => {
    if (mode !== "edit") return;
    const observer = observeComposition(document);
    compositionRef.current = observer;
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (observer.guards(event)) return;
      event.preventDefault();
      onCancel();
    };
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("keydown", onEscape);
      observer.dispose();
      if (compositionRef.current === observer) compositionRef.current = null;
    };
  }, [mode, onCancel]);

  useLayoutEffect(() => {
    if (mode !== "edit" || disabled) return;
    const field = fieldRef.current;
    if (field === null) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }, [mode, item.id, disabled]);

  const commit = (): void => {
    if (disabled) return;
    const trimmed = draft.trim();
    onSave(trimmed === "" ? undefined : trimmed);
  };

  const label = browserAnnotationLabel(item);

  return createPortal(
    <div
      ref={cardRef}
      className={css.popover}
      role={mode === "edit" ? "dialog" : "tooltip"}
      aria-label={label}
      data-hover-card=""
      data-browser-annotation-popover={mode}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{
        left: position.left,
        width: position.width,
        maxHeight: position.maxHeight,
        ...(position.top === undefined ? {} : { top: position.top }),
        ...(position.bottom === undefined ? {} : { bottom: position.bottom }),
      }}
    >
      <BrowserElementDetails item={item} t={t} />
      {mode === "hover" ? (
        item.note ? (
          <div className={css.section}>
            <div className={css.sectionLabel}>{t("browserAnnotation.noteLabel")}</div>
            <div className={css.detailText}>{item.note}</div>
          </div>
        ) : (
          <div className={css.hoverHint}>{t("browserAnnotation.clickToAddNote")}</div>
        )
      ) : (
        <>
          <div className={css.section}>
            <div className={css.noteHeaderRow}>
              <label className={css.sectionLabel} htmlFor={`browser-note-${item.id}`}>
                {t("browserAnnotation.noteLabel")}
              </label>
              {draft.length > 350 && (
                <span className={css.charCount}>
                  {`${String(draft.length)}/${String(BROWSER_ANNOTATION_LIMITS.note)}`}
                </span>
              )}
            </div>
            <textarea
              id={`browser-note-${item.id}`}
              ref={fieldRef}
              rows={2}
              maxLength={BROWSER_ANNOTATION_LIMITS.note}
              className={css.noteField}
              value={draft}
              disabled={disabled}
              placeholder={t("browserAnnotation.notePlaceholder")}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  if (compositionRef.current?.guards(event.nativeEvent) === true) return;
                  event.preventDefault();
                  event.stopPropagation();
                  onCancel();
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  if (compositionRef.current?.guards(event.nativeEvent) === true) return;
                  event.preventDefault();
                  event.stopPropagation();
                  commit();
                }
              }}
            />
          </div>
          <div className={css.popoverActions}>
            <button type="button" className={css.removeBtn} disabled={disabled} onClick={onRemove}>
              {t("browserAnnotation.removeAction")}
            </button>
            <div className={css.popoverActionGroup}>
              <button type="button" className={css.cancelBtn} onClick={onCancel}>
                {t("browserAnnotation.cancel")}
              </button>
              <button type="button" className={css.saveBtn} disabled={disabled} onClick={commit}>
                {t("browserAnnotation.save")}
              </button>
            </div>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

export interface BrowserAnnotationChipsProps {
  readonly annotations: readonly BrowserElementAnnotation[];
  readonly disabled?: boolean;
  readonly inputActions?: InputActions | undefined;
  readonly onUpdateNote?: ((id: string, note: string | undefined) => void) | undefined;
  readonly onRemove?: ((id: string) => void) | undefined;
  readonly t: TranslateNS<"conversation">;
}

/**
 * Compact strip of picked browser elements above the composer editor.
 * Hover previews element details on desktop; click opens the note editor.
 */
export function BrowserAnnotationChips({
  annotations,
  disabled = false,
  inputActions,
  onUpdateNote,
  onRemove,
  t,
}: BrowserAnnotationChipsProps): ReactNode {
  const [openState, setOpenState] = useState<OpenState | null>(null);
  const chipRefs = useRef(new Map<string, HTMLDivElement>());
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearHoverTimer = useCallback((): void => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const activeItem =
    openState === null ? undefined : annotations.find((item) => item.id === openState.id);
  const activeAnchor = openState === null ? undefined : chipRefs.current.get(openState.id);

  useEffect(() => {
    if (openState !== null && activeItem === undefined) setOpenState(null);
  }, [openState, activeItem]);

  const handleUpdateNote = useCallback(
    (id: string, note: string | undefined) => {
      if (onUpdateNote !== undefined) onUpdateNote(id, note);
      else inputActions?.updateBrowserAnnotationNote(id, note);
    },
    [inputActions, onUpdateNote],
  );

  const handleRemove = useCallback(
    (id: string) => {
      if (onRemove !== undefined) onRemove(id);
      else inputActions?.removeBrowserAnnotation(id);
    },
    [inputActions, onRemove],
  );

  const closePopover = useCallback(() => {
    clearHoverTimer();
    setOpenState(null);
  }, [clearHoverTimer]);

  if (annotations.length === 0) return null;

  const scheduleHoverOpen = (id: string): void => {
    if (hasCoarsePrimaryPointer()) return;
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      setOpenState((current) => (current?.mode === "edit" ? current : { id, mode: "hover" }));
    }, HOVER_OPEN_DELAY_MS);
  };

  const scheduleHoverClose = (): void => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      setOpenState((current) => (current?.mode === "hover" ? null : current));
    }, HOVER_CLOSE_DELAY_MS);
  };

  return (
    <div
      className={css.strip}
      role="list"
      aria-label={t("browserAnnotation.rail")}
      data-composer-browser-annotations=""
    >
      {annotations.map((item) => {
        const label = browserAnnotationLabel(item);
        const host = browserAnnotationHost(item.url);
        const hasNote = Boolean(item.note?.trim());
        const isEditing = openState?.id === item.id && openState.mode === "edit";
        return (
          <div
            key={item.id}
            ref={(el) => {
              if (el === null) chipRefs.current.delete(item.id);
              else chipRefs.current.set(item.id, el);
            }}
            role="listitem"
            className={clsx(css.chip, hasNote && css.chipWithNote, isEditing && css.chipActive)}
            data-browser-annotation-chip=""
            data-browser-annotation-id={item.id}
            onMouseEnter={() => {
              scheduleHoverOpen(item.id);
            }}
            onMouseLeave={scheduleHoverClose}
          >
            <button
              type="button"
              className={css.chipTrigger}
              aria-expanded={isEditing}
              aria-label={t("browserAnnotation.editHint", { label })}
              onClick={() => {
                clearHoverTimer();
                setOpenState((current) =>
                  current?.id === item.id && current.mode === "edit"
                    ? null
                    : { id: item.id, mode: "edit" },
                );
              }}
            >
              <UiIcon
                icon={CursorRectangleSelection01Icon}
                size={13}
                strokeWidth={1.7}
                className={css.chipIcon}
                aria-hidden="true"
              />
              <span className={css.chipLabel}>{label}</span>
              {host !== "" && <span className={css.chipHost}>{host}</span>}
              {hasNote && (
                <span
                  className={css.noteBadge}
                  title={item.note}
                  aria-label={t("browserAnnotation.hasNote")}
                >
                  <UiIcon icon={Note01Icon} size={11} strokeWidth={1.8} aria-hidden="true" />
                </span>
              )}
            </button>
            <button
              type="button"
              className={css.chipRemove}
              disabled={disabled}
              aria-label={t("browserAnnotation.remove", { label })}
              onClick={() => {
                if (openState?.id === item.id) closePopover();
                handleRemove(item.id);
              }}
            >
              <UiIcon icon={Cancel01Icon} size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        );
      })}
      {openState !== null && activeItem !== undefined && activeAnchor !== undefined && (
        <BrowserAnnotationPopover
          anchor={activeAnchor}
          item={activeItem}
          mode={openState.mode}
          disabled={disabled}
          onSave={(note) => {
            handleUpdateNote(activeItem.id, note);
            closePopover();
          }}
          onCancel={closePopover}
          onRemove={() => {
            closePopover();
            handleRemove(activeItem.id);
          }}
          onMouseEnter={clearHoverTimer}
          onMouseLeave={() => {
            if (openState.mode === "hover") scheduleHoverClose();
          }}
          t={t}
        />
      )}
    </div>
  );
}
