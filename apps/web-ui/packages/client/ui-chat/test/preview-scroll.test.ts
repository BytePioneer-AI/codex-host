import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionEventWindow } from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionSeq, type SessionId } from "@deepseek-ai/dsh-session/types";
import { attachPreviewScroll } from "../src/client/chat/use-preview-scroll.ts";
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
