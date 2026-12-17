import { describe, expect, it, vi } from "vitest";
import {
  latestCompletedParagraphFirstLine,
  ReasoningSummaryTracker,
} from "../src/client/chat/ReasoningRow.tsx";
import { ChatReading } from "../src/client/chat/use-chat-reading.ts";
import { ChatViewport } from "../src/client/chat/use-chat-viewport.ts";
import { ScrollFollow } from "../src/client/chat/use-scroll-follow.ts";

/** Reference full-scan regex implementation for equivalence verification. */
function referenceLatestCompletedParagraphFirstLine(text: string): string {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd =
      nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

describe("ReasoningSummaryTracker O(1)-per-chunk collapsed reasoning preview", () => {
  it("matches the reference regex behavior across edge cases including CRLF, blank lines, and split chunks", () => {
    const samples = [
      "",
      "incomplete line without newline",
      "   \nhello\n",
      "\n\nhello\n",
      "   \n   \nhello\n",
      "First heading\nbody line 1\n\nSecond heading\nbody line 2",
      "First heading\r\nbody line\r\n   \t \r\n\r\nThird heading\r\nstill typing",
      "First\n\nSecond incomplete",
      "First\n\nSecond\n\n   \n   \nFourth heading\nline2\n\n",
      " \r\r\nnot blank separator\nnext\n",
    ];

    for (const sample of samples) {
      const expected = referenceLatestCompletedParagraphFirstLine(sample);
      expect(latestCompletedParagraphFirstLine(sample)).toBe(expected);

      // Feed incrementally 1-3 characters at a time (including splitting \r and \n).
      const tracker = new ReasoningSummaryTracker();
      for (let i = 1; i <= sample.length; i += 1) {
        const prefix = sample.slice(0, i);
        expect(tracker.update(prefix)).toBe(referenceLatestCompletedParagraphFirstLine(prefix));
      }
    }

    // Replacing text with a shorter or edited string resets cleanly.
    const tracker = new ReasoningSummaryTracker();
    expect(tracker.update("Alpha\nbody\n\nBeta\nline")).toBe("Beta");
    expect(tracker.update("Gamma\nline")).toBe("Gamma");
  });

  it("handles a 100 KB incremental reasoning stream in O(N) without quadratic rescanning", () => {
    // 1. Multi-paragraph 100 KB stream delivered in 50-byte chunks (~2,000 chunks).
    const paragraphs: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      paragraphs.push(`**Step ${i}**: inspecting module boundary\n${"detail text ".repeat(18)}\n`);
    }
    const fullText = paragraphs.join("\n");
    expect(fullText.length).toBeGreaterThan(100_000);

    const tracker = new ReasoningSummaryTracker();
    const startMs = performance.now();
    let lastSummary = "";
    const chunkSize = 50;
    for (let end = chunkSize; end < fullText.length; end += chunkSize) {
      lastSummary = tracker.update(fullText.slice(0, end));
    }
    lastSummary = tracker.update(fullText);
    const elapsedMs = performance.now() - startMs;

    expect(lastSummary).toBe("**Step 399**: inspecting module boundary");
    // Total scanned characters must be linear O(N), not O(N^2) (~100,000,000).
    expect(tracker.scannedChars).toBeLessThanOrEqual(fullText.length + 4_096);
    expect(elapsedMs).toBeLessThan(250);

    // 2. Worst-case 100 KB single line with ZERO newlines until the very end.
    const singleLine = `${"a".repeat(100_000)}\n`;
    const singleLineTracker = new ReasoningSummaryTracker();
    for (let end = chunkSize; end < singleLine.length; end += chunkSize) {
      expect(singleLineTracker.update(singleLine.slice(0, end))).toBe("");
    }
    expect(singleLineTracker.update(singleLine)).toBe("a".repeat(100_000));
    expect(singleLineTracker.scannedChars).toBeLessThanOrEqual(singleLine.length + 64);
  });
});

function createStyleMock() {
  const properties = new Map<string, string>();
  return {
    getPropertyValue: (name: string) => properties.get(name) ?? "",
    setProperty: (name: string, value: string) => {
      properties.set(name, value);
    },
    removeProperty: (name: string) => {
      properties.delete(name);
    },
  };
}

