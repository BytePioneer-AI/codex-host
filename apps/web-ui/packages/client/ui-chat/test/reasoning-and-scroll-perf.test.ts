import { describe, expect, it, vi } from "vitest";
import {
  latestCompletedParagraphFirstLine,
  ReasoningSummaryTracker,
} from "../src/client/chat/ReasoningRow.tsx";
import { ChatNavigation } from "../src/client/chat/use-chat-navigation.ts";
import { ChatReading } from "../src/client/chat/use-chat-reading.ts";
import {
  ChatViewport,
  retainWideTableFlowExemption,
  syncFirstVisibleColumnChild,
} from "../src/client/chat/use-chat-viewport.ts";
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
  hasAttribute: (name: string) => boolean;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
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
  const attrs = new Map<string, string>();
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
    hasAttribute: (name) => attrs.has(name),
    setAttribute: (name, value) => {
      attrs.set(name, value);
    },
    removeAttribute: (name) => {
      attrs.delete(name);
    },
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
      const event =
        typeof extra === "object" &&
        extra !== null &&
        Object.getPrototypeOf(extra) !== Object.prototype
          ? (extra as unknown as Event)
          : ({ type, target: el, ...extra } as unknown as Event);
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
          expect(h.list.hasAttribute("data-chat-find-expanded")).toBe(true);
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

