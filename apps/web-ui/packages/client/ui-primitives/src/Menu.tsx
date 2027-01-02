import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { usePortalContainer } from "./PortalContainer.tsx";
import clsx from "clsx";
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular } from "./icons/index.tsx";
import { overlayTopMargin } from "./overlay-top-margin.ts";
import { usePointerGrace } from "./pointer-grace.ts";
import { isBehindModal, useBackDismiss } from "./useModalLayer.ts";
import { observeComposition } from "./keyboard-composition.ts";
import { focusWithoutRing, shouldAutoFocusTextInput } from "./focus.ts";
import { SearchField } from "./SearchField.tsx";
import { ShortcutKeys } from "./ShortcutKeys.tsx";
import { MenuSurface } from "./MenuSurface.tsx";
import { PhoneSidebarView, usePhoneSidebar } from "./PhoneSidebarView.tsx";
import { SlidingListHighlight } from "./SlidingListHighlight.tsx";
import { usePresenceExit } from "./usePresenceExit.ts";
import { MenuContext, MenuSubmenuItemContext } from "./menu-context.ts";
import type { MenuContextValue } from "./menu-context.ts";
import { announceMenuOpen, subscribeMenuOpen } from "./menu-exclusivity.ts";
import css from "./Menu.module.css";

const MENU_EXIT_MS = 140;
const SUBMENU_EXIT_MS = 120;

/** Return the deepest focused element, piercing open Shadow Roots when mounted inside one. */
function deepActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function eventTargetsNode(event: Event, node: Node | null): boolean {
  if (node === null) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.includes(node)) return true;
  return event.target instanceof Node && node.contains(event.target);
}

/** Selectable row (optionally with a nested submenu). */
export interface MenuItem {
  id: string;
  label: ReactNode;
  disabled?: boolean;
  /** Optional ARIA role for checkable menu items; defaults to `'menuitem'`. */
  role?: "menuitem" | "menuitemcheckbox" | "menuitemradio" | undefined;
  /** Effective binding supplied by the command owner; omitted for unbound actions. */
  shortcut?: { keys: readonly string[]; aria?: string | undefined };
  /** Leading icon (figma .Menu_cell gap 8). */
  icon?: ReactNode;
  /** Trailing current-value text shown before a submenu chevron. */
  value?: ReactNode;
  /** Destructive row: error-colored text/icon and danger hover fill. */
  danger?: boolean;
  /** Nested card opened to the right on hover/focus. */
  submenu?: readonly MenuItem[];
}

/** Hairline between item groups (not selectable). */
export interface MenuSeparator {
  type: "separator";
  id: string;
}

/** Non-interactive heading row above a group of items. */
export interface MenuLabel {
  type: "label";
  id: string;
  text: string;
}

/** One primary-menu entry: a row, a separator, or a heading label. */
export type MenuEntry = MenuItem | MenuSeparator | MenuLabel;

/** Controlled search field rendered above a menu's scrolling rows. */
export interface MenuSearch {
  label: string;
  value: string;
  onChange: (value: string) => void;
  clearLabel?: string | undefined;
  emptyMessage?: string | undefined;
  skipAutoFocusOnTouch?: boolean | undefined;
}

/** Props for one component-rendered menu row. */
export interface MenuItemButtonProps {
  /** Visible row label. */
  children: ReactNode;
  /** Effective binding supplied by the command owner; omitted for unbound actions. */
  shortcut?: MenuItem["shortcut"];
  /** Leading icon (figma .Menu_cell gap 8). */
  icon?: ReactNode;
  /** Whether the row cannot be activated. */
  disabled?: boolean;
  /** Destructive row: error-colored text/icon and danger hover fill. */
  danger?: boolean;
  /**
   * Start a new group: a hairline above this row, the same one a
   * `{ type: 'separator' }` data entry draws. It comes and goes with the row,
   * so a row that renders nothing leaves no stray line; a data separator
   * directly before it draws no second line, and the list's first row draws none.
   */
  separatorBefore?: boolean;
  /** Row activation (click, Enter, or Tab on the focused row). */
  onSelect: () => void;
}

/**
 * Render one `role="menuitem"` row for a {@link Menu} whose rows are
 * components rather than `items` data: the same markup and styling as a data
 * row, so it joins the list's keyboard walk and post-selection focus return
 * without any shared state. Closing the menu stays the owner's decision, as
 * it is for data rows.
 * @param props.children - visible row label.
 * @param props.shortcut - effective key labels and accessible combination.
 * @param props.icon - optional leading icon.
 * @param props.disabled - whether the row cannot be activated.
 * @param props.danger - whether to use the destructive row colors.
 * @param props.separatorBefore - whether this row starts a new group (hairline above it).
 * @param props.onSelect - row activation callback.
 * @returns one menu-item row.
 */
export function MenuItemButton({
  children,
  shortcut,
  icon,
  disabled = false,
  danger = false,
  separatorBefore = false,
  onSelect,
}: MenuItemButtonProps) {
  const inSubmenu = useContext(MenuSubmenuItemContext);
  return (
    <div className={css.itemWrap}>
      {separatorBefore && <div className={css.separator} role="separator" />}
      <button
        type="button"
        role="menuitem"
        className={clsx(css.item, danger && css.danger)}
        data-danger={danger ? "" : undefined}
        data-menu-submenu-item={inSubmenu ? "" : undefined}
        disabled={disabled}
        aria-keyshortcuts={shortcut?.aria}
        onClick={onSelect}
      >
        {icon !== undefined && <span className={css.itemIcon}>{icon}</span>}
        <span className={css.itemLabel}>{children}</span>
        {shortcut !== undefined && (
          <span aria-hidden="true" className={css.shortcut}>
            <ShortcutKeys keys={shortcut.keys} className={css.shortcutKeys} />
          </span>
        )}
      </button>
    </div>
  );
}

