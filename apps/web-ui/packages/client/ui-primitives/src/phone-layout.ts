/** Phone-shell predicate shared by the frame and by portaled UI. */
import { useSyncExternalStore } from "react";

/** Portrait cutoff. Keep equal to ui-layout `PHONE_BREAKPOINT`. */
export const PHONE_BREAKPOINT_PX = 640;

/**
 * Landscape phones are wider than the portrait cutoff and shorter than a
 * tablet. iPad mini landscape is about 1024×768; current iPhones stay under
 * 980×500.
 */
export const PHONE_LANDSCAPE_MAX_HEIGHT_PX = 500;
export const PHONE_LANDSCAPE_MAX_WIDTH_PX = 980;

export const COARSE_POINTER_QUERY = "(pointer: coarse) and (hover: none)";

/** Window query matching {@link isPhoneLayoutSize} for a full-window shell. */
export const PHONE_LAYOUT_QUERY = `(width < ${PHONE_BREAKPOINT_PX}px), (${COARSE_POINTER_QUERY} and (height < ${PHONE_LANDSCAPE_MAX_HEIGHT_PX}px) and (width < ${PHONE_LANDSCAPE_MAX_WIDTH_PX}px))`;

/**
 * Decide the phone shell from the frame box.
 * A narrow window is a phone even with a mouse, matching the existing frame
 * rule. A landscape iPhone is wider than 640px, so the short side counts only
 * on a coarse pointer; a short desktop window does not.
 * @param width - frame width in px.
 * @param height - frame height in px.
 * @param coarse - true when the primary pointer is coarse and cannot hover.
 * @returns true when the shell should use the phone drawer.
 */
export function isPhoneLayoutSize(width: number, height: number, coarse: boolean): boolean {
  if (width > 0 && width < PHONE_BREAKPOINT_PX) return true;
  return (
    coarse &&
    height > 0 &&
    height < PHONE_LANDSCAPE_MAX_HEIGHT_PX &&
    width < PHONE_LANDSCAPE_MAX_WIDTH_PX
  );
}

function phoneLayoutMatches(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(PHONE_LAYOUT_QUERY).matches
    : false;
}

function subscribePhoneLayout(onChange: () => void): () => void {
  const media = window.matchMedia(PHONE_LAYOUT_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True when the browser viewport should use the phone shell, including iPhone landscape. */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(subscribePhoneLayout, phoneLayoutMatches, () => false);
}

function coarseMatches(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(COARSE_POINTER_QUERY).matches
    : false;
}

function subscribeCoarse(onChange: () => void): () => void {
  const media = window.matchMedia(COARSE_POINTER_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True when the primary pointer is a finger. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarse, coarseMatches, () => false);
}
