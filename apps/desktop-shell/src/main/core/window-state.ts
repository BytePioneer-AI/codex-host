import fs from "node:fs";
import path from "node:path";

import { SHELL_WINDOW_STATE_FILE } from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";

const MIN_WIDTH = 400;
const MIN_HEIGHT = 320;
const MAX_DIMENSION = 20_000;
const MAX_COORDINATE = 100_000;
export const WINDOW_STATE_DEBOUNCE_MS = 300;
export const WINDOW_STATE_VERSION = 2;

export interface WindowBoundsState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maximized: boolean;
  fullscreen: boolean;
}

interface PersistedWindowBoundsState extends WindowBoundsState {
  version: number;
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

function rectsOverlap(a: RectBounds, b: RectBounds): boolean {
  return a.x < b.x + b.width && a.y < b.y + b.height && a.x + a.width > b.x && a.y + a.height > b.y;
}

/**
 * Converts legacy unversioned (Tauri physical-pixel) bounds into logical DIP coordinates
 * using the primary display `scaleFactor` and clamps them into an active display work area.
 */
export function migrateLegacyPhysicalBounds(
  bounds: RectBounds,
  scaleFactor: number,
  workAreas: readonly RectBounds[],
): RectBounds {
  const scale = Number.isFinite(scaleFactor) && scaleFactor > 1 ? scaleFactor : 1;
  let x = Math.round(bounds.x / scale);
  let y = Math.round(bounds.y / scale);
  let width = Math.max(MIN_WIDTH, Math.round(bounds.width / scale));
  let height = Math.max(MIN_HEIGHT, Math.round(bounds.height / scale));

  if (workAreas.length === 0) {
    return { x, y, width, height };
  }

  const candidate: RectBounds = { x, y, width, height };
  const targetArea = workAreas.find((area) => rectsOverlap(candidate, area)) ?? workAreas[0]!;
  width = Math.min(width, Math.max(MIN_WIDTH, Math.round(targetArea.width)));
  height = Math.min(height, Math.max(MIN_HEIGHT, Math.round(targetArea.height)));
  const maxX = Math.max(targetArea.x, targetArea.x + targetArea.width - width);
  const maxY = Math.max(targetArea.y, targetArea.y + targetArea.height - height);
  x = Math.min(Math.max(x, targetArea.x), maxX);
  y = Math.min(Math.max(y, targetArea.y), maxY);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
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
    if (rectsOverlap(bounds, area)) {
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

function parseSavedState(raw: unknown): {
  state: WindowBoundsState;
  legacyPhysicalPixels: boolean;
} {
  if (!raw || typeof raw !== "object") {
    return { state: defaultWindowBoundsState(), legacyPhysicalPixels: false };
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
  const version = typeof obj.version === "number" && Number.isFinite(obj.version) ? obj.version : 1;
  return {
    state: result,
    legacyPhysicalPixels: version < WINDOW_STATE_VERSION && getValidBounds(result) !== null,
  };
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

export interface RestoreWindowStateOptions {
  /** Scale factor of the primary display used when migrating legacy physical-pixel state. */
  primaryScaleFactor?: number;
  /**
   * When true, skips calling `maximize()`/`setFullScreen(true)` immediately so hidden windows
   * (`show: false`) are not revealed prematurely; the caller applies the returned mode on show.
   */
  deferWindowMode?: boolean;
}

export interface RestoredWindowMode {
  maximized: boolean;
  fullscreen: boolean;
}

export class WindowStateStore {
  private readonly filePath: string;
  private shown = false;
  private pending: WindowBoundsState;
  private persisted: WindowBoundsState;
  private legacyPhysicalPixels: boolean;
  private persistedVersionCurrent: boolean;
  private timer: NodeJS.Timeout | null = null;
  private readonly debounceMs: number;

  private constructor(
    dataDir: string,
    initial: WindowBoundsState,
    legacyPhysicalPixels: boolean,
    persistedVersionCurrent: boolean,
    debounceMs: number,
  ) {
    this.filePath = path.join(dataDir, SHELL_WINDOW_STATE_FILE);
    this.pending = { ...initial };
    this.persisted = { ...initial };
    this.legacyPhysicalPixels = legacyPhysicalPixels;
    this.persistedVersionCurrent = persistedVersionCurrent;
    this.debounceMs = debounceMs;
  }

  static load(dataDir: string, debounceMs = WINDOW_STATE_DEBOUNCE_MS): WindowStateStore {
    const filePath = path.join(dataDir, SHELL_WINDOW_STATE_FILE);
    let initial = defaultWindowBoundsState();
    let legacyPhysicalPixels = false;
    let persistedVersionCurrent = true;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const loaded = parseSavedState(parsed);
      initial = loaded.state;
      legacyPhysicalPixels = loaded.legacyPhysicalPixels;
      persistedVersionCurrent =
        Boolean(parsed && typeof parsed === "object") &&
        typeof (parsed as { version?: unknown }).version === "number" &&
        (parsed as { version: number }).version >= WINDOW_STATE_VERSION;
    } catch {
      // ignore missing or corrupt state file
    }
    return new WindowStateStore(
      dataDir,
      initial,
      legacyPhysicalPixels,
      persistedVersionCurrent,
      debounceMs,
    );
  }

  getState(): WindowBoundsState {
    return { ...this.pending };
  }

  setShown(shown: boolean): void {
    this.shown = shown;
  }

  restore(
    window: WindowGeometryAdapter,
    workAreas: readonly RectBounds[],
    options: RestoreWindowStateOptions = {},
  ): RestoredWindowMode {
    let bounds = getValidBounds(this.pending);
    if (bounds && this.legacyPhysicalPixels) {
      const scaleFactor = options.primaryScaleFactor ?? 1;
      this.legacyPhysicalPixels = false;
      if (scaleFactor > 1) {
        bounds = migrateLegacyPhysicalBounds(bounds, scaleFactor, workAreas);
        this.pending = {
          ...this.pending,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        };
      }
      this.persistedVersionCurrent = false;
    }

    if (bounds) {
      const pos = restoreWindowPosition(bounds, workAreas);
      if (pos) {
        window.setPosition(pos.x, pos.y);
      }
      window.setSize(bounds.width, bounds.height);
    }

    const mode: RestoredWindowMode = {
      maximized: this.pending.maximized,
      fullscreen: this.pending.fullscreen,
    };
    if (!options.deferWindowMode) {
      if (mode.fullscreen) {
        window.setFullScreen(true);
      } else if (mode.maximized) {
        window.maximize();
      }
    }
    return mode;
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
    this.legacyPhysicalPixels = false;
    this.queue(next);
  }

  queue(next: WindowBoundsState): void {
    if (statesEqual(this.pending, next) && this.persistedVersionCurrent) {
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
    if (this.legacyPhysicalPixels) {
      return;
    }
    if (statesEqual(this.pending, this.persisted) && this.persistedVersionCurrent) {
      return;
    }
    try {
      const payload: PersistedWindowBoundsState = {
        version: WINDOW_STATE_VERSION,
        ...this.pending,
      };
      writeJsonAtomicSync(this.filePath, payload, 0o600);
      this.persisted = { ...this.pending };
      this.persistedVersionCurrent = true;
    } catch (error) {
      console.error("CodexHost: could not save main window state:", error);
    }
  }
}
