// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionCard } from "../src/client/ConnectionCard.tsx";
import { ConnectDevicesSection } from "../src/client/ConnectDevicesSection.tsx";
import { resetRelayHealthHistoryCache } from "../src/client/OfficialRelayNodesPanel.tsx";
import {
  RelayControl,
  isSelfHostedRelayOutdated,
  parseRelayHealthHistory,
} from "../src/client/RelayControl.tsx";
import {
  ConnectDevicesAdapterProvider,
  webConnectDevicesHostAdapter,
  type ConnectDevicesHostAdapter,
} from "../src/client/connect-devices-host-adapter.ts";
import { dispatchRelayStateChanged } from "../src/client/relay-migration-events.ts";
import {
  resolveRemotePeerUpgradeDisplay,
  upgradePhaseLabel,
} from "../src/client/RemotePeersPanel.tsx";
import { en, zh } from "./locale-test-dicts.ts";
import {
  buildRelayV2AccessLink,
  decodeCompactRelayV2Fragment,
  encodeCompactRelayV2Fragment,
  formatRelayV2LinkDisplay,
  parseRelayV2AccessLink,
  parseRelayV2Input,
} from "../src/client/relay-v2-link.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("relay-v2-link encoding, decoding, and display formatting", () => {
  it("hides internal official relay domains while keeping custom hosts for Self-Hosted Relay", () => {
    const hostId = "a".repeat(26);
    expect(
      formatRelayV2LinkDisplay(
        `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}&key=secret`,
      ),
    ).toBe("https://app.chost.dev/#v=2&host=aaaaaaaaaa…");
    expect(
      formatRelayV2LinkDisplay(
        `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fhk-1.n.chost.dev&host=${hostId}&key=secret`,
      ),
    ).toBe("https://app.chost.dev/#v=2&host=aaaaaaaaaa…");
    expect(
      formatRelayV2LinkDisplay(
        `https://app.chost.dev/#v=2&relay=https%3A%2F%2F203.0.113.20%3A8443&host=${hostId}&key=secret`,
        { officialNodeUrls: ["https://ws.chost.dev", "https://203.0.113.20:8443"] },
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

    // Non-default official nodes (*.n.chost.dev and catalog official domains) also omit &r= permanently.
    for (const [relayUrl, officialNodeUrls] of [
      ["https://hk-1.n.chost.dev", undefined],
      ["https://jp-1.n.chost.dev", undefined],
      ["https://sg-1.custom-official.chost.dev", ["https://sg-1.custom-official.chost.dev"]],
    ] as const) {
      const nodeLink = buildRelayV2AccessLink({
        entryUrl: `https://app.chost.dev/#v=2&relay=${encodeURIComponent(relayUrl)}&host=${hostId}`,
        relayUrl,
        hostId,
        secret: key,
        officialNodeUrls,
      });
      expect(nodeLink).toMatch(/^https:\/\/app\.chost\.dev\/#2\.[A-Za-z0-9_-]{64}$/);
      expect(nodeLink).not.toContain("&r=");
      expect(parseRelayV2AccessLink(nodeLink)?.relayUrl).toBe("https://ws.chost.dev");
    }

    // Legacy links with &r=hk-1.n.chost.dev and #v=2&relay=... remain 100% parseable.
    const compactPayload = officialLink.split("#")[1]!;
    expect(
      parseRelayV2AccessLink(`https://app.chost.dev/#${compactPayload}&r=hk-1.n.chost.dev`)
        ?.relayUrl,
    ).toBe("https://hk-1.n.chost.dev");
    expect(
      parseRelayV2AccessLink(
        `https://app.chost.dev/#v=2&relay=${encodeURIComponent("https://jp-1.n.chost.dev")}&host=${hostId}&key=${key}`,
      )?.relayUrl,
    ).toBe("https://jp-1.n.chost.dev");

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

  it("parses self-hosted Relay v2 pairing inputs including URL, accessKey, and SPKI pin", () => {
    const pin = "A".repeat(43);
    expect(
      parseRelayV2Input(`https://203.0.113.10:18443#accessKey=chrv2_secret123&pin=${pin}`),
    ).toEqual({
      relayUrl: "https://203.0.113.10:18443",
      accessKey: "chrv2_secret123",
      pin,
      parsedFromFragment: true,
    });
    expect(parseRelayV2Input("https://relay.example.com")).toEqual({
      relayUrl: "https://relay.example.com",
      parsedFromFragment: false,
    });
    expect(parseRelayV2Input("not-a-url")).toBeNull();
  });
});

describe("Self-hosted Relay v2 pairing submission contract", () => {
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
    resetRelayHealthHistoryCache();
    vi.restoreAllMocks();
  });

  it("submits protocol v2 with extracted relayUrl, accessKey, and SPKI pin from a pasted pairing link", async () => {
    const onChange = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "self-hosted",
          protocol: "v2",
          busy: false,
          onChange,
          onRefresh: () => {},
          relay: {
            state: { status: "off" },
            enabled: false,
            kind: "self-hosted",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
          },
          t: ((key: string) => key) as Parameters<typeof RelayControl>[0]["t"],
        }),
      );
    });

    const setup = container.querySelector("[data-self-relay-v2-setup]");
    expect(setup).not.toBeNull();
    const linkInput = setup!.querySelector("input") as HTMLInputElement;
    const pin = "A".repeat(43);

    act(() => {
      setInputValue(linkInput, `https://203.0.113.10:18443#accessKey=chrv2_secret123&pin=${pin}`);
    });

    const form = setup!.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onChange).toHaveBeenCalledWith(true, {
      kind: "self-hosted",
      protocol: "v2",
      relayUrl: "https://203.0.113.10:18443",
      accessKey: "chrv2_secret123",
      pin,
    });
  });

  it("renders specific Relay v2 connection failure hints for each errorCode and has bilingual locales", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const cases: Array<{
      state: Parameters<typeof RelayControl>[0]["relay"]["state"];
      expectedKey: string;
      expectedText: string;
    }> = [
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "timeout",
        },
        expectedKey: "connectDevices.relay.connectionFailed.timeout",
        expectedText: "connectDevices.relay.connectionFailed.timeout",
      },
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "refused",
        },
        expectedKey: "connectDevices.relay.connectionFailed.refused",
        expectedText: "connectDevices.relay.connectionFailed.refused",
      },
      {
        state: { status: "connecting", protocol: "v2", reason: "unreachable", errorCode: "dns" },
        expectedKey: "connectDevices.relay.connectionFailed.dns",
        expectedText: "connectDevices.relay.connectionFailed.dns",
      },
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "tls-pin",
        },
        expectedKey: "connectDevices.relay.connectionFailed.tlsPin",
        expectedText: "connectDevices.relay.connectionFailed.tlsPin",
      },
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "tls-cert",
        },
        expectedKey: "connectDevices.relay.connectionFailed.tlsCert",
        expectedText: "connectDevices.relay.connectionFailed.tlsCert",
      },
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "http-status",
          httpStatus: 502,
        },
        expectedKey: "connectDevices.relay.connectionFailed.httpStatus",
        expectedText: "connectDevices.relay.connectionFailed.httpStatus|502",
      },
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "http-status",
        },
        expectedKey: "connectDevices.relay.connectionFailed.httpStatusGeneric",
        expectedText: "connectDevices.relay.connectionFailed.httpStatusGeneric",
      },
      {
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "network",
        },
        expectedKey: "connectDevices.relay.connectionFailed",
        expectedText: "connectDevices.relay.connectionFailed",
      },
      {
        state: { status: "connecting", protocol: "v2", reason: "unreachable" },
        expectedKey: "connectDevices.relay.connectionFailed",
        expectedText: "connectDevices.relay.connectionFailed",
      },
      {
        state: { status: "connecting", protocol: "v2", reason: "draining" },
        expectedKey: "connectDevices.relay.draining",
        expectedText: "connectDevices.relay.draining",
      },
      {
        state: { status: "connecting", protocol: "v2", reason: "quota-draining" },
        expectedKey: "connectDevices.relay.quotaDraining",
        expectedText: "connectDevices.relay.quotaDraining",
      },
    ];

    for (const { state, expectedKey, expectedText } of cases) {
      expect(en[expectedKey as keyof typeof en]).toBeTruthy();
      expect(zh[expectedKey as keyof typeof zh]).toBeTruthy();

      act(() => {
        root!.render(
          createElement(RelayControl, {
            kind: "self-hosted",
            protocol: "v2",
            busy: false,
            onChange: () => {},
            onRefresh: () => {},
            relay: {
              state,
              enabled: true,
              kind: "self-hosted",
              protocol: "v2",
              officialHost: "relay.chost.dev",
              v2OfficialUrl: "https://ws.chost.dev",
              v2OfficialWebEntryUrl: "https://app.chost.dev",
              v2CustomUrl: "https://203.0.113.10:18443",
            },
            t: ((key: string, params?: Record<string, string>) =>
              params?.status ? `${key}|${params.status}` : key) as Parameters<
              typeof RelayControl
            >[0]["t"],
          }),
        );
      });

      const statusEl = container.querySelector('[role="status"]');
      expect(statusEl?.textContent).toBe(expectedText);
    }
  });

  it("auto-prefetches official nodes when disabled, uses neutral capacity status, highlights active node when connected, and supports re-testing", async () => {
    const initialThreeNodes = [
      {
        id: "us-1",
        url: "https://ws.chost.dev",
        region: "us-west",
        label: "US West",
        tier: "official" as const,
        healthy: false,
        status: "unavailable" as const,
      },
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        region: "hk",
        label: "Hong Kong",
        tier: "official" as const,
        healthy: true,
        accepting: true,
        status: "healthy" as const,
        rttMs: 42,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        region: "jp",
        label: "Japan",
        tier: "official" as const,
        healthy: true,
        accepting: false,
        status: "busy" as const,
        rttMs: 119,
      },
    ];
    let resolvePrefetch!: (nodes: typeof initialThreeNodes) => void;
    const onProbeNodes = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<typeof initialThreeNodes>((resolve) => {
            resolvePrefetch = resolve;
          }),
      )
      .mockResolvedValueOnce(
        initialThreeNodes.map((n) => (n.id === "hk-1" ? { ...n, rttMs: 36 } : n)),
      );
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        nodes: {
          "us-1": { buckets: [...Array(22).fill("ok"), "degraded", "down"] },
          "hk-1": { buckets: Array(24).fill("ok") },
          "jp-1": { buckets: [...Array(22).fill("ok"), "degraded", "ok"] },
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string, vars?: Record<string, unknown>) => {
      const template = zh[key as keyof typeof zh] ?? key;
      if (!vars) return template;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
        template,
      );
    }) as Parameters<typeof RelayControl>[0]["t"];

    // Verify neutral "At capacity" / "已满" copy in both locales.
    expect(en["connectDevices.relay.v2NodeStatusUnavailable"]).toBe("At capacity");
    expect(zh["connectDevices.relay.v2NodeStatusUnavailable"]).toBe("已满");
    expect(en["connectDevices.relay.v2NodeStatusHealthy"]).toBe("Ready");
    expect(zh["connectDevices.relay.v2NodeStatusHealthy"]).toBe("可用");
    expect(en["connectDevices.relay.v2NodeCurrent"]).toBe("Active");
    expect(zh["connectDevices.relay.v2NodeCurrent"]).toBe("当前");

    const onChange = vi.fn();
    // Disabled official Relay v2 with no cached nodes -> auto-prefetches and shows 3-card skeleton first.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange,
          onRefresh: () => {},
          onProbeNodes,
          relay: {
            state: { status: "off" },
            enabled: false,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
          },
          t,
        }),
      );
    });

    expect(onProbeNodes).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-relay-v2-nodes-skeleton]")).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Resolving prefetch immediately renders the flat 3-node card grid below the top enable bar.
    await act(async () => {
      resolvePrefetch(initialThreeNodes);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const offBar = container.querySelector("[data-relay-v2-off-bar]");
    const nodesRoot = container.querySelector("[data-relay-v2-nodes]");
    expect(offBar).not.toBeNull();
    expect(nodesRoot).not.toBeNull();
    expect(
      Boolean(offBar!.compareDocumentPosition(nodesRoot!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    const enableBtn = offBar!.querySelector("[data-relay-v2-enable]") as HTMLButtonElement;
    expect(enableBtn).not.toBeNull();
    act(() => {
      enableBtn.click();
    });
    expect(onChange).toHaveBeenCalledWith(true, { kind: "official", protocol: "v2" });

    const grid = container.querySelector("[data-relay-v2-nodes-grid]");
    expect(grid).not.toBeNull();
    expect(container.querySelector("[data-relay-v2-nodes-skeleton]")).toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector("input[type='checkbox']")).toBeNull();
    expect(container.textContent).toContain("官方节点 · 自动优选");
    expect(container.textContent).toContain("3 节点");

    const usCard = grid!.querySelector('[data-relay-v2-node-row="us-1"]');
    expect(usCard?.getAttribute("data-node-status")).toBe("unavailable");
    expect(usCard?.querySelector("[data-badge-tone]")?.getAttribute("data-badge-tone")).toBe(
      "capacity",
    );
    expect(usCard?.textContent).toContain("US West");
    expect(usCard?.textContent).toContain("已满");
    expect(usCard?.textContent).toContain("—");
    expect(usCard?.textContent).not.toContain("不可用");
    expect(usCard?.querySelector('[data-relay-v2-health-bar="us-1"]')?.children.length).toBe(24);

    const hkCard = grid!.querySelector('[data-relay-v2-node-row="hk-1"]');
    expect(hkCard?.querySelector("[data-badge-tone]")?.getAttribute("data-badge-tone")).toBe(
      "healthy",
    );
    expect(hkCard?.textContent).toContain("可用");
    expect(hkCard?.textContent).toContain("42 ms");
    expect(hkCard?.querySelector('[data-relay-v2-health-bar="hk-1"]')?.children.length).toBe(24);

    const jpCard = grid!.querySelector('[data-relay-v2-node-row="jp-1"]');
    expect(jpCard?.querySelector("[data-badge-tone]")?.getAttribute("data-badge-tone")).toBe(
      "busy",
    );
    expect(jpCard?.textContent).toContain("繁忙");
    expect(jpCard?.textContent).toContain("119 ms");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://ext-stats.chost.dev/v1/relay/health.json",
    );

    // Clicking Re-test triggers onProbeNodes and updates cached latencies in place.
    const retestBtn = container.querySelector("[data-relay-v2-retest]") as HTMLButtonElement;
    expect(retestBtn).not.toBeNull();
    await act(async () => {
      retestBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onProbeNodes).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-relay-v2-node-row="hk-1"]')?.textContent).toContain(
      "36 ms",
    );

    // Connected official Relay v2 highlights the active node in place with "active" badge tone.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes,
          relay: {
            state: {
              status: "connected",
              protocol: "v2",
              url: "https://app.chost.dev/#v=2&host=aaaaaaaaaaaaaaaaaaaaaaaaaa",
              hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
              relayUrl: "https://hk-1.n.chost.dev",
              nodeId: "hk-1",
              nodeLabel: "Hong Kong",
            },
            enabled: true,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2Nodes: initialThreeNodes,
          },
          t,
        }),
      );
    });

    const activeHkCard = container.querySelector('[data-relay-v2-node-row="hk-1"]');
    expect(activeHkCard?.getAttribute("data-current")).toBe("true");
    expect(activeHkCard?.querySelector("[data-badge-tone]")?.getAttribute("data-badge-tone")).toBe(
      "active",
    );
    expect(activeHkCard?.textContent).toContain("当前");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const fetchInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(fetchInit?.cache).toBeUndefined();

    // Unmounting and remounting within the 5-minute TTL reuses the cached health history without hitting CF again.
    act(() => {
      root!.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange,
          onRefresh: () => {},
          onProbeNodes,
          relay: {
            state: { status: "off" },
            enabled: false,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2Nodes: initialThreeNodes,
          },
          t,
        }),
      );
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-relay-v2-health-bar="hk-1"]')?.children.length).toBe(24);

    // Health parser tolerates array/object shapes and pads short histories cleanly.
    const parsed = parseRelayHealthHistory({
      nodes: [{ id: "sg-1", buckets: ["ok", "down", "bad-val"] }],
    });
    expect(parsed.get("sg-1")?.length).toBe(24);
    expect(parsed.get("sg-1")?.slice(-3)).toEqual(["ok", "down", "unknown"]);
  });

  it("does not cancel an in-flight auto-probe when parent callbacks change and clears loading state", async () => {
    const probedNodes = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        label: "Hong Kong",
        tier: "official" as const,
        healthy: true,
        status: "healthy" as const,
        rttMs: 42,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        label: "Japan",
        tier: "official" as const,
        healthy: true,
        status: "healthy" as const,
        rttMs: 88,
      },
    ];
    let resolveProbe!: (nodes: typeof probedNodes) => void;
    const firstProbe = vi.fn(
      () =>
        new Promise<typeof probedNodes>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const secondProbe = vi.fn().mockResolvedValue([]);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string, vars?: Record<string, unknown>) => {
      const template = zh[key as keyof typeof zh] ?? key;
      if (!vars) return template;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
        template,
      );
    }) as Parameters<typeof RelayControl>[0]["t"];

    const baseRelay = {
      state: { status: "off" as const },
      enabled: false,
      kind: "official" as const,
      protocol: "v2" as const,
      officialHost: "relay.chost.dev",
      v2OfficialUrl: "https://ws.chost.dev",
      v2OfficialWebEntryUrl: "https://app.chost.dev",
    };

    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes: firstProbe,
          relay: baseRelay,
          t,
        }),
      );
    });

    expect(firstProbe).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-relay-v2-nodes-skeleton]")).not.toBeNull();

    // Parent re-renders with new inline callbacks while the initial probe is still pending.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes: secondProbe,
          relay: { ...baseRelay },
          t,
        }),
      );
    });

    expect(secondProbe).not.toHaveBeenCalled();

    await act(async () => {
      resolveProbe(probedNodes);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("[data-relay-v2-nodes-skeleton]")).toBeNull();
    expect(container.querySelector("[data-relay-v2-nodes-grid]")).not.toBeNull();
    expect(container.querySelector("[data-relay-v2-retest]")?.getAttribute("aria-busy")).toBe(
      "false",
    );
    expect(container.querySelector('[data-relay-v2-node-row="hk-1"]')?.textContent).toContain(
      "42 ms",
    );
  });

  it("prefers newer manual re-test results over stale complete props until a newer refresh snapshot arrives", async () => {
    const initialPropNodes = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        label: "Hong Kong",
        tier: "official" as const,
        healthy: true,
        status: "healthy" as const,
        rttMs: 42,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        label: "Japan",
        tier: "official" as const,
        healthy: true,
        status: "healthy" as const,
        rttMs: 119,
      },
    ];
    const retestNodes = initialPropNodes.map((n) => (n.id === "hk-1" ? { ...n, rttMs: 36 } : n));
    const refreshedNodes = [
      { ...initialPropNodes[0]!, rttMs: 55 },
      { ...initialPropNodes[1]!, status: "busy" as const, rttMs: 132 },
    ];
    const onProbeNodes = vi.fn().mockResolvedValueOnce(retestNodes);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string, vars?: Record<string, unknown>) => {
      const template = zh[key as keyof typeof zh] ?? key;
      if (!vars) return template;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
        template,
      );
    }) as Parameters<typeof RelayControl>[0]["t"];

    const baseRelay = {
      state: { status: "off" as const },
      enabled: false,
      kind: "official" as const,
      protocol: "v2" as const,
      officialHost: "relay.chost.dev",
      v2OfficialUrl: "https://ws.chost.dev",
      v2OfficialWebEntryUrl: "https://app.chost.dev",
    };

    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes,
          relay: { ...baseRelay, v2Nodes: initialPropNodes },
          t,
        }),
      );
    });

    expect(container.querySelector('[data-relay-v2-node-row="hk-1"]')?.textContent).toContain(
      "42 ms",
    );

    const retestBtn = container.querySelector("[data-relay-v2-retest]") as HTMLButtonElement;
    await act(async () => {
      retestBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Even while propOfficialNodes still carries the old complete RTT snapshot (e.g. refresh failed),
    // the newer manual re-test result wins.
    expect(container.querySelector('[data-relay-v2-node-row="hk-1"]')?.textContent).toContain(
      "36 ms",
    );

    // Once a subsequent refresh delivers a newer v2Nodes snapshot, catalog and status updates apply.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes,
          relay: { ...baseRelay, v2Nodes: refreshedNodes },
          t,
        }),
      );
    });

    expect(container.querySelector('[data-relay-v2-node-row="hk-1"]')?.textContent).toContain(
      "55 ms",
    );
    expect(
      container.querySelector('[data-relay-v2-node-row="jp-1"]')?.getAttribute("data-node-status"),
    ).toBe("busy");
  });

  it("hides multi-node UI for single-node catalogs and self-hosted tab, while showcasing official nodes when viewing the Official tab", async () => {
    const officialPreviewNodes = [
      {
        id: "hk-1",
        url: "https://hk-1.n.chost.dev",
        label: "Hong Kong",
        tier: "official" as const,
        healthy: true,
        status: "healthy" as const,
        rttMs: 28,
      },
      {
        id: "jp-1",
        url: "https://jp-1.n.chost.dev",
        label: "Tokyo",
        tier: "official" as const,
        healthy: true,
        status: "healthy" as const,
        rttMs: 56,
      },
    ];
    const onProbeNodes = vi.fn().mockResolvedValue(officialPreviewNodes);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        nodes: { "hk-1": ["ok", "ok"], "jp-1": ["ok", "ok"] },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string) => zh[key as keyof typeof zh] ?? key) as Parameters<
      typeof RelayControl
    >[0]["t"];

    // Single-node catalog renders nothing extra and never fetches health history.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes,
          relay: {
            state: { status: "off" },
            enabled: false,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2Nodes: [
              {
                id: "us-1",
                url: "https://ws.chost.dev",
                label: "US West",
                tier: "official",
                healthy: true,
                status: "healthy",
                rttMs: 148,
              },
            ],
          },
          t,
        }),
      );
    });
    expect(container.querySelector("[data-relay-v2-nodes]")).toBeNull();
    expect(onProbeNodes).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Viewing the Self-Hosted tab never mounts the official node showcase or queries official endpoints.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "self-hosted",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes,
          relay: {
            state: { status: "connected", protocol: "v2", url: "https://relay.example.com" },
            enabled: true,
            kind: "self-hosted",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2CustomUrl: "https://relay.example.com",
          },
          t,
        }),
      );
    });
    expect(container.querySelector("[data-relay-v2-nodes]")).toBeNull();
    expect(onProbeNodes).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Switching to the Official tab showcases official multi-node cards even while self-hosted is enabled.
    await act(async () => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          busy: false,
          onChange: () => {},
          onRefresh: () => {},
          onProbeNodes,
          relay: {
            state: { status: "connected", protocol: "v2", url: "https://relay.example.com" },
            enabled: true,
            kind: "self-hosted",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2CustomUrl: "https://relay.example.com",
          },
          t,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onProbeNodes).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-relay-v2-node-row="hk-1"]')).not.toBeNull();
    expect(container.querySelector('[data-relay-v2-node-row="jp-1"]')).not.toBeNull();
  });

  it("defaults both Official and Self-Hosted cards to Relay v2 when relay is disabled even with saved legacy v1 fields", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string) => key) as Parameters<typeof ConnectionCard>[0]["t"];

    act(() => {
      root!.render(
        createElement(ConnectionCard, {
          data: {
            secret: "test-secret",
            lastUsedAt: null,
            networkUrls: [],
            tailscale: { status: "not-installed" },
            relay: {
              state: { status: "off" },
              enabled: false,
              kind: "self-hosted",
              protocol: "v1",
              officialHost: "relay.chost.dev",
              officialHostname: "abc.r.chost.dev",
              customHost: "relay.example.com",
              customHostname: "mac.example.com",
              v2OfficialUrl: "https://ws.chost.dev",
              v2OfficialWebEntryUrl: "https://app.chost.dev",
            },
          },
          busy: false,
          restarting: false,
          onEnable: () => {},
          onRelay: () => {},
          onRefresh: () => {},
          t,
        }),
      );
    });

    // Official card starts selected and defaults to v2 despite saved officialHostname + protocol "v1".
    expect(
      container.querySelector("[data-relay-protocol]")?.getAttribute("data-relay-protocol"),
    ).toBe("v2");

    // Clicking Self-Hosted card renders v2 setup flow instead of the legacy v1 domain/name form.
    const selfHostedRadio = container.querySelector(
      '[data-connect-route="self-hosted-relay"] input[type="radio"]',
    ) as HTMLInputElement;
    expect(selfHostedRadio).not.toBeNull();
    act(() => {
      selfHostedRadio.click();
    });

    expect(
      container.querySelector("[data-relay-protocol]")?.getAttribute("data-relay-protocol"),
    ).toBe("v2");
    expect(container.querySelector("[data-self-relay-v2-setup]")).not.toBeNull();
    expect(container.querySelector('input[placeholder="example.com"]')).toBeNull();
    expect(container.querySelector('input[placeholder="mycomputer"]')).toBeNull();
    expect(container.querySelector("[data-self-relay-help]")).toBeNull();
  });

  it("keeps active Official v1 on v1 with upgrade path while showing v2 when switching to Self-Hosted", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string) => key) as Parameters<typeof ConnectionCard>[0]["t"];

    act(() => {
      root!.render(
        createElement(ConnectionCard, {
          data: {
            secret: "test-secret",
            lastUsedAt: null,
            networkUrls: [{ kind: "relay", url: "https://abc.r.chost.dev/" }],
            tailscale: { status: "not-installed" },
            relay: {
              state: { status: "connected", url: "https://abc.r.chost.dev/" },
              enabled: true,
              kind: "official",
              protocol: "v1",
              officialHost: "relay.chost.dev",
              officialHostname: "abc.r.chost.dev",
              customHost: "relay.example.com",
              v2OfficialUrl: "https://ws.chost.dev",
              v2OfficialWebEntryUrl: "https://app.chost.dev",
            },
          },
          busy: false,
          restarting: false,
          onEnable: () => {},
          onRelay: () => {},
          onRefresh: () => {},
          onOpenV2Migration: () => {},
          t,
        }),
      );
    });

    // Active Official v1 remains on v1 with the v2 migration card visible.
    expect(
      container.querySelector("[data-relay-protocol]")?.getAttribute("data-relay-protocol"),
    ).toBe("v1");
    expect(container.querySelector("[data-relay-v2-upgrade-card]")).not.toBeNull();

    // Switching to the inactive Self-Hosted card renders v2 setup instead of leaking v1.
    const selfHostedRadio = container.querySelector(
      '[data-connect-route="self-hosted-relay"] input[type="radio"]',
    ) as HTMLInputElement;
    expect(selfHostedRadio).not.toBeNull();
    act(() => {
      selfHostedRadio.click();
    });

    expect(
      container.querySelector("[data-relay-protocol]")?.getAttribute("data-relay-protocol"),
    ).toBe("v2");
    expect(container.querySelector("[data-self-relay-v2-setup]")).not.toBeNull();
    expect(container.querySelector('input[placeholder="example.com"]')).toBeNull();

    // Switching back to Official returns to active v1.
    const officialRadio = container.querySelector(
      '[data-connect-route="relay"] input[type="radio"]',
    ) as HTMLInputElement;
    expect(officialRadio).not.toBeNull();
    act(() => {
      officialRadio.click();
    });

    expect(
      container.querySelector("[data-relay-protocol]")?.getAttribute("data-relay-protocol"),
    ).toBe("v1");
    expect(container.querySelector("[data-relay-v2-upgrade-card]")).not.toBeNull();
  });
});

