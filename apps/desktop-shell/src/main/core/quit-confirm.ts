import fs from "node:fs";
import path from "node:path";

import { DEFAULT_WARN_BEFORE_QUIT, SHELL_QUIT_CONFIRM_FILE } from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";

export const QUIT_CONFIRM_WINDOW_MS = 2_000;

export interface QuitConfirmHud {
  show(): void;
  hide(options?: { immediate?: boolean }): void;
  dispose(): void;
}

export interface QuitRequestContext {
  triggeredByAccelerator: boolean;
  platform?: NodeJS.Platform;
}

export type QuitRequestOutcome = "armed" | "quit";

export interface QuitConfirmControllerOptions {
  enabled?: boolean;
  windowMs?: number;
  hud?: QuitConfirmHud;
  onQuit: () => void;
  onEnabledChange?: (enabled: boolean) => void;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

/**
 * Reads the persisted macOS double-⌘Q confirmation preference from `dataDir`,
 * falling back to `DEFAULT_WARN_BEFORE_QUIT` (`true`) when missing or corrupt.
 */
export function readWarnBeforeQuit(dataDir: string): boolean {
  const filePath = path.join(dataDir, SHELL_QUIT_CONFIRM_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      warnBeforeQuit?: unknown;
    };
    if (typeof raw?.warnBeforeQuit === "boolean") {
      return raw.warnBeforeQuit;
    }
  } catch {
    // Missing or corrupt preference file falls back to the default.
  }
  return DEFAULT_WARN_BEFORE_QUIT;
}

/**
 * Atomically writes the macOS double-⌘Q confirmation preference under `dataDir`.
 */
export function persistWarnBeforeQuit(dataDir: string, warnBeforeQuit: boolean): string {
  const filePath = path.join(dataDir, SHELL_QUIT_CONFIRM_FILE);
  writeJsonAtomicSync(filePath, { warnBeforeQuit: warnBeforeQuit === true }, 0o600);
  return filePath;
}

/**
 * Persists `warnBeforeQuit` without throwing so menu toggles never crash on I/O errors.
 */
export function saveWarnBeforeQuitSafe(dataDir: string, warnBeforeQuit: boolean): boolean {
  try {
    persistWarnBeforeQuit(dataDir, warnBeforeQuit);
    return true;
  } catch (error) {
    console.error("CodexHost: could not save warn-before-quit setting:", error);
    return false;
  }
}

/**
 * State machine for macOS double-⌘Q quit confirmation.
 *
 * Only keyboard-accelerator quit requests on macOS arm the 2-second confirmation
 * window; menu clicks, tray/Dock exits, disabled preference, and non-macOS
 * platforms proceed straight to `onQuit`.
 */
export class QuitConfirmController {
  private enabled: boolean;
  private readonly windowMs: number;
  private readonly hud: QuitConfirmHud | undefined;
  private readonly onQuit: () => void;
  private readonly onEnabledChange: ((enabled: boolean) => void) | undefined;
  private readonly schedule: (callback: () => void, delayMs: number) => () => void;

  private armed = false;
  private cancelTimer: (() => void) | null = null;
  private stopping = false;
  private disposed = false;

  constructor(options: QuitConfirmControllerOptions) {
    this.enabled = options.enabled ?? DEFAULT_WARN_BEFORE_QUIT;
    this.windowMs =
      typeof options.windowMs === "number" &&
      Number.isFinite(options.windowMs) &&
      options.windowMs > 0
        ? options.windowMs
        : QUIT_CONFIRM_WINDOW_MS;
    this.hud = options.hud;
    this.onQuit = options.onQuit;
    this.onEnabledChange = options.onEnabledChange;
    this.schedule = options.schedule ?? defaultSchedule;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  setEnabled(next: boolean): boolean {
    const value = next === true;
    if (value === this.enabled) {
      return false;
    }
    this.enabled = value;
    if (!value) {
      this.cancel();
    }
    this.onEnabledChange?.(value);
    return true;
  }

  requestQuit(context: QuitRequestContext): QuitRequestOutcome {
    if (this.disposed || this.stopping) {
      return "quit";
    }
    const platform = context.platform ?? process.platform;
    if (platform !== "darwin" || !this.enabled || !context.triggeredByAccelerator) {
      this.cancel();
      this.onQuit();
      return "quit";
    }

    if (this.armed) {
      this.cancel();
      this.onQuit();
      return "quit";
    }

    this.armed = true;
    this.clearTimer();
    this.cancelTimer = this.schedule(() => {
      this.armed = false;
      this.cancelTimer = null;
      this.safeHide(false);
    }, this.windowMs);
    this.safeShow();
    return "armed";
  }

  /** Enters terminal shutdown state so later ⌘Q presses cannot re-arm or show the HUD. */
  beginStopping(): void {
    if (this.stopping || this.disposed) {
      return;
    }
    this.stopping = true;
    this.cancel();
  }

  cancel(): void {
    this.clearTimer();
    this.armed = false;
    this.safeHide(true);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearTimer();
    this.armed = false;
    try {
      this.hud?.dispose();
    } catch {
      // Ignore HUD teardown failures during shutdown.
    }
  }

  private clearTimer(): void {
    if (this.cancelTimer) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
  }

  private safeShow(): void {
    try {
      this.hud?.show();
    } catch {
      // Never let HUD rendering errors block the quit confirmation flow.
    }
  }

  private safeHide(immediate: boolean): void {
    try {
      this.hud?.hide({ immediate });
    } catch {
      // Ignore HUD hide failures.
    }
  }
}
