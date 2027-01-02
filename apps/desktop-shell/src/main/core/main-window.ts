import fs from "node:fs";
import path from "node:path";

import { BrowserWindow, app, nativeTheme, screen, shell } from "electron";

import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  type NativeOcclusionBridge,
  type WindowVisibilityPayload,
} from "../../shared/contracts.js";
import { attachNativeContextMenu, isPermittedWebImageSaveUrl } from "./context-menu.js";
import {
  isAbortedLoadError,
  normalizeRenderProcessGoneDetails,
  safeGetOsProcessId,
  type RenderProcessGoneInfo,
} from "./recovery.js";
import {
  allowNavigation,
  classifyNewWindow,
  isLiveWebDocument,
  isSameWebOrigin,
  mainPageRecoveryUrl,
  registerManagedSessionPermissions,
} from "./security.js";
import { resolveIconsDir } from "./shell-paths.js";
import { logRecoveryNavigationError } from "./startup-log.js";
import type { PendingHostSwitch, ShellPage } from "./types.js";
import {
  WINDOW_HIDE_RECONCILE_DELAYS_MS,
  WindowVisibilityTracker,
  computeWindowFocused,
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

export function getPrimaryDisplayScaleFactor(): number {
  const primary = screen.getPrimaryDisplay();
  const scaleFactor = primary?.scaleFactor;
  return typeof scaleFactor === "number" && Number.isFinite(scaleFactor) && scaleFactor > 0
    ? scaleFactor
    : 1;
}

export function resolveWindowIconPath(platform: NodeJS.Platform): string | undefined {
  if (platform === "darwin") {
    return undefined;
  }
  const iconsDir = resolveIconsDir();
  const candidates = platform === "win32" ? ["icon.ico", "dock.png"] : ["dock.png", "icon.ico"];
  for (const name of candidates) {
    const candidate = path.join(iconsDir, name);
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore fs errors
    }
  }
  return undefined;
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

export interface HostSwitchNavigationState {
  readonly page: ShellPage;
  readonly homeLogin: string | null;
  readonly activeOrigin: string | null;
  readonly pendingSwitch: PendingHostSwitch | null;
}

export function isRemoteHostNavigationActive(
  activeOrigin: string | null,
  pendingSwitch: PendingHostSwitch | null,
): boolean {
  return activeOrigin !== null || (pendingSwitch !== null && !pendingSwitch.isHome);
}

export function applyMainNavigationCommit(
  state: HostSwitchNavigationState,
  loadedUrl: string,
): { activeOrigin: string | null; pendingSwitch: PendingHostSwitch | null } {
  if (state.page.kind !== "web") {
    return { activeOrigin: state.activeOrigin, pendingSwitch: null };
  }
  if (state.pendingSwitch && isLiveWebDocument(loadedUrl, state.pendingSwitch.origin)) {
    const nextActiveOrigin =
      state.pendingSwitch.isHome || (state.homeLogin && isSameWebOrigin(loadedUrl, state.homeLogin))
        ? null
        : state.pendingSwitch.origin;
    return { activeOrigin: nextActiveOrigin, pendingSwitch: null };
  }
  if (state.homeLogin && isLiveWebDocument(loadedUrl, state.homeLogin)) {
    return { activeOrigin: null, pendingSwitch: null };
  }
  return { activeOrigin: state.activeOrigin, pendingSwitch: state.pendingSwitch };
}

export function applyHostSwitchFailure(
  state: HostSwitchNavigationState,
  failingUrl: string | null,
  currentUrl: string | null,
  reason: string,
  attemptId: number | null = null,
): {
  handled: boolean;
  pendingSwitch: PendingHostSwitch | null;
  sanitizedReason?: string;
  recoveryUrl?: string;
} {
  if (!state.pendingSwitch) {
    return { handled: false, pendingSwitch: null };
  }
  if (attemptId !== null && attemptId !== state.pendingSwitch.attemptId) {
    return { handled: false, pendingSwitch: state.pendingSwitch };
  }
  if (failingUrl && !isSameWebOrigin(failingUrl, state.pendingSwitch.origin)) {
    return { handled: false, pendingSwitch: state.pendingSwitch };
  }
  const expectedOrigin = state.activeOrigin ?? state.homeLogin;
  const stillOnPreviousPage = Boolean(
    expectedOrigin && currentUrl && isLiveWebDocument(currentUrl, expectedOrigin),
  );
  return {
    handled: true,
    pendingSwitch: null,
    sanitizedReason: sanitizeHostSwitchFailureReason(reason),
    ...(!stillOnPreviousPage && expectedOrigin ? { recoveryUrl: expectedOrigin } : {}),
  };
}

export function applyHostSwitchAbort(
  state: HostSwitchNavigationState,
  abortedUrl: string | null,
  attemptId: number | null,
): {
  handled: boolean;
  pendingSwitch: PendingHostSwitch | null;
} {
  if (!state.pendingSwitch) {
    return { handled: false, pendingSwitch: null };
  }
  if (attemptId === null || attemptId !== state.pendingSwitch.attemptId) {
    return { handled: false, pendingSwitch: state.pendingSwitch };
  }
  if (abortedUrl && !isSameWebOrigin(abortedUrl, state.pendingSwitch.origin)) {
    return { handled: false, pendingSwitch: state.pendingSwitch };
  }
  return {
    handled: true,
    pendingSwitch: null,
  };
}

export { isAbortedLoadError };

export interface MainWindowCallbacks {
  preloadPath: string;
  userAgent: string;
  platform: NodeJS.Platform;
  getLocale?: () => string;
  windowState: WindowStateStore;
  visibility: WindowVisibilityTracker;
  occlusion: NativeOcclusionBridge;
  getPage: () => ShellPage;
  getHomeLogin: () => string | null;
  getActiveOrigin: () => string | null;
  getPendingOrigin: () => string | null;
  getZoomFactor: () => number;
  isStopping: () => boolean;
  onNavigationCommitted: (loadedUrl: string) => void;
  onPendingSwitchFailed: (
    failingUrl: string | null,
    reason: string,
    attemptId?: number | null,
  ) => void;
  onPendingSwitchAborted?: (attemptId: number, abortedUrl: string | null) => void;
  onRecoveryNavigationFailed?: (failingUrl: string, recoveryReason: string) => void;
  onRenderProcessGone: (details: RenderProcessGoneInfo) => void;
  onVisibilityStateChanged?: () => void;
  onWindowCreated?: (win: BrowserWindow) => void;
  onCloseRequested: () => void;
  onDestroyed: () => void;
  onOpenPreviewWindow: (url: string, loginUrl: string | null) => void;
}

export class MainWindowController {
  private win: BrowserWindow | null = null;
  private disposeOcclusion: (() => void) | null = null;
  private disposePermissions: (() => void) | null = null;
  private disposeContextMenu: (() => void) | null = null;
  private pendingWindowMode: "fullscreen" | "maximized" | null = null;
  private reconcileTimers: NodeJS.Timeout[] = [];
  private activeSwitchNavigation: {
    attemptId: number;
    url: string;
  } | null = null;
  private lastRendererPid: number | null = null;
  private navigationGeneration = 0;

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

  getRendererPid(): number | null {
    const win = this.getWindow();
    if (!win) {
      return null;
    }
    const pid = safeGetOsProcessId(win.webContents);
    if (pid !== null) {
      this.lastRendererPid = pid;
    }
    return pid;
  }

  getSidebarRendererPids(): number[] {
    const win = this.getWindow();
    if (!win) {
      return [];
    }
    const contentView = (
      win as unknown as {
        contentView?: {
          children?: ReadonlyArray<{
            webContents?: {
              id?: number;
              getOSProcessId?: () => number;
              isDestroyed?: () => boolean;
            };
          }>;
        };
      }
    ).contentView;
    const children = contentView?.children;
    if (!Array.isArray(children) || children.length === 0) {
      return [];
    }
    const mainWcId = win.webContents.id;
    const pids = new Set<number>();
    for (const child of children) {
      const childWc = child?.webContents;
      if (!childWc || childWc.id === mainWcId) {
        continue;
      }
      const pid = safeGetOsProcessId(childWc);
      if (pid !== null) {
        pids.add(pid);
      }
    }
    return [...pids];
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
      focused: state.focused,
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

  computeFocused(hidden = this.computeHidden()): boolean {
    const win = this.getWindow();
    if (!win || hidden) {
      return false;
    }
    if (typeof win.isFocused === "function") {
      return computeWindowFocused(hidden, win.isFocused());
    }
    return computeWindowFocused(hidden, this.cb.visibility.getState().focused);
  }

  computeVisibilityState(): { hidden: boolean; focused: boolean } {
    const hidden = this.computeHidden();
    return {
      hidden,
      focused: this.computeFocused(hidden),
    };
  }

  refreshVisibility(): void {
    const { hidden, focused } = this.computeVisibilityState();
    const next = this.cb.visibility.update(hidden, focused);
    if (next) {
      this.emitVisibility(next);
    }
  }

  syncVisibilityExplicit(hidden: boolean, focused?: boolean): void {
    this.clearReconcileTimers();
    const win = this.getWindow();
    const resolvedFocused = hidden
      ? false
      : focused !== undefined
        ? focused
        : win && typeof win.isFocused === "function"
          ? win.isFocused()
          : true;
    const next = this.cb.visibility.setExplicit(hidden, resolvedFocused);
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
      const { hidden, focused } = this.computeVisibilityState();
      const next = this.cb.visibility.applyReconciled(generation, hidden, focused);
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

    const backgroundColor = nativeTheme.shouldUseDarkColors ? "#151517" : "#ffffff";
    const icon = resolveWindowIconPath(this.cb.platform);
    const win = new BrowserWindow({
      title: "CodexHost",
      width: DEFAULT_MAIN_WIDTH,
      height: DEFAULT_MAIN_HEIGHT,
      minWidth: MIN_MAIN_WIDTH,
      minHeight: MIN_MAIN_HEIGHT,
      show: false,
      backgroundColor,
      ...(icon ? { icon } : {}),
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
    this.cb.onWindowCreated?.(win);
    const wc = win.webContents;
    this.lastRendererPid = safeGetOsProcessId(wc);
    wc.setUserAgent(this.cb.userAgent);
    wc.setZoomFactor(this.cb.getZoomFactor());

    const restoredMode = this.cb.windowState.restore(
      createGeometryAdapter(win),
      getDisplayWorkAreas(),
      {
        primaryScaleFactor: getPrimaryDisplayScaleFactor(),
        deferWindowMode: true,
      },
    );
    this.pendingWindowMode = restoredMode?.fullscreen
      ? "fullscreen"
      : restoredMode?.maximized
        ? "maximized"
        : null;

    this.disposePermissions?.();
    this.disposePermissions = registerManagedSessionPermissions(wc.session, wc.id, () => ({
      page: this.cb.getPage(),
      homeLogin: this.cb.getHomeLogin(),
      activeOrigin: this.cb.getActiveOrigin(),
      isMainWindow: true,
    }));

    this.disposeContextMenu?.();
    this.disposeContextMenu = attachNativeContextMenu(wc, {
      getLocale: () => this.cb.getLocale?.() ?? app.getLocale() ?? "en",
      allowSaveImage: true,
      canSaveImageUrl: (srcUrl) =>
        this.cb.getPage().kind === "web" &&
        isPermittedWebImageSaveUrl(this.cb.getActiveOrigin() ?? this.cb.getHomeLogin(), srcUrl),
      delegateLightboxImageActions: true,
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

    wc.on("will-redirect", (event, navUrl, _isInPlace, isMainFrame) => {
      const mainFrame = typeof isMainFrame === "boolean" ? isMainFrame : event.isMainFrame;
      if (!mainFrame) {
        return;
      }
      const redirectUrl = typeof navUrl === "string" && navUrl.length > 0 ? navUrl : event.url;
      const decision = allowNavigation(
        this.cb.getPage(),
        this.cb.getHomeLogin(),
        this.cb.getActiveOrigin(),
        this.cb.getPendingOrigin(),
        redirectUrl,
      );
      if (decision === "embedded" || decision === "web" || decision === "web_preview_resource") {
        return;
      }
      event.preventDefault();
      const pendingOrigin = this.cb.getPendingOrigin();
      if (pendingOrigin !== null) {
        const attemptId = this.activeSwitchNavigation?.attemptId ?? null;
        this.activeSwitchNavigation = null;
        this.cb.onPendingSwitchFailed(
          pendingOrigin,
          "Redirect to unauthorized origin blocked",
          attemptId,
        );
      }
    });

    wc.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
      this.lastRendererPid = safeGetOsProcessId(wc) ?? this.lastRendererPid;
      if (!isMainFrame || isInPlace) {
        return;
      }
      const recovery = mainPageRecoveryUrl(
        this.cb.getPage(),
        this.cb.getHomeLogin(),
        this.cb.getActiveOrigin(),
        url,
      );
      if (recovery && !win.isDestroyed()) {
        this.navigationGeneration += 1;
        void win.loadURL(recovery).catch((error) => {
          if (win.isDestroyed() || isAbortedLoadError(error)) {
            return;
          }
          logRecoveryNavigationError({
            windowType: "main",
            action: "page-recovery",
            error,
            url: recovery,
          });
        });
      }
    });

    wc.on("did-navigate", (_event, url) => {
      this.lastRendererPid = safeGetOsProcessId(wc) ?? this.lastRendererPid;
      this.navigationGeneration += 1;
      if (
        this.activeSwitchNavigation !== null &&
        isLiveWebDocument(url, this.activeSwitchNavigation.url)
      ) {
        this.activeSwitchNavigation = null;
      }
      this.cb.onNavigationCommitted(url);
      const recovery = mainPageRecoveryUrl(
        this.cb.getPage(),
        this.cb.getHomeLogin(),
        this.cb.getActiveOrigin(),
        url,
      );
      if (recovery && !win.isDestroyed()) {
        this.navigationGeneration += 1;
        void win.loadURL(recovery).catch((error) => {
          if (win.isDestroyed() || isAbortedLoadError(error)) {
            return;
          }
          logRecoveryNavigationError({
            windowType: "main",
            action: "page-recovery",
            error,
            url: recovery,
          });
        });
      }
    });

    wc.on("did-finish-load", () => {
      this.lastRendererPid = safeGetOsProcessId(wc) ?? this.lastRendererPid;
      if (!win.isDestroyed()) {
        wc.setZoomFactor(this.cb.getZoomFactor());
      }
    });

    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) {
        // Untracked -3 events cannot distinguish a superseded same-origin navigation from
        // the current attempt; abort attribution is handled exclusively by the per-attempt
        // `loadURL()` promise rejection in `navigate()`.
        return;
      }
      const failedUrl = validatedURL || null;
      const active = this.activeSwitchNavigation;
      const matchingAttemptId =
        active && (!failedUrl || isSameWebOrigin(failedUrl, active.url)) ? active.attemptId : null;
      if (matchingAttemptId !== null) {
        this.activeSwitchNavigation = null;
      }
      this.cb.onPendingSwitchFailed(
        failedUrl,
        errorDescription || "Navigation failed",
        matchingAttemptId,
      );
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
          this.navigationGeneration += 1;
          void win.loadURL(url).catch((error) => {
            if (win.isDestroyed() || isAbortedLoadError(error)) {
              return;
            }
            logRecoveryNavigationError({
              windowType: "main",
              action: "window-open-navigate",
              error,
              url,
            });
          });
        }
        return { action: "deny" };
      }
      return { action: "deny" };
    });

    wc.on("render-process-gone", (_event, details) => {
      const pid = safeGetOsProcessId(wc) ?? this.lastRendererPid;
      this.cb.onRenderProcessGone(normalizeRenderProcessGoneDetails(details, pid));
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

    const captureWindowState = () => {
      this.cb.windowState.capture(createGeometryAdapter(win));
    };
    win.on("move", captureWindowState);
    win.on("enter-full-screen", captureWindowState);
    win.on("leave-full-screen", captureWindowState);
    win.on("maximize", captureWindowState);
    win.on("unmaximize", captureWindowState);

    win.on("show", () => {
      this.refreshVisibility();
    });

    win.on("hide", () => {
      this.syncVisibilityExplicit(true, false);
    });

    win.on("minimize", () => {
      this.scheduleVisibilityRefresh();
      this.cb.onVisibilityStateChanged?.();
    });

    win.on("restore", () => {
      this.refreshVisibility();
      this.cb.onVisibilityStateChanged?.();
    });

    win.on("focus", () => {
      const hidden = this.computeHidden();
      this.syncVisibilityExplicit(hidden, !hidden);
      if (hidden) {
        this.scheduleVisibilityRefresh();
      }
    });

    win.on("blur", () => {
      const next = this.cb.visibility.update(this.computeHidden(), false);
      if (next) {
        this.emitVisibility(next);
      }
      this.scheduleVisibilityRefresh();
    });

    win.on("closed", () => {
      this.teardownOcclusion();
      this.disposePermissions?.();
      this.disposePermissions = null;
      this.disposeContextMenu?.();
      this.disposeContextMenu = null;
      this.pendingWindowMode = null;
      this.clearReconcileTimers();
      this.activeSwitchNavigation = null;
      this.lastRendererPid = null;
      this.navigationGeneration += 1;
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

    this.navigationGeneration += 1;
    void win.loadURL(initialUrl).catch((error) => {
      if (win.isDestroyed() || isAbortedLoadError(error)) {
        return;
      }
      logRecoveryNavigationError({
        windowType: "main",
        action: "initial-load",
        error,
        url: initialUrl,
      });
    });

    return win;
  }

  navigate(
    url: string,
    switchAttemptId: number | null = null,
    options?: { recoveryReason?: string },
  ): void {
    const win = this.getWindow();
    if (!win) {
      return;
    }
    const generation = ++this.navigationGeneration;
    if (switchAttemptId !== null) {
      this.activeSwitchNavigation = {
        attemptId: switchAttemptId,
        url,
      };
    } else {
      this.activeSwitchNavigation = null;
    }
    void win.loadURL(url).catch((error) => {
      if (win.isDestroyed() || this.win !== win) {
        return;
      }
      if (isAbortedLoadError(error)) {
        if (switchAttemptId !== null) {
          if (this.activeSwitchNavigation?.attemptId === switchAttemptId) {
            this.activeSwitchNavigation = null;
          }
          this.cb.onPendingSwitchAborted?.(switchAttemptId, url);
        }
        return;
      }
      logRecoveryNavigationError({
        windowType: "main",
        action: options?.recoveryReason ? "auto-recover" : "navigate",
        error,
        url,
      });
      const reason = error instanceof Error ? error.message : String(error);
      if (switchAttemptId !== null && this.activeSwitchNavigation?.attemptId === switchAttemptId) {
        this.activeSwitchNavigation = null;
      }
      this.cb.onPendingSwitchFailed(url, reason || "Navigation failed", switchAttemptId);
      if (
        switchAttemptId === null &&
        options?.recoveryReason &&
        generation === this.navigationGeneration
      ) {
        this.cb.onRecoveryNavigationFailed?.(url, options.recoveryReason);
      }
    });
  }

  applyPendingWindowMode(): void {
    const win = this.getWindow();
    const mode = this.pendingWindowMode;
    if (!win || !mode) {
      return;
    }
    this.pendingWindowMode = null;
    if (mode === "fullscreen") {
      win.setFullScreen(true);
    } else if (mode === "maximized") {
      win.maximize();
    }
  }

  reload(): boolean {
    const win = this.getWindow();
    if (!win) {
      return false;
    }
    try {
      this.navigationGeneration += 1;
      win.webContents.reload();
      return true;
    } catch {
      return false;
    }
  }

  destroy(): void {
    const win = this.getWindow();
    this.teardownOcclusion();
    this.disposePermissions?.();
    this.disposePermissions = null;
    this.disposeContextMenu?.();
    this.disposeContextMenu = null;
    this.pendingWindowMode = null;
    this.clearReconcileTimers();
    this.activeSwitchNavigation = null;
    this.lastRendererPid = null;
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
