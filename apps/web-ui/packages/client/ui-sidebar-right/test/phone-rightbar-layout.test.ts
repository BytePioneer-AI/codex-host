import { describe, expect, it } from "vitest";
import { phoneRightbarMotionStyle, phoneRightbarWidth } from "../src/client/shell/SidebarRight.tsx";

describe("phone rightbar sizing and zero-seam parallax motion", () => {
  it("sizes phone rightbar to Math.min(332, Math.round(viewport * 0.85)) leaving >=44px peek", () => {
    expect(phoneRightbarWidth(390)).toBe(332);
    expect(390 - phoneRightbarWidth(390)).toBe(58);

    expect(phoneRightbarWidth(320)).toBe(272);
    expect(320 - phoneRightbarWidth(320)).toBe(48);

    expect(phoneRightbarWidth(430)).toBe(332);
    expect(phoneRightbarWidth(767)).toBe(332);
  });

  it("computes pure parallax translate3d + opacity without per-element scale", () => {
    expect(phoneRightbarMotionStyle(332, 332)).toEqual({
      transform: "translate3d(79.68px, 0, 0)",
      opacity: "0.25",
    });
    expect(phoneRightbarMotionStyle(166, 332)).toEqual({
      transform: "translate3d(39.84px, 0, 0)",
      opacity: "0.625",
    });
    expect(phoneRightbarMotionStyle(0, 332)).toEqual({
      transform: "translate3d(0px, 0, 0)",
      opacity: "1",
    });
    expect(phoneRightbarMotionStyle(166, 332).transform).not.toContain("scale(");
  });
});
