import { describe, expect, it } from "vitest";
import {
  buildRelayV2AccessLink,
  decodeCompactRelayV2Fragment,
  encodeCompactRelayV2Fragment,
  formatRelayV2LinkDisplay,
  parseRelayV2AccessLink,
} from "../src/client/relay-v2-link.ts";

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
});
