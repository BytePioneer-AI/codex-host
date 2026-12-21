/** Production Web UI bundle acceptance: entry shell, SRI manifest, settings script, and pre-compression. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { it } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { packReleaseWeb } from "../../src/pack-release.ts";
import { IMMUTABLE_CACHE } from "../../src/static-response.ts";
import { startServer } from "../support/server.ts";

const serverRoot = resolve(import.meta.dirname, "../..");
const repoRoot = resolve(serverRoot, "../..");
const webUiRoot = join(repoRoot, "apps/web-ui");
const distRoot = join(webUiRoot, "apps/web/dist");
const rendererSettingsSource = join(repoRoot, "packages/renderer-extension/dist/web-settings.js");

const COMPRESSION_THRESHOLD = 1024;
const COMPRESSIBLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".svg",
  ".json",
  ".webmanifest",
]);

function sha256Sri(bytes: Buffer): string {
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolvePromise, reject) => {
    const req = httpGet(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolvePromise({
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

it(
  "serves the built Web UI and preserves its assets, integrity and compression in release packaging",
  { timeout: 60_000 },
  async (t) => {
    assert.equal(
      existsSync(join(distRoot, "index.html")),
      true,
      "Expected built apps/web-ui/apps/web/dist/index.html (run npm run build:web:ui first)",
    );
    assert.equal(existsSync(join(distRoot, "asset-integrity.json")), true);
    assert.equal(existsSync(join(distRoot, "codexhost-settings.js")), true);
    assert.equal(existsSync(rendererSettingsSource), true);

    const manifestText = readFileSync(join(distRoot, "asset-integrity.json"), "utf8");
    const manifest = JSON.parse(manifestText) as Record<string, string>;
    const keys = Object.keys(manifest);
    assert.ok(keys.length > 0, "asset-integrity.json must not be empty");
    assert.ok(
      keys.some((name) => /^\/assets\/excel-worker-[\w-]+\.js$/u.test(name)),
      "The Excel parser must ship in the release bundle with an integrity entry",
    );
    assert.deepEqual(
      keys,
      [...keys].sort((left, right) => left.localeCompare(right)),
      "asset-integrity.json keys must be deterministically sorted",
    );

    // 1. Every entry in asset-integrity.json exists on disk and matches its SHA-256 SRI digest.
    for (const [assetPath, expectedSri] of Object.entries(manifest)) {
      assert.ok(assetPath.startsWith("/"), `Invalid manifest key ${assetPath}`);
      const diskPath = join(distRoot, assetPath.slice(1));
      assert.equal(existsSync(diskPath), true, `Missing asset listed in manifest: ${assetPath}`);
      const actualSri = sha256Sri(readFileSync(diskPath));
      assert.equal(actualSri, expectedSri, `SRI mismatch for ${assetPath}`);
    }

    // 2. codexhost-settings.js matches renderer-extension/dist/web-settings.js and has valid SRI.
    const settingsBytes = readFileSync(join(distRoot, "codexhost-settings.js"));
    assert.ok(settingsBytes.byteLength > 0);
    assert.deepEqual(settingsBytes, readFileSync(rendererSettingsSource));
    assert.equal(manifest["/codexhost-settings.js"], sha256Sri(settingsBytes));

    // 3. index.html references hashed /assets/* tags with matching integrity attributes.
    const indexHtml = readFileSync(join(distRoot, "index.html"), "utf8");
    assert.match(indexHtml, /<title>CodexHost<\/title>/u);
    const taggedAssets = [
      ...indexHtml.matchAll(
        /<(?:script|link)\b[^>]*\b(?:src|href)=["'](?:\.\/)?(assets\/[^"']+\.(?:m?js|css))["'][^>]*>/gu,
      ),
    ];
    assert.ok(taggedAssets.length > 0, "index.html must reference built /assets/* chunks");
    let entryJsAsset: string | undefined;
    for (const [tag, relPath] of taggedAssets) {
      const normalized = `/${relPath}`;
      if (normalized.endsWith(".js") && entryJsAsset === undefined) entryJsAsset = normalized;
      const expectedSri = manifest[normalized];
      assert.ok(expectedSri, `Missing manifest entry for index.html asset ${normalized}`);
      assert.ok(
        tag.includes(`integrity="${expectedSri}"`),
        `Tag for ${normalized} is missing matching integrity attribute: ${tag}`,
      );
      assert.match(tag, /\bcrossorigin\b/u);
    }
    assert.ok(entryJsAsset, "index.html must include at least one JS entry chunk");

    // 4. Pre-compressed .br and .gz sibling replicas exist for eligible files and decompress cleanly.
    const allFiles = globSync("**/*", { cwd: distRoot }).map((rel) => rel.replaceAll("\\", "/"));
    for (const rel of allFiles) {
      assert.equal(rel.endsWith(".map.br") || rel.endsWith(".map.gz"), false, rel);
      assert.equal(rel.endsWith(".br.br") || rel.endsWith(".gz.gz"), false, rel);
    }
    const eligible = allFiles.filter((rel) => {
      if (rel.endsWith(".map") || rel.endsWith(".br") || rel.endsWith(".gz")) return false;
      if (!COMPRESSIBLE_EXTENSIONS.has(extname(rel).toLowerCase())) return false;
      const st = statSync(join(distRoot, rel));
      return st.isFile() && st.size >= COMPRESSION_THRESHOLD;
    });
    assert.ok(eligible.length > 0, "Expected pre-compressed static assets >= 1 KiB");
    assert.ok(eligible.includes("codexhost-settings.js"));
    assert.ok(eligible.includes(entryJsAsset.slice(1)));

    const app = mkdtempSync(join(tmpdir(), "codexhost-web-release-"));
    t.after(() => rmSync(app, { recursive: true, force: true }));
    await packReleaseWeb({
      root: repoRoot,
      app,
      browserBuild: webUiRoot,
      platform: process.platform,
      architecture: process.arch,
    });
    const packedWeb = join(app, "web");
    assert.equal(readFileSync(join(packedWeb, "index.html"), "utf8"), indexHtml);
    assert.equal(readFileSync(join(packedWeb, "asset-integrity.json"), "utf8"), manifestText);
    // Built-ins are in the unified Vite bundle; plugins.json is the packed-mode marker.
    assert.ok(Array.isArray(JSON.parse(readFileSync(join(packedWeb, "plugins.json"), "utf8"))));
    assert.ok(existsSync(join(packedWeb, "client-runtime-versions.json")));
    for (const [assetPath, sri] of Object.entries(manifest)) {
      assert.equal(sha256Sri(readFileSync(join(packedWeb, assetPath.slice(1)))), sri, assetPath);
    }
    for (const option of ["--web-build-root", "--tailscale-refresh-ms"]) {
      assert.throws(
        () =>
          execFileSync(process.execPath, [join(app, "web-server.mjs"), option, "1"], {
            stdio: "pipe",
          }),
        /Unknown option/u,
      );
    }

    for (const rel of eligible) {
      const full = join(distRoot, rel);
      const raw = readFileSync(full);
      const br = readFileSync(`${full}.br`);
      const gz = readFileSync(`${full}.gz`);
      assert.deepEqual(brotliDecompressSync(br), raw, `Brotli replica mismatch for ${rel}`);
      assert.deepEqual(gunzipSync(gz), raw, `Gzip replica mismatch for ${rel}`);
      if (!rel.startsWith("preview/")) {
        assert.deepEqual(readFileSync(join(packedWeb, `${rel}.br`)), br, `Packed Brotli: ${rel}`);
        assert.deepEqual(readFileSync(join(packedWeb, `${rel}.gz`)), gz, `Packed gzip: ${rel}`);
      }
    }

    // The real Web entry serves the built bundle and negotiates its pre-compressed assets.
    const url = await startServer(
      t,
      serverRoot,
      ["--import", "tsx", "src/main.ts"],
      ["--web-build-root", webUiRoot, "--adapters", "test/fake-harness"],
    );

    const shellRes = await fetch(url);
    assert.equal(shellRes.status, 200);
    const servedHtml = await shellRes.text();
    assert.match(servedHtml, /<title>CodexHost<\/title>/u);
    assert.ok(servedHtml.includes(entryJsAsset.slice(1)));

    for (const route of ["/asset-integrity.json", "/__codexhost_asset_integrity__"]) {
      const res = await fetch(new URL(route, url));
      assert.equal(res.status, 200, route);
      assert.deepEqual(await res.json(), manifest);
    }

    const settingsBr = await rawGet(new URL("/codexhost-settings.js", url).href, {
      "accept-encoding": "br, gzip",
    });
    assert.equal(settingsBr.status, 200);
    assert.equal(settingsBr.headers["content-encoding"], "br");
    assert.equal(settingsBr.headers["cache-control"], "no-cache");
    assert.deepEqual(settingsBr.body, readFileSync(join(distRoot, "codexhost-settings.js.br")));
    assert.equal(
      sha256Sri(brotliDecompressSync(settingsBr.body)),
      manifest["/codexhost-settings.js"],
    );

    const chunkBr = await rawGet(new URL(entryJsAsset, url).href, {
      "accept-encoding": "br, gzip",
    });
    assert.equal(chunkBr.status, 200);
    assert.equal(chunkBr.headers["content-encoding"], "br");
    assert.equal(chunkBr.headers["cache-control"], IMMUTABLE_CACHE);
    assert.deepEqual(chunkBr.body, readFileSync(join(distRoot, `${entryJsAsset.slice(1)}.br`)));
  },
);
