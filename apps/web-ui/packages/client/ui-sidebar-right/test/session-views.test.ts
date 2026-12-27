import { describe, expect, it, vi } from "vitest";
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSidebarRightController } from "../src/client/service.ts";
import { shouldApplyRightbarPresentation } from "../src/client/shell/SidebarRight.tsx";
import { SidebarSessionViews } from "../src/client/session-views.ts";
import { createSidebarRightStore } from "../src/client/stores.ts";
import type { SidebarRightTabRegistry } from "../src/client/tab-registry.ts";

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;

describe("SidebarSessionViews stale-reference safety", () => {
  it("marks rapidly retired unmounted views as not alive and treats late mount as a no-op", () => {
    const released: SessionId[] = [];
    const sessions = {
      retain: vi.fn((sessionId: SessionId) => ({
        sessionId,
        ready: Promise.resolve(),
        release: vi.fn(() => {
          released.push(sessionId);
        }),
      })),
    } as unknown as ISessions;

    const views = new SidebarSessionViews(sessions);
    views.select(S1);
    const ref1 = views.source.getSnapshot()[0]!.reference as SessionReference;
    expect(views.isAlive(ref1)).toBe(true);

    // Rapid switch before React commits ref1's mount: ref1 retires and releases immediately.
    views.select(S2);
    expect(views.isAlive(ref1)).toBe(false);
    expect(released).toEqual([S1]);

    // Late layout-effect mount on stale ref1 does not throw.
    const cleanup = views.mount(ref1);
    expect(() => cleanup()).not.toThrow();

    const ref2 = views.source.getSnapshot()[0]!.reference as SessionReference;
    expect(views.isAlive(ref2)).toBe(true);
    views.dispose();
    expect(views.isAlive(ref2)).toBe(false);
    expect(released).toEqual([S1, S2]);
  });

  it("does not poison selected state when retain throws for an unknown session", () => {
    let known = false;
    const sessions = {
      retain: vi.fn((sessionId: SessionId) => {
        if (sessionId === S2 && !known) {
          throw new Error(`sessions.retain: unknown session ${sessionId}`);
        }
        return {
          sessionId,
          ready: Promise.resolve(),
          release: vi.fn(),
        };
      }),
    } as unknown as ISessions;

    const views = new SidebarSessionViews(sessions);
    views.select(S1);
    expect(views.source.getSnapshot().map((v) => v.sessionId)).toEqual([S1]);

    // First attempt fails before S2's summary is loaded: S1 stays intact and S2 is not poisoned.
    expect(() => views.select(S2)).toThrow(`sessions.retain: unknown session ${S2}`);
    expect(views.source.getSnapshot()).toMatchObject([{ sessionId: S1, selected: true }]);

    // Once S2's summary arrives, selecting S2 again succeeds and publishes the view.
    known = true;
    views.select(S2);
    expect(views.source.getSnapshot()).toMatchObject([{ sessionId: S2, selected: true }]);
    views.dispose();
  });

  it("bounds inactive retained views by LRU count and TTL while preserving revisited views", () => {
    vi.useFakeTimers();
    try {
      const released: SessionId[] = [];
      const sessions = {
        retain: vi.fn((sessionId: SessionId) => ({
          sessionId,
          ready: Promise.resolve(),
          release: vi.fn(() => {
            released.push(sessionId);
          }),
        })),
      } as unknown as ISessions;

      const S3 = "session-3" as SessionId;
      const S4 = "session-4" as SessionId;
      const views = new SidebarSessionViews(sessions, {
        maxInactiveRetained: 2,
        inactiveTtlMs: 60_000,
      });
      const holdTab = (sessionId: SessionId) => {
        const snap = views.source.getSnapshot().find((item) => item.sessionId === sessionId)!;
        const controller = new AbortController();
        snap.retainTab("browser-tab" as never, controller.signal);
        return controller;
      };

      views.select(S1);
      holdTab(S1);
      views.select(S2);
      holdTab(S2);
      views.select(S3);
      holdTab(S3);
      // S1 and S2 are inactive retained (2 <= 2), S3 is selected.
      expect(views.source.getSnapshot().map((v) => v.sessionId)).toEqual([S1, S2, S3]);

      // Revisit S1 so S2 becomes oldest inactive; then switch to S4 -> S2 is evicted by LRU.
      views.select(S1);
      views.select(S4);
      expect(released).toEqual([S2]);
      expect(views.source.getSnapshot().map((v) => v.sessionId)).toEqual([S1, S3, S4]);

      // After 60s TTL, inactive retained views S1 and S3 expire while active S4 stays alive.
      vi.advanceTimersByTime(60_000);
      expect(released).toEqual([S2, S3, S1]);
      expect(views.source.getSnapshot().map((v) => v.sessionId)).toEqual([S4]);

      views.dispose();
      expect(released).toEqual([S2, S3, S1, S4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores expected ready rejections after rapid view disposal while still logging active failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rejectors = new Map<SessionId, (reason: Error) => void>();
      const sessions = {
        retain: vi.fn((sessionId: SessionId) => {
          const ready = new Promise<void>((_resolve, reject) => {
            rejectors.set(sessionId, reject);
          });
          return {
            sessionId,
            ready,
            release: vi.fn(() => {
              rejectors.get(sessionId)?.(new Error(`Session reference "${sessionId}" is released`));
            }),
          };
        }),
      } as unknown as ISessions;

      const views = new SidebarSessionViews(sessions);
      views.select(S1);
      // Rapid switch disposes S1 before its reference finishes opening.
      views.select(S2);
      await Promise.resolve();
      await Promise.resolve();
      expect(errorSpy).not.toHaveBeenCalled();

      // Genuine opening failure on an active view is still logged.
      const boom = new Error("transport failed");
      rejectors.get(S2)?.(boom);
      await Promise.resolve();
      await Promise.resolve();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("Sidebar Session opening failed:", boom);

      views.dispose();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("SidebarRightController ready, expanded, and panel session binding", () => {
  it("tracks ready/expanded snapshots across adopt, show, and toggleExpanded and forwards registerPanelSession", () => {
    const registerPanelSession = vi.fn(() => vi.fn());
    const tabs = {
      get: () => ({ id: "guide", kind: "guide", title: () => "Guide" }),
      guide: () => [],
      claim: () => {
        throw new Error("unused");
      },
    } as unknown as SidebarRightTabRegistry;

    const { controller, adopt, show } = createSidebarRightController(tabs, () => {}, {
      autoFullscreen: () => false,
      openWithFocus: (_sessionId, open) => {
        open();
      },
      closeWithFocus: (_sessionId, _paneId, close) => {
        close();
      },
      registerPanelSession,
    });

    expect(controller.ready.getSnapshot()).toBeUndefined();
    expect(controller.expanded.getSnapshot()).toBe(false);

    show(S1);
    expect(controller.mounted.getSnapshot()).toBe(S1);
    expect(controller.ready.getSnapshot()).toBeUndefined();

    const storeHandle = createSidebarRightStore(() => ({ kind: "guide", title: "Guide" }));
    const instance = storeHandle.create(S1);
    const release = adopt(S1, instance);
    expect(controller.ready.getSnapshot()).toBe(S1);
    expect(controller.expanded.getSnapshot()).toBe(false);

    controller.toggleExpanded();
    expect(controller.expanded.getSnapshot()).toBe(true);

    controller.toggleExpanded();
    expect(controller.expanded.getSnapshot()).toBe(false);

    const panelSource = createSnapshotStore<SessionId | undefined>(S2);
    const panelId = "codexhost-group-chat" as MainPanelId;
    const disposeBinding = controller.registerPanelSession(panelId, panelSource);
    expect(registerPanelSession).toHaveBeenCalledWith(panelId, panelSource);
    disposeBinding();

    release();
    expect(controller.ready.getSnapshot()).toBeUndefined();
    expect(controller.expanded.getSnapshot()).toBe(false);
  });

  it("projects activeTabHost across dock and float transitions", () => {
    const tabs = {
      get: (kind: string) =>
        kind === "browser"
          ? { id: "browser", kind: "browser", title: () => "Browser", multiple: true }
          : { id: "guide", kind: "guide", title: () => "Guide" },
      guide: () => [],
      claim: () => {
        throw new Error("unused");
      },
    } as unknown as SidebarRightTabRegistry;

    const { controller, adopt, show } = createSidebarRightController(tabs, () => {}, {
      autoFullscreen: () => false,
      openWithFocus: (_sessionId, open) => {
        open();
      },
      closeWithFocus: (_sessionId, _paneId, close) => {
        close();
      },
    });

    expect(controller.activeTabHost.getSnapshot()).toBeUndefined();
    show(S1);
    const storeHandle = createSidebarRightStore(() => ({ kind: "guide", title: "Guide" }));
    const instance = storeHandle.create(S1);
    const release = adopt(S1, instance);
    controller.toggleExpanded();
    controller.openTab("browser");

    const browserTab = controller.activeTab.getSnapshot();
    expect(browserTab?.kind).toBe("browser");
    expect(controller.activeTabHost.getSnapshot()).toBe("dock");

    const hostChanges: Array<"dock" | "float" | undefined> = [];
    const unsubscribe = controller.activeTabHost.subscribe(() => {
      hostChanges.push(controller.activeTabHost.getSnapshot());
    });

    controller.float(browserTab!.id);
    expect(controller.activeTab.getSnapshot()).toBe(browserTab);
    expect(controller.activeTabHost.getSnapshot()).toBe("float");

    const floatingPaneId = instance.getSnapshot().bySession[S1]!.layout.activePaneId;
    controller.dock(floatingPaneId);
    expect(controller.activeTab.getSnapshot()).toBe(browserTab);
    expect(controller.activeTabHost.getSnapshot()).toBe("dock");
    expect(hostChanges).toEqual(["float", "dock"]);

    unsubscribe();
    release();
    expect(controller.activeTabHost.getSnapshot()).toBeUndefined();
  });
});

describe("shouldApplyRightbarPresentation", () => {
  it("ignores stale departing seat cleanup after another session mounts", () => {
    // Session A's unmount cleanup runs after show(S2) has already updated mounted.
    expect(shouldApplyRightbarPresentation({ sessionId: S1, shown: false }, S2)).toBe(false);
    // Stale show reports from an inactive seat are ignored as well.
    expect(shouldApplyRightbarPresentation({ sessionId: S1, shown: true }, S2)).toBe(false);
    // Arriving session B applies normally, preserving its focus policy.
    expect(shouldApplyRightbarPresentation({ sessionId: S2, shown: true }, S2)).toBe(true);
    // Collapsing the currently mounted session closes the rightbar normally.
    expect(shouldApplyRightbarPresentation({ sessionId: S2, shown: false }, S2)).toBe(true);
    // Leaving the last mounted session (mounted === undefined) closes the rightbar.
    expect(shouldApplyRightbarPresentation({ sessionId: S2, shown: false }, undefined)).toBe(true);
    // Callers without a sessionId remain allowed for compatibility.
    expect(shouldApplyRightbarPresentation({ shown: false }, S2)).toBe(true);
  });
});
