import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  SHARE_ADMIN_TOKEN_AUDIENCE,
  SHARE_COOKIE_NAME,
  SHARE_SCOPED_COOKIE_NAME,
  SHARE_TOKEN_AUDIENCE,
  base64UrlEncodeBytes,
  base64UrlEncodeString,
  hashAccessCode,
} from "./auth.mjs";
import { runCleanupCron } from "./cleanup-cron.mjs";
import { createArtifactsShareWorkerHandler } from "./index.mjs";

const MIGRATION_0001_SQL = readFileSync(
  resolve(import.meta.dirname, "../migrations/0001_init.sql"),
  "utf8",
);
const MIGRATION_0002_SQL = readFileSync(
  resolve(import.meta.dirname, "../migrations/0002_custom_subdomains.sql"),
  "utf8",
);
const MIGRATION_0003_SQL = readFileSync(
  resolve(import.meta.dirname, "../migrations/0003_admin_quotas.sql"),
  "utf8",
);

function createMockD1({ apply0003 = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_0001_SQL);
  sqlite.exec(MIGRATION_0002_SQL);
  if (apply0003) {
    sqlite.exec(MIGRATION_0003_SQL);
  }

  function wrapStatement(sql, params = []) {
    return {
      bind(...nextParams) {
        return wrapStatement(sql, nextParams);
      },
      async first(columnName) {
        const row = sqlite.prepare(sql).get(...params);
        if (!row) return null;
        if (columnName !== undefined) return row[columnName] ?? null;
        return { ...row };
      },
      async all() {
        const rows = sqlite.prepare(sql).all(...params);
        return { results: rows.map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...params);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      _sql: sql,
      _params: params,
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return wrapStatement(sql, []);
    },
    async batch(statements) {
      const results = [];
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        for (const stmt of statements) {
          const compiled = sqlite.prepare(stmt._sql);
          if (/^\s*select\b/i.test(stmt._sql)) {
            const rows = compiled.all(...stmt._params);
            results.push({
              results: rows.map((r) => ({ ...r })),
              success: true,
              meta: { changes: 0 },
            });
          } else {
            const info = compiled.run(...stmt._params);
            results.push({
              results: [],
              success: true,
              meta: {
                changes: Number(info.changes ?? 0),
                last_row_id: Number(info.lastInsertRowid ?? 0),
              },
            });
          }
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
  };
}

function createMockR2() {
  const store = new Map();
  return {
    store,
    async put(key, value, options = {}) {
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : new Uint8Array(
              value instanceof ArrayBuffer ? value : new TextEncoder().encode(String(value)),
            );
      store.set(key, { bytes, httpMetadata: options.httpMetadata || {} });
      return { key, size: bytes.byteLength };
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.httpMetadata,
        async arrayBuffer() {
          return entry.bytes.buffer.slice(
            entry.bytes.byteOffset,
            entry.bytes.byteOffset + entry.bytes.byteLength,
          );
        },
      };
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
    async list({ prefix = "" } = {}) {
      const objects = [];
      for (const [key, entry] of store.entries()) {
        if (key.startsWith(prefix)) {
          objects.push({ key, size: entry.bytes.byteLength });
        }
      }
      return { objects, truncated: false };
    },
  };
}

async function signTestJwt(claims, keyPair, kid = "test-kid-1") {
  const header = base64UrlEncodeString(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid }));
  const payload = base64UrlEncodeString(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    "Ed25519",
    keyPair.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

async function createTestHarness({
  nowStart = 1_770_000_000_000,
  envOverrides = {},
  apply0003 = true,
} = {}) {
  let nowMs = nowStart;
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const exportedPub = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwksPayload = {
    keys: [
      {
        kty: "OKP",
        crv: "Ed25519",
        alg: "EdDSA",
        use: "sig",
        kid: "test-kid-1",
        x: exportedPub.x,
      },
    ],
  };

  const db = createMockD1({ apply0003 });
  const bucket = createMockR2();
  const worker = createArtifactsShareWorkerHandler({
    now: () => nowMs,
    fetchImpl: async (url) => {
      if (String(url) === "https://account.chost.dev/.well-known/jwks.json") {
        return new Response(JSON.stringify(jwksPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const env = {
    SHARE_DB: db,
    SHARE_BUCKET: bucket,
    ACCOUNT_JWKS_URL: "https://account.chost.dev/.well-known/jwks.json",
    ACCOUNT_ISSUER: "https://account.chost.dev",
    SHARE_BASE_DOMAIN: "chost.page",
    SHARE_API_HOST: "share-api.chost.dev",
    SHARE_COOKIE_SECRET: "test-cookie-secret-at-least-32-bytes-long",
    ...envOverrides,
  };

  async function issueToken(userId, overrides = {}) {
    const iat = Math.floor(nowMs / 1000);
    return signTestJwt(
      {
        iss: "https://account.chost.dev",
        aud: SHARE_TOKEN_AUDIENCE,
        sub: userId,
        sid: `sess_${userId}`,
        iat,
        exp: iat + 900,
        ...overrides,
      },
      keyPair,
    );
  }

  async function issueAdminToken(adminId = "admin_root", overrides = {}) {
    const iat = Math.floor(nowMs / 1000);
    return signTestJwt(
      {
        iss: "https://account.chost.dev",
        aud: SHARE_ADMIN_TOKEN_AUDIENCE,
        sub: adminId,
        role: "admin",
        iat,
        exp: iat + 120,
        ...overrides,
      },
      keyPair,
    );
  }

  async function apiReq(path, { method = "GET", token, body } = {}) {
    const headers = new Headers();
    if (token) headers.set("authorization", `Bearer ${token}`);
    let encoded;
    if (body !== undefined) {
      headers.set("content-type", "application/json");
      encoded = JSON.stringify(body);
    }
    return worker.fetch(
      new Request(`https://share-api.chost.dev${path}`, { method, headers, body: encoded }),
      env,
    );
  }

  async function publicReq(slug, path = "/", { method = "GET", headers = {}, body } = {}) {
    const reqHeaders = new Headers({ "cf-connecting-ip": "198.51.100.7", ...headers });
    return worker.fetch(
      new Request(`https://${slug}.chost.page${path}`, { method, headers: reqHeaders, body }),
      env,
    );
  }

  return {
    worker,
    env,
    db,
    bucket,
    issueToken,
    issueAdminToken,
    apiReq,
    publicReq,
    advanceTime(ms) {
      nowMs += ms;
    },
    getNow() {
      return nowMs;
    },
  };
}

test("publishes public share, enforces security headers, supports HEAD, and updates in place on the same slug", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  const publishRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Architecture Spec",
      accessMode: "public",
      ttlDays: 30,
      files: [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          encoding: "utf8",
          content: "<!doctype html><h1>v1</h1><script src='/app.js'></script>",
        },
        {
          path: "app.js",
          mediaType: "application/javascript; charset=utf-8",
          encoding: "utf8",
          content: "console.log('v1');",
        },
      ],
    },
  });
  assert.equal(publishRes.status, 201);
  const published = await publishRes.json();
  assert.equal(published.ok, true);
  assert.match(published.slug, /^[2-9a-hjkmnp-z]{10}$/);
  assert.equal(published.shareUrl, `https://${published.slug}.chost.page/`);
  assert.equal(published.revision, 1);
  assert.equal(published.accessCode, undefined);

  // Public GET / serves HTML with mandatory no-store & CSP headers
  const pageRes = await h.publicReq(published.slug, "/");
  assert.equal(pageRes.status, 200);
  assert.equal(await pageRes.text(), "<!doctype html><h1>v1</h1><script src='/app.js'></script>");
  assert.equal(pageRes.headers.get("cache-control"), "no-store");
  assert.equal(pageRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
  assert.equal(pageRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(pageRes.headers.get("referrer-policy"), "no-referrer");
  const csp = pageRes.headers.get("content-security-policy") || "";
  assert.ok(csp.includes("worker-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("form-action 'none'"));
  assert.ok(csp.includes("connect-src 'none'"));

  // Sub-resource & HEAD also work with security headers
  const jsRes = await h.publicReq(published.slug, "/app.js");
  assert.equal(jsRes.status, 200);
  assert.equal(await jsRes.text(), "console.log('v1');");
  assert.equal(jsRes.headers.get("cache-control"), "no-store");

  const headRes = await h.publicReq(published.slug, "/app.js", { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), "");
  assert.equal(headRes.headers.get("cache-control"), "no-store");

  // Management API is NEVER exposed on visitor subdomain
  const isolatedApiRes = await h.publicReq(published.slug, "/v1/shares", {
    headers: { authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(isolatedApiRes.status, 404);

  // In-place update preserves slug & URL, bumps revision, and serves updated content
  const updateRes = await h.apiReq(`/v1/shares/${published.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: {
      title: "Architecture Spec v2",
      files: [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          encoding: "base64",
          content: Buffer.from("<!doctype html><h1>v2</h1>", "utf8").toString("base64"),
        },
      ],
    },
  });
  assert.equal(updateRes.status, 200);
  const updated = await updateRes.json();
  assert.equal(updated.slug, published.slug);
  assert.equal(updated.shareUrl, published.shareUrl);
  assert.equal(updated.revision, 2);

  const pageV2 = await h.publicReq(published.slug, "/");
  assert.equal(pageV2.status, 200);
  assert.equal(await pageV2.text(), "<!doctype html><h1>v2</h1>");
});

test("code-protected share gates content, unlocks via __Host-chost_share cookie, and invalidates on code reset & revoke", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  const publishRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Private Report",
      accessMode: "code",
      ttlDays: 7,
      files: [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          encoding: "utf8",
          content: "<h1>Top Secret Report</h1>",
        },
        {
          path: "chart.svg",
          mediaType: "image/svg+xml",
          encoding: "utf8",
          content: "<svg></svg>",
        },
      ],
    },
  });
  assert.equal(publishRes.status, 201);
  const published = await publishRes.json();
  assert.match(published.accessCode, /^[2-9a-hjkmnp-z]{4}$/);

  // Unauthenticated visitor gets clean no-script gate page on both / and sub-resource
  const lockedRoot = await h.publicReq(published.slug, "/");
  assert.equal(lockedRoot.status, 401);
  const gateHtml = await lockedRoot.text();
  assert.ok(gateHtml.includes("/__chost_unlock"));
  assert.equal(gateHtml.includes("Top Secret Report"), false);
  const gateCsp = lockedRoot.headers.get("content-security-policy") || "";
  assert.ok(gateCsp.includes("script-src 'none'"));
  assert.ok(gateCsp.includes("form-action 'self'"));

  const lockedAsset = await h.publicReq(published.slug, "/chart.svg");
  assert.equal(lockedAsset.status, 401);
  assert.equal((await lockedAsset.text()).includes("<svg>"), false);

  // Wrong code is rejected with 403
  const wrongRes = await h.publicReq(published.slug, "/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "WRNGCD", next: "/chart.svg" }).toString(),
  });
  assert.equal(wrongRes.status, 403);
  assert.equal(wrongRes.headers.get("set-cookie"), null);

  // Correct code (even lowercase with hyphen) sets __Host-chost_share cookie and 303 redirects
  const formattedCode = `${published.accessCode.slice(0, 3).toLowerCase()}-${published.accessCode.slice(3)}`;
  const unlockRes = await h.publicReq(published.slug, "/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: formattedCode, next: "/chart.svg" }).toString(),
  });
  assert.equal(unlockRes.status, 303);
  assert.equal(unlockRes.headers.get("location"), "/chart.svg");
  const setCookie = unlockRes.headers.get("set-cookie") || "";
  assert.ok(setCookie.startsWith(`${SHARE_COOKIE_NAME}=`));
  assert.ok(setCookie.includes("HttpOnly"));
  assert.ok(setCookie.includes("Secure"));
  assert.ok(setCookie.includes("SameSite=Lax"));
  assert.ok(setCookie.includes("Path=/"));

  const cookiePair = setCookie.split(";")[0];

  // Unlocked cookie grants access to both / and sub-resource
  const unlockedRoot = await h.publicReq(published.slug, "/", {
    headers: { cookie: cookiePair },
  });
  assert.equal(unlockedRoot.status, 200);
  assert.equal(await unlockedRoot.text(), "<h1>Top Secret Report</h1>");

  const unlockedSvg = await h.publicReq(published.slug, "/chart.svg", {
    headers: { cookie: cookiePair },
  });
  assert.equal(unlockedSvg.status, 200);
  assert.equal(await unlockedSvg.text(), "<svg></svg>");

  // Resetting access code increments auth_epoch and invalidates previous cookie immediately
  const resetRes = await h.apiReq(`/v1/shares/${published.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: { accessMode: "code", resetAccessCode: true },
  });
  assert.equal(resetRes.status, 200);
  const resetData = await resetRes.json();
  assert.ok(resetData.accessCode);
  assert.notEqual(resetData.accessCode, published.accessCode);

  const staleCookieRes = await h.publicReq(published.slug, "/", {
    headers: { cookie: cookiePair },
  });
  assert.equal(staleCookieRes.status, 401);

  // Revoking immediately returns 410 on both / and sub-resource
  const revokeRes = await h.apiReq(`/v1/shares/${published.slug}`, {
    method: "DELETE",
    token: aliceToken,
  });
  assert.equal(revokeRes.status, 200);

  const revokedRoot = await h.publicReq(published.slug, "/");
  assert.equal(revokedRoot.status, 410);
  const revokedAsset = await h.publicReq(published.slug, "/chart.svg");
  assert.equal(revokedAsset.status, 410);
});

test("enforces cross-account ownership isolation, JWT audience checks, and Cron R2 cleanup", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");
  const bobToken = await h.issueToken("user_bob");
  const wrongAudToken = await h.issueToken("user_alice", { aud: "codexhost-relay-v2" });

  // Wrong JWT audience is rejected
  const badAudRes = await h.apiReq("/v1/shares", { method: "GET", token: wrongAudToken });
  assert.equal(badAudRes.status, 401);

  // Alice creates a share and updates it once (creating r1 + r2 in R2)
  const createRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Alice Share",
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<p>r1</p>" },
      ],
    },
  });
  assert.equal(createRes.status, 201);
  const share1 = await createRes.json();

  const updateRes = await h.apiReq(`/v1/shares/${share1.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: {
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<p>r2</p>" },
      ],
    },
  });
  assert.equal(updateRes.status, 200);

  // Alice also creates a second share and revokes it
  const create2Res = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Alice Revoked",
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<p>bye</p>" },
      ],
    },
  });
  const share2 = await create2Res.json();
  await h.apiReq(`/v1/shares/${share2.slug}`, { method: "DELETE", token: aliceToken });

  // Bob cannot modify, delete, or list Alice's share
  const bobUpdate = await h.apiReq(`/v1/shares/${share1.slug}`, {
    method: "PUT",
    token: bobToken,
    body: { title: "Hijacked" },
  });
  assert.equal(bobUpdate.status, 404);

  const bobDelete = await h.apiReq(`/v1/shares/${share1.slug}`, {
    method: "DELETE",
    token: bobToken,
  });
  assert.equal(bobDelete.status, 404);

  const bobList = await h.apiReq("/v1/shares", { method: "GET", token: bobToken });
  assert.equal(bobList.status, 200);
  assert.deepEqual((await bobList.json()).shares, []);

  const aliceList = await h.apiReq("/v1/shares", { method: "GET", token: aliceToken });
  assert.equal(aliceList.status, 200);
  assert.equal((await aliceList.json()).shares.length, 1);

  const hasRevIndex = (slug, rev) =>
    [...h.bucket.store.keys()].some((key) =>
      new RegExp(`^shares/${slug}/r${rev}(?:-[^/]+)?/index\\.html$`).test(key),
    );

  // Before Cron: R2 has share1/r1, share1/r2, and share2/r1
  assert.equal(hasRevIndex(share1.slug, 1), true);
  assert.equal(hasRevIndex(share1.slug, 2), true);
  assert.equal(hasRevIndex(share2.slug, 1), true);

  // Run Cleanup Cron: removes share2/r1 and share1/r1, preserves active share1/r2
  const stats = await runCleanupCron({
    db: h.db,
    bucket: h.bucket,
    nowMs: h.getNow(),
  });
  assert.equal(stats.cleanedShares, 1);
  assert.equal(stats.cleanedOldRevisions, 1);
  assert.equal(stats.deletedObjects, 2);

  assert.equal(hasRevIndex(share1.slug, 1), false);
  assert.equal(hasRevIndex(share1.slug, 2), true);
  assert.equal(hasRevIndex(share2.slug, 1), false);
});

test("manages custom subdomains with reserved words, 1-subdomain default quota, cross-user isolation, and release guards", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");
  const bobToken = await h.issueToken("user_bob");

  // Initial profile
  const profile0Res = await h.apiReq("/v1/profile", { method: "GET", token: aliceToken });
  assert.equal(profile0Res.status, 200);
  const profile0 = await profile0Res.json();
  assert.deepEqual(profile0.subdomains, []);
  assert.equal(profile0.maxSubdomains, 1);
  assert.equal(profile0.activeShares, 0);
  assert.equal(profile0.baseDomain, "chost.page");

  // Reserved words and invalid labels are rejected
  for (const invalid of ["www", "admin", "codexhost", "xn--abc", "ab", "-bad", "bad-", "a_b"]) {
    const res = await h.apiReq("/v1/subdomains", {
      method: "POST",
      token: aliceToken,
      body: { subdomain: invalid },
    });
    assert.equal(res.status, 400, `expected 400 for ${invalid}`);
    assert.equal((await res.json()).error, "invalid_subdomain");
  }

  // Claim succeeds (201) and re-claim by same user is idempotent (200)
  const claim1 = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: aliceToken,
    body: { subdomain: "ChongWen" },
  });
  assert.equal(claim1.status, 201);
  assert.deepEqual((await claim1.json()).subdomains, ["chongwen"]);

  const reclaim1 = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: aliceToken,
    body: { subdomain: "chongwen" },
  });
  assert.equal(reclaim1.status, 200);
  assert.deepEqual((await reclaim1.json()).subdomains, ["chongwen"]);

  // Bob cannot squat Alice's claimed subdomain
  const bobSquat = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: bobToken,
    body: { subdomain: "chongwen" },
  });
  assert.equal(bobSquat.status, 409);
  assert.equal((await bobSquat.json()).error, "subdomain_taken");

  // Bob publishes a random share; Alice cannot claim Bob's active random slug as subdomain
  const bobRandRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: bobToken,
    body: {
      title: "Bob Random",
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<p>b</p>" },
      ],
    },
  });
  assert.equal(bobRandRes.status, 201);
  const bobRand = await bobRandRes.json();

  const aliceSquatSlug = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: aliceToken,
    body: { subdomain: bobRand.slug },
  });
  assert.equal(aliceSquatSlug.status, 409);
  assert.equal((await aliceSquatSlug.json()).error, "subdomain_taken");

  // Alice hits the default 1-subdomain limit on a second claim
  const second = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: aliceToken,
    body: { subdomain: "lab-two" },
  });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error, "too_many_subdomains");

  // Publish on chongwen blocks release until revoked
  const pubRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Active On Subdomain",
      customSubdomain: "chongwen",
      customPath: "demo",
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<p>hi</p>" },
      ],
    },
  });
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();

  // Bob cannot release Alice's subdomain
  const bobDel = await h.apiReq("/v1/subdomains/chongwen", { method: "DELETE", token: bobToken });
  assert.equal(bobDel.status, 404);

  // Alice cannot release while active share uses it
  const inUseDel = await h.apiReq("/v1/subdomains/chongwen", {
    method: "DELETE",
    token: aliceToken,
  });
  assert.equal(inUseDel.status, 409);
  assert.equal((await inUseDel.json()).error, "subdomain_in_use");

  // Revoke share, then release succeeds and frees subdomain for Bob
  assert.equal(
    (await h.apiReq(`/v1/shares/${pub.slug}`, { method: "DELETE", token: aliceToken })).status,
    200,
  );
  const releaseRes = await h.apiReq("/v1/subdomains/chongwen", {
    method: "DELETE",
    token: aliceToken,
  });
  assert.equal(releaseRes.status, 200);
  assert.deepEqual((await releaseRes.json()).subdomains, []);

  const bobClaimFreed = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: bobToken,
    body: { subdomain: "chongwen" },
  });
  assert.equal(bobClaimFreed.status, 201);
});

test("auto-claims subdomain on first publish, handles 301 trailing slash, relative assets, path conflicts, expiry reuse, and revoke release", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  // Seamless first publish auto-claims subdomain 'studio-alpha'
  const pub1Res = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Quota Calc",
      customSubdomain: "studio-alpha",
      customPath: "/quota-calc/",
      ttlDays: 7,
      files: [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          encoding: "utf8",
          content: "<script src='./app.js'></script><h1>Quota</h1>",
        },
        {
          path: "app.js",
          mediaType: "application/javascript; charset=utf-8",
          encoding: "utf8",
          content: "console.log('quota');",
        },
      ],
    },
  });
  assert.equal(pub1Res.status, 201);
  const pub1 = await pub1Res.json();
  assert.equal(pub1.customSubdomain, "studio-alpha");
  assert.equal(pub1.customPath, "quota-calc");
  assert.equal(pub1.shareUrl, "https://studio-alpha.chost.page/quota-calc/");

  // Subdomain was auto-claimed in profile
  const profile = await (
    await h.apiReq("/v1/profile", { method: "GET", token: aliceToken })
  ).json();
  assert.deepEqual(profile.subdomains, ["studio-alpha"]);
  assert.equal(profile.activeShares, 1);

  // Accessing without trailing slash returns 301 preserving query string
  const redirectRes = await h.publicReq("studio-alpha", "/quota-calc?tab=2");
  assert.equal(redirectRes.status, 301);
  assert.equal(redirectRes.headers.get("location"), "/quota-calc/?tab=2");

  // Accessing with trailing slash & relative asset resolves correctly
  const indexRes = await h.publicReq("studio-alpha", "/quota-calc/");
  assert.equal(indexRes.status, 200);
  assert.equal(await indexRes.text(), "<script src='./app.js'></script><h1>Quota</h1>");

  const assetRes = await h.publicReq("studio-alpha", "/quota-calc/app.js");
  assert.equal(assetRes.status, 200);
  assert.equal(await assetRes.text(), "console.log('quota');");

  // Internal random slug origin must NOT serve a custom-subdomain share
  const rawSlugRes = await h.publicReq(pub1.slug, "/");
  assert.equal(rawSlugRes.status, 404);

  // Claimed subdomain root with no root share returns clean 404 HTML
  const missingRootRes = await h.publicReq("studio-alpha", "/");
  assert.equal(missingRootRes.status, 404);
  assert.ok((await missingRootRes.text()).includes("Share not found"));

  // Duplicate custom path on same subdomain returns 409 custom_path_taken
  const dupRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Duplicate",
      customSubdomain: "studio-alpha",
      customPath: "quota-calc",
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<p>dup</p>" },
      ],
    },
  });
  assert.equal(dupRes.status, 409);
  assert.equal((await dupRes.json()).error, "custom_path_taken");

  // PUT without customSubdomain/customPath preserves existing route
  const updRes = await h.apiReq(`/v1/shares/${pub1.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: {
      files: [
        {
          path: "index.html",
          mediaType: "text/html",
          encoding: "utf8",
          content: "<h1>Quota v2</h1>",
        },
      ],
    },
  });
  assert.equal(updRes.status, 200);
  const upd = await updRes.json();
  assert.equal(upd.shareUrl, "https://studio-alpha.chost.page/quota-calc/");
  assert.equal(
    await (await h.publicReq("studio-alpha", "/quota-calc/")).text(),
    "<h1>Quota v2</h1>",
  );

  // Revoking frees the custom path for immediate reuse
  assert.equal(
    (await h.apiReq(`/v1/shares/${pub1.slug}`, { method: "DELETE", token: aliceToken })).status,
    200,
  );
  const reuseRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Quota Calc Reborn",
      customSubdomain: "studio-alpha",
      customPath: "quota-calc",
      ttlDays: 7,
      files: [
        {
          path: "index.html",
          mediaType: "text/html",
          encoding: "utf8",
          content: "<h1>Reborn</h1>",
        },
      ],
    },
  });
  assert.equal(reuseRes.status, 201);
  assert.equal(await (await h.publicReq("studio-alpha", "/quota-calc/")).text(), "<h1>Reborn</h1>");

  // After TTL expires, publishing on same path clears the expired row and succeeds
  h.advanceTime(8 * 86_400_000);
  const afterExpiryToken = await h.issueToken("user_alice");
  const reuseExpiredRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: afterExpiryToken,
    body: {
      title: "Quota Calc Fresh",
      customSubdomain: "studio-alpha",
      customPath: "quota-calc",
      ttlDays: 30,
      files: [
        { path: "index.html", mediaType: "text/html", encoding: "utf8", content: "<h1>Fresh</h1>" },
      ],
    },
  });
  assert.equal(reuseExpiredRes.status, 201);
  assert.equal(await (await h.publicReq("studio-alpha", "/quota-calc/")).text(), "<h1>Fresh</h1>");
});

test("isolates access-code cookies across sibling paths and root on the same custom subdomain", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  const rootShare = await (
    await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Root Secret",
        accessMode: "code",
        customSubdomain: "acme-docs",
        customPath: "",
        files: [
          {
            path: "index.html",
            mediaType: "text/html",
            encoding: "utf8",
            content: "<h1>Root</h1>",
          },
        ],
      },
    })
  ).json();

  const alphaShare = await (
    await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Alpha Secret",
        accessMode: "code",
        customSubdomain: "acme-docs",
        customPath: "alpha",
        files: [
          {
            path: "index.html",
            mediaType: "text/html",
            encoding: "utf8",
            content: "<h1>Alpha</h1>",
          },
          {
            path: "data.json",
            mediaType: "application/json",
            encoding: "utf8",
            content: '{"ok":"alpha"}',
          },
        ],
      },
    })
  ).json();

  const betaShare = await (
    await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Beta Secret",
        accessMode: "code",
        customSubdomain: "acme-docs",
        customPath: "beta",
        files: [
          {
            path: "index.html",
            mediaType: "text/html",
            encoding: "utf8",
            content: "<h1>Beta</h1>",
          },
        ],
      },
    })
  ).json();

  // Gate pages point to path-scoped unlock endpoints
  const alphaGate = await h.publicReq("acme-docs", "/alpha/");
  assert.equal(alphaGate.status, 401);
  assert.ok((await alphaGate.text()).includes('action="/alpha/__chost_unlock"'));

  const rootGate = await h.publicReq("acme-docs", "/");
  assert.equal(rootGate.status, 401);
  assert.ok((await rootGate.text()).includes('action="/__chost_unlock"'));

  // Unlock /alpha/ -> __Secure-chost_share scoped to Path=/alpha/
  const alphaUnlock = await h.publicReq("acme-docs", "/alpha/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: alphaShare.accessCode, next: "/alpha/" }).toString(),
  });
  assert.equal(alphaUnlock.status, 303);
  assert.equal(alphaUnlock.headers.get("location"), "/alpha/");
  const alphaSetCookie = alphaUnlock.headers.get("set-cookie") || "";
  assert.ok(alphaSetCookie.startsWith(`${SHARE_SCOPED_COOKIE_NAME}=`));
  assert.ok(alphaSetCookie.includes("Path=/alpha/;"));
  assert.ok(alphaSetCookie.includes("HttpOnly"));
  assert.ok(alphaSetCookie.includes("Secure"));
  assert.ok(alphaSetCookie.includes("SameSite=Lax"));
  const alphaCookiePair = alphaSetCookie.split(";")[0];

  // Unlock root / -> __Host-chost_share scoped to Path=/
  const rootUnlock = await h.publicReq("acme-docs", "/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: rootShare.accessCode, next: "/" }).toString(),
  });
  assert.equal(rootUnlock.status, 303);
  const rootSetCookie = rootUnlock.headers.get("set-cookie") || "";
  assert.ok(rootSetCookie.startsWith(`${SHARE_COOKIE_NAME}=`));
  assert.ok(rootSetCookie.includes("Path=/;"));
  const rootCookiePair = rootSetCookie.split(";")[0];

  // Alpha cookie unlocks /alpha/ and /alpha/data.json
  assert.equal(
    (await h.publicReq("acme-docs", "/alpha/", { headers: { cookie: alphaCookiePair } })).status,
    200,
  );
  assert.equal(
    await (
      await h.publicReq("acme-docs", "/alpha/data.json", { headers: { cookie: alphaCookiePair } })
    ).text(),
    '{"ok":"alpha"}',
  );

  // Alpha cookie NEVER unlocks /beta/ or / even if manually replayed in Cookie header
  assert.equal(
    (await h.publicReq("acme-docs", "/beta/", { headers: { cookie: alphaCookiePair } })).status,
    401,
  );
  assert.equal(
    (await h.publicReq("acme-docs", "/", { headers: { cookie: alphaCookiePair } })).status,
    401,
  );

  // Root __Host- cookie unlocks / but NEVER unlocks /alpha/ or /beta/
  assert.equal(
    (await h.publicReq("acme-docs", "/", { headers: { cookie: rootCookiePair } })).status,
    200,
  );
  assert.equal(
    (await h.publicReq("acme-docs", "/alpha/", { headers: { cookie: rootCookiePair } })).status,
    401,
  );
  assert.equal(
    (await h.publicReq("acme-docs", "/beta/", { headers: { cookie: rootCookiePair } })).status,
    401,
  );

  // Beta unlocks independently with its own access code
  const betaUnlock = await h.publicReq("acme-docs", "/beta/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: betaShare.accessCode, next: "/beta/" }).toString(),
  });
  assert.equal(betaUnlock.status, 303);
  const betaCookiePair = (betaUnlock.headers.get("set-cookie") || "").split(";")[0];
  assert.equal(
    await (
      await h.publicReq("acme-docs", "/beta/", {
        headers: { cookie: `${alphaCookiePair}; ${betaCookiePair}` },
      })
    ).text(),
    "<h1>Beta</h1>",
  );
});

