import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EXTENSION_POSITION_VERSION,
  EXTENSION_WINDOW_IPC,
  createExtensionWindowManager,
  isAllowedExtensionNavigation,
  isOnScreen,
  isValidExtensionRecoveryUrl,
  isWaylandEnvironment,
  resolveClickThroughMode,
  resolveInitialPosition,
  validateExtensionWindowOpenPayload,
  validateHitRegions,
  type ExtensionWindowElectronDeps,
  type ManagedBrowserWindowLike,
  type ManagedBrowserWindowOptions,
  type ManagedIpcEventLike,
  type ManagedScreenDisplayLike,
  type ManagedSessionLike,
  type WindowPosition,
} from "../src/main/extension-window.js";
import { CRASH_CLOSE_SENTINEL_URL, CRASH_RETRY_SENTINEL_URL } from "../src/main/core/recovery.js";
import type { RenderProcessGoneDiagnosticInput } from "../src/main/core/startup-log.js";
import {
  installExtensionWindowBridge,
  type ExtensionWindowBridgeApi,
  type PreloadPointerEventLike,
} from "../src/preload/extension-window-preload.js";

class MockBrowserWindow implements ManagedBrowserWindowLike {
  static nextWebContentsId = 100;
  readonly options: ManagedBrowserWindowOptions;
  permissionRequestHandler:
    | ((
        webContents: unknown,
        permission: string,
        callback: (permissionGranted: boolean) => void,
        details?: unknown,
      ) => void)
    | null = null;
  permissionCheckHandler:
    | ((
        webContents: unknown,
        permission: string,
        requestingOrigin: string,
        details?: unknown,
      ) => boolean)
    | null = null;
  readonly session: ManagedSessionLike;
  readonly webContents: {
    readonly id: number;
    readonly session: ManagedSessionLike;
    getOSProcessId: () => number;
    getURL: () => string;
    isDestroyed: () => boolean;
    on: {
      (
        event: "will-navigate" | "will-redirect",
        listener: (event: { preventDefault(): void }, url: string) => void,
      ): void;
      (
        event: "render-process-gone",
        listener: (event: unknown, details: { reason?: string; exitCode?: number }) => void,
      ): void;
      (event: "did-finish-load" | "did-navigate", listener: (...args: unknown[]) => void): void;
    };
    setWindowOpenHandler: (handler: (details: { url: string }) => { action: "deny" }) => void;
  };
  readonly navListeners = new Map<
    "will-navigate" | "will-redirect",
    Array<(event: { preventDefault(): void }, url: string) => void>
  >();
  readonly crashListeners: Array<
    (event: unknown, details: { reason?: string; exitCode?: number }) => void
  > = [];
  windowOpenHandler: ((details: { url: string }) => { action: "deny" }) | null = null;
  readonly windowListeners = new Map<"moved" | "close" | "closed", Array<() => void>>();
  readonly ignoreCalls: Array<{ ignore: boolean; options?: { forward?: boolean } }> = [];
  loadedUrls: string[] = [];
  loadUrlImpl: ((url: string) => Promise<void>) | null = null;
  loadUrlCallCount = 0;
  currentUrl = "";
  osPid: number;
  shownInactiveCount = 0;
  shownCount = 0;
  destroyed = false;
  position: [number, number];

  constructor(options: ManagedBrowserWindowOptions) {
    this.options = options;
    this.position = [options.x ?? 0, options.y ?? 0];
    const id = ++MockBrowserWindow.nextWebContentsId;
    this.osPid = 5000 + id;
    this.session = {
      setPermissionRequestHandler: (handler) => {
        this.permissionRequestHandler = handler;
      },
      setPermissionCheckHandler: (handler) => {
        this.permissionCheckHandler = handler;
      },
    };
    this.webContents = {
      id,
      session: this.session,
      getOSProcessId: () => this.osPid,
      getURL: () => this.currentUrl,
      isDestroyed: () => this.destroyed,
      on: ((event: string, listener: (...args: unknown[]) => void) => {
        if (event === "will-navigate" || event === "will-redirect") {
          const list = this.navListeners.get(event) ?? [];
          list.push(listener as (event: { preventDefault(): void }, url: string) => void);
          this.navListeners.set(event, list);
        } else if (event === "render-process-gone") {
          this.crashListeners.push(
            listener as (event: unknown, details: { reason?: string; exitCode?: number }) => void,
          );
        }
      }) as MockBrowserWindow["webContents"]["on"],
      setWindowOpenHandler: (handler) => {
        this.windowOpenHandler = handler;
      },
    };
  }

  emitRenderProcessGone(details: { reason?: string; exitCode?: number }): void {
    for (const listener of [...this.crashListeners]) {
      listener({}, details);
    }
  }

  async loadURL(url: string): Promise<void> {
    this.loadUrlCallCount += 1;
    if (this.loadUrlImpl) {
      await this.loadUrlImpl(url);
      return;
    }
    this.loadedUrls.push(url);
    this.currentUrl = url;
  }

