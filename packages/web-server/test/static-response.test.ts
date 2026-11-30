import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import { sendAsset, sendShellIndex } from "../src/static-response.ts";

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
