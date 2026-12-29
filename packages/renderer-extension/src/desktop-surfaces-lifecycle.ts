/**
 * Codex Desktop lifecycle for single-source React Group Chats & Roles surfaces.
 * - Embeds the collapsible `群聊` section directly inside Codex Desktop's Thread sidebar
 *   (`[data-app-action-sidebar-scroll]`), matching Web parity.
 * - Mounts a native-matched `角色` entry on Codex Desktop's left navigation rail or single-column
 *   sidebar navigation list.
 * - Renders Roles, Group Chat, and Group Modals strictly inside the Main conversation pane
 *   (`main[data-app-shell-main-surface]`), leaving Codex's left rail and Thread sidebar visible
 *   and interactive.
 */
import {
  THREAD_OWNERSHIP_LIST_MAX_LENGTH,
  harnessModelRefKey,
  sameHarnessModelRef,
  type AgentRole,
  type HarnessPluginDescriptor,
  type HostThreadId,
  type ThreadHandoffParams,
  type ThreadHandoffResult,
} from "@codexhost/shared-contracts";
import { codexPagePath } from "./codex-schedule-navigation.js";
import { desktopLabels } from "./desktop-surfaces-labels.js";
import {
  HARNESS_PREFERENCES_UPDATED_EVENT,
  rendererHarnessPreferenceStatus,
  rendererHarnessPreferences,
  writeRendererHarnessPreferences,
} from "./renderer-harness-preferences.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import {
  mountRendererRailTooltip,
  type RendererRailTooltipPlacement,
} from "./renderer-rail-tooltip.js";
import type { RendererSettingsLocale } from "./settings/localization.js";
import { RELEASE_ANNOUNCEMENT_DIALOG_ATTRIBUTE } from "./settings/release-announcement-dialog.js";
import {
  findDockedLeftPanel,
  findSidebarNavListInsertionPoint,
  findTitlebarEndInsertionPoint,
  type SidebarActionMountMode,
} from "./settings/sidebar-slot.js";

export const ROLES_TRIGGER_ATTRIBUTE = "data-codexhost-roles-trigger";
export const SIDEBAR_GROUPS_HOST_ATTRIBUTE = "data-codexhost-sidebar-groups-host";
export const DESKTOP_SURFACE_HOST_ATTRIBUTE = "data-codexhost-desktop-surface-host";
export const RETURN_TO_GROUP_BANNER_ATTRIBUTE = "data-codexhost-return-group-banner";

const NAVIGATION_RAIL_SELECTOR = "nav[data-app-navigation-rail]";
const LEFT_PANEL_SELECTOR =
  "aside[data-app-shell-left-panel-appearance], #app-shell-sidebar, [data-sidebar-navigation-root]";
const SIDEBAR_SCROLL_SELECTOR = "[data-app-action-sidebar-scroll]";
const MAIN_SURFACE_SELECTOR = "main[data-app-shell-main-surface]";
const SURFACE_BACKING_SELECTOR = "[data-app-shell-surface-backing]";
const TITLEBAR_SELECTOR = "header[data-app-shell-titlebar]";
const TITLEBAR_START_SLOT_SELECTOR = '[data-app-shell-header-slot="start"]';
const TITLEBAR_END_SLOT_SELECTOR = '[data-app-shell-header-slot="end"]';
const TITLEBAR_WINDOW_CONTROLS_SELECTOR =
  '[data-window-controls], [data-app-shell-window-controls], [class*="window-controls"]';
const WINDOW_CONTROL_LABEL_RE =
  /\b(?:minimize|maximize|unmaximize|restore|close(?:\s+window)?)\b|最小化|最大化|还原|关闭窗口/iu;
const SURFACE_BASE_Z_INDEX = 40;
const SURFACE_MAX_Z_INDEX = 2147482700;
const MAC_TRAFFIC_LIGHTS_FALLBACK_WIDTH = 78;
const MAC_COLLAPSED_LEADING_FALLBACK_WIDTH = 148;
const NON_MAC_COLLAPSED_LEADING_FALLBACK_WIDTH = 52;
const COLLAPSED_SIDEBAR_THRESHOLD_PX = 160;
const WINDOWS_CONTROLS_FALLBACK_WIDTH = 138;
const DEFAULT_TITLEBAR_CUTOUT_HEIGHT = 44;
const TITLEBAR_LEADING_GAP_PX = 8;
const TITLEBAR_TRAILING_GAP_PX = 8;
const ACTIVE_PAGE_SELECTOR = '[data-app-shell-active-page="true"]';
const INACTIVE_PAGE_SELECTOR =
  '[data-app-shell-active-page="false"], [hidden], [inert], [aria-hidden="true"]';
const INACTIVE_PAGE_ALLOW_ARIA_HIDDEN_SELECTOR =
  '[data-app-shell-active-page="false"], [hidden], [inert]';
const RAIL_DESTINATION_SELECTOR = "[data-sidebar-destination]";
const NESTED_ROLES_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-menu-popup]",
  "[data-role-editor]",
  "[data-role-prompt-popover]",
  "[popover]",
].join(", ");
const DOCUMENT_MODAL_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
  `[${RELEASE_ANNOUNCEMENT_DIALOG_ATTRIBUTE}]`,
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

function hasVisibleOverlayInRoot(
  root: ParentNode,
  selector = NESTED_ROLES_OVERLAY_SELECTOR,
): boolean {
  for (const el of root.querySelectorAll(selector)) {
    if (isVisibleOverlayElement(el)) return true;
  }
  if (selector === NESTED_ROLES_OVERLAY_SELECTOR) {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot && hasVisibleOverlayInRoot(el.shadowRoot, selector)) return true;
    }
  }
  return false;
}
const RAIL_ICON_COLOR =
  "var(--color-text-secondary-ghost, light-dark(rgba(26, 28, 31, 0.56), rgba(255, 255, 255, 0.62)))";
const NAV_LIST_ITEM_COLOR =
  "var(--color-text-primary, light-dark(rgba(15, 17, 21, 0.8), rgba(255, 255, 255, 0.82)))";
const RAIL_ICON_HOVER_COLOR =
  "var(--color-text-secondary-ghost-hover, light-dark(#1a1c1f, #f5f5f5))";
const RAIL_ICON_HOVER_BACKGROUND =
  "var(--color-background-secondary-ghost-hover, light-dark(rgba(26, 28, 31, 0.06), rgba(255, 255, 255, 0.09)))";
const RAIL_ICON_FOCUS_RING = "2px solid var(--color-border-focus, light-dark(#0b75d1, #66aaf9))";
const HEADER_PILL_COLOR = "var(--color-text-primary, light-dark(#1f2328, #f0f2f5))";
const HEADER_PILL_BACKGROUND =
  "var(--color-background-secondary-ghost-hover, light-dark(rgba(26, 28, 31, 0.045), rgba(255, 255, 255, 0.07)))";
const HEADER_PILL_HOVER_BACKGROUND =
  "var(--color-background-secondary-ghost-active, light-dark(rgba(26, 28, 31, 0.095), rgba(255, 255, 255, 0.14)))";
const HEADER_PILL_BORDER =
  "1px solid var(--color-border-default, light-dark(rgba(26, 28, 31, 0.11), rgba(255, 255, 255, 0.14)))";

const CODEX_THINKING_OPTION_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

function formatCodexThinkingOptionLabel(optionId: string): string {
  return CODEX_THINKING_OPTION_LABELS[optionId.trim().toLowerCase()] ?? optionId;
}

type DesktopSurfaceKind = "groups" | "roles" | "group-modal";

interface DesktopGroupReturnTarget {
  readonly roomId: string;
  readonly title: string;
  readonly threadId: string;
}

/** How long native navigation may take to reach a member Thread before its return banner is dropped. */
const RETURN_BANNER_ARRIVAL_TIMEOUT_MS = 1500;

/** The `/local/:id` route of the active page; the tab router keeps `location` at `/index.html`. */
function readActiveThreadId(doc: Document, fallbackPath: string): string | null {
  const page = doc.querySelector(ACTIVE_PAGE_SELECTOR) ?? doc.querySelector(MAIN_SURFACE_SELECTOR);
  const route = (page && codexPagePath(page)) ?? fallbackPath;
  const encodedThread = /^\/local\/([^/]+)$/.exec(route)?.[1];
  if (!encodedThread) return null;
  try {
    return decodeURIComponent(encodedThread);
  } catch {
    // An invalid native route does not identify a Thread.
    return null;
  }
}

interface LifecycleThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly parentThreadId?: string | undefined;
  readonly pendingInteractionKind?: "approval" | "plan-review" | "question" | undefined;
  readonly failed?: boolean | undefined;
  /** Harness that owns a delegated child Thread; `"codex"` for native Codex Threads. */
  harnessId?: string | undefined;
}

interface DesktopSurfaceHandle {
  openRoom?(roomId: string): void;
  setActive?(active: boolean): void;
  unmount(): void;
}

interface DesktopHarnessModelItem {
  id: string;
  label: string;
  description?: string | undefined;
  isDefault?: boolean | undefined;
  supportsThinking?: boolean | undefined;
  thinkingOptions?: { id: string; label: string; isDefault?: boolean | undefined }[] | undefined;
  /** Selection keys of the speed variants this Model advertises. */
  fastModel?: string | undefined;
  ultrafastModel?: string | undefined;
  deferredThinkingValidation?: true | undefined;
}

interface DesktopHarnessIconItem {
  readonly id: string;
  readonly iconDataUrl?: string | undefined;
  readonly iconStyle?: HarnessPluginDescriptor["iconStyle"] | undefined;
}

interface DesktopHarnessItem {
  id: string;
  name: string;
  installed?: boolean | undefined;
  iconDataUrl?: string | undefined;
  iconStyle?: HarnessPluginDescriptor["iconStyle"] | undefined;
  models?: DesktopHarnessModelItem[] | undefined;
}

interface DesktopHarnessCatalogListener {
  onRequest(request: Promise<readonly DesktopHarnessItem[]>): void;
  onProgress(
    request: Promise<readonly DesktopHarnessItem[]>,
    items: readonly DesktopHarnessItem[],
  ): void;
  onReset(): void;
}

interface DesktopSurfacesAdapter {
  readonly locale: string;
  readonly colorScheme: "light" | "dark";
  readonly showGroupsInSidebar?: boolean | undefined;
  subscribeLocale(listener: (locale: string) => void): () => void;
  subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
  subscribeShowGroupsInSidebar?(listener: (visible: boolean) => void): () => void;
  setShowGroupsInSidebar?(visible: boolean): Promise<void>;
  setGroupMemberProjectExclusions?(threadIds: readonly string[]): void;
  getActiveThreadId(): string | null;
  subscribeActiveThread(listener: () => void): () => void;
  rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  subscribeGroupsChanged(listener: (event: { roomId?: string }) => void): () => void;
  subscribeRolesChanged?(listener: () => void): () => void;
  subscribeThreadTreeChanged?(listener: () => void): () => void;
  listThreads(): Promise<readonly LifecycleThreadSummary[]>;
  getHarnessIcons?(): readonly DesktopHarnessIconItem[];
  subscribeHarnessIcons?(listener: () => void): () => void;
  subscribeHarnessCatalog(listener: DesktopHarnessCatalogListener): () => void;
  getWorkspaceRoots(): readonly string[];
  openNativeThread(threadId: string, returnTarget?: DesktopGroupReturnTarget): Promise<void>;
  openRoleDraft(role: AgentRole): Promise<void>;
  handoffThread?(input: ThreadHandoffParams): Promise<ThreadHandoffResult>;
  onOpenGroup?(roomId: string): void;
  onOpenGroupModal?(): void;
  onRolesUpdated?(): void;
  onClose?(): void;
  onOpenSettings?(): void;
}