  show(): void {
    this.shownCount += 1;
  }

  showInactive(): void {
    this.shownInactiveCount += 1;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.windowListeners.get("closed") ?? []) listener();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getPosition(): [number, number] {
    return [this.position[0], this.position[1]];
  }

  setPosition(x: number, y: number): void {
    this.position = [x, y];
    for (const listener of this.windowListeners.get("moved") ?? []) listener();
  }

  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void {
    this.ignoreCalls.push({ ignore, ...(options ? { options } : {}) });
  }

  on(event: "moved" | "close" | "closed", listener: () => void): void {
    const list = this.windowListeners.get(event) ?? [];
    list.push(listener);
    this.windowListeners.set(event, list);
  }
}

function createMockElectron(
  displays: ManagedScreenDisplayLike[] = [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
  ],
) {
  const createdWindows: MockBrowserWindow[] = [];
  let cursor: WindowPosition = { x: 0, y: 0 };
  const handleMap = new Map<string, (event: ManagedIpcEventLike, ...args: unknown[]) => unknown>();
  const onMap = new Map<string, (event: ManagedIpcEventLike, ...args: unknown[]) => void>();

  class TrackedBrowserWindow extends MockBrowserWindow {
    constructor(options: ManagedBrowserWindowOptions) {
      super(options);
      createdWindows.push(this);
    }
  }

  const electron: ExtensionWindowElectronDeps = {
    BrowserWindow: TrackedBrowserWindow,
    screen: {
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0]!,
      getCursorScreenPoint: () => ({ ...cursor }),
    },
    ipcMain: {
      handle: (channel, listener) => {
        handleMap.set(channel, listener);
      },
      on: (channel, listener) => {
        onMap.set(channel, listener);
      },
    },
  };

  return {
    electron,
    createdWindows,
    setCursor(x: number, y: number) {
      cursor = { x, y };
    },
    invokeIpc(senderId: number, channel: string, ...args: unknown[]) {
      const handler = handleMap.get(channel);
      if (!handler) throw new Error(`Missing IPC handle: ${channel}`);
      return handler({ sender: { id: senderId } }, ...args);
    },
    sendIpc(senderId: number, channel: string, ...args: unknown[]) {
      const handler = onMap.get(channel);
      if (!handler) throw new Error(`Missing IPC on: ${channel}`);
      handler({ sender: { id: senderId } }, ...args);
    },
  };
}

function createMockPreloadWindow() {
  const listeners = new Map<string, Set<(event: PreloadPointerEventLike) => void>>();
  const docListeners = new Map<string, Set<(event: PreloadPointerEventLike) => void>>();
  const captured: number[] = [];
  const released: number[] = [];
  const dispatch = (
    map: Map<string, Set<(event: PreloadPointerEventLike) => void>>,
    type: string,
    event: PreloadPointerEventLike,
  ) => {
    for (const listener of [...(map.get(type) ?? [])]) {
      listener(event);
    }
  };
  return {
    captured,
    released,
    targetWindow: {
      addEventListener(type: string, listener: (event: PreloadPointerEventLike) => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: (event: PreloadPointerEventLike) => void) {
        listeners.get(type)?.delete(listener);
      },
      document: {
        documentElement: {
          addEventListener(type: string, listener: (event: PreloadPointerEventLike) => void) {
            const set = docListeners.get(type) ?? new Set();
            set.add(listener);
            docListeners.set(type, set);
          },
          removeEventListener(type: string, listener: (event: PreloadPointerEventLike) => void) {
            docListeners.get(type)?.delete(listener);
          },
          setPointerCapture(pointerId: number) {
            captured.push(pointerId);
          },
          releasePointerCapture(pointerId: number) {
            released.push(pointerId);
          },
        },
      },
    },
    emit(type: string, event: PreloadPointerEventLike = { clientX: 0, clientY: 0 }) {
      dispatch(listeners, type, event);
    },
    emitDoc(type: string, event: PreloadPointerEventLike = { clientX: 0, clientY: 0 }) {
      dispatch(docListeners, type, event);
    },
  };
}

