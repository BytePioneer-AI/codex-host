/**
 * Post-mount blank-screen and stale-chunk recovery watchdog for standalone Web,
 * PWA, Tauri desktop, and Android WebView shells.
 *
 * Pre-boot recovery (`boot-recovery.ts`) intentionally disconnects as soon as
 * `#root` renders its first child so normal runtime DOM mutations carry zero
 * pre-boot overhead. Two post-mount failure modes remain:
 * 1. Dynamic ESM chunk 404 / MIME mismatch after a server upgrade (`vite:preloadError`),
 *    which happens when a cached shell tries to lazy-load a retired chunk.
 * 2. Uncaught runtime failures that unmount the entire React tree after mount,
 *    leaving `#root` empty (`childElementCount === 0`) with no visible controls.
 */

import {
  enterOptionalChunkPreload,
  isOptionalChunkPreloadActive,
  withOptionalChunkPreload,
} from "@deepseek-ai/dsh-client-ui-primitives/src/optional-chunk-preload.ts";

export { enterOptionalChunkPreload, isOptionalChunkPreloadActive, withOptionalChunkPreload };

export const POST_MOUNT_RECOVERY_OVERLAY_ID = "codexhost-post-mount-recovery";
export const PRELOAD_RECOVERY_STORAGE_KEY = "codexhost.preload.recovery.v1";

const SHELL_CACHE_NAME = "codexhost-shell-v1";
const ASSET_CACHE_NAME = "codexhost-assets-v1";
const DEFAULT_EMPTY_GRACE_MS = 1500;
const DEFAULT_STABLE_CLEAR_MS = 10_000;
const DEFAULT_CACHE_CLEAR_TIMEOUT_MS = 1000;

export type PostMountRecoveryKind = "empty-root" | "preload-error";

export interface PostMountAndroidBridge {
  readonly openHostSwitcher?: () => void;
  readonly hardReload?: () => void;
}

export interface PostMountContainerLike {
  readonly childElementCount: number;
  readonly ownerDocument?: PostMountDocumentLike | null;
}

