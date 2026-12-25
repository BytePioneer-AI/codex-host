import fs from "node:fs";
import path from "node:path";
import type {
  ExtensionHitRegion,
  ExtensionWindowManager,
  ExtensionWindowOpenPayload,
} from "../shared/contracts.js";
import {
  CRASH_CLOSE_SENTINEL_URL,
  CRASH_RETRY_SENTINEL_URL,
  CrashCircuitBreaker,
  buildCrashRecoveryHtmlDataUrl,
  isAbortedLoadError,
  normalizeRenderProcessGoneDetails,
  safeGetOsProcessId,
} from "./core/recovery.js";
import { resolveExtensionWindowPreloadPath } from "./core/shell-paths.js";
import {
  logRecoveryNavigationError,
  recordRenderProcessGoneDiagnostic,
  sanitizeDiagnosticToken,
  sanitizeDiagnosticUrl,
  type RenderProcessGoneDiagnosticInput,
} from "./core/startup-log.js";

export const EXTENSION_WINDOW_IPC = Object.freeze({
  hitRegions: "extension_window_hit_regions",
  setIgnoreMouse: "extension_window_set_ignore_mouse",
  dragStart: "extension_window_drag_start",
  dragMove: "extension_window_drag_move",
  dragEnd: "extension_window_drag_end",
});

export const EXTENSION_POSITION_VERSION = 2;

export interface WindowPosition {
  x: number;
  y: number;
}

export interface SavedWindowPosition extends WindowPosition {
  version?: number;
}

export interface DisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
}

export type ClickThroughMode = "forward" | "poll" | "none";

export interface ValidatedExtensionWindowOpenPayload {
  windowId: string;
  url: URL;
  width: number;
  height: number;
  positionPath: string;
}

export interface ManagedSessionLike {
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void,
      details?: unknown,
    ) => void,
  ): void;
  setPermissionCheckHandler(
    handler: (
      webContents: unknown,
      permission: string,
      requestingOrigin: string,
      details?: unknown,
    ) => boolean,
  ): void;
}

export interface ManagedWebContentsLike {
  readonly id: number;
  readonly session?: ManagedSessionLike;
  getOSProcessId?(): number;
  getURL?(): string;
  isDestroyed?(): boolean;
  on(
    event: "will-navigate" | "will-redirect",
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): void;
  on(
    event: "render-process-gone",
    listener: (event: unknown, details: { reason?: string; exitCode?: number }) => void,
  ): void;
  on(event: "did-finish-load" | "did-navigate", listener: (...args: unknown[]) => void): void;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
}

export interface ManagedBrowserWindowLike {
  readonly webContents: ManagedWebContentsLike;
  loadURL(url: string): Promise<void>;
  show(): void;
  showInactive?(): void;
  destroy(): void;
  isDestroyed(): boolean;
  getPosition(): [number, number];
  setPosition(x: number, y: number): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  on(event: "moved" | "close" | "closed", listener: () => void): void;
}

export interface ManagedBrowserWindowOptions {
  width: number;
  height: number;
  x?: number;
  y?: number;
  title: string;
  frame: boolean;
  transparent: boolean;
  hasShadow: boolean;
  alwaysOnTop: boolean;
  skipTaskbar: boolean;
  resizable: boolean;
  maximizable: boolean;
  minimizable: boolean;
  closable: boolean;
  focusable: boolean;
  show: boolean;
  webPreferences: {
    preload: string;
    partition: string;
    contextIsolation: boolean;
    sandbox: boolean;
    nodeIntegration: boolean;
    webSecurity: boolean;
    additionalArguments: string[];
  };
}

export interface ManagedScreenDisplayLike {
  bounds: DisplayBounds;
  scaleFactor?: number;
}

export interface ManagedScreenLike {
  getAllDisplays(): ManagedScreenDisplayLike[];
  getPrimaryDisplay(): ManagedScreenDisplayLike;
  getCursorScreenPoint(): WindowPosition;
}

export interface ManagedIpcEventLike {
  sender: { readonly id: number };
}

