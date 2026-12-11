/**
 * Window and tab visibility gate for pausing decorative CSS animations while
 * the page is not visible. Combines `document.hidden` (browser tabs and
 * occluded WebViews) with the desktop shell's hidden/minimized flag via
 * logical OR so neither source can prematurely clear the other.
 * @module @deepseek-ai/dsh-client-web/src/window-visibility
 */

/** Root `<html>` attribute that pauses CSS animations in `base.css`. */
export const WINDOW_HIDDEN_ATTRIBUTE = "data-codexhost-window-hidden";

/** Root `<html>` attribute set while the window is unfocused to pause ambient animations & blur. */
export const WINDOW_UNFOCUSED_ATTRIBUTE = "data-codexhost-window-unfocused";

/** CustomEvent dispatched on `window` by the desktop shell when its hidden state changes. */
export const SHELL_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-change";

/** Minimal root element surface needed to toggle the hidden/unfocused attributes. */
export interface WindowVisibilityRootElement {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/** Minimal document surface watched by {@link installWindowVisibilityGate}. */
export interface WindowVisibilityDocument {
  readonly hidden: boolean;
  readonly documentElement: WindowVisibilityRootElement | null;
  hasFocus?: () => boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** Detail payload carried by {@link SHELL_WINDOW_HIDDEN_EVENT}. */
export interface ShellWindowHiddenEventDetail {
  readonly hidden?: boolean;
}

/** Minimal window surface watched for desktop-shell visibility and focus updates. */
export interface WindowVisibilityTarget {
  __codexhostWindowHidden?: boolean;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

/** Optional seams for {@link installWindowVisibilityGate}. */
export interface WindowVisibilityGateOptions {
  readonly document?: WindowVisibilityDocument;
  readonly window?: WindowVisibilityTarget;
}

/**
 * Keep `document.documentElement[data-codexhost-window-hidden]` synchronized
 * with both `document.hidden` and desktop-shell hide/minimize/occlusion notifications,
 * and keep `data-codexhost-window-unfocused` synchronized with window focus/blur
 * so unfocused visible windows drop heavy backdrop blur and ambient infinite animations
 * without conflating focus loss with full window hiding.
 * @param options - Optional document/window seams for testing or custom owners.
 * @returns Disposer that detaches listeners and clears the attributes when appropriate.
 */
export function installWindowVisibilityGate(options?: WindowVisibilityGateOptions): () => void {
  const doc = options?.document ?? (typeof document !== "undefined" ? document : undefined);
  if (doc === undefined) return () => {};
  const win =
    options !== undefined && "window" in options
      ? options.window
      : typeof window !== "undefined"
        ? (window as WindowVisibilityTarget)
        : undefined;

  let shellHidden = Boolean(win?.__codexhostWindowHidden);
  let unfocused = typeof doc.hasFocus === "function" ? !doc.hasFocus() : false;

  const sync = (): void => {
    const root = doc.documentElement;
    if (root === null) return;
    if (shellHidden || doc.hidden) {
      root.setAttribute(WINDOW_HIDDEN_ATTRIBUTE, "");
    } else {
      root.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
    }
    if (unfocused) {
      root.setAttribute(WINDOW_UNFOCUSED_ATTRIBUTE, "");
    } else {
      root.removeAttribute(WINDOW_UNFOCUSED_ATTRIBUTE);
    }
  };

  const onVisibilityChange = (): void => {
    if (!doc.hidden && typeof doc.hasFocus === "function") {
      unfocused = !doc.hasFocus();
    }
    sync();
  };

  const onShellHiddenChange = (event: Event): void => {
    const detail = (event as CustomEvent<ShellWindowHiddenEventDetail | undefined>).detail;
    shellHidden =
      typeof detail?.hidden === "boolean" ? detail.hidden : Boolean(win?.__codexhostWindowHidden);
    sync();
  };

  const onWindowBlur = (): void => {
    unfocused = true;
    sync();
  };

  const onWindowFocus = (): void => {
    unfocused = false;
    sync();
  };

  doc.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener(SHELL_WINDOW_HIDDEN_EVENT, onShellHiddenChange);
  win?.addEventListener("blur", onWindowBlur);
  win?.addEventListener("focus", onWindowFocus);
  sync();

  return () => {
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener(SHELL_WINDOW_HIDDEN_EVENT, onShellHiddenChange);
    win?.removeEventListener("blur", onWindowBlur);
    win?.removeEventListener("focus", onWindowFocus);
    doc.documentElement?.removeAttribute(WINDOW_UNFOCUSED_ATTRIBUTE);
    if (!Boolean(win?.__codexhostWindowHidden)) {
      doc.documentElement?.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
    }
  };
}
