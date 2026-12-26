/**
 * Proxy dropdown overlay for clicked native `<select>` elements in the streamed sidebar browser.
 *
 * Visual geometry, gliding hover/keyboard highlight, and type-ahead interaction adapted from
 * AffectUI Select & Dropdown Menu (Clean):
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/select-clean.tsx
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/dropdown-menu-clean.tsx
 */
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  SidebarBrowserSelectOption,
  SidebarBrowserSelectPopup,
  SidebarBrowserSelectRect,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { IconCheckOutlineRegular, MenuSurface } from "@deepseek-ai/dsh-client-ui-primitives";
import type { BrowserStreamMetrics } from "../browser/BrowserFrame.ts";
import type {} from "../locales.ts";
import css from "./BrowserSelectOverlay.module.css";

const EDGE_MARGIN_PX = 8;
const ANCHOR_GAP_PX = 4;
const MIN_MENU_WIDTH_PX = 144;
const MAX_MENU_WIDTH_PX = 360;
const MAX_MENU_HEIGHT_PX = 300;
const MIN_MENU_HEIGHT_PX = 88;
const PREFER_BELOW_MIN_SPACE_PX = 160;
const TYPEAHEAD_RESET_MS = 700;

export interface SelectOverlayPlacement {
  readonly side: "bottom" | "top";
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
}

export interface ComputeSelectOverlayPlacementInput {
  readonly rect: SidebarBrowserSelectRect;
  readonly streamMetrics?: BrowserStreamMetrics;
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly measuredWidth?: number;
}

/**
 * Map a streamed page `<select>` rect into `.content` coordinates, flipping above the anchor
 * near the bottom edge and clamping horizontally so narrow viewports never overflow.
 */
export function computeSelectOverlayPlacement({
  rect,
  streamMetrics,
  containerWidth,
  containerHeight,
  measuredWidth,
}: ComputeSelectOverlayPlacementInput): SelectOverlayPlacement {
  const safeContainerW = Math.max(1, containerWidth);
  const safeContainerH = Math.max(1, containerHeight);
  const scaleX =
    streamMetrics !== undefined && streamMetrics.sourceWidth > 0
      ? streamMetrics.displayWidth / streamMetrics.sourceWidth
      : 1;
  const scaleY =
    streamMetrics !== undefined && streamMetrics.sourceHeight > 0
      ? streamMetrics.displayHeight / streamMetrics.sourceHeight
      : 1;
  const offsetX = streamMetrics?.offsetX ?? 0;
  const offsetY = streamMetrics?.offsetY ?? 0;

  const anchorLeft = offsetX + rect.x * scaleX;
  const anchorTop = offsetY + rect.y * scaleY;
  const anchorWidth = Math.max(0, rect.width * scaleX);
  const anchorHeight = Math.max(0, rect.height * scaleY);

  const availableWidth = Math.max(1, safeContainerW - EDGE_MARGIN_PX * 2);
  const minWidth = Math.min(availableWidth, Math.max(Math.round(anchorWidth), MIN_MENU_WIDTH_PX));
  const maxWidth = Math.min(availableWidth, Math.max(minWidth, MAX_MENU_WIDTH_PX));
  const effectiveWidth = Math.min(maxWidth, Math.max(minWidth, measuredWidth ?? minWidth));
  const maxLeft = Math.max(EDGE_MARGIN_PX, safeContainerW - EDGE_MARGIN_PX - effectiveWidth);
  const left = Math.round(Math.min(maxLeft, Math.max(EDGE_MARGIN_PX, anchorLeft)));

  const spaceBelow = Math.max(
    0,
    safeContainerH - (anchorTop + anchorHeight + ANCHOR_GAP_PX) - EDGE_MARGIN_PX,
  );
  const spaceAbove = Math.max(0, anchorTop - ANCHOR_GAP_PX - EDGE_MARGIN_PX);
  const side: "bottom" | "top" =
    spaceBelow >= PREFER_BELOW_MIN_SPACE_PX || spaceBelow >= spaceAbove ? "bottom" : "top";
  const availableHeight = Math.max(
    1,
    Math.min(MAX_MENU_HEIGHT_PX, safeContainerH - EDGE_MARGIN_PX * 2),
  );
  const sideSpace = side === "bottom" ? spaceBelow : spaceAbove;
  const maxHeight = Math.round(
    Math.min(availableHeight, Math.max(Math.min(MIN_MENU_HEIGHT_PX, availableHeight), sideSpace)),
  );

  if (side === "bottom") {
    const rawTop = anchorTop + anchorHeight + ANCHOR_GAP_PX;
    const maxTop = Math.max(EDGE_MARGIN_PX, safeContainerH - EDGE_MARGIN_PX - maxHeight);
    return {
      side,
      left,
      top: Math.round(Math.min(maxTop, Math.max(EDGE_MARGIN_PX, rawTop))),
      minWidth: Math.round(minWidth),
      maxWidth: Math.round(maxWidth),
      maxHeight,
    };
  }

  const rawBottom = safeContainerH - anchorTop + ANCHOR_GAP_PX;
  const maxBottom = Math.max(EDGE_MARGIN_PX, safeContainerH - EDGE_MARGIN_PX - maxHeight);
  return {
    side,
    left,
    bottom: Math.round(Math.min(maxBottom, Math.max(EDGE_MARGIN_PX, rawBottom))),
    minWidth: Math.round(minWidth),
    maxWidth: Math.round(maxWidth),
    maxHeight,
  };
}