function isSeparator(entry: MenuEntry): entry is MenuSeparator {
  return "type" in entry && entry.type === "separator";
}

function isLabel(entry: MenuEntry): entry is MenuLabel {
  return "type" in entry && entry.type === "label";
}

const MENU_ITEM_SELECTOR =
  'button[role="menuitem"], button[role="menuitemcheckbox"], button[role="menuitemradio"]';
const MAIN_SLIDE_ITEM_SELECTOR =
  'button[role="menuitem"]:not([data-menu-submenu-item]), button[role="menuitemcheckbox"]:not([data-menu-submenu-item]), button[role="menuitemradio"]:not([data-menu-submenu-item])';
const SUBMENU_SLIDE_ITEM_SELECTOR =
  'button[role="menuitem"][data-menu-submenu-item], button[role="menuitemcheckbox"][data-menu-submenu-item], button[role="menuitemradio"][data-menu-submenu-item]';
const ENABLED_MENU_ITEM_SELECTOR =
  'button[role="menuitem"]:not(:disabled), button[role="menuitemcheckbox"]:not(:disabled), button[role="menuitemradio"]:not(:disabled)';

function isMenuItemRole(role: string | null): boolean {
  return role === "menuitem" || role === "menuitemcheckbox" || role === "menuitemradio";
}

function DataMenuSubmenu({
  id,
  open,
  items,
  focusRequestRef,
  compact,
  dense,
  phoneView,
  side,
  selectedId,
  selectedIds,
  selection,
  onSelect,
  onAfterSelect,
}: {
  id: string;
  open: boolean;
  items: readonly MenuItem[];
  focusRequestRef: { current: string | null };
  compact: boolean;
  dense: boolean;
  phoneView: boolean;
  side: "bottom" | "top" | "right";
  selectedId: string | undefined;
  selectedIds: readonly string[] | undefined;
  selection: "check" | "fill";
  onSelect: ((id: string) => void) | undefined;
  onAfterSelect: () => void;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = usePresenceExit(open && !phoneView, SUBMENU_EXIT_MS);
  const show = phoneView ? open : mounted;
  // Keyboard entry (ArrowRight on the parent row): focus the first enabled row
  // once the card is open (also handles reopening during the exit animation).
  useLayoutEffect(() => {
    if (!open || !show || phoneView) return;
    if (focusRequestRef.current !== id) return;
    focusRequestRef.current = null;
    surfaceRef.current?.querySelector<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR)?.focus();
  }, [open, show, phoneView, id, focusRequestRef]);
  if (!show) return null;

  return (
    <MenuSurface
      ref={surfaceRef}
      data-menu-submenu-card=""
      compact={compact}
      animateSide={phoneView ? undefined : "right"}
      animateAlign={phoneView ? undefined : side === "top" ? "end" : "start"}
      leaving={phoneView ? false : leaving}
      className={clsx(css.submenu, dense && css.denseList, compact && css.compactList)}
      role="menu"
      onPointerOver={(event) => event.stopPropagation()}
      onPointerMove={(event) => event.stopPropagation()}
    >
      <SlidingListHighlight
        className={css.submenuRows}
        role="presentation"
        itemSelector={SUBMENU_SLIDE_ITEM_SELECTOR}
        indicatorClassName={css.slideIndicator}
        disabled={phoneView || leaving}
      >
        {items.map((sub) => {
          const subSelected = sub.id === selectedId || selectedIds?.includes(sub.id) === true;
          const subRole = sub.role ?? "menuitem";
          const subCheckable = subRole === "menuitemcheckbox" || subRole === "menuitemradio";
          return (
            <button
              key={sub.id}
              type="button"
              role={subRole}
              data-menu-submenu-item=""
              data-danger={sub.danger === true ? "" : undefined}
              className={clsx(
                css.item,
                subSelected && (selection === "fill" ? css.selectedFill : css.selected),
                sub.danger === true && css.danger,
              )}
              disabled={sub.disabled}
              aria-checked={subCheckable ? subSelected : undefined}
              aria-keyshortcuts={sub.shortcut?.aria}
              onClick={() => {
                if (leaving) return;
                onSelect?.(sub.id);
                onAfterSelect();
              }}
            >
              {sub.icon !== undefined && <span className={css.itemIcon}>{sub.icon}</span>}
              <span className={css.itemLabel}>{sub.label}</span>
              {sub.shortcut !== undefined && (
                <span aria-hidden="true" className={css.shortcut}>
                  <ShortcutKeys keys={sub.shortcut.keys} className={css.shortcutKeys} />
                </span>
              )}
              {subSelected && selection === "check" && (
                <IconCheckOutlineRegular className={css.check} />
              )}
            </button>
          );
        })}
      </SlidingListHighlight>
    </MenuSurface>
  );
}

/** Unplaced portal list: hidden but laid out at a fixed origin so offsetWidth/offsetHeight are real. */
const MEASURE_STYLE: CSSProperties = { visibility: "hidden", left: 0, top: 0 };

