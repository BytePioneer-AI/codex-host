import { afterEach, describe, expect, it, vi } from "vitest";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { SidebarSessionViews } from "@deepseek-ai/dsh-client-ui-sidebar-right/src/client/session-views.ts";
import {
  createBrowserControllers,
  type BrowserPreferences,
} from "../src/client/browser/BrowserController.ts";
import { emptyBrowserFrame, type BrowserFrame } from "../src/client/browser/BrowserFrame.ts";
import { createElectronPage } from "../src/client/electron/pages.ts";
import type { DesktopBrowserBridge, DesktopBrowserLeaseId } from "../src/types.ts";

class FakeWebviewElement extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  className = "";
  connected = false;
  history: string[] = [];
  historyIndex = -1;
  loading = false;
  title = "";

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  remove(): void {
    this.connected = false;
  }

  async loadURL(url: string): Promise<void> {
    this.loading = true;
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(url);
    this.historyIndex = this.history.length - 1;
    this.title = `Title:${url}`;
    this.loading = false;
    this.dispatchEvent(new Event("did-navigate"));
    this.dispatchEvent(new Event("did-stop-loading"));
  }

  getURL(): string {
    return this.history[this.historyIndex] ?? "about:blank";
  }

  getTitle(): string {
    return this.title;
  }

  canGoBack(): boolean {
    return this.historyIndex > 0;
  }

  canGoForward(): boolean {
    return this.historyIndex >= 0 && this.historyIndex < this.history.length - 1;
  }

  clearHistory(): void {
    const current = this.history[this.historyIndex];
    if (current !== undefined) {
      this.history = [current];
      this.historyIndex = 0;
    }
  }

  goBack(): void {
    if (!this.canGoBack()) return;
    this.historyIndex -= 1;
    this.title = `Title:${this.getURL()}`;
    this.dispatchEvent(new Event("did-navigate"));
    this.dispatchEvent(new Event("did-stop-loading"));
  }

  goForward(): void {
    if (!this.canGoForward()) return;
    this.historyIndex += 1;
    this.title = `Title:${this.getURL()}`;
    this.dispatchEvent(new Event("did-navigate"));
    this.dispatchEvent(new Event("did-stop-loading"));
  }

  reload(): void {
    this.dispatchEvent(new Event("did-stop-loading"));
  }

  isLoading(): boolean {
    return this.loading;
  }
}

const DEFAULT_PREFS: BrowserPreferences = {
  searchEngine: () => "bing",
  addressOpening: () => "sidebar",
  openExternal: () => {},
};

const originalDocument = globalThis.document;

afterEach(() => {
  vi.useRealTimers();
  if (originalDocument === undefined) {
    delete (globalThis as { document?: Document }).document;
  } else {
    globalThis.document = originalDocument;
  }
});

