import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionEventWindow } from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionSeq, type SessionId } from "@deepseek-ai/dsh-session/types";
import {
  attachPreviewScroll,
  type PreviewScrollController,
} from "../src/client/chat/use-preview-scroll.ts";
import {
  buildReadOnlyRowIndex,
  findReadOnlyAnchorRowIndex,
} from "../src/client/chat/use-read-only-virtualizer.ts";
import type { ChatVirtualRow } from "../src/client/chat/virtual-rows.ts";
import { ChatScrollPositionCache, MAX_CHAT_SCROLL_POSITIONS } from "../src/client/apply.ts";

// External Cordis plugin resolved at web-ui bundle time; stubbed so unit tests run cleanly before build.
vi.mock("@deepseek-ai/dsh-client-ui-conversation/client", () => ({}));

function makeWindow(
  turns: readonly number[],
  revision: number,
  kind: "replace" | "prepend" | "append",
  hasMore: boolean,
): SessionEventWindow {
  const entries = turns.map((turn) => ({
    type: "event" as const,
    event: {
      type: "turn/start" as const,
      seq: SessionSeq(turn * 10),
      time: turn * 1000,
      data: { turn },
    },
  }));
  return {
    entries,
    hasMore,
    revision,
    change:
      kind === "prepend"
        ? { kind: "prepend", entries }
        : kind === "append"
          ? { kind: "append", entries }
          : { kind: "replace", entries },
  };
}

interface MockViewport {
  dom: JSDOM;
  list: HTMLDivElement;
  column: HTMLDivElement;
  renderTurns: (turns: readonly number[], rowHeight?: number) => void;
  setScrollTop: (top: number) => void;
  flushFrames: () => void;
}

function createMockViewport(initialTurns: readonly number[], rowHeight = 200): MockViewport {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const { window } = dom;
  const list = window.document.createElement("div");
  const column = window.document.createElement("div");
  list.appendChild(column);
  window.document.body.appendChild(list);

  let scrollTop = 0;
  let scrollHeight = initialTurns.length * rowHeight;
  const clientHeight = 300;
  Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(list, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, Math.min(value, Math.max(0, scrollHeight - clientHeight)));
    },
  });
  list.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: clientHeight,
      left: 0,
      right: 400,
      width: 400,
      height: clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;

  const renderTurns = (turns: readonly number[], height = rowHeight) => {
    column.innerHTML = "";
    scrollHeight = turns.length * height;
    turns.forEach((turn, index) => {
      const row = window.document.createElement("div");
      row.dataset.chatTurn = String(turn);
      row.dataset.chatAnchorKey = `turn-${turn}`;
      row.getBoundingClientRect = () => {
        const top = index * height - scrollTop;
        return {
          top,
          bottom: top + height,
          left: 0,
          right: 400,
          width: 400,
          height,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      };
      column.appendChild(row);
    });
  };
  renderTurns(initialTurns, rowHeight);

  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("HTMLElement", window.HTMLElement);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    if (id > 0 && id <= frames.length) frames[id - 1] = () => {};
  });

  return {
    dom,
    list,
    column,
    renderTurns,
    setScrollTop: (top: number) => {
      list.scrollTop = top;
      list.dispatchEvent(new window.Event("scroll"));
    },
    flushFrames: () => {
      while (frames.length > 0) {
        const batch = frames.splice(0, frames.length);
        for (const cb of batch) cb(0);
      }
    },
  };
}

