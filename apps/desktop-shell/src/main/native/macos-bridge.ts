/**
 * Safe loader for the macOS Node-API bridge (`codexhost_macos_bridge.node`).
 *
 * The addon wraps `UNUserNotificationCenter` (real permission state, delivery,
 * click delegate) and `NSWindow` occlusion observation. Loading never throws:
 * when the addon is missing, built for another architecture, or the platform is
 * not macOS, every capability degrades to `unsupported` / not occluded.
 */

import { existsSync } from "node:fs";
import path from "node:path";

import type {
  NativeOcclusionBridge,
  NotificationClickPayload,
  NotificationPermissionState,
} from "../../shared/contracts.js";

export const MACOS_BRIDGE_FILE = "codexhost_macos_bridge.node";
export const PERMISSION_QUERY_TIMEOUT_MS = 5_000;
export const DELIVERY_TIMEOUT_MS = 5_000;

export interface MacosNotificationPayload {
  title: string;
  body: string;
  tag?: string | null;
  sessionId?: string | null;
  roomId?: string | null;
  silent?: boolean;
}

export interface MacosLiveActivityPayload {
  hostId: string;
  hostName: string;
  phase: string;
  title: string;
  subtitle: string;
  runningCount: number;
  pendingCount: number;
  sessionId: string;
  roomId: string;
  updatedAt: number;
  runningStartedAt: number;
}

/** Raw exports of `codexhost_macos_bridge.node` (see `native/codexhost_macos_bridge.c`). */
export interface MacosBridgeBinding {
  installNotificationDelegate(onClick: (payload: NotificationClickPayload) => void): void;
  getNotificationPermission(): Promise<string>;
  requestNotificationPermission(): Promise<string>;
  showNotification(payload: MacosNotificationPayload): Promise<void>;
  isWindowOccluded(nativeWindowHandle: Buffer): boolean;
  observeWindowOcclusion(
    nativeWindowHandle: Buffer,
    onChange: (occluded: boolean) => void,
  ): () => void;
  isLiveActivitySupported?(): boolean;
  areLiveActivitiesEnabled?(): boolean;
  syncLiveActivity?(payload: MacosLiveActivityPayload): Promise<void>;
  endAllLiveActivities?(immediate?: boolean): Promise<void>;
}

const BINDING_EXPORTS = [
  "installNotificationDelegate",
  "getNotificationPermission",
  "requestNotificationPermission",
  "showNotification",
  "isWindowOccluded",
  "observeWindowOcclusion",
] as const satisfies readonly (keyof MacosBridgeBinding)[];

export interface MacosBridge {
  readonly available: boolean;
  readonly path: string | null;
  readonly loadError: string | null;
  getNotificationPermission(timeoutMs?: number): Promise<NotificationPermissionState>;
  requestNotificationPermission(): Promise<NotificationPermissionState>;
  showNotification(payload: MacosNotificationPayload, timeoutMs?: number): Promise<void>;
  /** Returns `false` when the addon is unavailable. */
  installNotificationDelegate(onClick: (payload: NotificationClickPayload) => void): boolean;
  isWindowOccluded(nativeWindowHandle: Buffer): boolean;
  observeWindowOcclusion(
    nativeWindowHandle: Buffer,
    onChange: (occluded: boolean) => void,
  ): () => void;
  isLiveActivitySupported(): boolean;
  areLiveActivitiesEnabled(): boolean;
  syncLiveActivity(payload: MacosLiveActivityPayload, timeoutMs?: number): Promise<void>;
  endAllLiveActivities(immediate?: boolean, timeoutMs?: number): Promise<void>;
}