interface DesktopSettingsSurfaceHandle {
  hasOpenOverlay(): boolean;
  unmount(): void;
}

interface DesktopSurfacesRuntime {
  mount(
    kind: DesktopSurfaceKind,
    shadowRoot: ShadowRoot,
    adapter: DesktopSurfacesAdapter,
    options?: { readonly initialRoomId?: string | undefined },
  ): DesktopSurfaceHandle;
  mountGroupsSidebar?(
    shadowRoot: ShadowRoot,
    adapter: DesktopSurfacesAdapter,
    options?: { readonly isGroupMainActive?: () => boolean },
  ): DesktopSurfaceHandle;
  mountSettingsSurface?(
    kind: "extensions" | "mobile-web" | "session-import",
    shadowRoot: ShadowRoot,
    adapter: unknown,
  ): DesktopSettingsSurfaceHandle;
  resolveRoleAvatarUrl?(avatar: string): string;
}

declare global {
  interface Window {
    __codexhostDesktopSurfacesV1?: DesktopSurfacesRuntime;
    __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string;
  }
}

export interface DesktopSurfacesLifecycleOptions {
  setGroupMemberProjectExclusions?(threadIds: readonly string[]): void;
  refreshGroupProjectFilter?(): void;
  getClient(): RendererModelClient | null;
  getLocale(): RendererSettingsLocale;
  getWorkspaceRoots(): readonly string[];
  openThread(threadId: HostThreadId, signal: AbortSignal): Promise<void>;
  openRoleDraft(role: AgentRole, signal: AbortSignal): Promise<void>;
  /** Settings shell: closes before a surface opens, and opens from a surface's header entry. */
  settingsLifecycle?: { close(): void; openSettings?(): void };
  onRolesUpdated?(): void;
}

export interface DesktopSurfacesLifecycleControl {
  readonly activeKind: DesktopSurfaceKind | null;
  open(kind: DesktopSurfaceKind, roomId?: string): boolean;
  openRoleDraft(role: AgentRole): Promise<void>;
  close(): void;
  setLocale(locale: RendererSettingsLocale): void;
  refresh(): boolean;
  syncLocalHostClient(): void;
  syncHarnessPlugins(plugins: readonly HarnessPluginDescriptor[]): void;
  dispose(): void;
}

function isVisible(element: Element): boolean {
  const bounds = element.getBoundingClientRect();
  return bounds.width > 0 && bounds.height > 0;
}

function tooltipPlacementForMode(mode: SidebarActionMountMode): RendererRailTooltipPlacement {
  if (mode === "sidebar-footer") return "top";
  if (mode === "sidebar-header") return "bottom";
  return "right";
}

function pickVisibleElement(
  doc: Document,
  selector: string,
  {
    preferActivePage = false,
    allowAriaHidden = false,
  }: { readonly preferActivePage?: boolean; readonly allowAriaHidden?: boolean } = {},
): HTMLElement | null {
  const hiddenSelector = allowAriaHidden
    ? INACTIVE_PAGE_ALLOW_ARIA_HIDDEN_SELECTOR
    : INACTIVE_PAGE_SELECTOR;
  let fallback: HTMLElement | null = null;
  for (const element of doc.querySelectorAll<HTMLElement>(selector)) {
    if (!isVisible(element)) continue;
    if (element.closest(hiddenSelector)) continue;
    if (!preferActivePage || element.closest(ACTIVE_PAGE_SELECTOR)) return element;
    fallback ??= element;
  }
  return fallback;
}

function findMainSurface(doc: Document): HTMLElement | null {
  return (
    pickVisibleElement(doc, MAIN_SURFACE_SELECTOR, { preferActivePage: true }) ??
    pickVisibleElement(doc, "main", { preferActivePage: true })
  );
}

function findSurfaceBacking(doc: Document): HTMLElement | null {
  return pickVisibleElement(doc, SURFACE_BACKING_SELECTOR, { allowAriaHidden: true });
}

function findSidebarScroll(doc: Document): HTMLElement | null {
  return pickVisibleElement(doc, SIDEBAR_SCROLL_SELECTOR, { preferActivePage: true });
}

function resolveTitlebarBottom(
  doc: Document,
  rail: HTMLElement | null,
  dockedLeftPanel: HTMLElement | null,
): number {
  let top = 0;
  const titlebar = pickVisibleElement(doc, TITLEBAR_SELECTOR);
  if (titlebar) {
    const tbRect = titlebar.getBoundingClientRect();
    if (tbRect.top <= 4 && tbRect.height > 0 && tbRect.height <= 120) {
      top = Math.max(top, tbRect.bottom);
    }
  }
  if (rail && isVisible(rail)) {
    top = Math.max(top, rail.getBoundingClientRect().top);
  }
  if (dockedLeftPanel) {
    top = Math.max(top, dockedLeftPanel.getBoundingClientRect().top);
  }
  return top;
}

type DesktopPlatform = "macos" | "windows" | "linux" | "unknown";

interface WindowControlsOverlayLike {
  readonly visible?: boolean;
  getTitlebarAreaRect?(): DOMRect;
  addEventListener?(type: string, listener: EventListener): void;
  removeEventListener?(type: string, listener: EventListener): void;
}

interface WindowControlsOverlayMetrics {
  readonly leftInset: number;
  readonly rightInset: number;
  readonly height: number;
}

function detectDesktopPlatform(ownerWindow: Window, doc: Document): DesktopPlatform {
  const attr = doc.documentElement?.getAttribute("data-platform")?.trim().toLowerCase();
  if (attr === "darwin" || attr === "macos" || attr === "mac") return "macos";
  if (attr === "win32" || attr === "windows" || attr === "win") return "windows";
  if (attr === "linux") return "linux";

  const nav = ownerWindow.navigator as
    (Navigator & { readonly userAgentData?: { readonly platform?: string } }) | undefined;
  const rawPlatform = (nav?.userAgentData?.platform || nav?.platform || "").toLowerCase();
  const ua = (nav?.userAgent || "").toLowerCase();

  if (
    rawPlatform.includes("mac") ||
    rawPlatform.includes("darwin") ||
    ua.includes("macintosh") ||
    ua.includes("mac os x") ||
    /\bdarwin\b/u.test(ua)
  ) {
    return "macos";
  }
  if (/\bwin(?:32|64|dows)?\b/u.test(rawPlatform) || /\b(?:windows|win32|win64)\b/u.test(ua)) {
    return "windows";
  }
  if (
    rawPlatform.includes("linux") ||
    rawPlatform.includes("x11") ||
    (/\blinux\b/u.test(ua) && !/\bandroid\b/u.test(ua))
  ) {
    return "linux";
  }
  return "unknown";
}

function getWindowControlsOverlay(ownerWindow: Window): WindowControlsOverlayLike | null {
  const nav = ownerWindow.navigator as
    (Navigator & { readonly windowControlsOverlay?: WindowControlsOverlayLike }) | undefined;
  return nav?.windowControlsOverlay ?? null;
}

function readWindowControlsOverlay(
  ownerWindow: Window,
  viewportWidth: number,
): WindowControlsOverlayMetrics | null {
  const wco = getWindowControlsOverlay(ownerWindow);
  if (!wco?.visible || typeof wco.getTitlebarAreaRect !== "function") return null;
  try {
    const area = wco.getTitlebarAreaRect();
    if (!area || !(area.width > 0) || !(area.height > 0)) return null;
    const effectiveViewportWidth = Math.max(viewportWidth, Math.round(area.x + area.width));
    return {
      leftInset: Math.max(0, Math.round(area.x)),
      rightInset: Math.max(0, Math.round(effectiveViewportWidth - (area.x + area.width))),
      height: Math.max(0, Math.round(area.y + area.height)),
    };
  } catch {
    return null;
  }
}

function resolveSurfaceZIndex(
  doc: Document,
  ownerWindow: Window,
  titlebar: HTMLElement | null,
): number {
  if (!titlebar || typeof ownerWindow.getComputedStyle !== "function") {
    return SURFACE_BASE_Z_INDEX;
  }
  let titlebarZ = 0;
  for (
    let el: Element | null = titlebar;
    el && el !== doc.body && el !== doc.documentElement;
    el = el.parentElement
  ) {
    const parsed = Number.parseInt(ownerWindow.getComputedStyle(el).zIndex, 10);
    if (Number.isFinite(parsed) && parsed > titlebarZ) {
      titlebarZ = parsed;
    }
  }
  if (titlebarZ <= 0) return SURFACE_BASE_Z_INDEX;
  return Math.min(SURFACE_MAX_Z_INDEX, Math.max(SURFACE_BASE_Z_INDEX, titlebarZ + 1));
}

function measureTitlebarLeadingControlsEnd(
  titlebar: HTMLElement,
  titlebarRect: DOMRect,
  viewportWidth: number,
): number {
  const maxSlotRight = Math.min(320, viewportWidth * 0.45);
  const maxButtonLeft = Math.min(220, viewportWidth * 0.35);
  const maxButtonRight = Math.min(260, viewportWidth * 0.4);
  let maxRight = 0;

  for (const startSlot of titlebar.querySelectorAll<HTMLElement>(TITLEBAR_START_SLOT_SELECTOR)) {
    if (!isVisible(startSlot)) continue;
    const slotRect = startSlot.getBoundingClientRect();
    if (slotRect.top <= titlebarRect.bottom + 4 && slotRect.right <= maxSlotRight) {
      maxRight = Math.max(maxRight, slotRect.right);
    }
  }

  for (const button of titlebar.querySelectorAll<HTMLButtonElement>("button")) {
    if (!isVisible(button)) continue;
    if (
      button.closest(CODEXHOST_SIDEBAR_TRIGGER_SELECTOR) ||
      button.closest(`[${RETURN_TO_GROUP_BANNER_ATTRIBUTE}]`) ||
      button.closest(TITLEBAR_END_SLOT_SELECTOR) ||
      button.closest("[data-control-group]")
    ) {
      continue;
    }
    const btnRect = button.getBoundingClientRect();
    if (
      btnRect.top <= titlebarRect.bottom + 4 &&
      btnRect.left >= 0 &&
      btnRect.left < maxButtonLeft &&
      btnRect.right <= maxButtonRight &&
      btnRect.width <= 120
    ) {
      maxRight = Math.max(maxRight, btnRect.right);
    }
  }

  return Math.round(maxRight);
}

