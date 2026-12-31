import { createHash } from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  RELEASE_MANIFEST_FILENAME,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  buildReleaseManifest,
  parseReleaseManifestArguments,
  runReleaseManifestCli,
  writeReleaseManifest,
} from "../../scripts/release/release-manifest.mjs";
import {
  CNB_API_ACCEPT,
  DEFAULT_KEEP_RELEASES,
  DEFAULT_TARGET_COMMITISH,
  compareReleasesNewestFirst,
  parseSemverTag,
  parseSyncCnbArguments,
  resolveMakeLatest,
  runSyncCnbCli,
  sanitizeForLog,
  sanitizeUrlForLog,
  selectReleasesToPrune,
  syncCnbRelease,
} from "../../scripts/release/sync-cnb.mjs";

const activeCleanup = [];

afterEach(async () => {
  while (activeCleanup.length > 0) {
    const cleanup = activeCleanup.pop();
    await cleanup();
  }
});

async function createTempDir(prefix = "codexhost-cnb-sync-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  activeCleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  activeCleanup.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.once("error", reject);
    req.once("end", () => resolve(Buffer.concat(chunks)));
  });
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function createFakeSleep() {
  const delays = [];
  return {
    delays,
    sleep: async (ms) => {
      delays.push(ms);
    },
  };
}

describe("release-manifest generator", () => {
  it("computes exact byte sizes and lowercase sha256 digests and excludes release-manifest.json", async () => {
    const dir = await createTempDir("codexhost-manifest-");
    const dmgBytes = Buffer.from("fake-macos-dmg-payload-bytes", "utf8");
    const exeBytes = Buffer.from("fake-windows-exe-payload-bytes-12345", "utf8");
    const notesPath = path.join(dir, "notes.md");
    const assetsDir = path.join(dir, "assets");
    await mkdir(assetsDir);
    await writeFile(path.join(assetsDir, "zzz-codexhost-0.45.0-windows-x64.exe"), exeBytes);
    await writeFile(path.join(assetsDir, "codexhost-0.45.0-macos-arm64.dmg"), dmgBytes);
    await writeFile(path.join(assetsDir, RELEASE_MANIFEST_FILENAME), '{"stale":true}\n');
    await writeFile(notesPath, "## Highlights\n- CNB mirror sync\n", "utf8");

    const outputPath = path.join(dir, "out", RELEASE_MANIFEST_FILENAME);
    const manifest = await runReleaseManifestCli([
      "--tag",
      "v0.45.0",
      "--name",
      "codexhost 0.45.0",
      "--notes-file",
      notesPath,
      "--published-at",
      "2026-12-13T12:00:00Z",
      "--prerelease=false",
      "--dir",
      assetsDir,
      "--output",
      outputPath,
    ]);

    expect(manifest).toEqual({
      schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
      tagName: "v0.45.0",
      version: "0.45.0",
      name: "codexhost 0.45.0",
      body: "## Highlights\n- CNB mirror sync\n",
      publishedAt: "2026-12-13T12:00:00.000Z",
      prerelease: false,
      assets: [
        {
          name: "codexhost-0.45.0-macos-arm64.dmg",
          size: dmgBytes.length,
          sha256: sha256Hex(dmgBytes),
        },
        {
          name: "zzz-codexhost-0.45.0-windows-x64.exe",
          size: exeBytes.length,
          sha256: sha256Hex(exeBytes),
        },
      ],
    });
    expect(manifest.assets.every((asset) => /^[0-9a-f]{64}$/u.test(asset.sha256))).toBe(true);

    const written = JSON.parse(await readFile(outputPath, "utf8"));
    expect(written).toEqual(manifest);
  });

  it("rejects empty asset files, duplicate basenames, and invalid CLI combinations", async () => {
    const dir = await createTempDir("codexhost-manifest-err-");
    const emptyFile = path.join(dir, "empty.dmg");
    const nestedA = path.join(dir, "a", "dup.dmg");
    const nestedB = path.join(dir, "b", "dup.dmg");
    await mkdir(path.dirname(nestedA), { recursive: true });
    await mkdir(path.dirname(nestedB), { recursive: true });
    await writeFile(emptyFile, Buffer.alloc(0));
    await writeFile(nestedA, Buffer.from("a"));
    await writeFile(nestedB, Buffer.from("b"));

    await expect(buildReleaseManifest({ tagName: "v0.45.0", files: [emptyFile] })).rejects.toThrow(
      "release asset is empty",
    );

    await expect(
      buildReleaseManifest({ tagName: "v0.45.0", files: [nestedA, nestedB] }),
    ).rejects.toThrow('duplicate release asset filename "dup.dmg"');

    expect(() =>
      parseReleaseManifestArguments(["--tag", "v0.45.0", "--body", "a", "--notes-file", "b", "x"]),
    ).toThrow("--body and --notes-file cannot be combined");
  });

  it("refuses to overwrite an input release asset when --output collides with it", async () => {
    const dir = await createTempDir("codexhost-manifest-collide-");
    const assetPath = path.join(dir, "codexhost-0.45.0-macos-arm64.dmg");
    const originalBytes = Buffer.from("original-dmg-bytes-must-survive", "utf8");
    await writeFile(assetPath, originalBytes);

    await expect(
      runReleaseManifestCli(["--tag", "v0.45.0", "--output", assetPath, assetPath]),
    ).rejects.toThrow("--output path collides with input release asset");

    expect(await readFile(assetPath)).toEqual(originalBytes);
  });

  it("embeds version-matched announcementVisuals, omits mismatched/missing/all-null files, and rejects invalid visuals", async () => {
    const dir = await createTempDir("codexhost-manifest-visuals-");
    const assetPath = path.join(dir, "codexhost-0.67.0-macos-arm64.dmg");
    await writeFile(assetPath, Buffer.from("dmg-payload", "utf8"));

    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 88"><rect x="4" y="4" width="152" height="80" fill="var(--announcement-mini-surface)"/></svg>';

    // Missing file is ignored cleanly.
    const silentStdout = { write() {} };
    const missingManifest = await runReleaseManifestCli(
      [
        "--tag",
        "v0.67.0",
        "--announcement-visuals",
        path.join(dir, "does-not-exist.json"),
        assetPath,
      ],
      { stdout: silentStdout },
    );
    expect(missingManifest).not.toHaveProperty("announcementVisuals");

    // Matching version embeds non-null language arrays and omits empty/all-null language arrays.
    const matchingPath = path.join(dir, "visuals-match.json");
    await writeFile(
      matchingPath,
      JSON.stringify({
        version: "0.67.0",
        zh: [validSvg, null],
        en: [null, null],
      }),
      "utf8",
    );
    const matchedManifest = await runReleaseManifestCli(
      ["--tag", "v0.67.0", `--announcement-visuals=${matchingPath}`, assetPath],
      { stdout: silentStdout },
    );
    expect(matchedManifest.announcementVisuals).toEqual({
      zh: [validSvg, null],
    });

    // All-null across both languages omits announcementVisuals altogether.
    const allNullPath = path.join(dir, "visuals-null.json");
    await writeFile(allNullPath, JSON.stringify({ version: "0.67.0", zh: [null], en: [] }), "utf8");
    const allNullManifest = await buildReleaseManifest({
      tagName: "v0.67.0",
      files: [assetPath],
      announcementVisualsFile: allNullPath,
    });
    expect(allNullManifest).not.toHaveProperty("announcementVisuals");

    // Mismatched version omits announcementVisuals so patch releases never inherit stale visuals.
    const mismatchedManifest = await buildReleaseManifest({
      tagName: "v0.67.1",
      files: [assetPath],
      announcementVisualsFile: matchingPath,
    });
    expect(mismatchedManifest).not.toHaveProperty("announcementVisuals");

    // Invalid JSON is rejected.
    const badJsonPath = path.join(dir, "visuals-bad.json");
    await writeFile(badJsonPath, "{not-valid-json", "utf8");
    await expect(
      buildReleaseManifest({
        tagName: "v0.67.0",
        files: [assetPath],
        announcementVisualsFile: badJsonPath,
      }),
    ).rejects.toThrow("invalid JSON in announcement visuals file");

    // Oversized SVG (> 8192 UTF-8 bytes) is rejected.
    const oversizedPath = path.join(dir, "visuals-oversized.json");
    await writeFile(
      oversizedPath,
      JSON.stringify({
        version: "0.67.0",
        zh: [`<svg>${"汉".repeat(2_800)}</svg>`],
      }),
      "utf8",
    );
    await expect(
      buildReleaseManifest({
        tagName: "v0.67.0",
        files: [assetPath],
        announcementVisualsFile: oversizedPath,
      }),
    ).rejects.toThrow("exceeds 8192 UTF-8 bytes");

    // Too many entries (> 12) or empty string entries are rejected.
    const tooManyPath = path.join(dir, "visuals-too-many.json");
    await writeFile(
      tooManyPath,
      JSON.stringify({ version: "0.67.0", zh: Array(13).fill(null) }),
      "utf8",
    );
    await expect(
      buildReleaseManifest({
        tagName: "v0.67.0",
        files: [assetPath],
        announcementVisualsFile: tooManyPath,
      }),
    ).rejects.toThrow("exceeds maximum of 12 entries");

    const emptyEntryPath = path.join(dir, "visuals-empty-entry.json");
    await writeFile(emptyEntryPath, JSON.stringify({ version: "0.67.0", en: ["   "] }), "utf8");
    await expect(
      buildReleaseManifest({
        tagName: "v0.67.0",
        files: [assetPath],
        announcementVisualsFile: emptyEntryPath,
      }),
    ).rejects.toThrow("must be null or a non-empty string");
  });
});

