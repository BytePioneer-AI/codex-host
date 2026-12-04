/**
 * Pin the iOS phone shell to the visual viewport.
 * iOS Safari ignores `interactive-widget=resizes-content`. The soft keyboard
 * does not shrink the layout viewport; Safari pans the page to the caret,
 * which pushes the header off screen and leaves the composer mid-screen.
 * While the frame is in its phone posture, the page is fixed and `#root`
 * follows the visual viewport. Modals portaled beside `#root` use the same box.
 * @module @deepseek-ai/dsh-client-web/src/ios-visual-viewport
 */

/** Smaller viewport losses are browser chrome or rounding, not a keyboard. */
export const KEYBOARD_MIN_PX = 120;

/**
 * Detect WebKit on iPhone, iPad and desktop-mode iPad.
 * @param nav - the page's navigator.
 * @returns true when the page runs on iOS or iPadOS.
 */
export function isAppleTouchDevice(nav: Navigator): boolean {
  return (
    /iPhone|iPad|iPod/u.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)
  );
}

/**
 * A keyboard is open when the visual viewport is shorter than the no-keyboard
 * baseline by more than browser chrome.
 * @param baseline - tallest 1x visual viewport in this orientation.
 * @param height - current visual viewport height.
 * @returns true when the difference is a keyboard.
 */
export function isKeyboardOpen(baseline: number, height: number): boolean {
  return baseline > 0 && baseline - height > KEYBOARD_MIN_PX;
}

type Orientation = "portrait" | "landscape";

/**
 * Track the visual viewport and publish it on `<html>` for the phone shell.
 * No-op off iOS. Returns a disposer for tests and for a future unmount.
 * @param win - the page window.
 * @returns stop listening and clear the markers.
 */
export function installIosVisualViewport(win: Window = window): () => void {
  if (!isAppleTouchDevice(win.navigator)) return () => {};
  const doc = win.document;
  const root = doc.documentElement;
  const vv = win.visualViewport;
  root.setAttribute("data-ios", "");

  const baseline: Record<Orientation, number> = { portrait: 0, landscape: 0 };
  let keyboard = false;
  let frozen: { height: number; top: number } | null = null;
  let settle = 0;
  let rotating = 0;
  let pending = 0;
  let frame: HTMLElement | null = null;
  const timers = new Set<number>();

  const later = (fn: () => void, ms: number): number => {
    const id = win.setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const orientation = (): Orientation => {
    const type = win.screen.orientation?.type;
    if (type) return type.startsWith("landscape") ? "landscape" : "portrait";
    return win.screen.width > win.screen.height ? "landscape" : "portrait";
  };

  const frameWatch = new MutationObserver(() => schedule());

  const findFrame = (): HTMLElement | null => {
    if (frame?.isConnected) return frame;
    frameWatch.disconnect();
    frame = doc.querySelector<HTMLElement>('[data-cx-region="app"]');
    if (frame) frameWatch.observe(frame, { attributes: true, attributeFilter: ["data-phone"] });
    return frame;
  };

  const clearGeometry = (): void => {
    root.removeAttribute("data-ios-vv");
    root.removeAttribute("data-ios-keyboard");
    root.style.removeProperty("--dsh-vv-height");
    root.style.removeProperty("--dsh-vv-top");
  };

  const update = (): void => {
    if (!findFrame()?.hasAttribute("data-phone")) {
      clearGeometry();
      keyboard = false;
      return;
    }
    let height: number;
    let top: number;
    const zoomed = Math.abs((vv?.scale ?? 1) - 1) > 0.01;
    if (zoomed) {
      // Pinch zoom shrinks the visual viewport too. Hold the last 1x box.
      if (!frozen) return;
      ({ height, top } = frozen);
    } else {
      height = vv ? vv.height : win.innerHeight;
      top = vv ? vv.offsetTop : 0;
      frozen = { height, top };
      const current = orientation();
      // iOS keeps the layout viewport at full height, so it is a safe first
      // baseline even if this sample is already keyboard-short. The baseline
      // only grows, so a short sample cannot stick.
      if (!baseline[current]) baseline[current] = win.innerHeight;
      if (!rotating && height > baseline[current]) baseline[current] = height;
    }
    const open = isKeyboardOpen(baseline[orientation()], height);
    if (keyboard && !open) {
      const settled = orientation();
      if (settle) {
        win.clearTimeout(settle);
        timers.delete(settle);
      }
      settle = later(() => {
        settle = 0;
        const still =
          !keyboard &&
          root.hasAttribute("data-ios-vv") &&
          orientation() === settled &&
          Math.abs((vv?.scale ?? 1) - 1) < 0.01;
        if (still && (win.scrollY !== 0 || (vv?.offsetTop ?? 0) > 1)) win.scrollTo(0, 0);
      }, 80);
    }
    keyboard = open;
    root.setAttribute("data-ios-vv", "");
    root.style.setProperty("--dsh-vv-height", `${Math.round(height)}px`);
    root.style.setProperty("--dsh-vv-top", `${Math.round(top)}px`);
    root.toggleAttribute("data-ios-keyboard", open);
  };

  const schedule = (): void => {
    if (pending) return;
    pending = win.requestAnimationFrame(() => {
      pending = 0;
      update();
    });
  };

  // Only until the frame mounts. A subtree watch left running would wake on
  // every streaming message node.
  const treeWatch = new MutationObserver(() => {
    if (findFrame()) treeWatch.disconnect();
    schedule();
  });
  if (!findFrame() && doc.body) treeWatch.observe(doc.body, { childList: true, subtree: true });

  const onFocus = (): void => {
    schedule();
    later(schedule, 350);
  };
  const onRotate = (): void => {
    frozen = null;
    if (rotating) {
      win.clearTimeout(rotating);
      timers.delete(rotating);
    }
    rotating = later(() => {
      rotating = 0;
      schedule();
    }, 500);
  };

  win.addEventListener("resize", schedule);
  win.addEventListener("orientationchange", onRotate);
  win.screen.orientation?.addEventListener("change", onRotate);
  vv?.addEventListener("resize", schedule);
  vv?.addEventListener("scroll", schedule);
  doc.addEventListener("focusin", onFocus);
  doc.addEventListener("focusout", onFocus);
  update();

  return () => {
    if (pending) win.cancelAnimationFrame(pending);
    for (const id of timers) win.clearTimeout(id);
    timers.clear();
    frameWatch.disconnect();
    treeWatch.disconnect();
    win.removeEventListener("resize", schedule);
    win.removeEventListener("orientationchange", onRotate);
    win.screen.orientation?.removeEventListener("change", onRotate);
    vv?.removeEventListener("resize", schedule);
    vv?.removeEventListener("scroll", schedule);
    doc.removeEventListener("focusin", onFocus);
    doc.removeEventListener("focusout", onFocus);
    clearGeometry();
    root.removeAttribute("data-ios");
  };
}
