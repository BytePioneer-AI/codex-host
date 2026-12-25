import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { createApnsGatewayHandler } from "./index.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const TEST_P8 = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const VALID_TOKEN = "a".repeat(64);

function makeEnv(overrides = {}) {
  return {
    APNS_KEY_P8: TEST_P8,
    APNS_KEY_ID: "TESTKEY123",
    APNS_TEAM_ID: "TEAMID1234",
    APNS_TOPIC: "ai.bytepioneer.codexhost.ios",
    APNS_ALLOW_SANDBOX: "true",
    ...overrides,
  };
}

function makeRequest(body, { method = "POST", path = "/v2/push/apns", headers = {} } = {}) {
  return new Request(`https://push.chost.dev${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.10",
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("GET /healthz reports configuration status without exposing secrets", async () => {
  const handler = createApnsGatewayHandler();
  const res = await handler(makeRequest(undefined, { method: "GET", path: "/healthz" }), makeEnv());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, configured: true });

  const unconfigured = await handler(
    makeRequest(undefined, { method: "GET", path: "/healthz" }),
    {},
  );
  assert.equal(unconfigured.status, 200);
  assert.deepEqual(await unconfigured.json(), { ok: true, configured: false });
});

test("POST /v2/push/apns signs a valid ES256 JWT and forwards alert and liveactivity pushes", async () => {
  const calls = [];
  const handler = createApnsGatewayHandler({
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response("", { status: 200, headers: { "apns-id": "apns-uuid-1" } });
    },
  });

  const res = await handler(
    makeRequest({
      deviceToken: VALID_TOKEN.toUpperCase(),
      environment: "production",
      pushType: "alert",
      collapseId: "session-1",
      priority: 10,
      payload: { aps: { alert: { title: "Needs approval" }, sound: "default" } },
    }),
    makeEnv(),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, apnsId: "apns-uuid-1" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.push.apple.com/3/device/${VALID_TOKEN}`);
  assert.equal(calls[0].init.headers.get("apns-topic"), "ai.bytepioneer.codexhost.ios");
  assert.equal(calls[0].init.headers.get("apns-push-type"), "alert");
  assert.equal(calls[0].init.headers.get("apns-collapse-id"), "session-1");

  const auth = calls[0].init.headers.get("authorization");
  assert.ok(auth.startsWith("bearer "));
  const jwt = auth.slice(7);
  const [hB64, cB64, sB64] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(hB64, "base64url").toString()), {
    alg: "ES256",
    kid: "TESTKEY123",
  });
  assert.deepEqual(JSON.parse(Buffer.from(cB64, "base64url").toString()), {
    iss: "TEAMID1234",
    iat: 1_700_000_000,
  });
  const verified = verify(
    "sha256",
    Buffer.from(`${hB64}.${cB64}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(sB64, "base64url"),
  );
  assert.equal(verified, true);

  const laRes = await handler(
    makeRequest({
      deviceToken: VALID_TOKEN,
      environment: "sandbox",
      pushType: "liveactivity",
      priority: 5,
      payload: { aps: { timestamp: 1700000000, event: "update", "content-state": { running: 1 } } },
    }),
    makeEnv(),
  );
  assert.equal(laRes.status, 200);
  assert.equal(calls[1].url, `https://api.sandbox.push.apple.com/3/device/${VALID_TOKEN}`);
  assert.equal(
    calls[1].init.headers.get("apns-topic"),
    "ai.bytepioneer.codexhost.ios.push-type.liveactivity",
  );
  assert.equal(calls[1].init.headers.get("apns-priority"), "5");
});

test("maps Apple 410 Unregistered to gone:true and rejects invalid inputs", async () => {
  const handler = createApnsGatewayHandler({
    fetchImpl: async () =>
      new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 }),
  });

  const goneRes = await handler(
    makeRequest({
      deviceToken: VALID_TOKEN,
      environment: "production",
      pushType: "alert",
      payload: { aps: { alert: "hi" } },
    }),
    makeEnv(),
  );
  assert.equal(goneRes.status, 410);
  assert.deepEqual(await goneRes.json(), { ok: false, gone: true, reason: "Unregistered" });

  const badToken = await handler(
    makeRequest({
      deviceToken: "not-hex",
      environment: "production",
      pushType: "alert",
      payload: { aps: { alert: "hi" } },
    }),
    makeEnv(),
  );
  assert.equal(badToken.status, 400);
  assert.deepEqual(await badToken.json(), { ok: false, reason: "invalid_device_token" });

  const longLiveActivityToken = await handler(
    makeRequest({
      deviceToken: "c".repeat(320),
      environment: "production",
      pushType: "liveactivity",
      payload: { aps: { event: "start" } },
    }),
    makeEnv(),
  );
  assert.equal(longLiveActivityToken.status, 410);

  const oversizedToken = await handler(
    makeRequest({
      deviceToken: "c".repeat(514),
      environment: "production",
      pushType: "liveactivity",
      payload: { aps: { event: "start" } },
    }),
    makeEnv(),
  );
  assert.equal(oversizedToken.status, 400);
  assert.deepEqual(await oversizedToken.json(), { ok: false, reason: "invalid_device_token" });

  const unconfigured = await handler(
    makeRequest({
      deviceToken: VALID_TOKEN,
      environment: "production",
      pushType: "alert",
      payload: { aps: { alert: "hi" } },
    }),
    {},
  );
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(await unconfigured.json(), { ok: false, reason: "apns_not_configured" });
});
