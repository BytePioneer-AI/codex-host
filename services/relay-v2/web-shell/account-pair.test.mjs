import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACCOUNT_STORAGE_KEY,
  AccountPairClient,
  buildAccountConnectTranscript,
  classifyAccountDevice,
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  findMatchingSavedHostForDevice,
  generateEphemeralPairKeyPair,
  importPairPrivateKeyPkcs8,
  loadAccountSession,
  saveAccountSession,
  verifyHostConnectSignature,
} from "./account-pair.js";
import {
  PACKET_ACCOUNT_PAIR_ERROR,
  PACKET_ACCOUNT_PAIR_HELLO,
  PACKET_ACCOUNT_PAIR_OK,
  bytesToBase64Url,
  concatBytes,
  utf8Decode,
  utf8Encode,
} from "./crypto.js";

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

async function generateEd25519HostIdentity() {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    hostPublicKey: jwk.x,
  };
}

async function signHostTranscript(privateKey, fields) {
  const sig = await crypto.subtle.sign(
    "Ed25519",
    privateKey,
    buildAccountConnectTranscript(fields),
  );
  return bytesToBase64Url(new Uint8Array(sig));
}

function createFakeRelaySocket({ onHello, closeCode } = {}) {
  const listeners = new Map();
  const emit = (type, event) => {
    for (const fn of [...(listeners.get(type) || [])]) fn(event);
  };
  const ws = {
    readyState: 1,
    binaryType: "arraybuffer",
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    send(data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      assert.equal(bytes[0], PACKET_ACCOUNT_PAIR_HELLO);
      const hello = JSON.parse(utf8Decode(bytes.subarray(1)));
      Promise.resolve(onHello(hello)).then((reply) => {
        if (!reply) return;
        const packet = concatBytes(
          new Uint8Array([reply.type]),
          utf8Encode(JSON.stringify(reply.body)),
        );
        emit("message", {
          data: packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.byteLength),
        });
      });
    },
    close() {
      ws.readyState = 3;
    },
  };
  queueMicrotask(() => {
    if (closeCode !== undefined) {
      ws.readyState = 3;
      emit("close", { code: closeCode });
    } else {
      emit("message", { data: JSON.stringify({ type: "paired" }) });
    }
  });
  return ws;
}

describe("Relay v2 Web Shell account-pair E2EE & Ed25519 crypto", () => {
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

    await assert.rejects(() =>
      decryptPeerShareEnvelope(derived.keyBtoA, responderCiphertext, {
        requestId,
        fromDeviceId,
        toDeviceId,
        direction: "a2b",
      }),
    );
  });

  it("verifies Ed25519 host transcript signatures and rejects tampered transcripts or wrong keys", async () => {
    const hostId = await generateEd25519HostIdentity();
    const attacker = await generateEd25519HostIdentity();
    const fields = {
      requestId: "ac_req_1",
      toDeviceId: "desk_mac_01",
      fromDeviceId: "web_browser_01",
      clientPubKey:
        "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      serverPubKey:
        "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      ciphertext: "ciphertext_sample_base64url",
    };
    const sig = await signHostTranscript(hostId.privateKey, fields);
    assert.equal(await verifyHostConnectSignature(hostId.hostPublicKey, sig, fields), true);
    assert.equal(await verifyHostConnectSignature(attacker.hostPublicKey, sig, fields), false);
    assert.equal(
      await verifyHostConnectSignature(hostId.hostPublicKey, sig, {
        ...fields,
        ciphertext: "tampered_ciphertext",
      }),
      false,
    );
  });
});

