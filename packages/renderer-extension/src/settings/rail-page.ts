import { findDockedLeftPanel, isVisibleBox } from "./sidebar-slot.js";
import { SETTINGS_TRIGGER_ATTRIBUTE } from "./trigger.js";

const NAVIGATION_RAIL_SELECTOR = "nav[data-app-navigation-rail]";
const LEFT_PANEL_SELECTOR = "aside[data-app-shell-left-panel-appearance]";
const TITLEBAR_SELECTOR = "header[data-app-shell-titlebar]";
const MAIN_SURFACE_SELECTOR = "main[data-app-shell-main-surface]";
const ACTIVE_PAGE_SELECTOR = '[data-app-shell-active-page="true"]';
const INACTIVE_PAGE_SELECTOR =
  '[data-app-shell-active-page="false"], [hidden], [inert], [aria-hidden="true"]';
const RAIL_DESTINATION_SELECTOR = "[data-sidebar-destination]";
const SIDEBAR_THREAD_ROW_SELECTOR = "[data-app-action-sidebar-thread-row]";
const CODEXHOST_RAIL_TRIGGERS_SELECTOR = `[${SETTINGS_TRIGGER_ATTRIBUTE}], [data-codexhost-groups-trigger], [data-codexhost-roles-trigger]`;
const CODEXHOST_SIDEBAR_OWNED_SELECTOR = `${CODEXHOST_RAIL_TRIGGERS_SELECTOR}, [data-codexhost-sidebar-groups-host], [data-codexhost-github-star-sidebar]`;
const RAIL_OPEN_ATTRIBUTE = "data-codexhost-settings-open";
const RAIL_STYLE_ATTRIBUTE = "data-codexhost-settings-rail-style";
const RAIL_EDGE_PROPERTY = "--codexhost-settings-rail-right";
const RAIL_TOP_PROPERTY = "--codexhost-settings-rail-top";

const railOpenCounts = new WeakMap<HTMLElement, number>();

function incrementRailOpen(rail: HTMLElement | null): void {
  if (!rail) return;
  const next = (railOpenCounts.get(rail) ?? 0) + 1;
  railOpenCounts.set(rail, next);
  rail.setAttribute(RAIL_OPEN_ATTRIBUTE, "");
}

function decrementRailOpen(rail: HTMLElement | null): void {
  if (!rail) return;
  const next = Math.max(0, (railOpenCounts.get(rail) ?? 1) - 1);
  if (next === 0) {
    railOpenCounts.delete(rail);
    rail.removeAttribute(RAIL_OPEN_ATTRIBUTE);
  } else {
    railOpenCounts.set(rail, next);
  }
}

/**
 * Native rail buttons draw their selected state with `[data-selected]::before`
 * and the hover text color. While the settings page covers the content area,
 * that highlight is hidden with scoped CSS instead of editing React-owned
 * attributes, so native reconciliation never races the Host. The same CSS hides
 * the native workspace outline, which would otherwise draw a vertical line over
 * the settings page.
 */
const RAIL_STYLE = `
nav[data-app-navigation-rail][${RAIL_OPEN_ATTRIBUTE}] ${RAIL_DESTINATION_SELECTOR}[data-selected]:not(:hover) {
  color: var(--button-text-color) !important;
}
nav[data-app-navigation-rail][${RAIL_OPEN_ATTRIBUTE}] ${RAIL_DESTINATION_SELECTOR}[data-selected]:not(:hover)::before {
  opacity: 0 !important;
}
:root:has(nav[data-app-navigation-rail][${RAIL_OPEN_ATTRIBUTE}]) [data-app-shell-frame][data-app-shell-page-surface="true"] [data-app-shell-surface-backing]::after,
:root:has(${LEFT_PANEL_SELECTOR}[${RAIL_OPEN_ATTRIBUTE}]) [data-app-shell-frame][data-app-shell-page-surface="true"] [data-app-shell-surface-backing]::after {
  box-shadow: none !important;
}
`;

export interface RendererSettingsRailPageOptions {
  ownerDocument: Document;
  /** Positioned surface that covers the native content area beside the rail. */
  surface: HTMLElement;
  /** Native navigation took over; the page must yield without restoring focus. */
  onNavigateAway(): void;
}

export interface RendererSettingsRailPage {
  dispose(): void;
}

type SettingsAnchor =
  | { readonly element: HTMLElement; readonly kind: "rail" }
  | { readonly element: HTMLElement; readonly kind: "sidebar" };

