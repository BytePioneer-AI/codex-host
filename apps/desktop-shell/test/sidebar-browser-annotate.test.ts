import { EventEmitter } from "node:events";

import {
  BROWSER_ANNOTATE_BINDING,
  buildBrowserAnnotateTeardownScript,
} from "@codexhost/shared-contracts/browser-annotation-engine";
import { describe, expect, it, vi } from "vitest";

import { authorizeIpcCommand } from "../src/main/core/security.js";
import {
  createSidebarBrowserController,
  MAX_SIDEBAR_VIEWS,
} from "../src/main/native/sidebar-browser.js";
import type { SidebarBrowserEvent } from "../src/shared/contracts.js";

const home = "http://127.0.0.1:4455/";
const bounds = { x: 0, y: 0, width: 400, height: 600, visible: true };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

class FakeDebugger extends EventEmitter {
  version: string | null = null;
  busy = false;
  teardown?: Promise<void>;
  install?: () => Promise<void>;
  readonly commands: string[] = [];

  isAttached() {
    return this.version !== null;
  }
  attach(version: string) {
    if (this.busy || this.isAttached()) throw new Error("Debugger busy");
    this.version = version;
  }
  detach() {
    this.version = null;
    this.emit("detach", {}, "target closed");
  }
  async sendCommand(method: string, params?: Record<string, unknown>) {
    if (!this.isAttached()) throw new Error("Not attached");
    if (method === "Runtime.evaluate") {
      const cleanup = params?.expression === buildBrowserAnnotateTeardownScript();
      this.commands.push(cleanup ? "teardown" : "install");
      await (cleanup ? this.teardown : this.install?.());
      return { result: { value: true } };
    }
    this.commands.push(method);
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    return {};
  }
  report(data: object) {
    this.emit("message", {}, "Runtime.bindingCalled", {
      name: BROWSER_ANNOTATE_BINDING,
      payload: JSON.stringify(data),
    });
  }
}

class FakeContents extends EventEmitter {
  readonly debugger = new FakeDebugger();
  url = "https://example.org/";
  loading = false;
  crashed = false;
  destroyed = false;
  canBack = true;
  canForward = true;
  readonly navCalls: string[] = [];
  readonly navigationHistory = {
    canGoBack: () => this.canBack,
    canGoForward: () => this.canForward,
    goBack: () => {
      this.navCalls.push("goBack");
    },
    goForward: () => {
      this.navCalls.push("goForward");
    },
  };
  setWindowOpenHandler() {}
  getURL = () => this.url;
  getTitle = () => "Example";
  isLoading = () => this.loading;
  isCrashed = () => this.crashed;
  isDestroyed = () => this.destroyed;
  reload() {
    this.navCalls.push("reload");
  }
  async loadURL(url: string) {
    this.navCalls.push("loadURL");
    this.url = url;
  }
  close() {
    this.destroyed = true;
    if (this.debugger.isAttached()) this.debugger.detach();
  }
}

async function setup() {
  const events: (SidebarBrowserEvent | "focus")[] = [];
  const tabs: FakeContents[] = [];
  const host = {
    isDestroyed: () => false,
    getContentSize: () => [1000, 800],
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { isDestroyed: () => false, focus: () => events.push("focus") },
  };
  let time = 0;
  const sidebar = createSidebarBrowserController(
    { getHomeOrigin: () => home, emitToMainRenderer() {} },
    {
      getMainWindow: () => host as never,
      createView: () => {
        const webContents = new FakeContents();
        tabs.push(webContents);
        return { webContents, setBounds() {}, setVisible() {} } as never;
      },
      emit: (event) => events.push(event),
      now: () => ++time,
    },
  );
  await sidebar.ensure("a", bounds);
  const wc = tabs[0]!;
  return { sidebar, events, tabs, wc, debug: wc.debugger };
}

const state = (active: boolean, tabId = "a") => ({ tabId, kind: "annotateState", active });

