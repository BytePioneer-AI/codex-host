import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import * as c from "@codexhost/shared-contracts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { PeerLatestReleaseCache } from "../src/peer-latest-release.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import {
  buildRemoteUpgradeCommand,
  SSH_INSTALL_VERSION_MARKER,
  SSH_UPGRADE_RESTARTED_MARKER,
} from "../src/peer-ssh-remote-commands.ts";
import { upgradeRemoteCodexhost } from "../src/peer-ssh-tunnel.ts";
import { createPeerUpdateController } from "../src/peer-update-http.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

it("strictly compares remote peer semver versions and handles prerelease, dev, and missing edge cases", () => {
  // Outdated stable versions
  assert.equal(c.isRemotePeerVersionOutdated("0.37.0", "0.38.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("0.9.9", "0.10.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("v0.37.2", "0.38.0"), true);

  // Up-to-date or ahead versions
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0", "0.38.0"), false);
  assert.equal(c.isRemotePeerVersionOutdated("0.38.1", "0.38.0"), false);
  assert.equal(c.isRemotePeerVersionOutdated("1.0.0", "0.38.0"), false);
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0+build.42", "0.38.0"), false);

  // Prerelease vs stable rules
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0-rc.1", "0.38.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0-beta.2", "0.38.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("0.39.0-rc.1", "0.38.0"), false);

  // Dev / local / placeholder / missing / non-semver versions are never flagged
  for (const ignored of [
    undefined,
    null,
    "",
    "0.0.0",
    "1",
    "dev",
    "unknown",
    "0.37",
    "01.2.3",
    "0.37.0-dev",
    "0.37.0-dev.12",
    "0.37.0-local.1",
    "0.37.0-dirty",
    "0.37.0-snapshot",
  ]) {
    assert.equal(
      c.isRemotePeerVersionOutdated(ignored, "0.38.0"),
      false,
      `expected ${String(ignored)} not to be flagged outdated`,
    );
  }

  // Non-stable or missing latestVersion never flags any peer
  for (const invalidLatest of [undefined, null, "", "0.0.0", "0.38.0-rc.1", "invalid"]) {
    assert.equal(c.isRemotePeerVersionOutdated("0.37.0", invalidLatest), false);
  }

  // Display version formatter strips v prefix and omits placeholders/non-semver
  assert.equal(c.formatRemotePeerVersion("v0.37.2"), "0.37.2");
  assert.equal(c.formatRemotePeerVersion("0.38.0-rc.1"), "0.38.0-rc.1");
  assert.equal(c.formatRemotePeerVersion("0.0.0"), undefined);
  assert.equal(c.formatRemotePeerVersion("1"), undefined);
});

