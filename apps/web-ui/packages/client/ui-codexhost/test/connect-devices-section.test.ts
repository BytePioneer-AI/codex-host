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
import {
  buildRelayV2AccessLink,
  decodeCompactRelayV2Fragment,
  encodeCompactRelayV2Fragment,
  formatRelayV2LinkDisplay,
  parseRelayV2AccessLink,
} from "../src/client/relay-v2-link.ts";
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

describe("Self-hosted Relay v2 two-step setup UX", () => {
  function makeSelfHostedAdapter(overrides?: {
    relayReason?: "unauthorized";
    v2CustomUrl?: string;
    v2AccessKeyConfigured?: boolean;
  }) {
    const copyText = vi.fn(async () => {});
    const relayCall = vi.fn(async () => ({ status: "off" as const }));
    const accessState = {
      secret: "fixture-token",
      lastUsedAt: null,
      networkUrls: [],
      tailscale: { status: "not-installed" as const },
      relay: {
        state:
          overrides?.relayReason !== undefined
            ? { status: "off" as const, reason: overrides.relayReason }
            : { status: "off" as const },
        enabled: false,
        kind: "self-hosted" as const,
        protocol: "v2" as const,
        officialHost: "relay.chost.dev",
        v2OfficialUrl: "https://ws.chost.dev",
        v2OfficialWebEntryUrl: "https://app.chost.dev",
        ...(overrides?.v2CustomUrl !== undefined ? { v2CustomUrl: overrides.v2CustomUrl } : {}),
        ...(overrides?.v2AccessKeyConfigured !== undefined
          ? { v2AccessKeyConfigured: overrides.v2AccessKeyConfigured }
          : {}),
      },
    };
    const adapter: ConnectDevicesHostAdapter = {
      host: "web",
      accessToken: {
        get: vi.fn(async () => accessState),
        regenerate: vi.fn(async () => accessState),
        lan: vi.fn(async () => ({ changed: false })),
        autostart: vi.fn(async () => ({ status: "off" as const })),
        serve: vi.fn(async () => ({ state: { status: "not-installed" as const } })),
        relay: relayCall,
      },
      remotePeers: {
        list: vi.fn(async () => ({ peers: [] })),
        upgrade: vi.fn(),
        add: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
        reconnect: vi.fn(),
        test: vi.fn(),
        syncMesh: vi.fn(),
        syncLinks: vi.fn(),
        enableRelay: vi.fn(),
        listSshConfigHosts: vi.fn(),
        testSsh: vi.fn(),
        addSsh: vi.fn(),
        installSsh: vi.fn(),
      },
      readAuthStatus: vi.fn(async () => ({ authenticated: true, local: true })),
      runTokenRenewal: vi.fn(async (op) => await op()),
      copyText,
      isWebNotRunningError: () => false,
      isTransientRestartError: () => false,
      canAddRemoteWorkspace: true,
    };
    return { adapter, copyText, relayCall };
  }

  function setInputValue(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("shows Step 1 install command with copy button and Step 2 with a single input by default", async () => {
    const { adapter, copyText, relayCall } = makeSelfHostedAdapter();
    const el = renderSection({ dict: zh, adapter });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to Self-hosted encrypted relay
    const selfHostedRadio = el.querySelector(
      '[data-connect-route="self-hosted-relay"] input[type="radio"]',
    ) as HTMLInputElement;
    act(() => {
      selfHostedRadio.click();
    });

    const setup = el.querySelector("[data-self-relay-v2-setup]");
    expect(setup).not.toBeNull();
    // Legacy bottom help block is not shown for v2
    expect(el.querySelector("[data-self-relay-help]")).toBeNull();

    // Step 1: exact install command + copy button feedback
    const installCmd = setup!.querySelector("[data-self-relay-install-cmd]")?.textContent;
    expect(installCmd).toBe(
      "curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash",
    );
    const copyBtn = [...setup!.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes(zh["connectDevices.selfRelay.v2CopyCmd"]),
    )!;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });
    expect(copyText).toHaveBeenCalledWith(installCmd);
    expect(copyBtn.textContent).toContain(zh["connectDevices.copied"]);

    // Step 2: only ONE input visible by default (access key disclosure collapsed)
    const visibleInputs = setup!.querySelectorAll("input");
    expect(visibleInputs).toHaveLength(1);
    const toggleBtn = setup!.querySelector("[data-self-relay-manual-toggle]") as HTMLButtonElement;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Paste full pairing link (including IP + accessKey + SPKI pin)
    const pin = "A".repeat(43);
    const linkInput = visibleInputs[0]!;
    act(() => {
      setInputValue(linkInput, `https://203.0.113.10:18443#accessKey=chrv2_secret123&pin=${pin}`);
    });
    expect(setup!.textContent).toContain(zh["connectDevices.selfRelay.v2LinkParsed"]);
    // Manual disclosure remains collapsed after pasting a valid pairing link
    expect(setup!.querySelectorAll("input")).toHaveLength(1);

    // Submit extracts URL, accessKey, and pin
    const form = setup!.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(relayCall).toHaveBeenCalledWith(true, {
      kind: "self-hosted",
      protocol: "v2",
      relayUrl: "https://203.0.113.10:18443",
      accessKey: "chrv2_secret123",
      pin,
    });

    // Clicking disclosure toggle reveals manual access key & pin fields
    act(() => {
      toggleBtn.click();
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(setup!.querySelector('input[type="password"]')).not.toBeNull();
    expect(setup!.querySelectorAll("input").length).toBe(3);
  });

  it("auto-expands the manual access key input when relay reports unauthorized", async () => {
    const { adapter } = makeSelfHostedAdapter({
      relayReason: "unauthorized",
      v2CustomUrl: "https://relay.example.com",
      v2AccessKeyConfigured: true,
    });
    const el = renderSection({ dict: en, adapter });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const setup = el.querySelector("[data-self-relay-v2-setup]");
    expect(setup).not.toBeNull();
    const toggleBtn = setup!.querySelector("[data-self-relay-manual-toggle]") as HTMLButtonElement;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(setup!.querySelector('input[type="password"]')).not.toBeNull();
  });

  it("hides internal official relay domains in Official Relay while keeping custom hosts for Self-Hosted Relay", async () => {
    const hostId = "a".repeat(26);
    const officialAccess = {
      secret: "fixture-token",
      lastUsedAt: null,
      networkUrls: [
        {
          kind: "relay" as const,
          url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}`,
        },
      ],
      tailscale: { status: "not-installed" as const },
      relay: {
        state: {
          status: "connected" as const,
          protocol: "v2" as const,
          url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}`,
          hostId,
          relayUrl: "https://ws.chost.dev",
        },
        enabled: true,
        kind: "official" as const,
        protocol: "v2" as const,
        officialHost: "relay.chost.dev",
        v2OfficialUrl: "https://ws.chost.dev",
        v2OfficialWebEntryUrl: "https://app.chost.dev",
      },
    };
    const { adapter } = makeSelfHostedAdapter();
    adapter.accessToken.get = vi.fn(async () => officialAccess);

    const el = renderSection({ dict: zh, adapter });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(el.textContent).not.toContain("ws.chost.dev");
    expect(el.textContent).not.toContain("relay.chost.dev");
    expect(
      formatRelayV2LinkDisplay(
        `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}&key=secret`,
      ),
    ).toBe("https://app.chost.dev/#v=2&host=aaaaaaaaaa…");
    expect(
      formatRelayV2LinkDisplay(
        `https://relay.example.com/#v=2&relay=https%3A%2F%2Frelay.example.com&host=${hostId}&key=secret`,
      ),
    ).toBe("https://relay.example.com/#v=2&relay=relay.example.com&host=aaaaaaaaaa…");
  });

  it("emits and decodes compact #2.<64c> links in relay-v2-link.ts with safe legacy fallback", () => {
    const hostId = "a".repeat(26);
    // 32 deterministic bytes -> canonical 43-char unpadded base64url
    const key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const pin = "f358GxsZGBcWFRQTEhEQDw4NDAsKCQgHBgUEAwIBAAw";

    // Official Relay v2 emits 89-char #2.<64c> omitting ws.chost.dev completely.
    const officialLink = buildRelayV2AccessLink({
      entryUrl: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}`,
      relayUrl: "https://ws.chost.dev",
      hostId,
      secret: key,
    });
    expect(officialLink).toMatch(/^https:\/\/app\.chost\.dev\/#2\.[A-Za-z0-9_-]{64}$/);
    expect(officialLink.length).toBe(89);
    expect(officialLink).not.toContain("ws.chost.dev");
    expect(parseRelayV2AccessLink(officialLink)).toEqual({
      entryOrigin: "https://app.chost.dev",
      entryBaseUrl: "https://app.chost.dev",
      relayUrl: "https://ws.chost.dev",
      relayHost: "ws.chost.dev",
      hostId,
      key,
      compact: true,
    });
    expect(formatRelayV2LinkDisplay(officialLink)).toBe(
      "https://app.chost.dev/#v=2&host=aaaaaaaaaa…",
    );

    // Self-hosted compact with IP + SPKI pin + name preserves &r, &p, &n outside the 48-byte blob.
    const selfIpLink = buildRelayV2AccessLink({
      entryUrl: "https://app.chost.dev",
      relayUrl: "https://198.51.100.42:8443",
      hostId,
      secret: key,
      pin,
      name: "Studio Mac",
      compact: true,
    });
    expect(selfIpLink).toContain("&r=198.51.100.42:8443");
    expect(selfIpLink).toContain(`&p=${pin}`);
    expect(selfIpLink).toContain("&n=Studio%20Mac");
    expect(parseRelayV2AccessLink(selfIpLink)).toEqual({
      entryOrigin: "https://app.chost.dev",
      entryBaseUrl: "https://app.chost.dev",
      relayUrl: "https://198.51.100.42:8443",
      relayHost: "198.51.100.42:8443",
      hostId,
      key,
      pin,
      name: "Studio Mac",
      compact: true,
    });
    expect(formatRelayV2LinkDisplay(selfIpLink)).toBe(
      "https://app.chost.dev/#v=2&relay=198.51.100.42:8443&host=aaaaaaaaaa…",
    );

    // Non-canonical short key cleanly falls back to legacy #v=2&...
    expect(encodeCompactRelayV2Fragment({ hostId, key: "short-fixture-key" })).toBeNull();
    expect(decodeCompactRelayV2Fragment("2.invalid")).toBeNull();
    const fallbackLink = buildRelayV2AccessLink({
      entryUrl: "https://app.chost.dev",
      relayUrl: "https://ws.chost.dev",
      hostId,
      secret: "short-fixture-key",
    });
    expect(fallbackLink).toContain("#v=2&");
    expect(parseRelayV2AccessLink(fallbackLink)?.key).toBe("short-fixture-key");
  });

  it("avoids duplicate idle description on Official Relay v2 and updates Self-Hosted Relay subtitle", async () => {
    const { adapter } = makeSelfHostedAdapter();
    adapter.accessToken.get = vi.fn(async () => ({
      secret: "fixture-token",
      lastUsedAt: null,
      networkUrls: [],
      tailscale: { status: "not-installed" as const },
      relay: {
        state: { status: "off" as const },
        enabled: false,
        kind: "official" as const,
        protocol: "v2" as const,
        officialHost: "relay.chost.dev",
        v2OfficialUrl: "https://ws.chost.dev",
        v2OfficialWebEntryUrl: "https://app.chost.dev",
      },
    }));

    const el = renderSection({ dict: zh, adapter });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const officialRadio = el.querySelector(
      '[data-connect-route="relay"] input[type="radio"]',
    ) as HTMLInputElement;
    expect(officialRadio).not.toBeNull();
    act(() => {
      officialRadio.click();
    });

    // Only one description line on Official Relay v2 when idle (no duplicate v2Off).
    expect(el.textContent).toContain(zh["connectDevices.relay.protocolV2Desc"]);
    expect(el.textContent).not.toContain(zh["connectDevices.relay.v2Off"]);
    // Self-Hosted Relay card subtitle reflects domain or bare IP support.
    expect(zh["connectDevices.selfRelay.summary"]).toBe("自己的服务器，支持域名或纯 IP");
    expect(en["connectDevices.selfRelay.summary"]).toBe(
      "Your own server (domain or IP), no phone app needed",
    );
    expect(el.textContent).toContain("自己的服务器，支持域名或纯 IP");
  });
});
