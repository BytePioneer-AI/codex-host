import type { ExtensionHitRegion } from "../shared/contracts.js";

export type PreloadClickThroughMode = "forward" | "poll" | "none";

export interface PreloadContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void;
}

export interface PreloadIpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
}

export interface PreloadPointerEventLike {
  clientX: number;
  clientY: number;
  screenX?: number;
  screenY?: number;
  buttons?: number;
  pointerId?: number;
}

export interface PreloadWindowLike {
  addEventListener(
    type: string,
    listener: (event: PreloadPointerEventLike) => void,
    options?: boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: PreloadPointerEventLike) => void,
    options?: boolean,
  ): void;
  document?: {
    documentElement?: {
      addEventListener?(
        type: string,
        listener: (event: PreloadPointerEventLike) => void,
        options?: boolean,
      ): void;
      removeEventListener?(
        type: string,
        listener: (event: PreloadPointerEventLike) => void,
        options?: boolean,
      ): void;
      setPointerCapture?(pointerId: number): void;
      releasePointerCapture?(pointerId: number): void;
    } | null;
  };
}

export interface ExtensionWindowBridgeApi {
  readonly clickThroughSupported: boolean;
  startDragging(): Promise<void>;
  setHitRegions(regions: ExtensionHitRegion[]): Promise<boolean>;
}

export interface InstallExtensionWindowBridgeOptions {
  contextBridge: PreloadContextBridgeLike;
  ipcRenderer: PreloadIpcRendererLike;
  targetWindow: PreloadWindowLike;
  argv?: readonly string[];
  platform?: NodeJS.Platform;
}

const IPC_HIT_REGIONS = "extension_window_hit_regions";
const IPC_SET_IGNORE_MOUSE = "extension_window_set_ignore_mouse";
const IPC_DRAG_START = "extension_window_drag_start";
const IPC_DRAG_MOVE = "extension_window_drag_move";
const IPC_DRAG_END = "extension_window_drag_end";

const MAX_HIT_REGIONS = 16;
const MAX_WINDOW_SIZE = 640;
const ALLOWED_HIT_REGION_KEYS = new Set(["x", "y", "width", "height"]);

export function parseExtensionWindowPreloadConfig(
  argv: readonly string[] = [],
  platform?: NodeJS.Platform,
): { clickThroughSupported: boolean; clickThroughMode: PreloadClickThroughMode } {
  let clickThroughSupported: boolean | null = null;
  let clickThroughMode: PreloadClickThroughMode | null = null;

  for (const arg of argv) {
    if (arg === "--codexhost-click-through=1") clickThroughSupported = true;
    else if (arg === "--codexhost-click-through=0") clickThroughSupported = false;
    else if (arg === "--codexhost-click-through-mode=forward") clickThroughMode = "forward";
    else if (arg === "--codexhost-click-through-mode=poll") clickThroughMode = "poll";
    else if (arg === "--codexhost-click-through-mode=none") clickThroughMode = "none";
  }

  if (clickThroughSupported === null) {
    clickThroughSupported = clickThroughMode !== null ? clickThroughMode !== "none" : false;
  }
  if (clickThroughMode === null) {
    if (!clickThroughSupported) {
      clickThroughMode = "none";
    } else {
      clickThroughMode = platform === "linux" ? "poll" : "forward";
    }
  }
  return { clickThroughSupported, clickThroughMode };
}

function validatePreloadHitRegions(regions: unknown): ExtensionHitRegion[] {
  if (!Array.isArray(regions) || regions.length > MAX_HIT_REGIONS) {
    throw new Error("Invalid hit regions");
  }
  const normalized: ExtensionHitRegion[] = [];
  for (const item of regions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid hit regions");
    }
    const keys = Object.keys(item);
    if (keys.some((key) => !ALLOWED_HIT_REGION_KEYS.has(key))) {
      throw new Error("Invalid hit regions");
    }
    const raw = item as Record<string, unknown>;
    const x = raw.x;
    const y = raw.y;
    const width = raw.width;
    const height = raw.height;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof width !== "number" ||
      typeof height !== "number" ||
      ![x, y, width, height].every(
        (value) => Number.isFinite(value) && value >= 0 && value <= MAX_WINDOW_SIZE,
      )
    ) {
      throw new Error("Invalid hit regions");
    }
    normalized.push({ x, y, width, height });
  }
  return normalized;
}

function pointInsideRegions(x: number, y: number, regions: readonly ExtensionHitRegion[]): boolean {
  return regions.some(
    (region) =>
      x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height,
  );
}

