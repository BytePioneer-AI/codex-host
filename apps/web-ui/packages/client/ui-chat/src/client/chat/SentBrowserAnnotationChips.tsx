/** Read-only browser element chips restored above historical user messages. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  CursorRectangleSelection01Icon,
  Globe02Icon,
  Note01Icon,
} from "@hugeicons/core-free-icons";
import {
  browserAnnotationHost,
  browserAnnotationLabel,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import {
  hasCoarsePrimaryPointer,
  UiIcon,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import css from "./SentBrowserAnnotationChips.module.css";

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
  readonly index: number;
  readonly mode: "hover" | "click";
};

function computePopoverPosition(anchor: HTMLElement): PopoverPosition {
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(CARD_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(rect.right - width, window.innerWidth - width - VIEWPORT_MARGIN),
  );
  const above = Math.max(0, rect.top - CARD_GAP - VIEWPORT_MARGIN);
  const below = Math.max(0, window.innerHeight - rect.bottom - CARD_GAP - VIEWPORT_MARGIN);
  const preferBelow = below >= 220 || below >= above;
  return {
    left,
    width,
    maxHeight: Math.max(120, preferBelow ? below : above),
    ...(preferBelow
      ? { top: Math.max(VIEWPORT_MARGIN, rect.bottom + CARD_GAP) }
      : { bottom: Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + CARD_GAP) }),
  };
}

function SentBrowserAnnotationPopover({
  anchor,
  item,
  mode,
  onClose,
  onMouseEnter,
  onMouseLeave,
  t,
}: {
  readonly anchor: HTMLElement;
  readonly item: BrowserElementAnnotation;
  readonly mode: "hover" | "click";
  readonly onClose: () => void;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement>(anchor);
  anchorRef.current = anchor;
  const [position, setPosition] = useState<PopoverPosition>(() => computePopoverPosition(anchor));

  useDismissOnOutsidePointer(anchorRef, mode === "click", onClose, cardRef);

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
    if (mode !== "click") return;
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("keydown", onEscape);
    };
  }, [mode, onClose]);

  const attrEntries = Object.entries(item.attributes).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
  );
  const sizeText = `${String(Math.round(item.rect.width))} × ${String(Math.round(item.rect.height))}`;
  const label = browserAnnotationLabel(item);

  return createPortal(
    <div
      ref={cardRef}
      className={css.popover}
      role={mode === "click" ? "dialog" : "tooltip"}
      aria-label={label}
      data-hover-card=""
      data-sent-browser-annotation-popover={mode}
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
      {item.note && (
        <div className={css.section}>
          <div className={css.sectionLabel}>{t("browserAnnotation.noteLabel")}</div>
          <div className={css.detailText}>{item.note}</div>
        </div>
      )}
    </div>,
    document.body,
  );
}

export function SentBrowserAnnotationChips({
  annotations,
  t,
}: {
  readonly annotations: readonly BrowserElementAnnotation[];
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const [openState, setOpenState] = useState<OpenState | null>(null);
  const chipRefs = useRef(new Map<number, HTMLButtonElement>());
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearHoverTimer = useCallback((): void => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const closePopover = useCallback(() => {
    clearHoverTimer();
    setOpenState(null);
  }, [clearHoverTimer]);

  const activeItem = openState === null ? undefined : annotations[openState.index];
  const activeAnchor = openState === null ? undefined : chipRefs.current.get(openState.index);

  useEffect(() => {
    if (openState !== null && activeItem === undefined) setOpenState(null);
  }, [openState, activeItem]);

  if (annotations.length === 0) return null;

  const scheduleHoverOpen = (index: number): void => {
    if (hasCoarsePrimaryPointer()) return;
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      setOpenState((current) => (current?.mode === "click" ? current : { index, mode: "hover" }));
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
      className={css.row}
      role="list"
      aria-label={t("browserAnnotation.rail")}
      data-message-browser-annotations=""
    >
      {annotations.map((item, index) => {
        const label = browserAnnotationLabel(item);
        const host = browserAnnotationHost(item.url);
        const hasNote = Boolean(item.note?.trim());
        const isOpen = openState?.index === index && openState.mode === "click";
        return (
          <button
            key={`${String(index)}:${item.url}:${item.selector}`}
            ref={(el) => {
              if (el === null) chipRefs.current.delete(index);
              else chipRefs.current.set(index, el);
            }}
            type="button"
            role="listitem"
            className={clsx(css.chip, hasNote && css.chipWithNote, isOpen && css.chipActive)}
            aria-expanded={isOpen}
            aria-label={t("browserAnnotation.inspectHint", { label })}
            data-sent-browser-annotation-chip=""
            onMouseEnter={() => {
              scheduleHoverOpen(index);
            }}
            onMouseLeave={scheduleHoverClose}
            onClick={() => {
              clearHoverTimer();
              setOpenState((current) =>
                current?.index === index && current.mode === "click"
                  ? null
                  : { index, mode: "click" },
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
        );
      })}
      {openState !== null && activeItem !== undefined && activeAnchor !== undefined && (
        <SentBrowserAnnotationPopover
          anchor={activeAnchor}
          item={activeItem}
          mode={openState.mode}
          onClose={closePopover}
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
