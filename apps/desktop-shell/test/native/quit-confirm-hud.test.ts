import { EventEmitter } from "node:events";

import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  QUIT_CONFIRM_HUD_FADE_OUT_MS,
  QUIT_CONFIRM_HUD_WINDOW_HEIGHT,
  QUIT_CONFIRM_HUD_WINDOW_WIDTH,
  computeQuitConfirmHudBounds,
  createQuitConfirmHud,
  formatQuitConfirmHudLabel,
  renderQuitConfirmHudHtml,
} from "../../src/main/native/quit-confirm-hud.js";

class FakeHudWindow extends EventEmitter {
  readonly options: BrowserWindowConstructorOptions;
  readonly webContents: EventEmitter & {
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    executeJavaScript: ReturnType<typeof vi.fn>;
  };
  bounds: Rectangle;
  visible = false;
  destroyed = false;

  setAlwaysOnTop = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  setBounds = vi.fn((next: Rectangle) => {
    this.bounds = { ...next };
  });
  showInactive = vi.fn(() => {
    this.visible = true;
  });
  show = vi.fn(() => {
    this.visible = true;
  });
  hide = vi.fn(() => {
    this.visible = false;
  });
  loadURL = vi.fn(async (_url: string) => {});
  destroy = vi.fn(() => {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  });

  constructor(options: BrowserWindowConstructorOptions) {
    super();
    this.options = options;
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? QUIT_CONFIRM_HUD_WINDOW_WIDTH,
      height: options.height ?? QUIT_CONFIRM_HUD_WINDOW_HEIGHT,
    };
    this.webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
    });
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  isMinimized(): boolean {
    return false;
  }

  getBounds(): Rectangle {
    return { ...this.bounds };
  }
}

