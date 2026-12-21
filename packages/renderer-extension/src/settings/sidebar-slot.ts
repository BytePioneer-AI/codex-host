const NAVIGATION_RAIL_SELECTOR = "nav[data-app-navigation-rail]";
const RAIL_DESTINATION_SELECTOR = "[data-sidebar-destination]";
const SIDEBAR_NAVIGATION_ROOT_SELECTOR = "[data-sidebar-navigation-root]";
const SIDEBAR_NAV_LIST_SELECTOR = "[data-sidebar-nav-list]";
const SIDEBAR_SCROLL_SELECTOR = "[data-app-action-sidebar-scroll]";
const TITLEBAR_SELECTOR = "header[data-app-shell-titlebar]";
const TITLEBAR_MAIN_SELECTOR = "[data-app-shell-main-titlebar]";
const TITLEBAR_TOOLBAR_SELECTOR = "[data-app-shell-header-toolbar]";
const TITLEBAR_END_SLOT_SELECTOR = '[data-app-shell-header-slot="end"]';
const TITLEBAR_FOCUS_MAIN_SELECTOR = '[data-app-shell-focus-area="main"]';
const FLOATING_LEFT_PANEL_SELECTOR = "aside[data-app-shell-floating-left-panel]";
const DOCKED_LEFT_PANEL_SELECTOR =
  "aside[data-app-shell-left-panel-appearance]:not([data-app-shell-floating-left-panel])";
const DOCKED_LEFT_PANEL_FALLBACK_SELECTOR = "aside:not([data-app-shell-floating-left-panel])";
const DOCKED_LEFT_PANEL_CONTENT_SELECTOR = `#app-shell-sidebar, ${SIDEBAR_NAVIGATION_ROOT_SELECTOR}`;
const ACTIVE_PAGE_SELECTOR = '[data-app-shell-active-page="true"]';
const INACTIVE_PAGE_SELECTOR =
  '[data-app-shell-active-page="false"], [hidden], [inert], [aria-hidden="true"]';
const CODEXHOST_TRIGGER_SELECTOR =
  "[data-codexhost-settings-trigger], [data-codexhost-roles-trigger], [data-codexhost-groups-trigger], [data-codexhost-return-group-banner]";

export type SidebarActionMountMode =
  "rail" | "titlebar-end" | "sidebar-nav-list" | "sidebar-footer" | "sidebar-header";

export interface SidebarActionInsertionPoint {
  readonly parent: HTMLElement;
  readonly before: ChildNode | null;
  readonly mode: SidebarActionMountMode;
}

export function isVisibleBox(element: Element): boolean {
  const bounds = element.getBoundingClientRect();
  return bounds.width > 0 && bounds.height > 0;
}

function isExplicitlyHidden(element: Element): boolean {
  if (
    element.hasAttribute("hidden") ||
    element.hasAttribute("inert") ||
    element.getAttribute("aria-hidden") === "true"
  ) {
    return true;
  }
  if (element instanceof HTMLElement && element.style.display === "none") {
    return true;
  }
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    const computed = view.getComputedStyle(element);
    if (computed.display === "none" || computed.visibility === "hidden") return true;
  }
  return false;
}

function isDisplayContents(element: Element): boolean {
  if (element instanceof HTMLElement && element.style.display === "contents") return true;
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    return view.getComputedStyle(element).display === "contents";
  }
  return false;
}

function isContainerVisible(element: Element): boolean {
  if (isExplicitlyHidden(element)) return false;
  if (isVisibleBox(element)) return true;
  if (isDisplayContents(element)) {
    return [...element.children].some((child) => isContainerVisible(child));
  }
  return false;
}

function isNativeControlButton(button: Element): button is HTMLButtonElement {
  if (button.tagName !== "BUTTON") return false;
  if (button.closest(CODEXHOST_TRIGGER_SELECTOR)) return false;
  return !isExplicitlyHidden(button);
}

function hasDestination(element: Element): boolean {
  return (
    element.matches(RAIL_DESTINATION_SELECTOR) ||
    element.querySelector(RAIL_DESTINATION_SELECTOR) !== null
  );
}

/**
 * Append to the scrolling destination column, after More and pinned plugins.
 * Stay outside the native plugin drag/reorder container. The column remains
 * available even when Codex omits the empty plugin list and its divider.
 */