describe("extension window validation and positioning", () => {
  it("validates loopback URLs, bounded integer sizes, windowId, and absolute positionPath", () => {
    const valid = validateExtensionWindowOpenPayload({
      windowId: "ext-0123456789abcdef",
      url: "http://127.0.0.1:41234/private/?theme=dark",
      width: 240,
      height: 280,
      positionPath: path.resolve("/tmp/ext/window-position.json"),
    });
    expect(valid.windowId).toBe("ext-0123456789abcdef");
    expect(valid.url.origin).toBe("http://127.0.0.1:41234");

    for (const badUrl of [
      "https://127.0.0.1:1234/",
      "http://localhost:1234/",
      "http://127.0.0.1/",
      "http://user@127.0.0.1:1234/",
      "file:///tmp/page.html",
      "https://example.com/",
    ]) {
      expect(() =>
        validateExtensionWindowOpenPayload({
          windowId: "ext-1",
          url: badUrl,
          width: 240,
          height: 280,
          positionPath: "/tmp/pos.json",
        }),
      ).toThrow("loopback HTTP URL");
    }

    for (const badId of ["", "../escape", "bad id", "-leading-dash"]) {
      expect(() =>
        validateExtensionWindowOpenPayload({
          windowId: badId,
          url: "http://127.0.0.1:1234/",
          width: 240,
          height: 280,
          positionPath: "/tmp/pos.json",
        }),
      ).toThrow("window id");
    }

    for (const [width, height] of [
      [95, 240],
      [641, 240],
      [240, 95],
      [240, 641],
      [200.5, 240],
    ] as const) {
      expect(() =>
        validateExtensionWindowOpenPayload({
          windowId: "ext-1",
          url: "http://127.0.0.1:1234/",
          width,
          height,
          positionPath: "/tmp/pos.json",
        }),
      ).toThrow("Invalid window size");
    }

    expect(() =>
      validateExtensionWindowOpenPayload({
        windowId: "ext-1",
        url: "http://127.0.0.1:1234/",
        width: 240,
        height: 280,
        positionPath: "relative/position.json",
      }),
    ).toThrow("position path");
  });

  it("validates hit regions bounds, count limit, and strict keys", () => {
    expect(validateHitRegions([{ x: 0, y: 10, width: 120, height: 80 }])).toEqual([
      { x: 0, y: 10, width: 120, height: 80 },
    ]);
    expect(
      validateHitRegions(Array.from({ length: 16 }, () => ({ x: 0, y: 0, width: 10, height: 10 }))),
    ).toHaveLength(16);

    expect(() =>
      validateHitRegions(Array.from({ length: 17 }, () => ({ x: 0, y: 0, width: 10, height: 10 }))),
    ).toThrow("Invalid hit regions");
    expect(() => validateHitRegions([{ x: -1, y: 0, width: 10, height: 10 }])).toThrow(
      "Invalid hit regions",
    );
    expect(() => validateHitRegions([{ x: 0, y: 0, width: 641, height: 10 }])).toThrow(
      "Invalid hit regions",
    );
    expect(() => validateHitRegions([{ x: Number.NaN, y: 0, width: 10, height: 10 }])).toThrow(
      "Invalid hit regions",
    );
    expect(() => validateHitRegions([{ x: 0, y: 0, width: 10, height: 10, extra: 1 }])).toThrow(
      "Invalid hit regions",
    );
  });

  it("recovers multi-monitor positions and falls back to primary bottom-right when off-screen", () => {
    const screens = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: -1280, y: 0, width: 1280, height: 1024 },
    ];
    expect(isOnScreen({ x: -600, y: 100 }, { width: 240, height: 280 }, screens)).toBe(true);
    expect(isOnScreen({ x: 1900, y: 100 }, { width: 240, height: 280 }, screens)).toBe(false);
    expect(isOnScreen({ x: -600, y: 100 }, { width: 240, height: 280 }, screens.slice(0, 1))).toBe(
      false,
    );

    // Default placement: primary right margin 24, bottom margin 64.
    expect(resolveInitialPosition(null, { width: 240, height: 280 }, screens, screens[0])).toEqual({
      x: 1920 - 240 - 24,
      y: 1080 - 280 - 64,
    });
    // Saved off-screen position falls back to default placement.
    expect(
      resolveInitialPosition({ x: 3200, y: 100 }, { width: 240, height: 280 }, screens, screens[0]),
    ).toEqual({
      x: 1920 - 240 - 24,
      y: 1080 - 280 - 64,
    });
    // Valid saved position on secondary display is preserved.
    expect(
      resolveInitialPosition({ x: -600, y: 120 }, { width: 240, height: 280 }, screens, screens[0]),
    ).toEqual({ x: -600, y: 120 });

    // Legacy unversioned physical-pixel position on HiDPI display is divided by scaleFactor.
    const hidpiScreens = [{ x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2 }];
    expect(
      resolveInitialPosition(
        { x: 3200, y: 1400 },
        { width: 240, height: 280 },
        hidpiScreens,
        hidpiScreens[0],
      ),
    ).toEqual({ x: 1600, y: 700 });
    expect(
      resolveInitialPosition(
        { x: 640, y: 480 },
        { width: 240, height: 280 },
        hidpiScreens,
        hidpiScreens[0],
      ),
    ).toEqual({ x: 320, y: 240 });
    // Version 2 logical DIP position on HiDPI display is used directly without scaling.
    expect(
      resolveInitialPosition(
        { version: EXTENSION_POSITION_VERSION, x: 320, y: 240 },
        { width: 240, height: 280 },
        hidpiScreens,
        hidpiScreens[0],
      ),
    ).toEqual({ x: 320, y: 240 });
    // Out-of-bounds legacy HiDPI position still falls back to primary bottom-right.
    expect(
      resolveInitialPosition(
        { x: 9000, y: 9000 },
        { width: 240, height: 280 },
        hidpiScreens,
        hidpiScreens[0],
      ),
    ).toEqual({
      x: 1920 - 240 - 24,
      y: 1080 - 280 - 64,
    });
  });

  it("selects click-through strategy per platform and display server", () => {
    expect(isWaylandEnvironment("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(isWaylandEnvironment("linux", { XDG_SESSION_TYPE: "Wayland" })).toBe(true);
    expect(isWaylandEnvironment("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" })).toBe(false);
    expect(isWaylandEnvironment("darwin", { WAYLAND_DISPLAY: "wayland-0" })).toBe(false);

    expect(resolveClickThroughMode("darwin", {})).toBe("forward");
    expect(resolveClickThroughMode("win32", {})).toBe("forward");
    expect(resolveClickThroughMode("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" })).toBe(
      "poll",
    );
    expect(resolveClickThroughMode("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe("none");
  });

  it("locks navigation strictly to original origin, pathname, and search", () => {
    const allowed = new URL("http://127.0.0.1:41234/ext/pet?v=1");
    expect(isAllowedExtensionNavigation(allowed, "http://127.0.0.1:41234/ext/pet?v=1")).toBe(true);
    expect(isAllowedExtensionNavigation(allowed, "http://127.0.0.1:41234/ext/pet?v=1#idle")).toBe(
      true,
    );
    expect(isAllowedExtensionNavigation(allowed, "http://127.0.0.1:41234/ext/pet?v=2")).toBe(false);
    expect(isAllowedExtensionNavigation(allowed, "http://127.0.0.1:41234/other?v=1")).toBe(false);
    expect(isAllowedExtensionNavigation(allowed, "http://127.0.0.1:9999/ext/pet?v=1")).toBe(false);
    expect(isAllowedExtensionNavigation(allowed, "https://example.com/")).toBe(false);
  });
});

