import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyEd25519Jwt } from "./crypto.mjs";
import { createAccountWorkerHandler } from "./index.mjs";
import { createLocalEnvironment, startLocalDevServer } from "./local-dev-server.mjs";

const PUB_KEY_A =
  "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PUB_KEY_B =
  "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PUB_KEY_C =
  "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC_ccccccccccccccccccccccccccccccccccccccccccc";

async function createTestHarness({ nowStart = 1_766_600_000_000 } = {}) {
  let nowMs = nowStart;
  const signingKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  const localEnv = createLocalEnvironment();
  const handler = createAccountWorkerHandler({
    signingKeyPair,
    now: () => nowMs,
  });

  const env = {
    DB: localEnv.DB,
    SYNC_BUCKET: localEnv.SYNC_BUCKET,
    ACCOUNT_ISSUER: "https://account.chost.dev",
    RELAY_AUDIENCE: "codexhost-relay-v2",
    ALLOW_DEV_AUTH: "true",
  };

  async function req(path, { method = "GET", body, headers = {}, token } = {}) {
    const reqHeaders = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      ...headers,
    });
    if (token) {
      reqHeaders.set("authorization", `Bearer ${token}`);
    }
    let encodedBody;
    if (body !== undefined) {
      if (typeof body === "string" || body instanceof Uint8Array) {
        encodedBody = body;
      } else {
        reqHeaders.set("content-type", "application/json");
        encodedBody = JSON.stringify(body);
      }
    }
    return handler(
      new Request(`https://account.chost.dev${path}`, {
        method,
        headers: reqHeaders,
        body: encodedBody,
      }),
      env,
    );
  }

  async function loginUser({ sub, email, displayName }) {
    const devRes = await req("/auth/dev/login", {
      method: "POST",
      body: { sub, email, displayName },
    });
    assert.equal(devRes.status, 200);
    const setCookie = devRes.headers.get("set-cookie") || "";
    const match = /(?:^|\s)chost_session=([^;]+)/.exec(setCookie);
    assert.ok(match);
    const cookie = `chost_session=${match[1]}`;

    const startRes = await req("/v1/device/start", {
      method: "POST",
      body: { clientKind: "desktop", clientName: `${displayName} Mac` },
    });
    assert.equal(startRes.status, 200);
    const { deviceCode, userCode } = await startRes.json();

    const pageRes = await req(`/device?user_code=${encodeURIComponent(userCode)}`, {
      headers: { cookie },
    });
    const html = await pageRes.text();
    const csrf = /name="csrf"\s+value="([^"]+)"/.exec(html)?.[1];
    assert.ok(csrf);

    const approveRes = await req("/device/approve", {
      method: "POST",
      headers: {
        cookie,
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

    const pollRes = await req("/v1/device/poll", {
      method: "POST",
      body: { deviceCode },
    });
    assert.equal(pollRes.status, 200);
    const data = await pollRes.json();
    assert.equal(data.status, "approved");
    return data;
  }

  return {
    env,
    localEnv,
    req,
    loginUser,
    advanceTime(ms) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
  };
}

test("All /v1/devices/* endpoints require valid Bearer accessToken", async () => {
  const harness = await createTestHarness();
  const routes = [
    ["GET", "/v1/devices"],
    ["PUT", "/v1/devices/heartbeat"],
    ["DELETE", "/v1/devices/dev-1"],
    ["POST", "/v1/devices/dev-1/revoke"],
    ["POST", "/v1/devices/dev-1/connect-ticket"],
    ["POST", "/v1/devices/pair-requests"],
    ["GET", "/v1/devices/pair-requests/incoming?deviceId=dev-1"],
    ["GET", "/v1/devices/pair-requests/req-1"],
    ["POST", "/v1/devices/pair-requests/req-1/hello"],
    ["POST", "/v1/devices/pair-requests/req-1/approve"],
    ["POST", "/v1/devices/pair-requests/req-1/finalize"],
    ["POST", "/v1/devices/pair-requests/req-1/reject"],
    ["DELETE", "/v1/devices/pair-requests/req-1"],
  ];

  for (const [method, path] of routes) {
    const res = await harness.req(path, { method });
    assert.equal(res.status, 401, `Expected 401 for ${method} ${path}`);
  }
});

test("Heartbeat registration keeps devices past 30 days and sorts by updated_at DESC, device_id ASC", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });

  // Device 1 heartbeats at t=0 (will become stale > 30 days later)
  const hb1 = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-stale",
      name: "Old Desktop",
      platform: "linux",
      appVersion: "0.58.0",
      relayHostId: "relay-stale",
      shareable: false,
    },
  });
  assert.equal(hb1.status, 200);
  assert.deepEqual(await hb1.json(), {
    serverTime: harness.getNow(),
    incomingRequests: [],
  });

  // Advance 29 days: still within 30-day window, offline (refresh accessToken after time jump)
  harness.advanceTime(29 * 86_400_000);
  const refreshed1 = await (
    await harness.req("/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: alice.refreshToken },
    })
  ).json();
  alice.accessToken = refreshed1.accessToken;
  alice.refreshToken = refreshed1.refreshToken;

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-offline", name: "Mac mini", platform: "darwin" },
  });

  // Advance 200 seconds: dev-offline is now offline (>150s), dev-stale is 29d+200s
  harness.advanceTime(200_000);
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-online-older",
      name: "MacBook Air",
      platform: "darwin",
      appVersion: "0.59.0",
    },
  });

  // Advance 50 seconds: dev-online-older is still online (50s <= 150s), dev-online-newer is fresher
  harness.advanceTime(50_000);
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-online-newer",
      name: "Workstation",
      platform: "win32",
      relayHostId: "relay-win",
      shareable: true,
    },
  });

  // Advance 2 more days so dev-stale is > 31 days old, while dev-offline is 2 days+250s old
  harness.advanceTime(2 * 86_400_000);
  const refreshed2 = await (
    await harness.req("/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: alice.refreshToken },
    })
  ).json();
  alice.accessToken = refreshed2.accessToken;
  alice.refreshToken = refreshed2.refreshToken;

  // Refresh dev-online-older and dev-online-newer
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-online-older", name: "MacBook Air", platform: "darwin" },
  });
  harness.advanceTime(10_000);
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-online-newer", name: "Workstation", platform: "win32" },
  });

  const listRes = await harness.req("/v1/devices", { token: alice.accessToken });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.serverTime, harness.getNow());
  assert.deepEqual(
    listJson.devices.map((d) => ({ deviceId: d.deviceId, online: d.online })),
    [
      { deviceId: "dev-online-newer", online: true },
      { deviceId: "dev-online-older", online: true },
      { deviceId: "dev-offline", online: false },
      { deviceId: "dev-stale", online: false },
    ],
  );
  assert.ok(
    listJson.devices.find((d) => d.deviceId === "dev-stale"),
    "Devices older than 30 days remain listed until removed or revoked",
  );

  // Boundary check: exactly 150_000ms -> online: true; 150_001ms -> online: false
  harness.advanceTime(150_000);
  const boundaryOn = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  assert.equal(boundaryOn.devices.find((d) => d.deviceId === "dev-online-newer").online, true);

  harness.advanceTime(1);
  const boundaryOff = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  assert.equal(boundaryOff.devices.find((d) => d.deviceId === "dev-online-newer").online, false);
});

