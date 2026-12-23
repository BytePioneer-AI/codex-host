import { BrowserWindow, screen, shell } from "electron";

import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  type NativeOcclusionBridge,
  type WindowVisibilityPayload,
} from "../../shared/contracts.js";
import {
  allowNavigation,
  classifyNewWindow,
  isSameWebOrigin,
  mainPageRecoveryUrl,
} from "./security.js";
import type { ShellPage } from "./types.js";
import {
  WINDOW_HIDE_RECONCILE_DELAYS_MS,
  WindowVisibilityTracker,
  computeWindowHidden,
} from "./visibility.js";
import type { RectBounds, WindowGeometryAdapter, WindowStateStore } from "./window-state.js";

const DEFAULT_MAIN_WIDTH = 1140;
const DEFAULT_MAIN_HEIGHT = 800;
const MIN_MAIN_WIDTH = 400;
const MIN_MAIN_HEIGHT = 320;

export const SHELL_EVENT_CHANNEL = "codexhost:shell-event";

export function sanitizeHostSwitchFailureReason(reason: string): string {
  const words = reason.split(/\s+/).filter((word) => word.length > 0);
  const cleanedWords = words.map((word) => {
    const schemePos = word.indexOf("://");
    if (schemePos !== -1) {
      const prefix = word.slice(0, schemePos);
      const rest = word.slice(schemePos + 3);
      if (prefix.endsWith("http") || prefix.endsWith("https")) {
        const hostEnd = rest.search(/[/?#]/);
        return `${prefix}://${hostEnd === -1 ? rest : rest.slice(0, hostEnd)}`;
      }
    }
    const cut = word.search(/[?#]/);
    return cut === -1 ? word : word.slice(0, cut);
  });
  const trimmed = Array.from(cleanedWords.join(" ").replace(/[\p{Cc}\p{Cs}]/gu, ""))
    .slice(0, 256)
    .join("")
    .trim();
  return trimmed || "Navigation failed";
}

export function createGeometryAdapter(win: BrowserWindow): WindowGeometryAdapter {
  return {
    isMinimized: () => win.isMinimized(),
    isMaximized: () => win.isMaximized(),
    isFullScreen: () => win.isFullScreen(),
    getBounds: () => win.getBounds(),
    setPosition: (x, y) => win.setPosition(x, y),
    setSize: (width, height) => win.setSize(width, height),
    maximize: () => win.maximize(),
    setFullScreen: (flag) => win.setFullScreen(flag),
  };
}

export function getDisplayWorkAreas(): RectBounds[] {
  const primary = screen.getPrimaryDisplay();
  const displays = screen.getAllDisplays();
  const seen = new Set<number>();
  const areas: RectBounds[] = [];
  for (const display of [primary, ...displays]) {
    if (!seen.has(display.id)) {
      seen.add(display.id);
      areas.push(display.workArea);
    }
  }
  return areas;
}

export interface MainWindowCallbacks {
  preloadPath: string;
  userAgent: string;
  platform: NodeJS.Platform;
  windowState: WindowStateStore;
  visibility: WindowVisibilityTracker;
  occlusion: NativeOcclusionBridge;
  getPage: () => ShellPage;
  getHomeLogin: () => string | null;
  getActiveOrigin: () => string | null;
  getPendingOrigin: () => string | null;
  getZoomFactor: () => number;
  isStopping: () => boolean;
  onNavigationStarted: (loadedUrl: string) => void;
  onPendingSwitchFailed: (failingUrl: string | null, reason: string) => void;
  onRenderProcessGone: () => void;
  onCloseRequested: () => void;
  onDestroyed: () => void;
  onOpenPreviewWindow: (url: string, loginUrl: string | null) => void;
}

export class MainWindowController {
  private win: BrowserWindow | null = null;
  private disposeOcclusion: (() => void) | null = null;
  private reconcileTimers: NodeJS.Timeout[] = [];

  constructor(private readonly cb: MainWindowCallbacks) {}

  getWindow(): BrowserWindow | null {
    if (this.win && this.win.isDestroyed()) {
      this.win = null;
    }
    return this.win;
  }

  getWebContentsId(): number | null {
    const win = this.getWindow();
    return win ? win.webContents.id : null;
  }

  getCurrentUrl(): string | null {
    const win = this.getWindow();
    if (!win) {
      return null;
    }
    try {
      return win.webContents.getURL() || null;
    } catch {
      return null;
    }
  }

  emitEvent(event: Record<string, unknown>): void {
    const win = this.getWindow();
    if (!win) {
      return;
    }
    try {
      win.webContents.send(SHELL_EVENT_CHANNEL, event);
    } catch {
      // ignore closed webContents
    }
  }

  emitVisibility(state: WindowVisibilityPayload): void {
    this.emitEvent({
      type: "window-hidden",
      hidden: state.hidden,
      revision: state.revision,
    });
  }

  isWindowOccluded(): boolean {
    const win = this.getWindow();
    if (!win || this.cb.platform !== "darwin") {
      return false;
    }
    try {
      return this.cb.occlusion.isOccluded(win.getNativeWindowHandle());
    } catch {
      return false;
    }
  }

  computeHidden(): boolean {
    const win = this.getWindow();
    if (!win) {
      return true;
    }
    return computeWindowHidden(win.isVisible(), win.isMinimized(), this.isWindowOccluded());
  }

  refreshVisibility(): void {
    const next = this.cb.visibility.update(this.computeHidden());
    if (next) {
      this.emitVisibility(next);
    }
  }

  syncVisibilityExplicit(hidden: boolean): void {
    this.clearReconcileTimers();
    const next = this.cb.visibility.setExplicit(hidden);
    if (next) {
      this.emitVisibility(next);
    }
  }

  scheduleVisibilityRefresh(): void {
    this.clearReconcileTimers();
    const generation = this.cb.visibility.beginReconcile();
    const alreadyHidden = this.cb.visibility.getState().hidden;

    const runCheck = () => {
      if (this.cb.isStopping() || !this.cb.visibility.isReconcileCurrent(generation)) {
        return;
      }
      const next = this.cb.visibility.applyReconciled(generation, this.computeHidden());
      if (next) {
        this.emitVisibility(next);
      }
    };

    const immediate = setTimeout(runCheck, 0);
    this.reconcileTimers.push(immediate);
    if (alreadyHidden) {
      return;
    }
    for (const delay of WINDOW_HIDE_RECONCILE_DELAYS_MS) {
      const timer = setTimeout(runCheck, delay);
      this.reconcileTimers.push(timer);
    }
  }

  private clearReconcileTimers(): void {
    for (const timer of this.reconcileTimers) {
      clearTimeout(timer);
    }
    this.reconcileTimers = [];
  }

  create(initialUrl: string): BrowserWindow {
    const existing = this.getWindow();
    if (existing) {
      return existing;
    }

    const win = new BrowserWindow({
      title: "CodexHost",
      width: DEFAULT_MAIN_WIDTH,
      height: DEFAULT_MAIN_HEIGHT,
      minWidth: MIN_MAIN_WIDTH,
      minHeight: MIN_MAIN_HEIGHT,
      show: false,
      frame: this.cb.platform !== "win32",
      titleBarStyle: this.cb.platform === "darwin" ? "hidden" : undefined,
      trafficLightPosition:
        this.cb.platform === "darwin" ? { ...MACOS_TRAFFIC_LIGHT_POSITION } : undefined,
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.cb.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    this.win = win;
    const wc = win.webContents;
    wc.setUserAgent(this.cb.userAgent);
    wc.setZoomFactor(this.cb.getZoomFactor());

    this.cb.windowState.restore(createGeometryAdapter(win), getDisplayWorkAreas());

    wc.session.setPermissionRequestHandler((_webContents, permission, callback) => {
      const allow = this.cb.getPage().kind === "web" && permission === "media";
      callback(allow);
    });

    wc.on("will-navigate", (event, navUrl) => {
      const decision = allowNavigation(
        this.cb.getPage(),
        this.cb.getHomeLogin(),
        this.cb.getActiveOrigin(),
        this.cb.getPendingOrigin(),
        navUrl,
      );
      if (decision === "embedded" || decision === "web" || decision === "web_preview_resource") {
        return;
      }
      event.preventDefault();
      if (decision === "browser") {
        void shell.openExternal(navUrl);
      }
    });

    wc.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) {
        return;
      }
      this.cb.onNavigationStarted(url);
      const recovery = mainPageRecoveryUrl(
        this.cb.getPage(),
        this.cb.getHomeLogin(),
        this.cb.getActiveOrigin(),
        url,
      );
      if (recovery && !win.isDestroyed()) {
        void win.loadURL(recovery);
      }
    });

    wc.on("did-finish-load", () => {
      if (!win.isDestroyed()) {
        wc.setZoomFactor(this.cb.getZoomFactor());
      }
    });

    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) {
        return;
      }
      this.cb.onPendingSwitchFailed(validatedURL || null, errorDescription || "Navigation failed");
    });

    wc.setWindowOpenHandler(({ url }) => {
      const page = this.cb.getPage();
      const homeLogin = this.cb.getHomeLogin();
      const activeOrigin = this.cb.getActiveOrigin();
      let action = classifyNewWindow(url, homeLogin, activeOrigin);
      if ((action === "main_web" || action === "preview_window") && page.kind !== "web") {
        action = "deny";
      }
      if (action === "browser") {
        void shell.openExternal(url);
        return { action: "deny" };
      }
      if (action === "preview_window") {
        const previewLogin =
          activeOrigin && isSameWebOrigin(url, activeOrigin) ? activeOrigin : homeLogin;
        this.cb.onOpenPreviewWindow(url, previewLogin);
        return { action: "deny" };
      }
      if (action === "main_web") {
        if (!win.isDestroyed()) {
          void win.loadURL(url);
        }
        return { action: "deny" };
      }
      return { action: "deny" };
    });

    wc.on("render-process-gone", () => {
      this.cb.onRenderProcessGone();
    });

    win.on("close", (event) => {
      if (this.cb.isStopping()) {
        return;
      }
      event.preventDefault();
      this.cb.onCloseRequested();
    });

    win.on("resize", () => {
      this.refreshVisibility();
      this.cb.windowState.capture(createGeometryAdapter(win));
    });

    win.on("move", () => {
      this.cb.windowState.capture(createGeometryAdapter(win));
    });

    win.on("minimize", () => {
      this.scheduleVisibilityRefresh();
    });

    win.on("restore", () => {
      this.refreshVisibility();
    });

    win.on("focus", () => {
      const hidden = this.computeHidden();
      this.syncVisibilityExplicit(hidden);
      if (hidden) {
        this.scheduleVisibilityRefresh();
      }
    });

    win.on("blur", () => {
      this.scheduleVisibilityRefresh();
    });

    win.on("closed", () => {
      this.teardownOcclusion();
      this.clearReconcileTimers();
      if (this.win === win) {
        this.win = null;
      }
      this.cb.onDestroyed();
    });

    if (this.cb.platform === "darwin") {
      try {
        this.disposeOcclusion = this.cb.occlusion.observe(win.getNativeWindowHandle(), () => {
          if (!this.cb.isStopping()) {
            this.refreshVisibility();
          }
        });
      } catch {
        this.disposeOcclusion = null;
      }
    }

    void win.loadURL(initialUrl).catch((error) => {
      console.error("CodexHost: could not load initial main window URL:", error);
    });

    return win;
  }

  navigate(url: string): void {
    const win = this.getWindow();
    if (!win) {
      return;
    }
    void win.loadURL(url).catch((error) => {
      console.error("CodexHost: could not navigate the desktop window:", error);
    });
  }

  reload(): boolean {
    const win = this.getWindow();
    if (!win) {
      return false;
    }
    try {
      win.webContents.reload();
      return true;
    } catch {
      return false;
    }
  }

  destroy(): void {
    const win = this.getWindow();
    this.teardownOcclusion();
    this.clearReconcileTimers();
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }

  private teardownOcclusion(): void {
    if (this.disposeOcclusion) {
      try {
        this.disposeOcclusion();
      } catch {
        // ignore observer teardown failures
      }
      this.disposeOcclusion = null;
    }
  }
}