function measureTitlebarWindowControlsWidth(
  titlebar: HTMLElement,
  titlebarRect: DOMRect,
  viewportWidth: number,
): number {
  if (viewportWidth <= 0) return 0;
  let maxWidth = 0;

  for (const container of titlebar.querySelectorAll<HTMLElement>(
    TITLEBAR_WINDOW_CONTROLS_SELECTOR,
  )) {
    if (!isVisible(container)) continue;
    const rect = container.getBoundingClientRect();
    if (
      rect.top <= titlebarRect.bottom + 4 &&
      rect.right >= viewportWidth - 24 &&
      rect.left >= viewportWidth - 240 &&
      rect.width > 0 &&
      rect.width <= 240
    ) {
      maxWidth = Math.max(maxWidth, viewportWidth - rect.left);
    }
  }

  let leftmostButton = Number.POSITIVE_INFINITY;
  let rightmostButton = 0;
  for (const button of titlebar.querySelectorAll<HTMLButtonElement>("button")) {
    if (!isVisible(button)) continue;
    if (
      button.closest(CODEXHOST_SIDEBAR_TRIGGER_SELECTOR) ||
      button.closest(`[${RETURN_TO_GROUP_BANNER_ATTRIBUTE}]`)
    ) {
      continue;
    }
    const label = [
      button.getAttribute("aria-label") ?? "",
      button.getAttribute("title") ?? "",
      button.getAttribute("data-testid") ?? "",
    ].join(" ");
    if (!WINDOW_CONTROL_LABEL_RE.test(label)) continue;
    const btnRect = button.getBoundingClientRect();
    if (
      btnRect.top <= titlebarRect.bottom + 4 &&
      btnRect.left >= viewportWidth - 240 &&
      btnRect.right <= viewportWidth + 4
    ) {
      leftmostButton = Math.min(leftmostButton, btnRect.left);
      rightmostButton = Math.max(rightmostButton, btnRect.right);
    }
  }
  if (Number.isFinite(leftmostButton) && rightmostButton >= viewportWidth - 24) {
    maxWidth = Math.max(maxWidth, viewportWidth - leftmostButton);
  }

  return Math.round(maxWidth);
}

function resolveLeadingControlsEnd({
  platform,
  wco,
  titlebar,
  titlebarRect,
  dockedLeftPanel,
  hostLeft,
  viewportWidth,
}: {
  readonly platform: DesktopPlatform;
  readonly wco: WindowControlsOverlayMetrics | null;
  readonly titlebar: HTMLElement | null;
  readonly titlebarRect: DOMRect | null;
  readonly dockedLeftPanel: HTMLElement | null;
  readonly hostLeft: number;
  readonly viewportWidth: number;
}): number {
  const isSidebarCollapsed = !dockedLeftPanel || hostLeft < COLLAPSED_SIDEBAR_THRESHOLD_PX;
  if (!isSidebarCollapsed) {
    return wco?.leftInset ?? 0;
  }

  const measuredEnd =
    titlebar && titlebarRect
      ? measureTitlebarLeadingControlsEnd(titlebar, titlebarRect, viewportWidth)
      : 0;

  if (platform === "macos") {
    const trafficLightsEnd = Math.max(MAC_TRAFFIC_LIGHTS_FALLBACK_WIDTH, wco?.leftInset ?? 0);
    if (measuredEnd > 0) {
      return Math.max(trafficLightsEnd, measuredEnd + TITLEBAR_LEADING_GAP_PX);
    }
    return Math.max(trafficLightsEnd, MAC_COLLAPSED_LEADING_FALLBACK_WIDTH);
  }

  if (measuredEnd > 0) {
    return Math.max(wco?.leftInset ?? 0, measuredEnd + TITLEBAR_LEADING_GAP_PX);
  }
  if (wco && wco.leftInset > 0) {
    return wco.leftInset;
  }
  if (!dockedLeftPanel && titlebar && hostLeft < NON_MAC_COLLAPSED_LEADING_FALLBACK_WIDTH) {
    return NON_MAC_COLLAPSED_LEADING_FALLBACK_WIDTH;
  }
  return 0;
}

function resolveTrailingControlsWidth({
  platform,
  wco,
  titlebar,
  titlebarRect,
  viewportWidth,
}: {
  readonly platform: DesktopPlatform;
  readonly wco: WindowControlsOverlayMetrics | null;
  readonly titlebar: HTMLElement | null;
  readonly titlebarRect: DOMRect | null;
  readonly viewportWidth: number;
}): number {
  if (wco && wco.rightInset > 0) {
    return wco.rightInset;
  }
  if (titlebar && titlebarRect) {
    const domWidth = measureTitlebarWindowControlsWidth(titlebar, titlebarRect, viewportWidth);
    if (domWidth > 0) return domWidth;
  }
  if (platform === "windows") {
    return WINDOWS_CONTROLS_FALLBACK_WIDTH;
  }
  return 0;
}

function buildTitlebarCutoutClipPath(
  leadingCutout: number,
  trailingCutout: number,
  cutoutHeight: number,
  hostWidth: number,
): string {
  if (cutoutHeight <= 0 || (leadingCutout <= 0 && trailingCutout <= 0)) {
    return "";
  }
  if (hostWidth > 0 && leadingCutout + trailingCutout >= hostWidth) {
    return `inset(${cutoutHeight}px 0px 0px 0px)`;
  }
  if (leadingCutout > 0 && trailingCutout > 0) {
    return `polygon(${leadingCutout}px 0px, calc(100% - ${trailingCutout}px) 0px, calc(100% - ${trailingCutout}px) ${cutoutHeight}px, 100% ${cutoutHeight}px, 100% 100%, 0px 100%, 0px ${cutoutHeight}px, ${leadingCutout}px ${cutoutHeight}px)`;
  }
  if (leadingCutout > 0) {
    return `polygon(${leadingCutout}px 0px, 100% 0px, 100% 100%, 0px 100%, 0px ${cutoutHeight}px, ${leadingCutout}px ${cutoutHeight}px)`;
  }
  return `polygon(0px 0px, calc(100% - ${trailingCutout}px) 0px, calc(100% - ${trailingCutout}px) ${cutoutHeight}px, 100% ${cutoutHeight}px, 100% 100%, 0px 100%)`;
}

