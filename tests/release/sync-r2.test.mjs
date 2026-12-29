import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  DEFAULT_R2_KEEP_RELEASES,
  parseSyncR2Arguments,
  pruneR2Prefixes,
  selectR2PrefixesToPrune,
  shouldUpdateLatestManifest,
  syncR2Release,
} from "../../scripts/release/sync-r2.mjs";

const roots = [];

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-sync-r2-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

describe("scripts/release/sync-r2.mjs", () => {
  it("defaults to keeping 2 releases in CLI args and selectR2PrefixesToPrune", () => {
    expect(DEFAULT_R2_KEEP_RELEASES).toBe(2);
    expect(parseSyncR2Arguments([], {}).keep).toBe(2);
  });

  it("selects only old releases/v*/ prefixes beyond default keep=2, preserving currentTag, electron-runtime, and non-version prefixes", () => {
    const prefixes = [
      "releases/latest/",
      "releases/electron-runtime/",
      "releases/electron-runtime/45.8.2-1/",
      "releases/electron-runtime-v45.8.2-1/",
      "releases/v0.40.0/",
      "releases/v0.41.0/",
      "releases/v0.42.0/",
      "releases/v0.43.0/",
      "releases/v0.44.0/",
      "releases/v0.45.0-rc.1/",
      "releases/v0.45.0/",
      "relay-v2/",
      "install.sh",
    ];
    expect(selectR2PrefixesToPrune(prefixes, { currentTag: "v0.45.0" })).toEqual([
      "releases/v0.44.0/",
      "releases/v0.43.0/",
      "releases/v0.42.0/",
      "releases/v0.41.0/",
      "releases/v0.40.0/",
    ]);

    // Explicitly exempts electron-runtime prefixes even when targeted directly.
    expect(
      selectR2PrefixesToPrune(
        [
          "releases/electron-runtime/45.8.2-1/",
          "releases/electron-runtime/45.8.2-2/",
          "releases/electron-runtime/v45.8.2-1/",
          "releases/electron-runtime/v45.8.2-2/",
        ],
        { keep: 1, prefix: "releases/electron-runtime/" },
      ),
    ).toEqual([]);

    // Always preserves currentTag even when backporting an older version.
    expect(selectR2PrefixesToPrune(prefixes, { keep: 2, currentTag: "v0.40.0" })).toEqual([
      "releases/v0.44.0/",
      "releases/v0.43.0/",
      "releases/v0.42.0/",
      "releases/v0.41.0/",
    ]);

    // Preserves latestTag when newer prereleases push the formal latest outside keep=2.
    expect(
      selectR2PrefixesToPrune(
        ["releases/v1.5.0/", "releases/v1.6.0-rc.1/", "releases/v1.6.0-rc.2/"],
        { keep: 2, currentTag: "v1.6.0-rc.2", latestTag: "v1.5.0" },
      ),
    ).toEqual([]);
  });

  it("updates latest manifest only for stable non-prerelease latest releases", () => {
    expect(
      shouldUpdateLatestManifest({ npmTag: "latest", version: "0.45.0", prerelease: false }),
    ).toBe(true);
    expect(
      shouldUpdateLatestManifest({ npmTag: "latest", version: "0.45.0", prerelease: true }),
    ).toBe(false);
    expect(
      shouldUpdateLatestManifest({ npmTag: "latest", version: "0.45.0-rc.1", prerelease: false }),
    ).toBe(false);
    expect(
      shouldUpdateLatestManifest({ npmTag: "next", version: "0.45.0", prerelease: false }),
    ).toBe(false);
  });

  it("verifies asset SHA-256 against release-manifest.json, uploads manifest last, updates latest, and prunes old prefixes", async () => {
    const root = await tempDir();
    const assetsDir = path.join(root, "release-assets");
    await mkdir(path.join(assetsDir, "nested"), { recursive: true });

    const dmgBytes = Buffer.from("macos-dmg-content");
    const exeBytes = Buffer.from("windows-exe-content");
    const apkBytes = Buffer.from("android-apk-content");
    await writeFile(path.join(assetsDir, "codexhost-0.45.0-macos-arm64.dmg"), dmgBytes);
    await writeFile(path.join(assetsDir, "nested", "codexhost-0.45.0-windows-x64.exe"), exeBytes);
    await writeFile(path.join(assetsDir, "codexhost-0.45.0-android.apk"), apkBytes);
    // Extra npm tarball must never be uploaded to R2.
    await writeFile(path.join(assetsDir, "codexhost-cli-0.45.0.tgz"), Buffer.from("npm-tgz"));

    const manifestPath = path.join(root, "release-manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        tagName: "v0.45.0",
        version: "0.45.0",
        name: "codexhost 0.45.0",
        body: "## Release 0.45.0",
        publishedAt: "2026-12-17T00:00:00.000Z",
        prerelease: false,
        assets: [
          {
            name: "codexhost-0.45.0-android.apk",
            size: apkBytes.length,
            sha256: sha256(apkBytes),
          },
          {
            name: "codexhost-0.45.0-macos-arm64.dmg",
            size: dmgBytes.length,
            sha256: sha256(dmgBytes),
          },
          {
            name: "codexhost-0.45.0-windows-x64.exe",
            size: exeBytes.length,
            sha256: sha256(exeBytes),
          },
        ],
      }),
    );

    const awsCalls = [];
    const runAws = vi.fn(async (args) => {
      awsCalls.push(args);
      if (args[0] === "s3api" && args[1] === "list-objects-v2") {
        if (!args.includes("--continuation-token")) {
          return JSON.stringify({
            CommonPrefixes: [
              { Prefix: "releases/latest/" },
              { Prefix: "releases/v0.40.0/" },
              { Prefix: "releases/v0.41.0/" },
              { Prefix: "releases/v0.42.0/" },
            ],
            IsTruncated: true,
            NextContinuationToken: "page-2",
          });
        }
        return JSON.stringify({
          CommonPrefixes: [
            { Prefix: "releases/v0.43.0/" },
            { Prefix: "releases/v0.44.0/" },
            { Prefix: "releases/v0.45.0/" },
          ],
          IsTruncated: false,
        });
      }
      return "";
    });

    const result = await syncR2Release({
      dir: assetsDir,
      manifestPath,
      npmTag: "latest",
      bucket: "test-bucket",
      endpoint: "https://r2.example.test",
      runAws,
      log: () => undefined,
    });

    expect(result).toEqual({
      skipped: false,
      tag: "v0.45.0",
      version: "0.45.0",
      updatedLatest: true,
      uploadedKeys: [
        "releases/v0.45.0/codexhost-0.45.0-android.apk",
        "releases/v0.45.0/codexhost-0.45.0-macos-arm64.dmg",
        "releases/v0.45.0/codexhost-0.45.0-windows-x64.exe",
        "releases/v0.45.0/release-manifest.json",
        "releases/latest/release-manifest.json",
      ],
      prunedPrefixes: [
        "releases/v0.43.0/",
        "releases/v0.42.0/",
        "releases/v0.41.0/",
        "releases/v0.40.0/",
      ],
    });

    // Verify immutable cache-control on versioned objects and 60s on latest manifest.
    const cpCalls = awsCalls.filter(
      (args) => args[0] === "s3" && args[1] === "cp" && args[3] !== "-",
    );
    expect(cpCalls).toHaveLength(5);
    expect(cpCalls[3]).toContain("s3://test-bucket/releases/v0.45.0/release-manifest.json");
    expect(cpCalls[3]).toContain("public, max-age=31536000, immutable");
    expect(cpCalls[4]).toContain("s3://test-bucket/releases/latest/release-manifest.json");
    expect(cpCalls[4]).toContain("public, max-age=60");

    // Verify only versions beyond default keep=2 were pruned (never releases/latest/).
    const rmCalls = awsCalls.filter((args) => args[0] === "s3" && args[1] === "rm");
    expect(rmCalls).toEqual([
      [
        "s3",
        "rm",
        "s3://test-bucket/releases/v0.43.0/",
        "--recursive",
        "--endpoint-url",
        "https://r2.example.test",
      ],
      [
        "s3",
        "rm",
        "s3://test-bucket/releases/v0.42.0/",
        "--recursive",
        "--endpoint-url",
        "https://r2.example.test",
      ],
      [
        "s3",
        "rm",
        "s3://test-bucket/releases/v0.41.0/",
        "--recursive",
        "--endpoint-url",
        "https://r2.example.test",
      ],
      [
        "s3",
        "rm",
        "s3://test-bucket/releases/v0.40.0/",
        "--recursive",
        "--endpoint-url",
        "https://r2.example.test",
      ],
    ]);
  });

  it("refuses to upload if an asset SHA-256 does not match release-manifest.json", async () => {
    const root = await tempDir();
    const assetsDir = path.join(root, "assets");
    await mkdir(assetsDir, { recursive: true });
    await writeFile(
      path.join(assetsDir, "codexhost-0.45.0-macos-arm64.dmg"),
      Buffer.from("tampered"),
    );

    const manifestPath = path.join(root, "release-manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        tagName: "v0.45.0",
        version: "0.45.0",
        prerelease: false,
        assets: [
          {
            name: "codexhost-0.45.0-macos-arm64.dmg",
            size: 8,
            sha256: "a".repeat(64),
          },
        ],
      }),
    );

    const runAws = vi.fn();
    await expect(
      syncR2Release({
        dir: assetsDir,
        manifestPath,
        npmTag: "latest",
        bucket: "test-bucket",
        endpoint: "https://r2.example.test",
        runAws,
        log: () => undefined,
      }),
    ).rejects.toThrow("sha256 mismatch");
    expect(runAws).not.toHaveBeenCalled();
  });

  it("does not overwrite newer R2 latest on older formal re-sync and protects latest during pruning", async () => {
    const root = await tempDir();
    const assetsDir = path.join(root, "assets");
    await mkdir(assetsDir, { recursive: true });
    const dmgBytes = Buffer.from("resynced-1.5.0-dmg");
    await writeFile(path.join(assetsDir, "codexhost-1.5.0-macos-arm64.dmg"), dmgBytes);

    const manifestPath = path.join(root, "release-manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        tagName: "v1.5.0",
        version: "1.5.0",
        prerelease: false,
        assets: [
          {
            name: "codexhost-1.5.0-macos-arm64.dmg",
            size: dmgBytes.length,
            sha256: sha256(dmgBytes),
          },
        ],
      }),
    );

    const runAws = vi.fn(async (args) => {
      if (args[0] === "s3api" && args[1] === "list-objects-v2") {
        return JSON.stringify({
          CommonPrefixes: [
            { Prefix: "releases/latest/" },
            { Prefix: "releases/v1.4.0/" },
            { Prefix: "releases/v1.5.0/" },
            { Prefix: "releases/v1.6.0/" },
            { Prefix: "releases/v1.7.0-rc.1/" },
            { Prefix: "releases/v1.7.0-rc.2/" },
          ],
          IsTruncated: false,
        });
      }
      if (
        args[0] === "s3" &&
        args[1] === "cp" &&
        args[2] === "s3://test-bucket/releases/latest/release-manifest.json" &&
        args[3] === "-"
      ) {
        return JSON.stringify({
          schemaVersion: 1,
          tagName: "v1.6.0",
          version: "1.6.0",
          prerelease: false,
          assets: [],
        });
      }
      return "";
    });

    const result = await syncR2Release({
      dir: assetsDir,
      manifestPath,
      npmTag: "latest",
      bucket: "test-bucket",
      endpoint: "https://r2.example.test",
      runAws,
      log: () => undefined,
    });

    expect(result.updatedLatest).toBe(false);
    expect(result.uploadedKeys).not.toContain("releases/latest/release-manifest.json");
    // Only v1.4.0 is outside default keep=2 and unprotected; both currentTag (v1.5.0) and latestTag (v1.6.0) survive.
    expect(result.prunedPrefixes).toEqual(["releases/v1.4.0/"]);
  });

  it("prunes old relay-v2/v*/ prefixes beyond keep=3 without touching latest.json, install.sh, or releases/", async () => {
    const awsCalls = [];
    const runAws = vi.fn(async (args) => {
      awsCalls.push(args);
      if (args[0] === "s3api" && args[1] === "list-objects-v2") {
        expect(args).toContain("relay-v2/");
        return JSON.stringify({
          CommonPrefixes: [
            { Prefix: "relay-v2/v0.40.0/" },
            { Prefix: "relay-v2/v0.41.0/" },
            { Prefix: "relay-v2/v0.42.0/" },
            { Prefix: "relay-v2/v0.43.0/" },
            { Prefix: "relay-v2/v0.44.0/" },
            { Prefix: "relay-v2/latest.json" },
            { Prefix: "relay-v2/latest/" },
            { Prefix: "releases/v0.40.0/" },
            { Prefix: "install.sh" },
          ],
          IsTruncated: false,
        });
      }
      return "";
    });

    const parsed = parseSyncR2Arguments(
      [
        "--prune-only",
        "--prefix",
        "relay-v2/",
        "--keep",
        "3",
        "--current-tag",
        "v0.40.0",
        "--bucket",
        "test-bucket",
        "--endpoint",
        "https://r2.example.test",
      ],
      {},
    );
    expect(parsed.pruneOnly).toBe(true);
    expect(parsed.prefix).toBe("relay-v2/");
    expect(parsed.keep).toBe(3);
    expect(parsed.currentTag).toBe("v0.40.0");

    const result = await pruneR2Prefixes({
      ...parsed,
      runAws,
      log: () => undefined,
    });

    // v0.42.0..v0.44.0 are newest 3; v0.40.0 is protected by currentTag; only v0.41.0 is pruned.
    expect(result).toEqual({
      skipped: false,
      prefix: "relay-v2/",
      prunedPrefixes: ["relay-v2/v0.41.0/"],
    });
    const rmCalls = awsCalls.filter((args) => args[0] === "s3" && args[1] === "rm");
    expect(rmCalls).toEqual([
      [
        "s3",
        "rm",
        "s3://test-bucket/relay-v2/v0.41.0/",
        "--recursive",
        "--endpoint-url",
        "https://r2.example.test",
      ],
    ]);
  });

  it("protects relay-v2 latestTag across consecutive prereleases when --latest-tag is passed", async () => {
    const runAws = vi.fn(async (args) => {
      if (args[0] === "s3api" && args[1] === "list-objects-v2") {
        return JSON.stringify({
          CommonPrefixes: [
            { Prefix: "relay-v2/v0.9.0/" },
            { Prefix: "relay-v2/v1.0.0/" },
            ...Array.from({ length: 3 }, (_, idx) => ({
              Prefix: `relay-v2/v1.1.0-rc.${idx + 1}/`,
            })),
          ],
          IsTruncated: false,
        });
      }
      return "";
    });

    const parsed = parseSyncR2Arguments(
      [
        "--prune-only",
        "--prefix",
        "relay-v2/",
        "--keep",
        "3",
        "--current-tag",
        "v1.1.0-rc.3",
        "--latest-tag",
        "v1.0.0",
        "--bucket",
        "test-bucket",
        "--endpoint",
        "https://r2.example.test",
      ],
      {},
    );
    expect(parsed.latestTag).toBe("v1.0.0");

    const result = await pruneR2Prefixes({
      ...parsed,
      runAws,
      log: () => undefined,
    });
    expect(result.prunedPrefixes).toEqual(["relay-v2/v0.9.0/"]);
  });
});

describe("R2 release workflow retention wiring", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");

  it("retains newest 2 full releases and 3 relay-v2 builds in release-packages.yml", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/release-packages.yml"),
      "utf8",
    );
    const parsed = parseYaml(workflow);

    const releaseR2Job = parsed.jobs["sync-release-r2"];
    const releaseR2Step = releaseR2Job.steps.find(
      (step) => step.name === "Sync release assets and manifest to Cloudflare R2",
    );
    expect(releaseR2Step.run).toContain("node scripts/release/sync-r2.mjs");
    expect(releaseR2Step.run).toContain("--keep 2");

    const relayR2Job = parsed.jobs["sync-relay-v2-r2"];
    const relayR2Step = relayR2Job.steps.find(
      (step) => step.name === "Upload Relay v2 binaries and manifest to Cloudflare R2",
    );
    expect(relayR2Step.run).toContain("--prune-only");
    expect(relayR2Step.run).toContain("--prefix relay-v2/");
    expect(relayR2Step.run).toContain("--keep 3");
  });
});