function makeAnchorWindow(bounds: Rectangle, opts?: { visible?: boolean; minimized?: boolean }) {
  return {
    isDestroyed: () => false,
    isVisible: () => opts?.visible ?? true,
    isMinimized: () => opts?.minimized ?? false,
    getBounds: () => ({ ...bounds }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("renderQuitConfirmHudHtml", () => {
  it("renders Chinese and English Chrome-style HUD copy and styling", () => {
    const zhHtml = renderQuitConfirmHudHtml("zh-CN");
    expect(zhHtml).toContain("再按一次 ⌘Q 退出");
    expect(zhHtml).toContain('lang="zh-CN"');
    expect(zhHtml).toContain("rgba(51, 51, 51, 0.78)");
    expect(zhHtml).toContain("backdrop-filter: blur(16px)");
    expect(zhHtml).toContain("border-radius: 20px");
    expect(zhHtml).toContain("prefers-reduced-motion: reduce");

    const enHtml = renderQuitConfirmHudHtml("en-US");
    expect(enHtml).toContain("Press ⌘Q again to quit");
    expect(enHtml).toContain('lang="en"');
    expect(formatQuitConfirmHudLabel("zh-Hans-CN")).toBe("再按一次 ⌘Q 退出");
    expect(formatQuitConfirmHudLabel("ja-JP")).toBe("Press ⌘Q again to quit");
  });

  it("enforces strict offline CSP with zero external URLs or XSS vectors", () => {
    const html = renderQuitConfirmHudHtml('en"><script>alert(1)</script>');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain("alert(1)");
    expect(html).toContain("Press ⌘Q again to quit");
  });
});

describe("computeQuitConfirmHudBounds", () => {
  it("centers over the target window on primary and secondary displays", () => {
    const primary = computeQuitConfirmHudBounds(
      { x: 100, y: 120, width: 1200, height: 800 },
      { x: 0, y: 25, width: 1440, height: 875 },
    );
    expect(primary).toEqual({
      x: 100 + Math.round((1200 - QUIT_CONFIRM_HUD_WINDOW_WIDTH) / 2),
      y: 120 + Math.round((800 - QUIT_CONFIRM_HUD_WINDOW_HEIGHT) / 2),
      width: QUIT_CONFIRM_HUD_WINDOW_WIDTH,
      height: QUIT_CONFIRM_HUD_WINDOW_HEIGHT,
    });

    const secondary = computeQuitConfirmHudBounds(
      { x: -1720, y: 80, width: 1280, height: 840 },
      { x: -1920, y: 0, width: 1920, height: 1080 },
    );
    expect(secondary).toEqual({
      x: -1720 + Math.round((1280 - QUIT_CONFIRM_HUD_WINDOW_WIDTH) / 2),
      y: 80 + Math.round((840 - QUIT_CONFIRM_HUD_WINDOW_HEIGHT) / 2),
      width: QUIT_CONFIRM_HUD_WINDOW_WIDTH,
      height: QUIT_CONFIRM_HUD_WINDOW_HEIGHT,
    });
  });

  it("clamps into the display workArea when the anchor window extends off-screen", () => {
    const clamped = computeQuitConfirmHudBounds(
      { x: -300, y: -200, width: 400, height: 300 },
      { x: 0, y: 25, width: 1440, height: 875 },
    );
    expect(clamped.x).toBe(0);
    expect(clamped.y).toBe(25);
  });
});

describe("createQuitConfirmHud", () => {
  it("does nothing on non-macOS platforms", () => {
    const created: FakeHudWindow[] = [];
    const hud = createQuitConfirmHud({
      electron: {
        BrowserWindow: Object.assign(
          class extends FakeHudWindow {
            constructor(opts: BrowserWindowConstructorOptions) {
              super(opts);
              created.push(this);
            }
          },
          { getFocusedWindow: () => null },
        ) as never,
        screen: {
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        },
      },
      platform: "win32",
      getLocale: () => "en-US",
      getMainWindow: () => null,
    });

    hud.show();
    hud.hide();
    hud.dispose();
    expect(created).toHaveLength(0);
  });

  it("creates a non-focusable translucent macOS overlay centered over the active window and supports smooth & immediate hide", () => {
    vi.useFakeTimers();
    const created: FakeHudWindow[] = [];
    let focusedWindow: unknown = makeAnchorWindow({ x: 200, y: 100, width: 1000, height: 700 });
    const mainWindow = makeAnchorWindow({ x: 50, y: 50, width: 1200, height: 800 });
    let locale = "zh-CN";

    const hud = createQuitConfirmHud({
      electron: {
        BrowserWindow: Object.assign(
          class extends FakeHudWindow {
            constructor(opts: BrowserWindowConstructorOptions) {
              super(opts);
              created.push(this);
            }
          },
          { getFocusedWindow: () => focusedWindow as never },
        ) as never,
        screen: {
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
          getDisplayMatching: (rect: Rectangle) => ({
            workArea:
              rect.x < 0
                ? { x: -1920, y: 0, width: 1920, height: 1080 }
                : { x: 0, y: 25, width: 1440, height: 875 },
          }),
        },
      },
      platform: "darwin",
      getLocale: () => locale,
      getMainWindow: () => mainWindow as never,
    });

    hud.show();
    expect(created).toHaveLength(1);
    const win = created[0]!;
    expect(win.options).toMatchObject({
      transparent: true,
      frame: false,
      focusable: false,
      resizable: false,
      movable: false,
      hasShadow: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, { visibleOnFullScreen: true });
    expect(win.loadURL).toHaveBeenCalledWith(
      expect.stringMatching(/^data:text\/html;charset=utf-8,/),
    );
    expect(decodeURIComponent(win.loadURL.mock.calls[0]![0]!)).toContain("再按一次 ⌘Q 退出");

    // Reveals without stealing focus once loaded.
    win.webContents.emit("did-finish-load");
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.bounds).toEqual(
      computeQuitConfirmHudBounds(
        { x: 200, y: 100, width: 1000, height: 700 },
        { x: 0, y: 25, width: 1440, height: 875 },
      ),
    );

    // Smooth timeout fade-out triggers JS hide and hides BrowserWindow after fade duration.
    hud.hide({ immediate: false });
    expect(win.webContents.executeJavaScript).toHaveBeenCalledWith(
      "window.__codexhostQuitHud?.hide?.()",
    );
    expect(win.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(QUIT_CONFIRM_HUD_FADE_OUT_MS);
    expect(win.hide).toHaveBeenCalledTimes(1);

    // Re-showing with no focused window (or focused === hud itself) falls back to main window.
    focusedWindow = win;
    hud.show();
    expect(win.bounds).toEqual(
      computeQuitConfirmHudBounds(
        { x: 50, y: 50, width: 1200, height: 800 },
        { x: 0, y: 25, width: 1440, height: 875 },
      ),
    );
    expect(win.webContents.executeJavaScript).toHaveBeenCalledWith(
      "window.__codexhostQuitHud?.show?.()",
    );

    // Immediate hide (second ⌘Q) hides synchronously with zero fade delay.
    win.hide.mockClear();
    hud.hide({ immediate: true });
    expect(win.hide).toHaveBeenCalledTimes(1);

    // Switching locale reloads the inline HTML document with the new language.
    locale = "en-US";
    focusedWindow = makeAnchorWindow({ x: -1600, y: 100, width: 1200, height: 800 });
    hud.show();
    expect(win.loadURL).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent(win.loadURL.mock.calls[1]![0]!)).toContain("Press ⌘Q again to quit");
    win.webContents.emit("did-finish-load");
    expect(win.bounds).toEqual(
      computeQuitConfirmHudBounds(
        { x: -1600, y: 100, width: 1200, height: 800 },
        { x: -1920, y: 0, width: 1920, height: 1080 },
      ),
    );

    // Dispose destroys the HUD window.
    hud.dispose();
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });

  it("does not flash the HUD if hidden immediately before initial load finishes", () => {
    const created: FakeHudWindow[] = [];
    const hud = createQuitConfirmHud({
      electron: {
        BrowserWindow: Object.assign(
          class extends FakeHudWindow {
            constructor(opts: BrowserWindowConstructorOptions) {
              super(opts);
              created.push(this);
            }
          },
          { getFocusedWindow: () => null },
        ) as never,
        screen: {
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        },
      },
      platform: "darwin",
      getLocale: () => "en-US",
      getMainWindow: () => null,
    });

    hud.show();
    hud.hide({ immediate: true });
    created[0]!.webContents.emit("did-finish-load");
    expect(created[0]!.showInactive).not.toHaveBeenCalled();
  });
});
