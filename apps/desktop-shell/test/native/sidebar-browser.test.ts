import { EventEmitter } from "node:events";

import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import type { SidebarBrowserEvent } from "../../src/shared/contracts.js";
import {
  MAX_SIDEBAR_VIEWS,
  SIDEBAR_BROWSER_PARTITION,
  buildSidebarContextMenuTemplate,
  classifySidebarNavigation,
  computeSidebarViewBounds,
  createSidebarBrowserController,
  validateSidebarNavigationUrl,
  validateTabId,
} from "../../src/main/native/sidebar-browser.js";

describe("sidebar navigation policy", () => {
  it.each([
    ["https://github.com/", "allow"],
    ["http://localhost:3000/", "allow"],
    ["http://127.0.0.1:5173/app", "allow"],
    ["file:///etc/passwd", "block"],
    ["javascript:alert(1)", "block"],
    ["data:text/html,<b>x</b>", "block"],
    ["blob:https://github.com/uuid", "block"],
    ["chrome://settings", "block"],
    ["not a url", "block"],
    // CodexHost's own origin and loopback aliases on the same port are allowed.
    ["http://127.0.0.1:4455/api", "allow"],
    ["http://localhost:4455/", "allow"],
    ["http://[::1]:4455/", "allow"],
    ["https://example.com:4455/", "allow"],
  ] as const)("classifies %s as %s", (url, expected) => {
    expect(classifySidebarNavigation(url, true)).toBe(expected);
  });

  it("only allows about:blank before the first HTTP page", () => {
    expect(classifySidebarNavigation("about:blank", false)).toBe("allowInitialBlank");
    expect(classifySidebarNavigation("about:blank", true)).toBe("block");
  });

  it("validates explicit navigation targets", () => {
    expect(validateSidebarNavigationUrl("  https://github.com  ")).toBe("https://github.com/");
    expect(validateSidebarNavigationUrl("http://127.0.0.1:4455/")).toBe("http://127.0.0.1:4455/");
    expect(validateSidebarNavigationUrl("http://localhost:4455/")).toBe("http://localhost:4455/");
    expect(validateSidebarNavigationUrl("http://[::1]:4455/")).toBe("http://[::1]:4455/");
    expect(() => validateSidebarNavigationUrl("https://user:pw@github.com")).toThrow(/credentials/);
    expect(() => validateSidebarNavigationUrl("file:///tmp/x")).toThrow(/not allowed/);
    expect(() => validateSidebarNavigationUrl(`https://a.com/${"x".repeat(17_000)}`)).toThrow(
      /too long/,
    );
  });

  it("validates tab ids", () => {
    expect(() => validateTabId("tab-1:a_b.c")).not.toThrow();
    expect(() => validateTabId("")).toThrow();
    expect(() => validateTabId("tab id")).toThrow(/unsupported/);
    expect(() => validateTabId("x".repeat(193))).toThrow();
  });
});

describe("computeSidebarViewBounds", () => {
  it("scales CSS bounds by the content/viewport ratio and clamps to the window", () => {
    expect(
      computeSidebarViewBounds(
        {
          x: 600,
          y: 40,
          width: 400,
          height: 900,
          visible: true,
          viewportWidth: 1000,
          viewportHeight: 800,
        },
        1250,
        1000,
        1,
      ),
    ).toEqual({ x: 750, y: 50, width: 500, height: 950 });
  });

  it("falls back to the zoom factor when the viewport is unknown", () => {
    expect(
      computeSidebarViewBounds(
        { x: 10, y: 10, width: 100, height: 50, visible: true },
        800,
        600,
        1.25,
      ),
    ).toEqual({
      x: 13,
      y: 13,
      width: 125,
      height: 63,
    });
  });

  it("returns null for empty, off-window or non-finite rects", () => {
    expect(
      computeSidebarViewBounds({ x: 0, y: 0, width: 0, height: 10, visible: true }, 800, 600, 1),
    ).toBeNull();
    expect(
      computeSidebarViewBounds(
        { x: 900, y: 0, width: 100, height: 10, visible: true },
        800,
        600,
        1,
      ),
    ).toBeNull();
    expect(
      computeSidebarViewBounds(
        { x: Number.NaN, y: 0, width: 10, height: 10, visible: true },
        800,
        600,
        1,
      ),
    ).toBeNull();
  });
});