export function findRailInsertionPoint(rail: HTMLElement): SidebarActionInsertionPoint | null {
  const column = [...rail.children].find(hasDestination) as HTMLElement | undefined;
  return column ? { parent: column, before: null, mode: "rail" } : null;
}

function collectVisibleFollowingSiblings(nav: HTMLElement, navRoot: HTMLElement): HTMLElement[] {
  const siblings: HTMLElement[] = [];
  let cursor: HTMLElement | null = nav;
  while (cursor && cursor !== navRoot) {
    let next = cursor.nextElementSibling;
    while (next) {
      if (next instanceof HTMLElement && isContainerVisible(next)) {
        siblings.push(next);
      }
      next = next.nextElementSibling;
    }
    if (siblings.length > 0) break;
    cursor = cursor.parentElement;
  }
  return siblings;
}

function findFooterToolbarInsertionPoint(footer: HTMLElement): SidebarActionInsertionPoint | null {
  const nativeButtons = [...footer.querySelectorAll("button")].filter(isNativeControlButton);
  if (nativeButtons.length === 0) return null;

  const uniformButtons = nativeButtons.filter((btn) => btn.hasAttribute("data-uniform"));
  const profileButton = nativeButtons.find((btn) => btn.getAttribute("aria-haspopup") === "menu");

  if (profileButton) {
    // Walk up from the profile menu button inside the footer to locate the shared toolbar row.
    let row: HTMLElement | null = profileButton.parentElement;
    while (row && footer.contains(row)) {
      const rowUniform = uniformButtons.find((btn) => btn !== profileButton && row!.contains(btn));
      if (rowUniform) {
        const iconGroup = rowUniform.parentElement;
        if (iconGroup && iconGroup !== row && !iconGroup.contains(profileButton)) {
          return { parent: iconGroup, before: null, mode: "sidebar-footer" };
        }
        return { parent: row, before: null, mode: "sidebar-footer" };
      }

      // Structural fallback within the same toolbar row if `data-uniform` is absent.
      const trailingSibling = [...row.children].find(
        (child): child is HTMLElement =>
          child instanceof HTMLElement &&
          child !== profileButton &&
          !child.contains(profileButton) &&
          !child.matches(CODEXHOST_TRIGGER_SELECTOR) &&
          !isExplicitlyHidden(child) &&
          (isNativeControlButton(child) ||
            [...child.querySelectorAll("button")].some(isNativeControlButton)),
      );
      if (trailingSibling) {
        if (isNativeControlButton(trailingSibling)) {
          return { parent: row, before: null, mode: "sidebar-footer" };
        }
        return { parent: trailingSibling, before: null, mode: "sidebar-footer" };
      }

      if (row === footer) break;
      row = row.parentElement;
    }

    if (profileButton.parentElement && footer.contains(profileButton.parentElement)) {
      return { parent: profileButton.parentElement, before: null, mode: "sidebar-footer" };
    }
  }

  // Footer without a profile button (for example, signed-out state): mount next to the uniform icon button.
  const fallbackUniform = uniformButtons[0];
  if (fallbackUniform?.parentElement && footer.contains(fallbackUniform.parentElement)) {
    return { parent: fallbackUniform.parentElement, before: null, mode: "sidebar-footer" };
  }

  return null;
}

function findHeaderToolbarFallback(
  navRoot: HTMLElement,
  nav: HTMLElement | null,
): SidebarActionInsertionPoint | null {
  const scope = nav ?? navRoot;
  const topButtons = [...scope.querySelectorAll("button")].filter(
    (btn): btn is HTMLButtonElement =>
      isNativeControlButton(btn) &&
      !btn.closest(SIDEBAR_SCROLL_SELECTOR) &&
      !btn.closest(RAIL_DESTINATION_SELECTOR),
  );
  if (topButtons.length === 0) return null;

  const preferred = topButtons.find((btn) => btn.hasAttribute("data-uniform")) ?? topButtons[0];
  const parent = preferred?.parentElement;
  if (!parent || !navRoot.contains(parent)) return null;
  return { parent, before: null, mode: "sidebar-header" };
}

