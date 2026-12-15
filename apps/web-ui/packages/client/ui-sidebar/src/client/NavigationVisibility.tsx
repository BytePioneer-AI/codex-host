/**
 * Per-browser choice of which global navigation rows (panel rows and primary
 * actions below New Session) stay in the sidebar. Hidden entries keep their
 * registrations, so their pages stay reachable from other entry points (the
 * plugin center, Settings); only the sidebar row is dropped.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { Menu } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarNavigationEntry } from "./contract/slots.ts";
import sidebarCss from "./SidebarRoot.module.css";

/** localStorage key holding the JSON array of hidden entry ids. */
export const HIDDEN_ENTRIES_STORAGE_KEY = "codexhost.sidebar.hiddenEntries";

function readHiddenEntries(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(HIDDEN_ENTRIES_STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeHiddenEntries(hidden: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(HIDDEN_ENTRIES_STORAGE_KEY, JSON.stringify([...hidden]));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * New Session stays mounted when every other global row is hidden, so a menu
 * opened from a row that then disappears still has a control to return to.
 */
function sidebarNewSessionButton(): HTMLElement | undefined {
  const className = sidebarCss.newSession;
  if (className === undefined || className === "") return undefined;
  const button = document.querySelector<HTMLButtonElement>(
    `[data-cx-region="sidebar"] button.${CSS.escape(className)}`,
  );
  if (button === null || button.matches(":disabled")) return undefined;
  return button;
}

function focusTargetBeforeMenu(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (active === document.body || active === document.documentElement) return null;
  if (active.closest('[role="menu"]') !== null) return null;
  return active;
}

function resolveUsableFocusTarget(element: HTMLElement | null): HTMLElement | undefined {
  return element !== null && element.isConnected && !element.matches(":disabled")
    ? element
    : undefined;
}

/** Shared reactive store backing sidebar filtering, Settings rows, and desktop context menu. */
export interface NavigationVisibilityStore {
  readonly store: ObservableSnapshot<ReadonlySet<string>>;
  toggle: (id: string) => void;
  setVisible: (id: string, visible: boolean) => void;
  reset: () => void;
  syncFromStorage: () => void;
}

/**
 * Create the browser-local store for hidden sidebar navigation entry ids.
 * @returns reactive store and mutation helpers.
 */
export function createNavigationVisibilityStore(): NavigationVisibilityStore {
  const store = createSnapshotStore<ReadonlySet<string>>(new Set(readHiddenEntries()));

  const update = (next: Set<string>): void => {
    if (setsEqual(store.getSnapshot(), next)) return;
    writeHiddenEntries(next);
    store.set(next);
  };

  return {
    store,
    toggle: (id) => {
      const next = new Set(store.getSnapshot());
      if (!next.delete(id)) next.add(id);
      update(next);
    },
    setVisible: (id, visible) => {
      const next = new Set(store.getSnapshot());
      if (visible) next.delete(id);
      else next.add(id);
      update(next);
    },
    reset: () => {
      update(new Set());
    },
    syncFromStorage: () => {
      const next = new Set(readHiddenEntries());
      if (!setsEqual(store.getSnapshot(), next)) {
        store.set(next);
      }
    },
  };
}

const HOVER_PEEK_MENU_ITEM_ID = "__codexhost_sidebar_hover_peek__";

export interface HoverPeekMenuToggle {
  readonly enabled: boolean;
  readonly label: string;
  readonly onToggle: () => void;
}

/**
 * Desktop right-click menu anchored at the pointer coordinate: lists every
 * registered global navigation entry with checkmarks and stays open while
 * toggling. Dismisses on Escape, outside click, or non-menu scroll.
 */
export function NavigationVisibilityContextMenu({
  point,
  entries,
  hidden,
  onToggle,
  onClose,
  heading,
  hoverPeek,
}: {
  point: DOMRect | null;
  entries: readonly SidebarNavigationEntry[];
  hidden: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onClose: () => void;
  heading: string;
  hoverPeek?: HoverPeekMenuToggle;
}) {
  const open = point !== null && (entries.length > 0 || hoverPeek !== undefined);
  const getAnchorRect = useCallback(() => point, [point]);
  /**
   * Captured once per open. `null` means "not captured yet"; an object with
   * `element: null` means the page had no control focused when the menu opened.
   */
  const focusBeforeOpenRef = useRef<{ element: HTMLElement | null } | null>(null);
  const [focusReturnTarget, setFocusReturnTarget] = useState<HTMLElement | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const onScroll = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest('[role="menu"]') !== null) {
        return;
      }
      const active = document.activeElement;
      if (active instanceof Element && active.closest('[role="menu"]') !== null) {
        focusReturnTarget?.focus({ preventScroll: true });
      }
      onClose();
    };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, onClose, focusReturnTarget]);

  // This menu is a portaled list with no anchor, so Menu never mounts rootRef
  // and its triggerRef stays empty. Remember the control that had focus, and
  // if hiding that entry unmounts it, return to New Session instead.
  useLayoutEffect(() => {
    if (!open) {
      focusBeforeOpenRef.current = null;
      setFocusReturnTarget(undefined);
      return;
    }
    if (focusBeforeOpenRef.current === null) {
      focusBeforeOpenRef.current = { element: focusTargetBeforeMenu() };
    }
    const captured = focusBeforeOpenRef.current.element;
    const capturedEntryId = captured
      ?.closest("[data-sidebar-entry]")
      ?.getAttribute("data-sidebar-entry");
    const hiddenEntry =
      capturedEntryId !== undefined && capturedEntryId !== null && hidden.has(capturedEntryId);
    const usable = hiddenEntry ? undefined : resolveUsableFocusTarget(captured);
    setFocusReturnTarget(usable ?? sidebarNewSessionButton());
  }, [open, entries, hidden]);

  if (!open) return null;

  const items = [
    ...(entries.length > 0
      ? [
          { type: "label" as const, id: "heading", text: heading },
          ...entries.map(({ id, label }) => ({ id, label })),
        ]
      : []),
    ...(hoverPeek !== undefined
      ? [
          ...(entries.length > 0
            ? [{ type: "separator" as const, id: "hover-peek-separator" }]
            : []),
          { id: HOVER_PEEK_MENU_ITEM_ID, label: hoverPeek.label },
        ]
      : []),
  ];

  const selectedIds = [
    ...entries.filter(({ id }) => !hidden.has(id)).map(({ id }) => id),
    ...(hoverPeek?.enabled === true ? [HOVER_PEEK_MENU_ITEM_ID] : []),
  ];

  return (
    <Menu
      open={open}
      portal
      anchor={null}
      align="start"
      autoFocus
      getAnchorRect={getAnchorRect}
      focusReturnTarget={focusReturnTarget}
      items={items}
      selectedIds={selectedIds}
      selection="check"
      onSelect={(id) => {
        if (id === HOVER_PEEK_MENU_ITEM_ID) {
          hoverPeek?.onToggle();
          return;
        }
        onToggle(id);
      }}
      onClose={onClose}
    />
  );
}