export interface ManagedIpcMainLike {
  handle(
    channel: string,
    listener: (event: ManagedIpcEventLike, ...args: unknown[]) => unknown,
  ): void;
  on(channel: string, listener: (event: ManagedIpcEventLike, ...args: unknown[]) => void): void;
}

export interface ExtensionWindowElectronDeps {
  BrowserWindow: new (options: ManagedBrowserWindowOptions) => ManagedBrowserWindowLike;
  screen: ManagedScreenLike;
  ipcMain: ManagedIpcMainLike;
}

export interface ExtensionWindowTimers {
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(id: ReturnType<typeof setInterval>): void;
}

export interface CreateExtensionWindowManagerOptions {
  /** Path to compiled `extension-window-preload.cjs`. */
  preloadPath?: string;
  /** Platform override for testing. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Environment override for testing. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Optional data directory for sanitized crash diagnostics. */
  dataDir?: string;
  /** Optional locale resolver for localized crash error card copy. */
  getLocale?: () => string;
  /** Optional diagnostic callback invoked on `render-process-gone`. */
  onRenderProcessGone?: (event: RenderProcessGoneDiagnosticInput) => void;
  /** Optional policy hook re-validating an extension window URL before crash recovery. */
  isRecoveryUrlAllowed?: (url: URL, windowId: string) => boolean;
  /** Optional clock override for deterministic circuit-breaker tests. */
  now?: () => number;
  /** Injectable Electron dependencies (`BrowserWindow`, `screen`, `ipcMain`). */
  electron?: ExtensionWindowElectronDeps;
  /** Injectable interval timers for X11 polling tests. */
  timers?: ExtensionWindowTimers;
}

const MIN_WINDOW_SIZE = 96;
const MAX_WINDOW_SIZE = 640;
const MAX_HIT_REGIONS = 16;
const X11_POLL_INTERVAL_MS = 40;
const WINDOW_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const ALLOWED_HIT_REGION_KEYS = new Set(["x", "y", "width", "height"]);

export function isWaylandEnvironment(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    platform === "linux" &&
    (Boolean(env.WAYLAND_DISPLAY?.trim()) ||
      env.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland")
  );
}

export function resolveClickThroughMode(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ClickThroughMode {
  if (isWaylandEnvironment(platform, env)) return "none";
  if (platform === "linux") return "poll";
  return "forward";
}

export function validateExtensionWindowOpenPayload(
  payload: unknown,
): ValidatedExtensionWindowOpenPayload {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid extension window options");
  }
  const raw = payload as Record<string, unknown>;
  const windowId = raw.windowId;
  if (typeof windowId !== "string" || !WINDOW_ID_PATTERN.test(windowId)) {
    throw new Error("Invalid extension window id");
  }
  if (typeof raw.url !== "string") {
    throw new Error("Extension windows require a loopback HTTP URL");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw.url);
  } catch {
    throw new Error("Extension windows require a loopback HTTP URL");
  }
  if (
    parsedUrl.protocol !== "http:" ||
    parsedUrl.hostname !== "127.0.0.1" ||
    !parsedUrl.port ||
    parsedUrl.username ||
    parsedUrl.password
  ) {
    throw new Error("Extension windows require a loopback HTTP URL");
  }
  const width = raw.width;
  const height = raw.height;
  if (
    typeof width !== "number" ||
    !Number.isInteger(width) ||
    width < MIN_WINDOW_SIZE ||
    width > MAX_WINDOW_SIZE ||
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < MIN_WINDOW_SIZE ||
    height > MAX_WINDOW_SIZE
  ) {
    throw new Error("Invalid window size");
  }
  const positionPath = raw.positionPath;
  if (
    typeof positionPath !== "string" ||
    !positionPath ||
    !path.isAbsolute(positionPath) ||
    path.dirname(positionPath) === positionPath
  ) {
    throw new Error("Invalid extension window position path");
  }
  return {
    windowId,
    url: parsedUrl,
    width,
    height,
    positionPath,
  };
}

