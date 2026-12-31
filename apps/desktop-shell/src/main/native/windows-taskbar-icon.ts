import { randomUUID } from "node:crypto";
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

const PIN_NAME =
  /^\.codexhost-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.lnk$/u;

function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function removePin(pinned: string, expected: fs.BigIntStats): boolean {
  try {
    const file = fs.lstatSync(pinned, { bigint: true });
    if (file.dev !== expected.dev || file.ino !== expected.ino) return false;
    fs.unlinkSync(pinned);
    return true;
  } catch {
    // A sharing violation must not cancel a successful update. Retry on the next sync.
    return false;
  }
}

/** Only a Start menu change requires rebuilding Explorer's taskbar button. */
export function syncWindowsShortcutIcons(
  electron: Pick<TrayMenuElectron, "app" | "shell">,
  preset: AppIconPreset,
): boolean {
  if (!electron.app.isPackaged) return false;
  const taskbarChanged = syncShortcut(electron, preset, "startMenu");
  syncShortcut(electron, preset, "desktop");
  return taskbarChanged;
}

function syncShortcut(
  { app, shell }: Pick<TrayMenuElectron, "app" | "shell">,
  preset: AppIconPreset,
  location: "startMenu" | "desktop",
): boolean {
  try {
    const exe = app.getPath("exe");
    const shellDir = path.dirname(exe);
    const root = path.resolve(shellDir, "../..");
    if (!samePath(exe, path.join(root, "libexec", "codexhost-shell", "codexhost-shell.exe"))) {
      return false;
    }

    const appData = app.getPath("appData");
    const directory =
      location === "desktop"
        ? app.getPath("desktop")
        : path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
    const link = path.join(directory, "CodexHost.lnk");
    const stat = fs.lstatSync(link, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.ino === 0n || stat.nlink > 2n) return false;
    const shortcut = shell.readShortcutLink(link);
    const launcher = path.join(root, "bin", "codexhost-start.exe");
    // The installer leaves the desktop link ungrouped. Only the Start menu entry
    // can be retargeted to the shell by Electron's notification registration.
    const owned =
      location === "desktop"
        ? !shortcut.appUserModelId &&
          samePath(shortcut.target, launcher) &&
          samePath(shortcut.cwd ?? "", root)
        : shortcut.appUserModelId === SHELL_BUNDLE_ID &&
          (samePath(shortcut.target, exe) || samePath(shortcut.target, launcher));
    if (!owned || shortcut.args || (shortcut.iconIndex ?? 0) !== 0) return false;

    // Leave user-selected icons alone. Classic inherits the target's embedded icon.
    const icons = path.join(shellDir, "resources", "app", "shell", "icons");
    const iconFor = (name: AppIconPreset) =>
      name === DEFAULT_APP_ICON ? "" : path.join(icons, `${name}.ico`);
    const current = shortcut.icon ?? "";
    const inherited = !current || samePath(current, shortcut.target);
    if (!inherited && !APP_ICON_PRESETS.some((name) => samePath(current, iconFor(name)))) {
      return false;
    }

    // Recover an interrupted update even when the requested icon is already set.
    // Never remove a second link unless both its generated name and file identity match.
    if (stat.nlink === 2n) {
      const recovered = fs
        .readdirSync(appData)
        .some((name) => PIN_NAME.test(name) && removePin(path.join(appData, name), stat));
      if (!recovered) return false;
    }

    const icon = iconFor(preset);
    if (icon ? samePath(current, icon) : inherited) return false;
    if (icon && !fs.lstatSync(icon, { throwIfNoEntry: false })?.isFile()) return false;

    // Electron reopens the path on update. Pin the verified file outside the shortcut folder
    // so an installer replacing the entry cannot redirect the write to its new shortcut.
    const pinned = path.join(appData, `.codexhost-${randomUUID()}.lnk`);
    const matchesPinnedFile = (file: fs.BigIntStats) =>
      file.dev === stat.dev && file.ino === stat.ino && file.nlink === 2n;
    fs.linkSync(link, pinned);
    let file = stat;
    try {
      file = fs.lstatSync(pinned, { bigint: true });
      if (!matchesPinnedFile(file) || file.size !== stat.size || file.mtimeNs !== stat.mtimeNs) {
        return false;
      }

      // Electron types require target for creation, but "update" accepts just the changed fields.
      const update = { icon, iconIndex: 0 } as ShortcutDetails;
      if (!shell.writeShortcutLink(pinned, "update", update)) return false;
      return matchesPinnedFile(fs.lstatSync(link, { bigint: true }));
    } finally {
      removePin(pinned, file);
    }
  } catch {
    // Missing or inaccessible shortcuts must not interrupt startup or tray/window updates.
    return false;
  }
}