export function findSingleColumnInsertionPoint(
  navRoot: HTMLElement,
): SidebarActionInsertionPoint | null {
  if (!isVisibleBox(navRoot) || navRoot.closest(INACTIVE_PAGE_SELECTOR)) return null;
  const nav =
    navRoot.querySelector<HTMLElement>('nav[role="navigation"]') ??
    navRoot.querySelector<HTMLElement>("nav");

  if (nav) {
    for (const footer of collectVisibleFollowingSiblings(nav, navRoot)) {
      const footerSlot = findFooterToolbarInsertionPoint(footer);
      if (footerSlot) return footerSlot;
    }
  }

  return findHeaderToolbarFallback(navRoot, nav);
}

function pickVisibleNavigationRoots(ownerDocument: Document): HTMLElement[] {
  const roots = [
    ...ownerDocument.querySelectorAll<HTMLElement>(SIDEBAR_NAVIGATION_ROOT_SELECTOR),
  ].filter((root) => isVisibleBox(root) && !root.closest(INACTIVE_PAGE_SELECTOR));
  // Prefer docked & active-page roots over floating peek panels.
  roots.sort((a, b) => {
    const score = (el: HTMLElement): number => {
      let value = 0;
      if (!el.closest(FLOATING_LEFT_PANEL_SELECTOR)) value += 2;
      if (el.closest(ACTIVE_PAGE_SELECTOR)) value += 1;
      return value;
    };
    return score(b) - score(a);
  });
  return roots;
}

function firstNonCodexhostChild(container: HTMLElement): ChildNode | null {
  let before: ChildNode | null = container.firstChild;
  while (before instanceof Element && before.matches(CODEXHOST_TRIGGER_SELECTOR)) {
    before = before.nextSibling;
  }
  return before;
}

function findMainTitlebarActionsContainer(titlebar: HTMLElement): HTMLElement | null {
  const mainTitlebar = titlebar.querySelector<HTMLElement>(TITLEBAR_MAIN_SELECTOR);
  if (!mainTitlebar || isHiddenWithin(mainTitlebar, titlebar)) return null;
  const toolbar = mainTitlebar.querySelector<HTMLElement>(TITLEBAR_TOOLBAR_SELECTOR);
  if (!toolbar || isHiddenWithin(toolbar, mainTitlebar)) return null;

  // Locate the trailing right-side action container inside the main header toolbar so the
  // Settings pill sits immediately to the left of the native `...` / Share / Summary controls.
  const controlGroups = [...toolbar.querySelectorAll<HTMLElement>("[data-control-group]")].filter(
    (group) =>
      !group.closest(CODEXHOST_TRIGGER_SELECTOR) &&
      !isHiddenWithin(group, toolbar) &&
      [...group.querySelectorAll("button")].some(
        (button) => isNativeControlButton(button) && !isHiddenWithin(button, group),
      ),
  );
  const firstGroup = controlGroups[0];
  if (firstGroup) {
    const parent = firstGroup.parentElement;
    if (parent && parent !== toolbar && toolbar.contains(parent)) {
      return parent;
    }
    return toolbar;
  }

  return null;
}

export function findTitlebarEndInsertionPoint(
  ownerDocument: Document,
): SidebarActionInsertionPoint | null {
  for (const titlebar of ownerDocument.querySelectorAll<HTMLElement>(TITLEBAR_SELECTOR)) {
    if (!isVisibleBox(titlebar) || titlebar.closest(INACTIVE_PAGE_SELECTOR)) continue;
    const titlebarTop = titlebar.getBoundingClientRect().top;
    const isInTopStrip = (element: HTMLElement): boolean => {
      const bounds = element.getBoundingClientRect();
      return (bounds.width === 0 && bounds.height === 0) || bounds.top <= titlebarTop + 20;
    };

    const actionsContainer = findMainTitlebarActionsContainer(titlebar);
    if (actionsContainer && isInTopStrip(actionsContainer)) {
      return {
        parent: actionsContainer,
        before: firstNonCodexhostChild(actionsContainer),
        mode: "titlebar-end",
      };
    }

    const endSlot = titlebar.querySelector<HTMLElement>(TITLEBAR_END_SLOT_SELECTOR);
    if (endSlot && !isHiddenWithin(endSlot, titlebar) && isInTopStrip(endSlot)) {
      const focusMain = endSlot.querySelector<HTMLElement>(TITLEBAR_FOCUS_MAIN_SELECTOR);
      let container: HTMLElement | null =
        focusMain && !isHiddenWithin(focusMain, endSlot) ? focusMain : null;

      if (!container) {
        const controlGroup = endSlot.querySelector<HTMLElement>("[data-control-group]");
        if (
          controlGroup?.parentElement &&
          endSlot.contains(controlGroup.parentElement) &&
          !isHiddenWithin(controlGroup.parentElement, endSlot)
        ) {
          container = controlGroup.parentElement;
        }
      }

      if (!container) {
        const nativeButton = [...endSlot.querySelectorAll("button")].find(
          (button) => isNativeControlButton(button) && !isHiddenWithin(button, endSlot),
        );
        if (nativeButton?.parentElement && endSlot.contains(nativeButton.parentElement)) {
          container = nativeButton.parentElement;
        }
      }

      if (container && isInTopStrip(container)) {
        return {
          parent: container,
          before: firstNonCodexhostChild(container),
          mode: "titlebar-end",
        };
      }
    }

    // Pages such as Automations, Spaces, and Plugins offset their inner header down by
    // `--app-shell-page-header-offset` (leaving the top titlebar strip empty). Pin directly
    // to the top-right edge of the titlebar so the pill never overlaps page-level buttons.
    if (endSlot) {
      return { parent: titlebar, before: null, mode: "titlebar-end" };
    }
  }
  return null;
}