/**
 * Render an anchored dropdown menu. While the list is open its keys mirror the
 * composer's: Tab settles the focused row — from the trigger, Tab enters the
 * list instead — and Escape or Shift+Tab close it and return focus to the
 * anchor's first button, and selecting a row does the same — the rows unmount
 * with the list. Only a keyboard on the trigger or inside the list is
 * intercepted; Tab presses elsewhere on the page stay the browser's.
 * @param props.autoFocus - focus the first item on open; the arrow keys walk the list either way.
 * @param props.open - whether the list is showing (owner-controlled).
 * @param props.anchor - the trigger element, or null for a portal with an explicit anchor rectangle.
 * @param props.items - selectable data rows and optional separators (default none; with no `children` either, the list is empty).
 * @param props.selectedId - row shown as selected.
 * @param props.selectedIds - rows shown as selected when a menu contains independent option groups.
 * @param props.onSelect - data-row activation callback (not called for disabled rows or submenu parents that only open children).
 * @param props.onClose - invoked on outside click, Escape, or a window blur
 * that moved focus into an iframe (the only signal a pointerdown inside a
 * cross-origin iframe leaves).
 * @param props.align - list alignment against the anchor (default 'start').
 * @param props.side - open below (`bottom`, default) or above (`top`) the anchor.
 * @param props.portal - render the list into document.body, fixed-positioned
 * from the anchor rect (follows movement and resizing while open). Use when an
 * ancestor's overflow clipping would crop the in-place list; default false
 * keeps the pure-CSS in-place behavior.
 * @param props.closeOnPointerLeave - close the list once the pointer has left
 * both trigger and list for the pointer grace (default false keeps it open
 * until outside click/Escape/selection). The grace makes the 4px trigger->list
 * gap and a brief overshoot survivable; coming back cancels the close.
 * @param props.dense - reduce vertical row spacing without changing the standard typography or card width.
 * @param props.compact - use reduced menu typography and spacing.
 * @param props.slidingHighlight - enable the menu-wide sliding hover/focus indicator (default true; disable when children manage their own column highlights).
 * @param props.getAnchorRect - portal mode only: supply the anchor rect
 * directly (e.g. from a host-owned trigger button) instead of measuring the
 * Menu's own wrapper span. Required when the wrapper isn't itself laid out at
 * the trigger (render-prop anchors, effect-positioned proxies — measuring the
 * wrapper there races the host's layout effects). Called on open, callback
 * updates, scroll, resize, and menu/anchor resize; return null to skip
 * placement for that pass.
 * @param props.focusReturnTarget - external trigger for a portal menu without an in-place anchor.
 * @param props.footer - rows pinned below the scrolling items area, separated
 * by a hairline; they stay visible while the items above scroll.
 * @param props.children - component rows rendered after `items` in the same
 * list, each a `role="menuitem"` button such as {@link MenuItemButton}; they
 * share the keyboard walk, the submenu exclusivity, and the post-selection
 * focus return.
 * @param props.selection - how a selected row is marked: a trailing check
 * (`'check'`, default — figma .Menu_cell) or the hover fill held on the row
 * with no check (`'fill'`, for icon-labelled rows where a trailing glyph
 * crowds the cell).
 * @param props.className - extra class on the anchor wrapper span.
 * @param props.listClassName - extra class on the dropdown card itself; the
 * only style hook that reaches a portaled list, which renders under
 * document.body outside the owner's DOM subtree.
 * @returns anchor wrapper with the conditional list.
 */
