/*
 * Soft vertical sliding hover/focus highlight adapted from AffectUI Dropdown Menu (Clean):
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/dropdown-menu-clean.tsx
 *
 * Renders a single gliding highlight pill behind interactive list rows without
 * React re-renders on pointer movement, pausing cleanly when disabled (e.g. during drag).
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type ComponentPropsWithoutRef,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import css from "./SlidingListHighlight.module.css";

const HOVER_GRACE_HIDE_MS = 90;

export interface SlidingListHighlightProps extends ComponentPropsWithoutRef<"div"> {
  /** CSS selector matching each highlightable row inside the container. */
  itemSelector?: string | undefined;
  /** Pause and hide the sliding highlight (e.g. while dragging to reorder). */
  disabled?: boolean | undefined;
  /** Hide and clear the active highlight without the disabled fallback styling. */
  inactive?: boolean | undefined;
  /** Optional class on the gliding highlight pill itself. */
  indicatorClassName?: string | undefined;
  children: ReactNode;
}

function isDisabledRow(el: HTMLElement): boolean {
  return (
    el.getAttribute("aria-disabled") === "true" ||
    el.hasAttribute("disabled") ||
    el.matches(":disabled")
  );
}

export const SlidingListHighlight = forwardRef<HTMLDivElement, SlidingListHighlightProps>(
  function SlidingListHighlight(
    {
      itemSelector = "[data-slide-item]",
      disabled = false,
      inactive = false,
      indicatorClassName,
      className,
      children,
      onPointerOver,
      onPointerMove,
      onPointerLeave,
      onFocusCapture,
      onBlurCapture,
      ...rest
    },
    forwardedRef,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const setContainerRef = useCallback(
      (node: HTMLDivElement | null) => {
        containerRef.current = node;
        if (typeof forwardedRef === "function") forwardedRef(node);
        else if (forwardedRef !== null) forwardedRef.current = node;
      },
      [forwardedRef],
    );
    const indicatorRef = useRef<HTMLSpanElement>(null);
    const visibleRef = useRef(false);
    const activeRowRef = useRef<HTMLElement | null>(null);
    const lastGeomRef = useRef<{ top: number; height: number } | null>(null);
    const graceHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const cancelGraceHide = useCallback(() => {
      if (graceHideTimerRef.current !== null) {
        clearTimeout(graceHideTimerRef.current);
        graceHideTimerRef.current = null;
      }
    }, []);

    const hide = useCallback(() => {
      cancelGraceHide();
      visibleRef.current = false;
      activeRowRef.current = null;
      lastGeomRef.current = null;
      containerRef.current?.removeAttribute("data-highlight-active");
      const indicator = indicatorRef.current;
      if (indicator) indicator.style.opacity = "0";
    }, [cancelGraceHide]);

    const scheduleGraceHide = useCallback(() => {
      if (graceHideTimerRef.current !== null) return;
      graceHideTimerRef.current = setTimeout(() => {
        graceHideTimerRef.current = null;
        if (visibleRef.current) hide();
      }, HOVER_GRACE_HIDE_MS);
    }, [hide]);

    const moveTo = useCallback(
      (row: HTMLElement) => {
        cancelGraceHide();
        const container = containerRef.current;
        const indicator = indicatorRef.current;
        if (!container || !indicator) return;
        const cRect = container.getBoundingClientRect();
        const rRect = row.getBoundingClientRect();
        if (rRect.height <= 0) return;

        const top = rRect.top - cRect.top - container.clientTop + container.scrollTop;
        const height = rRect.height;
        const prev = lastGeomRef.current;
        if (
          visibleRef.current &&
          activeRowRef.current === row &&
          prev !== null &&
          Math.abs(prev.top - top) < 0.5 &&
          Math.abs(prev.height - height) < 0.5
        ) {
          return;
        }
        const danger = row.hasAttribute("data-danger");
        if (danger !== indicator.hasAttribute("data-danger")) {
          if (danger) indicator.setAttribute("data-danger", "");
          else indicator.removeAttribute("data-danger");
        }

        if (!visibleRef.current) {
          indicator.style.transition = "none";
          indicator.style.transform = `translate3d(0, ${top}px, 0)`;
          indicator.style.height = `${height}px`;
          void indicator.offsetWidth;
          indicator.style.transition = "";
          indicator.style.opacity = "1";
          container.setAttribute("data-highlight-active", "");
          visibleRef.current = true;
        } else {
          if (prev === null || Math.abs(prev.top - top) >= 0.5) {
            indicator.style.transform = `translate3d(0, ${top}px, 0)`;
          }
          if (prev === null || Math.abs(prev.height - height) >= 0.5) {
            indicator.style.height = `${height}px`;
          }
          if (indicator.style.opacity !== "1") {
            indicator.style.opacity = "1";
          }
        }
        activeRowRef.current = row;
        lastGeomRef.current = { top, height };
      },
      [cancelGraceHide],
    );

    useLayoutEffect(() => {
      if (disabled || inactive) hide();
    }, [disabled, inactive, hide]);

    useEffect(() => cancelGraceHide, [cancelGraceHide]);

    const resolveRow = (target: EventTarget | null): HTMLElement | null => {
      const container = containerRef.current;
      if (!container || !(target instanceof Element)) return null;
      const row = target.closest<HTMLElement>(itemSelector);
      if (!row || !container.contains(row) || isDisabledRow(row)) return null;
      return row;
    };

    const handlePointer = (event: ReactPointerEvent<HTMLDivElement>) => {
      if (disabled || inactive || event.pointerType === "touch") return;
      const row = resolveRow(event.target);
      if (row) {
        cancelGraceHide();
        if (visibleRef.current && activeRowRef.current === row) return;
        moveTo(row);
      } else if (visibleRef.current) {
        scheduleGraceHide();
      }
    };

    const handlePointerOver = (event: ReactPointerEvent<HTMLDivElement>) => {
      handlePointer(event);
      onPointerOver?.(event);
    };

    const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
      handlePointer(event);
      onPointerMove?.(event);
    };

    const handlePointerLeave = (event: ReactPointerEvent<HTMLDivElement>) => {
      hide();
      onPointerLeave?.(event);
    };

    const handleFocusCapture = (event: ReactFocusEvent<HTMLDivElement>) => {
      if (!disabled && !inactive) {
        const target = event.target instanceof HTMLElement ? event.target : null;
        const keyboardFocus = target?.matches(":focus-visible") ?? false;
        if (keyboardFocus) {
          const row = resolveRow(target);
          if (row) moveTo(row);
        }
      }
      onFocusCapture?.(event);
    };

    const handleBlurCapture = (event: ReactFocusEvent<HTMLDivElement>) => {
      const next = event.relatedTarget as Node | null;
      if (!next || !containerRef.current?.contains(next)) hide();
      onBlurCapture?.(event);
    };

    return (
      <div
        ref={setContainerRef}
        className={clsx(css.container, className)}
        data-highlight-disabled={disabled || undefined}
        data-highlight-inactive={inactive || undefined}
        onPointerOver={handlePointerOver}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onFocusCapture={handleFocusCapture}
        onBlurCapture={handleBlurCapture}
        {...rest}
      >
        <span
          ref={indicatorRef}
          className={clsx(css.indicator, indicatorClassName)}
          aria-hidden="true"
        />
        {children}
      </div>
    );
  },
);