test("Full E2EE pairing lifecycle: pending -> verifying -> approved -> completed -> DELETE", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-a", name: "MacBook Pro", platform: "darwin" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-b", name: "Linux Box", platform: "linux" },
  });

  // Create pair request A -> B
  const createRes = await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: alice.accessToken,
    body: {
      fromDeviceId: "dev-a",
      fromName: "MacBook Pro",
      fromPlatform: "darwin",
      toDeviceId: "dev-b",
      initiatorPubKey: PUB_KEY_A,
    },
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.status, "pending");
  assert.equal(created.initiatorPubKey, PUB_KEY_A);
  assert.equal(created.responderPubKey, null);
  assert.equal(created.responderCiphertext, null);
  assert.equal(created.initiatorCiphertext, null);
  assert.equal(created.initiatorShareUnavailable, false);
  assert.equal(created.expiresAt, harness.getNow() + 180_000);

  // Creating a second request from dev-a -> dev-b rejects the first one
  const createRes2 = await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: alice.accessToken,
    body: {
      fromDeviceId: "dev-a",
      fromName: "MacBook Pro",
      fromPlatform: "darwin",
      toDeviceId: "dev-b",
      initiatorPubKey: PUB_KEY_A,
    },
  });
  assert.equal(createRes2.status, 201);
  const req2 = await createRes2.json();

  const oldGet = await harness.req(`/v1/devices/pair-requests/${created.id}`, {
    token: alice.accessToken,
  });
  assert.equal((await oldGet.json()).status, "rejected");

  // Target device B receives req2 on heartbeat
  const hbB = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-b", name: "Linux Box", platform: "linux" },
  });
  const hbBJson = await hbB.json();
  assert.equal(hbBJson.incomingRequests.length, 1);
  assert.equal(hbBJson.incomingRequests[0].id, req2.id);

  // Responder sends hello (pending -> verifying)
  const helloRes = await harness.req(`/v1/devices/pair-requests/${req2.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_B },
  });
  assert.equal(helloRes.status, 200);
  const verifying = await helloRes.json();
  assert.equal(verifying.status, "verifying");
  assert.equal(verifying.responderPubKey, PUB_KEY_B);

  // Idempotent hello with same responderPubKey succeeds 200; different key fails 409
  const helloIdempotent = await harness.req(`/v1/devices/pair-requests/${req2.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_B },
  });
  assert.equal(helloIdempotent.status, 200);

  const helloConflict = await harness.req(`/v1/devices/pair-requests/${req2.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_C },
  });
  assert.equal(helloConflict.status, 409);

  // Responder approves with 16 KiB boundary ciphertext (16384 bytes allowed, 16385 rejected)
  const maxCipher = "a".repeat(16 * 1024);
  const tooBigCipher = "a".repeat(16 * 1024 + 1);
  const approveTooBig = await harness.req(`/v1/devices/pair-requests/${req2.id}/approve`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderCiphertext: tooBigCipher },
  });
  assert.equal(approveTooBig.status, 413);

  const approveRes = await harness.req(`/v1/devices/pair-requests/${req2.id}/approve`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderCiphertext: maxCipher },
  });
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.equal(approved.status, "approved");
  assert.equal(approved.responderCiphertext, maxCipher);

  // Initiator finalizes -> responder_ciphertext immediately cleared to NULL in DB and response
  const finalizeRes = await harness.req(`/v1/devices/pair-requests/${req2.id}/finalize`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-a", initiatorCiphertext: "enc-a-to-b-payload" },
  });
  assert.equal(finalizeRes.status, 200);
  const finalized = await finalizeRes.json();
  assert.equal(finalized.status, "completed");
  assert.equal(finalized.responderCiphertext, null);
  assert.equal(finalized.initiatorCiphertext, "enc-a-to-b-payload");
  assert.equal(finalized.initiatorShareUnavailable, false);

  const dbAfterFinalize = await harness.env.DB.prepare(
    "SELECT status, responder_ciphertext, initiator_ciphertext FROM device_pair_requests WHERE id = ?",
  )
    .bind(req2.id)
    .first();
  assert.equal(dbAfterFinalize.status, "completed");
  assert.equal(dbAfterFinalize.responder_ciphertext, null);
  assert.equal(dbAfterFinalize.initiator_ciphertext, "enc-a-to-b-payload");

  // Responder sees completed request in incoming, while heartbeat only includes pending/verifying
  const incomingRes = await harness.req("/v1/devices/pair-requests/incoming?deviceId=dev-b", {
    token: alice.accessToken,
  });
  assert.equal(incomingRes.status, 200);
  const incomingJson = await incomingRes.json();
  assert.equal(incomingJson.requests.length, 1);
  assert.equal(incomingJson.requests[0].status, "completed");

  const hbB2 = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-b", name: "Linux Box", platform: "linux" },
  });
  assert.equal((await hbB2.json()).incomingRequests.length, 0);

  // Responder deletes pair request after reverse introducePeer
  const delRes = await harness.req(`/v1/devices/pair-requests/${req2.id}`, {
    method: "DELETE",
    token: alice.accessToken,
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true });

  const dbAfterDelete = await harness.env.DB.prepare(
    "SELECT id FROM device_pair_requests WHERE id = ?",
  )
    .bind(req2.id)
    .first();
  assert.equal(dbAfterDelete, null);
});

test("initiatorShareUnavailable one-way degradation and reject clears all ciphertexts", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });

  for (const [deviceId, name] of [
    ["dev-a", "A"],
    ["dev-b", "B"],
  ]) {
    await harness.req("/v1/devices/heartbeat", {
      method: "PUT",
      token: alice.accessToken,
      body: { deviceId, name, platform: "darwin" },
    });
  }

  // Case 1: initiatorShareUnavailable: true
  const r1 = await (
    await harness.req("/v1/devices/pair-requests", {
      method: "POST",
      token: alice.accessToken,
      body: {
        fromDeviceId: "dev-a",
        fromName: "A",
        fromPlatform: "darwin",
        toDeviceId: "dev-b",
        initiatorPubKey: PUB_KEY_A,
      },
    })
  ).json();
  await harness.req(`/v1/devices/pair-requests/${r1.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_B },
  });
  await harness.req(`/v1/devices/pair-requests/${r1.id}/approve`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderCiphertext: "secret-b2a" },
  });

  // Invalid finalize payloads rejected with 400
  const emptyFinalize = await harness.req(`/v1/devices/pair-requests/${r1.id}/finalize`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-a" },
  });
  assert.equal(emptyFinalize.status, 400);

  const bothFinalize = await harness.req(`/v1/devices/pair-requests/${r1.id}/finalize`, {
    method: "POST",
    token: alice.accessToken,
    body: {
      deviceId: "dev-a",
      initiatorCiphertext: "should-not-both",
      initiatorShareUnavailable: true,
    },
  });
  assert.equal(bothFinalize.status, 400);

  const unavailFinalize = await harness.req(`/v1/devices/pair-requests/${r1.id}/finalize`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-a", initiatorShareUnavailable: true },
  });
  assert.equal(unavailFinalize.status, 200);
  const unavailView = await unavailFinalize.json();
  assert.equal(unavailView.status, "completed");
  assert.equal(unavailView.initiatorShareUnavailable, true);
  assert.equal(unavailView.initiatorCiphertext, null);
  assert.equal(unavailView.responderCiphertext, null);

  // Case 2: reject clears ciphertexts
  const r2 = await (
    await harness.req("/v1/devices/pair-requests", {
      method: "POST",
      token: alice.accessToken,
      body: {
        fromDeviceId: "dev-a",
        fromName: "A",
        fromPlatform: "darwin",
        toDeviceId: "dev-b",
        initiatorPubKey: PUB_KEY_A,
      },
    })
  ).json();
  await harness.req(`/v1/devices/pair-requests/${r2.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_B },
  });
  await harness.req(`/v1/devices/pair-requests/${r2.id}/approve`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderCiphertext: "secret-b2a-2" },
  });

  const rejectRes = await harness.req(`/v1/devices/pair-requests/${r2.id}/reject`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-a" },
  });
  assert.equal(rejectRes.status, 200);
  const rejected = await rejectRes.json();
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.responderCiphertext, null);
  assert.equal(rejected.initiatorCiphertext, null);

  const dbRow = await harness.env.DB.prepare(
    "SELECT status, responder_ciphertext, initiator_ciphertext FROM device_pair_requests WHERE id = ?",
  )
    .bind(r2.id)
    .first();
  assert.equal(dbRow.status, "rejected");
  assert.equal(dbRow.responder_ciphertext, null);
  assert.equal(dbRow.initiator_ciphertext, null);
});

test("TTL expiration returns expired without ciphertexts, rejects self-pair, and heartbeat purges expired rows", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-a", name: "A", platform: "darwin" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-b", name: "B", platform: "linux" },
  });

  // Self-pairing rejected with 400
  const selfPair = await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: alice.accessToken,
    body: {
      fromDeviceId: "dev-a",
      fromName: "A",
      fromPlatform: "darwin",
      toDeviceId: "dev-a",
      initiatorPubKey: PUB_KEY_A,
    },
  });
  assert.equal(selfPair.status, 400);

  // Invalid public key rejected with 400
  const badKey = await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: alice.accessToken,
    body: {
      fromDeviceId: "dev-a",
      fromName: "A",
      fromPlatform: "darwin",
      toDeviceId: "dev-b",
      initiatorPubKey: "not+valid/key==",
    },
  });
  assert.equal(badKey.status, 400);

  // Create request and expire it after 180s
  const req1 = await (
    await harness.req("/v1/devices/pair-requests", {
      method: "POST",
      token: alice.accessToken,
      body: {
        fromDeviceId: "dev-a",
        fromName: "A",
        fromPlatform: "darwin",
        toDeviceId: "dev-b",
        initiatorPubKey: PUB_KEY_A,
      },
    })
  ).json();

  harness.advanceTime(180_000);

  const getExpired = await harness.req(`/v1/devices/pair-requests/${req1.id}`, {
    token: alice.accessToken,
  });
  assert.equal(getExpired.status, 200);
  const expiredView = await getExpired.json();
  assert.equal(expiredView.status, "expired");
  assert.equal(expiredView.responderCiphertext, null);
  assert.equal(expiredView.initiatorCiphertext, null);

  const helloExpired = await harness.req(`/v1/devices/pair-requests/${req1.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_B },
  });
  assert.equal(helloExpired.status, 409);

  // Heartbeat after 300s grace purges expired row
  harness.advanceTime(300_000);
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "dev-b", name: "B", platform: "linux" },
  });
  const purged = await harness.env.DB.prepare("SELECT id FROM device_pair_requests WHERE id = ?")
    .bind(req1.id)
    .first();
  assert.equal(purged, null);
});