it("caches latest formal release across callers, reuses local update check, and falls back safely", async () => {
  let localCalls = 0;
  let githubCalls = 0;
  let currentTime = 100_000;
  let updatesNotified = 0;

  // 1. Primary local Host update check is cached and deduplicated across concurrent callers.
  const localCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 60_000,
    disableGitHubFallback: true,
    checkLocalUpdate: async () => {
      localCalls += 1;
      await sleep(20);
      return {
        currentVersion: "0.38.0",
        installation: "macos-dmg",
        latestVersion: "0.38.0",
        updateAvailable: false,
        installationAvailable: false,
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: null,
      };
    },
    onUpdated: () => {
      updatesNotified += 1;
    },
  });

  const [v1, v2] = await Promise.all([localCache.resolve(), localCache.resolve()]);
  assert.equal(v1, "0.38.0");
  assert.equal(v2, "0.38.0");
  assert.equal(localCalls, 1);
  assert.equal(updatesNotified, 1);

  // Subsequent call within TTL reuses cache without hitting checkLocalUpdate again.
  assert.equal(await localCache.resolve(), "0.38.0");
  assert.equal(localCalls, 1);

  // 2. Fallback to GitHub Releases API with ETag when local check returns null (e.g. source checkout).
  let seenIfNoneMatch: string | null = null;
  const ghCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 1_000,
    checkLocalUpdate: async () => ({
      currentVersion: "0.39.0",
      installation: null,
      latestVersion: null,
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: "source checkout",
    }),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("cnb.cool")) {
        throw new Error("CNB unavailable in ETag test");
      }
      githubCalls += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch = headers.get("if-none-match");
      if (githubCalls === 1) {
        return new Response(
          JSON.stringify({
            draft: false,
            prerelease: false,
            tag_name: "v0.38.2",
          }),
          { status: 200, headers: { etag: '"etag-v0.38.2"' } },
        );
      }
      return new Response(null, { status: 304, headers: { etag: '"etag-v0.38.2"' } });
    }) as typeof fetch,
  });

  assert.equal(await ghCache.resolve(), "0.38.2");
  assert.equal(githubCalls, 1);
  currentTime += 2_000;
  assert.equal(await ghCache.resolve(), "0.38.2");
  assert.equal(githubCalls, 2);
  assert.equal(seenIfNoneMatch, '"etag-v0.38.2"');

  // Offline fallback does not overwrite a previously confirmed newer release with an older local version.
  let online = true;
  const stickyCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 1_000,
    disableGitHubFallback: true,
    checkLocalUpdate: async () =>
      online
        ? {
            currentVersion: "0.38.0",
            installation: "npm",
            latestVersion: "0.40.0",
            updateAvailable: true,
            installationAvailable: true,
            releaseNotes: null,
            releaseNotesUrl: null,
            status: null,
            error: null,
          }
        : {
            currentVersion: "0.38.0",
            installation: "npm",
            latestVersion: null,
            updateAvailable: false,
            installationAvailable: false,
            releaseNotes: null,
            releaseNotesUrl: null,
            status: null,
            error: "network unreachable",
          },
  });
  assert.equal(await stickyCache.resolve(), "0.40.0");
  online = false;
  currentTime += 2_000;
  assert.equal(await stickyCache.resolve(), "0.40.0");

  // 3. Offline fallback uses local installed stable version (never a source checkout).
  const offlineInstalledCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "npm",
      latestVersion: null,
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: "network unreachable",
    }),
    fetchImpl: (async () => {
      throw new Error("offline");
    }) as typeof fetch,
  });
  assert.equal(await offlineInstalledCache.resolve(), "0.38.0");

  // 4. CNB fallback resolves latest version when GitHub is unreachable, and prefers newer GitHub within freshness window.
  const cnbFallbackCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    freshnessWaitMs: 50,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        throw new Error("ECONNREFUSED api.github.com");
      }
      if (url.includes("cnb.cool")) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            tagName: "v0.45.0",
            version: "0.45.0",
            name: "codexhost 0.45.0",
            body: "CNB notes",
            publishedAt: "2026-12-13T00:00:00.000Z",
            prerelease: false,
            assets: [],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch,
  });
  assert.equal(await cnbFallbackCache.resolve(), "0.45.0");

  const freshnessCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    freshnessWaitMs: 400,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("cnb.cool")) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            tagName: "v0.45.0",
            version: "0.45.0",
            name: "codexhost 0.45.0",
            body: "CNB notes",
            publishedAt: "2026-12-13T00:00:00.000Z",
            prerelease: false,
            assets: [],
          }),
          { status: 200 },
        );
      }
      await sleep(30);
      return new Response(
        JSON.stringify({
          draft: false,
          prerelease: false,
          tag_name: "v0.46.0",
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  assert.equal(await freshnessCache.resolve(), "0.46.0");

  // 5. Monotonicity: once confirmed at 0.46.0, a later lagging CNB (0.45.0) while GitHub fails must not downgrade cache
  //    and must retry after failureTtlMs (not full ttlMs).
  let allowGitHub = true;
  let monotonicAttempts = 0;
  let monotonicNotifications = 0;
  const monotonicCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 60_000,
    failureTtlMs: 5_000,
    freshnessWaitMs: 50,
    onUpdated: () => {
      monotonicNotifications += 1;
    },
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        monotonicAttempts += 1;
        if (!allowGitHub) throw new Error("GitHub temporarily unavailable");
        return new Response(
          JSON.stringify({
            draft: false,
            prerelease: false,
            tag_name: "v0.46.0",
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          tagName: "v0.45.0",
          version: "0.45.0",
          name: "codexhost 0.45.0",
          body: "Lagging CNB",
          publishedAt: "2026-12-13T00:00:00.000Z",
          prerelease: false,
          assets: [],
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  assert.equal(await monotonicCache.resolve(), "0.46.0");
  assert.equal(monotonicNotifications, 1);

  allowGitHub = false;
  currentTime += 65_000;
  assert.equal(await monotonicCache.resolve(), "0.46.0");
  assert.equal(monotonicNotifications, 1);
  assert.equal(monotonicAttempts, 2);

  // Because the stale CNB downgrade was not recorded as a successful refresh, advancing past failureTtlMs triggers retry.
  currentTime += 6_000;
  assert.equal(await monotonicCache.resolve(), "0.46.0");
  assert.equal(monotonicAttempts, 3);

  // 6. Monotonicity (local check): once confirmed at 0.46.0, a later lagging local check (0.45.0)
  //    must not downgrade confirmedVersion/cachedVersion and must retry after failureTtlMs.
  let localReportedLatest = "0.46.0";
  let localMonotonicCalls = 0;
  let localMonotonicNotifications = 0;
  const localMonotonicCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 60_000,
    failureTtlMs: 5_000,
    disableGitHubFallback: true,
    onUpdated: () => {
      localMonotonicNotifications += 1;
    },
    checkLocalUpdate: async () => {
      localMonotonicCalls += 1;
      return {
        currentVersion: "0.45.0",
        installation: "npm",
        latestVersion: localReportedLatest,
        updateAvailable: localReportedLatest !== "0.45.0",
        installationAvailable: localReportedLatest !== "0.45.0",
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: null,
      };
    },
  });

  assert.equal(await localMonotonicCache.resolve(), "0.46.0");
  assert.equal(localMonotonicCalls, 1);
  assert.equal(localMonotonicNotifications, 1);

  localReportedLatest = "0.45.0";
  currentTime += 65_000;
  assert.equal(await localMonotonicCache.resolve(), "0.46.0");
  assert.equal(localMonotonicCalls, 2);
  assert.equal(localMonotonicNotifications, 1);

  // Rejected downgrade records lastSucceeded = false, so retrying after failureTtlMs calls local check again.
  currentTime += 6_000;
  assert.equal(await localMonotonicCache.resolve(), "0.46.0");
  assert.equal(localMonotonicCalls, 3);
  assert.equal(localMonotonicNotifications, 1);

  // 7. Monotonicity (GitHub 304): when GitHub cached 0.45.0 ETag while CNB won with 0.46.0,
  //    a later CNB failure + GitHub 304 must not downgrade cache and must retry after failureTtlMs.
  let cnbAvailable = true;
  let github304Attempts = 0;
  let github304Notifications = 0;
  let githubUpgraded = false;
  const github304Cache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 60_000,
    failureTtlMs: 5_000,
    freshnessWaitMs: 200,
    onUpdated: () => {
      github304Notifications += 1;
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        github304Attempts += 1;
        const headers = new Headers(init?.headers);
        if (githubUpgraded) {
          return new Response(
            JSON.stringify({
              draft: false,
              prerelease: false,
              tag_name: "v0.46.0",
            }),
            { status: 200, headers: { etag: '"etag-v0.46.0"' } },
          );
        }
        if (headers.get("if-none-match") === '"etag-v0.45.0"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-v0.45.0"' } });
        }
        return new Response(
          JSON.stringify({
            draft: false,
            prerelease: false,
            tag_name: "v0.45.0",
          }),
          { status: 200, headers: { etag: '"etag-v0.45.0"' } },
        );
      }
      if (!cnbAvailable) {
        throw new Error("CNB unavailable");
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          tagName: "v0.46.0",
          version: "0.46.0",
          name: "codexhost 0.46.0",
          body: "CNB 0.46.0",
          publishedAt: "2026-12-13T00:00:00.000Z",
          prerelease: false,
          assets: [],
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  // First refresh: GitHub returns 200 v0.45.0 (cached in ETag) while CNB returns v0.46.0 -> confirms 0.46.0.
  assert.equal(await github304Cache.resolve(), "0.46.0");
  assert.equal(github304Attempts, 1);
  assert.equal(github304Notifications, 1);

  // Second refresh: CNB fails and GitHub returns 304 (delivering cached 0.45.0) -> must keep 0.46.0.
  cnbAvailable = false;
  currentTime += 65_000;
  assert.equal(await github304Cache.resolve(), "0.46.0");
  assert.equal(github304Attempts, 2);
  assert.equal(github304Notifications, 1);

  // Third refresh after failureTtlMs (not full ttlMs) retries GitHub and recovers once GitHub serves 0.46.0.
  githubUpgraded = true;
  currentTime += 6_000;
  assert.equal(await github304Cache.resolve(), "0.46.0");
  assert.equal(github304Attempts, 3);
  assert.equal(github304Notifications, 1);

  // Now that refresh succeeded, another call after failureTtlMs (within ttlMs) uses cache without fetching.
  currentTime += 6_000;
  assert.equal(await github304Cache.resolve(), "0.46.0");
  assert.equal(github304Attempts, 3);
});

