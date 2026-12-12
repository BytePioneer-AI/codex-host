// @vitest-environment jsdom
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { hostThreadIdSchema, type UpdateCheckResult } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const triggerRefresh = vi.fn(() => true);
const triggerSetUpdateAvailable = vi.fn();
const triggerSetUpdateReadyVersion = vi.fn();
const shellOpenSettings = vi.fn(() => true);
const shellNavigateToPage = vi.fn(() => true);
const shellClose = vi.fn();

vi.mock("../src/codex-locale-adapter.js", () => ({
  readCodexLocaleSettings: vi.fn(async () => ({ preferredLocale: "en" })),
}));

vi.mock("../src/settings/localization.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/settings/localization.js")>();
  return {
    ...actual,
    rendererSettingsMessages: vi.fn(actual.rendererSettingsMessages),
    resolveRendererSettingsLocale: vi.fn((languageTags: readonly string[]) =>
      languageTags[0]?.toLowerCase().startsWith("zh") ? "zh-CN" : "en",
    ),
  };
});

vi.mock("../src/settings/pages.js", () => ({
  createDefaultRendererSettingsPages: vi.fn(() => []),
}));

vi.mock("../src/settings/shell.js", () => ({
  installRendererSettingsShell: vi.fn(() => ({
    supported: true,
    open: false,
    activePageId: undefined,
    openSettings: shellOpenSettings,
    navigateToPage: shellNavigateToPage,
    close: shellClose,
    dispose: vi.fn(),
  })),
}));

vi.mock("../src/settings/trigger.js", () => ({
  SETTINGS_TRIGGER_ATTRIBUTE: "data-codexhost-settings-trigger",
  installRendererSettingsRailTrigger: vi.fn(() => ({
    root: null,
    refresh: triggerRefresh,
    setSelected: vi.fn(),
    setUpdateAvailable: triggerSetUpdateAvailable,
    setUpdateReadyVersion: triggerSetUpdateReadyVersion,
    dispose: vi.fn(),
  })),
}));

import { installRendererSettingsLifecycle } from "../src/renderer-settings-lifecycle.js";
import { createDefaultRendererSettingsPages } from "../src/settings/pages.js";
import { attachRendererSettingsRailPage } from "../src/settings/rail-page.js";
import { installRendererSettingsShell } from "../src/settings/shell.js";
import { UPDATE_FALLBACK_BANNER_ATTRIBUTE } from "../src/settings/update-fallback-banner.js";

function failedUpdateCheck(): UpdateCheckResult {
  return {
    currentVersion: "0.3.2",
    installation: "npm",
    latestVersion: null,
    updateAvailable: false,
    installationAvailable: false,
    releaseNotes: null,
    releaseNotesUrl: null,
    status: null,
    error: "Update metadata is temporarily unavailable",
  };
}

type UpdateClientStub = ReturnType<typeof updateClient>;

function updateClient(check: () => Promise<UpdateCheckResult | null>) {
  return { checkUpdate: vi.fn(check), startUpdate: vi.fn(), readUpdateStatus: vi.fn() };
}

