import { afterEach, describe, expect, it } from "vitest";
import {
  clearSettledMarkdownAstCache,
  parseGfmWithMath,
  SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES,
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
  });
});
