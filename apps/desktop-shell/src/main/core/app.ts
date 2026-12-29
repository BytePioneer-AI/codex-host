import crypto from "node:crypto";

import { app, nativeImage, shell, type BrowserWindow, type WebContents } from "electron";

import {
  DEFAULT_APP_ICON,
  IPC_MEMORY_DIAG_REQUEST,
  SHELL_BUNDLE_ID,
  type AppIconPreset,
  type ExtensionWindowManager,
  type MenuBarIconStatePayload,
  type MenuBarIconPreset,
  type NativeDownloadController,
  type NativeNotificationController,
  type NativeOcclusionBridge,
  type NativeSidebarController,
  type NativeSidebarCookieImportController,
  type NativeTrayAndMenuController,
  type ShellCoreHostContext,
} from "../../shared/contracts.js";
import { AppIconController, resolveDockIconPath } from "./app-icon.js";
import {
  canonicalizeDataDir,
  extractCliArgsFromProcessArgv,
  optionsToActivation,
  parseCliOptions,
  parseCodexHostUrl,
  type ShellCliOptions,
  type TraditionalActivationAction,
} from "./cli.js";
import {
  installEmbeddedProtocolHandler,
  registerEmbeddedSchemePrivilege,
} from "./embedded-protocol.js";
import { applyPreHibernateRoute, extractSafePreHibernateRoute } from "./hibernate.js";
import {
  HibernateCoordinator,
  type HibernateDiagnosticsSnapshot,
} from "./hibernate-coordinator.js";
import {
  InstanceServer,
  acquireSingleInstanceLockOrForward,
  forwardActivationToExistingInstance,
  getUserDataPath,
} from "./instance.js";
import { registerShellIpcHandlers, type IpcCallerInfo } from "./ipc-router.js";
import { LauncherBridge } from "./launcher-bridge.js";
import {
  MainWindowController,
  applyHostSwitchAbort,
  applyHostSwitchFailure,
  applyMainNavigationCommit,
  createGeometryAdapter,
  isRemoteHostNavigationActive,
  resolveWindowIconPath,
} from "./main-window.js";
import {
  MemoryDiagnosticsSampler,
  type MemoryDiagnosticWindowState,
} from "./memory-diagnostics.js";
import { MenuBarIconController } from "./menu-bar.js";
import { PreviewWindowManager } from "./preview-window.js";
import { createProcessIdentityProvider } from "./process-identity.js";
import {
  ShellReadyFile,
  WebReadinessWatcher,
  ensureWebReady,
  readLiveWebReadyOptional,
  type WebReadinessEvent,
} from "./readiness.js";
import {
  WebContentRecovery,
  formatCrashLoopErrorMessage,
  type RenderProcessGoneInfo,
} from "./recovery.js";
import {
  LOADING_PATH,
  ONBOARDING_PATH,
  applyHostRoute,
  embeddedUrl,
  isSameWebOrigin,
  mainPageRecoveryUrl,
  originString,
  shouldDispatchInPageRoute,
} from "./security.js";
import { SessionWindowManager } from "./session-window.js";
import { createShellIpcHandlers } from "./shell-ipc-handlers.js";
import {
  buildUserAgent,
  resolveDefaultUiDir,
  resolveIconsDir,
  resolvePackageVersion,
  resolvePreloadPath,
} from "./shell-paths.js";
import {
  recordChildProcessGoneDiagnostic,
  recordMemoryDiagnosticEvent,
  recordRenderProcessGoneDiagnostic,
  reportQuitStopFailure,
  sanitizeDiagnosticToken,
  sanitizeDiagnosticUrl,
} from "./startup-log.js";
import {
  createFallbackDownloadController,
  createFallbackExtensionWindowManager,
  createFallbackNotificationController,
  createFallbackOcclusionBridge,
  createFallbackSidebarController,
  createFallbackSidebarCookieImportController,
  createFallbackTrayAndMenuController,
} from "./stubs.js";
import {
  pageAcceptsWebEvents,
  pageRelaunchShowsChooser,
  type HomeComputerMeta,
  type NativeCapabilities,
  type PendingHostSwitch,
  type ShellPage,
  type ShellRuntimeOptions,
  type ShellStatus,
} from "./types.js";
import { WindowVisibilityTracker } from "./visibility.js";
import { WindowStateStore } from "./window-state.js";
import { ZoomController } from "./zoom.js";

const MAIN_LABEL = "main";

export type { HibernateDiagnosticsSnapshot };

export class ShellApplication {
  private readonly cli: ShellCliOptions;
  private readonly canonicalDataDir: string;
  private readonly version: string;
  private readonly uiDir: string;
  private readonly preloadPath: string;
  private readonly userAgent: string;
  private readonly bootId: string;
  private readonly homeOriginNonce: string;
  private readonly launcher: LauncherBridge;
  private readonly processIdentity: ReturnType<typeof createProcessIdentityProvider>;
  private readonly zoom: ZoomController;
  private readonly menuBarIcon: MenuBarIconController;
  private readonly appIcon: AppIconController;
  private readonly windowState: WindowStateStore;
  private readonly visibility = new WindowVisibilityTracker(true);
  private readonly hibernateCoordinator: HibernateCoordinator;
  private readonly recovery = new WebContentRecovery();

  private sidebar: NativeSidebarController = createFallbackSidebarController();
  private cookieImport: NativeSidebarCookieImportController =
    createFallbackSidebarCookieImportController();
  private downloads: NonNullable<NativeCapabilities["downloads"]> =
    createFallbackDownloadController();
  private notifications: NativeNotificationController = createFallbackNotificationController();
  private trayAndMenu: NonNullable<NativeCapabilities["trayAndMenu"]> =
    createFallbackTrayAndMenuController();
  private occlusion: NativeOcclusionBridge = createFallbackOcclusionBridge();
  private extensionWindows: ExtensionWindowManager = createFallbackExtensionWindowManager();
  private allowForegroundFn: () => boolean = () => false;
  private listSystemFontsFn: (() => Promise<string[]>) | null = null;
  private disposeDownloadFallback: (() => void) | null = null;
  private attachedDownloadSession: unknown = null;
  private supportsSidebarBrowser = false;
  private supportsNativeDownloads = true;
  private sidebarBrowserVersion = 1;

  private mainWindow!: MainWindowController;
  private previewWindows!: PreviewWindowManager;
  private sessionWindows!: SessionWindowManager;
  private memoryDiagnostics: MemoryDiagnosticsSampler | null = null;
  private instanceServer: InstanceServer | null = null;
  private readyFile: ShellReadyFile | null = null;
  private watcher: WebReadinessWatcher | null = null;
  private disposeIpc: (() => void) | null = null;

  private page: ShellPage;
  private homeLogin: string | null = null;
  private activeOrigin: string | null = null;
  private pendingSwitch: PendingHostSwitch | null = null;
  private nextHostSwitchAttemptId = 0;
  private homeMeta: HomeComputerMeta = { nodeId: null, name: null, platform: null };
  private pendingRoute: string | null;
  private preHibernateRoute: string | null = null;
  private hostRouteRevision = 0;
  private hostRouteFallback: string | null = null;
  private wakeAfterDestroy: "show" | "onboarding" | null = null;
  private memoryDraft = false;
  private activeDownloads = false;
  private activeSidebarTab = false;
  private notificationsEnabled = false;
  private badgeEnabled = false;
  private startupPendingOpenUrlRoute: string | null = null;
  private startupPendingActivations: TraditionalActivationAction[] = [];
  private setupComplete = false;
  private cleaningUp = false;

