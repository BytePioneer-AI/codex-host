/** Browser-local order of the sidebar's top-level section blocks. */

/** The Recents projection rendered below the Workspaces section. */
export const RECENTS_SECTION_KEY = "recents";

/** Stable order key for one native custom section. */
export function nativeSectionOrderKey(sectionId: string): string {
  return `native-section:${sectionId}`;
}

/** One insertion point among the ordered section blocks. */
export interface SidebarSectionDrop {
  readonly key: string;
  readonly half: "before" | "after";
}

/**
 * Merge a saved block order with the current block catalog.
 * Saved keys that no longer exist are dropped; new keys are inserted next to
 * their default neighbors so adding or temporarily filtering a section does
 * not move the blocks the user already arranged.
 */
export function mergeSidebarSectionOrder(
  saved: readonly string[] | undefined,
  defaults: readonly string[],
): string[] {
  const known = new Set(defaults);
  const seen = new Set<string>();
  const order: string[] = [];
  for (const key of saved ?? []) {
    if (!known.has(key) || seen.has(key)) continue;
    seen.add(key);
    order.push(key);
  }
  for (let index = 0; index < defaults.length; index += 1) {
    const key = defaults[index];
    if (seen.has(key)) continue;
    let previousAt = -1;
    let nextAt = -1;
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      const position = order.indexOf(defaults[previous]);
      if (position === -1) continue;
      previousAt = position;
      break;
    }
    for (let next = index + 1; next < defaults.length; next += 1) {
      const position = order.indexOf(defaults[next]);
      if (position === -1) continue;
      nextAt = position;
      break;
    }
    const insertAt =
      previousAt === -1
        ? nextAt === -1
          ? order.length
          : nextAt
        : nextAt === -1 || previousAt > nextAt
          ? previousAt + 1
          : nextAt;
    order.splice(insertAt, 0, key);
    seen.add(key);
  }
  return order;
}

/**
 * Drop saved keys that left the catalog and duplicate entries.
 * `known` must be the full catalog, including blocks the current filter hides,
 * so a temporary hide keeps its saved position.
 * @returns the pruned order, or `null` when the saved order is already clean.
 */
export function pruneSidebarSectionOrder(
  saved: readonly string[],
  known: readonly string[],
): string[] | null {
  const knownSet = new Set(known);
  const seen = new Set<string>();
  const pruned = saved.filter((key) => {
    if (!knownSet.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return pruned.length === saved.length ? null : pruned;
}

/**
 * Move one block before or after another block.
 * @returns the next order, or `null` when the drop leaves the order unchanged.
 */
export function moveSidebarSection(
  order: readonly string[],
  source: string,
  target: string,
  half: "before" | "after",
): string[] | null {
  if (source === target) return null;
  const sourceIndex = order.indexOf(source);
  const targetIndex = order.indexOf(target);
  if (sourceIndex === -1 || targetIndex === -1) return null;
  const next = order.filter((key) => key !== source);
  let insertAt = next.indexOf(target);
  if (insertAt === -1) return null;
  if (half === "after") insertAt += 1;
  next.splice(insertAt, 0, source);
  return next.every((key, index) => key === order[index]) ? null : next;
}

/** Which edge of a section block a pointer is over. */
export function sidebarSectionDropHalf(
  rect: Pick<DOMRect, "top" | "height">,
  clientY: number,
): "before" | "after" {
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}
