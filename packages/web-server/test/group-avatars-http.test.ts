import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  GROUP_AVATAR_CUSTOM_PREFIX,
  GROUP_AVATAR_MAX_BYTES,
  GROUP_AVATAR_UPLOAD_PATH,
  serveCustomGroupAvatar,
  serveGroupAvatarUpload,
} from "../src/group-avatars-http.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
]);

async function server(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "group-avatars-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const http = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    void (pathname === GROUP_AVATAR_UPLOAD_PATH
      ? serveGroupAvatarUpload(request, response, home)
      : serveCustomGroupAvatar(
          request,
          response,
          home,
          decodeURIComponent(pathname.slice(GROUP_AVATAR_CUSTOM_PREFIX.length)),
        ));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const upload = (body: Buffer, type = "application/octet-stream") =>
    fetch(`${base}${GROUP_AVATAR_UPLOAD_PATH}`, {
      method: "POST",
      headers: { "content-type": type },
      body,
    });
  return { home, base, upload };
}

it("stores PNG, JPEG, and WebP group avatars by magic bytes and serves them immutably", async (t) => {
  const { home, base, upload } = await server(t);
  for (const [body, extension, type] of [
    [PNG, "png", "image/png"],
    [JPEG, "jpg", "image/jpeg"],
    [WEBP, "webp", "image/webp"],
  ] as const) {
    // Declared MIME is not trusted; magic bytes decide the stored extension.
    const response = await upload(body, extension === "png" ? "image/webp" : undefined);
    assert.equal(response.status, 200);
    const value = (await response.json()) as { avatar: string; url: string };
    const filename = value.avatar.slice("custom:".length);
    assert.match(filename, new RegExp(`^[0-9a-f-]{36}\\.${extension}$`, "u"));
    assert.equal(value.url, `${GROUP_AVATAR_CUSTOM_PREFIX}${filename}`);
    const read = await fetch(base + value.url);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("content-type"), type);
    assert.equal(read.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.equal(read.headers.get("content-security-policy"), "sandbox; default-src 'none'");
    assert.equal(read.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), body);

    const head = await fetch(base + value.url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(body.length));
  }
  assert.equal(readdirSync(join(home, "group-avatars")).length, 3);
});

it("rejects mismatched, oversized, and unsupported group avatar uploads without writing", async (t) => {
  const { home, upload } = await server(t);
  const svg = await upload(Buffer.from("<svg>not allowed</svg>"), "image/png");
  assert.equal(svg.status, 415);
  assert.ok(((await svg.json()) as { error: string }).error);
  assert.equal((await upload(PNG, "image/svg+xml")).status, 415);
  assert.equal((await upload(PNG, "text/plain")).status, 415);
  assert.equal((await upload(Buffer.alloc(0))).status, 400);
  const large = Buffer.concat([PNG, Buffer.alloc(GROUP_AVATAR_MAX_BYTES)]);
  assert.equal((await upload(large)).status, 413);
  assert.equal(existsSync(join(home, "group-avatars")), false);
});

it("answers invalid, traversal, or forged-magic group avatar reads with 404 and rejects non-GET/HEAD with 405", async (t) => {
  const { home, base } = await server(t);
  writeFileSync(join(home, "secret.png"), PNG);
  mkdirSync(join(home, "group-avatars"), { recursive: true });
  writeFileSync(join(home, "group-avatars", "forged.png"), Buffer.from("<html>xss</html>"));

  for (const path of ["..%2Fsecret.png", "forged.png", "bad name.png", "icon.svg", "missing.png"]) {
    const response = await fetch(`${base}${GROUP_AVATAR_CUSTOM_PREFIX}${path}`);
    assert.equal(response.status, 404, path);
  }
  const del = await fetch(`${base}${GROUP_AVATAR_CUSTOM_PREFIX}x.png`, { method: "DELETE" });
  assert.equal(del.status, 405);
});
