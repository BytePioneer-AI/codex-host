/**
 * System tray, macOS application menu bar, page context menu and application
 * icon badges for the Electron desktop shell.
 *
 * The macOS menu bar reuses the Web UI shortcut registry by dispatching
 * `codexhost:menu-command` ids (`settings.open`, `session.new`,
 * `workspace.add`) and strips every key equivalent while any window records a
 * shortcut, so the recorder receives the raw keystroke.
 */

import path from "node:path";

import type {
  App,
  BrowserWindow,
  Menu as ElectronMenu,
  MenuItemConstructorOptions,
  NativeImage,
  Shell,
  Tray as ElectronTray,
} from "electron";

import {
  DEFAULT_APP_ICON,
  DEFAULT_MENU_BAR_ICON,
  DEFAULT_WARN_BEFORE_QUIT,
  type AppIconPreset,
  type MenuBarIconPreset,
  type NativeTrayAndMenuController,
  type ShellCoreHostContext,
} from "../../shared/contracts.js";
import {
  isMacOsTemplateMenuBarIcon,
  normalizeAppIcon,
  normalizeMenuBarIcon,
  resolveTrayIconFilename,
} from "../core/app-icon.js";
import { resolveIconsDir } from "../core/shell-paths.js";
import { buildDockMenuTemplate } from "./dock-menu.js";
import {
  formatBadgeLabel,
  formatTrayTooltip,
  premultipliedBgraToRgba,
  renderBadgeRgba,
  renderBadgedTrayIconRgba,
  rgbaToPremultipliedBgra,
  BADGE_ICON_SIZE,
} from "./windows-badge.js";
import { syncWindowsShortcutIcons } from "./windows-taskbar-icon.js";

export type DefaultSurface = "native-shell" | "codex-desktop";

export type TrayCommandId =
  | "show"
  | "return-home"
  | "official"
  | "web"
  | "onboarding"
  | "connect"
  | "native-default"
  | "official-default"
  | "ask-default"
  | "console"
  | "update"
  | "quit";

export type AppMenuCommandId =
  | "about"
  | "settings"
  | "hide"
  | "hide-others"
  | "warn-before-quit"
  | "quit"
  | "new-chat"
  | "open-folder"
  | "close-window"
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "select-all"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "reload"
  | "return-home"
  | "minimize"
  | "zoom-window"
  | "update";

export interface AppMenuDispatchMeta {
  triggeredByAccelerator?: boolean;
  checked?: boolean;
}

/** Web UI shortcut registry commands reached from the macOS menu bar. */
export const APP_MENU_WEB_COMMANDS: Partial<Record<AppMenuCommandId, string>> = {
  settings: "settings.open",
  "new-chat": "session.new",
  "open-folder": "workspace.add",
};

export interface ShellMenuActions {
  showMain(): void;
  openOnboarding(): void;
  openConnect(): void;
  returnHome(): void;
  openOfficialDesktop(): void | Promise<void>;
  openWebBrowser(): void | Promise<void>;
  setDefaultSurface(surface: DefaultSurface, remember: boolean): void | Promise<void>;
  openConsole(): void | Promise<void>;
  checkForUpdates(): void | Promise<void>;
  quit(options?: { triggeredByAccelerator?: boolean }): void;
  setWarnBeforeQuit?(enabled: boolean): void;
  closeFocusedWindow(): void;
  reloadFocusedWindow(): void;
  zoomStep(delta: 1 | -1): void;
  zoomReset(): void;
  /** Runs an editing / window command on the focused window while role items are suppressed. */
  runFocusedCommand(
    command: "undo" | "redo" | "cut" | "copy" | "paste" | "select-all" | "minimize" | "zoom-window",
  ): void;
  showAbout(): void;
  hideApp(): void;
  hideOtherApps(): void;
}

function localizer(locale: string) {
  const zh = locale.toLowerCase().startsWith("zh");
  return (zhLabel: string, enLabel: string) => (zh ? zhLabel : enLabel);
}

