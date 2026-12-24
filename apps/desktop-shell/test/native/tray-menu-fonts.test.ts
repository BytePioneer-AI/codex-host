import { EventEmitter } from "node:events";

import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import {
  ShortcutRecordingTracker,
  buildAppMenuTemplate,
  buildTrayMenuTemplate,
  createTrayAndMenuController,
  type ShellMenuActions,
} from "../../src/main/native/tray-menu.js";
import {
  createSystemFontLister,
  listSystemFonts,
  normalizeFontFamilies,
  type ExecFileLike,
} from "../../src/main/native/fonts.js";

function flatten(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? flatten(item.submenu as MenuItemConstructorOptions[]) : []),
  ]);
}

const noop = () => {};

function fakeActions(): ShellMenuActions {
  return {
    showMain: vi.fn(),
    openOnboarding: vi.fn(),
    openConnect: vi.fn(),
    returnHome: vi.fn(),
    openOfficialDesktop: vi.fn(),
    openWebBrowser: vi.fn(),
    setDefaultSurface: vi.fn(),
    openConsole: vi.fn(),
    checkForUpdates: vi.fn(),
    quit: vi.fn(),
    closeFocusedWindow: vi.fn(),
    reloadFocusedWindow: vi.fn(),
    zoomStep: vi.fn(),
    zoomReset: vi.fn(),
    runFocusedCommand: vi.fn(),
    showAbout: vi.fn(),
    hideApp: vi.fn(),
    hideOtherApps: vi.fn(),
  };
}

function fakeImage() {
  return {
    setTemplateImage: vi.fn(),
    isEmpty: () => false,
    getSize: () => ({ width: 2, height: 2 }),
    toBitmap: () => Buffer.alloc(2 * 2 * 4, 255),
  };
}

function setup(platform: NodeJS.Platform) {
  const appMenus: Array<MenuItemConstructorOptions[] | null> = [];
  const popups: unknown[] = [];
  const trays: Array<EventEmitter & Record<string, ReturnType<typeof vi.fn>>> = [];
  const overlay = vi.fn();
  const dock = { setBadge: vi.fn() };
  const commands: string[] = [];
  const electron = {
    Tray: class extends EventEmitter {
      setToolTip = vi.fn();
      setImage = vi.fn();
      setContextMenu = vi.fn();
      popUpContextMenu = vi.fn();
      destroy = vi.fn();
      isDestroyed = () => false;
      constructor() {
        super();
        trays.push(this as never);
      }
    },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]) => ({
        template,
        popup: (options: unknown) => popups.push(options),
      }),
      setApplicationMenu: (menu: { template: MenuItemConstructorOptions[] } | null) =>
        appMenus.push(menu ? menu.template : null),
    },
    nativeImage: {
      createFromPath: () => fakeImage(),
      createFromBitmap: (buffer: Buffer, size: unknown) => ({ buffer, size }),
    },
    app: { dock },
  };
  const window = {
    isDestroyed: () => false,
    isVisible: () => true,
    setOverlayIcon: overlay,
    webContents: { getZoomFactor: () => 1.5, reload: vi.fn() },
  };
  const actions = fakeActions();
  const controller = createTrayAndMenuController(
    { dispatchMenuCommand: (id) => commands.push(id) },
    {
      electron: electron as never,
      platform,
      iconsDir: "/icons",
      locale: "en-US",
      actions,
      getMainWindow: () => window as never,
      getWindowById: (id) => (id === "main" ? (window as never) : null),
      schedule: (callback) => {
        callback();
        return noop;
      },
    },
  );
  return { controller, appMenus, popups, trays, overlay, dock, commands, actions, window };
}

describe("menu templates", () => {
  it("builds the localized tray menu with all launcher entries", () => {
    const dispatch = vi.fn();
    const ids = flatten(buildTrayMenuTemplate("zh-CN", dispatch))
      .map((item) => item.id)
      .filter(Boolean);
    expect(ids).toEqual([
      "show",
      "return-home",
      "official",
      "web",
      "onboarding",
      "connect",
      "native-default",
      "official-default",
      "ask-default",
      "console",
      "update",
      "quit",
    ]);
    expect(buildTrayMenuTemplate("zh-CN", dispatch)[0]!.label).toBe("打开 CodexHost 窗口");
  });

  it("strips every key equivalent and role while recording shortcuts", () => {
    const normal = flatten(buildAppMenuTemplate("en", { suppressAccelerators: false }, noop));
    expect(normal.find((item) => item.id === "settings")?.accelerator).toBe("Command+,");
    expect(normal.find((item) => item.id === "copy")?.role).toBe("copy");

    const suppressed = flatten(buildAppMenuTemplate("en", { suppressAccelerators: true }, noop));
    expect(
      suppressed.filter((item) => item.accelerator !== undefined || item.role !== undefined),
    ).toEqual([]);
    expect(suppressed.map((item) => item.id)).toEqual(normal.map((item) => item.id));
  });

  it("tracks recording across windows", () => {
    const tracker = new ShortcutRecordingTracker();
    expect(tracker.set("main", true)).toBe(true);
    expect(tracker.set("session-1", true)).toBe(false);
    expect(tracker.set("main", false)).toBe(false);
    expect(tracker.suppressed).toBe(true);
    expect(tracker.set("session-1", false)).toBe(true);
    expect(tracker.suppressed).toBe(false);
  });
});

