import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  CODEXHOST_GITHUB_LATEST_MANIFEST_URL,
  CODEXHOST_R2_LATEST_MANIFEST_URL,
  createBackgroundUpdateManager,
  downloadArtifact,
  fetchLatestR2Release,
  fetchLatestRelease,
  fetchWithAllowedRedirects,
  isAllowedR2Host,
  r2AssetDownloadUrl,
  raceReleaseDiscoveryDetailed,
  reportReleaseDownload,
  selectInstallerReleaseArtifact,
  stageArtifact,
} from "../src/index.js";

const roots: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-r2-resume-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeManifest(version: string, payload: Buffer, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    tagName: `v${version}`,
    version,
    name: `codexhost ${version}`,
    body: `## Changes\n\n- Release ${version}`,
    publishedAt: "2026-12-17T00:00:00.000Z",
    prerelease: false,
    assets: [
      {
        name: `codexhost-${version}-macos-arm64.dmg`,
        size: payload.length,
        sha256: sha256(payload),
      },
    ],
    ...overrides,
  };
}

describe(".part cross-mirror Range resume and low-speed watchdog", () => {
  const r2Url = r2AssetDownloadUrl("v1.5.0", "codexhost-1.5.0-macos-arm64.dmg");
  const cnbUrl =
    "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.5.0/codexhost-1.5.0-macos-arm64.dmg";
  const ghUrl =
    "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.5.0/codexhost-1.5.0-macos-arm64.dmg";

  it("resumes via HTTP 206 Range across mirrors when mirror 1 drops at 50% and verifies full-file SHA-256", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.alloc(1024, 0);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
    const midpoint = payload.length / 2;

    const observedRanges: Array<{ host: string; range: string | null }> = [];
    const progressEvents: number[] = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        // Let R2 win the probe, CNB slower.
        if (url === r2Url) return new Response(payload.subarray(0, 1), { status: 206 });
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(payload.subarray(0, 1), { status: 206 });
      }
      observedRanges.push({ host: new URL(url).hostname, range });
      if (url === r2Url) {
        // Deliver first 50%, then disconnect mid-stream.
        let sentFirst = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(payload.subarray(0, midpoint));
              return;
            }
            controller.error(new Error("simulated mid-stream disconnect"));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      if (url === cnbUrl) {
        expect(range).toBe(`bytes=${midpoint}-`);
        const remaining = payload.subarray(midpoint);
        return new Response(remaining, {
          status: 206,
          headers: {
            "content-range": `bytes ${midpoint}-${payload.length - 1}/${payload.length}`,
            "content-length": String(remaining.length),
          },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const destination = path.join(root, "resumed.dmg");
    const result = await downloadArtifact(
      {
        url: r2Url,
        alternateUrls: [cnbUrl, ghUrl],
        sha256: sha256(payload),
        size: payload.length,
      },
      destination,
      (progress) => {
        progressEvents.push(progress.downloadedBytes);
      },
      { fetch: fetchImpl, probeTimeoutMs: 300, stallTimeoutMs: 500, version: "1.5.0" },
    );

    expect(observedRanges).toEqual([
      { host: "dl.chost.dev", range: null },
      { host: "cnb.cool", range: `bytes=${midpoint}-` },
    ]);
    expect(result).toEqual({ bytes: payload.length, finalUrl: cnbUrl });
    expect(await readFile(destination)).toEqual(payload);
    // .part and .part.meta must be cleaned up after atomic commit.
    expect(await readdir(root)).toEqual(["resumed.dmg"]);
    // Progress never reset to 0 during 206 resume.
    expect(progressEvents).not.toContain(0);
    expect(progressEvents[0]).toBe(midpoint);
    expect(progressEvents.at(-1)).toBe(payload.length);
  });

  it("safely truncates .part and downloads from byte 0 when mirror 2 ignores Range and replies 200 OK", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const midpoint = Math.floor(payload.length / 2);
    const seenRanges: Array<{ host: string; range: string | null }> = [];
    const progressEvents: number[] = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        if (url === r2Url) return new Response(payload.subarray(0, 1), { status: 206 });
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(payload.subarray(0, 1), { status: 206 });
      }
      seenRanges.push({ host: new URL(url).hostname, range });
      if (url === r2Url) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(payload.subarray(0, midpoint));
              return;
            }
            controller.error(new Error("disconnect at 50%"));
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url === ghUrl) {
        // Server ignores Range header and returns full 200 OK body.
        return new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const destination = path.join(root, "fallback-200.dmg");
    const result = await downloadArtifact(
      { url: r2Url, alternateUrls: [ghUrl], sha256: sha256(payload), size: payload.length },
      destination,
      (progress) => {
        progressEvents.push(progress.downloadedBytes);
      },
      { fetch: fetchImpl, probeTimeoutMs: 300, stallTimeoutMs: 500 },
    );

    expect(seenRanges).toEqual([
      { host: "dl.chost.dev", range: null },
      { host: "github.com", range: `bytes=${midpoint}-` },
    ]);
    expect(result).toEqual({ bytes: payload.length, finalUrl: ghUrl });
    // File must match exact payload (not doubled or corrupted).
    expect(await readFile(destination)).toEqual(payload);
    expect(await readdir(root)).toEqual(["fallback-200.dmg"]);
    expect(progressEvents).toContain(0);
    expect(progressEvents.at(-1)).toBe(payload.length);
  });

  it.each(["416", "mismatched-content-range"] as const)(
    "truncates .part and retries from byte 0 on %s response",
    async (mode) => {
      const root = await temporaryDirectory();
      const payload = Buffer.from("range-edge-case-payload-0123456789");
      const midpoint = 12;
      const destination = path.join(root, `retry-${mode}.dmg`);

      // Seed valid .part + .part.meta at midpoint.
      await writeFile(`${destination}.part`, payload.subarray(0, midpoint));
      await writeFile(
        `${destination}.part.meta`,
        JSON.stringify({ sha256: sha256(payload), size: payload.length }),
      );

      const requests: Array<{ range: string | null }> = [];
      const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const range = new Headers(init?.headers).get("range");
        requests.push({ range });
        if (range !== null) {
          if (mode === "416") {
            return new Response(null, { status: 416 });
          }
          return new Response(payload.subarray(midpoint), {
            status: 206,
            headers: {
              // Wrong start offset (0 instead of midpoint).
              "content-range": `bytes 0-${payload.length - 1}/${payload.length}`,
            },
          });
        }
        return new Response(payload, { status: 200 });
      }) as unknown as typeof fetch;

      const result = await downloadArtifact(
        { url: r2Url, sha256: sha256(payload), size: payload.length },
        destination,
        undefined,
        { fetch: fetchImpl, stallTimeoutMs: 500 },
      );

      expect(requests).toEqual([{ range: `bytes=${midpoint}-` }, { range: null }]);
      expect(result).toEqual({ bytes: payload.length, finalUrl: r2Url });
      expect(await readFile(destination)).toEqual(payload);
      expect(await readdir(root)).toEqual([`retry-${mode}.dmg`]);
    },
  );

  it("aborts a sustained slow mirror without deleting .part and resumes fast on the next mirror", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.alloc(4096, 0x5a);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

    let slowStreamAborted = false;
    let slowBytesDelivered = 0;
    let fastResumeRange: string | null = null;

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        // Make CNB win probe so it starts first as the slow trickle mirror.
        if (url === cnbUrl) return new Response(payload.subarray(0, 1), { status: 206 });
        await new Promise((resolve) => setTimeout(resolve, 35));
        return new Response(payload.subarray(0, 1), { status: 206 });
      }
      if (url === cnbUrl) {
        // Trickle 32 bytes every 25ms (~1.28 KiB/s) — never triggers stallTimeoutMs (500ms),
        // but violates minSpeedBytesPerSecond (16 KiB/s) over lowSpeedWindowMs (90ms).
        let offset = 0;
        // Do not count a prefetched chunk as delivered while the downloader is still writing.
        const stream = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (init?.signal?.aborted) {
                slowStreamAborted = true;
                controller.error(new DOMException("Aborted", "AbortError"));
                return;
              }
              if (offset >= payload.length) {
                controller.close();
                return;
              }
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 25);
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(timer);
                    slowStreamAborted = true;
                    resolve();
                  },
                  { once: true },
                );
              });
              if (init?.signal?.aborted) {
                controller.error(new DOMException("Aborted", "AbortError"));
                return;
              }
              const next = payload.subarray(offset, Math.min(payload.length, offset + 32));
              offset += next.length;
              slowBytesDelivered = offset;
              controller.enqueue(next);
            },
            cancel() {
              slowStreamAborted = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      if (url === r2Url) {
        fastResumeRange = range;
        const match = /^bytes=(\d+)-$/u.exec(range ?? "");
        const start = match ? Number(match[1]) : 0;
        const rest = payload.subarray(start);
        return new Response(rest, {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            "content-length": String(rest.length),
          },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const destination = path.join(root, "watchdog-resumed.dmg");
    const result = await downloadArtifact(
      { url: cnbUrl, alternateUrls: [r2Url], sha256: sha256(payload), size: payload.length },
      destination,
      undefined,
      {
        fetch: fetchImpl,
        probeTimeoutMs: 250,
        stallTimeoutMs: 1_000,
        lowSpeedWindowMs: 90,
        minSpeedBytesPerSecond: 16 * 1024,
      },
    );

    expect(slowStreamAborted).toBe(true);
    expect(slowBytesDelivered).toBeGreaterThan(0);
    expect(slowBytesDelivered).toBeLessThan(payload.length);
    expect(fastResumeRange).toBe(`bytes=${slowBytesDelivered}-`);
    expect(result).toEqual({ bytes: payload.length, finalUrl: r2Url });
    expect(await readFile(destination)).toEqual(payload);
    expect(await readdir(root)).toEqual(["watchdog-resumed.dmg"]);
  });

  it("discards a stale .part file with a different target sha256 and downloads cleanly from byte 0", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("fresh-target-binary-v1.5.0");
    const destination = path.join(root, "stale-part.dmg");

    await writeFile(`${destination}.part`, Buffer.from("stale-old"));
    await writeFile(
      `${destination}.part.meta`,
      JSON.stringify({ version: "1.4.0", sha256: "0".repeat(64), size: payload.length }),
    );

    const seenRanges: Array<string | null> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seenRanges.push(new Headers(init?.headers).get("range"));
      return new Response(payload, { status: 200 });
    }) as unknown as typeof fetch;

    const result = await downloadArtifact(
      { url: r2Url, sha256: sha256(payload), size: payload.length },
      destination,
      undefined,
      { fetch: fetchImpl, version: "1.5.0" },
    );

    expect(seenRanges).toEqual([null]);
    expect(result).toEqual({ bytes: payload.length, finalUrl: r2Url });
    expect(await readFile(destination)).toEqual(payload);
    expect(await readdir(root)).toEqual(["stale-part.dmg"]);
  });

  it("recovers cleanly if a pre-existing .part prefix is corrupted (full-file SHA-256 detects corruption and retries from byte 0)", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("correct-full-installer-bytes-0123456789");
    const midpoint = 16;
    const destination = path.join(root, "corrupt-prefix.dmg");

    // Pre-existing .part claims matching metadata, but bytes on disk are poisoned.
    await writeFile(`${destination}.part`, Buffer.alloc(midpoint, 0xff));
    await writeFile(
      `${destination}.part.meta`,
      JSON.stringify({ sha256: sha256(payload), size: payload.length }),
    );

    const seenRanges: Array<string | null> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      seenRanges.push(range);
      if (range === `bytes=${midpoint}-`) {
        const rest = payload.subarray(midpoint);
        return new Response(rest, {
          status: 206,
          headers: {
            "content-range": `bytes ${midpoint}-${payload.length - 1}/${payload.length}`,
            "content-length": String(rest.length),
          },
        });
      }
      return new Response(payload, { status: 200 });
    }) as unknown as typeof fetch;

    const result = await downloadArtifact(
      { url: r2Url, sha256: sha256(payload), size: payload.length },
      destination,
      undefined,
      { fetch: fetchImpl },
    );

    expect(seenRanges).toEqual([`bytes=${midpoint}-`, null]);
    expect(result).toEqual({ bytes: payload.length, finalUrl: r2Url });
    expect(await readFile(destination)).toEqual(payload);
    expect(await readdir(root)).toEqual(["corrupt-prefix.dmg"]);
  });

  it("resumes an interrupted stageArtifact() download on a subsequent staging attempt", async () => {
    const root = await temporaryDirectory();
    const stateDirectory = path.join(root, "state");
    const payload = Buffer.from("staged-resumable-installer-payload-0123456789");
    const midpoint = 20;
    let attempt = 0;
    const seenRanges: Array<string | null> = [];

    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      seenRanges.push(range);
      attempt += 1;
      if (attempt === 1) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(payload.subarray(0, midpoint));
              return;
            }
            controller.error(new Error("network drop on first staging attempt"));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      expect(range).toBe(`bytes=${midpoint}-`);
      const rest = payload.subarray(midpoint);
      return new Response(rest, {
        status: 206,
        headers: {
          "content-range": `bytes ${midpoint}-${payload.length - 1}/${payload.length}`,
          "content-length": String(rest.length),
        },
      });
    }) as unknown as typeof fetch;

    const source = { url: r2Url, sha256: sha256(payload), size: payload.length };
    const downloader = (
      src: typeof source,
      dest: string,
      onProgress?: (p: { downloadedBytes: number; totalBytes: number | undefined }) => void,
    ) => downloadArtifact(src, dest, onProgress, { fetch: fetchImpl, version: "1.5.0" });

    await expect(
      stageArtifact({
        stateDirectory,
        version: "1.5.0",
        target: "macos-arm64",
        assetName: "codexhost-1.5.0-macos-arm64.dmg",
        source,
        download: downloader,
        reportDownload: async () => false,
      }),
    ).rejects.toThrow("network drop");

    const staged = await stageArtifact({
      stateDirectory,
      version: "1.5.0",
      target: "macos-arm64",
      assetName: "codexhost-1.5.0-macos-arm64.dmg",
      source,
      download: downloader,
      reportDownload: async () => false,
    });

    expect(seenRanges).toEqual([null, `bytes=${midpoint}-`]);
    expect(staged.version).toBe("1.5.0");
    expect(await readFile(staged.artifactPath as string)).toEqual(payload);
  });

  it("does not abort an already-received full response as low-speed when async onProgress outlasts lowSpeedWindowMs", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("single-chunk-complete-payload");
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") return new Response(payload.subarray(0, 1), { status: 206 });
      return new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    }) as unknown as typeof fetch;

    const destination = path.join(root, "slow-onprogress.dmg");
    const result = await downloadArtifact(
      { url: r2Url, alternateUrls: [cnbUrl], sha256: sha256(payload), size: payload.length },
      destination,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 110));
      },
      {
        fetch: fetchImpl,
        probeTimeoutMs: 200,
        stallTimeoutMs: 1_000,
        lowSpeedWindowMs: 40,
        minSpeedBytesPerSecond: 16 * 1024,
      },
    );

    expect(result).toEqual({ bytes: payload.length, finalUrl: r2Url });
    expect(await readFile(destination)).toEqual(payload);
  });

  it("preserves a non-empty .part prefix when a chunked 200 response closes early without Content-Length", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("early-eof-chunked-200-payload-0123456789");
    const midpoint = 16;
    const seenRanges: Array<{ host: string; range: string | null }> = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        if (url === r2Url) return new Response(payload.subarray(0, 1), { status: 206 });
        await new Promise((resolve) => setTimeout(resolve, 35));
        return new Response(payload.subarray(0, 1), { status: 206 });
      }
      seenRanges.push({ host: new URL(url).hostname, range });
      if (url === r2Url) {
        // Closes cleanly at midpoint without Content-Length header.
        return new Response(payload.subarray(0, midpoint), { status: 200 });
      }
      if (url === cnbUrl) {
        const rest = payload.subarray(midpoint);
        return new Response(rest, {
          status: 206,
          headers: {
            "content-range": `bytes ${midpoint}-${payload.length - 1}/${payload.length}`,
            "content-length": String(rest.length),
          },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const destination = path.join(root, "early-eof.dmg");
    const result = await downloadArtifact(
      { url: r2Url, alternateUrls: [cnbUrl], sha256: sha256(payload), size: payload.length },
      destination,
      undefined,
      { fetch: fetchImpl, probeTimeoutMs: 250, stallTimeoutMs: 500 },
    );

    expect(seenRanges).toEqual([
      { host: "dl.chost.dev", range: null },
      { host: "cnb.cool", range: `bytes=${midpoint}-` },
    ]);
    expect(result).toEqual({ bytes: payload.length, finalUrl: cnbUrl });
    expect(await readFile(destination)).toEqual(payload);
  });

  it("cleans up foreground .part and .part.meta files when all candidate mirrors fail", async () => {
    const root = await temporaryDirectory();
    const stateDirectory = path.join(root, "state");
    const launcherExecutable = path.join(root, "codexhost");
    const updaterExecutable = path.join(root, "codexhost-updater");
    await writeFile(launcherExecutable, "launcher\n");
    await writeFile(updaterExecutable, "updater\n");

    const payload = Buffer.from("foreground-cleanup-payload-0123456789");
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") return new Response(payload.subarray(0, 1), { status: 206 });
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(payload.subarray(0, 10));
            return;
          }
          controller.error(new Error("mid-stream failure"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    }) as unknown as typeof fetch;

    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "fg-fail",
      download: (source, destination, onProgress) =>
        downloadArtifact(source, destination, onProgress, {
          fetch: fetchImpl,
          stallTimeoutMs: 500,
        }),
    });

    await expect(
      manager.prepareMacOsDmg({
        version: "1.5.0",
        launcherPid: process.pid,
        launcherExecutable,
        runtimeDescriptorPath: path.join(root, "runtime-v1.json"),
        updaterExecutable,
        stateDirectory,
        appPath: path.join(root, "Applications", "codexhost.app"),
        artifact: { url: r2Url, sha256: sha256(payload), size: payload.length },
      }),
    ).rejects.toThrow("mid-stream failure");

    const workDirEntries = await readdir(path.join(stateDirectory, "update-1.5.0-fg-fail"));
    expect(workDirEntries.some((name) => name.includes(".part"))).toBe(false);
    expect(workDirEntries.some((name) => name.endsWith(".download"))).toBe(false);
  });

  it("recovers on the first stageArtifact() retry from a leftover .download file without failing EEXIST", async () => {
    const root = await temporaryDirectory();
    const stateDirectory = path.join(root, "state");
    const payload = Buffer.from("crash-leftover-download-payload");
    const assetName = "codexhost-1.5.0-macos-arm64.dmg";
    const versionDirectory = path.join(stateDirectory, "staged", "update-1.5.0");
    await mkdir(versionDirectory, { recursive: true });
    // Simulate a crash after downloadArtifact committed `.download` before replaceFile ran.
    await writeFile(path.join(versionDirectory, `.${assetName}.download`), payload);

    const downloadSpy = vi.fn();
    const staged = await stageArtifact({
      stateDirectory,
      version: "1.5.0",
      target: "macos-arm64",
      assetName,
      source: { url: r2Url, sha256: sha256(payload), size: payload.length },
      download: downloadSpy,
      reportDownload: async () => false,
    });

    expect(downloadSpy).not.toHaveBeenCalled();
    expect(staged.size).toBe(payload.length);
    expect(await readFile(staged.artifactPath as string)).toEqual(payload);
  });

  it("discards a corrupt leftover .download file while preserving .part for Range resume on the next stageArtifact() attempt", async () => {
    const root = await temporaryDirectory();
    const stateDirectory = path.join(root, "state");
    const payload = Buffer.from("corrupt-download-with-resumable-part-0123456789");
    const midpoint = 18;
    const assetName = "codexhost-1.5.0-macos-arm64.dmg";
    const versionDirectory = path.join(stateDirectory, "staged", "update-1.5.0");
    const temporaryPath = path.join(versionDirectory, `.${assetName}.download`);
    await mkdir(versionDirectory, { recursive: true });
    await writeFile(temporaryPath, Buffer.from("corrupt-leftover-download"));
    await writeFile(`${temporaryPath}.part`, payload.subarray(0, midpoint));
    await writeFile(
      `${temporaryPath}.part.meta`,
      JSON.stringify({ version: "1.5.0", sha256: sha256(payload), size: payload.length }),
    );

    const seenRanges: Array<string | null> = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      seenRanges.push(range);
      expect(range).toBe(`bytes=${midpoint}-`);
      const rest = payload.subarray(midpoint);
      return new Response(rest, {
        status: 206,
        headers: {
          "content-range": `bytes ${midpoint}-${payload.length - 1}/${payload.length}`,
          "content-length": String(rest.length),
        },
      });
    }) as unknown as typeof fetch;

    const staged = await stageArtifact({
      stateDirectory,
      version: "1.5.0",
      target: "macos-arm64",
      assetName,
      source: { url: r2Url, sha256: sha256(payload), size: payload.length },
      download: (src, dest, onProgress) =>
        downloadArtifact(src, dest, onProgress, { fetch: fetchImpl, version: "1.5.0" }),
      reportDownload: async () => false,
    });

    expect(seenRanges).toEqual([`bytes=${midpoint}-`]);
    expect(staged.size).toBe(payload.length);
    expect(await readFile(staged.artifactPath as string)).toEqual(payload);
  });

  it("never lets an invalid non-semver candidate from a higher-ranked source overwrite a valid SemVer", async () => {
    const winner = await raceReleaseDiscoveryDetailed({
      fetchR2: async () => ({ version: "1.6.0" }),
      fetchGitHub: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { version: "nightly" };
      },
      getVersion: (entry) => entry.version,
      freshnessWaitMs: 100,
    });
    expect(winner).toEqual({ source: "r2", value: { version: "1.6.0" } });
  });
});

