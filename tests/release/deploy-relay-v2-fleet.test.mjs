import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createWebShellTarGz,
  deployRelayV2Fleet,
  fetchRelayHealthz,
  fetchRelayInfo,
  hasNoCacheDirective,
  isMatchingRelayVersion,
  parseAndValidateFleetConfig,
  renderStepSummary,
  verifyPublicAsset,
} from "../../scripts/release/deploy-relay-v2-fleet.mjs";

const tempDirs = [];

async function makeTempDir(prefix = "codexhost-deploy-relay-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function makeSampleFleet() {
  return {
    entryUrl: "https://app.chost.dev/",
    entryNodeId: "us-west-1",
    entrySshHost: "198.51.100.10",
    nodes: [
      {
        id: "hk-1",
        sshHost: "198.51.100.11",
        publicUrl: "https://hk-1.n.chost.dev",
        role: "data",
        drainBeforeRestart: true,
      },
      {
        id: "us-west-1",
        sshHost: "198.51.100.10",
        publicUrl: "https://ws.chost.dev",
        role: "entry",
        drainBeforeRestart: false,
      },
      {
        id: "jp-1",
        sshHost: "198.51.100.12",
        publicUrl: "https://jp-1.n.chost.dev",
        role: "data",
        drainBeforeRestart: true,
      },
    ],
  };
}

async function createWebShellFixture(root) {
  const webShellDir = path.join(root, "web-shell");
  await mkdir(path.join(webShellDir, "embedded"), { recursive: true });
  await mkdir(path.join(webShellDir, "assets"), { recursive: true });

  const indexContent = "<!doctype html><html><body>relay-v2-shell</body></html>\n";
  const swContent = "self.addEventListener('fetch', () => {});\n";

  await writeFile(path.join(webShellDir, "embedded", "index.html"), indexContent);
  await writeFile(path.join(webShellDir, "sw.js"), swContent);
  // Non-whitelisted files that must never enter the uploaded tar archive.
  await writeFile(path.join(webShellDir, "boot.js"), "console.log('source');\n");
  await writeFile(path.join(webShellDir, "crypto.test.mjs"), "// test\n");
  await writeFile(path.join(webShellDir, "assets", "secret.txt"), "do-not-upload");

  // Whitelisted assets.
  await writeFile(path.join(webShellDir, "assets", "manifest.webmanifest"), '{"name":"codexhost"}');
  await writeFile(path.join(webShellDir, "assets", "favicon.ico"), "ico");
  await writeFile(path.join(webShellDir, "assets", "favicon.svg"), "<svg/>");
  await writeFile(path.join(webShellDir, "assets", "icon-192.png"), "png192");
  await writeFile(path.join(webShellDir, "assets", "icon-512.png"), "png512");
  await writeFile(path.join(webShellDir, "assets", "apple-touch-icon.png"), "apple");
  await writeFile(path.join(webShellDir, "assets", "apple-touch-icon-180x180.png"), "apple180");
  await writeFile(path.join(webShellDir, "assets", "cove-otter-day.webp"), "webp-day");
  await writeFile(path.join(webShellDir, "assets", "cove-otter-night.webp"), "webp-night");

  const installShPath = path.join(root, "install.sh");
  await writeFile(installShPath, "#!/usr/bin/env bash\necho install\n");

  const binaryPath = path.join(root, "codexhost-relay-v2-linux-amd64");
  const binaryContent = Buffer.from("fake-elf-relay-v2-binary-payload");
  await writeFile(binaryPath, binaryContent);

  return {
    webShellDir,
    installShPath,
    binaryPath,
    binarySha: sha256(binaryContent),
    indexContent,
    indexSha: sha256(indexContent),
    swContent,
    swSha: sha256(swContent),
  };
}

