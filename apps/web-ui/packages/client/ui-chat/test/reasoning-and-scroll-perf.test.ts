import { describe, expect, it } from "vitest";
import {
  latestCompletedParagraphFirstLine,
  ReasoningSummaryTracker,
} from "../src/client/chat/ReasoningRow.tsx";
import { ProcessScrollController } from "../src/client/chat/use-process-scroll.ts";
import {
  logicalToRawScrollTop,
  normalizeScrollPosition,
  writeLogicalScrollTop,
} from "../src/client/chat/scroll-metrics.ts";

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

function createMockScrollElement(init: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}) {
  const attrs = new Set<string>();
  return {
    scrollTop: init.scrollTop,
    scrollHeight: init.scrollHeight,
    clientHeight: init.clientHeight,
    hasAttribute: (name: string) => attrs.has(name),
    setAttribute: (name: string) => {
      attrs.add(name);
    },
    removeAttribute: (name: string) => {
      attrs.delete(name);
    },
    closest: () => null,
  };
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

      const tracker = new ReasoningSummaryTracker();
      for (let i = 1; i <= sample.length; i += 1) {
        const prefix = sample.slice(0, i);
        expect(tracker.update(prefix)).toBe(referenceLatestCompletedParagraphFirstLine(prefix));
      }
    }

    const tracker = new ReasoningSummaryTracker();
    expect(tracker.update("Alpha\nbody\n\nBeta\nline")).toBe("Beta");
    expect(tracker.update("Gamma\nline")).toBe("Gamma");
  });

  it("handles a 100 KB incremental reasoning stream in O(N) without quadratic rescanning", () => {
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
    expect(tracker.scannedChars).toBeLessThanOrEqual(fullText.length + 4_096);
    expect(elapsedMs).toBeLessThan(250);

    const singleLine = `${"a".repeat(100_000)}\n`;
    const singleLineTracker = new ReasoningSummaryTracker();
    for (let end = chunkSize; end < singleLine.length; end += chunkSize) {
      expect(singleLineTracker.update(singleLine.slice(0, end))).toBe("");
    }
    expect(singleLineTracker.update(singleLine)).toBe("a".repeat(100_000));
    expect(singleLineTracker.scannedChars).toBeLessThanOrEqual(singleLine.length + 64);
  });
});

describe("Phase 1B reversed process-group scroller & coordinate normalization", () => {
  it("normalizes negative column-reverse scrollTop, preserves WebKit bidirectional rubber-band, and handles running-bottom / history-top / off-bottom anti-drift", () => {
    const atBottom = normalizeScrollPosition(0, 1000, 400, true);
    expect(atBottom).toMatchObject({
      top: 600,
      floor: 600,
      rawTop: 0,
      reversed: true,
      distanceFromTop: 600,
      distanceFromBottom: 0,
      overscrolledTop: false,
      overscrolledBottom: false,
    });

    const atTop = normalizeScrollPosition(-600, 1000, 400, true);
    expect(atTop).toMatchObject({
      top: 0,
      floor: 600,
      rawTop: -600,
      distanceFromTop: 0,
      distanceFromBottom: 600,
      overscrolledTop: false,
      overscrolledBottom: false,
    });

    const topRubberBand = normalizeScrollPosition(-635, 1000, 400, true);
    expect(topRubberBand.overscrolledTop).toBe(true);
    expect(topRubberBand.top).toBe(0);
    expect(topRubberBand.rawTop).toBe(-635);

    const bottomRubberBand = normalizeScrollPosition(28, 1000, 400, true);
    expect(bottomRubberBand.overscrolledBottom).toBe(true);
    expect(bottomRubberBand.top).toBe(600);
    expect(bottomRubberBand.rawTop).toBe(28);

    expect(logicalToRawScrollTop(600, 600, true)).toBe(0);
    expect(logicalToRawScrollTop(0, 600, true)).toBe(-600);
    expect(logicalToRawScrollTop(400, 600, true)).toBe(-200);

    const rubberEl = createMockScrollElement({
      scrollTop: -635,
      scrollHeight: 1000,
      clientHeight: 400,
    });
    rubberEl.setAttribute("data-process-scroll-reversed");
    writeLogicalScrollTop(rubberEl as unknown as HTMLElement, 0);
    expect(rubberEl.scrollTop).toBe(-635);

    // Running group opens at bottom (rawTop = 0) and stays natively pinned on live growth.
    const body = createMockScrollElement({
      scrollTop: 0,
      scrollHeight: 1000,
      clientHeight: 400,
    });
    body.setAttribute("data-process-scroll-reversed");
    const controller = new ProcessScrollController();
    controller.initialize("bottom");
    const openRunningEdges = controller.sync(body as unknown as HTMLElement, "resize");
    expect(body.scrollTop).toBe(0);
    expect(openRunningEdges).toEqual({ canScrollUp: true, canScrollDown: false });

    body.scrollHeight = 1250;
    const afterLiveGrowth = controller.sync(body as unknown as HTMLElement, "resize");
    expect(body.scrollTop).toBe(0);
    expect(afterLiveGrowth).toEqual({ canScrollUp: true, canScrollDown: false });

    // Off-bottom reading anti-drift.
    body.scrollTop = -450;
    const midEdges = controller.sync(body as unknown as HTMLElement, "scroll");
    expect(midEdges).toEqual({ canScrollUp: true, canScrollDown: true });

    body.scrollHeight = 1400;
    const afterOffBottomGrowth = controller.sync(body as unknown as HTMLElement, "resize");
    expect(body.scrollTop).toBe(-600);
    expect(afterOffBottomGrowth).toEqual({ canScrollUp: true, canScrollDown: true });

    // Closed historical group opens at logical top (rawTop = -floor).
    const historyBody = createMockScrollElement({
      scrollTop: 0,
      scrollHeight: 900,
      clientHeight: 400,
    });
    historyBody.setAttribute("data-process-scroll-reversed");
    const historyController = new ProcessScrollController();
    historyController.initialize("top");
    const historyEdges = historyController.sync(historyBody as unknown as HTMLElement, "resize");
    expect(historyBody.scrollTop).toBe(-500);
    expect(historyEdges).toEqual({ canScrollUp: false, canScrollDown: true });
  });
});
