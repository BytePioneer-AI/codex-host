// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectDevicesSection,
  setConnectDevicesTab,
} from "../src/client/ConnectDevicesSection.tsx";
import {
  LazyConnectDevicesSection,
  loadConnectDevicesSectionWithRetry,
  resetLazyConnectDevicesCacheForTests,
} from "../src/client/LazyConnectDevicesSection.tsx";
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
  resetLazyConnectDevicesCacheForTests();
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

describe("LazyConnectDevicesSection resilience", () => {
  it("retries transient dynamic-import failures before succeeding", async () => {
    let attempts = 0;
    const loaded = await loadConnectDevicesSectionWithRetry(async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error("Unable to preload CSS for /assets/SegmentedTabs.css");
      }
      return ConnectDevicesSection;
    }, [0, 0]);
    expect(attempts).toBe(3);
    expect(loaded).toBe(ConnectDevicesSection);
  });

  it("renders a visible loading status instead of blank and mounts ConnectDevicesSection", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("auth/status")) {
        return new Response(JSON.stringify({ authenticated: true, local: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("remote-peers/list")) {
        return new Response(JSON.stringify({ result: { ok: true, value: { peers: [] } } }), {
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

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(createElement(LazyConnectDevicesSection, { t: createTranslator(zh) }));
    });
    expect(container.querySelector("[data-connect-devices-loading]")?.textContent).toBe(
      zh["connectDevices.loading"],
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.querySelector("[data-connect-devices]")).not.toBeNull();
  });

  it("shows an inline retryable error instead of turning blank when chunk load fails, then recovers on Retry", async () => {
    let fail = true;
    resetLazyConnectDevicesCacheForTests({
      retryDelaysMs: [0],
      loader: async () => {
        if (fail) throw new Error("Tunnel rebound");
        return ConnectDevicesSection;
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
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
      ),
    );

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(createElement(LazyConnectDevicesSection, { t: createTranslator(zh) }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const errBox = container.querySelector("[data-connect-devices-error='load']");
    expect(errBox).not.toBeNull();
    expect(errBox?.textContent).toContain("Tunnel rebound");

    fail = false;
    const retryBtn = errBox?.querySelector("button");
    expect(retryBtn).not.toBeNull();
    act(() => {
      retryBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.querySelector("[data-connect-devices-error]")).toBeNull();
    expect(container.querySelector("[data-connect-devices]")).not.toBeNull();
  });
});
