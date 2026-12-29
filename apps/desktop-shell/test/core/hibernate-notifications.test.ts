import type { EventEmitter } from "node:events";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ENV_LAUNCHER_EXECUTABLE,
  WEB_READY_FILE,
  type NotificationClickPayload,
  type NotificationMode,
  type NotificationSendPayload,
  type ShellCoreHostContext,
} from "../../src/shared/contracts.js";
import type { NativeCapabilitiesDeps } from "../../src/main/native/index.js";

interface FakeWebContents extends EventEmitter {
  readonly id: number;
  readonly session: {
    cookies: { get: ReturnType<typeof vi.fn> };
    setPermissionRequestHandler: ReturnType<typeof vi.fn>;
    setPermissionCheckHandler: ReturnType<typeof vi.fn>;
  };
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
  focused: boolean;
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
  isFocused(): boolean;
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
  const appEmitter = new NodeEventEmitter();

  let capturedNativeHost: ShellCoreHostContext | null = null;
  let notificationState: { enabled: boolean; mode: NotificationMode } = {
    enabled: false,
    mode: "banner",
  };
  let pendingClick: NotificationClickPayload | null = null;
  const sentNotifications: NotificationSendPayload[] = [];
  const seenEventIds = new Set<string>();

  const defaultSession = {
    cookies: { get: vi.fn(async () => []) },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  };

  class MockBrowserWindow extends NodeEventEmitter implements FakeBrowserWindow {
    static fromWebContents(wc: FakeWebContents): FakeBrowserWindow | null {
      return windows.find((win) => win.webContents === wc) ?? null;
    }