describe("attachPreviewScroll", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("aligns to the anchored turn even when loadOlder overshoots the previous turn count", async () => {
    // Initially viewing turns 2..6 (5 turns, 200px each), scrolled to Turn 3 + 40px.
    const viewport = createMockViewport([2, 3, 4, 5, 6]);
    const source = createSnapshotStore(makeWindow([2, 3, 4, 5, 6], 1, "replace", true));

    let page = 0;
    const loadEarlier = vi.fn(async () => {
      page += 1;
      if (page === 1) {
        // First prepend brings turns 3..6 (4 turns)
        viewport.renderTurns([3, 4, 5, 6]);
        source.set(makeWindow([3, 4, 5, 6], 3, "prepend", true));
      } else {
        // Overshoot: prepends turns 1..2 as well -> 6 turns total (1..6)
        viewport.renderTurns([1, 2, 3, 4, 5, 6]);
        source.set(makeWindow([1, 2, 3, 4, 5, 6], 4, "prepend", false));
      }
    });

    const attachment = attachPreviewScroll({
      list: viewport.list,
      column: viewport.column,
      source,
      loadEarlier,
      autoLoad: true,
      loadingOlder: false,
    });

    // Detach from bottom: Turn 2 is at 0..200, Turn 3 is at 200..400 -> scrollTop=240 sits 40px into Turn 3.
    viewport.setScrollTop(240);

    // Replace shrinks window to latest 2 turns [5, 6].
    source.set(makeWindow([5, 6], 2, "replace", true));
    viewport.renderTurns([5, 6]);

    viewport.flushFrames();
    await Promise.resolve();
    await Promise.resolve();
    viewport.flushFrames();

    // Even if another turn (Turn 1) was prepended above Turn 2, Turn 3 should still sit 40px above viewport top.
    expect(loadEarlier).toHaveBeenCalledTimes(1);
    const turn3 = viewport.column.querySelector<HTMLElement>('[data-chat-turn="3"]');
    expect(turn3?.getBoundingClientRect().top).toBe(-40);
    expect(viewport.list.scrollTop).toBe(40);

    // Now test explicit overshoot: user was reading Turn 2 + 30px, replace -> [5, 6], prepend -> [3,4,5,6] then [1,2,3,4,5,6].
    viewport.renderTurns([2, 3, 4, 5, 6]);
    source.set(makeWindow([2, 3, 4, 5, 6], 5, "replace", true));
    viewport.setScrollTop(30); // 30px into Turn 2

    page = 0;
    loadEarlier.mockClear();
    source.set(makeWindow([5, 6], 6, "replace", true));
    viewport.renderTurns([5, 6]);

    viewport.flushFrames();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    viewport.flushFrames();

    expect(loadEarlier).toHaveBeenCalledTimes(2);
    // In [1, 2, 3, 4, 5, 6], Turn 2 starts at 200px, so +30px = 230px (not the stale raw scrollTop=30px!).
    expect(viewport.list.scrollTop).toBe(230);
    const turn2 = viewport.column.querySelector<HTMLElement>('[data-chat-turn="2"]');
    expect(turn2?.getBoundingClientRect().top).toBe(-30);

    attachment.dispose();
  });

  it("cancels restore on pointerdown and keydown so user navigation is not overwritten", async () => {
    for (const eventType of ["pointerdown", "keydown"] as const) {
      const viewport = createMockViewport([1, 2, 3, 4, 5]);
      const source = createSnapshotStore(makeWindow([1, 2, 3, 4, 5], 1, "replace", true));
      let resolveLoad!: () => void;
      const loadEarlier = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveLoad = () => {
              viewport.renderTurns([1, 2, 3, 4, 5]);
              source.set(makeWindow([1, 2, 3, 4, 5], 3, "prepend", false));
              resolve();
            };
          }),
      );

      const attachment = attachPreviewScroll({
        list: viewport.list,
        column: viewport.column,
        source,
        loadEarlier,
        autoLoad: true,
        loadingOlder: false,
      });

      viewport.setScrollTop(220); // Turn 2 + 20px
      source.set(makeWindow([4, 5], 2, "replace", true));
      viewport.renderTurns([4, 5]);
      viewport.flushFrames(); // starts restoreDepth -> awaiting loadEarlier

      // User interacts via scrollbar drag or keyboard before loadEarlier settles.
      viewport.list.dispatchEvent(new viewport.dom.window.Event(eventType));
      resolveLoad();
      await Promise.resolve();
      viewport.setScrollTop(600);
      viewport.flushFrames();

      expect(viewport.list.scrollTop).toBe(600);
      attachment.dispose();
    }
  });

  it("waits for an already in-flight loadOlder instead of aborting restore on busy no-op", async () => {
    const viewport = createMockViewport([1, 2, 3, 4, 5]);
    const source = createSnapshotStore(makeWindow([1, 2, 3, 4, 5], 1, "replace", true));
    let busy = true;
    const loadEarlier = vi.fn(async () => {
      if (busy) return; // mimics Session.loadOlder() returning early while loadingOlder is true
      viewport.renderTurns([1, 2, 3, 4, 5]);
      source.set(makeWindow([1, 2, 3, 4, 5], 3, "prepend", false));
    });

    const attachment = attachPreviewScroll({
      list: viewport.list,
      column: viewport.column,
      source,
      loadEarlier,
      autoLoad: true,
      loadingOlder: true,
    });

    viewport.setScrollTop(250); // Turn 2 + 50px
    source.set(makeWindow([4, 5], 2, "replace", true));
    viewport.renderTurns([4, 5]);
    viewport.flushFrames();
    await Promise.resolve();

    // Must wait while loadingOlder=true rather than calling loadEarlier() into a busy no-op and quitting.
    expect(loadEarlier).not.toHaveBeenCalled();

    // Existing in-flight loadOlder finishes without advancing the window.
    busy = false;
    attachment.setLoadingOlder(false);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    viewport.flushFrames();

    expect(loadEarlier).toHaveBeenCalledTimes(1);
    expect(viewport.list.scrollTop).toBe(250);
    attachment.dispose();
  });

  it("stops restore without retrying when loadEarlier fails while loadingOlder flushes asynchronously", async () => {
    const viewport = createMockViewport([1, 2, 3, 4, 5]);
    const source = createSnapshotStore(makeWindow([1, 2, 3, 4, 5], 1, "replace", true));
    let attachment!: ReturnType<typeof attachPreviewScroll>;
    const loadEarlier = vi.fn(async () => {
      attachment.setLoadingOlder(true);
      // Resolve with no window progress while loadingOlder is still true, mimicking
      // Session.loadOlder() catching a failure before React commits loadingOlder=false.
      await Promise.resolve();
    });

    attachment = attachPreviewScroll({
      list: viewport.list,
      column: viewport.column,
      source,
      loadEarlier,
      autoLoad: true,
      loadingOlder: false,
    });

    viewport.setScrollTop(250);
    source.set(makeWindow([4, 5], 2, "replace", true));
    viewport.renderTurns([4, 5]);
    viewport.flushFrames();
    // Let loadEarlier settle and let restoreDepth resume while loadingOlder is still true.
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    // Now commit loadingOlder=false as React would on the subsequent flush.
    attachment.setLoadingOlder(false);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    viewport.flushFrames();

    expect(loadEarlier).toHaveBeenCalledTimes(1);
    attachment.dispose();
  });
});

