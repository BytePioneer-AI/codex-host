// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectDevicesSection,
  setConnectDevicesTab,
} from "../src/client/ConnectDevicesSection.tsx";
import {
  createDesktopConnectDevicesHostAdapter,
  type ConnectDevicesHostAdapter,
} from "../src/client/connect-devices-host-adapter.ts";
import { clearRemotePeersCache } from "../src/client/RemotePeersPanel.tsx";
import { en, zh } from "../src/client/locales.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => {
      root!.unmount();
    });
    root = undefined;
  }
  container?.remove();
  container = undefined;
  clearRemotePeersCache();
  setConnectDevicesTab("share");
  vi.restoreAllMocks();
});

function createTranslator(dict: Record<string, string>) {
  return ((key: string, params?: Record<string, string | number>) => {
    const raw = dict[key] ?? key;
    if (!params) return raw;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_m, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
    );
  }) as Parameters<typeof ConnectDevicesSection>[0]["t"];
}

function renderSection(options: {
  dict: Record<string, string>;
  adapter?: ConnectDevicesHostAdapter;
}): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(ConnectDevicesSection, {
        t: createTranslator(options.dict),
        ...(options.adapter ? { adapter: options.adapter } : {}),
      }),
    );
  });
  return container;
}

describe("ConnectDevicesSection desktop peers scope hint", () => {
  it("shows the neutral scope hint only on the peers tab when mounted in Codex Desktop mode", async () => {
    const desktopAdapter = createDesktopConnectDevicesHostAdapter({
      request: async (method) => {
        if (method === "codexhost/remote-peers/list") {
          return { status: "ok", value: { peers: [] } };
        }
        return {
          status: "ok",
          value: {
            secret: "fixture-token",
            lastUsedAt: null,
            networkUrls: [],
            tailscale: { status: "not-installed" },
          },
        };
      },
    });

    setConnectDevicesTab("share");
    const el = renderSection({ dict: zh, adapter: desktopAdapter });
    await act(async () => {
      await Promise.resolve();
    });
    expect(el.querySelector("[data-desktop-peers-scope-hint]")).toBeNull();

    act(() => {
      setConnectDevicesTab("peers");
    });
    await act(async () => {
      await Promise.resolve();
    });
    const hint = el.querySelector("[data-desktop-peers-scope-hint]");
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toBe(zh["connectDevices.desktopPeersScopeHint"]);

    // Verify English locale as well
    act(() => {
      root!.render(
        createElement(ConnectDevicesSection, {
          t: createTranslator(en),
          adapter: desktopAdapter,
        }),
      );
    });
    expect(el.querySelector("[data-desktop-peers-scope-hint]")?.textContent).toBe(
      en["connectDevices.desktopPeersScopeHint"],
    );
  });

  it("does not show the desktop peers scope hint in default Web mode", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("remote-peers/list")) {
        return new Response(JSON.stringify({ result: { ok: true, value: { peers: [] } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("auth/status")) {
        return new Response(JSON.stringify({ authenticated: true, local: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              secret: "fixture-token",
              lastUsedAt: null,
              networkUrls: [],
              tailscale: { status: "not-installed" },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    setConnectDevicesTab("peers");
    const el = renderSection({ dict: zh });
    await act(async () => {
      await Promise.resolve();
    });
    expect(el.querySelector("[data-remote-peers-panel]")).not.toBeNull();
    expect(el.querySelector("[data-desktop-peers-scope-hint]")).toBeNull();
  });
});
