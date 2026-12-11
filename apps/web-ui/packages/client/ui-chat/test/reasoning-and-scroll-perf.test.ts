// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  latestCompletedParagraphFirstLine,
  ReasoningSummaryTracker,
} from "../src/client/chat/ReasoningRow.tsx";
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

describe("ScrollFollow zero read-after-write reflow & ChatViewport scrollable ancestor cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("avoids reading scrollTop synchronously after writing in ScrollFollow.jump()", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const el = document.createElement("div");
    document.body.append(el);
    let scrollTopValue = 100;
    const ops: string[] = [];
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => {
        ops.push("read");
        return scrollTopValue;
      },
      set: (value: number) => {
        ops.push("write");
        scrollTopValue = value;
      },
    });

    const follow = new ScrollFollow(true, 24);
    const unbind = follow.bind(el);
    try {
      const landed = follow.jump(el, { top: 100, floor: 900, height: 400 }, 900);
      expect(landed.top).toBe(900);
      expect(scrollTopValue).toBe(900);
      // Strictly write-only during jump: zero read-after-write forced reflow!
      expect(ops).toEqual(["write"]);

      // Next frame reconciles in read phase without writing.
      expect(frames).toHaveLength(1);
      frames.shift()!(16);
      expect(ops).toEqual(["write", "read"]);
    } finally {
      unbind();
    }
  });

  it("caches scrollable ancestor lookup across repeated wheel events on the same target", () => {
    const scroller = document.createElement("div");
    scroller.setAttribute("data-conversation-scroll", "");
    const list = document.createElement("div");
    const column = document.createElement("div");
    const outer = document.createElement("div");
    const innerScroll = document.createElement("div");
    innerScroll.style.overflowY = "auto";
    const leaf = document.createElement("span");

    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      value: 500,
      writable: true,
    });
    Object.defineProperty(innerScroll, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(innerScroll, "scrollHeight", { configurable: true, value: 400 });
    Object.defineProperty(innerScroll, "scrollTop", {
      configurable: true,
      value: 50,
      writable: true,
    });

    innerScroll.append(leaf);
    outer.append(innerScroll);
    column.append(outer);
    list.append(column);
    scroller.append(list);
    document.body.append(scroller);

    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
    const viewport = new ChatViewport();
    viewport.attach(list, column);

    try {
      // First wheel event populates the ancestor cache (walks leaf -> innerScroll -> outer -> column -> list).
      leaf.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, bubbles: true, cancelable: true }));
      const callsAfterFirst = getComputedStyleSpy.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      // Next 40 wheel events on the same target must hit the cache with ZERO getComputedStyle calls!
      for (let i = 0; i < 40; i += 1) {
        leaf.dispatchEvent(
          new WheelEvent("wheel", { deltaY: 20, bubbles: true, cancelable: true }),
        );
      }
      expect(getComputedStyleSpy.mock.calls.length).toBe(callsAfterFirst);
    } finally {
      viewport.detach();
    }
  });
});
