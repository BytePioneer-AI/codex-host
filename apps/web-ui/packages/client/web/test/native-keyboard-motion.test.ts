import { describe, expect, it } from "vitest";
import {
  insetAt,
  offsetAt,
  remainingOffsets,
  type KeyboardPath,
} from "../src/native-keyboard/motion.ts";

const opening: KeyboardPath = { startedAt: 0, duration: 300, insets: [0, 200, 290, 300] };
const travel = { layout: 0, ratio: 1 };

describe("native keyboard motion", () => {
  it("interpolates between samples and rests at the last one", () => {
    expect(insetAt(opening, -10)).toBe(0);
    expect(insetAt(opening, 50)).toBe(100);
    expect(insetAt(opening, 150)).toBe(245);
    expect(insetAt(opening, 900)).toBe(300);
  });

  it("moves an element up from where the page lays it out", () => {
    expect(offsetAt({ layout: 0, ratio: 0.5 }, 300)).toBe(-150);
    expect(offsetAt({ layout: 300, ratio: 1 }, 344)).toBe(-44);
  });

  it("starts where the element is and catches up with the keyboard", () => {
    const { duration, offsets } = remainingOffsets(opening, travel, 0, 60);
    expect(duration).toBe(240);
    expect(offsets[0]).toBeCloseTo(0);
    // 160 ms in, past the catch-up: exactly where the keyboard is.
    expect(offsets[2]).toBeCloseTo(-insetAt(opening, 220));
    expect(offsets.at(-1)).toBe(-300);
  });

  it("jumps to the end when the motion is already over", () => {
    expect(remainingOffsets(opening, travel, 0, 400)).toEqual({ duration: 0, offsets: [-300] });
  });

  it("absorbs the start delay by the first 40ms of a closing motion", () => {
    const closing = { ...opening, insets: Array.from({ length: 13 }, (_, i) => 300 - i * 25) };
    const { duration, offsets } = remainingOffsets(closing, travel, -300, 60);
    expect(duration).toBe(240);
    expect(offsets[0]).toBe(-300);
    expect(offsets[2]).toBeCloseTo(-insetAt(closing, 100));
  });
});
