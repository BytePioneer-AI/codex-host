/**
 * Opt-in bridge handing phone top-bar chrome controls (leading sidebar button and
 * trailing new-session / right-sidebar capsule) to iOS native glass controls when
 * `window.__codexhostNativeHeaderChrome` (v1, platform "ios") is injected.
 */

import { isMainViewCoveredByPanel } from "./shell-badge.ts";

export interface NativeHeaderChromeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type NativeHeaderChromeIndicator = "warning" | "done";

export interface NativeHeaderChromeLeadingState {
  readonly visible: boolean;
  readonly rect: NativeHeaderChromeRect;
  readonly indicator: NativeHeaderChromeIndicator | null;
  readonly label: string;
}

export type NativeHeaderChromeTrailingButtonId = "newSession" | "rightSidebar";

export interface NativeHeaderChromeTrailingButton {
  readonly id: NativeHeaderChromeTrailingButtonId;
  readonly label: string;
  readonly disabled: boolean;
  readonly active: boolean;
}

export interface NativeHeaderChromeTrailingState {
  readonly visible: boolean;
  readonly rect: NativeHeaderChromeRect;
  readonly buttons: readonly NativeHeaderChromeTrailingButton[];
}

export interface NativeHeaderChromeState {
  readonly visible: boolean;
  readonly leading: NativeHeaderChromeLeadingState | null;
  readonly trailing: NativeHeaderChromeTrailingState | null;
}

export type NativeHeaderChromeActionId = "toggleLeftSidebar" | "newSession" | "rightSidebar";

export interface NativeHeaderChromeBridge {
  readonly version: 1;
  readonly platform: "ios";
  /** Advertised by iOS shell builds that cleanly unmount/hide Liquid Glass layers on `visible: false`. */
  readonly hideSafe?: boolean;
  update(state: NativeHeaderChromeState): void;
  onAction(listener: (action: { readonly id: NativeHeaderChromeActionId }) => void): () => void;
  /** Optional transition suspension signal from iOS shell around fold/rotation animations. */
  onTransitionState?: (listener: (state: { readonly suspended: boolean }) => void) => () => void;
}

export interface NativeHeaderChromePanelInfo {
  getSnapshot(): { readonly activePanelId: string | null };
  subscribe(listener: () => void): () => void;
}

export interface NativeHeaderChromeBridgeOptions {
  readonly panelInfo: NativeHeaderChromePanelInfo;
  readonly isMainViewCovered?: (activePanelId: string | null) => boolean;
  readonly targetWindow?: Window;
  readonly bridge?: NativeHeaderChromeBridge;
}

type NativeHeaderChromeWindow = Window & {
  __codexhostNativeHeaderChrome?: Partial<NativeHeaderChromeBridge>;
};

const ACTIVE_ATTR = "data-native-header-chrome";
/** Window event requesting an unconditional re-measurement and re-emission to the native shell. */
export const NATIVE_HEADER_CHROME_RESYNC_EVENT = "codexhost:native-header-chrome-resync";
const MIN_CONTROL_SIZE = 24;
const MIN_HIT_TARGET_SIZE = 44;
const OCCLUSION_HALO_PX = 6;
const ELEVATED_Z_INDEX = 15;

const HIDDEN_STATE: NativeHeaderChromeState = {
  visible: false,
  leading: null,
  trailing: null,
};

const NON_VISUAL_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "TEMPLATE"]);

const OBSERVED_ATTRIBUTES = [
  "data-phone",
  "data-open",
  "data-phone-stage-active",
  "data-dragging",
  "data-rightbar-collapsed",
  "data-rightbar-fullscreen",
  "data-sidebar-right-open",
  "data-sidebar-right-opening",
  "data-indicator",
  "data-sidebar-right-active",
  "data-group-chat-page",
  "data-mode",
  "data-leaving",
  "data-quota-orb-hidden",
  "open",
  "inert",
  "role",
  "aria-modal",
  "aria-hidden",
  "aria-label",
  "hidden",
  "disabled",
  "style",
  "class",
];

