import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AccountPairClient,
  classifyAccountDevice,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  generateEphemeralPairKeyPair,
  saveAccountSession,
} from "./account-pair.js";
import {
  ACCOUNT_DEVICES_CACHE_STORAGE_KEY,
  mergeSignalDevicesWithDirectory,
  parseSignalRetryAfterMs,
  resolveSignalWsUrl,
  SIGNAL_SUBPROTOCOL,
  SIGNAL_TOKEN_SUBPROTOCOL_PREFIX,
  SIGNAL_WS_CLOSE_DISABLED,
} from "./account-signal.js";
import { createLocalSignalTestHarness } from "../../account-worker/src/signal/local-signal-runtime.mjs";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

/**
 * Adapts the local DO MockWebSocket into a standard browser-like WebSocket
 * backed by `harness.openSignalWs(...)`, while asserting `Sec-WebSocket-Protocol`
 * auth (never `?token=`).
 */
function createHarnessBrowserWebSocketFactory(harness, captured) {
  return (url, protocols) => {
    captured.urls.push(url);
    captured.protocols.push(protocols);
    assert.equal(new URL(url).searchParams.has("token"), false, "must never pass token in query");
    assert.ok(Array.isArray(protocols) && protocols.length === 2);
    assert.equal(protocols[0], SIGNAL_SUBPROTOCOL);
    assert.ok(protocols[1].startsWith(SIGNAL_TOKEN_SUBPROTOCOL_PREFIX));
    const signalToken = protocols[1].slice(SIGNAL_TOKEN_SUBPROTOCOL_PREFIX.length);

    const listeners = { open: new Set(), message: new Set(), close: new Set(), error: new Set() };
    let innerWs = null;
    let readyState = 0;

    const wrapper = {
      get readyState() {
        return readyState;
      },
      addEventListener(type, fn) {
        listeners[type]?.add(fn);
      },
      removeEventListener(type, fn) {
        listeners[type]?.delete(fn);
      },
      send(data) {
        if (!innerWs) throw new Error("Socket not open");
        innerWs.send(data);
      },
      close(code = 1000, reason = "") {
        readyState = 3;
        innerWs?.close(code, reason);
      },
    };

    const emit = (type, event) => {
      for (const fn of [...listeners[type]]) {
        fn(event);
      }
    };

    void harness
      .connectSignalWs({
        signalToken,
        useSubprotocol: true,
      })
      .then((res) => {
        if (res.status !== 101 || !res.webSocket) {
          readyState = 3;
          emit("close", { code: res.status === 503 ? SIGNAL_WS_CLOSE_DISABLED : 1006 });
          return;
        }
        assert.equal(
          res.headers.get("sec-websocket-protocol"),
          SIGNAL_SUBPROTOCOL,
          "server must echo only non-secret subprotocol",
        );
        innerWs = res.webSocket;
        readyState = 1;
        innerWs.onMessage((data) => emit("message", { data }));
        innerWs.onClose((info) => {
          readyState = 3;
          emit("close", info || { code: 1000 });
        });
        emit("open", {});
      })
      .catch(() => {
        readyState = 3;
        emit("error", {});
        emit("close", { code: 1006 });
      });

    return wrapper;
  };
}

function extractCookie(setCookieHeader, name) {
  for (const part of String(setCookieHeader || "").split(",")) {
    const match = new RegExp(`(?:^|\\s)${name}=([^;]+)`).exec(part);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

async function devLogin(harness, email, displayName) {
  const devRes = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email, displayName, sub: email },
  });
  assert.equal(devRes.status, 200);
  const cookieVal = extractCookie(devRes.headers.get("set-cookie"), "chost_session");
  const cookieHeader = `chost_session=${encodeURIComponent(cookieVal)}`;

  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind: "web", clientName: displayName },
  });
  const { deviceCode, userCode } = await startRes.json();

  const pageRes = await harness.req(`/device?user_code=${encodeURIComponent(userCode)}`, {
    headers: { cookie: cookieHeader },
  });
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(await pageRes.text())?.[1];
  assert.ok(csrf);

  const approveRes = await harness.req("/device/approve", {
    method: "POST",
    headers: {
      cookie: cookieHeader,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      user_code: userCode,
      csrf,
      action: "approve",
      lang: "en",
    }).toString(),
  });
  assert.equal(approveRes.status, 200);

  const pollRes = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode },
  });
  const tokens = await pollRes.json();
  assert.equal(tokens.status, "approved");
  return tokens;
}

