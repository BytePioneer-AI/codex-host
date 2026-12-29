import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import { createTextStore } from "../src/client/store.ts";
import { createPdfStore } from "../src/client/pdf/store.ts";
import {
  resolvePdfAnchorScrollTop,
  resolvePdfReadingAnchor,
  type PdfPageMetric,
} from "../src/client/pdf/anchor.ts";
import { createZoomStore } from "../src/client/zoom/store.ts";
import {
  answeredNavigationRevision,
  markNavigationAnswered,
  retainDocumentTabs,
} from "../src/client/document/tab-lifetime.ts";
import {
  createScrollRestoreController,
  isScrollportRestoring,
  notifyScrollportLayoutChange,
  registerScrollTargetResolver,
  type MutationObserverLike,
  type ResizeObserverLike,
  type ScrollportLike,
} from "../src/client/scroll-restore.ts";
import {
  createDebouncedStorageWriter,
  flushDirtyViewWriters,
  MAX_PERSISTED_VIEW_TABS,
  pdfStorageKeyForScope,
  readPersistedPdfViews,
  readPersistedScrollViews,
  readPersistedZoomViews,
  resolveStoredScroll,
  scrollStorageKeyForScope,
  writePersistedScrollViews,
  zoomStorageKeyForScope,
  type ViewStorage,
} from "../src/client/view-persistence.ts";
import { fitWidthZoom } from "../src/client/zoom/ZoomViewport.tsx";

function createMemoryStorage(options: { readonly maxBytes?: number } = {}): ViewStorage & {
  readonly dump: () => Record<string, string>;
} {
  const data = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (options.maxBytes !== undefined && value.length > options.maxBytes) {
        throw new Error("QuotaExceededError");
      }
      data.set(key, value);
    },
    removeItem(key: string): void {
      data.delete(key);
    },
    dump() {
      return Object.fromEntries(data.entries());
    },
  };
}

class FakeScrollport implements ScrollportLike {
  private _scrollTop = 0;
  private _scrollLeft = 0;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
  children: Element[] = [];
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  constructor(init: {
    scrollHeight: number;
    scrollWidth?: number;
    clientHeight: number;
    clientWidth: number;
  }) {
    this.scrollHeight = init.scrollHeight;
    this.scrollWidth = init.scrollWidth ?? init.clientWidth;
    this.clientHeight = init.clientHeight;
    this.clientWidth = init.clientWidth;
  }

  get scrollTop(): number {
    return this._scrollTop;
  }

  set scrollTop(value: number) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    this._scrollTop = Math.max(0, Math.min(value, max));
  }

  get scrollLeft(): number {
    return this._scrollLeft;
  }

  set scrollLeft(value: number) {
    const max = Math.max(0, this.scrollWidth - this.clientWidth);
    this._scrollLeft = Math.max(0, Math.min(value, max));
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Partial<KeyboardEvent> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      if (typeof listener === "function") listener(event as Event);
      else listener.handleEvent(event as Event);
    }
  }
}

