// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayMigrateToV2Result, WebAccessState } from "@codexhost/shared-contracts";
import {
  ConnectDevicesSection,
  setConnectDevicesTab,
} from "../src/client/ConnectDevicesSection.tsx";
import type { ConnectDevicesHostAdapter } from "../src/client/connect-devices-host-adapter.ts";
import { extractShareableSelfOrigins } from "../src/client/RemotePeerPairing.tsx";
import { clearRemotePeersCache } from "../src/client/RemotePeersPanel.tsx";
import {
  RelayMigrationBanner,
  resetRelayMigrationBannerCache,
} from "../src/client/RelayMigrationBanner.tsx";
import {
  dispatchRelayMigrationProgress,
  dispatchRelayV2Ready,
  resetRelayV2ReadyState,
  resolveRelayV2JumpTarget,
} from "../src/client/relay-migration-events.ts";
import { en, zh } from "../src/client/locales.ts";
import { buildRelayV2AccessLink } from "../src/client/relay-v2-link.ts";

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
  resetRelayMigrationBannerCache();
  resetRelayV2ReadyState();
  setConnectDevicesTab("share");
  sessionStorage.clear();
  delete window.__CODEXHOST_RELAY_V2__;
  delete window.__codexhostAndroidHostSwitcher;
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

