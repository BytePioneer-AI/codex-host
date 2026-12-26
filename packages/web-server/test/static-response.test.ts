import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { IMMUTABLE_CACHE, sendAsset, sendShellIndex } from "../src/static-response.ts";
import { WebAssets } from "../src/web-assets.ts";

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

it("revalidates a compressed settings script and serves new bytes when it changes", async (t) => {
  const original = "window.settingsVersion = 1;\n".repeat(100);
  const updated = original.replaceAll("= 1", "= 2");
  let body = Buffer.from(original);
  const server = createServer((request, response) => {
    void sendAsset(request, response, { contentType: "text/javascript", body }, "no-cache", true);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/codexhost-settings.js`;

  const first = await fetch(url, { headers: { "accept-encoding": "br" } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-encoding"), "br");
  assert.equal(await first.text(), original);
  const etag = first.headers.get("etag");
  assert.ok(etag);

  const cached = await fetch(url, {
    headers: { "if-none-match": `"old", ${etag.replace(/^W\//u, "")}` },
  });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get("etag"), etag);
  assert.equal(cached.headers.get("vary"), "Accept-Encoding");
  assert.equal(cached.headers.get("cache-control"), "no-cache");
  assert.equal(await cached.text(), "");

  body = Buffer.from(updated);
  const changed = await fetch(url, {
    headers: { "accept-encoding": "br", "if-none-match": etag },
  });
  assert.equal(changed.status, 200);
  assert.ok(changed.headers.get("etag"));
  assert.notEqual(changed.headers.get("etag"), etag);
  assert.equal(changed.headers.get("cache-control"), "no-cache");
  assert.equal(await changed.text(), updated);
});

it("serves weak ETag and 304 revalidation for / and /index.html while keeping ?extensions=off distinct", async (t) => {
  const normalSource = "<!doctype html><html><head></head><body>normal</body></html>";
  const recoverySource = "<!doctype html><html><head></head><body>recovery</body></html>";
  let pluginTag = '<meta name="plugin" content="v1">';

  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    void sendShellIndex(request, response, {
      url,
      builtInOnly: request.headers["x-test-project"] === "1",
      assets: {
        index: () => ({
          contentType: "text/html; charset=utf-8",
          body: Buffer.from(normalSource),
        }),
      },
      recoveryAssets: {
        index: () => ({
          contentType: "text/html; charset=utf-8",
          body: Buffer.from(recoverySource),
        }),
      },
      renderIndex: (html) => html.replace("</head>", `${pluginTag}</head>`),
      headScript: "<script>window.__switchToken=1;</script>",
    });
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  assert.equal(root.headers.get("cache-control"), "no-cache");
  assert.equal(root.headers.get("vary"), "Accept-Encoding");
  const rootEtag = root.headers.get("etag");
  assert.ok(rootEtag?.startsWith('W/"'));
  const rootBody = await root.text();
  assert.match(rootBody, /plugin.*v1/u);
  assert.match(rootBody, /__switchToken/u);

  const rootNotModified = await fetch(`${base}/`, {
    headers: { "if-none-match": rootEtag },
  });
  assert.equal(rootNotModified.status, 304);
  assert.equal(rootNotModified.headers.get("etag"), rootEtag);
  assert.equal(await rootNotModified.text(), "");

  const indexNotModified = await fetch(`${base}/index.html`, {
    headers: { "if-none-match": rootEtag },
  });
  assert.equal(indexNotModified.status, 304);
  assert.equal(indexNotModified.headers.get("etag"), rootEtag);

  // Recovery ?extensions=off produces a distinct document and ETag even when sending the normal ETag.
  const recovery = await fetch(`${base}/?extensions=off`, {
    headers: { "if-none-match": rootEtag },
  });
  assert.equal(recovery.status, 200);
  const recoveryEtag = recovery.headers.get("etag");
  assert.ok(recoveryEtag?.startsWith('W/"'));
  assert.notEqual(recoveryEtag, rootEtag);
  const recoveryBody = await recovery.text();
  assert.match(recoveryBody, /recovery/u);
  assert.doesNotMatch(recoveryBody, /plugin/u);
  const projectPage = await fetch(`${base}/index.html?extensions=on`, {
    headers: { "x-test-project": "1", "if-none-match": rootEtag },
  });
  assert.equal(projectPage.status, 200);
  assert.equal(await projectPage.text(), recoveryBody);

  const recoveryNotModified = await fetch(`${base}/?extensions=off`, {
    headers: { "if-none-match": recoveryEtag },
  });
  assert.equal(recoveryNotModified.status, 304);
  assert.equal(recoveryNotModified.headers.get("etag"), recoveryEtag);

  // Changing rendered plugin HTML changes the ETag and returns 200 with updated bytes.
  pluginTag = '<meta name="plugin" content="v2">';
  const updatedRoot = await fetch(`${base}/`, {
    headers: { "if-none-match": rootEtag },
  });
  assert.equal(updatedRoot.status, 200);
  assert.notEqual(updatedRoot.headers.get("etag"), rootEtag);
  assert.match(await updatedRoot.text(), /plugin.*v2/u);
});

it("serves pre-compressed .br and .gz sibling assets directly and falls back transparently", async (t) => {
  const packedRoot = mkdtempSync(join(tmpdir(), "codexhost-precompressed-"));
  t.after(() => rmSync(packedRoot, { recursive: true, force: true }));
  mkdirSync(join(packedRoot, "assets"), { recursive: true });
  writeFileSync(
    join(packedRoot, "index.html"),
    "<html><head><title>T</title></head><body></body></html>",
  );
  writeFileSync(join(packedRoot, "plugins.json"), "[]");

  const bundleText = "export const payload = 'hello precompressed world';\n".repeat(80);
  const bundleBuf = Buffer.from(bundleText);
  // Use quality 11 / level 9 bytes distinct from runtime compression (quality 5 / level 6).
  const preBr = brotliCompressSync(bundleBuf);
  const preGz = gzipSync(bundleBuf, { level: 9 });
  writeFileSync(join(packedRoot, "assets/app-abc123.js"), bundleBuf);
  writeFileSync(join(packedRoot, "assets/app-abc123.js.br"), preBr);
  writeFileSync(join(packedRoot, "assets/app-abc123.js.gz"), preGz);

  // Gzip-only sibling (no .br on disk).
  writeFileSync(join(packedRoot, "assets/gz-only.js"), bundleBuf);
  writeFileSync(join(packedRoot, "assets/gz-only.js.gz"), preGz);

  // Uncompressed-only file (neither .br nor .gz on disk -> runtime compressResponse fallback).
  writeFileSync(join(packedRoot, "assets/runtime-only.js"), bundleBuf);

  // Integrity manifest emitted at dist root.
  const integrityJson = JSON.stringify({ "/assets/app-abc123.js": "sha256-testdigest" });
  writeFileSync(join(packedRoot, "asset-integrity.json"), integrityJson);

  const assets = new WebAssets({ packedRoot, plugins: [], globals: {}, title: "T" });
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const isImmutable = pathname.startsWith("/assets/");
    void sendAsset(
      request,
      response,
      assets.dist(pathname),
      isImmutable ? IMMUTABLE_CACHE : "no-cache",
      true,
    );
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 1. Direct .br serving (exact sibling bytes, ETag, Vary, Cache-Control).
  const brRes = await rawGet(`${base}/assets/app-abc123.js`, { "accept-encoding": "gzip, br" });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers["content-encoding"], "br");
  assert.equal(brRes.headers.vary, "Accept-Encoding");
  assert.equal(brRes.headers["cache-control"], IMMUTABLE_CACHE);
  assert.ok(typeof brRes.headers.etag === "string" && brRes.headers.etag.startsWith('W/"'));
  assert.deepEqual(brRes.body, preBr);
  assert.equal(brotliDecompressSync(brRes.body).toString("utf8"), bundleText);

  // 2. 304 Not Modified works identically with weak ETag from uncompressed bytes.
  const notMod = await rawGet(`${base}/assets/app-abc123.js`, {
    "accept-encoding": "br",
    "if-none-match": String(brRes.headers.etag),
  });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.headers.etag, brRes.headers.etag);
  assert.equal(notMod.headers.vary, "Accept-Encoding");
  assert.equal(notMod.body.length, 0);

  // 3. Direct .gz serving when client accepts gzip only.
  const gzRes = await rawGet(`${base}/assets/app-abc123.js`, { "accept-encoding": "gzip" });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers["content-encoding"], "gzip");
  assert.equal(gzRes.headers.vary, "Accept-Encoding");
  assert.equal(gzRes.headers.etag, brRes.headers.etag);
  assert.deepEqual(gzRes.body, preGz);
  assert.equal(gunzipSync(gzRes.body).toString("utf8"), bundleText);

  // 4. Prefers existing .gz sibling over runtime br when .br sibling does not exist.
  const gzOnlyRes = await rawGet(`${base}/assets/gz-only.js`, { "accept-encoding": "br, gzip" });
  assert.equal(gzOnlyRes.status, 200);
  assert.equal(gzOnlyRes.headers["content-encoding"], "gzip");
  assert.deepEqual(gzOnlyRes.body, preGz);

  // 5. Uncompressed response when client declines br/gzip.
  const identityRes = await rawGet(`${base}/assets/app-abc123.js`, {
    "accept-encoding": "br;q=0, gzip;q=0",
  });
  assert.equal(identityRes.status, 200);
  assert.equal(identityRes.headers["content-encoding"], undefined);
  assert.equal(identityRes.headers.vary, "Accept-Encoding");
  assert.equal(identityRes.body.toString("utf8"), bundleText);

  // 6. Transparent runtime compression fallback when no sibling files exist.
  const fallbackRes = await rawGet(`${base}/assets/runtime-only.js`, { "accept-encoding": "br" });
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers["content-encoding"], "br");
  assert.equal(brotliDecompressSync(fallbackRes.body).toString("utf8"), bundleText);

  // 7. Serves dist/asset-integrity.json at both direct path and alias.
  for (const route of ["/asset-integrity.json", "/__codexhost_asset_integrity__"]) {
    const res = await rawGet(`${base}${route}`);
    assert.equal(res.status, 200, route);
    assert.match(String(res.headers["content-type"]), /^application\/json/u);
    assert.equal(res.body.toString("utf8"), integrityJson);
  }
});