describe("ChatView Layer 2 CSS & content-visibility boundaries (#2443)", () => {
  interface MockFlowElement {
    attrs: Map<string, string>;
    firstChild: unknown;
    parentElement: Element | null;
    nextElementSibling: MockFlowElement | null;
    compareDocumentPosition: (other: unknown) => number;
    hasAttribute: (name: string) => boolean;
    setAttribute: (name: string, value: string) => void;
    removeAttribute: (name: string) => void;
  }

  function makeFlowChild(opts: {
    hidden?: boolean;
    empty?: boolean;
    flowKey?: string;
    hasContent?: boolean;
  }): MockFlowElement {
    const attrs = new Map<string, string>();
    if (opts.hidden) attrs.set("hidden", "until-found");
    if (opts.empty) attrs.set("data-chat-empty", "");
    if (opts.flowKey !== undefined) attrs.set("data-chat-flow-key", opts.flowKey);
    const node: MockFlowElement = {
      attrs,
      firstChild: opts.hasContent === false ? null : {},
      parentElement: null,
      nextElementSibling: null,
      compareDocumentPosition: (other) => {
        for (let cur = node.nextElementSibling; cur !== null; cur = cur.nextElementSibling) {
          if (cur === other) return 4;
        }
        return other === node ? 0 : 2;
      },
      hasAttribute: (name) => attrs.has(name),
      setAttribute: (name, value) => {
        attrs.set(name, value);
      },
      removeAttribute: (name) => {
        attrs.delete(name);
      },
    };
    return node;
  }

  function linkColumn(children: MockFlowElement[]): Element {
    const column = { firstElementChild: children[0] ?? null } as unknown as Element;
    for (let i = 0; i < children.length; i += 1) {
      children[i]!.parentElement = column;
      children[i]!.nextElementSibling = children[i + 1] ?? null;
    }
    return column;
  }

  it("marks the first visible column child when leading siblings are hidden or empty and clears when child 0 becomes visible", () => {
    const c0 = makeFlowChild({ hidden: true, flowKey: "n0" });
    const c1 = makeFlowChild({ empty: true, flowKey: "n1" });
    const c2 = makeFlowChild({ flowKey: "n2", hasContent: false });
    const c3 = makeFlowChild({ flowKey: "n3", hasContent: true });
    const c4 = makeFlowChild({ flowKey: "n4", hasContent: true });
    const column = linkColumn([c0, c1, c2, c3, c4]);

    syncFirstVisibleColumnChild(column);
    expect(c0.hasAttribute("data-chat-first-visible")).toBe(false);
    expect(c1.hasAttribute("data-chat-first-visible")).toBe(false);
    expect(c2.hasAttribute("data-chat-first-visible")).toBe(false);
    expect(c3.hasAttribute("data-chat-first-visible")).toBe(true);
    expect(c4.hasAttribute("data-chat-first-visible")).toBe(false);

    // Trailing seat toggling empty/non-empty short-circuits without scanning leading siblings.
    let c0Checks = 0;
    const origC0Has = c0.hasAttribute;
    c0.hasAttribute = (name) => {
      c0Checks += 1;
      return origC0Has(name);
    };
    c4.setAttribute("data-chat-empty", "");
    syncFirstVisibleColumnChild(column, c4 as unknown as Element);
    c4.removeAttribute("data-chat-empty");
    syncFirstVisibleColumnChild(column, c4 as unknown as Element);
    expect(c0Checks).toBe(0);
    expect(c3.hasAttribute("data-chat-first-visible")).toBe(true);

    // Marked row itself becoming empty rescans and advances the marker to c4.
    c3.setAttribute("data-chat-empty", "");
    syncFirstVisibleColumnChild(column, c3 as unknown as Element);
    expect(c3.hasAttribute("data-chat-first-visible")).toBe(false);
    expect(c4.hasAttribute("data-chat-first-visible")).toBe(true);

    // Preceding empty sibling becoming visible moves the marker forward to c1.
    c1.removeAttribute("data-chat-empty");
    syncFirstVisibleColumnChild(column, c1 as unknown as Element);
    expect(c1.hasAttribute("data-chat-first-visible")).toBe(true);
    expect(c4.hasAttribute("data-chat-first-visible")).toBe(false);

    // Leading hidden item becomes visible -> :first-child handles spacing; attribute clears.
    c0.removeAttribute("hidden");
    syncFirstVisibleColumnChild(column, c0 as unknown as Element);
    expect(c0.hasAttribute("data-chat-first-visible")).toBe(false);
    expect(c1.hasAttribute("data-chat-first-visible")).toBe(false);
  });

  it("re-aligns restored semantic anchors after content-visibility: auto neighbors settle, keeps readVisibleTurn exact, and expands on Cmd/Ctrl+F", () => {
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCaf = globalThis.cancelAnimationFrame;
    const originalRo = globalThis.ResizeObserver;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      rafCallbacks.delete(id);
    };
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;
    (globalThis as Record<string, unknown>).document = {};
    const winListeners = new Map<string, Set<EventListener>>();
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: (type: string, fn: EventListener) => {
        let set = winListeners.get(type);
        if (set === undefined) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    try {
      const listAttrs = new Map<string, string>();
      // Simulate 20 rows: off-screen rows above viewport start at 96px placeholder height,
      // while row 10 is the restored semantic target.
      let expandedDrift = 0;
      const rowRectTop = (index: number, scrollTop: number): number => {
        const baseDocTop = index * 96 + (index >= 10 ? expandedDrift : 0);
        return baseDocTop - scrollTop;
      };
      const rows = Array.from({ length: 20 }, (_, i) => ({
        isConnected: true,
        firstElementChild: null,
        dataset: { chatAnchorKey: `row-${i}`, chatNodeKey: `node-${i}`, chatTurn: String(i + 1) },
        getAttribute: (name: string) =>
          name === "data-chat-turn"
            ? String(i + 1)
            : name === "data-chat-anchor-key"
              ? `row-${i}`
              : null,
        hasAttribute: () => false,
        getBoundingClientRect: () => ({
          top: rowRectTop(i, scroller.scrollTop),
          bottom: rowRectTop(i, scroller.scrollTop) + 96,
        }),
      }));
      const rowList = Object.assign(rows, { item: (idx: number) => rows[idx]! });
      const scroller = {
        scrollTop: 0,
        scrollHeight: 4000,
        clientHeight: 600,
        clientWidth: 800,
        isConnected: true,
        style: createStyleMock(),
        hasAttribute: (name: string) => listAttrs.has(name),
        setAttribute: (name: string, value: string) => listAttrs.set(name, value),
        removeAttribute: (name: string) => listAttrs.delete(name),
        closest: () => null,
        querySelector: () => null,
        querySelectorAll: () => rowList,
        contains: () => true,
        getBoundingClientRect: () => ({
          top: 0,
          bottom: 600,
          left: 0,
          right: 800,
          width: 800,
          height: 600,
        }),
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const column = {
        ...scroller,
        firstElementChild: null,
        children: rows,
      };

      const viewport = new ChatViewport();
      viewport.attach(scroller as unknown as HTMLElement, column as unknown as HTMLElement);
      viewport.updateTurns(rows.map((_, i) => ({ turn: i + 1, anchorKey: `node-${i}` })) as never);

      // 1. restore() aligns row-10 to anchorTop = 120.
      const landing = viewport.restore({ anchorKey: "row-10", anchorTop: 120, scrollTop: 0 });
      expect(landing).not.toBeNull();
      expect(scroller.scrollTop).toBe(10 * 96 - 120);

      // Simulate off-screen content-visibility: auto siblings above row-10 expanding by +260px
      // when brought near the viewport, then flush one animation frame.
      expandedDrift = 260;
      const batch = [...rafCallbacks.values()];
      rafCallbacks.clear();
      for (const cb of batch) cb(performance.now());
      expect(scroller.scrollTop).toBe(10 * 96 + 260 - 120);
      expect(rows[10]!.getBoundingClientRect().top).toBe(120);

      // 2. readVisibleTurn() binary search resolves the exact turn near the reading line (top + 96).
      expect(viewport.readVisibleTurn({ top: scroller.scrollTop, floor: 3400, height: 600 })).toBe(
        10,
      );

      // 3. Cmd/Ctrl+F synchronously lifts content-visibility: auto via data-chat-find-expanded.
      expect(listAttrs.has("data-chat-find-expanded")).toBe(false);
      for (const fn of [...(winListeners.get("keydown") ?? [])]) {
        fn({ ctrlKey: true, metaKey: false, altKey: false, key: "f" } as unknown as Event);
      }
      expect(listAttrs.has("data-chat-find-expanded")).toBe(true);

      viewport.detach();
      expect(listAttrs.has("data-chat-find-expanded")).toBe(false);
      expect(winListeners.get("keydown")?.size ?? 0).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCaf;
      globalThis.ResizeObserver = originalRo;
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
    }
  });

  it("keeps ResizeObserver layout widths in clientWidth box model so upward scroll after RO is not snapped back to bottom", () => {
    const raf = createFakeRaf();
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCaf = globalThis.cancelAnimationFrame;
    const originalRo = globalThis.ResizeObserver;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    let roCallback: ResizeObserverCallback | null = null;
    class CapturingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }

    globalThis.requestAnimationFrame = raf.request;
    globalThis.cancelAnimationFrame = raf.cancel;
    globalThis.ResizeObserver = CapturingResizeObserver as unknown as typeof ResizeObserver;
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      // Simulate a padded `.scroll` container: clientWidth = 800 (includes 2*16px padding),
      // while ResizeObserver contentBoxSize/contentRect reports 768 (content box only).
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
        clientWidth: 748,
      });
      const wideTable = { style: createStyleMock() };

      const viewport = new ChatViewport();
      viewport.attach(list as unknown as HTMLElement, column as unknown as HTMLElement);
      const unregisterTable = viewport.registerWideTable(wideTable as unknown as HTMLElement);
      const follow = new ScrollFollow(true, 25);
      let state = { initialized: true, followingTail: true, activeTurn: 10 as number | null };
      const reading = new ChatReading(
        viewport,
        { read: () => null, save: () => {} },
        state,
        (next) => {
          state = next;
        },
        follow,
      );
      let resizeTrueCount = 0;
      viewport.connect({
        scroll: (event) => reading.onScroll(event),
        scrollEnd: () => reading.onScrollEnd(),
        resize: (widthChanged) => {
          if (widthChanged) resizeTrueCount += 1;
          reading.onResize(widthChanged);
        },
        interact: () => {},
        olderIntent: () => {},
        tailSettled: (metrics) => reading.adoptTailFloor(metrics.floor),
      });

      reading.followTail();
      expect(list.scrollTop).toBe(4000);
      expect(wideTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("800px");

      // Fire ResizeObserver reporting content-box width (768) while clientWidth remains 800.
      roCallback?.(
        [
          {
            target: list as unknown as Element,
            contentRect: { width: 768, height: 600 } as DOMRectReadOnly,
            contentBoxSize: [
              { inlineSize: 768, blockSize: 600 },
            ] as unknown as ResizeObserverSize[],
          } as ResizeObserverEntry,
          {
            target: column as unknown as Element,
            contentRect: { width: 748, height: 4600 } as DOMRectReadOnly,
            contentBoxSize: [
              { inlineSize: 748, blockSize: 4600 },
            ] as unknown as ResizeObserverSize[],
          } as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );

      // Wide-table CSS variable must remain padding-box width (800px), not content-box (768px).
      expect(wideTable.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("800px");
      expect(resizeTrueCount).toBe(0);

      // User scrolls upward without changing layout width -> must NOT enter width-resize recovery
      // or snap back to bottom, and must release followingTail cleanly.
      list.scrollTop = 3200;
      list.dispatch("scroll");
      list.dispatch("scrollend");
      expect(resizeTrueCount).toBe(0);
      expect(state.followingTail).toBe(false);
      expect(list.scrollTop).toBe(3200);

      unregisterTable();
      reading.dispose();
      viewport.detach();
    } finally {
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCaf;
      globalThis.ResizeObserver = originalRo;
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
    }
  });

  it("exempts enclosing flow seats with reference-counted data-chat-wide-table while wide tables are mounted", () => {
    const outerSeat = makeFlowChild({ flowKey: "group-1" }) as MockFlowElement & {
      parentElement: Element | null;
      closest: (selector: string) => Element | null;
    };
    const innerSeat = makeFlowChild({ flowKey: "node-1" }) as MockFlowElement & {
      parentElement: Element | null;
      closest: (selector: string) => Element | null;
    };
    outerSeat.parentElement = null;
    outerSeat.closest = (selector: string) =>
      selector === "[data-chat-flow-key]" ? (outerSeat as unknown as Element) : null;
    innerSeat.parentElement = outerSeat as unknown as Element;
    innerSeat.closest = (selector: string) =>
      selector === "[data-chat-flow-key]" ? (innerSeat as unknown as Element) : null;

    const makeTableIn = (seat: Element) => ({
      style: createStyleMock(),
      closest: (selector: string) => (selector === "[data-chat-flow-key]" ? seat : null),
    });

    const viewport = new ChatViewport();
    const tableA = makeTableIn(innerSeat as unknown as Element);
    const tableB = makeTableIn(innerSeat as unknown as Element);

    const releaseA = viewport.registerWideTable(tableA as unknown as HTMLElement);
    expect(innerSeat.hasAttribute("data-chat-wide-table")).toBe(true);
    expect(outerSeat.hasAttribute("data-chat-wide-table")).toBe(true);

    // Second wide table in the same seat keeps the exemption active after the first unmounts.
    const releaseB = retainWideTableFlowExemption(tableB as unknown as HTMLElement);
    releaseA();
    releaseA(); // Idempotent double-release must not underflow.
    expect(innerSeat.hasAttribute("data-chat-wide-table")).toBe(true);
    expect(outerSeat.hasAttribute("data-chat-wide-table")).toBe(true);

    releaseB();
    expect(innerSeat.hasAttribute("data-chat-wide-table")).toBe(false);
    expect(outerSeat.hasAttribute("data-chat-wide-table")).toBe(false);
  });
});

