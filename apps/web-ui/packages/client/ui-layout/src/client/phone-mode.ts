import { useEffect, useState } from "react";
import { PHONE_BREAKPOINT, SIDEBAR_AUTO_COLLAPSE } from "./columns.ts";

/** Primary coarse-pointer touch environments without hover (phones, foldables, touch tablets). */
export const TOUCH_DRAWER_MEDIA_QUERY = "(pointer: coarse) and (hover: none)";

type MobileShellWindow = Window & {
  readonly __CODEXHOST_DESKTOP_SHELL__?: unknown;
  readonly __CODEXHOST_ELECTRON_SHELL__?: unknown;
  readonly __codexhostNativeHeaderChrome?: unknown;
  readonly __codexhostMobileHostSwitcher?: unknown;
  readonly __codexhostAndroidHostSwitcher?: unknown;
  readonly __codexhostMobileHaptics?: unknown;
};

/**
 * True when running inside the iOS or Android native shell carrier (never Desktop/Electron shells).
 */
export function isMobileNativeShell(
  win: Window | null | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  if (win === null || win === undefined) return false;
  const candidate = win as MobileShellWindow;
  if (
    candidate.__CODEXHOST_DESKTOP_SHELL__ === true ||
    candidate.__CODEXHOST_ELECTRON_SHELL__ === true
  ) {
    return false;
  }
  return (
    candidate.__codexhostNativeHeaderChrome != null ||
    candidate.__codexhostMobileHostSwitcher != null ||
    candidate.__codexhostAndroidHostSwitcher != null ||
    candidate.__codexhostMobileHaptics != null
  );
}

/**
 * True when the current runtime should keep drawer presentation across narrow widths (< 1024px):
 * either a native mobile shell or a coarse-pointer touch browser without hover.
 */
export function isTouchDrawerEnvironment(
  win: Window | null | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  if (win === null || win === undefined) return false;
  if (isMobileNativeShell(win)) return true;
  if (typeof win.matchMedia !== "function") return false;
  try {
    return win.matchMedia(TOUCH_DRAWER_MEDIA_QUERY).matches;
  } catch {
    return false;
  }
}

/**
 * Decide whether the frame uses overlay-drawer presentation:
 * - Always below PHONE_BREAKPOINT (640px) across all browsers/devices.
 * - Below SIDEBAR_AUTO_COLLAPSE (1024px) on touch browsers and mobile native shells
 *   so unfolded foldable inner screens keep the drawer button, swipe gesture, and native chrome
 *   while desktop fine-pointer browsers retain the 56px icon rail at 640-1023px.
 */
export function shouldUsePhoneDrawer(viewportWidth: number, touchOrMobileShell: boolean): boolean {
  return (
    viewportWidth < PHONE_BREAKPOINT ||
    (viewportWidth < SIDEBAR_AUTO_COLLAPSE && touchOrMobileShell)
  );
}

/** Dynamically observe touch/mobile-shell drawer eligibility across pointer/media changes. */
export function useTouchDrawerEnvironment(): boolean {
  const [touchEnv, setTouchEnv] = useState<boolean>(() => isTouchDrawerEnvironment());

  useEffect(() => {
    const win = typeof window === "undefined" ? undefined : window;
    if (win === undefined) return;
    if (isMobileNativeShell(win)) {
      setTouchEnv(true);
      return;
    }
    if (typeof win.matchMedia !== "function") {
      setTouchEnv(false);
      return;
    }
    const mql = win.matchMedia(TOUCH_DRAWER_MEDIA_QUERY);
    const sync = () => setTouchEnv(isMobileNativeShell(win) || mql.matches);
    sync();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", sync);
      return () => mql.removeEventListener("change", sync);
    }
    const legacy = mql as MediaQueryList & {
      addListener?: (listener: () => void) => void;
      removeListener?: (listener: () => void) => void;
    };
    if (typeof legacy.addListener === "function") {
      legacy.addListener(sync);
      return () => legacy.removeListener?.(sync);
    }
    return undefined;
  }, []);

  return touchEnv;
}
