/** Anchor-preserving tooltips; an optional body portal escapes clipping containers and stacking contexts that cap the bubble's z-index. */

import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type {
  FocusEventHandler,
  MouseEventHandler,
  PointerEventHandler,
  ReactElement,
  Ref,
  RefObject,
} from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import { ShortcutKeys } from "./ShortcutKeys.tsx";
import { usePhoneSidebar } from "./PhoneSidebarView.tsx";
import { useDismissOnOutsidePointer } from "./useDismissOnOutsidePointer.ts";
import css from "./Tooltip.module.css";
// Tooltips take the wide answer — any key returns to the keyboard. Focus rings read the
// narrower `data-input-modality` attribute the same module publishes.
import { pointerModality } from "./input-modality.ts";

/** Bubble placement relative to the anchor. */
export type TooltipSide = "right" | "bottom" | "top";

/**
 * Suppression channel for enclosing tooltip and hover-card anchors: a visible
 * tooltip within an anchor withdraws the enclosing preview while its bubble is shown.
 */
export const TooltipSuppression = createContext<((suppressed: boolean) => void) | null>(null);

/** Props Tooltip injects into its anchor child; the child's own handlers are chained ahead of the tooltip's. */
interface AnchorProps {
  "aria-describedby"?: string | undefined;
  ref?: Ref<HTMLElement> | undefined;
  onPointerEnter?: PointerEventHandler | undefined;
  onPointerLeave?: PointerEventHandler | undefined;
  onPointerDown?: PointerEventHandler | undefined;
  onClick?: MouseEventHandler | undefined;
  onFocus?: FocusEventHandler | undefined;
  onBlur?: FocusEventHandler | undefined;
}

type TooltipLabel = string | (() => string);

/** True on coarse-pointer or hover-incapable devices where hover tooltips should not open. */
function isCoarseOrNoHover(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: none), (pointer: coarse)").matches
  );
}

