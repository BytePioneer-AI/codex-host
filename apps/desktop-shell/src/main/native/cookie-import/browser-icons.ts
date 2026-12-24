import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SidebarCookieBrowserId } from "../../../shared/contracts.js";

export interface BrowserIconResolverEnv {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly programFiles?: string;
  readonly programFilesX86?: string;
  readonly localAppData?: string;
}

export interface BrowserIconNativeImageLike {
  isEmpty(): boolean;
  toDataURL(): string;
}

export interface BrowserIconResolverDeps {
  readonly env?: Partial<BrowserIconResolverEnv>;
  readonly existsSync?: (candidatePath: string) => boolean;
  readonly getFileIcon?: (
    filePath: string,
    options: { size: "small" | "normal" | "large" },
  ) => Promise<BrowserIconNativeImageLike | null>;
}

const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

function defaultBrowserIconResolverEnv(): BrowserIconResolverEnv {
  return {
    platform: process.platform,
    homeDir: os.homedir(),
    programFiles: process.env.ProgramFiles,
    programFilesX86: process.env["ProgramFiles(x86)"],
    localAppData: process.env.LOCALAPPDATA,
  };
}

function uniqueNonEmpty(items: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function getBrowserAppCandidatePaths(
  browserId: SidebarCookieBrowserId,
  envOverrides?: Partial<BrowserIconResolverEnv>,
): string[] {
  const defaults = defaultBrowserIconResolverEnv();
  const platform = envOverrides?.platform ?? defaults.platform;
  const homeDir = envOverrides?.homeDir ?? defaults.homeDir;

  if (platform === "darwin") {
    const userApps = path.posix.join(homeDir, "Applications");
    switch (browserId) {
      case "chrome":
        return ["/Applications/Google Chrome.app", path.posix.join(userApps, "Google Chrome.app")];
      case "arc":
        return ["/Applications/Arc.app", path.posix.join(userApps, "Arc.app")];
      case "edge":
        return [
          "/Applications/Microsoft Edge.app",
          path.posix.join(userApps, "Microsoft Edge.app"),
        ];
      case "brave":
        return ["/Applications/Brave Browser.app", path.posix.join(userApps, "Brave Browser.app")];
      case "firefox":
        return ["/Applications/Firefox.app", path.posix.join(userApps, "Firefox.app")];
      case "safari":
        return [
          "/System/Cryptexes/App/System/Applications/Safari.app",
          "/System/Applications/Safari.app",
          "/Applications/Safari.app",
        ];
    }
  }

  if (platform === "win32") {
    const programFiles = envOverrides?.programFiles ?? defaults.programFiles ?? "C:\\Program Files";
    const programFilesX86 =
      envOverrides?.programFilesX86 ?? defaults.programFilesX86 ?? "C:\\Program Files (x86)";
    const localAppData =
      envOverrides?.localAppData ??
      defaults.localAppData ??
      path.win32.join(homeDir, "AppData", "Local");

    switch (browserId) {
      case "chrome":
        return uniqueNonEmpty([
          programFiles
            ? path.win32.join(programFiles, "Google", "Chrome", "Application", "chrome.exe")
            : undefined,
          programFilesX86
            ? path.win32.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe")
            : undefined,
          localAppData
            ? path.win32.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")
            : undefined,
        ]);
      case "edge":
        return uniqueNonEmpty([
          programFilesX86
            ? path.win32.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")
            : undefined,
          programFiles
            ? path.win32.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe")
            : undefined,
          localAppData
            ? path.win32.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe")
            : undefined,
        ]);
      case "brave":
        return uniqueNonEmpty([
          programFiles
            ? path.win32.join(
                programFiles,
                "BraveSoftware",
                "Brave-Browser",
                "Application",
                "brave.exe",
              )
            : undefined,
          programFilesX86
            ? path.win32.join(
                programFilesX86,
                "BraveSoftware",
                "Brave-Browser",
                "Application",
                "brave.exe",
              )
            : undefined,
          localAppData
            ? path.win32.join(
                localAppData,
                "BraveSoftware",
                "Brave-Browser",
                "Application",
                "brave.exe",
              )
            : undefined,
        ]);
      case "firefox":
        return uniqueNonEmpty([
          programFiles
            ? path.win32.join(programFiles, "Mozilla Firefox", "firefox.exe")
            : undefined,
          programFilesX86
            ? path.win32.join(programFilesX86, "Mozilla Firefox", "firefox.exe")
            : undefined,
          localAppData
            ? path.win32.join(localAppData, "Mozilla Firefox", "firefox.exe")
            : undefined,
        ]);
      case "arc":
      case "safari":
        return [];
    }
  }

  return [];
}

async function defaultGetFileIcon(
  filePath: string,
  options: { size: "small" | "normal" | "large" },
): Promise<BrowserIconNativeImageLike | null> {
  if (typeof require !== "function") {
    return null;
  }
  try {
    const electron = require("electron") as
      | {
          app?: {
            getFileIcon?: (
              targetPath: string,
              opts: { size: "small" | "normal" | "large" },
            ) => Promise<BrowserIconNativeImageLike>;
          };
        }
      | string;
    if (
      electron &&
      typeof electron === "object" &&
      typeof electron.app?.getFileIcon === "function"
    ) {
      return await electron.app.getFileIcon(filePath, options);
    }
  } catch {
    // Non-Electron runtime or icon extraction failure.
  }
  return null;
}

export async function resolveBrowserIconDataUrl(
  browserId: SidebarCookieBrowserId,
  deps: BrowserIconResolverDeps = {},
): Promise<string | undefined> {
  const exists = deps.existsSync ?? fs.existsSync;
  const getFileIcon = deps.getFileIcon ?? defaultGetFileIcon;
  const candidates = getBrowserAppCandidatePaths(browserId, deps.env);

  let foundPath: string | null = null;
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) {
        foundPath = candidate;
        break;
      }
    } catch {
      // Ignore inaccessible candidate paths.
    }
  }
  if (!foundPath) {
    return undefined;
  }

  try {
    const image = await getFileIcon(foundPath, { size: "normal" });
    if (!image || image.isEmpty()) {
      return undefined;
    }
    const dataUrl = image.toDataURL();
    if (typeof dataUrl === "string" && dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
      return dataUrl;
    }
  } catch {
    // Gracefully degrade when Electron icon API fails.
  }
  return undefined;
}

export function createCachedBrowserIconResolver(
  deps: BrowserIconResolverDeps = {},
): (browserId: SidebarCookieBrowserId) => Promise<string | undefined> {
  const cache = new Map<SidebarCookieBrowserId, Promise<string | undefined>>();

  return (browserId: SidebarCookieBrowserId): Promise<string | undefined> => {
    const existing = cache.get(browserId);
    if (existing) {
      return existing;
    }
    const pending = resolveBrowserIconDataUrl(browserId, deps).catch(() => undefined);
    cache.set(browserId, pending);
    return pending;
  };
}