export function buildTrayMenuTemplate(
  locale: string,
  dispatch: (id: TrayCommandId) => void,
): MenuItemConstructorOptions[] {
  const label = localizer(locale);
  const item = (id: TrayCommandId, text: string): MenuItemConstructorOptions => ({
    id,
    label: text,
    click: () => dispatch(id),
  });
  return [
    item("show", label("打开 CodexHost 窗口", "Open CodexHost Window")),
    item("return-home", label("返回本机", "Return to This Computer")),
    item("official", label("打开官方 Codex Desktop", "Open Official Codex Desktop")),
    item("web", label("打开 Web 端", "Open Web")),
    { type: "separator" },
    item("onboarding", label("打开启动引导页", "Open Launch Chooser")),
    item("connect", label("手机与远程连接", "Phone & Remote Access")),
    {
      label: label("默认启动方式", "Default Launch Surface"),
      submenu: [
        item("native-default", label("自有桌面窗口", "CodexHost Window")),
        item("official-default", label("官方 Codex Desktop", "Official Codex Desktop")),
        item("ask-default", label("每次启动时询问", "Ask Every Time")),
      ],
    },
    { type: "separator" },
    item("console", label("诊断与日志", "Diagnostics & Logs")),
    item("update", label("检查更新", "Check for Updates")),
    item("quit", label("完全退出 CodexHost", "Quit CodexHost & Stop Services")),
  ];
}

/**
 * Builds the macOS menu bar. With `suppressAccelerators`, every key equivalent
 * is removed and AppKit role items are replaced by plain items (roles always
 * carry their default shortcut), so no menu shortcut can steal a recording.
 */
export function buildAppMenuTemplate(
  locale: string,
  options: { suppressAccelerators: boolean; warnBeforeQuit?: boolean },
  dispatch: (id: AppMenuCommandId, meta?: AppMenuDispatchMeta) => void,
): MenuItemConstructorOptions[] {
  const label = localizer(locale);
  const suppress = options.suppressAccelerators;
  const warnBeforeQuit = options.warnBeforeQuit ?? DEFAULT_WARN_BEFORE_QUIT;
  const item = (
    id: AppMenuCommandId,
    text: string,
    accelerator?: string,
  ): MenuItemConstructorOptions => ({
    id,
    label: text,
    ...(accelerator && !suppress ? { accelerator } : {}),
    click: (_menuItem, _browserWindow, event) =>
      dispatch(id, { triggeredByAccelerator: Boolean(event?.triggeredByAccelerator) }),
  });
  const roleItem = (
    id: AppMenuCommandId,
    role: NonNullable<MenuItemConstructorOptions["role"]>,
    text: string,
  ): MenuItemConstructorOptions => (suppress ? item(id, text) : { id, role, label: text });
  const separator: MenuItemConstructorOptions = { type: "separator" };

  return [
    {
      label: "CodexHost",
      submenu: [
        roleItem("about", "about", label("关于 CodexHost", "About CodexHost")),
        separator,
        item("settings", label("设置…", "Settings…"), "Command+,"),
        separator,
        roleItem("hide", "hide", label("隐藏 CodexHost", "Hide CodexHost")),
        roleItem("hide-others", "hideOthers", label("隐藏其他", "Hide Others")),
        separator,
        {
          id: "warn-before-quit",
          type: "checkbox",
          label: label("退出前按两次 ⌘Q 确认", "Warn Before Quitting (⌘Q)"),
          checked: warnBeforeQuit,
          click: (menuItem) =>
            dispatch("warn-before-quit", {
              checked: typeof menuItem?.checked === "boolean" ? menuItem.checked : !warnBeforeQuit,
            }),
        },
        item("quit", label("退出 CodexHost", "Quit CodexHost"), "Command+Q"),
      ],
    },
    {
      label: label("文件", "File"),
      submenu: [
        item("new-chat", label("新聊天", "New Chat"), "Command+N"),
        item("open-folder", label("打开文件夹…", "Open Folder…"), "Command+O"),
        separator,
        item("close-window", label("关闭窗口", "Close Window"), "Command+W"),
      ],
    },
    {
      label: label("编辑", "Edit"),
      submenu: [
        roleItem("undo", "undo", label("撤销", "Undo")),
        roleItem("redo", "redo", label("重做", "Redo")),
        separator,
        roleItem("cut", "cut", label("剪切", "Cut")),
        roleItem("copy", "copy", label("拷贝", "Copy")),
        roleItem("paste", "paste", label("粘贴", "Paste")),
        separator,
        roleItem("select-all", "selectAll", label("全选", "Select All")),
      ],
    },
    {
      label: label("视图", "View"),
      submenu: [
        item("zoom-in", label("放大", "Zoom In"), "Command+="),
        item("zoom-out", label("缩小", "Zoom Out"), "Command+-"),
        item("zoom-reset", label("实际大小", "Actual Size"), "Command+0"),
        separator,
        item("reload", label("重新加载", "Reload"), "Command+R"),
        separator,
        item("return-home", label("返回本机", "Return to This Computer")),
      ],
    },
    {
      label: label("窗口", "Window"),
      submenu: [
        roleItem("minimize", "minimize", label("最小化", "Minimize")),
        roleItem("zoom-window", "zoom", label("缩放", "Zoom")),
      ],
    },
    {
      label: label("帮助", "Help"),
      submenu: [item("update", label("检查更新", "Check for Updates"))],
    },
  ];
}

