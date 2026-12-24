import { BrowserWindow, app, shell } from "electron";

import { MACOS_TRAFFIC_LIGHT_POSITION, MAX_SESSION_WINDOWS } from "../../shared/contracts.js";
import { attachNativeContextMenu } from "./context-menu.js";
import {
  allowNavigation,
  applyHostRoute,
  classifyNewWindow,
  isSameWebOrigin,
  registerManagedSessionPermissions,
  validHostRoute,
} from "./security.js";

export const SESSION_WINDOW_PREFIX = "session-";

const DEFAULT_SESSION_WIDTH = 1040;
const DEFAULT_SESSION_HEIGHT = 760;
const MIN_SESSION_WIDTH = 400;
const MIN_SESSION_HEIGHT = 320;
const MAX_TITLE_CHARS = 80;

export function isSessionWindowLabel(label: string): boolean {
  return label.startsWith(SESSION_WINDOW_PREFIX);
}

export function sanitizeSessionWindowTitle(raw: string | null | undefined): string {
  const cleaned =
    typeof raw === "string"
      ? Array.from(raw.replace(/[\p{Cc}\p{Cs}]/gu, "").trim())
          .slice(0, MAX_TITLE_CHARS)
          .join("")
      : "";
  return cleaned.length === 0 ? "CodexHost" : `${cleaned} — CodexHost`;
}

export function buildSessionWindowUrl(baseUrl: string, route: string): string {
  if (!validHostRoute(route)) {
    throw new Error("Invalid session route for new window");
  }
  return applyHostRoute(baseUrl, route);
}

export interface ManagedSessionWindow {
  readonly label: string;
  readonly window: BrowserWindow;
  readonly originUrl: string;
}

export class SessionWindowManager {
  private readonly byLabel = new Map<string, ManagedSessionWindow>();
  private readonly byWebContentsId = new Map<number, ManagedSessionWindow>();
  private nextId = 1;

  constructor(
    private readonly options: {
      preloadPath: string;
      userAgent: string;
      platform: NodeJS.Platform;
      getLocale?: () => string;
      getHomeLogin: () => string | null;
      getZoomFactor: () => number;
      openPreviewWindow: (url: string, loginUrl: string | null) => void;
      onShortcutRelease: (label: string) => void;
      onWindowOpened?: (label: string) => void;
      onWindowClosed?: (label: string) => void;
    },
  ) {}

  hasOpenWindows(): boolean {
    return this.byLabel.size > 0;
  }

  hasOtherWindows(excludingLabel: string): boolean {
    for (const label of this.byLabel.keys()) {
      if (label !== excludingLabel) {
        return true;
      }
    }
    return false;
  }

  getByWebContentsId(webContentsId: number): ManagedSessionWindow | null {
    return this.byWebContentsId.get(webContentsId) ?? null;
  }

  getOriginByWebContentsId(webContentsId: number): string | null {
    const entry = this.byWebContentsId.get(webContentsId);
    if (!entry || entry.window.isDestroyed()) {
      return null;
    }
    return entry.originUrl;
  }

  getByLabel(label: string): BrowserWindow | null {
    const entry = this.byLabel.get(label);
    return entry && !entry.window.isDestroyed() ? entry.window : null;
  }

  applyZoomFactorToAll(factor: number, excludingWebContentsId?: number): void {
    for (const entry of this.byLabel.values()) {
      if (!entry.window.isDestroyed() && entry.window.webContents.id !== excludingWebContentsId) {
        entry.window.webContents.setZoomFactor(factor);
      }
    }
  }

