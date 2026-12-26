import { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId, RightbarFocusPolicy } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { describe, expect, it, vi } from "vitest";
import { createSidebarRightProxyPlugin } from "../src/sidebar-right-proxy.ts";

describe("sidebar-right-proxy", () => {
  it("bridges activeTabHost and forwards setRightbarFocus before and after hydration", async () => {
    const layoutFocusCalls: (RightbarFocusPolicy | null)[] = [];
    const realFocusCalls: (RightbarFocusPolicy | null)[] = [];

    const mountedStore = createSnapshotStore<SessionId | undefined>("s1" as SessionId);
    const readyStore = createSnapshotStore<SessionId | undefined>("s1" as SessionId);
    const expandedStore = createSnapshotStore(false);
    const activeTabStore = createSnapshotStore<unknown>(undefined);
    const activeTabHostStore = createSnapshotStore<"dock" | "float" | undefined>("dock");
    const openTabsStore = createSnapshotStore<readonly unknown[]>([]);

    const ctx = new Context();
    const panelInfo = createSnapshotStore<{ activePanelId: MainPanelId | null }>({
      activePanelId: null,
    });
    const currentSession = createSnapshotStore<{ key?: string }>({ key: "s1" });

    ctx.reflect.provide("slots", {});
    ctx.reflect.provide("layout", {
      panelInfo,
      setRightbarFocus: (policy: RightbarFocusPolicy | null) => {
        layoutFocusCalls.push(policy);
      },
    });
    ctx.reflect.provide("locale", {});
    ctx.reflect.provide("resources", {});
    ctx.reflect.provide("sessions", {});
    ctx.reflect.provide("uiSession", { adapter: { current: currentSession } });
    ctx.reflect.provide("shortcuts", {});

    const proxyPlugin = createSidebarRightProxyPlugin(async () => ({
      apply(realCtx: Context) {
        realCtx.reflect.provide("sidebarRightTabs", {
          register: () => () => {},
          entries: () => [],
          guide: () => [],
          get: () => undefined,
          candidates: () => [],
          claim: () => {
            throw new Error("unused");
          },
          subscribe: () => () => {},
        });
        realCtx.reflect.provide("sidebarRight", {
          mounted: mountedStore,
          ready: readyStore,
          expanded: expandedStore,
          activeTab: activeTabStore,
          activeTabHost: activeTabHostStore,
          openTabs: openTabsStore,
          setRightbarFocus: (policy: RightbarFocusPolicy | null) => {
            realFocusCalls.push(policy);
          },
        });
      },
    }));

    const fiber = ctx.plugin(proxyPlugin as never, undefined as never);
    await fiber.await();

    const sidebarRight = ctx.get("sidebarRight") as unknown as {
      activeTabHost: {
        getSnapshot(): "dock" | "float" | undefined;
        subscribe(listener: () => void): () => void;
      };
      setRightbarFocus(policy: RightbarFocusPolicy | null): void;
      __ensureLoaded(): Promise<void>;
    };

    expect(sidebarRight.activeTabHost.getSnapshot()).toBeUndefined();
    const hostChanges: ("dock" | "float" | undefined)[] = [];
    const unsubscribe = sidebarRight.activeTabHost.subscribe(() => {
      hostChanges.push(sidebarRight.activeTabHost.getSnapshot());
    });

    const preHydratePolicy: RightbarFocusPolicy = {
      collapseSidebar: true,
      preferredRatio: 0.62,
      minRightbarPx: 640,
    };
    sidebarRight.setRightbarFocus(preHydratePolicy);
    expect(layoutFocusCalls).toEqual([preHydratePolicy]);

    await sidebarRight.__ensureLoaded();

    expect(sidebarRight.activeTabHost.getSnapshot()).toBe("dock");
    expect(hostChanges).toEqual(["dock"]);

    activeTabHostStore.set("float");
    expect(sidebarRight.activeTabHost.getSnapshot()).toBe("float");
    expect(hostChanges).toEqual(["dock", "float"]);

    const postHydratePolicy: RightbarFocusPolicy = {
      collapseSidebar: true,
      preferredRatio: 0.7,
      minRightbarPx: 720,
    };
    sidebarRight.setRightbarFocus(postHydratePolicy);
    expect(realFocusCalls).toEqual([postHydratePolicy]);

    unsubscribe();
    await fiber.dispose();
  });

  it("clears pre-hydration proxy focus policy on dispose if real controller never loaded", async () => {
    const setRightbarFocus = vi.fn();
    const ctx = new Context();
    ctx.reflect.provide("slots", {});
    ctx.reflect.provide("layout", {
      panelInfo: createSnapshotStore<{ activePanelId: MainPanelId | null }>({
        activePanelId: null,
      }),
      setRightbarFocus,
    });
    ctx.reflect.provide("locale", {});
    ctx.reflect.provide("resources", {});
    ctx.reflect.provide("sessions", {});
    ctx.reflect.provide("uiSession", {
      adapter: { current: createSnapshotStore<{ key?: string }>({ key: "s1" }) },
    });
    ctx.reflect.provide("shortcuts", {});

    const proxyPlugin = createSidebarRightProxyPlugin(() => new Promise(() => {}));
    const fiber = ctx.plugin(proxyPlugin as never, undefined as never);
    await fiber.await();

    const sidebarRight = ctx.get("sidebarRight") as unknown as {
      setRightbarFocus(policy: RightbarFocusPolicy | null): void;
    };
    sidebarRight.setRightbarFocus({
      collapseSidebar: true,
      preferredRatio: 0.62,
      minRightbarPx: 640,
    });
    await fiber.dispose();

    expect(setRightbarFocus).toHaveBeenLastCalledWith(null);
  });
});
