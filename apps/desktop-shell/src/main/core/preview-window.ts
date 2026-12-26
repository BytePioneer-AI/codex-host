import { promises as fsp } from "node:fs";

import { BrowserWindow, dialog, shell, type Input } from "electron";

import { DEFAULT_ZOOM_PERCENT, ZOOM_LADDER } from "../../shared/contracts.js";
import { localizer } from "./localize.js";
import { attachNativeContextMenu } from "./context-menu.js";
import {
  CRASH_RETRY_SENTINEL_URL,
  CrashCircuitBreaker,
  buildCrashRecoveryHtmlDataUrl,
  isAbortedLoadError,
  normalizeRenderProcessGoneDetails,
  safeGetOsProcessId,
} from "./recovery.js";
import { isAppOrigin, isPreviewMediaUrl, isSameWebOrigin } from "./security.js";
import {
  logRecoveryNavigationError,
  sanitizeDiagnosticToken,
  sanitizeDiagnosticUrl,
  type RenderProcessGoneDiagnosticInput,
} from "./startup-log.js";
import { snapZoomPercent } from "./zoom.js";

export const PREVIEW_WINDOW_PREFIX = "preview-";

const MAX_PREVIEW_WINDOWS = 12;
const DEFAULT_PREVIEW_WIDTH = 960;
const DEFAULT_PREVIEW_HEIGHT = 720;
const MIN_PREVIEW_WIDTH = 320;
const MIN_PREVIEW_HEIGHT = 240;
const MAX_TITLE_SEGMENT_CHARS = 80;

export type PreviewNavigationDecision = "allow" | "browser" | "block";

export function isPreviewWindowLabel(label: string): boolean {
  return label.startsWith(PREVIEW_WINDOW_PREFIX);
}