it("enforces strict validation, active-task protection, and idempotency on /api/peer/v1/update", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-update-http-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Manifest advertises selfUpdate capability when enabled and remains parseable when omitted.
  const ws = new Workspaces(new DataDir(root), root, true);
  const rpc = new RpcRegistry();
  ws.register(rpc, new StreamRegistry());
  const manifestWith = await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    ws,
    rpc,
    "ep-1",
    "0.37.0",
    { selfUpdate: true },
  );
  assert.equal((manifestWith as c.RemotePeerManifest).capabilities?.selfUpdate, 1);

  let runningTaskCount = 2;
  let installation: c.UpdateInstallation | null = "npm";
  let updateAvailable = true;
  let startCount = 0;
  let activeStatus: c.UpdateStatus | null = null;

  const controller = createPeerUpdateController({
    currentVersion: "0.37.0",
    chHost: {
      realtime: {
        subscribe: () => () => {},
        snapshot: async () => {
          throw new Error("unused");
        },
        respond: async () => ({ resolved: true }),
        request: async <T>(method: string): Promise<T> => {
          if (method === "codexhost/update/status") {
            return { status: activeStatus } as T;
          }
          if (method === "codexhost/update/check") {
            return {
              currentVersion: "0.37.0",
              installation,
              latestVersion: "0.38.0",
              updateAvailable,
              installationAvailable: updateAvailable && installation !== null,
              releaseNotes: null,
              releaseNotesUrl: null,
              status: activeStatus,
              error: installation === null ? "Source checkout cannot update itself" : null,
              ...(runningTaskCount > 0 ? { runningTaskCount } : {}),
            } as T;
          }
          if (method === "codexhost/update/start") {
            startCount += 1;
            activeStatus = {
              version: "0.38.0",
              installation: "npm",
              phase: "downloading",
              updatedAt: Math.floor(Date.now() / 1000),
              npmDownload: { completed: 1, total: 4 },
              error: null,
            };
            return { status: activeStatus } as T;
          }
          throw new Error(`Unexpected method ${method}`);
        },
      },
    },
  });

  const token = "peer-update-token";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    void controller.serve(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

  // 1. Unauthenticated request rejected with 401.
  const unauth = await fetch(`${baseUrl}/api/peer/v1/update`, { method: "POST" });
  assert.equal(unauth.status, 401);

  // 2. Arbitrary command injection fields rejected with 400.
  const injected = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ command: "echo pwned" }),
  });
  assert.equal(injected.status, 400);

  // 3. Running tasks require explicit confirmation (409).
  const needsConfirm = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(needsConfirm.status, 409);
  const confirmPayload = (await needsConfirm.json()) as {
    code: string;
    runningTaskCount: number;
  };
  assert.equal(confirmPayload.code, "running-tasks");
  assert.equal(confirmPayload.runningTaskCount, 2);
  assert.equal(startCount, 0);

  // 4. Confirming running tasks starts update safely.
  const started = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ confirmRunningTasks: true }),
  });
  assert.equal(started.status, 200);
  const startedPayload = c.remotePeerSelfUpdateResponseSchema.parse(await started.json());
  assert.equal(startedPayload.outcome, "started");
  assert.equal(startedPayload.targetVersion, "0.38.0");
  assert.equal(startCount, 1);

  // 5. Repeat POST while active returns idempotent in-progress without double-starting.
  const duplicate = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ confirmRunningTasks: true }),
  });
  assert.equal(duplicate.status, 200);
  const dupPayload = c.remotePeerSelfUpdateResponseSchema.parse(await duplicate.json());
  assert.equal(dupPayload.outcome, "in-progress");
  assert.equal(startCount, 1);

  // 6. GET /api/peer/v1/update returns live status.
  const statusRes = await fetch(`${baseUrl}/api/peer/v1/update`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(statusRes.status, 200);
  const statusPayload = c.remotePeerSelfUpdateStatusResponseSchema.parse(await statusRes.json());
  assert.equal(statusPayload.status?.phase, "downloading");
  assert.equal(statusPayload.status?.npmDownload?.completed, 1);

  // 7. Source checkout (installation: null) returns 422 unsupported without leaking internal paths.
  activeStatus = null;
  runningTaskCount = 0;
  installation = null;
  const unsupported = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(unsupported.status, 422);
  const unsupportedBody = (await unsupported.json()) as { code: string; error: string };
  assert.equal(unsupportedBody.code, "unsupported");
  assert.equal(unsupportedBody.error.includes("Source checkout"), false);

  // 8. Already up-to-date returns 200 up-to-date.
  installation = "npm";
  updateAvailable = false;
  const upToDate = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(upToDate.status, 200);
  assert.equal(((await upToDate.json()) as { outcome: string }).outcome, "up-to-date");
});

