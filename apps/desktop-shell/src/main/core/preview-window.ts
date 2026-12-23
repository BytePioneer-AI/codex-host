import { BrowserWindow, shell } from "electron";

import { isAppOrigin, isSameWebOrigin } from "./security.js";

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

    win.webContents.setWindowOpenHandler(({ url }) => {
      const decision = classifyPreviewNavigation(url, targetUrl, loginUrl);
      if (decision === "browser") {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    this.windows.set(label, win);
    win.on("closed", () => {
      this.windows.delete(label);
      this.options.onWindowClosed?.(label);
    });

    this.options.onWindowOpened?.();
    void win.loadURL(targetUrl).catch((error) => {
      console.error("CodexHost: could not load preview window URL:", error);
    });
    return true;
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
