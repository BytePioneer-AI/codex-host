import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  CODEXHOST_GITHUB_LATEST_MANIFEST_URL,
  downloadArtifact,
  fetchLatestGitHubManifestRelease,
  fetchLatestRelease,
  fetchWithAllowedRedirects,
  isAllowedGitHubStaticHost,
  parseCnbReleaseManifest,
  parseReleaseManifest,
  reportReleaseDownload,
  selectInstallerReleaseArtifact,
  stageArtifact,
} from "../src/index.js";

const roots: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-cnb-updater-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function cnbManifest(overrides: Record<string, unknown> = {}) {
  const payload = Buffer.from("installer-binary-v1.3.0");
  return {
    schemaVersion: 1,
    tagName: "v1.3.0",
    version: "1.3.0",
    name: "codexhost 1.3.0",
    body: "## Changes\n\n- CNB mirror support",
    publishedAt: "2026-12-13T00:00:00.000Z",
    prerelease: false,
    assets: [
      {
        name: "codexhost-1.3.0-macos-arm64.dmg",
        size: payload.length,
        sha256: sha256(payload),
      },
    ],
    ...overrides,
  };
}

function githubReleasePayload(
  version = "1.3.0",
  repo = "BytePioneer-AI/codex-host",
  bytes = Buffer.from("installer-binary-v1.3.0"),
) {
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/${repo}/releases/tag/v${version}`,
    published_at: "2026-12-13T00:00:00.000Z",
    draft: false,
    prerelease: false,
    body: `## Release ${version}`,
    assets: [
      {
        name: `codexhost-${version}-macos-arm64.dmg`,
        size: bytes.length,
        digest: `sha256:${sha256(bytes)}`,
        browser_download_url: `https://github.com/${repo}/releases/download/v${version}/codexhost-${version}-macos-arm64.dmg`,
      },
    ],
  };
}

function streamFromChunks(
  chunks: Uint8Array[],
  options: { hangAfterChunkIndex?: number; errorAfterChunkIndex?: number } = {},
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.errorAfterChunkIndex !== undefined && index === options.errorAfterChunkIndex) {
        controller.error(new Error("simulated stream disconnect"));
        return;
      }
      if (options.hangAfterChunkIndex !== undefined && index === options.hangAfterChunkIndex) {
        return new Promise(() => undefined);
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]!);
      index += 1;
    },
  });
}

describe("safe redirect fetch whitelist", () => {
  it("follows allowlisted CNB and GitHub hops and strips sensitive headers across redirects", async () => {
    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seenHeaders.push({
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
      });
      expect(init?.redirect).toBe("manual");
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/release-manifest.json",
          },
        });
      }
      if (url.startsWith("https://cnb.cool/")) {
        return new Response(null, {
          status: 307,
          headers: {
            location: "https://asset.cnb.cool/blobs/release-manifest.json?sig=ok",
          },
        });
      }
      return new Response(JSON.stringify(cnbManifest()), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchWithAllowedRedirects(CODEXHOST_CNB_LATEST_MANIFEST_URL, {
      fetch: fetchImpl,
      headers: {
        authorization: "Bearer secret",
        cookie: "session=secret",
        "proxy-authorization": "Basic secret",
        "if-none-match": '"etag-1"',
        "user-agent": "codexhost-updater",
      },
    });
    expect(result.response.status).toBe(200);
    expect(result.finalUrl).toBe("https://asset.cnb.cool/blobs/release-manifest.json?sig=ok");
    expect(seenHeaders).toHaveLength(3);
    for (const hop of seenHeaders) {
      expect(hop.headers).not.toHaveProperty("authorization");
      expect(hop.headers).not.toHaveProperty("cookie");
      expect(hop.headers).not.toHaveProperty("proxy-authorization");
    }
    expect(seenHeaders[2]?.headers).not.toHaveProperty("if-none-match");
    expect(seenHeaders[2]?.headers["user-agent"]).toBe("codexhost-updater");
  });

  it.each([
    ["HTTP downgrade", "http://asset.cnb.cool/file.dmg"],
    ["disallowed third-party host", "https://evil.example.com/file.dmg"],
    ["CNB arbitrary subdomain", "https://evil.cnb.cool/file.dmg"],
    ["CNB nested asset subdomain", "https://sub.asset.cnb.cool/file.dmg"],
    ["cross-provider redirect CNB -> GitHub", "https://github.com/BytePioneer-AI/codex-host"],
  ])("rejects %s during CNB redirect following", async (_label, targetLocation) => {
    const fetchImpl = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: targetLocation },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchWithAllowedRedirects(CODEXHOST_CNB_LATEST_MANIFEST_URL, { fetch: fetchImpl }),
    ).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["HTTP downgrade", "http://release-assets.githubusercontent.com/file.dmg"],
    ["evil suffix host", "https://evilgithubusercontent.com/file.dmg"],
    ["arbitrary githubusercontent subdomain", "https://evil.githubusercontent.com/file.dmg"],
    ["evil github subdomain", "https://evil.github.com/file.dmg"],
    ["cross-provider redirect GitHub -> CNB", "https://asset.cnb.cool/file.dmg"],
  ])("rejects %s during GitHub redirect following", async (_label, targetLocation) => {
    const fetchImpl = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: targetLocation },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchWithAllowedRedirects(
        "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
        { fetch: fetchImpl },
      ),
    ).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects redirect chains longer than 5 hops", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://asset.cnb.cool/loop" },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchWithAllowedRedirects(CODEXHOST_CNB_LATEST_MANIFEST_URL, { fetch: fetchImpl }),
    ).rejects.toThrow("exceeded 5 redirects");
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it("restricts isAllowedGitHubStaticHost to known GitHub release/static CDN hosts and excludes api.github.com", () => {
    for (const allowed of [
      "github.com",
      "codeload.github.com",
      "raw.githubusercontent.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "github-releases.githubusercontent.com",
    ]) {
      expect(isAllowedGitHubStaticHost(allowed)).toBe(true);
    }
    for (const disallowed of [
      "api.github.com",
      "evil.github.com",
      "evil.githubusercontent.com",
      "gist.githubusercontent.com",
      "cnb.cool",
    ]) {
      expect(isAllowedGitHubStaticHost(disallowed)).toBe(false);
    }
  });
});