describe("CNB release ordering, pruning, and sanitization", () => {
  it("handles non-semver and malformed tags safely without throwing and preserves transitivity", () => {
    expect(parseSemverTag("v0.45.0")).toEqual({ major: 0, minor: 45, patch: 0, prerelease: [] });
    expect(parseSemverTag("0.45.1-beta.2")).toEqual({
      major: 0,
      minor: 45,
      patch: 1,
      prerelease: ["beta", 2],
    });
    expect(parseSemverTag("v01.2.3")).toBeNull();
    expect(parseSemverTag("v1.2")).toBeNull();
    expect(parseSemverTag("nightly-20261213")).toBeNull();
    expect(parseSemverTag("")).toBeNull();
    expect(parseSemverTag(null)).toBeNull();
    expect(parseSemverTag(undefined)).toBeNull();

    const mixed = [
      { id: "1", tag_name: "nightly-old", published_at: "2026-12-01T00:00:00Z" },
      { id: "2", tag_name: "v0.44.0", published_at: "2026-12-10T00:00:00Z" },
      { id: "3", tag_name: "v0.45.0", published_at: "2026-12-05T00:00:00Z" },
      { id: "4", tag_name: "nightly-new", published_at: "2026-12-12T00:00:00Z" },
      { id: "5", tag_name: "not-semver-no-date", published_at: "" },
      { id: "6", tag_name: null, created_at: "invalid-date" },
    ];

    const sorted = [...mixed].sort(compareReleasesNewestFirst);
    expect(sorted.map((item) => item.id)).toEqual(["3", "2", "4", "1", "5", "6"]);

    // Verify transitivity across all triples in the sorted set.
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        expect(compareReleasesNewestFirst(sorted[i], sorted[j])).toBeLessThan(0);
        expect(compareReleasesNewestFirst(sorted[j], sorted[i])).toBeGreaterThan(0);
      }
    }
  });

  it("retains the latest keep formal releases, skips drafts/prereleases, and never deletes currentTag", () => {
    const releases = [
      { id: "r1", tag_name: "v0.45.0", draft: false, prerelease: false },
      { id: "r2", tag_name: "v0.44.0", draft: false, prerelease: false },
      { id: "r3", tag_name: "v0.43.0", draft: false, prerelease: false },
      { id: "r4", tag_name: "v0.42.0", draft: false, prerelease: false },
      { id: "r5", tag_name: "v0.41.0", draft: false, prerelease: false },
      { id: "r-pre", tag_name: "v0.40.0-beta.1", draft: false, prerelease: true },
      { id: "r-draft", tag_name: "v0.39.0", draft: true, prerelease: false },
      {
        id: "r-legacy",
        tag_name: "legacy-build",
        published_at: "2026-01-01T00:00:00Z",
        draft: false,
        prerelease: false,
      },
      {
        id: "r-electron-runtime",
        tag_name: "electron-runtime-v45.8.2-1",
        published_at: "2025-12-01T00:00:00Z",
        draft: false,
        prerelease: false,
      },
    ];

    // Normal sync of newest tag with keep=3 -> prune v0.42.0, v0.41.0, legacy-build (keep draft/prerelease/electron-runtime-*).
    const prunedNormal = selectReleasesToPrune(releases, { keep: 3, currentTag: "v0.45.0" });
    expect(prunedNormal.map((r) => r.tag_name)).toEqual(["v0.42.0", "v0.41.0", "legacy-build"]);

    // Backfill sync of older tag v0.41.0 with keep=3 -> NEVER delete v0.41.0 or electron-runtime-*!
    const prunedBackfill = selectReleasesToPrune(releases, { keep: 3, currentTag: "v0.41.0" });
    expect(prunedBackfill.map((r) => r.tag_name)).toEqual(["v0.42.0", "legacy-build"]);

    // Runtime skeleton releases never take over make_latest.
    expect(
      resolveMakeLatest(releases, { tag: "electron-runtime-v46.0.0-1", prerelease: false }),
    ).toBe("false");
  });

  it("redacts tokens, Bearer headers, and signed URL query parameters", () => {
    const token = "cnb_super_secret_token_987654";
    const uploadUrl =
      "https://cos.ap-shanghai.myqcloud.com/bucket/codexhost.dmg?q-sign-algorithm=sha1&q-signature=TOPSECRET";
    expect(sanitizeUrlForLog(uploadUrl)).toBe(
      "https://cos.ap-shanghai.myqcloud.com/bucket/codexhost.dmg?[redacted]",
    );

    const sanitized = sanitizeForLog(
      `Authorization: Bearer ${token} failed PUT ${uploadUrl} (raw=${token})`,
      { token },
    );
    expect(sanitized).not.toContain(token);
    expect(sanitized).not.toContain("TOPSECRET");
    expect(sanitized).not.toContain("q-sign-algorithm");
    expect(sanitized).toContain("Bearer [REDACTED]");
    expect(sanitized).toContain("?[redacted]");
    expect(sanitizeForLog(sanitized, { token })).toBe(sanitized);
  });
});