test("enforces atomic quota, expired reactivation limits, concurrent PUT isolation, cleanup-vs-renewal safety, and subdomain release-vs-publish isolation", async () => {
  const base64 = (text) => Buffer.from(text, "utf8").toString("base64");
  // 1. Atomic POST quota under concurrency (SHARE_ACCOUNT_MAX_SHARES = 1)
  {
    const h = await createTestHarness({ envOverrides: { SHARE_ACCOUNT_MAX_SHARES: "1" } });
    const aliceToken = await h.issueToken("user_alice");
    const origPut = h.bucket.put.bind(h.bucket);
    let releaseFirst;
    const firstReady = new Promise((r) => {
      releaseFirst = r;
    });
    let putCount = 0;
    h.bucket.put = async (...args) => {
      putCount += 1;
      if (putCount === 1) await firstReady;
      return origPut(...args);
    };
    const p1 = h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "First",
        accessMode: "public",
        ttlDays: 7,
        files: [{ path: "index.html", mediaType: "text/html", content: base64("<h1>1</h1>") }],
      },
    });
    const p2 = h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Second",
        accessMode: "public",
        ttlDays: 7,
        files: [{ path: "index.html", mediaType: "text/html", content: base64("<h1>2</h1>") }],
      },
    });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(
      [r1.status, r2.status].sort((a, b) => a - b),
      [201, 429],
    );
    const active = await h.apiReq("/v1/shares", { method: "GET", token: aliceToken });
    assert.equal((await active.json()).shares.length, 1);
  }

  // 2. Expired share reactivation enforces both count and byte quotas (even without files)
  {
    const h = await createTestHarness({
      envOverrides: { SHARE_ACCOUNT_MAX_SHARES: "1", SHARE_ACCOUNT_QUOTA_BYTES: "10" },
    });
    const aliceToken = await h.issueToken("user_alice");
    const aRes = await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "A",
        accessMode: "public",
        ttlDays: 7,
        files: [{ path: "index.html", mediaType: "text/html", content: base64("123456") }],
      },
    });
    assert.equal(aRes.status, 201);
    const shareA = await aRes.json();

    h.advanceTime(8 * 86_400_000);
    const aliceToken2 = await h.issueToken("user_alice");
    const bRes = await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken2,
      body: {
        title: "B",
        accessMode: "public",
        ttlDays: 7,
        files: [{ path: "index.html", mediaType: "text/html", content: base64("abcdef") }],
      },
    });
    assert.equal(bRes.status, 201);

    const reactivateRes = await h.apiReq(`/v1/shares/${shareA.slug}`, {
      method: "PUT",
      token: aliceToken2,
      body: { ttlDays: 7 },
    });
    assert.equal(reactivateRes.status, 429);
  }

  // 3. Concurrent PUTs use exclusive R2 keys so loser rollback never deletes winner's files
  {
    const h = await createTestHarness();
    const aliceToken = await h.issueToken("user_alice");
    const created = await (
      await h.apiReq("/v1/shares", {
        method: "POST",
        token: aliceToken,
        body: {
          title: "Doc",
          accessMode: "public",
          ttlDays: 7,
          files: [{ path: "index.html", mediaType: "text/html", content: base64("v1") }],
        },
      })
    ).json();

    const origPut = h.bucket.put.bind(h.bucket);
    let releaseSlow;
    const slowGate = new Promise((r) => {
      releaseSlow = r;
    });
    let putIdx = 0;
    h.bucket.put = async (...args) => {
      putIdx += 1;
      if (putIdx === 1) await slowGate;
      return origPut(...args);
    };

    const put1 = h.apiReq(`/v1/shares/${created.slug}`, {
      method: "PUT",
      token: aliceToken,
      body: {
        files: [{ path: "index.html", mediaType: "text/html", content: base64("v2-slow") }],
      },
    });
    const put2 = h.apiReq(`/v1/shares/${created.slug}`, {
      method: "PUT",
      token: aliceToken,
      body: {
        files: [{ path: "index.html", mediaType: "text/html", content: base64("v2-fast") }],
      },
    });
    const fastRes = await put2;
    assert.equal(fastRes.status, 200);
    releaseSlow();
    const slowRes = await put1;
    assert.equal(slowRes.status, 409);

    const pub = await h.publicReq(created.slug, "/");
    assert.equal(pub.status, 200);
    assert.equal(await pub.text(), "v2-fast");
  }

  // 4. Cleanup cron vs PUT renewal race preserves newly renewed share
  {
    const h = await createTestHarness();
    const aliceToken = await h.issueToken("user_alice");
    const created = await (
      await h.apiReq("/v1/shares", {
        method: "POST",
        token: aliceToken,
        body: {
          title: "Renew Race",
          accessMode: "public",
          ttlDays: 7,
          files: [{ path: "index.html", mediaType: "text/html", content: base64("old-v1") }],
        },
      })
    ).json();

    h.advanceTime(8 * 86_400_000);
    const aliceTokenAfterExpiry = await h.issueToken("user_alice");
    const origList = h.bucket.list.bind(h.bucket);
    let renewed = false;
    h.bucket.list = async (opts) => {
      if (!renewed) {
        renewed = true;
        const renewRes = await h.apiReq(`/v1/shares/${created.slug}`, {
          method: "PUT",
          token: aliceTokenAfterExpiry,
          body: {
            ttlDays: 7,
            files: [{ path: "index.html", mediaType: "text/html", content: base64("renewed-v2") }],
          },
        });
        assert.equal(renewRes.status, 200);
      }
      return origList(opts);
    };

    await runCleanupCron({ db: h.db, bucket: h.bucket, nowMs: h.getNow() });
    const pub = await h.publicReq(created.slug, "/");
    assert.equal(pub.status, 200);
    assert.equal(await pub.text(), "renewed-v2");
  }

  // 5. Subdomain release + Bob claim vs Alice's in-flight publish fails atomically
  {
    const h = await createTestHarness();
    const aliceToken = await h.issueToken("user_alice");
    const bobToken = await h.issueToken("user_bob");

    assert.equal(
      (
        await h.apiReq("/v1/subdomains", {
          method: "POST",
          token: aliceToken,
          body: { subdomain: "race-domain" },
        })
      ).status,
      201,
    );

    const origPut = h.bucket.put.bind(h.bucket);
    let interleaved = false;
    h.bucket.put = async (...args) => {
      const res = await origPut(...args);
      if (!interleaved) {
        interleaved = true;
        assert.equal(
          (
            await h.apiReq("/v1/subdomains/race-domain", {
              method: "DELETE",
              token: aliceToken,
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await h.apiReq("/v1/subdomains", {
              method: "POST",
              token: bobToken,
              body: { subdomain: "race-domain" },
            })
          ).status,
          201,
        );
      }
      return res;
    };

    const alicePublish = await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Stale Subdomain Publish",
        accessMode: "public",
        ttlDays: 7,
        customSubdomain: "race-domain",
        customPath: "old",
        files: [{ path: "index.html", mediaType: "text/html", content: base64("alice") }],
      },
    });
    assert.equal(alicePublish.status, 409);
    assert.equal((await h.publicReq("race-domain", "/old/")).status, 404);
  }
});

