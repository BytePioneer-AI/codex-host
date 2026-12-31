import assert from "node:assert/strict";
import { test } from "node:test";
import { createSigningKeyCache, verifyEd25519Jwt, verifyRs256JwtWithJwks } from "./crypto.mjs";
import { sanitizeNextPath } from "./http.mjs";
import { createAccountWorkerHandler } from "./index.mjs";
import { createLocalEnvironment, startLocalDevServer } from "./local-dev-server.mjs";
import { exchangeAppleCode, exchangeGitHubCode, exchangeGoogleCode } from "./oauth-providers.mjs";

async function createTestHarness({
  nowStart = 1_766_600_000_000,
  envOverrides = {},
  fetchImpl,
} = {}) {
  let nowMs = nowStart;
  const signingKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  const localEnv = createLocalEnvironment();
  const handler = createAccountWorkerHandler({
    signingKeyPair,
    now: () => nowMs,
    fetchImpl,
  });

  const env = {
    DB: localEnv.DB,
    SYNC_BUCKET: localEnv.SYNC_BUCKET,
    ACCOUNT_ISSUER: "https://account.chost.dev",
    RELAY_AUDIENCE: "codexhost-relay-v2",
    SYNC_QUOTA_BYTES: String(20 * 1024 * 1024),
    ALLOW_DEV_AUTH: "false",
    ...envOverrides,
  };

  async function req(path, { method = "GET", body, headers = {} } = {}) {
    const reqHeaders = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      ...headers,
    });
    let encodedBody;
    if (body !== undefined) {
      if (body instanceof Uint8Array) {
        encodedBody = body;
      } else if (typeof body === "string") {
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

  return {
    env,
    localEnv,
    signingKeyPair,
    req,
    advanceTime(ms) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
  };
}

function extractCookieValue(setCookieHeader, cookieName) {
  for (const part of setCookieHeader.split(",")) {
    const match = new RegExp(`(?:^|\\s)${cookieName}=([^;]+)`).exec(part);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

async function devLoginAndGetCookie(
  harness,
  { email = "alice@codexhost.local", displayName = "Alice" } = {},
) {
  const res = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email, displayName, sub: "alice-dev" },
  });
  assert.equal(res.status, 200);
  const cookieVal = extractCookieValue(res.headers.get("set-cookie") || "", "chost_session");
  assert.ok(cookieVal, "expected chost_session cookie");
  return `chost_session=${encodeURIComponent(cookieVal)}`;
}

async function completeDeviceCodeFlow(harness, cookieHeader) {
  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind: "desktop", clientName: "MacBook Pro" },
  });
  assert.equal(startRes.status, 200);
  const startData = await startRes.json();
  assert.match(startData.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(startData.verificationUri, "https://account.chost.dev/device");
  assert.ok(startData.verificationUriComplete.includes(encodeURIComponent(startData.userCode)));

  const poll1 = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: startData.deviceCode },
  });
  assert.equal(poll1.status, 200);
  assert.deepEqual(await poll1.json(), { status: "pending" });

  // Rapid second poll triggers slow_down
  const pollFast = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: startData.deviceCode },
  });
  assert.equal(pollFast.status, 200);
  const fastJson = await pollFast.json();
  assert.equal(fastJson.status, "slow_down");

  // Unauthenticated visit to valid /device?user_code=... skips the extra prompt and redirects straight to /login
  const unauthDeviceRes = await harness.req(
    `/device?user_code=${encodeURIComponent(startData.userCode)}`,
  );
  assert.equal(unauthDeviceRes.status, 302);
  const unauthLocation = unauthDeviceRes.headers.get("location") || "";
  assert.ok(unauthLocation.startsWith("/login?next="));
  assert.ok(unauthLocation.includes(encodeURIComponent(startData.userCode)));

  // Load device confirmation page with session cookie to read CSRF hidden token
  const pageRes = await harness.req(`/device?user_code=${encodeURIComponent(startData.userCode)}`, {
    headers: { cookie: cookieHeader },
  });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes(startData.userCode));
  assert.ok(html.includes("MacBook Pro"));
  const csrfMatch = /name="csrf"\s+value="([^"]+)"/.exec(html);
  assert.ok(csrfMatch, "expected csrf hidden input on /device");

  const approveBody = new URLSearchParams({
    user_code: startData.userCode,
    csrf: csrfMatch[1],
    action: "approve",
    lang: "en",
  }).toString();

  const approveRes = await harness.req("/device/approve", {
    method: "POST",
    headers: {
      cookie: cookieHeader,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: approveBody,
  });
  assert.equal(approveRes.status, 200);
  assert.ok((await approveRes.text()).includes("Device Authorized"));

  const pollApproved = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: startData.deviceCode },
  });
  assert.equal(pollApproved.status, 200);
  const approved = await pollApproved.json();
  assert.equal(approved.status, "approved");
  assert.ok(approved.accessToken);
  assert.ok(approved.refreshToken);
  assert.ok(approved.relayToken);
  assert.equal(approved.user.displayName, "Alice");

  // Subsequent poll on consumed deviceCode returns expired
  const pollAfter = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: startData.deviceCode },
  });
  assert.equal(pollAfter.status, 200);
  assert.deepEqual(await pollAfter.json(), { status: "expired" });

  return approved;
}