function findInitialActivePosition(
  options: readonly SidebarBrowserSelectOption[],
  selectedIndex: number,
): number {
  const selectedPos = options.findIndex(
    (option) => option.index === selectedIndex && !option.disabled,
  );
  if (selectedPos >= 0) return selectedPos;
  return options.findIndex((option) => !option.disabled);
}

function findNextEnabledPosition(
  options: readonly SidebarBrowserSelectOption[],
  currentPos: number,
  direction: 1 | -1,
): number {
  if (currentPos < 0) {
    return direction === 1
      ? options.findIndex((option) => !option.disabled)
      : findLastEnabledPosition(options);
  }
  let cursor = currentPos + direction;
  while (cursor >= 0 && cursor < options.length) {
    if (!options[cursor]?.disabled) return cursor;
    cursor += direction;
  }
  return currentPos;
}

function findLastEnabledPosition(options: readonly SidebarBrowserSelectOption[]): number {
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i]?.disabled) return i;
  }
  return -1;
}

export interface BrowserSelectOverlayProps {
  readonly popup: SidebarBrowserSelectPopup;
  readonly streamMetrics?: BrowserStreamMetrics;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly onSelect: (popupId: number, optionIndex: number) => void;
  readonly onDismiss: (popupId: number) => void;
  readonly t: TranslateNS<"sidebarBrowser">;
}