it("avoids reading uncompressed disk assets for pre-compressed responses and invalidates cache on update", async (t) => {
  const packedRoot = mkdtempSync(join(tmpdir(), "codexhost-lazy-dist-"));
  const rawPath = join(packedRoot, "assets/chunk-v1.js");
  const brPath = `${rawPath}.br`;
  const gzPath = `${rawPath}.gz`;
  t.after(() => {
    try {
      chmodSync(rawPath, 0o644);
    } catch {
      // File may already be removed or platform may ignore chmod.
    }
    rmSync(packedRoot, { recursive: true, force: true });
  });
  mkdirSync(join(packedRoot, "assets"), { recursive: true });
  writeFileSync(
    join(packedRoot, "index.html"),
    "<html><head><title>T</title></head><body></body></html>",
  );
  writeFileSync(join(packedRoot, "plugins.json"), "[]");

  const v1Text = "export const chunk = 'lazy-v1';\n".repeat(120);
  const v1Buf = Buffer.from(v1Text);
  const v1Br = brotliCompressSync(v1Buf);
  const v1Gz = gzipSync(v1Buf, { level: 9 });
  writeFileSync(rawPath, v1Buf);
  writeFileSync(brPath, v1Br);
  writeFileSync(gzPath, v1Gz);

  const assets = new WebAssets({ packedRoot, plugins: [], globals: {}, title: "T" });
  let rawBodyReads = 0;
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const asset = assets.dist(pathname);
    if (asset !== undefined) {
      const descriptor = Object.getOwnPropertyDescriptor(asset, "body");
      if (descriptor?.get !== undefined) {
        const originalGet = descriptor.get;
        Object.defineProperty(asset, "body", {
          configurable: true,
          enumerable: true,
          get() {
            rawBodyReads += 1;
            return originalGet.call(asset);
          },
        });
      }
    }
    void sendAsset(request, response, asset, IMMUTABLE_CACHE, true);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // On non-root POSIX hosts, removing read permission on the uncompressed file proves neither
  // WebAssets.dist() nor sendAsset() opens it while serving .br, .gz, or 304 responses.
  const canEnforceUnreadable = process.platform !== "win32" && process.getuid?.() !== 0;
  if (canEnforceUnreadable) chmodSync(rawPath, 0o000);

  const brFirst = await rawGet(`${base}/assets/chunk-v1.js`, { "accept-encoding": "br, gzip" });
  assert.equal(brFirst.status, 200);
  assert.equal(brFirst.headers["content-encoding"], "br");
  assert.deepEqual(brFirst.body, v1Br);
  assert.equal(rawBodyReads, 0);
  const etagV1 = String(brFirst.headers.etag);
  assert.ok(etagV1.startsWith('W/"'));

  // Second .br request hits the bounded pre-compressed cache without reading the raw file.
  const brCached = await rawGet(`${base}/assets/chunk-v1.js`, { "accept-encoding": "br" });
  assert.equal(brCached.status, 200);
  assert.equal(brCached.headers["content-encoding"], "br");
  assert.equal(brCached.headers.etag, etagV1);
  assert.deepEqual(brCached.body, v1Br);
  assert.equal(rawBodyReads, 0);

  // 304 Not Modified skips both uncompressed and pre-compressed reads.
  const notModified = await rawGet(`${base}/assets/chunk-v1.js`, {
    "accept-encoding": "br",
    "if-none-match": etagV1,
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.etag, etagV1);
  assert.equal(notModified.body.length, 0);
  assert.equal(rawBodyReads, 0);

  // .gz sibling serves directly with the same weak ETag and zero uncompressed reads.
  const gzRes = await rawGet(`${base}/assets/chunk-v1.js`, { "accept-encoding": "gzip" });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers["content-encoding"], "gzip");
  assert.equal(gzRes.headers.etag, etagV1);
  assert.deepEqual(gzRes.body, v1Gz);
  assert.equal(rawBodyReads, 0);

  if (canEnforceUnreadable) chmodSync(rawPath, 0o644);

  // Identity request lazily reads the uncompressed file once with the same weak ETag.
  const identityRes = await rawGet(`${base}/assets/chunk-v1.js`, {
    "accept-encoding": "br;q=0, gzip;q=0",
  });
  assert.equal(identityRes.status, 200);
  assert.equal(identityRes.headers["content-encoding"], undefined);
  assert.equal(identityRes.headers.etag, etagV1);
  assert.equal(identityRes.body.toString("utf8"), v1Text);
  assert.equal(rawBodyReads, 1);

  // Updating the file and .br sibling on disk invalidates both ETag and cached .br bytes.
  const v2Text = "export const chunk = 'lazy-v2-updated-payload';\n".repeat(125);
  const v2Buf = Buffer.from(v2Text);
  const v2Br = brotliCompressSync(v2Buf);
  writeFileSync(rawPath, v2Buf);
  writeFileSync(brPath, v2Br);

  const updatedBr = await rawGet(`${base}/assets/chunk-v1.js`, {
    "accept-encoding": "br",
    "if-none-match": etagV1,
  });
  assert.equal(updatedBr.status, 200);
  assert.equal(updatedBr.headers["content-encoding"], "br");
  assert.notEqual(updatedBr.headers.etag, etagV1);
  assert.deepEqual(updatedBr.body, v2Br);
  assert.equal(rawBodyReads, 1);

  // Deleting .br falls back to .gz, and deleting both falls back to lazy raw read + runtime br.
  rmSync(brPath);
  const fallbackGz = await rawGet(`${base}/assets/chunk-v1.js`, { "accept-encoding": "br, gzip" });
  assert.equal(fallbackGz.status, 200);
  assert.equal(fallbackGz.headers["content-encoding"], "gzip");
  assert.deepEqual(fallbackGz.body, v1Gz);
  assert.equal(rawBodyReads, 1);

  rmSync(gzPath);
  const fallbackRuntime = await rawGet(`${base}/assets/chunk-v1.js`, { "accept-encoding": "br" });
  assert.equal(fallbackRuntime.status, 200);
  assert.equal(fallbackRuntime.headers["content-encoding"], "br");
  assert.equal(brotliDecompressSync(fallbackRuntime.body).toString("utf8"), v2Text);
  assert.equal(rawBodyReads, 2);
});

