import { describe, expect, it } from "vitest";
import type { WebAccessState } from "@codexhost/shared-contracts";
import { extractShareableSelfOrigins } from "../src/client/RemotePeerPairing.tsx";
import {
  resolveRelayV2JumpTarget,
  shouldSkipRelayMigrationProbe,
} from "../src/client/relay-migration-events.ts";
import { buildRelayV2AccessLink } from "../src/client/relay-v2-link.ts";

const HOST_ID = "a".repeat(26);

function makeConnectedV1Access(): WebAccessState {
  return {
    secret: "demo-secret-token",
    lastUsedAt: null,
    networkUrls: [{ kind: "relay", url: "https://mybox.r.chost.dev/" }],
    tailscale: { status: "not-installed" },
    relay: {
      state: {
        status: "connected",
        url: "https://mybox.r.chost.dev/",
        certificate: { issuing: false, expiresAt: "2027-01-01T00:00:00.000Z" },
      },
      enabled: true,
      kind: "official",
      protocol: "v1",
      officialHost: "relay.chost.dev",
      officialHostname: "mybox.r.chost.dev",
      v2OfficialUrl: "https://ws.chost.dev",
      v2OfficialWebEntryUrl: "https://app.chost.dev",
    },
  };
}

function makeConnectedV2Access(): WebAccessState {
  return {
    secret: "demo-secret-token",
    lastUsedAt: null,
    networkUrls: [
      {
        kind: "relay",
        url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}`,
      },
    ],
    tailscale: { status: "not-installed" },
    relay: {
      state: {
        status: "connected",
        protocol: "v2",
        url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}`,
        hostId: HOST_ID,
        relayUrl: "https://ws.chost.dev",
      },
      enabled: true,
      kind: "official",
      protocol: "v2",
      officialHost: "relay.chost.dev",
      officialHostname: "mybox.r.chost.dev",
      v2OfficialUrl: "https://ws.chost.dev",
      v2OfficialWebEntryUrl: "https://app.chost.dev",
    },
  };
}

