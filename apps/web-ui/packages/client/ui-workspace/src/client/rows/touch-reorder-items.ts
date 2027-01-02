/** Which parts of the sidebar move together in a touch reorder, and what they can pass. */
import type { TouchReorderItem, TouchReorderItems } from "./touch-reorder-lift.ts";

/** Thread rows, each with the delegated Threads unfolded under it. */
export function touchThreadItems(source: string, rows: readonly HTMLElement[]): TouchReorderItems {
  return {
    source,
    items: rows.map((row) => ({
      id: row.dataset.rowKey!.slice("session:".length),
      element: row.closest<HTMLElement>("[data-thread-branch]") ?? row,
    })),
  };
}

function siblingItems(
  pressed: HTMLElement,
  attribute: "sidebarGroup" | "sidebarOrderBlock",
  selector: string,
  canPass: (id: string) => boolean,
): TouchReorderItems | null {
  const held = pressed.closest<HTMLElement>(selector);
  const source = held?.dataset[attribute];
  if (held === null || held.parentElement === null || source === undefined) return null;
  const items: TouchReorderItem[] = [];
  for (const element of held.parentElement.children) {
    if (!(element instanceof HTMLElement) || element.offsetHeight === 0) continue;
    const id = element.dataset[attribute];
    if (id !== undefined && (element === held || canPass(id))) items.push({ id, element });
  }
  return { source, items };
}

/** Workspaces listed next to the pressed one, each with its Threads. */
export function touchWorkspaceItems(
  pressed: HTMLElement,
  canPass: (id: string) => boolean,
): TouchReorderItems | null {
  return siblingItems(pressed, "sidebarGroup", "[data-sidebar-group]", canPass);
}

/** Top-level sidebar sections. */
export function touchSectionItems(pressed: HTMLElement): TouchReorderItems | null {
  return siblingItems(pressed, "sidebarOrderBlock", "[data-sidebar-order-block]", () => true);
}
