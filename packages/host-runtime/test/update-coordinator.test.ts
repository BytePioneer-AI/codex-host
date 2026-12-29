import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessPreferencesStore } from "@codexhost/harness-plugin-files";
import {
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  updateCheckResultSchema,
  type UpdateRunningTask,
} from "@codexhost/shared-contracts";
import type * as UpdateManager from "@codexhost/update-manager";

import {
  createBackgroundUpdateManager,
  defaultUpdateStateDirectory,
  type CodexhostLatestRelease,
} from "@codexhost/update-manager";

import {
  createHostUpdateCoordinator,
  HOST_UPDATE_DISCOVERY_TIMEOUT_MS,
  type HostUpdatePendingIntent,
} from "../src/update-coordinator.js";
import { handleHostUpdateRequest } from "../src/update-rpc.js";

const discovery = vi.hoisted(() => ({
  cli: vi.fn(),
  http: vi.fn(),
  lastTimeoutMs: undefined as number | undefined,
  cnb: vi.fn(async (): Promise<CodexhostLatestRelease> => {
    throw new Error("CNB mirror unavailable in default mock");
  }),
  r2: vi.fn(
    async (_options?: UpdateManager.R2ReleaseFetchOptions): Promise<CodexhostLatestRelease> => {
      throw new Error("R2 mirror unavailable in default mock");
    },
  ),
}));
// The user's npm and its registry are external: every npm release is installable by default.
const npmRegistry = vi.hoisted(() => ({
  installable: vi.fn(async (): Promise<boolean> => true),
  prefetch: vi.fn(async (): Promise<void> => {}),
  latest: vi.fn(
    async (
      _nodePath: string,
      _npmCliPath: string,
      _run?: UpdateManager.NpmCommandRunner,
      _timeoutMs?: number,
    ): Promise<CodexhostLatestRelease | null> => null,
  ),
  realLatest: undefined as typeof UpdateManager.fetchLatestNpmRelease | undefined,
}));
vi.mock("@codexhost/update-manager", async (importOriginal) => {
  const original = await importOriginal<typeof UpdateManager>();
  npmRegistry.realLatest = original.fetchLatestNpmRelease;
  return {
    ...original,
    fetchLatestGitHubReleaseWithGitHubCli: discovery.cli,
    fetchLatestGitHubRelease: discovery.http,
    fetchLatestGitHubManifestRelease: discovery.http,
    fetchLatestCnbRelease: discovery.cnb,
    fetchLatestR2Release: discovery.r2,
    fetchLatestRelease: (fetchOptions: UpdateManager.LatestReleaseFetchOptions = {}) => {
      discovery.lastTimeoutMs = fetchOptions.timeoutMs;
      return original.fetchLatestRelease({
        fetchR2: (signal) => discovery.r2({ signal }),
        ...fetchOptions,
      });
    },
    createNpmReleaseAvailability: () => ({ installable: npmRegistry.installable }),
    fetchLatestNpmRelease: npmRegistry.latest,
    createBackgroundUpdateManager: (
      dependencies: UpdateManager.BackgroundUpdateManagerDependencies = {},
    ) =>
      original.createBackgroundUpdateManager({
        prefetchNpm: npmRegistry.prefetch,
        ...dependencies,
      }),
  };
});

const roots: string[] = [];
it("reports the shared source launch version when packaged update resources are absent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-source-update-"));
  roots.push(root);
  const hostRuntimePath = path.join(root, "packages/host-runtime/dist/main.js");
  await file(hostRuntimePath);
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "codexhost", version: "0.12.0" }),
  );
  const coordinator = createHostUpdateCoordinator({
    hostRuntimePath,
    environment: { CODEXHOST_DEV_VERSION: "0.11.0" },
  });
  await expect(coordinator.check()).resolves.toMatchObject({
    currentVersion: "0.11.0",
    installation: null,
    installationAvailable: false,
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true }))));

async function file(filePath: string, contents = "fixture"): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
  await chmod(filePath, 0o700);
}

async function npmFixture(platform: "darwin" | "win32" | "linux" = "darwin"): Promise<{
  root: string;
  hostRuntimePath: string;
  environment: NodeJS.ProcessEnv;
}> {
  const windows = platform === "win32";
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-host-update-"));
  roots.push(root);
  const packageRoot = path.join(root, "platform");
  const hostRuntimePath = path.join(packageRoot, "app", "host-runtime.mjs");
  const environment = {
    HOME: path.join(root, "home"),
    LOCALAPPDATA: path.join(root, "local-app-data"),
    CODEXHOST_LAUNCHER_PID: "4321",
    CODEXHOST_LAUNCHER_EXECUTABLE: path.join(root, windows ? "codexhost.exe" : "codexhost"),
    CODEXHOST_RUNTIME_DESCRIPTOR_PATH: path.join(root, "runtime", "desktop-runtime-v1.json"),
    CODEXHOST_CONTROL_PORT: "43124",
    CODEXHOST_CONTROL_NONCE: "0123456789abcdef0123456789abcdef",
    CODEXHOST_NPM_NODE_PATH: path.join(root, "node"),
    CODEXHOST_NPM_CLI_PATH: path.join(root, "npm-cli.js"),
    CODEXHOST_NPM_LAUNCHER_PATH: path.join(root, "codexhost.js"),
    CODEXHOST_NPM_PACKAGE_ROOT: packageRoot,
  };
  await Promise.all([
    file(hostRuntimePath),
    file(
      path.join(packageRoot, "libexec", windows ? "codexhost-updater.exe" : "codexhost-updater"),
    ),
    file(environment.CODEXHOST_LAUNCHER_EXECUTABLE),
    file(environment.CODEXHOST_NPM_NODE_PATH),
    file(environment.CODEXHOST_NPM_CLI_PATH),
    file(environment.CODEXHOST_NPM_LAUNCHER_PATH),
    file(
      path.join(packageRoot, "app", "codexhost-distribution.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.2.2",
        distribution: "npm",
        target: windows ? "windows-x64" : platform === "linux" ? "linux-x64" : "macos-arm64",
      }),
    ),
  ]);
  return { root, hostRuntimePath, environment };
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function macFixture(): Promise<{
  root: string;
  hostRuntimePath: string;
  environment: NodeJS.ProcessEnv;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-host-mac-update-"));
  roots.push(root);
  const app = path.join(root, "codexhost.app");
  const resources = path.join(app, "Contents", "Resources");
  const hostRuntimePath = path.join(resources, "app", "host-runtime.mjs");
  const environment = {
    HOME: path.join(root, "home"),
    CODEXHOST_LAUNCHER_PID: "4321",
    CODEXHOST_LAUNCHER_EXECUTABLE: path.join(root, "codexhost"),
    CODEXHOST_RUNTIME_DESCRIPTOR_PATH: path.join(root, "runtime", "desktop-runtime-v1.json"),
    CODEXHOST_CONTROL_PORT: "43124",
    CODEXHOST_CONTROL_NONCE: "0123456789abcdef0123456789abcdef",
  };
  await Promise.all([
    file(hostRuntimePath),
    file(path.join(resources, "libexec", "codexhost-updater")),
    file(environment.CODEXHOST_LAUNCHER_EXECUTABLE),
    file(
      path.join(resources, "app", "codexhost-distribution.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.2.2",
        distribution: "installer",
        target: "macos-arm64",
      }),
    ),
  ]);
  return { root, hostRuntimePath, environment };
}

