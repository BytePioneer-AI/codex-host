import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { verifyEd25519Jwt } from "../crypto.mjs";
import { createAccountWorkerHandler } from "../index.mjs";
import { createLocalEnvironment } from "../local-dev-server.mjs";
import {
  SIGNAL_DIRECTORY_RENEW_INTERVAL_MS,
  SIGNAL_KEEPALIVE_INTERVAL_MS,
  SIGNAL_ONLINE_TIMEOUT_MS,
  SIGNAL_WS_SUBPROTOCOL,
  WS_CLOSE_KEEPALIVE_TIMEOUT,
  WS_CLOSE_REPLACED_BY_NEWER,
  WS_CLOSE_SESSION_REVOKED,
} from "./constants.mjs";
import { createLocalSignalTestHarness } from "./local-signal-runtime.mjs";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  generateEphemeralPairKeyPair,
} from "./pair-crypto.mjs";

function extractCookieValue(setCookieHeader, cookieName) {
  for (const part of String(setCookieHeader || "").split(",")) {
    const match = new RegExp(`(?:^|\\s)${cookieName}=([^;]+)`).exec(part);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

async function loginAndCreateSession(
  harness,
  {
    email = "alice@codexhost.local",
    displayName = "Alice",
    sub = "alice-dev",
    clientName = "Mac",
  } = {},
) {
  const devRes = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email, displayName, sub },
  });
  assert.equal(devRes.status, 200);
  const cookieVal = extractCookieValue(devRes.headers.get("set-cookie"), "chost_session");
  assert.ok(cookieVal);
  const cookieHeader = `chost_session=${encodeURIComponent(cookieVal)}`;

  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind: "desktop", clientName },
  });
  assert.equal(startRes.status, 200);
  const { deviceCode, userCode } = await startRes.json();

  const pageRes = await harness.req(`/device?user_code=${encodeURIComponent(userCode)}`, {
    headers: { cookie: cookieHeader },
  });
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  const csrfMatch = /name="csrf"\s+value="([^"]+)"/.exec(pageHtml);
  assert.ok(csrfMatch, "expected csrf hidden input on /device");

  const approveRes = await harness.req("/device/approve", {
    method: "POST",
    headers: {
      cookie: cookieHeader,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      user_code: userCode,
      csrf: csrfMatch[1],
      action: "approve",
      lang: "en",
    }).toString(),
  });
  assert.equal(approveRes.status, 200);

  const pollRes = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode },
  });
  assert.equal(pollRes.status, 200);
  const tokens = await pollRes.json();
  assert.equal(tokens.status, "approved");
  return { ...tokens, cookieHeader };
}

async function mintSignalToken(harness, accessToken, deviceId) {
  const res = await harness.req("/v1/signal/token", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
    body: { deviceId },
  });
  return { status: res.status, data: await res.json() };
}

async function openAndRegisterDevice(
  harness,
  { accessToken, deviceId, profile, useSubprotocol = false },
) {
  const minted = await mintSignalToken(harness, accessToken, deviceId);
  assert.equal(minted.status, 200);
  const wsRes = await harness.connectSignalWs({
    signalToken: minted.data.signalToken,
    useSubprotocol,
  });
  assert.equal(wsRes.status, 101);
  const ws = wsRes.webSocket;
  const welcomeMsgs = ws.drainJsonMessages();
  assert.equal(welcomeMsgs.length, 1);
  assert.equal(welcomeMsgs[0].type, "welcome");

  await ws.sendJson({ type: "register", profile });
  const regMsgs = ws.drainJsonMessages();
  assert.equal(regMsgs.length, 1);
  assert.equal(regMsgs[0].type, "registered");
  return {
    ws,
    wsRes,
    signalToken: minted.data.signalToken,
    welcome: welcomeMsgs[0],
    registered: regMsgs[0],
  };
}

function stripJsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