describe("RemotePeersPanel upgrade display state", () => {
  const t = ((key: string, vars?: Record<string, unknown>) => {
    const template = zh[key as keyof typeof zh] ?? key;
    if (!vars) return template;
    return Object.entries(vars).reduce(
      (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
      template,
    );
  }) as Parameters<typeof upgradePhaseLabel>[1];

  const longError =
    "Launcher exited before the background Updater started; updater log: /Users/example/.codexhost/logs/updater.log";

  it("shows starting phase and hides stale failure row while a retry request is pending", () => {
    const failedUpgrade = {
      phase: "failed" as const,
      path: "peer-api" as const,
      error: longError,
      updatedAt: 1_700_000_000_000,
    };

    expect(
      resolveRemotePeerUpgradeDisplay(failedUpgrade, {
        requestPending: false,
        dismissed: false,
        t,
      }),
    ).toEqual({
      upgrading: false,
      activeUpgradePhase: undefined,
      activeUpgradeLabel: undefined,
      upgradeSucceeded: false,
      upgradeFailed: true,
    });

    expect(
      resolveRemotePeerUpgradeDisplay(failedUpgrade, {
        requestPending: true,
        dismissed: false,
        t,
      }),
    ).toEqual({
      upgrading: true,
      activeUpgradePhase: "starting",
      activeUpgradeLabel: zh["remotePeers.upgrade.phase.starting"],
      upgradeSucceeded: false,
      upgradeFailed: false,
    });
  });

  it("never puts raw upgrade.error into compact upgradePhaseLabel", () => {
    const label = upgradePhaseLabel(
      {
        phase: "failed",
        path: "peer-api",
        error: longError,
        updatedAt: 1_700_000_000_000,
      },
      t,
    );
    expect(label).toBe(zh["remotePeers.upgrade.retry"]);
    expect(label).not.toContain(longError);
  });

  it("preserves active upgrade phase labels during active updates", () => {
    expect(
      resolveRemotePeerUpgradeDisplay(
        {
          phase: "downloading",
          path: "peer-api",
          downloadedBytes: 42,
          totalBytes: 100,
          updatedAt: 1_700_000_000_000,
        },
        {
          requestPending: true,
          dismissed: false,
          t,
        },
      ),
    ).toEqual({
      upgrading: true,
      activeUpgradePhase: "downloading",
      activeUpgradeLabel: "下载中 42%",
      upgradeSucceeded: false,
      upgradeFailed: false,
    });
  });
});

describe("Self-hosted Relay v2 1-click update & fallback hint", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  const t = ((key: string, vars?: Record<string, unknown>) => {
    const template = zh[key as keyof typeof zh] ?? key;
    if (!vars) return template;
    return Object.entries(vars).reduce(
      (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
      template,
    );
  }) as Parameters<typeof RelayControl>[0]["t"];

  it("compares full core semver against v2LatestVersion and safely ignores equal/newer/non-semver strings", () => {
    expect(isSelfHostedRelayOutdated("0.53.0", "0.60.0")).toEqual({
      serverVersion: "0.53.0",
      targetVersion: "0.60.0",
    });
    expect(isSelfHostedRelayOutdated("0.60.0", "0.60.1")).toEqual({
      serverVersion: "0.60.0",
      targetVersion: "0.60.1",
    });
    expect(isSelfHostedRelayOutdated("v0.59.4+abc123", "1.0.0")).toEqual({
      serverVersion: "0.59.4",
      targetVersion: "1.0.0",
    });
    expect(isSelfHostedRelayOutdated("0.60.0", "0.60.0")).toBeNull();
    expect(isSelfHostedRelayOutdated("0.61.0", "0.60.0")).toBeNull();
    expect(isSelfHostedRelayOutdated(undefined, "0.60.0")).toBeNull();
    expect(isSelfHostedRelayOutdated("0.53.0", undefined)).toBeNull();
    expect(isSelfHostedRelayOutdated("0.53.0", "0.0.0")).toBeNull();
    expect(isSelfHostedRelayOutdated("dev-snapshot", "0.60.0")).toBeNull();
  });

  it("shows fallback copy command (--upgrade) when remoteSelfUpdateSupported is false/omitted", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const copyText = vi.fn(async () => {});
    const adapter = {
      ...webConnectDevicesHostAdapter,
      copyText,
    };

    const renderControl = (
      kind: "self-hosted" | "official",
      overrides: Partial<NonNullable<Parameters<typeof RelayControl>[0]["relay"]>> = {},
    ) => {
      act(() => {
        root!.render(
          createElement(
            ConnectDevicesAdapterProvider,
            { adapter },
            createElement(RelayControl, {
              kind,
              protocol: "v2",
              busy: false,
              onChange: () => {},
              onRefresh: () => {},
              t,
              relay: {
                state: {
                  status: "connected",
                  protocol: "v2",
                  url: "https://relay.example.com/#v=2&host=abc",
                  relayUrl: "https://relay.example.com",
                },
                enabled: true,
                kind,
                protocol: "v2",
                officialHost: "relay.chost.dev",
                v2CustomUrl: "https://relay.example.com",
                v2CustomServerVersion: "0.53.0",
                v2LatestVersion: "0.60.0",
                v2CustomRemoteSelfUpdateSupported: false,
                ...overrides,
              },
            }),
          ),
        );
      });
    };

    renderControl("self-hosted");
    const hint = container.querySelector("[data-self-relay-v2-upgrade-hint]");
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain("v0.53.0 → v0.60.0");
    expect(container.querySelector("[data-self-relay-v2-upgrade-trigger]")).toBeNull();

    const copyBtn = container.querySelector(
      "[data-self-relay-v2-upgrade-copy]",
    ) as HTMLButtonElement | null;
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn!.click();
    });
    expect(copyText).toHaveBeenCalledWith(
      "curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- --upgrade",
    );

    // Up-to-date hides the hint completely.
    renderControl("self-hosted", { v2CustomServerVersion: "0.60.0", v2LatestVersion: "0.60.0" });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();

    // Unknown version hides the hint completely.
    renderControl("self-hosted", { v2CustomServerVersion: undefined });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();

    // Official mode never shows the self-hosted hint even if fields are present.
    renderControl("official", {
      v2CustomServerVersion: "0.53.0",
      v2LatestVersion: "0.60.0",
      v2CustomRemoteSelfUpdateSupported: true,
    });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();
  });

  it("shows 1-click Update relay button when remoteSelfUpdateSupported is true, polls onRefresh, and surfaces fallback on error", async () => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const updateSelfHostedRelay = vi.fn(async () => ({
      status: "updating" as const,
      currentVersion: "0.53.0",
      targetVersion: "0.60.0",
    }));
    const onRefresh = vi.fn();
    const copyText = vi.fn(async () => {});
    const adapter = {
      ...webConnectDevicesHostAdapter,
      copyText,
      accessToken: {
        ...webConnectDevicesHostAdapter.accessToken,
        updateSelfHostedRelay,
      },
    };

    const renderRelay = (
      overrides: Partial<NonNullable<Parameters<typeof RelayControl>[0]["relay"]>> = {},
    ) => {
      act(() => {
        root!.render(
          createElement(
            ConnectDevicesAdapterProvider,
            { adapter },
            createElement(RelayControl, {
              kind: "self-hosted",
              protocol: "v2",
              busy: false,
              onChange: () => {},
              onRefresh,
              t,
              relay: {
                state: {
                  status: "connected",
                  protocol: "v2",
                  url: "https://relay.example.com/#v=2&host=abc",
                  relayUrl: "https://relay.example.com",
                },
                enabled: true,
                kind: "self-hosted",
                protocol: "v2",
                officialHost: "relay.chost.dev",
                v2CustomUrl: "https://relay.example.com",
                v2CustomServerVersion: "0.53.0",
                v2LatestVersion: "0.60.0",
                v2CustomRemoteSelfUpdateSupported: true,
                ...overrides,
              },
            }),
          ),
        );
      });
    };

    renderRelay();
    const triggerBtn = container.querySelector(
      "[data-self-relay-v2-upgrade-trigger]",
    ) as HTMLButtonElement | null;
    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn?.textContent).toContain("更新中转");
    expect(container.querySelector("[data-self-relay-v2-upgrade-copy]")).toBeNull();

    await act(async () => {
      triggerBtn!.click();
    });
    expect(updateSelfHostedRelay).toHaveBeenCalledTimes(1);
    expect(triggerBtn?.disabled).toBe(true);
    expect(container.textContent).toContain("正在更新中转");

    // Polls onRefresh every 2s while waiting for reconnect with updated version.
    await act(async () => {
      vi.advanceTimersByTime(4_100);
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);

    // Once reconnected with target version, updating banner hides cleanly.
    renderRelay({ v2CustomServerVersion: "0.60.0", v2LatestVersion: "0.60.0" });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();

    // When remote update fails, displays calm error + fallback copy command.
    updateSelfHostedRelay.mockRejectedValueOnce(new Error("sudoers missing"));
    renderRelay({ v2CustomServerVersion: "0.53.0", v2LatestVersion: "0.60.0" });
    const retryBtn = container.querySelector(
      "[data-self-relay-v2-upgrade-trigger]",
    ) as HTMLButtonElement | null;
    await act(async () => {
      retryBtn!.click();
    });
    expect(container.querySelector("[data-self-relay-v2-update-error]")?.textContent).toContain(
      "sudoers missing",
    );
    expect(container.querySelector("[data-self-relay-v2-upgrade-copy]")).not.toBeNull();
  });
});

