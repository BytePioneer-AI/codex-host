import { isAppleTouchDevice } from "@deepseek-ai/dsh-client-ui-primitives";

/** Smaller differences can come from Safari's address bar. */
export const KEYBOARD_MIN_PX = 120;

export function isKeyboardOpen(layoutHeight: number, visualHeight: number): boolean {
  return layoutHeight - visualHeight > KEYBOARD_MIN_PX;
}

/** Home-screen apps can report a shorter visual viewport after the keyboard closes. */
export function iosShellViewport(
  layoutHeight: number,
  viewport: Pick<VisualViewport, "height" | "offsetTop">,
  standalone: boolean,
) {
  const keyboard = isKeyboardOpen(layoutHeight, viewport.height);
  const fillWindow = standalone && !keyboard;
  return {
    height: fillWindow ? layoutHeight : viewport.height,
    top: fillWindow ? 0 : viewport.offsetTop,
    keyboard,
  };
}

/** Pin the phone shell to the visible part of iOS's layout viewport while the keyboard pans it. */
export function installIosVisualViewport(win: Window): (() => void) | undefined {
  const viewport = win.visualViewport;
  if (!viewport || !isAppleTouchDevice(win.navigator)) return;
  const root = win.document.documentElement;
  const standalone =
    (win.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    win.matchMedia("(display-mode: standalone)").matches;
  let frame = 0;
  const update = () => {
    frame = 0;
    // Pinch zoom also shrinks the visual viewport. Keep the last unzoomed geometry.
    if (Math.abs(viewport.scale - 1) > 0.01) return;
    const { height, top, keyboard } = iosShellViewport(win.innerHeight, viewport, standalone);
    root.setAttribute("data-ios-vv", "");
    root.style.setProperty("--dsh-vv-height", `${height}px`);
    root.style.setProperty("--dsh-vv-top", `${top}px`);
    root.toggleAttribute("data-ios-keyboard", keyboard);
  };
  const schedule = () => {
    if (!frame) frame = win.requestAnimationFrame(update);
  };
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  win.addEventListener("resize", schedule);
  update();
  return () => {
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    win.removeEventListener("resize", schedule);
    win.cancelAnimationFrame(frame);
    root.removeAttribute("data-ios-vv");
    root.removeAttribute("data-ios-keyboard");
    root.style.removeProperty("--dsh-vv-height");
    root.style.removeProperty("--dsh-vv-top");
  };
}
