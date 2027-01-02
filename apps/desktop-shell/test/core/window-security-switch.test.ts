import type { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";

import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeSession {
  requestHandler:
    | ((
        webContents: FakeWebContents,
        permission: string,
        callback: (granted: boolean) => void,
        details: Record<string, unknown>,
      ) => void)
    | null;
  checkHandler:
    | ((
        webContents: FakeWebContents | null,
        permission: string,
        requestingOrigin: string,
        details: Record<string, unknown>,
      ) => boolean)
    | null;
  setPermissionRequestHandler: ReturnType<typeof vi.fn>;
  setPermissionCheckHandler: ReturnType<typeof vi.fn>;
}

interface FakeWebContents extends EventEmitter {
  readonly id: number;
  readonly session: FakeSession;
  url: string;
  destroyed: boolean;
  sentEvents: Array<{ channel: string; payload: unknown }>;
  getURL(): string;
  isDestroyed(): boolean;
  setUserAgent: ReturnType<typeof vi.fn>;
  setZoomFactor: ReturnType<typeof vi.fn>;
  setZoomMode: ReturnType<typeof vi.fn>;
  setWindowOpenHandler: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
  undo: ReturnType<typeof vi.fn>;
  redo: ReturnType<typeof vi.fn>;
  cut: ReturnType<typeof vi.fn>;
  copy: ReturnType<typeof vi.fn>;
  paste: ReturnType<typeof vi.fn>;
  selectAll: ReturnType<typeof vi.fn>;
  copyImageAt: ReturnType<typeof vi.fn>;
  downloadURL: ReturnType<typeof vi.fn>;
  executeJavaScript: ReturnType<typeof vi.fn>;
}

interface FakeBrowserWindow extends EventEmitter {
  readonly options: Record<string, unknown>;
  readonly webContents: FakeWebContents;
  readonly loadedUrls: string[];
  loadUrlImpl: ((url: string) => Promise<void>) | null;
  destroyed: boolean;
  visible: boolean;
  minimized: boolean;
  focused: boolean;
  loadURL(url: string): Promise<void>;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getBounds(): { x: number; y: number; width: number; height: number };
  setPosition: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
  maximize: ReturnType<typeof vi.fn>;
  setFullScreen: ReturnType<typeof vi.fn>;
  getNativeWindowHandle(): Buffer;
  destroy(): void;
}

const electronMockState = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: NodeEventEmitter } = require("node:events") as typeof import("node:events");
  let nextWcId = 1;
  const openExternal = vi.fn(async () => {});
  const writeClipboardText = vi.fn();
  const menuPopup = vi.fn();
  const buildFromTemplate = vi.fn((template: unknown[]) => ({
    template,
    popup: menuPopup,
  }));
  const showSaveDialog = vi.fn(async () => ({ canceled: true, filePath: undefined }));
  const nativeThemeState = { themeSource: "system", shouldUseDarkColors: false };
  const windows: FakeBrowserWindow[] = [];

  const createFakeSession = (): FakeSession => {
    const session: FakeSession = {
      requestHandler: null,
      checkHandler: null,
      setPermissionRequestHandler: vi.fn((handler) => {
        session.requestHandler = handler;
      }),
      setPermissionCheckHandler: vi.fn((handler) => {
        session.checkHandler = handler;
      }),
    };
    return session;
  };

  let defaultSession = createFakeSession();

  class MockBrowserWindow extends NodeEventEmitter implements FakeBrowserWindow {
    static fromWebContents(wc: FakeWebContents): FakeBrowserWindow | null {
      return windows.find((win) => win.webContents === wc) ?? null;
    }

    readonly options: Record<string, unknown>;
    readonly webContents: FakeWebContents;
    readonly loadedUrls: string[] = [];
    loadUrlImpl: ((url: string) => Promise<void>) | null = null;
    destroyed = false;
    visible = true;
    minimized = false;
    focused = true;
    setPosition = vi.fn();
    setSize = vi.fn();
    maximize = vi.fn();
    setFullScreen = vi.fn();

    constructor(options: Record<string, unknown> = {}) {
      super();
      this.options = options;
      const wc = new NodeEventEmitter() as FakeWebContents;
      Object.assign(wc, {
        id: nextWcId++,
        session: defaultSession,
        url: "",
        destroyed: false,
        sentEvents: [],
        getURL: () => wc.url,
        isDestroyed: () => wc.destroyed,
        setUserAgent: vi.fn(),
        setZoomFactor: vi.fn(),
        setZoomMode: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        send: vi.fn((channel: string, payload: unknown) => {
          wc.sentEvents.push({ channel, payload });
        }),
        reload: vi.fn(),
        undo: vi.fn(),
        redo: vi.fn(),
        cut: vi.fn(),
        copy: vi.fn(),
        paste: vi.fn(),
        selectAll: vi.fn(),
        copyImageAt: vi.fn(),
        downloadURL: vi.fn(),
        executeJavaScript: vi.fn(async () => false),
      });
      this.webContents = wc;
      windows.push(this);
    }

    async loadURL(url: string): Promise<void> {
      this.loadedUrls.push(url);
      if (this.loadUrlImpl) {
        return this.loadUrlImpl(url);
      }
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    isVisible(): boolean {
      return this.visible;
    }

    isMinimized(): boolean {
      return this.minimized;
    }

    isFocused(): boolean {
      return this.focused;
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
      this.webContents.destroyed = true;
      this.emit("closed");
    }
  }

  return {
    MockBrowserWindow,
    openExternal,
    writeClipboardText,
    menuPopup,
    buildFromTemplate,
    showSaveDialog,
    nativeThemeState,
    windows,
    getDefaultSession: () => defaultSession,
    reset() {
      nextWcId = 1;
      openExternal.mockClear();
      writeClipboardText.mockClear();
      menuPopup.mockClear();
      buildFromTemplate.mockClear();
      showSaveDialog.mockClear();
      nativeThemeState.themeSource = "system";
      nativeThemeState.shouldUseDarkColors = false;
      windows.length = 0;
      defaultSession = createFakeSession();
    },
  };
});

vi.mock("electron", () => ({
  app: { getLocale: () => "en-US" },
  BrowserWindow: electronMockState.MockBrowserWindow,
  Menu: { buildFromTemplate: electronMockState.buildFromTemplate },
  clipboard: { writeText: electronMockState.writeClipboardText },
  dialog: { showSaveDialog: electronMockState.showSaveDialog },
  nativeTheme: electronMockState.nativeThemeState,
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
    openExternal: electronMockState.openExternal,
  },
}));

import {
  attachNativeContextMenu,
  buildNativeContextMenuTemplate,
  isPermittedWebImageSaveUrl,
} from "../../src/main/core/context-menu.js";
import { HibernateTimer, emptyHibernateBlockers } from "../../src/main/core/hibernate.js";
import {
  MainWindowController,
  SHELL_EVENT_CHANNEL,
  applyHostSwitchAbort,
  applyHostSwitchFailure,
  applyMainNavigationCommit,
  isRemoteHostNavigationActive,
} from "../../src/main/core/main-window.js";
import {
  PreviewWindowManager,
  resolvePreviewZoomShortcut,
} from "../../src/main/core/preview-window.js";
import {
  APP_ORIGIN,
  ONBOARDING_PATH,
  allowNavigation,
  authorizeIpcCommand,
  embeddedUrl,
} from "../../src/main/core/security.js";
import { SessionWindowManager } from "../../src/main/core/session-window.js";
import { createShellIpcHandlers } from "../../src/main/core/shell-ipc-handlers.js";
import type { PendingHostSwitch, ShellPage } from "../../src/main/core/types.js";
import { WindowVisibilityTracker } from "../../src/main/core/visibility.js";
import { WindowStateStore } from "../../src/main/core/window-state.js";

const HOME_LOGIN = "http://127.0.0.1:4400/?token=secret";
const HOME_PAGE_URL = "http://127.0.0.1:4400/?session=home-1";
const REMOTE_ORIGIN = "https://peer-a.example.com/";
const REMOTE_PAGE_URL = "https://peer-a.example.com/?session=remote-1";

