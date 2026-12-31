/** Geometry and overlay-occlusion helpers for keeping native child Webviews behind app popups. */
import type { CodexhostShellHost } from "./bridge.ts";

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** Selectors covering modals, dialogs, menus, popovers, dropdowns, drawers, and overlays rendered above page content. */
export const OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  '[aria-modal="true"]',
  "[data-menu-popup]",
  "[data-drop-overlay]",
  "[data-hover-card]",
  "[data-selection-actions]",
  '[data-preview-floating-chat="expanded"]',
  '[data-download-tray="expanded"]',
  "#codexhost-post-mount-recovery",
  '[data-state="open"]',
  "[data-radix-popper-content-wrapper]",
  "dialog[open]",
].join(", ");

/** True when two non-empty rectangles overlap in viewport space. */
export function rectsIntersect(a: RectLike, b: RectLike): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
}

function isElementVisible(element: Element, win: Window | null): boolean {
  if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (win !== null && typeof win.getComputedStyle === "function") {
    const style = win.getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.opacity === "0"
    ) {
      return false;
    }
  }
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/**
 * True when the right-sidebar slot is currently connected, not inert/hidden,
 * and the hosting desktop window is visible.
 */
export function isSlotDisplayable(slot: HTMLElement, doc: Document = slot.ownerDocument): boolean {
  if (!slot.isConnected) return false;
  if (doc.visibilityState === "hidden") return false;
  const win = doc.defaultView as (Window & CodexhostShellHost) | null;
  if (win?.__codexhostWindowHidden === true) return false;
  if (slot.closest("[inert], [hidden]") !== null) return false;
  return true;
}

/**
 * True when a DockKit pointer gesture or any visible overlay (modal dialog,
 * dropdown menu, popover, listbox) covers or intersects the sidebar browser slot.
 */
export function isOccludedByOverlay(
  slot: HTMLElement,
  slotRect: RectLike,
  doc: Document = slot.ownerDocument,
): boolean {
  if (slotRect.width <= 0 || slotRect.height <= 0) return true;
  if (doc.querySelector("[data-dockkit-pointer]") !== null) return true;

  const win = doc.defaultView;
  const overlays = doc.querySelectorAll(OVERLAY_SELECTOR);
  for (const overlay of overlays) {
    if (overlay === slot || overlay.contains(slot) || slot.contains(overlay)) continue;
    if (!isElementVisible(overlay, win)) continue;
    // Modal dialogs render a full-viewport mask over the entire app shell.
    if (overlay.getAttribute("aria-modal") === "true") return true;
    if (rectsIntersect(slotRect, overlay.getBoundingClientRect())) return true;
  }
  return false;
}
