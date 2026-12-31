/**
 * Track B native capabilities of the Electron desktop shell, wired through
 * the frozen `ShellCoreHostContext` so shell core can mount them with one call.
 */

import { execFile } from "node:child_process";
import path from "node:path";

import type { BrowserWindow } from "electron";

import {
  ENV_DATA_DIR,
  type NativeOcclusionBridge,
  type PickDirectoryOptions,
  type ShellCoreHostContext,
} from "../../shared/contracts.js";
import {
  QuitConfirmController,
  readWarnBeforeQuit,
  saveWarnBeforeQuitSafe,
} from "../core/quit-confirm.js";
import { resolveIconsDir } from "../core/shell-paths.js";
import { createCollabCookieSyncClient } from "./cookie-import/collab-sync.js";
import {
  createSidebarCookieImportController,
  type SidebarCookieImportController,
} from "./cookie-import/index.js";
import { createLiveCookieMirror } from "./cookie-import/live-cookie-mirror.js";
import { createNativeDirectoryPicker } from "./directory-picker.js";
import {
  createDownloadController,
  defaultDownloadsDirResolver,
  type DownloadController,
  type NativeDownloadEvent,
} from "./downloads.js";
import { createSystemFontLister } from "./fonts.js";
import { createOcclusionBridge, loadMacosBridge, type MacosBridge } from "./macos-bridge.js";
import {
  allowedCustomSoundExtensions,
  codexSoundDirectory,
  createNotificationSoundPlayer,
  validateCustomSoundFile,
} from "./notification-sound.js";
import {
  createElectronNotificationPlatform,
  createMacosNotificationPlatform,
  createNotificationController,
  createUnsupportedNotificationPlatform,
  registerWindowsAumidViaReg,
  type NotificationController,
  type NotificationPlatform,
  type NotificationRecord,
} from "./notifications.js";
import { createQuitConfirmHud } from "./quit-confirm-hud.js";
import {
  SIDEBAR_BROWSER_PARTITION,
  createSidebarBrowserController,
  type SidebarBrowserController,
} from "./sidebar-browser.js";
import {
  createTrayAndMenuController,
  type ShellMenuActions,
  type TrayAndMenuController,
} from "./tray-menu.js";
import { createWindowsForegroundHandoff } from "./windows-foreground.js";

export * from "./cookie-import/index.js";
export * from "./directory-picker.js";
export * from "./downloads.js";
export * from "./fonts.js";
export * from "./macos-bridge.js";
export * from "./notification-sound.js";
export * from "./notifications.js";
export * from "./quit-confirm-hud.js";
export * from "./sidebar-browser.js";
export * from "./tray-menu.js";
export * from "./windows-badge.js";

type ElectronModule = typeof import("electron");

const LAUNCHER_ACTION_TIMEOUT_MS = 120_000;

export interface NativeCapabilitiesDeps {
  getMainWindow(): BrowserWindow | null;
  /** Resolves main/session windows by the id used for `setShortcutRecording` / `showPageMenu`. */
  getWindowById(windowId: string): BrowserWindow | null;
  /** Directory holding `tray.png`, `tray-macos.png`, `icon.ico` (default: `<appDir>/icons`). */
  iconsDir?: string;
  /** Extra directories searched first for `codexhost_macos_bridge.node`. */
  nativeModuleDirs?: readonly string[];
  locale?: string;
  /**
   * Shell-owned implementations for tray/menu entries (launcher actions, host
   * return, zoom). Missing entries fall back to the defaults documented on
   * `createDefaultMenuActions`.
   */
  menuActions?: Partial<ShellMenuActions>;
  onNotificationSettingsChanged?(record: Pick<NotificationRecord, "enabled" | "mode">): void;
  onDownloadEvent?(event: NativeDownloadEvent): void;
  /** Injected Electron module (tests); defaults to `require("electron")`. */
  electron?: ElectronModule;
}

export interface NativeCapabilities {
  readonly sidebar: SidebarBrowserController;
  readonly cookieImport: SidebarCookieImportController;
  readonly downloads: DownloadController;
  readonly notifications: NotificationController;
  readonly trayMenu: TrayAndMenuController;
  readonly quitConfirm: QuitConfirmController;
  readonly occlusion: NativeOcclusionBridge;
  readonly macosBridge: MacosBridge;
  allowSetForegroundAny(): boolean;
  listSystemFonts(): Promise<string[]>;
  pickDirectory(options?: PickDirectoryOptions): Promise<string | null>;
  dispose(): void;
}

