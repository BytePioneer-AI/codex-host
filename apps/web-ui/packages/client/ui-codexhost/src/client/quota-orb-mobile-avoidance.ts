import { useEffect, useState } from "react";
import type { QuotaOrbEdge } from "./ops-preferences-store.ts";

export type MobileOrbYieldReason = "non-chat" | "keyboard";

export interface MobileOrbAvoidanceState {
  /** Whether the mobile orb should stay tucked as a slim edge tab until tapped or pulled inward. */
  readonly mobileRecessed: boolean;
  /** Non-null when mobile context requires the orb to step aside completely. */
  readonly yieldReason: MobileOrbYieldReason | null;
}

const GROUP_CHAT_PANEL_ID = "codexhost.group-chat";
const INWARD_REVEAL_MIN_PX = 14;
const INWARD_REVEAL_MAX_PX = 72;
const INWARD_REVEAL_AXIS_RATIO = 1.25;
/** Phone/touch-only query: excludes fine-pointer desktops and hover-capable touch laptops. */
const TOUCH_ONLY_MEDIA_QUERY = "(hover: none) and (pointer: coarse)";

/** Regular conversation (`null`) and Group Chat keep the floating quota orb available on mobile. */
export function isChatPanelId(activePanelId: string | null): boolean {
  return activePanelId === null || activePanelId === GROUP_CHAT_PANEL_ID;
}

/**
 * True when a touch drag starting from a recessed edge tab is a short inward pull meant to
 * expand the capsule rather than detach and reposition it across the screen.
 */
export function isInwardRevealGesture(params: {
  readonly edge: QuotaOrbEdge | null;
  readonly deltaX: number;
  readonly deltaY: number;
}): boolean {
  const { edge, deltaX, deltaY } = params;
  if (edge === null) return false;
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (edge === "right") {
    return (
      deltaX <= -INWARD_REVEAL_MIN_PX &&
      absX <= INWARD_REVEAL_MAX_PX &&
      absX > absY * INWARD_REVEAL_AXIS_RATIO
    );
  }
  if (edge === "left") {
    return (
      deltaX >= INWARD_REVEAL_MIN_PX &&
      absX <= INWARD_REVEAL_MAX_PX &&
      absX > absY * INWARD_REVEAL_AXIS_RATIO
    );
  }
  if (edge === "top") {
    return (
      deltaY >= INWARD_REVEAL_MIN_PX &&
      absY <= INWARD_REVEAL_MAX_PX &&
      absY > absX * INWARD_REVEAL_AXIS_RATIO
    );
  }
  return (
    deltaY <= -INWARD_REVEAL_MIN_PX &&
    absY <= INWARD_REVEAL_MAX_PX &&
    absY > absX * INWARD_REVEAL_AXIS_RATIO
  );
}

/**
 * Computes mobile-only recession and yielding without altering desktop fine-pointer behavior.
 * Never yields while the user is actively dragging the orb or inspecting its detail popover.
 */
export function computeMobileOrbAvoidanceState(params: {
  readonly mobileTouch: boolean;
  readonly edge: QuotaOrbEdge | null;
  readonly dockMode: "dragging" | "compact" | "expanded" | "tucked" | "floating";
  readonly nonChatPage: boolean;
  readonly keyboardOpen: boolean;
  readonly popoverOpen: boolean;
  readonly dragging: boolean;
}): MobileOrbAvoidanceState {
  if (!params.mobileTouch) {
    return { mobileRecessed: false, yieldReason: null };
  }
  const mobileRecessed = params.edge !== null && params.dockMode === "tucked";
  if (params.popoverOpen || params.dragging) {
    return { mobileRecessed, yieldReason: null };
  }
  if (params.nonChatPage) {
    return { mobileRecessed, yieldReason: "non-chat" };
  }
  if (params.keyboardOpen) {
    return { mobileRecessed, yieldReason: "keyboard" };
  }
  return { mobileRecessed, yieldReason: null };
}

function isEditableElement(node: Element | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable) return true;
  if (node instanceof HTMLTextAreaElement) return !node.readOnly && !node.disabled;
  if (node instanceof HTMLInputElement) {
    if (node.readOnly || node.disabled) return false;
    const nonTextTypes = new Set([
      "button",
      "checkbox",
      "color",
      "file",
      "hidden",
      "image",
      "radio",
      "range",
      "reset",
      "submit",
    ]);
    return !nonTextTypes.has(node.type);
  }
  return false;
}

function readTouchOnlyDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(TOUCH_ONLY_MEDIA_QUERY).matches;
}

/**
 * Observes touch-only device capability and active text-input focus on mobile.
 *
 * Uses a single condition (`isEditableElement(document.activeElement)`) gated on
 * `(hover: none) and (pointer: coarse)` + narrow mobile viewport:
 * - On iOS `WKWebView` (`ios-shell` pins WebView bottom to `keyboardLayoutGuide`, and #3769
 *   resizes the WebView with the keyboard), `window.innerHeight` shrinks alongside
 *   `visualViewport.height`, so `innerHeight - visualViewport.height` stays 0 and cannot detect
 *   the keyboard.
 * - Requiring `(hover: none) and (pointer: coarse)` excludes desktop touch laptops where an
 *   external keyboard + hover pointer are active, and avoids subscribing to per-frame
 *   `visualViewport` resize events while the keyboard animates.
 */
export function useMobileOrbEnvironment(enabled: boolean): {
  readonly touchOnly: boolean;
  readonly keyboardOpen: boolean;
} {
  const [touchOnly, setTouchOnly] = useState(readTouchOnlyDevice);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(TOUCH_ONLY_MEDIA_QUERY);
    const sync = (): void => setTouchOnly(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);

  const active = enabled && touchOnly;

  useEffect(() => {
    if (!active) {
      setKeyboardOpen(false);
      return;
    }

    const handleFocusIn = (event: FocusEvent): void => {
      const target = event.target instanceof Element ? event.target : document.activeElement;
      setKeyboardOpen(isEditableElement(target));
    };

    const handleFocusOut = (event: FocusEvent): void => {
      // During focusout, document.activeElement is still the outgoing element; inspect relatedTarget.
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      setKeyboardOpen(isEditableElement(next));
    };

    setKeyboardOpen(isEditableElement(document.activeElement));
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);

    return () => {
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
    };
  }, [active]);

  return { touchOnly, keyboardOpen };
}
