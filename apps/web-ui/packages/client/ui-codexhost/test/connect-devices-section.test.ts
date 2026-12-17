// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayControl } from "../src/client/RelayControl.tsx";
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
          onProtocolChange: () => {},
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

  it("hides the official node selector for single-node catalogs and renders SelectField + community toggle for multi-node catalogs", async () => {
    const onChange = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const t = ((key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key) as Parameters<typeof RelayControl>[0]["t"];

    // Single-node catalog -> selector stays hidden to keep single-node UI minimal.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          onProtocolChange: () => {},
          busy: false,
          onChange,
          onRefresh: () => {},
          relay: {
            state: { status: "off" },
            enabled: false,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2Nodes: [{ id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true }],
          },
          t,
        }),
      );
    });
    expect(container.querySelector("[data-relay-v2-nodes]")).toBeNull();

    // Multi-node catalog (official + community) -> renders selector + community checkbox.
    act(() => {
      root!.render(
        createElement(RelayControl, {
          kind: "official",
          protocol: "v2",
          onProtocolChange: () => {},
          busy: false,
          onChange,
          onRefresh: () => {},
          relay: {
            state: {
              status: "connected",
              protocol: "v2",
              url: "https://app.chost.dev/#v=2&host=aaaaaaaaaaaaaaaaaaaaaaaaaa",
              hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
              relayUrl: "https://ws.chost.dev",
              nodeId: "us-1",
              nodeLabel: "US West",
            },
            enabled: true,
            kind: "official",
            protocol: "v2",
            officialHost: "relay.chost.dev",
            v2OfficialUrl: "https://ws.chost.dev",
            v2OfficialWebEntryUrl: "https://app.chost.dev",
            v2Nodes: [
              {
                id: "us-1",
                url: "https://ws.chost.dev",
                region: "us-west",
                label: "US West",
                tier: "official",
                healthy: true,
                rttMs: 148,
              },
              {
                id: "hk-1",
                url: "https://hk-1.n.chost.dev",
                region: "hk",
                label: "Hong Kong",
                tier: "official",
                healthy: true,
                rttMs: 42,
              },
              {
                id: "jp-c",
                url: "https://jp-c.n.chost.dev",
                region: "jp",
                label: "Tokyo",
                tier: "community",
                healthy: true,
                rttMs: 65,
              },
            ],
          },
          t,
        }),
      );
    });

    const nodeBlock = container.querySelector("[data-relay-v2-nodes]");
    expect(nodeBlock).not.toBeNull();
    expect(nodeBlock!.textContent).toContain("US West");
    const checkbox = nodeBlock!.querySelector("input[type='checkbox']") as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);

    await act(async () => {
      checkbox.click();
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledWith(true, {
      kind: "official",
      protocol: "v2",
      nodeId: "auto",
      allowCommunity: true,
    });
  });
});