export function validateHitRegions(regions: unknown): ExtensionHitRegion[] {
  if (!Array.isArray(regions) || regions.length > MAX_HIT_REGIONS) {
    throw new Error("Invalid hit regions");
  }
  const validated: ExtensionHitRegion[] = [];
  for (const item of regions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid hit regions");
    }
    const keys = Object.keys(item);
    if (keys.some((key) => !ALLOWED_HIT_REGION_KEYS.has(key))) {
      throw new Error("Invalid hit regions");
    }
    const raw = item as Record<string, unknown>;
    const x = raw.x;
    const y = raw.y;
    const width = raw.width;
    const height = raw.height;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof width !== "number" ||
      typeof height !== "number" ||
      ![x, y, width, height].every(
        (value) => Number.isFinite(value) && value >= 0 && value <= MAX_WINDOW_SIZE,
      )
    ) {
      throw new Error("Invalid hit regions");
    }
    validated.push({ x, y, width, height });
  }
  return validated;
}

export function isPointInHitRegions(
  x: number,
  y: number,
  regions: readonly ExtensionHitRegion[],
): boolean {
  return regions.some(
    (region) =>
      x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height,
  );
}

export function isAllowedExtensionNavigation(allowedUrl: URL, candidate: string): boolean {
  try {
    const target = new URL(candidate);
    return (
      target.origin === allowedUrl.origin &&
      target.pathname === allowedUrl.pathname &&
      target.search === allowedUrl.search
    );
  } catch {
    return false;
  }
}

/**
 * Re-validates an extension floating window's target URL before reloading after a renderer crash.
 * Enforces loopback HTTP `127.0.0.1:<port>` with no credentials and exact origin/path/search match.
 */
export function isValidExtensionRecoveryUrl(allowedUrl: URL, candidate: string): boolean {
  try {
    const target = new URL(candidate);
    if (
      target.protocol !== "http:" ||
      target.hostname !== "127.0.0.1" ||
      !target.port ||
      target.username !== "" ||
      target.password !== ""
    ) {
      return false;
    }
    return isAllowedExtensionNavigation(allowedUrl, candidate);
  } catch {
    return false;
  }
}

export function isOnScreen(
  position: WindowPosition,
  size: { width: number; height: number },
  screens: readonly DisplayBounds[],
): boolean {
  return screens.some((screen) => {
    const right = screen.x + screen.width;
    const bottom = screen.y + screen.height;
    return (
      position.x >= screen.x &&
      position.y >= screen.y &&
      position.x + size.width <= right &&
      position.y + size.height <= bottom
    );
  });
}

function convertLegacyHiDpiPosition(
  saved: WindowPosition,
  size: { width: number; height: number },
  screens: readonly DisplayBounds[],
): WindowPosition | null {
  for (const screen of screens) {
    const scale =
      typeof screen.scaleFactor === "number" &&
      Number.isFinite(screen.scaleFactor) &&
      screen.scaleFactor > 1
        ? screen.scaleFactor
        : 1;
    if (scale <= 1) continue;
    const logical: WindowPosition = {
      x: Math.round(saved.x / scale),
      y: Math.round(saved.y / scale),
    };
    if (isOnScreen(logical, size, [screen])) {
      return logical;
    }
  }
  return null;
}

export function resolveInitialPosition(
  saved: SavedWindowPosition | null | undefined,
  size: { width: number; height: number },
  screens: readonly DisplayBounds[],
  primary?: DisplayBounds | null,
): WindowPosition | null {
  if (saved) {
    if (saved.version === undefined) {
      const migrated = convertLegacyHiDpiPosition(saved, size, screens);
      if (migrated) return migrated;
    }
    if (isOnScreen(saved, size, screens)) {
      return { x: Math.round(saved.x), y: Math.round(saved.y) };
    }
  }
  const monitor = primary ?? screens[0];
  if (!monitor) return null;
  const rightMargin = 24;
  const bottomMargin = 64;
  return {
    x: Math.round(monitor.x + Math.max(0, monitor.width - (size.width + rightMargin))),
    y: Math.round(monitor.y + Math.max(0, monitor.height - (size.height + bottomMargin))),
  };
}