/** True when the anchor currently matches `:focus-visible` (fallback true if unsupported). */
function matchesFocusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * Attach a hover/focus tooltip to an anchor element.
 * @param props.label - bubble text, or a resolver evaluated only while visible; an empty string shows only shortcut keys.
 * @param props.shortcutKeys - effective key labels rendered as platform-formatted keycaps after optional text.
 * @param props.side - placement relative to the anchor (default 'right').
 * @param props.align - horizontal anchor-edge alignment for 'bottom'/'top' bubbles: 'end' pins
 * the bubble's right edge to the anchor's (for anchors beside other hover surfaces the centered
 * bubble would overlap); default 'center'. Ignored for side 'right'.
 * @param props.portal - render the bubble under document.body, so an ancestor's clipping or its
 * stacking context (which confines the bubble's z-index to that context) cannot hide it.
 * @param props.delayMs - hover delay in milliseconds (default 0).
 * @param props.focusDelayMs - keyboard focus delay in milliseconds (default 0); blur, click,
 * mouse leave, disabling, and unmount cancel a pending show.
 * @param props.gap - anchor-to-bubble distance in pixels for 'bottom'/'top' bubbles (default 8);
 * ignored for side 'right'.
 * @param props.disabled - suppress the bubble while true; the anchor renders identically so
 * toggling never remounts it (which would cut its CSS transitions).
 * @param props.maxWidth - bubble width cap in pixels, for labels long enough that the default
 * half-viewport cap would render a slab wider than the surface the anchor sits on.
 * @param props.openOnClick - clicking also pins the bubble for reading; another click, Escape,
 * Tab, or an outside pointerdown dismisses it. Defaults to false for ordinary action tooltips.
 * @param props.children - a single anchor element; its own ref (callback or object) is forwarded alongside the tooltip's.
 * @returns the cloned anchor plus a fixed-position bubble, optionally portaled to the body.
 * The bubble stays hidden until ResizeObserver supplies its size for viewport fitting; clicking the
 * anchor dismisses the bubble unless openOnClick is enabled, and focus arriving after a pointer
 * interaction (a closing menu refocusing its trigger) never raises it.
 */
export function Tooltip({
  label,
  shortcutKeys,
  side = "right",
  align = "center",
  delayMs = 0,
  focusDelayMs = 0,
  gap = 8,
  disabled = false,
  portal = false,
  maxWidth,
  openOnClick = false,
  children,
}: {
  label: TooltipLabel;
  shortcutKeys?: readonly string[] | undefined;
  side?: TooltipSide;
  align?: "center" | "end";
  delayMs?: number;
  focusDelayMs?: number;
  gap?: number;
  disabled?: boolean;
  portal?: boolean;
  maxWidth?: number;
  openOnClick?: boolean;
  children: ReactElement<AnchorProps>;
}) {
  const id = useId();
  const phone = usePhoneSidebar() !== null;
  const hasShortcut = !phone && Boolean(shortcutKeys?.length);
  const [pinned, setPinned] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  // Forward the child's ref so wrapping an anchor in Tooltip never silently
  // severs the owner's ref.
  const childRef = children.props.ref;
  const mergedRef = useCallback(
    (el: HTMLElement | null) => {
      anchor.current = el;
      if (typeof childRef === "function") {
        const cleanup = childRef(el);
        if (typeof cleanup === "function") {
          return () => {
            anchor.current = null;
            cleanup();
          };
        }
        return;
      }
      if (childRef != null) (childRef as RefObject<HTMLElement | null>).current = el;
    },
    [childRef],
  );
  // The anchor's edges rather than final coordinates: a vertical flip has to
  // re-derive the bubble's own top from the opposite edge.
  const [pos, setPos] = useState<{
    x: number;
    top: number;
    bottom: number;
    focus: boolean;
  } | null>(null);
  const bubble = useRef<HTMLSpanElement | null>(null);
  const notifyBackLayerOpen = useRef<() => void>(() => {});
  const resolvedLabel = pos === null ? null : typeof label === "function" ? label() : label;
  const y =
    pos === null
      ? 0
      : side === "right"
        ? pos.top + (pos.bottom - pos.top) / 2
        : side === "top"
          ? pos.top - gap
          : pos.bottom + gap;
  const portalContainer = usePortalContainer();
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Hover and focus are independent triggers: the bubble hides only after
  // BOTH clear (hovering away from a focused anchor must not drop it).
  const triggers = useRef({ hover: false, focus: false });

  // A nested tooltip's bubble owns the pointer position, so this tooltip
  // withdraws its own while a descendant shows one; the state below is set by
  // the descendants this tooltip wraps. Announcing on every visibility change
  // covers hide, disable, and unmount; show() also announces synchronously so
  // a nested pair shown in one commit never paints both bubbles.
  const suppressAncestors = useContext(TooltipSuppression);
  const [suppressed, setSuppressed] = useState(false);
  const announce = useCallback(
    (active: boolean) => {
      suppressAncestors?.(active);
    },
    [suppressAncestors],
  );
  const visible = pos !== null && !disabled && (!phone || Boolean(resolvedLabel));
  // ResizeObserver supplies the laid-out border box; fitting never reads
  // geometry after a position write or needs a React commit to flip sides.
  useEffect(() => {
    const el = bubble.current;
    if (pos === null || !visible || suppressed || el === null) return;
    const edgeMargin = 12;
    let size: ResizeObserverSize | undefined;
    let placement = side;
    const fit = () => {
      if (size === undefined) return;
      const { inlineSize: width, blockSize: height } = size;
      const offset = side === "right" ? 0 : align === "end" ? width : width / 2;
      const left = Math.max(
        edgeMargin,
        Math.min(pos.x - offset, window.innerWidth - edgeMargin - width),
      );
      const fitsBelow = pos.bottom + gap + height <= window.innerHeight - edgeMargin;
      const fitsAbove = pos.top - gap - height >= edgeMargin;
      if (placement === "bottom" && !fitsBelow && fitsAbove) placement = "top";
      else if (placement === "top" && !fitsAbove && fitsBelow) placement = "bottom";
      el.style.left = `${left + offset}px`;
      el.style.top = `${
        placement === "right"
          ? (pos.top + pos.bottom) / 2
          : placement === "top"
            ? pos.top - gap
            : pos.bottom + gap
      }px`;
      el.dataset.side = placement;
      const wasVisible = el.style.visibility === "visible";
      el.style.visibility = "visible";
      // Back dismissal registers while this bubble is hidden for viewport fitting.
      if (!wasVisible) notifyBackLayerOpen.current();
    };
    const observer = new ResizeObserver((entries) => {
      size = entries[0]?.borderBoxSize[0];
      fit();
    });
    observer.observe(el, { box: "border-box" });
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [align, gap, pos, side, suppressed, visible]);
  useEffect(() => {
    announce(visible);
    return () => {
      announce(false);
    };
  }, [announce, visible]);

  // Disabling mid-hover (e.g. clicking a rail control expands the sidebar)
  // must drop an already-visible bubble: no mouseleave fires.
  const cancelShow = useCallback(() => {
    if (showTimer.current === null) return;
    clearTimeout(showTimer.current);
    showTimer.current = null;
  }, []);
  useEffect(() => {
    if (pinned && (disabled || !openOnClick)) setPinned(false);
    if (disabled) {
      cancelShow();
      triggers.current = { hover: false, focus: false };
      setPos(null);
    }
    return cancelShow;
  }, [cancelShow, disabled, openOnClick, pinned]);

  const show = () => {
    if (disabled || (phone && !(typeof label === "function" ? label() : label))) return;
    const el = anchor.current;
    /* v8 ignore next -- the ref is attached by event time: events fire on the cloned anchor. */
    if (el === null) return;
    const r = el.getBoundingClientRect();
    setPos({
      x: side === "right" ? r.right + 10 : align === "end" ? r.right : r.left + r.width / 2,
      top: r.top,
      bottom: r.bottom,
      focus: triggers.current.focus,
    });
    announce(true);
  };
  const showAfterDelay = (delay: number) => {
    cancelShow();
    if (delay <= 0) {
      show();
      return;
    }
    showTimer.current = setTimeout(() => {
      showTimer.current = null;
      show();
    }, delay);
  };
  const withdraw = useCallback(() => {
    setPinned(false);
    setPos(null);
    announce(false);
  }, [announce]);
  const hide = () => {
    cancelShow();
    if (!triggers.current.hover && !triggers.current.focus && !pinned) withdraw();
  };
  const dismiss = useCallback(() => {
    cancelShow();
    triggers.current = { hover: false, focus: false };
    withdraw();
  }, [cancelShow, withdraw]);
  notifyBackLayerOpen.current = useDismissOnOutsidePointer(
    anchor,
    openOnClick && visible,
    dismiss,
    bubble,
  );
  useEffect(() => {
    if (!openOnClick || !visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [dismiss, openOnClick, visible]);

  const content = visible && !suppressed && (
    <span
      ref={bubble}
      id={openOnClick ? id : undefined}
      className={css.bubble}
      data-side={side}
      data-portal={portal || undefined}
      data-pinned={pinned || undefined}
      data-focus={pos.focus || undefined}
      data-align={align}
      data-has-shortcut={hasShortcut || undefined}
      style={{
        left: pos.x,
        top: y,
        visibility: "hidden",
        ...(maxWidth === undefined ? {} : { maxWidth }),
      }}
      role="tooltip"
      aria-label={
        shortcutKeys?.length
          ? [resolvedLabel, shortcutKeys.join(" ")].filter(Boolean).join(" ")
          : undefined
      }
    >
      {resolvedLabel && <span className={css.label}>{resolvedLabel}</span>}
      {shortcutKeys !== undefined && shortcutKeys.length > 0 && (
        <ShortcutKeys keys={shortcutKeys} variant="tooltip" />
      )}
    </span>
  );

  return (
    <TooltipSuppression.Provider value={setSuppressed}>
      {cloneElement(children, {
        ref: mergedRef,
        "aria-describedby":
          openOnClick && visible
            ? [children.props["aria-describedby"], id].filter(Boolean).join(" ")
            : children.props["aria-describedby"],
        onPointerEnter: (e) => {
          children.props.onPointerEnter?.(e);
          if (e.pointerType === "touch" || isCoarseOrNoHover()) return;
          triggers.current.hover = true;
          showAfterDelay(delayMs);
        },
        onPointerLeave: (e) => {
          children.props.onPointerLeave?.(e);
          triggers.current.hover = false;
          cancelShow();
          if (!pinned) withdraw();
        },
        onPointerDown: (e) => {
          children.props.onPointerDown?.(e);
          if (!openOnClick) {
            triggers.current = { hover: false, focus: false };
            cancelShow();
            withdraw();
          }
        },
        // Activating an ordinary action dismisses the bubble: it often changes
        // what the anchor now does (pin → unpin), and the click leaves the
        // anchor focused, which would otherwise pin the relabelled bubble up.
        onClick: (e) => {
          children.props.onClick?.(e);
          triggers.current = { hover: false, focus: false };
          cancelShow();
          if (openOnClick && !disabled && !pinned) {
            setPinned(true);
            show();
          } else withdraw();
        },
        onFocus: (e) => {
          children.props.onFocus?.(e);
          if (
            pointerModality() ||
            e.currentTarget.hasAttribute("data-dsh-automatic-focus") ||
            !matchesFocusVisible(e.currentTarget)
          )
            return;
          triggers.current.focus = true;
          showAfterDelay(focusDelayMs);
        },
        onBlur: (e) => {
          children.props.onBlur?.(e);
          triggers.current.focus = false;
          hide();
        },
      })}
      {portal ? content !== false && createPortal(content, portalContainer) : content}
    </TooltipSuppression.Provider>
  );
}
