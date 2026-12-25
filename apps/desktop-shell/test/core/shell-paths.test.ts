import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  resolveDefaultUiDir,
  resolveExtensionWindowPreloadPath,
  resolveIconsDir,
  resolvePackageVersion,
  resolvePreloadPath,
} from "../../src/main/core/shell-paths.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "codexhost-paths-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("shell-paths packaged & development layout resolution", () => {
  it("resolves packaged installer Resources/app/shell assets and version without reading runtime skeleton package.json", () => {
    const root = makeTempDir();
    const appDir = path.join(root, "Resources", "app");
    const shellDir = path.join(appDir, "shell");

    writeFile(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "codexhost-electron-runtime", version: "45.8.2-1" }),
    );
    writeFile(path.join(appDir, "bootstrap.cjs"), "// bootstrap");
    writeFile(path.join(shellDir, "main.cjs"), "// main");
    writeFile(path.join(shellDir, "shell-version.json"), JSON.stringify({ appVersion: "0.57.0" }));
    writeFile(path.join(shellDir, "preload", "main-preload.cjs"), "// main preload");
    writeFile(path.join(shellDir, "preload", "extension-window-preload.cjs"), "// ext preload");
    writeFile(path.join(shellDir, "ui", "loading.html"), "<!doctype html>");
    writeFile(path.join(shellDir, "icons", "trayTemplate.png"), "png-bytes");

    expect(resolvePackageVersion(shellDir, () => "45.8.2")).toBe("0.57.0");
    expect(resolvePreloadPath(shellDir)).toBe(path.join(shellDir, "preload", "main-preload.cjs"));
    expect(resolveExtensionWindowPreloadPath(shellDir)).toBe(
      path.join(shellDir, "preload", "extension-window-preload.cjs"),
    );
    expect(resolveIconsDir(shellDir)).toBe(path.join(shellDir, "icons"));
    expect(resolveDefaultUiDir(shellDir)).toBe(path.join(shellDir, "ui"));

    // Even when shell-version.json is missing, must skip codexhost-electron-runtime package.json
    fs.unlinkSync(path.join(shellDir, "shell-version.json"));
    expect(resolvePackageVersion(shellDir, () => "0.57.0-fallback")).toBe("0.57.0-fallback");
    expect(resolvePackageVersion(shellDir, () => null)).toBe("0.0.0");
  });

  it("resolves npm packaged layout under app/desktop-shell", () => {
    const root = makeTempDir();
    const shellDir = path.join(root, "app", "desktop-shell");

    writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "codexhost-wrapper", version: "9.9.9" }),
    );
    writeFile(path.join(shellDir, "main.cjs"), "// main");
    writeFile(path.join(shellDir, "shell-version.json"), JSON.stringify({ appVersion: "0.58.1" }));
    writeFile(path.join(shellDir, "preload", "main-preload.cjs"), "// main preload");
    writeFile(path.join(shellDir, "preload", "extension-window-preload.cjs"), "// ext preload");
    writeFile(path.join(shellDir, "icons", "tray.png"), "png-bytes");
    writeFile(path.join(shellDir, "icons", "icon.ico"), "ico-bytes");

    expect(resolvePackageVersion(shellDir, () => null)).toBe("0.58.1");
    expect(resolveExtensionWindowPreloadPath(shellDir)).toBe(
      path.join(shellDir, "preload", "extension-window-preload.cjs"),
    );
    expect(resolveIconsDir(shellDir)).toBe(path.join(shellDir, "icons"));
  });

  it("resolves development dist/main layout and ignores empty sibling icons directory", () => {
    const root = makeTempDir();
    const distMainDir = path.join(root, "dist", "main");

    writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@codexhost/desktop-shell", version: "0.59.0-dev" }),
    );
    writeFile(path.join(distMainDir, "main.cjs"), "// dev main");
    fs.mkdirSync(path.join(distMainDir, "icons"), { recursive: true });
    writeFile(path.join(root, "dist", "preload", "main-preload.cjs"), "// dev main preload");
    writeFile(
      path.join(root, "dist", "preload", "extension-window-preload.cjs"),
      "// dev ext preload",
    );
    writeFile(path.join(root, "icons", "tray-macos.png"), "png-bytes");
    writeFile(path.join(root, "ui", "loading.html"), "<!doctype html>");

    expect(resolvePackageVersion(distMainDir, () => null)).toBe("0.59.0-dev");
    expect(resolvePreloadPath(distMainDir)).toBe(
      path.join(root, "dist", "preload", "main-preload.cjs"),
    );
    expect(resolveExtensionWindowPreloadPath(distMainDir)).toBe(
      path.join(root, "dist", "preload", "extension-window-preload.cjs"),
    );
    expect(resolveIconsDir(distMainDir)).toBe(path.join(root, "icons"));
    expect(resolveDefaultUiDir(distMainDir)).toBe(path.join(root, "ui"));
  });
});
