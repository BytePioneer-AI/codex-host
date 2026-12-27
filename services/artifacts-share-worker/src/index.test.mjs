import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  SHARE_COOKIE_NAME,
  SHARE_TOKEN_AUDIENCE,
  base64UrlEncodeBytes,
  base64UrlEncodeString,
} from "./auth.mjs";
import { runCleanupCron } from "./cleanup-cron.mjs";
import { createArtifactsShareWorkerHandler } from "./index.mjs";

const MIGRATION_SQL = readFileSync(
  resolve(import.meta.dirname, "../migrations/0001_init.sql"),
  "utf8",
);

function createMockD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);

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

async function createTestHarness({ nowStart = 1_770_000_000_000, envOverrides = {} } = {}) {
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

  const db = createMockD1();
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
  assert.match(published.accessCode, /^[2-9A-HJ-NP-Z]{8}$/);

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
    body: new URLSearchParams({ code: "WRONGCOD", next: "/chart.svg" }).toString(),
  });
  assert.equal(wrongRes.status, 403);
  assert.equal(wrongRes.headers.get("set-cookie"), null);

  // Correct code (even lowercase with hyphen) sets __Host-chost_share cookie and 303 redirects
  const formattedCode = `${published.accessCode.slice(0, 4).toLowerCase()}-${published.accessCode.slice(4)}`;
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

  // Before Cron: R2 has share1/r1, share1/r2, and share2/r1
  assert.equal(h.bucket.store.has(`shares/${share1.slug}/r1/index.html`), true);
  assert.equal(h.bucket.store.has(`shares/${share1.slug}/r2/index.html`), true);
  assert.equal(h.bucket.store.has(`shares/${share2.slug}/r1/index.html`), true);

  // Run Cleanup Cron: removes share2/r1 and share1/r1, preserves active share1/r2
  const stats = await runCleanupCron({
    db: h.db,
    bucket: h.bucket,
    nowMs: h.getNow(),
  });
  assert.equal(stats.cleanedShares, 1);
  assert.equal(stats.cleanedOldRevisions, 1);
  assert.equal(stats.deletedObjects, 2);

  assert.equal(h.bucket.store.has(`shares/${share1.slug}/r1/index.html`), false);
  assert.equal(h.bucket.store.has(`shares/${share1.slug}/r2/index.html`), true);
  assert.equal(h.bucket.store.has(`shares/${share2.slug}/r1/index.html`), false);
});