it("executes Path A native peer upgrade end-to-end across restart and auto-reconnect", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-path-a-"));
  const token = "path-a-secret";
  let peerVersion = "0.37.0";
  let epoch = randomUUID();
  let runningTasks = 1;
  let updateStatus: c.UpdateStatus | null = null;
  let startHits = 0;
  const openStreams = new Set<ServerResponse>();

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: peerVersion,
          epoch,
          platform: "darwin",
          hostname: "home-mac",
          homeDir: root,
          nodeId: "node-home-mac",
          projects: [],
          capabilities: { selfUpdate: 1 },
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    if (url.pathname === "/api/peer/v1/update" && req.method === "GET") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: updateStatus, currentVersion: peerVersion }));
      return;
    }
    if (url.pathname === "/api/peer/v1/update" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        confirmRunningTasks?: boolean;
      };
      if (runningTasks > 0 && body.confirmRunningTasks !== true) {
        res.writeHead(409, { "content-type": "application/json" }).end(
          JSON.stringify({
            code: "running-tasks",
            error: "Remote peer has active running tasks",
            runningTaskCount: runningTasks,
            currentVersion: peerVersion,
            targetVersion: "0.38.0",
          }),
        );
        return;
      }
      startHits += 1;
      updateStatus = {
        version: "0.38.0",
        installation: "macos-dmg",
        phase: "downloading",
        updatedAt: Math.floor(Date.now() / 1000),
        downloadedBytes: 5_000_000,
        totalBytes: 10_000_000,
        error: null,
      };
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          outcome: "started",
          currentVersion: peerVersion,
          targetVersion: "0.38.0",
          installation: "macos-dmg",
          status: updateStatus,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${String(port)}`;

  const latestRelease = new PeerLatestReleaseCache({
    disableGitHubFallback: true,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "macos-dmg",
      latestVersion: "0.38.0",
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: null,
    }),
  });
  const manager = new PeerHostManager(
    new PeerHostStore(new DataDir(root)),
    async () => [],
    new EventHub(root),
    {
      allowLoopback: true,
      latestRelease,
      localVersion: "0.38.0",
      upgradePoll: { intervalMs: 30, timeoutMs: 15_000, terminalClearMs: 60_000 },
    },
  );
  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { connectionUrl: `${origin}/#token=${token}`, name: "home" } },
    authCtx,
  );
  assert.equal(added.ok, true);
  const peerId = (added.value as { peer: c.RemotePeerSummary }).peer.peerId;

  // Wait for peer to connect.
  let listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
    .value as c.RemotePeerListResult;
  for (let i = 0; i < 60 && listed.peers[0]?.state !== "connected"; i++) {
    await sleep(25);
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
  }
  assert.equal(listed.latestVersion, "0.38.0");
  assert.equal(listed.peers[0]?.version, "0.37.0");
  assert.equal(listed.peers[0]?.supportsSelfUpdate, true);
  assert.equal(c.isRemotePeerVersionOutdated(listed.peers[0]?.version, listed.latestVersion), true);

  // First upgrade attempt returns confirm-running-tasks.
  const confirmReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId } },
    authCtx,
  );
  assert.equal(confirmReply.ok, true);
  const confirmVal = c.remotePeerUpgradeResultSchema.parse(confirmReply.value);
  assert.equal(confirmVal.status, "confirm-running-tasks");
  assert.equal(confirmVal.runningTaskCount, 1);

  // Confirm and start upgrade.
  const startReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId, confirmRunningTasks: true } },
    authCtx,
  );
  assert.equal(startReply.ok, true);
  const startVal = c.remotePeerUpgradeResultSchema.parse(startReply.value);
  assert.equal(startVal.status, "started");
  assert.equal(startVal.path, "peer-api");
  assert.equal(startVal.peer.upgrade?.phase, "downloading");

  // Duplicate click while in progress is coalesced safely without calling peer start twice.
  const dupReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId, confirmRunningTasks: true } },
    authCtx,
  );
  assert.equal(dupReply.ok, true);
  assert.equal(c.remotePeerUpgradeResultSchema.parse(dupReply.value).status, "in-progress");
  assert.equal(startHits, 1);

  // Simulate peer restarting on the new version 0.38.0 with a new epoch.
  for (const s of openStreams) s.destroy();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  peerVersion = "0.38.0";
  runningTasks = 0;
  epoch = randomUUID();
  updateStatus = {
    version: "0.38.0",
    installation: "macos-dmg",
    phase: "succeeded",
    updatedAt: Math.floor(Date.now() / 1000),
    error: null,
  };
  await sleep(60);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");

  // Wait for Hub to auto-reconnect, refresh manifest version, and mark upgrade succeeded.
  for (let i = 0; i < 120; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.upgrade?.phase === "succeeded") break;
    await sleep(50);
  }

  assert.equal(listed.peers[0]?.state, "connected");
  assert.equal(listed.peers[0]?.version, "0.38.0");
  assert.equal(listed.peers[0]?.upgrade?.phase, "succeeded");
  assert.equal(listed.peers[0]?.upgrade?.updatedVersion, "0.38.0");
  assert.equal(
    c.isRemotePeerVersionOutdated(listed.peers[0]?.version, listed.latestVersion),
    false,
  );
});

