import fs from "node:fs";
import path from "node:path";

import { BrowserWindow, app, screen, shell } from "electron";

import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  MAX_SESSION_WINDOWS,
  SHELL_SESSION_WINDOWS_STATE_FILE,
} from "../../shared/contracts.js";
import { attachNativeContextMenu, isPermittedWebImageSaveUrl } from "./context-menu.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";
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
import { getValidBounds, type RectBounds } from "./window-state.js";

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

export const SESSION_WINDOW_STATE_VERSION = 1;

export type PersistedWindowKind = "session" | "room";

export type PersistedSessionWindowEntry =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly route: string;
      readonly title: string | null;
      readonly bounds: RectBounds;
    }
  | {
      readonly kind: "room";
      readonly roomId: string;
      readonly route: string;
      readonly title: string | null;
      readonly bounds: RectBounds;
    };

export interface PersistedSessionWindowsState {
  readonly version: typeof SESSION_WINDOW_STATE_VERSION;
  readonly windows: readonly PersistedSessionWindowEntry[];
}

export interface OpenSessionWindowOptions {
  readonly bounds?: RectBounds | null;
}

function rectsOverlap(a: RectBounds, b: RectBounds): boolean {
  return a.x < b.x + b.width && a.y < b.y + b.height && a.x + a.width > b.x && a.y + a.height > b.y;
}

/**
 * Validates saved bounds and clamps them inside an available display work area so
 * disconnecting an external monitor never restores a session window off-screen.
 */
export function clampSessionWindowBounds(
  candidate: RectBounds | null | undefined,
  workAreas: readonly RectBounds[],
): RectBounds | null {
  if (!candidate) return null;
  const valid = getValidBounds({
    x: candidate.x,
    y: candidate.y,
    width: candidate.width,
    height: candidate.height,
    maximized: false,
    fullscreen: false,
  });
  if (!valid) return null;
  if (workAreas.length === 0) return valid;

  const targetArea = workAreas.find((area) => rectsOverlap(valid, area)) ?? workAreas[0]!;
  const maxWidth = Math.max(MIN_SESSION_WIDTH, Math.round(targetArea.width));
  const maxHeight = Math.max(MIN_SESSION_HEIGHT, Math.round(targetArea.height));
  const width = Math.min(Math.max(MIN_SESSION_WIDTH, valid.width), maxWidth);
  const height = Math.min(Math.max(MIN_SESSION_HEIGHT, valid.height), maxHeight);
  const maxX = Math.max(targetArea.x, targetArea.x + targetArea.width - width);
  const maxY = Math.max(targetArea.y, targetArea.y + targetArea.height - height);
  const x = Math.min(Math.max(valid.x, targetArea.x), maxX);
  const y = Math.min(Math.max(valid.y, targetArea.y), maxY);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** Extracts a home-origin session or group room window's typed identity and safe route for persistence. */
export function extractSessionWindowPersistenceMeta(
  rawUrl: string | null | undefined,
  homeLogin: string | null,
): {
  readonly kind: PersistedWindowKind;
  readonly id: string;
  readonly key: string;
  readonly route: string;
} | null {
  if (!rawUrl || !homeLogin || !isSameWebOrigin(rawUrl, homeLogin)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const sessionId = parsed.searchParams.get("session")?.trim();
  const roomId = parsed.searchParams.get("room")?.trim();
  const kind: PersistedWindowKind | null = sessionId ? "session" : roomId ? "room" : null;
  const id = sessionId || roomId || "";
  if (!kind || !id) {
    return null;
  }
  const cleanParams = new URLSearchParams(parsed.searchParams);
  for (const key of [...cleanParams.keys()]) {
    if (key.toLowerCase() === "token") {
      cleanParams.delete(key);
    }
  }
  const search = cleanParams.toString();
  const route = `/${search ? `?${search}` : ""}${parsed.hash}`;
  if (!validHostRoute(route)) {
    return null;
  }
  return { kind, id, key: `${kind}:${id}`, route };
}

function sessionWindowsStatePath(dataDir: string): string {
  return path.join(dataDir, SHELL_SESSION_WINDOWS_STATE_FILE);
}

export function readPersistedSessionWindowsState(dataDir: string): PersistedSessionWindowEntry[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(sessionWindowsStatePath(dataDir), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return [];
    }
    const record = raw as { version?: unknown; windows?: unknown };
    if (record.version !== SESSION_WINDOW_STATE_VERSION || !Array.isArray(record.windows)) {
      return [];
    }
    const entries: PersistedSessionWindowEntry[] = [];
    const seen = new Set<string>();
    for (const item of record.windows) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const rawSessionId = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
      const rawRoomId = typeof entry.roomId === "string" ? entry.roomId.trim() : "";
      const kind: PersistedWindowKind | null =
        entry.kind === "room"
          ? rawRoomId
            ? "room"
            : null
          : entry.kind === "session"
            ? rawSessionId
              ? "session"
              : null
            : rawSessionId
              ? "session"
              : rawRoomId
                ? "room"
                : null;
      const id = kind === "room" ? rawRoomId : kind === "session" ? rawSessionId : "";
      if (!kind || !id) continue;
      const dedupeKey = `${kind}:${id}`;
      if (seen.has(dedupeKey)) continue;
      const defaultRoute =
        kind === "room"
          ? `/?room=${encodeURIComponent(id)}`
          : `/?session=${encodeURIComponent(id)}`;
      const route =
        typeof entry.route === "string" && validHostRoute(entry.route) ? entry.route : defaultRoute;
      if (!validHostRoute(route)) continue;
      const rawBounds = entry.bounds;
      if (!rawBounds || typeof rawBounds !== "object" || Array.isArray(rawBounds)) continue;
      const b = rawBounds as Record<string, unknown>;
      const validBounds = getValidBounds({
        ...(typeof b.x === "number" ? { x: b.x } : {}),
        ...(typeof b.y === "number" ? { y: b.y } : {}),
        ...(typeof b.width === "number" ? { width: b.width } : {}),
        ...(typeof b.height === "number" ? { height: b.height } : {}),
        maximized: false,
        fullscreen: false,
      });
      if (!validBounds) continue;
      const title =
        typeof entry.title === "string" && entry.title.trim().length > 0
          ? entry.title.trim()
          : null;
      seen.add(dedupeKey);
      entries.push(
        kind === "room"
          ? { kind: "room", roomId: id, route, title, bounds: validBounds }
          : { kind: "session", sessionId: id, route, title, bounds: validBounds },
      );
      if (entries.length >= MAX_SESSION_WINDOWS) break;
    }
    return entries;
  } catch {
    return [];
  }
}

