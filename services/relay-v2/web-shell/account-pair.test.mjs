import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACCOUNT_STORAGE_KEY,
  AccountPairClient,
  classifyAccountDevice,
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  findMatchingSavedHostForDevice,
  generateEphemeralPairKeyPair,
  importPairPrivateKeyPkcs8,
  loadAccountSession,
  saveAccountSession,
} from "./account-pair.js";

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

describe("Relay v2 Web Shell account-pair E2EE crypto", () => {
  it("decrypts the desktop reference test vector byte-for-byte", async () => {
    const requestId = "pair_vec_001";
    const fromDeviceId = "mob_ios_001";
    const toDeviceId = "desk_mac_001";
    const initiatorPrivPkcs8 =
      "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0l7kM64Xgda-tjS81oQjIckhpqhIRU9z-vshgR3MJKGhRANCAAS5HXAQKwu35XDTEU9DdlolD4RSUueG1zo2UOaTMMCN7ysUCp2kGSTJLejslsHfQ1TFdhkWeD3rNmBIDOhSKZDc";
    const responderPubKey =
      "BDTU8GTO-MnfiHqqNxmFB9UDRp_BhgOOPGh_aGSoxt-5oMG-NK1rpQwzhx1qyF2ityXpErRpIsSYTQiwfYUyPIA";
    const expectedSasCode = "041-899";
    const responderCiphertext =
      "OEeYpIEWajyGyBiWio7kHveo8oCnSB45B6bj8rrPyih5cvmSsPDug3xT1c5NAIi2Bp5vL0N4nktLbDi9c8z8j73hr9Zz2_9XezpF9zIvFSGvbNOr7fMX8Tbaro_Twu-VBebKxrSWd-M49fUmI7j-eFQAdr7575avyaRGk3WbrqEnBYIUFNVEBTdCD9R0Or3FXrJ7oFu8yFusyNOCA221-ymUiSdw0vQgCvgwb7rMF6VKu7b20CtVeMjGFWdyPu55qomuM_hV5aWGD8g5uSiYxVCcn_cNFBy-bZezzeXlwCxk657rit7POLjwblZNxSomGh45J-WDyzqdKgoaVMUU";

    const ownPrivateKey = await importPairPrivateKeyPkcs8(initiatorPrivPkcs8);
    const derived = await derivePairSessionKeys({
      ownPrivateKey,
      peerPublicKeyBase64Url: responderPubKey,
      requestId,
      fromDeviceId,
      toDeviceId,
    });

    assert.equal(derived.sasCode, expectedSasCode);

    const decrypted = await decryptPeerShareEnvelope(derived.keyBtoA, responderCiphertext, {
      requestId,
      fromDeviceId,
      toDeviceId,
      direction: "b2a",
    });

    assert.equal(decrypted.v, 1);
    assert.equal(decrypted.origin, "https://app.chost.dev");
    assert.equal(decrypted.token, "RelayE2EEKeyBase64UrlTestValue1234567890abc");
    assert.equal(decrypted.name, "MacBook Pro M4");
    assert.equal(decrypted.relayV2.relayUrl, "https://ws.chost.dev");
    assert.equal(decrypted.relayV2.hostId, "abcdefghijklmnopqrstuvwx23");
    assert.equal(decrypted.relayV2.trustDomain, "official");

    // Wrong AAD direction must fail authentication
    await assert.rejects(() =>
      decryptPeerShareEnvelope(derived.keyBtoA, responderCiphertext, {
        requestId,
        fromDeviceId,
        toDeviceId,
        direction: "a2b",
      }),
    );
  });

  it("round-trips ephemeral ECDH key generation, SAS derivation, and AES-GCM encryption", async () => {
    const mobile = await generateEphemeralPairKeyPair();
    const desktop = await generateEphemeralPairKeyPair();
    const ctx = {
      requestId: "req_roundtrip_1",
      fromDeviceId: "mob_01",
      toDeviceId: "desk_01",
    };

    const mobileKeys = await derivePairSessionKeys({
      ownPrivateKey: mobile.privateKey,
      peerPublicKeyBase64Url: desktop.publicKeyBase64Url,
      ...ctx,
    });
    const desktopKeys = await derivePairSessionKeys({
      ownPrivateKey: desktop.privateKey,
      peerPublicKeyBase64Url: mobile.publicKeyBase64Url,
      ...ctx,
    });

    assert.equal(mobileKeys.sasCode, desktopKeys.sasCode);
    assert.match(mobileKeys.sasCode, /^\d{3}-\d{3}$/);

    const payload = {
      v: 1,
      origin: "https://app.chost.dev",
      token: "test_secret_token_987654321",
      name: "Office Studio",
      relayV2: {
        relayUrl: "https://ws.chost.dev",
        hostId: "m5q2x7k3n3p4r4t6v2w5y7z2ab",
      },
    };
    const ct = await encryptPeerShareEnvelope(desktopKeys.keyBtoA, payload, {
      ...ctx,
      direction: "b2a",
    });
    const decoded = await decryptPeerShareEnvelope(mobileKeys.keyBtoA, ct, {
      ...ctx,
      direction: "b2a",
    });
    assert.deepEqual(decoded, payload);
  });
});

