import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AppIconController,
  isMacOsTemplateMenuBarIcon,
  normalizeAppIcon,
  normalizeMenuBarIcon,
  resolveDockIconFilename,
  resolveEffectiveMenuBarIcon,
  resolveTrayIconFilename,
} from "../../src/main/core/app-icon.js";
import {
  DEFAULT_APP_ICON,
  DEFAULT_MENU_BAR_ICON,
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

    // macOS menu bar: Classic uses native monochrome template C, while Otter shows full-color original
    expect(resolveTrayIconFilename("obsidian", true, "follow")).toBe("tray-macos.png");
    expect(isMacOsTemplateMenuBarIcon("obsidian", "follow")).toBe(true);
    expect(resolveTrayIconFilename("otter-wave", true, "follow")).toBe("tray-otter-wave.png");
    expect(isMacOsTemplateMenuBarIcon("otter-wave", "follow")).toBe(false);
    expect(resolveTrayIconFilename("otter-midnight", true, "obsidian")).toBe("tray-macos.png");
    expect(isMacOsTemplateMenuBarIcon("otter-midnight", "obsidian")).toBe(true);
    expect(resolveTrayIconFilename("obsidian", true, "otter")).toBe("tray-otter-white.png");
    expect(isMacOsTemplateMenuBarIcon("obsidian", "otter")).toBe(false);
    expect(resolveEffectiveMenuBarIcon("otter-wave", "otter")).toBe("otter-white");
    expect(normalizeMenuBarIcon(" OBSIDIAN ")).toBe("obsidian");
    expect(normalizeMenuBarIcon("invalid")).toBe(DEFAULT_MENU_BAR_ICON);

    // Non-macOS uses per-variant tray icons
    expect(resolveTrayIconFilename("obsidian", false, "follow")).toBe("tray.png");
    expect(resolveTrayIconFilename("otter-white", false, "follow")).toBe("tray-otter-white.png");
    expect(resolveTrayIconFilename("otter-wave", false, "follow")).toBe("tray-otter-wave.png");
    expect(resolveTrayIconFilename("otter-midnight", false, "obsidian")).toBe("tray.png");
    expect(resolveTrayIconFilename("obsidian", false, "otter")).toBe("tray-otter-white.png");
  });

  it("persists and reloads the selected app icon and menu bar icon presets", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-app-icon-"));
    tempDirs.push(dir);

    const initial = AppIconController.load(dir);
    expect(initial.getIcon()).toBe(DEFAULT_APP_ICON);
    expect(initial.getMenuBarIcon()).toBe(DEFAULT_MENU_BAR_ICON);

    const changed = initial.commit("otter-wave", "obsidian");
    expect(changed.changed).toBe(true);
    expect(changed.state.icon).toBe("otter-wave");
    expect(changed.state.menuBarIcon).toBe("obsidian");
    expect(changed.state.revision).toBe(1);
    initial.persistIfChanged(dir);

    const saved = JSON.parse(fs.readFileSync(path.join(dir, SHELL_APP_ICON_FILE), "utf8"));
    expect(saved).toEqual({ icon: "otter-wave", menuBarIcon: "obsidian" });

    const reloaded = AppIconController.load(dir);
    expect(reloaded.getIcon()).toBe("otter-wave");
    expect(reloaded.getMenuBarIcon()).toBe("obsidian");
  });
});