describe("CNB release sync end-to-end", () => {
  it("skips gracefully with exit 0 when CNB_TOKEN or CNB_REPO_SLUG is missing", async () => {
    const logs = [];
    const missingToken = await syncCnbRelease({
      dir: "/nonexistent",
      repo: "org/repo",
      token: "",
      log: (line) => logs.push(line),
    });
    expect(missingToken).toEqual({ skipped: true, reason: "missing CNB_TOKEN" });

    const missingRepo = await syncCnbRelease({
      dir: "/nonexistent",
      repo: "",
      token: "cnb_token_value",
      log: (line) => logs.push(line),
    });
    expect(missingRepo).toEqual({ skipped: true, reason: "missing CNB_REPO_SLUG/--repo" });

    const cliResult = await runSyncCnbCli(["--dir", "/nonexistent"], {});
    expect(cliResult.skipped).toBe(true);
    expect(parseSyncCnbArguments(["--dir", "/assets"], {}).keep).toBe(DEFAULT_KEEP_RELEASES);
  });

  it("creates release, uploads all binaries before release-manifest.json, confirms with ttl=0, and prunes old releases", async () => {
    const work = await createTempDir("codexhost-cnb-create-");
    const assetsDir = path.join(work, "assets");
    await mkdir(path.join(assetsDir, "nested-a"), { recursive: true });
    await mkdir(path.join(assetsDir, "nested-b"), { recursive: true });

    const dmgPayload = Buffer.from("macos-dmg-binary-data", "utf8");
    const zzzPayload = Buffer.from("windows-zzz-binary-data", "utf8");
    const dmgPath = path.join(assetsDir, "nested-a", "codexhost-0.45.0-macos-arm64.dmg");
    const zzzPath = path.join(assetsDir, "nested-b", "zzz-codexhost-0.45.0-windows-x64.exe");
    const ignoredNpmPath = path.join(assetsDir, "codexhost-cli-0.45.0.tgz");
    await writeFile(dmgPath, dmgPayload);
    await writeFile(zzzPath, zzzPayload);
    await writeFile(ignoredNpmPath, Buffer.from("npm-tarball-should-not-upload", "utf8"));

    const manifestPath = path.join(work, RELEASE_MANIFEST_FILENAME);
    const manifest = await buildReleaseManifest({
      tagName: "v0.45.0",
      name: "codexhost 0.45.0",
      body: "Release notes for v0.45.0",
      publishedAt: "2026-12-13T10:00:00Z",
      prerelease: false,
      files: [dmgPath, zzzPath],
    });
    await writeReleaseManifest(manifestPath, manifest);

    const token = "cnb_test_secret_token_abc";
    const events = [];
    const uploadedBodies = new Map();
    const deletedIds = [];

    const existingReleases = [
      { id: "rel-44", tag_name: "v0.44.0", draft: false, prerelease: false },
      { id: "rel-43", tag_name: "v0.43.0", draft: false, prerelease: false },
      { id: "rel-42", tag_name: "v0.42.0", draft: false, prerelease: false },
      { id: "rel-pre", tag_name: "v0.41.0-rc.1", draft: false, prerelease: true },
    ];

    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      const bodyBuffer = await readRequestBody(req);

      if (url.pathname === "/org/codex-host/-/releases/tags/v0.45.0" && req.method === "GET") {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        expect(req.headers.accept).toBe(CNB_API_ACCEPT);
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errmsg: "not found" }));
        return;
      }

      if (url.pathname === "/org/codex-host/-/releases" && req.method === "POST") {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        expect(payload).toEqual({
          tag_name: "v0.45.0",
          target_commitish: DEFAULT_TARGET_COMMITISH,
          name: "codexhost 0.45.0",
          body: "Release notes for v0.45.0",
          draft: true,
          prerelease: false,
          make_latest: "false",
        });
        events.push("create-draft-release");
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-45", tag_name: "v0.45.0", draft: true }));
        return;
      }

      if (url.pathname === "/org/codex-host/-/releases/rel-45" && req.method === "PATCH") {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        expect(payload).toEqual({
          name: "codexhost 0.45.0",
          body: "Release notes for v0.45.0",
          draft: false,
          prerelease: false,
          make_latest: "true",
        });
        events.push("publish-release");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-45", tag_name: "v0.45.0", draft: false }));
        return;
      }

      if (
        url.pathname === "/org/codex-host/-/releases/rel-45/asset-upload-url" &&
        req.method === "POST"
      ) {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        expect(payload.overwrite).toBe(true);
        expect(payload.ttl).toBe(0);
        events.push(`init:${payload.asset_name}`);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            expires_in_sec: 3600,
            upload_url: `${apiBaseUrl}/cos-upload/${encodeURIComponent(payload.asset_name)}?q-signature=SECRET_SIG_123`,
            verify_url: `/org/codex-host/-/releases/rel-45/asset-upload-confirmation/tok123/${encodeURIComponent(payload.asset_name)}`,
          }),
        );
        return;
      }

      if (url.pathname.startsWith("/cos-upload/") && req.method === "PUT") {
        // Pre-signed COS upload MUST NOT receive the CNB Bearer token.
        expect(req.headers.authorization).toBeUndefined();
        const assetName = decodeURIComponent(url.pathname.slice("/cos-upload/".length));
        expect(Number(req.headers["content-length"])).toBe(bodyBuffer.length);
        uploadedBodies.set(assetName, bodyBuffer);
        events.push(`put:${assetName}`);
        res.writeHead(200);
        res.end();
        return;
      }

      if (
        url.pathname.startsWith("/org/codex-host/-/releases/rel-45/asset-upload-confirmation/") &&
        req.method === "POST"
      ) {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        expect(url.searchParams.get("ttl")).toBe("0");
        const assetName = decodeURIComponent(url.pathname.split("/").pop());
        events.push(`verify:${assetName}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (url.pathname === "/org/codex-host/-/releases" && req.method === "GET") {
        const page = Number(url.searchParams.get("page") || "1");
        const pageSize = Number(url.searchParams.get("page_size") || "2");
        const slice = existingReleases.slice((page - 1) * pageSize, page * pageSize);
        events.push(`list:page=${page}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(slice));
        return;
      }

      if (url.pathname.startsWith("/org/codex-host/-/releases/") && req.method === "DELETE") {
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        const id = decodeURIComponent(url.pathname.split("/").pop());
        deletedIds.push(id);
        events.push(`delete:${id}`);
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(500);
      res.end(`unexpected ${req.method} ${req.url}`);
    });

    const logs = [];
    const warnings = [];
    const result = await syncCnbRelease({
      dir: assetsDir,
      manifestPath,
      repo: "org/codex-host",
      token,
      keep: 2,
      pageSize: 2,
      apiBaseUrl,
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
    });

    expect(result).toEqual({
      skipped: false,
      dryRun: false,
      repo: "org/codex-host",
      tag: "v0.45.0",
      releaseId: "rel-45",
      action: "create",
      uploadedAssets: [
        "codexhost-0.45.0-macos-arm64.dmg",
        "zzz-codexhost-0.45.0-windows-x64.exe",
        RELEASE_MANIFEST_FILENAME,
      ],
      prunedTags: ["v0.43.0", "v0.42.0"],
      pruneWarnings: [],
    });

    // Exact order: list is fetched once and reused for pruning (no duplicate list pass),
    // release starts as draft, binaries (even zzz-*) are uploaded and verified BEFORE
    // release-manifest.json, release is published via PATCH only after manifest verifies,
    // and DELETE pruning runs last.
    expect(events).toEqual([
      "list:page=1",
      "list:page=2",
      "list:page=3",
      "create-draft-release",
      "init:codexhost-0.45.0-macos-arm64.dmg",
      "put:codexhost-0.45.0-macos-arm64.dmg",
      "verify:codexhost-0.45.0-macos-arm64.dmg",
      "init:zzz-codexhost-0.45.0-windows-x64.exe",
      "put:zzz-codexhost-0.45.0-windows-x64.exe",
      "verify:zzz-codexhost-0.45.0-windows-x64.exe",
      `init:${RELEASE_MANIFEST_FILENAME}`,
      `put:${RELEASE_MANIFEST_FILENAME}`,
      `verify:${RELEASE_MANIFEST_FILENAME}`,
      "publish-release",
      "delete:rel-43",
      "delete:rel-42",
    ]);

    expect(uploadedBodies.get("codexhost-0.45.0-macos-arm64.dmg")).toEqual(dmgPayload);
    expect(uploadedBodies.get("zzz-codexhost-0.45.0-windows-x64.exe")).toEqual(zzzPayload);
    expect(uploadedBodies.has("codexhost-cli-0.45.0.tgz")).toBe(false);
    expect(deletedIds).toEqual(["rel-43", "rel-42"]);
    expect(warnings).toEqual([]);
    expect(logs.join("\n")).not.toContain(token);
    expect(logs.join("\n")).not.toContain("SECRET_SIG_123");
  });

  it("reuses and patches an existing release idempotently and tolerates prune failures", async () => {
    const work = await createTempDir("codexhost-cnb-update-");
    const binPath = path.join(work, "codexhost-0.45.0-linux-x64.tar.gz");
    await writeFile(binPath, Buffer.from("linux-archive", "utf8"));
    const manifestPath = path.join(work, RELEASE_MANIFEST_FILENAME);
    await writeReleaseManifest(
      manifestPath,
      await buildReleaseManifest({
        tagName: "v0.45.0",
        body: "Updated release notes",
        prerelease: true,
        files: [binPath],
      }),
    );

    let patchedBody = null;
    let createCalls = 0;
    const token = "cnb_patch_token";

    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      const bodyBuffer = await readRequestBody(req);

      if (url.pathname === "/org/repo/-/releases/tags/v0.45.0" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "existing-45", tag_name: "v0.45.0" }));
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "POST") {
        createCalls += 1;
        res.writeHead(500);
        res.end();
        return;
      }
      if (url.pathname === "/org/repo/-/releases/existing-45" && req.method === "PATCH") {
        patchedBody = JSON.parse(bodyBuffer.toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (
        url.pathname === "/org/repo/-/releases/existing-45/asset-upload-url" &&
        req.method === "POST"
      ) {
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_url: `${apiBaseUrl}/upload/${encodeURIComponent(payload.asset_name)}?sig=abc`,
            verify_url: `${apiBaseUrl}/verify/${encodeURIComponent(payload.asset_name)}`,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/upload/") && req.method === "PUT") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.startsWith("/verify/") && req.method === "POST") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        // Simulate permanent prune list failure -> must only warn, not fail sync.
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errmsg: "forbidden list" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const warnings = [];
    const result = await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token,
      apiBaseUrl,
      log: () => {},
      warn: (line) => warnings.push(line),
    });

    expect(createCalls).toBe(0);
    expect(patchedBody).toEqual({
      name: "v0.45.0",
      body: "Updated release notes",
      draft: false,
      prerelease: true,
      make_latest: "false",
    });
    expect(result.action).toBe("update");
    expect(result.releaseId).toBe("existing-45");
    expect(result.uploadedAssets).toEqual([
      "codexhost-0.45.0-linux-x64.tar.gz",
      RELEASE_MANIFEST_FILENAME,
    ]);
    expect(result.pruneWarnings).toHaveLength(1);
    expect(warnings[0]).toContain("failed to list CNB releases for pruning");
  });

  it("retries transient 503/429 errors with backoff and sanitizes secrets/query params in warnings and errors", async () => {
    const work = await createTempDir("codexhost-cnb-retry-");
    const binPath = path.join(work, "codexhost-0.45.0-android.apk");
    await writeFile(binPath, Buffer.from("android-apk-bytes", "utf8"));
    const manifestPath = path.join(work, RELEASE_MANIFEST_FILENAME);
    await writeReleaseManifest(
      manifestPath,
      await buildReleaseManifest({
        tagName: "v0.45.0",
        files: [binPath],
      }),
    );

    const token = "cnb_ultra_secret_token_xyz";
    let putAttempts = 0;
    let initAttempts = 0;

    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      const bodyBuffer = await readRequestBody(req);

      if (url.pathname === "/org/repo/-/releases/tags/v0.45.0" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-retry", tag_name: "v0.45.0" }));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/rel-retry" && req.method === "PATCH") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (
        url.pathname === "/org/repo/-/releases/rel-retry/asset-upload-url" &&
        req.method === "POST"
      ) {
        initAttempts += 1;
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_url: `${apiBaseUrl}/cos/${encodeURIComponent(payload.asset_name)}?q-signature=SUPER_SECRET_SIG_${initAttempts}&token=${token}`,
            verify_url: `${apiBaseUrl}/verify/${encodeURIComponent(payload.asset_name)}?verify_sig=VERIFY_SECRET_${initAttempts}`,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/cos/") && req.method === "PUT") {
        putAttempts += 1;
        if (putAttempts === 1) {
          res.writeHead(429, { "Retry-After": "2" });
          res.end(`rate limited with token ${token}`);
          return;
        }
        if (putAttempts === 2) {
          res.writeHead(503);
          res.end("backend temporarily unavailable");
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.startsWith("/verify/") && req.method === "POST") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const fakeSleep = createFakeSleep();
    const warnings = [];
    const logs = [];

    const result = await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token,
      apiBaseUrl,
      retryAttempts: 3,
      retryBaseDelayMs: 500,
      sleep: fakeSleep.sleep,
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
    });

    expect(result.uploadedAssets).toEqual([
      "codexhost-0.45.0-android.apk",
      RELEASE_MANIFEST_FILENAME,
    ]);
    // 2 failed PUT attempts on apk (re-requesting fresh upload_url each time) + 1 success + 1 manifest
    expect(initAttempts).toBe(4);
    expect(fakeSleep.delays).toEqual([2000, 1000]);
    expect(warnings).toHaveLength(2);
    const combinedOutput = [...logs, ...warnings].join("\n");
    expect(combinedOutput).not.toContain(token);
    expect(combinedOutput).not.toContain("SUPER_SECRET_SIG");
    expect(combinedOutput).not.toContain("VERIFY_SECRET");
    expect(combinedOutput).toContain("?[redacted]");
  });

  it("sanitizes secrets and signed query strings even on terminal upload failure", async () => {
    const work = await createTempDir("codexhost-cnb-fail-");
    const binPath = path.join(work, "codexhost-0.45.0-android.apk");
    await writeFile(binPath, Buffer.from("android-apk-bytes", "utf8"));
    const manifestPath = path.join(work, RELEASE_MANIFEST_FILENAME);
    await writeReleaseManifest(
      manifestPath,
      await buildReleaseManifest({
        tagName: "v0.45.0",
        files: [binPath],
      }),
    );

    const token = "cnb_terminal_error_secret";
    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      await readRequestBody(req);
      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/tags/v0.45.0" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-fail", tag_name: "v0.45.0" }));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/rel-fail" && req.method === "PATCH") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (
        url.pathname === "/org/repo/-/releases/rel-fail/asset-upload-url" &&
        req.method === "POST"
      ) {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_url: `${apiBaseUrl}/cos/file?q-signature=DO_NOT_LEAK_ME`,
            verify_url: `${apiBaseUrl}/verify/file?sig=ALSO_SECRET`,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/cos/") && req.method === "PUT") {
        // Non-retryable 403 -> should fail immediately without leaking token or query params.
        res.writeHead(403);
        res.end(`denied for Bearer ${token} at ${apiBaseUrl}/cos/file?q-signature=DO_NOT_LEAK_ME`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const fakeSleep = createFakeSleep();
    let caught;
    try {
      await syncCnbRelease({
        dir: work,
        repo: "org/repo",
        token,
        apiBaseUrl,
        retryAttempts: 3,
        sleep: fakeSleep.sleep,
        log: () => {},
        warn: () => {},
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(fakeSleep.delays).toEqual([]);
    expect(caught.message).toContain("HTTP 403");
    expect(caught.message).not.toContain(token);
    expect(caught.message).not.toContain("DO_NOT_LEAK_ME");
    expect(caught.message).toContain("?[redacted]");
  });

  it("sends default target_commitish='main' and allows explicit --target-commitish override", async () => {
    const work = await createTempDir("codexhost-cnb-commitish-");
    const binPath = path.join(work, "codexhost-0.46.0-linux-x64.tar.gz");
    await writeFile(binPath, Buffer.from("linux-bin", "utf8"));
    const manifestPath = path.join(work, RELEASE_MANIFEST_FILENAME);
    await writeReleaseManifest(
      manifestPath,
      await buildReleaseManifest({ tagName: "v0.46.0", files: [binPath] }),
    );

    expect(
      parseSyncCnbArguments(["--dir", work, "--target-commitish", "release/0.46"], {})
        .targetCommitish,
    ).toBe("release/0.46");

    const createPayloads = [];
    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      const bodyBuffer = await readRequestBody(req);

      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/tags/v0.46.0" && req.method === "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "POST") {
        createPayloads.push(JSON.parse(bodyBuffer.toString("utf8")));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-46", tag_name: "v0.46.0", draft: true }));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/rel-46" && req.method === "PATCH") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (
        url.pathname === "/org/repo/-/releases/rel-46/asset-upload-url" &&
        req.method === "POST"
      ) {
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_url: `${apiBaseUrl}/put/${encodeURIComponent(payload.asset_name)}`,
            verify_url: `${apiBaseUrl}/verify/${encodeURIComponent(payload.asset_name)}`,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/put/") && req.method === "PUT") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.startsWith("/verify/") && req.method === "POST") {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token: "tok",
      apiBaseUrl,
      log: () => {},
      warn: () => {},
    });

    await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token: "tok",
      targetCommitish: "release/0.46",
      apiBaseUrl,
      log: () => {},
      warn: () => {},
    });

    expect(createPayloads.map((payload) => payload.target_commitish)).toEqual([
      "main",
      "release/0.46",
    ]);
  });

  it("prevents downgrading CNB latest when backfilling older releases while promoting newest or rerunning latest", async () => {
    const existingWith45 = [
      { id: "rel-45", tag_name: "v0.45.0", draft: false, prerelease: false },
      { id: "rel-43", tag_name: "v0.43.0", draft: false, prerelease: false },
    ];
    expect(resolveMakeLatest(existingWith45, { tag: "v0.44.0", prerelease: false })).toBe("false");
    expect(resolveMakeLatest(existingWith45, { tag: "v0.45.0", prerelease: false })).toBe("true");
    expect(resolveMakeLatest(existingWith45, { tag: "v0.46.0", prerelease: false })).toBe("true");
    expect(resolveMakeLatest(existingWith45, { tag: "v0.46.0-rc.1", prerelease: true })).toBe(
      "false",
    );

    async function runWithTag(tag, explicitMakeLatest) {
      const work = await createTempDir(`codexhost-cnb-latest-${tag}-`);
      const binPath = path.join(work, `codexhost-${tag.slice(1)}-linux-x64.tar.gz`);
      await writeFile(binPath, Buffer.from(`bytes-${tag}`, "utf8"));
      await writeReleaseManifest(
        path.join(work, RELEASE_MANIFEST_FILENAME),
        await buildReleaseManifest({ tagName: tag, files: [binPath] }),
      );

      let recordedMakeLatest = null;
      let listPage1Calls = 0;

      let apiBaseUrl = "";
      apiBaseUrl = await startMockServer(async (req, res) => {
        const url = new URL(req.url, apiBaseUrl);
        const bodyBuffer = await readRequestBody(req);

        if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
          const page = Number(url.searchParams.get("page") || "1");
          if (page === 1) {
            listPage1Calls += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(existingWith45));
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify([]));
          }
          return;
        }
        if (url.pathname === `/org/repo/-/releases/tags/${tag}` && req.method === "GET") {
          const found = existingWith45.find((item) => item.tag_name === tag);
          if (found) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(found));
          } else {
            res.writeHead(404);
            res.end();
          }
          return;
        }
        if (url.pathname === "/org/repo/-/releases" && req.method === "POST") {
          const payload = JSON.parse(bodyBuffer.toString("utf8"));
          expect(payload.draft).toBe(true);
          expect(payload.make_latest).toBe("false");
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: `id-${tag}`, tag_name: tag, draft: true }));
          return;
        }
        if (
          (url.pathname === "/org/repo/-/releases/rel-45" ||
            url.pathname === `/org/repo/-/releases/id-${tag}`) &&
          req.method === "PATCH"
        ) {
          const payload = JSON.parse(bodyBuffer.toString("utf8"));
          expect(payload.draft).toBe(false);
          recordedMakeLatest = payload.make_latest;
          res.writeHead(200);
          res.end();
          return;
        }
        if (url.pathname.endsWith("/asset-upload-url") && req.method === "POST") {
          const payload = JSON.parse(bodyBuffer.toString("utf8"));
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              upload_url: `${apiBaseUrl}/put/${encodeURIComponent(payload.asset_name)}`,
              verify_url: `${apiBaseUrl}/verify/${encodeURIComponent(payload.asset_name)}`,
            }),
          );
          return;
        }
        if (url.pathname.startsWith("/put/") && req.method === "PUT") {
          res.writeHead(200);
          res.end();
          return;
        }
        if (url.pathname.startsWith("/verify/") && req.method === "POST") {
          res.writeHead(200);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await syncCnbRelease({
        dir: work,
        repo: "org/repo",
        token: "tok",
        makeLatest: explicitMakeLatest,
        apiBaseUrl,
        log: () => {},
        warn: () => {},
      });

      return { recordedMakeLatest, listPage1Calls };
    }

    // Backfill older v0.44.0 when v0.45.0 exists -> make_latest="false", single list pass reused.
    await expect(runWithTag("v0.44.0")).resolves.toEqual({
      recordedMakeLatest: "false",
      listPage1Calls: 1,
    });

    // Rerun current latest v0.45.0 -> make_latest="true", single list pass reused.
    await expect(runWithTag("v0.45.0")).resolves.toEqual({
      recordedMakeLatest: "true",
      listPage1Calls: 1,
    });

    // Publish newer v0.46.0 -> make_latest="true", single list pass reused.
    await expect(runWithTag("v0.46.0")).resolves.toEqual({
      recordedMakeLatest: "true",
      listPage1Calls: 1,
    });

    // Explicit --make-latest override is respected.
    await expect(runWithTag("v0.44.0", "legacy")).resolves.toEqual({
      recordedMakeLatest: "legacy",
      listPage1Calls: 1,
    });
  });

  it("rejects invalid manifest sha256 format and local files with matching size but mismatched sha256", async () => {
    const work = await createTempDir("codexhost-cnb-sha256-");
    const binPath = path.join(work, "codexhost-0.45.0-linux-x64.tar.gz");
    await writeFile(binPath, Buffer.from("aaaa-original", "utf8"));
    const manifestPath = path.join(work, RELEASE_MANIFEST_FILENAME);
    const manifest = await buildReleaseManifest({ tagName: "v0.45.0", files: [binPath] });
    await writeReleaseManifest(manifestPath, manifest);

    // Replace local file with identical byte length (13 bytes) but different content.
    await writeFile(binPath, Buffer.from("bbbb-tampered", "utf8"));
    await expect(
      syncCnbRelease({
        dir: work,
        manifestPath,
        repo: "org/repo",
        token: "tok",
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow('asset sha256 mismatch for "codexhost-0.45.0-linux-x64.tar.gz"');

    // Invalid sha256 format in manifest (not 64 lowercase hex chars).
    const badManifest = {
      ...manifest,
      assets: [{ ...manifest.assets[0], sha256: "INVALID_HEX" }],
    };
    await writeReleaseManifest(manifestPath, badManifest);
    await expect(
      syncCnbRelease({
        dir: work,
        manifestPath,
        repo: "org/repo",
        token: "tok",
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow("release manifest contains an invalid asset entry");
  });

  it("treats non-array or empty HTTP 200 list responses as errors instead of empty arrays", async () => {
    const work = await createTempDir("codexhost-cnb-badlist-");
    const binPath = path.join(work, "codexhost-0.44.0-linux-x64.tar.gz");
    await writeFile(binPath, Buffer.from("linux-44", "utf8"));
    await writeReleaseManifest(
      path.join(work, RELEASE_MANIFEST_FILENAME),
      await buildReleaseManifest({ tagName: "v0.44.0", files: [binPath] }),
    );

    let publishedMakeLatest = null;
    let deleteCalls = 0;
    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      const bodyBuffer = await readRequestBody(req);
      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        // HTTP 200 with empty body (not a valid JSON array) -> must NOT be treated as [].
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("");
        return;
      }
      if (url.pathname === "/org/repo/-/releases/tags/v0.44.0" && req.method === "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-44", tag_name: "v0.44.0", draft: true }));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/rel-44" && req.method === "PATCH") {
        publishedMakeLatest = JSON.parse(bodyBuffer.toString("utf8")).make_latest;
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.endsWith("/asset-upload-url") && req.method === "POST") {
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_url: `${apiBaseUrl}/put/${encodeURIComponent(payload.asset_name)}`,
            verify_url: `${apiBaseUrl}/verify/${encodeURIComponent(payload.asset_name)}`,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/put/") && req.method === "PUT") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.startsWith("/verify/") && req.method === "POST") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        deleteCalls += 1;
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const warnings = [];
    const result = await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token: "tok",
      apiBaseUrl,
      log: () => {},
      warn: (line) => warnings.push(line),
    });

    expect(publishedMakeLatest).toBe("false");
    expect(deleteCalls).toBe(0);
    expect(result.pruneWarnings).toHaveLength(1);
    expect(warnings.some((line) => line.includes("non-array JSON payload"))).toBe(true);
  });

  it("keeps new releases as draft if asset upload fails and publishes existing drafts only after all uploads succeed", async () => {
    const work = await createTempDir("codexhost-cnb-draft-");
    const binPath = path.join(work, "codexhost-0.46.0-linux-x64.tar.gz");
    await writeFile(binPath, Buffer.from("linux-46", "utf8"));
    await writeReleaseManifest(
      path.join(work, RELEASE_MANIFEST_FILENAME),
      await buildReleaseManifest({ tagName: "v0.46.0", files: [binPath] }),
    );

    let failPut = true;
    let releaseState = null;
    const patchEvents = [];
    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      const bodyBuffer = await readRequestBody(req);

      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(releaseState ? [releaseState] : []));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/tags/v0.46.0" && req.method === "GET") {
        if (!releaseState) {
          res.writeHead(404);
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(releaseState));
        }
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "POST") {
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        releaseState = {
          id: "rel-46",
          tag_name: payload.tag_name,
          draft: payload.draft,
          prerelease: payload.prerelease,
        };
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(releaseState));
        return;
      }
      if (url.pathname === "/org/repo/-/releases/rel-46" && req.method === "PATCH") {
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        patchEvents.push(payload);
        releaseState = { ...releaseState, draft: payload.draft };
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.endsWith("/asset-upload-url") && req.method === "POST") {
        const payload = JSON.parse(bodyBuffer.toString("utf8"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            upload_url: `${apiBaseUrl}/put/${encodeURIComponent(payload.asset_name)}`,
            verify_url: `${apiBaseUrl}/verify/${encodeURIComponent(payload.asset_name)}`,
          }),
        );
        return;
      }
      if (url.pathname.startsWith("/put/") && req.method === "PUT") {
        if (failPut) {
          res.writeHead(403);
          res.end("simulated put failure");
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.pathname.startsWith("/verify/") && req.method === "POST") {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // Attempt 1: upload fails -> release stays draft=true and PATCH is never called.
    await expect(
      syncCnbRelease({
        dir: work,
        repo: "org/repo",
        token: "tok",
        apiBaseUrl,
        retryAttempts: 0,
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow("HTTP 403");
    expect(releaseState).toEqual({
      id: "rel-46",
      tag_name: "v0.46.0",
      draft: true,
      prerelease: false,
    });
    expect(patchEvents).toEqual([]);

    // Attempt 2: retry against existing draft -> uploads succeed, then PATCH publishes draft=false.
    failPut = false;
    const retryResult = await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token: "tok",
      apiBaseUrl,
      log: () => {},
      warn: () => {},
    });
    expect(retryResult.action).toBe("update");
    expect(patchEvents).toHaveLength(1);
    expect(patchEvents[0]).toMatchObject({ draft: false, make_latest: "true" });
    expect(releaseState.draft).toBe(false);
  });

  it("includes an uncreated formal target release in --dry-run prune preview without mutating CNB", async () => {
    const work = await createTempDir("codexhost-cnb-dryrun-");
    const binPath = path.join(work, "codexhost-0.46.0-linux-x64.tar.gz");
    await writeFile(binPath, Buffer.from("linux-46", "utf8"));
    await writeReleaseManifest(
      path.join(work, RELEASE_MANIFEST_FILENAME),
      await buildReleaseManifest({ tagName: "v0.46.0", files: [binPath] }),
    );

    const writeMethods = [];
    let apiBaseUrl = "";
    apiBaseUrl = await startMockServer(async (req, res) => {
      const url = new URL(req.url, apiBaseUrl);
      await readRequestBody(req);
      if (req.method !== "GET") {
        writeMethods.push(`${req.method} ${url.pathname}`);
        res.writeHead(500);
        res.end();
        return;
      }
      if (url.pathname === "/org/repo/-/releases" && req.method === "GET") {
        const page = Number(url.searchParams.get("page") || "1");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            page === 1
              ? [{ id: "rel-45", tag_name: "v0.45.0", draft: false, prerelease: false }]
              : [],
          ),
        );
        return;
      }
      if (url.pathname === "/org/repo/-/releases/tags/v0.46.0" && req.method === "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // Even with explicit makeLatest="false" (where prefetchedReleases is null), dry-run must count
    // the pending v0.46.0 formal release so keep=1 accurately previews pruning v0.45.0.
    const dryRunResult = await syncCnbRelease({
      dir: work,
      repo: "org/repo",
      token: "tok",
      keep: 1,
      makeLatest: "false",
      dryRun: true,
      apiBaseUrl,
      log: () => {},
      warn: () => {},
    });

    expect(dryRunResult.dryRun).toBe(true);
    expect(dryRunResult.action).toBe("create");
    expect(dryRunResult.prunedTags).toEqual(["v0.45.0"]);
    expect(writeMethods).toEqual([]);
  });
});

