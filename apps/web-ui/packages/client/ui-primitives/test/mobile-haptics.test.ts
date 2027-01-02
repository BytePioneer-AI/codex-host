import { afterEach, describe, expect, it, vi } from "vitest";
import {
  triggerMobileHapticImpact,
  triggerMobileHapticNotification,
  triggerMobileHapticSelection,
  type MobileHapticsBridge,
} from "../src/mobile-haptics.ts";

describe("mobile-haptics", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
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

  function installWindow(bridge?: MobileHapticsBridge | undefined): void {
    Object.defineProperty(globalThis, "window", {
      value: bridge === undefined ? {} : { __codexhostMobileHaptics: bridge },
      configurable: true,
      writable: true,
    });
  }

  it("silently no-ops when window or the native haptics bridge is absent", () => {
    Reflect.deleteProperty(globalThis, "window");
    expect(() => triggerMobileHapticImpact("medium")).not.toThrow();
    expect(() => triggerMobileHapticSelection()).not.toThrow();
    expect(() => triggerMobileHapticNotification("error")).not.toThrow();

    installWindow(undefined);
    expect(() => triggerMobileHapticImpact()).not.toThrow();
    expect(() => triggerMobileHapticSelection()).not.toThrow();
    expect(() => triggerMobileHapticNotification("warning")).not.toThrow();
  });

  it("forwards impact, selection, and notification calls to the v1 native bridge", () => {
    const impact = vi.fn();
    const selection = vi.fn();
    const notification = vi.fn();
    installWindow({ version: 1, impact, selection, notification });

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

  it("feels a result once when its control and its toast both report it", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const notification = vi.fn();
    installWindow({ version: 1, impact: vi.fn(), selection: vi.fn(), notification });

    triggerMobileHapticNotification("success");
    triggerMobileHapticNotification("success");
    expect(notification).toHaveBeenCalledTimes(1);

    now.mockReturnValue(10_600);
    triggerMobileHapticNotification("success");
    triggerMobileHapticNotification("error");
    expect(notification.mock.calls).toEqual([["success"], ["success"], ["error"]]);
    now.mockRestore();
  });

  it("swallows errors thrown by a broken native bridge", () => {
    installWindow({
      version: 1,
      impact: () => {
        throw new Error("bridge impact error");
      },
      selection: () => {
        throw new Error("bridge selection error");
      },
      notification: () => {
        throw new Error("bridge notification error");
      },
    });

    expect(() => triggerMobileHapticImpact("light")).not.toThrow();
    expect(() => triggerMobileHapticSelection()).not.toThrow();
    expect(() => triggerMobileHapticNotification("error")).not.toThrow();
  });
});
