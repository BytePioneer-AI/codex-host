/*
 * Adapted from AffectUI Segmented Control (Clean)
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/segmented-control-clean.tsx
 *
 * Variable-width segmented control / tabs with a sliding pill or underline
 * indicator whose leading edge runs slightly ahead, press/drag-to-select
 * interaction, keyboard navigation, and overflow edge fade masks.
 */

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { createLayoutTask, layoutMotionFor } from "./layout-motion-gate.ts";
import { triggerMobileHapticSelection } from "./mobile-haptics.ts";
import css from "./SlidingTabs.module.css";

export type SlidingTabsSize = "sm" | "md" | "lg";

export type SlidingTabsVariant = "buttons" | "tray" | "underline" | "ghost";

export interface SlidingTabOption<T extends string = string> {
  value: T;
  label?: ReactNode;
  icon?: ReactNode;
  /** Small numeric or text counter shown after the label. */
  count?: number | string | undefined;
  /** Small tinted tag shown after the label. */
  badge?: ReactNode;
  disabled?: boolean | undefined;
  /** Tooltip text for the option button. */
  title?: string | undefined;
  /** Accessible name when the option renders only an icon. */
  ariaLabel?: string | undefined;
  /** With kind="tabs": id of the tabpanel controlled by this tab. */
  controls?: string | undefined;
}

export interface SlidingTabsProps<T extends string = string> {
  options: readonly SlidingTabOption<T>[];
  /** Controlled selected value. */
  value?: T | undefined;
  /** Initial value when uncontrolled; defaults to the first enabled option. */
  defaultValue?: T | undefined;
  onChange?: ((value: T) => void) | undefined;
  size?: SlidingTabsSize | undefined;
  /**
   * "buttons": quiet hairline chips with a sliding fill;
   * "tray": subtle track with a raised sliding pill;
   * "underline": text tabs with a sliding baseline indicator;
   * "ghost": frameless quiet pills suited for dense sidebars and toolbars.
   */
  variant?: SlidingTabsVariant | undefined;
  /** Fill the container with equal-width segments sized to the widest option. */
  fullWidth?: boolean | undefined;
  /** "radio" (radiogroup, default) or "tabs" (tablist). */
  kind?: "radio" | "tabs" | undefined;
  /** Optional per-option max-width (px number or CSS length) with ellipsis truncation. */
  itemMaxWidth?: number | string | undefined;
  disabled?: boolean | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  className?: string | undefined;
}

