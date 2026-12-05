/**
 * Per-browser choice of which global navigation rows (panel rows and primary
 * actions below New Session) stay in the sidebar. Hidden entries keep their
 * registrations, so their pages stay reachable from other entry points (the
 * plugin center, Settings); only the sidebar row is dropped.
 */
import { useCallback, useEffect } from "react";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { Menu } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarNavigationEntry } from "./contract/slots.ts";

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

/** Shared reactive store backing sidebar filtering, Settings rows, and desktop context menu. */
export interface NavigationVisibilityStore {
  readonly store: ObservableSnapshot<ReadonlySet<string>>;
  toggle: (id: string) => void;
  setVisible: (id: string, visible: boolean) => void;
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
    syncFromStorage: () => {
      const next = new Set(readHiddenEntries());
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

  useEffect(() => {
    if (!open) return;
    const onScroll = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest('[role="menu"]') !== null) {
        return;
      }
      onClose();
    };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <Menu
      open={open}
      portal
      anchor={null}
      align="start"
      autoFocus
      getAnchorRect={getAnchorRect}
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
