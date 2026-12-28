/** Browser-local order of the sidebar's top-level section blocks. */

/** The Recents projection rendered below the Workspaces section. */
export const RECENTS_SECTION_KEY = "recents";

/** Marks an element whose mouse drag reorders its owning sidebar block. */
export const ORDER_HANDLE_SELECTOR = "[data-sidebar-order-handle]";

/**
 * Match every order handle under `root` to `draggable`. Only assign when the
 * value changes: resetting an active drag source cancels the browser drag on
 * dragstart's state update.
 */
export function syncOrderHandleDraggable(
  root: { querySelectorAll(selector: string): Iterable<{ draggable: boolean }> },
  draggable: boolean,
): void {
  for (const handle of root.querySelectorAll(ORDER_HANDLE_SELECTOR)) {
    if (handle.draggable !== draggable) handle.draggable = draggable;
  }
}

/** Prefix shared by every saved native custom-section order key. */
export const NATIVE_SECTION_ORDER_PREFIX = "native-section:";

/** Stable order key for one native custom section. */
export function nativeSectionOrderKey(sectionId: string): string {
  return `${NATIVE_SECTION_ORDER_PREFIX}${sectionId}`;
}

/** Whether a saved order key refers to a native custom section. */
export function isNativeSectionOrderKey(key: string): boolean {
  return key.startsWith(NATIVE_SECTION_ORDER_PREFIX);
}

/** One insertion point among the ordered section blocks. */
export interface SidebarSectionDrop {
  readonly key: string;
  readonly half: "before" | "after";
}

interface SectionOrderOptions {
  readonly keepNativeSections?: boolean;
}

/**
 * Merge a saved block order with the current block catalog.
 * New keys are inserted next to their default neighbors. Native keys outside
 * the catalog are retained while the Host has yet to confirm the catalog.
 */
export function mergeSidebarSectionOrder(
  saved: readonly string[] | undefined,
  defaults: readonly string[],
  options?: SectionOrderOptions,
): string[] {
  const order =
    saved === undefined ? [] : (pruneSidebarSectionOrder(saved, defaults, options) ?? [...saved]);
  const seen = new Set(order);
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
 * @param options.keepNativeSections - keep `native-section:*` keys even when `known`
 *   does not list them yet (the Host has not confirmed the custom-section catalog).
 * @returns the pruned order, or `null` when the saved order is already clean.
 */
export function pruneSidebarSectionOrder(
  saved: readonly string[],
  known: readonly string[],
  options?: SectionOrderOptions,
): string[] | null {
  const knownSet = new Set(known);
  const seen = new Set<string>();
  const keepNativeSections = options?.keepNativeSections === true;
  const pruned = saved.filter((key) => {
    if (seen.has(key)) return false;
    if (!knownSet.has(key) && !(keepNativeSections && isNativeSectionOrderKey(key))) return false;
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
  catalog?: readonly string[],
): string[] | null {
  if (source === target) return null;
  const known = catalog === undefined ? undefined : new Set(catalog);
  const movable = known === undefined ? order : order.filter((key) => known.has(key));
  if (!movable.includes(source)) return null;
  const next = movable.filter((key) => key !== source);
  let insertAt = next.indexOf(target);
  if (insertAt === -1) return null;
  if (half === "after") insertAt += 1;
  next.splice(insertAt, 0, source);
  if (next.every((key, index) => key === movable[index])) return null;
  if (known === undefined) return next;
  // Temporarily absent sections keep their slots in the saved order.
  let index = 0;
  return order.map((key) => (known.has(key) ? next[index++]! : key));
}

/** Keep drag state only while its source can still participate. */
export function activeSidebarSectionDrag<T extends { readonly source: string }>(
  drag: T | null,
  keys: readonly string[],
  enabled: boolean,
): T | null {
  return drag !== null && enabled && keys.includes(drag.source) ? drag : null;
}

/** Which edge of a section block a pointer is over. */
export function sidebarSectionDropHalf(
  rect: Pick<DOMRect, "top" | "height">,
  clientY: number,
): "before" | "after" {
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}