test("admin API enforces strict JWT audience/role and host isolation", async () => {
  const h = await createTestHarness();
  const userToken = await h.issueToken("user_alice");
  const missingRoleToken = await h.issueAdminToken("admin_1", { role: "user" });
  const adminToken = await h.issueAdminToken("admin_1");

  // No token -> 401
  assert.equal((await h.apiReq("/v1/admin/overview")).status, 401);
  // Regular user share JWT -> 401
  assert.equal((await h.apiReq("/v1/admin/overview", { token: userToken })).status, 401);
  // Admin audience without admin role -> 401
  assert.equal((await h.apiReq("/v1/admin/overview", { token: missingRoleToken })).status, 401);
  // Valid admin JWT -> 200
  const okRes = await h.apiReq("/v1/admin/overview", { token: adminToken });
  assert.equal(okRes.status, 200);

  // Visitor domain (*.chost.page) NEVER hits admin endpoints even with valid admin token
  const visitorRes = await h.publicReq("anyshare", "/v1/admin/overview", {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.notEqual(visitorRes.status, 200);
  assert.equal(visitorRes.status, 404);

  // Non-API host rejected with 404
  const wrongHostRes = await h.worker.fetch(
    new Request("https://other.example.com/v1/admin/overview", {
      headers: { authorization: `Bearer ${adminToken}` },
    }),
    h.env,
  );
  assert.equal(wrongHostRes.status, 404);
});

function encodeBase64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

test("admin overview, shares filter/sort/revoke, subdomains reclaim, and user detail", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");
  const bobToken = await h.issueToken("user_bob");
  const adminToken = await h.issueAdminToken("admin_ops");

  const s1Res = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Alice Report",
      accessMode: "public",
      ttlDays: 30,
      customSubdomain: "alice-hub",
      customPath: "q1",
      files: [
        { path: "index.html", mediaType: "text/html", content: encodeBase64("<h1>Alice</h1>") },
      ],
    },
  });
  assert.equal(s1Res.status, 201);
  const s1 = await s1Res.json();

  h.advanceTime(5_000);
  const s2Res = await h.apiReq("/v1/shares", {
    method: "POST",
    token: bobToken,
    body: {
      title: "Bob Secret Deck",
      accessMode: "code",
      ttlDays: 7,
      files: [
        {
          path: "index.html",
          mediaType: "text/html",
          content: encodeBase64("B".repeat(500)),
        },
        { path: "data.json", mediaType: "application/json", content: encodeBase64('{"ok":true}') },
      ],
    },
  });
  assert.equal(s2Res.status, 201);
  const s2 = await s2Res.json();

  // Overview
  const ovRes = await h.apiReq("/v1/admin/overview", { token: adminToken });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.activeShares, 2);
  assert.equal(ov.claimedSubdomains, 1);
  assert.equal(ov.activeCreators, 2);
  assert.equal(ov.createdLast24h, 2);
  assert.equal(ov.topUsers[0].userId, "user_bob");
  assert.equal(ov.topUsers[1].userId, "user_alice");
  assert.deepEqual(ov.topUsers[1].subdomains, ["alice-hub"]);

  // Shares search, filter, sort, pagination
  const sortedBySize = await (
    await h.apiReq("/v1/admin/shares?sort=size&limit=1&offset=0", { token: adminToken })
  ).json();
  assert.equal(sortedBySize.total, 2);
  assert.equal(sortedBySize.items.length, 1);
  assert.equal(sortedBySize.items[0].slug, s2.slug);

  const codeOnly = await (
    await h.apiReq("/v1/admin/shares?accessMode=code", { token: adminToken })
  ).json();
  assert.equal(codeOnly.total, 1);
  assert.equal(codeOnly.items[0].slug, s2.slug);

  const bySub = await (
    await h.apiReq("/v1/admin/shares?q=alice-hub", { token: adminToken })
  ).json();
  assert.equal(bySub.total, 1);
  assert.equal(bySub.items[0].slug, s1.slug);

  // User detail
  const aliceDetail = await (
    await h.apiReq("/v1/admin/users/user_alice", { token: adminToken })
  ).json();
  assert.equal(aliceDetail.ok, true);
  assert.equal(aliceDetail.usage.activeShares, 1);
  assert.equal(aliceDetail.subdomains.length, 1);
  assert.equal(aliceDetail.subdomains[0].subdomain, "alice-hub");
  assert.equal(aliceDetail.shares.length, 1);

  // Subdomains list & reclaim (409 without force, 200 with force=1)
  const subsList = await (await h.apiReq("/v1/admin/subdomains", { token: adminToken })).json();
  assert.equal(subsList.total, 1);
  assert.equal(subsList.items[0].activeShares, 1);

  const blockedReclaim = await h.apiReq("/v1/admin/subdomains/alice-hub", {
    method: "DELETE",
    token: adminToken,
  });
  assert.equal(blockedReclaim.status, 409);

  const forcedReclaim = await h.apiReq("/v1/admin/subdomains/alice-hub?force=1", {
    method: "DELETE",
    token: adminToken,
  });
  assert.equal(forcedReclaim.status, 200);
  const forcedBody = await forcedReclaim.json();
  assert.equal(forcedBody.reclaimed, true);
  assert.equal(forcedBody.revokedShares, 1);

  // Public visitor immediately gets 410 for revoked share
  assert.equal((await h.publicReq(s1.slug, "/")).status, 410);

  // Force revoke s2 (and verify idempotency)
  const revoke1 = await h.apiReq(`/v1/admin/shares/${s2.slug}/revoke`, {
    method: "POST",
    token: adminToken,
  });
  assert.equal(revoke1.status, 200);
  assert.equal((await revoke1.json()).alreadyRevoked, false);
  assert.equal((await h.publicReq(s2.slug, "/")).status, 410);

  const revoke2 = await h.apiReq(`/v1/admin/shares/${s2.slug}/revoke`, {
    method: "POST",
    token: adminToken,
  });
  assert.equal(revoke2.status, 200);
  assert.equal((await revoke2.json()).alreadyRevoked, true);
});

