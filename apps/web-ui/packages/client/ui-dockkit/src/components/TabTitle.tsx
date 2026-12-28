/**
 * A chip's title: one line, clipped at the chip's inset, never ellipsized.
 * While the text is wider than its box the span carries
 * `data-dockkit-tab-clipped`, and the stylesheet fades the text out at the
 * clipped edge in place of an ellipsis. Written to the DOM directly rather
 * than through state: a reading changes nothing that renders, only how the
 * stylesheet paints it. Re-read after every commit (the text may have
 * changed) and whenever the span's box resizes (the chip shrank or grew).
 */
import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { createShellResizeDeferrer } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./dockkit.module.css";

/** Set or clear the span's `data-dockkit-tab-clipped` from its current geometry. */
function markClipped(element: HTMLElement): void {
  // Sub-pixel widths: the text counts as clipped past one whole pixel.
  if (element.scrollWidth > element.clientWidth + 1) element.dataset.dockkitTabClipped = "";
  else delete element.dataset.dockkitTabClipped;
}

/** True when the span sits inside a hidden, inert, or collapsed rightbar container. */
function isHiddenContainer(element: HTMLElement): boolean {
  return (
    !element.isConnected ||
    element.closest(
      "[hidden], [inert], [data-sidebar-right-panel]:not([data-sidebar-right-open])",
    ) !== null
  );
}

/** The title span of a strip chip or a floating panel's header chip. */
export function TabTitle({ children }: { readonly children: ReactNode }): ReactNode {
  const span = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const element = span.current;
    /* v8 ignore next -- the span is rendered unconditionally. */
    if (element === null || isHiddenContainer(element)) return undefined;
    // When ResizeObserver + rAF are available, avoid forcing a synchronous mid-commit
    // style recalc/layout; ResizeObserver covers initial mount & size changes and rAF
    // covers same-width text changes cleanly on the next frame.
    if (typeof ResizeObserver !== "undefined" && typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(() => {
        if (!isHiddenContainer(element)) markClipped(element);
      });
      return () => {
        cancelAnimationFrame(frame);
      };
    }
    markClipped(element);
    return undefined;
  }, [children]);
  useLayoutEffect(() => {
    const element = span.current;
    /* v8 ignore next -- the span is rendered unconditionally. */
    if (element === null || typeof ResizeObserver === "undefined") return undefined;
    const deferrer = createShellResizeDeferrer(element, () => {
      if (!isHiddenContainer(element)) markClipped(element);
    });
    const observer = new ResizeObserver(() => {
      if (deferrer.defer()) return;
      if (!isHiddenContainer(element)) markClipped(element);
    });
    observer.observe(element);
    return () => {
      deferrer.dispose();
      observer.disconnect();
    };
  }, []);
  return (
    <span ref={span} className={css.tabTitle} data-dockkit-tab-title>
      {children}
    </span>
  );
}
