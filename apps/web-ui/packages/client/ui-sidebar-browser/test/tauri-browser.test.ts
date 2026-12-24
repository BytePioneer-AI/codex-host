import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidebarBrowserForwardResponse } from "@codexhost/shared-contracts/sidebar-browser";
import {
  getTauriSidebarBrowserBridge,
  type TauriSidebarBrowserBounds,
  type TauriSidebarBrowserBridge,
  type TauriSidebarBrowserEvent,
  type TauriSidebarBrowserNavAction,
} from "../src/client/tauri/bridge.ts";
import {
  OVERLAY_SELECTOR,
  isOccludedByOverlay,
  rectsIntersect,
  type RectLike,
} from "../src/client/tauri/overlay.ts";
import { createTauriPage } from "../src/client/tauri/pages.ts";

function makeRect(left: number, top: number, width: number, height: number): RectLike {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function createFakeBridge() {
  const listeners = new Set<(event: TauriSidebarBrowserEvent) => void>();
  const ensured: Array<{
    tabId: string;
    bounds: TauriSidebarBrowserBounds;
    url: string | undefined;
  }> = [];
  const navigated: Array<{ tabId: string; url: string }> = [];
  const boundsCalls: Array<{ tabId: string; bounds: TauriSidebarBrowserBounds }> = [];
  const actions: Array<{ tabId: string; action: TauriSidebarBrowserNavAction }> = [];
  const closed: string[] = [];

  const bridge: TauriSidebarBrowserBridge = {
    version: 1,
    ensure: vi.fn(async (tabId, bounds, url) => {
      ensured.push({ tabId, bounds, url });
    }),
    navigate: vi.fn(async (tabId, url) => {
      navigated.push({ tabId, url });
    }),
    setBounds: vi.fn(async (tabId, bounds) => {
      boundsCalls.push({ tabId, bounds });
    }),
    navAction: vi.fn(async (tabId, action) => {
      actions.push({ tabId, action });
    }),
    close: vi.fn(async (tabId) => {
      closed.push(tabId);
    }),
    subscribe: vi.fn((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  return {
    bridge,
    ensured,
    navigated,
    boundsCalls,
    actions,
    closed,
    emit(event: TauriSidebarBrowserEvent) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

describe("getTauriSidebarBrowserBridge", () => {
  it("accepts a valid bridge only on local loopback hosts", () => {
    const { bridge } = createFakeBridge();
    expect(
      getTauriSidebarBrowserBridge({
        location: { hostname: "127.0.0.1" },
        __codexhostShell: { sidebarBrowser: bridge },
      }),
    ).toBe(bridge);
    expect(
      getTauriSidebarBrowserBridge({
        location: { hostname: "localhost" },
        __codexhostShell: { sidebarBrowser: bridge },
      }),
    ).toBe(bridge);
    expect(
      getTauriSidebarBrowserBridge({
        location: { hostname: "demo.r.chost.dev" },
        __codexhostShell: { sidebarBrowser: bridge },
      }),
    ).toBeUndefined();
    expect(
      getTauriSidebarBrowserBridge({
        location: { hostname: "127.0.0.1" },
        __codexhostShell: { sidebarBrowser: { ...bridge, version: 0 } },
      }),
    ).toBeUndefined();
  });
});

describe("overlay occlusion geometry", () => {
  it("detects overlapping and disjoint rectangles accurately", () => {
    const slot = makeRect(700, 48, 400, 700);
    expect(rectsIntersect(slot, makeRect(800, 100, 200, 200))).toBe(true);
    expect(rectsIntersect(slot, makeRect(650, 48, 100, 50))).toBe(true);
    expect(rectsIntersect(slot, makeRect(100, 100, 500, 300))).toBe(false);
    expect(rectsIntersect(slot, makeRect(700, 48, 0, 100))).toBe(false);
  });

  it("hides when a modal, intersecting menu, or DockKit pointer drag is active", () => {
    const slotRect = makeRect(700, 48, 400, 700);
    const makeNode = (options: {
      rect: RectLike;
      attrs?: Record<string, string>;
      containsSlot?: boolean;
    }) =>
      ({
        hasAttribute: (name: string) => options.attrs !== undefined && name in options.attrs,
        getAttribute: (name: string) => options.attrs?.[name] ?? null,
        contains: () => Boolean(options.containsSlot),
        getBoundingClientRect: () => options.rect,
      }) as unknown as Element;

    let overlays: Element[] = [];
    let hasDockkitDrag = false;
    const fakeDoc = {
      defaultView: null,
      querySelector: (selector: string) =>
        selector === "[data-dockkit-pointer]" && hasDockkitDrag ? ({} as Element) : null,
      querySelectorAll: () => overlays,
    } as unknown as Document;

    const slot = {
      ownerDocument: fakeDoc,
      contains: () => false,
    } as unknown as HTMLElement;

    expect(isOccludedByOverlay(slot, slotRect, fakeDoc)).toBe(false);

    // Non-intersecting non-modal popover on the left pane does not hide the sidebar webview.
    overlays = [makeNode({ rect: makeRect(20, 60, 220, 180), attrs: { role: "menu" } })];
    expect(isOccludedByOverlay(slot, slotRect, fakeDoc)).toBe(false);

    // Intersecting dropdown menu hides the sidebar webview.
    overlays = [makeNode({ rect: makeRect(680, 60, 180, 200), attrs: { role: "menu" } })];
    expect(isOccludedByOverlay(slot, slotRect, fakeDoc)).toBe(true);

    // Full-screen modal dialog hides the sidebar webview even if its centered card is to the left.
    overlays = [
      makeNode({
        rect: makeRect(200, 200, 300, 200),
        attrs: { role: "dialog", "aria-modal": "true" },
      }),
    ];
    expect(isOccludedByOverlay(slot, slotRect, fakeDoc)).toBe(true);

    // DockKit resize/drag gesture hides the sidebar webview.
    overlays = [];
    hasDockkitDrag = true;
    expect(isOccludedByOverlay(slot, slotRect, fakeDoc)).toBe(true);
  });

  it("includes selectors for drop overlays, hover cards, selection actions, expanded floating drawers/trays, and recovery overlays", () => {
    const selectors = OVERLAY_SELECTOR.split(",").map((part) => part.trim());
    expect(selectors).toEqual(
      expect.arrayContaining([
        '[role="dialog"]',
        '[role="alertdialog"]',
        '[role="menu"]',
        '[role="listbox"]',
        '[role="tooltip"]',
        '[aria-modal="true"]',
        "[data-menu-popup]",
        "[data-drop-overlay]",
        "[data-hover-card]",
        "[data-selection-actions]",
        '[data-preview-floating-chat="expanded"]',
        '[data-download-tray="expanded"]',
        "#codexhost-post-mount-recovery",
        '[data-state="open"]',
        "dialog[open]",
      ]),
    );
    expect(selectors).not.toContain('[data-preview-floating-chat="collapsed"]');
    expect(selectors).not.toContain('[data-download-tray="collapsed"]');
  });
});

describe("TauriWebViewFrame and TauriWebViewPresentation lifecycle", () => {
  const originalDocument = globalThis.document;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalMutationObserver = globalThis.MutationObserver;

  afterEach(() => {
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: originalResizeObserver,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "MutationObserver", {
      value: originalMutationObserver,
      configurable: true,
      writable: true,
    });
  });

  function setupDomHarness(initialRect: RectLike) {
    let slotRect = initialRect;
    let inert = false;
    let windowHidden = false;
    let visibilityState: DocumentVisibilityState = "visible";
    let overlayElements: Element[] = [];
    const zoomListeners = new Set<() => void>();
    const windowListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const mutationCallbacks: Array<() => void> = [];
    const resizeCallbacks: Array<() => void> = [];

    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(() => cb([], this as unknown as ResizeObserver));
      }
      observe(): void {}
      disconnect(): void {}
    }
    class FakeMutationObserver {
      constructor(cb: MutationCallback) {
        mutationCallbacks.push(() => cb([], this as unknown as MutationObserver));
      }
      observe(): void {}
      disconnect(): void {}
    }

    Object.defineProperty(globalThis, "ResizeObserver", {
      value: FakeResizeObserver,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "MutationObserver", {
      value: FakeMutationObserver,
      configurable: true,
      writable: true,
    });

    const fakeWin = {
      innerWidth: 1200,
      innerHeight: 800,
      get __codexhostWindowHidden() {
        return windowHidden;
      },
      __codexhostZoom: {
        subscribe(listener: () => void) {
          zoomListeners.add(listener);
          return () => zoomListeners.delete(listener);
        },
      },
      addEventListener(type: string, listener: () => void) {
        const bucket = windowListeners.get(type) ?? new Set();
        bucket.add(listener);
        windowListeners.set(type, bucket);
      },
      removeEventListener(type: string, listener: () => void) {
        windowListeners.get(type)?.delete(listener);
      },
    };

    const parent = { parentElement: null };
    const slot = {
      dataset: {} as Record<string, string>,
      isConnected: true,
      parentElement: parent,
      contains: () => false,
      closest: (selector: string) => (inert && selector.includes("[inert]") ? parent : null),
      getBoundingClientRect: () => slotRect,
    } as unknown as HTMLElement & { ownerDocument: Document };

    const fakeDoc = {
      get visibilityState() {
        return visibilityState;
      },
      defaultView: fakeWin,
      documentElement: {},
      body: {},
      getElementById: (id: string) => (id === "viewport-1" ? slot : null),
      querySelector: () => null,
      querySelectorAll: () => overlayElements,
      addEventListener(type: string, listener: () => void) {
        const bucket = docListeners.get(type) ?? new Set();
        bucket.add(listener);
        docListeners.set(type, bucket);
      },
      removeEventListener(type: string, listener: () => void) {
        docListeners.get(type)?.delete(listener);
      },
    } as unknown as Document;

    slot.ownerDocument = fakeDoc;
    Object.defineProperty(globalThis, "document", {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });

    return {
      setRect(next: RectLike) {
        slotRect = next;
        for (const cb of resizeCallbacks) cb();
      },
      setInert(next: boolean) {
        inert = next;
        for (const cb of mutationCallbacks) cb();
      },
      setOverlays(next: Element[]) {
        overlayElements = next;
        for (const cb of mutationCallbacks) cb();
      },
      setWindowHidden(next: boolean) {
        windowHidden = next;
        for (const listener of windowListeners.get("codexhost:window-hidden-change") ?? []) {
          listener();
        }
      },
      setVisibilityState(next: DocumentVisibilityState) {
        visibilityState = next;
        for (const listener of docListeners.get("visibilitychange") ?? []) listener();
      },
      triggerZoom(newInnerWidth: number, newInnerHeight: number, nextRect: RectLike) {
        fakeWin.innerWidth = newInnerWidth;
        fakeWin.innerHeight = newInnerHeight;
        slotRect = nextRect;
        for (const listener of zoomListeners) listener();
      },
    };
  }

  it("renders public web and local loopback URLs directly in the native child Webview", async () => {
    setupDomHarness(makeRect(720, 48, 480, 752));
    const fake = createFakeBridge();
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "forwarded",
      scope: "local",
      localUrl: "http://127.0.0.1:54321/",
      displayUrl: "http://localhost:3000/",
      localPort: 54321,
      remotePort: 3000,
      remapped: true,
    }));
    const openRequested = vi.fn();

    const page = createTauriPage(
      {
        tabId: "tab-1",
        initial: undefined,
        persist: vi.fn(),
        openRequested,
      },
      "local-session:tab-1",
      "local-session",
      fake.bridge,
      { isLocalOrigin: () => true, resolveForward },
    );

    const unmount = page.presentation.mount("viewport-1");
    // Idle start screen must not create a child Webview prematurely.
    expect(fake.ensured).toHaveLength(0);

    // Public HTTPS URL goes directly to native Webview without querying port-forward API.
    page.frame.loadUrl({ kind: "https", url: "https://github.com/org/repo", title: "github.com" });
    await vi.waitFor(() => {
      expect(fake.ensured).toHaveLength(1);
    });
    expect(resolveForward).not.toHaveBeenCalled();
    expect(fake.ensured[0]).toMatchObject({
      tabId: "local-session:tab-1",
      url: "https://github.com/org/repo",
      bounds: { x: 720, y: 48, width: 480, height: 752, visible: true },
    });

    // State events update URL, title, loading, and native history flags.
    fake.emit({
      tabId: "local-session:tab-1",
      kind: "state",
      url: "https://github.com/org/repo",
      title: "org/repo",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    expect(page.frame.getSnapshot()).toMatchObject({
      address: "observed",
      loading: false,
      target: { url: "https://github.com/org/repo", title: "org/repo" },
      canGoBack: false,
      canGoForward: false,
    });

    // Local loopback URL on a local session still navigates natively even when forward API returns stream.
    page.frame.loadUrl({
      kind: "http",
      url: "http://localhost:3000/dashboard",
      title: "localhost",
    });
    await vi.waitFor(() => {
      expect(fake.navigated).toHaveLength(1);
    });
    expect(resolveForward).toHaveBeenCalledWith(
      "local-session",
      "http://localhost:3000/dashboard",
      expect.any(AbortSignal),
    );
    expect(fake.navigated[0]).toEqual({
      tabId: "local-session:tab-1",
      url: "http://localhost:3000/dashboard",
    });

    // History actions and openTab events propagate cleanly.
    fake.emit({
      tabId: "local-session:tab-1",
      kind: "state",
      url: "http://localhost:3000/dashboard",
      loading: false,
      canGoBack: true,
      canGoForward: true,
    });
    page.frame.goBack();
    page.frame.goForward();
    page.frame.reload();
    expect(fake.actions).toEqual([
      { tabId: "local-session:tab-1", action: "back" },
      { tabId: "local-session:tab-1", action: "forward" },
      { tabId: "local-session:tab-1", action: "reload" },
    ]);

    fake.emit({ tabId: "local-session:tab-1", kind: "openTab", url: "https://docs.example.com/" });
    expect(openRequested).toHaveBeenCalledWith("https://docs.example.com/");

    unmount();
    await page.frame.dispose();
    expect(fake.closed).toEqual(["local-session:tab-1"]);
  });

  it("loads forwarded remote Peer loopback URLs natively while preserving displayUrl and mapping notice", async () => {
    setupDomHarness(makeRect(700, 48, 500, 752));
    const fake = createFakeBridge();
    const openRequested = vi.fn();
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "forwarded",
      localUrl: "http://127.0.0.1:54321/app",
      displayUrl: "http://localhost:5173/app",
      localPort: 54321,
      remotePort: 5173,
      remapped: true,
      hostName: "Remote Dev Box",
    }));

    const page = createTauriPage(
      {
        tabId: "tab-remote",
        initial: undefined,
        persist: vi.fn(),
        openRequested,
      },
      "web-remote:peer-1:tab-remote",
      "web-remote:peer-1",
      fake.bridge,
      { isLocalOrigin: () => true, resolveForward },
    );

    const unmount = page.presentation.mount("viewport-1");
    page.frame.loadUrl({ kind: "http", url: "http://localhost:5173/app", title: "localhost" });

    await vi.waitFor(() => {
      expect(fake.ensured).toHaveLength(1);
    });
    expect(fake.ensured[0]?.url).toBe("http://127.0.0.1:54321/app");
    expect(page.frame.getSnapshot()).toMatchObject({
      target: { url: "http://localhost:5173/app" },
      externalUrl: "http://127.0.0.1:54321/app",
      portForward: {
        localUrl: "http://127.0.0.1:54321/app",
        localPort: 54321,
        remotePort: 5173,
        remapped: true,
        hostName: "Remote Dev Box",
        canSwitchToStream: false,
      },
    });

    // In-origin navigation inside the forwarded remote app maps back to displayUrl.
    fake.emit({
      tabId: "web-remote:peer-1:tab-remote",
      kind: "state",
      url: "http://127.0.0.1:54321/settings?tab=general",
      title: "Settings",
      loading: false,
      canGoBack: true,
      canGoForward: false,
    });
    expect(page.frame.getSnapshot()).toMatchObject({
      address: "observed",
      target: { url: "http://localhost:5173/settings?tab=general", title: "Settings" },
      externalUrl: "http://127.0.0.1:54321/settings?tab=general",
      portForward: {
        localUrl: "http://127.0.0.1:54321/settings?tab=general",
        localPort: 54321,
        remotePort: 5173,
        remapped: true,
        canSwitchToStream: false,
      },
    });

    // Navigating away to an external domain clears the portForward banner.
    fake.emit({
      tabId: "web-remote:peer-1:tab-remote",
      kind: "state",
      url: "https://github.com/login",
      title: "Sign in",
      loading: false,
      canGoBack: true,
      canGoForward: false,
    });
    expect(page.frame.getSnapshot().target?.url).toBe("https://github.com/login");
    expect(page.frame.getSnapshot().portForward).toBeUndefined();
    expect(page.frame.getSnapshot().externalUrl).toBeUndefined();

    // Navigating Back to the forwarded local origin restores displayUrl and mapping metadata.
    fake.emit({
      tabId: "web-remote:peer-1:tab-remote",
      kind: "state",
      url: "http://127.0.0.1:54321/settings?tab=general",
      title: "Settings",
      loading: false,
      canGoBack: true,
      canGoForward: true,
    });
    expect(page.frame.getSnapshot()).toMatchObject({
      target: { url: "http://localhost:5173/settings?tab=general" },
      externalUrl: "http://127.0.0.1:54321/settings?tab=general",
      portForward: {
        localUrl: "http://127.0.0.1:54321/settings?tab=general",
        localPort: 54321,
        remotePort: 5173,
        remapped: true,
      },
    });

    // Reloading a forwarded remote page re-resolves the forwarding binding instead of hitting a stale port.
    page.frame.reload();
    await vi.waitFor(() => {
      expect(resolveForward).toHaveBeenCalledTimes(2);
    });

    unmount();
    await page.frame.dispose();
  });

  it("hides and restores the native child Webview on overlay occlusion, inert fold, zoom, and LRU eviction", async () => {
    const dom = setupDomHarness(makeRect(720, 48, 480, 752));
    const fake = createFakeBridge();
    const page = createTauriPage(
      {
        tabId: "tab-sync",
        initial: undefined,
        persist: vi.fn(),
        openRequested: vi.fn(),
      },
      "s1:tab-sync",
      "s1",
      fake.bridge,
      { isLocalOrigin: () => true },
    );

    const unmount = page.presentation.mount("viewport-1");
    page.frame.loadUrl({ kind: "https", url: "https://example.com/", title: "example.com" });
    await vi.waitFor(() => {
      expect(fake.ensured).toHaveLength(1);
    });

    // Opening an overlapping dropdown menu hides the native child Webview.
    dom.setOverlays([
      {
        hasAttribute: () => false,
        getAttribute: (name: string) => (name === "role" ? "menu" : null),
        contains: () => false,
        getBoundingClientRect: () => makeRect(700, 60, 200, 240),
      } as unknown as Element,
    ]);
    await vi.waitFor(() => {
      expect(fake.boundsCalls.at(-1)?.bounds.visible).toBe(false);
    });

    // Closing the menu restores the native child Webview immediately.
    dom.setOverlays([]);
    await vi.waitFor(() => {
      expect(fake.boundsCalls.at(-1)?.bounds.visible).toBe(true);
    });

    // Collapsing the sidebar via [inert] hides it; unfolding restores it.
    dom.setInert(true);
    await vi.waitFor(() => {
      expect(fake.boundsCalls.at(-1)?.bounds.visible).toBe(false);
    });
    dom.setInert(false);
    await vi.waitFor(() => {
      expect(fake.boundsCalls.at(-1)?.bounds.visible).toBe(true);
    });

    // Zoom changes update viewport dimensions and CSS bounds.
    dom.triggerZoom(960, 640, makeRect(576, 38, 384, 602));
    await vi.waitFor(() => {
      expect(fake.boundsCalls.at(-1)?.bounds).toMatchObject({
        x: 576,
        y: 38,
        width: 384,
        height: 602,
        viewportWidth: 960,
        viewportHeight: 640,
        visible: true,
      });
    });

    // If Rust evicts the child Webview via LRU while hidden, returning to visibility auto-recreates it.
    dom.setInert(true);
    await vi.waitFor(() => {
      expect(fake.boundsCalls.at(-1)?.bounds.visible).toBe(false);
    });
    fake.emit({ tabId: "s1:tab-sync", kind: "closed" });
    dom.setInert(false);
    await vi.waitFor(() => {
      expect(fake.ensured).toHaveLength(2);
    });

    unmount();
    await page.frame.dispose();
  });

  it("refuses silent local fallback in Tauri when a Remote Peer loopback forward is offline or unsupported", async () => {
    setupDomHarness(makeRect(700, 48, 500, 752));
    const fake = createFakeBridge();
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "stream",
      reason: "peer-unsupported",
      hostName: "Legacy-Peer",
    }));

    const page = createTauriPage(
      {
        tabId: "tab-remote-err",
        initial: undefined,
        persist: vi.fn(),
        openRequested: vi.fn(),
      },
      "web-remote:peer-legacy:tab-remote-err",
      "web-remote:peer-legacy",
      fake.bridge,
      { isLocalOrigin: () => true, resolveForward },
    );

    const unmount = page.presentation.mount("viewport-1");
    page.frame.loadUrl({ kind: "http", url: "http://localhost:5173/app", title: "localhost" });

    await vi.waitFor(() => {
      expect(page.frame.getSnapshot().unavailable).toEqual({
        reason: "peer-unsupported",
        hostName: "Legacy-Peer",
        retriable: false,
        autoRetrying: false,
      });
    });
    expect(page.frame.getSnapshot().loading).toBe(false);
    expect(fake.ensured).toHaveLength(0);
    expect(fake.navigated).toHaveLength(0);

    // forward-failed in Tauri requires manual Retry (no auto-retry timer in native Webview frame).
    resolveForward.mockResolvedValueOnce({
      mode: "stream",
      reason: "forward-failed",
      hostName: "Peer-B",
    });
    page.frame.reload();
    await vi.waitFor(() => {
      expect(page.frame.getSnapshot().unavailable).toEqual({
        reason: "peer-connect-failed",
        hostName: "Peer-B",
        retriable: true,
        autoRetrying: false,
      });
    });
    expect(fake.ensured).toHaveLength(0);

    // Stale native Webview title/URL events from a previously open page must be ignored while unavailable
    // so Retry still targets the failed remote URL.
    fake.emit({
      tabId: "web-remote:peer-legacy:tab-remote-err",
      kind: "state",
      url: "https://stale-previous.example/page-a",
      title: "Stale Page A",
      loading: false,
    });
    expect(page.frame.getSnapshot().target?.url).toBe("http://localhost:5173/app");
    expect(page.frame.getSnapshot().unavailable?.reason).toBe("peer-connect-failed");

    resolveForward.mockResolvedValueOnce({
      mode: "stream",
      reason: "forward-failed",
      hostName: "Peer-B",
    });
    page.frame.reload();
    await vi.waitFor(() => {
      expect(resolveForward).toHaveBeenCalledTimes(3);
    });
    expect(resolveForward.mock.calls[2]?.[1]).toBe("http://localhost:5173/app");

    unmount();
    await page.frame.dispose();
  });
});
