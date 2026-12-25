/**
 * Interactive element-picking overlay for server-CDP streamed sidebar browser tabs.
 *
 * Captures hover/click over the stream canvas, draws a zoom-accurate highlight box and badge,
 * and opens a clamped inline popover to attach a locator + optional modification note into the
 * active conversation composer draft without auto-sending.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  SquareDashedMousePointerIcon,
} from "@hugeicons/core-free-icons";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import {
  UiIcon,
  isBehindModal,
  observeComposition,
  topModal,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarBrowserPickedElement } from "@codexhost/shared-contracts/sidebar-browser";
import { formatElementBadgeLabel, formatPickedElementDraft } from "./element-picker-format.ts";
import type {
  BrowserElementPicker,
  ElementPickerState,
  ElementPickerStreamGeometry,
} from "./types.ts";
import css from "./ElementPickerOverlay.module.css";

const EDGE_MARGIN = 8;
const POPOVER_GAP = 8;
const POPOVER_MAX_WIDTH = 312;
const POPOVER_FALLBACK_HEIGHT = 176;
const BADGE_HEIGHT = 22;

interface ActiveOverlayEntry {
  readonly id: symbol;
  readonly getElement: () => HTMLDivElement | null;
}

const activeOverlayStack: ActiveOverlayEntry[] = [];

function registerActiveOverlay(entry: ActiveOverlayEntry): () => void {
  const existingIndex = activeOverlayStack.findIndex((item) => item.id === entry.id);
  if (existingIndex >= 0) activeOverlayStack.splice(existingIndex, 1);
  activeOverlayStack.push(entry);
  return () => {
    const index = activeOverlayStack.findIndex((item) => item.id === entry.id);
    if (index >= 0) activeOverlayStack.splice(index, 1);
  };
}

function promoteActiveOverlay(id: symbol): void {
  const index = activeOverlayStack.findIndex((item) => item.id === id);
  if (index < 0 || index === activeOverlayStack.length - 1) return;
  const [entry] = activeOverlayStack.splice(index, 1);
  if (entry !== undefined) activeOverlayStack.push(entry);
}

function isEditableElement(element: Element | null): boolean {
  if (element === null) return false;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return (
    element.closest(
      '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    ) !== null
  );
}

function ownsEscape(id: symbol, overlay: HTMLDivElement | null, hasSelection: boolean): boolean {
  const activeElement = document.activeElement;
  if (activeElement !== null) {
    if (overlay?.contains(activeElement) === true) return true;
    for (const entry of activeOverlayStack) {
      if (entry.id !== id && entry.getElement()?.contains(activeElement) === true) {
        return false;
      }
    }
    // Outside the picker overlay, let external editable inputs (composer / address bar / IME / @ menus) keep Escape.
    if (!hasSelection && isEditableElement(activeElement)) return false;
  }
  return activeOverlayStack.at(-1)?.id === id;
}

interface ScaledRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ElementPickerOverlayProps {
  readonly picker: BrowserElementPicker;
  readonly state: ElementPickerState;
  readonly pageUrl: string | undefined;
  readonly disabled: boolean;
  readonly onAppendDraft: (text: string) => boolean;
  readonly onFocusComposer: () => void;
  readonly t: TranslateNS<"sidebarBrowser">;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function toStreamPoint(
  clientX: number,
  clientY: number,
  geometry: ElementPickerStreamGeometry | undefined,
): { readonly x: number; readonly y: number } | undefined {
  if (geometry === undefined) return undefined;
  const { canvasRect, frameWidth, frameHeight } = geometry;
  if (canvasRect.width <= 0 || canvasRect.height <= 0 || frameWidth <= 0 || frameHeight <= 0) {
    return undefined;
  }
  const x = ((clientX - canvasRect.left) * frameWidth) / canvasRect.width;
  const y = ((clientY - canvasRect.top) * frameHeight) / canvasRect.height;
  if (x < 0 || y < 0 || x > frameWidth || y > frameHeight) return undefined;
  return { x, y };
}

function projectElementBox(
  element: SidebarBrowserPickedElement,
  geometry: ElementPickerStreamGeometry | undefined,
  overlayRect: DOMRect | undefined,
): ScaledRect | undefined {
  if (geometry === undefined || overlayRect === undefined) return undefined;
  const { canvasRect, frameWidth, frameHeight } = geometry;
  if (canvasRect.width <= 0 || canvasRect.height <= 0) return undefined;
  const sourceWidth = element.viewportWidth || frameWidth || 1;
  const sourceHeight = element.viewportHeight || frameHeight || 1;
  const scaleX = canvasRect.width / sourceWidth;
  const scaleY = canvasRect.height / sourceHeight;
  const offsetX = canvasRect.left - overlayRect.left;
  const offsetY = canvasRect.top - overlayRect.top;
  return {
    left: offsetX + element.box.x * scaleX,
    top: offsetY + element.box.y * scaleY,
    width: Math.max(2, element.box.width * scaleX),
    height: Math.max(2, element.box.height * scaleY),
  };
}

function computePopoverLayout(
  box: ScaledRect,
  containerWidth: number,
  containerHeight: number,
  popoverHeight: number,
): { readonly left: number; readonly top: number; readonly width: number } {
  const availableWidth = Math.max(0, containerWidth - EDGE_MARGIN * 2);
  const effectiveWidth =
    availableWidth > 0 ? Math.min(POPOVER_MAX_WIDTH, availableWidth) : POPOVER_MAX_WIDTH;
  const left = clamp(
    box.left,
    EDGE_MARGIN,
    Math.max(EDGE_MARGIN, containerWidth - effectiveWidth - EDGE_MARGIN),
  );

  const belowTop = box.top + box.height + POPOVER_GAP;
  const aboveTop = box.top - popoverHeight - POPOVER_GAP;
  let top: number;
  if (belowTop + popoverHeight <= containerHeight - EDGE_MARGIN) {
    top = belowTop;
  } else if (aboveTop >= EDGE_MARGIN) {
    top = aboveTop;
  } else {
    top = clamp(
      belowTop,
      EDGE_MARGIN,
      Math.max(EDGE_MARGIN, containerHeight - popoverHeight - EDGE_MARGIN),
    );
  }
  return { left, top, width: effectiveWidth };
}

export function ElementPickerOverlay({
  picker,
  state,
  pageUrl,
  disabled,
  onAppendDraft,
  onFocusComposer,
  t,
}: ElementPickerOverlayProps): ReactNode {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const captureRef = useRef<HTMLDivElement | null>(null);
  const badgeRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const instanceIdRef = useRef<symbol | null>(null);
  if (instanceIdRef.current === null) instanceIdRef.current = Symbol("element-picker-overlay");
  const pickerRef = useRef(picker);
  pickerRef.current = picker;

  const [note, setNote] = useState("");
  const [composerError, setComposerError] = useState(false);
  const [lastSelected, setLastSelected] = useState<SidebarBrowserPickedElement | null>(
    state.selected,
  );
  const [layoutTick, setLayoutTick] = useState(0);
  const [measuredPopoverHeight, setMeasuredPopoverHeight] = useState(POPOVER_FALLBACK_HEIGHT);
  const [measuredBadgeWidth, setMeasuredBadgeWidth] = useState(200);

  // Reset inline note state whenever the selected element changes or clears.
  if (lastSelected !== state.selected) {
    setLastSelected(state.selected);
    setNote("");
    setComposerError(false);
  }

  // Deactivate cleanly when the tab becomes ineligible (navigation error, port-forward, empty).
  useEffect(() => {
    if (disabled && state.active) {
      picker.setActive(false);
    }
  }, [disabled, picker, state.active]);

  // Clean up picker mode when the tab unmounts or the sidebar pane switches away.
  useEffect(
    () => () => {
      if (pickerRef.current.getSnapshot().active) {
        pickerRef.current.setActive(false);
      }
    },
    [],
  );

  // Focus the note field when the popover opens.
  useEffect(() => {
    if (!state.active || state.selected === null) return;
    noteRef.current?.focus({ preventScroll: true });
  }, [state.active, state.selected]);

  // Track active overlay ownership, install IME guard across the entire active picking session,
  // and intercept Escape ONLY when no foreground modal or external editable field owns focus.
  useEffect(() => {
    if (!state.active) return;
    const instanceId = instanceIdRef.current;
    if (instanceId === null) return;
    const observer = observeComposition(document);
    compositionRef.current = observer;
    const unregister = registerActiveOverlay({
      id: instanceId,
      getElement: () => overlayRef.current,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (compositionRef.current?.guards(event) === true || event.isComposing) return;
      const overlay = overlayRef.current;
      if (topModal(document) !== undefined || (overlay !== null && isBehindModal(overlay))) {
        return;
      }
      const hasSelection = pickerRef.current.getSnapshot().selected !== null;
      if (!ownsEscape(instanceId, overlay, hasSelection)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (hasSelection) {
        pickerRef.current.clearSelection();
      } else {
        pickerRef.current.setActive(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      unregister();
      observer.dispose();
      if (compositionRef.current === observer) compositionRef.current = null;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [state.active]);

  // Recompute projected coordinates when the sidebar viewport resizes or zooms.
  useEffect(() => {
    if (!state.active) return;
    const overlay = overlayRef.current;
    const bump = (): void => {
      setLayoutTick((value) => value + 1);
    };
    const resize =
      overlay !== null && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(bump)
        : undefined;
    if (overlay !== null) resize?.observe(overlay);
    window.addEventListener("resize", bump);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", bump);
    };
  }, [state.active]);

  // Forward wheel scroll while hovering so users can scroll the page to reach lower elements.
  useEffect(() => {
    if (!state.active) return;
    const capture = captureRef.current;
    if (capture === null) return;
    const onWheel = (event: WheelEvent): void => {
      if (pickerRef.current.getSnapshot().selected !== null) return;
      const geometry = pickerRef.current.getGeometry();
      const point = toStreamPoint(event.clientX, event.clientY, geometry);
      if (point === undefined || geometry === undefined) return;
      event.preventDefault();
      const scale =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? geometry.frameHeight
            : 1;
      pickerRef.current.scroll(point.x, point.y, event.deltaX * scale, event.deltaY * scale);
    };
    capture.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      capture.removeEventListener("wheel", onWheel);
    };
  }, [state.active]);

  // Re-measure popover and hover badge dimensions once rendered so edge clamping uses live sizes.
  useLayoutEffect(() => {
    if (!state.active) return;
    if (state.selected !== null) {
      const nextHeight =
        popoverRef.current?.offsetHeight ||
        (composerError ? POPOVER_FALLBACK_HEIGHT + 20 : POPOVER_FALLBACK_HEIGHT);
      setMeasuredPopoverHeight((prev) => (prev === nextHeight ? prev : nextHeight));
    } else if (state.hovered !== null) {
      const nextWidth = badgeRef.current?.offsetWidth || 200;
      setMeasuredBadgeWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    }
  }, [state.active, state.selected, state.hovered, composerError]);

  if (!state.active || disabled) return null;

  void layoutTick;
  const geometry = picker.getGeometry();
  const overlayRect = overlayRef.current?.getBoundingClientRect();
  const target = state.selected ?? state.hovered;
  const targetBox = target !== null ? projectElementBox(target, geometry, overlayRect) : undefined;
  const containerWidth = overlayRect?.width ?? geometry?.canvasRect.width ?? 0;
  const containerHeight = overlayRect?.height ?? geometry?.canvasRect.height ?? 0;

  const badgeLabel = target !== null ? formatElementBadgeLabel(target) : undefined;
  const dimsLabel =
    target !== null
      ? `${String(Math.round(target.box.width))}×${String(Math.round(target.box.height))}`
      : undefined;

  const maxBadgeWidth = Math.max(0, containerWidth - EDGE_MARGIN * 2);
  const effectiveBadgeWidth = Math.min(measuredBadgeWidth, maxBadgeWidth || measuredBadgeWidth);
  const badgeLeft =
    targetBox !== undefined
      ? clamp(
          targetBox.left,
          EDGE_MARGIN,
          Math.max(EDGE_MARGIN, containerWidth - effectiveBadgeWidth - EDGE_MARGIN),
        )
      : EDGE_MARGIN;
  const badgeTop =
    targetBox !== undefined
      ? targetBox.top >= BADGE_HEIGHT + EDGE_MARGIN
        ? targetBox.top - BADGE_HEIGHT - 4
        : clamp(
            targetBox.top + targetBox.height + 4,
            EDGE_MARGIN,
            Math.max(EDGE_MARGIN, containerHeight - BADGE_HEIGHT - EDGE_MARGIN),
          )
      : EDGE_MARGIN;

  const popoverHeight = popoverRef.current?.offsetHeight || measuredPopoverHeight;
  const fallbackPopoverWidth =
    containerWidth > EDGE_MARGIN * 2
      ? Math.min(POPOVER_MAX_WIDTH, containerWidth - EDGE_MARGIN * 2)
      : POPOVER_MAX_WIDTH;
  const popoverLayout =
    state.selected !== null
      ? targetBox !== undefined && !state.selectionBoxStale
        ? computePopoverLayout(targetBox, containerWidth, containerHeight, popoverHeight)
        : {
            left: clamp(
              Math.round((containerWidth - fallbackPopoverWidth) / 2),
              EDGE_MARGIN,
              Math.max(EDGE_MARGIN, containerWidth - fallbackPopoverWidth - EDGE_MARGIN),
            ),
            top: EDGE_MARGIN,
            width: fallbackPopoverWidth,
          }
      : undefined;

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (instanceIdRef.current !== null) promoteActiveOverlay(instanceIdRef.current);
    if (state.selected !== null || event.pointerType !== "mouse") return;
    const point = toStreamPoint(event.clientX, event.clientY, picker.getGeometry());
    if (point === undefined) {
      picker.clearHover();
      return;
    }
    picker.hover(point.x, point.y);
  };

  const handlePointerLeave = (): void => {
    if (state.selected === null) picker.clearHover();
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (instanceIdRef.current !== null) promoteActiveOverlay(instanceIdRef.current);
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    if (state.selected !== null) {
      picker.clearSelection();
      return;
    }
    const point = toStreamPoint(event.clientX, event.clientY, picker.getGeometry());
    if (point !== undefined) picker.select(point.x, point.y);
  };

  const handleAdd = (): void => {
    if (state.selected === null) return;
    const formatted = formatPickedElementDraft(state.selected, { note, pageUrl });
    if (!onAppendDraft(formatted)) {
      setComposerError(true);
      return;
    }
    setComposerError(false);
    setNote("");
    picker.markAdded();
  };

  const handleFinish = (): void => {
    const added = state.pickedCount > 0;
    picker.setActive(false);
    if (added) onFocusComposer();
  };

  const excerpt = state.selected?.textSnippet ?? state.selected?.ariaLabel;

  return (
    <div ref={overlayRef} className={css.overlay} data-element-picker-overlay="true">
      <div
        ref={captureRef}
        className={[css.captureLayer, state.selected !== null ? css.captureLayerLocked : ""].join(
          " ",
        )}
        role="presentation"
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
      />

      {target !== null &&
        targetBox !== undefined &&
        !(state.selected !== null && state.selectionBoxStale) && (
          <>
            <div
              className={[
                css.highlightBox,
                state.selected !== null ? css.highlightBoxLocked : "",
              ].join(" ")}
              data-element-picker-highlight="true"
              style={{
                left: `${String(targetBox.left)}px`,
                top: `${String(targetBox.top)}px`,
                width: `${String(targetBox.width)}px`,
                height: `${String(targetBox.height)}px`,
              }}
            />
            {state.selected === null && badgeLabel !== undefined && dimsLabel !== undefined && (
              <div
                ref={badgeRef}
                className={css.highlightBadge}
                style={{
                  left: `${String(badgeLeft)}px`,
                  top: `${String(badgeTop)}px`,
                }}
              >
                <span className={css.highlightBadgeSelector}>{badgeLabel}</span>
                <span className={css.highlightBadgeDims}>{dimsLabel}</span>
              </div>
            )}
          </>
        )}

      {state.selected !== null && popoverLayout !== undefined && (
        <div
          ref={popoverRef}
          className={css.popover}
          role="dialog"
          aria-label={t("picker.popoverTitle")}
          data-element-picker-popover="true"
          style={{
            left: `${String(popoverLayout.left)}px`,
            top: `${String(popoverLayout.top)}px`,
            width: `${String(popoverLayout.width)}px`,
          }}
        >
          <div className={css.popoverHeader}>
            <code className={css.selectorChip} title={badgeLabel}>
              {badgeLabel}
            </code>
            {dimsLabel !== undefined && <span className={css.popoverDims}>{dimsLabel}</span>}
            <button
              type="button"
              className={css.popoverClose}
              aria-label={t("picker.cancel")}
              title={t("picker.cancel")}
              onClick={() => {
                picker.clearSelection();
              }}
            >
              <UiIcon icon={Cancel01Icon} size={14} strokeWidth={1.7} aria-hidden="true" />
            </button>
          </div>
          {excerpt !== undefined && <p className={css.excerpt}>{excerpt}</p>}
          <textarea
            ref={noteRef}
            className={css.noteField}
            rows={2}
            value={note}
            placeholder={t("picker.notePlaceholder")}
            aria-label={t("picker.notePlaceholder")}
            onChange={(event) => {
              if (composerError) setComposerError(false);
              setNote(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              if (
                compositionRef.current?.guards(event.nativeEvent) === true ||
                event.nativeEvent.isComposing
              ) {
                return;
              }
              event.preventDefault();
              handleAdd();
            }}
          />
          {composerError && (
            <p className={css.errorText} role="alert">
              {t("picker.error.composerUnavailable")}
            </p>
          )}
          <div className={css.popoverActions}>
            <button
              type="button"
              className={css.cancelButton}
              onClick={() => {
                picker.clearSelection();
              }}
            >
              {t("picker.cancel")}
            </button>
            <button type="button" className={css.addButton} onClick={handleAdd}>
              {t("picker.addToDraft")}
            </button>
          </div>
        </div>
      )}

      {state.selected === null && (
        <div className={css.statusBar} role="status" data-element-picker-status="true">
          <span className={css.statusLeadIcon} aria-hidden="true">
            <UiIcon
              icon={state.pickedCount > 0 ? CheckmarkCircle02Icon : SquareDashedMousePointerIcon}
              size={14}
              strokeWidth={1.7}
            />
          </span>
          <span
            className={[css.statusText, state.pickedCount > 0 ? css.statusCount : ""].join(" ")}
          >
            {state.pickedCount > 0
              ? t("picker.addedCount", { count: String(state.pickedCount) })
              : t("picker.hint")}
          </span>
          {state.pickedCount > 0 ? (
            <button type="button" className={css.statusDone} onClick={handleFinish}>
              {t("picker.done")}
            </button>
          ) : (
            <kbd className={css.statusKbd}>Esc</kbd>
          )}
          <button
            type="button"
            className={css.statusClose}
            aria-label={t("picker.stop")}
            title={t("picker.stop")}
            onClick={() => {
              picker.setActive(false);
            }}
          >
            <UiIcon icon={Cancel01Icon} size={13} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