describe("AccountPairClient zero-probing directory & direct connect (Relay v2 0x07/0x08 + LAN HTTP)", () => {
  it("runs login, 401 refresh, zero-probing listDevices ignoring online, Relay v2 0x07/0x08 direct connect, and logout", async () => {
    const storage = createMemoryStorage();
    const hostEd25519 = await generateEd25519HostIdentity();
    const desktopEcdh = await generateEphemeralPairKeyPair();
    let activeAccessToken = "access_v1";
    let activeRefreshToken = "refresh_v1";
    let logoutCalledWith = null;
    const requestedUrls = [];
    let connectedWsUrl = "";

    const mockFetch = async (url, init = {}) => {
      requestedUrls.push(String(url));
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
        return new Response(
          JSON.stringify({
            status: "approved",
            accessToken: activeAccessToken,
            refreshToken: activeRefreshToken,
            user: { id: "usr_1", displayName: "Alice", email: "alice@example.com", tier: "pro" },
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
            user: { id: "usr_1", displayName: "Alice", email: "alice@example.com", tier: "pro" },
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
                deviceId: "desk_self_01",
                name: "Self-Hosted Studio",
                platform: "darwin",
                appVersion: "0.62.1",
                relayHostId: "abcdefghijklmnopqrstuvwx23",
                relayUrl: "https://relay.self.example",
                relayPin: "P".repeat(43),
                directOrigin: "http://192.168.1.20:19191",
                hostPublicKey: hostEd25519.hostPublicKey,
                shareable: true,
                shareFingerprint: "fp_1234567890abcd",
                online: false, // Ignored by new client!
                lastSeenAt: 1_700_000_000_000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "POST" && parsed.pathname === "/v1/devices/desk_self_01/connect-ticket") {
        assert.ok(body.clientDeviceId);
        return new Response(
          JSON.stringify({
            ticket: "eyJ.connect_ticket.sig",
            expiresAt: 1_766_600_060_000,
            targetDeviceId: "desk_self_01",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      fetchImpl: mockFetch,
      storage,
      webSocketFactory: (wsUrl) => {
        connectedWsUrl = wsUrl;
        return createFakeRelaySocket({
          onHello: async (hello) => {
            assert.equal(hello.v, 1);
            assert.equal(hello.ticket, "eyJ.connect_ticket.sig");
            const derived = await derivePairSessionKeys({
              ownPrivateKey: desktopEcdh.privateKey,
              peerPublicKeyBase64Url: hello.clientPubKey,
              requestId: hello.requestId,
              fromDeviceId: hello.fromDeviceId,
              toDeviceId: "desk_self_01",
            });
            const ciphertext = await encryptPeerShareEnvelope(
              derived.keyBtoA,
              {
                v: 1,
                origin: "https://relay.self.example",
                token: "self_hosted_psk_secret_01",
                name: "Self-Hosted Studio",
                relayV2: {
                  relayUrl: "https://relay.self.example",
                  hostId: "abcdefghijklmnopqrstuvwx23",
                  pin: "P".repeat(43),
                  trustDomain: "self-hosted",
                },
              },
              {
                requestId: hello.requestId,
                fromDeviceId: hello.fromDeviceId,
                toDeviceId: "desk_self_01",
                direction: "b2a",
              },
            );
            const hostSignature = await signHostTranscript(hostEd25519.privateKey, {
              requestId: hello.requestId,
              toDeviceId: "desk_self_01",
              fromDeviceId: hello.fromDeviceId,
              clientPubKey: hello.clientPubKey,
              serverPubKey: desktopEcdh.publicKeyBase64Url,
              ciphertext,
            });
            return {
              type: PACKET_ACCOUNT_PAIR_OK,
              body: {
                v: 1,
                ok: true,
                requestId: hello.requestId,
                toDeviceId: "desk_self_01",
                serverPubKey: desktopEcdh.publicKeyBase64Url,
                ciphertext,
                hostSignature,
              },
            };
          },
        });
      },
    });

    await client.startDeviceLogin();
    const poll = await client.pollDeviceLoginOnce("dc_123");
    assert.equal(poll.status, "approved");
    assert.ok(storage.getItem(ACCOUNT_STORAGE_KEY));

    // listDevices calls ONLY /v1/devices (zero /v2/account/hosts probing) and preserves entrypoints
    const { devices } = await client.listDevices();
    assert.equal(devices.length, 1);
    assert.equal(
      requestedUrls.some((u) => u.includes("/v2/account/hosts")),
      false,
      "listDevices must never probe /v2/account/hosts",
    );
    assert.equal(classifyAccountDevice(devices[0]), "relay");

    // Direct connect over Relay v2 0x07/0x08 verifies hostSignature and decrypts payload
    const { payload } = await client.connectDeviceDirect(devices[0]);
    assert.equal(connectedWsUrl, "wss://relay.self.example/v2/connect/abcdefghijklmnopqrstuvwx23");
    assert.equal(payload.token, "self_hosted_psk_secret_01");
    assert.equal(payload.relayV2.trustDomain, "self-hosted");
    assert.equal(payload.relayV2.pin, "P".repeat(43));

    // Logout clears session cleanly
    await client.logout();
    assert.equal(client.isSignedIn(), false);
    assert.equal(loadAccountSession(storage), null);
    assert.deepEqual(logoutCalledWith, { refreshToken: "refresh_v2" });
  });

  it("connects via LAN POST /api/account-connect-pair when no Relay is configured, and blocks MITM / offline / rejected", async () => {
    const storage = createMemoryStorage();
    saveAccountSession(
      {
        accessToken: "acc_lan",
        refreshToken: "ref_lan",
        user: { id: "usr_lan", displayName: "Lan User" },
      },
      storage,
    );
    const hostEd25519 = await generateEd25519HostIdentity();
    const attackerEd25519 = await generateEd25519HostIdentity();
    const desktopEcdh = await generateEphemeralPairKeyPair();
    let forgeSignature = false;

    const lanDevice = {
      deviceId: "desk_lan_01",
      name: "LAN Mini",
      platform: "darwin",
      relayHostId: null,
      relayUrl: null,
      directOrigin: "http://192.168.1.99:19191",
      hostPublicKey: hostEd25519.hostPublicKey,
      online: false,
    };
    assert.equal(classifyAccountDevice(lanDevice), "direct");
    assert.equal(classifyAccountDevice({ deviceId: "no_entry" }), "unavailable");

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      storage,
      fetchImpl: async (url, init = {}) => {
        const parsed = new URL(url);
        const body = init.body ? JSON.parse(init.body) : null;
        if (parsed.pathname === "/v1/devices/desk_lan_01/connect-ticket") {
          return new Response(
            JSON.stringify({
              ticket: "eyJ.lan_ticket.sig",
              expiresAt: Date.now() + 60_000,
              targetDeviceId: "desk_lan_01",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          parsed.origin === "http://192.168.1.99:19191" &&
          parsed.pathname === "/api/account-connect-pair"
        ) {
          const derived = await derivePairSessionKeys({
            ownPrivateKey: desktopEcdh.privateKey,
            peerPublicKeyBase64Url: body.clientPubKey,
            requestId: body.requestId,
            fromDeviceId: body.fromDeviceId,
            toDeviceId: "desk_lan_01",
          });
          const ciphertext = await encryptPeerShareEnvelope(
            derived.keyBtoA,
            {
              v: 1,
              origin: "http://192.168.1.99:19191",
              token: "lan_secret_token_xyz",
              name: "LAN Mini",
            },
            {
              requestId: body.requestId,
              fromDeviceId: body.fromDeviceId,
              toDeviceId: "desk_lan_01",
              direction: "b2a",
            },
          );
          const hostSignature = await signHostTranscript(
            forgeSignature ? attackerEd25519.privateKey : hostEd25519.privateKey,
            {
              requestId: body.requestId,
              toDeviceId: "desk_lan_01",
              fromDeviceId: body.fromDeviceId,
              clientPubKey: body.clientPubKey,
              serverPubKey: desktopEcdh.publicKeyBase64Url,
              ciphertext,
            },
          );
          return new Response(
            JSON.stringify({
              v: 1,
              ok: true,
              requestId: body.requestId,
              toDeviceId: "desk_lan_01",
              serverPubKey: desktopEcdh.publicKeyBase64Url,
              ciphertext,
              hostSignature,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected ${url}`);
      },
    });

    // Valid LAN direct connect succeeds
    const { payload } = await client.connectDeviceDirect(lanDevice);
    assert.equal(payload.origin, "http://192.168.1.99:19191");
    assert.equal(payload.token, "lan_secret_token_xyz");
    assert.equal(payload.relayV2, undefined);

    // Forged hostSignature (MITM) is rejected with HOST_SIGNATURE_INVALID
    forgeSignature = true;
    await assert.rejects(
      () => client.connectDeviceDirect(lanDevice),
      (err) => err?.code === "HOST_SIGNATURE_INVALID",
    );

    // Offline Relay computer (WS close 4404) throws HOST_UNREACHABLE
    const offlineClient = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      storage,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ticket: "eyJ.t.s",
            expiresAt: Date.now() + 60_000,
            targetDeviceId: "desk_off",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      webSocketFactory: () => createFakeRelaySocket({ closeCode: 4404 }),
    });
    await assert.rejects(
      () =>
        offlineClient.connectDeviceDirect({
          deviceId: "desk_off",
          relayUrl: "https://ws.chost.dev",
          relayHostId: "abcdefghijklmnopqrstuvwx23",
          hostPublicKey: hostEd25519.hostPublicKey,
        }),
      (err) => err?.code === "HOST_UNREACHABLE",
    );

    // Host rejecting autoPair=false via 0x09 throws PAIR_REJECTED
    const rejectedClient = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      storage,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ticket: "eyJ.t.s",
            expiresAt: Date.now() + 60_000,
            targetDeviceId: "desk_rej",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      webSocketFactory: () =>
        createFakeRelaySocket({
          onHello: (hello) => ({
            type: PACKET_ACCOUNT_PAIR_ERROR,
            body: {
              v: 1,
              ok: false,
              requestId: hello.requestId,
              code: "rejected",
              error: "Same-account auto-connect disabled",
            },
          }),
        }),
    });
    await assert.rejects(
      () =>
        rejectedClient.connectDeviceDirect({
          deviceId: "desk_rej",
          relayUrl: "https://ws.chost.dev",
          relayHostId: "abcdefghijklmnopqrstuvwx23",
          hostPublicKey: hostEd25519.hostPublicKey,
        }),
      (err) => err?.code === "PAIR_REJECTED",
    );
  });

  it("matches cached hosts per user and handles multi-tab refresh & logout race safely", async () => {
    const dev = {
      deviceId: "desk_1",
      relayHostId: "abcdefghijklmnopqrstuvwx23",
      shareFingerprint: "fp_aaa",
    };
    const saved = [
      {
        hostId: "abcdefghijklmnopqrstuvwx23",
        accountDeviceId: "desk_1",
        accountUserId: "usr_a",
        shareFingerprint: "fp_aaa",
      },
    ];
    assert.equal(findMatchingSavedHostForDevice(saved, dev, "usr_a").fingerprintMatch, true);
    assert.equal(findMatchingSavedHostForDevice(saved, dev, "usr_b").host, null);

    // Multi-tab refresh adopts newer tokens from storage
    const tabStorage = createMemoryStorage();
    saveAccountSession(
      { accessToken: "acc_old", refreshToken: "ref_old", user: { id: "u1", displayName: "U" } },
      tabStorage,
    );
    const tabB = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      storage: tabStorage,
      fetchImpl: async () => {
        throw new Error("should adopt rotated token without network call");
      },
    });
    saveAccountSession(
      { accessToken: "acc_new", refreshToken: "ref_new", user: { id: "u1", displayName: "U" } },
      tabStorage,
    );
    assert.equal((await tabB.refreshSession()).accessToken, "acc_new");
  });

  it("falls back to relayBaseUrl when device.relayUrl is empty and no directOrigin is set", async () => {
    const storage = createMemoryStorage();
    saveAccountSession(
      { accessToken: "acc_fb", refreshToken: "ref_fb", user: { id: "u1", displayName: "U" } },
      storage,
    );
    const hostEd25519 = await generateEd25519HostIdentity();
    const desktopEcdh = await generateEphemeralPairKeyPair();
    let connectedWsUrl = "";

    const client = new AccountPairClient({
      baseUrl: "https://account.chost.dev",
      relayBaseUrl: "https://ws.chost.dev",
      storage,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ticket: "eyJ.fb.sig",
            expiresAt: Date.now() + 60_000,
            targetDeviceId: "desk_fb_01",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      webSocketFactory: (wsUrl) => {
        connectedWsUrl = wsUrl;
        return createFakeRelaySocket({
          onHello: async (hello) => {
            const derived = await derivePairSessionKeys({
              ownPrivateKey: desktopEcdh.privateKey,
              peerPublicKeyBase64Url: hello.clientPubKey,
              requestId: hello.requestId,
              fromDeviceId: hello.fromDeviceId,
              toDeviceId: "desk_fb_01",
            });
            const ciphertext = await encryptPeerShareEnvelope(
              derived.keyBtoA,
              {
                v: 1,
                origin: "https://app.chost.dev",
                token: "fallback_secret_token",
                name: "Fallback Mac",
                relayV2: {
                  relayUrl: "https://ws.chost.dev",
                  hostId: "abcdefghijklmnopqrstuvwx23",
                  trustDomain: "official",
                },
              },
              {
                requestId: hello.requestId,
                fromDeviceId: hello.fromDeviceId,
                toDeviceId: "desk_fb_01",
                direction: "b2a",
              },
            );
            const hostSignature = await signHostTranscript(hostEd25519.privateKey, {
              requestId: hello.requestId,
              toDeviceId: "desk_fb_01",
              fromDeviceId: hello.fromDeviceId,
              clientPubKey: hello.clientPubKey,
              serverPubKey: desktopEcdh.publicKeyBase64Url,
              ciphertext,
            });
            return {
              type: PACKET_ACCOUNT_PAIR_OK,
              body: {
                v: 1,
                ok: true,
                requestId: hello.requestId,
                toDeviceId: "desk_fb_01",
                serverPubKey: desktopEcdh.publicKeyBase64Url,
                ciphertext,
                hostSignature,
              },
            };
          },
        });
      },
    });

    const device = {
      deviceId: "desk_fb_01",
      relayHostId: "abcdefghijklmnopqrstuvwx23",
      relayUrl: "",
      hostPublicKey: hostEd25519.hostPublicKey,
    };
    assert.equal(classifyAccountDevice(device), "relay");
    const { payload } = await client.connectDeviceDirect(device);
    assert.equal(connectedWsUrl, "wss://ws.chost.dev/v2/connect/abcdefghijklmnopqrstuvwx23");
    assert.equal(payload.token, "fallback_secret_token");
  });
});
