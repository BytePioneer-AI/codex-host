import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  ROLE_AVATAR_MAX_BYTES,
  serveCatalogRoleAvatar,
  serveCustomRoleAvatar,
  serveRoleAvatarUpload,
  servePeerRoleAvatar,
} from "../src/role-avatars-http.ts";

import { PeerHostClient } from "../src/peer-host-client.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
]);

async function server(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "role-avatars-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const http = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    void (pathname === "/api/codexhost/roles/avatar"
      ? serveRoleAvatarUpload(request, response, home)
      : serveCustomRoleAvatar(
          request,
          response,
          home,
          decodeURIComponent(pathname.slice("/role-avatars/custom/".length)),
        ));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const upload = (body: Buffer, type = "application/octet-stream") =>
    fetch(`${base}/api/codexhost/roles/avatar`, {
      method: "POST",
      headers: { "content-type": type },
      body,
    });
  return { home, base, upload };
}

it("stores PNG, JPEG, and WebP avatars by magic bytes and serves them immutably", async (t) => {
  const { home, base, upload } = await server(t);
  for (const [body, extension, type] of [
    [PNG, "png", "image/png"],
    [JPEG, "jpg", "image/jpeg"],
    [WEBP, "webp", "image/webp"],
  ] as const) {
    // The declared type is not trusted; the bytes decide the extension.
    const response = await upload(body, extension === "png" ? "image/webp" : undefined);
    assert.equal(response.status, 200);
    const value = (await response.json()) as { avatar: string; url: string };
    const filename = value.avatar.slice("custom:".length);
    assert.match(filename, new RegExp(`^[0-9a-f-]{36}\\.${extension}$`, "u"));
    assert.equal(value.url, `/role-avatars/custom/${filename}`);
    const read = await fetch(base + value.url);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("content-type"), type);
    assert.equal(read.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.equal(read.headers.get("content-security-policy"), "sandbox; default-src 'none'");
    assert.equal(read.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), body);
  }
  // Only final files remain; temporary writes are renamed into place.
  assert.equal(readdirSync(join(home, "role-avatars")).length, 3);
});

it("rejects mismatched, oversized, and unsupported uploads without writing", async (t) => {
  const { home, upload } = await server(t);
  const text = await upload(Buffer.from("<svg>not an image</svg>"), "image/png");
  assert.equal(text.status, 415);
  assert.ok(((await text.json()) as { error: string }).error);
  assert.equal((await upload(PNG, "image/svg+xml")).status, 415);
  assert.equal((await upload(PNG, "text/plain")).status, 415);
  assert.equal((await upload(Buffer.alloc(0))).status, 400);
  const large = Buffer.concat([PNG, Buffer.alloc(ROLE_AVATAR_MAX_BYTES)]);
  assert.equal((await upload(large)).status, 413);
  assert.equal(existsSync(join(home, "role-avatars")), false);
});

it("answers invalid or traversal avatar names with 404 and never reads outside the directory", async (t) => {
  const { home, base } = await server(t);
  writeFileSync(join(home, "secret.png"), PNG);
  for (const path of [
    "..%2Fsecret.png",
    "../secret.png",
    "secret.svg",
    "a.b.png",
    "missing.png",
    "%2E%2E%2Fsecret.png",
  ]) {
    const response = await fetch(`${base}/role-avatars/custom/${path}`);
    assert.equal(response.status, 404, path);
  }
  const post = await fetch(`${base}/role-avatars/custom/x.png`, { method: "DELETE" });
  assert.equal(post.status, 405);
});