    readonly webContents: FakeWebContents;
    readonly loadedUrls: string[] = [];
    visible = false;
    focused = false;
    destroyed = false;
    show = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
      this.focused = false;
    });
    focus = vi.fn(() => {
      if (this.visible) {
        this.focused = true;
      }
    });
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

    isFocused(): boolean {
      return this.visible && this.focused;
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
    getLocale: vi.fn(() => "en-US"),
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

  const notificationSendSpy = vi.fn(async (payload: NotificationSendPayload) => {
    if (payload.eventId && seenEventIds.has(payload.eventId)) {
      return false;
    }
    if (payload.eventId) {
      seenEventIds.add(payload.eventId);
    }
    sentNotifications.push(payload);
    return true;
  });

  const createNativeCapabilitiesMock = vi.fn(
    (host: ShellCoreHostContext, _deps: NativeCapabilitiesDeps) => {
      capturedNativeHost = host;
      return {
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
        cookieImport: {
          listSources: vi.fn(async () => ({ platform: "darwin" as const, sources: [] })),
          listSites: vi.fn(async () => ({
            browserId: "chrome" as const,
            profileId: "Default",
            sites: [],
            skippedGoogleCount: 0,
          })),
          importSites: vi.fn(async () => ({
            status: "empty" as const,
            importedSites: [],
            importedCookieCount: 0,
            skippedCookieCount: 0,
            failedSites: [],
          })),
          cancel: vi.fn(async () => {}),
          listImported: vi.fn(async () => []),
          removeImportedSite: vi.fn(async () => []),
          findOffer: vi.fn(async () => null),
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
            enabled: notificationState.enabled,
            permission: "granted" as const,
            mode: notificationState.mode,
            badgeSupported: true,
            soundSupported: true,
            sound: "default" as const,
            soundVolume: 70,
            customSoundPath: null,
          })),
          requestPermission: vi.fn(async () => "granted" as const),
          setEnabled: vi.fn(async (enabled: boolean) => {
            notificationState = { ...notificationState, enabled };
            return enabled;
          }),
          setMode: vi.fn(async (mode: NotificationMode) => {
            notificationState = { ...notificationState, mode };
            return mode;
          }),
          setSound: vi.fn(async () => ({
            sound: "default" as const,
            soundVolume: 70,
            customSoundPath: null,
          })),
          previewSound: vi.fn(async () => false),
          pickSoundFile: vi.fn(async () => null),
          setBadgeCount: vi.fn(async () => true),
          send: notificationSendSpy,
          openSettings: vi.fn(async () => {}),
          takePendingClick: vi.fn(() => {
            const click = pendingClick;
            pendingClick = null;
            return click;
          }),
          hasPendingClick: vi.fn(() => pendingClick !== null),
          dispose: vi.fn(),
        },
        trayMenu: {
          ensureTray: vi.fn(),
          setTrayVisible: vi.fn(),
          updateTrayMenu: vi.fn(),
          setBadgeCount: vi.fn(),
          setShortcutRecording: vi.fn(),
          showPageMenu: vi.fn(),
          dispose: vi.fn(),
        },
        occlusion: {
          isOccluded: vi.fn(() => false),
          observe: vi.fn(() => () => {}),
        },
        macosBridge: {},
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
    sentNotifications,
    notificationSendSpy,
    createNativeCapabilitiesMock,
    getCapturedNativeHost: () => capturedNativeHost,
    setNotificationState: (enabled: boolean, mode: NotificationMode) => {
      notificationState = { enabled, mode };
    },
    setPendingClick: (click: NotificationClickPayload | null) => {
      pendingClick = click;
    },
    reset() {
      nextWcId = 1;
      windows.length = 0;
      ipcHandlers.clear();
      appEmitter.removeAllListeners();
      capturedNativeHost = null;
      notificationState = { enabled: false, mode: "banner" };
      pendingClick = null;
      sentNotifications.length = 0;
      seenEventIds.clear();
      notificationSendSpy.mockClear();
      createNativeCapabilitiesMock.mockClear();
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

import {
  HibernateNotificationBridge,
  SHELL_NOTIFICATION_STREAM_PATH,
  type HibernateNotificationEvent,
} from "../../src/main/core/hibernate-notifications.js";
import { IPC_CMD_PREFIX } from "../../src/main/core/ipc-router.js";
import { LauncherBridge } from "../../src/main/core/launcher-bridge.js";
import { startDesktopShell } from "../../src/main/index.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const activeBridges: HibernateNotificationBridge[] = [];
const startedApps: Array<{ cleanupSync?: () => void }> = [];
const savedArgv = [...process.argv];
const savedLauncherEnv = process.env[ENV_LAUNCHER_EXECUTABLE];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-hib-notif-"));
  tempDirs.push(dir);
  return dir;
}

async function startSseServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: http.Server; port: number; sockets: Set<ServerResponse> }> {
  const sockets = new Set<ServerResponse>();
  const server = http.createServer((req, res) => {
    sockets.add(res);
    res.once("close", () => sockets.delete(res));
    handler(req, res);
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { server, port: (server.address() as AddressInfo).port, sockets };
}

function writeLiveWebReadyFile(dataDir: string, port: number, token = "hib-local-token"): string {
  const loginUrl = `http://127.0.0.1:${port}/?token=${token}`;
  fs.writeFileSync(
    path.join(dataDir, WEB_READY_FILE),
    JSON.stringify({
      pid: process.pid,
      started_at_micros: 1234567890123456,
      web_pid: process.pid,
      version: "0.61.0",
      loginUrl,
    }),
  );
  return loginUrl;
}

function invokeIpc(command: string, sender: FakeWebContents, frameUrl: string, args: unknown = {}) {
  const handler = mockEnv.ipcHandlers.get(`${IPC_CMD_PREFIX}${command}`);
  if (!handler) throw new Error(`IPC handler not registered: ${command}`);
  return handler({ sender, senderFrame: { url: frameUrl } }, args);
}

beforeEach(() => {
  mockEnv.reset();
  vi.spyOn(LauncherBridge.prototype, "run").mockResolvedValue();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const bridge of activeBridges.splice(0)) {
    bridge.stop();
  }
  for (const appInstance of startedApps.splice(0)) {
    try {
      (appInstance as unknown as { cleanupSync(): void }).cleanupSync();
    } catch {
      // ignore cleanup errors
    }
  }
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    server.closeAllConnections?.();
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

describe("HibernateNotificationBridge", () => {
  it("authenticates with Bearer header (no query token), handshakes on ready, delivers events, and replays with Last-Event-ID on reconnect", async () => {
    const receivedRequests: Array<{
      url: string | undefined;
      auth: string | undefined;
      accept: string | undefined;
      lastEventId: string | undefined;
    }> = [];
    const responses: ServerResponse[] = [];

    const { port } = await startSseServer((req, res) => {
      receivedRequests.push({
        url: req.url,
        auth: req.headers.authorization,
        accept: req.headers.accept,
        lastEventId:
          typeof req.headers["last-event-id"] === "string"
            ? req.headers["last-event-id"]
            : undefined,
      });
      responses.push(res);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
      });
      if (receivedRequests.length === 1) {
        res.write('id: epoch1:0\nevent: ready\ndata: {"cursor":"epoch1:0"}\n\n');
        res.write(": ping\n\n");
        res.write(
          `id: epoch1:1\nevent: notification\ndata: ${JSON.stringify({
            eventId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            cursor: "epoch1:1",
            message: {
              title: "Remote Peer Done",
              body: "Turn completed",
              kind: "turn",
              tag: "web-remote:peer1:t1",
              sessionId: "web-remote:peer1:t1",
              roomId: "remote-room:peer1:r9",
            },
          })}\n\n`,
        );
      } else {
        res.write('id: epoch1:1\nevent: ready\ndata: {"cursor":"epoch1:1"}\n\n');
        res.write(
          `id: epoch1:2\nevent: notification\ndata: ${JSON.stringify({
            eventId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            cursor: "epoch1:2",
            message: {
              title: "Replayed Approval",
              body: "Needs approval",
              kind: "approval",
              tag: "local-t2",
              sessionId: "local-t2",
            },
          })}\n\n`,
        );
      }
    });

    const events: HibernateNotificationEvent[] = [];
    const bridge = new HibernateNotificationBridge({
      onNotification: (event) => events.push(event),
      initialReconnectDelayMs: 25,
      maxReconnectDelayMs: 100,
    });
    activeBridges.push(bridge);

    const token = "secret-local-token-xyz";
    const startResult = await bridge.start(`http://127.0.0.1:${port}/?token=${token}`);
    expect(startResult).toEqual({ ok: true, cursor: "epoch1:0", event: "ready" });
    expect(bridge.isActive()).toBe(true);

    expect(receivedRequests[0]).toEqual({
      url: SHELL_NOTIFICATION_STREAM_PATH,
      auth: `Bearer ${token}`,
      accept: "text/event-stream",
      lastEventId: undefined,
    });
    expect(receivedRequests[0]?.url).not.toContain(token);

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({
      eventId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      cursor: "epoch1:1",
      message: {
        title: "Remote Peer Done",
        body: "Turn completed",
        kind: "turn",
        tag: "web-remote:peer1:t1",
        sessionId: "web-remote:peer1:t1",
        roomId: "remote-room:peer1:r9",
      },
    });
    expect(bridge.getLastCursor()).toBe("epoch1:1");

    // Simulate unexpected stream drop -> bridge reconnects with Last-Event-ID and receives replay.
    responses[0]?.destroy();
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(receivedRequests[1]?.lastEventId).toBe("epoch1:1");
    expect(events[1]?.eventId).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(bridge.getLastCursor()).toBe("epoch1:2");

    bridge.stop();
    expect(bridge.isActive()).toBe(false);
    // Idempotent stop does not throw.
    expect(() => bridge.stop()).not.toThrow();
  });

  it("rejects non-loopback login URLs, handles HTTP errors / timeouts cleanly without leaking tokens, and stops reconnecting on 401/403", async () => {
    const token = "super-secret-token-never-log";
    const bridge = new HibernateNotificationBridge({
      onNotification: () => {},
      handshakeTimeoutMs: 60,
    });
    activeBridges.push(bridge);

    const invalid = await bridge.start(`https://remote.example.com/?token=${token}`);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).not.toContain(token);

    // HTTP 401 on initial handshake fails cleanly.
    const authFail = await startSseServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
    });
    const res401 = await bridge.start(`http://127.0.0.1:${authFail.port}/?token=${token}`);
    expect(res401).toEqual({ ok: false, reason: "http_401" });
    expect(bridge.isActive()).toBe(false);

    // Stalled server without ready/reset frame hits handshake timeout.
    const stalled = await startSseServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": ping\n\n");
    });
    const timedOut = await bridge.start(`http://127.0.0.1:${stalled.port}/?token=${token}`);
    expect(timedOut).toEqual({ ok: false, reason: "handshake_timeout" });
    expect(bridge.isActive()).toBe(false);

    // stop() while handshake is in-flight resolves pending promise with reason "stopped".
    const pendingPromise = bridge.start(`http://127.0.0.1:${stalled.port}/?token=${token}`);
    bridge.stop();
    expect(await pendingPromise).toEqual({ ok: false, reason: "stopped" });

    // Revocation (403) during reconnect stops reconnect loop immediately and notifies onAuthRejected.
    let attempt = 0;
    const onAuthRejected = vi.fn();
    const revokeServer = await startSseServer((_req, res) => {
      attempt += 1;
      if (attempt === 1) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('id: e1:0\nevent: reset\ndata: {"cursor":"e1:0"}\n\n');
        setTimeout(() => res.destroy(), 15);
      } else {
        res.writeHead(403, { "Content-Type": "text/plain" }).end("revoked");
      }
    });
    const revokingBridge = new HibernateNotificationBridge({
      onNotification: () => {},
      initialReconnectDelayMs: 20,
      maxReconnectDelayMs: 40,
      onAuthRejected,
    });
    activeBridges.push(revokingBridge);
    expect(
      await revokingBridge.start(`http://127.0.0.1:${revokeServer.port}/?token=${token}`),
    ).toEqual({
      ok: true,
      cursor: "e1:0",
      event: "reset",
    });

    await vi.waitFor(() => expect(onAuthRejected).toHaveBeenCalledWith(403, "e1:0"));
    expect(revokingBridge.isActive()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(attempt).toBe(2);
  });

  it("guards completeWakeHandoff by awaiting state and generation, sends best-effort DELETE release, and never disconnects on a 15s timer", async () => {
    const deleteRequests: Array<{ url: string | undefined; auth: string | undefined }> = [];
    const { port } = await startSseServer((req, res) => {
      if (req.method === "DELETE") {
        deleteRequests.push({ url: req.url, auth: req.headers.authorization });
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('id: e1:0\nevent: ready\ndata: {"cursor":"e1:0"}\n\n');
    });

    const bridge = new HibernateNotificationBridge({ onNotification: () => {} });
    activeBridges.push(bridge);

    expect(await bridge.start(`http://127.0.0.1:${port}/?token=tok-handoff`)).toEqual({
      ok: true,
      cursor: "e1:0",
      event: "ready",
    });

    // P2-01: Calling completeWakeHandoff outside wake handoff is a no-op and keeps SSE active.
    expect(bridge.completeWakeHandoff()).toBe(false);
    expect(bridge.isActive()).toBe(true);
    expect(deleteRequests).toHaveLength(0);

    const gen = bridge.beginWakeHandoff();
    expect(gen).toBe(1);
    expect(bridge.isAwaitingWakeHandoff()).toBe(true);

    // Stale generation is ignored.
    expect(bridge.completeWakeHandoff(gen! + 1)).toBe(false);
    expect(bridge.isActive()).toBe(true);

    // Matching generation completes handoff, stops stream, and sends best-effort DELETE release.
    expect(bridge.completeWakeHandoff(gen!)).toBe(true);
    expect(bridge.isActive()).toBe(false);
    expect(bridge.isAwaitingWakeHandoff()).toBe(false);
    await vi.waitFor(() =>
      expect(deleteRequests).toEqual([
        { url: SHELL_NOTIFICATION_STREAM_PATH, auth: "Bearer tok-handoff" },
      ]),
    );
  });
});