/** Runs a launcher subcommand with the shell's canonical data directory. */
export function runLauncherCommand(
  ctx: Pick<ShellCoreHostContext, "getLauncherExecutable" | "dataDir">,
  args: readonly string[],
  timeoutMs = LAUNCHER_ACTION_TIMEOUT_MS,
): Promise<string> {
  const executable = ctx.getLauncherExecutable();
  if (!executable) {
    return Promise.reject(
      new Error(
        "CodexHost launcher not found. Reinstall CodexHost or set CODEXHOST_LAUNCHER_EXECUTABLE.",
      ),
    );
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const dataDir = typeof ctx.dataDir === "string" ? ctx.dataDir.trim() : "";
  // eslint-disable-next-line no-control-regex
  if (dataDir.length > 0 && path.isAbsolute(dataDir) && !/[\u0000-\u001f\u007f]/.test(dataDir)) {
    env[ENV_DATA_DIR] = dataDir;
  } else {
    delete env[ENV_DATA_DIR];
  }
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args],
      {
        env,
        timeout: timeoutMs,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || "").trim();
          reject(new Error(detail || error.message));
        } else {
          resolve(String(stdout).trim());
        }
      },
    );
  });
}

function zoomScript(expression: string): string {
  return `void window.__codexhostZoom?.${expression}?.catch?.(() => {})`;
}

/**
 * Defaults: window activation and update checks go through `ctx.activateMainWindow`,
 * launcher entries run `codexhost <subcommand>` (`launch`, `console`, `launch-prefs set …`),
 * "Open Web" opens the home origin in the system browser, and zoom entries call the page
 * `__codexhostZoom` bridge.
 */
export function createDefaultMenuActions(
  ctx: ShellCoreHostContext,
  electron: ElectronModule,
  getMainWindow: () => BrowserWindow | null,
  locale: string,
): ShellMenuActions {
  const zh = locale.toLowerCase().startsWith("zh");
  const focusedOrMain = () => {
    const focused = electron.BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed()) return focused;
    const main = getMainWindow();
    return main && !main.isDestroyed() ? main : null;
  };
  const runInMain = (script: string) => {
    const main = getMainWindow();
    if (main && !main.isDestroyed()) main.webContents.executeJavaScript(script).catch(() => {});
  };
  return {
    showMain: () => ctx.activateMainWindow("show"),
    openOnboarding: () => ctx.activateMainWindow("onboarding"),
    openConnect: () => ctx.activateMainWindow({ route: "/#connect-devices" }),
    returnHome: () => ctx.activateMainWindow("show"),
    openOfficialDesktop: async () => {
      await runLauncherCommand(ctx, ["launch"]);
    },
    openWebBrowser: async () => {
      const home = ctx.getHomeOrigin();
      if (!home)
        throw new Error(zh ? "本机 Web 服务尚未就绪" : "The local Web service is not ready yet");
      await electron.shell.openExternal(home);
    },
    setDefaultSurface: async (surface, remember) => {
      await runLauncherCommand(ctx, [
        "launch-prefs",
        "set",
        "--surface",
        surface,
        "--onboarding-completed",
        remember ? "true" : "false",
      ]);
    },
    openConsole: async () => {
      await runLauncherCommand(ctx, ["console"]);
    },
    checkForUpdates: () => {
      ctx.activateMainWindow({ route: "/#updates" });
    },
    quit: () => ctx.quitApp(),
    closeFocusedWindow: () => {
      const focused = electron.BrowserWindow.getFocusedWindow();
      if (focused && !focused.isDestroyed()) focused.close();
      else getMainWindow()?.hide();
    },
    reloadFocusedWindow: () => focusedOrMain()?.webContents.reload(),
    zoomStep: (delta) => runInMain(zoomScript(`step(${delta})`)),
    zoomReset: () => runInMain(zoomScript("setPercent(100)")),
    runFocusedCommand: (command) => {
      const window = focusedOrMain();
      if (!window) return;
      const contents = window.webContents;
      switch (command) {
        case "undo":
          return contents.undo();
        case "redo":
          return contents.redo();
        case "cut":
          return contents.cut();
        case "copy":
          return contents.copy();
        case "paste":
          return contents.paste();
        case "select-all":
          return contents.selectAll();
        case "minimize":
          return window.minimize();
        case "zoom-window":
          return window.isMaximized() ? window.unmaximize() : window.maximize();
      }
    },
    showAbout: () => electron.app.showAboutPanel(),
    hideApp: () => electron.app.hide?.(),
    hideOtherApps: () => electron.Menu.sendActionToFirstResponder?.("hideOtherApplications:"),
  };
}