class FakeWebContents extends EventEmitter {
  url = "";
  destroyed = false;
  openHandler: ((details: { url: string }) => { action: string }) | null = null;
  history = { back: false, forward: false };
  readonly navigationHistory = {
    canGoBack: () => this.history.back,
    canGoForward: () => this.history.forward,
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  readonly session = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  };
  readonly loadURL = vi.fn(async (url: string) => {
    this.url = url;
  });
  readonly reload = vi.fn();
  readonly undo = vi.fn();
  readonly redo = vi.fn();
  readonly cut = vi.fn();
  readonly copy = vi.fn();
  readonly paste = vi.fn();
  readonly selectAll = vi.fn();
  readonly copyImageAt = vi.fn();
  readonly close = vi.fn(() => {
    this.destroyed = true;
  });
  isDestroyed() {
    return this.destroyed;
  }
  getURL() {
    return this.url;
  }
  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
    this.openHandler = handler;
  }
}

class FakeView {
  readonly webContents = new FakeWebContents();
  readonly setBounds = vi.fn();
  readonly setVisible = vi.fn();
  constructor(readonly options: unknown) {}
}

function setup(options: { platform?: NodeJS.Platform; locale?: string; hostZoom?: number } = {}) {
  const views: FakeView[] = [];
  const events: SidebarBrowserEvent[] = [];
  const poppedMenus: MenuItemConstructorOptions[][] = [];
  const clipboardWrites: string[] = [];
  const openedExternal: string[] = [];
  const host = {
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentSize: () => [1200, 800],
    isDestroyed: () => false,
    webContents: {
      getZoomFactor: () => options.hostZoom ?? 1,
    },
  };
  let clock = 0;
  const controller = createSidebarBrowserController(
    { emitToMainRenderer: () => {} },
    {
      getMainWindow: () => host as never,
      createView: (viewOptions) => {
        const view = new FakeView(viewOptions);
        views.push(view);
        return view as never;
      },
      emit: (event) => events.push(event),
      now: () => ++clock,
      platform: options.platform ?? "darwin",
      locale: options.locale ?? "zh-CN",
      buildContextMenu: (template) => ({
        popup: () => {
          poppedMenus.push(template);
        },
      }),
      writeClipboardText: (text) => clipboardWrites.push(text),
      openExternal: (url) => {
        openedExternal.push(url);
      },
    },
  );
  return { controller, views, events, host, poppedMenus, clipboardWrites, openedExternal };
}

const VISIBLE = {
  x: 800,
  y: 0,
  width: 400,
  height: 800,
  visible: true,
  viewportWidth: 1200,
  viewportHeight: 800,
};

