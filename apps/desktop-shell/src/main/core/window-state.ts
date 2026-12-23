import fs from "node:fs";
import path from "node:path";

import { SHELL_WINDOW_STATE_FILE } from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";

const MIN_WIDTH = 400;
const MIN_HEIGHT = 320;
const MAX_DIMENSION = 20_000;
const MAX_COORDINATE = 100_000;
export const WINDOW_STATE_DEBOUNCE_MS = 300;

export interface WindowBoundsState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maximized: boolean;
  fullscreen: boolean;
}

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function defaultWindowBoundsState(): WindowBoundsState {
  return {
    maximized: false,
    fullscreen: false,
  };
}

export function getValidBounds(state: WindowBoundsState): RectBounds | null {
  const { x, y, width, height } = state;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  const rx = Math.round(x);
  const ry = Math.round(y);
  const rw = Math.round(width);
  const rh = Math.round(height);
  if (
    rx < -MAX_COORDINATE ||
    rx > MAX_COORDINATE ||
    ry < -MAX_COORDINATE ||
    ry > MAX_COORDINATE ||
    rw < MIN_WIDTH ||
    rw > MAX_DIMENSION ||
    rh < MIN_HEIGHT ||
    rh > MAX_DIMENSION
  ) {
    return null;
  }
  return { x: rx, y: ry, width: rw, height: rh };
}

/**
 * Keeps saved coordinates if any portion overlaps an available display work area.
 * If the saved display is disconnected, relocates to the primary work area origin.
 */
export function restoreWindowPosition(
  bounds: RectBounds,
  workAreas: readonly RectBounds[],
): { x: number; y: number } | null {
  let fallback: { x: number; y: number } | null = null;
  for (const area of workAreas) {
    if (
      bounds.x < area.x + area.width &&
      bounds.y < area.y + area.height &&
      bounds.x + bounds.width > area.x &&
      bounds.y + bounds.height > area.y
    ) {
      return { x: bounds.x, y: bounds.y };
    }
    if (fallback === null) {
      fallback = { x: area.x, y: area.y };
    }
  }
  return fallback;
}

function statesEqual(a: WindowBoundsState, b: WindowBoundsState): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.maximized === b.maximized &&
    a.fullscreen === b.fullscreen
  );
}

function parseSavedState(raw: unknown): WindowBoundsState {
  if (!raw || typeof raw !== "object") {
    return defaultWindowBoundsState();
  }
  const obj = raw as Record<string, unknown>;
  const result: WindowBoundsState = {
    maximized: Boolean(obj.maximized),
    fullscreen: Boolean(obj.fullscreen),
  };
  if (typeof obj.x === "number" && Number.isFinite(obj.x)) {
    result.x = Math.round(obj.x);
  }
  if (typeof obj.y === "number" && Number.isFinite(obj.y)) {
    result.y = Math.round(obj.y);
  }
  if (typeof obj.width === "number" && Number.isFinite(obj.width)) {
    result.width = Math.round(obj.width);
  }
  if (typeof obj.height === "number" && Number.isFinite(obj.height)) {
    result.height = Math.round(obj.height);
  }
  return result;
}

export interface WindowGeometryAdapter {
  isMinimized(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getBounds(): RectBounds;
  setPosition(x: number, y: number): void;
  setSize(width: number, height: number): void;
  maximize(): void;
  setFullScreen(flag: boolean): void;
}

export class WindowStateStore {
  private readonly filePath: string;
  private shown = false;
  private pending: WindowBoundsState;
  private persisted: WindowBoundsState;
  private timer: NodeJS.Timeout | null = null;
  private readonly debounceMs: number;

  private constructor(dataDir: string, initial: WindowBoundsState, debounceMs: number) {
    this.filePath = path.join(dataDir, SHELL_WINDOW_STATE_FILE);
    this.pending = { ...initial };
    this.persisted = { ...initial };
    this.debounceMs = debounceMs;
  }

  static load(dataDir: string, debounceMs = WINDOW_STATE_DEBOUNCE_MS): WindowStateStore {
    const filePath = path.join(dataDir, SHELL_WINDOW_STATE_FILE);
    let initial = defaultWindowBoundsState();
    try {
      initial = parseSavedState(JSON.parse(fs.readFileSync(filePath, "utf8")));
    } catch {
      // ignore missing or corrupt state file
    }
    return new WindowStateStore(dataDir, initial, debounceMs);
  }

  getState(): WindowBoundsState {
    return { ...this.pending };
  }

  setShown(shown: boolean): void {
    this.shown = shown;
  }

  restore(window: WindowGeometryAdapter, workAreas: readonly RectBounds[]): void {
    const bounds = getValidBounds(this.pending);
    if (bounds) {
      const pos = restoreWindowPosition(bounds, workAreas);
      if (pos) {
        window.setPosition(pos.x, pos.y);
      }
      window.setSize(bounds.width, bounds.height);
    }
    if (this.pending.fullscreen) {
      window.setFullScreen(true);
    } else if (this.pending.maximized) {
      window.maximize();
    }
  }

  capture(window: WindowGeometryAdapter): void {
    if (!this.shown || window.isMinimized()) {
      return;
    }
    const fullscreen = window.isFullScreen();
    const maximized = window.isMaximized();
    const next: WindowBoundsState = { ...this.pending };
    if (!fullscreen && !maximized) {
      const bounds = window.getBounds();
      next.x = Math.round(bounds.x);
      next.y = Math.round(bounds.y);
      next.width = Math.round(bounds.width);
      next.height = Math.round(bounds.height);
      if (!getValidBounds(next)) {
        return;
      }
    }
    next.fullscreen = fullscreen;
    next.maximized = maximized;
    this.queue(next);
  }

  queue(next: WindowBoundsState): void {
    if (statesEqual(this.pending, next)) {
      return;
    }
    this.pending = { ...next };
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (statesEqual(this.pending, this.persisted)) {
      return;
    }
    try {
      writeJsonAtomicSync(this.filePath, this.pending, 0o600);
      this.persisted = { ...this.pending };
    } catch (error) {
      console.error("CodexHost: could not save main window state:", error);
    }
  }
}
