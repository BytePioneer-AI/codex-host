/**
 * Per-browser order and visibility of global navigation rows (panel rows and primary
 * actions below New Session). Hidden entries keep their
 * registrations, so their pages stay reachable from other entry points (the
 * plugin center, Settings); only the sidebar row is dropped.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { Menu } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarNavigationEntry, SidebarPanelMetadata } from "./contract/slots.ts";
import sidebarCss from "./SidebarRoot.module.css";

/** localStorage key holding the JSON array of hidden entry ids. */
export const HIDDEN_ENTRIES_STORAGE_KEY = "codexhost.sidebar.hiddenEntries";

export const ENTRY_ORDER_STORAGE_KEY = "codexhost.sidebar.entryOrder";

/** Unranked registrations follow saved entries in their original slot order. */
export function orderedNavigation(
  panels: readonly SidebarPanelMetadata[],
  actions: readonly SidebarNavigationEntry[],
  order: readonly string[],
) {
  const entries = [
    ...panels.map((entry) => ({ ...entry, kind: "panel" as const })),
    ...actions.map((entry) => ({ ...entry, kind: "action" as const })),
  ];
  if (order.length === 0) return entries;
  const rank = new Map(order.map((id, index) => [id, index]));
  return entries.sort(
    (a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length),
  );
}

function readIds(key: string): readonly string[] {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeIds(key: string, ids: readonly string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(ids));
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

/** Shared reactive store backing sidebar filtering, Settings rows, and desktop context menu. */
export interface NavigationVisibilityStore {
  readonly store: ObservableSnapshot<ReadonlySet<string>>;
  readonly order: ObservableSnapshot<readonly string[]>;
  setOrder: (ids: readonly string[]) => void;
  toggle: (id: string) => void;
  setVisible: (id: string, visible: boolean) => void;
  reset: () => void;
  syncFromStorage: (key: string | null) => void;
}

/**
 * Create the browser-local store for sidebar navigation preferences.
 * @returns reactive store and mutation helpers.
 */
export function createNavigationVisibilityStore(): NavigationVisibilityStore {
  const store = createSnapshotStore<ReadonlySet<string>>(
    new Set(readIds(HIDDEN_ENTRIES_STORAGE_KEY)),
  );

  const order = createSnapshotStore(readIds(ENTRY_ORDER_STORAGE_KEY));
  const setOrder = (ids: readonly string[]): void => {
    writeIds(ENTRY_ORDER_STORAGE_KEY, ids);
    order.set(ids);
  };

  const update = (next: Set<string>): void => {
    if (setsEqual(store.getSnapshot(), next)) return;
    writeIds(HIDDEN_ENTRIES_STORAGE_KEY, [...next]);
    store.set(next);
  };

  return {
    store,
    order,
    setOrder,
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
      setOrder([]);
    },
    syncFromStorage: (key) => {
      if (key === null || key === ENTRY_ORDER_STORAGE_KEY)
        order.set(readIds(ENTRY_ORDER_STORAGE_KEY));
      if (key !== null && key !== HIDDEN_ENTRIES_STORAGE_KEY) return;
      const next = new Set(readIds(HIDDEN_ENTRIES_STORAGE_KEY));
      if (!setsEqual(store.getSnapshot(), next)) {
        store.set(next);
      }
    },
  };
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
}: {
  point: DOMRect | null;
  entries: readonly SidebarNavigationEntry[];
  hidden: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onClose: () => void;
  heading: string;
}) {
  const open = point !== null && entries.length > 0;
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
    const usable =
      captured !== null && !hiddenEntry && captured.isConnected && !captured.matches(":disabled");
    setFocusReturnTarget(usable ? captured : sidebarNewSessionButton());
  }, [open, entries, hidden]);

  if (!open) return null;

  return (
    <Menu
      open={open}
      portal
      anchor={null}
      align="start"
      autoFocus
      getAnchorRect={getAnchorRect}
      focusReturnTarget={focusReturnTarget}
      items={[
        { type: "label", id: "heading", text: heading },
        ...entries.map(({ id, label }) => ({ id, label })),
      ]}
      selectedIds={entries.filter(({ id }) => !hidden.has(id)).map(({ id }) => id)}
      selection="check"
      onSelect={onToggle}
      onClose={onClose}
    />
  );
}