/** Format finite numeric counts (e.g. 1284 -> "1,284"); drop NaN and Infinity. */
function formatCount(count: number | string | undefined): string | null {
  if (typeof count === "number") {
    return Number.isFinite(count) ? count.toLocaleString("en-US") : null;
  }
  return count ?? null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function SlidingTabs<T extends string = string>({
  options: rawOptions,
  value,
  defaultValue,
  onChange,
  size: sizeProp = "md",
  variant: variantProp = "buttons",
  fullWidth = false,
  kind = "radio",
  itemMaxWidth,
  disabled = false,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  className,
}: SlidingTabsProps<T>) {
  // Drop empty entries and duplicate values so each value maps to one option.
  const options = useMemo(() => {
    const seen = new Set<string>();
    return (Array.isArray(rawOptions) ? rawOptions : []).filter(
      (option): option is SlidingTabOption<T> => {
        if (!option || option.value == null || seen.has(String(option.value))) return false;
        seen.add(String(option.value));
        return true;
      },
    );
  }, [rawOptions]);

  const size: SlidingTabsSize = sizeProp === "sm" || sizeProp === "lg" ? sizeProp : "md";
  const variant: SlidingTabsVariant =
    variantProp === "tray" || variantProp === "underline" || variantProp === "ghost"
      ? variantProp
      : "buttons";

  const [inner, setInner] = useState<T | undefined>(
    () => defaultValue ?? options.find((option) => !option.disabled)?.value,
  );
  const current = value !== undefined ? value : inner;

  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const motion = useRef<ReturnType<typeof layoutMotionFor> | null>(null);
  const pill = useRef<HTMLSpanElement>(null);

  // Track latest value synchronously so fast pointer drags can step through multiple options per frame.
  const latest = useRef(current);
  latest.current = current;
  const gliding = useRef(false);
  const glideTimer = useRef(0);
  const placed = useRef<T | undefined>(undefined);
  const press = useRef<{
    id: number;
    touch: boolean;
    drag: boolean;
    x: number;
    moved: boolean;
  } | null>(null);

  const buttons = (): HTMLElement[] =>
    Array.from(track.current?.querySelectorAll<HTMLElement>(":scope > [data-st-opt]") ?? []);

  const activeIndex = options.findIndex((option) => option.value === current);
  const tabbable = activeIndex >= 0 ? activeIndex : options.findIndex((option) => !option.disabled);

  const select = (nextValue: T): void => {
    const option = options.find((entry) => entry.value === nextValue);
    if (!option || option.disabled || disabled || nextValue === latest.current) return;
    latest.current = nextValue;
    triggerMobileHapticSelection();
    if (value === undefined) setInner(nextValue);
    onChange?.(nextValue);
  };

  /**
   * Measure unconstrained natural widths with sub-pixel precision so label or
   * count updates morph smoothly without ever clamping content or triggering
   * false ellipsis on sub-pixel rounding; per-item CSS max-width is preserved.
   */
  const measure = (): void => {
    const els = buttons();
    const t = track.current;
    if (!els.length || !t) return;

    const isReady = root.current?.hasAttribute("data-ready") ?? false;
    const prevWidths = els.map((btn) => btn.style.width);
    const prevTransitions = els.map((btn) => btn.style.transition);

    // Measure natural shrink-to-fit width without transition (works in both flex and grid tracks,
    // while still bounded by CSS max-width when itemMaxWidth is set).
    els.forEach((btn) => {
      btn.style.transition = "none";
      btn.style.width = "max-content";
    });

    const widths = els.map((btn) => {
      const cs = getComputedStyle(btn);
      const maxWidth = parseFloat(cs.maxWidth);
      // Use unscaled layout width (`offsetWidth`) rather than `getBoundingClientRect().width`
      // so tabs mounted inside a CSS-scaled enter animation (e.g. Modal `scale(0.965)`) never
      // freeze at a shrunk inline width and trigger false ellipsis once the scale reaches 1.
      let desired = 0;
      if (btn.offsetWidth > 0) {
        desired = btn.offsetWidth + 1;
      } else {
        const rectWidth = btn.getBoundingClientRect().width;
        if (rectWidth > 0) desired = Math.ceil(rectWidth + 0.5);
      }
      if (desired <= 0) return 0;
      return Number.isFinite(maxWidth) && maxWidth > 0 ? Math.min(desired, maxWidth) : desired;
    });

    if (fullWidth) {
      const maxMeasured = Math.max(...widths);
      if (maxMeasured > 0) t.style.setProperty("--dsh-st-min", `${maxMeasured}px`);
      els.forEach((btn, index) => {
        btn.style.width = "";
        btn.style.transition = prevTransitions[index] ?? "";
      });
      return;
    }

    const nextWidths = widths.map((w, index) => (w > 0 ? `${w}px` : (prevWidths[index] ?? "")));
    const changed =
      isReady &&
      nextWidths.some((next, index) => prevWidths[index] !== "" && next !== prevWidths[index]);

    if (changed) {
      // Restore previous widths before re-enabling transitions so changed items glide cleanly.
      els.forEach((btn, index) => {
        btn.style.width = prevWidths[index] ?? "";
      });
      void t.offsetWidth;
    }

    els.forEach((btn, index) => {
      btn.style.transition = prevTransitions[index] ?? "";
      btn.style.width = nextWidths[index] ?? "";
    });
  };

  /** Position the sliding pill (or underline) on the active option. */
  const place = (animate: boolean): void => {
    const t = track.current;
    const p = pill.current;
    if (!t || !p) return;
    const btn = t.querySelector<HTMLElement>(":scope > [data-st-opt][data-active]");
    if (!btn || !btn.offsetWidth) {
      p.style.opacity = "0";
      return;
    }
    let x = btn.offsetLeft;
    let w = btn.offsetWidth;
    if (variant === "underline") {
      const content = btn.firstElementChild as HTMLElement | null;
      if (content) {
        x += content.offsetLeft;
        w = content.offsetWidth;
      }
    }
    const moving = motion.current?.active;
    const instant = !moving && (!p.dataset.ready || (!animate && !gliding.current));
    const prev = parseFloat(p.style.left) || 0;
    if (!moving && !instant && x !== prev) p.dataset.dir = x > prev ? "right" : "left";
    if (instant) p.style.transition = "none";
    if (p.style.opacity !== "1") p.style.opacity = "1";
    const nextLeft = `${x}px`;
    const nextRight = `${t.clientWidth - x - w}px`;
    if (p.style.left !== nextLeft) p.style.left = nextLeft;
    if (p.style.right !== nextRight) p.style.right = nextRight;
    if (instant) {
      p.dataset.ready = "1";
      void p.offsetWidth;
      p.style.transition = "";
    } else if (moving && !p.dataset.ready) {
      p.dataset.ready = "1";
    }
  };

  /** Show soft fade masks only on sides that still have scrollable overflow. */
  const fades = (): void => {
    const s = scroller.current;
    if (!s) return;
    const max = s.scrollWidth - s.clientWidth;
    root.current?.toggleAttribute("data-overflow", max > 1);
    s.style.setProperty("--dsh-st-fade-l", s.scrollLeft > 1 ? "24px" : "0px");
    s.style.setProperty("--dsh-st-fade-r", s.scrollLeft < max - 1 ? "24px" : "0px");
  };

  /** Center the active option inside the horizontal scroller when overflowing. */
  const reveal = (smooth: boolean): void => {
    const s = scroller.current;
    const t = track.current;
    const btn = t?.querySelector<HTMLElement>(":scope > [data-st-opt][data-active]");
    if (!s || !t || !btn || s.scrollWidth <= s.clientWidth + 1) return;
    const left = t.offsetLeft + btn.offsetLeft - (s.clientWidth - btn.offsetWidth) / 2;
    s.scrollTo?.({
      left: Math.max(0, left),
      behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto",
    });
  };

  // Measure on mount, resize, font load, or structural changes. Width transitions activate only after the initial measure.
  useLayoutEffect(() => {
    const t = track.current;
    const s = scroller.current;
    if (!t || !s) return;
    let cancelled = false;
    motion.current = layoutMotionFor(t);
    let pendingFullMeasure = false;
    const syncFull = (): void => {
      if (cancelled) return;
      measure();
      place(false);
      fades();
    };
    const syncLayout = (): void => {
      if (cancelled) return;
      place(false);
      if (!motion.current?.active) fades();
    };
    syncFull();
    const ready = requestAnimationFrame(() => {
      if (!cancelled) root.current?.setAttribute("data-ready", "");
    });
    let frame = 0;
    const scheduleSync = (needsMeasure: boolean): void => {
      if (needsMeasure) pendingFullMeasure = true;
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const full = pendingFullMeasure;
        pendingFullMeasure = false;
        if (full) syncFull();
        else syncLayout();
      });
    };
    const layoutTask = createLayoutTask(t, () => {
      if (!cancelled) scheduleSync(true);
    });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver((entries) => {
        if (layoutTask.deferIfMoving()) {
          // `.pill` is positioned via `left` + `right` relative to `.track`, so
          // keep it aligned directly inside ResizeObserver (post-layout, zero
          // forced reflow) while deferring `measure()` and `fades()` until release.
          place(false);
          return;
        }
        const contentResized = entries.some(
          (entry) =>
            entry.target instanceof Element && entry.target.hasAttribute("data-st-content"),
        );
        scheduleSync(contentResized);
      });
      ro.observe(s);
      ro.observe(t);
      t.querySelectorAll("[data-st-opt], [data-st-content]").forEach((el) => ro?.observe(el));
    }
    const fontSet = typeof document !== "undefined" ? document.fonts : undefined;
    if (fontSet?.ready) {
      void fontSet.ready.then(() => {
        if (!cancelled) scheduleSync(true);
      });
    }
    return () => {
      cancelled = true;
      layoutTask.dispose();
      ro?.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(ready);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.length, fullWidth, variant, size, itemMaxWidth]);

  // Re-measure when option labels, counts, badges, or icons change without altering options.length.
  useLayoutEffect(() => {
    if (!root.current?.hasAttribute("data-ready")) return;
    measure();
    place(false);
    fades();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options]);

  // Animate the pill, sync roving focus, and scroll the active option into view on selection changes.
  useLayoutEffect(() => {
    if (placed.current === current) return;
    const first = placed.current === undefined;
    placed.current = current;
    if (!first) {
      gliding.current = true;
      clearTimeout(glideTimer.current);
      glideTimer.current = window.setTimeout(() => {
        gliding.current = false;
      }, 240);
    }
    place(!first);
    reveal(!first);
    const t = track.current;
    if (!first && t && t.contains(document.activeElement)) {
      buttons()[activeIndex]?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  useEffect(() => () => clearTimeout(glideTimer.current), []);

  // Translate vertical mouse wheel scrolling into horizontal scrolling when the bar overflows.
  useEffect(() => {
    const s = scroller.current;
    if (!s) return;
    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.metaKey) return;
      const max = s.scrollWidth - s.clientWidth;
      if (max <= 1) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const scale =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(s.clientWidth, 1) : 1;
      const delta = event.deltaY * scale;
      if (delta === 0) return;
      if ((delta < 0 && s.scrollLeft <= 0) || (delta > 0 && s.scrollLeft >= max - 0.5)) {
        return;
      }
      event.preventDefault();
      s.scrollLeft = Math.max(0, Math.min(max, s.scrollLeft + delta));
      fades();
    };
    s.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      s.removeEventListener("wheel", onWheel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- Keyboard ---------- */

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const enabled = options.filter((option) => !option.disabled);
    if (!enabled.length || disabled) return;
    const prevKeys = kind === "radio" ? ["ArrowLeft", "ArrowUp"] : ["ArrowLeft"];
    const nextKeys = kind === "radio" ? ["ArrowRight", "ArrowDown"] : ["ArrowRight"];
    const at = enabled.findIndex((option) => option.value === latest.current);
    let target: SlidingTabOption<T> | undefined;
    if (prevKeys.includes(event.key)) target = enabled[(at - 1 + enabled.length) % enabled.length];
    else if (nextKeys.includes(event.key)) target = enabled[(at + 1) % enabled.length];
    else if (event.key === "Home") target = enabled[0];
    else if (event.key === "End") target = enabled[enabled.length - 1];
    if (!target) return;
    event.preventDefault();
    select(target.value);
    buttons()[options.indexOf(target)]?.focus();
  };

  /* ---------- Pointer: press feedback and drag-to-select ---------- */

  const optionAt = (clientX: number): SlidingTabOption<T> | undefined => {
    let best = -1;
    let dist = Infinity;
    buttons().forEach((btn, index) => {
      const rect = btn.getBoundingClientRect();
      const d =
        clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
      if (d < dist) {
        dist = d;
        best = index;
      }
    });
    return best >= 0 ? options[best] : undefined;
  };

  const endPress = (): void => {
    press.current = null;
    root.current?.removeAttribute("data-pressed");
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (disabled || event.button !== 0) return;
    const opt = optionAt(event.clientX);
    if (!opt || opt.disabled) return;
    const touch = event.pointerType === "touch";
    // On touch, select on release so horizontal scrolling does not misfire; dragging the active pill still tracks live.
    const drag = !touch || opt.value === latest.current;
    press.current = { id: event.pointerId, touch, drag, x: event.clientX, moved: false };
    if (drag) root.current?.setAttribute("data-pressed", "");
    if (!touch) {
      select(opt.value);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is optional (e.g. synthetic events).
      }
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const p = press.current;
    if (!p || p.id !== event.pointerId) return;
    if (!p.moved && Math.abs(event.clientX - p.x) < (p.touch ? 8 : 3)) return;
    p.moved = true;
    if (!p.drag) return;
    const opt = optionAt(event.clientX);
    if (opt && !opt.disabled) select(opt.value);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const p = press.current;
    if (!p || p.id !== event.pointerId) return;
    if (p.touch && !p.moved) {
      const opt = optionAt(event.clientX);
      if (opt) select(opt.value);
    }
    endPress();
  };

  const isTabs = kind === "tabs";
  const rootStyle: CSSProperties | undefined =
    itemMaxWidth !== undefined
      ? ({
          "--dsh-sliding-tabs-item-max-width":
            typeof itemMaxWidth === "number" ? `${itemMaxWidth}px` : itemMaxWidth,
        } as CSSProperties)
      : undefined;

  return (
    <div
      ref={root}
      className={clsx(css.root, className)}
      style={rootStyle}
      data-size={size}
      data-variant={variant}
      data-full={fullWidth || undefined}
      data-disabled={disabled || undefined}
    >
      <div ref={scroller} className={css.scroller} onScroll={fades}>
        <div
          ref={track}
          className={css.track}
          role={isTabs ? "tablist" : "radiogroup"}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledby}
          aria-disabled={disabled || undefined}
          aria-orientation={isTabs ? "horizontal" : undefined}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={endPress}
          onLostPointerCapture={endPress}
        >
          <span ref={pill} className={css.pill} aria-hidden="true" />
          {options.map((option, index) => {
            const active = index === activeIndex;
            const label = option.label ?? (option.icon ? null : String(option.value));
            const count = formatCount(option.count);
            return (
              <button
                key={String(option.value)}
                type="button"
                className={css.option}
                data-st-opt=""
                role={isTabs ? "tab" : "radio"}
                aria-checked={isTabs ? undefined : active}
                aria-selected={isTabs ? active : undefined}
                aria-controls={isTabs ? option.controls : undefined}
                aria-label={option.ariaLabel}
                title={option.title}
                data-active={active || undefined}
                disabled={option.disabled || disabled}
                tabIndex={index === tabbable ? 0 : -1}
                onClick={() => select(option.value)}
              >
                <span className={css.content} data-st-content="">
                  {option.icon != null && (
                    <span
                      className={css.icon}
                      onErrorCapture={(event) => {
                        (event.target as HTMLElement).style.visibility = "hidden";
                      }}
                    >
                      {option.icon}
                    </span>
                  )}
                  {label != null && (
                    <span className={css.label} data-st-label="" dir="auto">
                      {label}
                    </span>
                  )}
                  {count != null && count !== "" && (
                    <span key={count} className={css.count}>
                      {count}
                    </span>
                  )}
                  {option.badge != null && <span className={css.badge}>{option.badge}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