it("falls back to Path C graceful degradation for legacy non-SSH peers returning 404", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-path-c-"));
  const token = "path-c-secret";
  const epoch = randomUUID();
  const openStreams = new Set<ServerResponse>();

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.35.0",
          epoch,
          platform: "darwin",
          hostname: "legacy-relay",
          homeDir: root,
          nodeId: "node-legacy-relay",
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    // Legacy peer has no /api/peer/v1/update endpoint -> 404.
    res
      .writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Unknown peer endpoint" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

  const latestRelease = new PeerLatestReleaseCache({
    disableGitHubFallback: true,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "macos-dmg",
      latestVersion: "0.38.0",
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: null,
    }),
  });
  const manager = new PeerHostManager(
    new PeerHostStore(new DataDir(root)),
    async () => [],
    new EventHub(root),
    { allowLoopback: true, latestRelease },
  );
  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { connectionUrl: `${origin}/#token=${token}`, name: "legacy-home" } },
    authCtx,
  );
  assert.equal(added.ok, true);
  const peerId = (added.value as { peer: c.RemotePeerSummary }).peer.peerId;

  await latestRelease.resolve();
  for (let i = 0; i < 60; i++) {
    const listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.state === "connected") break;
    await sleep(25);
  }

  const res = await rpc.dispatch(c.REMOTE_PEERS_METHODS.upgrade, { args: { peerId } }, authCtx);
  assert.equal(res.ok, true);
  const parsed = c.remotePeerUpgradeResultSchema.parse(res.value);
  assert.equal(parsed.status, "unsupported-legacy");
  assert.equal(parsed.currentVersion, "0.35.0");
  assert.equal(parsed.targetVersion, "0.38.0");
  assert.equal(parsed.recommendedCommand, "codexhost update");
  assert.equal(parsed.fallbackCommand, "npm install -g @codexhost/cli@latest");
});