describe("Sidebar browser retention across session switches and view eviction", () => {
  it("preserves Electron guest lease, back history, and uncommitted address draft across >2 switches and 60s TTL", async () => {
    vi.useFakeTimers();
    const createdElements: FakeWebviewElement[] = [];
    const viewports = new Map<string, { append: (el: FakeWebviewElement) => void }>();
    viewports.set("viewport-s1", {
      append(el: FakeWebviewElement) {
        el.connected = true;
        // Bootstrap guest fires dom-ready once connected.
        queueMicrotask(() => {
          el.dispatchEvent(new Event("dom-ready"));
        });
      },
    });
    globalThis.document = {
      getElementById: (id: string) => viewports.get(id) ?? null,
      createElement: (tag: string) => {
        if (tag !== "webview") throw new Error(`Unexpected tag: ${tag}`);
        const el = new FakeWebviewElement();
        createdElements.push(el);
        return el;
      },
    } as unknown as Document;

    let leaseSeq = 0;
    const acquired: string[] = [];
    const released: string[] = [];
    let openListener: ((url: string) => void) | undefined;
    const bridge: DesktopBrowserBridge = {
      acquire: vi.fn(async () => {
        const lease = `lease-${++leaseSeq}` as DesktopBrowserLeaseId;
        acquired.push(lease);
        return { lease, partition: "persist:workspace-1" };
      }),
      release: vi.fn(async (lease) => {
        released.push(lease);
      }),
      onOpenRequested: vi.fn((_lease, listener) => {
        openListener = listener;
        return () => {
          if (openListener === listener) openListener = undefined;
        };
      }),
    };

    const releasedSessions: SessionId[] = [];
    const sessions = {
      retain: vi.fn((sessionId: SessionId) => ({
        sessionId,
        ready: Promise.resolve(),
        release: vi.fn(() => {
          releasedSessions.push(sessionId);
        }),
      })),
    } as unknown as ISessions;

    const views = new SidebarSessionViews(sessions, {
      maxInactiveRetained: 2,
      inactiveTtlMs: 60_000,
    });

    const S1 = "session-1" as SessionId;
    const S2 = "session-2" as SessionId;
    const S3 = "session-3" as SessionId;
    const S4 = "session-4" as SessionId;
    const tabId = "browser-tab-1" as TabId;
    const tabLifetime = new AbortController();

    const controllers = createBrowserControllers(
      { replace: vi.fn(), forget: vi.fn() } as never,
      (options) => createElectronPage(options, bridge, async () => "workspace-1"),
      () => !tabLifetime.signal.aborted,
      DEFAULT_PREFS,
    );

    // 1. Open S1 with a pinned Electron browser tab (mirrors pinSessionView: true on Electron).
    views.select(S1);
    const s1View = views.source.getSnapshot().find((item) => item.sessionId === S1)!;
    const unmountViewMount = views.mount(s1View.reference);
    s1View.retainTab(tabId, tabLifetime.signal, { pin: true });
    const openedTabs: Array<Record<string, unknown>> = [];
    const closeTab = vi.fn();
    const unmountBrowser = controllers.mount({
      tabId,
      signal: tabLifetime.signal,
      viewportId: "viewport-s1",
      applicationOrigin: "http://127.0.0.1:4487",
      initial: undefined,
      initialUrl: "https://example.com/page-1",
      openTab: (request) => {
        openedTabs.push(request as Record<string, unknown>);
      },
      closeTab,
    });

    // Wait for guest lease acquisition + dom-ready + initial page-1 load.
    await vi.advanceTimersByTimeAsync(0);
    const state = () => controllers.keyedHooks.browserState(tabId)!.getSnapshot();
    expect(acquired).toEqual(["lease-1"]);
    expect(released).toEqual([]);
    expect(state().frame.target?.url).toBe("https://example.com/page-1");
    expect(state().frame.canGoBack).toBe(false);

    // Popups and guest window.close() propagate to the sidebar tab callbacks.
    openListener?.("https://example.com/popup");
    expect(openedTabs).toEqual([{ url: "https://example.com/popup" }]);
    createdElements[0]!.dispatchEvent(new Event("close"));
    expect(closeTab).toHaveBeenCalledTimes(1);

    // 2. Navigate to page-2 and enter an uncommitted address-bar draft.
    controllers.submitAddress(tabId, "https://example.com/page-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(state().frame.target?.url).toBe("https://example.com/page-2");
    expect(state().frame.canGoBack).toBe(true);

    controllers.setAddressDraft(tabId, "https://draft.example/unsent");
    expect(state().addressDraft).toBe("https://draft.example/unsent");

    // 3. Switch away across >2 background sessions (with non-pinned retained tabs) and wait 60s TTL.
    const holdNonPinned = (sessionId: SessionId) => {
      const snap = views.source.getSnapshot().find((item) => item.sessionId === sessionId)!;
      const ac = new AbortController();
      snap.retainTab("other-tab" as TabId, ac.signal);
      return ac;
    };
    views.select(S2);
    holdNonPinned(S2);
    views.select(S3);
    holdNonPinned(S3);
    views.select(S4);
    holdNonPinned(S4);
    await vi.advanceTimersByTimeAsync(60_000);

    // Non-pinned background views S2 and S3 were evicted; S1 stayed mounted with its Electron guest intact.
    expect(releasedSessions).toEqual([S2, S3]);
    expect(views.source.getSnapshot().map((v) => v.sessionId)).toEqual([S1, S4]);
    expect(acquired).toEqual(["lease-1"]);
    expect(released).toEqual([]);
    expect(createdElements).toHaveLength(1);
    expect(createdElements[0]!.connected).toBe(true);
    expect(state().frame.canGoBack).toBe(true);
    expect(state().addressDraft).toBe("https://draft.example/unsent");

    // 4. Switch back to S1: uncommitted draft and Chromium back history remain intact on lease-1.
    views.select(S1);
    expect(state().addressDraft).toBe("https://draft.example/unsent");
    controllers.goBack(tabId);
    expect(state().frame.target?.url).toBe("https://example.com/page-1");
    expect(state().addressDraft).toBeUndefined();
    expect(acquired).toEqual(["lease-1"]);
    expect(released).toEqual([]);

    // 5. Closing the tab while in background unpins S1 and releases the Electron guest lease cleanly.
    views.select(S4);
    tabLifetime.abort();
    unmountBrowser();
    unmountViewMount();
    await vi.advanceTimersByTimeAsync(0);
    expect(releasedSessions).toEqual([S2, S3, S1]);
    expect(released).toEqual(["lease-1"]);

    views.dispose();
    await controllers.dispose();
  });

  it("preserves uncommitted address-bar draft when a non-pinned React BrowserBody unmounts and remounts", async () => {
    const frameStore = createSnapshotStore(emptyBrowserFrame());
    const mountedViewports: string[] = [];
    const unmountedViewports: string[] = [];
    const fakeFrame: BrowserFrame = {
      getSnapshot: frameStore.getSnapshot,
      subscribe: frameStore.subscribe,
      loadUrl(target) {
        frameStore.set({
          ...frameStore.getSnapshot(),
          target,
          address: "observed",
          loading: false,
          canGoBack: frameStore.getSnapshot().target !== undefined,
        });
      },
      goBack: vi.fn(),
      goForward: vi.fn(),
      reload: vi.fn(),
      dispose: vi.fn(async () => {}),
    };

    const tabId = "tauri-tab-1" as TabId;
    const tabLifetime = new AbortController();
    const controllers = createBrowserControllers(
      { replace: vi.fn(), forget: vi.fn() } as never,
      () => ({
        frame: fakeFrame,
        presentation: {
          mount(viewportId: string) {
            mountedViewports.push(viewportId);
            return () => {
              unmountedViewports.push(viewportId);
            };
          },
          dispose: vi.fn(),
        },
      }),
      () => !tabLifetime.signal.aborted,
      DEFAULT_PREFS,
    );

    // Mount, navigate page-1 -> page-2, and type an uncommitted draft.
    const unmountFirst = controllers.mount({
      tabId,
      signal: tabLifetime.signal,
      viewportId: "viewport-1",
      applicationOrigin: "http://127.0.0.1:4487",
      initial: undefined,
      initialUrl: "https://example.com/page-1",
      openTab: () => {},
    });
    controllers.submitAddress(tabId, "https://example.com/page-2");
    controllers.setAddressDraft(tabId, "https://wip.example/editing");

    const readState = () => controllers.keyedHooks.browserState(tabId)!.getSnapshot();
    expect(readState().frame.canGoBack).toBe(true);
    expect(readState().addressDraft).toBe("https://wip.example/editing");

    // Simulate background LRU/60s React view eviction unmounting BrowserBody, then remounting later.
    unmountFirst();
    expect(unmountedViewports).toEqual(["viewport-1"]);

    const unmountSecond = controllers.mount({
      tabId,
      signal: tabLifetime.signal,
      viewportId: "viewport-2",
      applicationOrigin: "http://127.0.0.1:4487",
      initial: undefined,
      initialUrl: "https://example.com/page-1",
      openTab: () => {},
    });
    expect(mountedViewports).toEqual(["viewport-1", "viewport-2"]);
    expect(readState().addressDraft).toBe("https://wip.example/editing");
    expect(readState().frame.target?.url).toBe("https://example.com/page-2");
    expect(readState().frame.canGoBack).toBe(true);

    // Invalid submission keeps the draft for correction; valid submission clears the draft.
    controllers.setAddressDraft(tabId, "javascript:alert(1)");
    controllers.submitAddress(tabId, "javascript:alert(1)");
    expect(readState().addressFailure).toBeDefined();
    expect(readState().addressDraft).toBe("javascript:alert(1)");

    controllers.submitAddress(tabId, "https://example.com/page-3");
    expect(readState().addressFailure).toBeUndefined();
    expect(readState().addressDraft).toBeUndefined();
    expect(readState().frame.target?.url).toBe("https://example.com/page-3");

    unmountSecond();
    tabLifetime.abort();
    await controllers.dispose();
  });
});