describe("Relay v1 -> v2 migration URLs and secret stripping", () => {
  it("computes zero-QR jump banner eligibility and target link", () => {
    const v2Access = makeConnectedV2Access();

    // Hidden on loopback.
    expect(
      resolveRelayV2JumpTarget({
        hostname: "127.0.0.1",
        isRelayV2Shell: false,
        isNativeShell: false,
        authAuthenticated: true,
        authLocal: true,
        relay: v2Access.relay,
        secret: v2Access.secret,
      }),
    ).toBeNull();

    // Hidden when already inside Relay v2 shell.
    expect(
      resolveRelayV2JumpTarget({
        hostname: "mybox.r.chost.dev",
        isRelayV2Shell: true,
        isNativeShell: false,
        authAuthenticated: true,
        authLocal: false,
        relay: v2Access.relay,
        secret: v2Access.secret,
      }),
    ).toBeNull();

    // Eligible on legacy *.r.chost.dev when v2 is connected.
    const target = resolveRelayV2JumpTarget({
      hostname: "mybox.r.chost.dev",
      isRelayV2Shell: false,
      isNativeShell: false,
      authAuthenticated: true,
      authLocal: false,
      relay: v2Access.relay,
      secret: v2Access.secret,
    });
    expect(target?.hostId).toBe(HOST_ID);
    expect(target?.v2Link).toContain("#v=2&");
    expect(target?.v2Link).toContain(`host=${HOST_ID}`);
    expect(target?.v2Link).toContain("key=demo-secret-token");

    // Eligible immediately after server pushes RELAY_V2_READY_EVENT while still on v1!
    const v1Access = makeConnectedV1Access();
    const pushedTarget = resolveRelayV2JumpTarget({
      hostname: "mybox.r.chost.dev",
      isRelayV2Shell: false,
      isNativeShell: false,
      authAuthenticated: true,
      authLocal: false,
      relay: v1Access.relay,
      secret: v1Access.secret,
      pushedV2Ready: {
        entryUrl: "https://app.chost.dev",
        relayUrl: "https://ws.chost.dev",
        hostId: HOST_ID,
      },
    });
    expect(pushedTarget?.v2Link).toContain("key=demo-secret-token");
  });

  it("extractShareableSelfOrigins preserves keyless Relay v2 URLs for SyncMesh and hides official relay domain", () => {
    const origins = extractShareableSelfOrigins([
      {
        kind: "relay",
        url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}&key=secret-must-strip`,
      },
      {
        kind: "relay",
        url: `https://relay.example.com/#v=2&relay=https%3A%2F%2Frelay.example.com&host=${HOST_ID}&key=secret-must-strip`,
      },
      { kind: "lan", url: "http://192.168.1.9:4400" },
    ]);
    expect(origins).toHaveLength(3);
    expect(origins[0]?.origin).toBe(
      `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}`,
    );
    expect(origins[0]?.origin).not.toContain("secret-must-strip");
    expect(origins[0]?.hostLabel).not.toContain("ws.chost.dev");
    expect(origins[0]?.hostLabel).toBe(HOST_ID.slice(0, 8));
    expect(origins[1]?.hostLabel).toContain("relay.example.com");
  });

  it("supports compact #2.<64c> links in extractShareableSelfOrigins and resolveRelayV2JumpTarget", () => {
    const canonicalKey = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const compactOfficial = buildRelayV2AccessLink({
      entryUrl: "https://app.chost.dev",
      relayUrl: "https://ws.chost.dev",
      hostId: HOST_ID,
      secret: canonicalKey,
    });
    expect(compactOfficial).toMatch(/^https:\/\/app\.chost\.dev\/#2\.[A-Za-z0-9_-]{64}$/);

    // extractShareableSelfOrigins decodes compact links and emits secret-free share origins
    const origins = extractShareableSelfOrigins([{ kind: "relay", url: compactOfficial }]);
    expect(origins).toEqual([
      {
        origin: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}`,
        kind: "relay",
        hostLabel: HOST_ID.slice(0, 8),
      },
    ]);

    // resolveRelayV2JumpTarget accepts compact pushed v2Link directly without rebuilding
    const target = resolveRelayV2JumpTarget({
      hostname: "demo.r.chost.dev",
      isRelayV2Shell: false,
      isNativeShell: false,
      authAuthenticated: true,
      authLocal: false,
      pushedV2Ready: {
        entryUrl: "https://app.chost.dev",
        relayUrl: "https://ws.chost.dev",
        hostId: HOST_ID,
        v2Link: compactOfficial,
      },
    });
    expect(target).toEqual({ v2Link: compactOfficial, hostId: HOST_ID });
  });

  it.each([
    ["192.168.1.20", true],
    ["10.0.0.8", true],
    ["172.16.0.5", true],
    ["my-mac.local", true],
    ["100.88.1.2", true],
    ["my-box.tailnet.ts.net", true],
    ["[fd00::1]", true],
    ["[fe80::1]", true],
    ["proxy.example.com", false],
  ])("hides jump banner on non-v1 host %s (skipProbe=%s)", (hostname, skipProbe) => {
    const v2Access = makeConnectedV2Access();
    const pushedV2Ready = {
      entryUrl: "https://app.chost.dev",
      relayUrl: "https://ws.chost.dev",
      hostId: HOST_ID,
    };
    expect(
      resolveRelayV2JumpTarget({
        hostname,
        isRelayV2Shell: false,
        isNativeShell: false,
        authAuthenticated: true,
        authLocal: false,
        relay: v2Access.relay,
        secret: v2Access.secret,
        pushedV2Ready,
      }),
    ).toBeNull();
    expect(
      shouldSkipRelayMigrationProbe({ hostname, isRelayV2Shell: false, isNativeShell: false }),
    ).toBe(skipProbe);
  });

  it("allows jump banner for configured self-hosted Relay v1 hostname", () => {
    const selfHostedV2: WebAccessState["relay"] = {
      state: {
        status: "connected",
        protocol: "v2",
        url: `https://v2.example.com/#v=2&relay=https%3A%2F%2Fv2.example.com&host=${HOST_ID}`,
        hostId: HOST_ID,
        relayUrl: "https://v2.example.com",
      },
      enabled: true,
      kind: "self-hosted",
      protocol: "v2",
      officialHost: "relay.chost.dev",
      customHost: "relay.example.com",
      customHostname: "mybox.relay.example.com",
      v2CustomUrl: "https://v2.example.com",
    };
    const target = resolveRelayV2JumpTarget({
      hostname: "mybox.relay.example.com",
      isRelayV2Shell: false,
      isNativeShell: false,
      authAuthenticated: true,
      authLocal: false,
      relay: selfHostedV2,
      secret: "demo-secret-token",
    });
    expect(target?.hostId).toBe(HOST_ID);
    expect(target?.v2Link).toContain("https://v2.example.com/#v=2&");
    expect(
      shouldSkipRelayMigrationProbe({
        hostname: "mybox.relay.example.com",
        isRelayV2Shell: false,
        isNativeShell: false,
      }),
    ).toBe(false);
  });
});