test("Hibernation red lines: UserSignalDO forbids ws.accept(), timers, and addEventListener()", async () => {
  const doSource = stripJsComments(
    readFileSync(resolve(import.meta.dirname, "user-signal-do.mjs"), "utf8"),
  );
  const storeSource = stripJsComments(
    readFileSync(resolve(import.meta.dirname, "signal-do-store.mjs"), "utf8"),
  );
  const pairingSource = stripJsComments(
    readFileSync(resolve(import.meta.dirname, "signal-do-pairing.mjs"), "utf8"),
  );
  const combined = `${doSource}\n${storeSource}\n${pairingSource}`;

  assert.equal(/\bsetInterval\s*\(/.test(combined), false, "setInterval is forbidden in DO");
  assert.equal(/\bsetTimeout\s*\(/.test(combined), false, "setTimeout is forbidden in DO");
  assert.equal(/\.accept\s*\(\s*\)/.test(combined), false, "ws.accept() is forbidden in DO");
  assert.equal(
    /\.addEventListener\s*\(/.test(combined),
    false,
    "ws.addEventListener() is forbidden in DO",
  );
  assert.ok(doSource.includes("this.ctx.acceptWebSocket("), "must use ctx.acceptWebSocket");
  assert.ok(doSource.includes("ws.serializeAttachment("), "must use ws.serializeAttachment");
  assert.ok(doSource.includes("ws.deserializeAttachment("), "must use ws.deserializeAttachment");
  assert.ok(
    doSource.includes("this.ctx.setWebSocketAutoResponse("),
    "must configure WebSocket auto-response",
  );

  // Runtime verification: auto-responded ping causes 0 DO wakeups.
  const harness = await createLocalSignalTestHarness();
  try {
    const auth = await loginAndCreateSession(harness, { clientName: "Office Mac" });
    const conn = await openAndRegisterDevice(harness, {
      accessToken: auth.accessToken,
      deviceId: "dev-office",
      profile: {
        name: "Office Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    harness.resetMetrics();
    harness.evictAllDoInstances();
    harness.advanceTime(SIGNAL_KEEPALIVE_INTERVAL_MS);
    await conn.ws.send("ping");
    assert.deepEqual(conn.ws.drainMessages(), ["pong"]);
    assert.equal(harness.metrics.doWakeups, 0, "auto-responded ping must wake DO 0 times");
    assert.equal(harness.metrics.autoRespondedPings, 1);
    assert.equal(harness.metrics.d1Reads, 0);
    assert.equal(harness.metrics.d1Writes, 0);
  } finally {
    harness.close();
  }
});

test("Token isolation: accessToken, relayToken, and signalToken cannot cross boundaries", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const auth = await loginAndCreateSession(harness);
    const minted = await mintSignalToken(harness, auth.accessToken, "dev-mac-1");
    assert.equal(minted.status, 200);
    const {
      signalToken,
      signalUrl,
      keepaliveIntervalMs,
      onlineTimeoutMs,
      directoryRenewIntervalMs,
    } = minted.data;
    assert.equal(signalUrl, "wss://signal.chost.dev/v1/signal/ws");
    assert.equal(keepaliveIntervalMs, SIGNAL_KEEPALIVE_INTERVAL_MS);
    assert.equal(onlineTimeoutMs, SIGNAL_ONLINE_TIMEOUT_MS);
    assert.equal(directoryRenewIntervalMs, SIGNAL_DIRECTORY_RENEW_INTERVAL_MS);

    // Verify exact signalToken claims.
    const claims = await verifyEd25519Jwt(signalToken, harness.signingKeyPair.publicKey, {
      issuer: "https://account.chost.dev",
      audience: "codexhost-signal",
      nowMs: harness.getNow(),
    });
    assert.ok(claims);
    assert.equal(claims.sub, auth.user.id);
    assert.equal(claims.did, "dev-mac-1");
    assert.equal(claims.scope, "signal");
    assert.ok(typeof claims.sid === "string" && claims.sid.startsWith("rs_"));
    assert.equal(claims.exp - claims.iat, 3600);

    // signalToken MUST NOT access account, sync, devices, or relay-token endpoints.
    for (const [method, path] of [
      ["GET", "/v1/me"],
      ["GET", "/v1/sync/list"],
      ["GET", "/v1/devices"],
      ["POST", "/v1/relay-token"],
      ["POST", "/v1/signal/token"],
    ]) {
      const res = await harness.req(path, {
        method,
        headers: { authorization: `Bearer ${signalToken}` },
        body: method === "POST" ? { deviceId: "dev-mac-1" } : undefined,
      });
      assert.equal(res.status, 401, `signalToken must be rejected on ${method} ${path}`);
    }

    // relayToken MUST NOT mint signalToken or access /v1/signal/*.
    const mintWithRelay = await mintSignalToken(harness, auth.relayToken, "dev-mac-1");
    assert.equal(mintWithRelay.status, 401);

    for (const badToken of [auth.accessToken, auth.relayToken]) {
      const wsRes = await harness.connectSignalWs({ signalToken: badToken });
      assert.equal(wsRes.status, 401);
      const devRes = await harness.req("/v1/signal/devices", {
        headers: { authorization: `Bearer ${badToken}` },
      });
      assert.equal(devRes.status, 401);
    }

    // Query-string token MUST be rejected.
    const queryRes = await harness.connectSignalWs({
      query: `?token=${encodeURIComponent(signalToken)}`,
    });
    assert.equal(queryRes.status, 400);
    assert.equal((await queryRes.json()).error, "token_in_query_forbidden");

    // Browser Sec-WebSocket-Protocol upgrades cleanly and echoes ONLY non-secret subprotocol.
    const subRes = await harness.connectSignalWs({
      signalToken,
      useSubprotocol: true,
    });
    assert.equal(subRes.status, 101);
    assert.equal(subRes.headers.get("sec-websocket-protocol"), SIGNAL_WS_SUBPROTOCOL);

    // Offering ONLY the token-bearing subprotocol without codexhost-signal-v1 MUST be rejected
    // and must NEVER echo the JWT in Sec-WebSocket-Protocol.
    const rawSubRes = await harness.req("/v1/signal/ws", {
      method: "GET",
      headers: {
        upgrade: "websocket",
        "sec-websocket-protocol": `codexhost-sig.${signalToken}`,
      },
    });
    assert.equal(rawSubRes.status, 400);
    assert.equal((await rawSubRes.json()).error, "missing_signal_subprotocol");
    assert.equal(rawSubRes.headers.get("sec-websocket-protocol"), null);
  } finally {
    harness.close();
  }
});

test("Cross-account isolation across DO instances, presence, pairing, and revocation", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const alice = await loginAndCreateSession(harness, {
      email: "alice@codexhost.local",
      displayName: "Alice",
      sub: "alice-sub",
    });
    const bob = await loginAndCreateSession(harness, {
      email: "bob@codexhost.local",
      displayName: "Bob",
      sub: "bob-sub",
    });

    const aliceConn = await openAndRegisterDevice(harness, {
      accessToken: alice.accessToken,
      deviceId: "dev-alice-1",
      profile: {
        name: "Alice Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    const bobConn = await openAndRegisterDevice(harness, {
      accessToken: bob.accessToken,
      deviceId: "dev-bob-1",
      profile: {
        name: "Bob PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });

    // Alice only sees Alice's device.
    const aliceList = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${aliceConn.signalToken}` },
    });
    assert.equal(aliceList.status, 200);
    const aliceDevices = (await aliceList.json()).devices;
    assert.deepEqual(
      aliceDevices.map((d) => d.deviceId),
      ["dev-alice-1"],
    );

    // Alice cannot pair with Bob's deviceId.
    const kp = await generateEphemeralPairKeyPair();
    await aliceConn.ws.sendJson({
      type: "pair_request",
      requestId: "req_cross_account_1",
      toDeviceId: "dev-bob-1",
      fromPublicKey: kp.publicKeyBase64Url,
    });
    const msgs = aliceConn.ws.drainJsonMessages();
    assert.equal(msgs[0].type, "pair_error");
    assert.equal(msgs[0].code, "target_offline");
    assert.equal(bobConn.ws.drainJsonMessages().length, 0);

    // Direct misrouted DO call with wrong user header is blocked inside UserSignalDO.
    const aliceStub = harness.env.SIGNAL_HUB.get(
      harness.env.SIGNAL_HUB.idFromName(`user:${alice.user.id}`),
    );
    const crossDoRes = await aliceStub.fetch(
      new Request("https://signal.internal/internal/devices", {
        method: "GET",
        headers: { "x-signal-user-id": bob.user.id },
      }),
    );
    assert.equal(crossDoRes.status, 403);
    assert.equal((await crossDoRes.json()).error, "cross_account_do_mismatch");
  } finally {
    harness.close();
  }
});

test("Same-device reconnect increments connEpoch and ignores out-of-order stale close", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const sessA = await loginAndCreateSession(harness, { clientName: "MacBook" });
    const sessB = await loginAndCreateSession(harness, { clientName: "iPhone" });

    const observer = await openAndRegisterDevice(harness, {
      accessToken: sessB.accessToken,
      deviceId: "dev-phone",
      profile: {
        name: "iPhone",
        platform: "ios",
        clientRole: "client",
        remoteAccessEnabled: false,
        reachability: "none",
        transportKinds: [],
      },
    });
    observer.ws.drainJsonMessages();

    // First connection (epoch 1).
    const conn1 = await openAndRegisterDevice(harness, {
      accessToken: sessA.accessToken,
      deviceId: "dev-mac",
      profile: {
        name: "MacBook Pro",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    assert.equal(conn1.welcome.connEpoch, 1);
    observer.ws.drainJsonMessages();

    // Simulate abrupt network drop where ws1's close event is delayed until AFTER ws2 connects.
    const deliverStaleClose = conn1.ws.closeWithoutDelivering(1006, "network_switch");

    // Device reconnects on new network -> epoch 2.
    const conn2 = await openAndRegisterDevice(harness, {
      accessToken: sessA.accessToken,
      deviceId: "dev-mac",
      profile: {
        name: "MacBook Pro",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "tailscale",
        transportKinds: ["tailscale", "lan"],
      },
    });
    assert.equal(conn2.welcome.connEpoch, 2);
    observer.ws.drainJsonMessages();

    // Now deliver the delayed close from epoch 1 (out-of-order).
    await deliverStaleClose();

    // Observer MUST NOT receive device_offline!
    const observerAfter = observer.ws.drainJsonMessages();
    assert.equal(
      observerAfter.some((m) => m.type === "device_offline"),
      false,
      "stale epoch-1 close must not emit device_offline",
    );

    // Device stays online at epoch 2 with deduplicated count = 2 total devices (mac + phone).
    const listRes = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${observer.signalToken}` },
    });
    const devices = (await listRes.json()).devices;
    const mac = devices.find((d) => d.deviceId === "dev-mac");
    assert.ok(mac);
    assert.equal(mac.signalOnline, true);
    assert.equal(mac.connEpoch, 2);
    assert.equal(mac.reachability, "tailscale");
    assert.equal(devices.filter((d) => d.deviceId === "dev-mac").length, 1);

    // Duplicate connection while epoch 2 is live -> epoch 2 immediately kicked with 4409.
    const conn3 = await openAndRegisterDevice(harness, {
      accessToken: sessA.accessToken,
      deviceId: "dev-mac",
      profile: {
        name: "MacBook Pro",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "lan",
        transportKinds: ["lan"],
      },
    });
    assert.equal(conn3.welcome.connEpoch, 3);
    assert.equal(conn2.ws.readyState, 3);
    assert.equal(conn2.ws.closeInfo.code, WS_CLOSE_REPLACED_BY_NEWER);
  } finally {
    harness.close();
  }
});

test("Hibernation cold eviction preserves state, auto-ping keeps alive past 150s, and silent socket lazily times out", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const sess1 = await loginAndCreateSession(harness, { clientName: "Active PC" });
    const sess2 = await loginAndCreateSession(harness, { clientName: "Silent PC" });

    const activePc = await openAndRegisterDevice(harness, {
      accessToken: sess1.accessToken,
      deviceId: "dev-active",
      profile: {
        name: "Active PC",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    const silentPc = await openAndRegisterDevice(harness, {
      accessToken: sess2.accessToken,
      deviceId: "dev-silent",
      profile: {
        name: "Silent PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });

    // Save low-frequency D1 directory entry for Silent PC so we verify it falls back to offline cache.
    const dirRes = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${silentPc.signalToken}` },
      body: {
        deviceId: "dev-silent",
        name: "Silent PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });
    assert.equal(dirRes.status, 200);
    assert.equal((await dirRes.json()).nextRenewAfterMs, SIGNAL_DIRECTORY_RENEW_INTERVAL_MS);

    // Drain initial device_online broadcast before measuring hibernation keepalive.
    activePc.ws.drainMessages();
    silentPc.ws.drainMessages();

    // Evict DO completely to simulate Cloudflare Hibernation.
    harness.resetMetrics();
    harness.evictAllDoInstances();
    assert.equal(harness.metrics.hibernationEvictions, 1);

    // 60s -> Active PC pings (auto-responded, 0 DO wakeups).
    harness.advanceTime(60_000);
    await activePc.ws.send("ping");
    assert.deepEqual(activePc.ws.drainMessages(), ["pong"]);

    // 120s -> Active PC pings again (auto-responded, 0 DO wakeups).
    harness.advanceTime(60_000);
    await activePc.ws.send("ping");
    assert.deepEqual(activePc.ws.drainMessages(), ["pong"]);
    assert.equal(harness.metrics.doWakeups, 0);
    assert.equal(harness.metrics.autoRespondedPings, 2);

    // 180s -> > 150s since Silent PC was last heard; Active PC last pinged 60s ago.
    harness.advanceTime(60_000);
    assert.ok(180_000 > SIGNAL_ONLINE_TIMEOUT_MS);

    const listRes = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${activePc.signalToken}` },
    });
    assert.equal(listRes.status, 200);
    const devices = (await listRes.json()).devices;
    const activeView = devices.find((d) => d.deviceId === "dev-active");
    const silentView = devices.find((d) => d.deviceId === "dev-silent");

    assert.equal(activeView.signalOnline, true);
    assert.equal(activeView.source, "signal_live");
    assert.equal(
      silentView.signalOnline,
      false,
      "D1 directory must NOT overwrite real-time offline",
    );
    assert.equal(silentView.source, "directory_cache");
    assert.equal(silentPc.ws.readyState, 3);
    assert.equal(silentPc.ws.closeInfo.code, WS_CLOSE_KEEPALIVE_TIMEOUT);
  } finally {
    harness.close();
  }
});

test("3-axis status separation and D1 directory deviceId ownership guard", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const sess1 = await loginAndCreateSession(harness, { clientName: "Local Only Mac" });
    const sess2 = await loginAndCreateSession(harness, { clientName: "Offline Dir PC" });

    const localMac = await openAndRegisterDevice(harness, {
      accessToken: sess1.accessToken,
      deviceId: "dev-local-only",
      profile: {
        name: "Local Only Mac",
        platform: "darwin",
        remoteAccessEnabled: false,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    // remoteAccessEnabled=false forces reachability="none" and transportKinds=[] while signalOnline=true.
    assert.equal(localMac.registered.device.signalOnline, true);
    assert.equal(localMac.registered.device.remoteAccessEnabled, false);
    assert.equal(localMac.registered.device.reachability, "none");
    assert.deepEqual(localMac.registered.device.transportKinds, []);

    // Mint token for Offline Dir PC, write D1 directory ONLY (never connect WS).
    const minted2 = await mintSignalToken(harness, sess2.accessToken, "dev-dir-only");
    assert.equal(minted2.status, 200);

    // Cross-deviceId directory write is rejected with 403.
    const badDir = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${minted2.data.signalToken}` },
      body: {
        deviceId: "dev-local-only",
        name: "Spoofed",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(badDir.status, 403);

    const goodDir = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${minted2.data.signalToken}` },
      body: {
        deviceId: "dev-dir-only",
        name: "Offline Dir PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "lan",
      },
    });
    assert.equal(goodDir.status, 200);

    const listRes = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${localMac.signalToken}` },
    });
    const devices = (await listRes.json()).devices;
    const dirOnly = devices.find((d) => d.deviceId === "dev-dir-only");
    assert.equal(dirOnly.signalOnline, false);
    assert.equal(dirOnly.remoteAccessEnabled, true);
    assert.equal(dirOnly.reachability, "lan");
    assert.equal(dirOnly.source, "directory_cache");

    // Trying to pair with remoteAccessEnabled=false host returns target_remote_access_disabled.
    const phone = await openAndRegisterDevice(harness, {
      accessToken: sess2.accessToken,
      deviceId: "dev-dir-only",
      profile: {
        name: "Phone",
        platform: "ios",
        clientRole: "client",
        remoteAccessEnabled: false,
        reachability: "none",
      },
    });
    const kp = await generateEphemeralPairKeyPair();
    await phone.ws.sendJson({
      type: "pair_request",
      requestId: "req_disabled_remote",
      toDeviceId: "dev-local-only",
      fromPublicKey: kp.publicKeyBase64Url,
    });
    const errMsg = phone.ws.drainJsonMessages().find((m) => m.type === "pair_error");
    assert.equal(errMsg.code, "target_remote_access_disabled");
  } finally {
    harness.close();
  }
});

test("Mixed official + self-hosted E2EE pairing across hibernation stores zero credentials in DO SQLite", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const officialSess = await loginAndCreateSession(harness, { clientName: "Official PC" });
    const selfHostSess = await loginAndCreateSession(harness, { clientName: "Self-Hosted PC" });
    const mobileSess = await loginAndCreateSession(harness, { clientName: "Mobile" });

    const officialPc = await openAndRegisterDevice(harness, {
      accessToken: officialSess.accessToken,
      deviceId: "dev-official-pc",
      profile: {
        name: "Official PC",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay", "lan"],
        relayHostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        shareFingerprint: "fp_official_0001",
      },
    });
    const selfHostPc = await openAndRegisterDevice(harness, {
      accessToken: selfHostSess.accessToken,
      deviceId: "dev-selfhost-pc",
      profile: {
        name: "Self-Hosted PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "tailscale",
        transportKinds: ["self_hosted_relay", "tailscale"],
        relayHostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
        shareFingerprint: "fp_selfhost_0002",
      },
    });
    const mobile = await openAndRegisterDevice(harness, {
      accessToken: mobileSess.accessToken,
      deviceId: "dev-mobile-1",
      profile: {
        name: "iPhone 16",
        platform: "ios",
        clientRole: "client",
        remoteAccessEnabled: false,
        reachability: "none",
        transportKinds: [],
      },
    });
    officialPc.ws.drainJsonMessages();
    selfHostPc.ws.drainJsonMessages();
    mobile.ws.drainJsonMessages();

    async function runE2eePair(targetConn, targetDeviceId, secretSharePayload) {
      const requestId = `pair_${targetDeviceId}_1`;
      const initKp = await generateEphemeralPairKeyPair();
      await mobile.ws.sendJson({
        type: "pair_request",
        requestId,
        toDeviceId: targetDeviceId,
        fromPublicKey: initKp.publicKeyBase64Url,
        fromName: "iPhone 16",
        fromPlatform: "ios",
      });

      const ack = mobile.ws.drainJsonMessages().find((m) => m.type === "pair_request_ack");
      assert.ok(ack && ack.requestId === requestId);

      const incoming = targetConn.ws.drainJsonMessages().find((m) => m.type === "pair_request");
      assert.ok(incoming && incoming.fromDeviceId === "dev-mobile-1");

      // Evict DO mid-pairing to verify Hibernation recovery of pair_sessions metadata.
      harness.evictAllDoInstances();

      const respKp = await generateEphemeralPairKeyPair();
      const respKeys = await derivePairSessionKeys({
        ownPrivateKey: respKp.privateKey,
        peerPublicKeyBase64Url: incoming.fromPublicKey,
        requestId,
        fromDeviceId: "dev-mobile-1",
        toDeviceId: targetDeviceId,
      });
      const bToACiphertext = await encryptPeerShareEnvelope(respKeys.keyBtoA, secretSharePayload, {
        requestId,
        fromDeviceId: "dev-mobile-1",
        toDeviceId: targetDeviceId,
        direction: "b2a",
      });

      await targetConn.ws.sendJson({
        type: "pair_response",
        requestId,
        ok: true,
        toPublicKey: respKp.publicKeyBase64Url,
        bToACiphertext,
      });

      const pairResp = mobile.ws.drainJsonMessages().find((m) => m.type === "pair_response");
      assert.equal(pairResp.ok, true);

      const initKeys = await derivePairSessionKeys({
        ownPrivateKey: initKp.privateKey,
        peerPublicKeyBase64Url: pairResp.toPublicKey,
        requestId,
        fromDeviceId: "dev-mobile-1",
        toDeviceId: targetDeviceId,
      });
      assert.equal(initKeys.sasCode, respKeys.sasCode);

      const decrypted = await decryptPeerShareEnvelope(initKeys.keyBtoA, pairResp.bToACiphertext, {
        requestId,
        fromDeviceId: "dev-mobile-1",
        toDeviceId: targetDeviceId,
        direction: "b2a",
      });
      assert.deepEqual(decrypted, secretSharePayload);

      // Finalize one-way (mobile has no shareable host endpoint).
      await mobile.ws.sendJson({
        type: "pair_finalize",
        requestId,
        initiatorShareUnavailable: true,
      });
      const finAck = mobile.ws.drainJsonMessages().find((m) => m.type === "pair_finalized");
      assert.ok(finAck);
      const targetFin = targetConn.ws.drainJsonMessages().find((m) => m.type === "pair_finalize");
      assert.equal(targetFin.initiatorShareUnavailable, true);

      // Verify DO SQLite cleaned up pair_sessions and never persisted any credentials.
      const remaining = harness.inspectDoSql(mobileSess.user.id, "SELECT * FROM pair_sessions");
      assert.equal(remaining.length, 0);
      const tableCols = harness.inspectDoSql(
        mobileSess.user.id,
        "PRAGMA table_info(pair_sessions)",
      );
      const colNames = tableCols.map((c) => c.name);
      assert.equal(
        colNames.some((n) => /cipher|token|secret|origin/i.test(n)),
        false,
      );
      return decrypted;
    }

    const officialDecrypted = await runE2eePair(officialPc, "dev-official-pc", {
      v: 1,
      origin: "https://app.chost.dev",
      token: "secret-official-psk-token",
      name: "Official PC",
      relayV2: {
        relayUrl: "https://ws.chost.dev",
        hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        trustDomain: "official",
      },
    });
    assert.equal(officialDecrypted.relayV2.trustDomain, "official");

    const selfHostDecrypted = await runE2eePair(selfHostPc, "dev-selfhost-pc", {
      v: 1,
      origin: "https://relay.my-corp.internal",
      token: "secret-selfhost-psk-token",
      name: "Self-Hosted PC",
      relayV2: {
        relayUrl: "https://relay.my-corp.internal",
        hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
        trustDomain: "self-hosted",
      },
    });
    assert.equal(selfHostDecrypted.relayV2.trustDomain, "self-hosted");
    assert.equal(selfHostDecrypted.relayV2.relayUrl, "https://relay.my-corp.internal");
  } finally {
    harness.close();
  }
});

test("Active revocation closed loop, in-flight pair abort, RPC failure compensation, and post-revoke fresh login", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const sessA = await loginAndCreateSession(harness, { clientName: "Controller Mac" });
    const sessB = await loginAndCreateSession(harness, { clientName: "Target PC" });

    const devA = await openAndRegisterDevice(harness, {
      accessToken: sessA.accessToken,
      deviceId: "dev-a",
      profile: {
        name: "Controller Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    const devB = await openAndRegisterDevice(harness, {
      accessToken: sessB.accessToken,
      deviceId: "dev-b",
      profile: {
        name: "Target PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });

    // Register dev-b in D1 directory so POST /v1/devices/dev-b/revoke finds its session_id.
    const dirRes = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${devB.signalToken}` },
      body: {
        deviceId: "dev-b",
        name: "Target PC",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(dirRes.status, 200);
    devA.ws.drainJsonMessages();
    devB.ws.drainJsonMessages();

    // Start an in-flight pair_request from A -> B before revoking B.
    const kp = await generateEphemeralPairKeyPair();
    await devA.ws.sendJson({
      type: "pair_request",
      requestId: "req_inflight_revoke",
      toDeviceId: "dev-b",
      fromPublicKey: kp.publicKeyBase64Url,
    });
    devA.ws.drainJsonMessages();
    devB.ws.drainJsonMessages();

    // 1. Normal active revocation via existing POST /v1/devices/dev-b/revoke.
    const revokeRes = await harness.req("/v1/devices/dev-b/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${sessA.accessToken}` },
    });
    assert.equal(revokeRes.status, 200);
    assert.deepEqual(await revokeRes.json(), { ok: true, revokedSession: true });

    // Target socket kicked immediately with 4401.
    assert.equal(devB.ws.readyState, 3);
    assert.equal(devB.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    // Surviving peer receives both pair_aborted and device_offline.
    const aMsgs = devA.ws.drainJsonMessages();
    assert.ok(
      aMsgs.some((m) => m.type === "pair_aborted" && m.requestId === "req_inflight_revoke"),
    );
    assert.ok(aMsgs.some((m) => m.type === "device_offline" && m.deviceId === "dev-b"));

    // Old signalToken reconnect is blocked at Worker Gate by D1 authoritative check.
    const reconnectOld = await harness.connectSignalWs({ signalToken: devB.signalToken });
    assert.equal(reconnectOld.status, 401);
    assert.equal((await reconnectOld.json()).error, "session_revoked");

    // 2. Post-revoke fresh login on SAME deviceId ("dev-b") with brand-new sessionId succeeds!
    harness.advanceTime(1000);
    const sessBFresh = await loginAndCreateSession(harness, { clientName: "Target PC Re-authed" });
    const devBFresh = await openAndRegisterDevice(harness, {
      accessToken: sessBFresh.accessToken,
      deviceId: "dev-b",
      profile: {
        name: "Target PC Re-authed",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });
    assert.equal(devBFresh.welcome.connEpoch, 2);

    // Put fresh dev-b in D1 directory.
    await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${devBFresh.signalToken}` },
      body: {
        deviceId: "dev-b",
        name: "Target PC Re-authed",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });

    // 3. RPC FAILURE COMPENSATION: fail ALL 2 retry attempts of DO /internal/revoke!
    harness.setNextRevokeRpcFailures(2);
    const revokeWithRpcFault = await harness.req("/v1/devices/dev-b/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${sessA.accessToken}` },
    });
    assert.equal(revokeWithRpcFault.status, 200, "D1 authoritative revoke must still succeed");
    assert.equal(harness.metrics.injectedRevokeFailures, 2);
    // Socket is transiently still open because DO revoke RPC failed.
    assert.equal(devBFresh.ws.readyState, 1);

    // Compensation layer A: old token reconnect is blocked by D1 AND triggers compensating kick!
    // First verify Compensation layer B (live socket attempting pair_request is caught by DO D1 check!).
    const kp2 = await generateEphemeralPairKeyPair();
    await devBFresh.ws.sendJson({
      type: "pair_request",
      requestId: "req_revoked_live_attempt",
      toDeviceId: "dev-a",
      fromPublicKey: kp2.publicKeyBase64Url,
    });
    assert.equal(
      devBFresh.ws.readyState,
      3,
      "DO D1 check on pairing must immediately evict revoked live socket",
    );
    assert.equal(devBFresh.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);
    assert.equal(
      devA.ws.drainJsonMessages().some((m) => m.type === "pair_request"),
      false,
      "revoked socket must not deliver pair_request to peer",
    );

    // 4. Token expiry and in-place auth_refresh (refresh accessToken via /v1/auth/refresh first).
    harness.advanceTime(3000 * 1000); // 50 min elapsed (accessToken 15m expired, signalToken 60m still valid)
    const refreshResA = await harness.req("/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: sessA.refreshToken },
    });
    assert.equal(refreshResA.status, 200);
    const refreshedSessA = await refreshResA.json();
    const freshTokenA = await mintSignalToken(harness, refreshedSessA.accessToken, "dev-a");
    assert.equal(freshTokenA.status, 200);
    await devA.ws.sendJson({
      type: "auth_refresh",
      signalToken: freshTokenA.data.signalToken,
    });
    const refreshedMsg = devA.ws.drainJsonMessages().find((m) => m.type === "auth_refreshed");
    assert.ok(refreshedMsg && refreshedMsg.expiresAt === freshTokenA.data.expiresAt);

    // Advance past refreshed expiry -> DO lazily closes socket on activity.
    harness.advanceTime(3700 * 1000);
    await devA.ws.sendJson({ type: "list_devices" });
    assert.equal(devA.ws.readyState, 3);
    assert.equal(devA.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);
    assert.equal(devA.ws.closeInfo.reason, "token_expired");
  } finally {
    harness.close();
  }
});