test("dynamic global quotas and per-user overrides take effect immediately", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");
  const bobToken = await h.issueToken("user_bob");
  const adminToken = await h.issueAdminToken("admin_ops");

  // Update global quotas: maxShares=1, maxSubdomains=1, maxBundleFiles=2, quotaBytes=100
  const setGlobal = await h.apiReq("/v1/admin/quotas/global", {
    method: "PUT",
    token: adminToken,
    body: { maxShares: 1, maxSubdomains: 1, maxBundleFiles: 2, quotaBytes: 100 },
  });
  assert.equal(setGlobal.status, 200);
  const globalJson = await setGlobal.json();
  assert.equal(globalJson.global.effective.maxShares, 1);
  assert.equal(globalJson.global.effective.quotaBytes, 100);

  // Profile immediately reflects new global quotas
  const bobProfile = await (await h.apiReq("/v1/profile", { token: bobToken })).json();
  assert.equal(bobProfile.maxShares, 1);
  assert.equal(bobProfile.quotaBytes, 100);
  assert.equal(bobProfile.maxBundleFiles, 2);

  // Bob publishes 1 share (ok), 2nd share fails with 429 too_many_shares
  const bobS1 = await h.apiReq("/v1/shares", {
    method: "POST",
    token: bobToken,
    body: {
      title: "Bob 1",
      files: [{ path: "index.html", mediaType: "text/html", content: encodeBase64("ok") }],
    },
  });
  assert.equal(bobS1.status, 201);
  const bobS2 = await h.apiReq("/v1/shares", {
    method: "POST",
    token: bobToken,
    body: {
      title: "Bob 2",
      files: [{ path: "index.html", mediaType: "text/html", content: encodeBase64("ok") }],
    },
  });
  assert.equal(bobS2.status, 429);

  // Override Alice: maxShares=2, maxSubdomains=3, quotaBytes=1000
  const setAlice = await h.apiReq("/v1/admin/quotas/users/user_alice", {
    method: "PUT",
    token: adminToken,
    body: { maxShares: 2, maxSubdomains: 3, quotaBytes: 1000, note: "Sponsor" },
  });
  assert.equal(setAlice.status, 200);

  const aliceProfile = await (await h.apiReq("/v1/profile", { token: aliceToken })).json();
  assert.equal(aliceProfile.maxShares, 2);
  assert.equal(aliceProfile.maxSubdomains, 3);
  assert.equal(aliceProfile.quotaBytes, 1000);

  // Alice can claim 2 subdomains & create 2 shares while Bob is still capped at 1
  for (const sub of ["alice-one", "alice-two"]) {
    const claim = await h.apiReq("/v1/subdomains", {
      method: "POST",
      token: aliceToken,
      body: { subdomain: sub },
    });
    assert.equal(claim.status, 201);
  }
  for (const title of ["Alice 1", "Alice 2"]) {
    const pub = await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title,
        files: [{ path: "index.html", mediaType: "text/html", content: encodeBase64("hello") }],
      },
    });
    assert.equal(pub.status, 201);
  }
  // 3rd share for Alice hits her override cap of 2
  const aliceS3 = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Alice 3",
      files: [{ path: "index.html", mediaType: "text/html", content: encodeBase64("hello") }],
    },
  });
  assert.equal(aliceS3.status, 429);

  // Delete Alice override -> falls back to global maxSubdomains=1 & maxShares=1
  const delAlice = await h.apiReq("/v1/admin/quotas/users/user_alice", {
    method: "DELETE",
    token: adminToken,
  });
  assert.equal(delAlice.status, 200);
  const aliceAfter = await (await h.apiReq("/v1/profile", { token: aliceToken })).json();
  assert.equal(aliceAfter.maxShares, 1);
  assert.equal(aliceAfter.maxSubdomains, 1);

  const aliceSub3 = await h.apiReq("/v1/subdomains", {
    method: "POST",
    token: aliceToken,
    body: { subdomain: "alice-three" },
  });
  assert.equal(aliceSub3.status, 429);

  // Graceful read fallback when 0003 migration has not been applied yet
  const legacyHarness = await createTestHarness({ apply0003: false });
  const legacyToken = await legacyHarness.issueToken("user_legacy");
  const legacyProfile = await legacyHarness.apiReq("/v1/profile", { token: legacyToken });
  assert.equal(legacyProfile.status, 200);
  assert.equal((await legacyProfile.json()).maxShares, 50);
});