test("GET /health and GET /.well-known/jwks.json return valid metadata and Ed25519 JWK", async () => {
  const harness = await createTestHarness();
  const health = await harness.req("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true,
    service: "codexhost-account",
    version: "0.1.0",
  });

  const jwksRes = await harness.req("/.well-known/jwks.json");
  assert.equal(jwksRes.status, 200);
  const jwks = await jwksRes.json();
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0].kty, "OKP");
  assert.equal(jwks.keys[0].crv, "Ed25519");
  assert.equal(jwks.keys[0].alg, "EdDSA");
  assert.equal(jwks.keys[0].use, "sig");
  assert.ok(jwks.keys[0].kid);
  assert.ok(jwks.keys[0].x);
});

test("ALLOW_DEV_AUTH defaults to disabled and blocks /auth/dev/login and hides dev form", async () => {
  const harness = await createTestHarness();
  const devRes = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email: "dev@codexhost.local" },
  });
  assert.equal(devRes.status, 403);
  assert.deepEqual(await devRes.json(), { ok: false, error: "dev_auth_disabled" });

  const loginPage = await harness.req("/login?lang=zh");
  assert.equal(loginPage.status, 200);
  const html = await loginPage.text();
  assert.ok(html.includes("使用 GitHub 登录"));
  assert.equal(html.includes("/auth/dev/login"), false);
});

test("Device Code flow issues verifiable Ed25519 relayToken and refresh rotation revokes on replay", async () => {
  const harness = await createTestHarness({
    envOverrides: { ALLOW_DEV_AUTH: "true" },
  });
  const cookie = await devLoginAndGetCookie(harness);
  const tokens = await completeDeviceCodeFlow(harness, cookie);

  // Verify relayToken signature using JWKS public key
  const jwksRes = await harness.req("/.well-known/jwks.json");
  const { keys } = await jwksRes.json();
  const importedPub = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: keys[0].x },
    { name: "Ed25519" },
    false,
    ["verify"],
  );

  const relayClaims = await verifyEd25519Jwt(tokens.relayToken, importedPub, {
    issuer: "https://account.chost.dev",
    audience: "codexhost-relay-v2",
    kid: keys[0].kid,
    nowMs: harness.getNow(),
  });
  assert.ok(relayClaims);
  assert.equal(relayClaims.sub, tokens.user.id);
  assert.equal(relayClaims.tier, "free");

  // POST /v1/relay-token mints a fresh relayToken
  harness.advanceTime(2000);
  const rtRes = await harness.req("/v1/relay-token", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(rtRes.status, 200);
  const rtJson = await rtRes.json();
  assert.ok(rtJson.relayToken);
  assert.equal(typeof rtJson.expiresAt, "number");

  // Refresh rotation issues a new refreshToken
  const refresh1 = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: tokens.refreshToken },
  });
  assert.equal(refresh1.status, 200);
  const rotated = await refresh1.json();
  assert.notEqual(rotated.refreshToken, tokens.refreshToken);

  // Replaying the old refreshToken within the 20s grace window returns 409 without revoking the session
  harness.advanceTime(5_000);
  const replayInGrace = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: tokens.refreshToken },
  });
  assert.equal(replayInGrace.status, 409);
  assert.equal((await replayInGrace.json()).error, "refresh_already_rotated");

  // Replaying the old refreshToken after the 20s grace window revokes the entire session
  harness.advanceTime(16_000);
  const replay = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: tokens.refreshToken },
  });
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).error, "refresh_token_reused");

  // Even the newly rotated token is now rejected because the session was revoked
  const afterReplay = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: rotated.refreshToken },
  });
  assert.equal(afterReplay.status, 401);
});