function readColorScheme(doc: Document | undefined): "light" | "dark" {
  const root = doc?.documentElement;
  if (!root) return "light";
  const theme = root.getAttribute?.("data-theme");
  if (theme === "dark" || theme === "light") return theme;
  if (root.classList?.contains("dark")) return "dark";
  if (root.classList?.contains("light")) return "light";
  const computed = doc.defaultView?.getComputedStyle?.(root).colorScheme;
  if (computed === "dark" || computed === "light") return computed;
  return doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function createRolesSvgIcon(doc: Document): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("width", "19");
  svg.setAttribute("height", "19");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.style.display = "block";
  svg.style.flexShrink = "0";
  const c = doc.createElementNS(ns, "circle");
  c.setAttribute("cx", "9");
  c.setAttribute("cy", "7");
  c.setAttribute("r", "4");
  svg.append(c);
  for (const d of [
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
    "M22 21v-2a4 4 0 0 0-3-3.87",
    "M16 3.13a4 4 0 0 1 0 7.75",
  ]) {
    const p = doc.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

interface RailTriggerHandle {
  readonly root: HTMLElement;
  setSelected(selected: boolean): void;
  setLabel(label: string): void;
  setMountMode(mode: SidebarActionMountMode): void;
  dispose(): void;
}

function createRolesRailTrigger(
  doc: Document,
  label: string,
  onClick: () => void,
  initialMode: SidebarActionMountMode = "rail",
): RailTriggerHandle {
  const root = doc.createElement("div");
  root.setAttribute(ROLES_TRIGGER_ATTRIBUTE, "roles");
  root.style.display = "flex";
  root.style.alignItems = "center";
  root.style.justifyContent = "center";
  root.style.flex = "0 0 auto";
  root.style.flexShrink = "0";

  const button = doc.createElement("button");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.style.position = "relative";
  button.style.display = "inline-flex";
  button.style.alignItems = "center";
  button.style.justifyContent = "center";
  button.style.flex = "0 0 auto";
  button.style.flexShrink = "0";
  button.style.boxSizing = "border-box";
  button.style.minWidth = "0";
  button.style.border = "0";
  button.style.background = "transparent";
  button.style.color = RAIL_ICON_COLOR;
  button.style.cursor = "pointer";
  button.style.outlineOffset = "2px";

  const icon = createRolesSvgIcon(doc);
  const labelEl = doc.createElement("span");
  labelEl.textContent = label;
  labelEl.style.overflow = "hidden";
  labelEl.style.textOverflow = "ellipsis";
  labelEl.style.whiteSpace = "nowrap";
  labelEl.style.minWidth = "0";
  labelEl.style.lineHeight = "20px";

  button.append(icon);
  root.append(button);

  let currentLabel = label;
  let currentMode: SidebarActionMountMode | null = null;
  let tooltip: ReturnType<typeof mountRendererRailTooltip> | null = null;
  let selected = false;
  let hovered = false;

  const renderEmphasis = (): void => {
    const emphasized = selected || hovered;
    const idleColor = currentMode === "sidebar-nav-list" ? NAV_LIST_ITEM_COLOR : RAIL_ICON_COLOR;
    button.style.background = emphasized ? RAIL_ICON_HOVER_BACKGROUND : "transparent";
    button.style.color = emphasized ? RAIL_ICON_HOVER_COLOR : idleColor;
    button.setAttribute("aria-pressed", String(selected));
  };

  const applyMountMode = (mode: SidebarActionMountMode): void => {
    if (mode === currentMode) return;
    currentMode = mode;
    const isNavList = mode === "sidebar-nav-list";
    root.setAttribute("data-codexhost-mount-surface", mode);
    root.style.width = isNavList ? "100%" : "";
    root.style.justifyContent = isNavList ? "flex-start" : "center";

    button.style.display = isNavList ? "flex" : "inline-flex";
    button.style.justifyContent = isNavList ? "flex-start" : "center";
    button.style.flex = isNavList ? "1 1 auto" : "0 0 auto";
    button.style.width = isNavList ? "100%" : "36px";
    button.style.height = isNavList ? "30px" : "36px";
    button.style.padding = isNavList ? "5px 8px" : "0";
    button.style.gap = isNavList ? "8px" : "0";
    button.style.borderRadius = isNavList ? "10px" : "12.5px";
    button.style.fontSize = isNavList ? "13px" : "";
    button.style.fontWeight = isNavList ? "430" : "";
    button.style.fontFamily = isNavList ? "inherit" : "";
    button.style.lineHeight = isNavList ? "20px" : "";
    button.style.textAlign = isNavList ? "left" : "";
    if (isNavList) {
      button.style.removeProperty("corner-shape");
    } else {
      button.style.setProperty("corner-shape", "superellipse(1.5)");
    }

    const iconSize = isNavList ? "16" : "19";
    icon.setAttribute("width", iconSize);
    icon.setAttribute("height", iconSize);
    icon.style.width = `${iconSize}px`;
    icon.style.height = `${iconSize}px`;

    if (isNavList) {
      if (labelEl.parentElement !== button) button.append(labelEl);
      tooltip?.dispose();
      tooltip = null;
    } else {
      labelEl.remove();
      if (!tooltip) {
        tooltip = mountRendererRailTooltip(button, currentLabel, tooltipPlacementForMode(mode));
      } else {
        tooltip.setPlacement(tooltipPlacementForMode(mode));
      }
    }
    renderEmphasis();
  };

  applyMountMode(initialMode);

  const onEnter = (): void => {
    hovered = true;
    renderEmphasis();
  };
  const onLeave = (): void => {
    hovered = false;
    renderEmphasis();
  };
  const onFocus = (): void => {
    if (button.matches(":focus-visible")) {
      button.style.outline = RAIL_ICON_FOCUS_RING;
    }
  };
  const onBlur = (): void => {
    button.style.outline = "";
  };
  button.addEventListener("pointerenter", onEnter);
  button.addEventListener("pointerleave", onLeave);
  button.addEventListener("focus", onFocus);
  button.addEventListener("blur", onBlur);
  button.addEventListener("click", onClick);

  return {
    root,
    setSelected(next: boolean): void {
      selected = next;
      renderEmphasis();
    },
    setLabel(nextLabel: string): void {
      currentLabel = nextLabel;
      button.setAttribute("aria-label", nextLabel);
      labelEl.textContent = nextLabel;
      tooltip?.setLabel(nextLabel);
    },
    setMountMode(mode: SidebarActionMountMode): void {
      applyMountMode(mode);
    },
    dispose(): void {
      tooltip?.dispose();
      tooltip = null;
      button.removeEventListener("pointerenter", onEnter);
      button.removeEventListener("pointerleave", onLeave);
      button.removeEventListener("focus", onFocus);
      button.removeEventListener("blur", onBlur);
      button.removeEventListener("click", onClick);
      root.remove();
    },
  };
}

function normalizeTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

const CODEXHOST_SIDEBAR_TRIGGER_SELECTOR = `[${ROLES_TRIGGER_ATTRIBUTE}], [data-codexhost-settings-trigger], [${SIDEBAR_GROUPS_HOST_ATTRIBUTE}]`;

/**
 * Where the `群聊` host belongs inside the Thread sidebar `scroll`: after the single-column
 * navigation options and right before the first native Thread section (`置顶`, else the first
 * section present), sharing the native section gap. The two-column layout keeps its navigation
 * in the outer rail, so the host stays first in `scroll`.
 */
function findSidebarGroupsInsertionPoint(scroll: HTMLElement): {
  readonly parent: HTMLElement;
  readonly before: ChildNode | null;
} {
  const nativeElement = (
    selector: string,
    navEl: HTMLElement | undefined,
  ): HTMLElement | undefined =>
    [...scroll.querySelectorAll<HTMLElement>(selector)].find(
      (element) =>
        !element.closest(CODEXHOST_SIDEBAR_TRIGGER_SELECTOR) && !navEl?.contains(element),
    );
  // The mounted host is skipped so the target keeps pointing at native content on later refreshes.
  const nextNativeSibling = (node: ChildNode | null): ChildNode | null => {
    while (node instanceof Element && node.hasAttribute(SIDEBAR_GROUPS_HOST_ATTRIBUTE)) {
      node = node.nextSibling;
    }
    return node;
  };
  const navEl = nativeElement(RAIL_DESTINATION_SELECTOR, undefined);
  if (navEl === undefined) {
    return { parent: scroll, before: nextNativeSibling(scroll.firstChild) };
  }
  // `置顶` and the other fold sections carry the section marker; an ungrouped project or Thread row
  // stands in while no section has rendered yet.
  const sectionEl =
    nativeElement("[data-app-action-sidebar-section]", navEl) ??
    nativeElement("[data-app-action-sidebar-project-row]", navEl) ??
    nativeElement("[data-app-action-sidebar-thread-row]", navEl);
  if (sectionEl === undefined) {
    const navParent = navEl.closest<HTMLElement>("[data-sidebar-nav-list]") ?? navEl.parentElement;
    if (navParent && navParent !== scroll && scroll.contains(navParent)) {
      return {
        parent: navParent.parentElement ?? scroll,
        before: nextNativeSibling(navParent.nextSibling),
      };
    }
    return { parent: scroll, before: nextNativeSibling(scroll.firstChild) };
  }
  const navAncestors = new Set<Element | null>([navEl]);
  for (let node = navEl.parentElement; node && scroll.contains(node); node = node.parentElement) {
    navAncestors.add(node);
  }
  let sectionBranch: Element = sectionEl;
  while (sectionBranch.parentElement && !navAncestors.has(sectionBranch.parentElement)) {
    sectionBranch = sectionBranch.parentElement;
  }
  return { parent: sectionBranch.parentElement ?? scroll, before: sectionBranch };
}

export function installDesktopSurfacesLifecycle(
  ownerWindow: Window = window,
  options: DesktopSurfacesLifecycleOptions,
): DesktopSurfacesLifecycleControl {
  const doc = ownerWindow?.document;
  if (!doc || typeof doc.querySelector !== "function") {
    return {
      get activeKind() {
        return null;
      },
      open: () => false,
      openRoleDraft: async () => undefined,
      close: () => {},
      setLocale: () => {},
      refresh: () => false,
      syncLocalHostClient: () => {},
      syncHarnessPlugins: () => {},
      dispose: () => {},
    };
  }
  let locale: RendererSettingsLocale = options.getLocale();
  let scheme: "light" | "dark" = readColorScheme(doc);
  let activeKind: DesktopSurfaceKind | null = null;
  let hostContainer: HTMLElement | null = null;
  let mountedHandle: DesktopSurfaceHandle | null = null;
  let sidebarHost: HTMLElement | null = null;
  let sidebarHandle: DesktopSurfaceHandle | null = null;
  let rolesTrigger: RailTriggerHandle | null = null;
  let returnBannerEl: HTMLElement | null = null;
  let returnTarget: DesktopGroupReturnTarget | null = null;
  // Native navigation passes through a non-Thread route before reaching the target, so a
  // banner shown before arrival must not read that transition as "the user navigated away".
  let pendingArrival: {
    readonly threadId: string;
    readonly fromThreadId: string | null;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let openThreadController: AbortController | null = null;
  let roleOpeningSettled: Promise<void> | undefined;
  let observedResizeTargets: HTMLElement[] = [];
  let mainResizeObserver: ResizeObserver | null = null;
  let disposed = false;

  const localeListeners = new Set<(next: string) => void>();
  const schemeListeners = new Set<(next: "light" | "dark") => void>();
  const showGroupsListeners = new Set<(visible: boolean) => void>();
  const activeThreadListeners = new Set<() => void>();
  let activeThreadId: string | null = null;
  let showGroupsInSidebar: boolean =
    rendererHarnessPreferences("local")?.values.showGroupChatsInSidebar ?? true;

  const syncShowGroupsFromPrefs = (): void => {
    if (rendererHarnessPreferenceStatus("local") === "pending") return;
    const next = rendererHarnessPreferences("local")?.values.showGroupChatsInSidebar ?? true;
    if (next === showGroupsInSidebar) return;
    showGroupsInSidebar = next;
    for (const listener of [...showGroupsListeners]) listener(showGroupsInSidebar);
  };
  ownerWindow.addEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, syncShowGroupsFromPrefs);

  const syncColorScheme = (): void => {
    const next = readColorScheme(doc);
    if (next === scheme) return;
    scheme = next;
    for (const listener of [...schemeListeners]) listener(scheme);
  };

  const media = ownerWindow.matchMedia?.("(prefers-color-scheme: dark)");
  media?.addEventListener?.("change", syncColorScheme);
  const ObserverCtor = (ownerWindow as Window & typeof globalThis).MutationObserver;
  const themeObserver = ObserverCtor ? new ObserverCtor(syncColorScheme) : null;
  if (doc.documentElement) {
    themeObserver?.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class", "style"],
    });
  }

  const syncResizeObservers = (targets: readonly HTMLElement[]): void => {
    const unchanged =
      targets.length === observedResizeTargets.length &&
      targets.every((target, index) => target === observedResizeTargets[index]);
    if (unchanged) return;
    mainResizeObserver?.disconnect();
    mainResizeObserver = null;
    observedResizeTargets = [...targets];
    if (targets.length === 0) return;
    const ResizeObsCtor = (ownerWindow as Window & typeof globalThis).ResizeObserver;
    if (!ResizeObsCtor) return;
    mainResizeObserver = new ResizeObsCtor(() => syncHostBounds());
    for (const target of targets) {
      mainResizeObserver.observe(target);
    }
  };

  const syncHostBounds = (): void => {
    if (!hostContainer) return;
    const main = findMainSurface(doc);
    const dockedLeftPanel = findDockedLeftPanel(doc);
    const surfaceBacking = findSurfaceBacking(doc);
    const rail = doc.querySelector<HTMLElement>(NAVIGATION_RAIL_SELECTOR);
    const titlebar = pickVisibleElement(doc, TITLEBAR_SELECTOR);
    const titlebarBottom = resolveTitlebarBottom(doc, rail, dockedLeftPanel);
    const observeTargets = [main, dockedLeftPanel, surfaceBacking, titlebar].filter(
      (element): element is HTMLElement => element !== null,
    );
    syncResizeObservers(observeTargets);

    if (activeKind !== "group-modal") {
      hostContainer.style.zIndex = String(resolveSurfaceZIndex(doc, ownerWindow, titlebar));
    }

    let left: number;
    let hostRight = 0;
    let hasMainBounds = false;
    const top = 0;

    if (main) {
      const rect = main.getBoundingClientRect();
      left = Math.round(rect.left);
      hostRight = Math.round(rect.right);
      hasMainBounds = true;
      const width = Math.max(0, hostRight - left);
      const height = Math.max(0, Math.round(rect.bottom) - top);
      const cornerSource = surfaceBacking ?? main;
      const computedCorner = cornerSource
        ? ownerWindow.getComputedStyle?.(cornerSource)
        : undefined;
      hostContainer.style.left = `${left}px`;
      hostContainer.style.top = `${top}px`;
      hostContainer.style.width = `${width}px`;
      hostContainer.style.height = `${height}px`;
      hostContainer.style.right = "auto";
      hostContainer.style.bottom = "auto";
      hostContainer.style.borderTopLeftRadius = "0px";
      hostContainer.style.borderBottomLeftRadius = computedCorner?.borderBottomLeftRadius ?? "";
    } else {
      const railRect = rail && isVisible(rail) ? rail.getBoundingClientRect() : null;
      const asideRect = dockedLeftPanel?.getBoundingClientRect() ?? null;
      const backingRect = surfaceBacking?.getBoundingClientRect() ?? null;
      left = Math.round(
        Math.max(railRect?.right ?? 0, asideRect?.right ?? 0, backingRect?.left ?? 0),
      );
      hostContainer.style.left = `${left}px`;
      hostContainer.style.top = `${top}px`;
      hostContainer.style.right = "0";
      hostContainer.style.bottom = "0";
      hostContainer.style.width = "auto";
      hostContainer.style.height = "auto";
      hostContainer.style.borderTopLeftRadius = "0px";
      hostContainer.style.borderBottomLeftRadius = "";
    }

    hostContainer.style.setProperty("--codexhost-surface-inset-left", `${left}px`);
    hostContainer.style.setProperty("--codexhost-surface-inset-top", `${top}px`);

    if (activeKind === "group-modal") {
      hostContainer.style.clipPath = "";
      hostContainer.style.setProperty("--codexhost-surface-leading-clearance", "0px");
      hostContainer.style.setProperty("--codexhost-surface-trailing-clearance", "0px");
      hostContainer.style.setProperty("--codexhost-surface-titlebar-height", "0px");
      return;
    }

    const titlebarRect = titlebar ? titlebar.getBoundingClientRect() : null;
    const viewportWidth = Math.max(
      ownerWindow.innerWidth || 0,
      doc.documentElement?.clientWidth || 0,
      Math.round(titlebarRect?.right ?? 0),
      hostRight,
    );
    const effectiveHostRight = hasMainBounds ? hostRight : viewportWidth;
    const effectiveHostWidth = Math.max(0, effectiveHostRight - left);
    const platform = detectDesktopPlatform(ownerWindow, doc);
    const wco = readWindowControlsOverlay(ownerWindow, viewportWidth);
    const leadingEnd = resolveLeadingControlsEnd({
      platform,
      wco,
      titlebar,
      titlebarRect,
      dockedLeftPanel,
      hostLeft: left,
      viewportWidth,
    });
    const trailingWidth = resolveTrailingControlsWidth({
      platform,
      wco,
      titlebar,
      titlebarRect,
      viewportWidth,
    });
    const leadingCutout = leadingEnd > 0 ? Math.max(0, Math.round(leadingEnd - left)) : 0;
    const trailingCutout =
      trailingWidth > 0
        ? Math.max(0, Math.round(effectiveHostRight - (viewportWidth - trailingWidth)))
        : 0;
    const cutoutHeight =
      leadingCutout > 0 || trailingCutout > 0
        ? Math.round(Math.max(titlebarBottom, wco?.height ?? 0) || DEFAULT_TITLEBAR_CUTOUT_HEIGHT)
        : 0;

    hostContainer.style.clipPath = buildTitlebarCutoutClipPath(
      leadingCutout,
      trailingCutout,
      cutoutHeight,
      effectiveHostWidth,
    );
    hostContainer.style.setProperty(
      "--codexhost-surface-leading-clearance",
      `${leadingCutout > 0 ? leadingCutout + TITLEBAR_LEADING_GAP_PX : 0}px`,
    );
    hostContainer.style.setProperty(
      "--codexhost-surface-trailing-clearance",
      `${trailingCutout > 0 ? trailingCutout + TITLEBAR_TRAILING_GAP_PX : 0}px`,
    );
    hostContainer.style.setProperty("--codexhost-surface-titlebar-height", `${cutoutHeight}px`);
  };

  ownerWindow.addEventListener("resize", syncHostBounds);
  const windowControlsOverlay = getWindowControlsOverlay(ownerWindow);
  windowControlsOverlay?.addEventListener?.("geometrychange", syncHostBounds);

  // Clicking any native thread row, rail destination, or New Thread button in Codex's left panel
  // dismisses our Main-pane surface so the user lands directly on the native destination.
  const onDocumentClickCapture = (event: MouseEvent): void => {
    if (activeKind === null) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (hostContainer?.contains(target)) return;
    if (target.closest(`[${ROLES_TRIGGER_ATTRIBUTE}]`)) return;
    if (target.closest(`[${SIDEBAR_GROUPS_HOST_ATTRIBUTE}]`)) return;
    if (target.closest(`[${RETURN_TO_GROUP_BANNER_ATTRIBUTE}]`)) return;
    if (target.closest("[data-codexhost-settings-trigger]")) return;
    // Thread rows and rail destinations are unambiguous navigation, independent of which
    // layout marker the current Desktop puts on its sidebar.
    if (
      target.closest("[data-app-action-sidebar-thread-row]") ||
      target.closest(RAIL_DESTINATION_SELECTOR)
    ) {
      close();
      return;
    }
    const leftPanel = target.closest(LEFT_PANEL_SELECTOR);
    if (!leftPanel) return;
    // Ignore pure collapse/toggle clicks that do not navigate (e.g., section fold headers);
    // close on links or interactive buttons inside the sidebar.
    if (target.closest("a[href]") || target.closest("button")) {
      close();
    }
  };
  doc.addEventListener("click", onDocumentClickCapture, true);

  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (activeKind !== "roles" && activeKind !== "groups") return;
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    if (ownerWindow.__codexhostSettingsShellV1?.open) return;
    if (hostContainer?.shadowRoot && hasVisibleOverlayInRoot(hostContainer.shadowRoot)) return;
    if (hasVisibleOverlayInRoot(doc, DOCUMENT_MODAL_OVERLAY_SELECTOR)) return;
    const target =
      typeof event.composedPath === "function" ? event.composedPath()[0] : event.target;
    if (isEditableElement(target) || isEditableElement(deepActiveElement(doc))) return;
    event.preventDefault();
    close();
  };
  const onWindowPopState = (): void => {
    if (activeKind === "roles") close();
  };
  doc.addEventListener("keydown", onDocumentKeyDown);
  ownerWindow.addEventListener("popstate", onWindowPopState);

  const removeReturnBanner = (): void => {
    if (pendingArrival) ownerWindow.clearTimeout(pendingArrival.timer);
    pendingArrival = null;
    returnBannerEl?.remove();
    returnBannerEl = null;
    returnTarget = null;
  };

  const syncReturnBannerPlacement = (): void => {
    if (!returnBannerEl || disposed) return;
    const titlebarEnd = findTitlebarEndInsertionPoint(doc);
    if (titlebarEnd && !titlebarEnd.parent.matches(TITLEBAR_SELECTOR)) {
      const settingsAnchor = titlebarEnd.parent.querySelector("[data-codexhost-settings-trigger]");
      const desiredBefore =
        settingsAnchor && settingsAnchor.parentElement === titlebarEnd.parent
          ? settingsAnchor
          : titlebarEnd.before;
      returnBannerEl.setAttribute("data-codexhost-return-group-placement", "header");
      returnBannerEl.style.position = "";
      returnBannerEl.style.top = "";
      returnBannerEl.style.right = "";
      returnBannerEl.style.zIndex = "";
      returnBannerEl.style.height = "28px";
      returnBannerEl.style.padding = "0 4px 0 10px";
      returnBannerEl.style.background = HEADER_PILL_BACKGROUND;
      returnBannerEl.style.border = HEADER_PILL_BORDER;
      returnBannerEl.style.boxShadow = "none";
      if (
        returnBannerEl.parentElement !== titlebarEnd.parent ||
        (desiredBefore !== returnBannerEl && returnBannerEl.nextSibling !== desiredBefore)
      ) {
        titlebarEnd.parent.insertBefore(returnBannerEl, desiredBefore);
      }
      return;
    }

    if (!doc.body) return;
    const rail = doc.querySelector<HTMLElement>(NAVIGATION_RAIL_SELECTOR);
    const titlebarBottom = resolveTitlebarBottom(doc, rail, findDockedLeftPanel(doc));
    const floatingTop = titlebarBottom > 0 ? Math.round(titlebarBottom) + 10 : 12;
    returnBannerEl.setAttribute("data-codexhost-return-group-placement", "floating");
    returnBannerEl.style.position = "fixed";
    returnBannerEl.style.top = `${floatingTop}px`;
    returnBannerEl.style.right = "16px";
    returnBannerEl.style.zIndex = "2147483000";
    returnBannerEl.style.height = "28px";
    returnBannerEl.style.padding = "0 4px 0 10px";
    returnBannerEl.style.background =
      "var(--color-background-surface, light-dark(#ffffff, #23262b))";
    returnBannerEl.style.border =
      "1px solid var(--color-border-default, light-dark(rgba(0,0,0,0.12), rgba(255,255,255,0.14)))";
    returnBannerEl.style.boxShadow = "0 6px 20px rgba(0, 0, 0, 0.14)";
    if (returnBannerEl.parentElement !== doc.body) {
      doc.body.append(returnBannerEl);
    }
  };

  const showReturnBanner = (target: DesktopGroupReturnTarget): void => {
    removeReturnBanner();
    if (disposed || !doc.body) return;
    returnTarget = target;
    const labels = desktopLabels(locale);
    const wrap = doc.createElement("div");
    wrap.setAttribute(RETURN_TO_GROUP_BANNER_ATTRIBUTE, target.roomId);
    wrap.style.boxSizing = "border-box";
    wrap.style.display = "inline-flex";
    wrap.style.alignItems = "center";
    wrap.style.flex = "0 0 auto";
    wrap.style.flexShrink = "0";
    wrap.style.maxWidth = "240px";
    wrap.style.gap = "2px";
    wrap.style.borderRadius = "999px";
    wrap.style.color = HEADER_PILL_COLOR;
    wrap.style.fontFamily =
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif';
    wrap.style.fontSize = "12px";
    wrap.style.fontWeight = "500";
    wrap.style.lineHeight = "1";
    wrap.style.pointerEvents = "auto";
    wrap.style.setProperty("-webkit-app-region", "no-drag");

    const backBtn = doc.createElement("button");
    backBtn.type = "button";
    backBtn.textContent = labels.returnToGroup(target.title);
    backBtn.title = labels.returnToGroup(target.title);
    backBtn.style.border = "0";
    backBtn.style.background = "transparent";
    backBtn.style.color = "inherit";
    backBtn.style.font = "inherit";
    backBtn.style.cursor = "pointer";
    backBtn.style.padding = "2px 4px";
    backBtn.style.minWidth = "0";
    backBtn.style.overflow = "hidden";
    backBtn.style.textOverflow = "ellipsis";
    backBtn.style.whiteSpace = "nowrap";
    backBtn.style.pointerEvents = "auto";
    backBtn.style.setProperty("-webkit-app-region", "no-drag");
    backBtn.addEventListener("pointerenter", () => {
      if (wrap.getAttribute("data-codexhost-return-group-placement") === "header") {
        wrap.style.background = HEADER_PILL_HOVER_BACKGROUND;
      }
    });
    backBtn.addEventListener("pointerleave", () => {
      if (wrap.getAttribute("data-codexhost-return-group-placement") === "header") {
        wrap.style.background = HEADER_PILL_BACKGROUND;
      }
    });
    backBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const roomId = target.roomId;
      removeReturnBanner();
      open("groups", roomId);
    });

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", labels.dismiss);
    closeBtn.style.border = "0";
    closeBtn.style.background = "transparent";
    closeBtn.style.color = "var(--color-text-secondary, light-dark(#666, #aaa))";
    closeBtn.style.fontSize = "14px";
    closeBtn.style.lineHeight = "1";
    closeBtn.style.cursor = "pointer";
    closeBtn.style.flex = "0 0 auto";
    closeBtn.style.width = "20px";
    closeBtn.style.height = "20px";
    closeBtn.style.display = "inline-flex";
    closeBtn.style.alignItems = "center";
    closeBtn.style.justifyContent = "center";
    closeBtn.style.padding = "0";
    closeBtn.style.borderRadius = "999px";
    closeBtn.style.pointerEvents = "auto";
    closeBtn.style.setProperty("-webkit-app-region", "no-drag");
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      removeReturnBanner();
    });

    wrap.append(backBtn, closeBtn);
    returnBannerEl = wrap;
    syncReturnBannerPlacement();
  };

  const updateSelectionState = (): void => {
    rolesTrigger?.setSelected(activeKind === "roles");
    sidebarHandle?.setActive?.(activeKind === "groups");
    if (!activeThreadListeners.size && !returnTarget) return;
    const next = readActiveThreadId(doc, ownerWindow.location.pathname);
    if (returnTarget) {
      if (next === returnTarget.threadId) {
        if (pendingArrival) ownerWindow.clearTimeout(pendingArrival.timer);
        pendingArrival = null;
      } else if (!pendingArrival || (next !== null && next !== pendingArrival.fromThreadId)) {
        removeReturnBanner();
      }
    }
    if (next === activeThreadId) return;
    activeThreadId = next;
    options.refreshGroupProjectFilter?.();
    for (const listener of activeThreadListeners) listener();
  };

  const close = (): void => {
    if (activeKind === null && !hostContainer) return;
    activeKind = null;
    mountedHandle?.unmount();
    mountedHandle = null;
    mainResizeObserver?.disconnect();
    mainResizeObserver = null;
    observedResizeTargets = [];
    hostContainer?.remove();
    hostContainer = null;
    updateSelectionState();
  };

  const MAX_THREAD_LIST_PAGES = 20;
  let inFlightThreads: {
    readonly client: RendererModelClient;
    readonly promise: Promise<LifecycleThreadSummary[]>;
  } | null = null;
  const listThreads = async () => {
    const client = options.getClient();
    const sendRequest = client?.sendDesktopSurfaceRequest;
    if (!client || !sendRequest) return [];
    if (inFlightThreads && inFlightThreads.client === client) {
      return inFlightThreads.promise;
    }
    const work = (async () => {
      const treeParentsPromise = sendRequest<{ parents?: Record<string, string> }>(
        "codexhost/thread/tree/read",
        {},
      )
        .then((res) =>
          res && typeof res.parents === "object" && res.parents !== null ? res.parents : {},
        )
        .catch(() => ({}) as Record<string, string>);
      const result: LifecycleThreadSummary[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let treeParents: Record<string, string> | undefined;
      for (let page = 0; page < MAX_THREAD_LIST_PAGES; page += 1) {
        const raw = await sendRequest<{
          data?: readonly Record<string, unknown>[];
          nextCursor?: string | null;
        }>("thread/list", cursor !== undefined ? { limit: 100, cursor } : { limit: 100 });
        treeParents ??= await treeParentsPromise;
        const rows = Array.isArray(raw?.data) ? raw.data : [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const id = typeof row.id === "string" ? row.id : "";
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          const title =
            (typeof row.name === "string" && row.name.trim()) ||
            (typeof row.title === "string" && row.title.trim()) ||
            (typeof row.preview === "string" && row.preview.trim().slice(0, 80)) ||
            id.slice(0, 8);
          const cwd = typeof row.cwd === "string" ? row.cwd : "";
          const status = row.status as { type?: unknown; activeFlags?: unknown } | undefined;
          const activeFlags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
          const pendingInteractionKind = activeFlags.includes("waitingOnApproval")
            ? ("approval" as const)
            : activeFlags.includes("waitingOnUserInput")
              ? ("question" as const)
              : undefined;
          const failed = status?.type === "systemError";
          const parentThreadId =
            Object.hasOwn(treeParents, id) && typeof treeParents[id] === "string" && treeParents[id]
              ? treeParents[id]
              : undefined;
          result.push({
            id,
            title,
            cwd,
            updatedAt: normalizeTimestampMs(row.updatedAt ?? row.createdAt),
            running: status?.type === "active",
            ...(parentThreadId !== undefined ? { parentThreadId } : {}),
            ...(pendingInteractionKind !== undefined ? { pendingInteractionKind } : {}),
            ...(failed ? { failed: true } : {}),
          });
        }
        const nextCursor =
          typeof raw?.nextCursor === "string" && raw.nextCursor.length > 0
            ? raw.nextCursor
            : undefined;
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      const childIds = treeParents
        ? result.filter((thread) => Object.hasOwn(treeParents, thread.id)).map(({ id }) => id)
        : [];
      for (let index = 0; index < childIds.length; index += THREAD_OWNERSHIP_LIST_MAX_LENGTH) {
        const threadIds = childIds.slice(index, index + THREAD_OWNERSHIP_LIST_MAX_LENGTH);
        // Ownership only decorates the icon: a Host that cannot answer leaves it unset.
        const ownership = await Promise.resolve()
          .then(() => client.listThreadOwnership({ threadIds: threadIds as HostThreadId[] }))
          .catch(() => null);
        if (!ownership) continue;
        const harnessByThreadId = new Map(
          ownership.threads.map((thread) => [
            thread.threadId,
            thread.owner === "external" ? thread.harnessId : "codex",
          ]),
        );
        for (const thread of result) {
          const harnessId = harnessByThreadId.get(thread.id as HostThreadId);
          if (harnessId !== undefined) thread.harnessId = harnessId;
        }
      }
      return result;
    })().finally(() => {
      if (inFlightThreads?.client === client) inFlightThreads = null;
    });
    inFlightThreads = { client, promise: work };
    return work;
  };

  const HARNESS_CATALOG_CACHE_TTL_MS = 60_000;
  const HARNESS_CATALOG_DISCOVERY_TIMEOUT_MS = 10_000;

  let cachedHarnesses: {
    readonly client: RendererModelClient;
    readonly items: DesktopHarnessItem[];
    readonly expiresAt: number;
  } | null = null;
  let inFlightHarnesses: {
    readonly client: RendererModelClient;
    readonly promise: Promise<DesktopHarnessItem[]>;
    progress?: readonly DesktopHarnessItem[];
  } | null = null;

  const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = ownerWindow.setTimeout(() => reject(new Error("timed out")), ms);
      promise.then(
        (value) => {
          ownerWindow.clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          ownerWindow.clearTimeout(timer);
          reject(error);
        },
      );
    });

  const listHarnesses = (client: RendererModelClient): Promise<DesktopHarnessItem[]> => {
    if (
      cachedHarnesses &&
      cachedHarnesses.client === client &&
      Date.now() < cachedHarnesses.expiresAt
    ) {
      return Promise.resolve(cachedHarnesses.items);
    }
    if (inFlightHarnesses && inFlightHarnesses.client === client) {
      return inFlightHarnesses.promise;
    }

    const codexEntry: DesktopHarnessItem = { id: "codex", name: "Codex", installed: true };
    const sameClientCache = cachedHarnesses?.client === client ? cachedHarnesses.items : null;
    let hasFailure = false;
    let pluginListFailed = false;

    const work: Promise<DesktopHarnessItem[]> = (async () => {
      const out: DesktopHarnessItem[] = [codexEntry];
      const reported = new Map(sameClientCache?.map((item) => [item.id, item]) ?? []);
      let pluginIds = [...reported.keys()].filter((id) => id !== "codex");
      const publishProgress = (entry: DesktopHarnessItem): void => {
        const active = inFlightHarnesses;
        if (active?.promise !== work || harnessCatalogClient !== client) return;
        reported.set(entry.id, entry);
        const items = [
          reported.get("codex") ?? codexEntry,
          ...pluginIds.map((id) => reported.get(id)).filter((item) => item !== undefined),
        ];
        active.progress = items;
        for (const listener of [...harnessCatalogListeners]) listener.onProgress(work, items);
      };

      const loadCodexModels = async (): Promise<void> => {
        if (!client.sendDesktopSurfaceRequest) return;
        try {
          const raw = await withTimeout(
            client.sendDesktopSurfaceRequest<{
              data?: readonly Record<string, unknown>[];
            }>("model/list", {}),
            HARNESS_CATALOG_DISCOVERY_TIMEOUT_MS,
          );
          const rows = Array.isArray(raw?.data) ? raw.data : [];
          const models: DesktopHarnessModelItem[] = [];
          for (const row of rows) {
            if (!row || typeof row !== "object") continue;
            const id =
              typeof row.model === "string" ? row.model : typeof row.id === "string" ? row.id : "";
            if (!id) continue;
            const label =
              (typeof row.displayName === "string" && row.displayName.trim()) ||
              (typeof row.name === "string" && row.name.trim()) ||
              id;
            const effortsRaw = Array.isArray(row.supportedReasoningEfforts)
              ? row.supportedReasoningEfforts
              : [];
            const defaultEffort =
              typeof row.defaultReasoningEffort === "string"
                ? row.defaultReasoningEffort
                : undefined;
            const thinkingOptions = effortsRaw
              .map((entry: unknown) => {
                if (!entry || typeof entry !== "object") return null;
                const rec = entry as Record<string, unknown>;
                const optId =
                  typeof rec.reasoningEffort === "string"
                    ? rec.reasoningEffort
                    : typeof rec.id === "string"
                      ? rec.id
                      : "";
                if (!optId) return null;
                return {
                  id: optId,
                  label: formatCodexThinkingOptionLabel(optId),
                  ...(optId === defaultEffort ? { isDefault: true } : {}),
                };
              })
              .filter(
                (
                  item: { id: string; label: string; isDefault?: boolean } | null,
                ): item is { id: string; label: string; isDefault?: boolean } => item !== null,
              );
            const serviceTiers: unknown[] = Array.isArray(row.serviceTiers)
              ? row.serviceTiers.map((tier: unknown) => (tier as { id?: unknown } | null)?.id)
              : [];
            models.push({
              id,
              label,
              ...(typeof row.description === "string" && row.description.trim()
                ? { description: row.description.trim() }
                : {}),
              ...(row.isDefault === true ? { isDefault: true } : {}),
              ...(thinkingOptions.length > 0 ? { supportsThinking: true, thinkingOptions } : {}),
              ...(serviceTiers.includes("priority")
                ? { fastModel: harnessModelRefKey({ id, serviceTier: "priority" }) }
                : {}),
              ...(serviceTiers.includes("ultrafast")
                ? { ultrafastModel: harnessModelRefKey({ id, serviceTier: "ultrafast" }) }
                : {}),
            });
          }
          const configRaw = await withTimeout(
            client.sendDesktopSurfaceRequest<{
              config?: { model?: unknown } | null;
            }>("config/read", { includeLayers: false }),
            HARNESS_CATALOG_DISCOVERY_TIMEOUT_MS,
          ).catch(() => undefined);
          const configuredModel =
            typeof configRaw?.config?.model === "string" && configRaw.config.model.trim().length > 0
              ? configRaw.config.model.trim()
              : undefined;
          if (configuredModel !== undefined) {
            let matched = false;
            for (const model of models) {
              if (model.id === configuredModel) {
                model.isDefault = true;
                matched = true;
              } else if (model.isDefault) {
                delete model.isDefault;
              }
            }
            if (!matched) {
              models.unshift({
                id: configuredModel,
                label: configuredModel,
                isDefault: true,
              });
            }
          }
          if (models.length > 0) {
            codexEntry.models = models;
            publishProgress(codexEntry);
          }
        } catch {
          hasFailure = true;
        }
      };

      const loadPluginHarnesses = async (): Promise<void> => {
        if (!client.listHarnessPlugins) return;
        try {
          const plugins = await withTimeout(
            client.listHarnessPlugins(),
            HARNESS_CATALOG_DISCOVERY_TIMEOUT_MS,
          );
          const descriptors = plugins.plugins.filter(
            (plugin) => plugin.kind !== "usage" && plugin.id !== "codex",
          );
          pluginIds = descriptors.map(({ id }) => id);
          const inspected = await Promise.all(
            descriptors.map(async (plugin): Promise<DesktopHarnessItem> => {
              const iconDataUrl =
                typeof plugin.icon === "string" && plugin.icon.startsWith("data:")
                  ? plugin.icon
                  : undefined;
              const entry: DesktopHarnessItem = {
                id: plugin.id,
                name: plugin.name || plugin.id,
                installed: false,
                ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
                ...(plugin.iconStyle !== undefined ? { iconStyle: plugin.iconStyle } : {}),
              };
              try {
                // Bulk catalog inspection uses background priority so it does not compete with
                // native Thread/Composer interactive RPC slots.
                const inspection = await client.inspectHarness(
                  { harnessId: plugin.id },
                  { priority: "background" },
                );
                if (inspection.status === "ready") {
                  entry.installed = true;
                  const { catalog } = inspection;
                  const thinkingById = new Map(
                    catalog.thinkingOptions.map((option) => [option.id, option]),
                  );
                  const defaultKey = catalog.defaultModel
                    ? harnessModelRefKey(catalog.defaultModel)
                    : undefined;
                  const refs = catalog.models.map(({ ref }) => ref);
                  entry.models = catalog.models.map((model) => {
                    const key = harnessModelRefKey(model.ref);
                    const deferredThinkingValidation =
                      catalog.thinkingOptionsScope === "activeModel" &&
                      model.supportedThinkingOptionIds === undefined;
                    const supportedIds =
                      model.supportedThinkingOptionIds ??
                      (deferredThinkingValidation ? catalog.thinkingOptions.map((o) => o.id) : []);
                    const thinkingOptions = supportedIds
                      .map((id) => thinkingById.get(id))
                      .filter((o): o is NonNullable<typeof o> => o !== undefined)
                      .map((o) => ({
                        id: o.id,
                        label: o.label,
                        ...(o.id === catalog.defaultThinkingOptionId ? { isDefault: true } : {}),
                      }));
                    const ultrafastRef =
                      model.ref.serviceTier === undefined
                        ? refs.find((ref) =>
                            sameHarnessModelRef(ref, { ...model.ref, serviceTier: "ultrafast" }),
                          )
                        : undefined;
                    return {
                      id: key,
                      label: model.label,
                      ...(key === defaultKey ? { isDefault: true } : {}),
                      ...(model.fastModel
                        ? { fastModel: harnessModelRefKey(model.fastModel) }
                        : {}),
                      ...(ultrafastRef ? { ultrafastModel: harnessModelRefKey(ultrafastRef) } : {}),
                      ...(deferredThinkingValidation
                        ? { deferredThinkingValidation: true as const }
                        : {}),
                      ...(thinkingOptions.length > 0
                        ? { supportsThinking: true, thinkingOptions }
                        : {}),
                    };
                  });
                } else if (inspection.status === "error" && inspection.error.retryable !== false) {
                  hasFailure = true;
                }
              } catch (error) {
                hasFailure = true;
                console.warn("codexhost Desktop Harness inspection failed", {
                  harnessId: plugin.id,
                  error: error instanceof Error ? error.name : "UnknownError",
                });
              }
              if (entry.installed) publishProgress(entry);
              return entry;
            }),
          );
          out.push(...inspected);
        } catch {
          hasFailure = true;
          pluginListFailed = true;
        }
      };

      await Promise.all([loadCodexModels(), loadPluginHarnesses()]);
      return out;
    })()
      .then((items) => {
        if (inFlightHarnesses?.promise === work && harnessCatalogClient === client) {
          if (!hasFailure) {
            cachedHarnesses = {
              client,
              items,
              expiresAt: Date.now() + HARNESS_CATALOG_CACHE_TTL_MS,
            };
          } else if (cachedHarnesses?.client === client) {
            cachedHarnesses = {
              client,
              items: pluginListFailed ? cachedHarnesses.items : items,
              expiresAt: 0,
            };
          } else if (!pluginListFailed) {
            cachedHarnesses = { client, items, expiresAt: 0 };
          }
        }
        return items;
      })
      .finally(() => {
        if (inFlightHarnesses?.promise === work) inFlightHarnesses = null;
      });

    inFlightHarnesses = {
      client,
      promise: work,
      progress: sameClientCache ?? [codexEntry],
    };
    return work;
  };

  const harnessCatalogListeners = new Set<DesktopHarnessCatalogListener>();
  const harnessIconListeners = new Set<() => void>();
  let syncedHarnessIcons: DesktopHarnessIconItem[] = [];
  let harnessCatalogClient: RendererModelClient | null = null;
  const syncHarnessPlugins = (plugins: readonly HarnessPluginDescriptor[]): void => {
    if (disposed) return;
    const next: DesktopHarnessIconItem[] = [];
    for (const plugin of plugins) {
      if (plugin.kind === "usage" || plugin.id === "codex") continue;
      const iconDataUrl =
        typeof plugin.icon === "string" && plugin.icon.startsWith("data:")
          ? plugin.icon
          : undefined;
      if (iconDataUrl === undefined && plugin.iconStyle?.vector === undefined) continue;
      next.push({
        id: plugin.id,
        ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
        ...(plugin.iconStyle !== undefined ? { iconStyle: plugin.iconStyle } : {}),
      });
    }
    syncedHarnessIcons = next;
    for (const listener of [...harnessIconListeners]) listener();
  };
  const notifyHarnessCatalogListener = (
    listener: DesktopHarnessCatalogListener,
    request: Promise<readonly DesktopHarnessItem[]>,
  ): void => {
    listener.onRequest(request);
    const active = inFlightHarnesses;
    if (active?.promise === request && active.progress) {
      listener.onProgress(request, active.progress);
    }
  };
  const syncHarnessCatalogClient = (client = options.getClient()): void => {
    if (client === harnessCatalogClient) return;
    harnessCatalogClient = client;
    if (cachedHarnesses && cachedHarnesses.client !== client) cachedHarnesses = null;
    if (inFlightHarnesses && inFlightHarnesses.client !== client) inFlightHarnesses = null;
    if (harnessCatalogListeners.size === 0) return;
    if (!client) {
      for (const listener of [...harnessCatalogListeners]) listener.onReset();
      return;
    }
    const request = listHarnesses(client);
    for (const listener of [...harnessCatalogListeners]) {
      notifyHarnessCatalogListener(listener, request);
    }
  };

  const openRoleDraft = async (role: AgentRole): Promise<void> => {
    openThreadController?.abort();
    openThreadController = new AbortController();
    const { signal } = openThreadController;
    const ownerHost = hostContainer;
    const previous = roleOpeningSettled;
    const opening = (async () => {
      // A superseding selection waits for the canceled draft switch to release its state.
      if (previous) await previous;
      signal.throwIfAborted();
      await options.openRoleDraft(role, signal);
      signal.throwIfAborted();
      if (ownerHost !== null && hostContainer === ownerHost) {
        close();
      }
      removeReturnBanner();
    })();
    const settled = opening.then(
      () => undefined,
      () => undefined,
    );
    roleOpeningSettled = settled;
    try {
      await opening;
    } finally {
      if (roleOpeningSettled === settled) roleOpeningSettled = undefined;
    }
  };

  // Single stable adapter object shared by the embedded sidebar `群聊` list and Main pane surfaces
  // so `desktop-surfaces/entry.tsx` reuses one shared `DesktopStores` instance across both.
  const groupChangeListeners = new Set<(event: { roomId?: string }) => void>();
  let subscribedGroupsClient: RendererModelClient | null = null;
  let unsubscribeGroupsClient: (() => void) | null = null;
  const roleChangeListeners = new Set<() => void>();
  let subscribedRolesClient: RendererModelClient | null = null;
  let unsubscribeRolesClient: (() => void) | null = null;
  const threadTreeChangeListeners = new Set<() => void>();
  let subscribedThreadTreeClient: RendererModelClient | null = null;
  let unsubscribeThreadTreeClient: (() => void) | null = null;

  const syncThreadTreeClientSubscription = (client = options.getClient()): void => {
    if (disposed) return;
    if (threadTreeChangeListeners.size === 0 || !client?.sendDesktopSurfaceRequest) {
      unsubscribeThreadTreeClient?.();
      unsubscribeThreadTreeClient = null;
      subscribedThreadTreeClient = null;
      return;
    }
    if (client === subscribedThreadTreeClient) return;
    unsubscribeThreadTreeClient?.();
    subscribedThreadTreeClient = client;
    unsubscribeThreadTreeClient =
      client.subscribeThreadTreeChanged?.(() => {
        for (const listener of [...threadTreeChangeListeners]) listener();
      }) ?? null;
  };

  const syncRolesClientSubscription = (client = options.getClient()): void => {
    if (disposed) return;
    if (
      (roleChangeListeners.size === 0 && !options.onRolesUpdated) ||
      !client?.sendDesktopSurfaceRequest
    ) {
      unsubscribeRolesClient?.();
      unsubscribeRolesClient = null;
      subscribedRolesClient = null;
      return;
    }
    if (client === subscribedRolesClient) return;
    unsubscribeRolesClient?.();
    subscribedRolesClient = client;
    unsubscribeRolesClient =
      client.subscribeRolesChanged?.(() => {
        for (const listener of [...roleChangeListeners]) listener();
        options.onRolesUpdated?.();
      }) ?? null;
  };

  const syncGroupsClientSubscription = (client = options.getClient()): void => {
    if (disposed) return;
    if (groupChangeListeners.size === 0 || !client?.sendDesktopSurfaceRequest) {
      unsubscribeGroupsClient?.();
      unsubscribeGroupsClient = null;
      subscribedGroupsClient = null;
      return;
    }
    if (client === subscribedGroupsClient) return;
    unsubscribeGroupsClient?.();
    subscribedGroupsClient = client;
    const unsubscribeGroups = client.subscribeGroupsChanged?.((event) => {
      for (const listener of [...groupChangeListeners]) listener(event);
    });
    const unsubscribeInteractions = client.subscribeInteractionsChanged?.(() => {
      for (const listener of [...groupChangeListeners]) listener({});
    });
    unsubscribeGroupsClient =
      unsubscribeGroups || unsubscribeInteractions
        ? () => {
            unsubscribeGroups?.();
            unsubscribeInteractions?.();
          }
        : null;
    // A usable client is required before the sidebar can load its first room list.
    for (const listener of [...groupChangeListeners]) listener({});
  };

  const syncLocalHostClient = (): void => {
    const client = options.getClient();
    syncGroupsClientSubscription(client);
    syncRolesClientSubscription(client);
    syncThreadTreeClientSubscription(client);
    syncHarnessCatalogClient(client);
  };

  const sharedAdapter: DesktopSurfacesAdapter = {
    get locale() {
      return locale;
    },
    get colorScheme() {
      return scheme;
    },
    get showGroupsInSidebar() {
      return showGroupsInSidebar;
    },
    subscribeLocale(listener) {
      localeListeners.add(listener);
      return () => localeListeners.delete(listener);
    },
    subscribeColorScheme(listener) {
      schemeListeners.add(listener);
      return () => schemeListeners.delete(listener);
    },
    subscribeShowGroupsInSidebar(listener) {
      showGroupsListeners.add(listener);
      return () => showGroupsListeners.delete(listener);
    },
    setGroupMemberProjectExclusions(threadIds) {
      options.setGroupMemberProjectExclusions?.(threadIds);
    },
    getActiveThreadId: () => activeThreadId,
    subscribeActiveThread(listener) {
      activeThreadListeners.add(listener);
      updateSelectionState();
      return () => activeThreadListeners.delete(listener);
    },
    async setShowGroupsInSidebar(visible: boolean): Promise<void> {
      showGroupsInSidebar = visible;
      await writeRendererHarnessPreferences(ownerWindow, "local", [
        { kind: "groupChatsSidebar", visible },
      ]);
    },
    async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const client = options.getClient();
      syncGroupsClientSubscription(client);
      syncRolesClientSubscription(client);
      if (!client?.sendDesktopSurfaceRequest) {
        throw new Error("Local Host client is unavailable");
      }
      return client.sendDesktopSurfaceRequest<T>(method, params);
    },
    subscribeGroupsChanged(listener) {
      groupChangeListeners.add(listener);
      syncGroupsClientSubscription();
      return () => {
        groupChangeListeners.delete(listener);
        syncGroupsClientSubscription();
      };
    },
    subscribeRolesChanged(listener) {
      roleChangeListeners.add(listener);
      syncRolesClientSubscription();
      return () => {
        roleChangeListeners.delete(listener);
        syncRolesClientSubscription();
      };
    },
    subscribeThreadTreeChanged(listener) {
      threadTreeChangeListeners.add(listener);
      syncThreadTreeClientSubscription();
      return () => {
        threadTreeChangeListeners.delete(listener);
        syncThreadTreeClientSubscription();
      };
    },
    listThreads,
    getHarnessIcons: () => syncedHarnessIcons,
    subscribeHarnessIcons(listener) {
      harnessIconListeners.add(listener);
      return () => harnessIconListeners.delete(listener);
    },
    subscribeHarnessCatalog(listener) {
      const client = options.getClient();
      syncHarnessCatalogClient(client);
      harnessCatalogListeners.add(listener);
      if (!client) {
        listener.onReset();
      } else {
        const request = listHarnesses(client);
        notifyHarnessCatalogListener(listener, request);
      }
      return () => {
        harnessCatalogListeners.delete(listener);
      };
    },
    getWorkspaceRoots: () => options.getWorkspaceRoots(),
    async openNativeThread(threadId, target) {
      close();
      removeReturnBanner();
      openThreadController?.abort();
      openThreadController = new AbortController();
      const { signal } = openThreadController;
      await options.openThread(threadId as HostThreadId, signal);
      if (signal.aborted || !target || activeKind !== null) return;
      showReturnBanner(target);
      options.refreshGroupProjectFilter?.();
      const current = readActiveThreadId(doc, ownerWindow.location.pathname);
      if (current === target.threadId) return;
      pendingArrival = {
        threadId: target.threadId,
        fromThreadId: current,
        timer: ownerWindow.setTimeout(() => {
          if (!pendingArrival) return;
          pendingArrival = null;
          if (readActiveThreadId(doc, ownerWindow.location.pathname) !== returnTarget?.threadId) {
            removeReturnBanner();
          }
        }, RETURN_BANNER_ARRIVAL_TIMEOUT_MS),
      };
    },
    openRoleDraft,
    async handoffThread(input: ThreadHandoffParams): Promise<ThreadHandoffResult> {
      const client = options.getClient();
      if (!client?.handoffThread) {
        throw new Error("Local Host client is unavailable");
      }
      return client.handoffThread(input);
    },
    onOpenGroup(roomId) {
      open("groups", roomId);
    },
    onOpenGroupModal() {
      if (activeKind !== "groups" && activeKind !== "group-modal") {
        open("group-modal");
      }
    },
    onRolesUpdated() {
      options.onRolesUpdated?.();
    },
    onClose() {
      close();
    },
    // A surface shows its settings entry only when the host can open settings.
    ...(options.settingsLifecycle?.openSettings && {
      onOpenSettings(): void {
        close();
        options.settingsLifecycle?.openSettings?.();
      },
    }),
  };

  const open = (kind: DesktopSurfaceKind, roomId?: string): boolean => {
    if (disposed || !doc.body) return false;
    const runtime = ownerWindow.__codexhostDesktopSurfacesV1;
    if (!runtime) return false;
    if (activeKind === kind) {
      if (kind === "groups" && roomId && mountedHandle?.openRoom) {
        mountedHandle.openRoom(roomId);
        return true;
      }
      if (kind === "roles") {
        close();
        return true;
      }
      return true;
    }
    options.settingsLifecycle?.close();
    close();
    if (kind === "groups") removeReturnBanner();

    const container = doc.createElement("div");
    container.setAttribute(DESKTOP_SURFACE_HOST_ATTRIBUTE, kind);
    container.style.position = "fixed";
    // Right-pane surfaces sit strictly above Codex's native titlebar so the injected top bar
    // owns the full right-pane height while modals, settings, toasts, and banners stay above.
    container.style.zIndex =
      kind === "group-modal"
        ? "2147482900"
        : String(
            resolveSurfaceZIndex(doc, ownerWindow, pickVisibleElement(doc, TITLEBAR_SELECTOR)),
          );
    container.style.display = "block";
    container.style.overflow = "hidden";
    container.style.background =
      kind === "group-modal" ? "transparent" : "var(--color-background-default, Canvas)";
    if (kind !== "group-modal") {
      container.style.setProperty("-webkit-app-region", "no-drag");
    }
    const shadow = container.attachShadow({ mode: "open" });
    doc.body.append(container);

    hostContainer = container;
    activeKind = kind;
    syncHostBounds();
    updateSelectionState();

    mountedHandle = runtime.mount(
      kind,
      shadow,
      sharedAdapter,
      roomId !== undefined ? { initialRoomId: roomId } : undefined,
    );
    return true;
  };

  const ensureSidebarGroupsMounted = (): void => {
    const runtime = ownerWindow.__codexhostDesktopSurfacesV1;
    if (!runtime?.mountGroupsSidebar) return;
    const scroll = findSidebarScroll(doc);
    if (scroll && sidebarHost && sidebarHandle && scroll.contains(sidebarHost)) {
      // A mounted React tree is only moved, never rebuilt, so expansion state and loaded data survive.
      const target = findSidebarGroupsInsertionPoint(scroll);
      if (
        sidebarHost.parentElement !== target.parent ||
        (sidebarHost !== target.before && sidebarHost.nextSibling !== target.before)
      ) {
        target.parent.insertBefore(sidebarHost, target.before);
      }
      return;
    }
    if (!scroll && sidebarHost?.isConnected) return;
    sidebarHandle?.unmount();
    sidebarHandle = null;
    sidebarHost?.remove();
    sidebarHost = null;
    if (!scroll) return;

    const host = doc.createElement("div");
    host.setAttribute(SIDEBAR_GROUPS_HOST_ATTRIBUTE, "groups");
    host.style.display = "block";
    host.style.flex = "0 0 auto";
    host.style.width = "100%";
    const shadow = host.attachShadow({ mode: "open" });
    const target = findSidebarGroupsInsertionPoint(scroll);
    target.parent.insertBefore(host, target.before);
    sidebarHost = host;
    sidebarHandle = runtime.mountGroupsSidebar(shadow, sharedAdapter, {
      isGroupMainActive: () => activeKind === "groups",
    });
  };

  const refresh = (): boolean => {
    if (disposed) return false;
    const activeRoot = rolesTrigger?.root ?? null;
    for (const existing of doc.querySelectorAll(`[${ROLES_TRIGGER_ATTRIBUTE}]`)) {
      if (existing !== activeRoot) existing.remove();
    }
    const insertionPoint = findSidebarNavListInsertionPoint(doc);
    let mountedAny = false;
    if (insertionPoint) {
      const labels = desktopLabels(locale);
      if (!rolesTrigger) {
        rolesTrigger = createRolesRailTrigger(
          doc,
          labels.roles,
          () => open("roles"),
          insertionPoint.mode,
        );
      }
      rolesTrigger.setMountMode(insertionPoint.mode);
      const settingsAnchor =
        insertionPoint.mode === "sidebar-nav-list"
          ? null
          : insertionPoint.parent.querySelector("[data-codexhost-settings-trigger]");
      const desiredBefore =
        settingsAnchor && settingsAnchor.parentElement === insertionPoint.parent
          ? settingsAnchor
          : insertionPoint.before;
      const needsMove =
        rolesTrigger.root.parentElement !== insertionPoint.parent ||
        (desiredBefore !== null
          ? desiredBefore !== rolesTrigger.root && rolesTrigger.root.nextSibling !== desiredBefore
          : insertionPoint.mode === "sidebar-nav-list" && rolesTrigger.root.nextSibling !== null);
      if (needsMove) {
        insertionPoint.parent.insertBefore(rolesTrigger.root, desiredBefore);
      }
      mountedAny = true;
    } else {
      rolesTrigger?.root.remove();
    }
    ensureSidebarGroupsMounted();
    syncLocalHostClient();
    if (hostContainer) syncHostBounds();
    updateSelectionState();
    syncReturnBannerPlacement();
    return mountedAny || Boolean(sidebarHost?.isConnected);
  };

  refresh();

  return {
    get activeKind() {
      return activeKind;
    },
    open,
    openRoleDraft,
    close,
    setLocale(nextLocale: RendererSettingsLocale): void {
      if (nextLocale === locale) return;
      locale = nextLocale;
      const labels = desktopLabels(locale);
      rolesTrigger?.setLabel(labels.roles);
      if (returnTarget) showReturnBanner(returnTarget);
      for (const listener of [...localeListeners]) listener(locale);
    },
    refresh,
    syncLocalHostClient,
    syncHarnessPlugins,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      ownerWindow.removeEventListener("resize", syncHostBounds);
      windowControlsOverlay?.removeEventListener?.("geometrychange", syncHostBounds);
      ownerWindow.removeEventListener("popstate", onWindowPopState);
      ownerWindow.removeEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, syncShowGroupsFromPrefs);
      doc.removeEventListener("click", onDocumentClickCapture, true);
      doc.removeEventListener("keydown", onDocumentKeyDown);
      openThreadController?.abort();
      openThreadController = null;
      close();
      sidebarHandle?.unmount();
      sidebarHandle = null;
      sidebarHost?.remove();
      sidebarHost = null;
      removeReturnBanner();
      rolesTrigger?.dispose();
      rolesTrigger = null;
      themeObserver?.disconnect();
      media?.removeEventListener?.("change", syncColorScheme);
      localeListeners.clear();
      schemeListeners.clear();
      showGroupsListeners.clear();
      activeThreadListeners.clear();
      groupChangeListeners.clear();
      roleChangeListeners.clear();
      threadTreeChangeListeners.clear();
      harnessCatalogListeners.clear();
      harnessIconListeners.clear();
      syncedHarnessIcons = [];
      harnessCatalogClient = null;
      cachedHarnesses = null;
      inFlightHarnesses = null;
      unsubscribeGroupsClient?.();
      unsubscribeGroupsClient = null;
      subscribedGroupsClient = null;
      unsubscribeRolesClient?.();
      unsubscribeRolesClient = null;
      subscribedRolesClient = null;
      unsubscribeThreadTreeClient?.();
      unsubscribeThreadTreeClient = null;
      subscribedThreadTreeClient = null;
    },
  };
}
