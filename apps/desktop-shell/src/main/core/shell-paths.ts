import fs from "node:fs";
import path from "node:path";

import { app } from "electron";

export function resolveDefaultUiDir(baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, "..", "..", "ui"),
    path.resolve(baseDir, "..", "ui"),
    path.resolve(baseDir, "ui"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "loading.html"))) {
      return dir;
    }
  }
  return candidates[0];
}

export function resolvePreloadPath(baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, "..", "preload", "main-preload.cjs"),
    path.resolve(baseDir, "preload", "main-preload.cjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function resolvePackageVersion(baseDir = __dirname): string {
  const candidates = [
    path.resolve(baseDir, "..", "..", "package.json"),
    path.resolve(baseDir, "..", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return app.getVersion() || "0.0.0";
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
