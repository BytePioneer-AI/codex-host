import { describe, expect, it } from "vitest";
import { computeAnchoredPosition } from "../src/client/chat/MessageRewindControl.tsx";

describe("computeAnchoredPosition", () => {
  it("anchors directly above and right-aligned to the rewind icon so Confirm sits near the cursor", () => {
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
      { width: 292, height: 130 },
      { width: 1280, height: 800 },
    );
    expect(pos.top).toBe(420 - 6 - 130);
    expect(pos.left).toBe(788 - 292);
  });

  it("flips below the button when near the top edge and clamps inside a 390px narrow viewport", () => {
    const trigger = { top: 30, bottom: 58, left: 20, right: 48, width: 28, height: 28 } as DOMRect;
    const pos = computeAnchoredPosition(
      trigger,
      { width: 292, height: 130 },
      { width: 390, height: 844 },
    );
    expect(pos.top).toBe(58 + 6);
    expect(pos.left).toBe(10);
  });
});
