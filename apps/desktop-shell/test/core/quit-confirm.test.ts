import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  QUIT_CONFIRM_WINDOW_MS,
  QuitConfirmController,
  persistWarnBeforeQuit,
  readWarnBeforeQuit,
  saveWarnBeforeQuitSafe,
  type QuitConfirmHud,
} from "../../src/main/core/quit-confirm.js";
import { DEFAULT_WARN_BEFORE_QUIT, SHELL_QUIT_CONFIRM_FILE } from "../../src/shared/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-quit-confirm-"));
  tempDirs.push(dir);
  return dir;
}

function createMockHud(): QuitConfirmHud & {
  show: ReturnType<typeof vi.fn<() => void>>;
  hide: ReturnType<typeof vi.fn<(options?: { immediate?: boolean }) => void>>;
  dispose: ReturnType<typeof vi.fn<() => void>>;
} {
  return {
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("warnBeforeQuit persistence", () => {
  it("defaults to true when the preference file is missing, corrupt, or invalid", () => {
    const dataDir = makeTempDir();
    expect(readWarnBeforeQuit(dataDir)).toBe(DEFAULT_WARN_BEFORE_QUIT);
    expect(readWarnBeforeQuit(dataDir)).toBe(true);

    fs.writeFileSync(path.join(dataDir, SHELL_QUIT_CONFIRM_FILE), "{broken json");
    expect(readWarnBeforeQuit(dataDir)).toBe(true);

    fs.writeFileSync(
      path.join(dataDir, SHELL_QUIT_CONFIRM_FILE),
      JSON.stringify({ warnBeforeQuit: "false" }),
    );
    expect(readWarnBeforeQuit(dataDir)).toBe(true);
  });

  it("persists and reloads boolean values atomically", () => {
    const dataDir = makeTempDir();
    const file = persistWarnBeforeQuit(dataDir, false);
    expect(file).toBe(path.join(dataDir, SHELL_QUIT_CONFIRM_FILE));
    expect(fs.readdirSync(dataDir)).toEqual([SHELL_QUIT_CONFIRM_FILE]);
    expect(readWarnBeforeQuit(dataDir)).toBe(false);

    persistWarnBeforeQuit(dataDir, true);
    expect(readWarnBeforeQuit(dataDir)).toBe(true);
  });

  it("tolerates persistence I/O errors in saveWarnBeforeQuitSafe", () => {
    const dataDir = makeTempDir();
    const blockingFile = path.join(dataDir, "not-a-dir");
    fs.writeFileSync(blockingFile, "x");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(saveWarnBeforeQuitSafe(blockingFile, false)).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe("QuitConfirmController", () => {
  it("arms on first macOS ⌘Q press and quits immediately on second press within 2 seconds", () => {
    vi.useFakeTimers();
    const hud = createMockHud();
    const onQuit = vi.fn();
    const controller = new QuitConfirmController({ hud, onQuit });

    expect(controller.isEnabled).toBe(true);
    expect(controller.isArmed).toBe(false);

    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "armed",
    );
    expect(controller.isArmed).toBe(true);
    expect(hud.show).toHaveBeenCalledTimes(1);
    expect(onQuit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(controller.isArmed).toBe(true);

    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "quit",
    );
    expect(controller.isArmed).toBe(false);
    expect(hud.hide).toHaveBeenCalledWith({ immediate: true });
    expect(onQuit).toHaveBeenCalledTimes(1);

    // The cancelled timer must not fire another hide after quitting.
    hud.hide.mockClear();
    vi.advanceTimersByTime(QUIT_CONFIRM_WINDOW_MS);
    expect(hud.hide).not.toHaveBeenCalled();
  });

  it("fades out HUD and resets armed state after the 2-second window expires", () => {
    vi.useFakeTimers();
    const hud = createMockHud();
    const onQuit = vi.fn();
    const controller = new QuitConfirmController({ hud, onQuit });

    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "armed",
    );
    vi.advanceTimersByTime(QUIT_CONFIRM_WINDOW_MS);

    expect(controller.isArmed).toBe(false);
    expect(hud.hide).toHaveBeenCalledWith({ immediate: false });
    expect(onQuit).not.toHaveBeenCalled();

    // Next ⌘Q arms again instead of quitting.
    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "armed",
    );
    expect(hud.show).toHaveBeenCalledTimes(2);
    expect(onQuit).not.toHaveBeenCalled();
  });

  it("quits in one step for mouse menu click, tray quit, disabled toggle, or non-macOS", () => {
    vi.useFakeTimers();
    const hud = createMockHud();
    const onQuit = vi.fn();
    const onEnabledChange = vi.fn();
    const controller = new QuitConfirmController({ hud, onQuit, onEnabledChange });

    // Even if armed by ⌘Q, a non-accelerator quit (menu click / tray) hides HUD and quits immediately.
    controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" });
    expect(controller.isArmed).toBe(true);
    expect(controller.requestQuit({ triggeredByAccelerator: false, platform: "darwin" })).toBe(
      "quit",
    );
    expect(controller.isArmed).toBe(false);
    expect(hud.hide).toHaveBeenCalledWith({ immediate: true });
    expect(onQuit).toHaveBeenCalledTimes(1);

    // Non-macOS always quits immediately even when triggered by accelerator.
    for (const platform of ["win32", "linux"] as const) {
      expect(controller.requestQuit({ triggeredByAccelerator: true, platform })).toBe("quit");
    }
    expect(onQuit).toHaveBeenCalledTimes(3);
    expect(hud.show).toHaveBeenCalledTimes(1);

    // Turning off warnBeforeQuit disarms an active prompt and allows single ⌘Q quit.
    controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" });
    expect(controller.isArmed).toBe(true);
    expect(controller.setEnabled(false)).toBe(true);
    expect(controller.setEnabled(false)).toBe(false);
    expect(onEnabledChange).toHaveBeenCalledWith(false);
    expect(controller.isArmed).toBe(false);
    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "quit",
    );
    expect(onQuit).toHaveBeenCalledTimes(4);
  });

  it("enters terminal stopping state on beginStopping() without re-arming HUD", () => {
    vi.useFakeTimers();
    const hud = createMockHud();
    const onQuit = vi.fn();
    const controller = new QuitConfirmController({ hud, onQuit });

    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "armed",
    );
    expect(controller.isArmed).toBe(true);

    controller.beginStopping();
    controller.beginStopping(); // idempotent
    expect(controller.isArmed).toBe(false);
    expect(hud.hide).toHaveBeenCalledTimes(1);
    expect(hud.hide).toHaveBeenCalledWith({ immediate: true });
    expect(hud.dispose).not.toHaveBeenCalled();

    // The cancelled timer must not fire another hide after stopping starts.
    hud.hide.mockClear();
    vi.advanceTimersByTime(QUIT_CONFIRM_WINDOW_MS);
    expect(hud.hide).not.toHaveBeenCalled();

    // Pressing ⌘Q while shutdown is in progress never re-arms or shows the HUD.
    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "quit",
    );
    expect(controller.isArmed).toBe(false);
    expect(hud.show).toHaveBeenCalledTimes(1);
    expect(onQuit).not.toHaveBeenCalled();

    // Final teardown still disposes the HUD once.
    controller.dispose();
    expect(hud.dispose).toHaveBeenCalledTimes(1);
  });

  it("clears pending timers and disposes HUD on dispose()", () => {
    vi.useFakeTimers();
    const hud = createMockHud();
    const onQuit = vi.fn();
    const controller = new QuitConfirmController({ hud, onQuit });

    controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" });
    expect(controller.isArmed).toBe(true);

    controller.dispose();
    controller.dispose(); // idempotent
    expect(controller.isArmed).toBe(false);
    expect(hud.dispose).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(QUIT_CONFIRM_WINDOW_MS);
    expect(hud.hide).not.toHaveBeenCalled();

    // Post-dispose quit requests never resurrect the HUD.
    expect(controller.requestQuit({ triggeredByAccelerator: true, platform: "darwin" })).toBe(
      "quit",
    );
    expect(hud.show).toHaveBeenCalledTimes(1);
    expect(onQuit).not.toHaveBeenCalled();
  });
});