export function classifyPreviewNavigation(
  navUrl: string,
  allowedUrl: string,
  loginUrl: string | null,
): PreviewNavigationDecision {
  if (navUrl === "about:blank" || navUrl === allowedUrl) {
    return "allow";
  }
  let parsed: URL;
  try {
    parsed = new URL(navUrl);
  } catch {
    return "block";
  }
  if (isAppOrigin(parsed)) {
    return "block";
  }
  if (loginUrl && isSameWebOrigin(parsed, loginUrl)) {
    return "block";
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? "browser" : "block";
}

/**
 * Re-validates a preview window's target URL and allowed origin before crash recovery reload.
 * Blocks `about:blank`, embedded app URLs, credentials, non-HTTP(S)/non-blob schemes,
 * and cross-origin targets outside the preview window's bound `loginUrl`.
 */
export function isValidPreviewRecoveryUrl(
  candidateUrl: string,
  allowedUrl: string,
  loginUrl: string | null,
): boolean {
  if (!candidateUrl || candidateUrl === "about:blank" || candidateUrl !== allowedUrl) {
    return false;
  }
  if (classifyPreviewNavigation(candidateUrl, allowedUrl, loginUrl) !== "allow") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return false;
  }
  if (isAppOrigin(parsed) || parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (loginUrl !== null) {
    return isPreviewMediaUrl(parsed, loginUrl);
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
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

function defaultPreviewTitle(locale: string): string {
  return localizer(locale)(
    "图片预览 — CodexHost",
    "Image Preview — CodexHost",
    "Vista previa de imagen — CodexHost",
  );
}

function sanitizeTitleSegment(raw: string): string | null {
  const cleaned = Array.from(raw.replace(/[\p{Cc}\p{Cs}]/gu, "").trim())
    .slice(0, MAX_TITLE_SEGMENT_CHARS)
    .join("");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return null;
  }
  return cleaned;
}

function extractPreviewFilename(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  const pathname = url.pathname;
  if (
    pathname === "/api/file" ||
    pathname === "/api/remote-peer/file" ||
    pathname === "/api/workspace-file/media" ||
    pathname === "/api/workspace-file/video"
  ) {
    const rawPath = url.searchParams.get("path");
    if (!rawPath) {
      return null;
    }
    const parts = rawPath.split(/[/\\]/).filter((part) => part.length > 0);
    const leaf = parts.at(-1);
    return leaf ? sanitizeTitleSegment(leaf) : null;
  }
  if (pathname === "/api/codexhost/groups/image") {
    return null;
  }
  const segments = pathname.split("/").filter((seg) => seg.length > 0);
  const last = segments.at(-1);
  if (!last) {
    return null;
  }
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    // preserve raw segment if malformed percent-encoding
  }
  return sanitizeTitleSegment(decoded);
}

export function previewWindowTitle(rawUrl: string, locale: string): string {
  const filename = extractPreviewFilename(rawUrl);
  return filename ? `${filename} — CodexHost` : defaultPreviewTitle(locale);
}

/**
 * Resolves `Cmd/Ctrl +`, `-`, `0` zoom shortcuts inside a preview window.
 * Returns the next zoom percentage when handled, or `null` otherwise.
 */
export function resolvePreviewZoomShortcut(
  input: Pick<Input, "type" | "key" | "code" | "control" | "meta" | "alt">,
  currentPercent: number,
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (input.type !== "keyDown" || input.alt) {
    return null;
  }
  const primaryModifier =
    platform === "darwin"
      ? Boolean(input.meta) && !input.control
      : Boolean(input.control) && !input.meta;
  if (!primaryModifier) {
    return null;
  }
  const current = snapZoomPercent(currentPercent);
  const idx = (ZOOM_LADDER as readonly number[]).indexOf(current);
  if (
    input.key === "+" ||
    input.key === "=" ||
    input.code === "Equal" ||
    input.code === "NumpadAdd"
  ) {
    return ZOOM_LADDER[Math.min(ZOOM_LADDER.length - 1, idx + 1)]!;
  }
  if (
    input.key === "-" ||
    input.key === "_" ||
    input.code === "Minus" ||
    input.code === "NumpadSubtract"
  ) {
    return ZOOM_LADDER[Math.max(0, idx - 1)]!;
  }
  if (input.key === "0" || input.code === "Digit0" || input.code === "Numpad0") {
    return DEFAULT_ZOOM_PERCENT;
  }
  return null;
}

interface ManagedPreviewWindow {
  readonly label: string;
  readonly window: BrowserWindow;
  readonly targetUrl: string;
  readonly loginUrl: string | null;
  readonly breaker: CrashCircuitBreaker;
  lastKnownPid: number | null;
  lastCrashReason: string;
  closing: boolean;
  trippedErrorPageActive: boolean;
  navigationGeneration: number;
}

export class PreviewWindowManager {
  private readonly windows = new Map<string, ManagedPreviewWindow>();
  private nextId = 1;

  constructor(
    private readonly options: {
      userAgent: string;
      getLocale: () => string;
      onWindowOpened?: () => void;
      onWindowClosed?: (label: string) => void;
      onRenderProcessGone?: (event: RenderProcessGoneDiagnosticInput) => void;
      now?: () => number;
    },
  ) {}

  hasOpenWindows(): boolean {
    return this.windows.size > 0;
  }

  hasOtherWindows(excludingLabel: string): boolean {
    for (const label of this.windows.keys()) {
      if (label !== excludingLabel) {
        return true;
      }
    }
    return false;
  }

  getRendererPids(): number[] {
    const pids = new Set<number>();
    for (const entry of this.windows.values()) {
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

  open(targetUrl: string, loginUrl: string | null): boolean {
    if (this.windows.size >= MAX_PREVIEW_WINDOWS) {
      console.error(
        `CodexHost: refused to open another preview window (limit ${MAX_PREVIEW_WINDOWS} reached)`,
      );
      return false;
    }

    const label = `${PREVIEW_WINDOW_PREFIX}${this.nextId++}`;
    const title = previewWindowTitle(targetUrl, this.options.getLocale());

    const win = new BrowserWindow({
      title,
      width: DEFAULT_PREVIEW_WIDTH,
      height: DEFAULT_PREVIEW_HEIGHT,
      minWidth: MIN_PREVIEW_WIDTH,
      minHeight: MIN_PREVIEW_HEIGHT,
      center: true,
      show: true,
      autoHideMenuBar: true,
      webPreferences: {
        javascript: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    const wc = win.webContents;
    wc.setUserAgent(this.options.userAgent);
    // Isolate zoom per webContents so zooming a same-origin image preview (e.g. /api/file)
    // does not propagate to the main window or other windows sharing that origin.
    wc.setZoomMode("isolated");

    const entry: ManagedPreviewWindow = {
      label,
      window: win,
      targetUrl,
      loginUrl,
      breaker: new CrashCircuitBreaker(),
      lastKnownPid: safeGetOsProcessId(wc),
      lastCrashReason: "crashed",
      closing: false,
      trippedErrorPageActive: false,
      navigationGeneration: 0,
    };

    const loadErrorPage = (reason: string, locale: string, allowRetry: boolean): void => {
      if (entry.closing || win.isDestroyed()) {
        return;
      }
      const generation = ++entry.navigationGeneration;
      entry.lastCrashReason = reason;
      entry.trippedErrorPageActive = true;
      const errorUrl = buildCrashRecoveryHtmlDataUrl({
        windowKind: "preview",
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
          windowType: "preview",
          action: "load-error-page",
          error,
          url: errorUrl,
        });
      });
    };

    const navigateRecoveryTarget = (
      action: "initial-load" | "auto-recover" | "retry",
      reason: string,
    ): void => {
      if (entry.closing || win.isDestroyed()) {
        return;
      }
      const generation = ++entry.navigationGeneration;
      const locale = this.options.getLocale();
      void win.loadURL(targetUrl).catch((error) => {
        if (entry.closing || win.isDestroyed() || isAbortedLoadError(error)) {
          return;
        }
        logRecoveryNavigationError({
          windowType: "preview",
          action,
          error,
          url: targetUrl,
        });
        if (generation !== entry.navigationGeneration) {
          return;
        }
        loadErrorPage(reason, locale, isValidPreviewRecoveryUrl(targetUrl, targetUrl, loginUrl));
      });
    };

    const reportCrashDiagnostic = (
      reason: string,
      exitCode: number,
      pid: number | null,
      action: string,
    ): void => {
      const diagnostic: RenderProcessGoneDiagnosticInput = {
        windowKind: "preview",
        windowLabel: label,
        reason,
        exitCode,
        pid,
        url: targetUrl,
        action,
      };
      if (this.options.onRenderProcessGone) {
        this.options.onRenderProcessGone(diagnostic);
      } else {
        console.error(
          `CodexHost: preview window ${sanitizeDiagnosticToken(label)} render-process-gone (reason=${sanitizeDiagnosticToken(reason)}, exitCode=${exitCode}, pid=${pid ?? "unknown"}, action=${sanitizeDiagnosticToken(action)}, url=${sanitizeDiagnosticUrl(targetUrl)})`,
        );
      }
    };

    const disposeContextMenu = attachNativeContextMenu(wc, {
      getLocale: this.options.getLocale,
      allowSaveImage: true,
      canSaveImageUrl: (srcUrl) =>
        classifyPreviewNavigation(srcUrl, targetUrl, loginUrl) === "allow",
      onSaveImage: (srcUrl) => this.savePreviewImage(win, srcUrl, targetUrl, loginUrl),
    });

    wc.on("will-navigate", (event, navUrl) => {
      if (
        entry.trippedErrorPageActive &&
        navUrl === CRASH_RETRY_SENTINEL_URL &&
        safeWebContentsUrl(wc).startsWith("data:text/html")
      ) {
        event.preventDefault();
        if (
          !entry.closing &&
          !win.isDestroyed() &&
          isValidPreviewRecoveryUrl(targetUrl, targetUrl, loginUrl)
        ) {
          entry.breaker.reset();
          entry.trippedErrorPageActive = false;
          navigateRecoveryTarget("retry", entry.lastCrashReason);
        }
        return;
      }

      const decision = classifyPreviewNavigation(navUrl, targetUrl, loginUrl);
      if (decision === "allow") {
        entry.navigationGeneration += 1;
        return;
      }
      event.preventDefault();
      if (decision === "browser") {
        void shell.openExternal(navUrl);
      }
    });

    wc.on("will-redirect", (event, navUrl, _isInPlace, isMainFrame) => {
      const mainFrame = typeof isMainFrame === "boolean" ? isMainFrame : event.isMainFrame;
      if (mainFrame === false) {
        return;
      }
      const redirectUrl = typeof navUrl === "string" && navUrl.length > 0 ? navUrl : event.url;
      const decision = classifyPreviewNavigation(redirectUrl, targetUrl, loginUrl);
      if (decision === "allow") {
        return;
      }
      event.preventDefault();
    });

    let zoomPercent: number = DEFAULT_ZOOM_PERCENT;
    wc.on("before-input-event", (event, input) => {
      const nextPercent = resolvePreviewZoomShortcut(input, zoomPercent);
      if (nextPercent === null) {
        return;
      }
      event.preventDefault();
      zoomPercent = nextPercent;
      if (!win.isDestroyed()) {
        wc.setZoomFactor(nextPercent / 100);
      }
    });

    wc.setWindowOpenHandler(({ url }) => {
      const decision = classifyPreviewNavigation(url, targetUrl, loginUrl);
      if (decision === "browser") {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    wc.on("did-start-navigation", () => {
      entry.lastKnownPid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
    });

    wc.on("did-navigate", (_event, navUrl) => {
      entry.lastKnownPid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
      if (navUrl === targetUrl) {
        entry.trippedErrorPageActive = false;
        entry.navigationGeneration += 1;
      }
    });

    wc.on("did-finish-load", () => {
      entry.lastKnownPid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
    });

    wc.on("render-process-gone", (_event, details) => {
      const pid = safeGetOsProcessId(wc) ?? entry.lastKnownPid;
      const info = normalizeRenderProcessGoneDetails(details, pid);

      if (entry.closing || win.isDestroyed() || this.windows.get(label) !== entry) {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "ignored-closed");
        return;
      }
      if (info.reason === "clean-exit") {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "ignored-clean-exit");
        return;
      }

      const locale = this.options.getLocale();
      entry.lastCrashReason = info.reason;
      const decision = entry.breaker.recordCrash((this.options.now ?? Date.now)(), {
        reason: info.reason,
        locale,
      });

      if (decision.type === "ignore") {
        reportCrashDiagnostic(info.reason, info.exitCode, info.pid, "ignored-tripped");
        return;
      }

      const validTarget = isValidPreviewRecoveryUrl(targetUrl, targetUrl, loginUrl);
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

    this.windows.set(label, entry);
    win.on("close", () => {
      entry.closing = true;
    });
    win.on("closed", () => {
      entry.closing = true;
      disposeContextMenu();
      this.windows.delete(label);
      this.options.onWindowClosed?.(label);
    });

    this.options.onWindowOpened?.();
    navigateRecoveryTarget("initial-load", "load-failed");
    return true;
  }

  private async savePreviewImage(
    win: BrowserWindow,
    srcUrl: string,
    allowedUrl: string,
    loginUrl: string | null,
  ): Promise<void> {
    if (win.isDestroyed() || classifyPreviewNavigation(srcUrl, allowedUrl, loginUrl) !== "allow") {
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(srcUrl);
    } catch {
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return;
    }
    const defaultPath = extractPreviewFilename(srcUrl) ?? "image";
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath });
    if (canceled || !filePath || win.isDestroyed()) {
      return;
    }
    const response = await win.webContents.session.fetch(srcUrl, { redirect: "error" });
    if (!response.ok) {
      throw new Error(`Image download failed (HTTP ${response.status})`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    await fsp.writeFile(filePath, data);
  }

  closeAll(): void {
    for (const entry of [...this.windows.values()]) {
      entry.closing = true;
      if (!entry.window.isDestroyed()) {
        entry.window.destroy();
      }
    }
    this.windows.clear();
  }
}
