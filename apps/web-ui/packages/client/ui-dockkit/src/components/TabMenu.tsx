/**
 * The per-tab context menu, opened by a secondary press on the chip. It carries
 * the float and close gestures plus whatever the embedder appends. A menu that
 * would hold no item at all renders no popup, so a secondary press on a chip
 * with nothing to offer shows nothing.
 * Presentational — it renders what its props supply and dismisses itself on
 * outside presses or an unmodified Escape, returning menu focus to its tab.
 *
 * It renders in a portal, positioned against the control that opened it. The tab
 * strip clips its overflow on purpose (so it never becomes a scroll container
 * that claims a drag), and a menu drawn inside the strip would be clipped with
 * it; a portal puts it above every clipping ancestor. React still bubbles the
 * portal's synthetic events through the strip, which is why the press guards
 * below remain necessary.
 */
import {
  focusWithoutRing,
  MenuSurface,
  observeComposition,
  topModal,
  useBackDismiss,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { Children, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import type { DockLabels } from "../contract/adapter.ts";
import css from "./dockkit.module.css";

/** Gap between the opening control and the menu, and the viewport margin kept clear. */
const MENU_GAP = 4;
const TAB_MENU_EXIT_MS = 140;
const ENABLED_MENU_ITEM = '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])';

/** What the menu offers, where it anchors, and how it closes. */
export interface TabMenuProps {
  /** Controlled open flag; defaults to true while mounted by a tab panel. */
  readonly open?: boolean | undefined;
  readonly labels: DockLabels;
  /** The control that opened the menu; the menu hangs below its left edge. */
  readonly anchor: HTMLElement;
  /** Pop the tab out into a floating panel; `undefined` omits the item. */
  readonly onFloat?: (() => void) | undefined;
  /** Close the tab; `undefined` removes the kit's item, leaving the extras only. */
  readonly onClose: (() => void) | undefined;
  readonly bulkActions: readonly {
    readonly id: string;
    readonly label: string;
    readonly disabled: boolean;
    readonly onSelect: () => void;
  }[];
  /** Fired as soon as dismissal begins, before the exit animation finishes. */
  readonly onCloseStart?: (() => void) | undefined;
  /** Dismiss without acting. */
  readonly onDismiss: () => void;
  /** Embedder items, rendered after the kit's own; absent means none. */
  readonly extras: ReactNode;
}

interface PlacedMenu {
  readonly style: CSSProperties;
  readonly side: "top" | "bottom";
  readonly align: "start" | "end";
}

/** Where the menu sits, or `undefined` before the first measurement. */
function placeMenu(anchor: HTMLElement, menu: HTMLElement): PlacedMenu {
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  // Below the control, aligned to its left edge; flipped to its right edge when
  // that would run off the viewport, as it does for the last tab in a column
  // against the window's right side.
  const flippedRight = rect.left + width + MENU_GAP > window.innerWidth;
  const left = flippedRight ? Math.max(MENU_GAP, rect.right - width) : rect.left;
  const flippedTop = rect.bottom + menu.offsetHeight + MENU_GAP > window.innerHeight;
  const top = flippedTop
    ? Math.max(MENU_GAP, rect.top - menu.offsetHeight - MENU_GAP)
    : rect.bottom + MENU_GAP;
  return {
    style: { top, left },
    side: flippedTop ? "top" : "bottom",
    align: flippedRight ? "end" : "start",
  };
}

/** The actions menu body, anchored to the control that opened it. */
export function TabMenu({
  open = true,
  labels,
  anchor,
  onFloat,
  onClose,
  bulkActions,
  onCloseStart,
  onDismiss,
  extras,
}: TabMenuProps): ReactNode {
  const self = useRef<HTMLDivElement | null>(null);
  const [placed, setPlaced] = useState<PlacedMenu | undefined>(undefined);
  const [closing, setClosing] = useState(false);
  const dismissedRef = useRef(false);
  const canFloat = onFloat !== undefined && labels.floatTab !== undefined;
  const hasItems =
    canFloat ||
    onClose !== undefined ||
    bulkActions.some((action) => !action.disabled) ||
    Children.toArray(extras).some((item) => item !== "");
  const activeOpen = open && hasItems && !closing;
  const { mounted, leaving } = usePresenceExit(activeOpen, TAB_MENU_EXIT_MS);

  useEffect(() => {
    setClosing(false);
    dismissedRef.current = false;
  }, [anchor, open]);

  useEffect(() => {
    if (!closing || mounted || dismissedRef.current) return;
    dismissedRef.current = true;
    onDismiss();
  }, [closing, mounted, onDismiss]);

  useLayoutEffect(() => {
    if (!hasItems) {
      if (!dismissedRef.current) {
        dismissedRef.current = true;
        onDismiss();
      }
      return;
    }
    if (!activeOpen || self.current === null) return;
    // An extension slot may mount an empty wrapper instead of an action.
    if (!self.current.querySelector(ENABLED_MENU_ITEM)) {
      if (!dismissedRef.current) {
        dismissedRef.current = true;
        onDismiss();
      }
      return;
    }
    const measured = placeMenu(anchor, self.current);
    setPlaced((previous) =>
      previous?.style.top === measured.style.top &&
      previous?.style.left === measured.style.left &&
      previous?.side === measured.side &&
      previous?.align === measured.align
        ? previous
        : measured,
    );
  }, [anchor, activeOpen, hasItems, onDismiss]);

  const requestDismiss = useCallback(
    (restoreFocus: boolean) => {
      if (restoreFocus && self.current?.contains(document.activeElement) === true) {
        focusWithoutRing(anchor);
      }
      setClosing(true);
      onCloseStart?.();
    },
    [anchor, onCloseStart],
  );

  const dismissMenu = useCallback(() => {
    requestDismiss(true);
  }, [requestDismiss]);
  useBackDismiss(self, activeOpen && placed !== undefined, dismissMenu);

  useEffect(() => {
    if (!activeOpen || placed === undefined) return;
    self.current?.querySelector<HTMLElement>(ENABLED_MENU_ITEM)?.focus();
  }, [anchor, activeOpen, placed]);

  useEffect(() => {
    const menu = self.current;
    if (!activeOpen || menu === null) return undefined;
    const document = menu.ownerDocument;
    const composition = observeComposition(document);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        composition.guards(event) ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        (event.shiftKey && event.key !== "Tab")
      )
        return;
      const top = topModal(document);
      if (top !== menu) return;
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        const items = [...menu.querySelectorAll<HTMLElement>(ENABLED_MENU_ITEM)];
        if (items.length === 0) return;
        const index = items.findIndex((item) => item === document.activeElement);
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End" || (event.key === "ArrowUp" && index < 0)
              ? items.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        event.preventDefault();
        items[next]?.focus();
        return;
      }
      if (event.key === "Tab") {
        // Start native tab navigation at the trigger, since the menu is portaled to the end of the page.
        if (menu.contains(document.activeElement)) anchor.focus({ preventScroll: true });
        dismissedRef.current = true;
        flushSync(onDismiss);
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (event.repeat) return;
      dismissMenu();
    };
    document.addEventListener("keydown", onKeyDown, true);
    // A press anywhere but inside the menu dismisses it; one with no element
    // target (dispatched to the window itself) counts as outside.
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      // Secondary press on the same anchor toggles immediately so contextmenu can reopen cleanly.
      if (event.button === 2 && event.target instanceof Node && anchor.contains(event.target)) {
        dismissedRef.current = true;
        onDismiss();
        return;
      }
      requestDismiss(false);
    };
    // Capture phase: a press on a tab chip starts a drag on its own handler,
    // so the menu must start leaving before that handler runs.
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      composition.dispose();
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [anchor, activeOpen, dismissMenu, onDismiss, requestDismiss]);

  if (!mounted) return null;
  return createPortal(
    <MenuSurface
      className={css.menu}
      ref={self}
      role="menu"
      data-dockkit-tab-menu
      animateSide={placed?.side ?? "bottom"}
      animateAlign={placed?.align ?? "start"}
      leaving={leaving}
      // Unplaced for one layout pass: measured, then positioned.
      style={placed?.style ?? { visibility: "hidden", top: 0, left: 0 }}
      // React bubbles a portal's events to its tab chip, so both halves of a
      // press must stop here: the press would otherwise start a tab drag and
      // capture the pointer, which retargets the release and swallows this
      // item's click; the click would otherwise also focus a tab the item may
      // have removed.
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
      }}
    >
      {canFloat && (
        <button
          type="button"
          role="menuitem"
          className={css.menuItem}
          data-dockkit-menu-float
          onClick={onFloat}
        >
          {labels.floatTab}
        </button>
      )}
      {onClose !== undefined && (
        <button
          type="button"
          role="menuitem"
          className={css.menuItem}
          data-dockkit-menu-close
          onClick={onClose}
        >
          {labels.closeTab}
        </button>
      )}
      {bulkActions.map((action) => (
        <button
          key={action.id}
          type="button"
          role="menuitem"
          className={css.menuItem}
          data-dockkit-menu-action={action.id}
          disabled={action.disabled}
          onClick={action.onSelect}
        >
          {action.label}
        </button>
      ))}
      {/* Embedder items last: the kit's own item is the same in every menu, so
          a reader looks for it in the same place every time. */}
      {extras}
    </MenuSurface>,
    document.body,
  );
}
