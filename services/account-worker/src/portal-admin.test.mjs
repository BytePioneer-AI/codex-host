import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccountWorkerHandler } from "./index.mjs";
import { createLocalEnvironment } from "./local-dev-server.mjs";

async function createHarness({ nowStart = 1_766_600_000_000, envOverrides = {} } = {}) {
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
    SYNC_QUOTA_BYTES: String(20 * 1024 * 1024),
    ALLOW_DEV_AUTH: "true",
    ...envOverrides,
  };

  async function req(path, { method = "GET", body, headers = {} } = {}) {
    const reqHeaders = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      ...headers,
    });
    let encodedBody;
    if (body !== undefined) {
      if (body instanceof Uint8Array || typeof body === "string") {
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
    req,
    advanceTime(ms) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
  };
}

function extractCookie(res, name) {
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") || ""];
  for (const header of cookies) {
    const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(header);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

async function devLogin(harness, { email, displayName, sub }) {
  const res = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email, displayName, sub },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  const cookieVal = extractCookie(res, "chost_session");
  assert.ok(cookieVal);
  return { user: data.user, cookie: `chost_session=${encodeURIComponent(cookieVal)}` };
}

async function issueDeviceTokens(harness, cookie, clientName = "MacBook Pro") {
  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind: "desktop", clientName },
  });
  const start = await startRes.json();
  const pageRes = await harness.req(`/device?user_code=${encodeURIComponent(start.userCode)}`, {
    headers: { cookie },
  });
  const html = await pageRes.text();
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(html)?.[1];
  assert.ok(csrf);
  const approveRes = await harness.req("/device/approve", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      user_code: start.userCode,
      csrf,
      action: "approve",
      lang: "zh",
    }).toString(),
  });
  assert.equal(approveRes.status, 200);
  const pollRes = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: start.deviceCode },
  });
  assert.equal(pollRes.status, 200);
  return pollRes.json();
}

function extractAdminCsrf(adminHtml) {
  const match = /"csrfToken":"([^"]+)"/.exec(adminHtml);
  return match ? match[1] : "";
}