test("Sync endpoints enforce key whitelist, ETag 304/412, quota limits, and DELETE /v1/me cascade", async () => {
  const harness = await createTestHarness({
    envOverrides: {
      ALLOW_DEV_AUTH: "true",
      SYNC_QUOTA_BYTES: "128",
    },
  });
  const cookie = await devLoginAndGetCookie(harness);
  const { accessToken, user } = await completeDeviceCodeFlow(harness, cookie);
  const authHeader = { authorization: `Bearer ${accessToken}` };

  // Reject invalid keys / path traversal
  for (const badKey of ["../secret.json", "v1/chats.json", "v1/avatars/nothex.png", ""]) {
    const res = await harness.req(`/v1/sync/object?key=${encodeURIComponent(badKey)}`, {
      method: "PUT",
      headers: authHeader,
      body: "{}",
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "invalid_sync_key");
  }

  // PUT v1/roles.json
  const putRes = await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: authHeader,
    body: '{"roles":["coder"]}',
  });
  assert.equal(putRes.status, 200);
  const putMeta = await putRes.json();
  assert.equal(putMeta.key, "v1/roles.json");
  assert.ok(putMeta.etag);

  // GET with If-None-Match -> 304
  const notModified = await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    headers: { ...authHeader, "if-none-match": putMeta.etag },
  });
  assert.equal(notModified.status, 304);

  // GET without If-None-Match -> 200 + ETag
  const getOk = await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    headers: authHeader,
  });
  assert.equal(getOk.status, 200);
  assert.equal(getOk.headers.get("etag"), putMeta.etag);
  assert.equal(await getOk.text(), '{"roles":["coder"]}');

  // PUT with stale If-Match -> 412
  const conflict = await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: { ...authHeader, "if-match": '"stale-etag"' },
    body: '{"roles":["reviewer"]}',
  });
  assert.equal(conflict.status, 412);

  // PUT valid avatar key within quota
  const avatarKey = `v1/avatars/${"a".repeat(64)}.png`;
  const avatarPut = await harness.req(`/v1/sync/object?key=${encodeURIComponent(avatarKey)}`, {
    method: "PUT",
    headers: authHeader,
    body: new Uint8Array([1, 2, 3, 4]),
  });
  assert.equal(avatarPut.status, 200);

  // PUT exceeding 128-byte quota -> 413
  const overQuota = await harness.req("/v1/sync/object?key=v1%2Fpreferences.json", {
    method: "PUT",
    headers: authHeader,
    body: "x".repeat(120),
  });
  assert.equal(overQuota.status, 413);
  assert.equal((await overQuota.json()).error, "quota_exceeded");

  // GET /v1/sync/list & GET /v1/me
  const listRes = await harness.req("/v1/sync/list", { headers: authHeader });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.objects.length, 2);
  assert.equal(listJson.quotaBytes, 128);

  const meRes = await harness.req("/v1/me", { headers: authHeader });
  assert.equal(meRes.status, 200);
  const meJson = await meRes.json();
  assert.equal(meJson.user.id, user.id);
  assert.deepEqual(meJson.user.providers, ["dev"]);
  assert.equal(meJson.syncUsage.usedBytes, listJson.usedBytes);

  // DELETE /v1/sync/object
  const delObjRes = await harness.req(`/v1/sync/object?key=${encodeURIComponent(avatarKey)}`, {
    method: "DELETE",
    headers: authHeader,
  });
  assert.equal(delObjRes.status, 200);
  assert.deepEqual(await delObjRes.json(), { deleted: true });

  // DELETE /v1/me cascades D1 + R2
  const delMe = await harness.req("/v1/me", { method: "DELETE", headers: authHeader });
  assert.equal(delMe.status, 200);
  assert.deepEqual(await delMe.json(), { deleted: true });

  const r2Remaining = await harness.env.SYNC_BUCKET.list({ prefix: `users/${user.id}/` });
  assert.equal(r2Remaining.objects.length, 0);

  const meAfterDelete = await harness.req("/v1/me", { headers: authHeader });
  assert.equal(meAfterDelete.status, 401);
});