it("keeps external /plugins/* working when built-in plugins are statically compiled", (t) => {
  const packedRoot = mkdtempSync(join(tmpdir(), "codexhost-static-builtins-"));
  t.after(() => rmSync(packedRoot, { recursive: true, force: true }));
  writeFileSync(
    join(packedRoot, "index.html"),
    "<html><head><title>T</title></head><body></body></html>",
  );
  // Empty plugins.json simulates built-in plugins statically compiled into the Vite bundle.
  writeFileSync(join(packedRoot, "plugins.json"), "[]");

  const extDir = join(packedRoot, "installed/ext-addon");
  mkdirSync(join(extDir, "lib"), { recursive: true });
  writeFileSync(
    join(extDir, "package.json"),
    JSON.stringify({
      name: "@fixture/ext-addon",
      version: "1.0.0",
      exports: { "./client": "./lib/client.js" },
      dsh: {
        client: {
          platform: "web",
          inject: ["@fixture/static-builtin"],
          external: ["react", "@fixture/static-builtin/client"],
        },
      },
    }),
  );
  writeFileSync(join(extDir, "lib/client.js"), "console.log('external addon');\n");

  const assets = new WebAssets({
    packedRoot,
    plugins: ["@fixture/static-builtin"],
    externalPlugins: [{ id: "@fixture/ext-addon", directory: extDir }],
    globals: {},
    title: "T",
  });

  assert.deepEqual(
    assets.graph.entries.map((entry) => entry.id),
    ["@fixture/ext-addon"],
  );
  const entry = assets.graph.entries[0];
  assert.ok(entry);
  const served = assets.plugin(`/${entry.url}`);
  assert.ok(served);
  assert.match(served.body.toString("utf8"), /external addon/u);
});
