// Focused tests for apps/desktop-shell/runtime-installer.mjs. They run the real
// script against loopback HTTP mirrors and the system archiver.
//
// Runs under Vitest and under `node --test` (Node >= 22.18 strips the types).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, it } from "vitest";

const TIMEOUT_MS = 30_000;
const test = (name: string, body: () => Promise<void>) => it(name, body, TIMEOUT_MS);

const INSTALLER = path.resolve(__dirname, "../runtime-installer.mjs");
const EXECUTABLE = "CodexHost.app/Contents/MacOS/CodexHost";
const RUNTIME_VERSION = "45.8.2-1";
const TARGET = "darwin-arm64";
const VERSION_DIR = `electron-${RUNTIME_VERSION}-${TARGET}`;

interface MirrorBehavior {
  /** Delay before any response, in milliseconds. */
  delayMs?: number;
  /** Status for full downloads; probes still succeed. */
  downloadStatus?: number;
  /** Serve this body for full downloads instead of the archive. */
  downloadBody?: Buffer;
}

interface Mirror {
  url: string;
  downloads: number;
  close: () => Promise<void>;
}

let root: string;
let archive: Buffer;
let sha256: string;
const mirrors: Mirror[] = [];

function startMirror(behavior: MirrorBehavior = {}): Promise<Mirror> {
  const mirror = { url: "", downloads: 0, close: async () => {} };
  const server = http.createServer((request, response) => {
    const range = request.headers.range;
    if (!range) mirror.downloads += 1;
    setTimeout(() => {
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/u.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Math.min(Number(match?.[2] ?? archive.length - 1), archive.length - 1);
        response.writeHead(206, {
          "content-length": end - start + 1,
          "content-range": `bytes ${start}-${end}/${archive.length}`,
        });
        response.end(archive.subarray(start, end + 1));
        return;
      }
      if (behavior.downloadStatus && behavior.downloadStatus !== 200) {
        response.writeHead(behavior.downloadStatus).end("unavailable");
        return;
      }
      const body = behavior.downloadBody ?? archive;
      response.writeHead(200, { "content-length": body.length });
      response.end(body);
    }, behavior.delayMs ?? 0);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      mirror.url = `http://127.0.0.1:${port}/runtime.tar.gz`;
      mirror.close = () =>
        new Promise((done) => {
          server.closeAllConnections();
          server.close(() => done());
        });
      mirrors.push(mirror);
      resolve(mirror);
    });
  });
}

function writeManifest(
  directory: string,
  urls: Record<string, string>,
  overrides: object = {},
): string {
  const manifest = path.join(directory, "desktop-shell-runtime.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      schemaVersion: 1,
      runtimeVersion: RUNTIME_VERSION,
      electronVersion: "45.8.2",
      target: TARGET,
      assetName: `codexhost-electron-runtime-${RUNTIME_VERSION}-${TARGET}.tar.gz`,
      archiveFormat: "tar.gz",
      executableRelativePath: EXECUTABLE,
      size: archive.length,
      sha256,
      mirrors: urls,
      ...overrides,
    }),
  );
  return manifest;
}

function caseDirectory(name: string): { cache: string; target: string; manifestDir: string } {
  const directory = path.join(root, name);
  const cache = path.join(directory, "runtime");
  fs.mkdirSync(cache, { recursive: true });
  return { cache, target: path.join(cache, VERSION_DIR), manifestDir: directory };
}

function runInstaller(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [INSTALLER, "--allow-loopback-http", "--probe-timeout-ms", "3000", ...args],
      {
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function temporarySiblings(cache: string): string[] {
  return fs.readdirSync(cache).filter((entry) => entry.startsWith("."));
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-runtime-installer-"));
  const source = path.join(root, "source");
  const executable = path.join(source, EXECUTABLE);
  const appDir = path.join(source, "CodexHost.app/Contents/Resources/app");
  const frameworkDir = path.join(
    source,
    "CodexHost.app/Contents/Frameworks/Electron Framework.framework/Versions/A",
  );
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(frameworkDir, { recursive: true });
  fs.writeFileSync(executable, "#!/bin/sh\necho codexhost\n", { mode: 0o755 });
  fs.writeFileSync(path.join(appDir, "bootstrap.cjs"), "module.exports = {};\n");
  fs.writeFileSync(path.join(appDir, "package.json"), '{"main":"bootstrap.cjs"}\n');
  fs.writeFileSync(path.join(frameworkDir, "Electron Framework"), "framework");
  // Enough payload that a probe window does not cover the whole archive.
  fs.writeFileSync(
    path.join(source, "CodexHost.app/Contents/payload.bin"),
    Buffer.alloc(256 * 1024, 7),
  );
  if (process.platform !== "win32") {
    // A relative framework-style link that extraction must preserve.
    fs.symlinkSync("MacOS", path.join(source, "CodexHost.app/Contents/Current"));
    fs.symlinkSync(
      "Versions/A/Electron Framework",
      path.join(
        source,
        "CodexHost.app/Contents/Frameworks/Electron Framework.framework/Electron Framework",
      ),
    );
  } else {
    fs.writeFileSync(
      path.join(
        source,
        "CodexHost.app/Contents/Frameworks/Electron Framework.framework/Electron Framework",
      ),
      "framework",
    );
  }
  const archivePath = path.join(root, "runtime.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", source, "CodexHost.app"]);
  archive = fs.readFileSync(archivePath);
  sha256 = createHash("sha256").update(archive).digest("hex");
});