test("Apple OAuth callback supports form_post and validates state cookie against CSRF", async () => {
  const { privateKey: applePriv, publicKey: applePub } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const applePubJwk = await crypto.subtle.exportKey("jwk", applePub);
  applePubJwk.kid = "apple-key-1";
  applePubJwk.use = "sig";
  applePubJwk.alg = "RS256";

  const appleEc = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const applePkcs8 = await crypto.subtle.exportKey("pkcs8", appleEc.privateKey);
  const applePem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(applePkcs8).toString("base64")}\n-----END PRIVATE KEY-----`;

  let capturedAppleNonce = "";
  const harness = await createTestHarness({
    envOverrides: {
      APPLE_CLIENT_ID: "dev.chost.account.web",
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_KEY_ID: "APPLEKEY1",
      APPLE_PRIVATE_KEY: applePem,
    },
    fetchImpl: async (url) => {
      if (url === "https://appleid.apple.com/auth/keys") {
        return new Response(JSON.stringify({ keys: [applePubJwk] }), { status: 200 });
      }
      if (url === "https://appleid.apple.com/auth/token") {
        const nowSec = Math.floor(harness.getNow() / 1000);
        const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: "apple-key-1" })).toString(
          "base64url",
        );
        const p = Buffer.from(
          JSON.stringify({
            iss: "https://appleid.apple.com",
            aud: "dev.chost.account.web",
            sub: "apple-user-42",
            email: "apple@example.com",
            nonce: capturedAppleNonce,
            iat: nowSec,
            exp: nowSec + 300,
          }),
        ).toString("base64url");
        const sig = await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          applePriv,
          new TextEncoder().encode(`${h}.${p}`),
        );
        const idToken = `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
        return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  const startRes = await harness.req("/auth/apple/start?next=/account");
  assert.equal(startRes.status, 302);
  const authUrl = new URL(startRes.headers.get("location"));
  assert.equal(authUrl.origin, "https://appleid.apple.com");
  assert.equal(authUrl.searchParams.get("response_mode"), "form_post");
  const state = authUrl.searchParams.get("state");
  capturedAppleNonce = authUrl.searchParams.get("nonce") || "";
  assert.ok(capturedAppleNonce);
  const setCookie = startRes.headers.get("set-cookie") || "";
  assert.ok(
    setCookie.includes("SameSite=None"),
    "Apple state cookie must support cross-site form_post",
  );
  const stateCookieVal = extractCookieValue(setCookie, "chost_oauth_state");
  assert.ok(stateCookieVal);

  // Missing state cookie -> rejected 400
  const csrfFail = await harness.req("/auth/apple/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "code-1", state }).toString(),
  });
  assert.equal(csrfFail.status, 400);

  // Valid form_post with matching state cookie -> 302 to /account with session cookie
  const okRes = await harness.req("/auth/apple/callback", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `chost_oauth_state=${encodeURIComponent(stateCookieVal)}`,
    },
    body: new URLSearchParams({
      code: "code-1",
      state,
      user: JSON.stringify({ name: { firstName: "Grace", lastName: "Hopper" } }),
    }).toString(),
  });
  assert.equal(okRes.status, 302);
  assert.equal(okRes.headers.get("location"), "/account");
  const sessionVal = extractCookieValue(okRes.headers.get("set-cookie") || "", "chost_session");
  assert.ok(sessionVal);

  // Verify /account redirects to official website account portal and /v1/web/account exposes apple provider
  const accountRedirect = await harness.req("/account", {
    headers: { cookie: `chost_session=${encodeURIComponent(sessionVal)}` },
  });
  assert.equal(accountRedirect.status, 302);
  assert.equal(accountRedirect.headers.get("location"), "https://chost.dev/en/account");

  const accountApiRes = await harness.req("/v1/web/account", {
    headers: {
      cookie: `chost_session=${encodeURIComponent(sessionVal)}`,
      origin: "https://chost.dev",
    },
  });
  assert.equal(accountApiRes.status, 200);
  const accountData = await accountApiRes.json();
  assert.equal(accountData.user.displayName, "Grace Hopper");
  assert.deepEqual(accountData.user.providers, ["apple"]);
});

test("sanitizeNextPath blocks normalized protocol-relative open redirects", () => {
  assert.equal(sanitizeNextPath("/account"), "/account");
  assert.equal(sanitizeNextPath("/device?user_code=ABCD-EFGH"), "/device?user_code=ABCD-EFGH");
  assert.equal(sanitizeNextPath("/.//evil.example"), "/account");
  assert.equal(sanitizeNextPath("/..//evil.example"), "/account");
  assert.equal(sanitizeNextPath("/.//evil.example/foo?a=1"), "/account");
  assert.equal(sanitizeNextPath("///evil.example"), "/account");
  assert.equal(sanitizeNextPath("//evil.example"), "/account");
  assert.equal(sanitizeNextPath("https://evil.example"), "/account");
  assert.equal(sanitizeNextPath("/\\evil.example"), "/account");
});

