import { describe, expect, it } from "vitest";

import { fitWidthZoom } from "../src/client/zoom/ZoomViewport.tsx";

describe("fitWidthZoom", () => {
  it.each([
    ["has no width yet", 0, 1],
    ["is narrower than the image", 390, 342 / 864],
    ["is wider than the image", 1280, 1],
  ])("when the viewport %s", (_case, viewportWidth, expected) => {
    expect(fitWidthZoom(viewportWidth, 864, 48)).toBeCloseTo(expected);
  });
});
