import { BrowserWindow, app, shell } from "electron";

import { MACOS_TRAFFIC_LIGHT_POSITION, MAX_SESSION_WINDOWS } from "../../shared/contracts.js";
import { attachNativeContextMenu } from "./context-menu.js";
import {
  CRASH_RETRY_SENTINEL_URL,
  CrashCircuitBreaker,
  buildCrashRecoveryHtmlDataUrl,
  isAbortedLoadError,
  normalizeRenderProcessGoneDetails,
  safeGetOsProcessId,
} from "./recovery.js";
import {
  allowNavigation,
  applyHostRoute,
  classifyNewWindow,
  isLiveWebDocument,
  isSameWebOrigin,
  registerManagedSessionPermissions,
  validHostRoute,
} from "./security.js";
import {
  logRecoveryNavigationError,
  sanitizeDiagnosticToken,
  sanitizeDiagnosticUrl,
  type RenderProcessGoneDiagnosticInput,
} from "./startup-log.js";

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

export function isValidSessionRecoveryUrl(
  candidateUrl: string | null | undefined,
  homeLogin: string | null,
  originUrl: string,
): boolean {
  if (!candidateUrl) {
    return false;
  }
  return (
    allowNavigation({ kind: "web" }, homeLogin, originUrl, null, candidateUrl) === "web" &&
    isLiveWebDocument(candidateUrl, originUrl)
  );
}

function safeWebContentsUrl(wc: { getURL?: () => string; isDestroyed?: () => boolean }): string {
  try {
    if (typeof wc.isDestroyed === "function" && wc.isDestroyed()) {
      return "";
    }
    return typeof wc.getURL === "function" ? wc.getURL() || "" : "";
  } catch {
    return "";
  }
}

export interface ManagedSessionWindow {
  readonly label: string;
  readonly window: BrowserWindow;
  readonly originUrl: string;
}

interface InternalManagedSessionWindow extends ManagedSessionWindow {
  readonly targetUrl: string;
  readonly breaker: CrashCircuitBreaker;
  lastSafeUrl: string;
  lastKnownPid: number | null;
  lastCrashReason: string;
  closing: boolean;
  trippedErrorPageActive: boolean;
  navigationGeneration: number;
}

export class SessionWindowManager {
  private readonly byLabel = new Map<string, InternalManagedSessionWindow>();
  private readonly byWebContentsId = new Map<number, InternalManagedSessionWindow>();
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
      onRenderProcessGone?: (event: RenderProcessGoneDiagnosticInput) => void;
      now?: () => number;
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