describe("CNB manifest parsing and dual-source version discovery", () => {
  it("validates CNB manifest schema and constructs GitHub alternate URLs", () => {
    const manifest = cnbManifest();
    const parsed = parseCnbReleaseManifest(manifest);
    expect(parsed.version).toBe("1.3.0");
    expect(parsed.tagName).toBe("v1.3.0");
    expect(parsed.publishedAt).toBe("2026-12-13T00:00:00.000Z");
    expect(parsed.releaseNotes).toBe("## Changes\n\n- CNB mirror support");
    expect(parsed.releaseNotesUrl).toBe(
      "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.3.0",
    );

    const selected = selectInstallerReleaseArtifact(parsed, "macos-arm64");
    expect(selected.source).toEqual({
      url: "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
      alternateUrls: [
        "https://dl.chost.dev/releases/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
        "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
      ],
      sha256: manifest.assets[0]!.sha256,
      size: manifest.assets[0]!.size,
    });

    expect(() => parseCnbReleaseManifest(cnbManifest({ schemaVersion: 2 }))).toThrow("invalid");
    expect(() => parseCnbReleaseManifest(cnbManifest({ prerelease: true }))).toThrow("invalid");
    expect(() =>
      parseCnbReleaseManifest(cnbManifest({ tagName: "v1.3.0", version: "1.3.1" })),
    ).toThrow("do not match");
    expect(() =>
      parseCnbReleaseManifest(
        cnbManifest({
          assets: [{ name: "codexhost-1.3.0-macos-arm64.dmg", size: 0, sha256: "a".repeat(64) }],
        }),
      ),
    ).toThrow("invalid");
    expect(() =>
      parseCnbReleaseManifest(
        cnbManifest({
          assets: [{ name: "codexhost-1.3.0-macos-arm64.dmg", size: 10, sha256: "INVALID" }],
        }),
      ),
    ).toThrow("invalid");
  });

  it("symmetrically waits within freshnessWaitMs when CNB responds first so check and start converge on the highest version", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.2.5", version: "1.2.5" })), {
          status: 200,
        });
      }
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.3.0", version: "1.3.0" })), {
          status: 200,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      currentVersion: "1.2.0",
      freshnessWaitMs: 400,
    });
    expect(release.version).toBe("1.3.0");
    expect(release.discoverySource).toBe("github");
    expect(fetchImpl.mock.calls.some(([input]) => String(input).includes("api.github.com"))).toBe(
      false,
    );
    expect(release.assets[0]?.downloadUrl).toBe(
      "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    );
    expect(release.assets[0]?.alternateDownloadUrls).toEqual([
      "https://dl.chost.dev/releases/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
      "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    ]);
  });

  it("symmetrically waits for CNB when GitHub responds first with an older version", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.2.0", version: "1.2.0" })), {
          status: 200,
        });
      }
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.3.0", version: "1.3.0" })), {
          status: 200,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      currentVersion: "1.2.0",
      freshnessWaitMs: 400,
    });
    expect(release.version).toBe("1.3.0");
    expect(release.discoverySource).toBe("cnb");
    expect(release.assets[0]?.downloadUrl).toBe(
      "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    );
    expect(release.assets[0]?.alternateDownloadUrls).toEqual([
      "https://dl.chost.dev/releases/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
      "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    ]);
  });

  it("returns CNB and aborts hanging GitHub once freshnessWaitMs elapses", async () => {
    let githubAborted = false;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbManifest()), { status: 200 });
      }
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            githubAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      currentVersion: "1.2.0",
      freshnessWaitMs: 60,
    });
    expect(githubAborted).toBe(true);
    expect(release.version).toBe("1.3.0");
    expect(release.discoverySource).toBe("cnb");
    expect(release.assets[0]?.downloadUrl).toBe(
      "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    );
    expect(release.assets[0]?.alternateDownloadUrls).toEqual([
      "https://dl.chost.dev/releases/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
      "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    ]);
  });

  it("preserves both GitHub and CNB underlying causes (redacted) when all discovery sources fail", async () => {
    const githubError = new TypeError("fetch failed", {
      cause: Object.assign(
        new Error("unable to verify the first certificate via http://user:pass@proxy.corp:8080"),
        { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" },
      ),
    });
    const cnbError = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
        code: "ECONNREFUSED",
      }),
    });

    await expect(
      fetchLatestRelease({
        r2Mirror: false,
        fetchGitHub: async () => {
          throw githubError;
        },
        fetchCnb: async () => {
          throw cnbError;
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("GitHub:");
      expect(message).toContain("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
      expect(message).toContain("CNB:");
      expect(message).toContain("ECONNREFUSED");
      expect(message).toContain("http://proxy.corp:8080");
      expect(message).not.toContain("user:pass");
      expect(message.length).toBeLessThanOrEqual(500);
      return true;
    });
  });

  it("preserves an already-received CNB candidate when overall timeoutMs fires, while still honoring user cancellation", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(JSON.stringify(cnbManifest()), { status: 200 });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        });
      });
    }) as unknown as typeof fetch;

    // Overall timeoutMs (60ms) fires during the 500ms freshness window after CNB already resolved at 20ms.
    const timedRelease = await fetchLatestRelease({
      fetch: fetchImpl,
      timeoutMs: 60,
      freshnessWaitMs: 500,
    });
    expect(timedRelease.version).toBe("1.3.0");
    expect(timedRelease.discoverySource).toBe("cnb");

    // Caller-initiated AbortController abort during the wait MUST reject instead of returning CNB.
    const userAbort = new AbortController();
    setTimeout(() => userAbort.abort(), 50);
    await expect(
      fetchLatestRelease({
        fetch: fetchImpl,
        signal: userAbort.signal,
        freshnessWaitMs: 500,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("waits for the GitHub freshness window when CNB returns a version equal to or older than currentVersion", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.2.0", version: "1.2.0" })), {
          status: 200,
        });
      }
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.3.0", version: "1.3.0" })), {
          status: 200,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      currentVersion: "1.2.0",
      freshnessWaitMs: 500,
    });
    expect(release.version).toBe("1.3.0");
    expect(release.assets[0]?.downloadUrl).toContain("https://github.com/");
    expect(release.assets[0]?.alternateDownloadUrls).toEqual([
      "https://dl.chost.dev/releases/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
      "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    ]);
  });

  it("accepts CNB when CNB returns currentVersion and GitHub misses the freshness window", async () => {
    let githubAborted = false;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbManifest({ tagName: "v1.2.0", version: "1.2.0" })), {
          status: 200,
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          githubAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      currentVersion: "1.2.0",
      freshnessWaitMs: 60,
    });
    expect(release.version).toBe("1.2.0");
    expect(githubAborted).toBe(true);
  });

  it("completes discovery and verified download purely via CNB when GitHub is unreachable", async () => {
    const root = await temporaryDirectory();
    const bytes = Buffer.from("pure-cnb-dmg-payload-1.3.0");
    const manifest = cnbManifest({
      assets: [
        {
          name: "codexhost-1.3.0-macos-arm64.dmg",
          size: bytes.length,
          sha256: sha256(bytes),
        },
      ],
    });

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("github.com")) {
        throw new Error("ECONNREFUSED api.github.com");
      }
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://asset.cnb.cool/v1.3.0/release-manifest.json" },
        });
      }
      if (url === "https://asset.cnb.cool/v1.3.0/release-manifest.json") {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (
        url ===
        "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg"
      ) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://asset.cnb.cool/v1.3.0/codexhost-1.3.0-macos-arm64.dmg" },
        });
      }
      if (url === "https://asset.cnb.cool/v1.3.0/codexhost-1.3.0-macos-arm64.dmg") {
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-0") {
          return new Response(bytes.subarray(0, 1), { status: 206 });
        }
        return new Response(bytes, { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const discovered = await fetchLatestRelease({ fetch: fetchImpl, currentVersion: "1.2.0" });
    const selected = selectInstallerReleaseArtifact(discovered, "macos-arm64");
    const destination = path.join(root, "update.dmg");
    const result = await downloadArtifact(selected.source, destination, undefined, {
      fetch: fetchImpl,
      probeTimeoutMs: 200,
      stallTimeoutMs: 500,
    });

    expect(result).toEqual({
      bytes: bytes.length,
      finalUrl: "https://asset.cnb.cool/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    });
    expect(await readFile(destination)).toEqual(bytes);
  });

  it("never enables CNB mirror for non-official custom GitHub repositories", async () => {
    const requestedUrls: string[] = [];
    const bytes = Buffer.from("fork-binary");
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://api.github.com/repos/someone/fork/releases/latest") {
        return new Response(JSON.stringify(githubReleasePayload("1.3.0", "someone/fork", bytes)), {
          status: 200,
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({
      fetch: fetchImpl,
      githubRepo: "someone/fork",
      currentVersion: "1.2.0",
    });
    expect(requestedUrls).toEqual(["https://api.github.com/repos/someone/fork/releases/latest"]);
    expect(release.assets[0]?.alternateDownloadUrls).toBeUndefined();
    const selected = selectInstallerReleaseArtifact(release, "macos-arm64", {
      githubRepo: "someone/fork",
    });
    expect(selected.source.alternateUrls).toBeUndefined();
  });

  it("does not attach official CNB alternateDownloadUrls when parsing manifest for a custom GitHub repository", () => {
    const parsed = parseReleaseManifest(cnbManifest(), {
      primarySource: "github",
      githubRepo: "someone/fork",
    });
    expect(parsed.releaseNotesUrl).toBe("https://github.com/someone/fork/releases/tag/v1.3.0");
    expect(parsed.assets[0]?.downloadUrl).toBe(
      "https://github.com/someone/fork/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg",
    );
    expect(parsed.assets[0]?.alternateDownloadUrls).toBeUndefined();
  });

  it("follows GitHub static redirects, recovers from transient 404 via HEAD latest, and blocks api.github.com redirects", async () => {
    const manifest = cnbManifest({ tagName: "v1.4.0", version: "1.4.0" });
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        return new Response(null, { status: 404 });
      }
      if (
        url === "https://github.com/BytePioneer-AI/codex-host/releases/latest" &&
        init?.method === "HEAD"
      ) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.4.0" },
        });
      }
      if (
        url ===
        "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.4.0/release-manifest.json"
      ) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://release-assets.githubusercontent.com/blobs/release-manifest.json",
          },
        });
      }
      if (url === "https://release-assets.githubusercontent.com/blobs/release-manifest.json") {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestGitHubManifestRelease({ fetch: fetchImpl });
    expect(release.version).toBe("1.4.0");
    expect(release.assets[0]?.downloadUrl).toBe(
      "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.4.0/codexhost-1.3.0-macos-arm64.dmg",
    );

    const apiBounceFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: {
            location: "https://api.github.com/repos/BytePioneer-AI/codex-host/releases/latest",
          },
        }),
    ) as unknown as typeof fetch;
    await expect(fetchLatestGitHubManifestRelease({ fetch: apiBounceFetch })).rejects.toThrow(
      "not allowed for github-static",
    );

    const oversizedFetch = vi.fn(
      async () => new Response("x".repeat(600 * 1024), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(fetchLatestGitHubManifestRelease({ fetch: oversizedFetch })).rejects.toThrow(
      "exceeded maximum size",
    );
  });

  it("refuses cross-mirror alternate download URLs when GitHub and CNB disagree on same-version SHA-256", async () => {
    const ghManifest = cnbManifest({
      tagName: "v1.3.0",
      version: "1.3.0",
      assets: [{ name: "codexhost-1.3.0-macos-arm64.dmg", size: 100, sha256: "a".repeat(64) }],
    });
    const cnbConflict = cnbManifest({
      tagName: "v1.3.0",
      version: "1.3.0",
      assets: [{ name: "codexhost-1.3.0-macos-arm64.dmg", size: 100, sha256: "b".repeat(64) }],
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === CODEXHOST_GITHUB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(ghManifest), { status: 200 });
      }
      if (url === CODEXHOST_CNB_LATEST_MANIFEST_URL) {
        return new Response(JSON.stringify(cnbConflict), { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const release = await fetchLatestRelease({ fetch: fetchImpl, freshnessWaitMs: 200 });
    expect(release.version).toBe("1.3.0");
    expect(release.discoverySource).toBe("github");
    expect(release.assets[0]?.digest).toBe(`sha256:${"a".repeat(64)}`);
    expect(release.assets[0]?.alternateDownloadUrls).toBeUndefined();
  });
});

describe("concurrent speed-racing download and automatic fallback", () => {
  const ghUrl =
    "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg";
  const cnbUrl =
    "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.3.0/codexhost-1.3.0-macos-arm64.dmg";

  it("races Range: bytes=0-0 probes, cancels the losing probe, and downloads from the fastest source", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("fastest-cnb-dmg-content");
    let githubProbeAborted = false;
    let cnbProbeBodyCancelled = false;
    const downloadHosts: string[] = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        if (url === ghUrl) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              githubProbeAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        if (url === cnbUrl) {
          const probeStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload.subarray(0, 1));
            },
            cancel() {
              cnbProbeBodyCancelled = true;
            },
          });
          return new Response(probeStream, { status: 206 });
        }
      }
      downloadHosts.push(new URL(url).hostname);
      if (url === cnbUrl) {
        return new Response(payload, { status: 200 });
      }
      throw new Error(`unexpected download URL: ${url}`);
    }) as unknown as typeof fetch;

    const destination = path.join(root, "raced.dmg");
    const result = await downloadArtifact(
      { url: ghUrl, alternateUrls: [cnbUrl], sha256: sha256(payload), size: payload.length },
      destination,
      undefined,
      { fetch: fetchImpl, probeTimeoutMs: 500, stallTimeoutMs: 500 },
    );

    expect(githubProbeAborted).toBe(true);
    expect(cnbProbeBodyCancelled).toBe(true);
    expect(downloadHosts).toEqual(["cnb.cool"]);
    expect(result.finalUrl).toBe(cnbUrl);
    expect(await readFile(destination)).toEqual(payload);
  });

  it.each(["stall", "disconnect", "sha256-mismatch"] as const)(
    "cleans partial file and falls back to the alternate source on winner %s",
    async (failureMode) => {
      const root = await temporaryDirectory();
      const goodPayload = Buffer.from("good-installer-bytes-1234567890");
      const badPayload = Buffer.from("corrupted-bytes-xxxx-1234567890");
      const progressEvents: number[] = [];
      const downloadOrder: string[] = [];

      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-0") {
          // Make CNB win the probe.
          if (url === cnbUrl) return new Response(goodPayload.subarray(0, 1), { status: 206 });
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Response(goodPayload.subarray(0, 1), { status: 206 });
        }
        downloadOrder.push(new URL(url).hostname);
        if (url === cnbUrl) {
          if (failureMode === "stall") {
            return new Response(
              streamFromChunks([goodPayload.subarray(0, 5)], { hangAfterChunkIndex: 1 }),
              { status: 200 },
            );
          }
          if (failureMode === "disconnect") {
            return new Response(
              streamFromChunks([goodPayload.subarray(0, 5)], { errorAfterChunkIndex: 1 }),
              { status: 200 },
            );
          }
          return new Response(badPayload, { status: 200 });
        }
        if (url === ghUrl) {
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://release-assets.githubusercontent.com/codexhost-1.3.0.dmg",
            },
          });
        }
        if (url === "https://release-assets.githubusercontent.com/codexhost-1.3.0.dmg") {
          return new Response(goodPayload, { status: 200 });
        }
        throw new Error(`unexpected URL: ${url}`);
      }) as unknown as typeof fetch;

      const destination = path.join(root, `fallback-${failureMode}.dmg`);
      const result = await downloadArtifact(
        {
          url: ghUrl,
          alternateUrls: [cnbUrl],
          sha256: sha256(goodPayload),
          size: goodPayload.length,
        },
        destination,
        (progress) => {
          progressEvents.push(progress.downloadedBytes);
        },
        { fetch: fetchImpl, probeTimeoutMs: 500, stallTimeoutMs: 60 },
      );

      expect(downloadOrder).toEqual([
        "cnb.cool",
        "github.com",
        "release-assets.githubusercontent.com",
      ]);
      expect(result.finalUrl).toBe(
        "https://release-assets.githubusercontent.com/codexhost-1.3.0.dmg",
      );
      expect(await readFile(destination)).toEqual(goodPayload);
      expect(progressEvents).toContain(0);
      expect(progressEvents.at(-1)).toBe(goodPayload.length);
    },
  );

  it("aborts and falls back when the winning source hangs before returning response headers", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("header-timeout-fallback-payload");
    let hungRequestAborted = false;
    const attemptedHosts: string[] = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        // Both probes hang past probeTimeoutMs so download falls back to default order [ghUrl, cnbUrl].
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      attemptedHosts.push(new URL(url).hostname);
      if (url === ghUrl) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            hungRequestAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (url === cnbUrl) {
        return new Response(payload, { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const destination = path.join(root, "header-timeout.dmg");
    const started = Date.now();
    const result = await downloadArtifact(
      { url: ghUrl, alternateUrls: [cnbUrl], sha256: sha256(payload), size: payload.length },
      destination,
      undefined,
      { fetch: fetchImpl, probeTimeoutMs: 40, stallTimeoutMs: 60 },
    );

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(hungRequestAborted).toBe(true);
    expect(attemptedHosts).toEqual(["github.com", "cnb.cool"]);
    expect(result).toEqual({ bytes: payload.length, finalUrl: cnbUrl });
    expect(await readFile(destination)).toEqual(payload);
  });

  it("preserves an existing destination file and does not fall back on EEXIST", async () => {
    const root = await temporaryDirectory();
    const destination = path.join(root, "already-exists.dmg");
    const existingContent = Buffer.from("do-not-delete-me");
    await writeFile(destination, existingContent);

    const payload = Buffer.from("new-download-payload");
    const fullDownloads: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        return new Response(payload.subarray(0, 1), { status: 206 });
      }
      fullDownloads.push(url);
      return new Response(payload, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      downloadArtifact(
        { url: ghUrl, alternateUrls: [cnbUrl], sha256: sha256(payload), size: payload.length },
        destination,
        undefined,
        { fetch: fetchImpl, probeTimeoutMs: 200, stallTimeoutMs: 200 },
      ),
    ).rejects.toMatchObject({ code: "EEXIST" });

    expect(fullDownloads).toHaveLength(1);
    expect(await readFile(destination)).toEqual(existingContent);
  });

  it("removes the temporary file when every candidate fails", async () => {
    const root = await temporaryDirectory();
    const payload = Buffer.from("expected-payload");
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") return new Response(payload.subarray(0, 1), { status: 206 });
      return new Response(Buffer.from("wrong-payload!!!"), { status: 200 });
    }) as unknown as typeof fetch;

    const destination = path.join(root, "failed.dmg");
    await expect(
      downloadArtifact(
        { url: ghUrl, alternateUrls: [cnbUrl], sha256: sha256(payload), size: payload.length },
        destination,
        undefined,
        { fetch: fetchImpl, probeTimeoutMs: 200, stallTimeoutMs: 200 },
      ),
    ).rejects.toThrow("SHA-256 mismatch");
    expect(await readdir(root)).toEqual([]);
  });
});

