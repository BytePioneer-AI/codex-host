// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { overlayTopMargin } from "../src/overlay-top-margin.ts";

describe("overlayTopMargin", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-fullscreen");
    document.documentElement.style.removeProperty("--dsh-frame-top-clearance");
  });

  it("returns root clearance plus 20px when non-fullscreen and 20px floor in fullscreen", () => {
    document.documentElement.style.setProperty("--dsh-frame-top-clearance", "48px");
    expect(overlayTopMargin(12)).toBe(68);
    expect(overlayTopMargin(80)).toBe(80);

    document.documentElement.setAttribute("data-fullscreen", "");
    expect(overlayTopMargin(12)).toBe(20);
    expect(overlayTopMargin(28)).toBe(28);
  });

  it("falls back to min when root top clearance is unset", () => {
    expect(overlayTopMargin(12)).toBe(12);
    expect(overlayTopMargin(24)).toBe(24);
  });
});
