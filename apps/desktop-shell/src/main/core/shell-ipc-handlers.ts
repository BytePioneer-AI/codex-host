import { app, nativeTheme, shell } from "electron";

import {
  ZOOM_LADDER,
  type AppIconPreset,
  type MenuBarIconPreset,
  type MenuBarIconStatePayload,
  type NativeDownloadController,
  type NativeNotificationController,
  type NativeOcclusionBridge,
  type NativeSidebarController,
  type NativeSidebarCookieImportController,
  type NativeTrayAndMenuController,
  type NotificationMode,
  type NotificationSendPayload,
  type NotificationSoundPatch,
  type NotificationStreamHandoffPayload,
  type SidebarBrowserBounds,
  type SidebarBrowserNavAction,
  type ZoomStatePayload,
} from "../../shared/contracts.js";
import type { IpcCallerInfo, ShellIpcHandlers } from "./ipc-router.js";
import type { LauncherBridge } from "./launcher-bridge.js";
import type { MenuBarIconController } from "./menu-bar.js";
import type { MainWindowController } from "./main-window.js";
import type { ProcessIdentityProvider } from "./process-identity.js";
import { displayWebUrl, ensureWebReady, readLiveWebReadyOptional } from "./readiness.js";
import { safeGetOsProcessId, type WebContentRecovery } from "./recovery.js";
import {
  APP_ORIGIN,
  LOADING_PATH,
  ONBOARDING_PATH,
  isSameWebOrigin,
  normalizeRegisteredOrigin,
  originString,
} from "./security.js";
import type { SessionWindowManager } from "./session-window.js";
import { platformNameForUi, sanitizeHomeMetaField } from "./shell-paths.js";
import { normalizeDiagnosticInput, recordStartupDiagnostic } from "./startup-log.js";
import type {
  HomeComputerMeta,
  LaunchSurface,
  PendingHostSwitch,
  PreloadBootstrapConfig,
  ShellPage,
  ShellPageState,
  ShellStatus,
  WindowThemeSource,
} from "./types.js";
import {
  computeWindowFocused,
  computeWindowHidden,
  type WindowVisibilityTracker,
} from "./visibility.js";
import type { ZoomController } from "./zoom.js";

const MAIN_LABEL = "main";

export interface ShellIpcBindingState {
  readonly canonicalDataDir: string;
  readonly version: string;
  readonly bootId: string;
  readonly homeOriginNonce: string;
  readonly launcher: LauncherBridge;
  readonly processIdentity: ProcessIdentityProvider;
  readonly zoom: ZoomController;
  readonly visibility: WindowVisibilityTracker;
  readonly recovery: WebContentRecovery;
  readonly mainWindow: MainWindowController;
  readonly sessionWindows: SessionWindowManager;
  readonly sidebar: NativeSidebarController;
  readonly cookieImport: NativeSidebarCookieImportController;
  readonly downloads: NativeDownloadController;
  readonly notifications: NativeNotificationController;
  readonly trayAndMenu: NativeTrayAndMenuController;
  readonly menuBarIcon: Pick<MenuBarIconController, "getState" | "getVisible">;
  readonly occlusion?: NativeOcclusionBridge;
  readonly platform?: NodeJS.Platform;
  readonly supportsNativeDownloads: boolean;
  readonly supportsSidebarBrowser: boolean;
  readonly sidebarBrowserVersion: number;
  allowForeground(): boolean;
  listSystemFonts(): Promise<string[]>;
  getPage(): ShellPage;
  setPage(next: ShellPage): void;
  getHomeLogin(): string | null;
  getActiveOrigin(): string | null;
  setActiveOrigin(next: string | null): void;
  setPendingSwitch(next: PendingHostSwitch | null): void;
  beginHostSwitch(origin: string, isHome: boolean, url: string): PendingHostSwitch;
  setPendingRoute(next: string | null): void;
  getHomeMeta(): HomeComputerMeta;
  getHostRouteRevision(): number;
  takeHostRouteFallback(): string | null;
  setMediaActivity?: (source: string, active: boolean) => void;
  setMemoryDraft(active: boolean): void;
  setActiveDownloads(active: boolean): void;
  setActiveSidebarTab(active: boolean): void;
  setNotificationFlags(enabled: boolean, badgeEnabled: boolean): void;
  getNotificationsEnabled(): boolean;
  beginWeb(replacePage: boolean): void;
  navigateMain(url: string): void;
  setMainVisible(visible: boolean): void;
  applyZoom(caller: IpcCallerInfo, nextPercent: number): Promise<ZoomStatePayload>;
  setMenuBarIconVisible(visible: boolean): MenuBarIconStatePayload;
  setAppIcon?: (icon: AppIconPreset, menuBarIcon: MenuBarIconPreset) => void;
  onNotificationStreamHandoff?: (payload?: NotificationStreamHandoffPayload) => void;
  recordMainRendererMemorySample?: (sample: unknown, rendererPid: number | null) => void;
}