describe("sidebar browser controller", () => {
  it("creates an isolated view flat on the main window and hides it when not visible", async () => {
    const { controller, views, host } = setup();
    await controller.ensure("tab-1", { ...VISIBLE, visible: false }, "https://github.com");
    const view = views[0]!;
    expect(view.options).toMatchObject({
      webPreferences: {
        partition: SIDEBAR_BROWSER_PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        javascript: true,
      },
    });
    expect(host.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    expect(view.setBounds).not.toHaveBeenCalled();
    expect(view.webContents.loadURL).toHaveBeenCalledWith("https://github.com/");

    await controller.setBounds("tab-1", VISIBLE);
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 800, y: 0, width: 400, height: 800 });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);

    await controller.setBounds("tab-1", { ...VISIBLE, visible: false });
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
  });

  it("denies privileged permissions in the sidebar session", async () => {
    const { controller, views } = setup();
    await controller.ensure("tab-1", VISIBLE);
    const handler = views[0]!.webContents.session.setPermissionRequestHandler.mock.calls[0]![0] as (
      wc: unknown,
      permission: string,
      callback: (granted: boolean) => void,
    ) => void;
    const decide = (permission: string) => {
      let granted: boolean | undefined;
      handler(null, permission, (value) => (granted = value));
      return granted;
    };
    expect(decide("notifications")).toBe(false);
    expect(decide("media")).toBe(false);
    expect(decide("fullscreen")).toBe(true);
  });

  it("turns popups into openTab events and blocks unsafe navigations", async () => {
    const { controller, views, events } = setup();
    await controller.ensure("tab-1", VISIBLE, "https://github.com");
    const contents = views[0]!.webContents;

    expect(contents.openHandler!({ url: "https://example.com/new" })).toEqual({ action: "deny" });
    expect(contents.openHandler!({ url: "file:///etc/hosts" })).toEqual({ action: "deny" });
    expect(contents.openHandler!({ url: "http://localhost:4455/" })).toEqual({ action: "deny" });
    expect(events).toEqual([
      { tabId: "tab-1", kind: "openTab", url: "https://example.com/new" },
      { tabId: "tab-1", kind: "openTab", url: "http://localhost:4455/" },
    ]);

    const blocked = { url: "javascript:alert(1)", isMainFrame: true, preventDefault: vi.fn() };
    contents.emit("will-navigate", blocked);
    expect(blocked.preventDefault).toHaveBeenCalled();
    const allowed = { url: "https://docs.github.com/", isMainFrame: true, preventDefault: vi.fn() };
    contents.emit("will-navigate", allowed);
    expect(allowed.preventDefault).not.toHaveBeenCalled();
    const loopbackRedirect = {
      url: "http://127.0.0.1:4455/?token=x",
      isMainFrame: true,
      preventDefault: vi.fn(),
    };
    contents.emit("will-redirect", loopbackRedirect);
    expect(loopbackRedirect.preventDefault).not.toHaveBeenCalled();
    const blockedRedirect = {
      url: "file:///etc/hosts",
      isMainFrame: true,
      preventDefault: vi.fn(),
    };
    contents.emit("will-redirect", blockedRedirect);
    expect(blockedRedirect.preventDefault).toHaveBeenCalled();
  });

  it("pushes state events with history flags and ignores aborted loads", async () => {
    const { controller, views, events } = setup();
    await controller.ensure("tab-1", VISIBLE, "https://github.com");
    const contents = views[0]!.webContents;
    contents.history.back = true;
    contents.emit("did-start-loading");
    contents.emit("page-title-updated", {}, "GitHub");
    contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://github.com/", true);
    contents.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "https://nope.invalid/",
      true,
    );
    expect(events).toEqual([
      {
        tabId: "tab-1",
        kind: "state",
        url: "https://github.com/",
        loading: true,
        canGoBack: true,
        canGoForward: false,
      },
      {
        tabId: "tab-1",
        kind: "state",
        url: "https://github.com/",
        title: "GitHub",
        canGoBack: true,
        canGoForward: false,
      },
      {
        tabId: "tab-1",
        kind: "state",
        url: "https://nope.invalid/",
        loading: false,
        canGoBack: true,
        canGoForward: false,
        error: "ERR_NAME_NOT_RESOLVED",
      },
    ]);

    await controller.navAction("tab-1", "back");
    expect(contents.navigationHistory.goBack).toHaveBeenCalledTimes(1);
    await controller.navAction("tab-1", "forward");
    expect(contents.navigationHistory.goForward).not.toHaveBeenCalled();
    await controller.navAction("tab-1", "reload");
    expect(contents.reload).toHaveBeenCalledTimes(1);
    await expect(controller.navAction("tab-1", "stop" as never)).rejects.toThrow(/Unsupported/);
  });

  it("evicts the least recently used view beyond the cap and releases on close", async () => {
    const { controller, views, events, host } = setup();
    for (let index = 0; index <= MAX_SIDEBAR_VIEWS; index += 1) {
      await controller.ensure(`tab-${index}`, VISIBLE);
    }
    expect(events).toEqual([{ tabId: "tab-0", kind: "closed" }]);
    expect(views[0]!.webContents.close).toHaveBeenCalled();
    expect(host.contentView.removeChildView).toHaveBeenCalledWith(views[0]);

    await expect(controller.navigate("tab-0", "https://github.com")).rejects.toThrow(
      /has not been created/,
    );
    await controller.close("tab-1");
    expect(views[1]!.webContents.close).toHaveBeenCalled();
    controller.closeAll();
    expect(controller.hasActiveTab()).toBe(false);
    expect(views.every((view) => view.webContents.destroyed)).toBe(true);
  });

  it("rejects ensure without a main window", async () => {
    const controller = createSidebarBrowserController(
      { emitToMainRenderer: () => {} },
      { getMainWindow: () => null, createView: () => new FakeView({}) as never },
    );
    await expect(controller.ensure("tab-1", VISIBLE)).rejects.toThrow(/unavailable/);
  });

  it("tracks hasActiveTab() and inherits the main window initial zoom factor", async () => {
    const { controller, views } = setup({ hostZoom: 1.25 });
    expect(controller.hasActiveTab()).toBe(false);
    await controller.ensure("tab-1", { x: 100, y: 20, width: 200, height: 100, visible: true });
    expect(controller.hasActiveTab()).toBe(true);
    expect(views[0]!.setBounds).toHaveBeenLastCalledWith({
      x: 125,
      y: 25,
      width: 250,
      height: 125,
    });
    await controller.close("tab-1");
    expect(controller.hasActiveTab()).toBe(false);
  });

  it("pops localized context menus with edit, selection, link, image, and navigation actions", async () => {
    const { controller, views, events, poppedMenus, clipboardWrites, openedExternal } = setup({
      locale: "zh-CN",
    });
    await controller.ensure("tab-1", VISIBLE, "https://github.com");
    const contents = views[0]!.webContents;
    contents.history.back = true;
    contents.history.forward = false;

    contents.emit(
      "context-menu",
      {},
      {
        isEditable: true,
        editFlags: {
          canUndo: true,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
        },
        selectionText: "hello",
        linkURL: "https://example.com/docs",
        mediaType: "image",
        srcURL: "https://example.com/logo.png",
        x: 42,
        y: 84,
      },
    );

    expect(poppedMenus).toHaveLength(1);
    const items = poppedMenus[0]!;
    const find = (id: string) => items.find((item) => item.id === id);

    expect(find("undo")).toMatchObject({ label: "撤销", enabled: true });
    expect(find("redo")).toMatchObject({ label: "重做", enabled: false });
    expect(find("cut")).toMatchObject({ label: "剪切", enabled: true });
    expect(find("copy")).toMatchObject({ label: "复制", enabled: true });
    expect(find("paste")).toMatchObject({ label: "粘贴", enabled: true });
    expect(find("select-all")).toMatchObject({ label: "全选", enabled: true });
    expect(find("back")).toMatchObject({ label: "后退", enabled: true });
    expect(find("forward")).toMatchObject({ label: "前进", enabled: false });
    expect(find("reload")).toMatchObject({ label: "重新加载" });

    find("copy-link")!.click!({} as never, undefined, {} as never);
    find("open-link-sidebar")!.click!({} as never, undefined, {} as never);
    find("open-link-external")!.click!({} as never, undefined, {} as never);
    find("copy-image")!.click!({} as never, undefined, {} as never);
    find("copy-image-url")!.click!({} as never, undefined, {} as never);
    find("back")!.click!({} as never, undefined, {} as never);
    find("reload")!.click!({} as never, undefined, {} as never);

    expect(clipboardWrites).toEqual(["https://example.com/docs", "https://example.com/logo.png"]);
    expect(events).toEqual([{ tabId: "tab-1", kind: "openTab", url: "https://example.com/docs" }]);
    expect(openedExternal).toEqual(["https://example.com/docs"]);
    expect(contents.copyImageAt).toHaveBeenCalledWith(42, 84);
    expect(contents.navigationHistory.goBack).toHaveBeenCalledTimes(1);
    expect(contents.reload).toHaveBeenCalledTimes(1);

    // Non-editable selection in English locale + loopback link allows open-in-sidebar
    const enTemplate = buildSidebarContextMenuTemplate({
      locale: "en-US",
      params: {
        isEditable: false,
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: false,
          canCopy: true,
          canPaste: false,
          canDelete: false,
          canSelectAll: false,
          canEditRichly: false,
        },
        selectionText: "selected text",
        linkURL: "http://localhost:4455/internal",
        mediaType: "none",
        srcURL: "",
        x: 0,
        y: 0,
      },
      canGoBack: false,
      canGoForward: true,
      actions: {
        undo: vi.fn(),
        redo: vi.fn(),
        cut: vi.fn(),
        copy: vi.fn(),
        paste: vi.fn(),
        selectAll: vi.fn(),
        copyImageAt: vi.fn(),
        copyText: vi.fn(),
        openInSidebarTab: vi.fn(),
        openExternal: vi.fn(),
        goBack: vi.fn(),
        goForward: vi.fn(),
        reload: vi.fn(),
      },
    });
    expect(enTemplate.find((item) => item.id === "copy")).toMatchObject({
      label: "Copy",
      enabled: true,
    });
    expect(enTemplate.find((item) => item.id === "open-link-sidebar")?.enabled).toBe(true);
    expect(enTemplate.find((item) => item.id === "reload")?.label).toBe("Reload");
  });

  it("handles F5, Ctrl+R, and Alt+Left/Right on non-macOS without hijacking main shortcuts", async () => {
    const winSetup = setup({ platform: "win32" });
    await winSetup.controller.ensure("tab-1", VISIBLE, "https://github.com");
    const contents = winSetup.views[0]!.webContents;
    contents.history.back = true;
    contents.history.forward = true;

    const fireKey = (input: Record<string, unknown>) => {
      const event = { preventDefault: vi.fn() };
      contents.emit("before-input-event", event, {
        type: "keyDown",
        alt: false,
        control: false,
        meta: false,
        shift: false,
        isComposing: false,
        key: "",
        code: "",
        ...input,
      });
      return event;
    };

    expect(fireKey({ key: "F5", code: "F5" }).preventDefault).toHaveBeenCalledTimes(1);
    expect(fireKey({ key: "r", code: "KeyR", control: true }).preventDefault).toHaveBeenCalledTimes(
      1,
    );
    expect(contents.reload).toHaveBeenCalledTimes(2);

    expect(
      fireKey({ key: "ArrowLeft", code: "ArrowLeft", alt: true }).preventDefault,
    ).toHaveBeenCalledTimes(1);
    expect(
      fireKey({ key: "ArrowRight", code: "ArrowRight", alt: true }).preventDefault,
    ).toHaveBeenCalledTimes(1);
    expect(contents.navigationHistory.goBack).toHaveBeenCalledTimes(1);
    expect(contents.navigationHistory.goForward).toHaveBeenCalledTimes(1);

    // Main window shortcut passes through untouched
    expect(
      fireKey({ key: "n", code: "KeyN", control: true }).preventDefault,
    ).not.toHaveBeenCalled();

    // macOS does not attach Windows reload interceptor
    const macSetup = setup({ platform: "darwin" });
    await macSetup.controller.ensure("tab-1", VISIBLE, "https://github.com");
    const macEvent = { preventDefault: vi.fn() };
    macSetup.views[0]!.webContents.emit("before-input-event", macEvent, {
      type: "keyDown",
      key: "F5",
      code: "F5",
      alt: false,
      control: false,
      meta: false,
      shift: false,
      isComposing: false,
    });
    expect(macEvent.preventDefault).not.toHaveBeenCalled();
    expect(macSetup.views[0]!.webContents.reload).not.toHaveBeenCalled();
  });
});
