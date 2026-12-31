// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_SIDEBAR_BG_VAR,
  DESKTOP_SURFACE_BG_VAR,
  DESKTOP_SURFACE_HOST_BACKGROUND,
  isOpaqueCssColor,
} from "../src/desktop-surface-theme.js";
import {
  DESKTOP_SURFACE_HOST_ATTRIBUTE,
  installDesktopSurfacesLifecycle,
  RETURN_TO_GROUP_BANNER_ATTRIBUTE,
  ROLES_TRIGGER_ATTRIBUTE,
  SIDEBAR_GROUPS_HOST_ATTRIBUTE,
} from "../src/desktop-surfaces-lifecycle.js";
import {
  findDockedLeftPanel,
  findSidebarActionInsertionPoint,
  findSidebarNavListInsertionPoint,
  findTitlebarEndInsertionPoint,
} from "../src/settings/sidebar-slot.js";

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

function setupCodexDesktopDom() {
  document.body.innerHTML = "";
  const aside = document.createElement("aside");
  aside.setAttribute("data-app-shell-left-panel-appearance", "default");
  aside.getBoundingClientRect = () => rect(0, 46, 334, 903);

  const rail = document.createElement("nav");
  rail.setAttribute("data-app-navigation-rail", "true");
  rail.getBoundingClientRect = () => rect(0, 46, 52, 903);
  const column = document.createElement("div");
  const nativeDest = document.createElement("button");
  nativeDest.setAttribute("data-sidebar-destination", "threads");
  const settingsAnchor = document.createElement("div");
  settingsAnchor.setAttribute("data-codexhost-settings-trigger", "settings");
  column.append(nativeDest, settingsAnchor);
  rail.append(column);

  const sidebarScroll = document.createElement("div");
  sidebarScroll.setAttribute("data-app-action-sidebar-scroll", "");
  sidebarScroll.getBoundingClientRect = () => rect(52, 161, 282, 740);
  const nativeThread = document.createElement("button");
  nativeThread.setAttribute("data-app-action-sidebar-thread-row", "row-1");
  nativeThread.textContent = "Native Thread";
  sidebarScroll.append(nativeThread);

  aside.append(rail, sidebarScroll);

  const main = document.createElement("main");
  main.setAttribute("data-app-shell-main-surface", "default");
  main.getBoundingClientRect = () => rect(334, 46, 1122, 903);

  document.body.append(aside, main);
  return { aside, rail, column, settingsAnchor, sidebarScroll, nativeThread, main };
}

