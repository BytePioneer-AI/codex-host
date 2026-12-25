import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import clsx from "clsx";
import { IconChevronRightOutlineRegular } from "./icons/index.tsx";
import { MenuSurface } from "./MenuSurface.tsx";
import { SlidingListHighlight } from "./SlidingListHighlight.tsx";
import { overlayTopMargin } from "./overlay-top-margin.ts";
import { pointerModality } from "./input-modality.ts";
import { usePointerGrace } from "./pointer-grace.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import { MenuSubmenuItemContext, useMenuContext } from "./menu-context.ts";
import css from "./Menu.module.css";

const SUBMENU_EXIT_MS = 120;
const VIEWPORT_MARGIN = 12;
const SUBMENU_GAP = 10;
const SUBMENU_EDGE_OFFSET = 4;

const MENU_ITEM_ROLE_SELECTOR =
  '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
const SUBMENU_ITEM_SLIDE_SELECTOR =
  'button[role="menuitem"][data-menu-submenu-item], button[role="menuitemcheckbox"][data-menu-submenu-item], button[role="menuitemradio"][data-menu-submenu-item]';
const ENABLED_SUBMENU_ITEM_SELECTOR =
  'button[role="menuitem"]:not(:disabled), button[role="menuitemcheckbox"]:not(:disabled), button[role="menuitemradio"]:not(:disabled)';

/** Viewport placement for one submenu card, in offsets relative to its parent row wrapper. */
export interface SubmenuPlacement {
  /** Side the card opened on after viewport collision resolution. */
  side: "right" | "left";
  /** Offset from the parent row wrapper's left edge. */
  left: number;
  /** Offset from the parent row wrapper's top edge. */
  top: number;
}

/**
 * Resolve a side-opening submenu card's placement: open to the right by default,
 * flip left when the right side runs out of room, and clamp vertically inside
 * the viewport (respecting the frame's published top overlay inset).
 * @param params.parent - parent row wrapper rect in viewport coordinates.
 * @param params.card - measured card size.
 * @param params.viewport - viewport size.
 * @param params.topInset - minimum distance from the viewport's top edge.
 * @returns the resolved side and offsets relative to the parent wrapper.
 */
export function resolveSubmenuPlacement({
  parent,
  card,
  viewport,
  topInset = VIEWPORT_MARGIN,
}: {
  parent: { left: number; top: number; right: number };
  card: { width: number; height: number };
  viewport: { width: number; height: number };
  topInset?: number;
}): SubmenuPlacement {
  const rightX = parent.right + SUBMENU_GAP;
  const leftX = parent.left - SUBMENU_GAP - card.width;
  const fitsRight = rightX + card.width <= viewport.width - VIEWPORT_MARGIN;
  const fitsLeft = leftX >= VIEWPORT_MARGIN;
  const side: "right" | "left" = fitsRight || !fitsLeft ? "right" : "left";
  let x = side === "right" ? rightX : leftX;
  if (card.width > 0) {
    const maxX = Math.max(VIEWPORT_MARGIN, viewport.width - card.width - VIEWPORT_MARGIN);
    x = Math.min(Math.max(x, VIEWPORT_MARGIN), maxX);
  }
  let y = parent.top - SUBMENU_EDGE_OFFSET;
  if (card.height > 0) {
    const maxY = Math.max(topInset, viewport.height - card.height - VIEWPORT_MARGIN);
    y = Math.min(Math.max(y, topInset), maxY);
  }
  return { side, left: x - parent.left, top: y - parent.top };
}

/** Count menu rows that actually rendered a DOM element (slot entries may render null). */
function countVisibleRows(root: HTMLElement): number {
  let count = 0;
  for (const element of root.querySelectorAll(MENU_ITEM_ROLE_SELECTOR)) {
    if (element.closest("[hidden]") !== null) continue;
    const card = element.closest("[data-menu-submenu-card]");
    if (card !== null && root.contains(card)) continue;
    count += 1;
  }
  return count;
}

type SubmenuMode = "hidden" | "single" | "submenu";

/** Props for one component-rendered submenu group inside a {@link Menu}. */
export interface MenuSubmenuProps {
  /** Visible parent row label (unused when `inline`). */
  label?: ReactNode;
  /** Optional leading icon. */
  icon?: ReactNode;
  /**
   * Start a new group: draw a hairline above the group while it has at least
   * one visible item. A hidden group leaves no stray line.
   */
  separatorBefore?: boolean;
  /** Stable id used for the shared open-submenu state; generated when omitted. */
  id?: string;
  /**
   * Render the group's visible rows directly as top-level rows with no parent
   * row or card (for plain grouped sections that still hide when empty).
   */
  inline?: boolean;
  /** Notifies when the group switches between hidden (0 visible rows) and visible. */
  onVisibilityChange?: ((visible: boolean) => void) | undefined;
  /** Child menu rows (`MenuItemButton` or any `role="menuitem"` row); may return null. */
  children: ReactNode;
}

