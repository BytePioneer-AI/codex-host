// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_SURFACE_HOST_ATTRIBUTE,
  installDesktopSurfacesLifecycle,
  RETURN_TO_GROUP_BANNER_ATTRIBUTE,
  ROLES_TRIGGER_ATTRIBUTE,
  SIDEBAR_GROUPS_HOST_ATTRIBUTE,
} from "../src/desktop-surfaces-lifecycle.js";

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
    document.body.innerHTML = "";
    vi.restoreAllMocks();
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
    const startRoleThread = vi.fn(async () => ({ threadId: "thread-role-99" }));
    const sendDesktopSurfaceRequest = vi.fn(async () => ({ rooms: [] }));
    const lifecycle = installDesktopSurfacesLifecycle(window, {
      getClient: () =>
        ({
          sendDesktopSurfaceRequest,
          startRoleThread,
          subscribeGroupsChanged: () => () => {},
          listHarnessPlugins: async () => ({ plugins: [] }),
        }) as unknown as ReturnType<
          Parameters<typeof installDesktopSurfacesLifecycle>[1]["getClient"]
        >,
      getLocale: () => "zh-CN",
      getWorkspaceRoots: () => ["/repo/a"],
      openThread,
      onBeforeOpen,
    });

    // Roles rail trigger sits right before Settings, and Group Chats is prepended inside sidebar scroll.
    const rolesTrigger = column.querySelector(`[${ROLES_TRIGGER_ATTRIBUTE}]`);
    expect(rolesTrigger).not.toBeNull();
    expect(rolesTrigger?.nextElementSibling).toBe(settingsAnchor);
    const sidebarGroups = sidebarScroll.firstElementChild;
    expect(sidebarGroups?.getAttribute(SIDEBAR_GROUPS_HOST_ATTRIBUTE)).toBe("groups");
    expect(mountGroupsSidebarSpy).toHaveBeenCalledTimes(1);

    // Clicking Roles opens strictly over Main pane (left=334, top=46, width=1122, height=903).
    rolesTrigger?.querySelector("button")?.click();
    expect(onBeforeOpen).toHaveBeenCalledTimes(1);
    expect(lifecycle.activeKind).toBe("roles");
    const rolesHost = document.querySelector<HTMLElement>(
      `[${DESKTOP_SURFACE_HOST_ATTRIBUTE}="roles"]`,
    );
    expect(rolesHost?.style.left).toBe("334px");
    expect(rolesHost?.style.top).toBe("46px");
    expect(rolesHost?.style.width).toBe("1122px");
    expect(rolesHost?.style.height).toBe("903px");

    // Clicking a native Thread row in the visible sidebar dismisses the Main-pane overlay immediately.
    nativeThread.click();
    expect(lifecycle.activeKind).toBeNull();
    expect(unmountSpy).toHaveBeenCalledTimes(1);

    // Opening a group room from the sidebar opens GroupChat strictly in Main pane.
    capturedAdapter!.onOpenGroup?.("room-7");
    expect(lifecycle.activeKind).toBe("groups");
    expect(sidebarSetActiveSpy).toHaveBeenLastCalledWith(true);

    // Starting a Role thread calls client.startRoleThread, closes the surface, and opens the new Thread.
    await lifecycle.startRoleThread("reviewer");
    expect(startRoleThread).toHaveBeenCalledWith({ roleSlug: "reviewer", cwd: "/repo/a" });
    expect(openThread).toHaveBeenCalledWith("thread-role-99", expect.any(AbortSignal));
    expect(lifecycle.activeKind).toBeNull();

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
});
