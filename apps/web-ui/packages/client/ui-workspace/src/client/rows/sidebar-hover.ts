/** Pure hit-test helper for recovering sidebar row hover under a stationary pointer. */

export interface HoverPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Re-hit-tests the row currently resting under a stationary hover pointer after
 * a list mutation or FLIP settle, ignoring empty placeholders, overlays outside
 * the list, and rows that are still animating.
 */
export function resolveHoveredRowAtPoint(
  list: HTMLElement | null,
  point: HoverPoint | null,
  movements: ReadonlyMap<HTMLElement, Animation>,
): HTMLElement | null {
  if (list === null || point === null || typeof document.elementFromPoint !== "function") {
    return null;
  }
  const hit = document.elementFromPoint(point.x, point.y);
  if (hit === null || !list.contains(hit)) return null;
  const row = hit.closest<HTMLElement>("[data-row-key]");
  if (row === null || !list.contains(row)) return null;
  const key = row.dataset.rowKey;
  if (key === undefined || key === "empty" || key.startsWith("empty:")) return null;
  if (movements.has(row)) return null;
  return row;
}
