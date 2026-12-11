/**
 * Lazy loader for `WallpaperController`. Keeps `wallpaper.ts` (IndexedDB,
 * image decoding, BroadcastChannel) out of the initial bundle and activates it
 * on idle when a wallpaper may exist, on cross-tab wallpaper storage updates,
 * or immediately when Settings → General renders `WallpaperRow`.
 */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { WallpaperController } from "./wallpaper.ts";

const WALLPAPER_META_STORAGE_KEY = "codexhost.web.wallpaper-meta.v1";

function wallpaperMetaStorageKey(): string {
  return scopeRelayV2StorageKey(WALLPAPER_META_STORAGE_KEY);
}

function readWallpaperMetaPresence(): boolean | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(wallpaperMetaStorageKey());
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const hasImage = (parsed as { hasImage?: unknown }).hasImage;
    return typeof hasImage === "boolean" ? hasImage : null;
  } catch {
    return null;
  }
}

export class LazyWallpaperController {
  private instance: WallpaperController | null = null;
  private loading: Promise<WallpaperController | null> | null = null;
  private disposed = false;
  private cancelIdle: (() => void) | null = null;
  private listeningStorage = false;

  constructor() {
    if (typeof window !== "undefined") {
      window.addEventListener("storage", this.handleStorageEvent);
      this.listeningStorage = true;
    }
    const presence = readWallpaperMetaPresence();
    if (presence === true) {
      // A custom wallpaper is active: hydrate right after first paint.
      this.scheduleIdleLoad(200, 0);
    } else if (presence === null && typeof indexedDB !== "undefined") {
      // Meta key absent (fresh origin or legacy IndexedDB record): check on idle.
      this.scheduleIdleLoad(2500, 1500);
    }
  }

  peek(): WallpaperController | undefined {
    return this.instance ?? undefined;
  }

  load(): Promise<WallpaperController | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.instance !== null) return Promise.resolve(this.instance);
    this.clearIdleAndStorage();
    if (this.loading === null) {
      this.loading = import("./wallpaper.ts").then(
        ({ WallpaperController: ControllerCtor }) => {
          if (this.disposed) {
            this.loading = null;
            return null;
          }
          const created = new ControllerCtor();
          this.instance = created;
          this.loading = null;
          return created;
        },
        (error) => {
          this.loading = null;
          throw error;
        },
      );
    }
    return this.loading;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleAndStorage();
    this.instance?.dispose();
    this.instance = null;
  }

  private scheduleIdleLoad(idleTimeoutMs: number, fallbackDelayMs: number): void {
    if (typeof window === "undefined") return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const trigger = (): void => {
      this.cancelIdle = null;
      if (!this.disposed) {
        void this.load().catch(() => {});
      }
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(trigger, { timeout: idleTimeoutMs });
      this.cancelIdle = () => win.cancelIdleCallback?.(id);
    } else {
      const timer = setTimeout(trigger, fallbackDelayMs);
      this.cancelIdle = () => clearTimeout(timer);
    }
  }

  private readonly handleStorageEvent = (event: StorageEvent): void => {
    if (this.disposed || event.key !== wallpaperMetaStorageKey()) return;
    if (readWallpaperMetaPresence() === true) {
      void this.load().catch(() => {});
    }
  };

  private clearIdleAndStorage(): void {
    this.cancelIdle?.();
    this.cancelIdle = null;
    if (this.listeningStorage && typeof window !== "undefined") {
      window.removeEventListener("storage", this.handleStorageEvent);
      this.listeningStorage = false;
    }
  }
}

export type WallpaperHandle = WallpaperController | LazyWallpaperController;

export function isLazyWallpaperController(
  handle: WallpaperHandle,
): handle is LazyWallpaperController {
  return handle instanceof LazyWallpaperController;
}
