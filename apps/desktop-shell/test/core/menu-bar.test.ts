import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MenuBarIconController, persistMenuBarIconVisible } from "../../src/main/core/menu-bar.js";
import { DEFAULT_MENU_BAR_ICON_VISIBLE, SHELL_MENU_BAR_FILE } from "../../src/shared/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-menu-bar-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MenuBarIconController", () => {
  it("defaults to a visible menu bar icon when the file is missing or corrupt", () => {
    const dataDir = makeTempDir();
    const missing = MenuBarIconController.load(dataDir);
    expect(missing.getVisible()).toBe(DEFAULT_MENU_BAR_ICON_VISIBLE);
    expect(missing.getState()).toEqual({ visible: true, revision: 0 });

    fs.writeFileSync(path.join(dataDir, SHELL_MENU_BAR_FILE), "{not json");
    expect(MenuBarIconController.load(dataDir).getVisible()).toBe(true);

    fs.writeFileSync(path.join(dataDir, SHELL_MENU_BAR_FILE), JSON.stringify({ visible: "no" }));
    expect(MenuBarIconController.load(dataDir).getVisible()).toBe(true);
  });

  it("commits, bumps the revision, persists, and reloads the hidden state", () => {
    const dataDir = makeTempDir();
    const controller = MenuBarIconController.load(dataDir);

    expect(controller.commit(true)).toEqual({
      state: { visible: true, revision: 0 },
      changed: false,
    });

    const hidden = controller.commit(false);
    expect(hidden).toEqual({ state: { visible: false, revision: 1 }, changed: true });
    controller.persistIfChanged(dataDir);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(dataDir, SHELL_MENU_BAR_FILE), "utf8"),
    ) as { visible: boolean };
    expect(persisted).toEqual({ visible: false });
    expect(MenuBarIconController.load(dataDir).getVisible()).toBe(false);
  });

  it("writes atomically and tolerates persistence failures", () => {
    const dataDir = makeTempDir();
    const file = persistMenuBarIconVisible(dataDir, false);
    expect(file).toBe(path.join(dataDir, SHELL_MENU_BAR_FILE));
    expect(fs.readdirSync(dataDir)).toEqual([SHELL_MENU_BAR_FILE]);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const controller = MenuBarIconController.load(dataDir);
    controller.commit(true);
    const blockingFile = path.join(dataDir, "blocked");
    fs.writeFileSync(blockingFile, "x");
    expect(() => controller.persistIfChanged(blockingFile)).not.toThrow();
    expect(errorSpy).toHaveBeenCalled();
  });
});
