import { describe, expect, it } from "vitest";
import { isAppleTouchDevice, isKeyboardOpen, KEYBOARD_MIN_PX } from "../src/ios-visual-viewport.ts";

describe("isKeyboardOpen", () => {
  it("ignores browser chrome", () => {
    expect(isKeyboardOpen(800, 800 - KEYBOARD_MIN_PX)).toBe(false);
    expect(isKeyboardOpen(0, 400)).toBe(false);
  });

  it("detects a keyboard-sized loss", () => {
    expect(isKeyboardOpen(844, 430)).toBe(true);
  });
});

describe("isAppleTouchDevice", () => {
  it("recognises an iPhone and a desktop-mode iPad", () => {
    expect(
      isAppleTouchDevice({
        userAgent: "iPhone",
        platform: "iPhone",
        maxTouchPoints: 5,
      } as Navigator),
    ).toBe(true);
    expect(
      isAppleTouchDevice({
        userAgent: "Mozilla/5.0",
        platform: "MacIntel",
        maxTouchPoints: 5,
      } as Navigator),
    ).toBe(true);
  });

  it("ignores a desktop Mac", () => {
    expect(
      isAppleTouchDevice({
        userAgent: "Mozilla/5.0",
        platform: "MacIntel",
        maxTouchPoints: 0,
      } as Navigator),
    ).toBe(false);
  });
});