test("OAuth provider sub validation, Apple nonce/kid checks, and Ed25519 PEM cache fingerprint", async () => {
  await assert.rejects(
    () =>
      exchangeGitHubCode({
        code: "c",
        redirectUri: "https://account.chost.dev/auth/github/callback",
        config: { clientId: "id", clientSecret: "sec" },
        fetchImpl: async (url) => {
          if (url.includes("access_token")) {
            return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          }
          return new Response(JSON.stringify({ login: "missing-id" }), { status: 200 });
        },
      }),
    /GitHub user id missing/,
  );

  await assert.rejects(
    () =>
      exchangeGoogleCode({
        code: "c",
        codeVerifier: "v",
        redirectUri: "https://account.chost.dev/auth/google/callback",
        config: { clientId: "id", clientSecret: "sec" },
        fetchImpl: async (url) => {
          if (url.includes("token")) {
            return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          }
          return new Response(JSON.stringify({ sub: "   " }), { status: 200 });
        },
      }),
    /Google sub missing/,
  );

  const { privateKey: rsaPriv, publicKey: rsaPub } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const rsaJwk = await crypto.subtle.exportKey("jwk", rsaPub);
  rsaJwk.kid = "k1";
  const nowMs = 1_766_600_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  async function signAppleJwt(header, payload) {
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      rsaPriv,
      new TextEncoder().encode(`${h}.${p}`),
    );
    return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
  }

  // Missing kid rejected
  const noKidJwt = await signAppleJwt(
    { alg: "RS256" },
    { iss: "https://appleid.apple.com", aud: "cid", sub: "u1", exp: nowSec + 300 },
  );
  await assert.rejects(
    () =>
      verifyRs256JwtWithJwks(
        noKidJwt,
        { keys: [{ ...rsaJwk, kid: undefined }] },
        { issuer: "https://appleid.apple.com", audience: "cid", nowMs },
      ),
    /Missing Apple id_token kid/,
  );

  // Wrong nonce rejected
  const wrongNonceJwt = await signAppleJwt(
    { alg: "RS256", kid: "k1" },
    { iss: "https://appleid.apple.com", aud: "cid", sub: "u1", nonce: "wrong", exp: nowSec + 300 },
  );
  await assert.rejects(
    () =>
      exchangeAppleCode({
        code: "c",
        redirectUri: "https://account.chost.dev/auth/apple/callback",
        config: { clientId: "cid", staticSecret: "sec" },
        expectedNonce: "expected",
        nowMs,
        fetchImpl: async (url) => {
          if (url.includes("/auth/keys")) {
            return new Response(JSON.stringify({ keys: [rsaJwk] }), { status: 200 });
          }
          return new Response(JSON.stringify({ id_token: wrongNonceJwt }), { status: 200 });
        },
      }),
    /nonce mismatch/,
  );

  // Missing sub rejected even with valid nonce
  const missingSubJwt = await signAppleJwt(
    { alg: "RS256", kid: "k1" },
    { iss: "https://appleid.apple.com", aud: "cid", nonce: "expected", exp: nowSec + 300 },
  );
  await assert.rejects(
    () =>
      exchangeAppleCode({
        code: "c",
        redirectUri: "https://account.chost.dev/auth/apple/callback",
        config: { clientId: "cid", staticSecret: "sec" },
        expectedNonce: "expected",
        nowMs,
        fetchImpl: async (url) => {
          if (url.includes("/auth/keys")) {
            return new Response(JSON.stringify({ keys: [rsaJwk] }), { status: 200 });
          }
          return new Response(JSON.stringify({ id_token: missingSubJwt }), { status: 200 });
        },
      }),
    /Apple sub missing/,
  );

  // Two distinct Ed25519 PKCS8 PEM keys both end with PRIVATE KEY----- and must not collide in cache
  const kp1 = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const kp2 = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pem1 = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", kp1.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----`;
  const pem2 = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", kp2.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----`;
  const getKey = createSigningKeyCache();
  const info1 = await getKey({ JWT_PRIVATE_KEY_PEM: pem1 });
  const info2 = await getKey({ JWT_PRIVATE_KEY_PEM: pem2 });
  assert.notEqual(info1.publicJwk.x, info2.publicJwk.x);
  assert.notEqual(info1.kid, info2.kid);
});

