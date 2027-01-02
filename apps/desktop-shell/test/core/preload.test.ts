import vm from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

interface JsdomInstance {
  readonly window: Window & {
    document: Document;
    File: typeof File;
  };
  getInternalVMContext(): vm.Context;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require("jsdom") as {
  JSDOM: new (
    html: string,
    options?: { url?: string; runScripts?: "dangerously" | "outside-only" },
  ) => JsdomInstance;
};

import { APP_ORIGIN, LOADING_PATH, ONBOARDING_PATH } from "../../src/main/core/security.js";
import type { PreloadBootstrapConfig } from "../../src/main/core/types.js";
import {
  bootstrapPreload,
  sanitizeDroppedFolderPath,
  type MainPreloadElectronDeps,
} from "../../src/preload/main-preload.js";
import {
  buildMainWorldBootstrapScript,
  installMainWorldBridge,
  type MainWorldShellEvent,
  type MainWorldWindow,
  type PreloadBridgeTransport,
} from "../../src/preload/main-world-bridge.js";
import { IPC_MEMORY_DIAG_REQUEST, ZOOM_LADDER } from "../../src/shared/contracts.js";

function createConfig(overrides: Partial<PreloadBootstrapConfig> = {}): PreloadBootstrapConfig {
  return {
    appOrigin: APP_ORIGIN,
    onboarding: ONBOARDING_PATH,
    loading: LOADING_PATH,
    isWindows: false,
    isMacos: true,
    supportsNativeDownloads: true,
    supportsSidebarBrowser: true,
    sidebarBrowserVersion: 2,
    zoomLadder: ZOOM_LADDER,
    initialZoomPercent: 100,
    bootId: "boot-1",
    homeOrigin: "http://127.0.0.1:4400",
    homeOriginNonce: "nonce-abc",
    ...overrides,
  };
}

function createFakeTransport() {
  const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const listeners = new Set<(event: MainWorldShellEvent) => void>();
  let folderPathResult = "/Users/alice/projects/demo";
  let pendingNotificationClick: Record<string, string> | null = null;

  const transport: PreloadBridgeTransport = {
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      invokeCalls.push({ command, args });
      if (command === "window_zoom_get") {
        return { percent: 100, ladder: ZOOM_LADDER, revision: 0 };
      }
      if (command === "window_zoom_set") {
        return { percent: Number(args?.percent ?? 100), ladder: ZOOM_LADDER, revision: 1 };
      }
      if (command === "menu_bar_icon_get") {
        return { visible: true, revision: 0 };
      }
      if (command === "menu_bar_icon_set") {
        return { visible: Boolean(args?.visible), revision: 1 };
      }
      if (command === "window_visibility_get") {
        return { hidden: false, focused: true, revision: 0 };
      }
      if (command === "window_chrome_state") {
        return { maximized: false, fullscreen: false };
      }
      if (command === "list_system_fonts") {
        return ["Inter", "SF Pro"];
      }
      if (command === "codex_desktop_installed") {
        return true;
      }
      if (command === "notification_get_state" && args?.includeSounds) {
        return {
          sound: "Tink",
          builtinSounds: [
            { sound: "Tink", available: true },
            { sound: "../bogus", available: true },
          ],
        };
      }
      if (command === "notification_take_click") {
        const next = pendingNotificationClick;
        pendingNotificationClick = null;
        return next;
      }
      return undefined;
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getFolderPath(file) {
      return file ? folderPathResult : "";
    },
  };

  return {
    transport,
    invokeCalls,
    setFolderPathResult(next: string) {
      folderPathResult = next;
    },
    setPendingNotificationClick(next: Record<string, string> | null) {
      pendingNotificationClick = next;
    },
    emit(event: MainWorldShellEvent) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("preload main-world bridge contract", () => {
  it("mounts Embedded page bridge without HomeWeb privileged globals and sets Windows caption DOM", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: `${APP_ORIGIN}${ONBOARDING_PATH}?zoom=125`,
    });
    const win = dom.window as unknown as MainWorldWindow;
    const { transport } = createFakeTransport();

    installMainWorldBridge(
      win,
      dom.window.document,
      transport,
      createConfig({ isWindows: true, isMacos: false }),
    );

    // Synchronously reads `?zoom=125` before async `window_zoom_get` resolves
    expect(
      (win.__codexhostZoom as { getState: () => { percent: number } }).getState().percent,
    ).toBe(125);

    if (dom.window.document.readyState === "loading") {
      await new Promise<void>((resolve) => {
        dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true });
      });
    }

    expect(win.__CODEXHOST_DESKTOP_SHELL__).toBe(true);
    expect(win.__CODEXHOST_ELECTRON_SHELL__).toBe(true);
    expect(win.__CODEXHOST_NATIVE_SHELL__).toBeUndefined();
    // Embedded pages do not claim shell focus authority or inject unfocused pause styles.
    expect(win.__codexhostShellFocusAuthority).toBe(false);
    expect(
      dom.window.document.documentElement.hasAttribute("data-codexhost-window-unfocused"),
    ).toBe(false);
    const embeddedHiddenGateStyle = dom.window.document.getElementById(
      "codexhost-hidden-animation-gate",
    );
    expect(embeddedHiddenGateStyle?.textContent).toContain("html[data-codexhost-window-hidden]");
    expect(embeddedHiddenGateStyle?.textContent).not.toContain("data-codexhost-window-unfocused");
    expect(typeof (win.__codexhostShell as Record<string, unknown>)?.chooseSurface).toBe(
      "function",
    );
    expect(typeof (win.__codexhostShell as Record<string, unknown>)?.getState).toBe("function");
    // After async `window_zoom_get` resolves, syncs to shell-reported zoom
    expect(
      (win.__codexhostZoom as { getState: () => { percent: number } }).getState().percent,
    ).toBe(100);
    expect(win.__codexhostNotifications).toBeUndefined();
    expect(win.__codexhostDownloads).toBeUndefined();
    expect(win.__DSH_HOST_PATHS__).toBeUndefined();
    expect(
      (win.__codexhostShell as { sidebarBrowser?: unknown } | undefined)?.sidebarBrowser,
    ).toBeUndefined();

    expect(dom.window.document.documentElement.hasAttribute("data-codexhost-shell")).toBe(true);
    expect(dom.window.document.documentElement.hasAttribute("data-windows-titlebar")).toBe(true);
    const caption = dom.window.document.getElementById("codexhost-win-caption");
    expect(caption).not.toBeNull();
    expect(caption?.shadowRoot?.querySelectorAll("button").length).toBe(3);
  });

  it("mounts full HomeWeb 24-global contract, dispatches all 4 CustomEvents, updates __codexhostWindowHidden, and resolves folderPath", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://127.0.0.1:4400/?session=s1",
    });
    Object.defineProperty(dom.window.document, "hidden", { value: false, configurable: true });
    const win = dom.window as unknown as MainWorldWindow;
    const fake = createFakeTransport();

    installMainWorldBridge(win, dom.window.document, fake.transport, createConfig());

    // All key globals exist on HomeWeb
    expect(win.__CODEXHOST_DESKTOP_SHELL__).toBe(true);
    expect(win.__CODEXHOST_ELECTRON_SHELL__).toBe(true);
    expect(win.__CODEXHOST_NATIVE_SHELL__).toBeUndefined();
    expect(win.__codexhostDesktopHostSwitcher).toBeDefined();
    expect(typeof (win.__codexhostDesktopHostSwitcher as Record<string, unknown>).navigate).toBe(
      "function",
    );
    expect(typeof (win.__codexhostDesktopHostSwitcher as Record<string, unknown>).returnHome).toBe(
      "function",
    );
    expect(win.__codexhostZoom).toBeDefined();
    expect(win.__codexhostNotifications).toBeDefined();
    expect(win.__codexhostDownloads).toBeDefined();
    expect(win.__codexhostFonts).toBeDefined();
    expect(win.__codexhostWindows).toBeDefined();
    expect(typeof (win.__codexhostWindows as Record<string, unknown>).allowForeground).toBe(
      "function",
    );
    expect(win.__codexhostHostNavigation).toBeDefined();
    expect(win.__codexhostShortcutRecording).toBeDefined();
    expect(win.__codexhostCodexDesktop).toBeDefined();
    expect(typeof win.__codexhostSetDraftInMemory).toBe("function");
    expect(win.__DSH_HOST_PATHS__).toBeDefined();
    expect((win.__codexhostShell as { sidebarBrowser?: unknown })?.sidebarBrowser).toBeDefined();
    const cookieImport = (
      win.__codexhostShell as {
        sidebarBrowser?: {
          cookieImport?: {
            listSources: () => Promise<unknown>;
            listSites: (browserId: string, profileId: string) => Promise<unknown>;
            importSites: (
              browserId: string,
              profileId: string,
              sites: readonly string[],
            ) => Promise<unknown>;
            cancel: () => Promise<unknown>;
            listImported: () => Promise<unknown>;
            removeImportedSite: (site: string) => Promise<unknown>;
            findOffer: (url: string) => Promise<unknown>;
          };
        };
      }
    )?.sidebarBrowser?.cookieImport;
    expect(cookieImport).toBeDefined();
    expect(Object.isFrozen(cookieImport)).toBe(true);
    await cookieImport!.listSources();
    await cookieImport!.listSites("chrome", "Default");
    await cookieImport!.importSites("chrome", "Default", ["github.com"]);
    await cookieImport!.cancel();
    await cookieImport!.listImported();
    await cookieImport!.removeImportedSite("github.com");
    await cookieImport!.findOffer("https://github.com/login");
    expect(
      fake.invokeCalls.filter((call) => call.command.startsWith("sidebar_browser_import_")),
    ).toEqual([
      { command: "sidebar_browser_import_list_sources", args: undefined },
      {
        command: "sidebar_browser_import_list_sites",
        args: { browserId: "chrome", profileId: "Default" },
      },
      {
        command: "sidebar_browser_import_run",
        args: { browserId: "chrome", profileId: "Default", sites: ["github.com"] },
      },
      { command: "sidebar_browser_import_cancel", args: undefined },
      { command: "sidebar_browser_import_manage", args: { action: "list" } },
      { command: "sidebar_browser_import_manage", args: { action: "remove", site: "github.com" } },
      {
        command: "sidebar_browser_import_find_offer",
        args: { url: "https://github.com/login" },
      },
    ]);
    expect(dom.window.document.documentElement.getAttribute("data-platform")).toBe("darwin");

    // No ipcRenderer or Node leakage
    expect(win.ipcRenderer).toBeUndefined();
    expect(win.require).toBeUndefined();

    // 1. Dynamic __codexhostWindowHidden + codexhost:window-hidden-change event
    const hiddenEvents: Array<{ hidden: boolean }> = [];
    win.addEventListener("codexhost:window-hidden-change", (event) => {
      hiddenEvents.push((event as CustomEvent<{ hidden: boolean }>).detail);
    });
    expect(win.__codexhostWindowHidden).toBe(false);
    fake.emit({ type: "window-hidden", hidden: true, revision: 1 });
    expect(win.__codexhostWindowHidden).toBe(true);
    expect(hiddenEvents).toEqual([{ hidden: true }]);
    expect(dom.window.document.documentElement.hasAttribute("data-codexhost-window-hidden")).toBe(
      true,
    );

    // 2. codexhost:menu-command event
    const menuEvents: Array<{ command: string }> = [];
    win.addEventListener("codexhost:menu-command", (event) => {
      menuEvents.push((event as CustomEvent<{ command: string }>).detail);
    });
    fake.emit({ type: "menu-command", commandId: "new-thread" });
    expect(menuEvents).toEqual([{ command: "new-thread" }]);

    // 3. codexhost:sidebar-browser-state event
    const sidebarEvents: unknown[] = [];
    win.addEventListener("codexhost:sidebar-browser-state", (event) => {
      sidebarEvents.push((event as CustomEvent).detail);
    });
    fake.emit({
      type: "sidebar-browser",
      payload: { tabId: "tab-1", kind: "state", loading: false },
    });
    expect(sidebarEvents).toEqual([{ tabId: "tab-1", kind: "state", loading: false }]);

    // 4. codexhost://notification-click pulls via notification_take_click (atomic single-consume)
    const notifEvents: unknown[] = [];
    win.addEventListener("codexhost://notification-click", (event) => {
      notifEvents.push((event as CustomEvent).detail);
    });
    fake.setPendingNotificationClick({ sessionId: "sess-9" });
    fake.emit({ type: "notification-click", payload: { sessionId: "hint-ignored" } });
    await vi.waitFor(() => expect(notifEvents).toEqual([{ sessionId: "sess-9" }]));
    expect(fake.invokeCalls.filter((c) => c.command === "notification_take_click")).toHaveLength(1);

    // Duplicate signal when pendingClick is already null must not dispatch again
    fake.emit({ type: "notification-click", payload: { sessionId: "stale-hint" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(notifEvents).toEqual([{ sessionId: "sess-9" }]);

    const replayedClicks: unknown[] = [];
    const notifications = win.__codexhostNotifications as {
      onClick: (cb: (p: unknown) => void) => () => void;
      getState: (includeSounds?: boolean) => Promise<unknown>;
      setSound: (patch: Record<string, unknown>) => Promise<unknown>;
      previewSound: (override?: Record<string, unknown>) => Promise<boolean>;
      pickSoundFile: () => Promise<string | null>;
      setBadgeCount: (count: number, sessions?: unknown) => Promise<boolean>;
    };
    notifications.onClick((payload) => replayedClicks.push(payload));
    expect(replayedClicks).toEqual([{ sessionId: "sess-9" }]);

    expect(await notifications.getState(true)).toMatchObject({
      sound: "Tink",
      builtinSounds: [{ sound: "Tink", available: true }],
    });
    await notifications.setSound({ sound: "classic", soundVolume: 60 });
    await notifications.previewSound({ sound: "Ping" });
    await notifications.pickSoundFile();
    const badgeSessions = [{ sessionId: "s-1", title: "One", waiting: true }];
    await notifications.setBadgeCount(1, badgeSessions);
    expect(
      fake.invokeCalls.filter(
        (c) =>
          c.command === "notification_set_sound" ||
          c.command === "notification_preview_sound" ||
          c.command === "notification_pick_sound_file" ||
          c.command === "notification_set_badge_count",
      ),
    ).toEqual([
      { command: "notification_set_sound", args: { patch: { sound: "classic", soundVolume: 60 } } },
      { command: "notification_preview_sound", args: { patch: { sound: "Ping" } } },
      { command: "notification_pick_sound_file", args: undefined },
      { command: "notification_set_badge_count", args: { count: 1, sessions: badgeSessions } },
    ]);

    // Verify elevated drag style specificity and reduced-motion zoom toast CSS
    const dragStyle = dom.window.document.getElementById("codexhost-electron-drag-style");
    expect(dragStyle?.textContent).toContain(
      "html[data-codexhost-shell] header[data-window-drag][tabindex='-1']{-webkit-app-region:drag;}",
    );
    await (win.__codexhostZoom as { setPercent: (p: number) => Promise<unknown> }).setPercent(110);
    const toastStyle = dom.window.document
      .getElementById("codexhost-zoom-toast")
      ?.shadowRoot?.querySelector("style")?.textContent;
    expect(toastStyle).toContain("@media (prefers-reduced-motion:reduce)");

    // Download pending queue coalesces non-terminal progress and replays on subscribe
    fake.emit({ type: "download", payload: { id: "d1", phase: "progress", receivedBytes: 10 } });
    fake.emit({ type: "download", payload: { id: "d1", phase: "progress", receivedBytes: 50 } });
    fake.emit({
      type: "download",
      payload: { id: "d1", phase: "completed", filePath: "/tmp/a.zip" },
    });
    const dlEvents: unknown[] = [];
    (win.__codexhostDownloads as { subscribe: (cb: (e: unknown) => void) => () => void }).subscribe(
      (ev) => dlEvents.push(ev),
    );
    expect(dlEvents).toEqual([
      { id: "d1", phase: "progress", receivedBytes: 50 },
      { id: "d1", phase: "completed", filePath: "/tmp/a.zip" },
    ]);

    // folderPath uses transport.getFolderPath (webUtils.getPathForFile) for File instances
    const file = new win.File(["x"], "demo");
    const hostPaths = win.__DSH_HOST_PATHS__ as {
      pathFor: (f: unknown) => string;
      folderPath: (f: unknown) => Promise<string>;
    };
    expect(hostPaths.pathFor(file)).toBe("");
    expect(await hostPaths.folderPath(file)).toBe("/Users/alice/projects/demo");
    expect(await hostPaths.folderPath("not-a-file")).toBe("");
    fake.setFolderPathResult("/bad\u0000path");
    expect(await hostPaths.folderPath(file)).toBe("");
    fake.setFolderPathResult("a".repeat(4097));
    expect(await hostPaths.folderPath(file)).toBe("");
  });

  it("exposes the macOS menu bar icon bridge only on macOS main web pages and syncs visibility", async () => {
    const makeWindow = (url: string) =>
      new JSDOM("<!doctype html><html><body></body></html>", { url })
        .window as unknown as MainWorldWindow;

    const windowsWin = makeWindow("http://127.0.0.1:4400/");
    installMainWorldBridge(
      windowsWin,
      (windowsWin as unknown as { document: Document }).document,
      createFakeTransport().transport,
      createConfig({ isMacos: false, isWindows: true }),
    );
    expect(windowsWin.__codexhostMenuBarIcon).toBeUndefined();

    const embeddedWin = makeWindow(`${APP_ORIGIN}${LOADING_PATH}`);
    installMainWorldBridge(
      embeddedWin,
      (embeddedWin as unknown as { document: Document }).document,
      createFakeTransport().transport,
      createConfig({ initialMenuBarIconVisible: false }),
    );
    expect(embeddedWin.__codexhostMenuBarIcon).toBeUndefined();

    const win = makeWindow("http://127.0.0.1:4400/");
    const fake = createFakeTransport();
    const doc = (win as unknown as { document: Document }).document;
    installMainWorldBridge(
      win,
      doc,
      fake.transport,
      createConfig({ initialMenuBarIconVisible: false }),
    );
    const bridge = win.__codexhostMenuBarIcon as {
      getState: () => { visible: boolean };
      refresh: () => Promise<{ visible: boolean }>;
      setVisible: (visible: boolean) => Promise<{ visible: boolean }>;
      subscribe: (listener: (state: { visible: boolean }) => void) => () => void;
    };
    expect(bridge).toBeDefined();
    // Reads the shell-provided initial state synchronously so the row does not flash.
    expect(bridge.getState()).toEqual({ visible: false });
    await vi.waitFor(() => expect(bridge.getState()).toEqual({ visible: true }));
    expect(fake.invokeCalls).toContainEqual({ command: "menu_bar_icon_get", args: undefined });

    const states: Array<{ visible: boolean }> = [];
    const unsubscribe = bridge.subscribe((state) => states.push(state));
    expect(await bridge.setVisible(false)).toEqual({ visible: false });
    expect(fake.invokeCalls).toContainEqual({
      command: "menu_bar_icon_set",
      args: { visible: false },
    });
    expect(states).toEqual([{ visible: false }]);
    unsubscribe();
    // An older revision from `menu_bar_icon_get` does not roll back the newer write.
    expect(await bridge.refresh()).toEqual({ visible: false });
    expect(await bridge.setVisible(true)).toEqual({ visible: true });
    expect(states).toEqual([{ visible: false }]);
  });

  it("gates the macOS menu bar icon bridge on the main window and home origin", async () => {
    const makeWindow = (url: string) =>
      new JSDOM("<!doctype html><html><body></body></html>", { url })
        .window as unknown as MainWorldWindow;
    const mount = (win: MainWorldWindow, overrides: Partial<PreloadBootstrapConfig> = {}) => {
      const fake = createFakeTransport();
      installMainWorldBridge(
        win,
        (win as unknown as { document: Document }).document,
        fake.transport,
        createConfig(overrides),
      );
      return fake;
    };
    type MenuBarBridge = {
      getState: () => { visible: boolean };
      refresh: () => Promise<{ visible: boolean }>;
      setVisible: (visible: boolean) => Promise<{ visible: boolean }>;
      subscribe: (listener: (state: { visible: boolean }) => void) => () => void;
    };

    // Standalone session windows and remote peer pages never get the bridge.
    const sessionWin = makeWindow("http://127.0.0.1:4400/");
    mount(sessionWin, { isMainWindow: false });
    expect(sessionWin.__codexhostMenuBarIcon).toBeUndefined();

    const remoteWin = makeWindow("http://10.0.0.8:4400/");
    mount(remoteWin);
    expect(remoteWin.__codexhostMenuBarIcon).toBeUndefined();

    const win = makeWindow("http://127.0.0.1:4400/");
    const fake = mount(win);
    const first = win.__codexhostMenuBarIcon as MenuBarBridge;
    await vi.waitFor(() => expect(first.getState()).toEqual({ visible: true }));
    const staleStates: Array<{ visible: boolean }> = [];
    first.subscribe((state) => staleStates.push(state));
    expect(await first.setVisible(false)).toEqual({ visible: false });

    // Leaving the home origin removes the bridge.
    fake.emit({ type: "home-origin", origin: "http://10.0.0.8:4400" });
    expect(win.__codexhostMenuBarIcon).toBeUndefined();

    // Returning installs a fresh bridge: cached state, no inherited listeners or revisions.
    fake.emit({ type: "home-origin", origin: "http://127.0.0.1:4400" });
    const restored = win.__codexhostMenuBarIcon as MenuBarBridge;
    expect(restored).not.toBe(first);
    expect(restored.getState()).toEqual({ visible: false });
    await vi.waitFor(() => expect(restored.getState()).toEqual({ visible: true }));
    const states: Array<{ visible: boolean }> = [];
    restored.subscribe((state) => states.push(state));
    expect(await restored.setVisible(false)).toEqual({ visible: false });
    expect(states).toEqual([{ visible: false }]);
    // The listener of the removed bridge is not carried over, and an older revision from
    // `menu_bar_icon_get` still does not roll back the newer write.
    expect(await restored.refresh()).toEqual({ visible: false });
    expect(staleStates).toEqual([{ visible: false }]);
  });

  it("sanitizes dropped folder paths and exposes __codexhostShell synchronously on embedded pages without racing", async () => {
    expect(sanitizeDroppedFolderPath("/Users/alice/workspace")).toBe("/Users/alice/workspace");
    expect(sanitizeDroppedFolderPath("a".repeat(4096))).toHaveLength(4096);
    expect(sanitizeDroppedFolderPath("")).toBe("");
    expect(sanitizeDroppedFolderPath("a".repeat(4097))).toBe("");
    expect(sanitizeDroppedFolderPath("/tmp/bad\nline")).toBe("");
    expect(sanitizeDroppedFolderPath("/tmp/bad\u0000null")).toBe("");
    expect(sanitizeDroppedFolderPath("/tmp/bad\u007fdel")).toBe("");
    expect(sanitizeDroppedFolderPath(null)).toBe("");

    // Embedded page: bootstrapPreload exposes __codexhostShell synchronously before executeJavaScript resolves
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: `${APP_ORIGIN}${LOADING_PATH}`,
      runScripts: "outside-only",
    });
    const exposed = new Map<string, unknown>();
    let capturedScript = "";
    const ipcInvokes: Array<{ channel: string; args: unknown[] }> = [];
    const deps: MainPreloadElectronDeps = {
      contextBridge: {
        exposeInMainWorld(key, api) {
          exposed.set(key, api);
          Object.defineProperty(dom.window, key, {
            value: api,
            writable: false,
            configurable: false,
          });
        },
      },
      ipcRenderer: {
        sendSync: () => createConfig(),
        invoke: async (channel, ...args) => {
          ipcInvokes.push({ channel, args });
          return { status: "starting" };
        },
        on: () => {},
      },
      webFrame: {
        executeJavaScript: async (code) => {
          capturedScript = code;
        },
      },
      webUtils: {
        getPathForFile: () => "/tmp/bad\u0007bell",
      },
    };

    bootstrapPreload(deps, dom.window);

    // Synchronously available before executeJavaScript runs (prevents loading/onboarding first-frame race)
    const syncShell = (dom.window as unknown as Record<string, unknown>).__codexhostShell as {
      getState: () => Promise<unknown>;
      retry: () => Promise<unknown>;
    };
    expect(syncShell).toBeDefined();
    expect(await syncShell.getState()).toEqual({ status: "starting" });
    expect(ipcInvokes).toEqual([{ channel: "codexhost:cmd:get_state", args: [undefined] }]);

    // Running the deferred main-world script does not throw on the read-only __codexhostShell
    expect(() => vm.runInContext(capturedScript, dom.getInternalVMContext())).not.toThrow();
    expect((dom.window as unknown as MainWorldWindow).__CODEXHOST_ELECTRON_SHELL__).toBe(true);
    expect((dom.window as unknown as MainWorldWindow).__CODEXHOST_NATIVE_SHELL__).toBeUndefined();

    // Main web page: does NOT eagerly freeze __codexhostShell via contextBridge
    const mainWebDom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://127.0.0.1:4400/",
    });
    const mainWebExposed = new Set<string>();
    bootstrapPreload(
      {
        ...deps,
        contextBridge: {
          exposeInMainWorld(key) {
            mainWebExposed.add(key);
          },
        },
      },
      mainWebDom.window,
    );
    expect(mainWebExposed.has("__codexhostShell")).toBe(false);
  });

  it("declines queued hostRoute after 5s timeout when unsubscribed, and uninstalls HomeWeb bridges on remote origin sync", () => {
    vi.useFakeTimers();
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://127.0.0.1:4400/?session=s1",
    });
    Object.defineProperty(dom.window.document, "hidden", { value: false, configurable: true });
    const win = dom.window as unknown as MainWorldWindow;
    const fake = createFakeTransport();

    installMainWorldBridge(win, dom.window.document, fake.transport, createConfig());

    // Queue a hostRoute with no subscriber -> after 5000ms declines via resolve_host_route_dispatch
    fake.emit({ type: "host-route", route: "/?session=s2", revision: 7 });
    vi.advanceTimersByTime(4999);
    expect(fake.invokeCalls.some((c) => c.command === "resolve_host_route_dispatch")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(
      fake.invokeCalls.some(
        (c) =>
          c.command === "resolve_host_route_dispatch" &&
          c.args?.revision === 7 &&
          c.args?.accepted === false,
      ),
    ).toBe(true);

    // Syncing homeOrigin to a different origin uninstalls all HomeWeb-only bridges
    const syncHomeOrigin = win.__codexhostSyncHomeOrigin as (nonce: string, origin: string) => void;
    // Wrong nonce does nothing
    syncHomeOrigin("wrong-nonce", "http://127.0.0.1:9999");
    expect(win.__codexhostNotifications).toBeDefined();

    // Correct nonce uninstalls HomeWeb bridges while keeping host switcher & openSession
    syncHomeOrigin("nonce-abc", "http://127.0.0.1:9999");
    expect(win.__codexhostNotifications).toBeUndefined();
    expect(win.__codexhostDownloads).toBeUndefined();
    expect(win.__codexhostCodexDesktop).toBeUndefined();
    expect(win.__codexhostFonts).toBeUndefined();
    expect(win.__codexhostHostNavigation).toBeUndefined();
    expect(win.__codexhostShell).toBeUndefined();
    expect(win.__DSH_HOST_PATHS__).toBeUndefined();
    expect(win.__codexhostSetDraftInMemory).toBeUndefined();
    expect(win.__codexhostDesktopHostSwitcher).toBeDefined();
    expect(typeof (win.__codexhostDesktopHostSwitcher as Record<string, unknown>).getState).toBe(
      "function",
    );
    expect(typeof (win.__codexhostDesktopHostSwitcher as Record<string, unknown>).returnHome).toBe(
      "function",
    );
    expect(
      (win.__codexhostDesktopHostSwitcher as Record<string, unknown>).navigate,
    ).toBeUndefined();
    expect(typeof (win.__codexhostWindows as Record<string, unknown>).openSession).toBe("function");
    expect((win.__codexhostWindows as Record<string, unknown>).allowForeground).toBeUndefined();
  });

  it("serializes cleanly via buildMainWorldBootstrapScript and consumes one-time claim token", () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://127.0.0.1:4400/",
      runScripts: "outside-only",
    });
    const fake = createFakeTransport();
    const claimKey = "__codexhostBridgeClaim_test";
    const claimToken = "tok-secret-123";
    let claimed = false;

    const claimer = Object.freeze({
      claim(token: unknown) {
        if (claimed || token !== claimToken) return null;
        claimed = true;
        return fake.transport;
      },
    });
    Object.defineProperty(dom.window, claimKey, {
      value: claimer,
      configurable: false,
      writable: false,
    });

    const script = buildMainWorldBootstrapScript(claimKey, claimToken, createConfig());
    const context = dom.getInternalVMContext();
    vm.runInContext(script, context);

    const win = dom.window as unknown as MainWorldWindow;
    expect(win.__CODEXHOST_DESKTOP_SHELL__).toBe(true);
    expect(win.__codexhostNotifications).toBeDefined();
    // Subsequent claim attempts always return null even with the right token
    expect(claimer.claim(claimToken)).toBeNull();
  });

  it("synchronizes authoritative shell focus/hidden states with revision anti-reordering on main windows and keeps session windows on browser fallback", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://127.0.0.1:4400/?session=s1",
    });
    Object.defineProperty(dom.window.document, "hidden", { value: false, configurable: true });
    const win = dom.window as unknown as MainWorldWindow;
    const root = dom.window.document.documentElement;
    let initialVisibility = { hidden: false, focused: false, revision: 2 };
    const listeners = new Set<(event: MainWorldShellEvent) => void>();
    const transport: PreloadBridgeTransport = {
      invoke: vi.fn(async (command: string) => {
        if (command === "window_visibility_get") return initialVisibility;
        if (command === "window_zoom_get")
          return { percent: 100, ladder: ZOOM_LADDER, revision: 0 };
        if (command === "menu_bar_icon_get") return { visible: true, revision: 0 };
        if (command === "window_chrome_state") return { maximized: false, fullscreen: false };
        return undefined;
      }),
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getFolderPath: () => "",
    };
    const emit = (event: MainWorldShellEvent) => {
      for (const listener of [...listeners]) listener(event);
    };

    const hiddenEvents: Array<{ hidden: boolean }> = [];
    const focusEvents: Array<{ focused: boolean }> = [];
    win.addEventListener("codexhost:window-hidden-change", (event) => {
      hiddenEvents.push((event as CustomEvent<{ hidden: boolean }>).detail);
    });
    win.addEventListener("codexhost:window-focus-change", (event) => {
      focusEvents.push((event as CustomEvent<{ focused: boolean }>).detail);
    });

    installMainWorldBridge(win, dom.window.document, transport, createConfig());
    expect(win.__codexhostShellFocusAuthority).toBe(true);

    // Initial reload sync pulls unfocused visible state from shell.
    await vi.waitFor(() => expect(win.__codexhostWindowFocused).toBe(false));
    expect(root.hasAttribute("data-codexhost-window-unfocused")).toBe(true);
    expect(root.hasAttribute("data-codexhost-window-hidden")).toBe(false);
    expect(hiddenEvents).toEqual([]);
    expect(focusEvents).toEqual([{ focused: false }]);

    // Stale lower revision is ignored.
    emit({ type: "window-hidden", hidden: false, focused: true, revision: 1 });
    expect(win.__codexhostWindowFocused).toBe(false);
    expect(root.hasAttribute("data-codexhost-window-unfocused")).toBe(true);

    // Transitioning unfocused -> hidden clears unfocused and sets hidden.
    emit({ type: "window-hidden", hidden: true, focused: false, revision: 3 });
    expect(win.__codexhostWindowHidden).toBe(true);
    expect(win.__codexhostWindowFocused).toBe(false);
    expect(root.hasAttribute("data-codexhost-window-hidden")).toBe(true);
    expect(root.hasAttribute("data-codexhost-window-unfocused")).toBe(false);
    expect(hiddenEvents).toEqual([{ hidden: true }]);
    expect(focusEvents).toEqual([{ focused: false }]);

    // Restoring to focused clears both attributes and dispatches both events.
    emit({ type: "window-hidden", hidden: false, focused: true, revision: 4 });
    expect(win.__codexhostWindowHidden).toBe(false);
    expect(win.__codexhostWindowFocused).toBe(true);
    expect(root.hasAttribute("data-codexhost-window-hidden")).toBe(false);
    expect(root.hasAttribute("data-codexhost-window-unfocused")).toBe(false);
    expect(hiddenEvents).toEqual([{ hidden: true }, { hidden: false }]);
    expect(focusEvents).toEqual([{ focused: false }, { focused: true }]);

    // Session windows do not receive live focus IPC, so they disable shell focus authority.
    initialVisibility = { hidden: false, focused: false, revision: 0 };
    const sessionDom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://127.0.0.1:4400/?session=s2",
    });
    const sessionWin = sessionDom.window as unknown as MainWorldWindow;
    installMainWorldBridge(
      sessionWin,
      sessionDom.window.document,
      transport,
      createConfig({ isMainWindow: false }),
    );
    expect(sessionWin.__codexhostShellFocusAuthority).toBe(false);
    expect(sessionWin.__codexhostWindowFocused).toBeUndefined();
    await Promise.resolve();
    expect(
      sessionDom.window.document.documentElement.hasAttribute("data-codexhost-window-unfocused"),
    ).toBe(false);
  });

  it("samples jsHeapUsedKiB in main-web preload without invoking DOM traversal or reading page privacy fields", async () => {
    const dom = new JSDOM(
      "<!doctype html><html><head><title>Secret Chat</title></head><body></body></html>",
      {
        url: "http://127.0.0.1:4400/?session=secret-thread",
      },
    );
    const queryAllSpy = vi.spyOn(dom.window.document, "querySelectorAll");
    const getAnimationsSpy = vi.fn(() => []);
    Object.defineProperty(dom.window.document, "getAnimations", {
      value: getAnimationsSpy,
      configurable: true,
    });
    Object.defineProperty(dom.window, "performance", {
      value: { memory: { usedJSHeapSize: 32 * 1024 * 1024 } },
      configurable: true,
    });

    const listeners = new Map<string, Array<(event: unknown, payload: unknown) => void>>();
    const invokeCalls: Array<{ channel: string; args: unknown[] }> = [];
    const deps: MainPreloadElectronDeps = {
      contextBridge: { exposeInMainWorld: vi.fn() },
      ipcRenderer: {
        sendSync: () => createConfig({ isMainWindow: true }),
        invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
          invokeCalls.push({ channel, args });
          return undefined;
        }),
        on: (channel, listener) => {
          const list = listeners.get(channel) ?? [];
          list.push(listener);
          listeners.set(channel, list);
        },
      },
      webFrame: { executeJavaScript: vi.fn(async () => {}) },
      webUtils: { getPathForFile: () => "" },
      getProcessMemoryInfo: async () => ({ private: 180_000, residentSet: 200_000, shared: 4_000 }),
    };

    bootstrapPreload(deps, dom.window);
    for (const listener of listeners.get(IPC_MEMORY_DIAG_REQUEST) ?? []) {
      listener({}, undefined);
    }
    await vi.waitFor(() => {
      expect(invokeCalls).toHaveLength(1);
    });
    expect(invokeCalls[0]).toEqual({
      channel: "codexhost:cmd:memory_diagnostic_report",
      args: [
        {
          sample: {
            private: 180_000,
            residentSet: 200_000,
            shared: 4_000,
            jsHeapUsedKiB: 32_768,
          },
        },
      ],
    });
    expect(queryAllSpy).not.toHaveBeenCalled();
    expect(getAnimationsSpy).not.toHaveBeenCalled();
  });

  it("scopes Electron no-drag rules to titlebar drag containers and overlays instead of scrolling content", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <header data-window-drag tabindex="-1">
          <button id="header-btn" type="button">Header</button>
        </header>
        <div class="topbar">
          <a id="topbar-link" href="#">Topbar</a>
        </div>
        <main>
          <button id="content-btn" type="button">Scroll item</button>
          <a id="content-link" href="#">Scroll link</a>
          <div id="content-tabindex" tabindex="0">Card</div>
          <dialog id="closed-dialog"></dialog>
          <dialog id="open-dialog" open></dialog>
          <div id="aria-dialog" role="dialog"></div>
          <div id="aria-alertdialog" role="alertdialog"></div>
          <div id="aria-menu" role="menu"></div>
          <div id="aria-listbox" role="listbox"></div>
          <div id="menu-surface" data-menu-material="solid"></div>
          <div id="explicit-no-drag" data-no-window-drag=""></div>
        </main>
      </body></html>`,
      { url: "http://127.0.0.1:4400/" },
    );
    const win = dom.window as unknown as MainWorldWindow;
    const { transport } = createFakeTransport();

    installMainWorldBridge(
      win,
      dom.window.document,
      transport,
      createConfig({ isWindows: true, isMacos: false }),
    );
    if (dom.window.document.readyState === "loading") {
      await new Promise<void>((resolve) => {
        dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true });
      });
    }

    const doc = dom.window.document;
    expect(doc.getElementById("codexhost-win-caption")).not.toBeNull();

    const css = doc.getElementById("codexhost-electron-drag-style")?.textContent ?? "";
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map((m) => ({
      selector: m[1]!,
      body: m[2]!,
    }));
    const noDragSelectors = rules
      .filter((rule) => rule.body.includes("-webkit-app-region:no-drag"))
      .map((rule) => rule.selector);
    const dragSelectors = rules
      .filter((rule) => rule.body.includes("-webkit-app-region:drag"))
      .map((rule) => rule.selector);

    const matchesAny = (selectorList: string[], el: Element | null) => {
      if (!el) return false;
      return selectorList.some((sel) => el.matches(sel));
    };

    // Ordinary scrollable content controls must NOT receive global no-drag.
    expect(matchesAny(noDragSelectors, doc.getElementById("content-btn"))).toBe(false);
    expect(matchesAny(noDragSelectors, doc.getElementById("content-link"))).toBe(false);
    expect(matchesAny(noDragSelectors, doc.getElementById("content-tabindex"))).toBe(false);
    expect(matchesAny(noDragSelectors, doc.getElementById("closed-dialog"))).toBe(false);

    // Interactive controls inside [data-window-drag] and .topbar stay no-drag.
    expect(matchesAny(noDragSelectors, doc.getElementById("header-btn"))).toBe(true);
    expect(matchesAny(noDragSelectors, doc.getElementById("topbar-link"))).toBe(true);

    // Overlays and explicit no-drag opt-outs keep global no-drag.
    for (const id of [
      "open-dialog",
      "aria-dialog",
      "aria-alertdialog",
      "aria-menu",
      "aria-listbox",
      "menu-surface",
      "explicit-no-drag",
      "codexhost-win-caption",
    ]) {
      expect(matchesAny(noDragSelectors, doc.getElementById(id)), id).toBe(true);
    }

    // header[data-window-drag][tabindex='-1'] retains drag (elevated specificity after no-drag rules).
    expect(dragSelectors.at(-1)).toBe(
      "html[data-codexhost-shell] header[data-window-drag][tabindex='-1']",
    );
    expect(
      matchesAny(dragSelectors, doc.querySelector("header[data-window-drag][tabindex='-1']")),
    ).toBe(true);
    expect(
      matchesAny(noDragSelectors, doc.querySelector("header[data-window-drag][tabindex='-1']")),
    ).toBe(false);
  });

  it("allows native contextmenu events on images while keeping macOS blank-area page menu suppression", () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><div id="blank"></div><img id="preview" src="blob:http://127.0.0.1:4400/img" /></body></html>',
      { url: "http://127.0.0.1:4400/?session=s1" },
    );
    const win = dom.window as unknown as MainWorldWindow;
    const fake = createFakeTransport();

    installMainWorldBridge(
      win,
      dom.window.document,
      fake.transport,
      createConfig({ isMacos: true, isWindows: false }),
    );

    const { MouseEvent } = dom.window as Window & typeof globalThis;
    const img = dom.window.document.getElementById("preview")!;
    const imgEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 60,
    });
    img.dispatchEvent(imgEvent);
    expect(imgEvent.defaultPrevented).toBe(false);
    expect(fake.invokeCalls.some((call) => call.command === "show_page_menu")).toBe(false);

    const blank = dom.window.document.getElementById("blank")!;
    const blankEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 80,
      clientY: 90,
    });
    blank.dispatchEvent(blankEvent);
    expect(blankEvent.defaultPrevented).toBe(true);
    expect(fake.invokeCalls).toContainEqual({
      command: "show_page_menu",
      args: { x: 80, y: 90 },
    });
  });
});