describe("AccountPairClient login, 401 refresh, device classification, and 1-click E2EE pairing", () => {
  it("runs Device Code login, persists session, auto-refreshes on 401, pairs over E2EE, and logs out cleanly", async () => {
    const storage = createMemoryStorage();
    const desktopKeys = await generateEphemeralPairKeyPair();
    let activeAccessToken = "access_v1";
    let activeRefreshToken = "refresh_v1";
    let pollStep = 0;
    let finalizePayload = null;
    let logoutCalledWith = null;

    const mockFetch = async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method || "GET";
      const headers = new Headers(init.headers || {});
      const body = init.body ? JSON.parse(init.body) : null;

      if (method === "POST" && parsed.pathname === "/v1/device/start") {
        return new Response(
          JSON.stringify({
            deviceCode: "dc_123",
            userCode: "ABCD-EFGH",
            verificationUri: "https://account.chost.dev/device",
            verificationUriComplete: "https://account.chost.dev/device?user_code=ABCD-EFGH",
            expiresIn: 600,
            interval: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "POST" && parsed.pathname === "/v1/device/poll") {
        assert.equal(body.deviceCode, "dc_123");
        return new Response(
          JSON.stringify({
            status: "approved",
            accessToken: activeAccessToken,
            refreshToken: activeRefreshToken,
            user: {
              id: "usr_1",
              displayName: "Alice",
              email: "alice@example.com",
              tier: "pro",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "POST" && parsed.pathname === "/v1/auth/refresh") {
        assert.equal(body.refreshToken, activeRefreshToken);
        activeAccessToken = "access_v2";
        activeRefreshToken = "refresh_v2";
        return new Response(
          JSON.stringify({
            accessToken: activeAccessToken,
            refreshToken: activeRefreshToken,
            user: {
              id: "usr_1",
              displayName: "Alice",
              email: "alice@example.com",
              tier: "pro",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "POST" && parsed.pathname === "/v1/auth/logout") {
        logoutCalledWith = body;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // Authenticated routes: reject access_v1 to force 401 refresh!
      const auth = headers.get("authorization");
      if (auth !== `Bearer ${activeAccessToken}` || auth === "Bearer access_v1") {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }

      if (method === "GET" && parsed.pathname === "/v1/devices") {
        return new Response(
          JSON.stringify({
            serverTime: 1_766_600_000_000,
            devices: [
              {
                deviceId: "desk_mac_01",
                name: "MacBook Pro",
                platform: "darwin-arm64",
                appVersion: "0.18.2",
                relayHostId: "abcdefghijklmnopqrstuvwx23",
                shareable: true,
                shareFingerprint: "fp_1234567890abcd",
                reachability: "global",
                online: true,
                lastSeenAt: 1_766_599_995_000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "POST" && parsed.pathname === "/v1/devices/pair-requests") {
        mockFetch.lastCreate = body;
        return new Response(
          JSON.stringify({
            id: "pair_req_01",
            fromDeviceId: body.fromDeviceId,
            toDeviceId: body.toDeviceId,
            status: "pending",
            initiatorPubKey: body.initiatorPubKey,
            expiresAt: 1_766_600_180_000,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "GET" && parsed.pathname === "/v1/devices/pair-requests/pair_req_01") {
        pollStep += 1;
        if (pollStep === 1) {
          return new Response(
            JSON.stringify({
              id: "pair_req_01",
              status: "verifying",
              responderPubKey: desktopKeys.publicKeyBase64Url,
              expiresAt: 1_766_600_180_000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const derived = await derivePairSessionKeys({
          ownPrivateKey: desktopKeys.privateKey,
          peerPublicKeyBase64Url: mockFetch.lastCreate.initiatorPubKey,
          requestId: "pair_req_01",
          fromDeviceId: mockFetch.lastCreate.fromDeviceId,
          toDeviceId: "desk_mac_01",
        });
        const ct = await encryptPeerShareEnvelope(
          derived.keyBtoA,
          {
            v: 1,
            origin: "https://app.chost.dev",
            token: "fresh_e2ee_psk_token_xyz",
            name: "MacBook Pro",
            relayV2: {
              relayUrl: "https://ws.chost.dev",
              hostId: "abcdefghijklmnopqrstuvwx23",
              trustDomain: "official",
            },
          },
          {
            requestId: "pair_req_01",
            fromDeviceId: mockFetch.lastCreate.fromDeviceId,
            toDeviceId: "desk_mac_01",
            direction: "b2a",
          },
        );
        return new Response(
          JSON.stringify({
            id: "pair_req_01",
            status: "approved",
            responderPubKey: desktopKeys.publicKeyBase64Url,
            responderCiphertext: ct,
            expiresAt: 1_766_600_180_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (
        method === "POST" &&
        parsed.pathname === "/v1/devices/pair-requests/pair_req_01/finalize"
      ) {
        finalizePayload = body;
        return new Response(JSON.stringify({ id: "pair_req_01", status: "completed" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
    };

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      fetchImpl: mockFetch,
      storage,
      now: () => 1_766_600_000_000,
      sleep: async () => {},
    });

    const start = await client.startDeviceLogin();
    assert.equal(start.userCode, "ABCD-EFGH");

    const poll = await client.pollDeviceLoginOnce(start.deviceCode);
    assert.equal(poll.status, "approved");
    assert.equal(loadAccountSession(storage).accessToken, "access_v1");

    // Calling listDevices hits 401 with access_v1, auto-refreshes to access_v2, and succeeds
    const list = await client.listDevices();
    assert.equal(list.devices.length, 1);
    assert.equal(loadAccountSession(storage).accessToken, "access_v2");
    assert.equal(loadAccountSession(storage).refreshToken, "refresh_v2");

    // Complete 1-click E2EE pairing and verify finalize sends initiatorShareUnavailable: true
    const paired = await client.pairAndGetRelayProfile(list.devices[0], { pollIntervalMs: 1 });
    assert.equal(paired.payload.token, "fresh_e2ee_psk_token_xyz");
    assert.equal(paired.payload.relayV2.hostId, "abcdefghijklmnopqrstuvwx23");
    assert.deepEqual(finalizePayload, {
      deviceId: client.getDeviceId(),
      initiatorShareUnavailable: true,
    });

    // Logout calls /v1/auth/logout and clears only ACCOUNT_STORAGE_KEY
    storage.setItem("codexhost.relayV2.hosts.v1", JSON.stringify([{ hostId: "saved" }]));
    await client.logout();
    assert.deepEqual(logoutCalledWith, { refreshToken: "refresh_v2" });
    assert.equal(storage.getItem(ACCOUNT_STORAGE_KEY), null);
    assert.ok(storage.getItem("codexhost.relayV2.hosts.v1"));
  });

  it("classifies devices and matches saved hosts by shareFingerprint", () => {
    const relayDev = {
      deviceId: "d1",
      online: true,
      relayHostId: "abcdefghijklmnopqrstuvwx23",
      shareable: true,
      shareFingerprint: "fp_aaaabbbbcccc",
      reachability: "global",
    };
    const lanDev = {
      deviceId: "d2",
      online: true,
      relayHostId: null,
      shareable: true,
      reachability: "lan",
    };
    const offlineDev = {
      deviceId: "d3",
      online: false,
      relayHostId: "abcdefghijklmnopqrstuvwx23",
      shareable: true,
    };

    assert.equal(classifyAccountDevice(relayDev), "relay");
    assert.equal(classifyAccountDevice(lanDev), "lan-only");
    assert.equal(classifyAccountDevice(offlineDev), "offline");

    const saved = [
      {
        hostId: "abcdefghijklmnopqrstuvwx23",
        relayUrl: "https://ws.chost.dev",
        key: "k1",
        accountDeviceId: "d1",
        shareFingerprint: "fp_aaaabbbbcccc",
      },
    ];
    assert.equal(findMatchingSavedHostForDevice(saved, relayDev).fingerprintMatch, true);
    assert.equal(
      findMatchingSavedHostForDevice(saved, { ...relayDev, shareFingerprint: "fp_rotated12345" })
        .fingerprintMatch,
      false,
    );

    const storage = createMemoryStorage();
    const savedSess = saveAccountSession(
      {
        accessToken: "t1",
        refreshToken: "r1",
        relayToken: "rt1",
        user: { id: "u1", displayName: "Bob", avatarUrl: "javascript:alert(1)" },
      },
      storage,
    );
    assert.equal(savedSess.user.avatarUrl, null);
    assert.equal(savedSess.relayToken, "rt1");
    assert.equal(loadAccountSession(storage).relayToken, "rt1");
  });

  it("merges real-time Relay v2 online hosts and completes 1-RTT E2EE pairing with zero account-worker pairing calls", async () => {
    const storage = createMemoryStorage();
    const desktopKeys = await generateEphemeralPairKeyPair();
    saveAccountSession(
      {
        accessToken: "acc_live",
        refreshToken: "ref_live",
        relayToken: "relay_jwt_valid",
        user: { id: "usr_live", displayName: "Dana", tier: "pro" },
      },
      storage,
    );

    const seenUrls = [];
    const mockFetch = async (url, init = {}) => {
      const parsed = new URL(url);
      seenUrls.push(`${parsed.origin}${parsed.pathname}`);
      const headers = new Headers(init.headers || {});
      const body = init.body ? JSON.parse(init.body) : null;

      if (parsed.origin === "https://account.chost.dev" && parsed.pathname === "/v1/devices") {
        // Directory shows the host as stale/offline (no periodic heartbeat)
        return new Response(
          JSON.stringify({
            serverTime: 1_766_700_000_000,
            devices: [
              {
                deviceId: "desk_mac_live",
                name: "Old Name",
                platform: "darwin",
                relayHostId: "abcdefghijklmnopqrstuvwx23",
                shareable: true,
                shareFingerprint: "old_fp",
                reachability: "global",
                online: false,
                lastSeenAt: 1_766_600_000_000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (parsed.origin === "https://ws.chost.dev" && parsed.pathname === "/v2/account/hosts") {
        assert.equal(headers.get("authorization"), "Bearer relay_jwt_valid");
        return new Response(
          JSON.stringify({
            hosts: [
              {
                hostId: "abcdefghijklmnopqrstuvwx23",
                deviceId: "desk_mac_live",
                name: "Studio Mac",
                platform: "darwin",
                appVersion: "0.58.0",
                primaryRelayUrl: "https://ws.chost.dev",
                shareFingerprint: "live_fp_12345678",
                shareable: true,
                supportsAccountPair: true,
                online: true,
                connectedAt: 1_766_699_999_000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (
        parsed.origin === "https://ws.chost.dev" &&
        parsed.pathname === "/v2/account/pair/abcdefghijklmnopqrstuvwx23"
      ) {
        assert.equal(headers.get("authorization"), "Bearer relay_jwt_valid");
        const derived = await derivePairSessionKeys({
          ownPrivateKey: desktopKeys.privateKey,
          peerPublicKeyBase64Url: body.fromPublicKey,
          requestId: body.requestId,
          fromDeviceId: body.fromDeviceId,
          toDeviceId: "desk_mac_live",
        });
        const ct = await encryptPeerShareEnvelope(
          derived.keyBtoA,
          {
            v: 1,
            origin: "https://app.chost.dev",
            token: "relay_1rtt_secret_token_abc",
            name: "Studio Mac",
            relayV2: {
              relayUrl: "https://ws.chost.dev",
              hostId: "abcdefghijklmnopqrstuvwx23",
              trustDomain: "official",
            },
          },
          {
            requestId: body.requestId,
            fromDeviceId: body.fromDeviceId,
            toDeviceId: "desk_mac_live",
            direction: "b2a",
          },
        );
        return new Response(
          JSON.stringify({
            ok: true,
            toDeviceId: "desk_mac_live",
            toPublicKey: desktopKeys.publicKeyBase64Url,
            bToACiphertext: ct,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected request: ${url}`);
    };

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      relayBaseUrl: "https://ws.chost.dev",
      fetchImpl: mockFetch,
      storage,
    });

    const list = await client.listDevices();
    assert.equal(list.devices.length, 1);
    assert.equal(list.devices[0].online, true);
    assert.equal(list.devices[0].name, "Studio Mac");
    assert.equal(list.devices[0].shareFingerprint, "live_fp_12345678");
    assert.equal(list.devices[0].supportsAccountPair, true);

    const paired = await client.pairAndGetRelayProfile(list.devices[0]);
    assert.equal(paired.payload.token, "relay_1rtt_secret_token_abc");
    assert.equal(seenUrls.filter((u) => u.includes("/v1/devices/pair-requests")).length, 0);
  });

  it("rejects insecure HTTP relay URLs, auto-fetches missing relayToken, propagates AbortError, and isolates ensureRelayToken by session epoch", async () => {
    const storage = createMemoryStorage();
    saveAccountSession(
      {
        accessToken: "acc_legacy",
        refreshToken: "ref_legacy",
        user: { id: "usr_legacy", displayName: "Legacy" },
      },
      storage,
    );

    const calledUrls = [];
    let releaseRelayToken;
    const mockFetch = async (url, init = {}) => {
      calledUrls.push(String(url));
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/relay-token") {
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return await new Promise((resolve, reject) => {
          const onAbort = () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          };
          init.signal?.addEventListener?.("abort", onAbort, { once: true });
          releaseRelayToken = (token) => {
            init.signal?.removeEventListener?.("abort", onAbort);
            resolve(
              new Response(JSON.stringify({ relayToken: token }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          };
        });
      }
      if (parsed.origin === "https://ws.chost.dev" && parsed.pathname === "/v2/account/hosts") {
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer fetched_relay_jwt");
        return new Response(JSON.stringify({ hosts: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      relayBaseUrl: "https://ws.chost.dev",
      fetchImpl: mockFetch,
      storage,
    });

    // Insecure HTTP and untrusted third-party HTTPS relay URLs must be rejected before fetching a token or hitting the network.
    assert.equal(
      await client._fetchRelayJson("http://relay.example.com", "/v2/account/hosts"),
      null,
    );
    assert.equal(
      await client._fetchRelayJson("http://192.168.1.10:3085", "/v2/account/hosts"),
      null,
    );
    assert.equal(await client._fetchRelayJson("https://evil.example", "/v2/account/hosts"), null);
    assert.equal(
      await client._fetchRelayJson("https://ws.chost.dev.evil.example", "/v2/account/hosts"),
      null,
    );
    assert.equal(calledUrls.length, 0);

    // Mismatched responder toDeviceId must throw DEVICE_ID_MISMATCH and MUST NOT fall back to Worker mailbox.
    const mismatchCalls = [];
    const mismatchClient = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      relayBaseUrl: "https://ws.chost.dev",
      storage: (() => {
        const s = createMemoryStorage();
        saveAccountSession(
          {
            accessToken: "acc_m",
            refreshToken: "ref_m",
            relayToken: "rel_m",
            user: { id: "usr_m", displayName: "M" },
          },
          s,
        );
        return s;
      })(),
      fetchImpl: async (url) => {
        mismatchCalls.push(String(url));
        return new Response(
          JSON.stringify({
            ok: true,
            toDeviceId: "spoofed_device_id",
            toPublicKey:
              "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            bToACiphertext: "AAAA",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await assert.rejects(
      () =>
        mismatchClient.pairAndGetRelayProfile({
          deviceId: "expected_device_id",
          relayHostId: "abcdefghijklmnopqrstuvwx23",
          relayUrl: "https://hk-1.n.chost.dev",
          supportsAccountPair: true,
        }),
      (err) => err?.code === "DEVICE_ID_MISMATCH",
    );
    assert.equal(mismatchCalls.filter((u) => u.includes("/v1/devices/pair-requests")).length, 0);

    // Multi-tab refresh adopts newer tokens from storage; logout during in-flight refresh does not resurrect session.
    const tabStorage = createMemoryStorage();
    saveAccountSession(
      {
        accessToken: "acc_tab_old",
        refreshToken: "ref_tab_old",
        user: { id: "usr_tab", displayName: "Tab" },
      },
      tabStorage,
    );
    const tabB = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      relayBaseUrl: "https://ws.chost.dev",
      storage: tabStorage,
      fetchImpl: async () => {
        throw new Error("tabB should adopt rotated token from storage without network refresh");
      },
    });
    // Simulate Tab A rotating tokens in shared localStorage before Tab B refreshes
    saveAccountSession(
      {
        accessToken: "acc_tab_new",
        refreshToken: "ref_tab_new",
        user: { id: "usr_tab", displayName: "Tab" },
      },
      tabStorage,
    );
    const adopted = await tabB.refreshSession();
    assert.equal(adopted.accessToken, "acc_tab_new");

    const logoutRaceStorage = createMemoryStorage();
    saveAccountSession(
      {
        accessToken: "acc_race",
        refreshToken: "ref_race",
        user: { id: "usr_race", displayName: "Race" },
      },
      logoutRaceStorage,
    );
    let releaseRaceRefresh;
    const revokedTokens = [];
    const raceClient = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      relayBaseUrl: "https://ws.chost.dev",
      storage: logoutRaceStorage,
      fetchImpl: async (url, init = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/v1/auth/refresh") {
          return await new Promise((resolve) => {
            releaseRaceRefresh = () =>
              resolve(
                new Response(
                  JSON.stringify({
                    accessToken: "acc_orphan",
                    refreshToken: "ref_orphan",
                    user: { id: "usr_race", displayName: "Race" },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
          });
        }
        if (parsed.pathname === "/v1/auth/logout") {
          revokedTokens.push(JSON.parse(String(init.body)).refreshToken);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`Unexpected ${url}`);
      },
    });
    const inflight = raceClient.refreshSession();
    await new Promise((r) => setTimeout(r, 5));
    await raceClient.logout();
    releaseRaceRefresh();
    await assert.rejects(
      () => inflight,
      (err) => err?.code === "SESSION_EXPIRED",
    );
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(raceClient.getSession(), null);
    assert.equal(loadAccountSession(logoutRaceStorage), null);
    assert.ok(revokedTokens.includes("ref_orphan"));

    // Missing relayToken on legacy session is auto-fetched once and used for HTTPS relay call.
    const hostsPromise = client._fetchRelayJson("https://ws.chost.dev", "/v2/account/hosts");
    await new Promise((r) => setTimeout(r, 10));
    releaseRelayToken("fetched_relay_jwt");
    const hostsRes = await hostsPromise;
    assert.equal(hostsRes.ok, true);
    assert.equal(client.getSession().relayToken, "fetched_relay_jwt");

    // External AbortError must propagate from ensureRelayToken instead of being swallowed.
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => client.ensureRelayToken({ forceRefresh: true, signal: ac.signal }),
      (err) => err?.name === "AbortError",
    );

    // Logout while ensureRelayToken is in flight must not write back stale token or share promise across epoch.
    const stalePromise = client.ensureRelayToken({ forceRefresh: true });
    await new Promise((r) => setTimeout(r, 10));
    const releaseStale = releaseRelayToken;
    await client.logout();
    saveAccountSession(
      {
        accessToken: "acc_new",
        refreshToken: "ref_new",
        user: { id: "usr_new", displayName: "New User" },
      },
      storage,
    );
    // Simulate new login bumping session epoch via internal load/save path by calling pollDeviceLoginOnce?
    // Even without a new login call, logout already bumped _sessionEpoch.
    releaseStale("stale_relay_jwt");
    assert.equal(await stalePromise, null);
    assert.equal(client.getSession().relayToken, undefined);
  });
});