function createElementMock(initialWidth: number) {
  let width = initialWidth;
  return {
    get clientWidth() {
      return width;
    },
    setWidth(next: number) {
      width = next;
    },
    style: createStyleMock(),
    closest: () => null,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

describe("ChatViewport scoped wide-table viewport width publishing", () => {
  it("publishes --dsh-chat-viewport-width only to registered wide tables across mount, resize, unregister, and detach", () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      const list = createElementMock(1309);
      const column = createElementMock(920);
      const preMountedTable = createElementMock(0);
      const lateMountedTable = createElementMock(0);

      const viewport = new ChatViewport();
      const unregisterPre = viewport.registerWideTable(preMountedTable as unknown as HTMLElement);
      expect(preMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");

      viewport.attach(list as unknown as HTMLElement, column as unknown as HTMLElement);
      expect(list.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");
      expect(preMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1309px");

      const unregisterLate = viewport.registerWideTable(lateMountedTable as unknown as HTMLElement);
      expect(lateMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1309px");

      list.setWidth(1269);
      resizeCallback?.([], {} as ResizeObserver);
      expect(list.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");
      expect(preMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1269px");
      expect(lateMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1269px");

      unregisterPre();
      expect(preMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");

      list.setWidth(1229);
      resizeCallback?.([], {} as ResizeObserver);
      expect(preMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");
      expect(lateMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1229px");

      viewport.detach();
      expect(lateMountedTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");
      unregisterLate();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });
});

interface MockScrollElement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  clientWidth: number;
  isConnected: boolean;
  dataset: Record<string, string | undefined>;
  style: ReturnType<typeof createStyleMock>;
  scrollToCalls: Array<{ top: number; behavior: ScrollBehavior | undefined }>;
  scrollTo: (options: { top: number; behavior?: ScrollBehavior }) => void;
  closest: (selector: string) => unknown;
  querySelector: (selector: string) => unknown;
  querySelectorAll: (selector: string) => unknown[];
  contains: (node: unknown) => boolean;
  getBoundingClientRect: () => DOMRect;
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
  dispatch: (type: string, event?: Partial<Event> & Record<string, unknown>) => void;
}

function createMockScrollElement(initial: {
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  clientWidth?: number;
}): MockScrollElement {
  const listeners = new Map<string, Set<EventListener>>();
  const scrollToCalls: Array<{ top: number; behavior: ScrollBehavior | undefined }> = [];
  const el: MockScrollElement = {
    scrollTop: initial.scrollTop ?? 0,
    scrollHeight: initial.scrollHeight ?? 2000,
    clientHeight: initial.clientHeight ?? 600,
    clientWidth: initial.clientWidth ?? 800,
    isConnected: true,
    dataset: {},
    style: createStyleMock(),
    scrollToCalls,
    scrollTo(options) {
      scrollToCalls.push({ top: options.top, behavior: options.behavior });
      if (options.behavior === "instant") {
        el.scrollTop = options.top;
      }
    },
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    getBoundingClientRect: () =>
      ({
        top: 0,
        bottom: el.clientHeight,
        left: 0,
        right: el.clientWidth,
        width: el.clientWidth,
        height: el.clientHeight,
      }) as DOMRect,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type, extra = {}) {
      const event = { type, target: el, ...extra } as unknown as Event;
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
  };
  return el;
}

function createFakeRaf() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const request = (cb: FrameRequestCallback): number => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  };
  const cancel = (id: number): void => {
    callbacks.delete(id);
  };
  const flushFrame = (): number => {
    const batch = [...callbacks.entries()];
    callbacks.clear();
    for (const [, cb] of batch) {
      cb(performance.now());
    }
    return batch.length;
  };
  return { request, cancel, flushFrame };
}

describe("ScrollFollow in-flight floor growth & motion semantics (#2444)", () => {
  it("throttles repeated smooth retargets during rapid streaming, retargets after cooldown or near arrival, and keeps instant/reduced-motion semantics", () => {
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const originalMatchMedia = globalThis.matchMedia;
    let reducedMotion = false;
    let mediaChangeListener: ((event: MediaQueryListEvent) => void) | null = null;
    globalThis.matchMedia = (() => ({
      get matches() {
        return reducedMotion;
      },
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        mediaChangeListener = cb;
      },
    })) as unknown as typeof matchMedia;

    try {
      const el = createMockScrollElement({ scrollTop: 0, scrollHeight: 2000, clientHeight: 600 });
      const follow = new ScrollFollow(true, 25);

      // Initial smooth launch targets current floor (1400).
      follow.toBottom(el as unknown as HTMLElement, { top: 0, floor: 1400, height: 600 }, "smooth");
      expect(el.scrollToCalls).toEqual([{ top: 1400, behavior: "smooth" }]);

      // Rapid streaming growth within cooldown (< 180ms) does not spam smooth scrollTo.
      now += 50;
      follow.toBottom(
        el as unknown as HTMLElement,
        { top: 400, floor: 1600, height: 600 },
        "smooth",
      );
      expect(el.scrollToCalls).toHaveLength(1);

      // Once cooldown elapses, retargets cleanly to the higher floor.
      now += 150;
      follow.toBottom(
        el as unknown as HTMLElement,
        { top: 800, floor: 1850, height: 600 },
        "smooth",
      );
      expect(el.scrollToCalls).toHaveLength(2);
      expect(el.scrollToCalls[1]).toEqual({ top: 1850, behavior: "smooth" });

      // Near arrival at current target retargets immediately even inside cooldown.
      now += 20;
      follow.toBottom(
        el as unknown as HTMLElement,
        { top: 1835, floor: 2100, height: 600 },
        "smooth",
      );
      expect(el.scrollToCalls).toHaveLength(3);
      expect(el.scrollToCalls[2]).toEqual({ top: 2100, behavior: "smooth" });

      // Explicit "instant" still jumps immediately.
      const landed = follow.toBottom(
        el as unknown as HTMLElement,
        { top: 1835, floor: 2200, height: 600 },
        "instant",
      );
      expect(landed.top).toBe(2200);
      expect(el.scrollTop).toBe(2200);

      // Reduced motion keeps instant jump semantics even for "smooth" requests.
      reducedMotion = true;
      mediaChangeListener?.({ matches: true } as MediaQueryListEvent);
      el.scrollTop = 100;
      el.scrollToCalls.length = 0;
      const reducedLanding = follow.toBottom(
        el as unknown as HTMLElement,
        { top: 100, floor: 2400, height: 600 },
        "smooth",
      );
      expect(reducedLanding.top).toBe(2400);
      expect(el.scrollTop).toBe(2400);
      expect(el.scrollToCalls).toHaveLength(0);
    } finally {
      reducedMotion = false;
      mediaChangeListener?.({ matches: false } as MediaQueryListEvent);
      nowSpy.mockRestore();
      globalThis.matchMedia = originalMatchMedia;
    }
  });
});

describe("ChatViewport bottom-settle & edge cases (#2444)", () => {
  function setupViewportHarness() {
    const raf = createFakeRaf();
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCaf = globalThis.cancelAnimationFrame;
    const originalRo = globalThis.ResizeObserver;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const windowListeners = new Map<string, Set<EventListener>>();

    globalThis.requestAnimationFrame = raf.request;
    globalThis.cancelAnimationFrame = raf.cancel;
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener(type: string, listener: EventListener) {
        let set = windowListeners.get(type);
        if (set === undefined) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        windowListeners.get(type)?.delete(listener);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        for (const listener of [...(windowListeners.get(type) ?? [])]) {
          listener({ type, ...event } as unknown as Event);
        }
      },
    };

    const list = createMockScrollElement({
      scrollTop: 0,
      scrollHeight: 4600,
      clientHeight: 600,
      clientWidth: 800,
    });
    const column = createMockScrollElement({
      scrollTop: 0,
      scrollHeight: 4600,
      clientHeight: 600,
      clientWidth: 800,
    });
    const viewport = new ChatViewport();
    viewport.attach(list as unknown as HTMLElement, column as unknown as HTMLElement);
    const follow = new ScrollFollow(true, 25);
    let savedPosition: unknown = null;
    let state = { initialized: true, followingTail: true, activeTurn: 10 as number | null };
    const reading = new ChatReading(
      viewport,
      {
        read: () => savedPosition as never,
        save: (pos) => {
          savedPosition = pos;
        },
      },
      state,
      (next) => {
        state = next;
      },
      follow,
    );
    viewport.connect({
      scroll: (event) => reading.onScroll(event),
      scrollEnd: () => reading.onScrollEnd(),
      resize: (widthChanged) => reading.onResize(widthChanged),
      interact: () => {},
      olderIntent: () => {},
      tailSettled: (metrics) => reading.adoptTailFloor(metrics.floor),
    });

    const cleanup = () => {
      reading.dispose();
      viewport.detach();
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCaf;
      globalThis.ResizeObserver = originalRo;
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
    };

    return {
      raf,
      list,
      column,
      viewport,
      follow,
      reading,
      getState: () => state,
      dispatchWindow: (type: string, event?: Record<string, unknown>) =>
        (
          globalThis.window as unknown as {
            dispatch: (t: string, e?: Record<string, unknown>) => void;
          }
        ).dispatch(type, event),
      cleanup,
    };
  }

  it("keeps followingTail and lands at 100% floor across async height growth and passive overflow-anchor shifts", () => {
    const h = setupViewportHarness();
    try {
      h.reading.followTail();
      expect(h.list.scrollTop).toBe(4000);
      expect(h.getState().followingTail).toBe(true);

      // Async content expands floor from 4000 -> 4500 and overflow-anchor shifts scrollTop to 4250.
      h.list.scrollHeight = 5100;
      h.list.scrollTop = 4250;
      const scroll = h.viewport.readScroll();
      expect(scroll?.movedByReader).toBe(false);
      expect(scroll?.towardStart).toBe(false);
      h.list.dispatch("scroll");
      expect(h.list.scrollTop).toBe(4500);
      expect(h.getState().followingTail).toBe(true);

      // Further late image/code-block growth settled on next animation frame.
      h.list.scrollHeight = 5400;
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(4800);
      expect(h.getState().followingTail).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("cancels settle guard and releases followingTail on native scrollbar drag held beyond 800ms", () => {
    let now = 5000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const h = setupViewportHarness();
    try {
      h.reading.followTail();
      expect(h.list.scrollTop).toBe(4000);

      // User grabs native scrollbar thumb directly on scroller.
      h.list.dispatch("pointerdown");

      // Hold scrollbar thumb longer than READER_INTENT_LEASE_MS (800ms), then drag upward while floor grows.
      now += 1500;
      h.list.scrollHeight = 5000; // floor 4000 -> 4400
      h.list.scrollTop = 3600;
      const scroll = h.viewport.readScroll();
      expect(scroll?.movedByReader).toBe(true);
      expect(scroll?.towardStart).toBe(true);
      h.list.dispatch("scroll");
      h.list.dispatch("scrollend");

      // Flushing animation frames must never pull the user back to the bottom.
      h.raf.flushFrame();
      expect(h.getState().followingTail).toBe(false);
      expect(h.list.scrollTop).toBe(3600);

      // Releasing drag via pointermove with buttons === 0 cleans up active drag state.
      h.dispatchWindow("pointermove", { buttons: 0 });
      now += 1000;
      h.list.scrollHeight = 5200;
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(3600);
    } finally {
      nowSpy.mockRestore();
      h.cleanup();
    }
  });

  it.each([
    "beforematch",
    "restore",
    "scrollToTurn",
    "scrollToResponseAnnotation",
    "pauseFollowing",
  ] as const)(
    "immediately clears tail settle guard on %s without pulling back to bottom",
    (entry) => {
      const h = setupViewportHarness();
      try {
        h.reading.followTail();
        expect(h.list.scrollTop).toBe(4000);

        if (entry === "beforematch") {
          h.list.dispatch("beforematch");
        } else if (entry === "restore") {
          h.viewport.restore({ anchorKey: "missing", anchorTop: 0, scrollTop: 1200 }, false);
        } else if (entry === "scrollToTurn") {
          h.viewport.scrollToTurn(1);
        } else if (entry === "scrollToResponseAnnotation") {
          h.viewport.scrollToResponseAnnotation({
            id: "a1",
            text: "quote",
            comment: "note",
            anchor: undefined,
          } as never);
        } else if (entry === "pauseFollowing") {
          h.reading.pauseFollowing();
        }

        // Even if floor grows afterwards, flushing animation frames must not pull back to bottom.
        h.list.scrollTop = 1200;
        h.list.scrollHeight = 5600;
        h.raf.flushFrame();
        h.raf.flushFrame();
        expect(h.list.scrollTop).toBe(1200);
      } finally {
        h.cleanup();
      }
    },
  );

  it("cancels settle guard on horizontal resize and never overrides widthResizeLock or upward scroll", () => {
    const h = setupViewportHarness();
    try {
      h.reading.followTail();
      expect(h.list.scrollTop).toBe(4000);

      // Simulate horizontal resize while user is not following tail; settle guard must yield.
      h.reading.pauseFollowing();
      h.reading.followTail();
      h.list.clientWidth = 640;
      h.column.clientWidth = 640;
      // Pause tail before width-resize scroll arrives so resize does not re-pin to tail.
      h.reading.pauseFollowing();
      h.list.scrollTop = 3200;
      h.list.dispatch("scroll");
      h.list.scrollHeight = 5500;
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(3200);

      // Verify widthResizeLock itself suppresses tail settle arming.
      h.reading.pauseFollowing();
      h.viewport.alignAnchor({ anchorKey: "turn-1", anchorTop: 120, scrollTop: 1800 });
      expect(h.viewport.hasActiveWidthResizeLock()).toBe(true);
      h.list.scrollTop = 1800;
      h.list.scrollHeight = 5900;
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(1800);
      h.viewport.clearWidthResizeLock();

      // Even when followTail was armed immediately before an explicit upward scroll (without intent),
      // settle guard detects upward movement and yields without pulling back down.
      h.reading.followTail();
      expect(h.list.scrollTop).toBe(5300);
      h.list.scrollTop = 2400;
      h.list.scrollHeight = 6200;
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(2400);
    } finally {
      h.cleanup();
    }
  });
});