test("/account redirects to chost.dev and /v1/web/* serves devices, sync modules, CORS, CSRF revoke, and logout-all", async () => {
  const harness = await createHarness();
  const alice = await devLogin(harness, {
    email: "alice@example.com",
    displayName: "Alice Chen",
    sub: "alice-sub",
  });
  harness.env.ADMIN_USER_IDS = alice.user.id;

  const tokens = await issueDeviceTokens(harness, alice.cookie, "Studio MacBook");
  const authHeader = { authorization: `Bearer ${tokens.accessToken}` };

  // Register device heartbeat and sync objects
  const hb = await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    headers: authHeader,
    body: {
      deviceId: "dev_mac_1",
      name: "Studio MacBook",
      platform: "darwin-arm64",
      appVersion: "0.18.2",
    },
  });
  assert.equal(hb.status, 200);

  const putRoles = await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: authHeader,
    body: '{"roles":[]}',
  });
  assert.equal(putRoles.status, 200);

  const putPrefs = await harness.req("/v1/sync/object?key=v1%2Fpreferences.json", {
    method: "PUT",
    headers: authHeader,
    body: '{"theme":"light"}',
  });
  assert.equal(putPrefs.status, 200);

  // /account and / redirect signed-in users directly to canonical website portal
  const pageZh = await harness.req("/account?lang=zh", { headers: { cookie: alice.cookie } });
  assert.equal(pageZh.status, 302);
  assert.equal(pageZh.headers.get("location"), "https://chost.dev/account");

  const pageEn = await harness.req("/account?lang=en", { headers: { cookie: alice.cookie } });
  assert.equal(pageEn.status, 302);
  assert.equal(pageEn.headers.get("location"), "https://chost.dev/en/account");

  const rootAnon = await harness.req("/");
  assert.equal(rootAnon.status, 302);
  assert.equal(rootAnon.headers.get("location"), "/login");

  const rootAuth = await harness.req("/?lang=zh", { headers: { cookie: alice.cookie } });
  assert.equal(rootAuth.status, 302);
  assert.equal(rootAuth.headers.get("location"), "https://chost.dev/account");

  // /v1/web/session & /v1/web/account enforce chost.dev CORS and expose real data
  const preflightOk = await harness.req("/v1/web/account", {
    method: "OPTIONS",
    headers: { origin: "https://chost.dev" },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get("access-control-allow-origin"), "https://chost.dev");
  assert.equal(preflightOk.headers.get("access-control-allow-credentials"), "true");

  const preflightEvil = await harness.req("/v1/web/account", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(preflightEvil.status, 403);

  const webAccRes = await harness.req("/v1/web/account", {
    headers: { cookie: alice.cookie, origin: "https://chost.dev" },
  });
  assert.equal(webAccRes.status, 200);
  assert.equal(webAccRes.headers.get("access-control-allow-origin"), "https://chost.dev");
  const webAcc = await webAccRes.json();
  assert.equal(webAcc.isAdmin, true);
  assert.equal(webAcc.devices[0].name, "Studio MacBook");
  assert.equal(webAcc.devices[0].appVersion, "0.18.2");
  assert.equal(webAcc.syncObjects.length, 2);

  // Non-admin user gets isAdmin: false
  const bob = await devLogin(harness, {
    email: "bob@example.com",
    displayName: "Bob",
    sub: "bob-sub",
  });
  const bobSession = await harness.req("/v1/web/session", {
    headers: { cookie: bob.cookie, origin: "https://chost.dev" },
  });
  assert.equal(bobSession.status, 200);
  const bobJson = await bobSession.json();
  assert.equal(bobJson.authenticated, true);
  assert.equal(bobJson.isAdmin, false);

  // Origin & CSRF checks on POST /v1/web/devices/revoke
  const badOrigin = await harness.req("/v1/web/devices/revoke", {
    method: "POST",
    headers: {
      cookie: alice.cookie,
      origin: "https://evil.example",
      "x-csrf-token": webAcc.csrfToken,
    },
    body: { deviceId: "dev_mac_1" },
  });
  assert.equal(badOrigin.status, 403);

  const badCsrf = await harness.req("/v1/web/devices/revoke", {
    method: "POST",
    headers: {
      cookie: alice.cookie,
      origin: "https://chost.dev",
      "x-csrf-token": "wrong-csrf",
    },
    body: { deviceId: "dev_mac_1" },
  });
  assert.equal(badCsrf.status, 403);

  // Valid CSRF revokes device + its refresh_session
  const goodRevoke = await harness.req("/v1/web/devices/revoke", {
    method: "POST",
    headers: {
      cookie: alice.cookie,
      origin: "https://chost.dev",
      "x-csrf-token": webAcc.csrfToken,
    },
    body: { deviceId: "dev_mac_1" },
  });
  assert.equal(goodRevoke.status, 200);
  assert.equal((await goodRevoke.json()).revokedSession, true);

  // Revoked device's Bearer token is immediately rejected
  const meAfterKick = await harness.req("/v1/me", { headers: authHeader });
  assert.equal(meAfterKick.status, 401);
  assert.equal((await meAfterKick.json()).error, "session_revoked");

  // Issue two sessions + an approved-but-unpolled device code + second browser cookie
  const aliceSecondBrowser = await devLogin(harness, {
    email: "alice@example.com",
    displayName: "Alice",
    sub: "alice-sub",
  });
  const tokens2 = await issueDeviceTokens(harness, alice.cookie, "Workstation");
  const tokens3 = await issueDeviceTokens(harness, alice.cookie, "Laptop");
  // Bearer-only /v1/auth/logout (without refreshToken) revokes ONLY the caller's session
  const singleLogout = await harness.req("/v1/auth/logout", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens3.accessToken}` },
    body: {},
  });
  assert.equal(singleLogout.status, 200);
  assert.equal(
    (await harness.req("/v1/me", { headers: { authorization: `Bearer ${tokens3.accessToken}` } }))
      .status,
    401,
  );
  assert.equal(
    (await harness.req("/v1/me", { headers: { authorization: `Bearer ${tokens2.accessToken}` } }))
      .status,
    200,
  );

  // Approve a device code BEFORE logout-all and verify logout-all prevents polling it afterward
  const pendingBeforeLogoutAll = await (
    await harness.req("/v1/device/start", {
      method: "POST",
      body: { clientKind: "desktop", clientName: "Unpolled Mac" },
    })
  ).json();
  const approvePage = await (
    await harness.req(`/device?user_code=${encodeURIComponent(pendingBeforeLogoutAll.userCode)}`, {
      headers: { cookie: alice.cookie },
    })
  ).text();
  const approveCsrf = /name="csrf"\s+value="([^"]+)"/.exec(approvePage)?.[1];
  assert.ok(approveCsrf);
  await harness.req("/device/approve", {
    method: "POST",
    headers: { cookie: alice.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      user_code: pendingBeforeLogoutAll.userCode,
      csrf: approveCsrf,
      action: "approve",
      lang: "en",
    }).toString(),
  });

  const logoutAllRes = await harness.req("/v1/web/logout-all", {
    method: "POST",
    headers: {
      cookie: alice.cookie,
      origin: "https://chost.dev",
      "x-csrf-token": webAcc.csrfToken,
    },
  });
  assert.equal(logoutAllRes.status, 200);
  const pollAfterLogoutAll = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: pendingBeforeLogoutAll.deviceCode },
  });
  assert.equal(pollAfterLogoutAll.status, 404);
  const meAfterLogoutAll = await harness.req("/v1/me", {
    headers: { authorization: `Bearer ${tokens2.accessToken}` },
  });
  assert.equal(meAfterLogoutAll.status, 401);
  const secondBrowserAfterLogoutAll = await harness.req("/v1/web/account", {
    headers: { cookie: aliceSecondBrowser.cookie, origin: "https://chost.dev" },
  });
  assert.equal(secondBrowserAfterLogoutAll.status, 401);
  // Signing in again after logout-all issues a cookie with the bumped session version
  const aliceReLogin = await devLogin(harness, {
    email: "alice@example.com",
    displayName: "Alice",
    sub: "alice-sub",
  });
  const reLoginAccount = await harness.req("/v1/web/account", {
    headers: { cookie: aliceReLogin.cookie, origin: "https://chost.dev" },
  });
  assert.equal(reLoginAccount.status, 200);
});

test("/admin hides behind 404 for non-admins without ADMIN_TOKEN, allows ADMIN_USER_IDS / ADMIN_EMAILS and ADMIN_TOKEN with CSRF", async () => {
  const harness = await createHarness();
  const alice = await devLogin(harness, {
    email: "Admin@Example.com",
    displayName: "Admin Alice",
    sub: "admin-alice",
  });
  const bob = await devLogin(harness, {
    email: "bob@example.com",
    displayName: "Regular Bob",
    sub: "reg-bob",
  });

  // Unauthenticated & non-admin without ADMIN_TOKEN -> 404 + noindex + no-store
  for (const path of ["/admin", "/v1/admin/overview", "/v1/admin/users"]) {
    const rAnon = await harness.req(path);
    assert.equal(rAnon.status, 404);
    assert.equal(rAnon.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(rAnon.headers.get("cache-control"), "no-store");

    const rBob = await harness.req(path, { headers: { cookie: bob.cookie } });
    assert.equal(rBob.status, 404);
  }

  // ADMIN_EMAILS case-insensitive match allows Alice directly
  harness.env.ADMIN_EMAILS = "admin@example.com";
  const adminPage = await harness.req("/admin", { headers: { cookie: alice.cookie } });
  assert.equal(adminPage.status, 200);
  assert.equal(adminPage.headers.get("x-robots-tag"), "noindex, nofollow");
  const adminHtml = await adminPage.text();
  assert.ok(adminHtml.includes("https://ext-stats.chost.dev/dashboard"));
  const csrf = extractAdminCsrf(adminHtml);
  assert.ok(csrf);

  // Write without Origin or CSRF fails with 403
  const noOrigin = await harness.req(`/v1/admin/users/${bob.user.id}`, {
    method: "PATCH",
    headers: { cookie: alice.cookie, "x-csrf-token": csrf },
    body: { tier: "pro" },
  });
  assert.equal(noOrigin.status, 403);

  const badCsrf = await harness.req(`/v1/admin/users/${bob.user.id}`, {
    method: "PATCH",
    headers: {
      cookie: alice.cookie,
      origin: "https://account.chost.dev",
      "x-csrf-token": "wrong",
    },
    body: { tier: "pro" },
  });
  assert.equal(badCsrf.status, 403);

  // ADMIN_TOKEN fallback login flow
  harness.env.ADMIN_TOKEN = "super-secret-admin-token";
  const loginScreen = await harness.req("/admin");
  assert.equal(loginScreen.status, 200);
  assert.ok((await loginScreen.text()).includes("ADMIN_TOKEN"));

  const badTokenRes = await harness.req("/v1/admin/auth", {
    method: "POST",
    headers: { origin: "https://account.chost.dev" },
    body: { token: "wrong" },
  });
  assert.equal(badTokenRes.status, 401);

  const okTokenRes = await harness.req("/v1/admin/auth", {
    method: "POST",
    headers: { origin: "https://account.chost.dev" },
    body: { token: "super-secret-admin-token" },
  });
  assert.equal(okTokenRes.status, 200);
  const okTokenJson = await okTokenRes.json();
  const adminCookieVal = extractCookie(okTokenRes, "chost_admin_session");
  assert.ok(adminCookieVal);
  assert.ok(okTokenJson.csrfToken);

  const ovWithToken = await harness.req("/v1/admin/overview", {
    headers: { cookie: `chost_admin_session=${encodeURIComponent(adminCookieVal)}` },
  });
  assert.equal(ovWithToken.status, 200);
  assert.equal((await ovWithToken.json()).totalUsers, 2);
});

test("/v1/admin/* supports search/filter/patch, kick device, clear sync without reading R2 content, ban/unban enforcement, and cascade delete", async () => {
  const harness = await createHarness();
  const admin = await devLogin(harness, {
    email: "ops@chost.dev",
    displayName: "Ops Admin",
    sub: "ops-1",
  });
  const target = await devLogin(harness, {
    email: "target@example.com",
    displayName: "Target User",
    sub: "target-1",
  });
  harness.env.ADMIN_USER_IDS = admin.user.id;

  // Bind github identity to target to test provider filter
  await harness.env.DB.prepare(
    "INSERT INTO oauth_identities (provider, provider_sub, user_id, email, created_at) VALUES ('github', 'gh-999', ?, ?, ?)",
  )
    .bind(target.user.id, "target@example.com", harness.getNow())
    .run();

  const targetTokens = await issueDeviceTokens(harness, target.cookie, "Target Laptop");
  const targetAuth = { authorization: `Bearer ${targetTokens.accessToken}` };

  await harness.req("/v1/devices/heartbeat", {
    method: "PUT",
    headers: targetAuth,
    body: {
      deviceId: "dev_target_1",
      name: "Target Laptop",
      platform: "darwin",
      appVersion: "1.0.0",
    },
  });
  await harness.req("/v1/sync/object?key=v1%2Froles.json", {
    method: "PUT",
    headers: targetAuth,
    body: '{"secret":"ciphertext-must-not-be-read"}',
  });

  const adminPage = await harness.req("/admin", { headers: { cookie: admin.cookie } });
  const csrf = extractAdminCsrf(await adminPage.text());
  const writeHeaders = {
    cookie: admin.cookie,
    origin: "https://account.chost.dev",
    "x-csrf-token": csrf,
  };

  // Search & filter
  const searchRes = await harness.req("/v1/admin/users?q=target&provider=github", {
    headers: { cookie: admin.cookie },
  });
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assert.equal(searchJson.total, 1);
  assert.equal(searchJson.items[0].id, target.user.id);
  assert.equal(searchJson.items[0].deviceCount, 1);
  assert.equal(searchJson.items[0].onlineDeviceCount, 1);

  // PATCH tier + adminNote
  const patchRes = await harness.req(`/v1/admin/users/${target.user.id}`, {
    method: "PATCH",
    headers: writeHeaders,
    body: { tier: "sponsor", adminNote: "Early GitHub sponsor" },
  });
  assert.equal(patchRes.status, 200);
  const tierFilter = await harness.req("/v1/admin/users?tier=sponsor", {
    headers: { cookie: admin.cookie },
  });
  assert.equal((await tierFilter.json()).total, 1);

  // GET user detail must NEVER call SYNC_BUCKET.get
  let r2GetCalls = 0;
  const origGet = harness.env.SYNC_BUCKET.get.bind(harness.env.SYNC_BUCKET);
  harness.env.SYNC_BUCKET.get = async (...args) => {
    r2GetCalls += 1;
    return origGet(...args);
  };
  const detailRes = await harness.req(`/v1/admin/users/${target.user.id}`, {
    headers: { cookie: admin.cookie },
  });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(r2GetCalls, 0, "admin detail must never read R2 object bodies");
  assert.equal(detail.user.tier, "sponsor");
  assert.equal(detail.user.adminNote, "Early GitHub sponsor");
  assert.equal(detail.devices.length, 1);
  assert.equal(detail.syncObjects.length, 1);
  harness.env.SYNC_BUCKET.get = origGet;

  // Kick single device
  const kickRes = await harness.req(
    `/v1/admin/users/${target.user.id}/devices/dev_target_1/revoke`,
    { method: "POST", headers: writeHeaders },
  );
  assert.equal(kickRes.status, 200);
  assert.equal((await harness.req("/v1/me", { headers: targetAuth })).status, 401);

  // Clear cloud sync
  const clearSyncRes = await harness.req(`/v1/admin/users/${target.user.id}/sync/clear`, {
    method: "POST",
    headers: writeHeaders,
  });
  assert.equal(clearSyncRes.status, 200);
  const remainingR2 = await harness.env.SYNC_BUCKET.list({ prefix: `users/${target.user.id}/` });
  assert.equal(remainingR2.objects.length, 0);

  // Issue fresh token + pending approved device code BEFORE banning to test all ban barriers
  const freshTokens = await issueDeviceTokens(harness, target.cookie, "Second Device");
  const startPending = await (
    await harness.req("/v1/device/start", {
      method: "POST",
      body: { clientKind: "cli", clientName: "CLI" },
    })
  ).json();
  const devPageHtml = await (
    await harness.req(`/device?user_code=${encodeURIComponent(startPending.userCode)}`, {
      headers: { cookie: target.cookie },
    })
  ).text();
  const devCsrf = /name="csrf"\s+value="([^"]+)"/.exec(devPageHtml)?.[1];
  await harness.req("/device/approve", {
    method: "POST",
    headers: { cookie: target.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      user_code: startPending.userCode,
      csrf: devCsrf,
      action: "approve",
      lang: "en",
    }).toString(),
  });

  // Cannot disable self
  const selfDisable = await harness.req(`/v1/admin/users/${admin.user.id}/disable`, {
    method: "POST",
    headers: writeHeaders,
  });
  assert.equal(selfDisable.status, 400);

  // Ban target user
  const banRes = await harness.req(`/v1/admin/users/${target.user.id}/disable`, {
    method: "POST",
    headers: writeHeaders,
  });
  assert.equal(banRes.status, 200);

  // Verify every surface blocks banned user with 403 account_disabled
  const meBanned = await harness.req("/v1/me", {
    headers: { authorization: `Bearer ${freshTokens.accessToken}` },
  });
  assert.equal(meBanned.status, 403);
  assert.equal((await meBanned.json()).error, "account_disabled");

  const refreshBanned = await harness.req("/v1/auth/refresh", {
    method: "POST",
    body: { refreshToken: freshTokens.refreshToken },
  });
  assert.equal(refreshBanned.status, 403);
  assert.equal((await refreshBanned.json()).error, "account_disabled");

  const pollBanned = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode: startPending.deviceCode },
  });
  assert.equal(pollBanned.status, 403);
  assert.equal((await pollBanned.json()).error, "account_disabled");

  const devLoginBanned = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email: "target@example.com", displayName: "Target User", sub: "target-1" },
  });
  assert.equal(devLoginBanned.status, 403);
  assert.equal((await devLoginBanned.json()).error, "account_disabled");

  const webAccountBanned = await harness.req("/account", {
    headers: { cookie: target.cookie },
  });
  assert.equal(webAccountBanned.status, 403);

  // Filter status=disabled shows target
  const disabledFilter = await harness.req("/v1/admin/users?status=disabled", {
    headers: { cookie: admin.cookie },
  });
  assert.equal((await disabledFilter.json()).total, 1);

  // Unban restores login
  const unbanRes = await harness.req(`/v1/admin/users/${target.user.id}/enable`, {
    method: "POST",
    headers: writeHeaders,
  });
  assert.equal(unbanRes.status, 200);
  const reLogin = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email: "target@example.com", displayName: "Target User", sub: "target-1" },
  });
  assert.equal(reLogin.status, 200);

  // DELETE requires confirm matching ID or email and blocks self-delete
  const selfDel = await harness.req(`/v1/admin/users/${admin.user.id}`, {
    method: "DELETE",
    headers: writeHeaders,
    body: { confirm: admin.user.id },
  });
  assert.equal(selfDel.status, 400);

  const badConfirm = await harness.req(`/v1/admin/users/${target.user.id}`, {
    method: "DELETE",
    headers: writeHeaders,
    body: { confirm: "wrong" },
  });
  assert.equal(badConfirm.status, 400);

  const delOk = await harness.req(`/v1/admin/users/${target.user.id}`, {
    method: "DELETE",
    headers: writeHeaders,
    body: { confirm: "target@example.com" },
  });
  assert.equal(delOk.status, 200);
  assert.equal(
    await harness.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(target.user.id).first(),
    null,
  );
});

test("Bearer & Device Code API CORS allows HTTPS and dev localhost without credentials, keeping /v1/web/* and /admin isolated", async () => {
  const prodHarness = await createHarness({ envOverrides: { ALLOW_DEV_AUTH: "false" } });
  const bearerPaths = [
    "/v1/device/start",
    "/v1/device/poll",
    "/v1/auth/refresh",
    "/v1/auth/logout",
    "/v1/me",
    "/v1/relay-token",
    "/v1/devices",
    "/v1/devices/pair-requests",
    "/v1/devices/pair-requests/req_123/finalize",
  ];

  // Preflight succeeds for official app.chost.dev and self-hosted HTTPS origins without credentials
  for (const path of bearerPaths) {
    for (const origin of ["https://app.chost.dev", "https://relay.my-homelab.example:8443"]) {
      const preflight = await prodHarness.req(path, {
        method: "OPTIONS",
        headers: { origin },
      });
      assert.equal(preflight.status, 204, `preflight ${path} for ${origin}`);
      assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
      assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
      assert.equal(preflight.headers.get("vary"), "Origin");
      assert.equal(
        preflight.headers.get("access-control-allow-methods"),
        "GET, POST, PUT, DELETE, OPTIONS",
      );
      assert.equal(
        preflight.headers.get("access-control-allow-headers"),
        "Authorization, Content-Type",
      );
    }

    // Disallowed HTTP origins (including localhost when ALLOW_DEV_AUTH !== "true") are rejected
    for (const badOrigin of [
      "http://localhost:8080",
      "http://127.0.0.1:4400",
      "http://evil.test",
    ]) {
      const preflight = await prodHarness.req(path, {
        method: "OPTIONS",
        headers: { origin: badOrigin },
      });
      assert.equal(preflight.status, 403, `preflight rejected ${path} for ${badOrigin}`);
      assert.equal(preflight.headers.get("access-control-allow-origin"), null);
      assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
      assert.equal(preflight.headers.get("vary"), "Origin");
    }
  }

  // Admin routes must NEVER open CORS
  for (const adminPath of ["/admin", "/v1/admin/overview", "/v1/admin/users"]) {
    const preflight = await prodHarness.req(adminPath, {
      method: "OPTIONS",
      headers: { origin: "https://app.chost.dev" },
    });
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);

    const getRes = await prodHarness.req(adminPath, {
      headers: { origin: "https://app.chost.dev" },
    });
    assert.equal(getRes.headers.get("access-control-allow-origin"), null);
  }

  // /v1/web/* retains strict chost.dev Cookie CORS (does NOT allow arbitrary HTTPS origins)
  const webReject = await prodHarness.req("/v1/web/session", {
    method: "OPTIONS",
    headers: { origin: "https://relay.my-homelab.example" },
  });
  assert.equal(webReject.status, 403);
  assert.equal(webReject.headers.get("access-control-allow-origin"), null);

  // Actual cross-origin requests on Bearer & Device Code endpoints echo Origin without credentials
  const devHarness = await createHarness({ envOverrides: { ALLOW_DEV_AUTH: "true" } });
  const alice = await devLogin(devHarness, {
    email: "cors-alice@example.com",
    displayName: "CORS Alice",
    sub: "cors-alice-sub",
  });
  const tokens = await issueDeviceTokens(devHarness, alice.cookie, "Desk Mac");

  for (const allowedOrigin of [
    "https://app.chost.dev",
    "https://self-hosted.example",
    "http://localhost:5173",
    "http://127.0.0.1:4400",
  ]) {
    const preflight = await devHarness.req("/v1/devices", {
      method: "OPTIONS",
      headers: { origin: allowedOrigin },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);

    const meRes = await devHarness.req("/v1/me", {
      headers: {
        origin: allowedOrigin,
        authorization: `Bearer ${tokens.accessToken}`,
      },
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal(meRes.headers.get("access-control-allow-credentials"), null);
    assert.equal(meRes.headers.get("vary"), "Origin");

    const devicesRes = await devHarness.req("/v1/devices", {
      headers: {
        origin: allowedOrigin,
        authorization: `Bearer ${tokens.accessToken}`,
      },
    });
    assert.equal(devicesRes.status, 200);
    assert.equal(devicesRes.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal(devicesRes.headers.get("access-control-allow-credentials"), null);
  }

  // Error responses (e.g. 401 unauthorized) also include CORS headers so browser JS can handle 401 refresh
  const unauthRes = await devHarness.req("/v1/devices", {
    headers: { origin: "https://app.chost.dev" },
  });
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
  assert.equal(unauthRes.headers.get("access-control-allow-credentials"), null);
  assert.equal(unauthRes.headers.get("vary"), "Origin");

  // Device start, refresh, and logout echo allowed origin and omit credentials
  const startRes = await devHarness.req("/v1/device/start", {
    method: "POST",
    headers: { origin: "https://app.chost.dev" },
    body: { clientKind: "web", clientName: "Mobile Safari" },
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
  assert.equal(startRes.headers.get("access-control-allow-credentials"), null);

  const refreshRes = await devHarness.req("/v1/auth/refresh", {
    method: "POST",
    headers: { origin: "https://app.chost.dev" },
    body: { refreshToken: tokens.refreshToken },
  });
  assert.equal(refreshRes.status, 200);
  assert.equal(refreshRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
  assert.equal(refreshRes.headers.get("access-control-allow-credentials"), null);
  const rotated = await refreshRes.json();

  const logoutRes = await devHarness.req("/v1/auth/logout", {
    method: "POST",
    headers: { origin: "https://app.chost.dev" },
    body: { refreshToken: rotated.refreshToken },
  });
  assert.equal(logoutRes.status, 200);
  assert.equal(logoutRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
  assert.equal(logoutRes.headers.get("access-control-allow-credentials"), null);

  // Disallowed origin on actual request does not receive ACAO
  const evilRes = await devHarness.req("/v1/device/start", {
    method: "POST",
    headers: { origin: "http://evil.example" },
    body: { clientKind: "web", clientName: "Evil" },
  });
  assert.equal(evilRes.status, 200);
  assert.equal(evilRes.headers.get("access-control-allow-origin"), null);
  assert.equal(evilRes.headers.get("access-control-allow-credentials"), null);
  assert.equal(evilRes.headers.get("vary"), "Origin");
});