describe("ChatViewport & ChatNavigation mobile upward-scroll prepend stability", () => {
  function setupPrependHarness() {
    let now = 10_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const raf = createFakeRaf();
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCaf = globalThis.cancelAnimationFrame;
    const originalRo = globalThis.ResizeObserver;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    globalThis.requestAnimationFrame = raf.request;
    globalThis.cancelAnimationFrame = raf.cancel;
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    let anchorDocTop = 200;
    const list = createMockScrollElement({
      scrollTop: 100,
      scrollHeight: 2000,
      clientHeight: 600,
      clientWidth: 390,
    });
    const column = createMockScrollElement({
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 600,
      clientWidth: 390,
    });
    const anchorRow = {
      isConnected: true,
      dataset: { chatAnchorKey: "row-anchor", chatNodeKey: "node-anchor" },
      closest: () => null,
      matches: () => false,
      getBoundingClientRect: () =>
        ({
          top: anchorDocTop - list.scrollTop,
          bottom: anchorDocTop - list.scrollTop + 120,
          left: 0,
          right: 390,
          width: 390,
          height: 120,
        }) as DOMRect,
    };
    const rowList = Object.assign([anchorRow], { item: (idx: number) => [anchorRow][idx]! });
    list.contains = (node) => node === anchorRow || node === list;
    list.querySelector = (selector) =>
      selector.includes("data-chat-paging-anchor") ? anchorRow : null;
    list.querySelectorAll = () => rowList;

    const viewport = new ChatViewport();
    viewport.attach(list as unknown as HTMLElement, column as unknown as HTMLElement);
    const follow = new ScrollFollow(false, 25);
    let readingState = { initialized: true, followingTail: false, activeTurn: 5 as number | null };
    const reading = new ChatReading(
      viewport,
      { read: () => null, save: () => {} },
      readingState,
      (next) => {
        readingState = next;
      },
      follow,
    );

    const events = { interactCount: 0, olderIntentCount: 0 };
    viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => reading.onScrollEnd(),
      resize: () => {},
      interact: () => {
        events.interactCount += 1;
      },
      olderIntent: () => {
        events.olderIntentCount += 1;
      },
    });

    const prependPixels = (px: number): void => {
      anchorDocTop += px;
      list.scrollHeight += px;
    };

    const cleanup = (): void => {
      reading.dispose();
      viewport.detach();
      nowSpy.mockRestore();
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCaf;
      globalThis.ResizeObserver = originalRo;
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
    };

    return {
      list,
      anchorRow,
      viewport,
      reading,
      raf,
      events,
      prependPixels,
      advanceMs: (ms: number) => {
        now += ms;
      },
      getAnchorTop: () => anchorRow.getBoundingClientRect().top,
      cleanup,
    };
  }

  it("keeps PrependGuard alive after stopPreserving() across 120Hz dual time+frame window, recovers WebKit overwrites, and allows smooth upward momentum", () => {
    const h = setupPrependHarness();
    try {
      // Simulate tail-hydration prepend followed immediately by stopPreserving().
      h.viewport.beginPreserving();
      expect(h.getAnchorTop()).toBe(100);
      h.prependPixels(2000);
      const landing = h.viewport.preserve(true);
      expect(landing?.metrics.top).toBe(2100);
      expect(h.list.scrollTop).toBe(2100);

      // Releasing paging ownership (tailBatchPrepended / readerSampled) must not kill PrependGuard.
      h.viewport.stopPreserving();
      expect(h.viewport.preserving).toBe(false);

      // Simulate 5 frames on a 120Hz screen (40ms total; older 3-frame guard would already be dead).
      for (let i = 0; i < 5; i += 1) {
        h.advanceMs(8);
        h.raf.flushFrame();
      }
      // WebKit silently overwrites scrollTop back to preTop (100) without firing a scroll event.
      h.list.scrollTop = 100;
      h.advanceMs(8);
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(2100);
      expect(h.getAnchorTop()).toBe(100);

      // Even after 6+ frames, guard remains active until 300ms has elapsed.
      for (let i = 0; i < 6; i += 1) {
        h.advanceMs(10);
        h.raf.flushFrame();
      }
      h.list.scrollTop = 100;
      h.list.dispatch("scroll");
      expect(h.list.scrollTop).toBe(2100);

      // Legitimate continuous upward momentum (150px/frame) must not trigger false snap-back.
      for (const nextTop of [1950, 1800, 1650, 1500, 1350, 1200, 1050]) {
        h.advanceMs(16);
        h.list.scrollTop = nextTop;
        h.list.dispatch("scroll");
        expect(h.list.scrollTop).toBe(nextTop);
      }

      // After both >= 300ms and >= 6 frames have elapsed, guard expires cleanly.
      for (let i = 0; i < 6; i += 1) {
        h.advanceMs(60);
        h.raf.flushFrame();
      }
      h.list.scrollTop = 100;
      h.list.dispatch("scroll");
      expect(h.list.scrollTop).toBe(100);
    } finally {
      h.cleanup();
    }
  });

  it("recovers stale prepend overwrites on upward touchmove, ignores downward touch micro-jitter < 20px, and releases on >= 20px downward drag", () => {
    const h = setupPrependHarness();
    try {
      h.list.scrollTop = 0;
      h.viewport.beginPaging();
      expect(h.viewport.preserving).toBe(true);

      // Upward finger drag followed by 16px cumulative downward thumb jitter must keep paging alive.
      h.list.dispatch("touchstart", { touches: [{ clientY: 400 }] });
      h.list.dispatch("touchmove", { touches: [{ clientY: 420 }] });
      h.list.dispatch("touchmove", { touches: [{ clientY: 412 }] }); // -8px
      h.list.dispatch("touchmove", { touches: [{ clientY: 404 }] }); // -8px (total 16px < 20px)
      expect(h.viewport.preserving).toBe(true);
      expect(h.events.interactCount).toBe(0);

      // Commit prepend (+1800px) and arm PrependGuard.
      h.prependPixels(1800);
      h.viewport.preserve(true);
      expect(h.list.scrollTop).toBe(1800);
      h.viewport.stopPreserving();

      // WebKit overwrites scrollTop back to 0; upward touchmove recovers instead of firing olderIntent.
      h.events.olderIntentCount = 0;
      h.list.scrollTop = 0;
      h.list.dispatch("touchmove", { touches: [{ clientY: 430 }] });
      expect(h.list.scrollTop).toBe(1800);
      expect(h.events.olderIntentCount).toBe(0);

      // Small downward touch tremor (15px < 20px) does not clear PrependGuard.
      h.list.dispatch("touchmove", { touches: [{ clientY: 415 }] });
      h.list.scrollTop = 0;
      h.advanceMs(16);
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(1800);

      // Deliberate downward drag (>= 20px) clears PrependGuard cleanly.
      h.list.dispatch("touchmove", { touches: [{ clientY: 385 }] }); // -30px
      h.list.scrollTop = 0;
      h.advanceMs(16);
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it("preserves in-flight paging anchor across iOS top rubber-band rebound and ResizeObserver inertia coast, and enforces 300ms cooldown + pending sample cleanup", () => {
    const h = setupPrependHarness();
    const loadOlder = vi.fn();
    const sampledSpy = vi.fn();
    const navigation = new ChatNavigation(
      h.viewport,
      h.reading,
      {
        historyReady: true,
        firstSeq: 50,
        hasMore: true,
        loadingOlder: false,
        olderFailed: false,
        loadOlder,
        loadThrough: async () => {},
      },
      () => {},
    );
    const disconnectReading = h.reading.connect((sample) => {
      sampledSpy(sample);
      navigation.readerSampled(sample);
    });

    try {
      h.list.scrollTop = 0;
      navigation.loadEarlier();
      expect(loadOlder).toHaveBeenCalledTimes(1);
      expect(h.viewport.preserving).toBe(true);
      navigation.setInput({
        historyReady: true,
        firstSeq: 50,
        hasMore: true,
        loadingOlder: true,
        olderFailed: false,
        loadOlder,
        loadThrough: async () => {},
      });

      // Simulate iOS top rubber-band overscroll (-40 -> 0 -> +24) while loadOlder is in flight.
      for (const top of [-40, 0, 24]) {
        h.list.scrollTop = top;
        h.list.dispatch("scroll");
      }
      expect(h.viewport.preserving).toBe(true);
      expect(h.reading.pending).toBe(true);

      // Inertia coasts upward (24 -> 4) with unchanged document height before ResizeObserver fires.
      h.list.scrollTop = 4;
      expect(h.viewport.preserve(false)).toBeNull();
      expect(h.viewport.preserving).toBe(true);

      // Older history commits (+1600px): compensates cleanly and clears pending reading sample.
      const preCommitAnchorTop = h.getAnchorTop();
      h.prependPixels(1600);
      navigation.setInput({
        historyReady: true,
        firstSeq: 30,
        hasMore: true,
        loadingOlder: false,
        olderFailed: false,
        loadOlder,
        loadThrough: async () => {},
      });
      expect(navigation.contentCommitted(true)?.metrics.top).toBe(1604);
      expect(h.list.scrollTop).toBe(1604);
      expect(h.getAnchorTop()).toBe(preCommitAnchorTop);
      expect(h.reading.pending).toBe(false);

      // Late scrollend must not emit a stale readerSampled() that drops preserving.
      h.list.dispatch("scrollend");
      expect(sampledSpy).not.toHaveBeenCalled();
      expect(h.viewport.preserving).toBe(true);

      // 2 frames at 120Hz (16ms) must not clear the 300ms anti-cascade autoLoadEarlier cooldown.
      h.advanceMs(8);
      h.raf.flushFrame();
      h.advanceMs(8);
      h.raf.flushFrame();
      h.list.scrollTop = 100;
      navigation.autoLoadEarlier();
      expect(loadOlder).toHaveBeenCalledTimes(1);

      // Once 300ms elapses, autoLoadEarlier can trigger the next page normally.
      h.advanceMs(300);
      navigation.autoLoadEarlier();
      expect(loadOlder).toHaveBeenCalledTimes(2);
    } finally {
      disconnectReading();
      navigation.dispose();
      h.cleanup();
    }
  });

  it("promotes non-following reader near bottom to followingTail when prepend cancels pending sampling, unless tailBounded", () => {
    const h = setupPrependHarness();
    const navigation = new ChatNavigation(
      h.viewport,
      h.reading,
      {
        historyReady: true,
        firstSeq: 50,
        hasMore: true,
        loadingOlder: false,
        olderFailed: false,
        loadOlder: () => {},
        loadThrough: async () => {},
      },
      () => {},
    );
    try {
      // Unbounded tail: reader scrolls down to 20px from floor (within 25px threshold, outside 1px floor lock).
      expect(h.reading.followingTail).toBe(false);
      h.list.scrollTop = h.list.scrollHeight - h.list.clientHeight - 20;
      h.list.dispatch("scroll");
      expect(h.reading.pending).toBe(true);
      expect(h.reading.followingTail).toBe(false);

      // Tail-batch prepend captures anchor right before commit and cancels pending sampling.
      h.viewport.beginPreserving({
        anchorKey: "row-anchor",
        anchorTop: h.getAnchorTop(),
        scrollTop: h.list.scrollTop,
      });
      h.prependPixels(800);
      expect(navigation.contentCommitted(true)?.metrics.top).toBe(h.list.scrollTop);
      expect(h.reading.pending).toBe(false);
      expect(h.reading.followingTail).toBe(true);
      expect(h.viewport.preserving).toBe(false);

      // Bounded tail must stay non-following even when near the temporary bottom edge.
      h.reading.pauseFollowing();
      h.reading.setTailBounded(true);
      h.list.scrollTop = h.list.scrollHeight - h.list.clientHeight - 30;
      h.list.dispatch("scroll");
      h.list.scrollTop = h.list.scrollHeight - h.list.clientHeight - 15;
      h.list.dispatch("scroll");
      h.viewport.beginPreserving({
        anchorKey: "row-anchor",
        anchorTop: h.getAnchorTop(),
        scrollTop: h.list.scrollTop,
      });
      h.prependPixels(400);
      expect(navigation.contentCommitted(true)?.metrics.top).toBe(h.list.scrollTop);
      expect(h.reading.followingTail).toBe(false);
    } finally {
      navigation.dispose();
      h.cleanup();
    }
  });

  it("does not revert explicit Home/PageUp keyboard navigation or brisk upward wheel scrolls during an active PrependGuard", () => {
    const h = setupPrependHarness();
    const originalKeyboardEvent = globalThis.KeyboardEvent;
    const originalWheelEvent = globalThis.WheelEvent;
    class FakeKeyboardEvent {
      readonly type: string;
      readonly key: string;
      readonly shiftKey: boolean;
      readonly target: unknown;
      constructor(type: string, init: { key: string; shiftKey?: boolean; target?: unknown }) {
        this.type = type;
        this.key = init.key;
        this.shiftKey = init.shiftKey ?? false;
        this.target = init.target ?? null;
      }
    }
    class FakeWheelEvent {
      readonly type: string;
      readonly deltaY: number;
      readonly deltaMode: number;
      readonly target: unknown;
      constructor(type: string, init: { deltaY: number; deltaMode?: number; target?: unknown }) {
        this.type = type;
        this.deltaY = init.deltaY;
        this.deltaMode = init.deltaMode ?? 0;
        this.target = init.target ?? null;
      }
    }
    globalThis.KeyboardEvent = FakeKeyboardEvent as unknown as typeof KeyboardEvent;
    globalThis.WheelEvent = FakeWheelEvent as unknown as typeof WheelEvent;
    try {
      // Case 1: Home after tail-hydration prepend + stopPreserving() must stay at top (0).
      h.list.scrollTop = 100;
      h.viewport.beginPreserving();
      h.prependPixels(1000);
      h.viewport.preserve(true);
      h.viewport.stopPreserving();
      expect(h.list.scrollTop).toBe(1100);

      h.list.dispatch(
        "keydown",
        new FakeKeyboardEvent("keydown", { key: "Home", target: h.list }) as unknown as Record<
          string,
          unknown
        >,
      );
      h.list.scrollTop = 0;
      h.list.dispatch("scroll");
      h.advanceMs(16);
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(0);

      // Case 2: PageUp must also release PrependGuard rather than snapping back.
      h.list.scrollTop = 200;
      h.viewport.beginPreserving();
      h.prependPixels(1000);
      h.viewport.preserve(true);
      h.viewport.stopPreserving();
      expect(h.list.scrollTop).toBe(1200);

      h.list.dispatch(
        "keydown",
        new FakeKeyboardEvent("keydown", { key: "PageUp", target: h.list }) as unknown as Record<
          string,
          unknown
        >,
      );
      h.list.scrollTop = 500;
      h.list.dispatch("scroll");
      h.advanceMs(16);
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(500);

      // Case 3: Brisk upward wheel flick after a small prepend (100px) must not snap back.
      h.list.scrollTop = 500;
      h.viewport.beginPreserving();
      h.prependPixels(100);
      h.viewport.preserve(true);
      h.viewport.stopPreserving();
      expect(h.list.scrollTop).toBe(600);

      h.list.dispatch(
        "wheel",
        new FakeWheelEvent("wheel", { deltaY: -250, target: h.list }) as unknown as Record<
          string,
          unknown
        >,
      );
      h.list.scrollTop = 350;
      h.list.dispatch("scroll");
      h.advanceMs(16);
      h.raf.flushFrame();
      expect(h.list.scrollTop).toBe(350);
    } finally {
      globalThis.KeyboardEvent = originalKeyboardEvent;
      globalThis.WheelEvent = originalWheelEvent;
      h.cleanup();
    }
  });
});