describe("Renderer Settings lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    triggerRefresh.mockReturnValue(true);
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  });

  it("notifies consumers when the resolved Codex locale changes", async () => {
    const onLocaleChange = vi.fn();
    const ownerWindow = {
      navigator: { languages: ["zh-CN"] },
      document: {},
      setTimeout,
      clearTimeout,
    } as unknown as Window;

    const lifecycle = installRendererSettingsLifecycle(ownerWindow, { onLocaleChange });
    await Promise.resolve();
    await Promise.resolve();

    expect(onLocaleChange).toHaveBeenCalledWith("en");
    lifecycle.dispose();
  });

  it("does not bypass update backoff when DOM reconciliation refreshes repeatedly", async () => {
    vi.useFakeTimers();
    const checkUpdate = vi.fn(async () => failedUpdateCheck());
    const client = {
      checkUpdate,
      startUpdate: vi.fn(),
      readUpdateStatus: vi.fn(),
    };
    const ownerWindow = {
      navigator: { languages: ["en"] },
      document: {},
      setTimeout,
      clearTimeout,
    } as unknown as Window;

    const lifecycle = installRendererSettingsLifecycle(ownerWindow, {
      getUpdateClient: () => client,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(checkUpdate).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 50; index += 1) lifecycle.refresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(checkUpdate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(checkUpdate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(checkUpdate).toHaveBeenCalledTimes(2);

    lifecycle.dispose();
  });

  function installWithClients(clients: { current: UpdateClientStub }) {
    const ownerWindow = {
      navigator: { languages: ["en"] },
      document: {},
      setTimeout,
      clearTimeout,
    } as unknown as Window;
    return installRendererSettingsLifecycle(ownerWindow, {
      getUpdateClient: () => clients.current,
    });
  }

  it("treats a null update check as final and clears the indicator", async () => {
    vi.useFakeTimers();
    const client = updateClient(async () => null);
    const lifecycle = installWithClients({ current: client });
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(false);

    for (let index = 0; index < 20; index += 1) lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.checkUpdate).toHaveBeenCalledTimes(1);
    lifecycle.dispose();
  });

  it.each([
    ["a structured error", async () => failedUpdateCheck()],
    ["a rejected request", async () => Promise.reject(new Error("unavailable"))],
  ])("stops refresh-driven checks after retries are exhausted by %s", async (_, check) => {
    vi.useFakeTimers();
    const clients = { current: updateClient(check) };
    const failing = clients.current;
    const lifecycle = installWithClients(clients);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failing.checkUpdate).toHaveBeenCalledTimes(5);

    for (let index = 0; index < 20; index += 1) lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failing.checkUpdate).toHaveBeenCalledTimes(5);

    clients.current = updateClient(async () => ({
      ...failedUpdateCheck(),
      latestVersion: "0.3.3",
      updateAvailable: true,
      installationAvailable: true,
      error: null,
    }));
    lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(clients.current.checkUpdate).toHaveBeenCalledTimes(1);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(true);

    for (let index = 0; index < 20; index += 1) lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(clients.current.checkUpdate).toHaveBeenCalledTimes(1);

    // A release the npm registry has not synced is not announced until it can be installed.
    clients.current = updateClient(async () => ({
      ...failedUpdateCheck(),
      latestVersion: "0.3.3",
      updateAvailable: true,
      error: null,
    }));
    lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(false);
    expect(triggerSetUpdateReadyVersion).toHaveBeenLastCalledWith(null);

    // Background staging failure still keeps the update badge lit so the user can retry or install manually.
    clients.current = updateClient(async () => ({
      ...failedUpdateCheck(),
      latestVersion: "0.3.3",
      updateAvailable: true,
      installationAvailable: true,
      backgroundPhase: "failed",
      backgroundError: "network timeout",
      error: null,
    }));
    lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(true);
    expect(triggerSetUpdateReadyVersion).toHaveBeenLastCalledWith(null);

    // Ready staged version lights the badge and advertises the ready version for the tooltip.
    clients.current = updateClient(async () => ({
      ...failedUpdateCheck(),
      latestVersion: "0.3.3",
      updateAvailable: true,
      installationAvailable: true,
      stagedVersion: "0.3.3",
      backgroundPhase: "ready",
      error: null,
    }));
    lifecycle.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(true);
    expect(triggerSetUpdateReadyVersion).toHaveBeenLastCalledWith("0.3.3");
    lifecycle.dispose();
  });

  it("falls back to periodic refresh after initial retries are exhausted and lights the indicator on recovery", async () => {
    vi.useFakeTimers();
    let recovered = false;
    const client = updateClient(async () =>
      recovered
        ? {
            ...failedUpdateCheck(),
            latestVersion: "0.3.3",
            updateAvailable: true,
            installationAvailable: true,
            stagedVersion: "0.3.3",
            backgroundPhase: "ready",
            error: null,
          }
        : failedUpdateCheck(),
    );
    const lifecycle = installWithClients({ current: client });

    // Exhaust initial check + 4 fast retries (~44s total).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.checkUpdate).toHaveBeenCalledTimes(5);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(false);

    // Host later recovers and finishes background staging; the 15-minute periodic refresh picks it up.
    recovered = true;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(client.checkUpdate).toHaveBeenCalledTimes(6);
    expect(triggerSetUpdateAvailable).toHaveBeenLastCalledWith(true);
    expect(triggerSetUpdateReadyVersion).toHaveBeenLastCalledWith("0.3.3");

    lifecycle.dispose();
  });

  it("passes the local statistics transport to settings pages", () => {
    const requestUsageStatistics = vi.fn(async () => ({}));
    const usageStatisticsHosts = vi.fn(async () => []);
    const desktopExtensionsClient = { listHostExtensions: vi.fn() };
    const delegationClient = { inspectHarness: vi.fn() };
    const ownerWindow = {
      navigator: { languages: ["en"] },
      document: {},
      setTimeout,
      clearTimeout,
    } as unknown as Window;
    const lifecycle = installRendererSettingsLifecycle(ownerWindow, {
      requestUsageStatistics,
      usageStatisticsHosts,
      getDesktopExtensionsClient: () => desktopExtensionsClient,
      getDelegationClient: () => delegationClient,
    });
    const call = vi.mocked(createDefaultRendererSettingsPages).mock.calls.at(-1);
    expect(call?.[8]).toBe(requestUsageStatistics);
    expect(call?.[9]).toBe(usageStatisticsHosts);
    expect(call?.[11]?.()).toBe(desktopExtensionsClient);
    expect(call?.[13]?.()).toBe(delegationClient);
    lifecycle.dispose();
  });

  it("binds Session import to its narrow client and closes only after navigation", async () => {
    const events: string[] = [];
    const client = {
      listSessionImportSources: vi.fn(async () => ({
        harnesses: [
          { harnessId: harnessIdSchema.parse("deepseek-harness"), name: "DeepSeek Harness" },
        ],
      })),
      listHarnessSessions: vi.fn(),
      importHarnessSession: vi.fn(),
    };
    const openImportedThread = vi.fn(async () => {
      events.push("opened");
    });
    shellClose.mockImplementation(() => events.push("closed"));
    const ownerWindow = {
      navigator: { languages: ["en"] },
      document: {},
      setTimeout,
      clearTimeout,
    } as unknown as Window;
    const lifecycle = installRendererSettingsLifecycle(ownerWindow, {
      getSessionImportClient: () => client,
      openImportedThread,
    });
    const call = vi.mocked(createDefaultRendererSettingsPages).mock.calls.at(-1);
    const getClient = call?.[4];
    const open = call?.[5];
    if (!getClient || !open) throw new Error("Session Import settings seams were not installed");

    expect(getClient()).toBe(client);
    await open(
      hostThreadIdSchema.parse("imported-thread"),
      new AbortController().signal,
      "remote-1",
    );

    expect(openImportedThread).toHaveBeenCalledWith(
      "imported-thread",
      expect.any(AbortSignal),
      "remote-1",
    );
    expect(events).toEqual(["opened", "closed"]);
    lifecycle.dispose();
  });

  it("keeps Session import navigation independent from the schedules router", async () => {
    const openImportedThread = vi.fn(async () => undefined);
    const openSchedules = vi.fn(async (): Promise<void> => {
      throw new Error("Native schedule navigation is unavailable");
    });
    const lifecycle = installRendererSettingsLifecycle(
      {
        navigator: { languages: ["en"] },
        document: {},
        setTimeout,
        clearTimeout,
      } as unknown as Window,
      {
        openImportedThread,
        harnessSchedules: {
          openSchedules,
        },
      },
    );
    const call = vi.mocked(createDefaultRendererSettingsPages).mock.calls.at(-1);
    const importOpen = call?.[5];
    const scheduleOpen = call?.[10]?.openSchedules;
    if (!importOpen || !scheduleOpen) throw new Error("Settings navigation was not installed");
    const signal = new AbortController().signal;
    await expect(scheduleOpen(signal)).rejects.toThrow("Native schedule navigation is unavailable");
    expect(shellClose).not.toHaveBeenCalled();
    expect(openImportedThread).not.toHaveBeenCalled();
    openSchedules.mockResolvedValueOnce(undefined);
    await scheduleOpen(signal);
    expect(shellClose).toHaveBeenCalledOnce();
    await importOpen(hostThreadIdSchema.parse("imported-thread"), signal);
    expect(openImportedThread).toHaveBeenCalledOnce();
    expect(openImportedThread.mock.calls[0]?.slice(0, 2)).toEqual(["imported-thread", signal]);
    expect(openSchedules).toHaveBeenCalledTimes(2);
    expect(shellClose).toHaveBeenCalledTimes(2);
    lifecycle.dispose();
  });

  it("periodically syncs installed Host extension pages while Settings is open and stops on close", async () => {
    vi.useFakeTimers();
    const title = { en: "Ext A", "zh-CN": "扩展 A" };
    const extension = {
      id: "ext-a",
      state: "valid",
      activationId: "00000000-0000-4000-8000-000000000000",
      digest: "a".repeat(64),
      installedAt: "2026-01-01T00:00:00.000Z",
      manifest: {
        manifestVersion: 2,
        id: "ext-a",
        name: title,
        description: title,
        version: "1.0.0",
        page: { apiVersion: 1, entry: "page/index.mjs" },
      },
    } as const;
    const listHostExtensions = vi
      .fn()
      .mockResolvedValueOnce({
        revision: 1,
        configuration: { revision: 1, enabled: [extension.id] },
        diagnostics: [],
        extensions: [{ ...extension, enabled: true }],
      })
      .mockResolvedValueOnce({
        revision: 2,
        configuration: { revision: 2, enabled: [] },
        diagnostics: [],
        extensions: [{ ...extension, enabled: false }],
      });

    const ownerWindow = {
      navigator: { languages: ["en"] },
      document: { visibilityState: "visible" },
      setTimeout,
      clearTimeout,
    } as unknown as Window;

    const lifecycle = installRendererSettingsLifecycle(ownerWindow, {
      getDesktopExtensionsClient: () => ({ listHostExtensions }),
    });

    const shellCall = vi.mocked(installRendererSettingsShell).mock.calls.at(-1);
    const shellOptions = shellCall?.[3];
    const pluginPages = shellOptions?.pluginPages;
    if (!shellOptions?.onOpenChange || !pluginPages) {
      throw new Error("Expected shell onOpenChange and pluginPages options");
    }

    // Opening Settings triggers an immediate sync and lists ext-a's standalone page.
    shellOptions.onOpenChange(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(listHostExtensions).toHaveBeenCalledTimes(1);
    expect(pluginPages.hasPageForExtension("ext-a")).toBe(true);

    // Periodic sync detects external disable while Settings remains open and removes ext-a.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listHostExtensions).toHaveBeenCalledTimes(2);
    expect(pluginPages.hasPageForExtension("ext-a")).toBe(false);

    // Closing Settings stops further periodic polling.
    shellOptions.onOpenChange(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(listHostExtensions).toHaveBeenCalledTimes(2);

    lifecycle.dispose();
  });

  it("syncs on local extension changes and polls every 5s for changes from other clients", async () => {
    vi.useFakeTimers();
    const title = { en: "Ext A", "zh-CN": "扩展 A" };
    const extension = {
      id: "ext-a",
      state: "valid",
      activationId: "00000000-0000-4000-8000-000000000000",
      digest: "a".repeat(64),
      installedAt: "2026-01-01T00:00:00.000Z",
      manifest: {
        manifestVersion: 2,
        id: "ext-a",
        name: title,
        description: title,
        version: "1.0.0",
        page: { apiVersion: 1, entry: "page/index.mjs" },
      },
    } as const;
    let listener: (() => void) | undefined;
    const unsubscribe = vi.fn(() => {
      listener = undefined;
    });
    const listHostExtensions = vi
      .fn()
      .mockResolvedValueOnce({
        revision: 1,
        configuration: { revision: 1, enabled: [extension.id] },
        diagnostics: [],
        extensions: [{ ...extension, enabled: true }],
      })
      .mockResolvedValueOnce({
        revision: 2,
        configuration: { revision: 2, enabled: [] },
        diagnostics: [],
        extensions: [{ ...extension, enabled: false }],
      })
      .mockResolvedValueOnce({
        revision: 3,
        configuration: { revision: 3, enabled: [extension.id] },
        diagnostics: [],
        extensions: [{ ...extension, enabled: true }],
      });

    const ownerWindow = {
      navigator: { languages: ["en"] },
      document: { visibilityState: "visible" },
      setTimeout,
      clearTimeout,
    } as unknown as Window;

    const desktopExtensionsClient = {
      listHostExtensions,
      subscribeHostExtensionsChanged: (cb: () => void) => {
        listener = cb;
        return unsubscribe;
      },
    };
    const lifecycle = installRendererSettingsLifecycle(ownerWindow, {
      getDesktopExtensionsClient: () => desktopExtensionsClient,
    });

    const shellCall = vi.mocked(installRendererSettingsShell).mock.calls.at(-1);
    const shellOptions = shellCall?.[3];
    const pluginPages = shellOptions?.pluginPages;
    if (!shellOptions?.onOpenChange || !pluginPages) {
      throw new Error("Expected shell onOpenChange and pluginPages options");
    }

    shellOptions.onOpenChange(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(listHostExtensions).toHaveBeenCalledTimes(1);
    expect(pluginPages.hasPageForExtension("ext-a")).toBe(true);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(listHostExtensions).toHaveBeenCalledTimes(1);

    // Local mutations trigger immediate sync.
    listener?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(listHostExtensions).toHaveBeenCalledTimes(2);
    expect(pluginPages.hasPageForExtension("ext-a")).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(listHostExtensions).toHaveBeenCalledTimes(3);
    expect(pluginPages.hasPageForExtension("ext-a")).toBe(true);

    // Closing Settings cleans up the subscription and stops polling.
    shellOptions.onOpenChange(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listHostExtensions).toHaveBeenCalledTimes(3);

    lifecycle.dispose();
  });

  function rect(l: number, t: number, w: number, h: number): DOMRect {
    return {
      left: l,
      top: t,
      right: l + w,
      bottom: t + h,
      width: w,
      height: h,
      x: l,
      y: t,
      toJSON() {},
    } as DOMRect;
  }

  function mountSingleColumnSidebarDom() {
    document.body.innerHTML = "";
    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.getBoundingClientRect = () => rect(0, 0, 1400, 44);

    const aside = document.createElement("aside");
    aside.setAttribute("data-app-shell-left-panel-appearance", "default");
    let sidebarWidth = 280;
    aside.getBoundingClientRect = () => rect(0, 0, sidebarWidth, 900);

    const navRoot = document.createElement("div");
    navRoot.setAttribute("data-sidebar-navigation-root", "true");
    navRoot.getBoundingClientRect = () => rect(0, 0, sidebarWidth, 900);

    const contentsWrapper = document.createElement("div");
    contentsWrapper.style.display = "contents";

    const nav = document.createElement("nav");
    nav.setAttribute("role", "navigation");
    nav.getBoundingClientRect = () => rect(0, 0, sidebarWidth, 820);

    const homeDestination = document.createElement("button");
    homeDestination.setAttribute("data-sidebar-destination", "builtin:home");
    homeDestination.setAttribute("aria-current", "page");

    const scroll = document.createElement("div");
    scroll.setAttribute("data-app-action-sidebar-scroll", "");
    const threadRow = document.createElement("button");
    threadRow.setAttribute("data-app-action-sidebar-thread-row", "thread-1");
    threadRow.textContent = "Thread 1";
    scroll.append(threadRow);

    const newThreadButton = document.createElement("button");
    newThreadButton.type = "button";
    newThreadButton.textContent = "New thread";

    nav.append(newThreadButton, homeDestination, scroll);

    const footer = document.createElement("div");
    footer.getBoundingClientRect = () => rect(0, 820, sidebarWidth, 80);
    const toolbarRow = document.createElement("div");
    toolbarRow.getBoundingClientRect = () => rect(0, 820, sidebarWidth, 44);
    const profileButton = document.createElement("button");
    profileButton.type = "button";
    profileButton.setAttribute("aria-haspopup", "menu");
    profileButton.textContent = "Profile";
    const iconGroup = document.createElement("div");
    iconGroup.getBoundingClientRect = () => rect(236, 824, 36, 36);
    const usageButton = document.createElement("button");
    usageButton.type = "button";
    usageButton.setAttribute("data-uniform", "true");
    iconGroup.append(usageButton);
    toolbarRow.append(profileButton, iconGroup);
    footer.append(toolbarRow);

    contentsWrapper.append(nav, footer);
    navRoot.append(contentsWrapper);
    aside.append(navRoot);

    const main = document.createElement("main");
    main.setAttribute("data-app-shell-main-surface", "default");
    main.getBoundingClientRect = () => rect(sidebarWidth, 44, 1400 - sidebarWidth, 856);

    document.body.append(titlebar, aside, main);
    return {
      titlebar,
      aside,
      navRoot,
      nav,
      homeDestination,
      threadRow,
      newThreadButton,
      footer,
      iconGroup,
      usageButton,
      main,
      setSidebarWidth(next: number) {
        sidebarWidth = next;
      },
    };
  }

  it("mounts the Settings button in Codex 26.1204 single-column sidebar, shows update dot, and switches cleanly with rail mode", async () => {
    const actualTrigger = await vi.importActual<typeof import("../src/settings/trigger.js")>(
      "../src/settings/trigger.js",
    );
    const { aside, iconGroup, usageButton } = mountSingleColumnSidebarDom();

    expect(actualTrigger.inspectRendererSettingsContract(document)).toEqual({
      railCount: 0,
      visibleRailCount: 0,
      insertionPointCount: 1,
    });

    const onOpen = vi.fn();
    const control = actualTrigger.installRendererSettingsRailTrigger({
      available: true,
      onOpen,
      ownerDocument: document,
    });

    try {
      expect(control.root).not.toBeNull();
      expect(control.root?.parentElement).toBe(iconGroup);
      expect(control.root?.previousElementSibling).toBe(usageButton);
      expect(control.root?.getAttribute("data-codexhost-mount-surface")).toBe("sidebar-footer");
      expect(control.root?.style.flexShrink).toBe("0");

      // Update badge lights up and clicking opens the Updates page.
      control.setUpdateAvailable(true);
      control.setUpdateReadyVersion?.("0.9.0");
      expect(control.root?.hasAttribute("data-update-available")).toBe(true);
      expect(control.root?.hasAttribute("data-update-ready")).toBe(true);
      const button = control.root!.querySelector("button")!;
      const dot = button.querySelector("span")!;
      expect(dot.style.display).toBe("block");

      button.click();
      expect(onOpen).toHaveBeenCalledWith(button, "updates");

      // Switching back to a visible navigation rail relocates the same trigger into the rail.
      const rail = document.createElement("nav");
      rail.setAttribute("data-app-navigation-rail", "true");
      rail.getBoundingClientRect = () => rect(0, 44, 52, 856);
      const railColumn = document.createElement("div");
      const railDest = document.createElement("button");
      railDest.setAttribute("data-sidebar-destination", "builtin:home");
      railColumn.append(railDest);
      rail.append(railColumn);
      aside.prepend(rail);

      expect(actualTrigger.inspectRendererSettingsContract(document)).toEqual({
        railCount: 1,
        visibleRailCount: 1,
        insertionPointCount: 1,
      });
      expect(control.refresh()).toBe(true);
      expect(control.root?.parentElement).toBe(railColumn);
      expect(control.root?.getAttribute("data-codexhost-mount-surface")).toBe("rail");

      // Hiding the rail switches back to the single-column footer container.
      rail.getBoundingClientRect = () => rect(0, 0, 0, 0);
      expect(control.refresh()).toBe(true);
      expect(control.root?.parentElement).toBe(iconGroup);
      expect(control.root?.getAttribute("data-codexhost-mount-surface")).toBe("sidebar-footer");
    } finally {
      control.dispose();
    }
  });

  it("aligns the settings page to the docked single-column sidebar, tracks resizes, and closes on sidebar clicks", () => {
    const resizeCallbacks: Array<() => void> = [];
    class FakeResizeObserver {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const { aside, threadRow, newThreadButton, iconGroup, setSidebarWidth } =
      mountSingleColumnSidebarDom();
    const triggerWrap = document.createElement("div");
    triggerWrap.setAttribute("data-codexhost-settings-trigger", "navigation-rail");
    const triggerButton = document.createElement("button");
    triggerWrap.append(triggerButton);
    iconGroup.append(triggerWrap);

    const surface = document.createElement("section");
    const onNavigateAway = vi.fn();
    const railPage = attachRendererSettingsRailPage({
      ownerDocument: document,
      surface,
      onNavigateAway,
    });

    try {
      expect(surface.style.getPropertyValue("--codexhost-settings-rail-right")).toBe("280px");
      expect(surface.style.getPropertyValue("--codexhost-settings-rail-top")).toBe("44px");
      expect(aside.hasAttribute("data-codexhost-settings-open")).toBe(true);

      // Dragging the docked sidebar updates the left edge of the settings page.
      setSidebarWidth(348);
      resizeCallbacks.at(-1)?.();
      expect(surface.style.getPropertyValue("--codexhost-settings-rail-right")).toBe("348px");

      // Clicking CodexHost's own trigger inside the sidebar does not dismiss Settings.
      triggerButton.click();
      expect(onNavigateAway).not.toHaveBeenCalled();

      // Clicking a native thread row or sidebar button dismisses Settings.
      threadRow.click();
      expect(onNavigateAway).toHaveBeenCalledTimes(1);

      newThreadButton.click();
      expect(onNavigateAway).toHaveBeenCalledTimes(2);
    } finally {
      railPage.dispose();
    }
    expect(aside.hasAttribute("data-codexhost-settings-open")).toBe(false);
  });

  it("mounts a restrained Shadow DOM fallback update banner when sidebar trigger mount fails and removes it on recovery, open, or dismiss", async () => {
    vi.useFakeTimers();
    triggerRefresh.mockReturnValue(false);
    const onUpdateStateChange = vi.fn();
    const clients = {
      current: updateClient(async () => ({
        ...failedUpdateCheck(),
        latestVersion: "0.9.0",
        updateAvailable: true,
        installationAvailable: true,
        stagedVersion: "0.9.0",
        backgroundPhase: "ready",
        error: null,
      })),
    };

    const lifecycle = installRendererSettingsLifecycle(window, {
      getUpdateClient: () => clients.current,
      onUpdateStateChange,
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(onUpdateStateChange).toHaveBeenLastCalledWith({
        updateAvailable: true,
        updateReadyVersion: "0.9.0",
        latestVersion: "0.9.0",
      });
      expect(lifecycle.updateState).toEqual({
        updateAvailable: true,
        updateReadyVersion: "0.9.0",
        latestVersion: "0.9.0",
      });

      const host = document.querySelector<HTMLElement>(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`);
      expect(host).not.toBeNull();
      expect(host?.shadowRoot).not.toBeNull();
      const openBtn = host!.shadowRoot!.querySelector<HTMLButtonElement>(
        "[data-codexhost-update-fallback-open]",
      );
      expect(openBtn?.textContent).toContain("0.9.0");

      // Clicking the banner opens Settings directly to the Updates page.
      openBtn?.click();
      expect(shellOpenSettings).toHaveBeenCalledWith(undefined, "updates");

      // Opening Settings hides the fallback banner; closing brings it back while still unmounted.
      const shellOptions = vi.mocked(installRendererSettingsShell).mock.calls.at(-1)?.[3];
      shellOptions?.onOpenChange?.(true);
      expect(document.querySelector(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`)).toBeNull();
      shellOptions?.onOpenChange?.(false);
      expect(document.querySelector(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`)).not.toBeNull();

      // Recovering the sidebar trigger immediately removes the fallback banner.
      triggerRefresh.mockReturnValue(true);
      expect(lifecycle.refresh()).toBe(true);
      expect(document.querySelector(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`)).toBeNull();

      // Losing the sidebar trigger again shows it; dismissing hides it for the rest of the session.
      triggerRefresh.mockReturnValue(false);
      expect(lifecycle.refresh()).toBe(false);
      const remounted = document.querySelector<HTMLElement>(
        `[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`,
      );
      expect(remounted).not.toBeNull();
      remounted!
        .shadowRoot!.querySelector<HTMLButtonElement>("[data-codexhost-update-fallback-close]")
        ?.click();
      expect(document.querySelector(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`)).toBeNull();

      lifecycle.refresh();
      expect(document.querySelector(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`)).toBeNull();
    } finally {
      lifecycle.dispose();
    }
  });

  it("mounts the Settings [C] CH pill to the left of main titlebar right actions, falls back to end slot when absent, and switches cleanly to rail mode", async () => {
    const actualTrigger = await vi.importActual<typeof import("../src/settings/trigger.js")>(
      "../src/settings/trigger.js",
    );
    const dom = mountSingleColumnSidebarDom();

    const mainTitlebar = document.createElement("div");
    mainTitlebar.setAttribute("data-app-shell-main-titlebar", "true");
    const headerToolbar = document.createElement("div");
    headerToolbar.setAttribute("data-app-shell-header-toolbar", "true");
    const titleSpan = document.createElement("div");
    titleSpan.textContent = "Chat title";
    const rightActions = document.createElement("div");
    const actionsGroup = document.createElement("div");
    actionsGroup.setAttribute("data-control-group", "");
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.setAttribute("aria-label", "Chat actions");
    actionsGroup.append(moreBtn);
    rightActions.append(actionsGroup);
    headerToolbar.append(titleSpan, rightActions);
    mainTitlebar.append(headerToolbar);

    const endSlot = document.createElement("div");
    endSlot.setAttribute("data-app-shell-header-slot", "end");
    const focusMain = document.createElement("div");
    focusMain.setAttribute("data-app-shell-focus-area", "main");
    const controlGroup = document.createElement("div");
    controlGroup.setAttribute("data-control-group", "");
    const tabsBtn = document.createElement("button");
    tabsBtn.type = "button";
    tabsBtn.setAttribute("aria-label", "Show tabs");
    controlGroup.append(tabsBtn);
    focusMain.append(controlGroup);
    endSlot.append(focusMain);
    dom.titlebar.append(mainTitlebar, endSlot);

    const onOpen = vi.fn();
    const trigger = actualTrigger.installRendererSettingsRailTrigger({
      available: true,
      onOpen,
      ownerDocument: document,
    });

    try {
      // Mounted immediately to the left of the conversation `...` / Share action group.
      expect(trigger.root).not.toBeNull();
      expect(trigger.root?.parentElement).toBe(rightActions);
      expect(trigger.root?.nextSibling).toBe(actionsGroup);
      expect(trigger.root?.getAttribute("data-codexhost-mount-surface")).toBe("titlebar-end");
      expect(trigger.root?.querySelector("button")?.textContent).toBe("CH");

      // Repeated refresh keeps exact position with zero churn.
      expect(trigger.refresh()).toBe(true);
      expect(trigger.root?.nextSibling).toBe(actionsGroup);

      // Update dot and click opening Updates work in titlebar-end mode.
      trigger.setUpdateAvailable(true);
      trigger.setUpdateReadyVersion?.("0.9.5");
      expect(trigger.root?.hasAttribute("data-update-ready")).toBe(true);
      trigger.root?.querySelector("button")?.click();
      expect(onOpen).toHaveBeenCalledWith(expect.any(HTMLButtonElement), "updates");

      // On pages without main-titlebar right actions (e.g. New Chat), falls back to end slot,
      // and stays mounted even when the sidebar collapses.
      actionsGroup.remove();
      dom.aside.setAttribute("hidden", "");
      dom.navRoot.getBoundingClientRect = () => rect(0, 0, 0, 0);
      expect(trigger.refresh()).toBe(true);
      expect(trigger.root?.parentElement).toBe(focusMain);
      expect(trigger.root?.nextSibling).toBe(controlGroup);
      expect(actualTrigger.inspectRendererSettingsContract(document).insertionPointCount).toBe(1);

      // On pages where the titlebar end slot is offset down (e.g. Automations / Spaces / Plugins),
      // pins directly to the top-right strip of the titlebar instead of overlapping page buttons.
      endSlot.innerHTML =
        '<div aria-hidden="true"></div><div><div class="inline-flex"></div></div>';
      endSlot.getBoundingClientRect = () => rect(1330, 46, 70, 46);
      expect(trigger.refresh()).toBe(true);
      expect(trigger.root?.parentElement).toBe(dom.titlebar);
      expect(trigger.root?.getAttribute("data-codexhost-mount-surface")).toBe("titlebar-end");
      expect(trigger.root?.style.position).toBe("absolute");
      expect(trigger.root?.style.right).toBe("12px");

      // Restoring legacy 2-column rail switches back to icon-only rail mode.
      const rail = document.createElement("nav");
      rail.setAttribute("data-app-navigation-rail", "true");
      rail.getBoundingClientRect = () => rect(0, 44, 56, 856);
      const column = document.createElement("div");
      const dest = document.createElement("button");
      dest.setAttribute("data-sidebar-destination", "builtin:home");
      column.append(dest);
      rail.append(column);
      document.body.prepend(rail);

      expect(trigger.refresh()).toBe(true);
      expect(trigger.root?.parentElement).toBe(column);
      expect(trigger.root?.getAttribute("data-codexhost-mount-surface")).toBe("rail");
      expect(trigger.root?.querySelector("button")?.textContent).toBe("");
    } finally {
      trigger.dispose();
    }
  });
});