  getRendererPids(): number[] {
    const pids = new Set<number>();
    for (const entry of this.byLabel.values()) {
      if (entry.closing || entry.window.isDestroyed()) {
        continue;
      }
      const pid = safeGetOsProcessId(entry.window.webContents);
      if (pid !== null) {
        entry.lastKnownPid = pid;
        pids.add(pid);
      }
    }
    return [...pids];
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

    const entry: InternalManagedSessionWindow = {
      label,
      window: win,
      originUrl: baseUrl,
      targetUrl,
      breaker: new CrashCircuitBreaker(),
      lastSafeUrl: targetUrl,
      lastKnownPid: safeGetOsProcessId(wc),
      lastCrashReason: "crashed",
      closing: false,
      trippedErrorPageActive: false,
      navigationGeneration: 0,
    };
    this.byLabel.set(label, entry);
    this.byWebContentsId.set(wc.id, entry);

    const resolveRecoveryUrl = (): string | null => {
      const homeLogin = this.options.getHomeLogin();
      if (isValidSessionRecoveryUrl(entry.lastSafeUrl, homeLogin, entry.originUrl)) {
        return entry.lastSafeUrl;
      }
      if (isValidSessionRecoveryUrl(entry.targetUrl, homeLogin, entry.originUrl)) {
        return entry.targetUrl;
      }
      return null;
    };

    const loadErrorPage = (reason: string, locale: string, allowRetry: boolean): void => {
      if (entry.closing || win.isDestroyed()) {
        return;
      }
      const generation = ++entry.navigationGeneration;
      entry.lastCrashReason = reason;
      entry.trippedErrorPageActive = true;
      const errorUrl = buildCrashRecoveryHtmlDataUrl({
        windowKind: "session",
        reason,
        locale,
        allowRetry,
      });
      void win.loadURL(errorUrl).catch((error) => {
        if (entry.closing || win.isDestroyed() || isAbortedLoadError(error)) {
          return;
        }
        if (generation !== entry.navigationGeneration) {
          return;
        }
        logRecoveryNavigationError({
          windowType: "session",
          action: "load-error-page",
          error,
          url: errorUrl,
        });
      });
    };

    const navigateRecoveryTarget = (
      recoveryUrl: string,
      action: "initial-load" | "auto-recover" | "retry",
      reason: string,
    ): void => {
      if (entry.closing || win.isDestroyed()) {
        return;
      }
      const generation = ++entry.navigationGeneration;
      const locale = this.options.getLocale?.() ?? app.getLocale() ?? "en";
      void win.loadURL(recoveryUrl).catch((error) => {
        if (entry.closing || win.isDestroyed() || isAbortedLoadError(error)) {
          return;
        }
        logRecoveryNavigationError({
          windowType: "session",
          action,
          error,
          url: recoveryUrl,
        });
        if (generation !== entry.navigationGeneration) {
          return;
        }
        loadErrorPage(reason, locale, resolveRecoveryUrl() !== null);
      });
    };

    const reportCrashDiagnostic = (
      reason: string,
      exitCode: number,
      pid: number | null,
      rawUrl: string,
      action: string,
    ): void => {
      const diagnostic: RenderProcessGoneDiagnosticInput = {
        windowKind: "session",
        windowLabel: label,
        reason,
        exitCode,
        pid,
        url: rawUrl,
        action,
      };
      if (this.options.onRenderProcessGone) {
        this.options.onRenderProcessGone(diagnostic);
      } else {
        console.error(
          `CodexHost: session window ${sanitizeDiagnosticToken(label)} render-process-gone (reason=${sanitizeDiagnosticToken(reason)}, exitCode=${exitCode}, pid=${pid ?? "unknown"}, action=${sanitizeDiagnosticToken(action)}, url=${sanitizeDiagnosticUrl(rawUrl)})`,
        );
      }
    };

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
      if (
        entry.trippedErrorPageActive &&
        navUrl === CRASH_RETRY_SENTINEL_URL &&
        safeWebContentsUrl(wc).startsWith("data:text/html")
      ) {
        event.preventDefault();
        if (entry.closing || win.isDestroyed()) {
          return;
        }
        const recoveryUrl = resolveRecoveryUrl();
        if (recoveryUrl) {
          entry.breaker.reset();
          entry.trippedErrorPageActive = false;
          navigateRecoveryTarget(recoveryUrl, "retry", entry.lastCrashReason);
        }
        return;
      }

      const decision = allowNavigation(
        { kind: "web" },
        this.options.getHomeLogin(),
        entry.originUrl,
        null,
        navUrl,
      );
      if (decision === "web" || decision === "web_preview_resource") {
        entry.navigationGeneration += 1;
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
          entry.navigationGeneration += 1;
          void win.loadURL(url).catch((error) => {
            if (entry.closing || win.isDestroyed() || isAbortedLoadError(error)) {
              return;
            }
            logRecoveryNavigationError({
              windowType: "session",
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

    wc.on("did-start-navigation", () => {
      entry.lastKnownPid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
    });

    wc.on("did-navigate", (_event, navUrl) => {
      entry.lastKnownPid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
      if (isValidSessionRecoveryUrl(navUrl, this.options.getHomeLogin(), entry.originUrl)) {
        entry.lastSafeUrl = navUrl;
        entry.trippedErrorPageActive = false;
        entry.navigationGeneration += 1;
      }
    });

    wc.on("did-finish-load", () => {
      entry.lastKnownPid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
      if (!win.isDestroyed()) {
        wc.setZoomFactor(this.options.getZoomFactor());
      }
    });

    wc.on("render-process-gone", (_event, details) => {
      const pid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
      const info = normalizeRenderProcessGoneDetails(details, pid);
      const currentUrl = safeWebContentsUrl(wc);
      const diagUrl = currentUrl || entry.lastSafeUrl;

      if (entry.closing || win.isDestroyed() || this.byLabel.get(label) !== entry) {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, diagUrl, "ignored-closed");
        return;
      }
      if (info.reason === "clean-exit") {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, diagUrl, "ignored-clean-exit");
        return;
      }

      const locale = this.options.getLocale?.() ?? app.getLocale() ?? "en";
      entry.lastCrashReason = info.reason;
      const decision = entry.breaker.recordCrash((this.options.now ?? Date.now)(), {
        reason: info.reason,
        locale,
      });

      if (decision.type === "ignore") {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, diagUrl, "ignored-tripped");
        return;
      }

      const recoveryUrl = resolveRecoveryUrl();
      if (decision.type === "trip") {
        reportCrashDiagnostic(
          info.reason,
          info.exitCode,
          info.pid,
          diagUrl,
          "trip-circuit-breaker",
        );
        loadErrorPage(info.reason, locale, recoveryUrl !== null);
        return;
      }

      const homeLogin = this.options.getHomeLogin();
      if (currentUrl && isValidSessionRecoveryUrl(currentUrl, homeLogin, entry.originUrl)) {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, diagUrl, "reload");
        try {
          entry.navigationGeneration += 1;
          wc.reload();
          return;
        } catch {
          // Fall through to explicit loadURL below if reload throws.
        }
      }

      if (recoveryUrl) {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, diagUrl, "navigate-recovery");
        navigateRecoveryTarget(recoveryUrl, "auto-recover", info.reason);
        return;
      }

      reportCrashDiagnostic(info.reason, info.exitCode, info.pid, diagUrl, "blocked-invalid-url");
      loadErrorPage(info.reason, locale, false);
    });

    win.on("blur", () => {
      this.options.onShortcutRelease(label);
    });

    win.on("close", () => {
      entry.closing = true;
    });

    win.on("closed", () => {
      entry.closing = true;
      disposePermissions();
      disposeContextMenu();
      this.byLabel.delete(label);
      this.byWebContentsId.delete(wc.id);
      this.options.onShortcutRelease(label);
      this.options.onWindowClosed?.(label);
    });

    this.options.onWindowOpened?.(label);
    navigateRecoveryTarget(targetUrl, "initial-load", "load-failed");
    return label;
  }

  closeAll(): void {
    for (const entry of [...this.byLabel.values()]) {
      entry.closing = true;
      if (!entry.window.isDestroyed()) {
        entry.window.destroy();
      }
    }
    this.byLabel.clear();
    this.byWebContentsId.clear();
  }
}