/** Positioned native `<select>` menu layered above the streamed browser canvas. */
export function BrowserSelectOverlay({
  popup,
  streamMetrics,
  containerRef,
  onSelect,
  onDismiss,
  t,
}: BrowserSelectOverlayProps): ReactNode {
  const listId = useId();
  const backdropRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLSpanElement>(null);
  const glowVisibleRef = useRef(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typedRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const suppressRestoreRef = useRef(false);
  const restoreOnUnmountRef = useRef(false);

  const [activePos, setActivePos] = useState(() =>
    findInitialActivePosition(popup.options, popup.selectedIndex),
  );
  const [containerSize, setContainerSize] = useState(() => ({
    width: containerRef.current?.clientWidth || streamMetrics?.displayWidth || 390,
    height: containerRef.current?.clientHeight || streamMetrics?.displayHeight || 600,
  }));
  const [measuredWidth, setMeasuredWidth] = useState<number | undefined>(undefined);

  useEffect(() => {
    glowVisibleRef.current = false;
    suppressRestoreRef.current = false;
    typedRef.current = { text: "", at: 0 };
    setActivePos(findInitialActivePosition(popup.options, popup.selectedIndex));
    setMeasuredWidth(undefined);
  }, [popup.id, popup.options, popup.selectedIndex]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const measure = (): void => {
      setContainerSize((prev) =>
        prev.width === container.clientWidth && prev.height === container.clientHeight
          ? prev
          : { width: container.clientWidth, height: container.clientHeight },
      );
      const width = menuRef.current?.offsetWidth;
      if (width !== undefined && width > 0) {
        setMeasuredWidth((prev) => (prev === width ? prev : width));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (menuRef.current !== null) observer.observe(menuRef.current);
    return () => {
      observer.disconnect();
    };
  }, [containerRef, popup.id]);

  // Preserve focus inside the browser container so closing the menu via select, Escape, or
  // backdrop restores remote keyboard control without stealing focus from external UI or closed tabs.
  useLayoutEffect(() => {
    const active = document.activeElement;
    const container = containerRef.current;
    if (
      active instanceof HTMLElement &&
      container?.contains(active) &&
      !menuRef.current?.contains(active) &&
      !backdropRef.current?.contains(active)
    ) {
      previousFocusRef.current = active;
    }
    return () => {
      const current = document.activeElement;
      restoreOnUnmountRef.current =
        !suppressRestoreRef.current &&
        (current === null ||
          current === document.body ||
          current === document.documentElement ||
          Boolean(menuRef.current?.contains(current)) ||
          Boolean(backdropRef.current?.contains(current)));
    };
  }, [containerRef]);

  useEffect(() => {
    return () => {
      const target = previousFocusRef.current;
      const container = containerRef.current;
      if (
        !restoreOnUnmountRef.current ||
        suppressRestoreRef.current ||
        target === null ||
        !target.isConnected ||
        !container?.isConnected ||
        !container.contains(target)
      ) {
        return;
      }
      const current = document.activeElement;
      if (current === null || current === document.body || current === document.documentElement) {
        target.focus({ preventScroll: true });
      }
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    menuRef.current?.focus({ preventScroll: true });
    const targetPos = findInitialActivePosition(popup.options, popup.selectedIndex);
    const targetButton = targetPos >= 0 ? optionRefs.current[targetPos] : undefined;
    if (targetButton !== null && targetButton !== undefined && "scrollIntoView" in targetButton) {
      targetButton.scrollIntoView({ block: "nearest" });
    }
  }, [popup.id, popup.options, popup.selectedIndex]);

  // Synchronize the single gliding highlight pill with the active option row without re-rendering rows.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const glow = glowRef.current;
    if (viewport === null || glow === null) return;
    const row = activePos >= 0 ? optionRefs.current[activePos] : null;
    if (row === null || row === undefined || popup.options[activePos]?.disabled) {
      glowVisibleRef.current = false;
      glow.style.opacity = "0";
      return;
    }
    const vRect = viewport.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    if (rRect.height <= 0) {
      glowVisibleRef.current = false;
      glow.style.opacity = "0";
      return;
    }
    const top = rRect.top - vRect.top - viewport.clientTop + viewport.scrollTop;
    const height = rRect.height;
    if (!glowVisibleRef.current) {
      glow.style.transition = "none";
      glow.style.transform = `translate3d(0, ${String(top)}px, 0)`;
      glow.style.height = `${String(height)}px`;
      void glow.offsetWidth;
      glow.style.transition = "";
      glow.style.opacity = "1";
      glowVisibleRef.current = true;
      return;
    }
    glow.style.transform = `translate3d(0, ${String(top)}px, 0)`;
    glow.style.height = `${String(height)}px`;
    glow.style.opacity = "1";
  }, [
    activePos,
    popup.id,
    popup.options,
    containerSize.width,
    containerSize.height,
    measuredWidth,
  ]);

  useEffect(() => {
    const onWindowPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (menuRef.current?.contains(target) || backdropRef.current?.contains(target)) return;
      suppressRestoreRef.current = true;
      onDismiss(popup.id);
    };
    window.addEventListener("pointerdown", onWindowPointerDown, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onWindowPointerDown, { capture: true });
    };
  }, [onDismiss, popup.id]);

  const placement = computeSelectOverlayPlacement({
    rect: popup.rect,
    streamMetrics,
    containerWidth: containerSize.width,
    containerHeight: containerSize.height,
    measuredWidth,
  });

  const menuStyle: CSSProperties = {
    left: `${String(placement.left)}px`,
    ...(placement.top === undefined ? {} : { top: `${String(placement.top)}px` }),
    ...(placement.bottom === undefined ? {} : { bottom: `${String(placement.bottom)}px` }),
    minWidth: `${String(placement.minWidth)}px`,
    maxWidth: `${String(placement.maxWidth)}px`,
    maxHeight: `${String(placement.maxHeight)}px`,
  };

  const scrollPosIntoView = (pos: number): void => {
    const button = optionRefs.current[pos];
    if (button !== null && button !== undefined && "scrollIntoView" in button) {
      button.scrollIntoView({ block: "nearest" });
    }
  };

  const jumpByTypeahead = (key: string): void => {
    const now = Date.now();
    const nextText =
      now - typedRef.current.at > TYPEAHEAD_RESET_MS ? key : typedRef.current.text + key;
    typedRef.current = { text: nextText, at: now };
    const query = nextText.toLowerCase();
    const count = popup.options.length;
    if (count === 0) return;
    const start = query.length === 1 ? activePos + 1 : Math.max(activePos, 0);
    for (let step = 0; step < count; step += 1) {
      const idx = (start + step) % count;
      const candidate = popup.options[idx];
      if (
        candidate !== undefined &&
        !candidate.disabled &&
        candidate.label.toLowerCase().startsWith(query)
      ) {
        setActivePos(idx);
        scrollPosIntoView(idx);
        return;
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        suppressRestoreRef.current = false;
        onDismiss(popup.id);
        return;
      case "Tab":
        suppressRestoreRef.current = true;
        onDismiss(popup.id);
        return;
      case "ArrowDown": {
        event.preventDefault();
        event.stopPropagation();
        const next = findNextEnabledPosition(popup.options, activePos, 1);
        setActivePos(next);
        scrollPosIntoView(next);
        return;
      }
      case "ArrowUp": {
        event.preventDefault();
        event.stopPropagation();
        const next = findNextEnabledPosition(popup.options, activePos, -1);
        setActivePos(next);
        scrollPosIntoView(next);
        return;
      }
      case "Home":
      case "PageUp": {
        event.preventDefault();
        event.stopPropagation();
        const next = popup.options.findIndex((option) => !option.disabled);
        if (next >= 0) {
          setActivePos(next);
          scrollPosIntoView(next);
        }
        return;
      }
      case "End":
      case "PageDown": {
        event.preventDefault();
        event.stopPropagation();
        const next = findLastEnabledPosition(popup.options);
        if (next >= 0) {
          setActivePos(next);
          scrollPosIntoView(next);
        }
        return;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === " " && Date.now() - typedRef.current.at < TYPEAHEAD_RESET_MS) {
          jumpByTypeahead(" ");
          return;
        }
        const option = popup.options[activePos];
        if (option !== undefined && !option.disabled) {
          onSelect(popup.id, option.index);
        }
        return;
      }
      default: {
        if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          jumpByTypeahead(event.key);
        }
      }
    }
  };

  const activeOptionId =
    activePos >= 0 && popup.options[activePos] !== undefined
      ? `${listId}-opt-${String(popup.options[activePos].index)}`
      : undefined;

  let previousGroup: string | undefined;

  return (
    <>
      <div
        ref={backdropRef}
        className={css.backdrop}
        data-sidebar-browser-select-backdrop="true"
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onDismiss(popup.id);
        }}
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      />
      <MenuSurface
        ref={menuRef}
        id={listId}
        material="translucent"
        animateSide={placement.side}
        animateAlign="start"
        className={css.menu}
        style={menuStyle}
        role="listbox"
        tabIndex={-1}
        aria-label={t("select.options")}
        aria-activedescendant={activeOptionId}
        data-sidebar-browser-select-menu="true"
        onKeyDown={handleKeyDown}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") setActivePos(-1);
        }}
      >
        <div ref={viewportRef} className={css.viewport}>
          <span ref={glowRef} className={css.glow} aria-hidden="true" />
          {popup.options.map((option, pos) => {
            const groupChanged = pos > 0 && option.group !== previousGroup;
            const showGroupHeader = option.group !== undefined && option.group !== previousGroup;
            previousGroup = option.group;
            const selected = option.index === popup.selectedIndex;
            const active = pos === activePos && !option.disabled;
            return (
              <Fragment key={`${String(popup.id)}-${String(option.index)}`}>
                {groupChanged && <div className={css.separator} role="separator" />}
                {showGroupHeader && (
                  <div className={css.groupLabel} role="presentation">
                    {option.group || "\u00A0"}
                  </div>
                )}
                <button
                  ref={(node) => {
                    optionRefs.current[pos] = node;
                  }}
                  id={`${listId}-opt-${String(option.index)}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={option.disabled}
                  data-active={active ? "true" : undefined}
                  className={[
                    css.option,
                    option.group !== undefined ? css.optionIndented : "",
                    selected ? css.optionSelected : "",
                  ].join(" ")}
                  onPointerMove={(event) => {
                    if (event.pointerType === "touch" || option.disabled || pos === activePos) {
                      return;
                    }
                    setActivePos(pos);
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!option.disabled) onSelect(popup.id, option.index);
                  }}
                >
                  <span className={css.label}>{option.label || "\u00A0"}</span>
                  <span className={css.checkSlot} aria-hidden="true">
                    {selected && (
                      <span className={css.checkIcon}>
                        <IconCheckOutlineRegular size={14} />
                      </span>
                    )}
                  </span>
                </button>
              </Fragment>
            );
          })}
        </div>
      </MenuSurface>
    </>
  );
}
