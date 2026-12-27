import fs from "node:fs";
import path from "node:path";

import type { ShortcutDetails } from "electron";

import {
  APP_ICON_PRESETS,
  DEFAULT_APP_ICON,
  SHELL_BUNDLE_ID,
  type AppIconPreset,
} from "../../shared/contracts.js";
import type { TrayMenuElectron } from "./tray-menu.js";

function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Explorer takes the group icon from the matching Start menu link ahead of the window icon. */
export function syncWindowsTaskbarIcon(
  { app, shell }: Pick<TrayMenuElectron, "app" | "shell">,
  preset: AppIconPreset,
): boolean {
  if (!app.isPackaged) return false;
  try {
    const exe = app.getPath("exe");
    const shellDir = path.dirname(exe);
    const root = path.resolve(shellDir, "../..");
    if (!samePath(exe, path.join(root, "libexec", "codexhost-shell", "codexhost-shell.exe"))) {
      return false;
    }

    const link = path.join(
      app.getPath("appData"),
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "codexhost.lnk",
    );
    const stat = fs.lstatSync(link, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) return false;
    const shortcut = shell.readShortcutLink(link);
    const launcher = path.join(root, "bin", "codexhost-start.exe");
    if (
      shortcut.appUserModelId !== SHELL_BUNDLE_ID ||
      shortcut.args ||
      (!samePath(shortcut.target, exe) && !samePath(shortcut.target, launcher)) ||
      (shortcut.iconIndex ?? 0) !== 0
    ) {
      return false;
    }

    // Leave user-selected icons alone. Classic inherits the target's embedded icon.
    const icons = path.join(shellDir, "resources", "app", "shell", "icons");
    const iconFor = (name: AppIconPreset) =>
      name === DEFAULT_APP_ICON ? "" : path.join(icons, `${name}.ico`);
    const current = shortcut.icon ?? "";
    const inherited = !current || samePath(current, shortcut.target);
    if (!inherited && !APP_ICON_PRESETS.some((name) => samePath(current, iconFor(name)))) {
      return false;
    }
    const icon = iconFor(preset);
    if (icon ? samePath(current, icon) : inherited) return false;
    if (icon && !fs.lstatSync(icon, { throwIfNoEntry: false })?.isFile()) return false;

    // Electron types require target for creation, but "update" accepts just the changed fields.
    return shell.writeShortcutLink(link, "update", { icon, iconIndex: 0 } as ShortcutDetails);
  } catch {
    // Missing or inaccessible shortcuts must not interrupt startup or tray/window updates.
    return false;
  }
}