/**
 * A submenu group whose rows are components (such as `MenuItemButton` rows or
 * slot-rendered entries) rather than `items` data. Rows mount once in a hidden
 * measuring wrapper; a layout effect counts the rows that rendered a DOM
 * element before paint:
 * - 0 visible rows hide the whole group (no parent row, no separator);
 * - 1 visible row flattens into a plain top-level row (no chevron or card);
 * - 2+ rows render a parent row that opens a side card (phone: inline accordion)
 *   sharing the enclosing {@link Menu}'s submenu exclusivity and keyboard walk.
 * @param props.label - parent row label.
 * @param props.icon - optional leading icon.
 * @param props.separatorBefore - whether the group draws a hairline above itself.
 * @param props.id - optional stable submenu id.
 * @param props.children - child rows.
 * @returns the group's rendered rows.
 */
export function MenuSubmenu({
  label,
  icon,
  separatorBefore = false,
  id: explicitId,
  inline = false,
  onVisibilityChange,
  children,
}: MenuSubmenuProps) {
  const context = useMenuContext();
  const contextRef = useRef(context);
  contextRef.current = context;
  const generatedId = useId();
  const id = explicitId ?? `menu-submenu-${generatedId}`;
  const phoneView = context?.phoneView ?? false;
  const [mode, setMode] = useState<SubmenuMode>("hidden");
  const onVisibilityChangeRef = useRef(onVisibilityChange);
  onVisibilityChangeRef.current = onVisibilityChange;
  const rowsRef = useRef<HTMLDivElement>(null);
  const itemWrapRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<SubmenuPlacement | null>(null);

  const open = context?.openSubmenuId === id;
  const { mounted, leaving } = usePresenceExit(open && !phoneView, SUBMENU_EXIT_MS);
  const showCard = phoneView ? open : mounted;

  // Count rendered rows before paint; a slot entry that flips from null to a
  // row (or back) re-runs the same decision through the MutationObserver. The
  // rows container changes between the collapsed/measuring wrapper and the card.
  useLayoutEffect(() => {
    const rows = rowsRef.current;
    if (rows === null) return;
    const measure = (): void => {
      const count = countVisibleRows(rows);
      setMode(count === 0 ? "hidden" : count === 1 ? "single" : "submenu");
    };
    measure();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(measure);
    observer.observe(rows, { childList: true, subtree: true, attributes: true });
    return () => observer.disconnect();
  }, [mode, showCard]);

  const visible = mode !== "hidden";
  useLayoutEffect(() => {
    onVisibilityChangeRef.current?.(visible);
  }, [visible]);

  // Primary card scroll clip would crop the side card, so its presence lifts it.
  const registerComponentSubmenu = context?.registerComponentSubmenu;
  useEffect(() => {
    if (mode !== "submenu" || registerComponentSubmenu === undefined) return;
    return registerComponentSubmenu();
  }, [mode, registerComponentSubmenu]);

  // Keyboard entry (ArrowRight on the parent row): focus the first enabled row
  // once the card is open, visible, and placed (placement resolves after the
  // first open commit, so wait for it before focusing).
  useLayoutEffect(() => {
    if (!open || phoneView || placement === null) return;
    const request = contextRef.current?.focusRequestRef;
    if (request?.current !== id) return;
    request.current = null;
    cardRef.current?.querySelector<HTMLButtonElement>(ENABLED_SUBMENU_ITEM_SELECTOR)?.focus();
  }, [open, phoneView, mode, id, placement]);

  // Viewport collision resolution before paint while the card is mounted.
  useLayoutEffect(() => {
    if (!showCard || phoneView) {
      setPlacement((current) => (current === null ? current : null));
      return;
    }
    const measure = (): void => {
      const wrap = itemWrapRef.current;
      const card = cardRef.current;
      if (wrap === null || card === null) return;
      const parentRect = wrap.getBoundingClientRect();
      const next = resolveSubmenuPlacement({
        parent: { left: parentRect.left, top: parentRect.top, right: parentRect.right },
        card: { width: card.offsetWidth, height: card.offsetHeight },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        topInset: overlayTopMargin(VIEWPORT_MARGIN),
      });
      setPlacement((current) =>
        current !== null &&
        current.side === next.side &&
        current.left === next.left &&
        current.top === next.top
          ? current
          : next,
      );
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [showCard, phoneView]);

  const { arm: armClose, cancel: cancelClose } = usePointerGrace(() => {
    const current = contextRef.current;
    if (current?.openSubmenuId === id) current.setOpenSubmenuId(null);
  });

  const openSubmenu = (): void => {
    const current = contextRef.current;
    if (current === null) return;
    cancelClose();
    if (current.openSubmenuId !== id) current.setOpenSubmenuId(id);
  };

  if (mode === "hidden") {
    return (
      <div className={css.itemWrap} style={{ display: "contents" }}>
        <div key="rows" ref={rowsRef} style={{ display: "none" }}>
          {children}
        </div>
      </div>
    );
  }

  if (mode === "single" || inline) {
    return (
      <div className={css.itemWrap} style={{ display: "contents" }}>
        {separatorBefore && <div key="sep" className={css.separator} role="separator" />}
        <div key="rows" ref={rowsRef} style={{ display: "contents" }}>
          {children}
        </div>
      </div>
    );
  }

  const compact = context?.compact ?? false;
  const dense = context?.dense ?? false;
  const cardStyle: CSSProperties | undefined = phoneView
    ? showCard
      ? undefined
      : { display: "none", visibility: "hidden" }
    : showCard && placement !== null
      ? {
          // Clear the old data-submenu upward rule's bottom so inline top is the only constraint.
          bottom: "auto",
          left: placement.left,
          top: placement.top,
        }
      : {
          bottom: "auto",
          display: showCard ? undefined : "none",
          visibility: "hidden",
          left: 0,
          top: -SUBMENU_EDGE_OFFSET,
        };

  return (
    <div
      ref={itemWrapRef}
      className={css.itemWrap}
      data-menu-submenu-id={id}
      onMouseEnter={
        phoneView
          ? undefined
          : () => {
              openSubmenu();
            }
      }
      onMouseLeave={
        !phoneView && open
          ? () => {
              armClose();
            }
          : undefined
      }
    >
      {separatorBefore && <div className={css.separator} role="separator" />}
      <button
        type="button"
        role="menuitem"
        className={css.item}
        aria-haspopup="menu"
        aria-expanded={open}
        onFocus={
          phoneView
            ? undefined
            : () => {
                const current = contextRef.current;
                if (current?.suppressSubmenuFocusRef.current === id) {
                  current.suppressSubmenuFocusRef.current = null;
                  return;
                }
                // Pointer focus (a click) toggles on click instead of opening first.
                if (!pointerModality()) openSubmenu();
              }
        }
        onClick={() => {
          const current = contextRef.current;
          if (current === null) return;
          cancelClose();
          current.setOpenSubmenuId(current.openSubmenuId === id ? null : id);
        }}
      >
        {icon !== undefined && <span className={css.itemIcon}>{icon}</span>}
        <span className={css.itemLabel}>{label}</span>
        <IconChevronRightOutlineRegular
          className={clsx(css.submenuChevron, open && css.submenuChevronOpen)}
          aria-hidden="true"
        />
      </button>
      {/* The card stays mounted while closed so stateful slot rows keep their instance. */}
      <MenuSurface
        ref={cardRef}
        compact={compact}
        animateSide={phoneView ? undefined : placement?.side === "left" ? "left" : "right"}
        animateAlign={phoneView ? undefined : "start"}
        leaving={phoneView ? false : leaving}
        className={clsx(css.submenu, dense && css.denseList, compact && css.compactList)}
        data-menu-submenu-card=""
        data-menu-submenu-component=""
        data-menu-submenu-collapsed={showCard ? undefined : ""}
        data-side={placement?.side}
        role="menu"
        aria-hidden={showCard ? undefined : true}
        style={cardStyle}
        onPointerOver={(event) => event.stopPropagation()}
        onPointerMove={(event) => event.stopPropagation()}
        onMouseEnter={cancelClose}
      >
        <SlidingListHighlight
          className={css.submenuRows}
          role="presentation"
          itemSelector={SUBMENU_ITEM_SLIDE_SELECTOR}
          indicatorClassName={css.slideIndicator}
          disabled={phoneView || leaving}
        >
          <MenuSubmenuItemContext.Provider value={true}>
            <div ref={rowsRef} style={{ display: "contents" }}>
              {children}
            </div>
          </MenuSubmenuItemContext.Provider>
        </SlidingListHighlight>
      </MenuSurface>
    </div>
  );
}