/** Tracks which windows are recording a shortcut; suppression lasts while any window records. */
export class ShortcutRecordingTracker {
  private readonly windows = new Set<string>();

  get suppressed(): boolean {
    return this.windows.size > 0;
  }

  /** Returns `true` when the overall suppressed state changed. */
  set(windowId: string, active: boolean): boolean {
    const before = this.suppressed;
    if (active) this.windows.add(windowId);
    else this.windows.delete(windowId);
    return before !== this.suppressed;
  }
}

export interface TrayMenuElectron {
  Tray: new (image: NativeImage) => ElectronTray;
  Menu: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): ElectronMenu;
    setApplicationMenu(menu: ElectronMenu | null): void;
  };
  nativeImage: {
    createFromPath(filePath: string): NativeImage;
    createFromBitmap(
      buffer: Buffer,
      options: { width: number; height: number; scaleFactor?: number },
    ): NativeImage;
  };
  app: Pick<App, "dock" | "getPath" | "isPackaged">;
  shell: Pick<Shell, "readShortcutLink" | "writeShortcutLink">;
}

export interface TrayMenuDeps {
  electron: TrayMenuElectron;
  platform: NodeJS.Platform;
  iconsDir?: string;
  locale: string;
  actions: ShellMenuActions;
  getMainWindow(): BrowserWindow | null;
  getWindowById(windowId: string): BrowserWindow | null;
  /** Opens a session chosen in the macOS Dock menu. */
  openSession(sessionId: string): void;
  openRoom(roomId: string): void;
  getWarnBeforeQuit?(): boolean;
  dismissQuitConfirm?(): void;
  onDispose?(): void;
  showError?(message: string): void;
  schedule?(callback: () => void, delayMs: number): () => void;
}

export interface TrayAndMenuController extends NativeTrayAndMenuController {
  readonly shortcutSuppressed: boolean;
  readonly badgeCount: number;
  readonly trayVisible: boolean;
  /** Installs (or rebuilds) the macOS application menu, or clears the default menu elsewhere. */
  installApplicationMenu(): void;
  /**
   * Re-applies the Windows taskbar overlay after showing the main window from
   * the tray: Explorer recreates the taskbar button asynchronously after `show()`.
   */
  syncBadgeAfterWindowShow(wasVisible: boolean): void;
}

const WINDOWS_BADGE_RESYNC_DELAYS_MS = [150, 500];
const WINDOWS_TASKBAR_REFRESH_DELAY_MS = 3000;
const MACOS_TRAY_ICON_HEIGHT_PT = 18;
const MACOS_TRAY_ICON_SCALE_FACTOR = 2;