function createNotificationPlatform(
  ctx: ShellCoreHostContext,
  electron: ElectronModule,
  bridge: MacosBridge,
  iconsDir: string,
): NotificationPlatform {
  if (ctx.platform === "darwin") return createMacosNotificationPlatform(bridge);
  if (ctx.platform === "win32" || ctx.platform === "linux") {
    const iconPath = ctx.platform === "win32" ? path.join(iconsDir, "icon.ico") : null;
    return createElectronNotificationPlatform({
      platform: ctx.platform,
      Notification: electron.Notification,
      setAppUserModelId: (id) => electron.app.setAppUserModelId(id),
      registerWindowsAumid: () => registerWindowsAumidViaReg(iconPath),
      iconPath: ctx.platform === "linux" ? path.join(iconsDir, "tray.png") : null,
    });
  }
  return createUnsupportedNotificationPlatform();
}

/**
 * Creates every Track B native capability. Call after `app.whenReady()`.
 *
 * Renderer channels emitted through `ctx.emitToMainRenderer`:
 * - `codexhost:sidebar-browser-state` — `SidebarBrowserEvent`
 * - `codexhost:download-event` — Web UI download event (`WebUiDownloadEvent`)
 * - `codexhost://notification-click` — `NotificationClickPayload` (page then calls `takePendingClick`)
 */
