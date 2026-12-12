// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatNavigation } from "../src/client/chat/use-chat-navigation.ts";
import {
  ChatReading,
  type ChatReadingState,
  type ReadingSample,
} from "../src/client/chat/use-chat-reading.ts";
import {
  OWN_INPUT_FOLLOW_THRESHOLD_PX,
  useChatScroll,
  type ChatScrollInput,
} from "../src/client/chat/use-chat-scroll.ts";
import { ChatViewport } from "../src/client/chat/use-chat-viewport.ts";
import { ScrollFollow } from "../src/client/chat/use-scroll-follow.ts";
import type { ChatScrollPosition } from "../src/client/contract/slots.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("useChatScroll own-input near-bottom follow policy", () => {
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
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalRO;
    vi.useRealTimers();
  });

  interface HarnessProps {
    readonly displayReady?: boolean | undefined;
    readonly order: readonly string[];
    readonly lastKey: string | null;
    readonly lastIsUser: boolean;
    readonly submissionId: string | null;
    readonly steeringId: string | null;
    readonly running: boolean;
    readonly tailEndIndex: number | null;
    readonly tailHydrating: boolean;
    readonly onFlushTailHydration?: (() => void) | undefined;
  }

  function setupUseChatScrollHarness(initialSaved: ChatScrollPosition | null) {
    let savedPosition: ChatScrollPosition | null = initialSaved;
    const saveSpy = vi.fn((pos: ChatScrollPosition | null) => {
      savedPosition = pos;
    });
    const chatScroll = {
      read: () => savedPosition,
      save: saveSpy,
    };

    let scrollTop = initialSaved?.scrollTop ?? 1400;
    let scrollHeight = 2000;
    let clientHeight = 600;
    let latestState: { followingTail: boolean; initialized: boolean } = {
      followingTail: false,
      initialized: false,
    };

    const scroller = document.createElement("div");
    scroller.setAttribute("data-conversation-scroll", "");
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
    document.body.append(scroller);

    const mountPoint = document.createElement("div");
    scroller.append(mountPoint);
    const root = createRoot(mountPoint);

    function Probe(props: HarnessProps) {
      const input: ChatScrollInput = {
        chatScroll,
        displayReady: props.displayReady ?? true,
        historyReady: true,
        firstSeq: 1,
        hasMore: false,
        loadingOlder: false,
        olderFailed: false,
        loadOlder: () => {},
        loadThrough: async () => {},
        order: props.order,
        renderedCount: props.order.length,
        tailStartIndex: 0,
        tailEndIndex: props.tailEndIndex,
        tailHydrating: props.tailHydrating,
        onFlushTailHydration: props.onFlushTailHydration,
        lastKey: props.lastKey,
        lastIsUser: props.lastIsUser,
        steeringId: props.steeringId,
        submissionId: props.submissionId,
        running: props.running,
        loadedTurns: [
          {
            turn: 1,
            anchorKey: "node-0",
            seq: 1,
            preview: "Turn 1",
          },
        ] as unknown as ChatScrollInput["loadedTurns"],
      };
      const state = useChatScroll(input);
      latestState = { followingTail: state.followingTail, initialized: state.initialized };
      return createElement(
        "div",
        { ref: state.listRef, "data-following": String(state.followingTail) },
        createElement(
          "div",
          { ref: state.columnRef },
          props.order.map((key, idx) =>
            createElement(
              "div",
              {
                key,
                "data-chat-flow-key": key,
                "data-chat-anchor-key": key,
                "data-chat-node-key": key,
                "data-chat-turn": String(idx + 1),
              },
              key,
            ),
          ),
        ),
      );
    }

    return {
      scroller,
      saveSpy,
      getSaved: () => savedPosition,
      getState: () => latestState,
      getScrollTop: () => scrollTop,
      setScrollTop: (value: number) => {
        scrollTop = value;
      },
      setScrollHeight: (value: number) => {
        scrollHeight = value;
      },
      setClientHeight: (value: number) => {
        clientHeight = value;
      },
      fireResize: () => {
        for (const cb of roCallbacks) cb();
      },
      render: async (props: HarnessProps) => {
        await act(async () => {
          root.render(createElement(Probe, props));
        });
      },
      cleanup: async () => {
        await act(async () => {
          root.unmount();
        });
        scroller.remove();
      },
    };
  }

  it("stays put when idle send occurs >300px from bottom, preserves saved scroll and pending inertia, and ignores composer shrink", async () => {
    const initialSaved: ChatScrollPosition = { anchorKey: "missing", anchorTop: 0, scrollTop: 950 };
    const harness = setupUseChatScrollHarness(initialSaved);
    try {
      const baseProps: HarnessProps = {
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: null,
        tailHydrating: false,
      };
      await harness.render(baseProps);
      // floor = 2000 - 600 = 1400; scrollTop = 950 -> distance = 450 (> 300).
      expect(harness.getScrollTop()).toBe(950);
      expect(harness.getState().followingTail).toBe(false);
      harness.saveSpy.mockClear();

      // Simulate active WebKit momentum scrolling at scrollTop = 900 (distance 500 > 300) before scrollend.
      harness.setScrollTop(900);
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
      });

      // Idle send while >300px away and while reading sample is still pending:
      // must NOT jump to bottom, must NOT clear saved position, must NOT cancel pending inertia sampling.
      harness.setScrollHeight(2120);
      await harness.render({
        ...baseProps,
        submissionId: "req-far-1",
      });
      expect(harness.getScrollTop()).toBe(900);
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.saveSpy).not.toHaveBeenCalledWith(null);

      // Pending reading timer still fires intact at 500ms and settles at scrollTop = 900.
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(harness.getScrollTop()).toBe(900);
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getSaved()).not.toBeNull();

      // Even if clearing a tall composer shrinks floor enough to passively clamp scrollTop and fire
      // both ResizeObserver and scroll, followingTail must stay false (toBottom button stays visible).
      harness.setClientHeight(1240); // floor shrinks from 1520 to 880, clamping scrollTop 900 -> 880
      harness.setScrollTop(880);
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        harness.fireResize();
        vi.advanceTimersByTime(500);
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(880);

      // Restore normal viewport height for exact 301px boundary check (floor = 2120 - 600 = 1520).
      harness.setClientHeight(600);
      harness.setScrollTop(1520 - (OWN_INPUT_FOLLOW_THRESHOLD_PX + 1));
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        vi.advanceTimersByTime(500);
      });
      harness.setScrollHeight(2200);
      await harness.render({
        ...baseProps,
        submissionId: "req-far-301",
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1520 - (OWN_INPUT_FOLLOW_THRESHOLD_PX + 1));

      // Swiping >300px upward from tail-follow while the reading sample is still pending must NOT
      // yank the reader back to bottom on idle send.
      harness.setScrollTop(1600); // floor = 2200 - 600 = 1600 -> re-enters followingTail
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
      });
      expect(harness.getState().followingTail).toBe(true);
      harness.setScrollTop(1000); // 600px upward swipe while sample timer is pending
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
      });
      harness.setScrollHeight(2300);
      await harness.render({
        ...baseProps,
        submissionId: "req-mid-swipe",
      });
      expect(harness.getScrollTop()).toBe(1000);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1000);
    } finally {
      await harness.cleanup();
    }
  });

  it("auto-follows on idle send when pre-submit distance is <=300px even if the new bubble is taller than 300px", async () => {
    const harness = setupUseChatScrollHarness({
      anchorKey: "missing",
      anchorTop: 0,
      scrollTop: 1340,
    });
    try {
      const baseProps: HarnessProps = {
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: null,
        tailHydrating: false,
      };
      await harness.render(baseProps);
      // Pre-submit baseline: floor = 1400, top = 1340 -> distance = 60 <= 300.
      expect(harness.getScrollTop()).toBe(1340);
      expect(harness.getState().followingTail).toBe(false);

      // Mounting a 400px tall user bubble pushes post-mount floor to 1800 (post-mount floor - top = 460 > 300),
      // yet pre-submit distance was 60 <= 300 so it must still auto-scroll to the new floor (1800).
      harness.setScrollHeight(2400);
      await harness.render({
        ...baseProps,
        submissionId: "req-tall-1",
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(1800);
      expect(harness.getSaved()).toBeNull();

      // Scroll up to exact 300px threshold (floor = 1800, top = 1500), settle, then send a normal 80px bubble.
      harness.setScrollTop(1800 - OWN_INPUT_FOLLOW_THRESHOLD_PX);
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        vi.advanceTimersByTime(500);
      });
      expect(harness.getState().followingTail).toBe(false);

      harness.setScrollHeight(2480); // new floor = 1880
      await harness.render({
        ...baseProps,
        submissionId: "req-edge-300",
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(1880);
    } finally {
      await harness.cleanup();
    }
  });

  it("stays put when tailEndIndex is non-null and does not flush tail hydration on idle send", async () => {
    const flushSpy = vi.fn();
    const harness = setupUseChatScrollHarness({
      anchorKey: "missing",
      anchorTop: 0,
      scrollTop: 1360,
    });
    try {
      const baseProps: HarnessProps = {
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: 60,
        tailHydrating: true,
        onFlushTailHydration: flushSpy,
      };
      await harness.render(baseProps);
      expect(harness.getState().followingTail).toBe(false);
      harness.saveSpy.mockClear();

      // Even though scrollTop = 1360 is only 40px above the partial floor (1400),
      // tailEndIndex !== null means unhydrated rows remain below -> stay put without flushing.
      harness.setScrollHeight(2100);
      await harness.render({
        ...baseProps,
        submissionId: "req-mid-1",
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1360);
      expect(flushSpy).not.toHaveBeenCalled();
      expect(harness.saveSpy).not.toHaveBeenCalledWith(null);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not yank a reader away from history on running steer or background queued dequeue, while still following when already at tail", async () => {
    const harness = setupUseChatScrollHarness({
      anchorKey: "missing",
      anchorTop: 0,
      scrollTop: 1300, // 100px above bottom (even within 300px, not followingTail)
    });
    try {
      const baseProps: HarnessProps = {
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: true,
        tailEndIndex: null,
        tailHydrating: false,
      };
      await harness.render(baseProps);
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1300);

      // 1. Running steer (steeringId or running submissionId) must NOT pull a non-following reader to bottom.
      harness.setScrollHeight(2080);
      await harness.render({
        ...baseProps,
        steeringId: "steer-1",
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1300);

      harness.setScrollHeight(2120);
      await harness.render({
        ...baseProps,
        submissionId: "steer-local-1",
        steeringId: null,
        running: true,
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1300);

      // 2. Background queued message dequeuing as durable lastIsUser (running=true or false)
      // must NOT pull a non-following reader to bottom.
      harness.setScrollHeight(2160);
      await harness.render({
        ...baseProps,
        order: ["node-0", "node-1", "node-queued"],
        lastKey: "node-queued",
        lastIsUser: true,
        steeringId: null,
        running: false,
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1300);

      // 3. When the reader IS followingTail, both steer and queued dequeue continue following tail.
      harness.setScrollTop(1560); // floor = 2160 - 600 = 1560
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
      });
      expect(harness.getState().followingTail).toBe(true);

      harness.setScrollHeight(2240); // floor = 1640
      await harness.render({
        ...baseProps,
        order: ["node-0", "node-1", "node-queued"],
        lastKey: "node-queued",
        lastIsUser: true,
        steeringId: "steer-2",
        running: true,
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(1640);

      harness.setScrollHeight(2320); // floor = 1720
      await harness.render({
        ...baseProps,
        order: ["node-0", "node-1", "node-queued", "node-queued-2"],
        lastKey: "node-queued-2",
        lastIsUser: true,
        steeringId: null,
        running: true,
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(1720);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps a non-tail reading anchor pinned across multi-frame width resizes (sidebar or floating island toggle)", () => {
    const dom = createMockScrollerDom(5);
    const viewport = new ChatViewport();
    let saved: ChatScrollPosition | null = {
      anchorKey: "node-2",
      anchorTop: 40,
      scrollTop: 460,
    };
    const store = {
      read: () => saved,
      save: (next: ChatScrollPosition | null) => {
        saved = next;
      },
    };
    let state: ChatReadingState = { initialized: true, followingTail: false, activeTurn: 1 };
    const follow = new ScrollFollow(false, 25);
    const reading = new ChatReading(
      viewport,
      store,
      state,
      (next) => {
        state = next;
      },
      follow,
    );
    viewport.attach(dom.list, dom.column);
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => reading.onScrollEnd(),
      resize: (widthChanged) => reading.onResize(widthChanged),
      interact: () => {},
      olderIntent: () => {},
    });

    try {
      dom.setScrollHeight(3000);
      // node-2 starts at docTop = 500; with scrollTop = 460, node-2 viewport top is 40px.
      dom.setScrollTop(460);
      viewport.acknowledge({ top: 460, floor: 2400, height: 600 });
      saved = { anchorKey: "node-2", anchorTop: 40, scrollTop: 460 };

      // Frame 1: opening right sidebar or floating summary island narrows text above node-2 (+180px reflow).
      dom.setRowTopOffset(180);
      reading.onResize(true);
      expect(dom.getScrollTop()).toBe(640);
      expect(dom.rows[2]!.getBoundingClientRect().top).toBe(40);

      // Browser fires async programmatic scroll event from frame 1's scrollTop write.
      dom.scroller.dispatchEvent(new Event("scroll"));

      // Frame 2: sidebar/island transition continues narrowing (+220px more reflow -> total +400px).
      dom.setRowTopOffset(220);
      reading.onResize(true);
      expect(dom.getScrollTop()).toBe(860);
      expect(dom.rows[2]!.getBoundingClientRect().top).toBe(40);
      expect(state.followingTail).toBe(false);
    } finally {
      disconnectViewport();
      reading.dispose();
      viewport.detach();
      dom.cleanup();
    }
  });

  it("pins the visible inner block inside a tall message across width narrow and widen cycles", () => {
    const dom = createMockScrollerDom(2);
    const tallRow = dom.rows[0]!;
    let innerReflowDelta = 0;
    const section1 = document.createElement("div");
    const section3Heading = document.createElement("h3");
    section3Heading.textContent = "3. Anchor Heading";
    tallRow.textContent = "";
    tallRow.append(section1, section3Heading);

    // Tall message spans docTop 100..1500; section3Heading sits at docTop 800 + innerReflowDelta.
    Object.defineProperty(tallRow, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const top = 100 - dom.getScrollTop();
        const height = 1400 + innerReflowDelta;
        return { top, bottom: top + height, left: 0, right: 800, width: 800, height } as DOMRect;
      },
    });
    Object.defineProperty(section1, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const top = 100 - dom.getScrollTop();
        const height = 680 + innerReflowDelta;
        return { top, bottom: top + height, left: 0, right: 800, width: 800, height } as DOMRect;
      },
    });
    Object.defineProperty(section3Heading, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const top = 800 + innerReflowDelta - dom.getScrollTop();
        return { top, bottom: top + 28, left: 0, right: 800, width: 800, height: 28 } as DOMRect;
      },
    });

    const viewport = new ChatViewport();
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (next: ChatScrollPosition | null) => {
        saved = next;
      },
    };
    let state: ChatReadingState = { initialized: true, followingTail: false, activeTurn: 1 };
    const reading = new ChatReading(
      viewport,
      store,
      state,
      (next) => {
        state = next;
      },
      new ScrollFollow(false, 25),
    );
    viewport.attach(dom.list, dom.column);
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => reading.onScrollEnd(),
      resize: (widthChanged) => reading.onResize(widthChanged),
      interact: () => {},
      olderIntent: () => {},
    });

    try {
      dom.setScrollHeight(3000);
      // Scroll partway into tallRow so tallRow.top = -684 and section3Heading.top = +16.
      dom.setScrollTop(784);
      viewport.acknowledge({ top: 784, floor: 2400, height: 600 });
      saved = viewport.capturePosition();
      expect(saved?.anchorKey).toBe("node-0");
      expect(saved?.anchorTop).toBe(-684);
      expect(section3Heading.getBoundingClientRect().top).toBe(16);

      // Opening right sidebar narrows text inside section1 (+180px) while tallRow's own top stays fixed.
      innerReflowDelta = 180;
      dom.setScrollHeight(3180);
      reading.onResize(true);
      expect(dom.getScrollTop()).toBe(964);
      expect(section3Heading.getBoundingClientRect().top).toBe(16);

      // Closing right sidebar widens text back (-180px).
      innerReflowDelta = 0;
      dom.setScrollHeight(3000);
      reading.onResize(true);
      expect(dom.getScrollTop()).toBe(784);
      expect(section3Heading.getBoundingClientRect().top).toBe(16);
    } finally {
      disconnectViewport();
      reading.dispose();
      viewport.detach();
      dom.cleanup();
    }
  });

  it("handles passive width-change scroll before ResizeObserver without latching pendingMovedByReader, and yields immediately to wheel", () => {
    const dom = createMockScrollerDom(5);
    let scrollerWidth = 900;
    let columnWidth = 700;
    Object.defineProperty(dom.scroller, "clientWidth", {
      configurable: true,
      get: () => scrollerWidth,
    });
    Object.defineProperty(dom.column, "clientWidth", {
      configurable: true,
      get: () => columnWidth,
    });

    const viewport = new ChatViewport();
    let saved: ChatScrollPosition | null = null;
    const store = {
      read: () => saved,
      save: (next: ChatScrollPosition | null) => {
        saved = next;
      },
    };
    const reading = new ChatReading(
      viewport,
      store,
      { initialized: true, followingTail: false, activeTurn: 1 },
      () => {},
      new ScrollFollow(false, 25),
    );
    viewport.attach(dom.list, dom.column);
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => reading.onScrollEnd(),
      resize: (widthChanged) => reading.onResize(widthChanged),
      interact: () => {},
      olderIntent: () => {},
    });

    try {
      dom.setScrollHeight(3000);
      // node-2 at docTop=500 -> scrollTop=460 puts node-2 at +40px.
      dom.setScrollTop(460);
      viewport.acknowledge({ top: 460, floor: 2400, height: 600 });
      saved = viewport.capturePosition();

      // Width narrows AND Chromium's overflow-anchor fires a partial scroll (+40px) BEFORE ResizeObserver,
      // while actual reflow above node-2 is +150px.
      scrollerWidth = 540;
      columnWidth = 480;
      dom.setRowTopOffset(150);
      dom.setScrollTop(500);
      dom.scroller.dispatchEvent(new Event("scroll"));

      // Passive width-change scroll must NOT latch pendingMovedByReader and must align node-2 cleanly.
      expect(reading.pending).toBe(false);
      expect(dom.getScrollTop()).toBe(610);
      expect(dom.rows[2]!.getBoundingClientRect().top).toBe(40);
      expect(viewport.hasActiveWidthResizeLock()).toBe(true);

      // A genuine wheel gesture during the lock releases it immediately and is never reverted.
      dom.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      expect(viewport.hasActiveWidthResizeLock()).toBe(false);
      dom.setScrollTop(490);
      dom.scroller.dispatchEvent(new Event("scroll"));
      reading.onResize(false);
      expect(dom.getScrollTop()).toBe(490);
    } finally {
      disconnectViewport();
      reading.dispose();
      viewport.detach();
      dom.cleanup();
    }
  });

  it("never reverts to a stale saved anchor when width changes within 60ms of a scroll, and preserves pre-resize live anchor within 60..500ms", () => {
    const dom = createMockScrollerDom(6);
    const viewport = new ChatViewport();
    // Stale store position from an earlier reading stop at node-0 (scrollTop=100).
    let saved: ChatScrollPosition | null = {
      anchorKey: "node-0",
      anchorTop: 0,
      scrollTop: 100,
    };
    const store = {
      read: () => saved,
      save: (next: ChatScrollPosition | null) => {
        saved = next;
      },
    };
    let state: ChatReadingState = { initialized: true, followingTail: false, activeTurn: 1 };
    const reading = new ChatReading(
      viewport,
      store,
      state,
      (next) => {
        state = next;
      },
      new ScrollFollow(false, 25),
    );
    viewport.attach(dom.list, dom.column);
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => reading.onScroll(scroll),
      scrollEnd: () => reading.onScrollEnd(),
      resize: (widthChanged) => reading.onResize(widthChanged),
      interact: () => {},
      olderIntent: () => {},
    });

    try {
      dom.setScrollHeight(3000);
      dom.setScrollTop(100);
      viewport.acknowledge({ top: 100, floor: 2400, height: 600 });

      // Case 1 (< 60ms): reader scrolls down to node-4 (docTop=900, scrollTop=880 -> top=+20px),
      // and sidebar toggles 30ms later before LIVE_ANCHOR_DEBOUNCE_MS fires.
      dom.setScrollTop(880);
      dom.scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(30);
      expect(reading.pending).toBe(true);

      reading.onResize(true);
      // Must stay at 880 (NOT yank back to stale store scrollTop=100!), and follow subsequent reflow frames.
      expect(dom.getScrollTop()).toBe(880);
      expect(state.followingTail).toBe(false);
      dom.setRowTopOffset(140);
      reading.onResize(true);
      expect(dom.getScrollTop()).toBe(1020);
      expect(dom.rows[4]!.getBoundingClientRect().top).toBe(20);

      // Case 2 (60..500ms): after lock expires, reader scrolls from tail-follow up to node-3
      // (docTop=700+140=840 -> scrollTop=820 -> top=+20px), waits 100ms, then toggles sidebar.
      vi.advanceTimersByTime(600);
      dom.setScrollTop(2400 + 140);
      reading.followTail();
      expect(state.followingTail).toBe(true);

      dom.setScrollTop(820);
      dom.scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(100); // >60ms live anchor captured, <500ms sampleTimer still pending
      expect(reading.pending).toBe(true);

      dom.setRowTopOffset(160);
      reading.onResize(true);
      expect(state.followingTail).toBe(false);
      expect(dom.getScrollTop()).toBe(980);
      expect(dom.rows[3]!.getBoundingClientRect().top).toBe(20);
    } finally {
      disconnectViewport();
      reading.dispose();
      viewport.detach();
      dom.cleanup();
    }
  });

  it("keeps following tail when a near-bottom micro-scroll coincides with content growth, yet detaches on >24px upward scroll", async () => {
    const harness = setupUseChatScrollHarness(null);
    try {
      const baseProps: HarnessProps = {
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: null,
        tailHydrating: false,
      };
      await harness.render(baseProps);
      // floor = 2000 - 600 = 1400; landed at bottom.
      expect(harness.getScrollTop()).toBe(1400);
      expect(harness.getState().followingTail).toBe(true);

      // Content grows by +350px (new message / async image) AND reader nudges -4px (within 24px threshold)
      // before ResizeObserver or scrollend runs.
      harness.setScrollHeight(2350); // floor = 1750
      harness.setScrollTop(1396); // 4px above pre-growth floor 1400
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        harness.fireResize();
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(1750);
      expect(harness.getSaved()).toBeNull();

      // Same micro-nudge settled via scrollend before ResizeObserver runs.
      harness.setScrollHeight(2700); // floor = 2100
      harness.setScrollTop(1744); // 6px above pre-growth floor 1750
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        harness.scroller.dispatchEvent(new Event("scrollend"));
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(2100);
      expect(harness.getSaved()).toBeNull();

      // Genuine >24px upward scroll while content grows must still detach and save reading anchor.
      harness.setScrollHeight(3000); // floor = 2400
      harness.setScrollTop(2000); // 100px above pre-growth floor 2100 (> 24px)
      act(() => {
        harness.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        harness.scroller.dispatchEvent(new Event("scroll"));
        harness.fireResize();
        harness.scroller.dispatchEvent(new Event("scrollend"));
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(2000);
      expect(harness.getSaved()).not.toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  it("ignores passive shrink-then-grow scrollTop clamping with no reader intent, yet detaches on real wheel scroll during floor change", async () => {
    const harness = setupUseChatScrollHarness(null);
    try {
      const baseProps: HarnessProps = {
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: null,
        tailHydrating: false,
      };
      await harness.render(baseProps);
      expect(harness.getScrollTop()).toBe(1400);
      expect(harness.getState().followingTail).toBe(true);

      // Layout shrinks (clamping scrollTop 1400 -> 500) then grows (floor -> 1600) before the
      // queued scroll event fires, with ZERO reader input.
      harness.setScrollHeight(1100); // floor = 500 -> clamps scrollTop
      harness.setScrollTop(500);
      harness.setScrollHeight(2200); // floor = 1600 before scroll event runs
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        harness.scroller.dispatchEvent(new Event("scrollend"));
      });
      expect(harness.getState().followingTail).toBe(true);
      expect(harness.getScrollTop()).toBe(1600);
      expect(harness.getSaved()).toBeNull();

      // If the reader genuinely wheels upward during a floor change, it must detach.
      harness.setScrollHeight(2400); // floor = 1800
      harness.setScrollTop(1200);
      act(() => {
        harness.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
        harness.scroller.dispatchEvent(new Event("scroll"));
        harness.scroller.dispatchEvent(new Event("scrollend"));
      });
      expect(harness.getState().followingTail).toBe(false);
      expect(harness.getScrollTop()).toBe(1200);
    } finally {
      await harness.cleanup();
    }
  });

  it("ignores residual scroller events before a cold session opens, and flushes pending near-bottom return on unmount", async () => {
    const initialSaved: ChatScrollPosition = { anchorKey: "missing", anchorTop: 0, scrollTop: 950 };
    const harness = setupUseChatScrollHarness(initialSaved);
    try {
      // Mount cold (displayReady: false) with residual scrollTop=0 from previous session clamping.
      harness.setScrollHeight(600);
      harness.setScrollTop(0);
      await harness.render({
        displayReady: false,
        order: [],
        lastKey: null,
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: null,
        tailHydrating: false,
      });

      // Residual scroll event on shared resident scroller before displayReady must not start sampling or clobber savedScroll.
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
        vi.advanceTimersByTime(500);
      });
      expect(harness.getSaved()).toEqual(initialSaved);

      // History arrives -> displayReady flips true -> restores saved mid-history scrollTop=950 (not clobbered 0).
      harness.setScrollHeight(2000); // floor = 1400
      await harness.render({
        displayReady: true,
        order: ["node-0", "node-1"],
        lastKey: "node-1",
        lastIsUser: false,
        submissionId: null,
        steeringId: null,
        running: false,
        tailEndIndex: null,
        tailHydrating: false,
      });
      expect(harness.getScrollTop()).toBe(950);
      expect(harness.getState().followingTail).toBe(false);

      // Reader scrolls back down near bottom (floor - 10px, inside 24px follow threshold) and
      // immediately switches sessions (unmounts) BEFORE the 500ms sampling timer fires.
      harness.setScrollTop(1390);
      act(() => {
        harness.scroller.dispatchEvent(new Event("scroll"));
      });
      // Unmount before 500ms timer fires -> flushForDetach must clear the stale savedScroll!
      await harness.cleanup();
      expect(harness.getSaved()).toBeNull();
    } finally {
      harness.scroller.remove();
    }
  });
});