test("DELETE /v1/devices/:deviceId removes device and rejects its non-terminal requests", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });

  for (const deviceId of ["dev-a", "dev-b"]) {
    await harness.req("/v1/devices/heartbeat", {
      method: "PUT",
      token: alice.accessToken,
      body: { deviceId, name: deviceId, platform: "darwin" },
    });
  }

  const pairReq = await (
    await harness.req("/v1/devices/pair-requests", {
      method: "POST",
      token: alice.accessToken,
      body: {
        fromDeviceId: "dev-a",
        fromName: "dev-a",
        fromPlatform: "darwin",
        toDeviceId: "dev-b",
        initiatorPubKey: PUB_KEY_A,
      },
    })
  ).json();

  await harness.req(`/v1/devices/pair-requests/${pairReq.id}/hello`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderPubKey: PUB_KEY_B },
  });
  await harness.req(`/v1/devices/pair-requests/${pairReq.id}/approve`, {
    method: "POST",
    token: alice.accessToken,
    body: { deviceId: "dev-b", responderCiphertext: "secret-before-delete" },
  });

  const delDev = await harness.req("/v1/devices/dev-a", {
    method: "DELETE",
    token: alice.accessToken,
  });
  assert.equal(delDev.status, 200);
  assert.deepEqual(await delDev.json(), { ok: true });

  const listJson = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  assert.deepEqual(
    listJson.devices.map((d) => d.deviceId),
    ["dev-b"],
  );

  const afterDel = await (
    await harness.req(`/v1/devices/pair-requests/${pairReq.id}`, { token: alice.accessToken })
  ).json();
  assert.equal(afterDel.status, "rejected");
  assert.equal(afterDel.responderCiphertext, null);
});