describe("document preview view-state persistence", () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    vi.useFakeTimers();
    storage = createMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    flushDirtyViewWriters();
    vi.useRealTimers();
    if (originalLocalStorage !== undefined) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it("sanitizes persisted scroll, PDF, and zoom entries and guards contentId changes", () => {
    const key = scrollStorageKeyForScope("session-1");
    storage.setItem(
      key,
      JSON.stringify({
        tab1: { scrollTop: 4200.456, scrollLeft: 120, contentId: "dsh-resource://file/a.pdf" },
        tab2: { scrollTop: 0, scrollLeft: 0 },
        tab3: { scrollTop: -10 },
        tab4: { scrollTop: "bad" },
      }),
    );

    const restored = readPersistedScrollViews(key, storage);
    expect(Object.keys(restored)).toEqual(["tab1"]);
    expect(restored["tab1" as TabId]).toEqual({
      scrollTop: 4200.46,
      scrollLeft: 120,
      contentId: "dsh-resource://file/a.pdf",
    });

    expect(resolveStoredScroll(restored["tab1" as TabId], "dsh-resource://file/a.pdf")).toEqual({
      top: 4200.46,
      left: 120,
    });
    expect(resolveStoredScroll(restored["tab1" as TabId], "dsh-resource://file/b.pdf")).toEqual({
      top: 0,
      left: 0,
    });
  });

  it("enforces bounded LRU eviction and trims oldest entries on quota failure", () => {
    const entries: Record<TabId, { scrollTop: number }> = {};
    for (let i = 1; i <= MAX_PERSISTED_VIEW_TABS + 5; i += 1) {
      entries[`tab${i}` as TabId] = { scrollTop: i * 10 };
    }
    const key = scrollStorageKeyForScope("session-lru");
    writePersistedScrollViews(key, entries, storage);
    const restored = readPersistedScrollViews(key, storage);
    expect(Object.keys(restored)).toHaveLength(MAX_PERSISTED_VIEW_TABS);
    expect(restored["tab1" as TabId]).toBeUndefined();
    expect(restored[`tab${MAX_PERSISTED_VIEW_TABS + 5}` as TabId]).toEqual({
      scrollTop: (MAX_PERSISTED_VIEW_TABS + 5) * 10,
    });

    const tightStorage = createMemoryStorage({ maxBytes: 55 });
    writePersistedScrollViews(
      key,
      {
        ["tab1" as TabId]: { scrollTop: 100 },
        ["tab2" as TabId]: { scrollTop: 200 },
        ["tab3" as TabId]: { scrollTop: 300 },
      },
      tightStorage,
    );
    const trimmed = readPersistedScrollViews(key, tightStorage);
    expect(trimmed["tab3" as TabId]).toEqual({ scrollTop: 300 });
    expect(Object.keys(trimmed).length).toBeLessThan(3);
  });

  it("coalesces debounced writes and flushes immediately via flushDirtyViewWriters", () => {
    let writes = 0;
    const writer = createDebouncedStorageWriter(() => {
      writes += 1;
    }, 150);

    writer.schedule();
    writer.schedule();
    writer.schedule();
    expect(writes).toBe(0);

    flushDirtyViewWriters();
    expect(writes).toBe(1);

    // Already flushed: advancing timer or flushing again does not double-write.
    vi.advanceTimersByTime(500);
    flushDirtyViewWriters();
    expect(writes).toBe(1);

    writer.schedule();
    writer.cancel();
    vi.advanceTimersByTime(500);
    expect(writes).toBe(1);
  });

  it("persists TextStore scroll, PdfStore page/zoom (isolated from Office PDF), and ZoomStore across session eviction", () => {
    const textHandle = createTextStore();
    const pdfHandle = createPdfStore("pdf");
    const officePdfHandle = createPdfStore("office-pdf");
    const zoomHandle = createZoomStore();

    const text1 = textHandle.create("session-a");
    text1.actions.scrolled("tab1" as TabId, 4200, 140, "dsh-resource://file/session/a/paper.pdf");
    const pdf1 = pdfHandle.create("session-a");
    pdf1.actions.page("tab1" as TabId, 10, "dsh-resource://file/session/a/paper.pdf");
    pdf1.actions.zoom(
      "tab1" as TabId,
      { kind: "fixed", scale: 1.5 },
      "dsh-resource://file/session/a/paper.pdf",
    );
    const office1 = officePdfHandle.create("session-a");
    office1.actions.page("tab2" as TabId, 4, "dsh-resource://file/session/a/deck.pptx");
    const zoom1 = zoomHandle.create("session-a");
    zoom1.actions.zoom(
      "tab3" as TabId,
      { kind: "fixed", scale: 2 },
      "dsh-resource://file/session/a/diagram.png",
    );

    // Simulate switching sessions immediately before the 150ms debounce fires.
    flushDirtyViewWriters();

    // Simulate Session A eviction + remount with fresh store instances.
    const text2 = textHandle.create("session-a");
    expect(text2.getSnapshot().byTab).toEqual({});
    expect(text2.getSnapshot().savedScroll["tab1" as TabId]).toEqual({
      scrollTop: 4200,
      scrollLeft: 140,
      contentId: "dsh-resource://file/session/a/paper.pdf",
    });

    const pdf2 = pdfHandle.create("session-a");
    expect(pdf2.getSnapshot().byTab["tab1" as TabId]).toEqual({
      page: 10,
      zoom: { kind: "fixed", scale: 1.5 },
      contentId: "dsh-resource://file/session/a/paper.pdf",
    });

    const office2 = officePdfHandle.create("session-a");
    expect(office2.getSnapshot().byTab["tab2" as TabId]).toEqual({
      page: 4,
      contentId: "dsh-resource://file/session/a/deck.pptx",
    });
    expect(office2.getSnapshot().byTab["tab1" as TabId]).toBeUndefined();

    const zoom2 = zoomHandle.create("session-a");
    expect(zoom2.getSnapshot().byTab["tab3" as TabId]).toEqual({ kind: "fixed", scale: 2 });
    expect(zoom2.getSnapshot().contentIds["tab3" as TabId]).toBe(
      "dsh-resource://file/session/a/diagram.png",
    );

    // Closing a tab purges persisted entries immediately.
    text2.actions.forget("tab1" as TabId);
    pdf2.actions.forget("tab1" as TabId);
    zoom2.actions.forget("tab3" as TabId);
    expect(readPersistedScrollViews(scrollStorageKeyForScope("session-a"), storage)).toEqual({});
    expect(readPersistedPdfViews(pdfStorageKeyForScope("pdf", "session-a"), storage)).toEqual({});
    expect(readPersistedZoomViews(zoomStorageKeyForScope("session-a"), storage)).toEqual({});
    expect(
      readPersistedPdfViews(pdfStorageKeyForScope("office-pdf", "session-a"), storage)[
        "tab2" as TabId
      ]?.page,
    ).toBe(4);
  });

  it("prevents evicted store generations from overwriting newer state on tab close or delayed timers", () => {
    const pdfHandle = createPdfStore("pdf");
    const textHandle = createTextStore();
    const zoomHandle = createZoomStore();

    const pdfGen1 = pdfHandle.create("session-evict");
    pdfGen1.actions.page("tabX" as TabId, 10, "doc-x", 0.4);
    pdfGen1.actions.page("tabY" as TabId, 5, "doc-y", 0.2);
    const textGen1 = textHandle.create("session-evict");
    textGen1.actions.scrolled("tabX" as TabId, 1000, 0, "doc-x");
    textGen1.actions.scrolled("tabY" as TabId, 500, 0, "doc-y");
    const zoomGen1 = zoomHandle.create("session-evict");
    zoomGen1.actions.zoom("tabX" as TabId, { kind: "fixed", scale: 1.5 }, "doc-x");
    zoomGen1.actions.zoom("tabY" as TabId, { kind: "fixed", scale: 1.25 }, "doc-y");
    flushDirtyViewWriters();

    // SessionKeepalive evicts Gen 1 and later creates Gen 2 while Tab X's AbortSignal survives.
    const pdfGen2 = pdfHandle.create("session-evict");
    const textGen2 = textHandle.create("session-evict");
    const zoomGen2 = zoomHandle.create("session-evict");

    // User advances Tab Y in Gen 2 without ever remounting Tab X.
    pdfGen2.actions.page("tabY" as TabId, 30, "doc-y", 0.75);
    textGen2.actions.scrolled("tabY" as TabId, 9200, 0, "doc-y");
    zoomGen2.actions.zoom("tabY" as TabId, { kind: "fixed", scale: 2 }, "doc-y");
    flushDirtyViewWriters();

    // Closing unmounted Tab X fires Gen 1's stale forget callback: must delete ONLY Tab X and
    // preserve Tab Y's new Gen 2 state in both memory and storage.
    pdfGen1.actions.forget("tabX" as TabId);
    textGen1.actions.forget("tabX" as TabId);
    zoomGen1.actions.forget("tabX" as TabId);

    // Delayed writes from Gen 1 must also be ignored.
    pdfGen1.actions.page("tabY" as TabId, 2, "doc-y", 0.1);
    textGen1.actions.scrolled("tabY" as TabId, 100, 0, "doc-y");
    vi.advanceTimersByTime(500);
    flushDirtyViewWriters();

    expect(pdfGen2.getSnapshot().byTab["tabX" as TabId]).toBeUndefined();
    expect(pdfGen2.getSnapshot().byTab["tabY" as TabId]).toEqual({
      page: 30,
      pageOffsetRatio: 0.75,
      contentId: "doc-y",
    });
    expect(readPersistedPdfViews(pdfStorageKeyForScope("pdf", "session-evict"), storage)).toEqual({
      tabY: { page: 30, pageOffsetRatio: 0.75, contentId: "doc-y" },
    });
    expect(readPersistedScrollViews(scrollStorageKeyForScope("session-evict"), storage)).toEqual({
      tabY: { scrollTop: 9200, contentId: "doc-y" },
    });
    expect(readPersistedZoomViews(zoomStorageKeyForScope("session-evict"), storage)).toEqual({
      tabY: { zoom: { kind: "fixed", scale: 2 }, contentId: "doc-y" },
    });
  });

  it("updates retained forget callback on repeated holds for the same AbortSignal", () => {
    const cleanups: (() => void)[] = [];
    const fakeCtx = {
      effect: (cb: () => () => void) => {
        cleanups.push(cb());
      },
    };
    const retain = retainDocumentTabs(fakeCtx as never);
    const controller = new AbortController();
    const calls: string[] = [];

    retain("tab1" as TabId, controller.signal, (id) => calls.push(`gen1:${id}`));
    retain("tab1" as TabId, controller.signal, (id) => calls.push(`gen2:${id}`));
    controller.abort();

    expect(calls).toEqual(["gen2:tab1"]);
    for (const cleanup of cleanups) cleanup();
  });

  it("clears persisted PDF/Zoom defaults immediately, prunes Zoom contentIds on LRU, and does not resurrect after clearPersisted", () => {
    const pdfHandle = createPdfStore("pdf");
    const pdf = pdfHandle.create("session-defaults");
    pdf.actions.page("tab1" as TabId, 5, "doc1", 0.3);
    // Pending debounced write followed by clearPersisted must not resurrect on timer advance.
    pdf.clearPersisted();
    vi.advanceTimersByTime(500);
    expect(
      readPersistedPdfViews(pdfStorageKeyForScope("pdf", "session-defaults"), storage),
    ).toEqual({});

    // Returning PDF back to page 1 / offset 0 / fit-width removes the persisted record immediately.
    pdf.actions.page("tab1" as TabId, 4, "doc1", 0.2);
    flushDirtyViewWriters();
    pdf.actions.page("tab1" as TabId, 1, "doc1", 0);
    expect(pdf.getSnapshot().byTab["tab1" as TabId]).toBeUndefined();
    expect(
      readPersistedPdfViews(pdfStorageKeyForScope("pdf", "session-defaults"), storage),
    ).toEqual({});

    // ZoomStore prunes contentIds when LRU evicts older tabs and clears fit-width defaults.
    const zoomHandle = createZoomStore();
    const zoom = zoomHandle.create("session-defaults");
    for (let i = 1; i <= MAX_PERSISTED_VIEW_TABS + 3; i += 1) {
      zoom.actions.zoom(`z${i}` as TabId, { kind: "fixed", scale: 1.5 }, `img-${i}`);
    }
    expect(Object.keys(zoom.getSnapshot().byTab)).toHaveLength(MAX_PERSISTED_VIEW_TABS);
    expect(Object.keys(zoom.getSnapshot().contentIds)).toHaveLength(MAX_PERSISTED_VIEW_TABS);
    expect(zoom.getSnapshot().contentIds["z1" as TabId]).toBeUndefined();
    zoom.actions.zoom(
      `z${MAX_PERSISTED_VIEW_TABS + 3}` as TabId,
      { kind: "fit-width" },
      `img-${MAX_PERSISTED_VIEW_TABS + 3}`,
    );
    expect(zoom.getSnapshot().byTab[`z${MAX_PERSISTED_VIEW_TABS + 3}` as TabId]).toBeUndefined();
  });

  it("handles hostile localStorage getters without throwing during store creation", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      expect(() => createTextStore().create("session-restricted")).not.toThrow();
      expect(() => createPdfStore("pdf").create("session-restricted")).not.toThrow();
      expect(() => createZoomStore().create("session-restricted")).not.toThrow();
    } finally {
      if (originalDescriptor !== undefined) {
        Object.defineProperty(globalThis, "localStorage", originalDescriptor);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });
});