test("Sync enforces per-object 2 MiB cap, 100-object cap, atomic If-Match, and post-write rollback", async () => {
  const harness = await createTestHarness({
    envOverrides: {
      ALLOW_DEV_AUTH: "true",
      SYNC_QUOTA_BYTES: String(20 * 1024 * 1024),
    },
  });
  const cookie = await devLoginAndGetCookie(harness);
  const { accessToken, user } = await completeDeviceCodeFlow(harness, cookie);
  const authHeader = { authorization: `Bearer ${accessToken}` };

  // Object > 2 MiB rejected with 413 object_too_large
  const tooBigJson = new Uint8Array(2 * 1024 * 1024 + 1);
  const tooBigRes = await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: authHeader,
    body: tooBigJson,
  });
  assert.equal(tooBigRes.status, 413);
  assert.equal((await tooBigRes.json()).error, "object_too_large");

  // Fill 100 objects via avatars, then 101st new object fails with 413 object_limit_exceeded
  let lastAvatarKey = "";
  for (let i = 0; i < 100; i += 1) {
    lastAvatarKey = `v1/avatars/${i.toString(16).padStart(64, "0")}.png`;
    const r = await harness.req(`/v1/sync/object?key=${encodeURIComponent(lastAvatarKey)}`, {
      method: "PUT",
      headers: authHeader,
      body: new Uint8Array([i & 0xff]),
    });
    assert.equal(r.status, 200);
  }
  const extraKey = `v1/avatars/${"f".repeat(64)}.png`;
  const overCountRes = await harness.req(`/v1/sync/object?key=${encodeURIComponent(extraKey)}`, {
    method: "PUT",
    headers: authHeader,
    body: new Uint8Array([9]),
  });
  assert.equal(overCountRes.status, 413);
  assert.equal((await overCountRes.json()).error, "object_limit_exceeded");

  // Overwriting an existing object at the cap still succeeds and atomic If-Match rejects stale ETag
  const overwriteRes = await harness.req(
    `/v1/sync/object?key=${encodeURIComponent(lastAvatarKey)}`,
    {
      method: "PUT",
      headers: authHeader,
      body: new Uint8Array([42]),
    },
  );
  assert.equal(overwriteRes.status, 200);
  const { etag } = await overwriteRes.json();

  const staleRes = await harness.req(`/v1/sync/object?key=${encodeURIComponent(lastAvatarKey)}`, {
    method: "PUT",
    headers: { ...authHeader, "if-match": '"stale"' },
    body: new Uint8Array([99]),
  });
  assert.equal(staleRes.status, 412);
  const afterStale = await harness.req(`/v1/sync/object?key=${encodeURIComponent(lastAvatarKey)}`, {
    headers: authHeader,
  });
  assert.deepEqual(new Uint8Array(await afterStale.arrayBuffer()), new Uint8Array([42]));

  // Simulate post-write concurrent quota breach for a new key -> deletes newly written R2 object
  const quotaHarness = await createTestHarness({
    envOverrides: {
      ALLOW_DEV_AUTH: "true",
      SYNC_QUOTA_BYTES: "100",
    },
  });
  const qCookie = await devLoginAndGetCookie(quotaHarness);
  const qAuth = await completeDeviceCodeFlow(quotaHarness, qCookie);
  const origPut = quotaHarness.env.SYNC_BUCKET.put.bind(quotaHarness.env.SYNC_BUCKET);
  quotaHarness.env.SYNC_BUCKET.put = async (...args) => {
    const out = await origPut(...args);
    await quotaHarness.env.DB.prepare(
      "INSERT INTO sync_metadata (user_id, object_key, etag, size_bytes, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(qAuth.user.id, "v1/preferences.json", '"concurrent"', 95, quotaHarness.getNow())
      .run();
    return out;
  };
  const raceRes = await quotaHarness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: { authorization: `Bearer ${qAuth.accessToken}` },
    body: "1234567890",
  });
  assert.equal(raceRes.status, 413);
  assert.equal((await raceRes.json()).error, "quota_exceeded");
  const rolledBack = await quotaHarness.env.SYNC_BUCKET.get(`users/${qAuth.user.id}/v1/roles.json`);
  assert.equal(rolledBack, null);
  assert.equal(
    await quotaHarness.env.DB.prepare(
      "SELECT object_key FROM sync_metadata WHERE user_id = ? AND object_key = ?",
    )
      .bind(qAuth.user.id, "v1/roles.json")
      .first(),
    null,
  );

  // Simulate post-write concurrent quota breach when OVERWRITING an existing key -> restores BOTH D1 metadata AND previous R2 bytes
  const overwriteHarness = await createTestHarness({
    envOverrides: {
      ALLOW_DEV_AUTH: "true",
      SYNC_QUOTA_BYTES: "100",
    },
  });
  const owCookie = await devLoginAndGetCookie(overwriteHarness);
  const owAuth = await completeDeviceCodeFlow(overwriteHarness, owCookie);
  const seedRes = await overwriteHarness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: { authorization: `Bearer ${owAuth.accessToken}` },
    body: '{"v":1}',
  });
  assert.equal(seedRes.status, 200);
  const seedMeta = await seedRes.json();

  const origOwPut = overwriteHarness.env.SYNC_BUCKET.put.bind(overwriteHarness.env.SYNC_BUCKET);
  let injectedRace = false;
  overwriteHarness.env.SYNC_BUCKET.put = async (...args) => {
    const out = await origOwPut(...args);
    if (!injectedRace) {
      injectedRace = true;
      await overwriteHarness.env.DB.prepare(
        "INSERT INTO sync_metadata (user_id, object_key, etag, size_bytes, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(
          owAuth.user.id,
          "v1/preferences.json",
          '"concurrent-ow"',
          90,
          overwriteHarness.getNow(),
        )
        .run();
    }
    return out;
  };

  const owRaceRes = await overwriteHarness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: { authorization: `Bearer ${owAuth.accessToken}` },
    body: '{"v":2,"pad":"1234567890"}',
  });
  assert.equal(owRaceRes.status, 413);
  const restoredGet = await overwriteHarness.req("/v1/sync/object?key=v1%2Froles.json", {
    headers: { authorization: `Bearer ${owAuth.accessToken}` },
  });
  assert.equal(restoredGet.status, 200);
  assert.equal(restoredGet.headers.get("etag"), seedMeta.etag);
  assert.equal(await restoredGet.text(), '{"v":1}');
  void user;
  void etag;
});