function readSavedPosition(positionPath: string): SavedWindowPosition | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(positionPath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const record = raw as Record<string, unknown>;
    if (
      typeof record.x !== "number" ||
      !Number.isFinite(record.x) ||
      typeof record.y !== "number" ||
      !Number.isFinite(record.y)
    ) {
      return null;
    }
    const version =
      typeof record.version === "number" && Number.isInteger(record.version)
        ? record.version
        : undefined;
    return {
      ...(version !== undefined ? { version } : {}),
      x: Math.round(record.x),
      y: Math.round(record.y),
    };
  } catch {
    return null;
  }
}

function writePositionAtomic(positionPath: string, position: WindowPosition): void {
  try {
    fs.mkdirSync(path.dirname(positionPath), { recursive: true });
    const temporaryPath = `${positionPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      temporaryPath,
      JSON.stringify({
        version: EXTENSION_POSITION_VERSION,
        x: Math.round(position.x),
        y: Math.round(position.y),
      }),
      "utf8",
    );
    fs.renameSync(temporaryPath, positionPath);
  } catch {
    // Best-effort persistence: disk errors must not crash the desktop shell.
  }
}

function resolveDefaultPreloadPath(): string {
  const baseDir = typeof __dirname === "string" ? __dirname : process.cwd();
  return resolveExtensionWindowPreloadPath(baseDir);
}

const configuredExtensionSessions = new WeakSet<ManagedSessionLike>();

/** Denies all browser permissions for isolated extension floating windows by default. */
export function configureExtensionWindowSession(session: ManagedSessionLike | undefined): void {
  if (!session || configuredExtensionSessions.has(session)) return;
  configuredExtensionSessions.add(session);
  session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.setPermissionCheckHandler(() => false);
}

function loadLiveElectronDeps(): ExtensionWindowElectronDeps {
  if (typeof require !== "function") {
    throw new Error("Electron main APIs are unavailable for extension windows");
  }
  const electron = require("electron") as Partial<ExtensionWindowElectronDeps>;
  if (!electron.BrowserWindow || !electron.screen || !electron.ipcMain) {
    throw new Error("Electron main APIs are unavailable for extension windows");
  }
  return {
    BrowserWindow: electron.BrowserWindow,
    screen: electron.screen,
    ipcMain: electron.ipcMain,
  };
}

interface DragState {
  originX: number;
  originY: number;
  startCursorX: number;
  startCursorY: number;
}

interface ManagedWindowEntry {
  windowId: string;
  senderId: number;
  window: ManagedBrowserWindowLike;
  allowedUrl: URL;
  positionPath: string;
  lastPosition: WindowPosition | null;
  lastKnownPid: number | null;
  lastCrashReason: string;
  breaker: CrashCircuitBreaker;
  shown: boolean;
  closing: boolean;
  cleanedUp: boolean;
  trippedErrorPageActive: boolean;
  navigationGeneration: number;
  hitRegions: ExtensionHitRegion[] | null;
  ignored: boolean;
  dragState: DragState | null;
  pollTimer: ReturnType<typeof setInterval> | null;
}

export function createExtensionWindowManager(
  options: CreateExtensionWindowManagerOptions = {},
): ExtensionWindowManager {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const preloadPath = options.preloadPath ?? resolveDefaultPreloadPath();
  const timers: ExtensionWindowTimers = options.timers ?? {
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };
  const clickThroughMode = resolveClickThroughMode(platform, env);
  const clickThroughSupported = clickThroughMode !== "none";

  let deps: ExtensionWindowElectronDeps | null = options.electron ?? null;
  let ipcRegistered = false;

  const windowsById = new Map<string, ManagedWindowEntry>();
  const windowsBySenderId = new Map<number, ManagedWindowEntry>();

  const getDeps = (): ExtensionWindowElectronDeps => {
    if (!deps) deps = loadLiveElectronDeps();
    return deps;
  };

  const findEntryBySender = (sender: { readonly id: number }): ManagedWindowEntry | null => {
    const entry = windowsBySenderId.get(sender.id);
    if (!entry) return null;
    if (entry.window.isDestroyed()) return null;
    if (entry.window.webContents.id !== sender.id) return null;
    return entry;
  };

  const applyIgnoreMouse = (entry: ManagedWindowEntry, ignore: boolean): void => {
    if (clickThroughMode === "none" || entry.window.isDestroyed()) return;
    if (entry.ignored === ignore) return;
    if (clickThroughMode === "forward") {
      entry.window.setIgnoreMouseEvents(ignore, ignore ? { forward: true } : undefined);
    } else {
      entry.window.setIgnoreMouseEvents(ignore);
    }
    entry.ignored = ignore;
  };

  const syncClickThroughFromCursor = (entry: ManagedWindowEntry): void => {
    if (
      clickThroughMode === "none" ||
      entry.dragState !== null ||
      entry.hitRegions === null ||
      entry.window.isDestroyed()
    ) {
      return;
    }
    const { screen } = getDeps();
    const cursor = screen.getCursorScreenPoint();
    const [originX, originY] = entry.window.getPosition();
    const inside = isPointInHitRegions(cursor.x - originX, cursor.y - originY, entry.hitRegions);
    applyIgnoreMouse(entry, !inside);
  };

  const stopPolling = (entry: ManagedWindowEntry): void => {
    if (entry.pollTimer !== null) {
      timers.clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
  };

  const ensureX11Polling = (entry: ManagedWindowEntry): void => {
    if (clickThroughMode !== "poll" || entry.pollTimer !== null) return;
    entry.pollTimer = timers.setInterval(() => {
      if (entry.window.isDestroyed()) {
        stopPolling(entry);
        return;
      }
      syncClickThroughFromCursor(entry);
    }, X11_POLL_INTERVAL_MS);
  };

  const cleanupEntry = (entry: ManagedWindowEntry, destroyWindow: boolean): void => {
    if (entry.cleanedUp) return;
    entry.closing = true;
    entry.cleanedUp = true;
    stopPolling(entry);
    const tracked = windowsById.get(entry.windowId);
    if (tracked === entry) {
      windowsById.delete(entry.windowId);
    }
    if (windowsBySenderId.get(entry.senderId) === entry) {
      windowsBySenderId.delete(entry.senderId);
    }
    if (!entry.window.isDestroyed()) {
      try {
        const [x, y] = entry.window.getPosition();
        entry.lastPosition = { x, y };
      } catch {
        // Keep previously recorded position if window is already tearing down.
      }
    }
    if (entry.lastPosition) {
      writePositionAtomic(entry.positionPath, entry.lastPosition);
    }
    if (destroyWindow && !entry.window.isDestroyed()) {
      entry.window.destroy();
    }
  };

  const ensureIpcRegistered = (): void => {
    if (ipcRegistered) return;
    ipcRegistered = true;
    const { ipcMain, screen } = getDeps();

    ipcMain.handle(EXTENSION_WINDOW_IPC.hitRegions, (event, regions: unknown) => {
      const entry = findEntryBySender(event.sender);
      if (!entry) throw new Error("Invalid extension window");
      const validatedRegions = validateHitRegions(regions);
      if (!clickThroughSupported) {
        return false;
      }
      entry.hitRegions = validatedRegions;
      syncClickThroughFromCursor(entry);
      if (clickThroughMode === "poll") {
        ensureX11Polling(entry);
      }
      return true;
    });

    ipcMain.on(EXTENSION_WINDOW_IPC.setIgnoreMouse, (event, ignore: unknown) => {
      if (clickThroughMode !== "forward" || typeof ignore !== "boolean") return;
      const entry = findEntryBySender(event.sender);
      if (!entry || entry.dragState !== null || entry.hitRegions === null) return;
      applyIgnoreMouse(entry, ignore);
    });

    ipcMain.handle(EXTENSION_WINDOW_IPC.dragStart, (event) => {
      const entry = findEntryBySender(event.sender);
      if (!entry) throw new Error("Invalid extension window");
      const [originX, originY] = entry.window.getPosition();
      const cursor = screen.getCursorScreenPoint();
      entry.dragState = {
        originX,
        originY,
        startCursorX: cursor.x,
        startCursorY: cursor.y,
      };
      if (entry.ignored) {
        applyIgnoreMouse(entry, false);
      }
      return true;
    });

    ipcMain.on(EXTENSION_WINDOW_IPC.dragMove, (event) => {
      const entry = findEntryBySender(event.sender);
      if (!entry || !entry.dragState) return;
      const cursor = screen.getCursorScreenPoint();
      const nextX = Math.round(entry.dragState.originX + (cursor.x - entry.dragState.startCursorX));
      const nextY = Math.round(entry.dragState.originY + (cursor.y - entry.dragState.startCursorY));
      entry.window.setPosition(nextX, nextY);
      entry.lastPosition = { x: nextX, y: nextY };
    });

    ipcMain.on(EXTENSION_WINDOW_IPC.dragEnd, (event) => {
      const entry = findEntryBySender(event.sender);
      if (!entry || !entry.dragState) return;
      entry.dragState = null;
      const [x, y] = entry.window.getPosition();
      entry.lastPosition = { x, y };
      writePositionAtomic(entry.positionPath, entry.lastPosition);
      syncClickThroughFromCursor(entry);
    });
  };

  if (options.electron) {
    ensureIpcRegistered();
  }

  return {
    async open(payload: ExtensionWindowOpenPayload): Promise<void> {
      const validated = validateExtensionWindowOpenPayload(payload);
      ensureIpcRegistered();
      const existing = windowsById.get(validated.windowId);
      if (existing) {
        cleanupEntry(existing, true);
      }

      const { BrowserWindow, screen } = getDeps();
      const saved = readSavedPosition(validated.positionPath);
      const displays = screen.getAllDisplays().map((display) => ({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        scaleFactor: display.scaleFactor ?? display.bounds.scaleFactor,
      }));
      const primaryDisplay = screen.getPrimaryDisplay();
      const primary: DisplayBounds | null = primaryDisplay
        ? {
            x: primaryDisplay.bounds.x,
            y: primaryDisplay.bounds.y,
            width: primaryDisplay.bounds.width,
            height: primaryDisplay.bounds.height,
            scaleFactor: primaryDisplay.scaleFactor ?? primaryDisplay.bounds.scaleFactor,
          }
        : null;
      const initialPosition = resolveInitialPosition(
        saved,
        { width: validated.width, height: validated.height },
        displays,
        primary,
      );

      if (!fs.existsSync(preloadPath)) {
        console.error(
          `CodexHost: extension window preload script not found at ${preloadPath}; dragging and click-through will be unavailable`,
        );
      }

      const win = new BrowserWindow({
        width: validated.width,
        height: validated.height,
        ...(initialPosition ? { x: initialPosition.x, y: initialPosition.y } : {}),
        title: "CodexHost Extension",
        frame: false,
        transparent: true,
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        closable: false,
        focusable: true,
        show: false,
        webPreferences: {
          preload: preloadPath,
          partition: `persist:extwin-${validated.windowId}`,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          additionalArguments: [
            `--codexhost-click-through=${clickThroughSupported ? "1" : "0"}`,
            `--codexhost-click-through-mode=${clickThroughMode}`,
          ],
        },
      });

      configureExtensionWindowSession(win.webContents.session);

      const allowedUrl = validated.url;
      const entry: ManagedWindowEntry = {
        windowId: validated.windowId,
        senderId: win.webContents.id,
        window: win,
        allowedUrl,
        positionPath: validated.positionPath,
        lastPosition: initialPosition,
        lastKnownPid: safeGetOsProcessId(win.webContents),
        lastCrashReason: "crashed",
        breaker: new CrashCircuitBreaker(),
        shown: false,
        closing: false,
        cleanedUp: false,
        trippedErrorPageActive: false,
        navigationGeneration: 0,
        hitRegions: null,
        ignored: false,
        dragState: null,
        pollTimer: null,
      };

      const canSafelyRecover = (): boolean =>
        isValidExtensionRecoveryUrl(entry.allowedUrl, entry.allowedUrl.href) &&
        (options.isRecoveryUrlAllowed
          ? options.isRecoveryUrlAllowed(entry.allowedUrl, entry.windowId)
          : true);

      const currentUrl = (): string => {
        try {
          return typeof win.webContents.getURL === "function" ? win.webContents.getURL() || "" : "";
        } catch {
          return "";
        }
      };

      const loadErrorPage = (reason: string, locale: string, allowRetry: boolean): void => {
        if (entry.cleanedUp || entry.closing || win.isDestroyed()) {
          return;
        }
        const generation = ++entry.navigationGeneration;
        entry.lastCrashReason = reason;
        entry.trippedErrorPageActive = true;
        const errorUrl = buildCrashRecoveryHtmlDataUrl({
          windowKind: "extension",
          reason,
          locale,
          allowRetry,
          allowClose: true,
          compact: true,
        });
        void win.loadURL(errorUrl).catch((error) => {
          if (entry.cleanedUp || entry.closing || win.isDestroyed() || isAbortedLoadError(error)) {
            return;
          }
          if (generation !== entry.navigationGeneration) {
            return;
          }
          logRecoveryNavigationError({
            windowType: "extension",
            action: "load-error-page",
            error,
            url: errorUrl,
          });
        });
      };

      const navigateRecoveryTarget = (action: "auto-recover" | "retry", reason: string): void => {
        if (entry.cleanedUp || entry.closing || win.isDestroyed()) {
          return;
        }
        const generation = ++entry.navigationGeneration;
        const locale = options.getLocale?.() ?? "en";
        void win.loadURL(entry.allowedUrl.href).catch((error) => {
          if (entry.cleanedUp || entry.closing || win.isDestroyed() || isAbortedLoadError(error)) {
            return;
          }
          logRecoveryNavigationError({
            windowType: "extension",
            action,
            error,
            url: entry.allowedUrl.href,
          });
          if (generation !== entry.navigationGeneration) {
            return;
          }
          loadErrorPage(reason, locale, canSafelyRecover());
        });
      };

      const reportCrashDiagnostic = (
        reason: string,
        exitCode: number,
        pid: number | null,
        action: string,
      ): void => {
        const diagnostic: RenderProcessGoneDiagnosticInput = {
          windowKind: "extension",
          windowLabel: entry.windowId,
          reason,
          exitCode,
          pid,
          url: entry.allowedUrl.href,
          action,
        };
        if (options.onRenderProcessGone) {
          options.onRenderProcessGone(diagnostic);
        } else if (options.dataDir) {
          recordRenderProcessGoneDiagnostic(options.dataDir, diagnostic);
        } else {
          console.error(
            `CodexHost: extension window ${sanitizeDiagnosticToken(entry.windowId)} render-process-gone (reason=${sanitizeDiagnosticToken(reason)}, exitCode=${exitCode}, pid=${pid ?? "unknown"}, action=${sanitizeDiagnosticToken(action)}, url=${sanitizeDiagnosticUrl(entry.allowedUrl.href)})`,
          );
        }
      };

      win.webContents.on("will-navigate", (event, targetUrl) => {
        if (entry.trippedErrorPageActive) {
          const activeUrl = currentUrl();
          const onErrorPage = activeUrl === "" || activeUrl.startsWith("data:text/html");
          if (onErrorPage && targetUrl === CRASH_RETRY_SENTINEL_URL) {
            event.preventDefault();
            if (!entry.cleanedUp && !entry.closing && !win.isDestroyed() && canSafelyRecover()) {
              entry.breaker.reset();
              entry.trippedErrorPageActive = false;
              navigateRecoveryTarget("retry", entry.lastCrashReason);
            }
            return;
          }
          if (onErrorPage && targetUrl === CRASH_CLOSE_SENTINEL_URL) {
            event.preventDefault();
            cleanupEntry(entry, true);
            return;
          }
        }
        if (!isAllowedExtensionNavigation(allowedUrl, targetUrl)) {
          event.preventDefault();
          return;
        }
        entry.navigationGeneration += 1;
      });
      win.webContents.on("will-redirect", (event, targetUrl) => {
        if (!isAllowedExtensionNavigation(allowedUrl, targetUrl)) {
          event.preventDefault();
        }
      });
      win.webContents.on("did-finish-load", () => {
        entry.lastKnownPid = safeGetOsProcessId(win.webContents) ?? entry.lastKnownPid;
      });
      win.webContents.on("did-navigate", (_event, navUrl) => {
        entry.lastKnownPid = safeGetOsProcessId(win.webContents) ?? entry.lastKnownPid;
        const resolvedUrl = typeof navUrl === "string" ? navUrl : currentUrl();
        if (isAllowedExtensionNavigation(allowedUrl, resolvedUrl)) {
          entry.trippedErrorPageActive = false;
          entry.navigationGeneration += 1;
        }
      });
      win.webContents.on("render-process-gone", (_event, details) => {
        const pid = safeGetOsProcessId(win.webContents) ?? entry.lastKnownPid;
        const info = normalizeRenderProcessGoneDetails(details, pid);

        if (
          entry.cleanedUp ||
          entry.closing ||
          win.isDestroyed() ||
          windowsById.get(entry.windowId) !== entry
        ) {
          reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "ignored-closed");
          return;
        }
        if (info.reason === "clean-exit") {
          reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "ignored-clean-exit");
          return;
        }

        // Reset click-through/drag state so the recovered page or error card remains interactive.
        entry.dragState = null;
        entry.hitRegions = null;
        stopPolling(entry);
        applyIgnoreMouse(entry, false);

        const locale = options.getLocale?.() ?? "en";
        entry.lastCrashReason = info.reason;
        const decision = entry.breaker.recordCrash((options.now ?? Date.now)(), {
          reason: info.reason,
          locale,
        });

        if (decision.type === "ignore") {
          reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "ignored-tripped");
          return;
        }

        const validTarget = canSafelyRecover();
        if (decision.type === "trip") {
          reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "trip-circuit-breaker");
          loadErrorPage(info.reason, locale, validTarget);
          return;
        }

        if (!validTarget) {
          reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "blocked-invalid-url");
          loadErrorPage(info.reason, locale, false);
          return;
        }

        entry.trippedErrorPageActive = false;
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "reload");
        navigateRecoveryTarget("auto-recover", info.reason);
      });
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

      win.on("moved", () => {
        if (!entry.shown || win.isDestroyed()) return;
        const [x, y] = win.getPosition();
        entry.lastPosition = { x, y };
      });
      win.on("close", () => {
        entry.closing = true;
      });
      win.on("closed", () => {
        cleanupEntry(entry, false);
      });

      windowsById.set(validated.windowId, entry);
      windowsBySenderId.set(win.webContents.id, entry);

      try {
        if (initialPosition) {
          win.setPosition(initialPosition.x, initialPosition.y);
        }
        await win.loadURL(allowedUrl.href);
        if (typeof win.showInactive === "function") {
          win.showInactive();
        } else {
          win.show();
        }
        entry.shown = true;
      } catch (error) {
        cleanupEntry(entry, true);
        throw error;
      }
    },

    async close(windowId: string): Promise<void> {
      const entry = windowsById.get(windowId);
      if (!entry) return;
      cleanupEntry(entry, true);
    },

    closeAll(): void {
      for (const entry of [...windowsById.values()]) {
        cleanupEntry(entry, true);
      }
    },

    hasOpenWindows(): boolean {
      for (const entry of windowsById.values()) {
        if (!entry.cleanedUp && !entry.closing && !entry.window.isDestroyed()) {
          return true;
        }
      }
      return false;
    },

    getRendererPids(): number[] {
      const pids = new Set<number>();
      for (const entry of windowsById.values()) {
        if (entry.cleanedUp || entry.closing || entry.window.isDestroyed()) {
          continue;
        }
        const pid = safeGetOsProcessId(entry.window.webContents);
        if (pid !== null) {
          entry.lastKnownPid = pid;
          pids.add(pid);
        }
      }
      return [...pids];
    },
  };
}
