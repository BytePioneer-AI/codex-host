import { describe, expect, it } from "vitest";
import { computeAnchoredPosition } from "../src/client/chat/MessageRewindControl.tsx";

describe("computeAnchoredPosition", () => {
  it("anchors below and right-aligned to the rewind icon when space is available", () => {
    const trigger = {
      top: 420,
      bottom: 448,
      left: 760,
      right: 788,
      width: 28,
      height: 28,
    } as DOMRect;
    const pos = computeAnchoredPosition(
      trigger,
      { width: 236, height: 68 },
      { width: 1280, height: 800 },
    );
    expect(pos.top).toBe(448 + 6);
    expect(pos.left).toBe(788 - 236);
  });

  it("falls back above the button when bottom space is insufficient and clamps inside 390px", () => {
    const trigger = {
      top: 760,
      bottom: 788,
      left: 20,
      right: 48,
      width: 28,
      height: 28,
    } as DOMRect;
    const pos = computeAnchoredPosition(
      trigger,
      { width: 236, height: 68 },
      { width: 390, height: 844 },
    );
    expect(pos.top).toBe(760 - 6 - 68);
    expect(pos.left).toBe(10);
  });
});
