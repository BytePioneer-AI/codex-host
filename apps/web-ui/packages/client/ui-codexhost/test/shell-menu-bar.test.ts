import { describe, expect, it, vi } from "vitest";
import {
  ShellMenuBarIconController,
  getShellMenuBarIconBridge,
  type ShellMenuBarIconBridge,
  type ShellMenuBarIconState,
} from "../src/client/shell-menu-bar.ts";

describe("getShellMenuBarIconBridge", () => {
  it("returns undefined when the macOS desktop bridge is absent or incomplete", () => {
    expect(getShellMenuBarIconBridge(undefined)).toBeUndefined();
    expect(getShellMenuBarIconBridge({} as Window)).toBeUndefined();
    expect(
      getShellMenuBarIconBridge({
        __codexhostMenuBarIcon: {
          getState: () => ({ visible: true }),
          refresh: vi.fn(),
          setVisible: vi.fn(),
        },
      } as unknown as Window),
    ).toBeUndefined();
  });

  it("returns the bridge when every method is present", () => {
    const bridge: ShellMenuBarIconBridge = {
      getState: () => ({ visible: true }),
      refresh: vi.fn(async () => ({ visible: true })),
      setVisible: vi.fn(async (visible) => ({ visible })),
      subscribe: () => () => {},
    };
    expect(getShellMenuBarIconBridge({ __codexhostMenuBarIcon: bridge } as unknown as Window)).toBe(
      bridge,
    );
  });
});

describe("ShellMenuBarIconController", () => {
  it("follows bridge updates, applies toggles, and stops after dispose", async () => {
    const listeners = new Set<(state: ShellMenuBarIconState) => void>();
    let current: ShellMenuBarIconState = { visible: true };
    const bridge: ShellMenuBarIconBridge = {
      getState: () => current,
      refresh: vi.fn(async () => current),
      setVisible: vi.fn(async (visible) => {
        current = { visible };
        return current;
      }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    const controller = new ShellMenuBarIconController(bridge);
    expect(controller.getSnapshot()).toEqual({ visible: true });
    await vi.waitFor(() => expect(bridge.refresh).toHaveBeenCalledTimes(1));

    await controller.setVisible(false);
    expect(bridge.setVisible).toHaveBeenCalledWith(false);
    expect(controller.getSnapshot()).toEqual({ visible: false });

    for (const listener of listeners) listener({ visible: true });
    expect(controller.getSnapshot()).toEqual({ visible: true });

    controller.dispose();
    await controller.setVisible(false);
    expect(bridge.setVisible).toHaveBeenCalledTimes(1);
    for (const listener of listeners) listener({ visible: false });
    expect(controller.getSnapshot()).toEqual({ visible: true });
  });

  it("preserves the last confirmed state when a bridge write fails", async () => {
    const bridge: ShellMenuBarIconBridge = {
      getState: () => ({ visible: true }),
      refresh: vi.fn(async () => ({ visible: true })),
      setVisible: vi.fn(async () => {
        throw new Error("ipc failed");
      }),
      subscribe: () => () => {},
    };
    const controller = new ShellMenuBarIconController(bridge);
    await controller.setVisible(false);
    expect(controller.getSnapshot()).toEqual({ visible: true });
    controller.dispose();
  });
});