test("Cross-account isolation returns 404 across all device & pair-request endpoints", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });
  const bob = await harness.loginUser({
    sub: "bob-sub",
    email: "bob@example.com",
    displayName: "Bob",
  });

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "alice-dev-1", name: "Alice 1", platform: "darwin" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "alice-dev-2", name: "Alice 2", platform: "linux" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: bob.accessToken,
    body: { deviceId: "bob-dev-1", name: "Bob 1", platform: "win32" },
  });

  // Bob cannot see Alice's devices
  const bobDevices = await (await harness.req("/v1/devices", { token: bob.accessToken })).json();
  assert.deepEqual(
    bobDevices.devices.map((d) => d.deviceId),
    ["bob-dev-1"],
  );

  // Bob cannot create pair request targeting Alice's device -> 404
  const crossCreate = await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: bob.accessToken,
    body: {
      fromDeviceId: "bob-dev-1",
      fromName: "Bob 1",
      fromPlatform: "win32",
      toDeviceId: "alice-dev-1",
      initiatorPubKey: PUB_KEY_B,
    },
  });
  assert.equal(crossCreate.status, 404);

  // Alice creates a valid pair request
  const aliceReq = await (
    await harness.req("/v1/devices/pair-requests", {
      method: "POST",
      token: alice.accessToken,
      body: {
        fromDeviceId: "alice-dev-1",
        fromName: "Alice 1",
        fromPlatform: "darwin",
        toDeviceId: "alice-dev-2",
        initiatorPubKey: PUB_KEY_A,
      },
    })
  ).json();

  // Bob gets 404 on GET / hello / approve / finalize / reject / DELETE for Alice's request
  assert.equal(
    (await harness.req(`/v1/devices/pair-requests/${aliceReq.id}`, { token: bob.accessToken }))
      .status,
    404,
  );
  assert.equal(
    (
      await harness.req(`/v1/devices/pair-requests/${aliceReq.id}/hello`, {
        method: "POST",
        token: bob.accessToken,
        body: { deviceId: "alice-dev-2", responderPubKey: PUB_KEY_B },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await harness.req(`/v1/devices/pair-requests/${aliceReq.id}/approve`, {
        method: "POST",
        token: bob.accessToken,
        body: { deviceId: "alice-dev-2", responderCiphertext: "stolen" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await harness.req(`/v1/devices/pair-requests/${aliceReq.id}/finalize`, {
        method: "POST",
        token: bob.accessToken,
        body: { deviceId: "alice-dev-1", initiatorCiphertext: "stolen" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await harness.req(`/v1/devices/pair-requests/${aliceReq.id}/reject`, {
        method: "POST",
        token: bob.accessToken,
        body: { deviceId: "alice-dev-1" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await harness.req(`/v1/devices/pair-requests/${aliceReq.id}`, {
        method: "DELETE",
        token: bob.accessToken,
      })
    ).status,
    404,
  );

  // Alice's request is completely untouched
  const aliceGet = await (
    await harness.req(`/v1/devices/pair-requests/${aliceReq.id}`, { token: alice.accessToken })
  ).json();
  assert.equal(aliceGet.status, "pending");
});

test("DELETE /v1/me cascades account_devices and device_pair_requests without affecting other users", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });
  const bob = await harness.loginUser({
    sub: "bob-sub",
    email: "bob@example.com",
    displayName: "Bob",
  });

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "alice-1", name: "Alice 1", platform: "darwin" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: { deviceId: "alice-2", name: "Alice 2", platform: "linux" },
  });
  await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: alice.accessToken,
    body: {
      fromDeviceId: "alice-1",
      fromName: "Alice 1",
      fromPlatform: "darwin",
      toDeviceId: "alice-2",
      initiatorPubKey: PUB_KEY_A,
    },
  });

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: bob.accessToken,
    body: { deviceId: "bob-1", name: "Bob 1", platform: "win32" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: bob.accessToken,
    body: { deviceId: "bob-2", name: "Bob 2", platform: "darwin" },
  });
  await harness.req("/v1/devices/pair-requests", {
    method: "POST",
    token: bob.accessToken,
    body: {
      fromDeviceId: "bob-1",
      fromName: "Bob 1",
      fromPlatform: "win32",
      toDeviceId: "bob-2",
      initiatorPubKey: PUB_KEY_B,
    },
  });

  // Delete Alice's account via DELETE /v1/me
  const delAlice = await harness.req("/v1/me", {
    method: "DELETE",
    token: alice.accessToken,
  });
  assert.equal(delAlice.status, 200);

  const aliceDevicesCount = await harness.env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM account_devices WHERE user_id = ?",
  )
    .bind(alice.user.id)
    .first("cnt");
  const alicePairCount = await harness.env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM device_pair_requests WHERE user_id = ?",
  )
    .bind(alice.user.id)
    .first("cnt");
  assert.equal(Number(aliceDevicesCount), 0);
  assert.equal(Number(alicePairCount), 0);

  // Bob's rows remain intact, and deleting Bob directly from users triggers ON DELETE CASCADE
  const bobDevicesBefore = await harness.env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM account_devices WHERE user_id = ?",
  )
    .bind(bob.user.id)
    .first("cnt");
  assert.equal(Number(bobDevicesBefore), 2);

  await harness.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(bob.user.id).run();
  const bobDevicesAfter = await harness.env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM account_devices WHERE user_id = ?",
  )
    .bind(bob.user.id)
    .first("cnt");
  const bobPairAfter = await harness.env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM device_pair_requests WHERE user_id = ?",
  )
    .bind(bob.user.id)
    .first("cnt");
  assert.equal(Number(bobDevicesAfter), 0);
  assert.equal(Number(bobPairAfter), 0);
});