export function installExtensionWindowBridge(
  options: InstallExtensionWindowBridgeOptions,
): ExtensionWindowBridgeApi {
  const { contextBridge, ipcRenderer, targetWindow } = options;
  const { clickThroughSupported, clickThroughMode } = parseExtensionWindowPreloadConfig(
    options.argv,
    options.platform,
  );

  let activeRegions: ExtensionHitRegion[] | null = null;
  let lastIgnored: boolean | null = null;
  let lastPointerPosition: { x: number; y: number } | null = null;
  let activePointerId: number | null = null;
  let capturedPointerId: number | null = null;
  let dragging = false;

  const setIgnoreMouse = (ignore: boolean): void => {
    if (clickThroughMode !== "forward" || dragging) return;
    if (lastIgnored === ignore) return;
    lastIgnored = ignore;
    ipcRenderer.send(IPC_SET_IGNORE_MOUSE, ignore);
  };

  const finishDragging = (): void => {
    if (!dragging) return;
    dragging = false;
    targetWindow.removeEventListener("pointerup", onDragEnd, true);
    targetWindow.removeEventListener("pointercancel", onDragEnd, true);
    targetWindow.removeEventListener("blur", onDragEnd, true);
    if (capturedPointerId !== null) {
      try {
        targetWindow.document?.documentElement?.releasePointerCapture?.(capturedPointerId);
      } catch {
        // Pointer capture may already have been released by the browser.
      }
      capturedPointerId = null;
    }
    lastIgnored = null;
    ipcRenderer.send(IPC_DRAG_END);
  };

  const onDragEnd = (): void => {
    finishDragging();
  };

  const onPointerDown = (event: PreloadPointerEventLike): void => {
    if (typeof event.pointerId === "number") {
      activePointerId = event.pointerId;
    }
    lastPointerPosition = { x: event.clientX, y: event.clientY };
  };

  const onPointerMove = (event: PreloadPointerEventLike): void => {
    lastPointerPosition = { x: event.clientX, y: event.clientY };
    if (dragging) {
      if (typeof event.buttons === "number" && (event.buttons & 1) === 0) {
        finishDragging();
        return;
      }
      ipcRenderer.send(IPC_DRAG_MOVE);
      return;
    }
    if (clickThroughMode === "forward" && activeRegions !== null) {
      const inside = pointInsideRegions(event.clientX, event.clientY, activeRegions);
      setIgnoreMouse(!inside);
    }
  };

  const onMouseLeave = (): void => {
    if (clickThroughMode === "forward" && !dragging && activeRegions !== null) {
      setIgnoreMouse(true);
    }
  };

  targetWindow.addEventListener("pointerdown", onPointerDown, true);
  targetWindow.addEventListener("pointermove", onPointerMove, true);
  targetWindow.addEventListener("mouseleave", onMouseLeave, false);
  targetWindow.document?.documentElement?.addEventListener?.("mouseleave", onMouseLeave, false);

  const api: ExtensionWindowBridgeApi = Object.freeze({
    clickThroughSupported,
    async startDragging(): Promise<void> {
      if (dragging) return;
      dragging = true;
      lastIgnored = false;
      targetWindow.addEventListener("pointerup", onDragEnd, true);
      targetWindow.addEventListener("pointercancel", onDragEnd, true);
      targetWindow.addEventListener("blur", onDragEnd, true);
      if (activePointerId !== null) {
        try {
          targetWindow.document?.documentElement?.setPointerCapture?.(activePointerId);
          capturedPointerId = activePointerId;
        } catch {
          capturedPointerId = null;
        }
      }
      try {
        await ipcRenderer.invoke(IPC_DRAG_START);
      } catch (error) {
        finishDragging();
        throw error;
      }
    },
    async setHitRegions(regions: ExtensionHitRegion[]): Promise<boolean> {
      const validated = validatePreloadHitRegions(regions);
      const accepted = Boolean(await ipcRenderer.invoke(IPC_HIT_REGIONS, validated));
      if (accepted) {
        activeRegions = validated;
        if (clickThroughMode === "forward" && !dragging && lastPointerPosition) {
          const inside = pointInsideRegions(
            lastPointerPosition.x,
            lastPointerPosition.y,
            activeRegions,
          );
          setIgnoreMouse(!inside);
        }
      }
      return accepted;
    },
  });

  contextBridge.exposeInMainWorld("codexhostWindow", api);
  return api;
}

if (typeof window !== "undefined" && typeof require === "function") {
  try {
    const electron = require("electron") as {
      contextBridge?: PreloadContextBridgeLike;
      ipcRenderer?: PreloadIpcRendererLike;
    };
    if (electron?.contextBridge && electron?.ipcRenderer) {
      installExtensionWindowBridge({
        contextBridge: electron.contextBridge,
        ipcRenderer: electron.ipcRenderer,
        targetWindow: window as unknown as PreloadWindowLike,
        argv: typeof process !== "undefined" && Array.isArray(process.argv) ? process.argv : [],
        platform: typeof process !== "undefined" ? process.platform : undefined,
      });
    }
  } catch {
    // Outside Electron preload runtime (for example, unit tests).
  }
}
