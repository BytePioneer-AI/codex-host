/**
 * Executable 3-client end-to-end simulation for the UserSignalDO prototype (PR 1).
 *
 * Simulates under one account:
 *  1. Official Relay Desktop  (macOS, official_relay + lan)
 *  2. Self-Hosted/Tailscale PC (Linux, self_hosted_relay + tailscale)
 *  3. Mobile Client            (iOS, Sec-WebSocket-Protocol subprotocol auth)
 *
 * Verifies discovery, mixed E2EE pairing across hibernation, network-switch reconnect
 * with out-of-order stale close, 10-minute idle hibernation keepalive (0 DO wakeups),
 * active device revocation, and DO RPC failure compensation, printing exact request,
 * D1, DO wakeup, and auto-responded ping metrics.
 *
 * Usage:
 *   node services/account-worker/src/signal/simulate-three-clients.mjs
 */

import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import {
  SIGNAL_KEEPALIVE_INTERVAL_MS,
  SIGNAL_WS_SUBPROTOCOL,
  WS_CLOSE_SESSION_REVOKED,
} from "./constants.mjs";
import { createLocalSignalTestHarness } from "./local-signal-runtime.mjs";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  generateEphemeralPairKeyPair,
} from "./pair-crypto.mjs";

function extractCookie(setCookieHeader, name) {
  for (const part of String(setCookieHeader || "").split(",")) {
    const match = new RegExp(`(?:^|\\s)${name}=([^;]+)`).exec(part);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

async function loginDevice(harness, { clientKind, clientName, sub = "sim-user-1" }) {
  const devRes = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email: "sim@codexhost.local", displayName: "Sim User", sub },
  });
  assert.equal(devRes.status, 200);
  const cookieVal = extractCookie(devRes.headers.get("set-cookie"), "chost_session");
  const cookieHeader = `chost_session=${encodeURIComponent(cookieVal)}`;

  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind, clientName },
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

async function connectAndRegister(
  harness,
  { accessToken, deviceId, profile, useSubprotocol = false },
) {
  const tokRes = await harness.req("/v1/signal/token", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
    body: { deviceId },
  });
  assert.equal(tokRes.status, 200);
  const tokenData = await tokRes.json();

  const wsRes = await harness.connectSignalWs({
    signalToken: tokenData.signalToken,
    useSubprotocol,
  });
  assert.equal(wsRes.status, 101);
  if (useSubprotocol) {
    assert.equal(wsRes.headers.get("sec-websocket-protocol"), SIGNAL_WS_SUBPROTOCOL);
  }
  const ws = wsRes.webSocket;
  const welcome = ws.drainJsonMessages()[0];
  assert.equal(welcome.type, "welcome");

  await ws.sendJson({ type: "register", profile });
  const reg = ws.drainJsonMessages()[0];
  assert.equal(reg.type, "registered");
  return { ws, signalToken: tokenData.signalToken, welcome, reg };
}

function diffMetrics(before, after) {
  const out = {};
  for (const key of Object.keys(after)) {
    out[key] = after[key] - (before[key] ?? 0);
  }
  return out;
}

