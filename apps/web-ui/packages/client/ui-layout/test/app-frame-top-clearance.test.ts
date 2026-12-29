// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppFrame, type AppFrameProps } from "../src/client/AppFrame.tsx";
import { createLayoutStore } from "../src/client/stores.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const appFrameCss = readFileSync(
  path.resolve(import.meta.dirname, "../src/client/AppFrame.module.css"),
  "utf8",
);

describe("AppFrame macOS top clearance", () => {
  let host: HTMLDivElement;
  let root: Root;
  let currentWidth: number;
  let observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }>;

  beforeEach(() => {
    currentWidth = 1280;
    observers = [];
    document.documentElement.setAttribute("data-platform", "darwin");
    document.documentElement.removeAttribute("data-fullscreen");
    document.documentElement.removeAttribute("data-windows-titlebar");
    document.documentElement.style.removeProperty("--dsh-frame-top-clearance");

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
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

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
    document.documentElement.removeAttribute("data-platform");
    document.documentElement.removeAttribute("data-fullscreen");
    document.documentElement.removeAttribute("data-windows-titlebar");
    document.documentElement.style.removeProperty("--dsh-frame-top-clearance");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountFrame(initialWidth: number) {
    currentWidth = initialWidth;
    const store = createLayoutStore().create();
    store.actions.setViewportWidth(initialWidth);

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

    const renderSlot = ((slot: string): ReactNode => {
      if (slot === "shell.leading") return createElement("div", { "data-testid": "leading" });
      if (slot === "main") return createElement("main", { "data-testid": "main" });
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

    const setWidth = (width: number) => {
      currentWidth = width;
      const frameEl = host.querySelector<HTMLElement>('[data-cx-region="app"]');
      act(() => {
        for (const entry of observers) {
          if (frameEl !== null && entry.targets.has(frameEl)) {
            entry.callback([], {} as ResizeObserver);
          }
        }
      });
    };

    return { store, setWidth };
  }

  it("scopes in-frame macOS top clearance to absent-sidebar states while preserving root overlay tokens", () => {
    expect(appFrameCss).toMatch(
      /:global\(html\[data-platform="darwin"\]\)\s*\{\s*--dsh-frame-top-clearance:\s*48px;\s*\}/u,
    );
    expect(appFrameCss).toMatch(
      /:global\(html\[data-platform="darwin"\]\)\s+\.frame\s*\{\s*--dsh-frame-top-clearance:\s*0px;\s*\}/u,
    );
    expect(appFrameCss).toMatch(
      /:global\(html\[data-platform="darwin"\]\)\s+\.frame:is\(\[data-sidebar-hidden\],\s*\[data-phone\]\)\s*\{\s*--dsh-frame-top-clearance:\s*48px;\s*\}/u,
    );
    expect(appFrameCss).toMatch(
      /:global\(html\[data-windows-titlebar\]\)\s*\{[^}]*--dsh-frame-top-clearance:\s*var\(--dsh-windows-titlebar-height\);/u,
    );
    expect(appFrameCss).toMatch(
      /--dsh-frame-overlay-top:\s*calc\(var\(--dsh-frame-top-clearance\)\s*\+\s*20px\);/u,
    );
  });

  it("sets hidden/phone attributes and mounts leadingSeat only when macOS sidebar column is absent", () => {
    const { store, setWidth } = mountFrame(1280);
    const frameEl = host.querySelector<HTMLElement>('[data-cx-region="app"]')!;

    // Expanded desktop sidebar: no top clearance trigger, no leadingSeat.
    expect(frameEl.hasAttribute("data-sidebar-hidden")).toBe(false);
    expect(frameEl.hasAttribute("data-sidebar-compact")).toBe(false);
    expect(frameEl.hasAttribute("data-phone")).toBe(false);
    expect(host.querySelector("[data-shell-leading]")).toBeNull();

    // Compact desktop sidebar (< 180px): sidebar column remains visible, no leadingSeat.
    act(() => {
      store.actions.setSidebar(160);
    });
    expect(frameEl.hasAttribute("data-sidebar-compact")).toBe(true);
    expect(frameEl.hasAttribute("data-sidebar-hidden")).toBe(false);
    expect(host.querySelector("[data-shell-leading]")).toBeNull();

    // Collapsed desktop sidebar: data-sidebar-hidden triggers 48px clearance and mounts leadingSeat.
    act(() => {
      store.actions.toggleSidebar();
    });
    expect(frameEl.hasAttribute("data-sidebar-collapsed")).toBe(true);
    expect(frameEl.hasAttribute("data-sidebar-hidden")).toBe(true);
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();

    // Fullscreen with hidden sidebar keeps leadingSeat and hidden clearance active.
    document.documentElement.setAttribute("data-fullscreen", "");
    expect(frameEl.hasAttribute("data-sidebar-hidden")).toBe(true);
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();

    // Expanding in fullscreen removes hidden clearance and unmounts leadingSeat.
    act(() => {
      store.actions.toggleSidebar();
    });
    expect(frameEl.hasAttribute("data-sidebar-hidden")).toBe(false);
    expect(host.querySelector("[data-shell-leading]")).toBeNull();
    document.documentElement.removeAttribute("data-fullscreen");

    // Phone viewport on macOS keeps data-phone clearance active and mounts leadingSeat.
    setWidth(390);
    expect(frameEl.hasAttribute("data-phone")).toBe(true);
    expect(frameEl.hasAttribute("data-sidebar-hidden")).toBe(false);
    expect(host.querySelector("[data-shell-leading]")).not.toBeNull();
  });
});
