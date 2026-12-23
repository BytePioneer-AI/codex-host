import { createHash } from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_NPM_REGISTRY,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_TIMER_MS,
  computeTarballIntegrity,
  createNpmPublishPlan,
  npmPublishCommand,
  npmReleasePackageNames,
  parseNpmPublishArguments,
  probePackageVisibility,
  publishNpmPlan,
  runNpmPublishCli,
  syncNpmmirrorPackages,
} from "../../scripts/release/publish-npm.mjs";

const activeCleanup = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeCleanup.length > 0) {
    const cleanup = activeCleanup.pop();
    await cleanup();
  }
});

async function createTempReleasePlan(version = "0.1.0-test.1") {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-npm-publish-"));
  activeCleanup.push(() => rm(root, { recursive: true, force: true }));

  const names = [
    `codexhost-cli-${version}-macos-arm64.tgz`,
    `codexhost-cli-${version}-macos-x64.tgz`,
    `codexhost-cli-${version}-windows-x64.tgz`,
    `codexhost-cli-${version}-windows-arm64.tgz`,
    `codexhost-cli-${version}-linux-x64.tgz`,
    `codexhost-cli-${version}-linux-arm64.tgz`,
    `codexhost-cli-${version}.tgz`,
  ];
  await mkdir(path.join(root, "nested"));
  const fileBytes = new Map();
  for (const name of names) {
    const content = Buffer.from(`tarball-bytes:${name}`, "utf8");
    const filePath = path.join(root, "nested", name);
    await writeFile(filePath, content);
    fileBytes.set(filePath, content);
  }
  const plan = await createNpmPublishPlan({ artifactsRoot: root, version });
  const integrities = new Map();
  for (const entry of plan) {
    const digest = createHash("sha512").update(fileBytes.get(entry.tarball)).digest("base64");
    integrities.set(entry.packageName, `sha512-${digest}`);
  }
  return { root, plan, integrities };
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

function createFakeClock() {
  let current = 0;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    sleep: async (ms) => {
      current += ms;
    },
  };
}