describe("ChatScrollPositionCache", () => {
  it("caps retained positions at 128 entries and refreshes LRU recency on reads and writes", () => {
    expect(MAX_CHAT_SCROLL_POSITIONS).toBe(128);
    const cache = new ChatScrollPositionCache();

    for (let i = 0; i < MAX_CHAT_SCROLL_POSITIONS; i += 1) {
      cache.set(`sess-${i}` as SessionId, {
        anchorKey: `turn-${i}`,
        anchorOffset: i,
        followBottom: false,
      });
    }
    expect(cache.size).toBe(128);

    // Refresh sess-0 via read so sess-1 becomes the oldest entry.
    expect(cache.get("sess-0" as SessionId)?.anchorOffset).toBe(0);

    // Adding a 129th session evicts sess-1 while keeping refreshed sess-0.
    cache.set("sess-128" as SessionId, {
      anchorKey: "turn-128",
      anchorOffset: 128,
      followBottom: true,
    });
    expect(cache.size).toBe(128);
    expect(cache.get("sess-1" as SessionId)).toBeNull();
    expect(cache.get("sess-0" as SessionId)?.anchorOffset).toBe(0);
    expect(cache.get("sess-128" as SessionId)?.anchorOffset).toBe(128);

    // Writing null deletes the entry cleanly.
    cache.set("sess-0" as SessionId, null);
    expect(cache.get("sess-0" as SessionId)).toBeNull();
    expect(cache.size).toBe(127);
  });
});