test("device/poll skips redundant interval writes and start/login clean expired rows in batches", async () => {
  const harness = await createTestHarness({
    envOverrides: { ALLOW_DEV_AUTH: "true" },
  });
  const cookie = await devLoginAndGetCookie(harness);

  // Seed an expired device_code and a long-expired + long-revoked refresh_session
  const now = harness.getNow();
  await harness.env.DB.prepare(
    `INSERT INTO device_codes
     (device_code_hash, user_code, client_kind, client_name, status, user_id, expires_at, interval_sec, created_at)
     VALUES ('expired-hash', 'ZZZZ-ZZZZ', 'desktop', 'Old', 'pending', NULL, ?, 5, ?)`,
  )
    .bind(now - 1000, now - 600_000)
    .run();

  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind: "desktop", clientName: "New" },
  });
  assert.equal(startRes.status, 200);
  const { deviceCode } = await startRes.json();

  // Expired device_code was cleaned during /v1/device/start
  assert.equal(
    await harness.env.DB.prepare(
      "SELECT device_code_hash FROM device_codes WHERE device_code_hash = 'expired-hash'",
    ).first(),
    null,
  );

  // Count D1 UPDATE device_codes SET interval_sec writes while polling past the 30s cap
  let intervalWrites = 0;
  const origPrepare = harness.env.DB.prepare.bind(harness.env.DB);
  harness.env.DB.prepare = (sql) => {
    if (sql.includes("UPDATE device_codes SET interval_sec")) {
      intervalWrites += 1;
    }
    return origPrepare(sql);
  };
  for (let i = 0; i < 10; i += 1) {
    await harness.req("/v1/device/poll", {
      method: "POST",
      body: { deviceCode },
    });
  }
  // 5 -> 10 -> 15 -> 20 -> 25 -> 30 (5 writes total, subsequent capped polls skip D1 write)
  assert.equal(intervalWrites, 5);

  // Seed long-expired refresh_session and ensure creating a new login session cleans it up
  const devUser = await harness.env.DB.prepare("SELECT id FROM users LIMIT 1").first();
  await harness.env.DB.prepare(
    `INSERT INTO refresh_sessions
     (id, user_id, token_hash, client_kind, client_name, expires_at, created_at, last_used_at)
     VALUES ('rs_old_expired', ?, 'old-hash-1', 'desktop', 'Old', ?, ?, ?)`,
  )
    .bind(devUser.id, now - 8 * 86_400_000, now - 10 * 86_400_000, now - 10 * 86_400_000)
    .run();

  await completeDeviceCodeFlow(harness, cookie);
  assert.equal(
    await harness.env.DB.prepare(
      "SELECT id FROM refresh_sessions WHERE id = 'rs_old_expired'",
    ).first(),
    null,
  );
});