describe("Relay v1 -> v2 migration UI", () => {
  it("keeps connected v1 controls intact and runs inline upgrade card -> confirm -> progress -> summary", async () => {
    let currentAccess = makeConnectedV1Access();
    let resolveLiveMigration: ((result: RelayMigrateToV2Result) => void) | undefined;

    const migrateToV2 = vi.fn(async (params?: { dryRun?: boolean }) => {
      if (params?.dryRun) {
        return {
          status: "inspected",
          inspectedPeers: [
            {
              peerId: "peer-1",
              name: "Mac Studio",
              transportKind: "relay",
              state: "connected",
              version: "0.42.0",
              readiness: "online-v2-ready",
              usesLegacyRelayV1: true,
            },
            {
              peerId: "peer-2",
              name: "Dormant Laptop",
              transportKind: "relay",
              state: "offline",
              version: "0.41.0",
              readiness: "offline-skipped",
            },
          ],
          upgradedPeers: [],
          migratedPeers: [],
          skippedOfflinePeers: [{ peerId: "peer-2", name: "Dormant Laptop", reason: "Offline" }],
          failedPeers: [],
        } satisfies RelayMigrateToV2Result;
      }
      return await new Promise<RelayMigrateToV2Result>((resolve) => {
        resolveLiveMigration = resolve;
      });
    });

    const adapter: ConnectDevicesHostAdapter = {
      host: "web",
      accessToken: {
        get: vi.fn(async () => currentAccess),
        regenerate: vi.fn(async () => currentAccess),
        lan: vi.fn(async () => ({ changed: false })),
        autostart: vi.fn(async () => ({ status: "off" as const })),
        serve: vi.fn(async () => ({ state: { status: "not-installed" as const } })),
        relay: vi.fn(async () => currentAccess.relay!.state),
        migrateToV2,
      },
      remotePeers: {
        list: vi.fn(async () => ({
          peers: [
            {
              peerId: "peer-1",
              hostId: "remote-peer:peer-1",
              name: "Mac Studio",
              origin: "https://studio.r.chost.dev",
              transportKind: "relay",
              encrypted: true,
              enabled: true,
              state: "connected",
              projectCount: 2,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              peerId: "peer-2",
              hostId: "remote-peer:peer-2",
              name: "Dormant Laptop",
              origin: "https://laptop.r.chost.dev",
              transportKind: "relay",
              encrypted: true,
              enabled: true,
              state: "offline",
              projectCount: 1,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        })),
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
      copyText: vi.fn(async () => {}),
      isWebNotRunningError: () => false,
      isTransientRestartError: () => false,
      canAddRemoteWorkspace: true,
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(ConnectDevicesSection, { t: createTranslator(zh), adapter }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Existing v1 controls remain intact AND understated upgrade card appears below them.
    expect(container.textContent).toContain(zh["connectDevices.relay.disable"]);
    const upgradeCard = container.querySelector("[data-relay-v2-upgrade-card]");
    expect(upgradeCard).not.toBeNull();
    expect(upgradeCard?.textContent).toContain("1 台在线远程电脑");
    expect(upgradeCard?.textContent).toContain("1 台离线节点");

    // Open modal -> runs dryRun inspection.
    const ctaBtn = upgradeCard!.querySelector("button")!;
    await act(async () => {
      ctaBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(migrateToV2).toHaveBeenCalledWith({ dryRun: true });
    expect(document.body.querySelector("[data-relay-v2-migration-peers]")?.textContent).toContain(
      "Mac Studio",
    );
    expect(document.body.querySelector("[data-relay-v2-migration-peers]")?.textContent).toContain(
      "Dormant Laptop",
    );

    // Start migration -> transitions to running stepper & reflects live progress events.
    const confirmBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes(zh["connectDevices.relay.v2Migrate.confirm"]),
    )!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector("[data-relay-v2-migration-stepper]")).not.toBeNull();
    act(() => {
      dispatchRelayMigrationProgress({
        phase: "establishing-v2",
        completedPeers: 1,
        totalPeers: 1,
      });
    });
    expect(document.body.querySelector('[data-step-status="active"]')?.textContent).toContain(
      zh["connectDevices.relay.v2Migrate.step.sync"],
    );

    // Resolve migration -> renders summary with migrated + skipped offline peers and switches card to v2.
    currentAccess = makeConnectedV2Access();
    await act(async () => {
      resolveLiveMigration!({
        status: "partial",
        localV2Url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}&key=demo-secret-token`,
        localV2ShareUrl: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${HOST_ID}`,
        localRelayUrl: "https://ws.chost.dev",
        localHostId: HOST_ID,
        inspectedPeers: [],
        upgradedPeers: [],
        migratedPeers: [{ peerId: "peer-1", name: "Mac Studio", localToPeerMigrated: true }],
        skippedOfflinePeers: [{ peerId: "peer-2", name: "Dormant Laptop", reason: "Offline" }],
        failedPeers: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const summary = document.body.querySelector("[data-relay-v2-migration-summary]");
    expect(summary?.getAttribute("data-relay-v2-migration-summary")).toBe("partial");
    expect(summary?.textContent).toContain("Mac Studio");
    expect(summary?.textContent).toContain("Dormant Laptop");
  });

  it("computes zero-QR jump banner eligibility and navigates directly without QR scanning", () => {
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

  it("renders dismissible zero-QR jump banner on legacy v1 hostname and triggers navigation on click", async () => {
    const v2Access = makeConnectedV2Access();
    const navigated: string[] = [];
    const origLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...origLocation, hostname: "demo.r.chost.dev", href: "https://demo.r.chost.dev/" },
    });
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("auth/status")) {
          return new Response(JSON.stringify({ authenticated: true, local: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ result: { ok: true, value: v2Access } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(
          createElement(RelayMigrationBanner, {
            t: createTranslator(zh),
            navigate: (url: string) => navigated.push(url),
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const banner = container.querySelector("[data-relay-v2-jump-banner]");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(zh["connectDevices.relay.jumpBanner.title"]);
      expect(banner?.textContent).toContain(zh["connectDevices.relay.jumpBanner.tip"]);

      const jumpButton = [...banner!.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes(zh["connectDevices.relay.jumpBanner.cta"]),
      )!;
      act(() => {
        jumpButton.click();
      });
      expect(navigated).toHaveLength(1);
      expect(navigated[0]).toContain("#v=2&");
      expect(navigated[0]).toContain("key=demo-secret-token");

      // Dismiss hides the banner for the session.
      const dismissBtn = banner!.querySelector(
        `button[aria-label="${zh["connectDevices.relay.jumpBanner.dismiss"]}"]`,
      ) as HTMLButtonElement;
      act(() => {
        dismissBtn.click();
      });
      expect(container.querySelector("[data-relay-v2-jump-banner]")).toBeNull();

      // Re-dispatching ready notification stays hidden after session dismiss.
      act(() => {
        dispatchRelayV2Ready({
          entryUrl: "https://app.chost.dev",
          relayUrl: "https://ws.chost.dev",
          hostId: HOST_ID,
        });
      });
      expect(container.querySelector("[data-relay-v2-jump-banner]")).toBeNull();
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: origLocation });
    }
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
    expect(en["remotePeers.transport.relayV2"]).toBe("Relay v2");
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
});
