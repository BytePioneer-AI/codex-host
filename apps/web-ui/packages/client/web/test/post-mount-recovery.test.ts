import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enterOptionalChunkPreload,
  installPostMountRecovery,
  POST_MOUNT_RECOVERY_OVERLAY_ID,
  PRELOAD_RECOVERY_STORAGE_KEY,
  withOptionalChunkPreload,
  type PostMountAndroidBridge,
  type PostMountContainerLike,
  type PostMountDocumentLike,
  type PostMountWindowLike,
} from "../src/post-mount-recovery.ts";

interface FakeElement {
  id: string;
  tagName: string;
  textContent: string;
  disabled?: boolean;
  type?: string;
  style: { cssText: string };
  dataset: Record<string, string>;
  attrs: Map<string, string>;
  children: FakeElement[];
  parent: FakeElement | null;
  listeners: Map<string, Array<() => void>>;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  addEventListener(type: string, fn: () => void): void;
  append(...nodes: FakeElement[]): void;
  remove(): void;
}

function makeFakeElement(tagName: string): FakeElement {
  const el: FakeElement = {
    id: "",
    tagName: tagName.toUpperCase(),
    textContent: "",
    style: { cssText: "" },
    dataset: {},
    attrs: new Map(),
    children: [],
    parent: null,
    listeners: new Map(),
    setAttribute(name, value) {
      el.attrs.set(name, value);
      if (name === "id") el.id = value;
    },
    getAttribute(name) {
      return el.attrs.get(name) ?? null;
    },
    hasAttribute(name) {
      return el.attrs.has(name);
    },
    addEventListener(type, fn) {
      const list = el.listeners.get(type) ?? [];
      list.push(fn);
      el.listeners.set(type, list);
    },
    append(...nodes) {
      for (const child of nodes) {
        child.parent = el;
        el.children.push(child);
      }
    },
    remove() {
      if (!el.parent) return;
      el.parent.children = el.parent.children.filter((c) => c !== el);
      el.parent = null;
    },
  };
  return el;
}

