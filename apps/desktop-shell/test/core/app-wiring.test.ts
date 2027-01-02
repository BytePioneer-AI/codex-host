import type { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ENV_LAUNCHER_EXECUTABLE,
  SHELL_INSTANCE_FILE,
  SHELL_MENU_BAR_FILE,
  SHELL_READY_FILE,
  WEB_READY_FILE,
  type NotificationMode,
  type ShellCoreHostContext,
} from "../../src/shared/contracts.js";
import type { NativeCapabilitiesDeps } from "../../src/main/native/index.js";

interface FakeSession {
  cookies: {
    get: ReturnType<typeof vi.fn>;
  };
  setPermissionRequestHandler: ReturnType<typeof vi.fn>;
  setPermissionCheckHandler: ReturnType<typeof vi.fn>;
}

interface FakeWebContents extends EventEmitter {
  readonly id: number;
  readonly session: FakeSession;
  url: string;
  destroyed: boolean;
  getURL(): string;
  isDestroyed(): boolean;
  setUserAgent: ReturnType<typeof vi.fn>;
  setZoomFactor: ReturnType<typeof vi.fn>;
  setZoomMode: ReturnType<typeof vi.fn>;
  setWindowOpenHandler: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
}

interface FakeBrowserWindow extends EventEmitter {
  readonly webContents: FakeWebContents;
  readonly loadedUrls: string[];
  visible: boolean;
  destroyed: boolean;
  show: ReturnType<typeof vi.fn<() => void>>;
  hide: ReturnType<typeof vi.fn<() => void>>;
  focus: ReturnType<typeof vi.fn<() => void>>;
  restore: ReturnType<typeof vi.fn<() => void>>;
  minimize: ReturnType<typeof vi.fn<() => void>>;
  maximize: ReturnType<typeof vi.fn<() => void>>;
  unmaximize: ReturnType<typeof vi.fn<() => void>>;
  setFullScreen: ReturnType<typeof vi.fn<(flag: boolean) => void>>;
  setPosition: ReturnType<typeof vi.fn<(x: number, y: number) => void>>;
  setSize: ReturnType<typeof vi.fn<(w: number, h: number) => void>>;
  loadURL: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getBounds(): { x: number; y: number; width: number; height: number };
  getNativeWindowHandle(): Buffer;
  destroy(): void;
}