test("rejects ttlDays: 90 on create and update while keeping 7/30 valid and serving existing legacy 90-day shares", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  const create90 = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Too Long TTL",
      accessMode: "public",
      ttlDays: 90,
      files: [{ path: "index.html", mediaType: "text/html", content: encodeBase64("<h1>hi</h1>") }],
    },
  });
  assert.equal(create90.status, 400);
  assert.equal((await create90.json()).error, "invalid_ttl_days");

  const create30 = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Valid 30d",
      accessMode: "public",
      ttlDays: 30,
      files: [{ path: "index.html", mediaType: "text/html", content: encodeBase64("<h1>ok</h1>") }],
    },
  });
  assert.equal(create30.status, 201);
  const created = await create30.json();

  const update90 = await h.apiReq(`/v1/shares/${created.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: { ttlDays: 90 },
  });
  assert.equal(update90.status, 400);
  assert.equal((await update90.json()).error, "invalid_ttl_days");

  // Legacy share with a 90-day expires_at already stored in D1 remains accessible until expiry
  const legacySlug = "legacy90d1";
  const now = h.getNow();
  const expires90 = now + 90 * 86_400_000;
  h.db.sqlite
    .prepare(
      `INSERT INTO published_shares
       (slug, user_id, title, current_rev, access_mode, auth_epoch, total_bytes, file_count,
        expires_at, revoked_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'public', 1, 10, 1, ?, NULL, ?, ?)`,
    )
    .run(legacySlug, "user_alice", "Legacy 90d", expires90, now, now);
  h.db.sqlite
    .prepare(
      `INSERT INTO share_files (slug, rev, rel_path, r2_key, media_type, byte_length)
       VALUES (?, 1, 'index.html', 'shares/legacy90d1/r1/index.html', 'text/html; charset=utf-8', 10)`,
    )
    .run(legacySlug);
  await h.bucket.put("shares/legacy90d1/r1/index.html", "<h1>90</h1>");

  const legacyPage = await h.publicReq(legacySlug, "/");
  assert.equal(legacyPage.status, 200);
  assert.equal(await legacyPage.text(), "<h1>90</h1>");
});

test("returns media-specific CSP: PDF allows same-origin framing, HTML stays frame-ancestors none, SVG enforces script-free sandbox", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  const publishRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Mixed Assets",
      accessMode: "public",
      ttlDays: 7,
      files: [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          encoding: "utf8",
          content: '<!doctype html><iframe src="./report.pdf"></iframe>',
        },
        {
          path: "report.pdf",
          mediaType: "application/pdf",
          encoding: "utf8",
          content: "%PDF-1.4 mock",
        },
        {
          path: "spec.pdf",
          mediaType: "Application/PDF; charset=binary",
          encoding: "utf8",
          content: "%PDF-1.4 param",
        },
        {
          path: "diagram.svg",
          mediaType: "image/svg+xml; charset=utf-8",
          encoding: "utf8",
          content: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
        },
      ],
    },
  });
  assert.equal(publishRes.status, 201);
  const { slug } = await publishRes.json();

  const htmlRes = await h.publicReq(slug, "/");
  assert.equal(htmlRes.status, 200);
  const htmlCsp = htmlRes.headers.get("content-security-policy") || "";
  assert.ok(htmlCsp.includes("frame-ancestors 'none'"));
  assert.equal(htmlCsp.includes("frame-ancestors 'self'"), false);

  for (const pdfPath of ["/report.pdf", "/spec.pdf"]) {
    const pdfRes = await h.publicReq(slug, pdfPath);
    assert.equal(pdfRes.status, 200);
    const pdfCsp = pdfRes.headers.get("content-security-policy") || "";
    assert.ok(pdfCsp.includes("frame-ancestors 'self'"));
    assert.equal(pdfCsp.includes("frame-ancestors 'none'"), false);
    assert.ok(pdfCsp.includes("object-src 'none'"));
    assert.ok(pdfCsp.includes("worker-src 'none'"));
    assert.ok(pdfCsp.includes("connect-src 'none'"));
    assert.ok(pdfCsp.includes("form-action 'none'"));
  }

  const svgRes = await h.publicReq(slug, "/diagram.svg");
  assert.equal(svgRes.status, 200);
  const svgCsp = svgRes.headers.get("content-security-policy") || "";
  assert.ok(svgCsp.includes("default-src 'none'"));
  assert.ok(svgCsp.includes("script-src 'none'"));
  assert.ok(svgCsp.includes("object-src 'none'"));
  assert.ok(svgCsp.includes("frame-ancestors 'none'"));
  assert.ok(svgCsp.includes("sandbox"));
  assert.equal(svgCsp.includes("script-src 'self'"), false);
});

test("enforces atomic SQL subdomain quota under concurrent claims and auto-claim publishes", async () => {
  // 1. Concurrent POST /v1/subdomains for two different names under maxSubdomains = 1
  {
    const h = await createTestHarness({ envOverrides: { SHARE_ACCOUNT_MAX_SUBDOMAINS: "1" } });
    const aliceToken = await h.issueToken("user_alice");
    const [r1, r2] = await Promise.all([
      h.apiReq("/v1/subdomains", {
        method: "POST",
        token: aliceToken,
        body: { subdomain: "atomic-one" },
      }),
      h.apiReq("/v1/subdomains", {
        method: "POST",
        token: aliceToken,
        body: { subdomain: "atomic-two" },
      }),
    ]);
    assert.deepEqual(
      [r1.status, r2.status].sort((a, b) => a - b),
      [201, 429],
    );
    const rejected = r1.status === 429 ? await r1.json() : await r2.json();
    assert.equal(rejected.error, "too_many_subdomains");
    const profile = await (await h.apiReq("/v1/profile", { token: aliceToken })).json();
    assert.equal(profile.subdomains.length, 1);
  }

  // 2. Concurrent POST /v1/shares auto-claiming two different subdomains under maxSubdomains = 1
  {
    const h = await createTestHarness({ envOverrides: { SHARE_ACCOUNT_MAX_SUBDOMAINS: "1" } });
    const aliceToken = await h.issueToken("user_alice");
    const origPut = h.bucket.put.bind(h.bucket);
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });
    let puts = 0;
    h.bucket.put = async (...args) => {
      puts += 1;
      if (puts === 1) await firstGate;
      return origPut(...args);
    };

    const p1 = h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Sub A",
        accessMode: "public",
        ttlDays: 7,
        customSubdomain: "auto-sub-a",
        files: [
          { path: "index.html", mediaType: "text/html", content: encodeBase64("<h1>A</h1>") },
        ],
      },
    });
    const p2 = h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Sub B",
        accessMode: "public",
        ttlDays: 7,
        customSubdomain: "auto-sub-b",
        files: [
          { path: "index.html", mediaType: "text/html", content: encodeBase64("<h1>B</h1>") },
        ],
      },
    });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(
      [r1.status, r2.status].sort((a, b) => a - b),
      [201, 429],
    );
    const rejected = r1.status === 429 ? await r1.json() : await r2.json();
    assert.equal(rejected.error, "too_many_subdomains");
    const profile = await (await h.apiReq("/v1/profile", { token: aliceToken })).json();
    assert.equal(profile.subdomains.length, 1);
  }

  // 3. Concurrent cross-user race for the same subdomain yields 201 + 409 subdomain_taken
  {
    const h = await createTestHarness();
    const aliceToken = await h.issueToken("user_alice");
    const bobToken = await h.issueToken("user_bob");
    const [r1, r2] = await Promise.all([
      h.apiReq("/v1/subdomains", {
        method: "POST",
        token: aliceToken,
        body: { subdomain: "contested-hub" },
      }),
      h.apiReq("/v1/subdomains", {
        method: "POST",
        token: bobToken,
        body: { subdomain: "contested-hub" },
      }),
    ]);
    assert.deepEqual(
      [r1.status, r2.status].sort((a, b) => a - b),
      [201, 409],
    );
    const loser = r1.status === 409 ? await r1.json() : await r2.json();
    assert.equal(loser.error, "subdomain_taken");
  }
});

test("supports custom 4-16 char access codes, online public/code toggling, legacy 6/8-char hashes, and 5-minute unlock rate limiting", async () => {
  const h = await createTestHarness();
  const aliceToken = await h.issueToken("user_alice");

  // 1. Invalid custom access codes are rejected with 400 invalid_access_code
  for (const badCode of ["abc", "toolongcode1234567", "ab!d", "测试码1"]) {
    const badRes = await h.apiReq("/v1/shares", {
      method: "POST",
      token: aliceToken,
      body: {
        title: "Bad Code",
        accessMode: "code",
        accessCode: badCode,
        files: [
          { path: "index.html", mediaType: "text/html", content: encodeBase64("<h1>No</h1>") },
        ],
      },
    });
    assert.equal(badRes.status, 400, `expected 400 for ${badCode}`);
    assert.equal((await badRes.json()).error, "invalid_access_code");
  }

  // 2. Publish with custom code (normalized to lowercase, stripping whitespace/hyphens)
  const pubRes = await h.apiReq("/v1/shares", {
    method: "POST",
    token: aliceToken,
    body: {
      title: "Custom Code Share",
      accessMode: "code",
      accessCode: " K6-SH ",
      ttlDays: 30,
      files: [
        {
          path: "index.html",
          mediaType: "text/html; charset=utf-8",
          content: encodeBase64("<h1>Secret v1</h1>"),
        },
      ],
    },
  });
  assert.equal(pubRes.status, 201);
  const pub = await pubRes.json();
  assert.equal(pub.accessCode, "k6sh");

  // Gate HTML shows case-insensitive 4-16 char hint & placeholder
  const gateRes = await h.publicReq(pub.slug, "/");
  assert.equal(gateRes.status, 401);
  const gateHtml = await gateRes.text();
  assert.ok(gateHtml.includes('placeholder="e.g. k6sh"'));

  // Unlock works case-insensitively (uppercase input matches lowercase code)
  const unlock1 = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "K6SH", next: "/" }).toString(),
  });
  assert.equal(unlock1.status, 303);
  const cookie1 = (unlock1.headers.get("set-cookie") || "").split(";")[0];
  assert.equal((await h.publicReq(pub.slug, "/", { headers: { cookie: cookie1 } })).status, 200);

  // 3. Online PUT with new custom accessCode (metadata-only, no files) invalidates old cookie immediately
  const changeCodeRes = await h.apiReq(`/v1/shares/${pub.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: { accessMode: "code", accessCode: "Team-2026" },
  });
  assert.equal(changeCodeRes.status, 200);
  const changed = await changeCodeRes.json();
  assert.equal(changed.accessCode, "team2026");
  assert.equal(changed.revision, 1);

  assert.equal((await h.publicReq(pub.slug, "/", { headers: { cookie: cookie1 } })).status, 401);
  // Old code no longer works
  const oldCodeAttempt = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "k6sh", next: "/" }).toString(),
  });
  assert.equal(oldCodeAttempt.status, 403);

  // New code unlocks
  const unlock2 = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: "team2026", next: "/" }).toString(),
  });
  assert.equal(unlock2.status, 303);
  const cookie2 = (unlock2.headers.get("set-cookie") || "").split(";")[0];
  assert.equal(
    await (await h.publicReq(pub.slug, "/", { headers: { cookie: cookie2 } })).text(),
    "<h1>Secret v1</h1>",
  );

  // 4. Online PUT switching code -> public clears code hash/salt & serves publicly without cookie
  const toPublicRes = await h.apiReq(`/v1/shares/${pub.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: { accessMode: "public" },
  });
  assert.equal(toPublicRes.status, 200);
  const toPublic = await toPublicRes.json();
  assert.equal(toPublic.accessMode, "public");
  assert.equal(toPublic.accessCode, undefined);
  assert.equal((await h.publicReq(pub.slug, "/")).status, 200);

  const dbRowPublic = h.db.sqlite
    .prepare("SELECT code_salt, code_hash FROM published_shares WHERE slug = ?")
    .get(pub.slug);
  assert.equal(dbRowPublic.code_salt, null);
  assert.equal(dbRowPublic.code_hash, null);

  // 5. Online PUT switching public -> code without accessCode auto-generates 4-char lowercase code
  const backToCodeRes = await h.apiReq(`/v1/shares/${pub.slug}`, {
    method: "PUT",
    token: aliceToken,
    body: { accessMode: "code" },
  });
  assert.equal(backToCodeRes.status, 200);
  const backToCode = await backToCodeRes.json();
  assert.equal(backToCode.accessMode, "code");
  assert.match(backToCode.accessCode, /^[2-9a-hjkmnp-z]{4}$/);
  // Previous cookie from earlier epoch stays invalid
  assert.equal((await h.publicReq(pub.slug, "/", { headers: { cookie: cookie2 } })).status, 401);

  // 6. Legacy 6-char & 8-char uppercase hashed codes remain 100% compatible (case-insensitive)
  for (const [legacySlug, legacyUpperCode] of [
    ["leg6code01", "A3K7M9"],
    ["leg8code02", "A3K7M9P2"],
  ]) {
    const { saltHex, hashHex } = await hashAccessCode(legacyUpperCode);
    const now = h.getNow();
    h.db.sqlite
      .prepare(
        `INSERT INTO published_shares
         (slug, user_id, title, current_rev, access_mode, code_salt, code_hash, auth_epoch,
          total_bytes, file_count, expires_at, revoked_at, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'code', ?, ?, 1, 16, 1, NULL, NULL, ?, ?)`,
      )
      .run(legacySlug, "user_alice", "Legacy Code", saltHex, hashHex, now, now);
    h.db.sqlite
      .prepare(
        `INSERT INTO share_files (slug, rev, rel_path, r2_key, media_type, byte_length)
         VALUES (?, 1, 'index.html', ?, 'text/html; charset=utf-8', 16)`,
      )
      .run(legacySlug, `shares/${legacySlug}/r1/index.html`);
    await h.bucket.put(`shares/${legacySlug}/r1/index.html`, "<h1>Legacy OK</h1>");

    const legUnlock = await h.publicReq(legacySlug, "/__chost_unlock", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: legacyUpperCode.toLowerCase(), next: "/" }).toString(),
    });
    assert.equal(legUnlock.status, 303);
  }

  // 7. Anti-brute-force sliding window: 10 failures -> 403; 11th -> 429; other IP unaffected;
  //    expires after 5 minutes; successful unlock resets counter.
  const attackerIp = "203.0.113.42";
  const otherIp = "203.0.113.99";

  for (let i = 0; i < 10; i += 1) {
    const failRes = await h.publicReq(pub.slug, "/__chost_unlock", {
      method: "POST",
      headers: {
        "cf-connecting-ip": attackerIp,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "0000", next: "/" }).toString(),
    });
    assert.equal(failRes.status, 403, `attempt ${i + 1} should return 403`);
  }

  // 11th attempt within 5-minute window returns 429 even with correct code
  const blockedRes = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: {
      "cf-connecting-ip": attackerIp,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ code: backToCode.accessCode, next: "/" }).toString(),
  });
  assert.equal(blockedRes.status, 429);
  assert.ok(Number(blockedRes.headers.get("retry-after")) > 0);
  assert.ok((await blockedRes.text()).includes("Too many failed attempts"));

  // Different IP is unaffected and can unlock immediately
  const otherUnlock = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: {
      "cf-connecting-ip": otherIp,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ code: backToCode.accessCode, next: "/" }).toString(),
  });
  assert.equal(otherUnlock.status, 303);

  // Advance past 5-minute window: attacker IP can unlock again, and success clears its counter
  h.advanceTime(5 * 60_000 + 1000);
  const recoveredUnlock = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: {
      "cf-connecting-ip": attackerIp,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ code: backToCode.accessCode, next: "/" }).toString(),
  });
  assert.equal(recoveredUnlock.status, 303);

  // After clearing counter on success, another failure returns 403 (not 429)
  const freshFail = await h.publicReq(pub.slug, "/__chost_unlock", {
    method: "POST",
    headers: {
      "cf-connecting-ip": attackerIp,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ code: "9999", next: "/" }).toString(),
  });
  assert.equal(freshFail.status, 403);
});
