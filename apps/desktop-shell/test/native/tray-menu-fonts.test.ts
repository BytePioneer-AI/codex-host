import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import {
  ShortcutRecordingTracker,
  buildAppMenuTemplate,
  buildTrayMenuTemplate,
  createTrayAndMenuController,
  type ShellMenuActions,
} from "../../src/main/native/tray-menu.js";
import { createDefaultMenuActions } from "../../src/main/native/index.js";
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
    setWarnBeforeQuit: vi.fn(),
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

function fakeImage(width = 2, height = 2) {
  const image = {
    setTemplateImage: vi.fn(),
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(width * height * 4, 255),
    resize: vi.fn((options: { width?: number; height?: number }) =>
      fakeImage(options.width ?? width, options.height ?? height),
    ),
  };
  return image;
}

function setup(
  platform: NodeJS.Platform,
  iconSize: { width: number; height: number } = { width: 2, height: 2 },
) {
  const appMenus: Array<MenuItemConstructorOptions[] | null> = [];
  const popups: unknown[] = [];
  const trays: Array<
    EventEmitter & Record<string, ReturnType<typeof vi.fn>> & { initialImage?: unknown }
  > = [];
  const overlay = vi.fn();
  const dock = { setBadge: vi.fn(), setMenu: vi.fn() };
  const openSession = vi.fn();
  const openRoom = vi.fn();
  const commands: string[] = [];
  const createdBitmaps: Array<{
    buffer: Buffer;
    size: unknown;
    setTemplateImage: ReturnType<typeof vi.fn>;
  }> = [];
  const electron = {
    Tray: class extends EventEmitter {
      setToolTip = vi.fn();
      setImage = vi.fn();
      setContextMenu = vi.fn();
      popUpContextMenu = vi.fn();
      destroy = vi.fn();
      isDestroyed = () => false;
      initialImage: unknown;
      constructor(image: unknown) {
        super();
        this.initialImage = image;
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
      createFromPath: () => fakeImage(iconSize.width, iconSize.height),
      createFromBitmap: (buffer: Buffer, size: unknown) => {
        const entry = { buffer, size, setTemplateImage: vi.fn() };
        createdBitmaps.push(entry);
        return entry;
      },
    },
    app: { dock },
  };
  const window = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    setSkipTaskbar: vi.fn(),
    setOverlayIcon: overlay,
    webContents: { getZoomFactor: () => 1.5, reload: vi.fn() },
  };
  const actions = fakeActions();
  let warnBeforeQuit = true;
  actions.setWarnBeforeQuit = vi.fn((enabled: boolean) => {
    warnBeforeQuit = enabled;
  });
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
      openSession,
      openRoom,
      getWarnBeforeQuit: () => warnBeforeQuit,
      schedule: (callback) => {
        callback();
        return noop;
      },
    },
  );
  return {
    controller,
    electron,
    appMenus,
    popups,
    trays,
    overlay,
    dock,
    openSession,
    openRoom,
    commands,
    actions,
    window,
    createdBitmaps,
  };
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

  it("places the Warn Before Quitting checkbox above Quit and forwards triggeredByAccelerator", () => {
    const dispatched: Array<{ id: string; meta: unknown }> = [];
    const zhMenu = buildAppMenuTemplate(
      "zh-CN",
      { suppressAccelerators: false, warnBeforeQuit: true },
      (id, meta) => dispatched.push({ id, meta }),
    );
    const appSubmenu = zhMenu[0]!.submenu as MenuItemConstructorOptions[];
    const warnIdx = appSubmenu.findIndex((item) => item.id === "warn-before-quit");
    const quitIdx = appSubmenu.findIndex((item) => item.id === "quit");
    expect(warnIdx).toBeGreaterThan(-1);
    expect(quitIdx).toBe(warnIdx + 1);
    expect(appSubmenu[warnIdx]).toMatchObject({
      id: "warn-before-quit",
      type: "checkbox",
      label: "退出前按两次 ⌘Q 确认",
      checked: true,
    });

    const enMenu = buildAppMenuTemplate(
      "en-US",
      { suppressAccelerators: false, warnBeforeQuit: false },
      (id, meta) => dispatched.push({ id, meta }),
    );
    const enSubmenu = enMenu[0]!.submenu as MenuItemConstructorOptions[];
    expect(enSubmenu.find((item) => item.id === "warn-before-quit")).toMatchObject({
      type: "checkbox",
      label: "Warn Before Quitting (⌘Q)",
      checked: false,
    });

    const quitItem = appSubmenu[quitIdx]!;
    quitItem.click!({} as never, undefined, { triggeredByAccelerator: true } as never);
    quitItem.click!({} as never, undefined, { triggeredByAccelerator: false } as never);
    appSubmenu[warnIdx]!.click!({ checked: false } as never, undefined, {} as never);
    expect(dispatched).toEqual([
      { id: "quit", meta: { triggeredByAccelerator: true } },
      { id: "quit", meta: { triggeredByAccelerator: false } },
      { id: "warn-before-quit", meta: { checked: false } },
    ]);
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

  it("toggles warn-before-quit checkbox and forwards quit accelerator flag to actions", async () => {
    const { controller, appMenus, actions } = setup("darwin");
    controller.ensureTray();
    expect(appMenus).toHaveLength(1);

    const warnItem = flatten(appMenus[0]!).find((item) => item.id === "warn-before-quit")!;
    expect(warnItem.checked).toBe(true);

    warnItem.click!({ checked: false } as never, undefined, {} as never);
    await vi.waitFor(() => expect(actions.setWarnBeforeQuit).toHaveBeenCalledWith(false));
    await vi.waitFor(() => expect(appMenus).toHaveLength(2));
    expect(flatten(appMenus[1]!).find((item) => item.id === "warn-before-quit")?.checked).toBe(
      false,
    );

    const quitItem = flatten(appMenus[1]!).find((item) => item.id === "quit")!;
    quitItem.click!({} as never, undefined, { triggeredByAccelerator: true } as never);
    quitItem.click!({} as never, undefined, { triggeredByAccelerator: false } as never);
    await vi.waitFor(() => expect(actions.quit).toHaveBeenCalledTimes(2));
    expect(actions.quit).toHaveBeenNthCalledWith(1, { triggeredByAccelerator: true });
    expect(actions.quit).toHaveBeenNthCalledWith(2, { triggeredByAccelerator: false });
  });

  it("scales oversized macOS tray icons to 18pt at 2x Retina and marks them as template images", () => {
    const { controller, trays, createdBitmaps } = setup("darwin", { width: 44, height: 44 });
    controller.ensureTray();
    expect(createdBitmaps).toHaveLength(1);
    expect(createdBitmaps[0]!.size).toEqual({ width: 36, height: 36, scaleFactor: 2 });
    expect(createdBitmaps[0]!.setTemplateImage).toHaveBeenCalledWith(true);
    expect(trays[0]!.initialImage).toBe(createdBitmaps[0]);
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

  it("lists the sessions behind the Dock badge and opens the clicked one", async () => {
    const { controller, dock, openSession, openRoom, actions } = setup("darwin");
    const dockMenu = (): MenuItemConstructorOptions[] => dock.setMenu.mock.lastCall?.[0].template;
    controller.setBadgeCount(23, [
      { sessionId: "asks", title: "x".repeat(60), waiting: true },
      { sessionId: "done", title: "R&D notes", waiting: false },
      { roomId: "team", title: "Team", waiting: false },
    ]);
    expect(dockMenu().map((item) => item.label ?? item.type)).toEqual([
      "Waiting for You",
      `\u2003${"x".repeat(31)}…`,
      "separator",
      "Completed",
      "\u2003R&&D notes",
      "\u2003Team",
      "20 More",
    ]);
    const click = (index: number) =>
      dockMenu()[index]!.click!(undefined as never, undefined as never, undefined as never);
    click(4);
    click(5);
    expect(openRoom.mock.calls).toEqual([["team"]]);
    expect(openSession.mock.calls).toEqual([["done"]]);

    // The Dock draws disabled items in faint gray, so the headings must stay enabled.
    const disabled = dockMenu().filter((item) => item.enabled === false);
    expect(disabled.map((item) => item.label)).toEqual(["20 More"]);
    click(0);
    await vi.waitFor(() => expect(actions.showMain).toHaveBeenCalledTimes(1));

    controller.setBadgeCount(0);
    expect(dockMenu()).toEqual([]);
  });

  it("syncs installed Start menu and desktop icons without taking over customized shortcuts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ch-icon-"));
    try {
      const { controller, electron, window } = setup("win32");
      const exe = path.join(root, "libexec", "codexhost-shell", "codexhost-shell.exe");
      const icons = path.join(path.dirname(exe), "resources", "app", "shell", "icons");
      const link = path.join(
        root,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "CodexHost.lnk",
      );
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.mkdirSync(icons, { recursive: true });
      const wave = path.join(icons, "otter-wave.ico");
      fs.writeFileSync(wave, "");
      const original = {
        target: exe,
        appUserModelId: "com.codexhost.shell",
        args: "",
        icon: "",
        iconIndex: 0,
      };
      const replacement = path.join(root, "replacement.lnk");
      const readShortcutLink = (file: string) =>
        JSON.parse(fs.readFileSync(file, "utf8")) as typeof original;
      const save = (file: string, shortcut: typeof original) =>
        fs.writeFileSync(file, JSON.stringify(shortcut));
      const desktop = path.join(root, "Desktop");
      const desktopLink = path.join(desktop, "CodexHost.lnk");
      const installed = {
        ...original,
        target: path.join(root, "bin", "codexhost-start.exe"),
        cwd: root,
        appUserModelId: "",
      };
      fs.mkdirSync(desktop);
      save(link, original);
      Object.assign(electron.app, {
        isPackaged: true,
        getPath: (key: string) => (key === "exe" ? exe : key === "desktop" ? desktop : root),
      });
      Object.assign(electron, {
        shell: {
          readShortcutLink,
          writeShortcutLink: (file: string, op: string, update: object) => {
            if (op !== "update") return false;
            // An installer can replace the Start menu entry as Electron opens it for writing.
            if (fs.existsSync(replacement)) fs.renameSync(replacement, link);
            save(file, { ...readShortcutLink(file), ...update });
            return true;
          },
        },
      });
      controller.setTrayVisible(false);
      // A busy temporary link must not suppress the refresh or block the next change.
      const busy = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
        throw new Error("sharing violation");
      });
      try {
        controller.setAppIcon?.("otter-wave");
      } finally {
        busy.mockRestore();
      }
      expect(readShortcutLink(link)).toEqual({ ...original, icon: wave });
      expect(fs.existsSync(desktopLink)).toBe(false);
      expect(window.setSkipTaskbar).toHaveBeenLastCalledWith(false);
      save(link, {
        ...original,
        target: path.join(root, "bin", "codexhost-start.exe"),
        icon: wave,
      });
      controller.setAppIcon?.("obsidian");
      expect(readShortcutLink(link).icon).toBe("");
      expect(fs.statSync(link).nlink).toBe(1);

      const userLink = path.join(root, "personal.lnk");
      fs.linkSync(link, userLink);
      controller.setAppIcon?.("otter-wave");
      expect(readShortcutLink(userLink).icon).toBe("");
      fs.unlinkSync(userLink);
      controller.setAppIcon?.("obsidian");

      for (const change of [
        { target: path.join(root, "another-install", "codexhost-shell.exe") },
        { appUserModelId: "another.app" },
        { args: "--custom" },
        { icon: "custom.ico" },
        { iconIndex: 1 },
      ]) {
        save(link, { ...original, ...change });
        controller.setAppIcon?.("otter-wave");
        expect(readShortcutLink(link)).toEqual({ ...original, ...change });
        controller.setAppIcon?.("obsidian");
      }

      const other = { ...original, target: path.join(root, "other", "codexhost-shell.exe") };
      save(link, original);
      save(replacement, other);
      controller.setAppIcon?.("otter-wave");
      expect(readShortcutLink(link)).toEqual(other);

      // Upgrades recreate the desktop entry without an AppUserModelID.
      fs.unlinkSync(link);
      controller.setAppIcon?.("obsidian");
      window.setSkipTaskbar.mockClear();
      save(desktopLink, installed);
      controller.setAppIcon?.("otter-wave");
      expect(readShortcutLink(desktopLink)).toEqual({ ...installed, icon: wave });
      expect(window.setSkipTaskbar).not.toHaveBeenCalled();
      controller.setAppIcon?.("obsidian");
      expect(readShortcutLink(desktopLink)).toEqual(installed);
      for (const change of [
        { target: exe },
        { cwd: path.join(root, "other") },
        { appUserModelId: "another.app" },
        { args: "--console" },
        { icon: "custom.ico" },
      ]) {
        const custom = { ...installed, ...change };
        save(desktopLink, custom);
        controller.setAppIcon?.("otter-wave");
        expect(readShortcutLink(desktopLink)).toEqual(custom);
        controller.setAppIcon?.("obsidian");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears the default application menu on Windows/Linux and applies Windows overlay and tray badges", () => {
    const { controller, trays, overlay, appMenus, dock } = setup("win32");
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
    expect(dock.setMenu).not.toHaveBeenCalled();

    const linux = setup("linux");
    linux.controller.ensureTray();
    expect(linux.appMenus).toEqual([null]);
  });

  it("hides and recreates the tray while keeping the macOS application menu installed", () => {
    const { controller, trays, appMenus, dock } = setup("darwin");
    expect(controller.trayVisible).toBe(true);
    controller.setTrayVisible(false);
    controller.ensureTray();
    expect(controller.trayVisible).toBe(false);
    expect(trays).toHaveLength(0);
    expect(appMenus).toHaveLength(1);

    controller.setTrayVisible(true);
    expect(controller.trayVisible).toBe(true);
    expect(trays).toHaveLength(1);
    expect(appMenus).toHaveLength(1);

    controller.setTrayVisible(false);
    expect(trays[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(appMenus).toHaveLength(1);

    controller.ensureTray();
    expect(trays).toHaveLength(1);
    controller.setBadgeCount(4);
    expect(dock.setBadge).toHaveBeenLastCalledWith("4");

    controller.setTrayVisible(true);
    expect(trays).toHaveLength(2);
    expect(trays[1]!.setToolTip).toHaveBeenCalledWith("CodexHost (4)");
    controller.setTrayVisible(true);
    expect(trays).toHaveLength(2);
    controller.setTrayVisible(false);
    expect(trays[1]!.destroy).toHaveBeenCalledTimes(1);
    controller.dispose();
    expect(trays[1]!.destroy).toHaveBeenCalledTimes(1);
  });

  it("pops the page menu at zoom-scaled coordinates", () => {
    const { controller, popups, window } = setup("darwin");
    controller.showPageMenu("main", 10, 20);
    expect(popups).toEqual([{ window, x: 15, y: 30 }]);
    expect(() => controller.showPageMenu("missing")).toThrow(/not available/);
  });

  it("routes tray checkForUpdates to the main window Settings -> Updates view instead of bypassing confirmation", async () => {
    const activateMainWindow = vi.fn();
    const showMessageBox = vi.fn();
    const actions = createDefaultMenuActions(
      {
        dataDir: "/tmp/codexhost-test",
        version: "0.65.1",
        platform: "darwin",
        getHomeOrigin: () => "http://127.0.0.1:4100",
        getLauncherExecutable: () => "/bin/codexhost",
        emitToMainRenderer: vi.fn(),
        dispatchMenuCommand: vi.fn(),
        activateMainWindow,
        quitApp: vi.fn(),
      },
      {
        BrowserWindow: { getFocusedWindow: () => null },
        dialog: { showMessageBox },
        shell: { openExternal: vi.fn() },
        app: { showAboutPanel: vi.fn() },
        Menu: {},
      } as never,
      () => null,
      "zh-CN",
    );

    await actions.checkForUpdates();

    expect(activateMainWindow).toHaveBeenCalledWith({ route: "/#updates" });
    expect(showMessageBox).not.toHaveBeenCalled();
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