afterAll(async () => {
  await Promise.all(mirrors.map((mirror) => mirror.close()));
  fs.rmSync(root, { recursive: true, force: true });
});

describe("runtime-installer", () => {
  test("downloads from the fastest mirror and atomically publishes a ready runtime", async () => {
    const slow = await startMirror({ delayMs: 600 });
    const fast = await startMirror();
    const medium = await startMirror({ delayMs: 250 });
    const { cache, target, manifestDir } = caseDirectory("fastest");
    const manifest = writeManifest(manifestDir, {
      cnb: slow.url,
      r2: fast.url,
      github: medium.url,
    });

    const result = await runInstaller(["--manifest", manifest, "--cache-dir", target]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Downloaded desktop runtime 45\.8\.2-1 from r2/u);
    assert.equal(fast.downloads, 1);
    assert.equal(
      slow.downloads + medium.downloads,
      0,
      "only the winning mirror serves the archive",
    );
    const ready = JSON.parse(fs.readFileSync(path.join(target, ".runtime-ready.json"), "utf8"));
    assert.deepEqual(
      { ...ready, installedAt: undefined },
      {
        schemaVersion: 1,
        runtimeVersion: RUNTIME_VERSION,
        electronVersion: "45.8.2",
        target: TARGET,
        sha256,
        executableRelativePath: EXECUTABLE,
        installedAt: undefined,
      },
    );
    assert.match(ready.installedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
    assert.ok(fs.statSync(path.join(target, EXECUTABLE)).isFile());
    if (process.platform !== "win32") {
      assert.ok(fs.lstatSync(path.join(target, "CodexHost.app/Contents/Current")).isSymbolicLink());
    }
    assert.deepEqual(temporarySiblings(cache), []);

    // A ready runtime is reused without touching the network; --force replaces it.
    const again = await runInstaller(["--manifest", manifest, "--cache-dir", target]);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stderr, /already installed/u);
    assert.equal(fast.downloads, 1);
    const forced = await runInstaller(["--manifest", manifest, "--cache-dir", target, "--force"]);
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(fast.downloads, 2);
    assert.ok(fs.existsSync(path.join(target, ".runtime-ready.json")));
    assert.deepEqual(temporarySiblings(cache), []);

    // Deleting bootstrap.cjs invalidates the fast-path cache and triggers a clean reinstall.
    const bootstrapPath = path.join(target, "CodexHost.app/Contents/Resources/app/bootstrap.cjs");
    fs.unlinkSync(bootstrapPath);
    const repaired = await runInstaller(["--manifest", manifest, "--cache-dir", target]);
    assert.equal(repaired.code, 0, repaired.stderr);
    assert.equal(fast.downloads, 3, "damaged cache must be reinstalled without --force");
    assert.ok(fs.statSync(bootstrapPath).isFile());
    assert.deepEqual(temporarySiblings(cache), []);
  });

  test("moves on to the next mirror when the preferred one fails to deliver", async () => {
    const broken = await startMirror({ downloadStatus: 503 });
    const backup = await startMirror({ delayMs: 150 });
    const { cache, target, manifestDir } = caseDirectory("fallback");
    const manifest = writeManifest(manifestDir, { cnb: broken.url, github: backup.url });

    const result = await runInstaller(["--manifest", manifest, "--cache-dir", target]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Mirror cnb failed: HTTP 503/u);
    assert.match(result.stderr, /from github/u);
    assert.equal(broken.downloads, 1);
    assert.equal(backup.downloads, 1);
    assert.ok(fs.existsSync(path.join(target, ".runtime-ready.json")));
    assert.deepEqual(temporarySiblings(cache), []);
  });

  test("rejects archives that fail SHA-256 verification and leaves nothing behind", async () => {
    const corrupt = Buffer.from(archive);
    corrupt[corrupt.length - 1] ^= 0xff;
    const first = await startMirror({ downloadBody: corrupt });
    const second = await startMirror({ downloadBody: corrupt });
    const { cache, target, manifestDir } = caseDirectory("checksum");
    const manifest = writeManifest(manifestDir, { r2: first.url, github: second.url });

    const result = await runInstaller(["--manifest", manifest, "--cache-dir", target]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /SHA-256 mismatch/u);
    assert.equal(first.downloads + second.downloads, 2, "every mirror is tried once");
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(temporarySiblings(cache), []);
  });

  test("refuses insecure mirrors, unsafe manifests and mismatched cache directories", async () => {
    const { target, manifestDir } = caseDirectory("validation");
    const insecure = writeManifest(manifestDir, { github: "http://example.com/runtime.tar.gz" });
    const result = await runInstaller(["--manifest", insecure, "--cache-dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /only https:\/\/ downloads are allowed/u);

    const escaping = writeManifest(
      manifestDir,
      { github: "https://example.invalid/r" },
      { executableRelativePath: "../outside" },
    );
    const unsafe = await runInstaller(["--manifest", escaping, "--cache-dir", target]);
    assert.equal(unsafe.code, 1);
    assert.match(unsafe.stderr, /invalid executableRelativePath/u);

    const manifest = writeManifest(manifestDir, { github: "https://example.invalid/r" });
    const wrongDirectory = await runInstaller([
      "--manifest",
      manifest,
      "--cache-dir",
      path.join(path.dirname(target), "somewhere-else"),
    ]);
    assert.equal(wrongDirectory.code, 2);
    assert.match(
      wrongDirectory.stderr,
      /must name the electron-45\.8\.2-1-darwin-arm64 directory/u,
    );
  });
});