function release(version = "1.2.3"): CodexhostLatestRelease {
  return {
    version,
    releaseNotes: `Release ${version}`,
    releaseNotesUrl: `https://github.com/BytePioneer-AI/codex-host/releases/tag/v${version}`,
    assets: [],
  };
}

describe("Host update coordinator", () => {
  it("discovers official releases via static GitHub manifest without spawning gh CLI", async () => {
    const fixture = await npmFixture();
    discovery.http.mockResolvedValue(release());
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });
    await expect(coordinator.check()).resolves.toMatchObject({
      latestVersion: "1.2.3",
      error: null,
    });
    expect(discovery.cli).not.toHaveBeenCalled();
    expect(discovery.http).toHaveBeenCalledTimes(1);
    expect(discovery.http.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    [
      "waits for an npm registry that has not synced the release",
      async () => false,
      { updateAvailable: true, installationAvailable: false, error: null },
    ],
    [
      "reports an npm registry it cannot query",
      async () => {
        throw new Error("Could not query the npm registry: npm error code ENOTFOUND");
      },
      {
        updateAvailable: true,
        installationAvailable: false,
        error: "Could not query the npm registry: npm error code ENOTFOUND",
      },
    ],
  ])("%s", async (_case, installable, expected) => {
    const fixture = await npmFixture();
    npmRegistry.installable.mockImplementationOnce(installable);
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest: async () => release(),
    });
    await expect(coordinator.check()).resolves.toMatchObject({
      latestVersion: "1.2.3",
      ...expected,
    });
    expect(npmRegistry.installable).toHaveBeenCalledWith({
      nodePath: fixture.environment.CODEXHOST_NPM_NODE_PATH,
      npmCliPath: fixture.environment.CODEXHOST_NPM_CLI_PATH,
      packageRoot: fixture.environment.CODEXHOST_NPM_PACKAGE_ROOT,
      version: "1.2.3",
    });
  });

  it("falls back to the npm registry when GitHub Release discovery is rate-limited", async () => {
    const fixture = await npmFixture();
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockRejectedValue(
      new Error("GitHub latest Release request failed with HTTP 403"),
    );
    npmRegistry.latest.mockImplementationOnce((nodePath, npmCliPath) =>
      npmRegistry.realLatest!(nodePath, npmCliPath, async () => ({
        code: 0,
        stdout: "1.3.0\n",
        stderr: "",
      })),
    );
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });
    const result = await coordinator.check();
    expect(updateCheckResultSchema.parse(result)).toMatchObject({
      currentVersion: "1.2.2",
      installation: "npm",
      latestVersion: "1.3.0",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: null,
      releaseNotesUrl: null,
      error: null,
    });
    expect(npmRegistry.latest).toHaveBeenCalledWith(
      fixture.environment.CODEXHOST_NPM_NODE_PATH,
      fixture.environment.CODEXHOST_NPM_CLI_PATH,
      undefined,
      expect.any(Number),
    );
    const fallbackTimeout = npmRegistry.latest.mock.calls[0]?.[3];
    expect(fallbackTimeout).toBeGreaterThan(0);
    expect(fallbackTimeout).toBeLessThanOrEqual(HOST_UPDATE_DISCOVERY_TIMEOUT_MS);
    expect(npmRegistry.installable).toHaveBeenCalledWith(
      expect.objectContaining({ version: "1.3.0" }),
    );
  });

  it("discovers updates purely via CNB mirror when GitHub CLI and API are unreachable", async () => {
    const fixture = await macFixture();
    const bytes = Buffer.from("cnb-dmg-bytes");
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockRejectedValue(new Error("ECONNREFUSED api.github.com"));
    discovery.cnb.mockResolvedValueOnce({
      version: "1.2.3",
      tagName: "v1.2.3",
      publishedAt: "2026-12-13T00:00:00.000Z",
      releaseNotes: "CNB Release 1.2.3",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
      assets: [
        {
          name: "codexhost-1.2.3-macos-arm64.dmg",
          size: bytes.length,
          digest: `sha256:${digest(bytes)}`,
          downloadUrl:
            "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          alternateDownloadUrls: [
            "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          ],
        },
      ],
    });
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });
    const result = await coordinator.check();
    expect(updateCheckResultSchema.parse(result)).toMatchObject({
      currentVersion: "1.2.2",
      installation: "macos-dmg",
      latestVersion: "1.2.3",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: "CNB Release 1.2.3",
      error: null,
    });
  });

  it("uses candidate.version as freshness baseline in start() so lagging CNB does not mark candidate stale", async () => {
    const fixture = await npmFixture();
    // Installed = 1.2.2, CNB = 1.2.5 (lagging), GitHub = 1.3.0 (newest).
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockResolvedValueOnce(release("1.3.0"));
    discovery.cnb.mockRejectedValueOnce(new Error("CNB temporarily unavailable"));

    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });

    const checked = await coordinator.check();
    expect(checked).toMatchObject({
      currentVersion: "1.2.2",
      latestVersion: "1.3.0",
      updateAvailable: true,
      installationAvailable: true,
    });

    // During start(), CNB responds immediately with 1.2.5 (> installed 1.2.2, < candidate 1.3.0)
    // while GitHub responds slightly slower with 1.3.0.
    discovery.cnb.mockResolvedValueOnce(release("1.2.5"));
    discovery.http.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return release("1.3.0");
    });

    const started = await coordinator.start();
    expect(started.status).toMatchObject({
      version: "1.3.0",
      installation: "npm",
    });
    await vi.waitFor(async () => {
      expect((await coordinator.status()).status?.phase).toBe("prepared");
    });
  });

  it("converges check() and start() symmetrically even when GitHub returns an older version faster than CNB", async () => {
    const fixture = await npmFixture();
    // Installed = 1.2.2, GitHub = 1.2.2 (faster), CNB = 1.3.0 (slightly slower).
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockResolvedValueOnce(release("1.2.2")).mockResolvedValueOnce(release("1.2.2"));
    const slowCnb = async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return release("1.3.0");
    };
    discovery.cnb.mockImplementationOnce(slowCnb).mockImplementationOnce(slowCnb);

    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });

    await expect(coordinator.check()).resolves.toMatchObject({
      currentVersion: "1.2.2",
      latestVersion: "1.3.0",
      updateAvailable: true,
      installationAvailable: true,
    });

    const started = await coordinator.start();
    expect(started.status).toMatchObject({
      version: "1.3.0",
      installation: "npm",
    });
    await vi.waitFor(async () => {
      expect((await coordinator.status()).status?.phase).toBe("prepared");
    });
  });

  it("does not fall back to npm dist-tags.latest when CNB returns a formal release equal to the installed version", async () => {
    const fixture = await npmFixture();
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockRejectedValue(
      new Error("GitHub latest Release request failed with HTTP 403"),
    );
    discovery.cnb.mockResolvedValueOnce(release("1.2.2"));
    npmRegistry.latest.mockImplementationOnce((nodePath, npmCliPath) =>
      npmRegistry.realLatest!(nodePath, npmCliPath, async () => ({
        code: 0,
        stdout: "1.3.0\n",
        stderr: "",
      })),
    );
    try {
      const coordinator = createHostUpdateCoordinator({
        ...fixture,
        platform: "darwin",
        architecture: "arm64",
      });
      const result = await coordinator.check();
      expect(updateCheckResultSchema.parse(result)).toMatchObject({
        currentVersion: "1.2.2",
        installation: "npm",
        latestVersion: "1.2.2",
        updateAvailable: false,
        installationAvailable: false,
        error: null,
      });
      expect(npmRegistry.latest).not.toHaveBeenCalled();

      // When BOTH GitHub and CNB fail on a forced check, npm fallback still resolves the release.
      discovery.cnb.mockRejectedValueOnce(new Error("CNB unavailable"));
      const fallbackResult = await coordinator.check({ force: true });
      expect(updateCheckResultSchema.parse(fallbackResult)).toMatchObject({
        currentVersion: "1.2.2",
        installation: "npm",
        latestVersion: "1.3.0",
        updateAvailable: true,
        installationAvailable: true,
        error: null,
      });
      expect(npmRegistry.latest).toHaveBeenCalledOnce();
    } finally {
      npmRegistry.latest.mockReset();
      npmRegistry.latest.mockResolvedValue(null);
    }
  });

  it("does not fall back to the npm registry for native installations", async () => {
    const fixture = await macFixture();
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockRejectedValue(
      new Error("GitHub latest Release request failed with HTTP 403"),
    );
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });
    const result = await coordinator.check();
    expect(result).toMatchObject({
      latestVersion: null,
      updateAvailable: false,
      installationAvailable: false,
    });
    expect(result.error).toContain("GitHub: GitHub latest Release request failed with HTTP 403");
    expect(result.error).toContain("CNB: CNB mirror unavailable in default mock");
    expect(npmRegistry.latest).not.toHaveBeenCalled();
  });

  it("does not fall back after caller cancellation", async () => {
    const fixture = await npmFixture();
    const controller = new AbortController();
    discovery.http.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
      controller.abort();
      signal.throwIfAborted();
    });
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });
    await expect(coordinator.check(controller.signal)).resolves.toMatchObject({
      latestVersion: null,
      error: expect.any(String),
    });
    expect(npmRegistry.latest).not.toHaveBeenCalled();
  });

  it("coalesces concurrent check() calls into a single in-flight discovery and respects shared abort signals", async () => {
    const fixture = await npmFixture();
    const firstGate = Promise.withResolvers<CodexhostLatestRelease>();
    let discoverySignal: AbortSignal | undefined;
    discovery.http
      .mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
        discoverySignal = signal;
        return firstGate.promise;
      })
      .mockResolvedValueOnce(release("1.2.4"));

    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });

    const abortedCaller = new AbortController();
    const pending = [
      coordinator.check(abortedCaller.signal),
      coordinator.check(),
      coordinator.check(),
    ];
    await vi.waitFor(() => expect(discovery.http).toHaveBeenCalledTimes(1));

    // Aborting one caller must not abort the shared flight while other callers are waiting.
    abortedCaller.abort();
    expect(discoverySignal?.aborted).toBe(false);

    firstGate.resolve(release("1.2.3"));
    const results = await Promise.all(pending);
    expect(discovery.http).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toMatchObject({ latestVersion: "1.2.3", error: null });
    }

    // After the in-flight check settles, a forced check triggers a fresh discovery.
    await expect(coordinator.check({ force: true })).resolves.toMatchObject({
      latestVersion: "1.2.4",
      error: null,
    });
    expect(discovery.http).toHaveBeenCalledTimes(2);
  });

  it("hands a macOS update to Launcher without starting the Helper", async () => {
    const fixture = await npmFixture();
    const platformDownload = Promise.withResolvers<undefined>();
    const spawnUpdater = vi.fn(() => ({ pid: 777 }) as unknown as ChildProcess);
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "one",
      spawnUpdater,
      now: () => 10_000,
      prefetchNpm: async (_target, report) => {
        await report({ completed: 1, total: 2 });
        await platformDownload.promise;
      },
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      fetchLatest: async () => release(),
    });

    await expect(coordinator.check()).resolves.toMatchObject({
      currentVersion: "1.2.2",
      installation: "npm",
      latestVersion: "1.2.3",
      updateAvailable: true,
      installationAvailable: true,
    });
    await expect(coordinator.start()).resolves.toMatchObject({
      status: { version: "1.2.3", installation: "npm", phase: "downloading" },
    });
    try {
      await vi.waitFor(async () =>
        expect((await coordinator.status()).status).toMatchObject({
          phase: "downloading",
          npmDownload: { completed: 1, total: 2 },
        }),
      );
      // A second request joins the operation in progress.
      await expect(coordinator.start()).resolves.toMatchObject({
        status: { version: "1.2.3", installation: "npm", phase: "downloading" },
      });
    } finally {
      platformDownload.resolve(undefined);
    }
    const home = fixture.environment.HOME;
    if (!home) throw new Error("fixture HOME is missing");
    const updaterRequestPath = path.join(
      home,
      "Library",
      "Application Support",
      "codexhost",
      "updates",
      "update-1.2.3-one",
      "request-v1.json",
    );
    await vi.waitFor(async () => {
      expect((await coordinator.status()).status?.phase).toBe("prepared");
      expect(await readFile(updaterRequestPath, "utf8")).not.toEqual("");
    });
    expect(spawnUpdater).not.toHaveBeenCalled();
  });

  it("hands a Windows update to Launcher instead of starting the Helper in the Host Job", async () => {
    const fixture = await npmFixture("win32");
    const spawnUpdater = vi.fn(() => ({ pid: 777 }) as unknown as ChildProcess);
    const manager = createBackgroundUpdateManager({
      platform: "win32",
      randomId: () => "one",
      spawnUpdater,
      now: () => 10_000,
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "win32",
      architecture: "x64",
      manager,
      fetchLatest: async () => release(),
    });

    await expect(coordinator.start()).resolves.toMatchObject({
      status: { version: "1.2.3", installation: "npm", phase: "downloading" },
    });
    const localAppData = fixture.environment.LOCALAPPDATA;
    if (!localAppData) throw new Error("fixture LOCALAPPDATA is missing");
    const operation = path.join(localAppData, "codexhost", "updates", "update-1.2.3-one");
    await vi.waitFor(async () =>
      expect(await readFile(path.join(operation, "request-v1.json"), "utf8")).not.toEqual(""),
    );
    await expect(readFile(path.join(operation, "codexhost-updater.exe"))).resolves.toBeDefined();
    // Preparation finishes after start() resolves; let the background step settle.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawnUpdater).not.toHaveBeenCalled();
  });

  it("returns before a macOS artifact download completes", async () => {
    const fixture = await macFixture();
    const bytes = Buffer.from("macos-dmg-fixture");
    let unblockDownload!: () => void;
    let resolveDownloadObserved!: () => void;
    const downloadObserved = new Promise<void>((resolve) => {
      resolveDownloadObserved = resolve;
    });
    const spawnUpdater = vi.fn(() => ({ pid: 778 }) as unknown as ChildProcess);
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "async-macos",
      spawnUpdater,
      download: async (_source, destination, onProgress) => {
        resolveDownloadObserved();
        await onProgress?.({ downloadedBytes: 1, totalBytes: bytes.length });
        await new Promise<void>((resume) => {
          unblockDownload = resume;
        });
        await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
        await onProgress?.({ downloadedBytes: bytes.length, totalBytes: bytes.length });
        return { bytes: bytes.length, finalUrl: "https://downloads.example.test/final" };
      },
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    const result = await coordinator.start();
    expect(result.status).toMatchObject({ version: "1.2.3", installation: "macos-dmg" });
    await downloadObserved;
    await vi.waitFor(async () =>
      expect((await coordinator.status()).status).toMatchObject({
        phase: "downloading",
        downloadedBytes: 1,
        totalBytes: bytes.length,
      }),
    );
    expect(spawnUpdater).not.toHaveBeenCalled();
    expect((await coordinator.status()).status).not.toHaveProperty("serviceStopOutput");
    unblockDownload();
    const home = fixture.environment.HOME;
    if (!home) throw new Error("fixture HOME is missing");
    const requestPath = path.join(
      home,
      "Library",
      "Application Support",
      "codexhost",
      "updates",
      "update-1.2.3-async-macos",
      "request-v1.json",
    );
    await vi.waitFor(async () => expect(await readFile(requestPath, "utf8")).not.toEqual(""));
    await vi.waitFor(async () =>
      expect((await coordinator.status()).status).toMatchObject({
        phase: "prepared",
        version: "1.2.3",
        installation: "macos-dmg",
      }),
    );
    expect(spawnUpdater).not.toHaveBeenCalled();
  });

  it.each(["succeeded", "failed"])(
    "recovers %s service stop output after relaunch",
    async (phase) => {
      const fixture = await npmFixture();
      const home = fixture.environment.HOME;
      if (!home) throw new Error("fixture HOME is missing");
      const operation = path.join(
        home,
        "Library",
        "Application Support",
        "codexhost",
        "updates",
        "update-result",
      );
      await mkdir(operation, { recursive: true });
      const serviceStopOutput = "Shared Host stopped; interrupted 7 running task(s)\n";
      const recovery =
        phase === "failed" ? { rollback: "restored", serviceRecovery: "failed" } : {};
      await writeFile(
        path.join(operation, "status-v1.json"),
        JSON.stringify({
          schemaVersion: 1,
          version: "1.2.3",
          installation: "npm",
          phase,
          updatedAt: Math.floor(Date.now() / 1000),
          serviceStopOutput,
          ...recovery,
        }),
      );
      const coordinator = createHostUpdateCoordinator({
        hostRuntimePath: fixture.hostRuntimePath,
        environment: fixture.environment,
        platform: "darwin",
        architecture: "arm64",
        fetchLatest: async () => release(),
      });
      await expect(coordinator.check()).resolves.toMatchObject({
        status: { phase, serviceStopOutput, ...recovery },
      });
      await expect(coordinator.status()).resolves.toMatchObject({
        status: { phase, serviceStopOutput, ...recovery },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_401_000);
      try {
        await expect(coordinator.status()).resolves.toEqual({ status: null });
        await expect(coordinator.check()).resolves.toMatchObject({ status: null });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["prepared", "failed", "succeeded"])(
    "ignores historical %s status without an active operation lock",
    async (phase) => {
      const fixture = await npmFixture();
      const home = fixture.environment.HOME;
      if (!home) throw new Error("fixture HOME is missing");
      const stateDirectory = path.join(
        home,
        "Library",
        "Application Support",
        "codexhost",
        "updates",
      );
      await mkdir(path.join(stateDirectory, "update-stale"), { recursive: true });
      await writeFile(
        path.join(stateDirectory, "update-stale", "status-v1.json"),
        JSON.stringify({
          schemaVersion: 1,
          version: "1.2.3",
          installation: "npm",
          phase,
          updatedAt: Math.floor(Date.now() / 1000) - 86_401,
        }),
      );
      const coordinator = createHostUpdateCoordinator({
        hostRuntimePath: fixture.hostRuntimePath,
        environment: fixture.environment,
        platform: "darwin",
        architecture: "arm64",
        fetchLatest: async () => release(),
      });

      await expect(coordinator.check()).resolves.toMatchObject({ status: null });
      await expect(coordinator.status()).resolves.toEqual({ status: null });
    },
  );

  it("recovers a failed update after Host restart even when stopping produced no output", async () => {
    const fixture = await npmFixture();
    const stateDirectory = defaultUpdateStateDirectory("darwin", fixture.environment);
    const operation = path.join(stateDirectory, "update-result");
    await mkdir(operation, { recursive: true });
    const statusPath = path.join(operation, "status-v1.json");
    const error = "Host supervisor cleanup timed out; service recovery succeeded";
    await writeFile(
      statusPath,
      JSON.stringify({
        schemaVersion: 1,
        version: "1.2.3",
        installation: "npm",
        phase: "failed",
        updatedAt: Math.floor(Date.now() / 1000),
        error,
      }),
    );
    const lockPath = path.join(stateDirectory, "active-update-v1.lock");
    await writeFile(lockPath, JSON.stringify({ ownerPid: process.pid, statusPath }));
    const options = {
      ...fixture,
      platform: "darwin" as const,
      architecture: "arm64",
      fetchLatest: async () => release(),
    };
    const coordinator = createHostUpdateCoordinator(options);
    await expect(coordinator.status()).resolves.toMatchObject({
      status: { phase: "failed", error },
    });
    await expect(readFile(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(createHostUpdateCoordinator(options).status()).resolves.toMatchObject({
      status: { phase: "failed", error },
    });
    await expect(createHostUpdateCoordinator(options).check()).resolves.toMatchObject({
      status: { phase: "failed", error },
    });
  });

  it("does not reject during construction when npm runtime paths are missing", async () => {
    const fixture = await npmFixture();
    delete fixture.environment.CODEXHOST_NPM_NODE_PATH;
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const coordinator = createHostUpdateCoordinator({
        hostRuntimePath: fixture.hostRuntimePath,
        environment: fixture.environment,
        platform: "darwin",
        architecture: "arm64",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
      await expect(coordinator.check()).resolves.toMatchObject({
        currentVersion: "0.0.0",
        installation: null,
        error: expect.stringContaining("CODEXHOST_NPM_NODE_PATH"),
      });
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("keeps GitHub failures non-blocking and reports no same-version update", async () => {
    const fixture = await npmFixture();
    const failed = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest: async () => {
        throw new Error("GitHub unavailable");
      },
    });
    await expect(failed.check()).resolves.toMatchObject({
      currentVersion: "1.2.2",
      installation: "npm",
      latestVersion: null,
      updateAvailable: false,
      error: "GitHub unavailable",
    });

    const current = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest: async () => release("1.2.2"),
    });
    await expect(current.check()).resolves.toMatchObject({
      updateAvailable: false,
      installationAvailable: false,
      error: null,
    });
  });

  it("silently stages a verified installer in the background and reuses it on start without writing active handoff state", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const bytes = Buffer.from("staged-macos-dmg");
    const download = vi.fn(async (_source: { url: string }, destination: string) => {
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
      return { bytes: bytes.length, finalUrl: "https://downloads.example.test/v1.2.3.dmg" };
    });
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "bg-reuse",
      download,
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      runningTaskCount: () => 2,
      background: {
        enabled: true,
        initialDelayMs: 1_000,
        intervalMs: 60_000,
        jitterMs: 0,
      },
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => {
        expect(download).toHaveBeenCalledTimes(1);
        expect((await coordinator.check()).backgroundPhase).toBe("ready");
      });

      const stateDirectory = defaultUpdateStateDirectory("darwin", fixture.environment);
      await expect(
        readFile(path.join(stateDirectory, "active-update-v1.lock")),
      ).rejects.toMatchObject({ code: "ENOENT" });

      const checked = await coordinator.check();
      expect(checked).toMatchObject({
        updateAvailable: true,
        installationAvailable: true,
        stagedVersion: "1.2.3",
        backgroundPhase: "ready",
        status: null,
        runningTaskCount: 2,
      });
      expect(checked.backgroundError).toBeUndefined();

      const started = await coordinator.start();
      expect(started.status.version).toBe("1.2.3");
      await vi.waitFor(async () => {
        expect((await coordinator.status()).status?.phase).toBe("prepared");
      });
      // Reused verified staged copy: no second network download.
      expect(download).toHaveBeenCalledTimes(1);
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers a stale active-update-v1.lock and cleans expired operations during background cycles", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const stateDirectory = defaultUpdateStateDirectory("darwin", fixture.environment);
    const staleStatusPath = path.join(stateDirectory, "update-1.2.2-stale", "status-v1.json");
    const expired = path.join(stateDirectory, "update-1.2.1-old");
    await mkdir(expired, { recursive: true });
    await writeFile(
      path.join(expired, "status-v1.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.2.1",
        installation: "macos-dmg",
        phase: "succeeded",
        updatedAt: 1,
      }),
    );
    await writeFile(path.join(expired, "update.dmg"), "old");
    await mkdir(path.dirname(staleStatusPath), { recursive: true });
    await writeFile(
      staleStatusPath,
      JSON.stringify({
        schemaVersion: 1,
        version: "1.2.2",
        installation: "macos-dmg",
        phase: "downloading",
        updatedAt: 1,
      }),
    );
    await writeFile(
      path.join(stateDirectory, "active-update-v1.lock"),
      JSON.stringify({
        ownerPid: 999_999_999,
        statusPath: staleStatusPath,
      }),
    );
    const bytes = Buffer.from("recovered-macos-dmg");
    const download = vi.fn(async (_source: { url: string }, destination: string) => {
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
      return { bytes: bytes.length, finalUrl: "https://downloads.example.test/v1.2.3.dmg" };
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager: createBackgroundUpdateManager({ platform: "darwin", download }),
      background: {
        enabled: true,
        initialDelayMs: 500,
        intervalMs: 60_000,
        jitterMs: 0,
      },
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(async () => {
        expect(download).toHaveBeenCalledTimes(1);
        // The silent cycle must clean up even if nobody opens the update page.
        await expect(readFile(path.join(expired, "update.dmg"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect((await coordinator.check()).backgroundPhase).toBe("ready");
      });
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps updateAvailable true and bounds retries when silent background staging fails without polluting status-v1.json", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const bytes = Buffer.from("failing-macos-dmg");
    const download = vi.fn(async () => {
      throw new Error("network reset during background download");
    });
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      download,
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      background: {
        enabled: true,
        initialDelayMs: 500,
        intervalMs: 10 * 60_000,
        jitterMs: 0,
        retryDelaysMs: [1_000, 2_000],
        maxAutoRetries: 2,
      },
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(async () => {
        expect(download).toHaveBeenCalledTimes(1);
        expect((await coordinator.check()).backgroundPhase).toBe("failed");
      });

      const checked = await coordinator.check();
      expect(checked).toMatchObject({
        updateAvailable: true,
        installationAvailable: true,
        backgroundPhase: "failed",
        backgroundError: "network reset during background download",
        status: null,
      });
      expect(checked.stagedVersion).toBeUndefined();
      await expect(coordinator.status()).resolves.toEqual({ status: null });

      // Auto-retry #1 after 1_000ms.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2));
      // Auto-retry #2 after 2_000ms.
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(3));
      // No third auto-retry before the regular 10m periodic interval.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(download).toHaveBeenCalledTimes(3);
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("joins an in-flight background staging download when start() targets the same version", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const bytes = Buffer.from("joined-macos-dmg");
    const gate = Promise.withResolvers<undefined>();
    const startedDownload = Promise.withResolvers<undefined>();
    const download = vi.fn(async (_source: { url: string }, destination: string) => {
      startedDownload.resolve(undefined);
      await gate.promise;
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
      return { bytes: bytes.length, finalUrl: "https://downloads.example.test/joined.dmg" };
    });
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "joined",
      download,
    });
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      background: {
        enabled: true,
        initialDelayMs: 500,
        intervalMs: 60_000,
        jitterMs: 0,
      },
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      await vi.advanceTimersByTimeAsync(500);
      await startedDownload.promise;
      expect(download).toHaveBeenCalledTimes(1);

      await expect(coordinator.check()).resolves.toMatchObject({
        updateAvailable: true,
        backgroundPhase: "downloading",
      });

      const startResult = await coordinator.start();
      expect(startResult.status.phase).toBe("downloading");
      // Still only the single in-flight background download.
      expect(download).toHaveBeenCalledTimes(1);

      gate.resolve(undefined);
      await vi.waitFor(async () => {
        expect((await coordinator.status()).status?.phase).toBe("prepared");
      });
      expect(download).toHaveBeenCalledTimes(1);
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("surfaces expanded fetch causes and redacts proxy credentials from check() errors", async () => {
    const fixture = await macFixture();
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest: async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(
            new Error("certificate has expired via http://bob:topsecret@proxy.internal:8080"),
            { code: "CERT_HAS_EXPIRED" },
          ),
        });
      },
    });
    const result = await coordinator.check();
    expect(result.error).toContain("fetch failed");
    expect(result.error).toContain("CERT_HAS_EXPIRED");
    expect(result.error).toContain("http://proxy.internal:8080");
    expect(result.error).not.toContain("bob");
    expect(result.error).not.toContain("topsecret");
  });

  it("caches check() within TTL, serves stale cache immediately with background refresh, and bypasses cache on force", async () => {
    const fixture = await npmFixture();
    let clockMs = 1_700_000_000_000;
    const fetchLatest = vi
      .fn<() => Promise<CodexhostLatestRelease>>()
      .mockResolvedValueOnce(release("1.2.2"))
      .mockResolvedValueOnce(release("1.2.3"))
      .mockResolvedValueOnce(release("1.2.4"));

    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest,
      checkCacheTtlMs: 10_000,
      now: () => clockMs,
    });

    try {
      const first = await coordinator.check();
      expect(first).toMatchObject({
        latestVersion: "1.2.2",
        updateAvailable: false,
        checkedAt: clockMs,
      });
      expect(first.stale).toBeUndefined();
      expect(fetchLatest).toHaveBeenCalledTimes(1);

      // Within TTL: returns cached result without calling remote discovery.
      clockMs += 4_000;
      const cached = await coordinator.check();
      expect(cached).toMatchObject({
        latestVersion: "1.2.2",
        checkedAt: 1_700_000_000_000,
      });
      expect(cached.stale).toBeUndefined();
      expect(fetchLatest).toHaveBeenCalledTimes(1);

      // Past TTL: returns stale cached snapshot immediately and refreshes silently in background.
      clockMs += 10_000;
      const staleResult = await coordinator.check();
      expect(staleResult).toMatchObject({
        latestVersion: "1.2.2",
        checkedAt: 1_700_000_000_000,
        stale: true,
      });
      await vi.waitFor(() => expect(fetchLatest).toHaveBeenCalledTimes(2));

      // Subsequent read observes the refreshed background result without another network call.
      await vi.waitFor(async () => {
        const refreshed = await coordinator.check();
        expect(refreshed.latestVersion).toBe("1.2.3");
        expect(refreshed.stale).toBeUndefined();
      });
      expect(fetchLatest).toHaveBeenCalledTimes(2);

      // Explicit force refresh bypasses the fresh TTL cache.
      clockMs += 1_000;
      const forced = await coordinator.check({ force: true });
      expect(forced).toMatchObject({
        latestVersion: "1.2.4",
        updateAvailable: true,
        checkedAt: clockMs,
      });
      expect(fetchLatest).toHaveBeenCalledTimes(3);
    } finally {
      coordinator.dispose?.();
    }
  });

  it("caches multi-version release history and degrades gracefully to cached latest release when offline", async () => {
    const fixture = await npmFixture();
    let clockMs = 1_700_000_000_000;
    const fetchRecentReleases = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([
        {
          version: "1.2.3",
          tagName: "v1.2.3",
          publishedAt: "2026-12-23T00:00:00Z",
          releaseNotes: "Release 1.2.3",
          releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        },
        {
          version: "1.2.2",
          tagName: "v1.2.2",
          publishedAt: "2026-12-22T00:00:00Z",
          releaseNotes: "Release 1.2.2",
          releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.2",
        },
      ]);

    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest: async () => release("1.2.3"),
      fetchRecentReleases,
      releaseHistoryTtlMs: 60_000,
      now: () => clockMs,
    });

    try {
      await coordinator.check();
      // First history fetch fails (offline) -> degrades cleanly to the latest cached release.
      const degraded = await coordinator.releases!({ limit: 8 });
      expect(degraded.degraded).toBe(true);
      expect(degraded.releases).toHaveLength(1);
      expect(degraded.releases[0]?.version).toBe("1.2.3");

      // Next fetch succeeds and is cached within TTL.
      clockMs += 5_000;
      const fresh = await coordinator.releases!({ limit: 8 });
      expect(fresh.degraded).toBeUndefined();
      expect(fresh.releases.map((entry) => entry.version)).toEqual(["1.2.3", "1.2.2"]);
      expect(fetchRecentReleases).toHaveBeenCalledTimes(2);

      const cached = await coordinator.releases!({ limit: 8 });
      expect(cached.releases.map((entry) => entry.version)).toEqual(["1.2.3", "1.2.2"]);
      expect(fetchRecentReleases).toHaveBeenCalledTimes(2);
    } finally {
      coordinator.dispose?.();
    }
  });

  it("keeps automatic background checks running while skipping staging when disabled, and stages once re-enabled", async () => {
    vi.useFakeTimers();
    const fixture = await npmFixture();
    let stagingEnabled = false;
    const fetchLatest = vi.fn(async () => release("1.2.3"));
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest,
      readBackgroundStagingEnabled: () => stagingEnabled,
      background: {
        enabled: true,
        initialDelayMs: 500,
        intervalMs: 60_000,
        jitterMs: 0,
      },
    });

    try {
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() => expect(fetchLatest).toHaveBeenCalledTimes(1));
      expect(npmRegistry.prefetch).not.toHaveBeenCalled();

      const checked = await coordinator.check();
      expect(checked).toMatchObject({
        currentVersion: "1.2.2",
        latestVersion: "1.2.3",
        updateAvailable: true,
        installationAvailable: true,
      });
      expect(checked.stagedVersion).toBeUndefined();

      stagingEnabled = true;
      coordinator.setBackgroundStagingEnabled?.(true);
      await vi.waitFor(() => expect(npmRegistry.prefetch).toHaveBeenCalledTimes(1));
    } finally {
      coordinator.dispose?.();
    }
  });

  it("reads and persists background staging preference via update RPC and notifies the coordinator", async () => {
    vi.useFakeTimers();
    const fixture = await npmFixture();
    const store = new HarnessPreferencesStore(path.join(fixture.root, "preferences"));
    const fetchLatest = vi.fn(async () => release("1.2.3"));
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest,
      readBackgroundStagingEnabled: async () =>
        (await store.get("external")).values.updateBackgroundStaging !== false,
      background: {
        enabled: true,
        initialDelayMs: 500,
        intervalMs: 60_000,
        jitterMs: 0,
      },
    });
    try {
      const initial = await handleHostUpdateRequest(
        coordinator,
        { id: 1, method: UPDATE_PREFERENCES_GET_METHOD, params: {} },
        () => 0,
        store,
      );
      expect(initial).toEqual({
        id: 1,
        result: { backgroundStagingEnabled: true },
      });

      const disabled = await handleHostUpdateRequest(
        coordinator,
        {
          id: 2,
          method: UPDATE_PREFERENCES_SET_METHOD,
          params: { backgroundStagingEnabled: false },
        },
        () => 0,
        store,
      );
      expect(disabled).toEqual({
        id: 2,
        result: { backgroundStagingEnabled: false },
      });

      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() => expect(fetchLatest).toHaveBeenCalledTimes(1));
      expect(npmRegistry.prefetch).not.toHaveBeenCalled();

      const reread = await handleHostUpdateRequest(
        coordinator,
        { id: 3, method: UPDATE_PREFERENCES_GET_METHOD, params: {} },
        () => 0,
        store,
      );
      expect(reread).toEqual({
        id: 3,
        result: { backgroundStagingEnabled: false },
      });

      const reenabled = await handleHostUpdateRequest(
        coordinator,
        {
          id: 4,
          method: UPDATE_PREFERENCES_SET_METHOD,
          params: { backgroundStagingEnabled: true },
        },
        () => 0,
        store,
      );
      expect(reenabled).toEqual({
        id: 4,
        result: { backgroundStagingEnabled: true },
      });
      await vi.waitFor(() => expect(npmRegistry.prefetch).toHaveBeenCalledTimes(1));
    } finally {
      coordinator.dispose?.();
      await store.close();
    }
  });

  it("deduplicates in-flight releases(), isolates caller aborts, and bypasses TTL on force: true", async () => {
    const fixture = await npmFixture();
    let clockMs = 1_700_000_000_000;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const fetchRecentReleases = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
      }
      return [
        {
          version: callCount === 1 ? "1.2.3" : "1.2.4",
          tagName: callCount === 1 ? "v1.2.3" : "v1.2.4",
          publishedAt: "2026-12-23T00:00:00Z",
          releaseNotes: `Release #${callCount}`,
          releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        },
      ];
    });

    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      fetchLatest: async () => release("1.2.3"),
      fetchRecentReleases,
      releaseHistoryTtlMs: 60_000,
      now: () => clockMs,
    });

    try {
      const abort1 = new AbortController();
      const abort2 = new AbortController();
      const p1 = coordinator.releases!({ limit: 8, signal: abort1.signal });
      const p2 = coordinator.releases!({ limit: 8, signal: abort2.signal });

      // Aborting caller 1 must not cancel the shared fetch for caller 2.
      abort1.abort();
      const r1 = await p1;
      expect(r1.degraded).toBe(true);

      releaseFirst();
      const r2 = await p2;
      expect(r2.degraded).toBeUndefined();
      expect(r2.releases.map((entry) => entry.version)).toEqual(["1.2.3"]);
      expect(fetchRecentReleases).toHaveBeenCalledTimes(1);

      // Within TTL, non-force returns cached result.
      clockMs += 10_000;
      const cached = await coordinator.releases!({ limit: 8 });
      expect(cached.releases.map((entry) => entry.version)).toEqual(["1.2.3"]);
      expect(fetchRecentReleases).toHaveBeenCalledTimes(1);

      // force: true bypasses TTL and fetches fresh release history.
      const forced = await coordinator.releases!({ limit: 8, force: true });
      expect(forced.releases.map((entry) => entry.version)).toEqual(["1.2.4"]);
      expect(fetchRecentReleases).toHaveBeenCalledTimes(2);
    } finally {
      coordinator.dispose?.();
    }
  });

  it("bounds backend release discovery timeout to 10s so frontend timeout does not race it", async () => {
    const fixture = await npmFixture();
    discovery.lastTimeoutMs = undefined;
    discovery.http.mockResolvedValue(release("1.2.3"));
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
    });
    await expect(coordinator.check()).resolves.toMatchObject({
      latestVersion: "1.2.3",
      error: null,
    });
    expect(HOST_UPDATE_DISCOVERY_TIMEOUT_MS).toBe(10_000);
    expect(discovery.lastTimeoutMs).toBe(HOST_UPDATE_DISCOVERY_TIMEOUT_MS);
  });

  it("passes remaining discovery timeout budget to npm fallback and skips it once exhausted", async () => {
    const fixture = await npmFixture();
    let clockMs = 1_000;
    discovery.http.mockImplementationOnce(async () => {
      clockMs += 6_500;
      throw new Error("GitHub timed out");
    });
    discovery.cnb.mockRejectedValueOnce(new Error("CNB unavailable"));
    npmRegistry.latest.mockImplementationOnce(async (nodePath, npmCliPath, _run, timeoutMs) => {
      expect(timeoutMs).toBe(3_500);
      return npmRegistry.realLatest!(nodePath, npmCliPath, async () => ({
        code: 0,
        stdout: "1.3.0\n",
        stderr: "",
      }));
    });
    const coordinator = createHostUpdateCoordinator({
      ...fixture,
      platform: "darwin",
      architecture: "arm64",
      now: () => clockMs,
    });
    await expect(coordinator.check()).resolves.toMatchObject({
      latestVersion: "1.3.0",
      error: null,
    });
    expect(npmRegistry.latest).toHaveBeenCalledWith(
      fixture.environment.CODEXHOST_NPM_NODE_PATH,
      fixture.environment.CODEXHOST_NPM_CLI_PATH,
      undefined,
      3_500,
    );

    npmRegistry.latest.mockClear();
    discovery.http.mockImplementationOnce(async () => {
      clockMs += HOST_UPDATE_DISCOVERY_TIMEOUT_MS;
      throw new Error("GitHub timed out");
    });
    discovery.cnb.mockRejectedValueOnce(new Error("CNB unavailable"));
    await expect(coordinator.check({ force: true })).resolves.toMatchObject({
      latestVersion: null,
      error: expect.stringContaining("GitHub timed out"),
    });
    expect(npmRegistry.latest).not.toHaveBeenCalled();
  });

  it("exposes detailed runningTasks alongside backward-compatible runningTaskCount", async () => {
    const fixture = await macFixture();
    const tasks: UpdateRunningTask[] = [
      {
        threadId: "thread-main",
        title: "Refactor coordinator",
        harnessId: "claude-code",
        startedAtMs: 1_700_000_000_000,
        waitable: true,
        kind: "turn",
      },
      {
        threadId: "thread-sub",
        title: "Investigate tests",
        harnessId: "codex",
        startedAtMs: 1_700_000_001_000,
        waitable: true,
        kind: "subagent",
        parentThreadId: "thread-main",
      },
    ];
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      runningTasks: () => tasks,
      fetchLatest: async () => release("1.2.3"),
    });

    try {
      const checked = await coordinator.check();
      expect(checked.runningTaskCount).toBe(2);
      expect(checked.runningTasks).toEqual(tasks);
      const status = await coordinator.status();
      expect(status.runningTaskCount).toBe(2);
      expect(status.runningTasks).toEqual(tasks);
    } finally {
      coordinator.dispose?.();
    }
  });

  it("waits for 2 consecutive 3s idle checks in restartWhenIdle, ignores non-waitable tasks, and resets on new tasks", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const bytes = Buffer.from("staged-restart-when-idle-dmg");
    const download = vi.fn(async (_source: { url: string }, destination: string) => {
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
      return { bytes: bytes.length, finalUrl: "https://downloads.example.test/v1.2.3.dmg" };
    });
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "rwi-test",
      download,
    });

    let tasks: UpdateRunningTask[] = [
      {
        threadId: "thread-1",
        title: "Active work",
        harnessId: "claude-code",
        startedAtMs: 1000,
        waitable: true,
        kind: "turn",
      },
      {
        threadId: "thread-bg",
        title: "Background daemon",
        harnessId: "codex",
        startedAtMs: 1000,
        waitable: false,
        kind: "turn",
      },
    ];
    const listeners = new Set<() => void>();
    const emitActivity = () => {
      for (const listener of listeners) listener();
    };
    const startedIntents: HostUpdatePendingIntent[] = [];
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      runningTasks: () => tasks,
      onActiveWorkChanged: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onUpdateStarting: (intent) => startedIntents.push(intent),
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      const armed = await coordinator.restartWhenIdle!({ autoResume: false });
      expect(armed.restartWhenIdle).toMatchObject({
        waitingCount: 1,
        autoResume: false,
      });
      expect((await coordinator.status()).restartWhenIdle).toMatchObject({
        waitingCount: 1,
        autoResume: false,
      });

      // Only non-waitable task remains after active turn completes.
      tasks = [tasks[1]!];
      emitActivity();
      expect((await coordinator.status()).restartWhenIdle?.waitingCount).toBe(0);

      // First idle check happened on activity notification; must NOT start before 3s debounce.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(startedIntents).toHaveLength(0);

      // A new waitable task starts during debounce: resets consecutive idle counter.
      tasks = [
        tasks[0]!,
        {
          threadId: "thread-2",
          title: "Follow-up work",
          harnessId: "codex",
          startedAtMs: 2_000,
          waitable: true,
          kind: "turn",
        },
      ];
      emitActivity();
      expect((await coordinator.status()).restartWhenIdle?.waitingCount).toBe(1);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(startedIntents).toHaveLength(0);

      // Finish second task without emitting an event to verify 3s fallback polling too.
      tasks = [tasks[0]!];
      // First fallback poll observes 0 waitable tasks (consecutiveIdleChecks = 1).
      await vi.advanceTimersByTimeAsync(3_000);
      expect(startedIntents).toHaveLength(0);
      // Second consecutive poll 3s later confirms 0 waitable tasks and starts update.
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() => {
        expect(startedIntents).toHaveLength(1);
      });
      expect(startedIntents[0]).toMatchObject({
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        autoResume: false,
      });
      expect(coordinator.pendingUpdateIntent?.()).toMatchObject({
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        autoResume: false,
      });
      expect((await coordinator.status()).restartWhenIdle).toBeUndefined();
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defers restartWhenIdle while background staging download is active and starts once ready", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const bytes = Buffer.from("staged-during-rwi-dmg");
    const releaseDownload = Promise.withResolvers<void>();
    const download = vi.fn(async (_source: { url: string }, destination: string) => {
      await releaseDownload.promise;
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
      return { bytes: bytes.length, finalUrl: "https://downloads.example.test/v1.2.3.dmg" };
    });
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "rwi-staging",
      download,
    });
    const startedIntents: HostUpdatePendingIntent[] = [];
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      runningTasks: () => [],
      onUpdateStarting: (intent) => startedIntents.push(intent),
      background: {
        enabled: true,
        initialDelayMs: 500,
        intervalMs: 60_000,
        jitterMs: 0,
      },
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      await vi.advanceTimersByTimeAsync(500);
      await vi.waitFor(() => {
        expect(download).toHaveBeenCalledTimes(1);
      });

      await coordinator.restartWhenIdle!({ autoResume: true });
      await vi.advanceTimersByTimeAsync(9_000);
      // Still downloading: must not trigger restart yet.
      expect(startedIntents).toHaveLength(0);

      releaseDownload.resolve();
      await vi.waitFor(async () => {
        expect((await coordinator.check()).backgroundPhase).toBe("ready");
      });

      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() => {
        expect(startedIntents).toHaveLength(1);
      });
      expect(startedIntents[0]).toMatchObject({
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        autoResume: true,
      });
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels restartWhenIdle via cancelRestartWhenIdle or manual start and enforces strict RPC schemas", async () => {
    vi.useFakeTimers();
    const fixture = await macFixture();
    const bytes = Buffer.from("manual-start-dmg");
    const download = vi.fn(async (_source: { url: string }, destination: string) => {
      await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
      return { bytes: bytes.length, finalUrl: "https://downloads.example.test/v1.2.3.dmg" };
    });
    const manager = createBackgroundUpdateManager({
      platform: "darwin",
      randomId: () => "manual-cancel",
      download,
    });
    const startedIntents: HostUpdatePendingIntent[] = [];
    const coordinator = createHostUpdateCoordinator({
      hostRuntimePath: fixture.hostRuntimePath,
      environment: fixture.environment,
      platform: "darwin",
      architecture: "arm64",
      manager,
      runningTasks: () => [],
      onUpdateStarting: (intent) => startedIntents.push(intent),
      fetchLatest: async () => ({
        version: "1.2.3",
        releaseNotes: "Release 1.2.3",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        assets: [
          {
            name: "codexhost-1.2.3-macos-arm64.dmg",
            size: bytes.length,
            digest: `sha256:${digest(bytes)}`,
            downloadUrl:
              "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
          },
        ],
      }),
    });

    try {
      // Unknown fields on start / restartWhenIdle / cancelRestartWhenIdle are rejected strictly.
      await expect(
        handleHostUpdateRequest(
          coordinator,
          { id: 1, method: "codexhost/update/start", params: { url: "https://x" } },
          () => 0,
        ),
      ).resolves.toMatchObject({ error: { code: -32602 } });
      await expect(
        handleHostUpdateRequest(
          coordinator,
          { id: 2, method: "codexhost/update/restartWhenIdle", params: { url: "https://x" } },
          () => 0,
        ),
      ).resolves.toMatchObject({ error: { code: -32602 } });
      await expect(
        handleHostUpdateRequest(
          coordinator,
          { id: 3, method: "codexhost/update/cancelRestartWhenIdle", params: { extra: true } },
          () => 0,
        ),
      ).resolves.toMatchObject({ error: { code: -32602 } });

      // Arm via RPC then cancel via RPC before 3s elapses.
      await expect(
        handleHostUpdateRequest(
          coordinator,
          { id: 4, method: "codexhost/update/restartWhenIdle", params: { autoResume: true } },
          () => 0,
        ),
      ).resolves.toMatchObject({
        result: { restartWhenIdle: { waitingCount: 0, autoResume: true } },
      });
      await expect(
        handleHostUpdateRequest(
          coordinator,
          { id: 5, method: "codexhost/update/cancelRestartWhenIdle", params: {} },
          () => 0,
        ),
      ).resolves.toMatchObject({
        result: { cancelled: true, restartWhenIdle: null },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(startedIntents).toHaveLength(0);

      // Re-arm and immediately force manual start with autoResume: false via RPC.
      await coordinator.restartWhenIdle!({ autoResume: true });
      await expect(
        handleHostUpdateRequest(
          coordinator,
          { id: 6, method: "codexhost/update/start", params: { autoResume: false } },
          () => 0,
        ),
      ).resolves.toMatchObject({
        result: { status: { version: "1.2.3" } },
      });
      await vi.waitFor(async () => {
        expect((await coordinator.status()).status?.phase).toBe("prepared");
      });
      expect(startedIntents).toHaveLength(1);
      expect(startedIntents[0]?.autoResume).toBe(false);
      expect((await coordinator.status()).restartWhenIdle).toBeUndefined();
    } finally {
      coordinator.dispose?.();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates originating restartTarget through start and restartWhenIdle RPCs into request-v1.json", async () => {
    vi.useFakeTimers();
    for (const [label, viaIdle, restartTarget] of [
      ["desktop-start", false, "desktop"],
      ["web-start", false, "web"],
      ["desktop-idle", true, "desktop"],
      ["web-idle", true, "web"],
    ] as const) {
      const fixture = await macFixture();
      const dataDirectory = path.join(fixture.root, "data");
      await mkdir(dataDirectory, { recursive: true });
      const bytes = Buffer.from(`origin-${label}`);
      let capturedRequestPath: string | null = null;
      const baseManager = createBackgroundUpdateManager({
        platform: "darwin",
        randomId: () => label,
        download: async (_source, destination) => {
          await writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
          return { bytes: bytes.length, finalUrl: "https://downloads.example.test/v1.2.3.dmg" };
        },
      });
      const manager = {
        ...baseManager,
        prepareMacOsDmg: async (options: Parameters<typeof baseManager.prepareMacOsDmg>[0]) => {
          const prepared = await baseManager.prepareMacOsDmg(options);
          capturedRequestPath = prepared.requestPath;
          return prepared;
        },
      };
      const coordinator = createHostUpdateCoordinator({
        hostRuntimePath: fixture.hostRuntimePath,
        environment: {
          ...fixture.environment,
          CODEXHOST_UPDATE_SERVICE: "1",
          CODEXHOST_DATA_DIR: dataDirectory,
        },
        platform: "darwin",
        architecture: "arm64",
        manager,
        runningTasks: () => [],
        restartWhenIdlePollMs: 100,
        fetchLatest: async () => ({
          version: "1.2.3",
          releaseNotes: "Release 1.2.3",
          releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
          assets: [
            {
              name: "codexhost-1.2.3-macos-arm64.dmg",
              size: bytes.length,
              digest: `sha256:${digest(bytes)}`,
              downloadUrl:
                "https://github.com/BytePioneer-AI/codex-host/releases/download/v1.2.3/codexhost-1.2.3-macos-arm64.dmg",
            },
          ],
        }),
      });
      try {
        if (viaIdle) {
          await expect(
            handleHostUpdateRequest(
              coordinator,
              {
                id: 1,
                method: "codexhost/update/restartWhenIdle",
                params: { autoResume: true, restartTarget },
              },
              () => 0,
            ),
          ).resolves.toMatchObject({ result: { restartWhenIdle: { autoResume: true } } });
          await vi.advanceTimersByTimeAsync(200);
        } else {
          await expect(
            handleHostUpdateRequest(
              coordinator,
              {
                id: 1,
                method: "codexhost/update/start",
                params: { restartTarget },
              },
              () => 0,
            ),
          ).resolves.toMatchObject({ result: { status: { version: "1.2.3" } } });
        }
        await vi.waitFor(() => {
          expect(capturedRequestPath).not.toBeNull();
        });
        const request = JSON.parse(await readFile(capturedRequestPath!, "utf8")) as Record<
          string,
          unknown
        >;
        expect(request.restart_target).toBe(restartTarget);
      } finally {
        coordinator.dispose?.();
      }
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