export function countSingleColumnInsertionPoints(ownerDocument: Document): number {
  const sidebarCount = pickVisibleNavigationRoots(ownerDocument).filter(
    (root) => findSingleColumnInsertionPoint(root) !== null,
  ).length;
  if (sidebarCount > 0) return sidebarCount;
  return findTitlebarEndInsertionPoint(ownerDocument) !== null ? 1 : 0;
}

function isHiddenWithin(element: Element, boundary: Element): boolean {
  if (element.closest(INACTIVE_PAGE_SELECTOR)) return true;
  let current: Element | null = element;
  while (current) {
    if (isExplicitlyHidden(current)) return true;
    if (current === boundary) break;
    current = current.parentElement;
  }
  return false;
}

function directChildContaining(container: HTMLElement, descendant: Element): HTMLElement | null {
  if (!container.contains(descendant) || descendant === container) return null;
  let current: Element | null = descendant;
  while (current && current.parentElement !== container) {
    current = current.parentElement;
  }
  return current instanceof HTMLElement ? current : null;
}

function isHorizontalRowContainer(element: HTMLElement): boolean {
  if (element.classList.contains("sidebar-item")) return true;
  const view = element.ownerDocument?.defaultView;
  const computed =
    view && typeof view.getComputedStyle === "function" ? view.getComputedStyle(element) : null;
  const display = computed?.display || element.style.display;
  const flexDirection = computed?.flexDirection || element.style.flexDirection;
  if (display === "flex" || display === "inline-flex") {
    return flexDirection !== "column" && flexDirection !== "column-reverse";
  }
  if (
    (element.classList.contains("flex") || element.classList.contains("inline-flex")) &&
    !element.classList.contains("flex-col") &&
    !element.classList.contains("flex-col-reverse")
  ) {
    return flexDirection !== "column" && flexDirection !== "column-reverse";
  }
  return false;
}

function findLowestCommonAncestorWithin(
  first: Element,
  second: Element,
  boundary: HTMLElement,
): HTMLElement | null {
  let current: HTMLElement | null = first.parentElement;
  while (current && boundary.contains(current)) {
    if (current.contains(second)) return current;
    if (current === boundary) break;
    current = current.parentElement;
  }
  return null;
}

function collectVisibleDestinations(scope: HTMLElement): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(RAIL_DESTINATION_SELECTOR)].filter(
    (element) => !element.closest(CODEXHOST_TRIGGER_SELECTOR) && !isHiddenWithin(element, scope),
  );
}

function buildNavListInsertionPoint(
  container: HTMLElement,
  destinations: readonly HTMLElement[],
): SidebarActionInsertionPoint | null {
  let lastRow: HTMLElement | null = null;
  for (const destination of destinations) {
    const row = directChildContaining(container, destination);
    if (row) lastRow = row;
  }
  if (!lastRow) return null;
  let before: ChildNode | null = lastRow.nextSibling;
  while (before instanceof Element && before.matches(CODEXHOST_TRIGGER_SELECTOR)) {
    before = before.nextSibling;
  }
  return { parent: container, before, mode: "sidebar-nav-list" };
}