test("startLocalDevServer loads 0002_device_pairing.sql and serves /v1/devices/* over HTTP", async () => {
  const server = await startLocalDevServer({ port: 0, allowDevAuth: true });
  try {
    const loginRes = await fetch(`${server.origin}/auth/dev/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "dev-p3@codexhost.local", displayName: "P3 Dev" }),
    });
    assert.equal(loginRes.status, 200);
    const cookieMatch = /(?:^|\s)chost_session=([^;]+)/.exec(
      loginRes.headers.get("set-cookie") || "",
    );
    assert.ok(cookieMatch);
    const cookie = `chost_session=${cookieMatch[1]}`;

    const startRes = await fetch(`${server.origin}/v1/device/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientKind: "web", clientName: "Dev Server" }),
    });
    const { deviceCode, userCode } = await startRes.json();
    const pageHtml = await (
      await fetch(`${server.origin}/device?user_code=${encodeURIComponent(userCode)}`, {
        headers: { cookie },
      })
    ).text();
    const csrf = /name="csrf"\s+value="([^"]+)"/.exec(pageHtml)?.[1];
    await fetch(`${server.origin}/device/approve`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user_code: userCode, csrf, action: "approve" }).toString(),
    });
    const { accessToken } = await (
      await fetch(`${server.origin}/v1/device/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode }),
      })
    ).json();

    const hbRes = await fetch(`${server.origin}/v1/devices/heartbeat`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ deviceId: "http-dev-1", name: "HTTP Node", platform: "darwin" }),
    });
    assert.equal(hbRes.status, 200);

    const listRes = await fetch(`${server.origin}/v1/devices`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.devices.length, 1);
    assert.equal(listJson.devices[0].deviceId, "http-dev-1");
    assert.equal(listJson.devices[0].online, true);
  } finally {
    await server.close();
  }
});

test("Heartbeat stores and validates shareFingerprint & reachability without leaking sessionId", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });

  // Invalid shareFingerprint (URL, too short, too long, non-string) and invalid reachability -> 400
  const invalidPayloads = [
    { shareFingerprint: "https://example.com/share?token=secret" },
    { shareFingerprint: "short7" },
    { shareFingerprint: "a".repeat(65) },
    { shareFingerprint: "bad+char/=" },
    { shareFingerprint: 12345678 },
    { reachability: "public" },
    { reachability: "" },
  ];
  for (const extra of invalidPayloads) {
    const badRes = await harness.req("/v1/devices/heartbeat", {
      method: "PUT",
      token: alice.accessToken,
      body: {
        deviceId: "dev-fp",
        name: "Mac",
        platform: "darwin",
        ...extra,
      },
    });
    assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(extra)}`);
    assert.equal((await badRes.json()).error, "invalid_device_payload");
  }

  // Valid shareFingerprint (8..64 chars) & reachability
  const okRes = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-fp",
      name: "Mac",
      platform: "darwin",
      shareFingerprint: "AbCdEf01_23-4567",
      reachability: "global",
    },
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal("sessionId" in okJson, false);
  assert.equal("session_id" in okJson, false);

  const list1 = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  assert.equal(list1.devices.length, 1);
  assert.equal(list1.devices[0].shareFingerprint, "AbCdEf01_23-4567");
  assert.equal(list1.devices[0].reachability, "global");
  assert.equal("sessionId" in list1.devices[0], false);
  assert.equal("session_id" in list1.devices[0], false);

  // Update to lan and null fingerprint
  const okUpdate = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-fp",
      name: "Mac",
      platform: "darwin",
      shareFingerprint: null,
      reachability: "lan",
    },
  });
  assert.equal(okUpdate.status, 200);

  const list2 = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  assert.equal(list2.devices[0].shareFingerprint, null);
  assert.equal(list2.devices[0].reachability, "lan");

  // Default reachability and shareFingerprint when omitted
  const okDefault = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-none",
      name: "Headless",
      platform: "linux",
      reachability: "none",
    },
  });
  assert.equal(okDefault.status, 200);
  const list3 = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  const noneDev = list3.devices.find((d) => d.deviceId === "dev-none");
  assert.equal(noneDev.shareFingerprint, null);
  assert.equal(noneDev.reachability, "none");
  assert.equal("sessionId" in noneDev, false);
  assert.equal("session_id" in noneDev, false);
});