export interface PostMountDocumentLike {
  readonly visibilityState?: string;
  readonly body?: HTMLElement | null;
  readonly documentElement?: HTMLElement | null;
  getElementById(id: string): HTMLElement | null;
  createElement(tagName: string): HTMLElement;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface PostMountWindowLike {
  readonly location: { reload(): void };
  readonly navigator?: {
    readonly language?: string;
    readonly onLine?: boolean;
    readonly serviceWorker?: {
      readonly controller?: {
        postMessage(message: unknown): void;
      } | null;
    };
  };
  readonly caches?: {
    delete?(name: string): Promise<boolean>;
  };
  readonly sessionStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  readonly matchMedia?: (query: string) => { matches: boolean };
  readonly MutationObserver?: typeof MutationObserver;
  readonly __codexhostMobileHostSwitcher?: PostMountAndroidBridge;
  readonly __codexhostAndroidHostSwitcher?: PostMountAndroidBridge;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

export interface InstallPostMountRecoveryOptions {
  readonly container: PostMountContainerLike;
  readonly window?: PostMountWindowLike | null;
  readonly document?: PostMountDocumentLike | null;
  readonly emptyGraceMs?: number;
  readonly stableClearMs?: number;
  readonly cacheClearTimeoutMs?: number;
}

export function clearShellCaches(
  win: PostMountWindowLike | null | undefined,
  timeoutMs: number = DEFAULT_CACHE_CLEAR_TIMEOUT_MS,
): Promise<void> {
  if (!win) return Promise.resolve();
  try {
    win.navigator?.serviceWorker?.controller?.postMessage({
      type: "codexhost/clear-shell-cache",
    });
  } catch {
    // Ignore SW postMessage errors in restricted contexts.
  }
  const tasks: Promise<unknown>[] = [];
  try {
    const cacheStorage =
      win.caches ??
      (typeof caches !== "undefined" ? (caches as PostMountWindowLike["caches"]) : undefined);
    if (cacheStorage && typeof cacheStorage.delete === "function") {
      tasks.push(cacheStorage.delete(SHELL_CACHE_NAME).catch(() => false));
      tasks.push(cacheStorage.delete(ASSET_CACHE_NAME).catch(() => false));
    }
  } catch {
    // Ignore Cache API errors (private browsing, opaque origins).
  }
  if (tasks.length === 0) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.all(tasks).then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function resolveHostBridgeWithMethod(
  win: PostMountWindowLike,
  method: "openHostSwitcher" | "hardReload",
): PostMountAndroidBridge | undefined {
  const mobileBridge = win.__codexhostMobileHostSwitcher;
  if (typeof mobileBridge?.[method] === "function") return mobileBridge;
  const androidBridge = win.__codexhostAndroidHostSwitcher;
  if (typeof androidBridge?.[method] === "function") return androidBridge;
  return undefined;
}

function reloadPage(win: PostMountWindowLike): void {
  const hardReloadBridge = resolveHostBridgeWithMethod(win, "hardReload");
  if (hardReloadBridge) {
    try {
      hardReloadBridge.hardReload?.();
      return;
    } catch {
      // Fall back to standard reload when the native bridge throws.
    }
  }
  try {
    win.location.reload();
  } catch {
    // Ignore reload errors in non-browser harnesses.
  }
}

function isDarkMode(doc: PostMountDocumentLike, win: PostMountWindowLike): boolean {
  if (doc.documentElement?.dataset?.dsThemeSource) {
    return Boolean(doc.body?.hasAttribute?.("data-ds-dark-theme"));
  }
  try {
    return Boolean(win.matchMedia?.("(prefers-color-scheme: dark)").matches);
  } catch {
    return false;
  }
}

function copyFor(
  kind: PostMountRecoveryKind,
  zh: boolean,
  offline: boolean,
): { heading: string; message: string; reload: string; dismiss: string; switchHost: string } {
  if (kind === "preload-error") {
    if (offline) {
      return {
        heading: zh ? "当前处于离线状态" : "You’re offline",
        message: zh
          ? "网络已断开，暂时无法加载该模块；当前页面仍可继续使用，联网后再重新加载。"
          : "Couldn’t load this module while offline. You can dismiss this notice and keep using the loaded page, or reload once back online.",
        reload: zh ? "重新加载" : "Reload",
        dismiss: zh ? "关闭" : "Dismiss",
        switchHost: zh ? "切换电脑" : "Switch computer",
      };
    }
    return {
      heading: zh ? "页面资源加载失败" : "Couldn’t load app update",
      message: zh
        ? "服务端可能已更新，请清除缓存并重新加载页面。"
        : "The server may have been updated. Reload to fetch the latest assets.",
      reload: zh ? "重新加载" : "Reload",
      dismiss: zh ? "关闭" : "Dismiss",
      switchHost: zh ? "切换电脑" : "Switch computer",
    };
  }
  return {
    heading: zh ? "界面意外中断" : "Interface stopped rendering",
    message: zh
      ? "页面内容已清空，请重新加载以恢复显示。"
      : "The interface became blank after a runtime error. Reload to recover.",
    reload: zh ? "重新加载" : "Reload",
    dismiss: zh ? "关闭" : "Dismiss",
    switchHost: zh ? "切换电脑" : "Switch computer",
  };
}

function renderRecoveryOverlay(
  doc: PostMountDocumentLike,
  win: PostMountWindowLike,
  kind: PostMountRecoveryKind,
  cacheClearTimeoutMs: number,
  options?: { readonly offline?: boolean; readonly onDismiss?: () => void },
): void {
  const host = doc.body ?? doc.documentElement;
  if (!host) return;
  const zh = (win.navigator?.language ?? "").toLowerCase().startsWith("zh");
  const offline = options?.offline === true;
  const copy = copyFor(kind, zh, offline);
  const existing = doc.getElementById(POST_MOUNT_RECOVERY_OVERLAY_ID);
  if (existing) {
    const h1 = existing.children[0]?.children?.[0];
    const p = existing.children[0]?.children?.[1];
    if (h1) h1.textContent = copy.heading;
    if (p) p.textContent = copy.message;
    return;
  }

  const dark = isDarkMode(doc, win);
  const overlay = doc.createElement("div");
  overlay.id = POST_MOUNT_RECOVERY_OVERLAY_ID;
  overlay.setAttribute("role", "alert");
  overlay.setAttribute("data-recovery-kind", kind);
  if (offline) overlay.setAttribute("data-recovery-offline", "true");
  // Keep desktop window controls clickable above the recovery overlay.
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:2147483635;display:grid;place-items:center;padding:24px;" +
    "background:" +
    (dark ? "#151517" : "#ffffff") +
    ";color:" +
    (dark ? "#f2f2f5" : "#151517") +
    ";" +
    'font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-align:center;';

  const card = doc.createElement("div");
  card.style.cssText = "width:min(360px,calc(100vw - 48px));";

  const heading = doc.createElement("h1");
  heading.style.cssText = "margin:0 0 8px;font-size:18px;font-weight:600;";
  heading.textContent = copy.heading;

  const message = doc.createElement("p");
  message.style.cssText =
    "margin:0 0 20px;font-size:14px;color:" + (dark ? "#9a9aa3" : "#6b6b72") + ";";
  message.textContent = copy.message;

  const actions = doc.createElement("div");
  actions.style.cssText = "display:flex;flex-wrap:wrap;gap:10px;justify-content:center;";

  const reloadButton = doc.createElement("button") as HTMLButtonElement;
  reloadButton.type = "button";
  reloadButton.setAttribute("data-post-mount-action", "reload");
  reloadButton.style.cssText =
    "min-height:40px;padding:10px 20px;border:0;border-radius:10px;font:inherit;font-weight:600;cursor:pointer;" +
    "background:" +
    (dark ? "#f2f2f5" : "#151517") +
    ";color:" +
    (dark ? "#151517" : "#ffffff") +
    ";";
  reloadButton.textContent = copy.reload;
  reloadButton.addEventListener("click", () => {
    reloadButton.disabled = true;
    try {
      win.sessionStorage?.removeItem(PRELOAD_RECOVERY_STORAGE_KEY);
    } catch {
      // Ignore storage access errors.
    }
    const clearTask =
      win.navigator?.onLine === false
        ? Promise.resolve()
        : clearShellCaches(win, cacheClearTimeoutMs);
    void clearTask.finally(() => {
      reloadPage(win);
    });
  });
  actions.append(reloadButton);

  if (options?.onDismiss) {
    const onDismiss = options.onDismiss;
    const dismissButton = doc.createElement("button") as HTMLButtonElement;
    dismissButton.type = "button";
    dismissButton.setAttribute("data-post-mount-action", "dismiss");
    dismissButton.style.cssText =
      "min-height:40px;padding:10px 20px;border:1px solid " +
      (dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)") +
      ";border-radius:10px;font:inherit;font-weight:500;cursor:pointer;background:transparent;color:inherit;";
    dismissButton.textContent = copy.dismiss;
    dismissButton.addEventListener("click", () => {
      onDismiss();
    });
    actions.append(dismissButton);
  }

  const hostSwitcherBridge = resolveHostBridgeWithMethod(win, "openHostSwitcher");
  if (hostSwitcherBridge) {
    const switchButton = doc.createElement("button") as HTMLButtonElement;
    switchButton.type = "button";
    switchButton.setAttribute("data-post-mount-action", "switch-host");
    switchButton.style.cssText =
      "min-height:40px;padding:10px 20px;border:1px solid " +
      (dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)") +
      ";border-radius:10px;font:inherit;font-weight:500;cursor:pointer;background:transparent;color:inherit;";
    switchButton.textContent = copy.switchHost;
    switchButton.addEventListener("click", () => {
      try {
        hostSwitcherBridge.openHostSwitcher?.();
      } catch {
        // Ignore bridge invocation errors.
      }
    });
    actions.append(switchButton);
  }

  card.append(heading, message, actions);
  overlay.append(card);
  host.append(overlay);
}

/**
 * Install post-mount crash & stale-chunk recovery listeners on the mounted root container.
 * Returns a disposer that tears down all observers, timers, listeners, and any rendered overlay.
 */
export function installPostMountRecovery(options: InstallPostMountRecoveryOptions): () => void {
  const doc = options.document ?? options.container.ownerDocument ?? null;
  const win = options.window ?? null;
  if (!doc || !win) return () => {};

  const emptyGraceMs = options.emptyGraceMs ?? DEFAULT_EMPTY_GRACE_MS;
  const stableClearMs = options.stableClearMs ?? DEFAULT_STABLE_CLEAR_MS;
  const cacheClearTimeoutMs = options.cacheClearTimeoutMs ?? DEFAULT_CACHE_CLEAR_TIMEOUT_MS;

  let disposed = false;
  let unloading = false;
  let hasMountedContent = options.container.childElementCount > 0;
  let preloadRecovering = false;
  let emptyTimer: ReturnType<typeof setTimeout> | null = null;
  let stableTimer: ReturnType<typeof setTimeout> | null = null;
  let observer: MutationObserver | null = null;

  const clearEmptyTimer = () => {
    if (emptyTimer !== null) {
      clearTimeout(emptyTimer);
      emptyTimer = null;
    }
  };

  const clearStableTimer = () => {
    if (stableTimer !== null) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
  };

  const removeOverlay = () => {
    try {
      doc.getElementById(POST_MOUNT_RECOVERY_OVERLAY_ID)?.remove();
    } catch {
      // Ignore DOM teardown errors.
    }
  };

  const scheduleStableFlagClear = () => {
    if (stableTimer !== null || disposed || preloadRecovering) return;
    stableTimer = setTimeout(() => {
      stableTimer = null;
      if (disposed || unloading || preloadRecovering) return;
      if (options.container.childElementCount > 0) {
        try {
          win.sessionStorage?.removeItem(PRELOAD_RECOVERY_STORAGE_KEY);
        } catch {
          // Ignore storage access errors.
        }
      }
    }, stableClearMs);
  };

  const scheduleEmptyCheck = () => {
    if (disposed || unloading || preloadRecovering) return;
    if (options.container.childElementCount > 0) {
      hasMountedContent = true;
      clearEmptyTimer();
      removeOverlay();
      scheduleStableFlagClear();
      return;
    }
    if (!hasMountedContent) return;
    clearStableTimer();
    if (doc.visibilityState === "hidden") return;
    if (emptyTimer !== null) return;
    emptyTimer = setTimeout(() => {
      emptyTimer = null;
      if (disposed || unloading || preloadRecovering) return;
      if (options.container.childElementCount > 0) {
        removeOverlay();
        return;
      }
      if (doc.visibilityState === "hidden") return;
      renderRecoveryOverlay(doc, win, "empty-root", cacheClearTimeoutMs);
    }, emptyGraceMs);
  };

  const tryAutoReloadForPreload = (): boolean => {
    try {
      const storage = win.sessionStorage;
      if (!storage) return false;
      if (storage.getItem(PRELOAD_RECOVERY_STORAGE_KEY) === "1") return false;
      storage.setItem(PRELOAD_RECOVERY_STORAGE_KEY, "1");
      return true;
    } catch {
      return false;
    }
  };

  const dismissPreloadOverlay = () => {
    preloadRecovering = false;
    removeOverlay();
    scheduleEmptyCheck();
  };

  const recoverPreload = (event: Event) => {
    if (disposed || unloading || preloadRecovering || event.defaultPrevented) return;
    event.preventDefault();
    preloadRecovering = true;
    clearEmptyTimer();
    clearStableTimer();
    // Never wipe a working offline shell or force a failing reload while offline.
    if (win.navigator?.onLine === false) {
      renderRecoveryOverlay(doc, win, "preload-error", cacheClearTimeoutMs, {
        offline: true,
        onDismiss: dismissPreloadOverlay,
      });
      return;
    }
    if (tryAutoReloadForPreload()) {
      void clearShellCaches(win, cacheClearTimeoutMs).finally(() => {
        if (disposed || unloading) return;
        reloadPage(win);
      });
      return;
    }
    renderRecoveryOverlay(doc, win, "preload-error", cacheClearTimeoutMs, {
      onDismiss: dismissPreloadOverlay,
    });
  };

  // Vite dispatches before rejecting import(). Canceling that event would swallow
  // the rejection and skip the caller's catch or React error boundary.
  const preloadErrors = new WeakSet<object>();
  const onPreloadError = (event: Event) => {
    if (disposed || unloading || preloadRecovering || event.defaultPrevented) return;
    const payload = (event as Event & { payload?: unknown }).payload;
    console.error("codexhost preload error", payload ?? event);
    if (typeof payload === "object" && payload !== null) {
      preloadErrors.add(payload);
    } else if (!isOptionalChunkPreloadActive(win)) {
      // Without an object identity, retain the legacy recovery path.
      recoverPreload(event);
    }
  };

  const onUnhandledPreload = (event: Event) => {
    const reason: unknown =
      event.type === "unhandledrejection"
        ? (event as PromiseRejectionEvent).reason
        : (event as ErrorEvent).error;
    if (typeof reason === "object" && reason !== null && preloadErrors.delete(reason)) {
      recoverPreload(event);
    }
  };

  const onVisibilityChange = () => {
    if (disposed || unloading) return;
    if (doc.visibilityState !== "hidden") {
      scheduleEmptyCheck();
    }
  };

  const onPageHide = () => {
    unloading = true;
    clearEmptyTimer();
    clearStableTimer();
  };

  const onBeforeUnload = () => {
    clearEmptyTimer();
    clearStableTimer();
  };

  const onPageShow = (event: Event) => {
    if (disposed) return;
    const persisted = Boolean((event as { persisted?: boolean }).persisted);
    if (persisted || unloading) {
      unloading = false;
      scheduleEmptyCheck();
    }
  };

  const ObserverCtor =
    win.MutationObserver ?? (typeof MutationObserver === "function" ? MutationObserver : undefined);
  if (ObserverCtor && typeof Node !== "undefined" && options.container instanceof Node) {
    observer = new ObserverCtor(() => {
      scheduleEmptyCheck();
    });
    observer.observe(options.container, { childList: true });
  } else if (ObserverCtor) {
    try {
      observer = new ObserverCtor(() => {
        scheduleEmptyCheck();
      });
      observer.observe(options.container as unknown as Node, { childList: true });
    } catch {
      observer = null;
    }
  }

  win.addEventListener("vite:preloadError", onPreloadError);
  win.addEventListener("unhandledrejection", onUnhandledPreload);
  win.addEventListener("error", onUnhandledPreload);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("pageshow", onPageShow);
  win.addEventListener("beforeunload", onBeforeUnload);
  doc.addEventListener("visibilitychange", onVisibilityChange);

  if (hasMountedContent) {
    scheduleStableFlagClear();
  }

  return () => {
    if (disposed) return;
    disposed = true;
    clearEmptyTimer();
    clearStableTimer();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    win.removeEventListener("vite:preloadError", onPreloadError);
    win.removeEventListener("unhandledrejection", onUnhandledPreload);
    win.removeEventListener("error", onUnhandledPreload);
    win.removeEventListener("pagehide", onPageHide);
    win.removeEventListener("pageshow", onPageShow);
    win.removeEventListener("beforeunload", onBeforeUnload);
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    removeOverlay();
  };
}
