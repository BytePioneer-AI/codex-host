import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, rawArgs: unknown) => Promise<unknown>>();
  return {
    handlers,
    ipcMain: {
      on: vi.fn(),
      removeListener: vi.fn(),
      handle: vi.fn(
        (channel: string, handler: (event: unknown, rawArgs: unknown) => Promise<unknown>) => {
          handlers.set(channel, handler);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        handlers.delete(channel);
      }),
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: class {},
  ipcMain: ipcMock.ipcMain,
}));

import {
  IPC_CMD_PREFIX,
  registerShellIpcHandlers,
  type IpcCallerInfo,
  type ShellIpcHandlers,
} from "../../src/main/core/ipc-router.js";
import { createNativeDirectoryPicker } from "../../src/main/native/directory-picker.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeWindow(destroyed = false): BrowserWindow {
  return {
    isDestroyed: () => destroyed,
  } as unknown as BrowserWindow;
}

describe("createNativeDirectoryPicker", () => {
  it("opens the native folder picker with owner window and returns the first chosen directory", async () => {
    const owner = fakeWindow(false);
    const showOpenDialog = vi.fn(
      async (_win: BrowserWindow, _options: OpenDialogOptions): Promise<OpenDialogReturnValue> => ({
        canceled: false,
        filePaths: ["/workspace/alpha", "/workspace/ignored-second"],
      }),
    );
    const showOpenDialogWithoutOwner = vi.fn();

    const pick = createNativeDirectoryPicker({
      getMainWindow: () => owner,
      showOpenDialog,
      showOpenDialogWithoutOwner,
      pathExists: (candidate) => candidate === "/workspace",
    });

    const result = await pick({ defaultPath: "  /workspace  ", title: "  Select folder  " });
    expect(result).toBe("/workspace/alpha");
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
    expect(showOpenDialog).toHaveBeenCalledWith(owner, {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: "/workspace",
      title: "Select folder",
    });
    expect(showOpenDialogWithoutOwner).not.toHaveBeenCalled();
  });

  it("returns null on user cancel or empty filePaths without throwing", async () => {
    const owner = fakeWindow(false);
    const showOpenDialog = vi
      .fn<() => Promise<OpenDialogReturnValue>>()
      .mockResolvedValueOnce({ canceled: true, filePaths: ["/workspace/ignored"] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [] });

    const pick = createNativeDirectoryPicker({
      getMainWindow: () => owner,
      showOpenDialog,
      showOpenDialogWithoutOwner: vi.fn(),
    });

    expect(await pick()).toBeNull();
    expect(await pick()).toBeNull();
  });

  it("ignores missing defaultPath, control characters, and falls back when main window is unavailable", async () => {
    const showOpenDialog = vi.fn();
    const showOpenDialogWithoutOwner = vi.fn(
      async (_options: OpenDialogOptions): Promise<OpenDialogReturnValue> => ({
        canceled: false,
        filePaths: ["/tmp/picked"],
      }),
    );

    const pick = createNativeDirectoryPicker({
      getMainWindow: () => fakeWindow(true),
      showOpenDialog,
      showOpenDialogWithoutOwner,
      pathExists: () => false,
    });

    const picked = await pick({
      defaultPath: "/nonexistent/path",
      title: "bad\u0000title",
    });
    expect(picked).toBe("/tmp/picked");
    expect(showOpenDialog).not.toHaveBeenCalled();
    expect(showOpenDialogWithoutOwner).toHaveBeenCalledWith({
      properties: ["openDirectory", "createDirectory"],
    });
  });

  it("enforces single-flight locking so concurrent calls never open duplicate OS dialogs", async () => {
    const owner = fakeWindow(false);
    const firstDialog = deferred<OpenDialogReturnValue>();
    const secondDialog = deferred<OpenDialogReturnValue>();
    const showOpenDialog = vi
      .fn<() => Promise<OpenDialogReturnValue>>()
      .mockReturnValueOnce(firstDialog.promise)
      .mockReturnValueOnce(secondDialog.promise);

    const pick = createNativeDirectoryPicker({
      getMainWindow: () => owner,
      showOpenDialog,
      showOpenDialogWithoutOwner: vi.fn(),
    });

    const p1 = pick({ title: "First" });
    const p2 = pick({ title: "Concurrent duplicate" });

    expect(await p2).toBeNull();
    expect(showOpenDialog).toHaveBeenCalledTimes(1);

    firstDialog.resolve({ canceled: false, filePaths: ["/workspace/one"] });
    expect(await p1).toBe("/workspace/one");

    // Once the first call settles, a subsequent call opens cleanly.
    const p3 = pick({ title: "After settle" });
    secondDialog.resolve({ canceled: false, filePaths: ["/workspace/two"] });
    expect(await p3).toBe("/workspace/two");
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
  });

  it("releases the single-flight lock if showOpenDialog rejects", async () => {
    const owner = fakeWindow(false);
    const showOpenDialog = vi
      .fn<() => Promise<OpenDialogReturnValue>>()
      .mockRejectedValueOnce(new Error("dialog failed"))
      .mockResolvedValueOnce({ canceled: false, filePaths: ["/workspace/recovered"] });

    const pick = createNativeDirectoryPicker({
      getMainWindow: () => owner,
      showOpenDialog,
      showOpenDialogWithoutOwner: vi.fn(),
    });

    await expect(pick()).rejects.toThrow("dialog failed");
    expect(await pick()).toBe("/workspace/recovered");
  });
});