export function createShellIpcHandlers(ctx: ShellIpcBindingState): ShellIpcHandlers {
  return {
    resolveCaller: (webContentsId: number, frameUrl: string): IpcCallerInfo | null => {
      const mainWin = ctx.mainWindow.getWindow();
      if (mainWin && mainWin.webContents.id === webContentsId) {
        return {
          webContentsId,
          window: mainWin,
          label: MAIN_LABEL,
          isMainWindow: true,
          frameUrl,
          originContext: {
            page: ctx.getPage(),
            homeLogin: ctx.getHomeLogin(),
            activeOrigin: ctx.getActiveOrigin(),
            isMainWindow: true,
          },
        };
      }
      const session = ctx.sessionWindows.getByWebContentsId(webContentsId);
      if (session && !session.window.isDestroyed()) {
        return {
          webContentsId,
          window: session.window,
          label: session.label,
          isMainWindow: false,
          frameUrl,
          originContext: {
            page: { kind: "web" },
            homeLogin: ctx.getHomeLogin(),
            activeOrigin: session.originUrl,
            isMainWindow: false,
          },
        };
      }
      return null;
    },

    getPreloadBootstrapConfig: (webContentsId: number): PreloadBootstrapConfig | null => {
      const isMain = ctx.mainWindow.getWebContentsId() === webContentsId;
      const isSession = ctx.sessionWindows.getByWebContentsId(webContentsId) !== null;
      if (!isMain && !isSession) {
        return null;
      }
      return {
        appOrigin: APP_ORIGIN,
        onboarding: ONBOARDING_PATH,
        loading: LOADING_PATH,
        isWindows: process.platform === "win32",
        isMacos: process.platform === "darwin",
        isMainWindow: isMain,
        supportsNativeDownloads: isMain ? ctx.supportsNativeDownloads : false,
        supportsSidebarBrowser: isMain ? ctx.supportsSidebarBrowser : false,
        sidebarBrowserVersion: ctx.sidebarBrowserVersion,
        zoomLadder: ZOOM_LADDER,
        initialZoomPercent: ctx.zoom.getPercent(),
        initialMenuBarIconVisible: ctx.menuBarIcon.getVisible(),
        bootId: ctx.bootId,
        homeOrigin: originString(ctx.getHomeLogin()),
        homeOriginNonce: ctx.homeOriginNonce,
      };
    },

    chooseSurface: async (surface: LaunchSurface, remember: boolean) => {
      if (ctx.getPage().kind !== "onboarding") {
        throw new Error("Launch surface can only be chosen on the onboarding page");
      }
      if (surface === "codex-desktop") {
        const installed = await ctx.launcher.codexInstalled();
        if (!installed) {
          throw new Error("Codex Desktop is not installed / 未安装官方 Codex Desktop");
        }
      }
      await ctx.launcher.setSurface(surface, remember);
      if (surface === "codex-desktop") {
        await ctx.launcher.launchCodexDesktop();
      }
      if (ctx.launcher.isStopping() || ctx.getPage().kind !== "onboarding") {
        return;
      }
      if (surface === "native-shell") {
        ctx.recovery.reset();
        ctx.beginWeb(true);
      } else {
        ctx.setPage({ kind: "dormant" });
        ctx.navigateMain("about:blank");
        ctx.setMainVisible(false);
      }
    },

    retry: () => {
      const page = ctx.getPage();
      if (page.kind === "loading" && page.status === "error") {
        ctx.recovery.reset();
        ctx.beginWeb(true);
      }
    },

    openConsole: async () => {
      await ctx.launcher.run(["console"]);
    },

    getState: async (): Promise<ShellPageState> => {
      const page = ctx.getPage();
      const isOnboarding = page.kind === "onboarding";
      const codexDesktopInstalled = isOnboarding
        ? await ctx.launcher.codexInstalled().catch(() => false)
        : false;
      const webReady = isOnboarding
        ? await readLiveWebReadyOptional(ctx.canonicalDataDir, ctx.processIdentity)
        : null;
      const status: ShellStatus = page.kind === "loading" ? page.status : "starting";
      const message = page.kind === "loading" ? (page.message ?? undefined) : undefined;
      return {
        codexDesktopInstalled,
        locale: app.getLocale() || "en",
        version: ctx.version,
        platform: platformNameForUi(process.platform),
        status,
        ...(message !== undefined ? { message } : {}),
        webRunning: webReady !== null,
        ...(webReady
          ? { webUrl: displayWebUrl(webReady.loginUrl), webLoginUrl: webReady.loginUrl }
          : {}),
      };
    },

    ensureWebAccess: async () => {
      const ready = await ensureWebReady(ctx.launcher, ctx.processIdentity);
      return { webUrl: displayWebUrl(ready.loginUrl), webLoginUrl: ready.loginUrl };
    },

    openWebBrowser: async () => {
      const ready = await ensureWebReady(ctx.launcher, ctx.processIdentity);
      await shell.openExternal(ready.loginUrl);
      return { webUrl: displayWebUrl(ready.loginUrl), webLoginUrl: ready.loginUrl };
    },

    windowStartDragging: () => {
      // Electron handles native dragging via CSS `-webkit-app-region: drag`.
    },

    windowMinimize: (caller: IpcCallerInfo) => {
      caller.window.minimize();
      if (caller.isMainWindow) {
        ctx.mainWindow.scheduleVisibilityRefresh();
      }
    },

    windowToggleMaximize: (caller: IpcCallerInfo) => {
      if (caller.window.isMaximized()) {
        caller.window.unmaximize();
        return false;
      }
      caller.window.maximize();
      return true;
    },

    windowClose: (caller: IpcCallerInfo) => {
      caller.window.close();
    },

    windowOpenSession: async (caller: IpcCallerInfo, route: string, title: string | null) => {
      const homeLogin = ctx.getHomeLogin();
      if (!homeLogin) {
        throw new Error("Home computer login is not available");
      }
      const baseUrl = isSameWebOrigin(caller.frameUrl, homeLogin) ? homeLogin : caller.frameUrl;
      return ctx.sessionWindows.open(baseUrl, route.trim(), title);
    },

    windowAllowForeground: () => ctx.allowForeground(),

    windowSetAppIcon: (icon: AppIconPreset, menuBarIcon: MenuBarIconPreset) => {
      ctx.setAppIcon?.(icon, menuBarIcon);
    },

    windowSetTheme: (_caller: IpcCallerInfo, theme: WindowThemeSource) => {
      nativeTheme.themeSource = theme;
    },

    windowChromeState: (caller: IpcCallerInfo) => ({
      maximized: caller.window.isMaximized(),
      fullscreen: caller.window.isFullScreen(),
    }),

    showPageMenu: (caller: IpcCallerInfo, x?: number, y?: number) => {
      ctx.trayAndMenu.showPageMenu(caller.label, x, y);
    },

    windowVisibilityGet: (caller: IpcCallerInfo) => {
      if (!caller.isMainWindow) {
        let occluded = false;
        const platform = ctx.platform ?? process.platform;
        if (platform === "darwin" && ctx.occlusion && !caller.window.isDestroyed()) {
          try {
            occluded = ctx.occlusion.isOccluded(caller.window.getNativeWindowHandle());
          } catch {
            occluded = false;
          }
        }
        const hidden = computeWindowHidden(
          caller.window.isVisible(),
          caller.window.isMinimized(),
          occluded,
        );
        const focused = computeWindowFocused(
          hidden,
          typeof caller.window.isFocused === "function" ? caller.window.isFocused() : true,
        );
        return {
          hidden,
          focused,
          revision: 0,
        };
      }
      const { hidden, focused } = ctx.mainWindow.computeVisibilityState();
      ctx.visibility.update(hidden, focused);
      return ctx.visibility.getState();
    },

    windowZoomGet: () => ctx.zoom.getState(),

    windowZoomStep: async (caller: IpcCallerInfo, delta: number) =>
      ctx.applyZoom(caller, ctx.zoom.resolveStep(delta)),

    windowZoomSet: async (caller: IpcCallerInfo, percent: number) =>
      ctx.applyZoom(caller, ctx.zoom.resolveSet(percent)),

    menuBarIconGet: () => ctx.menuBarIcon.getState(),

    menuBarIconSet: (visible: boolean) => ctx.setMenuBarIconVisible(visible),

    shortcutRecordingSet: (caller: IpcCallerInfo, active: boolean) => {
      ctx.trayAndMenu.setShortcutRecording(caller.label, active);
    },

    resolveHostRouteDispatch: (revision: number, accepted: boolean) => {
      if (revision !== ctx.getHostRouteRevision()) {
        return;
      }
      const fallback = ctx.takeHostRouteFallback();
      if (!accepted && fallback) {
        ctx.navigateMain(fallback);
      }
    },

    hostSwitchState: (caller: IpcCallerInfo) => {
      const homeLogin = ctx.getHomeLogin();
      if (!homeLogin) {
        throw new Error("Home computer login is not available");
      }
      const isRemote = !isSameWebOrigin(caller.frameUrl, homeLogin);
      const homeOrigin = originString(homeLogin);
      const homeMeta = ctx.getHomeMeta();
      return {
        isRemote,
        ...(homeMeta.nodeId ? { homeNodeId: homeMeta.nodeId } : {}),
        ...(homeMeta.name ? { homeName: homeMeta.name } : {}),
        ...(homeMeta.platform ? { homePlatform: homeMeta.platform } : {}),
        ...(homeOrigin ? { homeOrigin } : {}),
      };
    },

    hostSwitchNavigate: (
      caller: IpcCallerInfo,
      url: string,
      homeName: string | null,
      homePlatform: string | null,
      homeNodeId: string | null = null,
    ) => {
      const homeLogin = ctx.getHomeLogin();
      if (!homeLogin) {
        throw new Error("Home computer login is not available");
      }
      if (!caller.isMainWindow || !isSameWebOrigin(caller.frameUrl, homeLogin)) {
        throw new Error("Host switching is only allowed from the local home origin");
      }
      const trimmedUrl = url.trim();
      const registeredOrigin = normalizeRegisteredOrigin(trimmedUrl);
      if (isSameWebOrigin(trimmedUrl, homeLogin)) {
        ctx.beginHostSwitch(registeredOrigin, true, homeLogin);
        return;
      }
      const homeMeta = ctx.getHomeMeta();
      const nextNodeId = sanitizeHomeMetaField(homeNodeId, 64);
      const nextName = sanitizeHomeMetaField(homeName, 120);
      const nextPlatform = sanitizeHomeMetaField(homePlatform, 64);
      homeMeta.nodeId = nextNodeId;
      if (nextName) homeMeta.name = nextName;
      if (nextPlatform) homeMeta.platform = nextPlatform;
      ctx.beginHostSwitch(registeredOrigin, false, trimmedUrl);
    },

    hostSwitchReturnHome: () => {
      const homeLogin = ctx.getHomeLogin();
      if (ctx.getPage().kind === "web" && homeLogin) {
        const homeOrigin = normalizeRegisteredOrigin(homeLogin);
        ctx.setPendingRoute(null);
        ctx.recovery.clearTripped();
        ctx.beginHostSwitch(homeOrigin, true, homeLogin);
      } else {
        ctx.setActiveOrigin(null);
        ctx.setPendingSwitch(null);
        ctx.setPendingRoute(null);
        ctx.sidebar.closeAll();
        ctx.setActiveSidebarTab(false);
        ctx.beginWeb(true);
      }
    },

    startupDiagnosticReport: (diagnostic: unknown) => {
      recordStartupDiagnostic(ctx.canonicalDataDir, normalizeDiagnosticInput(diagnostic));
    },

    memoryDiagnosticReport: (caller: IpcCallerInfo, sample: unknown) => {
      ctx.recordMainRendererMemorySample?.(sample, safeGetOsProcessId(caller.window.webContents));
    },

    windowSetMediaActivity: (source: string, active: boolean) => {
      ctx.setMediaActivity?.(source, active);
    },

    windowSetMemoryDraft: (active: boolean) => {
      ctx.setMemoryDraft(active);
    },

    notificationTakeClick: () => ctx.notifications.takePendingClick(),
    notificationGetState: async (includeSounds) => {
      const state = await ctx.notifications.getState(includeSounds);
      ctx.setNotificationFlags(
        state.enabled,
        state.enabled && (state.mode === "badge" || state.mode === "both"),
      );
      return state;
    },
    notificationRequestPermission: () => ctx.notifications.requestPermission(),
    notificationSetEnabled: async (enabled: boolean) => {
      const result = await ctx.notifications.setEnabled(enabled);
      const state = await ctx.notifications.getState();
      ctx.setNotificationFlags(
        state.enabled,
        state.enabled && (state.mode === "badge" || state.mode === "both"),
      );
      return result;
    },
    notificationSetMode: async (mode: NotificationMode) => {
      const result = await ctx.notifications.setMode(mode);
      const state = await ctx.notifications.getState();
      ctx.setNotificationFlags(
        state.enabled,
        state.enabled && (state.mode === "badge" || state.mode === "both"),
      );
      return result;
    },
    notificationSetSound: async (patch: NotificationSoundPatch) =>
      ctx.notifications.setSound(patch),
    notificationPreviewSound: async (override?: NotificationSoundPatch) =>
      ctx.notifications.previewSound(override),
    notificationPickSoundFile: async () => ctx.notifications.pickSoundFile(),
    notificationSetBadgeCount: async (count, sessions) =>
      ctx.notifications.setBadgeCount(count, sessions),
    notificationSetLiveActivityEnabled: async (enabled) =>
      ctx.notifications.setLiveActivityEnabled
        ? ctx.notifications.setLiveActivityEnabled(enabled)
        : false,
    notificationUpdateLiveActivity: async (state) => {
      if (ctx.notifications.updateLiveActivity) {
        await ctx.notifications.updateLiveActivity(state);
      }
    },
    notificationSend: (payload: NotificationSendPayload) => ctx.notifications.send(payload),
    notificationStreamHandoff: (payload?: NotificationStreamHandoffPayload) => {
      ctx.onNotificationStreamHandoff?.(payload);
    },
    notificationOpenSettings: () => ctx.notifications.openSettings(),

    downloadStart: async (params) => {
      const homeLogin = ctx.getHomeLogin();
      const homeOrigin = originString(homeLogin);
      if (!homeLogin || !homeOrigin) {
        throw new Error("Downloads require an authenticated Web origin");
      }
      let cookieHeader: string | undefined;
      const mainWin = ctx.mainWindow.getWindow();
      if (mainWin && !mainWin.isDestroyed()) {
        try {
          const cookies = await mainWin.webContents.session.cookies.get({ url: homeOrigin });
          if (cookies.length > 0) {
            cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
          }
        } catch {
          // Proceed without cookies if session cookie lookup fails.
        }
      }
      ctx.setActiveDownloads(true);
      try {
        await ctx.downloads.start(params, homeLogin, cookieHeader);
      } catch (error) {
        ctx.setActiveDownloads(ctx.downloads.hasActiveDownloads?.() ?? false);
        throw error;
      }
    },
    downloadCancel: (id: string) => ctx.downloads.cancel(id),
    downloadReveal: (id: string) => ctx.downloads.reveal(id),

    codexDesktopInstalled: () => ctx.launcher.codexInstalled(),
    openCodexDesktop: async () => {
      ctx.allowForeground();
      await ctx.launcher.openCodex();
    },

    sidebarBrowserEnsure: async (
      tabId: string,
      bounds: SidebarBrowserBounds,
      url: string | null,
    ) => {
      await ctx.sidebar.ensure(tabId, bounds, url);
      ctx.setActiveSidebarTab(ctx.sidebar.hasActiveTab?.() ?? true);
    },
    sidebarBrowserNavigate: (tabId: string, url: string) => ctx.sidebar.navigate(tabId, url),
    sidebarBrowserSetAnnotate: async (tabId, enabled) =>
      ctx.sidebar.setAnnotate?.(tabId, enabled) ?? false,
    sidebarBrowserSetBounds: (tabId: string, bounds: SidebarBrowserBounds) =>
      ctx.sidebar.setBounds(tabId, bounds),
    sidebarBrowserNavAction: (tabId: string, action: SidebarBrowserNavAction) =>
      ctx.sidebar.navAction(tabId, action),
    sidebarBrowserClose: async (tabId: string) => {
      await ctx.sidebar.close(tabId);
      ctx.setActiveSidebarTab(ctx.sidebar.hasActiveTab?.() ?? false);
    },
    sidebarBrowserImportListSources: () => ctx.cookieImport.listSources(),
    sidebarBrowserImportListSites: (browserId, profileId) =>
      ctx.cookieImport.listSites(browserId, profileId),
    sidebarBrowserImportRun: (browserId, profileId, sites) =>
      ctx.cookieImport.importSites(browserId, profileId, sites),
    sidebarBrowserImportCancel: () => ctx.cookieImport.cancel(),
    sidebarBrowserImportManage: (params) =>
      params.action === "list"
        ? ctx.cookieImport.listImported()
        : ctx.cookieImport.removeImportedSite(params.site),
    sidebarBrowserImportFindOffer: (url) => ctx.cookieImport.findOffer(url),

    listSystemFonts: () => ctx.listSystemFonts(),
  };
}