function createHarness() {
  let page: ShellPage = { kind: "web" };
  const homeLogin: string | null = HOME_LOGIN;
  let activeOrigin: string | null = null;
  let pendingSwitch: PendingHostSwitch | null = null;
  let nextSwitchAttemptId = 0;
  const homeMeta = {
    nodeId: null as string | null,
    name: null as string | null,
    platform: null as string | null,
  };

  const mainWindow = new MainWindowController({
    preloadPath: "/preload/main-preload.cjs",
    userAgent: "CodexHostShell/0.57.0",
    platform: "linux",
    windowState: {
      restore: vi.fn(),
      capture: vi.fn(),
      flush: vi.fn(),
      setShown: vi.fn(),
      getState: vi.fn(() => ({})),
      queue: vi.fn(),
    } as unknown as WindowStateStore,
    visibility: new WindowVisibilityTracker(false),
    occlusion: { isOccluded: () => false, observe: () => () => {} },
    getPage: () => page,
    getHomeLogin: () => homeLogin,
    getActiveOrigin: () => activeOrigin,
    getPendingOrigin: () => pendingSwitch?.origin ?? null,
    getZoomFactor: () => 1,
    isStopping: () => false,
    onNavigationCommitted: (loadedUrl) => {
      const next = applyMainNavigationCommit(
        { page, homeLogin, activeOrigin, pendingSwitch },
        loadedUrl,
      );
      activeOrigin = next.activeOrigin;
      pendingSwitch = next.pendingSwitch;
    },
    onPendingSwitchFailed: (failingUrl, reason, attemptId) => {
      const outcome = applyHostSwitchFailure(
        { page, homeLogin, activeOrigin, pendingSwitch },
        failingUrl,
        mainWindow.getCurrentUrl(),
        reason,
        attemptId ?? null,
      );
      if (!outcome.handled) return;
      pendingSwitch = outcome.pendingSwitch;
      mainWindow.emitEvent({
        type: "host-switch-failed",
        reason: outcome.sanitizedReason ?? "Navigation failed",
      });
      if (outcome.recoveryUrl) {
        mainWindow.navigate(outcome.recoveryUrl);
      }
    },
    onPendingSwitchAborted: (attemptId, abortedUrl) => {
      const outcome = applyHostSwitchAbort(
        { page, homeLogin, activeOrigin, pendingSwitch },
        abortedUrl,
        attemptId,
      );
      if (!outcome.handled) return;
      pendingSwitch = outcome.pendingSwitch;
    },
    onRenderProcessGone: vi.fn(),
    onCloseRequested: vi.fn(),
    onDestroyed: vi.fn(),
    onOpenPreviewWindow: vi.fn(),
  });

  const sessionWindows = new SessionWindowManager({
    preloadPath: "/preload/main-preload.cjs",
    userAgent: "CodexHostShell/0.57.0",
    platform: "linux",
    getHomeLogin: () => homeLogin,
    getZoomFactor: () => 1,
    openPreviewWindow: vi.fn(),
    onShortcutRelease: vi.fn(),
  });

  const win = mainWindow.create(HOME_PAGE_URL) as unknown as FakeBrowserWindow;
  win.webContents.url = HOME_PAGE_URL;

  const ipcHandlers = createShellIpcHandlers({
    canonicalDataDir: "/tmp/codexhost-test",
    version: "0.57.0",
    bootId: "boot-1",
    homeOriginNonce: "nonce-1",
    launcher: {} as never,
    processIdentity: {} as never,
    zoom: {} as never,
    visibility: new WindowVisibilityTracker(false),
    recovery: { clearTripped: vi.fn(), reset: vi.fn() } as never,
    mainWindow,
    sessionWindows,
    sidebar: { closeAll: vi.fn() } as never,
    cookieImport: {} as never,
    downloads: {} as never,
    notifications: {} as never,
    trayAndMenu: { setShortcutRecording: vi.fn(), showPageMenu: vi.fn() } as never,
    menuBarIcon: { getState: () => ({ visible: true, revision: 0 }), getVisible: () => true },
    setMenuBarIconVisible: (visible: boolean) => ({ visible, revision: 1 }),
    supportsNativeDownloads: true,
    supportsSidebarBrowser: true,
    sidebarBrowserVersion: 1,
    allowForeground: () => false,
    listSystemFonts: async () => [],
    getPage: () => page,
    setPage: (next) => {
      page = next;
    },
    getHomeLogin: () => homeLogin,
    getActiveOrigin: () => activeOrigin,
    setActiveOrigin: (next) => {
      activeOrigin = next;
    },
    setPendingSwitch: (next) => {
      pendingSwitch = next;
    },
    beginHostSwitch: (origin, isHome, url) => {
      const next: PendingHostSwitch = {
        origin,
        isHome,
        attemptId: ++nextSwitchAttemptId,
      };
      pendingSwitch = next;
      mainWindow.navigate(url, next.attemptId);
      return next;
    },
    setPendingRoute: vi.fn(),
    getHomeMeta: () => homeMeta,
    getHostRouteRevision: () => 0,
    takeHostRouteFallback: () => null,
    setMemoryDraft: vi.fn(),
    setActiveDownloads: vi.fn(),
    setActiveSidebarTab: vi.fn(),
    setNotificationFlags: vi.fn(),
    getNotificationsEnabled: () => false,
    beginWeb: vi.fn(),
    navigateMain: (url) => mainWindow.navigate(url),
    setMainVisible: vi.fn(),
    applyZoom: vi.fn(),
  });

  return {
    mainWindow,
    sessionWindows,
    ipcHandlers,
    win,
    getPage: () => page,
    setPage: (next: ShellPage) => {
      page = next;
    },
    getActiveOrigin: () => activeOrigin,
    setActiveOrigin: (next: string | null) => {
      activeOrigin = next;
    },
    getPendingSwitch: () => pendingSwitch,
    setPendingSwitch: (next: PendingHostSwitch | null) => {
      pendingSwitch = next;
    },
  };
}

beforeEach(() => {
  electronMockState.reset();
});