test("POST /v1/devices/:deviceId/revoke immediately revokes target session without affecting caller or cross-account", async () => {
  const harness = await createTestHarness();
  const sessionA = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });
  const sessionB = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });
  const bob = await harness.loginUser({
    sub: "bob-sub",
    email: "bob@example.com",
    displayName: "Bob",
  });

  // Register device A with sessionA, device B with sessionB, and device C without session_id
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: sessionA.accessToken,
    body: { deviceId: "dev-a", name: "Machine A", platform: "darwin", reachability: "global" },
  });
  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: sessionB.accessToken,
    body: { deviceId: "dev-b", name: "Machine B", platform: "linux", reachability: "lan" },
  });
  await harness.env.DB.prepare(
    `INSERT INTO account_devices
      (user_id, device_id, name, platform, shareable, last_seen_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(sessionA.user.id, "dev-legacy", "Legacy", "win32", harness.getNow(), harness.getNow())
    .run();

  // Create a pending pair request between dev-a and dev-b
  const pairReq = await (
    await harness.req("/v1/devices/pair-requests", {
      method: "POST",
      token: sessionA.accessToken,
      body: {
        fromDeviceId: "dev-a",
        fromName: "Machine A",
        fromPlatform: "darwin",
        toDeviceId: "dev-b",
        initiatorPubKey: PUB_KEY_A,
      },
    })
  ).json();

  // Cross-account revoke returns 404 device_not_found and leaves dev-b untouched
  const crossRevoke = await harness.req("/v1/devices/dev-b/revoke", {
    method: "POST",
    token: bob.accessToken,
  });
  assert.equal(crossRevoke.status, 404);
  assert.deepEqual(await crossRevoke.json(), { ok: false, error: "device_not_found" });

  // Revoking non-existent device returns 404
  const missingRevoke = await harness.req("/v1/devices/dev-unknown/revoke", {
    method: "POST",
    token: sessionA.accessToken,
  });
  assert.equal(missingRevoke.status, 404);
  assert.deepEqual(await missingRevoke.json(), { ok: false, error: "device_not_found" });

  // Machine A revokes Machine B -> 200 { ok: true, revokedSession: true }
  const revokeB = await harness.req("/v1/devices/dev-b/revoke", {
    method: "POST",
    token: sessionA.accessToken,
  });
  assert.equal(revokeB.status, 200);
  assert.deepEqual(await revokeB.json(), { ok: true, revokedSession: true });

  // Machine B's existing accessToken is immediately rejected with 401 session_revoked
  const bMe = await harness.req("/v1/me", { token: sessionB.accessToken });
  assert.equal(bMe.status, 401);
  assert.deepEqual(await bMe.json(), { ok: false, error: "session_revoked" });

  const bList = await harness.req("/v1/devices", { token: sessionB.accessToken });
  assert.equal(bList.status, 401);
  assert.deepEqual(await bList.json(), { ok: false, error: "session_revoked" });

  // Machine B's refreshToken is also immediately rejected with 401
  const bRefresh = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: sessionB.refreshToken },
  });
  assert.equal(bRefresh.status, 401);
  assert.equal((await bRefresh.json()).error, "session_revoked");

  // Machine B disappears from GET /v1/devices and its pair request is rejected
  const aList = await (await harness.req("/v1/devices", { token: sessionA.accessToken })).json();
  assert.deepEqual(
    aList.devices.map((d) => d.deviceId),
    ["dev-a", "dev-legacy"],
  );
  const pairAfter = await (
    await harness.req(`/v1/devices/pair-requests/${pairReq.id}`, { token: sessionA.accessToken })
  ).json();
  assert.equal(pairAfter.status, "rejected");

  // Machine A's own session & refresh remain completely unaffected
  const aMe = await harness.req("/v1/me", { token: sessionA.accessToken });
  assert.equal(aMe.status, 200);
  const aRefresh = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: sessionA.refreshToken },
  });
  assert.equal(aRefresh.status, 200);
  const aRotated = await aRefresh.json();
  assert.ok(aRotated.accessToken);

  // Revoking a device without session_id returns revokedSession: false
  const revokeLegacy = await harness.req("/v1/devices/dev-legacy/revoke", {
    method: "POST",
    token: aRotated.accessToken,
  });
  assert.equal(revokeLegacy.status, 200);
  assert.deepEqual(await revokeLegacy.json(), { ok: true, revokedSession: false });
});

test("0007 connect entry columns persist and validate relayUrl, relayPin, directOrigin, and hostPublicKey", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });
  const validPin = "A".repeat(43);
  const validHostPubKey = Buffer.alloc(32, 7).toString("base64url");
  assert.equal(validHostPubKey.length, 43);

  const okRes = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "dev-entry-1",
      name: "Studio Mac",
      platform: "darwin",
      relayHostId: "abcdefghijklmnopqrstuvwx23",
      relayUrl: "https://relay.example.com/",
      relayPin: validPin,
      directOrigin: "http://192.168.1.42:19191/",
      hostPublicKey: validHostPubKey,
      shareable: true,
    },
  });
  assert.equal(okRes.status, 200);

  const list = await (await harness.req("/v1/devices", { token: alice.accessToken })).json();
  const dev = list.devices.find((d) => d.deviceId === "dev-entry-1");
  assert.equal(dev.relayUrl, "https://relay.example.com");
  assert.equal(dev.relayPin, validPin);
  assert.equal(dev.directOrigin, "http://192.168.1.42:19191");
  assert.equal(dev.hostPublicKey, validHostPubKey);

  // Invalid inputs must return 400 invalid_device_payload
  const invalidPayloads = [
    { relayUrl: "javascript:alert(1)" },
    { relayUrl: "https://user:pass@relay.example.com" },
    { relayPin: "too-short" },
    { directOrigin: "http://192.168.1.42:19191/extra/path" },
    { directOrigin: "ftp://192.168.1.42" },
    { hostPublicKey: "not-a-valid-32-byte-key" },
  ];
  for (const patch of invalidPayloads) {
    const badRes = await harness.req("/v1/devices/heartbeat", {
      method: "PUT",
      token: alice.accessToken,
      body: {
        deviceId: "dev-entry-bad",
        name: "Bad Box",
        platform: "linux",
        ...patch,
      },
    });
    assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(patch)}`);
    assert.deepEqual(await badRes.json(), { ok: false, error: "invalid_device_payload" });
  }
});