const mockEnv = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: NodeEventEmitter } = require("node:events") as typeof import("node:events");

  let nextWcId = 1;
  const windows: FakeBrowserWindow[] = [];
  const ipcHandlers = new Map<string, (event: unknown, args: unknown) => unknown>();
  const ipcListeners = new Map<string, (event: unknown) => void>();
  const appEmitter = new NodeEventEmitter();

  const exitSpy = vi.fn();
  const quitSpy = vi.fn();
  const setActivationPolicySpy = vi.fn();
  const traySetVisibleSpy = vi.fn();
  const openExternalSpy = vi.fn(async () => {});
  const showMessageBoxSpy = vi.fn(async () => ({ response: 0 }));

  let readyResolve: (() => void) | null = null;
  let deferReady = false;

  const createSession = (): FakeSession => ({
    cookies: {
      get: vi.fn(async () => [{ name: "sid", value: "cookie-123" }]),
    },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  });
  let defaultSession = createSession();

  class MockBrowserWindow extends NodeEventEmitter implements FakeBrowserWindow {
    static fromWebContents(wc: FakeWebContents): FakeBrowserWindow | null {
      return windows.find((win) => win.webContents === wc) ?? null;
    }

    readonly webContents: FakeWebContents;
    readonly loadedUrls: string[] = [];
    visible = false;
    destroyed = false;
    show = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    focus = vi.fn();
    restore = vi.fn();
    minimize = vi.fn();
    maximize = vi.fn();
    unmaximize = vi.fn();
    setFullScreen = vi.fn();
    setPosition = vi.fn();
    setSize = vi.fn();
    loadURL = vi.fn(async (url: string) => {
      this.loadedUrls.push(url);
      this.webContents.url = url;
    });

    constructor(options: { show?: boolean } = {}) {
      super();
      this.visible = Boolean(options.show);
      const wc = new NodeEventEmitter() as FakeWebContents;
      Object.assign(wc, {
        id: nextWcId++,
        session: defaultSession,
        url: "",
        destroyed: false,
        getURL: () => wc.url,
        isDestroyed: () => wc.destroyed,
        setUserAgent: vi.fn(),
        setZoomFactor: vi.fn(),
        setZoomMode: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        send: vi.fn(),
        reload: vi.fn(),
      });
      this.webContents = wc;
      windows.push(this);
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

    isMaximized(): boolean {
      return false;
    }

    isFullScreen(): boolean {
      return false;
    }

    getBounds() {
      return { x: 0, y: 0, width: 1140, height: 800 };
    }

    getNativeWindowHandle(): Buffer {
      return Buffer.alloc(8);
    }

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.webContents.destroyed = true;
      this.emit("closed");
    }
  }

  const app = Object.assign(appEmitter, {
    setPath: vi.fn(),
    setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: vi.fn(() =>
      deferReady
        ? new Promise<void>((resolve) => {
            readyResolve = resolve;
          })
        : Promise.resolve(),
    ),
    getLocale: vi.fn(() => "zh-CN"),
    setActivationPolicy: setActivationPolicySpy,
    exit: exitSpy,
    quit: quitSpy,
  });

  const ipcMain = {
    handle: vi.fn((channel: string, handler: (event: unknown, args: unknown) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn((channel: string, listener: (event: unknown) => void) => {
      ipcListeners.set(channel, listener);
    }),
    removeListener: vi.fn((channel: string) => {
      ipcListeners.delete(channel);
    }),
  };

  let capturedNativeHost: ShellCoreHostContext | null = null;
  let capturedNativeDeps: NativeCapabilitiesDeps | null = null;
  let attachSessionFallbackArgs: {
    resolveDocumentOrigin: (wc?: unknown) => string | null;
    isMainHomeWeb?: (wc?: unknown) => boolean;
  } | null = null;
  let sidebarHasActiveTab = false;
  let downloadsHasActive = false;
  let initialNotificationState: { enabled: boolean; mode: NotificationMode } = {
    enabled: false,
    mode: "banner",
  };
  const sidebarEnsureSpy = vi.fn(async () => {
    sidebarHasActiveTab = true;
  });
  const sidebarCloseSpy = vi.fn(async () => {});
  const sidebarCloseAllSpy = vi.fn(() => {
    sidebarHasActiveTab = false;
  });
  const cookieImportListSourcesSpy = vi.fn(async () => ({
    platform: "darwin" as const,
    sources: [],
  }));
  const cookieImportListSitesSpy = vi.fn(async () => ({
    browserId: "chrome" as const,
    profileId: "Default",
    sites: [],
    skippedGoogleCount: 0,
  }));
  const cookieImportRunSpy = vi.fn(async () => ({
    status: "imported" as const,
    importedSites: ["github.com"],
    importedCookieCount: 2,
    skippedCookieCount: 0,
    failedSites: [],
  }));
  const cookieImportCancelSpy = vi.fn(async () => {});
  const cookieImportListImportedSpy = vi.fn(async () => []);
  const cookieImportRemoveImportedSiteSpy = vi.fn(async () => []);
  const cookieImportFindOfferSpy = vi.fn(async (_url: string) => null);
  const downloadStartSpy = vi.fn(async () => {});
  const notificationSetBadgeCountSpy = vi.fn(async (_count: number, _sessions?: unknown) => true);
  const allowSetForegroundAny = vi.fn(() => false);
  const endLiveActivitiesSpy = vi.fn(async () => {});
  const notificationGetStateSpy = vi.fn(async () => ({
    enabled: initialNotificationState.enabled,
    permission: "granted" as const,
    mode: initialNotificationState.mode,
    badgeSupported: true,
    soundSupported: true,
    sound: "default" as const,
    soundVolume: 70,
    customSoundPath: null,
  }));

  const createNativeCapabilitiesMock = vi.fn(
    (host: ShellCoreHostContext, deps: NativeCapabilitiesDeps) => {
      capturedNativeHost = host;
      capturedNativeDeps = deps;
      return {
        sidebar: {
          ensure: sidebarEnsureSpy,
          navigate: vi.fn(async () => {}),
          setBounds: vi.fn(async () => {}),
          navAction: vi.fn(async () => {}),
          close: sidebarCloseSpy,
          closeAll: sidebarCloseAllSpy,
          setZoomFactor: vi.fn(),
          hasActiveTab: () => sidebarHasActiveTab,
        },
        cookieImport: {
          listSources: cookieImportListSourcesSpy,
          listSites: cookieImportListSitesSpy,
          importSites: cookieImportRunSpy,
          cancel: cookieImportCancelSpy,
          listImported: cookieImportListImportedSpy,
          removeImportedSite: cookieImportRemoveImportedSiteSpy,
          findOffer: cookieImportFindOfferSpy,
        },
        downloads: {
          start: downloadStartSpy,
          cancel: vi.fn(() => false),
          reveal: vi.fn(async () => {}),
          cancelAll: vi.fn(),
          hasActiveDownloads: () => downloadsHasActive,
          attachSessionFallback: vi.fn(
            (
              _session: unknown,
              resolveDocumentOrigin: (wc?: unknown) => string | null,
              isMainHomeWeb?: (wc?: unknown) => boolean,
            ) => {
              attachSessionFallbackArgs = { resolveDocumentOrigin, isMainHomeWeb };
              return () => {};
            },
          ),
        },
        notifications: {
          getState: notificationGetStateSpy,
          endLiveActivities: endLiveActivitiesSpy,
          requestPermission: vi.fn(async () => "granted" as const),
          setEnabled: vi.fn(async (enabled: boolean) => {
            initialNotificationState = { ...initialNotificationState, enabled };
            return enabled;
          }),
          setMode: vi.fn(async (mode: NotificationMode) => {
            initialNotificationState = { ...initialNotificationState, mode };
            return mode;
          }),
          setSound: vi.fn(async () => ({
            sound: "default" as const,
            soundVolume: 70,
            customSoundPath: null,
          })),
          previewSound: vi.fn(async () => false),
          pickSoundFile: vi.fn(async () => null),
          setBadgeCount: notificationSetBadgeCountSpy,
          send: vi.fn(async () => true),
          openSettings: vi.fn(async () => {}),
          takePendingClick: vi.fn(() => null),
          dispose: vi.fn(),
        },
        trayMenu: {
          ensureTray: vi.fn(),
          setTrayVisible: traySetVisibleSpy,
          updateTrayMenu: vi.fn(),
          setBadgeCount: vi.fn(),
          setShortcutRecording: vi.fn(),
          showPageMenu: vi.fn(),
          syncBadgeAfterWindowShow: vi.fn(),
          dispose: vi.fn(),
        },
        occlusion: {
          isOccluded: vi.fn(() => false),
          observe: vi.fn(() => () => {}),
        },
        macosBridge: {},
        allowSetForegroundAny,
        listSystemFonts: vi.fn(async () => []),
        dispose: vi.fn(),
      };
    },
  );

  return {
    app,
    ipcMain,
    MockBrowserWindow,
    windows,
    ipcHandlers,
    exitSpy,
    quitSpy,
    setActivationPolicySpy,
    traySetVisibleSpy,
    openExternalSpy,
    showMessageBoxSpy,
    createNativeCapabilitiesMock,
    sidebarEnsureSpy,
    sidebarCloseSpy,
    sidebarCloseAllSpy,
    cookieImportListSourcesSpy,
    cookieImportListSitesSpy,
    cookieImportRunSpy,
    cookieImportCancelSpy,
    cookieImportListImportedSpy,
    cookieImportRemoveImportedSiteSpy,
    cookieImportFindOfferSpy,
    downloadStartSpy,
    allowSetForegroundAny,
    endLiveActivitiesSpy,
    notificationGetStateSpy,
    notificationSetBadgeCountSpy,
    getCapturedNativeHost: () => capturedNativeHost,
    getCapturedNativeDeps: () => capturedNativeDeps,
    getAttachSessionFallbackArgs: () => attachSessionFallbackArgs,
    getDefaultSession: () => defaultSession,
    setSidebarHasActiveTab: (value: boolean) => {
      sidebarHasActiveTab = value;
    },
    setDownloadsHasActive: (value: boolean) => {
      downloadsHasActive = value;
    },
    setInitialNotificationState: (enabled: boolean, mode: NotificationMode) => {
      initialNotificationState = { enabled, mode };
    },
    setDeferReady: (value: boolean) => {
      deferReady = value;
    },
    resolveReady: () => {
      readyResolve?.();
      readyResolve = null;
    },
    reset() {
      nextWcId = 1;
      windows.length = 0;
      ipcHandlers.clear();
      ipcListeners.clear();
      appEmitter.removeAllListeners();
      defaultSession = createSession();
      exitSpy.mockClear();
      quitSpy.mockClear();
      setActivationPolicySpy.mockClear();
      traySetVisibleSpy.mockClear();
      openExternalSpy.mockClear();
      showMessageBoxSpy.mockClear();
      createNativeCapabilitiesMock.mockClear();
      sidebarEnsureSpy.mockClear();
      sidebarCloseSpy.mockClear();
      sidebarCloseAllSpy.mockClear();
      cookieImportListSourcesSpy.mockClear();
      cookieImportListSitesSpy.mockClear();
      cookieImportRunSpy.mockClear();
      cookieImportCancelSpy.mockClear();
      cookieImportListImportedSpy.mockClear();
      cookieImportRemoveImportedSiteSpy.mockClear();
      cookieImportFindOfferSpy.mockClear();
      downloadStartSpy.mockClear();
      allowSetForegroundAny.mockReset();
      endLiveActivitiesSpy.mockClear();
      notificationGetStateSpy.mockClear();
      capturedNativeHost = null;
      capturedNativeDeps = null;
      attachSessionFallbackArgs = null;
      sidebarHasActiveTab = false;
      downloadsHasActive = false;
      initialNotificationState = { enabled: false, mode: "banner" };
      deferReady = false;
      readyResolve = null;
    },
  };
});

