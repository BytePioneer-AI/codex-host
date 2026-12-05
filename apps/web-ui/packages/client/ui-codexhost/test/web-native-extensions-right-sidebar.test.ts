// @vitest-environment jsdom
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  HostExtensionRuntimeEntry,
  WebExtensionActiveSession,
  WebExtensionRightSidebarTabContext,
} from "@codexhost/shared-contracts";
import { SlotRegistry } from "../../ui-renderer/src/client/registry.ts";
import { createSidebarRightController } from "../../ui-sidebar-right/src/client/service.ts";
import {
  clearSidebarLayout,
  readSidebarLayout,
  writeSidebarLayout,
} from "../../ui-sidebar-right/src/client/persistence.ts";
import {
  canCloseTab,
  createSidebarRightStore,
  type SidebarRightState,
} from "../../ui-sidebar-right/src/client/stores.ts";
import { SidebarRightTabRegistry } from "../../ui-sidebar-right/src/client/tab-registry.ts";
import { GUIDE_KIND, defaultSeed } from "../../ui-sidebar-right/src/client/contract/seed.ts";
import { GuideBody } from "../../ui-sidebar-right/src/client/tabs/guide/GuideBody.tsx";
import { createWebExtensionApi } from "../src/client/native-extensions/api.ts";
import { startWebNativeExtensionHost } from "../src/client/native-extensions/host.ts";
import {
  rightSidebarTabKind,
  validateRightSidebarIconUrl,
} from "../src/client/native-extensions/right-sidebar.tsx";
import type { WebNativeExtensionRpcClient } from "../src/client/native-extensions/rpc.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface SimpleStore<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
  set(next: T): void;
}

function createSimpleStore<T>(initial: T): SimpleStore<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function createEntry(id = "sample-ext"): HostExtensionRuntimeEntry {
  return {
    id,
    activationId: "00000000-0000-4000-8000-000000000001",
    digest: "a".repeat(64),
    installedAt: "2026-12-01T00:00:00.000Z",
    settingsRevision: 1,
    manifest: {
      manifestVersion: 2,
      id,
      name: { en: "Sample", "zh-CN": "示例" },
      version: "1.0.0",
      description: { en: "Sample", "zh-CN": "示例" },
      web: { apiVersion: 1, entry: "web/index.mjs" },
    },
  };
}

function createMockRpc(): WebNativeExtensionRpcClient {
  return {
    snapshot: vi.fn(),
    settingsGet: vi.fn(),
    settingsSet: vi.fn(),
    backendInvoke: vi.fn(),
  };
}

function createRealRightSidebarSlots(cordis: Context): SlotRegistry {
  const slots = new SlotRegistry(cordis);
  const Empty = () => null;
  // Declare the real right-sidebar slot hierarchy used in production.
  slots.register(
    {
      name: "root" as never,
      children: {
        rightbar: { kind: "single", scope: "root" },
      },
    } as never,
    Empty as never,
  );
  slots.register(
    {
      name: "rightbar" as never,
      children: {
        "rightbar.session": { kind: "single", scope: "session" },
      },
    } as never,
    Empty as never,
  );
  slots.register(
    {
      name: "rightbar.session" as never,
      children: {
        "sidebar.right.pane.tab": { kind: "keyed", scope: "session" },
        "sidebar.right.pane.tab.title": { kind: "keyed", scope: "session" },
        "sidebar.right.strip.action": { kind: "list", scope: "session" },
      },
    } as never,
    Empty as never,
  );
  return slots;
}

function createRightSidebarHarness() {
  const cordis = new Context();
  const slots = createRealRightSidebarSlots(cordis);
  const tabs = new SidebarRightTabRegistry(cordis);
  tabs.register({
    id: "@builtin/guide",
    kind: GUIDE_KIND,
    priority: "builtin",
    title: () => "Start",
  });
  tabs.register({
    id: "@builtin/files",
    kind: "files",
    priority: "builtin",
    title: () => "Files",
    guide: [{ id: "open", order: 10, title: () => "Workspace Files" }],
  });
  tabs.register({
    id: "@builtin/browser",
    kind: "browser",
    multiple: true,
    priority: "builtin",
    title: () => "Browser",
    guide: [{ id: "new", order: 30, title: () => "Browser" }],
  });

  const pinnedRecords: Array<{ address: string; signal: AbortSignal }> = [];
  const { controller, adopt, show } = createSidebarRightController(
    tabs,
    (address, signal) => {
      pinnedRecords.push({ address, signal });
    },
    {
      autoFullscreen: () => false,
      openWithFocus: (_sessionId, open) => {
        open();
      },
      closeWithFocus: (_sessionId, _paneId, close) => {
        close();
      },
    },
  );
  const storeHandle = createSidebarRightStore(() => defaultSeed(tabs));
  const releases: Array<() => void> = [];

  const mountSession = (sessionId: string) => {
    const instance = storeHandle.create(sessionId);
    instance.actions.open(sessionId);
    releases.push(adopt(sessionId as SessionId, instance));
    show(sessionId as SessionId);
    return instance;
  };

  let activeLocale = "en";
  const localeListeners = new Set<() => void>();
  let activeScheme: "light" | "dark" = "light";
  const themeListeners = new Set<() => void>();

  const sessionsStore = createSimpleStore({
    byId: {
      s1: {
        id: "s1",
        displayTitle: "Session One",
        cwd: "/repo/worktree-a",
        running: false,
        blank: false,
        retainedBy: { mainView: 1 },
      },
      s2: {
        id: "s2",
        displayTitle: "Session Two",
        cwd: "/repo/worktree-b",
        running: false,
        blank: false,
        retainedBy: {},
      },
    } as Record<
      string,
      {
        id: string;
        displayTitle: string;
        cwd?: string;
        running: boolean;
        blank: boolean;
        retainedBy: { mainView?: number };
      }
    >,
  });
  const workspacesStore = createSimpleStore({
    items: [{ workspaceId: "ws-1", path: "/repo/main", sessionIds: ["s1", "s2"] }],
  });

  const services: Record<string, unknown> = {
    slots,
    sidebarRight: controller,
    sidebarRightTabs: tabs,
    sessions: { list: sessionsStore },
    workspaces: { list: workspacesStore },
    locale: {
      getLocale: () => ({ active: activeLocale }),
      subscribe(listener: () => void) {
        localeListeners.add(listener);
        return () => {
          localeListeners.delete(listener);
        };
      },
    },
    theme: {
      getTheme: () => ({ active: { colorScheme: activeScheme } }),
    },
  };

  const ctx = {
    get(name: string) {
      return services[name];
    },
    on(event: string, listener: () => void) {
      if (event !== "theme/change") return () => undefined;
      themeListeners.add(listener);
      return () => {
        themeListeners.delete(listener);
      };
    },
  } as unknown as Context;

  const findSlotComponent = (
    name: "sidebar.right.pane.tab" | "sidebar.right.pane.tab.title",
    key: string,
  ): ComponentType<Record<string, unknown>> | undefined => {
    const entry = slots.entries(name).find((item) => item.options.key === key);
    return entry?.component as ComponentType<Record<string, unknown>> | undefined;
  };

  return {
    ctx,
    cordis,
    tabs,
    controller,
    slots,
    pinnedRecords,
    sessionsStore,
    findSlotComponent,
    mountSession,
    show,
    setLocale(next: string) {
      activeLocale = next;
      for (const listener of [...localeListeners]) listener();
    },
    setColorScheme(next: "light" | "dark") {
      activeScheme = next;
      for (const listener of [...themeListeners]) listener();
    },
    async cleanup() {
      for (const release of releases.splice(0)) release();
      controller.tabDomain.dispose();
      await cordis.fiber.dispose();
    },
  };
}

afterEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("WebExtensionApi rightSidebar", () => {
  it("isolates extension tab namespaces even when colliding with built-in kinds like files or browser", async () => {
    const harness = createRightSidebarHarness();
    const extA = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("ext-a"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const extB = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("ext-b"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });

    const disposeA1 = extA.api.rightSidebar!.registerTab({
      id: "files",
      title: { en: "Ext A Files", "zh-CN": "扩展 A 文件" },
      description: { en: "Custom files view", "zh-CN": "自定义文件视图" },
      render: () => undefined,
    });
    const disposeA2 = extA.api.rightSidebar!.registerTab({
      id: "browser",
      title: { en: "Ext A Browser", "zh-CN": "扩展 A 浏览器" },
      showInGuide: false,
      render: () => undefined,
    });
    const disposeB1 = extB.api.rightSidebar!.registerTab({
      id: "files",
      title: { en: "Ext B Files", "zh-CN": "扩展 B 文件" },
      render: () => undefined,
    });

    expect(harness.tabs.get("files")?.id).toBe("@builtin/files");
    expect(harness.tabs.get("browser")?.id).toBe("@builtin/browser");
    expect(harness.tabs.get(rightSidebarTabKind("ext-a", "files"))?.id).toBe(
      "cx-ext-right-tab:ext-a:files",
    );
    expect(harness.tabs.get(rightSidebarTabKind("ext-b", "files"))?.id).toBe(
      "cx-ext-right-tab:ext-b:files",
    );

    expect(harness.tabs.guide().map((entry) => entry.kind)).toEqual([
      "files",
      "browser",
      "cx-ext-right-tab:ext-a:files",
      "cx-ext-right-tab:ext-b:files",
    ]);

    disposeA1();
    disposeA2();
    disposeB1();
    extA.reclaim();
    extB.reclaim();
    await harness.cleanup();
  });

  it("validates icon URLs strictly against page origin, deployment subpath, and permitted data:image types", () => {
    const options = {
      extensionId: "sample-ext",
      activationId: "00000000-0000-4000-8000-000000000001",
      digest: "a".repeat(64),
      origin: "https://web.example.test",
      document: { baseURI: "https://web.example.test/subpath/" },
    };

    const validAsset =
      "https://web.example.test/subpath/api/extensions/assets/sample-ext/00000000-0000-4000-8000-000000000001/" +
      "a".repeat(64) +
      "/assets/icon.png";
    expect(validateRightSidebarIconUrl(validAsset, options)).toBe(validAsset);
    expect(validateRightSidebarIconUrl("data:image/png;base64,iVBORw0KGgo=", options)).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(
      validateRightSidebarIconUrl(
        "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>",
        options,
      ),
    ).toContain("data:image/svg+xml");

    // Mutating document.baseURI to an external origin cannot widen allowed origins.
    const spoofedBaseOptions = {
      ...options,
      origin: "https://web.example.test",
      document: { baseURI: "https://evil.test/" },
    };
    expect(() =>
      validateRightSidebarIconUrl(
        "https://evil.test/api/extensions/assets/sample-ext/00000000-0000-4000-8000-000000000001/" +
          "a".repeat(64) +
          "/icon.png",
        spoofedBaseOptions,
      ),
    ).toThrow();
    // On an opaque origin (about:blank), an external baseURI still cannot admit external URLs.
    expect(() =>
      validateRightSidebarIconUrl(
        "https://evil.test/api/extensions/assets/sample-ext/00000000-0000-4000-8000-000000000001/" +
          "a".repeat(64) +
          "/icon.png",
        {
          ...options,
          origin: undefined,
          document: {
            baseURI: "https://evil.test/",
            defaultView: { location: { origin: "null" } },
          },
        },
      ),
    ).toThrow();

    const invalidIcons = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "https://cdn.evil.test/icon.png",
      "http://web.example.test/subpath/api/extensions/assets/sample-ext/00000000-0000-4000-8000-000000000001/" +
        "a".repeat(64) +
        "/assets/icon.png",
      "//cdn.evil.test/icon.png",
      "data:text/html,<script>alert(1)</script>",
      "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
      "blob:https://web.example.test/1234",
      "https://web.example.test/subpath/api/extensions/assets/other-ext/00000000-0000-4000-8000-000000000001/" +
        "a".repeat(64) +
        "/icon.png",
      `${validAsset}/../../../other-ext/icon.png`,
      `${validAsset}?token=leak`,
      "",
      "   ",
      `data:image/png;base64,${"A".repeat(300_000)}`,
    ];

    for (const candidate of invalidIcons) {
      expect(() => validateRightSidebarIconUrl(candidate, options)).toThrow();
    }
  });

  it("rolls back all prior slot/registry entries transactionally on failure and supports re-registration on real SlotRegistry", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("tx-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;
    const kind = rightSidebarTabKind("tx-ext", "panel");

    // Simulate failure during the 3rd step (sidebarRightTabs.register) after body & title slots succeed.
    const tabsRegisterSpy = vi.spyOn(harness.tabs, "register").mockImplementationOnce(() => {
      throw new Error("tab registry boom");
    });

    expect(() =>
      rs.registerTab({
        id: "panel",
        title: { en: "Panel", "zh-CN": "面板" },
        pinInStrip: true,
        render: () => undefined,
      }),
    ).toThrow("tab registry boom");
    tabsRegisterSpy.mockRestore();

    // Every earlier registration in real SlotRegistry must have been rolled back.
    expect(harness.slots.entries("sidebar.right.pane.tab")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.pane.tab.title")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(0);
    expect(harness.tabs.get(kind)).toBeUndefined();

    // Simulate failure during the 4th step (pinInStrip list slot) after body, title, and tab type succeed.
    const realInject = harness.slots.inject.bind(harness.slots);
    const injectSpy = vi.spyOn(harness.slots, "inject").mockImplementation((key, factory) => {
      if (key === "sidebar.right.strip.action") {
        throw new Error("strip slot boom");
      }
      return realInject(key, factory);
    });

    expect(() =>
      rs.registerTab({
        id: "panel",
        title: { en: "Panel", "zh-CN": "面板" },
        pinInStrip: true,
        render: () => undefined,
      }),
    ).toThrow("strip slot boom");
    injectSpy.mockRestore();

    expect(harness.slots.entries("sidebar.right.pane.tab")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.pane.tab.title")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(0);
    expect(harness.tabs.get(kind)).toBeUndefined();

    // Subsequent registration and re-registration with the same id succeed cleanly with real SlotRegistry.
    const dispose1 = rs.registerTab({
      id: "panel",
      title: { en: "Panel v1", "zh-CN": "面板 v1" },
      pinInStrip: true,
      render: () => undefined,
    });
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(1);
    const dispose2 = rs.registerTab({
      id: "panel",
      title: { en: "Panel v2", "zh-CN": "面板 v2" },
      pinInStrip: true,
      render: () => undefined,
    });
    expect(harness.slots.entries("sidebar.right.pane.tab")).toHaveLength(1);
    expect(harness.slots.entries("sidebar.right.pane.tab.title")).toHaveLength(1);
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(1);

    // Disposing the replaced handle is a no-op; disposing the active handle removes everything.
    dispose1();
    expect(harness.tabs.get(kind)).toBeDefined();
    dispose2();
    expect(harness.tabs.get(kind)).toBeUndefined();
    expect(harness.slots.entries("sidebar.right.pane.tab")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.pane.tab.title")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(0);

    managed.reclaim();
    await harness.cleanup();
  });

  it("supports registerTab, openTab, toggleTab, pinInStrip, and full cleanup on reclaim across sessions", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("git-panel"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;

    expect(rs.openTab("missing")).toBe(false);
    expect(rs.toggleTab("missing")).toBe(false);

    rs.registerTab({
      id: "changes",
      title: { en: "Git Changes", "zh-CN": "Git 变更" },
      description: { en: "Inspect working tree", "zh-CN": "查看工作区变更" },
      icon: managed.api.assets.url("assets/git.png"),
      pinInStrip: true,
      render: () => undefined,
    });

    expect(rs.openTab("changes")).toBe(false);
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(1);

    harness.mountSession("s1");
    expect(harness.controller.isExpanded()).toBe(false);

    expect(rs.openTab("changes", { params: { branch: "main" } })).toBe(true);
    expect(harness.controller.isExpanded()).toBe(true);
    const kind = rightSidebarTabKind("git-panel", "changes");
    const activeTab = harness.controller.active();
    expect(activeTab?.kind).toBe(kind);
    const occurrence = harness.controller.tabDomain.occurrence("s1" as SessionId, activeTab!);
    expect(occurrence.navigation.getSnapshot().params).toEqual({ branch: "main" });

    expect(rs.openTab("changes", { params: { branch: "feat/1461" } })).toBe(true);
    expect(harness.controller.tabsIn("s1" as SessionId)).toHaveLength(1);
    expect(occurrence.navigation.getSnapshot().params).toEqual({ branch: "feat/1461" });

    expect(rs.toggleTab("changes")).toBe(false);
    expect(harness.controller.isExpanded()).toBe(false);
    expect(harness.controller.tabsIn("s1" as SessionId)).toHaveLength(0);

    harness.controller.openTab("files");
    expect(rs.toggleTab("changes")).toBe(true);
    expect(harness.controller.tabsIn("s1" as SessionId).map((t) => t.kind)).toEqual([
      "files",
      kind,
    ]);
    expect(rs.toggleTab("changes")).toBe(false);
    expect(harness.controller.isExpanded()).toBe(true);
    expect(harness.controller.active()?.kind).toBe("files");

    expect(rs.openTab("changes")).toBe(true);
    harness.mountSession("s2");
    expect(rs.openTab("changes")).toBe(true);
    expect(harness.controller.tabsIn("s1" as SessionId).some((t) => t.kind === kind)).toBe(true);
    expect(harness.controller.tabsIn("s2" as SessionId).some((t) => t.kind === kind)).toBe(true);

    managed.reclaim();

    expect(harness.tabs.get(kind)).toBeUndefined();
    expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.pane.tab")).toHaveLength(0);
    expect(harness.slots.entries("sidebar.right.pane.tab.title")).toHaveLength(0);
    expect(harness.controller.tabsIn("s1" as SessionId).some((t) => t.kind === kind)).toBe(false);
    expect(harness.controller.tabsIn("s2" as SessionId).some((t) => t.kind === kind)).toBe(false);
    expect(() => rs.openTab("changes")).toThrow(/unloading|aborted/iu);

    await harness.cleanup();
  });

  it("cleans up title overrides when a non-keepMounted tab is hidden first and closed later", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("title-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;
    let capturedCtx: WebExtensionRightSidebarTabContext | undefined;

    rs.registerTab({
      id: "viewer",
      title: { en: "Default Title", "zh-CN": "默认标题" },
      keepMounted: false,
      render(_container, context) {
        capturedCtx = context;
      },
    });

    harness.mountSession("s1");
    expect(rs.openTab("viewer")).toBe(true);
    const kind = rightSidebarTabKind("title-ext", "viewer");
    const tabRecord = harness.controller.active()!;
    const occurrence = harness.controller.tabDomain.occurrence("s1" as SessionId, tabRecord);
    const useTabInfo = () => ({
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: "pane1" },
      tab: {
        ...tabRecord,
        visible: true,
        navigation: occurrence.navigation.getSnapshot(),
        signal: occurrence.signal,
        actions: occurrence.tabActions,
      },
    });

    const BodyComp = harness.findSlotComponent("sidebar.right.pane.tab", kind)!;
    const TitleComp = harness.findSlotComponent("sidebar.right.pane.tab.title", kind)!;
    const bodyHost = document.createElement("div");
    const titleHost = document.createElement("div");
    document.body.append(bodyHost, titleHost);
    const bodyRoot = createRoot(bodyHost);
    const titleRoot = createRoot(titleHost);

    await act(async () => {
      bodyRoot.render(createElement(BodyComp, { sessionId: "s1", useTabInfo }));
      titleRoot.render(createElement(TitleComp, { sessionId: "s1", useTabInfo }));
    });

    // 1. Set dynamic title.
    await act(async () => {
      capturedCtx!.setTitle("Modified Title");
    });
    expect(titleHost.textContent).toBe("Modified Title");

    // 2. Switch away to hide non-keepMounted tab body (unmounts body while chip stays visible).
    await act(async () => {
      bodyRoot.unmount();
    });
    expect(titleHost.textContent).toBe("Modified Title");

    // 3. Close the hidden tab in the strip: occurrence signal aborts and clears titleOverrides.
    await act(async () => {
      harness.controller.close(tabRecord.id);
    });
    expect(titleHost.textContent).toBe("Default Title");

    await act(async () => {
      titleRoot.unmount();
    });
    managed.reclaim();
    await harness.cleanup();
  });

  it("prevents reentrant occurrence resurrection or re-pinning when closing tab A closes tab B in cleanup", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("multi-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;
    const contexts: WebExtensionRightSidebarTabContext[] = [];

    rs.registerTab({
      id: "multi",
      title: { en: "Multi", "zh-CN": "多开" },
      multiple: true,
      render(_container, context) {
        const index = contexts.push(context) - 1;
        return () => {
          // Tab A's cleanup reentrantly closes Tab B.
          if (index === 0) {
            contexts[1]?.close();
          }
        };
      },
    });

    harness.mountSession("s1");
    expect(rs.openTab("multi")).toBe(true);
    expect(rs.openTab("multi")).toBe(true);
    const kind = rightSidebarTabKind("multi-ext", "multi");
    const openTabs = harness.controller.tabsIn("s1" as SessionId);
    expect(openTabs).toHaveLength(2);
    const [tabA, tabB] = openTabs as [(typeof openTabs)[number], (typeof openTabs)[number]];
    const occA = harness.controller.tabDomain.occurrence("s1" as SessionId, tabA);
    const occB = harness.controller.tabDomain.occurrence("s1" as SessionId, tabB);
    const BodyComp = harness.findSlotComponent("sidebar.right.pane.tab", kind)!;

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);

    await act(async () => {
      rootA.render(
        createElement(BodyComp, {
          sessionId: "s1",
          useTabInfo: () => ({
            sidebar: { expanded: true, fullscreen: false },
            panel: { id: "pane1" },
            tab: {
              ...tabA,
              visible: true,
              navigation: occA.navigation.getSnapshot(),
              signal: occA.signal,
              actions: occA.tabActions,
            },
          }),
        }),
      );
      rootB.render(
        createElement(BodyComp, {
          sessionId: "s1",
          useTabInfo: () => ({
            sidebar: { expanded: true, fullscreen: false },
            panel: { id: "pane1" },
            tab: {
              ...tabB,
              visible: true,
              navigation: occB.navigation.getSnapshot(),
              signal: occB.signal,
              actions: occB.tabActions,
            },
          }),
        }),
      );
    });

    const pinsBeforeClose = harness.pinnedRecords.length;
    expect(pinsBeforeClose).toBe(2);

    await act(async () => {
      harness.controller.close(tabA.id);
    });

    expect(harness.controller.tabsIn("s1" as SessionId)).toHaveLength(0);
    expect(() => harness.controller.tabDomain.occurrence("s1" as SessionId, tabA)).toThrow();
    expect(() => harness.controller.tabDomain.occurrence("s1" as SessionId, tabB)).toThrow();
    // Neither tab was re-pinned and every pin signal is aborted.
    expect(harness.pinnedRecords).toHaveLength(pinsBeforeClose);
    expect(harness.pinnedRecords.every((entry) => entry.signal.aborted)).toBe(true);

    await act(async () => {
      rootA.unmount();
      rootB.unmount();
    });
    managed.reclaim();
    await harness.cleanup();
  });

  it("isolates async onParamsChange rejections, guards closed tabs, formats null-prototype errors, and protects newer mounts from late async resolves", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("resilient-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // 1. Null-prototype thrown error must not throw TypeError in renderTabErrorState.
    rs.registerTab({
      id: "null-proto-error",
      title: { en: "Null Proto", "zh-CN": "空原型错误" },
      render() {
        throw Object.create(null);
      },
    });

    // 2. Late async render from mount #1 must not wipe mount #2's DOM.
    let resolveStaleMount!: (dispose: () => void) => void;
    const staleDisposer = vi.fn();
    let mountCount = 0;
    rs.registerTab({
      id: "async-race",
      title: { en: "Async Race", "zh-CN": "异步竞态" },
      render(container) {
        mountCount += 1;
        if (mountCount === 1) {
          const el = document.createElement("span");
          el.textContent = "Mount 1 pending";
          container.append(el);
          return new Promise((resolve) => {
            resolveStaleMount = resolve;
          });
        }
        const el = document.createElement("span");
        el.textContent = "Mount 2 live";
        container.append(el);
        return undefined;
      },
    });

    // 3. onParamsChange async rejection & mid-loop abort guard.
    const listenerAfterClose = vi.fn();
    let paramsCtx: WebExtensionRightSidebarTabContext | undefined;
    rs.registerTab({
      id: "params-guard",
      title: { en: "Params Guard", "zh-CN": "参数保护" },
      render(_container, context) {
        paramsCtx = context;
        context.onParamsChange?.(async () => {
          throw new Error("async listener boom");
        });
        context.onParamsChange?.(() => {
          context.close();
        });
        context.onParamsChange?.(listenerAfterClose);
      },
    });

    harness.mountSession("s1");

    // Verify null-prototype error rendering.
    expect(rs.openTab("null-proto-error")).toBe(true);
    const nullKind = rightSidebarTabKind("resilient-ext", "null-proto-error");
    const nullTab = harness.controller.active()!;
    const nullOcc = harness.controller.tabDomain.occurrence("s1" as SessionId, nullTab);
    const NullBody = harness.findSlotComponent("sidebar.right.pane.tab", nullKind)!;
    const nullHost = document.createElement("div");
    document.body.append(nullHost);
    const nullRoot = createRoot(nullHost);
    await act(async () => {
      nullRoot.render(
        createElement(NullBody, {
          sessionId: "s1",
          useTabInfo: () => ({
            sidebar: { expanded: true, fullscreen: false },
            panel: { id: "pane1" },
            tab: {
              ...nullTab,
              visible: true,
              navigation: nullOcc.navigation.getSnapshot(),
              signal: nullOcc.signal,
              actions: nullOcc.tabActions,
            },
          }),
        }),
      );
    });
    expect(nullHost.querySelector("[data-cx-web-ext-right-tab-error]")?.textContent).toContain(
      "Unknown error",
    );

    // Verify late async resolve from mount #1 cleans only mount #1 and keeps mount #2 intact.
    expect(rs.openTab("async-race")).toBe(true);
    const raceKind = rightSidebarTabKind("resilient-ext", "async-race");
    const raceTab = harness.controller.active()!;
    const raceOcc = harness.controller.tabDomain.occurrence("s1" as SessionId, raceTab);
    const RaceBody = harness.findSlotComponent("sidebar.right.pane.tab", raceKind)!;
    const raceHost = document.createElement("div");
    document.body.append(raceHost);
    const raceRoot = createRoot(raceHost);
    const renderRace = (key: string) =>
      createElement(RaceBody, {
        key,
        sessionId: "s1",
        useTabInfo: () => ({
          sidebar: { expanded: true, fullscreen: false },
          panel: { id: "pane1" },
          tab: {
            ...raceTab,
            visible: true,
            navigation: raceOcc.navigation.getSnapshot(),
            signal: raceOcc.signal,
            actions: raceOcc.tabActions,
          },
        }),
      });
    await act(async () => {
      raceRoot.render(renderRace("m1"));
    });
    // Remount as mount #2 while mount #1's Promise is still pending.
    await act(async () => {
      raceRoot.render(renderRace("m2"));
    });
    expect(raceHost.textContent).toBe("Mount 2 live");
    // Now resolve mount #1's stale Promise.
    await act(async () => {
      resolveStaleMount(staleDisposer);
      await Promise.resolve();
    });
    expect(staleDisposer).toHaveBeenCalledTimes(1);
    expect(raceHost.textContent).toBe("Mount 2 live");

    // Verify onParamsChange async rejection isolation and mid-loop abort guard.
    expect(rs.openTab("params-guard", { params: { step: 1 } })).toBe(true);
    const paramsKind = rightSidebarTabKind("resilient-ext", "params-guard");
    const paramsTab = harness.controller.active()!;
    const paramsOcc = harness.controller.tabDomain.occurrence("s1" as SessionId, paramsTab);
    const ParamsBody = harness.findSlotComponent("sidebar.right.pane.tab", paramsKind)!;
    const paramsHost = document.createElement("div");
    document.body.append(paramsHost);
    const paramsRoot = createRoot(paramsHost);
    const renderParams = () =>
      createElement(ParamsBody, {
        sessionId: "s1",
        useTabInfo: () => ({
          sidebar: { expanded: true, fullscreen: false },
          panel: { id: "pane1" },
          tab: {
            ...paramsTab,
            visible: true,
            navigation: paramsOcc.navigation.getSnapshot(),
            signal: paramsOcc.signal,
            actions: paramsOcc.tabActions,
          },
        }),
      });
    await act(async () => {
      paramsRoot.render(renderParams());
    });
    expect(paramsCtx?.params).toEqual({ step: 1 });

    expect(rs.openTab("params-guard", { params: { step: 2 } })).toBe(true);
    await act(async () => {
      paramsRoot.render(renderParams());
      await Promise.resolve();
    });
    expect(listenerAfterClose).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some((args) => String(args[0]).includes("onParamsChange failed")),
    ).toBe(true);

    await act(async () => {
      nullRoot.unmount();
      raceRoot.unmount();
      paramsRoot.unmount();
    });
    errorSpy.mockRestore();
    managed.reclaim();
    await harness.cleanup();
  });

  it("delivers session context, setTitle, close, abort signal, and theme/locale sync", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("ctx-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;

    let capturedCtx: WebExtensionRightSidebarTabContext | undefined;
    const cleanedUp = vi.fn();
    const sessionEvents: Array<WebExtensionActiveSession | null> = [];

    rs.registerTab({
      id: "inspector",
      title: { en: "Inspector", "zh-CN": "检查器" },
      render(container, context) {
        capturedCtx = context;
        const badge = document.createElement("span");
        badge.textContent = context.session?.cwd ?? "none";
        container.append(badge);
        context.onSessionChange((next) => {
          sessionEvents.push(next);
        });
        return () => {
          cleanedUp();
        };
      },
    });

    harness.mountSession("s1");
    expect(rs.openTab("inspector", { params: { tab: "diff" } })).toBe(true);
    const kind = rightSidebarTabKind("ctx-ext", "inspector");
    const activeTab = harness.controller.active()!;
    const occurrence = harness.controller.tabDomain.occurrence("s1" as SessionId, activeTab);
    const useTabInfo = () => ({
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: "pane1" },
      tab: {
        ...activeTab,
        visible: true,
        navigation: occurrence.navigation.getSnapshot(),
        signal: occurrence.signal,
        actions: occurrence.tabActions,
      },
    });

    const BodyComp = harness.findSlotComponent("sidebar.right.pane.tab", kind)!;
    const TitleComp = harness.findSlotComponent("sidebar.right.pane.tab.title", kind)!;

    const bodyHost = document.createElement("div");
    const titleHost = document.createElement("div");
    document.body.append(bodyHost, titleHost);
    const bodyRoot = createRoot(bodyHost);
    const titleRoot = createRoot(titleHost);

    await act(async () => {
      bodyRoot.render(createElement(BodyComp, { sessionId: "s1", useTabInfo }));
      titleRoot.render(createElement(TitleComp, { sessionId: "s1", useTabInfo }));
    });

    const tabContainer = bodyHost.querySelector<HTMLElement>("[data-cx-web-ext-right-tab]");
    expect(tabContainer?.dataset.cxWebExtRightTab).toBe("ctx-ext:inspector");
    expect(tabContainer?.textContent).toBe("/repo/worktree-a");
    expect(tabContainer?.lang).toBe("en");
    expect(tabContainer?.style.colorScheme).toBe("light");
    expect(titleHost.textContent).toBe("Inspector");
    expect(capturedCtx?.sessionId).toBe("s1");
    expect(capturedCtx?.tabId).toBe(activeTab.id);
    expect(capturedCtx?.params).toEqual({ tab: "diff" });

    await act(async () => {
      harness.setLocale("zh-CN");
      harness.setColorScheme("dark");
    });
    expect(tabContainer?.lang).toBe("zh-CN");
    expect(tabContainer?.style.colorScheme).toBe("dark");
    expect(titleHost.textContent).toBe("检查器");

    await act(async () => {
      capturedCtx!.setTitle("3 changed files");
    });
    expect(titleHost.textContent).toBe("3 changed files");
    await act(async () => {
      capturedCtx!.setTitle(null);
    });
    expect(titleHost.textContent).toBe("检查器");

    harness.sessionsStore.set({
      byId: {
        ...harness.sessionsStore.getSnapshot().byId,
        s1: {
          id: "s1",
          displayTitle: "Session One",
          cwd: "/repo/worktree-updated",
          running: true,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(sessionEvents).toHaveLength(1);
    expect(sessionEvents[0]?.cwd).toBe("/repo/worktree-updated");
    expect(capturedCtx?.session?.running).toBe(true);

    await act(async () => {
      capturedCtx!.close();
    });
    expect(capturedCtx?.signal.aborted).toBe(true);
    expect(cleanedUp).toHaveBeenCalledTimes(1);
    expect(harness.controller.tabsIn("s1" as SessionId)).toHaveLength(0);

    await act(async () => {
      bodyRoot.unmount();
      titleRoot.unmount();
    });
    managed.reclaim();
    await harness.cleanup();
  });

  it("gracefully restores and allows closing persisted layouts containing tabs from uninstalled extensions", async () => {
    const harness = createRightSidebarHarness();
    const ext = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("ephemeral-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    ext.api.rightSidebar!.registerTab({
      id: "panel",
      title: { en: "Ephemeral", "zh-CN": "临时面板" },
      render: () => undefined,
    });

    const store = harness.mountSession("s1");
    harness.controller.openTab("files");
    expect(ext.api.rightSidebar!.openTab("panel")).toBe(true);
    const staleKind = rightSidebarTabKind("ephemeral-ext", "panel");

    const savedSurface = (store.getSnapshot() as SidebarRightState).bySession["s1"]!;
    writeSidebarLayout("s1-restored", savedSurface);
    ext.reclaim();

    const restored = readSidebarLayout("s1-restored");
    expect(restored).toBeDefined();
    const restoredTabs = Object.values(restored!.layout.tabs);
    expect(restoredTabs.map((tab) => tab.kind)).toEqual(["files", staleKind]);
    expect(harness.tabs.get(staleKind)).toBeUndefined();

    const staleTab = restoredTabs.find((tab) => tab.kind === staleKind)!;
    expect(canCloseTab(restored!, staleTab.id)).toBe(true);

    const restoredStore = harness.mountSession("s1-restored");
    expect(
      Object.values(restoredStore.getSnapshot().bySession["s1-restored"]!.layout.tabs).map(
        (tab) => tab.kind,
      ),
    ).toEqual(["files", staleKind]);
    harness.controller.closeIn("s1-restored" as SessionId, staleTab.id);
    expect(harness.controller.tabsIn("s1-restored" as SessionId).map((tab) => tab.kind)).toEqual([
      "files",
    ]);

    clearSidebarLayout("s1-restored");
    await harness.cleanup();
  });

  it("reclaims removed extensions after Host restart even when snapshot revision resets to the same number", async () => {
    const harness = createRightSidebarHarness();
    harness.mountSession("s1");
    const entry = createEntry("restart-ext");
    const kind = rightSidebarTabKind("restart-ext", "panel");
    const deactivated = vi.fn();
    let triggerEvent: (() => void) | undefined;

    const snapshotMock = vi
      .fn<WebNativeExtensionRpcClient["snapshot"]>()
      .mockResolvedValueOnce({ revision: 0, extensions: [entry] })
      .mockResolvedValueOnce({ revision: 0, extensions: [] });

    const rpc: WebNativeExtensionRpcClient = {
      snapshot: snapshotMock,
      settingsGet: vi.fn(),
      settingsSet: vi.fn(),
      backendInvoke: vi.fn(),
    };

    const importModule = vi.fn(async () => ({
      activate(api: {
        rightSidebar?: {
          registerTab: (tab: {
            id: string;
            title: string;
            pinInStrip?: boolean;
            render: () => void;
          }) => () => void;
          openTab: (id: string) => boolean;
        };
      }) {
        api.rightSidebar?.registerTab({
          id: "panel",
          title: "Restart Panel",
          pinInStrip: true,
          render: () => undefined,
        });
        api.rightSidebar?.openTab("panel");
        return () => {
          deactivated();
        };
      },
    }));

    const host = startWebNativeExtensionHost({
      ctx: harness.ctx,
      document,
      rpc,
      importModule,
      subscribeEvents: (onChanged) => {
        triggerEvent = onChanged;
        return () => undefined;
      },
      pollIntervalMs: 60_000,
    });

    await vi.waitFor(() => {
      expect(harness.tabs.get(kind)).toBeDefined();
      expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(1);
      expect(harness.controller.tabsIn("s1" as SessionId).some((tab) => tab.kind === kind)).toBe(
        true,
      );
    });

    // Simulate Host restart where revision starts from 0 again and the extension is now disabled.
    triggerEvent?.();

    await vi.waitFor(() => {
      expect(snapshotMock).toHaveBeenCalledTimes(2);
      expect(deactivated).toHaveBeenCalledTimes(1);
      expect(harness.tabs.get(kind)).toBeUndefined();
      expect(harness.slots.entries("sidebar.right.strip.action")).toHaveLength(0);
      expect(harness.controller.tabsIn("s1" as SessionId).some((tab) => tab.kind === kind)).toBe(
        false,
      );
    });

    host.dispose();
    await harness.cleanup();
  });

  it("snapshots localized title/description getters by value and isolates throwing GuideBody entries", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("getter-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;
    const makeThrowingLocalized = (enValue: string, zhValue: string) => {
      let enReads = 0;
      let zhReads = 0;
      return {
        get en() {
          enReads += 1;
          if (enReads > 2) throw new Error("title en getter boom");
          return enValue;
        },
        get "zh-CN"() {
          zhReads += 1;
          if (zhReads > 2) throw new Error("title zh getter boom");
          return zhValue;
        },
      };
    };

    let capturedCtx: WebExtensionRightSidebarTabContext | undefined;
    rs.registerTab({
      id: "snap",
      title: makeThrowingLocalized("Snap Title", "快照标题"),
      description: makeThrowingLocalized("Snap Desc", "快照描述"),
      render(_container, context) {
        capturedCtx = context;
      },
    });

    const kind = rightSidebarTabKind("getter-ext", "snap");
    const def = harness.tabs.get(kind)!;
    const guideEntry = harness.tabs.guide().find((item) => item.kind === kind)!;

    // Repeated reads after registration must use snapshotted primitive strings without re-invoking getters.
    expect(def.title(`page:${kind}`)).toBe("Snap Title");
    expect(guideEntry.title()).toBe("Snap Title");
    expect(guideEntry.description?.()).toBe("Snap Desc");
    harness.setLocale("zh-CN");
    expect(def.title(`page:${kind}`)).toBe("快照标题");
    expect(guideEntry.title()).toBe("快照标题");
    expect(guideEntry.description?.()).toBe("快照描述");
    harness.setLocale("en");

    // setTitle() must also snapshot localized getter objects by value.
    harness.mountSession("s1");
    expect(rs.openTab("snap")).toBe(true);
    const tabRecord = harness.controller.active()!;
    const occ = harness.controller.tabDomain.occurrence("s1" as SessionId, tabRecord);
    const BodyComp = harness.findSlotComponent("sidebar.right.pane.tab", kind)!;
    const TitleComp = harness.findSlotComponent("sidebar.right.pane.tab.title", kind)!;
    const useTabInfo = () => ({
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: "pane1" },
      tab: {
        ...tabRecord,
        visible: true,
        navigation: occ.navigation.getSnapshot(),
        signal: occ.signal,
        actions: occ.tabActions,
      },
    });

    const bodyHost = document.createElement("div");
    const titleHost = document.createElement("div");
    document.body.append(bodyHost, titleHost);
    const bodyRoot = createRoot(bodyHost);
    const titleRoot = createRoot(titleHost);

    await act(async () => {
      bodyRoot.render(createElement(BodyComp, { sessionId: "s1", useTabInfo }));
      titleRoot.render(createElement(TitleComp, { sessionId: "s1", useTabInfo }));
    });
    await act(async () => {
      capturedCtx!.setTitle(makeThrowingLocalized("Dynamic Title", "动态标题"));
    });
    expect(titleHost.textContent).toBe("Dynamic Title");
    await act(async () => {
      harness.setLocale("zh-CN");
    });
    expect(titleHost.textContent).toBe("动态标题");

    // GuideBody itself must isolate a throwing guide entry title/description without breaking sibling entries.
    const guideHost = document.createElement("div");
    document.body.append(guideHost);
    const guideRoot = createRoot(guideHost);
    const brokenGuideEntries = [
      {
        id: "broken",
        providerId: "ext/broken",
        kind: "broken-ext-kind",
        order: 5,
        title: () => {
          throw new Error("guide title boom");
        },
        description: () => {
          throw new Error("guide desc boom");
        },
      },
      {
        id: "open",
        providerId: "@builtin/files",
        kind: "files",
        order: 10,
        title: () => "Workspace Files",
        description: () => "Inspect files",
      },
    ];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await act(async () => {
      guideRoot.render(
        createElement(GuideBody as ComponentType<Record<string, unknown>>, {
          sessionId: "s1",
          useTabInfo,
          useGuideEntries: (selector: (items: typeof brokenGuideEntries) => unknown) =>
            selector(brokenGuideEntries),
          useShortcuts: (selector: (items: never[]) => unknown) => selector([]),
          renderSlot: (_name: string, _props: unknown, opts: { fallback?: unknown } | undefined) =>
            opts?.fallback ?? null,
          renderSlotChain: (
            _name: string,
            _props: unknown,
            opts: { fallback?: unknown } | undefined,
          ) => opts?.fallback ?? null,
        }),
      );
    });
    expect(guideHost.textContent).toContain("Workspace Files");
    expect(guideHost.textContent).toContain("broken-ext-kind");

    await act(async () => {
      guideRoot.unmount();
      bodyRoot.unmount();
      titleRoot.unmount();
    });
    errorSpy.mockRestore();
    managed.reclaim();
    await harness.cleanup();
  });

  it("aborts mount signal and clears session/params subscriptions when tab render throws or rejects", async () => {
    const harness = createRightSidebarHarness();
    const managed = createWebExtensionApi({
      ctx: harness.ctx,
      document,
      entry: createEntry("fail-cleanup-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const rs = managed.api.rightSidebar!;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const syncAbort = vi.fn();
    const syncSessionListener = vi.fn();
    const syncParamsListener = vi.fn();
    let syncCtx: WebExtensionRightSidebarTabContext | undefined;
    rs.registerTab({
      id: "sync-fail",
      title: "Sync Fail",
      render(container, context) {
        syncCtx = context;
        const partial = document.createElement("span");
        partial.textContent = "partial sync dom";
        container.append(partial);
        context.signal.addEventListener("abort", syncAbort);
        context.onSessionChange(syncSessionListener);
        context.onParamsChange?.(syncParamsListener);
        throw new Error("sync render boom");
      },
    });

    const asyncAbort = vi.fn();
    const asyncSessionListener = vi.fn();
    const asyncParamsListener = vi.fn();
    let asyncCtx: WebExtensionRightSidebarTabContext | undefined;
    let rejectAsyncRender!: (err: Error) => void;
    rs.registerTab({
      id: "async-fail",
      title: "Async Fail",
      render(container, context) {
        asyncCtx = context;
        const partial = document.createElement("span");
        partial.textContent = "partial async dom";
        container.append(partial);
        context.signal.addEventListener("abort", asyncAbort);
        context.onSessionChange(asyncSessionListener);
        context.onParamsChange?.(asyncParamsListener);
        return new Promise<void>((_resolve, reject) => {
          rejectAsyncRender = reject;
        });
      },
    });

    harness.mountSession("s1");

    // 1. Synchronous throw path
    expect(rs.openTab("sync-fail", { params: { step: 1 } })).toBe(true);
    const syncKind = rightSidebarTabKind("fail-cleanup-ext", "sync-fail");
    const syncTab = harness.controller.active()!;
    const syncOcc = harness.controller.tabDomain.occurrence("s1" as SessionId, syncTab);
    const SyncBody = harness.findSlotComponent("sidebar.right.pane.tab", syncKind)!;
    const syncHost = document.createElement("div");
    document.body.append(syncHost);
    const syncRoot = createRoot(syncHost);
    const renderSync = () =>
      createElement(SyncBody, {
        sessionId: "s1",
        useTabInfo: () => ({
          sidebar: { expanded: true, fullscreen: false },
          panel: { id: "pane1" },
          tab: {
            ...syncTab,
            visible: true,
            navigation: syncOcc.navigation.getSnapshot(),
            signal: syncOcc.signal,
            actions: syncOcc.tabActions,
          },
        }),
      });

    await act(async () => {
      syncRoot.render(renderSync());
    });

    expect(syncCtx?.signal.aborted).toBe(true);
    expect(syncAbort).toHaveBeenCalledTimes(1);
    expect(syncHost.querySelector("[data-cx-web-ext-right-tab-error]")?.textContent).toContain(
      "sync render boom",
    );
    expect(syncHost.textContent).not.toContain("partial sync dom");

    // 2. Asynchronous rejection path
    expect(rs.openTab("async-fail", { params: { step: 1 } })).toBe(true);
    const asyncKind = rightSidebarTabKind("fail-cleanup-ext", "async-fail");
    const asyncTab = harness.controller.active()!;
    const asyncOcc = harness.controller.tabDomain.occurrence("s1" as SessionId, asyncTab);
    const AsyncBody = harness.findSlotComponent("sidebar.right.pane.tab", asyncKind)!;
    const asyncHost = document.createElement("div");
    document.body.append(asyncHost);
    const asyncRoot = createRoot(asyncHost);
    const renderAsync = () =>
      createElement(AsyncBody, {
        sessionId: "s1",
        useTabInfo: () => ({
          sidebar: { expanded: true, fullscreen: false },
          panel: { id: "pane1" },
          tab: {
            ...asyncTab,
            visible: true,
            navigation: asyncOcc.navigation.getSnapshot(),
            signal: asyncOcc.signal,
            actions: asyncOcc.tabActions,
          },
        }),
      });

    await act(async () => {
      asyncRoot.render(renderAsync());
    });
    expect(asyncCtx?.signal.aborted).toBe(false);

    await act(async () => {
      rejectAsyncRender(new Error("async render boom"));
      await Promise.resolve();
    });

    expect(asyncCtx?.signal.aborted).toBe(true);
    expect(asyncAbort).toHaveBeenCalledTimes(1);
    expect(asyncHost.querySelector("[data-cx-web-ext-right-tab-error]")?.textContent).toContain(
      "async render boom",
    );
    expect(asyncHost.textContent).not.toContain("partial async dom");

    // Subsequent session updates and params updates must NOT invoke failed renderers' listeners.
    harness.sessionsStore.set({
      byId: {
        ...harness.sessionsStore.getSnapshot().byId,
        s1: {
          id: "s1",
          displayTitle: "Session One Updated",
          cwd: "/repo/after-failure",
          running: true,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(syncSessionListener).not.toHaveBeenCalled();
    expect(asyncSessionListener).not.toHaveBeenCalled();

    expect(rs.openTab("sync-fail", { params: { step: 2 } })).toBe(true);
    expect(rs.openTab("async-fail", { params: { step: 2 } })).toBe(true);
    await act(async () => {
      syncRoot.render(renderSync());
      asyncRoot.render(renderAsync());
      await Promise.resolve();
    });
    expect(syncParamsListener).not.toHaveBeenCalled();
    expect(asyncParamsListener).not.toHaveBeenCalled();

    // User can still close both error tabs cleanly.
    await act(async () => {
      harness.controller.close(syncTab.id);
      harness.controller.close(asyncTab.id);
    });
    expect(harness.controller.tabsIn("s1" as SessionId)).toHaveLength(0);

    await act(async () => {
      syncRoot.unmount();
      asyncRoot.unmount();
    });
    errorSpy.mockRestore();
    managed.reclaim();
    await harness.cleanup();
  });
});