describe("shell_pick_directory IPC routing & HOME_WEB_MAIN_ONLY security", () => {
  beforeEach(() => {
    ipcMock.handlers.clear();
    vi.clearAllMocks();
  });

  it("authorizes home_web main window, sanitizes options, and rejects remote active_web & session windows", async () => {
    const homeLogin = "http://127.0.0.1:4400/?token=secret";
    const remoteOrigin = "https://remote-peer.example.test/";
    let currentCaller: IpcCallerInfo | null = null;
    const shellPickDirectory = vi.fn(async () => "/workspace/chosen");

    const handlers = {
      resolveCaller: () => currentCaller,
      getPreloadBootstrapConfig: () => null,
      shellPickDirectory,
    } as unknown as ShellIpcHandlers;

    const dispose = registerShellIpcHandlers(handlers);
    try {
      const ipcHandler = ipcMock.handlers.get(`${IPC_CMD_PREFIX}shell_pick_directory`);
      expect(ipcHandler).toBeDefined();

      // 1. Trusted home_web main window succeeds and strips invalid option fields
      currentCaller = {
        webContentsId: 1,
        window: fakeWindow(false),
        label: "main",
        isMainWindow: true,
        frameUrl: "http://127.0.0.1:4400/?session=s1",
        originContext: {
          page: { kind: "web" },
          homeLogin,
          activeOrigin: null,
          isMainWindow: true,
        },
      };
      const picked = await ipcHandler!(
        { sender: { id: 1, getURL: () => "http://127.0.0.1:4400/?session=s1" } },
        { defaultPath: "  /workspace  ", title: 12345 },
      );
      expect(picked).toBe("/workspace/chosen");
      expect(shellPickDirectory).toHaveBeenCalledWith({ defaultPath: "/workspace" });

      // 2. Remote Peer active_web is rejected
      currentCaller = {
        webContentsId: 1,
        window: fakeWindow(false),
        label: "main",
        isMainWindow: true,
        frameUrl: remoteOrigin,
        originContext: {
          page: { kind: "web" },
          homeLogin,
          activeOrigin: remoteOrigin,
          isMainWindow: true,
        },
      };
      await expect(
        ipcHandler!({ sender: { id: 1, getURL: () => remoteOrigin } }, {}),
      ).rejects.toThrow(/not authorized for origin tier active_web/);

      // 3. Standalone session window is rejected even on home_web origin
      currentCaller = {
        webContentsId: 2,
        window: fakeWindow(false),
        label: "session-1",
        isMainWindow: false,
        frameUrl: "http://127.0.0.1:4400/?session=s2",
        originContext: {
          page: { kind: "web" },
          homeLogin,
          activeOrigin: "http://127.0.0.1:4400/",
          isMainWindow: false,
        },
      };
      await expect(
        ipcHandler!({ sender: { id: 2, getURL: () => "http://127.0.0.1:4400/?session=s2" } }, {}),
      ).rejects.toThrow(/only available on the main window/);
    } finally {
      dispose();
    }
  });
});
