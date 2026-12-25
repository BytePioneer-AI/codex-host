import fs from "node:fs";
import path from "node:path";

const DESKTOP_SHELL_PACKAGE_NAME = "@codexhost/desktop-shell";
const IGNORED_SKELETON_PACKAGE_NAMES = new Set(["codexhost-electron-runtime"]);
const ICON_FILE_PATTERN = /\.(?:png|ico|icns|svg)$/i;

function readElectronAppVersion(): string | null {
  if (typeof require !== "function") {
    return null;
  }
  try {
    const electron = require("electron") as { app?: { getVersion?: () => string } } | string;
    if (
      electron &&
      typeof electron === "object" &&
      typeof electron.app?.getVersion === "function"
    ) {
      const version = electron.app.getVersion();
      if (typeof version === "string" && version.trim()) {
        return version.trim();
      }
    }
  } catch {
    // Electron runtime is unavailable outside the desktop shell process.
  }
  return null;
}

function resolvePreloadFile(filename: string, baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, "preload", filename),
    path.resolve(baseDir, "..", "preload", filename),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

function directoryHasIconFiles(dir: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.some((entry) => entry.isFile() && ICON_FILE_PATTERN.test(entry.name));
  } catch {
    return false;
  }
}

export function resolveDefaultUiDir(baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, "ui"),
    path.resolve(baseDir, "..", "ui"),
    path.resolve(baseDir, "..", "..", "ui"),
    path.resolve(baseDir, "..", "..", "..", "ui"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "loading.html"))) {
      return dir;
    }
  }
  return candidates[0];
}

export function resolvePreloadPath(baseDir = __dirname): string {
  return resolvePreloadFile("main-preload.cjs", baseDir);
}

export function resolveExtensionWindowPreloadPath(baseDir = __dirname): string {
  return resolvePreloadFile("extension-window-preload.cjs", baseDir);
}

export function resolveIconsDir(baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, "icons"),
    path.resolve(baseDir, "..", "icons"),
    path.resolve(baseDir, "..", "..", "icons"),
    path.resolve(baseDir, "..", "..", "..", "icons"),
  ];
  for (const dir of candidates) {
    if (directoryHasIconFiles(dir)) {
      return dir;
    }
  }
  return candidates[0];
}

export function resolvePackageVersion(
  baseDir = __dirname,
  getFallbackVersion: () => string | null = readElectronAppVersion,
): string {
  try {
    const versionFile = path.resolve(baseDir, "shell-version.json");
    const parsed = JSON.parse(fs.readFileSync(versionFile, "utf8")) as {
      appVersion?: unknown;
    };
    if (typeof parsed.appVersion === "string" && parsed.appVersion.trim()) {
      return parsed.appVersion.trim();
    }
  } catch {
    // Fall through to development package.json lookup.
  }

  const candidates = [
    path.resolve(baseDir, "..", "package.json"),
    path.resolve(baseDir, "..", "..", "package.json"),
    path.resolve(baseDir, "..", "..", "..", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      const pkgName = typeof parsed.name === "string" ? parsed.name.trim() : "";
      if (IGNORED_SKELETON_PACKAGE_NAMES.has(pkgName) || pkgName !== DESKTOP_SHELL_PACKAGE_NAME) {
        continue;
      }
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return getFallbackVersion() || "0.0.0";
}

export function buildUserAgent(
  version: string,
  platform: NodeJS.Platform,
  chromeVersion = process.versions.chrome || "136.0.0.0",
): string {
  const platformToken =
    platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : platform === "win32"
        ? "Windows NT 10.0; Win64; x64"
        : "X11; Linux x86_64";
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36 CodexHostShell/${version}`;
}

export function platformNameForUi(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return platform;
}

export function sanitizeHomeMetaField(value: string | null, maxLen: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return Array.from(trimmed).slice(0, maxLen).join("");
}