describe("ShellApplication Phase 1 banner-only hibernation takeover & wake route restoration", () => {
  it("hibernates in banner-only mode after SSE handshake, forwards notifications with eventId dedup, restores route on wake, and stops stream on handoff IPC", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let activeSseRes: ServerResponse | null = null;
    let sseClosed = false;
    let sseConnections = 0;
    const { port } = await startSseServer((req, res) => {
      if (req.url === SHELL_NOTIFICATION_STREAM_PATH) {
        sseConnections += 1;
        activeSseRes = res;
        res.once("close", () => {
          sseClosed = true;
        });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('id: ep1:0\nevent: ready\ndata: {"cursor":"ep1:0"}\n\n');
        return;
      }
      res.writeHead(404).end();
    });

    const loginUrl = writeLiveWebReadyFile(dataDir, port, "banner-hib-token");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });

    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));
    // Simulate user navigating to a business route before hiding the window.
    mainWin.webContents.url = `${homeOrigin}/threads/thread-42?tab=diff&token=banner-hib-token#bottom`;

    // Verify diagnostics before hiding (banner-only does NOT report notifications blocker).
    const appWithDiag = application as unknown as {
      getHibernateDiagnostics(): { state: string; blockers: readonly string[] };
    };
    expect(appWithDiag.getHibernateDiagnostics().blockers).not.toContain("notifications");

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    expect(mainWin.isVisible()).toBe(false);
    expect(appWithDiag.getHibernateDiagnostics().state).toBe("armed");

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));
    expect(sseConnections).toBe(1);
    expect(appWithDiag.getHibernateDiagnostics()).toEqual({ state: "hibernated", blockers: [] });

    // Deliver a notification over SSE while hibernated -> forwarded via notifications.send with eventId.
    activeSseRes!.write(
      `id: ep1:1\nevent: notification\ndata: ${JSON.stringify({
        eventId: "cccccccccccccccccccccccccccccccc",
        cursor: "ep1:1",
        message: {
          title: "Task Finished",
          body: "Ready for review",
          kind: "turn",
          tag: "thread-42",
          sessionId: "thread-42",
        },
      })}\n\n`,
    );
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(1));
    expect(mockEnv.sentNotifications[0]).toEqual({
      title: "Task Finished",
      body: "Ready for review",
      kind: "turn",
      tag: "thread-42",
      sessionId: "thread-42",
      roomId: null,
      eventId: "cccccccccccccccccccccccccccccccc",
    });

    // Wake main window via tray/activate -> SSE stays alive until handoff, pre-hibernate route restored!
    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));
    const wokenWin = mockEnv.windows[1]!;
    await vi.waitFor(() =>
      expect(wokenWin.loadedUrls.at(-1)).toBe(
        `${homeOrigin}/threads/thread-42?tab=diff&token=banner-hib-token#bottom`,
      ),
    );
    expect(sseClosed).toBe(false);

    // Overlapping Web UI notification with the same eventId during wake window is deduplicated!
    const dupAccepted = await invokeIpc(
      "notification_send",
      wokenWin.webContents,
      `${homeOrigin}/`,
      {
        payload: {
          title: "Task Finished",
          body: "Ready for review",
          kind: "turn",
          tag: "thread-42",
          sessionId: "thread-42",
          eventId: "cccccccccccccccccccccccccccccccc",
        },
      },
    );
    expect(dupAccepted).toBe(false);
    expect(mockEnv.sentNotifications).toHaveLength(1);

    // Web UI sends notification_stream_handoff IPC -> SSE bridge closes immediately!
    await invokeIpc("notification_stream_handoff", wokenWin.webContents, `${homeOrigin}/`);
    await vi.waitFor(() => expect(sseClosed).toBe(true));
  });

  it("blocks hibernation in badge and both modes and never opens SSE", async () => {
    for (const mode of ["badge", "both"] as const) {
      mockEnv.reset();
      vi.spyOn(LauncherBridge.prototype, "run").mockResolvedValue();

      const dataDir = makeTempDir();
      const fakeLauncher = path.join(dataDir, "codexhost");
      fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
      process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
      process.argv = [process.execPath, "--data-dir", dataDir];

      let sseHits = 0;
      const { port } = await startSseServer((req, res) => {
        if (req.url === SHELL_NOTIFICATION_STREAM_PATH) sseHits += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('id: ep1:0\nevent: ready\ndata: {"cursor":"ep1:0"}\n\n');
      });
      const loginUrl = writeLiveWebReadyFile(dataDir, port, `tok-${mode}`);
      mockEnv.setNotificationState(true, mode);

      const application = await startDesktopShell({ version: "0.61.0" });
      startedApps.push(application as unknown as { cleanupSync(): void });
      const mainWin = mockEnv.windows[0]!;
      await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));

      const appWithDiag = application as unknown as {
        getHibernateDiagnostics(): { state: string; blockers: readonly string[] };
      };
      expect(appWithDiag.getHibernateDiagnostics().blockers).toContain("notifications");

      vi.useFakeTimers({ shouldAdvanceTime: true });
      mainWin.emit("close", { preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);

      expect(mainWin.isDestroyed()).toBe(false);
      expect(sseHits).toBe(0);
      vi.useRealTimers();
    }
  });

  it("aborts destruction if window becomes visible or switches to badge mode during async SSE handshake, and clears preHibernateRoute on pending notification click", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let releaseHandshake: (() => void) | null = null;
    let closedConnections = 0;
    const { port } = await startSseServer((req, res) => {
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH) {
        res.writeHead(404).end();
        return;
      }
      res.once("close", () => {
        closedConnections += 1;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (releaseHandshake === null) {
        releaseHandshake = () => {
          if (!res.destroyed) {
            res.write('id: ep2:0\nevent: ready\ndata: {"cursor":"ep2:0"}\n\n');
          }
        };
      } else {
        res.write('id: ep2:1\nevent: ready\ndata: {"cursor":"ep2:1"}\n\n');
      }
    });

    const loginUrl = writeLiveWebReadyFile(dataDir, port, "race-guard-token");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));
    mainWin.webContents.url = `${homeOrigin}/groups/room-9`;

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);

    // Wait until SSE handshake request hits the server (held open before ready frame).
    await vi.waitFor(() => expect(releaseHandshake).not.toBeNull());
    expect(mainWin.isDestroyed()).toBe(false);

    // User reopens the window while handshake is in-flight -> bridge aborts and window is NEVER destroyed!
    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    expect(mainWin.isVisible()).toBe(true);
    releaseHandshake!();
    await vi.waitFor(() => expect(closedConnections).toBe(1));
    expect(mainWin.isDestroyed()).toBe(false);

    // Hide again and let hibernation succeed with saved /groups/room-9 route.
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));

    // Pending notification click overrides preHibernateRoute (no double jump to /groups/room-9!).
    mockEnv.setPendingClick({ sessionId: "clicked-session-7" });
    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));
    const wokenWin = mockEnv.windows[1]!;
    await vi.waitFor(() => expect(wokenWin.loadedUrls.at(-1)).toBe(loginUrl));
    expect(wokenWin.loadedUrls.at(-1)).not.toContain("/groups/room-9");
  });

  it("blocks hibernation while realtime-voice or voice-recording media activity is active, keeps blocking until all sources stop, and aborts during async SSE handshake", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let sseHits = 0;
    let releaseHandshake: (() => void) | null = null;
    let closedConnections = 0;
    const { port } = await startSseServer((req, res) => {
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      sseHits += 1;
      res.once("close", () => {
        closedConnections += 1;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (sseHits === 1) {
        releaseHandshake = () => {
          if (!res.destroyed) {
            res.write('id: m1:0\nevent: ready\ndata: {"cursor":"m1:0"}\n\n');
          }
        };
      } else {
        res.write('id: m1:1\nevent: ready\ndata: {"cursor":"m1:1"}\n\n');
      }
    });

    const loginUrl = writeLiveWebReadyFile(dataDir, port, "media-blocker-token");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));

    const appWithDiag = application as unknown as {
      getHibernateDiagnostics(): { state: string; blockers: readonly string[] };
    };

    // Report two distinct media sources active -> blocks hibernation without opening SSE.
    await invokeIpc("window_set_media_activity", mainWin.webContents, `${homeOrigin}/`, {
      source: "realtime-voice",
      active: true,
    });
    await invokeIpc("window_set_media_activity", mainWin.webContents, `${homeOrigin}/`, {
      source: "voice-recording",
      active: true,
    });
    expect(appWithDiag.getHibernateDiagnostics().blockers).toContain("mediaActivity");

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    expect(mainWin.isDestroyed()).toBe(false);
    expect(sseHits).toBe(0);

    // Stopping only one source keeps mediaActivity active and continues blocking.
    await invokeIpc("window_set_media_activity", mainWin.webContents, `${homeOrigin}/`, {
      source: "realtime-voice",
      active: false,
    });
    expect(appWithDiag.getHibernateDiagnostics().blockers).toContain("mediaActivity");
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    expect(mainWin.isDestroyed()).toBe(false);
    expect(sseHits).toBe(0);

    // Clearing the last source allows SSE handshake to begin, then starting realtime-voice mid-handshake
    // MUST abort destruction at final recheck and close the SSE bridge.
    await invokeIpc("window_set_media_activity", mainWin.webContents, `${homeOrigin}/`, {
      source: "voice-recording",
      active: false,
    });
    expect(appWithDiag.getHibernateDiagnostics().blockers).not.toContain("mediaActivity");

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(releaseHandshake).not.toBeNull());
    expect(mainWin.isDestroyed()).toBe(false);

    await invokeIpc("window_set_media_activity", mainWin.webContents, `${homeOrigin}/`, {
      source: "realtime-voice",
      active: true,
    });
    releaseHandshake!();
    await vi.waitFor(() => expect(closedConnections).toBe(1));
    expect(mainWin.isDestroyed()).toBe(false);

    // Once realtime-voice ends, the next retry destroys cleanly and enters hibernated state.
    await invokeIpc("window_set_media_activity", mainWin.webContents, `${homeOrigin}/`, {
      source: "realtime-voice",
      active: false,
    });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));
    expect(appWithDiag.getHibernateDiagnostics()).toEqual({ state: "hibernated", blockers: [] });
  });

  it("recovers from hibernated 401/403 when live token rotates, and exits to a hidden window when auth remains unrecoverable", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let activeToken = "tok-v1";
    let rejectAllAuth = false;
    let firstStreamRes: ServerResponse | null = null;
    let secondStreamRes: ServerResponse | null = null;
    const seenAuthHeaders: Array<string | undefined> = [];
    const { port } = await startSseServer((req, res) => {
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      seenAuthHeaders.push(req.headers.authorization);
      if (rejectAllAuth || req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const lastEventId =
        typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : null;
      if (firstStreamRes === null) {
        firstStreamRes = res;
        res.write('id: r1:0\nevent: ready\ndata: {"cursor":"r1:0"}\n\n');
      } else {
        secondStreamRes = res;
        seenRecoveryLastEventId = lastEventId;
        res.write(
          `id: ${lastEventId ?? "r1:2"}\nevent: ready\ndata: {"cursor":"${lastEventId ?? "r1:2"}"}\n\n`,
        );
        // Replay approval missed during the 401 token-rotation gap when the client preserved cursor r1:1.
        if (lastEventId === "r1:1") {
          res.write(
            `id: r1:2\nevent: notification\ndata: ${JSON.stringify({
              eventId: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
              cursor: "r1:2",
              message: {
                title: "Missed Approval",
                body: "Replayed after auth recovery",
                kind: "approval",
                sessionId: "s-missed",
              },
            })}\n\n`,
          );
        }
      }
    });

    let seenRecoveryLastEventId: string | null = null;
    const loginUrlV1 = writeLiveWebReadyFile(dataDir, port, "tok-v1");
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrlV1));

    const appWithDiag = application as unknown as {
      getHibernateDiagnostics(): { state: string; blockers: readonly string[] };
    };

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));
    expect(appWithDiag.getHibernateDiagnostics().state).toBe("hibernated");

    // Consume cursor r1:1 on the original stream before auth rotation happens.
    firstStreamRes!.write(
      `id: r1:1\nevent: notification\ndata: ${JSON.stringify({
        eventId: "cccccccccccccccccccccccccccccccc",
        cursor: "r1:1",
        message: {
          title: "Before Rotation",
          body: "Initial event",
          kind: "turn",
          sessionId: "s-init",
        },
      })}\n\n`,
    );
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(1));

    // Rotate token on server & web-service-ready.json, then drop the active SSE stream -> 401 on reconnect.
    activeToken = "tok-v2";
    writeLiveWebReadyFile(dataDir, port, "tok-v2");
    firstStreamRes!.destroy();

    // Advance past bridge initial reconnect delay (1s) so reconnect hits 401 and coordinator refreshes to tok-v2
    // while preserving Last-Event-ID: r1:1 so the missed approval r1:2 is replayed exactly once!
    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect(secondStreamRes).not.toBeNull());
    expect(seenAuthHeaders).toContain("Bearer tok-v2");
    expect(seenRecoveryLastEventId).toBe("r1:1");
    expect(appWithDiag.getHibernateDiagnostics().state).toBe("hibernated");
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(2));
    expect(mockEnv.sentNotifications[1]?.eventId).toBe("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");

    // Subsequent live notifications also flow over the recovered tok-v2 stream!
    secondStreamRes!.write(
      `id: r1:3\nevent: notification\ndata: ${JSON.stringify({
        eventId: "dddddddddddddddddddddddddddddddd",
        cursor: "r1:3",
        message: { title: "Recovered", body: "Still delivered", kind: "turn", sessionId: "s-rec" },
      })}\n\n`,
    );
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(3));

    // Now simulate persistent unrecoverable 401 -> after bounded retries, exits hibernation into a HIDDEN window.
    rejectAllAuth = true;
    secondStreamRes!.destroy();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));

    const recoveredWin = mockEnv.windows[1]!;
    expect(recoveredWin.show).not.toHaveBeenCalled();
    expect(recoveredWin.isVisible()).toBe(false);
    expect(appWithDiag.getHibernateDiagnostics().state).toBe("armed");

    // Once auth recovers and the hidden window stays unused for 5 minutes, it re-enters hibernation
    // and destroys the hidden renderer instead of leaking permanently.
    await vi.waitFor(() =>
      expect(recoveredWin.loadedUrls).toContain(`http://127.0.0.1:${port}/?token=tok-v2`),
    );
    rejectAllAuth = false;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(recoveredWin.isDestroyed()).toBe(true));
    expect(appWithDiag.getHibernateDiagnostics().state).toBe("hibernated");
  });

  it("keeps SSE alive beyond 15s during slow wake, filters viewed target on handoff, delivers other sessions, and flushes after 2.5s timeout", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let activeSseRes: ServerResponse | null = null;
    let sseClosed = false;
    const deleteHits: number[] = [];
    const { port } = await startSseServer((req, res) => {
      if (req.url === SHELL_NOTIFICATION_STREAM_PATH && req.method === "DELETE") {
        deleteHits.push(1);
        res.writeHead(204).end();
        return;
      }
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH) {
        res.writeHead(404).end();
        return;
      }
      activeSseRes = res;
      res.once("close", () => {
        sseClosed = true;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('id: h1:0\nevent: ready\ndata: {"cursor":"h1:0"}\n\n');
    });

    const loginUrl = writeLiveWebReadyFile(dataDir, port, "handoff-filter-token");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrl));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));

    // Wake main window -> visible & focused.
    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));
    const wokenWin = mockEnv.windows[1]!;
    await vi.waitFor(() => expect(wokenWin.loadedUrls).toContain(loginUrl));
    wokenWin.webContents.emit("did-navigate", {}, loginUrl);
    expect(wokenWin.isVisible()).toBe(true);
    expect(wokenWin.isFocused()).toBe(true);

    // P1-02: Even after 20s without handoff (slow wake > 15s), SSE stays connected!
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sseClosed).toBe(false);

    // An event arriving during slow wake is held 2.5s and then delivered if handoff still hasn't arrived.
    activeSseRes!.write(
      `id: h1:1\nevent: notification\ndata: ${JSON.stringify({
        eventId: "11111111111111111111111111111111",
        cursor: "h1:1",
        message: {
          title: "Slow Wake Notice",
          body: "Must not drop",
          kind: "turn",
          sessionId: "thread-slow",
        },
      })}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(mockEnv.sentNotifications).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_100);
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(1));
    expect(mockEnv.sentNotifications[0]?.sessionId).toBe("thread-slow");

    // P1-03: Now 3 events arrive right before handoff completes within 2.5s:
    // 1) 1:1 thread currently viewed -> MUST be suppressed
    // 2) another 1:1 thread -> MUST be delivered
    // 3) group room whose member happens to be thread-viewed -> MUST be delivered
    activeSseRes!.write(
      `id: h1:2\nevent: notification\ndata: ${JSON.stringify({
        eventId: "22222222222222222222222222222222",
        cursor: "h1:2",
        message: {
          title: "Viewed Thread",
          body: "Already on screen",
          kind: "turn",
          sessionId: "thread-viewed",
        },
      })}\n\n`,
    );
    activeSseRes!.write(
      `id: h1:3\nevent: notification\ndata: ${JSON.stringify({
        eventId: "33333333333333333333333333333333",
        cursor: "h1:3",
        message: {
          title: "Other Thread",
          body: "Needs attention",
          kind: "approval",
          sessionId: "thread-other",
        },
      })}\n\n`,
    );
    activeSseRes!.write(
      `id: h1:4\nevent: notification\ndata: ${JSON.stringify({
        eventId: "44444444444444444444444444444444",
        cursor: "h1:4",
        message: {
          title: "Group Mention",
          body: "Ping in room",
          kind: "turn",
          sessionId: "thread-viewed",
          roomId: "room-other",
        },
      })}\n\n`,
    );
    await vi.advanceTimersByTimeAsync(100);
    // Still held pending handoff confirmation.
    expect(mockEnv.sentNotifications).toHaveLength(1);

    // Web UI confirms handoff with viewingSessionId: "thread-viewed".
    await invokeIpc("notification_stream_handoff", wokenWin.webContents, `${homeOrigin}/`, {
      viewingSessionId: "thread-viewed",
    });
    await vi.waitFor(() => expect(sseClosed).toBe(true));
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(3));
    expect(mockEnv.sentNotifications.slice(1).map((n) => n.eventId)).toEqual([
      "33333333333333333333333333333333",
      "44444444444444444444444444444444",
    ]);
    await vi.waitFor(() => expect(deleteHits).toHaveLength(1));

    // Duplicate Web WS delivery with same eventId is deduplicated.
    const dupAccepted = await invokeIpc(
      "notification_send",
      wokenWin.webContents,
      `${homeOrigin}/`,
      {
        payload: {
          title: "Other Thread",
          body: "Needs attention",
          kind: "approval",
          sessionId: "thread-other",
          eventId: "33333333333333333333333333333333",
        },
      },
    );
    expect(dupAccepted).toBe(false);
    expect(mockEnv.sentNotifications).toHaveLength(3);
  });

  it("recovers from 401/403 during wake loading before handoff, preserving cursor and re-arming handoff completion", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let activeToken = "wake-tok-v1";
    let firstRes: ServerResponse | null = null;
    let recoveredRes: ServerResponse | null = null;
    let recoveredClosed = false;
    let seenLastEventId: string | null = null;
    const { port } = await startSseServer((req, res) => {
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (firstRes === null) {
        firstRes = res;
        res.write('id: w1:0\nevent: ready\ndata: {"cursor":"w1:0"}\n\n');
        return;
      }
      recoveredRes = res;
      res.once("close", () => {
        recoveredClosed = true;
      });
      seenLastEventId =
        typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : null;
      res.write(
        `id: ${seenLastEventId ?? "w1:0"}\nevent: ready\ndata: {"cursor":"${seenLastEventId ?? "w1:0"}"}\n\n`,
      );
      if (seenLastEventId === "w1:1") {
        res.write(
          `id: w1:2\nevent: notification\ndata: ${JSON.stringify({
            eventId: "aaaaaaaaaaaaaaaa1111111111111111",
            cursor: "w1:2",
            message: {
              title: "Wake Replay",
              body: "Missed during wake loading 401",
              kind: "approval",
              sessionId: "s-wake-replay",
            },
          })}\n\n`,
        );
      }
    });

    const loginUrlV1 = writeLiveWebReadyFile(dataDir, port, "wake-tok-v1");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrlV1));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));

    firstRes!.write(
      `id: w1:1\nevent: notification\ndata: ${JSON.stringify({
        eventId: "bbbbbbbbbbbbbbbb2222222222222222",
        cursor: "w1:1",
        message: { title: "Before Wake", body: "Initial", kind: "turn", sessionId: "s-before" },
      })}\n\n`,
    );
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(1));

    // Wake window -> page becomes "loading" while SSE awaits Web UI handoff.
    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));
    const wokenWin = mockEnv.windows[1]!;

    // Rotate token and drop SSE while still in loading phase before notification_stream_handoff.
    activeToken = "wake-tok-v2";
    writeLiveWebReadyFile(dataDir, port, "wake-tok-v2");
    firstRes!.destroy();

    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect(recoveredRes).not.toBeNull());
    expect(seenLastEventId).toBe("w1:1");
    await vi.advanceTimersByTimeAsync(2_600);
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(2));
    expect(mockEnv.sentNotifications[1]?.eventId).toBe("aaaaaaaaaaaaaaaa1111111111111111");

    // Re-armed wake handoff still closes the recovered stream cleanly on IPC confirmation.
    await invokeIpc("notification_stream_handoff", wokenWin.webContents, `${homeOrigin}/`);
    await vi.waitFor(() => expect(recoveredClosed).toBe(true));
  });

  it("aborts in-flight wake 401 recovery and releases server demand when handoff completes before ready, and buffers same-chunk ready+replay for foreground filtering", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    // Part A: Same-chunk ready + replayed notifications during wake 401 recovery must enter wake queue
    // so the foreground viewed thread is suppressed on handoff while other threads still deliver.
    let activeToken = "chunk-tok-v1";
    let firstRes: ServerResponse | null = null;
    let recoveredRes: ServerResponse | null = null;
    let recoveredClosed = false;
    const deleteHits: number[] = [];
    const { port } = await startSseServer((req, res) => {
      if (req.url === SHELL_NOTIFICATION_STREAM_PATH && req.method === "DELETE") {
        deleteHits.push(1);
        res.writeHead(204).end();
        return;
      }
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (firstRes === null) {
        firstRes = res;
        res.write('id: c1:0\nevent: ready\ndata: {"cursor":"c1:0"}\n\n');
        return;
      }
      recoveredRes = res;
      res.once("close", () => {
        recoveredClosed = true;
      });
      // Write ready + viewed-session replay + other-session replay in ONE single synchronous chunk!
      res.write(
        'id: c1:1\nevent: ready\ndata: {"cursor":"c1:1"}\n\n' +
          `id: c1:2\nevent: notification\ndata: ${JSON.stringify({
            eventId: "1111111111111111aaaaaaaaaaaaaaaa",
            cursor: "c1:2",
            message: {
              title: "Viewed Replay",
              body: "Must be suppressed",
              kind: "turn",
              sessionId: "thread-viewed",
            },
          })}\n\n` +
          `id: c1:3\nevent: notification\ndata: ${JSON.stringify({
            eventId: "2222222222222222bbbbbbbbbbbbbbbb",
            cursor: "c1:3",
            message: {
              title: "Other Replay",
              body: "Must be delivered",
              kind: "approval",
              sessionId: "thread-other",
            },
          })}\n\n`,
      );
    });

    const loginUrlV1 = writeLiveWebReadyFile(dataDir, port, "chunk-tok-v1");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrlV1));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));

    firstRes!.write(
      `id: c1:1\nevent: notification\ndata: ${JSON.stringify({
        eventId: "0000000000000000cccccccccccccccc",
        cursor: "c1:1",
        message: { title: "Before Wake", body: "Initial", kind: "turn", sessionId: "s-init" },
      })}\n\n`,
    );
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(1));

    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));
    const wokenWin = mockEnv.windows[1]!;

    activeToken = "chunk-tok-v2";
    writeLiveWebReadyFile(dataDir, port, "chunk-tok-v2");
    firstRes!.destroy();

    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect(recoveredRes).not.toBeNull());
    // Both same-chunk replayed notifications must be buffered (NOT delivered yet!).
    await vi.advanceTimersByTimeAsync(100);
    expect(mockEnv.sentNotifications).toHaveLength(1);

    // Web confirms handoff with viewingSessionId: "thread-viewed" -> c1:2 suppressed, c1:3 delivered!
    await invokeIpc("notification_stream_handoff", wokenWin.webContents, `${homeOrigin}/`, {
      viewingSessionId: "thread-viewed",
    });
    await vi.waitFor(() => expect(recoveredClosed).toBe(true));
    await vi.waitFor(() => expect(mockEnv.sentNotifications).toHaveLength(2));
    expect(mockEnv.sentNotifications[1]?.eventId).toBe("2222222222222222bbbbbbbbbbbbbbbb");
    await vi.waitFor(() => expect(deleteHits.length).toBeGreaterThanOrEqual(1));
  });

  it("cancels an in-flight wake recovery request and sends DELETE when handoff completes before ready", async () => {
    const dataDir = makeTempDir();
    const fakeLauncher = path.join(dataDir, "codexhost");
    fs.writeFileSync(fakeLauncher, "#!/bin/sh\n", { mode: 0o755 });
    process.env[ENV_LAUNCHER_EXECUTABLE] = fakeLauncher;
    process.argv = [process.execPath, "--data-dir", dataDir];

    let activeToken = "inflight-tok-v1";
    let firstRes: ServerResponse | null = null;
    let inFlightStarted = false;
    let inFlightAborted = false;
    const deleteHits: number[] = [];
    const { port } = await startSseServer((req, res) => {
      if (req.url === SHELL_NOTIFICATION_STREAM_PATH && req.method === "DELETE") {
        deleteHits.push(1);
        res.writeHead(204).end();
        return;
      }
      if (req.url !== SHELL_NOTIFICATION_STREAM_PATH || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
        return;
      }
      if (firstRes === null) {
        firstRes = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('id: f1:0\nevent: ready\ndata: {"cursor":"f1:0"}\n\n');
        return;
      }
      // Deliberately hold the recovery GET before writing headers/ready to simulate an in-flight handshake.
      inFlightStarted = true;
      req.once("close", () => {
        if (!res.writableEnded) inFlightAborted = true;
      });
    });

    const loginUrlV1 = writeLiveWebReadyFile(dataDir, port, "inflight-tok-v1");
    const homeOrigin = `http://127.0.0.1:${port}`;
    mockEnv.setNotificationState(true, "banner");

    const application = await startDesktopShell({ version: "0.61.0" });
    startedApps.push(application as unknown as { cleanupSync(): void });
    const mainWin = mockEnv.windows[0]!;
    await vi.waitFor(() => expect(mainWin.loadedUrls).toContain(loginUrlV1));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    mainWin.emit("close", { preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    await vi.waitFor(() => expect(mainWin.isDestroyed()).toBe(true));

    mockEnv.getCapturedNativeHost()!.activateMainWindow("show");
    await vi.waitFor(() => expect(mockEnv.windows.length).toBe(2));
    const wokenWin = mockEnv.windows[1]!;

    activeToken = "inflight-tok-v2";
    writeLiveWebReadyFile(dataDir, port, "inflight-tok-v2");
    firstRes!.destroy();

    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect(inFlightStarted).toBe(true));

    // Web confirms handoff BEFORE the in-flight recovery GET receives headers/ready.
    await invokeIpc("notification_stream_handoff", wokenWin.webContents, `${homeOrigin}/`);
    await vi.waitFor(() => expect(inFlightAborted).toBe(true));
    await vi.waitFor(() => expect(deleteHits).toHaveLength(1));
    expect(mockEnv.sentNotifications).toHaveLength(0);
  });
});