function findById(root: FakeElement, id: string): FakeElement | null {
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function findByAttr(root: FakeElement, attr: string, value: string): FakeElement | null {
  if (root.attrs.get(attr) === value) return root;
  for (const child of root.children) {
    const found = findByAttr(child, attr, value);
    if (found) return found;
  }
  return null;
}

function createHarness(
  opts: {
    initialChildren?: number;
    visibilityState?: string;
    sessionData?: Map<string, string>;
    androidSwitcher?: () => void;
    mobileBridge?: PostMountAndroidBridge;
    androidBridge?: PostMountAndroidBridge;
    language?: string;
    onLine?: boolean;
  } = {},
) {
  let childCount = opts.initialChildren ?? 1;
  let visibilityState = opts.visibilityState ?? "visible";
  let onLine = opts.onLine ?? true;
  let reloadCount = 0;
  let observerDisconnected = false;
  let observerCallback: (() => void) | null = null;
  const swMessages: unknown[] = [];
  const deletedCaches: string[] = [];
  const sessionData = opts.sessionData ?? new Map<string, string>();
  const winListeners = new Map<string, Set<(event: Event) => void>>();
  const docListeners = new Map<string, Set<() => void>>();

  const documentElement = makeFakeElement("html");
  const body = makeFakeElement("body");
  documentElement.append(body);

  const doc: PostMountDocumentLike = {
    get visibilityState() {
      return visibilityState;
    },
    body: body as unknown as HTMLElement,
    documentElement: documentElement as unknown as HTMLElement,
    getElementById: (id) => findById(documentElement, id) as unknown as HTMLElement | null,
    createElement: (tag) => makeFakeElement(tag) as unknown as HTMLElement,
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const container: PostMountContainerLike = {
    get childElementCount() {
      return childCount;
    },
    ownerDocument: doc,
  };

  class FakeMutationObserver {
    constructor(cb: () => void) {
      observerCallback = cb;
    }
    observe() {}
    disconnect() {
      observerDisconnected = true;
    }
    takeRecords() {
      return [];
    }
  }

  const win: PostMountWindowLike = {
    location: {
      reload: () => {
        reloadCount += 1;
      },
    },
    navigator: {
      language: opts.language ?? "zh-CN",
      get onLine() {
        return onLine;
      },
      serviceWorker: {
        controller: {
          postMessage: (msg) => swMessages.push(msg),
        },
      },
    },
    caches: {
      delete: async (name) => {
        deletedCaches.push(name);
        return true;
      },
    },
    sessionStorage: {
      getItem: (key) => sessionData.get(key) ?? null,
      setItem: (key, value) => {
        sessionData.set(key, value);
      },
      removeItem: (key) => {
        sessionData.delete(key);
      },
    },
    matchMedia: () => ({ matches: false }),
    MutationObserver: FakeMutationObserver as unknown as typeof MutationObserver,
    ...(opts.mobileBridge ? { __codexhostMobileHostSwitcher: opts.mobileBridge } : {}),
    ...(opts.androidBridge
      ? { __codexhostAndroidHostSwitcher: opts.androidBridge }
      : opts.androidSwitcher
        ? { __codexhostAndroidHostSwitcher: { openHostSwitcher: opts.androidSwitcher } }
        : {}),
    addEventListener(type, fn) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };

  return {
    doc,
    win,
    container,
    documentElement,
    swMessages,
    deletedCaches,
    sessionData,
    get reloadCount() {
      return reloadCount;
    },
    get observerDisconnected() {
      return observerDisconnected;
    },
    get winListenerCount() {
      return [...winListeners.values()].reduce((sum, set) => sum + set.size, 0);
    },
    get docListenerCount() {
      return [...docListeners.values()].reduce((sum, set) => sum + set.size, 0);
    },
    setChildCount(next: number) {
      childCount = next;
      observerCallback?.();
    },
    setVisibility(next: string) {
      visibilityState = next;
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn();
    },
    setOnLine(next: boolean) {
      onLine = next;
    },
    emitWindowEvent(type: string, extra?: Record<string, unknown>) {
      let prevented = false;
      const event = {
        type,
        ...extra,
        preventDefault: () => {
          prevented = true;
        },
      } as unknown as Event;
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(event);
      return { prevented };
    },
  };
}

describe("installPostMountRecovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a recovery overlay with cache-clearing reload and Android host switcher when #root empties after mount", async () => {
    vi.useFakeTimers();
    let receiver: unknown;
    const openHostSwitcher = vi.fn(function (this: unknown) {
      receiver = this;
    });
    const h = createHarness({ initialChildren: 1, androidSwitcher: openHostSwitcher });
    const dispose = installPostMountRecovery({
      container: h.container,
      document: h.doc,
      window: h.win,
      emptyGraceMs: 500,
    });

    // Transient empty root that recovers before emptyGraceMs does not flash an overlay.
    h.setChildCount(0);
    vi.advanceTimersByTime(300);
    expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();
    h.setChildCount(1);
    vi.advanceTimersByTime(500);
    expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

    // Persistent empty root past emptyGraceMs displays the recovery overlay.
    h.setChildCount(0);
    vi.advanceTimersByTime(500);
    const overlay = findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID);
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-recovery-kind")).toBe("empty-root");

    const switchBtn = findByAttr(overlay!, "data-post-mount-action", "switch-host");
    expect(switchBtn).not.toBeNull();
    for (const click of switchBtn!.listeners.get("click") ?? []) click();
    expect(openHostSwitcher).toHaveBeenCalledTimes(1);
    expect(receiver).toBe(h.win.__codexhostAndroidHostSwitcher);

    const reloadBtn = findByAttr(overlay!, "data-post-mount-action", "reload");
    expect(reloadBtn).not.toBeNull();
    for (const click of reloadBtn!.listeners.get("click") ?? []) click();
    await vi.runAllTimersAsync();
    expect(h.swMessages).toEqual([{ type: "codexhost/clear-shell-cache" }]);
    expect(h.deletedCaches).toEqual(["codexhost-shell-v1", "codexhost-assets-v1"]);
    expect(h.reloadCount).toBe(1);

    // If #root mounts content again, overlay disappears automatically.
    h.setChildCount(1);
    expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

    dispose();
    expect(h.observerDisconnected).toBe(true);
    expect(h.winListenerCount).toBe(0);
    expect(h.docListenerCount).toBe(0);
  });

  it("defers empty-root overlay while hidden and suppresses recovery during pagehide teardown", () => {
    vi.useFakeTimers();
    const h = createHarness({ initialChildren: 1, visibilityState: "hidden" });
    const dispose = installPostMountRecovery({
      container: h.container,
      document: h.doc,
      window: h.win,
      emptyGraceMs: 400,
    });

    h.setChildCount(0);
    vi.advanceTimersByTime(1000);
    expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

    h.setVisibility("visible");
    vi.advanceTimersByTime(400);
    expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).not.toBeNull();
    dispose();

    const h2 = createHarness({ initialChildren: 1 });
    const dispose2 = installPostMountRecovery({
      container: h2.container,
      document: h2.doc,
      window: h2.win,
      emptyGraceMs: 400,
    });
    h2.emitWindowEvent("pagehide");
    h2.setChildCount(0);
    vi.advanceTimersByTime(1000);
    expect(findById(h2.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

    // BFCache restore via pageshow re-arms the watchdog.
    h2.emitWindowEvent("pageshow", { persisted: true });
    vi.advanceTimersByTime(400);
    expect(findById(h2.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).not.toBeNull();
    dispose2();
  });

  it("auto-reloads once on vite:preloadError after clearing caches, shows overlay on repeat, and clears flag after stable mount", async () => {
    vi.useFakeTimers();
    const sharedSession = new Map<string, string>();

    // First preload failure: preventDefault + clear caches + auto-reload once.
    const first = createHarness({ sessionData: sharedSession });
    const disposeFirst = installPostMountRecovery({
      container: first.container,
      document: first.doc,
      window: first.win,
      stableClearMs: 5000,
    });
    const ev1 = first.emitWindowEvent("vite:preloadError");
    expect(ev1.prevented).toBe(true);
    await vi.runAllTimersAsync();
    expect(first.swMessages).toEqual([{ type: "codexhost/clear-shell-cache" }]);
    expect(first.deletedCaches).toEqual(["codexhost-shell-v1", "codexhost-assets-v1"]);
    expect(first.reloadCount).toBe(1);
    expect(sharedSession.get(PRELOAD_RECOVERY_STORAGE_KEY)).toBe("1");
    disposeFirst();

    // Repeated preload failure in same session does not loop; renders visible overlay instead.
    const second = createHarness({ sessionData: sharedSession });
    const disposeSecond = installPostMountRecovery({
      container: second.container,
      document: second.doc,
      window: second.win,
      stableClearMs: 5000,
    });
    const ev2 = second.emitWindowEvent("vite:preloadError");
    expect(ev2.prevented).toBe(true);
    await vi.runAllTimersAsync();
    expect(second.reloadCount).toBe(0);
    const overlay = findById(second.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID);
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-recovery-kind")).toBe("preload-error");
    const dismissBtn = findByAttr(overlay!, "data-post-mount-action", "dismiss");
    expect(dismissBtn).not.toBeNull();
    for (const click of dismissBtn!.listeners.get("click") ?? []) click();
    expect(findById(second.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();
    disposeSecond();

    // While offline, vite:preloadError preserves local caches, skips auto-reload, and shows a dismissible notice.
    const offline = createHarness({ onLine: false });
    const disposeOffline = installPostMountRecovery({
      container: offline.container,
      document: offline.doc,
      window: offline.win,
    });
    const evOffline = offline.emitWindowEvent("vite:preloadError");
    expect(evOffline.prevented).toBe(true);
    await vi.runAllTimersAsync();
    expect(offline.swMessages).toEqual([]);
    expect(offline.deletedCaches).toEqual([]);
    expect(offline.reloadCount).toBe(0);
    expect(offline.sessionData.has(PRELOAD_RECOVERY_STORAGE_KEY)).toBe(false);
    const offlineOverlay = findById(offline.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID);
    expect(offlineOverlay?.getAttribute("data-recovery-offline")).toBe("true");
    const offlineDismiss = findByAttr(offlineOverlay!, "data-post-mount-action", "dismiss");
    expect(offlineDismiss).not.toBeNull();
    for (const click of offlineDismiss!.listeners.get("click") ?? []) click();
    expect(findById(offline.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

    // Once back online, a subsequent preload error performs the normal one-shot cache-clearing reload.
    offline.setOnLine(true);
    offline.emitWindowEvent("vite:preloadError");
    await vi.runAllTimersAsync();
    expect(offline.swMessages).toEqual([{ type: "codexhost/clear-shell-cache" }]);
    expect(offline.deletedCaches).toEqual(["codexhost-shell-v1", "codexhost-assets-v1"]);
    expect(offline.reloadCount).toBe(1);
    disposeOffline();

    // A subsequent healthy mount clears the preload flag after a full stableClearMs window,
    // and resets the window if the root briefly empties mid-window.
    const third = createHarness({ sessionData: sharedSession, initialChildren: 1 });
    const disposeThird = installPostMountRecovery({
      container: third.container,
      document: third.doc,
      window: third.win,
      stableClearMs: 5000,
    });
    expect(sharedSession.get(PRELOAD_RECOVERY_STORAGE_KEY)).toBe("1");
    vi.advanceTimersByTime(3000);
    third.setChildCount(0);
    third.setChildCount(1);
    vi.advanceTimersByTime(2500);
    expect(sharedSession.get(PRELOAD_RECOVERY_STORAGE_KEY)).toBe("1");
    vi.advanceTimersByTime(2500);
    expect(sharedSession.has(PRELOAD_RECOVERY_STORAGE_KEY)).toBe(false);
    disposeThird();
  });

  it("keeps a handled dynamic import local and matches only the original unhandled error", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const dispose = installPostMountRecovery({ container: h.container, window: h.win });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handled = new TypeError("Importing a module script failed.");
    const unhandled = new TypeError(handled.message);
    try {
      // Vite rethrows the payload to the caller only if its event is not canceled.
      expect(h.emitWindowEvent("vite:preloadError", { payload: handled }).prevented).toBe(false);
      expect(h.emitWindowEvent("unhandledrejection", { reason: unhandled }).prevented).toBe(false);
      await vi.runAllTimersAsync();
      expect(h.deletedCaches).toEqual([]);
      expect(h.swMessages).toEqual([]);
      expect(h.reloadCount).toBe(0);
      expect(h.sessionData.has(PRELOAD_RECOVERY_STORAGE_KEY)).toBe(false);
      expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

      // An unrelated optional import may still be pending when another chunk fails.
      const release = enterOptionalChunkPreload(h.win);
      h.emitWindowEvent("vite:preloadError", { payload: unhandled });
      release();
      h.emitWindowEvent("unhandledrejection", { reason: unhandled });
      await vi.runAllTimersAsync();
      expect(h.reloadCount).toBe(1);
    } finally {
      dispose();
      errorSpy.mockRestore();
    }
  });

  it("prefers native hardReload on mobile/android bridges, clears preload flag on manual reload, and logs diagnostic payload", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const sharedSession = new Map<string, string>();
      let hardReloadReceiver: unknown;
      const mobileHardReload = vi.fn(function (this: unknown) {
        hardReloadReceiver = this;
      });
      const mobileBridge: PostMountAndroidBridge = {
        openHostSwitcher: vi.fn(),
        hardReload: mobileHardReload,
      };

      // Auto-recovery on first preload error invokes native hardReload instead of location.reload().
      const first = createHarness({ sessionData: sharedSession, mobileBridge });
      const disposeFirst = installPostMountRecovery({
        container: first.container,
        document: first.doc,
        window: first.win,
      });
      const payload = new TypeError("Importing a module script failed.");
      first.emitWindowEvent("vite:preloadError", { payload });
      first.emitWindowEvent("unhandledrejection", { reason: payload });
      await vi.runAllTimersAsync();
      expect(errorSpy).toHaveBeenCalledWith("codexhost preload error", payload);
      expect(mobileHardReload).toHaveBeenCalledTimes(1);
      expect(hardReloadReceiver).toBe(mobileBridge);
      expect(first.reloadCount).toBe(0);
      expect(sharedSession.get(PRELOAD_RECOVERY_STORAGE_KEY)).toBe("1");
      disposeFirst();

      // Clicking "Reload" on the repeat overlay clears PRELOAD_RECOVERY_STORAGE_KEY and calls native hardReload.
      const second = createHarness({ sessionData: sharedSession, mobileBridge });
      const disposeSecond = installPostMountRecovery({
        container: second.container,
        document: second.doc,
        window: second.win,
      });
      // After the automatic reload, a handled import must not cover the restored chat.
      const handled = new TypeError(payload.message);
      second.emitWindowEvent("vite:preloadError", { payload: handled });
      await vi.advanceTimersByTimeAsync(2000);
      expect(findById(second.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();
      expect(sharedSession.get(PRELOAD_RECOVERY_STORAGE_KEY)).toBe("1");
      expect(second.deletedCaches).toEqual([]);
      expect(mobileHardReload).toHaveBeenCalledTimes(1);

      second.emitWindowEvent("vite:preloadError", { payload });
      second.emitWindowEvent("error", { error: payload });
      await vi.runAllTimersAsync();
      const overlay = findById(second.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID);
      expect(overlay).not.toBeNull();
      const reloadBtn = findByAttr(overlay!, "data-post-mount-action", "reload");
      expect(reloadBtn).not.toBeNull();
      for (const click of reloadBtn!.listeners.get("click") ?? []) click();
      await vi.runAllTimersAsync();
      expect(sharedSession.has(PRELOAD_RECOVERY_STORAGE_KEY)).toBe(false);
      expect(mobileHardReload).toHaveBeenCalledTimes(2);
      expect(second.reloadCount).toBe(0);
      disposeSecond();

      // Compatibility alias __codexhostAndroidHostSwitcher.hardReload is also honored.
      const androidHardReload = vi.fn();
      const third = createHarness({ androidBridge: { hardReload: androidHardReload } });
      const disposeThird = installPostMountRecovery({
        container: third.container,
        document: third.doc,
        window: third.win,
      });
      third.emitWindowEvent("vite:preloadError", { payload });
      third.emitWindowEvent("unhandledrejection", { reason: payload });
      await vi.runAllTimersAsync();
      expect(androidHardReload).toHaveBeenCalledTimes(1);
      expect(third.reloadCount).toBe(0);
      disposeThird();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("ignores vite:preloadError while an optional degradable chunk preload is active, without breaking fatal chunk recovery", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = createHarness();
      const dispose = installPostMountRecovery({
        container: h.container,
        document: h.doc,
        window: h.win,
      });

      const optionalErr = new TypeError("Importing a module script failed.");
      let optionalPrevented = true;
      await expect(
        withOptionalChunkPreload(async () => {
          const ev = h.emitWindowEvent("vite:preloadError", { payload: optionalErr });
          optionalPrevented = ev.prevented;
          throw optionalErr;
        }, h.win),
      ).rejects.toThrow("Importing a module script failed.");

      expect(optionalPrevented).toBe(false);
      expect(errorSpy).toHaveBeenCalledWith("codexhost preload error", optionalErr);
      expect(h.reloadCount).toBe(0);
      expect(h.sessionData.has(PRELOAD_RECOVERY_STORAGE_KEY)).toBe(false);
      expect(findById(h.documentElement, POST_MOUNT_RECOVERY_OVERLAY_ID)).toBeNull();

      // Nested/manual enterOptionalChunkPreload releases cleanly and is idempotent.
      const release = enterOptionalChunkPreload(h.win);
      const suppressed = h.emitWindowEvent("vite:preloadError", { payload: optionalErr });
      expect(suppressed.prevented).toBe(false);
      release();
      release();

      // Once outside the optional preload scope, a fatal chunk error still triggers normal recovery.
      const payload = new Error("fatal chunk");
      expect(h.emitWindowEvent("vite:preloadError", { payload }).prevented).toBe(false);
      expect(h.emitWindowEvent("unhandledrejection", { reason: payload }).prevented).toBe(true);
      await vi.runAllTimersAsync();
      expect(h.reloadCount).toBe(1);
      dispose();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