test("Logout and DELETE /v1/me kick active signaling WebSockets", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const sess1 = await loginAndCreateSession(harness, { clientName: "Dev 1" });
    const sess2 = await loginAndCreateSession(harness, { clientName: "Dev 2" });

    const c1 = await openAndRegisterDevice(harness, {
      accessToken: sess1.accessToken,
      deviceId: "dev-logout-1",
      profile: {
        name: "Dev 1",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    const c2 = await openAndRegisterDevice(harness, {
      accessToken: sess2.accessToken,
      deviceId: "dev-logout-2",
      profile: {
        name: "Dev 2",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });

    // POST /v1/auth/logout with refreshToken kicks ONLY sess1's socket.
    const logoutRes = await harness.req("/v1/auth/logout", {
      method: "POST",
      body: { refreshToken: sess1.refreshToken },
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(c1.ws.readyState, 3);
    assert.equal(c1.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);
    assert.equal(c2.ws.readyState, 1, "sibling session must remain connected");

    // DELETE /v1/me kicks all remaining user sockets.
    const delRes = await harness.req("/v1/me", {
      method: "DELETE",
      headers: { authorization: `Bearer ${sess2.accessToken}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(c2.ws.readyState, 3);
    assert.equal(c2.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);
  } finally {
    harness.close();
  }
});

test("Production index.mjs entry point remains completely untouched and does not expose /v1/signal/*", async () => {
  const signingKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  const localEnv = createLocalEnvironment();
  try {
    const prodHandler = createAccountWorkerHandler({ signingKeyPair });
    const res = await prodHandler(
      new Request("https://account.chost.dev/v1/signal/token", { method: "POST" }),
      {
        DB: localEnv.DB,
        SYNC_BUCKET: localEnv.SYNC_BUCKET,
        ACCOUNT_ISSUER: "https://account.chost.dev",
      },
    );
    assert.equal(res.status, 404);
  } finally {
    localEnv.sqlite.close();
  }
});

test("Review regressions: session-scoped revoke isolation, re-login ownership consistency, fresh DO stub retry", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const controller = await loginAndCreateSession(harness, { clientName: "Controller" });

    // --- 1. Delayed retry of an old revoked session MUST NOT kick or block a fresh re-login ---
    const oldSess = await loginAndCreateSession(harness, { clientName: "Work Mac" });
    const oldConn = await openAndRegisterDevice(harness, {
      accessToken: oldSess.accessToken,
      deviceId: "dev-work-mac",
      profile: {
        name: "Work Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });

    // Revoke old session (also tests fresh DO stub retry on single transient RPC failure!).
    harness.setNextRevokeRpcFailures(1);
    const revokeOld = await harness.req("/v1/devices/dev-work-mac/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(revokeOld.status, 200);
    assert.equal(harness.metrics.injectedRevokeFailures, 1);
    assert.equal(
      oldConn.ws.readyState,
      3,
      "2nd retry attempt with fresh DO stub must kick old socket immediately",
    );
    assert.equal(oldConn.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    // Same device re-logs in cleanly with a brand-new session.
    harness.advanceTime(1000);
    const newSess = await loginAndCreateSession(harness, { clientName: "Work Mac Fresh" });
    const newConn = await openAndRegisterDevice(harness, {
      accessToken: newSess.accessToken,
      deviceId: "dev-work-mac",
      profile: {
        name: "Work Mac Fresh",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });

    // Delayed retry carrying the old revoked signalToken hits /v1/signal/ws and /v1/signal/devices.
    harness.advanceTime(5000);
    const delayedWsRetry = await harness.connectSignalWs({ signalToken: oldConn.signalToken });
    assert.equal(delayedWsRetry.status, 401);
    const delayedDevRetry = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${oldConn.signalToken}` },
    });
    assert.equal(delayedDevRetry.status, 401);

    // Fresh session's live socket MUST stay connected and fresh token reconnect MUST succeed!
    assert.equal(newConn.ws.readyState, 1, "old session retry must not kick new session");
    const freshReconnect = await harness.connectSignalWs({ signalToken: newConn.signalToken });
    assert.equal(
      freshReconnect.status,
      101,
      "new session token must still reconnect cleanly after old session retry",
    );

    // --- 2a. Device connected WITHOUT calling /v1/signal/directory + DO RPC failure ---
    const unregSess = await loginAndCreateSession(harness, { clientName: "Unreg Host" });
    const unregConn = await openAndRegisterDevice(harness, {
      accessToken: unregSess.accessToken,
      deviceId: "dev-unreg-host",
      profile: {
        name: "Unreg Host",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "tailscale",
        transportKinds: ["tailscale"],
      },
    });

    harness.setNextRevokeRpcFailures(2);
    const revokeUnreg = await harness.req("/v1/devices/dev-unreg-host/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(revokeUnreg.status, 200);
    assert.deepEqual(await revokeUnreg.json(), { ok: true, revokedSession: true });

    const unregReconnect = await harness.connectSignalWs({ signalToken: unregConn.signalToken });
    assert.equal(unregReconnect.status, 401);
    assert.equal((await unregReconnect.json()).error, "session_revoked");
    assert.equal(unregConn.ws.readyState, 3, "compensating kick on reconnect must evict socket");

    // --- 2b. Re-login on existing directory device WITHOUT re-calling /v1/signal/directory + RPC failure ---
    const dirSess1 = await loginAndCreateSession(harness, { clientName: "Lab Host" });
    const dirConn1 = await openAndRegisterDevice(harness, {
      accessToken: dirSess1.accessToken,
      deviceId: "dev-lab-host",
      profile: {
        name: "Lab Host",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });
    const dirPut = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${dirConn1.signalToken}` },
      body: {
        deviceId: "dev-lab-host",
        name: "Lab Host",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(dirPut.status, 200);

    // Re-login with sess2 and go online WITHOUT calling PUT /v1/signal/directory again.
    harness.advanceTime(1000);
    const dirSess2 = await loginAndCreateSession(harness, { clientName: "Lab Host" });
    const dirConn2 = await openAndRegisterDevice(harness, {
      accessToken: dirSess2.accessToken,
      deviceId: "dev-lab-host",
      profile: {
        name: "Lab Host",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["self_hosted_relay"],
      },
    });

    harness.setNextRevokeRpcFailures(2);
    const revokeLab = await harness.req("/v1/devices/dev-lab-host/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(revokeLab.status, 200);
    assert.deepEqual(await revokeLab.json(), { ok: true, revokedSession: true });

    // Even after DO RPC failed, dirSess2 MUST be revoked in D1 and evicted on reconcile/reconnect.
    const labReconcile = await harness.req("/v1/signal/reconcile", {
      method: "POST",
      headers: { authorization: `Bearer ${newConn.signalToken}` },
    });
    assert.equal(labReconcile.status, 200);
    assert.equal((await labReconcile.json()).kickedSockets, 1);
    assert.equal(dirConn2.ws.readyState, 3);
    assert.equal(dirConn2.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    const labReconnect = await harness.connectSignalWs({ signalToken: dirConn2.signalToken });
    assert.equal(labReconnect.status, 401);
  } finally {
    harness.close();
  }
});

test("Review regressions: pair_finalize fails on target revoke/send failure and mobile keeps clientRole offline", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const hostSess = await loginAndCreateSession(harness, { clientName: "Studio Host" });
    const mobileSess = await loginAndCreateSession(harness, { clientName: "iPhone 16" });

    const hostConn = await openAndRegisterDevice(harness, {
      accessToken: hostSess.accessToken,
      deviceId: "dev-studio-host",
      profile: {
        name: "Studio Host",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    const mobileConn = await openAndRegisterDevice(harness, {
      accessToken: mobileSess.accessToken,
      deviceId: "dev-iphone-16",
      profile: {
        name: "iPhone 16",
        platform: "ios",
        clientRole: "client",
        remoteAccessEnabled: false,
        reachability: "none",
        transportKinds: [],
      },
    });

    // Directory rejects clientRole="client".
    const clientDirRes = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${mobileConn.signalToken}` },
      body: {
        deviceId: "dev-iphone-16",
        name: "iPhone 16",
        platform: "ios",
        clientRole: "client",
        remoteAccessEnabled: false,
        reachability: "none",
      },
    });
    assert.equal(clientDirRes.status, 400);
    assert.equal((await clientDirRes.json()).error, "directory_host_only");

    // Even if a legacy heartbeat row exists for mobile in D1, going offline preserves clientRole="client".
    const legacyHb = await harness.req("/v1/devices/heartbeat", {
      method: "PUT",
      headers: { authorization: `Bearer ${mobileSess.accessToken}` },
      body: {
        deviceId: "dev-iphone-16",
        name: "iPhone 16",
        platform: "ios",
        shareable: false,
        reachability: "none",
      },
    });
    assert.equal(legacyHb.status, 200);

    // --- Pairing finalize when target send fails -> pair_error(target_unreachable), NOT pair_finalized ---
    hostConn.ws.drainMessages();
    mobileConn.ws.drainMessages();
    const kp1 = await generateEphemeralPairKeyPair();
    const kp2 = await generateEphemeralPairKeyPair();
    await mobileConn.ws.sendJson({
      type: "pair_request",
      requestId: "req_finalize_send_fail",
      toDeviceId: "dev-studio-host",
      fromPublicKey: kp1.publicKeyBase64Url,
    });
    mobileConn.ws.drainMessages();
    hostConn.ws.drainMessages();

    const respKeys1 = await derivePairSessionKeys({
      ownPrivateKey: kp2.privateKey,
      peerPublicKeyBase64Url: kp1.publicKeyBase64Url,
      requestId: "req_finalize_send_fail",
      fromDeviceId: "dev-iphone-16",
      toDeviceId: "dev-studio-host",
    });
    const ct1 = await encryptPeerShareEnvelope(
      respKeys1.keyBtoA,
      { v: 1, origin: "https://app.chost.dev", token: "tok1", name: "Studio Host" },
      {
        requestId: "req_finalize_send_fail",
        fromDeviceId: "dev-iphone-16",
        toDeviceId: "dev-studio-host",
        direction: "b2a",
      },
    );
    await hostConn.ws.sendJson({
      type: "pair_response",
      requestId: "req_finalize_send_fail",
      ok: true,
      toPublicKey: kp2.publicKeyBase64Url,
      bToACiphertext: ct1,
    });
    mobileConn.ws.drainMessages();

    hostConn.ws.failNextServerSend();
    await mobileConn.ws.sendJson({
      type: "pair_finalize",
      requestId: "req_finalize_send_fail",
      initiatorShareUnavailable: true,
    });
    const sendFailMsgs = mobileConn.ws.drainJsonMessages();
    assert.equal(
      sendFailMsgs.some((m) => m.type === "pair_finalized"),
      false,
    );
    assert.ok(
      sendFailMsgs.some(
        (m) =>
          m.type === "pair_error" &&
          m.requestId === "req_finalize_send_fail" &&
          m.code === "target_unreachable",
      ),
    );

    // --- Pairing finalize when target is revoked mid-flow (with DO RPC failure) -> pair_error(target_revoked) ---
    const kp3 = await generateEphemeralPairKeyPair();
    const kp4 = await generateEphemeralPairKeyPair();
    await mobileConn.ws.sendJson({
      type: "pair_request",
      requestId: "req_finalize_target_revoked",
      toDeviceId: "dev-studio-host",
      fromPublicKey: kp3.publicKeyBase64Url,
    });
    mobileConn.ws.drainMessages();
    hostConn.ws.drainMessages();

    const respKeys2 = await derivePairSessionKeys({
      ownPrivateKey: kp4.privateKey,
      peerPublicKeyBase64Url: kp3.publicKeyBase64Url,
      requestId: "req_finalize_target_revoked",
      fromDeviceId: "dev-iphone-16",
      toDeviceId: "dev-studio-host",
    });
    const ct2 = await encryptPeerShareEnvelope(
      respKeys2.keyBtoA,
      { v: 1, origin: "https://app.chost.dev", token: "tok2", name: "Studio Host" },
      {
        requestId: "req_finalize_target_revoked",
        fromDeviceId: "dev-iphone-16",
        toDeviceId: "dev-studio-host",
        direction: "b2a",
      },
    );
    await hostConn.ws.sendJson({
      type: "pair_response",
      requestId: "req_finalize_target_revoked",
      ok: true,
      toPublicKey: kp4.publicKeyBase64Url,
      bToACiphertext: ct2,
    });
    mobileConn.ws.drainMessages();

    // Revoke host in D1 while DO RPC fails so host socket is transiently still open.
    harness.setNextRevokeRpcFailures(2);
    const revHost = await harness.req("/v1/devices/dev-studio-host/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${mobileSess.accessToken}` },
    });
    assert.equal(revHost.status, 200);

    await mobileConn.ws.sendJson({
      type: "pair_finalize",
      requestId: "req_finalize_target_revoked",
      initiatorShareUnavailable: true,
    });
    const revFailMsgs = mobileConn.ws.drainJsonMessages();
    assert.equal(
      revFailMsgs.some((m) => m.type === "pair_finalized"),
      false,
      "must not report pair_finalized when target was revoked",
    );
    assert.ok(
      revFailMsgs.some(
        (m) =>
          m.type === "pair_error" &&
          m.requestId === "req_finalize_target_revoked" &&
          m.code === "target_revoked",
      ),
    );
    assert.equal(hostConn.ws.readyState, 3);
    assert.equal(hostConn.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    // --- Mobile goes offline -> offline directory view preserves clientRole="client" ---
    const observerSess = await loginAndCreateSession(harness, { clientName: "Observer Mac" });
    const observerConn = await openAndRegisterDevice(harness, {
      accessToken: observerSess.accessToken,
      deviceId: "dev-observer-mac",
      profile: {
        name: "Observer Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    await mobileConn.ws.close(1000, "sleep");

    const listAfterOffline = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${observerConn.signalToken}` },
    });
    assert.equal(listAfterOffline.status, 200);
    const offlinePhone = (await listAfterOffline.json()).devices.find(
      (d) => d.deviceId === "dev-iphone-16",
    );
    assert.ok(offlinePhone);
    assert.equal(offlinePhone.signalOnline, false);
    assert.equal(offlinePhone.clientRole, "client", "offline mobile must keep clientRole=client");
  } finally {
    harness.close();
  }
});

test("Review regression: superseded older session cannot reclaim ownership via delayed directory, token, WS reconnect, or profile register", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const controller = await loginAndCreateSession(harness, { clientName: "Controller" });

    // 1. Computer logs in as Session A (unrevoked) and connects.
    const sessA = await loginAndCreateSession(harness, { clientName: "Studio Mac A" });
    const connA = await openAndRegisterDevice(harness, {
      accessToken: sessA.accessToken,
      deviceId: "dev-studio-relogin",
      profile: {
        name: "Studio Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    const initialDirA = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${connA.signalToken}` },
      body: {
        deviceId: "dev-studio-relogin",
        name: "Studio Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(initialDirA.status, 200);

    // 2. Same computer re-logs in as Session B (even in the same ms!) -> B replaces A.
    const sessB = await loginAndCreateSession(harness, { clientName: "Studio Mac B" });
    // First test the race where B mints token (claims D1 ownership) BEFORE opening WS while
    // DO proactive kick RPC fails, and A's still-open WS sends a delayed update_profile!
    harness.setNextRevokeRpcFailures(2);
    const mintedB = await mintSignalToken(harness, sessB.accessToken, "dev-studio-relogin");
    assert.equal(mintedB.status, 200);
    await connA.ws.sendJson({
      type: "update_profile",
      profile: {
        name: "Studio Mac Stale A",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(
      connA.ws.readyState,
      3,
      "superseded session A socket must be closed when attempting delayed profile update",
    );
    assert.equal(connA.ws.closeInfo.code, WS_CLOSE_REPLACED_BY_NEWER);

    // Session B now connects WS and registers normally.
    const wsResB = await harness.connectSignalWs({ signalToken: mintedB.data.signalToken });
    assert.equal(wsResB.status, 101);
    const wsB = wsResB.webSocket;
    wsB.drainMessages();
    await wsB.sendJson({
      type: "register",
      profile: {
        name: "Studio Mac B",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay"],
      },
    });
    assert.equal(wsB.drainJsonMessages()[0].type, "registered");

    // 3. Delayed requests from superseded Session A MUST all be rejected with 409 and NEVER reclaim D1 ownership:
    // 3a. Delayed PUT /v1/signal/directory
    const delayedDirA = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${connA.signalToken}` },
      body: {
        deviceId: "dev-studio-relogin",
        name: "Studio Mac Stale A",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(delayedDirA.status, 409);
    assert.equal((await delayedDirA.json()).error, "device_session_superseded");

    // 3b. Delayed POST /v1/signal/token
    const delayedMintA = await mintSignalToken(harness, sessA.accessToken, "dev-studio-relogin");
    assert.equal(delayedMintA.status, 409);
    assert.equal(delayedMintA.data.error, "device_session_superseded");

    // 3c. Delayed GET /v1/signal/ws reconnect
    const delayedWsA = await harness.connectSignalWs({ signalToken: connA.signalToken });
    assert.equal(delayedWsA.status, 409);
    assert.equal((await delayedWsA.json()).error, "device_session_superseded");
    assert.equal(wsB.readyState, 1, "Session B live WS must remain open and undisturbed");

    // 4. User clicks Kick Device WITH DO RPC failure -> D1 MUST revoke Session B (NOT A)!
    harness.setNextRevokeRpcFailures(2);
    const revokeRes = await harness.req("/v1/devices/dev-studio-relogin/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(revokeRes.status, 200);
    assert.deepEqual(await revokeRes.json(), { ok: true, revokedSession: true });

    // Session B's account access (/v1/me) MUST be immediately rejected as session_revoked!
    const bMe = await harness.req("/v1/me", {
      headers: { authorization: `Bearer ${sessB.accessToken}` },
    });
    assert.equal(bMe.status, 401);
    assert.equal((await bMe.json()).error, "session_revoked");

    // Session B's reconnect MUST be rejected as session_revoked and evict its lingering WS!
    const bReconnect = await harness.connectSignalWs({ signalToken: mintedB.data.signalToken });
    assert.equal(bReconnect.status, 401);
    assert.equal((await bReconnect.json()).error, "session_revoked");
    assert.equal(wsB.readyState, 3);
    assert.equal(wsB.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    // Even after B is revoked (and account_devices row deleted), superseded Session A STILL
    // cannot reclaim the device on DO because of DO's monotonic high-water mark!
    const staleReclaimA = await harness.connectSignalWs({ signalToken: connA.signalToken });
    assert.equal(staleReclaimA.status, 409);
    assert.equal((await staleReclaimA.json()).error, "device_session_superseded");

    // A brand-new Session C (fresh login) CAN cleanly claim the device!
    harness.advanceTime(1000);
    const sessC = await loginAndCreateSession(harness, { clientName: "Studio Mac C" });
    const connC = await openAndRegisterDevice(harness, {
      accessToken: sessC.accessToken,
      deviceId: "dev-studio-relogin",
      profile: {
        name: "Studio Mac C",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(connC.ws.readyState, 1);
  } finally {
    harness.close();
  }
});

test("Review regression round 3: decoupled signal_device_ownership closes all 3 gaps (post-revoke delayed directory, token-before-WS revoke+RPC fault, legacy heartbeat?dir=1)", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    const controller = await loginAndCreateSession(harness, { clientName: "Controller" });

    // --- Gap 1: B supersedes A -> B is revoked -> A delayed PUT /v1/signal/directory MUST fail & NOT re-add device ---
    const g1A = await loginAndCreateSession(harness, { clientName: "Gap1 Mac A" });
    const g1ConnA = await openAndRegisterDevice(harness, {
      accessToken: g1A.accessToken,
      deviceId: "dev-gap-1",
      profile: {
        name: "Gap1 Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    const g1B = await loginAndCreateSession(harness, { clientName: "Gap1 Mac B" });
    const g1ConnB = await openAndRegisterDevice(harness, {
      accessToken: g1B.accessToken,
      deviceId: "dev-gap-1",
      profile: {
        name: "Gap1 Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(g1ConnB.ws.readyState, 1);

    const g1Revoke = await harness.req("/v1/devices/dev-gap-1/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(g1Revoke.status, 200);

    // Delayed directory PUT from A after B was revoked and account_devices deleted:
    const g1DelayedDirA = await harness.req("/v1/signal/directory", {
      method: "PUT",
      headers: { authorization: `Bearer ${g1ConnA.signalToken}` },
      body: {
        deviceId: "dev-gap-1",
        name: "Gap1 Zombie A",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(g1DelayedDirA.status, 409);
    assert.equal((await g1DelayedDirA.json()).error, "device_session_superseded");

    // Deleted device MUST NOT reappear in D1 directory (/v1/devices)!
    const g1LegacyList = await harness.req("/v1/devices", {
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    const g1LegacyDevices = (await g1LegacyList.json()).devices;
    assert.equal(
      g1LegacyDevices.some((d) => d.deviceId === "dev-gap-1"),
      false,
      "revoked device must not reappear in directory via delayed old-session PUT",
    );

    // --- Gap 2: A is online -> B mints signalToken WITHOUT opening WS -> device revoked + DO RPC fails ---
    const g2A = await loginAndCreateSession(harness, { clientName: "Gap2 Mac A" });
    const g2ConnA = await openAndRegisterDevice(harness, {
      accessToken: g2A.accessToken,
      deviceId: "dev-gap-2",
      profile: {
        name: "Gap2 Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });

    const g2B = await loginAndCreateSession(harness, { clientName: "Gap2 Mac B" });
    // Fail proactive kick on token mint AND fail revoke RPC on device revoke!
    harness.setNextRevokeRpcFailures(2);
    const g2MintedB = await mintSignalToken(harness, g2B.accessToken, "dev-gap-2");
    assert.equal(g2MintedB.status, 200);
    // B has NOT connected WS yet! Now revoke dev-gap-2 while DO RPC fails too!
    harness.setNextRevokeRpcFailures(2);
    const g2Revoke = await harness.req("/v1/devices/dev-gap-2/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(g2Revoke.status, 200);

    // B is revoked in D1:
    const g2BMe = await harness.req("/v1/me", {
      headers: { authorization: `Bearer ${g2B.accessToken}` },
    });
    assert.equal(g2BMe.status, 401);

    // A MUST NOT be able to reconnect (409, NOT 101!) AND its lingering socket is evicted!
    const g2AReconnect = await harness.connectSignalWs({ signalToken: g2ConnA.signalToken });
    assert.equal(g2AReconnect.status, 409);
    assert.equal((await g2AReconnect.json()).error, "device_session_superseded");
    assert.equal(
      g2ConnA.ws.readyState,
      3,
      "lingering superseded session A socket must be evicted even if B never opened WS and revoke RPC failed",
    );

    // --- Gap 3: B is online -> A sends legacy PUT /v1/devices/heartbeat?dir=1 -> revoke MUST still hit B ---
    const g3A = await loginAndCreateSession(harness, { clientName: "Gap3 Mac A" });
    const g3ConnA = await openAndRegisterDevice(harness, {
      accessToken: g3A.accessToken,
      deviceId: "dev-gap-3",
      profile: {
        name: "Gap3 Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    const g3B = await loginAndCreateSession(harness, { clientName: "Gap3 Mac B" });
    const g3ConnB = await openAndRegisterDevice(harness, {
      accessToken: g3B.accessToken,
      deviceId: "dev-gap-3",
      profile: {
        name: "Gap3 Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(g3ConnB.ws.readyState, 1);

    // Old session A sends delayed legacy PUT /v1/devices/heartbeat?dir=1:
    const g3LegacyHbA = await harness.req("/v1/devices/heartbeat?dir=1", {
      method: "PUT",
      headers: { authorization: `Bearer ${g3A.accessToken}` },
      body: {
        deviceId: "dev-gap-3",
        name: "Gap3 Mac Stale A",
        platform: "darwin",
        shareable: true,
        reachability: "global",
      },
    });
    assert.equal(g3LegacyHbA.status, 409);
    assert.equal((await g3LegacyHbA.json()).error, "device_session_superseded");

    // Revoke dev-gap-3 -> MUST revoke B (B's /v1/me returns 401, NOT 200)!
    const g3Revoke = await harness.req("/v1/devices/dev-gap-3/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(g3Revoke.status, 200);
    const g3BMe = await harness.req("/v1/me", {
      headers: { authorization: `Bearer ${g3B.accessToken}` },
    });
    assert.equal(g3BMe.status, 401);
    assert.equal((await g3BMe.json()).error, "session_revoked");
    assert.equal(g3ConnB.ws.readyState, 3);
    assert.equal(g3ConnA.ws.readyState, 3);
  } finally {
    harness.close();
  }
});

test("Review regression round 4: legacy DELETE /v1/devices/:id enforces ownership without breaking active revoke, and D1 DDL avoids multi-line db.exec()", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    // 1. Verify CF-faithful D1 simulator rejects multi-line db.exec() (locking in real CF D1 behavior),
    //    while ensureSignalOwnershipTable (using prepare().run()) succeeds cleanly across all requests.
    await assert.rejects(
      () =>
        harness.env.DB.exec(
          "CREATE TABLE IF NOT EXISTS _multiline_probe (\n  id TEXT PRIMARY KEY\n);",
        ),
      /incomplete input/i,
    );

    const controller = await loginAndCreateSession(harness, { clientName: "Controller" });

    // 2. Device logs in as Session A, then re-logs in as Session B.
    const sessA = await loginAndCreateSession(harness, { clientName: "Mac A" });
    await openAndRegisterDevice(harness, {
      accessToken: sessA.accessToken,
      deviceId: "dev-del-guard",
      profile: {
        name: "Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    const sessB = await loginAndCreateSession(harness, { clientName: "Mac B" });
    const connB = await openAndRegisterDevice(harness, {
      accessToken: sessB.accessToken,
      deviceId: "dev-del-guard",
      profile: {
        name: "Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(connB.ws.readyState, 1);

    // 3. Delayed legacy logout cleanup `DELETE /v1/devices/dev-del-guard` from superseded Session A:
    const staleDeleteA = await harness.req("/v1/devices/dev-del-guard", {
      method: "DELETE",
      headers: { authorization: `Bearer ${sessA.accessToken}` },
    });
    assert.equal(staleDeleteA.status, 409);
    assert.equal((await staleDeleteA.json()).error, "device_session_superseded");

    // Session B MUST stay connected, remain in directory, and be able to mint fresh signalToken!
    assert.equal(connB.ws.readyState, 1, "delayed DELETE from old session must not kick Session B");
    const freshMintB = await mintSignalToken(harness, sessB.accessToken, "dev-del-guard");
    assert.equal(
      freshMintB.status,
      200,
      "Session B must still be able to mint signalToken (not 401)",
    );
    const listStillHasB = await harness.req("/v1/devices", {
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.ok(
      (await listStillHasB.json()).devices.some((d) => d.deviceId === "dev-del-guard"),
      "directory row must remain intact after rejected stale DELETE",
    );

    // 4. Current owner Session B voluntarily calling DELETE /v1/devices/dev-del-guard succeeds,
    //    disconnects B's socket without locking out B's active account session or allowing A back.
    const selfDeleteB = await harness.req("/v1/devices/dev-del-guard", {
      method: "DELETE",
      headers: { authorization: `Bearer ${sessB.accessToken}` },
    });
    assert.equal(selfDeleteB.status, 200);
    assert.equal(connB.ws.readyState, 3);
    // Session B (still logged-in account) can re-mint signalToken cleanly if desktop restarts;
    // superseded Session A STILL gets 409!
    const reMintB = await mintSignalToken(harness, sessB.accessToken, "dev-del-guard");
    assert.equal(reMintB.status, 200);
    const reMintA = await mintSignalToken(harness, sessA.accessToken, "dev-del-guard");
    assert.equal(reMintA.status, 409);

    // 5. Active remote kick via POST /v1/devices/dev-del-guard/revoke from Controller still works!
    const connB2 = await openAndRegisterDevice(harness, {
      accessToken: sessB.accessToken,
      deviceId: "dev-del-guard",
      profile: {
        name: "Mac",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    const activeKick = await harness.req("/v1/devices/dev-del-guard/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(activeKick.status, 200);
    assert.deepEqual(await activeKick.json(), { ok: true, revokedSession: true });
    assert.equal(connB2.ws.readyState, 3);
    assert.equal(connB2.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);
    const kickedMintB = await mintSignalToken(harness, sessB.accessToken, "dev-del-guard");
    assert.equal(kickedMintB.status, 401);
  } finally {
    harness.close();
  }
});

test("Phase 2: 0007 formal migration + DO batched D1 reconciliation collapses N devices into 1 db.batch", async () => {
  const harness = await createLocalSignalTestHarness();
  try {
    // Verify 0007_signal_device_ownership.sql created table & index at DB init (before any signal calls).
    const idxRow = harness.localEnv.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_signal_device_ownership_user'",
      )
      .get();
    assert.ok(
      idxRow,
      "0007_signal_device_ownership.sql must create idx_signal_device_ownership_user",
    );

    // Connect 6 distinct devices under the same user.
    const sessions = [];
    const conns = [];
    for (let i = 1; i <= 6; i += 1) {
      const sess = await loginAndCreateSession(harness, { clientName: `Host ${i}` });
      const conn = await openAndRegisterDevice(harness, {
        accessToken: sess.accessToken,
        deviceId: `dev-batch-${i}`,
        profile: {
          name: `Host ${i}`,
          platform: "darwin",
          remoteAccessEnabled: true,
          reachability: "global",
        },
      });
      sessions.push(sess);
      conns.push(conn);
    }

    // Revoke device #2 while injecting 2 DO RPC failures so its WS stays transiently open.
    harness.setNextRevokeRpcFailures(2);
    const rev2 = await harness.req("/v1/devices/dev-batch-2/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${sessions[0].accessToken}` },
    });
    assert.equal(rev2.status, 200);
    assert.equal(conns[1].ws.readyState, 1);

    // Supersede device #3 via token mint while injecting 2 DO RPC failures so old WS stays open.
    const sess3New = await loginAndCreateSession(harness, { clientName: "Host 3 New" });
    harness.setNextRevokeRpcFailures(2);
    const minted3New = await mintSignalToken(harness, sess3New.accessToken, "dev-batch-3");
    assert.equal(minted3New.status, 200);
    assert.equal(conns[2].ws.readyState, 1);

    // Measure exact D1 round-trips & reads during POST /v1/signal/reconcile across all 6 sockets!
    harness.resetMetrics();
    const recRes = await harness.req("/v1/signal/reconcile", {
      method: "POST",
      headers: { authorization: `Bearer ${conns[0].signalToken}` },
    });
    assert.equal(recRes.status, 200);
    const recData = await recRes.json();
    assert.equal(
      recData.kickedSockets,
      2,
      "must kick both revoked #2 and superseded #3 in one batch",
    );
    assert.equal(recData.activeSockets, 4);
    assert.equal(conns[1].ws.readyState, 3);
    assert.equal(conns[1].ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);
    assert.equal(conns[2].ws.readyState, 3);
    assert.equal(conns[2].ws.closeInfo.code, WS_CLOSE_REPLACED_BY_NEWER);
    // Worker gate (1 D1 read) + DO reconcile (1 db.batch = 3 D1 reads) = 4 total reads for 6 devices!
    assert.equal(harness.metrics.d1BatchCalls, 1, "reconcile must use a single db.batch call");
    assert.equal(
      harness.metrics.d1Reads,
      4,
      "1 worker auth read + 3 batched DO reads for 6 sockets",
    );
    assert.equal(harness.metrics.d1Writes, 0);
  } finally {
    harness.close();
  }
});

test("Phase 2 review regression: 0007 migration upgrades pre-existing prototype table to enforce ON DELETE CASCADE and cleans orphans", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readdirSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");

  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
  const preMigrations = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql") && !f.startsWith("0007_"))
    .sort();
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("PRAGMA foreign_keys = ON;");
    for (const file of preMigrations) {
      sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
    }

    // Simulate a Phase 1 prototype DB where lazy ensureSignalOwnershipTable created the table
    // WITHOUT FOREIGN KEY ... ON DELETE CASCADE.
    sqlite.exec(`
      CREATE TABLE signal_device_ownership (
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        owner_session_id TEXT NOT NULL,
        owner_created_at INTEGER NOT NULL,
        owner_rowid INTEGER NOT NULL,
        revoked_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, device_id)
      );
    `);

    const nowMs = Date.now();
    sqlite
      .prepare(
        "INSERT INTO users (id, display_name, tier, created_at, updated_at) VALUES (?, ?, 'free', ?, ?)",
      )
      .run("u-live", "Live User", nowMs, nowMs);
    sqlite
      .prepare(
        `INSERT INTO signal_device_ownership
         (user_id, device_id, owner_session_id, owner_created_at, owner_rowid, revoked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run("u-live", "dev-1", "sess-1", nowMs, 1, nowMs);
    sqlite
      .prepare(
        `INSERT INTO signal_device_ownership
         (user_id, device_id, owner_session_id, owner_created_at, owner_rowid, revoked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run("u-deleted-orphan", "dev-orphan", "sess-old", nowMs, 2, nowMs);

    // Apply formal 0007 migration on top of the pre-existing prototype table.
    sqlite.exec(readFileSync(join(migrationsDir, "0007_signal_device_ownership.sql"), "utf8"));

    // 1. Live user's ownership row preserved; pre-existing orphan row removed.
    const rowsAfterUpgrade = sqlite
      .prepare("SELECT user_id, device_id, owner_session_id FROM signal_device_ownership")
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(rowsAfterUpgrade, [
      { user_id: "u-live", device_id: "dev-1", owner_session_id: "sess-1" },
    ]);

    // 2. Foreign key constraint with ON DELETE CASCADE is now enforced.
    const fks = sqlite.prepare("PRAGMA foreign_key_list(signal_device_ownership)").all();
    assert.ok(
      fks.some((fk) => fk.table === "users" && fk.on_delete === "CASCADE"),
      "upgraded signal_device_ownership must enforce FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
    );

    // 3. Deleting the user cascades and leaves zero residual ownership rows.
    sqlite.prepare("DELETE FROM users WHERE id = ?").run("u-live");
    const rowsAfterDelete = sqlite
      .prepare("SELECT COUNT(*) AS n FROM signal_device_ownership")
      .get();
    assert.equal(rowsAfterDelete.n, 0, "deleting user must cascade-delete signal_device_ownership");
  } finally {
    sqlite.close();
  }
});

test("Phase 2 review round 2: zero runtime D1 DDL on DO cold wake, empty-array batch guard, 12h TTL + 13h tombstone retention, and server-side grayscale/rollback kill-switch", async () => {
  const { checkSessionsActiveBatchInD1 } = await import("./auth.mjs");
  const {
    DEFAULT_SIGNAL_TOKEN_TTL_SEC,
    MAX_SIGNAL_TOKEN_TTL_SEC,
    SIGNAL_REVOCATION_RETENTION_MS,
    WS_CLOSE_SIGNAL_DISABLED,
    getSignalTokenTtlSec,
  } = await import("./constants.mjs");

  assert.equal(DEFAULT_SIGNAL_TOKEN_TTL_SEC, 3600, "default signalToken TTL must remain 1h");
  assert.equal(
    MAX_SIGNAL_TOKEN_TTL_SEC,
    12 * 3600,
    "max configurable signalToken TTL must allow 12h",
  );
  assert.ok(
    SIGNAL_REVOCATION_RETENTION_MS > MAX_SIGNAL_TOKEN_TTL_SEC * 1000,
    "DO revocation tombstone retention must strictly exceed max 12h signalToken TTL",
  );
  assert.equal(getSignalTokenTtlSec({}), 3600);
  assert.equal(getSignalTokenTtlSec({ SIGNAL_TOKEN_TTL_SEC: "43200" }), 43200);

  // 1. Test 12h TTL + 13h tombstone + zero runtime DDL across cold DO evictions.
  const harness = await createLocalSignalTestHarness({
    envOverrides: { SIGNAL_TOKEN_TTL_SEC: "43200" },
  });
  try {
    const sess = await loginAndCreateSession(harness, { clientName: "12h Host" });
    const minted = await mintSignalToken(harness, sess.accessToken, "dev-12h");
    assert.equal(minted.status, 200);
    const ttlMs = minted.data.expiresAt - harness.getNow();
    assert.ok(
      ttlMs >= 12 * 3600 * 1000 - 2000 && ttlMs <= 12 * 3600 * 1000 + 2000,
      `expected ~12h signalToken TTL, got ${ttlMs}ms`,
    );

    const conn = await openAndRegisterDevice(harness, {
      accessToken: sess.accessToken,
      deviceId: "dev-12h",
      profile: {
        name: "12h Host",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(conn.ws.readyState, 1);

    // Cold-evict DO instance and wake via reconcile + directory + revoke -> ZERO runtime D1 DDL!
    harness.resetMetrics();
    harness.evictAllDoInstances();
    const rec = await harness.req("/v1/signal/reconcile", {
      method: "POST",
      headers: { authorization: `Bearer ${conn.signalToken}` },
    });
    assert.equal(rec.status, 200);
    assert.equal(
      harness.metrics.d1DdlCalls,
      0,
      "hot path must execute 0 D1 DDL calls on DO cold wake",
    );

    // Empty-array guard in checkSessionsActiveBatchInD1 (must never construct invalid `IN ()` SQL).
    const emptyBatch = await checkSessionsActiveBatchInD1(harness.env.DB, {
      userId: sess.user.id,
      entries: [
        { deviceId: "", sessionId: "" },
        { deviceId: "dev-empty-sid", sessionId: "" },
      ],
      nowMs: harness.getNow(),
    });
    assert.equal(emptyBatch.get("dev-empty-sid")?.ok, false);
    assert.equal(emptyBatch.get("dev-empty-sid")?.error, "session_revoked");

    // Revoke session at T=0, advance 11h55m (just before 12h token expires): tombstone MUST still reject!
    const controller = await loginAndCreateSession(harness, { clientName: "Controller" });
    const rev = await harness.req("/v1/devices/dev-12h/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${controller.accessToken}` },
    });
    assert.equal(rev.status, 200);
    assert.equal(conn.ws.readyState, 3);

    harness.advanceTime(11 * 3600 * 1000 + 55 * 60 * 1000);
    const lateReconnect = await harness.connectSignalWs({ signalToken: conn.signalToken });
    assert.equal(
      lateReconnect.status,
      401,
      "revoked 12h signalToken must remain rejected at T+11h55m",
    );
    assert.equal((await lateReconnect.json()).error, "session_revoked");

    // Server-side per-user allowlist grayscale + instant kill-switch rollback (fresh 15m accessToken).
    const controller2 = await loginAndCreateSession(harness, { clientName: "Controller 2" });
    harness.env.SIGNAL_ALLOWLIST_USER_IDS = "other-user-only";
    const blockedRes = await harness.req("/v1/signal/token", {
      method: "POST",
      headers: { authorization: `Bearer ${controller2.accessToken}` },
      body: { deviceId: "dev-ctrl" },
    });
    assert.equal(blockedRes.status, 503);
    assert.equal((await blockedRes.json()).error, "signal_disabled");
    assert.equal(blockedRes.headers.get("retry-after"), "900");

    harness.env.SIGNAL_ALLOWLIST_USER_IDS = controller2.user.id;
    const allowedConn = await openAndRegisterDevice(harness, {
      accessToken: controller2.accessToken,
      deviceId: "dev-ctrl",
      profile: {
        name: "Controller 2",
        platform: "darwin",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    const peerSession = await loginAndCreateSession(harness, { clientName: "Peer Host" });
    const peerConn = await openAndRegisterDevice(harness, {
      accessToken: peerSession.accessToken,
      deviceId: "dev-peer-rb",
      profile: {
        name: "Peer Host",
        platform: "linux",
        remoteAccessEnabled: true,
        reachability: "global",
      },
    });
    assert.equal(allowedConn.ws.readyState, 1);
    assert.equal(peerConn.ws.readyState, 1);

    // Start an in-flight pairing session BEFORE rollback (A -> B pair_request).
    await allowedConn.ws.send(
      JSON.stringify({
        type: "pair_request",
        requestId: "req-inflight-before-rb",
        toDeviceId: "dev-peer-rb",
        fromPublicKey: "A".repeat(64),
        fromName: "Controller 2",
        fromPlatform: "darwin",
      }),
    );
    assert.ok(
      peerConn.ws.messages.some((raw) => String(raw).includes("req-inflight-before-rb")),
      "in-flight pair_request should reach peer before rollback",
    );
    const peerMsgsBefore = peerConn.ws.messages.length;
    const ctrlMsgsBefore = allowedConn.ws.messages.length;

    // Flip global SIGNAL_ENABLED=false + redeploy DO instance (instant server-side rollback).
    harness.env.SIGNAL_ENABLED = "false";
    harness.evictAllDoInstances();
    const killedRes = await harness.req("/v1/signal/token", {
      method: "POST",
      headers: { authorization: `Bearer ${controller2.accessToken}` },
      body: { deviceId: "dev-ctrl" },
    });
    assert.equal(killedRes.status, 503);
    assert.equal((await killedRes.json()).error, "signal_disabled");
    assert.equal(killedRes.headers.get("retry-after"), "900");

    // 1. In-flight pairing response from B after rollback MUST abort the in-flight session,
    //    close B with 4410 signal_disabled, and notify A with pair_aborted (NEVER forward pair_response!).
    await peerConn.ws.send(
      JSON.stringify({
        type: "pair_response",
        requestId: "req-inflight-before-rb",
        ok: true,
        toPublicKey: "B".repeat(64),
        bToACiphertext: "ciphertext-should-never-forward",
      }),
    );
    assert.equal(peerConn.ws.readyState, 3);
    assert.equal(peerConn.ws.closeInfo.code, WS_CLOSE_SIGNAL_DISABLED);
    const ctrlMsgsAfterAbort = allowedConn.ws.messages.slice(ctrlMsgsBefore);
    assert.ok(
      ctrlMsgsAfterAbort.some(
        (raw) => String(raw).includes("pair_aborted") && String(raw).includes("signal_disabled"),
      ),
      "in-flight pairing must be aborted with reason=signal_disabled on rollback",
    );
    assert.equal(
      ctrlMsgsAfterAbort.filter((raw) => String(raw).includes("pair_response")).length,
      0,
      "pair_response must NEVER be forwarded after server-side rollback",
    );

    // 2. Existing open WS A attempting a new pair_request after rollback MUST also close immediately
    //    with 4410 signal_disabled and NEVER forward pair_request!
    await allowedConn.ws.send(
      JSON.stringify({
        type: "pair_request",
        requestId: "req-after-rollback-1",
        toDeviceId: "dev-peer-rb",
        fromPublicKey: "A".repeat(64),
        fromName: "Controller 2",
        fromPlatform: "darwin",
      }),
    );
    assert.equal(allowedConn.ws.readyState, 3);
    assert.equal(allowedConn.ws.closeInfo.code, WS_CLOSE_SIGNAL_DISABLED);
    const peerForwarded = peerConn.ws.messages
      .slice(peerMsgsBefore)
      .filter((raw) => String(raw).includes("req-after-rollback-1"));
    assert.equal(
      peerForwarded.length,
      0,
      "existing WS must NEVER forward pair_request after server-side rollback",
    );
  } finally {
    harness.close();
  }
});