describe("main & session window session permissions (P1-4)", () => {
  it("allows audio only for local home_web main frame and denies remote Peer active_web across shared defaultSession", () => {
    const h = createHarness();
    const session = electronMockState.getDefaultSession();

    // Open both a local home session window and a remote Peer session window on the same defaultSession
    h.sessionWindows.open(HOME_LOGIN, "/?session=local-2", "Local");
    const localSessionWin = electronMockState.windows[1]!;
    localSessionWin.webContents.url = "http://127.0.0.1:4400/?session=local-2";

    h.sessionWindows.open(REMOTE_ORIGIN, "/?session=remote-2", "Remote");
    const remoteSessionWin = electronMockState.windows[2]!;
    remoteSessionWin.webContents.url = "https://peer-a.example.com/?session=remote-2";

    // Handlers installed once per shared Session without clobbering
    expect(session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(session.setPermissionCheckHandler).toHaveBeenCalledTimes(1);

    const requestPermission = (
      wc: FakeWebContents,
      permission: string,
      details: Record<string, unknown>,
    ): boolean => {
      let granted = false;
      session.requestHandler!(
        wc,
        permission,
        (allow) => {
          granted = allow;
        },
        details,
      );
      return granted;
    };

    // Main window on home_web: main-frame audio allowed, video & subframe denied
    expect(
      requestPermission(h.win.webContents, "media", {
        isMainFrame: true,
        requestingUrl: HOME_PAGE_URL,
        securityOrigin: "http://127.0.0.1:4400",
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      session.checkHandler!(h.win.webContents, "media", "http://127.0.0.1:4400", {
        isMainFrame: true,
        mediaType: "audio",
      }),
    ).toBe(true);
    expect(
      requestPermission(h.win.webContents, "media", {
        isMainFrame: true,
        requestingUrl: HOME_PAGE_URL,
        mediaTypes: ["video"],
      }),
    ).toBe(false);
    expect(
      requestPermission(h.win.webContents, "media", {
        isMainFrame: false,
        requestingUrl: HOME_PAGE_URL,
        mediaTypes: ["audio"],
      }),
    ).toBe(false);

    // Switch main window to remote Peer (active_web) -> denied in both request and check
    h.setActiveOrigin(REMOTE_ORIGIN);
    h.win.webContents.url = REMOTE_PAGE_URL;
    expect(
      requestPermission(h.win.webContents, "media", {
        isMainFrame: true,
        requestingUrl: REMOTE_PAGE_URL,
        securityOrigin: "https://peer-a.example.com",
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
    expect(
      session.checkHandler!(h.win.webContents, "media", "https://peer-a.example.com", {
        isMainFrame: true,
        mediaType: "audio",
      }),
    ).toBe(false);

    // Meanwhile, local home session window is still allowed audio, and remote session window is denied
    expect(
      requestPermission(localSessionWin.webContents, "media", {
        isMainFrame: true,
        requestingUrl: localSessionWin.webContents.url,
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      requestPermission(remoteSessionWin.webContents, "media", {
        isMainFrame: true,
        requestingUrl: remoteSessionWin.webContents.url,
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
    expect(
      session.checkHandler!(remoteSessionWin.webContents, "media", "https://peer-a.example.com", {
        isMainFrame: true,
        mediaType: "audio",
      }),
    ).toBe(false);
  });
});

describe("remote host switch restriction & will-redirect guards (P1-5)", () => {
  it("rejects remote active_web host_switch_navigate while keeping returnHome functional", () => {
    const h = createHarness();
    h.setActiveOrigin(REMOTE_ORIGIN);
    h.win.webContents.url = REMOTE_PAGE_URL;

    const remoteCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, REMOTE_PAGE_URL)!;
    expect(
      authorizeIpcCommand("host_switch_navigate", REMOTE_PAGE_URL, remoteCaller.originContext).ok,
    ).toBe(false);
    expect(() =>
      h.ipcHandlers.hostSwitchNavigate(remoteCaller, "https://attacker.example.com/", null, null),
    ).toThrow(/only allowed from the local home origin/i);
    expect(h.getPendingSwitch()).toBeNull();

    // Return home remains authorized and initiates pendingSwitch back to homeLogin
    expect(
      authorizeIpcCommand("host_switch_return_home", REMOTE_PAGE_URL, remoteCaller.originContext)
        .ok,
    ).toBe(true);
    h.ipcHandlers.hostSwitchReturnHome();
    expect(h.getPendingSwitch()).toEqual({
      origin: "http://127.0.0.1:4400/",
      isHome: true,
      attemptId: 1,
    });
    expect(h.win.loadedUrls.at(-1)).toBe(HOME_LOGIN);
  });

  it("blocks unauthorized main-frame will-redirect on main window and session window", () => {
    const h = createHarness();

    // Unauthorized redirect on main window during pending host switch is blocked and reports failure
    h.setPendingSwitch({ origin: REMOTE_ORIGIN, isHome: false, attemptId: 1 });
    const mainRedirectEvent = {
      preventDefault: vi.fn(),
      url: "https://evil.example.com/phish",
      isMainFrame: true,
    };
    h.win.webContents.emit(
      "will-redirect",
      mainRedirectEvent,
      "https://evil.example.com/phish",
      false,
      true,
    );
    expect(mainRedirectEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(electronMockState.openExternal).not.toHaveBeenCalled();
    expect(h.getPendingSwitch()).toBeNull();
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.win.webContents.sentEvents).toContainEqual({
      channel: SHELL_EVENT_CHANNEL,
      payload: {
        type: "host-switch-failed",
        reason: "Redirect to unauthorized origin blocked",
      },
    });

    // Authorized same-origin redirect on main window is allowed
    const allowedMainRedirect = {
      preventDefault: vi.fn(),
      url: "http://127.0.0.1:4400/?session=home-2",
      isMainFrame: true,
    };
    h.win.webContents.emit(
      "will-redirect",
      allowedMainRedirect,
      "http://127.0.0.1:4400/?session=home-2",
      false,
      true,
    );
    expect(allowedMainRedirect.preventDefault).not.toHaveBeenCalled();

    // Unauthorized redirect on session window is blocked
    h.sessionWindows.open(HOME_LOGIN, "/?session=s2", "Session 2");
    const sessionWin = electronMockState.windows[1]!;
    const sessionRedirectEvent = {
      preventDefault: vi.fn(),
      url: "https://evil.example.com/steal",
      isMainFrame: true,
    };
    sessionWin.webContents.emit(
      "will-redirect",
      sessionRedirectEvent,
      "https://evil.example.com/steal",
      false,
      true,
    );
    expect(sessionRedirectEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(electronMockState.openExternal).not.toHaveBeenCalled();

    // Subframe redirect does not prevent main frame
    const subframeRedirectEvent = {
      preventDefault: vi.fn(),
      url: "https://cdn.example.com/embed",
      isMainFrame: false,
    };
    sessionWin.webContents.emit(
      "will-redirect",
      subframeRedirectEvent,
      "https://cdn.example.com/embed",
      false,
      false,
    );
    expect(subframeRedirectEvent.preventDefault).not.toHaveBeenCalled();
  });
});

describe("host switch commit & failure recovery lifecycle (P1-6)", () => {
  it("keeps activeOrigin and emits host-switch-failed across beginHostSwitch -> did-start-navigation -> did-fail-load", () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const failingTarget = "https://unreachable-peer.example.com/#token=abc";

    h.ipcHandlers.hostSwitchNavigate(homeCaller, failingTarget, "My Mac", "darwin");
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://unreachable-peer.example.com/",
      isHome: false,
      attemptId: 1,
    });
    expect(h.getActiveOrigin()).toBeNull();

    // did-start-navigation MUST NOT prematurely commit activeOrigin or clear pendingSwitch
    h.win.webContents.emit("did-start-navigation", {}, failingTarget, false, true);
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://unreachable-peer.example.com/",
      isHome: false,
      attemptId: 1,
    });
    expect(h.getActiveOrigin()).toBeNull();

    // Subframe ERR_ABORTED (-3) must not clear the main-frame pendingSwitch
    h.win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", failingTarget, false);
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://unreachable-peer.example.com/",
      isHome: false,
      attemptId: 1,
    });

    // Real network failure emits host-switch-failed, clears pendingSwitch, preserves activeOrigin & live page
    const loadedCountBeforeFail = h.win.loadedUrls.length;
    h.win.webContents.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      failingTarget,
      true,
    );
    expect(h.getPendingSwitch()).toBeNull();
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.win.webContents.sentEvents).toContainEqual({
      channel: SHELL_EVENT_CHANNEL,
      payload: {
        type: "host-switch-failed",
        reason: "ERR_CONNECTION_REFUSED",
      },
    });
    // Still on live home page -> does not disruptively reload
    expect(h.win.loadedUrls).toHaveLength(loadedCountBeforeFail);
  });

  it("recovers original page when Chromium lands on chrome-error after did-fail-load", () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const failingTarget = "https://timeout-peer.example.com/";

    h.ipcHandlers.hostSwitchNavigate(homeCaller, failingTarget, null, null);
    h.win.webContents.emit("did-start-navigation", {}, failingTarget, false, true);
    h.win.webContents.url = "chrome-error://chromewebdata/";
    h.win.webContents.emit(
      "did-fail-load",
      {},
      -118,
      "ERR_CONNECTION_TIMED_OUT",
      failingTarget,
      true,
    );

    expect(h.getPendingSwitch()).toBeNull();
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.win.webContents.sentEvents).toContainEqual({
      channel: SHELL_EVENT_CHANNEL,
      payload: {
        type: "host-switch-failed",
        reason: "ERR_CONNECTION_TIMED_OUT",
      },
    });
    expect(h.win.loadedUrls.at(-1)).toBe(HOME_LOGIN);
  });

  it("handles loadURL promise rejection reliably without emitting failure on active-attempt ERR_ABORTED", async () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // Active-attempt ERR_ABORTED rejection silently clears pendingSwitch without host-switch-failed
      const abortedTarget = "https://aborted-peer.example.com/";
      h.win.loadUrlImpl = async () => {
        throw Object.assign(new Error("ERR_ABORTED"), { code: "ERR_ABORTED", errno: -3 });
      };
      h.ipcHandlers.hostSwitchNavigate(homeCaller, abortedTarget, null, null);
      await vi.waitFor(() => {
        expect(h.getPendingSwitch()).toBeNull();
      });
      expect(h.getActiveOrigin()).toBeNull();
      expect(h.win.webContents.sentEvents).toHaveLength(0);

      // Non-aborted promise rejection clears pendingSwitch and emits host-switch-failed
      const target = "https://reject-peer.example.com/";
      h.win.loadUrlImpl = async () => {
        throw Object.assign(new Error("ERR_NAME_NOT_RESOLVED"), { errno: -105 });
      };
      h.ipcHandlers.hostSwitchNavigate(homeCaller, target, null, null);

      await vi.waitFor(() => {
        expect(h.getPendingSwitch()).toBeNull();
      });
      expect(h.getActiveOrigin()).toBeNull();
      expect(h.win.webContents.sentEvents).toContainEqual({
        channel: SHELL_EVENT_CHANNEL,
        payload: {
          type: "host-switch-failed",
          reason: "ERR_NAME_NOT_RESOLVED",
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("clears pendingSwitch on cancel/timeout ERR_ABORTED, preserves home page, and unblocks hibernation", async () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const hibernate = new HibernateTimer();
    const target = "https://cancelled-peer.example.com/#token=cancel";
    let rejectLoad!: (error: unknown) => void;
    h.win.loadUrlImpl = () =>
      new Promise<void>((_resolve, reject) => {
        rejectLoad = reject;
      });

    h.ipcHandlers.hostSwitchNavigate(homeCaller, target, "Workstation", "darwin");
    h.win.webContents.emit("did-start-navigation", {}, target, false, true);

    expect(h.getPendingSwitch()).toEqual({
      origin: "https://cancelled-peer.example.com/",
      isHome: false,
      attemptId: 1,
    });
    expect(isRemoteHostNavigationActive(h.getActiveOrigin(), h.getPendingSwitch())).toBe(true);
    const pendingGen = hibernate.arm();
    expect(
      hibernate.evaluateExpire(
        pendingGen,
        { kind: "web" },
        emptyHibernateBlockers({
          remote: isRemoteHostNavigationActive(h.getActiveOrigin(), h.getPendingSwitch()),
        }),
      ).action,
    ).toBe("retry");

    // Simulate window.stop() cancel/timeout: both did-fail-load(-3) and loadURL ERR_ABORTED arrive
    h.win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", target, true);
    rejectLoad(Object.assign(new Error("ERR_ABORTED"), { code: "ERR_ABORTED", errno: -3 }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.getPendingSwitch()).toBeNull();
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.win.webContents.sentEvents).toHaveLength(0);
    expect(isRemoteHostNavigationActive(h.getActiveOrigin(), h.getPendingSwitch())).toBe(false);
    expect(
      allowNavigation(
        { kind: "web" },
        HOME_LOGIN,
        h.getActiveOrigin(),
        h.getPendingSwitch()?.origin ?? null,
        "https://cancelled-peer.example.com/",
      ),
    ).toBe("browser");

    const afterCancelGen = hibernate.arm();
    expect(
      hibernate.evaluateExpire(
        afterCancelGen,
        { kind: "web" },
        emptyHibernateBlockers({
          remote: isRemoteHostNavigationActive(h.getActiveOrigin(), h.getPendingSwitch()),
        }),
      ),
    ).toEqual({ action: "destroy", nextPage: { kind: "hibernated" } });
  });

  it("ignores superseded switch #1 ERR_ABORTED and commits switch #2 cleanly on did-navigate", async () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const target1 = "https://peer-one.example.com/#token=1";
    const target2 = "https://peer-two.example.com/#token=2";
    const rejectors: Array<(error: unknown) => void> = [];
    const resolvers: Array<() => void> = [];
    h.win.loadUrlImpl = () =>
      new Promise<void>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });

    // Switch #1 starts
    h.ipcHandlers.hostSwitchNavigate(homeCaller, target1, "Workstation", "darwin");
    h.win.webContents.emit("did-start-navigation", {}, target1, false, true);
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://peer-one.example.com/",
      isHome: false,
      attemptId: 1,
    });

    // Switch #2 supersedes #1 before #1 finishes
    h.ipcHandlers.hostSwitchNavigate(homeCaller, target2, "Workstation", "darwin");
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://peer-two.example.com/",
      isHome: false,
      attemptId: 2,
    });

    // Late ERR_ABORTED from #1 (both did-fail-load and loadURL rejection) must NOT clear #2
    h.win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", target1, true);
    rejectors[0]!(Object.assign(new Error("ERR_ABORTED"), { code: "ERR_ABORTED", errno: -3 }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.getPendingSwitch()).toEqual({
      origin: "https://peer-two.example.com/",
      isHome: false,
      attemptId: 2,
    });
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.win.webContents.sentEvents).toHaveLength(0);

    // Switch #2 commits cleanly on did-navigate
    h.win.webContents.emit("did-start-navigation", {}, target2, false, true);
    h.win.webContents.url = target2;
    h.win.webContents.emit("did-navigate", {}, target2, 200, "OK");
    resolvers[1]!();
    await Promise.resolve();

    expect(h.getPendingSwitch()).toBeNull();
    expect(h.getActiveOrigin()).toBe("https://peer-two.example.com/");
  });

  it("ignores late did-fail-load(-3) from superseded same-origin retry after #2 navigation starts", async () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const retry1 = "https://same-peer.example.com/#token=attempt-1";
    const retry2 = "https://same-peer.example.com/#token=attempt-2";
    const rejectors: Array<(error: unknown) => void> = [];
    const resolvers: Array<() => void> = [];
    h.win.loadUrlImpl = () =>
      new Promise<void>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });

    // Attempt #1 starts navigating to same-peer.example.com
    h.ipcHandlers.hostSwitchNavigate(homeCaller, retry1, "Workstation", "darwin");
    h.win.webContents.emit("did-start-navigation", {}, retry1, false, true);
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://same-peer.example.com/",
      isHome: false,
      attemptId: 1,
    });

    // Attempt #2 retries the SAME origin and starts navigating BEFORE #1's abort arrives
    h.ipcHandlers.hostSwitchNavigate(homeCaller, retry2, "Workstation", "darwin");
    h.win.webContents.emit("did-start-navigation", {}, retry2, false, true);
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://same-peer.example.com/",
      isHome: false,
      attemptId: 2,
    });

    // Late did-fail-load(-3) and loadURL rejection from #1 arrive AFTER #2 started navigating
    h.win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", retry1, true);
    rejectors[0]!(Object.assign(new Error("ERR_ABORTED"), { code: "ERR_ABORTED", errno: -3 }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Must NOT clear #2's pendingSwitch
    expect(h.getPendingSwitch()).toEqual({
      origin: "https://same-peer.example.com/",
      isHome: false,
      attemptId: 2,
    });

    // Attempt #2 commits cleanly on did-navigate
    h.win.webContents.url = retry2;
    h.win.webContents.emit("did-navigate", {}, retry2, 200, "OK");
    resolvers[1]!();
    await Promise.resolve();

    expect(h.getPendingSwitch()).toBeNull();
    expect(h.getActiveOrigin()).toBe("https://same-peer.example.com/");
    expect(h.win.webContents.sentEvents).toHaveLength(0);
  });

  it("commits activeOrigin only on did-navigate and clears it on return-home did-navigate", () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const target = "https://peer-a.example.com/#token=xyz";

    h.ipcHandlers.hostSwitchNavigate(homeCaller, target, "Workstation", "darwin");
    h.win.webContents.emit("did-start-navigation", {}, target, false, true);
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.getPendingSwitch()).toEqual({ origin: REMOTE_ORIGIN, isHome: false, attemptId: 1 });

    // Commit on did-navigate
    h.win.webContents.url = target;
    h.win.webContents.emit("did-navigate", {}, target, 200, "OK");
    expect(h.getActiveOrigin()).toBe(REMOTE_ORIGIN);
    expect(h.getPendingSwitch()).toBeNull();

    // Return home: failed attempt keeps REMOTE_ORIGIN
    h.ipcHandlers.hostSwitchReturnHome();
    h.win.webContents.emit("did-start-navigation", {}, HOME_LOGIN, false, true);
    expect(h.getActiveOrigin()).toBe(REMOTE_ORIGIN);
    h.win.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", HOME_LOGIN, true);
    expect(h.getActiveOrigin()).toBe(REMOTE_ORIGIN);
    expect(h.getPendingSwitch()).toBeNull();

    // Subsequent return home succeeds on did-navigate -> resets activeOrigin to null
    h.ipcHandlers.hostSwitchReturnHome();
    h.win.webContents.url = HOME_LOGIN;
    h.win.webContents.emit("did-navigate", {}, HOME_LOGIN, 200, "OK");
    expect(h.getActiveOrigin()).toBeNull();
    expect(h.getPendingSwitch()).toBeNull();
  });

  it("retains homeNodeId across host switches and clears stale homeNodeId when omitted", () => {
    const h = createHarness();
    const homeCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, HOME_PAGE_URL)!;
    const target = "https://peer-a.example.com/#token=node";

    h.ipcHandlers.hostSwitchNavigate(
      homeCaller,
      target,
      "Workstation",
      "darwin",
      "  node-home-1  ",
    );
    const remoteCaller = h.ipcHandlers.resolveCaller(h.win.webContents.id, REMOTE_PAGE_URL)!;
    expect(h.ipcHandlers.hostSwitchState(remoteCaller)).toEqual({
      isRemote: true,
      homeNodeId: "node-home-1",
      homeName: "Workstation",
      homePlatform: "darwin",
      homeOrigin: "http://127.0.0.1:4400",
    });

    // Subsequent switch without homeNodeId clears nodeId while preserving name/platform.
    h.ipcHandlers.hostSwitchNavigate(homeCaller, target, null, null, null);
    expect(h.ipcHandlers.hostSwitchState(remoteCaller)).toEqual({
      isRemote: true,
      homeName: "Workstation",
      homePlatform: "darwin",
      homeOrigin: "http://127.0.0.1:4400",
    });
  });
});

