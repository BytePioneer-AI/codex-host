// Open dialogs, menus, and popovers own Escape; a page-level Escape must wait until they close.
export const OVERLAY_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"], [data-menu-popup]';

// Some overlays stay mounted while closed. For example, the Codex Desktop model picker keeps its
// `role="menu"` popovers in `document.body` and only hides them, so a match alone is not enough.
function isOpenOverlay(element: Element): boolean {
  if (element.closest("[hidden]")) return false;
  if (element.hasAttribute("popover")) {
    try {
      return element.matches(":popover-open");
    } catch {
      return true;
    }
  }
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  const checkVisibility = (element as HTMLElement).checkVisibility;
  return typeof checkVisibility === "function" ? checkVisibility.call(element) : true;
}

// CodexHost overlays that render in their own ShadowRoot on `document.body`: the sidebar groups
// menu layer and the release announcement dialog. A query on `document` does not enter them.
const SIBLING_OVERLAY_HOST_SELECTOR =
  "[data-codexhost-sidebar-portal-host], [data-codexhost-release-announcement-dialog]";

function siblingShadowRoots(root: ParentNode): ShadowRoot[] {
  return [...root.querySelectorAll(SIBLING_OVERLAY_HOST_SELECTOR)].flatMap((host) =>
    host.shadowRoot ? [host.shadowRoot] : [],
  );
}

export function hasOpenOverlay(...roots: readonly ParentNode[]): boolean {
  return roots
    .flatMap((root) => [root, ...siblingShadowRoots(root)])
    .some((root) => [...root.querySelectorAll(OVERLAY_SELECTOR)].some(isOpenOverlay));
}