describe("ConnectDevicesSection response sequencing", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  it("ignores stale relay-state-changed reads after token regeneration commits and after adapter changes", async () => {
    const makeState = (secret: string) => ({
      secret,
      lastUsedAt: null,
      networkUrls: [],
      tailscale: { status: "not-installed" as const },
    });

    let resolveStaleEventRead!: (value: ReturnType<typeof makeState>) => void;
    let markRegenerated!: () => void;
    const regenerated = new Promise<void>((resolve) => {
      markRegenerated = resolve;
    });
    let getCall = 0;
    const copyText = vi.fn(async () => {});

    const adapter1: ConnectDevicesHostAdapter = {
      ...webConnectDevicesHostAdapter,
      copyText,
      runTokenRenewal: async (operation) => {
        await operation();
        markRegenerated();
      },
      readAuthStatus: async () => ({ authenticated: true, local: true }),
      remotePeers: {
        ...webConnectDevicesHostAdapter.remotePeers,
        list: async () => ({ peers: [] }),
      },
      accessToken: {
        ...webConnectDevicesHostAdapter.accessToken,
        get: () => {
          getCall += 1;
          if (getCall === 1) return Promise.resolve(makeState("initial-secret"));
          return new Promise((resolve) => {
            resolveStaleEventRead = resolve;
          });
        },
        regenerate: async () => makeState("regenerated-secret"),
      },
    };

    const t = ((key: string) => zh[key as keyof typeof zh] ?? key) as Parameters<
      typeof ConnectDevicesSection
    >[0]["t"];

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(ConnectDevicesSection, { adapter: adapter1, t }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Trigger an event-driven refresh whose response stays pending across regeneration.
    act(() => {
      dispatchRelayStateChanged();
    });
    expect(getCall).toBe(2);

    // Open regenerate confirmation modal and confirm.
    const buttons = [...container.querySelectorAll("button")];
    const openRegen = buttons.find((btn) =>
      btn.textContent?.includes(zh["connectDevices.regenerate"]),
    );
    expect(openRegen).toBeTruthy();
    await act(async () => {
      openRegen!.click();
      await Promise.resolve();
    });
    const confirmBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === zh["connectDevices.regenerateConfirm"],
    );
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn!.click();
      await regenerated;
      await Promise.resolve();
    });

    // Now resolve the older event-driven read with the old token.
    await act(async () => {
      resolveStaleEventRead(makeState("stale-old-secret"));
      await Promise.resolve();
      await Promise.resolve();
    });

    const copyBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes(zh["connectDevices.copyToken"]),
    );
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(copyText).toHaveBeenLastCalledWith("regenerated-secret");

    // Switching adapter invalidates any in-flight event-driven read from the previous adapter.
    let resolveOldAdapterRead!: (value: ReturnType<typeof makeState>) => void;
    const adapter2: ConnectDevicesHostAdapter = {
      ...adapter1,
      accessToken: {
        ...adapter1.accessToken,
        get: () =>
          new Promise((resolve) => {
            resolveOldAdapterRead = resolve;
          }),
      },
    };
    await act(async () => {
      root!.render(createElement(ConnectDevicesSection, { adapter: adapter2, t }));
      await Promise.resolve();
    });
    act(() => {
      dispatchRelayStateChanged();
    });
    const adapter3: ConnectDevicesHostAdapter = {
      ...adapter1,
      accessToken: {
        ...adapter1.accessToken,
        get: async () => makeState("adapter3-secret"),
      },
    };
    await act(async () => {
      root!.render(createElement(ConnectDevicesSection, { adapter: adapter3, t }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolveOldAdapterRead(makeState("adapter2-stale-secret"));
      await Promise.resolve();
      await Promise.resolve();
    });
    const copyBtn3 = [...container.querySelectorAll("button")].find(
      (btn) =>
        btn.textContent?.includes(zh["connectDevices.copyToken"]) ||
        btn.textContent?.includes(zh["connectDevices.copied"]),
    );
    expect(copyBtn3).toBeTruthy();
    await act(async () => {
      copyBtn3!.click();
      await Promise.resolve();
    });
    expect(copyText).toHaveBeenLastCalledWith("adapter3-secret");
  });
});