test("startLocalDevServer serves HTTP health, JWKS, and full dev-login + account delete flow", async () => {
  const server = await startLocalDevServer({ port: 0, allowDevAuth: true });
  try {
    const health = await fetch(`${server.origin}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const jwksRes = await fetch(`${server.origin}/.well-known/jwks.json`);
    assert.equal(jwksRes.status, 200);
    const jwks = await jwksRes.json();
    assert.deepEqual(jwks.keys[0], server.publicJwk);

    const loginRes = await fetch(`${server.origin}/auth/dev/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "e2e@codexhost.local", displayName: "E2E User" }),
      redirect: "manual",
    });
    assert.equal(loginRes.status, 302);
    const cookieVal = extractCookieValue(loginRes.headers.get("set-cookie") || "", "chost_session");
    assert.ok(cookieVal);

    const webAccountRes = await fetch(`${server.origin}/v1/web/account`, {
      headers: {
        cookie: `chost_session=${encodeURIComponent(cookieVal)}`,
        origin: "https://chost.dev",
      },
    });
    assert.equal(webAccountRes.status, 200);
    const webAccount = await webAccountRes.json();
    assert.equal(webAccount.user.displayName, "E2E User");
    assert.ok(webAccount.csrfToken);

    const deleteRes = await fetch(`${server.origin}/v1/web/delete`, {
      method: "POST",
      headers: {
        cookie: `chost_session=${encodeURIComponent(cookieVal)}`,
        origin: "https://chost.dev",
        "x-csrf-token": webAccount.csrfToken,
      },
    });
    assert.equal(deleteRes.status, 200);
    assert.equal((await deleteRes.json()).deleted, true);
  } finally {
    await server.close();
  }
});

test("POST /v1/share-token issues a 15-minute Ed25519 JWT scoped to codexhost-artifacts-share", async () => {
  const harness = await createTestHarness({
    envOverrides: { ALLOW_DEV_AUTH: "true" },
  });
  const cookie = await devLoginAndGetCookie(harness);
  const tokens = await completeDeviceCodeFlow(harness, cookie);

  const shareRes = await harness.req("/v1/share-token", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(shareRes.status, 200);
  const body = await shareRes.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.shareToken, "string");

  const expectedIat = Math.floor(harness.getNow() / 1000);
  assert.equal(body.expiresAt, (expectedIat + 900) * 1000);

  const jwksRes = await harness.req("/.well-known/jwks.json");
  const { keys } = await jwksRes.json();
  const importedPub = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: keys[0].x },
    { name: "Ed25519" },
    false,
    ["verify"],
  );

  const claims = await verifyEd25519Jwt(body.shareToken, importedPub, {
    issuer: "https://account.chost.dev",
    audience: "codexhost-artifacts-share",
    kid: keys[0].kid,
    nowMs: harness.getNow(),
  });
  assert.ok(claims);
  assert.equal(claims.sub, tokens.user.id);
  assert.equal(typeof claims.sid, "string");
  assert.ok(claims.sid.length > 0);
  assert.equal(claims.exp - claims.iat, 900);
});

test("POST /v1/share-token rejects unauthenticated or invalid bearer tokens with 401", async () => {
  const harness = await createTestHarness();

  const missingRes = await harness.req("/v1/share-token", { method: "POST" });
  assert.equal(missingRes.status, 401);
  assert.deepEqual(await missingRes.json(), { ok: false, error: "unauthorized" });

  const invalidRes = await harness.req("/v1/share-token", {
    method: "POST",
    headers: { authorization: "Bearer not-a-valid-jwt" },
  });
  assert.equal(invalidRes.status, 401);
  assert.deepEqual(await invalidRes.json(), { ok: false, error: "unauthorized" });
});
