/**
 * Chrome-style minimal translucent central HUD overlay for macOS double-⌘Q quit confirmation.
 *
 * Uses a frameless, non-focusable, click-through transparent `BrowserWindow` rendered from a
 * self-contained inline `data:text/html` document (no preload, no remote resources).
 */

import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from "electron";

import type { QuitConfirmHud } from "../core/quit-confirm.js";

export const QUIT_CONFIRM_HUD_WINDOW_WIDTH = 420;
export const QUIT_CONFIRM_HUD_WINDOW_HEIGHT = 140;
export const QUIT_CONFIRM_HUD_FADE_OUT_MS = 240;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatQuitConfirmHudLabel(locale: string): string {
  return locale.toLowerCase().startsWith("zh") ? "再按一次 ⌘Q 退出" : "Press ⌘Q again to quit";
}

/**
 * Renders the self-contained HTML document for the macOS double-⌘Q confirmation HUD,
 * matching Chromium's `ConfirmQuitPanelController` palette, corner radius, and typography.
 */
export function renderQuitConfirmHudHtml(locale: string): string {
  const isZh = locale.toLowerCase().startsWith("zh");
  const lang = isZh ? "zh-CN" : "en";
  const label = escapeHtml(formatQuitConfirmHudLabel(locale));

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  *, *::before, *::after {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    display: flex;
    align-items: center;
    justify-content: center;
    -webkit-font-smoothing: antialiased;
  }
  .hud-pill {
    background: rgba(51, 51, 51, 0.78);
    -webkit-backdrop-filter: blur(16px);
    backdrop-filter: blur(16px);
    border-radius: 20px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
    padding: 20px 32px;
    color: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", sans-serif;
    font-size: 22px;
    font-weight: 700;
    line-height: 1.3;
    letter-spacing: -0.01em;
    text-shadow: 0 1px 1px rgba(0, 0, 0, 0.6);
    white-space: nowrap;
    user-select: none;
    -webkit-user-select: none;
    opacity: 0;
    transform: scale(0.97);
    transition: opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1),
                transform 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .hud-pill.visible {
    opacity: 1;
    transform: scale(1);
  }
  .hud-pill.hiding {
    opacity: 0;
    transform: scale(0.985);
    transition: opacity 220ms ease-out, transform 220ms ease-out;
  }
  @media (prefers-reduced-motion: reduce) {
    .hud-pill,
    .hud-pill.hiding {
      transform: none;
      transition: opacity 100ms linear;
    }
  }
</style>
</head>
<body>
  <div id="hud" class="hud-pill" role="status" aria-live="polite">${label}</div>
  <script>
    (function () {
      var pill = document.getElementById("hud");
      function show() {
        if (!pill) return;
        pill.classList.remove("hiding");
        pill.classList.remove("visible");
        void pill.offsetWidth;
        pill.classList.add("visible");
      }
      function hide() {
        if (!pill) return;
        pill.classList.remove("visible");
        pill.classList.add("hiding");
      }
      window.__codexhostQuitHud = { show: show, hide: hide };
      requestAnimationFrame(show);
    })();
  </script>
</body>
</html>`;
}

export interface HudBoundsLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Computes the centered bounds of the HUD window over `anchor`, optionally clamped to `workArea`
 * so the HUD remains fully visible even when the target window straddles a display edge.
 */
export function computeQuitConfirmHudBounds(
  anchor: HudBoundsLike,
  workArea?: HudBoundsLike | null,
  hudSize: { width: number; height: number } = {
    width: QUIT_CONFIRM_HUD_WINDOW_WIDTH,
    height: QUIT_CONFIRM_HUD_WINDOW_HEIGHT,
  },
): Rectangle {
  let x = Math.round(anchor.x + (anchor.width - hudSize.width) / 2);
  let y = Math.round(anchor.y + (anchor.height - hudSize.height) / 2);

  if (workArea) {
    if (workArea.width >= hudSize.width) {
      const minX = Math.round(workArea.x);
      const maxX = Math.round(workArea.x + workArea.width - hudSize.width);
      x = Math.min(Math.max(x, minX), maxX);
    }
    if (workArea.height >= hudSize.height) {
      const minY = Math.round(workArea.y);
      const maxY = Math.round(workArea.y + workArea.height - hudSize.height);
      y = Math.min(Math.max(y, minY), maxY);
    }
  }

  return {
    x,
    y,
    width: hudSize.width,
    height: hudSize.height,
  };
}

export interface QuitConfirmHudElectron {
  BrowserWindow: {
    new (options: BrowserWindowConstructorOptions): BrowserWindow;
    getFocusedWindow(): BrowserWindow | null;
  };
  screen: {
    getPrimaryDisplay(): { workArea: Rectangle };
    getDisplayMatching?(rect: Rectangle): { workArea: Rectangle };
  };
}

export interface QuitConfirmHudDeps {
  electron: QuitConfirmHudElectron;
  platform: NodeJS.Platform;
  getLocale(): string;
  getMainWindow(): BrowserWindow | null;
  schedule?(callback: () => void, delayMs: number): () => void;
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

function isUsableAnchorWindow(
  win: BrowserWindow | null,
  hudWindow: BrowserWindow | null,
): win is BrowserWindow {
  if (!win || win === hudWindow || win.isDestroyed()) {
    return false;
  }
  if (typeof win.isVisible === "function" && !win.isVisible()) {
    return false;
  }
  if (typeof win.isMinimized === "function" && win.isMinimized()) {
    return false;
  }
  return true;
}

export function createQuitConfirmHud(deps: QuitConfirmHudDeps): QuitConfirmHud {
  const { electron, platform } = deps;
  const schedule = deps.schedule ?? defaultSchedule;

  let hudWindow: BrowserWindow | null = null;
  let loadedLocaleKey: string | null = null;
  let loaded = false;
  let visibleWanted = false;
  let disposed = false;
  let cancelHideTimer: (() => void) | null = null;

  const clearHideTimer = () => {
    if (cancelHideTimer) {
      cancelHideTimer();
      cancelHideTimer = null;
    }
  };

  const resolveBounds = (): Rectangle => {
    const focused = electron.BrowserWindow.getFocusedWindow?.() ?? null;
    const anchorWindow = isUsableAnchorWindow(focused, hudWindow)
      ? focused
      : isUsableAnchorWindow(deps.getMainWindow(), hudWindow)
        ? deps.getMainWindow()!
        : null;

    const primaryWorkArea = electron.screen.getPrimaryDisplay().workArea;
    if (!anchorWindow) {
      return computeQuitConfirmHudBounds(primaryWorkArea, primaryWorkArea);
    }

    const anchorBounds = anchorWindow.getBounds();
    const displayWorkArea =
      electron.screen.getDisplayMatching?.(anchorBounds)?.workArea ?? primaryWorkArea;
    return computeQuitConfirmHudBounds(anchorBounds, displayWorkArea);
  };

  const revealWindow = (win: BrowserWindow, triggerAnimation: boolean) => {
    if (disposed || !visibleWanted || win.isDestroyed()) {
      return;
    }
    const bounds = resolveBounds();
    if (typeof win.setBounds === "function") {
      win.setBounds(bounds, false);
    } else {
      win.setPosition?.(bounds.x, bounds.y);
      win.setSize?.(bounds.width, bounds.height);
    }
    if (typeof win.showInactive === "function") {
      win.showInactive();
    } else {
      win.show();
    }
    if (triggerAnimation) {
      win.webContents
        ?.executeJavaScript?.("window.__codexhostQuitHud?.show?.()")
        ?.catch?.(() => {});
    }
  };

  const ensureWindow = (locale: string): BrowserWindow => {
    const localeKey = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
    if (hudWindow && !hudWindow.isDestroyed()) {
      if (loadedLocaleKey !== localeKey) {
        loadedLocaleKey = localeKey;
        loaded = false;
        const html = renderQuitConfirmHudHtml(locale);
        void hudWindow
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
          .catch(() => {});
      }
      return hudWindow;
    }

    const bounds = resolveBounds();
    const win = new electron.BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    win.setAlwaysOnTop?.(true, "floating");
    win.setIgnoreMouseEvents?.(true);
    if (platform === "darwin") {
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    }
    win.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents?.on?.("will-navigate", (event: { preventDefault(): void }, url: string) => {
      if (!url.startsWith("data:text/html")) {
        event.preventDefault();
      }
    });
    win.webContents?.on?.("did-finish-load", () => {
      if (hudWindow !== win || win.isDestroyed()) {
        return;
      }
      loaded = true;
      revealWindow(win, false);
    });
    win.on?.("closed", () => {
      if (hudWindow === win) {
        hudWindow = null;
        loaded = false;
        loadedLocaleKey = null;
      }
    });

    hudWindow = win;
    loadedLocaleKey = localeKey;
    loaded = false;
    const html = renderQuitConfirmHudHtml(locale);
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
    return win;
  };

  return {
    show() {
      if (disposed || platform !== "darwin") {
        return;
      }
      clearHideTimer();
      visibleWanted = true;
      const win = ensureWindow(deps.getLocale());
      if (loaded) {
        revealWindow(win, true);
      }
    },

    hide(options?: { immediate?: boolean }) {
      clearHideTimer();
      visibleWanted = false;
      const win = hudWindow;
      if (!win || win.isDestroyed()) {
        return;
      }
      if (options?.immediate === true || !loaded) {
        win.hide();
        return;
      }
      win.webContents
        ?.executeJavaScript?.("window.__codexhostQuitHud?.hide?.()")
        ?.catch?.(() => {});
      cancelHideTimer = schedule(() => {
        cancelHideTimer = null;
        if (!visibleWanted && hudWindow === win && !win.isDestroyed()) {
          win.hide();
        }
      }, QUIT_CONFIRM_HUD_FADE_OUT_MS);
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      clearHideTimer();
      visibleWanted = false;
      const win = hudWindow;
      hudWindow = null;
      loaded = false;
      loadedLocaleKey = null;
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
    },
  };
}