vi.mock("electron", () => ({
  app: mockEnv.app,
  BrowserWindow: mockEnv.MockBrowserWindow,
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  clipboard: { writeText: vi.fn() },
  dialog: {
    showMessageBox: mockEnv.showMessageBoxSpy,
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  ipcMain: mockEnv.ipcMain,
  nativeTheme: { themeSource: "system", shouldUseDarkColors: false },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      scaleFactor: 1,
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }),
    getAllDisplays: () => [
      { id: 1, scaleFactor: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    ],
  },
  shell: {
    openExternal: mockEnv.openExternalSpy,
  },
}));

vi.mock("../../src/main/native/index.js", () => ({
  createNativeCapabilities: mockEnv.createNativeCapabilitiesMock,
}));

vi.mock("../../src/main/extension-window.js", () => ({
  createExtensionWindowManager: () => ({
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    closeAll: vi.fn(),
  }),
}));

vi.mock("../../src/main/core/process-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/main/core/process-identity.js")>();
  return {
    ...actual,
    createProcessIdentityProvider: () => ({
      async getIdentity(pid: number) {
        return {
          pid,
          parentPid: 0,
          startedAtMicros: "1234567890123456",
          executable: process.execPath,
        };
      },
      async isSameInstance(pid: number, startedAtMicros: string) {
        return pid === process.pid && startedAtMicros === "1234567890123456";
      },
    }),
  };
});

import { IPC_CMD_PREFIX } from "../../src/main/core/ipc-router.js";
import { LAUNCHER_STOP_TIMEOUT_MS, LauncherBridge } from "../../src/main/core/launcher-bridge.js";
import { forwardActivationToExistingInstance } from "../../src/main/core/instance.js";
import { startupLogPath } from "../../src/main/core/startup-log.js";
import { PreviewWindowManager } from "../../src/main/core/preview-window.js";
import { STEADY_POLL_INTERVAL_MS } from "../../src/main/core/readiness.js";
import { startDesktopShell } from "../../src/main/index.js";

const tempDirs: string[] = [];
const openServers: net.Server[] = [];
const startedApps: Array<{ cleanupSync?: () => void }> = [];
const savedArgv = [...process.argv];
const savedLauncherEnv = process.env[ENV_LAUNCHER_EXECUTABLE];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-wiring-"));
  tempDirs.push(dir);
  return dir;
}

async function startDummyLoopbackServer(): Promise<number> {
  const server = net.createServer();
  openServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as net.AddressInfo).port;
}

function writeLiveWebReadyFile(dataDir: string, port: number, token = "tok-secret-99"): string {
  const loginUrl = `http://127.0.0.1:${port}/?token=${token}`;
  fs.writeFileSync(
    path.join(dataDir, WEB_READY_FILE),
    JSON.stringify({
      pid: process.pid,
      started_at_micros: 1234567890123456,
      web_pid: process.pid,
      version: "0.57.0",
      loginUrl,
    }),
  );
  return loginUrl;
}

function invokeIpc(command: string, sender: FakeWebContents, frameUrl: string, args: unknown = {}) {
  const handler = mockEnv.ipcHandlers.get(`${IPC_CMD_PREFIX}${command}`);
  if (!handler) {
    throw new Error(`IPC handler not registered: ${command}`);
  }
  return handler({ sender, senderFrame: { url: frameUrl } }, args);
}