interface VirtualPreviewHarness {
  readonly viewport: MockViewport;
  readonly controllerRef: { current: PreviewScrollController };
  readonly followingRef: { current: boolean };
  readonly remeasureSpy: ReturnType<typeof vi.fn>;
  readonly scrollToBottomSpy: ReturnType<typeof vi.fn>;
  readonly cancelPendingAlignSpy: ReturnType<typeof vi.fn>;
  setRows: (turns: readonly number[], heightByTurn?: ReadonlyMap<number, number>) => void;
  setColumnWidth: (width: number) => void;
  triggerResize: () => void;
}

function makeVirtualRow(turn: number): ChatVirtualRow {
  return {
    kind: "node",
    key: `["node","turn-${turn}",null]`,
    nodeKey: `turn-${turn}`,
    nodeKind: "assistant-step",
    compactAnswer: false,
    gapBefore: 0,
    turn,
    isLatestUserInput: false,
    estimatedSize: 200,
  };
}

function createVirtualPreviewHarness(
  initialTurns: readonly number[],
  defaultHeight = 200,
): VirtualPreviewHarness {
  const viewport = createMockViewport(initialTurns, defaultHeight);
  let columnWidth = 400;
  const resizeCallbacks: ResizeObserverCallback[] = [];

  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallbacks.push(cb);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      resizeCallbacks.length = 0;
    }
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);

  viewport.column.getBoundingClientRect = () =>
    ({
      top: -viewport.list.scrollTop,
      bottom: viewport.list.scrollHeight - viewport.list.scrollTop,
      left: 0,
      right: columnWidth,
      width: columnWidth,
      height: viewport.list.scrollHeight,
      x: 0,
      y: -viewport.list.scrollTop,
      toJSON: () => ({}),
    }) as DOMRect;

  let turns = [...initialTurns];
  let heights = new Map<number, number>();
  let rows: ChatVirtualRow[] = turns.map(makeVirtualRow);
  let rowIndex = buildReadOnlyRowIndex(rows);

  const offsets = (): { starts: number[]; total: number } => {
    const starts: number[] = [];
    let cursor = 0;
    for (const turn of turns) {
      starts.push(cursor);
      cursor += heights.get(turn) ?? defaultHeight;
    }
    return { starts, total: cursor };
  };

  let scrollTop = 0;
  const syncScrollHeight = () => {
    const { total } = offsets();
    Object.defineProperty(viewport.list, "scrollHeight", {
      configurable: true,
      get: () => total,
    });
    Object.defineProperty(viewport.list, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, Math.max(0, total - viewport.list.clientHeight)));
      },
    });
  };
  syncScrollHeight();

  const remeasureSpy = vi.fn();
  const scrollToBottomSpy = vi.fn(() => {
    viewport.list.scrollTop = viewport.list.scrollHeight;
  });
  const cancelPendingAlignSpy = vi.fn();

  const controller: PreviewScrollController = {
    virtualized: true,
    get rowIndex() {
      return rowIndex;
    },
    getVisibleRowAtOffset(insetPx = 0) {
      const { starts } = offsets();
      const probe = viewport.list.scrollTop + insetPx;
      for (let i = 0; i < rows.length; i += 1) {
        const start = starts[i]!;
        const size = heights.get(turns[i]!) ?? defaultHeight;
        if (start + size > probe) {
          const row = rows[i]!;
          return {
            index: i,
            row,
            anchorKey: `turn-${turns[i]!}`,
            turn: row.turn,
            offsetFromViewportTop: start - viewport.list.scrollTop,
            turnOffsetFromViewportTop: start - viewport.list.scrollTop,
          };
        }
      }
      return null;
    },
    scrollToAnchorKey(anchorKey, offsetFromViewportTop) {
      const idx = findReadOnlyAnchorRowIndex(rowIndex, anchorKey);
      if (idx < 0) return false;
      const { starts } = offsets();
      viewport.list.scrollTop = starts[idx]! - offsetFromViewportTop;
      return true;
    },
    scrollToTurn(turn, options) {
      const range = rowIndex.turnRanges.get(turn);
      if (range === undefined) return false;
      const { starts } = offsets();
      const offsetInTurn = Math.max(0, options?.offsetInTurnPx ?? 0);
      viewport.list.scrollTop = starts[range.firstIndex]! + offsetInTurn;
      return true;
    },
    scrollToBottom: scrollToBottomSpy,
    remeasure: remeasureSpy,
    cancelPendingAlign: cancelPendingAlignSpy,
  };

  const controllerRef = { current: controller };
  const followingRef = { current: true };

  return {
    viewport,
    controllerRef,
    followingRef,
    remeasureSpy,
    scrollToBottomSpy,
    cancelPendingAlignSpy,
    setRows(nextTurns, heightByTurn) {
      turns = [...nextTurns];
      heights = new Map(heightByTurn);
      rows = turns.map(makeVirtualRow);
      rowIndex = buildReadOnlyRowIndex(rows);
      syncScrollHeight();
    },
    setColumnWidth(width) {
      columnWidth = width;
    },
    triggerResize() {
      for (const cb of [...resizeCallbacks]) {
        cb([], {} as ResizeObserver);
      }
    },
  };
}