describe("clipboard/fullscreen permissions, native context menu, preview window & window lifecycle", () => {
  it("allows clipboard and fullscreen across shared defaultSession for main/session/embedded while keeping remote media blocked", () => {
    const h = createHarness();
    const session = electronMockState.getDefaultSession();

    h.sessionWindows.open(REMOTE_ORIGIN, "/?session=remote-clip", "Remote");
    const remoteSessionWin = electronMockState.windows[1]!;
    remoteSessionWin.webContents.url = "https://peer-a.example.com/?session=remote-clip";

    const requestPermission = (
      wc: FakeWebContents,
      permission: string,
      details: Record<string, unknown>,
    ): boolean => {
      let granted = false;
      session.requestHandler!(wc, permission, (allow) => (granted = allow), details);
      return granted;
    };

    for (const perm of ["clipboard-sanitized-write", "clipboard-read", "fullscreen"]) {
      expect(
        requestPermission(h.win.webContents, perm, {
          isMainFrame: true,
          requestingUrl: HOME_PAGE_URL,
          securityOrigin: "http://127.0.0.1:4400",
        }),
      ).toBe(true);
      expect(
        requestPermission(remoteSessionWin.webContents, perm, {
          isMainFrame: true,
          requestingUrl: remoteSessionWin.webContents.url,
          securityOrigin: "https://peer-a.example.com",
        }),
      ).toBe(true);
    }

    // Embedded onboarding page allows clipboard-sanitized-write only
    h.setPage({ kind: "onboarding" });
    h.win.webContents.url = embeddedUrl(ONBOARDING_PATH);
    expect(
      requestPermission(h.win.webContents, "clipboard-sanitized-write", {
        isMainFrame: true,
        requestingUrl: embeddedUrl(ONBOARDING_PATH),
        securityOrigin: APP_ORIGIN,
      }),
    ).toBe(true);
    expect(
      requestPermission(h.win.webContents, "clipboard-read", {
        isMainFrame: true,
        requestingUrl: embeddedUrl(ONBOARDING_PATH),
        securityOrigin: APP_ORIGIN,
      }),
    ).toBe(false);
  });

  it("builds localized native context menus for editable, selection, link, image, and skips blank areas", () => {
    const actions = {
      undo: vi.fn(),
      redo: vi.fn(),
      cut: vi.fn(),
      copy: vi.fn(),
      paste: vi.fn(),
      selectAll: vi.fn(),
      writeClipboardText: vi.fn(),
      openExternal: vi.fn(),
      copyImageAt: vi.fn(),
      saveImage: vi.fn(),
    };

    // 1. Editable input with editFlags
    const editableMenu = buildNativeContextMenuTemplate(
      {
        isEditable: true,
        selectionText: "hello",
        linkURL: "",
        mediaType: "none",
        srcURL: "",
        x: 10,
        y: 20,
        editFlags: {
          canUndo: true,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
        },
      },
      actions,
      { locale: "zh-CN" },
    );
    expect(editableMenu.map((item) => item.id ?? item.type)).toEqual([
      "undo",
      "redo",
      "separator",
      "cut",
      "copy",
      "paste",
      "select-all",
    ]);
    expect(editableMenu[0]?.label).toBe("撤销");
    expect(editableMenu[0]?.enabled).toBe(true);
    expect(editableMenu[1]?.enabled).toBe(false);

    // 2. Non-editable selected text
    const selectionMenu = buildNativeContextMenuTemplate(
      {
        isEditable: false,
        selectionText: "selected phrase",
        linkURL: "",
        mediaType: "none",
        srcURL: "",
        x: 0,
        y: 0,
        editFlags: { canCopy: true },
      },
      actions,
      { locale: "en-US" },
    );
    expect(selectionMenu.map((item) => item.id)).toEqual(["copy"]);
    expect(selectionMenu[0]?.label).toBe("Copy");

    // 3. HTTP(S) link
    const linkMenu = buildNativeContextMenuTemplate(
      {
        isEditable: false,
        selectionText: "",
        linkURL: "https://example.com/docs",
        mediaType: "none",
        srcURL: "",
        x: 0,
        y: 0,
      },
      actions,
      { locale: "zh-CN" },
    );
    expect(linkMenu.map((item) => item.id)).toEqual(["copy-link", "open-link"]);
    linkMenu[0]?.click?.({} as never, undefined, {} as never);
    linkMenu[1]?.click?.({} as never, undefined, {} as never);
    expect(actions.writeClipboardText).toHaveBeenCalledWith("https://example.com/docs");
    expect(actions.openExternal).toHaveBeenCalledWith("https://example.com/docs");

    // Non-HTTP links are ignored
    const jsLinkMenu = buildNativeContextMenuTemplate(
      {
        isEditable: false,
        selectionText: "",
        linkURL: "javascript:alert(1)",
        mediaType: "none",
        srcURL: "",
        x: 0,
        y: 0,
      },
      actions,
      { locale: "en-US" },
    );
    expect(jsLinkMenu).toEqual([]);

    // 4. Image with allowSaveImage
    const imageMenu = buildNativeContextMenuTemplate(
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "http://127.0.0.1:4400/api/file?path=/tmp/a.png",
        x: 42,
        y: 84,
      },
      actions,
      { locale: "en-US", allowSaveImage: true },
    );
    expect(imageMenu.map((item) => item.id)).toEqual([
      "copy-image",
      "copy-image-address",
      "save-image",
    ]);
    imageMenu[0]?.click?.({} as never, undefined, {} as never);
    imageMenu[2]?.click?.({} as never, undefined, {} as never);
    expect(actions.copyImageAt).toHaveBeenCalledWith(42, 84);
    expect(actions.saveImage).toHaveBeenCalledWith(
      "http://127.0.0.1:4400/api/file?path=/tmp/a.png",
    );

    // 5. Blank non-editable area produces empty template and does not pop up menu
    const blankWin = new electronMockState.MockBrowserWindow();
    const dispose = attachNativeContextMenu(blankWin.webContents as never, {
      getLocale: () => "zh-CN",
    });
    blankWin.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "   ",
        linkURL: "",
        mediaType: "none",
        srcURL: "",
        x: 5,
        y: 5,
        editFlags: {},
      },
    );
    expect(electronMockState.menuPopup).not.toHaveBeenCalled();

    // Non-blank event pops up the menu
    blankWin.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "hello",
        linkURL: "",
        mediaType: "none",
        srcURL: "",
        x: 5,
        y: 5,
        editFlags: { canCopy: true },
      },
    );
    expect(electronMockState.menuPopup).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("enables Save Image As on main and session windows for permitted origins and delegates active lightbox actions before native fallback", async () => {
    expect(
      isPermittedWebImageSaveUrl(
        "http://127.0.0.1:4400/?token=abc",
        "http://127.0.0.1:4400/api/file?path=/tmp/a.png",
      ),
    ).toBe(true);
    expect(
      isPermittedWebImageSaveUrl(
        "http://127.0.0.1:4400/",
        "blob:http://127.0.0.1:4400/550e8400-e29b-41d4-a716-446655440000",
      ),
    ).toBe(true);
    expect(
      isPermittedWebImageSaveUrl("http://127.0.0.1:4400/", "data:image/png;base64,iVBORw0KGgo="),
    ).toBe(true);
    expect(
      isPermittedWebImageSaveUrl("http://127.0.0.1:4400/", "https://cdn.example.com/pic.png"),
    ).toBe(false);
    expect(
      isPermittedWebImageSaveUrl("http://127.0.0.1:4400/", "blob:https://evil.example.com/abc"),
    ).toBe(false);
    expect(isPermittedWebImageSaveUrl("http://127.0.0.1:4400/", "file:///etc/passwd")).toBe(false);
    expect(isPermittedWebImageSaveUrl(null, "data:image/png;base64,AAAA")).toBe(false);

    const h = createHarness();
    const getLastTemplate = () =>
      electronMockState.buildFromTemplate.mock.calls.at(-1)?.[0] as Array<{
        id?: string;
        click?: () => void;
      }>;

    // 1. Main window on live web page includes Copy Image + Save Image As for same-origin blob URLs.
    const flushAsyncMenuWork = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // 1. When active lightbox handles the action ("handled"), native copyImageAt / downloadURL are skipped.
    h.win.webContents.executeJavaScript.mockResolvedValueOnce("handled");
    h.win.webContents.executeJavaScript.mockResolvedValueOnce("handled");
    h.win.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "blob:http://127.0.0.1:4400/thumb-1",
        x: 120,
        y: 240,
      },
    );
    const blobMenu = getLastTemplate();
    expect(blobMenu.map((item) => item.id)).toEqual(["copy-image", "save-image"]);

    blobMenu[0]!.click!();
    blobMenu[1]!.click!();
    await vi.waitFor(() => {
      expect(h.win.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
    });
    // Drain async menu continuations before checking negative native assertions or superseding the menu.
    await flushAsyncMenuWork();
    const copyScript = h.win.webContents.executeJavaScript.mock.calls[0]![0] as string;
    const saveScript = h.win.webContents.executeJavaScript.mock.calls[1]![0] as string;
    expect(h.win.webContents.copyImageAt).not.toHaveBeenCalled();
    expect(h.win.webContents.downloadURL).not.toHaveBeenCalled();

    // Execute the exact dispatched renderer script in an isolated VM context (avoiding `new Function`)
    // and assert all three outcomes plus legacy `preventDefault()` compatibility.
    const runDispatchedScript = (
      script: string,
      onEvent: (ev: {
        type: string;
        detail: Record<string, unknown>;
        preventDefault: () => void;
      }) => void,
    ): unknown => {
      class FakeCustomEvent {
        readonly type: string;
        readonly detail: Record<string, unknown>;
        defaultPrevented = false;
        constructor(type: string, init: { detail: Record<string, unknown> }) {
          this.type = type;
          this.detail = init.detail;
        }
        preventDefault(): void {
          this.defaultPrevented = true;
        }
      }
      const fakeWindow = {
        dispatchEvent(ev: FakeCustomEvent): boolean {
          onEvent(ev);
          return !ev.defaultPrevented;
        },
      };
      return runInNewContext(script, { window: fakeWindow, CustomEvent: FakeCustomEvent });
    };
    expect(
      runDispatchedScript(saveScript, (ev) => {
        expect(ev.type).toBe("codexhost:lightbox-image-context-action");
        expect(ev.detail).toEqual({
          action: "save",
          srcUrl: "blob:http://127.0.0.1:4400/thumb-1",
          x: 120,
          y: 240,
        });
        ev.detail.outcome = "cancel";
      }),
    ).toBe("cancel");
    expect(
      runDispatchedScript(copyScript, (ev) => {
        expect(ev.type).toBe("codexhost:lightbox-image-context-action");
        expect(ev.detail).toEqual({
          action: "copy",
          srcUrl: "blob:http://127.0.0.1:4400/thumb-1",
          x: 120,
          y: 240,
        });
        ev.detail.outcome = "handled";
        ev.preventDefault();
      }),
    ).toBe("handled");
    expect(
      runDispatchedScript(copyScript, (ev) => {
        ev.preventDefault();
      }),
    ).toBe("handled");
    expect(runDispatchedScript(copyScript, () => {})).toBe("fallback");

    // 2. When lightbox rejects an expired action ("cancel"), native copyImageAt / downloadURL must NOT run with old coords or old URL.
    h.win.webContents.executeJavaScript.mockResolvedValueOnce("cancel");
    h.win.webContents.executeJavaScript.mockResolvedValueOnce("cancel");
    h.win.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "http://127.0.0.1:4400/api/file?path=/tmp/expired-lightbox.png",
        x: 210,
        y: 310,
      },
    );
    const expiredMenu = getLastTemplate();
    expiredMenu[0]!.click!();
    expiredMenu[2]!.click!();
    await vi.waitFor(() => {
      expect(h.win.webContents.executeJavaScript).toHaveBeenCalledTimes(4);
    });
    // Drain async menu continuations before checking negative assertions or creating the next menu.
    await flushAsyncMenuWork();
    expect(h.win.webContents.copyImageAt).not.toHaveBeenCalled();
    expect(h.win.webContents.downloadURL).not.toHaveBeenCalled();

    // 3. A newer ordinary-image context menu supersedes older menus; clicking the stale menu does nothing, while the new menu falls back natively.
    h.win.webContents.executeJavaScript.mockResolvedValueOnce("fallback");
    h.win.webContents.executeJavaScript.mockResolvedValueOnce("fallback");
    h.win.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "http://127.0.0.1:4400/api/file?path=/tmp/inline.png",
        x: 16,
        y: 32,
      },
    );
    const httpMenu = getLastTemplate();
    expect(httpMenu.map((item) => item.id)).toEqual([
      "copy-image",
      "copy-image-address",
      "save-image",
    ]);

    // Triggering callbacks from the superseded expiredMenu must NOT invoke executeJavaScript, old coords, or old URL.
    expiredMenu[0]!.click!();
    expiredMenu[2]!.click!();
    await flushAsyncMenuWork();
    expect(h.win.webContents.executeJavaScript).toHaveBeenCalledTimes(4);
    expect(h.win.webContents.copyImageAt).not.toHaveBeenCalled();
    expect(h.win.webContents.downloadURL).not.toHaveBeenCalled();

    httpMenu[0]!.click!();
    httpMenu[2]!.click!();
    await vi.waitFor(() => {
      expect(h.win.webContents.copyImageAt).toHaveBeenCalledWith(16, 32);
      expect(h.win.webContents.downloadURL).toHaveBeenCalledWith(
        "http://127.0.0.1:4400/api/file?path=/tmp/inline.png",
      );
    });
    expect(h.win.webContents.copyImageAt).toHaveBeenCalledTimes(1);
    expect(h.win.webContents.downloadURL).toHaveBeenCalledTimes(1);

    // 3. Cross-origin image or embedded onboarding page omits save-image while keeping copy-image.
    h.win.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "https://external.example.com/banner.png",
        x: 10,
        y: 10,
      },
    );
    expect(getLastTemplate().map((item) => item.id)).toEqual(["copy-image", "copy-image-address"]);

    h.setPage({ kind: "onboarding" });
    h.win.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "data:image/png;base64,iVBORw0KGgo=",
        x: 10,
        y: 10,
      },
    );
    expect(getLastTemplate().map((item) => item.id)).toEqual(["copy-image"]);

    // 4. Session window also enables save-image for its own origin.
    h.setPage({ kind: "web" });
    h.sessionWindows.open(HOME_LOGIN, "/?session=img-ctx", "Image Session");
    const sessionWin = electronMockState.windows.at(-1)!;
    sessionWin.webContents.emit(
      "context-menu",
      {},
      {
        isEditable: false,
        selectionText: "",
        linkURL: "",
        mediaType: "image",
        srcURL: "blob:http://127.0.0.1:4400/session-img",
        x: 50,
        y: 60,
      },
    );
    expect(getLastTemplate().map((item) => item.id)).toEqual(["copy-image", "save-image"]);
  });

  it("hardens PreviewWindowManager with center, will-redirect blocking, and zoom shortcuts", () => {
    const preview = new PreviewWindowManager({
      userAgent: "CodexHostShell/0.57.0",
      getLocale: () => "zh-CN",
    });
    const mediaUrl = "http://127.0.0.1:4400/api/file?path=/tmp/shot.png";
    expect(preview.open(mediaUrl, HOME_LOGIN)).toBe(true);

    const win = electronMockState.windows[0]!;
    expect(win.options.center).toBe(true);

    // Unauthorized redirect is blocked without opening external browser
    const blockedRedirect = {
      preventDefault: vi.fn(),
      url: "https://evil.example.com/steal",
      isMainFrame: true,
    };
    win.webContents.emit(
      "will-redirect",
      blockedRedirect,
      "https://evil.example.com/steal",
      false,
      true,
    );
    expect(blockedRedirect.preventDefault).toHaveBeenCalledTimes(1);
    expect(electronMockState.openExternal).not.toHaveBeenCalled();

    // Same allowed URL redirect passes
    const allowedRedirect = { preventDefault: vi.fn(), url: mediaUrl, isMainFrame: true };
    win.webContents.emit("will-redirect", allowedRedirect, mediaUrl, false, true);
    expect(allowedRedirect.preventDefault).not.toHaveBeenCalled();

    // Zoom shortcuts Cmd/Ctrl + / - / 0
    expect(
      resolvePreviewZoomShortcut(
        { type: "keyDown", key: "+", code: "Equal", meta: true, control: false, alt: false },
        100,
        "darwin",
      ),
    ).toBe(110);
    expect(
      resolvePreviewZoomShortcut(
        { type: "keyDown", key: "-", code: "Minus", meta: false, control: true, alt: false },
        100,
        "linux",
      ),
    ).toBe(90);
    expect(
      resolvePreviewZoomShortcut(
        { type: "keyDown", key: "0", code: "Digit0", meta: true, control: false, alt: false },
        150,
        "darwin",
      ),
    ).toBe(100);

    const zoomEvent = { preventDefault: vi.fn() };
    win.webContents.emit("before-input-event", zoomEvent, {
      type: "keyDown",
      key: "+",
      code: "Equal",
      meta: process.platform === "darwin",
      control: process.platform !== "darwin",
      alt: false,
    });
    expect(zoomEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(win.webContents.setZoomFactor).toHaveBeenCalledWith(1.1);
  });

  it("isolates preview window zoom mode per webContents so main window on the same origin is unaffected", () => {
    const h = createHarness();
    const preview = new PreviewWindowManager({
      userAgent: "CodexHostShell/0.57.0",
      getLocale: () => "zh-CN",
    });
    const mediaUrl = "http://127.0.0.1:4400/api/file?path=/tmp/shot.png";
    expect(preview.open(mediaUrl, HOME_LOGIN)).toBe(true);

    const previewWin = electronMockState.windows.at(-1)!;
    expect(previewWin.webContents.setZoomMode).toHaveBeenCalledWith("isolated");
    expect(h.win.webContents.setZoomMode).not.toHaveBeenCalled();

    h.win.webContents.setZoomFactor.mockClear();
    const zoomEvent = { preventDefault: vi.fn() };
    previewWin.webContents.emit("before-input-event", zoomEvent, {
      type: "keyDown",
      key: "+",
      code: "Equal",
      meta: process.platform === "darwin",
      control: process.platform !== "darwin",
      alt: false,
    });
    expect(previewWin.webContents.setZoomFactor).toHaveBeenCalledWith(1.1);
    expect(h.win.webContents.setZoomFactor).not.toHaveBeenCalled();
  });

  it("updates nativeTheme from session windows, checks macOS occlusion for session visibility, and captures fullscreen/maximize state", () => {
    electronMockState.nativeThemeState.shouldUseDarkColors = true;
    const windowStateCapture = vi.fn();
    const windowStateRestore = vi.fn(() => ({ maximized: true, fullscreen: false }));
    const occlusionIsOccluded = vi.fn(() => true);

    const mainWindow = new MainWindowController({
      preloadPath: "/preload/main-preload.cjs",
      userAgent: "CodexHostShell/0.57.0",
      platform: "linux",
      windowState: {
        restore: windowStateRestore,
        capture: windowStateCapture,
        flush: vi.fn(),
        setShown: vi.fn(),
        getState: vi.fn(() => ({})),
        queue: vi.fn(),
      } as unknown as WindowStateStore,
      visibility: new WindowVisibilityTracker(false),
      occlusion: { isOccluded: occlusionIsOccluded, observe: () => () => {} },
      getPage: () => ({ kind: "web" }),
      getHomeLogin: () => HOME_LOGIN,
      getActiveOrigin: () => null,
      getPendingOrigin: () => null,
      getZoomFactor: () => 1,
      isStopping: () => false,
      onNavigationCommitted: vi.fn(),
      onPendingSwitchFailed: vi.fn(),
      onRenderProcessGone: vi.fn(),
      onCloseRequested: vi.fn(),
      onDestroyed: vi.fn(),
      onOpenPreviewWindow: vi.fn(),
    });

    const mainWin = mainWindow.create(HOME_PAGE_URL) as unknown as FakeBrowserWindow;
    expect(mainWin.options.backgroundColor).toBe("#151517");
    // Deferred maximize is not called until applyPendingWindowMode()
    expect(mainWin.maximize).not.toHaveBeenCalled();
    mainWindow.applyPendingWindowMode();
    expect(mainWin.maximize).toHaveBeenCalledTimes(1);

    for (const ev of ["enter-full-screen", "leave-full-screen", "maximize", "unmaximize"]) {
      mainWin.emit(ev);
    }
    expect(windowStateCapture).toHaveBeenCalledTimes(4);

    const sessionWindows = new SessionWindowManager({
      preloadPath: "/preload/main-preload.cjs",
      userAgent: "CodexHostShell/0.57.0",
      platform: "darwin",
      getHomeLogin: () => HOME_LOGIN,
      getZoomFactor: () => 1,
      openPreviewWindow: vi.fn(),
      onShortcutRelease: vi.fn(),
    });
    sessionWindows.open(HOME_LOGIN, "/?session=s-occ", "Session");
    const sessionWin = electronMockState.windows[1]!;
    expect(sessionWindows.getOriginByWebContentsId(sessionWin.webContents.id)).toBe(HOME_LOGIN);

    const ipc = createShellIpcHandlers({
      canonicalDataDir: "/tmp/codexhost-test",
      version: "0.57.0",
      bootId: "boot-1",
      homeOriginNonce: "nonce-1",
      launcher: {} as never,
      processIdentity: {} as never,
      zoom: {} as never,
      visibility: new WindowVisibilityTracker(false),
      recovery: { clearTripped: vi.fn(), reset: vi.fn() } as never,
      mainWindow,
      sessionWindows,
      sidebar: { closeAll: vi.fn() } as never,
      cookieImport: {} as never,
      downloads: {} as never,
      notifications: {} as never,
      trayAndMenu: { setShortcutRecording: vi.fn(), showPageMenu: vi.fn() } as never,
      menuBarIcon: { getState: () => ({ visible: true, revision: 0 }), getVisible: () => true },
      setMenuBarIconVisible: (visible: boolean) => ({ visible, revision: 1 }),
      occlusion: { isOccluded: occlusionIsOccluded, observe: () => () => {} },
      platform: "darwin",
      supportsNativeDownloads: true,
      supportsSidebarBrowser: true,
      sidebarBrowserVersion: 1,
      allowForeground: () => false,
      listSystemFonts: async () => [],
      getPage: () => ({ kind: "web" }),
      setPage: vi.fn(),
      getHomeLogin: () => HOME_LOGIN,
      getActiveOrigin: () => null,
      setActiveOrigin: vi.fn(),
      setPendingSwitch: vi.fn(),
      beginHostSwitch: vi.fn() as never,
      setPendingRoute: vi.fn(),
      getHomeMeta: () => ({ nodeId: null, name: null, platform: null }),
      getHostRouteRevision: () => 0,
      takeHostRouteFallback: () => null,
      setMemoryDraft: vi.fn(),
      setActiveDownloads: vi.fn(),
      setActiveSidebarTab: vi.fn(),
      setNotificationFlags: vi.fn(),
      getNotificationsEnabled: () => false,
      beginWeb: vi.fn(),
      navigateMain: vi.fn(),
      setMainVisible: vi.fn(),
      applyZoom: vi.fn(),
    });

    const sessionCaller = ipc.resolveCaller(sessionWin.webContents.id, HOME_PAGE_URL)!;
    ipc.windowSetTheme(sessionCaller, "dark");
    expect(electronMockState.nativeThemeState.themeSource).toBe("dark");

    expect(ipc.windowVisibilityGet(sessionCaller)).toEqual({
      hidden: true,
      focused: false,
      revision: 0,
    });
    expect(occlusionIsOccluded).toHaveBeenCalledTimes(1);
  });

  it("tracks authoritative BrowserWindow focus/blur/show/hide/minimize/occlusion transitions and syncs on window_visibility_get", () => {
    vi.useFakeTimers();
    try {
      let occluded = false;
      const occlusionObserver: { notify: ((next: boolean) => void) | null } = { notify: null };
      const visibility = new WindowVisibilityTracker(true);

      const mainWindow = new MainWindowController({
        preloadPath: "/preload/main-preload.cjs",
        userAgent: "CodexHostShell/0.57.0",
        platform: "darwin",
        windowState: {
          restore: vi.fn(),
          capture: vi.fn(),
          flush: vi.fn(),
          setShown: vi.fn(),
          getState: vi.fn(() => ({})),
          queue: vi.fn(),
        } as unknown as WindowStateStore,
        visibility,
        occlusion: {
          isOccluded: () => occluded,
          observe: (_handle, cb) => {
            occlusionObserver.notify = cb;
            return () => {
              occlusionObserver.notify = null;
            };
          },
        },
        getPage: () => ({ kind: "web" }),
        getHomeLogin: () => HOME_LOGIN,
        getActiveOrigin: () => null,
        getPendingOrigin: () => null,
        getZoomFactor: () => 1,
        isStopping: () => false,
        onNavigationCommitted: vi.fn(),
        onPendingSwitchFailed: vi.fn(),
        onRenderProcessGone: vi.fn(),
        onCloseRequested: vi.fn(),
        onDestroyed: vi.fn(),
        onOpenPreviewWindow: vi.fn(),
      });

      const win = mainWindow.create(HOME_PAGE_URL) as unknown as FakeBrowserWindow;
      win.webContents.url = HOME_PAGE_URL;
      const ipc = createShellIpcHandlers({
        canonicalDataDir: "/tmp/codexhost-test",
        version: "0.57.0",
        bootId: "boot-1",
        homeOriginNonce: "nonce-1",
        launcher: {} as never,
        processIdentity: {} as never,
        zoom: {} as never,
        visibility,
        recovery: { clearTripped: vi.fn(), reset: vi.fn() } as never,
        mainWindow,
        sessionWindows: new SessionWindowManager({
          preloadPath: "/preload/main-preload.cjs",
          userAgent: "CodexHostShell/0.57.0",
          platform: "darwin",
          getHomeLogin: () => HOME_LOGIN,
          getZoomFactor: () => 1,
          openPreviewWindow: vi.fn(),
          onShortcutRelease: vi.fn(),
        }),
        sidebar: { closeAll: vi.fn() } as never,
        cookieImport: {} as never,
        downloads: {} as never,
        notifications: {} as never,
        trayAndMenu: { setShortcutRecording: vi.fn(), showPageMenu: vi.fn() } as never,
        menuBarIcon: { getState: () => ({ visible: true, revision: 0 }), getVisible: () => true },
        setMenuBarIconVisible: (visible: boolean) => ({ visible, revision: 1 }),
        occlusion: { isOccluded: () => occluded, observe: () => () => {} },
        platform: "darwin",
        supportsNativeDownloads: true,
        supportsSidebarBrowser: true,
        sidebarBrowserVersion: 1,
        allowForeground: () => false,
        listSystemFonts: async () => [],
        getPage: () => ({ kind: "web" }),
        setPage: vi.fn(),
        getHomeLogin: () => HOME_LOGIN,
        getActiveOrigin: () => null,
        setActiveOrigin: vi.fn(),
        setPendingSwitch: vi.fn(),
        beginHostSwitch: vi.fn() as never,
        setPendingRoute: vi.fn(),
        getHomeMeta: () => ({ nodeId: null, name: null, platform: null }),
        getHostRouteRevision: () => 0,
        takeHostRouteFallback: () => null,
        setMemoryDraft: vi.fn(),
        setActiveDownloads: vi.fn(),
        setActiveSidebarTab: vi.fn(),
        setNotificationFlags: vi.fn(),
        getNotificationsEnabled: () => false,
        beginWeb: vi.fn(),
        navigateMain: vi.fn(),
        setMainVisible: vi.fn(),
        applyZoom: vi.fn(),
      });
      const mainCaller = ipc.resolveCaller(win.webContents.id, HOME_PAGE_URL)!;

      // Initial pull reflects live BrowserWindow state (visible & focused)
      expect(ipc.windowVisibilityGet(mainCaller)).toEqual({
        hidden: false,
        focused: true,
        revision: 1,
      });

      const visibilityEvents = () =>
        win.webContents.sentEvents
          .filter((ev) => ev.channel === SHELL_EVENT_CHANNEL)
          .map((ev) => ev.payload);

      // Blur while still visible immediately emits focused: false
      win.focused = false;
      win.emit("blur");
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: false,
        focused: false,
        revision: 2,
      });

      // Reload pull while unfocused returns exact unfocused state
      expect(ipc.windowVisibilityGet(mainCaller)).toEqual({
        hidden: false,
        focused: false,
        revision: 2,
      });

      // Delayed occlusion after blur reconciles to hidden: true, focused: false
      occluded = true;
      vi.advanceTimersByTime(150);
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: true,
        focused: false,
        revision: 3,
      });

      // Un-occluding while still unfocused returns to visible unfocused
      occluded = false;
      occlusionObserver.notify?.(false);
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: false,
        focused: false,
        revision: 4,
      });

      // Focus restores focused: true
      win.focused = true;
      win.emit("focus");
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: false,
        focused: true,
        revision: 5,
      });

      // Hide and show events keep hidden/focused accurate
      win.visible = false;
      win.focused = false;
      win.emit("hide");
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: true,
        focused: false,
        revision: 6,
      });

      win.visible = true;
      win.focused = false;
      win.emit("show");
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: false,
        focused: false,
        revision: 7,
      });

      // Minimize reconciles to hidden: true, focused: false
      win.minimized = true;
      win.emit("minimize");
      vi.advanceTimersByTime(1);
      expect(visibilityEvents().at(-1)).toEqual({
        type: "window-hidden",
        hidden: true,
        focused: false,
        revision: 8,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