describe("tray and menu controller", () => {
  it("rebuilds the macOS menu bar when shortcut recording toggles", () => {
    const { controller, appMenus, commands } = setup("darwin");
    controller.ensureTray();
    expect(appMenus).toHaveLength(1);
    controller.setShortcutRecording("main", true);
    expect(controller.shortcutSuppressed).toBe(true);
    expect(appMenus).toHaveLength(2);
    expect(flatten(appMenus[1]!).some((item) => item.accelerator)).toBe(false);
    controller.setShortcutRecording("main", true);
    expect(appMenus).toHaveLength(2);
    controller.setShortcutRecording("main", false);
    expect(appMenus).toHaveLength(3);
    expect(flatten(appMenus[2]!).find((item) => item.id === "new-chat")?.accelerator).toBe(
      "Command+N",
    );

    const settings = flatten(appMenus[2]!).find((item) => item.id === "settings")!;
    settings.click!({} as never, undefined, {} as never);
    return vi.waitFor(() => expect(commands).toEqual(["settings.open"]));
  });

  it("shows main on tray click, pops the menu on right click and caps the Dock badge", async () => {
    const { controller, trays, actions, dock } = setup("darwin");
    controller.ensureTray();
    const tray = trays[0]!;
    tray.emit("click");
    await vi.waitFor(() => expect(actions.showMain).toHaveBeenCalled());
    tray.emit("right-click");
    expect(tray.popUpContextMenu).toHaveBeenCalled();
    controller.setBadgeCount(150);
    expect(dock.setBadge).toHaveBeenLastCalledWith("99+");
    controller.setBadgeCount(0);
    expect(dock.setBadge).toHaveBeenLastCalledWith("");
  });

  it("clears the default application menu on Windows/Linux and applies Windows overlay and tray badges", () => {
    const { controller, trays, overlay, appMenus } = setup("win32");
    controller.ensureTray();
    expect(appMenus).toEqual([null]);
    controller.updateTrayMenu();
    expect(appMenus).toEqual([null]);
    controller.setBadgeCount(7);
    expect(overlay).toHaveBeenLastCalledWith(
      expect.objectContaining({ size: { width: 32, height: 32, scaleFactor: 1 } }),
      "7 unread",
    );
    expect(trays[0]!.setToolTip).toHaveBeenLastCalledWith("CodexHost (7)");
    controller.syncBadgeAfterWindowShow(false);
    expect(overlay).toHaveBeenCalledTimes(4);
    controller.setBadgeCount(0);
    expect(overlay).toHaveBeenLastCalledWith(null, "");
    expect(trays[0]!.setToolTip).toHaveBeenLastCalledWith("CodexHost");

    const linux = setup("linux");
    linux.controller.ensureTray();
    expect(linux.appMenus).toEqual([null]);
  });

  it("pops the page menu at zoom-scaled coordinates", () => {
    const { controller, popups, window } = setup("darwin");
    controller.showPageMenu("main", 10, 20);
    expect(popups).toEqual([{ window, x: 15, y: 30 }]);
    expect(() => controller.showPageMenu("missing")).toThrow(/not available/);
  });
});

describe("system fonts", () => {
  it("normalizes, deduplicates and sorts families", () => {
    expect(
      normalizeFontFamilies([
        "Zapfino",
        " Arial ",
        "arial",
        ".AppleSystemUIFont",
        "Noto Sans, Noto Sans CJK",
        "bad\u0001",
        42,
      ]),
    ).toEqual(["Arial", "Noto Sans", "Noto Sans CJK", "Zapfino"]);
  });

  const execReturning =
    (error: Error | null, stdout: string, calls: unknown[] = []): ExecFileLike =>
    (file, args, options, callback) => {
      calls.push({ file, args, options });
      setTimeout(() => callback(error, stdout), 0);
    };

  it("runs the launcher list-fonts command and falls back to []", async () => {
    const calls: Array<{
      file: string;
      args: readonly string[];
      options: { timeout: number; env: NodeJS.ProcessEnv };
    }> = [];
    expect(
      await listSystemFonts({
        launcherExecutable: "/bin/codexhost",
        dataDir: "/data",
        timeoutMs: 1234,
        execFile: execReturning(null, '["Menlo","Arial"]', calls),
      }),
    ).toEqual(["Arial", "Menlo"]);
    expect(calls[0]).toMatchObject({
      file: "/bin/codexhost",
      args: ["internal", "list-fonts"],
      options: { timeout: 1234 },
    });
    expect(calls[0]!.options.env.CODEXHOST_DATA_DIR).toBe("/data");

    expect(await listSystemFonts({ launcherExecutable: null })).toEqual([]);
    expect(
      await listSystemFonts({
        launcherExecutable: "x",
        execFile: execReturning(new Error("timeout"), ""),
      }),
    ).toEqual([]);
    expect(
      await listSystemFonts({ launcherExecutable: "x", execFile: execReturning(null, '{"a":1}') }),
    ).toEqual([]);
    expect(
      await listSystemFonts({ launcherExecutable: "x", execFile: execReturning(null, "not json") }),
    ).toEqual([]);
  });

  it("shares one launcher run between concurrent callers", async () => {
    const calls: unknown[] = [];
    const list = createSystemFontLister(
      { getLauncherExecutable: () => "/bin/codexhost", dataDir: "/data" },
      { execFile: execReturning(null, '["A"]', calls) },
    );
    expect(await Promise.all([list(), list()])).toEqual([["A"], ["A"]]);
    expect(calls).toHaveLength(1);
  });
});