describe("attachPreviewScroll (virtualized controller)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preserves reading anchor across prepends with variable row heights", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 11); // turns 11..30
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));

    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    // User scrolls up to Turn 13 + 45px (index 2 * 200 + 45 = 445).
    harness.viewport.setScrollTop(445);
    expect(harness.followingRef.current).toBe(false);

    // Prepend 10 older turns (1..10) with variable heights (e.g. 150px each -> 1500px total).
    const prependedTurns = Array.from({ length: 30 }, (_, i) => i + 1);
    const heights = new Map<number, number>();
    for (let t = 1; t <= 10; t += 1) heights.set(t, 150);
    source.set(makeWindow(prependedTurns, 2, "prepend", false));

    // ResizeObserver firing before React commits rows must NOT drop the pending prepend anchor.
    harness.triggerResize();
    expect(harness.viewport.list.scrollTop).toBe(445);

    // React commits the new virtualized rows and notifies layout.
    harness.setRows(prependedTurns, heights);
    attachment.notifyLayout();

    // Turn 13 now starts at 10 * 150 + 2 * 200 = 1900px, so +45px = 1945px.
    expect(harness.viewport.list.scrollTop).toBe(1945);
    expect(harness.followingRef.current).toBe(false);
    attachment.dispose();
  });

  it("never yanks a scrolled-up reader on streaming appends, and auto-follows when pinned to bottom", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", false));

    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    // Starts following at bottom.
    expect(harness.followingRef.current).toBe(true);
    expect(harness.viewport.list.scrollTop).toBe(20 * 200 - 300);

    // Streaming append while following keeps pinning to bottom.
    const streamed1 = [...initialTurns, 21];
    source.set(makeWindow(streamed1, 2, "append", false));
    harness.setRows(streamed1);
    attachment.notifyLayout();
    expect(harness.viewport.list.scrollTop).toBe(21 * 200 - 300);
    expect(harness.followingRef.current).toBe(true);

    // User scrolls up to read history -> streaming must NEVER yank back to bottom.
    harness.viewport.setScrollTop(620);
    expect(harness.followingRef.current).toBe(false);
    harness.scrollToBottomSpy.mockClear();

    const streamed2 = [...streamed1, 22, 23];
    source.set(makeWindow(streamed2, 3, "append", false));
    harness.setRows(streamed2);
    attachment.notifyLayout();
    harness.triggerResize();
    expect(harness.viewport.list.scrollTop).toBe(620);
    expect(harness.scrollToBottomSpy).not.toHaveBeenCalled();

    // User scrolls back to bottom -> following resumes automatically.
    const floor = 23 * 200 - 300;
    harness.viewport.setScrollTop(floor);
    expect(harness.followingRef.current).toBe(true);

    const streamed3 = [...streamed2, 24];
    source.set(makeWindow(streamed3, 4, "append", false));
    harness.setRows(streamed3);
    attachment.notifyLayout();
    expect(harness.viewport.list.scrollTop).toBe(24 * 200 - 300);

    attachment.dispose();
  });

  it("restores the anchored turn after window replace, remeasures on width resize, and cleans up on dispose", async () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));

    const loadEarlier = vi.fn(async () => {
      harness.setRows(initialTurns);
      source.set(makeWindow(initialTurns, 3, "prepend", false));
    });

    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier,
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    // User reads Turn 4 + 35px (index 3 * 200 + 35 = 635).
    harness.viewport.setScrollTop(635);

    // Sidebar width changes -> triggers virtualizer remeasure without yanking to bottom.
    harness.setColumnWidth(320);
    harness.triggerResize();
    expect(harness.remeasureSpy).toHaveBeenCalledTimes(1);
    expect(harness.viewport.list.scrollTop).toBe(635);

    // Replace shrinks window to latest turns [18, 19, 20].
    source.set(makeWindow([18, 19, 20], 2, "replace", true));
    harness.setRows([18, 19, 20]);
    harness.viewport.flushFrames();
    await Promise.resolve();
    await Promise.resolve();
    harness.viewport.flushFrames();

    expect(loadEarlier).toHaveBeenCalledTimes(1);
    expect(harness.viewport.list.scrollTop).toBe(635);

    // Dispose releases listeners, observer, and source subscription cleanly.
    attachment.dispose();
    expect(harness.cancelPendingAlignSpy).toHaveBeenCalled();

    loadEarlier.mockClear();
    harness.remeasureSpy.mockClear();
    harness.viewport.setScrollTop(0);
    harness.setColumnWidth(500);
    harness.triggerResize();
    source.set(makeWindow([20], 4, "replace", true));
    harness.viewport.flushFrames();
    expect(loadEarlier).not.toHaveBeenCalled();
    expect(harness.remeasureSpy).not.toHaveBeenCalled();
  });

  it("exits tail-following and suppresses eager loadEarlier on programmatic jumps to an upper turn", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));
    const loadEarlier = vi.fn();

    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier,
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    // Starts following at bottom.
    expect(harness.followingRef.current).toBe(true);
    expect(harness.viewport.list.scrollTop).toBe(20 * 200 - 300);
    harness.scrollToBottomSpy.mockClear();

    // Programmatic jump (turn navigator / find) pauses following and jumps to Turn 1 (top = 0).
    attachment.pauseFollowing();
    expect(harness.followingRef.current).toBe(false);
    harness.controllerRef.current.scrollToTurn(1, { insetPx: 0 });
    harness.viewport.list.dispatchEvent(new harness.viewport.dom.window.Event("scroll"));

    // Synchronous notifyLayout() must NOT yank back to bottom or trigger eager loadEarlier().
    attachment.notifyLayout();
    expect(harness.scrollToBottomSpy).not.toHaveBeenCalled();
    expect(harness.viewport.list.scrollTop).toBe(0);
    expect(harness.followingRef.current).toBe(false);
    expect(loadEarlier).not.toHaveBeenCalled();

    // Same guarantee when jumping to a middle row (e.g. Cmd/Ctrl+F hit) after resuming follow.
    attachment.endProgrammaticScroll();
    harness.viewport.setScrollTop(20 * 200 - 300);
    expect(harness.followingRef.current).toBe(true);
    harness.scrollToBottomSpy.mockClear();

    attachment.pauseFollowing();
    harness.controllerRef.current.scrollToAnchorKey("turn-5", 0);
    attachment.notifyLayout();
    expect(harness.scrollToBottomSpy).not.toHaveBeenCalled();
    expect(harness.viewport.list.scrollTop).toBe(4 * 200);
    expect(harness.followingRef.current).toBe(false);

    attachment.dispose();
  });

  it("keeps following through async scroll echoes after growth, passive floor shrinks, and virtualizer reflow writes", async () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));
    const loadEarlier = vi.fn();

    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier,
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    // 1. Initial open lands at bottom (20 * 200 - 300 = 3700).
    expect(harness.followingRef.current).toBe(true);
    expect(harness.viewport.list.scrollTop).toBe(3700);

    // 2. Bottom row expands (e.g., thinking process opened or measured taller) before the
    //    async scroll echo from a virtualizer reconciliation write arrives.
    const expandedHeights = new Map<number, number>([[20, 600]]);
    harness.setRows(initialTurns, expandedHeights); // floor is now 4100
    attachment.recordProgrammaticScroll(3850, "follow");
    harness.viewport.setScrollTop(3850); // async scroll echo with floor - top = 250 > 4
    expect(harness.followingRef.current).toBe(true);

    attachment.notifyLayout();
    expect(harness.viewport.list.scrollTop).toBe(4100);
    expect(harness.followingRef.current).toBe(true);

    // 3. Content shrinks while pinned at bottom (e.g., measured row shorter or RunningStatus
    //    unmounts): browser clamps scrollTop down to the new floor and fires `scroll`.
    const shrunkHeights = new Map<number, number>([[20, 120]]);
    harness.setRows(initialTurns, shrunkHeights); // floor drops from 4100 to 3620
    harness.viewport.setScrollTop(3620); // passive downward clamp to exact new floor
    expect(harness.followingRef.current).toBe(true);

    // 4. Subsequent Host `replace` with fewer turns must NOT trigger restoreDepth or snap up.
    source.set(makeWindow([18, 19, 20], 2, "replace", true));
    harness.setRows([18, 19, 20]);
    attachment.notifyLayout();
    harness.viewport.flushFrames();
    await Promise.resolve();
    expect(loadEarlier).not.toHaveBeenCalled();
    expect(harness.followingRef.current).toBe(true);
    expect(harness.viewport.list.scrollTop).toBe(3 * 200 - 300);

    // 5. Virtualizer reflow write (e.g. anchorTo/threshold transition) while following must not
    //    revoke follow; the subsequent notifyLayout lands cleanly back at the bottom.
    const expandedAgain = Array.from({ length: 22 }, (_, i) => i + 1);
    harness.setRows(expandedAgain); // floor = 4100
    attachment.recordProgrammaticScroll(0, "reflow");
    harness.viewport.setScrollTop(0);
    expect(harness.followingRef.current).toBe(true);
    attachment.notifyLayout();
    expect(harness.viewport.list.scrollTop).toBe(4100);

    // 6. Genuine user upward scroll still detaches immediately, preserves reading position across
    //    updates, and re-attaches when the user scrolls back down to the bottom.
    harness.viewport.setScrollTop(1200);
    expect(harness.followingRef.current).toBe(false);
    harness.scrollToBottomSpy.mockClear();

    harness.setRows([...expandedAgain, 23]);
    attachment.notifyLayout();
    expect(harness.viewport.list.scrollTop).toBe(1200);
    expect(harness.scrollToBottomSpy).not.toHaveBeenCalled();

    const finalFloor = 23 * 200 - 300;
    harness.viewport.setScrollTop(finalFloor);
    expect(harness.followingRef.current).toBe(true);

    attachment.dispose();
  });

  it("consumes an equal-position echo before releasing follow for small reader scrolls", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));
    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    const bottom = harness.viewport.list.scrollTop;
    attachment.recordProgrammaticScroll(bottom, "follow");
    harness.viewport.setScrollTop(bottom);
    harness.viewport.setScrollTop(bottom - 0.75);
    expect(harness.followingRef.current).toBe(false);

    attachment.dispose();
  });

  it("does not treat a reader scroll three pixels above a newly reduced floor as a clamp", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));
    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    harness.setRows(initialTurns, new Map([[20, 500]]));
    attachment.notifyLayout();
    const newFloor = harness.viewport.list.scrollHeight - harness.viewport.list.clientHeight;
    harness.setRows(initialTurns, new Map([[20, 400]]));
    const reducedFloor = harness.viewport.list.scrollHeight - harness.viewport.list.clientHeight;
    expect(reducedFloor).toBe(newFloor - 100);
    harness.viewport.setScrollTop(reducedFloor - 3);
    expect(harness.followingRef.current).toBe(false);

    attachment.dispose();
  });

  it("accumulates consecutive subpixel reader scrolls before releasing follow", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));
    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    const bottom = harness.viewport.list.scrollTop;
    harness.viewport.setScrollTop(bottom);
    harness.viewport.setScrollTop(bottom - 0.4);
    expect(harness.followingRef.current).toBe(true);
    harness.viewport.setScrollTop(bottom - 0.8);
    expect(harness.followingRef.current).toBe(false);

    attachment.dispose();
  });

  it("refreshes the scroll baseline when input precedes a programmatic scroll echo", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));
    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    const bottom = harness.viewport.list.scrollTop;
    harness.viewport.setScrollTop(bottom);
    attachment.recordProgrammaticScroll(bottom - 100, "follow");
    harness.viewport.list.scrollTop = bottom - 100;
    harness.viewport.list.dispatchEvent(new harness.viewport.dom.window.Event("pointerdown"));
    harness.viewport.list.dispatchEvent(new harness.viewport.dom.window.Event("scroll"));
    expect(harness.followingRef.current).toBe(true);

    attachment.dispose();
  });

  it("preserves follow or reading position when clicking to expand a collapsible process block", () => {
    const initialTurns = Array.from({ length: 20 }, (_, i) => i + 1);
    const harness = createVirtualPreviewHarness(initialTurns, 200);
    const source = createSnapshotStore(makeWindow(initialTurns, 1, "replace", true));

    const attachment = attachPreviewScroll({
      list: harness.viewport.list,
      column: harness.viewport.column,
      source,
      loadEarlier: vi.fn(),
      autoLoad: true,
      loadingOlder: false,
      controllerRef: harness.controllerRef,
      followingRef: harness.followingRef,
    });

    // Clicking a collapsible thinking block while pinned at bottom must not revoke follow.
    expect(harness.followingRef.current).toBe(true);
    harness.viewport.list.dispatchEvent(new harness.viewport.dom.window.Event("pointerdown"));
    expect(harness.followingRef.current).toBe(true);
    harness.setRows(initialTurns, new Map([[20, 680]]));
    attachment.notifyLayout();
    expect(harness.followingRef.current).toBe(true);
    expect(harness.viewport.list.scrollTop).toBe(19 * 200 + 680 - 300);

    // Clicking an older collapsible block after scrolling up must stay anchored in place.
    harness.viewport.setScrollTop(1000);
    expect(harness.followingRef.current).toBe(false);
    harness.scrollToBottomSpy.mockClear();

    harness.viewport.list.dispatchEvent(new harness.viewport.dom.window.Event("pointerdown"));
    harness.setRows(initialTurns, new Map([[6, 540]]));
    attachment.notifyLayout();
    expect(harness.followingRef.current).toBe(false);
    expect(harness.viewport.list.scrollTop).toBe(1000);
    expect(harness.scrollToBottomSpy).not.toHaveBeenCalled();

    attachment.dispose();
  });
});