export function createNativeCapabilities(
  ctx: ShellCoreHostContext,
  deps: NativeCapabilitiesDeps,
): NativeCapabilities {
  const electron = deps.electron ?? (require("electron") as ElectronModule);
  const locale = deps.locale ?? electron.app.getLocale();
  const iconsDir = deps.iconsDir ?? resolveIconsDir(__dirname);
  const macosBridge = loadMacosBridge({
    platform: ctx.platform,
    resourcesPath: (process as { resourcesPath?: string }).resourcesPath ?? null,
    moduleDir: __dirname,
    extraDirs: deps.nativeModuleDirs ?? [],
  });

  const sidebar = createSidebarBrowserController(ctx, {
    getMainWindow: deps.getMainWindow,
    createView: (options) => new electron.WebContentsView(options),
    platform: ctx.platform,
    locale,
    buildContextMenu: (template) => electron.Menu.buildFromTemplate(template),
    writeClipboardText: (text) => electron.clipboard.writeText(text),
    openExternal: (url) => electron.shell.openExternal(url),
  });

  const collabCookieSync = ctx.getHomeLogin
    ? createCollabCookieSyncClient({ getHomeLogin: () => ctx.getHomeLogin!() })
    : undefined;
  const liveCookieMirror = collabCookieSync
    ? createLiveCookieMirror({
        getSidebarSession: () => electron.session.fromPartition(SIDEBAR_BROWSER_PARTITION),
        collabSync: collabCookieSync,
        getHomeOrigin: () => ctx.getHomeOrigin(),
      })
    : undefined;
  const cookieImport = createSidebarCookieImportController(ctx, {
    getSidebarSession: () => electron.session.fromPartition(SIDEBAR_BROWSER_PARTITION),
    ...(collabCookieSync ? { collabCookieSync } : {}),
    ...(liveCookieMirror
      ? {
          suppressMirrorSites: (sites) => liveCookieMirror.suppressSites(sites),
          onCleanupSync: () => liveCookieMirror.dispose(),
        }
      : {}),
  });
  liveCookieMirror?.start();

  const downloads = createDownloadController(ctx, {
    getDownloadsDir: defaultDownloadsDirResolver((name) => electron.app.getPath(name)),
    showItemInFolder: (filePath) => electron.shell.showItemInFolder(filePath),
    ...(deps.onDownloadEvent ? { onEvent: deps.onDownloadEvent } : {}),
  });

  const quitConfirmHud = createQuitConfirmHud({
    electron,
    platform: ctx.platform,
    getLocale: () => deps.locale ?? electron.app.getLocale(),
    getMainWindow: deps.getMainWindow,
  });
  const quitConfirm = new QuitConfirmController({
    enabled: readWarnBeforeQuit(ctx.dataDir),
    hud: quitConfirmHud,
    onQuit: () => ctx.quitApp(),
    onEnabledChange: (enabled) => {
      saveWarnBeforeQuitSafe(ctx.dataDir, enabled);
    },
  });

  const menuActions: ShellMenuActions = {
    ...createDefaultMenuActions(ctx, electron, deps.getMainWindow, locale),
    quit: (options) =>
      quitConfirm.requestQuit({
        triggeredByAccelerator: Boolean(options?.triggeredByAccelerator),
        platform: ctx.platform,
      }),
    setWarnBeforeQuit: (enabled) => {
      quitConfirm.setEnabled(enabled);
    },
    ...deps.menuActions,
  };
  const trayMenu = createTrayAndMenuController(ctx, {
    electron,
    platform: ctx.platform,
    iconsDir,
    locale,
    actions: menuActions,
    getMainWindow: deps.getMainWindow,
    getWindowById: deps.getWindowById,
    openSession: (sessionId) => notifications.openSession(sessionId),
    getWarnBeforeQuit: () => quitConfirm.isEnabled,
    dismissQuitConfirm: () => quitConfirm.beginStopping(),
    onDispose: () => quitConfirm.dispose(),
    showError: (message) => electron.dialog.showErrorBox("CodexHost", message),
  });

  const soundPlayer = createNotificationSoundPlayer({
    platform: ctx.platform,
    dataDir: ctx.dataDir,
    async getCodexSoundDirectory() {
      const output = await runLauncherCommand(ctx, ["inspect", "--json"], 3000);
      const { desktop } = JSON.parse(output) as { desktop?: { installRoot?: unknown } | null };
      return codexSoundDirectory(ctx.platform, desktop?.installRoot);
    },
  });
  const zhLocale = locale.toLowerCase().startsWith("zh");
  const pickSoundFile = async (): Promise<string | null> => {
    const extensions = [...allowedCustomSoundExtensions(ctx.platform)];
    if (extensions.length === 0) return null;
    const owner = deps.getMainWindow();
    const dialogOptions = {
      title: zhLocale ? "选择通知提示音" : "Choose notification sound",
      properties: ["openFile"] as Array<"openFile">,
      filters: [{ name: zhLocale ? "音频文件" : "Audio files", extensions }],
    };
    const result =
      owner && !owner.isDestroyed()
        ? await electron.dialog.showOpenDialog(owner, dialogOptions)
        : await electron.dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0] ?? null;
  };

  const notifications = createNotificationController(ctx, {
    platform: createNotificationPlatform(ctx, electron, macosBridge, iconsDir),
    applyBadge: (count, sessions) => trayMenu.setBadgeCount(count, sessions),
    openExternal: (url) => electron.shell.openExternal(url),
    soundPlayer,
    pickSoundFile,
    validateCustomSoundFile: (filePath) => validateCustomSoundFile(filePath, ctx.platform),
    ...(deps.onNotificationSettingsChanged
      ? { onSettingsChanged: deps.onNotificationSettingsChanged }
      : {}),
  });

  const listSystemFonts = createSystemFontLister(ctx);
  const pickDirectory = createNativeDirectoryPicker({
    getMainWindow: deps.getMainWindow,
    showOpenDialog: (owner, options) => electron.dialog.showOpenDialog(owner, options),
    showOpenDialogWithoutOwner: (options) => electron.dialog.showOpenDialog(options),
  });

  return {
    sidebar,
    cookieImport,
    downloads,
    notifications,
    trayMenu,
    quitConfirm,
    occlusion: createOcclusionBridge(macosBridge),
    macosBridge,
    allowSetForegroundAny: createWindowsForegroundHandoff(ctx, deps.getMainWindow),
    listSystemFonts,
    pickDirectory,
    dispose() {
      liveCookieMirror?.dispose();
      sidebar.closeAll();
      cookieImport.cleanupSync?.();
      void cookieImport.cancel();
      downloads.cancelAll();
      notifications.dispose();
      quitConfirm.dispose();
      trayMenu.dispose();
    },
  };
}