export async function runThreeClientSimulation() {
  const harness = await createLocalSignalTestHarness();
  const phaseReports = [];
  const snap = () => ({ ...harness.metrics });

  try {
    // Phase 1: Login, connect 3 clients (Official PC, Self-Hosted PC, Mobile), low-freq D1 directory.
    let m0 = snap();
    const officialSess = await loginDevice(harness, {
      clientKind: "desktop",
      clientName: "Official Studio Mac",
    });
    const selfHostSess = await loginDevice(harness, {
      clientKind: "desktop",
      clientName: "Self-Hosted Lab Linux",
    });
    const mobileSess = await loginDevice(harness, {
      clientKind: "ios",
      clientName: "iPhone 16 Pro",
    });

    const officialPc = await connectAndRegister(harness, {
      accessToken: officialSess.accessToken,
      deviceId: "dev-official-mac",
      profile: {
        name: "Official Studio Mac",
        platform: "darwin",
        appVersion: "0.61.0",
        remoteAccessEnabled: true,
        reachability: "global",
        transportKinds: ["official_relay", "lan"],
        relayHostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        shareFingerprint: "fp_official_mac_1",
      },
    });
    const selfHostPc = await connectAndRegister(harness, {
      accessToken: selfHostSess.accessToken,
      deviceId: "dev-selfhost-linux",
      profile: {
        name: "Self-Hosted Lab Linux",
        platform: "linux",
        appVersion: "0.61.0",
        remoteAccessEnabled: true,
        reachability: "tailscale",
        transportKinds: ["self_hosted_relay", "tailscale"],
        relayHostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
        shareFingerprint: "fp_selfhost_lin_1",
      },
    });
    const mobile = await connectAndRegister(harness, {
      accessToken: mobileSess.accessToken,
      deviceId: "dev-mobile-ios",
      useSubprotocol: true,
      profile: {
        name: "iPhone 16 Pro",
        platform: "ios",
        clientRole: "client",
        remoteAccessEnabled: false,
        reachability: "none",
        transportKinds: [],
      },
    });

    // Startup low-frequency directory registration (24h renewal cadence).
    for (const [token, deviceId, name, platform, reachability] of [
      [officialPc.signalToken, "dev-official-mac", "Official Studio Mac", "darwin", "global"],
      [selfHostPc.signalToken, "dev-selfhost-linux", "Self-Hosted Lab Linux", "linux", "tailscale"],
    ]) {
      const r = await harness.req("/v1/signal/directory", {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
        body: { deviceId, name, platform, remoteAccessEnabled: true, reachability },
      });
      assert.equal(r.status, 200);
    }
    officialPc.ws.drainMessages();
    selfHostPc.ws.drainMessages();
    mobile.ws.drainMessages();
    phaseReports.push({
      phase: "1.connect_and_register",
      ok: true,
      delta: diffMetrics(m0, snap()),
    });

    // Phase 2: Cross-network unified discovery.
    m0 = snap();
    const listRes = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${mobile.signalToken}` },
    });
    assert.equal(listRes.status, 200);
    const devices = (await listRes.json()).devices;
    assert.equal(devices.length, 3);
    const officialView = devices.find((d) => d.deviceId === "dev-official-mac");
    const selfHostView = devices.find((d) => d.deviceId === "dev-selfhost-linux");
    const mobileView = devices.find((d) => d.deviceId === "dev-mobile-ios");
    assert.equal(officialView.signalOnline, true);
    assert.equal(officialView.remoteAccessEnabled, true);
    assert.equal(officialView.reachability, "global");
    assert.equal(selfHostView.signalOnline, true);
    assert.equal(selfHostView.remoteAccessEnabled, true);
    assert.equal(selfHostView.reachability, "tailscale");
    assert.equal(mobileView.signalOnline, true);
    assert.equal(mobileView.remoteAccessEnabled, false);
    assert.equal(mobileView.reachability, "none");
    phaseReports.push({
      phase: "2.cross_network_discovery",
      ok: true,
      delta: diffMetrics(m0, snap()),
    });

    // Phase 3: Mixed E2EE pairing (Official + Self-Hosted) with mid-flight hibernation eviction.
    m0 = snap();
    for (const [target, targetId, sharePayload] of [
      [
        officialPc,
        "dev-official-mac",
        {
          v: 1,
          origin: "https://app.chost.dev",
          token: "official-psk-demo",
          name: "Official Studio Mac",
          relayV2: {
            relayUrl: "https://ws.chost.dev",
            hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
            trustDomain: "official",
          },
        },
      ],
      [
        selfHostPc,
        "dev-selfhost-linux",
        {
          v: 1,
          origin: "https://relay.internal.example",
          token: "selfhost-psk-demo",
          name: "Self-Hosted Lab Linux",
          relayV2: {
            relayUrl: "https://relay.internal.example",
            hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
            trustDomain: "self-hosted",
          },
        },
      ],
    ]) {
      const requestId = `sim_pair_${targetId}`;
      const initKp = await generateEphemeralPairKeyPair();
      await mobile.ws.sendJson({
        type: "pair_request",
        requestId,
        toDeviceId: targetId,
        fromPublicKey: initKp.publicKeyBase64Url,
      });
      assert.ok(mobile.ws.drainJsonMessages().some((m) => m.type === "pair_request_ack"));
      const reqMsg = target.ws.drainJsonMessages().find((m) => m.type === "pair_request");
      assert.ok(reqMsg);

      harness.evictAllDoInstances();

      const respKp = await generateEphemeralPairKeyPair();
      const respKeys = await derivePairSessionKeys({
        ownPrivateKey: respKp.privateKey,
        peerPublicKeyBase64Url: reqMsg.fromPublicKey,
        requestId,
        fromDeviceId: "dev-mobile-ios",
        toDeviceId: targetId,
      });
      const bToACiphertext = await encryptPeerShareEnvelope(respKeys.keyBtoA, sharePayload, {
        requestId,
        fromDeviceId: "dev-mobile-ios",
        toDeviceId: targetId,
        direction: "b2a",
      });
      await target.ws.sendJson({
        type: "pair_response",
        requestId,
        ok: true,
        toPublicKey: respKp.publicKeyBase64Url,
        bToACiphertext,
      });

      const respMsg = mobile.ws.drainJsonMessages().find((m) => m.type === "pair_response");
      assert.equal(respMsg.ok, true);
      const initKeys = await derivePairSessionKeys({
        ownPrivateKey: initKp.privateKey,
        peerPublicKeyBase64Url: respMsg.toPublicKey,
        requestId,
        fromDeviceId: "dev-mobile-ios",
        toDeviceId: targetId,
      });
      assert.equal(initKeys.sasCode, respKeys.sasCode);
      const decrypted = await decryptPeerShareEnvelope(initKeys.keyBtoA, respMsg.bToACiphertext, {
        requestId,
        fromDeviceId: "dev-mobile-ios",
        toDeviceId: targetId,
        direction: "b2a",
      });
      assert.deepEqual(decrypted, sharePayload);

      await mobile.ws.sendJson({
        type: "pair_finalize",
        requestId,
        initiatorShareUnavailable: true,
      });
      mobile.ws.drainMessages();
      target.ws.drainMessages();
    }
    assert.equal(harness.inspectDoSql(mobileSess.user.id, "SELECT * FROM pair_sessions").length, 0);
    phaseReports.push({ phase: "3.mixed_e2ee_pairing", ok: true, delta: diffMetrics(m0, snap()) });

    // Phase 4: Network switch reconnect & out-of-order stale close on Self-Hosted PC.
    m0 = snap();
    const deliverDelayedClose = selfHostPc.ws.closeWithoutDelivering(1006, "wifi_to_tailscale");
    const selfHostPcReconnected = await connectAndRegister(harness, {
      accessToken: selfHostSess.accessToken,
      deviceId: "dev-selfhost-linux",
      profile: {
        name: "Self-Hosted Lab Linux",
        platform: "linux",
        appVersion: "0.61.0",
        remoteAccessEnabled: true,
        reachability: "lan",
        transportKinds: ["self_hosted_relay", "lan"],
        relayHostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
        shareFingerprint: "fp_selfhost_lin_1",
      },
    });
    assert.equal(selfHostPcReconnected.welcome.connEpoch, 2);
    mobile.ws.drainMessages();
    await deliverDelayedClose();
    assert.equal(
      mobile.ws.drainJsonMessages().some((m) => m.type === "device_offline"),
      false,
      "out-of-order epoch-1 close must not mark device offline",
    );
    phaseReports.push({
      phase: "4.reconnect_and_out_of_order_close",
      ok: true,
      delta: diffMetrics(m0, snap()),
    });

    // Phase 5: 10-minute idle hibernation keepalive across all 3 clients -> 0 DO wakeups!
    officialPc.ws.drainMessages();
    selfHostPcReconnected.ws.drainMessages();
    mobile.ws.drainMessages();
    m0 = snap();
    harness.evictAllDoInstances();
    for (let minute = 1; minute <= 10; minute += 1) {
      harness.advanceTime(SIGNAL_KEEPALIVE_INTERVAL_MS);
      await officialPc.ws.send("ping");
      await selfHostPcReconnected.ws.send("ping");
      await mobile.ws.send("ping");
      assert.deepEqual(officialPc.ws.drainMessages(), ["pong"]);
      assert.deepEqual(selfHostPcReconnected.ws.drainMessages(), ["pong"]);
      assert.deepEqual(mobile.ws.drainMessages(), ["pong"]);
    }
    const idleDelta = diffMetrics(m0, snap());
    assert.equal(idleDelta.doWakeups, 0, "10-minute idle keepalive must trigger 0 DO wakeups");
    assert.equal(idleDelta.d1Reads, 0);
    assert.equal(idleDelta.d1Writes, 0);
    assert.equal(idleDelta.autoRespondedPings, 30);

    // Wake DO and confirm all 3 devices are still lazily online after 10 min of hibernation.
    const postIdleRes = await harness.req("/v1/signal/devices", {
      headers: { authorization: `Bearer ${mobile.signalToken}` },
    });
    const postIdleDevices = (await postIdleRes.json()).devices;
    assert.equal(postIdleDevices.filter((d) => d.signalOnline).length, 3);
    phaseReports.push({
      phase: "5.hibernation_10m_idle_keepalive",
      ok: true,
      idleOnlyDelta: idleDelta,
      delta: diffMetrics(m0, snap()),
    });

    // Phase 6: Active revocation + RPC failure compensation.
    m0 = snap();
    // 6a. Normal active kick of Official PC.
    const kickRes = await harness.req("/v1/devices/dev-official-mac/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${mobileSess.accessToken}` },
    });
    assert.equal(kickRes.status, 200);
    assert.equal(officialPc.ws.readyState, 3);
    assert.equal(officialPc.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    const oldReconnect = await harness.connectSignalWs({ signalToken: officialPc.signalToken });
    assert.equal(oldReconnect.status, 401);

    // 6b. Revoke Self-Hosted PC while injecting 2 DO RPC failures -> compensated via /v1/signal/reconcile!
    harness.setNextRevokeRpcFailures(2);
    const faultKickRes = await harness.req("/v1/devices/dev-selfhost-linux/revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${mobileSess.accessToken}` },
    });
    assert.equal(faultKickRes.status, 200);
    assert.equal(
      selfHostPcReconnected.ws.readyState,
      1,
      "transiently still open after RPC failure",
    );

    const reconcileRes = await harness.req("/v1/signal/reconcile", {
      method: "POST",
      headers: { authorization: `Bearer ${mobile.signalToken}` },
    });
    assert.equal(reconcileRes.status, 200);
    const recData = await reconcileRes.json();
    assert.equal(recData.kickedSockets, 1);
    assert.equal(selfHostPcReconnected.ws.readyState, 3);
    assert.equal(selfHostPcReconnected.ws.closeInfo.code, WS_CLOSE_SESSION_REVOKED);

    phaseReports.push({
      phase: "6.active_revoke_and_rpc_compensation",
      ok: true,
      delta: diffMetrics(m0, snap()),
    });

    return {
      ok: true,
      phases: phaseReports,
      totals: { ...harness.metrics },
    };
  } finally {
    harness.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const report = await runThreeClientSimulation();
  console.log("=== CodexHost UserSignalDO 3-Client Prototype Simulation ===");
  for (const p of report.phases) {
    const d = p.idleOnlyDelta ?? p.delta;
    console.log(
      `[PASS] ${p.phase.padEnd(38)} workerReq=${d.workerRequests} d1R=${d.d1Reads} d1W=${d.d1Writes} doWake=${d.doWakeups} autoPing=${d.autoRespondedPings} evict=${d.hibernationEvictions}`,
    );
  }
  console.log("--- Totals ---");
  console.log(JSON.stringify(report.totals, null, 2));
}