export function createTrayAndMenuController(
  ctx: Pick<ShellCoreHostContext, "dispatchMenuCommand">,
  deps: TrayMenuDeps,
): TrayAndMenuController {
  const { electron, platform, actions } = deps;
  const isMac = platform === "darwin";
  const isWindows = platform === "win32";
  const recording = new ShortcutRecordingTracker();
  const schedule =
    deps.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    });
  let tray: ElectronTray | null = null;
  let trayMenu: ElectronMenu | null = null;
  let trayBase: {
    image: NativeImage;
    rgba: Uint8Array | null;
    width: number;
    height: number;
  } | null = null;
  let appMenuInstalled = false;
  let trayVisible = true;
  let currentAppIcon: AppIconPreset | undefined;
  let cancelTaskbarRefresh: (() => void) | undefined;
  let currentMenuBarIcon: MenuBarIconPreset = DEFAULT_MENU_BAR_ICON;
  let badgeCount = 0;
  let pendingTimers: Array<() => void> = [];

  const run = (action: () => void | Promise<void>) => {
    Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (deps.showError) deps.showError(message);
        else console.error("CodexHost: menu action failed", error);
      });
  };

  const dispatchTray = (id: TrayCommandId) => {
    switch (id) {
      case "show":
        return run(() => actions.showMain());
      case "return-home":
        return run(() => actions.returnHome());
      case "official":
        return run(() => actions.openOfficialDesktop());
      case "web":
        return run(() => actions.openWebBrowser());
      case "onboarding":
        return run(() => actions.openOnboarding());
      case "connect":
        return run(() => actions.openConnect());
      case "native-default":
        return run(() => actions.setDefaultSurface("native-shell", true));
      case "official-default":
        return run(() => actions.setDefaultSurface("codex-desktop", true));
      case "ask-default":
        return run(() => actions.setDefaultSurface("native-shell", false));
      case "console":
        return run(() => actions.openConsole());
      case "update":
        return run(() => actions.checkForUpdates());
      case "quit":
        return run(() => actions.quit({ triggeredByAccelerator: false }));
    }
  };

  const dispatchAppMenu = (id: AppMenuCommandId, meta?: AppMenuDispatchMeta) => {
    const webCommand = APP_MENU_WEB_COMMANDS[id];
    if (webCommand) return run(() => ctx.dispatchMenuCommand(webCommand));
    switch (id) {
      case "about":
        return run(() => actions.showAbout());
      case "hide":
        return run(() => actions.hideApp());
      case "hide-others":
        return run(() => actions.hideOtherApps());
      case "warn-before-quit": {
        const next = meta?.checked ?? !(deps.getWarnBeforeQuit?.() ?? DEFAULT_WARN_BEFORE_QUIT);
        return run(() => {
          actions.setWarnBeforeQuit?.(next);
          if (isMac && appMenuInstalled) installApplicationMenu();
        });
      }
      case "quit":
        return run(() =>
          actions.quit({ triggeredByAccelerator: Boolean(meta?.triggeredByAccelerator) }),
        );
      case "close-window":
        return run(() => actions.closeFocusedWindow());
      case "zoom-in":
        return run(() => actions.zoomStep(1));
      case "zoom-out":
        return run(() => actions.zoomStep(-1));
      case "zoom-reset":
        return run(() => actions.zoomReset());
      case "reload":
        return run(() => actions.reloadFocusedWindow());
      case "return-home":
        return run(() => actions.returnHome());
      case "update":
        return run(() => actions.checkForUpdates());
      case "undo":
      case "redo":
      case "cut":
      case "copy":
      case "paste":
      case "select-all":
      case "minimize":
      case "zoom-window":
        return run(() => actions.runFocusedCommand(id));
      default:
        return undefined;
    }
  };

  const installApplicationMenu = () => {
    if (!isMac) {
      electron.Menu.setApplicationMenu(null);
      appMenuInstalled = true;
      return;
    }
    const template = buildAppMenuTemplate(
      deps.locale,
      {
        suppressAccelerators: recording.suppressed,
        warnBeforeQuit: deps.getWarnBeforeQuit?.() ?? DEFAULT_WARN_BEFORE_QUIT,
      },
      dispatchAppMenu,
    );
    electron.Menu.setApplicationMenu(electron.Menu.buildFromTemplate(template));
    appMenuInstalled = true;
  };

  const loadTrayBase = () => {
    if (trayBase) return trayBase;
    const iconsDir = deps.iconsDir ?? resolveIconsDir(__dirname);
    const icon = currentAppIcon ?? DEFAULT_APP_ICON;
    let file = path.join(iconsDir, resolveTrayIconFilename(icon, isMac, currentMenuBarIcon));
    let image = electron.nativeImage.createFromPath(file);
    if (
      image.isEmpty() &&
      (icon !== DEFAULT_APP_ICON || currentMenuBarIcon !== DEFAULT_MENU_BAR_ICON)
    ) {
      file = path.join(
        iconsDir,
        resolveTrayIconFilename(DEFAULT_APP_ICON, isMac, DEFAULT_MENU_BAR_ICON),
      );
      image = electron.nativeImage.createFromPath(file);
    }
    if (image.isEmpty()) {
      console.error(`CodexHost: tray icon not found or empty at ${file}`);
    } else if (isMac) {
      const size = image.getSize();
      if (size.width > 0 && size.height > MACOS_TRAY_ICON_HEIGHT_PT) {
        const targetHeightPt = MACOS_TRAY_ICON_HEIGHT_PT;
        const targetWidthPt = Math.max(1, Math.round((size.width / size.height) * targetHeightPt));
        const pixelWidth = targetWidthPt * MACOS_TRAY_ICON_SCALE_FACTOR;
        const pixelHeight = targetHeightPt * MACOS_TRAY_ICON_SCALE_FACTOR;
        const resized = image.resize({
          width: pixelWidth,
          height: pixelHeight,
          quality: "best",
        });
        const bitmap = resized.toBitmap({ scaleFactor: 1 });
        if (bitmap.length === pixelWidth * pixelHeight * 4) {
          image = electron.nativeImage.createFromBitmap(bitmap, {
            width: pixelWidth,
            height: pixelHeight,
            scaleFactor: MACOS_TRAY_ICON_SCALE_FACTOR,
          });
        } else {
          image = image.resize({
            width: targetWidthPt,
            height: targetHeightPt,
            quality: "best",
          });
        }
      }
      image.setTemplateImage(isMacOsTemplateMenuBarIcon(icon, currentMenuBarIcon));
    }
    let rgba: Uint8Array | null = null;
    let width = 0;
    let height = 0;
    if (isWindows && !image.isEmpty()) {
      const size = image.getSize(1);
      const bitmap = image.toBitmap({ scaleFactor: 1 });
      if (bitmap.length === size.width * size.height * 4) {
        rgba = premultipliedBgraToRgba(bitmap);
        width = size.width;
        height = size.height;
      }
    }
    trayBase = { image, rgba, width, height };
    return trayBase;
  };

  const bitmapImage = (rgba: Uint8Array, width: number, height: number) =>
    electron.nativeImage.createFromBitmap(Buffer.from(rgbaToPremultipliedBgra(rgba)), {
      width,
      height,
      scaleFactor: 1,
    });

  const applyWindowsTrayBadge = () => {
    if (!tray || tray.isDestroyed()) return;
    const base = loadTrayBase();
    const badged =
      badgeCount > 0 && base.rgba
        ? renderBadgedTrayIconRgba(base.rgba, base.width, base.height, badgeCount)
        : null;
    tray.setImage(badged ? bitmapImage(badged, base.width, base.height) : base.image);
    tray.setToolTip(formatTrayTooltip(badgeCount));
  };

  const applyWindowsOverlay = () => {
    const window = deps.getMainWindow();
    if (!window || window.isDestroyed()) return;
    const rgba = renderBadgeRgba(badgeCount);
    const label = formatBadgeLabel(badgeCount);
    window.setOverlayIcon(
      rgba ? bitmapImage(rgba, BADGE_ICON_SIZE, BADGE_ICON_SIZE) : null,
      label ? `${label} unread` : "",
    );
  };

  const applyBadge = () => {
    if (isMac) {
      electron.app.dock?.setBadge(formatBadgeLabel(badgeCount) ?? "");
    } else if (isWindows) {
      // The tray badge keeps badge-only reminders visible while the window is hidden to the tray.
      applyWindowsTrayBadge();
      applyWindowsOverlay();
    }
  };

  const refreshTaskbarButton = () => {
    const window = deps.getMainWindow();
    // A minimized window still has a taskbar button. A window hidden to the tray does not.
    if (!window || window.isDestroyed() || (!window.isVisible() && !window.isMinimized())) return;
    // Recreate just the button after Explorer has indexed the updated link.
    window.setSkipTaskbar(true);
    window.setSkipTaskbar(false);
    if (badgeCount > 0) applyWindowsOverlay();
  };

  const destroyTray = () => {
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = null;
    trayMenu = null;
  };

  const ensureTray = () => {
    if (!appMenuInstalled) installApplicationMenu();
    if (!trayVisible) return;
    if (tray && !tray.isDestroyed()) return;
    const created = new electron.Tray(loadTrayBase().image);
    tray = created;
    created.setToolTip(formatTrayTooltip(badgeCount));
    trayMenu = electron.Menu.buildFromTemplate(buildTrayMenuTemplate(deps.locale, dispatchTray));
    if (platform === "linux") {
      // AppIndicator trays only expose a context menu.
      created.setContextMenu(trayMenu);
    } else {
      created.on("click", () => dispatchTray("show"));
      created.on("right-click", () => {
        if (trayMenu) created.popUpContextMenu(trayMenu);
      });
    }
    if (isWindows && badgeCount > 0) applyWindowsTrayBadge();
  };

  return {
    get shortcutSuppressed() {
      return recording.suppressed;
    },

    get badgeCount() {
      return badgeCount;
    },

    get trayVisible() {
      return trayVisible;
    },

    installApplicationMenu,

    ensureTray,

    setTrayVisible(visible) {
      const next = visible === true;
      if (next === trayVisible) return;
      trayVisible = next;
      if (next) ensureTray();
      else destroyTray();
    },

    setAppIcon(icon, menuBarIcon = currentMenuBarIcon) {
      const nextIcon = normalizeAppIcon(icon);
      const nextMenuBarIcon = normalizeMenuBarIcon(menuBarIcon);
      if (nextIcon === currentAppIcon && nextMenuBarIcon === currentMenuBarIcon) return;
      if (
        isWindows &&
        nextIcon !== currentAppIcon &&
        syncWindowsShortcutIcons(electron, nextIcon)
      ) {
        cancelTaskbarRefresh?.();
        cancelTaskbarRefresh = schedule(refreshTaskbarButton, WINDOWS_TASKBAR_REFRESH_DELAY_MS);
      }
      currentAppIcon = nextIcon;
      currentMenuBarIcon = nextMenuBarIcon;
      trayBase = null;
      if (!tray || tray.isDestroyed()) return;
      if (isWindows && badgeCount > 0) {
        applyWindowsTrayBadge();
      } else {
        tray.setImage(loadTrayBase().image);
      }
    },

    updateTrayMenu() {
      trayMenu = electron.Menu.buildFromTemplate(buildTrayMenuTemplate(deps.locale, dispatchTray));
      if (tray && !tray.isDestroyed() && platform === "linux") tray.setContextMenu(trayMenu);
      if (appMenuInstalled && isMac) installApplicationMenu();
    },

    setBadgeCount(count, sessions = []) {
      badgeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      applyBadge();
      if (isMac) {
        const template = buildDockMenuTemplate({
          label: localizer(deps.locale),
          count: badgeCount,
          sessions,
          openSession: deps.openSession,
          openRoom: deps.openRoom,
          showMain: () => dispatchTray("show"),
        });
        electron.app.dock?.setMenu(electron.Menu.buildFromTemplate(template));
      }
    },

    syncBadgeAfterWindowShow(wasVisible) {
      if (!isWindows) return;
      applyBadge();
      if (wasVisible || badgeCount === 0) return;
      for (const delay of WINDOWS_BADGE_RESYNC_DELAYS_MS) {
        pendingTimers.push(
          schedule(() => {
            const window = deps.getMainWindow();
            if (window && !window.isDestroyed() && window.isVisible()) applyWindowsOverlay();
          }, delay),
        );
      }
    },

    setShortcutRecording(windowId, active) {
      if (recording.set(String(windowId), active === true) && isMac && appMenuInstalled) {
        installApplicationMenu();
      }
    },

    showPageMenu(windowId, x, y) {
      const window = deps.getWindowById(windowId);
      if (!window || window.isDestroyed()) {
        throw new Error("Page context menu is not available for this window");
      }
      const label = localizer(deps.locale)("重新加载", "Reload");
      const menu = electron.Menu.buildFromTemplate([
        {
          id: `reload-page:${windowId}`,
          label,
          click: () => {
            if (!window.isDestroyed()) window.webContents.reload();
          },
        },
      ]);
      const zoom = window.webContents.getZoomFactor();
      const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
      if (
        typeof x === "number" &&
        typeof y === "number" &&
        Number.isFinite(x) &&
        Number.isFinite(y)
      ) {
        menu.popup({ window, x: Math.round(x * scale), y: Math.round(y * scale) });
      } else {
        menu.popup({ window });
      }
    },

    dismissQuitConfirm() {
      deps.dismissQuitConfirm?.();
    },

    dispose() {
      cancelTaskbarRefresh?.();
      for (const cancel of pendingTimers) cancel();
      pendingTimers = [];
      deps.onDispose?.();
      destroyTray();
    },
  };
}
