// @vitest-environment jsdom

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  HIGHLIGHT_HTML_CACHE_MAX_BYTES,
  HIGHLIGHT_HTML_CACHE_MAX_ENTRIES,
  HIGHLIGHT_LINES_CACHE_MAX_BYTES,
  HIGHLIGHT_LINES_CACHE_MAX_ENTRIES,
  HighlightHtmlCache,
  HighlightLinesCache,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINES,
  StreamingHighlightSession,
  clearHighlightResultCaches,
  getHighlightHtmlCacheStats,
  getHighlightLinesCacheStats,
  highlightLines,
  highlightToHtml,
  isHighlighterReady,
  preloadGrammar,
  resetHighlightHtmlCache,
} from "../src/markdown/highlight.ts";
import {
  KATEX_CACHE_MAX_BYTES,
  KATEX_CACHE_MAX_ENTRIES,
  KatexCache,
  getKatexCacheBytes,
  getKatexCacheSize,
  renderTexToReact,
  resetKatexCache,
} from "../src/markdown/katex.tsx";
import {
  HIGHLIGHTS_PER_FRAME,
  HighlightActivationQueue,
} from "../src/markdown/useViewportHighlighting.ts";

describe("highlight budget guard and bounded HTML LRU", () => {
  beforeAll(async () => {
    expect(await preloadGrammar("ts")).toBe(true);
  });

  beforeEach(() => {
    resetHighlightHtmlCache();
  });

  it("skips Shiki tokenization when exceeding MAX_HIGHLIGHT_CHARS or MAX_HIGHLIGHT_LINES", () => {
    const tooManyChars = `const s = "${"a".repeat(MAX_HIGHLIGHT_CHARS)}";`;
    expect(tooManyChars.length).toBeGreaterThan(MAX_HIGHLIGHT_CHARS);
    expect(highlightToHtml(tooManyChars, "ts")).toBeUndefined();
    expect(highlightLines(tooManyChars, "ts")).toBeUndefined();
    expect(new StreamingHighlightSession().updateFrame(tooManyChars, "ts")).toBeUndefined();
    expect(getHighlightHtmlCacheStats().entries).toBe(0);

    const tooManyLines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, () => "x").join("\n");
    expect(highlightToHtml(tooManyLines, "ts")).toBeUndefined();
    expect(highlightLines(tooManyLines, "ts")).toBeUndefined();
    expect(new StreamingHighlightSession().updateFrame(tooManyLines, "ts")).toBeUndefined();
    expect(getHighlightHtmlCacheStats().entries).toBe(0);

    // Exact line limit (with or without a single trailing newline) still highlights.
    const exactLineLimit = Array.from({ length: MAX_HIGHLIGHT_LINES }, () => "x").join("\n");
    expect(highlightLines(exactLineLimit, "ts")).toHaveLength(MAX_HIGHLIGHT_LINES);
    expect(highlightLines(`${exactLineLimit}\n`, "ts")).toHaveLength(MAX_HIGHLIGHT_LINES);

    // A streaming session that grows past the line limit resets to plain-text fallback.
    const session = new StreamingHighlightSession();
    expect(session.updateFrame("const a = 1;\n", "ts")).toBeDefined();
    expect(session.updateFrame(tooManyLines, "ts")).toBeUndefined();
  });

  it("caches highlightToHtml results by resolved grammar and enforces entry capacity", () => {
    const first = highlightToHtml("const answer = 42;", "ts");
    expect(first).toContain("shiki");
    expect(getHighlightHtmlCacheStats().entries).toBe(1);

    // Equivalent alias resolves to the same grammar key and hits cache without growing entries.
    const second = highlightToHtml("const answer = 42;", "typescript");
    expect(second).toBe(first);
    expect(getHighlightHtmlCacheStats().entries).toBe(1);

    // Filling beyond HIGHLIGHT_HTML_CACHE_MAX_ENTRIES evicts oldest entries.
    for (let index = 0; index < HIGHLIGHT_HTML_CACHE_MAX_ENTRIES + 5; index += 1) {
      expect(highlightToHtml(`const n = ${index};`, "ts")).toContain("shiki");
    }
    expect(getHighlightHtmlCacheStats().entries).toBe(HIGHLIGHT_HTML_CACHE_MAX_ENTRIES);
  });

  it("enforces LRU ordering and byte budgets in HighlightHtmlCache", () => {
    const byCount = new HighlightHtmlCache(2, 1024);
    byCount.set("a", "<pre>a</pre>");
    byCount.set("b", "<pre>b</pre>");
    // Promote "a" to most-recently-used so "b" is evicted next.
    expect(byCount.get("a")).toBe("<pre>a</pre>");
    byCount.set("c", "<pre>c</pre>");
    expect(byCount.size).toBe(2);
    expect(byCount.get("a")).toBe("<pre>a</pre>");
    expect(byCount.get("b")).toBeUndefined();
    expect(byCount.get("c")).toBe("<pre>c</pre>");

    // Byte budget evicts oldest entries and ignores single entries larger than the budget.
    const byBytes = new HighlightHtmlCache(10, 64);
    byBytes.set("k1", "1234567890"); // (2 + 10) * 2 = 24 bytes
    byBytes.set("k2", "1234567890"); // +24 = 48 bytes
    byBytes.set("k3", "1234567890"); // +24 = 72 > 64 -> evicts k1 -> 48 bytes
    expect(byBytes.get("k1")).toBeUndefined();
    expect(byBytes.get("k2")).toBe("1234567890");
    expect(byBytes.get("k3")).toBe("1234567890");
    expect(byBytes.bytes).toBeLessThanOrEqual(64);

    byBytes.set("huge", "x".repeat(40)); // (4 + 40) * 2 = 88 > 64 -> skipped
    expect(byBytes.get("huge")).toBeUndefined();
    expect(byBytes.size).toBe(2);

    // Tightened cache budgets and clearHighlightResultCaches() preserve the Shiki singleton.
    expect(HIGHLIGHT_HTML_CACHE_MAX_ENTRIES).toBe(120);
    expect(HIGHLIGHT_HTML_CACHE_MAX_BYTES).toBe(6 * 1024 * 1024);
    expect(HIGHLIGHT_LINES_CACHE_MAX_ENTRIES).toBe(100);
    expect(HIGHLIGHT_LINES_CACHE_MAX_BYTES).toBe(4 * 1024 * 1024);
    const sampleLine = [[{ text: "const x = 1;", style: { color: "var(--shiki-token-keyword)" } }]];
    const probeLines = new HighlightLinesCache(10, 1024 * 1024);
    probeLines.set("l1", sampleLine);
    const oneLineBytes = probeLines.bytes;
    expect(oneLineBytes).toBeGreaterThan(0);

    const boundedLines = new HighlightLinesCache(10, oneLineBytes * 2);
    boundedLines.set("l1", sampleLine);
    boundedLines.set("l2", sampleLine);
    expect(boundedLines.get("l1")).toBe(sampleLine);
    boundedLines.set("l3", sampleLine);
    expect(boundedLines.size).toBe(2);
    expect(boundedLines.bytes).toBeLessThanOrEqual(oneLineBytes * 2);
    expect(boundedLines.get("l1")).toBe(sampleLine);
    expect(boundedLines.get("l2")).toBeUndefined();
    expect(boundedLines.get("l3")).toBe(sampleLine);
  });

  it("caches highlightLines and renderTexToReact with bounded 200-entry LRUs", () => {
    resetKatexCache();
    try {
      const linesA = highlightLines("const x = 1;\nconst y = 2;", "ts");
      const linesB = highlightLines("const x = 1;\nconst y = 2;", "typescript");
      expect(linesA).toBeDefined();
      expect(linesB).toBe(linesA);
      expect(getHighlightLinesCacheStats().entries).toBe(1);
      for (let i = 0; i < HIGHLIGHT_LINES_CACHE_MAX_ENTRIES + 4; i += 1) {
        expect(highlightLines(`const v = ${i};`, "ts")).toBeDefined();
      }
      expect(getHighlightLinesCacheStats().entries).toBe(HIGHLIGHT_LINES_CACHE_MAX_ENTRIES);

      const tex1 = renderTexToReact("E = mc^2", false);
      const tex2 = renderTexToReact("E = mc^2", false);
      const texDisplay = renderTexToReact("E = mc^2", true);
      expect(tex2).toBe(tex1);
      expect(texDisplay).not.toBe(tex1);
      expect(getKatexCacheSize()).toBe(2);
      for (let i = 0; i < KATEX_CACHE_MAX_ENTRIES + 3; i += 1) {
        renderTexToReact(`x_${i}`, false);
      }
      expect(getKatexCacheSize()).toBe(KATEX_CACHE_MAX_ENTRIES);
      expect(getKatexCacheBytes()).toBeGreaterThan(0);

      // clearHighlightResultCaches empties both highlight caches without disposing Shiki.
      clearHighlightResultCaches();
      expect(getHighlightHtmlCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(getHighlightLinesCacheStats()).toEqual({ entries: 0, bytes: 0 });
      expect(isHighlighterReady()).toBe(true);
      expect(highlightToHtml("const kept = 1;", "ts")).toContain("shiki");

      // resetKatexCache clears entries and zeroes tracked bytes.
      resetKatexCache();
      expect(getKatexCacheSize()).toBe(0);
      expect(getKatexCacheBytes()).toBe(0);

      // Sustained window-hidden event also clears the KaTeX cache.
      renderTexToReact("a^2 + b^2 = c^2", false);
      expect(getKatexCacheSize()).toBe(1);
      window.dispatchEvent(new Event("codexhost:window-hidden-sustained"));
      expect(getKatexCacheSize()).toBe(0);
      expect(getKatexCacheBytes()).toBe(0);
    } finally {
      resetKatexCache();
    }
  });

  it("enforces KaTeX 2 MiB byte cap, LRU eviction, and oversized-entry skip in KatexCache", () => {
    expect(KATEX_CACHE_MAX_ENTRIES).toBe(200);
    expect(KATEX_CACHE_MAX_BYTES).toBe(2 * 1024 * 1024);

    const cache = new KatexCache(10, 1000);
    cache.set("k1", "node-1", 400);
    cache.set("k2", "node-2", 400);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(800);

    // Promote k1 so k2 is evicted when k3 pushes total bytes over 1000.
    expect(cache.get("k1")).toBe("node-1");
    cache.set("k3", "node-3", 400);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(800);
    expect(cache.get("k1")).toBe("node-1");
    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k3")).toBe("node-3");

    // Single entry exceeding maxBytes is skipped without disturbing cached entries.
    cache.set("huge", "node-huge", 1500);
    expect(cache.get("huge")).toBeUndefined();
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(800);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });
});

