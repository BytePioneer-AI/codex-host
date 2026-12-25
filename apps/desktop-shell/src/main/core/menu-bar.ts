import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_MENU_BAR_ICON_VISIBLE,
  SHELL_MENU_BAR_FILE,
  type MenuBarIconStatePayload,
} from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";

export function persistMenuBarIconVisible(dataDir: string, visible: boolean): string {
  const filePath = path.join(dataDir, SHELL_MENU_BAR_FILE);
  writeJsonAtomicSync(filePath, { visible }, 0o600);
  return filePath;
}

export class MenuBarIconController {
  private visible: boolean;
  private revision = 0;
  private lastPersisted: boolean | null;

  private constructor(visible: boolean, persisted: boolean | null) {
    this.visible = visible;
    this.lastPersisted = persisted;
  }

  static load(dataDir: string): MenuBarIconController {
    const filePath = path.join(dataDir, SHELL_MENU_BAR_FILE);
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as { visible?: unknown };
      if (typeof raw?.visible === "boolean") {
        return new MenuBarIconController(raw.visible, raw.visible);
      }
    } catch {
      // ignore missing or corrupt file
    }
    return new MenuBarIconController(DEFAULT_MENU_BAR_ICON_VISIBLE, DEFAULT_MENU_BAR_ICON_VISIBLE);
  }

  getState(): MenuBarIconStatePayload {
    return {
      visible: this.visible,
      revision: this.revision,
    };
  }

  getVisible(): boolean {
    return this.visible;
  }

  commit(visible: boolean): { state: MenuBarIconStatePayload; changed: boolean } {
    const next = visible === true;
    if (next === this.visible) {
      return { state: this.getState(), changed: false };
    }
    this.visible = next;
    this.revision += 1;
    return { state: this.getState(), changed: true };
  }

  persistIfChanged(dataDir: string): void {
    if (this.lastPersisted === this.visible) {
      return;
    }
    try {
      persistMenuBarIconVisible(dataDir, this.visible);
      this.lastPersisted = this.visible;
    } catch (error) {
      console.error("CodexHost: could not save desktop shell menu bar icon setting:", error);
    }
  }
}