export function Menu({
  open,
  anchor,
  items = [],
  children,
  selectedId,
  selectedIds,
  onSelect,
  onClose,
  align = "start",
  side = "bottom",
  portal = false,
  closeOnPointerLeave = false,
  dense = false,
  compact = false,
  autoFocus = false,
  slidingHighlight = true,
  selection = "check",
  getAnchorRect,
  focusReturnTarget,
  footer,
  search,
  className,
  listClassName,
  phoneSidebarTitle,
  phoneSidebarDetails,
  phoneSidebarFooterBackLabel,
}: {
  open: boolean;
  /** Opt sidebar menus into the phone drawer's internal view, preserving their rows. */
  phoneSidebarTitle?: string;
  phoneSidebarDetails?: ReactNode;
  /** Explicit session-list return, rendered only in the phone sidebar view. */
  phoneSidebarFooterBackLabel?: string;
  autoFocus?: boolean;
  anchor: ReactNode;
  items?: readonly MenuEntry[];
  children?: ReactNode;
  footer?: readonly MenuEntry[];
  search?: MenuSearch | undefined;
  selectedId?: string | undefined;
  selectedIds?: readonly string[] | undefined;
  onSelect?: (id: string) => void;
  onClose: () => void;
  align?: "start" | "end";
  side?: "bottom" | "top" | "right";
  portal?: boolean;
  closeOnPointerLeave?: boolean;
  dense?: boolean;
  compact?: boolean;
  slidingHighlight?: boolean;
  selection?: "check" | "fill";
  getAnchorRect?: () => DOMRect | null;
  focusReturnTarget?: HTMLElement | undefined;
  className?: string | undefined;
  listClassName?: string | undefined;
}) {
  const phoneSidebar = usePhoneSidebar();
  const phoneView = phoneSidebar !== null && phoneSidebarTitle !== undefined;
  const anchoredPortal = portal && !phoneView;
  const menuTokenRef = useRef<object>({});
  const rootRef = useRef<HTMLSpanElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const searchRowsRef = useRef<HTMLDivElement>(null);
  const searchFieldRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const hasSearch = search !== undefined;
  const hasSearchClear = search?.clearLabel !== undefined && search.value !== "";
  const skipAutoFocusOnTouch = search?.skipAutoFocusOnTouch === true;
  /** Index the arrow walk last focused, the resume point when focus left the rows. */
  const walkIndex = useRef<number | null>(null);
  /**
   * The control that had the keyboard when this menu opened — its own trigger,
   * which an anchor that wraps several controls (a split button) would not be
   * able to name by position.
   */
  const triggerRef = useRef<HTMLElement | null>(null);
  const selectingWithTab = useRef(false);

  /**
   * Hand the keyboard back to the trigger that opened the menu — or, when the
   * anchor never held it, to the anchor's first button. Focus left on a removed
   * row otherwise falls to the page body, where the next Tab restarts from the
   * top of the page.
   * @param navigation - whether explicit keyboard traversal should retain its focus indicator.
   */
  const refocusAnchor = (navigation = false): void => {
    const trigger = focusReturnTarget ?? triggerRef.current;
    const target =
      trigger !== null && trigger.isConnected && !trigger.matches(":disabled")
        ? trigger
        : rootRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    if (target == null) return;
    if (navigation) target.focus();
    else focusWithoutRing(target);
  };

  /**
   * Post-selection focus, for the paths where the rows unmount with the list.
   * A selection whose owner keeps the menu open is left alone, and so is an
   * owner that moved focus itself (a presented file card hands it to its
   * preview button): only a keyboard left on the closing list (or on the body
   * its removal produced) comes back to the trigger.
   */
  const refocusAfterSelection = (): void => {
    const navigation = selectingWithTab.current;
    queueMicrotask(() => {
      if (openRef.current) return;
      const active = deepActiveElement();
      if (active === null || active === document.body || listRef.current?.contains(active) === true)
        refocusAnchor(navigation);
    });
  };
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const getAnchorRectRef = useRef(getAnchorRect);
  getAnchorRectRef.current = getAnchorRect;
  const hasAnchorRect = getAnchorRect !== undefined;
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);
  const openSubmenuIdRef = useRef(openSubmenuId);
  openSubmenuIdRef.current = openSubmenuId;
  /** Keyboard-opened submenu the card should focus the first row of once mounted. */
  const focusRequestRef = useRef<string | null>(null);
  /** Submenu id whose parent row is receiving focus from a close-and-return; consumed once. */
  const suppressSubmenuFocusRef = useRef<string | null>(null);
  /**
   * Close-and-return focus for submenu parents (data and component paths):
   * focus the parent row while suppressing the onFocus reopen it would cause,
   * clearing the marker again when focus did not fire (e.g. already focused).
   */
  const focusSubmenuParent = (list: HTMLElement, submenuId: string): void => {
    let target: HTMLButtonElement | null = null;
    for (const button of list.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')) {
      if (
        button.closest("[data-menu-submenu-id]")?.getAttribute("data-menu-submenu-id") === submenuId
      ) {
        target = button;
        break;
      }
    }
    if (target === null) return;
    suppressSubmenuFocusRef.current = submenuId;
    target.focus();
    if (suppressSubmenuFocusRef.current === submenuId) suppressSubmenuFocusRef.current = null;
  };
  const [fixedPlacement, setFixedPlacement] = useState<{
    style: CSSProperties;
    side: "bottom" | "top" | "right";
  } | null>(null);
  const fixedPlacementRef = useRef(fixedPlacement);
  fixedPlacementRef.current = fixedPlacement;
  const lastPlacementRef = useRef(fixedPlacement);
  if (fixedPlacement !== null) lastPlacementRef.current = fixedPlacement;
  const { mounted: floatingMounted, leaving: menuLeaving } = usePresenceExit(
    open && !phoneView,
    MENU_EXIT_MS,
  );
  useEffect(() => {
    if (!floatingMounted) lastPlacementRef.current = null;
  }, [floatingMounted]);
  const { arm: armClose, cancel: cancelClose } = usePointerGrace(onClose);
  useBackDismiss(listRef, open && !phoneView, () => {
    if (openSubmenuId !== null) {
      setOpenSubmenuId(null);
      return;
    }
    onCloseRef.current();
    refocusAnchor();
  });

  // Portal mode: fixed-position the list from the anchor rect before paint;
  // track the anchor while open on scroll (capture phase catches nested panes),
  // window resize, and ResizeObserver changes, coalesced into one rAF per turn.
  // getAnchorRect trumps measuring the wrapper span: a child layout effect
  // runs before the parent's, so a wrapper the host positions in its own
  // effect measures stale here — the host callback owns the truth instead.
  const placeRef = useRef<(() => boolean) | null>(null);
  useLayoutEffect(() => {
    if (!open || !anchoredPortal) {
      placeRef.current = null;
      if (fixedPlacementRef.current !== null) setFixedPlacement(null);
      return;
    }
    const place = (): boolean => {
      let r: DOMRect | null;
      const anchorRect = getAnchorRectRef.current;
      if (anchorRect !== undefined) {
        r = anchorRect();
      } else {
        /* v8 ignore next 2 -- the ref is attached before the layout effect runs and the listeners die with it. */
        r = rootRef.current?.getBoundingClientRect() ?? null;
      }
      if (r === null) return false;
      const MARGIN = 12;
      const vw = window.innerWidth;
      const vv = window.visualViewport;
      const vh = vv ? Math.min(window.innerHeight, vv.offsetTop + vv.height) : window.innerHeight;
      const listEl = listRef.current;
      const lw = listEl?.offsetWidth ?? 0;
      const lh = listEl?.offsetHeight ?? 0;
      let safeTop = 0;
      let safeBottom = 0;
      if (listEl !== null) {
        const computed = getComputedStyle(listEl);
        const parsedTop = Number.parseFloat(computed.scrollMarginTop);
        const parsedBottom = Number.parseFloat(computed.scrollMarginBottom);
        if (Number.isFinite(parsedTop) && parsedTop > 0) safeTop = Math.ceil(parsedTop);
        if (Number.isFinite(parsedBottom) && parsedBottom > 0) safeBottom = Math.ceil(parsedBottom);
      }

      let x: number;
      let y: number;
      let resolvedSide: "bottom" | "top" | "right" = side;
      const topMargin = Math.max(overlayTopMargin(MARGIN), safeTop + MARGIN);
      const bottomMargin = Math.max(MARGIN, safeBottom + MARGIN);
      if (side === "right") {
        x = r.right + 4;
        y = r.top;
      } else {
        x = align === "start" ? r.left : r.right - lw;
        if (side === "bottom") {
          const fitsBelow = lh <= 0 || r.bottom + 4 + lh <= vh - bottomMargin;
          const fitsAbove = lh > 0 && r.top - 4 - lh >= topMargin;
          if (!fitsBelow && fitsAbove) {
            resolvedSide = "top";
            y = r.top - lh - 4;
          } else {
            y = r.bottom + 4;
          }
        } else {
          const fitsAbove = lh <= 0 || r.top - 4 - lh >= topMargin;
          const fitsBelow = lh > 0 && r.bottom + 4 + lh <= vh - bottomMargin;
          if (!fitsAbove && fitsBelow) {
            resolvedSide = "bottom";
            y = r.bottom + 4;
          } else {
            y = r.top - lh - 4;
          }
        }
      }

      if (lw > 0) x = Math.min(Math.max(x, MARGIN), vw - lw - MARGIN);
      if (lh > 0) y = Math.max(topMargin, Math.min(y, vh - lh - bottomMargin));
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;

      setFixedPlacement((current) =>
        current?.style.left === x && current.style.top === y && current.side === resolvedSide
          ? current
          : { style: { left: x, top: y }, side: resolvedSide },
      );
      return true;
    };
    placeRef.current = place;

    let frame: number | null = null;
    const schedulePlace = (): void => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        place();
      });
    };

    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && listRef.current?.contains(event.target)) return;
      schedulePlace();
    };

    // First run measures the hidden pre-render (same commit as `open`), so
    // end/top alignment and clamping use real dimensions before anything
    // paints — no visible jump from a zero-size first guess. If `getAnchorRect`
    // defers until a parent effect commits, retry once on the next frame.
    if (!place()) {
      schedulePlace();
    }

    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", schedulePlace);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedulePlace);
      if (listRef.current !== null) observer.observe(listRef.current);
      if (!hasAnchorRect && rootRef.current !== null) observer.observe(rootRef.current);
    }

    return () => {
      placeRef.current = null;
      if (frame !== null) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", schedulePlace);
    };
  }, [open, anchoredPortal, align, side, hasAnchorRect]);

  useLayoutEffect(() => {
    if (!open || !anchoredPortal || getAnchorRect === undefined) return;
    placeRef.current?.();
  }, [open, anchoredPortal, getAnchorRect]);

  // Opening remembers where the keyboard was, so closing can hand it back to
  // that control — an anchor wrapping several (a split button) cannot be asked
  // for it by position. Declared before the autoFocus effect so the capture
  // sees the trigger, not the row autoFocus is about to focus.
  useEffect(() => {
    if (!open) {
      triggerRef.current = null;
      return;
    }
    const active = deepActiveElement();
    triggerRef.current =
      active instanceof HTMLElement && rootRef.current?.contains(active) === true ? active : null;
  }, [open]);

  const positioned = !anchoredPortal || fixedPlacement !== null;
  const resolvedSide = anchoredPortal ? (fixedPlacement?.side ?? side) : side;
  useEffect(() => {
    if (
      open &&
      positioned &&
      hasSearch &&
      !(skipAutoFocusOnTouch && !shouldAutoFocusTextInput()) &&
      !isBehindModal(
        phoneView ? listRef.current : (focusReturnTarget ?? triggerRef.current ?? rootRef.current),
      )
    ) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [open, positioned, hasSearch, skipAutoFocusOnTouch, phoneView, focusReturnTarget]);

  useEffect(() => {
    if (!open || !autoFocus || !positioned || hasSearch) return;
    const first = listRef.current?.querySelector<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR);
    walkIndex.current = first === undefined || first === null ? null : 0;
    if (first != null) focusWithoutRing(first);
  }, [open, autoFocus, positioned, hasSearch]);

  useEffect(() => {
    if (!open) {
      if (openSubmenuIdRef.current !== null) setOpenSubmenuId(null);
      suppressSubmenuFocusRef.current = null;
      walkIndex.current = null;
      return;
    }
    const composition = observeComposition(document);
    const onPointerDown = (e: PointerEvent) => {
      if (phoneView || !(e.target instanceof Node)) return;
      // The portaled list is outside the anchor subtree; check both (including Shadow DOM composedPath).
      if (eventTargetsNode(e, rootRef.current)) return;
      if (eventTargetsNode(e, listRef.current)) return;
      onCloseRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        composition.guards(e) ||
        isBehindModal(phoneView ? listRef.current : (focusReturnTarget ?? rootRef.current)) ||
        e.defaultPrevented ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey
      )
        return;
      // Where the keyboard is, computed once: the menu owns it when it holds a
      // row or sits on its anchor region.
      const focused = deepActiveElement();
      const inSearch = focused !== null && focused === searchRef.current;
      const onClearSearch = !inSearch && searchFieldRef.current?.contains(focused) === true;
      const insideList = listRef.current?.contains(focused) === true;
      const anchored =
        rootRef.current?.contains(focused) === true ||
        insideList ||
        (hasSearch && (focused === triggerRef.current || focused === focusReturnTarget));
      if (inSearch && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat) {
          viewportRef.current
            ?.querySelector<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR)
            ?.click();
        }
        return;
      }
      if (e.key === "Escape" && !e.shiftKey) {
        e.preventDefault();
        if (e.repeat) return;
        // Escape closes the open submenu first; a second press closes the menu.
        if (openSubmenuIdRef.current !== null) {
          const submenuId = openSubmenuIdRef.current;
          setOpenSubmenuId(null);
          const list = listRef.current;
          if (list !== null) focusSubmenuParent(list, submenuId);
          return;
        }
        // Closing hands the keyboard back when the menu had it — and, as this
        // primitive always did for autoFocus menus, when it held the keyboard
        // and lost it again (a row that unmounted under it).
        onCloseRef.current();
        if (anchored || autoFocus || hasSearch) refocusAnchor();
      }
      // Tab settles like Enter and Shift+Tab leaves like Escape, so a menu's
      // keys mean what they mean in the composer. Only a keyboard already on
      // the trigger or inside the list is intercepted: Tab elsewhere on the
      // page keeps the browser's traversal even while a menu is open.
      if (e.key === "Tab") {
        const list = listRef.current;
        if (list === null || !anchored) return;
        if ((!e.shiftKey && inSearch && hasSearchClear) || (e.shiftKey && onClearSearch)) return;
        if (e.shiftKey) {
          e.preventDefault();
          onCloseRef.current();
          refocusAnchor(true);
          return;
        }
        // Tab settles the row it is on; from anywhere else in the menu region
        // it enters the list. A focused control that is not a row (a retry
        // button inside an error strip) and a list with no enabled row keep the
        // browser's traversal instead of being swallowed.
        if (insideList && !inSearch && !onClearSearch) {
          if (focused instanceof Element && isMenuItemRole(focused.getAttribute("role"))) {
            e.preventDefault();
            selectingWithTab.current = true;
            try {
              (focused as HTMLElement).click();
            } finally {
              selectingWithTab.current = false;
            }
          }
          return;
        }
        const row = list.querySelector<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR);
        if (row === null) {
          if (inSearch || onClearSearch) {
            e.preventDefault();
            searchRef.current?.focus();
          }
          return;
        }
        e.preventDefault();
        row.focus();
        walkIndex.current = 0;
        return;
      }
      // ArrowLeft leaves a submenu card (or closes an open one from its parent
      // row); ArrowRight enters a submenu parent row's card. Phone rows toggle
      // in place with click/tap instead.
      const submenuCard =
        focused instanceof Element ? focused.closest("[data-menu-submenu-card]") : null;
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !phoneView) {
        const list = listRef.current;
        if (list === null || !anchored) return;
        if (e.key === "ArrowLeft") {
          if (submenuCard !== null && list.contains(submenuCard)) {
            e.preventDefault();
            const submenuId =
              submenuCard.closest("[data-menu-submenu-id]")?.getAttribute("data-menu-submenu-id") ??
              openSubmenuIdRef.current;
            setOpenSubmenuId(null);
            if (submenuId !== null) focusSubmenuParent(list, submenuId);
            return;
          }
          if (
            focused instanceof HTMLButtonElement &&
            focused.getAttribute("aria-haspopup") === "menu" &&
            focused.getAttribute("aria-expanded") === "true"
          ) {
            e.preventDefault();
            setOpenSubmenuId(null);
          }
          return;
        }
        const menuContainer = hasSearch ? searchRowsRef.current : list;
        if (
          !(focused instanceof HTMLButtonElement) ||
          focused.getAttribute("aria-haspopup") !== "menu" ||
          focused.closest('[role="menu"]') !== menuContainer
        )
          return;
        const wrapper = focused.closest("[data-menu-submenu-id]");
        const submenuId = wrapper?.getAttribute("data-menu-submenu-id") ?? null;
        if (submenuId === null) return;
        e.preventDefault();
        // A component submenu card stays mounted while collapsed, so check the
        // real expanded state instead of treating any DOM row as enterable.
        const expanded = openSubmenuIdRef.current === submenuId;
        const card = wrapper?.querySelector<HTMLElement>("[data-menu-submenu-card]") ?? null;
        const cardVisible =
          expanded &&
          card !== null &&
          card.getAttribute("data-menu-submenu-collapsed") === null &&
          card.getAttribute("data-leaving") === null &&
          card.style.visibility !== "hidden";
        if (cardVisible) {
          const first = card.querySelector<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR);
          if (first !== null) {
            focusWithoutRing(first);
            return;
          }
        }
        // Open first; the card consumes the focus request once it is visible
        // (after placement resolves for a component card, or on mount for data).
        focusRequestRef.current = submenuId;
        if (!expanded) setOpenSubmenuId(submenuId);
        return;
      }
      // Arrows walk the list whether or not the menu focused its first item on
      // open, so `autoFocus` chooses only that entry behavior. A keyboard still
      // on the anchor enters at the end the step comes from — unless it already
      // walked, in which case the walk resumes where it left off. The walk resumes
      // from where it last put focus, not from `document.activeElement`: a row
      // that refused focus (a hidden portal frame, a detached node) would
      // otherwise re-enter at the near end on every press and the walk would
      // alternate between two rows. Inside an open submenu card the walk stays
      // within that card.
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      if (inSearch && (e.key === "Home" || e.key === "End")) return;
      const list = listRef.current;
      if (list === null || !anchored) return;
      const inSubmenuCard = submenuCard !== null && list.contains(submenuCard);
      const scope: HTMLElement = inSubmenuCard ? (submenuCard as HTMLElement) : list;
      const buttons = Array.from(
        scope.querySelectorAll<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR),
      ).filter(
        (button) =>
          inSubmenuCard ||
          (button.closest("[data-menu-submenu-component]") === null &&
            button.closest("[data-menu-submenu-collapsed]") === null),
      );
      if (buttons.length === 0) return;
      const index = buttons.indexOf(focused as HTMLButtonElement);
      const from =
        index >= 0
          ? index
          : inSearch || onClearSearch
            ? null
            : inSubmenuCard
              ? null
              : walkIndex.current;
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? buttons.length - 1
            : from === null
              ? e.key === "ArrowDown"
                ? 0
                : buttons.length - 1
              : (from + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      e.preventDefault();
      if (!inSubmenuCard) walkIndex.current = next;
      buttons[next]?.focus();
    };
    // A pointerdown inside a cross-origin iframe (a sandboxed HTML preview)
    // never reaches this document; the focus move it causes blurs the window
    // instead. Only that case closes: an app or tab switch leaves the
    // document's focus where it was, so activeElement is not an iframe.
    const onWindowBlur = () => {
      if (document.activeElement instanceof HTMLIFrameElement) onCloseRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown);
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onKeyDown(event);
    };
    const onOtherKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") onKeyDown(event);
    };
    document.addEventListener("keydown", onOtherKey);
    document.addEventListener("keydown", onEscape, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      composition.dispose();
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onOtherKey);
      document.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [open, autoFocus, hasSearch, hasSearchClear, phoneView, focusReturnTarget]);

  // Opening a floating menu dismisses any other open floating menu, while
  // preserving a parent menu when a nested trigger opens from inside its card.
  useEffect(() => {
    if (!open || phoneView) return;
    const token = menuTokenRef.current;
    announceMenuOpen(token, rootRef.current ?? focusReturnTarget ?? null);
    return subscribeMenuOpen(token, (otherTrigger) => {
      if (otherTrigger !== null && listRef.current?.contains(otherTrigger) === true) return;
      onCloseRef.current();
    });
  }, [open, phoneView, focusReturnTarget]);

  // A close from selection/Escape/outside click outruns a pending grace close;
  // left armed it would shut a list reopened inside the grace window. Its own
  // effect, not the listener effect above: that one re-runs when search or
  // focus options change and would cancel the grace mid-transit.
  useEffect(() => {
    if (!open) cancelClose();
  }, [open, cancelClose]);

  // Data-driven submenu cards are absolutely positioned outside the list box;
  // the scroll clip would crop them, so only menus without data submenus leave
  // the height cap off. Component submenu cards are fixed-positioned and do
  // not need this exception.
  const scrollable = !items.some(
    (entry) =>
      !isSeparator(entry) &&
      !isLabel(entry) &&
      entry.submenu !== undefined &&
      entry.submenu.length > 0,
  );

  const renderEntry = (entry: MenuEntry) => {
    if (isSeparator(entry)) {
      return <div key={entry.id} className={css.separator} role="separator" />;
    }
    if (isLabel(entry)) {
      return (
        <div key={entry.id} className={css.label} role="presentation">
          {entry.text}
        </div>
      );
    }
    const hasSub = entry.submenu !== undefined && entry.submenu.length > 0;
    const subOpen = hasSub && openSubmenuId === entry.id;
    const selected = entry.id === selectedId || selectedIds?.includes(entry.id) === true;
    const role = entry.role ?? "menuitem";
    const checkable = role === "menuitemcheckbox" || role === "menuitemradio";
    return (
      <div
        key={entry.id}
        className={css.itemWrap}
        data-menu-submenu-id={hasSub ? entry.id : undefined}
        onMouseEnter={
          hasSub && !phoneView
            ? () => {
                setOpenSubmenuId(entry.id);
              }
            : undefined
        }
        onMouseLeave={
          !phoneView
            ? () => {
                if (openSubmenuIdRef.current !== null) setOpenSubmenuId(null);
              }
            : undefined
        }
      >
        <button
          type="button"
          role={role}
          className={clsx(
            css.item,
            selected && (selection === "fill" ? css.selectedFill : css.selected),
            entry.danger === true && css.danger,
          )}
          data-danger={entry.danger === true ? "" : undefined}
          disabled={entry.disabled}
          aria-checked={checkable ? selected : undefined}
          aria-keyshortcuts={entry.shortcut?.aria}
          aria-haspopup={hasSub ? "menu" : undefined}
          aria-expanded={hasSub ? subOpen : undefined}
          onFocus={
            hasSub && !phoneView
              ? () => {
                  if (suppressSubmenuFocusRef.current === entry.id) {
                    suppressSubmenuFocusRef.current = null;
                    return;
                  }
                  setOpenSubmenuId(entry.id);
                }
              : undefined
          }
          onClick={() => {
            if (menuLeaving) return;
            if (hasSub) {
              setOpenSubmenuId((current) => (phoneView && current === entry.id ? null : entry.id));
              return;
            }
            onSelect?.(entry.id);
          }}
        >
          {entry.icon !== undefined && <span className={css.itemIcon}>{entry.icon}</span>}
          <span className={css.itemLabel}>{entry.label}</span>
          {entry.value !== undefined && <span className={css.itemValue}>{entry.value}</span>}
          {entry.shortcut !== undefined && (
            <span aria-hidden="true" className={css.shortcut}>
              <ShortcutKeys keys={entry.shortcut.keys} className={css.shortcutKeys} />
            </span>
          )}
          {hasSub && (
            <IconChevronRightOutlineRegular
              className={clsx(css.submenuChevron, subOpen && css.submenuChevronOpen)}
              aria-hidden="true"
            />
          )}
          {/* Selection marker is a trailing check (figma .Menu_cell) unless the fill mode carries it. */}
          {!hasSub && selected && selection === "check" && (
            <IconCheckOutlineRegular className={css.check} />
          )}
        </button>
        {hasSub && entry.submenu !== undefined && (
          <DataMenuSubmenu
            id={entry.id}
            focusRequestRef={focusRequestRef}
            open={subOpen}
            items={entry.submenu}
            compact={compact}
            dense={dense}
            phoneView={phoneView}
            side={effectiveSide}
            selectedId={selectedId}
            selectedIds={selectedIds}
            selection={selection}
            onSelect={onSelect}
            onAfterSelect={refocusAfterSelection}
          />
        )}
      </div>
    );
  };

  // Submenu exclusivity is decided from the list's own bubble, by DOM:
  // reaching a top-level row that is not a submenu parent — by pointer or by
  // focus, data row or component row — closes the open card. A parent opens
  // its card in its own handlers; rows inside the card are not top-level rows.
  const collapseSubmenuFrom = (e: SyntheticEvent<HTMLDivElement>): void => {
    const row = e.target instanceof Element ? e.target.closest(MENU_ITEM_SELECTOR) : null;
    if (row === null || row.getAttribute("aria-haspopup") === "menu") return;
    const menuContainer = hasSearch ? searchRowsRef.current : e.currentTarget;
    if (row.closest('[role="menu"]') !== menuContainer) return;
    if (openSubmenuIdRef.current !== null) setOpenSubmenuId(null);
  };

  const updateSearch = (value: string): void => {
    if (viewportRef.current !== null) viewportRef.current.scrollTop = 0;
    search?.onChange(value);
  };

  const showList = phoneView ? open : floatingMounted;
  const effectivePlacement = menuLeaving ? lastPlacementRef.current : fixedPlacement;
  const effectiveSide = effectivePlacement?.side ?? resolvedSide;
  const effectivePositioned = menuLeaving
    ? effectivePlacement !== null || !anchoredPortal
    : positioned;

  const menuContextValue: MenuContextValue = {
    openSubmenuId,
    setOpenSubmenuId: (next) => {
      setOpenSubmenuId(next);
    },
    phoneView,
    menuLeaving,
    side: effectiveSide,
    anchoredPlacement: fixedPlacement,
    compact,
    dense,
    focusRequestRef,
    suppressSubmenuFocusRef,
    onAfterSelect: refocusAfterSelection,
  };

  const rows = (
    <>
      <SlidingListHighlight
        ref={viewportRef}
        className={css.viewport}
        role="presentation"
        itemSelector={MAIN_SLIDE_ITEM_SELECTOR}
        indicatorClassName={css.slideIndicator}
        disabled={!slidingHighlight || phoneView || menuLeaving}
      >
        {phoneView && phoneSidebarDetails}
        {items.map(renderEntry)}
        {children}
      </SlidingListHighlight>
      {footer !== undefined && footer.length > 0 && (
        <SlidingListHighlight
          className={css.footer}
          role="presentation"
          itemSelector={MAIN_SLIDE_ITEM_SELECTOR}
          indicatorClassName={css.slideIndicator}
          disabled={!slidingHighlight || phoneView || menuLeaving}
        >
          {footer.map(renderEntry)}
        </SlidingListHighlight>
      )}
    </>
  );

  // Portal lists render hidden until placed: the placement effect measures
  // this pre-render in the same commit, so the first painted frame is
  // already at the final position (with getAnchorRect returning null the
  // list simply stays hidden).
  const list = showList && (
    <MenuSurface
      compact={compact}
      leaving={menuLeaving}
      ref={listRef}
      className={clsx(
        css.list,
        listClassName,
        dense && css.denseList,
        compact && css.compactList,
        scrollable && css.scrollable,
        anchoredPortal && css.portal,
        side === "top" && !portal && css.sideTop,
        align === "end" && !portal && css.alignEnd,
        phoneView && css.phoneList,
      )}
      style={anchoredPortal ? (effectivePlacement?.style ?? MEASURE_STYLE) : undefined}
      role={hasSearch ? undefined : "menu"}
      data-menu-popup={hasSearch ? "" : undefined}
      data-side={effectiveSide}
      data-align={align}
      data-placed={effectivePositioned ? "true" : undefined}
      // React portals bubble synthetic events through the REACT tree: without
      // this stop, an item click re-fires the anchor row's own onClick
      // (open/toggle) after onSelect. The same bubble is where every row's
      // activation lands — data rows and component rows alike — so the
      // post-selection focus return is decided once here, after the row's
      // own handler ran; a submenu parent only opened its card.
      onClick={(e) => {
        if (menuLeaving) return;
        e.stopPropagation();
        const row = e.target instanceof Element ? e.target.closest(MENU_ITEM_SELECTOR) : null;
        if (row !== null && row.getAttribute("aria-haspopup") !== "menu") refocusAfterSelection();
      }}
      onMouseOver={menuLeaving ? undefined : collapseSubmenuFrom}
      onFocus={menuLeaving ? undefined : collapseSubmenuFrom}
    >
      <MenuContext.Provider value={menuContextValue}>
        {search === undefined ? (
          rows
        ) : (
          <>
            <SearchField
              inputRef={searchRef}
              rootRef={searchFieldRef}
              className={css.search}
              role="searchbox"
              aria-label={search.label}
              placeholder={search.label}
              value={search.value}
              onChange={updateSearch}
              clearLabel={search.clearLabel}
              onClear={() => {
                updateSearch("");
                searchRef.current?.focus({ preventScroll: true });
              }}
            />
            {search.emptyMessage !== undefined && items.length === 0 && (
              <div role="status" className={css.searchStatus}>
                {search.emptyMessage}
              </div>
            )}
            <div
              ref={searchRowsRef}
              className={css.searchRows}
              role={items.length > 0 || children != null || !!footer?.length ? "menu" : undefined}
            >
              {rows}
            </div>
          </>
        )}
      </MenuContext.Provider>
    </MenuSurface>
  );

  const portalContainer = usePortalContainer();
  if (anchoredPortal && anchor === null && getAnchorRect !== undefined) {
    return showList ? createPortal(list, portalContainer) : null;
  }

  // Pointer-leave dismissal watches the WRAPPER, not the list: React's
  // enter/leave traversal runs over the React tree, so trigger and portaled
  // list are one region here. Aiming back at the trigger, or crossing the 4px
  // gap between them, therefore never counts as leaving.
  return (
    <span
      ref={rootRef}
      className={clsx(css.root, className)}
      onPointerEnter={closeOnPointerLeave ? cancelClose : undefined}
      onPointerLeave={
        closeOnPointerLeave
          ? () => {
              if (open) armClose();
            }
          : undefined
      }
    >
      {anchor}
      {phoneView
        ? open && (
            <PhoneSidebarView
              title={phoneSidebarTitle!}
              onBack={onClose}
              footerBackLabel={phoneSidebarFooterBackLabel}
            >
              {list}
            </PhoneSidebarView>
          )
        : portal
          ? list !== false && createPortal(list, portalContainer)
          : list}
    </span>
  );
}