describe("CNB release workflow wiring", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");

  it("generates release-manifest.json in publish-release and runs isolated sync-cnb-release job", async () => {
    const releaseWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/release-packages.yml"),
      "utf8",
    );
    const parsed = parseYaml(releaseWorkflow);
    const publishJob = parsed.jobs["publish-release"];
    const cnbJob = parsed.jobs["sync-cnb-release"];

    const publishCheckout = publishJob.steps.find(
      (step) => step.name === "Checkout pinned verification code",
    );
    expect(publishCheckout.with.ref).toBe("${{ needs.prepare.outputs.automation_sha }}");
    expect(publishCheckout.with["sparse-checkout"]).toContain("packages/repository-automation");
    expect(publishCheckout.with["sparse-checkout"]).toContain("scripts/release");

    const publishStep = publishJob.steps.find(
      (step) => step.name === "Validate artifacts and publish the release",
    );
    expect(publishStep.run).toContain(".release-automation/scripts/release/release-manifest.mjs");
    expect(publishStep.run).toContain(
      "--announcement-visuals scripts/release/announcement-visuals.json",
    );
    expect(publishStep.run).toContain("--json isPrerelease --jq .isPrerelease");
    expect(publishStep.run).toContain('files+=("release-metadata/release-manifest.json")');
    expect(publishJob.steps.some((step) => step.with?.name === "release-manifest")).toBe(true);

    expect(cnbJob.needs).toEqual(["prepare", "publish-release"]);
    expect(cnbJob["continue-on-error"]).toBe(true);
    const cnbCheckout = cnbJob.steps.find((step) =>
      String(step.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(cnbCheckout.with.ref).toBe("${{ needs.prepare.outputs.automation_sha }}");
    expect(cnbCheckout.with["sparse-checkout"]).toContain("scripts/release");

    const cnbSyncStep = cnbJob.steps.find((step) => step.name === "Sync release assets to CNB");
    expect(cnbSyncStep.env.CNB_TOKEN).toBe("${{ secrets.CNB_TOKEN }}");
    expect(cnbSyncStep.env.CNB_REPO_SLUG).toContain("secrets.CNB_REPO_SLUG");
    expect(cnbSyncStep.run).toContain("scripts/release/sync-cnb.mjs");
  });

  it("provides manual workflow_dispatch backfill workflow for existing GitHub Releases", async () => {
    const manualWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/sync-cnb-release.yml"),
      "utf8",
    );
    const parsed = parseYaml(manualWorkflow);
    expect(parsed.on.workflow_dispatch.inputs.tag.required).toBe(true);
    expect(parsed.on.workflow_dispatch.inputs.keep.default).toBe("15");

    const prepareStep = parsed.jobs["sync-cnb"].steps.find((step) => step.id === "prepare");
    expect(prepareStep.run).toContain("gh release view");
    expect(prepareStep.run).toContain("--json tagName --jq .tagName");
    expect(prepareStep.run).toContain('echo "make_latest=" >> "$GITHUB_OUTPUT"');
    expect(prepareStep.run).toContain('echo "make_latest=false" >> "$GITHUB_OUTPUT"');
    expect(prepareStep.run).toContain("gh release download");
    expect(prepareStep.run).toContain("prerelease: livePrerelease");
    expect(prepareStep.run).toContain("scripts/release/release-manifest.mjs");

    const syncStep = parsed.jobs["sync-cnb"].steps.find(
      (step) => step.name === "Sync release assets to CNB",
    );
    expect(syncStep.run).toContain("scripts/release/sync-cnb.mjs");
    expect(syncStep.run).toContain('if [[ -n "$MAKE_LATEST" ]]; then');
    expect(syncStep.run).toContain('args+=(--make-latest "$MAKE_LATEST")');
  });
});
