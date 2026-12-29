import { describe, expect, it } from "vitest";
import {
  computeFlipDeltas,
  computeOriginMorph,
  type MotionRectLike,
} from "../src/client/artifacts/library/use-flip-grid.ts";

describe("computeOriginMorph", () => {
  const container: MotionRectLike = {
    left: 0,
    top: 0,
    width: 1000,
    height: 800,
  };

  it("computes transform-origin percentage and restrained translation offset from a normal card", () => {
    const card: MotionRectLike = {
      left: 100,
      top: 120,
      width: 240,
      height: 160,
    };

    const result = computeOriginMorph(card, container);
    expect(result.hasSourceCard).toBe(true);
    expect(result.transformOrigin).toBe("22% 25%");
    // card center (220, 200), container center (500, 400) -> (-280, -200) * 0.18 = (-50.4, -36)
    expect(result.dx).toBe(-50.4);
    expect(result.dy).toBe(-36);
  });

  it("clamps transform-origin to 8%..92% and translation offset to +-120px near edges", () => {
    const farTopLeft: MotionRectLike = {
      left: -300,
      top: -400,
      width: 100,
      height: 100,
    };
    const topLeftResult = computeOriginMorph(farTopLeft, container);
    expect(topLeftResult).toEqual({
      transformOrigin: "8% 8%",
      dx: -120,
      dy: -120,
      hasSourceCard: true,
    });

    const farBottomRight: MotionRectLike = {
      left: 1400,
      top: 1500,
      width: 100,
      height: 100,
    };
    const bottomRightResult = computeOriginMorph(farBottomRight, container);
    expect(bottomRightResult).toEqual({
      transformOrigin: "92% 92%",
      dx: 120,
      dy: 120,
      hasSourceCard: true,
    });
  });

  it("falls back to a centered reveal when card or container rect is missing or zero-sized", () => {
    const fallback = {
      transformOrigin: "50% 30%",
      dx: 0,
      dy: 0,
      hasSourceCard: false,
    };

    expect(computeOriginMorph(null, container)).toEqual(fallback);
    expect(computeOriginMorph(undefined, container)).toEqual(fallback);
    expect(computeOriginMorph({ left: 10, top: 10, width: 0, height: 120 }, container)).toEqual(
      fallback,
    );
    expect(computeOriginMorph({ left: 10, top: 10, width: 120, height: 0 }, container)).toEqual(
      fallback,
    );
    expect(
      computeOriginMorph(
        { left: 100, top: 100, width: 200, height: 160 },
        { left: 0, top: 0, width: 0, height: 800 },
      ),
    ).toEqual(fallback);
  });
});

describe("computeFlipDeltas", () => {
  it("detects moved cards, ignores sub-pixel jitter below 1px, and skips inserted or removed cards", () => {
    const prev = new Map<string, MotionRectLike>([
      ["moved", { left: 260, top: 40, width: 240, height: 180 }],
      ["jitter", { left: 10, top: 20, width: 240, height: 180 }],
      ["removed", { left: 520, top: 40, width: 240, height: 180 }],
      ["y-only", { left: 10, top: 240, width: 240, height: 180 }],
    ]);

    const next = new Map<string, MotionRectLike>([
      ["moved", { left: 10, top: 220, width: 240, height: 180 }],
      ["jitter", { left: 10.6, top: 19.4, width: 240, height: 180 }],
      ["inserted", { left: 520, top: 220, width: 240, height: 180 }],
      ["y-only", { left: 10.2, top: 40, width: 240, height: 180 }],
    ]);

    const deltas = computeFlipDeltas(prev, next);

    expect(deltas.size).toBe(2);
    expect(deltas.get("moved")).toEqual({ dx: 250, dy: -180 });
    expect(deltas.get("y-only")).toEqual({ dx: -0.2, dy: 200 });
    expect(deltas.has("jitter")).toBe(false);
    expect(deltas.has("removed")).toBe(false);
    expect(deltas.has("inserted")).toBe(false);
  });
});