  open(baseUrl: string, route: string, title?: string | null): string {
    if (this.byLabel.size >= MAX_SESSION_WINDOWS) {
      throw new Error(
        `Cannot open more than ${MAX_SESSION_WINDOWS} separate session windows at once`,
      );
    }

    const targetUrl = buildSessionWindowUrl(baseUrl, route);
    const label = `${SESSION_WINDOW_PREFIX}${this.nextId++}`;
    const windowTitle = sanitizeSessionWindowTitle(title);

    const win = new BrowserWindow({
      title: windowTitle,
      width: DEFAULT_SESSION_WIDTH,
      height: DEFAULT_SESSION_HEIGHT,
      minWidth: MIN_SESSION_WIDTH,
      minHeight: MIN_SESSION_HEIGHT,
      center: true,
      show: true,
      frame: this.options.platform !== "win32",
      titleBarStyle: this.options.platform === "darwin" ? "hidden" : undefined,
      trafficLightPosition:
        this.options.platform === "darwin" ? { ...MACOS_TRAFFIC_LIGHT_POSITION } : undefined,
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const wc = win.webContents;
    wc.setUserAgent(this.options.userAgent);
    wc.setZoomFactor(this.options.getZoomFactor());

    const entry: ManagedSessionWindow = {
      label,
      window: win,
      originUrl: baseUrl,
    };
    this.byLabel.set(label, entry);
    this.byWebContentsId.set(wc.id, entry);

    const disposePermissions = registerManagedSessionPermissions(wc.session, wc.id, () => ({
      page: { kind: "web" },
      homeLogin: this.options.getHomeLogin(),
      activeOrigin: entry.originUrl,
      isMainWindow: false,
    }));

    const disposeContextMenu = attachNativeContextMenu(wc, {
      getLocale: () => this.options.getLocale?.() ?? app.getLocale() ?? "en",
    });

    wc.on("will-navigate", (event, navUrl) => {
      const decision = allowNavigation(
        { kind: "web" },
        this.options.getHomeLogin(),
        entry.originUrl,
        null,
        navUrl,
      );
      if (decision === "web" || decision === "web_preview_resource") {
        this.options.onShortcutRelease(label);
        return;
      }
      event.preventDefault();
      if (decision === "browser") {
        void shell.openExternal(navUrl);
      }
    });

    wc.on("will-redirect", (event, navUrl, _isInPlace, isMainFrame) => {
      const mainFrame = typeof isMainFrame === "boolean" ? isMainFrame : event.isMainFrame;
      if (!mainFrame) {
        return;
      }
      const redirectUrl = typeof navUrl === "string" && navUrl.length > 0 ? navUrl : event.url;
      const decision = allowNavigation(
        { kind: "web" },
        this.options.getHomeLogin(),
        entry.originUrl,
        null,
        redirectUrl,
      );
      if (decision === "web" || decision === "web_preview_resource") {
        this.options.onShortcutRelease(label);
        return;
      }
      event.preventDefault();
    });

    wc.setWindowOpenHandler(({ url }) => {
      const homeLogin = this.options.getHomeLogin();
      const action = classifyNewWindow(url, homeLogin, entry.originUrl);
      if (action === "browser") {
        void shell.openExternal(url);
        return { action: "deny" };
      }
      if (action === "preview_window") {
        const previewLogin = isSameWebOrigin(url, entry.originUrl) ? entry.originUrl : homeLogin;
        this.options.openPreviewWindow(url, previewLogin);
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

    wc.on("did-finish-load", () => {
      if (!win.isDestroyed()) {
        wc.setZoomFactor(this.options.getZoomFactor());
      }
    });

    win.on("blur", () => {
      this.options.onShortcutRelease(label);
    });

    win.on("closed", () => {
      disposePermissions();
      disposeContextMenu();
      this.byLabel.delete(label);
      this.byWebContentsId.delete(wc.id);
      this.options.onShortcutRelease(label);
      this.options.onWindowClosed?.(label);
    });

    this.options.onWindowOpened?.(label);
    void win.loadURL(targetUrl).catch((error) => {
      console.error("CodexHost: could not load session window URL:", error);
    });
    return label;
  }

  closeAll(): void {
    for (const entry of [...this.byLabel.values()]) {
      if (!entry.window.isDestroyed()) {
        entry.window.destroy();
      }
    }
    this.byLabel.clear();
    this.byWebContentsId.clear();
  }
}
