import assert from "node:assert/strict";
import { it } from "node:test";
import { LOCAL_CREDENTIAL } from "../src/auth.ts";
import { checkPeerPreferences } from "../src/peer-host-grants.ts";
import { sanitizeLocalHeaders } from "../src/peer-relay-v2-dial.ts";
import { isLanPeerPath } from "../src/remote-relay-v2/bridge.ts";
import { RELAY_V2_BRIDGE_HEADER } from "../src/request-trust.ts";
import { lanCandidates, lanNetwork } from "../src/peer-lan.ts";

it("filters LAN advertisements to canonical unicast IPv4 neighbors on physical interfaces", () => {
  const nic = (address: string) => ({
    address,
    family: "IPv4" as const,
    netmask: "255.255.255.0",
    internal: false,
    mac: "00:00:00:00:00:00",
    cidr: address + "/24",
  });
  const origins = [
    "192.168.10.11",
    "192.168.10.0",
    "192.168.10.255",
    "127.0.0.1",
    "169.254.1.1",
    "192.168.11.4",
    "10.1.2.3",
    "example.com",
    "user@192.168.10.10",
    "192.168.10.10/x",
    "192.168.10.10:4400",
    "192.168.10.10:4400",
  ];
  const shareOrigins = origins.map((value) => ({
    kind: "lan" as const,
    origin: "http://" + value,
  }));
  assert.deepEqual(
    lanCandidates(
      { shareOrigins: [...shareOrigins, { kind: "public", origin: "http://192.168.10.12" }] },
      { en0: [nic("192.168.10.11")], docker0: [nic("10.1.2.1")] },
    ),
    ["http://192.168.10.10:4400"],
  );
});

it("keeps administrative paths and local credentials out of LAN streams", () => {
  for (const path of [
    "/api/peer/v1/account/quota",
    "/api/peer/v1/peers",
    "/api/peer/v1/update",
    "/api/ch/v1/../account",
    "/api/peer/v1/peers/../manifest",
    "/api/remote.mux",
  ]) {
    assert.equal(isLanPeerPath(path), false);
    assert.equal(isLanPeerPath(path, true), false);
  }
  assert.equal(isLanPeerPath("/api/peer/v1/terminals/mux"), false);
  assert.equal(isLanPeerPath("/api/peer/v1/file", true), false);
  assert.deepEqual(
    sanitizeLocalHeaders(
      {
        authorization: "fixture",
        cookie: "fixture",
        forwarded: "fixture",
        "x-forwarded-for": "fixture",
        [RELAY_V2_BRIDGE_HEADER]: "fixture",
        range: "bytes=0-5",
      },
      true,
      true,
    ),
    { range: "bytes=0-5" },
  );
});
it("reports invalid-config for non-Relay peers and bounds reconnect jitter", () => {
  const ctx = {
    auth: { local: true, credential: LOCAL_CREDENTIAL, release() {} },
    loopback: true,
  } as Parameters<typeof checkPeerPreferences>[0];
  const record = {
    peerId: "test",
    origin: "http://localhost",
    enabled: true,
    token: "fixture",
    name: "test",
    createdAt: "",
    updatedAt: "",
  };
  assert.throws(() => checkPeerPreferences(ctx, record, { preferLan: true }), {
    code: "remote/invalid-config",
  });
  for (const round of [0, 1, 4, 8, 100]) {
    const cap = Math.min(120000, 2000 * 2 ** round);
    const delay = lanNetwork.retryDelay(round);
    assert.ok(delay >= cap * 0.75 && delay <= cap);
  }
});