/**
 * Compact desktop context menu for the sidebar collapse/expand button, offering
 * the persisted Hover Peek checkmark toggle.
 */
export function SidebarPeekContextMenu({
  point,
  enabled,
  label,
  onToggle,
  onClose,
}: {
  point: DOMRect | null;
  enabled: boolean;
  label: string;
  onToggle: () => void;
  onClose: () => void;
}) {
  const open = point !== null;
  const getAnchorRect = useCallback(() => point, [point]);
  const focusBeforeOpenRef = useRef<{ element: HTMLElement | null } | null>(null);
  const [focusReturnTarget, setFocusReturnTarget] = useState<HTMLElement | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open) {
      focusBeforeOpenRef.current = null;
      setFocusReturnTarget(undefined);
      return;
    }
    if (focusBeforeOpenRef.current === null) {
      focusBeforeOpenRef.current = { element: focusTargetBeforeMenu() };
    }
    setFocusReturnTarget(resolveUsableFocusTarget(focusBeforeOpenRef.current.element));
  }, [open]);

  return (
    <Menu
      open={open}
      portal
      anchor={null}
      align="start"
      autoFocus
      getAnchorRect={getAnchorRect}
      focusReturnTarget={focusReturnTarget}
      items={[{ id: HOVER_PEEK_MENU_ITEM_ID, label }]}
      selectedIds={enabled ? [HOVER_PEEK_MENU_ITEM_ID] : []}
      selection="check"
      onSelect={() => {
        onToggle();
        onClose();
      }}
      onClose={onClose}
    />
  );
}