/**
 * Elements whose own style or class can move, cover, or hide a header control. Checked on the
 * mutated element only: `[data-phone]` wraps the whole app and the drawer and right panel wrap
 * busy lists, so matching their descendants would recompute on every chat or sidebar update.
 */
const STYLE_TARGET_SELECTOR = [
  "[data-phone]",
  "[data-sidebar-right-panel]",
  "[data-group-chat-page]",
  '[data-mode="overlay"]',
  "[data-floating-summary-island]",
  "[data-chat-find-bar]",
  '[data-dockkit-host="float"]',
  "[data-phone-sidebar-view]",
].join(", ");

/** Subtrees where a style or class change anywhere inside can affect the header controls. */
const STYLE_SUBTREE_SELECTOR = [
  "[data-shell-leading]",
  "[data-conversation-header]",
  "[data-conversation-header-corner]",
  "[data-shell-overlay]",
  '[role="dialog"]:not([data-phone-drawer])',
  '[role="alertdialog"]',
  "dialog",
  '[role="menu"]',
  '[role="listbox"]',
  "[data-menu-popup]",
  "[data-menu-material]",
  "[data-menu-backing]",
  "[data-trigger-menu]",
  "[data-bottom-sheet-root]",
  "[data-bottom-sheet]",
  "[data-quota-orb]",
  "[data-radix-popper-content-wrapper]",
].join(", ");

/**
 * Generic attributes that also churn on chat rows and controls, so they are scoped like style.
 * `role` stays unscoped: after a dialog drops its role the element no longer matches anything.
 */
const SCOPED_ATTRIBUTES = new Set([
  "style",
  "class",
  "aria-label",
  "disabled",
  "hidden",
  "aria-hidden",
  "aria-modal",
  "inert",
  "data-leaving",
  "open",
]);

/** Inserted or removed nodes that matter: the chrome itself and the layers that can cover it. */
const RELEVANT_NODE_SELECTOR = [STYLE_TARGET_SELECTOR, STYLE_SUBTREE_SELECTOR].join(", ");

const BLOCKING_LAYER_SELECTOR = [
  '[role="dialog"]:not([data-phone-drawer])',
  '[role="alertdialog"]',
  "dialog[open]",
  '[role="menu"]',
  '[role="listbox"]',
  "[data-menu-popup]",
  "[data-menu-material]",
  "[data-menu-backing]",
  "[data-trigger-menu]",
  "[data-bottom-sheet-root]",
  "[data-bottom-sheet]",
  "[data-phone-sidebar-view]",
  '[data-mode="overlay"][data-open="true"]',
  '[data-floating-summary-island][data-open="true"]',
  "[data-chat-find-bar]",
  '[data-dockkit-host="float"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");

/** Validates and returns the injected iOS native header chrome bridge, if present. */
export function getNativeHeaderChromeBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): NativeHeaderChromeBridge | undefined {
  const candidate = (targetWindow as NativeHeaderChromeWindow | undefined)
    ?.__codexhostNativeHeaderChrome;
  if (
    candidate === undefined ||
    candidate.version !== 1 ||
    candidate.platform !== "ios" ||
    candidate.hideSafe !== true ||
    typeof candidate.update !== "function" ||
    typeof candidate.onAction !== "function"
  ) {
    return undefined;
  }
  return candidate as NativeHeaderChromeBridge;
}

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

function toRect(rect: DOMRectReadOnly): NativeHeaderChromeRect {
  const rawX = Number.isFinite(rect.x) ? rect.x : rect.left;
  const rawY = Number.isFinite(rect.y) ? rect.y : rect.top;
  return {
    x: roundHalf(rawX),
    y: roundHalf(rawY),
    width: roundHalf(rect.width),
    height: roundHalf(rect.height),
  };
}

function isBoxRendered(el: HTMLElement, win: Window): boolean {
  if (!el.isConnected || el.hidden || el.closest("[hidden]") !== null) return false;
  const style = win.getComputedStyle(el);
  return (
    style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse"
  );
}

