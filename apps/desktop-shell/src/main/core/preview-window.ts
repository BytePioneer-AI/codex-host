import { promises as fsp } from "node:fs";

import { BrowserWindow, dialog, shell, type Input } from "electron";

import { DEFAULT_ZOOM_PERCENT, ZOOM_LADDER } from "../../shared/contracts.js";
import { attachNativeContextMenu } from "./context-menu.js";
import { isAppOrigin, isSameWebOrigin } from "./security.js";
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

function defaultPreviewTitle(locale: string): string {
  return locale.toLowerCase().startsWith("zh")
    ? "图片预览 — CodexHost"
    : "Image Preview — CodexHost";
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

export class PreviewWindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private nextId = 1;

  constructor(
    private readonly options: {
      userAgent: string;
      getLocale: () => string;
      onWindowOpened?: () => void;
      onWindowClosed?: (label: string) => void;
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

    win.webContents.setUserAgent(this.options.userAgent);

    const disposeContextMenu = attachNativeContextMenu(win.webContents, {
      getLocale: this.options.getLocale,
      allowSaveImage: true,
      canSaveImageUrl: (srcUrl) =>
        classifyPreviewNavigation(srcUrl, targetUrl, loginUrl) === "allow",
      onSaveImage: (srcUrl) => this.savePreviewImage(win, srcUrl, targetUrl, loginUrl),
    });

    win.webContents.on("will-navigate", (event, navUrl) => {
      const decision = classifyPreviewNavigation(navUrl, targetUrl, loginUrl);
      if (decision === "allow") {
        return;
      }
      event.preventDefault();
      if (decision === "browser") {
        void shell.openExternal(navUrl);
      }
    });

    win.webContents.on("will-redirect", (event, navUrl, _isInPlace, isMainFrame) => {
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
    win.webContents.on("before-input-event", (event, input) => {
      const nextPercent = resolvePreviewZoomShortcut(input, zoomPercent);
      if (nextPercent === null) {
        return;
      }
      event.preventDefault();
      zoomPercent = nextPercent;
      if (!win.isDestroyed()) {
        win.webContents.setZoomFactor(nextPercent / 100);
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      const decision = classifyPreviewNavigation(url, targetUrl, loginUrl);
      if (decision === "browser") {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    this.windows.set(label, win);
    win.on("closed", () => {
      disposeContextMenu();
      this.windows.delete(label);
      this.options.onWindowClosed?.(label);
    });

    this.options.onWindowOpened?.();
    void win.loadURL(targetUrl).catch((error) => {
      console.error("CodexHost: could not load preview window URL:", error);
    });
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
    for (const win of [...this.windows.values()]) {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    }
    this.windows.clear();
  }
}
