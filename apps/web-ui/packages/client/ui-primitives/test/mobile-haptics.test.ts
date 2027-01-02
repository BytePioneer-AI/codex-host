import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileHapticsBridge } from "../src/mobile-haptics.ts";

describe("mobile-haptics", () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(performance, "now").mockReturnValue(10_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  async function loadMobileHaptics(): Promise<typeof import("../src/mobile-haptics.ts")> {
    return import("../src/mobile-haptics.ts");
  }

  function installWindow(bridge?: MobileHapticsBridge | undefined): void {
    Object.defineProperty(globalThis, "window", {
      value: bridge === undefined ? {} : { __codexhostMobileHaptics: bridge },
      configurable: true,
      writable: true,
    });
  }

  it("silently no-ops when window or the native haptics bridge is absent", async () => {
    const {
      triggerMobileHapticImpact,
      triggerMobileHapticNotification,
      triggerMobileHapticSelection,
    } = await loadMobileHaptics();

    Reflect.deleteProperty(globalThis, "window");
    expect(() => triggerMobileHapticImpact("medium")).not.toThrow();
    expect(() => triggerMobileHapticSelection()).not.toThrow();
    expect(() => triggerMobileHapticNotification("error")).not.toThrow();

    installWindow(undefined);
    expect(() => triggerMobileHapticImpact()).not.toThrow();
    expect(() => triggerMobileHapticSelection()).not.toThrow();
    expect(() => triggerMobileHapticNotification("warning")).not.toThrow();
  });

  it("forwards impact, selection, and notification calls to the v1 native bridge", async () => {
    const impact = vi.fn();
    const selection = vi.fn();
    const notification = vi.fn();
    installWindow({ version: 1, impact, selection, notification });
    const {
      triggerMobileHapticImpact,
      triggerMobileHapticNotification,
      triggerMobileHapticSelection,
    } = await loadMobileHaptics();

    triggerMobileHapticImpact();
    triggerMobileHapticImpact("medium");
    triggerMobileHapticImpact("heavy");
    triggerMobileHapticSelection();
    triggerMobileHapticNotification("error");
    triggerMobileHapticNotification("success");

    expect(impact).toHaveBeenNthCalledWith(1, "light");
    expect(impact).toHaveBeenNthCalledWith(2, "medium");
    expect(impact).toHaveBeenNthCalledWith(3, "heavy");
    expect(selection).toHaveBeenCalledTimes(1);
    expect(notification).toHaveBeenNthCalledWith(1, "error");
    expect(notification).toHaveBeenNthCalledWith(2, "success");
  });

  it("feels a result once when its control and its toast both report it", async () => {
    const now = vi.spyOn(performance, "now");
    const notification = vi.fn();
    installWindow({ version: 1, impact: vi.fn(), selection: vi.fn(), notification });
    const { triggerMobileHapticNotification } = await loadMobileHaptics();

    now.mockReturnValue(10_000);
    triggerMobileHapticNotification("success");
    triggerMobileHapticNotification("success");
    expect(notification).toHaveBeenCalledTimes(1);

    now.mockReturnValue(10_600);
    triggerMobileHapticNotification("success");
    triggerMobileHapticNotification("error");
    expect(notification.mock.calls).toEqual([["success"], ["success"], ["error"]]);
  });

  it("swallows errors thrown by a broken native bridge", async () => {
    const impact = vi.fn(() => {
      throw new Error("bridge impact error");
    });
    const selection = vi.fn(() => {
      throw new Error("bridge selection error");
    });
    const notification = vi.fn(() => {
      throw new Error("bridge notification error");
    });
    installWindow({ version: 1, impact, selection, notification });
    const {
      triggerMobileHapticImpact,
      triggerMobileHapticNotification,
      triggerMobileHapticSelection,
    } = await loadMobileHaptics();

    expect(() => triggerMobileHapticImpact("light")).not.toThrow();
    expect(() => triggerMobileHapticSelection()).not.toThrow();
    expect(() => triggerMobileHapticNotification("error")).not.toThrow();
    expect(notification).toHaveBeenCalledTimes(1);
    expect(notification).toHaveBeenCalledWith("error");
  });
});