describe("Desktop Group Chats & Roles lifecycle", () => {
  afterEach(() => {
    delete window.__codexhostDesktopSurfacesV1;
    document.documentElement.removeAttribute("data-platform");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("style");
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("closes the Roles surface before opening Settings, and omits the entry without a host opener", () => {
    setupCodexDesktopDom();
    type Adapter = Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2];
    const capturedAdapters: Adapter[] = [];
    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadowRoot, adapter) => {
        capturedAdapters.push(adapter);
        return { unmount() {} };
      },
      mountGroupsSidebar: () => ({ unmount() {} }),
    };
    const hostOptions = {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    } satisfies Parameters<typeof installDesktopSurfacesLifecycle>[1];
    const openSettings = vi.fn();
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      ...hostOptions,
      settingsLifecycle: { close: vi.fn(), openSettings },
    });
    lifecycle.open("roles");
    expect(lifecycle.activeKind).toBe("roles");

    // Settings opens with the Roles surface already gone, so the two never stack.
    let activeKindWhenSettingsOpened: string | null = "roles";
    openSettings.mockImplementation(() => {
      activeKindWhenSettingsOpened = lifecycle.activeKind;
    });
    capturedAdapters.at(-1)?.onOpenSettings?.();
    expect(activeKindWhenSettingsOpened).toBeNull();
    expect(document.querySelector(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}]`)).toBeNull();
    expect(openSettings).toHaveBeenCalledTimes(1);
    lifecycle.dispose();

    const webLifecycle = installDesktopSurfacesLifecycle(window, hostOptions);
    webLifecycle.open("roles");
    expect(capturedAdapters.at(-1)?.onOpenSettings).toBeUndefined();
    webLifecycle.dispose();
  });

  it("defers Harness inspection until a surface subscribes, uses background priority, and streams ready Harnesses", async () => {
    setupCodexDesktopDom();
    type Adapter = Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2];
    type HarnessItems = Awaited<
      Parameters<Parameters<Adapter["subscribeHarnessCatalog"]>[0]["onRequest"]>[0]
    >;

    const ready = {
      status: "ready",
      catalog: {
        models: [
          {
            ref: { id: "example-model" },
            label: "Example model",
            fastModel: { id: "example-model-fast" },
          },
          { ref: { id: "example-model", serviceTier: "ultrafast" }, label: "Example · Ultrafast" },
        ],
        thinkingOptions: [],
      },
    } as const;
    const inspection = Promise.withResolvers<typeof ready>();
    const claudeIconStyle = {
      vector: {
        viewBox: "-0.6 -0.6 25.2 25.2",
        color: "#d97757",
        paths: [{ d: "M1 1h10v10H1z" }],
      },
    };
    const listHarnessPlugins = vi.fn(async () => ({
      plugins: [
        { id: "antigravity", name: "Antigravity CLI" },
        { id: "claude-code", name: "Claude Code", iconStyle: claudeIconStyle },
      ],
    }));
    const inspectHarness = vi.fn(
      async ({ harnessId }: { harnessId: string }, _options?: unknown) =>
        harnessId === "antigravity" ? inspection.promise : ready,
    );

    let activeRequest: Promise<HarnessItems> | undefined;
    let latestItems: HarnessItems = [];
    let resolved = false;
    let resets = 0;

    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadow, adapter) => {
        const unsubscribe = adapter.subscribeHarnessCatalog({
          onRequest(request) {
            activeRequest = request;
            resolved = false;
            void request.then((items) => {
              if (activeRequest !== request) return;
              latestItems = items;
              resolved = true;
            });
          },
          onProgress(request, items) {
            if (activeRequest !== request) return;
            latestItems = items;
          },
          onReset() {
            activeRequest = undefined;
            latestItems = [];
            resolved = false;
            resets += 1;
          },
        });
        return { unmount: unsubscribe };
      },
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    type Client = ReturnType<Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]>;
    let client: Client = null;
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => client,
      getLocale: () => "en-US",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
      openRoleDraft: async () => {},
    });
    try {
      vi.useFakeTimers();
      client = { listHarnessPlugins, inspectHarness } as unknown as Client;
      lifecycle.syncLocalHostClient();
      lifecycle.refresh();
      await vi.advanceTimersByTimeAsync(0);

      // Sidebar mount + Host connect alone must not trigger bulk Harness inspection at startup.
      expect(listHarnessPlugins).not.toHaveBeenCalled();
      expect(inspectHarness).not.toHaveBeenCalled();

      // Opening Roles subscribes and inspects plugins at background priority.
      expect(lifecycle.open("roles")).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(listHarnessPlugins).toHaveBeenCalledTimes(1);
      expect(inspectHarness).toHaveBeenCalledWith(
        { harnessId: "antigravity" },
        { priority: "background" },
      );
      expect(inspectHarness).toHaveBeenCalledWith(
        { harnessId: "claude-code" },
        { priority: "background" },
      );
      expect(resolved).toBe(false);
      expect(latestItems.filter((item) => item.installed !== false)).toMatchObject([
        { id: "codex" },
        {
          id: "claude-code",
          iconStyle: claudeIconStyle,
          models: [
            {
              id: "example-model",
              fastModel: "example-model-fast",
              ultrafastModel: "example-model\u001fultrafast",
            },
            { id: "example-model\u001fultrafast" },
          ],
        },
      ]);

      inspection.resolve(ready);
      await vi.waitFor(() => {
        expect(resolved).toBe(true);
        expect(latestItems.filter((item) => item.installed !== false).map(({ id }) => id)).toEqual([
          "codex",
          "antigravity",
          "claude-code",
        ]);
      });
      expect(resets).toBe(0);
    } finally {
      lifecycle.dispose();
      vi.useRealTimers();
    }
  });

  it("retries failed Harness catalog queries on reopen and isolates cache and progress per Host client", async () => {
    setupCodexDesktopDom();
    type Adapter = Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2];
    type HarnessItems = Awaited<
      Parameters<Parameters<Adapter["subscribeHarnessCatalog"]>[0]["onRequest"]>[0]
    >;

    const ready = {
      status: "ready",
      catalog: {
        models: [{ ref: { id: "example-model" }, label: "Example model" }],
        thinkingOptions: [],
      },
    } as const;

    let activeRequest: Promise<HarnessItems> | undefined;
    let latestItems: HarnessItems = [];
    let resolved = false;
    let resets = 0;

    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadow, adapter) => {
        const unsubscribe = adapter.subscribeHarnessCatalog({
          onRequest(request) {
            activeRequest = request;
            resolved = false;
            void request.then((items) => {
              if (activeRequest !== request) return;
              latestItems = items;
              resolved = true;
            });
          },
          onProgress(request, items) {
            if (activeRequest !== request) return;
            latestItems = items;
          },
          onReset() {
            activeRequest = undefined;
            latestItems = [];
            resolved = false;
            resets += 1;
          },
        });
        return { unmount: unsubscribe };
      },
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    let pluginAttempts = 0;
    let antigravityAttempts = 0;
    const clientA = {
      listHarnessPlugins: vi.fn(async () => {
        pluginAttempts += 1;
        if (pluginAttempts === 1) throw new Error("plugins warming up");
        return {
          plugins: [
            { id: "antigravity", name: "Antigravity CLI" },
            { id: "claude-code", name: "Claude Code" },
          ],
        };
      }),
      inspectHarness: vi.fn(async ({ harnessId }: { harnessId: string }) => {
        if (harnessId === "antigravity") {
          antigravityAttempts += 1;
          if (antigravityAttempts === 1) throw new Error("transient inspection failure");
        }
        return ready;
      }),
    };

    type Client = ReturnType<Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]>;
    let client: Client = clientA as unknown as Client;
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => client,
      getLocale: () => "en-US",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
      openRoleDraft: async () => {},
    });
    try {
      // Attempt 1: listHarnessPlugins fails -> only Codex is returned and result is NOT cached.
      lifecycle.open("roles");
      await vi.waitFor(() => expect(resolved).toBe(true));
      expect(latestItems.map(({ id }) => id)).toEqual(["codex"]);

      // Attempt 2 on same client: listHarnessPlugins succeeds, antigravity fails -> not cached.
      lifecycle.close();
      lifecycle.open("roles");
      await vi.waitFor(() => expect(resolved).toBe(true));
      expect(latestItems.filter((item) => item.installed !== false).map(({ id }) => id)).toEqual([
        "codex",
        "claude-code",
      ]);

      // Attempt 3 on same client: retries and caches the healthy result.
      lifecycle.close();
      lifecycle.open("roles");
      await vi.waitFor(() => expect(resolved).toBe(true));
      expect(latestItems.filter((item) => item.installed !== false).map(({ id }) => id)).toEqual([
        "codex",
        "antigravity",
        "claude-code",
      ]);

      // Attempt 4 within TTL hits cache without re-querying.
      lifecycle.close();
      lifecycle.open("roles");
      await vi.waitFor(() => expect(resolved).toBe(true));
      expect(clientA.listHarnessPlugins).toHaveBeenCalledTimes(3);

      // Reconnecting to clientB clears clientA options immediately and never leaks them into progress.
      const clientBInspect = Promise.withResolvers<typeof ready>();
      const clientB = {
        sendDesktopSurfaceRequest: vi.fn(async () => ({
          data: [{ id: "gpt-5.4", displayName: "GPT-5.4" }],
        })),
        listHarnessPlugins: vi.fn(async () => ({ plugins: [{ id: "zcode", name: "ZCode" }] })),
        inspectHarness: vi.fn(() => clientBInspect.promise),
      };
      client = clientB as unknown as Client;
      lifecycle.syncLocalHostClient();
      expect(resolved).toBe(false);
      expect(latestItems.map(({ id }) => id)).toEqual(["codex"]);

      await vi.waitFor(() =>
        expect(latestItems).toMatchObject([{ id: "codex", models: [{ id: "gpt-5.4" }] }]),
      );
      expect(latestItems.map(({ id }) => id)).toEqual(["codex"]);

      // Disconnect while open resets listeners; reconnecting while closed stays lazy.
      client = null;
      lifecycle.syncLocalHostClient();
      expect(resets).toBe(1);

      // Resolving retired clientB inspection after disconnect must not re-publish stale items.
      clientBInspect.resolve(ready);
      await Promise.resolve();
      expect(latestItems).toEqual([]);

      lifecycle.close();
      const clientC = {
        listHarnessPlugins: vi.fn(async () => ({ plugins: [{ id: "pi", name: "Pi" }] })),
        inspectHarness: vi.fn(async () => ready),
      };
      client = clientC as unknown as Client;
      lifecycle.syncLocalHostClient();
      expect(clientC.listHarnessPlugins).not.toHaveBeenCalled();

      lifecycle.open("roles");
      await vi.waitFor(() => {
        expect(resolved).toBe(true);
        expect(latestItems.filter((item) => item.installed !== false).map(({ id }) => id)).toEqual([
          "codex",
          "pi",
        ]);
      });
    } finally {
      lifecycle.dispose();
    }
  });

  it("embeds Group Chats in the Thread sidebar, opens Roles/Groups strictly inside Main pane, starts Role threads, and dismisses on native sidebar clicks", async () => {
    const { column, settingsAnchor, sidebarScroll, nativeThread } = setupCodexDesktopDom();
    const unmountSpy = vi.fn();
    const sidebarUnmountSpy = vi.fn();
    const sidebarSetActiveSpy = vi.fn();
    const openRoomSpy = vi.fn();
    let capturedAdapter:
      Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2] | null = null;

    const mountSpy = vi.fn((kind, shadowRoot, adapter, options) => {
      capturedAdapter = adapter;
      const marker = shadowRoot.ownerDocument.createElement("div");
      marker.textContent = `${kind}:${options?.initialRoomId ?? ""}`;
      shadowRoot.append(marker);
      return { openRoom: openRoomSpy, unmount: unmountSpy };
    });
    const mountGroupsSidebarSpy = vi.fn((shadowRoot, adapter) => {
      capturedAdapter = adapter;
      const marker = shadowRoot.ownerDocument.createElement("div");
      marker.textContent = "sidebar-groups";
      shadowRoot.append(marker);
      return { setActive: sidebarSetActiveSpy, unmount: sidebarUnmountSpy };
    });
    window.__codexhostDesktopSurfacesV1 = {
      mount: mountSpy,
      mountGroupsSidebar: mountGroupsSidebarSpy,
    };

    const onBeforeOpen = vi.fn();
    const openThread = vi.fn(async () => undefined);
    const openRoleDraft = vi.fn<
      Parameters<typeof installDesktopSurfacesLifecycle>[1]["openRoleDraft"]
    >(async () => undefined);
    const sendDesktopSurfaceRequest = vi.fn(async () => ({ rooms: [] }));
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () =>
        ({
          sendDesktopSurfaceRequest,
          subscribeGroupsChanged: () => () => {},
          listHarnessPlugins: async () => ({ plugins: [] }),
        }) as unknown as ReturnType<
          Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]
        >,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => ["/repo/a"],
      openThread,
      openRoleDraft,
      settingsLifecycle: { close: onBeforeOpen },
    });

    // Roles rail trigger sits right before Settings, and Group Chats is prepended inside sidebar scroll.
    const rolesTrigger = column.querySelector(`[${ROLES_TRIGGER_ATTRIBUTE}]`);
    expect(rolesTrigger).not.toBeNull();
    expect(rolesTrigger?.nextElementSibling).toBe(settingsAnchor);
    const sidebarGroups = sidebarScroll.firstElementChild;
    expect(sidebarGroups?.getAttribute(SIDEBAR_GROUPS_HOST_ATTRIBUTE)).toBe("groups");
    expect(mountGroupsSidebarSpy).toHaveBeenCalledTimes(1);
    // Two-column layout: a steady first position is not moved again on later refreshes.
    const move = vi.spyOn(sidebarScroll, "insertBefore");
    lifecycle.refresh();
    expect(move).not.toHaveBeenCalled();
    move.mockRestore();

    // Clicking Roles opens full-height over Main pane (left=334, top=0, width=1122, height=949).
    const setPropertySpy = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    rolesTrigger?.querySelector("button")?.click();
    expect(onBeforeOpen).toHaveBeenCalledTimes(1);
    expect(lifecycle.activeKind).toBe("roles");
    const rolesHost = document.querySelector<HTMLElement>(
      `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`,
    );
    expect(rolesHost?.style.left).toBe("334px");
    expect(rolesHost?.style.top).toBe("0px");
    expect(rolesHost?.style.width).toBe("1122px");
    expect(rolesHost?.style.height).toBe("949px");
    expect(rolesHost?.style.borderTopLeftRadius).toBe("0px");
    expect(setPropertySpy).toHaveBeenCalledWith("-webkit-app-region", "no-drag");
    setPropertySpy.mockRestore();
    expect(Number(rolesHost?.style.zIndex)).toBeLessThan(60);

    const roleButton = rolesTrigger!.querySelector("button")!;
    roleButton.getBoundingClientRect = () => rect(8, 20, 36, 36);
    const nativeMatches = roleButton.matches.bind(roleButton);
    let focusVisible = false;
    vi.spyOn(roleButton, "matches").mockImplementation((selector) =>
      selector === ":focus-visible" ? focusVisible : nativeMatches(selector),
    );
    roleButton.focus();
    expect(roleButton.hasAttribute("aria-describedby")).toBe(false);
    roleButton.blur();

    focusVisible = true;
    roleButton.focus();
    const tooltipId = roleButton.getAttribute("aria-describedby");
    expect(tooltipId).toBeTruthy();
    const tooltip = document.getElementById(tooltipId!);
    expect(tooltip?.getAttribute("role")).toBe("tooltip");
    expect(tooltip?.textContent).toBe("角色");
    expect(tooltip?.hidden).toBe(false);
    roleButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(tooltip?.hidden).toBe(true);

    // Clicking a native Thread row in the visible sidebar dismisses the Main-pane overlay immediately.
    nativeThread.click();
    expect(lifecycle.activeKind).toBeNull();
    expect(unmountSpy).toHaveBeenCalledTimes(1);

    // Opening a group room from the sidebar opens GroupChat strictly in Main pane.
    capturedAdapter!.onOpenGroup?.("room-7");
    expect(lifecycle.activeKind).toBe("groups");
    expect(sidebarSetActiveSpy).toHaveBeenLastCalledWith(true);
    const groupHost = document.querySelector<HTMLElement>(
      `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="groups"]`,
    );
    expect(Number(groupHost?.style.zIndex)).toBeLessThan(60);

    lifecycle.open("group-modal");
    const modalHost = document.querySelector<HTMLElement>(
      `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="group-modal"]`,
    );
    expect(Number(modalHost?.style.zIndex)).toBeGreaterThan(60);

    const reviewer = {
      slug: "reviewer",
      name: "Reviewer",
      harnessId: "codex",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      instructions: "Review this change.",
      description: "",
      updatedAt: "2026-12-10T00:00:00.000Z",
    } as const satisfies Parameters<typeof lifecycle.openRoleDraft>[0];
    await capturedAdapter!.openRoleDraft(reviewer);
    expect(openRoleDraft).toHaveBeenCalledWith(reviewer, expect.any(AbortSignal));
    expect(openThread).not.toHaveBeenCalled();
    expect(lifecycle.activeKind).toBeNull();

    const externalRole = { ...reviewer, harnessId: "antigravity" };
    await lifecycle.openRoleDraft(externalRole);
    expect(openRoleDraft).toHaveBeenLastCalledWith(externalRole, expect.any(AbortSignal));
    expect(openThread).not.toHaveBeenCalled();
    expect(lifecycle.activeKind).toBeNull();
    const finishing = Promise.withResolvers<void>();
    openRoleDraft.mockImplementationOnce(async (_role, signal) => {
      await finishing.promise;
      signal.throwIfAborted();
    });
    const canceled = expect(lifecycle.openRoleDraft(reviewer)).rejects.toMatchObject({
      name: "AbortError",
    });
    const latest = lifecycle.openRoleDraft(externalRole);
    expect(openRoleDraft).toHaveBeenLastCalledWith(
      reviewer,
      expect.objectContaining({ aborted: true }),
    );
    finishing.resolve();
    await canceled;
    await latest;
    expect(openRoleDraft).toHaveBeenLastCalledWith(
      externalRole,
      expect.objectContaining({ aborted: false }),
    );

    // Jumping to a native member thread shows the return banner, and clicking it reopens the room.
    capturedAdapter!.onOpenGroup?.("room-9");
    await capturedAdapter!.openNativeThread("thread-42", {
      roomId: "room-9",
      title: "Architecture",
      threadId: "thread-42",
    });
    const banner = document.querySelector(`[${RETURN_TO_GROUP_BANNER_ATTRIBUTE}="room-9"]`);
    expect(banner?.textContent).toContain("Architecture");
    banner?.querySelector("button")?.click();
    expect(lifecycle.activeKind).toBe("groups");

    lifecycle.dispose();
    expect(sidebarUnmountSpy).toHaveBeenCalledTimes(1);
    expect(column.querySelector(`[${ROLES_TRIGGER_ATTRIBUTE}]`)).toBeNull();
    expect(sidebarScroll.querySelector(`[${SIDEBAR_GROUPS_HOST_ATTRIBUTE}]`)).toBeNull();
  });

  it("dismisses the Main-pane surface on native sidebar thread clicks without the legacy left-panel marker", () => {
    const { aside, sidebarScroll, nativeThread } = setupCodexDesktopDom();
    aside.removeAttribute("data-app-shell-left-panel-appearance");
    const sidebar = document.createElement("div");
    sidebar.id = "app-shell-sidebar";
    aside.append(sidebar);
    sidebar.append(sidebarScroll);
    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });
    try {
      expect(lifecycle.open("groups", "room-1")).toBe(true);
      expect(lifecycle.activeKind).toBe("groups");
      nativeThread.click();
      expect(lifecycle.activeKind).toBeNull();
    } finally {
      lifecycle.dispose();
    }
  });

  it("keeps the member return banner through navigation transitions and drops it once the user leaves the target", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { main } = setupCodexDesktopDom();
    const setRoute = (path: string | null) => {
      delete (main as unknown as Record<string, unknown>).__reactFiber$route;
      if (path === null) return;
      const fiber = {
        memoizedProps: { value: { navigationType: "PUSH", location: { pathname: path } } },
        return: null,
        stateNode: { current: null as unknown },
      };
      fiber.stateNode.current = fiber;
      Object.assign(main, { __reactFiber$route: fiber });
    };
    let adapter:
      Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2] | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadow, captured) => {
        adapter = captured;
        return { unmount() {} };
      },
      mountGroupsSidebar: (_shadow, captured) => {
        adapter = captured;
        return { unmount() {} };
      },
    };
    const openThread = vi.fn(async () => undefined);
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread,
      openRoleDraft: async () => undefined,
    });
    const active: (string | null)[] = [];
    adapter!.subscribeActiveThread(() => active.push(adapter!.getActiveThreadId()));
    const banner = () => document.querySelector(`[${RETURN_TO_GROUP_BANNER_ATTRIBUTE}]`);
    const target = (threadId: string) => ({ roomId: "room-9", title: "Architecture", threadId });
    try {
      // A non-Thread transitional route is not "the user navigated away".
      setRoute("/local/thread-a");
      lifecycle.refresh();
      await adapter!.openNativeThread("thread-b", target("thread-b"));
      expect(banner()).not.toBeNull();
      setRoute(null);
      lifecycle.refresh();
      expect(banner()).not.toBeNull();
      setRoute("/local/thread-b");
      lifecycle.refresh();
      expect(banner()).not.toBeNull();
      vi.advanceTimersByTime(1600);
      expect(banner()).not.toBeNull();
      // Leaving the arrived target removes the banner immediately.
      setRoute("/local/thread-c");
      lifecycle.refresh();
      expect(banner()).toBeNull();
      expect(active).toEqual(["thread-a", null, "thread-b", "thread-c"]);

      // Landing on a third Thread while still pending is also a departure.
      await adapter!.openNativeThread("thread-d", target("thread-d"));
      setRoute("/local/thread-e");
      lifecycle.refresh();
      expect(banner()).toBeNull();

      // Native navigation that silently stays on the departing Thread times out.
      setRoute("/local/thread-a");
      lifecycle.refresh();
      await adapter!.openNativeThread("thread-f", target("thread-f"));
      lifecycle.refresh();
      expect(banner()).not.toBeNull();
      vi.advanceTimersByTime(1499);
      expect(banner()).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(banner()).toBeNull();

      // Already on the target: no arrival window, so the next change clears it.
      setRoute("/local/thread-g");
      lifecycle.refresh();
      await adapter!.openNativeThread("thread-g", target("thread-g"));
      expect(banner()).not.toBeNull();
      vi.advanceTimersByTime(1600);
      expect(banner()).not.toBeNull();
      setRoute("/local/thread-a");
      lifecycle.refresh();
      expect(banner()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      lifecycle.dispose();
      delete window.__codexhostDesktopSurfacesV1;
      vi.useRealTimers();
    }
  });

  it("invalidates the group list on the first Host connection and after replacement", async () => {
    setupCodexDesktopDom();
    let capturedAdapter:
      Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2] | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadow, adapter) => {
        capturedAdapter = adapter;
        return { unmount: vi.fn() };
      },
      mountGroupsSidebar: (_shadow, adapter) => {
        capturedAdapter = adapter;
        return { setActive: vi.fn(), unmount: vi.fn() };
      },
    };

    const unsub1 = vi.fn();
    let emit1: ((event: { roomId?: string }) => void) | undefined;
    const unsub2 = vi.fn();
    let emit2: ((event: { roomId?: string }) => void) | undefined;
    const send2 = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "codexhost/thread/tree/read") {
        return { parents: { "t-2": "t-1" } };
      }
      if (params?.cursor === "cursor-2") {
        return {
          data: [
            { id: "t-2", name: "Duplicate", cwd: "/repo/a", updatedAt: 2 },
            {
              id: "t-3",
              name: "Third",
              cwd: "/repo/b",
              updatedAt: 3,
              parentThreadId: "t-1",
              status: { type: "active", activeFlags: ["waitingOnApproval"] },
            },
          ],
          nextCursor: null,
        };
      }
      return {
        data: [
          { id: "t-1", name: "First", cwd: "/repo/a", updatedAt: 1 },
          { id: "t-2", name: "Second", cwd: "/repo/a", updatedAt: 2 },
        ],
        nextCursor: "cursor-2",
      };
    });

    type Client = ReturnType<Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]>;
    const firstClient = {
      sendDesktopSurfaceRequest: vi.fn(async () => ({ data: [] })),
      subscribeGroupsChanged: vi.fn((cb: (event: { roomId?: string }) => void) => {
        emit1 = cb;
        return unsub1;
      }),
    } as unknown as Client;
    let activeClient: Client = null;

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => activeClient,
      getLocale: () => "en-US",
      getWorkspaceRoots: () => [],
      openThread: vi.fn(async () => undefined),
      openRoleDraft: async () => {},
    });

    const received: Array<{ roomId?: string }> = [];
    const stop = capturedAdapter!.subscribeGroupsChanged((event) => received.push(event));
    expect(received).toEqual([]);

    activeClient = firstClient;
    lifecycle.syncLocalHostClient();
    lifecycle.refresh();
    expect(received).toEqual([{}]);
    emit1?.({ roomId: "room-a" });
    expect(received).toEqual([{}, { roomId: "room-a" }]);

    // Replace the local Host client and refresh; subscription should move to the new client.
    activeClient = {
      sendDesktopSurfaceRequest: send2,
      subscribeGroupsChanged: vi.fn((cb: (event: { roomId?: string }) => void) => {
        emit2 = cb;
        return unsub2;
      }),
    } as unknown as Client;
    lifecycle.refresh();
    expect(unsub1).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{}, { roomId: "room-a" }, {}]);

    emit2?.({ roomId: "room-b" });
    expect(received).toEqual([{}, { roomId: "room-a" }, {}, { roomId: "room-b" }]);

    // Paginate thread/list across nextCursor, deduplicate IDs, and coalesce concurrent calls.
    const [threads, concurrentThreads] = await Promise.all([
      capturedAdapter!.listThreads(),
      capturedAdapter!.listThreads(),
    ]);
    expect(concurrentThreads).toEqual(threads);
    expect(threads.map((t) => t.id)).toEqual(["t-1", "t-2", "t-3"]);
    expect(threads.map((t) => t.cwd)).toEqual(["/repo/a", "/repo/a", "/repo/b"]);
    expect(threads[1]?.parentThreadId).toBe("t-1");
    expect(threads[2]?.parentThreadId).toBeUndefined();
    expect(threads[2]?.pendingInteractionKind).toBe("approval");
    expect(send2).toHaveBeenCalledTimes(3);
    expect(send2).toHaveBeenCalledWith("codexhost/thread/tree/read", {});
    expect(send2).toHaveBeenCalledWith("thread/list", { limit: 100 });
    expect(send2).toHaveBeenCalledWith("thread/list", { limit: 100, cursor: "cursor-2" });

    stop();
    expect(unsub2).toHaveBeenCalledTimes(1);
    lifecycle.dispose();
  });

  it("prefers Codex config/read model over model/list isDefault and falls back when unavailable", async () => {
    setupCodexDesktopDom();
    type Adapter = Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2];
    type HarnessItems = Awaited<
      Parameters<Parameters<Adapter["subscribeHarnessCatalog"]>[0]["onRequest"]>[0]
    >;

    let latestPromise: Promise<HarnessItems> | undefined;
    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadow, adapter) => {
        const unsub = adapter.subscribeHarnessCatalog({
          onRequest(request) {
            latestPromise = request;
          },
          onProgress() {},
          onReset() {},
        });
        return { unmount: unsub };
      },
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    type Client = ReturnType<Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]>;
    const sendDesktopSurfaceRequest = vi.fn(async (method: string) => {
      if (method === "model/list") {
        return {
          data: [
            {
              model: "gpt-5.4",
              displayName: "GPT-5.4",
              isDefault: true,
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "medium" },
                { reasoningEffort: "high" },
                { reasoningEffort: "xhigh" },
              ],
              serviceTiers: [{ id: "priority" }, { id: "ultrafast" }],
            },
            { model: "o3", displayName: "o3", isDefault: false },
          ],
        };
      }
      if (method === "config/read") {
        return { config: { model: "o3" }, origins: {} };
      }
      return { data: [] };
    });
    let client: Client = { sendDesktopSurfaceRequest } as unknown as Client;

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => client,
      getLocale: () => "en-US",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
      openRoleDraft: async () => {},
    });
    try {
      lifecycle.syncLocalHostClient();
      lifecycle.open("roles");
      const items = await latestPromise!;
      const codex = items.find((item) => item.id === "codex");
      expect(codex?.models?.find((m) => m.isDefault)?.id).toBe("o3");
      expect(codex?.models?.find((m) => m.id === "gpt-5.4")?.isDefault).toBeUndefined();
      expect(codex?.models?.find((m) => m.id === "gpt-5.4")).toMatchObject({
        fastModel: "gpt-5.4\u001fpriority",
        ultrafastModel: "gpt-5.4\u001fultrafast",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
          { id: "xhigh", label: "Extra High" },
        ],
      });
      expect(codex?.models?.find((m) => m.id === "o3")?.fastModel).toBeUndefined();

      // Switch to a client where config/read returns a model absent from model/list;
      // it must be injected at index 0 with isDefault=true while clearing prior default markers.
      client = {
        sendDesktopSurfaceRequest: vi.fn(async (method: string) => {
          if (method === "model/list") {
            return {
              data: [{ model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }],
            };
          }
          if (method === "config/read") {
            return { config: { model: "custom-codex-model" }, origins: {} };
          }
          return { data: [] };
        }),
      } as unknown as Client;
      lifecycle.syncLocalHostClient();
      const customDefaultItems = await latestPromise!;
      const customDefaultCodex = customDefaultItems.find((item) => item.id === "codex");
      expect(customDefaultCodex?.models?.[0]).toMatchObject({
        id: "custom-codex-model",
        label: "custom-codex-model",
        isDefault: true,
      });
      expect(
        customDefaultCodex?.models?.find((m) => m.id === "gpt-5.4")?.isDefault,
      ).toBeUndefined();

      // Switch to a client where config/read fails; fallback to model/list isDefault.
      client = {
        sendDesktopSurfaceRequest: vi.fn(async (method: string) => {
          if (method === "model/list") {
            return {
              data: [
                { model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true },
                { model: "o3", displayName: "o3", isDefault: false },
              ],
            };
          }
          throw new Error("config/read unsupported");
        }),
      } as unknown as Client;
      lifecycle.syncLocalHostClient();
      const fallbackItems = await latestPromise!;
      const fallbackCodex = fallbackItems.find((item) => item.id === "codex");
      expect(fallbackCodex?.models?.find((m) => m.isDefault)?.id).toBe("gpt-5.4");
    } finally {
      lifecycle.dispose();
    }
  });

  it("skips inactive cached pages, covers the right-pane titlebar full-height when expanded, and preserves leading cutout when collapsed on macOS", () => {
    document.documentElement.setAttribute("data-platform", "darwin");
    document.body.innerHTML = "";
    const resizeCallbacks: Array<() => void> = [];
    const observedElements = new Set<Element>();
    class FakeResizeObserver {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        resizeCallbacks.push(cb);
      }
      observe(target: Element) {
        observedElements.add(target);
      }
      disconnect() {
        observedElements.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.getBoundingClientRect = () => rect(0, 0, 1512, 46);

    const backing = document.createElement("div");
    backing.setAttribute("aria-hidden", "true");
    backing.setAttribute("data-app-shell-surface-backing", "true");
    let sidebarWidth = 442;
    backing.getBoundingClientRect = () =>
      sidebarWidth > 52 ? rect(sidebarWidth, 0, 1512 - sidebarWidth, 894) : rect(0, 0, 1512, 894);

    // Floating peek left panel appears earlier in DOM than the docked left panel.
    const floatingAside = document.createElement("aside");
    floatingAside.setAttribute("data-app-shell-floating-left-panel", "true");
    floatingAside.setAttribute("data-app-shell-left-panel-appearance", "default");
    floatingAside.getBoundingClientRect = () => rect(0, 0, 340, 894);

    const dockedAside = document.createElement("aside");
    dockedAside.setAttribute("data-app-shell-left-panel-appearance", "default");
    dockedAside.getBoundingClientRect = () => rect(0, 46, sidebarWidth, 848);

    const rail = document.createElement("nav");
    rail.setAttribute("data-app-navigation-rail", "true");
    rail.getBoundingClientRect = () => rect(0, 46, 52, 848);
    const column = document.createElement("div");
    const dest = document.createElement("button");
    dest.setAttribute("data-sidebar-destination", "builtin:home");
    column.append(dest);
    rail.append(column);
    dockedAside.append(rail);

    // Inactive cached page precedes the active page in DOM order.
    const inactiveWrap = document.createElement("div");
    inactiveWrap.setAttribute("data-app-shell-active-page", "false");
    inactiveWrap.hidden = true;
    const inactiveMain = document.createElement("main");
    inactiveMain.setAttribute("data-app-shell-main-surface", "default");
    inactiveMain.getBoundingClientRect = () => rect(0, 0, 0, 0);
    inactiveWrap.append(inactiveMain);

    const activeWrap = document.createElement("div");
    activeWrap.setAttribute("data-app-shell-active-page", "true");
    const activeMain = document.createElement("main");
    activeMain.setAttribute("data-app-shell-main-surface", "default");
    let mainVisible = true;
    activeMain.getBoundingClientRect = () =>
      mainVisible ? rect(sidebarWidth, 0, 1512 - sidebarWidth, 894) : rect(0, 0, 0, 0);
    activeWrap.append(activeMain);

    document.body.append(titlebar, backing, floatingAside, dockedAside, inactiveWrap, activeWrap);

    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
      openRoleDraft: async () => {},
    });

    try {
      expect(lifecycle.open("groups", "room-1")).toBe(true);
      const host = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="groups"]`,
      );
      // Picks activeMain (ignoring inactiveMain), covers full height from top=0 beside expanded sidebar.
      expect(host?.style.left).toBe("442px");
      expect(host?.style.top).toBe("0px");
      expect(host?.style.width).toBe("1070px");
      expect(host?.style.height).toBe("894px");
      expect(host?.style.borderTopLeftRadius).toBe("0px");
      expect(host?.style.clipPath).toBe("");
      expect(host?.style.getPropertyValue("--codexhost-surface-leading-clearance")).toBe("0px");
      expect(host?.style.getPropertyValue("--codexhost-surface-titlebar-height")).toBe("0px");
      expect(observedElements.has(dockedAside)).toBe(true);
      expect(observedElements.has(floatingAside)).toBe(false);

      // Collapsing the sidebar to the 52px rail keeps full height while cutting out top-left traffic lights + toggle.
      sidebarWidth = 52;
      resizeCallbacks.at(-1)?.();
      expect(host?.style.left).toBe("52px");
      expect(host?.style.top).toBe("0px");
      expect(host?.style.width).toBe("1460px");
      expect(host?.style.height).toBe("894px");
      expect(host?.style.clipPath).toBe(
        "polygon(96px 0px, 100% 0px, 100% 100%, 0px 100%, 0px 46px, 96px 46px)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-leading-clearance")).toBe("104px");
      expect(host?.style.getPropertyValue("--codexhost-surface-titlebar-height")).toBe("46px");

      // Even if no visible <main> is mounted, fallback uses docked sidebar/backing rather than covering expanded sidebar,
      // and ignores floatingAside when collapsed.
      mainVisible = false;
      sidebarWidth = 442;
      resizeCallbacks.at(-1)?.();
      expect(host?.style.left).toBe("442px");
      expect(host?.style.top).toBe("0px");
      expect(host?.style.clipPath).toBe("");
      expect(observedElements.has(dockedAside)).toBe(true);

      sidebarWidth = 52;
      resizeCallbacks.at(-1)?.();
      expect(host?.style.left).toBe("52px");
      expect(host?.style.top).toBe("0px");
      expect(host?.style.clipPath).toBe(
        "polygon(96px 0px, 100% 0px, 100% 100%, 0px 100%, 0px 46px, 96px 46px)",
      );
    } finally {
      lifecycle.dispose();
    }
  });

  it("mounts the Roles button in Codex 26.1204 single-column sidebar footer and opens the Roles surface", () => {
    document.body.innerHTML = "";
    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.getBoundingClientRect = () => rect(0, 0, 1440, 44);

    const aside = document.createElement("aside");
    aside.setAttribute("data-app-shell-left-panel-appearance", "default");
    aside.getBoundingClientRect = () => rect(0, 0, 290, 900);

    const navRoot = document.createElement("div");
    navRoot.setAttribute("data-sidebar-navigation-root", "true");
    navRoot.getBoundingClientRect = () => rect(0, 0, 290, 900);

    const contentsWrap = document.createElement("div");
    contentsWrap.style.display = "contents";

    const nav = document.createElement("nav");
    nav.setAttribute("role", "navigation");
    nav.getBoundingClientRect = () => rect(0, 0, 290, 820);
    const sidebarScroll = document.createElement("div");
    sidebarScroll.setAttribute("data-app-action-sidebar-scroll", "");
    sidebarScroll.getBoundingClientRect = () => rect(0, 120, 290, 700);
    nav.append(sidebarScroll);

    const footer = document.createElement("div");
    footer.getBoundingClientRect = () => rect(0, 820, 290, 80);
    const toolbarRow = document.createElement("div");
    toolbarRow.getBoundingClientRect = () => rect(0, 820, 290, 44);
    const profileButton = document.createElement("button");
    profileButton.setAttribute("aria-haspopup", "menu");
    const iconGroup = document.createElement("div");
    iconGroup.getBoundingClientRect = () => rect(210, 824, 72, 36);
    const usageButton = document.createElement("button");
    usageButton.setAttribute("data-uniform", "true");
    const settingsAnchor = document.createElement("div");
    settingsAnchor.setAttribute("data-codexhost-settings-trigger", "navigation-rail");
    iconGroup.append(usageButton, settingsAnchor);
    toolbarRow.append(profileButton, iconGroup);
    footer.append(toolbarRow);

    contentsWrap.append(nav, footer);
    navRoot.append(contentsWrap);
    aside.append(navRoot);

    const main = document.createElement("main");
    main.setAttribute("data-app-shell-main-surface", "default");
    main.getBoundingClientRect = () => rect(290, 44, 1150, 856);
    document.body.append(titlebar, aside, main);

    const mountSpy = vi.fn(() => ({ unmount: vi.fn() }));
    window.__codexhostDesktopSurfacesV1 = {
      mount: mountSpy,
      mountGroupsSidebar: () => ({ unmount: vi.fn() }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
    });

    try {
      const rolesTrigger = iconGroup.querySelector<HTMLElement>(`[${ROLES_TRIGGER_ATTRIBUTE}]`);
      expect(rolesTrigger).not.toBeNull();
      expect(rolesTrigger?.nextElementSibling).toBe(settingsAnchor);
      expect(rolesTrigger?.getAttribute("data-codexhost-mount-surface")).toBe("sidebar-footer");
      expect(rolesTrigger?.style.flexShrink).toBe("0");

      rolesTrigger!.querySelector("button")!.click();
      expect(lifecycle.activeKind).toBe("roles");
      expect(mountSpy).toHaveBeenCalledTimes(1);
      const rolesHost = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`,
      );
      expect(rolesHost?.style.left).toBe("290px");
      expect(rolesHost?.style.top).toBe("0px");
      expect(rolesHost?.style.height).toBe("900px");
    } finally {
      lifecycle.dispose();
    }
  });

  it("mounts Roles as a native-matched row in single-column top sidebar nav list while Settings stays in footer", () => {
    document.body.innerHTML = "";
    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.getBoundingClientRect = () => rect(0, 0, 1440, 44);

    const aside = document.createElement("aside");
    aside.setAttribute("data-app-shell-left-panel-appearance", "default");
    aside.getBoundingClientRect = () => rect(0, 0, 290, 900);

    const navRoot = document.createElement("div");
    navRoot.setAttribute("data-sidebar-navigation-root", "true");
    navRoot.getBoundingClientRect = () => rect(0, 0, 290, 900);

    const contentsWrap = document.createElement("div");
    contentsWrap.style.display = "contents";

    const nav = document.createElement("nav");
    nav.setAttribute("role", "navigation");
    nav.getBoundingClientRect = () => rect(0, 0, 290, 820);

    const sidebarScroll = document.createElement("div");
    sidebarScroll.setAttribute("data-app-action-sidebar-scroll", "");
    sidebarScroll.getBoundingClientRect = () => rect(0, 120, 290, 700);

    const navList = document.createElement("div");
    const automationsBtn = document.createElement("button");
    automationsBtn.setAttribute("data-sidebar-destination", "builtin:automations");
    automationsBtn.textContent = "定时任务";
    const spaceBtn = document.createElement("button");
    spaceBtn.setAttribute("data-sidebar-destination", "builtin:space");
    spaceBtn.textContent = "资料空间";
    const skillsBtn = document.createElement("button");
    skillsBtn.setAttribute("data-sidebar-destination", "builtin:skills");
    skillsBtn.textContent = "插件";
    const pullRequestsBtn = document.createElement("button");
    pullRequestsBtn.setAttribute("data-sidebar-destination", "builtin:pull-requests");
    pullRequestsBtn.textContent = "代码审查";
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.textContent = "更多";
    const hiddenDestination = document.createElement("button");
    hiddenDestination.setAttribute("data-sidebar-destination", "builtin:hidden");
    hiddenDestination.hidden = true;
    navList.append(
      hiddenDestination,
      automationsBtn,
      spaceBtn,
      skillsBtn,
      pullRequestsBtn,
      moreBtn,
    );
    sidebarScroll.append(navList);
    nav.append(sidebarScroll);

    const footer = document.createElement("div");
    footer.getBoundingClientRect = () => rect(0, 820, 290, 80);
    const toolbarRow = document.createElement("div");
    toolbarRow.getBoundingClientRect = () => rect(0, 820, 290, 44);
    const profileButton = document.createElement("button");
    profileButton.setAttribute("aria-haspopup", "menu");
    const iconGroup = document.createElement("div");
    iconGroup.getBoundingClientRect = () => rect(210, 824, 72, 36);
    const usageButton = document.createElement("button");
    usageButton.setAttribute("data-uniform", "true");
    const settingsAnchor = document.createElement("div");
    settingsAnchor.setAttribute("data-codexhost-settings-trigger", "navigation-rail");
    iconGroup.append(usageButton, settingsAnchor);
    toolbarRow.append(profileButton, iconGroup);
    footer.append(toolbarRow);

    contentsWrap.append(nav, footer);
    navRoot.append(contentsWrap);
    aside.append(navRoot);

    const main = document.createElement("main");
    main.setAttribute("data-app-shell-main-surface", "default");
    main.getBoundingClientRect = () => rect(290, 44, 1150, 856);
    document.body.append(titlebar, aside, main);

    // Settings still resolves to the bottom footer while Roles resolves to the top nav list.
    expect(findSidebarActionInsertionPoint(document)).toEqual({
      parent: iconGroup,
      before: null,
      mode: "sidebar-footer",
    });
    expect(findSidebarNavListInsertionPoint(document)).toEqual({
      parent: navList,
      before: moreBtn,
      mode: "sidebar-nav-list",
    });

    const mountSpy = vi.fn(() => ({ unmount: vi.fn() }));
    window.__codexhostDesktopSurfacesV1 = {
      mount: mountSpy,
      mountGroupsSidebar: () => ({ unmount: vi.fn() }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
    });

    try {
      expect(iconGroup.querySelector(`[${ROLES_TRIGGER_ATTRIBUTE}]`)).toBeNull();
      const rolesTrigger = navList.querySelector<HTMLElement>(`[${ROLES_TRIGGER_ATTRIBUTE}]`);
      expect(rolesTrigger).not.toBeNull();
      expect(rolesTrigger?.previousElementSibling).toBe(pullRequestsBtn);
      expect(rolesTrigger?.nextElementSibling).toBe(moreBtn);
      expect(rolesTrigger?.getAttribute("data-codexhost-mount-surface")).toBe("sidebar-nav-list");
      expect(rolesTrigger?.style.width).toBe("100%");

      const roleButton = rolesTrigger!.querySelector("button")!;
      const svg = roleButton.querySelector("svg")!;
      const labelSpan = roleButton.querySelector("span")!;
      expect(roleButton.style.display).toBe("flex");
      expect(roleButton.style.width).toBe("100%");
      expect(roleButton.style.height).toBe("30px");
      expect(roleButton.style.padding).toBe("5px 8px");
      expect(roleButton.style.gap).toBe("8px");
      expect(roleButton.style.borderRadius).toBe("10px");
      expect(roleButton.style.justifyContent).toBe("flex-start");
      expect(roleButton.style.fontSize).toBe("13px");
      expect(svg.getAttribute("width")).toBe("16");
      expect(svg.getAttribute("height")).toBe("16");
      expect(labelSpan.textContent).toBe("角色");
      expect(roleButton.getAttribute("aria-label")).toBe("角色");

      // No redundant floating tooltip when the row label is already visible.
      expect(rolesTrigger?.querySelector('[role="tooltip"]')).toBeNull();
      const nativeMatches = roleButton.matches.bind(roleButton);
      vi.spyOn(roleButton, "matches").mockImplementation((selector) =>
        selector === ":focus-visible" ? true : nativeMatches(selector),
      );
      roleButton.focus();
      expect(roleButton.hasAttribute("aria-describedby")).toBe(false);
      roleButton.blur();

      // Locale switching updates both aria-label and visible row label.
      lifecycle.setLocale("en");
      expect(roleButton.getAttribute("aria-label")).toBe("Roles");
      expect(labelSpan.textContent).toBe("Roles");
      lifecycle.setLocale("zh-CN");
      expect(roleButton.getAttribute("aria-label")).toBe("角色");
      expect(labelSpan.textContent).toBe("角色");

      // Repeated refresh() calls keep exact placement without DOM churn.
      const insertBeforeSpy = vi.spyOn(navList, "insertBefore");
      expect(lifecycle.refresh()).toBe(true);
      expect(lifecycle.refresh()).toBe(true);
      expect(insertBeforeSpy).not.toHaveBeenCalled();

      // Hover, toggle, and native nav row dismissal all work cleanly.
      roleButton.dispatchEvent(new Event("pointerenter"));
      expect(roleButton.style.background).not.toBe("transparent");
      roleButton.dispatchEvent(new Event("pointerleave"));
      expect(roleButton.style.background).toBe("transparent");

      roleButton.click();
      expect(lifecycle.activeKind).toBe("roles");
      expect(roleButton.getAttribute("aria-pressed")).toBe("true");
      expect(roleButton.style.background).not.toBe("transparent");

      pullRequestsBtn.click();
      expect(lifecycle.activeKind).toBeNull();
      expect(roleButton.getAttribute("aria-pressed")).toBe("false");

      roleButton.click();
      expect(lifecycle.activeKind).toBe("roles");
      roleButton.click();
      expect(lifecycle.activeKind).toBeNull();

      // Transitioning to legacy two-column rail restores 36x36 icon button + tooltip.
      const rail = document.createElement("nav");
      rail.setAttribute("data-app-navigation-rail", "true");
      rail.getBoundingClientRect = () => rect(0, 44, 52, 856);
      const railColumn = document.createElement("div");
      const railDest = document.createElement("button");
      railDest.setAttribute("data-sidebar-destination", "builtin:home");
      railColumn.append(railDest);
      rail.append(railColumn);
      aside.prepend(rail);

      expect(lifecycle.refresh()).toBe(true);
      expect(rolesTrigger?.parentElement).toBe(railColumn);
      expect(rolesTrigger?.getAttribute("data-codexhost-mount-surface")).toBe("rail");
      expect(roleButton.style.width).toBe("36px");
      expect(roleButton.style.height).toBe("36px");
      expect(svg.getAttribute("width")).toBe("19");
      expect(svg.getAttribute("height")).toBe("19");
      expect(roleButton.querySelector("span")).toBeNull();
      expect(rolesTrigger?.querySelector('[role="tooltip"]')?.textContent).toBe("角色");

      // Hiding the rail moves Roles cleanly back into the single-column top nav list.
      rail.getBoundingClientRect = () => rect(0, 0, 0, 0);
      expect(lifecycle.refresh()).toBe(true);
      expect(rolesTrigger?.parentElement).toBe(navList);
      expect(rolesTrigger?.previousElementSibling).toBe(pullRequestsBtn);
      expect(rolesTrigger?.nextElementSibling).toBe(moreBtn);
      expect(rolesTrigger?.getAttribute("data-codexhost-mount-surface")).toBe("sidebar-nav-list");
      expect(roleButton.querySelector("span")?.textContent).toBe("角色");
      expect(rolesTrigger?.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      lifecycle.dispose();
    }
  });

  it("mounts Roles as a direct child row of [data-sidebar-nav-list] when native items are wrapped in horizontal .sidebar-item rows, deduplicates stale triggers, and recovers after DOM moves", () => {
    document.body.innerHTML = "";
    const aside = document.createElement("aside");
    aside.setAttribute("data-app-shell-left-panel-appearance", "default");
    aside.getBoundingClientRect = () => rect(0, 0, 290, 900);

    const navRoot = document.createElement("div");
    navRoot.setAttribute("data-sidebar-navigation-root", "true");
    navRoot.getBoundingClientRect = () => rect(0, 0, 290, 900);

    const nav = document.createElement("nav");
    nav.setAttribute("role", "navigation");
    nav.getBoundingClientRect = () => rect(0, 0, 290, 820);

    const sidebarScroll = document.createElement("div");
    sidebarScroll.setAttribute("data-app-action-sidebar-scroll", "");
    sidebarScroll.getBoundingClientRect = () => rect(0, 120, 290, 700);

    const navList = document.createElement("div");
    navList.setAttribute("data-sidebar-nav-list", "");
    navList.className = "flex flex-col";

    const createWrappedItem = (destination: string, label: string) => {
      const row = document.createElement("div");
      row.className = "sidebar-item overflow-hidden flex w-full";
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("data-sidebar-destination", destination);
      button.textContent = label;
      const quickAction = document.createElement("div");
      quickAction.className = "quick-action";
      const quickBtn = document.createElement("button");
      quickBtn.type = "button";
      quickBtn.textContent = "+";
      quickAction.append(quickBtn);
      row.append(button, quickAction);
      return { row, button, quickAction };
    };

    const spaceItem = createWrappedItem("builtin:space", "资料空间");
    const projectsItem = createWrappedItem("builtin:projects", "项目");
    const skillsBtn = document.createElement("button");
    skillsBtn.type = "button";
    skillsBtn.setAttribute("data-sidebar-destination", "builtin:skills");
    skillsBtn.textContent = "技能";
    const orbitItem = createWrappedItem("builtin:orbit", "Orbit");
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.textContent = "更多";

    // Pre-existing stale trigger left inside a wrapped row from a prior mount must be deduplicated.
    const staleTrigger = document.createElement("div");
    staleTrigger.setAttribute(ROLES_TRIGGER_ATTRIBUTE, "stale");
    spaceItem.row.append(staleTrigger);

    navList.append(spaceItem.row, projectsItem.row, skillsBtn, orbitItem.row, moreBtn);
    sidebarScroll.append(navList);
    nav.append(sidebarScroll);
    navRoot.append(nav);
    aside.append(navRoot);
    document.body.append(aside);

    expect(findSidebarNavListInsertionPoint(document)).toEqual({
      parent: navList,
      before: moreBtn,
      mode: "sidebar-nav-list",
    });

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => {},
      openRoleDraft: async () => {},
    });

    try {
      const triggers = document.querySelectorAll<HTMLElement>(`[${ROLES_TRIGGER_ATTRIBUTE}]`);
      expect(triggers).toHaveLength(1);
      const rolesTrigger = triggers[0]!;
      expect(rolesTrigger.parentElement).toBe(navList);
      expect(rolesTrigger.previousElementSibling).toBe(orbitItem.row);
      expect(rolesTrigger.nextElementSibling).toBe(moreBtn);
      expect(rolesTrigger.closest(".sidebar-item")).toBeNull();

      // Native wrapped rows remain intact with only their button and quickAction.
      expect([...spaceItem.row.children]).toEqual([spaceItem.button, spaceItem.quickAction]);
      expect([...projectsItem.row.children]).toEqual([
        projectsItem.button,
        projectsItem.quickAction,
      ]);
      expect([...orbitItem.row.children]).toEqual([orbitItem.button, orbitItem.quickAction]);

      // Recover cleanly if a re-render moves the trigger into a .sidebar-item row or adds a new destination row.
      spaceItem.row.append(rolesTrigger);
      const newWrappedItem = createWrappedItem("builtin:automations", "定时任务");
      navList.insertBefore(newWrappedItem.row, moreBtn);
      expect(lifecycle.refresh()).toBe(true);
      expect(document.querySelectorAll(`[${ROLES_TRIGGER_ATTRIBUTE}]`)).toHaveLength(1);
      expect(rolesTrigger.parentElement).toBe(navList);
      expect(rolesTrigger.previousElementSibling).toBe(newWrappedItem.row);
      expect(rolesTrigger.nextElementSibling).toBe(moreBtn);
      expect([...spaceItem.row.children]).toEqual([spaceItem.button, spaceItem.quickAction]);

      // Recover cleanly if the trigger is detached and a stray duplicate appears during DOM churn.
      rolesTrigger.remove();
      const strayDuplicate = document.createElement("div");
      strayDuplicate.setAttribute(ROLES_TRIGGER_ATTRIBUTE, "stray");
      orbitItem.row.append(strayDuplicate);
      expect(lifecycle.refresh()).toBe(true);
      expect(document.querySelectorAll(`[${ROLES_TRIGGER_ATTRIBUTE}]`)).toHaveLength(1);
      expect(rolesTrigger.parentElement).toBe(navList);
      expect(rolesTrigger.previousElementSibling).toBe(newWrappedItem.row);
      expect(rolesTrigger.nextElementSibling).toBe(moreBtn);
      expect([...orbitItem.row.children]).toEqual([orbitItem.button, orbitItem.quickAction]);

      // Fallback when data-sidebar-nav-list attribute is absent: never enters a horizontal .sidebar-item row,
      // even when only a single wrapped destination is visible.
      navList.removeAttribute("data-sidebar-nav-list");
      expect(findSidebarNavListInsertionPoint(document)).toEqual({
        parent: navList,
        before: moreBtn,
        mode: "sidebar-nav-list",
      });

      projectsItem.row.remove();
      skillsBtn.remove();
      orbitItem.row.remove();
      newWrappedItem.row.remove();
      expect(findSidebarNavListInsertionPoint(document)).toEqual({
        parent: navList,
        before: moreBtn,
        mode: "sidebar-nav-list",
      });
      expect(lifecycle.refresh()).toBe(true);
      expect(rolesTrigger.parentElement).toBe(navList);
      expect(rolesTrigger.previousElementSibling).toBe(spaceItem.row);
      expect(rolesTrigger.nextElementSibling).toBe(moreBtn);
      expect([...spaceItem.row.children]).toEqual([spaceItem.button, spaceItem.quickAction]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("places Group Chats below the single-column navigation options and directly above the first Thread section", () => {
    document.body.innerHTML = "";
    const { sidebarScroll } = setupCodexDesktopDom();
    sidebarScroll.replaceChildren();
    const sections = document.createElement("div");
    const navContainer = document.createElement("div");
    const navDestination = document.createElement("button");
    navDestination.setAttribute("data-sidebar-destination", "builtin:skills");
    navContainer.append(navDestination);
    const projectsSection = document.createElement("div");
    projectsSection.setAttribute("data-app-action-sidebar-section", "projects");
    sections.append(navContainer, projectsSection);
    sidebarScroll.append(sections);

    const mountGroupsSidebar = vi.fn(() => ({ unmount: vi.fn() }));
    window.__codexhostDesktopSurfacesV1 = { mount: vi.fn(), mountGroupsSidebar };
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });
    const host = () => sidebarScroll.querySelector(`[${SIDEBAR_GROUPS_HOST_ATTRIBUTE}]`);
    try {
      // No `置顶` yet: the host waits right under the navigation options block.
      lifecycle.refresh();
      expect(host()?.parentElement).toBe(sections);
      expect(host()?.previousElementSibling).toBe(navContainer);
      // A steady layout is not moved again on later refreshes.
      const move = vi.spyOn(sections, "insertBefore");
      lifecycle.refresh();
      expect(move).not.toHaveBeenCalled();

      // `置顶` renders later between the navigation block and the projects section: the host
      // is already adjacent to it, so nothing moves and the React tree is not rebuilt.
      const pinnedSection = document.createElement("div");
      pinnedSection.setAttribute("data-app-action-sidebar-section", "pinned");
      sections.insertBefore(pinnedSection, projectsSection);
      move.mockClear();
      expect(lifecycle.refresh()).toBe(true);
      expect(move).not.toHaveBeenCalled();
      expect(mountGroupsSidebar).toHaveBeenCalledTimes(1);
      expect(host()?.parentElement).toBe(sections);
      expect(host()?.previousElementSibling).toBe(navContainer);
      expect(host()?.nextElementSibling).toBe(pinnedSection);
      expect(pinnedSection.nextElementSibling).toBe(projectsSection);
      lifecycle.refresh();
      expect(move).not.toHaveBeenCalled();
    } finally {
      lifecycle.dispose();
    }
  });

  it("forwards Host thread-tree changes to the sidebar adapter until it unsubscribes or disposes", () => {
    setupCodexDesktopDom();
    let capturedAdapter:
      | Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mountGroupsSidebar"]>[1]
      | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount: vi.fn() }),
      mountGroupsSidebar: (_shadow, adapter) => {
        capturedAdapter = adapter;
        return { unmount: vi.fn() };
      },
    };
    const unsubscribeTree = vi.fn();
    let emitTree: (() => void) | undefined;
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () =>
        ({
          sendDesktopSurfaceRequest: vi.fn(),
          subscribeThreadTreeChanged: (listener: () => void) => {
            emitTree = listener;
            return unsubscribeTree;
          },
        }) as unknown as ReturnType<
          Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]
        >,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });
    const listener = vi.fn();
    const unsubscribe = capturedAdapter!.subscribeThreadTreeChanged!(listener);
    emitTree!();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(unsubscribeTree).toHaveBeenCalledTimes(1);

    capturedAdapter!.subscribeThreadTreeChanged!(listener);
    lifecycle.dispose();
    expect(unsubscribeTree).toHaveBeenCalledTimes(2);
  });

  it("syncs external Harness plugin icons to the sidebar adapter without triggering Harness inspection", () => {
    setupCodexDesktopDom();
    let capturedAdapter:
      | Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mountGroupsSidebar"]>[1]
      | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount: vi.fn() }),
      mountGroupsSidebar: (_shadow, adapter) => {
        capturedAdapter = adapter;
        return { unmount: vi.fn() };
      },
    };
    const listHarnessPlugins = vi.fn();
    const inspectHarness = vi.fn();
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () =>
        ({ listHarnessPlugins, inspectHarness }) as unknown as ReturnType<
          Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]
        >,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });
    try {
      const iconListener = vi.fn();
      const unsubscribe = capturedAdapter!.subscribeHarnessIcons!(iconListener);
      expect(capturedAdapter!.getHarnessIcons!()).toEqual([]);

      const claudeStyle = {
        vector: { viewBox: "0 0 24 24", color: "#d97757", paths: [{ d: "M0 0h24v24H0z" }] },
      } as const;
      lifecycle.syncHarnessPlugins([
        {
          id: "codex-usage",
          name: "Usage",
          version: "0.0.0",
          kind: "usage",
          icon: "data:image/svg+xml;base64,USAGE",
        },
        {
          id: "claude-code",
          name: "Claude Code",
          version: "0.0.0",
          icon: "data:image/svg+xml;base64,CLAUDE",
          iconStyle: claudeStyle,
        },
        {
          id: "zcode",
          name: "ZCode",
          version: "0.0.0",
          icon: "data:image/svg+xml;base64,ZCODE",
        },
        {
          id: "no-icon",
          name: "No Icon",
          version: "0.0.0",
          icon: "/relative/not-data-url.svg",
        },
      ]);

      expect(iconListener).toHaveBeenCalledTimes(1);
      expect(capturedAdapter!.getHarnessIcons!()).toEqual([
        {
          id: "claude-code",
          iconDataUrl: "data:image/svg+xml;base64,CLAUDE",
          iconStyle: claudeStyle,
        },
        {
          id: "zcode",
          iconDataUrl: "data:image/svg+xml;base64,ZCODE",
        },
      ]);
      expect(listHarnessPlugins).not.toHaveBeenCalled();
      expect(inspectHarness).not.toHaveBeenCalled();

      unsubscribe();
      lifecycle.syncHarnessPlugins([]);
      expect(iconListener).toHaveBeenCalledTimes(1);
      expect(capturedAdapter!.getHarnessIcons!()).toEqual([]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("mounts the return-to-group pill inline before the CH header pill without fighting settings placement", async () => {
    setupCodexDesktopDom();
    let capturedAdapter:
      | Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mountGroupsSidebar"]>[1]
      | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount: vi.fn() }),
      mountGroupsSidebar: (_shadow, adapter) => {
        capturedAdapter = adapter;
        return { unmount: vi.fn() };
      },
    };
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });
    try {
      // Before the header toolbar renders, the banner falls back safely below the 46px titlebar.
      await capturedAdapter!.openNativeThread("thread-42", {
        roomId: "room-9",
        title: "测试多员工",
        threadId: "thread-42",
      });
      const banner = () =>
        document.querySelector<HTMLElement>(`[${RETURN_TO_GROUP_BANNER_ATTRIBUTE}="room-9"]`);
      expect(banner()?.parentElement).toBe(document.body);
      expect(banner()?.style.top).toBe("56px");

      // Once the native Thread header toolbar mounts with the CH settings pill, refresh moves
      // the return pill inline immediately to the left of CH.
      const titlebar = document.createElement("header");
      titlebar.setAttribute("data-app-shell-titlebar", "");
      titlebar.getBoundingClientRect = () => rect(334, 46, 1122, 44);
      const mainTitlebar = document.createElement("div");
      mainTitlebar.setAttribute("data-app-shell-main-titlebar", "");
      const toolbar = document.createElement("div");
      toolbar.setAttribute("data-app-shell-header-toolbar", "");
      const actions = document.createElement("div");
      actions.getBoundingClientRect = () => rect(1100, 54, 340, 28);
      const chTrigger = document.createElement("div");
      chTrigger.setAttribute("data-codexhost-settings-trigger", "navigation-rail");
      const nativeGroup = document.createElement("div");
      nativeGroup.setAttribute("data-control-group", "");
      const shareButton = document.createElement("button");
      shareButton.type = "button";
      nativeGroup.append(shareButton);
      actions.append(chTrigger, nativeGroup);
      toolbar.append(actions);
      mainTitlebar.append(toolbar);
      titlebar.append(mainTitlebar);
      document.body.prepend(titlebar);

      lifecycle.refresh();
      expect(banner()?.parentElement).toBe(actions);
      expect(banner()?.nextElementSibling).toBe(chTrigger);
      expect(chTrigger.nextElementSibling).toBe(nativeGroup);
      expect(banner()?.style.position).toBe("");

      // Settings titlebar lookup skips both the return pill and CH, keeping the order stable.
      expect(findTitlebarEndInsertionPoint(document)).toEqual({
        parent: actions,
        before: nativeGroup,
        mode: "titlebar-end",
      });
      const move = vi.spyOn(actions, "insertBefore");
      lifecycle.refresh();
      expect(move).not.toHaveBeenCalled();

      banner()?.querySelector("button")?.click();
      expect(lifecycle.activeKind).toBe("groups");
      expect(banner()).toBeNull();
    } finally {
      lifecycle.dispose();
    }
  });

  it("closes Desktop Roles and Group Chat on Escape while protecting inner overlays and editable focus, and limits popstate dismissal to Roles", () => {
    setupCodexDesktopDom();
    let activeShadow: ShadowRoot | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, shadow) => {
        activeShadow = shadow;
        const page = document.createElement("div");
        page.setAttribute("data-roles-page", "");
        shadow.append(page);
        return {
          unmount: () => {
            if (activeShadow === shadow) activeShadow = null;
            shadow.replaceChildren();
          },
        };
      },
      mountGroupsSidebar: () => ({ unmount: () => undefined }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });
    try {
      expect(lifecycle.open("roles")).toBe(true);
      expect(lifecycle.activeKind).toBe("roles");

      // Inner drawer/dialog/popover/menu inside shadowRoot blocks outer Roles dismissal.
      for (const setupOverlay of [
        () => {
          const drawer = document.createElement("div");
          drawer.setAttribute("role", "dialog");
          drawer.setAttribute("aria-modal", "true");
          drawer.setAttribute("data-role-editor", "");
          return drawer;
        },
        () => {
          const popover = document.createElement("div");
          popover.setAttribute("role", "dialog");
          popover.setAttribute("data-menu-popup", "");
          popover.setAttribute("data-role-prompt-popover", "create");
          return popover;
        },
        () => {
          const menu = document.createElement("div");
          menu.setAttribute("role", "menu");
          return menu;
        },
      ]) {
        const overlay = setupOverlay();
        activeShadow!.append(overlay);
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        expect(lifecycle.activeKind).toBe("roles");
        overlay.remove();
      }

      // Editable focus inside shadowRoot blocks outer Roles dismissal.
      const input = document.createElement("input");
      input.type = "text";
      activeShadow!.append(input);
      input.focus();
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
      );
      expect(lifecycle.activeKind).toBe("roles");
      input.blur();
      input.remove();

      // Pre-handled Escape (defaultPrevented) does not dismiss Roles.
      const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      prevented.preventDefault();
      document.dispatchEvent(prevented);
      expect(lifecycle.activeKind).toBe("roles");

      // Clean Escape dismisses Roles and removes the overlay host.
      const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      document.dispatchEvent(escapeEvent);
      expect(escapeEvent.defaultPrevented).toBe(true);
      expect(lifecycle.activeKind).toBeNull();
      expect(document.querySelector(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}]`)).toBeNull();

      // popstate dismisses Roles (e.g. native Back/Forward) without dismissing Groups.
      expect(lifecycle.open("roles")).toBe(true);
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(lifecycle.activeKind).toBeNull();

      // Group Chat ignores popstate, defers Escape to inner modals/menus/inputs, and closes on clean Escape.
      expect(lifecycle.open("groups", "room-1")).toBe(true);
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(lifecycle.activeKind).toBe("groups");

      const innerDialog = document.createElement("div");
      innerDialog.setAttribute("role", "dialog");
      innerDialog.setAttribute("aria-modal", "true");
      activeShadow!.append(innerDialog);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(lifecycle.activeKind).toBe("groups");
      innerDialog.remove();

      const composer = document.createElement("textarea");
      activeShadow!.append(composer);
      composer.focus();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
      );
      expect(lifecycle.activeKind).toBe("groups");
      composer.blur();
      composer.remove();

      const groupEscape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      document.dispatchEvent(groupEscape);
      expect(groupEscape.defaultPrevented).toBe(true);
      expect(lifecycle.activeKind).toBeNull();
    } finally {
      lifecycle.dispose();
    }
  });

  it("does not let a stale role launch close a newly reopened Roles host after Escape or popstate", async () => {
    setupCodexDesktopDom();
    let capturedAdapter:
      Parameters<NonNullable<Window["__codexhostDesktopSurfacesV1"]>["mount"]>[2] | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: (_kind, _shadow, adapter) => {
        capturedAdapter = adapter;
        return { unmount: () => undefined };
      },
      mountGroupsSidebar: () => ({ unmount: () => undefined }),
    };

    let pendingLaunch: PromiseWithResolvers<void> | null = null;
    const openRoleDraft = vi.fn(async () => {
      await pendingLaunch?.promise;
    });

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft,
    });
    const role = {
      slug: "reviewer",
      name: "Reviewer",
      harnessId: "antigravity",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      instructions: "Review this change.",
      description: "",
      updatedAt: "2026-12-10T00:00:00.000Z",
    } as const satisfies Parameters<typeof lifecycle.openRoleDraft>[0];

    try {
      // Escape closes the original host; reopening creates a new host that the stale launch must not close.
      expect(lifecycle.open("roles")).toBe(true);
      pendingLaunch = Promise.withResolvers<void>();
      const firstLaunch = capturedAdapter!.openRoleDraft(role);
      const originalHost = document.querySelector(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(lifecycle.activeKind).toBeNull();

      expect(lifecycle.open("roles")).toBe(true);
      const reopenedAfterEscape = document.querySelector(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`,
      );
      expect(reopenedAfterEscape).not.toBeNull();
      expect(reopenedAfterEscape).not.toBe(originalHost);

      pendingLaunch.resolve();
      await firstLaunch;
      expect(lifecycle.activeKind).toBe("roles");
      expect(document.querySelector(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`)).toBe(
        reopenedAfterEscape,
      );

      // Same ownership constraint when dismissed via popstate before reopening.
      pendingLaunch = Promise.withResolvers<void>();
      const secondLaunch = capturedAdapter!.openRoleDraft(role);
      window.dispatchEvent(new PopStateEvent("popstate"));
      expect(lifecycle.activeKind).toBeNull();

      expect(lifecycle.open("roles")).toBe(true);
      const reopenedAfterPopstate = document.querySelector(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`,
      );
      expect(reopenedAfterPopstate).not.toBe(reopenedAfterEscape);

      pendingLaunch.resolve();
      await secondLaunch;
      expect(lifecycle.activeKind).toBe("roles");
      expect(document.querySelector(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`)).toBe(
        reopenedAfterPopstate,
      );

      // Without dismissing/reopening, completing the launch still closes its owning host.
      pendingLaunch = Promise.withResolvers<void>();
      const ownedLaunch = capturedAdapter!.openRoleDraft(role);
      pendingLaunch.resolve();
      await ownedLaunch;
      expect(lifecycle.activeKind).toBeNull();
    } finally {
      lifecycle.dispose();
    }
  });

  it("locates the docked left panel without data-app-shell-left-panel-appearance while ignoring floating and unrelated asides", () => {
    const floatingAside = document.createElement("aside");
    floatingAside.setAttribute("data-app-shell-floating-left-panel", "true");
    floatingAside.getBoundingClientRect = () => rect(0, 0, 280, 900);
    const floatingSidebar = document.createElement("div");
    floatingSidebar.id = "app-shell-sidebar";
    floatingAside.append(floatingSidebar);

    const unrelatedAside = document.createElement("aside");
    unrelatedAside.getBoundingClientRect = () => rect(1100, 46, 300, 900);

    const inactiveWrap = document.createElement("div");
    inactiveWrap.setAttribute("data-app-shell-active-page", "false");
    const inactiveAside = document.createElement("aside");
    inactiveAside.getBoundingClientRect = () => rect(0, 46, 271, 903);
    const inactiveNav = document.createElement("div");
    inactiveNav.setAttribute("data-sidebar-navigation-root", "true");
    inactiveAside.append(inactiveNav);
    inactiveWrap.append(inactiveAside);

    const dockedAside = document.createElement("aside");
    dockedAside.className = "app-shell-left-panel";
    dockedAside.getBoundingClientRect = () => rect(0, 46, 271, 903);
    const sidebar = document.createElement("div");
    sidebar.id = "app-shell-sidebar";
    dockedAside.append(sidebar);

    document.body.append(floatingAside, unrelatedAside, inactiveWrap, dockedAside);

    expect(findDockedLeftPanel(document)).toBe(dockedAside);

    // Also resolves via [data-sidebar-navigation-root] when #app-shell-sidebar is absent.
    sidebar.removeAttribute("id");
    sidebar.setAttribute("data-sidebar-navigation-root", "true");
    expect(findDockedLeftPanel(document)).toBe(dockedAside);

    // Floating-only or unrelated asides never match as docked left panel.
    dockedAside.remove();
    expect(findDockedLeftPanel(document)).toBeNull();
  });

  it("tracks docked left panel bounds in lifecycle when data-app-shell-left-panel-appearance is omitted", () => {
    const observedElements = new Set<Element>();
    class FakeResizeObserver {
      observe(target: Element) {
        observedElements.add(target);
      }
      disconnect() {
        observedElements.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const dockedAside = document.createElement("aside");
    dockedAside.className = "app-shell-left-panel";
    dockedAside.getBoundingClientRect = () => rect(0, 46, 271, 903);
    const sidebar = document.createElement("div");
    sidebar.id = "app-shell-sidebar";
    dockedAside.append(sidebar);
    document.body.append(dockedAside);

    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });

    try {
      expect(lifecycle.open("roles")).toBe(true);
      const host = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`,
      );
      expect(observedElements.has(dockedAside)).toBe(true);
      expect(host?.style.left).toBe("271px");
      expect(host?.style.top).toBe("0px");
    } finally {
      lifecycle.dispose();
    }
  });

  it("raises right-pane z-index strictly above Codex native titlebar while keeping group-modal and overlays on top", () => {
    document.documentElement.setAttribute("data-platform", "darwin");
    const { aside } = setupCodexDesktopDom();
    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.style.zIndex = "50";
    titlebar.getBoundingClientRect = () => rect(0, 0, 1456, 46);
    document.body.prepend(titlebar);
    expect(aside.isConnected).toBe(true);

    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });

    try {
      expect(lifecycle.open("groups", "room-1")).toBe(true);
      const groupHost = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="groups"]`,
      );
      expect(Number(groupHost?.style.zIndex)).toBe(51);
      expect(Number(groupHost?.style.zIndex)).toBeLessThan(60);

      // Even if a future Desktop release elevates the titlebar further, the surface stays above it
      // while remaining strictly below modals, settings, and banners.
      titlebar.style.zIndex = "80";
      lifecycle.refresh();
      expect(Number(groupHost?.style.zIndex)).toBe(81);
      expect(Number(groupHost?.style.zIndex)).toBeLessThan(2147482800);

      // group-modal keeps its full modal layer without a titlebar clip cutout.
      expect(lifecycle.open("group-modal")).toBe(true);
      const modalHost = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="group-modal"]`,
      );
      expect(Number(modalHost?.style.zIndex)).toBe(2147482900);
      expect(modalHost?.style.clipPath).toBe("");
      expect(modalHost?.style.getPropertyValue("--codexhost-surface-titlebar-height")).toBe("0px");
    } finally {
      lifecycle.dispose();
    }
  });

  it("exposes macOS traffic lights and native expand-sidebar button when left sidebar is collapsed and does not dismiss on expand clicks", () => {
    document.documentElement.setAttribute("data-platform", "darwin");
    document.body.innerHTML = "";

    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.getBoundingClientRect = () => rect(0, 0, 1440, 44);
    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.setAttribute("aria-label", "Expand sidebar");
    expandBtn.getBoundingClientRect = () => rect(84, 8, 32, 28);
    const newThreadBtn = document.createElement("button");
    newThreadBtn.type = "button";
    newThreadBtn.setAttribute("aria-label", "New thread");
    newThreadBtn.getBoundingClientRect = () => rect(120, 8, 32, 28);
    titlebar.append(expandBtn, newThreadBtn);

    const main = document.createElement("main");
    main.setAttribute("data-app-shell-main-surface", "default");
    main.getBoundingClientRect = () => rect(0, 0, 1440, 900);
    document.body.append(titlebar, main);

    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });

    try {
      expect(lifecycle.open("groups", "room-1")).toBe(true);
      const host = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="groups"]`,
      );
      // Native leading buttons end at 152px (+8px gap = 160px cutout, +8px inner clearance = 168px).
      expect(host?.style.left).toBe("0px");
      expect(host?.style.top).toBe("0px");
      expect(host?.style.height).toBe("900px");
      expect(host?.style.clipPath).toBe(
        "polygon(160px 0px, 100% 0px, 100% 100%, 0px 100%, 0px 44px, 160px 44px)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-leading-clearance")).toBe("168px");
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("0px");
      expect(host?.style.getPropertyValue("--codexhost-surface-titlebar-height")).toBe("44px");

      // Clicking the exposed native expand-sidebar button in the titlebar must not dismiss the surface.
      expandBtn.click();
      expect(lifecycle.activeKind).toBe("groups");

      // Once the sidebar expands to 290px, the cutout clears and full right-pane coverage resumes.
      const aside = document.createElement("aside");
      aside.setAttribute("data-app-shell-left-panel-appearance", "default");
      aside.getBoundingClientRect = () => rect(0, 0, 290, 900);
      document.body.insertBefore(aside, main);
      main.getBoundingClientRect = () => rect(290, 0, 1150, 900);
      lifecycle.refresh();
      expect(host?.style.left).toBe("290px");
      expect(host?.style.clipPath).toBe("");
      expect(host?.style.getPropertyValue("--codexhost-surface-leading-clearance")).toBe("0px");
      expect(host?.style.getPropertyValue("--codexhost-surface-titlebar-height")).toBe("0px");
    } finally {
      lifecycle.dispose();
    }
  });

  it("reserves top-right window control buttons on Windows via WindowControlsOverlay, DOM buttons, and platform fallback, including collapsed dual cutouts", () => {
    document.documentElement.setAttribute("data-platform", "win32");
    document.body.innerHTML = "";

    const titlebar = document.createElement("header");
    titlebar.setAttribute("data-app-shell-titlebar", "true");
    titlebar.getBoundingClientRect = () => rect(0, 0, 1440, 40);

    const aside = document.createElement("aside");
    aside.setAttribute("data-app-shell-left-panel-appearance", "default");
    let sidebarExpanded = true;
    aside.getBoundingClientRect = () => (sidebarExpanded ? rect(0, 0, 280, 900) : rect(0, 0, 0, 0));

    const main = document.createElement("main");
    main.setAttribute("data-app-shell-main-surface", "default");
    let mainWidth = 1160;
    main.getBoundingClientRect = () =>
      sidebarExpanded ? rect(280, 0, mainWidth, 900) : rect(0, 0, 1440, 900);

    document.body.append(titlebar, aside, main);

    let wcoVisible = true;
    let wcoRect = rect(0, 0, 1300, 40);
    const wcoListeners = new Set<EventListener>();
    const wcoMock = {
      get visible() {
        return wcoVisible;
      },
      getTitlebarAreaRect: () => wcoRect,
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        if (type === "geometrychange") wcoListeners.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        if (type === "geometrychange") wcoListeners.delete(listener);
      }),
    };
    const originalWcoDesc = Object.getOwnPropertyDescriptor(
      window.navigator,
      "windowControlsOverlay",
    );
    Object.defineProperty(window.navigator, "windowControlsOverlay", {
      configurable: true,
      value: wcoMock,
    });

    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });

    try {
      // 1. WCO visible (right inset = 1440 - 1300 = 140px).
      expect(lifecycle.open("groups", "room-1")).toBe(true);
      const host = document.querySelector<HTMLElement>(
        `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="groups"]`,
      );
      expect(host?.style.top).toBe("0px");
      expect(host?.style.clipPath).toBe(
        "polygon(0px 0px, calc(100% - 140px) 0px, calc(100% - 140px) 40px, 100% 40px, 100% 100%, 0px 100%)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("148px");
      expect(host?.style.getPropertyValue("--codexhost-surface-leading-clearance")).toBe("0px");

      // WCO geometrychange updates trailing cutout dynamically (e.g. DPI / maximize change -> 152px).
      wcoRect = rect(0, 0, 1288, 42);
      for (const listener of wcoListeners) listener(new Event("geometrychange"));
      expect(host?.style.clipPath).toBe(
        "polygon(0px 0px, calc(100% - 152px) 0px, calc(100% - 152px) 42px, 100% 42px, 100% 100%, 0px 100%)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("160px");

      // 2. WCO unavailable -> detects explicit DOM window-control buttons in titlebar.
      wcoVisible = false;
      const minBtn = document.createElement("button");
      minBtn.setAttribute("aria-label", "Minimize");
      minBtn.getBoundingClientRect = () => rect(1308, 0, 44, 40);
      const closeBtn = document.createElement("button");
      closeBtn.setAttribute("aria-label", "Close window");
      closeBtn.getBoundingClientRect = () => rect(1396, 0, 44, 40);
      titlebar.append(minBtn, closeBtn);
      lifecycle.refresh();
      expect(host?.style.clipPath).toBe(
        "polygon(0px 0px, calc(100% - 132px) 0px, calc(100% - 132px) 40px, 100% 40px, 100% 100%, 0px 100%)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("140px");

      // 3. Neither WCO nor DOM controls -> falls back to standard 138px Windows caption strip.
      minBtn.remove();
      closeBtn.remove();
      lifecycle.refresh();
      expect(host?.style.clipPath).toBe(
        "polygon(0px 0px, calc(100% - 138px) 0px, calc(100% - 138px) 40px, 100% 40px, 100% 100%, 0px 100%)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("146px");

      // 4. Collapsing sidebar on Windows creates dual top-left + top-right cutouts.
      sidebarExpanded = false;
      const expandBtn = document.createElement("button");
      expandBtn.setAttribute("aria-label", "Expand sidebar");
      expandBtn.getBoundingClientRect = () => rect(12, 6, 32, 28);
      titlebar.append(expandBtn);
      lifecycle.refresh();
      expect(host?.style.clipPath).toBe(
        "polygon(52px 0px, calc(100% - 138px) 0px, calc(100% - 138px) 40px, 100% 40px, 100% 100%, 0px 100%, 0px 40px, 52px 40px)",
      );
      expect(host?.style.getPropertyValue("--codexhost-surface-leading-clearance")).toBe("60px");
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("146px");

      // 5. Linux without WCO/DOM controls leaves no top-right cutout when expanded.
      sidebarExpanded = true;
      mainWidth = 1160;
      expandBtn.remove();
      document.documentElement.setAttribute("data-platform", "linux");
      lifecycle.refresh();
      expect(host?.style.clipPath).toBe("");
      expect(host?.style.getPropertyValue("--codexhost-surface-trailing-clearance")).toBe("0px");
    } finally {
      lifecycle.dispose();
      expect(wcoMock.removeEventListener).toHaveBeenCalledWith(
        "geometrychange",
        expect.any(Function),
      );
      if (originalWcoDesc) {
        Object.defineProperty(window.navigator, "windowControlsOverlay", originalWcoDesc);
      } else {
        delete (window.navigator as Navigator & { windowControlsOverlay?: unknown })
          .windowControlsOverlay;
      }
    }
  });

  it("inherits Codex Desktop custom surface and sidebar backgrounds without pinning stale snapshots", async () => {
    const { aside, main } = setupCodexDesktopDom();
    document.documentElement.setAttribute("data-theme", "light");
    document.documentElement.style.setProperty("--app-color-background-surface", "#cce8cf");
    document.documentElement.style.setProperty("--app-color-background-surface-under", "#bedcc2");

    window.__codexhostDesktopSurfacesV1 = {
      mount: () => ({ unmount() {} }),
      mountGroupsSidebar: () => ({ unmount() {} }),
    };

    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () => null,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => [],
      openThread: async () => undefined,
      openRoleDraft: async () => undefined,
    });

    try {
      lifecycle.open("groups");
      const host = document.querySelector<HTMLElement>(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}]`);
      const sidebar = document.querySelector<HTMLElement>(`[${SIDEBAR_GROUPS_HOST_ATTRIBUTE}]`);
      expect(host).not.toBeNull();
      expect(sidebar).not.toBeNull();

      // When Codex Desktop exposes `:root` surface tokens, the host uses live CSS inheritance
      // (`var(--app-color-background-surface, ...)`) instead of pinning a static fallback color.
      expect(host?.style.background).toBe(DESKTOP_SURFACE_HOST_BACKGROUND);
      expect(host?.style.getPropertyValue(DESKTOP_SURFACE_BG_VAR)).toBe("");
      expect(sidebar?.style.getPropertyValue(DESKTOP_SIDEBAR_BG_VAR)).toBe("");

      // Removing `:root` custom properties falls back to computed opaque host element backgrounds.
      document.documentElement.style.removeProperty("--app-color-background-surface");
      document.documentElement.style.removeProperty("--app-color-background-surface-under");
      main.style.backgroundColor = "rgb(204, 232, 207)";
      aside.style.backgroundColor = "rgb(190, 220, 194)";
      // Staying in light mode while updating `:root` style still re-syncs the surface fallback.
      document.documentElement.style.setProperty("--codex-theme-revision", "2");
      await Promise.resolve();
      expect(host?.style.getPropertyValue(DESKTOP_SURFACE_BG_VAR)).toBe("rgb(204, 232, 207)");
      expect(sidebar?.style.getPropertyValue(DESKTOP_SIDEBAR_BG_VAR)).toBe("rgb(190, 220, 194)");

      // Transparent values never overwrite the fallback with invisible colors.
      expect(isOpaqueCssColor("transparent")).toBe(false);
      expect(isOpaqueCssColor("rgba(0, 0, 0, 0)")).toBe(false);
      expect(isOpaqueCssColor("rgb(255 255 255 / 0%)")).toBe(false);
      expect(isOpaqueCssColor("#00000000")).toBe(false);
      expect(isOpaqueCssColor("rgb(204, 232, 207)")).toBe(true);

      // Modal overlays remain transparent.
      lifecycle.open("group-modal");
      const modalHost = document.querySelector<HTMLElement>(`[${DESKTOP_SURFACE_HOST_ATTRIBUTE}]`);
      expect(modalHost?.style.background).toBe("transparent");
      expect(modalHost?.style.getPropertyValue(DESKTOP_SURFACE_BG_VAR)).toBe("");
    } finally {
      lifecycle.dispose();
    }
  });
});