describe("createExtensionWindowManager and preload bridge", () => {
  it("creates hardened frameless window, migrates legacy HiDPI position, enforces navigation lock, and persists version 2 position atomically", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-mgr-"));
    const positionPath = path.join(dir, "window-position.json");
    // Legacy unversioned physical coordinates on 2x HiDPI display -> logical (320, 240).
    await writeFile(positionPath, JSON.stringify({ x: 640, y: 480 }));

    const mock = createMockElectron([
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
    ]);
    const manager = createExtensionWindowManager({
      platform: "darwin",
      env: {},
      preloadPath: "/abs/extension-window-preload.cjs",
      electron: mock.electron,
    });

    try {
      await manager.open({
        windowId: "ext-abcdef0123456789",
        url: "http://127.0.0.1:43210/widget?x=1",
        width: 240,
        height: 280,
        positionPath,
      });

      expect(mock.createdWindows).toHaveLength(1);
      const win = mock.createdWindows[0]!;
      expect(win.options).toMatchObject({
        width: 240,
        height: 280,
        x: 320,
        y: 240,
        frame: false,
        transparent: true,
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        closable: false,
        focusable: true,
        show: false,
      });
      expect(win.options.webPreferences).toMatchObject({
        preload: "/abs/extension-window-preload.cjs",
        partition: "persist:extwin-ext-abcdef0123456789",
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      });
      expect(win.options.webPreferences.additionalArguments).toEqual([
        "--codexhost-click-through=1",
        "--codexhost-click-through-mode=forward",
      ]);
      expect(win.shownInactiveCount).toBe(1);
      expect(win.shownCount).toBe(0);

      // Navigation lock denies external / changed paths and allows hash navigation on same URL.
      let prevented = false;
      win.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => (prevented = true) },
        "https://evil.example/",
      );
      expect(prevented).toBe(true);

      prevented = false;
      win.navListeners.get("will-redirect")![0]!(
        { preventDefault: () => (prevented = true) },
        "http://127.0.0.1:43210/other",
      );
      expect(prevented).toBe(true);

      prevented = false;
      win.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => (prevented = true) },
        "http://127.0.0.1:43210/widget?x=1#pose",
      );
      expect(prevented).toBe(false);

      expect(win.windowOpenHandler!({ url: "http://127.0.0.1:43210/" })).toEqual({
        action: "deny",
      });

      // Isolated persistent session installs both permission handlers and denies by default.
      expect(win.permissionRequestHandler).not.toBeNull();
      expect(win.permissionCheckHandler).not.toBeNull();
      for (const permission of [
        "media",
        "notifications",
        "geolocation",
        "clipboard-read",
        "fullscreen",
      ]) {
        let granted: boolean | null = null;
        win.permissionRequestHandler!(win.webContents, permission, (allowed) => {
          granted = allowed;
        });
        expect(granted, `request ${permission}`).toBe(false);
        expect(
          win.permissionCheckHandler!(win.webContents, permission, "http://127.0.0.1:43210"),
          `check ${permission}`,
        ).toBe(false);
      }

      // Unauthorized sender cannot manipulate hit regions or drag.
      expect(() => mock.invokeIpc(999999, EXTENSION_WINDOW_IPC.hitRegions, [])).toThrow(
        "Invalid extension window",
      );
      expect(() => mock.invokeIpc(999999, EXTENSION_WINDOW_IPC.dragStart)).toThrow(
        "Invalid extension window",
      );

      // Move window and close -> persisted atomically with version 2.
      win.setPosition(510, 420);
      await manager.close("ext-abcdef0123456789");
      expect(win.destroyed).toBe(true);
      expect(JSON.parse(await readFile(positionPath, "utf8"))).toEqual({
        version: EXTENSION_POSITION_VERSION,
        x: 510,
        y: 420,
      });
    } finally {
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports macOS/Windows forward click-through and dragging end-to-end with preload bridge", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-forward-"));
    const positionPath = path.join(dir, "window-position.json");
    const mock = createMockElectron();
    mock.setCursor(10, 10);

    const manager = createExtensionWindowManager({
      platform: "darwin",
      env: {},
      preloadPath: "/abs/extension-window-preload.cjs",
      electron: mock.electron,
    });

    try {
      await manager.open({
        windowId: "ext-pet",
        url: "http://127.0.0.1:43211/",
        width: 240,
        height: 280,
        positionPath,
      });
      const win = mock.createdWindows[0]!;
      const senderId = win.webContents.id;

      let exposedKey = "";
      let exposedApi: ExtensionWindowBridgeApi | undefined;
      const preloadWin = createMockPreloadWindow();
      installExtensionWindowBridge({
        contextBridge: {
          exposeInMainWorld(key, api) {
            exposedKey = key;
            exposedApi = api as ExtensionWindowBridgeApi;
          },
        },
        ipcRenderer: {
          invoke: async (channel, ...args) => mock.invokeIpc(senderId, channel, ...args),
          send: (channel, ...args) => mock.sendIpc(senderId, channel, ...args),
        },
        targetWindow: preloadWin.targetWindow,
        argv: win.options.webPreferences.additionalArguments,
        platform: "darwin",
      });

      expect(exposedKey).toBe("codexhostWindow");
      expect(Object.isFrozen(exposedApi)).toBe(true);
      expect(exposedApi!.clickThroughSupported).toBe(true);

      // Register hit region [40..140, 40..140]. Cursor is outside -> immediate click-through with forward: true.
      const accepted = await exposedApi!.setHitRegions([{ x: 40, y: 40, width: 100, height: 100 }]);
      expect(accepted).toBe(true);
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: true, options: { forward: true } });

      // Pointer moves inside hit region -> disables click-through.
      preloadWin.emit("pointermove", { clientX: 60, clientY: 60 });
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: false });

      // Pointer moves outside hit region -> re-enables click-through with forward: true.
      preloadWin.emit("pointermove", { clientX: 5, clientY: 5 });
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: true, options: { forward: true } });

      // Drag flow: pointerdown -> startDragging -> pointermove -> pointerup persists new position.
      const [initialX, initialY] = win.getPosition();
      mock.setCursor(initialX + 60, initialY + 60);
      preloadWin.emit("pointerdown", { clientX: 60, clientY: 60, pointerId: 7 });
      await exposedApi!.startDragging();
      expect(preloadWin.captured).toEqual([7]);
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: false });

      mock.setCursor(initialX + 110, initialY + 90);
      preloadWin.emit("pointermove", { clientX: 110, clientY: 90, buttons: 1 });
      expect(win.getPosition()).toEqual([initialX + 50, initialY + 30]);

      // Move cursor outside hit region before releasing -> click-through restored & position persisted.
      mock.setCursor(initialX + 55, initialY + 35);
      preloadWin.emit("pointerup", { clientX: 5, clientY: 5 });
      expect(preloadWin.released).toEqual([7]);
      expect(JSON.parse(await readFile(positionPath, "utf8"))).toEqual({
        version: EXTENSION_POSITION_VERSION,
        x: initialX + 50,
        y: initialY + 30,
      });
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: true, options: { forward: true } });
    } finally {
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("disables click-through on Linux Wayland while still validating hit regions", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-wayland-"));
    const positionPath = path.join(dir, "window-position.json");
    const mock = createMockElectron();

    const manager = createExtensionWindowManager({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      preloadPath: "/abs/extension-window-preload.cjs",
      electron: mock.electron,
    });

    try {
      await manager.open({
        windowId: "ext-wayland",
        url: "http://127.0.0.1:43212/",
        width: 200,
        height: 200,
        positionPath,
      });
      const win = mock.createdWindows[0]!;
      expect(win.options.webPreferences.additionalArguments).toEqual([
        "--codexhost-click-through=0",
        "--codexhost-click-through-mode=none",
      ]);

      expect(() =>
        mock.invokeIpc(win.webContents.id, EXTENSION_WINDOW_IPC.hitRegions, [
          { x: -5, y: 0, width: 10, height: 10 },
        ]),
      ).toThrow("Invalid hit regions");

      const supported = mock.invokeIpc(win.webContents.id, EXTENSION_WINDOW_IPC.hitRegions, [
        { x: 10, y: 10, width: 50, height: 50 },
      ]);
      expect(supported).toBe(false);
      expect(win.ignoreCalls).toHaveLength(0);
    } finally {
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses 40ms cursor polling on Linux X11 and clears interval on close", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-x11-"));
    const positionPath = path.join(dir, "window-position.json");
    const mock = createMockElectron();
    const intervals = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;
    const clearedIds: number[] = [];

    const manager = createExtensionWindowManager({
      platform: "linux",
      env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
      preloadPath: "/abs/extension-window-preload.cjs",
      electron: mock.electron,
      timers: {
        setInterval: (fn, ms) => {
          const id = nextTimerId++;
          intervals.set(id, { fn, ms });
          return id as unknown as ReturnType<typeof setInterval>;
        },
        clearInterval: (id) => {
          const numeric = id as unknown as number;
          clearedIds.push(numeric);
          intervals.delete(numeric);
        },
      },
    });

    try {
      await manager.open({
        windowId: "ext-x11",
        url: "http://127.0.0.1:43213/",
        width: 200,
        height: 200,
        positionPath,
      });
      const win = mock.createdWindows[0]!;
      const [originX, originY] = win.getPosition();
      expect(win.options.webPreferences.additionalArguments).toEqual([
        "--codexhost-click-through=1",
        "--codexhost-click-through-mode=poll",
      ]);

      // Start with cursor outside the hit region.
      mock.setCursor(originX + 5, originY + 5);
      const accepted = mock.invokeIpc(win.webContents.id, EXTENSION_WINDOW_IPC.hitRegions, [
        { x: 50, y: 50, width: 80, height: 80 },
      ]);
      expect(accepted).toBe(true);
      expect(intervals.size).toBe(1);
      const [timerId, entry] = [...intervals.entries()][0]!;
      expect(entry.ms).toBe(40);
      // Immediate check on X11 does NOT pass `{ forward: true }`.
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: true });

      // Move cursor inside hit region and tick the 40ms poller.
      mock.setCursor(originX + 80, originY + 80);
      entry.fn();
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: false });

      // Move cursor back outside and tick.
      mock.setCursor(originX + 190, originY + 190);
      entry.fn();
      expect(win.ignoreCalls.at(-1)).toEqual({ ignore: true });

      await manager.close("ext-x11");
      expect(clearedIds).toContain(timerId);
      expect(intervals.size).toBe(0);
    } finally {
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("logs a clear diagnostic error when the resolved extension preload file is missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-missing-preload-"));
    const positionPath = path.join(dir, "window-position.json");
    const missingPreload = path.join(dir, "preload", "extension-window-preload.cjs");
    const mock = createMockElectron();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const manager = createExtensionWindowManager({
      platform: "darwin",
      env: {},
      preloadPath: missingPreload,
      electron: mock.electron,
    });

    try {
      await manager.open({
        windowId: "ext-missing-preload",
        url: "http://127.0.0.1:43214/",
        width: 200,
        height: 200,
        positionPath,
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(missingPreload));
    } finally {
      errorSpy.mockRestore();
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("recovers extension windows with independent circuit breaker, strict URL re-validation, sanitized diagnostics, and closed-window guard", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-crash-"));
    const posA = path.join(dir, "pos-a.json");
    const posB = path.join(dir, "pos-b.json");
    const mock = createMockElectron();
    const diagnostics: RenderProcessGoneDiagnosticInput[] = [];
    let currentTime = 10_000;
    let allowRecovery = true;

    const manager = createExtensionWindowManager({
      platform: "darwin",
      env: {},
      preloadPath: "/abs/extension-window-preload.cjs",
      electron: mock.electron,
      getLocale: () => "zh-CN",
      now: () => currentTime,
      isRecoveryUrlAllowed: () => allowRecovery,
      onRenderProcessGone: (event) => diagnostics.push(event),
    });

    const urlA = "http://127.0.0.1:43220/widget?token=ext-secret-a";
    const urlB = "http://127.0.0.1:43221/pet?token=ext-secret-b";

    try {
      expect(isValidExtensionRecoveryUrl(new URL(urlA), urlA)).toBe(true);
      expect(
        isValidExtensionRecoveryUrl(
          new URL(urlA),
          "https://127.0.0.1:43220/widget?token=ext-secret-a",
        ),
      ).toBe(false);
      expect(isValidExtensionRecoveryUrl(new URL(urlA), "http://127.0.0.1:43220/other")).toBe(
        false,
      );

      await manager.open({
        windowId: "ext-a",
        url: urlA,
        width: 240,
        height: 280,
        positionPath: posA,
      });
      await manager.open({
        windowId: "ext-b",
        url: urlB,
        width: 240,
        height: 280,
        positionPath: posB,
      });

      const winA = mock.createdWindows[0]!;
      const winB = mock.createdWindows[1]!;
      expect(manager.hasOpenWindows?.()).toBe(true);
      expect(manager.getRendererPids?.()).toEqual([winA.osPid, winB.osPid]);

      // Enable click-through on A to verify crash recovery resets it so the window stays interactive
      mock.setCursor(0, 0);
      mock.invokeIpc(winA.webContents.id, EXTENSION_WINDOW_IPC.hitRegions, [
        { x: 100, y: 100, width: 50, height: 50 },
      ]);
      expect(winA.ignoreCalls.at(-1)?.ignore).toBe(true);

      // 3 crashes within 60s on ext-a auto-reload ONLY urlA (never homeLogin)
      for (let i = 0; i < 3; i += 1) {
        currentTime += 1_000;
        winA.emitRenderProcessGone({ reason: "oom", exitCode: 137 });
        expect(winA.loadedUrls.at(-1)).toBe(urlA);
      }
      expect(winA.ignoreCalls.at(-1)?.ignore).toBe(false);

      // 4th crash trips ext-a's breaker -> loads compact static OOM error card
      currentTime += 1_000;
      winA.emitRenderProcessGone({ reason: "oom", exitCode: 137 });
      const errorDataUrl = winA.loadedUrls.at(-1)!;
      expect(errorDataUrl.startsWith("data:text/html;charset=utf-8,")).toBe(true);
      const decodedErrorHtml = decodeURIComponent(
        errorDataUrl.slice("data:text/html;charset=utf-8,".length),
      );
      expect(decodedErrorHtml).toContain("渲染进程内存耗尽");
      expect(decodedErrorHtml).not.toContain("ext-secret-a");
      expect(decodedErrorHtml).not.toContain("<script");

      // Independent breaker: ext-b is completely unaffected by ext-a tripping
      winB.emitRenderProcessGone({ reason: "crashed", exitCode: 11 });
      expect(winB.loadedUrls.at(-1)).toBe(urlB);

      // Clicking Retry on ext-a's error card re-validates URL, resets breaker, and reloads urlA
      let prevented = false;
      winA.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => (prevented = true) },
        CRASH_RETRY_SENTINEL_URL,
      );
      expect(prevented).toBe(true);
      expect(winA.loadedUrls.at(-1)).toBe(urlA);

      // Policy re-validation failure blocks reload and loads non-retry error card
      allowRecovery = false;
      currentTime += 1_000;
      winA.emitRenderProcessGone({ reason: "crashed", exitCode: 1 });
      expect(winA.loadedUrls.at(-1)!.startsWith("data:text/html;charset=utf-8,")).toBe(true);
      expect(diagnostics.at(-1)?.action).toBe("blocked-invalid-url");

      // Clicking Close sentinel tears down ext-a
      prevented = false;
      winA.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => (prevented = true) },
        CRASH_CLOSE_SENTINEL_URL,
      );
      expect(prevented).toBe(true);
      expect(winA.destroyed).toBe(true);

      // Closed window NEVER reloads even if a late render-process-gone fires
      const loadsBeforeLateCrash = winA.loadedUrls.length;
      winA.emitRenderProcessGone({ reason: "crashed", exitCode: 11 });
      expect(winA.loadedUrls).toHaveLength(loadsBeforeLateCrash);
      expect(diagnostics.at(-1)?.action).toBe("ignored-closed");
    } finally {
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles extension auto-recover and retry loadURL failures with CSP error fallback, whitelisted logs, ERR_ABORTED/destroyed guards, and no error-page recursion", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "extwin-load-fail-"));
    const posPath = path.join(dir, "pos.json");
    const mock = createMockElectron();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const makeLoadError = (code = "ERR_CONNECTION_REFUSED", errno = -102) => {
      const secretUrl = "https://user:pass@host.example.com:8443/secret-token/foo?token=xyz";
      const err = new Error(
        `${code} (${errno}) loading '${secretUrl}' at /Users/alice/private/doc.pdf`,
      ) as Error & { code: string; errno: number; url: string };
      err.code = code;
      err.errno = errno;
      err.url = secretUrl;
      err.stack = `Error: ${err.message}\n    at rejectAndCleanup (/Users/alice/private/doc.pdf:1:1)`;
      return err;
    };

    const manager = createExtensionWindowManager({
      platform: "darwin",
      env: {},
      preloadPath: "/abs/extension-window-preload.cjs",
      electron: mock.electron,
      getLocale: () => "zh-CN",
      onRenderProcessGone: () => {},
    });

    const targetUrl = "http://127.0.0.1:43230/secret-token/widget?token=xyz";

    try {
      await manager.open({
        windowId: "ext-fail",
        url: targetUrl,
        width: 240,
        height: 280,
        positionPath: posPath,
      });
      const win = mock.createdWindows[0]!;
      errorSpy.mockClear();

      // 1) Auto-recovery loadURL fails -> falls back to CSP error card & logs whitelisted origin only
      let failNext = true;
      win.loadUrlImpl = async (url) => {
        if (failNext) {
          failNext = false;
          throw makeLoadError("ERR_CONNECTION_REFUSED", -102);
        }
        win.loadedUrls.push(url);
        win.currentUrl = url;
      };
      win.emitRenderProcessGone({ reason: "oom", exitCode: 137 });

      await vi.waitFor(() => {
        expect(win.loadedUrls.at(-1)?.startsWith("data:text/html;charset=utf-8,")).toBe(true);
      });
      const cardHtml = decodeURIComponent(
        win.loadedUrls.at(-1)!.slice("data:text/html;charset=utf-8,".length),
      );
      expect(cardHtml).toContain("default-src 'none'");
      expect(cardHtml).toContain(CRASH_RETRY_SENTINEL_URL);
      expect(cardHtml).not.toContain("<script");
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]).toEqual([
        "CodexHost: recovery navigation failed (windowType=extension, action=auto-recover, code=ERR_CONNECTION_REFUSED, errno=-102, origin=http://127.0.0.1:43230)",
      ]);

      // 2) Manual Retry fails once -> falls back to error card and preserves targetUrl, then Retry #2 succeeds
      errorSpy.mockClear();
      const loadsBeforeRetry1 = win.loadedUrls.length;
      failNext = true;
      let prevented = false;
      win.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => (prevented = true) },
        CRASH_RETRY_SENTINEL_URL,
      );
      expect(prevented).toBe(true);
      await vi.waitFor(() => {
        expect(win.loadedUrls.length).toBe(loadsBeforeRetry1 + 1);
        expect(win.loadedUrls.at(-1)?.startsWith("data:text/html;charset=utf-8,")).toBe(true);
      });
      expect(errorSpy).toHaveBeenCalledWith(
        "CodexHost: recovery navigation failed (windowType=extension, action=retry, code=ERR_CONNECTION_REFUSED, errno=-102, origin=http://127.0.0.1:43230)",
      );

      win.loadUrlImpl = null;
      prevented = false;
      win.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => (prevented = true) },
        CRASH_RETRY_SENTINEL_URL,
      );
      expect(prevented).toBe(true);
      await vi.waitFor(() => {
        expect(win.loadedUrls.at(-1)).toBe(targetUrl);
      });

      // 3) ERR_ABORTED (-3) superseded by newer navigation does NOT overwrite with error card
      const loadsBeforeAbort = win.loadedUrls.length;
      let rejectStale!: (err: unknown) => void;
      win.loadUrlImpl = () =>
        new Promise<void>((_resolve, reject) => {
          rejectStale = reject;
        });
      win.emitRenderProcessGone({ reason: "crashed", exitCode: 11 });
      win.navListeners.get("will-navigate")![0]!(
        { preventDefault: () => {} },
        `${targetUrl}#newer`,
      );
      rejectStale(Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(win.loadedUrls.length).toBe(loadsBeforeAbort);

      // 4) Error card loadURL failing itself logs once with origin=data:<redacted> and NEVER recurses
      errorSpy.mockClear();
      let step = 0;
      win.loadUrlImpl = async () => {
        step += 1;
        if (step === 1) throw makeLoadError("ERR_CONNECTION_REFUSED", -102);
        throw makeLoadError("ERR_FAILED", -2);
      };
      const callsBefore = win.loadUrlCallCount;
      win.emitRenderProcessGone({ reason: "crashed", exitCode: 11 });
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledTimes(2);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(win.loadUrlCallCount).toBe(callsBefore + 2);
      for (const call of errorSpy.mock.calls) {
        expect(call).toHaveLength(1);
        const line = String(call[0]);
        expect(line).not.toContain("user:pass");
        expect(line).not.toContain("secret-token");
        expect(line).not.toContain("token=xyz");
        expect(line).not.toContain("/Users/alice/private/doc.pdf");
        expect(line).not.toContain("rejectAndCleanup");
      }
      expect(errorSpy.mock.calls[1]?.[0]).toBe(
        "CodexHost: recovery navigation failed (windowType=extension, action=load-error-page, code=ERR_FAILED, errno=-2, origin=data:<redacted>)",
      );

      // 5) Destroyed window ignores late loadURL rejection
      let rejectAfterDestroy!: (err: unknown) => void;
      win.loadUrlImpl = () =>
        new Promise<void>((_resolve, reject) => {
          rejectAfterDestroy = reject;
        });
      win.emitRenderProcessGone({ reason: "crashed", exitCode: 11 });
      const callsBeforeDestroy = win.loadUrlCallCount;
      win.destroy();
      rejectAfterDestroy(makeLoadError("ERR_CONNECTION_REFUSED", -102));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(win.loadUrlCallCount).toBe(callsBeforeDestroy);
    } finally {
      errorSpy.mockRestore();
      manager.closeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