export function normalizeNativePermission(raw: unknown): NotificationPermissionState {
  return raw === "granted" || raw === "denied" || raw === "prompt" ? raw : "unsupported";
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T | Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const fallback = onTimeout();
      if (fallback instanceof Error) reject(fallback);
      else resolve(fallback);
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface MacosBridgeCandidateOptions {
  /** Electron `process.resourcesPath` of a packaged app. */
  resourcesPath?: string | null;
  /** Directory of the bundled main-process script (`dist/main`). */
  moduleDir?: string | null;
  /** Extra directories, searched first. */
  extraDirs?: readonly string[];
}

/** Ordered candidate paths: explicit dirs, `<resources>/app/native/`, then `dist/native/`. */
export function macosBridgeCandidates(options: MacosBridgeCandidateOptions): string[] {
  const dirs: string[] = [...(options.extraDirs ?? [])];
  if (options.resourcesPath) {
    dirs.push(path.join(options.resourcesPath, "app", "native"));
    dirs.push(path.join(options.resourcesPath, "native"));
  }
  if (options.moduleDir) {
    dirs.push(path.join(options.moduleDir, "..", "native"));
    dirs.push(path.join(options.moduleDir, "native"));
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const dir of dirs) {
    const candidate = path.resolve(dir, MACOS_BRIDGE_FILE);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

function defaultLoadAddon(file: string): unknown {
  const module = { exports: {} as unknown };
  process.dlopen(module, file);
  return module.exports;
}

function isBinding(value: unknown): value is MacosBridgeBinding {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return BINDING_EXPORTS.every((name) => typeof record[name] === "function");
}

export interface LoadMacosBridgeOptions extends MacosBridgeCandidateOptions {
  platform?: NodeJS.Platform;
  /** Overrides the candidate list entirely. */
  candidates?: readonly string[];
  exists?(file: string): boolean;
  loadAddon?(file: string): unknown;
}

export function createMacosBridge(
  binding: MacosBridgeBinding | null,
  info: { path?: string | null; loadError?: string | null } = {},
): MacosBridge {
  return {
    available: binding !== null,
    path: info.path ?? null,
    loadError: binding ? null : (info.loadError ?? "macOS native bridge is not loaded"),

    async getNotificationPermission(timeoutMs = PERMISSION_QUERY_TIMEOUT_MS) {
      if (!binding) return "unsupported";
      try {
        const raw = await withTimeout(
          binding.getNotificationPermission(),
          timeoutMs,
          () => "unsupported",
        );
        return normalizeNativePermission(raw);
      } catch {
        return "unsupported";
      }
    },

    async requestNotificationPermission() {
      if (!binding) return "unsupported";
      return normalizeNativePermission(await binding.requestNotificationPermission());
    },

    async showNotification(payload, timeoutMs = DELIVERY_TIMEOUT_MS) {
      if (!binding) throw new Error("macOS native notifications are unavailable");
      await withTimeout(
        binding.showNotification({
          title: payload.title,
          body: payload.body,
          ...(payload.tag ? { tag: payload.tag } : {}),
          ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
          ...(payload.roomId ? { roomId: payload.roomId } : {}),
          ...(payload.silent === true ? { silent: true } : {}),
        }),
        timeoutMs,
        () => new Error("Timed out delivering macOS notification"),
      );
    },

    installNotificationDelegate(onClick) {
      if (!binding) return false;
      binding.installNotificationDelegate((payload) => {
        try {
          onClick(payload ?? {});
        } catch (error) {
          console.error("CodexHost: notification click handler failed", error);
        }
      });
      return true;
    },

    isWindowOccluded(nativeWindowHandle) {
      if (!binding) return false;
      try {
        return binding.isWindowOccluded(nativeWindowHandle) === true;
      } catch {
        return false;
      }
    },

    observeWindowOcclusion(nativeWindowHandle, onChange) {
      if (!binding) return () => {};
      let dispose: () => void;
      try {
        dispose = binding.observeWindowOcclusion(nativeWindowHandle, (occluded) => {
          try {
            onChange(occluded === true);
          } catch (error) {
            console.error("CodexHost: window occlusion handler failed", error);
          }
        });
      } catch {
        return () => {};
      }
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        dispose();
      };
    },

    isLiveActivitySupported() {
      if (!binding || typeof binding.isLiveActivitySupported !== "function") return false;
      try {
        return binding.isLiveActivitySupported() === true;
      } catch {
        return false;
      }
    },

    areLiveActivitiesEnabled() {
      if (!binding || typeof binding.areLiveActivitiesEnabled !== "function") return false;
      try {
        return binding.areLiveActivitiesEnabled() === true;
      } catch {
        return false;
      }
    },

    async syncLiveActivity(payload, timeoutMs = DELIVERY_TIMEOUT_MS) {
      if (!binding || typeof binding.syncLiveActivity !== "function") return;
      await withTimeout(
        binding.syncLiveActivity(payload),
        timeoutMs,
        () => new Error("Timed out syncing macOS Live Activity"),
      );
    },

    async endAllLiveActivities(immediate = true, timeoutMs = DELIVERY_TIMEOUT_MS) {
      if (!binding || typeof binding.endAllLiveActivities !== "function") return;
      await withTimeout(
        binding.endAllLiveActivities(immediate),
        timeoutMs,
        () => new Error("Timed out ending macOS Live Activities"),
      );
    },
  };
}

/** Loads the addon from the first existing candidate; never throws. */
export function loadMacosBridge(options: LoadMacosBridgeOptions = {}): MacosBridge {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return createMacosBridge(null, { loadError: `macOS native bridge is not used on ${platform}` });
  }
  const exists = options.exists ?? existsSync;
  const loadAddon = options.loadAddon ?? defaultLoadAddon;
  const candidates = options.candidates ?? macosBridgeCandidates(options);
  const errors: string[] = [];
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    try {
      const exports = loadAddon(candidate);
      if (isBinding(exports)) return createMacosBridge(exports, { path: candidate });
      errors.push(`${candidate}: missing expected exports`);
    } catch (error) {
      errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const loadError =
    errors.length > 0
      ? `Could not load macOS native bridge (${errors.join("; ")})`
      : `macOS native bridge not found (searched ${candidates.length} locations)`;
  return createMacosBridge(null, { loadError });
}

/** `NativeOcclusionBridge` backed by the addon; non-macOS or missing addon reports "never occluded". */
export function createOcclusionBridge(bridge: MacosBridge): NativeOcclusionBridge {
  return {
    isOccluded: (nativeWindowHandle) => bridge.isWindowOccluded(nativeWindowHandle),
    observe: (nativeWindowHandle, onChange) =>
      bridge.observeWindowOcclusion(nativeWindowHandle, onChange),
  };
}