describe("Cloudflare R2 (dl.chost.dev) 3rd official mirror", () => {
  it("enforces strict host allowlist for dl.chost.dev and rejects cross-provider redirects", async () => {
    expect(isAllowedR2Host("dl.chost.dev")).toBe(true);
    expect(isAllowedR2Host("DL.CHOST.DEV")).toBe(true);
    expect(isAllowedR2Host("evil.dl.chost.dev")).toBe(false);
    expect(isAllowedR2Host("chost.dev")).toBe(false);
    expect(isAllowedR2Host("cnb.cool")).toBe(false);
    expect(isAllowedR2Host("github.com")).toBe(false);

    for (const target of [
      "http://dl.chost.dev/releases/latest/release-manifest.json",
      "https://evil.dl.chost.dev/releases/latest/release-manifest.json",
      "https://github.com/BytePioneer-AI/codex-host/releases/latest/download/release-manifest.json",
      "https://asset.cnb.cool/blobs/file.dmg",
    ]) {
      const fetchImpl = vi.fn(
        async () => new Response(null, { status: 302, headers: { location: target } }),
      ) as unknown as typeof fetch;
      await expect(
        fetchWithAllowedRedirects(CODEXHOST_R2_LATEST_MANIFEST_URL, { fetch: fetchImpl }),
      ).rejects.toThrow();
    }
  });

  it("races R2 + CNB + GitHub symmetrically and picks R2 when R2 has the highest version or survives outages", async () => {
    const payload = Buffer.from("r2-release-1.6.0-payload");
    const r2Manifest = makeManifest("1.6.0", payload);
    const oldManifest = makeManifest("1.5.0", Buffer.from("older-1.5.0"));

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_R2_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(r2Manifest), { status: 200 });
      }
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(oldManifest), { status: 200 });
      }
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        return new Response(null, { status: 503 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({ fetch: fetchImpl, freshnessWaitMs: 300 });
    expect(release.version).toBe("1.6.0");
    expect(release.discoverySource).toBe("r2");

    const selected = selectInstallerReleaseArtifact(release, "macos-arm64");
    expect(selected.source).toEqual({
      url: "https://dl.chost.dev/releases/v1.6.0/codexhost-1.6.0-macos-arm64.dmg",
      alternateUrls: [
        "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.6.0/codexhost-1.6.0-macos-arm64.dmg",
        "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.6.0/codexhost-1.6.0-macos-arm64.dmg",
      ],
      sha256: sha256(payload),
      size: payload.length,
    });
  });

  it("refuses cross-mirror alternate URLs when R2 disagrees with GitHub/CNB on same-version SHA-256", async () => {
    const goodPayload = Buffer.from("good-1.6.0");
    const ghManifest = makeManifest("1.6.0", goodPayload);
    const cnbManifest = makeManifest("1.6.0", goodPayload);
    const tamperedR2 = makeManifest("1.6.0", goodPayload, {
      assets: [
        {
          name: "codexhost-1.6.0-macos-arm64.dmg",
          size: goodPayload.length,
          sha256: "f".repeat(64),
        },
      ],
    });

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(ghManifest), { status: 200 });
      }
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbManifest), { status: 200 });
      }
      if (url === CODEXHOST_R2_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(tamperedR2), { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({ fetch: fetchImpl, freshnessWaitMs: 300 });
    expect(release.version).toBe("1.6.0");
    expect(release.discoverySource).toBe("github");
    expect(release.assets[0]?.digest).toBe(`sha256:${sha256(goodPayload)}`);
    expect(release.assets[0]?.alternateDownloadUrls).toBeUndefined();
  });

  it("never uses or allows dl.chost.dev for non-official custom repositories", async () => {
    const bytes = Buffer.from("custom-fork-1.6.0");
    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://api.github.com/repos/custom-org/custom-repo/releases/latest") {
        return new Response(
          JSON.stringify({
            tag_name: "v1.6.0",
            html_url: "https://github.com/custom-org/custom-repo/releases/tag/v1.6.0",
            published_at: "2026-12-17T00:00:00.000Z",
            draft: false,
            prerelease: false,
            body: "## Custom fork",
            assets: [
              {
                name: "codexhost-1.6.0-macos-arm64.dmg",
                size: bytes.length,
                digest: `sha256:${sha256(bytes)}`,
                browser_download_url:
                  "https://github.com/custom-org/custom-repo/releases/download/v1.6.0/codexhost-1.6.0-macos-arm64.dmg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      githubRepo: "custom-org/custom-repo",
      r2Mirror: {},
    });
    expect(requestedUrls).toEqual([
      "https://api.github.com/repos/custom-org/custom-repo/releases/latest",
    ]);
    expect(release.assets[0]?.alternateDownloadUrls).toBeUndefined();

    // Direct R2 fetch for custom repo must also reject.
    await expect(
      fetchLatestR2Release({ githubRepo: "custom-org/custom-repo", fetch: fetchImpl }),
    ).rejects.toThrow("official codexhost repository");

    // selectInstallerReleaseArtifact must reject dl.chost.dev URLs for custom repos.
    expect(() =>
      selectInstallerReleaseArtifact(
        {
          ...release,
          assets: [
            {
              ...release.assets[0]!,
              alternateDownloadUrls: [
                "https://dl.chost.dev/releases/v1.6.0/codexhost-1.6.0-macos-arm64.dmg",
              ],
            },
          ],
        },
        "macos-arm64",
        { githubRepo: "custom-org/custom-repo", r2Mirror: true },
      ),
    ).toThrow("unexpected alternate download URL");
  });

  it("fails silently when dl.chost.dev is 404/unreachable and seamlessly falls back to CNB and GitHub", async () => {
    const payload = Buffer.from("fallback-from-r2-outage");
    const manifest = makeManifest("1.6.0", payload);

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_R2_LATEST_MANIFEST_URL) {
        return new Response(null, { status: 404 });
      }
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        throw new Error("ECONNREFUSED github.com");
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({ fetch: fetchImpl, freshnessWaitMs: 200 });
    expect(release.version).toBe("1.6.0");
    expect(release.discoverySource).toBe("cnb");

    // Download telemetry reports source="r2" when an official download completes from dl.chost.dev.
    const root = await temporaryDirectory();
    const sent: Array<Record<string, unknown>> = [];
    const ok = await reportReleaseDownload({
      version: "1.6.0",
      source: selectInstallerReleaseArtifact(release, "macos-arm64").source,
      finalUrl: "https://dl.chost.dev/releases/v1.6.0/codexhost-1.6.0-macos-arm64.dmg",
      assetName: "codexhost-1.6.0-macos-arm64.dmg",
      platform: "macos-arm64",
      distribution: "installer",
      dataDirectory: root,
      environment: {},
      fetchImpl: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    });
    expect(ok).toBe(true);
    expect(sent).toEqual([
      {
        version: "1.6.0",
        source: "r2",
        asset: "codexhost-1.6.0-macos-arm64.dmg",
        platform: "macos-arm64",
        channel: "app",
      },
    ]);
  });
});
