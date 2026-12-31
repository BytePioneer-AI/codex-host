import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SHELL_SESSION_WINDOWS_STATE_FILE } from "../../src/shared/contracts.js";

interface FakeSession {
  setPermissionRequestHandler: ReturnType<typeof vi.fn>;
  setPermissionCheckHandler: ReturnType<typeof vi.fn>;
}

interface FakeBrowserWindow extends EventEmitter {
  readonly options: Record<string, unknown>;
  readonly webContents: EventEmitter & {
    id: number;
    url: string;
    session: FakeSession;
    getURL(): string;
    isDestroyed(): boolean;
    setUserAgent: ReturnType<typeof vi.fn>;
    setZoomFactor: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
  };
  bounds: { x: number; y: number; width: number; height: number };
  destroyed: boolean;
  loadURL: ReturnType<typeof vi.fn>;
  getBounds(): { x: number; y: number; width: number; height: number };
  isDestroyed(): boolean;
  isMinimized(): boolean;
  destroy(): void;
}

const mockState = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: NodeEventEmitter } = require("node:events") as typeof import("node:events");
  let nextWcId = 1;
  const windows: FakeBrowserWindow[] = [];

  class MockBrowserWindow extends NodeEventEmitter implements FakeBrowserWindow {
    readonly options: Record<string, unknown>;
    readonly webContents: FakeBrowserWindow["webContents"];
    bounds: { x: number; y: number; width: number; height: number };
    destroyed = false;
    loadURL = vi.fn(async (url: string) => {
      this.webContents.url = url;
    });

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      this.bounds = {
        x: typeof options.x === "number" ? options.x : 120,
        y: typeof options.y === "number" ? options.y : 80,
        width: typeof options.width === "number" ? options.width : 1040,
        height: typeof options.height === "number" ? options.height : 760,
      };
      const wc = Object.assign(new NodeEventEmitter(), {
        id: nextWcId++,
        url: "",
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
        },
        getURL: () => wc.url,
        isDestroyed: () => this.destroyed,
        setUserAgent: vi.fn(),
        setZoomFactor: vi.fn(),
        setWindowOpenHandler: vi.fn(),
      });
      this.webContents = wc;
      windows.push(this);
    }

    getBounds() {
      return { ...this.bounds };
    }

    isDestroyed() {
      return this.destroyed;
    }

    isMinimized() {
      return false;
    }

    destroy() {
      this.destroyed = true;
      this.emit("closed");
    }
  }

  return {
    windows,
    MockBrowserWindow,
    reset() {
      windows.length = 0;
      nextWcId = 1;
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: mockState.MockBrowserWindow,
  app: { getLocale: () => "zh-CN" },
  shell: { openExternal: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  clipboard: { writeText: vi.fn() },
}));

import {
  SessionWindowManager,
  clampSessionWindowBounds,
  readPersistedSessionWindowsState,
} from "../../src/main/core/session-window.js";

const HOME_LOGIN = "http://127.0.0.1:4100/login?token=abc";

function makeManager(): SessionWindowManager {
  return new SessionWindowManager({
    preloadPath: "/preload.cjs",
    userAgent: "CodexHostTest",
    platform: "darwin",
    getHomeLogin: () => HOME_LOGIN,
    getZoomFactor: () => 1,
    openPreviewWindow: vi.fn(),
    onShortcutRelease: vi.fn(),
  });
}

