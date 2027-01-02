import { describe, expect, it } from "vitest";
import {
  computeMobileOrbAvoidanceState,
  isChatPanelId,
  isInwardRevealGesture,
} from "../src/client/quota-orb-mobile-avoidance.ts";

describe("quota-orb-mobile-avoidance", () => {
  it("treats regular chat and group chat as chat pages and other panels as non-chat", () => {
    expect(isChatPanelId(null)).toBe(true);
    expect(isChatPanelId("codexhost.group-chat")).toBe(true);
    expect(isChatPanelId("codexhost.artifacts")).toBe(false);
    expect(isChatPanelId("codexhost.roles")).toBe(false);
    expect(isChatPanelId("codexhost.schedules")).toBe(false);
    expect(isChatPanelId("codexhost.web-extensions")).toBe(false);
  });

  it("leaves desktop fine-pointer state untouched", () => {
    expect(
      computeMobileOrbAvoidanceState({
        mobileTouch: false,
        edge: "right",
        dockMode: "tucked",
        nonChatPage: true,
        scrolling: true,
        keyboardOpen: true,
        popoverOpen: false,
        dragging: false,
      }),
    ).toEqual({ mobileRecessed: false, yieldReason: null });
  });

  it("recesses edge-docked tucked orbs on mobile and yields for non-chat, keyboard, and scroll", () => {
    expect(
      computeMobileOrbAvoidanceState({
        mobileTouch: true,
        edge: "right",
        dockMode: "tucked",
        nonChatPage: false,
        scrolling: false,
        keyboardOpen: false,
        popoverOpen: false,
        dragging: false,
      }),
    ).toEqual({ mobileRecessed: true, yieldReason: null });

    expect(
      computeMobileOrbAvoidanceState({
        mobileTouch: true,
        edge: "right",
        dockMode: "tucked",
        nonChatPage: true,
        scrolling: false,
        keyboardOpen: false,
        popoverOpen: false,
        dragging: false,
      }),
    ).toEqual({ mobileRecessed: true, yieldReason: "non-chat" });

    expect(
      computeMobileOrbAvoidanceState({
        mobileTouch: true,
        edge: "left",
        dockMode: "tucked",
        nonChatPage: false,
        scrolling: false,
        keyboardOpen: true,
        popoverOpen: false,
        dragging: false,
      }),
    ).toEqual({ mobileRecessed: true, yieldReason: "keyboard" });

    expect(
      computeMobileOrbAvoidanceState({
        mobileTouch: true,
        edge: "right",
        dockMode: "tucked",
        nonChatPage: false,
        scrolling: true,
        keyboardOpen: false,
        popoverOpen: false,
        dragging: false,
      }),
    ).toEqual({ mobileRecessed: true, yieldReason: "scrolling" });

    // Active popover or drag never yields out from under the user's finger.
    expect(
      computeMobileOrbAvoidanceState({
        mobileTouch: true,
        edge: "right",
        dockMode: "compact",
        nonChatPage: true,
        scrolling: true,
        keyboardOpen: true,
        popoverOpen: true,
        dragging: false,
      }),
    ).toEqual({ mobileRecessed: false, yieldReason: null });
  });

  it("recognizes short inward edge pulls to expand without hijacking reposition drags", () => {
    expect(isInwardRevealGesture({ edge: "right", deltaX: -28, deltaY: 4 })).toBe(true);
    expect(isInwardRevealGesture({ edge: "right", deltaX: -120, deltaY: 4 })).toBe(false);
    expect(isInwardRevealGesture({ edge: "right", deltaX: -10, deltaY: 40 })).toBe(false);
    expect(isInwardRevealGesture({ edge: "left", deltaX: 30, deltaY: -6 })).toBe(true);
    expect(isInwardRevealGesture({ edge: "top", deltaX: 4, deltaY: 26 })).toBe(true);
    expect(isInwardRevealGesture({ edge: "bottom", deltaX: -3, deltaY: -24 })).toBe(true);
    expect(isInwardRevealGesture({ edge: null, deltaX: -30, deltaY: 0 })).toBe(false);
  });
});