function makeResponse({ status = 200, headers = {}, body = "" }) {
  const headerMap = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    status,
    headers: {
      get: (name) => headerMap.get(name.toLowerCase()) ?? null,
    },
    async json() {
      return JSON.parse(bytes.toString("utf8"));
    },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

describe("scripts/release/deploy-relay-v2-fleet.mjs", () => {
  describe("parseAndValidateFleetConfig", () => {
    it("accepts a valid fleet config and strips trailing slashes", () => {
      const fleet = parseAndValidateFleetConfig(JSON.stringify(makeSampleFleet()));
      expect(fleet.entryUrl).toBe("https://app.chost.dev");
      expect(fleet.entryNodeId).toBe("us-west-1");
      expect(fleet.nodes).toHaveLength(3);
    });

    it("rejects missing fields, invalid URLs, invalid nodeIds, invalid sshHosts, and role mismatches", () => {
      expect(() => parseAndValidateFleetConfig("")).toThrow(/empty/);
      expect(() => parseAndValidateFleetConfig("{bad")).toThrow(/not valid JSON/);
      let malformedConfigError = null;
      try {
        parseAndValidateFleetConfig("{'entrySshHost':'10.0.0.99'}");
      } catch (error) {
        malformedConfigError = error;
      }
      expect(malformedConfigError).toBeInstanceOf(Error);
      expect(malformedConfigError.message).toBe("RELAY_V2_DEPLOY_FLEET_JSON is not valid JSON");
      expect(malformedConfigError.message).not.toContain("10.0.0.99");
      expect(malformedConfigError.cause).toBeUndefined();

      const badUrl = makeSampleFleet();
      badUrl.entryUrl = "http://app.chost.dev";
      expect(() => parseAndValidateFleetConfig(badUrl)).toThrow(/https protocol/);

      const badNodeUrl = makeSampleFleet();
      badNodeUrl.nodes[0].publicUrl = "not-a-url";
      expect(() => parseAndValidateFleetConfig(badNodeUrl)).toThrow(/valid https URL/);

      const badNodeId = makeSampleFleet();
      badNodeId.nodes[0].id = "hk-1; rm -rf /";
      expect(() => parseAndValidateFleetConfig(badNodeId)).toThrow(/nodes\[0\]\.id/);

      const badSshHost = makeSampleFleet();
      badSshHost.nodes[0].sshHost = "-oProxyCommand=evil";
      expect(() => parseAndValidateFleetConfig(badSshHost)).toThrow(/invalid sshHost/);

      const duplicateId = makeSampleFleet();
      duplicateId.nodes[2].id = "hk-1";
      expect(() => parseAndValidateFleetConfig(duplicateId)).toThrow(/duplicate node id/);

      const missingEntry = makeSampleFleet();
      missingEntry.entryNodeId = "nonexistent";
      expect(() => parseAndValidateFleetConfig(missingEntry)).toThrow(/not found in nodes/);

      const dataAsEntry = makeSampleFleet();
      dataAsEntry.entryNodeId = "hk-1";
      expect(() => parseAndValidateFleetConfig(dataAsEntry)).toThrow(/must have role "entry"/);

      const missingDrainFlag = makeSampleFleet();
      delete missingDrainFlag.nodes[0].drainBeforeRestart;
      expect(() => parseAndValidateFleetConfig(missingDrainFlag)).toThrow(/drainBeforeRestart/);
    });
  });

  describe("version and cache-control helpers", () => {
    it("matches exact version and +build metadata suffix only", () => {
      expect(isMatchingRelayVersion("0.59.0", "0.59.0")).toBe(true);
      expect(isMatchingRelayVersion("0.59.0+abc123", "0.59.0")).toBe(true);
      expect(isMatchingRelayVersion("0.59.0", "v0.59.0")).toBe(true);
      expect(isMatchingRelayVersion("0.59.0-rc.1", "0.59.0")).toBe(false);
      expect(isMatchingRelayVersion("0.59.01", "0.59.0")).toBe(false);
      expect(isMatchingRelayVersion("0.58.0", "0.59.0")).toBe(false);
      expect(isMatchingRelayVersion("", "0.59.0")).toBe(false);
    });

    it("detects no-cache directive in Cache-Control header", () => {
      expect(hasNoCacheDirective("no-cache")).toBe(true);
      expect(hasNoCacheDirective("private, NO-CACHE, must-revalidate")).toBe(true);
      expect(hasNoCacheDirective("public, max-age=60")).toBe(false);
      expect(hasNoCacheDirective("")).toBe(false);
    });
  });

  describe("createWebShellTarGz", () => {
    it("packages only whitelisted web-shell files into tar.gz", async () => {
      const root = await makeTempDir();
      const fixture = await createWebShellFixture(root);

      const { tarball, files } = await createWebShellTarGz(fixture.webShellDir);
      expect(files).toEqual([
        "index.html",
        "sw.js",
        "apple-touch-icon-180x180.png",
        "apple-touch-icon.png",
        "cove-otter-day.webp",
        "cove-otter-night.webp",
        "favicon.ico",
        "favicon.svg",
        "icon-192.png",
        "icon-512.png",
        "manifest.webmanifest",
      ]);

      const listed = execFileSync("tar", ["-tzf", "-"], { input: tarball, encoding: "utf8" })
        .trim()
        .split("\n")
        .map((name) => name.replace(/^\.\//u, ""));
      expect(listed).toEqual(files);
      expect(listed).not.toContain("boot.js");
      expect(listed).not.toContain("crypto.test.mjs");
      expect(listed).not.toContain("secret.txt");
    });
  });

  describe("deployRelayV2Fleet", () => {
    it("skips deployment cleanly when mode is none", async () => {
      const sshExecutor = vi.fn();
      const fetchImpl = vi.fn();
      const report = await deployRelayV2Fleet({
        mode: "none",
        version: "0.59.0",
        plan: {
          prevTag: "v0.58.0",
          changedFiles: [],
          reason: "no changes under services/relay-v2/",
        },
        sshExecutor,
        fetchImpl,
        log: () => {},
      });

      expect(report.mode).toBe("none");
      expect(sshExecutor).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("executes zero-restart web-shell-only rollout with install.sh sync and strict SHA-256 verification", async () => {
      const root = await makeTempDir();
      const fixture = await createWebShellFixture(root);
      const sshCalls = [];

      const fetchImpl = vi.fn(async (url) => {
        if (url === "https://app.chost.dev/") {
          return makeResponse({
            status: 200,
            headers: { "cache-control": "no-cache" },
            body: fixture.indexContent,
          });
        }
        if (url === "https://app.chost.dev/sw.js") {
          return makeResponse({
            status: 200,
            headers: { "cache-control": "no-cache" },
            body: fixture.swContent,
          });
        }
        throw new Error(`unexpected URL: ${url}`);
      });

      const report = await deployRelayV2Fleet({
        mode: "web-shell-only",
        version: "0.59.0",
        fleetConfig: makeSampleFleet(),
        webShellDir: fixture.webShellDir,
        installShPath: fixture.installShPath,
        syncInstallSh: true,
        verifyEmbedded: async () => {},
        sshExecutor: async (call) => {
          sshCalls.push({
            host: call.sshHost,
            command: call.remoteCommand,
            hasStdin: Boolean(call.stdinBuffer),
          });
          return { stdout: "ok", stderr: "" };
        },
        fetchImpl,
        sleep: async () => {},
        assetVerifyAttempts: 1,
        log: () => {},
      });

      expect(sshCalls).toEqual([
        { host: "198.51.100.10", command: "sync-web-shell 0.59.0", hasStdin: true },
        { host: "198.51.100.10", command: "sync-install-sh", hasStdin: true },
      ]);
      expect(report.installShSynced).toBe(true);
      expect(report.assetChecks).toHaveLength(2);
      expect(report.assetChecks[0].sha256).toBe(fixture.indexSha);
      expect(report.assetChecks[1].sha256).toBe(fixture.swSha);

      // Summary must never leak private sshHost IPs.
      const summary = renderStepSummary(report);
      expect(summary).toContain("web-shell-only");
      expect(summary).not.toContain("198.51.100.");
    });

    it("fails web-shell-only verification if Cache-Control lacks no-cache or SHA-256 mismatches", async () => {
      const root = await makeTempDir();
      const fixture = await createWebShellFixture(root);

      await expect(
        deployRelayV2Fleet({
          mode: "web-shell-only",
          version: "0.59.0",
          fleetConfig: makeSampleFleet(),
          webShellDir: fixture.webShellDir,
          verifyEmbedded: async () => {},
          sshExecutor: async () => ({ stdout: "ok", stderr: "" }),
          fetchImpl: async () =>
            makeResponse({
              status: 200,
              headers: { "cache-control": "public, max-age=3600" },
              body: fixture.indexContent,
            }),
          sleep: async () => {},
          assetVerifyAttempts: 1,
          log: () => {},
        }),
      ).rejects.toThrow(/Cache-Control containing no-cache/);
    });

    it("rolls out binary entry-first, syncs web-shell to entry only, drains/upgrades/restores data nodes, and runs final fleet verification", async () => {
      const root = await makeTempDir();
      const fixture = await createWebShellFixture(root);
      const events = [];
      const deployedHosts = new Set();
      let entryWebShellSynced = false;
      let syncWebShellStdinBytes = 0;

      const fetchImpl = vi.fn(async (url) => {
        if (url === "https://app.chost.dev/") {
          return makeResponse({
            status: 200,
            headers: { "cache-control": "no-cache" },
            body: entryWebShellSynced ? fixture.indexContent : "<html>stale-disk-shell</html>",
          });
        }
        if (url === "https://app.chost.dev/sw.js") {
          return makeResponse({
            status: 200,
            headers: { "cache-control": "no-cache" },
            body: entryWebShellSynced ? fixture.swContent : "// stale-disk-sw\n",
          });
        }
        if (url.endsWith("/v2/info")) {
          const origin = url.slice(0, -"/v2/info".length);
          const version =
            origin === "https://app.chost.dev" || deployedHosts.has(origin)
              ? "0.59.0+ci"
              : "0.58.0";
          return makeResponse({
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ protocol: 2, version }),
          });
        }
        if (url.endsWith("/healthz?format=json")) {
          return makeResponse({
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ok: true, accepting: true }),
          });
        }
        throw new Error(`unexpected URL: ${url}`);
      });

      const hostToUrl = {
        "198.51.100.10": "https://ws.chost.dev",
        "198.51.100.11": "https://hk-1.n.chost.dev",
        "198.51.100.12": "https://jp-1.n.chost.dev",
      };

      const report = await deployRelayV2Fleet({
        mode: "binary",
        version: "0.59.0",
        fleetConfig: makeSampleFleet(),
        binaryPath: fixture.binaryPath,
        webShellDir: fixture.webShellDir,
        installShPath: fixture.installShPath,
        syncInstallSh: true,
        drainWaitMs: 5000,
        verifyEmbedded: async () => {},
        sshExecutor: async (call) => {
          events.push(`${call.sshHost}:${call.remoteCommand}`);
          if (call.remoteCommand.startsWith("deploy-binary ")) {
            deployedHosts.add(hostToUrl[call.sshHost]);
          }
          if (call.remoteCommand === "sync-web-shell 0.59.0") {
            entryWebShellSynced = true;
            syncWebShellStdinBytes = call.stdinBuffer?.byteLength ?? 0;
          }
          return { stdout: "ok", stderr: "" };
        },
        fetchImpl,
        sleep: async (ms) => {
          events.push(`sleep:${ms}`);
        },
        log: () => {},
      });

      expect(entryWebShellSynced).toBe(true);
      expect(syncWebShellStdinBytes).toBeGreaterThan(0);
      expect(events).toEqual([
        `198.51.100.10:deploy-binary 0.59.0 ${fixture.binarySha}`,
        "198.51.100.10:sync-web-shell 0.59.0",
        "198.51.100.10:set-node-healthy hk-1 false",
        "sleep:5000",
        `198.51.100.11:deploy-binary 0.59.0 ${fixture.binarySha}`,
        "198.51.100.10:set-node-healthy hk-1 true",
        "198.51.100.10:set-node-healthy jp-1 false",
        "sleep:5000",
        `198.51.100.12:deploy-binary 0.59.0 ${fixture.binarySha}`,
        "198.51.100.10:set-node-healthy jp-1 true",
        "198.51.100.10:sync-install-sh",
      ]);

      expect(report.nodeResults.map((n) => n.id)).toEqual(["us-west-1", "hk-1", "jp-1"]);
      expect(report.finalInfoChecks.map((c) => c.publicUrl)).toEqual([
        "https://app.chost.dev",
        "https://hk-1.n.chost.dev",
        "https://ws.chost.dev",
        "https://jp-1.n.chost.dev",
      ]);
      expect(report.assetChecks[0].sha256).toBe(fixture.indexSha);
      expect(report.assetChecks[1].sha256).toBe(fixture.swSha);

      const summary = renderStepSummary(report);
      expect(summary).toContain("| `us-west-1` | `entry` |");
      expect(summary).toContain("| `hk-1` | `data` |");
      expect(summary).toContain("| `jp-1` | `data` |");
      expect(summary).not.toContain("198.51.100.");
    });

    it("fails binary rollout before touching any node when embedded web-shell check fails", async () => {
      const root = await makeTempDir();
      const fixture = await createWebShellFixture(root);
      const sshExecutor = vi.fn();

      await expect(
        deployRelayV2Fleet({
          mode: "binary",
          version: "0.59.0",
          fleetConfig: makeSampleFleet(),
          binaryPath: fixture.binaryPath,
          webShellDir: fixture.webShellDir,
          verifyEmbedded: async () => {
            throw new Error("web-shell embedded/index.html check failed: out of date");
          },
          sshExecutor,
          fetchImpl: vi.fn(),
          log: () => {},
        }),
      ).rejects.toThrow(/embedded\/index\.html check failed/);

      expect(sshExecutor).not.toHaveBeenCalled();
    });

    it("aborts immediately when a node fails readiness check without touching remaining nodes", async () => {
      const root = await makeTempDir();
      const fixture = await createWebShellFixture(root);
      const events = [];
      let clock = 0;

      const fetchImpl = vi.fn(async (url) => {
        if (url === "https://ws.chost.dev/v2/info") {
          return makeResponse({ status: 200, body: JSON.stringify({ version: "0.59.0" }) });
        }
        if (url === "https://ws.chost.dev/healthz?format=json") {
          return makeResponse({ status: 200, body: JSON.stringify({ ok: true }) });
        }
        if (url === "https://hk-1.n.chost.dev/v2/info") {
          // Stuck on old version
          return makeResponse({ status: 200, body: JSON.stringify({ version: "0.58.0" }) });
        }
        throw new Error(`unexpected URL: ${url}`);
      });

      await expect(
        deployRelayV2Fleet({
          mode: "binary",
          version: "0.59.0",
          fleetConfig: makeSampleFleet(),
          binaryPath: fixture.binaryPath,
          webShellDir: fixture.webShellDir,
          drainWaitMs: 5000,
          verifyTimeoutMs: 3000,
          pollIntervalMs: 1500,
          verifyEmbedded: async () => {},
          sshExecutor: async (call) => {
            events.push(`${call.sshHost}:${call.remoteCommand}`);
            return { stdout: "ok", stderr: "" };
          },
          fetchImpl,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/node hk-1.*failed readiness check/);

      // jp-1 must never be drained or upgraded, and hk-1 must remain drained (not restored).
      expect(events).toEqual([
        `198.51.100.10:deploy-binary 0.59.0 ${fixture.binarySha}`,
        "198.51.100.10:sync-web-shell 0.59.0",
        "198.51.100.10:set-node-healthy hk-1 false",
        `198.51.100.11:deploy-binary 0.59.0 ${fixture.binarySha}`,
      ]);
    });

    it("aborts HTTP requests when response body reading stalls past timeoutMs", async () => {
      const makeStalledFetch = (bodyKind) => {
        let capturedSignal = null;
        const fetchImpl = async (_url, options) => {
          capturedSignal = options.signal;
          return {
            status: 200,
            headers: {
              get: (name) => (name.toLowerCase() === "cache-control" ? "no-cache" : null),
            },
            [bodyKind]: () =>
              new Promise((_resolve, reject) => {
                options.signal.addEventListener(
                  "abort",
                  () => reject(options.signal.reason ?? new Error("aborted")),
                  { once: true },
                );
              }),
          };
        };
        return { fetchImpl, wasAborted: () => capturedSignal?.aborted === true };
      };

      const infoReq = makeStalledFetch("json");
      await expect(
        fetchRelayInfo("https://ws.chost.dev", { fetchImpl: infoReq.fetchImpl, timeoutMs: 20 }),
      ).rejects.toThrow(/timed out after 20ms/);
      expect(infoReq.wasAborted()).toBe(true);

      const healthzReq = makeStalledFetch("json");
      await expect(
        fetchRelayHealthz("https://ws.chost.dev", {
          fetchImpl: healthzReq.fetchImpl,
          timeoutMs: 20,
        }),
      ).rejects.toThrow(/timed out after 20ms/);
      expect(healthzReq.wasAborted()).toBe(true);

      const assetReq = makeStalledFetch("arrayBuffer");
      await expect(
        verifyPublicAsset({
          url: "https://app.chost.dev/",
          expectedSha256: "a".repeat(64),
          fetchImpl: assetReq.fetchImpl,
          timeoutMs: 20,
          maxAttempts: 1,
        }),
      ).rejects.toThrow(/timed out after 20ms/);
      expect(assetReq.wasAborted()).toBe(true);
    });
  });
});