function findNavListInsertionPoint(navRoot: HTMLElement): SidebarActionInsertionPoint | null {
  if (!isVisibleBox(navRoot) || navRoot.closest(INACTIVE_PAGE_SELECTOR)) return null;

  for (const navList of navRoot.querySelectorAll<HTMLElement>(SIDEBAR_NAV_LIST_SELECTOR)) {
    if (isHiddenWithin(navList, navRoot)) continue;
    const destinations = collectVisibleDestinations(navList);
    if (destinations.length === 0) continue;
    const slot = buildNavListInsertionPoint(navList, destinations);
    if (slot) return slot;
  }

  for (const scroll of navRoot.querySelectorAll<HTMLElement>(SIDEBAR_SCROLL_SELECTOR)) {
    if (isHiddenWithin(scroll, navRoot)) continue;
    const destinations = collectVisibleDestinations(scroll);
    if (destinations.length === 0) continue;

    let parent: HTMLElement | null = destinations[0]!.parentElement;
    if (destinations.length >= 2) {
      const commonAncestor = findLowestCommonAncestorWithin(
        destinations[0]!,
        destinations[1]!,
        scroll,
      );
      if (commonAncestor) parent = commonAncestor;
    }

    while (parent && scroll.contains(parent) && isHorizontalRowContainer(parent)) {
      if (parent === scroll) {
        parent = null;
        break;
      }
      parent = parent.parentElement;
    }

    if (!parent || !scroll.contains(parent)) continue;
    const slot = buildNavListInsertionPoint(parent, destinations);
    if (slot) return slot;
  }
  return null;
}

export function findSidebarActionInsertionPoint(
  ownerDocument: Document,
): SidebarActionInsertionPoint | null {
  for (const rail of ownerDocument.querySelectorAll<HTMLElement>(NAVIGATION_RAIL_SELECTOR)) {
    if (!isVisibleBox(rail) || rail.closest(INACTIVE_PAGE_SELECTOR)) continue;
    const slot = findRailInsertionPoint(rail);
    if (slot) return slot;
  }

  const titlebarSlot = findTitlebarEndInsertionPoint(ownerDocument);
  if (titlebarSlot) return titlebarSlot;

  for (const navRoot of pickVisibleNavigationRoots(ownerDocument)) {
    const slot = findSingleColumnInsertionPoint(navRoot);
    if (slot) return slot;
  }

  return null;
}

export function findSidebarNavListInsertionPoint(
  ownerDocument: Document,
): SidebarActionInsertionPoint | null {
  for (const rail of ownerDocument.querySelectorAll<HTMLElement>(NAVIGATION_RAIL_SELECTOR)) {
    if (!isVisibleBox(rail) || rail.closest(INACTIVE_PAGE_SELECTOR)) continue;
    const slot = findRailInsertionPoint(rail);
    if (slot) return slot;
  }

  for (const navRoot of pickVisibleNavigationRoots(ownerDocument)) {
    const slot = findNavListInsertionPoint(navRoot) ?? findSingleColumnInsertionPoint(navRoot);
    if (slot) return slot;
  }

  return null;
}

function pickDockedLeftPanel(
  candidates: Iterable<HTMLElement>,
  predicate?: (panel: HTMLElement) => boolean,
): HTMLElement | null {
  let fallback: HTMLElement | null = null;
  for (const panel of candidates) {
    if (!isVisibleBox(panel) || panel.closest(INACTIVE_PAGE_SELECTOR)) continue;
    if (predicate && !predicate(panel)) continue;
    if (panel.closest(ACTIVE_PAGE_SELECTOR)) return panel;
    fallback ??= panel;
  }
  return fallback;
}

export function findDockedLeftPanel(ownerDocument: Document): HTMLElement | null {
  const legacy = pickDockedLeftPanel(
    ownerDocument.querySelectorAll<HTMLElement>(DOCKED_LEFT_PANEL_SELECTOR),
  );
  if (legacy) return legacy;
  return pickDockedLeftPanel(
    ownerDocument.querySelectorAll<HTMLElement>(DOCKED_LEFT_PANEL_FALLBACK_SELECTOR),
    (panel) =>
      panel.matches(DOCKED_LEFT_PANEL_CONTENT_SELECTOR) ||
      panel.querySelector(DOCKED_LEFT_PANEL_CONTENT_SELECTOR) !== null,
  );
}
