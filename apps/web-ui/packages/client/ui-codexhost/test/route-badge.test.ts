import { describe, expect, it } from "vitest";
import type { WebAccessState } from "@codexhost/shared-contracts";
import { resolveRouteBadge } from "../src/client/route-badge.ts";

function baseState(): WebAccessState {
  return {
    secret: "test-secret",
    lastUsedAt: null,
    networkUrls: [],
    tailscale: { status: "not-installed" },
    relay: {
      state: { status: "off" },
      enabled: false,
      kind: "official",
      protocol: "v2",
      officialHost: "relay.chost.dev",
    },
  };
}

describe("resolveRouteBadge", () => {
  it("shows In use only when activeRoutes reports a live authenticated remote connection", () => {
    const state: WebAccessState = {
      ...baseState(),
      networkUrls: [
        { kind: "public", url: "https://code.example.com/" },
        { kind: "lan", url: "http://192.168.1.5:4400/" },
        { kind: "tailscale", url: "http://100.64.0.2:4400/" },
        { kind: "virtual", url: "http://172.17.0.1:4400/" },
      ],
      relay: {
        ...baseState().relay!,
        enabled: true,
        state: { status: "connected", protocol: "v2", url: "https://app.chost.dev/" },
      },
      activeRoutes: ["relay"],
    };

    expect(resolveRouteBadge("relay", state)).toEqual({
      label: "connectDevices.relay.inUse",
      tone: "success",
      inUse: true,
    });
    expect(resolveRouteBadge("lan", state)).toEqual({
      label: "connectDevices.routeStatus.enabled",
      tone: "neutral",
      inUse: false,
    });
    expect(resolveRouteBadge("public", state)).toEqual({
      label: "connectDevices.routeStatus.configured",
      tone: "neutral",
      inUse: false,
    });
    // Passive Tailscale IP from 0.0.0.0 without Serve and virtual bridges are not marked active.
    expect(resolveRouteBadge("tailscale-https", state)).toBeNull();
    expect(resolveRouteBadge("virtual", state)).toBeNull();
  });

  it("distinguishes relay ready, connecting, unavailable, and stopped states instead of marking failed relays In use", () => {
    const readyState: WebAccessState = {
      ...baseState(),
      relay: {
        ...baseState().relay!,
        enabled: true,
        state: { status: "connected", protocol: "v2", url: "https://app.chost.dev/" },
      },
    };
    expect(resolveRouteBadge("relay", readyState)).toEqual({
      label: "connectDevices.routeStatus.ready",
      tone: "success",
      inUse: false,
    });

    const connectingState: WebAccessState = {
      ...baseState(),
      relay: {
        ...baseState().relay!,
        enabled: true,
        state: { status: "connecting", protocol: "v2" },
      },
    };
    expect(resolveRouteBadge("relay", connectingState)).toEqual({
      label: "connectDevices.routeStatus.connecting",
      tone: "neutral",
      inUse: false,
    });

    const failedState: WebAccessState = {
      ...baseState(),
      relay: {
        ...baseState().relay!,
        enabled: true,
        kind: "self-hosted",
        state: {
          status: "connecting",
          protocol: "v2",
          reason: "unreachable",
          errorCode: "timeout",
        },
      },
    };
    expect(resolveRouteBadge("self-hosted-relay", failedState)).toEqual({
      label: "connectDevices.routeStatus.unavailable",
      tone: "warning",
      inUse: false,
    });

    const stoppedState: WebAccessState = {
      ...baseState(),
      relay: {
        ...baseState().relay!,
        enabled: true,
        state: {
          status: "stopped",
          protocol: "v2",
          reason: "replaced",
        },
      },
    };
    expect(resolveRouteBadge("relay", stoppedState)).toEqual({
      label: "connectDevices.routeStatus.stopped",
      tone: "danger",
      inUse: false,
    });
  });

  it("marks Tailscale card In use for live Tailscale IP or Serve connections and Enabled only when Serve is active", () => {
    const servingState: WebAccessState = {
      ...baseState(),
      tailscale: {
        status: "serving",
        url: "https://box.tailnet.ts.net/",
        funnel: false,
      },
    };
    expect(resolveRouteBadge("tailscale-https", servingState)).toEqual({
      label: "connectDevices.routeStatus.enabled",
      tone: "neutral",
      inUse: false,
    });

    const liveTailscaleIpState: WebAccessState = {
      ...baseState(),
      activeRoutes: ["tailscale"],
    };
    expect(resolveRouteBadge("tailscale-https", liveTailscaleIpState)).toEqual({
      label: "connectDevices.relay.inUse",
      tone: "success",
      inUse: true,
    });
  });
});