describe("SessionWindowManager persistence and display-clamped restoration", () => {
  let tmpDir: string;

  beforeEach(() => {
    mockState.reset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-session-win-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("clamps off-screen bounds from a disconnected external monitor into the primary display work area", () => {
    const primaryWorkArea = { x: 0, y: 25, width: 1440, height: 875 };
    const offscreen = { x: 2560, y: 120, width: 1600, height: 950 };
    const clamped = clampSessionWindowBounds(offscreen, [primaryWorkArea]);
    expect(clamped).toEqual({
      x: 0,
      y: 25,
      width: 1440,
      height: 875,
    });
  });

  it("persists open home session windows atomically, skips remote windows, and restores with clamped bounds", () => {
    const manager = makeManager();
    manager.open(HOME_LOGIN, "/?session=sess-alpha", "Alpha Session");
    mockState.windows[0]!.bounds = { x: 2400, y: 140, width: 960, height: 700 };
    mockState.windows[0]!.emit("move");

    manager.open(HOME_LOGIN, "/?session=sess-beta", "Beta Session");
    mockState.windows[1]!.bounds = { x: 180, y: 90, width: 880, height: 640 };
    mockState.windows[1]!.emit("resize");

    // Group room window sharing the same raw ID as a session must persist distinctly.
    manager.open(HOME_LOGIN, "/?room=sess-alpha", "Alpha Room");
    mockState.windows[2]!.bounds = { x: 260, y: 120, width: 920, height: 680 };
    mockState.windows[2]!.emit("move");

    // Remote peer session window must not be persisted into local home session state.
    manager.open("https://remote.example.com/", "/?session=remote-only", "Remote");

    const saved = manager.saveState(tmpDir, HOME_LOGIN);
    expect(saved).toHaveLength(3);
    expect(
      saved.map((w) => (w.kind === "room" ? `room:${w.roomId}` : `session:${w.sessionId}`)),
    ).toEqual(["session:sess-alpha", "session:sess-beta", "room:sess-alpha"]);
    expect(fs.existsSync(path.join(tmpDir, SHELL_SESSION_WINDOWS_STATE_FILE))).toBe(true);

    manager.closeAll();
    mockState.reset();

    const restoredManager = makeManager();
    const restoredLabels = restoredManager.restoreFromState(tmpDir, HOME_LOGIN, [
      { x: 0, y: 25, width: 1440, height: 875 },
    ]);
    expect(restoredLabels).toHaveLength(3);
    expect(mockState.windows).toHaveLength(3);

    // First window was on an unplugged external monitor (x=2400) -> clamped inside primary screen.
    expect(mockState.windows[0]!.options).toMatchObject({
      x: 480,
      y: 140,
      width: 960,
      height: 700,
    });
    // Second window remained in-bounds.
    expect(mockState.windows[1]!.options).toMatchObject({
      x: 180,
      y: 90,
      width: 880,
      height: 640,
    });
    // Third window (group room) restored with its own route and bounds.
    expect(mockState.windows[2]!.options).toMatchObject({
      x: 260,
      y: 120,
      width: 920,
      height: 680,
    });
    expect(mockState.windows[2]!.webContents.url).toContain("?room=sess-alpha");
    // State file is consumed so a startup crash will not duplicate windows.
    expect(readPersistedSessionWindowsState(tmpDir)).toEqual([]);
  });

  it("reads legacy v1 entries without kind as session entries", () => {
    fs.writeFileSync(
      path.join(tmpDir, SHELL_SESSION_WINDOWS_STATE_FILE),
      JSON.stringify({
        version: 1,
        windows: [
          {
            sessionId: "legacy-1",
            route: "/?session=legacy-1",
            title: "Legacy",
            bounds: { x: 100, y: 100, width: 900, height: 700 },
          },
        ],
      }),
    );
    expect(readPersistedSessionWindowsState(tmpDir)).toEqual([
      {
        kind: "session",
        sessionId: "legacy-1",
        route: "/?session=legacy-1",
        title: "Legacy",
        bounds: { x: 100, y: 100, width: 900, height: 700 },
      },
    ]);
  });

  it("does not overwrite persisted snapshot on exit before initial restore runs, and clears it after restore when all windows are closed", () => {
    const seed = makeManager();
    seed.open(HOME_LOGIN, "/?session=sess-keep", "Keep Me");
    mockState.windows[0]!.bounds = { x: 120, y: 90, width: 960, height: 720 };
    mockState.windows[0]!.emit("move");
    seed.saveState(tmpDir, HOME_LOGIN);
    seed.closeAll();
    mockState.reset();

    // Quitting before web login connects (restoreOnce never called) must preserve the disk snapshot.
    const earlyExitManager = makeManager();
    earlyExitManager.saveStateOnceBeforeExit(tmpDir, null);
    earlyExitManager.saveStateOnceBeforeExit(tmpDir, HOME_LOGIN);
    expect(readPersistedSessionWindowsState(tmpDir)).toHaveLength(1);

    // After restoreOnce runs and the user closes all session windows, exit persists [].
    const restoredManager = makeManager();
    restoredManager.restoreOnce(tmpDir, HOME_LOGIN);
    expect(mockState.windows).toHaveLength(1);
    mockState.windows[0]!.destroy();
    restoredManager.saveStateOnceBeforeExit(tmpDir, HOME_LOGIN);
    expect(readPersistedSessionWindowsState(tmpDir)).toEqual([]);
  });
});