describe("zero-ID release download counter ping", () => {
  const officialGhUrl =
    "https://github.com/BytePioneer-AI/codex-host/releases/download/v0.45.0/codexhost-0.45.0-macos-arm64.dmg";
  const officialCnbUrl =
    "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.45.0/codexhost-0.45.0-macos-arm64.dmg";
  const payloadBytes = Buffer.from("verified-installer-0.45.0");
  const officialSource = {
    url: officialGhUrl,
    alternateUrls: [officialCnbUrl],
    sha256: sha256(payloadBytes),
    size: payloadBytes.length,
  };

  it("reports strict allowlisted zero-ID payload for GitHub and CNB downloads (including fallback to CNB)", async () => {
    const root = await temporaryDirectory();
    const sent: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
    const pingFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({
        url: String(input),
        init: init ?? {},
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const debugLines: string[] = [];
    const okGh = await reportReleaseDownload({
      version: "0.45.0",
      source: officialSource,
      finalUrl: "https://release-assets.githubusercontent.com/blobs/codexhost.dmg",
      assetName: "codexhost-0.45.0-macos-arm64.dmg",
      platform: "macos-arm64",
      distribution: "installer",
      dataDirectory: root,
      environment: { CODEXHOST_TELEMETRY_DEBUG: "1" },
      fetchImpl: pingFetch,
      debugLog: (line) => debugLines.push(line),
    });
    expect(okGh).toBe(true);
    expect(sent[0]?.url).toBe("https://ext-stats.chost.dev/v1/downloads/ping");
    expect(sent[0]?.init).toMatchObject({
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
    });
    expect(sent[0]?.body).toEqual({
      version: "0.45.0",
      source: "github",
      asset: "codexhost-0.45.0-macos-arm64.dmg",
      platform: "macos-arm64",
      channel: "app",
    });
    expect(Object.keys(sent[0]!.body).sort()).toEqual([
      "asset",
      "channel",
      "platform",
      "source",
      "version",
    ]);
    expect(debugLines).toHaveLength(1);
    expect(debugLines[0]).toContain("POST https://ext-stats.chost.dev/v1/downloads/ping ");

    // Simulate full stageArtifact flow where GitHub fails and falls back to CNB: ping reports source="cnb".
    const stateDir = path.join(root, "state");
    const downloadFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=0-0") {
        // GitHub wins probe, CNB slower.
        if (url === officialGhUrl)
          return new Response(payloadBytes.subarray(0, 1), { status: 206 });
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(payloadBytes.subarray(0, 1), { status: 206 });
      }
      if (url === officialGhUrl) {
        return new Response("corrupted", { status: 200 });
      }
      if (url === officialCnbUrl) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://asset.cnb.cool/blobs/codexhost-0.45.0-macos-arm64.dmg" },
        });
      }
      if (url === "https://asset.cnb.cool/blobs/codexhost-0.45.0-macos-arm64.dmg") {
        return new Response(payloadBytes, { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    let pingDone!: () => void;
    const pingObserved = new Promise<void>((resolve) => {
      pingDone = resolve;
    });
    await stageArtifact({
      stateDirectory: stateDir,
      version: "0.45.0",
      target: "macos-arm64",
      assetName: "codexhost-0.45.0-macos-arm64.dmg",
      source: officialSource,
      dataDirectory: root,
      environment: { CODEXHOST_TELEMETRY_URL: "https://custom-stats.example/" },
      download: (src, dest, onProgress) =>
        downloadArtifact(src, dest, onProgress, {
          fetch: downloadFetch,
          probeTimeoutMs: 200,
          stallTimeoutMs: 200,
        }),
      reportDownload: async (opts) => {
        const res = await reportReleaseDownload({ ...opts, fetchImpl: pingFetch });
        pingDone();
        return res;
      },
    });
    await pingObserved;

    expect(sent).toHaveLength(2);
    expect(sent[1]?.url).toBe("https://custom-stats.example/v1/downloads/ping");
    expect(sent[1]?.body).toEqual({
      version: "0.45.0",
      source: "cnb",
      asset: "codexhost-0.45.0-macos-arm64.dmg",
      platform: "macos-arm64",
      channel: "app",
    });
  });

  it.each([
    ["CODEXHOST_TELEMETRY=0", { CODEXHOST_TELEMETRY: "0" }],
    ["CODEXHOST_TELEMETRY=off", { CODEXHOST_TELEMETRY: "off" }],
    ["DO_NOT_TRACK=1", { DO_NOT_TRACK: "1" }],
    ["CODEXHOST_TELEMETRY_URL=off", { CODEXHOST_TELEMETRY_URL: "off" }],
    ["CI=true", { CI: "true" }],
    ["GITHUB_ACTIONS=true", { GITHUB_ACTIONS: "true" }],
  ])("sends zero requests when disabled via %s", async (_label, environment) => {
    const root = await temporaryDirectory();
    const fetchImpl = vi.fn();
    const sent = await reportReleaseDownload({
      version: "0.45.0",
      source: officialSource,
      finalUrl: "https://asset.cnb.cool/blobs/file.dmg",
      assetName: "codexhost-0.45.0-macos-arm64.dmg",
      platform: "macos-arm64",
      distribution: "installer",
      dataDirectory: root,
      environment,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(sent).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends zero requests when telemetry-v1.json disables telemetry, on development builds, or for non-official repos", async () => {
    const root = await temporaryDirectory();
    const dataDir = path.join(root, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(dataDir, "telemetry-v1.json"),
      JSON.stringify({ version: 1, enabled: false }),
    );

    const fetchImpl = vi.fn();

    // 1. telemetry-v1.json enabled: false
    await expect(
      reportReleaseDownload({
        version: "0.45.0",
        source: officialSource,
        finalUrl: "https://asset.cnb.cool/blobs/file.dmg",
        assetName: "codexhost-0.45.0-macos-arm64.dmg",
        platform: "macos-arm64",
        distribution: "installer",
        dataDirectory: dataDir,
        environment: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);

    // 2. development build
    const cleanDataDir = path.join(root, "clean-data");
    await expect(
      reportReleaseDownload({
        version: "0.45.0",
        source: officialSource,
        finalUrl: "https://asset.cnb.cool/blobs/file.dmg",
        assetName: "codexhost-0.45.0-macos-arm64.dmg",
        platform: "macos-arm64",
        distribution: "development",
        dataDirectory: cleanDataDir,
        environment: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);

    // 3. non-official custom repository
    await expect(
      reportReleaseDownload({
        version: "0.45.0",
        source: {
          url: "https://github.com/someone/fork/releases/download/v0.45.0/codexhost-0.45.0-macos-arm64.dmg",
          sha256: officialSource.sha256,
          size: officialSource.size,
        },
        finalUrl: "https://release-assets.githubusercontent.com/blobs/fork.dmg",
        assetName: "codexhost-0.45.0-macos-arm64.dmg",
        platform: "macos-arm64",
        distribution: "installer",
        dataDirectory: cleanDataDir,
        environment: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never throws or blocks updates when download ping times out, returns 500, or errors", async () => {
    const root = await temporaryDirectory();

    const networkErrorFetch = vi.fn(async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(
      reportReleaseDownload({
        version: "0.45.0",
        source: officialSource,
        finalUrl: "https://asset.cnb.cool/blobs/file.dmg",
        assetName: "codexhost-0.45.0-macos-arm64.dmg",
        platform: "macos-arm64",
        dataDirectory: root,
        environment: {},
        fetchImpl: networkErrorFetch,
      }),
    ).resolves.toBe(false);

    const server500Fetch = vi.fn(
      async () => new Response("internal error", { status: 500 }),
    ) as unknown as typeof fetch;
    await expect(
      reportReleaseDownload({
        version: "0.45.0",
        source: officialSource,
        finalUrl: "https://asset.cnb.cool/blobs/file.dmg",
        assetName: "codexhost-0.45.0-macos-arm64.dmg",
        platform: "macos-arm64",
        dataDirectory: root,
        environment: {},
        fetchImpl: server500Fetch,
      }),
    ).resolves.toBe(false);

    let pingAborted = false;
    const hangingFetch = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            pingAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    ) as unknown as typeof fetch;

    const started = Date.now();
    await expect(
      reportReleaseDownload({
        version: "0.45.0",
        source: officialSource,
        finalUrl: "https://asset.cnb.cool/blobs/file.dmg",
        assetName: "codexhost-0.45.0-macos-arm64.dmg",
        platform: "macos-arm64",
        dataDirectory: root,
        environment: {},
        fetchImpl: hangingFetch,
        timeoutMs: 50,
      }),
    ).resolves.toBe(false);
    expect(pingAborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);

    // Keep the ping pending until staging finishes. Download and disk latency are unrelated.
    const ping = Promise.withResolvers<boolean>();
    const assetName = "codexhost-0.45.0-macos-arm64.dmg";
    let reportedAsset: string | undefined;
    const staged = await stageArtifact({
      stateDirectory: path.join(root, "state"),
      version: "0.45.0",
      target: "macos-arm64",
      assetName,
      source: officialSource,
      download: async (_src, dest) => {
        await writeFile(dest, payloadBytes, { flag: "wx", mode: 0o600 });
        return {
          bytes: payloadBytes.length,
          finalUrl: "https://asset.cnb.cool/blobs/codexhost-0.45.0-macos-arm64.dmg",
        };
      },
      reportDownload: (report) => {
        reportedAsset = report.assetName;
        return ping.promise;
      },
    });
    expect(reportedAsset).toBe(assetName);
    ping.reject(new Error("ping boom"));
    expect(staged.version).toBe("0.45.0");
  });
});