it("falls back to Path B SSH upgrade + restart for legacy SSH peers returning 404 and guards version input", async (t) => {
  // 1. Verify SSH remote command builder & strict version validation prevent command injection.
  const cmd = buildRemoteUpgradeCommand("0.38.0", "/srv/codexhost data");
  assert.ok(cmd.includes("'@codexhost/cli@0.38.0'"));
  assert.ok(cmd.includes("'/srv/codexhost data'"));
  assert.ok(cmd.includes("web --background"));
  assert.ok(cmd.includes(SSH_INSTALL_VERSION_MARKER));
  assert.ok(cmd.includes(SSH_UPGRADE_RESTARTED_MARKER));

  await assert.rejects(
    () =>
      upgradeRemoteCodexhost(
        { host: "vps.example.com", user: "root", authMode: "key" },
        { version: "0.38.0; rm -rf /" },
      ),
    /Invalid upgrade version specifier/u,
  );

  // 2. Full Path B integration through PeerHostManager with hermetic SSH mocks.
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-path-b-"));
  let remoteVersion = "0.36.0";
  let remoteToken = "ssh-token-v1";
  let epoch = randomUUID();
  let sshUpgradeCalls = 0;
  let lastUpgradedVersion: string | undefined;
  const openStreams = new Set<ServerResponse>();

  const remoteServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${remoteToken}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: remoteVersion,
          epoch,
          platform: "linux",
          hostname: "us-vps",
          homeDir: "/root",
          nodeId: "node-us-vps",
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/rpc") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          result: {
            currentVersion: remoteVersion,
            installation: "npm",
            latestVersion: "0.38.0",
            updateAvailable: remoteVersion !== "0.38.0",
            installationAvailable: true,
            releaseNotes: null,
            releaseNotesUrl: null,
            status: null,
            error: null,
          },
        }),
      );
      return;
    }
    // Legacy SSH peer has no /api/peer/v1/update -> 404 triggers Path B.
    res
      .writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Unknown peer endpoint" }));
  });

  remoteServer.listen(0, "127.0.0.1");
  await once(remoteServer, "listening");
  const remotePort = (remoteServer.address() as { port: number }).port;

  const latestRelease = new PeerLatestReleaseCache({
    disableGitHubFallback: true,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "macos-dmg",
      latestVersion: "0.38.0",
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: null,
    }),
  });

  const store = new PeerHostStore(new DataDir(root));
  store.save([
    {
      peerId: "us-vps-ssh",
      nodeId: "node-us-vps",
      name: "美 VPS",
      origin: "ssh://root@173.249.199.109:22",
      token: remoteToken,
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "173.249.199.109", user: "root", port: 22, authMode: "key" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);

  const fakeTunnelSpawn = (() => {
    const child = {
      exitCode: null,
      signalCode: null,
      stderr: { on() {} },
      once() {},
      kill() {
        (child as { exitCode: number | null }).exitCode = 0;
        return true;
      },
    };
    return child;
  }) as unknown as NonNullable<Parameters<typeof upgradeRemoteCodexhost>[1]>["spawnImpl"];

  const manager = new PeerHostManager(store, async () => [], new EventHub(root), {
    latestRelease,
    sshRuntime: {
      spawnImpl: fakeTunnelSpawn,
      allocatePortImpl: async () => remotePort,
      waitForReadyImpl: async () => true,
      handshakeImpl: async () => ({
        ok: true,
        latencyMs: 12,
        handshake: {
          port: remotePort,
          token: remoteToken,
          nodeId: "node-us-vps",
          version: remoteVersion,
          platform: "linux",
          hostname: "us-vps",
        },
      }),
      upgradeRemoteImpl: async (_config, opts) => {
        sshUpgradeCalls += 1;
        lastUpgradedVersion = opts?.version;
        remoteVersion = "0.38.0";
        remoteToken = "ssh-token-v2";
        epoch = randomUUID();
        return {
          ok: true,
          version: "0.38.0",
          restarted: true,
          message: "Upgraded @codexhost/cli (0.38.0)",
        };
      },
    },
  });

  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    remoteServer.closeAllConnections();
    remoteServer.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  let listed: c.RemotePeerListResult;
  for (let i = 0; i < 60; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.state === "connected") break;
    await sleep(25);
  }
  assert.equal(listed!.peers[0]?.state, "connected");
  assert.equal(listed!.peers[0]?.version, "0.36.0");

  const upgradeReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId: "us-vps-ssh" } },
    authCtx,
  );
  assert.equal(upgradeReply.ok, true);
  const upgradeVal = c.remotePeerUpgradeResultSchema.parse(upgradeReply.value);
  assert.equal(upgradeVal.status, "started");
  assert.equal(upgradeVal.path, "ssh");

  // Wait for SSH upgrade + reconnect to complete.
  for (let i = 0; i < 100; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed!.peers[0]?.upgrade?.phase === "succeeded") break;
    await sleep(30);
  }

  assert.equal(sshUpgradeCalls, 1);
  // SSH fallback always installs npm `latest` rather than pinning cached latestVersion.
  assert.equal(lastUpgradedVersion, undefined);
  assert.equal(listed!.peers[0]?.upgrade?.phase, "succeeded");
  assert.equal(listed!.peers[0]?.upgrade?.path, "ssh");
  assert.equal(listed!.peers[0]?.upgrade?.updatedVersion, "0.38.0");
  assert.equal(listed!.peers[0]?.version, "0.38.0");
  assert.equal(
    c.isRemotePeerVersionOutdated(listed!.peers[0]?.version, listed!.latestVersion),
    false,
  );
});

