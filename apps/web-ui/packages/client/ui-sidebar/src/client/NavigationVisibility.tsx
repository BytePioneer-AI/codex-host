/**
 * Per-browser choice of which global navigation rows (panel rows and primary
 * actions below New Session) stay in the sidebar. Hidden entries keep their
 * registrations, so their pages stay reachable from other entry points (the
 * plugin center, Settings); only the sidebar row is dropped.
 */
import { useState } from "react";
import { IconSettingsOutlineRegular, Menu, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarNavigationEntry } from "./contract/slots.ts";
import css from "./SidebarRoot.module.css";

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

/**
 * Persisted hidden-entry ids plus a toggle.
 * @returns the hidden id set and a function flipping one id.
 */
export function useHiddenEntries(): [ReadonlySet<string>, (id: string) => void] {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set(readHiddenEntries()));
  const toggle = (id: string): void => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      try {
        window.localStorage.setItem(HIDDEN_ENTRIES_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // Ignore storage errors in restricted environments.
      }
      return next;
    });
  };
  return [hidden, toggle];
}

/**
 * Settings button beside the panel-group chevron: a checked menu of every
 * navigation entry; selecting a row flips its visibility and keeps the menu open.
 */
export function NavigationVisibilityMenu({
  entries,
  hidden,
  onToggle,
  label,
  heading,
}: {
  entries: readonly SidebarNavigationEntry[];
  hidden: ReadonlySet<string>;
  onToggle: (id: string) => void;
  label: string;
  heading: string;
}) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  return (
    <Menu
      open={open}
      portal
      align="end"
      phoneSidebarTitle={heading}
      items={[
        { type: "label", id: "heading", text: heading },
        ...entries.map(({ id, label: entryLabel }) => ({ id, label: entryLabel })),
      ]}
      selectedIds={entries.filter(({ id }) => !hidden.has(id)).map(({ id }) => id)}
      selection="check"
      onSelect={onToggle}
      onClose={() => {
        setOpen(false);
      }}
      anchor={
        <Tooltip label={label} delayMs={350} side="right" disabled={open}>
          <button
            type="button"
            className={css.panelToggleBtn}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              setOpen((value) => !value);
            }}
          >
            <IconSettingsOutlineRegular size={14} />
          </button>
        </Tooltip>
      }
    />
  );
}