it("proxies only bounded authenticated custom Peer images", async (t) => {
  const upstream = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer fixture-peer-token") {
      response.writeHead(401).end();
      return;
    }
    switch (request.url) {
      case "/role-avatars/custom/portrait.png":
        response.writeHead(200, { "content-type": "image/png", "x-upstream": "private" }).end(PNG);
        break;
      case "/role-avatars/custom/not-image.png":
        response.writeHead(200, { "content-type": "text/html" }).end(PNG);
        break;
      case "/role-avatars/custom/oversized.png":
        response.writeHead(200, { "content-type": "image/png" });
        response.write(PNG);
        response.end(Buffer.alloc(ROLE_AVATAR_MAX_BYTES));
        break;
      case "/role-avatars/custom/server-error.png":
        response.writeHead(502).end();
        break;
      default:
        response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const now = new Date().toISOString();
  const peer = new PeerHostClient(
    {
      peerId: "fixture",
      name: "Fixture",
      origin: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      token: "fixture-peer-token",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    },
    () => {},
    { allowLoopback: true },
  );
  peer.state = "connected";
  const proxy = createServer((request, response) => {
    void servePeerRoleAvatar(request, response, request.url ?? "", {
      client: (hostId) => (hostId === "remote-peer:fixture" ? peer : undefined),
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/role-avatars/peer/`;
  const image = await fetch(`${base}%66ixture/custom/portrait.png`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(image.headers.has("x-upstream"), false);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
  const head = await fetch(`${base}fixture/custom/portrait.png`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  for (const path of [
    "unknown/custom/portrait.png",
    "fixture/custom/..%2Fportrait.png",
    "fixture/custom/%ZZ.png",
    "fixture/custom/not-image.png",
    "fixture/custom/oversized.png",
    "fixture/custom/missing.png",
  ]) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  assert.equal((await fetch(`${base}fixture/custom/server-error.png`)).status, 503);
  peer.state = "disconnected";
  const offline = await fetch(`${base}fixture/custom/portrait.png`);
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get("cache-control"), "no-store");
  peer.state = "connected";
  const recovered = await fetch(`${base}fixture/custom/portrait.png`);
  assert.equal(recovered.status, 200);
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), PNG);
});

it("fetches, validates, caches, and serves curated catalog avatars with mirror fallback", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "role-catalog-avatars-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let mirrorHits = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("https://primary.example/")) {
      return new Response("down", { status: 503 });
    }
    if (url === "https://mirror.example/curated-otter.png") {
      mirrorHits += 1;
      return new Response(PNG, { status: 200 });
    }
    if (url === "https://mirror.example/bad.png") {
      return new Response("<svg/>", { status: 200 });
    }
    return new Response("missing", { status: 404 });
  };
  const http = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    const filename = decodeURIComponent(pathname.slice("/role-avatars/catalog/".length));
    void serveCatalogRoleAvatar(request, response, home, filename, {
      baseUrls: ["https://primary.example", "https://mirror.example"],
      fetchImpl,
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const first = await fetch(`${base}/role-avatars/catalog/curated-otter.png`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "image/png");
  assert.equal(first.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), PNG);
  assert.equal(mirrorHits, 1);

  // Second request hits local disk cache without refetching upstream.
  const second = await fetch(`${base}/role-avatars/catalog/curated-otter.png`);
  assert.equal(second.status, 200);
  assert.equal(mirrorHits, 1);

  // Invalid magic bytes and path traversal are rejected with 404.
  assert.equal((await fetch(`${base}/role-avatars/catalog/bad.png`)).status, 404);
  assert.equal((await fetch(`${base}/role-avatars/catalog/..%2Fsecret.png`)).status, 404);
});

it("races catalog avatar mirrors in parallel and aborts stalled sources", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "role-catalog-avatars-race-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let stalledAborted = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://stalled.example/")) {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          stalledAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }
    if (url === "https://fast.example/curated-otter.png") {
      return new Response(PNG, { status: 200 });
    }
    return new Response("missing", { status: 404 });
  };
  const http = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    const filename = decodeURIComponent(pathname.slice("/role-avatars/catalog/".length));
    void serveCatalogRoleAvatar(request, response, home, filename, {
      baseUrls: ["https://stalled.example", "https://fast.example"],
      fetchImpl,
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const res = await fetch(`${base}/role-avatars/catalog/curated-otter.png`);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  assert.equal(stalledAborted, true);
});