  constructor(private readonly runtimeOptions: ShellRuntimeOptions = {}) {
    const cliArgs = extractCliArgsFromProcessArgv(process.argv, Boolean(process.defaultApp));
    this.cli = parseCliOptions(cliArgs, process.env, process.platform);
    this.canonicalDataDir = canonicalizeDataDir(this.cli.dataDir);
    this.version = runtimeOptions.version ?? resolvePackageVersion();
    this.uiDir = runtimeOptions.uiDir ?? resolveDefaultUiDir();
    this.preloadPath = resolvePreloadPath();
    this.userAgent = buildUserAgent(this.version, process.platform);
    this.bootId = `${process.pid}-${Date.now()}`;
    this.homeOriginNonce = crypto.randomBytes(16).toString("hex");
    this.pendingRoute = this.cli.route;
    this.page = this.cli.tray
      ? { kind: "dormant" }
      : this.cli.onboarding
        ? { kind: "onboarding" }
        : { kind: "loading", status: "starting", message: null };

    this.launcher = new LauncherBridge({
      shellExecutable: process.execPath,
      dataDir: this.canonicalDataDir,
      explicitDataDir: this.cli.explicitDataDir,
    });
    this.processIdentity = createProcessIdentityProvider(() => this.launcher.executable);
    this.zoom = ZoomController.load(this.canonicalDataDir);
    this.menuBarIcon = MenuBarIconController.load(this.canonicalDataDir);
    this.appIcon = AppIconController.load(this.canonicalDataDir);
    this.windowState = WindowStateStore.load(this.canonicalDataDir);
    this.hibernateCoordinator = new HibernateCoordinator({
      getMainWindow: () => this.mainWindow?.getWindow() ?? null,
      isMainWindowVisibleAndFocused: () => this.isMainWindowVisibleAndFocused(),
      getPage: () => this.page,
      getHomeLogin: () => this.homeLogin,
      setHomeLogin: (loginUrl) => {
        this.homeLogin = loginUrl;
      },
      isStopping: () => this.launcher.isStopping() || this.cleaningUp,
      isNotificationsEnabled: () => this.notificationsEnabled,
      isBadgeEnabled: () => this.badgeEnabled,
      hasActiveDownloads: () => this.downloads.hasActiveDownloads?.() ?? this.activeDownloads,
      hasOpenPreviewWindows: () => this.previewWindows?.hasOpenWindows() ?? false,
      hasOpenSessionWindows: () => this.sessionWindows?.hasOpenWindows() ?? false,
      hasActiveSidebarTab: () => this.sidebar.hasActiveTab?.() ?? this.activeSidebarTab,
      hasMemoryDraft: () => this.memoryDraft,
      isRemoteHostActive: () => isRemoteHostNavigationActive(this.activeOrigin, this.pendingSwitch),
      sendNotification: (payload) => this.notifications.send(payload),
      finalizeDestroy: (nextPage) => this.finalizeHibernateDestroy(nextPage),
      readLiveWebLogin: async () =>
        (await readLiveWebReadyOptional(this.canonicalDataDir, this.processIdentity))?.loginUrl ??
        null,
      triggerReadinessEnsure: () => this.watcher?.triggerEnsure(),
      wakeHiddenAfterUnrecoverableBridge: (reason) =>
        this.wakeHiddenAfterUnrecoverableNotificationBridge(reason),
    });
  }

  async start(): Promise<void> {
    app.setPath("userData", getUserDataPath(this.canonicalDataDir));
    if (process.platform === "win32") {
      app.setAppUserModelId(SHELL_BUNDLE_ID);
    }
    registerEmbeddedSchemePrivilege();

    const initialActivation = optionsToActivation(this.cli);
    if (
      await forwardActivationToExistingInstance(
        this.canonicalDataDir,
        initialActivation,
        this.processIdentity,
      )
    ) {
      app.exit(0);
      return;
    }

    if (
      !(await acquireSingleInstanceLockOrForward({
        dataDir: this.canonicalDataDir,
        action: initialActivation,
        processIdentity: this.processIdentity,
        requestLock: () => app.requestSingleInstanceLock(),
      }))
    ) {
      app.exit(0);
      return;
    }

    app.on("second-instance", (_event, argv) => {
      let action: TraditionalActivationAction = "show";
      try {
        const args = extractCliArgsFromProcessArgv(argv, Boolean(process.defaultApp));
        action = optionsToActivation(parseCliOptions(args, process.env, process.platform));
      } catch {
        action = "show";
      }
      if (!this.setupComplete) {
        this.startupPendingActivations.push(action);
      } else {
        this.handleActivation(action);
      }
    });

    app.on("open-url", (event, rawUrl) => {
      event.preventDefault();
      const parsed = parseCodexHostUrl(rawUrl);
      if (!parsed.ok) return;
      if (!this.setupComplete) this.startupPendingOpenUrlRoute = parsed.route;
      else this.showMain(parsed.route);
    });

    app.on("activate", () => {
      if (this.setupComplete) this.showMain(null);
    });

    app.on("window-all-closed", () => {
      // Tray / hibernated mode keeps the shell process alive until explicit quit.
    });

    app.on("before-quit", () => {
      this.cleanupSync();
    });

    app.on("child-process-gone", (_event, details) => {
      this.handleChildProcessGone(details);
    });

    await app.whenReady();
    await this.initializeAfterReady();
  }

