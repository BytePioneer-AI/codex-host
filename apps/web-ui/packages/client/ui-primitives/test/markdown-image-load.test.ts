import { describe, expect, it } from "vitest";
import { freshImageUrl, nextImageLoad } from "../src/markdown/image-load.ts";

describe("freshImageUrl", () => {
  it("keeps URLs stable when load is omitted or non-positive", () => {
    const base = "http://localhost:4400/api/file?path=%2Ftmp%2Fshot%201.png";
    expect(freshImageUrl(base)).toBe(base);
    expect(freshImageUrl(base, 0)).toBe(base);
    expect(freshImageUrl(base, -1)).toBe(base);
  });

  it("appends a load tag only for positive retry numbers and preserves data/blob URLs", () => {
    const base = "http://localhost:4400/api/file?path=%2Ftmp%2Fshot%201.png";
    const load = nextImageLoad();
    expect(freshImageUrl(base, load)).toBe(`${base}&load=${load}`);
    expect(freshImageUrl("http://localhost:4400/image.png", load)).toBe(
      `http://localhost:4400/image.png?load=${load}`,
    );
    expect(freshImageUrl("data:image/png;base64,AAAA", load)).toBe("data:image/png;base64,AAAA");
    expect(freshImageUrl("blob:http://localhost/123", load)).toBe("blob:http://localhost/123");
  });
});
