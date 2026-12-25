import { describe, expect, it } from "vitest";

import {
  BADGE_ICON_SIZE,
  formatBadgeLabel,
  formatTrayTooltip,
  premultipliedBgraToRgba,
  renderBadgeRgba,
  renderBadgedTrayIconRgba,
  rgbaToPremultipliedBgra,
} from "../../src/main/native/windows-badge.js";

const pixels = (rgba: Uint8Array) =>
  Array.from({ length: rgba.length / 4 }, (_, index) => rgba.subarray(index * 4, index * 4 + 4));

describe("windows badge renderer", () => {
  it("formats labels with a 99+ cap", () => {
    expect(
      [0, -1, Number.NaN, 1, 9, 10, 99, 100, Number.MAX_SAFE_INTEGER].map(formatBadgeLabel),
    ).toEqual([null, null, null, "1", "9", "10", "99", "99+", "99+"]);
    expect(formatTrayTooltip(0)).toBe("CodexHost");
    expect(formatTrayTooltip(5)).toBe("CodexHost (5)");
    expect(formatTrayTooltip(120)).toBe("CodexHost (99+)");
  });

  it("clears on 0 and renders crisp 32x32 RGBA badges", () => {
    expect(renderBadgeRgba(0)).toBeNull();
    const rendered = [1, 2, 42, 99, 100].map((count) => renderBadgeRgba(count)!);
    for (const rgba of rendered) {
      expect(rgba.length).toBe(BADGE_ICON_SIZE * BADGE_ICON_SIZE * 4);
      // Corners stay transparent outside the circle / pill.
      for (const corner of [
        0,
        BADGE_ICON_SIZE - 1,
        BADGE_ICON_SIZE * (BADGE_ICON_SIZE - 1),
        BADGE_ICON_SIZE ** 2 - 1,
      ]) {
        expect(rgba[corner * 4 + 3]).toBe(0);
      }
      const all = pixels(rgba);
      expect(all.some((p) => p[3] === 255 && p[0]! > 200 && p[1]! < 100 && p[2]! < 100)).toBe(true);
      expect(all.some((p) => p[3] === 255 && p[0]! > 240 && p[1]! > 240 && p[2]! > 240)).toBe(true);
    }
    const [one, two, fortyTwo, ninetyNine, hundred] = rendered;
    expect(one).not.toEqual(two);
    expect(fortyTwo).not.toEqual(ninetyNine);
    expect(ninetyNine).not.toEqual(hundred);
    expect(renderBadgeRgba(999)).toEqual(hundred);
  });

  it("renders distinct glyphs for every digit", () => {
    const rendered = Array.from({ length: 10 }, (_, index) =>
      Buffer.from(renderBadgeRgba(index + 1)!).toString("hex"),
    );
    expect(new Set(rendered).size).toBe(10);
  });

  it("composites the badge into the bottom-right of a tray icon", () => {
    const base = new Uint8Array(32 * 32 * 4);
    base.set([20, 40, 220, 255], 0);
    expect(renderBadgedTrayIconRgba(base, 32, 32, 0)).toBeNull();
    expect(renderBadgedTrayIconRgba(base, 31, 32, 7)).toBeNull();
    const badged = renderBadgedTrayIconRgba(base, 32, 32, 7)!;
    expect(Array.from(badged.subarray(0, 4))).toEqual([20, 40, 220, 255]);
    const redInCorner = pixels(badged).some(
      (p, index) => index % 32 >= 12 && Math.floor(index / 32) >= 12 && p[3]! > 200 && p[0]! > 200,
    );
    expect(redInCorner).toBe(true);
  });

  it("converts between straight RGBA and premultiplied BGRA for nativeImage", () => {
    const rgba = Uint8Array.from([255, 128, 0, 255, 200, 100, 50, 128, 9, 9, 9, 0]);
    const bgra = rgbaToPremultipliedBgra(rgba);
    expect(Array.from(bgra)).toEqual([0, 128, 255, 255, 25, 50, 100, 128, 0, 0, 0, 0]);
    const back = premultipliedBgraToRgba(bgra);
    expect(Array.from(back.subarray(0, 4))).toEqual([255, 128, 0, 255]);
    expect(Math.abs(back[4]! - 200)).toBeLessThanOrEqual(2);
    expect(back[7]).toBe(128);
    expect(Array.from(back.subarray(8))).toEqual([0, 0, 0, 0]);
  });
});