  private async initializeAfterReady(): Promise<void> {
    this.applyMacActivationPolicy(this.macIdleActivationPolicy());

    installEmbeddedProtocolHandler(this.uiDir);
    this.wireCapabilities();
    await this.syncInitialNotificationState();

    this.previewWindows = new PreviewWindowManager({
      userAgent: this.userAgent,
      getLocale: () => app.getLocale() || "en",
      onWindowOpened: () => {
        this.applyMacActivationPolicy("regular");
        this.memoryDiagnostics?.syncActiveState();
      },
      onWindowClosed: (label) => {
        this.syncMacDockAfterSecondaryClose(label);
        this.memoryDiagnostics?.syncActiveState();
      },
      onRenderProcessGone: (event) => {
        recordRenderProcessGoneDiagnostic(this.canonicalDataDir, event);
        if (event.reason !== "clean-exit") {
          console.error(
            `CodexHost: preview window render-process-gone (reason=${sanitizeDiagnosticToken(event.reason)}, exitCode=${event.exitCode}, pid=${event.pid ?? "unknown"}, action=${sanitizeDiagnosticToken(event.action)}, url=${sanitizeDiagnosticUrl(event.url ?? "")})`,
          );
        }
      },
    });

    this.sessionWindows = new SessionWindowManager({
      preloadPath: this.preloadPath,
      userAgent: this.userAgent,
      platform: process.platform,
      getLocale: () => app.getLocale() || "en",
      getHomeLogin: () => this.homeLogin,
      getZoomFactor: () => this.zoom.getFactor(),
      openPreviewWindow: (url, loginUrl) => this.previewWindows.open(url, loginUrl),
      onShortcutRelease: (label) => this.trayAndMenu.setShortcutRecording(label, false),
      onWindowOpened: () => {
        this.applyMacActivationPolicy("regular");
        this.memoryDiagnostics?.syncActiveState();
      },
      onWindowClosed: (label) => {
        this.syncMacDockAfterSecondaryClose(label);
        this.memoryDiagnostics?.syncActiveState();
      },
      onRenderProcessGone: (event) => {
        recordRenderProcessGoneDiagnostic(this.canonicalDataDir, event);
        if (event.reason !== "clean-exit") {
          console.error(
            `CodexHost: session window render-process-gone (reason=${sanitizeDiagnosticToken(event.reason)}, exitCode=${event.exitCode}, pid=${event.pid ?? "unknown"}, action=${sanitizeDiagnosticToken(event.action)}, url=${sanitizeDiagnosticUrl(event.url ?? "")})`,
          );
        }
      },
    });

    this.mainWindow = new MainWindowController({
      preloadPath: this.preloadPath,
      userAgent: this.userAgent,
      platform: process.platform,
      getLocale: () => app.getLocale() || "en",
      windowState: this.windowState,
      visibility: this.visibility,
      occlusion: this.occlusion,
      getPage: () => this.page,
      getHomeLogin: () => this.homeLogin,
      getActiveOrigin: () => this.activeOrigin,
      getPendingOrigin: () => this.pendingSwitch?.origin ?? null,
      getZoomFactor: () => this.zoom.getFactor(),
      isStopping: () => this.launcher.isStopping(),
      onNavigationCommitted: (url) => this.handleMainNavigationCommitted(url),
      onPendingSwitchFailed: (url, reason, attemptId) =>
        this.handleHostSwitchFailed(url, reason, attemptId ?? null),
      onPendingSwitchAborted: (attemptId, abortedUrl) =>
        this.handleHostSwitchAborted(attemptId, abortedUrl),
      onRecoveryNavigationFailed: (failingUrl, recoveryReason) =>
        this.handleMainRecoveryNavigationFailed(failingUrl, recoveryReason),
      onRenderProcessGone: (details) => this.handleRenderProcessGone(details),
      onVisibilityStateChanged: () => {
        this.hibernateCoordinator.onMainWindowVisibilityChanged();
        this.memoryDiagnostics?.syncActiveState();
      },
      onWindowCreated: () => this.applyWindowIcon(this.appIcon.getIcon(), true),
      onCloseRequested: () => this.setMainVisible(false),
      onDestroyed: () => this.handleMainDestroyed(),
      onOpenPreviewWindow: (url, loginUrl) => this.previewWindows.open(url, loginUrl),
    });

    this.memoryDiagnostics = new MemoryDiagnosticsSampler({
      getAppMetrics: () => (typeof app.getAppMetrics === "function" ? app.getAppMetrics() : []),
      collectWindowPids: () => ({
        mainPid: this.mainWindow.getRendererPid(),
        sessionPids: this.sessionWindows.getRendererPids(),
        previewPids: this.previewWindows.getRendererPids(),
        extensionPids: this.extensionWindows.getRendererPids?.() ?? [],
        sidebarPids: this.mainWindow.getSidebarRendererPids(),
      }),
      hasActiveWindows: () => this.hasActiveSamplingWindows(),
      isStopping: () => this.launcher.isStopping() || this.cleaningUp,
      requestMainRendererSample: () => this.requestMainRendererMemorySample(),
      getWindowState: () => this.resolveDiagnosticWindowState(),
      getHibernateContext: () => this.getHibernateDiagnostics(),
      onFootprintJump: (event) => {
        recordMemoryDiagnosticEvent(this.canonicalDataDir, {
          kind: "memory-footprint-jump",
          ...event,
        });
      },
      onSnapshot: (snapshot) => {
        recordMemoryDiagnosticEvent(this.canonicalDataDir, {
          kind: "memory-snapshot",
          ...snapshot,
        });
      },
      onRendererPrivateFootprint: (sample) => {
        recordMemoryDiagnosticEvent(this.canonicalDataDir, {
          kind: "memory-renderer-private",
          ...sample,
        });
      },
    });

    this.disposeIpc = registerShellIpcHandlers(
      createShellIpcHandlers({
        canonicalDataDir: this.canonicalDataDir,
        version: this.version,
        bootId: this.bootId,
        homeOriginNonce: this.homeOriginNonce,
        launcher: this.launcher,
        processIdentity: this.processIdentity,
        zoom: this.zoom,
        visibility: this.visibility,
        recovery: this.recovery,
        mainWindow: this.mainWindow,
        sessionWindows: this.sessionWindows,
        sidebar: this.sidebar,
        cookieImport: this.cookieImport,
        downloads: this.downloads,
        notifications: this.notifications,
        trayAndMenu: this.trayAndMenu,
        menuBarIcon: this.menuBarIcon,
        occlusion: this.occlusion,
        platform: process.platform,
        supportsNativeDownloads: this.supportsNativeDownloads,
        supportsSidebarBrowser: this.supportsSidebarBrowser,
        sidebarBrowserVersion: this.sidebarBrowserVersion,
        allowForeground: () => this.allowForegroundFn(),
        listSystemFonts: () =>
          this.listSystemFontsFn ? this.listSystemFontsFn() : this.launcher.listSystemFonts(),
        getPage: () => this.page,
        setPage: (next) => {
          this.page = next;
        },
        getHomeLogin: () => this.homeLogin,
        getActiveOrigin: () => this.activeOrigin,
        setActiveOrigin: (next) => {
          this.activeOrigin = next;
        },
        setPendingSwitch: (next) => {
          this.pendingSwitch = next;
        },
        beginHostSwitch: (origin, isHome, url) => this.beginHostSwitch(origin, isHome, url),
        setPendingRoute: (next) => {
          this.pendingRoute = next;
        },
        getHomeMeta: () => this.homeMeta,
        getHostRouteRevision: () => this.hostRouteRevision,
        takeHostRouteFallback: () => {
          const fallback = this.hostRouteFallback;
          this.hostRouteFallback = null;
          return fallback;
        },
        setMediaActivity: (source, active) => {
          this.hibernateCoordinator.setMediaActivity(source, active);
        },
        setMemoryDraft: (active) => {
          this.memoryDraft = active;
        },
        setActiveDownloads: (active) => {
          this.activeDownloads = active;
        },
        setActiveSidebarTab: (active) => {
          this.activeSidebarTab = active;
        },
        setNotificationFlags: (enabled, badgeEnabled) => {
          this.updateNotificationFlags(enabled, badgeEnabled);
        },
        getNotificationsEnabled: () => this.notificationsEnabled,
        beginWeb: (replacePage) => this.beginWeb(replacePage),
        navigateMain: (url) => this.navigateMain(url),
        setMainVisible: (visible) => this.setMainVisible(visible),
        applyZoom: (caller, nextPercent) => this.applyZoom(caller, nextPercent),
        setMenuBarIconVisible: (visible) => this.applyMenuBarIconVisible(visible),
        setAppIcon: (icon, menuBarIcon) => this.applyAppIcon(icon, menuBarIcon),
        onNotificationStreamHandoff: (payload) => {
          this.hibernateCoordinator.completeWakeHandoff(payload);
        },
        recordMainRendererMemorySample: (sample, rendererPid) => {
          this.memoryDiagnostics?.recordRendererMemorySample(sample, rendererPid);
        },
      }),
    );

    this.instanceServer = new InstanceServer({
      dataDir: this.canonicalDataDir,
      processIdentity: this.processIdentity,
      onActivation: (action) => this.handleActivation(action),
      canAcceptActivation: () => !this.launcher.isStopping() && !this.cleaningUp,
      extensionWindows: this.extensionWindows,
    });
    await this.instanceServer.start();

    this.readyFile = await ShellReadyFile.publish(
      this.canonicalDataDir,
      this.version,
      this.processIdentity,
    );
    this.trayAndMenu.setAppIcon?.(this.appIcon.getIcon(), this.appIcon.getMenuBarIcon());
    this.trayAndMenu.setTrayVisible(this.menuBarIcon.getVisible());
    this.trayAndMenu.ensureTray();
    this.applyAppIconToNativeShell(this.appIcon.getIcon(), this.appIcon.getMenuBarIcon());

    this.watcher = new WebReadinessWatcher(this.launcher, this.processIdentity, (event) =>
      this.handleWebEvent(event),
    );

    if (!this.cli.tray) {
      const initialUrl = this.cli.onboarding
        ? embeddedUrl(ONBOARDING_PATH, `zoom=${this.zoom.getPercent()}`)
        : embeddedUrl(LOADING_PATH, `status=starting&zoom=${this.zoom.getPercent()}`);
      this.mainWindow.create(initialUrl);
      this.showMain(null);
      if (!this.cli.onboarding) this.beginWeb(false);
    }

    this.setupComplete = true;
    if (this.startupPendingOpenUrlRoute) {
      const route = this.startupPendingOpenUrlRoute;
      this.startupPendingOpenUrlRoute = null;
      this.showMain(route);
    }
    if (this.startupPendingActivations.length > 0) {
      const pending = this.startupPendingActivations.splice(0);
      for (const action of pending) {
        this.handleActivation(action);
      }
    }
  }

