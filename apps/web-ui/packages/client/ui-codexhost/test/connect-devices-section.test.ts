// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionCard } from "../src/client/ConnectionCard.tsx";
import {
  RelayControl,
  isSelfHostedRelayOutdated,
  parseRelayHealthHistory,
} from "../src/client/RelayControl.tsx";
import {
  ConnectDevicesAdapterProvider,
  webConnectDevicesHostAdapter,
} from "../src/client/connect-devices-host-adapter.ts";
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

  it("hides multi-node UI for single-node catalogs and renders two-layer read-only status with on-demand 24h health history", async () => {
    const onProbeNodes = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        nodes: {
          "hk-1": { buckets: Array(24).fill("ok") },
          "us-1": { buckets: [...Array(22).fill("ok"), "degraded", "ok"] },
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

    // Single-node catalog -> renders nothing extra.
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
                label: "美西",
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
    expect(fetchMock).not.toHaveBeenCalled();

    // Multi-node official catalog -> Layer 1 summary shown, no select/checkbox, no health fetch before expand.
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
              nodeLabel: "香港",
            },
            enabled: true,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2Nodes: [
              {
                id: "hk-1",
                url: "https://hk-1.n.chost.dev",
                region: "hk",
                label: "香港",
                tier: "official",
                healthy: true,
                accepting: true,
                status: "healthy",
                rttMs: 42,
              },
              {
                id: "us-1",
                url: "https://ws.chost.dev",
                region: "us-west",
                label: "美西",
                tier: "official",
                healthy: true,
                accepting: false,
                status: "busy",
                rttMs: 158,
              },
            ],
          },
          t,
        }),
      );
    });

    const summaryBtn = container.querySelector(
      "[data-relay-v2-nodes-summary]",
    ) as HTMLButtonElement;
    expect(summaryBtn).not.toBeNull();
    expect(summaryBtn.textContent).toContain("自动优选 · 香港 42 ms · 共 2 个节点");
    expect(container.querySelector("[data-relay-v2-nodes-panel]")).toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector("input[type='checkbox']")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Expand Layer 2 -> triggers on-demand 24h health fetch and renders read-only rows + Re-test button.
    await act(async () => {
      summaryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://ext-stats.chost.dev/v1/relay/health.json",
    );
    const panel = container.querySelector("[data-relay-v2-nodes-panel]");
    expect(panel).not.toBeNull();
    expect(
      panel!.querySelector('[data-relay-v2-node-row="hk-1"]')?.getAttribute("data-current"),
    ).toBe("true");
    expect(panel!.querySelector('[data-relay-v2-health-bar="hk-1"]')?.children.length).toBe(24);
    expect(panel!.textContent).toContain("香港");
    expect(panel!.textContent).toContain("42 ms");
    expect(panel!.textContent).toContain("美西");
    expect(panel!.textContent).toContain("繁忙");
    expect(panel!.textContent).toContain("系统自动选择最优节点，故障时自动切换。");

    const retestBtn = panel!.querySelector("[data-relay-v2-retest]") as HTMLButtonElement;
    expect(retestBtn).not.toBeNull();
    await act(async () => {
      retestBtn.click();
      await Promise.resolve();
    });
    expect(onProbeNodes).toHaveBeenCalledTimes(1);

    // Health parser tolerates array/object shapes and pads short histories cleanly.
    const parsed = parseRelayHealthHistory({
      nodes: [{ id: "sg-1", buckets: ["ok", "down", "bad-val"] }],
    });
    expect(parsed.get("sg-1")?.length).toBe(24);
    expect(parsed.get("sg-1")?.slice(-3)).toEqual(["ok", "down", "unknown"]);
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

describe("Self-hosted Relay v2 outdated version gentle hint", () => {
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

  const t = ((key: string, vars?: Record<string, unknown>) => {
    const template = zh[key as keyof typeof zh] ?? key;
    if (!vars) return template;
    return Object.entries(vars).reduce(
      (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
      template,
    );
  }) as Parameters<typeof RelayControl>[0]["t"];

  it("only flags major/minor lag and safely ignores patch diffs, newer servers, and non-semver strings", () => {
    expect(isSelfHostedRelayOutdated("0.53.0", "0.60.0")).toEqual({
      serverVersion: "0.53.0",
      targetVersion: "0.60.0",
    });
    expect(isSelfHostedRelayOutdated("v0.59.4+abc123", "1.0.0")).toEqual({
      serverVersion: "0.59.4",
      targetVersion: "1.0.0",
    });
    expect(isSelfHostedRelayOutdated("0.60.0", "0.60.2")).toBeNull();
    expect(isSelfHostedRelayOutdated("0.60.0", "0.60.0")).toBeNull();
    expect(isSelfHostedRelayOutdated("0.61.0", "0.60.0")).toBeNull();
    expect(isSelfHostedRelayOutdated(undefined, "0.60.0")).toBeNull();
    expect(isSelfHostedRelayOutdated("0.53.0", undefined)).toBeNull();
    expect(isSelfHostedRelayOutdated("0.53.0", "0.0.0")).toBeNull();
    expect(isSelfHostedRelayOutdated("dev-snapshot", "0.60.0")).toBeNull();
  });

  it("renders the gentle upgrade hint and copies install.sh only when self-hosted v2 is connected and outdated", async () => {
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
                appVersion: "0.60.0",
                ...overrides,
              },
            }),
          ),
        );
      });
    };

    // Outdated self-hosted v2 shows the gentle hint and copies the upgrade command on click.
    renderControl("self-hosted");
    const hint = container.querySelector("[data-self-relay-v2-upgrade-hint]");
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain("0.53.0 → 0.60.0");

    const copyBtn = container.querySelector(
      "[data-self-relay-v2-upgrade-copy]",
    ) as HTMLButtonElement | null;
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn!.click();
    });
    expect(copyText).toHaveBeenCalledWith(
      "curl -fsSL https://app.chost.dev/install.sh | sudo bash",
    );

    // Up-to-date or patch-only diff hides the hint completely.
    renderControl("self-hosted", { v2CustomServerVersion: "0.60.0", appVersion: "0.60.1" });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();

    // Unknown version hides the hint completely.
    renderControl("self-hosted", { v2CustomServerVersion: undefined });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();

    // Official mode never shows the self-hosted hint even if fields are present.
    renderControl("official", { v2CustomServerVersion: "0.53.0", appVersion: "0.60.0" });
    expect(container.querySelector("[data-self-relay-v2-upgrade-hint]")).toBeNull();
  });
});
