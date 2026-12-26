import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AppIconController,
  normalizeAppIcon,
  normalizeMenuBarIconStyle,
  resolveDockIconFilename,
  resolveTrayIconFilename,
} from "../../src/main/core/app-icon.js";
import {
  DEFAULT_APP_ICON,
  DEFAULT_MENU_BAR_ICON_STYLE,
  SHELL_APP_ICON_FILE,
} from "../../src/shared/contracts.js";

describe("desktop-shell app icon controller", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes valid presets and maps dock and platform tray filenames", () => {
    expect(normalizeAppIcon("otter-wave")).toBe("otter-wave");
    expect(normalizeAppIcon(" OTTER-MIDNIGHT ")).toBe("otter-midnight");
    expect(normalizeAppIcon("bogus")).toBe(DEFAULT_APP_ICON);

    expect(resolveDockIconFilename("obsidian")).toBe("dock.png");
    expect(resolveDockIconFilename("otter-white")).toBe("dock-otter-white.png");
    expect(resolveDockIconFilename("otter-wave")).toBe("dock-otter-wave.png");
    expect(resolveDockIconFilename("otter-midnight")).toBe("dock-otter-midnight.png");

    // macOS uses monochrome template silhouettes grouped by species (C vs otter), unless color mode is chosen
    expect(resolveTrayIconFilename("obsidian", true, "auto")).toBe("tray-macos.png");
    expect(resolveTrayIconFilename("otter-white", true, "auto")).toBe("tray-macos-otter.png");
    expect(resolveTrayIconFilename("otter-wave", true, "white")).toBe("tray-macos-otter.png");
    expect(resolveTrayIconFilename("otter-midnight", true, "black")).toBe("tray-macos-otter.png");
    expect(resolveTrayIconFilename("otter-wave", true, "color")).toBe("tray-otter-wave.png");
    expect(resolveTrayIconFilename("obsidian", true, "color")).toBe("tray.png");
    expect(normalizeMenuBarIconStyle(" COLOR ")).toBe("color");
    expect(normalizeMenuBarIconStyle("invalid")).toBe(DEFAULT_MENU_BAR_ICON_STYLE);

    // Non-macOS uses per-variant tray icons
    expect(resolveTrayIconFilename("obsidian", false)).toBe("tray.png");
    expect(resolveTrayIconFilename("otter-white", false)).toBe("tray-otter-white.png");
    expect(resolveTrayIconFilename("otter-wave", false)).toBe("tray-otter-wave.png");
    expect(resolveTrayIconFilename("otter-midnight", false)).toBe("tray-otter-midnight.png");
  });

  it("persists and reloads the selected app icon preset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-app-icon-"));
    tempDirs.push(dir);

    const initial = AppIconController.load(dir);
    expect(initial.getIcon()).toBe(DEFAULT_APP_ICON);

    const changed = initial.commit("otter-wave", "color");
    expect(changed.changed).toBe(true);
    expect(changed.state.icon).toBe("otter-wave");
    expect(changed.state.menuBarStyle).toBe("color");
    expect(changed.state.revision).toBe(1);
    initial.persistIfChanged(dir);

    const saved = JSON.parse(fs.readFileSync(path.join(dir, SHELL_APP_ICON_FILE), "utf8"));
    expect(saved).toEqual({ icon: "otter-wave", menuBarStyle: "color" });

    const reloaded = AppIconController.load(dir);
    expect(reloaded.getIcon()).toBe("otter-wave");
    expect(reloaded.getMenuBarStyle()).toBe("color");
  });
});