function createFakeFrames() {
  let nextId = 0;
  const scheduled = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  return {
    scheduled,
    cancelled,
    requestFrame: (cb: FrameRequestCallback) => {
      const id = nextId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id: number) => {
      cancelled.push(id);
      scheduled.delete(id);
    },
    flushNext: () => {
      const first = scheduled.entries().next().value;
      if (first === undefined) return false;
      const [id, cb] = first;
      scheduled.delete(id);
      cb(0);
      return true;
    },
  };
}

describe("HighlightActivationQueue per-frame throttling", () => {
  it("activates at most HIGHLIGHTS_PER_FRAME callbacks per frame and stops once drained", () => {
    expect(HIGHLIGHTS_PER_FRAME).toBe(2);
    const frames = createFakeFrames();
    const queue = new HighlightActivationQueue({
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    });
    const order: number[] = [];
    for (let i = 1; i <= 5; i += 1) {
      queue.enqueue(() => {
        order.push(i);
      });
    }

    // Only one frame is scheduled regardless of batch size.
    expect(frames.scheduled.size).toBe(1);
    expect(order).toEqual([]);

    expect(frames.flushNext()).toBe(true);
    expect(order).toEqual([1, 2]);
    expect(frames.scheduled.size).toBe(1);

    expect(frames.flushNext()).toBe(true);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(frames.scheduled.size).toBe(1);

    expect(frames.flushNext()).toBe(true);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(frames.scheduled.size).toBe(0);
    expect(frames.flushNext()).toBe(false);
  });

  it("skips cancelled tasks, cancels the pending frame when empty, and deduplicates callbacks", () => {
    const frames = createFakeFrames();
    const queue = new HighlightActivationQueue({
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    });
    const called: string[] = [];
    const a = () => {
      called.push("a");
    };
    const b = () => {
      called.push("b");
    };

    // Enqueue and cancel the only task (frame id 0 exercises non-truthy handles).
    queue.enqueue(a);
    expect(frames.scheduled.size).toBe(1);
    queue.cancel(a);
    expect(frames.cancelled).toEqual([0]);
    expect(frames.scheduled.size).toBe(0);

    // Deduplicate repeated enqueue and skip cancelled middle callback.
    queue.enqueue(a);
    queue.enqueue(a);
    queue.enqueue(b);
    queue.cancel(a);
    expect(frames.flushNext()).toBe(true);
    expect(called).toEqual(["b"]);
    expect(frames.scheduled.size).toBe(0);
  });

  it("continues draining remaining tasks on the next frame if one throws", () => {
    const frames = createFakeFrames();
    const queue = new HighlightActivationQueue({
      perFrame: 1,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    });
    const called: string[] = [];
    queue.enqueue(() => {
      throw new Error("boom");
    });
    queue.enqueue(() => {
      called.push("after");
    });

    expect(() => frames.flushNext()).toThrow("boom");
    expect(frames.scheduled.size).toBe(1);
    expect(frames.flushNext()).toBe(true);
    expect(called).toEqual(["after"]);
    expect(frames.scheduled.size).toBe(0);
  });

  it("falls back to immediate execution when requestAnimationFrame is unavailable", () => {
    const queue = new HighlightActivationQueue({
      requestFrame: undefined,
      cancelFrame: undefined,
    });
    let ran = 0;
    const task = () => {
      ran += 1;
    };
    queue.enqueue(task);
    queue.cancel(task);
    expect(ran).toBe(1);
  });
});