function pickVisibleElement(
  ownerDocument: Document,
  selector: string,
  preferActivePage = false,
): HTMLElement | null {
  let fallback: HTMLElement | null = null;
  for (const element of ownerDocument.querySelectorAll<HTMLElement>(selector)) {
    if (!isVisibleBox(element)) continue;
    if (element.closest(INACTIVE_PAGE_SELECTOR)) continue;
    if (!preferActivePage || element.closest(ACTIVE_PAGE_SELECTOR)) return element;
    fallback ??= element;
  }
  return fallback;
}

function findRail(ownerDocument: Document): HTMLElement | null {
  const rail = ownerDocument.querySelector<HTMLElement>(NAVIGATION_RAIL_SELECTOR);
  if (!rail || rail.closest(INACTIVE_PAGE_SELECTOR)) return null;
  return isVisibleBox(rail) ? rail : null;
}

function findSettingsAnchor(ownerDocument: Document): SettingsAnchor | null {
  const rail = findRail(ownerDocument);
  if (rail) return { element: rail, kind: "rail" };
  const sidebar = findDockedLeftPanel(ownerDocument);
  if (sidebar) return { element: sidebar, kind: "sidebar" };
  return null;
}

function resolveSidebarTop(ownerDocument: Document, sidebar: HTMLElement | null): number {
  let top = 0;
  const titlebar = pickVisibleElement(ownerDocument, TITLEBAR_SELECTOR);
  if (titlebar) {
    const tbRect = titlebar.getBoundingClientRect();
    if (tbRect.top <= 4 && tbRect.height > 0 && tbRect.height <= 120) {
      top = Math.max(top, tbRect.bottom);
    }
  }
  const main =
    pickVisibleElement(ownerDocument, MAIN_SURFACE_SELECTOR, true) ??
    pickVisibleElement(ownerDocument, "main", true);
  if (main) {
    const mainRect = main.getBoundingClientRect();
    if (mainRect.top > 0 && mainRect.top <= 120) {
      top = Math.max(top, mainRect.top);
    }
  }
  if (sidebar) {
    const sidebarTop = sidebar.getBoundingClientRect().top;
    if (sidebarTop > 0 && sidebarTop <= 120) {
      top = Math.max(top, sidebarTop);
    }
  }
  return Math.max(0, top);
}

function currentDestinations(anchor: HTMLElement | null): string {
  if (!anchor) return "";
  return [...anchor.querySelectorAll(`${RAIL_DESTINATION_SELECTOR}[aria-current="page"]`)]
    .map((element) => element.getAttribute("data-sidebar-destination") ?? "")
    .join("\n");
}

/**
 * Presents the settings surface as a page beside the native navigation rail
 * (or docked single-column sidebar when no rail is present) for as long as it
 * stays attached. It only reads the sidebar's geometry and current destination;
 * Codex's own content tree is never touched.
 */