async function mintToken(harness, accessToken, deviceId, clientRole) {
  const res = await harness.req("/v1/signal/token", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
    body: { deviceId, clientRole },
  });
  assert.equal(res.status, 200);
  return res.json();
}

describe("Web Shell unified DO signaling, self-hosted E2EE pairing, cooldown, and cache", () => {
  it("keeps production traffic untouched when enableSignalChannel is false (default)", async () => {
    const storage = createMemoryStorage();
    saveAccountSession(
      {
        accessToken: "acc_1",
        refreshToken: "ref_1",
        user: { id: "usr_1", displayName: "Alice" },
      },
      storage,
    );
    const seenPaths = [];
    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      storage,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        seenPaths.push(parsed.pathname);
        if (parsed.pathname === "/v1/devices") {
          return new Response(JSON.stringify({ serverTime: 1000, devices: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
      },
    });

    await client.listDevices();
    assert.equal(
      seenPaths.some((p) => p.startsWith("/v1/signal/")),
      false,
      "default client must not call /v1/signal/* when opt-in flag is off",
    );
  });

  it("discovers official + self-hosted + Tailscale hosts via real UserSignalDO, enforces immediate offline, and completes 1-RTT E2EE self-hosted pairing", async () => {
    const harness = await createLocalSignalTestHarness({
      initialNowMs: 1_766_700_000_000,
      allowDevAuth: true,
    });
    try {
      const hostSession = await devLogin(harness, "web-e2e@example.com", "Alice");
      const webSession = await devLogin(harness, "web-e2e@example.com", "Alice");

      const hostToken = await mintToken(
        harness,
        hostSession.accessToken,
        "desk_self_hosted_1",
        "host",
      );
      const hostOpen = await harness.connectSignalWs({ signalToken: hostToken.signalToken });
      assert.equal(hostOpen.status, 101);
      const hostWs = hostOpen.webSocket;

      const hostKeyPair = await generateEphemeralPairKeyPair();
      let receivedFinalize = null;

      hostWs.onMessage(async (raw) => {
        if (raw === "pong") return;
        const msg = JSON.parse(raw);
        if (msg.type === "pair_request") {
          const keys = await derivePairSessionKeys({
            ownPrivateKey: hostKeyPair.privateKey,
            peerPublicKeyBase64Url: msg.fromPublicKey,
            requestId: msg.requestId,
            fromDeviceId: msg.fromDeviceId,
            toDeviceId: "desk_self_hosted_1",
          });
          const ct = await encryptPeerShareEnvelope(
            keys.keyBtoA,
            {
              v: 1,
              origin: "https://my-self-hosted.example.com",
              token: "SelfHostedSecretPskToken1234567890",
              name: "Home Self-Hosted Mac",
              relayV2: {
                relayUrl: "https://my-self-hosted.example.com",
                hostId: "m5q2x7k3n3p4r4t6v2w5y7z2ab",
                trustDomain: "self-hosted",
              },
            },
            {
              requestId: msg.requestId,
              fromDeviceId: msg.fromDeviceId,
              toDeviceId: "desk_self_hosted_1",
              direction: "b2a",
            },
          );
          hostWs.send(
            JSON.stringify({
              type: "pair_response",
              requestId: msg.requestId,
              ok: true,
              toPublicKey: hostKeyPair.publicKeyBase64Url,
              bToACiphertext: ct,
            }),
          );
        } else if (msg.type === "pair_finalize") {
          receivedFinalize = msg;
        }
      });

      hostWs.send(
        JSON.stringify({
          type: "register",
          profile: {
            name: "Home Self-Hosted Mac",
            platform: "darwin",
            appVersion: "0.63.0",
            clientRole: "host",
            remoteAccessEnabled: true,
            reachability: "global",
            transportKinds: ["self_hosted_relay", "tailscale"],
            relayHostId: "m5q2x7k3n3p4r4t6v2w5y7z2ab",
            shareFingerprint: "self_fp_12345678",
            supportsSignalPair: true,
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      const storage = createMemoryStorage();
      storage.setItem("codexhost.relayV2.mobileDeviceId.v1", "web_client_e2e_01");
      saveAccountSession(
        {
          accessToken: webSession.accessToken,
          refreshToken: webSession.refreshToken,
          user: webSession.user,
        },
        storage,
      );

      const wsCaptured = { urls: [], protocols: [] };
      const client = new AccountPairClient({
        baseUrl: "https://account.chost.dev",
        relayBaseUrl: "https://ws.chost.dev",
        storage,
        enableSignalChannel: true,
        now: () => harness.getNow(),
        webSocketFactory: createHarnessBrowserWebSocketFactory(harness, wsCaptured),
        fetchImpl: async (url, init = {}) => {
          const parsed = new URL(url);
          if (parsed.origin === "https://ws.chost.dev") {
            return new Response(
              JSON.stringify({
                hosts: [
                  {
                    hostId: "abcdefghijklmnopqrstuvwx23",
                    deviceId: "desk_legacy_official_1",
                    name: "Legacy Official Mac",
                    platform: "darwin",
                    primaryRelayUrl: "https://ws.chost.dev",
                    supportsAccountPair: true,
                    shareable: true,
                    online: true,
                    connectedAt: harness.getNow(),
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return harness.req(parsed.pathname + parsed.search, {
            method: init.method || "GET",
            headers: Object.fromEntries(new Headers(init.headers || {}).entries()),
            body: init.body,
          });
        },
      });

      const list1 = await client.listDevices();
      const selfHosted = list1.devices.find((d) => d.deviceId === "desk_self_hosted_1");
      const legacyHost = list1.devices.find((d) => d.deviceId === "desk_legacy_official_1");
      assert.ok(selfHosted, "self-hosted computer must be discovered via DO signaling");
      assert.equal(selfHosted.online, true);
      assert.equal(selfHosted.signalManaged, true);
      assert.equal(selfHosted.supportsSignalPair, true);
      assert.equal(classifyAccountDevice(selfHosted), "relay");
      assert.ok(legacyHost && legacyHost.online, "legacy Relay v2 host stays compatible");

      // Complete 1-RTT E2EE pairing over DO WebSocket without ever touching official relay!
      const phases = [];
      const paired = await client.pairAndGetRelayProfile(selfHosted, {
        onPhase: (p) => phases.push(p),
      });
      assert.equal(paired.payload.relayV2.relayUrl, "https://my-self-hosted.example.com");
      assert.equal(paired.payload.relayV2.trustDomain, "self-hosted");
      assert.equal(paired.payload.token, "SelfHostedSecretPskToken1234567890");
      assert.match(paired.sasCode, /^\d{3}-\d{3}$/);
      assert.ok(phases.includes("decrypting"));
      assert.ok(receivedFinalize && receivedFinalize.initiatorShareUnavailable === true);
      assert.equal(wsCaptured.urls.length, 1);

      // Disconnect self-hosted host -> immediately flips offline via authoritative `signalManaged`.
      hostWs.close(1000, "shutdown");
      await new Promise((r) => setTimeout(r, 10));
      const list2 = await client.listDevices();
      const selfHostedAfter = list2.devices.find((d) => d.deviceId === "desk_self_hosted_1");
      assert.ok(selfHostedAfter);
      assert.equal(selfHostedAfter.online, false);
      assert.equal(selfHostedAfter.signalManaged, true);
    } finally {
      harness.close();
    }
  });

  it("propagates terminal PAIR_REJECTED when host disables autoPair without falling back to legacy", async () => {
    const harness = await createLocalSignalTestHarness({
      initialNowMs: 1_766_700_000_000,
      allowDevAuth: true,
    });
    try {
      const hostSession = await devLogin(harness, "web-reject@example.com", "Bob");
      const webSession = await devLogin(harness, "web-reject@example.com", "Bob");

      const hostToken = await mintToken(harness, hostSession.accessToken, "desk_reject_1", "host");
      const hostWs = (await harness.connectSignalWs({ signalToken: hostToken.signalToken }))
        .webSocket;
      hostWs.onMessage((raw) => {
        if (raw === "pong") return;
        const msg = JSON.parse(raw);
        if (msg.type === "pair_request") {
          hostWs.send(
            JSON.stringify({
              type: "pair_response",
              requestId: msg.requestId,
              ok: false,
              code: "rejected",
              error: "auto_pair_disabled",
            }),
          );
        }
      });
      hostWs.send(
        JSON.stringify({
          type: "register",
          profile: {
            name: "Locked Mac",
            platform: "darwin",
            clientRole: "host",
            remoteAccessEnabled: true,
            reachability: "global",
            supportsSignalPair: true,
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      const storage = createMemoryStorage();
      storage.setItem("codexhost.relayV2.mobileDeviceId.v1", "web_reject_1");
      saveAccountSession(
        {
          accessToken: webSession.accessToken,
          refreshToken: webSession.refreshToken,
          user: webSession.user,
        },
        storage,
      );

      let legacyPairCalls = 0;
      const client = new AccountPairClient({
        baseUrl: "https://account.chost.dev",
        storage,
        enableSignalChannel: true,
        now: () => harness.getNow(),
        webSocketFactory: createHarnessBrowserWebSocketFactory(harness, {
          urls: [],
          protocols: [],
        }),
        fetchImpl: async (url, init = {}) => {
          const parsed = new URL(url);
          if (parsed.pathname === "/v1/devices/pair-requests") {
            legacyPairCalls += 1;
          }
          if (parsed.origin === "https://ws.chost.dev") {
            return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
          }
          return harness.req(parsed.pathname + parsed.search, {
            method: init.method || "GET",
            headers: Object.fromEntries(new Headers(init.headers || {}).entries()),
            body: init.body,
          });
        },
      });

      const { devices } = await client.listDevices();
      assert.equal(devices.length, 1);
      await assert.rejects(
        () => client.pairAndGetRelayProfile(devices[0]),
        (err) => err?.code === "PAIR_REJECTED",
      );
      assert.equal(
        legacyPairCalls,
        0,
        "rejected DO pair must not fall back to legacy pair-requests",
      );
    } finally {
      harness.close();
    }
  });

  it("enforces unified 15-minute Retry-After cooldown even with cached signalToken and falls back to cached devices on weak network", async () => {
    let nowMs = 1_766_800_000_000;
    let signalDisabled = false;
    let accountOutage = false;
    let signalTokenCalls = 0;
    let signalDevicesCalls = 0;
    const storage = createMemoryStorage();
    saveAccountSession(
      {
        accessToken: "acc_cool",
        refreshToken: "ref_cool",
        user: { id: "usr_cool", displayName: "Carol" },
      },
      storage,
    );

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      storage,
      enableSignalChannel: true,
      now: () => nowMs,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        if (accountOutage) {
          throw new Error("ECONNRESET");
        }
        if (parsed.origin === "https://ws.chost.dev") {
          return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
        }
        if (parsed.pathname === "/v1/signal/token") {
          signalTokenCalls += 1;
          if (signalDisabled) {
            return new Response(
              JSON.stringify({ ok: false, error: "signal_disabled", retryAfterSec: 900 }),
              { status: 503, headers: { "retry-after": "900" } },
            );
          }
          return new Response(
            JSON.stringify({
              signalToken: "sig_cached_tok",
              expiresAt: nowMs + 3_600_000,
              signalUrl: "wss://account.chost.dev/v1/signal/ws",
            }),
            { status: 200 },
          );
        }
        if (parsed.pathname === "/v1/signal/devices") {
          signalDevicesCalls += 1;
          if (signalDisabled) {
            return new Response(
              JSON.stringify({ ok: false, error: "signal_disabled", retryAfterSec: 900 }),
              { status: 503, headers: { "retry-after": "900" } },
            );
          }
          return new Response(
            JSON.stringify({
              serverTime: nowMs,
              devices: [
                {
                  deviceId: "desk_cached_1",
                  name: "Cached Self-Hosted Mac",
                  platform: "darwin",
                  clientRole: "host",
                  signalManaged: true,
                  signalOnline: true,
                  remoteAccessEnabled: true,
                  reachability: "tailscale",
                  transportKinds: ["tailscale"],
                  supportsSignalPair: true,
                  lastSeenAt: nowMs,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (parsed.pathname === "/v1/devices") {
          return new Response(
            JSON.stringify({
              serverTime: nowMs,
              devices: [
                {
                  deviceId: "desk_cached_1",
                  name: "Cached Self-Hosted Mac",
                  platform: "darwin",
                  shareable: true,
                  reachability: "global",
                  online: true,
                  lastSeenAt: nowMs,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
    });

    // 1. Prime valid cached signalToken and device cache.
    const first = await client.listDevices();
    assert.equal(first.devices.length, 1);
    assert.equal(first.devices[0].reachability, "global");
    assert.equal(first.devices[0].signalReachability, "tailscale");
    assert.equal(classifyAccountDevice(first.devices[0]), "relay");
    assert.equal(signalTokenCalls, 1);
    assert.equal(signalDevicesCalls, 1);
    assert.equal(client.loadCachedDevices().length, 1);

    // 2. Server rolls back signaling (503 + Retry-After: 900). Cached signalToken still exists,
    //    yet repeated manual refreshes during the next 14 minutes must make ZERO /v1/signal/* calls.
    signalDisabled = true;
    await client.listDevices(); // hits /v1/signal/devices -> 503 -> engages 900s cooldown, falls back to /v1/devices
    assert.equal(signalDevicesCalls, 2);

    for (let minute = 1; minute <= 14; minute += 1) {
      nowMs += 60_000;
      await client.listDevices();
    }
    assert.equal(signalTokenCalls, 1, "must not re-mint signalToken during 15m cooldown");
    assert.equal(signalDevicesCalls, 2, "must not call /v1/signal/devices during 15m cooldown");
    assert.equal(client.isSignedIn(), true, "503 rollback must never sign out user");

    // 3. After 15m cooldown expires, signaling automatically recovers.
    signalDisabled = false;
    nowMs += 2 * 60_000;
    await client.listDevices();
    assert.equal(signalTokenCalls, 2);
    assert.equal(signalDevicesCalls, 3);

    // 4. Total network outage -> serves local device cache gracefully without signing out!
    accountOutage = true;
    const offlineFallback = await client.listDevices();
    assert.equal(offlineFallback.fromCache, true);
    assert.equal(offlineFallback.devices.length, 1);
    assert.equal(offlineFallback.devices[0].deviceId, "desk_cached_1");
    assert.equal(client.isSignedIn(), true);

    // 5. Logout clears device cache immediately.
    accountOutage = false;
    await client.logout();
    assert.equal(storage.getItem(ACCOUNT_DEVICES_CACHE_STORAGE_KEY), null);
  });

  it("does not allow stale Relay v2 online entry to override authoritative signalManaged offline state", () => {
    const merged = mergeSignalDevicesWithDirectory(
      [
        {
          deviceId: "desk_signal_off",
          name: "Signal Mac",
          platform: "darwin",
          clientRole: "host",
          relayHostId: "abcdefghijklmnopqrstuvwx23",
          signalManaged: true,
          signalOnline: false,
          remoteAccessEnabled: true,
          reachability: "global",
          lastSeenAt: 1000,
        },
      ],
      [
        {
          hostId: "abcdefghijklmnopqrstuvwx23",
          deviceId: "desk_signal_off",
          name: "Stale Relay Mac",
          online: true,
          connectedAt: 2000,
        },
      ],
      "https://ws.chost.dev",
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0].online, false);
    assert.equal(merged[0].signalManaged, true);
  });

  it("validates signal WebSocket URLs and parses Retry-After headers safely", () => {
    assert.equal(
      resolveSignalWsUrl("wss://signal.chost.dev/v1/signal/ws", "https://account.chost.dev"),
      "wss://signal.chost.dev/v1/signal/ws",
    );
    assert.equal(
      resolveSignalWsUrl("ws://insecure.example.com/v1/signal/ws", "https://account.chost.dev"),
      null,
    );
    assert.equal(
      resolveSignalWsUrl("ws://127.0.0.1:8787/v1/signal/ws", "http://127.0.0.1:8787"),
      "ws://127.0.0.1:8787/v1/signal/ws",
    );
    assert.equal(parseSignalRetryAfterMs(new Headers({ "retry-after": "900" }), null, 0), 900_000);
    assert.equal(parseSignalRetryAfterMs(null, { retryAfterSec: 120 }, 0), 120_000);
  });
});
