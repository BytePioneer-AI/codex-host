import { describe, expect, it } from "vitest";
import { isPhoneLayoutSize } from "../src/phone-layout.ts";

describe("isPhoneLayoutSize", () => {
  it("treats a narrow window as a phone", () => {
    expect(isPhoneLayoutSize(390, 844, false)).toBe(true);
    expect(isPhoneLayoutSize(639, 800, false)).toBe(true);
  });

  it("keeps a wide desktop window on the desktop shell", () => {
    expect(isPhoneLayoutSize(1280, 800, false)).toBe(false);
    expect(isPhoneLayoutSize(1100, 400, false)).toBe(false);
  });

  it("keeps iPhone landscape on the phone shell", () => {
    expect(isPhoneLayoutSize(932, 430, true)).toBe(true);
    expect(isPhoneLayoutSize(844, 390, true)).toBe(true);
  });

  it("keeps an iPad on the desktop shell", () => {
    expect(isPhoneLayoutSize(768, 1024, true)).toBe(false);
    expect(isPhoneLayoutSize(1024, 768, true)).toBe(false);
  });

  it("ignores an empty measurement", () => {
    expect(isPhoneLayoutSize(0, 0, true)).toBe(false);
  });
});
