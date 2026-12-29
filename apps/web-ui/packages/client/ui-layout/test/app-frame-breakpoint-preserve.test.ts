// @vitest-environment jsdom

import {
  act,
  createElement,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppFrame, type AppFrameProps } from "../src/client/AppFrame.tsx";
import { createLayoutStore } from "../src/client/stores.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ResizeObserverController {
  setWidth: (width: number) => void;
}

describe("AppFrame cross-breakpoint zero-remount", () => {
  let host: HTMLDivElement;
  let root: Root;
  let currentWidth: number;
  let observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }>;
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId: number;

  function flushRaf() {
    while (rafQueue.size > 0) {
      const pending = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of pending) cb(0);
    }
  }

  beforeEach(() => {
    currentWidth = 390;
    observers = [];
    rafQueue = new Map();
    nextRafId = 1;

    vi.stubGlobal(
      "ResizeObserver",
      class MockResizeObserver {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set() };
          observers.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId;
      nextRafId += 1;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue.delete(id);
    });

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute("data-phone-drawer")) return 316;
        return this.getAttribute("data-cx-region") === "app" ? currentWidth : 280;
      },
    });

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const width = this.getAttribute("data-cx-region") === "app" ? currentWidth : 280;
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: width,
        bottom: 800,
        width,
        height: 800,
        toJSON: () => ({}),
      };
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = "";
    delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountFrame(initialWidth: number) {
    currentWidth = initialWidth;
    const store = createLayoutStore().create();
    store.actions.setViewportWidth(initialWidth);

    const counters = {
      sidebarMounts: 0,
      sidebarUnmounts: 0,
      settingsMounts: 0,
      settingsUnmounts: 0,
      mainMounts: 0,
      mainUnmounts: 0,
    };

    function SettingsProbe() {
      const [tab, setTab] = useState("general");
      const [draft, setDraft] = useState("");

      useEffect(() => {
        counters.settingsMounts += 1;
        return () => {
          counters.settingsUnmounts += 1;
        };
      }, []);

      return createPortal(
        createElement(
          "div",
          {
            "data-testid": "settings-modal",
            "data-active-tab": tab,
            role: "dialog",
          },
          createElement(
            "button",
            {
              type: "button",
              "data-testid": "settings-tab-connections",
              onClick: () => setTab("connections"),
            },
            "Connections",
          ),
          createElement("input", {
            "data-testid": "settings-input",
            value: draft,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
          }),
        ),
        document.body,
      );
    }

    function SidebarProbe({ collapsed, width }: { collapsed: boolean; width: number }) {
      const [search, setSearch] = useState("");

      useEffect(() => {
        counters.sidebarMounts += 1;
        return () => {
          counters.sidebarUnmounts += 1;
        };
      }, []);

      return createElement(
        "aside",
        {
          "data-testid": "sidebar-probe",
          "data-collapsed": String(collapsed),
          "data-width": String(width),
        },
        createElement("input", {
          "data-testid": "sidebar-search",
          value: search,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => setSearch(event.target.value),
        }),
        createElement("div", { "data-testid": "sidebar-scroll" }, "items"),
        createElement(SettingsProbe),
      );
    }

    function MainProbe() {
      useEffect(() => {
        counters.mainMounts += 1;
        return () => {
          counters.mainUnmounts += 1;
        };
      }, []);
      return createElement("main", { "data-testid": "main-probe" }, "chat");
    }

    const useStore = (<T>(selector: (state: ReturnType<typeof store.getSnapshot>) => T) =>
      useSyncExternalStore(
        store.subscribe,
        () => selector(store.getSnapshot()),
        () => selector(store.getSnapshot()),
      )) as unknown as AppFrameProps["useStore"];

    const useSessions = ((selector: (list: { byId: Record<string, never> }) => unknown) =>
      selector({ byId: {} })) as unknown as AppFrameProps["useSessions"];

    const usePanelInfo = ((selector: (info: { activePanelId: null }) => unknown) =>
      selector({ activePanelId: null })) as unknown as AppFrameProps["usePanelInfo"];

    const renderSlot = ((slot: string, props: Record<string, unknown>): ReactNode => {
      if (slot === "sidebar") {
        return createElement(SidebarProbe, {
          collapsed: Boolean(props.collapsed),
          width: Number(props.width ?? 0),
        });
      }
      if (slot === "main") {
        return createElement(MainProbe);
      }
      return null;
    }) as unknown as AppFrameProps["renderSlot"];

    const t = ((key: string) => key) as unknown as AppFrameProps["t"];

    act(() => {
      root.render(
        createElement(AppFrame, {
          useStore,
          useSessions,
          usePanelInfo,
          actions: store.actions,
          renderSlot,
          t,
          mobileWebBack: false,
          dismissMainPanel: () => false,
        } as unknown as AppFrameProps),
      );
    });

    const resize: ResizeObserverController = {
      setWidth(width: number) {
        currentWidth = width;
        const frameEl = host.querySelector<HTMLElement>('[data-cx-region="app"]');
        act(() => {
          for (const entry of observers) {
            if (frameEl !== null && entry.targets.has(frameEl)) {
              entry.callback([], {} as ResizeObserver);
            }
          }
          flushRaf();
        });
      },
    };

    return { store, counters, resize };
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("preserves sidebar and portalled settings DOM instances and state across phone -> desktop -> phone", () => {
    const { store, counters, resize } = mountFrame(390);
    act(() => {
      store.actions.setNarrowExpanded(true);
    });

    const frameEl = host.querySelector<HTMLElement>('[data-cx-region="app"]')!;
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-phone-drawer]")).not.toBeNull();
    expect(host.querySelector("[data-phone-drawer-edge]")).not.toBeNull();

    const sidebarEl = host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')!;
    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="sidebar-search"]')!;
    const scrollEl = host.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]')!;
    const settingsModal = document.body.querySelector<HTMLElement>(
      '[data-testid="settings-modal"]',
    )!;
    const settingsInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="settings-input"]',
    )!;
    const mainEl = host.querySelector<HTMLElement>('[data-testid="main-probe"]')!;

    setInputValue(searchInput, "fold-search");
    scrollEl.scrollTop = 180;
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="settings-tab-connections"]')!
        .click();
    });
    setInputValue(settingsInput, "api-token-draft");

    expect(counters).toEqual({
      sidebarMounts: 1,
      sidebarUnmounts: 0,
      settingsMounts: 1,
      settingsUnmounts: 0,
      mainMounts: 1,
      mainUnmounts: 0,
    });

    // Unfold to desktop (> 640px).
    resize.setWidth(1024);

    expect(frameEl.hasAttribute("data-phone")).toBe(false);
    expect(host.querySelector("[data-phone-drawer]")).toBeNull();
    expect(host.querySelector("[data-phone-drawer-edge]")).toBeNull();
    expect(host.querySelector("[data-phone-sidebar-content]")).toBeNull();

    const desktopSidebarEl = host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')!;
    const desktopSearchInput = host.querySelector<HTMLInputElement>(
      '[data-testid="sidebar-search"]',
    )!;
    const desktopScrollEl = host.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]')!;
    const desktopSettingsModal = document.body.querySelector<HTMLElement>(
      '[data-testid="settings-modal"]',
    )!;
    const desktopSettingsInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="settings-input"]',
    )!;
    const desktopMainEl = host.querySelector<HTMLElement>('[data-testid="main-probe"]')!;

    expect(desktopSidebarEl).toBe(sidebarEl);
    expect(desktopSearchInput).toBe(searchInput);
    expect(desktopScrollEl).toBe(scrollEl);
    expect(desktopSettingsModal).toBe(settingsModal);
    expect(desktopSettingsInput).toBe(settingsInput);
    expect(desktopMainEl).toBe(mainEl);

    expect(desktopSearchInput.value).toBe("fold-search");
    expect(desktopScrollEl.scrollTop).toBe(180);
    expect(desktopSettingsModal.getAttribute("data-active-tab")).toBe("connections");
    expect(desktopSettingsInput.value).toBe("api-token-draft");
    expect(counters).toEqual({
      sidebarMounts: 1,
      sidebarUnmounts: 0,
      settingsMounts: 1,
      settingsUnmounts: 0,
      mainMounts: 1,
      mainUnmounts: 0,
    });

    // Desktop sidebar wrappers must never remain inert or retain phone drawer inline styles.
    let ancestor: HTMLElement | null = desktopSidebarEl.parentElement;
    while (ancestor !== null && ancestor !== frameEl) {
      expect(Boolean(ancestor.inert)).toBe(false);
      expect(ancestor.style.transform).toBe("");
      expect(ancestor.style.visibility).toBe("");
      expect(ancestor.style.opacity).toBe("");
      expect(ancestor.style.width).toBe("");
      ancestor = ancestor.parentElement;
    }

    // Fold back to phone (< 640px).
    resize.setWidth(390);

    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-phone-drawer]")).not.toBeNull();
    expect(host.querySelector("[data-phone-drawer-edge]")).not.toBeNull();

    expect(host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')).toBe(sidebarEl);
    expect(host.querySelector<HTMLInputElement>('[data-testid="sidebar-search"]')).toBe(
      searchInput,
    );
    expect(host.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]')).toBe(scrollEl);
    expect(document.body.querySelector<HTMLElement>('[data-testid="settings-modal"]')).toBe(
      settingsModal,
    );
    expect(document.body.querySelector<HTMLInputElement>('[data-testid="settings-input"]')).toBe(
      settingsInput,
    );
    expect(host.querySelector<HTMLElement>('[data-testid="main-probe"]')).toBe(mainEl);

    expect(searchInput.value).toBe("fold-search");
    expect(scrollEl.scrollTop).toBe(180);
    expect(settingsModal.getAttribute("data-active-tab")).toBe("connections");
    expect(settingsInput.value).toBe("api-token-draft");
    expect(counters).toEqual({
      sidebarMounts: 1,
      sidebarUnmounts: 0,
      settingsMounts: 1,
      settingsUnmounts: 0,
      mainMounts: 1,
      mainUnmounts: 0,
    });
  });

  it("toggles drawer inertness cleanly across desktop -> closed phone -> desktop without remounting", () => {
    const { counters, resize } = mountFrame(1280);

    const frameEl = host.querySelector<HTMLElement>('[data-cx-region="app"]')!;
    const sidebarEl = host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')!;
    const drawerContentEl = sidebarEl.parentElement!;
    const drawerBodyEl = drawerContentEl.parentElement!;
    const drawerOuterEl = drawerBodyEl.parentElement!;

    expect(frameEl.hasAttribute("data-phone")).toBe(false);
    expect(Boolean(drawerOuterEl.inert)).toBe(false);
    expect(Boolean(drawerBodyEl.inert)).toBe(false);
    expect(Boolean(drawerContentEl.inert)).toBe(false);

    // Shrink to phone width with closed drawer.
    resize.setWidth(390);
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(drawerOuterEl.hasAttribute("data-phone-drawer")).toBe(true);
    expect(drawerOuterEl.inert).toBe(true);
    expect(drawerBodyEl.inert).toBe(true);
    expect(host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')).toBe(sidebarEl);

    // Expand back to desktop width: inertness and drawer inline styles clear immediately.
    resize.setWidth(1280);
    expect(frameEl.hasAttribute("data-phone")).toBe(false);
    expect(drawerOuterEl.hasAttribute("data-phone-drawer")).toBe(false);
    expect(drawerOuterEl.inert).toBe(false);
    expect(drawerBodyEl.inert).toBe(false);
    expect(drawerContentEl.inert).toBe(false);
    expect(drawerOuterEl.style.transform).toBe("");
    expect(drawerOuterEl.style.visibility).toBe("");
    expect(drawerOuterEl.style.opacity).toBe("");
    expect(drawerOuterEl.style.width).toBe("");
    expect(host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')).toBe(sidebarEl);
    expect(counters.sidebarMounts).toBe(1);
    expect(counters.sidebarUnmounts).toBe(0);
  });

  it("keeps drawer mode across 466px, 626px, and 890px on touch devices while preserving the 56px desktop rail at 890px", () => {
    let coarseTouch = false;
    const changeListeners = new Set<() => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        get matches() {
          return query === "(pointer: coarse) and (hover: none)" ? coarseTouch : false;
        },
        media: query,
        addEventListener: (type: string, listener: () => void) => {
          if (type === "change") changeListeners.add(listener);
        },
        removeEventListener: (type: string, listener: () => void) => {
          if (type === "change") changeListeners.delete(listener);
        },
      })),
    });

    const { store, counters, resize } = mountFrame(890);
    const frameEl = host.querySelector<HTMLElement>('[data-cx-region="app"]')!;

    // Desktop fine-pointer at 890px stays in desktop 56px collapsed rail mode.
    expect(frameEl.hasAttribute("data-phone")).toBe(false);
    expect(host.querySelector("[data-phone-drawer]")).toBeNull();
    expect(host.querySelector("[data-shell-leading]")).toBeNull();
    expect(host.querySelector<HTMLElement>('[data-testid="sidebar-probe"]')?.dataset.width).toBe(
      "56",
    );

    // Switching to coarse touch flips 890px into foldable drawer mode with leading control mounted.
    coarseTouch = true;
    act(() => {
      for (const listener of changeListeners) listener();
    });
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-phone-drawer]")).not.toBeNull();
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();

    // Opening drawer at 890px works, and transitioning 890 -> 626 -> 466 -> 890 -> 1180 -> 890 stays mounted and un-deadlocked.
    act(() => {
      store.actions.toggleSidebar();
    });
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(true);
    expect(host.querySelector("[data-phone-drawer]")?.hasAttribute("data-open")).toBe(true);

    resize.setWidth(626);
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();

    resize.setWidth(466);
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();

    resize.setWidth(890);
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();

    // Unfolding/widening to >= 1024px smoothly exits drawer mode into desktop dual-pane.
    resize.setWidth(1180);
    expect(frameEl.hasAttribute("data-phone")).toBe(false);
    expect(host.querySelector("[data-phone-drawer]")).toBeNull();
    expect(host.querySelector("[data-shell-leading]")).toBeNull();

    // Returning to 890px re-enters drawer mode cleanly.
    resize.setWidth(890);
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(host.querySelector("[data-phone-drawer]")).not.toBeNull();
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();
    expect(counters.sidebarMounts).toBe(1);
    expect(counters.sidebarUnmounts).toBe(0);
  });
});
