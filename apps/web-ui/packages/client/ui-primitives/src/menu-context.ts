import { createContext, useContext } from "react";
import type { CSSProperties, MutableRefObject } from "react";

/** Shared submenu wiring handed from {@link Menu} to its component submenus. */
export interface MenuContextValue {
  /** Id of the currently open submenu at most one at a time, or null. */
  openSubmenuId: string | null;
  /** Open or close a submenu by id (the list keeps one open at a time). */
  setOpenSubmenuId: (next: string | null) => void;
  /** True when the primary menu is playing its exit animation (component submenus hide immediately). */
  menuLeaving: boolean;
  /** True when the menu is projected into the phone drawer's detail view. */
  phoneView: boolean;
  /** Resolved side of the primary menu card. */
  side: "bottom" | "top" | "right";
  /**
   * Resolved viewport placement of a portaled primary card; the object
   * identity changes only when its position actually moves, so submenu cards
   * can re-measure after the primary card has been placed.
   */
  anchoredPlacement: { style: CSSProperties; side: "bottom" | "top" | "right" } | null;
  compact: boolean;
  dense: boolean;
  /** Set by the keyboard handler before opening a submenu; the card consumes it to focus its first row. */
  focusRequestRef: MutableRefObject<string | null>;
  /** Submenu id whose parent row is receiving focus from a close-and-return; its onFocus skips reopening once. */
  suppressSubmenuFocusRef: MutableRefObject<string | null>;
  /** Post-selection focus return owned by the menu. */
  onAfterSelect: () => void;
}

/** Null outside a {@link Menu}. */
export const MenuContext = createContext<MenuContextValue | null>(null);

export function useMenuContext(): MenuContextValue | null {
  return useContext(MenuContext);
}

/** True for rows rendered inside a submenu card, so they stay out of the top list's highlight and arrow walk. */
export const MenuSubmenuItemContext = createContext(false);