describe("native sidebar element picker", () => {
  it("allows only the home Web main window to toggle selection", () => {
    const command = "sidebar_browser_set_annotate";
    const ctx = {
      page: { kind: "web" } as const,
      homeLogin: home,
      activeOrigin: null,
      isMainWindow: true,
    };
    expect(authorizeIpcCommand(command, home, ctx).ok).toBe(true);
    expect(authorizeIpcCommand(command, home, { ...ctx, isMainWindow: false }).ok).toBe(false);
    const remote = "https://remote.example.org";
    expect(authorizeIpcCommand(command, remote, { ...ctx, activeOrigin: remote }).ok).toBe(false);
  });

  it("attaches on demand, focuses before a valid pick and releases on Escape", async () => {
    const { sidebar, events, debug } = await setup();
    expect(debug.isAttached()).toBe(false);
    const token = "00000000-0000-4000-8000-000000000001";
    using random = vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValueOnce(token);
    expect(await sidebar.setAnnotate("a", true)).toBe(true);
    expect(debug.version).toBe("1.3");
    await sidebar.setBounds("a", { ...bounds, visible: false });
    await sidebar.setBounds("a", bounds);
    const pick = { type: "pick", element: { tag: "button", selector: "#buy" } };
    debug.report({ ...pick, token: "stale" });
    expect(events).toEqual([state(true)]);
    debug.report({ ...pick, token });
    expect(events).toEqual([
      state(true),
      "focus",
      {
        kind: "annotated",
        tabId: "a",
        annotation: expect.objectContaining({
          tabId: "a",
          selector: "#buy",
          url: "https://example.org/",
          pageTitle: "Example",
        }),
      },
    ]);
    debug.report({ type: "exit", token });
    expect(events.at(-1)).toEqual(state(false));
    await Promise.resolve();
    expect(debug.isAttached()).toBe(false);
  });

  it.each([false, true])(
    "awaits teardown and respects existing attachment (%s)",
    async (borrowed) => {
      const { sidebar, debug, events } = await setup();
      if (borrowed) debug.attach("existing");
      const gate = deferred();
      debug.teardown = gate.promise;
      expect(await sidebar.setAnnotate("a", true)).toBe(true);
      const stopping = sidebar.setAnnotate("a", false);
      expect(events).toEqual([state(true), state(false)]);
      expect(debug.commands.at(-1)).toBe("teardown");
      expect(debug.isAttached()).toBe(true);
      gate.resolve();
      await stopping;
      expect(debug.isAttached()).toBe(borrowed);
      expect(debug.listenerCount("message")).toBe(0);
      expect(debug.listenerCount("detach")).toBe(0);
    },
  );

  it("recovers from a busy debugger and external detach without duplicate events", async () => {
    const { sidebar, debug, events } = await setup();
    debug.busy = true;
    expect(await sidebar.setAnnotate("a", true)).toBe(false);
    debug.busy = false;
    expect(await sidebar.setAnnotate("a", true)).toBe(true);
    debug.detach();
    expect(events).toEqual([state(true), state(false)]);
    expect(debug.listenerCount("message")).toBe(0);
    expect(await sidebar.setAnnotate("a", true)).toBe(true);
    expect(events.at(-1)).toEqual(state(true));
  });

  it("does not release a new session when a canceled installation finishes late", async () => {
    const { sidebar, debug, events, wc } = await setup();
    const gate = deferred();
    const installing = deferred();
    debug.install = () => {
      installing.resolve();
      return gate.promise;
    };
    const pending = sidebar.setAnnotate("a", true);
    await installing.promise;
    wc.emit("did-start-loading");
    debug.install = undefined;
    expect(await sidebar.setAnnotate("a", true)).toBe(true);
    gate.resolve();
    expect(await pending).toBe(false);
    expect(debug.isAttached()).toBe(true);
    expect(events.at(-1)).toEqual(state(true));
  });

  it("releases an owned debugger if the picker cannot be installed", async () => {
    const { sidebar, debug, events } = await setup();
    debug.install = async () => {
      throw new Error("Context lost");
    };
    expect(await sidebar.setAnnotate("a", true)).toBe(false);
    expect(debug.isAttached()).toBe(false);
    expect(events).toEqual([state(false)]);
  });

  it("rejects unavailable or forbidden pages before attaching", async () => {
    const { sidebar, debug, wc } = await setup();
    await expect(sidebar.setAnnotate("bad id", true)).rejects.toThrow();
    expect(await sidebar.setAnnotate("missing", true)).toBe(false);
    wc.loading = true;
    expect(await sidebar.setAnnotate("a", true)).toBe(false);
    wc.loading = false;
    for (const url of ["about:blank", home, "https://user:pw@example.org/"]) {
      wc.url = url;
      expect(await sidebar.setAnnotate("a", true)).toBe(false);
    }
    expect(debug.isAttached()).toBe(false);
    expect(debug.commands).toEqual([]);
    wc.url = "https://example.org/";
    expect(await sidebar.setAnnotate("a", true)).toBe(true);
    wc.loading = true;
    expect(await sidebar.setAnnotate("a", true)).toBe(false);
    expect(debug.isAttached()).toBe(false);
  });

  it("cancels a pending tab switch on navigation and allows only one active tab", async () => {
    const { sidebar, events, debug, tabs } = await setup();
    await sidebar.ensure("b", bounds);
    await sidebar.setAnnotate("a", true);
    const gate = deferred();
    debug.teardown = gate.promise;
    const enabling = sidebar.setAnnotate("b", true);
    expect(events).toEqual([state(true), state(false)]);
    await sidebar.navAction("b", "reload");
    gate.resolve();
    expect(await enabling).toBe(false);
    expect(tabs[1]!.debugger.isAttached()).toBe(false);
    expect(await sidebar.setAnnotate("b", true)).toBe(true);
    expect(await sidebar.setAnnotate("a", true)).toBe(true);
    expect(events.slice(-3)).toEqual([state(true, "b"), state(false, "b"), state(true)]);
    expect(tabs[1]!.debugger.isAttached()).toBe(false);
  });

  it("ignores subframe changes and aborted loads, but tears down on in-page navigation", async () => {
    const { sidebar, wc, debug, events } = await setup();
    await sidebar.setAnnotate("a", true);
    wc.emit("did-navigate-in-page", {}, wc.url, false);
    wc.emit("did-fail-load", {}, -3, "aborted", wc.url, true);
    wc.emit("did-fail-load", {}, -2, "failed", wc.url, false);
    expect(events).toEqual([state(true)]);
    wc.emit("did-navigate-in-page", {}, wc.url, true);
    expect(events[1]).toEqual(state(false));
    expect(debug.commands.at(-1)).toBe("teardown");
  });

  it.each([
    "navigate",
    "back",
    "back-without-history",
    "forward",
    "forward-without-history",
    "reload",
    "did-start-loading",
  ] as const)("awaits DOM teardown before detaching on %s", async (action) => {
    const { sidebar, wc, debug, events } = await setup();
    await sidebar.setAnnotate("a", true);
    const gate = deferred();
    debug.teardown = gate.promise;
    if (action === "back-without-history") wc.canBack = false;
    if (action === "forward-without-history") wc.canForward = false;

    const pending = (async () => {
      switch (action) {
        case "navigate":
          await sidebar.navigate("a", "https://other.example.org/");
          break;
        case "reload":
          await sidebar.navAction("a", "reload");
          break;
        case "back":
        case "back-without-history":
          await sidebar.navAction("a", "back");
          break;
        case "forward":
        case "forward-without-history":
          await sidebar.navAction("a", "forward");
          break;
        case "did-start-loading":
          wc.emit("did-start-loading");
          break;
      }
    })();

    // Teardown starts while debugger is still attached and before the navigation executes.
    expect(events.slice(0, 2)).toEqual([state(true), state(false)]);
    expect(debug.commands.at(-1)).toBe("teardown");
    expect(debug.isAttached()).toBe(true);
    expect(wc.navCalls).toEqual([]);

    gate.resolve();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(debug.isAttached()).toBe(false);
    if (action === "navigate") expect(wc.navCalls).toEqual(["loadURL"]);
    else if (action === "reload") expect(wc.navCalls).toEqual(["reload"]);
    else if (action === "back") expect(wc.navCalls).toEqual(["goBack"]);
    else if (action === "forward") expect(wc.navCalls).toEqual(["goForward"]);
    else expect(wc.navCalls).toEqual([]);
  });

  it.each([
    "did-navigate",
    "did-fail-load",
    "close",
    "closeAll",
    "evict",
    "render-process-gone",
  ] as const)("exits without evaluating in a discarded page on %s", async (action) => {
    const { sidebar, wc, debug, events } = await setup();
    await sidebar.setAnnotate("a", true);
    switch (action) {
      case "close":
        await sidebar.close("a");
        break;
      case "closeAll":
        sidebar.closeAll();
        break;
      case "evict":
        for (let i = 0; i < MAX_SIDEBAR_VIEWS; i++) await sidebar.ensure(String(i), bounds);
        break;
      case "did-fail-load":
        wc.emit(action, {}, -2, "failed", wc.url, true);
        break;
      case "render-process-gone":
        wc.crashed = true;
        wc.emit(action);
        break;
      default:
        wc.emit(action);
    }
    await Promise.resolve();
    expect(events.slice(0, 2)).toEqual([state(true), state(false)]);
    expect(debug.isAttached()).toBe(false);
    expect(debug.commands).not.toContain("teardown");
  });
});
