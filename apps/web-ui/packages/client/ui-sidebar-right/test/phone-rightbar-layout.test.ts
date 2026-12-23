import { describe, expect, it } from "vitest";
import { phoneRightbarMotionStyle } from "../src/client/shell/SidebarRight.tsx";

describe("phone fullscreen rightbar zero-seam slide motion", () => {
  it("computes 1:1 pure horizontal translate3d at full opacity without per-element scale", () => {
    expect(phoneRightbarMotionStyle(390)).toEqual({
      transform: "translate3d(390px, 0, 0)",
      opacity: "1",
    });
    expect(phoneRightbarMotionStyle(195.256)).toEqual({
      transform: "translate3d(195.26px, 0, 0)",
      opacity: "1",
    });
    expect(phoneRightbarMotionStyle(0)).toEqual({
      transform: "translate3d(0px, 0, 0)",
      opacity: "1",
    });
    expect(phoneRightbarMotionStyle(195).transform).not.toContain("scale(");
  });
});
