/** Shared composer drop-zone detection ensuring zero overlap between Split and Reference drops. */
import { isPointInsideRect } from "./state.ts";

/**
 * Locate the composer element inside a conversation pane or body container.
 * - Active phase: uses `[data-composer-seat]` so the full sticky composer footer acts as the reference target.
 * - Hero phase: uses `[data-composer-card]` so the empty canvas left/right of the centered card can still trigger split.
 */
export function findComposerZoneElement(scopeElement: HTMLElement): HTMLElement | null {
  const hero =
    scopeElement.matches('[data-phase="hero"], [data-content-phase="hero"]') ||
    scopeElement.querySelector('[data-phase="hero"], [data-content-phase="hero"]') !== null;
  if (hero) {
    return scopeElement.querySelector<HTMLElement>("[data-composer-card]");
  }
  return (
    scopeElement.querySelector<HTMLElement>("[data-composer-seat]") ??
    scopeElement.querySelector<HTMLElement>("[data-composer-card]")
  );
}

/**
 * Determine whether a drag event targets the Composer exclusion zone inside `scopeElement`.
 * Shared by both `ConversationPanel` (split drop) and `ThreadReferenceDropTarget` (composer reference drop)
 * so the two targets partition the pane cleanly with zero dead zones or overlapping overlays.
 */
export function isEventInComposerZone(
  event: Pick<DragEvent, "target" | "clientX" | "clientY">,
  scopeElement: HTMLElement,
): boolean {
  const composerEl = findComposerZoneElement(scopeElement);
  if (composerEl === null) return false;
  if (event.target instanceof Node && composerEl.contains(event.target)) {
    return true;
  }
  const rect = composerEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  return isPointInsideRect(event.clientX, event.clientY, rect, 2);
}
