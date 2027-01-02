// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { announceMenuOpen, subscribeMenuOpen } from "../src/menu-exclusivity.ts";

describe("menu exclusivity", () => {
  it("notifies other open menus when a new menu opens and ignores self-announcements", () => {
    const menuA = {};
    const menuB = {};
    const closeA = vi.fn();
    const closeB = vi.fn();
    const unsubA = subscribeMenuOpen(menuA, closeA);
    const unsubB = subscribeMenuOpen(menuB, closeB);

    const triggerB = document.createElement("button");
    announceMenuOpen(menuB, triggerB);

    expect(closeA).toHaveBeenCalledTimes(1);
    expect(closeA).toHaveBeenCalledWith(triggerB);
    expect(closeB).not.toHaveBeenCalled();

    unsubA();
    unsubB();
  });
});
