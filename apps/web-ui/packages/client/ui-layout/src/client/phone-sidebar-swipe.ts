const PROTECTED_SELECTOR =
  'input, textarea, select, a, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-phone-drawer], canvas, iframe, video, [data-sidebar-terminal], [data-dockkit-host="float"], [data-dockkit-divider], [data-dockkit-strip-tabs]';
const BUTTON_GUARD_SELECTOR = "button, [data-sidebar-right-session]";

/** Shared start-target guard; right-panel return gestures also allow buttons. */
export function isPhoneSidebarGestureTarget(
  frame: HTMLElement,
  target: Element,
  allowButtons = false,
  point?: { x: number; y: number },
): boolean {
  if (!frame.contains(target)) return false;
  if (
    target.closest(PROTECTED_SELECTOR) ||
    (!allowButtons && target.closest(BUTTON_GUARD_SELECTOR))
  )
    return false;
  for (
    let node: Element | null = target;
    node !== null && node !== frame;
    node = node.parentElement
  ) {
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const overflow = getComputedStyle(node).overflowX;
    if (/^(auto|scroll)$/.test(overflow)) return false;
  }
  // Inert content retargets touches to its moving background. Keep its protected
  // regions excluded when grabbing a closing panel, even though they cannot focus.
  if (point !== undefined) {
    const containsPoint = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        point.x >= rect.left &&
        point.x <= rect.right &&
        point.y >= rect.top &&
        point.y <= rect.bottom
      );
    };
    const guardSelector = allowButtons
      ? PROTECTED_SELECTOR
      : `${PROTECTED_SELECTOR}, ${BUTTON_GUARD_SELECTOR}`;
    const doc = frame.ownerDocument;
    if (typeof doc.elementsFromPoint === "function") {
      for (const hit of doc.elementsFromPoint(point.x, point.y)) {
        if (!target.contains(hit)) continue;
        if (hit.closest("[inert]") === null) continue;
        if (
          (hit.matches(guardSelector) ||
            (hit.scrollWidth > hit.clientWidth + 1 &&
              /^(auto|scroll)$/.test(getComputedStyle(hit).overflowX))) &&
          !isPhoneSidebarGestureTarget(frame, hit, allowButtons)
        )
          return false;
      }
    }
    for (const inertRoot of target.querySelectorAll("[inert]")) {
      if (!containsPoint(inertRoot)) continue;
      if (
        (inertRoot.matches(guardSelector) ||
          (inertRoot.scrollWidth > inertRoot.clientWidth + 1 &&
            /^(auto|scroll)$/.test(getComputedStyle(inertRoot).overflowX))) &&
        !isPhoneSidebarGestureTarget(frame, inertRoot, allowButtons)
      )
        return false;
      for (const child of inertRoot.querySelectorAll("*")) {
        if (!child.matches(guardSelector) && child.scrollWidth <= child.clientWidth + 1) continue;
        if (containsPoint(child) && !isPhoneSidebarGestureTarget(frame, child, allowButtons))
          return false;
      }
    }
  }
  return true;
}