export function attachRendererSettingsRailPage(
  options: RendererSettingsRailPageOptions,
): RendererSettingsRailPage {
  const { ownerDocument, surface, onNavigateAway } = options;
  const ownerWindow = ownerDocument.defaultView;
  let anchor = findSettingsAnchor(ownerDocument);
  const initialDestinations = currentDestinations(anchor?.element ?? null);
  const initialLocation = ownerWindow?.location.href ?? "";
  let disposed = false;

  const style = ownerDocument.createElement("style");
  style.setAttribute(RAIL_STYLE_ATTRIBUTE, "");
  style.textContent = RAIL_STYLE;
  (ownerDocument.head ?? ownerDocument.documentElement).append(style);

  const place = (): void => {
    if (disposed) return;
    if (anchor && !anchor.element.isConnected) {
      const nextAnchor = findSettingsAnchor(ownerDocument);
      decrementRailOpen(anchor.element);
      anchor = nextAnchor;
      bindAnchor();
      return;
    }
    if (anchor?.kind === "rail") {
      const bounds = anchor.element.getBoundingClientRect();
      surface.style.setProperty(RAIL_EDGE_PROPERTY, `${Math.max(0, bounds.right)}px`);
      surface.style.setProperty(RAIL_TOP_PROPERTY, `${Math.max(0, bounds.top)}px`);
      return;
    }
    const bounds = anchor?.element.getBoundingClientRect();
    surface.style.setProperty(RAIL_EDGE_PROPERTY, `${Math.max(0, bounds?.right ?? 0)}px`);
    surface.style.setProperty(
      RAIL_TOP_PROPERTY,
      `${resolveSidebarTop(ownerDocument, anchor?.element ?? null)}px`,
    );
  };

  const navigateAway = (): void => {
    if (disposed) return;
    onNavigateAway();
  };

  const checkNavigation = (): void => {
    if (disposed) return;
    const nextAnchor = findSettingsAnchor(ownerDocument);
    if (nextAnchor?.element !== anchor?.element || nextAnchor?.kind !== anchor?.kind) {
      decrementRailOpen(anchor?.element ?? null);
      anchor = nextAnchor;
      bindAnchor();
    }
    if (
      currentDestinations(anchor?.element ?? null) !== initialDestinations ||
      (ownerWindow?.location.href ?? "") !== initialLocation
    ) {
      navigateAway();
    }
  };

  const maybePreserveCurrentHome = (event: MouseEvent, destination: Element): void => {
    // Settings only covers the native page. Reselecting an already-current Home
    // would reset its conversation to `/`; dismiss the cover instead. If the
    // native location or selection is unclear/changed, leave navigation alone.
    if (
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      destination.getAttribute("data-sidebar-destination") === "builtin:home" &&
      destination.getAttribute("aria-current") === "page" &&
      initialDestinations === "builtin:home" &&
      anchor !== null &&
      anchor.element.contains(destination) &&
      currentDestinations(anchor.element) === initialDestinations &&
      ownerWindow?.location.href === initialLocation
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onDocumentClick = (event: MouseEvent): void => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest(NAVIGATION_RAIL_SELECTOR)) {
      if (event.target.closest(CODEXHOST_RAIL_TRIGGERS_SELECTOR)) return;
      const destination = event.target.closest(RAIL_DESTINATION_SELECTOR);
      if (!destination) return;
      maybePreserveCurrentHome(event, destination);
      navigateAway();
      return;
    }

    if (anchor?.kind === "rail") return;
    const leftPanel = event.target.closest(LEFT_PANEL_SELECTOR);
    if (!leftPanel) return;
    if (event.target.closest(CODEXHOST_SIDEBAR_OWNED_SELECTOR)) return;

    const destination = event.target.closest(RAIL_DESTINATION_SELECTOR);
    if (destination) {
      maybePreserveCurrentHome(event, destination);
      navigateAway();
      return;
    }
    if (
      event.target.closest(SIDEBAR_THREAD_ROW_SELECTOR) ||
      event.target.closest("a[href]") ||
      event.target.closest("button")
    ) {
      navigateAway();
    }
  };

  const MutationObserverCtor = ownerWindow?.MutationObserver;
  const ResizeObserverCtor = ownerWindow?.ResizeObserver;
  const railMutations = MutationObserverCtor ? new MutationObserverCtor(checkNavigation) : null;
  const railResize = ResizeObserverCtor ? new ResizeObserverCtor(place) : null;
  // The rail or sidebar may be replaced by React; watching the body's direct children is
  // cheap and lets a remounted container be picked up again.
  const bodyMutations = MutationObserverCtor ? new MutationObserverCtor(checkNavigation) : null;

  function bindAnchor(): void {
    railMutations?.disconnect();
    railResize?.disconnect();
    if (anchor) {
      incrementRailOpen(anchor.element);
      railMutations?.observe(anchor.element, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["aria-current", "data-app-shell-floating-left-panel", "hidden"],
      });
      railResize?.observe(anchor.element);
    }
    if (anchor?.kind !== "rail") {
      const titlebar = pickVisibleElement(ownerDocument, TITLEBAR_SELECTOR);
      if (titlebar) railResize?.observe(titlebar);
    }
    place();
  }

  bindAnchor();
  if (ownerDocument.body) bodyMutations?.observe(ownerDocument.body, { childList: true });
  ownerDocument.addEventListener("click", onDocumentClick, true);
  ownerWindow?.addEventListener("resize", place);
  ownerWindow?.addEventListener("popstate", checkNavigation);
  ownerWindow?.addEventListener("hashchange", checkNavigation);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      railMutations?.disconnect();
      railResize?.disconnect();
      bodyMutations?.disconnect();
      ownerDocument.removeEventListener("click", onDocumentClick, true);
      ownerWindow?.removeEventListener("resize", place);
      ownerWindow?.removeEventListener("popstate", checkNavigation);
      ownerWindow?.removeEventListener("hashchange", checkNavigation);
      decrementRailOpen(anchor?.element ?? null);
      style.remove();
    },
  };
}
