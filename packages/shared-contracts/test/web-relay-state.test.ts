import { expect, it } from "vitest";
import {
  webAccessStateSchema,
  webRelayConnectionErrorCodeSchema,
  webRelayHostSchema,
  webRelayNameSchema,
  webRelayPinSchema,
  webRelayStateSchema,
  webRelayUrlSchema,
} from "../src/web-access-tokens.js";

it("retains refusal reasons, capacity retry, remembered hostname and quota recovery", () => {
  for (const reason of ["invite", "name-taken", "banned"]) {
    expect(webRelayStateSchema.parse({ status: "off", reason })).toEqual({ status: "off", reason });
  }
  for (const reason of ["full", "unreachable"]) {
    expect(webRelayStateSchema.parse({ status: "connecting", reason })).toEqual({
      status: "connecting",
      reason,
    });
  }
  const relay = {
    kind: "official",
    enabled: true,
    officialHost: "relay.chost.dev",
    customHost: "relay.example.com",
    state: { status: "connecting", reason: "full" },
    officialHostname: "alice.relay.test",
    customHostname: "computer.example.com",
    quotaUntil: "2026-11-07T00:00:00.000Z",
  };
  expect(
    webAccessStateSchema.parse({
      secret: "token",
      lastUsedAt: null,
      networkUrls: [],
      tailscale: { status: "not-installed" },
      relay,
    }).relay,
  ).toEqual(relay);
  expect(webRelayStateSchema.safeParse({ status: "off", reason: "full" }).success).toBe(false);
});

it("validates page control hostnames without accepting URLs, ports, or IPs", () => {
  expect(webRelayHostSchema.parse("RELAY.example.com")).toBe("relay.example.com");
  for (const host of [
    "",
    "https://relay.example.com",
    "127.0.0.1",
    "[::1]",
    "a..com",
    "a_.com",
    "-a.com",
    "a-.com",
    "a.com:443",
    "a.com/path",
    "a.com.",
    " a.com",
    "a.com\n",
    "a.com\r\n",
    "a.com\t",
    `${"a".repeat(64)}.com`,
  ])
    expect(webRelayHostSchema.safeParse(host).success, host).toBe(false);
});

it("validates optional self-hosted address names as single DNS labels", () => {
  for (const name of ["", "mycomputer", "my-computer", "a", "a".repeat(63)])
    expect(webRelayNameSchema.safeParse(name).success, name).toBe(true);
  for (const name of ["a.b", "NAME", "-name", "name-", "a_b", "a".repeat(64)])
    expect(webRelayNameSchema.safeParse(name).success, name).toBe(false);
});

it("requires certificate state on registered relays and retains issuance/failure details", () => {
  for (const status of ["connected", "missing-certificate"]) {
    const state = {
      status,
      url: "https://computer.relay.test/",
      certificate: {
        expiresAt: "2027-01-01T00:00:00Z",
        issuing: false,
        failure: { detail: "CAA refused", retryAt: "2026-12-01T00:00:00Z", paused: true },
      },
    };
    expect(webRelayStateSchema.parse(state)).toEqual(state);
    expect(webRelayStateSchema.safeParse({ status, url: state.url }).success).toBe(false);
    expect(webRelayStateSchema.parse({ ...state, certificate: { issuing: true } })).toEqual({
      ...state,
      certificate: { issuing: true },
    });
  }
});

it("accepts Relay v2 connected state without certificate and validates Relay v2 URLs and pins", () => {
  const v2State = {
    status: "connected",
    protocol: "v2",
    url: "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=aaaaaaaaaaaaaaaaaaaaaaaaaa",
    hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
    relayUrl: "https://ws.chost.dev",
  };
  expect(webRelayStateSchema.parse(v2State)).toEqual(v2State);
  expect(
    webRelayStateSchema.parse({ status: "connecting", protocol: "v2", reason: "draining" }),
  ).toEqual({
    status: "connecting",
    protocol: "v2",
    reason: "draining",
  });
  for (const errorCode of [
    "timeout",
    "refused",
    "dns",
    "tls-cert",
    "tls-pin",
    "http-status",
    "network",
  ] as const) {
    expect(webRelayConnectionErrorCodeSchema.parse(errorCode)).toBe(errorCode);
    const connectingState = {
      status: "connecting" as const,
      protocol: "v2" as const,
      reason: "unreachable" as const,
      errorCode,
      ...(errorCode === "http-status" ? { httpStatus: 502 } : {}),
    };
    expect(webRelayStateSchema.parse(connectingState)).toEqual(connectingState);
  }
  expect(
    webRelayStateSchema.safeParse({
      status: "connecting",
      protocol: "v2",
      reason: "unreachable",
      errorCode: "unknown-code",
    }).success,
  ).toBe(false);
  for (const badStatus of [99, 600, 502.5]) {
    expect(
      webRelayStateSchema.safeParse({
        status: "connecting",
        protocol: "v2",
        reason: "unreachable",
        errorCode: "http-status",
        httpStatus: badStatus,
      }).success,
      String(badStatus),
    ).toBe(false);
  }
  for (const url of [
    "https://ws.chost.dev",
    "https://192.0.2.10:18443",
    "https://example.com:8443/relay",
    "http://127.0.0.1:8080",
    "wss://relay.example.com/v2",
  ]) {
    expect(webRelayUrlSchema.safeParse(url).success, url).toBe(true);
  }
  for (const bad of [
    "",
    "relay.example.com",
    "ftp://example.com",
    "https://user:pass@example.com",
  ]) {
    expect(webRelayUrlSchema.safeParse(bad).success, bad).toBe(false);
  }
  expect(webRelayPinSchema.safeParse("A".repeat(43)).success).toBe(true);
  expect(webRelayPinSchema.safeParse("short").success).toBe(false);
});
