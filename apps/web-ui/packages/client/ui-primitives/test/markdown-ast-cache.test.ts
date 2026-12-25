import { afterEach, describe, expect, it } from "vitest";
import {
  clearSettledMarkdownAstCache,
  parseGfmWithMath,
  SETTLED_MARKDOWN_AST_CACHE_MAX_BYTES,
  SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES,
  SettledMarkdownAstCache,
  settledMarkdownAstCacheBytes,
  settledMarkdownAstCacheSize,
} from "../src/markdown/parse.ts";

describe("parseGfmWithMath settled AST LRU cache", () => {
  afterEach(() => {
    clearSettledMarkdownAstCache();
  });

  it("reuses cached AST root across identical settled parses", () => {
    const sample = "## Title\n\nFormula $a^2 + b^2 = c^2$ and `code`.";
    const first = parseGfmWithMath(sample);
    const second = parseGfmWithMath(sample);
    expect(second).toBe(first);
    expect(settledMarkdownAstCacheSize()).toBe(1);
  });

  it("evicts least-recently-used entries beyond the bounded cache limit", () => {
    const oldest = parseGfmWithMath("entry-0");
    const refreshed = parseGfmWithMath("entry-1");
    for (let i = 2; i < SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES; i++) {
      parseGfmWithMath(`entry-${i}`);
    }
    // Touch entry-1 so entry-0 remains the oldest entry.
    expect(parseGfmWithMath("entry-1")).toBe(refreshed);
    // Insert one more entry to trigger LRU eviction of entry-0.
    parseGfmWithMath("entry-overflow");
    expect(settledMarkdownAstCacheSize()).toBe(SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES);
    expect(parseGfmWithMath("entry-1")).toBe(refreshed);
    expect(parseGfmWithMath("entry-0")).not.toBe(oldest);
  });

  it("skips caching oversized markdown documents", () => {
    const huge = "a".repeat(130_000);
    const first = parseGfmWithMath(huge);
    const second = parseGfmWithMath(huge);
    expect(second).not.toBe(first);
    expect(settledMarkdownAstCacheSize()).toBe(0);
    expect(settledMarkdownAstCacheBytes()).toBe(0);
  });

  it("enforces deterministic byte-budget LRU eviction in SettledMarkdownAstCache", () => {
    expect(SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES).toBe(120);
    expect(SETTLED_MARKDOWN_AST_CACHE_MAX_BYTES).toBe(4 * 1024 * 1024);
    const rootA = parseGfmWithMath("# Section A\n\nParagraph content A.");
    const rootB = parseGfmWithMath("# Section B\n\nParagraph content B.");
    const rootC = parseGfmWithMath("# Section C\n\nParagraph content C.");
    // Measure two entries' combined budget so a 3rd entry forces LRU eviction.
    const probe = new SettledMarkdownAstCache(10, 1024 * 1024);
    probe.set("a", rootA);
    const singleBytes = probe.bytes;
    expect(singleBytes).toBeGreaterThan(0);

    const bounded = new SettledMarkdownAstCache(10, singleBytes * 2);
    bounded.set("a", rootA);
    bounded.set("b", rootB);
    expect(bounded.get("a")).toBe(rootA); // Promote "a" ahead of "b"
    bounded.set("c", rootC);
    expect(bounded.size).toBe(2);
    expect(bounded.bytes).toBeLessThanOrEqual(singleBytes * 2);
    expect(bounded.get("a")).toBe(rootA);
    expect(bounded.get("b")).toBeUndefined();
    expect(bounded.get("c")).toBe(rootC);

    // Oversized single entry larger than maxBytes is skipped without clearing existing entries.
    const tinyBudget = new SettledMarkdownAstCache(10, Math.floor(singleBytes / 2));
    tinyBudget.set("a", rootA);
    expect(tinyBudget.size).toBe(0);
    expect(tinyBudget.bytes).toBe(0);
  });
});