function isVisibleColor(color: string | undefined): boolean {
  if (!color) return false;
  const trimmed = color.trim().toLowerCase();
  if (trimmed === "" || trimmed === "transparent") return false;
  const match = trimmed.match(
    /^rgba?\(\s*[\d.]+%?(?:[\s,]+[\d.]+%?){2}(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/,
  );
  if (!match || match[1] === undefined) return true;
  const alpha = match[1].endsWith("%") ? parseFloat(match[1]) / 100 : parseFloat(match[1]);
  return Number.isFinite(alpha) && alpha > 0;
}

function hasZeroOpacityButEnteringOrLeaving(el: HTMLElement, style: CSSStyleDeclaration): boolean {
  if (el.getAttribute("data-leaving") === "true" || el.closest('[data-leaving="true"]') !== null) {
    return true;
  }
  if (style.animationName !== "" && style.animationName !== "none") {
    return true;
  }
  return (
    style.transitionProperty !== "" &&
    style.transitionProperty !== "none" &&
    style.transitionDuration !== "" &&
    style.transitionDuration !== "0s"
  );
}

function isBlockingElementVisible(el: HTMLElement, win: Window): boolean {
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.getAttribute("data-open") === "false") return false;
  if (el.getAttribute("data-quota-orb-hidden") === "true") return false;
  if (!isBoxRendered(el, win)) return false;
  const style = win.getComputedStyle(el);
  if (style.opacity === "0" && !hasZeroOpacityButEnteringOrLeaving(el, style)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function expandOcclusionRect(rect: NativeHeaderChromeRect): NativeHeaderChromeRect {
  const targetWidth = Math.max(rect.width, MIN_HIT_TARGET_SIZE) + OCCLUSION_HALO_PX * 2;
  const targetHeight = Math.max(rect.height, MIN_HIT_TARGET_SIZE) + OCCLUSION_HALO_PX * 2;
  const midX = rect.x + rect.width / 2;
  const midY = rect.y + rect.height / 2;
  return {
    x: midX - targetWidth / 2,
    y: midY - targetHeight / 2,
    width: targetWidth,
    height: targetHeight,
  };
}

function rectsIntersect(a: NativeHeaderChromeRect, b: DOMRectReadOnly): boolean {
  return (
    a.x < b.left + b.width &&
    a.x + a.width > b.left &&
    a.y < b.top + b.height &&
    a.y + a.height > b.top
  );
}

function hasBlockingOverlaySubtree(
  container: Element,
  win: Window,
  headerRects: readonly NativeHeaderChromeRect[],
  phone: HTMLElement,
): boolean {
  const viewportW = win.innerWidth || 0;
  const viewportH = win.innerHeight || 0;
  for (const child of container.children) {
    if (!(child instanceof win.HTMLElement)) continue;
    if (NON_VISUAL_TAGS.has(child.tagName)) continue;
    if (child.id === "root" || child === phone || child.contains(phone)) continue;
    if (
      child.hidden ||
      child.getAttribute("aria-hidden") === "true" ||
      child.getAttribute("data-quota-orb-hidden") === "true"
    ) {
      continue;
    }
    const style = win.getComputedStyle(child);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      continue;
    }
    if (style.opacity === "0" && !hasZeroOpacityButEnteringOrLeaving(child, style)) {
      continue;
    }
    if (style.display === "contents") {
      if (hasBlockingOverlaySubtree(child, win, headerRects, phone)) return true;
      continue;
    }
    const rect = child.getBoundingClientRect();
    if (style.pointerEvents === "none") {
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        isVisibleColor(style.backgroundColor) &&
        headerRects.some((hr) => rectsIntersect(hr, rect))
      ) {
        return true;
      }
      if (
        child.childElementCount > 0 &&
        hasBlockingOverlaySubtree(child, win, headerRects, phone)
      ) {
        return true;
      }
      continue;
    }
    if (rect.width <= 0 || rect.height <= 0) continue;
    const coversViewport =
      viewportW > 0 &&
      viewportH > 0 &&
      rect.width >= viewportW * 0.7 &&
      rect.height >= viewportH * 0.5;
    if (coversViewport || headerRects.some((hr) => rectsIntersect(hr, rect))) {
      return true;
    }
  }
  return false;
}

function sampleRectPoints(rect: NativeHeaderChromeRect): readonly [number, number][] {
  const insetX = Math.min(6, rect.width / 4);
  const insetY = Math.min(6, rect.height / 4);
  const midX = rect.x + rect.width / 2;
  const midY = rect.y + rect.height / 2;
  return [
    [midX, midY],
    [rect.x + insetX, rect.y + insetY],
    [rect.x + rect.width - insetX, rect.y + insetY],
    [rect.x + insetX, rect.y + rect.height - insetY],
    [rect.x + rect.width - insetX, rect.y + rect.height - insetY],
  ];
}

function isElevatedCoveringElement(el: Element, win: Window, phone: HTMLElement): boolean {
  if (!phone.contains(el) && !el.contains(phone)) {
    return el !== win.document.body && el !== win.document.documentElement;
  }
  let cursor: Element | null = el;
  while (
    cursor !== null &&
    cursor !== win.document.body &&
    cursor !== win.document.documentElement
  ) {
    if (cursor.id === "root" || cursor === phone) return false;
    if (cursor.matches("[data-shell-leading], [data-conversation-header]")) return false;
    if (
      cursor.matches(
        "[data-shell-overlay], [data-phone-drawer], [data-sidebar-right-panel], [data-rightbar-col]",
      )
    ) {
      return true;
    }
    const style = win.getComputedStyle(cursor);
    const zIndex = Number.parseInt(style.zIndex, 10);
    if (style.position === "fixed" || (Number.isFinite(zIndex) && zIndex >= ELEVATED_Z_INDEX)) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

function isPointOccludedByPaintOrder(
  doc: Document,
  win: Window,
  phone: HTMLElement,
  leading: NativeHeaderChromeLeadingState | null,
  trailing: NativeHeaderChromeTrailingState | null,
): boolean {
  if (typeof doc.elementsFromPoint !== "function") return false;

  const leadingSeat =
    leading !== null ? doc.querySelector<HTMLElement>("[data-shell-leading]") : null;
  if (leading !== null && leadingSeat !== null) {
    for (const [px, py] of sampleRectPoints(leading.rect)) {
      const stack = doc.elementsFromPoint(px, py);
      for (const hit of stack) {
        if (hit === leadingSeat || leadingSeat.contains(hit)) break;
        if (hit.contains(leadingSeat)) continue;
        if (isElevatedCoveringElement(hit, win, phone)) return true;
      }
    }
  }

  if (trailing !== null) {
    for (const [px, py] of sampleRectPoints(trailing.rect)) {
      const stack = doc.elementsFromPoint(px, py);
      for (const hit of stack) {
        if (hit.closest("[data-conversation-header]") !== null) break;
        if (isElevatedCoveringElement(hit, win, phone)) return true;
        if (hit.closest("[data-layout-center-col]") !== null) break;
      }
    }
  }

  return false;
}

function hasActiveStageTransform(stage: HTMLElement): boolean {
  const inlineTransform = stage.style.transform.trim();
  if (inlineTransform === "" || inlineTransform === "none") return false;
  if (
    /^translate(?:3d|X|Y)?\(\s*(?:-?0(?:\.0+)?(?:px|%|em|rem)?\s*,?\s*)+\)$/i.test(inlineTransform)
  ) {
    return false;
  }
  return true;
}

function isRightbarVisibleOnPhone(phone: HTMLElement, doc: Document, win: Window): boolean {
  if (doc.querySelector("[data-rightbar-fullscreen]") !== null) return true;
  const collapsed = phone.hasAttribute("data-rightbar-collapsed");
  for (const panel of doc.querySelectorAll<HTMLElement>("[data-sidebar-right-panel]")) {
    if (!isBoxRendered(panel, win)) continue;
    if (
      panel.hasAttribute("data-sidebar-right-open") ||
      panel.hasAttribute("data-sidebar-right-opening")
    ) {
      return true;
    }
    if (!collapsed && isBlockingElementVisible(panel, win)) return true;
  }
  return false;
}

function hasBlockingLayer(
  doc: Document,
  win: Window,
  phone: HTMLElement,
  leading: NativeHeaderChromeLeadingState | null,
  trailing: NativeHeaderChromeTrailingState | null,
): boolean {
  for (const layer of doc.querySelectorAll<HTMLElement>(BLOCKING_LAYER_SELECTOR)) {
    if (isBlockingElementVisible(layer, win)) return true;
  }
  const paddedRects: NativeHeaderChromeRect[] = [];
  if (leading !== null) paddedRects.push(expandOcclusionRect(leading.rect));
  if (trailing !== null) paddedRects.push(expandOcclusionRect(trailing.rect));

  for (const overlay of doc.querySelectorAll("[data-shell-overlay]")) {
    if (hasBlockingOverlaySubtree(overlay, win, paddedRects, phone)) return true;
  }
  if (doc.body !== null && hasBlockingOverlaySubtree(doc.body, win, paddedRects, phone)) {
    return true;
  }
  return isPointOccludedByPaintOrder(doc, win, phone, leading, trailing);
}

function findLeadingButton(doc: Document, win: Window): HTMLButtonElement | null {
  for (const button of doc.querySelectorAll<HTMLButtonElement>("[data-shell-leading] button")) {
    if (!isBoxRendered(button, win)) continue;
    const rect = button.getBoundingClientRect();
    if (rect.width >= MIN_CONTROL_SIZE && rect.height >= MIN_CONTROL_SIZE) {
      return button;
    }
  }
  return null;
}

function findHeaderCorner(doc: Document, win: Window): HTMLElement | null {
  const candidates = doc.querySelectorAll<HTMLElement>(
    "[data-conversation-header] [data-conversation-header-corner], [data-conversation-header-corner]",
  );
  for (const corner of candidates) {
    if (!isBoxRendered(corner, win)) continue;
    const rect = corner.getBoundingClientRect();
    if (rect.width >= MIN_CONTROL_SIZE && rect.height >= MIN_CONTROL_SIZE) {
      return corner;
    }
  }
  return null;
}

function isGroupChatVisible(doc: Document, win: Window): boolean {
  for (const page of doc.querySelectorAll<HTMLElement>("[data-group-chat-page]")) {
    if (isBoxRendered(page, win)) return true;
  }
  return false;
}

function readLeadingState(doc: Document, win: Window): NativeHeaderChromeLeadingState | null {
  const button = findLeadingButton(doc, win);
  if (button === null) return null;
  const rect = toRect(button.getBoundingClientRect());
  const indicatorValue = button.querySelector("[data-indicator]")?.getAttribute("data-indicator");
  const indicator: NativeHeaderChromeIndicator | null =
    indicatorValue === "warning" || indicatorValue === "done" ? indicatorValue : null;
  return {
    visible: true,
    rect,
    indicator,
    label: button.getAttribute("aria-label") ?? "",
  };
}

function readTrailingState(doc: Document, win: Window): NativeHeaderChromeTrailingState | null {
  const corner = findHeaderCorner(doc, win);
  if (corner === null) return null;
  const cornerRect = corner.getBoundingClientRect();

  const buttons: NativeHeaderChromeTrailingButton[] = [];

  const newSessionBtn = corner.querySelector<HTMLButtonElement>("[data-phone-new-session]");
  if (newSessionBtn !== null && isBoxRendered(newSessionBtn, win)) {
    if (newSessionBtn.getBoundingClientRect().width > 0) {
      buttons.push({
        id: "newSession",
        label: newSessionBtn.getAttribute("aria-label") ?? "",
        disabled: Boolean(newSessionBtn.disabled),
        active: false,
      });
    }
  }

  const rightSidebarBtn = corner.querySelector<HTMLButtonElement>("[data-sidebar-right-expand]");
  if (
    rightSidebarBtn !== null &&
    !rightSidebarBtn.disabled &&
    isBoxRendered(rightSidebarBtn, win)
  ) {
    if (rightSidebarBtn.getBoundingClientRect().width > 0) {
      buttons.push({
        id: "rightSidebar",
        label: rightSidebarBtn.getAttribute("aria-label") ?? "",
        disabled: false,
        active: rightSidebarBtn.getAttribute("data-sidebar-right-active") === "true",
      });
    }
  }

  if (buttons.length === 0) return null;

  return {
    visible: true,
    rect: toRect(cornerRect),
    buttons,
  };
}

function containsRelevantNode(nodes: NodeList, win: Window): boolean {
  for (const node of nodes) {
    if (!(node instanceof win.Element)) continue;
    if (
      node.matches(RELEVANT_NODE_SELECTOR) ||
      node.querySelector(RELEVANT_NODE_SELECTOR) !== null
    ) {
      return true;
    }
  }
  return false;
}

function isBodyPortalElement(el: Element, win: Window): boolean {
  const body = win.document.body;
  if (body === null || el.parentElement !== body) return false;
  if (
    el.id === "root" ||
    el.hasAttribute("data-phone") ||
    el.querySelector("[data-phone]") !== null
  ) {
    return false;
  }
  return !NON_VISUAL_TAGS.has(el.tagName);
}

function isRelevantMutation(record: MutationRecord, win: Window): boolean {
  const target = record.target;
  if (record.type === "childList") {
    // Portals mounted directly beside `#root` on `document.body` only churn when top-level
    // overlays open or close, never on chat message streaming.
    if (target === win.document.body) {
      return true;
    }
    // Streaming messages and virtualized rows insert nodes every frame; only re-measure when
    // the chrome itself or a covering layer comes or goes.
    if (target instanceof win.Element) {
      if (isBodyPortalElement(target, win) || target.closest(STYLE_SUBTREE_SELECTOR) !== null) {
        return true;
      }
    }
    return (
      containsRelevantNode(record.addedNodes, win) || containsRelevantNode(record.removedNodes, win)
    );
  }
  if (record.type !== "attributes") return false;
  if (!(target instanceof win.Element)) return false;
  if (isBodyPortalElement(target, win)) return true;
  const name = record.attributeName ?? "";
  if (!SCOPED_ATTRIBUTES.has(name)) return true;
  if (target.matches(RELEVANT_NODE_SELECTOR) || target.closest(STYLE_SUBTREE_SELECTOR) !== null) {
    return true;
  }
  if ((name === "inert" || name === "aria-hidden") && target.matches("[data-phone-drawer]")) {
    return true;
  }
  // Hiding a wrapper can hide the chrome or a covering layer inside it; these toggles are rare,
  // unlike style/class/label churn on chat rows, so a subtree lookup is affordable here.
  return (
    (name === "hidden" || name === "aria-hidden") &&
    target.querySelector(RELEVANT_NODE_SELECTOR) !== null
  );
}

/**
 * Starts syncing phone header chrome geometry/state with the injected iOS native shell
 * and routes native button presses back to the underlying Web UI controls.
 */
export function startNativeHeaderChromeBridge(
  input: NativeHeaderChromeBridgeOptions | NativeHeaderChromePanelInfo,
): () => void {
  const options: NativeHeaderChromeBridgeOptions =
    "panelInfo" in input ? input : { panelInfo: input };
  const win = options.targetWindow ?? (typeof window === "undefined" ? undefined : window);
  if (win === undefined) return () => {};
  const bridge = options.bridge ?? getNativeHeaderChromeBridge(win);
  if (bridge === undefined) return () => {};

  const doc = win.document;
  const isCovered = options.isMainViewCovered ?? isMainViewCoveredByPanel;
  let disposed = false;
  let rafId: number | null = null;
  let lastSerialized: string | undefined;
  let nativeSuspended = false;
  let forceNextEmit = false;
  let mutationObserving = false;
  const observedResizeTargets = new Set<Element>();

  const emitState = (state: NativeHeaderChromeState, force = false): void => {
    const serialized = JSON.stringify(state);
    if (!force && serialized === lastSerialized) return;
    lastSerialized = serialized;
    bridge.update(state);
  };

  const syncHtmlActiveAttribute = (active: boolean): void => {
    const html = doc.documentElement;
    if (active) {
      if (html.getAttribute(ACTIVE_ATTR) !== "active") {
        html.setAttribute(ACTIVE_ATTR, "active");
      }
    } else if (html.hasAttribute(ACTIVE_ATTR)) {
      html.removeAttribute(ACTIVE_ATTR);
    }
  };

  const computeState = (
    phone: HTMLElement | null = doc.querySelector<HTMLElement>("[data-phone]"),
  ): NativeHeaderChromeState => {
    const covered = isCovered(options.panelInfo.getSnapshot().activePanelId);

    if (phone === null || covered) return HIDDEN_STATE;

    if (phone.hasAttribute("data-dragging")) return HIDDEN_STATE;
    if (doc.querySelector("[data-phone-drawer][data-open]") !== null) return HIDDEN_STATE;

    const stage = doc.querySelector<HTMLElement>("[data-phone-stage]");
    if (stage !== null) {
      const stageActive = stage.getAttribute("data-phone-stage-active");
      if (stageActive === "left" || stageActive === "right" || hasActiveStageTransform(stage)) {
        return HIDDEN_STATE;
      }
    }

    const drawer = doc.querySelector<HTMLElement>("[data-phone-drawer]");
    if (drawer !== null && drawer.style.visibility === "visible") return HIDDEN_STATE;

    if (isGroupChatVisible(doc, win)) return HIDDEN_STATE;

    if (isRightbarVisibleOnPhone(phone, doc, win)) return HIDDEN_STATE;

    const leading = readLeadingState(doc, win);
    const trailing = readTrailingState(doc, win);
    if (leading === null && trailing === null) return HIDDEN_STATE;

    if (hasBlockingLayer(doc, win, phone, leading, trailing)) return HIDDEN_STATE;

    return {
      visible: true,
      leading,
      trailing,
    };
  };

  const resizeObserver =
    typeof win.ResizeObserver === "function"
      ? new win.ResizeObserver(() => {
          scheduleSync();
        })
      : null;

  const unobserveAllResizeTargets = (): void => {
    if (resizeObserver === null || observedResizeTargets.size === 0) return;
    for (const prev of observedResizeTargets) {
      resizeObserver.unobserve(prev);
    }
    observedResizeTargets.clear();
  };

  const refreshResizeTargets = (phone: HTMLElement | null, visible: boolean): void => {
    if (resizeObserver === null) return;
    if (phone === null) {
      unobserveAllResizeTargets();
      return;
    }
    // Keep swipe/modal hidden passes layout-read free once phone targets are already tracked.
    if (!visible && observedResizeTargets.size > 0) return;
    const nextTargets = new Set<Element>();
    nextTargets.add(phone);
    const leading = doc.querySelector("[data-shell-leading]");
    if (leading !== null) nextTargets.add(leading);
    const header = doc.querySelector("[data-conversation-header]");
    if (header !== null) nextTargets.add(header);
    const corner = visible
      ? findHeaderCorner(doc, win)
      : doc.querySelector("[data-conversation-header-corner]");
    if (corner !== null) nextTargets.add(corner);

    for (const prev of observedResizeTargets) {
      if (!nextTargets.has(prev)) {
        resizeObserver.unobserve(prev);
        observedResizeTargets.delete(prev);
      }
    }
    for (const next of nextTargets) {
      if (!observedResizeTargets.has(next)) {
        resizeObserver.observe(next);
        observedResizeTargets.add(next);
      }
    }
  };

  const mutationObserver =
    typeof win.MutationObserver === "function"
      ? new win.MutationObserver((records) => {
          if (disposed) return;
          for (const record of records) {
            if (isRelevantMutation(record, win)) {
              scheduleSync();
              return;
            }
          }
        })
      : null;

  const startMutationObserver = (): void => {
    if (disposed || mutationObserving || mutationObserver === null || doc.body === null) return;
    mutationObserver.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
    mutationObserving = true;
  };

  const stopMutationObserver = (): void => {
    if (!mutationObserving || mutationObserver === null) return;
    mutationObserver.disconnect();
    mutationObserving = false;
  };

  const sync = (): void => {
    if (disposed) return;
    const force = forceNextEmit;
    forceNextEmit = false;
    const covered = isCovered(options.panelInfo.getSnapshot().activePanelId);
    if (covered) {
      stopMutationObserver();
      unobserveAllResizeTargets();
      syncHtmlActiveAttribute(false);
      if (!nativeSuspended) emitState(HIDDEN_STATE, force);
      return;
    }
    startMutationObserver();
    const phone = doc.querySelector<HTMLElement>("[data-phone]");
    const next = computeState(phone);
    refreshResizeTargets(phone, next.visible);
    if (nativeSuspended) {
      syncHtmlActiveAttribute(false);
      return;
    }
    syncHtmlActiveAttribute(next.visible);
    emitState(next, force);
  };

  const scheduleSync = (): void => {
    if (disposed || rafId !== null) return;
    if (typeof win.requestAnimationFrame !== "function") {
      sync();
      return;
    }
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      sync();
    });
  };

  const scheduleForceResync = (): void => {
    lastSerialized = undefined;
    forceNextEmit = true;
    scheduleSync();
  };

  const onResize = (event?: Event): void => {
    // Synthetic resize events dispatched by iOS shell after fold/rotation transitions
    // must bypass payload deduplication so native chrome never stays stuck hidden.
    if (event !== undefined && event.type === "resize" && event.isTrusted === false) {
      scheduleForceResync();
      return;
    }
    scheduleSync();
  };
  const onForceResync = (): void => {
    scheduleForceResync();
  };
  win.addEventListener("resize", onResize);
  win.addEventListener("orientationchange", onForceResync);
  win.addEventListener("pageshow", onForceResync);
  win.addEventListener(NATIVE_HEADER_CHROME_RESYNC_EVENT, onForceResync);
  win.visualViewport?.addEventListener("resize", onResize);
  win.visualViewport?.addEventListener("scroll", onResize);

  const onPanelChange = (): void => {
    if (disposed) return;
    const covered = isCovered(options.panelInfo.getSnapshot().activePanelId);
    if (covered) {
      stopMutationObserver();
      unobserveAllResizeTargets();
    } else {
      startMutationObserver();
    }
    scheduleSync();
  };

  const unsubscribePanel = options.panelInfo.subscribe(onPanelChange);
  const unsubscribeTransition =
    typeof bridge.onTransitionState === "function"
      ? bridge.onTransitionState(({ suspended }) => {
          if (disposed) return;
          if (suspended) {
            nativeSuspended = true;
            lastSerialized = undefined;
            syncHtmlActiveAttribute(false);
            return;
          }
          nativeSuspended = false;
          scheduleForceResync();
        })
      : () => {};

  const unsubscribeAction = bridge.onAction(({ id }) => {
    if (disposed) return;
    const current = computeState();
    if (!current.visible) {
      syncHtmlActiveAttribute(false);
      emitState(current);
      return;
    }
    if (id === "toggleLeftSidebar") {
      if (current.leading === null) return;
      const btn =
        findLeadingButton(doc, win) ??
        doc.querySelector<HTMLButtonElement>("[data-shell-leading] button");
      if (btn !== null && !btn.disabled) btn.click();
      return;
    }
    const trailingButton = current.trailing?.buttons.find((button) => button.id === id);
    if (trailingButton === undefined || trailingButton.disabled) return;
    const corner = findHeaderCorner(doc, win);
    if (corner === null) return;
    if (id === "newSession") {
      const btn = corner.querySelector<HTMLButtonElement>("[data-phone-new-session]");
      if (btn !== null && !btn.disabled) btn.click();
      return;
    }
    if (id === "rightSidebar") {
      const btn = corner.querySelector<HTMLButtonElement>("[data-sidebar-right-expand]");
      if (btn !== null && !btn.disabled) btn.click();
    }
  });

  sync();

  return () => {
    if (disposed) return;
    disposed = true;
    if (rafId !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    stopMutationObserver();
    resizeObserver?.disconnect();
    observedResizeTargets.clear();
    win.removeEventListener("resize", onResize);
    win.removeEventListener("orientationchange", onForceResync);
    win.removeEventListener("pageshow", onForceResync);
    win.removeEventListener(NATIVE_HEADER_CHROME_RESYNC_EVENT, onForceResync);
    win.visualViewport?.removeEventListener("resize", onResize);
    win.visualViewport?.removeEventListener("scroll", onResize);
    unsubscribePanel();
    unsubscribeTransition();
    unsubscribeAction();
    syncHtmlActiveAttribute(false);
    lastSerialized = JSON.stringify(HIDDEN_STATE);
    bridge.update(HIDDEN_STATE);
  };
}