describe("PDF reading anchor geometry", () => {
  it("resolves reading page deterministically regardless of multi-page viewport or observer order", () => {
    const pages: PdfPageMetric[] = [
      { page: 1, top: 12, height: 1000 },
      { page: 2, top: 1024, height: 600 },
      { page: 3, top: 1636, height: 600 },
    ];
    // Shuffled input order still produces identical anchor.
    expect(resolvePdfReadingAnchor(1324, [pages[2]!, pages[0]!, pages[1]!])).toEqual({
      page: 2,
      offsetRatio: 0.5,
    });
    // Gap between page 1 (ends 1012) and page 2 (starts 1024) anchors cleanly to page 2 top.
    expect(resolvePdfReadingAnchor(1018, pages)).toEqual({ page: 2, offsetRatio: 0 });
    expect(resolvePdfReadingAnchor(0, pages)).toEqual({ page: 1, offsetRatio: 0 });
  });

  it("restores mixed-size PDFs to the exact saved page & intra-page ratio after remount", () => {
    // Original 30-page PDF: Page 1 portrait (1000px), Pages 2..30 landscape (600px, 12px gap).
    const truePages: PdfPageMetric[] = [];
    let y = 12;
    for (let p = 1; p <= 30; p += 1) {
      const h = p === 1 ? 1000 : 600;
      truePages.push({ page: p, top: y, height: h });
      y += h + 12;
    }
    const originalPage20Middle = truePages[19]!.top + 300;
    const savedAnchor = resolvePdfReadingAnchor(originalPage20Middle, truePages)!;
    expect(savedAnchor).toEqual({ page: 20, offsetRatio: 0.5 });

    // On remount, all 30 pages initially use Page 1's 1000px placeholder height.
    const placeholderPages: PdfPageMetric[] = [];
    let py = 12;
    for (let p = 1; p <= 30; p += 1) {
      placeholderPages.push({ page: p, top: py, height: 1000 });
      py += 1012;
    }
    let page20Sized = false;
    let activePages = placeholderPages;

    const node = new FakeScrollport({
      scrollHeight: py + 12,
      clientHeight: 800,
      clientWidth: 600,
    });
    registerScrollTargetResolver(node, (_scrollport, fallback) => {
      const top = resolvePdfAnchorScrollTop(savedAnchor, activePages);
      if (top === undefined) return undefined;
      return { top, left: fallback.left, provisional: !page20Sized };
    });

    const controller = createScrollRestoreController();
    // Stale pixel scrollTop from before remount would have landed on Page 12 instead of Page 20.
    controller.syncStoredTarget({ top: originalPage20Middle, left: 0 });
    controller.attach(node);

    // Phase 1: jumps straight to Page 20's placeholder (NOT Page 12) and stays provisional.
    expect(node.scrollTop).toBe(placeholderPages[19]!.top + 500);
    expect(isScrollportRestoring(node)).toBe(true);

    // Phase 2: Page 20 measures its true 600px landscape height -> re-anchors and settles.
    activePages = placeholderPages.map((m) => (m.page === 20 ? { ...m, height: 600 } : m));
    page20Sized = true;
    notifyScrollportLayoutChange(node);

    expect(node.scrollTop).toBe(placeholderPages[19]!.top + 300);
    expect(isScrollportRestoring(node)).toBe(false);
    registerScrollTargetResolver(node, null);
    controller.dispose();
  });
});