it("fails Path B SSH upgrade when reconnected peer still serves the old version and coalesces concurrent starts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-path-b-verify-"));
  const remoteToken = "ssh-verify-token";
  const epoch = randomUUID();
  let sshUpgradeCalls = 0;
  const openStreams = new Set<ServerResponse>();

  const remoteServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${remoteToken}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.36.0",
          epoch,
          platform: "linux",
          hostname: "stale-vps",
          homeDir: "/root",
          nodeId: "node-stale-vps",
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    res
      .writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Unknown peer endpoint" }));
  });
  remoteServer.listen(0, "127.0.0.1");
  await once(remoteServer, "listening");
  const remotePort = (remoteServer.address() as { port: number }).port;

  const store = new PeerHostStore(new DataDir(root));
  store.save([
    {
      peerId: "stale-vps-ssh",
      nodeId: "node-stale-vps",
      name: "Stale VPS",
      origin: "ssh://root@198.51.100.10:22",
      token: remoteToken,
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "198.51.100.10", user: "root", port: 22, authMode: "key" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);

  const fakeTunnelSpawn = (() => {
    const child = {
      exitCode: null,
      signalCode: null,
      stderr: { on() {} },
      once() {},
      kill() {
        (child as { exitCode: number | null }).exitCode = 0;
        return true;
      },
    };
    return child;
  }) as unknown as NonNullable<Parameters<typeof upgradeRemoteCodexhost>[1]>["spawnImpl"];

  const manager = new PeerHostManager(store, async () => [], new EventHub(root), {
    upgradePoll: { intervalMs: 15, timeoutMs: 120, terminalClearMs: 60_000 },
    sshRuntime: {
      spawnImpl: fakeTunnelSpawn,
      allocatePortImpl: async () => remotePort,
      waitForReadyImpl: async () => true,
      handshakeImpl: async () => ({
        ok: true,
        latencyMs: 5,
        handshake: {
          port: remotePort,
          token: remoteToken,
          nodeId: "node-stale-vps",
          version: "0.36.0",
          platform: "linux",
          hostname: "stale-vps",
        },
      }),
      upgradeRemoteImpl: async () => {
        sshUpgradeCalls += 1;
        await sleep(30);
        // Simulate npm reporting 0.38.0 while the old service never restarted (manifest remains 0.36.0).
        return {
          ok: true,
          version: "0.38.0",
          restarted: true,
          message: "Upgraded @codexhost/cli (0.38.0)",
        };
      },
    },
  });

  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    remoteServer.closeAllConnections();
    remoteServer.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  let listed: c.RemotePeerListResult;
  for (let i = 0; i < 60; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.state === "connected") break;
    await sleep(20);
  }

  // Concurrent upgrade calls before tracked state is set must not spawn duplicate SSH installs.
  const [first, second] = await Promise.all([
    rpc.dispatch(c.REMOTE_PEERS_METHODS.upgrade, { args: { peerId: "stale-vps-ssh" } }, authCtx),
    rpc.dispatch(c.REMOTE_PEERS_METHODS.upgrade, { args: { peerId: "stale-vps-ssh" } }, authCtx),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const statuses = [
    c.remotePeerUpgradeResultSchema.parse(first.value).status,
    c.remotePeerUpgradeResultSchema.parse(second.value).status,
  ].sort();
  assert.deepEqual(statuses, ["in-progress", "started"]);

  for (let i = 0; i < 100; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed!.peers[0]?.upgrade?.phase === "failed") break;
    await sleep(20);
  }

  assert.equal(sshUpgradeCalls, 1);
  assert.equal(listed!.peers[0]?.upgrade?.phase, "failed");
  assert.equal(listed!.peers[0]?.upgrade?.targetVersion, "0.38.0");
  assert.match(listed!.peers[0]?.upgrade?.error ?? "", /0\.36\.0.*0\.38\.0/u);
});
