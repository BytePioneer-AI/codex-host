import type { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ENV_LAUNCHER_EXECUTABLE, WEB_READY_FILE } from "../../src/shared/contracts.js";

interface FakeSession {
  cookies: { get: ReturnType<typeof vi.fn> };
  setPermissionRequestHandler: ReturnType<typeof vi.fn>;
  setPermissionCheckHandler: ReturnType<typeof vi.fn>;
}

interface FakeWebContents extends EventEmitter {
  readonly id: number;
  readonly session: FakeSession;
  url: string;
  osPid: number;
  destroyed: boolean;
  getURL(): string;
  getOSProcessId(): number;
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
  show: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  minimize: ReturnType<typeof vi.fn>;
  maximize: ReturnType<typeof vi.fn>;
  unmaximize: ReturnType<typeof vi.fn>;
  setFullScreen: ReturnType<typeof vi.fn>;
  setPosition: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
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
  let locale = "zh-CN";
  const windows: FakeBrowserWindow[] = [];
  const ipcHandlers = new Map<string, (event: unknown, args: unknown) => unknown>();
  const appEmitter = new NodeEventEmitter();

  const createSession = (): FakeSession => ({
    cookies: { get: vi.fn(async () => []) },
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
      const id = nextWcId++;
      const wc = new NodeEventEmitter() as FakeWebContents;
      Object.assign(wc, {
        id,
        session: defaultSession,
        url: "",
        osPid: 7000 + id,
        destroyed: false,
        getURL: () => wc.url,
        getOSProcessId: () => wc.osPid,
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
    whenReady: vi.fn(() => Promise.resolve()),
    getLocale: vi.fn(() => locale),
    getAppMetrics: vi.fn(() => []),
    setActivationPolicy: vi.fn(),
    exit: vi.fn(),
    quit: vi.fn(),
  });

  const ipcMain = {
    handle: vi.fn((channel: string, handler: (event: unknown, args: unknown) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  };

  return {
    app,
    ipcMain,
    MockBrowserWindow,
    windows,
    ipcHandlers,
    setLocale(next: string) {
      locale = next;
    },
    reset() {
      nextWcId = 1;
      locale = "zh-CN";
      windows.length = 0;
      ipcHandlers.clear();
      appEmitter.removeAllListeners();
      defaultSession = createSession();
    },
  };
});

vi.mock("electron", () => ({
  app: mockEnv.app,
  BrowserWindow: mockEnv.MockBrowserWindow,
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  clipboard: { writeText: vi.fn() },
  dialog: {
    showMessageBox: vi.fn(async () => ({ response: 0 })),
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
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock("../../src/main/native/index.js", () => ({
  createNativeCapabilities: () => ({
    sidebar: {
      ensure: vi.fn(async () => {}),
      navigate: vi.fn(async () => {}),
      setBounds: vi.fn(async () => {}),
      navAction: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      closeAll: vi.fn(),
      setZoomFactor: vi.fn(),
      hasActiveTab: () => false,
    },
    downloads: {
      start: vi.fn(async () => {}),
      cancel: vi.fn(() => false),
      reveal: vi.fn(async () => {}),
      cancelAll: vi.fn(),
      hasActiveDownloads: () => false,
    },
    notifications: {
      getState: vi.fn(async () => ({
        enabled: false,
        permission: "granted" as const,
        mode: "banner" as const,
        badgeSupported: true,
      })),
      requestPermission: vi.fn(async () => "granted" as const),
      setEnabled: vi.fn(async () => false),
      setMode: vi.fn(async () => "banner" as const),
      setBadgeCount: vi.fn(async () => true),
      send: vi.fn(async () => true),
      openSettings: vi.fn(async () => {}),
      takePendingClick: vi.fn(() => null),
      dispose: vi.fn(),
    },
    trayMenu: {
      ensureTray: vi.fn(),
      setTrayVisible: vi.fn(),
      updateTrayMenu: vi.fn(),
      setBadgeCount: vi.fn(),
      setShortcutRecording: vi.fn(),
      showPageMenu: vi.fn(),
      syncBadgeAfterWindowShow: vi.fn(),
      dispose: vi.fn(),
    },
    occlusion: { isOccluded: vi.fn(() => false), observe: vi.fn(() => () => {}) },
    listSystemFonts: vi.fn(async () => []),
    dispose: vi.fn(),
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
import { LauncherBridge } from "../../src/main/core/launcher-bridge.js";
import {
  PreviewWindowManager,
  isValidPreviewRecoveryUrl,
} from "../../src/main/core/preview-window.js";
import {
  CRASH_LOOP_ERROR_MESSAGE,
  CRASH_RETRY_SENTINEL_URL,
  CrashCircuitBreaker,
  OOM_CRASH_LOOP_ERROR_MESSAGE,
  OOM_CRASH_LOOP_ERROR_MESSAGE_ZH,
  WebContentRecovery,
  buildCrashRecoveryHtmlDataUrl,
} from "../../src/main/core/recovery.js";
import { SessionWindowManager } from "../../src/main/core/session-window.js";
import {
  extractSafeNavigationErrorCode,
  formatRecoveryNavigationErrorLine,
  logRecoveryNavigationError,
  sanitizeDiagnosticUrl,
  startupLogPath,
  type RenderProcessGoneDiagnosticInput,
} from "../../src/main/core/startup-log.js";
import { startDesktopShell } from "../../src/main/index.js";

const tempDirs: string[] = [];
const openServers: net.Server[] = [];
const startedApps: Array<{ cleanupSync?: () => void }> = [];
const savedArgv = [...process.argv];
const savedLauncherEnv = process.env[ENV_LAUNCHER_EXECUTABLE];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-recovery-"));
  tempDirs.push(dir);
  return dir;
}

async function startLoopbackServer(): Promise<number> {
  const server = net.createServer();
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as net.AddressInfo).port;
}

function readDiagnosticLog(dataDir: string): Array<Record<string, unknown>> {
  const logFile = startupLogPath(dataDir, process.pid);
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  mockEnv.reset();
  vi.spyOn(LauncherBridge.prototype, "run").mockResolvedValue();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const appInstance of startedApps.splice(0)) {
    try {
      (appInstance as unknown as { cleanupSync(): void }).cleanupSync();
    } catch {}
  }
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  process.argv = [...savedArgv];
  if (savedLauncherEnv === undefined) delete process.env[ENV_LAUNCHER_EXECUTABLE];
  else process.env[ENV_LAUNCHER_EXECUTABLE] = savedLauncherEnv;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CrashCircuitBreaker and OOM-specific error copy", () => {
  it("distinguishes oom / memory-eviction from generic crashes in bilingual error messages", () => {
    const oomBreakerEn = new WebContentRecovery();
    const oomBreakerZh = new WebContentRecovery();
    const genericBreaker = new WebContentRecovery();
    const login = "http://127.0.0.1:4400/?token=secret";
    const t0 = 1_000;

    for (let i = 0; i < 3; i += 1) {
      oomBreakerEn.decide({ kind: "web" }, login, null, login, t0 + i * 1000, {
        reason: "oom",
        locale: "en-US",
      });
      oomBreakerZh.decide({ kind: "web" }, login, null, login, t0 + i * 1000, {
        reason: "memory-eviction",
        locale: "zh-CN",
      });
      genericBreaker.decide({ kind: "web" }, login, null, login, t0 + i * 1000, {
        reason: "crashed",
      });
    }

    expect(
      oomBreakerEn.decide({ kind: "web" }, login, null, login, t0 + 4000, {
        reason: "oom",
        locale: "en-US",
      }),
    ).toEqual({
      type: "trip_circuit_breaker",
      message: OOM_CRASH_LOOP_ERROR_MESSAGE,
    });
    expect(
      oomBreakerZh.decide({ kind: "web" }, login, null, login, t0 + 4000, {
        reason: "memory-eviction",
        locale: "zh-CN",
      }),
    ).toEqual({
      type: "trip_circuit_breaker",
      message: OOM_CRASH_LOOP_ERROR_MESSAGE_ZH,
    });
    expect(
      genericBreaker.decide({ kind: "web" }, login, null, login, t0 + 4000, {
        reason: "crashed",
      }),
    ).toEqual({
      type: "trip_circuit_breaker",
      message: CRASH_LOOP_ERROR_MESSAGE,
    });

    // Independent breakers do not share state
    const a = new CrashCircuitBreaker();
    const b = new CrashCircuitBreaker();
    for (let i = 0; i < 4; i += 1) a.recordCrash(t0 + i * 1000);
    expect(a.isTripped()).toBe(true);
    expect(b.isTripped()).toBe(false);
    expect(b.recordCrash(t0 + 5000).type).toBe("recover");

    // Static error page data URL has strict CSP, zero scripts, and localized OOM message
    const dataUrl = buildCrashRecoveryHtmlDataUrl({
      windowKind: "preview",
      reason: "memory-eviction",
      locale: "zh-CN",
      allowRetry: true,
    });
    const html = decodeURIComponent(dataUrl.slice("data:text/html;charset=utf-8,".length));
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("渲染进程内存耗尽");
    expect(html).toContain(CRASH_RETRY_SENTINEL_URL);
    expect(html).not.toContain("<script");
  });
});

describe("main window render-process-gone and app child-process-gone", () => {
  it("records sanitized OOM diagnostics (no token/query), trips into OOM error state, and logs child-process-gone", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startLoopbackServer();
    const loginUrl = `http://127.0.0.1:${port}/?token=super-secret-token&session=s1`;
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

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    // clean-exit does not reload or consume recovery budget
    mainWin.loadURL.mockClear();
    mainWin.webContents.reload.mockClear();
    mainWin.webContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
    expect(mainWin.loadURL).not.toHaveBeenCalled();
    expect(mainWin.webContents.reload).not.toHaveBeenCalled();

    // 3 OOM crashes auto-recover via controlled loadURL; 4th trips into loading error page with localized OOM copy
    for (let i = 0; i < 3; i += 1) {
      mainWin.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    }
    expect(mainWin.loadURL).toHaveBeenCalledTimes(3);
    expect(mainWin.loadURL).toHaveBeenLastCalledWith(loginUrl);
    expect(mainWin.webContents.reload).not.toHaveBeenCalled();

    mainWin.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    expect(mainWin.loadedUrls.at(-1)).toContain("codexhost-app://localhost/loading.html");
    expect(mainWin.loadedUrls.at(-1)).toContain("status=error");

    const getStateHandler = mockEnv.ipcHandlers.get(`${IPC_CMD_PREFIX}get_state`)!;
    const state = (await getStateHandler(
      {
        sender: mainWin.webContents,
        senderFrame: { url: "codexhost-app://localhost/loading.html?status=error" },
      },
      {},
    )) as { status: string; message?: string };
    expect(state.status).toBe("error");
    expect(state.message).toBe(OOM_CRASH_LOOP_ERROR_MESSAGE_ZH);

    // Emit child-process-gone for GPU and Network Utility processes
    mockEnv.app.emit(
      "child-process-gone",
      {},
      {
        type: "GPU",
        reason: "crashed",
        exitCode: 11,
        serviceName: "viz.mojom.GpuService",
      },
    );
    mockEnv.app.emit(
      "child-process-gone",
      {},
      {
        type: "Utility",
        reason: "oom",
        exitCode: 137,
        serviceName: "network.mojom.NetworkService /Users/alice/private?token=leak",
      },
    );

    const entries = readDiagnosticLog(dataDir);
    const mainCrashes = entries.filter(
      (e) => e.kind === "render-process-gone" && e.windowKind === "main",
    );
    expect(mainCrashes.length).toBeGreaterThanOrEqual(4);
    expect(mainCrashes.at(-1)).toMatchObject({
      windowKind: "main",
      reason: "oom",
      exitCode: 137,
      pid: mainWin.webContents.osPid,
      action: "trip_circuit_breaker",
      url: `http://127.0.0.1:${port}`,
    });

    const childCrashes = entries.filter((e) => e.kind === "child-process-gone");
    expect(childCrashes).toHaveLength(2);
    expect(childCrashes[0]).toMatchObject({
      type: "GPU",
      reason: "crashed",
      exitCode: 11,
      serviceName: "viz.mojom.GpuService",
    });
    expect(childCrashes[1]).toMatchObject({
      type: "Utility",
      reason: "oom",
      exitCode: 137,
    });

    // No tokens, query params, or private paths anywhere in the log file
    const rawLog = fs.readFileSync(startupLogPath(dataDir, process.pid), "utf8");
    expect(rawLog).not.toContain("super-secret-token");
    expect(rawLog).not.toContain("session=s1");
    expect(rawLog).not.toContain("/Users/alice/private");
    expect(rawLog).not.toContain("token=leak");
  });
});

describe("SessionWindowManager and PreviewWindowManager crash recovery", () => {
  it("gives each session window an independent breaker, preserves remote origin, supports Retry, and skips closed windows", () => {
    const homeLogin = "http://127.0.0.1:4400/?token=home-secret";
    const remoteOrigin = "https://remote-peer.example.com/";
    const diagnostics: RenderProcessGoneDiagnosticInput[] = [];
    let nowMs = 50_000;

    const mgr = new SessionWindowManager({
      preloadPath: "/preload/main-preload.cjs",
      userAgent: "CodexHostShell/0.57.0",
      platform: "darwin",
      getLocale: () => "zh-CN",
      getHomeLogin: () => homeLogin,
      getZoomFactor: () => 1,
      openPreviewWindow: vi.fn(),
      onShortcutRelease: vi.fn(),
      onRenderProcessGone: (event) => diagnostics.push(event),
      now: () => nowMs,
    });

    mgr.open(remoteOrigin, "/?session=remote-1", "Remote 1");
    mgr.open(homeLogin, "/?session=home-2", "Home 2");

    const remoteWin = mockEnv.windows[0]!;
    const homeWin = mockEnv.windows[1]!;

    // 3 crashes on remote session window recover ONLY remote session via controlled loadURL (never homeLogin)
    remoteWin.loadURL.mockClear();
    homeWin.loadURL.mockClear();
    for (let i = 0; i < 3; i += 1) {
      nowMs += 1_000;
      remoteWin.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    }
    expect(remoteWin.loadURL).toHaveBeenCalledTimes(3);
    expect(remoteWin.loadURL).toHaveBeenLastCalledWith(
      "https://remote-peer.example.com/?session=remote-1",
    );
    expect(remoteWin.webContents.reload).not.toHaveBeenCalled();
    expect(remoteWin.loadedUrls).not.toContain(homeLogin);

    // 4th crash trips remoteWin's breaker into static OOM error page
    nowMs += 1_000;
    remoteWin.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    expect(remoteWin.loadedUrls.at(-1)!.startsWith("data:text/html;charset=utf-8,")).toBe(true);

    // homeWin's independent breaker still recovers cleanly via controlled loadURL
    homeWin.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    expect(homeWin.loadURL).toHaveBeenCalledTimes(1);
    expect(homeWin.webContents.reload).not.toHaveBeenCalled();

    // Clicking Retry on remoteWin resets breaker and navigates back to remote session URL
    const retryEvent = { preventDefault: vi.fn() };
    remoteWin.webContents.emit("will-navigate", retryEvent, CRASH_RETRY_SENTINEL_URL);
    expect(retryEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(remoteWin.loadedUrls.at(-1)).toBe("https://remote-peer.example.com/?session=remote-1");

    // Closing homeWin prevents any late render-process-gone from reloading it
    homeWin.emit("close");
    homeWin.loadURL.mockClear();
    homeWin.webContents.reload.mockClear();
    const loadsBeforeCloseCrash = homeWin.loadedUrls.length;
    homeWin.webContents.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 });
    expect(homeWin.loadURL).not.toHaveBeenCalled();
    expect(homeWin.webContents.reload).not.toHaveBeenCalled();
    expect(homeWin.loadedUrls).toHaveLength(loadsBeforeCloseCrash);
    expect(diagnostics.at(-1)).toMatchObject({
      windowKind: "session",
      action: "ignored-closed",
    });

    mgr.closeAll();
  });

  it("re-validates preview window URLs on crash recovery, isolates breakers, sanitizes private paths, and never reloads closed windows", () => {
    const homeLogin = "http://127.0.0.1:4400/?token=preview-secret";
    const validMedia = "http://127.0.0.1:4400/api/file?path=/Users/alice/secret/photo.png";
    const invalidCrossOrigin = "https://evil.example.com/api/file?path=/etc/passwd";

    expect(isValidPreviewRecoveryUrl(validMedia, validMedia, homeLogin)).toBe(true);
    expect(isValidPreviewRecoveryUrl(invalidCrossOrigin, invalidCrossOrigin, homeLogin)).toBe(
      false,
    );
    expect(
      isValidPreviewRecoveryUrl(
        "codexhost-app://localhost/loading.html",
        "codexhost-app://localhost/loading.html",
        homeLogin,
      ),
    ).toBe(false);
    expect(isValidPreviewRecoveryUrl("file:///etc/passwd", "file:///etc/passwd", null)).toBe(false);

    const diagnostics: RenderProcessGoneDiagnosticInput[] = [];
    let nowMs = 80_000;
    const mgr = new PreviewWindowManager({
      userAgent: "CodexHostShell/0.57.0",
      getLocale: () => "en-US",
      onRenderProcessGone: (event) => diagnostics.push(event),
      now: () => nowMs,
    });

    expect(mgr.open(validMedia, homeLogin)).toBe(true);
    expect(mgr.open(invalidCrossOrigin, homeLogin)).toBe(true);

    const validWin = mockEnv.windows[0]!;
    const invalidWin = mockEnv.windows[1]!;

    // 3 crashes on valid preview window reload validMedia
    for (let i = 0; i < 3; i += 1) {
      nowMs += 1_000;
      validWin.webContents.emit(
        "render-process-gone",
        {},
        { reason: "memory-eviction", exitCode: 137 },
      );
      expect(validWin.loadedUrls.at(-1)).toBe(validMedia);
    }

    // 4th crash trips into zero-JS static error page with Retry sentinel
    nowMs += 1_000;
    validWin.webContents.emit(
      "render-process-gone",
      {},
      { reason: "memory-eviction", exitCode: 137 },
    );
    const errorUrl = validWin.loadedUrls.at(-1)!;
    expect(errorUrl.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    const decoded = decodeURIComponent(errorUrl.slice("data:text/html;charset=utf-8,".length));
    expect(decoded).toContain("Renderer out of memory");
    expect(decoded).not.toContain("/Users/alice/secret");
    expect(decoded).not.toContain("<script");

    // Retry sentinel resets breaker and reloads validMedia
    const retryEvent = { preventDefault: vi.fn() };
    validWin.webContents.emit("will-navigate", retryEvent, CRASH_RETRY_SENTINEL_URL);
    expect(retryEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(validWin.loadedUrls.at(-1)).toBe(validMedia);

    // Invalid cross-origin preview URL is rejected on recovery re-validation
    const invalidLoadsBefore = invalidWin.loadedUrls.length;
    invalidWin.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    expect(invalidWin.loadedUrls.length).toBe(invalidLoadsBefore + 1);
    expect(invalidWin.loadedUrls.at(-1)!.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    expect(diagnostics.at(-1)?.action).toBe("blocked-invalid-url");

    // Closing validWin prevents reload on late render-process-gone
    validWin.emit("close");
    const loadsBeforeClose = validWin.loadedUrls.length;
    validWin.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    expect(validWin.loadedUrls).toHaveLength(loadsBeforeClose);
    expect(diagnostics.at(-1)?.action).toBe("ignored-closed");

    mgr.closeAll();
  });
});

function createRealisticElectronLoadError(
  code = "ERR_CONNECTION_REFUSED",
  errno = -102,
): Error & { code: string; errno: number; url: string } {
  const secretUrl = "https://user:pass@host.example.com:8443/secret-token/foo?token=xyz";
  const err = new Error(
    `${code} (${errno}) loading '${secretUrl}' while reading /Users/alice/private/doc.pdf`,
  ) as Error & { code: string; errno: number; url: string };
  err.code = code;
  err.errno = errno;
  err.url = secretUrl;
  err.stack =
    `Error: ${err.message}\n` +
    `    at rejectAndCleanup (/Users/alice/private/doc.pdf:42:9)\n` +
    `    at loadURL (${secretUrl}:1:1)`;
  return err;
}

function assertConsoleErrorWhitelisted(spy: ReturnType<typeof vi.spyOn>): void {
  expect(spy).toHaveBeenCalled();
  for (const call of spy.mock.calls) {
    expect(call).toHaveLength(1);
    expect(typeof call[0]).toBe("string");
    const line = String(call[0]);
    expect(line).not.toContain("user:pass");
    expect(line).not.toContain("pass@");
    expect(line).not.toContain("secret-token");
    expect(line).not.toContain("token=xyz");
    expect(line).not.toContain("/Users/alice/private/doc.pdf");
    expect(line).not.toContain("rejectAndCleanup");
    expect(line).not.toContain("at loadURL");
  }
}

describe("P0-03: whitelisted recovery error logging and strict sanitizeDiagnosticUrl", () => {
  it("strips credentials, arbitrary paths, queries, and private file paths from diagnostic URLs", () => {
    expect(
      sanitizeDiagnosticUrl("https://user:pass@host.example.com:8443/secret-token/foo?token=xyz"),
    ).toBe("https://host.example.com:8443");
    expect(
      sanitizeDiagnosticUrl("http://127.0.0.1:4400/api/file?path=/Users/alice/private/doc.pdf"),
    ).toBe("http://127.0.0.1:4400");
    expect(sanitizeDiagnosticUrl("file:///Users/alice/private/doc.pdf")).toBe("file://<redacted>");
    expect(sanitizeDiagnosticUrl("data:text/html;charset=utf-8,<h1>secret</h1>")).toBe(
      "data:<redacted>",
    );
    expect(sanitizeDiagnosticUrl("about:blank")).toBe("about:blank");
    expect(sanitizeDiagnosticUrl("about:srcdoc?token=xyz")).toBe("about:<redacted>");
    expect(sanitizeDiagnosticUrl("codexhost-app://localhost/loading.html?status=error")).toBe(
      "codexhost-app://localhost/loading.html",
    );
    expect(sanitizeDiagnosticUrl("codexhost-app://localhost/secret-token/foo")).toBe(
      "codexhost-app://localhost",
    );
  });

  it("extracts whitelisted error codes and never leaks message, stack, credentials, or paths", () => {
    const err = createRealisticElectronLoadError();
    expect(extractSafeNavigationErrorCode(err)).toEqual({
      code: "ERR_CONNECTION_REFUSED",
      errno: -102,
    });
    expect(
      extractSafeNavigationErrorCode(
        new Error(
          "ERR_NAME_NOT_RESOLVED (-105) loading 'https://user:pass@host/secret-token/foo?token=xyz'",
        ),
      ),
    ).toEqual({
      code: "ERR_NAME_NOT_RESOLVED",
      errno: -105,
    });
    expect(
      extractSafeNavigationErrorCode({
        code: "https://user:pass@host/secret-token",
        message: "raw /Users/alice/private/doc.pdf",
      }),
    ).toEqual({
      code: "UNKNOWN_ERROR",
      errno: null,
    });

    const line = formatRecoveryNavigationErrorLine({
      windowType: "session",
      action: "retry",
      error: err,
      url: "https://user:pass@host.example.com:8443/secret-token/foo?token=xyz",
    });
    expect(line).toBe(
      "CodexHost: recovery navigation failed (windowType=session, action=retry, code=ERR_CONNECTION_REFUSED, errno=-102, origin=https://host.example.com:8443)",
    );

    const errorSpy = vi.mocked(console.error);
    errorSpy.mockClear();
    logRecoveryNavigationError({
      windowType: "preview",
      action: "auto-recover",
      error: err,
      url: "file:///Users/alice/private/doc.pdf",
    });
    assertConsoleErrorWhitelisted(errorSpy);
    expect(errorSpy).toHaveBeenCalledWith(
      "CodexHost: recovery navigation failed (windowType=preview, action=auto-recover, code=ERR_CONNECTION_REFUSED, errno=-102, origin=file://<redacted>)",
    );
  });
});

describe("P1-10: recovery and retry loadURL failure fallback without blank screens", () => {
  it("falls back to CSP error page on session auto-recover and retry failures, preserves retry target, ignores ERR_ABORTED/destroyed, and avoids error-page recursion", async () => {
    const errorSpy = vi.mocked(console.error);
    errorSpy.mockClear();
    const homeLogin = "http://127.0.0.1:4400/?token=home-secret";
    const remoteOrigin = "https://remote-peer.example.com/";
    const expectedTarget = "https://remote-peer.example.com/?session=s-recover";

    const mgr = new SessionWindowManager({
      preloadPath: "/preload/main-preload.cjs",
      userAgent: "CodexHostShell/0.57.0",
      platform: "darwin",
      getLocale: () => "zh-CN",
      getHomeLogin: () => homeLogin,
      getZoomFactor: () => 1,
      openPreviewWindow: vi.fn(),
      onShortcutRelease: vi.fn(),
      onRenderProcessGone: vi.fn(),
    });

    mgr.open(remoteOrigin, "/?session=s-recover", "Recover");
    const win = mockEnv.windows[0]!;

    // 1) Auto-recovery loadURL fails asynchronously on a valid current URL -> shows CSP error page & preserves retry target
    win.loadURL.mockImplementationOnce(async () => {
      throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
    });
    win.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    expect(win.webContents.reload).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(win.loadedUrls.at(-1)?.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    });
    const autoErrorHtml = decodeURIComponent(
      win.loadedUrls.at(-1)!.slice("data:text/html;charset=utf-8,".length),
    );
    expect(autoErrorHtml).toContain("default-src 'none'");
    expect(autoErrorHtml).toContain(CRASH_RETRY_SENTINEL_URL);
    expect(autoErrorHtml).not.toContain("<script");
    assertConsoleErrorWhitelisted(errorSpy);
    expect(errorSpy.mock.calls.at(-1)?.[0]).toContain(
      "windowType=session, action=auto-recover, code=ERR_CONNECTION_REFUSED, errno=-102, origin=https://remote-peer.example.com",
    );

    // 2) Manual Retry fails once -> falls back to CSP error page again and STILL preserves retry target
    const loadsBeforeRetry1 = win.loadedUrls.length;
    win.loadURL.mockImplementationOnce(async () => {
      throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
    });
    const retryEvent1 = { preventDefault: vi.fn() };
    win.webContents.emit("will-navigate", retryEvent1, CRASH_RETRY_SENTINEL_URL);
    expect(retryEvent1.preventDefault).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(win.loadedUrls.length).toBe(loadsBeforeRetry1 + 1);
      expect(win.loadedUrls.at(-1)?.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    });
    assertConsoleErrorWhitelisted(errorSpy);
    expect(errorSpy.mock.calls.at(-1)?.[0]).toContain("windowType=session, action=retry");

    // 3) Second manual Retry succeeds and restores the original remote session URL
    const retryEvent2 = { preventDefault: vi.fn() };
    win.webContents.emit("will-navigate", retryEvent2, CRASH_RETRY_SENTINEL_URL);
    expect(retryEvent2.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(win.loadedUrls.at(-1)).toBe(expectedTarget);
    });

    // 4) Superseded navigation / ERR_ABORTED (-3) must NOT overwrite the newer navigation with error page
    let rejectStale!: (err: unknown) => void;
    win.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStale = reject;
        }),
    );
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    // Newer allowed navigation supersedes the recovery attempt
    const newNavEvent = { preventDefault: vi.fn() };
    win.webContents.emit(
      "will-navigate",
      newNavEvent,
      "https://remote-peer.example.com/?session=newer",
    );
    const loadsBeforeAbort = win.loadedUrls.length;
    rejectStale(Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(win.loadedUrls.length).toBe(loadsBeforeAbort);

    // 5) Error page loadURL failing itself logs whitelisted error once and NEVER recurses
    errorSpy.mockClear();
    win.loadURL
      .mockImplementationOnce(async () => {
        throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
      })
      .mockImplementationOnce(async () => {
        throw createRealisticElectronLoadError("ERR_FAILED", -2);
      });
    const loadCallsBefore = win.loadURL.mock.calls.length;
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    await vi.waitFor(() => {
      expect(errorSpy.mock.calls.length).toBe(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(win.loadURL.mock.calls.length).toBe(loadCallsBefore + 2);
    assertConsoleErrorWhitelisted(errorSpy);
    expect(errorSpy.mock.calls[1]?.[0]).toContain(
      "windowType=session, action=load-error-page, code=ERR_FAILED, errno=-2, origin=data:<redacted>",
    );

    // 6) Destroyed window ignores late loadURL failure without attempting error page load
    let rejectAfterDestroy!: (err: unknown) => void;
    win.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAfterDestroy = reject;
        }),
    );
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    const loadCallsBeforeDestroy = win.loadURL.mock.calls.length;
    win.destroy();
    rejectAfterDestroy(createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(win.loadURL.mock.calls.length).toBe(loadCallsBeforeDestroy);

    mgr.closeAll();
  });

  it("falls back to CSP error page on preview auto-recover and retry failures, handles ERR_ABORTED/destroyed, and avoids error-page recursion", async () => {
    const errorSpy = vi.mocked(console.error);
    errorSpy.mockClear();
    const homeLogin = "http://127.0.0.1:4400/?token=preview-secret";
    const mediaUrl = "http://127.0.0.1:4400/api/file?path=/Users/alice/private/doc.pdf";

    const mgr = new PreviewWindowManager({
      userAgent: "CodexHostShell/0.57.0",
      getLocale: () => "en-US",
      onRenderProcessGone: vi.fn(),
    });

    expect(mgr.open(mediaUrl, homeLogin)).toBe(true);
    const win = mockEnv.windows[0]!;

    // 1) Auto-recovery loadURL fails -> shows zero-JS CSP error page & preserves retry target
    win.loadURL.mockImplementationOnce(async () => {
      throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
    });
    win.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });

    await vi.waitFor(() => {
      expect(win.loadedUrls.at(-1)?.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    });
    assertConsoleErrorWhitelisted(errorSpy);
    expect(errorSpy.mock.calls.at(-1)?.[0]).toContain(
      "windowType=preview, action=auto-recover, code=ERR_CONNECTION_REFUSED, errno=-102, origin=http://127.0.0.1:4400",
    );

    // 2) Manual Retry fails once -> stays on CSP error page, then second Retry succeeds
    const loadsBeforeRetry1 = win.loadedUrls.length;
    win.loadURL.mockImplementationOnce(async () => {
      throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
    });
    const retry1 = { preventDefault: vi.fn() };
    win.webContents.emit("will-navigate", retry1, CRASH_RETRY_SENTINEL_URL);
    await vi.waitFor(() => {
      expect(win.loadedUrls.length).toBe(loadsBeforeRetry1 + 1);
      expect(win.loadedUrls.at(-1)?.startsWith("data:text/html;charset=utf-8,")).toBe(true);
    });
    assertConsoleErrorWhitelisted(errorSpy);

    const retry2 = { preventDefault: vi.fn() };
    win.webContents.emit("will-navigate", retry2, CRASH_RETRY_SENTINEL_URL);
    await vi.waitFor(() => {
      expect(win.loadedUrls.at(-1)).toBe(mediaUrl);
    });

    // 3) ERR_ABORTED (-3) is ignored without showing error page
    const loadsBeforeAbort = win.loadedUrls.length;
    win.loadURL.mockImplementationOnce(async () => {
      throw Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 });
    });
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(win.loadedUrls.length).toBe(loadsBeforeAbort);

    // 4) Error page loadURL failing itself logs whitelisted error once and does not recurse
    errorSpy.mockClear();
    win.loadURL
      .mockImplementationOnce(async () => {
        throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
      })
      .mockImplementationOnce(async () => {
        throw createRealisticElectronLoadError("ERR_FAILED", -2);
      });
    const loadCallsBefore = win.loadURL.mock.calls.length;
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    await vi.waitFor(() => {
      expect(errorSpy.mock.calls.length).toBe(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(win.loadURL.mock.calls.length).toBe(loadCallsBefore + 2);
    assertConsoleErrorWhitelisted(errorSpy);
    expect(errorSpy.mock.calls[1]?.[0]).toContain(
      "windowType=preview, action=load-error-page, code=ERR_FAILED, errno=-2, origin=data:<redacted>",
    );

    // 5) Destroyed window ignores late rejection
    let rejectLate!: (err: unknown) => void;
    win.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLate = reject;
        }),
    );
    win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    const callsBeforeDestroy = win.loadURL.mock.calls.length;
    win.destroy();
    rejectLate(createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(win.loadURL.mock.calls.length).toBe(callsBeforeDestroy);

    mgr.closeAll();
  });

  it("falls back to loading error page on main window auto-recover loadURL failure, sanitizes logs, and never recurses if error page fails", async () => {
    const errorSpy = vi.mocked(console.error);
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    const port = await startLoopbackServer();
    const loginUrl = `http://127.0.0.1:${port}/?token=xyz`;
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

    const application = await startDesktopShell({ version: "0.57.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls).toContain(loginUrl);
    });

    // ERR_ABORTED (-3) during auto-recover on valid current URL must NOT overwrite main window with error page
    const loadsBeforeMainAbort = mainWin.loadedUrls.length;
    mainWin.loadURL.mockImplementationOnce(async () => {
      throw Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 });
    });
    mainWin.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    expect(mainWin.webContents.reload).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mainWin.loadedUrls.length).toBe(loadsBeforeMainAbort);

    // Valid current URL auto-recovery goes directly through navigateMain(currentUrl, null, { recoveryReason })
    // and falls back to loading error page on async loadURL failure
    errorSpy.mockClear();
    mainWin.loadURL.mockImplementationOnce(async () => {
      throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
    });
    mainWin.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    expect(mainWin.webContents.reload).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(mainWin.loadedUrls.at(-1)).toContain("codexhost-app://localhost/loading.html");
      expect(mainWin.loadedUrls.at(-1)).toContain("status=error");
    });

    const navErrorCalls = errorSpy.mock.calls.filter((call) =>
      String(call[0]).includes("recovery navigation failed"),
    );
    expect(navErrorCalls).toHaveLength(1);
    expect(navErrorCalls[0]).toHaveLength(1);
    const navLine = String(navErrorCalls[0]![0]);
    expect(navLine).toContain(
      `windowType=main, action=auto-recover, code=ERR_CONNECTION_REFUSED, errno=-102, origin=http://127.0.0.1:${port}`,
    );
    expect(navLine).not.toContain("secret-token");
    expect(navLine).not.toContain("token=xyz");
    expect(navLine).not.toContain("user:pass");
    expect(navLine).not.toContain("/Users/alice/private/doc.pdf");

    // Manual Retry via IPC recovers back to loginUrl, and if loading the embedded error page itself rejects, it logs once and NEVER recurses
    errorSpy.mockClear();
    const retryHandler = mockEnv.ipcHandlers.get(`${IPC_CMD_PREFIX}retry`)!;
    await retryHandler(
      {
        sender: mainWin.webContents,
        senderFrame: { url: "codexhost-app://localhost/loading.html?status=error" },
      },
      {},
    );
    await vi.waitFor(() => {
      expect(mainWin.loadedUrls.at(-1)).toBe(loginUrl);
    });

    mainWin.loadURL
      .mockImplementationOnce(async () => {
        throw createRealisticElectronLoadError("ERR_CONNECTION_REFUSED", -102);
      })
      .mockImplementationOnce(async () => {
        throw createRealisticElectronLoadError("ERR_FAILED", -2);
      });
    const loadCallsBefore = mainWin.loadURL.mock.calls.length;
    mainWin.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });

    await vi.waitFor(() => {
      expect(mainWin.loadURL.mock.calls.length).toBe(loadCallsBefore + 2);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mainWin.loadURL.mock.calls.length).toBe(loadCallsBefore + 2);
    const allLines = errorSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(allLines).not.toContain("user:pass");
    expect(allLines).not.toContain("secret-token");
    expect(allLines).not.toContain("token=xyz");
    expect(allLines).not.toContain("/Users/alice/private/doc.pdf");
  });
});
