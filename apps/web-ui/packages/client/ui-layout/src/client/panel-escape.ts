/** Safe Escape dismissal predicate for standalone main panels in AppFrame. */
import { topModal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MainPanelId } from "./service.ts";

/** Chat-like main panels stay open on Escape instead of exiting back to another session. */
export const NON_DISMISSIBLE_BY_ESC_PANELS: ReadonlySet<string> = new Set(["codexhost-group-chat"]);

const EXTRA_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-menu-popup]",
  "[popover]",
].join(", ");

const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "reset", "checkbox", "radio"]);

function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function isEditableElement(node: EventTarget | null | undefined): boolean {
  if (!(node instanceof Element)) return false;
  if (node instanceof HTMLElement && node.isContentEditable) return true;
  if (node.closest('[contenteditable="true"], [contenteditable=""]') !== null) return true;
  const tag = node.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = ((node as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  const role = node.getAttribute("role");
  return role === "textbox" || role === "combobox" || role === "searchbox";
}

function isVisibleOverlayElement(element: Element): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false;
  if (element.hasAttribute("popover")) {
    try {
      if (!element.matches(":popover-open")) return false;
    } catch {
      return false;
    }
  }
  const view = element.ownerDocument.defaultView;
  if (view !== null) {
    for (let current: Element | null = element; current !== null; current = current.parentElement) {
      const style = view.getComputedStyle(current);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse"
      ) {
        return false;
      }
    }
  }
  return true;
}

function hasOpenOverlay(doc: Document): boolean {
  if (topModal(doc) !== undefined) return true;
  for (const el of doc.querySelectorAll(EXTRA_OVERLAY_SELECTOR)) {
    if (isVisibleOverlayElement(el)) return true;
  }
  return false;
}

export function isMainPanelDismissibleByEscape(panelId: MainPanelId | null): boolean {
  return panelId !== null && !NON_DISMISSIBLE_BY_ESC_PANELS.has(panelId);
}

export function shouldDismissMainPanelOnEscape(
  event: KeyboardEvent,
  options: {
    readonly activePanelId: MainPanelId | null;
    readonly doc: Document;
    readonly leftDrawerOpen?: boolean;
    readonly composing?: boolean;
  },
): boolean {
  if (!isMainPanelDismissibleByEscape(options.activePanelId)) return false;
  if (
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.repeat ||
    options.composing ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return false;
  }
  if (options.leftDrawerOpen) return false;
  if (hasOpenOverlay(options.doc)) return false;
  const target = typeof event.composedPath === "function" ? event.composedPath()[0] : event.target;
  if (isEditableElement(target) || isEditableElement(deepActiveElement(options.doc))) {
    return false;
  }
  return true;
}