  private async syncInitialNotificationState(): Promise<void> {
    try {
      const state = await this.notifications.getState();
      this.updateNotificationFlags(
        state.enabled,
        state.enabled && (state.mode === "badge" || state.mode === "both"),
      );
    } catch {
      // Keep default notification flags if backend query fails at startup.
    }
  }

  private updateNotificationFlags(enabled: boolean, badgeEnabled: boolean): void {
    this.notificationsEnabled = enabled;
    this.badgeEnabled = badgeEnabled;
    this.hibernateCoordinator.onNotificationFlagsChanged(enabled, badgeEnabled);
    this.syncMacDockPolicyIfAllWindowsHidden();
  }

  public getHibernateDiagnostics(): HibernateDiagnosticsSnapshot {
    return this.hibernateCoordinator.getDiagnostics();
  }

  private isMainWindowVisibleAndFocused(): boolean {
    const win = this.mainWindow?.getWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
      return false;
    }
    return typeof win.isFocused === "function"
      ? win.isFocused()
      : this.visibility.getState().focused;
  }

  private resolveDiagnosticWindowState(): MemoryDiagnosticWindowState {
    if (this.page.kind === "hibernated") return "hibernated";
    const win = this.mainWindow?.getWindow();
    if (!win || win.isDestroyed()) return "none";
    if (!win.isVisible()) return "hidden";
    if (win.isMinimized()) return "minimized";
    if (this.mainWindow.isWindowOccluded()) return "occluded";
    return this.visibility.getState().focused ? "focused" : "unfocused";
  }

  private syncMacDockPolicyIfAllWindowsHidden(): void {
    if (process.platform !== "darwin") return;
    const mainWin = this.mainWindow?.getWindow();
    const mainVisible = mainWin ? mainWin.isVisible() : false;
    if (
      !mainVisible &&
      !(this.previewWindows?.hasOpenWindows() ?? false) &&
      !(this.sessionWindows?.hasOpenWindows() ?? false)
    ) {
      this.applyMacActivationPolicy(this.macIdleActivationPolicy());
    }
  }

  private quitApp(): void {
    if (!this.launcher.beginStop()) {
      return;
    }
    this.trayAndMenu.dismissQuitConfirm?.();
    // Unpublish the ready file and close InstanceServer before invoking `codexhost stop` so the
    // launcher stops background services cleanly and relaunch attempts are never swallowed as "ok".
    this.readyFile?.removeIfOwned();
    this.instanceServer?.shutdownSync();
    this.memoryDiagnostics?.stop();
    this.hibernateCoordinator.dispose();
    this.watcher?.stop();
    const mainWin = this.mainWindow?.getWindow();
    if (mainWin && !mainWin.isDestroyed()) {
      this.windowState.capture(createGeometryAdapter(mainWin));
      this.windowState.flush();
      mainWin.hide();
    }
    this.sessionWindows?.saveStateOnceBeforeExit(this.canonicalDataDir, this.homeLogin);
    void this.finishQuitAfterStop();
  }

  private async finishQuitAfterStop(): Promise<void> {
    try {
      await this.launcher.run(["stop"]);
      this.cleanupSync();
      app.exit(0);
    } catch (error) {
      reportQuitStopFailure({
        dataDir: this.canonicalDataDir,
        error,
        locale: app.getLocale() || "en",
        sendNotification: (payload) => this.notifications.send(payload),
      });
      this.cleanupSync();
      app.exit(1);
    }
  }

  private returnHome(): void {
    if (this.launcher.isStopping()) {
      return;
    }
    this.pendingRoute = null;
    this.preHibernateRoute = null;
    this.recovery.clearTripped();
    this.sidebar.closeAll();
    this.activeSidebarTab = false;
    void this.cookieImport.cancel();
    const hasWindow = this.mainWindow?.getWindow() !== null;
    if (!hasWindow || this.page.kind === "hibernated") {
      this.activeOrigin = null;
      this.pendingSwitch = null;
      this.showMain(null);
      return;
    }
    if (this.homeLogin) {
      const homeOrigin = originString(this.homeLogin);
      const switchingFromRemote =
        this.page.kind === "web" &&
        homeOrigin !== null &&
        (isRemoteHostNavigationActive(this.activeOrigin, this.pendingSwitch) ||
          this.pendingSwitch !== null);
      if (switchingFromRemote && homeOrigin) {
        this.beginHostSwitch(homeOrigin, true, this.homeLogin);
      } else {
        this.activeOrigin = null;
        this.pendingSwitch = null;
        this.page = { kind: "web" };
        this.navigateMain(this.homeLogin);
      }
    } else {
      this.beginWeb(true);
    }
    this.setMainVisible(true);
  }

  private async openWebBrowser(): Promise<void> {
    const ready = await ensureWebReady(this.launcher, this.processIdentity);
    await shell.openExternal(ready.loginUrl);
  }

  private async openOfficialDesktop(): Promise<void> {
    this.allowForegroundFn();
    await this.launcher.openCodex();
  }

  private wireCapabilities(): void {
    const hostContext: ShellCoreHostContext = {
      dataDir: this.canonicalDataDir,
      version: this.version,
      platform: process.platform,
      getHomeOrigin: () => originString(this.homeLogin),
      getHomeLogin: () => this.homeLogin,
      getLauncherExecutable: () => this.launcher.executable,
      emitToMainRenderer: (channel, payload) => {
        if (channel === "download" || channel === "codexhost:download-event") {
          const phase = (payload as { phase?: string } | null)?.phase;
          if (phase === "started" || phase === "progress" || phase === "downloading") {
            this.activeDownloads = true;
          }
          if (phase === "completed" || phase === "failed" || phase === "cancelled") {
            this.activeDownloads = this.downloads.hasActiveDownloads?.() ?? false;
          }
          if (this.isMainHomeWebContents(this.mainWindow?.getWindow()?.webContents)) {
            this.mainWindow?.emitEvent({ type: "download", payload });
          }
        } else if (channel === "sidebar-browser" || channel === "codexhost:sidebar-browser-state") {
          const kind = (payload as { kind?: string } | null)?.kind;
          if (kind === "closed") {
            this.activeSidebarTab = this.sidebar.hasActiveTab?.() ?? false;
          }
          this.mainWindow?.emitEvent({ type: "sidebar-browser", payload });
        } else if (
          channel === "notification-click" ||
          channel === "codexhost://notification-click"
        ) {
          this.mainWindow?.emitEvent({ type: "notification-click", payload });
        } else {
          this.mainWindow?.emitEvent({ type: channel, payload });
        }
      },
      dispatchMenuCommand: (commandId) => {
        this.mainWindow?.emitEvent({ type: "menu-command", commandId });
      },
      activateMainWindow: (action) => {
        if (!this.setupComplete) {
          this.startupPendingActivations.push(action);
          return;
        }
        if (action === "onboarding") this.showOnboarding();
        else if (action === "show") this.showMain(null);
        else this.showMain(action.route);
      },
      quitApp: () => {
        this.quitApp();
      },
      returnHome: () => {
        this.returnHome();
      },
      openWebBrowser: () => this.openWebBrowser(),
      openOfficialDesktop: () => this.openOfficialDesktop(),
      onNotificationSettingsChanged: (record) => {
        this.updateNotificationFlags(
          record.enabled,
          record.enabled && (record.mode === "badge" || record.mode === "both"),
        );
      },
    };

    const windowLookup = {
      getMainWindow: () => this.mainWindow?.getWindow() ?? null,
      getWindowById: (windowId: string) => {
        if (windowId === MAIN_LABEL) return this.mainWindow?.getWindow() ?? null;
        return this.sessionWindows?.getByLabel(windowId) ?? null;
      },
    };

    const nativeCap =
      typeof this.runtimeOptions.nativeCapabilities === "function"
        ? this.runtimeOptions.nativeCapabilities(hostContext, windowLookup)
        : this.runtimeOptions.nativeCapabilities;
    if (nativeCap) {
      if (nativeCap.sidebar) {
        this.sidebar = nativeCap.sidebar;
        this.supportsSidebarBrowser = nativeCap.supportsSidebarBrowser ?? true;
      }
      if (nativeCap.cookieImport) this.cookieImport = nativeCap.cookieImport;
      if (nativeCap.downloads) this.downloads = nativeCap.downloads;
      if (nativeCap.notifications) this.notifications = nativeCap.notifications;
      if (nativeCap.trayAndMenu) this.trayAndMenu = nativeCap.trayAndMenu;
      if (nativeCap.occlusion) this.occlusion = nativeCap.occlusion;
      if (nativeCap.allowSetForegroundAny) this.allowForegroundFn = nativeCap.allowSetForegroundAny;
      if (nativeCap.listSystemFonts) this.listSystemFontsFn = nativeCap.listSystemFonts;
      if (typeof nativeCap.supportsNativeDownloads === "boolean") {
        this.supportsNativeDownloads = nativeCap.supportsNativeDownloads;
      }
      if (typeof nativeCap.sidebarBrowserVersion === "number") {
        this.sidebarBrowserVersion = nativeCap.sidebarBrowserVersion;
      }
    }

    const extMgr =
      typeof this.runtimeOptions.extensionWindowManager === "function"
        ? this.runtimeOptions.extensionWindowManager(hostContext)
        : this.runtimeOptions.extensionWindowManager;
    if (extMgr) this.extensionWindows = extMgr;
  }

  /**
   * macOS activation policy while no window is open. A hidden menu bar icon leaves
   * the Dock as the only way back to the window, so keep the app regular then.
   */
  private macIdleActivationPolicy(): "regular" | "accessory" {
    return this.badgeEnabled || !this.menuBarIcon.getVisible() ? "regular" : "accessory";
  }

  private applyMenuBarIconVisible(visible: boolean): MenuBarIconStatePayload {
    const { state, changed } = this.menuBarIcon.commit(visible);
    if (changed) {
      this.menuBarIcon.persistIfChanged(this.canonicalDataDir);
      this.trayAndMenu.setTrayVisible(state.visible);
      this.syncMacDockPolicyIfAllWindowsHidden();
    }
    return state;
  }

  private applyWindowIcon(icon: AppIconPreset, preserveDefault = false): void {
    if (process.platform === "darwin" || (preserveDefault && icon === DEFAULT_APP_ICON)) return;
    const win = this.mainWindow?.getWindow();
    if (!win || win.isDestroyed() || typeof win.setIcon !== "function") return;
    const iconPath =
      icon === DEFAULT_APP_ICON
        ? (resolveWindowIconPath(process.platform) ?? resolveDockIconPath(resolveIconsDir(), icon))
        : resolveDockIconPath(resolveIconsDir(), icon);
    if (!iconPath) return;
    try {
      const image = nativeImage.createFromPath(iconPath);
      if (!image.isEmpty()) win.setIcon(image);
    } catch {
      // ignore unsupported platform
    }
  }

  private applyAppIconToNativeShell(icon: AppIconPreset, menuBarIcon: MenuBarIconPreset): void {
    this.trayAndMenu.setAppIcon?.(icon, menuBarIcon);
    if (process.platform === "darwin") {
      if (icon === DEFAULT_APP_ICON && !this.appIcon.getState().revision) {
        return;
      }
      const iconPath = resolveDockIconPath(resolveIconsDir(), icon);
      if (iconPath) {
        try {
          const image = nativeImage.createFromPath(iconPath);
          if (!image.isEmpty()) app.dock?.setIcon(image);
        } catch {
          // ignore unsupported platform
        }
      }
      return;
    }
    this.applyWindowIcon(icon);
  }

  private applyAppIcon(icon: AppIconPreset, menuBarIcon: MenuBarIconPreset): void {
    const { state, changed } = this.appIcon.commit(icon, menuBarIcon);
    if (changed) {
      this.appIcon.persistIfChanged(this.canonicalDataDir);
      this.applyAppIconToNativeShell(state.icon, state.menuBarIcon);
    }
  }

  private applyMacActivationPolicy(policy: "regular" | "accessory"): void {
    if (process.platform === "darwin") {
      try {
        app.setActivationPolicy(policy);
      } catch {
        // ignore unsupported platform
      }
    }
  }

  private syncMacDockAfterSecondaryClose(excludingLabel: string): void {
    if (process.platform !== "darwin") return;
    const mainWin = this.mainWindow.getWindow();
    const mainVisible = mainWin ? mainWin.isVisible() : false;
    if (
      !mainVisible &&
      !this.previewWindows.hasOtherWindows(excludingLabel) &&
      !this.sessionWindows.hasOtherWindows(excludingLabel)
    ) {
      this.applyMacActivationPolicy(this.macIdleActivationPolicy());
    }
  }

  private handleActivation(action: TraditionalActivationAction): boolean {
    if (this.launcher.isStopping() || this.cleaningUp) return false;
    if (action === "tray") return true;
    if (action === "onboarding") {
      if (pageRelaunchShowsChooser(this.page)) this.showOnboarding();
      else this.showMain(null);
      return true;
    }
    this.showMain(action === "show" ? null : action.route);
    return true;
  }

  private setMainVisible(visible: boolean): void {
    const win = this.mainWindow.getWindow();
    if (!win) return;
    if (visible) {
      this.hibernateCoordinator.onMainWindowVisible();
    } else {
      this.hibernateCoordinator.onMainWindowHidden(pageAcceptsWebEvents(this.page));
    }

    if (visible) {
      const wasVisible = win.isVisible();
      this.ensureMainSessionDownloadFallback(win);
      this.applyMacActivationPolicy("regular");
      win.show();
      this.mainWindow.applyPendingWindowMode();
      if (win.isMinimized()) win.restore();
      win.focus();
      this.trayAndMenu.syncBadgeAfterWindowShow?.(wasVisible);
      this.windowState.setShown(true);
      this.mainWindow.syncVisibilityExplicit(false);
      this.memoryDiagnostics?.syncActiveState();
    } else {
      this.windowState.capture(createGeometryAdapter(win));
      this.windowState.flush();
      this.windowState.setShown(false);
      win.hide();
      this.mainWindow.syncVisibilityExplicit(true);
      this.memoryDiagnostics?.syncActiveState();
      if (!this.previewWindows.hasOpenWindows() && !this.sessionWindows.hasOpenWindows()) {
        this.applyMacActivationPolicy(this.macIdleActivationPolicy());
      }
    }
  }

  private finalizeHibernateDestroy(nextPage: ShellPage): void {
    const currentUrl = this.mainWindow.getCurrentUrl();
    this.preHibernateRoute = extractSafePreHibernateRoute(currentUrl, this.homeLogin);
    this.page = nextPage;
    this.sidebar.closeAll();
    this.activeSidebarTab = false;
    void this.cookieImport.cancel();
    void this.notifications.endLiveActivities?.().catch((error) => {
      console.warn("CodexHost: could not end Live Activities during hibernation", error);
    });
    this.mainWindow.destroy();
    this.memoryDiagnostics?.recordHibernateDestroyed();
  }

  private wakeHiddenAfterUnrecoverableNotificationBridge(reason: string): void {
    if (this.launcher.isStopping() || this.page.kind !== "hibernated") {
      return;
    }
    console.warn(
      `CodexHost: exiting hibernation into hidden window after unrecoverable notification bridge failure (${sanitizeDiagnosticToken(reason)})`,
    );
    this.hibernateCoordinator.stopNotifications();
    this.hibernateCoordinator.cancelTimer();
    this.recovery.reset();
    const existingWin = this.mainWindow.getWindow();
    if (!existingWin) {
      this.page = { kind: "loading", status: "starting", message: null };
      this.mainWindow.create(
        embeddedUrl(LOADING_PATH, `status=starting&zoom=${this.zoom.getPercent()}`),
      );
    }
    this.beginWeb(Boolean(existingWin));
    this.mainWindow.syncVisibilityExplicit(true, false);
    if (!this.mainWindow.getWindow()?.isVisible()) {
      this.hibernateCoordinator.onMainWindowHidden(pageAcceptsWebEvents(this.page));
    }
    this.memoryDiagnostics?.syncActiveState();
  }

  private beginHostSwitch(origin: string, isHome: boolean, url: string): PendingHostSwitch {
    const attemptId = ++this.nextHostSwitchAttemptId;
    const next: PendingHostSwitch = { origin, isHome, attemptId };
    this.pendingSwitch = next;
    this.navigateMain(url, attemptId);
    return next;
  }

  private navigateMain(
    url: string,
    switchAttemptId: number | null = null,
    options?: { recoveryReason?: string },
  ): void {
    this.hostRouteFallback = null;
    this.mainWindow.navigate(url, switchAttemptId, options);
  }

  private endLocalLiveActivities(): void {
    void this.notifications.endLiveActivities?.().catch((error) => {
      console.warn("CodexHost: could not end Live Activities after leaving the local page", error);
    });
  }

  private navigateLoading(status: ShellStatus): void {
    // A fast reconnect can supersede the loading navigation before it commits.
    this.endLocalLiveActivities();
    this.navigateMain(embeddedUrl(LOADING_PATH, `status=${status}&zoom=${this.zoom.getPercent()}`));
  }

  private navigateOnboarding(): void {
    this.navigateMain(embeddedUrl(ONBOARDING_PATH, `zoom=${this.zoom.getPercent()}`));
  }

  private beginWeb(replacePage: boolean): void {
    if (this.launcher.isStopping()) return;
    this.page = { kind: "loading", status: "starting", message: null };
    this.activeOrigin = null;
    this.pendingSwitch = null;
    if (replacePage) {
      this.sidebar.closeAll();
      this.activeSidebarTab = false;
      void this.cookieImport.cancel();
      this.navigateLoading("starting");
    }
    this.watcher?.triggerEnsure();
  }

  private handleWebEvent(event: WebReadinessEvent): void {
    if (this.launcher.isStopping()) return;
    if (this.page.kind === "hibernated") {
      if (event.type === "connected") {
        const previousLogin = this.homeLogin;
        this.homeLogin = event.ready.loginUrl;
        this.hibernateCoordinator.handleHibernatedWebConnected(previousLogin, this.homeLogin);
      }
      return;
    }
    if (!pageAcceptsWebEvents(this.page)) return;
    const viewingRemote =
      this.page.kind === "web" &&
      isRemoteHostNavigationActive(this.activeOrigin, this.pendingSwitch);

    if (event.type === "connected") {
      this.homeLogin = event.ready.loginUrl;
      this.recovery.clearTripped();
      const homeOrigin = originString(event.ready.loginUrl);
      if (homeOrigin) this.mainWindow.emitEvent({ type: "home-origin", origin: homeOrigin });
      if (viewingRemote && !this.pendingRoute) return;
      this.page = { kind: "web" };
      this.activeOrigin = null;
      this.pendingSwitch = null;
      let target = event.ready.loginUrl;
      if (this.pendingRoute) {
        target = applyHostRoute(target, this.pendingRoute);
        this.pendingRoute = null;
        this.preHibernateRoute = null;
      } else if (this.preHibernateRoute) {
        const savedRoute = this.preHibernateRoute;
        this.preHibernateRoute = null;
        if (this.notifications.hasPendingClick?.() !== true) {
          target = applyPreHibernateRoute(target, savedRoute);
        }
      }
      this.navigateMain(target, null, { recoveryReason: "load-failed" });
      this.sessionWindows?.restoreOnce(this.canonicalDataDir, event.ready.loginUrl);
      return;
    }

    if (viewingRemote) return;
    this.pendingSwitch = null;
    if (event.type === "reconnecting") {
      this.page = { kind: "loading", status: "reconnecting", message: null };
      this.navigateLoading("reconnecting");
    } else {
      this.page = { kind: "loading", status: "error", message: event.message };
      this.navigateLoading("error");
    }
  }

  private showMain(route: string | null): void {
    if (this.launcher.isStopping()) return;
    if (route !== null || this.notifications.hasPendingClick?.() === true) {
      this.preHibernateRoute = null;
    }
    const win = this.mainWindow.getWindow();
    if (win && this.page.kind === "hibernated") {
      if (route) this.pendingRoute = route;
      this.wakeAfterDestroy = "show";
      return;
    }

    if (this.page.kind === "hibernated") {
      this.hibernateCoordinator.beginWakeHandoff();
    }

    const currentUrl = this.mainWindow.getCurrentUrl();
    const shouldBegin =
      this.page.kind === "dormant" ||
      this.page.kind === "hibernated" ||
      (this.page.kind === "onboarding" && route !== null);
    if (shouldBegin) this.recovery.reset();

    let target: string | null = null;
    let inPage: { route: string; revision: number } | null = null;
    if (route !== null) {
      this.hostRouteRevision += 1;
      this.hostRouteFallback = null;
      if (this.page.kind === "web") {
        this.activeOrigin = null;
        this.pendingSwitch = null;
        if (this.homeLogin) target = applyHostRoute(this.homeLogin, route);
        if (shouldDispatchInPageRoute(this.page, win !== null, currentUrl, this.homeLogin, route)) {
          inPage = { route, revision: this.hostRouteRevision };
          this.hostRouteFallback = target;
        }
      } else {
        this.pendingRoute = route;
      }
    } else if (currentUrl) {
      target = mainPageRecoveryUrl(this.page, this.homeLogin, this.activeOrigin, currentUrl);
    }

    const created = !win;
    if (created) {
      this.page = { kind: "loading", status: "starting", message: null };
      this.mainWindow.create(
        embeddedUrl(LOADING_PATH, `status=starting&zoom=${this.zoom.getPercent()}`),
      );
    }
    if (shouldBegin) this.beginWeb(!created);
    else if (inPage) this.mainWindow.emitEvent({ type: "host-route", ...inPage });
    else if (target) this.navigateMain(target);

    this.setMainVisible(true);
  }

  private showOnboarding(): void {
    if (this.launcher.isStopping()) return;
    const win = this.mainWindow.getWindow();
    if (win && this.page.kind === "hibernated") {
      this.wakeAfterDestroy = "onboarding";
      return;
    }
    this.page = { kind: "onboarding" };
    this.activeOrigin = null;
    this.pendingSwitch = null;
    this.pendingRoute = null;
    this.preHibernateRoute = null;
    this.hibernateCoordinator.stopNotifications();
    this.recovery.reset();
    this.sidebar.closeAll();
    this.activeSidebarTab = false;
    void this.cookieImport.cancel();
    if (!win)
      this.mainWindow.create(embeddedUrl(ONBOARDING_PATH, `zoom=${this.zoom.getPercent()}`));
    else this.navigateOnboarding();
    this.setMainVisible(true);
  }

  private handleMainNavigationCommitted(loadedUrl: string): void {
    this.memoryDraft = false;
    this.hibernateCoordinator.clearMediaActivities();
    if (this.hibernateCoordinator.isTimerArmed()) this.hibernateCoordinator.scheduleHibernate();
    this.trayAndMenu.setShortcutRecording(MAIN_LABEL, false);
    this.sidebar.closeAll();
    this.activeSidebarTab = false;
    void this.cookieImport.cancel();
    const next = applyMainNavigationCommit(
      {
        page: this.page,
        homeLogin: this.homeLogin,
        activeOrigin: this.activeOrigin,
        pendingSwitch: this.pendingSwitch,
      },
      loadedUrl,
    );
    this.activeOrigin = next.activeOrigin;
    this.pendingSwitch = next.pendingSwitch;
    if (
      this.page.kind === "onboarding" ||
      this.page.kind === "dormant" ||
      (this.page.kind === "web" &&
        isRemoteHostNavigationActive(this.activeOrigin, this.pendingSwitch))
    ) {
      this.hibernateCoordinator.onLeftLocalWebPage();
      this.endLocalLiveActivities();
    }
  }

  private handleHostSwitchAborted(attemptId: number, abortedUrl: string | null): void {
    if (this.launcher.isStopping()) return;
    const outcome = applyHostSwitchAbort(
      {
        page: this.page,
        homeLogin: this.homeLogin,
        activeOrigin: this.activeOrigin,
        pendingSwitch: this.pendingSwitch,
      },
      abortedUrl,
      attemptId,
    );
    if (!outcome.handled) return;
    this.pendingSwitch = outcome.pendingSwitch;
  }

  private handleHostSwitchFailed(
    failingUrl: string | null,
    reason: string,
    attemptId: number | null = null,
  ): void {
    if (this.launcher.isStopping()) return;
    const outcome = applyHostSwitchFailure(
      {
        page: this.page,
        homeLogin: this.homeLogin,
        activeOrigin: this.activeOrigin,
        pendingSwitch: this.pendingSwitch,
      },
      failingUrl,
      this.mainWindow.getCurrentUrl(),
      reason,
      attemptId,
    );
    if (!outcome.handled) return;
    this.pendingSwitch = outcome.pendingSwitch;
    this.mainWindow.emitEvent({
      type: "host-switch-failed",
      reason: outcome.sanitizedReason ?? "Navigation failed",
    });
    if (outcome.recoveryUrl) {
      this.navigateMain(outcome.recoveryUrl);
    }
  }

  private handleChildProcessGone(
    details:
      | { type?: string; reason?: string; exitCode?: number; serviceName?: string; name?: string }
      | null
      | undefined,
  ): void {
    const type = sanitizeDiagnosticToken(details?.type) || "Unknown";
    const reason = sanitizeDiagnosticToken(details?.reason) || "unknown";
    const exitCode =
      typeof details?.exitCode === "number" && Number.isFinite(details.exitCode)
        ? Math.trunc(details.exitCode)
        : -1;
    const rawService = details?.serviceName || details?.name || null;
    const serviceName = rawService ? sanitizeDiagnosticToken(rawService) || null : null;

    recordChildProcessGoneDiagnostic(this.canonicalDataDir, {
      type,
      reason,
      exitCode,
      serviceName,
    });

    if (reason !== "clean-exit") {
      console.error(
        `CodexHost: child-process-gone (type=${type}, reason=${reason}, exitCode=${exitCode}, serviceName=${serviceName ?? "none"})`,
      );
    }
  }

  private handleRenderProcessGone(details: RenderProcessGoneInfo): void {
    const currentUrl = this.mainWindow.getCurrentUrl();
    const win = this.mainWindow.getWindow();
    const recordMainCrash = (action: string) => {
      recordRenderProcessGoneDiagnostic(this.canonicalDataDir, {
        windowKind: "main",
        reason: details.reason,
        exitCode: details.exitCode,
        pid: details.pid,
        url: currentUrl,
        action,
      });
      if (details.reason !== "clean-exit") {
        console.error(
          `CodexHost: main window render-process-gone (reason=${sanitizeDiagnosticToken(details.reason)}, exitCode=${details.exitCode}, pid=${details.pid ?? "unknown"}, action=${sanitizeDiagnosticToken(action)}, url=${sanitizeDiagnosticUrl(currentUrl ?? "")})`,
        );
      }
    };

    if (
      this.launcher.isStopping() ||
      this.page.kind === "hibernated" ||
      this.page.kind === "dormant" ||
      !win ||
      win.isDestroyed()
    ) {
      recordMainCrash("ignored-inactive");
      return;
    }
    if (details.reason === "clean-exit") {
      recordMainCrash("ignored-clean-exit");
      return;
    }

    const action = this.recovery.decide(
      this.page,
      this.homeLogin,
      this.activeOrigin,
      currentUrl,
      Date.now(),
      {
        reason: details.reason,
        locale: app.getLocale() || "en",
      },
    );
    recordMainCrash(action.type);

    switch (action.type) {
      case "ignore":
        return;
      case "reload_current_web": {
        const target = currentUrl || this.homeLogin;
        if (target) {
          this.navigateMain(target, null, { recoveryReason: details.reason });
        } else {
          this.beginWeb(true);
        }
        return;
      }
      case "navigate_web_login":
        this.navigateMain(action.url, null, { recoveryReason: details.reason });
        return;
      case "restart_web":
        this.beginWeb(true);
        return;
      case "reload_loading":
        this.navigateLoading(action.status);
        return;
      case "reload_onboarding":
        this.navigateOnboarding();
        return;
      case "trip_circuit_breaker":
        this.page = { kind: "loading", status: "error", message: action.message };
        this.navigateLoading("error");
        return;
    }
  }

  private handleMainRecoveryNavigationFailed(failingUrl: string, recoveryReason: string): void {
    if (this.launcher.isStopping() || failingUrl.startsWith("codexhost-app://")) {
      return;
    }
    this.page = {
      kind: "loading",
      status: "error",
      message: formatCrashLoopErrorMessage(recoveryReason, app.getLocale() || "en"),
    };
    this.navigateLoading("error");
  }

  private hasActiveSamplingWindows(): boolean {
    const mainWin = this.mainWindow?.getWindow();
    const mainActive = Boolean(
      mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized(),
    );
    return (
      mainActive ||
      (this.sessionWindows?.hasOpenWindows() ?? false) ||
      (this.previewWindows?.hasOpenWindows() ?? false) ||
      (this.extensionWindows?.hasOpenWindows?.() ?? false)
    );
  }

  private requestMainRendererMemorySample(): void {
    if (process.platform !== "darwin") {
      return;
    }
    const win = this.mainWindow?.getWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
      return;
    }
    if (!this.isMainHomeWebContents(win.webContents)) {
      return;
    }
    try {
      win.webContents.send(IPC_MEMORY_DIAG_REQUEST);
    } catch {
      // Ignore closed webContents.
    }
  }

  private handleMainDestroyed(): void {
    this.trayAndMenu.setShortcutRecording(MAIN_LABEL, false);
    this.sidebar.closeAll();
    this.activeSidebarTab = false;
    void this.cookieImport.cancel();
    this.memoryDraft = false;
    this.hibernateCoordinator.clearMediaActivities();
    this.pendingSwitch = null;
    this.memoryDiagnostics?.syncActiveState();
    const wake = this.wakeAfterDestroy;
    this.wakeAfterDestroy = null;
    if (wake === "onboarding") setImmediate(() => this.showOnboarding());
    else if (wake === "show") setImmediate(() => this.showMain(null));
  }

  private async applyZoom(caller: IpcCallerInfo, nextPercent: number) {
    const factor = nextPercent / 100;
    if (!caller.window.isDestroyed()) caller.window.webContents.setZoomFactor(factor);
    const mainWin = this.mainWindow.getWindow();
    if (!caller.isMainWindow && mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.setZoomFactor(factor);
    }
    this.sessionWindows.applyZoomFactorToAll(factor, caller.webContentsId);
    this.sidebar.setZoomFactor(factor);
    const { state, changed } = this.zoom.commit(nextPercent);
    if (changed) this.zoom.persistIfChanged(this.canonicalDataDir);
    return state;
  }

  private cleanupSync(): void {
    if (this.cleaningUp) return;
    this.cleaningUp = true;
    this.sessionWindows?.saveStateOnceBeforeExit(this.canonicalDataDir, this.homeLogin);
    this.launcher.beginStop();
    this.memoryDiagnostics?.dispose();
    this.hibernateCoordinator.dispose();
    this.watcher?.stop();
    this.disposeIpc?.();
    this.disposeIpc = null;
    this.disposeDownloadFallback?.();
    this.disposeDownloadFallback = null;
    this.attachedDownloadSession = null;
    this.sidebar.closeAll();
    this.cookieImport.cleanupSync?.();
    void this.cookieImport.cancel();
    this.downloads.cancelAll();
    this.extensionWindows.closeAll();
    this.previewWindows?.closeAll();
    this.sessionWindows?.closeAll();
    this.windowState.flush();
    this.zoom.persistIfChanged(this.canonicalDataDir);
    this.menuBarIcon.persistIfChanged(this.canonicalDataDir);
    this.appIcon.persistIfChanged(this.canonicalDataDir);
    this.notifications.dispose();
    this.trayAndMenu.dispose();
    this.readyFile?.removeIfOwned();
    this.instanceServer?.shutdownSync();
    try {
      app.releaseSingleInstanceLock?.();
    } catch {
      // Ignore in mocked/headless environments.
    }
  }

  private resolveDownloadDocumentOrigin(webContents?: WebContents): string | null {
    if (!webContents) {
      return null;
    }
    const mainWin = this.mainWindow?.getWindow();
    if (mainWin && !mainWin.isDestroyed() && mainWin.webContents.id === webContents.id) {
      return this.page.kind === "web" ? originString(this.activeOrigin ?? this.homeLogin) : null;
    }
    const sessionOrigin = this.sessionWindows?.getOriginByWebContentsId(webContents.id);
    if (sessionOrigin) {
      return originString(sessionOrigin);
    }
    return null;
  }

  private isMainHomeWebContents(webContents?: WebContents): boolean {
    if (!webContents) {
      return false;
    }
    const mainWin = this.mainWindow?.getWindow();
    if (!mainWin || mainWin.isDestroyed() || mainWin.webContents.id !== webContents.id) {
      return false;
    }
    if (this.page.kind !== "web" || !this.homeLogin) {
      return false;
    }
    if (this.activeOrigin !== null && !isSameWebOrigin(this.activeOrigin, this.homeLogin)) {
      return false;
    }
    const currentUrl = typeof webContents.getURL === "function" ? webContents.getURL() : "";
    if (typeof currentUrl === "string" && currentUrl.length > 0) {
      return isSameWebOrigin(currentUrl, this.homeLogin);
    }
    return true;
  }

  private ensureMainSessionDownloadFallback(win: BrowserWindow): void {
    const attach = this.downloads.attachSessionFallback;
    if (!attach || win.isDestroyed()) return;
    const session = win.webContents.session;
    if (this.attachedDownloadSession === session) return;
    this.disposeDownloadFallback?.();
    this.attachedDownloadSession = session;
    this.disposeDownloadFallback = attach(
      session,
      (webContents) => this.resolveDownloadDocumentOrigin(webContents),
      (webContents) => this.isMainHomeWebContents(webContents),
    );
  }
}