test("POST /v1/devices/:deviceId/connect-ticket signs 60s Ed25519 JWT and enforces ownership, CORS, and revocation", async () => {
  const harness = await createTestHarness();
  const alice = await harness.loginUser({
    sub: "alice-sub",
    email: "alice@example.com",
    displayName: "Alice",
  });
  const bob = await harness.loginUser({
    sub: "bob-sub",
    email: "bob@example.com",
    displayName: "Bob",
  });

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    token: alice.accessToken,
    body: {
      deviceId: "alice-mac",
      name: "Alice Mac",
      platform: "darwin",
      relayHostId: "abcdefghijklmnopqrstuvwx23",
      relayUrl: "https://ws.chost.dev",
      hostPublicKey: Buffer.alloc(32, 9).toString("base64url"),
    },
  });

  // CORS preflight for connect-ticket must succeed
  const preflight = await harness.req("/v1/devices/alice-mac/connect-ticket", {
    method: "OPTIONS",
    headers: {
      origin: "https://app.chost.dev",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.chost.dev");
  assert.ok((preflight.headers.get("access-control-allow-methods") || "").includes("POST"));

  // Cross-account request is rejected with 404 device_not_found
  const crossRes = await harness.req("/v1/devices/alice-mac/connect-ticket", {
    method: "POST",
    token: bob.accessToken,
    body: { clientDeviceId: "bob-phone", clientName: "Bob iPhone", clientPlatform: "ios" },
  });
  assert.equal(crossRes.status, 404);
  assert.deepEqual(await crossRes.json(), { ok: false, error: "device_not_found" });

  // Missing clientDeviceId -> 400
  const badBodyRes = await harness.req("/v1/devices/alice-mac/connect-ticket", {
    method: "POST",
    token: alice.accessToken,
    body: { clientName: "Missing ID" },
  });
  assert.equal(badBodyRes.status, 400);

  // Valid request -> 200 with Ed25519 JWT verifiable against /.well-known/jwks.json
  const ticketRes = await harness.req("/v1/devices/alice-mac/connect-ticket", {
    method: "POST",
    token: alice.accessToken,
    headers: { origin: "https://app.chost.dev" },
    body: {
      clientDeviceId: "alice-iphone",
      clientName: "Alice iPhone",
      clientPlatform: "ios",
    },
  });
  assert.equal(ticketRes.status, 200);
  assert.equal(ticketRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
  const ticketJson = await ticketRes.json();
  assert.equal(ticketJson.targetDeviceId, "alice-mac");
  const expectedIat = Math.floor(harness.getNow() / 1000);
  assert.equal(ticketJson.expiresAt, (expectedIat + 60) * 1000);

  const jwks = await (await harness.req("/.well-known/jwks.json")).json();
  const pubKey = await crypto.subtle.importKey("jwk", jwks.keys[0], { name: "Ed25519" }, false, [
    "verify",
  ]);
  const claims = await verifyEd25519Jwt(ticketJson.ticket, pubKey, {
    issuer: "https://account.chost.dev",
    audience: "codexhost-device-connect",
    nowMs: harness.getNow(),
  });
  assert.ok(claims);
  assert.equal(claims.iss, "https://account.chost.dev");
  assert.equal(claims.aud, "codexhost-device-connect");
  assert.equal(claims.sub, alice.user.id);
  assert.equal(typeof claims.sid, "string");
  assert.equal(claims.fromDid, "alice-iphone");
  assert.equal(claims.toDid, "alice-mac");
  assert.match(claims.jti, /^ctk_[0-9a-f]{16}$/);
  assert.equal(claims.iat, expectedIat);
  assert.equal(claims.exp, expectedIat + 60);

  // Ticket must NOT validate under accessToken or relayToken audiences
  const wrongAud = await verifyEd25519Jwt(ticketJson.ticket, pubKey, {
    issuer: "https://account.chost.dev",
    audience: "codexhost-account",
    nowMs: harness.getNow(),
  });
  assert.equal(wrongAud, null);

  // Expired after 60s
  const expired = await verifyEd25519Jwt(ticketJson.ticket, pubKey, {
    issuer: "https://account.chost.dev",
    audience: "codexhost-device-connect",
    nowMs: harness.getNow() + 60_000,
  });
  assert.equal(expired, null);
});