export function writePersistedSessionWindowsState(
  dataDir: string,
  windows: readonly PersistedSessionWindowEntry[],
): void {
  const payload: PersistedSessionWindowsState = {
    version: SESSION_WINDOW_STATE_VERSION,
    windows: windows.slice(0, MAX_SESSION_WINDOWS),
  };
  writeJsonAtomicSync(sessionWindowsStatePath(dataDir), payload, 0o600);
}

export interface ManagedSessionWindow {
  readonly label: string;
  readonly window: BrowserWindow;
  readonly originUrl: string;
}

interface InternalManagedSessionWindow extends ManagedSessionWindow {
  readonly targetUrl: string;
  readonly breaker: CrashCircuitBreaker;
  rawTitle: string | null;
  lastBounds: RectBounds | null;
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
  private restoredOnce = false;
  private persistedOnExit = false;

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

  open(
    baseUrl: string,
    route: string,
    title?: string | null,
    options?: OpenSessionWindowOptions,
  ): string {
    if (this.byLabel.size >= MAX_SESSION_WINDOWS) {
      throw new Error(
        `Cannot open more than ${MAX_SESSION_WINDOWS} separate session windows at once`,
      );
    }

    const targetUrl = buildSessionWindowUrl(baseUrl, route);
    const label = `${SESSION_WINDOW_PREFIX}${this.nextId++}`;
    const rawTitle = typeof title === "string" && title.trim().length > 0 ? title.trim() : null;
    const windowTitle = sanitizeSessionWindowTitle(rawTitle);
    const initialBounds = options?.bounds
      ? getValidBounds({
          x: options.bounds.x,
          y: options.bounds.y,
          width: options.bounds.width,
          height: options.bounds.height,
          maximized: false,
          fullscreen: false,
        })
      : null;

    const win = new BrowserWindow({
      title: windowTitle,
      width: initialBounds?.width ?? DEFAULT_SESSION_WIDTH,
      height: initialBounds?.height ?? DEFAULT_SESSION_HEIGHT,
      ...(initialBounds ? { x: initialBounds.x, y: initialBounds.y } : { center: true }),
      minWidth: MIN_SESSION_WIDTH,
      minHeight: MIN_SESSION_HEIGHT,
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

    const readBoundsSafe = (): RectBounds | null => {
      try {
        if (win.isDestroyed()) return null;
        if (typeof win.isMinimized === "function" && win.isMinimized()) return null;
        const b = win.getBounds();
        return getValidBounds({
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
          maximized: false,
          fullscreen: false,
        });
      } catch {
        return null;
      }
    };

    const entry: InternalManagedSessionWindow = {
      label,
      window: win,
      originUrl: baseUrl,
      targetUrl,
      breaker: new CrashCircuitBreaker(),
      rawTitle,
      lastBounds: initialBounds ?? readBoundsSafe(),
      lastSafeUrl: targetUrl,
      lastKnownPid: safeGetOsProcessId(wc),
      lastCrashReason: "crashed",
      closing: false,
      trippedErrorPageActive: false,
      navigationGeneration: 0,
    };
    this.byLabel.set(label, entry);
    this.byWebContentsId.set(wc.id, entry);

    const captureBounds = (): void => {
      const next = readBoundsSafe();
      if (next) entry.lastBounds = next;
    };
    win.on("move", captureBounds);
    win.on("resize", captureBounds);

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
      allowSaveImage: true,
      canSaveImageUrl: (srcUrl) => isPermittedWebImageSaveUrl(entry.originUrl, srcUrl),
      delegateLightboxImageActions: true,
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
        navigateRecoveryTarget(currentUrl, "auto-recover", info.reason);
        return;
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

  capturePersistedEntries(homeLogin: string | null): PersistedSessionWindowEntry[] {
    if (!homeLogin) return [];
    const entries: PersistedSessionWindowEntry[] = [];
    const seen = new Set<string>();
    for (const entry of this.byLabel.values()) {
      if (entry.closing || entry.window.isDestroyed()) continue;
      const liveUrl = safeWebContentsUrl(entry.window.webContents);
      const meta =
        extractSessionWindowPersistenceMeta(liveUrl, homeLogin) ??
        extractSessionWindowPersistenceMeta(entry.lastSafeUrl, homeLogin) ??
        extractSessionWindowPersistenceMeta(entry.targetUrl, homeLogin);
      if (!meta || seen.has(meta.key)) continue;
      let bounds = entry.lastBounds;
      try {
        if (typeof entry.window.isMinimized !== "function" || !entry.window.isMinimized()) {
          const liveBounds = entry.window.getBounds();
          const validLive = getValidBounds({
            x: liveBounds.x,
            y: liveBounds.y,
            width: liveBounds.width,
            height: liveBounds.height,
            maximized: false,
            fullscreen: false,
          });
          if (validLive) bounds = validLive;
        }
      } catch {
        // Keep last captured bounds.
      }
      if (!bounds) continue;
      seen.add(meta.key);
      entries.push(
        meta.kind === "room"
          ? {
              kind: "room",
              roomId: meta.id,
              route: meta.route,
              title: entry.rawTitle,
              bounds,
            }
          : {
              kind: "session",
              sessionId: meta.id,
              route: meta.route,
              title: entry.rawTitle,
              bounds,
            },
      );
    }
    return entries;
  }

  saveState(dataDir: string, homeLogin: string | null): PersistedSessionWindowEntry[] {
    if (!homeLogin) return [];
    const entries = this.capturePersistedEntries(homeLogin);
    try {
      writePersistedSessionWindowsState(dataDir, entries);
    } catch (error) {
      console.error("CodexHost: could not save session windows state:", error);
    }
    return entries;
  }

  saveStateOnceBeforeExit(dataDir: string, homeLogin: string | null): void {
    if (this.persistedOnExit) return;
    // Skip overwriting the persisted snapshot when initial restore never ran (e.g. quitting before web login connects).
    if (!this.restoredOnce || !homeLogin) return;
    this.persistedOnExit = true;
    this.saveState(dataDir, homeLogin);
  }

  restoreFromState(
    dataDir: string,
    homeLogin: string,
    workAreas?: readonly RectBounds[],
  ): string[] {
    this.restoredOnce = true;
    const saved = readPersistedSessionWindowsState(dataDir);
    if (saved.length === 0) return [];
    let resolvedAreas: readonly RectBounds[] = workAreas ?? [];
    if (!workAreas) {
      try {
        const primary = screen.getPrimaryDisplay();
        const displays = screen.getAllDisplays();
        const seen = new Set<number>();
        const areas: RectBounds[] = [];
        for (const display of [primary, ...displays]) {
          if (display && !seen.has(display.id)) {
            seen.add(display.id);
            areas.push(display.workArea);
          }
        }
        resolvedAreas = areas;
      } catch {
        resolvedAreas = [];
      }
    }
    // Consume persisted entries before opening so a startup crash cannot multiply windows.
    try {
      writePersistedSessionWindowsState(dataDir, []);
    } catch {
      // Non-fatal; continue restoring.
    }
    const openedLabels: string[] = [];
    for (const item of saved) {
      if (this.byLabel.size >= MAX_SESSION_WINDOWS) break;
      const clampedBounds = clampSessionWindowBounds(item.bounds, resolvedAreas);
      try {
        const label = this.open(homeLogin, item.route, item.title, { bounds: clampedBounds });
        openedLabels.push(label);
      } catch {
        // Skip invalid or failed entries without blocking other windows.
      }
    }
    return openedLabels;
  }

  restoreOnce(dataDir: string, homeLogin: string): void {
    if (this.restoredOnce) return;
    this.restoredOnce = true;
    this.restoreFromState(dataDir, homeLogin);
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