describe("npm registry publishing", () => {
  it("uses a 5-second default visibility poll interval", () => {
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(5_000);
  });

  it("parses an explicit safe publishing request and rejects invalid or mixed options", () => {
    expect(
      parseNpmPublishArguments([
        "--artifacts",
        "/artifacts",
        "--version",
        "0.1.0-test.1",
        "--tag",
        "test",
        "--dry-run",
        "--provenance",
      ]),
    ).toEqual({
      artifactsRoot: "/artifacts",
      dryRun: true,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      provenance: true,
      registry: undefined,
      tag: "test",
      version: "0.1.0-test.1",
      wait: true,
      waitTimeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
    });

    expect(
      parseNpmPublishArguments([
        "--artifacts=/artifacts",
        "--version=0.1.0",
        "--registry=https://registry.example.test/",
        "--wait-timeout-ms",
        "60000",
        "--poll-interval-ms=2500",
        "--no-wait",
      ]),
    ).toEqual({
      artifactsRoot: "/artifacts",
      dryRun: false,
      pollIntervalMs: 2500,
      provenance: false,
      registry: "https://registry.example.test",
      tag: "latest",
      version: "0.1.0",
      wait: false,
      waitTimeoutMs: 60_000,
    });

    expect(parseNpmPublishArguments(["--sync-npmmirror"])).toEqual({
      syncNpmmirror: true,
    });

    expect(() => parseNpmPublishArguments(["--sync-npmmirror", "--dry-run"])).toThrow(
      "--sync-npmmirror cannot be combined with publish options (--dry-run)",
    );
    expect(() =>
      parseNpmPublishArguments(["--sync-npmmirror", "--artifacts", "/a", "--version", "1.0.0"]),
    ).toThrow("--sync-npmmirror cannot be combined with publish options");

    expect(() =>
      parseNpmPublishArguments([
        "--artifacts",
        "/a",
        "--version",
        "1.0.0",
        "--wait-timeout-ms",
        "0",
      ]),
    ).toThrow("--wait-timeout-ms must be a positive integer");
    expect(() =>
      parseNpmPublishArguments([
        "--artifacts",
        "/a",
        "--version",
        "1.0.0",
        "--wait-timeout-ms",
        String(MAX_TIMER_MS + 1),
      ]),
    ).toThrow(`--wait-timeout-ms must be a positive integer <= ${MAX_TIMER_MS}`);
    expect(() =>
      parseNpmPublishArguments([
        "--artifacts",
        "/a",
        "--version",
        "1.0.0",
        "--poll-interval-ms",
        String(MAX_TIMER_MS + 1),
      ]),
    ).toThrow(`--poll-interval-ms must be a positive integer <= ${MAX_TIMER_MS}`);

    for (const invalidRegistry of [
      "-flag",
      "ftp://registry.example.test",
      "not-a-url",
      "https://registry.example.test/?token=abc",
      "https://registry.example.test/#frag",
    ]) {
      expect(() =>
        parseNpmPublishArguments([
          "--artifacts",
          "/a",
          "--version",
          "1.0.0",
          "--registry",
          invalidRegistry,
        ]),
      ).toThrow("--registry must");
    }
  });

  it("computes standard SHA-512 SRI integrity independently matching node:crypto", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-npm-sri-"));
    activeCleanup.push(() => rm(root, { recursive: true, force: true }));
    const filePath = path.join(root, "sample.tgz");
    const payload = Buffer.from("known-tarball-payload-0123456789", "utf8");
    await writeFile(filePath, payload);

    const expected = `sha512-${createHash("sha512").update(payload).digest("base64")}`;
    await expect(computeTarballIntegrity(filePath)).resolves.toBe(expected);
  });

  it("publishes all platform packages before the meta package and overrides scoped registry when registry is set", async () => {
    const { plan } = await createTempReleasePlan("0.1.0-test.1");
    expect(plan.map((entry) => entry.packageName)).toEqual([
      "@codexhost/cli-darwin-arm64",
      "@codexhost/cli-darwin-x64",
      "@codexhost/cli-win32-x64",
      "@codexhost/cli-win32-arm64",
      "@codexhost/cli-linux-x64",
      "@codexhost/cli-linux-arm64",
      "@codexhost/cli",
    ]);
    expect(plan.at(-1).kind).toBe("meta");

    const commandWithRegistry = npmPublishCommand(plan[0], {
      dryRun: false,
      provenance: true,
      registry: DEFAULT_NPM_REGISTRY,
      tag: "latest",
    });
    expect(commandWithRegistry.args).toContain("--registry");
    expect(commandWithRegistry.args).toContain(DEFAULT_NPM_REGISTRY);
    expect(commandWithRegistry.args).toContain(`--@codexhost:registry=${DEFAULT_NPM_REGISTRY}`);

    const commandWithoutRegistry = npmPublishCommand(plan[0], {
      dryRun: true,
      provenance: false,
      registry: undefined,
      tag: "test",
    });
    expect(commandWithoutRegistry.args).not.toContain("--registry");
    expect(commandWithoutRegistry.args).toContain("--dry-run");
  });

  it("rejects incomplete release artifacts before publishing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-npm-publish-"));
    activeCleanup.push(() => rm(root, { recursive: true, force: true }));
    await expect(createNpmPublishPlan({ artifactsRoot: root, version: "0.1.0" })).rejects.toThrow(
      "missing npm release tarball",
    );
  });

  it("waits until every platform package metadata and tarball are installable before publishing meta, then verifies meta", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const events = [];
    const seenAcceptHeaders = [];
    const rangedGetHeaders = [];
    let rangedBodyCancelled = false;
    const packumentPolls = new Map();
    const tarballPolls = new Map();
    const publishedSet = new Set();

    const registryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        const pkg = decodeURIComponent(url.pathname.slice("/tarballs/".length));
        const count = (tarballPolls.get(pkg) ?? 0) + 1;
        tarballPolls.set(pkg, count);

        // Simulate HEAD 405 fallback to ranged GET on one platform package.
        if (pkg === "@codexhost/cli-linux-x64") {
          if (req.method === "HEAD") {
            res.writeHead(405).end();
            return;
          }
          rangedGetHeaders.push({ method: req.method, range: req.headers.range });
          if (req.method === "GET" && req.headers.range === "bytes=0-0") {
            res.writeHead(206, { "Content-Range": "bytes 0-0/10" }).end("x");
            return;
          }
          res.writeHead(400).end("missing Range header");
          return;
        }

        // Delay tarball availability for darwin-arm64 and meta package.
        if ((pkg === "@codexhost/cli-darwin-arm64" || pkg === "@codexhost/cli") && count === 1) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end();
        return;
      }

      const pkg = decodeURIComponent(url.pathname.slice(1));
      seenAcceptHeaders.push(req.headers.accept ?? "");
      if (!publishedSet.has(pkg)) {
        res.writeHead(404).end();
        return;
      }
      const pollCount = (packumentPolls.get(pkg) ?? 0) + 1;
      packumentPolls.set(pkg, pollCount);

      // Simulate npm async scan delay: first poll after publish still lacks the version.
      if (pkg === "@codexhost/cli-darwin-arm64" && pollCount === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: pkg, "dist-tags": { latest: "0.43.0" }, versions: {} }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: integrities.get(pkg),
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const trackedFetch = async (url, init) => {
      const response = await globalThis.fetch(url, init);
      if (
        init?.method === "GET" &&
        String(url).includes("/tarballs/%40codexhost%2Fcli-linux-x64") &&
        response.body
      ) {
        const originalCancel = response.body.cancel.bind(response.body);
        response.body.cancel = async (...args) => {
          rangedBodyCancelled = true;
          return originalCancel(...args);
        };
      }
      return response;
    };

    const clock = createFakeClock();
    const result = await publishNpmPlan(plan, {
      dryRun: false,
      provenance: true,
      registry: registryUrl,
      tag: "latest",
      wait: true,
      waitTimeoutMs: 30_000,
      pollIntervalMs: 1_000,
      fetch: trackedFetch,
      sleep: clock.sleep,
      now: clock.now,
      log: (message) => events.push(message),
      runPublish: (entry) => {
        events.push(`publish:${entry.packageName}`);
        publishedSet.add(entry.packageName);
      },
    });

    expect(result.skipped).toEqual([]);
    expect(result.published).toEqual(plan.map((entry) => entry.packageName));
    expect(result.verified).toEqual(plan.map((entry) => entry.packageName));
    expect(
      seenAcceptHeaders.every((header) => header.includes("application/vnd.npm.install-v1+json")),
    ).toBe(true);
    expect(rangedGetHeaders).toEqual([{ method: "GET", range: "bytes=0-0" }]);
    expect(rangedBodyCancelled).toBe(true);

    const metaPublishIndex = events.indexOf("publish:@codexhost/cli");
    expect(metaPublishIndex).toBeGreaterThan(0);
    for (const entry of plan.filter((item) => item.kind === "platform")) {
      const verifiedIndex = events.indexOf(
        `verified ${entry.packageName}@${version} is installable`,
      );
      expect(verifiedIndex).toBeGreaterThan(-1);
      expect(verifiedIndex).toBeLessThan(metaPublishIndex);
    }
    expect(events.indexOf(`verified @codexhost/cli@${version} is installable`)).toBeGreaterThan(
      metaPublishIndex,
    );
  });

  it("fails immediately without publishing meta when a platform package integrity mismatches", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const published = [];

    const registryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        res.writeHead(200).end();
        return;
      }
      const pkg = decodeURIComponent(url.pathname.slice(1));
      if (!published.includes(pkg)) {
        res.writeHead(404).end();
        return;
      }
      const integrity =
        pkg === "@codexhost/cli-win32-x64"
          ? "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
          : integrities.get(pkg);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity,
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const clock = createFakeClock();
    await expect(
      publishNpmPlan(plan, {
        dryRun: false,
        provenance: false,
        registry: registryUrl,
        tag: "latest",
        waitTimeoutMs: 60_000,
        pollIntervalMs: 5_000,
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
        runPublish: (entry) => {
          published.push(entry.packageName);
        },
      }),
    ).rejects.toThrow("integrity mismatch for @codexhost/cli-win32-x64@0.44.0");

    expect(published).not.toContain("@codexhost/cli");
    expect(clock.now()).toBe(0);
  });

  it("fails with all missing platform packages listed on timeout and never publishes meta", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const published = [];

    const registryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        const pkg = decodeURIComponent(url.pathname.slice("/tarballs/".length));
        res.writeHead(pkg === "@codexhost/cli-linux-arm64" ? 404 : 200).end();
        return;
      }
      const pkg = decodeURIComponent(url.pathname.slice(1));
      if (!published.includes(pkg) || pkg === "@codexhost/cli-darwin-x64") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: integrities.get(pkg),
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const clock = createFakeClock();
    await expect(
      publishNpmPlan(plan, {
        dryRun: false,
        provenance: false,
        registry: registryUrl,
        tag: "latest",
        waitTimeoutMs: 3_000,
        pollIntervalMs: 1_000,
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
        runPublish: (entry) => {
          published.push(entry.packageName);
        },
      }),
    ).rejects.toThrow(
      /timed out waiting for npm platform packages.*@codexhost\/cli-darwin-x64@0\.44\.0.*@codexhost\/cli-linux-arm64@0\.44\.0/u,
    );

    expect(published).not.toContain("@codexhost/cli");
  });

  it("retries preflight on 503 and error-JSON 200 without blind publishing, then succeeds or times out safely", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const published = new Set();
    let darwinArm64Attempts = 0;
    let darwinX64Attempts = 0;

    const recoveringRegistryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        res.writeHead(200).end();
        return;
      }
      const pkg = decodeURIComponent(url.pathname.slice(1));
      if (pkg === "@codexhost/cli-darwin-arm64") {
        darwinArm64Attempts += 1;
        if (darwinArm64Attempts === 1) {
          res.writeHead(503).end("service unavailable");
          return;
        }
      }
      if (pkg === "@codexhost/cli-darwin-x64") {
        darwinX64Attempts += 1;
        if (darwinX64Attempts === 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "upstream" }));
          return;
        }
      }
      if (!published.has(pkg)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: integrities.get(pkg),
                tarball: `${recoveringRegistryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const clock = createFakeClock();
    const result = await publishNpmPlan(plan, {
      dryRun: false,
      provenance: false,
      registry: recoveringRegistryUrl,
      tag: "latest",
      waitTimeoutMs: 10_000,
      pollIntervalMs: 1_000,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
      runPublish: (entry) => {
        published.add(entry.packageName);
      },
    });
    expect(result.published).toEqual(plan.map((entry) => entry.packageName));
    expect(darwinArm64Attempts).toBeGreaterThanOrEqual(2);
    expect(darwinX64Attempts).toBeGreaterThanOrEqual(2);

    // Persistent 503 / error-payload 200 must time out in preflight and never call runPublish.
    for (const responder of [
      (_req, res) => res.writeHead(503).end("unavailable"),
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream" }));
      },
    ]) {
      const brokenRegistryUrl = await startMockServer(responder);
      const brokenClock = createFakeClock();
      const publishAttempts = [];
      await expect(
        publishNpmPlan(plan, {
          dryRun: false,
          provenance: false,
          registry: brokenRegistryUrl,
          tag: "latest",
          waitTimeoutMs: 2_000,
          pollIntervalMs: 1_000,
          sleep: brokenClock.sleep,
          now: brokenClock.now,
          log: () => {},
          runPublish: (entry) => {
            publishAttempts.push(entry.packageName);
          },
        }),
      ).rejects.toThrow("timed out during preflight");
      expect(publishAttempts).toEqual([]);
    }
  });

  it("skips already-published packages with matching integrity and dist-tag on rerun, waits on stale or missing dist-tag, and rejects integrity mismatch", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const alreadyReady = new Set(["@codexhost/cli-darwin-arm64"]);
    const staleTagPkg = "@codexhost/cli-darwin-x64";
    const preRegisteredPendingTarball = "@codexhost/cli-win32-x64";
    const staleTagPolls = new Map();
    const tarballAttempts = new Map();
    const published = [];

    const registryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        const pkg = decodeURIComponent(url.pathname.slice("/tarballs/".length));
        const attempts = (tarballAttempts.get(pkg) ?? 0) + 1;
        tarballAttempts.set(pkg, attempts);
        if (pkg === preRegisteredPendingTarball && attempts === 1) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end();
        return;
      }
      const pkg = decodeURIComponent(url.pathname.slice(1));
      const known =
        alreadyReady.has(pkg) ||
        pkg === staleTagPkg ||
        pkg === preRegisteredPendingTarball ||
        published.includes(pkg);
      if (!known) {
        res.writeHead(404).end();
        return;
      }
      let latestTag = version;
      if (pkg === staleTagPkg) {
        const polls = (staleTagPolls.get(pkg) ?? 0) + 1;
        staleTagPolls.set(pkg, polls);
        // Preflight (1) and first wait poll (2) still point latest to 0.43.9.
        if (polls <= 2) latestTag = "0.43.9";
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: latestTag },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: integrities.get(pkg),
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const clock = createFakeClock();
    const result = await publishNpmPlan(plan, {
      dryRun: false,
      provenance: false,
      registry: registryUrl,
      tag: "latest",
      waitTimeoutMs: 10_000,
      pollIntervalMs: 1_000,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
      runPublish: (entry) => {
        published.push(entry.packageName);
      },
    });

    expect(result.skipped).toEqual([
      "@codexhost/cli-darwin-arm64",
      "@codexhost/cli-darwin-x64",
      "@codexhost/cli-win32-x64",
    ]);
    expect(result.published).toEqual([
      "@codexhost/cli-win32-arm64",
      "@codexhost/cli-linux-x64",
      "@codexhost/cli-linux-arm64",
      "@codexhost/cli",
    ]);
    expect(result.verified).toContain("@codexhost/cli-darwin-x64");
    expect(result.verified).toContain("@codexhost/cli-win32-x64");
    expect(result.verified).toContain("@codexhost/cli");

    // Pre-existing meta with stale dist-tag and with missing dist-tag must both fail on timeout.
    for (const [distTags, expectedError] of [
      [{ latest: "0.43.9" }, "dist-tag 'latest' is '0.43.9', expected '0.44.0'"],
      [{ next: version }, "dist-tag 'latest' is '<missing>', expected '0.44.0'"],
    ]) {
      const staleMetaRegistryUrl = await startMockServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname.startsWith("/tarballs/")) {
          res.writeHead(200).end();
          return;
        }
        const pkg = decodeURIComponent(url.pathname.slice(1));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: pkg,
            "dist-tags": pkg === "@codexhost/cli" ? distTags : { latest: version },
            versions: {
              [version]: {
                version,
                dist: {
                  integrity: integrities.get(pkg),
                  tarball: `${staleMetaRegistryUrl}/tarballs/${encodeURIComponent(pkg)}`,
                },
              },
            },
          }),
        );
      });

      const staleClock = createFakeClock();
      await expect(
        publishNpmPlan(plan, {
          dryRun: false,
          provenance: false,
          registry: staleMetaRegistryUrl,
          tag: "latest",
          waitTimeoutMs: 2_000,
          pollIntervalMs: 1_000,
          sleep: staleClock.sleep,
          now: staleClock.now,
          log: () => {},
          runPublish: () => {
            throw new Error("should not republish existing version");
          },
        }),
      ).rejects.toThrow(expectedError);
    }

    // Pre-existing package with mismatched integrity must fail before publishing anything further.
    const badRegistryUrl = await startMockServer((req, res) => {
      const pkg = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname.slice(1));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: "sha512-WRONGDIGEST",
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const badPublished = [];
    await expect(
      publishNpmPlan(plan, {
        dryRun: false,
        provenance: false,
        registry: badRegistryUrl,
        tag: "latest",
        log: () => {},
        runPublish: (entry) => {
          badPublished.push(entry.packageName);
        },
      }),
    ).rejects.toThrow("integrity mismatch for @codexhost/cli-darwin-arm64@0.44.0");
    expect(badPublished).toEqual([]);
  });

  it("recovers from realistic npm 409 conflict after 404 preflight, and still fails on mismatched SRI or bad dist-tag", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const conflictPkg = "@codexhost/cli-linux-x64";
    const npm409Message =
      "npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/@codexhost%2fcli-linux-x64 - You cannot publish over the previously published versions: 0.44.0.";

    const published = new Set();
    let conflictPkgPolls = 0;

    const registryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        res.writeHead(200).end();
        return;
      }
      const pkg = decodeURIComponent(url.pathname.slice(1));
      if (pkg === conflictPkg) {
        conflictPkgPolls += 1;
        if (conflictPkgPolls <= 2) {
          res.writeHead(404).end();
          return;
        }
      } else if (!published.has(pkg)) {
        res.writeHead(404).end();
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: integrities.get(pkg),
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    const clock = createFakeClock();
    const result = await publishNpmPlan(plan, {
      dryRun: false,
      provenance: false,
      registry: registryUrl,
      tag: "latest",
      waitTimeoutMs: 10_000,
      pollIntervalMs: 1_000,
      sleep: clock.sleep,
      now: clock.now,
      log: () => {},
      runPublish: (entry) => {
        if (entry.packageName === conflictPkg) throw new Error(npm409Message);
        published.add(entry.packageName);
      },
    });

    expect(result.skipped).toEqual([conflictPkg]);
    expect(result.verified).toContain(conflictPkg);
    expect(result.published).toContain("@codexhost/cli");

    // 409 conflict followed by mismatched integrity or stale tag must still fail without publishing meta.
    for (const [overrideMode, expectedError] of [
      ["bad-sri", `integrity mismatch for ${conflictPkg}@${version}`],
      ["stale-tag", "dist-tag 'latest' is '0.43.9', expected '0.44.0'"],
    ]) {
      const casePublished = new Set();
      let casePolls = 0;
      const caseRegistryUrl = await startMockServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname.startsWith("/tarballs/")) {
          res.writeHead(200).end();
          return;
        }
        const pkg = decodeURIComponent(url.pathname.slice(1));
        if (pkg === conflictPkg) {
          casePolls += 1;
          if (casePolls === 1) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              name: pkg,
              "dist-tags": { latest: overrideMode === "stale-tag" ? "0.43.9" : version },
              versions: {
                [version]: {
                  version,
                  dist: {
                    integrity:
                      overrideMode === "bad-sri" ? "sha512-BADAFTERCONFLICT" : integrities.get(pkg),
                    tarball: `${caseRegistryUrl}/tarballs/${encodeURIComponent(pkg)}`,
                  },
                },
              },
            }),
          );
          return;
        }
        if (!casePublished.has(pkg)) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: pkg,
            "dist-tags": { latest: version },
            versions: {
              [version]: {
                version,
                dist: {
                  integrity: integrities.get(pkg),
                  tarball: `${caseRegistryUrl}/tarballs/${encodeURIComponent(pkg)}`,
                },
              },
            },
          }),
        );
      });

      const caseClock = createFakeClock();
      await expect(
        publishNpmPlan(plan, {
          dryRun: false,
          provenance: false,
          registry: caseRegistryUrl,
          tag: "latest",
          waitTimeoutMs: 2_000,
          pollIntervalMs: 1_000,
          sleep: caseClock.sleep,
          now: caseClock.now,
          log: () => {},
          runPublish: (entry) => {
            if (entry.packageName === conflictPkg) throw new Error(npm409Message);
            casePublished.add(entry.packageName);
          },
        }),
      ).rejects.toThrow(expectedError);
      expect(casePublished.has("@codexhost/cli")).toBe(false);
    }

    // Non-conflict publish errors and conflicts under --no-wait must still fail immediately.
    const emptyRegistryUrl = await startMockServer((_req, res) => {
      res.writeHead(404).end();
    });
    await expect(
      publishNpmPlan(plan, {
        dryRun: false,
        provenance: false,
        registry: emptyRegistryUrl,
        tag: "latest",
        log: () => {},
        runPublish: () => {
          throw new Error("npm error code E403: Forbidden");
        },
      }),
    ).rejects.toThrow("E403: Forbidden");

    await expect(
      publishNpmPlan(plan, {
        dryRun: false,
        provenance: false,
        registry: emptyRegistryUrl,
        tag: "latest",
        wait: false,
        log: () => {},
        runPublish: () => {
          throw new Error(npm409Message);
        },
      }),
    ).rejects.toThrow("409 Conflict");
  });

  it("shares a single wait deadline across phases and fails without extra probes when publish exceeds the deadline", async () => {
    const version = "0.44.0";
    const { plan, integrities } = await createTempReleasePlan(version);
    const clock = createFakeClock();
    const published = new Set();

    const registryUrl = await startMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/tarballs/")) {
        res.writeHead(200).end();
        return;
      }
      const pkg = decodeURIComponent(url.pathname.slice(1));
      if (!published.has(pkg)) {
        res.writeHead(404).end();
        return;
      }
      if (pkg === "@codexhost/cli" || clock.now() < 2_000) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                integrity: integrities.get(pkg),
                tarball: `${registryUrl}/tarballs/${encodeURIComponent(pkg)}`,
              },
            },
          },
        }),
      );
    });

    await expect(
      publishNpmPlan(plan, {
        dryRun: false,
        provenance: false,
        registry: registryUrl,
        tag: "latest",
        waitTimeoutMs: 3_000,
        pollIntervalMs: 1_000,
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
        runPublish: (entry) => {
          published.add(entry.packageName);
        },
      }),
    ).rejects.toThrow("timed out waiting for npm meta package");

    expect(published.has("@codexhost/cli")).toBe(true);
    expect(clock.now()).toBe(3_000);

    // If publish itself finishes past the 10ms total budget, fail immediately with zero post-publish probes.
    const singlePlan = [plan[0], plan.at(-1)];
    const shortClock = createFakeClock();
    let fetchCalls = 0;
    await expect(
      publishNpmPlan(singlePlan, {
        dryRun: false,
        provenance: false,
        registry: registryUrl,
        tag: "latest",
        waitTimeoutMs: 10,
        pollIntervalMs: 5,
        sleep: shortClock.sleep,
        now: shortClock.now,
        log: () => {},
        fetch: async () => {
          fetchCalls += 1;
          return new Response(null, { status: 404 });
        },
        runPublish: () => {
          shortClock.advance(15);
        },
      }),
    ).rejects.toThrow("timed out waiting for npm platform packages");
    expect(fetchCalls).toBe(1);
  });

  it("aborts packument requests when headers arrive immediately but the response body stalls", async () => {
    const registryUrl = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.flushHeaders();
    });

    const probe = await probePackageVisibility({
      packageName: "@codexhost/cli",
      version: "0.44.0",
      expectedIntegrity: "sha512-dummy",
      tag: "latest",
      registryUrl,
      requestTimeoutMs: 100,
    });

    expect(probe.status).toBe("transient-error");
    expect(probe.reason).toContain("packument fetch error");
  });

  it("skips waiting under --no-wait and keeps read/write registry consistent when --registry is omitted", async () => {
    const version = "0.44.0";
    const { plan } = await createTempReleasePlan(version);
    const seenRegistries = [];
    const seenFetchUrls = [];

    const result = await publishNpmPlan(plan, {
      dryRun: false,
      provenance: false,
      tag: "latest",
      wait: false,
      log: () => {},
      fetch: async (url) => {
        seenFetchUrls.push(String(url));
        return new Response(null, { status: 404 });
      },
      runPublish: (_entry, publishOptions) => {
        seenRegistries.push(publishOptions.registry);
      },
    });

    expect(result.published).toEqual(plan.map((entry) => entry.packageName));
    expect(result.verified).toEqual([]);
    expect(seenRegistries.every((reg) => reg === DEFAULT_NPM_REGISTRY)).toBe(true);
    expect(seenFetchUrls.every((url) => url.startsWith(`${DEFAULT_NPM_REGISTRY}/`))).toBe(true);
  });

  it("performs zero network requests and zero npm spawns during --dry-run (including via runNpmPublishCli)", async () => {
    const version = "0.44.0";
    const { root, plan, integrities } = await createTempReleasePlan(version);
    const logs = [];
    const result = await publishNpmPlan(plan, {
      dryRun: true,
      provenance: true,
      tag: "test",
      log: (message) => logs.push(message),
      fetch: () => {
        throw new Error("dry-run must not make network requests");
      },
      runPublish: () => {
        throw new Error("dry-run must not spawn npm publish");
      },
    });

    expect(result.published).toEqual([]);
    expect(result.verified).toEqual([]);
    expect(result.planned).toEqual(
      plan.map((entry) => ({
        packageName: entry.packageName,
        version,
        integrity: integrities.get(entry.packageName),
      })),
    );
    expect(logs).toHaveLength(plan.length);
    expect(logs[0]).toContain(`--@codexhost:registry=${DEFAULT_NPM_REGISTRY}`);

    // Directly exercise the real CLI entrypoint with fetch poisoned and console captured.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("CLI --dry-run must not call fetch");
    });
    const cliLogs = [];
    vi.spyOn(console, "log").mockImplementation((line) => cliLogs.push(String(line)));

    await runNpmPublishCli([
      "--artifacts",
      root,
      "--version",
      version,
      "--tag",
      "test",
      "--dry-run",
      "--provenance",
    ]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cliLogs).toHaveLength(plan.length);
    expect(cliLogs.at(-1)).toContain(`dry-run @codexhost/cli@${version}`);
  });

  it("triggers npmmirror sync for platform packages before meta and tolerates HTTP errors and timeouts", async () => {
    const requests = [];
    const mirrorUrl = await startMockServer((req, res) => {
      requests.push({ method: req.method, url: req.url });
      if (req.url === "/%40codexhost%2Fcli-darwin-x64/sync?sync_upstream=true") {
        res.writeHead(502).end("bad gateway");
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    });

    const warnings = [];
    const results = await syncNpmmirrorPackages({
      mirrorUrl,
      requestTimeoutMs: 5_000,
      log: () => {},
      warn: (message) => warnings.push(message),
    });

    const expectedPackages = npmReleasePackageNames();
    expect(expectedPackages.at(-1)).toBe("@codexhost/cli");
    expect(requests).toEqual(
      expectedPackages.map((pkg) => ({
        method: "PUT",
        url: `/${encodeURIComponent(pkg)}/sync?sync_upstream=true`,
      })),
    );
    expect(results).toHaveLength(expectedPackages.length);
    expect(results.find((item) => item.packageName === "@codexhost/cli-darwin-arm64")).toEqual({
      packageName: "@codexhost/cli-darwin-arm64",
      ok: true,
      status: 201,
    });
    expect(results.find((item) => item.packageName === "@codexhost/cli-darwin-x64")?.ok).toBe(
      false,
    );
    expect(results.at(-1)).toEqual({
      packageName: "@codexhost/cli",
      ok: true,
      status: 201,
    });
    expect(warnings).toHaveLength(1);

    const stalledMirrorUrl = await startMockServer((_req, _res) => {});
    const timeoutWarnings = [];
    const timeoutResults = await syncNpmmirrorPackages({
      packageNames: ["@codexhost/cli-win32-x64"],
      mirrorUrl: stalledMirrorUrl,
      requestTimeoutMs: 100,
      log: () => {},
      warn: (message) => timeoutWarnings.push(message),
    });
    expect(timeoutResults).toHaveLength(1);
    expect(timeoutResults[0].ok).toBe(false);
    expect(timeoutWarnings).toHaveLength(1);
  });
});
