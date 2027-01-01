// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeMermaid {
  initialize: ReturnType<typeof vi.fn>;
  detectType: ReturnType<typeof vi.fn>;
  parse: ReturnType<typeof vi.fn>;
  render: ReturnType<typeof vi.fn>;
}

function createFakeMermaid(
  impl?: (id: string, source: string) => Promise<{ svg: string }>,
): FakeMermaid {
  return {
    initialize: vi.fn(),
    detectType: vi.fn(() => "flowchart"),
    parse: vi.fn(async () => ({ diagramType: "flowchart" })),
    render: vi.fn(
      impl ??
        (async (_id: string, source: string) => ({
          svg: `<svg viewBox="0 0 120 60" xmlns="http://www.w3.org/2000/svg"><text>${source}</text></svg>`,
        })),
    ),
  };
}

describe("MermaidImageCache and renderMermaid scheduler", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("mermaid");
    vi.restoreAllMocks();
  });

  it("enforces entry count, byte budget, LRU order, and theme isolation in MermaidImageCache", async () => {
    const { MermaidImageCache, estimateMermaidEntryBytes, mermaidCacheKey } =
      await import("../src/markdown/mermaid.ts");

    const imgA = { src: "data:image/svg+xml;charset=utf-8,A", width: 10, height: 10 };
    const imgB = { src: "data:image/svg+xml;charset=utf-8,B", width: 10, height: 10 };
    const imgC = { src: "data:image/svg+xml;charset=utf-8,C", width: 10, height: 10 };

    const lightKey = mermaidCacheKey("graph LR; A-->B", false);
    const darkKey = mermaidCacheKey("graph LR; A-->B", true);
    expect(lightKey).not.toBe(darkKey);

    const byCount = new MermaidImageCache(2, 100_000);
    byCount.set(lightKey, imgA);
    byCount.set(darkKey, imgB);
    expect(byCount.get(lightKey)).toBe(imgA);
    byCount.set("0\0other", imgC);
    expect(byCount.size).toBe(2);
    expect(byCount.get(darkKey)).toBeUndefined();
    expect(byCount.get(lightKey)).toBe(imgA);
    expect(byCount.get("0\0other")).toBe(imgC);

    const entryBytes = estimateMermaidEntryBytes(lightKey, imgA);
    const byBytes = new MermaidImageCache(10, entryBytes * 2 - 1);
    byBytes.set(lightKey, imgA);
    byBytes.set(darkKey, imgB);
    expect(byBytes.size).toBe(1);
    expect(byBytes.bytes).toBeLessThanOrEqual(entryBytes * 2 - 1);

    const oversized = { src: "x".repeat(entryBytes), width: 10, height: 10 };
    byBytes.set("0\0huge", oversized);
    expect(byBytes.get("0\0huge")).toBeUndefined();
    byBytes.clear();
    expect(byBytes.size).toBe(0);
    expect(byBytes.bytes).toBe(0);
  });

  it("initializes once per theme, re-initializes on theme switch, and caches results per theme", async () => {
    const fake = createFakeMermaid();
    vi.doMock("mermaid", () => ({ default: fake }));
    const { getCachedMermaid, getMermaidCacheStats, renderMermaid, resetMermaidCache } =
      await import("../src/markdown/mermaid.ts");

    const light1 = await renderMermaid("flowchart LR; A-->B", false);
    const light2 = await renderMermaid("flowchart LR; C-->D", false);
    const light1Cached = await renderMermaid("flowchart LR; A-->B", false);
    expect(light1Cached).toBe(light1);
    expect(light2.src).not.toBe(light1.src);
    expect(fake.initialize).toHaveBeenCalledTimes(1);
    expect(fake.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "default" }));
    expect(fake.render).toHaveBeenCalledTimes(2);
    expect(getCachedMermaid("flowchart LR; A-->B", false)).toBe(light1);
    expect(getCachedMermaid("flowchart LR; A-->B", true)).toBeUndefined();

    const dark1 = await renderMermaid("flowchart LR; A-->B", true);
    expect(dark1).not.toBe(light1);
    expect(fake.initialize).toHaveBeenCalledTimes(2);
    expect(fake.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "dark" }));
    expect(getMermaidCacheStats().entries).toBe(3);

    resetMermaidCache();
    expect(getMermaidCacheStats()).toEqual({ entries: 0, bytes: 0 });
  });

  it("deduplicates concurrent renders, skips aborted queued jobs, and yields between renders", async () => {
    const events: string[] = [];
    const fake = createFakeMermaid(async (_id, source) => {
      events.push(`render:${source}`);
      return {
        svg: `<svg viewBox="0 0 100 50" xmlns="http://www.w3.org/2000/svg"><text>${source}</text></svg>`,
      };
    });
    vi.doMock("mermaid", () => ({ default: fake }));
    const { renderMermaid } = await import("../src/markdown/mermaid.ts");

    // Schedule two callers for the same diagram, a skipped diagram, and a second diagram.
    const dupA = new AbortController();
    const dupB = new AbortController();
    const skipped = new AbortController();
    const p1 = renderMermaid("A", false, { signal: dupA.signal });
    const p2 = renderMermaid("A", false, { signal: dupB.signal });
    const pSkip = renderMermaid("SKIP", false, { signal: skipped.signal });
    const p3 = renderMermaid("B", false);

    // Aborting one duplicate waiter keeps the shared job alive for the remaining caller.
    dupA.abort();
    // Aborting the sole waiter for a queued job cancels it before mermaid.render runs.
    skipped.abort();

    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await expect(pSkip).rejects.toMatchObject({ name: "AbortError" });

    // Yield check: macrotask ticks should run between diagrams rather than back-to-back.
    setTimeout(() => events.push("tick"), 0);
    const [imgA, imgB] = await Promise.all([p2, p3]);
    expect(imgA.width).toBe(100);
    expect(imgB.height).toBe(50);
    expect(fake.render).toHaveBeenCalledTimes(2);
    expect(events).toEqual(["render:A", "tick", "render:B"]);
  });

  it("does not cache failed renders and clears cache on sustained window hidden", async () => {
    let shouldFail = true;
    const fake = createFakeMermaid(async (_id, source) => {
      if (shouldFail) throw new Error("transient error");
      return {
        svg: `<svg viewBox="0 0 80 40" xmlns="http://www.w3.org/2000/svg"><text>${source}</text></svg>`,
      };
    });
    vi.doMock("mermaid", () => ({ default: fake }));
    const { getMermaidCacheStats, renderMermaid } = await import("../src/markdown/mermaid.ts");

    await expect(renderMermaid("X", false)).rejects.toThrow("transient error");
    expect(getMermaidCacheStats().entries).toBe(0);

    shouldFail = false;
    const recovered = await renderMermaid("X", false);
    expect(recovered.width).toBe(80);
    expect(getMermaidCacheStats().entries).toBe(1);

    window.dispatchEvent(new Event("codexhost:window-hidden-sustained"));
    expect(getMermaidCacheStats()).toEqual({ entries: 0, bytes: 0 });
  });
});
