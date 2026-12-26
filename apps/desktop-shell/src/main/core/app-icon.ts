import fs from "node:fs";
import path from "node:path";

import {
  APP_ICON_PRESETS,
  DEFAULT_APP_ICON,
  DEFAULT_MENU_BAR_ICON_STYLE,
  MENU_BAR_ICON_STYLES,
  SHELL_APP_ICON_FILE,
  type AppIconPreset,
  type AppIconStatePayload,
  type MenuBarIconStyle,
} from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";

const VALID_APP_ICONS = new Set<string>(APP_ICON_PRESETS);
const VALID_MENU_BAR_STYLES = new Set<string>(MENU_BAR_ICON_STYLES);

export function normalizeAppIcon(value: unknown): AppIconPreset {
  if (typeof value !== "string") return DEFAULT_APP_ICON;
  const trimmed = value.trim().toLowerCase();
  return VALID_APP_ICONS.has(trimmed) ? (trimmed as AppIconPreset) : DEFAULT_APP_ICON;
}

export function normalizeMenuBarIconStyle(value: unknown): MenuBarIconStyle {
  if (typeof value !== "string") return DEFAULT_MENU_BAR_ICON_STYLE;
  const trimmed = value.trim().toLowerCase();
  return VALID_MENU_BAR_STYLES.has(trimmed)
    ? (trimmed as MenuBarIconStyle)
    : DEFAULT_MENU_BAR_ICON_STYLE;
}

export function resolveDockIconFilename(icon: AppIconPreset): string {
  switch (icon) {
    case "otter-white":
      return "dock-otter-white.png";
    case "otter-wave":
      return "dock-otter-wave.png";
    case "otter-midnight":
      return "dock-otter-midnight.png";
    default:
      return "dock.png";
  }
}

export function resolveTrayIconFilename(
  icon: AppIconPreset,
  isMac: boolean,
  menuBarStyle: MenuBarIconStyle = DEFAULT_MENU_BAR_ICON_STYLE,
): string {
  if (isMac && menuBarStyle !== "color") {
    return icon === "obsidian" ? "tray-macos.png" : "tray-macos-otter.png";
  }
  switch (icon) {
    case "otter-white":
      return "tray-otter-white.png";
    case "otter-wave":
      return "tray-otter-wave.png";
    case "otter-midnight":
      return "tray-otter-midnight.png";
    default:
      return "tray.png";
  }
}

export function persistAppIcon(
  dataDir: string,
  icon: AppIconPreset,
  menuBarStyle: MenuBarIconStyle = DEFAULT_MENU_BAR_ICON_STYLE,
): string {
  const filePath = path.join(dataDir, SHELL_APP_ICON_FILE);
  writeJsonAtomicSync(filePath, { icon, menuBarStyle }, 0o600);
  return filePath;
}

export class AppIconController {
  private icon: AppIconPreset;
  private menuBarStyle: MenuBarIconStyle;
  private revision = 0;
  private lastPersisted: { icon: AppIconPreset; menuBarStyle: MenuBarIconStyle } | null;

  private constructor(
    icon: AppIconPreset,
    menuBarStyle: MenuBarIconStyle,
    persisted: { icon: AppIconPreset; menuBarStyle: MenuBarIconStyle } | null,
  ) {
    this.icon = icon;
    this.menuBarStyle = menuBarStyle;
    this.lastPersisted = persisted;
  }

  static load(dataDir: string): AppIconController {
    const filePath = path.join(dataDir, SHELL_APP_ICON_FILE);
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        icon?: unknown;
        menuBarStyle?: unknown;
      };
      if (typeof raw?.icon === "string" || typeof raw?.menuBarStyle === "string") {
        const icon = normalizeAppIcon(raw.icon);
        const menuBarStyle = normalizeMenuBarIconStyle(raw.menuBarStyle);
        return new AppIconController(icon, menuBarStyle, { icon, menuBarStyle });
      }
    } catch {
      // ignore missing or corrupt file
    }
    return new AppIconController(DEFAULT_APP_ICON, DEFAULT_MENU_BAR_ICON_STYLE, {
      icon: DEFAULT_APP_ICON,
      menuBarStyle: DEFAULT_MENU_BAR_ICON_STYLE,
    });
  }

  getState(): AppIconStatePayload {
    return {
      icon: this.icon,
      menuBarStyle: this.menuBarStyle,
      revision: this.revision,
    };
  }

  getIcon(): AppIconPreset {
    return this.icon;
  }

  getMenuBarStyle(): MenuBarIconStyle {
    return this.menuBarStyle;
  }

  commit(
    icon: AppIconPreset,
    menuBarStyle: MenuBarIconStyle = this.menuBarStyle,
  ): { state: AppIconStatePayload; changed: boolean } {
    const nextIcon = normalizeAppIcon(icon);
    const nextStyle = normalizeMenuBarIconStyle(menuBarStyle);
    if (nextIcon === this.icon && nextStyle === this.menuBarStyle) {
      return { state: this.getState(), changed: false };
    }
    this.icon = nextIcon;
    this.menuBarStyle = nextStyle;
    this.revision += 1;
    return { state: this.getState(), changed: true };
  }

  persistIfChanged(dataDir: string): void {
    if (
      this.lastPersisted?.icon === this.icon &&
      this.lastPersisted?.menuBarStyle === this.menuBarStyle
    ) {
      return;
    }
    try {
      persistAppIcon(dataDir, this.icon, this.menuBarStyle);
      this.lastPersisted = { icon: this.icon, menuBarStyle: this.menuBarStyle };
    } catch (error) {
      console.error("CodexHost: could not save desktop shell app icon setting:", error);
    }
  }
}
