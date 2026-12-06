// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatNavigation } from "../src/client/chat/use-chat-navigation.ts";
import {
  ChatReading,
  type ChatReadingState,
  type ReadingSample,
} from "../src/client/chat/use-chat-reading.ts";
import { ChatViewport } from "../src/client/chat/use-chat-viewport.ts";
import { ScrollFollow } from "../src/client/chat/use-scroll-follow.ts";
import type { ChatScrollPosition } from "../src/client/contract/slots.ts";

interface MockScrollerDom {
  readonly scroller: HTMLDivElement;
  readonly list: HTMLDivElement;
  readonly column: HTMLDivElement;
  readonly rows: HTMLDivElement[];
  readonly composerSeat: HTMLDivElement;
  readonly composerEditor: HTMLDivElement;
  getScrollTop: () => number;
  setScrollTop: (value: number) => void;
  setRowTopOffset: (delta: number) => void;
  setScrollHeight: (value: number) => void;
  cleanup: () => void;
}

function createMockScrollerDom(rowCount = 5): MockScrollerDom {
  const scroller = document.createElement("div");
  scroller.setAttribute("data-conversation-scroll", "");
  const list = document.createElement("div");
  const column = document.createElement("div");
  const composerSeat = document.createElement("div");
  composerSeat.setAttribute("data-composer-seat", "");
  const composerEditor = document.createElement("div");
  composerEditor.setAttribute("contenteditable", "true");
  composerSeat.append(composerEditor);
  list.append(column);
  scroller.append(list, composerSeat);
  document.body.append(scroller);

  let scrollTop = 200;
  let scrollHeight = 2000;
  const clientHeight = 600;
  let prependOffset = 0;

  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      const floor = Math.max(0, scrollHeight - clientHeight);
      scrollTop = Math.max(0, Math.min(floor, value));
    },
  });
  Object.defineProperty(scroller, "getBoundingClientRect", {
    configurable: true,
    value: () =>
      ({
        top: 0,
        bottom: clientHeight,
        left: 0,
        right: 800,
        width: 800,
        height: clientHeight,
      }) as DOMRect,
  });
  Object.defineProperty(list, "clientWidth", {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(list, "getBoundingClientRect", {
    configurable: true,
    value: () =>
      ({
        top: -scrollTop,
        bottom: scrollHeight - scrollTop,
        left: 0,
        right: 800,
        width: 800,
        height: scrollHeight,
      }) as DOMRect,
  });

  // Composer editor at bottom/top edge (non-overflowing single line)
  Object.defineProperty(composerEditor, "clientHeight", { configurable: true, value: 40 });
  Object.defineProperty(composerEditor, "scrollHeight", { configurable: true, value: 40 });
  Object.defineProperty(composerEditor, "scrollTop", { configurable: true, value: 0 });

  const rows: HTMLDivElement[] = [];
  for (let i = 0; i < rowCount; i += 1) {
    const row = document.createElement("div");
    row.setAttribute("data-chat-flow-key", `node-${i}`);
    row.setAttribute("data-chat-anchor-key", `node-${i}`);
    row.setAttribute("data-chat-node-key", `node-${i}`);
    row.setAttribute("data-chat-paging-anchor", "");
    row.setAttribute("data-chat-turn", String(i + 1));
    row.textContent = `Row ${i}`;
    const docTop = 100 + i * 200;
    Object.defineProperty(row, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const top = docTop + prependOffset - scrollTop;
        return {
          top,
          bottom: top + 160,
          left: 0,
          right: 800,
          width: 800,
          height: 160,
        } as DOMRect;
      },
    });
    column.append(row);
    rows.push(row);
  }

  return {
    scroller,
    list,
    column,
    rows,
    composerSeat,
    composerEditor,
    getScrollTop: () => scrollTop,
    setScrollTop: (value: number) => {
      scrollTop = value;
    },
    setRowTopOffset: (delta: number) => {
      prependOffset += delta;
      scrollHeight += delta;
    },
    setScrollHeight: (value: number) => {
      scrollHeight = value;
    },
    cleanup: () => {
      scroller.remove();
    },
  };
}