describe("tab navigation revision lifetime", () => {
  it("remembers answered revisions per surviving AbortSignal across store eviction while allowing newer navigations", () => {
    const tabController = new AbortController();
    expect(answeredNavigationRevision(tabController.signal)).toBeUndefined();
    markNavigationAnswered(tabController.signal, 1);
    expect(answeredNavigationRevision(tabController.signal)).toBe(1);
    // Newer navigation on the same tab carries revision 2 !== 1.
    expect(answeredNavigationRevision(tabController.signal)).not.toBe(2);
    markNavigationAnswered(tabController.signal, 2);
    expect(answeredNavigationRevision(tabController.signal)).toBe(2);
  });
});

describe("ScrollRestoreController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setupObservers() {
    let resizeCallback: (() => void) | undefined;
    let mutationCallback: (() => void) | undefined;
    const observed = new Set<Element>();
    const createResizeObserver = (cb: () => void): ResizeObserverLike => {
      resizeCallback = cb;
      return {
        observe: (el) => observed.add(el),
        unobserve: (el) => observed.delete(el),
        disconnect: () => observed.clear(),
      };
    };
    const createMutationObserver = (cb: () => void): MutationObserverLike => {
      mutationCallback = cb;
      return {
        observe: () => {},
        disconnect: () => {},
      };
    };
    return {
      createResizeObserver,
      createMutationObserver,
      triggerResize: () => resizeCallback?.(),
      triggerMutation: () => mutationCallback?.(),
      observed,
    };
  }

  it("restores scrollTop and scrollLeft immediately when content is already tall enough", () => {
    const obs = setupObservers();
    const controller = createScrollRestoreController({
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
    });
    const node = new FakeScrollport({
      scrollHeight: 10_000,
      scrollWidth: 1_500,
      clientHeight: 800,
      clientWidth: 600,
    });

    controller.syncStoredTarget({ top: 4200, left: 180 });
    controller.attach(node);

    expect(node.scrollTop).toBe(4200);
    expect(node.scrollLeft).toBe(180);
    expect(controller.isRestoring()).toBe(false);
    expect(controller.resolveScrollRecord(node)).toEqual({ top: 4200, left: 180 });
    controller.dispose();
  });

  it("retries across async content growth and blocks zero-scroll overwrites until settled", () => {
    const obs = setupObservers();
    let shortCalls = 0;
    const controller = createScrollRestoreController({
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
      onShortContent: () => {
        shortCalls += 1;
      },
    });
    // Simulates PDF fixed zoom or Image loading state where content starts at minimal height.
    const node = new FakeScrollport({
      scrollHeight: 24,
      scrollWidth: 600,
      clientHeight: 800,
      clientWidth: 600,
    });

    controller.syncStoredTarget({ top: 4200, left: 150 });
    controller.attach(node);

    expect(node.scrollTop).toBe(0);
    expect(controller.isRestoring()).toBe(true);
    expect(shortCalls).toBe(1);
    expect(controller.resolveScrollRecord(node)).toBeNull();

    // Intermediate growth (e.g. Page 1 rendered, still shorter than target): must not record partial scroll.
    node.scrollHeight = 1400;
    obs.triggerResize();
    expect(node.scrollTop).toBe(600);
    expect(controller.isRestoring()).toBe(true);
    expect(controller.resolveScrollRecord(node)).toBeNull();

    // Full PDF/image dimensions arrive: lands on exact target and settles.
    node.scrollHeight = 12_000;
    node.scrollWidth = 1_200;
    obs.triggerResize();
    expect(node.scrollTop).toBe(4200);
    expect(node.scrollLeft).toBe(150);
    expect(controller.isRestoring()).toBe(false);

    // Subsequent fit-width switch (no horizontal overflow) + vertical scroll still records cleanly.
    node.scrollWidth = 600;
    node.scrollLeft = 0;
    node.scrollTop = 5100;
    expect(controller.resolveScrollRecord(node)).toEqual({ top: 5100, left: 0 });
    controller.dispose();
  });

  it("restores scrollTop/scrollLeft after display:none hide/show without timing out in background", () => {
    const obs = setupObservers();
    const controller = createScrollRestoreController({
      timeoutMs: 2500,
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
    });
    const node = new FakeScrollport({
      scrollHeight: 10_000,
      scrollWidth: 1_200,
      clientHeight: 800,
      clientWidth: 600,
    });

    controller.attach(node);
    node.scrollTop = 3600;
    node.scrollLeft = 90;
    const rec = controller.resolveScrollRecord(node);
    expect(rec).toEqual({ top: 3600, left: 90 });
    controller.noteRecordedScroll(rec!);

    // Session hidden via display:none: browser zeroes layout box and scroll offsets.
    node.clientWidth = 0;
    node.clientHeight = 0;
    node.scrollTop = 0;
    node.scrollLeft = 0;
    obs.triggerResize();
    expect(controller.resolveScrollRecord(node)).toBeNull();

    // Even after staying hidden far longer than timeoutMs, stored scroll is preserved.
    vi.advanceTimersByTime(60_000);

    // Session becomes active again: layout box returns and controller restores saved position.
    node.clientWidth = 600;
    node.clientHeight = 800;
    obs.triggerResize();
    expect(node.scrollTop).toBe(3600);
    expect(node.scrollLeft).toBe(90);
    expect(controller.isRestoring()).toBe(false);
    controller.dispose();
  });

  it("cancels pending restoration on user interaction or bounded timeout for truncated documents", () => {
    const obs = setupObservers();
    const controller = createScrollRestoreController({
      timeoutMs: 2500,
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
    });
    const node = new FakeScrollport({
      scrollHeight: 1200,
      clientHeight: 800,
      clientWidth: 600,
    });

    controller.syncStoredTarget({ top: 5000, left: 0 });
    controller.attach(node);
    expect(controller.isRestoring()).toBe(true);

    // User wheel cancels pending restore immediately so the UI never fights user scrolling.
    node.dispatch("wheel");
    expect(controller.isRestoring()).toBe(false);
    node.scrollHeight = 10_000;
    node.scrollTop = 100;
    obs.triggerResize();
    expect(node.scrollTop).toBe(100);

    // Explicit restore on a genuinely shorter document times out cleanly instead of hanging,
    // and subsequently allows recording scrolls at the shortened bottom while still blocking
    // transient zero-overflow collapses.
    node.scrollHeight = 1200;
    controller.requestRestore({ top: 5000, left: 0 });
    expect(controller.isRestoring()).toBe(true);
    vi.advanceTimersByTime(2500);
    expect(controller.isRestoring()).toBe(false);
    node.scrollTop = 400;
    expect(controller.resolveScrollRecord(node)).toEqual({ top: 400, left: 0 });
    controller.noteRecordedScroll({ top: 400, left: 0 });
    node.scrollHeight = 400;
    node.scrollTop = 0;
    expect(controller.resolveScrollRecord(node)).toBeNull();
    controller.dispose();
  });

  it("recovers scroll position when content transiently collapses to zero overflow after settle and regrows", () => {
    const obs = setupObservers();
    const controller = createScrollRestoreController({
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
    });
    const node = new FakeScrollport({
      scrollHeight: 8_000,
      clientHeight: 800,
      clientWidth: 600,
    });

    controller.syncStoredTarget({ top: 2300, left: 0 });
    controller.attach(node);
    expect(node.scrollTop).toBe(2300);
    expect(controller.isRestoring()).toBe(false);

    // Content transiently collapses (e.g. image/markdown swap): browser zeroes scrollTop.
    node.scrollHeight = 600;
    node.scrollTop = 0;
    expect(controller.resolveScrollRecord(node)).toBeNull();
    obs.triggerResize();

    // Content regrows: controller automatically restores back to 2300px.
    node.scrollHeight = 8_000;
    obs.triggerResize();
    expect(node.scrollTop).toBe(2300);
    expect(controller.isRestoring()).toBe(false);
    controller.dispose();
  });

  it("keeps manual scroll back to 0 across hide/show and does not resurrect cancelled unreachable restore", () => {
    const obs = setupObservers();
    let allowAuto = true;
    const controller = createScrollRestoreController({
      canAutoRestore: () => allowAuto,
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
    });
    const node = new FakeScrollport({
      scrollHeight: 6_000,
      clientHeight: 800,
      clientWidth: 600,
    });

    // Manual scroll back to 0 must stay at 0 across hide/show.
    controller.syncStoredTarget({ top: 2000, left: 0 });
    controller.attach(node);
    expect(node.scrollTop).toBe(2000);
    node.scrollTop = 0;
    const zeroRec = controller.resolveScrollRecord(node);
    expect(zeroRec).toEqual({ top: 0, left: 0 });
    controller.noteRecordedScroll(zeroRec!);
    node.clientWidth = 0;
    node.clientHeight = 0;
    obs.triggerResize();
    node.clientWidth = 600;
    node.clientHeight = 800;
    obs.triggerResize();
    expect(node.scrollTop).toBe(0);

    // Cancelling an unreachable restore (e.g. opening Find) must NOT resurrect on hide/show.
    node.scrollHeight = 1200;
    controller.requestRestore({ top: 5000, left: 0 });
    expect(controller.isRestoring()).toBe(true);
    node.scrollTop = 300;
    controller.cancelRestore();
    expect(controller.isRestoring()).toBe(false);

    node.clientWidth = 0;
    node.clientHeight = 0;
    node.scrollTop = 0;
    obs.triggerResize();
    node.clientWidth = 600;
    node.clientHeight = 800;
    node.scrollHeight = 10_000;
    obs.triggerResize();
    expect(node.scrollTop).toBe(300);

    // Blocking canAutoRestore prevents hide/show recovery while editing/navigating.
    allowAuto = false;
    controller.noteRecordedScroll({ top: 1800, left: 0 });
    node.clientWidth = 0;
    node.clientHeight = 0;
    node.scrollTop = 0;
    obs.triggerResize();
    node.clientWidth = 600;
    node.clientHeight = 800;
    obs.triggerResize();
    expect(node.scrollTop).toBe(0);
    controller.dispose();
  });

  it("pauses timeout during slow paged loading and enforces an absolute deadline when idle", () => {
    const obs = setupObservers();
    let loading = true;
    let shortCalls = 0;
    const controller = createScrollRestoreController({
      timeoutMs: 2500,
      isContentLoading: () => loading,
      onShortContent: () => {
        shortCalls += 1;
      },
      createResizeObserver: obs.createResizeObserver,
      createMutationObserver: obs.createMutationObserver,
    });
    const node = new FakeScrollport({
      scrollHeight: 1200,
      clientHeight: 800,
      clientWidth: 600,
    });

    controller.syncStoredTarget({ top: 5000, left: 0 });
    controller.attach(node);
    expect(controller.isRestoring()).toBe(true);

    // Slow remote page read takes 6s (> 2.5s timeout): restore must stay armed while loading.
    vi.advanceTimersByTime(6_000);
    expect(controller.isRestoring()).toBe(true);

    // Page arrives (even without ResizeObserver firing): notifyContentProgress advances restore.
    loading = false;
    node.scrollHeight = 7_000;
    controller.notifyContentProgress();
    expect(node.scrollTop).toBe(5000);
    expect(controller.isRestoring()).toBe(false);
    expect(shortCalls).toBeGreaterThanOrEqual(1);

    // When idle (not loading), repeated resizes must NOT extend the 2.5s deadline indefinitely.
    node.scrollHeight = 1200;
    controller.requestRestore({ top: 9000, left: 0 });
    expect(controller.isRestoring()).toBe(true);
    for (let t = 0; t < 4; t += 1) {
      vi.advanceTimersByTime(600);
      obs.triggerResize();
    }
    expect(controller.isRestoring()).toBe(true);
    vi.advanceTimersByTime(200);
    expect(controller.isRestoring()).toBe(false);
    controller.dispose();
  });
});

describe("fitWidthZoom", () => {
  it("keeps zoom at 1 when viewport is hidden (0 width) or intrinsic width is unavailable", () => {
    expect(fitWidthZoom(0, 816, 24)).toBe(1);
    expect(fitWidthZoom(-10, 816, 24)).toBe(1);
    expect(fitWidthZoom(600, undefined, 24)).toBe(1);
    expect(fitWidthZoom(600, 0, 24)).toBe(1);
    expect(fitWidthZoom(600, 816, 24)).toBeCloseTo(576 / 816, 6);
    expect(fitWidthZoom(1000, 816, 24)).toBe(1);
  });
});
