import { useEffect, useRef, useState, type RefObject } from "react";
import type { QuotaOrbEdge } from "./ops-preferences-store.ts";

export type MobileOrbYieldReason = "non-chat" | "keyboard" | "scrolling";

export interface MobileOrbAvoidanceState {
  /** Whether the mobile orb should stay tucked as a slim edge tab until tapped or pulled inward. */
  readonly mobileRecessed: boolean;
  /** Non-null when mobile context requires the orb to step aside completely. */
  readonly yieldReason: MobileOrbYieldReason | null;
}

const GROUP_CHAT_PANEL_ID = "codexhost.group-chat";
const SCROLL_IDLE_MS = 450;
const KEYBOARD_VIEWPORT_SHRINK_PX = 120;
const INWARD_REVEAL_MIN_PX = 14;
const INWARD_REVEAL_MAX_PX = 72;
const INWARD_REVEAL_AXIS_RATIO = 1.25;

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
  readonly scrolling: boolean;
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
  if (params.scrolling) {
    return { mobileRecessed, yieldReason: "scrolling" };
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

function readCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Observes coarse-pointer capability, active scrolling bursts, and mobile virtual-keyboard
 * state without per-frame React state updates or forced layout reads.
 */
export function useMobileOrbEnvironment(
  enabled: boolean,
  popoverRef: RefObject<HTMLElement | null>,
): {
  readonly coarsePointer: boolean;
  readonly scrolling: boolean;
  readonly keyboardOpen: boolean;
} {
  const [coarsePointer, setCoarsePointer] = useState(readCoarsePointer);
  const [scrolling, setScrolling] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const scrollingRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(pointer: coarse)");
    const sync = (): void => setCoarsePointer(mql.matches);
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);

  const active = enabled && coarsePointer;

  useEffect(() => {
    if (!active) {
      scrollingRef.current = false;
      setScrolling(false);
      setKeyboardOpen(false);
      return;
    }

    let idleTimer: number | null = null;
    const clearIdle = (): void => {
      if (idleTimer !== null) {
        window.clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      if (!scrollingRef.current) {
        scrollingRef.current = true;
        setScrolling(true);
      }
      clearIdle();
      idleTimer = window.setTimeout(() => {
        idleTimer = null;
        scrollingRef.current = false;
        setScrolling(false);
      }, SCROLL_IDLE_MS);
    };

    const syncKeyboard = (): void => {
      const focusedEditable = isEditableElement(document.activeElement);
      const vv = window.visualViewport;
      const viewportShrunk =
        vv !== null &&
        vv !== undefined &&
        window.innerHeight - vv.height > KEYBOARD_VIEWPORT_SHRINK_PX;
      setKeyboardOpen(focusedEditable || viewportShrunk);
    };

    syncKeyboard();
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("focusin", syncKeyboard);
    document.addEventListener("focusout", syncKeyboard);
    window.visualViewport?.addEventListener("resize", syncKeyboard);

    return () => {
      clearIdle();
      scrollingRef.current = false;
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("focusin", syncKeyboard);
      document.removeEventListener("focusout", syncKeyboard);
      window.visualViewport?.removeEventListener("resize", syncKeyboard);
    };
  }, [active, popoverRef]);

  return { coarsePointer, scrolling, keyboardOpen };
}
