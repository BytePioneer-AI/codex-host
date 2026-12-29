import { describe, expect, it } from "vitest";
import {
  MAX_ACTIVE_HTML_PREVIEWS,
  createHtmlFrameLruPool,
  isHtmlFrameLruExempt,
} from "../src/client/ui-cards/html-frame-lru.ts";

describe("html frame LRU pool", () => {
  it("evicts the least recently accessed entry when exceeding maxActive", () => {
    const pool = createHtmlFrameLruPool(MAX_ACTIVE_HTML_PREVIEWS);
    const active = new Map<number, boolean>();
    const setters = Array.from({ length: MAX_ACTIVE_HTML_PREVIEWS + 2 }, (_, i) => {
      const setter = (next: boolean) => {
        active.set(i, next);
      };
      return setter;
    });

    for (let i = 0; i < MAX_ACTIVE_HTML_PREVIEWS; i += 1) {
      pool.activate(setters[i]!);
    }
    expect(pool.size).toBe(MAX_ACTIVE_HTML_PREVIEWS);
    expect(active.get(0)).toBe(true);

    // Touch entry 0 so entry 1 becomes the least recently used.
    pool.touch(setters[0]!);
    pool.activate(setters[MAX_ACTIVE_HTML_PREVIEWS]!);
    expect(pool.size).toBe(MAX_ACTIVE_HTML_PREVIEWS);
    expect(active.get(0)).toBe(true);
    expect(active.get(1)).toBe(false);
    expect(active.get(MAX_ACTIVE_HTML_PREVIEWS)).toBe(true);

    // Re-activating evicted entry 1 evicts entry 2.
    pool.activate(setters[1]!);
    expect(active.get(1)).toBe(true);
    expect(active.get(2)).toBe(false);

    // Touching a non-member does not admit it, and delete removes active entries cleanly.
    pool.touch(setters[MAX_ACTIVE_HTML_PREVIEWS + 1]!);
    expect(pool.size).toBe(MAX_ACTIVE_HTML_PREVIEWS);
    pool.delete(setters[0]!);
    expect(pool.size).toBe(MAX_ACTIVE_HTML_PREVIEWS - 1);
    pool.activate(setters[MAX_ACTIVE_HTML_PREVIEWS + 1]!);
    expect(pool.size).toBe(MAX_ACTIVE_HTML_PREVIEWS);
    expect(active.get(3)).toBe(true);
  });

  it("exempts stages and pending blocking prompts while pooling passive and readonly previews", () => {
    expect(isHtmlFrameLruExempt({ interactionMode: "passive", fillContainer: true })).toBe(true);
    expect(isHtmlFrameLruExempt({ interactionMode: "blocking", readonly: false })).toBe(true);
    expect(isHtmlFrameLruExempt({ interactionMode: "blocking" })).toBe(true);
    expect(isHtmlFrameLruExempt({ interactionMode: "blocking", readonly: true })).toBe(false);
    expect(isHtmlFrameLruExempt({ interactionMode: "passive" })).toBe(false);
  });
});
