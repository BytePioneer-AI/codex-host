/**
 * Shared menu material and the macOS backing that lets Chromium blur transparent windows.
 * Directional popover enter/exit animation semantics adapted from AffectUI Popover & Dropdown Menu (Clean):
 * Copyright (c) 2026 Florian Höller (adfects)
 * Licensed under the MIT License
 * Source: https://github.com/flohoeller/affectui/blob/24b2e1cf8104923642e807107576aba7c5ae4ce9/components/popover-clean.tsx
 */
import {
  forwardRef,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentPropsWithoutRef,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import clsx from "clsx";
import css from "./MenuSurface.module.css";

/** Menu containers preserve native div props and refs. */
export interface MenuSurfaceProps extends ComponentPropsWithoutRef<"div"> {
  /** Match the shared compact menu's smaller outer radius. */
  compact?: boolean;
  /** Surface material: translucent (default blur) or solid (crisp opaque without backdrop blur). */
  material?: "translucent" | "solid";
  /** Optional placement side driving directional enter motion & transform-origin. */
  animateSide?: "top" | "bottom" | "left" | "right" | undefined;
  /** Optional alignment edge refining transform-origin alongside `animateSide`. */
  animateAlign?: "start" | "center" | "end" | undefined;
  /** Play subtle shrink + fade-out exit animation and disable pointer events. */
  leaving?: boolean | undefined;
}

/**
 * Paint a menu and, on macOS, an opaque backing behind the page content within its bounds.
 * CSS anchors keep each backing aligned during placement, resizing, and nested-menu movement.
 * @param props - Div content and placement, compact geometry, surface material, and motion props.
 * @param ref - The visible menu div, excluding the non-interactive backing.
 * @returns Menu content plus a backing portal removed with the menu.
 */
export const MenuSurface = forwardRef<HTMLDivElement, MenuSurfaceProps>(function MenuSurface(
  {
    compact = false,
    material = "translucent",
    animateSide,
    animateAlign,
    leaving = false,
    className,
    style,
    children,
    ...props
  },
  ref,
) {
  const id = useId();
  const backingRef = useRef<HTMLDivElement>(null);
  const translucent = material === "translucent";
  const portalContainer = usePortalContainer();
  useLayoutEffect(() => {
    if (!translucent || backingRef.current === null) return;
    // Nested React portals can insert the backing before its anchor. CSS anchor
    // positioning requires the anchor to precede the positioned element.
    portalContainer.appendChild(backingRef.current);
  }, [translucent, portalContainer]);
  const anchorStyle: (CSSProperties & { "--dsh-menu-anchor"?: string }) | undefined = translucent
    ? { "--dsh-menu-anchor": `--dsh-menu-${id.replaceAll(":", "")}` }
    : undefined;
  const hiddenByStyle = style?.visibility === "hidden";
  return (
    <>
      <div
        {...props}
        ref={ref}
        data-menu-material={material}
        data-animate-side={hiddenByStyle ? undefined : animateSide}
        data-animate-align={animateAlign}
        data-leaving={leaving ? "true" : undefined}
        inert={leaving || undefined}
        className={clsx(css.surface, compact && css.compact, !translucent && css.solid, className)}
        style={anchorStyle === undefined ? style : { ...style, ...anchorStyle }}
      >
        <div aria-hidden="true" className={css.material} />
        {children}
      </div>
      {translucent &&
        !leaving &&
        createPortal(
          <div
            ref={backingRef}
            aria-hidden="true"
            data-menu-backing=""
            className={clsx(css.backing, compact && css.compact)}
            style={{ ...anchorStyle, visibility: style?.visibility }}
          />,
          portalContainer,
        )}
    </>
  );
});
