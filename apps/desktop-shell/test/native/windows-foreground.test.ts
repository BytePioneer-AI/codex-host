import path from "node:path";

import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";

import { createWindowsForegroundHandoff } from "../../src/main/native/windows-foreground.js";
import type { ShellCoreHostContext } from "../../src/shared/contracts.js";

const installRoot = path.resolve("fake-install");
const home = "http://127.0.0.1:4400";
const requireKoffi = vi.fn();
vi.mock("node:module", () => ({ createRequire: () => requireKoffi }));

function setup(platform: NodeJS.Platform = "win32") {
  const state = {
    focused: true,
    url: `${home}/`,
    permitted: true,
    grantedTo: null as number | null,
  };
  const host = {
    platform,
    getHomeOrigin: () => home,
    getLauncherExecutable: () => path.join(installRoot, "bin/codexhost.exe"),
  } as ShellCoreHostContext;
  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => state.focused,
    webContents: { getURL: () => state.url },
  } as unknown as BrowserWindow;

  requireKoffi.mockImplementation((id: string) => {
    if (id !== path.join(installRoot, "app/web-modules/node_modules/koffi")) throw new Error(id);
    return {
      load(dll: string) {
        if (dll !== "user32.dll") throw new Error(dll);
        return {
          func(signature: string) {
            if (!signature.includes("AllowSetForegroundWindow(")) throw new Error(signature);
            return (pid: number) => {
              if (!state.permitted) return 0;
              state.grantedTo = pid;
              return 1;
            };
          },
        };
      },
    };
  });
  return { state, handoff: createWindowsForegroundHandoff(host, () => win) };
}

describe("Windows foreground handoff", () => {
  it("grants ASFW_ANY from the focused home window and reflects Windows refusal", () => {
    const { state, handoff } = setup();
    expect(handoff()).toBe(true);
    expect(state.grantedTo).toBe(0xffffffff);
    state.permitted = false;
    expect(handoff()).toBe(false);
  });

  it("returns false when Koffi is unavailable", () => {
    const { handoff } = setup();
    requireKoffi.mockImplementationOnce(() => {
      throw new Error("Koffi unavailable");
    });
    expect(handoff()).toBe(false);
  });

  it.each([
    ["linux", true, `${home}/`],
    ["win32", false, `${home}/`],
    ["win32", true, "https://remote-peer.example.com/"],
  ] as const)("does not grant on %s with focused=%s at %s", (platform, focused, url) => {
    const { state, handoff } = setup(platform);
    state.focused = focused;
    state.url = url;
    expect(handoff()).toBe(false);
    expect(state.grantedTo).toBeNull();
  });
});