beforeEach(() => {
  mockEnv.reset();
  vi.spyOn(LauncherBridge.prototype, "run").mockResolvedValue();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const appInstance of startedApps.splice(0)) {
    try {
      (appInstance as unknown as { cleanupSync(): void }).cleanupSync();
    } catch {
      // ignore cleanup errors
    }
  }
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  process.argv = [...savedArgv];
  if (savedLauncherEnv === undefined) {
    delete process.env[ENV_LAUNCHER_EXECUTABLE];
  } else {
    process.env[ENV_LAUNCHER_EXECUTABLE] = savedLauncherEnv;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("startDesktopShell / ShellApplication real wiring", () => {
  it("ends Live Activities on disconnect even when loading commits after reconnect", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];
    const port = await startDummyLoopbackServer();
    const login = writeLiveWebReadyFile(dataDir, port);
    vi.useFakeTimers();
    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const win = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(win.loadedUrls.at(-1)).toBe(login));
    win.webContents.emit("did-navigate", {}, login, 200, "OK");
    expect(mockEnv.endLiveActivitiesSpy).not.toHaveBeenCalled();

    const nextLogin = writeLiveWebReadyFile(dataDir, port, "new-session");
    await vi.advanceTimersByTimeAsync(STEADY_POLL_INTERVAL_MS);
    await vi.waitFor(() => expect(win.loadedUrls.at(-1)).toContain("status=reconnecting"));
    const loading = win.loadedUrls.at(-1)!;
    expect(mockEnv.endLiveActivitiesSpy).toHaveBeenCalledOnce();
    win.webContents.emit("did-navigate", {}, login, 200, "OK");

    await vi.waitFor(() => expect(win.loadedUrls.at(-1)).toBe(nextLogin));
    win.webContents.emit("did-navigate", {}, nextLogin, 200, "OK");
    win.webContents.emit("did-navigate", {}, loading, 200, "OK");
    expect(mockEnv.endLiveActivitiesSpy).toHaveBeenCalledOnce();
  });

  it("wires index.ts menuActions (returnHome, openWebBrowser with token, openOfficialDesktop via openCodex) and onNotificationSettingsChanged", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startDummyLoopbackServer();
    const loginUrl = writeLiveWebReadyFile(dataDir, port, "abc-live-token");
    const openCodexSpy = vi.spyOn(LauncherBridge.prototype, "openCodex").mockResolvedValue();

    mockEnv.setInitialNotificationState(true, "badge");

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    // Startup reads notification state to initialize flags and sync macOS Dock policy
    expect(mockEnv.notificationGetStateSpy).toHaveBeenCalledTimes(1);
    if (process.platform === "darwin") {
      expect(mockEnv.setActivationPolicySpy).toHaveBeenCalledWith("regular");
    }

    const deps = mockEnv.getCapturedNativeDeps();
    expect(deps).not.toBeNull();
    expect(deps!.menuActions?.returnHome).toBeTypeOf("function");
    expect(deps!.menuActions?.openWebBrowser).toBeTypeOf("function");
    expect(deps!.menuActions?.openOfficialDesktop).toBeTypeOf("function");
    expect(deps!.onNotificationSettingsChanged).toBeTypeOf("function");

    // Wait for WebReadinessWatcher to transition page to live `web`
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    mainWin.webContents.emit("did-navigate", {}, loginUrl, 200, "OK");
    mainWin.webContents.emit("did-navigate-in-page", {}, loginUrl + "#home", true);
    expect(mockEnv.endLiveActivitiesSpy).not.toHaveBeenCalled();

    // Simulate switching to a remote peer
    const remoteUrl = "https://remote-peer.example.com/?session=r1";
    invokeIpc("host_switch_navigate", mainWin.webContents, `http://127.0.0.1:${port}/`, {
      url: remoteUrl,
    });
    mainWin.webContents.url = remoteUrl;
    mainWin.webContents.emit("did-navigate", {}, remoteUrl, 200, "OK");

    expect(mockEnv.endLiveActivitiesSpy).toHaveBeenCalledOnce();

    // 1. menuActions.returnHome closes sidebar, clears remote origin, and navigates back to homeLogin
    mockEnv.sidebarCloseAllSpy.mockClear();
    deps!.menuActions!.returnHome!();
    expect(mockEnv.sidebarCloseAllSpy).toHaveBeenCalled();
    expect(mainWin.loadedUrls.at(-1)).toBe(loginUrl);

    // 2. menuActions.openWebBrowser preserves `?token=` when opening external browser
    await deps!.menuActions!.openWebBrowser!();
    expect(mockEnv.openExternalSpy).toHaveBeenCalledWith(loginUrl);

    // 3. menuActions.openOfficialDesktop uses LauncherBridge.openCodex() (not execFile(["launch"]))
    await deps!.menuActions!.openOfficialDesktop!();
    expect(openCodexSpy).toHaveBeenCalledTimes(1);

    // 4. onNotificationSettingsChanged updates Dock policy when all windows are hidden
    mainWin.hide();
    mockEnv.setActivationPolicySpy.mockClear();
    deps!.onNotificationSettingsChanged!({ enabled: true, mode: "banner" });
    if (process.platform === "darwin") {
      expect(mockEnv.setActivationPolicySpy).toHaveBeenCalledWith("accessory");
    }
    deps!.onNotificationSettingsChanged!({ enabled: true, mode: "both" });
    if (process.platform === "darwin") {
      expect(mockEnv.setActivationPolicySpy).toHaveBeenCalledWith("regular");
    }
  });

  it("passes only valid badge sessions from the page to the notification controller", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];
    const loginUrl = writeLiveWebReadyFile(dataDir, await startDummyLoopbackServer());
    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));

    const setBadge = (sessions: unknown) =>
      invokeIpc("notification_set_badge_count", mainWin.webContents, loginUrl, {
        count: 25,
        sessions,
      });
    await setBadge([
      { sessionId: " s-1 ", title: "  Two\n lines ", waiting: true },
      { sessionId: "s-2", title: "Done", waiting: "yes" },
      { roomId: " team ", sessionId: "speaker", title: "Team", waiting: true },
      { roomId: "room", title: "Room" },
      { roomId: "bad\nid", title: "Invalid" },
      { roomId: "empty", title: " " },
      { sessionId: "", title: "No id" },
      { sessionId: "s-3", title: " " },
      null,
    ]);
    expect(mockEnv.notificationSetBadgeCountSpy).toHaveBeenLastCalledWith(25, [
      { sessionId: "s-1", title: "Two lines", waiting: true },
      { sessionId: "s-2", title: "Done", waiting: false },
      { roomId: "team", title: "Team", waiting: false },
      { roomId: "room", title: "Room", waiting: false },
    ]);

    await setBadge(Array.from({ length: 25 }, (_, i) => ({ sessionId: `s-${i}`, title: "T" })));
    expect(mockEnv.notificationSetBadgeCountSpy.mock.lastCall?.[1]).toHaveLength(20);
    // A page from an older version sends only the number.
    await setBadge(undefined);
    expect(mockEnv.notificationSetBadgeCountSpy).toHaveBeenLastCalledWith(25, []);
  });

  it("returns the native foreground grant result through the default shell wiring for each home IPC request", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];
    const loginUrl = writeLiveWebReadyFile(dataDir, await startDummyLoopbackServer());

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));

    mockEnv.allowSetForegroundAny.mockReturnValueOnce(true);
    expect(await invokeIpc("window_allow_foreground", mainWin.webContents, loginUrl)).toBe(true);
    expect(await invokeIpc("window_allow_foreground", mainWin.webContents, loginUrl)).toBe(false);
  });

  it("toggles the macOS menu bar icon over IPC, persists it, and keeps the Dock policy regular while hidden", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startDummyLoopbackServer();
    const loginUrl = writeLiveWebReadyFile(dataDir, port, "menu-bar-token");

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    expect(mockEnv.traySetVisibleSpy).toHaveBeenCalledWith(true);

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    expect(await invokeIpc("menu_bar_icon_get", mainWin.webContents, loginUrl)).toEqual({
      visible: true,
      revision: 0,
    });

    mainWin.hide();
    mockEnv.setActivationPolicySpy.mockClear();
    expect(
      await invokeIpc("menu_bar_icon_set", mainWin.webContents, loginUrl, { visible: false }),
    ).toEqual({ visible: false, revision: 1 });
    expect(mockEnv.traySetVisibleSpy).toHaveBeenLastCalledWith(false);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, SHELL_MENU_BAR_FILE), "utf8"))).toEqual({
      visible: false,
    });
    if (process.platform === "darwin") {
      expect(mockEnv.setActivationPolicySpy).toHaveBeenCalledWith("regular");
    }

    // Notification changes must not drop the Dock icon while the menu bar icon is hidden.
    mockEnv.setActivationPolicySpy.mockClear();
    mockEnv.getCapturedNativeHost()!.onNotificationSettingsChanged!({
      enabled: true,
      mode: "banner",
    });
    if (process.platform === "darwin") {
      expect(mockEnv.setActivationPolicySpy).toHaveBeenCalledWith("regular");
    }

    (application as unknown as { cleanupSync(): void }).cleanupSync();
    mockEnv.reset();

    process.argv = [process.execPath, "--data-dir", dataDir, "--tray"];
    const restarted = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(restarted as unknown as { cleanupSync(): void });
    expect(mockEnv.traySetVisibleSpy).toHaveBeenCalledWith(false);
    if (process.platform === "darwin") {
      expect(mockEnv.setActivationPolicySpy).toHaveBeenCalledWith("regular");
    }
  });

  it("quitApp unpublishes readyFile and shuts down InstanceServer BEFORE running `codexhost stop`, is idempotent, and exits without blocking on modal dialog on stop errors", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir, "--tray"];

    const readyFilePath = path.join(dataDir, SHELL_READY_FILE);
    const instanceFilePath = path.join(dataDir, SHELL_INSTANCE_FILE);
    let readyFileExistedDuringStop: boolean | null = null;
    let instanceFileExistedDuringStop: boolean | null = null;
    let activationForwardedDuringStop: boolean | null = null;
    const fakeIdentity = {
      async getIdentity(pid: number) {
        return {
          pid,
          parentPid: 0,
          startedAtMicros: "1234567890123456",
          executable: process.execPath,
        };
      },
      async isSameInstance(pid: number, startedAtMicros: string) {
        return pid === process.pid && startedAtMicros === "1234567890123456";
      },
    };
    const runSpy = vi.spyOn(LauncherBridge.prototype, "run").mockImplementation(async (args) => {
      if (args.length === 1 && args[0] === "stop") {
        readyFileExistedDuringStop = fs.existsSync(readyFilePath);
        instanceFileExistedDuringStop = fs.existsSync(instanceFilePath);
        activationForwardedDuringStop = await forwardActivationToExistingInstance(
          dataDir,
          "show",
          fakeIdentity,
        );
      }
    });

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    expect(fs.existsSync(readyFilePath)).toBe(true);
    expect(fs.existsSync(instanceFilePath)).toBe(true);

    const host = mockEnv.getCapturedNativeHost()!;
    host.quitApp();
    // Second call must be a no-op (idempotent via beginStop)
    host.quitApp();

    await vi.waitFor(() => {
      expect(mockEnv.exitSpy).toHaveBeenCalledWith(0);
    });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledWith(["stop"]);
    expect(readyFileExistedDuringStop).toBe(false);
    expect(instanceFileExistedDuringStop).toBe(false);
    expect(activationForwardedDuringStop).toBe(false);
    expect(
      (application as unknown as { handleActivation(action: "show"): boolean }).handleActivation(
        "show",
      ),
    ).toBe(false);
    expect(mockEnv.quitSpy).not.toHaveBeenCalled();

    // Error case: `codexhost stop` failure must NOT hang on a parentless showMessageBox while hidden;
    // it must record diagnostics, run cleanupSync(), and exit with code 1 immediately.
    mockEnv.reset();
    mockEnv.showMessageBoxSpy.mockImplementation(() => new Promise(() => {}));
    vi.spyOn(LauncherBridge.prototype, "getProcessIdentity").mockResolvedValue({
      pid: process.pid,
      parentPid: process.ppid,
      startedAtMicros: "1234567890123456",
      executable: process.execPath,
    });
    vi.spyOn(LauncherBridge.prototype, "run").mockRejectedValue(new Error("stop exploded"));

    const failingApp = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(failingApp as unknown as { cleanupSync(): void });
    mockEnv.getCapturedNativeHost()!.quitApp();

    await vi.waitFor(() => {
      expect(mockEnv.exitSpy).toHaveBeenCalledWith(1);
    });
    expect(mockEnv.showMessageBoxSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(readyFilePath)).toBe(false);
    expect(fs.existsSync(instanceFilePath)).toBe(false);
    const diagLog = fs.readFileSync(startupLogPath(dataDir), "utf8");
    expect(diagLog).toContain('"kind":"quit-stop-failed"');
    expect(diagLog).toContain("stop exploded");
    expect(LAUNCHER_STOP_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000);
  });

  it("resolves will-download origin & isMainHomeWeb across home/remote main, session, preview, and onboarding, and preserves ?token= in download_start", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startDummyLoopbackServer();
    const loginUrl = writeLiveWebReadyFile(dataDir, port, "dl-token-777");
    const homeOrigin = `http://127.0.0.1:${port}`;

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    const fallback = mockEnv.getAttachSessionFallbackArgs();
    expect(fallback).not.toBeNull();

    // 1. Main window on local home_web
    expect(fallback!.resolveDocumentOrigin(mainWin.webContents)).toBe(homeOrigin);
    expect(fallback!.isMainHomeWeb?.(mainWin.webContents)).toBe(true);

    // 2. download_start preserves full homeLogin (with ?token=) while querying cookies by bare origin
    await invokeIpc("download_start", mainWin.webContents, `${homeOrigin}/`, {
      id: "dl-1",
      sessionId: "sess-1",
      path: "README.md",
      suggestedName: "README.md",
    });
    expect(mockEnv.getDefaultSession().cookies.get).toHaveBeenCalledWith({ url: homeOrigin });
    expect(mockEnv.downloadStartSpy).toHaveBeenCalledWith(
      {
        id: "dl-1",
        sessionId: "sess-1",
        path: "README.md",
        suggestedName: "README.md",
      },
      loginUrl,
      "sid=cookie-123",
    );

    // 3. Open local session window
    await invokeIpc("window_open_session", mainWin.webContents, `${homeOrigin}/`, {
      route: "/?session=local-s2",
      title: "Local S2",
    });
    const localSessionWin = mockEnv.windows[1]!;
    expect(fallback!.resolveDocumentOrigin(localSessionWin.webContents)).toBe(homeOrigin);
    expect(fallback!.isMainHomeWeb?.(localSessionWin.webContents)).toBe(false);

    // 4. Switch main window to remote Peer and open remote session window
    const remoteUrl = "https://remote-peer.example.com/?session=r1";
    invokeIpc("host_switch_navigate", mainWin.webContents, `${homeOrigin}/`, {
      url: remoteUrl,
    });
    mainWin.webContents.url = remoteUrl;
    mainWin.webContents.emit("did-navigate", {}, remoteUrl, 200, "OK");

    expect(fallback!.resolveDocumentOrigin(mainWin.webContents)).toBe(
      "https://remote-peer.example.com",
    );
    expect(fallback!.isMainHomeWeb?.(mainWin.webContents)).toBe(false);

    await invokeIpc("window_open_session", mainWin.webContents, remoteUrl, {
      route: "/?session=remote-s2",
      title: "Remote S2",
    });
    const remoteSessionWin = mockEnv.windows[2]!;
    expect(fallback!.resolveDocumentOrigin(remoteSessionWin.webContents)).toBe(
      "https://remote-peer.example.com",
    );
    expect(fallback!.isMainHomeWeb?.(remoteSessionWin.webContents)).toBe(false);

    // 5. Preview / unknown window returns null & false
    const previewMgr = new PreviewWindowManager({
      userAgent: "CodexHostShell/0.57.0",
      getLocale: () => "en-US",
    });
    previewMgr.open(`${homeOrigin}/api/file?path=/tmp/pic.png`, loginUrl);
    const previewWin = mockEnv.windows.at(-1)!;
    expect(fallback!.resolveDocumentOrigin(previewWin.webContents)).toBeNull();
    expect(fallback!.isMainHomeWeb?.(previewWin.webContents)).toBe(false);

    // 6. Onboarding page returns null & false (blocks data: download from embedded page)
    mockEnv.getCapturedNativeHost()!.activateMainWindow("onboarding");
    expect(fallback!.resolveDocumentOrigin(mainWin.webContents)).toBeNull();
    expect(fallback!.isMainHomeWeb?.(mainWin.webContents)).toBe(false);
  });

  it("blocks home download events after switching to remote, keeps remote origin if menu returnHome fails, and leaves remote for a local session route", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startDummyLoopbackServer();
    const loginUrl = writeLiveWebReadyFile(dataDir, port, "codex-p1-token");
    const homeOrigin = `http://127.0.0.1:${port}`;
    const remoteUrl = "https://remote-peer.example.com/chat";

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    // Switch to remote peer and commit navigation
    await invokeIpc("host_switch_navigate", mainWin.webContents, `${homeOrigin}/`, {
      url: remoteUrl,
    });
    mainWin.webContents.url = remoteUrl;
    mainWin.webContents.emit("did-navigate", {}, remoteUrl, 200, "OK");

    // A home download finishing AFTER switching to remote must NOT leak its event to remote renderer
    const host = mockEnv.getCapturedNativeHost()!;
    mainWin.webContents.send.mockClear();
    host.emitToMainRenderer("codexhost:download-event", {
      id: "home-dl-late",
      phase: "completed",
      fileName: "secret.txt",
      filePath: "/Users/example/Downloads/secret.txt",
    });
    expect(mainWin.webContents.send).not.toHaveBeenCalled();

    // Menu returnHome() from remote must use beginHostSwitch and keep remote origin if load fails
    const menuActions = mockEnv.getCapturedNativeDeps()!.menuActions!;
    const loadedBefore = mainWin.loadedUrls.length;
    menuActions.returnHome!();
    expect(mainWin.loadedUrls.length).toBeGreaterThan(loadedBefore);
    expect(mainWin.loadedUrls.at(-1)).toBe(loginUrl);

    // Before did-navigate commits, simulate navigation failure back to home
    mainWin.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", loginUrl, true);

    // Remote origin must still be preserved because navigation never committed
    const stateAfterFail = (await invokeIpc(
      "host_switch_state",
      mainWin.webContents,
      remoteUrl,
    )) as { isRemote: boolean };
    expect(stateAfterFail.isRemote).toBe(true);
    const fallback = mockEnv.getAttachSessionFallbackArgs()!;
    expect(fallback.resolveDocumentOrigin(mainWin.webContents)).toBe(
      "https://remote-peer.example.com",
    );
    expect(fallback.isMainHomeWeb?.(mainWin.webContents)).toBe(false);

    // A session chosen in the Dock menu belongs to this computer, so its route leaves the peer.
    host.activateMainWindow({ route: "/?session=local-s1" });
    const opened = new URL(mainWin.loadedUrls.at(-1)!);
    expect(opened.origin).toBe(homeOrigin);
    expect(opened.searchParams.get("session")).toBe("local-s1");
  });

  it("queries controller hasActiveTab()/hasActiveDownloads() for hibernate blockers and replays early second-instance events", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir, "--tray"];

    const port = await startDummyLoopbackServer();
    const loginUrl = writeLiveWebReadyFile(dataDir, port, "hib-token");
    const homeOrigin = `http://127.0.0.1:${port}`;

    // Verify early second-instance before whenReady() is queued and replayed after start()
    mockEnv.setDeferReady(true);
    const startPromise = startDesktopShell({ version: "0.57.0" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockEnv.app.emit("second-instance", {}, [process.execPath, "--data-dir", dataDir]);
    mockEnv.resolveReady();

    const application = await startPromise;
    startedApps.push(application as unknown as { cleanupSync(): void });

    // Early second-instance replay should have created & shown the main window
    expect(mockEnv.windows.length).toBe(1);
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    // Now test hibernate blockers querying controller live state
    vi.useFakeTimers();
    const host = mockEnv.getCapturedNativeHost()!;

    // Two concurrent sidebar tabs / downloads: a single "closed" or "completed" event must NOT
    // unblock hibernation while controller still reports hasActiveTab() / hasActiveDownloads() === true
    mockEnv.setSidebarHasActiveTab(true);
    mockEnv.setDownloadsHasActive(true);
    host.emitToMainRenderer("codexhost:sidebar-browser-state", { tabId: "t1", kind: "closed" });
    host.emitToMainRenderer("codexhost:download-event", { id: "d1", phase: "completed" });

    // Trigger window close -> hides main window and arms 5-minute hibernate timer
    mainWin.emit("close", { preventDefault: vi.fn() });
    expect(mainWin.isVisible()).toBe(false);

    vi.advanceTimersByTime(5 * 60 * 1000 + 50);
    // Must still be alive because controller reports active sidebar tab & download
    expect(mainWin.isDestroyed()).toBe(false);
    expect(mockEnv.endLiveActivitiesSpy).not.toHaveBeenCalled();

    // Clear controller state -> next hibernate cycle destroys the hidden window
    mockEnv.setSidebarHasActiveTab(false);
    mockEnv.setDownloadsHasActive(false);
    vi.advanceTimersByTime(5 * 60 * 1000 + 50);
    expect(mainWin.isDestroyed()).toBe(true);
    expect(mockEnv.endLiveActivitiesSpy).toHaveBeenCalledOnce();

    // Also verify sidebarBrowserEnsure failure does NOT leave activeSidebarTab stuck true
    mockEnv.sidebarEnsureSpy.mockRejectedValueOnce(new Error("boom"));
    await expect(
      invokeIpc("sidebar_browser_ensure", mainWin.webContents, `${homeOrigin}/`, {
        tabId: "t2",
        bounds: { x: 0, y: 0, width: 100, height: 100, visible: true },
        url: "https://example.com",
      }),
    ).rejects.toThrow();
  });

  it("routes sidebar_browser_import_* IPC commands on home_web only, validates params, and cancels on cleanup", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startDummyLoopbackServer();
    const loginUrl = writeLiveWebReadyFile(dataDir, port, "cookie-tok");
    const homeOrigin = `http://127.0.0.1:${port}`;

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    await invokeIpc("sidebar_browser_import_list_sources", mainWin.webContents, `${homeOrigin}/`);
    expect(mockEnv.cookieImportListSourcesSpy).toHaveBeenCalledTimes(1);

    await invokeIpc("sidebar_browser_import_list_sites", mainWin.webContents, `${homeOrigin}/`, {
      browserId: "chrome",
      profileId: "Default",
    });
    expect(mockEnv.cookieImportListSitesSpy).toHaveBeenCalledWith("chrome", "Default");

    await invokeIpc("sidebar_browser_import_list_sites", mainWin.webContents, `${homeOrigin}/`, {
      browserId: "ego-lite",
      profileId: "Profile 3",
    });
    expect(mockEnv.cookieImportListSitesSpy).toHaveBeenCalledWith("ego-lite", "Profile 3");

    await invokeIpc("sidebar_browser_import_run", mainWin.webContents, `${homeOrigin}/`, {
      browserId: "chrome",
      profileId: "Default",
      sites: ["GitHub.com", "github.com", ""],
    });
    expect(mockEnv.cookieImportRunSpy).toHaveBeenCalledWith("chrome", "Default", ["github.com"]);

    await invokeIpc("sidebar_browser_import_cancel", mainWin.webContents, `${homeOrigin}/`);
    expect(mockEnv.cookieImportCancelSpy).toHaveBeenCalledTimes(1);

    await invokeIpc("sidebar_browser_import_manage", mainWin.webContents, `${homeOrigin}/`, {
      action: "list",
    });
    expect(mockEnv.cookieImportListImportedSpy).toHaveBeenCalledTimes(1);

    await invokeIpc("sidebar_browser_import_manage", mainWin.webContents, `${homeOrigin}/`, {
      action: "remove",
      site: "github.com",
    });
    expect(mockEnv.cookieImportRemoveImportedSiteSpy).toHaveBeenCalledWith("github.com");

    await invokeIpc("sidebar_browser_import_find_offer", mainWin.webContents, `${homeOrigin}/`, {
      url: "https://github.com/login",
    });
    expect(mockEnv.cookieImportFindOfferSpy).toHaveBeenCalledWith("https://github.com/login");

    // Empty, non-string, or oversized (> 16384) URL safely resolves to null without throwing
    mockEnv.cookieImportFindOfferSpy.mockClear();
    expect(
      await invokeIpc("sidebar_browser_import_find_offer", mainWin.webContents, `${homeOrigin}/`, {
        url: "",
      }),
    ).toBeNull();
    expect(
      await invokeIpc("sidebar_browser_import_find_offer", mainWin.webContents, `${homeOrigin}/`, {
        url: 123,
      }),
    ).toBeNull();
    expect(
      await invokeIpc("sidebar_browser_import_find_offer", mainWin.webContents, `${homeOrigin}/`, {
        url: `https://example.com/${"a".repeat(16_385)}`,
      }),
    ).toBeNull();
    expect(mockEnv.cookieImportFindOfferSpy).not.toHaveBeenCalled();

    // Parameter validation rejects invalid browserId, path-traversal profileId, and invalid manage action
    await expect(
      invokeIpc("sidebar_browser_import_list_sites", mainWin.webContents, `${homeOrigin}/`, {
        browserId: "opera",
        profileId: "Default",
      }),
    ).rejects.toThrow(/Unsupported browser id/);
    await expect(
      invokeIpc("sidebar_browser_import_list_sites", mainWin.webContents, `${homeOrigin}/`, {
        browserId: "chrome",
        profileId: "../secret",
      }),
    ).rejects.toThrow(/Invalid browser profile id/);
    await expect(
      invokeIpc("sidebar_browser_import_manage", mainWin.webContents, `${homeOrigin}/`, {
        action: "wipe",
      }),
    ).rejects.toThrow(/Unsupported cookie import manage action/);

    // Remote Peer active_web is rejected for cookie import commands
    const remoteUrl = "https://remote-peer.example.com/";
    await invokeIpc("host_switch_navigate", mainWin.webContents, `${homeOrigin}/`, {
      url: remoteUrl,
    });
    mainWin.webContents.url = remoteUrl;
    mainWin.webContents.emit("did-navigate", {}, remoteUrl, 200, "OK");
    await expect(
      invokeIpc("sidebar_browser_import_list_sources", mainWin.webContents, remoteUrl),
    ).rejects.toThrow(/not authorized/);
    await expect(
      invokeIpc("sidebar_browser_import_find_offer", mainWin.webContents, remoteUrl, {
        url: "https://github.com/",
      }),
    ).rejects.toThrow(/not authorized/);

    // cleanupSync cancels any active import
    mockEnv.cookieImportCancelSpy.mockClear();
    (application as unknown as { cleanupSync(): void }).cleanupSync();
    expect(mockEnv.cookieImportCancelSpy).toHaveBeenCalledTimes(1);
  });

  it("queues early activateMainWindow calls before setupComplete and replays them after initialization", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir, "--tray"];

    let resolveNotifications!: (value: {
      enabled: boolean;
      permission: "granted";
      mode: NotificationMode;
      badgeSupported: boolean;
      soundSupported: boolean;
      sound: "default";
      soundVolume: number;
      customSoundPath: null;
    }) => void;
    mockEnv.notificationGetStateSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNotifications = resolve;
        }),
    );

    const startPromise = startDesktopShell({ version: "0.57.0" });
    await vi.waitFor(() => {
      expect(mockEnv.getCapturedNativeHost()).not.toBeNull();
    });

    // Simulate cold-start notification click arriving before mainWindow is constructed
    expect(() => mockEnv.getCapturedNativeHost()!.activateMainWindow("show")).not.toThrow();
    expect(mockEnv.windows.length).toBe(0);

    resolveNotifications({
      enabled: true,
      permission: "granted",
      mode: "banner",
      badgeSupported: true,
      soundSupported: true,
      sound: "default",
      soundVolume: 70,
      customSoundPath: null,
    });

    const application = await startPromise;
    startedApps.push(application as unknown as { cleanupSync(): void });

    expect(mockEnv.windows.length).toBe(1);
    expect(mockEnv.windows[0]!.show).toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "executes LauncherBridge stop immediately without waiting behind queued long-running tasks",
    async () => {
      vi.mocked(LauncherBridge.prototype.run).mockRestore();
      const dir = makeTempDir();
      const startedFile = path.join(dir, "launch-started");
      const releaseFile = path.join(dir, "launch-release");
      const fakeLauncher = path.join(dir, "codexhost");
      fs.writeFileSync(
        fakeLauncher,
        `#!/bin/sh
if [ "$1" = "stop" ]; then
  exit 0
fi
if [ "$1" = "launch" ]; then
  : > "${startedFile}"
  while [ ! -f "${releaseFile}" ]; do
    sleep 0.02
  done
  echo "ready"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const bridge = new LauncherBridge({
        shellExecutable: path.join(dir, "codexhost-shell"),
        dataDir: dir,
        explicitDataDir: true,
        launcherOverride: fakeLauncher,
      });

      let launchSettled = false;
      const launchPromise = bridge.launchCodexDesktop().finally(() => {
        launchSettled = true;
      });

      try {
        await vi.waitFor(() => {
          expect(fs.existsSync(startedFile)).toBe(true);
        });

        bridge.beginStop();
        await bridge.run(["stop"]);
        expect(launchSettled).toBe(false);
      } finally {
        fs.writeFileSync(releaseFile, "ok\n");
        await launchPromise;
      }
    },
  );
});
