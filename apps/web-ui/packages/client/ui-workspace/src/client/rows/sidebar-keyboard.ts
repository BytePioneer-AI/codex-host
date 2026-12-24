import type { KeyboardEvent } from "react";
import { threadTreeRowKeyPrefix } from "../thread-tree.ts";

const rowSelector = "[data-row-key]";

function hasNavigableAttributes(row: HTMLElement): boolean {
  return !row.closest("[hidden], [inert]") && !row.matches(":disabled");
}

function isNavigableRow(row: HTMLElement): boolean {
  if (!hasNavigableAttributes(row)) return false;
  if (typeof row.checkVisibility === "function")
    return row.checkVisibility({ checkVisibilityCSS: true });

  // Older WebViews lack checkVisibility. Check styles without measuring row geometry.
  const { display, visibility } = getComputedStyle(row);
  if (display === "none" || display === "contents" || visibility !== "visible") return false;
  for (let parent = row.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.display === "none" || style.contentVisibility === "hidden") return false;
  }
  return true;
}

const pendingTabStopTrees = new WeakSet<HTMLElement>();

function hasLikelySidebarTabStop(tree: HTMLElement): boolean {
  const current = tree.querySelector<HTMLElement>(`${rowSelector}[tabindex="0"]`);
  return current !== null && hasNavigableAttributes(current);
}

/**
 * Assign an immediate fallback Tab entry using DOM attributes alone (no
 * `checkVisibility` / `getComputedStyle` style recalc during mount/commit).
 * The post-paint `syncSidebarTabStop` verifies CSS visibility afterwards.
 */
function seedSidebarTabStopWithoutStyleRecalc(tree: HTMLElement): void {
  const rows = [...tree.querySelectorAll<HTMLElement>(rowSelector)];
  const focused = document.activeElement?.closest<HTMLElement>(rowSelector);
  const entry =
    rows.find((row) => row === focused && hasNavigableAttributes(row)) ??
    rows.find(
      (row) => row.getAttribute("aria-selected") === "true" && hasNavigableAttributes(row),
    ) ??
    rows.find(hasNavigableAttributes);
  for (const row of rows) {
    const next = row === entry ? 0 : -1;
    if (!row.hasAttribute("tabindex") || row.tabIndex !== next) row.tabIndex = next;
  }
}

/**
 * Coalesce non-urgent tab-stop refreshes into a post-paint macrotask to avoid mid-frame style recalcs.
 * When the tree currently has no DOM-eligible tab stop (initial mount, search results mount,
 * or after the active entry row was removed), assign an attribute-only fallback immediately
 * without calling `checkVisibility()`, then verify CSS visibility after paint.
 */
export function scheduleSidebarTabStop(tree: HTMLElement | null): void {
  if (!tree) return;
  if (typeof requestAnimationFrame !== "function") {
    syncSidebarTabStop(tree);
    return;
  }
  if (!hasLikelySidebarTabStop(tree)) {
    seedSidebarTabStopWithoutStyleRecalc(tree);
  }
  if (pendingTabStopTrees.has(tree)) return;
  pendingTabStopTrees.add(tree);
  requestAnimationFrame(() => {
    setTimeout(() => {
      pendingTabStopTrees.delete(tree);
      if (tree.isConnected) syncSidebarTabStop(tree);
    }, 120);
  });
}

/** Move an initialized tree's Tab entry without checking visibility on unrelated rows. */
export function focusSidebarTabStop(tree: HTMLElement | null, target: EventTarget | null): void {
  if (!tree) return;
  const row = target instanceof Element ? target.closest<HTMLElement>(rowSelector) : null;
  if (row && tree.contains(row) && row.hasAttribute("tabindex") && isNavigableRow(row)) {
    const entries = tree.querySelectorAll<HTMLElement>(`${rowSelector}[tabindex="0"]`);
    if (entries.length === 1) {
      const previous = entries[0]!;
      if (previous !== row) previous.tabIndex = -1;
      if (row.tabIndex !== 0) row.tabIndex = 0;
      return;
    }
  }
  syncSidebarTabStop(tree);
}

/** One Tab entry per tree. Tab within a focused row still reaches its actions. */
export function syncSidebarTabStop(tree: HTMLElement | null): void {
  if (!tree) return;
  const rows = [...tree.querySelectorAll<HTMLElement>(rowSelector)];
  const focused = document.activeElement?.closest<HTMLElement>(rowSelector);
  const entry =
    rows.find((row) => row === focused && isNavigableRow(row)) ??
    rows.find((row) => row.getAttribute("aria-selected") === "true" && isNavigableRow(row)) ??
    rows.find(isNavigableRow);
  for (const row of rows) {
    const next = row === entry ? 0 : -1;
    if (!row.hasAttribute("tabindex") || row.tabIndex !== next) row.tabIndex = next;
  }
}

/** Focus movement does not select or read a Thread until Enter/Space activates it. */
export function navigateSidebar(event: KeyboardEvent<HTMLDivElement>): void {
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  )
    return;
  const tree = event.currentTarget;
  const row = event.target;
  // Menu buttons and portaled menu items own their keyboard behavior.
  if (!(row instanceof HTMLElement) || !row.matches(rowSelector) || !tree.contains(row)) return;
  const rows = [...tree.querySelectorAll<HTMLElement>(rowSelector)].filter(isNavigableRow);
  const index = rows.indexOf(row);
  if (index < 0) return;
  const groupRow = row.matches('[role="treeitem"][aria-expanded]');
  const toggle = row.querySelector<HTMLElement>("[data-thread-icon-toggle]");
  const fold = (): void => {
    if (toggle) toggle.click();
    else row.click();
  };
  let next: HTMLElement | undefined;
  switch (event.key) {
    case "ArrowDown":
      next = rows[index + 1];
      break;
    case "ArrowUp":
      next = rows[index - 1];
      break;
    case "Home":
      next = rows[0];
      break;
    case "End":
      next = rows.at(-1);
      break;
    case "ArrowRight":
      if (groupRow && row.getAttribute("aria-expanded") === "false") fold();
      else if (groupRow) next = rows[index + 1];
      break;
    case "ArrowLeft": {
      if (groupRow && row.getAttribute("aria-expanded") === "true") fold();
      else {
        const parent = row.dataset.threadParent;
        if (parent !== undefined) {
          // A tree's rows share one key prefix: `recent:`, `session:`, `linked:<group>:`,
          // or `<placement>-group:<roomId>:` / `group:<roomId>:`.
          const key = row.dataset.rowKey ?? "";
          const direct = rows.find((candidate) => candidate.dataset.rowKey === parent);
          if (direct) {
            next = direct;
            break;
          }
          const prefix = threadTreeRowKeyPrefix(key);
          next = rows.find((candidate) => candidate.dataset.rowKey === `${prefix}${parent}`);
          break;
        }
        let group = row.closest("[data-sidebar-group]");
        let heading = group?.querySelector<HTMLElement>('[data-row-key^="workspace:"]');
        if (heading === row) {
          group = group?.parentElement?.closest("[data-sidebar-group]") ?? null;
          heading = group?.querySelector<HTMLElement>('[data-row-key^="workspace:"]');
        }
        next = heading ?? undefined;
      }
      break;
    }
    case "Enter":
    case " ":
      row.click();
      break;
    default:
      return;
  }
  event.preventDefault();
  if (next) {
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
    syncSidebarTabStop(tree);
  }
}