describe("chat scroll paging anchor, wheel intent, and reading sample latching", () => {
  let dom: MockScrollerDom;
  let originalRO: typeof ResizeObserver;
  let roCallbacks: Array<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    roCallbacks = [];
    originalRO = globalThis.ResizeObserver;
    class MockResizeObserver implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        roCallbacks.push(() => callback([], this));
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    dom = createMockScrollerDom(6);
  });

  afterEach(() => {
    dom.cleanup();
    globalThis.ResizeObserver = originalRO;
    vi.useRealTimers();
  });

  it("never reverts user downward scroll when a ResizeObserver fires while a paging anchor is retained, yet preserves pure prepend anchoring", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    try {
      // Initial acknowledged position at scrollTop = 200; row-0 is at docTop = 100 -> viewport top = -100.
      viewport.acknowledge({ top: 200, floor: 1400, height: 600 });
      viewport.beginPaging();
      expect(viewport.preserving).toBe(true);

      // Pure prepend: 400px of older rows inserted above row-0 while scrollTop stays 200.
      dom.setRowTopOffset(400);
      const prependLanding = viewport.preserve();
      expect(prependLanding).not.toBeNull();
      expect(dom.getScrollTop()).toBe(600);
      expect(viewport.preserving).toBe(true);

      // Now reader scrolls down from 600 -> 880 BEFORE onScroll/onIntent runs, and a resize hits preserve().
      dom.setScrollTop(880);
      const reverted = viewport.preserve();
      expect(reverted).toBeNull();
      expect(dom.getScrollTop()).toBe(880);
      expect(viewport.preserving).toBe(false);
      // observation.top was NOT clobbered to 600/880, so subsequent readScroll still sees movedByReader=true.
      expect(viewport.readScroll()?.movedByReader).toBe(true);
    } finally {
      viewport.detach();
    }
  });

  it("releases a retained paging anchor on downward wheel over the composer seat when editor is at its scroll edge", () => {
    const viewport = new ChatViewport();
    const interact = vi.fn();
    viewport.attach(dom.list, dom.column);
    const disconnect = viewport.connect({
      scroll: () => {},
      scrollEnd: () => {},
      resize: () => {},
      interact,
      olderIntent: () => {},
    });
    try {
      viewport.acknowledge({ top: 200, floor: 1400, height: 600 });
      viewport.beginPaging();
      expect(viewport.preserving).toBe(true);

      // Wheel down on composer editor at its bottom edge (which view-binding forwards to scroller).
      dom.composerEditor.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 160, bubbles: true, cancelable: true }),
      );
      expect(viewport.preserving).toBe(false);
      expect(interact).toHaveBeenCalledTimes(1);

      // Non-wheel keydown inside composer still does NOT cancel paging.
      viewport.beginPaging();
      expect(viewport.preserving).toBe(true);
      dom.composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      expect(viewport.preserving).toBe(true);
    } finally {
      disconnect();
      viewport.detach();
    }
  });

  it("latches movedByReader across a ChatReading sampling window even if a later event brings scrollTop back near baseline", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (pos: ChatScrollPosition | null) => {
        saved = pos;
      },
    };
    const follow = new ScrollFollow(false, 25);
    let state: ChatReadingState = { initialized: true, followingTail: false, activeTurn: 1 };
    const reading = new ChatReading(
      viewport,
      store,
      state,
      (next) => {
        state = next;
      },
      follow,
    );
    const samples: ReadingSample[] = [];
    const disconnectReading = reading.connect((sample) => samples.push(sample));
    const navigation = new ChatNavigation(
      viewport,
      reading,
      {
        historyReady: true,
        firstSeq: 10,
        hasMore: true,
        loadingOlder: false,
        olderFailed: false,
        loadOlder: () => {},
        loadThrough: async () => {},
      },
      () => {},
    );
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => {
        reading.onScrollEnd();
        navigation.readerSettled();
      },
      resize: () => {
        if (!navigation.contentCommitted()) reading.onResize();
        navigation.reconcile();
      },
      interact: () => navigation.cancel(),
      olderIntent: () => {},
    });

    try {
      viewport.acknowledge({ top: 200, floor: 1400, height: 600 });
      viewport.beginPaging();
      expect(viewport.preserving).toBe(true);

      // Reader scrolls down to 450 (movedByReader = true) -> starts 500ms sampling timer.
      dom.setScrollTop(450);
      dom.scroller.dispatchEvent(new Event("scroll"));
      expect(reading.pending).toBe(true);

      // Even if observation baseline is later shifted/matched before the timer fires,
      // the latched movedByReader must still report movedByReader: true when flushed.
      viewport.acknowledge({ top: 450, floor: 1400, height: 600 });
      vi.advanceTimersByTime(500);

      expect(samples).toHaveLength(1);
      expect(samples[0]?.movedByReader).toBe(true);
    } finally {
      disconnectViewport();
      disconnectReading();
      reading.dispose();
      navigation.dispose();
      viewport.detach();
    }
  });

  it("publishes --dsh-chat-viewport-width on the chat list element without requiring container-type on .frame", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    try {
      expect(dom.list.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("800px");
    } finally {
      viewport.detach();
    }
    expect(dom.list.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");
  });

  it("keeps older-history prepend anchored during continued upward scroll and inertia before scrollend", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (pos: ChatScrollPosition | null) => {
        saved = pos;
      },
    };
    const follow = new ScrollFollow(false, 25);
    let state: ChatReadingState = { initialized: true, followingTail: false, activeTurn: 1 };
    const reading = new ChatReading(
      viewport,
      store,
      state,
      (next) => {
        state = next;
      },
      follow,
    );
    let loadingOlder = false;
    const navInput = () => ({
      historyReady: true,
      firstSeq: loadingOlder ? 10 : 10,
      hasMore: true,
      loadingOlder,
      olderFailed: false,
      loadOlder: () => {
        loadingOlder = true;
        navigation.setInput(navInput());
      },
      loadThrough: async () => {},
    });
    const navigation = new ChatNavigation(viewport, reading, navInput(), () => {});
    const disconnectReading = reading.connect((sample) => navigation.readerSampled(sample));
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => {
        reading.onScrollEnd();
        navigation.readerSettled();
      },
      resize: () => {
        if (!navigation.contentCommitted()) reading.onResize();
        navigation.reconcile();
      },
      interact: () => navigation.cancel(),
      olderIntent: () => {},
    });

    try {
      // User scrolls up to scrollTop=200 (<= 240) and triggers loadEarlier().
      viewport.acknowledge({ top: 200, floor: 1400, height: 600 });
      navigation.loadEarlier();
      expect(loadingOlder).toBe(true);
      expect(viewport.preserving).toBe(true);

      // While loadOlder is in flight, upward wheel/touch intent & continued upward scroll (200 -> 60)
      // happen BEFORE scrollend fires.
      dom.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
      dom.setScrollTop(60);
      dom.scroller.dispatchEvent(new Event("scroll"));
      expect(viewport.preserving).toBe(true);
      expect(reading.pending).toBe(true);

      // Even if compositor inertia moves scrollTop another 20px (60 -> 40) in the same frame
      // that 1000px of older messages prepend above row-0:
      dom.setScrollTop(40);
      dom.setRowTopOffset(1000);
      const handled = navigation.contentCommitted(true);
      expect(handled).toBe(true);
      // Viewport lands at 40 + 1000 = 1040 (smoothly anchored right at batch 2 bottom / batch 1 top),
      // NOT jumping to 40 (top of batch 2) and NOT reverting the reader back to 200!
      expect(dom.getScrollTop()).toBe(1040);
    } finally {
      disconnectViewport();
      disconnectReading();
      reading.dispose();
      navigation.dispose();
      viewport.detach();
    }
  });

  it("retains paging anchor when 500ms reading sample fires while loadOlder is still in flight", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (pos: ChatScrollPosition | null) => {
        saved = pos;
      },
    };
    const follow = new ScrollFollow(false, 25);
    let state: ChatReadingState = { initialized: true, followingTail: false, activeTurn: 1 };
    const reading = new ChatReading(
      viewport,
      store,
      state,
      (next) => {
        state = next;
      },
      follow,
    );
    const navigation = new ChatNavigation(
      viewport,
      reading,
      {
        historyReady: true,
        firstSeq: 10,
        hasMore: true,
        loadingOlder: true,
        olderFailed: false,
        loadOlder: () => {},
        loadThrough: async () => {},
      },
      () => {},
    );
    const disconnectReading = reading.connect((sample) => navigation.readerSampled(sample));
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => {
        reading.onScrollEnd();
        navigation.readerSettled();
      },
      resize: () => {},
      interact: () => navigation.cancel(),
      olderIntent: () => {},
    });

    try {
      viewport.acknowledge({ top: 180, floor: 1400, height: 600 });
      viewport.beginPaging();
      // Reader finishes scrolling to top (scrollTop = 0), then waits > 500ms for a slow network loadOlder.
      dom.setScrollTop(0);
      dom.scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(500);
      expect(viewport.preserving).toBe(true);

      // Now slow loadOlder resolves and prepends 800px above row-0.
      dom.setRowTopOffset(800);
      expect(navigation.contentCommitted(true)).toBe(true);
      expect(dom.getScrollTop()).toBe(800);
    } finally {
      disconnectViewport();
      disconnectReading();
      reading.dispose();
      navigation.dispose();
      viewport.detach();
    }
  });

  it("does not double-apply prepend delta when native overflow-anchor already shifted scrollTop", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (pos: ChatScrollPosition | null) => {
        saved = pos;
      },
    };
    const follow = new ScrollFollow(false, 25);
    const reading = new ChatReading(
      viewport,
      store,
      { initialized: true, followingTail: false, activeTurn: 1 },
      () => {},
      follow,
    );
    const navigation = new ChatNavigation(
      viewport,
      reading,
      {
        historyReady: true,
        firstSeq: 20,
        hasMore: true,
        loadingOlder: false,
        olderFailed: false,
        loadOlder: () => {},
        loadThrough: async () => {},
      },
      () => {},
    );

    try {
      dom.setScrollHeight(12000);
      viewport.acknowledge({ top: 200, floor: 11400, height: 600 });
      navigation.loadEarlier();
      expect(viewport.preserving).toBe(true);

      // Chrome native overflow-anchor shifts scrollTop by +8700 alongside a -20px upward reader step (200 -> 180 -> 8880).
      dom.setRowTopOffset(8700);
      dom.setScrollTop(8880);
      expect(navigation.contentCommitted(true)).toBe(true);
      expect(dom.getScrollTop()).toBe(8880);
      expect(viewport.preserving).toBe(true);
    } finally {
      reading.dispose();
      navigation.dispose();
      viewport.detach();
    }
  });

  it("guards against WKWebView stale scrollTop writeback, cascade paging, and negative rubber-band clobbering", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (pos: ChatScrollPosition | null) => {
        saved = pos;
      },
    };
    const follow = new ScrollFollow(false, 25);
    const reading = new ChatReading(
      viewport,
      store,
      { initialized: true, followingTail: false, activeTurn: 1 },
      () => {},
      follow,
    );
    let firstSeq = 20;
    let loadingOlder = false;
    let loadOlderCalls = 0;
    const navInput = () => ({
      historyReady: true,
      firstSeq,
      hasMore: true,
      loadingOlder,
      olderFailed: false,
      loadOlder: () => {
        loadOlderCalls += 1;
        loadingOlder = true;
        navigation.setInput(navInput());
      },
      loadThrough: async () => {},
    });
    const navigation = new ChatNavigation(viewport, reading, navInput(), () => {});
    const disconnectReading = reading.connect((sample) => navigation.readerSampled(sample));
    let olderFrame: number | null = null;
    const queueOlder = () => {
      if (olderFrame !== null) return;
      olderFrame = requestAnimationFrame(() => {
        olderFrame = null;
        navigation.autoLoadEarlier();
      });
    };
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => {
        reading.onScroll(scroll);
        if (scroll.movedByReader && scroll.towardStart) queueOlder();
      },
      olderIntent: queueOlder,
      scrollEnd: () => {
        reading.onScrollEnd();
        navigation.readerSettled();
      },
      resize: () => {
        if (!navigation.contentCommitted()) reading.onResize();
        navigation.reconcile();
      },
      interact: () => navigation.cancel(),
    });

    try {
      dom.setScrollHeight(12000);
      dom.setScrollTop(159);
      viewport.acknowledge({ top: 159, floor: 11400, height: 600 });
      navigation.loadEarlier();
      expect(loadOlderCalls).toBe(1);
      expect(viewport.preserving).toBe(true);

      // Negative rubber-band overscroll (-20) with target <= 0 must not force scrollTop = 0,
      // and native rebound back to 0 keeps paging alive.
      dom.setScrollTop(-20);
      dom.scroller.dispatchEvent(new Event("scroll"));
      const rubberBandLanding = viewport.preserve();
      expect(rubberBandLanding?.metrics.top).toBe(-20);
      expect(dom.getScrollTop()).toBe(-20);
      dom.setScrollTop(0);
      dom.scroller.dispatchEvent(new Event("scroll"));
      expect(viewport.preserving).toBe(true);

      // Reader scrolls from 159 when Page 2 commits +8685px above row-0 (159 -> 8844).
      dom.setScrollTop(159);
      viewport.acknowledge({ top: 159, floor: 11400, height: 600 });
      viewport.beginPaging();
      firstSeq = 10;
      loadingOlder = false;
      navigation.setInput(navInput());
      dom.setRowTopOffset(8685);
      expect(navigation.contentCommitted(true)).toBe(true);
      expect(dom.getScrollTop()).toBe(8844);

      // Even if a transient caller invokes autoLoadEarlier during the post-prepend cooldown, it must skip.
      dom.setScrollTop(120);
      navigation.autoLoadEarlier();
      expect(loadOlderCalls).toBe(1);
      dom.setScrollTop(8844);

      // 5ms later, WebKit's async scroll thread overwrites scrollTop with stale 153:
      // viewport must pull scrollTop back to 8844 and suppress cascading loadOlder.
      vi.advanceTimersByTime(5);
      dom.setScrollTop(153);
      dom.scroller.dispatchEvent(new Event("scroll"));
      expect(dom.getScrollTop()).toBe(8844);
      expect(viewport.preserving).toBe(true);

      vi.advanceTimersByTime(16);
      expect(loadOlderCalls).toBe(1);

      // WebKit syncing back near 8838 / 8844 must not be mistaken for downward scroll that kills paging.
      dom.setScrollTop(8838);
      dom.scroller.dispatchEvent(new Event("scroll"));
      dom.setScrollTop(8844);
      dom.scroller.dispatchEvent(new Event("scroll"));
      expect(viewport.preserving).toBe(true);
      expect(loadOlderCalls).toBe(1);

      // Genuine downward scroll beyond expectedTop + 4 releases paging immediately.
      dom.setScrollTop(8920);
      dom.scroller.dispatchEvent(new Event("scroll"));
      expect(viewport.preserving).toBe(false);
    } finally {
      if (olderFrame !== null) cancelAnimationFrame(olderFrame);
      disconnectViewport();
      disconnectReading();
      reading.dispose();
      navigation.dispose();
      viewport.detach();
    }
  });

  it("ignores sub-4px downward pixel wheel tremor while preserving, yet releases on real downward wheel", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (pos: ChatScrollPosition | null) => {
        saved = pos;
      },
    };
    const follow = new ScrollFollow(false, 25);
    const reading = new ChatReading(
      viewport,
      store,
      { initialized: true, followingTail: false, activeTurn: 1 },
      () => {},
      follow,
    );
    const navigation = new ChatNavigation(
      viewport,
      reading,
      {
        historyReady: true,
        firstSeq: 10,
        hasMore: true,
        loadingOlder: true,
        olderFailed: false,
        loadOlder: () => {},
        loadThrough: async () => {},
      },
      () => {},
    );
    const interact = vi.fn(() => navigation.cancel());
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => {},
      resize: () => {},
      interact,
      olderIntent: () => {},
    });

    try {
      dom.setScrollTop(0);
      viewport.acknowledge({ top: 0, floor: 1400, height: 600 });
      viewport.beginPaging();
      expect(viewport.preserving).toBe(true);

      // Sub-4px pixel-mode recoil at scrollTop === 0 while waiting for loadOlder:
      dom.scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 1, deltaMode: 0, bubbles: true }),
      );
      dom.scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 3, deltaMode: 0, bubbles: true }),
      );
      expect(viewport.preserving).toBe(true);
      expect(interact).not.toHaveBeenCalled();

      // Prepend still compensates cleanly from 0 -> 1200.
      dom.setRowTopOffset(1200);
      expect(navigation.contentCommitted(true)).toBe(true);
      expect(dom.getScrollTop()).toBe(1200);
      expect(viewport.preserving).toBe(true);

      // Real downward pixel wheel (deltaY >= 4) releases paging immediately.
      dom.scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 4, deltaMode: 0, bubbles: true }),
      );
      expect(viewport.preserving).toBe(false);
      expect(interact).toHaveBeenCalledTimes(1);

      // Non-pixel mode (e.g. line scroll deltaMode === 1) with deltaY === 1 also releases immediately.
      viewport.beginPaging();
      expect(viewport.preserving).toBe(true);
      dom.scroller.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 1, deltaMode: 1, bubbles: true }),
      );
      expect(viewport.preserving).toBe(false);
      expect(interact).toHaveBeenCalledTimes(2);
    } finally {
      disconnectViewport();
      reading.dispose();
      navigation.dispose();
      viewport.detach();
    }
  });

  it("never misclassifies a tail-bounded mid-history restore as followingTail and reuses cached viewport width on same-scroller reattach", () => {
    const viewport = new ChatViewport();
    viewport.attach(dom.list, dom.column);
    const saved: ChatScrollPosition = { anchorKey: "node-4", anchorTop: 10, scrollTop: 890 };
    const save = vi.fn();
    let latestState: ChatReadingState = {
      initialized: false,
      followingTail: false,
      activeTurn: null,
    };
    const reading = new ChatReading(
      viewport,
      { read: () => saved, save },
      latestState,
      (next) => {
        latestState = next;
      },
      new ScrollFollow(false, 25),
      true,
    );
    try {
      // Simulate partial mid-history DOM whose temporary floor is right next to the restored anchor.
      dom.setScrollHeight(1490); // floor = 890
      reading.restore();
      expect(latestState.followingTail).toBe(false);
      expect(save).not.toHaveBeenCalledWith(null);

      // Scrolling to the temporary floor while tailBounded stays true must not snap to followTail.
      dom.setScrollTop(890);
      reading.onScroll({
        metrics: { top: 890, floor: 890, height: 600 },
        movedByReader: true,
        towardStart: false,
      });
      expect(latestState.followingTail).toBe(false);
      expect(save).not.toHaveBeenCalledWith(null);

      // Once tail hydration reaches the live end, reaching the real floor resumes followTail.
      reading.setTailBounded(false);
      reading.onScroll({
        metrics: { top: 890, floor: 890, height: 600 },
        movedByReader: true,
        towardStart: false,
      });
      expect(latestState.followingTail).toBe(true);
      expect(save).toHaveBeenCalledWith(null);

      // Clamped mid-history restore while tailBounded must preserve the saved position and flag retry.
      const deepSaved: ChatScrollPosition = {
        anchorKey: "node-0",
        anchorTop: -1000,
        scrollTop: 1000,
      };
      let storedPosition: ChatScrollPosition | null = deepSaved;
      const clampedSave = vi.fn((pos: ChatScrollPosition | null) => {
        storedPosition = pos;
      });
      const clampedReading = new ChatReading(
        viewport,
        { read: () => storedPosition, save: clampedSave },
        { initialized: false, followingTail: false, activeTurn: null },
        () => {},
        new ScrollFollow(false, 25),
        true,
      );
      try {
        dom.setScrollTop(0);
        dom.setScrollHeight(1500); // floor = 900 < target 1000
        clampedReading.restore();
        expect(clampedReading.needsBoundedRestore).toBe(true);
        expect(dom.getScrollTop()).toBe(900);
        expect(clampedSave).not.toHaveBeenCalled();
        expect(storedPosition).toEqual(deepSaved);

        // Once lower batches grow the floor past target 1100 (row-0 top=100, anchorTop=-1000), retry lands accurately and commits.
        dom.setScrollHeight(2000); // floor = 1400 >= 1100
        clampedReading.restore();
        expect(clampedReading.needsBoundedRestore).toBe(false);
        expect(dom.getScrollTop()).toBe(1100);
        expect(clampedSave).toHaveBeenCalledWith(
          expect.objectContaining({ anchorKey: "node-0", anchorTop: -1000, scrollTop: 1100 }),
        );
      } finally {
        clampedReading.dispose();
      }

      // Missing/hidden semantic anchor while hydrating must NOT apply full-layout scrollTop onto
      // the sliced DOM; instead it preserves saved position, flags "all" release, and restores once full.
      const hiddenSaved: ChatScrollPosition = {
        anchorKey: "hidden-group-member",
        anchorTop: 12,
        scrollTop: 1200,
      };
      let hiddenStored: ChatScrollPosition | null = hiddenSaved;
      const hiddenSave = vi.fn((pos: ChatScrollPosition | null) => {
        hiddenStored = pos;
      });
      const hiddenReading = new ChatReading(
        viewport,
        { read: () => hiddenStored, save: hiddenSave },
        { initialized: false, followingTail: false, activeTurn: null },
        () => {},
        new ScrollFollow(false, 25),
        true,
        true,
      );
      try {
        dom.setScrollTop(0);
        dom.setScrollHeight(1500);
        hiddenReading.restore();
        expect(hiddenReading.pendingRestoreMode).toBe("all");
        expect(dom.getScrollTop()).toBe(0);
        expect(hiddenSave).not.toHaveBeenCalled();
        expect(hiddenStored).toEqual(hiddenSaved);

        // Once the full transcript is mounted, retry applies the raw scrollTop on the full layout.
        hiddenReading.setHydrationState(false, false);
        dom.setScrollHeight(2000);
        hiddenReading.restore();
        expect(hiddenReading.pendingRestoreMode).toBeNull();
        expect(dom.getScrollTop()).toBe(1200);
      } finally {
        hiddenReading.dispose();
      }

      // Without ResizeObserver, reattaching a resized list on the same scroller re-measures clientWidth.
      viewport.detach();
      vi.stubGlobal("ResizeObserver", undefined);
      try {
        const unobservableList = document.createElement("div");
        const unobservableColumn = document.createElement("div");
        unobservableList.append(unobservableColumn);
        dom.scroller.prepend(unobservableList);
        const unobservableWidthSpy = vi.fn(() => 400);
        Object.defineProperty(unobservableList, "clientWidth", {
          configurable: true,
          get: unobservableWidthSpy,
        });
        viewport.attach(unobservableList, unobservableColumn);
        expect(unobservableWidthSpy).toHaveBeenCalled();
        expect(unobservableList.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("400px");
      } finally {
        vi.unstubAllGlobals();
      }

      // With ResizeObserver available, reattaching on the same scroller seeds from cache without
      // reading clientWidth synchronously, and observer ticks keep the padding-inclusive clientWidth box model.
      viewport.detach();
      let observerCallback: ResizeObserverCallback | null = null;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(cb: ResizeObserverCallback) {
            observerCallback = cb;
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      try {
        const observableList = document.createElement("div");
        const observableColumn = document.createElement("div");
        observableList.append(observableColumn);
        dom.scroller.prepend(observableList);
        let observedClientWidth = 640;
        const observableWidthSpy = vi.fn(() => observedClientWidth);
        Object.defineProperty(observableList, "clientWidth", {
          configurable: true,
          get: observableWidthSpy,
        });
        viewport.attach(observableList, observableColumn);
        expect(observableWidthSpy).not.toHaveBeenCalled();
        expect(observableList.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("400px");

        // ResizeObserver fires with a narrower contentBoxSize (excluding padding): must still publish clientWidth (640px).
        observerCallback!(
          [
            {
              target: observableList,
              contentBoxSize: [{ inlineSize: 576, blockSize: 600 }],
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
        expect(observableList.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("640px");
        observedClientWidth = 720;
        observerCallback!([], {} as ResizeObserver);
        expect(observableList.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("720px");
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      reading.dispose();
      viewport.detach();
    }
  });
});
